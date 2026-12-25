/**
 * checkDominoEngineStage1A — Етап 1А на Домино: основи на игровия двигател (чиста логика).
 *
 *   [1]  Комплект: златна таблица на идентификаторите, 28 уникални, сбор 168, 7 двойни, 2:6 ≡ 6:2
 *   [2]  Източник на случайност: криптографски по подразбиране, детерминистичен само за тестове
 *   [3]  Fisher–Yates: изчерпателно (всички пермутации точно по веднъж), възпроизводим χ², отказ при лош източник
 *   [4]  Раздаване 2/3/4: размери, точно множество от 28, ред, непрозрачни идентификатори, невалидни входове
 *   [5]  Верига: изчерпателно поставяне (дълбочина 1 и 2), пълна 28-плочкова верига, отказ при несъвпадение
 *   [6]  Позволени ходове: fuzz срещу независим оракул (≥ 10 000 сравнения), еднакви краища, корен
 *   [7]  Начален ход: fuzz (≥ 10 000) + изчерпателно (двойки и тройки плочки) + целеви случаи без двойни
 *   [8]  Инварианти: валидни състояния минават; мутации (дублиране, замяна със същия сбор, повредена верига…) се хващат
 *   [9]  Чистота: замразени входове, без споделени обекти с резултата
 *   [10] JSON сериализация без загуба и еквивалентност след „възстановяване“
 *   [11] Изолация: двигателят не зависи от Белот, Свара, Човече, SQLite, WebSocket или index.ts
 *
 * Оракулът (по-долу) е НЕЗАВИСИМ от двигателя: не импортира нищо от него и работи само с двойки стойности.
 * Статистическите проверки ползват фиксирано семе (детерминистични — не могат да са нестабилни).
 *
 * Пускане: npm run check:domino-engine-stage1a (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOMINO_DOUBLE_COUNT,
  DOMINO_HAND_SIZE,
  DOMINO_MAX_PIPS,
  DOMINO_SLOT_ID_PATTERN,
  DOMINO_TILES,
  DOMINO_TILE_COUNT,
  DOMINO_TILE_IDS,
  DOMINO_TOTAL_PIPS,
  DominoEngineError,
  assertDominoChain,
  assertDominoInvariants,
  assertDominoTileId,
  assertValidDominoDeck,
  assertValidDominoPlayerIds,
  createCryptoDominoRandomSource,
  createEmptyDominoChain,
  createShuffledDominoDeck,
  dealDomino,
  dealDominoFromDeck,
  determineDominoOpening,
  dominoBoneyardSizeFor,
  dominoChainLine,
  dominoOpeningRank,
  dominoPipSum,
  dominoTileHasValue,
  dominoTileIdFromValues,
  dominoTileOtherValue,
  dominoTilePipSum,
  findDominoChainViolations,
  findDominoInvariantViolations,
  getDominoTile,
  isDominoDouble,
  isDominoTileId,
  isLegalDominoMove,
  listDominoRootTiles,
  listLegalDominoMoves,
  placeDominoRootTile,
  placeDominoTile,
  shuffleWithDominoRandom,
  type DominoBoneyardSlot,
  type DominoChain,
  type DominoDeal,
  type DominoMove,
  type DominoPlacementEnd,
  type DominoRandomSource,
  type DominoViolationCode,
} from '../src/games/domino/engine/index.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js' // Етап 3А: тестовият източник е извън двигателя

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()

// ── Рамка на тестовете ──────────────────────────────────────────────────────

let passedChecks = 0
let failedChecks = 0
let assertions = 0

function check(label: string, fn: () => void): void {
  try {
    fn()
    passedChecks += 1
    console.log(`  PASS  ${label}`)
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

/** Очаква DominoEngineError с точния код. */
function refuses(fn: () => unknown, code: 'invalid-input' | 'illegal-move' | 'invariant-violation', message: string): void {
  assertions += 1
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof DominoEngineError, `${message}: expected DominoEngineError, got ${error instanceof Error ? error.name : typeof error}`)
    assert.equal((error as DominoEngineError).code, code, `${message}: expected code ${code}, got ${(error as DominoEngineError).code}`)
    return
  }
  assert.fail(`${message}: expected a ${code} refusal, but the call succeeded`)
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const inner of Object.values(value as object)) deepFreeze(inner)
  }
  return value
}

const seeded = (seed: number): DominoRandomSource => createSeededDominoRandomSourceForTests(seed)
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

// ── Независим оракул ────────────────────────────────────────────────────────
// Златната таблица е записана буквално: тя фиксира идентификаторите завинаги (те се пазят в snapshot-и).
// Оракулът работи само с двойки стойности и прави всичко по най-прост начин — без таблиците на двигателя.

const GOLDEN_PAIRS: ReadonlyArray<readonly [number, number]> = [
  [0, 0], [0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [0, 6],
  [1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [1, 6],
  [2, 2], [2, 3], [2, 4], [2, 5], [2, 6],
  [3, 3], [3, 4], [3, 5], [3, 6],
  [4, 4], [4, 5], [4, 6],
  [5, 5], [5, 6],
  [6, 6],
]
const gid = (a: number, b: number): number => {
  const index = GOLDEN_PAIRS.findIndex(([x, y]) => (x === a && y === b) || (x === b && y === a))
  assert.ok(index >= 0, `no tile ${a}:${b}`)
  return index
}

type OTile = { id: number; shown: [number, number] }
type OChain = { placed: Array<{ id: number; side: 'root' | 'left' | 'right'; flipped: boolean }>; line: OTile[] }

function oracleRoot(id: number): OChain {
  const [a, b] = GOLDEN_PAIRS[id]!
  return { placed: [{ id, side: 'root', flipped: false }], line: [{ id, shown: [a, b] }] }
}

/** Поставя плочка в края; null, ако не е позволено. Тук „shown“ е как се чете плочката отляво надясно. */
function oraclePlace(chain: OChain, id: number, end: DominoPlacementEnd): OChain | null {
  if (chain.line.some((tile) => tile.id === id)) return null
  const [x, y] = GOLDEN_PAIRS[id]!
  let shown: [number, number] | null = null
  if (end === 'left') {
    const target = chain.line[0]!.shown[0]
    if (y === target) shown = [x, y]
    else if (x === target) shown = [y, x]
    if (shown === null) return null
    return { placed: [...chain.placed, { id, side: 'left', flipped: shown[0] > shown[1] }], line: [{ id, shown }, ...chain.line] }
  }
  const target = chain.line[chain.line.length - 1]!.shown[1]
  if (x === target) shown = [x, y]
  else if (y === target) shown = [y, x]
  if (shown === null) return null
  return { placed: [...chain.placed, { id, side: 'right', flipped: shown[0] > shown[1] }], line: [...chain.line, { id, shown }] }
}

function oracleEnds(chain: OChain): { left: number; right: number } {
  return { left: chain.line[0]!.shown[0], right: chain.line[chain.line.length - 1]!.shown[1] }
}

function oracleLegalMoves(hand: readonly number[], chain: OChain): DominoMove[] {
  const moves: DominoMove[] = []
  for (const tile of hand) {
    if (oraclePlace(chain, tile, 'left') !== null) moves.push({ tile, end: 'left' })
    if (oraclePlace(chain, tile, 'right') !== null) moves.push({ tile, end: 'right' })
  }
  return moves
}

/** Оракул за началния ход: сортиране по правилата от заданието (двойни → сбор → по-голяма стойност). */
function oracleOpening(hands: Record<string, number[]>): { playerId: string; tile: number } {
  const all: Array<{ playerId: string; id: number; a: number; b: number }> = []
  for (const [playerId, hand] of Object.entries(hands)) for (const id of hand) all.push({ playerId, id, a: GOLDEN_PAIRS[id]![0], b: GOLDEN_PAIRS[id]![1] })
  assert.ok(all.length > 0)
  const doubles = all.filter((tile) => tile.a === tile.b)
  const pool = doubles.length > 0 ? doubles : all
  pool.sort((p, q) => {
    if (doubles.length > 0) return q.a - p.a
    const sum = q.a + q.b - (p.a + p.b)
    return sum !== 0 ? sum : Math.max(q.a, q.b) - Math.max(p.a, p.b)
  })
  return { playerId: pool[0]!.playerId, tile: pool[0]!.id }
}

/** Сравнява веригата на двигателя с оракула (плочки, ред, ориентация, краища, линия). */
function expectSameChain(engine: DominoChain, oracle: OChain, context: string): void {
  eq(engine.tiles.map((entry) => ({ id: entry.tile, side: entry.side, flipped: entry.flipped })), oracle.placed, `${context}: placed tiles`)
  eq(engine.ends, oracleEnds(oracle), `${context}: ends`)
  eq(dominoChainLine(engine).map((tile) => ({ id: tile.tile, shown: [tile.left, tile.right] })), oracle.line, `${context}: line`)
}

function sortedIds(ids: Iterable<number>): number[] {
  return [...ids].sort((p, q) => p - q)
}

// ── Случайни игри за fuzz ───────────────────────────────────────────────────

type FuzzState = {
  players: string[]
  hands: Record<string, number[]>
  boneyard: DominoBoneyardSlot[]
  chain: DominoChain
  oracle: OChain
}

/** Раздава, поставя случайна първа плочка и играе случайни позволени ходове; извиква onState след всяка промяна. */
function playRandomGame(seed: number, onState: (state: FuzzState) => void): void {
  const pick = seeded(seed * 2 + 1)
  const playerCount = 2 + pick.nextInt(3)
  const players = Array.from({ length: playerCount }, (_, index) => `p${index}`)
  const deal = dealDomino(players, seeded(seed))
  const hands: Record<string, number[]> = {}
  for (const player of players) hands[player] = [...deal.hands[player]!]
  const rootPlayer = players[pick.nextInt(playerCount)]!
  const rootTile = hands[rootPlayer]![pick.nextInt(hands[rootPlayer]!.length)]!
  hands[rootPlayer] = hands[rootPlayer]!.filter((tile) => tile !== rootTile)
  let chain = placeDominoRootTile(createEmptyDominoChain(), rootTile)
  let oracle = oracleRoot(rootTile)
  onState({ players, hands, boneyard: deal.boneyard, chain, oracle })
  const steps = pick.nextInt(26)
  for (let step = 0; step < steps; step += 1) {
    const player = players[pick.nextInt(playerCount)]!
    const moves = oracleLegalMoves(hands[player]!, oracle)
    if (moves.length === 0) continue
    const move = moves[pick.nextInt(moves.length)]!
    chain = placeDominoTile(chain, move.tile, move.end)
    oracle = oraclePlace(oracle, move.tile, move.end)!
    hands[player] = hands[player]!.filter((tile) => tile !== move.tile)
    onState({ players, hands, boneyard: deal.boneyard, chain, oracle })
  }
}

console.log('Domino engine — Stage 1A')

// ── [1] Комплект плочки ─────────────────────────────────────────────────────

check('[1] златна таблица: идентификаторите съвпадат буквално с одобрената номерация', () => {
  eq(DOMINO_TILES.length, GOLDEN_PAIRS.length)
  GOLDEN_PAIRS.forEach(([low, high], id) => {
    eq({ id: DOMINO_TILES[id]!.id, low: DOMINO_TILES[id]!.low, high: DOMINO_TILES[id]!.high }, { id, low, high }, `tile ${id}`)
    eq(dominoTileIdFromValues(low, high), id)
  })
  eq([...DOMINO_TILE_IDS], Array.from({ length: 28 }, (_, id) => id))
})

check('[1] 28 уникални плочки, сбор 168, точно 7 двойни, стойности 0..6', () => {
  eq(DOMINO_TILES.length, DOMINO_TILE_COUNT)
  eq(new Set(DOMINO_TILES.map((tile) => `${tile.low}:${tile.high}`)).size, 28)
  eq(DOMINO_TILES.reduce((total, tile) => total + tile.low + tile.high, 0), DOMINO_TOTAL_PIPS)
  eq(dominoPipSum(DOMINO_TILE_IDS), 168)
  eq(DOMINO_TILES.filter((tile) => tile.low === tile.high).length, DOMINO_DOUBLE_COUNT)
  eq(sortedIds(DOMINO_TILE_IDS.filter((id) => isDominoDouble(id))), [0, 7, 13, 18, 22, 25, 27])
  ok(DOMINO_TILES.every((tile) => tile.low >= 0 && tile.high <= DOMINO_MAX_PIPS && tile.low <= tile.high), 'values in range, low <= high')
  // Всяка стойност 0..6 се среща в точно 8 „полу-плочки“ (7 плочки, двойната — два пъти).
  for (let value = 0; value <= 6; value += 1) eq(DOMINO_TILES.reduce((total, tile) => total + (tile.low === value ? 1 : 0) + (tile.high === value ? 1 : 0), 0), 8)
})

check('[1] 2:6 и 6:2 са една и съща плочка; ориентацията не е част от идентичността', () => {
  for (let a = 0; a <= 6; a += 1) for (let b = 0; b <= 6; b += 1) eq(dominoTileIdFromValues(a, b), dominoTileIdFromValues(b, a))
  eq(dominoTileIdFromValues(2, 6), dominoTileIdFromValues(6, 2))
  eq(dominoTileIdFromValues(2, 6), gid(2, 6))
  eq(getDominoTile(dominoTileIdFromValues(6, 2)).low, 2)
  // Всички 49 подредени двойки дават точно 28 различни идентификатора.
  const ids = new Set<number>()
  for (let a = 0; a <= 6; a += 1) for (let b = 0; b <= 6; b += 1) ids.add(dominoTileIdFromValues(a, b))
  eq(ids.size, 28)
})

check('[1] помощни функции: сбор, стойности, другата страна', () => {
  eq(dominoTilePipSum(gid(6, 2)), 8)
  eq(dominoTilePipSum(gid(5, 3)), 8)
  eq(dominoTileHasValue(gid(6, 2), 6), true)
  eq(dominoTileHasValue(gid(6, 2), 2), true)
  eq(dominoTileHasValue(gid(6, 2), 3), false)
  eq(dominoTileOtherValue(gid(6, 2), 6), 2)
  eq(dominoTileOtherValue(gid(6, 2), 2), 6)
  eq(dominoTileOtherValue(gid(4, 4), 4), 4)
  refuses(() => dominoTileOtherValue(gid(6, 2), 3), 'invalid-input', 'other value of a missing side')
})

check('[1] невалидни идентификатори и стойности се отказват (без тихо коригиране)', () => {
  const badIds: unknown[] = [-1, 28, 27.5, 0.1, NaN, Infinity, -Infinity, -0, '3', '', null, undefined, {}, [], [3], true, 1n]
  for (const bad of badIds) {
    eq(isDominoTileId(bad), false, `isDominoTileId(${String(bad)})`)
    refuses(() => assertDominoTileId(bad), 'invalid-input', `assertDominoTileId(${String(bad)})`)
    refuses(() => getDominoTile(bad as number), 'invalid-input', `getDominoTile(${String(bad)})`)
  }
  for (const good of [0, 1, 13, 27]) eq(isDominoTileId(good), true)
  const badValues: unknown[] = [-1, 7, 3.5, NaN, '3', null, undefined, -0]
  for (const bad of badValues) {
    refuses(() => dominoTileIdFromValues(bad as number, 2), 'invalid-input', `values(${String(bad)}, 2)`)
    refuses(() => dominoTileIdFromValues(2, bad as number), 'invalid-input', `values(2, ${String(bad)})`)
  }
})

check('[1] константите на комплекта са замразени', () => {
  ok(Object.isFrozen(DOMINO_TILES) && Object.isFrozen(DOMINO_TILE_IDS) && DOMINO_TILES.every((tile) => Object.isFrozen(tile)), 'frozen')
  assert.throws(() => { (DOMINO_TILES as unknown as unknown[]).push({}) }, TypeError)
  assert.throws(() => { (DOMINO_TILES[0] as unknown as { low: number }).low = 5 }, TypeError)
  assert.throws(() => { (DOMINO_TILE_IDS as unknown as number[])[0] = 9 }, TypeError)
})

// ── [2] Източник на случайност ──────────────────────────────────────────────

check('[2] криптографският източник връща цели числа в диапазона и достига краищата', () => {
  const crypto = createCryptoDominoRandomSource()
  for (const max of [1, 2, 3, 7, 28, 65536, 2 ** 40]) {
    for (let i = 0; i < 2000; i += 1) {
      const value = crypto.nextInt(max)
      if (!(Number.isInteger(value) && value >= 0 && value < max)) assert.fail(`nextInt(${max}) returned ${value}`)
    }
  }
  assertions += 1
  const seen = new Set<number>()
  for (let i = 0; i < 400; i += 1) seen.add(crypto.nextInt(2))
  eq(sortedIds(seen), [0, 1])
  for (const bad of [0, -1, 1.5, NaN, Infinity, 2 ** 48 + 2, '3', null, undefined]) refuses(() => crypto.nextInt(bad as number), 'invalid-input', `nextInt(${String(bad)})`)
})

check('[2] по подразбиране се ползва криптографски източник (раздаванията не се повтарят)', () => {
  const players = ['a', 'b']
  const deals = Array.from({ length: 12 }, () => JSON.stringify(dealDomino(players)))
  eq(new Set(deals).size, 12, 'default deals must differ (28! orderings)')
  const decks = Array.from({ length: 12 }, () => JSON.stringify(createShuffledDominoDeck()))
  eq(new Set(decks).size, 12, 'default shuffled decks must differ')
  for (const deck of decks) assertValidDominoDeck(JSON.parse(deck))
})

check('[2] детерминистичният източник: повторяем, различен при друго семе, само с валидно семе', () => {
  const draw = (seed: number): number[] => { const r = seeded(seed); return Array.from({ length: 50 }, () => r.nextInt(1000)) }
  eq(draw(7), draw(7))
  ok(JSON.stringify(draw(7)) !== JSON.stringify(draw(8)), 'different seeds differ')
  for (const bad of [1.5, NaN, Infinity, '1', null, undefined, 2 ** 60]) refuses(() => seeded(bad as number), 'invalid-input', `seed ${String(bad)}`)
  const r = seeded(1)
  for (const bad of [0, -3, 2.5, NaN]) refuses(() => r.nextInt(bad), 'invalid-input', `seeded nextInt(${bad})`)
})

check('[2] детерминистичният източник се отказва в production среда', () => {
  const previous = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try {
    refuses(() => seeded(1), 'invalid-input', 'seeded source in production')
    // Криптографският продължава да работи.
    ok(Number.isInteger(createCryptoDominoRandomSource().nextInt(10)), 'crypto works in production')
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previous
  }
})

// ── [3] Fisher–Yates ────────────────────────────────────────────────────────

/** Източник по „лента“ от избори: позволява да се изброят ВСИЧКИ възможни изходи на разбъркването. */
function tapeSource(digits: number[], calls: number[]): DominoRandomSource {
  let index = 0
  return { nextInt(max: number): number { calls.push(max); return digits[index++]! % max } }
}

check('[3] Fisher–Yates е безпристрастен: всички n! пермутации се получават точно по веднъж (n = 3, 4, 5, 6)', () => {
  for (const n of [3, 4, 5, 6]) {
    const radices = Array.from({ length: n - 1 }, (_, index) => n - index) // очакваните аргументи: n, n-1, …, 2
    const total = radices.reduce((product, radix) => product * radix, 1)
    const seen = new Map<string, number>()
    for (let code = 0; code < total; code += 1) {
      const digits: number[] = []
      let rest = code
      for (const radix of radices) { digits.push(rest % radix); rest = Math.floor(rest / radix) }
      const calls: number[] = []
      const items = Array.from({ length: n }, (_, index) => index)
      const result = shuffleWithDominoRandom(items, tapeSource(digits, calls))
      eq(calls, radices, 'the algorithm asks for exactly n, n-1, …, 2')
      eq(sortedIds(result), items, 'result is a permutation')
      const key = result.join(',')
      seen.set(key, (seen.get(key) ?? 0) + 1)
    }
    eq(seen.size, total, `all ${total} permutations of ${n} appear`)
    ok([...seen.values()].every((count) => count === 1), `each permutation exactly once for n=${n}`)
  }
})

check('[3] χ² на позиция × плочка е в допустими граници (фиксирано семе → възпроизводимо)', () => {
  const runs = 20000
  const n = DOMINO_TILE_COUNT
  const rng = seeded(20261215)
  const counts = Array.from({ length: n }, () => new Array<number>(n).fill(0))
  for (let run = 0; run < runs; run += 1) shuffleWithDominoRandom(DOMINO_TILE_IDS, rng).forEach((tile, position) => { counts[position]![tile]! += 1 })
  const expected = runs / n
  let chi = 0
  for (const row of counts) for (const count of row) chi += (count - expected) ** 2 / expected
  // Матрицата на пермутации има (n-1)² = 729 степени на свобода (sd ≈ 38); 1000 е над 7 sd.
  console.log(`        χ² = ${chi.toFixed(1)} (df = ${(n - 1) ** 2}, праг 1000, ${runs} разбърквания, семе 20261215)`)
  ok(chi < 1000, `chi-square ${chi} exceeds the threshold`)
  ok(chi > 500, `chi-square ${chi} is suspiciously low`)
})

check('[3] разбъркването не променя входа, връща пермутация и отказва лош източник', () => {
  const input = deepFreeze([...DOMINO_TILE_IDS])
  const result = shuffleWithDominoRandom(input, seeded(5))
  eq(sortedIds(result), [...DOMINO_TILE_IDS])
  ok(result !== (input as unknown), 'new array')
  eq(shuffleWithDominoRandom([], seeded(1)), [])
  eq(shuffleWithDominoRandom([9], seeded(1)), [9])
  for (const bad of [-1, 99, 1.5, NaN, '0', null, undefined]) {
    const broken: DominoRandomSource = { nextInt: () => bad as number }
    refuses(() => shuffleWithDominoRandom([1, 2, 3, 4], broken), 'invalid-input', `random source returning ${String(bad)}`)
  }
})

// ── [4] Раздаване ───────────────────────────────────────────────────────────

check('[4] размери: по 7 плочки, купчина 14 / 7 / 0 за 2 / 3 / 4 играчи', () => {
  eq([2, 3, 4].map((count) => dominoBoneyardSizeFor(count)), [14, 7, 0])
  for (const count of [2, 3, 4]) {
    const players = Array.from({ length: count }, (_, index) => `p${index}`)
    const deal = dealDomino(players, seeded(100 + count))
    eq(deal.playerOrder, players)
    eq(Object.keys(deal.hands), players)
    for (const player of players) eq(deal.hands[player]!.length, DOMINO_HAND_SIZE)
    eq(deal.boneyard.length, 28 - 7 * count)
  }
  for (const bad of [0, 1, 5, 2.5, NaN, '2']) refuses(() => dominoBoneyardSizeFor(bad as number), 'invalid-input', `boneyard size for ${String(bad)}`)
})

check('[4] ред: ръцете пазят реда на получаване, купчината — реда на неразданото тесте', () => {
  const identity = [...DOMINO_TILE_IDS]
  for (const count of [2, 3, 4]) {
    const players = Array.from({ length: count }, (_, index) => `p${index}`)
    const deal = dealDominoFromDeck(players, identity, seeded(1))
    players.forEach((player, index) => eq(deal.hands[player], identity.slice(index * 7, index * 7 + 7)))
    eq(deal.boneyard.map((slot) => slot.tile), identity.slice(count * 7))
  }
  const reversed = [...identity].reverse()
  const deal = dealDominoFromDeck(['x', 'y'], reversed, seeded(1))
  eq(deal.hands['x'], reversed.slice(0, 7))
  eq(deal.boneyard.map((slot) => slot.tile), reversed.slice(14))
})

check('[4] 12 000 детерминирани раздавания: точно множество от 28 плочки, без повторения, валидни инварианти', () => {
  let deals = 0
  for (const count of [2, 3, 4]) {
    const players = Array.from({ length: count }, (_, index) => `player-${index}`)
    for (let seed = 1; seed <= 4000; seed += 1) {
      const deal = dealDomino(players, seeded(seed))
      const all = [...Object.values(deal.hands).flat(), ...deal.boneyard.map((slot) => slot.tile)]
      eq(sortedIds(all), [...DOMINO_TILE_IDS], `seed ${seed}, ${count} players`)
      eq(dominoPipSum(all), 168)
      const slotIds = deal.boneyard.map((slot) => slot.slotId)
      eq(new Set(slotIds).size, slotIds.length, 'unique slot ids')
      ok(slotIds.every((slotId) => DOMINO_SLOT_ID_PATTERN.test(slotId)), 'slot id format')
      assertDominoInvariants({ hands: deal.hands, boneyard: deal.boneyard, chain: createEmptyDominoChain() })
      deals += 1
    }
  }
  eq(deals, 12000)
})

check('[4] идентификаторите на позициите са непрозрачни и независими от плочката', () => {
  // Една и съща колода, различни семена → за една и съща плочка идентификаторите на позицията са различни.
  const deck = [...DOMINO_TILE_IDS]
  const players = ['a', 'b']
  const slotsByTile = new Map<number, Set<string>>()
  const slotsByPosition = new Map<number, Set<string>>()
  const runs = 300
  for (let seed = 1; seed <= runs; seed += 1) {
    const deal = dealDominoFromDeck(players, deck, seeded(seed))
    deal.boneyard.forEach((slot, position) => {
      if (!slotsByTile.has(slot.tile)) slotsByTile.set(slot.tile, new Set())
      slotsByTile.get(slot.tile)!.add(slot.slotId)
      if (!slotsByPosition.has(position)) slotsByPosition.set(position, new Set())
      slotsByPosition.get(position)!.add(slot.slotId)
    })
  }
  eq(slotsByTile.size, 14)
  for (const [tile, ids] of slotsByTile) eq(ids.size, runs, `tile ${tile}: a slot id is not a function of the tile`)
  for (const [position, ids] of slotsByPosition) eq(ids.size, runs, `position ${position}: a slot id is not a function of the position`)
  // Никъде в идентификатора не е записана плочката: нито като число, нито като „a:b“.
  const deal = dealDominoFromDeck(players, deck, seeded(9))
  for (const slot of deal.boneyard) {
    const { low, high } = getDominoTile(slot.tile)
    ok(!slot.slotId.includes(`${low}:${high}`) && slot.slotId !== String(slot.tile) && slot.slotId !== slot.tile.toString(16), 'no tile value in slot id')
  }
  // Същото семе → същият резултат (повторяемост на тестовете).
  eq(dealDominoFromDeck(players, deck, seeded(9)), deal)
  // Постоянен (повреден) източник не може да произведе уникални идентификатори → отказ, не мълчаливо дублиране.
  refuses(() => dealDomino(['a', 'b'], { nextInt: () => 0 }), 'invalid-input', 'constant random source')
})

check('[4] невалидни играчи се отказват', () => {
  const cases: Array<[string, unknown]> = [
    ['no players', []], ['one player', ['a']], ['five players', ['a', 'b', 'c', 'd', 'e']], ['duplicate ids', ['a', 'a']],
    ['empty id', ['a', '']], ['blank id', ['a', '   ']], ['too long id', ['a', 'x'.repeat(129)]], ['non-string id', ['a', 7]],
    ['null id', ['a', null]], ['sparse array', new Array<string>(2)], ['not an array', 'ab'], ['null', null], ['undefined', undefined], ['object', { 0: 'a', 1: 'b', length: 2 }],
  ]
  for (const [label, players] of cases) {
    refuses(() => dealDomino(players as string[], seeded(1)), 'invalid-input', `dealDomino: ${label}`)
    refuses(() => assertValidDominoPlayerIds(players), 'invalid-input', `assertValidDominoPlayerIds: ${label}`)
  }
  const longestOk = 'x'.repeat(128)
  eq(Object.keys(dealDomino([longestOk, 'b'], seeded(1)).hands), [longestOk, 'b'])
})

check('[4] невалидна контролирана колода се отказва', () => {
  const identity = [...DOMINO_TILE_IDS]
  const twice = [...identity]; twice[27] = 0
  const withBadId = [...identity]; withBadId[3] = 28
  const withString = identity.map(String)
  const cases: Array<[string, unknown]> = [
    ['27 tiles', identity.slice(0, 27)], ['29 tiles', [...identity, 0]], ['duplicate tile', twice], ['id 28', withBadId],
    ['string ids', withString], ['not an array', 'deck'], ['null', null], ['fractional id', identity.map((id) => (id === 5 ? 5.5 : id))],
  ]
  for (const [label, deck] of cases) {
    refuses(() => dealDominoFromDeck(['a', 'b'], deck as number[], seeded(1)), 'invalid-input', `deck: ${label}`)
    refuses(() => assertValidDominoDeck(deck), 'invalid-input', `assertValidDominoDeck: ${label}`)
  }
})

check('[4] име на играч „__proto__“ не чупи ръцете (собствено свойство)', () => {
  const deal = dealDomino(['__proto__', 'constructor'], seeded(3))
  ok(Object.hasOwn(deal.hands, '__proto__') && Object.hasOwn(deal.hands, 'constructor'), 'own properties')
  eq(deal.hands['__proto__']!.length, 7)
  eq(Object.getPrototypeOf(deal.hands), Object.prototype)
  eq(determineDominoOpening(deal.hands).tile, oracleOpening(deal.hands).tile)
  const roundTrip = json(deal)
  ok(Object.hasOwn(roundTrip.hands, '__proto__'), 'survives JSON')
  eq(roundTrip, deal)
})

// ── [5] Верига ──────────────────────────────────────────────────────────────

check('[5] работен пример: двойна не разклонява, ориентация и краища по стъпки', () => {
  const root = gid(3, 4)
  let chain = placeDominoRootTile(createEmptyDominoChain(), root)
  eq(chain, { tiles: [{ tile: root, side: 'root', flipped: false }], ends: { left: 3, right: 4 } })
  chain = placeDominoTile(chain, gid(4, 4), 'right') // двойна върху край 4 — краят остава 4
  eq(chain.ends, { left: 3, right: 4 })
  eq(chain.tiles[1], { tile: gid(4, 4), side: 'right', flipped: false })
  chain = placeDominoTile(chain, gid(4, 6), 'right')
  eq(chain.ends, { left: 3, right: 6 })
  eq(chain.tiles[2], { tile: gid(4, 6), side: 'right', flipped: false }) // чете се 4→6
  chain = placeDominoTile(chain, gid(1, 3), 'left')
  eq(chain.ends, { left: 1, right: 6 })
  eq(chain.tiles[3], { tile: gid(1, 3), side: 'left', flipped: false }) // чете се 1→3
  chain = placeDominoTile(chain, gid(1, 5), 'left')
  eq(chain.ends, { left: 5, right: 6 })
  eq(chain.tiles[4], { tile: gid(1, 5), side: 'left', flipped: true }) // чете се 5→1 (обърната)
  eq(dominoChainLine(chain), [
    { tile: gid(1, 5), left: 5, right: 1 }, { tile: gid(1, 3), left: 1, right: 3 }, { tile: gid(3, 4), left: 3, right: 4 },
    { tile: gid(4, 4), left: 4, right: 4 }, { tile: gid(4, 6), left: 4, right: 6 },
  ])
  assertDominoChain(chain)
})

check('[5] двойна в корена: двата края са равни, плочка се поставя в кой да е от тях', () => {
  const chain = placeDominoRootTile(createEmptyDominoChain(), gid(5, 5))
  eq(chain.ends, { left: 5, right: 5 })
  const viaLeft = placeDominoTile(chain, gid(2, 5), 'left')
  const viaRight = placeDominoTile(chain, gid(2, 5), 'right')
  eq(viaLeft.ends, { left: 2, right: 5 })
  eq(viaLeft.tiles[1], { tile: gid(2, 5), side: 'left', flipped: false }) // чете се 2→5
  eq(viaRight.ends, { left: 5, right: 2 })
  eq(viaRight.tiles[1], { tile: gid(2, 5), side: 'right', flipped: true }) // чете се 5→2
  eq(dominoChainLine(viaLeft).map((tile) => [tile.left, tile.right]), [[2, 5], [5, 5]])
  eq(dominoChainLine(viaRight).map((tile) => [tile.left, tile.right]), [[5, 5], [5, 2]])
})

check('[5] изчерпателно, дълбочина 1: всяка първа плочка × всяка плочка × двата края срещу оракула', () => {
  let accepted = 0
  let refused = 0
  for (let root = 0; root < 28; root += 1) {
    const chain = placeDominoRootTile(createEmptyDominoChain(), root)
    const oracle = oracleRoot(root)
    expectSameChain(chain, oracle, `root ${root}`)
    for (let tile = 0; tile < 28; tile += 1) {
      for (const end of ['left', 'right'] as const) {
        const expected = oraclePlace(oracle, tile, end)
        if (expected === null) {
          refuses(() => placeDominoTile(deepFreeze(json(chain)), tile, end), 'illegal-move', `root ${root}, tile ${tile}, ${end}`)
          refused += 1
        } else {
          expectSameChain(placeDominoTile(chain, tile, end), expected, `root ${root}, tile ${tile}, ${end}`)
          accepted += 1
        }
      }
    }
  }
  // Всяка първа плочка има точно 12 приемливи (плочка, край): по 6 плочки със стойността на всеки от двата края.
  eq([accepted, refused], [28 * 12, 28 * 28 * 2 - 28 * 12])
  console.log(`        дълбочина 1: ${accepted} приети, ${refused} отказани комбинации`)
})

check('[5] изчерпателно, дълбочина 2: всяка допустима втора плочка × всички 56 опита за трета срещу оракула', () => {
  let states = 0
  let attempts = 0
  for (let root = 0; root < 28; root += 1) {
    const chain1 = placeDominoRootTile(createEmptyDominoChain(), root)
    const oracle1 = oracleRoot(root)
    for (let tile1 = 0; tile1 < 28; tile1 += 1) {
      for (const end1 of ['left', 'right'] as const) {
        const oracle2 = oraclePlace(oracle1, tile1, end1)
        if (oracle2 === null) continue
        const chain2 = placeDominoTile(chain1, tile1, end1)
        expectSameChain(chain2, oracle2, `${root}/${tile1}/${end1}`)
        states += 1
        for (let tile2 = 0; tile2 < 28; tile2 += 1) {
          for (const end2 of ['left', 'right'] as const) {
            const oracle3 = oraclePlace(oracle2, tile2, end2)
            attempts += 1
            if (oracle3 === null) assert.throws(() => placeDominoTile(chain2, tile2, end2), DominoEngineError)
            else expectSameChain(placeDominoTile(chain2, tile2, end2), oracle3, `${root}/${tile1}/${end1}/${tile2}/${end2}`)
          }
        }
      }
    }
  }
  console.log(`        дълбочина 2: ${states} вериги, ${attempts} опита`)
  eq([states, attempts], [28 * 12, 28 * 12 * 56])
})

check('[5] пълна верига от всичките 28 плочки: поставяне надясно, наляво и от средата', () => {
  const walk: Array<[number, number]> = [
    [0, 0], [0, 1], [1, 1], [1, 2], [2, 2], [2, 3], [3, 3], [3, 4], [4, 4], [4, 5], [5, 5], [5, 6], [6, 6],
    [6, 0], [0, 2], [2, 4], [4, 6], [6, 1], [1, 3], [3, 5], [5, 0], [0, 4], [4, 1], [1, 5], [5, 2], [2, 6], [6, 3], [3, 0],
  ]
  const ids = walk.map(([a, b]) => gid(a, b))
  eq(sortedIds(ids), [...DOMINO_TILE_IDS], 'the walk uses every tile exactly once')
  // Надясно: всяка следваща плочка се залепва за десния край.
  let chain = placeDominoRootTile(createEmptyDominoChain(), ids[0]!)
  let oracle = oracleRoot(ids[0]!)
  for (const id of ids.slice(1)) { chain = placeDominoTile(chain, id, 'right'); oracle = oraclePlace(oracle, id, 'right')!; expectSameChain(chain, oracle, `right ${id}`) }
  eq(chain.tiles.length, 28)
  eq(chain.ends, { left: 0, right: 0 })
  assertDominoInvariants({ hands: { a: [], b: [] }, boneyard: [], chain })
  for (const tile of DOMINO_TILE_IDS) for (const end of ['left', 'right'] as const) refuses(() => placeDominoTile(chain, tile, end), 'illegal-move', `tile ${tile} on a full chain`)
  // Наляво: същият ред, но всяка плочка се залепва за левия край. Коренът 0:0 е двойна — и двата му края са 0,
  // затова първата плочка може да върви в която и да е посока (първата плочка е винаги необоротна, левият край е по-малката стойност).
  let leftChain = placeDominoRootTile(createEmptyDominoChain(), ids[0]!)
  let leftOracle = oracleRoot(ids[0]!)
  for (const id of ids.slice(1)) { leftChain = placeDominoTile(leftChain, id, 'left'); leftOracle = oraclePlace(leftOracle, id, 'left')!; expectSameChain(leftChain, leftOracle, `left ${id}`) }
  eq(leftChain.tiles.length, 28)
  eq(leftChain.ends, { left: 0, right: 0 }) // обходът е затворен цикъл: започва и свършва с 0
  eq(dominoChainLine(leftChain).map((tile) => tile.tile), [...ids].reverse(), 'the left-built line reads in reverse')
  assertDominoInvariants({ hands: { a: [], b: [] }, boneyard: [], chain: leftChain })
  // От средата: корен — двойната 6:6 (13-а плочка); надясно останалите, наляво предходните (в обратен ред).
  const middle = 12
  eq(ids[middle], gid(6, 6))
  let mid = placeDominoRootTile(createEmptyDominoChain(), ids[middle]!)
  let midOracle = oracleRoot(ids[middle]!)
  for (const id of ids.slice(middle + 1)) { mid = placeDominoTile(mid, id, 'right'); midOracle = oraclePlace(midOracle, id, 'right')!; expectSameChain(mid, midOracle, `mid-right ${id}`) }
  for (const id of ids.slice(0, middle).reverse()) { mid = placeDominoTile(mid, id, 'left'); midOracle = oraclePlace(midOracle, id, 'left')!; expectSameChain(mid, midOracle, `mid-left ${id}`) }
  eq(mid.tiles.length, 28)
  eq(mid.ends, { left: 0, right: 0 })
  assertDominoInvariants({ hands: { a: [], b: [] }, boneyard: [], chain: mid })
})

check('[5] случайни изиграни вериги до края: всяка стъпка съвпада с оракула и инвариантите', () => {
  let maxLength = 0
  for (let seed = 1; seed <= 1500; seed += 1) {
    const pick = seeded(seed)
    const remaining = new Set<number>(DOMINO_TILE_IDS)
    const root = pick.nextInt(28)
    remaining.delete(root)
    let chain = placeDominoRootTile(createEmptyDominoChain(), root)
    let oracle = oracleRoot(root)
    for (;;) {
      const moves = oracleLegalMoves([...remaining].sort((p, q) => p - q), oracle)
      if (moves.length === 0) break
      const move = moves[pick.nextInt(moves.length)]!
      chain = placeDominoTile(chain, move.tile, move.end)
      oracle = oraclePlace(oracle, move.tile, move.end)!
      remaining.delete(move.tile)
      expectSameChain(chain, oracle, `playout ${seed}`)
    }
    maxLength = Math.max(maxLength, chain.tiles.length)
    assertDominoInvariants({ hands: { a: [...remaining], b: [] }, boneyard: [], chain })
  }
  console.log(`        най-дълга достигната верига: ${maxLength} плочки`)
  ok(maxLength >= 15, 'long chains were reached')
})

check('[5] отказ при несъвпадение, повторна плочка, невалидни аргументи и погрешен ред на поставяне', () => {
  const root = placeDominoRootTile(createEmptyDominoChain(), gid(2, 5)) // краища 2 и 5
  const before = JSON.stringify(root)
  deepFreeze(root)
  refuses(() => placeDominoTile(root, gid(3, 4), 'left'), 'illegal-move', 'no match at all')
  refuses(() => placeDominoTile(root, gid(3, 5), 'left'), 'illegal-move', '3:5 does not match the left end 2')
  refuses(() => placeDominoTile(root, gid(0, 2), 'right'), 'illegal-move', '0:2 does not match the right end 5')
  refuses(() => placeDominoTile(root, gid(2, 5), 'left'), 'illegal-move', 'the tile is already in the chain')
  refuses(() => placeDominoTile(root, gid(2, 5), 'right'), 'illegal-move', 'the tile is already in the chain (right)')
  refuses(() => placeDominoTile(createEmptyDominoChain(), gid(1, 1), 'left'), 'illegal-move', 'placing on an empty chain')
  refuses(() => placeDominoRootTile(root, gid(1, 1)), 'illegal-move', 'second first tile')
  for (const badEnd of ['middle', 'LEFT', '', null, undefined, 0, {}]) refuses(() => placeDominoTile(root, gid(2, 3), badEnd as DominoPlacementEnd), 'invalid-input', `end ${String(badEnd)}`)
  for (const badTile of [-1, 28, 1.5, '3', null, undefined, NaN]) {
    refuses(() => placeDominoTile(root, badTile as number, 'left'), 'invalid-input', `tile ${String(badTile)}`)
    refuses(() => placeDominoRootTile(createEmptyDominoChain(), badTile as number), 'invalid-input', `root tile ${String(badTile)}`)
  }
  eq(JSON.stringify(root), before, 'the input chain is unchanged by refusals')
})

check('[5] повредена верига се открива и никога не се удължава мълчаливо', () => {
  const good = placeDominoTile(placeDominoRootTile(createEmptyDominoChain(), gid(2, 5)), gid(5, 6), 'right')
  const corrupted: Array<[string, unknown]> = [
    ['null', null], ['array', []], ['string', 'chain'], ['no tiles array', { ends: null }], ['tiles not an array', { tiles: 'x', ends: null }],
    ['null entry', { tiles: [null], ends: { left: 1, right: 1 } }], ['wrong ends', { ...good, ends: { left: 2, right: 5 } }],
    ['ends missing', { tiles: good.tiles }], ['ends null with tiles', { ...good, ends: null }], ['ends not integers', { ...good, ends: { left: 2.5, right: 6 } }],
    ['empty chain with ends', { tiles: [], ends: { left: 1, right: 1 } }], ['unknown tile', { tiles: [{ tile: 99, side: 'root', flipped: false }], ends: { left: 0, right: 0 } }],
    ['too many tiles', { tiles: Array.from({ length: 29 }, () => ({ tile: 0, side: 'left', flipped: false })), ends: { left: 0, right: 0 } }],
  ]
  for (const [label, chain] of corrupted) {
    ok(findDominoChainViolations(chain).length > 0, `violations expected: ${label}`)
    refuses(() => placeDominoTile(chain as DominoChain, gid(5, 1), 'right'), 'invariant-violation', `place on a corrupted chain: ${label}`)
    refuses(() => dominoChainLine(chain as DominoChain), 'invariant-violation', `line of a corrupted chain: ${label}`)
  }
  eq(findDominoChainViolations(createEmptyDominoChain()), [])
  eq(findDominoChainViolations(good), [])
})

// ── [6] Позволени ходове ────────────────────────────────────────────────────

check('[6] работен пример: плочка, която пасва на двата края, дава и двата хода — и при еднакви краища', () => {
  // Еднакви краища (5 и 5): 2:5 пасва и на двата → два хода; 0:3 и 4:6 — никакви.
  const chain = placeDominoRootTile(createEmptyDominoChain(), gid(5, 5))
  const hand = [gid(2, 5), gid(0, 3), gid(4, 6)]
  eq(listLegalDominoMoves(hand, chain), [{ tile: gid(2, 5), end: 'left' }, { tile: gid(2, 5), end: 'right' }])
  // Различни краища (2 и 5): 2:6 и 1:2 пасват само вляво, 0:5 само вдясно, 0:3 — никъде.
  const different = placeDominoRootTile(createEmptyDominoChain(), gid(2, 5))
  eq(listLegalDominoMoves([gid(2, 6), gid(1, 2), gid(0, 5), gid(0, 3)], different), [
    { tile: gid(2, 6), end: 'left' }, { tile: gid(1, 2), end: 'left' }, { tile: gid(0, 5), end: 'right' },
  ])
  // Плочка, пасваща и на двата РАЗЛИЧНИ края: верига 2:3 + 3:5 (краища 2 и 5) и в ръката 2:5.
  const chain25 = placeDominoTile(placeDominoRootTile(createEmptyDominoChain(), gid(2, 3)), gid(3, 5), 'right') // краища 2 и 5
  eq(chain25.ends, { left: 2, right: 5 })
  eq(listLegalDominoMoves([gid(2, 5)], chain25), [{ tile: gid(2, 5), end: 'left' }, { tile: gid(2, 5), end: 'right' }])
  eq(listLegalDominoMoves([], chain25), [])
})

check('[6] fuzz срещу оракула: ≥ 10 000 сравнения на позволени ходове (всички играчи, всяка стъпка)', () => {
  let comparisons = 0
  const coverage = { twoMovesSameTile: 0, equalEndsBothOptions: 0, differentEndsBothOptions: 0, noMoves: 0, doubleMove: 0, emptyHand: 0, games: 0, states: 0 }
  for (let seed = 1; seed <= 6000; seed += 1) {
    coverage.games += 1
    playRandomGame(seed, (state) => {
      coverage.states += 1
      const frozenChain = deepFreeze(json(state.chain))
      expectSameChain(frozenChain, state.oracle, `seed ${seed}`)
      assertDominoInvariants({ hands: state.hands, boneyard: state.boneyard, chain: state.chain })
      const ends = state.chain.ends!
      for (const player of state.players) {
        const hand = state.hands[player]!
        const actual = listLegalDominoMoves(hand, state.chain)
        const expected = oracleLegalMoves(hand, state.oracle)
        eq(actual, expected, `seed ${seed} ${player}`)
        comparisons += 1
        // Всеки ход поотделно: isLegalDominoMove е истина точно за ходовете от оракула.
        for (const tile of hand) for (const end of ['left', 'right'] as const) {
          eq(isLegalDominoMove(hand, state.chain, { tile, end }), expected.some((move) => move.tile === tile && move.end === end), `isLegalDominoMove ${tile}/${end}`)
        }
        if (expected.length === 0) coverage.noMoves += 1
        if (hand.length === 0) coverage.emptyHand += 1
        for (const tile of hand) {
          const both = expected.filter((move) => move.tile === tile).length === 2
          if (both) {
            coverage.twoMovesSameTile += 1
            if (ends.left === ends.right) coverage.equalEndsBothOptions += 1
            else coverage.differentEndsBothOptions += 1
          }
          if (expected.some((move) => move.tile === tile) && isDominoDouble(tile)) coverage.doubleMove += 1
        }
      }
    })
  }
  console.log(`        ${comparisons} сравнения; покритие: ${JSON.stringify(coverage)}`)
  ok(comparisons >= 10000, `only ${comparisons} comparisons`)
  ok(coverage.equalEndsBothOptions > 0 && coverage.differentEndsBothOptions > 0 && coverage.noMoves > 0 && coverage.doubleMove > 0 && coverage.emptyHand > 0, 'all situations were exercised')
})

check('[6] ред на ходовете: по реда на ръката, „left“ преди „right“; всяка ориентация на края се отчита', () => {
  const chain = placeDominoRootTile(createEmptyDominoChain(), gid(3, 3))
  const hand = [gid(3, 6), gid(1, 3), gid(0, 3)]
  eq(listLegalDominoMoves(hand, chain).map((move) => `${move.tile}:${move.end}`), [gid(3, 6), gid(3, 6), gid(1, 3), gid(1, 3), gid(0, 3), gid(0, 3)].map((tile, index) => `${tile}:${index % 2 === 0 ? 'left' : 'right'}`))
  // Промяна на реда на ръката променя реда на ходовете (не се сортира).
  eq(listLegalDominoMoves([...hand].reverse(), chain).map((move) => move.tile), [gid(0, 3), gid(0, 3), gid(1, 3), gid(1, 3), gid(3, 6), gid(3, 6)])
})

check('[6] повредени входове: невалидна ръка, повтаряща се плочка, плочка и в ръката, и във веригата, празна верига', () => {
  const chain = placeDominoTile(placeDominoRootTile(createEmptyDominoChain(), gid(2, 5)), gid(5, 5), 'right')
  for (const [label, hand] of [
    ['not an array', 'abc'], ['null', null], ['invalid id', [1, 99]], ['string id', ['1']], ['duplicate', [4, 4]], ['fractional', [1.5]], ['sparse', new Array<number>(2)], ['29 tiles', Array.from({ length: 29 }, (_, i) => i % 28)],
  ] as Array<[string, unknown]>) refuses(() => listLegalDominoMoves(hand as number[], chain), 'invalid-input', `hand: ${label}`)
  refuses(() => listLegalDominoMoves([gid(5, 5)], chain), 'invalid-input', 'tile is in the hand and on the chain')
  refuses(() => listLegalDominoMoves([gid(1, 1)], createEmptyDominoChain()), 'invalid-input', 'empty chain has no ends')
  refuses(() => listLegalDominoMoves([1], { tiles: [], ends: { left: 1, right: 1 } }), 'invariant-violation', 'corrupted chain')
  for (const move of [null, undefined, 'x', 5, {}, { tile: '1', end: 'left' }, { tile: gid(2, 6), end: 'middle' }, { tile: gid(2, 6) }, { end: 'left' }]) eq(isLegalDominoMove([gid(2, 6)], chain, move), false, `malformed move ${JSON.stringify(move)}`)
})

check('[6] първа плочка: задължителна или произволна от ръката', () => {
  const hand = [gid(6, 6), gid(1, 2), gid(0, 3)]
  eq(listDominoRootTiles(hand, null), hand)
  ok(listDominoRootTiles(hand, null) !== hand, 'a copy, not the same array')
  eq(listDominoRootTiles(hand, gid(6, 6)), [gid(6, 6)])
  eq(listDominoRootTiles(hand, gid(0, 3)), [gid(0, 3)])
  refuses(() => listDominoRootTiles(hand, gid(5, 5)), 'invalid-input', 'mandatory tile not in the hand')
  refuses(() => listDominoRootTiles(hand, 99), 'invalid-input', 'invalid mandatory tile')
  refuses(() => listDominoRootTiles([1, 1], null), 'invalid-input', 'duplicate in hand')
  eq(listDominoRootTiles([], null), [])
})

// ── [7] Начален ход ─────────────────────────────────────────────────────────

check('[7] работни примери: най-голямата двойна; без двойни — най-голям сбор; равен сбор — по-голяма единична стойност', () => {
  const t = gid
  // 1. Двойна над всяка недвойна (и най-голямата двойна от няколко).
  eq(determineDominoOpening({ a: [t(6, 5), t(0, 0)], b: [t(5, 5), t(4, 6)] }), { playerId: 'b', tile: t(5, 5), reason: 'highest-double' })
  eq(determineDominoOpening({ a: [t(6, 5), t(0, 0)], b: [t(4, 6), t(3, 4)] }), { playerId: 'a', tile: t(0, 0), reason: 'highest-double' })
  eq(determineDominoOpening({ a: [t(6, 6), t(5, 5)], b: [t(4, 4), t(6, 5)] }).tile, t(6, 6))
  // 2. Без двойни: най-голям сбор.
  eq(determineDominoOpening({ a: [t(6, 5), t(1, 2)], b: [t(6, 4), t(3, 4)] }), { playerId: 'a', tile: t(6, 5), reason: 'highest-sum' })
  eq(determineDominoOpening({ a: [t(1, 2)], b: [t(0, 1)], c: [t(3, 4)] }).tile, t(3, 4))
  // 3. Равен сбор: 6:2 пред 5:3 (и пред 4:4 — тя е двойна, но тук няма двойни).
  eq(determineDominoOpening({ a: [t(5, 3)], b: [t(6, 2)] }), { playerId: 'b', tile: t(6, 2), reason: 'highest-sum' })
  eq(determineDominoOpening({ a: [t(6, 2)], b: [t(5, 3)] }), { playerId: 'a', tile: t(6, 2), reason: 'highest-sum' })
  eq(determineDominoOpening({ a: [t(5, 3), t(6, 1)], b: [t(4, 3), t(6, 2)] }).tile, t(6, 2)) // 8: 6:2 > 5:3; 7: по-малък сбор
  eq(determineDominoOpening({ a: [t(6, 1), t(5, 2), t(4, 3)] , b: [t(0, 0 + 1)] }).tile, t(6, 1)) // сбор 7: 6:1 > 5:2 > 4:3
  // Двойна 0:0 бие недвойна 6:5 (правилото „двойна първо“).
  eq(determineDominoOpening({ a: [t(6, 5)], b: [t(0, 0)] }).tile, t(0, 0))
})

check('[7] скритите плочки от купчината не участват: най-голямата двойна е в купчината → започва по раздадените', () => {
  // 2 играчи; 6:6 е в купчината, а 5:5 е в ръка → започва 5:5.
  const hand0 = [gid(5, 5), gid(0, 1), gid(0, 2), gid(0, 3), gid(0, 4), gid(0, 5), gid(0, 6)]
  const hand1 = [gid(1, 2), gid(1, 3), gid(1, 4), gid(1, 5), gid(1, 6), gid(2, 3), gid(2, 4)]
  const rest = DOMINO_TILE_IDS.filter((id) => !hand0.includes(id) && !hand1.includes(id))
  const deal = dealDominoFromDeck(['a', 'b'], [...hand0, ...hand1, ...rest], seeded(1))
  ok(deal.boneyard.some((slot) => slot.tile === gid(6, 6)), '6:6 is hidden in the boneyard')
  eq(determineDominoOpening(deal.hands), { playerId: 'a', tile: gid(5, 5), reason: 'highest-double' })
  // Скритата 6:6 не може да е резултатът дори да е най-голямата в играта: резултатът е винаги от ръцете.
  const owners = Object.entries(deal.hands).flatMap(([playerId, hand]) => hand.map((tile) => ({ playerId, tile })))
  ok(owners.some((owner) => owner.tile === determineDominoOpening(deal.hands).tile), 'the opening tile is in a dealt hand')
})

check('[7] целеви раздавания без нито една двойна в ръцете (всички 7 двойни са скрити в купчината)', () => {
  const nonDoubles = DOMINO_TILE_IDS.filter((id) => !isDominoDouble(id))
  const doubles = DOMINO_TILE_IDS.filter((id) => isDominoDouble(id))
  eq([nonDoubles.length, doubles.length], [21, 7])
  let cases = 0
  // 3 играчи: ръцете взимат всички 21 недвойни, купчината е точно 7-те двойни.
  for (let seed = 1; seed <= 1500; seed += 1) {
    const deck = [...shuffleWithDominoRandom(nonDoubles, seeded(seed)), ...shuffleWithDominoRandom(doubles, seeded(seed + 77))]
    const deal = dealDominoFromDeck(['a', 'b', 'c'], deck, seeded(seed))
    const opening = determineDominoOpening(deal.hands)
    eq(opening.tile, gid(6, 5), 'the sum rule picks 6:5 when every non-double is in a hand')
    eq(opening.reason, 'highest-sum')
    eq(opening, { ...oracleOpening(deal.hands), reason: 'highest-sum' })
    cases += 1
  }
  // 2 играчи: ръцете — 14 от недвойните, купчината — 7 двойни + останалите 7 недвойни.
  for (let seed = 1; seed <= 1500; seed += 1) {
    const shuffled = shuffleWithDominoRandom(nonDoubles, seeded(seed))
    const deck = [...shuffled.slice(0, 14), ...shuffleWithDominoRandom([...shuffled.slice(14), ...doubles], seeded(seed + 5))]
    const deal = dealDominoFromDeck(['a', 'b'], deck, seeded(seed))
    ok(Object.values(deal.hands).flat().every((tile) => !isDominoDouble(tile)), 'no doubles in the hands')
    const opening = determineDominoOpening(deal.hands)
    eq(opening.reason, 'highest-sum')
    eq({ playerId: opening.playerId, tile: opening.tile }, oracleOpening(deal.hands))
    cases += 1
  }
  eq(cases, 3000)
})

check('[7] fuzz: 12 000 случайни раздавания (2/3/4 играчи) срещу оракула', () => {
  const coverage = { doubleInBoneyard: 0, topDoubleHidden: 0, noDoublesInHands: 0, doubleOpenings: 0, sumOpenings: 0, byPlayers: { 2: 0, 3: 0, 4: 0 } as Record<number, number> }
  for (let seed = 1; seed <= 12000; seed += 1) {
    const count = 2 + (seed % 3)
    const players = Array.from({ length: count }, (_, index) => `p${index}`)
    const deal = dealDomino(players, seeded(seed * 31 + 7))
    const opening = determineDominoOpening(deal.hands)
    const expected = oracleOpening(deal.hands)
    eq({ playerId: opening.playerId, tile: opening.tile }, expected, `seed ${seed}`)
    ok(deal.hands[opening.playerId]!.includes(opening.tile), 'the opening tile is held by the opening player')
    ok(!deal.boneyard.some((slot) => slot.tile === opening.tile), 'never a hidden tile')
    eq(opening.reason, isDominoDouble(opening.tile) ? 'highest-double' : 'highest-sum')
    const heldDoubles = Object.values(deal.hands).flat().filter((tile) => isDominoDouble(tile))
    coverage.byPlayers[count]! += 1
    if (heldDoubles.length === 0) coverage.noDoublesInHands += 1
    else coverage.doubleOpenings += 1
    if (opening.reason === 'highest-sum') coverage.sumOpenings += 1
    if (deal.boneyard.some((slot) => isDominoDouble(slot.tile))) coverage.doubleInBoneyard += 1
    if (deal.boneyard.some((slot) => slot.tile === gid(6, 6)) && heldDoubles.length > 0) coverage.topDoubleHidden += 1
  }
  console.log(`        покритие: ${JSON.stringify(coverage)}`)
  ok(coverage.doubleInBoneyard > 0 && coverage.topDoubleHidden > 0 && coverage.doubleOpenings > 0, 'hidden-double cases were exercised')
  ok(Object.values(coverage.byPlayers).every((n) => n === 4000), 'equal split between 2, 3 and 4 players')
})

check('[7] изчерпателно: всяка двойка и всяка подредена тройка различни плочки в различни ръце', () => {
  let cases = 0
  for (let a = 0; a < 28; a += 1) {
    for (let b = 0; b < 28; b += 1) {
      if (a === b) continue
      const hands = { p0: [a], p1: [b] }
      const opening = determineDominoOpening(hands)
      eq({ playerId: opening.playerId, tile: opening.tile }, oracleOpening(hands), `pair ${a},${b}`)
      cases += 1
      for (let c = 0; c < 28; c += 1) {
        if (c === a || c === b) continue
        const triple = { p0: [a], p1: [b], p2: [c] }
        const result = determineDominoOpening(triple)
        eq({ playerId: result.playerId, tile: result.tile }, oracleOpening(triple), `triple ${a},${b},${c}`)
        cases += 1
      }
    }
  }
  eq(cases, 28 * 27 + 28 * 27 * 26)
  // Редът по сила е пълен: 28 различни стойности, двойните над недвойните.
  const ranks = DOMINO_TILE_IDS.map((id) => dominoOpeningRank(id))
  eq(new Set(ranks).size, 28)
  const minDouble = Math.min(...DOMINO_TILE_IDS.filter((id) => isDominoDouble(id)).map((id) => dominoOpeningRank(id)))
  const maxNonDouble = Math.max(...DOMINO_TILE_IDS.filter((id) => !isDominoDouble(id)).map((id) => dominoOpeningRank(id)))
  ok(minDouble > maxNonDouble, 'every double outranks every non-double')
})

check('[7] невалидни ръце за начален ход се отказват', () => {
  const cases: Array<[string, unknown]> = [
    ['null', null], ['array', [[1], [2]]], ['one player', { a: [1] }], ['five players', { a: [1], b: [2], c: [3], d: [4], e: [5] }],
    ['same tile in two hands', { a: [1, 2], b: [2, 3] }], ['invalid tile', { a: [1], b: [28] }], ['hand not an array', { a: [1], b: 'x' }],
    ['nothing dealt', { a: [], b: [] }], ['duplicate inside a hand', { a: [1, 1], b: [2] }], ['empty player id', { a: [1], '': [2] }],
    ['string tile', { a: ['1'], b: [2] }],
  ]
  for (const [label, hands] of cases) refuses(() => determineDominoOpening(hands as Record<string, number[]>), 'invalid-input', `opening: ${label}`)
})

// ── [8] Инварианти ──────────────────────────────────────────────────────────

function baseState(): { hands: Record<string, number[]>; boneyard: DominoBoneyardSlot[]; chain: DominoChain } {
  const deal = dealDomino(['a', 'b'], seeded(2026))
  const hands: Record<string, number[]> = { a: [...deal.hands['a']!], b: [...deal.hands['b']!] }
  let chain = placeDominoRootTile(createEmptyDominoChain(), hands['a']![0]!)
  hands['a'] = hands['a']!.slice(1)
  // Няколко валидни хода, докато веригата стане поне 4 плочки.
  const oracle0 = oracleRoot(chain.tiles[0]!.tile)
  let oracle = oracle0
  for (let attempt = 0; attempt < 200 && chain.tiles.length < 5; attempt += 1) {
    const player = attempt % 2 === 0 ? 'b' : 'a'
    const moves = oracleLegalMoves(hands[player]!, oracle)
    if (moves.length === 0) continue
    const move = moves[0]!
    chain = placeDominoTile(chain, move.tile, move.end)
    oracle = oraclePlace(oracle, move.tile, move.end)!
    hands[player] = hands[player]!.filter((tile) => tile !== move.tile)
  }
  assert.ok(chain.tiles.length >= 4, 'base state needs a chain of at least 4 tiles')
  return { hands, boneyard: deal.boneyard, chain }
}

function mutated(edit: (state: ReturnType<typeof baseState>) => void): unknown {
  const state = structuredClone(baseState())
  edit(state)
  return state
}

function expectViolation(label: string, state: unknown, codes: DominoViolationCode[]): void {
  const violations = findDominoInvariantViolations(state)
  const found = new Set(violations.map((violation) => violation.code))
  for (const code of codes) ok(found.has(code), `${label}: expected violation ${code}, found [${[...found].join(', ')}]`)
  refuses(() => assertDominoInvariants(state), 'invariant-violation', label)
}

check('[8] валидните състояния минават (раздаване, верига, всички стъпки на fuzz игрите)', () => {
  const state = baseState()
  eq(findDominoInvariantViolations(state), [])
  assertDominoInvariants(state)
  for (const count of [2, 3, 4]) {
    const players = Array.from({ length: count }, (_, index) => `p${index}`)
    for (let seed = 1; seed <= 200; seed += 1) {
      const deal = dealDomino(players, seeded(seed))
      eq(findDominoInvariantViolations({ hands: deal.hands, boneyard: deal.boneyard, chain: createEmptyDominoChain() }), [])
    }
  }
  // fuzz игрите вече проверяват инвариантите на всяка стъпка в [6]; тук — още един независим пас.
  let states = 0
  for (let seed = 5000; seed < 5600; seed += 1) playRandomGame(seed, (s) => { eq(findDominoInvariantViolations({ hands: s.hands, boneyard: s.boneyard, chain: s.chain }), []); states += 1 })
  ok(states > 1000, 'many states')
})

check('[8] мутации на плочките: дублиране, липса, замяна със същия сбор, невалидни идентификатори', () => {
  const base = baseState()
  const chainTile = base.chain.tiles[0]!.tile
  // Дублирана плочка: плочка от веригата се появява и в ръка.
  expectViolation('tile on the chain and in a hand', mutated((s) => { s.hands['b']![0] = chainTile }), ['tile-duplicate', 'tile-missing'])
  // Една и съща плочка в двете ръце.
  expectViolation('same tile in two hands', mutated((s) => { s.hands['b']![0] = s.hands['a']![0]! }), ['tile-duplicate', 'tile-missing'])
  // Липсваща плочка (изтрита от ръка).
  expectViolation('a tile disappeared', mutated((s) => { s.hands['a']!.pop() }), ['tile-missing'])
  // Липсваща плочка (изтрита от купчината).
  expectViolation('a boneyard tile disappeared', mutated((s) => { s.boneyard.pop() }), ['tile-missing'])
  // Излишна плочка (добавена втори път).
  expectViolation('an extra copy', mutated((s) => { s.hands['a']!.push(s.hands['b']![0]!) }), ['tile-duplicate'])
  // КЛЮЧОВО: замяна с различна плочка със същия сбор — броят остава 28 и сборът остава 168, но множеството е грешно.
  const swapped = structuredClone(base)
  const victim = swapped.hands['b']![1]!
  const victimSum = dominoTilePipSum(victim)
  const donor = [...swapped.hands['a']!, ...swapped.boneyard.map((slot) => slot.tile), ...swapped.chain.tiles.map((entry) => entry.tile)].find((tile) => tile !== victim && dominoTilePipSum(tile) === victimSum)
  ok(donor !== undefined, 'a different tile with the same pip sum exists')
  swapped.hands['b']![1] = donor!
  const allTiles = [...Object.values(swapped.hands).flat(), ...swapped.boneyard.map((slot) => slot.tile), ...swapped.chain.tiles.map((entry) => entry.tile)]
  eq(allTiles.length, 28, 'the count is still 28')
  eq(dominoPipSum(allTiles), 168, 'the pip total is still 168')
  eq(new Set(allTiles).size, 27, 'but the set is no longer the full set')
  expectViolation('same-sum substitution', swapped, ['tile-duplicate', 'tile-missing'])
  // Невалидни идентификатори на всяко място.
  for (const bad of [28, -1, 1.5, '5', null, NaN]) {
    expectViolation(`hand id ${String(bad)}`, mutated((s) => { s.hands['a']![0] = bad as number }), ['tile-id'])
    expectViolation(`boneyard id ${String(bad)}`, mutated((s) => { s.boneyard[0]!.tile = bad as number }), ['tile-id'])
    expectViolation(`chain id ${String(bad)}`, mutated((s) => { s.chain.tiles[1]!.tile = bad as number }), ['tile-id'])
  }
})

check('[8] мутации на купчината: повторен, неправилен или производен идентификатор на позиция', () => {
  expectViolation('duplicate slot id', mutated((s) => { s.boneyard[1]!.slotId = s.boneyard[0]!.slotId }), ['boneyard-slot'])
  for (const bad of ['', 'abc', 'ABCDEF0123456789', '0123456789abcdeg', '0123456789abcdef0', 'slot-7', '12', 12 as unknown as string, null as unknown as string]) {
    expectViolation(`slot id ${JSON.stringify(bad)}`, mutated((s) => { s.boneyard[0]!.slotId = bad }), ['boneyard-slot'])
  }
  expectViolation('boneyard is not an array', mutated((s) => { (s as { boneyard: unknown }).boneyard = {} }), ['structure'])
  expectViolation('slot is not an object', mutated((s) => { (s.boneyard as unknown[])[0] = 5 }), ['structure'])
  expectViolation('boneyard too large', mutated((s) => { (s as { boneyard: unknown }).boneyard = Array.from({ length: 29 }, () => ({ slotId: '0123456789abcdef', tile: 0 })) }), ['structure'])
})

check('[8] мутации на веригата: съседство, краища, ориентация, ред на корена, дублиране', () => {
  const base = baseState()
  // Обръщане на всяка недвойна плочка с поне един съсед → нарушено съседство (корена има собствено правило).
  let flippedChecks = 0
  base.chain.tiles.forEach((entry, index) => {
    if (isDominoDouble(entry.tile) || base.chain.tiles.length < 2) return
    if (index === 0) {
      expectViolation('root flipped', mutated((s) => { s.chain.tiles[0]!.flipped = true }), ['chain-orientation'])
    } else {
      expectViolation(`tile ${index} flipped`, mutated((s) => { s.chain.tiles[index]!.flipped = !s.chain.tiles[index]!.flipped }), ['chain-adjacency'])
    }
    flippedChecks += 1
  })
  ok(flippedChecks > 0, 'at least one tile was flipped')
  expectViolation('left end changed', mutated((s) => { s.chain.ends!.left = (s.chain.ends!.left + 1) % 7 }), ['chain-ends'])
  expectViolation('right end changed', mutated((s) => { s.chain.ends!.right = (s.chain.ends!.right + 1) % 7 }), ['chain-ends'])
  expectViolation('ends missing', mutated((s) => { (s.chain as { ends: unknown }).ends = null }), ['chain-ends'])
  expectViolation('ends are not integers', mutated((s) => { (s.chain.ends as { left: unknown }).left = 1.5 }), ['chain-ends'])
  expectViolation('first tile is not the root', mutated((s) => { s.chain.tiles[0]!.side = 'left' }), ['chain-root'])
  expectViolation('a second root', mutated((s) => { s.chain.tiles[1]!.side = 'root' }), ['chain-root'])
  expectViolation('unknown side', mutated((s) => { (s.chain.tiles[1] as { side: unknown }).side = 'middle' }), ['chain-root'])
  expectViolation('flipped is not a boolean', mutated((s) => { (s.chain.tiles[1] as { flipped: unknown }).flipped = 1 }), ['chain-orientation'])
  expectViolation('a tile twice in the chain', mutated((s) => { s.chain.tiles[1]!.tile = s.chain.tiles[0]!.tile }), ['tile-duplicate'])
  expectViolation('chain is not an object', mutated((s) => { (s as { chain: unknown }).chain = 7 }), ['chain-structure'])
  expectViolation('chain tiles is not an array', mutated((s) => { (s.chain as { tiles: unknown }).tiles = 'x' }), ['chain-structure'])
  expectViolation('chain entry is not an object', mutated((s) => { (s.chain.tiles as unknown[])[1] = null }), ['chain-structure'])
  // Двойна плочка, отбелязана като обърната.
  const withDouble = placeDominoTile(placeDominoRootTile(createEmptyDominoChain(), gid(2, 3)), gid(3, 3), 'right')
  ok(findDominoChainViolations(withDouble).length === 0, 'valid chain with a double')
  const doubleFlipped = structuredClone(withDouble)
  doubleFlipped.tiles[1]!.flipped = true
  eq(findDominoChainViolations(doubleFlipped).map((violation) => violation.code).includes('chain-orientation'), true)
  // Празна верига с краища / непразна без краища.
  eq(findDominoChainViolations({ tiles: [], ends: { left: 1, right: 1 } }).map((violation) => violation.code), ['chain-ends'])
})

check('[8] повредена обща структура: играчи, ръце, състояние', () => {
  expectViolation('one player', mutated((s) => { delete s.hands['b'] }), ['structure'])
  expectViolation('five players', mutated((s) => { for (const id of ['c', 'd', 'e']) s.hands[id] = [] }), ['structure'])
  expectViolation('hand is not an array', mutated((s) => { (s.hands as Record<string, unknown>)['a'] = 'x' }), ['structure'])
  expectViolation('hands is not an object', mutated((s) => { (s as { hands: unknown }).hands = [] }), ['structure'])
  expectViolation('hand is too large', mutated((s) => { s.hands['a'] = Array.from({ length: 29 }, () => 0) }), ['structure'])
  expectViolation('invalid player id', mutated((s) => { s.hands[''] = [] }), ['structure'])
  for (const bad of [null, undefined, 5, 'state', []]) {
    eq(findDominoInvariantViolations(bad).map((violation) => violation.code), ['structure'])
    refuses(() => assertDominoInvariants(bad), 'invariant-violation', `state ${String(bad)}`)
  }
  eq(findDominoInvariantViolations({}).length > 0, true)
})

// ── [9] Чистота ─────────────────────────────────────────────────────────────

check('[9] функциите не променят входа (замразени входове) и не споделят обекти с резултата', () => {
  const players = deepFreeze(['a', 'b', 'c'])
  const deck = deepFreeze([...createShuffledDominoDeck(seeded(1))])
  const dealt = dealDominoFromDeck(players, deck, seeded(2))
  ok(dealt.playerOrder !== (players as unknown), 'playerOrder is a copy')
  dealt.hands['a']!.push(99) // резултатът е изменяем и независим
  eq(deck.length, 28)
  const frozenHands = deepFreeze(json(dealDomino(['a', 'b'], seeded(3)).hands))
  const snapshotHands = JSON.stringify(frozenHands)
  determineDominoOpening(frozenHands)
  eq(JSON.stringify(frozenHands), snapshotHands)

  const chain0 = placeDominoRootTile(createEmptyDominoChain(), gid(3, 4))
  const frozen0 = deepFreeze(json(chain0))
  const before0 = JSON.stringify(frozen0)
  const chain1 = placeDominoTile(frozen0, gid(4, 4), 'right')
  eq(JSON.stringify(frozen0), before0, 'input chain unchanged')
  ok(chain1.tiles[0] !== frozen0.tiles[0] && chain1.ends !== frozen0.ends, 'no shared objects')
  ok(!Object.isFrozen(chain1) && !Object.isFrozen(chain1.tiles[0]), 'the result is a fresh mutable structure')
  chain1.tiles[0]!.flipped = true // мутация на резултата не бива да засяга входа
  eq(JSON.stringify(frozen0), before0)

  const hand = deepFreeze([gid(3, 5), gid(2, 2)])
  const frozenChain = deepFreeze(json(placeDominoTile(chain0, gid(4, 4), 'right')))
  listLegalDominoMoves(hand, frozenChain)
  isLegalDominoMove(hand, frozenChain, { tile: gid(3, 5), end: 'left' })
  listDominoRootTiles(hand, null)
  dominoChainLine(frozenChain)
  assertDominoChain(frozenChain)
  findDominoChainViolations(frozenChain)
  findDominoInvariantViolations(deepFreeze({ hands: { a: [], b: [] }, boneyard: [], chain: json(chain0) }))
  shuffleWithDominoRandom(deepFreeze([1, 2, 3]), seeded(1))
  assertValidDominoDeck(deck)
  assertValidDominoPlayerIds(players)
})

check('[9] всяка функция е детерминирана за едни и същи входове (без скрито състояние)', () => {
  const players = ['a', 'b', 'c', 'd']
  eq(dealDomino(players, seeded(11)), dealDomino(players, seeded(11)))
  const chain = placeDominoRootTile(createEmptyDominoChain(), gid(1, 6))
  eq(placeDominoTile(chain, gid(6, 6), 'right'), placeDominoTile(chain, gid(6, 6), 'right'))
  eq(listLegalDominoMoves([gid(6, 3), gid(1, 1)], chain), listLegalDominoMoves([gid(6, 3), gid(1, 1)], chain))
})

// ── [10] JSON ───────────────────────────────────────────────────────────────

check('[10] JSON сериализация без загуба и еквивалентно поведение след „възстановяване“', () => {
  for (const count of [2, 3, 4]) {
    const players = Array.from({ length: count }, (_, index) => `p${index}`)
    const deal: DominoDeal = dealDomino(players, seeded(500 + count))
    eq(json(deal), deal, `deal for ${count} players`)
    eq(JSON.stringify(json(deal)), JSON.stringify(deal), 'identical bytes')
    eq(determineDominoOpening(json(deal.hands)), determineDominoOpening(deal.hands))
  }
  for (let seed = 1; seed <= 300; seed += 1) {
    playRandomGame(seed, (state) => {
      const restored = json({ hands: state.hands, boneyard: state.boneyard, chain: state.chain })
      eq(restored, { hands: state.hands, boneyard: state.boneyard, chain: state.chain })
      assertDominoInvariants(restored)
      eq(dominoChainLine(restored.chain), dominoChainLine(state.chain))
      for (const player of state.players) {
        const moves = listLegalDominoMoves(state.hands[player]!, state.chain)
        eq(json(moves), moves)
        eq(listLegalDominoMoves(restored.hands[player]!, restored.chain), moves)
        // Ходът върху „възстановената“ верига дава същия резултат като върху оригинала.
        for (const move of moves.slice(0, 2)) eq(placeDominoTile(restored.chain, move.tile, move.end), placeDominoTile(state.chain, move.tile, move.end))
      }
    })
  }
  const opening = determineDominoOpening(dealDomino(['x', 'y'], seeded(1)).hands)
  eq(json(opening), opening)
  const violations = findDominoInvariantViolations({ hands: {}, boneyard: [], chain: createEmptyDominoChain() })
  eq(json(violations), violations)
  ok(violations.length > 0, 'violations are plain data')
})

// ── [11] Изолация ───────────────────────────────────────────────────────────

check('[11] двигателят има само вътрешни зависимости (без Белот, Свара, Човече, SQLite, WebSocket, index.ts)', () => {
  // Етап 1А: осемте файла на основите; Етап 1Б добавя още три (състояние, команди и изглед на рунда) — те се проверяват от check:domino-engine-stage1b.
  const stage1AFiles = [
    'dominoChain.ts', 'dominoDeal.ts', 'dominoInvariants.ts', 'dominoLegalMoves.ts', 'dominoOpening.ts', 'dominoRandom.ts', 'dominoTiles.ts', 'index.ts',
  ]
  const stage1BFiles = ['dominoRound.ts', 'dominoRoundCommands.ts', 'dominoRoundView.ts']
  const stage2AFiles = ['dominoScoring.ts'] // Етап 2А: точкуване (проверява се и от check:domino-engine-stage2a)
  const stage2BFiles = ['dominoMatch.ts', 'dominoMatchCommands.ts', 'dominoMatchView.ts'] // Етап 2Б: мач (проверява се и от check:domino-engine-stage2b)
  const stage2CFiles = ['dominoMatchPlayers.ts', 'dominoMatchBot.ts'] // Етап 2В: статуси на участниците и доверен бот (проверява се и от check:domino-engine-stage2c)
  const stage3BFiles = ['dominoMatchTiming.ts'] // Етап 3Б: игрово време и срокове (проверява се и от check:domino-engine-stage3b)
  const stage3CFiles = ['dominoMatchControl.ts'] // Етап 3В: довършване на хода от бот при поемане (проверява се и от check:domino-engine-stage3c)
  const stage3DFiles = ['dominoBotStrategy.ts'] // Етап 3Д: продуктова стратегия на бота (проверява се и от check:domino-engine-stage3e)
  const expectedFiles = [...stage1AFiles, ...stage1BFiles, ...stage2AFiles, ...stage2BFiles, ...stage2CFiles, ...stage3BFiles, ...stage3CFiles, ...stage3DFiles]
  const dominoRoot = resolve(__dirname, '../src/games/domino')
  // Етап 3Ж добавя отделната папка runtime (проверява се от check:domino-engine-stage3g); двигателят остава в engine.
  // Етап 4А добавя отделната папка persistence (проверява се от check:domino-persistence-stage4a).
  eq(readdirSync(dominoRoot).sort(), ['engine', 'finance', 'integration', 'persistence', 'protocol', 'recovery', 'runtime', 'shutdown', 'store', 'tables'], 'src/games/domino contains the engine, persistence, runtime and store folders')
  const engineDir = join(dominoRoot, 'engine')
  eq(readdirSync(engineDir).sort(), [...expectedFiles].sort(), 'exactly the approved engine files')
  const allowedBuiltins = new Set(['node:crypto'])
  const importPattern = /(?:^|\n)\s*(?:import|export)\s[^;'"]*?\bfrom\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g
  for (const file of expectedFiles) {
    const source = readFileSync(join(engineDir, file), 'utf8')
    ok(!/\brequire\s*\(/.test(source) && !/\bimport\s*\(/.test(source), `${file}: no require()/dynamic import()`)
    const specifiers = [...source.matchAll(importPattern)].map((match) => match[1] ?? match[2]!)
    for (const specifier of specifiers) {
      const local = specifier.startsWith('./') && specifier.endsWith('.js') && expectedFiles.includes(`${specifier.slice(2, -3)}.ts`)
      ok(local || allowedBuiltins.has(specifier), `${file}: unexpected dependency "${specifier}"`)
    }
    if (file !== 'index.ts') ok(specifiers.length > 0 || file === 'dominoTiles.ts', `${file}: imports were parsed`)
    ok(!/\b(process\.env\.(?!NODE_ENV)|console\.|setTimeout|setInterval|Date\.now|Math\.random|fs\b)/.test(source), `${file}: no timers, logging, randomness other than the injected source, or I/O`)
  }
  // Кодът на другите игри не импортира Домино (нищо не е свързано в Етап 1А).
  const gamesDir = resolve(__dirname, '../src/games')
  const srcDir = resolve(__dirname, '../src')
  const stack = [srcDir]
  let scanned = 0
  while (stack.length > 0) {
    const dir = stack.pop()!
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { if (!path.startsWith(join(gamesDir, 'domino'))) stack.push(path) } else if (entry.name.endsWith('.ts')) {
        scanned += 1
        // Домино се свързва със сървъра поетапно: от 5В лобито (integration, protocol, tables) е в index.ts; двигателят и всичко над него — не.
        ok(!/games\/domino\/(engine|runtime|persistence|store|recovery|shutdown)\b/.test(readFileSync(path, 'utf8')), `${path}: must not reference the domino engine yet`)
      }
    }
  }
  ok(scanned > 300, 'the whole server source was scanned')
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 1A: ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

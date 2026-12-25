/**
 * checkDominoEngineStage1B — Етап 1Б на Домино: игрови действия и състояние на един рунд (чиста логика).
 *
 *   [1]  Начало на рунд: 2/3/4 играчи, размери, ред, задължителна начална плочка, невалидни входове
 *   [2]  Работен сценарий (2 играчи, контролирана колода): задължителна плочка, теглене до ход, избор на край при равни краища
 *   [3]  Поставяне: един край — подразбира се; два (и при еднакви стойности) — изричен избор; отказ на невалидни ходове
 *   [4]  Теглене: само от конкретна позиция, стабилни slotId, плочката в края на ръката, без автоматично поставяне
 *   [5]  Изчерпване на купчината, автоматични пасове, последователни пасове, блокиране при 2/3/4 играчи, последна плочка
 *   [6]  Идентичност на командите: повторени, закъснели, бъдещи, от друг рунд, след края; ограничена памет
 *   [7]  Защитен изглед за всеки участник и за наблюдател; проекция на събитията
 *   [8]  Повредено състояние (мутации) → 'invariant-violation'; чистота; JSON без загуба
 *   [9]  Диференциална симулация срещу независим оракул: ≥ 10 000 пълни рунда с 2/3/4 играчи, с валидни и
 *        невалидни команди; след всяка приета команда — 28 уникални плочки, сбор 168, верига, краища
 *   [10] Изолация: двигателят няма зависимости от Белот, Свара, Човече, SQLite, WebSocket или index.ts
 *
 * Оракулът е НЕЗАВИСИМ от двигателя: не импортира нищо от него (освен типове) и работи само с двойки стойности.
 * Всички случайни избори са с фиксирано семе (детерминистични, не могат да са нестабилни).
 *
 * Пускане: npm run check:domino-engine-stage1b (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOMINO_HAND_SIZE,
  DominoEngineError,
  applyDominoRoundCommand,
  assertDominoRoundState,
  cloneDominoRoundState,
  createDominoRound,
  createDominoRoundView,
  createEmptyDominoChain,
  dealDomino,
  dealDominoFromDeck,
  determineDominoOpening,
  findDominoRoundViolations,
  getDominoTurnOptions,
  placeDominoRootTile,
  placeDominoTile,
  projectDominoRoundEvents,
  startDominoRound,
  type DominoChain,
  type DominoMove,
  type DominoPlacementEnd,
  type DominoRoundEvent,
  type DominoRoundState,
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

/** Бързо сравнение на големи обекти: канонична сериализация; при разлика — подробно съобщение от assert. */
function eqFast<T>(actual: T, expected: T, message: string): void {
  assertions += 1
  if (canon(actual) !== canon(expected)) assert.deepStrictEqual(actual, expected, message)
}

function canon(value: unknown): string {
  return JSON.stringify(normalizeForCanon(value))
}

/** Дълбоко копие с подредени ключове; не вика toJSON (сървърните събития го отказват нарочно — Етап 1В). */
function normalizeForCanon(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeForCanon)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, inner]) => [key, normalizeForCanon(inner)]))
  }
  return value
}

/** JSON „кръгов път“ на резултат от команда: състоянието през JSON, събитията през структурно копие (JSON.stringify на сървърни събития е забранен). */
function jsonResult<T>(result: T): T {
  const events = (result as { events?: unknown }).events
  return (events === undefined ? json(result) : { ...json({ ...result, events: undefined }), events: structuredClone(events) }) as T
}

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

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const seeded = (seed: number) => createSeededDominoRandomSourceForTests(seed)

/** Собствен малък генератор за избор на действия (независим от двигателя). */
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

// ── Независим оракул ────────────────────────────────────────────────────────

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
const ALL_IDS = GOLDEN_PAIRS.map((_, index) => index)

type OTile = { id: number; shown: [number, number] }
type OChain = { placed: Array<{ id: number; side: 'root' | 'left' | 'right'; flipped: boolean }>; line: OTile[] }

function oracleRoot(id: number): OChain {
  const [a, b] = GOLDEN_PAIRS[id]!
  return { placed: [{ id, side: 'root', flipped: false }], line: [{ id, shown: [a, b] }] }
}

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

const oracleEnds = (chain: OChain): { left: number; right: number } => ({ left: chain.line[0]!.shown[0], right: chain.line[chain.line.length - 1]!.shown[1] })

function oracleLegalMoves(hand: readonly number[], chain: OChain): DominoMove[] {
  const moves: DominoMove[] = []
  for (const tile of hand) {
    if (oraclePlace(chain, tile, 'left') !== null) moves.push({ tile, end: 'left' })
    if (oraclePlace(chain, tile, 'right') !== null) moves.push({ tile, end: 'right' })
  }
  return moves
}

function oracleOpening(hands: Record<string, number[]>): { playerId: string; tile: number } {
  const all: Array<{ playerId: string; id: number; a: number; b: number }> = []
  for (const [playerId, hand] of Object.entries(hands)) for (const id of hand) all.push({ playerId, id, a: GOLDEN_PAIRS[id]![0], b: GOLDEN_PAIRS[id]![1] })
  const doubles = all.filter((tile) => tile.a === tile.b)
  const pool = doubles.length > 0 ? doubles : all
  pool.sort((p, q) => {
    if (doubles.length > 0) return q.a - p.a
    const sum = q.a + q.b - (p.a + p.b)
    return sum !== 0 ? sum : Math.max(q.a, q.b) - Math.max(p.a, p.b)
  })
  return { playerId: pool[0]!.playerId, tile: pool[0]!.id }
}

// Оракул на рунда: собствено представяне (Map, двойки, линия), собствени правила за ред и пас.

type OSlot = { slotId: string; tile: number }
type OLast = { playerId: string; turnSeq: number; step: number; action: 'place' | 'draw' }
type OEnd = { reason: 'domino'; winnerId: string } | { reason: 'blocked' }
type ORound = {
  roundNo: number
  order: string[]
  starterId: string
  hands: Map<string, number[]>
  boneyard: OSlot[]
  chain: OChain | null
  mandatory: number | null
  current: string | null
  turnSeq: number
  step: number
  passes: number
  last: OLast | null
  end: OEnd | null
}
type OCmd =
  | { type: 'place'; playerId: string; roundNo: number; turnSeq: number; step: number; tile: number; end: unknown }
  | { type: 'draw'; playerId: string; roundNo: number; turnSeq: number; step: number; slotId: string }
type OEvent = Record<string, unknown>

function oracleFromState(state: DominoRoundState): ORound {
  let chain: OChain | null = null
  for (const entry of state.chain.tiles) chain = chain === null ? oracleRoot(entry.tile) : oraclePlace(chain, entry.tile, entry.side as DominoPlacementEnd)
  return {
    roundNo: state.roundNo,
    order: [...state.playerOrder],
    starterId: state.starterId,
    hands: new Map(state.playerOrder.map((id) => [id, [...state.hands[id]!]])),
    boneyard: state.boneyard.map((slot) => ({ slotId: slot.slotId, tile: slot.tile })),
    chain,
    mandatory: state.mandatoryTile,
    current: state.currentPlayerId,
    turnSeq: state.turnSeq,
    step: state.step,
    passes: state.consecutivePasses,
    last: state.lastAccepted === null ? null : { ...state.lastAccepted },
    end: state.end === null ? null : state.end.reason === 'domino' ? { reason: 'domino', winnerId: state.end.winnerId } : { reason: 'blocked' },
  }
}

/** Очакваното състояние в точно формата на двигателя (за сравнение). */
function expectedStateOf(r: ORound): unknown {
  return {
    roundNo: r.roundNo,
    playerOrder: r.order,
    starterId: r.starterId,
    hands: Object.fromEntries(r.order.map((id) => [id, r.hands.get(id)!])),
    boneyard: r.boneyard,
    chain: r.chain === null ? { tiles: [], ends: null } : { tiles: r.chain.placed.map((p) => ({ tile: p.id, side: p.side, flipped: p.flipped })), ends: oracleEnds(r.chain) },
    mandatoryTile: r.mandatory,
    status: r.end === null ? 'playing' : 'finished',
    currentPlayerId: r.current,
    turnSeq: r.turnSeq,
    step: r.step,
    consecutivePasses: r.passes,
    lastAccepted: r.last,
    end: r.end,
  }
}

function oracleHasMove(r: ORound, playerId: string): boolean {
  return r.chain !== null && oracleLegalMoves(r.hands.get(playerId)!, r.chain).length > 0
}

type OTurnOptions = { kind: 'finished' } | { kind: 'root'; tiles: number[] } | { kind: 'place'; moves: DominoMove[] } | { kind: 'draw'; slotIds: string[] }
function oracleOptions(r: ORound): OTurnOptions {
  if (r.end !== null || r.current === null) return { kind: 'finished' }
  const hand = r.hands.get(r.current)!
  if (r.chain === null) return { kind: 'root', tiles: r.mandatory === null ? [...hand] : [r.mandatory] }
  const moves = oracleLegalMoves(hand, r.chain)
  if (moves.length > 0) return { kind: 'place', moves }
  return { kind: 'draw', slotIds: r.boneyard.map((slot) => slot.slotId) }
}

const HEX16 = /^[0-9a-f]{16}$/
function oracleParse(cmd: unknown): OCmd | null {
  if (typeof cmd !== 'object' || cmd === null || Array.isArray(cmd)) return null
  const prototype: unknown = Object.getPrototypeOf(cmd)
  if (prototype !== Object.prototype && prototype !== null) return null
  const c = cmd as Record<string, unknown>
  const required = c.type === 'place' ? ['type', 'playerId', 'roundNo', 'turnSeq', 'step', 'tile'] : c.type === 'draw' ? ['type', 'playerId', 'roundNo', 'turnSeq', 'step', 'slotId'] : null
  if (required === null) return null
  const optional = c.type === 'place' ? ['end'] : []
  const keys = Object.keys(c)
  if (!required.every((key) => keys.includes(key)) || !keys.every((key) => required.includes(key) || optional.includes(key))) return null
  const { playerId, roundNo, turnSeq, step } = c
  if (typeof playerId !== 'string' || playerId.trim() === '' || playerId.length > 128) return null
  const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
  if (!positive(roundNo) || !positive(turnSeq)) return null
  if (typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0 || Object.is(step, -0)) return null
  if (c.type === 'place') {
    const tile = c.tile
    if (typeof tile !== 'number' || !Number.isInteger(tile) || tile < 0 || tile > 27 || Object.is(tile, -0)) return null
    return { type: 'place', playerId, roundNo, turnSeq, step, tile, end: c.end }
  }
  if (typeof c.slotId !== 'string' || !HEX16.test(c.slotId)) return null
  return { type: 'draw', playerId, roundNo, turnSeq, step, slotId: c.slotId }
}

type Rejection =
  | 'malformed-command' | 'wrong-round' | 'unknown-player' | 'duplicate-command' | 'round-finished' | 'stale-command' | 'future-command'
  | 'not-your-turn' | 'tile-not-in-hand' | 'mandatory-tile-required' | 'illegal-placement' | 'end-required' | 'invalid-end'
  | 'draw-forbidden-has-move' | 'draw-forbidden-empty-boneyard' | 'unknown-slot'
const ALL_REJECTIONS: Rejection[] = [
  'malformed-command', 'wrong-round', 'unknown-player', 'duplicate-command', 'round-finished', 'stale-command', 'future-command',
  'not-your-turn', 'tile-not-in-hand', 'mandatory-tile-required', 'illegal-placement', 'end-required', 'invalid-end',
  'draw-forbidden-has-move', 'draw-forbidden-empty-boneyard', 'unknown-slot',
]

/** Решението по документираните правила (редът на проверките е част от договора). */
function oracleDecide(r: ORound, raw: unknown): 'accept' | Rejection {
  const c = oracleParse(raw)
  if (c === null) return 'malformed-command'
  if (c.roundNo !== r.roundNo) return 'wrong-round'
  if (!r.order.includes(c.playerId)) return 'unknown-player'
  if (r.last !== null && r.last.playerId === c.playerId && r.last.turnSeq === c.turnSeq && r.last.step === c.step) return 'duplicate-command'
  if (r.end !== null) return 'round-finished'
  if (c.turnSeq < r.turnSeq || (c.turnSeq === r.turnSeq && c.step < r.step)) return 'stale-command'
  if (c.turnSeq > r.turnSeq || c.step > r.step) return 'future-command'
  if (c.playerId !== r.current) return 'not-your-turn'
  const hand = r.hands.get(c.playerId)!
  if (c.type === 'draw') {
    if (r.chain === null || oracleHasMove(r, c.playerId)) return 'draw-forbidden-has-move'
    if (r.boneyard.length === 0) return 'draw-forbidden-empty-boneyard'
    return r.boneyard.some((slot) => slot.slotId === c.slotId) ? 'accept' : 'unknown-slot'
  }
  if (!hand.includes(c.tile)) return 'tile-not-in-hand'
  if (c.end !== undefined && c.end !== 'left' && c.end !== 'right') return 'invalid-end'
  if (r.chain === null) {
    if (c.end !== undefined) return 'invalid-end'
    if (r.mandatory !== null && c.tile !== r.mandatory) return 'mandatory-tile-required'
    return 'accept'
  }
  const options = oracleLegalMoves(hand, r.chain).filter((move) => move.tile === c.tile)
  if (options.length === 0) return 'illegal-placement'
  if (c.end === undefined) return options.length > 1 ? 'end-required' : 'accept'
  return options.some((move) => move.end === c.end) ? 'accept' : 'illegal-placement'
}

function oraclePass(r: ORound, events: OEvent[]): boolean {
  r.passes += 1
  events.push({ type: 'turn-passed', playerId: r.current, turnSeq: r.turnSeq, consecutivePasses: r.passes })
  if (r.passes < r.order.length) return false
  r.end = { reason: 'blocked' }
  r.current = null
  events.push({ type: 'round-ended', reason: 'blocked' })
  return true
}

function oracleAdvance(r: ORound, events: OEvent[]): void {
  for (let guard = 0; guard < 10; guard += 1) {
    r.current = r.order[(r.order.indexOf(r.current!) + 1) % r.order.length]!
    r.turnSeq += 1
    r.step = 0
    if (r.boneyard.length === 0 && !oracleHasMove(r, r.current)) {
      if (oraclePass(r, events)) return
      continue
    }
    events.push({ type: 'turn-started', playerId: r.current, turnSeq: r.turnSeq })
    return
  }
  throw new Error('oracle: passes did not settle')
}

function oracleApply(r: ORound, raw: unknown): OEvent[] {
  const c = oracleParse(raw)!
  const events: OEvent[] = []
  const hand = r.hands.get(c.playerId)!
  if (c.type === 'place') {
    let end: 'root' | 'left' | 'right'
    if (r.chain === null) { end = 'root'; r.chain = oracleRoot(c.tile) } else {
      const options = oracleLegalMoves(hand, r.chain).filter((move) => move.tile === c.tile)
      end = (c.end ?? options[0]!.end) as 'left' | 'right'
      r.chain = oraclePlace(r.chain, c.tile, end)!
    }
    hand.splice(hand.indexOf(c.tile), 1)
    r.mandatory = null
    r.passes = 0
    r.last = { playerId: c.playerId, turnSeq: c.turnSeq, step: c.step, action: 'place' }
    const placed = r.chain.placed[r.chain.placed.length - 1]!
    events.push({ type: 'tile-placed', playerId: c.playerId, tile: c.tile, end, flipped: placed.flipped, ends: oracleEnds(r.chain), handCount: hand.length })
    if (hand.length === 0) {
      r.end = { reason: 'domino', winnerId: c.playerId }
      r.current = null
      events.push({ type: 'round-ended', reason: 'domino', winnerId: c.playerId })
      return events
    }
    oracleAdvance(r, events)
    return events
  }
  const index = r.boneyard.findIndex((slot) => slot.slotId === c.slotId)
  const [slot] = r.boneyard.splice(index, 1)
  hand.push(slot!.tile)
  r.step += 1
  r.last = { playerId: c.playerId, turnSeq: c.turnSeq, step: c.step, action: 'draw' }
  events.push({ type: 'tile-drawn', playerId: c.playerId, slotId: slot!.slotId, slotIndex: index, tile: slot!.tile, boneyardCount: r.boneyard.length, handCount: hand.length })
  if (r.boneyard.length === 0 && !oracleHasMove(r, c.playerId)) {
    if (!oraclePass(r, events)) oracleAdvance(r, events)
  }
  return events
}

/** Независими проверки на плочките и веригата: точно 28 уникални, сбор 168, съседство, краища. */
function independentInvariants(state: DominoRoundState, r: ORound): void {
  const tiles: number[] = []
  for (const id of state.playerOrder) tiles.push(...state.hands[id]!)
  for (const slot of state.boneyard) tiles.push(slot.tile)
  for (const entry of state.chain.tiles) tiles.push(entry.tile)
  assertions += 3
  if (tiles.length !== 28) assert.fail(`expected 28 tile places, got ${tiles.length}`)
  if (canon([...tiles].sort((p, q) => p - q)) !== canon(ALL_IDS)) assert.fail('the tiles are not exactly the 28 unique tiles')
  if (tiles.reduce((total, id) => total + GOLDEN_PAIRS[id]![0] + GOLDEN_PAIRS[id]![1], 0) !== 168) assert.fail('the pip total is not 168')
  if (r.chain !== null) {
    const line = r.chain.line
    for (let i = 0; i + 1 < line.length; i += 1) if (line[i]!.shown[1] !== line[i + 1]!.shown[0]) assert.fail(`chain tiles ${line[i]!.id} and ${line[i + 1]!.id} do not touch with equal values`)
    for (const tile of line) {
      const [a, b] = GOLDEN_PAIRS[tile.id]!
      if (!((tile.shown[0] === a && tile.shown[1] === b) || (tile.shown[0] === b && tile.shown[1] === a))) assert.fail('a shown tile is not the real tile')
    }
    const ends = oracleEnds(r.chain)
    if (state.chain.ends === null || state.chain.ends.left !== ends.left || state.chain.ends.right !== ends.right) assert.fail('free ends differ')
  }
  // Край на рунда: проверка по определение, независимо от прехода.
  if (r.end !== null) {
    if (r.end.reason === 'domino') {
      if (r.hands.get(r.end.winnerId)!.length !== 0) assert.fail('the winner still has tiles')
    } else {
      const ends = oracleEnds(r.chain!)
      for (const id of r.order) {
        if (r.hands.get(id)!.length === 0) assert.fail('blocked round with an empty hand')
        for (const tile of r.hands.get(id)!) if (GOLDEN_PAIRS[tile]!.some((value) => value === ends.left || value === ends.right)) assert.fail('blocked round, but a tile still fits')
      }
      if (r.boneyard.length !== 0) assert.fail('blocked round with tiles in the boneyard')
    }
  }
}

function compareToOracle(state: DominoRoundState, r: ORound, context: string): void {
  eqFast(state, expectedStateOf(r) as DominoRoundState, `${context}: state`)
  independentInvariants(state, r)
}

// ── Помощници за сценарии ───────────────────────────────────────────────────

type Pair = [number, number]
const slotIdOf = (n: number): string => n.toString(16).padStart(16, '0')

/** Състояние по буквална спецификация; всяка плочка трябва да е точно на едно място (проверява се от двигателя). */
function buildRound(spec: {
  order: string[]
  hands: Record<string, Pair[]>
  boneyard?: Pair[]
  chain?: Array<[number, number, 'root' | 'left' | 'right']>
  current: string
  roundNo?: number
  turnSeq?: number
  step?: number
  passes?: number
  starterId?: string
  mandatory?: Pair | null
  last?: DominoRoundState['lastAccepted']
  /** Къде отиват всички неспоменати плочки: 'boneyard' (в края на купчината) или id на играч (в края на ръката му). */
  rest?: string
}): DominoRoundState {
  const mentioned: Pair[] = [...Object.values(spec.hands).flat(), ...(spec.boneyard ?? []), ...(spec.chain ?? []).map(([a, b]) => [a, b] as Pair)]
  const leftover = spec.rest === undefined ? [] : leftoverPairs(mentioned)
  let chain: DominoChain = createEmptyDominoChain()
  for (const [a, b, side] of spec.chain ?? []) chain = side === 'root' ? placeDominoRootTile(chain, gid(a, b)) : placeDominoTile(chain, gid(a, b), side)
  const state: DominoRoundState = {
    roundNo: spec.roundNo ?? 1,
    playerOrder: [...spec.order],
    starterId: spec.starterId ?? spec.order[0]!,
    hands: Object.fromEntries(spec.order.map((id) => [id, [...(spec.hands[id] ?? []), ...(spec.rest === id ? leftover : [])].map(([a, b]) => gid(a, b))])),
    boneyard: [...(spec.boneyard ?? []), ...(spec.rest === 'boneyard' ? leftover : [])].map(([a, b], index) => ({ slotId: slotIdOf(index + 1), tile: gid(a, b) })),
    chain,
    mandatoryTile: spec.mandatory === undefined || spec.mandatory === null ? null : gid(spec.mandatory[0], spec.mandatory[1]),
    status: 'playing',
    currentPlayerId: spec.current,
    turnSeq: spec.turnSeq ?? 1,
    step: spec.step ?? 0,
    consecutivePasses: spec.passes ?? 0,
    lastAccepted: spec.last ?? null,
    end: null,
  }
  assertDominoRoundState(state)
  return state
}

/** Плочките, които не са споменати. */
function leftoverPairs(used: Pair[]): Pair[] {
  const usedIds = new Set(used.map(([a, b]) => gid(a, b)))
  return GOLDEN_PAIRS.filter((_, id) => !usedIds.has(id)).map(([a, b]) => [a, b] as Pair)
}

function accept(state: DominoRoundState, command: unknown, context: string): { state: DominoRoundState; events: DominoRoundEvent[] } {
  const result = applyDominoRoundCommand(state, command)
  assertions += 1
  if (result.status !== 'accepted') assert.fail(`${context}: expected the command to be accepted, got ${result.reason} (${result.message})`)
  return { state: result.state, events: result.events }
}

function rejected(state: DominoRoundState, command: unknown, reason: Rejection, context: string): void {
  const before = JSON.stringify(state)
  const result = applyDominoRoundCommand(state, command)
  assertions += 2
  if (result.status !== 'rejected') assert.fail(`${context}: expected ${reason}, but the command was accepted`)
  assert.equal(result.reason, reason, `${context}: expected ${reason}, got ${result.reason} (${result.message})`)
  assert.equal(JSON.stringify(state), before, `${context}: a rejected command changed the state`)
}

const place = (state: DominoRoundState, playerId: string, tile: Pair, end?: DominoPlacementEnd) => ({
  type: 'place' as const, playerId, roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step, tile: gid(tile[0], tile[1]), ...(end === undefined ? {} : { end }),
})
const draw = (state: DominoRoundState, playerId: string, slotId: string) => ({
  type: 'draw' as const, playerId, roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step, slotId,
})

// Кръгът от плочки, който затваря всички плочки с 0: 0:0 → 0:1 → 1:2 → 2:0 → 0:3 → 3:4 → 4:0 → 0:5 → 5:6 → 6:0 (краища 0 и 0).
const CIRCUIT: Pair[] = [[0, 0], [0, 1], [1, 2], [2, 0], [0, 3], [3, 4], [4, 0], [0, 5], [5, 6], [6, 0]]
const circuitChain = (count: number): Array<[number, number, 'root' | 'left' | 'right']> => CIRCUIT.slice(0, count).map(([a, b], index) => [a, b, index === 0 ? 'root' : 'right'])

// ── [1] Начало на рунд ──────────────────────────────────────────────────────

check('[1] начало на рунд за 2 / 3 / 4 играчи: 7 плочки, купчина 14 / 7 / 0, празна верига, ред по часовниковата стрелка', () => {
  for (const count of [2, 3, 4]) {
    const players = Array.from({ length: count }, (_, index) => `p${index}`)
    const state = startDominoRound({ roundNo: 1, playerIds: players, starter: { kind: 'opening' }, random: seeded(count) })
    eq(state.playerOrder, players)
    for (const id of players) eq(state.hands[id]!.length, DOMINO_HAND_SIZE)
    eq(state.boneyard.length, 28 - 7 * count)
    eq(state.chain, { tiles: [], ends: null })
    eq([state.status, state.turnSeq, state.step, state.consecutivePasses, state.lastAccepted, state.end], ['playing', 1, 0, 0, null, null])
    assertDominoRoundState(state)
    const opening = oracleOpening(state.hands)
    eq([state.starterId, state.currentPlayerId, state.mandatoryTile], [opening.playerId, opening.playerId, opening.tile])
    // Първа плочка: само задължителната.
    eq(getDominoTurnOptions(state), { kind: 'root', tiles: [opening.tile] })
    ok(JSON.stringify(state).length < 4096, 'the state is small')
  }
})

check('[1] начален играч „player“: произволна плочка, няма задължителна; първият turnSeq може да се зададе', () => {
  const players = ['a', 'b', 'c']
  const state = startDominoRound({ roundNo: 4, playerIds: players, starter: { kind: 'player', playerId: 'c' }, random: seeded(11), firstTurnSeq: 40 })
  eq([state.roundNo, state.starterId, state.currentPlayerId, state.mandatoryTile, state.turnSeq], [4, 'c', 'c', null, 40])
  eq(getDominoTurnOptions(state), { kind: 'root', tiles: [...state.hands.c!] })
})

check('[1] правилото за началния играч съвпада с независимия оракул (1 500 раздавания на 2 / 3 / 4 играчи)', () => {
  for (let seed = 1; seed <= 1500; seed += 1) {
    const count = 2 + (seed % 3)
    const players = Array.from({ length: count }, (_, index) => `q${index}`)
    const state = startDominoRound({ roundNo: 1, playerIds: players, starter: { kind: 'opening' }, random: seeded(seed) })
    const expected = oracleOpening(state.hands)
    eq([state.starterId, state.mandatoryTile], [expected.playerId, expected.tile], `seed ${seed}`)
    eq([state.starterId, state.mandatoryTile], [determineDominoOpening(state.hands).playerId, determineDominoOpening(state.hands).tile])
  }
})

check('[1] невалидно начало на рунд се отказва', () => {
  const deal = dealDomino(['a', 'b'], seeded(5))
  const good = { roundNo: 1, deal, starterId: 'a', mandatoryTile: null }
  assertDominoRoundState(createDominoRound(good))
  refuses(() => createDominoRound({ ...good, roundNo: 0 }), 'invalid-input', 'roundNo 0')
  refuses(() => createDominoRound({ ...good, roundNo: 1.5 }), 'invalid-input', 'roundNo 1.5')
  refuses(() => createDominoRound({ ...good, firstTurnSeq: 0 }), 'invalid-input', 'firstTurnSeq 0')
  refuses(() => createDominoRound({ ...good, starterId: 'zzz' }), 'invalid-input', 'unknown starter')
  refuses(() => createDominoRound({ ...good, mandatoryTile: deal.hands.b![0]! }), 'invalid-input', 'mandatory tile of another player')
  refuses(() => createDominoRound({ ...good, mandatoryTile: 99 }), 'invalid-input', 'mandatory tile out of range')
  refuses(() => createDominoRound({ ...good, deal: { ...deal, hands: { a: deal.hands.a!, b: deal.hands.b!.slice(1) } } }), 'invalid-input', 'hand of 6')
  refuses(() => createDominoRound({ ...good, deal: { ...deal, boneyard: deal.boneyard.slice(1) } }), 'invalid-input', 'boneyard of 13')
  refuses(() => createDominoRound({ ...good, deal: { ...deal, hands: { a: deal.hands.a!, c: deal.hands.b! } } }), 'invalid-input', 'hands do not match the players')
  refuses(() => createDominoRound({ ...good, deal: { ...deal, playerOrder: ['a'] } }), 'invalid-input', 'one player')
  refuses(() => createDominoRound({ ...good, deal: { ...deal, boneyard: deal.boneyard.map((slot, index) => (index === 0 ? { ...slot, slotId: 'nope' } : slot)) } }), 'invalid-input', 'bad slot id')
  const duplicated = deal.hands.b!.map((tile, index) => (index === 0 ? deal.hands.a![0]! : tile))
  refuses(() => createDominoRound({ ...good, deal: { ...deal, hands: { a: deal.hands.a!, b: duplicated } } }), 'invalid-input', 'a tile dealt twice')
  refuses(() => startDominoRound({ roundNo: 1, playerIds: ['a', 'b'], starter: { kind: 'player', playerId: 'x' } }), 'invalid-input', 'unknown starter player')
  refuses(() => startDominoRound({ roundNo: 1, playerIds: ['a', 'b'], starter: { kind: 'nobody' } as never }), 'invalid-input', 'bad starter kind')
  refuses(() => startDominoRound({ roundNo: 1, playerIds: ['a'], starter: { kind: 'opening' } }), 'invalid-input', 'one player')
  refuses(() => startDominoRound({ roundNo: 1, playerIds: ['a', 'a'], starter: { kind: 'opening' } }), 'invalid-input', 'duplicate players')
  refuses(() => startDominoRound(null as never), 'invalid-input', 'null input')
})

check('[1] име на играч „__proto__“ не чупи състоянието и командите', () => {
  const state = startDominoRound({ roundNo: 1, playerIds: ['__proto__', 'bob'], starter: { kind: 'player', playerId: '__proto__' }, random: seeded(3) })
  assertDominoRoundState(state)
  ok(Object.keys(state.hands).includes('__proto__'), 'own property')
  const tile = state.hands['__proto__']![0]!
  const step = accept(state, { type: 'place', playerId: '__proto__', roundNo: 1, turnSeq: 1, step: 0, tile }, 'proto place')
  eq(step.state.hands['__proto__']!.length, 6)
  eq(step.state.currentPlayerId, 'bob')
  const view = createDominoRoundView(step.state, '__proto__')
  eq(view.own!.hand.length, 6)
  eq(json(cloneDominoRoundState(step.state)), json(step.state))
})

// ── [2] Работен сценарий ────────────────────────────────────────────────────

/** ann: всички 7 двойни; bob: без нито една плочка с 6; купчината е подредена така, че bob да тегли пет пъти. */
function scenarioDeck(): number[] {
  const ann: Pair[] = [[6, 6], [0, 0], [1, 1], [2, 2], [3, 3], [4, 4], [5, 5]]
  const bob: Pair[] = [[0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [1, 2], [1, 3]]
  const yard: Pair[] = [[1, 4], [1, 5], [2, 3], [2, 4], [2, 5], [0, 6], [3, 4], [3, 5], [4, 5], [1, 6], [2, 6], [3, 6], [4, 6], [5, 6]]
  const all = [...ann, ...bob, ...yard]
  assert.equal(new Set(all.map(([a, b]) => gid(a, b))).size, 28)
  return all.map(([a, b]) => gid(a, b))
}

check('[2] работен пример: задължителна 6:6, bob тегли до плочка, изборът на край е изричен и при еднакви краища', () => {
  const deal = dealDominoFromDeck(['ann', 'bob'], scenarioDeck(), seeded(7))
  const opening = determineDominoOpening(deal.hands)
  eq([opening.playerId, opening.tile], ['ann', gid(6, 6)])
  let state = createDominoRound({ roundNo: 1, deal, starterId: 'ann', mandatoryTile: opening.tile })
  const slots = state.boneyard.map((slot) => slot.slotId)
  eq(slots.length, 14)

  // ann: само 6:6 е позволена; друга плочка, невалиден край и чужда плочка се отказват.
  rejected(state, place(state, 'ann', [5, 5]), 'mandatory-tile-required', 'wrong first tile')
  rejected(state, place(state, 'ann', [6, 6], 'left'), 'invalid-end', 'first tile has no end')
  rejected(state, place(state, 'ann', [0, 1]), 'tile-not-in-hand', 'bob\'s tile')
  rejected(state, place(state, 'bob', [0, 1]), 'not-your-turn', 'wrong player')
  rejected(state, draw(state, 'ann', slots[0]!), 'draw-forbidden-has-move', 'draw on an empty chain')
  let step = accept(state, place(state, 'ann', [6, 6]), 'ann opens')
  state = step.state
  eq(step.events, [
    { type: 'tile-placed', playerId: 'ann', tile: gid(6, 6), end: 'root', flipped: false, ends: { left: 6, right: 6 }, handCount: 6 },
    { type: 'turn-started', playerId: 'bob', turnSeq: 2 },
  ])
  eq([state.currentPlayerId, state.turnSeq, state.step, state.mandatoryTile], ['bob', 2, 0, null])

  // bob няма 6 → трябва да тегли; не може да постави нищо.
  eq(getDominoTurnOptions(state), { kind: 'draw', slotIds: slots })
  rejected(state, place(state, 'bob', [0, 1], 'left'), 'illegal-placement', 'no match')
  for (let i = 0; i < 5; i += 1) {
    step = accept(state, draw(state, 'bob', slots[i]!), `draw ${i}`)
    state = step.state
    eq(step.events.length, 1)
    eq([state.currentPlayerId, state.turnSeq, state.step], ['bob', 2, i + 1], 'bob keeps the turn')
  }
  // Останалите позиции пазят идентичността и реда си; изтеглените плочки са в края на ръката по реда на теглене.
  eq(state.boneyard.map((slot) => slot.slotId), slots.slice(5))
  eq(state.hands.bob, [...deal.hands.bob!, gid(1, 4), gid(1, 5), gid(2, 3), gid(2, 4), gid(2, 5)])
  eq(state.chain.tiles.length, 1, 'a drawn tile is never placed automatically')
  // Шестото теглене носи 0:6 — вече има ход.
  step = accept(state, draw(state, 'bob', slots[5]!), 'draw 5')
  state = step.state
  eq(state.hands.bob!.at(-1), gid(0, 6))
  eq(state.boneyard.length, 8)
  eq(state.chain.tiles.length, 1, 'the matching drawn tile is not placed automatically')
  eq([state.currentPlayerId, state.step], ['bob', 6])
  rejected(state, draw(state, 'bob', slots[6]!), 'draw-forbidden-has-move', 'draw with a legal move')
  // 0:6 пасва и на двата края (и двата са 6): изричен избор.
  rejected(state, place(state, 'bob', [0, 6]), 'end-required', 'both ends equal')
  rejected(state, place(state, 'bob', [0, 6], 'middle' as DominoPlacementEnd), 'invalid-end', 'end value')
  const before = JSON.stringify(state)
  step = accept(state, place(state, 'bob', [0, 6], 'left'), 'bob places 0:6 on the left')
  eq(JSON.stringify(state), before, 'the input state is untouched')
  state = step.state
  eq(step.events, [
    { type: 'tile-placed', playerId: 'bob', tile: gid(0, 6), end: 'left', flipped: false, ends: { left: 0, right: 6 }, handCount: 12 },
    { type: 'turn-started', playerId: 'ann', turnSeq: 3 },
  ])
  eq(state.chain.ends, { left: 0, right: 6 })
  eq([state.currentPlayerId, state.turnSeq, state.step, state.consecutivePasses], ['ann', 3, 0, 0])

  // ann: само 0:0 пасва (ляв край 0) → единственият край се подразбира.
  eq(getDominoTurnOptions(state), { kind: 'place', moves: [{ tile: gid(0, 0), end: 'left' }] })
  rejected(state, place(state, 'ann', [0, 0], 'right'), 'illegal-placement', 'the other end does not match')
  step = accept(state, place(state, 'ann', [0, 0]), 'ann: single end is implied')
  state = step.state
  eq(state.chain.tiles.map((entry) => [entry.tile, entry.side]), [[gid(6, 6), 'root'], [gid(0, 6), 'left'], [gid(0, 0), 'left']])
  eq(state.chain.ends, { left: 0, right: 6 }, 'a double keeps the end value')
  eq(state.hands.ann, [gid(1, 1), gid(2, 2), gid(3, 3), gid(4, 4), gid(5, 5)], 'the order of the hand is preserved')
  eq([state.currentPlayerId, state.turnSeq], ['bob', 4])
  assertDominoRoundState(state)
})


// ── Изпълнение с независим оракул (за буквалните сценарии) ───────────────────

class Run {
  state: DominoRoundState
  oracle: ORound

  constructor(state: DominoRoundState) {
    this.state = state
    this.oracle = oracleFromState(state)
    compareToOracle(state, this.oracle, 'initial state')
  }

  /** Приета команда: оракулът я приема, събитията и новото състояние съвпадат с оракула. */
  ok(command: unknown, context: string): DominoRoundEvent[] {
    eq(oracleDecide(this.oracle, command), 'accept', `${context}: the oracle accepts`)
    const result = accept(this.state, command, context)
    const expected = oracleApply(this.oracle, command)
    eqFast(result.events, expected as unknown as DominoRoundEvent[], `${context}: events`)
    this.state = result.state
    compareToOracle(this.state, this.oracle, context)
    return result.events
  }

  /** Отказана команда: оракулът дава същата причина и състоянието не се променя. */
  no(command: unknown, reason: Rejection, context: string): void {
    eq(oracleDecide(this.oracle, command), reason, `${context}: the oracle's reason`)
    rejected(this.state, command, reason, context)
  }

  place(playerId: string, tile: Pair, end?: DominoPlacementEnd): ReturnType<typeof place> { return place(this.state, playerId, tile, end) }
  draw(playerId: string, slot: number): ReturnType<typeof draw> { return draw(this.state, playerId, slotIdOf(slot)) }
}

// ── [3] Поставяне ───────────────────────────────────────────────────────────

check('[3] поставяне в двата края: единият край се подразбира, при два (дори равни) е нужен изричен избор', () => {
  // Краища 2 и 5 (2:3 + 3:5); ръката на a: 2:5 (и двата края), 5:5 (само десния), 2:2 (само левия), 4:6 (никой).
  const spec = {
    order: ['a', 'b'], chain: [[2, 3, 'root'], [3, 5, 'right']] as Array<[number, number, 'root' | 'left' | 'right']>,
    hands: { a: [[2, 5], [5, 5], [2, 2], [4, 6]] as Pair[] }, current: 'a', rest: 'b',
  }
  const base = new Run(buildRound(spec))
  eq(base.state.chain.ends, { left: 2, right: 5 })
  eq(getDominoTurnOptions(base.state), { kind: 'place', moves: [
    { tile: gid(2, 5), end: 'left' }, { tile: gid(2, 5), end: 'right' }, { tile: gid(5, 5), end: 'right' }, { tile: gid(2, 2), end: 'left' },
  ] })
  base.no(base.place('a', [4, 6]), 'illegal-placement', '4:6 fits nowhere')
  base.no(base.place('a', [4, 6], 'left'), 'illegal-placement', '4:6 on a chosen end')
  base.no(base.place('a', [2, 5]), 'end-required', '2:5 fits both ends')
  base.no(base.place('a', [5, 5], 'left'), 'illegal-placement', '5:5 on the left end (2)')
  base.no(base.place('a', [2, 2], 'right'), 'illegal-placement', '2:2 on the right end (5)')
  base.no({ ...base.place('a', [2, 5]), end: 'middle' }, 'invalid-end', 'unknown end value')
  base.no({ ...base.place('a', [2, 5]), end: null }, 'invalid-end', 'null end')

  const left = new Run(base.state)
  left.ok(left.place('a', [2, 5], 'left'), '2:5 on the left')
  eq(left.state.chain.ends, { left: 5, right: 5 })
  eq(left.state.chain.tiles.at(-1), { tile: gid(2, 5), side: 'left', flipped: true })

  const right = new Run(base.state)
  right.ok(right.place('a', [2, 5], 'right'), '2:5 on the right')
  eq(right.state.chain.ends, { left: 2, right: 2 })
  eq(right.state.chain.tiles.at(-1), { tile: gid(2, 5), side: 'right', flipped: true })

  const single = new Run(base.state)
  single.ok(single.place('a', [5, 5]), '5:5: one end → implied')
  eq(single.state.chain.ends, { left: 2, right: 5 }, 'a double does not branch and keeps the end value')
  eq(single.state.chain.tiles.at(-1), { tile: gid(5, 5), side: 'right', flipped: false })

  const explicit = new Run(base.state)
  explicit.ok(explicit.place('a', [2, 2], 'left'), '2:2 with the only valid end given explicitly')
  eq(explicit.state.chain.tiles.at(-1), { tile: gid(2, 2), side: 'left', flipped: false })
})

check('[3] равни краища (6 и 6): плочка, която пасва, дава и двата хода — никога автоматичен избор', () => {
  const spec = {
    order: ['a', 'b', 'c'], chain: [[6, 6, 'root']] as Array<[number, number, 'root' | 'left' | 'right']>,
    hands: { a: [[5, 6], [0, 1]] as Pair[], b: [[1, 2]] as Pair[] }, current: 'a', rest: 'c',
  }
  const base = new Run(buildRound(spec))
  eq(base.state.chain.ends, { left: 6, right: 6 })
  eq(getDominoTurnOptions(base.state), { kind: 'place', moves: [{ tile: gid(5, 6), end: 'left' }, { tile: gid(5, 6), end: 'right' }] })
  base.no(base.place('a', [5, 6]), 'end-required', 'no automatic choice at equal ends')
  for (const end of ['left', 'right'] as const) {
    const run = new Run(base.state)
    run.ok(run.place('a', [5, 6], end), `5:6 on ${end}`)
    eq(run.state.chain.ends, end === 'left' ? { left: 5, right: 6 } : { left: 6, right: 5 })
    eq(run.state.chain.tiles.at(-1)!.flipped, end === 'right', 'the tile is turned so the equal value touches the chain')
  }
})

check('[3] първата плочка: няма край за избор; в първия рунд е само задължителната', () => {
  const deal = dealDominoFromDeck(['ann', 'bob'], scenarioDeck(), seeded(7))
  const free = new Run(createDominoRound({ roundNo: 1, deal, starterId: 'ann', mandatoryTile: null }))
  eq(getDominoTurnOptions(free.state), { kind: 'root', tiles: deal.hands.ann! })
  free.no(free.place('ann', [3, 3], 'left'), 'invalid-end', 'first tile with an end')
  free.no(free.place('ann', [3, 3], null as never), 'invalid-end', 'first tile with a null end')
  free.ok(free.place('ann', [3, 3]), 'a free first tile')
  eq(free.state.chain.ends, { left: 3, right: 3 })
  eq(free.state.mandatoryTile, null)
  const forced = new Run(createDominoRound({ roundNo: 1, deal, starterId: 'ann', mandatoryTile: gid(6, 6) }))
  eq(getDominoTurnOptions(forced.state), { kind: 'root', tiles: [gid(6, 6)] })
  forced.no(forced.place('ann', [3, 3]), 'mandatory-tile-required', 'only the mandatory tile')
  forced.ok(forced.place('ann', [6, 6]), 'the mandatory tile')
  eq(forced.state.mandatoryTile, null, 'the obligation is cleared after the first tile')
})

check('[3] неправилно оформени и невалидни команди се отказват без промяна на състоянието', () => {
  const deal = dealDominoFromDeck(['ann', 'bob'], scenarioDeck(), seeded(7))
  const run = new Run(createDominoRound({ roundNo: 1, deal, starterId: 'ann', mandatoryTile: gid(6, 6) }))
  const good = run.place('ann', [6, 6])
  const cases: Array<[string, unknown, Rejection]> = [
    ['null', null, 'malformed-command'],
    ['undefined', undefined, 'malformed-command'],
    ['number', 5, 'malformed-command'],
    ['string', 'place', 'malformed-command'],
    ['array', [good], 'malformed-command'],
    ['empty object', {}, 'malformed-command'],
    ['unknown type', { ...good, type: 'pass' }, 'malformed-command'],
    ['voluntary pass', { type: 'pass', playerId: 'ann', roundNo: 1, turnSeq: 1, step: 0 }, 'malformed-command'],
    ['missing tile', { ...good, tile: undefined }, 'malformed-command'],
    ['tile as a string', { ...good, tile: '27' }, 'malformed-command'],
    ['tile out of range', { ...good, tile: 28 }, 'malformed-command'],
    ['negative tile', { ...good, tile: -1 }, 'malformed-command'],
    ['fractional tile', { ...good, tile: 27.5 }, 'malformed-command'],
    ['NaN tile', { ...good, tile: Number.NaN }, 'malformed-command'],
    ['negative zero step', { ...good, step: -0 }, 'malformed-command'],
    ['negative step', { ...good, step: -1 }, 'malformed-command'],
    ['zero turnSeq', { ...good, turnSeq: 0 }, 'malformed-command'],
    ['zero roundNo', { ...good, roundNo: 0 }, 'malformed-command'],
    ['infinite turnSeq', { ...good, turnSeq: Number.POSITIVE_INFINITY }, 'malformed-command'],
    ['empty player', { ...good, playerId: '' }, 'malformed-command'],
    ['numeric player', { ...good, playerId: 7 }, 'malformed-command'],
    ['extra field', { ...good, score: 100 }, 'malformed-command'],
    ['draw with a tile field', { type: 'draw', playerId: 'ann', roundNo: 1, turnSeq: 1, step: 0, slotId: slotIdOf(1), tile: 3 }, 'malformed-command'],
    ['draw by tile id', { type: 'draw', playerId: 'ann', roundNo: 1, turnSeq: 1, step: 0, tile: 3 }, 'malformed-command'],
    ['draw with a numeric slot', { type: 'draw', playerId: 'ann', roundNo: 1, turnSeq: 1, step: 0, slotId: 3 }, 'malformed-command'],
    ['draw with a short slot', { type: 'draw', playerId: 'ann', roundNo: 1, turnSeq: 1, step: 0, slotId: 'abc' }, 'malformed-command'],
    ['draw with an uppercase slot', { type: 'draw', playerId: 'ann', roundNo: 1, turnSeq: 1, step: 0, slotId: 'ABCDEF0123456789' }, 'malformed-command'],
    ['class instance', new (class Command { type = 'place'; playerId = 'ann'; roundNo = 1; turnSeq = 1; step = 0; tile = 27 })(), 'malformed-command'],
    ['other round', { ...good, roundNo: 2 }, 'wrong-round'],
    ['unknown player', { ...good, playerId: 'eve' }, 'unknown-player'],
    ['other player', { ...good, playerId: 'bob' }, 'not-your-turn'],
    ['bob\'s tile', { ...good, tile: deal.hands.bob![0] }, 'tile-not-in-hand'],
    ['future turn', { ...good, turnSeq: 2 }, 'future-command'],
    ['future step', { ...good, step: 1 }, 'future-command'],
    ['wrong first tile', { ...good, tile: gid(5, 5) }, 'mandatory-tile-required'],
  ]
  for (const [name, command, reason] of cases) run.no(command, reason, name)
  // JSON от клиент: „end“ липсва или е undefined — и двете са „не е зададен“.
  run.ok({ ...good, end: undefined }, 'an undefined end is the same as no end')
})

// ── [4] Теглене ─────────────────────────────────────────────────────────────

function drawScenario(): DominoRoundState {
  // Върху 0:0 (краища 0 и 0): a няма 0 → тегли; купчината започва с 3:4, 1:4, 0:4 (после останалите плочки без 0 до края — не се теглят).
  return buildRound({
    order: ['a', 'b', 'c'], chain: [[0, 0, 'root']],
    hands: { a: [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6], [1, 2]], b: [[0, 1], [1, 3]], c: [[0, 3], [2, 4]] },
    boneyard: [[3, 4], [1, 4], [0, 4]], current: 'a', rest: 'b',
  })
}

check('[4] теглене само от конкретна позиция: плочката отива в края на ръката, останалите позиции пазят идентичността си', () => {
  const run = new Run(drawScenario())
  const slots = run.state.boneyard.map((slot) => slot.slotId)
  eq(slots, [slotIdOf(1), slotIdOf(2), slotIdOf(3)])
  eq(getDominoTurnOptions(run.state), { kind: 'draw', slotIds: slots })
  const handBefore = [...run.state.hands.a!]
  // Избира се ВТОРАТА позиция (1:4) — не първата.
  const firstDraw = run.draw('a', 2)
  const events = run.ok(firstDraw, 'draw the second slot')
  eq(events, [{ type: 'tile-drawn', playerId: 'a', slotId: slotIdOf(2), slotIndex: 1, tile: gid(1, 4), boneyardCount: 2, handCount: 8 }])
  eq(run.state.hands.a, [...handBefore, gid(1, 4)], 'the new tile is at the end; the order is preserved')
  eq(run.state.boneyard.map((slot) => slot.slotId), [slotIdOf(1), slotIdOf(3)], 'the other slots keep their ids and order')
  eq([run.state.currentPlayerId, run.state.turnSeq, run.state.step], ['a', 1, 1], 'the player keeps the turn; the step grows')
  eq(run.state.chain.tiles.length, 1)
  // Още няма ход (1:4 не пасва) → може да тегли пак; използваната позиция вече не съществува.
  run.no(firstDraw, 'duplicate-command', 'the same command again')
  run.no({ ...firstDraw, slotId: slotIdOf(3) }, 'duplicate-command', 'the same identity with another slot')
  run.no(run.draw('a', 4), 'unknown-slot', 'a slot that never existed')
  run.no(run.draw('a', 2), 'unknown-slot', 'a used slot id with the new identity')
  // Третата позиция носи 0:4 → играчът вече има ход; тегленето се забранява, а плочката НЕ се поставя автоматично.
  run.ok(run.draw('a', 3), 'draw the third slot')
  eq(run.state.hands.a!.at(-1), gid(0, 4))
  eq(run.state.chain.tiles.length, 1, 'no automatic placement of the drawn tile')
  eq([run.state.currentPlayerId, run.state.step], ['a', 2])
  run.no(run.draw('a', 1), 'draw-forbidden-has-move', 'a legal move exists')
  // Равни краища (0 и 0) → изричен избор.
  run.no(run.place('a', [0, 4]), 'end-required', 'the drawn tile fits both equal ends')
  const events2 = run.ok(run.place('a', [0, 4], 'right'), 'the player places the drawn tile himself')
  eq(events2[0], { type: 'tile-placed', playerId: 'a', tile: gid(0, 4), end: 'right', flipped: false, ends: { left: 0, right: 4 }, handCount: 8 })
  eq(run.state.hands.a, [gid(1, 1), gid(2, 2), gid(3, 3), gid(4, 4), gid(5, 5), gid(6, 6), gid(1, 2), gid(1, 4)])
  eq(run.state.boneyard.map((slot) => slot.slotId), [slotIdOf(1)], 'the remaining slot is untouched')
})

check('[4] тегленето не приема идентификатор на плочка и не е позволено на друг играч', () => {
  const run = new Run(drawScenario())
  const base = { type: 'draw', playerId: 'a', roundNo: 1, turnSeq: 1, step: 0 }
  run.no({ ...base, tile: gid(3, 4) }, 'malformed-command', 'tile id in place of a slot')
  run.no({ ...base, slotId: gid(3, 4) }, 'malformed-command', 'numeric slot id')
  run.no({ ...base, slotId: String(gid(3, 4)) }, 'malformed-command', 'tile id as a string')
  run.no({ ...base, slotId: slotIdOf(1), tile: gid(3, 4) }, 'malformed-command', 'slot and tile together')
  run.no({ ...base, playerId: 'b', slotId: slotIdOf(1) }, 'not-your-turn', 'another player')
  run.no({ ...base, playerId: 'zed', slotId: slotIdOf(1) }, 'unknown-player', 'unknown player')
  run.no({ ...base, slotId: slotIdOf(9) }, 'unknown-slot', 'unknown slot')
  run.no({ ...base, slotId: 'ffffffffffffffff' }, 'unknown-slot', 'well-formed but unknown slot')
  run.ok({ ...base, slotId: slotIdOf(1) }, 'a real slot')
})

check('[4] с 2 / 3 / 4 играчи: теглене възможно само при 2 и 3 (купчина 14 / 7); при 4 няма купчина и няма теглене', () => {
  for (const count of [2, 3, 4]) {
    const players = Array.from({ length: count }, (_, index) => `p${index}`)
    let drawable = false
    for (let seed = 1; seed <= 400; seed += 1) {
      const run = new Run(startDominoRound({ roundNo: 1, playerIds: players, starter: { kind: 'opening' }, random: seeded(seed * 7 + count) }))
      const rng = makeRng(seed)
      for (let guard = 0; guard < 200 && run.oracle.end === null; guard += 1) {
        const options = oracleOptions(run.oracle)
        if (options.kind === 'finished') break
        if (options.kind === 'draw') {
          drawable = true
          ok(count < 4, 'the boneyard exists only with 2 or 3 players')
          run.ok({ type: 'draw', playerId: run.oracle.current, roundNo: 1, turnSeq: run.state.turnSeq, step: run.state.step, slotId: options.slotIds[Math.floor(rng() * options.slotIds.length)] }, 'draw')
        } else if (options.kind === 'root') run.ok({ type: 'place', playerId: run.oracle.current, roundNo: 1, turnSeq: run.state.turnSeq, step: run.state.step, tile: options.tiles[0] }, 'root')
        else {
          const move = options.moves[Math.floor(rng() * options.moves.length)]!
          run.ok({ type: 'place', playerId: run.oracle.current, roundNo: 1, turnSeq: run.state.turnSeq, step: run.state.step, tile: move.tile, end: move.end }, 'place')
        }
      }
      ok(run.oracle.end !== null, 'the round ended')
    }
    eq(drawable, count < 4, `draws happen exactly when a boneyard exists (${count} players)`)
  }
})

// ── [5] Изчерпване на купчината, пасове, блокиране, последна плочка ─────────

/** Останалите 18 плочки (без кръга) разпределени по броя от `counts`. */
function splitLeftover(counts: number[]): Pair[][] {
  const rest = leftoverPairs(CIRCUIT)
  eq(rest.length, 18)
  ok(rest.every(([a, b]) => a !== 0 && b !== 0), 'the 18 leftover tiles have no 0 (all zero tiles are in the circuit)')
  let offset = 0
  return counts.map((count) => { const part = rest.slice(offset, offset + count); offset += count; return part })
}

check('[5] изчерпване на купчината: играчът тегли всичко, после автоматичен пас; всички подред пасуват → блокиран (2 играчи)', () => {
  const [annHand, bobHand, yard] = splitLeftover([7, 7, 4]) as [Pair[], Pair[], Pair[]]
  const run = new Run(buildRound({ order: ['ann', 'bob'], chain: circuitChain(10), hands: { ann: annHand, bob: bobHand }, boneyard: yard, current: 'ann', turnSeq: 5 }))
  eq(run.state.chain.ends, { left: 0, right: 0 })
  eq(getDominoTurnOptions(run.state), { kind: 'draw', slotIds: [1, 2, 3, 4].map(slotIdOf) })
  // Никой няма 0, значи никой няма ход. Три теглене не завършват хода.
  for (const [index, slot] of [3, 1, 4].entries()) {
    const events = run.ok(run.draw('ann', slot), `draw #${index + 1}`)
    eq(events.length, 1)
    eq([run.state.status, run.state.currentPlayerId, run.state.turnSeq, run.state.step, run.state.consecutivePasses], ['playing', 'ann', 5, index + 1, 0])
  }
  // Последното теглене изчерпва купчината: пас на ann (turnSeq 5), пас на bob (6) → блокиран.
  const lastCommand = run.draw('ann', 2)
  const last = run.ok(lastCommand, 'draw the last tile')
  eq(last, [
    { type: 'tile-drawn', playerId: 'ann', slotId: slotIdOf(2), slotIndex: 0, tile: gid(...yard[1]!), boneyardCount: 0, handCount: 11 },
    { type: 'turn-passed', playerId: 'ann', turnSeq: 5, consecutivePasses: 1 },
    { type: 'turn-passed', playerId: 'bob', turnSeq: 6, consecutivePasses: 2 },
    { type: 'round-ended', reason: 'blocked' },
  ])
  const s = run.state
  eq([s.status, s.currentPlayerId, s.end, s.consecutivePasses, s.turnSeq, s.boneyard.length], ['finished', null, { reason: 'blocked' }, 2, 6, 0])
  eq([s.hands.ann!.length, s.hands.bob!.length], [11, 7], 'the hands are kept for the later scoring')
  eq(s.hands.ann!.slice(0, 7), annHand.map(([a, b]) => gid(a, b)))
  ok(!('score' in s) && !('points' in s) && !('winnerId' in s), 'no scoring in Stage 1B')
  // След края нищо не променя състоянието.
  run.no(lastCommand, 'duplicate-command', 'replay of the last command')
  run.no({ type: 'draw', playerId: 'bob', roundNo: 1, turnSeq: 6, step: 0, slotId: slotIdOf(1) }, 'round-finished', 'bob after the end')
  run.no({ type: 'place', playerId: 'ann', roundNo: 1, turnSeq: 6, step: 0, tile: s.hands.ann![0] }, 'round-finished', 'ann after the end')
  run.no({ type: 'place', playerId: 'ann', roundNo: 2, turnSeq: 7, step: 0, tile: s.hands.ann![0] }, 'wrong-round', 'a command of the next round')
  rejected(s, { type: 'draw', playerId: 'ann', roundNo: 1, turnSeq: 6, step: 1, slotId: slotIdOf(1) }, 'round-finished', 'future identity after the end')
})

check('[5] блокиране при 3 и 4 играчи: последователни пасове (по един на играч), всички събития по ред; турнът минава по часовниковата стрелка', () => {
  for (const count of [3, 4]) {
    const order = ['A', 'B', 'C', 'D'].slice(0, count)
    const parts = splitLeftover(count === 3 ? [4, 7, 7] : [3, 5, 5, 5])
    const hands: Record<string, Pair[]> = { A: [[6, 0], ...parts[0]!] }
    order.slice(1).forEach((id, index) => { hands[id] = parts[index + 1]! })
    const spec = { order, chain: circuitChain(9), hands, current: 'A', turnSeq: 10 }
    const base = new Run(buildRound(spec))
    eq(base.state.chain.ends, { left: 0, right: 6 })
    base.no(base.place('A', [6, 0]), 'end-required', '6:0 fits both ends')
    const run = new Run(base.state)
    const events = run.ok(run.place('A', [6, 0], 'right'), 'A closes the circuit')
    const passes = order.slice(1).concat(['A'])
    eq(events, [
      { type: 'tile-placed', playerId: 'A', tile: gid(6, 0), end: 'right', flipped: true, ends: { left: 0, right: 0 }, handCount: hands.A!.length - 1 },
      ...passes.map((playerId, index) => ({ type: 'turn-passed', playerId, turnSeq: 11 + index, consecutivePasses: index + 1 })),
      { type: 'round-ended', reason: 'blocked' },
    ] as DominoRoundEvent[])
    eq([run.state.status, run.state.end, run.state.consecutivePasses, run.state.turnSeq, run.state.currentPlayerId], ['finished', { reason: 'blocked' }, count, 10 + count, null])
    for (const id of order) ok(run.state.hands[id]!.length > 0, 'the hands are kept')
    run.no(run.place('A', [1, 1]), 'round-finished', `A after the end (${count} players)`)

    // Другият край не затваря кръга: ends 6/6, ходът продължава при играч с 6.
    const open = new Run(base.state)
    open.ok(open.place('A', [6, 0], 'left'), 'A places on the other end')
    eq(open.state.chain.ends, { left: 6, right: 6 })
    eq(open.state.status, 'playing')
  }
})

check('[5] последна плочка: рундът приключва веднага, запазва се победителят, останалите ръце не се пипат, нови команди нямат ефект', () => {
  const [rest] = splitLeftover([18]) as [Pair[]]
  const run = new Run(buildRound({ order: ['A', 'B'], chain: circuitChain(9), hands: { A: [[6, 0]], B: rest }, current: 'A', turnSeq: 21 }))
  const events = run.ok(run.place('A', [6, 0], 'right'), 'A plays the last tile')
  eq(events, [
    { type: 'tile-placed', playerId: 'A', tile: gid(6, 0), end: 'right', flipped: true, ends: { left: 0, right: 0 }, handCount: 0 },
    { type: 'round-ended', reason: 'domino', winnerId: 'A' },
  ])
  const s = run.state
  eq([s.status, s.currentPlayerId, s.end, s.hands.A, s.hands.B!.length, s.turnSeq, s.consecutivePasses], ['finished', null, { reason: 'domino', winnerId: 'A' }, [], 18, 21, 0])
  ok(!('score' in s) && !('points' in s), 'no points are awarded in Stage 1B')
  run.no(run.place('A', [6, 0], 'right'), 'duplicate-command', 'replay of the winning command')
  run.no({ type: 'place', playerId: 'B', roundNo: 1, turnSeq: 21, step: 0, tile: s.hands.B![0] }, 'round-finished', 'the other player')
  run.no({ type: 'draw', playerId: 'B', roundNo: 1, turnSeq: 22, step: 0, slotId: slotIdOf(1) }, 'round-finished', 'a draw')
  assertDominoRoundState(s)
})

check('[5] броячът на пасовете се нулира след валиден ход; пасът не елиминира играча — следващия път той играе пак', () => {
  // 3 играчи, кръг от 9 плочки (краища 0 и 6). A играе 6:0 вляво → краища 6/6; B няма 6 → пас (1); C има 6 → на ход при брояч 1.
  const nonSix: Pair[] = leftoverPairs(CIRCUIT).filter(([a, b]) => a !== 0 && b !== 0 && a !== 6 && b !== 6)
  const sixes: Pair[] = leftoverPairs(CIRCUIT).filter(([a, b]) => (a === 6 || b === 6) && a !== 0 && b !== 0)
  eq([nonSix.length, sixes.length], [13, 5])
  const hands: Record<string, Pair[]> = { A: [[6, 0], nonSix[0]!, nonSix[1]!], B: nonSix.slice(2), C: sixes }
  const run = new Run(buildRound({ order: ['A', 'B', 'C'], chain: circuitChain(9), hands, current: 'A', turnSeq: 30 }))
  const e1 = run.ok(run.place('A', [6, 0], 'left'), 'A plays 6:0 on the left')
  eq(e1.map((event) => event.type), ['tile-placed', 'turn-passed', 'turn-started'])
  eq([run.state.currentPlayerId, run.state.consecutivePasses, run.state.turnSeq], ['C', 1, 32], 'B passed automatically, C is to move')
  eq(run.state.hands.B!.length, 11, 'the player who passed keeps the tiles and stays in the game')
  // C играе двойната 6:6 (краищата остават 6/6): A и B нямат 6 → два паса подред, C е пак на ход при брояч 2.
  const e2 = run.ok(run.place('C', sixes[4]!, 'left'), 'C plays 6:6')
  eq(e2.map((event) => event.type), ['tile-placed', 'turn-passed', 'turn-passed', 'turn-started'])
  eq([run.state.currentPlayerId, run.state.consecutivePasses, run.state.turnSeq, run.state.status], ['C', 2, 35, 'playing'])
  // 1:6 вдясно → краища 6 и 1: A има 1:1 и 1:3 → на ход; валидният ход нулира брояча (2 → 0).
  const e3 = run.ok(run.place('C', sixes[0]!, 'right'), 'C plays 1:6')
  eq(e3.map((event) => event.type), ['tile-placed', 'turn-started'])
  eq([run.state.currentPlayerId, run.state.consecutivePasses, run.state.turnSeq], ['A', 0, 36], 'the counter was reset by the valid move')
  run.ok(run.place('A', nonSix[0]!), 'A plays again after having passed')
})

check('[5] турнът върви по часовниковата стрелка: всеки пас и ход е следващият играч, turnSeq расте с 1 (2 / 3 / 4 играчи)', () => {
  for (const count of [2, 3, 4]) {
    for (let seed = 1; seed <= 250; seed += 1) {
      const players = Array.from({ length: count }, (_, index) => `t${index}`)
      const starter = players[seed % count]!
      let state = startDominoRound({ roundNo: 1, playerIds: players, starter: { kind: 'player', playerId: starter }, random: seeded(seed + count * 1000) })
      const rng = makeRng(seed)
      for (let guard = 0; guard < 300 && state.status === 'playing'; guard += 1) {
        const options = getDominoTurnOptions(state)
        const actor = state.currentPlayerId!
        const identity = { playerId: actor, roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step }
        let command: unknown
        if (options.kind === 'draw') command = { type: 'draw', ...identity, slotId: options.slotIds[Math.floor(rng() * options.slotIds.length)] }
        else if (options.kind === 'root') command = { type: 'place', ...identity, tile: options.tiles[Math.floor(rng() * options.tiles.length)] }
        else if (options.kind === 'place') { const move = options.moves[Math.floor(rng() * options.moves.length)]!; command = { type: 'place', ...identity, tile: move.tile, end: move.end } } else break
        const { state: next, events } = accept(state, command, 'turn order')
        // Кой следва: при ход — следващият по часовниковата стрелка; при теглене с пас — същият играч, после следващият.
        const turnEvents = events.filter((event) => event.type === 'turn-started' || event.type === 'turn-passed') as Array<Extract<DominoRoundEvent, { playerId: string; turnSeq: number }>>
        let index = players.indexOf(actor)
        let seq = state.turnSeq
        const isDraw = (command as { type: string }).type === 'draw'
        turnEvents.forEach((event, position) => {
          if (!(isDraw && position === 0)) { index = (index + 1) % count; seq += 1 }
          eq([event.playerId, event.turnSeq], [players[index]!, seq], `${count} players, seed ${seed}: clockwise order`)
        })
        state = next
      }
    }
  }
})

// ── [6] Идентичност на командите ────────────────────────────────────────────

check('[6] повторена, закъсняла и бъдеща команда, команда от друг рунд — всички се отказват; едно действие се приема точно веднъж', () => {
  const state = { ...drawScenario(), roundNo: 3, turnSeq: 8 }
  const run = new Run(state)
  const id = (playerId: string, turnSeq: number, step: number, roundNo = 3) => ({ type: 'draw', playerId, roundNo, turnSeq, step, slotId: slotIdOf(2) })
  run.no(id('a', 8, 0, 2), 'wrong-round', 'the previous round')
  run.no(id('a', 8, 0, 4), 'wrong-round', 'the next round')
  run.no(id('a', 7, 0), 'stale-command', 'an older turn')
  run.no(id('a', 9, 0), 'future-command', 'a future turn')
  run.no(id('a', 8, 1), 'future-command', 'a future step')
  run.no(id('b', 8, 0), 'not-your-turn', 'another player\'s command with the current identity')
  run.no(id('b', 7, 0), 'stale-command', 'an old command of another player')
  const first = id('a', 8, 0)
  run.ok(first, 'accepted once')
  run.no(first, 'duplicate-command', 'the same command twice')
  run.no({ ...first, slotId: slotIdOf(3) }, 'duplicate-command', 'the same identity with another payload')
  run.no(id('a', 8, 1), 'unknown-slot', 'the next step with the used slot')
  run.no(id('a', 7, 5), 'stale-command', 'an old command')
  run.no(id('b', 8, 1), 'not-your-turn', 'another player')
  run.ok({ type: 'draw', playerId: 'a', roundNo: 3, turnSeq: 8, step: 1, slotId: slotIdOf(3) }, 'the second draw')
  run.no(id('a', 8, 1), 'duplicate-command', 'the second draw again')
  run.no(id('a', 8, 0), 'stale-command', 'the first draw is older than the last accepted one')
  const placed = { type: 'place', playerId: 'a', roundNo: 3, turnSeq: 8, step: 2, tile: gid(0, 4), end: 'left' }
  run.ok(placed, 'the placement')
  run.no(placed, 'duplicate-command', 'the placement again')
  eq([run.state.currentPlayerId, run.state.turnSeq], ['b', 9])
  run.no({ ...placed, playerId: 'b', tile: gid(0, 1) }, 'stale-command', 'late command of the previous turn')
  eq(Object.keys(run.state.lastAccepted!).sort(), ['action', 'playerId', 'step', 'turnSeq'], 'the only memory is the last accepted command')
})

check('[6] състоянието не расте с броя команди: ограничена памет (без списък на обработените команди)', () => {
  let maxBytes = 0
  const keys = new Set<string>()
  for (let seed = 1; seed <= 300; seed += 1) {
    const count = 2 + (seed % 3)
    const run = new Run(startDominoRound({ roundNo: 1, playerIds: Array.from({ length: count }, (_, i) => `m${i}`), starter: { kind: 'opening' }, random: seeded(seed) }))
    const rng = makeRng(seed)
    for (let guard = 0; guard < 300 && run.oracle.end === null; guard += 1) {
      const options = oracleOptions(run.oracle)
      if (options.kind === 'finished') break
      const identity = { playerId: run.oracle.current!, roundNo: 1, turnSeq: run.state.turnSeq, step: run.state.step }
      if (options.kind === 'draw') run.ok({ type: 'draw', ...identity, slotId: options.slotIds[Math.floor(rng() * options.slotIds.length)] }, 'draw')
      else if (options.kind === 'root') run.ok({ type: 'place', ...identity, tile: options.tiles[0] }, 'root')
      else { const move = options.moves[Math.floor(rng() * options.moves.length)]!; run.ok({ type: 'place', ...identity, tile: move.tile, end: move.end }, 'place') }
      maxBytes = Math.max(maxBytes, JSON.stringify(run.state).length)
      keys.add(Object.keys(run.state).join(','))
    }
  }
  console.log(`        най-голямо състояние на рунд: ${maxBytes} байта`)
  ok(maxBytes < 3500, `the round state stays small (${maxBytes} bytes)`)
  eq(keys.size, 1, 'the set of fields never grows')
})

// ── [7] Защитен изглед ──────────────────────────────────────────────────────

const VIEW_KEYS = ['boneyardCount', 'chain', 'consecutivePasses', 'currentPlayerId', 'end', 'own', 'players', 'roundNo', 'status', 'turn', 'viewer']
const INTERNAL_FIELDS = ['"hands"', '"boneyard"', '"mandatoryTile"', '"playerOrder"', '"lastAccepted"', '"starterId"', '"slotId":null']

/** Всичко, което изгледът смее да съдържа, и нищо повече; сверено с оракула. */
function assertViewSafe(state: DominoRoundState, r: ORound, viewerId: string | null): void {
  const view = createDominoRoundView(state, viewerId)
  const text = JSON.stringify(view)
  assertions += 12
  for (const field of INTERNAL_FIELDS) if (text.includes(field)) assert.fail(`the view exposes the internal field ${field}`)
  assert.deepStrictEqual(Object.keys(view).sort(), VIEW_KEYS)
  const isPlayer = viewerId !== null && r.order.includes(viewerId)
  assert.deepStrictEqual(view.viewer, { playerId: isPlayer ? viewerId : null, role: isPlayer ? 'player' : 'spectator' })
  assert.deepStrictEqual(view.players, r.order.map((playerId) => ({ playerId, handCount: r.hands.get(playerId)!.length })))
  assert.strictEqual(canon(view.chain), canon((expectedStateOf(r) as DominoRoundState).chain))
  assert.strictEqual(view.boneyardCount, r.boneyard.length)
  assert.strictEqual(view.currentPlayerId, r.current)
  assert.strictEqual(view.consecutivePasses, r.passes)
  assert.strictEqual(canon(view.end), canon(r.end))
  assert.strictEqual(canon(view.turn), canon(r.end === null ? { roundNo: r.roundNo, turnSeq: r.turnSeq, step: r.step } : null))
  if (!isPlayer) { assert.strictEqual(view.own, null); } else {
    assert.deepStrictEqual(Object.keys(view.own!).sort(), ['actions', 'hand'])
    assert.deepStrictEqual(view.own!.hand, r.hands.get(viewerId!))
    assert.deepStrictEqual(Object.keys(view.own!.actions).sort(), ['draw', 'moves'])
  }
  // Какво може да прави — само играчът на ход и само това, което оракулът позволява.
  const options = isPlayer && r.current === viewerId ? oracleOptions(r) : ({ kind: 'finished' } as OTurnOptions)
  const expectedMoves = options.kind === 'root' ? options.tiles.map((tile) => ({ tile, end: 'root' })) : options.kind === 'place' ? options.moves.map((move) => ({ tile: move.tile, end: move.end })) : []
  const expectedDraw = options.kind === 'draw' ? { slotIds: options.slotIds } : null
  if (isPlayer) {
    assert.strictEqual(canon(view.own!.actions.moves), canon(expectedMoves))
    assert.strictEqual(canon(view.own!.actions.draw), canon(expectedDraw))
  }
  // Позициите на купчината се виждат само от този, който има право да тегли в момента.
  for (const slot of r.boneyard) if (text.includes(slot.slotId) !== (expectedDraw !== null)) assert.fail(`slot ${slot.slotId}: visible=${text.includes(slot.slotId)} but the right to draw is ${expectedDraw !== null}`)
  // Чуждите плочки не са никъде в изгледа: ръката се появява само под „own“, а останалите числа са във веригата и в ходовете.
  if (viewerId !== null && isPlayer) {
    for (const other of r.order) if (other !== viewerId && JSON.stringify(view).includes(`"${other}":[`)) assert.fail('another hand is exposed')
  }
}

function assertEventsSafe(events: readonly DominoRoundEvent[], viewerId: string | null): void {
  const projected = projectDominoRoundEvents(events, viewerId)
  assertions += 3 + events.length
  assert.strictEqual(projected.length, events.length)
  const text = JSON.stringify(projected)
  events.forEach((event, index) => {
    const view = projected[index]!
    if (event.type !== 'tile-drawn') { assert.strictEqual(canon(view), canon(event)); return }
    const isDrawer = viewerId !== null && viewerId === event.playerId
    const base = ['boneyardCount', 'handCount', 'playerId', 'slotIndex', 'type']
    assert.deepStrictEqual(Object.keys(view).sort(), (isDrawer ? [...base, 'slotId', 'tile'] : base).sort(), 'the visible fields of a draw event')
    assert.strictEqual((view as { slotId?: string }).slotId, isDrawer ? event.slotId : undefined)
    assert.strictEqual((view as { tile?: number }).tile, isDrawer ? event.tile : undefined)
    if (!isDrawer && text.includes(event.slotId)) assert.fail('a draw event leaks the slot id of another player\'s draw')
  })
  assert.notStrictEqual(projected, events as unknown)
}

check('[7] защитен изглед за играч на ход, играч, който чака, и наблюдател; позициите на купчината само при право на теглене', () => {
  const deal = dealDominoFromDeck(['ann', 'bob'], scenarioDeck(), seeded(7))
  const run = new Run(createDominoRound({ roundNo: 1, deal, starterId: 'ann', mandatoryTile: gid(6, 6) }))
  const viewers: Array<string | null> = ['ann', 'bob', null, 'stranger']
  const verify = (): void => { for (const viewer of viewers) assertViewSafe(run.state, run.oracle, viewer) }
  verify()
  const common = { roundNo: 1, status: 'playing' as const, players: [{ playerId: 'ann', handCount: 7 }, { playerId: 'bob', handCount: 7 }], currentPlayerId: 'ann', turn: { roundNo: 1, turnSeq: 1, step: 0 }, chain: { tiles: [], ends: null }, boneyardCount: 14, consecutivePasses: 0, end: null }
  eq(createDominoRoundView(run.state, 'ann'), { ...common, viewer: { playerId: 'ann', role: 'player' }, own: { hand: deal.hands.ann!, actions: { moves: [{ tile: gid(6, 6), end: 'root' }], draw: null } } })
  eq(createDominoRoundView(run.state, 'bob'), { ...common, viewer: { playerId: 'bob', role: 'player' }, own: { hand: deal.hands.bob!, actions: { moves: [], draw: null } } })
  eq(createDominoRoundView(run.state, null), { ...common, viewer: { playerId: null, role: 'spectator' }, own: null })
  eq(createDominoRoundView(run.state, 'stranger'), { ...common, viewer: { playerId: null, role: 'spectator' }, own: null })

  run.ok(run.place('ann', [6, 6]), 'ann opens')
  verify()
  // bob няма 6 и купчината не е празна → само той вижда позициите (14); ann и наблюдателите — не.
  const slots = run.state.boneyard.map((slot) => slot.slotId)
  const bobView = createDominoRoundView(run.state, 'bob')
  eq(bobView.own!.actions, { moves: [], draw: { slotIds: slots } })
  eq(createDominoRoundView(run.state, 'ann').own!.actions, { moves: [], draw: null })
  for (const viewer of ['ann', null, 'stranger']) for (const slot of slots) ok(!JSON.stringify(createDominoRoundView(run.state, viewer)).includes(slot), 'only the drawing player sees the slot ids')
  for (let slot = 1; slot <= 5; slot += 1) { run.ok(draw(run.state, 'bob', slots[slot - 1]!), `bob draws ${slot}`); verify() }
  // Шестото теглене носи 0:6: вече има ход → без позиции в изгледа, ходовете са в реда на ръката.
  const drawEvents = run.ok(draw(run.state, 'bob', slots[5]!), 'bob draws a playable tile')
  verify()
  eq(createDominoRoundView(run.state, 'bob').own!.actions, { moves: [{ tile: gid(0, 6), end: 'left' }, { tile: gid(0, 6), end: 'right' }], draw: null })
  ok(!JSON.stringify(createDominoRoundView(run.state, 'bob')).includes(slots[7]!), 'no slot ids once a move exists')
  // Събития: теглещият получава плочката и позицията, другите — само че е изтеглена плочка.
  for (const viewer of viewers) assertEventsSafe(drawEvents, viewer)
  const forAnn = projectDominoRoundEvents(drawEvents, 'ann')
  eq(forAnn, [{ type: 'tile-drawn', playerId: 'bob', slotIndex: 0, boneyardCount: 8, handCount: 13 }])
  eq(projectDominoRoundEvents(drawEvents, 'bob'), [{ type: 'tile-drawn', playerId: 'bob', slotId: slots[5]!, slotIndex: 0, tile: gid(0, 6), boneyardCount: 8, handCount: 13 }])
  eq(projectDominoRoundEvents(drawEvents, null), forAnn)
  refuses(() => projectDominoRoundEvents([{ type: 'secret' } as never], 'ann'), 'invalid-input', 'unknown event')
})

check('[7] изглед след края на рунда: победителят е публичен, ръцете на другите — не; наблюдателят няма достъп до ръце', () => {
  const [rest] = splitLeftover([18]) as [Pair[]]
  const run = new Run(buildRound({ order: ['A', 'B'], chain: circuitChain(9), hands: { A: [[6, 0]], B: rest }, current: 'A' }))
  run.ok(run.place('A', [6, 0], 'right'), 'A wins')
  for (const viewer of ['A', 'B', null, 'x']) assertViewSafe(run.state, run.oracle, viewer)
  const spectator = createDominoRoundView(run.state, null)
  eq([spectator.status, spectator.turn, spectator.currentPlayerId, spectator.end, spectator.own], ['finished', null, null, { reason: 'domino', winnerId: 'A' }, null])
  eq(spectator.players, [{ playerId: 'A', handCount: 0 }, { playerId: 'B', handCount: 18 }])
  const loser = createDominoRoundView(run.state, 'B')
  eq([loser.own!.hand.length, loser.own!.actions], [18, { moves: [], draw: null }])
  eq(createDominoRoundView(run.state, 'A').own, { hand: [], actions: { moves: [], draw: null } })
  // Блокиран рунд: ръцете остават скрити (разкриването е предмет на Етап 2).
  const [a, b, yard] = splitLeftover([7, 7, 4]) as [Pair[], Pair[], Pair[]]
  const blocked = new Run(buildRound({ order: ['ann', 'bob'], chain: circuitChain(10), hands: { ann: a, bob: b }, boneyard: yard, current: 'ann' }))
  for (let slot = 1; slot <= 4; slot += 1) blocked.ok(blocked.draw('ann', slot), 'draw')
  eq(blocked.state.end, { reason: 'blocked' })
  for (const viewer of ['ann', 'bob', null]) assertViewSafe(blocked.state, blocked.oracle, viewer)
  eq(createDominoRoundView(blocked.state, null).end, { reason: 'blocked' })
})

check('[7] изгледите и събитията не споделят обекти със състоянието', () => {
  const state = startDominoRound({ roundNo: 1, playerIds: ['x', 'y', 'z'], starter: { kind: 'opening' }, random: seeded(21) })
  const before = JSON.stringify(state)
  const view = createDominoRoundView(state, state.currentPlayerId)
  view.own!.hand.push(99)
  view.players.push({ playerId: 'evil', handCount: 1 })
  view.chain.tiles.push({ tile: 1, side: 'left', flipped: false })
  ;(view.own!.actions.moves as unknown[]).length = 0
  eq(JSON.stringify(state), before, 'mutating a view does not touch the state')
  const step = accept(state, { type: 'place', playerId: state.currentPlayerId, roundNo: 1, turnSeq: 1, step: 0, tile: state.mandatoryTile }, 'open')
  const stateJson = JSON.stringify(step.state)
  ;(step.events[0] as { ends: { left: number } }).ends.left = 99
  projectDominoRoundEvents(step.events, null).forEach((event) => { (event as { playerId: string }).playerId = 'mutated' })
  eq(JSON.stringify(step.state), stateJson, 'mutating events does not touch the state')
})

// ── [8] Повредено състояние, чистота, JSON ──────────────────────────────────

function midRound(): DominoRoundState {
  const run = new Run(drawScenario())
  run.ok(run.draw('a', 2), 'draw')
  run.ok(run.draw('a', 3), 'draw')
  run.ok(run.place('a', [0, 4], 'right'), 'place')
  return run.state
}

check('[8] повредено състояние се хваща: всяка мутация → нарушение; команда, изглед и опции хвърлят invariant-violation', () => {
  const mid = midRound()
  const fresh = startDominoRound({ roundNo: 1, playerIds: ['a', 'b'], starter: { kind: 'opening' }, random: seeded(2) })
  const [ah, bh, yd] = splitLeftover([7, 7, 4]) as [Pair[], Pair[], Pair[]]
  const blockedRun = new Run(buildRound({ order: ['ann', 'bob'], chain: circuitChain(10), hands: { ann: ah, bob: bh }, boneyard: yd, current: 'ann' }))
  for (let slot = 1; slot <= 4; slot += 1) blockedRun.ok(blockedRun.draw('ann', slot), 'draw')
  const blocked = blockedRun.state
  const [rest] = splitLeftover([18]) as [Pair[]]
  const wonRun = new Run(buildRound({ order: ['A', 'B'], chain: circuitChain(9), hands: { A: [[6, 0]], B: rest }, current: 'A' }))
  wonRun.ok(wonRun.place('A', [6, 0], 'right'), 'win')
  const won = wonRun.state
  assertDominoRoundState(mid); assertDominoRoundState(fresh); assertDominoRoundState(blocked); assertDominoRoundState(won)

  type Mutation = [string, 'mid' | 'fresh' | 'blocked' | 'won', (s: any) => void] // eslint-disable-line @typescript-eslint/no-explicit-any
  const mutations: Mutation[] = [
    ['missing roundNo', 'mid', (s) => { delete s.roundNo }],
    ['missing lastAccepted', 'mid', (s) => { delete s.lastAccepted }],
    ['extra field', 'mid', (s) => { s.score = 5 }],
    ['roundNo 0', 'mid', (s) => { s.roundNo = 0 }],
    ['roundNo as a string', 'mid', (s) => { s.roundNo = '1' }],
    ['turnSeq -1', 'mid', (s) => { s.turnSeq = -1 }],
    ['turnSeq fractional', 'mid', (s) => { s.turnSeq = 1.5 }],
    ['step too large', 'mid', (s) => { s.step = 99 }],
    ['step negative', 'mid', (s) => { s.step = -1 }],
    ['passes too many while playing', 'mid', (s) => { s.consecutivePasses = 3 }],
    ['passes negative', 'mid', (s) => { s.consecutivePasses = -1 }],
    ['unknown status', 'mid', (s) => { s.status = 'paused' }],
    ['finished with a current player', 'blocked', (s) => { s.currentPlayerId = 'ann' }],
    ['finished without an end', 'blocked', (s) => { s.end = null }],
    ['playing with an end', 'mid', (s) => { s.end = { reason: 'blocked' } }],
    ['current player unknown', 'mid', (s) => { s.currentPlayerId = 'ghost' }],
    ['current player missing while playing', 'mid', (s) => { s.currentPlayerId = null }],
    ['starter unknown', 'mid', (s) => { s.starterId = 'ghost' }],
    ['players duplicated', 'mid', (s) => { s.playerOrder = ['a', 'a', 'c'] }],
    ['one player', 'mid', (s) => { s.playerOrder = ['a'] }],
    ['hands of other players', 'mid', (s) => { s.hands = { x: s.hands.a, y: s.hands.b, z: s.hands.c } }],
    ['hand missing', 'mid', (s) => { delete s.hands.c }],
    ['extra hand', 'mid', (s) => { s.hands.d = [] }],
    ['tile dealt twice', 'mid', (s) => { s.hands.b[0] = s.hands.a[0] }],
    ['tile missing', 'mid', (s) => { s.hands.a.pop() }],
    ['tile in hand and in the chain', 'mid', (s) => { s.hands.a[0] = s.chain.tiles[0].tile }],
    ['tile id out of range', 'mid', (s) => { s.hands.a[0] = 99 }],
    ['tile id as a string', 'mid', (s) => { s.hands.a[0] = '3' }],
    ['same-sum substitution', 'mid', (s) => { const stolen = s.chain.tiles[0].tile; s.chain.tiles[0].tile = s.hands.b[0]; s.hands.b[0] = stolen }],
    ['bad slot id', 'mid', (s) => { s.boneyard[0].slotId = 'nope' }],
    ['duplicate slot id', 'mid', (s) => { s.boneyard.push({ slotId: s.boneyard[0].slotId, tile: s.boneyard[0].tile }) }],
    ['slot without a tile', 'mid', (s) => { s.boneyard[0].tile = null }],
    ['broken adjacency', 'mid', (s) => { s.chain.tiles[1].flipped = !s.chain.tiles[1].flipped }],
    ['chain end mismatch', 'mid', (s) => { s.chain.ends.right = (s.chain.ends.right + 1) % 7 }],
    ['chain root is not first', 'mid', (s) => { s.chain.tiles.reverse() }],
    ['mandatory tile after the first tile', 'mid', (s) => { s.mandatoryTile = s.hands.a[0] }],
    ['mandatory tile not in the starter\'s hand', 'fresh', (s) => { s.mandatoryTile = s.hands[s.playerOrder.find((id: string) => id !== s.starterId)][0] }],
    ['starter is not the current player at the start', 'fresh', (s) => { s.currentPlayerId = s.playerOrder.find((id: string) => id !== s.currentPlayerId) }],
    ['accepted command before the first tile', 'fresh', (s) => { s.lastAccepted = { playerId: 'a', turnSeq: 1, step: 0, action: 'place' } }],
    ['lastAccepted of an unknown player', 'mid', (s) => { s.lastAccepted.playerId = 'ghost' }],
    ['lastAccepted from the future', 'mid', (s) => { s.lastAccepted.turnSeq = s.turnSeq + 1 }],
    ['lastAccepted equal to the current identity while playing', 'mid', (s) => { s.lastAccepted.turnSeq = s.turnSeq; s.lastAccepted.step = s.step }],
    ['lastAccepted with an unknown action', 'mid', (s) => { s.lastAccepted.action = 'pass' }],
    ['lastAccepted with an extra field', 'mid', (s) => { s.lastAccepted.tile = 1 }],
    ['lastAccepted missing in a finished round', 'blocked', (s) => { s.lastAccepted = null }],
    ['stuck turn: no move and an empty boneyard', 'blocked', (s) => { s.status = 'playing'; s.currentPlayerId = 'ann'; s.end = null; s.consecutivePasses = 0 }],
    ['blocked with the wrong pass count', 'blocked', (s) => { s.consecutivePasses = 1 }],
    ['blocked with a non-empty boneyard', 'blocked', (s) => { s.boneyard.push({ slotId: 'aaaaaaaaaaaaaaaa', tile: s.hands.ann.pop() }) }],
    ['blocked reason with extra data', 'blocked', (s) => { s.end.winnerId = 'ann' }],
    ['domino won by a player with tiles', 'won', (s) => { s.end.winnerId = 'B' }],
    ['domino with passes', 'won', (s) => { s.consecutivePasses = 1 }],
    ['domino winner unknown', 'won', (s) => { s.end.winnerId = 'ghost' }],
    ['unknown end reason', 'won', (s) => { s.end = { reason: 'timeout' } }],
    ['empty hand while playing', 'won', (s) => { s.status = 'playing'; s.currentPlayerId = 'A'; s.end = null }],
  ]
  const bases = { mid, fresh, blocked, won }
  const probe = (state: unknown): unknown => ({ type: 'place', playerId: 'a', roundNo: 1, turnSeq: 1, step: 0, tile: 0, state })
  for (const [name, baseName, mutate] of mutations) {
    const mutated = json(bases[baseName]) as unknown
    mutate(mutated)
    ok(findDominoRoundViolations(mutated).length > 0, `${name}: the corruption is reported`)
    refuses(() => assertDominoRoundState(mutated), 'invariant-violation', `${name}: assert`)
    refuses(() => applyDominoRoundCommand(mutated as DominoRoundState, probe(null)), 'invariant-violation', `${name}: apply`)
    refuses(() => createDominoRoundView(mutated as DominoRoundState, 'a'), 'invariant-violation', `${name}: view`)
    refuses(() => getDominoTurnOptions(mutated as DominoRoundState), 'invariant-violation', `${name}: options`)
  }
  for (const value of [null, undefined, 0, 'x', [], [1, 2], () => 1]) {
    ok(findDominoRoundViolations(value).length > 0, 'a non-object is reported')
    refuses(() => applyDominoRoundCommand(value as never, {}), 'invariant-violation', 'apply on a non-object')
  }
  eq(findDominoRoundViolations(json(mid)), [])
  console.log(`        мутации на състоянието: ${mutations.length}`)
})

check('[8] чистота: замразено състояние и команда → същият резултат; резултатът не споделя обекти с входа; детерминирано', () => {
  const state = midRound()
  const identity = { playerId: state.currentPlayerId!, roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step }
  const options = getDominoTurnOptions(state)
  ok(options.kind === 'place' || options.kind === 'draw', 'a playable state')
  const command = options.kind === 'place'
    ? { type: 'place', ...identity, tile: options.moves[0]!.tile, end: options.moves[0]!.end }
    : { type: 'draw', ...identity, slotId: (options as { slotIds: string[] }).slotIds[0] }
  const plain = applyDominoRoundCommand(json(state), command)
  const frozenState = deepFreeze(json(state))
  const frozenCommand = Object.freeze({ ...command })
  const frozen = applyDominoRoundCommand(frozenState, frozenCommand)
  eq(jsonResult(frozen), jsonResult(plain))
  const again = applyDominoRoundCommand(frozenState, frozenCommand)
  eq(jsonResult(again), jsonResult(frozen), 'deterministic')
  ok(plain.status === 'accepted' && frozen.status === 'accepted', 'the command is accepted')
  if (frozen.status === 'accepted') {
    const snapshot = JSON.stringify(frozen.state)
    const sharesAny = (a: unknown, b: unknown): boolean => {
      if (a === null || typeof a !== 'object' || b === null || typeof b !== 'object') return false
      if (a === b) return true
      return Object.keys(a).some((key) => sharesAny((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
    }
    ok(!sharesAny(frozen.state, frozenState), 'the result shares no object with the input')
    ok(!sharesAny(frozen.events, frozenState), 'the events share no object with the input')
    ;(frozen.state.hands[frozen.state.playerOrder[0]!] as number[]).push(55)
    eq(JSON.stringify(frozenState), JSON.stringify(deepFreeze(json(state))), 'the input is untouched')
    void snapshot
  }
  // Отказ също не променя входа.
  const before = JSON.stringify(frozenState)
  const refusal = applyDominoRoundCommand(frozenState, { ...command, turnSeq: state.turnSeq + 5 })
  eq(refusal.status, 'rejected')
  eq(JSON.stringify(frozenState), before)
  // Създаването на изглед и опции също е чисто.
  createDominoRoundView(frozenState, identity.playerId)
  getDominoTurnOptions(frozenState)
  eq(JSON.stringify(frozenState), before)
  const clone = cloneDominoRoundState(frozenState)
  eq(clone, frozenState)
  ok(clone !== frozenState && clone.hands !== frozenState.hands && clone.chain.tiles !== frozenState.chain.tiles, 'a clone shares nothing')
})

check('[8] JSON сериализация без загуба: състояние, събития и изглед; поведението след „възстановяване“ е същото', () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const count = 2 + (seed % 3)
    let state = startDominoRound({ roundNo: 2, playerIds: ['p', 'q', 'r', 's'].slice(0, count), starter: { kind: 'opening' }, random: seeded(seed) })
    const rng = makeRng(seed)
    for (let guard = 0; guard < 300 && state.status === 'playing'; guard += 1) {
      eq(json(state), state, `seed ${seed}: the state is plain JSON`)
      const restored = json(state)
      const options = getDominoTurnOptions(state)
      const identity = { playerId: state.currentPlayerId!, roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step }
      let command: unknown
      if (options.kind === 'draw') command = { type: 'draw', ...identity, slotId: options.slotIds[Math.floor(rng() * options.slotIds.length)] }
      else if (options.kind === 'root') command = { type: 'place', ...identity, tile: options.tiles[0] }
      else if (options.kind === 'place') { const move = options.moves[Math.floor(rng() * options.moves.length)]!; command = { type: 'place', ...identity, tile: move.tile, end: move.end } } else break
      const live = applyDominoRoundCommand(state, command)
      const fromJson = applyDominoRoundCommand(restored, json(command))
      eq(jsonResult(live), jsonResult(fromJson), `seed ${seed}: identical behaviour after a JSON round trip`)
      if (live.status !== 'accepted') throw new Error('a valid command was refused')
      eq(structuredClone(live.events), live.events, 'events are plain data')
      for (const viewer of [identity.playerId, null]) { const view = createDominoRoundView(live.state, viewer); eq(json(view), view, 'the view is plain JSON') }
      state = live.state
    }
  }
})

// ── [9] Диференциална симулация срещу независим оракул ──────────────────────

type Coverage = {
  rounds: Record<number, number>
  domino: Record<number, number>
  blocked: Record<number, number>
  openingRounds: number
  acceptedPlace: number
  acceptedDraw: number
  rejected: Record<string, number>
  autoPasses: number
  maxConsecutivePasses: number
  passThenReset: number
  roundsWithDraws: number
  boneyardExhausted: number
  equalEndsBothOptions: number
  differentEndsBothOptions: number
  mandatoryFirstTiles: number
  commands: number
  maxStateBytes: number
  viewChecks: number
  eventChecks: number
  jsonChecks: number
  frozenRounds: number
}

const PROBE_PLAYERS = ['ghost', '', 'north']
const END_POOL: unknown[] = [undefined, 'left', 'right', 'middle', null, 0, 'LEFT']

/** Валидна команда за играча на ход (или null, ако рундът е свършил). */
function validCommand(rng: () => number, r: ORound): Record<string, unknown> | null {
  const options = oracleOptions(r)
  if (options.kind === 'finished') return null
  const base = { playerId: r.current!, roundNo: r.roundNo, turnSeq: r.turnSeq, step: r.step }
  if (options.kind === 'draw') return { type: 'draw', ...base, slotId: options.slotIds[Math.floor(rng() * options.slotIds.length)] }
  if (options.kind === 'root') return { type: 'place', ...base, tile: options.tiles[Math.floor(rng() * options.tiles.length)] }
  const move = options.moves[Math.floor(rng() * options.moves.length)]!
  const both = options.moves.filter((candidate) => candidate.tile === move.tile).length > 1
  const command: Record<string, unknown> = { type: 'place', ...base, tile: move.tile }
  if (both ? rng() < 0.9 : rng() < 0.5) command.end = move.end
  return command
}

/** Една или две промени на валидна команда: идентичност, играч, плочка, позиция, край, вид, излишно или липсващо поле. */
function mutateCommand(rng: () => number, base: Record<string, unknown>, r: ORound): Record<string, unknown> {
  const command: Record<string, unknown> = { ...base }
  const pick = <T>(values: readonly T[]): T => values[Math.floor(rng() * values.length)]!
  const anyHand = r.hands.get(pick(r.order))!
  const mutations: Array<() => void> = [
    () => { command.playerId = pick([...r.order, ...PROBE_PLAYERS]) },
    () => { command.roundNo = pick([r.roundNo + 1, r.roundNo - 1, r.roundNo, 0]) },
    () => { command.turnSeq = r.turnSeq + pick([-2, -1, 1, 2, 0]) },
    () => { command.step = r.step + pick([-1, 1, 2, 0]) },
    () => { command.tile = pick([Math.floor(rng() * 28), anyHand.length > 0 ? pick(anyHand) : 0, -1, 28, 1.5, '3', null, undefined]); if (command.type === 'draw') command.type = 'place'; delete command.slotId },
    () => { command.slotId = pick([...r.boneyard.map((slot) => slot.slotId), 'ffffffffffffffff', 'abc', 3, null, 'ABCDEF0123456789']); command.type = 'draw'; delete command.tile; delete command.end },
    () => { command.end = pick(END_POOL); if (command.type === 'draw') command.type = 'place' },
    () => { command.type = pick(['place', 'draw', 'pass', 'skip', undefined]) },
    () => { command.extra = pick([1, 'x', null]) },
    () => { const keys = Object.keys(command); delete command[keys[Math.floor(rng() * keys.length)]!] },
    () => { command.tile = gidNumber(rng); command.type = 'place'; delete command.slotId },
  ]
  const count = rng() < 0.7 ? 1 : 2
  for (let i = 0; i < count; i += 1) pick(mutations)()
  // „place“ без плочка и „draw“ без позиция остават неправилно оформени — оракулът ги отказва като такива.
  return command
}
const gidNumber = (rng: () => number): number => Math.floor(rng() * 28)

function chooseCommand(rng: () => number, r: ORound, lastAccepted: unknown): unknown {
  const roll = rng()
  if (roll < 0.05 && lastAccepted !== null) return { ...(lastAccepted as object) } // повторение на последната приета команда
  const valid = validCommand(rng, r)
  if (valid !== null && roll < 0.6) return valid
  if (roll > 0.97) return pickGarbage(rng)
  const base = valid ?? (lastAccepted !== null ? { ...(lastAccepted as Record<string, unknown>) } : { type: 'draw', playerId: r.order[0], roundNo: r.roundNo, turnSeq: r.turnSeq, step: r.step, slotId: 'ffffffffffffffff' })
  return mutateCommand(rng, base, r)
}

function pickGarbage(rng: () => number): unknown {
  const garbage: unknown[] = [null, undefined, 7, 'place', [], {}, { type: 'place' }, { type: 'draw', slotId: 'ffffffffffffffff' }, Object.create(null), () => 1, true]
  return garbage[Math.floor(rng() * garbage.length)]
}

function newCoverage(): Coverage {
  const perCount = (): Record<number, number> => ({ 2: 0, 3: 0, 4: 0 })
  return {
    rounds: perCount(), domino: perCount(), blocked: perCount(), openingRounds: 0, acceptedPlace: 0, acceptedDraw: 0, rejected: {},
    autoPasses: 0, maxConsecutivePasses: 0, passThenReset: 0, roundsWithDraws: 0, boneyardExhausted: 0, equalEndsBothOptions: 0,
    differentEndsBothOptions: 0, mandatoryFirstTiles: 0, commands: 0, maxStateBytes: 0, viewChecks: 0, eventChecks: 0, jsonChecks: 0, frozenRounds: 0,
  }
}

function simulateRound(seed: number, coverage: Coverage): void {
  const count = 2 + (seed % 3)
  const playerIds = ['north', 'east', 'south', 'west'].slice(0, count)
  const opening = seed % 2 === 0
  const starter = opening ? ({ kind: 'opening' } as const) : ({ kind: 'player', playerId: playerIds[(seed >> 1) % count]! } as const)
  let state = startDominoRound({ roundNo: 1 + (seed % 9), playerIds, starter, random: seeded(seed), firstTurnSeq: 1 + (seed % 5) * 7 })
  const r = oracleFromState(state)
  const context = `seed ${seed}`
  compareToOracle(state, r, `${context}: start`)
  const startDeal = oracleOpening(Object.fromEntries(playerIds.map((id) => [id, [...state.hands[id]!]])))
  if (opening) eq([state.starterId, state.mandatoryTile], [startDeal.playerId, startDeal.tile], `${context}: the opening rule`)

  const rng = makeRng(seed * 97 + 13)
  const frozen = seed % 4 === 1
  const fullViews = seed % 8 === 0
  const jsonChecks = seed % 10 === 0
  const viewers: Array<string | null> = [...playerIds, null]
  if (frozen) coverage.frozenRounds += 1
  coverage.rounds[count]! += 1
  if (opening) coverage.openingRounds += 1
  let lastAccepted: unknown = null
  let hadDraw = false
  let sawPass = false
  let iterations = 0

  const run = (command: unknown): void => {
    iterations += 1
    if (iterations > 1500) throw new Error(`${context}: the round does not finish`)
    coverage.commands += 1
    const expected = oracleDecide(r, command)
    const before = JSON.stringify(state)
    const restored = jsonChecks ? json(state) : null
    if (frozen) { deepFreeze(state); if (typeof command === 'object' && command !== null) Object.freeze(command) }
    const result = applyDominoRoundCommand(state, command)
    assertions += 1
    if (JSON.stringify(state) !== before) assert.fail(`${context}: the input state was modified`)
    if (restored !== null) {
      // Състояние, възстановено от JSON, се държи точно както живото.
      eqFast(jsonResult(applyDominoRoundCommand(restored, command)), jsonResult(result), `${context}: behaviour after a JSON round trip`)
      coverage.jsonChecks += 1
    }
    if (expected !== 'accept') {
      if (result.status !== 'rejected') assert.fail(`${context}: expected ${expected}, but the command ${canon(command)} was accepted`)
      if (result.reason !== expected) assert.fail(`${context}: expected ${expected}, got ${result.reason} for ${canon(command)}`)
      coverage.rejected[expected] = (coverage.rejected[expected] ?? 0) + 1
      return
    }
    if (result.status !== 'accepted') assert.fail(`${context}: a valid command was refused (${result.reason}): ${canon(command)}`)
    const parsed = oracleParse(command)!
    // Данни за покритието — от състоянието ПРЕДИ прехода.
    if (parsed.type === 'place') {
      coverage.acceptedPlace += 1
      if (r.chain === null) { if (r.mandatory !== null) coverage.mandatoryFirstTiles += 1 } else {
        const options = oracleLegalMoves(r.hands.get(parsed.playerId)!, r.chain).filter((move) => move.tile === parsed.tile)
        if (options.length === 2) { const ends = oracleEnds(r.chain); if (ends.left === ends.right) coverage.equalEndsBothOptions += 1; else coverage.differentEndsBothOptions += 1 }
      }
      if (sawPass && r.passes > 0) coverage.passThenReset += 1
    } else { coverage.acceptedDraw += 1; hadDraw = true }
    const events = oracleApply(r, command)
    eqFast(result.events, events as unknown as DominoRoundEvent[], `${context}: events`)
    state = result.state
    lastAccepted = command
    compareToOracle(state, r, context)
    coverage.maxStateBytes = Math.max(coverage.maxStateBytes, JSON.stringify(state).length)
    for (const event of events) if (event.type === 'turn-passed') { coverage.autoPasses += 1; sawPass = true }
    coverage.maxConsecutivePasses = Math.max(coverage.maxConsecutivePasses, r.passes)
    if (fullViews) {
      for (const viewer of viewers) { assertViewSafe(state, r, viewer); assertEventsSafe(result.events, viewer); coverage.viewChecks += 1; coverage.eventChecks += 1 }
    }
    if (jsonChecks) eq(json(state), state, `${context}: plain JSON state`)
  }

  while (r.end === null) run(chooseCommand(rng, r, lastAccepted))
  if (hadDraw) coverage.roundsWithDraws += 1
  if (state.boneyard.length === 0 && count < 4) coverage.boneyardExhausted += 1
  if (r.end.reason === 'domino') coverage.domino[count]! += 1
  else coverage.blocked[count]! += 1
  if (fullViews) for (const viewer of viewers) { assertViewSafe(state, r, viewer); coverage.viewChecks += 1 }
  // След края: никаква команда не променя нищо.
  const finalJson = JSON.stringify(state)
  for (let extra = 0; extra < 8; extra += 1) {
    const command = chooseCommand(rng, r, lastAccepted)
    const expected = oracleDecide(r, command)
    ok(expected !== 'accept', `${context}: after the end the oracle accepts nothing`)
    run(command)
    eq(JSON.stringify(state), finalJson, `${context}: the finished round is frozen`)
  }
}

check('[9] ≥ 10 000 пълни рунда с 2 / 3 / 4 играчи: валидни и невалидни команди срещу независим оракул, инварианти след всяка приета команда', () => {
  const coverage = newCoverage()
  const ROUNDS = 12000
  for (let seed = 1; seed <= ROUNDS; seed += 1) simulateRound(seed, coverage)
  console.log(`        рундове: ${JSON.stringify(coverage.rounds)}, последна плочка: ${JSON.stringify(coverage.domino)}, блокирани: ${JSON.stringify(coverage.blocked)}`)
  console.log(`        команди: ${coverage.commands} (приети: поставяне ${coverage.acceptedPlace}, теглене ${coverage.acceptedDraw}); отказани: ${JSON.stringify(coverage.rejected)}`)
  console.log(`        автоматични пасове: ${coverage.autoPasses}, най-много подред: ${coverage.maxConsecutivePasses}, пас → нулиране: ${coverage.passThenReset}, рундове с теглене: ${coverage.roundsWithDraws}, изчерпана купчина: ${coverage.boneyardExhausted}`)
  console.log(`        избор на край: равни краища ${coverage.equalEndsBothOptions}, различни ${coverage.differentEndsBothOptions}; задължителна първа плочка: ${coverage.mandatoryFirstTiles}; най-голямо състояние: ${coverage.maxStateBytes} байта`)
  console.log(`        изгледи: ${coverage.viewChecks}, проверки на събития: ${coverage.eventChecks}, JSON проверки: ${coverage.jsonChecks}, рундове със замразен вход: ${coverage.frozenRounds}`)
  for (const count of [2, 3, 4]) {
    ok(coverage.rounds[count]! >= 3999, `${count} players: enough rounds`)
    ok(coverage.domino[count]! >= 100, `${count} players: rounds won by the last tile (${coverage.domino[count]})`)
    ok(coverage.blocked[count]! >= 30, `${count} players: blocked rounds (${coverage.blocked[count]})`)
  }
  eq(Object.values(coverage.rounds).reduce((p, q) => p + q, 0), ROUNDS)
  ok(ROUNDS >= 10000, 'at least 10 000 simulations')
  for (const reason of ALL_REJECTIONS) {
    if (reason === 'draw-forbidden-empty-boneyard') continue // недостижимо при валидно състояние: без ход и с празна купчина ходът се пропуска автоматично
    ok((coverage.rejected[reason] ?? 0) >= 50, `rejection ${reason} was exercised (${coverage.rejected[reason] ?? 0})`)
  }
  ok(coverage.autoPasses > 500 && coverage.maxConsecutivePasses >= 3, 'automatic passes and pass chains were exercised')
  ok(coverage.passThenReset > 100, 'the pass counter reset after a valid move was exercised')
  ok(coverage.roundsWithDraws > 1000 && coverage.boneyardExhausted > 100, 'draws and an exhausted boneyard were exercised')
  ok(coverage.equalEndsBothOptions > 500 && coverage.differentEndsBothOptions > 500, 'both-ends placements were exercised')
  ok(coverage.mandatoryFirstTiles >= 5999, 'the mandatory first tile was exercised in every opening round')
  ok(coverage.maxStateBytes < 3500, 'the state stays small')
})

// ── [10] Изолация ───────────────────────────────────────────────────────────

check('[10] двигателят има само вътрешни зависимости (без Белот, Свара, Човече, SQLite, WebSocket, index.ts)', () => {
  const expectedFiles = [
    'dominoChain.ts', 'dominoDeal.ts', 'dominoInvariants.ts', 'dominoLegalMoves.ts', 'dominoOpening.ts', 'dominoRandom.ts', 'dominoTiles.ts', 'index.ts',
    'dominoRound.ts', 'dominoRoundCommands.ts', 'dominoRoundView.ts',
    'dominoScoring.ts', // Етап 2А
    'dominoMatch.ts', 'dominoMatchCommands.ts', 'dominoMatchView.ts', // Етап 2Б
    'dominoMatchPlayers.ts', 'dominoMatchBot.ts', // Етап 2В
    'dominoMatchTiming.ts', // Етап 3Б
    'dominoMatchControl.ts', // Етап 3В
    'dominoBotStrategy.ts', // Етап 3Д
  ]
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
    ok(!/\b(process\.env\.(?!NODE_ENV)|console\.|setTimeout|setInterval|Date\.now|Math\.random|fs\b)/.test(source), `${file}: no timers, logging, randomness other than the injected source, or I/O`)
  }
  // Командите на рунда не знаят за часовници, мрежа, база и други игри; изгледът е само данни.
  for (const file of ['dominoRound.ts', 'dominoRoundCommands.ts', 'dominoRoundView.ts']) {
    const source = readFileSync(join(engineDir, file), 'utf8')
    ok(!/\b(Date|WebSocket|sqlite|Svara|Belot|Ludo|belot|svara|ludo)\b/.test(source.replace(/\/\/.*$/gm, '')), `${file}: no clock, socket, database or other game in the code`)
  }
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
console.log(`\nDomino engine Stage 1B: ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

/**
 * checkDominoEngineStage1C — Етап 1В на Домино: технически одит, допълнителни проверки и сигурност на двигателя.
 *
 * Не повтаря хилядите симулации от 1А/1Б. Тук са сценарии, които те не покриват:
 *
 *   [1]  Команди като недоверен вход: всяко поле с всякаква грешна стойност (NaN, Infinity, -0, дроби, огромни, BigInt, Symbol,
 *        обекти), липсващи и излишни полета, не-обикновени обекти; отказът не променя нищо и не дава събития
 *   [2]  Самоличност и ред: повторена, закъсняла, бъдеща, чужд рунд, чужд играч, изтеглена позиция, след края на рунда,
 *        задължителна плочка, подмяна на край; отказите не издават къде е скритата плочка
 *   [3]  Екзотични обекти: акцесори и прокси, които хвърлят или връщат различни стойности; фъз на 40 000 враждебни команди
 *   [4]  Повредено вътрешно състояние ≠ невалидна команда: първото е изключение, второто е отказ
 *   [5]  Скрита информация, близнаци: две състояния, различни само в скритото → еднакви изгледи и проекции (дори след теглене)
 *   [6]  Скрита информация, сериализация: ключове, подниз-проверки, непознати идентификатори, пазач на сървърните събития
 *   [7]  Гранични сценарии: ръка от 21 плочки, дълга верига (25), двойна на край, последна плочка с избор на край, цикъл от
 *        пасове при 4 играчи, блокиране веднага след теглене (2/3 играчи) и след поставяне (4 играчи)
 *   [8]  Повредено състояние: може ли да мине валидацията (матрица от единични мутации + целеви повреди на историята)
 *   [9]  Безопасност на имена на играчи („__proto__“, „constructor“, …) в цели рундове, изгледи и команди
 *   [10] Граница на turnSeq: първият turnSeq на рунда, цели рундове на горната граница, повредени стойности
 *   [11] Документация: изискванията от 1В са записани
 *
 * Всички случайни избори са с фиксирано семе. Пускане: npm run check:domino-engine-stage1c (от папка server)
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOMINO_MAX_TURN_SEQ,
  DOMINO_ROUND_TURN_HEADROOM,
  DominoEngineError,
  applyDominoRoundCommand,
  assertDominoRoundState,
  createDominoRound,
  createDominoRoundView,
  dealDominoFromDeck,
  dominoTileIdFromValues,
  findDominoRoundViolations,
  getDominoTurnOptions,
  projectDominoRoundEvents,
  startDominoRound,
  type DominoRoundCommandResult,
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

type Obj = Record<string, unknown>
type Accepted = Extract<DominoRoundCommandResult, { status: 'accepted' }>

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const seeded = (seed: number) => createSeededDominoRandomSourceForTests(seed)
const tid = dominoTileIdFromValues
const ALL_TILES: readonly number[] = Array.from({ length: 28 }, (_unused, index) => index)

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

/** Дълбоко копие с подредени ключове, без да вика toJSON (сървърните събития го отказват нарочно). */
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, inner]) => [key, normalize(inner)]))
  }
  return value
}
const canon = (value: unknown): string => JSON.stringify(normalize(value))

function shuffleInPlace<T>(items: T[], rng: () => number): void {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const other = Math.floor(rng() * (index + 1))
    ;[items[index], items[other]] = [items[other]!, items[index]!]
  }
}

// ── Помощници за игра ───────────────────────────────────────────────────────

function identityOf(state: DominoRoundState): { playerId: string; roundNo: number; turnSeq: number; step: number } {
  return { playerId: state.currentPlayerId!, roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step }
}

/** Валидна команда за играча на ход (първата възможност или случайна). */
function commandFor(state: DominoRoundState, rng?: () => number): Obj | null {
  const options = getDominoTurnOptions(state)
  if (options.kind === 'finished') return null
  const id = identityOf(state)
  const pick = <T>(items: readonly T[]): T => items[rng === undefined ? 0 : Math.floor(rng() * items.length)]!
  if (options.kind === 'root') return { type: 'place', ...id, tile: pick(options.tiles) }
  if (options.kind === 'place') {
    const move = pick(options.moves)
    return { type: 'place', ...id, tile: move.tile, end: move.end }
  }
  return { type: 'draw', ...id, slotId: pick(options.slotIds) }
}

function accept(state: DominoRoundState, command: unknown, label: string): Accepted {
  const result = applyDominoRoundCommand(state, command)
  assertions += 1
  if (result.status !== 'accepted') assert.fail(`${label}: expected acceptance, got ${result.reason} — ${result.message}`)
  return result
}

/** Приема команда и проверява новото състояние: валидно, JSON без загуба, същото поведение след „възстановяване“. */
function acceptChecked(state: DominoRoundState, command: unknown, label: string): Accepted {
  const result = accept(state, command, label)
  eq(findDominoRoundViolations(result.state), [], `${label}: the new state is valid`)
  eq(json(result.state), result.state, `${label}: the new state is plain JSON`)
  return result
}

const placeCmd = (state: DominoRoundState, tile: number, end?: 'left' | 'right'): Obj => ({ type: 'place', ...identityOf(state), tile, ...(end === undefined ? {} : { end }) })
const drawCmd = (state: DominoRoundState, slotId: string): Obj => ({ type: 'draw', ...identityOf(state), slotId })
const slotOfTile = (state: DominoRoundState, tile: number): string => state.boneyard.find((slot) => slot.tile === tile)!.slotId

function newGame(seed: number, players: string[], opening = true): DominoRoundState {
  return startDominoRound({ roundNo: 1, playerIds: players, starter: opening ? { kind: 'opening' } : { kind: 'player', playerId: players[0]! }, random: seeded(seed) })
}

/** Играе цял рунд със случайни валидни команди; връща всички състояния (включително началното и крайното). */
function playGame(seed: number, players: string[], hook?: (before: DominoRoundState, command: Obj, result: Accepted) => void): DominoRoundState[] {
  const rng = makeRng(seed * 7 + 1)
  let state = newGame(seed, players, seed % 5 !== 0)
  const states = [state]
  for (let guard = 0; guard < 400 && state.status === 'playing'; guard += 1) {
    const command = commandFor(state, rng)!
    const result = accept(state, command, `seed ${seed}`)
    hook?.(state, command, result)
    state = result.state
    states.push(state)
  }
  assert.equal(state.status, 'finished', `seed ${seed}: the round did not finish`)
  return states
}

/** Тесте по спецификация: началото на ръцете (останалото — по възходящ ред) и началото на купчината. */
function makeDeck(playerCount: number, handsPrefix: number[][], boneyardPrefix: number[] = []): number[] {
  const used = new Set<number>([...handsPrefix.flat(), ...boneyardPrefix])
  assert.equal(used.size, handsPrefix.flat().length + boneyardPrefix.length, 'deck specification repeats a tile')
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

function roundFromDeck(players: string[], deck: number[], starterId: string, firstTurnSeq = 1): DominoRoundState {
  return createDominoRound({ roundNo: 1, deal: dealDominoFromDeck(players, deck, seeded(99)), starterId, mandatoryTile: null, firstTurnSeq })
}

// ── Общ корпус: всички състояния на 150 случайни рунда (2/3/4 играчи) ─────────

const CORPUS: DominoRoundState[] = []
const FINISHED_ROUNDS: DominoRoundState[] = []
const ROUND_EVENTS: Array<{ before: DominoRoundState; command: Obj; events: DominoRoundEvent[] }> = []
for (let seed = 1; seed <= 150; seed += 1) {
  const players = ['ann', 'bob', 'cid', 'dan'].slice(0, 2 + (seed % 3))
  const states = playGame(seed, players, (before, command, result) => { ROUND_EVENTS.push({ before, command, events: result.events }) })
  CORPUS.push(...states)
  FINISHED_ROUNDS.push(states[states.length - 1]!)
}
const PLAYING = CORPUS.filter((state) => state.status === 'playing')

/** Първото състояние от корпуса, което отговаря на условие (детерминирано). */
function findState(predicate: (state: DominoRoundState) => boolean): DominoRoundState {
  const found = PLAYING.find((state) => state.lastAccepted !== null && predicate(state))
  assert.ok(found, 'no state in the corpus matches')
  return found
}

// ── [1] Команди като недоверен вход ─────────────────────────────────────────

const REASONS = ['malformed-command', 'wrong-round', 'unknown-player', 'duplicate-command', 'round-finished', 'stale-command', 'future-command', 'not-your-turn', 'tile-not-in-hand', 'mandatory-tile-required', 'illegal-placement', 'end-required', 'invalid-end', 'draw-forbidden-has-move', 'draw-forbidden-empty-boneyard', 'unknown-slot']
const rejectionMessages = new Set<string>()

/** Отказ без изключение, без промяна на състоянието и без събития. */
function expectRejected(state: DominoRoundState, command: unknown, reason: string | null, label: string): DominoRoundCommandResult {
  const before = JSON.stringify(state)
  let result: DominoRoundCommandResult
  try {
    result = applyDominoRoundCommand(state, command)
  } catch (error) {
    assert.fail(`${label}: threw ${error instanceof Error ? error.message : String(error)}`)
  }
  assertions += 1
  assert.equal(result.status, 'rejected', `${label}: expected a rejection`)
  if (result.status !== 'rejected') return result
  if (reason !== null) assert.equal(result.reason, reason, `${label}: wrong reason (${result.message})`)
  assert.ok(REASONS.includes(result.reason), `${label}: unknown reason ${result.reason}`)
  assert.deepStrictEqual(Object.keys(result).sort(), ['message', 'reason', 'status'], `${label}: a rejection carries only status, reason and message`)
  assert.equal(JSON.stringify(state), before, `${label}: the state changed`)
  rejectionMessages.add(result.message)
  return result
}

const NOT_NUMBERS: unknown[] = [undefined, null, '1', '', true, false, [], [1], {}, () => 1, Symbol('n'), 1n, new Number(1)]
const BAD_NUMBERS: unknown[] = [Number.NaN, Infinity, -Infinity, -0, -1, 1.5, 2 ** 53, 2 ** 53 + 2, Number.MAX_VALUE, -Number.MAX_VALUE, Number.MIN_VALUE, 1e21]
const BAD_TYPES: unknown[] = [...NOT_NUMBERS, ...BAD_NUMBERS, 'PLACE', 'Place', ' place', 'place ', 'pass', 'skip', 'move', 'draw\u0000', 'place\n']
const BAD_IDS: unknown[] = [undefined, null, 1, true, [], {}, () => 1, Symbol('p'), 1n, '', ' ', '\t\n', 'x'.repeat(129), 'x'.repeat(100_000)]
const UNKNOWN_IDS = ['nobody', 'ANN', 'ann ', ' ann', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', 'ann\u0000', 'x'.repeat(128), '😀']
const BAD_COUNTERS: unknown[] = [...NOT_NUMBERS, ...BAD_NUMBERS, 0]
const BAD_STEPS: unknown[] = [...NOT_NUMBERS, ...BAD_NUMBERS]
const BAD_TILES: unknown[] = [...NOT_NUMBERS, ...BAD_NUMBERS, -1, 28, 100, 27.5, '3']
const BAD_SLOTS: unknown[] = [...NOT_NUMBERS, ...BAD_NUMBERS, '', 'ABCDEF0123456789', '0123456789abcde', '0123456789abcdef0', '0123456789abcdeg', ' 0123456789abcdef', '0123456789abcdef ', '0123456789abcdef\n', '0123456789abcdef\u0000', '0x23456789abcdef', 'x'.repeat(10_000)]
const BAD_ENDS: unknown[] = [null, 0, 1, true, {}, [], 'LEFT', ' left', 'right ', '', 'up', 'root', Symbol('e'), () => 'left']

// Бази: ход с поставяне (3 играчи), ход с теглене (2 играча), начало с задължителна плочка.
const PLACE_BASE = deepFreeze(json(findState((state) => state.playerOrder.length === 3 && getDominoTurnOptions(state).kind === 'place' && state.boneyard.length > 0)))
const DRAW_BASE = deepFreeze(json(findState((state) => state.playerOrder.length === 2 && getDominoTurnOptions(state).kind === 'draw' && state.boneyard.length >= 3)))
const ROOT_BASE = deepFreeze(json(newGame(11, ['ann', 'bob', 'cid'])))
const PLACE_CMD = commandFor(PLACE_BASE)!
const DRAW_CMD = commandFor(DRAW_BASE)!
const ROOT_CMD = commandFor(ROOT_BASE)!

check('[1] команди с грешни стойности във всяко поле се отказват, без изключение, промяна или събития', () => {
  for (const [name, base, command] of [['place', PLACE_BASE, PLACE_CMD], ['draw', DRAW_BASE, DRAW_CMD], ['root', ROOT_BASE, ROOT_CMD]] as const) {
    ok(applyDominoRoundCommand(base, command).status === 'accepted', `${name}: the base command is valid`)
    const known = base.playerOrder
    for (const value of BAD_TYPES) expectRejected(base, { ...command, type: value }, 'malformed-command', `${name}.type`)
    for (const value of BAD_IDS) expectRejected(base, { ...command, playerId: value }, 'malformed-command', `${name}.playerId`)
    for (const value of UNKNOWN_IDS) if (!known.includes(value)) expectRejected(base, { ...command, playerId: value }, 'unknown-player', `${name}.playerId unknown`)
    for (const value of BAD_COUNTERS) expectRejected(base, { ...command, roundNo: value }, 'malformed-command', `${name}.roundNo`)
    for (const value of BAD_COUNTERS) expectRejected(base, { ...command, turnSeq: value }, 'malformed-command', `${name}.turnSeq`)
    for (const value of BAD_STEPS) expectRejected(base, { ...command, step: value }, 'malformed-command', `${name}.step`)
    if (command.type === 'place') for (const value of BAD_TILES) expectRejected(base, { ...command, tile: value }, 'malformed-command', `${name}.tile`)
    if (command.type === 'draw') for (const value of BAD_SLOTS) expectRejected(base, { ...command, slotId: value }, 'malformed-command', `${name}.slotId`)
    for (const key of Object.keys(command)) {
      const without: Obj = { ...command }
      delete without[key]
      if (key === 'end') continue // „end“ е по избор
      expectRejected(base, without, 'malformed-command', `${name} without ${key}`)
    }
    for (const extra of ['extra', 'constructor', 'toString', 'x'.repeat(50_000), '', ' ']) {
      const result = expectRejected(base, { ...command, [extra]: 1 }, 'malformed-command', `${name} + ${extra.slice(0, 10)}`)
      if (result.status === 'rejected') ok(result.message.length < 120 && !result.message.includes('xxxxx'), 'the message does not echo untrusted text')
    }
    // Собствено свойство „__proto__“ (напр. от JSON.parse) е излишно поле, не промяна на прототипа.
    const hostile = JSON.parse(`{"__proto__":{"playerId":"ann"},${JSON.stringify(command).slice(1)}`) as unknown
    expectRejected(base, hostile, 'malformed-command', `${name} own __proto__`)
  }
  // „end“ при поставяне: всяка стойност извън left/right е 'invalid-end'; при първата плочка край не се дава.
  for (const value of BAD_ENDS) expectRejected(PLACE_BASE, { ...PLACE_CMD, end: value }, 'invalid-end', 'place.end')
  expectRejected(ROOT_BASE, { ...ROOT_CMD, end: 'left' }, 'invalid-end', 'the first tile has no end to choose')
  expectRejected(ROOT_BASE, { ...ROOT_CMD, end: 'right' }, 'invalid-end', 'the first tile has no end to choose')
  // „end“ не е позволено при теглене.
  expectRejected(DRAW_BASE, { ...DRAW_CMD, end: 'left' }, 'malformed-command', 'draw.end')
  expectRejected(DRAW_BASE, { ...DRAW_CMD, tile: 3 }, 'malformed-command', 'draw.tile (a draw is by position only)')
  expectRejected(PLACE_BASE, { ...PLACE_CMD, slotId: '0123456789abcdef' }, 'malformed-command', 'place.slotId')
})

check('[1] команда, която не е обикновен обект, се отказва; обект без прототип и замразена команда са като обикновените', () => {
  class Hostile { type = 'place'; playerId = PLACE_CMD.playerId; roundNo = PLACE_CMD.roundNo; turnSeq = PLACE_CMD.turnSeq; step = PLACE_CMD.step; tile = PLACE_CMD.tile }
  const notObjects: unknown[] = [undefined, null, 0, 1, '', 'place', true, 1n, Symbol('c'), () => PLACE_CMD, [], [PLACE_CMD], new Map(), new Set(), new Date(), /x/, new Hostile(), Object.create(PLACE_CMD), new Proxy([], {}), Promise.resolve(PLACE_CMD)]
  for (const [index, value] of notObjects.entries()) expectRejected(PLACE_BASE, value, 'malformed-command', `non-object #${index}`)
  for (const [command, base] of [[PLACE_CMD, PLACE_BASE], [DRAW_CMD, DRAW_BASE], [ROOT_CMD, ROOT_BASE]] as const) {
    const noProto = Object.assign(Object.create(null) as Obj, command)
    eq(canon(applyDominoRoundCommand(base, noProto)), canon(applyDominoRoundCommand(base, command)), 'an object without a prototype behaves like a plain one')
    eq(canon(applyDominoRoundCommand(base, deepFreeze({ ...command }))), canon(applyDominoRoundCommand(base, command)), 'a frozen command behaves like a plain one')
    const withSymbol = { ...command, [Symbol('ignored')]: 1 }
    ok(applyDominoRoundCommand(base, withSymbol).status === 'accepted', 'a symbol-keyed property is not a field and is ignored')
  }
})

// ── [2] Самоличност и ред ───────────────────────────────────────────────────

check('[2] повторена, закъсняла, бъдеща команда, чужд рунд, чужд играч и наблюдател', () => {
  const state = PLACE_BASE
  const command = PLACE_CMD
  const first = accept(state, command, 'first')
  expectRejected(first.state, command, 'duplicate-command', 'the same command twice')
  expectRejected(state, { ...command, roundNo: state.roundNo + 1 }, 'wrong-round', 'another round')
  expectRejected(state, { ...command, roundNo: Number.MAX_SAFE_INTEGER }, 'wrong-round', 'a huge roundNo')
  expectRejected(state, { ...command, turnSeq: state.turnSeq + 1 }, 'future-command', 'future turn')
  expectRejected(state, { ...command, turnSeq: Number.MAX_SAFE_INTEGER }, 'future-command', 'a huge turnSeq')
  expectRejected(state, { ...command, step: state.step + 1 }, 'future-command', 'future step')
  expectRejected(state, { ...command, step: Number.MAX_SAFE_INTEGER }, 'future-command', 'a huge step')
  expectRejected(state, { ...command, turnSeq: state.turnSeq - 1, step: 99 }, 'stale-command', 'older turn')
  for (const other of state.playerOrder.filter((id) => id !== state.currentPlayerId)) expectRejected(state, { ...command, playerId: other }, 'not-your-turn', `participant ${other}`)
  expectRejected(state, { ...command, playerId: 'stranger' }, 'unknown-player', 'a spectator')
  // Закъсняла: команда #1 след още две приети команди.
  const second = accept(first.state, commandFor(first.state)!, 'second')
  if (second.state.status === 'playing') {
    const third = accept(second.state, commandFor(second.state)!, 'third')
    if (third.state.status === 'playing') expectRejected(third.state, command, 'stale-command', 'the first command after two more accepted ones')
  }
})

check('[2] изтеглена позиция не може да се ползва повторно; чужда позиция и чужд ред', () => {
  let tested = 0
  for (const state of PLAYING) {
    if (getDominoTurnOptions(state).kind !== 'draw') continue
    const drawer = state.currentPlayerId!
    const command = commandFor(state, makeRng(tested + 5))!
    const drawn = accept(state, command, 'draw')
    // Повторение на същата команда → duplicate; ново теглене от същата (вече изтеглена) позиция → никога прието.
    expectRejected(drawn.state, command, 'duplicate-command', 'replay of the draw')
    if (drawn.state.status === 'playing' && drawn.state.currentPlayerId === drawer) {
      const again = { ...identityOf(drawn.state), type: 'draw', slotId: command.slotId }
      const result = applyDominoRoundCommand(drawn.state, again)
      ok(result.status === 'rejected' && ['unknown-slot', 'draw-forbidden-has-move'].includes(result.reason), 'a drawn slot cannot be drawn again')
    }
    for (const other of state.playerOrder.filter((id) => id !== drawer)) expectRejected(state, { ...command, playerId: other }, 'not-your-turn', 'another player draws')
    tested += 1
    if (tested >= 400) break
  }
  ok(tested >= 300, `enough draw situations (${tested})`)
})

check('[2] след края на рунда никоя команда не се приема; състоянието е замразено', () => {
  let probed = 0
  for (const finished of FINISHED_ROUNDS) {
    const frozen = deepFreeze(json(finished))
    const last = frozen.lastAccepted!
    for (const playerId of frozen.playerOrder) {
      for (const [turnSeq, step] of [[frozen.turnSeq, frozen.step], [last.turnSeq, last.step], [frozen.turnSeq + 1, 0], [1, 0]] as const) {
        for (const tile of [0, 13, 27]) {
          const place = { type: 'place', playerId, roundNo: frozen.roundNo, turnSeq, step, tile }
          const result = applyDominoRoundCommand(frozen, place)
          ok(result.status === 'rejected' && ['round-finished', 'duplicate-command'].includes(result.reason), 'a finished round accepts nothing')
          probed += 1
        }
        const draw = { type: 'draw', playerId, roundNo: frozen.roundNo, turnSeq, step, slotId: '0123456789abcdef' }
        const result = applyDominoRoundCommand(frozen, draw)
        ok(result.status === 'rejected' && ['round-finished', 'duplicate-command'].includes(result.reason), 'a finished round accepts no draw')
        probed += 1
      }
    }
  }
  ok(probed > 5000, `probes: ${probed}`)
})

check('[2] задължителната първа плочка не може да се заобиколи; само началният играч е на ход', () => {
  const starter = ROOT_BASE.currentPlayerId!
  const hand = ROOT_BASE.hands[starter]!
  const mandatory = ROOT_BASE.mandatoryTile!
  for (const tile of hand.filter((id) => id !== mandatory)) expectRejected(ROOT_BASE, { ...ROOT_CMD, tile }, 'mandatory-tile-required', `another tile ${tile}`)
  for (const tile of ALL_TILES.filter((id) => !hand.includes(id))) expectRejected(ROOT_BASE, { ...ROOT_CMD, tile }, 'tile-not-in-hand', `a tile outside the hand ${tile}`)
  for (const other of ROOT_BASE.playerOrder.filter((id) => id !== starter)) for (const tile of ROOT_BASE.hands[other]!) expectRejected(ROOT_BASE, { ...ROOT_CMD, playerId: other, tile }, 'not-your-turn', 'another player places')
  expectRejected(ROOT_BASE, { type: 'draw', ...identityOf(ROOT_BASE), slotId: ROOT_BASE.boneyard[0]!.slotId }, 'draw-forbidden-has-move', 'drawing instead of the mandatory first tile')
  for (const other of ROOT_BASE.playerOrder.filter((id) => id !== starter)) expectRejected(ROOT_BASE, { type: 'draw', ...identityOf(ROOT_BASE), playerId: other, slotId: ROOT_BASE.boneyard[0]!.slotId }, 'not-your-turn', 'another player draws')
  ok(applyDominoRoundCommand(ROOT_BASE, { ...ROOT_CMD, tile: mandatory }).status === 'accepted', 'the mandatory tile is accepted')
})

check('[2] подмяна на край: само допустимите краища; два варианта изискват избор', () => {
  let single = 0
  let both = 0
  for (const state of PLAYING) {
    const options = getDominoTurnOptions(state)
    if (options.kind !== 'place') continue
    const tiles = [...new Set(options.moves.map((move) => move.tile))]
    for (const tile of tiles) {
      const ends = options.moves.filter((move) => move.tile === tile).map((move) => move.end)
      const id = identityOf(state)
      if (ends.length === 1) {
        const wrong = ends[0] === 'left' ? 'right' : 'left'
        expectRejected(state, { type: 'place', ...id, tile, end: wrong }, 'illegal-placement', 'the other end does not fit')
        ok(applyDominoRoundCommand(state, { type: 'place', ...id, tile }).status === 'accepted', 'a single option needs no end')
        single += 1
      } else {
        expectRejected(state, { type: 'place', ...id, tile }, 'end-required', 'both ends fit: the choice is explicit')
        both += 1
      }
    }
    if (single + both > 1500) break
  }
  ok(single > 200 && both > 200, `single ${single}, both ${both}`)
})

check('[2] отказите не издават къде е скритата плочка или позиция (един и същ отговор за ръка на противник, купчина и верига)', () => {
  for (const state of PLAYING.filter((candidate) => candidate.chain.ends !== null).slice(0, 600)) {
    const player = state.currentPlayerId!
    const id = identityOf(state)
    const outside = ALL_TILES.filter((tile) => !state.hands[player]!.includes(tile))
    const answers = new Set(outside.map((tile) => {
      const result = applyDominoRoundCommand(state, { type: 'place', ...id, tile })
      return result.status === 'rejected' ? `${result.reason}|${result.message}` : 'accepted'
    }))
    eq(answers.size, 1, 'every tile outside the hand gets the same answer')
    ok([...answers][0]!.startsWith('tile-not-in-hand'), 'tile-not-in-hand')
    for (const other of state.playerOrder.filter((candidate) => candidate !== player)) {
      const reasons = new Set(ALL_TILES.map((tile) => { const result = applyDominoRoundCommand(state, { type: 'place', ...id, playerId: other, tile }); return result.status === 'rejected' ? `${result.reason}|${result.message}` : 'accepted' }))
      eq(reasons.size, 1, 'a player who is not on turn gets one answer for every tile')
    }
    if (getDominoTurnOptions(state).kind === 'draw') {
      const unknown = new Set(['0000000000000000', 'ffffffffffffffff', '0123456789abcdef'].filter((slot) => !state.boneyard.some((candidate) => candidate.slotId === slot)).map((slotId) => {
        const result = applyDominoRoundCommand(state, { type: 'draw', ...id, slotId })
        return result.status === 'rejected' ? result.reason : 'accepted'
      }))
      eq([...unknown], ['unknown-slot'], 'an unknown position')
    } else {
      // Играч с ход не научава нищо за купчината: тегленето е забранено преди да се търси позицията.
      for (const slot of state.boneyard.slice(0, 2)) expectRejected(state, { type: 'draw', ...id, slotId: slot.slotId }, 'draw-forbidden-has-move', 'draw with a move available')
      expectRejected(state, { type: 'draw', ...id, slotId: '0123456789abcdef' }, 'draw-forbidden-has-move', 'draw with a move available (unknown slot)')
    }
  }
})

// ── [3] Екзотични обекти и фъз ──────────────────────────────────────────────

check('[3] акцесори и прокси, които хвърлят, не дават изключение; полетата се четат по веднъж', () => {
  const boom = (): never => { throw new Error('boom') }
  const revoked = (() => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy })()
  const hostile: Array<[string, unknown]> = [
    ['revoked proxy', revoked],
    ['proxy that throws everywhere', new Proxy({}, { ownKeys: boom, getPrototypeOf: boom, get: boom, has: boom, getOwnPropertyDescriptor: boom })],
    ['proxy whose prototype throws', new Proxy({ ...PLACE_CMD }, { getPrototypeOf: boom })],
    ['proxy whose keys throw', new Proxy({ ...PLACE_CMD }, { ownKeys: boom })],
    ['proxy whose reads throw', new Proxy({ ...PLACE_CMD }, { get: boom })],
    ['proxy whose descriptor throws', new Proxy({ ...PLACE_CMD }, { getOwnPropertyDescriptor: boom })],
  ]
  for (const key of Object.keys(PLACE_CMD)) {
    hostile.push([`getter that throws on ${key}`, Object.defineProperty({ ...PLACE_CMD }, key, { enumerable: true, get: boom })])
  }
  for (const [name, value] of hostile) expectRejected(PLACE_BASE, value, 'malformed-command', name)

  // Полето се чете точно веднъж: акцесор, който „обръща“ стойността, не може да мине проверката с една и да се ползва с друга.
  for (const [command, base] of [[PLACE_CMD, PLACE_BASE], [DRAW_CMD, DRAW_BASE]] as const) {
    const expected = canon(applyDominoRoundCommand(base, command))
    for (const key of Object.keys(command)) {
      let reads = 0
      const good = command[key]
      const flipping = Object.defineProperty({ ...command }, key, { enumerable: true, get: () => { reads += 1; return reads === 1 ? good : 'garbage' } })
      eq(canon(applyDominoRoundCommand(base, flipping)), expected, `${key}: only the first read counts`)
      eq(reads, 1, `${key}: read exactly once`)
    }
    const reads: Record<string, number> = {}
    const counting = new Proxy({ ...command }, { get: (target, key, receiver) => { reads[String(key)] = (reads[String(key)] ?? 0) + 1; return Reflect.get(target, key, receiver) } })
    eq(canon(applyDominoRoundCommand(base, counting)), expected, 'a proxy command behaves like a plain one')
    ok(Object.values(reads).every((count) => count <= 1), `each field is read at most once: ${JSON.stringify(reads)}`)
  }
})

const FUZZ_POOL: unknown[] = [...NOT_NUMBERS, ...BAD_NUMBERS, 'place', 'draw', 'left', 'right', 'ann', '__proto__', 0, 1, 2, 3, 27, 28, '0123456789abcdef', Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]

function legalAccordingToOptions(state: DominoRoundState, command: Obj): boolean {
  const id = identityOf(state)
  if (command.playerId !== id.playerId || command.roundNo !== id.roundNo || command.turnSeq !== id.turnSeq || command.step !== id.step) return false
  const options = getDominoTurnOptions(state)
  if (command.type === 'draw') return options.kind === 'draw' && options.slotIds.includes(command.slotId as string)
  if (options.kind === 'root') return command.end === undefined && options.tiles.includes(command.tile as number)
  if (options.kind === 'place') {
    const matching = options.moves.filter((move) => move.tile === command.tile)
    return command.end === undefined ? matching.length === 1 : matching.some((move) => move.end === command.end)
  }
  return false
}

check('[3] фъз: 40 000 враждебни команди никога не хвърлят, не променят замразен вход и се приемат само ако наистина са позволени', () => {
  const rng = makeRng(2026)
  const frozen = PLAYING.filter((_state, index) => index % 4 === 0).map((state) => deepFreeze(json(state)))
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!
  const counts = { accepted: 0, rejected: 0 }
  for (let iteration = 0; iteration < 40_000; iteration += 1) {
    const state = pick(frozen)
    const base = commandFor(state, rng)!
    const copy: Obj = { ...base }
    const keys = Object.keys(copy)
    const roll = rng()
    if (roll < 0.3) copy[pick(keys)] = pick(FUZZ_POOL)
    else if (roll < 0.4) delete copy[pick(keys)]
    else if (roll < 0.5) Object.defineProperty(copy, pick(['extra', '__proto__', 'end', 'tile', 'slotId', 'constructor']), { value: pick(FUZZ_POOL), enumerable: true, configurable: true, writable: true })
    else if (roll < 0.62) { copy[pick(keys)] = pick(FUZZ_POOL); copy[pick(keys)] = pick(FUZZ_POOL) }
    else if (roll < 0.74) { const key = pick(['roundNo', 'turnSeq', 'step']); copy[key] = (copy[key] as number) + pick([-2, -1, 1, 2]) }
    else if (roll < 0.84) copy.playerId = pick(state.playerOrder)
    else if (roll < 0.9) copy.type = copy.type === 'place' ? 'draw' : 'place'
    else if (roll < 0.95) { copy.tile = pick(ALL_TILES); delete copy.slotId }
    else for (const key of keys) copy[key] = pick(FUZZ_POOL)
    let result: DominoRoundCommandResult
    try {
      result = applyDominoRoundCommand(state, copy)
    } catch (error) {
      assert.fail(`iteration ${iteration}: threw ${error instanceof Error ? error.message : String(error)}`)
    }
    assertions += 1
    if (result.status === 'accepted') {
      counts.accepted += 1
      ok(legalAccordingToOptions(state, copy), `iteration ${iteration}: accepted a command that the options do not allow`)
      eq(findDominoRoundViolations(result.state), [], 'the accepted state is valid')
    } else {
      counts.rejected += 1
      ok(REASONS.includes(result.reason), 'a known reason')
      rejectionMessages.add(result.message)
    }
  }
  ok(counts.accepted > 400 && counts.rejected > 30_000, `accepted ${counts.accepted}, rejected ${counts.rejected}`)
})

check('[3] съобщенията за отказ са краен набор от постоянни низове (без недоверен текст, без плочки и позиции)', () => {
  ok(rejectionMessages.size > 10 && rejectionMessages.size <= 40, `distinct messages: ${rejectionMessages.size}`)
  for (const message of rejectionMessages) {
    ok(message.length < 100, 'short')
    ok(!/[0-9a-f]{16}/.test(message) && !/\btile \d/.test(message) && !/xxxxx|nobody|__proto__/.test(message), `no data in "${message}"`)
  }
})

// ── [4] Повредено състояние срещу невалидна команда ─────────────────────────

check('[4] повредено вътрешно състояние е изключение (invariant-violation), а невалидна команда — отказ; двете не се бъркат', () => {
  const corruptions: Array<[string, (state: Obj) => void]> = [
    ['a tile duplicated', (state) => { (state.hands as Record<string, number[]>)[PLACE_BASE.playerOrder[1]!]![0] = (state.hands as Record<string, number[]>)[PLACE_BASE.playerOrder[0]!]![0]! }],
    ['a tile missing', (state) => { (state.boneyard as unknown[]).pop() }],
    ['an unknown current player', (state) => { state.currentPlayerId = 'ghost' }],
    ['an extra field', (state) => { state.secret = 1 }],
    ['a missing field', (state) => { delete state.hands }],
    ['an impossible turn', (state) => { state.currentPlayerId = PLACE_BASE.playerOrder.find((id) => id !== PLACE_BASE.currentPlayerId)! }],
  ]
  for (const [name, corrupt] of corruptions) {
    const state = json(PLACE_BASE) as unknown as Obj
    corrupt(state)
    for (const command of [PLACE_CMD, { type: 'nonsense' }, null, undefined, 'x']) {
      assertions += 1
      assert.throws(() => applyDominoRoundCommand(state as unknown as DominoRoundState, command), (error: unknown) => error instanceof DominoEngineError && error.code === 'invariant-violation', `${name}: a corrupted state throws invariant-violation (never a rejection)`)
    }
  }
  // Обратното: никаква враждебна команда върху ВАЛИДНО състояние не дава DominoEngineError (покрито от фъза); тук — няколко явни.
  for (const command of [null, undefined, 1, 'x', [], {}, { type: 'place' }, { type: 'draw', slotId: 1 }]) expectRejected(PLACE_BASE, command, 'malformed-command', 'invalid command on a valid state')
})

check('[4] NaN, Infinity, -0, дроби, отрицателни и огромни числа при директно извикване: повреденото състояние е изключение, а началото на рунд — отказ', () => {
  const bads: unknown[] = [Number.NaN, Infinity, -Infinity, -0, 1.5, -1, 2 ** 53, Number.MAX_VALUE, '1', null, undefined, {}, [], 1n]
  const firstHolder = PLACE_BASE.playerOrder[0]!
  const targets: Array<Array<string | number>> = [['roundNo'], ['turnSeq'], ['step'], ['consecutivePasses'], ['lastAccepted', 'turnSeq'], ['lastAccepted', 'step'], ['chain', 'tiles', 0, 'tile'], ['hands', firstHolder, 0], ['boneyard', 0, 'tile']]
  let probed = 0
  for (const path of targets) {
    const original = path.reduce<unknown>((current, key) => (current as Record<string | number, unknown>)[key], PLACE_BASE)
    for (const bad of bads) {
      if (Object.is(bad, original)) continue
      const state = json(PLACE_BASE)
      let holder = state as unknown as Record<string | number, unknown>
      for (const key of path.slice(0, -1)) holder = holder[key] as Record<string | number, unknown>
      holder[path[path.length - 1]!] = bad
      ok(findDominoRoundViolations(state).length > 0, `${path.join('.')} := ${String(typeof bad === 'bigint' ? 'bigint' : bad)} must be a violation`)
      for (const call of [() => applyDominoRoundCommand(state, PLACE_CMD), () => getDominoTurnOptions(state), () => createDominoRoundView(state, null), () => createDominoRoundView(state, firstHolder)]) {
        assertions += 1
        assert.throws(call, (error: unknown) => error instanceof DominoEngineError && error.code === 'invariant-violation', 'a corrupted state is never answered as a normal result')
      }
      probed += 1
    }
  }
  ok(probed > 100, `probes: ${probed}`)
  // Началото на рунд със злонамерени числа и вход.
  for (const bad of [0, ...bads]) {
    assertions += 1
    assert.throws(() => startDominoRound({ roundNo: bad as number, playerIds: ['a', 'b'], starter: { kind: 'opening' }, random: seeded(1) }), (error: unknown) => error instanceof DominoEngineError && error.code === 'invalid-input', `roundNo ${String(typeof bad === 'bigint' ? 'bigint' : bad)}`)
  }
  const hostileInputs: unknown[] = [null, undefined, 1, 'x', [], { roundNo: 1 }, { roundNo: 1, playerIds: ['a'], starter: { kind: 'opening' } }, { roundNo: 1, playerIds: ['a', 'a'], starter: { kind: 'opening' } }, { roundNo: 1, playerIds: ['a', 'b'], starter: { kind: 'player', playerId: 'ghost' } }, { roundNo: 1, playerIds: ['a', 'b'], starter: null }, { roundNo: 1, playerIds: ['a', 'b', 'c', 'd', 'e'], starter: { kind: 'opening' } }, { roundNo: 1, playerIds: ['a', ''], starter: { kind: 'opening' } }, { roundNo: 1, playerIds: ['a', 'x'.repeat(129)], starter: { kind: 'opening' } }]
  for (const input of hostileInputs) {
    assertions += 1
    assert.throws(() => startDominoRound(input as Parameters<typeof startDominoRound>[0]), (error: unknown) => error instanceof DominoEngineError && error.code === 'invalid-input', 'a bad round start is invalid-input')
  }
})

// ── [5] Скрита информация: близнаци ─────────────────────────────────────────

/**
 * Състояние със същата публична картина и същите ръце на играчите в `keep`, но други скрити плочки (останалите ръце и купчината).
 * Връща null, ако промяната не е възможна или близнакът не е валидно състояние.
 */
function hiddenTwin(state: DominoRoundState, keep: ReadonlyArray<string | null>, rng: () => number): DominoRoundState | null {
  const twin = json(state)
  const owners = state.playerOrder.filter((id) => !keep.includes(id))
  const pool: number[] = []
  for (const id of owners) pool.push(...state.hands[id]!)
  for (const slot of state.boneyard) pool.push(slot.tile)
  shuffleInPlace(pool, rng)
  let cursor = 0
  for (const id of owners) twin.hands[id] = twin.hands[id]!.map(() => pool[cursor++]!)
  for (const slot of twin.boneyard) slot.tile = pool[cursor++]!
  if (canon(twin) === canon(state)) return null
  return findDominoRoundViolations(twin).length === 0 ? twin : null
}

const viewersOf = (state: DominoRoundState): Array<string | null> => [...state.playerOrder, null, 'stranger']
const publicFlow = (events: readonly DominoRoundEvent[]): string => canon(projectDominoRoundEvents(events, null).map((event) => (event.type === 'tile-drawn' ? { type: event.type, playerId: event.playerId, slotIndex: event.slotIndex } : event)))

check('[5] изглед: две състояния, различни само в скритото, дават еднакъв изглед за всеки участник, наблюдател и непознат', () => {
  const rng = makeRng(77)
  let compared = 0
  let sensitive = 0
  for (const state of CORPUS) {
    for (const viewer of viewersOf(state)) {
      const twin = hiddenTwin(state, [viewer], rng)
      if (twin === null) continue
      eq(canon(createDominoRoundView(state, viewer)), canon(createDominoRoundView(twin, viewer)), `the view of ${String(viewer)} depends on hidden tiles`)
      compared += 1
    }
    // Чувствителност на теста: при различна СОБСТВЕНА ръка изгледът се различава (иначе сравнението нищо не доказва).
    if (state.status === 'playing' && state.playerOrder.length >= 2 && sensitive < 300) {
      const [first, second] = state.playerOrder as [string, string]
      const swapped = json(state)
      const own = swapped.hands[first]!
      swapped.hands[first] = swapped.hands[second]!
      swapped.hands[second] = own
      if (state.hands[first]!.length === state.hands[second]!.length && canon(state.hands[first]) !== canon(state.hands[second]) && findDominoRoundViolations(swapped).length === 0) {
        ok(canon(createDominoRoundView(state, first)) !== canon(createDominoRoundView(swapped, first)), 'the comparison would notice a change of the own hand')
        sensitive += 1
      }
    }
  }
  ok(compared > 5000, `compared pairs: ${compared}`)
  ok(sensitive > 50, `sensitivity checks: ${sensitive}`)
})

check('[5] събития и последователности от тегления и ходове на различни играчи: проекцията не зависи от чуждите плочки', () => {
  const rng = makeRng(78)
  let drawPairs = 0
  let sequences = 0
  let afterViews = 0
  for (const state of PLAYING) {
    if (getDominoTurnOptions(state).kind !== 'draw') continue
    const drawer = state.currentPlayerId!
    const watchers = [...state.playerOrder.filter((id) => id !== drawer), null, 'stranger']
    for (const watcher of watchers) {
      const twin = hiddenTwin(state, [watcher], rng)
      if (twin === null) continue
      // Серия от теглене на един и същ играч (докато няма ход), върху двете състояния, от същите позиции.
      let a: DominoRoundState = state
      let b: DominoRoundState = twin
      for (let draws = 0; draws < 14 && a.status === 'playing' && b.status === 'playing'; draws += 1) {
        const optionsA = getDominoTurnOptions(a)
        const optionsB = getDominoTurnOptions(b)
        if (optionsA.kind !== 'draw' || optionsB.kind !== 'draw' || a.currentPlayerId !== drawer || b.currentPlayerId !== drawer) break
        const slot = optionsA.slotIds[Math.floor(rng() * optionsA.slotIds.length)]!
        const realTile = a.boneyard.find((candidate) => candidate.slotId === slot)!.tile
        const resultA = accept(a, drawCmd(a, slot), 'draw A')
        const resultB = accept(b, drawCmd(b, slot), 'draw B')
        const forWatcherA = projectDominoRoundEvents(resultA.events, watcher)
        const forWatcherB = projectDominoRoundEvents(resultB.events, watcher)
        eq(canon(forWatcherA[0]), canon(forWatcherB[0]), 'the draw of another player does not depend on the tile')
        eq(Object.keys(forWatcherA[0]!).sort(), ['boneyardCount', 'handCount', 'playerId', 'slotIndex', 'type'], 'only counters and the position index')
        // Изтеглилият вижда плочката и позицията си; в близнака те са други — теглилият НЕ е изолиран от стойността.
        const forDrawer = projectDominoRoundEvents(resultA.events, drawer)[0] as { slotId?: string; tile?: number }
        eq([forDrawer.slotId, forDrawer.tile], [slot, realTile], 'the drawer sees the tile and the position')
        drawPairs += 1
        if (publicFlow(resultA.events) !== publicFlow(resultB.events)) break // публичният ход се различава заради самите плочки — това е играта
        for (const viewer of [watcher, null, 'stranger']) {
          eq(canon(createDominoRoundView(resultA.state, viewer)), canon(createDominoRoundView(resultB.state, viewer)), 'the view after the draw does not depend on the tile')
          afterViews += 1
        }
        a = resultA.state
        b = resultB.state
        sequences += 1
      }
    }
  }
  ok(drawPairs > 500 && sequences > 300 && afterViews > 900, `draw pairs ${drawPairs}, sequence steps ${sequences}, views ${afterViews}`)
})

check('[5] преход между различни играчи: ход на гледащия при различно скрито → публичните събития и изгледът му съвпадат', () => {
  const rng = makeRng(79)
  let compared = 0
  for (const state of PLAYING) {
    const options = getDominoTurnOptions(state)
    if (options.kind === 'finished') continue
    const mover = state.currentPlayerId!
    const command = commandFor(state, rng)!
    // Играчът на ход и гледащият запазват ръцете си; скритото (останалите ръце и купчината) е различно.
    for (const viewer of viewersOf(state)) {
      if (viewer === mover) continue
      const twin = hiddenTwin(state, [mover, viewer], rng)
      if (twin === null) continue
      const resultA = accept(state, command, 'mover A')
      const resultB = accept(twin, command, 'mover B')
      eq(canon(projectDominoRoundEvents(resultA.events, viewer).filter((event) => event.type !== 'turn-started' && event.type !== 'turn-passed' && event.type !== 'round-ended')), canon(projectDominoRoundEvents(resultB.events, viewer).filter((event) => event.type !== 'turn-started' && event.type !== 'turn-passed' && event.type !== 'round-ended')), 'the mover\'s events for others do not depend on the hidden')
      if (publicFlow(resultA.events) === publicFlow(resultB.events)) {
        eq(canon(createDominoRoundView(resultA.state, viewer)), canon(createDominoRoundView(resultB.state, viewer)), 'the view after the move does not depend on the hidden')
        compared += 1
      }
    }
  }
  ok(compared > 3000, `compared: ${compared}`)
})

// ── [6] Скрита информация: сериализация и защити ────────────────────────────

const VIEW_KEYS = ['boneyardCount', 'chain', 'consecutivePasses', 'currentPlayerId', 'end', 'own', 'players', 'roundNo', 'status', 'turn', 'viewer']
const FORBIDDEN_KEYS = ['"boneyard"', '"hands"', '"mandatoryTile"', '"lastAccepted"', '"starterId"', '"playerOrder"', '"slotIndex"']

check('[6] изглед: само позволените ключове; чужди ръце, позиции и вътрешни полета липсват в сериализацията', () => {
  let views = 0
  for (const state of CORPUS.filter((_candidate, index) => index % 3 === 0)) {
    const drawer = state.status === 'playing' && getDominoTurnOptions(state).kind === 'draw' ? state.currentPlayerId : null
    for (const viewer of viewersOf(state)) {
      const view = createDominoRoundView(state, viewer)
      const text = JSON.stringify(view)
      eq(Object.keys(view).sort(), VIEW_KEYS, 'the view keys')
      for (const forbidden of FORBIDDEN_KEYS) ok(!text.includes(forbidden), `the view must not contain ${forbidden}`)
      for (const slot of state.boneyard) ok(text.includes(slot.slotId) === (viewer !== null && viewer === drawer), 'position ids only for the player who may draw')
      for (const entry of view.players) eq(Object.keys(entry).sort(), ['handCount', 'playerId'], 'only counts per player')
      const isPlayer = viewer !== null && state.playerOrder.includes(viewer)
      if (isPlayer) {
        eq(Object.keys(view.own!).sort(), ['actions', 'hand'], 'the own part')
        eq(view.own!.hand, state.hands[viewer]!, 'the own hand')
        for (const other of state.playerOrder.filter((id) => id !== viewer)) {
          const hand = state.hands[other]!
          if (hand.length >= 2) ok(!text.includes(JSON.stringify(hand)), 'another hand is not in the view')
        }
      } else {
        eq(view.own, null, 'a spectator has no own part')
        eq(view.viewer, { playerId: null, role: 'spectator' }, 'the spectator role')
      }
      views += 1
    }
  }
  ok(views > 4000, `views: ${views}`)
})

check('[6] непознати идентификатори на гледащия са наблюдатели: без собствена част, без позиции, без изключение', () => {
  const state = findState((candidate) => candidate.playerOrder.length === 2 && getDominoTurnOptions(candidate).kind === 'draw')
  const events = ROUND_EVENTS.find((entry) => entry.events.some((event) => event.type === 'tile-drawn'))!.events
  const strangers: unknown[] = ['', ' ', 'stranger', 'ANN', 'Ann', 'ann ', ' ann', 'an', 'ann\u0000', '__proto__', 'constructor', 'toString', 'hasOwnProperty', '0', 'null', 'undefined', 123, 0, true, {}, [], ['ann'], () => 'ann', undefined, Symbol('s'), 1n]
  const reference = canon(createDominoRoundView(state, null))
  for (const stranger of strangers) {
    const view = createDominoRoundView(state, stranger as string | null)
    eq(canon(view), reference, `the view for ${String(typeof stranger)} equals the public one`)
    eq(canon(projectDominoRoundEvents(events, stranger as string | null)), canon(projectDominoRoundEvents(events, null)), 'projection for an unknown id equals the public one')
  }
})

check('[6] проекция: всяко събитие е само допустимите полета; изтеглената плочка/позиция — само при теглещия; проекциите са чист JSON', () => {
  const allowed: Record<string, string[]> = {
    'tile-placed': ['end', 'ends', 'flipped', 'handCount', 'playerId', 'tile', 'type'],
    'turn-passed': ['consecutivePasses', 'playerId', 'turnSeq', 'type'],
    'turn-started': ['playerId', 'turnSeq', 'type'],
    'round-ended': ['reason', 'type', 'winnerId'],
  }
  let checkedEvents = 0
  for (const entry of ROUND_EVENTS) {
    for (const viewer of viewersOf(entry.before)) {
      const projected = projectDominoRoundEvents(entry.events, viewer)
      const text = JSON.stringify(projected)
      eq(JSON.parse(text), projected, 'a projection is plain JSON')
      projected.forEach((event, index) => {
        const raw = entry.events[index]!
        if (event.type === 'tile-drawn') {
          const mine = viewer !== null && viewer === event.playerId
          eq(Object.keys(event).sort(), mine ? ['boneyardCount', 'handCount', 'playerId', 'slotId', 'slotIndex', 'tile', 'type'] : ['boneyardCount', 'handCount', 'playerId', 'slotIndex', 'type'], 'tile-drawn keys')
          if (!mine && raw.type === 'tile-drawn') ok(!text.includes(raw.slotId), 'no position id for others')
        } else {
          const keys = Object.keys(event).sort()
          ok(keys.every((key) => (allowed[event.type] ?? []).includes(key)), `unexpected keys ${keys.join(',')} for ${event.type}`)
        }
        checkedEvents += 1
      })
    }
  }
  ok(checkedEvents > 20_000, `events: ${checkedEvents}`)
})

check('[6] сървърните събития отказват случайна сериализация; структурно копие и проекция са позволени', () => {
  let rawEvents = 0
  const types = new Set<string>()
  for (const entry of ROUND_EVENTS) {
    assertions += 1
    assert.throws(() => JSON.stringify(entry.events), (error: unknown) => error instanceof DominoEngineError && /projectDominoRoundEvents/.test(error.message), 'JSON.stringify(events) must fail loudly')
    assert.throws(() => JSON.stringify({ result: { status: 'accepted', events: entry.events } }), DominoEngineError, 'a result with raw events cannot be serialized by accident')
    for (const event of entry.events) {
      assert.throws(() => JSON.stringify(event), DominoEngineError)
      ok(!Object.keys(event).includes('toJSON'), 'the guard is not an enumerable field')
      types.add(event.type)
      rawEvents += 1
    }
    eq(canon(structuredClone(entry.events)), canon(entry.events), 'a structured copy keeps the data (server side)')
  }
  eq([...types].sort(), ['round-ended', 'tile-drawn', 'tile-placed', 'turn-passed', 'turn-started'], 'every event type is guarded')
  ok(rawEvents > 5000, `raw events: ${rawEvents}`)
  // Състоянието НЕ е защитено нарочно: сървърът го запазва като JSON.
  eq(typeof JSON.stringify(CORPUS[0]), 'string', 'the state serializes')
})

check('[6] край на рунда (последна плочка и блокиране): чуждите ръце остават скрити; разкриването е Етап 2', () => {
  let domino = 0
  let blocked = 0
  for (const finished of FINISHED_ROUNDS) {
    for (const viewer of viewersOf(finished)) {
      const view = createDominoRoundView(finished, viewer)
      const text = JSON.stringify(view)
      eq(view.end, finished.end, 'the result is public')
      eq(view.turn, null, 'no turn after the end')
      eq(view.own === null, !(viewer !== null && finished.playerOrder.includes(viewer)), 'own part only for players')
      for (const other of finished.playerOrder.filter((id) => id !== viewer)) {
        const hand = finished.hands[other]!
        if (hand.length >= 2) ok(!text.includes(JSON.stringify(hand)), 'another hand stays hidden after the round (the reveal is a Stage 2 matter)')
      }
      eq(view.own?.actions ?? { moves: [], draw: null }, { moves: [], draw: null }, 'no actions after the end')
    }
    if (finished.end!.reason === 'domino') domino += 1
    else blocked += 1
  }
  ok(domino > 20 && blocked > 5, `domino ${domino}, blocked ${blocked}`)
})

// ── [7] Гранични сценарии ───────────────────────────────────────────────────

const ZERO_TILES = [0, 1, 2, 3, 4, 5, 6].map((value) => tid(0, value))

/** Десет плочки, които затварят всички нули (краища 0/0): всеки следващ играч остава без ход. */
const CIRCUIT = [[0, 0], [0, 1], [1, 2], [2, 0], [0, 3], [3, 4], [4, 0], [0, 5], [5, 6], [6, 0]] as const
const CIRCUIT_RIGHT_ENDS = [0, 1, 2, 0, 3, 4, 0, 5, 6, 0]
const CIRCUIT_PLAYERS = ['p1', 'p2', 'p3', 'p4']

/** Рунд, в който цикълът се играе по ред; връща състоянието след всяка плочка от цикъла и последния резултат. */
function playCircuit(count: number): { players: string[]; state: DominoRoundState; result: Accepted } {
  const players = CIRCUIT_PLAYERS.slice(0, count)
  const hands: number[][] = players.map(() => [])
  CIRCUIT.forEach(([a, b], index) => { hands[index % count]!.push(tid(a, b)) })
  let state = roundFromDeck(players, makeDeck(count, hands), 'p1')
  let result: Accepted | null = null
  for (let index = 0; index < CIRCUIT.length; index += 1) {
    const [a, b] = CIRCUIT[index]!
    eq(state.currentPlayerId, players[index % count], `n=${count} tile ${index}: the turn follows the rotation`)
    result = acceptChecked(state, index === 0 ? placeCmd(state, tid(a, b)) : placeCmd(state, tid(a, b), 'right'), `n=${count} tile ${index}`)
    state = result.state
    if (index < CIRCUIT.length - 1) { eq(state.chain.ends!.right, CIRCUIT_RIGHT_ENDS[index]); eq(state.status, 'playing') }
  }
  return { players, state, result: result! }
}

/** Цикълът + (при 2 и 3 играчи) теглене на цялата купчина от играча без ход → блокиран рунд. */
function circuitFinal(count: number): DominoRoundState {
  let { state, result } = playCircuit(count)
  while (state.status === 'playing') {
    result = acceptChecked(state, drawCmd(state, state.boneyard[0]!.slotId), 'circuit draw')
    state = result.state
  }
  return state
}

check('[7] ръка от 21 плочки (теглене на цялата купчина), автоматичен пас и връщане на реда', () => {
  let state = roundFromDeck(['ann', 'bob'], makeDeck(2, [ZERO_TILES]), 'ann')
  eq(state.boneyard.length, 14)
  state = acceptChecked(state, placeCmd(state, tid(0, 0)), 'the double 0:0').state
  eq(state.chain.ends, { left: 0, right: 0 })
  eq([state.currentPlayerId, getDominoTurnOptions(state).kind], ['bob', 'draw'])
  let last: Accepted | null = null
  for (let drawn = 1; drawn <= 14; drawn += 1) {
    last = acceptChecked(state, drawCmd(state, state.boneyard[0]!.slotId), `draw ${drawn}`)
    state = last.state
    if (drawn < 14) eq([state.currentPlayerId, state.hands.bob!.length, state.step, state.boneyard.length], ['bob', 7 + drawn, drawn, 14 - drawn], 'the player keeps the turn while drawing')
  }
  eq(last!.events.map((event) => event.type), ['tile-drawn', 'turn-passed', 'turn-started'], 'the last draw: automatic pass, the turn returns')
  eq([state.currentPlayerId, state.hands.bob!.length, state.boneyard.length, state.consecutivePasses, state.step], ['ann', 21, 0, 1, 0])
  eq(state.turnSeq, 3, 'turnSeq: 1 (ann), 2 (bob), 3 (ann again)')
  eq(state.lastAccepted, { playerId: 'bob', turnSeq: 2, step: 13, action: 'draw' })
  const view = createDominoRoundView(state, 'bob')
  eq(view.own!.hand.length, 21)
  ok(JSON.stringify(view).length < 4096 && JSON.stringify(state).length < 4096, 'the sizes stay small')
  // Рундът може да продължи до края с валидно състояние на всяка стъпка.
  const rng = makeRng(5)
  let maxHand = 21
  for (let guard = 0; guard < 300 && state.status === 'playing'; guard += 1) {
    state = acceptChecked(state, commandFor(state, rng)!, 'continue').state
    maxHand = Math.max(maxHand, ...state.playerOrder.map((id) => state.hands[id]!.length))
  }
  eq(state.status, 'finished')
  ok(maxHand <= 28, 'a hand never exceeds the whole set')
})

check('[7] последната плочка от купчината: ход (стъпка 14, граница) или автоматичен пас', () => {
  // Играч тегли всички 13 безполезни и накрая 0:1 → има ход при празна купчина; стъпка 14 е валидна.
  const players = ['ann', 'bob']
  const deck = makeDeck(2, [[tid(0, 0), ...[2, 3, 4, 5, 6].map((value) => tid(0, value))]], [tid(0, 1)])
  let state = roundFromDeck(players, deck, 'ann')
  state = acceptChecked(state, placeCmd(state, tid(0, 0)), 'root').state
  const useless = state.boneyard.filter((slot) => slot.tile !== tid(0, 1)).map((slot) => slot.slotId)
  eq(useless.length, 13)
  for (const slotId of useless) state = acceptChecked(state, drawCmd(state, slotId), 'useless draw').state
  eq([state.step, state.boneyard.length, state.currentPlayerId], [13, 1, 'bob'])
  const final = acceptChecked(state, drawCmd(state, slotOfTile(state, tid(0, 1))), 'the last tile')
  eq(final.events.map((event) => event.type), ['tile-drawn'], 'a move exists: no pass, the turn stays')
  state = final.state
  eq([state.step, state.boneyard.length, state.currentPlayerId, state.consecutivePasses, state.hands.bob!.length], [14, 0, 'bob', 0, 21])
  eq(getDominoTurnOptions(state).kind, 'place')
  expectRejected(state, placeCmd(state, tid(0, 1)), 'end-required', 'both equal ends: the choice is explicit')
  const next = acceptChecked(state, placeCmd(state, tid(0, 1), 'left'), 'place on the left')
  eq(next.state.consecutivePasses, 0)
  eq(next.state.hands.bob!.length, 20)
})

check('[7] дълга верига: 25 плочки при 4 играчи; последната плочка пасва на двата края и изисква избор; кръгът затваря краищата', () => {
  // Затворена пътека по K7 без триъгълника 1-2-3 (степените остават четни) + 7 двойни = 25 плочки.
  const edges: Array<[number, number]> = []
  for (let a = 0; a < 7; a += 1) for (let b = a + 1; b < 7; b += 1) if (![[1, 2], [2, 3], [1, 3]].some(([x, y]) => x === a && y === b)) edges.push([a, b])
  ok(edges.length === 18, '18 edges')
  const adjacency = new Map<number, Array<{ to: number; id: number }>>()
  edges.forEach(([a, b], id) => {
    adjacency.set(a, [...(adjacency.get(a) ?? []), { to: b, id }])
    adjacency.set(b, [...(adjacency.get(b) ?? []), { to: a, id }])
  })
  const usedEdges = new Set<number>()
  const stack = [0]
  const trail: number[] = []
  while (stack.length > 0) {
    const vertex = stack[stack.length - 1]!
    const list = adjacency.get(vertex) ?? []
    while (list.length > 0 && usedEdges.has(list[list.length - 1]!.id)) list.pop()
    if (list.length === 0) trail.push(stack.pop()!)
    else { const edge = list.pop()!; usedEdges.add(edge.id); stack.push(edge.to) }
  }
  trail.reverse()
  eq([trail.length, trail[0], trail[trail.length - 1]], [19, 0, 0], 'a closed trail over all 18 edges')
  const order: Array<[number, number]> = [[0, 0]]
  const doubled = new Set<number>([0])
  for (let index = 0; index < trail.length - 1; index += 1) {
    order.push([trail[index]!, trail[index + 1]!])
    if (!doubled.has(trail[index + 1]!)) { doubled.add(trail[index + 1]!); order.push([trail[index + 1]!, trail[index + 1]!]) }
  }
  eq(order.length, 25)
  const players = ['p1', 'p2', 'p3', 'p4']
  const hands: number[][] = [[], [], [], []]
  order.forEach(([a, b], index) => { hands[index % 4]!.push(tid(a, b)) })
  hands[1]!.push(tid(1, 2))
  hands[2]!.push(tid(2, 3))
  hands[3]!.push(tid(1, 3))
  let state = roundFromDeck(players, makeDeck(4, hands), 'p1')
  eq(state.boneyard.length, 0)
  for (let index = 0; index < 24; index += 1) {
    const [a, b] = order[index]!
    eq(state.currentPlayerId, players[index % 4], `tile ${index}: the turn follows the rotation`)
    const command = index === 0 ? placeCmd(state, tid(a, b)) : placeCmd(state, tid(a, b), 'right')
    const result = acceptChecked(state, command, `tile ${index}`)
    state = result.state
    eq(state.chain.ends!.right, b, `tile ${index}: the right end follows the trail`)
    eq(state.chain.tiles.length, index + 1)
  }
  eq([state.currentPlayerId, state.hands.p1!.length, state.chain.tiles.length], ['p1', 1, 24])
  const [lastA, lastB] = order[24]!
  const lastTile = tid(lastA, lastB)
  eq(getDominoTurnOptions(state), { kind: 'place', moves: [{ tile: lastTile, end: 'left' }, { tile: lastTile, end: 'right' }] }, 'the last tile fits both ends')
  expectRejected(state, placeCmd(state, lastTile), 'end-required', 'the winning move also needs an explicit end')
  eq(state.status, 'playing')
  for (const end of ['right', 'left'] as const) {
    const finished = acceptChecked(state, placeCmd(state, lastTile, end), `the last tile ${end}`)
    eq(finished.events.map((event) => event.type), ['tile-placed', 'round-ended'], 'the round ends at once: no next turn')
    eq(finished.state.end, { reason: 'domino', winnerId: 'p1' })
    eq([finished.state.status, finished.state.currentPlayerId, finished.state.chain.tiles.length, finished.state.hands.p1!.length], ['finished', null, 25, 0])
    for (const viewer of [...players, null]) eq(createDominoRoundView(finished.state, viewer).chain.tiles.length, 25)
  }
})

check('[7] двойна на свободен край не разклонява; два равни края; плочка, която пасва и на двата', () => {
  // ann: 3:3 (корен); bob: 3:5 вляво; ann: 5:5 вляво (двойна на свободния край); bob: 5:2 вляво; ann: 3:6 вдясно.
  const deck = makeDeck(2, [[tid(3, 3), tid(5, 5), tid(3, 6)], [tid(3, 5), tid(5, 2)]])
  let state = roundFromDeck(['ann', 'bob'], deck, 'ann')
  state = acceptChecked(state, placeCmd(state, tid(3, 3)), 'root double').state
  eq(state.chain.ends, { left: 3, right: 3 }, 'a double has equal ends and does not branch')
  expectRejected(state, { ...placeCmd(state, tid(5, 5)), playerId: 'ann' }, 'not-your-turn', 'the player who just moved is not on turn')
  state = acceptChecked(state, placeCmd(state, tid(3, 5), 'left'), '3:5 left').state
  eq(state.chain.ends, { left: 5, right: 3 })
  state = acceptChecked(state, placeCmd(state, tid(5, 5)), 'a double on the free end 5 (single option)').state
  eq(state.chain.ends, { left: 5, right: 3 }, 'the end stays 5: the double does not branch')
  eq(Object.keys(state.chain.ends!).sort(), ['left', 'right'], 'there are never more than two free ends')
  state = acceptChecked(state, placeCmd(state, tid(5, 2)), '5:2 on the double').state
  eq(state.chain.ends, { left: 2, right: 3 })
  eq(state.chain.tiles.length, 4, 'four tiles in one line')
  state = acceptChecked(state, placeCmd(state, tid(3, 6), 'right'), '3:6 right').state
  eq(state.chain.ends, { left: 2, right: 6 })
})

check('[7] цикъл от пасове при 4 играчи: тримата пасуват, редът се връща на същия играч, броячът се нулира след валиден ход', () => {
  const players = ['p1', 'p2', 'p3', 'p4']
  let state = roundFromDeck(players, makeDeck(4, [ZERO_TILES]), 'p1')
  eq(state.boneyard.length, 0)
  const first = acceptChecked(state, placeCmd(state, tid(0, 0)), 'the double 0:0')
  eq(first.events.map((event) => `${event.type}${'playerId' in event ? ':' + event.playerId : ''}`), ['tile-placed:p1', 'turn-passed:p2', 'turn-passed:p3', 'turn-passed:p4', 'turn-started:p1'])
  eq(first.events.filter((event) => event.type === 'turn-passed').map((event) => (event.type === 'turn-passed' ? [event.turnSeq, event.consecutivePasses] : null)), [[2, 1], [3, 2], [4, 3]])
  state = first.state
  eq([state.currentPlayerId, state.turnSeq, state.step, state.consecutivePasses, state.lastAccepted], ['p1', 5, 0, 3, { playerId: 'p1', turnSeq: 1, step: 0, action: 'place' }], 'the same player again: turnSeq counted every skipped turn')
  const second = acceptChecked(state, placeCmd(state, tid(0, 1), 'right'), 'a valid move resets the counter')
  eq(second.state.consecutivePasses, 0)
  eq(second.events.map((event) => event.type), ['tile-placed', 'turn-started'])
  eq(second.state.currentPlayerId, 'p2')
})

check('[7] блокиране веднага след теглене (2 и 3 играчи) и след поставяне (4 играчи): един и същ цикъл от десет плочки затваря всички нули', () => {
  for (const count of [2, 3, 4]) {
    const circuit = playCircuit(count)
    let { state, result } = circuit
    eq(state.chain.ends, { left: 0, right: 0 }, 'all seven 0-tiles are on the chain')
    if (count === 4) {
      // Без купчина: четирима подред пасуват (включително поставилият) → блокиран в същия преход.
      eq(result.events.map((event) => event.type), ['tile-placed', 'turn-passed', 'turn-passed', 'turn-passed', 'turn-passed', 'round-ended'])
      eq(state.turnSeq - state.lastAccepted!.turnSeq, count, 'blocked after a placement: one turn per player')
    } else {
      eq(state.status, 'playing', `n=${count}: the next player must draw first`)
      const stuck = state.currentPlayerId!
      eq(getDominoTurnOptions(state).kind, 'draw')
      const total = state.boneyard.length
      eq(total, count === 2 ? 14 : 7)
      for (let drawn = 1; drawn <= total; drawn += 1) {
        result = acceptChecked(state, drawCmd(state, state.boneyard[0]!.slotId), `n=${count} draw ${drawn}`)
        state = result.state
        if (drawn < total) eq([state.status, state.currentPlayerId], ['playing', stuck])
      }
      eq(result.events.map((event) => event.type), ['tile-drawn', ...Array<string>(count).fill('turn-passed'), 'round-ended'], `n=${count}: the block comes in the same transition as the last draw`)
      eq(state.lastAccepted!.action, 'draw')
      eq(state.turnSeq - state.lastAccepted!.turnSeq, count - 1, 'the passes of the others are counted in turnSeq')
    }
    eq([state.status, state.end, state.consecutivePasses, state.currentPlayerId, state.boneyard.length], ['finished', { reason: 'blocked' }, count, null, 0])
    for (const id of circuit.players) ok(state.hands[id]!.length > 0, 'the hands stay (no scoring in this stage)')
    eq(findDominoRoundViolations(state), [])
    expectRejected(state, { type: 'place', playerId: circuit.players[0], roundNo: 1, turnSeq: state.turnSeq, step: state.step, tile: ALL_TILES[0] }, null, 'a finished round accepts nothing')
  }
})

// ── [8] Повредено състояние: може ли да мине валидацията ────────────────────

type Path = Array<string | number>
function leaves(value: unknown, path: Path = [], out: Path[] = []): Path[] {
  if (value !== null && typeof value === 'object') for (const key of Object.keys(value)) leaves((value as Obj)[key], [...path, Array.isArray(value) ? Number(key) : key], out)
  else out.push(path)
  return out
}
function setAt(root: unknown, path: Path, value: unknown): void {
  let current = root as Record<string | number, unknown>
  for (const key of path.slice(0, -1)) current = current[key] as Record<string | number, unknown>
  current[path[path.length - 1]!] = value
}
function getAt(root: unknown, path: Path): unknown {
  let current = root as Record<string | number, unknown>
  for (const key of path) current = current[key] as Record<string | number, unknown>
  return current
}

check('[8] матрица: всяка единична промяна на листо на валидно състояние се хваща, освен по-долу изброените неизбежни класове', () => {
  // Неизбежни (не могат да се изведат от самото състояние): непрозрачен идентификатор на позиция (всеки уникален), чий е бил
  // първият ход (starterId), номерът на рунда, стъпката на последната команда (само горна граница) и кой е последният
  // играч при блокиране (пасовете на всички са равни).
  const unavoidable = (pattern: string, state: DominoRoundState): boolean => {
    if (pattern.startsWith('boneyard.*.slotId')) return true
    if (pattern.startsWith('starterId')) return true
    if (pattern.startsWith('roundNo')) return true
    if (pattern.startsWith('lastAccepted.step')) return true
    if (pattern.startsWith('lastAccepted.playerId')) return state.end?.reason === 'blocked'
    return false
  }
  let tried = 0
  let survivors = 0
  const patterns = new Map<string, number>()
  for (let seed = 1; seed <= 120; seed += 1) {
    const players = ['a', 'b', 'c', 'd'].slice(0, 2 + (seed % 3))
    const states = playGame(seed + 500, players)
    const state = states[Math.min(states.length - 1, 1 + ((seed * 7) % states.length))]!
    for (const path of leaves(state)) {
      const original = getAt(state, path)
      const candidates: unknown[] = []
      if (typeof original === 'number') candidates.push(original + 1, original - 1, 0, 27)
      if (typeof original === 'string') candidates.push(...players.filter((id) => id !== original), 'ffffffffffffffff', 'play', 'draw')
      if (typeof original === 'boolean') candidates.push(!original)
      if (original === null) candidates.push('a', 0, 1, { reason: 'blocked' })
      for (const candidate of candidates) {
        if (candidate === original) continue
        const mutated = json(state)
        setAt(mutated, path, candidate)
        tried += 1
        if (findDominoRoundViolations(mutated).length > 0) continue
        survivors += 1
        const pattern = path.map((key) => (typeof key === 'number' ? '*' : key)).join('.')
        patterns.set(pattern, (patterns.get(pattern) ?? 0) + 1)
        ok(unavoidable(pattern, state), `a corruption passes validation: ${pattern} := ${JSON.stringify(candidate)} (seed ${seed})`)
      }
    }
  }
  ok(tried > 20_000, `mutations: ${tried}`)
  console.log(`        мутации: ${tried}, преминали валидацията: ${survivors} (само неизбежните класове: ${[...patterns.keys()].join(', ')})`)
})

check('[8] целеви повреди на историята (последна команда ↔ ход, стъпка, пасове) се хващат с точния код', () => {
  const players = ['p1', 'p2', 'p3', 'p4']
  const afterPass = acceptChecked(
    roundFromDeck(players, makeDeck(4, [ZERO_TILES]), 'p1'),
    { type: 'place', playerId: 'p1', roundNo: 1, turnSeq: 1, step: 0, tile: tid(0, 0) },
    'start',
  ).state
  eq(afterPass.consecutivePasses, 3)
  const drawState = findState((state) => state.step > 0 && state.status === 'playing')
  const blockedState = circuitFinal(4)
  const blockedAfterDraw = circuitFinal(2)
  eq([blockedState.lastAccepted!.action, blockedAfterDraw.lastAccepted!.action], ['place', 'draw'])
  const dominoState = FINISHED_ROUNDS.find((state) => state.end!.reason === 'domino')!
  const midPlace = findState((state) => state.step === 0 && state.consecutivePasses === 0 && state.lastAccepted!.action === 'place')
  const other = (state: DominoRoundState): string => state.playerOrder.find((id) => id !== state.currentPlayerId && id !== state.lastAccepted!.playerId) ?? state.playerOrder.find((id) => id !== state.currentPlayerId)!
  const cases: Array<[string, DominoRoundState, (state: DominoRoundState) => void, string]> = [
    ['the turn is not where the last command leads', midPlace, (state) => { state.currentPlayerId = other(midPlace) }, 'round-turn'],
    ['a new turn with a non-zero step', midPlace, (state) => { state.step = 1 }, 'round-memory'],
    ['passes without any pass in the history', midPlace, (state) => { state.consecutivePasses = 1 }, 'round-memory'],
    ['a step that does not follow the last draw', drawState, (state) => { state.step += 1 }, 'round-memory'],
    ['a step that skips back', drawState, (state) => { state.step = 0 }, 'round-memory'],
    ['a draw remembered as a placement', drawState, (state) => { state.lastAccepted!.action = 'place' }, 'round-memory'],
    ['the last command by another player (same turn)', drawState, (state) => { state.lastAccepted!.playerId = other(drawState) }, 'round-turn'],
    ['the turn counter moved without handing the turn over', drawState, (state) => { state.turnSeq += 1 }, 'round-memory'],
    ['passes with a non-empty boneyard', afterPass, (state) => { const tile = state.hands.p1!.pop()!; state.boneyard.push({ slotId: '0123456789abcdef', tile }) }, 'round-turn'],
    ['a player who passed has a legal move', afterPass, (state) => { const swap = state.hands.p2![0]!; state.hands.p2![0] = state.hands.p1![state.hands.p1!.length - 1]!; state.hands.p1![state.hands.p1!.length - 1] = swap }, 'round-turn'],
    ['pass count one lower than the skipped turns', afterPass, (state) => { state.consecutivePasses = 2 }, 'round-memory'],
    ['a won round whose last command is not the winner\'s placement', dominoState, (state) => { state.lastAccepted!.playerId = state.playerOrder.find((id) => id !== state.lastAccepted!.playerId)! }, 'round-memory'],
    ['a won round whose last command is a draw', dominoState, (state) => { state.lastAccepted!.action = 'draw' }, 'round-memory'],
    ['a won round that moved on after the last placement', dominoState, (state) => { state.turnSeq += 1 }, 'round-memory'],
    ['a blocked round with a missing pass', blockedState, (state) => { state.turnSeq -= 1 }, 'round-memory'],
    ['a blocked round (after a draw) with an extra pass', blockedAfterDraw, (state) => { state.turnSeq += 1 }, 'round-memory'],
    ['a blocked round that is not on step 0', blockedState, (state) => { state.step = 1 }, 'round-memory'],
    ['turnSeq above the limit', midPlace, (state) => { state.turnSeq = DOMINO_MAX_TURN_SEQ + 1 }, 'round-structure'],
    ['turnSeq beyond safe integers', midPlace, (state) => { state.turnSeq = Number.MAX_SAFE_INTEGER + 2 }, 'round-structure'],
    ['a mandatory tile left over after the round ended', dominoState, (state) => { state.mandatoryTile = state.chain.tiles[0]!.tile }, 'round-turn'],
    ['a step beyond the drawn tiles', afterPass, (state) => { state.lastAccepted!.step = 1 }, 'round-memory'],
  ]
  for (const [name, base, mutate, code] of cases) {
    const mutated = json(base)
    mutate(mutated)
    const violations = findDominoRoundViolations(mutated)
    ok(violations.some((violation) => violation.code === code), `${name}: expected a ${code} violation, got ${JSON.stringify(violations.map((violation) => violation.code))}`)
    assertions += 1
    assert.throws(() => assertDominoRoundState(mutated), (error: unknown) => error instanceof DominoEngineError && error.code === 'invariant-violation', name)
    eq(findDominoRoundViolations(base), [], 'the base state is valid')
  }
})

check('[8] известни ограничения (документирани): неизводимите полета се приемат; състояние без записа за последна команда е позволено', () => {
  const state = findState((candidate) => candidate.playerOrder.length === 3 && candidate.boneyard.length >= 2)
  // Размяна на две скрити плочки на места (купчина ↔ ръка на друг) запазва валидността: скритото не може да се провери.
  const swapped = json(state)
  const holder = swapped.playerOrder.find((id) => id !== swapped.currentPlayerId)!
  const hidden = swapped.hands[holder]![0]!
  swapped.hands[holder]![0] = swapped.boneyard[0]!.tile
  swapped.boneyard[0]!.tile = hidden
  eq(findDominoRoundViolations(swapped), [], 'a swap inside the hidden zones is not detectable (and is not a corruption of public data)')
  const renamed = json(state)
  renamed.boneyard[0]!.slotId = 'ffffffffffffffff'
  eq(findDominoRoundViolations(renamed), [], 'an opaque position id can be any unique id')
  const otherStarter = json(state)
  otherStarter.starterId = otherStarter.playerOrder.find((id) => id !== otherStarter.starterId)!
  eq(findDominoRoundViolations(otherStarter), [], 'who started is history: it cannot be derived from the state')
  // Литерално състояние без запис за последната команда (както в тестовете на 1Б) е позволено: губи се само разликата „повторена“/„закъсняла“.
  const noMemory = json(state)
  noMemory.lastAccepted = null
  eq(findDominoRoundViolations(noMemory), [], 'a state without lastAccepted is allowed')
  const result = applyDominoRoundCommand(noMemory, commandFor(noMemory)!)
  eq(result.status, 'accepted', 'and it still works')
})

// ── [9] Безопасност на имена на играчи ──────────────────────────────────────

check('[9] имена като „__proto__“, „constructor“, „toString“ в цели рундове: състояние, изглед, събития, JSON, команди, без замърсяване', () => {
  const prototypeKeys = Object.getOwnPropertyNames(Object.prototype).sort()
  const nameSets: string[][] = [['__proto__', 'constructor'], ['toString', 'valueOf', '__proto__'], ['hasOwnProperty', '__proto__', 'constructor', 'toString']]
  let steps = 0
  for (const names of nameSets) {
    for (let seed = 1; seed <= 25; seed += 1) {
      const rng = makeRng(seed * 31)
      let state = startDominoRound({ roundNo: 1, playerIds: names, starter: seed % 2 === 0 ? { kind: 'opening' } : { kind: 'player', playerId: names[seed % names.length]! }, random: seeded(seed) })
      for (let guard = 0; guard < 300 && state.status === 'playing'; guard += 1) {
        eq(Object.keys(state.hands).sort(), [...names].sort(), 'the hands are own properties of the named players')
        eq(Object.getPrototypeOf(state.hands), Object.prototype, 'the prototype of the hands is untouched')
        const command = commandFor(state, rng)!
        const live = accept(state, command, `ids ${names.join()}`)
        const restored = json(state)
        eq(findDominoRoundViolations(restored), [], 'a JSON round trip keeps own "__proto__" properties')
        eq(canon(applyDominoRoundCommand(restored, json(command))), canon(live), 'the same behaviour after a JSON round trip')
        for (const viewer of [...names, null, 'stranger', 'prototype', '__defineGetter__']) {
          const view = createDominoRoundView(state, viewer)
          eq(view.own === null, !names.includes(viewer as string), 'only a participant has an own part')
          eq(JSON.parse(JSON.stringify(view)), view, 'the view is plain JSON')
          projectDominoRoundEvents(live.events, viewer)
        }
        for (const stranger of ['prototype', '__defineGetter__', 'isPrototypeOf', 'x']) expectRejected(state, { ...command, playerId: stranger }, 'unknown-player', 'a stranger with a special name')
        state = live.state
        steps += 1
      }
      eq(state.status, 'finished')
    }
  }
  eq(Object.getOwnPropertyNames(Object.prototype).sort(), prototypeKeys, 'Object.prototype is untouched')
  eq(({} as Obj).tile, undefined, 'no polluted property')
  eq(({} as Obj).playerId, undefined, 'no polluted property')
  eq(({} as Obj).hands, undefined, 'no polluted property')
  ok(steps > 1500, `steps ${steps}`)
})

// ── [10] Граница на turnSeq ─────────────────────────────────────────────────

check('[10] първият turnSeq: само в границата; цели рундове на горната граница не дават изключение', () => {
  const top = DOMINO_MAX_TURN_SEQ - DOMINO_ROUND_TURN_HEADROOM
  const deal = dealDominoFromDeck(['a', 'b'], ALL_TILES, seeded(1))
  for (const bad of [0, -1, 1.5, Number.NaN, Infinity, -0, 2 ** 53, Number.MAX_SAFE_INTEGER, top + 1, DOMINO_MAX_TURN_SEQ, '1', null, {}, 1n]) {
    assertions += 1
    assert.throws(() => createDominoRound({ roundNo: 1, deal, starterId: 'a', mandatoryTile: null, firstTurnSeq: bad as number }), (error: unknown) => error instanceof DominoEngineError && error.code === 'invalid-input', `firstTurnSeq ${String(bad)}`)
  }
  let maxHandovers = 0
  for (let seed = 1; seed <= 90; seed += 1) {
    const players = ['a', 'b', 'c', 'd'].slice(0, 2 + (seed % 3))
    let state = startDominoRound({ roundNo: 1, playerIds: players, starter: { kind: 'opening' }, random: seeded(seed), firstTurnSeq: top })
    const rng = makeRng(seed)
    for (let guard = 0; guard < 400 && state.status === 'playing'; guard += 1) state = accept(state, commandFor(state, rng)!, `top ${seed}`).state
    eq(state.status, 'finished')
    ok(state.turnSeq <= DOMINO_MAX_TURN_SEQ, 'the counter stays inside the limit')
    maxHandovers = Math.max(maxHandovers, state.turnSeq - top)
  }
  ok(maxHandovers < DOMINO_ROUND_TURN_HEADROOM / 4, `the headroom is generous: the longest round used ${maxHandovers} handovers of ${DOMINO_ROUND_TURN_HEADROOM}`)
  console.log(`        най-много предавания на хода в един рунд: ${maxHandovers} (запас ${DOMINO_ROUND_TURN_HEADROOM})`)
})

check('[10] повредено turnSeq (над границата, непрецизно, дробно) се хваща; команда върху такова състояние хвърля, не се отказва', () => {
  for (const bad of [DOMINO_MAX_TURN_SEQ + 1, 2 ** 53, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 2, 0, -1, 1.5, Number.NaN, Infinity]) {
    const state = json(PLACE_BASE)
    state.turnSeq = bad
    ok(findDominoRoundViolations(state).length > 0, `turnSeq ${String(bad)}`)
    assertions += 1
    assert.throws(() => applyDominoRoundCommand(state, PLACE_CMD), (error: unknown) => error instanceof DominoEngineError && error.code === 'invariant-violation')
  }
})

// ── [11] Документация ───────────────────────────────────────────────────────

check('[11] документацията съдържа изискванията от 1В', () => {
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    'трябва да продължава монотонно през целия мач, включително между рундовете',
    'единен обемен 3D',
    'две примерни изображения',
    'визуален прототип',
    'не бива да влошават производителността',
    'Етап 1В',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino engine Stage 1C: ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exit(1)

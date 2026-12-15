// Домино — СЪСТОЯНИЕ НА ЕДИН РУНД (чиста логика; Етап 1Б).
//
// Тук е само един рунд: ръце, купчина, верига, чий е редът, броячи за идентичност на командите и
// резултатът „последна плочка“ / „блокиран“. НЯМА точкуване, поредица от рундове, край на мача, таймери,
// ботове, напускане, запазване, пари. Те са предмет на следващите етапи; състоянието на рунда е
// предвидено да бъде вложено в бъдещото състояние на мача.
//
// Състоянието е само обикновени обекти и масиви (JSON без загуба) и е ограничено по конструкция: общо
// 28 плочки, до 4 играчи и ЕДИН запис за последната приета команда — историята на командите не расте.
//
// Идентичност на командите (виж docs/domino-architecture.md):
//   roundNo — номерът на рунда; turnSeq — монотонен номер на хода (расте при всяка смяна на реда,
//   включително автоматично пропуснатите ходове); step — броят приети действия в текущия ход
//   (всяко теглене го увеличава). Команда се приема само ако тройката е РАВНА на текущата.
//
// Всички функции са чисти: входът не се променя, резултатът не споделя обекти с него.

import { createEmptyDominoChain, type DominoChain } from './dominoChain.js'
import {
  DOMINO_HAND_SIZE,
  DOMINO_MAX_DEAL_PLAYERS,
  DOMINO_MAX_PLAYER_ID_LENGTH,
  DOMINO_MIN_DEAL_PLAYERS,
  assertValidDominoPlayerIds,
  dealDomino,
  dominoBoneyardSizeFor,
  type DominoBoneyardSlot,
  type DominoDeal,
} from './dominoDeal.js'
import { findDominoInvariantViolations } from './dominoInvariants.js'
import { listDominoRootTiles, listLegalDominoMoves, type DominoMove } from './dominoLegalMoves.js'
import { determineDominoOpening } from './dominoOpening.js'
import type { DominoRandomSource } from './dominoRandom.js'
import { DominoEngineError, assertDominoTileIdList, isDominoTileId, type DominoViolationCode } from './dominoTiles.js'

export type DominoRoundStatus = 'playing' | 'finished'

/** Как е приключил рундът. При блокиране ръцете остават в състоянието — победителят се определя в Етап 2. */
export type DominoRoundEnd = { reason: 'domino'; winnerId: string } | { reason: 'blocked' }

/** Последната приета команда — единственият „спомен“ за идентичност (за отговор „duplicate“ вместо „stale“). */
export type DominoLastAccepted = { playerId: string; turnSeq: number; step: number; action: 'place' | 'draw' }

export type DominoRoundState = {
  roundNo: number
  /** Играчите по часовниковата стрелка. */
  playerOrder: string[]
  /** Кой е започнал рунда (нужно за по-късните етапи: повторение при равенство, резюме на рунда). */
  starterId: string
  /** Ръцете по играч, плочките в реда на получаване (изтеглените — в края). */
  hands: Record<string, number[]>
  /** Купчината със стабилните непрозрачни позиции; запазва реда и идентификаторите си при теглене. */
  boneyard: DominoBoneyardSlot[]
  chain: DominoChain
  /** Задължителната начална плочка (само първият рунд на мача); null след поставяне на първата плочка. */
  mandatoryTile: number | null
  status: DominoRoundStatus
  /** Играчът на ход; null след края на рунда. */
  currentPlayerId: string | null
  turnSeq: number
  step: number
  /** Последователни автоматични пасове без промяна на веригата. */
  consecutivePasses: number
  lastAccepted: DominoLastAccepted | null
  end: DominoRoundEnd | null
}

export type DominoRoundViolationCode =
  | DominoViolationCode
  | 'round-structure'
  | 'round-players'
  | 'round-turn'
  | 'round-end'
  | 'round-memory'

export type DominoRoundViolation = { code: DominoRoundViolationCode; message: string }

/** Кой започва рунда: първият рунд на мача (най-голяма двойна, задължителна плочка) или посочен играч с произволна плочка. */
export type DominoRoundStarter = { kind: 'opening' } | { kind: 'player'; playerId: string }

export type DominoRoundInit = {
  roundNo: number
  deal: DominoDeal
  starterId: string
  mandatoryTile: number | null
  /** Първият turnSeq на рунда (по подразбиране 1); мачът може да продължи броенето между рундовете. */
  firstTurnSeq?: number
}

export type DominoRoundStartInput = {
  roundNo: number
  playerIds: readonly string[]
  starter: DominoRoundStarter
  /** По подразбиране — криптографски източник. */
  random?: DominoRandomSource
  firstTurnSeq?: number
}

/** Какво може да прави играчът на ход (без да е определено кой е той — това се вижда от състоянието). */
export type DominoTurnOptions =
  | { kind: 'finished' }
  | { kind: 'root'; tiles: number[] }
  | { kind: 'place'; moves: DominoMove[] }
  | { kind: 'draw'; slotIds: string[] }

const ROUND_KEYS = [
  'roundNo', 'playerOrder', 'starterId', 'hands', 'boneyard', 'chain', 'mandatoryTile', 'status',
  'currentPlayerId', 'turnSeq', 'step', 'consecutivePasses', 'lastAccepted', 'end',
] as const

const LAST_ACCEPTED_KEYS = ['playerId', 'turnSeq', 'step', 'action'] as const
const MAX_STEP = dominoBoneyardSizeFor(2)

/** Най-големият turnSeq на валидно състояние. Далеч под Number.MAX_SAFE_INTEGER: валидна команда никога не може да изкара броя извън безопасните цели. */
export const DOMINO_MAX_TURN_SEQ = 2 ** 52
/** Запас за ходовете на един рунд (най-много 28 поставяния × до 4 играчи + пасове — далеч под 1024). */
export const DOMINO_ROUND_TURN_HEADROOM = 1024

/** Рунд от готово раздаване (валидира всичко). Започва играчът `starterId`; на празна верига. */
export function createDominoRound(init: DominoRoundInit): DominoRoundState {
  if (!isRecord(init)) throw new DominoEngineError('invalid-input', 'init: expected an object')
  const { roundNo, deal, starterId, mandatoryTile } = init
  const firstTurnSeq = init.firstTurnSeq === undefined ? 1 : init.firstTurnSeq
  if (!isPositiveSafeInt(roundNo)) throw new DominoEngineError('invalid-input', 'roundNo: expected a positive integer')
  if (!isIntBetween(firstTurnSeq, 1, DOMINO_MAX_TURN_SEQ - DOMINO_ROUND_TURN_HEADROOM)) {
    throw new DominoEngineError('invalid-input', `firstTurnSeq: expected an integer in [1, ${DOMINO_MAX_TURN_SEQ - DOMINO_ROUND_TURN_HEADROOM}]`)
  }
  if (!isRecord(deal)) throw new DominoEngineError('invalid-input', 'deal: expected an object')
  assertValidDominoPlayerIds(deal.playerOrder)
  const playerOrder = [...deal.playerOrder]
  if (typeof starterId !== 'string' || !playerOrder.includes(starterId)) throw new DominoEngineError('invalid-input', 'starterId: must be one of the players')
  if (mandatoryTile !== null && !isDominoTileId(mandatoryTile)) throw new DominoEngineError('invalid-input', 'mandatoryTile: expected a tile id or null')
  if (!isRecord(deal.hands)) throw new DominoEngineError('invalid-input', 'deal.hands: expected an object')
  const handKeys = Object.keys(deal.hands)
  if (handKeys.length !== playerOrder.length || handKeys.some((key) => !playerOrder.includes(key))) {
    throw new DominoEngineError('invalid-input', 'deal.hands: the players must match playerOrder exactly')
  }
  const hands = Object.fromEntries(playerOrder.map((playerId) => {
    const hand: unknown = deal.hands[playerId]
    assertDominoTileIdList(hand, `deal.hands[${playerId}]`)
    if (hand.length !== DOMINO_HAND_SIZE) throw new DominoEngineError('invalid-input', `deal.hands[${playerId}]: expected ${DOMINO_HAND_SIZE} tiles`)
    return [playerId, [...hand]]
  }))
  if (!Array.isArray(deal.boneyard) || deal.boneyard.length !== dominoBoneyardSizeFor(playerOrder.length)) {
    throw new DominoEngineError('invalid-input', `deal.boneyard: expected ${dominoBoneyardSizeFor(playerOrder.length)} slots`)
  }
  const boneyard = deal.boneyard.map((slot) => (isRecord(slot) ? { slotId: slot.slotId as string, tile: slot.tile as number } : (slot as DominoBoneyardSlot)))
  if (mandatoryTile !== null && !(hands[starterId] as number[]).includes(mandatoryTile)) {
    throw new DominoEngineError('invalid-input', 'mandatoryTile: must be in the starter\'s hand')
  }
  const state: DominoRoundState = {
    roundNo,
    playerOrder,
    starterId,
    hands,
    boneyard,
    chain: createEmptyDominoChain(),
    mandatoryTile,
    status: 'playing',
    currentPlayerId: starterId,
    turnSeq: firstTurnSeq,
    step: 0,
    consecutivePasses: 0,
    lastAccepted: null,
    end: null,
  }
  const violations = findDominoRoundViolations(state)
  if (violations.length > 0) throw new DominoEngineError('invalid-input', violations.map((v) => `${v.code}: ${v.message}`).join('; '))
  return state
}

/**
 * Раздава и започва рунд. `starter.kind === 'opening'` е първият рунд на мача: започва играчът с най-голямата
 * двойна (иначе най-голям сбор…) и началната плочка е задължителна. `starter.kind === 'player'` — посоченият
 * играч започва с произволна своя плочка.
 */
export function startDominoRound(input: DominoRoundStartInput): DominoRoundState {
  if (!isRecord(input)) throw new DominoEngineError('invalid-input', 'input: expected an object')
  const deal = dealDomino(input.playerIds, input.random)
  const starter: unknown = input.starter
  if (isRecord(starter) && starter.kind === 'opening') {
    const opening = determineDominoOpening(deal.hands)
    return createDominoRound({ roundNo: input.roundNo, deal, starterId: opening.playerId, mandatoryTile: opening.tile, firstTurnSeq: input.firstTurnSeq })
  }
  if (isRecord(starter) && starter.kind === 'player' && typeof starter.playerId === 'string') {
    return createDominoRound({ roundNo: input.roundNo, deal, starterId: starter.playerId, mandatoryTile: null, firstTurnSeq: input.firstTurnSeq })
  }
  throw new DominoEngineError('invalid-input', 'starter: expected { kind: "opening" } or { kind: "player", playerId }')
}

/** Дълбоко копие (състоянието е само обикновени данни). Предполага валидно състояние. */
export function cloneDominoRoundState(state: DominoRoundState): DominoRoundState {
  return {
    roundNo: state.roundNo,
    playerOrder: [...state.playerOrder],
    starterId: state.starterId,
    // fromEntries: безопасно и за име на играч като „__proto__“.
    hands: Object.fromEntries(state.playerOrder.map((playerId) => [playerId, [...state.hands[playerId]!]])),
    boneyard: state.boneyard.map((slot) => ({ slotId: slot.slotId, tile: slot.tile })),
    chain: { tiles: state.chain.tiles.map((entry) => ({ tile: entry.tile, side: entry.side, flipped: entry.flipped })), ends: state.chain.ends === null ? null : { left: state.chain.ends.left, right: state.chain.ends.right } },
    mandatoryTile: state.mandatoryTile,
    status: state.status,
    currentPlayerId: state.currentPlayerId,
    turnSeq: state.turnSeq,
    step: state.step,
    consecutivePasses: state.consecutivePasses,
    lastAccepted: state.lastAccepted === null ? null : { playerId: state.lastAccepted.playerId, turnSeq: state.lastAccepted.turnSeq, step: state.lastAccepted.step, action: state.lastAccepted.action },
    end: state.end === null ? null : state.end.reason === 'domino' ? { reason: 'domino', winnerId: state.end.winnerId } : { reason: 'blocked' },
  }
}

/** Какво може да прави играчът на ход в ВАЛИДНО състояние (за вътрешна употреба; не проверява състоянието). */
export function computeDominoTurnOptions(state: DominoRoundState): DominoTurnOptions {
  if (state.status === 'finished' || state.currentPlayerId === null) return { kind: 'finished' }
  const hand = state.hands[state.currentPlayerId]!
  if (state.chain.ends === null) return { kind: 'root', tiles: listDominoRootTiles(hand, state.mandatoryTile) }
  const moves = listLegalDominoMoves(hand, state.chain)
  if (moves.length > 0) return { kind: 'place', moves }
  return { kind: 'draw', slotIds: state.boneyard.map((slot) => slot.slotId) }
}

/** Като `computeDominoTurnOptions`, но първо проверява състоянието (повредено → 'invariant-violation'). */
export function getDominoTurnOptions(state: DominoRoundState): DominoTurnOptions {
  assertDominoRoundState(state)
  return computeDominoTurnOptions(state)
}

/**
 * Нарушенията на състоянието на рунда (празен списък — валидно). Приема всякакъв вход: повредени или
 * непълни данни дават нарушения, не изключения. Съобщенията съдържат плочки — само за сървърни логове.
 */
export function findDominoRoundViolations(input: unknown): DominoRoundViolation[] {
  const violations: DominoRoundViolation[] = []
  const add = (code: DominoRoundViolationCode, message: string): void => { violations.push({ code, message }) }
  if (!isRecord(input)) return [{ code: 'round-structure', message: 'round: expected an object' }]
  const keys = Object.keys(input)
  for (const key of ROUND_KEYS) if (!hasOwn(input, key)) add('round-structure', `round: missing "${key}"`)
  for (const key of keys) if (!(ROUND_KEYS as readonly string[]).includes(key)) add('round-structure', `round: unexpected "${key}"`)
  if (violations.length > 0) return violations

  const { roundNo, playerOrder, starterId, hands, boneyard, chain, mandatoryTile, status, currentPlayerId, turnSeq, step, consecutivePasses, lastAccepted, end } = input

  if (!isPositiveSafeInt(roundNo)) add('round-structure', 'roundNo: expected a positive integer')
  if (!isIntBetween(turnSeq, 1, DOMINO_MAX_TURN_SEQ)) add('round-structure', `turnSeq: expected an integer in [1, ${DOMINO_MAX_TURN_SEQ}]`)
  if (!isIntBetween(step, 0, MAX_STEP)) add('round-structure', `step: expected an integer in [0, ${MAX_STEP}]`)
  if (!isIntBetween(consecutivePasses, 0, DOMINO_MAX_DEAL_PLAYERS)) add('round-structure', `consecutivePasses: expected an integer in [0, ${DOMINO_MAX_DEAL_PLAYERS}]`)
  if (status !== 'playing' && status !== 'finished') add('round-structure', 'status: expected "playing" or "finished"')
  if (mandatoryTile !== null && !isDominoTileId(mandatoryTile)) add('round-structure', 'mandatoryTile: expected a tile id or null')

  let order: string[] | null = null
  if (!Array.isArray(playerOrder) || playerOrder.length < DOMINO_MIN_DEAL_PLAYERS || playerOrder.length > DOMINO_MAX_DEAL_PLAYERS) {
    add('round-players', `playerOrder: expected ${DOMINO_MIN_DEAL_PLAYERS}..${DOMINO_MAX_DEAL_PLAYERS} players`)
  } else if (new Set(playerOrder).size !== playerOrder.length || playerOrder.some((id) => typeof id !== 'string' || id.trim() === '' || id.length > DOMINO_MAX_PLAYER_ID_LENGTH)) {
    add('round-players', 'playerOrder: expected unique non-empty player ids')
  } else order = playerOrder as string[]

  if (order !== null && isRecord(hands)) {
    const handKeys = Object.keys(hands)
    if (handKeys.length !== order.length || handKeys.some((key) => !order!.includes(key))) add('round-players', 'hands: the players must match playerOrder exactly')
  }
  for (const violation of findDominoInvariantViolations({ hands, boneyard, chain })) violations.push(violation)
  if (violations.length > 0 || order === null) return violations

  // От тук нататък структурата е четима и плочките са разположени точно по веднъж.
  const typed = input as unknown as DominoRoundState
  const n = order.length
  const handsOf = (playerId: string): number[] => typed.hands[playerId]!
  const movesOf = (playerId: string): DominoMove[] => listLegalDominoMoves(handsOf(playerId), typed.chain)
  const chainEmpty = typed.chain.ends === null
  if (!order.includes(starterId as string)) add('round-players', 'starterId: must be one of the players')
  if (!chainEmpty && typed.mandatoryTile !== null) add('round-turn', 'the mandatory tile must be cleared once the first tile is placed')

  if (typed.status === 'playing') {
    if (typeof currentPlayerId !== 'string' || !order.includes(currentPlayerId)) {
      add('round-turn', 'currentPlayerId: must be one of the players while the round is playing')
    }
    if (end !== null) add('round-end', 'end: must be null while the round is playing')
    for (const playerId of order) if (handsOf(playerId).length === 0) add('round-end', 'a player with an empty hand means the round should have ended')
    if (typed.consecutivePasses >= n) add('round-end', 'all players have passed: the round should have ended as blocked')
    if (chainEmpty) {
      if (currentPlayerId !== starterId) add('round-turn', 'the starter must place the first tile')
      if (typed.step !== 0 || typed.consecutivePasses !== 0 || typed.lastAccepted !== null) add('round-turn', 'a round without a first tile cannot have steps, passes or accepted commands')
      if (typed.mandatoryTile !== null && typeof currentPlayerId === 'string' && order.includes(currentPlayerId) && !handsOf(currentPlayerId).includes(typed.mandatoryTile)) {
        add('round-turn', 'the mandatory first tile must be in the starter\'s hand')
      }
    } else {
      if (typeof currentPlayerId === 'string' && order.includes(currentPlayerId) && movesOf(currentPlayerId).length === 0 && typed.boneyard.length === 0) {
        add('round-turn', 'the current player has no move and the boneyard is empty: the turn should have been passed automatically')
      }
    }
  } else if (typed.status === 'finished') {
    if (currentPlayerId !== null) add('round-end', 'currentPlayerId: must be null after the round has ended')
    if (chainEmpty) add('round-end', 'a finished round must have a first tile')
    if (!isRecord(end)) add('round-end', 'end: expected an object after the round has ended')
    else if (end.reason === 'domino') {
      if (Object.keys(end).length !== 2 || typeof end.winnerId !== 'string' || !order.includes(end.winnerId)) add('round-end', 'end: the winner must be one of the players')
      else {
        for (const playerId of order) {
          if ((playerId === end.winnerId) !== (handsOf(playerId).length === 0)) add('round-end', 'only the winner may have an empty hand')
        }
        if (typed.consecutivePasses !== 0) add('round-end', 'a round won by the last tile has no passes')
      }
    } else if (end.reason === 'blocked') {
      if (Object.keys(end).length !== 1) add('round-end', 'end: unexpected fields')
      if (typed.boneyard.length !== 0) add('round-end', 'a blocked round has an empty boneyard')
      if (typed.consecutivePasses !== n) add('round-end', 'a blocked round needs one consecutive pass per player')
      if (!chainEmpty) for (const playerId of order) {
        if (movesOf(playerId).length !== 0) add('round-end', 'a blocked round cannot leave a player with a legal move')
        if (handsOf(playerId).length === 0) add('round-end', 'a blocked round cannot have an empty hand')
      }
    } else add('round-end', 'end: unknown reason')
  }

  if (lastAccepted !== null) {
    if (!isRecord(lastAccepted) || Object.keys(lastAccepted).length !== LAST_ACCEPTED_KEYS.length || LAST_ACCEPTED_KEYS.some((key) => !hasOwn(lastAccepted, key))) {
      add('round-memory', 'lastAccepted: expected { playerId, turnSeq, step, action }')
    } else {
      const la = lastAccepted as DominoLastAccepted
      if (typeof la.playerId !== 'string' || !order.includes(la.playerId)) add('round-memory', 'lastAccepted.playerId: must be one of the players')
      if (!isPositiveSafeInt(la.turnSeq) || !isIntBetween(la.step, 0, MAX_STEP) || (la.action !== 'place' && la.action !== 'draw')) add('round-memory', 'lastAccepted: invalid turnSeq, step or action')
      else if (isPositiveSafeInt(turnSeq) && isIntBetween(step, 0, MAX_STEP)) {
        const before = la.turnSeq < typed.turnSeq || (la.turnSeq === typed.turnSeq && la.step < typed.step)
        const same = la.turnSeq === typed.turnSeq && la.step === typed.step
        // Докато рундът тече, следващата команда трябва да е СЛЕД последната приета; след края може да е същата.
        if (typed.status === 'playing' ? !before : !(before || same)) add('round-memory', 'lastAccepted: must be older than the current turn identity')
        else if (typeof la.playerId === 'string' && order.includes(la.playerId)) checkRoundHistory(typed, order, add)
      }
    }
  } else if (typed.status === 'finished') add('round-memory', 'a finished round has accepted at least one command')

  return violations
}

/**
 * Последната приета команда определя КОЙ е на ход, колко хода са минали, колко пасове има и коя е стъпката — всичко това се
 * извежда точно от (playerId, turnSeq, step, action) и броя играчи, защото всяко предаване на реда е нов turnSeq:
 *   • поставяне на ход T → следващите k предавания (k = turnSeq − T) са k − 1 пасове и един играч с ход; пасовете = k − 1;
 *   • теглене на ход T → ако тегленият играч пасува, пасовете започват от него: пасовете = k; без предаване (k = 0) стъпката расте с 1;
 *   • играчът на ход е на разстояние k по часовниковата стрелка от последно действалия;
 *   • стъпката на последната команда е най-много колкото изтеглените плочки;
 *   • пасовете са само при празна купчина, а последните `consecutivePasses` играча преди текущия нямат ход върху веригата.
 * Край на рунда: последна плочка — поставяне от победителя без нова стъпка; блокиране — n пасове (след поставяне k = n, след теглене k = n − 1).
 * Тези зависимости хващат повредено или подправено състояние, което иначе би изглеждало по отделно валидно.
 * (Записът е по избор за „литерално“ състояние без история; ако го има, трябва да се съгласува.)
 */
function checkRoundHistory(state: DominoRoundState, order: readonly string[], add: (code: DominoRoundViolationCode, message: string) => void): void {
  const la = state.lastAccepted!
  const n = order.length
  const k = state.turnSeq - la.turnSeq
  const memory = (message: string): void => add('round-memory', message)
  // Стъпката на последната команда не може да е повече от изтеглените плочки досега (тегленето, ако е то, също се брои).
  const drawn = dominoBoneyardSizeFor(n) - state.boneyard.length
  if (la.step + (la.action === 'draw' ? 1 : 0) > drawn) memory('lastAccepted.step: more draws on one turn than tiles taken from the boneyard')
  if (state.status === 'playing') {
    if (la.action === 'place' && k < 1) memory('lastAccepted: a placement always hands the turn over')
    if (la.action === 'draw' && k === 0 && state.step !== la.step + 1) memory('lastAccepted: a draw on the current turn must be followed by the next step')
    if (!(la.action === 'draw' && k === 0) && state.step !== 0) memory('step: a new turn starts at step 0')
    const passes = la.action === 'place' ? k - 1 : k
    if (state.consecutivePasses !== passes) memory('consecutivePasses: does not match the turns since the last accepted command')
    const currentIndex = order.indexOf(state.currentPlayerId as string)
    const expectedIndex = (order.indexOf(la.playerId) + k) % n
    if (currentIndex !== expectedIndex) add('round-turn', 'currentPlayerId: does not follow the last accepted command')
    else if (state.consecutivePasses > 0) {
      if (state.boneyard.length !== 0) add('round-turn', 'passes are only possible with an empty boneyard')
      for (let back = 1; back <= state.consecutivePasses && back < n; back += 1) {
        const passer = order[(currentIndex - back + n * 2) % n]!
        if (listLegalDominoMoves(state.hands[passer]!, state.chain).length !== 0) add('round-turn', 'a player who passed still has a legal move')
      }
    }
  } else if (state.end !== null && state.end.reason === 'domino') {
    if (la.action !== 'place' || la.playerId !== state.end.winnerId || k !== 0 || la.step !== state.step) memory('lastAccepted: the last placement must be the winner\'s, on the final turn identity')
  } else if (state.end !== null && state.end.reason === 'blocked') {
    if (state.step !== 0) memory('step: a blocked round ends on a new turn')
    if (k !== (la.action === 'place' ? n : n - 1)) memory('lastAccepted: does not match the number of passes of a blocked round')
  }
}

/** Хвърля 'invariant-violation' с всички нарушения. */
export function assertDominoRoundState(state: unknown): asserts state is DominoRoundState {
  const violations = findDominoRoundViolations(state)
  if (violations.length > 0) throw new DominoEngineError('invariant-violation', violations.map((v) => `${v.code}: ${v.message}`).join('; '))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isIntBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max && !Object.is(value, -0)
}


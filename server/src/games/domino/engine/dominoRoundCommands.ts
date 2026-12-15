// Домино — ИГРОВИ КОМАНДИ И ПРЕХОДИ на един рунд (чиста логика; Етап 1Б).
//
// Две команди на играча (няма команда за доброволен пас — пасът е автоматичен):
//   place — поставя собствена плочка (и край, когато има два възможни);
//   draw  — тегли от КОНКРЕТНА скрита позиция по нейния непрозрачен slotId (никога по идентификатор на плочка).
//
// Всяка команда носи идентичност (roundNo, turnSeq, step) и се приема само ако тя е РАВНА на текущата и
// командата е на играча на ход. Отказаната команда не променя нищо (резултатът е само причина).
// Приетата команда връща НОВО състояние и подредени събития; автоматичните пасове и установяването на
// блокиране стават в същия преход (ограничен цикъл: най-много един пас на играч).
//
// Събитията са СЪРВЪРНИ (теглещият вижда плочката) и не бива да се изпращат на клиент директно:
// `projectDominoRoundEvents` в dominoRoundView.ts оставя на всеки само позволеното.

import { placeDominoRootTile, placeDominoTile, type DominoChain, type DominoPlacementEnd } from './dominoChain.js'
import { DOMINO_SLOT_ID_PATTERN, DOMINO_MAX_PLAYER_ID_LENGTH } from './dominoDeal.js'
import { listLegalDominoMoves } from './dominoLegalMoves.js'
import { assertDominoRoundState, cloneDominoRoundState, type DominoRoundState } from './dominoRound.js'
import { DominoEngineError, isDominoTileId } from './dominoTiles.js'

export type DominoPlaceCommand = {
  type: 'place'
  playerId: string
  roundNo: number
  turnSeq: number
  step: number
  tile: number
  /** По избор, когато има точно един възможен край; задължителен, когато са два (и при еднакви стойности). Не се дава за първата плочка. */
  end?: DominoPlacementEnd
}

export type DominoDrawCommand = {
  type: 'draw'
  playerId: string
  roundNo: number
  turnSeq: number
  step: number
  slotId: string
}

export type DominoRoundCommand = DominoPlaceCommand | DominoDrawCommand

export type DominoRoundRejectionReason =
  | 'malformed-command'
  | 'wrong-round'
  | 'unknown-player'
  | 'duplicate-command'
  | 'round-finished'
  | 'stale-command'
  | 'future-command'
  | 'not-your-turn'
  | 'tile-not-in-hand'
  | 'mandatory-tile-required'
  | 'illegal-placement'
  | 'end-required'
  | 'invalid-end'
  | 'draw-forbidden-has-move'
  | 'draw-forbidden-empty-boneyard'
  | 'unknown-slot'

/**
 * Събития на прехода, по ред. Тези тук са СЪРВЪРНИ: `tile-drawn` носи плочката и позицията на теглещия.
 * Всяко е с неизброим `toJSON`, който хвърля: `JSON.stringify(events)` (напр. директно към клиент) се проваля шумно, вместо
 * тихо да издаде скрити данни. Към клиента — само `projectDominoRoundEvents(events, viewerId)`; за сървърни логове — същата проекция.
 */
export type DominoRoundEvent =
  | { type: 'tile-placed'; playerId: string; tile: number; end: 'root' | DominoPlacementEnd; flipped: boolean; ends: { left: number; right: number }; handCount: number }
  | { type: 'tile-drawn'; playerId: string; slotId: string; slotIndex: number; tile: number; boneyardCount: number; handCount: number }
  | { type: 'turn-passed'; playerId: string; turnSeq: number; consecutivePasses: number }
  | { type: 'turn-started'; playerId: string; turnSeq: number }
  | { type: 'round-ended'; reason: 'domino'; winnerId: string }
  | { type: 'round-ended'; reason: 'blocked' }

export type DominoRoundCommandResult =
  | { status: 'accepted'; state: DominoRoundState; events: DominoRoundEvent[] }
  | { status: 'rejected'; reason: DominoRoundRejectionReason; message: string }

type ParsedCommand = { ok: true; command: DominoRoundCommand & { end?: unknown } } | { ok: false; message: string }

const SERVER_ONLY_MESSAGE = 'raw domino server events carry hidden data: send projectDominoRoundEvents(events, viewerId) to clients'

function serverOnlyEvent<T extends DominoRoundEvent>(event: T): T {
  Object.defineProperty(event, 'toJSON', { value: (): never => { throw new DominoEngineError('invalid-input', SERVER_ONLY_MESSAGE) }, enumerable: false })
  return event
}

const PLACE_KEYS = ['type', 'playerId', 'roundNo', 'turnSeq', 'step', 'tile', 'end']
const DRAW_KEYS = ['type', 'playerId', 'roundNo', 'turnSeq', 'step', 'slotId']

/**
 * Прилага команда върху състояние на рунд. Състоянието се проверява преди и след прехода (повредено →
 * 'invariant-violation'). Командата е недоверен вход: всичко нередно е отказ, не изключение.
 */
export function applyDominoRoundCommand(state: DominoRoundState, command: unknown): DominoRoundCommandResult {
  assertDominoRoundState(state)
  const parsed = parseCommand(command)
  if (!parsed.ok) return reject('malformed-command', parsed.message)
  const cmd = parsed.command

  if (cmd.roundNo !== state.roundNo) return reject('wrong-round', 'the command belongs to another round')
  if (!state.playerOrder.includes(cmd.playerId)) return reject('unknown-player', 'the player does not take part in this round')
  const last = state.lastAccepted
  if (last !== null && last.playerId === cmd.playerId && last.turnSeq === cmd.turnSeq && last.step === cmd.step) {
    return reject('duplicate-command', 'this command identity has already been accepted')
  }
  if (state.status === 'finished') return reject('round-finished', 'the round has ended')
  if (cmd.turnSeq < state.turnSeq || (cmd.turnSeq === state.turnSeq && cmd.step < state.step)) return reject('stale-command', 'the command is older than the current turn')
  if (cmd.turnSeq > state.turnSeq || cmd.step > state.step) return reject('future-command', 'the command is ahead of the current turn')
  if (cmd.playerId !== state.currentPlayerId) return reject('not-your-turn', 'it is another player\'s turn')

  const next = cloneDominoRoundState(state)
  const events: DominoRoundEvent[] = []
  const refusal = cmd.type === 'place' ? applyPlace(next, cmd, events) : applyDraw(next, cmd, events)
  if (refusal !== null) return refusal
  assertDominoRoundState(next)
  return { status: 'accepted', state: next, events }
}

function applyPlace(state: DominoRoundState, cmd: DominoPlaceCommand & { end?: unknown }, events: DominoRoundEvent[]): DominoRoundCommandResult | null {
  const playerId = cmd.playerId
  const hand = state.hands[playerId]!
  const handIndex = hand.indexOf(cmd.tile)
  if (handIndex < 0) return reject('tile-not-in-hand', 'the tile is not in the player\'s hand')
  if (cmd.end !== undefined && cmd.end !== 'left' && cmd.end !== 'right') return reject('invalid-end', 'end must be "left" or "right"')

  let chain: DominoChain
  let placedAt: 'root' | DominoPlacementEnd
  if (state.chain.ends === null) {
    // Първа плочка: няма краища; в първия рунд на мача е задължителната.
    if (cmd.end !== undefined) return reject('invalid-end', 'the first tile has no end to choose')
    if (state.mandatoryTile !== null && cmd.tile !== state.mandatoryTile) return reject('mandatory-tile-required', 'the opening tile is mandatory')
    chain = placeDominoRootTile(state.chain, cmd.tile)
    placedAt = 'root'
  } else {
    const options = listLegalDominoMoves(hand, state.chain).filter((move) => move.tile === cmd.tile)
    if (options.length === 0) return reject('illegal-placement', 'the tile does not match a free end')
    let end: DominoPlacementEnd
    if (cmd.end === undefined) {
      // Един възможен край — използва се той; два (дори при еднакви стойности) — изричен избор.
      if (options.length > 1) return reject('end-required', 'the tile fits both ends: choose one')
      end = options[0]!.end
    } else {
      if (!options.some((move) => move.end === cmd.end)) return reject('illegal-placement', 'the tile does not match the chosen end')
      end = cmd.end
    }
    chain = placeDominoTile(state.chain, cmd.tile, end)
    placedAt = end
  }

  hand.splice(handIndex, 1)
  state.chain = chain
  state.mandatoryTile = null
  state.consecutivePasses = 0
  state.lastAccepted = { playerId, turnSeq: cmd.turnSeq, step: cmd.step, action: 'place' }
  const placed = chain.tiles[chain.tiles.length - 1]!
  events.push(serverOnlyEvent({ type: 'tile-placed', playerId, tile: cmd.tile, end: placedAt, flipped: placed.flipped, ends: { left: chain.ends!.left, right: chain.ends!.right }, handCount: hand.length }))

  if (hand.length === 0) {
    state.status = 'finished'
    state.currentPlayerId = null
    state.end = { reason: 'domino', winnerId: playerId }
    events.push(serverOnlyEvent({ type: 'round-ended', reason: 'domino', winnerId: playerId }))
    return null
  }
  advanceTurns(state, events)
  return null
}

function applyDraw(state: DominoRoundState, cmd: DominoDrawCommand, events: DominoRoundEvent[]): DominoRoundCommandResult | null {
  const playerId = cmd.playerId
  const hand = state.hands[playerId]!
  // Теглене само без подходяща плочка; първата плочка винаги може да се постави, значи тегленето е забранено.
  if (state.chain.ends === null || listLegalDominoMoves(hand, state.chain).length > 0) return reject('draw-forbidden-has-move', 'the player has a tile to play')
  if (state.boneyard.length === 0) return reject('draw-forbidden-empty-boneyard', 'the boneyard is empty')
  const slotIndex = state.boneyard.findIndex((slot) => slot.slotId === cmd.slotId)
  if (slotIndex < 0) return reject('unknown-slot', 'there is no such slot in the boneyard')

  const [slot] = state.boneyard.splice(slotIndex, 1)
  hand.push(slot!.tile)
  state.step += 1
  state.lastAccepted = { playerId, turnSeq: cmd.turnSeq, step: cmd.step, action: 'draw' }
  events.push(serverOnlyEvent({ type: 'tile-drawn', playerId, slotId: slot!.slotId, slotIndex, tile: slot!.tile, boneyardCount: state.boneyard.length, handCount: hand.length }))

  // Играчът остава на ход. Ако купчината е изчерпана и пак няма ход — автоматичен пас.
  if (state.boneyard.length === 0 && listLegalDominoMoves(hand, state.chain).length === 0) {
    if (passCurrentTurn(state, events)) return null
    advanceTurns(state, events)
  }
  return null
}

/**
 * Предава реда на следващия и автоматично пропуска играчите без ход при празна купчина. Всяко предаване е нов turnSeq.
 * Цикълът е ограничен: пасовете са последователни и при n-тия подред рундът е блокиран.
 */
function advanceTurns(state: DominoRoundState, events: DominoRoundEvent[]): void {
  const n = state.playerOrder.length
  for (let guard = 0; guard <= n; guard += 1) {
    const index = state.playerOrder.indexOf(state.currentPlayerId!)
    const nextId = state.playerOrder[(index + 1) % n]!
    state.currentPlayerId = nextId
    state.turnSeq += 1
    state.step = 0
    if (state.boneyard.length === 0 && listLegalDominoMoves(state.hands[nextId]!, state.chain).length === 0) {
      if (passCurrentTurn(state, events)) return
      continue
    }
    events.push(serverOnlyEvent({ type: 'turn-started', playerId: nextId, turnSeq: state.turnSeq }))
    return
  }
  throw new DominoEngineError('invariant-violation', 'automatic passes did not settle')
}

/** Автоматичен пас на играча на ход. Връща true, когато рундът е блокиран (всички подред са пропуснали). */
function passCurrentTurn(state: DominoRoundState, events: DominoRoundEvent[]): boolean {
  state.consecutivePasses += 1
  events.push(serverOnlyEvent({ type: 'turn-passed', playerId: state.currentPlayerId!, turnSeq: state.turnSeq, consecutivePasses: state.consecutivePasses }))
  if (state.consecutivePasses < state.playerOrder.length) return false
  state.status = 'finished'
  state.currentPlayerId = null
  state.end = { reason: 'blocked' }
  events.push(serverOnlyEvent({ type: 'round-ended', reason: 'blocked' }))
  return true
}

/**
 * Недоверен вход: никога не хвърля. Полетата се четат ПО ВЕДНЪЖ в моментна снимка (акцесор или прокси, което връща различни
 * стойности при всяко четене, не може да мине проверката с една стойност и да се използва с друга), а всяко изключение при
 * четене (акцесор, прокси, `ownKeys` и т.н.) е 'malformed-command'. Съобщенията са постоянни — недоверен низ не се връща.
 */
function parseCommand(command: unknown): ParsedCommand {
  try {
    return parseCommandUnsafe(command)
  } catch {
    return { ok: false, message: 'command: unreadable' }
  }
}

function parseCommandUnsafe(command: unknown): ParsedCommand {
  if (typeof command !== 'object' || command === null || Array.isArray(command)) return { ok: false, message: 'command: expected an object' }
  const prototype: unknown = Object.getPrototypeOf(command)
  if (prototype !== Object.prototype && prototype !== null) return { ok: false, message: 'command: expected a plain object' }
  const record = command as Record<string, unknown>
  const type = record.type
  const allowed = type === 'place' ? PLACE_KEYS : type === 'draw' ? DRAW_KEYS : null
  if (allowed === null) return { ok: false, message: 'command.type: expected "place" or "draw"' }
  const keys = Object.keys(record)
  if (keys.length > allowed.length) return { ok: false, message: 'command: unexpected field' }
  for (const key of keys) if (!allowed.includes(key)) return { ok: false, message: 'command: unexpected field' }
  const playerId = record.playerId
  const roundNo = record.roundNo
  const turnSeq = record.turnSeq
  const step = record.step
  if (typeof playerId !== 'string' || playerId.length > DOMINO_MAX_PLAYER_ID_LENGTH || playerId.trim() === '') return { ok: false, message: 'command.playerId: expected a non-empty string' }
  if (!isPositiveSafeInt(roundNo) || !isPositiveSafeInt(turnSeq)) return { ok: false, message: 'command: roundNo and turnSeq must be positive integers' }
  if (typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0 || Object.is(step, -0)) return { ok: false, message: 'command.step: expected a non-negative integer' }
  if (type === 'place') {
    const tile = record.tile
    const end = record.end
    if (!isDominoTileId(tile)) return { ok: false, message: 'command.tile: expected a tile id' }
    return { ok: true, command: { type: 'place', playerId, roundNo, turnSeq, step, tile, end: end as DominoPlacementEnd | undefined } }
  }
  const slotId = record.slotId
  if (typeof slotId !== 'string' || !DOMINO_SLOT_ID_PATTERN.test(slotId)) return { ok: false, message: 'command.slotId: expected a boneyard slot id' }
  return { ok: true, command: { type: 'draw', playerId, roundNo, turnSeq, step, slotId } }
}

function reject(reason: DominoRoundRejectionReason, message: string): DominoRoundCommandResult {
  return { status: 'rejected', reason, message }
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

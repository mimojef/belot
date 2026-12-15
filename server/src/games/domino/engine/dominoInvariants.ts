// Домино — проверки на игровите инварианти за разположението на плочките (чиста логика).
//
// Във всеки момент от рунда точно 28-те плочки трябва да са разположени ТОЧНО по веднъж в ръцете,
// купчината и веригата. Проверява се точното множество от идентификатори (не само броят и сборът 168:
// замяна на една плочка с друга със същия сбор запазва и броя, и сбора, но е повреда). Освен това:
// валидни идентификатори; уникални непрозрачни идентификатори на позициите в купчината; валидна
// верига (виж findDominoChainViolations: ред, ориентация, съседство, краища).
//
// Функциите приемат `unknown`: повредено или непълно състояние дава нарушения, не изключения.
// Съобщенията съдържат идентификатори на плочки — само за сървърни логове, никога към клиент.

import { findDominoChainViolations } from './dominoChain.js'
import { DOMINO_MAX_PLAYER_ID_LENGTH, DOMINO_MAX_DEAL_PLAYERS, DOMINO_MIN_DEAL_PLAYERS, DOMINO_SLOT_ID_PATTERN, type DominoBoneyardSlot } from './dominoDeal.js'
import type { DominoChain } from './dominoChain.js'
import { DOMINO_TILE_COUNT, DOMINO_TILE_IDS, DominoEngineError, isDominoTileId, type DominoViolation } from './dominoTiles.js'

export type DominoTileLocations = {
  hands: Readonly<Record<string, readonly number[]>>
  boneyard: readonly DominoBoneyardSlot[]
  chain: DominoChain
}

export function findDominoInvariantViolations(input: unknown): DominoViolation[] {
  const violations: DominoViolation[] = []
  const add = (code: DominoViolation['code'], message: string): void => { violations.push({ code, message }) }
  if (!isRecord(input)) return [{ code: 'structure', message: 'state: expected an object' }]

  const where = new Map<number, string[]>()
  const note = (tile: number, location: string): void => {
    const list = where.get(tile)
    if (list) list.push(location)
    else where.set(tile, [location])
  }
  // Пълнотата (кои плочки липсват) може да се прецени само ако всички три места са напълно четими.
  let complete = true

  const hands = input.hands
  if (!isRecord(hands)) { add('structure', 'hands: expected an object'); complete = false } else {
    const playerIds = Object.keys(hands)
    if (playerIds.length < DOMINO_MIN_DEAL_PLAYERS || playerIds.length > DOMINO_MAX_DEAL_PLAYERS) {
      add('structure', `hands: expected ${DOMINO_MIN_DEAL_PLAYERS}..${DOMINO_MAX_DEAL_PLAYERS} players, got ${playerIds.length}`)
      complete = false
    }
    for (const playerId of playerIds) {
      if (playerId.trim() === '' || playerId.length > DOMINO_MAX_PLAYER_ID_LENGTH) { add('structure', 'hands: invalid player id'); complete = false; continue }
      const hand: unknown = hands[playerId]
      if (!Array.isArray(hand) || hand.length > DOMINO_TILE_COUNT) { add('structure', `hands[${playerId}]: expected an array of at most ${DOMINO_TILE_COUNT} tiles`); complete = false; continue }
      for (let index = 0; index < hand.length; index += 1) {
        const tile: unknown = hand[index]
        if (isDominoTileId(tile)) note(tile, `hand:${playerId}`)
        else { add('tile-id', `hands[${playerId}][${index}]: invalid tile id`); complete = false }
      }
    }
  }

  const boneyard = input.boneyard
  if (!Array.isArray(boneyard) || boneyard.length > DOMINO_TILE_COUNT) { add('structure', `boneyard: expected an array of at most ${DOMINO_TILE_COUNT} slots`); complete = false } else {
    const slotIds = new Set<string>()
    for (let index = 0; index < boneyard.length; index += 1) {
      const slot: unknown = boneyard[index]
      if (!isRecord(slot)) { add('structure', `boneyard[${index}]: expected an object`); complete = false; continue }
      if (typeof slot.slotId !== 'string' || !DOMINO_SLOT_ID_PATTERN.test(slot.slotId)) { add('boneyard-slot', `boneyard[${index}]: invalid slot id`); complete = false } else if (slotIds.has(slot.slotId)) {
        add('boneyard-slot', `boneyard[${index}]: slot id is not unique`)
      } else slotIds.add(slot.slotId)
      if (isDominoTileId(slot.tile)) note(slot.tile, 'boneyard')
      else { add('tile-id', `boneyard[${index}]: invalid tile id`); complete = false }
    }
  }

  const chainViolations = findDominoChainViolations(input.chain)
  for (const violation of chainViolations) violations.push(violation)
  if (chainViolations.length === 0) {
    for (const entry of (input.chain as DominoChain).tiles) note(entry.tile, 'chain')
  } else complete = false

  for (const [tile, locations] of where) {
    if (locations.length > 1) add('tile-duplicate', `tile ${tile} is in several places: ${locations.join(', ')}`)
  }
  if (complete) {
    const missing = DOMINO_TILE_IDS.filter((tile) => !where.has(tile))
    if (missing.length > 0) add('tile-missing', `tiles are missing: ${missing.join(', ')}`)
  }
  return violations
}

/** Хвърля 'invariant-violation' с всички нарушения. */
export function assertDominoInvariants(input: unknown): asserts input is DominoTileLocations {
  const violations = findDominoInvariantViolations(input)
  if (violations.length > 0) throw new DominoEngineError('invariant-violation', violations.map((v) => `${v.code}: ${v.message}`).join('; '))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

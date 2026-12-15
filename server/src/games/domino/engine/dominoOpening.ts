// Домино — определяне на започващия играч и задължителната начална плочка за ПЪРВИЯ рунд на мача
// (чиста логика). Следващите рундове започва победителят от предходния с произволна своя плочка —
// това е правило на мача (Етап 2), не на двигателя на основите.
//
// Правило (само върху РАЗДАДЕНИТЕ ръце — скритите плочки от купчината никога не участват):
//   1. най-голямата двойна плочка (6:6 > 5:5 > … > 0:0);
//   2. ако в ръцете няма двойна — плочката с най-голям сбор;
//   3. при равен сбор — плочката с по-голяма единична стойност (6:2 пред 5:3).
// Така редът е пълен: две различни недвойни плочки със същия сбор и същата по-голяма стойност не съществуват.

import { DOMINO_MAX_PIPS, DOMINO_TILE_COUNT, DominoEngineError, assertDominoTileIdList, getDominoTile } from './dominoTiles.js'
import { DOMINO_MAX_DEAL_PLAYERS, DOMINO_MAX_PLAYER_ID_LENGTH, DOMINO_MIN_DEAL_PLAYERS } from './dominoDeal.js'

export type DominoOpeningReason = 'highest-double' | 'highest-sum'
export type DominoOpening = { playerId: string; tile: number; reason: DominoOpeningReason }

/**
 * Силата на плочка за началния ход: всяка двойна е над всяка недвойна; двойните — по стойност;
 * недвойните — по сбор, после по по-голямата стойност. По-голямо число = по-силна плочка.
 */
export function dominoOpeningRank(tile: number): number {
  const { low, high } = getDominoTile(tile)
  if (low === high) return 1000 + high
  return (low + high) * (DOMINO_MAX_PIPS + 1) + high
}

/**
 * Започващият играч и задължителната начална плочка по раздадените ръце. Ръцете се проверяват:
 * 2..4 играча, валидни плочки, нито една плочка в две ръце.
 */
export function determineDominoOpening(hands: Readonly<Record<string, readonly number[]>>): DominoOpening {
  if (typeof hands !== 'object' || hands === null || Array.isArray(hands)) throw new DominoEngineError('invalid-input', 'hands: expected an object')
  const playerIds = Object.keys(hands)
  if (playerIds.length < DOMINO_MIN_DEAL_PLAYERS || playerIds.length > DOMINO_MAX_DEAL_PLAYERS) {
    throw new DominoEngineError('invalid-input', `hands: expected ${DOMINO_MIN_DEAL_PLAYERS}..${DOMINO_MAX_DEAL_PLAYERS} players, got ${playerIds.length}`)
  }
  const owner = new Map<number, string>()
  let best: { playerId: string; tile: number; rank: number } | null = null
  for (const playerId of playerIds) {
    if (playerId.trim() === '' || playerId.length > DOMINO_MAX_PLAYER_ID_LENGTH) throw new DominoEngineError('invalid-input', 'hands: invalid player id')
    const hand = hands[playerId]
    assertDominoTileIdList(hand, `hands[${playerId}]`)
    if (hand.length > DOMINO_TILE_COUNT) throw new DominoEngineError('invalid-input', 'hands: hand is too large')
    for (const tile of hand) {
      if (owner.has(tile)) throw new DominoEngineError('invalid-input', `hands: tile ${tile} is dealt twice`)
      owner.set(tile, playerId)
      const rank = dominoOpeningRank(tile)
      if (best === null || rank > best.rank) best = { playerId, tile, rank }
    }
  }
  if (best === null) throw new DominoEngineError('invalid-input', 'hands: no tiles were dealt')
  const { low, high } = getDominoTile(best.tile)
  return { playerId: best.playerId, tile: best.tile, reason: low === high ? 'highest-double' : 'highest-sum' }
}

// Домино — позволени ходове върху логическата верига (чиста логика).
//
// Ход = плочка от ръката + край на веригата. Ако плочката пасва и на двата края, и двата хода са
// налични — дори когато двата края имат еднаква стойност (играчът сам избира; двигателят никога не
// избира автоматично). Редът е определен: по реда на плочките в ръката, при една плочка — „left“ преди „right“.
//
// Тук НЕ са теглене, автоматичен пас и край на рунд (Етап 1Б).

import { assertDominoChain, type DominoChain, type DominoPlacementEnd } from './dominoChain.js'
import { assertDominoTileId, assertDominoTileIdList, DominoEngineError, getDominoTile } from './dominoTiles.js'

export type DominoMove = { tile: number; end: DominoPlacementEnd }

/**
 * Всички позволени ходове за ръката върху непразна верига. Повредена верига или ръка (невалидни или
 * повтарящи се плочки, плочка едновременно в ръката и във веригата) → 'invalid-input' / 'invariant-violation'.
 */
export function listLegalDominoMoves(hand: readonly number[], chain: DominoChain): DominoMove[] {
  assertDominoChain(chain)
  assertDominoTileIdList(hand, 'hand')
  if (chain.ends === null) throw new DominoEngineError('invalid-input', 'the chain has no free ends yet; use listDominoRootTiles for the first tile')
  const onChain = new Set(chain.tiles.map((entry) => entry.tile))
  const { left, right } = chain.ends
  const moves: DominoMove[] = []
  for (const tile of hand) {
    if (onChain.has(tile)) throw new DominoEngineError('invalid-input', `hand: tile ${tile} is already in the chain`)
    const { low, high } = getDominoTile(tile)
    if (low === left || high === left) moves.push({ tile, end: 'left' })
    if (low === right || high === right) moves.push({ tile, end: 'right' })
  }
  return moves
}

/** Дали точно този ход (плочка + край) е позволен. Неправилно оформен ход → false. */
export function isLegalDominoMove(hand: readonly number[], chain: DominoChain, move: unknown): boolean {
  const moves = listLegalDominoMoves(hand, chain)
  if (typeof move !== 'object' || move === null) return false
  const { tile, end } = move as { tile?: unknown; end?: unknown }
  return moves.some((candidate) => candidate.tile === tile && candidate.end === end)
}

/**
 * Плочките, с които може да се започне празна верига: при задължителна начална плочка (първият рунд на
 * мача) — само тя, иначе — всяка плочка от ръката. Задължителната плочка трябва да е в ръката.
 */
export function listDominoRootTiles(hand: readonly number[], mandatoryTile: number | null): number[] {
  assertDominoTileIdList(hand, 'hand')
  if (mandatoryTile === null) return [...hand]
  assertDominoTileId(mandatoryTile, 'mandatoryTile')
  if (!hand.includes(mandatoryTile)) throw new DominoEngineError('invalid-input', `the mandatory first tile ${mandatoryTile} is not in the hand`)
  return [mandatoryTile]
}

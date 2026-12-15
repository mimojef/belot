// Домино — разбъркване и раздаване (чиста логика).
//
// Раздаването поддържа 2, 3 и 4 играчи, всеки получава по 7 плочки:
//   2 играчи → купчина 14 · 3 играчи → купчина 7 · 4 играчи → без купчина.
// (Мач СТАРТИРА само с 2 или 4 играча; 3 възникват само при следващи рундове след елиминиране —
//  това правило е на нивото на мача, не на раздаването.)
//
// Резултатът е само обикновени обекти и масиви (JSON без загуба). Ръцете пазят плочките в реда
// на получаване. Всяка плочка в купчината получава НЕПРОЗРАЧЕН идентификатор на позицията:
// 64 бита от източника на случайност, независими от стойността на плочката. Клиентът избира
// по позицията при теглене, без да знае какво има под нея (виж docs/domino-architecture.md).

import { assertDominoTileId, DOMINO_TILE_COUNT, DOMINO_TILE_IDS, DominoEngineError } from './dominoTiles.js'
import { checkedDominoRandomInt, createCryptoDominoRandomSource, shuffleWithDominoRandom, type DominoRandomSource } from './dominoRandom.js'

export const DOMINO_HAND_SIZE = 7
export const DOMINO_MIN_DEAL_PLAYERS = 2
export const DOMINO_MAX_DEAL_PLAYERS = 4
export const DOMINO_MAX_PLAYER_ID_LENGTH = 128
/** Формат на идентификатора на позиция в купчината: 16 шестнадесетични знака. */
export const DOMINO_SLOT_ID_PATTERN = /^[0-9a-f]{16}$/

/** Позиция в купчината: стабилен непрозрачен идентификатор + скритата плочка (само за сървъра). */
export type DominoBoneyardSlot = { slotId: string; tile: number }

export type DominoDeal = {
  /** Редът на играчите, както са подадени (редът на раздаване). */
  playerOrder: string[]
  /** Ръцете по играч — плочките в реда на получаване. */
  hands: Record<string, number[]>
  /** Купчината (по реда на неразданото тесте); празна при 4 играчи. */
  boneyard: DominoBoneyardSlot[]
}

/** Големината на купчината след раздаване на `playerCount` играчи (14 / 7 / 0). */
export function dominoBoneyardSizeFor(playerCount: number): number {
  if (!Number.isInteger(playerCount) || playerCount < DOMINO_MIN_DEAL_PLAYERS || playerCount > DOMINO_MAX_DEAL_PLAYERS) {
    throw new DominoEngineError('invalid-input', `playerCount: expected an integer in [${DOMINO_MIN_DEAL_PLAYERS}, ${DOMINO_MAX_DEAL_PLAYERS}]`)
  }
  return DOMINO_TILE_COUNT - DOMINO_HAND_SIZE * playerCount
}

export function assertValidDominoPlayerIds(playerIds: unknown): asserts playerIds is string[] {
  if (!Array.isArray(playerIds)) throw new DominoEngineError('invalid-input', 'playerIds: expected an array')
  if (playerIds.length < DOMINO_MIN_DEAL_PLAYERS || playerIds.length > DOMINO_MAX_DEAL_PLAYERS) {
    throw new DominoEngineError('invalid-input', `playerIds: expected ${DOMINO_MIN_DEAL_PLAYERS}..${DOMINO_MAX_DEAL_PLAYERS} players, got ${playerIds.length}`)
  }
  const seen = new Set<string>()
  for (let index = 0; index < playerIds.length; index += 1) {
    const id: unknown = playerIds[index]
    if (typeof id !== 'string' || id.trim() === '' || id.length > DOMINO_MAX_PLAYER_ID_LENGTH) {
      throw new DominoEngineError('invalid-input', `playerIds[${index}]: expected a non-empty string of at most ${DOMINO_MAX_PLAYER_ID_LENGTH} characters`)
    }
    if (seen.has(id)) throw new DominoEngineError('invalid-input', `playerIds[${index}]: duplicate player id`)
    seen.add(id)
  }
}

/** Контролирана колода: точно 28 идентификатора, всеки от 0 до 27 по веднъж (в произволен ред). */
export function assertValidDominoDeck(deck: unknown): asserts deck is readonly number[] {
  if (!Array.isArray(deck) || deck.length !== DOMINO_TILE_COUNT) throw new DominoEngineError('invalid-input', `deck: expected an array of ${DOMINO_TILE_COUNT} tiles`)
  const seen = new Set<number>()
  for (let index = 0; index < deck.length; index += 1) {
    const id: unknown = deck[index]
    assertDominoTileId(id, `deck[${index}]`)
    if (seen.has(id)) throw new DominoEngineError('invalid-input', `deck: tile ${id} appears twice`)
    seen.add(id)
  }
}

/** Ново разбъркано тесте от 28 плочки; по подразбиране с криптографски източник. */
export function createShuffledDominoDeck(random: DominoRandomSource = createCryptoDominoRandomSource()): number[] {
  return shuffleWithDominoRandom(DOMINO_TILE_IDS, random)
}

/** Раздава от нов разбъркан комплект. По подразбиране — криптографски източник. */
export function dealDomino(playerIds: readonly string[], random: DominoRandomSource = createCryptoDominoRandomSource()): DominoDeal {
  assertValidDominoPlayerIds(playerIds)
  return dealFromValidatedDeck(playerIds, createShuffledDominoDeck(random), random)
}

/**
 * Раздава от контролирана колода (тестове, повторяемост). Идентификаторите на позициите
 * пак идват от `random` — те никога не се извеждат от плочките.
 */
export function dealDominoFromDeck(playerIds: readonly string[], deck: readonly number[], random: DominoRandomSource = createCryptoDominoRandomSource()): DominoDeal {
  assertValidDominoPlayerIds(playerIds)
  assertValidDominoDeck(deck)
  return dealFromValidatedDeck(playerIds, deck, random)
}

function dealFromValidatedDeck(playerIds: readonly string[], deck: readonly number[], random: DominoRandomSource): DominoDeal {
  const entries: Array<[string, number[]]> = playerIds.map((playerId, index) => [playerId, deck.slice(index * DOMINO_HAND_SIZE, (index + 1) * DOMINO_HAND_SIZE)])
  const dealt = playerIds.length * DOMINO_HAND_SIZE
  const usedSlotIds = new Set<string>()
  const boneyard: DominoBoneyardSlot[] = []
  for (let index = dealt; index < deck.length; index += 1) {
    boneyard.push({ slotId: createUniqueSlotId(random, usedSlotIds), tile: deck[index]! })
  }
  return {
    playerOrder: [...playerIds],
    // fromEntries създава собствени свойства дори за име като „__proto__“.
    hands: Object.fromEntries(entries),
    boneyard,
  }
}

function createUniqueSlotId(random: DominoRandomSource, used: Set<string>): string {
  // 64 бита → колизия е практически невъзможна; ограничението хваща повреден (постоянен) източник.
  for (let attempt = 0; attempt < 32; attempt += 1) {
    let slotId = ''
    for (let part = 0; part < 4; part += 1) slotId += checkedDominoRandomInt(random, 65536).toString(16).padStart(4, '0')
    if (!used.has(slotId)) {
      used.add(slotId)
      return slotId
    }
  }
  throw new DominoEngineError('invalid-input', 'random source could not produce a unique boneyard slot id')
}

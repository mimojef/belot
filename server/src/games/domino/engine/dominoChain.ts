// Домино — ЛОГИЧЕСКАТА верига (чиста логика; без геометрия, координати, завои, мащаб и анимации —
// те са отговорност на клиентския интерфейс).
//
// Веригата е права линия с точно два свободни края след поставяне на първата плочка. Двойните
// плочки не създават разклонения: двойна плочка върху край със стойност v оставя края със стойност v.
//
// Представяне (каноничен вид — за всяко състояние има точно един запис):
//   tiles — плочките в реда на поставяне; [0] е „root“, останалите са „left“ или „right“;
//   ends  — стойностите на двата свободни края; null точно когато веригата е празна.
//
// Ориентацията е логическа и се чете в линията отляво надясно:
//   flipped=false → плочката се чете (по-малка стойност, по-голяма стойност);
//   flipped=true  → (по-голяма, по-малка). Двойните и root винаги са flipped=false.
// Затова ляв край на веригата е ЛЯВАТА стойност на най-лявата плочка, а десен — ДЯСНАТА на най-дясната.
// Първата плочка е винаги необоротна: левият край е по-малката ѝ стойност.
//
// Всички функции са чисти: входът не се променя, резултатът не споделя обекти с него.

import { assertDominoTileId, DOMINO_MAX_PIPS, DOMINO_TILE_COUNT, DominoEngineError, getDominoTile, isDominoTileId, type DominoViolation } from './dominoTiles.js'

export type DominoPlacementEnd = 'left' | 'right'
export type DominoChainSide = 'root' | DominoPlacementEnd
export type DominoChainTile = { tile: number; side: DominoChainSide; flipped: boolean }
export type DominoChainEnds = { left: number; right: number }
export type DominoChain = { tiles: DominoChainTile[]; ends: DominoChainEnds | null }
/** Плочка в линията отляво надясно с двете си стойности, както се четат. */
export type DominoLineTile = { tile: number; left: number; right: number }

export function createEmptyDominoChain(): DominoChain {
  return { tiles: [], ends: null }
}

/**
 * Нарушенията на веригата (празен списък — валидна). Приема всякакъв вход: повредени и непълни
 * данни дават нарушения, не изключения. Проверява идентификаторите, уникалността, реда и
 * ориентацията, съседството на плочките (стойностите, които се допират, са равни) и краищата.
 */
export function findDominoChainViolations(chain: unknown): DominoViolation[] {
  const violations: DominoViolation[] = []
  const add = (code: DominoViolation['code'], message: string): void => { violations.push({ code, message }) }
  if (!isRecord(chain) || !Array.isArray(chain.tiles)) return [{ code: 'chain-structure', message: 'chain: expected an object with a tiles array' }]
  const entries: unknown[] = chain.tiles
  if (entries.length > DOMINO_TILE_COUNT) return [{ code: 'chain-structure', message: `chain: more than ${DOMINO_TILE_COUNT} tiles` }]

  const seen = new Set<number>()
  let readable = true
  for (let index = 0; index < entries.length; index += 1) {
    const entry: unknown = entries[index]
    if (!isRecord(entry)) { add('chain-structure', `chain.tiles[${index}]: expected an object`); readable = false; continue }
    if (!isDominoTileId(entry.tile)) { add('tile-id', `chain.tiles[${index}]: invalid tile id`); readable = false; continue }
    if (seen.has(entry.tile)) { add('tile-duplicate', `chain: tile ${entry.tile} appears twice`); readable = false }
    seen.add(entry.tile)
    const expectedRoot = index === 0
    if (expectedRoot ? entry.side !== 'root' : entry.side !== 'left' && entry.side !== 'right') {
      add('chain-root', `chain.tiles[${index}]: side must be ${expectedRoot ? 'root' : 'left or right'}`)
      readable = false
    }
    if (typeof entry.flipped !== 'boolean') { add('chain-orientation', `chain.tiles[${index}]: flipped must be a boolean`); readable = false } else if (entry.flipped) {
      const tile = getDominoTile(entry.tile)
      if (tile.low === tile.high || expectedRoot) { add('chain-orientation', `chain.tiles[${index}]: tile ${entry.tile} must not be flipped`); readable = false }
    }
  }

  const ends = chain.ends
  if (entries.length === 0) {
    if (ends !== null) add('chain-ends', 'chain: an empty chain must have ends = null')
    return violations
  }
  if (!readable) {
    // Съседството и краищата не могат да се проверят върху нечетими записи.
    if (!isRecord(ends) || !isPip(ends.left) || !isPip(ends.right)) add('chain-ends', 'chain: ends must be {left, right} with values 0..6')
    return violations
  }

  const line = buildLine(entries as DominoChainTile[])
  for (let index = 0; index + 1 < line.length; index += 1) {
    if (line[index]!.right !== line[index + 1]!.left) add('chain-adjacency', `chain: tiles ${line[index]!.tile} and ${line[index + 1]!.tile} do not touch with equal values`)
  }
  if (!isRecord(ends) || !isPip(ends.left) || !isPip(ends.right)) add('chain-ends', 'chain: ends must be {left, right} with values 0..6')
  else if (ends.left !== line[0]!.left || ends.right !== line[line.length - 1]!.right) add('chain-ends', 'chain: ends do not match the outer tiles')
  return violations
}

/** Хвърля 'invariant-violation' при повредена верига. */
export function assertDominoChain(chain: unknown): asserts chain is DominoChain {
  const violations = findDominoChainViolations(chain)
  if (violations.length > 0) throw new DominoEngineError('invariant-violation', violations.map((v) => `${v.code}: ${v.message}`).join('; '))
}

/** Линията отляво надясно с двете стойности на всяка плочка (логически ред, не координати). */
export function dominoChainLine(chain: DominoChain): DominoLineTile[] {
  assertDominoChain(chain)
  return buildLine(chain.tiles)
}

/** Първата плочка. Допуска се само върху празна верига; левият край е по-малката ѝ стойност. */
export function placeDominoRootTile(chain: DominoChain, tile: number): DominoChain {
  assertDominoChain(chain)
  assertDominoTileId(tile, 'tile')
  if (chain.tiles.length !== 0) throw new DominoEngineError('illegal-move', 'the chain already has a first tile')
  const { low, high } = getDominoTile(tile)
  return { tiles: [{ tile, side: 'root', flipped: false }], ends: { left: low, right: high } }
}

/**
 * Поставя плочка в избрания край. Допуска се само при съвпадение със стойността на края; плочката се
 * обръща логически, така че съвпадащата стойност да е към веригата. Двойна плочка запазва стойността на края.
 */
export function placeDominoTile(chain: DominoChain, tile: number, end: DominoPlacementEnd): DominoChain {
  assertDominoChain(chain)
  assertDominoTileId(tile, 'tile')
  if (end !== 'left' && end !== 'right') throw new DominoEngineError('invalid-input', 'end: expected "left" or "right"')
  if (chain.ends === null) throw new DominoEngineError('illegal-move', 'place the first tile before placing on an end')
  if (chain.tiles.some((entry) => entry.tile === tile)) throw new DominoEngineError('illegal-move', `tile ${tile} is already in the chain`)
  const endValue = chain.ends[end]
  const { low, high } = getDominoTile(tile)
  if (low !== endValue && high !== endValue) throw new DominoEngineError('illegal-move', `tile ${tile} does not match the ${end} end`)
  // Свободната стойност е срещуположната на допиращата се; при двойна е същата.
  const free = low === endValue ? high : low
  // Лява страна: чете се (свободна, допираща се); дясна: (допираща се, свободна). Обърната — когато лявата стойност е по-голямата.
  const leftValue = end === 'left' ? free : endValue
  const flipped = low !== high && leftValue === high
  return {
    tiles: [...chain.tiles.map((entry) => ({ ...entry })), { tile, side: end, flipped }],
    ends: end === 'left' ? { left: free, right: chain.ends.right } : { left: chain.ends.left, right: free },
  }
}

function buildLine(entries: readonly DominoChainTile[]): DominoLineTile[] {
  const lefts: DominoLineTile[] = []
  const rights: DominoLineTile[] = []
  let root: DominoLineTile | null = null
  for (const entry of entries) {
    const { low, high } = getDominoTile(entry.tile)
    const item: DominoLineTile = { tile: entry.tile, left: entry.flipped ? high : low, right: entry.flipped ? low : high }
    if (entry.side === 'root') root = item
    else if (entry.side === 'left') lefts.push(item)
    else rights.push(item)
  }
  // Първата поставена вляво е най-близо до root, последната — най-вляво.
  return [...lefts.reverse(), ...(root === null ? [] : [root]), ...rights]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPip(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= DOMINO_MAX_PIPS && !Object.is(value, -0)
}

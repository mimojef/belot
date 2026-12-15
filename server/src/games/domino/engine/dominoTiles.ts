// Домино — комплектът плочки (чиста логика; без зависимости от други игри, базата или сървъра).
//
// Стандартен комплект „двойно шест“: 28 уникални плочки със стойности 0..6, общ сбор 168, точно 7 двойни.
// Плочката е НЕПОДРЕДЕНА двойка: 2:6 и 6:2 са една и съща плочка. Ориентацията при поставяне
// не е част от идентичността — тя е свойство на мястото във веригата (виж dominoChain.ts).
//
// Идентификаторът е стабилно число 0..27. Той се записва в snapshot-и, затова номерацията
// НЕ СЕ ПРОМЕНЯ (златна таблица в check:domino-engine-stage1a). Номерация: по-малката стойност
// е по-старша, после по-голямата:
//   0:0=0  0:1=1  0:2=2  0:3=3  0:4=4  0:5=5  0:6=6
//   1:1=7  1:2=8  1:3=9  1:4=10 1:5=11 1:6=12
//   2:2=13 2:3=14 2:4=15 2:5=16 2:6=17
//   3:3=18 3:4=19 3:5=20 3:6=21
//   4:4=22 4:5=23 4:6=24
//   5:5=25 5:6=26
//   6:6=27

export const DOMINO_MAX_PIPS = 6
export const DOMINO_TILE_COUNT = 28
export const DOMINO_DOUBLE_COUNT = 7
export const DOMINO_TOTAL_PIPS = 168

/**
 * Грешка на двигателя. Съобщенията съдържат идентификатори на плочки — само за сървърни логове и тестове;
 * никога не се изпращат на клиент (скритата информация се разкрива само през защитения изглед на играча).
 *  - 'invalid-input'      — неправилно извикване / невалиден или повреден вход;
 *  - 'illegal-move'       — валиден вход, но ходът противоречи на правилата;
 *  - 'invariant-violation' — нарушен игров инвариант (повредено състояние).
 */
export type DominoEngineErrorCode = 'invalid-input' | 'illegal-move' | 'invariant-violation'

export class DominoEngineError extends Error {
  constructor(readonly code: DominoEngineErrorCode, message: string) {
    super(message)
    this.name = 'DominoEngineError'
  }
}

export type DominoViolationCode =
  | 'structure'
  | 'tile-id'
  | 'tile-duplicate'
  | 'tile-missing'
  | 'boneyard-slot'
  | 'chain-structure'
  | 'chain-root'
  | 'chain-orientation'
  | 'chain-adjacency'
  | 'chain-ends'

/** Едно нарушение на инвариант (за диагностика и мутационни тестове). */
export type DominoViolation = { code: DominoViolationCode; message: string }

export type DominoTile = { readonly id: number; readonly low: number; readonly high: number }

const tiles: DominoTile[] = []
// Индекс low*7+high (и симетричния high*7+low) → идентификатор.
const idByValues: number[] = new Array<number>((DOMINO_MAX_PIPS + 1) ** 2).fill(-1)
for (let low = 0; low <= DOMINO_MAX_PIPS; low += 1) {
  for (let high = low; high <= DOMINO_MAX_PIPS; high += 1) {
    const id = tiles.length
    tiles.push(Object.freeze({ id, low, high }))
    idByValues[low * (DOMINO_MAX_PIPS + 1) + high] = id
    idByValues[high * (DOMINO_MAX_PIPS + 1) + low] = id
  }
}

export const DOMINO_TILES: readonly DominoTile[] = Object.freeze(tiles)
export const DOMINO_TILE_IDS: readonly number[] = Object.freeze(tiles.map((tile) => tile.id))

// Самопроверка при зареждане: повреден комплект спира сървъра веднага, а не в средата на мач.
{
  const sum = tiles.reduce((total, tile) => total + tile.low + tile.high, 0)
  const doubles = tiles.filter((tile) => tile.low === tile.high).length
  if (tiles.length !== DOMINO_TILE_COUNT || sum !== DOMINO_TOTAL_PIPS || doubles !== DOMINO_DOUBLE_COUNT || idByValues.some((id) => id < 0)) {
    throw new Error('Domino tile set is corrupted')
  }
}

/** Валиден идентификатор: цяло число 0..27 (без -0, NaN, дроби и низове). */
export function isDominoTileId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < DOMINO_TILE_COUNT && !Object.is(value, -0)
}

export function assertDominoTileId(value: unknown, label = 'tile'): asserts value is number {
  if (!isDominoTileId(value)) throw new DominoEngineError('invalid-input', `${label}: expected an integer tile id in [0, ${DOMINO_TILE_COUNT - 1}], got ${describe(value)}`)
}

export function getDominoTile(id: number): DominoTile {
  assertDominoTileId(id)
  return tiles[id]!
}

/** Плочката по двете стойности; редът няма значение (2,6 и 6,2 дават една и съща плочка). */
export function dominoTileIdFromValues(a: number, b: number): number {
  if (!isPipValue(a) || !isPipValue(b)) throw new DominoEngineError('invalid-input', `tile values: expected integers in [0, ${DOMINO_MAX_PIPS}], got ${describe(a)} and ${describe(b)}`)
  return idByValues[a * (DOMINO_MAX_PIPS + 1) + b]!
}

export function isDominoDouble(id: number): boolean {
  const tile = getDominoTile(id)
  return tile.low === tile.high
}

export function dominoTilePipSum(id: number): number {
  const tile = getDominoTile(id)
  return tile.low + tile.high
}

export function dominoTileHasValue(id: number, value: number): boolean {
  const tile = getDominoTile(id)
  return tile.low === value || tile.high === value
}

/** Стойността от другата страна на плочката, когато едната е `value` (за двойна — същата). */
export function dominoTileOtherValue(id: number, value: number): number {
  const tile = getDominoTile(id)
  if (tile.low === value) return tile.high
  if (tile.high === value) return tile.low
  throw new DominoEngineError('invalid-input', `tile ${id} has no side with value ${describe(value)}`)
}

/** Сборът на точките на списък плочки (всички трябва да са валидни). */
export function dominoPipSum(ids: readonly number[]): number {
  let total = 0
  for (const id of ids) total += dominoTilePipSum(id)
  return total
}

/**
 * Списък от валидни, уникални идентификатори (ръка, колода). Не проверява колко са.
 * Таванът от 28 пази от гигантски повредени масиви.
 */
export function assertDominoTileIdList(ids: unknown, label: string): asserts ids is readonly number[] {
  if (!Array.isArray(ids)) throw new DominoEngineError('invalid-input', `${label}: expected an array`)
  if (ids.length > DOMINO_TILE_COUNT) throw new DominoEngineError('invalid-input', `${label}: more than ${DOMINO_TILE_COUNT} tiles`)
  const seen = new Set<number>()
  for (let index = 0; index < ids.length; index += 1) {
    // Дупки в масив (sparse) се четат като undefined и се отказват тук.
    const id: unknown = ids[index]
    assertDominoTileId(id, `${label}[${index}]`)
    if (seen.has(id)) throw new DominoEngineError('invalid-input', `${label}: tile ${id} appears twice`)
    seen.add(id)
  }
}

function isPipValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= DOMINO_MAX_PIPS && !Object.is(value, -0)
}

function describe(value: unknown): string {
  if (typeof value === 'string') return `string(${value.length})`
  if (typeof value === 'number') return String(value)
  if (value === null) return 'null'
  return typeof value
}

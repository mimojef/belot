// Домино — геометрия на веригата за игровото поле (Етап 7Б): змиевидна верига с 90° завои, двойните — напряко, автоматично центриране и мащабиране. ЧИСТ модул (без DOM).
//
// Входът е логическата верига от сървъра (`chain.tiles` в реда на поставяне; страни root/left/right; `flipped`), изходът — правоъгълници в „единици“ (дебелината на плочката = 1, дължината = 2;
// x надясно, y надолу). Решенията за завоите зависят САМО от поставените до момента плочки (по реда на поставяне) → при добавяне на нови плочки старите НЕ се местят (при същите параметри).
//
// Модел (както в макета): ръката на веригата е път от клетки; всяка плочка заема две съседни клетки по права; между плочките има един съседен ход.
//   • Хоризонтален ред → завой надолу/нагоре (десният ръкав слиза, левият се качва) с ЕДНА вертикална плочка → нов хоризонтален ред в обратна посока (ред през 3 единици) — „змия“.
//   • Първият завой: нова плочка точно под свободната половина на последната (тип 1); вторият: нова плочка под вертикалната, обърната настрани (тип 2) — както в макета.
//   • Двойна плочка се поставя НАПРЯКО (дебелина 1 по пътя, дължина 2 напряко), центрирана върху оста; завой веднага след двойна или върху двойна не се прави (върху нея веригата продължава право).
//   • Ако кандидатът се пресича с вече поставена плочка, пробва се другата възможност (завой/право); пресичането е крайна резервна възможност (проверява се от тестовете — не се случва).
// Мащабът е независим от ръката: само от веригата и размера на мястото. `chooseDominoLayout` избира броя плочки на ред така, че единицата да е най-голяма (с хистерезис — без скокове).

export type DominoLayoutTile = {
  /** Индекс в `chain.tiles` (редът на поставяне). */
  index: number
  tile: number
  side: 'root' | 'left' | 'right'
  /** Правоъгълник в единици (горен ляв ъгъл). */
  x: number
  y: number
  w: number
  h: number
  orient: 'h' | 'v'
  /** Стойностите на първата (лява/горна) и втората (дясна/долна) половина така, както се рисуват. */
  first: number
  second: number
  double: boolean
}

export type DominoLayoutEnd = {
  /** Център на свободната половина на крайната плочка (единици). */
  x: number
  y: number
  /** Посока на ръкава (единичен вектор). */
  dx: number
  dy: number
  /** Стойността на свободния край. */
  value: number
}

export type DominoChainLayout = {
  tiles: DominoLayoutTile[]
  ends: { left: DominoLayoutEnd; right: DominoLayoutEnd } | null
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
  /** Колко плочки са се наложили с пресичане (резервен случай; в тестовете винаги 0). */
  overlaps: number
  rowTiles: number
}

export type DominoLayoutInput = {
  tiles: ReadonlyArray<{ tile: number; side: 'root' | 'left' | 'right'; flipped: boolean }>
  ends: { left: number; right: number } | null
}

type Vec = { x: number; y: number }
type Arm = { q: Vec; d: Vec; segTiles: number; segIndex: number; lastDouble: boolean; vert: 1 | -1; hDir: Vec; value: number }
type Rect = { x: number; y: number; w: number; h: number }

const EPS = 1e-6

/** Стойностите (малка, голяма) на плочка 0..27 (комплект „двойно шест“: 0:0, 0:1 … 6:6 — номерацията е златна таблица на двигателя). */
const TILE_VALUES: ReadonlyArray<readonly [number, number]> = (() => {
  const values: Array<readonly [number, number]> = []
  for (let low = 0; low <= 6; low += 1) for (let high = low; high <= 6; high += 1) values.push([low, high] as const)
  return values
})()

export function dominoTileValues(id: number): { low: number; high: number } {
  const entry = TILE_VALUES[id]
  if (entry === undefined) throw new RangeError(`invalid domino tile id: ${String(id)}`)
  return { low: entry[0], high: entry[1] }
}

export function isDominoDoubleTile(id: number): boolean {
  const { low, high } = dominoTileValues(id)
  return low === high
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w - EPS && b.x < a.x + a.w - EPS && a.y < b.y + b.h - EPS && b.y < a.y + a.h - EPS
}

function rectOf(center: Vec, along: Vec, alongLength: number, acrossLength: number): Rect {
  const horizontal = along.x !== 0
  const w = horizontal ? alongLength : acrossLength
  const h = horizontal ? acrossLength : alongLength
  return { x: center.x - w / 2, y: center.y - h / 2, w, h }
}

const add = (a: Vec, b: Vec, k = 1): Vec => ({ x: a.x + b.x * k, y: a.y + b.y * k })

type Candidate = { rect: Rect; arm: Arm; first: number; second: number; orient: 'h' | 'v'; kind: 'straight' | 'turn' }

/** Подрежда стойностите на половините според посоката на плочката (първа половина = лява/горна). */
function halves(dirAlong: Vec, near: number, far: number): { first: number; second: number } {
  const positive = dirAlong.x > 0 || dirAlong.y > 0
  return positive ? { first: near, second: far } : { first: far, second: near }
}

function candidatesFor(arm: Arm, near: number, far: number, double: boolean, limits: { first: number; other: number }): Candidate[] {
  const out: Candidate[] = []
  const vertical = arm.d.y !== 0
  const limit = vertical ? 1 : arm.segIndex === 0 ? limits.first : limits.other
  const due = arm.segTiles >= limit && !arm.lastDouble

  const straight = (): Candidate => {
    if (double) {
      const f = add(arm.q, arm.d)
      return {
        rect: rectOf(f, arm.d, 1, 2),
        arm: { ...arm, q: f, segTiles: arm.segTiles + 1, lastDouble: true },
        first: near, second: near, orient: vertical ? 'h' : 'v', kind: 'straight',
      }
    }
    const f = add(arm.q, arm.d)
    const s = add(f, arm.d)
    const h = halves(arm.d, near, far)
    return {
      rect: rectOf({ x: (f.x + s.x) / 2, y: (f.y + s.y) / 2 }, arm.d, 2, 1),
      arm: { ...arm, q: s, segTiles: arm.segTiles + 1, lastDouble: false },
      first: h.first, second: h.second, orient: vertical ? 'v' : 'h', kind: 'straight',
    }
  }
  const turn = (): Candidate | null => {
    if (double || arm.lastDouble) return null
    if (!vertical) {
      // Тип 1: веднага под/над свободната половина (вертикална плочка).
      const nd: Vec = { x: 0, y: arm.vert }
      const f = add(arm.q, nd)
      const s = add(f, nd)
      const h = halves(nd, near, far)
      return {
        rect: rectOf({ x: (f.x + s.x) / 2, y: (f.y + s.y) / 2 }, nd, 2, 1),
        arm: { ...arm, q: s, d: nd, segTiles: 1, segIndex: arm.segIndex + 1, lastDouble: false },
        first: h.first, second: h.second, orient: 'v', kind: 'turn',
      }
    }
    // Тип 2: една клетка още по вертикалата, после настрани в обратна на предишния ред посока.
    const nd: Vec = { x: -arm.hDir.x, y: 0 }
    const f = add(arm.q, arm.d)
    const s = add(f, nd)
    const h = halves(nd, near, far)
    return {
      rect: rectOf({ x: (f.x + s.x) / 2, y: (f.y + s.y) / 2 }, nd, 2, 1),
      arm: { ...arm, q: s, d: nd, hDir: nd, segTiles: 1, segIndex: arm.segIndex + 1, lastDouble: false },
      first: h.first, second: h.second, orient: 'h', kind: 'turn',
    }
  }
  const s = straight()
  const t = turn()
  if (due && t !== null) out.push(t, s)
  else out.push(s)
  if (!due && t !== null) out.push(t)
  return out
}

/** Подрежда плочките на веригата. Чиста функция; не хвърля за валидна верига. `rowTiles` — желан брой плочки на хоризонтален ред (≥ 3). */
export function layoutDominoChain(chain: DominoLayoutInput, options: { rowTiles?: number } = {}): DominoChainLayout {
  const rowTiles = Math.max(3, Math.min(13, Math.trunc(options.rowTiles ?? 7)))
  const limits = { first: Math.max(1, Math.floor((rowTiles - 1) / 2)), other: rowTiles }
  const placed: DominoLayoutTile[] = []
  let overlapCount = 0
  let right: Arm | null = null
  let left: Arm | null = null

  for (const [index, entry] of chain.tiles.entries()) {
    const { low, high } = dominoTileValues(entry.tile)
    const double = low === high
    const lineLeft = entry.flipped ? high : low
    const lineRight = entry.flipped ? low : high
    if (entry.side === 'root') {
      const rect: Rect = double ? { x: -0.5, y: -1, w: 1, h: 2 } : { x: -1, y: -0.5, w: 2, h: 1 }
      placed.push({ index, tile: entry.tile, side: 'root', ...rect, orient: double ? 'v' : 'h', first: lineLeft, second: lineRight, double })
      // Двойният корен е напряко: ръкавите тръгват от по-близките му ръбове; той не блокира завой (завоят е най-рано след първите плочки на ръкава).
      right = { q: { x: double ? 0 : 0.5, y: 0 }, d: { x: 1, y: 0 }, segTiles: 0, segIndex: 0, lastDouble: false, vert: 1, hDir: { x: 1, y: 0 }, value: lineRight }
      left = { q: { x: double ? 0 : -0.5, y: 0 }, d: { x: -1, y: 0 }, segTiles: 0, segIndex: 0, lastDouble: false, vert: -1, hDir: { x: -1, y: 0 }, value: lineLeft }
      continue
    }
    const arm = entry.side === 'right' ? right : left
    if (arm === null) continue
    // Близка (към корена) и далечна (свободна) стойност: десен ръкав — лявата стойност докосва; ляв — дясната.
    const near = entry.side === 'right' ? lineLeft : lineRight
    const far = entry.side === 'right' ? lineRight : lineLeft
    const options2 = candidatesFor(arm, near, far, double, limits)
    let chosen = options2.find((candidate) => placed.every((other) => !overlaps(candidate.rect, other)))
    if (chosen === undefined) { chosen = options2[0]!; overlapCount += 1 }
    placed.push({ index, tile: entry.tile, side: entry.side, ...chosen.rect, orient: chosen.orient, first: chosen.first, second: chosen.second, double })
    const next: Arm = { ...chosen.arm, value: far }
    if (entry.side === 'right') right = next
    else left = next
  }

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const tile of placed) {
    minX = Math.min(minX, tile.x)
    minY = Math.min(minY, tile.y)
    maxX = Math.max(maxX, tile.x + tile.w)
    maxY = Math.max(maxY, tile.y + tile.h)
  }
  if (placed.length === 0) { minX = -1; maxX = 1; minY = -0.5; maxY = 0.5 }
  const ends = right !== null && left !== null
    ? {
        left: { x: left.q.x, y: left.q.y, dx: left.d.x, dy: left.d.y, value: left.value },
        right: { x: right.q.x, y: right.q.y, dx: right.d.x, dy: right.d.y, value: right.value },
      }
    : null
  return { tiles: placed, ends, bounds: { minX, minY, maxX, maxY }, overlaps: overlapCount, rowTiles }
}

/** Има ли пресичане между плочките (само за проверки). */
export function dominoLayoutHasOverlap(layout: DominoChainLayout): boolean {
  for (let i = 0; i < layout.tiles.length; i += 1) for (let j = i + 1; j < layout.tiles.length; j += 1) if (overlaps(layout.tiles[i]!, layout.tiles[j]!)) return true
  return false
}

export type DominoFit = { unit: number; offsetX: number; offsetY: number }
export type DominoFitOptions = {
  /** Вътрешен отстъп от краищата на мястото (px). */
  padding: number
  /** Най-голяма дебелина на плочка (px на единица). */
  maxUnit: number
  /** Най-малка дебелина (px) — под нея не се свива (при преливане мястото се заема изцяло). */
  minUnit?: number
  /** Запазва място за маркерите на краищата (избор на край). */
  endMarkers?: boolean
}

function boundsWithMarkers(layout: DominoChainLayout, markers: boolean): DominoChainLayout['bounds'] {
  const b = { ...layout.bounds }
  if (markers && layout.ends !== null) {
    for (const end of [layout.ends.left, layout.ends.right]) {
      b.minX = Math.min(b.minX, end.x + end.dx * 1.1 - 0.55)
      b.maxX = Math.max(b.maxX, end.x + end.dx * 1.1 + 0.55)
      b.minY = Math.min(b.minY, end.y + end.dy * 1.1 - 0.55)
      b.maxY = Math.max(b.maxY, end.y + end.dy * 1.1 + 0.55)
    }
  }
  return b
}

/** Мащаб и отместване така, че цялата верига да е видима и центрирана в мястото `width × height` (px). */
export function fitDominoLayout(layout: DominoChainLayout, container: { width: number; height: number }, options: DominoFitOptions): DominoFit {
  const b = boundsWithMarkers(layout, options.endMarkers === true)
  const bw = Math.max(1e-6, b.maxX - b.minX)
  const bh = Math.max(1e-6, b.maxY - b.minY)
  const availW = Math.max(1, container.width - 2 * options.padding)
  const availH = Math.max(1, container.height - 2 * options.padding)
  const fitted = Math.min(availW / bw, availH / bh)
  const unit = Math.max(options.minUnit ?? 1, Math.min(options.maxUnit, fitted))
  return { unit, offsetX: (container.width - bw * unit) / 2 - b.minX * unit, offsetY: (container.height - bh * unit) / 2 - b.minY * unit }
}

export type DominoLayoutChoice = { layout: DominoChainLayout; fit: DominoFit }

/**
 * Избира броя плочки на ред така, че единицата да е най-голяма за даденото място; `previousRowTiles` се пази, докато не е с над ~12 % по-лош (без скокове на веригата).
 */
export function chooseDominoLayout(chain: DominoLayoutInput, container: { width: number; height: number }, options: DominoFitOptions & { previousRowTiles?: number | null }): DominoLayoutChoice {
  let best: DominoLayoutChoice | null = null
  let previous: DominoLayoutChoice | null = null
  for (let rowTiles = 3; rowTiles <= 11; rowTiles += 1) {
    const layout = layoutDominoChain(chain, { rowTiles })
    const fit = fitDominoLayout(layout, container, options)
    const choice = { layout, fit }
    if (best === null || fit.unit > best.fit.unit + 1e-9) best = choice
    if (rowTiles === options.previousRowTiles) previous = choice
  }
  if (previous !== null && best !== null && previous.fit.unit >= best.fit.unit * 0.88) return previous
  return best!
}

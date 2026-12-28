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
export function layoutDominoChain(chain: DominoLayoutInput, options: { rowTiles?: number; firstTiles?: number; flip?: boolean } = {}): DominoChainLayout {
  const rowTiles = Math.max(3, Math.min(13, Math.trunc(options.rowTiles ?? 7)))
  const firstTiles = options.firstTiles === undefined ? Math.floor((rowTiles - 1) / 2) : Math.trunc(options.firstTiles)
  const limits = { first: Math.max(1, Math.min(rowTiles, firstTiles)), other: rowTiles }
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
      right = { q: { x: double ? 0 : 0.5, y: 0 }, d: { x: 1, y: 0 }, segTiles: 0, segIndex: 0, lastDouble: false, vert: options.flip === true ? -1 : 1, hDir: { x: 1, y: 0 }, value: lineRight }
      left = { q: { x: double ? 0 : -0.5, y: 0 }, d: { x: -1, y: 0 }, segTiles: 0, segIndex: 0, lastDouble: false, vert: options.flip === true ? 1 : -1, hDir: { x: -1, y: 0 }, value: lineLeft }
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

// ── Разположение по реалното свободно място (телефон в портрет) ──
//
// Правоъгълникът „между страничните панели“ хвърля на вятъра място: панелите заемат само част от височината, а под тях и над тях мястото е свободно. Тук веригата се разполага в цялата маса,
// като се избягват САМО реалните препятствия (места на играчите, скоринг табло, бутони). Подредбата е същата змия с 90° завои и напряко поставени двойни; избира се най-голямата плочка, при която
// нито една плочка (и никой маркер за избор на край) не пада върху препятствие или извън масата. Редът на плочките не зависи от размера на мястото — старите плочки не се местят, докато изборът
// на подредба (`key`) остава същият (хистерезис).

export type DominoPxRect = { left: number; top: number; right: number; bottom: number }

export type DominoPlacementOptions = {
  /** Областта (px), в която трябва да е цялата верига, вкл. маркерите за избор на край; подава се с вече направен вътрешен отстъп. */
  region: DominoPxRect
  /** Зони, в които не бива да пада плочка или маркер (места на играчите, скоринг табло, бутони). */
  obstacles: readonly DominoPxRect[]
  /** Най-малко разстояние (px) между плочка/маркер и зона. */
  gap: number
  /** Най-голяма дебелина на плочка (px на единица). */
  maxUnit: number
  /** Най-малка дебелина (px); ако веригата не се побира дори с нея, резултатът е `null`. */
  minUnit: number
  /** Запазва място за маркерите на краищата (избор на край). */
  endMarkers: boolean
  /** Ключът на предишното разположение — пази се, докато не е с над ~6 % по-лошо от най-доброто. */
  previousKey: string | null
}

export type DominoPlacement = DominoLayoutChoice & { key: string }

/** Разширена със `gap` зона: [left, top, right, bottom]. */
type PlacementZone = readonly [number, number, number, number]

/** Само зоните, които реално могат да пречат: пресичащите областта; вложените в друга зона (напр. бутон в колоната с бутони) се изхвърлят — проверката е пропорционална на броя им. */
function activePlacementZones(options: DominoPlacementOptions): PlacementZone[] {
  const { region, gap } = options
  const inflated = options.obstacles
    .map((zone): PlacementZone => [zone.left - gap, zone.top - gap, zone.right + gap, zone.bottom + gap])
    .filter((zone) => zone[2] > region.left + EPS && zone[0] < region.right - EPS && zone[3] > region.top + EPS && zone[1] < region.bottom - EPS)
  const area = (zone: PlacementZone): number => (zone[2] - zone[0]) * (zone[3] - zone[1])
  return inflated.filter((zone, index) => !inflated.some((other, otherIndex) => otherIndex !== index
    && other[0] <= zone[0] + EPS && other[1] <= zone[1] + EPS && other[2] >= zone[2] - EPS && other[3] >= zone[3] - EPS
    && (area(other) > area(zone) + EPS || otherIndex < index)))
}

type PlacementShape = {
  keys: string[]
  layout: DominoChainLayout
  /** Плочките и центровете на маркерите (единици, в координатите на подредбата). */
  tiles: ReadonlyArray<Rect>
  markers: ReadonlyArray<Vec>
}

const PLACEMENT_HYSTERESIS = 0.94
const PLACEMENT_AXIS_CAP = 30

function placementShapes(chain: DominoLayoutInput): PlacementShape[] {
  const bySignature = new Map<string, PlacementShape>()
  const shapes: PlacementShape[] = []
  for (let rowTiles = 3; rowTiles <= 11; rowTiles += 1) {
    for (let firstTiles = 1; firstTiles <= Math.min(rowTiles, 6); firstTiles += 1) for (const flip of [false, true]) {
      const layout = layoutDominoChain(chain, { rowTiles, firstTiles, flip })
      if (layout.overlaps > 0) continue
      const signature = `${layout.tiles.map((tile) => `${tile.x},${tile.y},${tile.w},${tile.h}`).join(';')}|${layout.ends === null ? '' : `${layout.ends.left.x},${layout.ends.left.y},${layout.ends.right.x},${layout.ends.right.y}`}`
      const key = `${rowTiles}:${firstTiles}${flip ? ":f" : ""}`
      const known = bySignature.get(signature)
      if (known !== undefined) { known.keys.push(key); continue }
      const markers: Vec[] = []
      if (layout.ends !== null) for (const end of [layout.ends.left, layout.ends.right]) markers.push({ x: end.x + end.dx, y: end.y + end.dy })
      const shape: PlacementShape = { keys: [key], layout, tiles: layout.tiles.map((tile) => ({ x: tile.x, y: tile.y, w: tile.w, h: tile.h })), markers }
      bySignature.set(signature, shape)
      shapes.push(shape)
    }
  }
  return shapes
}

/** Позиции по оста X: краищата и до `PLACEMENT_AXIS_CAP` равни стъпки (≥ 3 px); `extra` (идеалната позиция) се добавя точно. */
function axisPositions(min: number, max: number, extra: number | null): number[] {
  if (max - min < 1e-6) return [min]
  const steps = Math.min(PLACEMENT_AXIS_CAP, Math.max(1, Math.ceil((max - min) / 3)))
  const out: number[] = []
  for (let i = 0; i <= steps; i += 1) out.push(min + ((max - min) * i) / steps)
  if (extra !== null && extra > min && extra < max) out.push(extra)
  return out
}

/**
 * Отместване (px) на подредбата, при което цялата верига е вътре в областта и извън препятствията, или `null`. По X се пробват позиции на равни стъпки; по Y е ТОЧНО: за всяка позиция по X плочките
 * и препятствията, с които се застъпват по ширина, определят забранени интервали на отместването по Y — свободните места са между тях. При `centered` — най-близкото до центъра на областта.
 */
function findPlacementOffset(shape: PlacementShape, unit: number, options: DominoPlacementOptions, zones: readonly PlacementZone[], centered: boolean): { offsetX: number; offsetY: number } | null {
  const { region } = options
  const markerSize = Math.max(Math.round(unit * 1.1), 40)
  const half = markerSize / 2
  // Правоъгълници (px) при отместване 0: плочки, после маркери.
  const rects: number[] = []
  for (const tile of shape.tiles) rects.push(tile.x * unit, tile.y * unit, (tile.x + tile.w) * unit, (tile.y + tile.h) * unit)
  if (options.endMarkers) for (const marker of shape.markers) rects.push(marker.x * unit - half, marker.y * unit - half, marker.x * unit + half, marker.y * unit + half)
  const count = rects.length / 4
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (let i = 0; i < count; i += 1) {
    minX = Math.min(minX, rects[i * 4]!)
    minY = Math.min(minY, rects[i * 4 + 1]!)
    maxX = Math.max(maxX, rects[i * 4 + 2]!)
    maxY = Math.max(maxY, rects[i * 4 + 3]!)
  }
  const xMin = region.left - minX
  const xMax = region.right - maxX
  const yMin = region.top - minY
  const yMax = region.bottom - maxY
  if (xMin > xMax + 1e-6 || yMin > yMax + 1e-6) return null
  const idealX = (region.left + region.right) / 2 - (minX + maxX) / 2
  const idealY = (region.top + region.bottom) / 2 - (minY + maxY) / 2
  const xs = axisPositions(xMin, Math.max(xMin, xMax), centered ? Math.min(Math.max(idealX, xMin), xMax) : null)
  let best: { offsetX: number; offsetY: number } | null = null
  let bestDistance = Infinity
  const forbidden: Array<[number, number]> = []
  for (const offsetX of xs) {
    forbidden.length = 0
    for (let i = 0; i < count; i += 1) {
      const left = rects[i * 4]! + offsetX
      const right = rects[i * 4 + 2]! + offsetX
      for (const zone of zones) if (left < zone[2] - EPS && right > zone[0] + EPS) forbidden.push([zone[1] - rects[i * 4 + 3]!, zone[3] - rects[i * 4 + 1]!])
    }
    forbidden.sort((a, b) => a[0] - b[0])
    // Свободните отмествания по Y: [yMin, yMax] без отворените интервали (lo, hi).
    let cursor = yMin
    let bestY: number | null = null
    const consider = (lo: number, hi: number): void => {
      const y = centered ? Math.min(Math.max(idealY, lo), hi) : lo
      if (bestY === null || Math.abs(y - idealY) < Math.abs(bestY - idealY)) bestY = y
    }
    for (const [lo, hi] of forbidden) {
      if (cursor > yMax + EPS) break
      if (lo >= cursor - EPS) { consider(cursor, Math.min(lo, yMax)); cursor = Math.max(cursor, hi) }
      else if (hi > cursor) cursor = hi
      if (!centered && bestY !== null) break
    }
    if (cursor <= yMax + EPS && (centered || bestY === null)) consider(cursor, yMax)
    if (bestY === null) continue
    if (!centered) return { offsetX, offsetY: bestY }
    const distance = (offsetX - idealX) ** 2 + (bestY - idealY) ** 2
    if (distance < bestDistance) { bestDistance = distance; best = { offsetX, offsetY: bestY } }
  }
  return best
}

/** Горна граница на дебелината по размера на областта (без препятствията и маркерите). */
function placementUpperBound(shape: PlacementShape, options: DominoPlacementOptions): number {
  const { region } = options
  const b = shape.layout.bounds
  return Math.min((region.right - region.left) / Math.max(1e-6, b.maxX - b.minX), (region.bottom - region.top) / Math.max(1e-6, b.maxY - b.minY))
}

/** Най-голямата (неограничена отгоре) дебелина на плочка, при която подредбата се побира; не по-малка от `floor`, иначе `null` (не може да надмине `floor`). */
function largestPlacementUnit(shape: PlacementShape, options: DominoPlacementOptions, zones: readonly PlacementZone[], floor: number, upper: number): number | null {
  let lo = Math.max(options.minUnit, floor)
  if (upper < lo - 1e-9) return null
  if (findPlacementOffset(shape, upper, options, zones, false) !== null) return upper
  if (findPlacementOffset(shape, lo, options, zones, false) === null) return null
  let hi = upper
  for (let i = 0; i < 10; i += 1) {
    const mid = (lo + hi) / 2
    if (findPlacementOffset(shape, mid, options, zones, false) !== null) lo = mid
    else hi = mid
  }
  return lo
}

/**
 * Избира подредба (брой плочки на първия и на следващите редове), мащаб и място така, че плочките да са най-големи при условие, че нищо не излиза извън областта и не пада върху препятствие.
 * Връща `null`, ако веригата не се побира дори с `minUnit` (викащият ползва стария правоъгълен начин).
 */
export function chooseDominoPlacement(chain: DominoLayoutInput, options: DominoPlacementOptions): DominoPlacement | null {
  // Първо подредбите с най-голяма горна граница: щом най-добрата вече е над границата на останалите, те се пропускат без проверка (освен предишната — тя се оценява винаги).
  const zones = activePlacementZones(options)
  const ranked = placementShapes(chain).map((shape) => ({ shape, upper: placementUpperBound(shape, options) })).sort((a, b) => b.upper - a.upper)
  let best: { shape: PlacementShape; free: number } | null = null
  let previous: { shape: PlacementShape; free: number } | null = null
  for (const { shape, upper } of ranked) {
    const isPrevious = options.previousKey !== null && shape.keys.includes(options.previousKey)
    if (!isPrevious && best !== null && upper <= best.free + 1e-9) continue
    const free = largestPlacementUnit(shape, options, zones, isPrevious ? options.minUnit : Math.max(options.minUnit, best === null ? 0 : best.free), upper)
    if (free === null) continue
    if (isPrevious) previous = { shape, free }
    if (best === null || free > best.free + 1e-9) best = { shape, free }
  }
  if (best === null) return null
  // Предишната подредба се пази, докато реалната дебелина не е осезаемо по-лоша (без скокове на веригата при всяка нова плочка).
  const effective = (free: number): number => Math.min(options.maxUnit, free)
  const chosen = previous !== null && effective(previous.free) >= effective(best.free) * PLACEMENT_HYSTERESIS ? previous : best
  const unit = Math.max(options.minUnit, effective(chosen.free))
  const offset = findPlacementOffset(chosen.shape, unit, options, zones, true) ?? findPlacementOffset(chosen.shape, unit, options, zones, false)
  if (offset === null) return null
  return { layout: chosen.shape.layout, fit: { unit, offsetX: offset.offsetX, offsetY: offset.offsetY }, key: chosen.shape.keys.includes(options.previousKey ?? '') ? options.previousKey! : chosen.shape.keys[0]! }
}

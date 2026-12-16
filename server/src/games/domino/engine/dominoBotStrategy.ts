// Домино — ПРОДУКТОВА СТРАТЕГИЯ на заместващия бот (чиста логика; Етап 3Д).
//
// Една обща стратегия за всички заместващи ботове (без нива на трудност). Решава САМО по защитения изглед
// на собственото място (`DominoRoundView`): собствените плочки, публичната верига и краищата ѝ, разрешените
// действия, броя плочки на останалите и броя в купчината. Никога не получава: цялото състояние, чужди ръце,
// стойности на плочките в купчината, връзката slotId → плочка, разбъркването, `botSeed`, бъдещи раздавания.
// Затова ботът няма никакво информационно предимство пред човек на същата маса.
//
// Решението е ДЕТЕРМИНИРАНО: един и същ изглед → едно и също решение, без случайност, часовник, състояние
// между извикванията или история. Входът не се променя (ръката не се сортира; работи се с битови маски).
// Сложността е строго ограничена: най-много ~30 хода × (28 плочки + 3 противника × 7 стъпки) — без рекурсия,
// без симулации и без обхождане на бъдещи игри.
//
// ОЦЕНКА НА ХОД (по-голямата е по-добра; точното сумиране е в `scoreDominoBotMove`):
//
//   score = WIN·[ръката е празна]                 А. незабавна победа е с най-висок приоритет
//         + PIPS·(1 + THREAT_PIPS·threat)·pips(плочка)   Б. освобождава се тежка плочка (по-малко точки в ръка)
//         + MOBILITY·playable(ръка след хода)     В. колко от останалите плочки може да се поставят веднага
//         − STUCK·[playable == 0]                 В. ръка без нито един ход след този (теглене / пас)
//         + BLOCK·(1 + THREAT_BLOCK·threat)·Σ P(противник няма ход)   Д. краищата, на които противникът най-вероятно няма ход
//         − STRAND·(двойни без достъп)            Г. двойна, която не може да се играе на нито един бъдещ край
//         + DOUBLE·[плочката е двойна]            Г. умерена преференция към двойните, но не безусловна
//
//   threat (Д) = растящ множител, когато някой противник има малко плочки (публичен брой).
//   P(противник няма ход) = хипергеометрична вероятност никоя от неговите k плочки (случайно подмножество на
//   невидимите плочки) да не носи нито една от стойностите на краищата — изчислена от публични данни.
//
// Равенство: първа по (плочка, край) в канонична наредба — независимо от наредбата в ръката и в разрешените ходове.
// Теглене: само когато няма разрешено поставяне и купчината не е празна; позицията се избира непрозрачно
// (най-малкият slotId по низово сравнение) — той не носи информация за плочката.

import type { DominoBotDecision } from './dominoMatchBot.js'
import type { DominoPlacementEnd } from './dominoChain.js'
import type { DominoRoundView } from './dominoRoundView.js'
import { DOMINO_MAX_PIPS, DOMINO_TILE_COUNT, DominoEngineError, getDominoTile } from './dominoTiles.js'

/**
 * Теглата на оценката. Подбрани офлайн с покоординатно търсене върху симулации на отделни рундове срещу резервния ход (семена, различни от докладваните
 * в проверката check:domino-engine-stage3e); подробности — docs/domino-architecture.md, раздел 22. Единицата е „точка от оценката“, не точка от играта.
 */
export const DOMINO_BOT_WEIGHTS = Object.freeze({
  win: 1_000_000,
  pips: 0.5,
  threatPips: 1,
  mobility: 1,
  stuck: 3,
  block: 16,
  threatBlock: 1,
  strand: 4,
  double: 2,
})

export type DominoBotWeights = typeof DOMINO_BOT_WEIGHTS

const VALUES = DOMINO_MAX_PIPS + 1
const END_RANK: Record<'root' | DominoPlacementEnd, number> = { root: 0, left: 1, right: 2 }
const END_BY_RANK = ['root', 'left', 'right'] as const

/** Контекст на решението: само публични данни и собствената ръка (никога скрито състояние). */
type Context = {
  hand: Uint8Array // 1 ако плочката е в собствената ръка
  handPips: number
  unseen: Uint8Array // 1 ако плочката не е в ръката и не е във веригата (при противниците или в купчината)
  unseenTotal: number
  opponentCounts: number[]
  threat: number
  ends: { left: number; right: number } | null
}

/** Един оценен разрешен ход: плочка, край ('root' за първата плочка на празна верига) и оценка (по-голямата е по-добра). */
export type DominoBotMoveScore = { tile: number; end: 'root' | DominoPlacementEnd; score: number }

export function chooseDominoBotDecision(view: DominoRoundView, weights: DominoBotWeights = DOMINO_BOT_WEIGHTS): DominoBotDecision {
  assertPlayableView(view)
  const { actions } = view.own!
  if (actions.moves.length > 0) {
    const best = pickBestMove(scoreMoves(view, weights))
    return best.end === 'root' ? { action: 'place', tile: best.tile } : { action: 'place', tile: best.tile, end: best.end }
  }
  if (actions.draw !== null && actions.draw.slotIds.length > 0) return { action: 'draw', slotId: pickOpaqueSlot(actions.draw.slotIds) }
  throw new DominoEngineError('invariant-violation', 'the view offers neither a move nor a draw')
}

/**
 * Оценките на всички РАЗРЕШЕНИ ходове на изгледа в канонична наредба (по плочка, после root < left < right), независима от наредбата във входа.
 * Решението на `chooseDominoBotDecision` е първият ход с най-голяма оценка. Изложена за обяснение и проверка; не променя входа.
 */
export function scoreDominoBotMoves(view: DominoRoundView, weights: DominoBotWeights = DOMINO_BOT_WEIGHTS): DominoBotMoveScore[] {
  assertPlayableView(view)
  return scoreMoves(view, weights)
}

function assertPlayableView(view: DominoRoundView): void {
  if (typeof view !== 'object' || view === null) throw new DominoEngineError('invalid-input', 'view: expected an object')
  if (view.status !== 'playing' || view.own === null) throw new DominoEngineError('invalid-input', 'view: expected a playing round seen by a player')
}

/** Позицията в купчината се избира непрозрачно: slotId е независим от плочката, затова всяка е равностойна. */
function pickOpaqueSlot(slotIds: readonly string[]): string {
  let best = slotIds[0]!
  for (const slotId of slotIds) if (slotId < best) best = slotId
  return best
}

/** Първият (в каноничната наредба) ход с най-голяма оценка: равенството се решава стабилно в полза на по-ранния ход. */
function pickBestMove(scores: readonly DominoBotMoveScore[]): DominoBotMoveScore {
  let best = scores[0]!
  for (const entry of scores) if (entry.score > best.score) best = entry
  return best
}

function scoreMoves(view: DominoRoundView, weights: DominoBotWeights): DominoBotMoveScore[] {
  const own = view.own!
  const context = buildContext(view)
  // Разрешените ходове като маска (плочка × край) → обхождане в канонична наредба, независима от входа.
  const allowed = new Uint8Array(DOMINO_TILE_COUNT * 3)
  for (const move of own.actions.moves) allowed[move.tile * 3 + END_RANK[move.end]] = 1
  const scores: DominoBotMoveScore[] = []
  for (let tile = 0; tile < DOMINO_TILE_COUNT; tile += 1) {
    for (let rank = 0; rank < 3; rank += 1) {
      if (allowed[tile * 3 + rank] === 0) continue
      const end = END_BY_RANK[rank]!
      scores.push({ tile, end, score: scoreDominoBotMove(context, tile, end, weights) })
    }
  }
  return scores
}

function buildContext(view: DominoRoundView): Context {
  const own = view.own!
  const hand = new Uint8Array(DOMINO_TILE_COUNT)
  let handPips = 0
  for (const tile of own.hand) {
    hand[tile] = 1
    const { low, high } = getDominoTile(tile)
    handPips += low + high
  }
  const seen = new Uint8Array(DOMINO_TILE_COUNT)
  for (const entry of view.chain.tiles) seen[entry.tile] = 1
  const unseen = new Uint8Array(DOMINO_TILE_COUNT)
  let unseenTotal = 0
  for (let tile = 0; tile < DOMINO_TILE_COUNT; tile += 1) {
    if (hand[tile] === 0 && seen[tile] === 0) {
      unseen[tile] = 1
      unseenTotal += 1
    }
  }
  const viewerId = view.viewer.playerId
  const opponentCounts: number[] = []
  let fewest = Infinity
  for (const player of view.players) {
    if (player.playerId === viewerId) continue
    opponentCounts.push(player.handCount)
    if (player.handCount < fewest) fewest = player.handCount
  }
  // threat: 0 при ≥4 плочки у най-малкия противник; 0.5 при 3; 1 при 2; 2 при 1.
  const threat = fewest <= 1 ? 2 : fewest === 2 ? 1 : fewest === 3 ? 0.5 : 0
  return { hand, handPips, unseen, unseenTotal, opponentCounts, threat, ends: view.chain.ends === null ? null : { left: view.chain.ends.left, right: view.chain.ends.right } }
}

/** Оценката на един ход (по-голямата е по-добра). */
function scoreDominoBotMove(context: Context, tile: number, end: 'root' | DominoPlacementEnd, weights: DominoBotWeights): number {
  const { low, high } = getDominoTile(tile)
  // Краищата след хода.
  let left: number
  let right: number
  if (end === 'root' || context.ends === null) {
    left = low
    right = high
  } else if (end === 'left') {
    left = context.ends.left === low ? high : low
    right = context.ends.right
  } else {
    left = context.ends.left
    right = context.ends.right === low ? high : low
  }
  const pips = low + high
  const remaining = countHand(context.hand, tile)
  if (remaining === 0) return weights.win + pips

  // В. подвижност: колко останали плочки могат да се поставят на новите краища.
  const flags = new Uint8Array(VALUES)
  flags[left] = 1
  flags[right] = 1
  let playable = 0
  let strandedDoubles = 0
  const valueCount = new Int8Array(VALUES)
  for (let id = 0; id < DOMINO_TILE_COUNT; id += 1) {
    if (context.hand[id] === 0 || id === tile) continue
    const t = getDominoTile(id)
    valueCount[t.low] += 1
    if (t.high !== t.low) valueCount[t.high] += 1
    if (flags[t.low] === 1 || flags[t.high] === 1) playable += 1
  }
  // Г. двойни без достъп: нито краят, нито друга плочка със същата стойност може да я достигне.
  for (let id = 0; id < DOMINO_TILE_COUNT; id += 1) {
    if (context.hand[id] === 0 || id === tile) continue
    const t = getDominoTile(id)
    if (t.low !== t.high) continue
    if (flags[t.low] === 0 && valueCount[t.low] === 1) strandedDoubles += 1
  }
  // Д. колко вероятно е противник да няма ход на тези краища.
  let unseenMatching = 0
  for (let id = 0; id < DOMINO_TILE_COUNT; id += 1) {
    if (context.unseen[id] === 0) continue
    const t = getDominoTile(id)
    if (flags[t.low] === 1 || flags[t.high] === 1) unseenMatching += 1
  }
  let blockSum = 0
  for (const k of context.opponentCounts) blockSum += probabilityNoMatch(context.unseenTotal, unseenMatching, k)

  let score = 0
  score += weights.pips * (1 + weights.threatPips * context.threat) * pips
  score += weights.mobility * playable
  if (playable === 0) score -= weights.stuck
  score += weights.block * (1 + weights.threatBlock * context.threat) * blockSum
  score -= weights.strand * strandedDoubles
  if (low === high) score += weights.double
  return score
}

function countHand(hand: Uint8Array, excluded: number): number {
  let count = 0
  for (let id = 0; id < DOMINO_TILE_COUNT; id += 1) if (hand[id] === 1 && id !== excluded) count += 1
  return count
}

/** P(k случайни плочки от `total`, от които `matching` са „съвпадащи“, не съдържат нито една съвпадаща). */
function probabilityNoMatch(total: number, matching: number, k: number): number {
  if (k <= 0) return 1
  if (total - matching < k) return 0
  let p = 1
  for (let j = 0; j < k; j += 1) p *= (total - matching - j) / (total - j)
  return p
}

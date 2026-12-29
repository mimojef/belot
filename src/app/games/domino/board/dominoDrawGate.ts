// Домино — последователността преди прозореца за ЗАДЪЛЖИТЕЛНО теглене (чиста част, без DOM и без звук).
//
// Когато ходът на противник оставя МЕН без допустим ход, сървърът вече е дал хода ми (и срока за теглене) в същия миг, в който плочката на противника е поставена. Прозорецът за теглене не бива да се появява
// преди тази плочка да е кацнала на масата (летящата плочка минаваше над прозореца). Последователността е само визуална — срокът, правилата и командите не се променят и не се чака нищо от сървъра:
//   1. плочката на противника каца (края на полета) и звучи звукът ѝ;
//   2. в двата края на веригата се появяват червени мигащи кръгове със знак „−“ (не са интерактивни — няма къде да се постави);
//   3. след DOMINO_DRAW_MODAL_DELAY_MS се отваря прозорецът за теглене.
// Прилага се само при ЖИВ преход с полет на плочка на противник; възстановено/пълно състояние (reconnect), ход без полет и следващо теглене в същия ход отварят прозореца веднага.

import { computeDominoSelfStatus, computeDominoTurnInfo } from './dominoBoardModel'
import type { DominoBoardView } from './dominoBoardTypes'

/** Колко след появата на червените знаци се отваря прозорецът за теглене (ms). */
export const DOMINO_DRAW_MODAL_DELAY_MS = 600
/** Застраховка: ако кацането не бъде съобщено (възелът е изваден, анимацията е прекъсната без събитие), последователността продължава сама след толкова ms от получаването на състоянието. */
export const DOMINO_DRAW_GATE_LANDING_GUARD_MS = 1500

/**
 * Ключът на хода със задължително теглене на ЛОКАЛНИЯ играч (мач, рунд, номер на хода — без `step`: тегленето на още плочки в същия ход не е нов ход). `null` — не е мой ход за теглене
 * (няма допустим ход и купчината не е празна, мога да действам, не съм заместен от бот).
 */
export function dominoDrawTurnKey(view: DominoBoardView, localId: string): string | null {
  if (computeDominoSelfStatus(view, localId)?.replaced === true) return null
  const turn = computeDominoTurnInfo(view, localId)
  if (!turn.canAct || turn.drawSlotIds === null || turn.identity === null) return null
  return `${view.matchId}:${turn.identity.roundNo}:${turn.identity.turnSeq}`
}

/**
 * Трябва ли новото състояние да задържи прозореца за теглене до кацането? Само ако: има предишно състояние на същия мач, на този преход е излетяла плочка на противник (`opponentPlacedTiles`),
 * и ходът за теглене е НОВ за мен (в предишното състояние не е бил мой ход за теглене със същия номер). Връща ключа на хода и плочката, чието кацане се чака.
 */
export function planDominoDrawGate(previous: DominoBoardView | null, next: DominoBoardView, localId: string, opponentPlacedTiles: readonly number[]): { key: string; tile: number } | null {
  if (previous === null || previous.matchId !== next.matchId || opponentPlacedTiles.length === 0) return null
  const key = dominoDrawTurnKey(next, localId)
  if (key === null || dominoDrawTurnKey(previous, localId) === key) return null
  return { key, tile: opponentPlacedTiles[opponentPlacedTiles.length - 1]! }
}

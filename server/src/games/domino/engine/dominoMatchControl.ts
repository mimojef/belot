// Домино — ДОВЪРШВАНЕ НА ХОДА ОТ БОТ (чиста логика; Етапи 3В и 3Д).
//
// При ПЪРВОТО изтичане на времето на човешки ход ботът поема мястото и в същия преход ДОВЪРШВА текущия ход: тегли, докато получи позволен
// ход или купчината свърши, после поставя; без ход и с празна купчина — съществуващият автоматичен пас. Ботът довършва САМО текущия ход
// (един `turnSeq`): ако след автоматични пасове редът се върне към същото място, това е нов ход и не се играе в този преход.
//
// Решението идва от чиста стратегия (`DominoBotStrategy`), която получава САМО защитения изглед на мястото (собствена ръка, верига, брой на
// чуждите плочки, размер на купчината, разрешени действия) — никога състоянието на мача, чужди ръце или стойностите в купчината. Изгледът е ново
// копие при всяко решение (след всяко теглене). От Етап 3Д нормалният избор е ПРОДУКТОВАТА стратегия (`chooseDominoBotDecision`,
// dominoBotStrategy.ts): тя се ползва при първо поемане (`turn-timeout`), при планиран ход (`bot-act`), при отложено връщане и за бота на напуснал.
// Сървърът (тестова среда) може да инжектира своя стратегия през `env.botStrategy`.
//
// РЕЗЕРВЕН ХОД (детерминиран, само от изгледа): първият позволен ход по реда на `own.actions.moves` (реда на ръката, 'left' преди 'right'),
// иначе тегленето от първата позиция в `own.actions.draw.slotIds`. Ползва се, когато стратегията хвърли, върне нещо, което не е точно решение,
// или върне ход, който правилата отказват. Грешка в инвариантите на самия двигател НЕ се прикрива: тя излиза като 'invariant-violation'
// (а не се заменя с резервен ход); отказан резервен ход също е 'invariant-violation'.
//
// Ограничение на вътрешните операции: в един ход има най-много `купчина + 1` действия (всяко теглене намалява купчината; после поставяне или пас),
// т.е. най-много 15 при реалния комплект; повече е 'invariant-violation'. Стратегията се вика най-много толкова пъти.

import { applyDominoRoundCommand, type DominoRoundCommand, type DominoRoundEvent } from './dominoRoundCommands.js'
import { createDominoRoundView, type DominoRoundView } from './dominoRoundView.js'
import type { DominoRoundState } from './dominoRound.js'
import { DominoEngineError } from './dominoTiles.js'
import { readDominoBotDecision, type DominoBotDecision } from './dominoMatchBot.js'
import { chooseDominoBotDecision } from './dominoBotStrategy.js'

/**
 * Чиста стратегия на бота: от защитения изглед на мястото → решение (`DominoBotDecision`). Резултатът е недоверен: всичко, което не е точно
 * решение или е нелегално, се заменя с резервния ход. Трябва да е чиста и бърза (вика се синхронно в прехода).
 */
export type DominoBotStrategy = (view: DominoRoundView) => unknown

/** Резултатът от довършването: новият рунд, подредените СЪРВЪРНИ събития, броят действия и колко пъти е ползван резервният ход вместо решението на стратегията. */
export type DominoBotTurnCompletion = { round: DominoRoundState; events: DominoRoundEvent[]; actions: number; fallbacks: number }

/**
 * Детерминираният резервен ход от изгледа на мястото: първият позволен ход (без край за първата плочка), иначе тегленето от първата позиция.
 * Изглед без действия на ход (мястото не е на ход или рундът е приключил) → 'invariant-violation'.
 */
export function chooseDominoFallbackBotDecision(view: DominoRoundView): DominoBotDecision {
  const own = view.own
  if (own === null) throw new DominoEngineError('invariant-violation', 'the bot has no seat in this round')
  const move = own.actions.moves[0]
  if (move !== undefined) return move.end === 'root' ? { action: 'place', tile: move.tile } : { action: 'place', tile: move.tile, end: move.end }
  const slotId = own.actions.draw?.slotIds[0]
  if (slotId !== undefined) return { action: 'draw', slotId }
  throw new DominoEngineError('invariant-violation', 'the seat on turn has no action (an automatic pass happens inside the transition)')
}

/**
 * Довършва ТЕКУЩИЯ ход на `playerId` в рунда (чиста функция; входът не се променя). Всяко действие минава през правилата на рунда
 * (`applyDominoRoundCommand`) с идентичността на хода в момента; стратегията получава само изгледа на мястото. Спира, когато ходът приключи
 * (нов `turnSeq` — включително когато след пасове редът се върне към същото място) или рундът приключи. Без `strategy` се ползва продуктовата.
 */
export function completeDominoTurnByBot(round: DominoRoundState, playerId: string, strategy: DominoBotStrategy = chooseDominoBotDecision): DominoBotTurnCompletion {
  if (round.status !== 'playing' || round.currentPlayerId !== playerId) throw new DominoEngineError('invariant-violation', 'the bot can only finish the turn of the seat on turn')
  const turnSeq = round.turnSeq
  const limit = round.boneyard.length + 1
  const events: DominoRoundEvent[] = []
  let current = round
  let actions = 0
  let fallbacks = 0
  while (current.status === 'playing' && current.turnSeq === turnSeq) {
    if (actions >= limit) throw new DominoEngineError('invariant-violation', 'the bot did not finish the turn within the size of the boneyard')
    const fallback = chooseDominoFallbackBotDecision(createDominoRoundView(current, playerId))
    let decision = fallback
    let usedFallback = true
    const chosen = askStrategy(strategy, createDominoRoundView(current, playerId))
    if (chosen !== null) { decision = chosen; usedFallback = false }
    let result = applyDominoRoundCommand(current, roundCommandOf(current, playerId, decision))
    if (result.status === 'rejected' && !usedFallback) {
      // Нелегално решение на стратегията (напр. чужда плочка, липсващ край, теглене при наличен ход): резервният ход.
      usedFallback = true
      result = applyDominoRoundCommand(current, roundCommandOf(current, playerId, fallback))
    }
    if (result.status === 'rejected') throw new DominoEngineError('invariant-violation', `the fallback move of the bot was refused: ${result.reason}`)
    if (usedFallback) fallbacks += 1
    current = result.state
    events.push(...result.events)
    actions += 1
  }
  return { round: current, events, actions, fallbacks }
}

/** Вика стратегията с изгледа; всяко изключение или неправилен резултат → null (резервният ход). Грешките в стратегията не излизат навън. */
function askStrategy(strategy: DominoBotStrategy, view: DominoRoundView): DominoBotDecision | null {
  let raw: unknown
  try {
    raw = strategy.call(undefined, view)
  } catch {
    return null
  }
  return readDominoBotDecision(raw)
}

function roundCommandOf(round: DominoRoundState, playerId: string, decision: DominoBotDecision): DominoRoundCommand {
  const identity = { playerId, roundNo: round.roundNo, turnSeq: round.turnSeq, step: round.step }
  if (decision.action === 'draw') return { type: 'draw', ...identity, slotId: decision.slotId }
  return decision.end === undefined ? { type: 'place', ...identity, tile: decision.tile } : { type: 'place', ...identity, tile: decision.tile, end: decision.end }
}

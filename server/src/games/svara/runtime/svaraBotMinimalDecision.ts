/**
 * Етап 3Б: МИНИМАЛНА детерминистична стратегия за изолираните тестове на lifecycle-а. Изпълнява само позволени
 * действия според текущите опции на хода и служи и за безопасен резервен ход (Р4). Окончателните стратегии
 * (предпазлива, нормална, агресивна) са в ../bots/ (Етап 3В); тази остава САМО като безопасен резервен ход (Р4) и стратегия на тестовете на 3Б.
 *
 * Не вижда карти, тесте или чужди данни — само какво е позволено в момента.
 */

import type { SvaraBettingAction, SvaraBettingOptions } from '../engine/svaraBetting.js'
import type { SvaraBotDecision, SvaraBotStrategy } from '../engine/svaraMatch.js'
import type { SvaraBotView } from '../bots/svaraBotView.js'

/** Какво знае решението за възможността, която ботът обслужва — без скрити данни. */
export type SvaraBotChoices = {
  matchId: string
  kind: 'turn' | 'join'
  playerId: string
  roundId: string
  actionVersion: number
  botMoves: number
  /** Ревизията на мача в мига на решението. */
  revision: number
  strategy: SvaraBotStrategy
  /** Семето на мача (вътрешно; за засято решение в 3В). */
  seed: string
  /** За ход: дали играчът вече е погледнал и може ли да поглежда. */
  looked: boolean
  canLook: boolean
  /** За ход: позволените залози на играча в момента. */
  options: SvaraBettingOptions | null
  /** Минималният защитен изглед на бота (решение 7): собствени карти само след поглеждане; null — не е наличен. */
  view: SvaraBotView | null
}

export type SvaraBotDecisionProvider = (choices: SvaraBotChoices) => SvaraBotDecision

/** Редът е нарочно прост: поглежда, после най-спокойното позволено действие. */
export function chooseMinimalSvaraBotDecision(choices: SvaraBotChoices): SvaraBotDecision {
  if (choices.kind === 'join') return { kind: 'svara-decline' }
  if (choices.canLook && !choices.looked) return { kind: 'look' }
  const options = choices.options
  const act = (action: SvaraBettingAction): SvaraBotDecision => ({ kind: 'act', action })
  if (!options || !options.canAct) return act({ kind: 'fold' })
  if (options.noBet) return act({ kind: 'no-bet' })
  if (options.call !== null) return act({ kind: 'call' })
  if (options.stayBlind) return act({ kind: 'stay-blind' })
  if (options.fold) return act({ kind: 'fold' })
  if (options.allIn !== null) return act({ kind: 'all-in' })
  return act({ kind: 'fold' })
}

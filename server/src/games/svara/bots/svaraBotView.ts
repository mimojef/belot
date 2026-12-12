/**
 * Етап 3В (решение 7): МИНИМАЛНИЯТ защитен изглед на заместващия бот.
 *
 * Строи се САМО от защитения изглед на играча (`createSvaraMatchPlayerView`) — същото, което вижда човек-клиентът:
 *  – собствените карти и точки само след „поглеждане“ (иначе null);
 *  – чужди карти, тесте, бъдещи карти, дневник и вътрешни полета НЕ са достъпни (нито за изгледа, нито за стратегията);
 *  – публични факти: стекове, кой още е в ръката, цена на включване в Свара, банки.
 * Стратегиите получават само този обект и позволените опции на хода; те не могат да извлекат нищо друго.
 */

import { parseSvaraCardCode } from '../engine/svaraCards.js'
import { evaluateSvaraHand } from '../engine/svaraHandEvaluation.js'
import type { SvaraMatchPlayerView } from '../engine/svaraMatch.js'

export type SvaraBotView = {
  roundKind: SvaraMatchPlayerView['roundKind']
  /** Собствените карти — само след поглеждане; иначе null. */
  ownCards: string[] | null
  /** Точките на собствената ръка (същата оценка като при сравняване) — само когато картите са видими. */
  ownPoints: number | null
  ownLooked: boolean
  /** Собственият свободен стек. */
  stack: number
  /** Противници, които още са в ръката (без сгънатите). */
  opponentsInHand: number
  /** Публичните стекове на противниците в ръката (подредени нарастващо). */
  opponentStacks: number[]
  /** Цената за включване в Свара (само докато тече прозорецът за включване). */
  joinFee: number | null
  /** Заключени банки и пренесени чипове (публични). */
  lockedPotTotal: number
  carriedTotal: number
}

export function buildSvaraBotView(view: SvaraMatchPlayerView, playerId: string): SvaraBotView {
  const ownCards = view.ownCards ? [...view.ownCards] : null
  const opponents = view.seatsWithCards.map((seat) => seat.playerId).filter((id) => id !== playerId)
  return {
    roundKind: view.roundKind,
    ownCards,
    ownPoints: ownCards && ownCards.length === 3 ? evaluateSvaraHand(ownCards.map(parseSvaraCardCode)).points : null,
    ownLooked: view.ownLooked,
    stack: view.stacks[playerId] ?? 0,
    opponentsInHand: opponents.length,
    opponentStacks: opponents.map((id) => view.stacks[id] ?? 0).sort((a, b) => a - b),
    joinFee: view.svaraJoinFee,
    lockedPotTotal: view.lockedPots.reduce((sum, pot) => sum + pot.amount, 0),
    carriedTotal: view.carriedTotal,
  }
}

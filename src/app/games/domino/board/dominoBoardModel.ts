// Домино — модел на игровото поле (Етап 7Б): чисти функции върху защитения изглед (места, табло, ход, таймер, команди). Без DOM и без мрежа.
//
// Правилата НЕ се решават тук: допустимите ходове и теглене идват готови от сървъра (`round.own.moves` / `drawSlotIds`); клиентът само ги показва и изгражда командата с идентичността на хода
// (`roundNo`/`turnSeq`/`step`). Командите се валидират отново от двигателя (виж domino_command_result).

import type { DominoWireCommand } from '../../../network/createGameServerClient'
import type { DominoBoardMove, DominoBoardPlayer, DominoBoardView } from './dominoBoardTypes'

export type DominoSeatSlot = 'bottom' | 'left' | 'top' | 'right'

export type DominoSeat = {
  playerId: string
  slot: DominoSeatSlot
  handCount: number
  score: number
  status: DominoBoardPlayer['status']
  control: DominoBoardPlayer['control']
  isSelf: boolean
  isCurrent: boolean
}

/**
 * Рундът е в сървърния интервал за раздаване: плочките още се раздават, никой не е на ход и играчите не действат (сървърът отказва команди с 'deal-in-progress'). Затова по това време няма зелено осветяване
 * на допустими плочки, няма „на ход“ и няма възможност за поставяне; ходът (и неговият таймер) започва със системната команда deal-end в края на интервала.
 */
export function isDominoDealing(view: DominoBoardView): boolean {
  return view.phase === 'round-active' && view.timing !== null && view.timing.kind === 'deal'
}

/**
 * Позиции на противниците по броя им, в реда на масата след мен — ОБРАТНО на часовниковата стрелка, както в Белот и Свара (долу → дясно → горе → ляво → долу):
 * 1 → горе; 2 → дясно, ляво; 3 → дясно, горе, ляво. Само визуално: редът на ходовете и на раздаването в двигателя (и в `round.players`) не се променя — променя се къде на екрана седи следващият.
 */
const OPPONENT_SLOTS: Readonly<Record<number, readonly DominoSeatSlot[]>> = { 1: ['top'], 2: ['right', 'left'], 3: ['right', 'top', 'left'] }

/**
 * Местата на оставащите играчи (на рунда): собственото е винаги долу, останалите — по реда на масата ОБРАТНО на часовниковата стрелка (следващият след мен е отдясно). Важи от гледната точка на всеки участник
 * и след напускане/елиминиране (оставащите се подреждат по същото правило: двама → горе; трима → дясно и ляво; четирима → дясно, горе, ляво). Ако аз не съм в рунда (напуснал/елиминиран), долното място е
 * празно и противниците са по реда на рунда със същите позиции.
 */
export function computeDominoSeats(view: DominoBoardView, localId: string): { seats: DominoSeat[]; selfInRound: boolean } {
  const dealing = isDominoDealing(view)
  const order = view.round.players
  const selfIndex = order.findIndex((entry) => entry.playerId === localId)
  const rotated = selfIndex < 0 ? order : [...order.slice(selfIndex), ...order.slice(0, selfIndex)]
  const opponents = selfIndex < 0 ? rotated : rotated.slice(1)
  const slots = OPPONENT_SLOTS[Math.min(3, opponents.length)] ?? []
  const byId = new Map(view.players.map((player) => [player.playerId, player]))
  const toSeat = (entry: { playerId: string; handCount: number }, slot: DominoSeatSlot): DominoSeat => {
    const info = byId.get(entry.playerId)
    return {
      playerId: entry.playerId,
      slot,
      handCount: entry.handCount,
      score: info?.score ?? 0,
      status: info?.status ?? 'active',
      control: info?.control ?? 'human',
      isSelf: entry.playerId === localId,
      // По време на раздаването още никой не е на ход (сървърът започва хода със системната команда deal-end).
      isCurrent: !dealing && view.round.currentPlayerId === entry.playerId,
    }
  }
  const seats: DominoSeat[] = []
  if (selfIndex >= 0) seats.push(toSeat(rotated[0]!, 'bottom'))
  opponents.forEach((entry, index) => { const slot = slots[index]; if (slot !== undefined) seats.push(toSeat(entry, slot)) })
  return { seats, selfInRound: selfIndex >= 0 }
}

/**
 * Зрител („Гледай“): няма собствено място и не вижда ничия ръка — само публичния изглед. Гледната точка (долното място) е първият още оставащ в рунда играч по реда на масата (стабилна при напускане
 * на други играчи), останалите са по обичайното правило. Нито едно място не е „собствено“ (`isSelf` винаги false): ръката на мястото долу е от гърбове по сървърния брой.
 */
export function dominoSpectatorAnchor(view: DominoBoardView): string | null {
  const inRound = new Set(view.round.players.map((entry) => entry.playerId))
  return view.players.find((player) => inRound.has(player.playerId))?.playerId ?? view.round.players[0]?.playerId ?? null
}

export function computeDominoSpectatorSeats(view: DominoBoardView): { seats: DominoSeat[]; anchorId: string | null } {
  const anchorId = dominoSpectatorAnchor(view)
  if (anchorId === null) return { seats: [], anchorId: null }
  return { seats: computeDominoSeats(view, anchorId).seats.map((seat) => ({ ...seat, isSelf: false })), anchorId }
}

export type DominoScoreRow = { playerId: string; score: number; status: DominoBoardPlayer['status']; control: DominoBoardPlayer['control']; isCurrent: boolean; isSelf: boolean }

/** Редовете на скоринг таблото: всички първоначални участници по реда на масата (напусналите и елиминираните — отбелязани). */
export function computeDominoScoreboard(view: DominoBoardView, localId: string): DominoScoreRow[] {
  const dealing = isDominoDealing(view)
  return view.players.map((player) => ({
    playerId: player.playerId,
    score: player.score,
    status: player.status,
    control: player.control,
    isCurrent: !dealing && view.phase === 'round-active' && view.round.currentPlayerId === player.playerId,
    isSelf: player.playerId === localId,
  }))
}

export type DominoTurnInfo = {
  /** Редът е мой и мачът тече. */
  isMyTurn: boolean
  /** Мога да изпратя команда (мой ред, не съм под бот, има действия). */
  canAct: boolean
  moves: DominoBoardMove[]
  /** Позициите за теглене (само когато няма ход и купчината не е празна). */
  drawSlotIds: string[] | null
  identity: { roundNo: number; turnSeq: number; step: number } | null
}

export function computeDominoTurnInfo(view: DominoBoardView, localId: string): DominoTurnInfo {
  const own = view.round.own
  const identity = view.round.turn
  // Докато тече раздаването няма ход: нито „мой ред“, нито допустими плочки (иначе стартиращият би видял първата плочка осветена и натискането му щеше да бъде отказано с 'deal-in-progress').
  const isMyTurn = view.phase === 'round-active' && view.round.status === 'playing' && !isDominoDealing(view) && view.round.currentPlayerId === localId
  const moves = isMyTurn && own !== null ? own.moves : []
  const drawSlotIds = isMyTurn && own !== null && own.drawSlotIds !== null && own.drawSlotIds.length > 0 ? own.drawSlotIds : null
  return { isMyTurn, canAct: isMyTurn && identity !== null && (moves.length > 0 || drawSlotIds !== null), moves, drawSlotIds, identity }
}

/** Допустимите краища на плочката (по реда на изгледа). 'root' — първа плочка (без избор на край). */
export function dominoEndsForTile(moves: readonly DominoBoardMove[], tile: number): Array<'root' | 'left' | 'right'> {
  return moves.filter((move) => move.tile === tile).map((move) => move.end)
}

/** Командата „постави“. `end` се изпраща САМО за ляв/десен край — за първата плочка се пропуска (двигателят отказва край при празна верига). */
export function buildDominoPlaceCommand(info: DominoTurnInfo, tile: number, end: 'root' | 'left' | 'right'): DominoWireCommand | null {
  if (info.identity === null || !info.moves.some((move) => move.tile === tile && move.end === end)) return null
  return { type: 'place', roundNo: info.identity.roundNo, turnSeq: info.identity.turnSeq, step: info.identity.step, tile, ...(end === 'root' ? {} : { end }) }
}

export function buildDominoDrawCommand(info: DominoTurnInfo, slotId: string): DominoWireCommand | null {
  if (info.identity === null || info.drawSlotIds === null || !info.drawSlotIds.includes(slotId)) return null
  return { type: 'draw', roundNo: info.identity.roundNo, turnSeq: info.identity.turnSeq, step: info.identity.step, slotId }
}

export type DominoBotControl = { replaced: boolean; canResume: boolean; resumePending: boolean; controlEpoch: number; left: boolean; eliminated: boolean }

/** Състоянието на моето място: заместен от бот (нужно „Върни се“), напуснал или елиминиран. */
export function computeDominoSelfStatus(view: DominoBoardView, localId: string): DominoBotControl | null {
  const me = view.players.find((player) => player.playerId === localId)
  if (me === undefined) return null
  return {
    replaced: me.status === 'active' && me.control === 'bot',
    canResume: me.canResume,
    resumePending: me.resumePending,
    controlEpoch: me.controlEpoch,
    left: me.status === 'leaving',
    eliminated: me.status === 'eliminated',
  }
}

export type DominoTimerView =
  | { kind: 'turn'; playerId: string; startedAt: number; deadlineAt: number; remainingMs: number; totalMs: number; fraction: number }
  | { kind: 'bot'; playerId: string }
  | { kind: 'deal'; endsAt: number; remainingMs: number }
  | { kind: 'pause'; endsAt: number; remainingMs: number }
  | { kind: 'none' }

/** Таймерът според РЕАЛНОТО състояние на мача: срок на хода от сървъра (абсолютно време), без собствени предположения. */
export function computeDominoTimer(view: DominoBoardView, now: number): DominoTimerView {
  const timing = view.timing
  if (timing === null || view.phase === 'finished') return { kind: 'none' }
  switch (timing.kind) {
    case 'human-turn': {
      const totalMs = Math.max(1, timing.deadlineAt - timing.startedAt)
      const remainingMs = Math.max(0, timing.deadlineAt - now)
      return { kind: 'turn', playerId: timing.playerId, startedAt: timing.startedAt, deadlineAt: timing.deadlineAt, remainingMs, totalMs, fraction: Math.max(0, Math.min(1, remainingMs / totalMs)) }
    }
    case 'bot-turn':
      return { kind: 'bot', playerId: timing.playerId }
    case 'deal':
      return { kind: 'deal', endsAt: timing.endsAt, remainingMs: Math.max(0, timing.endsAt - now) }
    case 'pause':
      return { kind: 'pause', endsAt: timing.endsAt, remainingMs: Math.max(0, timing.endsAt - now) }
  }
}

/** „mm:ss“ (закръгляне нагоре; не става отрицателно). */
export function formatDominoClock(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000))
  return `${String(Math.floor(totalSeconds / 60)).padStart(2, '0')}:${String(totalSeconds % 60).padStart(2, '0')}`
}

/** Колко плочки да се покажат като гърбове (останалите — в бройката). */
export function visibleBackCount(handCount: number, slot: DominoSeatSlot): number {
  return Math.max(0, Math.min(handCount, slot === 'top' ? 7 : 6))
}

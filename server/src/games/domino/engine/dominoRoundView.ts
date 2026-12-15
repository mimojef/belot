// Домино — ЗАЩИТЕН ИЗГЛЕД на рунда за участник или наблюдател и проекция на събитията (чиста логика; Етап 1Б).
//
// Към клиента никога не излиза вътрешното състояние на сървъра. Изгледът съдържа САМО:
//   • собствените плочки (ръката на гледащия) и само неговите разрешени действия;
//   • броя плочки на всеки играч;
//   • публичната верига и свободните ѝ краища; броя на плочките в купчината;
//   • чий е редът и текущата идентичност (roundNo, turnSeq, step) — нужна за подаване на команда.
// Идентификаторите на скритите позиции (slotId) се дават САМО на играча на ход, когато той има право да тегли.
// Никога: ръце на другите, стойности на плочките в купчината, съответствие slotId → плочка.
// Наблюдател (всеки, който не е участник в рунда, или `null`) вижда само публичното.
//
// Всички резултати са обикновени данни без общи обекти със състоянието (JSON без загуба).

import type { DominoChain, DominoPlacementEnd } from './dominoChain.js'
import type { DominoRoundEvent } from './dominoRoundCommands.js'
import { assertDominoRoundState, computeDominoTurnOptions, type DominoRoundEnd, type DominoRoundState, type DominoRoundStatus } from './dominoRound.js'
import { DominoEngineError } from './dominoTiles.js'

/** Позволен ход за изгледа: 'root' е първата плочка на празна верига. */
export type DominoViewMove = { tile: number; end: 'root' | DominoPlacementEnd }

export type DominoRoundViewActions = {
  /** Плочките, които може да постави (празно, когато не е на ход или трябва да тегли). */
  moves: DominoViewMove[]
  /** Позициите, от които може да тегли — само когато няма ход и купчината не е празна. */
  draw: { slotIds: string[] } | null
}

export type DominoRoundView = {
  roundNo: number
  status: DominoRoundStatus
  viewer: { playerId: string | null; role: 'player' | 'spectator' }
  /** Играчите по часовниковата стрелка, само с броя плочки. */
  players: Array<{ playerId: string; handCount: number }>
  currentPlayerId: string | null
  /** Идентичността на текущия ход (за командите); null след края на рунда. */
  turn: { roundNo: number; turnSeq: number; step: number } | null
  chain: DominoChain
  boneyardCount: number
  consecutivePasses: number
  end: DominoRoundEnd | null
  /** Само за участник: собствената ръка и разрешените му действия; null за наблюдател. */
  own: { hand: number[]; actions: DominoRoundViewActions } | null
}

/** Събитие така, както го вижда конкретен получател: чуждото теглене не носи нито плочката, нито позицията. */
export type DominoRoundEventView =
  | Extract<DominoRoundEvent, { type: 'tile-placed' | 'turn-passed' | 'turn-started' | 'round-ended' }>
  | { type: 'tile-drawn'; playerId: string; slotIndex: number; boneyardCount: number; handCount: number; slotId?: string; tile?: number }

/** Изгледът на `viewerId`; участник → собствена ръка и действия, иначе (или `null`) → само публичното. */
export function createDominoRoundView(state: DominoRoundState, viewerId: string | null): DominoRoundView {
  assertDominoRoundState(state)
  const isPlayer = viewerId !== null && state.playerOrder.includes(viewerId)
  const view: DominoRoundView = {
    roundNo: state.roundNo,
    status: state.status,
    viewer: { playerId: isPlayer ? viewerId : null, role: isPlayer ? 'player' : 'spectator' },
    players: state.playerOrder.map((playerId) => ({ playerId, handCount: state.hands[playerId]!.length })),
    currentPlayerId: state.currentPlayerId,
    turn: state.status === 'playing' ? { roundNo: state.roundNo, turnSeq: state.turnSeq, step: state.step } : null,
    chain: {
      tiles: state.chain.tiles.map((entry) => ({ tile: entry.tile, side: entry.side, flipped: entry.flipped })),
      ends: state.chain.ends === null ? null : { left: state.chain.ends.left, right: state.chain.ends.right },
    },
    boneyardCount: state.boneyard.length,
    consecutivePasses: state.consecutivePasses,
    end: state.end === null ? null : state.end.reason === 'domino' ? { reason: 'domino', winnerId: state.end.winnerId } : { reason: 'blocked' },
    own: null,
  }
  if (isPlayer) {
    const actions: DominoRoundViewActions = { moves: [], draw: null }
    if (state.currentPlayerId === viewerId) {
      const options = computeDominoTurnOptions(state)
      if (options.kind === 'root') actions.moves = options.tiles.map((tile) => ({ tile, end: 'root' as const }))
      else if (options.kind === 'place') actions.moves = options.moves.map((move) => ({ tile: move.tile, end: move.end }))
      else if (options.kind === 'draw') actions.draw = { slotIds: [...options.slotIds] }
    }
    view.own = { hand: [...state.hands[viewerId]!], actions }
  }
  return view
}

/**
 * Събитията за конкретен получател. Теглещият получава плочката и позицията; всички останали — само
 * че е изтеглена плочка от позиция с даден пореден номер (за анимация) и новите броячи.
 * Другите събития са публични (поставената плочка е на масата).
 */
export function projectDominoRoundEvents(events: readonly DominoRoundEvent[], viewerId: string | null): DominoRoundEventView[] {
  return events.map((event): DominoRoundEventView => {
    switch (event.type) {
      case 'tile-drawn': {
        const base = { type: 'tile-drawn' as const, playerId: event.playerId, slotIndex: event.slotIndex, boneyardCount: event.boneyardCount, handCount: event.handCount }
        return viewerId !== null && viewerId === event.playerId ? { ...base, slotId: event.slotId, tile: event.tile } : base
      }
      case 'tile-placed':
        return { type: 'tile-placed', playerId: event.playerId, tile: event.tile, end: event.end, flipped: event.flipped, ends: { left: event.ends.left, right: event.ends.right }, handCount: event.handCount }
      case 'turn-passed':
        return { type: 'turn-passed', playerId: event.playerId, turnSeq: event.turnSeq, consecutivePasses: event.consecutivePasses }
      case 'turn-started':
        return { type: 'turn-started', playerId: event.playerId, turnSeq: event.turnSeq }
      case 'round-ended':
        return event.reason === 'domino' ? { type: 'round-ended', reason: 'domino', winnerId: event.winnerId } : { type: 'round-ended', reason: 'blocked' }
      default:
        throw new DominoEngineError('invalid-input', 'event: unknown event type')
    }
  })
}

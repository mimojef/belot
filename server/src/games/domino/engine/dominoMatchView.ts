// Домино — ЗАЩИТЕН ИЗГЛЕД НА МАЧА за участник или наблюдател и проекция на събитията му (чиста логика; Етап 2Б).
//
// Изгледът е защитеният изглед на текущия рунд (Етап 1Б — собствена ръка, брой плочки на другите, публична верига) плюс
// публичните данни на мача: фаза, номер на рунда, целта, натрупаните точки, паузата, победителя и — САМО за приключил рунд —
// обобщението му с оставащите ръце. Докато тече нов рунд, обобщението на предишния НЕ е в изгледа: новите ръце са скрити и нищо
// старо не носи информация за тях.
//
// Никога: ръце на другите докато рундът тече, стойности в купчината, идентификатори на скритите позиции на другите, вътрешното
// състояние на рунда (започващ, задължителна плочка, памет за последната команда), конфигурацията извън целта и паузата.
// Наблюдател (всеки, който не е участник, или `null`) вижда само публичното.
//
// Всички резултати са обикновени данни без общи обекти със състоянието (JSON без загуба).

import { createDominoRoundView, projectDominoRoundEvents, type DominoRoundEventView, type DominoRoundView } from './dominoRoundView.js'
import type { DominoRoundEvent } from './dominoRoundCommands.js'
import { cloneDominoRoundSummary, listDominoMatchScores, assertDominoMatchState, type DominoMatchPhase, type DominoMatchScoreEntry, type DominoMatchState } from './dominoMatch.js'
import type { DominoMatchEvent, DominoMatchLevelEvent } from './dominoMatchCommands.js'
import type { DominoRoundSummary } from './dominoScoring.js'
import { DominoEngineError } from './dominoTiles.js'

export type DominoMatchView = {
  matchId: string
  phase: DominoMatchPhase
  roundNo: number
  targetScore: number
  initialPlayerCount: 2 | 4
  /** Натрупаните точки по реда на масата. */
  scores: DominoMatchScoreEntry[]
  /** Защитеният изглед на текущия рунд (при пауза и край — на приключилия). */
  round: DominoRoundView
  /** Обобщението на приключилия рунд — само при 'round-pause' и 'finished'; иначе null. */
  lastRound: DominoRoundSummary | null
  /** Само при 'round-pause': колко трае паузата и кой започва следващия рунд. */
  pause: { roundNo: number; durationMs: number; nextStarterId: string } | null
  /** Само при 'finished'. */
  result: { winnerId: string; reason: 'target' } | null
}

/** Събитие така, както го вижда конкретен получател. */
export type DominoMatchEventView = DominoRoundEventView | DominoMatchLevelEvent

const ROUND_EVENT_TYPES: readonly string[] = ['tile-placed', 'tile-drawn', 'turn-passed', 'turn-started', 'round-ended']

/** Изгледът на `viewerId`; участник → собствена ръка и действия, иначе (или `null`) → само публичното. */
export function createDominoMatchView(state: DominoMatchState, viewerId: string | null): DominoMatchView {
  assertDominoMatchState(state)
  const finishedRound = state.phase !== 'round-active'
  return {
    matchId: state.matchId,
    phase: state.phase,
    roundNo: state.roundNo,
    targetScore: state.config.targetScore,
    initialPlayerCount: state.initialPlayerCount,
    scores: listDominoMatchScores(state),
    round: createDominoRoundView(state.round, viewerId),
    lastRound: finishedRound ? cloneDominoRoundSummary(state.lastRound!) : null,
    pause: state.phase === 'round-pause'
      ? { roundNo: state.round.roundNo, durationMs: state.config.roundPauseMs, nextStarterId: state.lastRound!.nextStarter.playerId }
      : null,
    result: state.result === null ? null : { winnerId: state.result.winnerId, reason: state.result.reason },
  }
}

/**
 * Събитията за конкретен получател. Събитията на рунда минават през проекцията на рунда (теглещият получава плочката, останалите —
 * само позицията и броячите); събитията на мача са публични и се копират. Суровите събития не са публичен протокол.
 */
export function projectDominoMatchEvents(events: readonly DominoMatchEvent[], viewerId: string | null): DominoMatchEventView[] {
  return events.map((event): DominoMatchEventView => {
    if (ROUND_EVENT_TYPES.includes(event.type)) return projectDominoRoundEvents([event as DominoRoundEvent], viewerId)[0]!
    switch (event.type) {
      case 'round-scored':
        return { type: 'round-scored', summary: cloneDominoRoundSummary(event.summary), scores: event.scores.map((entry) => ({ playerId: entry.playerId, score: entry.score })) }
      case 'round-pause-started':
        return { type: 'round-pause-started', roundNo: event.roundNo, durationMs: event.durationMs, nextStarterId: event.nextStarterId }
      case 'match-finished':
        return { type: 'match-finished', winnerId: event.winnerId, reason: event.reason, scores: event.scores.map((entry) => ({ playerId: entry.playerId, score: entry.score })) }
      case 'round-started':
        return { type: 'round-started', roundNo: event.roundNo, starterId: event.starterId, turnSeq: event.turnSeq }
      default:
        throw new DominoEngineError('invalid-input', 'event: unknown event type')
    }
  })
}

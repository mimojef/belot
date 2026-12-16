// Домино — ЗАЩИТЕН ИЗГЛЕД НА МАЧА за участник или наблюдател и проекция на събитията му (чиста логика; Етапи 2Б и 2В).
//
// Изгледът е защитеният изглед на текущия рунд (Етап 1Б — собствена ръка, брой плочки на другите, публична верига) плюс
// публичните данни на мача: фаза, номер на рунда, целта, натрупаните точки и статусите на участниците, паузата, победителя и — САМО за
// приключил рунд — обобщението му с оставащите ръце и реално начисленото. Докато тече нов рунд, обобщението на предишния НЕ е в изгледа:
// новите ръце са скрити и нищо старо не носи информация за тях. Рунд, прекъснат от победа на последния останал, няма обобщение и не разкрива
// ръце: състоянието му е 'abandoned', без ход и без действия.
//
// Участник, който е напуснал ('leaving' или 'eliminated'), вижда мача САМО като наблюдател: напускането не дава собствена ръка, позиции за теглене
// или действия (мястото му се играе от бота), а още по-малко чужди ръце или купчината.
//
// Никога: ръце на другите докато рундът тече, стойности в купчината, идентификатори на скритите позиции на другите, вътрешното
// състояние на рунда (започващ, задължителна плочка, памет за последната команда), конфигурацията извън целта и паузата.
// Наблюдател (всеки, който не е участник, или `null`) вижда само публичното.
//
// Време (Етап 3Б): изгледът носи публичните срокове на сървъра — раздаване, ход (с играча на ход и дали срокът е записан като изтекъл) и
// пауза — като абсолютни времена на сървъра (`timing`), плюс `turnSeconds`. Клиентът ги ползва само за показване; изгледът не участва в логиката.
//
// Управление (Етап 3В): `players[]` носи за всеки участник статуса, управлението ('human' | 'bot'), поколението на управлението (нужно за командата
// `resume`) и `canResume`. Временно заместеният ('active' + 'bot') ЗАПАЗВА собствената си ръка, но няма действия (докато ботът управлява, човешки
// игрови команди не се приемат). Доброволно напусналият остава с изгледа на наблюдател.
// Публичното събитие `control-changed` (поемане или връщане) се изпраща еднакво на всички.
//
// Планиране на бота (Етап 3Г): публичният `timing` различава вида на дължимото действие — 'deal' (раздаване), 'human-turn' (ход на човек с неговия
// срок), 'bot-turn' (ход на място под бот — БЕЗ човешки таймер като активен срок), 'pause' и null (приключил мач). При ход на временно заместен
// 'bot-turn' носи `resumeBefore` — до кога `resume` връща управлението веднага (след това е отложено) — и `resumePending`. Срокът на бота
// (`botActionAt`) и семето на мача НЕ са в изгледа. `players[]` носи и `resumePending`; публичното събитие `resume-deferred` — заявката.
//
// Всички резултати са обикновени данни без общи обекти със състоянието (JSON без загуба).

import { createDominoRoundView, projectDominoRoundEvents, type DominoRoundEventView, type DominoRoundView } from './dominoRoundView.js'
import type { DominoRoundStatus } from './dominoRound.js'
import type { DominoRoundEvent } from './dominoRoundCommands.js'
import {
  assertDominoMatchState,
  cloneDominoRoundAward,
  cloneDominoRoundSummary,
  listDominoMatchPlayers,
  listDominoMatchScores,
  resolveDominoNextStarterOfMatch,
  type DominoMatchPhase,
  type DominoMatchPlayerEntry,
  type DominoMatchScoreEntry,
  type DominoMatchState,
} from './dominoMatch.js'
import type { DominoMatchEvent, DominoMatchLevelEvent } from './dominoMatchCommands.js'
import { getDominoPlayerControl, getDominoPlayerStatus, type DominoRoundAward } from './dominoMatchPlayers.js'
import type { DominoRoundSummary } from './dominoScoring.js'
import { DominoEngineError } from './dominoTiles.js'

/** Изгледът на рунда в мача: като `DominoRoundView`, но прекъснатият от победа на последния останал рунд е 'abandoned'. */
export type DominoMatchRoundView = Omit<DominoRoundView, 'status'> & { status: DominoRoundStatus | 'abandoned' }

/**
 * Публичните срокове (абсолютни времена на сървъра в ms) по вида на дължимото действие; null при приключил мач (Етап 3Г).
 * 'bot-turn' няма активен човешки таймер: `resumeBefore` е човешкият срок само за временно заместен на ход (до кога `resume` е незабавно; null за
 * напуснал), `resumePending` — чака ли отложено връщане. Срокът на бота не се показва.
 */
export type DominoMatchTimingView =
  | { kind: 'deal'; roundNo: number; startedAt: number; endsAt: number }
  | { kind: 'human-turn'; roundNo: number; turnSeq: number; playerId: string; startedAt: number; deadlineAt: number }
  | { kind: 'bot-turn'; roundNo: number; turnSeq: number; playerId: string; startedAt: number; resumeBefore: number | null; resumePending: boolean }
  | { kind: 'pause'; roundNo: number; startedAt: number; endsAt: number }

export type DominoMatchView = {
  matchId: string
  phase: DominoMatchPhase
  roundNo: number
  targetScore: number
  /** Времето за ход в секунди (фиксирано при старта). */
  turnSeconds: number
  /** Активният срок (раздаване, ход или пауза); null при приключил мач. */
  timing: DominoMatchTimingView | null
  initialPlayerCount: 2 | 4
  /** Натрупаните точки по реда на масата (и на напусналите — като история). */
  scores: DominoMatchScoreEntry[]
  /**
   * Всички първоначални участници по реда на масата: статус ('active' | 'leaving' | 'eliminated'), управление ('human' | 'bot'), поколение на
   * управлението, дали може да се върне (временно заместен в незавършен мач) и точки.
   */
  players: DominoMatchPlayerEntry[]
  /** Защитеният изглед на текущия рунд (при пауза и край с цел — на приключилия; при победа на последния останал по време на рунд — 'abandoned'). */
  round: DominoMatchRoundView
  /** Математическото обобщение на приключилия рунд — само когато рундът в `round` е приключил; иначе null. */
  lastRound: DominoRoundSummary | null
  /** Какво реално е начислено за приключилия рунд (при бот на напуснал победител и при равенство — нищо); null точно когато `lastRound` е null. */
  lastRoundAward: DominoRoundAward | null
  /** Само при 'round-pause': колко трае паузата и кой започва следващия рунд (с отчитане на елиминираните). */
  pause: { roundNo: number; durationMs: number; nextStarterId: string } | null
  /** Само при 'finished'. */
  result: { winnerId: string; reason: 'target' | 'last-remaining'; winnerControlledByBot: boolean } | null
}

/** Събитие така, както го вижда конкретен получател. */
export type DominoMatchEventView = DominoRoundEventView | DominoMatchLevelEvent

const ROUND_EVENT_TYPES: readonly string[] = ['tile-placed', 'tile-drawn', 'turn-passed', 'turn-started', 'round-ended']

/**
 * Изгледът на `viewerId`; участник с право да играе → собствена ръка и действия (без действия, докато мястото е под бот),
 * иначе (или `null`, или напуснал) → само публичното.
 */
export function createDominoMatchView(state: DominoMatchState, viewerId: string | null): DominoMatchView {
  assertDominoMatchState(state)
  const departed = viewerId !== null && getDominoPlayerStatus(state.statuses, viewerId) !== null && getDominoPlayerStatus(state.statuses, viewerId) !== 'active'
  const baseView = createDominoRoundView(state.round, departed ? null : viewerId)
  const botControlled = viewerId !== null && !departed && getDominoPlayerControl(state.control, viewerId) === 'bot'
  // Временно заместеният вижда ръката си, но не може да действа (първо `resume`).
  const roundView: DominoRoundView = baseView.own !== null && botControlled
    ? { ...baseView, own: { hand: baseView.own.hand, actions: { moves: [], draw: null } } }
    : baseView
  const abandoned = state.phase === 'finished' && state.round.status === 'playing'
  const round: DominoMatchRoundView = abandoned
    ? {
        ...roundView,
        status: 'abandoned',
        currentPlayerId: null,
        turn: null,
        own: roundView.own === null ? null : { hand: roundView.own.hand, actions: { moves: [], draw: null } },
      }
    : roundView
  const roundFinished = state.round.status === 'finished'
  return {
    matchId: state.matchId,
    phase: state.phase,
    roundNo: state.roundNo,
    targetScore: state.config.targetScore,
    turnSeconds: state.config.turnSeconds,
    timing: timingView(state),
    initialPlayerCount: state.initialPlayerCount,
    scores: listDominoMatchScores(state),
    players: listDominoMatchPlayers(state),
    round,
    lastRound: roundFinished ? cloneDominoRoundSummary(state.lastRound!) : null,
    lastRoundAward: roundFinished ? cloneDominoRoundAward(state.lastRoundAward!) : null,
    pause: state.phase === 'round-pause'
      ? { roundNo: state.round.roundNo, durationMs: state.config.roundPauseMs, nextStarterId: resolveDominoNextStarterOfMatch(state)! }
      : null,
    result: state.result === null ? null : { winnerId: state.result.winnerId, reason: state.result.reason, winnerControlledByBot: state.result.winnerControlledByBot },
  }
}

/**
 * Събитията за конкретен получател. Събитията на рунда минават през проекцията на рунда (теглещият получава плочката, останалите —
 * само позицията и броячите); събитията на мача са публични и се копират. Суровите събития не са публичен протокол.
 * `state` е състоянието СЛЕД прехода: напусналият участник е наблюдател и не получава плочки (дори ботът на мястото му да тегли).
 */
export function projectDominoMatchEvents(events: readonly DominoMatchEvent[], viewerId: string | null, state: DominoMatchState): DominoMatchEventView[] {
  if (typeof state !== 'object' || state === null || typeof state.statuses !== 'object' || state.statuses === null) {
    throw new DominoEngineError('invalid-input', 'state: expected the match state after the transition')
  }
  const status = viewerId === null ? null : getDominoPlayerStatus(state.statuses, viewerId)
  const effectiveViewer = status !== null && status !== 'active' ? null : viewerId
  return events.map((event): DominoMatchEventView => {
    if (ROUND_EVENT_TYPES.includes(event.type)) return projectDominoRoundEvents([event as DominoRoundEvent], effectiveViewer)[0]!
    switch (event.type) {
      case 'round-scored':
        return {
          type: 'round-scored',
          summary: cloneDominoRoundSummary(event.summary),
          scores: event.scores.map((entry) => ({ playerId: entry.playerId, score: entry.score })),
          award: cloneDominoRoundAward(event.award),
        }
      case 'round-pause-started':
        return { type: 'round-pause-started', roundNo: event.roundNo, durationMs: event.durationMs, nextStarterId: event.nextStarterId }
      case 'match-finished':
        return { type: 'match-finished', winnerId: event.winnerId, reason: event.reason, winnerControlledByBot: event.winnerControlledByBot, scores: event.scores.map((entry) => ({ playerId: entry.playerId, score: entry.score })) }
      case 'round-started':
        return { type: 'round-started', roundNo: event.roundNo, starterId: event.starterId, turnSeq: event.turnSeq }
      case 'player-left':
        return { type: 'player-left', playerId: event.playerId, status: event.status, nextStarterId: event.nextStarterId }
      case 'player-eliminated':
        return { type: 'player-eliminated', playerId: event.playerId }
      case 'deal-ended':
        return { type: 'deal-ended', roundNo: event.roundNo, turnSeq: event.turnSeq, playerId: event.playerId, deadlineAt: event.deadlineAt }
      case 'turn-expired':
        return { type: 'turn-expired', roundNo: event.roundNo, turnSeq: event.turnSeq, playerId: event.playerId }
      case 'control-changed':
        return { type: 'control-changed', playerId: event.playerId, control: event.control, reason: event.reason }
      case 'resume-deferred':
        return { type: 'resume-deferred', playerId: event.playerId, roundNo: event.roundNo, turnSeq: event.turnSeq }
      default:
        throw new DominoEngineError('invalid-input', 'event: unknown event type')
    }
  })
}

/** Публичните срокове по вида на дължимото действие (без срока на бота и вътрешни полета). */
function timingView(state: DominoMatchState): DominoMatchTimingView | null {
  const timing = state.timing
  if (timing === null) return null
  if (timing.kind === 'turn') {
    const playerId = state.round.currentPlayerId!
    const base = { roundNo: timing.roundNo, turnSeq: timing.turnSeq, playerId, startedAt: timing.startedAt }
    if (timing.botActionAt === null) return { kind: 'human-turn', ...base, deadlineAt: timing.deadlineAt }
    const replaced = state.statuses[playerId] === 'active'
    return { kind: 'bot-turn', ...base, resumeBefore: replaced ? timing.deadlineAt : null, resumePending: timing.resumeRequestedAt !== null }
  }
  return { kind: timing.kind, roundNo: timing.roundNo, startedAt: timing.startedAt, endsAt: timing.endsAt }
}

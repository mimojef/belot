/**
 * Общи помощници за тестовете на бота в Домино (Етап 3Д). ТЕСТОВ код — извън двигателя; никога не се импортира от продуктовия код.
 *
 * От Етап 3Д няма отделен канал за единично действие на бот. Ходът на бота се довършва САМО от системните `turn-timeout` и `bot-act`
 * (цял ход в един преход, през `completeDominoTurnByBot`). Затова тук са:
 *   • `getTestBotTurn(state)` — кое място под бот е на ход и какво вижда то (наследникът на старото `getDominoBotTurn`; само за тестове);
 *   • `runBotAct(state, strategy?)` — прилага ДЪЛЖИМОТО `bot-act` на мача в най-ранния допустим момент (с инжектирана стратегия или с продуктовата);
 *   • `randomViewStrategy(rng)` — ДОВЕРЕН СИМУЛАТОР на бот: произволен позволен избор от изгледа на мястото (не е продуктова стратегия);
 *   • `FALLBACK_STRATEGY` — стратегията „първият позволен ход“ (старото поведение без стратегия), за оракули, които очакват резервния ход.
 */
import {
  applyDominoSystemCommand,
  assertDominoMatchState,
  chooseDominoFallbackBotDecision,
  createDominoRoundView,
  getDominoNextDueAction,
  type DominoBotDecision,
  type DominoBotStrategy,
  type DominoMatchCommandResult,
  type DominoMatchState,
  type DominoRoundView,
} from '../src/games/domino/engine/index.js'

export type TestBotTurn = { playerId: string; view: DominoRoundView }

/** Стратегията „първият позволен ход“ — резервният ход на двигателя, подаден изрично (преди 3Д това беше поведението без стратегия). */
export const FALLBACK_STRATEGY: DominoBotStrategy = chooseDominoFallbackBotDecision

/** Мястото под бот на ход (временно заместен или напуснал) и изгледът му; иначе null. Повредено състояние → 'invariant-violation'. */
export function getTestBotTurn(state: DominoMatchState): TestBotTurn | null {
  assertDominoMatchState(state)
  if (state.phase !== 'round-active' || state.timing === null || state.timing.kind !== 'turn') return null
  const playerId = state.round.currentPlayerId
  if (playerId === null || state.control[playerId] !== 'bot') return null
  return { playerId, view: createDominoRoundView(state.round, playerId) }
}

/** Дължимото `bot-act` на мача и най-ранният допустим момент за него (не по-рано от срока на бота и от последния приет преход); иначе null. */
export function dueBotAct(state: DominoMatchState): { command: Record<string, unknown>; now: number } | null {
  const due = getDominoNextDueAction(state)
  if (due === null || due.kind !== 'bot-act') return null
  return { command: { ...due.command }, now: Math.max(state.updatedAt + 1, due.dueAt) }
}

/**
 * Прилага дължимото `bot-act` на мача: ботът довършва ЦЕЛИЯ ход на мястото си в един преход. `strategy` е инжектирана стратегия (тестова среда);
 * без нея ботът ползва продуктовата. Няма дължимо `bot-act` → грешка на теста.
 */
export function runBotAct(state: DominoMatchState, strategy?: DominoBotStrategy, now?: number): DominoMatchCommandResult {
  const due = dueBotAct(state)
  if (due === null) throw new Error('runBotAct: no bot-act is due')
  return applyDominoSystemCommand(state, due.command, { now: now ?? due.now, botStrategy: strategy })
}

/** Решението за действие в команда на играч с идентичността на хода от изгледа (както я подава клиент). */
export function commandOfDecision(view: DominoRoundView, decision: DominoBotDecision, matchId?: string): Record<string, unknown> {
  const turn = view.turn!
  const base: Record<string, unknown> = { playerId: view.viewer.playerId!, roundNo: turn.roundNo, turnSeq: turn.turnSeq, step: turn.step }
  if (matchId !== undefined) base.matchId = matchId
  if (decision.action === 'draw') return { type: 'draw', ...base, slotId: decision.slotId }
  return decision.end === undefined ? { type: 'place', ...base, tile: decision.tile } : { type: 'place', ...base, tile: decision.tile, end: decision.end }
}

/** ДОВЕРЕН СИМУЛАТОР на бот: произволен позволен избор от изгледа на мястото със зададения източник. Не е продуктова стратегия. */
export function randomViewStrategy(rng: () => number): DominoBotStrategy {
  return (view: DominoRoundView): DominoBotDecision => {
    const actions = view.own!.actions
    if (actions.moves.length > 0) {
      const move = actions.moves[Math.floor(rng() * actions.moves.length)]!
      return move.end === 'root' ? { action: 'place', tile: move.tile } : { action: 'place', tile: move.tile, end: move.end }
    }
    const slotIds = actions.draw!.slotIds
    return { action: 'draw', slotId: slotIds[Math.floor(rng() * slotIds.length)]! }
  }
}

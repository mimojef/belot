// Домино — тестова маса с изкуствен часовник и детерминиран модел на действията (Етап 4Б). ТЕСТОВ код — извън `src`.
// Копие на модела от check:domino-persistence-stage4a (там остава непроменен): `decide` / `calm` избират следващото действие като чиста функция
// от състоянието и предварително изтеглени числа; `Table` прилага действията през двигателя и брои приетите преходи (ревизията = 1 + преходите).
import {
  applyDominoClientCommand,
  applyDominoSystemCommand,
  createDominoRoundView,
  createDominoStartNextRoundCommand,
  getDominoNextDueAction,
  isDominoResumePending,
  startDominoMatch,
  type DominoBotDecision,
  type DominoMatchCommandResult,
  type DominoMatchEvent,
  type DominoMatchState,
  type DominoRandomSource,
} from '../src/games/domino/engine/index.js'
import { commandOfDecision } from './dominoTestBot.js'
import { createSeededDominoRandomSourceForTests } from './dominoTestRandom.js'

export const PLAYER_IDS = ['ann', 'bob', 'cid', 'dan']
export const idsFor = (n: number): string[] => PLAYER_IDS.slice(0, n)
export const T0 = 1_700_000_000_000
export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

export const seeded = (seed: number): DominoRandomSource => createSeededDominoRandomSourceForTests(seed)

export function makeRng(seed: number): () => number {
  let a = (seed ^ 0x9e3779b9) >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type Accepted = Extract<DominoMatchCommandResult, { status: 'accepted' }>

export function accepted(result: DominoMatchCommandResult, message: string): Accepted {
  if (result.status !== 'accepted') throw new Error(`${message}: rejected (${result.reason}: ${result.message})`)
  return result
}

export const system = (state: DominoMatchState, command: unknown, now: number, random?: DominoRandomSource): DominoMatchCommandResult =>
  applyDominoSystemCommand(state, command, random === undefined ? { now } : { now, random })
export const client = (state: DominoMatchState, command: unknown, now: number, actorId: string): DominoMatchCommandResult =>
  applyDominoClientCommand(state, command, { actorId, now })
export const isTurn = (state: DominoMatchState): boolean => state.phase === 'round-active' && state.timing !== null && state.timing.kind === 'turn'
export const turnTimingOf = (state: DominoMatchState): Extract<NonNullable<DominoMatchState['timing']>, { kind: 'turn' }> => {
  const timing = state.timing
  if (timing === null || timing.kind !== 'turn') throw new Error('turn timing expected')
  return timing
}
export const botOnTurn = (state: DominoMatchState): boolean => isTurn(state) && state.control[state.round.currentPlayerId!] === 'bot'
export const humanOnTurn = (state: DominoMatchState): boolean => isTurn(state) && state.control[state.round.currentPlayerId!] === 'human'

/** Действие на модела: вид, доверено време и (за човешки ход) решението. */
export type Action = { kind: 'leave' | 'resume' | 'next-round' | 'deal-end' | 'bot-act' | 'timeout' | 'human'; at: number; playerId?: string; decision?: DominoBotDecision }

export function pickDecision(state: DominoMatchState, playerId: string, u: number): DominoBotDecision {
  const own = createDominoRoundView(state.round, playerId).own!
  const moves = own.actions.moves
  if (moves.length > 0) {
    const move = moves[Math.floor(u * moves.length)]!
    return move.end === 'root' ? { action: 'place', tile: move.tile } : { action: 'place', tile: move.tile, end: move.end }
  }
  const slots = own.actions.draw!.slotIds
  return { action: 'draw', slotId: slots[Math.floor(u * slots.length)]! }
}

export const drawNumbers = (rng: () => number): number[] => Array.from({ length: 8 }, () => rng())

/** Следващото действие — чиста функция от състоянието и числата; всички времена са относителни към състоянието. */
export function decide(state: DominoMatchState, r: readonly number[]): Action {
  const at0 = state.updatedAt
  const n = state.playerOrder.length
  const actives = state.playerOrder.filter((id) => state.statuses[id] === 'active')
  if (r[0]! < (n === 2 ? 0.004 : 0.006)) return { kind: 'leave', playerId: actives[Math.floor(r[1]! * actives.length)]!, at: at0 + 1 + Math.floor(r[2]! * 50) }
  const current = isTurn(state) ? state.round.currentPlayerId : null
  const replacedIdle = actives.filter((id) => state.control[id] === 'bot' && id !== current)
  if (replacedIdle.length > 0 && r[3]! < 0.08) return { kind: 'resume', playerId: replacedIdle[Math.floor(r[1]! * replacedIdle.length)]!, at: at0 + 1 + Math.floor(r[2]! * 50) }
  const timing = state.timing!
  if (state.phase === 'round-pause' && timing.kind === 'pause') return { kind: 'next-round', at: Math.max(at0, timing.endsAt) }
  if (timing.kind === 'deal') return { kind: 'deal-end', at: Math.max(at0, timing.endsAt) }
  const turn = turnTimingOf(state)
  const mover = state.round.currentPlayerId!
  const due = getDominoNextDueAction(state)!
  if (due.kind === 'bot-act') {
    if (state.statuses[mover] === 'active' && !isDominoResumePending(state, mover) && r[4]! < 0.2) return { kind: 'resume', playerId: mover, at: Math.max(at0, turn.deadlineAt + 1 + Math.floor(r[5]! * 40)) }
    return { kind: 'bot-act', at: Math.max(at0, due.dueAt) }
  }
  const remaining = turn.deadlineAt - at0
  if (r[4]! < 0.07 || remaining <= 1) return { kind: 'timeout', at: Math.max(at0, turn.deadlineAt) }
  return { kind: 'human', at: at0 + 1 + Math.floor(r[5]! * Math.min(remaining - 1, 6000)), decision: pickDecision(state, mover, r[6]!) }
}

/** „Спокоен“ модел: без напускания, връщания и timeout (освен при изчерпано време). */
export function calm(state: DominoMatchState, u: number, thinkMs = 1200): Action {
  const timing = state.timing!
  if (state.phase === 'round-pause' && timing.kind === 'pause') return { kind: 'next-round', at: Math.max(state.updatedAt, timing.endsAt) }
  if (timing.kind === 'deal') return { kind: 'deal-end', at: Math.max(state.updatedAt, timing.endsAt) }
  const due = getDominoNextDueAction(state)!
  if (due.kind === 'bot-act') return { kind: 'bot-act', at: Math.max(state.updatedAt, due.dueAt) }
  const remaining = turnTimingOf(state).deadlineAt - state.updatedAt
  if (remaining <= 1) return { kind: 'timeout', at: Math.max(state.updatedAt, turnTimingOf(state).deadlineAt) }
  return { kind: 'human', at: state.updatedAt + Math.min(thinkMs, remaining - 1), decision: pickDecision(state, state.round.currentPlayerId!, u) }
}

export type TableOptions = { start?: number; matchId?: string; targetScore?: number; turnSeconds?: number; dealMs?: number; roundPauseMs?: number; playerIds?: string[] }

/** Маса с изкуствен часовник: състоянието на двигателя и броят приети преходи (ревизията = 1 + преходите). */
export class Table {
  state: DominoMatchState
  transitions = 0
  readonly random: DominoRandomSource
  readonly rng: () => number
  constructor(n: 2 | 4, seed: number, options: TableOptions = {}) {
    this.random = seeded(seed)
    this.rng = makeRng(seed * 31 + n)
    const { start = T0, matchId = `m-${n}-${seed}`, playerIds = idsFor(n), ...rest } = options
    this.state = startDominoMatch({ matchId, playerIds, random: this.random, seedSource: seeded(seed + 7777), now: start, ...rest })
  }
  get revision(): number { return 1 + this.transitions }
  take(result: DominoMatchCommandResult, label: string): DominoMatchEvent[] {
    const outcome = accepted(result, label)
    this.state = outcome.state
    this.transitions += 1
    return outcome.events
  }
  apply(action: Action): DominoMatchEvent[] {
    const state = this.state
    const label = `${state.matchId} ${action.kind}@${action.at}`
    switch (action.kind) {
      case 'leave':
        return this.take(client(state, { type: 'leave', matchId: state.matchId, playerId: action.playerId }, action.at, action.playerId!), label)
      case 'resume':
        return this.take(client(state, { type: 'resume', matchId: state.matchId, playerId: action.playerId, controlEpoch: state.controlEpoch[action.playerId!] }, action.at, action.playerId!), label)
      case 'next-round':
        return this.take(system(state, createDominoStartNextRoundCommand(state), action.at, this.random), label)
      case 'deal-end':
        return this.take(system(state, { type: 'deal-end', matchId: state.matchId, roundNo: state.round.roundNo }, action.at), label)
      case 'bot-act':
      case 'timeout':
        return this.take(system(state, getDominoNextDueAction(state)!.command, action.at), label)
      case 'human': {
        const mover = state.round.currentPlayerId!
        const view = createDominoRoundView(state.round, mover)
        return this.take(client(state, commandOfDecision(view, action.decision!, state.matchId), action.at, mover), label)
      }
    }
  }
  /** Спокойно напредване до условието (true) или до края на мача (false). */
  until(predicate: (state: DominoMatchState) => boolean, limit = 6000): boolean {
    for (let guard = 0; guard < limit; guard += 1) {
      if (predicate(this.state)) return true
      if (this.state.phase === 'finished') return false
      this.apply(calm(this.state, this.rng()))
    }
    throw new Error('the match did not reach the condition')
  }
  timeout(): DominoMatchEvent[] {
    return this.apply({ kind: 'timeout', at: Math.max(this.state.updatedAt, turnTimingOf(this.state).deadlineAt) })
  }
}

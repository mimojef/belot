// Сценарии за визуалните проверки на игровото поле на Домино (Етап 7Б): РЕАЛНИЯТ двигател (чрез тестовата маса `Table`) произвежда защитени изгледи за различни ситуации; клиентът ги показва.
// Само тестов код (извън `src`). Използва се от checkDominoBoardBrowser7B.ts.
import { createDominoMatchView, type DominoMatchState } from '../server/src/games/domino/engine/index.js'
import { Table, humanOnTurn, idsFor, SECOND } from '../server/scripts/dominoTestTable.js'

export type ScenarioMessage = { type: 'domino_match_state'; matchId: string; cause: 'update'; revision: number; prevRevision: number; resync: boolean; view: unknown; events: unknown[] }
export type Scenario = { name: string; viewer: string; players: number; table: Table; message: ScenarioMessage; now: number }

export const NAMES: Record<string, string> = { ann: 'Анна', bob: 'Борис', cid: 'Цвети', dan: 'Дани' }

export function messageFor(table: Table, viewer: string): ScenarioMessage {
  return { type: 'domino_match_state', matchId: table.state.matchId, cause: 'update', revision: table.revision, prevRevision: table.revision - 1, resync: true, view: createDominoMatchView(table.state, viewer), events: [] }
}

function nowFor(state: DominoMatchState): number {
  const timing = state.timing
  if (timing === null) return state.updatedAt
  if (timing.kind === 'turn') return timing.startedAt + 6 * SECOND
  if (timing.kind === 'deal' || timing.kind === 'pause') return timing.startedAt + 1 * SECOND
  return state.updatedAt
}

const chainLength = (state: DominoMatchState): number => state.round.chain.tiles.length
const ownActions = (state: DominoMatchState, id: string) => createDominoMatchView(state, id).round.own?.actions
const myTurn = (id: string) => (state: DominoMatchState): boolean => humanOnTurn(state) && state.round.currentPlayerId === id

/** Първият seed, за който условието е достижимо (двигателят е детерминиран по seed). */
function find(count: 2 | 4, build: (table: Table) => boolean, options: { targetScore?: number } = {}): Table {
  for (let seed = 1; seed < 400; seed += 1) {
    const table = new Table(count, seed, { matchId: `vis-${count}-${seed}`, turnSeconds: 30, ...options })
    try { if (build(table)) return table } catch { /* следващият seed */ }
  }
  throw new Error('no seed reaches the scenario')
}

export function buildScenarios(): Scenario[] {
  const out: Scenario[] = []
  const add = (name: string, viewer: string, players: number, table: Table): void => {
    out.push({ name, viewer, players, table, message: messageFor(table, viewer), now: nowFor(table.state) })
  }

  // 4 играча: откриване — празна верига, моя ред (първата плочка е без избор на край)
  add('opening', 'ann', 4, find(4, (t) => t.until((s) => myTurn('ann')(s) && chainLength(s) === 0)))
  // 4 играча: мой ход с допустими ходове, верига от няколко плочки
  add('four-players', 'ann', 4, find(4, (t) => t.until((s) => myTurn('ann')(s) && chainLength(s) >= 7 && (ownActions(s, 'ann')?.moves.length ?? 0) >= 2)))
  // 2 играча: мой ход, плочка с два допустими края
  add('two-players-choice', 'ann', 2, find(2, (t) => t.until((s) => myTurn('ann')(s) && chainLength(s) >= 9 && (ownActions(s, 'ann')?.moves ?? []).some((m, i, all) => all.some((n, j) => j !== i && n.tile === m.tile)))))
  // 2 играча: дълга верига (≥ 20)
  add('two-players-long-chain', 'ann', 2, find(2, (t) => t.until((s) => myTurn('ann')(s) && chainLength(s) >= 20)))
  // 2 играча: теглене от купчината
  add('draw-popup', 'ann', 2, find(2, (t) => t.until((s) => myTurn('ann')(s) && chainLength(s) >= 2 && (ownActions(s, 'ann')?.draw?.slotIds.length ?? 0) > 0)))
  // 3 останали играча (един от 4 е напуснал)
  add('three-players', 'ann', 3, find(4, (t) => {
    t.apply({ kind: 'leave', playerId: 'dan', at: t.state.updatedAt + 5 })
    return t.until((s) => s.round.playerOrder.length === 3 && myTurn('ann')(s) && chainLength(s) >= 4)
  }))
  // 2 играча: пауза между рундовете
  add('round-pause', 'ann', 2, find(2, (t) => t.until((s) => s.phase === 'round-pause'), { targetScore: 200 }))
  // 4 играча: приключен мач (малка цел)
  add('match-finished', 'ann', 4, find(4, (t) => { t.until((s) => s.phase === 'finished', 8000); return t.state.result?.winnerId === 'ann' }, { targetScore: 20 }))
  // 2 играча: ботът е поел мястото ми (изтекло време)
  add('bot-takeover', 'ann', 2, find(2, (t) => { t.until((s) => myTurn('ann')(s) && chainLength(s) >= 3); t.timeout(); return t.state.control.ann === 'bot' }))
  // 2 играча: ход на противника (таймер на неговото място)
  add('opponent-turn', 'ann', 2, find(2, (t) => t.until((s) => myTurn('bob')(s) && chainLength(s) >= 5)))
  return out
}

/**
 * Сценарии за подредбата на веригата върху малък екран: 2, 3 и 4 играчи, мой ход, ДЪЛГА верига (колкото се достига от реалния двигател — най-голямата от `lengths`), плюс средна верига.
 * Играчите (3) се получават от мач за четирима, в който един е напуснал.
 */
export function buildChainFitScenarios(lengths: readonly number[] = [26, 24, 22, 20, 18]): Scenario[] {
  const out: Scenario[] = []
  const add = (name: string, players: number, table: Table): void => {
    out.push({ name, viewer: 'ann', players, table, message: messageFor(table, 'ann'), now: nowFor(table.state) })
  }
  const longest = (count: 2 | 4, leave: boolean): Table => {
    for (const length of lengths) {
      try {
        return find(count, (t) => {
          if (leave) t.apply({ kind: 'leave', playerId: 'dan', at: t.state.updatedAt + 5 })
          return t.until((s) => myTurn('ann')(s) && chainLength(s) >= length && (!leave || s.round.playerOrder.length === 3))
        })
      } catch { /* по-къса верига */ }
    }
    throw new Error('no seed reaches a long chain')
  }
  add('two-long', 2, longest(2, false))
  add('three-long', 3, longest(4, true))
  add('four-long', 4, longest(4, false))
  add('two-medium', 2, find(2, (t) => t.until((s) => myTurn('ann')(s) && chainLength(s) >= 12)))
  add('four-medium', 4, find(4, (t) => t.until((s) => myTurn('ann')(s) && chainLength(s) >= 12)))
  return out
}

export { idsFor }

// Домино — ТОЧКУВАНЕ НА ПРИКЛЮЧИЛ РУНД (чиста логика; Етап 2А).
//
// Определя от ПРИКЛЮЧИЛО състояние на рунд: сбора на оставащите точки на всеки играч, победителя (или равенство),
// начислените точки, обобщението за бъдещия интерфейс и кой започва следващия рунд. НЕ натрупва точки към резултата на играчите
// (Етап 2Б), НЕ стартира следващия рунд, НЕ знае за мач, цел, таймери, ботове, напускане и елиминиране (Етап 2В).
//
// Правила (виж docs/domino-architecture.md, раздел 4):
//   • Последна плочка: победител е играчът с ПРАЗНА ръка; точките са сборът от плочките на ВСИЧКИ противници. Победителят не се
//     определя по сбор: празна ръка не е „ръка със сбор 0“ — играч, който още държи 0:0, не е изиграл всичките си плочки.
//   • Блокиране: победител е единственият играч с най-малък сбор; точките са (сборът на всички противници) − (собственият сбор на
//     победителя), ВЕДНЪЖ. При равенство за най-малкия сбор (двама или повече) няма победител и няма точки; следващия рунд започва
//     същият играч, който е започнал този. Равенство само между загубилите не променя нищо.
//   • Плочките в купчината никога не участват в точкуването и никога не се разкриват.
//   • Следващият рунд започва победителят; при равенство — предишният започващ. Началната плочка е по избор (без задължителна двойна).
//
// Обобщението разкрива оставащите ръце — затова се създава САМО за приключил рунд (иначе грешка). То не съдържа купчината,
// идентификаторите на позициите, задължителната плочка, паметта за последната команда или друго вътрешно състояние.
//
// Всички функции са чисти: входът не се променя, резултатът не споделя обекти с него, няма скрито състояние. Резултатът е
// обикновени данни (JSON без загуба).

import { DOMINO_MAX_DEAL_PLAYERS, DOMINO_MAX_PLAYER_ID_LENGTH, DOMINO_MIN_DEAL_PLAYERS } from './dominoDeal.js'
import { assertDominoRoundState, type DominoRoundState } from './dominoRound.js'
import { DOMINO_TILE_COUNT, DominoEngineError, dominoPipSum, isDominoTileId } from './dominoTiles.js'

export type DominoRoundEndReason = 'domino' | 'blocked'

/** Оставащите плочки на играча (в реда на ръката) и сборът им. Празен списък е празна ръка (сбор 0, но победа само при последна плочка). */
export type DominoRoundPlayerSummary = { playerId: string; tiles: number[]; pips: number }

/** Победител с начислени точки или равенство за най-малкия сбор при блокиране (без победител, без точки). */
export type DominoRoundResult =
  | { kind: 'winner'; winnerId: string; awardedPoints: number }
  | { kind: 'tie'; tiedPlayerIds: string[]; awardedPoints: 0 }

export type DominoNextStarterReason = 'winner' | 'repeat-starter'

export type DominoRoundSummary = {
  roundNo: number
  endReason: DominoRoundEndReason
  /** Кой е започнал този рунд (при равенство започва отново). */
  starterId: string
  /** Играчите по часовниковата стрелка (реда на рунда). */
  players: DominoRoundPlayerSummary[]
  result: DominoRoundResult
  /** Предвиденият започващ играч на следващия рунд ПРЕДИ обработка на напускане/елиминиране (Етап 2В). Плочката му е по избор. */
  nextStarter: { playerId: string; reason: DominoNextStarterReason }
}

export type DominoRoundSummaryViolationCode = 'summary-structure' | 'summary-players' | 'summary-tiles' | 'summary-result' | 'summary-next'
export type DominoRoundSummaryViolation = { code: DominoRoundSummaryViolationCode; message: string }

const SUMMARY_KEYS = ['roundNo', 'endReason', 'starterId', 'players', 'result', 'nextStarter'] as const
const PLAYER_KEYS = ['playerId', 'tiles', 'pips'] as const

/**
 * Точкува приключил рунд. Активен рунд → 'invalid-input'; повредено състояние → 'invariant-violation' (състоянието се проверява
 * първо). Не променя входа.
 */
export function scoreDominoRound(state: DominoRoundState): DominoRoundSummary {
  assertDominoRoundState(state)
  if (state.status !== 'finished' || state.end === null) throw new DominoEngineError('invalid-input', 'scoring: the round has not ended')
  const players: DominoRoundPlayerSummary[] = state.playerOrder.map((playerId) => {
    const tiles = [...state.hands[playerId]!]
    return { playerId, tiles, pips: dominoPipSum(tiles) }
  })
  // При последна плочка победителят е определен от самия край на рунда (проверен: единствен с празна ръка), не от сбор.
  const result = deriveResult(state.end.reason, players, state.end.reason === 'domino' ? state.end.winnerId : null)
  return {
    roundNo: state.roundNo,
    endReason: state.end.reason,
    starterId: state.starterId,
    players,
    result,
    nextStarter: deriveNextStarter(result, state.starterId),
  }
}

/** Нарушенията на обобщение (празен списък — валидно). Приема всякакъв вход; не хвърля. Проверява и съгласуваността на изчисленото. */
export function findDominoRoundSummaryViolations(input: unknown): DominoRoundSummaryViolation[] {
  const violations: DominoRoundSummaryViolation[] = []
  const add = (code: DominoRoundSummaryViolationCode, message: string): void => { violations.push({ code, message }) }
  try {
    inspectSummary(input, add)
  } catch {
    add('summary-structure', 'summary: unreadable')
  }
  return violations
}

/** Хвърля 'invariant-violation' с всички нарушения. */
export function assertDominoRoundSummary(input: unknown): asserts input is DominoRoundSummary {
  const violations = findDominoRoundSummaryViolations(input)
  if (violations.length > 0) throw new DominoEngineError('invariant-violation', violations.map((violation) => `${violation.code}: ${violation.message}`).join('; '))
}

function inspectSummary(input: unknown, add: (code: DominoRoundSummaryViolationCode, message: string) => void): void {
  if (!isRecord(input)) return add('summary-structure', 'summary: expected an object')
  if (!hasExactKeys(input, SUMMARY_KEYS)) return add('summary-structure', 'summary: unexpected or missing fields')
  const { roundNo, endReason, starterId, players, result, nextStarter } = input
  if (!isPositiveSafeInt(roundNo)) add('summary-structure', 'roundNo: expected a positive integer')
  if (endReason !== 'domino' && endReason !== 'blocked') add('summary-structure', 'endReason: expected "domino" or "blocked"')
  if (!Array.isArray(players) || players.length < DOMINO_MIN_DEAL_PLAYERS || players.length > DOMINO_MAX_DEAL_PLAYERS) {
    return add('summary-players', `players: expected ${DOMINO_MIN_DEAL_PLAYERS}..${DOMINO_MAX_DEAL_PLAYERS} players`)
  }
  const ids = new Set<string>()
  const seenTiles = new Set<number>()
  const typedPlayers: DominoRoundPlayerSummary[] = []
  let playersOk = true
  for (const entry of players as unknown[]) {
    if (!isRecord(entry) || !hasExactKeys(entry, PLAYER_KEYS)) { playersOk = false; add('summary-players', 'players: expected { playerId, tiles, pips }'); continue }
    const { playerId, tiles, pips } = entry
    if (typeof playerId !== 'string' || playerId.length > DOMINO_MAX_PLAYER_ID_LENGTH || playerId.trim() === '' || ids.has(playerId)) { playersOk = false; add('summary-players', 'players: expected unique non-empty player ids'); continue }
    ids.add(playerId)
    if (!Array.isArray(tiles) || tiles.length > DOMINO_TILE_COUNT || !isTileIdList(tiles)) { playersOk = false; add('summary-tiles', 'players: tiles must be a list of valid tile ids'); continue }
    for (const tile of tiles as number[]) {
      if (seenTiles.has(tile)) { playersOk = false; add('summary-tiles', 'players: a tile appears twice') } else seenTiles.add(tile)
    }
    if (pips !== dominoPipSum(tiles as number[])) { playersOk = false; add('summary-tiles', 'players: pips do not match the tiles') }
    typedPlayers.push({ playerId, tiles: tiles as number[], pips: pips as number })
  }
  if (typeof starterId !== 'string' || !ids.has(starterId)) { playersOk = false; add('summary-players', 'starterId: must be one of the players') }
  if (!playersOk || (endReason !== 'domino' && endReason !== 'blocked')) return

  // Края на рунда определя кой може да е с празна ръка: при последна плочка — точно един (победителят); при блокиране — никой.
  const empty = typedPlayers.filter((player) => player.tiles.length === 0).map((player) => player.playerId)
  if (endReason === 'domino' ? empty.length !== 1 : empty.length !== 0) return add('summary-result', 'the empty hands do not match the way the round ended')
  const expected = deriveResult(endReason, typedPlayers, endReason === 'domino' ? empty[0]! : null)
  if (!sameResult(result, expected)) add('summary-result', 'result: does not match the remaining tiles')
  const next = deriveNextStarter(expected, starterId as string)
  if (!isRecord(nextStarter) || !hasExactKeys(nextStarter, ['playerId', 'reason']) || nextStarter.playerId !== next.playerId || nextStarter.reason !== next.reason) {
    add('summary-next', 'nextStarter: does not follow from the result')
  }
}

/** Победител и точки (или равенство). `dominoWinnerId` е задължителен при последна плочка и е null при блокиране. */
function deriveResult(endReason: DominoRoundEndReason, players: readonly DominoRoundPlayerSummary[], dominoWinnerId: string | null): DominoRoundResult {
  if (endReason === 'domino') {
    // Точките са сборът на всички противници; купчината не участва (тя дори не е във входа).
    const winnerId = dominoWinnerId!
    return { kind: 'winner', winnerId, awardedPoints: sumOfOthers(players, winnerId) }
  }
  let lowest = Infinity
  for (const player of players) lowest = Math.min(lowest, player.pips)
  const lowestPlayers = players.filter((player) => player.pips === lowest)
  if (lowestPlayers.length > 1) return { kind: 'tie', tiedPlayerIds: lowestPlayers.map((player) => player.playerId), awardedPoints: 0 }
  const winner = lowestPlayers[0]!
  // (сума на сборовете на ВСИЧКИ противници) − (собственият сбор на победителя), веднъж.
  return { kind: 'winner', winnerId: winner.playerId, awardedPoints: sumOfOthers(players, winner.playerId) - winner.pips }
}

function deriveNextStarter(result: DominoRoundResult, starterId: string): { playerId: string; reason: DominoNextStarterReason } {
  return result.kind === 'winner' ? { playerId: result.winnerId, reason: 'winner' } : { playerId: starterId, reason: 'repeat-starter' }
}

function sumOfOthers(players: readonly DominoRoundPlayerSummary[], playerId: string): number {
  let total = 0
  for (const player of players) if (player.playerId !== playerId) total += player.pips
  return total
}

function sameResult(actual: unknown, expected: DominoRoundResult): boolean {
  if (!isRecord(actual)) return false
  if (expected.kind === 'winner') {
    return hasExactKeys(actual, ['kind', 'winnerId', 'awardedPoints']) && actual.kind === 'winner' && actual.winnerId === expected.winnerId && actual.awardedPoints === expected.awardedPoints
  }
  const tied = actual.tiedPlayerIds
  return hasExactKeys(actual, ['kind', 'tiedPlayerIds', 'awardedPoints']) && actual.kind === 'tie' && actual.awardedPoints === 0 &&
    Array.isArray(tied) && tied.length === expected.tiedPlayerIds.length && expected.tiedPlayerIds.every((id, index) => tied[index] === id)
}

/** Всеки елемент (и „дупка“ в разреден масив) е валиден идентификатор на плочка. */
function isTileIdList(list: unknown[]): boolean {
  for (let index = 0; index < list.length; index += 1) if (!isDominoTileId(list[index])) return false
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value)
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

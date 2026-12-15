// Домино — СЪСТОЯНИЕ НА МАЧА: старт, фази, натрупани точки и проверка на съгласуваността (чиста логика; Етап 2Б).
//
// Мачът е поредица от рундове (един `DominoRoundState` от Етап 1Б) с натрупване на точки (обобщение от Етап 2А) до достигане на целта.
// Този модул описва САМО състоянието и неговите инварианти; преходите са в dominoMatchCommands.ts, а защитеният изглед — в dominoMatchView.ts.
//
// Фази (`phase`):
//   • 'round-active' — рундът тече (`round.status === 'playing'`);
//   • 'round-pause'  — рундът е приключил, точките са начислени, целта НЕ е достигната; следва системната команда за следващ рунд;
//   • 'finished'     — победителят е достигнал или надхвърлил целта; мачът е приключил завинаги.
//
// Компактно състояние (само обикновени данни, без история): в `round` стои ТЕКУЩИЯТ рунд, а след приключването му — последният
// приключил рунд (докато не започне следващият); в `lastRound` — обобщението само на последния приключил рунд. Историята на рундовете
// и командите НЕ се пази (Етап 4) — активното състояние не расте с броя изиграни рундове.
//
// Какво проверява `findDominoMatchViolations` (проверимо от самия snapshot): структурата, 2 или 4 различни участници, фиксираната
// конфигурация, ключовете и стойностите на точките, съответствието фаза ↔ рунд ↔ обобщение ↔ крайен резултат, номерата на рунда и
// turnSeq, започващия играч (по правилото за първия рунд; по обобщението за следващите), победителя и точките спрямо целта.
// Какво НЕ може да се възстанови от компактния snapshot (документирано; пази се надеждно от прехода, не от валидатора): идентификаторът
// на мача и конфигурацията (всяка валидна стойност е допустима), точките преди последния рунд и дали точките на последния рунд са
// включени точно веднъж (проверява се само долната граница `точки ≥ начислените`), точките на играчите без победа, кои плочки са били
// раздадени в миналите рундове, и опаковането на скритите плочки между скритите места на текущия рунд (като в 1В).

import { DOMINO_MAX_PLAYER_ID_LENGTH, assertValidDominoPlayerIds } from './dominoDeal.js'
import { determineDominoOpening } from './dominoOpening.js'
import type { DominoRandomSource } from './dominoRandom.js'
import { DOMINO_MAX_TURN_SEQ, cloneDominoRoundState, findDominoRoundViolations, startDominoRound, type DominoRoundState } from './dominoRound.js'
import { findDominoRoundSummaryViolations, scoreDominoRound, type DominoRoundSummary } from './dominoScoring.js'
import { DominoEngineError } from './dominoTiles.js'

export const DOMINO_MATCH_FORMAT_VERSION = 1
export const DOMINO_DEFAULT_TARGET_SCORE_2_PLAYERS = 50
export const DOMINO_DEFAULT_TARGET_SCORE_4_PLAYERS = 100
/** Одобрената пауза между рундовете по подразбиране — 5 секунди. Двигателят само я носи като данни; реалното изчакване е в Етап 3. */
export const DOMINO_DEFAULT_ROUND_PAUSE_MS = 5000
/** Защитни граници на конфигурацията (разумни горни граници, не правило на играта). */
export const DOMINO_MAX_TARGET_SCORE = 1_000_000
export const DOMINO_MAX_ROUND_PAUSE_MS = 60_000

export type DominoMatchPhase = 'round-active' | 'round-pause' | 'finished'

/** Конфигурацията се фиксира при старта на мача и никога не се променя. */
export type DominoMatchConfig = { targetScore: number; roundPauseMs: number }

/** Резултат на приключил мач: точно един победител. (Причината е само 'target' в Етап 2Б; 'last-remaining' идва с Етап 2В.) */
export type DominoMatchResult = { winnerId: string; reason: 'target' }

export type DominoMatchState = {
  formatVersion: 1
  matchId: string
  /** Участниците по часовниковата стрелка; фиксирани за целия мач. */
  playerOrder: string[]
  initialPlayerCount: 2 | 4
  config: DominoMatchConfig
  /** Натрупаните точки по участник. Не се ограничават до целта (62 при цел 50 е допустимо). */
  scores: Record<string, number>
  phase: DominoMatchPhase
  /** Номерът на текущия (или последния приключил) рунд; расте монотонно с 1. */
  roundNo: number
  /** Глобалният turnSeq на мача: последният използван (= този на `round`); следващият рунд започва от него + 1. */
  turnSeq: number
  /** Текущият рунд; при 'round-pause' и 'finished' — последният приключил рунд. */
  round: DominoRoundState
  /** Обобщението на последния приключил рунд (null само докато първият рунд тече). */
  lastRound: DominoRoundSummary | null
  result: DominoMatchResult | null
}

export type DominoMatchStartInput = {
  matchId: string
  playerIds: readonly string[]
  /** Положително цяло число; по подразбиране 50 при 2 и 100 при 4 участници. */
  targetScore?: number
  /** По подразбиране 5000. */
  roundPauseMs?: number
  /** По подразбиране — криптографски източник. */
  random?: DominoRandomSource
}

export type DominoMatchViolationCode = 'match-structure' | 'match-players' | 'match-config' | 'match-scores' | 'match-phase' | 'match-round' | 'match-summary' | 'match-result'
export type DominoMatchViolation = { code: DominoMatchViolationCode; message: string }
export type DominoMatchScoreEntry = { playerId: string; score: number }

const MATCH_KEYS = ['formatVersion', 'matchId', 'playerOrder', 'initialPlayerCount', 'config', 'scores', 'phase', 'roundNo', 'turnSeq', 'round', 'lastRound', 'result'] as const
const CONFIG_KEYS = ['targetScore', 'roundPauseMs'] as const
const RESULT_KEYS = ['winnerId', 'reason'] as const
const CHAIN_KEYS = ['tiles', 'ends'] as const
const CHAIN_ENTRY_KEYS = ['tile', 'side', 'flipped'] as const
const CHAIN_ENDS_KEYS = ['left', 'right'] as const
const BONEYARD_SLOT_KEYS = ['slotId', 'tile'] as const

/** Целта по подразбиране за брой участници (50 при 2, 100 при 4). */
export function defaultDominoTargetScore(playerCount: number): number {
  if (playerCount === 2) return DOMINO_DEFAULT_TARGET_SCORE_2_PLAYERS
  if (playerCount === 4) return DOMINO_DEFAULT_TARGET_SCORE_4_PLAYERS
  throw new DominoEngineError('invalid-input', 'playerCount: a match has 2 or 4 players')
}

/**
 * Започва мач: фиксира участниците, конфигурацията и началните точки (0) и раздава първия рунд — по правилото за първия рунд
 * (най-голяма двойна, иначе най-голям сбор, иначе по-голяма единична стойност; купчината не участва; началната плочка е задължителна).
 * Невалиден вход (1 или 3 участници, повтарящи се или невалидни идентификатори, невалидна цел) → 'invalid-input'.
 */
export function startDominoMatch(input: DominoMatchStartInput): DominoMatchState {
  if (!isRecord(input)) throw new DominoEngineError('invalid-input', 'input: expected an object')
  const matchId: unknown = input.matchId
  const playerIds: unknown = input.playerIds
  const targetScore: unknown = input.targetScore
  const roundPauseMs: unknown = input.roundPauseMs
  if (!isValidMatchId(matchId)) throw new DominoEngineError('invalid-input', `matchId: expected a non-empty string of at most ${DOMINO_MAX_PLAYER_ID_LENGTH} characters`)
  assertValidDominoPlayerIds(playerIds)
  if (playerIds.length !== 2 && playerIds.length !== 4) {
    throw new DominoEngineError('invalid-input', `playerIds: a match starts only with 2 or 4 players, got ${playerIds.length}`)
  }
  const playerCount = playerIds.length as 2 | 4
  const config: DominoMatchConfig = {
    targetScore: targetScore === undefined ? defaultDominoTargetScore(playerCount) : validTargetScore(targetScore),
    roundPauseMs: roundPauseMs === undefined ? DOMINO_DEFAULT_ROUND_PAUSE_MS : validRoundPauseMs(roundPauseMs),
  }
  const round = startDominoRound({ roundNo: 1, playerIds, starter: { kind: 'opening' }, random: input.random, firstTurnSeq: 1 })
  const state: DominoMatchState = {
    formatVersion: DOMINO_MATCH_FORMAT_VERSION,
    matchId,
    playerOrder: [...playerIds],
    initialPlayerCount: playerCount,
    config,
    scores: Object.fromEntries(playerIds.map((playerId) => [playerId, 0])),
    phase: 'round-active',
    roundNo: 1,
    turnSeq: round.turnSeq,
    round,
    lastRound: null,
    result: null,
  }
  assertDominoMatchState(state)
  return state
}

/** Дълбоко копие на обобщение (само обикновени данни). Предполага валидно обобщение. */
export function cloneDominoRoundSummary(summary: DominoRoundSummary): DominoRoundSummary {
  return {
    roundNo: summary.roundNo,
    endReason: summary.endReason,
    starterId: summary.starterId,
    players: summary.players.map((player) => ({ playerId: player.playerId, tiles: [...player.tiles], pips: player.pips })),
    result: summary.result.kind === 'winner'
      ? { kind: 'winner', winnerId: summary.result.winnerId, awardedPoints: summary.result.awardedPoints }
      : { kind: 'tie', tiedPlayerIds: [...summary.result.tiedPlayerIds], awardedPoints: 0 },
    nextStarter: { playerId: summary.nextStarter.playerId, reason: summary.nextStarter.reason },
  }
}

/** Дълбоко копие на състоянието на мача с НОВ текущ рунд (`round` се взема от аргумента, не се копира от `state`). Предполага валидно състояние. */
export function cloneDominoMatchStateWithRound(state: DominoMatchState, round: DominoRoundState): DominoMatchState {
  return {
    formatVersion: state.formatVersion,
    matchId: state.matchId,
    playerOrder: [...state.playerOrder],
    initialPlayerCount: state.initialPlayerCount,
    config: { targetScore: state.config.targetScore, roundPauseMs: state.config.roundPauseMs },
    // fromEntries: безопасно и за име на участник като „__proto__“.
    scores: Object.fromEntries(state.playerOrder.map((playerId) => [playerId, state.scores[playerId]!])),
    phase: state.phase,
    roundNo: state.roundNo,
    turnSeq: state.turnSeq,
    round,
    lastRound: state.lastRound === null ? null : cloneDominoRoundSummary(state.lastRound),
    result: state.result === null ? null : { winnerId: state.result.winnerId, reason: state.result.reason },
  }
}

/** Дълбоко копие на състоянието на мача. Предполага валидно състояние. */
export function cloneDominoMatchState(state: DominoMatchState): DominoMatchState {
  return cloneDominoMatchStateWithRound(state, cloneDominoRoundState(state.round))
}

/** Точките на участниците по реда на масата (за събития и изглед). Предполага валидно състояние. */
export function listDominoMatchScores(state: DominoMatchState): DominoMatchScoreEntry[] {
  return state.playerOrder.map((playerId) => ({ playerId, score: state.scores[playerId]! }))
}

/**
 * Нарушенията на състоянието на мача (празен списък — валидно). Приема всякакъв вход: повредени или непълни данни дават нарушения,
 * не изключения. Съобщенията могат да съдържат плочки — само за сървърни логове, никога към клиент.
 */
export function findDominoMatchViolations(input: unknown): DominoMatchViolation[] {
  const violations: DominoMatchViolation[] = []
  const add = (code: DominoMatchViolationCode, message: string): void => { violations.push({ code, message }) }
  try {
    inspectMatch(input, add)
  } catch {
    add('match-structure', 'match: unreadable')
  }
  return violations
}

/** Хвърля 'invariant-violation' с всички нарушения. */
export function assertDominoMatchState(state: unknown): asserts state is DominoMatchState {
  const violations = findDominoMatchViolations(state)
  if (violations.length > 0) throw new DominoEngineError('invariant-violation', violations.map((violation) => `${violation.code}: ${violation.message}`).join('; '))
}

type AddViolation = (code: DominoMatchViolationCode, message: string) => void

function inspectMatch(input: unknown, add: AddViolation): void {
  if (!isRecord(input)) return add('match-structure', 'match: expected an object')
  if (!hasExactKeys(input, MATCH_KEYS)) return add('match-structure', 'match: unexpected or missing fields')
  const { formatVersion, matchId, playerOrder, initialPlayerCount, config, scores, phase, roundNo, turnSeq, round, lastRound, result } = input

  if (formatVersion !== DOMINO_MATCH_FORMAT_VERSION) add('match-structure', `formatVersion: expected ${DOMINO_MATCH_FORMAT_VERSION}`)
  if (!isValidMatchId(matchId)) add('match-structure', 'matchId: expected a non-empty string of limited length')
  if (!isPositiveSafeInt(roundNo)) add('match-structure', 'roundNo: expected a positive integer')
  if (!isIntBetween(turnSeq, 1, DOMINO_MAX_TURN_SEQ)) add('match-structure', `turnSeq: expected an integer in [1, ${DOMINO_MAX_TURN_SEQ}]`)
  const validPhase = phase === 'round-active' || phase === 'round-pause' || phase === 'finished'
  if (!validPhase) add('match-phase', 'phase: expected "round-active", "round-pause" or "finished"')

  // Участници.
  let order: string[] | null = null
  if (!Array.isArray(playerOrder) || (playerOrder.length !== 2 && playerOrder.length !== 4)) add('match-players', 'playerOrder: a match has exactly 2 or 4 players')
  else if (new Set(playerOrder).size !== playerOrder.length || playerOrder.some((id) => !isValidMatchId(id))) add('match-players', 'playerOrder: expected unique non-empty player ids')
  else order = playerOrder as string[]
  if ((initialPlayerCount !== 2 && initialPlayerCount !== 4) || (order !== null && initialPlayerCount !== order.length)) {
    add('match-players', 'initialPlayerCount: must be 2 or 4 and equal to the number of players')
  }

  // Конфигурация.
  let target: number | null = null
  if (!isRecord(config) || !hasExactKeys(config, CONFIG_KEYS)) add('match-config', 'config: expected exactly { targetScore, roundPauseMs }')
  else {
    if (isIntBetween(config.targetScore, 1, DOMINO_MAX_TARGET_SCORE)) target = config.targetScore
    else add('match-config', `config.targetScore: expected an integer in [1, ${DOMINO_MAX_TARGET_SCORE}]`)
    if (!isIntBetween(config.roundPauseMs, 1, DOMINO_MAX_ROUND_PAUSE_MS)) add('match-config', `config.roundPauseMs: expected an integer in [1, ${DOMINO_MAX_ROUND_PAUSE_MS}]`)
  }

  // Точки.
  let points: Record<string, number> | null = null
  if (!isRecord(scores)) add('match-scores', 'scores: expected an object')
  else if (order !== null) {
    const keys = Object.keys(scores)
    if (keys.length !== order.length || keys.some((key) => !order.includes(key))) add('match-scores', 'scores: the players must match playerOrder exactly')
    else if (order.some((id) => !isIntBetween(scores[id], 0, Number.MAX_SAFE_INTEGER))) add('match-scores', 'scores: expected non-negative integers')
    else points = scores as Record<string, number>
  }

  // Рунд.
  let currentRound: DominoRoundState | null = null
  const roundViolations = findDominoRoundViolations(round)
  if (roundViolations.length > 0) for (const violation of roundViolations) add('match-round', `round: ${violation.code}: ${violation.message}`)
  else currentRound = round as DominoRoundState
  if (currentRound !== null) {
    if (order !== null && !sameList(currentRound.playerOrder, order)) add('match-round', 'round: the players must be the match players in the same order')
    if (isPositiveSafeInt(roundNo) && currentRound.roundNo !== roundNo) add('match-round', 'roundNo: must equal the number of the current round')
    if (isPositiveSafeInt(turnSeq) && currentRound.turnSeq !== turnSeq) add('match-round', 'turnSeq: must equal the global turn counter of the current round')
    if (validPhase && (currentRound.status === 'playing') !== (phase === 'round-active')) add('match-phase', 'phase: must agree with the status of the round')
    if (currentRound.roundNo >= 2 && currentRound.mandatoryTile !== null) add('match-round', 'only the first round of the match has a mandatory opening tile')
    // Рундът на мача се променя само чрез команди: след първата плочка паметта за последната приета команда винаги я има.
    if (currentRound.chain.ends !== null && currentRound.lastAccepted === null) add('match-round', 'a round with a placed tile must remember its last accepted command')
    inspectRoundShape(currentRound, add)
    if (currentRound.roundNo === 1 && currentRound.chain.ends === null) {
      // Докато първата плочка не е поставена, ръцете са раздадените: започващият и плочката се определят еднозначно от тях.
      try {
        const opening = determineDominoOpening(currentRound.hands)
        if (opening.playerId !== currentRound.starterId || opening.tile !== currentRound.mandatoryTile) add('match-round', 'the opening of the first round must follow the highest-double (then highest-sum) rule')
      } catch {
        add('match-round', 'the opening of the first round cannot be determined')
      }
    }
  }

  // Обобщение на последния приключил рунд.
  let summary: DominoRoundSummary | null = null
  if (lastRound === null) {
    if (validPhase && (phase !== 'round-active' || (isPositiveSafeInt(roundNo) && roundNo !== 1))) add('match-summary', 'lastRound: only the first round, while it is playing, has no previous summary')
  } else {
    const summaryViolations = findDominoRoundSummaryViolations(lastRound)
    if (summaryViolations.length > 0) for (const violation of summaryViolations) add('match-summary', `lastRound: ${violation.code}: ${violation.message}`)
    else summary = lastRound as DominoRoundSummary
  }
  if (summary !== null) {
    if (order !== null && !sameList(summary.players.map((player) => player.playerId), order)) add('match-summary', 'lastRound: the players must be the match players in the same order')
    if (validPhase && isPositiveSafeInt(roundNo)) {
      if (phase === 'round-active') {
        if (roundNo === 1) add('match-summary', 'lastRound: the first round has no previous summary')
        else if (summary.roundNo !== roundNo - 1) add('match-summary', 'lastRound: must describe the previous round')
        if (currentRound !== null && roundNo >= 2 && currentRound.starterId !== summary.nextStarter.playerId) add('match-round', 'the round must be started by the player the previous summary names')
      } else if (currentRound !== null) {
        // Приключил рунд: обобщението е напълно определено от самия рунд.
        let derived: DominoRoundSummary | null = null
        try { derived = scoreDominoRound(currentRound) } catch { derived = null }
        if (derived === null || !samePlainData(summary, derived)) add('match-summary', 'lastRound: must be exactly the summary of the finished round')
      }
    }
  }

  // Резултат на мача и точките спрямо целта.
  let outcome: DominoMatchResult | null = null
  if (phase === 'finished') {
    if (!isRecord(result) || !hasExactKeys(result, RESULT_KEYS) || result.reason !== 'target' || typeof result.winnerId !== 'string' || (order !== null && !order.includes(result.winnerId))) {
      add('match-result', 'result: a finished match has exactly one winner among the players')
    } else outcome = result as DominoMatchResult
  } else if (result !== null) add('match-result', 'result: must be null until the match is finished')

  if (target !== null && points !== null && order !== null) {
    if (outcome !== null) {
      if (points[outcome.winnerId]! < target) add('match-result', 'result: the winner must have reached the target')
      if (order.some((id) => id !== outcome.winnerId && points[id]! >= target)) add('match-result', 'result: only the winner may have reached the target')
      if (summary !== null) {
        if (summary.result.kind !== 'winner' || summary.result.winnerId !== outcome.winnerId) add('match-result', 'result: the match ends with the round won by the winner')
        else if (points[outcome.winnerId]! - summary.result.awardedPoints >= target) add('match-result', 'result: the target was already reached before the last round')
      }
    } else if (phase !== 'finished' && order.some((id) => points[id]! >= target)) add('match-scores', 'scores: nobody can have reached the target before the match is finished')
    if (summary !== null && summary.result.kind === 'winner' && points[summary.result.winnerId]! < summary.result.awardedPoints) add('match-scores', 'scores: the points of the last round are not included')
  }
}

/**
 * Точните полета на вложените части на рунда (валидаторът на рунда не проверява „излишни“ полета във веригата и купчината).
 * Така snapshot със странични полета се отказва, вместо да се пренася незабелязано. Предполага, че рундът е валиден.
 */
function inspectRoundShape(round: DominoRoundState, add: AddViolation): void {
  const chain = round.chain as unknown as Record<string, unknown>
  if (!hasExactKeys(chain, CHAIN_KEYS)) add('match-round', 'round.chain: unexpected or missing fields')
  for (const entry of round.chain.tiles) {
    if (!hasExactKeys(entry as unknown as Record<string, unknown>, CHAIN_ENTRY_KEYS)) add('match-round', 'round.chain.tiles: unexpected or missing fields')
  }
  if (round.chain.ends !== null && !hasExactKeys(round.chain.ends as unknown as Record<string, unknown>, CHAIN_ENDS_KEYS)) add('match-round', 'round.chain.ends: unexpected or missing fields')
  for (const slot of round.boneyard) {
    if (!hasExactKeys(slot as unknown as Record<string, unknown>, BONEYARD_SLOT_KEYS)) add('match-round', 'round.boneyard: unexpected or missing fields')
  }
}

function isValidMatchId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= DOMINO_MAX_PLAYER_ID_LENGTH
}

function validTargetScore(value: unknown): number {
  if (!isIntBetween(value, 1, DOMINO_MAX_TARGET_SCORE)) throw new DominoEngineError('invalid-input', `targetScore: expected a positive integer of at most ${DOMINO_MAX_TARGET_SCORE}`)
  return value
}

function validRoundPauseMs(value: unknown): number {
  if (!isIntBetween(value, 1, DOMINO_MAX_ROUND_PAUSE_MS)) throw new DominoEngineError('invalid-input', `roundPauseMs: expected an integer in [1, ${DOMINO_MAX_ROUND_PAUSE_MS}]`)
  return value
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/** Структурно равенство на обикновени данни (обекти, масиви, числа, низове, null). */
function samePlainData(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, index) => samePlainData(value, b[index]))
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every((key) => hasOwn(right, key) && samePlainData(left[key], right[key]))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value)
  return own.length === keys.length && keys.every((key) => hasOwn(value, key))
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isIntBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max && !Object.is(value, -0)
}

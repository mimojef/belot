// Домино — КОМАНДИ И ПРЕХОДИ НА МАЧА (чиста логика; Етап 2Б).
//
// Командите на мача са две групи:
//   • игрови — `place` / `draw` на играч (точно същите като в Етап 1Б; прилагат се върху текущия рунд);
//   • системна — `start-next-round`, обвързана с КОНКРЕТНИЯ приключил рунд: носи `roundNo` и `turnSeq` на този рунд.
//
// Преходи на фазите:
//   round-active ──(приета команда приключва рунда)──► точкуване ──► round-pause   (целта не е достигната)
//                                                               └──► finished      (победителят достигна или надхвърли целта)
//   round-pause  ──(start-next-round за този рунд)──► round-active  (ново разбъркване на пълния комплект; следващият рунд)
//   finished     — краен; нито една команда няма ефект.
//
// Точкуването е част от прехода, който приключва рунда, и се прилага ТОЧНО ВЕДНЪЖ: след него фазата вече не е 'round-active' и
// никоя игрова команда не може да приключи същия рунд повторно; повторената команда, възстановяването от JSON и повторното
// обработване на обобщението не променят точките (точките се променят единствено в този преход).
//
// Чистота: състоянието и командата не се променят; няма часовник, таймери и скрито състояние. Единственият източник на
// недетерминираност е разбъркването при `start-next-round` — подава се като `env.random` (по подразбиране криптографски).
// Реалното изчакване на паузата и автоматичното пускане на системната команда са Етап 3.
//
// Всеки отказ е без ефект: нищо не се променя и случайният източник НЕ се ползва — всички проверки са преди новото разбъркване.

import { applyDominoRoundCommand, type DominoRoundCommand, type DominoRoundEvent, type DominoRoundRejectionReason } from './dominoRoundCommands.js'
import type { DominoRandomSource } from './dominoRandom.js'
import { DOMINO_MAX_TURN_SEQ, DOMINO_ROUND_TURN_HEADROOM, startDominoRound } from './dominoRound.js'
import { scoreDominoRound, type DominoRoundSummary } from './dominoScoring.js'
import { DominoEngineError } from './dominoTiles.js'
import {
  assertDominoMatchState,
  cloneDominoMatchStateWithRound,
  cloneDominoRoundSummary,
  listDominoMatchScores,
  type DominoMatchScoreEntry,
  type DominoMatchState,
} from './dominoMatch.js'

/** Системната команда за следващ рунд: само за приключил рунд `roundNo`, чийто последен turnSeq е `turnSeq`. */
export type DominoStartNextRoundCommand = {
  type: 'start-next-round'
  roundNo: number
  turnSeq: number
}

export type DominoMatchCommand = DominoRoundCommand | DominoStartNextRoundCommand

/**
 * Причини за отказ. Игровите команди са отказани с причините на рунда, освен че всяка добре оформена команда по време на
 * паузата е 'round-pause', а след края на мача — 'match-finished' ('round-finished' на рунда не се показва).
 */
export type DominoMatchRejectionReason = Exclude<DominoRoundRejectionReason, 'round-finished'> | 'round-pause' | 'round-in-progress' | 'match-finished'

/** Събития на мача (публични данни; не съдържат скрити плочки). Обобщението на рунда разкрива оставащите ръце — рундът е приключил. */
export type DominoMatchLevelEvent =
  | { type: 'round-scored'; summary: DominoRoundSummary; scores: DominoMatchScoreEntry[] }
  | { type: 'round-pause-started'; roundNo: number; durationMs: number; nextStarterId: string }
  | { type: 'match-finished'; winnerId: string; reason: 'target'; scores: DominoMatchScoreEntry[] }
  | { type: 'round-started'; roundNo: number; starterId: string; turnSeq: number }

/**
 * Подредените събития на прехода. Събитията на рунда са СЪРВЪРНИ (теглещият вижда плочката) и носят неизброим `toJSON`, който хвърля:
 * към клиент — само през `projectDominoMatchEvents`. Събитията на мача са публични.
 */
export type DominoMatchEvent = DominoRoundEvent | DominoMatchLevelEvent

export type DominoMatchEnv = {
  /** Източникът на случайност за новото разбъркване; по подразбиране криптографски. */
  random?: DominoRandomSource
}

export type DominoMatchCommandResult =
  | { status: 'accepted'; state: DominoMatchState; events: DominoMatchEvent[] }
  | { status: 'rejected'; reason: DominoMatchRejectionReason; message: string }

type ParsedSystemCommand = { ok: true; command: DominoStartNextRoundCommand } | { ok: false; message: string }

const SYSTEM_KEYS = ['type', 'roundNo', 'turnSeq']

/**
 * Системната команда за следващ рунд за състояние във фаза 'round-pause'; иначе null. Определя се само от записаните данни
 * (номерът на приключилия рунд и последният му turnSeq). Състоянието се проверява (повредено → 'invariant-violation').
 */
export function createDominoStartNextRoundCommand(state: DominoMatchState): DominoStartNextRoundCommand | null {
  assertDominoMatchState(state)
  if (state.phase !== 'round-pause') return null
  return { type: 'start-next-round', roundNo: state.round.roundNo, turnSeq: state.round.turnSeq }
}

/**
 * Прилага команда върху състояние на мач. Състоянието се проверява преди и след прехода (повредено → 'invariant-violation').
 * Командата е недоверен вход: всичко нередно е отказ, не изключение. Отказът не променя нищо и не ползва случайния източник.
 */
export function applyDominoMatchCommand(state: DominoMatchState, command: unknown, env: DominoMatchEnv = {}): DominoMatchCommandResult {
  if (typeof env !== 'object' || env === null) throw new DominoEngineError('invalid-input', 'env: expected an object')
  assertDominoMatchState(state)
  return readCommandType(command) === 'start-next-round' ? applyStartNextRound(state, command, env) : applyGameCommand(state, command)
}

function applyGameCommand(state: DominoMatchState, command: unknown): DominoMatchCommandResult {
  const attempt = applyDominoRoundCommand(state.round, command)
  if (state.phase !== 'round-active') {
    // Рундът е приключил: той никога не приема команда. Неправилно оформената остава такава; всяка друга е спряна от фазата.
    if (attempt.status === 'accepted') throw new DominoEngineError('invariant-violation', 'a finished round accepted a command')
    if (attempt.reason === 'malformed-command') return reject('malformed-command', attempt.message)
    return state.phase === 'round-pause'
      ? reject('round-pause', 'game actions are not allowed between rounds')
      : reject('match-finished', 'the match is over')
  }
  if (attempt.status === 'rejected') {
    if (attempt.reason === 'round-finished') throw new DominoEngineError('invariant-violation', 'a playing round reported itself as finished')
    return reject(attempt.reason, attempt.message)
  }
  const next = cloneDominoMatchStateWithRound(state, attempt.state)
  next.turnSeq = attempt.state.turnSeq
  const events: DominoMatchEvent[] = [...attempt.events]
  if (attempt.state.status === 'finished') concludeRound(next, events)
  assertDominoMatchState(next)
  return { status: 'accepted', state: next, events }
}

/** Точкува приключилия рунд (единственото място, където се променят точките) и избира следващата фаза. Променя само `next`. */
function concludeRound(next: DominoMatchState, events: DominoMatchEvent[]): void {
  const summary = scoreDominoRound(next.round)
  const winnerId = summary.result.kind === 'winner' ? summary.result.winnerId : null
  const awarded = summary.result.awardedPoints
  const scores = Object.fromEntries(next.playerOrder.map((playerId) => [playerId, next.scores[playerId]! + (playerId === winnerId ? awarded : 0)]))
  if (winnerId !== null && !Number.isSafeInteger(scores[winnerId])) throw new DominoEngineError('invariant-violation', 'the score left the safe integer range')
  next.scores = scores
  next.lastRound = summary
  events.push({ type: 'round-scored', summary: cloneDominoRoundSummary(summary), scores: listDominoMatchScores(next) })
  if (winnerId !== null && scores[winnerId]! >= next.config.targetScore) {
    next.phase = 'finished'
    next.result = { winnerId, reason: 'target' }
    events.push({ type: 'match-finished', winnerId, reason: 'target', scores: listDominoMatchScores(next) })
  } else {
    next.phase = 'round-pause'
    events.push({ type: 'round-pause-started', roundNo: next.roundNo, durationMs: next.config.roundPauseMs, nextStarterId: summary.nextStarter.playerId })
  }
}

function applyStartNextRound(state: DominoMatchState, command: unknown, env: DominoMatchEnv): DominoMatchCommandResult {
  const parsed = parseSystemCommand(command)
  if (!parsed.ok) return reject('malformed-command', parsed.message)
  const cmd = parsed.command
  if (state.phase === 'finished') return reject('match-finished', 'the match is over')
  if (state.phase === 'round-active') {
    // Пауза за този рунд е минала (старата или повторена команда) или рундът още тече.
    return cmd.roundNo < state.round.roundNo
      ? reject('stale-command', 'the pause this command belongs to is already over')
      : reject('round-in-progress', 'the round has not finished')
  }
  const finished = state.round
  if (cmd.roundNo < finished.roundNo) return reject('stale-command', 'the command refers to an older round')
  if (cmd.roundNo > finished.roundNo) return reject('future-command', 'the command refers to a round that has not finished')
  if (cmd.turnSeq < finished.turnSeq) return reject('stale-command', 'the command is older than the end of the round')
  if (cmd.turnSeq > finished.turnSeq) return reject('future-command', 'the command is ahead of the end of the round')

  // Всичко е проверено; едва сега се разбърква. Източникът на случайност е сървърна настройка, не команда: невалиден → 'invalid-input'.
  if (env.random !== undefined && (typeof env.random !== 'object' || env.random === null || typeof env.random.nextInt !== 'function')) {
    throw new DominoEngineError('invalid-input', 'env.random: expected a random source')
  }
  // Границите на броячите: следващият рунд трябва да се побере безопасно.
  const summary = state.lastRound!
  const roundNo = finished.roundNo + 1
  const firstTurnSeq = finished.turnSeq + 1
  if (!Number.isSafeInteger(roundNo) || firstTurnSeq > DOMINO_MAX_TURN_SEQ - DOMINO_ROUND_TURN_HEADROOM) {
    throw new DominoEngineError('invariant-violation', 'the match has used up its safe round or turn counter')
  }
  const round = startDominoRound({
    roundNo,
    playerIds: state.playerOrder,
    starter: { kind: 'player', playerId: summary.nextStarter.playerId },
    random: env.random,
    firstTurnSeq,
  })
  const next = cloneDominoMatchStateWithRound(state, round)
  next.phase = 'round-active'
  next.roundNo = roundNo
  next.turnSeq = round.turnSeq
  assertDominoMatchState(next)
  return { status: 'accepted', state: next, events: [{ type: 'round-started', roundNo, starterId: round.starterId, turnSeq: round.turnSeq }] }
}

/** Видът на командата, без да хвърля (прокси, акцесор, не-обект → null; тогава командата е оформена неправилно за рунда). */
function readCommandType(command: unknown): string | null {
  try {
    if (typeof command !== 'object' || command === null || Array.isArray(command)) return null
    const type = (command as Record<string, unknown>).type
    return typeof type === 'string' ? type : null
  } catch {
    return null
  }
}

/** Недоверен вход: никога не хвърля; всяко поле се чете по веднъж; съобщенията са постоянни. */
function parseSystemCommand(command: unknown): ParsedSystemCommand {
  try {
    if (typeof command !== 'object' || command === null || Array.isArray(command)) return { ok: false, message: 'command: expected an object' }
    const prototype: unknown = Object.getPrototypeOf(command)
    if (prototype !== Object.prototype && prototype !== null) return { ok: false, message: 'command: expected a plain object' }
    const record = command as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length !== SYSTEM_KEYS.length || keys.some((key) => !SYSTEM_KEYS.includes(key))) return { ok: false, message: 'command: unexpected or missing field' }
    const roundNo = record.roundNo
    const turnSeq = record.turnSeq
    if (record.type !== 'start-next-round') return { ok: false, message: 'command.type: expected "start-next-round"' }
    if (!isPositiveSafeInt(roundNo) || !isPositiveSafeInt(turnSeq)) return { ok: false, message: 'command: roundNo and turnSeq must be positive integers' }
    return { ok: true, command: { type: 'start-next-round', roundNo, turnSeq } }
  } catch {
    return { ok: false, message: 'command: unreadable' }
  }
}

function reject(reason: DominoMatchRejectionReason, message: string): DominoMatchCommandResult {
  return { status: 'rejected', reason, message }
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

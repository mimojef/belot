// Домино — КОМАНДИ И ПРЕХОДИ НА МАЧА (чиста логика; Етапи 2Б, 2В и 3А).
//
// ТРИ ОТДЕЛНИ КАНАЛА (Етап 3А). Каналът се определя от ФУНКЦИЯТА, която сървърът вика, никога от поле в данните:
//   • клиентски — `applyDominoClientCommand(state, command, { actorId })`: само `place`, `draw` и `leave`. `actorId` е доверен аргумент
//     от автентикираната сесия (runtime), а не от данните; командата трябва да е подписана от него (`playerId === actorId`). Всяка друга
//     команда — включително системната `start-next-round` с вярна идентичност — е 'malformed-command'. Клиентският вход не ползва
//     случайност и не препраща към системния;
//   • системен — `applyDominoSystemCommand(state, command, env)`: само `start-next-round` (обвързана с КОНКРЕТНИЯ приключил рунд: носи
//     `roundNo` и `turnSeq` на този рунд). Вика го само сървърът (в Етап 3Б — по таймера на паузата); единственият вход, който разбърква;
//   • доверен бот — `applyDominoTrustedBotCommand(state, command)`: само команди от `createDominoTrustedBotCommand` (виж dominoMatchBot.ts).
// Всяка команда носи `matchId` и се приема само от мача със същия идентификатор ('wrong-match') — дори когато два мача имат еднакви
// участници, roundNo, turnSeq и step. Редът на проверките: неправилна форма → чужд мач → чужд подател (клиент) → фаза → статус → рунд.
//
// Преходи на фазите:
//   round-active ──(приета команда приключва рунда)──► точкуване ──► round-pause   (мачът продължава)
//                                                               └──► finished      (победителят с право достигна или надхвърли целта)
//   round-active ──(leave: остават поне двама с право)──► round-active, участникът е 'leaving' (ботът довършва рунда му)
//   round-pause  ──(leave: остават поне двама с право)──► round-pause, участникът е 'eliminated' веднага
//   round-active / round-pause ──(leave: остава един с право)──► finished (причина 'last-remaining'; без точкуване на недовършен рунд)
//   round-pause  ──(start-next-round за този рунд)──► round-active  (ново разбъркване на пълния комплект само за участниците с право)
//   finished     — краен; нито една команда няма ефект.
//
// Напускане: 'active' → 'leaving' (в рунд) или 'eliminated' (в пауза). Ръката му остава в рунда, веригата и купчината не се пипат, рундът не се
// прекъсва и не се раздава повторно — рундът се довършва от доверен бот. След края на рунда всички 'leaving' стават 'eliminated'. Остане ли един
// с право ('active') — мачът приключва веднага с победител него; текущият рунд не се довършва и не се точкува.
//
// Точкуването е част от прехода, който приключва рунда, и се прилага ТОЧНО ВЕДНЪЖ: след него фазата вече не е 'round-active' и
// никоя игрова команда не може да приключи същия рунд повторно; повторената команда, възстановяването от JSON и повторното
// обработване на обобщението не променят точките (точките се променят единствено в този преход). Математическото обобщение на рунда не се
// променя; реално начисленото е отделно (`lastRoundAward`): при математически победител — бот на напуснал участник, никой не получава точки.
//
// Чистота: състоянието и командата не се променят; няма часовник, таймери и скрито състояние. Единственият източник на
// недетерминираност е разбъркването при `start-next-round` — подава се като `env.random` САМО на системния вход (по подразбиране
// криптографски). Реалното изчакване на паузата (3Б), решението на бота (3Д) и автоматичното пускане на системните команди са Етап 3.
//
// Всеки отказ е без ефект: нищо не се променя, няма събития и случайният източник НЕ се ползва — всички проверки са преди разбъркването.

import { DOMINO_MAX_PLAYER_ID_LENGTH } from './dominoDeal.js'
import {
  applyDominoRoundCommand,
  type DominoDrawCommand,
  type DominoPlaceCommand,
  type DominoRoundEvent,
  type DominoRoundRejectionReason,
} from './dominoRoundCommands.js'
import type { DominoRandomSource } from './dominoRandom.js'
import { DOMINO_MAX_TURN_SEQ, DOMINO_ROUND_TURN_HEADROOM, cloneDominoRoundState, startDominoRound } from './dominoRound.js'
import { scoreDominoRound, type DominoRoundSummary } from './dominoScoring.js'
import { DominoEngineError } from './dominoTiles.js'
import {
  assertDominoMatchState,
  cloneDominoMatchStateWithRound,
  cloneDominoRoundAward,
  cloneDominoRoundSummary,
  listDominoMatchScores,
  resolveDominoNextStarterOfMatch,
  type DominoMatchScoreEntry,
  type DominoMatchState,
} from './dominoMatch.js'
import { isDominoTrustedBotCommand, readDominoCommandSnapshot } from './dominoMatchBot.js'
import { countDominoStatuses, getDominoPlayerStatus, listDominoActivePlayerIds, resolveDominoNextStarter, type DominoRoundAward } from './dominoMatchPlayers.js'

/** Системната команда за следващ рунд: само за мача `matchId` и приключилия му рунд `roundNo`, чийто последен turnSeq е `turnSeq`. */
export type DominoStartNextRoundCommand = {
  type: 'start-next-round'
  matchId: string
  roundNo: number
  turnSeq: number
}

/** Системните команди (само през `applyDominoSystemCommand`). */
export type DominoSystemCommand = DominoStartNextRoundCommand

/** Доброволно напускане на мача. Не носи идентичност на хода: важи по всяко време, а повторената команда е отказана по състоянието. */
export type DominoLeaveCommand = {
  type: 'leave'
  matchId: string
  playerId: string
}

/** Клиентските команди (само през `applyDominoClientCommand`): игровите команди на рунда, обвързани с мача, и напускането. */
export type DominoClientCommand = (DominoPlaceCommand & { matchId: string }) | (DominoDrawCommand & { matchId: string }) | DominoLeaveCommand

/**
 * Доверен контекст на клиентския вход, подаден от runtime — НЕ от данните на командата. `actorId` е идентификаторът на участника
 * от автентикираната сесия на връзката, по която е дошла командата (автентикацията е задача на runtime).
 */
export type DominoClientContext = { actorId: string }

/**
 * Причини за отказ. Игровите команди са отказани с причините на рунда, освен че всяка добре оформена команда по време на
 * паузата е 'round-pause', а след края на мача — 'match-finished' ('round-finished' на рунда не се показва). Нови в Етап 2В:
 *   • 'player-left'       — игрова команда от клиент на участник, който е напуснал ('leaving' или 'eliminated');
 *   • 'already-left'      — повторено напускане;
 *   • 'untrusted-command' — вход на доверения канал на бот, който не е направен от `createDominoTrustedBotCommand`;
 *   • 'not-bot-seat'      — доверена команда на бот за място, което не се довършва от бот.
 * Нови в Етап 3А:
 *   • 'wrong-match'       — командата е за друг мач (`matchId` не съвпада);
 *   • 'actor-mismatch'    — клиентската команда е от името на друг участник (`playerId` ≠ `actorId` на сесията).
 * (Непознат участник в `leave` е 'unknown-player'; системна команда през клиентския вход — 'malformed-command'.)
 */
export type DominoMatchRejectionReason =
  | Exclude<DominoRoundRejectionReason, 'round-finished'>
  | 'round-pause'
  | 'round-in-progress'
  | 'match-finished'
  | 'player-left'
  | 'already-left'
  | 'untrusted-command'
  | 'not-bot-seat'
  | 'wrong-match'
  | 'actor-mismatch'

/** Събития на мача (публични данни; не съдържат скрити плочки). Обобщението на рунда разкрива оставащите ръце — рундът е приключил. */
export type DominoMatchLevelEvent =
  | { type: 'round-scored'; summary: DominoRoundSummary; scores: DominoMatchScoreEntry[]; award: DominoRoundAward }
  | { type: 'round-pause-started'; roundNo: number; durationMs: number; nextStarterId: string }
  | { type: 'match-finished'; winnerId: string; reason: 'target' | 'last-remaining'; scores: DominoMatchScoreEntry[] }
  | { type: 'round-started'; roundNo: number; starterId: string; turnSeq: number }
  | { type: 'player-left'; playerId: string; status: 'leaving' | 'eliminated'; nextStarterId: string | null }
  | { type: 'player-eliminated'; playerId: string }

/**
 * Подредените събития на прехода. Събитията на рунда са СЪРВЪРНИ (теглещият вижда плочката) и носят неизброим `toJSON`, който хвърля:
 * към клиент — само през `projectDominoMatchEvents`. Събитията на мача са публични.
 */
export type DominoMatchEvent = DominoRoundEvent | DominoMatchLevelEvent

/** Среда на СИСТЕМНИЯ вход (сървърна настройка, никога от клиент). */
export type DominoMatchEnv = {
  /** Източникът на случайност за новото разбъркване; по подразбиране криптографски (единственият производствен източник). */
  random?: DominoRandomSource
}

export type DominoMatchCommandResult =
  | { status: 'accepted'; state: DominoMatchState; events: DominoMatchEvent[] }
  | { status: 'rejected'; reason: DominoMatchRejectionReason; message: string }

type Snapshot = Record<string, unknown>
type ParsedSystemCommand = { ok: true; command: DominoStartNextRoundCommand } | { ok: false; message: string }
type ParsedLeaveCommand = { ok: true; matchId: string; playerId: string } | { ok: false; message: string }
/** Кой подава командата: клиент от името на автентикирания `actorId` или доверен бот. */
type Authority = { channel: 'client'; actorId: string } | { channel: 'bot' }

const SYSTEM_KEYS = ['type', 'matchId', 'roundNo', 'turnSeq']
const LEAVE_KEYS = ['type', 'matchId', 'playerId']
const CONTEXT_KEYS = ['actorId']
const SYSTEM_COMMAND_TYPES: readonly unknown[] = ['start-next-round']

/**
 * Системната команда за следващ рунд за състояние във фаза 'round-pause'; иначе null. Определя се само от записаните данни
 * (мачът, номерът на приключилия рунд и последният му turnSeq). Състоянието се проверява (повредено → 'invariant-violation').
 */
export function createDominoStartNextRoundCommand(state: DominoMatchState): DominoStartNextRoundCommand | null {
  assertDominoMatchState(state)
  if (state.phase !== 'round-pause') return null
  return { type: 'start-next-round', matchId: state.matchId, roundNo: state.round.roundNo, turnSeq: state.round.turnSeq }
}

/**
 * КЛИЕНТСКИ вход: `place`, `draw` и `leave` от името на `context.actorId` (доверен аргумент от автентикираната сесия; липсващ или невалиден →
 * 'invalid-input' — грешка на сървъра). Командата е недоверен вход: всичко нередно е отказ, не изключение; никое поле в нея не я прави системна
 * или доверена. Системна команда (`start-next-round`) тук е 'malformed-command' — дори с вярна идентичност. Не ползва случайност.
 * Състоянието се проверява преди и след прехода (повредено → 'invariant-violation'). Отказът не променя нищо и няма събития.
 */
export function applyDominoClientCommand(state: DominoMatchState, command: unknown, context: DominoClientContext): DominoMatchCommandResult {
  const actorId = readActorId(context)
  assertDominoMatchState(state)
  const snapshot = readDominoCommandSnapshot(command)
  if (snapshot === null) return reject('malformed-command', 'command: expected a plain object with a few fields')
  const type = snapshot.type
  if (type === 'leave') return applyLeave(state, snapshot, actorId)
  if (type === 'place' || type === 'draw') return applyRoundCommand(state, snapshot, { channel: 'client', actorId })
  if (SYSTEM_COMMAND_TYPES.includes(type)) return reject('malformed-command', 'command: system commands are not accepted from clients')
  return reject('malformed-command', 'command.type: expected "place", "draw" or "leave"')
}

/**
 * СИСТЕМЕН вход: само `start-next-round` (сървърът я създава с `createDominoStartNextRoundCommand`; в Етап 3Б я пуска таймерът на паузата).
 * Никога не се вика с клиентски данни. Игрови команди и напускане тук са 'malformed-command'. Единственият вход, който ползва `env.random`.
 */
export function applyDominoSystemCommand(state: DominoMatchState, command: unknown, env: DominoMatchEnv = {}): DominoMatchCommandResult {
  if (typeof env !== 'object' || env === null) throw new DominoEngineError('invalid-input', 'env: expected an object')
  assertDominoMatchState(state)
  const snapshot = readDominoCommandSnapshot(command)
  if (snapshot === null) return reject('malformed-command', 'command: expected a plain object with a few fields')
  if (!SYSTEM_COMMAND_TYPES.includes(snapshot.type)) return reject('malformed-command', 'command.type: expected a system command')
  return applyStartNextRound(state, snapshot, env)
}

/**
 * ДОВЕРЕН вход на бот за участник, който е напуснал доброволно ('leaving') — само за команди, направени от `createDominoTrustedBotCommand`.
 * Всяка друга стойност (обикновен обект, копие, JSON, наследник, прокси) е 'untrusted-command'. Командата минава през същите правила на играта като
 * човешката (мач, идентичност на хода, право на ход, легалност). Не разбърква: не ползва случайния източник.
 */
export function applyDominoTrustedBotCommand(state: DominoMatchState, command: unknown): DominoMatchCommandResult {
  assertDominoMatchState(state)
  if (!isDominoTrustedBotCommand(command)) return reject('untrusted-command', 'the command was not created for the trusted bot channel')
  const snapshot = readDominoCommandSnapshot(command)
  if (snapshot === null) return reject('malformed-command', 'command: expected a plain object with a few fields')
  return applyRoundCommand(state, snapshot, { channel: 'bot' })
}

function applyRoundCommand(state: DominoMatchState, snapshot: Snapshot, authority: Authority): DominoMatchCommandResult {
  // Двигателят на рунда не знае за мачове: получава командата без `matchId`. Първо той проверява формата (неправилно оформената остава
  // такава във всяка фаза); приетият резултат може да се изхвърли — проверките на мача решават дали да се ползва.
  const attempt = applyDominoRoundCommand(state.round, withoutField(snapshot, 'matchId'))
  if (attempt.status === 'rejected' && attempt.reason === 'malformed-command') return reject('malformed-command', attempt.message)
  if (!isValidId(snapshot.matchId)) return reject('malformed-command', 'command.matchId: expected the id of the match')
  if (snapshot.matchId !== state.matchId) return reject('wrong-match', 'the command belongs to another match')
  if (authority.channel === 'client' && snapshot.playerId !== authority.actorId) return reject('actor-mismatch', 'the command is not sent by its player')
  if (state.phase === 'finished') return reject('match-finished', 'the match is over')
  if (state.phase === 'round-pause') {
    // Рундът е приключил: той никога не приема команда.
    if (attempt.status === 'accepted') throw new DominoEngineError('invariant-violation', 'a finished round accepted a command')
    return reject('round-pause', 'game actions are not allowed between rounds')
  }
  // Рундът тече: право на действие има само човекът с право (клиент) или ботът на напусналото място (доверен канал).
  const actorStatus = getDominoPlayerStatus(state.statuses, snapshot.playerId)
  if (authority.channel === 'client') {
    if (actorStatus !== null && actorStatus !== 'active') return reject('player-left', 'the player has left the match and cannot act')
  } else if (actorStatus !== null && actorStatus !== 'leaving') {
    return reject('not-bot-seat', 'the seat is not played by the bot')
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

/**
 * Точкува приключилия рунд (единственото място, където се променят точките), елиминира напусналите и избира следващата фаза. Променя само `next`.
 * Математическото обобщение е непроменено; реално начисленото е в `lastRoundAward`.
 */
function concludeRound(next: DominoMatchState, events: DominoMatchEvent[]): void {
  const summary = scoreDominoRound(next.round)
  let award: DominoRoundAward
  if (summary.result.kind === 'tie') award = { playerId: null, points: 0, reason: 'tie' }
  else if (next.statuses[summary.result.winnerId] === 'active') award = { playerId: summary.result.winnerId, points: summary.result.awardedPoints, reason: 'winner' }
  else award = { playerId: null, points: 0, reason: 'departed-winner' }
  const scores = Object.fromEntries(next.playerOrder.map((playerId) => [playerId, next.scores[playerId]! + (playerId === award.playerId ? award.points : 0)]))
  if (award.playerId !== null && !Number.isSafeInteger(scores[award.playerId])) throw new DominoEngineError('invariant-violation', 'the score left the safe integer range')
  next.scores = scores
  next.lastRound = summary
  next.lastRoundAward = award
  events.push({ type: 'round-scored', summary: cloneDominoRoundSummary(summary), scores: listDominoMatchScores(next), award: cloneDominoRoundAward(award) })
  // Рундът на напусналите е довършен: те окончателно напускат мача.
  for (const playerId of next.playerOrder) {
    if (next.statuses[playerId] === 'leaving') {
      next.statuses[playerId] = 'eliminated'
      events.push({ type: 'player-eliminated', playerId })
    }
  }
  if (award.playerId !== null && scores[award.playerId]! >= next.config.targetScore) {
    next.phase = 'finished'
    next.result = { winnerId: award.playerId, reason: 'target' }
    events.push({ type: 'match-finished', winnerId: award.playerId, reason: 'target', scores: listDominoMatchScores(next) })
  } else {
    next.phase = 'round-pause'
    events.push({ type: 'round-pause-started', roundNo: next.roundNo, durationMs: next.config.roundPauseMs, nextStarterId: resolveDominoNextStarterOfMatch(next)! })
  }
}

function applyLeave(state: DominoMatchState, snapshot: Snapshot, actorId: string): DominoMatchCommandResult {
  const parsed = parseLeaveCommand(snapshot)
  if (!parsed.ok) return reject('malformed-command', parsed.message)
  if (parsed.matchId !== state.matchId) return reject('wrong-match', 'the command belongs to another match')
  // Само участникът сам може да напусне: никой не може да накара друг да напусне.
  if (parsed.playerId !== actorId) return reject('actor-mismatch', 'the command is not sent by its player')
  if (state.phase === 'finished') return reject('match-finished', 'the match is over')
  const playerId = parsed.playerId
  const current = getDominoPlayerStatus(state.statuses, playerId)
  if (current === null) return reject('unknown-player', 'the player does not take part in this match')
  if (current !== 'active') return reject('already-left', 'the player has already left the match')

  const next = cloneDominoMatchStateWithRound(state, cloneDominoRoundState(state.round))
  const events: DominoMatchEvent[] = []
  const remaining = countDominoStatuses(next.playerOrder, next.statuses).active - 1
  if (remaining < 1) throw new DominoEngineError('invariant-violation', 'an unfinished match has at least two players with the right to win')
  if (remaining === 1) {
    // Остава един с право: мачът приключва веднага. Текущият рунд се оставя недовършен: без точкуване и без обобщение за него.
    const winnerId = next.playerOrder.find((id) => id !== playerId && next.statuses[id] === 'active')!
    const stillLeaving = next.playerOrder.filter((id) => next.statuses[id] === 'leaving')
    next.statuses[playerId] = 'eliminated'
    events.push({ type: 'player-left', playerId, status: 'eliminated', nextStarterId: null })
    for (const id of stillLeaving) {
      next.statuses[id] = 'eliminated'
      events.push({ type: 'player-eliminated', playerId: id })
    }
    next.phase = 'finished'
    next.result = { winnerId, reason: 'last-remaining' }
    events.push({ type: 'match-finished', winnerId, reason: 'last-remaining', scores: listDominoMatchScores(next) })
  } else if (state.phase === 'round-active') {
    next.statuses[playerId] = 'leaving'
    events.push({ type: 'player-left', playerId, status: 'leaving', nextStarterId: null })
  } else {
    // Пауза между рундовете: окончателно извън мача още сега; ботът не играе следващия рунд. Вече начислените точки не се променят.
    next.statuses[playerId] = 'eliminated'
    events.push({ type: 'player-left', playerId, status: 'eliminated', nextStarterId: resolveDominoNextStarterOfMatch(next) })
  }
  assertDominoMatchState(next)
  return { status: 'accepted', state: next, events }
}

function applyStartNextRound(state: DominoMatchState, snapshot: Snapshot, env: DominoMatchEnv): DominoMatchCommandResult {
  const parsed = parseSystemCommand(snapshot)
  if (!parsed.ok) return reject('malformed-command', parsed.message)
  const cmd = parsed.command
  if (cmd.matchId !== state.matchId) return reject('wrong-match', 'the command belongs to another match')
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
  // Играят само участниците с право, в първоначалния им относителен ред. Започва предвиденият; ако е извън мача — следващият с право по часовниковата
  // стрелка от първоначалното му място (победа на бот на напуснал, напуснал победител или започващ, няколко съседни елиминирани места).
  const playerIds = listDominoActivePlayerIds(state.playerOrder, state.statuses)
  const starterId = resolveDominoNextStarter(state.playerOrder, summary.nextStarter.playerId, (playerId) => state.statuses[playerId] === 'active')
  const round = startDominoRound({
    roundNo,
    playerIds,
    starter: { kind: 'player', playerId: starterId },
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

/** Недоверен вход вече е моментна снимка (обикновени данни): тук се проверява само формата. */
function parseSystemCommand(record: Snapshot): ParsedSystemCommand {
  const keys = Object.keys(record)
  if (keys.length !== SYSTEM_KEYS.length || keys.some((key) => !SYSTEM_KEYS.includes(key))) return { ok: false, message: 'command: unexpected or missing field' }
  const matchId = record.matchId
  const roundNo = record.roundNo
  const turnSeq = record.turnSeq
  if (record.type !== 'start-next-round') return { ok: false, message: 'command.type: expected "start-next-round"' }
  if (!isValidId(matchId)) return { ok: false, message: 'command.matchId: expected the id of the match' }
  if (!isPositiveSafeInt(roundNo) || !isPositiveSafeInt(turnSeq)) return { ok: false, message: 'command: roundNo and turnSeq must be positive integers' }
  return { ok: true, command: { type: 'start-next-round', matchId, roundNo, turnSeq } }
}

function parseLeaveCommand(record: Snapshot): ParsedLeaveCommand {
  const keys = Object.keys(record)
  if (keys.length !== LEAVE_KEYS.length || keys.some((key) => !LEAVE_KEYS.includes(key))) return { ok: false, message: 'command: unexpected or missing field' }
  const matchId = record.matchId
  const playerId = record.playerId
  if (!isValidId(matchId)) return { ok: false, message: 'command.matchId: expected the id of the match' }
  if (!isValidId(playerId)) return { ok: false, message: 'command.playerId: expected a non-empty string' }
  return { ok: true, matchId, playerId }
}

/** Довереният контекст на клиентския вход идва от runtime: точно `{ actorId }` с валиден идентификатор, иначе грешка на сървъра. */
function readActorId(context: unknown): string {
  if (typeof context !== 'object' || context === null || Array.isArray(context)) throw new DominoEngineError('invalid-input', 'context: expected { actorId } from the authenticated session')
  const keys = Object.keys(context)
  if (keys.length !== CONTEXT_KEYS.length || keys.some((key) => !CONTEXT_KEYS.includes(key))) throw new DominoEngineError('invalid-input', 'context: expected exactly { actorId }')
  const actorId: unknown = (context as Record<string, unknown>).actorId
  if (!isValidId(actorId)) throw new DominoEngineError('invalid-input', 'context.actorId: expected the id of the authenticated player')
  return actorId
}

/** Копие на моментната снимка без едно поле (обект без прототип). */
function withoutField(snapshot: Snapshot, field: string): Snapshot {
  const copy: Snapshot = Object.create(null) as Snapshot
  for (const key of Object.keys(snapshot)) if (key !== field) copy[key] = snapshot[key]
  return copy
}

/** Идентификатор на мач или участник: непразен низ с ограничена дължина (дължината се проверява преди trim). */
function isValidId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= DOMINO_MAX_PLAYER_ID_LENGTH && value.trim() !== ''
}

function reject(reason: DominoMatchRejectionReason, message: string): DominoMatchCommandResult {
  return { status: 'rejected', reason, message }
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

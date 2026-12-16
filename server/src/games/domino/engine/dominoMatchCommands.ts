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
//
// ВРЕМЕ (Етап 3Б). Всеки вход получава доверено `now` от сървърния слой (клиентски — в контекста, системен — в средата, бот — в контекста) и
// го проверява: цяло число милисекунди, не по-рано от `updatedAt` (последния приет преход) — иначе 'invalid-input'. Нови системни команди:
//   • `deal-end` (мач, рунд) — след сървърния интервал за раздаване започва първия ход; преди `endsAt` → 'too-early';
//   • `turn-timeout` (мач, рунд, turnSeq) — записва изтичането на човешкия срок (`expiredAt`); преди `deadlineAt` → 'too-early'. Поемането
//     от бот е Етап 3В: дотогава изтеклият ход чака (напускането остава позволено);
//   • `start-next-round` — само при `now >= pause.endsAt`, иначе 'too-early' без разбъркване.
// Човешка игрова команда се приема само при `now < deadlineAt` и незаписано изтичане ('turn-expired'); по време на раздаването игрови
// действия няма ('deal-in-progress'). Нов ход (нов turnSeq) получава нов срок; тегленето и всяка друга стъпка в същия ход — не.
// `getDominoNextDueAction(state)` дава най-ранното необходимо системно действие (без реални таймери).
//
// ВРЕМЕННО ЗАМЕСТВАНЕ И ВРЪЩАНЕ (Етап 3В). Управлението (`control`: 'human' | 'bot') е отделно от статуса; `controlEpoch` е поколението му по място.
//   • `turn-timeout` (мач, рунд, turnSeq, поколение на мястото) при ПЪРВОТО изтичане на човешкия ход: ботът поема мястото ('active' остава,
//     управлението става 'bot', поколението +1, публично събитие `control-changed`) и в СЪЩИЯ преход довършва изтеклия ход (dominoMatchControl.ts)
//     с инжектираната стратегия от `env.botStrategy` или с резервния ход. Междинно състояние „заместен, но ходът не е довършен“ не съществува.
//     Не се прилага преди срока, по време на раздаване, в пауза, за място под бот или на напуснал, след края и при остаряла идентичност.
//   • `resume` (клиентски вход; мач, участник, поколение на мястото) — временно заместеният си връща управлението без нов срок. Извън своя ход —
//     следващият му ход получава нормалното време. В своя ход преди срока — продължава със същите `startedAt` / `deadlineAt`. В своя ход СЛЕД срока
//     (закъснял runtime) — управлението се връща, изтичането се записва (`expiredAt`), закъснял човешки ход е отказан, а системният `turn-timeout`
//     за същия ход (вече дължим) довършва хода с бота БЕЗ ново поемане: следващият ход е на човека. Нов срок не се дава никога.
//   • Човешка игрова команда на място под бот е 'bot-controlled'; доверена бот команда на място под човек е 'not-bot-seat'; доверена команда от
//     друго поколение на управлението е остаряла. Управлението не може да се смени с поле в клиентска команда.
//   • Напускане: мястото става 'bot' (от човек — поколението +1; от временно заместен — без промяна и без повторно действие на бота).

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
import { getDominoTrustedBotCommandControlEpoch, isDominoTrustedBotCommand, readDominoCommandSnapshot } from './dominoMatchBot.js'
import { completeDominoTurnByBot, type DominoBotStrategy } from './dominoMatchControl.js'
import {
  countDominoStatuses,
  getDominoPlayerStatus,
  listDominoActivePlayerIds,
  resolveDominoNextStarter,
  type DominoPlayerControl,
  type DominoRoundAward,
} from './dominoMatchPlayers.js'
import {
  assertDominoClockNotBackwards,
  createDominoDealTiming,
  createDominoPauseTiming,
  createDominoTurnTiming,
  isDominoTurnExpired,
  readDominoNow,
} from './dominoMatchTiming.js'

/** Системната команда за следващ рунд: само за мача `matchId` и приключилия му рунд `roundNo`, чийто последен turnSeq е `turnSeq`. */
export type DominoStartNextRoundCommand = {
  type: 'start-next-round'
  matchId: string
  roundNo: number
  turnSeq: number
}

/** Край на сървърния интервал за раздаване на рунд `roundNo` на мача `matchId`: започва първия ход (Етап 3Б). */
export type DominoDealEndCommand = {
  type: 'deal-end'
  matchId: string
  roundNo: number
}

/**
 * Изтичане на човешкия срок на хода `turnSeq` от рунд `roundNo` на мястото с поколение на управлението `controlEpoch` (Етап 3В: ботът поема
 * мястото и довършва хода в същия преход). Обвързана с мача, рунда, хода и поколението — остарял timeout след смяна на управлението е отказан.
 */
export type DominoTurnTimeoutCommand = {
  type: 'turn-timeout'
  matchId: string
  roundNo: number
  turnSeq: number
  controlEpoch: number
}

/** Системните команди (само през `applyDominoSystemCommand`). */
export type DominoSystemCommand = DominoStartNextRoundCommand | DominoDealEndCommand | DominoTurnTimeoutCommand

/** Доброволно напускане на мача. Не носи идентичност на хода: важи по всяко време, а повторената команда е отказана по състоянието. */
export type DominoLeaveCommand = {
  type: 'leave'
  matchId: string
  playerId: string
}

/**
 * Връщане на временно заместения участник към управлението (Етап 3В). Обвързано с мача и с ПОКОЛЕНИЕТО на управлението на мястото, което клиентът
 * вижда в изгледа (`players[].controlEpoch`): повторено или остаряло връщане е отказано без ефект. Не носи идентичност на хода и не дава време.
 */
export type DominoResumeCommand = {
  type: 'resume'
  matchId: string
  playerId: string
  controlEpoch: number
}

/** Клиентските команди (само през `applyDominoClientCommand`): игровите команди на рунда, обвързани с мача, напускането и връщането. */
export type DominoClientCommand = (DominoPlaceCommand & { matchId: string }) | (DominoDrawCommand & { matchId: string }) | DominoLeaveCommand | DominoResumeCommand

/**
 * Доверен контекст на клиентския вход, подаден от runtime — НЕ от данните на командата. `actorId` е идентификаторът на участника
 * от автентикираната сесия на връзката, по която е дошла командата (автентикацията е задача на runtime).
 */
export type DominoClientContext = { actorId: string; now: number }

/** Доверен контекст на канала на бота: само времето (Етап 3Б). */
export type DominoBotContext = { now: number }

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
 * Нови в Етап 3Б:
 *   • 'deal-in-progress'  — игрово действие по време на сървърния интервал за раздаване;
 *   • 'turn-expired'      — човешко игрово действие при `now >= deadlineAt` или след записано изтичане;
 *   • 'too-early'         — системна команда преди своя срок (deal-end, turn-timeout, start-next-round);
 *   • 'not-human-turn'    — turn-timeout за ход, който не е на място под човек (временно заместен или напуснал — мястото се играе от бот).
 * Нови в Етап 3В:
 *   • 'bot-controlled'    — човешка игрова команда на място, което в момента се управлява от бота (временно заместен; първо `resume`);
 *   • 'human-controlled'  — `resume` на място, което вече се управлява от човека (повторено връщане — без ефект).
 * Остаряло или бъдещо поколение на управлението (timeout, доверена бот команда, `resume`) е 'stale-command' / 'future-command'; `resume` от
 * напуснал или елиминиран е 'player-left'.
 * (Непознат участник в `leave` / `resume` е 'unknown-player'; системна команда през клиентския вход — 'malformed-command'.)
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
  | 'deal-in-progress'
  | 'turn-expired'
  | 'too-early'
  | 'not-human-turn'
  | 'bot-controlled'
  | 'human-controlled'

/** Събития на мача (публични данни; не съдържат скрити плочки). Обобщението на рунда разкрива оставащите ръце — рундът е приключил. */
export type DominoMatchLevelEvent =
  | { type: 'round-scored'; summary: DominoRoundSummary; scores: DominoMatchScoreEntry[]; award: DominoRoundAward }
  | { type: 'round-pause-started'; roundNo: number; durationMs: number; nextStarterId: string }
  | { type: 'match-finished'; winnerId: string; reason: 'target' | 'last-remaining'; scores: DominoMatchScoreEntry[] }
  | { type: 'round-started'; roundNo: number; starterId: string; turnSeq: number }
  | { type: 'player-left'; playerId: string; status: 'leaving' | 'eliminated'; nextStarterId: string | null }
  | { type: 'player-eliminated'; playerId: string }
  | { type: 'deal-ended'; roundNo: number; turnSeq: number; playerId: string; deadlineAt: number }
  | { type: 'turn-expired'; roundNo: number; turnSeq: number; playerId: string }
  /** Смяна на управлението на място (Етап 3В): поемане от бота при изтекло време или връщане на човека. Публично; без скрити данни. */
  | { type: 'control-changed'; playerId: string; control: DominoPlayerControl; reason: 'turn-timeout' | 'resume' }

/**
 * Подредените събития на прехода. Събитията на рунда са СЪРВЪРНИ (теглещият вижда плочката) и носят неизброим `toJSON`, който хвърля:
 * към клиент — само през `projectDominoMatchEvents`. Събитията на мача са публични.
 */
export type DominoMatchEvent = DominoRoundEvent | DominoMatchLevelEvent

/** Среда на СИСТЕМНИЯ вход (сървърна настройка, никога от клиент). */
export type DominoMatchEnv = {
  /** Довереното текущо време (цели милисекунди) — задължително. */
  now: number
  /** Източникът на случайност за новото разбъркване; по подразбиране криптографски (единственият производствен източник). */
  random?: DominoRandomSource
  /**
   * Инжектираната чиста стратегия на бота за довършване на изтекъл ход (Етап 3В; реалната стратегия е Етап 3Д). Получава само защитения изглед на
   * мястото; без стратегия или при невалидно решение — детерминираният резервен ход. Сървърна настройка, никога от клиент.
   */
  botStrategy?: DominoBotStrategy
}

/**
 * Следващото необходимо системно действие и неговият абсолютен срок (без реални таймери). Обвързано с мача, рунда, вида и — за хода — turnSeq
 * (не със стъпката: тегленето не обезсилва срока). `command` е системната команда за подаване при `now >= dueAt`.
 */
export type DominoDueAction =
  | { kind: 'deal-end'; matchId: string; roundNo: number; turnSeq: null; playerId: null; dueAt: number; command: DominoDealEndCommand }
  | { kind: 'turn-timeout'; matchId: string; roundNo: number; turnSeq: number; playerId: string; dueAt: number; command: DominoTurnTimeoutCommand }
  | { kind: 'start-next-round'; matchId: string; roundNo: number; turnSeq: number; playerId: null; dueAt: number; command: DominoStartNextRoundCommand }

export type DominoMatchCommandResult =
  | { status: 'accepted'; state: DominoMatchState; events: DominoMatchEvent[] }
  | { status: 'rejected'; reason: DominoMatchRejectionReason; message: string }

type Snapshot = Record<string, unknown>
type ParsedSystemCommand = { ok: true; command: { type: string; matchId: string; roundNo: number; turnSeq: number | null; controlEpoch: number | null } } | { ok: false; message: string }
type ParsedLeaveCommand = { ok: true; matchId: string; playerId: string } | { ok: false; message: string }
type ParsedResumeCommand = { ok: true; matchId: string; playerId: string; controlEpoch: number } | { ok: false; message: string }
/** Кой подава командата: клиент от името на автентикирания `actorId` или доверен бот (с поколението на управлението, към което е вързан). */
type Authority = { channel: 'client'; actorId: string } | { channel: 'bot'; controlEpoch: number }

const SYSTEM_KEYS: Record<string, readonly string[]> = {
  'start-next-round': ['type', 'matchId', 'roundNo', 'turnSeq'],
  'deal-end': ['type', 'matchId', 'roundNo'],
  'turn-timeout': ['type', 'matchId', 'roundNo', 'turnSeq', 'controlEpoch'],
}
const LEAVE_KEYS = ['type', 'matchId', 'playerId']
const RESUME_KEYS = ['type', 'matchId', 'playerId', 'controlEpoch']
const CONTEXT_KEYS = ['actorId', 'now']
const BOT_CONTEXT_KEYS = ['now']
const SYSTEM_COMMAND_TYPES: readonly unknown[] = ['start-next-round', 'deal-end', 'turn-timeout']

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
 * КЛИЕНТСКИ вход: `place`, `draw`, `leave` и `resume` (Етап 3В) от името на `context.actorId` (доверен аргумент от автентикираната сесия; липсващ
 * или невалиден → 'invalid-input' — грешка на сървъра). Командата е недоверен вход: всичко нередно е отказ, не изключение; никое поле в нея не я
 * прави системна или доверена и не сменя управлението. Системна команда (`start-next-round`, `turn-timeout`, …) тук е 'malformed-command' — дори с
 * вярна идентичност. Не ползва случайност и стратегия. Състоянието се проверява преди и след прехода (повредено → 'invariant-violation').
 * Отказът не променя нищо и няма събития.
 */
export function applyDominoClientCommand(state: DominoMatchState, command: unknown, context: DominoClientContext): DominoMatchCommandResult {
  const { actorId, now } = readClientContext(context)
  assertDominoMatchState(state)
  assertDominoClockNotBackwards(state.updatedAt, now)
  const snapshot = readDominoCommandSnapshot(command)
  if (snapshot === null) return reject('malformed-command', 'command: expected a plain object with a few fields')
  const type = snapshot.type
  if (type === 'leave') return applyLeave(state, snapshot, actorId, now)
  if (type === 'resume') return applyResume(state, snapshot, actorId, now)
  if (type === 'place' || type === 'draw') return applyRoundCommand(state, snapshot, { channel: 'client', actorId }, now)
  if (SYSTEM_COMMAND_TYPES.includes(type)) return reject('malformed-command', 'command: system commands are not accepted from clients')
  return reject('malformed-command', 'command.type: expected "place", "draw", "leave" or "resume"')
}

/**
 * СИСТЕМЕН вход: `deal-end`, `turn-timeout` и `start-next-round` — сървърът ги подава по сроковете от `getDominoNextDueAction` (реалните
 * таймери са на runtime). Никога не се вика с клиентски данни. Игрови команди, напускане и връщане тук са 'malformed-command'. `env.now` е
 * задължително; `env.random` се ползва само от `start-next-round`, а `env.botStrategy` — само от `turn-timeout` (Етап 3В).
 */
export function applyDominoSystemCommand(state: DominoMatchState, command: unknown, env: DominoMatchEnv): DominoMatchCommandResult {
  if (typeof env !== 'object' || env === null) throw new DominoEngineError('invalid-input', 'env: expected an object')
  const now = readDominoNow(env.now, 'env.now')
  if (env.botStrategy !== undefined && typeof env.botStrategy !== 'function') throw new DominoEngineError('invalid-input', 'env.botStrategy: expected a function')
  assertDominoMatchState(state)
  assertDominoClockNotBackwards(state.updatedAt, now)
  const snapshot = readDominoCommandSnapshot(command)
  if (snapshot === null) return reject('malformed-command', 'command: expected a plain object with a few fields')
  if (!SYSTEM_COMMAND_TYPES.includes(snapshot.type)) return reject('malformed-command', 'command.type: expected a system command')
  const parsed = parseSystemCommand(snapshot)
  if (!parsed.ok) return reject('malformed-command', parsed.message)
  if (parsed.command.matchId !== state.matchId) return reject('wrong-match', 'the command belongs to another match')
  if (parsed.command.type === 'deal-end') return applyDealEnd(state, parsed.command.roundNo, now)
  if (parsed.command.type === 'turn-timeout') return applyTurnTimeout(state, parsed.command.roundNo, parsed.command.turnSeq!, parsed.command.controlEpoch!, env, now)
  return applyStartNextRound(state, parsed.command.roundNo, parsed.command.turnSeq!, env, now)
}

/**
 * ДОВЕРЕН вход на бот за място под управление на бот — доброволно напуснал ('leaving') или временно заместен ('active' + 'bot', Етап 3В) — само за
 * команди, направени от `createDominoTrustedBotCommand`. Всяка друга стойност (обикновен обект, копие, JSON, наследник, прокси) е 'untrusted-command'.
 * Командата минава през същите правила на играта като човешката (мач, идентичност на хода, право на ход, легалност) и е вързана с поколението на
 * управлението на мястото: на място под човек — 'not-bot-seat'; от друго поколение — 'stale-command' / 'future-command'. Не разбърква.
 */
export function applyDominoTrustedBotCommand(state: DominoMatchState, command: unknown, context: DominoBotContext): DominoMatchCommandResult {
  const now = readBotContext(context)
  assertDominoMatchState(state)
  assertDominoClockNotBackwards(state.updatedAt, now)
  if (!isDominoTrustedBotCommand(command)) return reject('untrusted-command', 'the command was not created for the trusted bot channel')
  const controlEpoch = getDominoTrustedBotCommandControlEpoch(command)!
  const snapshot = readDominoCommandSnapshot(command)
  if (snapshot === null) return reject('malformed-command', 'command: expected a plain object with a few fields')
  return applyRoundCommand(state, snapshot, { channel: 'bot', controlEpoch }, now)
}

/**
 * Най-ранното необходимо системно действие и неговият абсолютен срок; null — няма (приключил мач; ход на място под бот — временно заместен или
 * напуснал; действието на бота по време е Етап 3Г). За място под човек — `turn-timeout` за срока на хода, обвързан с поколението на управлението;
 * ако изтичането вече е записано от закъсняло връщане (Етап 3В), действието е дължимо веднага (срокът е минал) и довършва хода с бота.
 * Не създава таймери. Състоянието се проверява.
 */
export function getDominoNextDueAction(state: DominoMatchState): DominoDueAction | null {
  assertDominoMatchState(state)
  const timing = state.timing
  if (state.phase === 'finished' || timing === null) return null
  const matchId = state.matchId
  if (timing.kind === 'deal') {
    return { kind: 'deal-end', matchId, roundNo: timing.roundNo, turnSeq: null, playerId: null, dueAt: timing.endsAt, command: { type: 'deal-end', matchId, roundNo: timing.roundNo } }
  }
  if (timing.kind === 'pause') {
    const command = createDominoStartNextRoundCommand(state)!
    return { kind: 'start-next-round', matchId, roundNo: timing.roundNo, turnSeq: command.turnSeq, playerId: null, dueAt: timing.endsAt, command }
  }
  const playerId = state.round.currentPlayerId!
  if (state.statuses[playerId] !== 'active' || state.control[playerId] !== 'human') return null
  const controlEpoch = state.controlEpoch[playerId]!
  return {
    kind: 'turn-timeout', matchId, roundNo: timing.roundNo, turnSeq: timing.turnSeq, playerId, dueAt: timing.deadlineAt,
    command: { type: 'turn-timeout', matchId, roundNo: timing.roundNo, turnSeq: timing.turnSeq, controlEpoch },
  }
}

function applyRoundCommand(state: DominoMatchState, snapshot: Snapshot, authority: Authority, now: number): DominoMatchCommandResult {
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
  // Рундът тече: право на действие има само човекът с право на място под човек (клиент) или ботът на място под бот, което още е в рунда —
  // временно заместен или напуснал в този рунд (доверен канал, вързан с поколението на управлението на мястото).
  const actorStatus = getDominoPlayerStatus(state.statuses, snapshot.playerId)
  if (authority.channel === 'client') {
    if (actorStatus !== null && actorStatus !== 'active') return reject('player-left', 'the player has left the match and cannot act')
    if (actorStatus !== null && state.control[snapshot.playerId as string] === 'bot') return reject('bot-controlled', 'the seat is played by the bot: resume first')
  } else if (actorStatus !== null) {
    const playerId = snapshot.playerId as string
    if (actorStatus === 'eliminated' || state.control[playerId] !== 'bot') return reject('not-bot-seat', 'the seat is not played by the bot')
    const epoch = state.controlEpoch[playerId]!
    if (authority.controlEpoch < epoch) return reject('stale-command', 'the command belongs to an earlier control of the seat')
    if (authority.controlEpoch > epoch) return reject('future-command', 'the command belongs to a later control of the seat')
  }
  // Време: по време на раздаването никой не играе; човешкият ход е навреме само при now < deadlineAt и незаписано изтичане.
  if (state.timing !== null && state.timing.kind === 'deal') return reject('deal-in-progress', 'the tiles are being dealt')
  if (authority.channel === 'client' && isDominoTurnExpired(state.timing, now)) return reject('turn-expired', 'the time for this turn is over')
  if (attempt.status === 'rejected') {
    if (attempt.reason === 'round-finished') throw new DominoEngineError('invariant-violation', 'a playing round reported itself as finished')
    return reject(attempt.reason, attempt.message)
  }
  const next = cloneDominoMatchStateWithRound(state, attempt.state)
  next.turnSeq = attempt.state.turnSeq
  next.updatedAt = now
  const events: DominoMatchEvent[] = [...attempt.events]
  if (attempt.state.status === 'finished') concludeRound(next, events, now)
  // Нов ход (нов turnSeq, вкл. след автоматични пасове и при връщане към същия играч) — нов срок; стъпка в същия ход — същият срок.
  else if (attempt.state.turnSeq !== state.round.turnSeq) next.timing = createDominoTurnTiming(next.roundNo, attempt.state.turnSeq, now, next.config.turnSeconds)
  assertDominoMatchState(next)
  return { status: 'accepted', state: next, events }
}

/**
 * Точкува приключилия рунд (единственото място, където се променят точките), елиминира напусналите и избира следващата фаза. Променя само `next`.
 * Математическото обобщение е непроменено; реално начисленото е в `lastRoundAward`.
 */
function concludeRound(next: DominoMatchState, events: DominoMatchEvent[], now: number): void {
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
    next.timing = null
    events.push({ type: 'match-finished', winnerId: award.playerId, reason: 'target', scores: listDominoMatchScores(next) })
  } else {
    next.phase = 'round-pause'
    next.timing = createDominoPauseTiming(next.roundNo, now, next.config.roundPauseMs)
    events.push({ type: 'round-pause-started', roundNo: next.roundNo, durationMs: next.config.roundPauseMs, nextStarterId: resolveDominoNextStarterOfMatch(next)! })
  }
}

function applyLeave(state: DominoMatchState, snapshot: Snapshot, actorId: string, now: number): DominoMatchCommandResult {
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

  // Напускането не зависи от срока на хода и от раздаването; не рестартира никой срок (освен края на мача: тогава няма активен срок).
  const next = cloneDominoMatchStateWithRound(state, cloneDominoRoundState(state.round))
  next.updatedAt = now
  const events: DominoMatchEvent[] = []
  // Напусналият е винаги под бот (Етап 3В). Временно заместен — вече е под бот: поколението не се сменя, ходът не се рестартира и ботът не действа
  // повторно заради смяната на статуса. Човек — смяна на управлението (поколението +1): остарелите timeout-и за мястото стават невалидни.
  if (next.control[playerId] === 'human') {
    next.control[playerId] = 'bot'
    next.controlEpoch[playerId] = nextControlEpoch(next.controlEpoch[playerId]!)
  }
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
    next.timing = null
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

function applyStartNextRound(state: DominoMatchState, roundNoOfCommand: number, turnSeqOfCommand: number, env: DominoMatchEnv, now: number): DominoMatchCommandResult {
  const cmd = { roundNo: roundNoOfCommand, turnSeq: turnSeqOfCommand }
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
  // Паузата трае до своя край; преди него — отказ без разбъркване и без ново раздаване.
  if (state.timing === null || state.timing.kind !== 'pause' || now < state.timing.endsAt) return reject('too-early', 'the pause between the rounds is not over')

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
  // Новият рунд започва със сървърния интервал за раздаване; първият ход — с deal-end.
  next.timing = createDominoDealTiming(roundNo, now, next.config.dealMs)
  next.updatedAt = now
  assertDominoMatchState(next)
  return { status: 'accepted', state: next, events: [{ type: 'round-started', roundNo, starterId: round.starterId, turnSeq: round.turnSeq }] }
}

/** Край на раздаването: започва първия ход на рунда със срок от `now`. */
function applyDealEnd(state: DominoMatchState, roundNo: number, now: number): DominoMatchCommandResult {
  if (state.phase === 'finished') return reject('match-finished', 'the match is over')
  const current = state.round.roundNo
  if (roundNo < current || (roundNo === current && state.phase !== 'round-active')) return reject('stale-command', 'the deal of this round is over')
  if (roundNo > current) return reject('future-command', 'the command refers to a round that has not started')
  if (state.timing === null || state.timing.kind !== 'deal') return reject('stale-command', 'the deal of this round is over')
  if (now < state.timing.endsAt) return reject('too-early', 'the tiles are still being dealt')
  const next = cloneDominoMatchStateWithRound(state, cloneDominoRoundState(state.round))
  next.timing = createDominoTurnTiming(current, state.round.turnSeq, now, state.config.turnSeconds)
  next.updatedAt = now
  assertDominoMatchState(next)
  return { status: 'accepted', state: next, events: [{ type: 'deal-ended', roundNo: current, turnSeq: state.round.turnSeq, playerId: state.round.currentPlayerId!, deadlineAt: next.timing.deadlineAt }] }
}

/**
 * Изтичане на човешкия срок (Етап 3В). При ПЪРВОТО изтичане ботът поема мястото (статусът остава 'active', управлението става 'bot', поколението +1,
 * събития `turn-expired` и `control-changed`) и в същия преход довършва изтеклия ход. Ако изтичането вече е записано от закъсняло връщане (човекът
 * си е върнал управлението след срока на собствения си ход), ботът само довършва хода — без ново поемане: управлението остава на човека.
 * Не се прилага преди срока, по време на раздаване, в пауза, за място под бот или на напуснал, след края на мача и при остаряла идентичност.
 */
function applyTurnTimeout(state: DominoMatchState, roundNo: number, turnSeq: number, controlEpoch: number, env: DominoMatchEnv, now: number): DominoMatchCommandResult {
  if (state.phase === 'finished') return reject('match-finished', 'the match is over')
  if (state.phase === 'round-pause') return reject('round-pause', 'no turn runs between rounds')
  const round = state.round
  if (roundNo < round.roundNo) return reject('stale-command', 'the command refers to an older round')
  if (roundNo > round.roundNo) return reject('future-command', 'the command refers to a round that has not started')
  const timing = state.timing
  if (timing === null || timing.kind === 'deal') return reject('deal-in-progress', 'the tiles are being dealt')
  if (timing.kind !== 'turn') throw new DominoEngineError('invariant-violation', 'an active round has no turn timing')
  if (turnSeq < timing.turnSeq) return reject('stale-command', 'the command refers to an older turn')
  if (turnSeq > timing.turnSeq) return reject('future-command', 'the command refers to a turn that has not started')
  const playerId = round.currentPlayerId!
  const epoch = state.controlEpoch[playerId]!
  if (controlEpoch < epoch) return reject('stale-command', 'the control of the seat changed after this timeout was scheduled')
  if (controlEpoch > epoch) return reject('future-command', 'the command refers to a later control of the seat')
  if (state.statuses[playerId] !== 'active' || state.control[playerId] !== 'human') return reject('not-human-turn', 'the seat on turn is played by the bot')
  if (now < timing.deadlineAt) return reject('too-early', 'the time for this turn is not over')

  const next = cloneDominoMatchStateWithRound(state, cloneDominoRoundState(round))
  next.updatedAt = now
  const events: DominoMatchEvent[] = []
  if (timing.expiredAt === null) {
    // Първо изтичане: ботът поема незабавно (без 1–2 s закъснение — то е за следващите ходове на бота, Етап 3Г).
    events.push({ type: 'turn-expired', roundNo: round.roundNo, turnSeq: timing.turnSeq, playerId })
    next.control[playerId] = 'bot'
    next.controlEpoch[playerId] = nextControlEpoch(epoch)
    events.push({ type: 'control-changed', playerId, control: 'bot', reason: 'turn-timeout' })
  }
  // В същия преход ботът довършва изтеклия ход: тегли до ход или празна купчина, поставя или пасува автоматично. Само този ход.
  const completion = completeDominoTurnByBot(next.round, playerId, env.botStrategy)
  next.round = completion.round
  next.turnSeq = completion.round.turnSeq
  events.push(...completion.events)
  if (completion.round.status === 'finished') concludeRound(next, events, now)
  else next.timing = createDominoTurnTiming(next.roundNo, completion.round.turnSeq, now, next.config.turnSeconds)
  assertDominoMatchState(next)
  return { status: 'accepted', state: next, events }
}

/**
 * Връщане на временно заместения участник (клиентски вход, Етап 3В). Само от самия участник (`actorId`), за мача и за ТЕКУЩОТО поколение на
 * управлението на мястото. Без нов срок: срокът на текущия ход (`startedAt`, `deadlineAt`) не се пипа. В своя ход след срока (закъснял runtime) —
 * управлението се връща, а изтичането се записва: закъснял човешки ход е отказан ('turn-expired'), системният `turn-timeout` за същия ход е дължим
 * веднага и довършва хода с бота, без ново поемане. Повторено връщане при управление от човека няма ефект; напусналите нямат право на връщане.
 */
function applyResume(state: DominoMatchState, snapshot: Snapshot, actorId: string, now: number): DominoMatchCommandResult {
  const parsed = parseResumeCommand(snapshot)
  if (!parsed.ok) return reject('malformed-command', parsed.message)
  if (parsed.matchId !== state.matchId) return reject('wrong-match', 'the command belongs to another match')
  if (parsed.playerId !== actorId) return reject('actor-mismatch', 'the command is not sent by its player')
  if (state.phase === 'finished') return reject('match-finished', 'the match is over')
  const playerId = parsed.playerId
  const status = getDominoPlayerStatus(state.statuses, playerId)
  if (status === null) return reject('unknown-player', 'the player does not take part in this match')
  if (status !== 'active') return reject('player-left', 'a player who has left cannot resume')
  const epoch = state.controlEpoch[playerId]!
  if (parsed.controlEpoch < epoch) return reject('stale-command', 'the command refers to an earlier control of the seat')
  if (parsed.controlEpoch > epoch) return reject('future-command', 'the command refers to a later control of the seat')
  if (state.control[playerId] !== 'bot') return reject('human-controlled', 'the player already controls the seat')

  const next = cloneDominoMatchStateWithRound(state, cloneDominoRoundState(state.round))
  next.updatedAt = now
  next.control[playerId] = 'human'
  next.controlEpoch[playerId] = nextControlEpoch(epoch)
  const events: DominoMatchEvent[] = [{ type: 'control-changed', playerId, control: 'human', reason: 'resume' }]
  const timing = next.timing
  if (state.phase === 'round-active' && timing !== null && timing.kind === 'turn' && state.round.currentPlayerId === playerId && now >= timing.deadlineAt) {
    // Собственият ход е изтекъл, а ботът още не е действал (закъснял runtime): нов срок няма. Изтичането се записва; ходът се довършва от бота
    // с дължимия веднага `turn-timeout`, а управлението остава на човека за следващия ход.
    next.timing = { ...timing, expiredAt: now }
    events.push({ type: 'turn-expired', roundNo: state.round.roundNo, turnSeq: timing.turnSeq, playerId })
  }
  assertDominoMatchState(next)
  return { status: 'accepted', state: next, events }
}

/** Следващото поколение на управлението; извън безопасните цели числа е недостижимо (всяка смяна иска изтекъл срок или клиентска команда). */
function nextControlEpoch(epoch: number): number {
  if (epoch >= Number.MAX_SAFE_INTEGER) throw new DominoEngineError('invariant-violation', 'the control generation left the safe integer range')
  return epoch + 1
}

/** Недоверен вход вече е моментна снимка (обикновени данни): тук се проверява само формата на системната команда. */
function parseSystemCommand(record: Snapshot): ParsedSystemCommand {
  const type = record.type as string
  const expected = SYSTEM_KEYS[type]!
  const keys = Object.keys(record)
  if (keys.length !== expected.length || keys.some((key) => !expected.includes(key))) return { ok: false, message: 'command: unexpected or missing field' }
  const matchId = record.matchId
  const roundNo = record.roundNo
  if (!isValidId(matchId)) return { ok: false, message: 'command.matchId: expected the id of the match' }
  if (!isPositiveSafeInt(roundNo)) return { ok: false, message: 'command.roundNo: expected a positive integer' }
  if (type === 'deal-end') return { ok: true, command: { type, matchId, roundNo, turnSeq: null, controlEpoch: null } }
  const turnSeq = record.turnSeq
  if (!isPositiveSafeInt(turnSeq)) return { ok: false, message: 'command.turnSeq: expected a positive integer' }
  if (type === 'start-next-round') return { ok: true, command: { type, matchId, roundNo, turnSeq, controlEpoch: null } }
  const controlEpoch = record.controlEpoch
  if (!isNonNegativeSafeInt(controlEpoch)) return { ok: false, message: 'command.controlEpoch: expected a non-negative integer' }
  return { ok: true, command: { type, matchId, roundNo, turnSeq, controlEpoch } }
}

function parseResumeCommand(record: Snapshot): ParsedResumeCommand {
  const keys = Object.keys(record)
  if (keys.length !== RESUME_KEYS.length || keys.some((key) => !RESUME_KEYS.includes(key))) return { ok: false, message: 'command: unexpected or missing field' }
  const matchId = record.matchId
  const playerId = record.playerId
  const controlEpoch = record.controlEpoch
  if (!isValidId(matchId)) return { ok: false, message: 'command.matchId: expected the id of the match' }
  if (!isValidId(playerId)) return { ok: false, message: 'command.playerId: expected a non-empty string' }
  if (!isNonNegativeSafeInt(controlEpoch)) return { ok: false, message: 'command.controlEpoch: expected a non-negative integer' }
  return { ok: true, matchId, playerId, controlEpoch }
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

/** Довереният контекст на клиентския вход идва от runtime: точно `{ actorId, now }` с валидни стойности, иначе грешка на сървъра. */
function readClientContext(context: unknown): { actorId: string; now: number } {
  if (typeof context !== 'object' || context === null || Array.isArray(context)) throw new DominoEngineError('invalid-input', 'context: expected { actorId, now } from the authenticated session and the server clock')
  const keys = Object.keys(context)
  if (keys.length !== CONTEXT_KEYS.length || keys.some((key) => !CONTEXT_KEYS.includes(key))) throw new DominoEngineError('invalid-input', 'context: expected exactly { actorId, now }')
  const record = context as Record<string, unknown>
  const actorId: unknown = record.actorId
  if (!isValidId(actorId)) throw new DominoEngineError('invalid-input', 'context.actorId: expected the id of the authenticated player')
  return { actorId, now: readDominoNow(record.now, 'context.now') }
}

/** Довереният контекст на канала на бота: точно `{ now }`. */
function readBotContext(context: unknown): number {
  if (typeof context !== 'object' || context === null || Array.isArray(context)) throw new DominoEngineError('invalid-input', 'context: expected { now } from the server clock')
  const keys = Object.keys(context)
  if (keys.length !== BOT_CONTEXT_KEYS.length || keys[0] !== 'now') throw new DominoEngineError('invalid-input', 'context: expected exactly { now }')
  return readDominoNow((context as Record<string, unknown>).now, 'context.now')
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

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

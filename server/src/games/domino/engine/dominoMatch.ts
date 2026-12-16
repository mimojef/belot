// Домино — СЪСТОЯНИЕ НА МАЧА: старт, фази, статуси на участниците, натрупани точки и проверка на съгласуваността (чиста логика; Етапи 2Б и 2В).
//
// Мачът е поредица от рундове (един `DominoRoundState` от Етап 1Б) с натрупване на точки (обобщение от Етап 2А) до достигане на целта или до
// победа на последния останал участник (Етап 2В). Този модул описва САМО състоянието и неговите инварианти; преходите са в dominoMatchCommands.ts,
// а защитеният изглед — в dominoMatchView.ts.
//
// Фази (`phase`):
//   • 'round-active' — рундът тече (`round.status === 'playing'`);
//   • 'round-pause'  — рундът е приключил, точките са начислени (или няма начисляване), мачът продължава; следва системната команда за следващ рунд;
//   • 'finished'     — мачът е приключил завинаги: победител с достигната цел ('target') или единственият останал участник ('last-remaining').
//
// Участници (Етап 2В). `playerOrder` е ПЪРВОНАЧАЛНИЯТ списък и ред — фиксиран за целия мач; `statuses` казва кой още има право да печели:
// 'active' (има право), 'leaving' (доброволно напуснал в текущия рунд — рундът му се довършва от доверен бот) и 'eliminated' (окончателно извън мача).
// Участниците в ТЕКУЩИЯ рунд (`round.playerOrder`) са подредица на `playerOrder`: рунд 1 е с всички; следващите — само с 'active'.
// `initialPlayerCount`, целта и паузата никога не се променят. Точките на напусналите остават като история и не се прехвърлят.
//
// Компактно състояние (само обикновени данни, без история): в `round` стои ТЕКУЩИЯТ рунд, а след приключването му — последният
// приключил рунд (докато не започне следващият); в `lastRound` — математическото обобщение само на последния приключил рунд, а в `lastRoundAward` —
// какво реално е начислено за него (при бот на напуснал победител и при равенство — нищо). Историята на рундовете и командите НЕ се пази (Етап 4).
// При победа на последния останал по време на рунд, който тече, този рунд остава в `round` НЕДОВЪРШЕН (без точкуване и без обобщение за него).
//
// Време (Етап 3Б): `timing` е единственият активен срок (раздаване, ход или пауза; null при край), а `updatedAt` — довереното време на последния
// приет преход (виж dominoMatchTiming.ts). Конфигурацията включва `turnSeconds` и `dealMs`.
//
// Управление (Етап 3В): `control` — кой управлява мястото ('human' | 'bot'), отделно от статуса; `controlEpoch` — поколението на управлението на
// мястото (расте с 1 при всяка смяна; нечетно ⇔ 'bot'). Всички започват като 'active' + 'human' (поколение 0); 'leaving' и 'eliminated' са винаги
// 'bot'. Временно заместеният ('active' + 'bot') запазва правото на връщане, победа и награда. Управлението се запазва между рундовете и
// замръзва при края на мача (запазва се такова, каквото е било в момента на приключването).
//
// Планиране на бота (Етап 3Г): `botSeed` — скритото фиксирано семе на мача (128 бита; от източника на случайност при старта — в продукция
// криптографския). Никога не се показва в изглед или събитие. От него, рунда, хода и участника се извежда реакцията на бота (1–2 s); абсолютният
// срок (`timing.botActionAt`) се записва при планирането. Проверява се: ход на място под бот ⇔ има срок на бота; срокът минус реакцията е
// между началото на хода и последния приет преход (за временно заместен — точно началото на хода); отложено връщане има само временно заместен.
//
// Формат: `formatVersion` е 1 и в Етап 2В. Състоянието на мача не е записвано никъде преди Етап 4 (няма persistence), затова полетата `statuses` и
// `lastRoundAward` (2В), `timing` и `updatedAt` (3Б), `control` и `controlEpoch` (3В), `botSeed` и новият запис на хода (3Г) са част от формат 1;
// състояние без тях се отказва като повредено.
//
// Какво проверява `findDominoMatchViolations` (проверимо от самия snapshot): структурата, 2 или 4 различни участници, фиксираната
// конфигурация, ключовете и стойностите на точките и статусите, съответствието фаза ↔ рунд ↔ обобщение ↔ начисляване ↔ крайен резултат, номерата на
// рунда и turnSeq, участниците на рунда спрямо статусите, започващия играч (по правилото за първия рунд; по обобщението и елиминирането за следващите),
// победителя и точките спрямо целта.
// Какво НЕ може да се възстанови от компактния snapshot (документирано; пази се надеждно от прехода, не от валидатора): идентификаторът
// на мача и конфигурацията (всяка валидна стойност е допустима), точките преди последния рунд и дали точките на последния рунд са
// включени точно веднъж (проверява се само долната граница `точки ≥ начислените`), точките на играчите без победа, кои плочки са били
// раздадени в миналите рундове, опаковането на скритите плочки между скритите места на текущия рунд (като в 1В), започващият на рунд,
// който е прекъснат от победа на последния останал, и кои точно участници са напуснали в кой момент. Етап 3В: за управлението се проверяват
// стойностите, съответствието с четността на поколението и „напуснал ⇒ бот“; не се извежда колко пъти точно е сменяно управлението (само
// четността) и кога — поколението е брояч, който пази преходът.

import { DOMINO_MAX_PLAYER_ID_LENGTH, assertValidDominoPlayerIds } from './dominoDeal.js'
import { determineDominoOpening } from './dominoOpening.js'
import { createCryptoDominoRandomSource, createDominoMatchSeed, deriveDominoBotDelayMs, isDominoMatchSeed, type DominoRandomSource } from './dominoRandom.js'
import { DOMINO_MAX_TURN_SEQ, cloneDominoRoundState, findDominoRoundViolations, startDominoRound, type DominoRoundState } from './dominoRound.js'
import { findDominoRoundSummaryViolations, scoreDominoRound, type DominoRoundSummary } from './dominoScoring.js'
import { DominoEngineError } from './dominoTiles.js'
import {
  DOMINO_DEFAULT_DEAL_MS,
  DOMINO_DEFAULT_TURN_SECONDS,
  DOMINO_MAX_DEAL_MS,
  cloneDominoMatchTiming,
  createDominoDealTiming,
  inspectDominoMatchTiming,
  isDominoTime,
  isDominoTurnSeconds,
  readDominoNow,
  type DominoMatchTiming,
  type DominoTurnSeconds,
} from './dominoMatchTiming.js'
import {
  countDominoStatuses,
  dominoControlOfEpoch,
  getDominoPlayerStatus,
  isDominoPlayerControl,
  isDominoPlayerStatus,
  isDominoSubsequence,
  resolveDominoNextStarter,
  type DominoControlEpochs,
  type DominoPlayerControl,
  type DominoPlayerControls,
  type DominoPlayerStatus,
  type DominoPlayerStatuses,
  type DominoRoundAward,
} from './dominoMatchPlayers.js'

export const DOMINO_MATCH_FORMAT_VERSION = 1
export const DOMINO_DEFAULT_TARGET_SCORE_2_PLAYERS = 50
export const DOMINO_DEFAULT_TARGET_SCORE_4_PLAYERS = 100
/** Одобрената пауза между рундовете по подразбиране — 5 секунди. Двигателят само я носи като данни; реалното изчакване е в Етап 3. */
export const DOMINO_DEFAULT_ROUND_PAUSE_MS = 5000
/** Защитни граници на конфигурацията (разумни горни граници, не правило на играта). */
export const DOMINO_MAX_TARGET_SCORE = 1_000_000
export const DOMINO_MAX_ROUND_PAUSE_MS = 60_000

export type DominoMatchPhase = 'round-active' | 'round-pause' | 'finished'

/**
 * Конфигурацията се фиксира при старта на мача и никога не се променя (дори когато останат по-малко участници); игрова команда не може да я
 * промени. `turnSeconds` — времето за ход (5/10/15/20/30); `dealMs` — сървърният интервал за раздаване; `roundPauseMs` — паузата между рундовете.
 */
export type DominoMatchConfig = { targetScore: number; roundPauseMs: number; turnSeconds: DominoTurnSeconds; dealMs: number }

/**
 * Резултат на приключил мач: точно един победител с право да печели. 'target' — достигнал или надхвърлил целта; 'last-remaining' — единственият
 * ненапуснал участник (целта не е условие; текущият рунд не се довършва и не се точкува).
 * `winnerControlledByBot` (Етап 3Е) — дали победителят е под управление на бот В МОМЕНТА НА ФИНАЛИЗИРАНЕ. Фиксира се атомарно в същия преход, който
 * определя победителя (`control[winnerId] === 'bot'`), и никога не се преизчислява: след края на мача управлението не може да се промени, а
 * валидаторът изисква съгласуваност с него. Не зависи от онлайн статус, история на заместванията, брой ходове на бота или връщания.
 */
export type DominoMatchResult = { winnerId: string; reason: 'target' | 'last-remaining'; winnerControlledByBot: boolean }

export type DominoMatchState = {
  formatVersion: 1
  matchId: string
  /** Участниците по часовниковата стрелка; първоначалният списък, фиксиран за целия мач (и за напусналите). */
  playerOrder: string[]
  initialPlayerCount: 2 | 4
  config: DominoMatchConfig
  /** Натрупаните точки по участник (и на напусналите — като история). Не се ограничават до целта (62 при цел 50 е допустимо). */
  scores: Record<string, number>
  /** Кой още има право да печели мача ('active'), кой довършва рунда чрез бот ('leaving') и кой е извън мача ('eliminated'). */
  statuses: DominoPlayerStatuses
  /** Кой управлява мястото в момента ('human' | 'bot'), отделно от статуса (Етап 3В). 'leaving' и 'eliminated' са винаги 'bot'. */
  control: DominoPlayerControls
  /** Поколението на управлението по място: расте с 1 при всяка смяна (нечетно ⇔ 'bot'); обвързва timeout, бот командите и връщането (Етап 3В). */
  controlEpoch: DominoControlEpochs
  /** Скритото фиксирано семе на мача за реакцията на бота (Етап 3Г): 32 шестнайсетични знака. НИКОГА към клиент. */
  botSeed: string
  phase: DominoMatchPhase
  /** Номерът на текущия (или последния приключил) рунд; расте монотонно с 1. */
  roundNo: number
  /** Глобалният turnSeq на мача: последният използван (= този на `round`); следващият рунд започва от него + 1. */
  turnSeq: number
  /**
   * Текущият рунд; при 'round-pause' и при приключване с цел — последният приключил рунд; при победа на последния останал по време на рунд —
   * прекъснатият (недовършен) рунд.
   */
  round: DominoRoundState
  /** Математическото обобщение на последния ПРИКЛЮЧИЛ рунд (null само докато първият рунд тече или е прекъснат). */
  lastRound: DominoRoundSummary | null
  /** Какво реално е начислено за последния приключил рунд (null точно когато `lastRound` е null). */
  lastRoundAward: DominoRoundAward | null
  result: DominoMatchResult | null
  /** Активният срок (раздаване, ход или пауза); null при приключил мач. Само един запис — без история (Етап 3Б). */
  timing: DominoMatchTiming | null
  /** Довереното време на последния приет преход; часовникът не може да върви назад спрямо него. */
  updatedAt: number
}

export type DominoMatchStartInput = {
  matchId: string
  playerIds: readonly string[]
  /** Положително цяло число; по подразбиране 50 при 2 и 100 при 4 участници. */
  targetScore?: number
  /** По подразбиране 5000. */
  roundPauseMs?: number
  /** Време за ход в секунди: 5, 10, 15, 20 или 30; по подразбиране 15. */
  turnSeconds?: number
  /** Сървърният интервал за раздаване в ms (1..30 000); по подразбиране 1000. */
  dealMs?: number
  /** Довереното текущо време от сървърния слой (цели милисекунди). Задължително: двигателят няма собствен часовник. */
  now: number
  /** По подразбиране — криптографски източник. */
  random?: DominoRandomSource
  /**
   * Източникът на скритото семе на мача за реакцията на бота (Етап 3Г); по подразбиране — криптографски. Отделен от `random`, за да не измества
   * разбъркването. Само сървърен код (тестове подават детерминиран източник); никога от клиент.
   */
  seedSource?: DominoRandomSource
}

export type DominoMatchViolationCode = 'match-structure' | 'match-players' | 'match-config' | 'match-scores' | 'match-phase' | 'match-round' | 'match-summary' | 'match-result' | 'match-timing'
export type DominoMatchViolation = { code: DominoMatchViolationCode; message: string }
export type DominoMatchScoreEntry = { playerId: string; score: number }
/**
 * Публичните данни на участник (за изгледа): статус, управление, поколение на управлението (нужно за командата за връщане), дали може да
 * се върне (временно заместен в незавършен мач) и точки.
 */
export type DominoMatchPlayerEntry = {
  playerId: string
  status: DominoPlayerStatus
  control: DominoPlayerControl
  controlEpoch: number
  /** Може ли да изпрати `resume` сега (временно заместен, мачът не е приключил и няма чакащо отложено връщане). */
  canResume: boolean
  /** Отложено връщане (Етап 3Г): поискано след срока на собствения ход; ботът довършва хода, после управлението става човешко. */
  resumePending: boolean
  score: number
}

const MATCH_KEYS = ['formatVersion', 'matchId', 'playerOrder', 'initialPlayerCount', 'config', 'scores', 'statuses', 'control', 'controlEpoch', 'botSeed', 'phase', 'roundNo', 'turnSeq', 'round', 'lastRound', 'lastRoundAward', 'result', 'timing', 'updatedAt'] as const
const START_INPUT_KEYS: readonly string[] = ['matchId', 'playerIds', 'targetScore', 'roundPauseMs', 'turnSeconds', 'dealMs', 'now', 'random', 'seedSource']
const CONFIG_KEYS = ['targetScore', 'roundPauseMs', 'turnSeconds', 'dealMs'] as const
const RESULT_KEYS = ['winnerId', 'reason', 'winnerControlledByBot'] as const
const AWARD_KEYS = ['playerId', 'points', 'reason'] as const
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
 * Всички участници са 'active' + 'human' (поколение на управлението 0): мач не може да започне с ботове — входът няма такова поле, а всяко непознато
 * поле (напр. `control`, `bots`) е 'invalid-input'. Невалиден вход (1 или 3 участници, повтарящи се или невалидни идентификатори, невалидна цел) → 'invalid-input'.
 */
export function startDominoMatch(input: DominoMatchStartInput): DominoMatchState {
  if (!isRecord(input)) throw new DominoEngineError('invalid-input', 'input: expected an object')
  if (Object.keys(input).some((key) => !START_INPUT_KEYS.includes(key))) throw new DominoEngineError('invalid-input', 'input: unexpected field (a match starts with human players only)')
  const matchId: unknown = input.matchId
  const playerIds: unknown = input.playerIds
  const targetScore: unknown = input.targetScore
  const roundPauseMs: unknown = input.roundPauseMs
  const turnSeconds: unknown = input.turnSeconds
  const dealMs: unknown = input.dealMs
  const now = readDominoNow(input.now, 'now')
  if (!isValidMatchId(matchId)) throw new DominoEngineError('invalid-input', `matchId: expected a non-empty string of at most ${DOMINO_MAX_PLAYER_ID_LENGTH} characters`)
  assertValidDominoPlayerIds(playerIds)
  if (playerIds.length !== 2 && playerIds.length !== 4) {
    throw new DominoEngineError('invalid-input', `playerIds: a match starts only with 2 or 4 players, got ${playerIds.length}`)
  }
  const playerCount = playerIds.length as 2 | 4
  const config: DominoMatchConfig = {
    targetScore: targetScore === undefined ? defaultDominoTargetScore(playerCount) : validTargetScore(targetScore),
    roundPauseMs: roundPauseMs === undefined ? DOMINO_DEFAULT_ROUND_PAUSE_MS : validRoundPauseMs(roundPauseMs),
    turnSeconds: turnSeconds === undefined ? DOMINO_DEFAULT_TURN_SECONDS : validTurnSeconds(turnSeconds),
    dealMs: dealMs === undefined ? DOMINO_DEFAULT_DEAL_MS : validDealMs(dealMs),
  }
  const round = startDominoRound({ roundNo: 1, playerIds, starter: { kind: 'opening' }, random: input.random, firstTurnSeq: 1 })
  // Семето се тегли от ОТДЕЛЕН източник (по подразбиране криптографския): потокът на разбъркването не се измества и раздаванията не зависят от него.
  const seedSource: unknown = input.seedSource
  if (seedSource !== undefined && (typeof seedSource !== 'object' || seedSource === null || typeof (seedSource as DominoRandomSource).nextInt !== 'function')) {
    throw new DominoEngineError('invalid-input', 'seedSource: expected a random source')
  }
  const botSeed = createDominoMatchSeed((seedSource as DominoRandomSource | undefined) ?? createCryptoDominoRandomSource())
  const state: DominoMatchState = {
    formatVersion: DOMINO_MATCH_FORMAT_VERSION,
    matchId,
    playerOrder: [...playerIds],
    initialPlayerCount: playerCount,
    config,
    scores: Object.fromEntries(playerIds.map((playerId) => [playerId, 0])),
    statuses: Object.fromEntries(playerIds.map((playerId) => [playerId, 'active' as DominoPlayerStatus])),
    control: Object.fromEntries(playerIds.map((playerId) => [playerId, 'human' as DominoPlayerControl])),
    controlEpoch: Object.fromEntries(playerIds.map((playerId) => [playerId, 0])),
    botSeed,
    phase: 'round-active',
    roundNo: 1,
    turnSeq: round.turnSeq,
    round,
    lastRound: null,
    lastRoundAward: null,
    result: null,
    // Рундът започва със сървърния интервал за раздаване; първият ход започва с системната команда deal-end.
    timing: createDominoDealTiming(1, now, config.dealMs),
    updatedAt: now,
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

/** Копие на начисляването за рунд. */
export function cloneDominoRoundAward(award: DominoRoundAward): DominoRoundAward {
  return { playerId: award.playerId, points: award.points, reason: award.reason }
}

/** Дълбоко копие на състоянието на мача с НОВ текущ рунд (`round` се взема от аргумента, не се копира от `state`). Предполага валидно състояние. */
export function cloneDominoMatchStateWithRound(state: DominoMatchState, round: DominoRoundState): DominoMatchState {
  return {
    formatVersion: state.formatVersion,
    matchId: state.matchId,
    playerOrder: [...state.playerOrder],
    initialPlayerCount: state.initialPlayerCount,
    config: { targetScore: state.config.targetScore, roundPauseMs: state.config.roundPauseMs, turnSeconds: state.config.turnSeconds, dealMs: state.config.dealMs },
    // fromEntries: безопасно и за име на участник като „__proto__“.
    scores: Object.fromEntries(state.playerOrder.map((playerId) => [playerId, state.scores[playerId]!])),
    statuses: Object.fromEntries(state.playerOrder.map((playerId) => [playerId, state.statuses[playerId]!])),
    control: Object.fromEntries(state.playerOrder.map((playerId) => [playerId, state.control[playerId]!])),
    controlEpoch: Object.fromEntries(state.playerOrder.map((playerId) => [playerId, state.controlEpoch[playerId]!])),
    botSeed: state.botSeed,
    phase: state.phase,
    roundNo: state.roundNo,
    turnSeq: state.turnSeq,
    round,
    lastRound: state.lastRound === null ? null : cloneDominoRoundSummary(state.lastRound),
    lastRoundAward: state.lastRoundAward === null ? null : cloneDominoRoundAward(state.lastRoundAward),
    result: state.result === null ? null : cloneDominoMatchResult(state.result),
    timing: cloneDominoMatchTiming(state.timing),
    updatedAt: state.updatedAt,
  }
}

/** Дълбоко копие на състоянието на мача. Предполага валидно състояние. */
/** Копие на крайния резултат (обикновени данни). */
export function cloneDominoMatchResult(result: DominoMatchResult): DominoMatchResult {
  return { winnerId: result.winnerId, reason: result.reason, winnerControlledByBot: result.winnerControlledByBot }
}

/**
 * Крайният резултат за победителя `winnerId` по `reason` в състоянието, което ТОЧНО СЕГА се финализира (Етап 3Е): видът на победата е управлението
 * на победителя в този момент. Единственото място, където се определя `winnerControlledByBot`.
 */
export function createDominoMatchResult(state: DominoMatchState, winnerId: string, reason: DominoMatchResult['reason']): DominoMatchResult {
  return { winnerId, reason, winnerControlledByBot: state.control[winnerId] === 'bot' }
}

export function cloneDominoMatchState(state: DominoMatchState): DominoMatchState {
  return cloneDominoMatchStateWithRound(state, cloneDominoRoundState(state.round))
}

/** Точките на участниците по реда на масата (за събития и изглед). Предполага валидно състояние. */
export function listDominoMatchScores(state: DominoMatchState): DominoMatchScoreEntry[] {
  return state.playerOrder.map((playerId) => ({ playerId, score: state.scores[playerId]! }))
}

/** Участниците по реда на масата със статус, управление и точки (за изглед). Предполага валидно състояние. */
export function listDominoMatchPlayers(state: DominoMatchState): DominoMatchPlayerEntry[] {
  return state.playerOrder.map((playerId) => ({
    playerId,
    status: state.statuses[playerId]!,
    control: state.control[playerId]!,
    controlEpoch: state.controlEpoch[playerId]!,
    canResume: canDominoPlayerResume(state, playerId),
    resumePending: isDominoResumePending(state, playerId),
    score: state.scores[playerId]!,
  }))
}

/**
 * Дали участникът може да си върне управлението (Етап 3В): временно заместен ('active' + 'bot') в незавършен мач, без вече чакащо отложено
 * връщане (Етап 3Г). Доброволно напусналите и елиминираните нямат право на връщане; след края на мача управлението е замразено. Предполага валидно състояние.
 */
export function canDominoPlayerResume(state: DominoMatchState, playerId: string): boolean {
  return state.phase !== 'finished' && getDominoPlayerStatus(state.statuses, playerId) === 'active' && state.control[playerId] === 'bot' && !isDominoResumePending(state, playerId)
}

/** Чака ли участникът отложено връщане (Етап 3Г): поискано след срока на собствения му ход, докато ботът го довърши. Предполага валидно състояние. */
export function isDominoResumePending(state: DominoMatchState, playerId: string): boolean {
  const timing = state.timing
  return timing !== null && timing.kind === 'turn' && timing.resumeRequestedAt !== null && state.round.currentPlayerId === playerId
}

/**
 * Кой започва следващия рунд при ТЕКУЩИТЕ статуси: предвиденият от обобщението (победител или предишен започващ), а ако той е извън мача —
 * следващият с право по часовниковата стрелка от първоначалното му място. Само за приключил рунд (иначе null). Предполага валидно състояние.
 */
export function resolveDominoNextStarterOfMatch(state: DominoMatchState): string | null {
  if (state.round.status !== 'finished' || state.lastRound === null) return null
  return resolveDominoNextStarter(state.playerOrder, state.lastRound.nextStarter.playerId, (playerId) => state.statuses[playerId] === 'active')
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
  const { formatVersion, matchId, playerOrder, initialPlayerCount, config, scores, statuses, control, controlEpoch, botSeed, phase, roundNo, turnSeq, round, lastRound, lastRoundAward, result, timing, updatedAt } = input

  if (formatVersion !== DOMINO_MATCH_FORMAT_VERSION) add('match-structure', `formatVersion: expected ${DOMINO_MATCH_FORMAT_VERSION}`)
  const seed = isDominoMatchSeed(botSeed) ? botSeed : null
  if (seed === null) add('match-structure', 'botSeed: expected 32 lowercase hexadecimal characters')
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
  if (!isRecord(config) || !hasExactKeys(config, CONFIG_KEYS)) add('match-config', 'config: expected exactly { targetScore, roundPauseMs, turnSeconds, dealMs }')
  else {
    if (isIntBetween(config.targetScore, 1, DOMINO_MAX_TARGET_SCORE)) target = config.targetScore
    else add('match-config', `config.targetScore: expected an integer in [1, ${DOMINO_MAX_TARGET_SCORE}]`)
    if (!isIntBetween(config.roundPauseMs, 1, DOMINO_MAX_ROUND_PAUSE_MS)) add('match-config', `config.roundPauseMs: expected an integer in [1, ${DOMINO_MAX_ROUND_PAUSE_MS}]`)
    if (!isDominoTurnSeconds(config.turnSeconds)) add('match-config', 'config.turnSeconds: expected 5, 10, 15, 20 or 30')
    if (!isIntBetween(config.dealMs, 1, DOMINO_MAX_DEAL_MS)) add('match-config', `config.dealMs: expected an integer in [1, ${DOMINO_MAX_DEAL_MS}]`)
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

  // Статуси на участниците.
  let status: DominoPlayerStatuses | null = null
  if (!isRecord(statuses)) add('match-players', 'statuses: expected an object')
  else if (order !== null) {
    const keys = Object.keys(statuses)
    if (keys.length !== order.length || keys.some((key) => !order.includes(key))) add('match-players', 'statuses: the players must match playerOrder exactly')
    else if (order.some((id) => !isDominoPlayerStatus(statuses[id]))) add('match-players', 'statuses: expected "active", "leaving" or "eliminated"')
    else status = statuses as DominoPlayerStatuses
  }
  const counts = order !== null && status !== null ? countDominoStatuses(order, status) : null

  // Управление (Етап 3В): отделно от статуса; поколението расте с 1 при всяка смяна, затова нечетно ⇔ 'bot'.
  let controls: DominoPlayerControls | null = null
  if (!isRecord(control)) add('match-players', 'control: expected an object')
  else if (order !== null) {
    const keys = Object.keys(control)
    if (keys.length !== order.length || keys.some((key) => !order.includes(key))) add('match-players', 'control: the players must match playerOrder exactly')
    else if (order.some((id) => !isDominoPlayerControl(control[id]))) add('match-players', 'control: expected "human" or "bot"')
    else controls = control as DominoPlayerControls
  }
  if (!isRecord(controlEpoch)) add('match-players', 'controlEpoch: expected an object')
  else if (order !== null) {
    const keys = Object.keys(controlEpoch)
    if (keys.length !== order.length || keys.some((key) => !order.includes(key))) add('match-players', 'controlEpoch: the players must match playerOrder exactly')
    else if (order.some((id) => !isIntBetween(controlEpoch[id], 0, Number.MAX_SAFE_INTEGER))) add('match-players', 'controlEpoch: expected non-negative integers')
    else if (controls !== null && order.some((id) => dominoControlOfEpoch(controlEpoch[id] as number) !== controls![id])) {
      add('match-players', 'controlEpoch: every seat starts with a human and each change flips the control (odd generation ⇔ bot)')
    }
  }
  if (controls !== null && status !== null && order !== null && order.some((id) => status[id] !== 'active' && controls![id] !== 'bot')) {
    add('match-players', 'control: a player who has left is always played by the bot')
  }

  // Рунд.
  let currentRound: DominoRoundState | null = null
  const roundViolations = findDominoRoundViolations(round)
  if (roundViolations.length > 0) for (const violation of roundViolations) add('match-round', `round: ${violation.code}: ${violation.message}`)
  else currentRound = round as DominoRoundState
  if (currentRound !== null) {
    if (order !== null && !isDominoSubsequence(currentRound.playerOrder, order)) add('match-round', 'round: the players must be players of the match in the same relative order')
    if (order !== null && currentRound.roundNo === 1 && currentRound.playerOrder.length !== order.length) add('match-round', 'the first round is played by all the players')
    if (isPositiveSafeInt(roundNo) && currentRound.roundNo !== roundNo) add('match-round', 'roundNo: must equal the number of the current round')
    if (isPositiveSafeInt(turnSeq) && currentRound.turnSeq !== turnSeq) add('match-round', 'turnSeq: must equal the global turn counter of the current round')
    if (phase === 'round-active' && currentRound.status !== 'playing') add('match-phase', 'phase: "round-active" needs a round that is playing')
    if (phase === 'round-pause' && currentRound.status !== 'finished') add('match-phase', 'phase: "round-pause" needs a finished round')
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

  // Участниците с право да печелят спрямо рунда.
  if (order !== null && status !== null && counts !== null && validPhase) {
    if (counts.active < 1 || (phase !== 'finished' && counts.active < 2)) add('match-players', 'statuses: an unfinished match has at least two players with the right to win, a finished one at least one')
    if (phase !== 'round-active' && counts.leaving > 0) add('match-players', 'statuses: nobody is leaving outside an active round')
    if (currentRound !== null) {
      const inRound = currentRound.playerOrder
      if (phase === 'round-active') {
        if (!sameList(inRound, order.filter((id) => status[id] !== 'eliminated'))) add('match-players', 'statuses: an active round is played by exactly the players who are not eliminated')
      } else if (order.some((id) => status[id] === 'active' && !inRound.includes(id))) {
        add('match-players', 'statuses: a player with the right to win took no part in the round')
      }
    }
  }

  // Обобщение на последния приключил рунд.
  let summary: DominoRoundSummary | null = null
  if (lastRound === null) {
    const allowed = currentRound !== null
      ? currentRound.status === 'playing' && currentRound.roundNo === 1
      : !validPhase || (phase === 'round-active' && (!isPositiveSafeInt(roundNo) || roundNo === 1))
    if (!allowed) add('match-summary', 'lastRound: only the first round, while it is playing, has no previous summary')
  } else {
    const summaryViolations = findDominoRoundSummaryViolations(lastRound)
    if (summaryViolations.length > 0) for (const violation of summaryViolations) add('match-summary', `lastRound: ${violation.code}: ${violation.message}`)
    else summary = lastRound as DominoRoundSummary
  }
  if (summary !== null) {
    const summaryPlayers = summary.players.map((player) => player.playerId)
    const summaryInOrder = order !== null && isDominoSubsequence(summaryPlayers, order)
    if (order !== null && !summaryInOrder) add('match-summary', 'lastRound: the players must be players of the match in the same relative order')
    if (currentRound !== null) {
      if (currentRound.status === 'playing') {
        if (currentRound.roundNo === 1) add('match-summary', 'lastRound: the first round has no previous summary')
        else {
          if (summary.roundNo !== currentRound.roundNo - 1) add('match-summary', 'lastRound: must describe the previous round')
          if (!isDominoSubsequence(currentRound.playerOrder, summaryPlayers)) add('match-summary', 'lastRound: the round is played only by players of the previous round')
          if (phase === 'round-active' && order !== null && status !== null && summaryInOrder) {
            // Докато рундът тече, 'eliminated' са точно тези, които са били елиминирани още преди началото му ('leaving' е бил 'active').
            const expectedStarter = resolveDominoNextStarter(order, summary.nextStarter.playerId, (playerId) => status[playerId] !== 'eliminated')
            if (currentRound.starterId !== expectedStarter) add('match-round', 'the round must be started by the player the previous summary names, or by the next player with the right to play clockwise')
          }
        }
      } else {
        // Приключил рунд: обобщението е напълно определено от самия рунд.
        let derived: DominoRoundSummary | null = null
        try { derived = scoreDominoRound(currentRound) } catch { derived = null }
        if (derived === null || !samePlainData(summary, derived)) add('match-summary', 'lastRound: must be exactly the summary of the finished round')
      }
    }
  }

  // Какво реално е начислено за последния приключил рунд.
  let award: DominoRoundAward | null = null
  if (lastRoundAward === null) {
    if (lastRound !== null) add('match-summary', 'lastRoundAward: a summary needs the award that was applied')
  } else if (!isRecord(lastRoundAward) || !hasExactKeys(lastRoundAward, AWARD_KEYS)) {
    add('match-summary', 'lastRoundAward: expected exactly { playerId, points, reason }')
  } else if (lastRound === null) {
    add('match-summary', 'lastRoundAward: there is no finished round to award')
  } else if (summary !== null) {
    const { playerId: awardedTo, points: awardedPoints, reason } = lastRoundAward
    if (reason === 'tie') {
      if (summary.result.kind !== 'tie' || awardedTo !== null || awardedPoints !== 0) add('match-summary', 'lastRoundAward: a tie awards nothing')
    } else if (reason === 'winner') {
      if (summary.result.kind !== 'winner' || awardedTo !== summary.result.winnerId || awardedPoints !== summary.result.awardedPoints) add('match-summary', 'lastRoundAward: the winner gets exactly the points of the round')
      else award = { playerId: awardedTo, points: summary.result.awardedPoints, reason: 'winner' }
    } else if (reason === 'departed-winner') {
      if (summary.result.kind !== 'winner' || awardedTo !== null || awardedPoints !== 0) add('match-summary', 'lastRoundAward: the bot of a departed player awards nothing')
      else if (status !== null && getDominoPlayerStatus(status, summary.result.winnerId) !== 'eliminated') add('match-summary', 'lastRoundAward: only a player who has left can be a departed winner')
    } else add('match-summary', 'lastRoundAward: unknown reason')
  }

  // Игровото време (Етап 3Б): точно един активен срок, съгласуван с фазата, рунда и конфигурацията.
  const configRecord = isRecord(config) ? config : null
  inspectDominoMatchTiming(timing, updatedAt, {
    phase: validPhase ? phase : null,
    round: currentRound,
    turnSeconds: configRecord !== null && isDominoTurnSeconds(configRecord.turnSeconds) ? configRecord.turnSeconds : null,
    dealMs: configRecord !== null && isIntBetween(configRecord.dealMs, 1, DOMINO_MAX_DEAL_MS) ? configRecord.dealMs : null,
    roundPauseMs: configRecord !== null && isIntBetween(configRecord.roundPauseMs, 1, DOMINO_MAX_ROUND_PAUSE_MS) ? configRecord.roundPauseMs : null,
  }, (message) => add('match-timing', message))
  // Планиране на бота (Етап 3Г): ход на място под бот ⇔ срок на бота; срокът е реакцията (от семето) след началото на хода (временно заместен)
  // или след напускане в собствения ход (между началото на хода и последния приет преход); отложено връщане — само временно заместен на ход.
  if (phase === 'round-active' && isRecord(timing) && timing.kind === 'turn' && currentRound !== null && status !== null && controls !== null) {
    const onTurn = currentRound.currentPlayerId
    if (onTurn !== null && Object.prototype.hasOwnProperty.call(controls, onTurn)) {
      const underBot = controls[onTurn] === 'bot'
      const botActionAt = timing.botActionAt
      if (underBot !== (botActionAt !== null)) add('match-timing', 'timing.botActionAt: a turn of a seat under the bot has exactly one bot deadline, a human turn has none')
      else if (underBot && seed !== null && isDominoTime(botActionAt) && isDominoTime(timing.startedAt) && isDominoTime(updatedAt) && isPositiveSafeInt(timing.turnSeq)) {
        const base = botActionAt - deriveDominoBotDelayMs(seed, currentRound.roundNo, timing.turnSeq, onTurn)
        if (status[onTurn] === 'active' ? base !== timing.startedAt : base < timing.startedAt || base > updatedAt) {
          add('match-timing', 'timing.botActionAt: the bot acts one reaction (from the match seed) after the turn starts or after its player leaves during the turn')
        }
      }
      if (timing.resumeRequestedAt !== null && !(status[onTurn] === 'active' && underBot)) add('match-timing', 'timing.resumeRequestedAt: only a temporarily replaced player on turn waits for a deferred resume')
    }
  }

  // Резултат на мача и точките спрямо целта.
  let outcome: DominoMatchResult | null = null
  if (phase === 'finished') {
    if (!isRecord(result) || !hasExactKeys(result, RESULT_KEYS) || (result.reason !== 'target' && result.reason !== 'last-remaining') || typeof result.winnerId !== 'string' || (order !== null && !order.includes(result.winnerId))) {
      add('match-result', 'result: a finished match has exactly one winner among the players')
    } else if (typeof result.winnerControlledByBot !== 'boolean') {
      add('match-result', 'result.winnerControlledByBot: expected a boolean fixed at finalization')
    } else outcome = result as DominoMatchResult
  } else if (result !== null) add('match-result', 'result: must be null until the match is finished')

  if (outcome !== null && status !== null && counts !== null) {
    if (getDominoPlayerStatus(status, outcome.winnerId) !== 'active') add('match-result', 'result: the winner must be a player with the right to win')
    // Етап 3Е: управлението е замразено от финализирането, затова видът на победата трябва да съвпада с него.
    if (controls !== null && outcome.winnerControlledByBot !== (controls[outcome.winnerId] === 'bot')) {
      add('match-result', 'result.winnerControlledByBot: must match the control of the winner at finalization')
    }
    if (outcome.reason === 'last-remaining') {
      if (counts.active !== 1) add('match-result', 'result: the last remaining player is the only one with the right to win')
    } else {
      if (counts.active < 2) add('match-result', 'result: a match won by the target ends with at least two players with the right to win')
      if (currentRound !== null && currentRound.status !== 'finished') add('match-result', 'result: a match won by the target ends with a finished round')
    }
  }

  if (target !== null && points !== null && order !== null) {
    if (outcome !== null && outcome.reason === 'target') {
      if (points[outcome.winnerId]! < target) add('match-result', 'result: the winner must have reached the target')
      if (order.some((id) => id !== outcome.winnerId && points[id]! >= target)) add('match-result', 'result: only the winner may have reached the target')
      if (summary !== null) {
        if (summary.result.kind !== 'winner' || summary.result.winnerId !== outcome.winnerId) add('match-result', 'result: the match ends with the round won by the winner')
        else if (award !== null && points[outcome.winnerId]! - award.points >= target) add('match-result', 'result: the target was already reached before the last round')
      }
    } else if (order.some((id) => points[id]! >= target)) {
      add(phase === 'finished' ? 'match-result' : 'match-scores', 'scores: nobody can have reached the target unless the match was won by it')
    }
    if (award !== null && award.playerId !== null && points[award.playerId]! < award.points) add('match-scores', 'scores: the points of the last round are not included')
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

function validTurnSeconds(value: unknown): DominoTurnSeconds {
  if (!isDominoTurnSeconds(value)) throw new DominoEngineError('invalid-input', 'turnSeconds: expected 5, 10, 15, 20 or 30')
  return value
}

function validDealMs(value: unknown): number {
  if (!isIntBetween(value, 1, DOMINO_MAX_DEAL_MS)) throw new DominoEngineError('invalid-input', `dealMs: expected an integer in [1, ${DOMINO_MAX_DEAL_MS}]`)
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

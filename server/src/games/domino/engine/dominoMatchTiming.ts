// Домино — ИГРОВО ВРЕМЕ И СРОКОВЕ на мача (чиста логика; Етап 3Б).
//
// Двигателят НЯМА часовник и таймери: текущото време `now` се подава от сървърния слой като доверен аргумент (цяло число милисекунди,
// безопасна стойност). Клиентът никога не определя времето. Двигателят е детерминиран спрямо състоянието, командата и подаденото време.
//
// Времевото състояние е ЕДИН запис (`timing`) — без история на сроковете:
//   • 'deal'  — сървърният интервал за раздаване след началото на рунда: игрови действия не се приемат, не тече срок за ход;
//               край — `endsAt`, след който системната команда `deal-end` започва първия ход;
//   • 'turn'  — текущият ход: `startedAt` (довереното време на началото) и `deadlineAt`. Два вида срок (отделен срок за задължителното теглене):
//               – ПОСТАВЯНЕ: `deadlineAt` = `startedAt` + `turnSeconds` × 1000 (времето за ход на масата); определя се еднократно — смяната на
//                 стъпката, изборът на край и отказаните команди не го рестартират; нов ход — нов `turnSeq` — нов срок;
//               – ЗАДЪЛЖИТЕЛНО ТЕГЛЕНЕ (играчът няма допустим ход, а купчината не е празна): `deadlineAt` = `startedAt` + 30 s (`DOMINO_DRAW_SECONDS`),
//                 ОБЩО за цялата процедура по теглене от началото на хода: всяка изтеглена плочка не го рестартира, а срокът за поставяне не тече. Щом
//                 изтеглената плочка е допустима, започва пълното време за поставяне: `startedAt` = моментът на тегленето, `deadlineAt` = + `turnSeconds` × 1000
//                 (същият `turnSeq`). При изчерпана купчина важат досегашните правила (автоматичен пас — няма срок за теглене). Видът на срока е
//                 функция на състоянието на рунда (има ли допустим ход) — не се пази отделно, затова се възстановява сам след рестарт/reconnect.
//               От Етап 3Г записът на хода носи и:
//                 – `botActionAt` — абсолютният срок за действие на бота (системната команда `bot-act`), когато мястото на ход е под бот:
//                   определя се ВЕДНЪЖ — при началото на хода (`startedAt` + реакция 1–2 s) или когато човек напусне в своя ход (`now` + реакция);
//                   null, когато мястото е под човек. Човешкият `deadlineAt` се пази и при ход на бот (за връщане без нов срок);
//                 – `resumeRequestedAt` — отложено връщане: временно заместеният е поискал управлението СЛЕД човешкия срок на своя ход, а ботът
//                   още не е действал; ботът довършва хода (`bot-act` е вече дължимо), после управлението става човешко (ако мачът продължава).
//               (`expiredAt` от Етапи 3Б–3В е премахнат: човешки ход с изтекъл срок вече не остава под човек — виж dominoMatchCommands.ts.)
//   • 'pause' — паузата между рундовете: `endsAt` = `startedAt` + `roundPauseMs`;
//   • null    — приключил мач: няма активен срок.
// `updatedAt` е довереното време на последния приет преход. Часовникът не може да върви назад спрямо него: по-ранно `now` е грешка на
// сървъра ('invalid-input') и нищо не се променя — изтекъл срок никога не става отново валиден поради некоректно време.
//
// Този модул съдържа само константи, типове и чисти помощни функции; преходите са в dominoMatchCommands.ts, а проверката на
// съгласуваността — в dominoMatch.ts.

import { computeDominoTurnOptions, type DominoRoundState } from './dominoRound.js'
import { DominoEngineError } from './dominoTiles.js'

/** Допустимите времена за ход (секунди); избират се при създаване на масата и се фиксират при старта на мача. */
export const DOMINO_TURN_SECONDS_OPTIONS: readonly DominoTurnSeconds[] = [5, 10, 15, 20, 30]
export type DominoTurnSeconds = 5 | 10 | 15 | 20 | 30
export const DOMINO_DEFAULT_TURN_SECONDS: DominoTurnSeconds = 15
/** Времето за ЦЯЛАТА процедура по задължително теглене от купчината (секунди): фиксирано, независимо от времето за ход на масата. */
export const DOMINO_DRAW_SECONDS = 30
/** Дължината на срока на хода (ms): задължително теглене → `DOMINO_DRAW_SECONDS`, иначе времето за ход на масата. */
export function dominoTurnWindowMs(turnSeconds: number, mustDraw: boolean): number {
  return (mustDraw ? DOMINO_DRAW_SECONDS : turnSeconds) * 1000
}
/** Играчът на ход трябва да тегли (няма допустим ход, а купчината не е празна) — само за валидно състояние на рунда в игра. */
export function mustDominoRoundDraw(round: DominoRoundState): boolean {
  return round.status === 'playing' && round.currentPlayerId !== null && computeDominoTurnOptions(round).kind === 'draw'
}
/** Сървърният интервал за раздаване — НЕУТРАЛНАТА техническа стойност на двигателя (ползва се, когато стартът не е задал интервал: тестове на двигателя и runtime). Продуктовата стойност е `dominoDealMsForPlayers`. */
export const DOMINO_DEFAULT_DEAL_MS = 1000
/**
 * Продуктовият интервал за раздаване (задава се при старта на мача от оркестратора на масите): достатъчен за последователна анимация „плочка по плочка“ — клиентът я води по този интервал, а ходът (и
 * таймерът му) започва със системната команда `deal-end` в края му. 14 плочки при двама играчи → 1,6 s; 28 при четирима → 2,2 s. Фиксира се в `config.dealMs` при старта (по първоначалния брой участници)
 * и важи за всеки рунд — и след елиминиране на играч; мач, започнат с друга стойност (напр. 1000 ms преди промяната), пази записаната (клиентът мащабира анимацията към реалния интервал).
 */
export const DOMINO_DEAL_MS_2_PLAYERS = 1600
export const DOMINO_DEAL_MS_4_PLAYERS = 2200
export function dominoDealMsForPlayers(playerCount: number): number {
  return playerCount === 4 ? DOMINO_DEAL_MS_4_PLAYERS : DOMINO_DEAL_MS_2_PLAYERS
}
export const DOMINO_MAX_DEAL_MS = 30_000
/**
 * Продуктовата пауза между рундовете = последователността на екрана при край на рунд (src/app/games/domino/board/dominoRoundEndTimeline.ts):
 * последната плочка лети 480 ms + 160 ms за звука ѝ (640) → „Няма повече ходове“ / „Край на раздаването“ 2000 ms → таблото с резултатите 5000 ms (звукът за край на рунда звучи в мига на показването му) → следващото раздаване.
 * 640 + 2000 + 5000 = 7640 ms (неутралната стойност на двигателя е 5 s). Задава я продуктовият вход на runtime-а; правилата и точкуването не зависят от нея.
 * Двете страни се следят от `check:domino-round-end-sequence` (клиент) и `check:domino-deal-interval` (сървър).
 */
export const DOMINO_PRODUCT_ROUND_PAUSE_MS = 7640
/** Най-голямото допустимо `now` (≈ 35 000 години от епохата). Сроковете (`now` + до 60 000 ms) остават далеч под Number.MAX_SAFE_INTEGER. */
export const DOMINO_MAX_TIME_MS = 2 ** 50

export type DominoDealTiming = { kind: 'deal'; roundNo: number; startedAt: number; endsAt: number }
export type DominoTurnTiming = {
  kind: 'turn'
  roundNo: number
  turnSeq: number
  startedAt: number
  /** Човешкият срок на хода (startedAt + turnSeconds × 1000); пази се и при ход на бот. */
  deadlineAt: number
  /** Срокът за действие на бота (Етап 3Г); null ⇔ мястото на ход е под човек. */
  botActionAt: number | null
  /** Отложено връщане на временно заместения на ход (Етап 3Г); null — няма. */
  resumeRequestedAt: number | null
}
export type DominoPauseTiming = { kind: 'pause'; roundNo: number; startedAt: number; endsAt: number }
export type DominoMatchTiming = DominoDealTiming | DominoTurnTiming | DominoPauseTiming

const DEAL_KEYS = ['kind', 'roundNo', 'startedAt', 'endsAt']
const TURN_KEYS = ['kind', 'roundNo', 'turnSeq', 'startedAt', 'deadlineAt', 'botActionAt', 'resumeRequestedAt']
const PAUSE_KEYS = ['kind', 'roundNo', 'startedAt', 'endsAt']

export function isDominoTurnSeconds(value: unknown): value is DominoTurnSeconds {
  return value === 5 || value === 10 || value === 15 || value === 20 || value === 30
}

/** Валидно доверено време: цяло число милисекунди в [0, DOMINO_MAX_TIME_MS] (без -0, дроби, NaN). */
export function isDominoTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= DOMINO_MAX_TIME_MS && !Object.is(value, -0)
}

/** Чете доверено `now` от сървърния слой; невалидно → 'invalid-input' (грешка на сървъра, не отказ на команда). */
export function readDominoNow(value: unknown, label: string): number {
  if (!isDominoTime(value)) throw new DominoEngineError('invalid-input', `${label}: expected the trusted server time as an integer number of milliseconds in [0, ${DOMINO_MAX_TIME_MS}]`)
  return value
}

/** Часовникът не върви назад спрямо последния приет преход: иначе 'invalid-input' и нищо не се променя. */
export function assertDominoClockNotBackwards(updatedAt: number, now: number): void {
  if (now < updatedAt) throw new DominoEngineError('invalid-input', 'now: the clock went backwards before the last accepted transition')
}

export function createDominoDealTiming(roundNo: number, now: number, dealMs: number): DominoDealTiming {
  return { kind: 'deal', roundNo, startedAt: now, endsAt: now + dealMs }
}

/**
 * Нов ход от `now`; `botActionAt` — срокът на бота, ако мястото на ход е под бот (иначе null); `mustDraw` — ходът започва със задължително теглене
 * (тогава срокът е общият срок за теглене, не времето за поставяне).
 */
export function createDominoTurnTiming(roundNo: number, turnSeq: number, now: number, turnSeconds: number, botActionAt: number | null, mustDraw = false): DominoTurnTiming {
  return { kind: 'turn', roundNo, turnSeq, startedAt: now, deadlineAt: now + dominoTurnWindowMs(turnSeconds, mustDraw), botActionAt, resumeRequestedAt: null }
}

export function createDominoPauseTiming(roundNo: number, now: number, roundPauseMs: number): DominoPauseTiming {
  return { kind: 'pause', roundNo, startedAt: now, endsAt: now + roundPauseMs }
}

export function cloneDominoMatchTiming(timing: DominoMatchTiming | null): DominoMatchTiming | null {
  if (timing === null) return null
  if (timing.kind === 'turn') {
    return { kind: 'turn', roundNo: timing.roundNo, turnSeq: timing.turnSeq, startedAt: timing.startedAt, deadlineAt: timing.deadlineAt, botActionAt: timing.botActionAt, resumeRequestedAt: timing.resumeRequestedAt }
  }
  return { kind: timing.kind, roundNo: timing.roundNo, startedAt: timing.startedAt, endsAt: timing.endsAt } as DominoMatchTiming
}

/** Изтекъл ли е човешкият срок на текущия ход при `now` (границата е строга: `now < deadlineAt` е навреме). */
export function isDominoTurnExpired(timing: DominoMatchTiming | null, now: number): boolean {
  return timing !== null && timing.kind === 'turn' && now >= timing.deadlineAt
}

/** Контекстът, спрямо който се проверява времевото състояние (стойностите са вече проверени или null, ако са невалидни). */
export type DominoTimingContext = {
  phase: 'round-active' | 'round-pause' | 'finished' | null
  round: DominoRoundState | null
  turnSeconds: number | null
  dealMs: number | null
  roundPauseMs: number | null
}

/**
 * Нарушенията на времевото състояние спрямо фазата, рунда и конфигурацията. Приема всякакъв вход; не хвърля.
 * Сроковете са точно производни от началото и конфигурацията; началото и заявката за отложено връщане не са след последния приет преход.
 */
export function inspectDominoMatchTiming(timing: unknown, updatedAt: unknown, context: DominoTimingContext, add: (message: string) => void): void {
  const validUpdatedAt = isDominoTime(updatedAt)
  if (!validUpdatedAt) add(`updatedAt: expected a time in [0, ${DOMINO_MAX_TIME_MS}]`)
  const { phase, round } = context
  if (phase === null) return
  if (phase === 'finished') {
    if (timing !== null) add('timing: a finished match has no active deadline')
    return
  }
  if (!isRecord(timing)) return add('timing: expected the timing of the round or the pause')
  const expectedKinds = phase === 'round-pause' ? ['pause'] : ['deal', 'turn']
  if (!expectedKinds.includes(timing.kind as string)) return add(`timing: phase ${phase} expects ${expectedKinds.join(' or ')}`)
  const keys = timing.kind === 'turn' ? TURN_KEYS : timing.kind === 'deal' ? DEAL_KEYS : PAUSE_KEYS
  if (!hasExactKeys(timing, keys)) return add('timing: unexpected or missing fields')
  const startedAt = timing.startedAt
  if (!isDominoTime(startedAt)) return add('timing.startedAt: expected a time')
  if (validUpdatedAt && startedAt > updatedAt) add('timing.startedAt: after the last accepted transition')
  if (round !== null && timing.roundNo !== round.roundNo) add('timing.roundNo: must be the number of the current round')
  if (timing.kind === 'deal') {
    if (context.dealMs !== null && timing.endsAt !== startedAt + context.dealMs) add('timing.endsAt: must be startedAt + dealMs')
    if (round !== null && (round.chain.ends !== null || round.lastAccepted !== null || round.step !== 0)) add('timing: the deal interval is over once the first turn has acted')
  } else if (timing.kind === 'pause') {
    if (context.roundPauseMs !== null && timing.endsAt !== startedAt + context.roundPauseMs) add('timing.endsAt: must be startedAt + roundPauseMs')
  } else {
    if (round !== null && timing.turnSeq !== round.turnSeq) add('timing.turnSeq: must be the turn of the round')
    if (context.turnSeconds !== null && round !== null) {
      // Срокът на хода е функция на състоянието: при задължително теглене — общият срок за теглене (30 s), иначе — времето за ход на масата. При теглене
      // се приема и времето за ход на масата (състояние, записано преди отделния срок за теглене: същият формат, старият срок остава валиден).
      const place = context.turnSeconds * 1000
      const allowed = mustDominoRoundDraw(round) ? [dominoTurnWindowMs(context.turnSeconds, true), place] : [place]
      if (typeof timing.deadlineAt !== 'number' || !allowed.includes(timing.deadlineAt - startedAt)) add('timing.deadlineAt: must be startedAt + turnSeconds × 1000 (startedAt + 30 s while a draw is mandatory)')
    }
    // Съгласуваността на `botActionAt` с управлението, семето и началото на хода се проверява в dominoMatch.ts (там са известни).
    const botActionAt = timing.botActionAt
    if (botActionAt !== null && !isDominoTime(botActionAt)) add('timing.botActionAt: expected a time or null')
    const resumeRequestedAt = timing.resumeRequestedAt
    if (resumeRequestedAt !== null) {
      if (!isDominoTime(resumeRequestedAt) || typeof timing.deadlineAt !== 'number' || resumeRequestedAt < timing.deadlineAt) add('timing.resumeRequestedAt: a deferred resume is requested at or after the human deadline')
      else if (validUpdatedAt && resumeRequestedAt > updatedAt) add('timing.resumeRequestedAt: after the last accepted transition')
      if (botActionAt === null) add('timing.resumeRequestedAt: a deferred resume waits for the bot')
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value)
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
}

// Домино — протокол на мача (Етап 5Е): игрови команди, защитено състояние, връщане в игра и непоказани резултати. Само типове, константи и строг парсер; без състояние, без връзки, без запис.
//
// Принципи:
//   - Идентичността е САМО от удостоверената сървърна сесия: съобщението никога не носи „кой съм“. Командата се подава към runtime с `actorId` = профилът на връзката; `playerId` в командата, ако е подаден,
//     трябва да съвпада (иначе двигателят отказва с `actor-mismatch`), а липсващият се попълва от сървъра. Изместена/остаряла връзка (`status !== 'connected'`) се игнорира без отговор (W2).
//   - Командите са недоверен вход: точен набор от ключове за всеки вид (`place`, `draw`, `leave`, `resume`), цели числа в граници; съдържанието се валидира втори път от двигателя. Старите команди НИКОГА не се
//     повтарят автоматично (нито от сървъра, нито от клиента при възстановяване): неясен запис дава `pending`, окончателният изход идва с `domino_command_result`.
//   - Състоянието към клиента е ЗАЩИТЕНИЯТ изглед на получателя (`DominoMatchView` от runtime): собствена ръка, брой плочки на другите, публична верига — никога чужди ръце, купчина или скрити позиции.
//   - Връщане в играта: `domino_active_match` (задължителното известие за активен мач — визуалният попъп е Етап 7) се праща при удостоверяване на връзката и при заявка; клиентът отговаря със
//     `request_domino_match_state` (пълно състояние) и, ако мястото е под бот, с команда `resume`.
//   - Непоказаните резултати са по профил (независимо от устройство и браузър); потвърждението от играча (`acknowledge_domino_result`) е отделно от потвърждението на outbox към финансите.
//   - Етап 9А: известието за АНУЛИРАН мач е трайно по участник (записано с анулирането). `domino_cancellations` се праща при удостоверяване на връзката, при заявка (`request_domino_cancellations`) и на живо към свързаните
//     участници; `refunded`/`amount` са от финансовия ledger (реално върнатият вход), не предположение; потвърждава се изрично (`acknowledge_domino_cancellation`) и повече не се праща.

import type { DominoMatchView, DominoMatchEventView } from '../engine/index.js'

export const DOMINO_MATCH_REQUEST_ID_MAX_LENGTH = 64
export const DOMINO_MATCH_ID_MAX_LENGTH = 128
/** Най-много ключове на една команда (най-широката — `place` — има 7). */
export const DOMINO_COMMAND_MAX_KEYS = 8

export const DOMINO_MATCH_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'submit_domino_command',
  'request_domino_match_state',
  'request_domino_results',
  'acknowledge_domino_result',
  'send_domino_emoji_reaction',
  'send_domino_gift',
  'request_domino_cancellations',
  'acknowledge_domino_cancellation',
])

/** Каталогът на анимираните емотикони е общ за Белот, Свара и Човече: идентификатори „01“…„24“ (същата проверка като `send_emoji_reaction` / `send_ludo_emoji_reaction`). */
export const DOMINO_EMOJI_ID_PATTERN = /^(?:0[1-9]|1[0-9]|2[0-4])$/

export type DominoWireCommand =
  | { type: 'place'; playerId?: string; roundNo: number; turnSeq: number; step: number; tile: number; end?: string }
  | { type: 'draw'; playerId?: string; roundNo: number; turnSeq: number; step: number; slotId: string }
  | { type: 'leave'; playerId?: string }
  | { type: 'resume'; playerId?: string; controlEpoch: number }

export type DominoMatchClientMessage =
  /** Игрова команда. `matchId` е в съобщението (командата го наследява); идентичността е от сесията. */
  | { type: 'submit_domino_command'; requestId?: string; matchId: string; command: DominoWireCommand }
  /** Пълно защитено състояние. Без `matchId` — активният мач на профила (по профил, не по връзка). */
  | { type: 'request_domino_match_state'; requestId?: string; matchId?: string }
  /** Непоказаните крайни резултати на профила (независимо от устройство и продължителност на прекъсването). */
  | { type: 'request_domino_results'; requestId?: string }
  /** Изрично затваряне на резултата от играча (отделно от потвърждението на outbox). Идемпотентно. */
  | { type: 'acknowledge_domino_result'; requestId?: string; matchId: string }
  /** Етап 9А: непотвърдените известия за анулиран мач на профила (независимо от устройство и продължителност на прекъсването). */
  | { type: 'request_domino_cancellations'; requestId?: string }
  /** Етап 9А: изрично потвърждение на известието за анулиран мач от играча. Идемпотентно. */
  | { type: 'acknowledge_domino_cancellation'; requestId?: string; matchId: string }
  /** Емотикон към масата (Етап 7В): мимолетно социално събитие — не влиза в състоянието на мача, не се записва и не променя нищо в играта. Подателят е само от сесията. */
  | { type: 'send_domino_emoji_reaction'; matchId: string; emojiId: string }
  /**
   * Подарък към друг играч на масата (общата система за подаръци, контекст „domino“, roomId = matchId). Изпращат само активни участници на неприключил мач; зрителите — никога.
   * `requestId` е ЗАДЪЛЖИТЕЛЕН — ключът за идемпотентност на плащането (двойно натискане/повторно изпращане не таксува два пъти). Подателят е само от сесията.
   */
  | { type: 'send_domino_gift'; matchId: string; recipientProfileId: string; giftItemId: string; requestId: string }

/** Колко време подаръкът стои върху аватара на получателя (като в Белот, „Свара“ и „Човече“). */
export const DOMINO_GIFT_OVERLAY_DURATION_MS = 60_000

/** Активен подарък върху аватара на получателя (60 s) — само публични полета (като `SvaraActiveGift`). */
export type DominoActiveGift = {
  transactionId: string
  giftItemId: string
  giftName: string
  imageUrl: string
  senderProfileId: string
  senderDisplayName: string
  recipientProfileId: string
  sentAt: string
  expiresAt: string
}

/** Решението за говорене преди включване на микрофона (формата на общата гласова услуга; като `svara_table_updated` / `ludo_game_state`). */
export type DominoMatchVoiceSpeak = { canSpeak: boolean; blockedReason: 'vip_required' | 'muted' | null; mutedUntil: string | null }

/** Защо се праща състоянието: заявка, всеки приет преход, възстановяване на мача (сървър/повреда) или резултат от `resume`. */
export type DominoMatchStateCause = 'request' | 'update' | 'recovered'

export type DominoCommandResultStatus = 'accepted' | 'pending' | 'rejected'

/** Публичен вид на непоказан резултат: само данните на самия резултат и на получателя (без нищо скрито от мача). */
export type DominoWireResult = {
  matchId: string
  winnerProfileId: string
  reason: 'target' | 'last-remaining'
  winnerControlledByBot: boolean
  finishedAt: number
  finalScore: number | null
  resultDue: boolean
  /** Реално изплатената награда на получателя (от финансовия леджър, след комисионата на сайта); `null` — не е победител, безплатен мач или няма финансов ред. Само данните на самия получател. */
  prizeAmount: number | null
}

/**
 * Етап 9А: известие за анулиран мач. `refunded`/`amount` са от ФИНАНСОВИЯ леджър (записът за връщане на входа на профила в мача): безплатен мач → `refunded: false, amount: 0`; платен → реално върнатият вход.
 * Съдържа само данните на самия получател и мача — нищо скрито от играта.
 */
export type DominoWireCancellation = {
  matchId: string
  cancelledAt: number
  refunded: boolean
  amount: number
}

/**
 * Подаръците в мача (както `svara_gift_*`): `domino_gift_sent` — нов подарък към активните участници и зрителите (полет + аватар, само публични полета); `domino_gift_send_result` — личният отговор към изпращача
 * (със същия `requestId`; `isReplay` — повторен запис без ново таксуване); `domino_active_gifts` — активните подаръци при пресен изглед (reconnect/заявка за състояние/начало на наблюдение), без полет.
 */
export type DominoGiftServerMessage =
  | ({ type: 'domino_gift_sent'; matchId: string } & DominoActiveGift)
  | { type: 'domino_gift_send_result'; matchId: string; requestId: string; ok: boolean; message?: string; code?: string; transactionId?: string; chargedPrice?: number; senderBalanceAfter?: number; isReplay?: boolean }
  | { type: 'domino_active_gifts'; matchId: string; gifts: readonly DominoActiveGift[] }

export type DominoMatchServerMessage =
  /** Изходът на командата. `pending` — неясен запис: окончателният изход идва със следващо `domino_command_result` със същия `requestId`; командата не се повтаря автоматично. */
  | { type: 'domino_command_result'; matchId: string; requestId?: string; status: DominoCommandResultStatus; revision?: number; reason?: string; resolved?: true }
  /** Защитеният изглед на получателя. `events` — събитията на прехода `prevRevision → revision` (клиент с ревизия `prevRevision`); иначе (`resync`) — само изгледът. */
  | {
      type: 'domino_match_state'
      matchId: string
      requestId?: string
      cause: DominoMatchStateCause
      revision: number
      prevRevision: number
      resync: boolean
      view: DominoMatchView
      events: readonly DominoMatchEventView[]
      /** Етап 7В: гласовата маса на мача и решението за говорене — САМО към активен участник на мач с глас (напуснал/отпаднал/без глас — липсват; никога към друг). Същата маса като в чакалнята. */
      voiceTableId?: string
      voiceSpeak?: DominoMatchVoiceSpeak | null
      /** Реално изплатената награда на победителя (от финансовия леджър, след комисионата) — САМО към победителя и само във финалното състояние на платен мач; иначе липсва. */
      prizeAmount?: number
    }
  /** Емотикон на играч (Етап 7В): към активните участници на мача (вкл. подателя — като при Белот/Човече собствената анимация се показва след ехото на сървъра). `playerId` е от сесията на подателя. */
  | { type: 'domino_emoji_reaction'; matchId: string; playerId: string; emojiId: string }
  | DominoGiftServerMessage
  /** Задължителното известие: профилът има активен мач. `botControlled` — мястото е под бот и е нужна команда `resume` („Върни се“). Визуалният попъп е Етап 7. */
  | { type: 'domino_active_match'; matchId: string; botControlled: boolean; phase: string }
  /** Профилът няма активен мач (отговор на `request_domino_match_state`). */
  | { type: 'domino_match_none'; requestId?: string }
  | { type: 'domino_results'; requestId?: string; results: readonly DominoWireResult[] }
  | { type: 'domino_result_acknowledged'; requestId?: string; matchId: string; status: 'marked' | 'already-seen' | 'not-due' | 'not-found' }
  /** Етап 9А: непотвърдените известия за анулиран мач (при удостоверяване, при заявка и на живо при анулиране в работещ процес). */
  | { type: 'domino_cancellations'; requestId?: string; cancellations: readonly DominoWireCancellation[] }
  | { type: 'domino_cancellation_acknowledged'; requestId?: string; matchId: string; status: 'marked' | 'already-seen' | 'not-due' | 'not-found' }
  | { type: 'domino_match_error'; code: DominoMatchErrorCode; message: string; requestId?: string; matchId?: string }

export type DominoMatchErrorCode =
  | 'unauthenticated'
  | 'domino_not_available'
  | 'server_unavailable'
  | 'invalid_input'
  | 'match_not_found'
  | 'not_a_participant'
  | 'busy'

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= DOMINO_MATCH_ID_MAX_LENGTH && value.trim() === value
}
const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000

function readRequestId(input: Record<string, unknown>): { ok: true; requestId?: string } | { ok: false } {
  const value = input.requestId
  if (value === undefined) return { ok: true }
  if (typeof value !== 'string' || value.length === 0 || value.length > DOMINO_MATCH_REQUEST_ID_MAX_LENGTH || value.trim() !== value) return { ok: false }
  return { ok: true, requestId: value }
}
function hasOnlyKeys(input: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(input).every((key) => allowed.includes(key))
}

/** Командата на играча: обикновен обект с точните ключове на вида си; `matchId` в самата команда не се приема (идва от съобщението). null — невалидна. */
export function parseDominoWireCommand(input: unknown): DominoWireCommand | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const proto: unknown = Object.getPrototypeOf(input)
  if (proto !== Object.prototype && proto !== null) return null
  const record = input as Record<string, unknown>
  if (Object.keys(record).length > DOMINO_COMMAND_MAX_KEYS) return null
  const playerId = record.playerId
  if (playerId !== undefined && !validId(playerId)) return null
  const withPlayer = playerId === undefined ? {} : { playerId }
  switch (record.type) {
    case 'place': {
      if (!hasOnlyKeys(record, ['type', 'playerId', 'roundNo', 'turnSeq', 'step', 'tile', 'end'])) return null
      if (!isInt(record.roundNo) || !isInt(record.turnSeq) || !isInt(record.step) || !isInt(record.tile)) return null
      if (record.end !== undefined && (typeof record.end !== 'string' || record.end.length === 0 || record.end.length > 16)) return null
      return { type: 'place', ...withPlayer, roundNo: record.roundNo, turnSeq: record.turnSeq, step: record.step, tile: record.tile, ...(record.end === undefined ? {} : { end: record.end }) }
    }
    case 'draw': {
      if (!hasOnlyKeys(record, ['type', 'playerId', 'roundNo', 'turnSeq', 'step', 'slotId'])) return null
      if (!isInt(record.roundNo) || !isInt(record.turnSeq) || !isInt(record.step)) return null
      if (typeof record.slotId !== 'string' || record.slotId.length === 0 || record.slotId.length > 64) return null
      return { type: 'draw', ...withPlayer, roundNo: record.roundNo, turnSeq: record.turnSeq, step: record.step, slotId: record.slotId }
    }
    case 'leave':
      return hasOnlyKeys(record, ['type', 'playerId']) ? { type: 'leave', ...withPlayer } : null
    case 'resume':
      return hasOnlyKeys(record, ['type', 'playerId', 'controlEpoch']) && isInt(record.controlEpoch) ? { type: 'resume', ...withPlayer, controlEpoch: record.controlEpoch } : null
    default:
      return null
  }
}

/**
 * Разбира входящо съобщение на мача. null — не е съобщение на мача или е със грешна форма (извикващият отговаря с типизиран отказ, ако типът е познат). Не хвърля и не променя входа.
 * Съобщението НЕ носи идентичност: профилът е само от сесията на връзката.
 */
export function parseDominoMatchMessage(input: Record<string, unknown>): DominoMatchClientMessage | null {
  if (typeof input.type !== 'string' || !DOMINO_MATCH_MESSAGE_TYPES.has(input.type)) return null
  const request = readRequestId(input)
  if (!request.ok) return null
  const withId = request.requestId === undefined ? {} : { requestId: request.requestId }
  switch (input.type) {
    case 'submit_domino_command': {
      if (!hasOnlyKeys(input, ['type', 'requestId', 'matchId', 'command']) || !validId(input.matchId)) return null
      const command = parseDominoWireCommand(input.command)
      return command === null ? null : { type: 'submit_domino_command', ...withId, matchId: input.matchId, command }
    }
    case 'request_domino_match_state':
      if (!hasOnlyKeys(input, ['type', 'requestId', 'matchId'])) return null
      if (input.matchId !== undefined && !validId(input.matchId)) return null
      return { type: 'request_domino_match_state', ...withId, ...(input.matchId === undefined ? {} : { matchId: input.matchId }) }
    case 'request_domino_results':
      return hasOnlyKeys(input, ['type', 'requestId']) ? { type: 'request_domino_results', ...withId } : null
    case 'acknowledge_domino_result':
      return hasOnlyKeys(input, ['type', 'requestId', 'matchId']) && validId(input.matchId) ? { type: 'acknowledge_domino_result', ...withId, matchId: input.matchId } : null
    case 'request_domino_cancellations':
      return hasOnlyKeys(input, ['type', 'requestId']) ? { type: 'request_domino_cancellations', ...withId } : null
    case 'acknowledge_domino_cancellation':
      return hasOnlyKeys(input, ['type', 'requestId', 'matchId']) && validId(input.matchId) ? { type: 'acknowledge_domino_cancellation', ...withId, matchId: input.matchId } : null
    case 'send_domino_emoji_reaction':
      // Без requestId: мимолетно събитие без отговор; точен набор от ключове, идентификатор на мач и идентификатор на емотикон от общия каталог.
      return hasOnlyKeys(input, ['type', 'matchId', 'emojiId']) && validId(input.matchId) && typeof input.emojiId === 'string' && DOMINO_EMOJI_ID_PATTERN.test(input.emojiId)
        ? { type: 'send_domino_emoji_reaction', matchId: input.matchId, emojiId: input.emojiId }
        : null
    case 'send_domino_gift':
      // requestId е задължителен (идемпотентност на плащането); точен набор от ключове; идентификаторите са по общото правило (без водещи/крайни интервали, ограничена дължина).
      if (!hasOnlyKeys(input, ['type', 'requestId', 'matchId', 'recipientProfileId', 'giftItemId']) || request.requestId === undefined) return null
      return validId(input.matchId) && validId(input.recipientProfileId) && validId(input.giftItemId)
        ? { type: 'send_domino_gift', matchId: input.matchId, recipientProfileId: input.recipientProfileId, giftItemId: input.giftItemId, requestId: request.requestId }
        : null
    default:
      return null
  }
}

/** Типизиран `requestId` от суров вход (за отказ на познат тип с грешна форма); невалиден → без. */
export function readDominoMatchRequestId(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const request = readRequestId(input as Record<string, unknown>)
  return request.ok ? request.requestId : undefined
}

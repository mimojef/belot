// Домино — протокол на НАБЛЮДЕНИЕТО на активен мач („Гледай“). Само типове, константи и строг парсер; без състояние, без връзки, без запис.
//
// Принципи (по образеца на Свара и Човече; отделен от протокола на мача, за да не се смесват зрителите с участниците):
//   - Идентичността е САМО от удостоверената сървърна сесия; съобщението носи само мача, който се гледа.
//   - Зрителят получава САМО публичния изглед на мача (`audience: 'public'`): брой плочки на всеки играч, публичната верига, броя в купчината — никога ръце, стойности в купчината или идентификатори на скрити позиции.
//     Събитията „теглене“ са без плочка и без позиция (само поредния номер за анимацията). Нищо гласово, финансово или вътрешно (без глас, награда, snapshot, семе, срокове на ботове).
//   - Зрителят не подава команди, емотикони и нищо финансово: единствените му съобщения са `watch_domino_match` и `unwatch_domino_match`.
//   - Краят на наблюдението винаги е изричен: `domino_spectator_ended` с причина (мачът приключи, вече не е наличен, правото отпадна, VIP изтече или зрителят си тръгна).

import type { DominoMatchEventView, DominoMatchView } from '../engine/index.js'

export const DOMINO_SPECTATOR_MATCH_ID_MAX_LENGTH = 128
export const DOMINO_SPECTATOR_REQUEST_ID_MAX_LENGTH = 64

export const DOMINO_SPECTATOR_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'watch_domino_match',
  'unwatch_domino_match',
])

export type DominoSpectatorClientMessage =
  | { type: 'watch_domino_match'; requestId?: string; matchId: string }
  | { type: 'unwatch_domino_match'; requestId?: string; matchId: string }

/** Защо наблюдението е приключило (по образеца на Свара/Човече). */
export type DominoSpectatorEndReason = 'finished' | 'unavailable' | 'forbidden' | 'vip_required' | 'left'

/** Кой гледа мача — само към участниците (индикаторът „Гледат“); никога към зрителите. */
export type DominoSpectatorViewer = { profileId: string; displayName: string }

export type DominoSpectatorErrorCode =
  | 'unauthenticated'
  | 'domino_not_available'
  | 'server_unavailable'
  | 'invalid_input'
  | 'match_not_found'
  | 'table_locked'
  | 'vip_required'
  | 'wrong_phase'
  | 'not_allowed'

export type DominoSpectatorServerMessage =
  /** Публичният изглед на мача за зрител. `events` — събитията на прехода `prevRevision → revision`; при `resync` — само изгледът. */
  | {
      type: 'domino_spectator_update'
      matchId: string
      revision: number
      prevRevision: number
      resync: boolean
      view: DominoMatchView
      events: readonly DominoMatchEventView[]
    }
  | { type: 'domino_spectator_ended'; matchId: string; reason: DominoSpectatorEndReason }
  /** Към участниците на мача: кои профили го гледат в момента (празно — никой). */
  | { type: 'domino_spectators'; matchId: string; spectators: readonly DominoSpectatorViewer[] }
  | { type: 'domino_spectator_error'; code: DominoSpectatorErrorCode; message: string; requestId?: string; matchId?: string }

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= DOMINO_SPECTATOR_MATCH_ID_MAX_LENGTH && value.trim() === value
}

function readRequestId(input: Record<string, unknown>): { ok: true; requestId?: string } | { ok: false } {
  const value = input.requestId
  if (value === undefined) return { ok: true }
  if (typeof value !== 'string' || value.length === 0 || value.length > DOMINO_SPECTATOR_REQUEST_ID_MAX_LENGTH || value.trim() !== value) return { ok: false }
  return { ok: true, requestId: value }
}

/** Разбира съобщение за наблюдение: точен набор от ключове. null — не е такова или е със грешна форма. Не хвърля и не променя входа. */
export function parseDominoSpectatorMessage(input: Record<string, unknown>): DominoSpectatorClientMessage | null {
  if (typeof input.type !== 'string' || !DOMINO_SPECTATOR_MESSAGE_TYPES.has(input.type)) return null
  if (!Object.keys(input).every((key) => key === 'type' || key === 'requestId' || key === 'matchId')) return null
  const request = readRequestId(input)
  if (!request.ok || !validId(input.matchId)) return null
  const withId = request.requestId === undefined ? {} : { requestId: request.requestId }
  return input.type === 'watch_domino_match'
    ? { type: 'watch_domino_match', ...withId, matchId: input.matchId }
    : { type: 'unwatch_domino_match', ...withId, matchId: input.matchId }
}

/** Типизиран `requestId` от суров вход (за отказ на познат тип с грешна форма); невалиден → без. */
export function readDominoSpectatorRequestId(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const request = readRequestId(input as Record<string, unknown>)
  return request.ok ? request.requestId : undefined
}

// Домино — протокол на лобито и чакалните (Етап 5В). Само типове, константи и строг парсер; без състояние, без връзки, без запис.
//
// Модел: като Свара (собствено семейство съобщения, закачено в общия парсер с един ред) и Човече (съобщения за чакалня). Общите услуги се преизползват БЕЗ нови типове:
//   текстов чат на масата → общите `subscribe_table_chat` / `send_table_chat_message` / `table_chat_*` (gameId 'domino'),
//   покани за заключени маси → общите `invite_to_table` / `cancel_table_invite` / `respond_table_invite` / `request_table_invite_state` / `table_invite_*` (gameId 'domino'),
//   известие „[Никнейм] създаде маса за [Игра]“ → общото `private_room_created_notice` (gameId 'domino'),
//   участие в друга игра → общите `session_in_game` и `cross_game_commitment_blocked`.
//
// Недоверен вход: всяко съобщение има точен набор от ключове (непознат ключ → отказ), идентификаторите са низове до 128 знака, `requestId` е по избор (до 64 знака). Заявката за
// създаване на маса се разглежда ДВА пъти: тук само по форма (≤ 16 полета), а съдържанието — от общия парсер на Етап 5А (никога тихо коригиране; точен код и поле).
// Команда към конкретна маса носи `roomId`: закъсняла/остаряла команда към друга маса не засяга сегашната (оценява се спрямо авторитетното участие на връзката).

import type { DominoRoomListView } from '../tables/dominoWaitingRoomViews.js'

export const DOMINO_REQUEST_ID_MAX_LENGTH = 64
export const DOMINO_LOBBY_ID_MAX_LENGTH = 128
/** Най-много полета на заявката за създаване (без `type` и `requestId`); 5А допуска 7 известни, останалите се отказват като непознати. */
export const DOMINO_CREATE_ROOM_MAX_FIELDS = 16
/** Приключилите мачове се виждат 2 часа — като „Не се сърди човече“ (`LUDO_FINISHED_VISIBILITY_HOURS`) и „Свара“ (`SVARA_FINISHED_VISIBILITY_HOURS`). */
export const DOMINO_FINISHED_VISIBILITY_HOURS = 2
/** Таван на редовете във всеки от двата списъка (защита на отговора при голям брой мачове); най-новите първи. */
export const DOMINO_LOBBY_GAMES_LIMIT = 100

export const DOMINO_LOBBY_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'request_domino_rooms_list',
  'request_domino_games_list',
  'create_domino_room',
  'join_domino_room',
  'leave_domino_room',
  'start_domino_room',
  'remove_domino_room_player',
])

export type DominoLobbyClientMessage =
  /** Списък на масите (отговор веднага + при всяка промяна, докато връзката е жива и има достъп). Връща мястото на профила към тази връзка (reconnect) — като при „Човече“. */
  | { type: 'request_domino_rooms_list'; requestId?: string }
  /** Раздели „Играещи“ и „Приключили“ (като `request_ludo_games_list`): отговор веднага + при всяка промяна (старт, край, анулиране), докато връзката е жива и има достъп. Само за четене. */
  | { type: 'request_domino_games_list'; requestId?: string }
  /** `fields` са всички полета освен `type` и `requestId`; съдържанието се валидира от `parseDominoTableRequest` (capacity, entryFee, startMode, turnSeconds, waitMinutes, locked, voiceEnabled). */
  | { type: 'create_domino_room'; requestId?: string; fields: Readonly<Record<string, unknown>> }
  | { type: 'join_domino_room'; requestId?: string; roomId: string }
  /** Изрично напускане на масата (не затваряне на връзка, не излизане от изгледа). Създателят закрива масата. */
  | { type: 'leave_domino_room'; requestId?: string; roomId: string }
  | { type: 'start_domino_room'; requestId?: string; roomId: string }
  | { type: 'remove_domino_room_player'; requestId?: string; roomId: string; targetProfileId: string }

/** Защо масата вече не е на играча: `left` — сам напусна; `removed` — премахнат от създателя; `released` — освободен от системата без наказание (друга игра/несъответствие); `closed` — създателят напусна; `expired` — изтече срокът; `started` — мачът започна. */
export type DominoRoomLeftReason = 'left' | 'removed' | 'released' | 'closed' | 'expired' | 'started' | 'disabled'

export type DominoRoomsListMessage = { type: 'domino_rooms_list'; requestId?: string; rooms: readonly DominoRoomListView[]; ownRoomId: string | null }

/** Играч в карта на играещ/приключил мач. Името и снимката са публичният профил; изтрит/непознат профил → `null` (клиентът показва „Профилът не е достъпен“). */
export type DominoGameOccupantView = { profileId: string; displayName: string | null; avatarUrl: string | null }
/**
 * Мач за разделите „Играещи“ / „Приключили“ — само публични данни (без ръце, купчина, резултат по рундове и идентификатор на гласова маса). Играчите са по места.
 * `winnerProfileId` и `finishedAt` са само за приключил мач; `voice` е само за играещ мач с глас (знакът до входа, като при „Човече“).
 */
export type DominoGameListView = {
  matchId: string
  status: 'playing' | 'finished'
  capacity: 2 | 4
  entryFee: number
  players: readonly DominoGameOccupantView[]
  winnerProfileId: string | null
  startedAt: number
  finishedAt: number | null
  voice?: true
}
/** Играещите (най-новите първи) и приключилите през последните `DOMINO_FINISHED_VISIBILITY_HOURS` часа (най-новите първи). Еднакъв за всички получатели с достъп. */
export type DominoGamesListMessage = {
  type: 'domino_games_list'
  requestId?: string
  /** Сървърното „сега“, спрямо което е изчислен прозорецът: клиентът смята от него кога приключилите мачове излизат от списъка (независимо от своя часовник). Липсва, когато лобито няма източник на мачове. */
  serverNow?: number
  playing: readonly DominoGameListView[]
  finished: readonly DominoGameListView[]
}
/** Решението за говорене преди включване на микрофона (формата на общата гласова услуга: същата подкана като в останалите игри). */
export type DominoRoomVoiceSpeak = { canSpeak: boolean; blockedReason: 'vip_required' | 'muted' | null; mutedUntil: string | null }

/**
 * Състоянието на масата за седнал участник (същият изглед като в списъка, но с неговите права: `viewer`). Праща се при всяка промяна на масата.
 * `voiceTableId` и `voiceSpeak` (Етап 5Г) са само за седнал участник в маса с глас — НИКОГА в публичния списък; клиентът ги ползва с общите съобщения на гласовия чат (presence, токен).
 */
export type DominoRoomUpdatedMessage = { type: 'domino_room_updated'; room: DominoRoomListView; voiceTableId?: string; voiceSpeak?: DominoRoomVoiceSpeak | null }
/** `matchId` — само при reason 'started' (Етап 5Д): мачът, в който участниците преминават (след доказан трайен запис); клиентът (Етап 7) ще го ползва за навигация. */
export type DominoRoomLeftMessage = { type: 'domino_room_left'; roomId: string; reason: DominoRoomLeftReason; matchId?: string }
/** `voiceCode` (Етап 5Г) е само при отказ на гласовата резервация (`domino_room_voice_unavailable`): кодът на общата услуга, напр. `voice_chat_vip_required`, `voice_chat_capacity_reached`. */
export type DominoErrorMessage = { type: 'domino_error'; code: string; message: string; requestId?: string; field?: string | null; voiceCode?: string }

export type DominoLobbyServerMessage = DominoRoomsListMessage | DominoGamesListMessage | DominoRoomUpdatedMessage | DominoRoomLeftMessage | DominoErrorMessage

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= DOMINO_LOBBY_ID_MAX_LENGTH && value.trim() === value
}

/** Липсващ `requestId` → без; невалиден (не низ, празен, дълъг) → грешка (null). */
function readRequestId(input: Record<string, unknown>): { ok: true; requestId?: string } | { ok: false } {
  const value = input.requestId
  if (value === undefined) return { ok: true }
  if (typeof value !== 'string' || value.length === 0 || value.length > DOMINO_REQUEST_ID_MAX_LENGTH || value.trim() !== value) return { ok: false }
  return { ok: true, requestId: value }
}

/** Само собствени изброими ключове от очаквания набор; всеки друг (вкл. `__proto__`, `constructor`) → отказ. */
function hasOnlyKeys(input: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(input).every((key) => allowed.includes(key))
}

/**
 * Разбира входящо съобщение на лобито. null — не е съобщение на лобито или е със грешна форма (извикващият отговаря с типизиран отказ, ако типът е познат).
 * Не хвърля и не променя входа.
 */
export function parseDominoLobbyMessage(input: Record<string, unknown>): DominoLobbyClientMessage | null {
  if (typeof input.type !== 'string' || !DOMINO_LOBBY_MESSAGE_TYPES.has(input.type)) return null
  const request = readRequestId(input)
  if (!request.ok) return null
  const withId = request.requestId === undefined ? {} : { requestId: request.requestId }

  switch (input.type) {
    case 'request_domino_rooms_list':
    case 'request_domino_games_list':
      return hasOnlyKeys(input, ['type', 'requestId']) ? { type: input.type, ...withId } : null
    case 'create_domino_room': {
      const keys = Object.keys(input).filter((key) => key !== 'type' && key !== 'requestId')
      if (keys.length > DOMINO_CREATE_ROOM_MAX_FIELDS) return null
      const fields: Record<string, unknown> = Object.create(null) as Record<string, unknown>
      for (const key of keys) fields[key] = input[key]
      return { type: input.type, ...withId, fields: Object.freeze(fields) }
    }
    case 'join_domino_room':
    case 'leave_domino_room':
    case 'start_domino_room':
      return hasOnlyKeys(input, ['type', 'requestId', 'roomId']) && validId(input.roomId) ? { type: input.type, ...withId, roomId: input.roomId } : null
    case 'remove_domino_room_player':
      return hasOnlyKeys(input, ['type', 'requestId', 'roomId', 'targetProfileId']) && validId(input.roomId) && validId(input.targetProfileId)
        ? { type: input.type, ...withId, roomId: input.roomId, targetProfileId: input.targetProfileId }
        : null
    default:
      return null
  }
}

/** Типизиран `requestId` от суров вход (за отказ на познат тип с грешна форма); невалиден → без. */
export function readDominoRequestId(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const request = readRequestId(input as Record<string, unknown>)
  return request.ok ? request.requestId : undefined
}

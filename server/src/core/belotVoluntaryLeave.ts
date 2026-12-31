// Чисти помощници за доброволно напускане на Белот маса.
//
// Етап 1 на docs/tournament-priority.md: логиката на `leave_active_room`
// (index.ts) е извлечена тук БЕЗ промяна на поведението — съобщенията, редът на
// проверките и формата на кандидат-стаята са същите. Новото е само поддръжката
// на участник без активна връзка (connectionId === null) и търсачът на цели
// „всички обикновени Белот игри на профила“.
//
// Модулът няма достъп до състояние, пари или мрежа: финансовите операции
// (санкцията за напускане) остават САМО в `tableExitPenaltyStore` и се викат
// от index.ts по един и същ път за ръчно и автоматично напускане.

import { markHumanParticipantDisconnected } from './markHumanParticipantDisconnected.js'
import { updateHumanParticipantInRoom } from './updateHumanParticipantInRoom.js'
import type {
  ConnectionId,
  HumanRoomParticipant,
  Seat,
  ServerRoom,
} from './serverTypes.js'

export type BelotLeavePenaltyDecision =
  | { readonly ok: true; readonly penalty: { readonly profileId: string; readonly stakeAmount: number } | null }
  | { readonly ok: false; readonly message: string }

/**
 * Решава дали напускането носи санкция и дали е позволено. Същите три отказа,
 * в същия ред, със същите съобщения като преди извличането:
 * 1) няма profileId, 2) липсва съгласие, 3) невалиден залог.
 * Когато `shouldApplyPenalty` е false (пробна/турнирна/безплатна маса, фаза
 * преди раздаването, край на мача) — няма санкция и няма изискване за съгласие.
 */
export function decideBelotLeavePenalty(input: {
  readonly shouldApplyPenalty: boolean
  readonly participantProfileId: string | null
  readonly acceptPenalty: boolean
  readonly stakeAmount: number | null
}): BelotLeavePenaltyDecision {
  if (!input.shouldApplyPenalty) return { ok: true, penalty: null }

  if (input.participantProfileId === null) {
    return { ok: false, message: 'Само регистриран профил може да напусне активна маса.' }
  }

  if (input.acceptPenalty !== true) {
    return { ok: false, message: 'Потвърди санкцията за напускане на активната маса.' }
  }

  const stakeAmount = input.stakeAmount
  if (!Number.isInteger(stakeAmount) || stakeAmount === null || stakeAmount <= 0) {
    return { ok: false, message: 'Невалиден залог за санкция при напускане.' }
  }

  return { ok: true, penalty: { profileId: input.participantProfileId, stakeAmount } }
}

export function getBelotParticipantProfileId(participant: HumanRoomParticipant): string | null {
  return participant.identity.profileId ?? participant.publicProfile?.profileId ?? null
}

/**
 * Построява кандидат-стаята за доброволно напускане (още нищо не е записано).
 *
 * - `requestConnectionId` е връзката, по която идва искането. При ръчно „Изход“
 *   тя е връзката на участника — несъответствие хвърля както преди.
 *   При напускане по профил (`null`) се ползва връзката, която участникът
 *   реално държи; ако няма такава (прекъсната/офлайн), участникът вече е
 *   откачен и просто се маркира като напуснал — `markHumanParticipantDisconnected`
 *   не може да се вика за `connectionId === null` (хвърля).
 * - `atMatchEnded`: в приключил мач се добавя глас за напускане (leaveVotes).
 *
 * Връща и връзката, която е държала мястото (`seatConnectionId`), за да може
 * извикващият да я откачи след потвърдения запис.
 */
export function buildBelotLeaveCandidate(input: {
  readonly room: ServerRoom
  readonly seat: Seat
  readonly participant: HumanRoomParticipant
  readonly requestConnectionId: ConnectionId | null
  readonly atMatchEnded: boolean
}): { readonly room: ServerRoom; readonly seatConnectionId: ConnectionId | null } {
  const { room, seat, participant, requestConnectionId, atMatchEnded } = input

  const currentLeaveVotes = room.leaveVotes ?? []
  const roomWithLeaveVote =
    atMatchEnded && !currentLeaveVotes.includes(seat)
      ? {
          ...room,
          leaveVotes: [...currentLeaveVotes, seat],
          updatedAt: Date.now(),
        }
      : room

  const seatConnectionId = participant.connectionId
  const connectionToRelease = requestConnectionId ?? seatConnectionId
  const disconnected =
    connectionToRelease !== null
      ? markHumanParticipantDisconnected(participant, connectionToRelease)
      : { ...participant, connectionId: null, isConnected: false, lastSeenAt: Date.now() }

  const disconnectedParticipant: HumanRoomParticipant = {
    ...disconnected,
    reconnectToken: null,
    permanentlyLeftAt: Date.now(),
  }

  return {
    room: updateHumanParticipantInRoom(roomWithLeaveVote, seat, disconnectedParticipant),
    seatConnectionId,
  }
}

export type BelotLeaveTarget = {
  readonly room: ServerRoom
  readonly seat: Seat
  readonly participant: HumanRoomParticipant
}

/**
 * Всички Белот места на профила, които доброволното напускане трябва да
 * освободи за „приоритет на турнира“:
 *  - обикновена стая в игра (`status === 'playing'`), включително с прекъсната
 *    връзка или временен бот контрол (докато играчът има право да се върне);
 *  - приключила, но „преиграваема“ стая, към която профилът още е прикрепен
 *    с жива връзка (мачът вече е свършил, мястото още държи профила).
 * Никога: турнирна стая (друг турнирен мач не се прекъсва), стая със
 * `permanentlyLeftAt` (вече напуснал — идемпотентност), пробна маса.
 */
export function findBelotLeaveTargets(input: {
  readonly rooms: Readonly<Record<string, ServerRoom>>
  readonly connections: Readonly<Record<string, {
    readonly profileId?: string | null
    readonly status?: string
    readonly currentRoomId?: string | null
    readonly currentSeat?: Seat | null
  }>>
  readonly profileId: string
  readonly seatOrder: readonly Seat[]
  readonly isTournamentRoom: (room: ServerRoom) => boolean
  readonly isReplayableEndedRoom: (room: ServerRoom) => boolean
}): BelotLeaveTarget[] {
  const targets: BelotLeaveTarget[] = []
  const seen = new Set<string>()

  const consider = (room: ServerRoom, seat: Seat): void => {
    if (seen.has(room.id) || input.isTournamentRoom(room)) return
    const participant = room.seats[seat].participant
    if (participant?.kind !== 'human' || participant.permanentlyLeftAt != null) return
    if (getBelotParticipantProfileId(participant) !== input.profileId) return
    seen.add(room.id)
    targets.push({ room, seat, participant })
  }

  for (const room of Object.values(input.rooms)) {
    if (room.status !== 'playing') continue
    for (const seat of input.seatOrder) consider(room, seat)
  }

  for (const connection of Object.values(input.connections)) {
    if (
      connection.profileId !== input.profileId ||
      connection.status !== 'connected' ||
      connection.currentRoomId == null ||
      connection.currentSeat == null
    ) continue
    const room = input.rooms[connection.currentRoomId] ?? null
    if (room === null || !input.isReplayableEndedRoom(room)) continue
    consider(room, connection.currentSeat)
  }

  return targets
}

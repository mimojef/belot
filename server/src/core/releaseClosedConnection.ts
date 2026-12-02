import { findHumanParticipantByConnectionId } from './findHumanParticipantByConnectionId.js'
import { findParticipantSeat } from './findParticipantSeat.js'
import { findRoomByConnectionId } from './findRoomByConnectionId.js'
import { getConnectionById } from './getConnectionById.js'
import { markConnectionDisconnected } from './markConnectionDisconnected.js'
import { markHumanParticipantDisconnected } from './markHumanParticipantDisconnected.js'
import { deleteServerConnectionInPlace } from './serverConnectionsInPlace.js'
import { updateHumanParticipantInRoom } from './updateHumanParticipantInRoom.js'
import { updateServerRoomInState } from './updateServerRoomInState.js'
import type {
  ConnectionId,
  ServerConnection,
  ServerRoom,
  ServerState,
} from './serverTypes.js'

export type ReleaseClosedConnectionResult =
  | {
      released: true
      serverState: ServerState
      connection: ServerConnection
      room: ServerRoom | null
    }
  | {
      released: false
      serverState: ServerState
      connection: null
      room: null
    }

/**
 * Финалната стъпка от живота на WebSocket връзка — вика се САМО от socket
 * 'close' handler-а, т.е. когато самият socket вече е затворен и за ТОЗИ
 * connectionId повече няма да пристигнат съобщения.
 *
 * 1. Същата логика за стаята като handleDisconnect(): ако connection-ът още е
 *    закачен за участник в стая, участникът се маркира disconnected
 *    (connectionId: null — reconnect-ът става по reconnectToken, никога по
 *    стария connectionId). Стаята се обновява с чиста функция (ново
 *    ServerState с нов `rooms`).
 * 2. Записът се премахва от serverState.connections. Преди това записите
 *    оставаха завинаги (по един на всяка WS връзка от старта на процеса).
 *
 * O(1) спрямо броя връзки: записът се премахва НА МЯСТО (без копие на целия
 * `connections` обект — то правеше масовото прекъсване O(N²), виж
 * docs/ws-mass-reconnect-quadratic-load.md). Междинният статус
 * 'disconnected' не се записва в state-а — той не е видим за никого, защото
 * записът изчезва в същата синхронна стъпка; върнатият `connection` го носи.
 *
 * ВАЖНО — мутира `serverState.connections` на подадения state. Викай само с
 * текущото committed състояние (`serverState` в index.ts) и commit-вай
 * върнатото. Всичко, което може да хвърли (търсене на място в стаята), се
 * изпълнява ПРЕДИ промяната — при грешка state-ът остава непроменен, както
 * преди.
 *
 * Защо само тук, а не в displaceProfileConnections/closeAllProfileConnections:
 * там socket-ът може още да е отворен и да достави съобщения, които
 * stale-connection guard-ът отказва по status !== 'connected' — записът
 * трябва да остане ('disconnected') до реалния 'close'.
 *
 * Закъснял close на стара връзка: засяга само собствения си connectionId
 * (UUID, уникален за всеки socket). Новата връзка на същия профил има друг
 * connectionId и не се пипа; участникът в стаята вече сочи новия
 * connectionId, затова не се намира стая за стария.
 *
 * Идемпотентно: ако записът вече липсва, нищо не се променя.
 *
 * handleDisconnect.ts остава непроменен като независима референция —
 * scripts/checkConnectionLifecycleRelease.ts сравнява стаята от двете.
 */
export function releaseClosedConnection(
  serverState: ServerState,
  connectionId: ConnectionId,
): ReleaseClosedConnectionResult {
  const connection = getConnectionById(serverState, connectionId)

  if (connection === null) {
    return { released: false, serverState, connection: null, room: null }
  }

  // ── 1. Чисти изчисления (могат да хвърлят) — state-ът още не е пипнат ──
  const disconnectedConnection = markConnectionDisconnected(connection, connectionId)

  let nextServerState = serverState
  let resultRoom: ServerRoom | null = null
  const room = findRoomByConnectionId(serverState, connectionId)

  if (room !== null) {
    resultRoom = room
    const participant = findHumanParticipantByConnectionId(room, connectionId)

    if (participant !== null) {
      const seat = findParticipantSeat(room, participant.playerId)

      if (seat === null) {
        throw new Error(
          `Could not find seat for participant "${participant.playerId}" in room "${room.id}".`,
        )
      }

      const disconnectedParticipant = markHumanParticipantDisconnected(
        participant,
        connectionId,
      )
      const nextRoom = updateHumanParticipantInRoom(room, seat, disconnectedParticipant)

      nextServerState = updateServerRoomInState(serverState, room.id, nextRoom)
      resultRoom = nextRoom
    }
  }

  // ── 2. O(1) премахване на място. `nextServerState` споделя същия
  // `connections` обект (updateServerRoomInState копира само `rooms`). ──
  deleteServerConnectionInPlace(serverState, connectionId)

  return {
    released: true,
    serverState: nextServerState,
    connection: disconnectedConnection,
    room: resultRoom,
  }
}

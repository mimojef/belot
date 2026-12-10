import type { ConnectionId, ServerConnection, ServerState } from './serverTypes.js'

/**
 * O(1) промени на serverState.connections НА МЯСТО — само за горещите пътища,
 * които винаги commit-ват веднага и никога не изхвърлят изчисленото състояние:
 *
 *  - свързване на WS клиент (нов запис);
 *  - heartbeat при всяко входящо WS съобщение (нов обект за същия запис);
 *  - финалното освобождаване при socket 'close' (releaseClosedConnection).
 *
 * Защо: чистите функции (upsertServerConnection, updateServerConnectionInState,
 * removeServerConnection) копират целия обект при всяка промяна. След първото
 * `delete` V8 държи обекта в dictionary mode и всяко копие става многократно
 * по-скъпо — при масово прекъсване на N връзки това е O(N²) блокиране на
 * основната нишка (docs/ws-mass-reconnect-quadratic-load.md).
 *
 * НЕ ги ползвай в транзакционни пътища, които изчисляват ново състояние и
 * може да го изхвърлят (create_room при липса на капацитет,
 * handlePrivateRoomReady при липса на капацитет или неуспешен залог и т.н.) —
 * там остават чистите функции, за да не останат връзки, закачени за маса,
 * която не съществува.
 *
 * Самите ServerConnection обекти остават неизменими: записът се заменя с нов
 * обект, а не се променя на място.
 */

// Етап 10.1: брои всяка промяна на място — индексът за присъствие
// (core/belotPresenceIndex.ts) ги отчита, защото референцията на
// serverState.connections при тях не се сменя.
let inPlaceEpoch = 0

export function getServerConnectionsInPlaceEpoch(): number {
  return inPlaceEpoch
}

export function insertServerConnectionInPlace(
  serverState: ServerState,
  connection: ServerConnection,
): void {
  inPlaceEpoch += 1
  serverState.connections[connection.id] = connection
}

export function replaceServerConnectionInPlace(
  serverState: ServerState,
  connectionId: ConnectionId,
  connection: ServerConnection,
): void {
  if (!(connectionId in serverState.connections)) {
    throw new Error(`Connection "${connectionId}" does not exist in server state.`)
  }

  if (connection.id !== connectionId) {
    throw new Error(
      `Connection id mismatch. Expected "${connectionId}", got "${connection.id}".`,
    )
  }

  inPlaceEpoch += 1
  serverState.connections[connectionId] = connection
}

/** Връща true, ако записът е съществувал и е премахнат. */
export function deleteServerConnectionInPlace(
  serverState: ServerState,
  connectionId: ConnectionId,
): boolean {
  if (!(connectionId in serverState.connections)) {
    return false
  }

  inPlaceEpoch += 1
  delete serverState.connections[connectionId]
  return true
}

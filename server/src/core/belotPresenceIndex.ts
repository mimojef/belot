// Етап 10.1 — индекс за присъствие/заетост на играчите в турнирния tick.
//
// Проблемът (установен): координаторът вика за всеки играч на всеки мач и tick
// isProfileOnline (обхожда ВСИЧКИ връзки) и isProfileBusyInOtherBelotMatch
// (обхожда ВСИЧКИ стаи по 4 места + ВСИЧКИ връзки) — O(M × (C + R)) на tick.
//
// Решение без остарели данни: индексът не е „кеш за tick“, а производна на
// състоянието, валидна точно докато състоянието не се е променило:
//  - стаите: serverState.rooms се заменя с нов обект при всяка промяна на стая
//    (чисти функции; на място стаите не се пипат) → индексът на стаите е
//    валиден само за същата референция;
//  - връзките: нови обекти при промяна през чистите функции ИЛИ промяна на
//    място през core/serverConnectionsInPlace.ts (брои се епоха) → индексът на
//    връзките е валиден само за същата референция + същата епоха;
//  - сокетите: readyState се чете ЖИВО при всяка заявка (не се кешира).
// Всяка промяна на стаи/връзки (вкл. по средата на същия tick — commitRoom,
// затваряне на стая, откачане на връзки) сменя референцията/епохата и следващата
// заявка преизгражда индекса. Резултатите са еднакви с оригиналните обходи
// (същите предикати, същият ред на връзките на профила).

import type { ConnectionId, Seat, ServerConnection, ServerRoom, ServerState } from './serverTypes.js'

export type BelotPresenceIndexDeps = {
  getState: () => Pick<ServerState, 'rooms' | 'connections'>
  /** Епоха на промените на място в connections (виж serverConnectionsInPlace.ts). */
  getConnectionsEpoch: () => number
  /** Жива проверка на сокета (readyState === OPEN) — никога не се кешира. */
  isSocketOpen: (connectionId: ConnectionId) => boolean
  isReplayableMatchEndedRoom: (room: ServerRoom) => boolean
  seatOrder: readonly Seat[]
}

export type BelotPresenceIndexStats = {
  onlineQueries: number
  busyQueries: number
  /** Пълни обходи на всички връзки (преди оптимизацията: 1 на заявка). */
  connectionRebuilds: number
  /** Пълни обходи на всички стаи (преди оптимизацията: 1 на busy заявка). */
  roomRebuilds: number
}

/**
 * Само за диагностика (diagnostics/tournamentAttendanceDiagnostics.ts): коя
 * стая прави профила „зает“. Отговаря НА СЪЩИЯ въпрос като
 * isProfileBusyInOtherBelotMatch — `getBusyReference(...) !== null` е точно
 * равно на него (проверява се в checkBelotPresenceIndex.ts); не го заменя и не
 * участва в никакво решение.
 */
export type BelotBusyReference = {
  /** 'active_match' — място в друг играещ се мач; 'replayable_ended_room' — прикачена приключила стая с „Преиграй“. */
  source: 'active_match' | 'replayable_ended_room'
  roomId: string
  /** Само при 'replayable_ended_room': връзката, която е прикачена към приключилата стая. */
  connectionId: string | null
}

export type BelotPresenceIndex = {
  isProfileOnline: (profileId: string) => boolean
  isProfileBusyInOtherBelotMatch: (profileId: string, exceptRoomId: string) => boolean
  getBusyReference: (profileId: string, exceptRoomId: string) => BelotBusyReference | null
  getStats: () => BelotPresenceIndexStats
}

export function createBelotPresenceIndex(deps: BelotPresenceIndexDeps): BelotPresenceIndex {
  const stats: BelotPresenceIndexStats = { onlineQueries: 0, busyQueries: 0, connectionRebuilds: 0, roomRebuilds: 0 }

  let connectionsRef: ServerState['connections'] | null = null
  let connectionsEpoch = -1
  let connectionsByProfile = new Map<string, ServerConnection[]>()

  let roomsRef: ServerState['rooms'] | null = null
  let playingRoomIdsByProfile = new Map<string, string[]>()

  function ensureConnections(state: Pick<ServerState, 'connections'>): void {
    const epoch = deps.getConnectionsEpoch()
    if (connectionsRef === state.connections && connectionsEpoch === epoch) return
    stats.connectionRebuilds += 1
    const next = new Map<string, ServerConnection[]>()
    // Същият ред като Object.values(connections) — findReplayable... връща
    // ПЪРВАТА съвпадаща връзка, редът е значим.
    for (const connection of Object.values(state.connections)) {
      if (connection.profileId === null || connection.profileId === undefined) continue
      const list = next.get(connection.profileId)
      if (list === undefined) next.set(connection.profileId, [connection])
      else list.push(connection)
    }
    connectionsByProfile = next
    connectionsRef = state.connections
    connectionsEpoch = epoch
  }

  function ensureRooms(state: Pick<ServerState, 'rooms'>): void {
    if (roomsRef === state.rooms) return
    stats.roomRebuilds += 1
    const next = new Map<string, string[]>()
    for (const room of Object.values(state.rooms)) {
      if (room.status !== 'playing') continue
      for (const seat of deps.seatOrder) {
        const participant = room.seats[seat].participant
        if (participant?.kind !== 'human' || participant.permanentlyLeftAt != null) continue
        const participantProfileId = participant.identity.profileId ?? participant.publicProfile?.profileId ?? null
        if (participantProfileId === null) continue
        const list = next.get(participantProfileId)
        if (list === undefined) next.set(participantProfileId, [room.id])
        else list.push(room.id)
      }
    }
    playingRoomIdsByProfile = next
    roomsRef = state.rooms
  }

  function isProfileOnline(profileId: string): boolean {
    stats.onlineQueries += 1
    ensureConnections(deps.getState())
    const list = connectionsByProfile.get(profileId)
    if (list === undefined) return false
    for (const connection of list) {
      if (deps.isSocketOpen(connection.id)) return true
    }
    return false
  }

  function isProfileBusyInOtherBelotMatch(profileId: string, exceptRoomId: string): boolean {
    stats.busyQueries += 1
    const state = deps.getState()
    ensureRooms(state)
    // 1) място в друг активен (playing) мач — като findOtherActiveBelotMatchSeat.
    const playingRoomIds = playingRoomIdsByProfile.get(profileId)
    if (playingRoomIds !== undefined) {
      for (const roomId of playingRoomIds) {
        if (roomId !== exceptRoomId) return true
      }
    }
    // 2) прикрепена връзка към приключила стая с „Преиграй“ — като
    // findReplayableRoomAttachmentForProfile (първата съвпадаща връзка).
    ensureConnections(state)
    const list = connectionsByProfile.get(profileId)
    if (list === undefined) return false
    for (const connection of list) {
      if (connection.status !== 'connected' || connection.currentRoomId == null || connection.currentSeat == null) continue
      const room = state.rooms[connection.currentRoomId] ?? null
      if (room === null || !deps.isReplayableMatchEndedRoom(room)) continue
      const participant = room.seats[connection.currentSeat].participant
      if (participant?.kind === 'human' && participant.permanentlyLeftAt == null) {
        return room.id !== exceptRoomId
      }
    }
    return false
  }

  // Огледало на isProfileBusyInOtherBelotMatch (същият ред на проверките, същият
  // „първа съвпадаща връзка решава“), но връща КОЯ стая блокира. Не пипа
  // броячите на заявките — диагностиката не бива да изкривява измерванията.
  function getBusyReference(profileId: string, exceptRoomId: string): BelotBusyReference | null {
    const state = deps.getState()
    ensureRooms(state)
    const playingRoomIds = playingRoomIdsByProfile.get(profileId)
    if (playingRoomIds !== undefined) {
      for (const roomId of playingRoomIds) {
        if (roomId !== exceptRoomId) return { source: 'active_match', roomId, connectionId: null }
      }
    }
    ensureConnections(state)
    const list = connectionsByProfile.get(profileId)
    if (list === undefined) return null
    for (const connection of list) {
      if (connection.status !== 'connected' || connection.currentRoomId == null || connection.currentSeat == null) continue
      const room = state.rooms[connection.currentRoomId] ?? null
      if (room === null || !deps.isReplayableMatchEndedRoom(room)) continue
      const participant = room.seats[connection.currentSeat].participant
      if (participant?.kind === 'human' && participant.permanentlyLeftAt == null) {
        return room.id !== exceptRoomId
          ? { source: 'replayable_ended_room', roomId: room.id, connectionId: connection.id }
          : null
      }
    }
    return null
  }

  return {
    isProfileOnline,
    isProfileBusyInOtherBelotMatch,
    getBusyReference,
    getStats: () => ({ ...stats }),
  }
}

/**
 * checkConnectionLifecycleRelease.ts
 *
 * Синтетичен (без сървър, без мрежа, без база) тест на
 * core/releaseClosedConnection.ts — финалната стъпка на WebSocket 'close'
 * handler-а в index.ts.
 *
 * Production дефект: serverState.connections пазеше по един запис за ВСЯКА
 * WS връзка от старта на процеса (disconnect само сменяше status на
 * 'disconnected'; removeServerConnection не се викаше никъде). На 04.11
 * това бяха >22 000 записа, а GET /api/friends обхождаше всички за всеки
 * приятел (O(F × C)) и всяко обновяване на връзка копираше целия обект.
 *
 * Проверява:
 *  [1] 10 000 последователни connect/close -> 0 записа накрая, максимум 1
 *      по всяко време (старото поведение: 10 000 записа).
 *  [2] Много едновременни връзки + затваряне в разбъркан ред -> само
 *      затворените изчезват, отворените остават непроменени.
 *  [3] Close по време на игра: участникът става disconnected
 *      (connectionId: null, isConnected: false), стаята се връща за
 *      snapshot/commit, записът изчезва — както handleDisconnect досега.
 *  [4] Reconnect по reconnectToken след close: новата връзка се закача
 *      за същото място, без нужда от стария запис.
 *  [5] Закъснял close на СТАРА връзка след displacement + reconnect с НОВА:
 *      новата връзка, участникът и стаята остават непокътнати.
 *  [6] Повторен close (вече освободен запис) -> released:false, същият
 *      state обект, без exception.
 *  [7] Displaced, но още незатворен socket остава в state като
 *      'disconnected' (stale-connection guard-ът разчита на това) до
 *      реалния close.
 *  [8] Benchmark: размер, heap и цена на едно обновяване след 10 000
 *      цикъла — старо (само handleDisconnect) срещу ново поведение.
 *
 * O(1) оптимизация (docs/ws-mass-reconnect-quadratic-load.md): connect,
 * heartbeat и close променят serverState.connections НА МЯСТО, а
 * транзакционните пътища остават с чисти функции:
 *  [9]  close не копира `connections` (същият обект), премахва само своя
 *       запис; стаята е нов обект, както преди.
 *  [10] insert/replace на място: същият обект, договорът на
 *       updateServerConnectionInState (липсващ запис / различен id -> грешка).
 *  [11] Транзакция create_room, изхвърлена (няма капацитет): committed
 *       връзката не е закачена за маса, маса няма; последващи heartbeat и
 *       close на място не я „възкресяват“.
 *  [12] Транзакция handlePrivateRoomReady, изхвърлена (капацитет/залог): 4
 *       връзки закачени в изчисленото състояние -> committed непроменени.
 *  [13] Мащаб: 5000 връзки, масово затваряне -> 0 записа, без копия;
 *       старо (handleDisconnect + removeServerConnection) срещу ново.
 */

import { attachConnectionToRoomSeat } from '../src/core/attachConnectionToRoomSeat.js'
import { createInitialServerState } from '../src/core/createInitialServerState.js'
import { createServerConnection } from '../src/core/createServerConnection.js'
import { getConnectionById } from '../src/core/getConnectionById.js'
import { handleCreateRoom } from '../src/core/handleCreateRoom.js'
import { handleDisconnect } from '../src/core/handleDisconnect.js'
import { handleJoinRoom } from '../src/core/handleJoinRoom.js'
import { markHumanParticipantReconnected } from '../src/core/markHumanParticipantReconnected.js'
import { createHumanParticipant } from '../src/core/createHumanParticipant.js'
import { createServerRoom } from '../src/core/createServerRoom.js'
import { seatParticipantInRoom } from '../src/core/seatParticipantInRoom.js'
import { releaseClosedConnection } from '../src/core/releaseClosedConnection.js'
import { removeServerConnection } from '../src/core/removeServerConnection.js'
import { insertServerConnectionInPlace, replaceServerConnectionInPlace } from '../src/core/serverConnectionsInPlace.js'
import type { ConnectionId, ServerState } from '../src/core/serverTypes.js'
import { updateConnectionHeartbeat } from '../src/core/updateConnectionHeartbeat.js'
import { updateHumanParticipantInRoom } from '../src/core/updateHumanParticipantInRoom.js'
import { updateServerConnectionInState } from '../src/core/updateServerConnectionInState.js'
import { updateServerRoomInState } from '../src/core/updateServerRoomInState.js'
import { upsertServerConnection } from '../src/core/upsertServerConnection.js'
import { upsertServerRoom } from '../src/core/upsertServerRoom.js'

let passed = 0
let failed = 0

function check(label: string, fn: () => void): void {
  try {
    fn()
    passed += 1
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

function connectionCount(state: ServerState): number {
  return Object.keys(state.connections).length
}

function connect(state: ServerState, profileId: string | null = null): { state: ServerState; id: ConnectionId } {
  const connection = createServerConnection({ profileId, playerId: profileId, userAgent: 'synthetic-test' })
  return { state: upsertServerConnection(state, connection), id: connection.id }
}

// Index.ts пътят при reconnect по reconnectToken (tryResumeRoomForConnection):
// участникът се маркира reconnected с НОВИЯ connectionId, а новата връзка
// се закача за мястото. Старият connectionId не участва.
function reconnectToSeat(state: ServerState, roomId: string, seat: 'bottom' | 'right' | 'top' | 'left', newConnectionId: ConnectionId): ServerState {
  const room = state.rooms[roomId]!
  const participant = room.seats[seat].participant
  if (participant === null || participant.kind !== 'human') throw new Error('expected human participant')
  const nextRoom = updateHumanParticipantInRoom(room, seat, markHumanParticipantReconnected(participant, newConnectionId))
  let next = updateServerRoomInState(state, roomId, nextRoom)
  const attached = attachConnectionToRoomSeat(getConnectionById(next, newConnectionId)!, newConnectionId, nextRoom, seat)
  next = updateServerConnectionInState(next, newConnectionId, attached)
  return next
}

console.log('\ncheckConnectionLifecycleRelease')

check('[1] 10 000 последователни connect/close -> 0 записа, никога повече от 1', () => {
  let state = createInitialServerState()
  let maxSeen = 0
  for (let i = 0; i < 10_000; i += 1) {
    const opened = connect(state, i % 3 === 0 ? null : `profile-${i % 500}`)
    state = opened.state
    maxSeen = Math.max(maxSeen, connectionCount(state))
    const released = releaseClosedConnection(state, opened.id)
    assert(released.released, `cycle ${i}: очаквах released:true`)
    state = released.serverState
  }
  assert(connectionCount(state) === 0, `очаквах 0 записа, има ${connectionCount(state)}`)
  assert(maxSeen === 1, `очаквах максимум 1 едновременен запис, видях ${maxSeen}`)
})

check('[2] Едновременни връзки, затваряне в разбъркан ред -> само затворените изчезват', () => {
  let state = createInitialServerState()
  const ids: ConnectionId[] = []
  for (let i = 0; i < 200; i += 1) {
    const opened = connect(state, `profile-${i}`)
    state = opened.state
    ids.push(opened.id)
  }
  const toClose = ids.filter((_, index) => index % 2 === 1).reverse()
  const keep = ids.filter((_, index) => index % 2 === 0)
  const keptBefore = new Map(keep.map((id) => [id, state.connections[id]]))
  for (const id of toClose) state = releaseClosedConnection(state, id).serverState
  assert(connectionCount(state) === keep.length, `очаквах ${keep.length} записа, има ${connectionCount(state)}`)
  for (const id of keep) {
    assert(state.connections[id] === keptBefore.get(id), `отворената връзка ${id} е променена`)
    assert(state.connections[id]!.status === 'connected', `отворената връзка ${id} не е connected`)
  }
  for (const id of toClose) assert(!(id in state.connections), `затворената ${id} още е в state`)
})

// Обща подготовка: стая с двама човешки играчи.
function setupRoom() {
  let state = createInitialServerState()
  const host = connect(state, 'profile-host')
  state = host.state
  const created = handleCreateRoom(state, host.id, 'Host')
  state = created.serverState
  const guest = connect(state, 'profile-guest')
  state = guest.state
  const joined = handleJoinRoom(state, guest.id, created.room.id, 'Guest')
  state = joined.serverState
  return { state, roomId: created.room.id, hostId: host.id, hostSeat: created.seat, guestId: guest.id, guestSeat: joined.seat }
}

check('[3] Close по време на игра: участникът disconnected, стаята върната, записът изчезва', () => {
  const setup = setupRoom()
  // handleDisconnect е чиста функция (копира) — изчислява се ПРЕДИ
  // releaseClosedConnection, който вече променя setup.state.connections на място.
  const oldBehavior = handleDisconnect(setup.state, setup.guestId)
  const hostBefore = setup.state.connections[setup.hostId]
  const roomBefore = setup.state.rooms[setup.roomId]
  const released = releaseClosedConnection(setup.state, setup.guestId)
  assert(released.released, 'очаквах released:true')
  assert(released.room !== null, 'очаквах стаята да бъде върната')
  const participant = released.serverState.rooms[setup.roomId]!.seats[setup.guestSeat].participant
  assert(participant !== null && participant.kind === 'human', 'участникът изчезна')
  assert(participant.connectionId === null && participant.isConnected === false, 'участникът не е маркиран disconnected')
  assert(!(setup.guestId in released.serverState.connections), 'записът на затворената връзка остана')
  assert(hostBefore !== undefined && released.serverState.connections[setup.hostId] === hostBefore, 'host връзката е променена')
  assert(released.serverState.connections[setup.hostId]!.status === 'connected', 'host връзката не е connected')
  assert(released.serverState.rooms[setup.roomId] !== roomBefore, 'стаята трябва да е нов обект (чисто обновяване)')
  assert(setup.state.rooms[setup.roomId] === roomBefore, 'входното rooms е променено на място')
  assert(oldBehavior.serverState.connections[setup.guestId]!.status === 'disconnected', 'старото поведение трябваше да остави disconnected запис')
  // Същото състояние на стаята като старото поведение (само handleDisconnect);
  // lastSeenAt/updatedAt са Date.now() и се нормализират.
  const normalizeRoom = (room: unknown) => JSON.stringify(room, (key, value) => (key === 'lastSeenAt' || key === 'updatedAt' ? 0 : value))
  assert(
    normalizeRoom(released.serverState.rooms[setup.roomId]) === normalizeRoom(oldBehavior.serverState.rooms[setup.roomId]),
    'стаята се различава от старото поведение',
  )
})

check('[4] Reconnect по reconnectToken след close: нова връзка на същото място', () => {
  const setup = setupRoom()
  let state = releaseClosedConnection(setup.state, setup.guestId).serverState
  const fresh = connect(state, 'profile-guest')
  state = reconnectToSeat(fresh.state, setup.roomId, setup.guestSeat, fresh.id)
  const participant = state.rooms[setup.roomId]!.seats[setup.guestSeat].participant!
  assert(participant.kind === 'human' && participant.connectionId === fresh.id && participant.isConnected, 'участникът не е закачен за новата връзка')
  const conn = state.connections[fresh.id]!
  assert(conn.status === 'connected' && conn.currentRoomId === setup.roomId && conn.currentSeat === setup.guestSeat, 'новата връзка не е закачена за мястото')
  assert(!(setup.guestId in state.connections), 'старият запис се върна')
})

check('[5] Закъснял close на стара връзка след displacement + reconnect не засяга новата', () => {
  const setup = setupRoom()
  // displaceProfileConnections: handleDisconnect веднага, socket-ът още затваря.
  let state = handleDisconnect(setup.state, setup.guestId).serverState
  assert(state.connections[setup.guestId]!.status === 'disconnected', 'displaced записът трябва да остане disconnected до close')
  const fresh = connect(state, 'profile-guest')
  state = reconnectToSeat(fresh.state, setup.roomId, setup.guestSeat, fresh.id)
  const roomBefore = state.rooms[setup.roomId]
  const freshBefore = state.connections[fresh.id]
  // Закъснелият 'close' на стария socket пристига СЕГА.
  const released = releaseClosedConnection(state, setup.guestId)
  assert(released.released, 'очаквах released:true за стария запис')
  assert(released.room === null, 'старата връзка не трябва да намира стая (участникът сочи новата)')
  assert(released.serverState.rooms[setup.roomId] === roomBefore, 'стаята е променена от закъснелия close')
  assert(released.serverState.connections[fresh.id] === freshBefore, 'новата връзка е променена от закъснелия close')
  assert(!(setup.guestId in released.serverState.connections), 'старият запис остана')
})

check('[6] Повторен close -> released:false, същият state, без exception', () => {
  const setup = setupRoom()
  const first = releaseClosedConnection(setup.state, setup.guestId)
  const second = releaseClosedConnection(first.serverState, setup.guestId)
  assert(second.released === false && second.room === null && second.connection === null, 'очаквах released:false')
  assert(second.serverState === first.serverState, 'state обектът трябва да е непроменен')
})

check('[7] Displaced, но незатворен socket остава "disconnected" в state до close', () => {
  const setup = setupRoom()
  const displaced = handleDisconnect(setup.state, setup.hostId).serverState
  const conn = displaced.connections[setup.hostId]
  assert(conn !== undefined && conn.status === 'disconnected', 'displaced записът трябва да съществува със status disconnected')
  const closed = releaseClosedConnection(displaced, setup.hostId).serverState
  assert(!(setup.hostId in closed.connections), 'след close записът трябва да изчезне')
})

// ─── O(1) операции на място ─────────────────────────────────────────────────
check('[9] Close не копира connections: същият обект, премахнат е само собственият запис', () => {
  // Без стая: state-ът се връща същият, записът изчезва на място.
  let state = createInitialServerState()
  const a = connect(state, 'profile-a')
  state = a.state
  const b = connect(state, 'profile-b')
  state = b.state
  const connections = state.connections
  const bBefore = state.connections[b.id]
  const released = releaseClosedConnection(state, a.id)
  assert(released.released && released.room === null, 'очаквах released:true без стая')
  assert(released.serverState === state, 'без стая state обектът трябва да е същият')
  assert(released.serverState.connections === connections, 'connections е копиран')
  assert(!(a.id in connections) && connections[b.id] === bBefore, 'засегнат е чужд запис')
  assert(released.released && released.connection.status === 'disconnected' && released.connection.id === a.id, 'върнатият connection трябва да е disconnected')

  // Със стая: нов ServerState и нов rooms, но същият connections обект.
  const setup = setupRoom()
  const setupConnections = setup.state.connections
  const withRoom = releaseClosedConnection(setup.state, setup.guestId)
  assert(withRoom.serverState !== setup.state, 'със стая очаквах нов ServerState')
  assert(withRoom.serverState.rooms !== setup.state.rooms, 'със стая очаквах нов rooms обект')
  assert(withRoom.serverState.connections === setupConnections, 'connections е копиран при close със стая')
})

check('[10] insert/replace на място: същият обект и договорът на updateServerConnectionInState', () => {
  const state = createInitialServerState()
  const connections = state.connections
  const conn = createServerConnection({ profileId: 'profile-x', playerId: 'profile-x', userAgent: 'synthetic-test' })
  insertServerConnectionInPlace(state, conn)
  assert(state.connections === connections && state.connections[conn.id] === conn, 'insert не е на място')
  const beat = updateConnectionHeartbeat(conn, conn.id)
  replaceServerConnectionInPlace(state, conn.id, beat)
  assert(state.connections === connections && state.connections[conn.id] === beat, 'replace не е на място')
  assert(conn.lastSeenAt <= beat.lastSeenAt && beat !== conn, 'heartbeat трябва да е нов обект (записите остават неизменими)')
  let missingThrew = false
  try {
    replaceServerConnectionInPlace(state, 'missing-id', { ...beat, id: 'missing-id' })
  } catch {
    missingThrew = true
  }
  assert(missingThrew && !('missing-id' in state.connections), 'replace на липсващ запис трябва да хвърли и да не го създаде')
  let mismatchThrew = false
  try {
    replaceServerConnectionInPlace(state, conn.id, { ...beat, id: 'other-id' })
  } catch {
    mismatchThrew = true
  }
  assert(mismatchThrew && state.connections[conn.id] === beat, 'replace с различен id трябва да хвърли без промяна')
})

check('[11] create_room изхвърлен (няма капацитет): committed връзката не е закачена, маса няма', () => {
  let state = createInitialServerState()
  const host = connect(state, 'profile-host')
  state = host.state
  const other = connect(state, 'profile-other')
  state = other.state
  const connections = state.connections
  const rooms = state.rooms
  const hostBefore = state.connections[host.id]!
  // Index.ts: handleCreateRoom(...) -> activeRoomRuntime.ensureRoom() не успява
  // -> return БЕЗ commit на result.serverState.
  const discarded = handleCreateRoom(state, host.id, 'Host')
  assert(discarded.serverState.connections[host.id]!.currentRoomId === discarded.room.id, 'изчисленото състояние трябваше да закачи връзката')
  assert(discarded.serverState.connections !== connections, 'транзакционният път трябва да копира connections')
  assert(state.connections[host.id] === hostBefore, 'handleCreateRoom промени committed връзката')
  // Горещите пътища продължават върху committed state-а.
  replaceServerConnectionInPlace(state, host.id, updateConnectionHeartbeat(state.connections[host.id]!, host.id))
  const closedOther = releaseClosedConnection(state, other.id)
  state = closedOther.serverState
  const hostNow = state.connections[host.id]!
  assert(hostNow.currentRoomId === null && hostNow.currentSeat === null, 'committed връзката е закачена за несъществуваща маса')
  assert(hostNow.status === 'connected', 'committed връзката не е connected')
  assert(state.rooms === rooms && Object.keys(state.rooms).length === 0, 'маса се появи в committed state')
  assert(state.connections === connections, 'горещите пътища трябва да работят на място')
  assert(closedOther.room === null, 'close на връзка без маса намери маса')
  // Изхвърленото копие не е засегнато от операциите на място.
  assert(other.id in discarded.serverState.connections && discarded.serverState.connections[host.id]!.currentRoomId === discarded.room.id, 'изхвърленото копие е променено')
})

check('[12] handlePrivateRoomReady изхвърлен (капацитет/залог): 4-те връзки остават незакачени', () => {
  let state = createInitialServerState()
  const ids: ConnectionId[] = []
  for (let i = 0; i < 4; i += 1) {
    const opened = connect(state, `profile-member-${i}`)
    state = opened.state
    ids.push(opened.id)
  }
  const connections = state.connections
  const rooms = state.rooms
  const before = new Map(ids.map((id) => [id, state.connections[id]!]))
  // Index.ts: upsertServerRoom + attachConnectionToRoomSeat/updateServerConnectionInState
  // за всяка жива връзка -> ensureRoom() или collectRoomStakes() не успява -> return
  // БЕЗ `serverState = nextServerState`.
  let room = createServerRoom()
  let next = upsertServerRoom(state, room)
  const seats = ['bottom', 'right', 'top', 'left'] as const
  ids.forEach((id, index) => {
    const seat = seats[index]!
    room = seatParticipantInRoom(room, seat, createHumanParticipant({ connectionId: id }))
    next = updateServerRoomInState(next, room.id, room)
    next = updateServerConnectionInState(next, id, attachConnectionToRoomSeat(getConnectionById(next, id)!, id, room, seat))
  })
  assert(ids.every((id) => next.connections[id]!.currentRoomId === room.id), 'изчисленото състояние трябваше да закачи и 4-те')
  assert(next.connections !== connections, 'транзакционният път трябва да копира connections')
  // Горещите пътища върху committed state-а: heartbeat на член 0, close на член 3.
  replaceServerConnectionInPlace(state, ids[0]!, updateConnectionHeartbeat(state.connections[ids[0]!]!, ids[0]!))
  const closed = releaseClosedConnection(state, ids[3]!)
  state = closed.serverState
  assert(closed.room === null, 'close намери изхвърлената маса')
  assert(state.connections[ids[1]!] === before.get(ids[1]!) && state.connections[ids[2]!] === before.get(ids[2]!), 'committed връзки са променени')
  for (const id of ids.slice(0, 3)) {
    const conn = state.connections[id]!
    assert(conn.currentRoomId === null && conn.currentSeat === null && conn.status === 'connected', `връзка ${id} е закачена за несъществуваща маса`)
  }
  assert(!(ids[3]! in state.connections), 'затворената връзка остана')
  assert(state.rooms === rooms && !(room.id in state.rooms), 'изхвърлената маса се появи в committed state')
  assert(ids.every((id) => next.connections[id]!.currentRoomId === room.id), 'изхвърленото копие е променено')
})

check('[13] Масово затваряне: 0 записа, без копия на connections; старо срещу ново', () => {
  function build(count: number) {
    const state = createInitialServerState()
    const ids: ConnectionId[] = []
    for (let i = 0; i < count; i += 1) {
      const conn = createServerConnection({ profileId: `profile-${i}`, playerId: `profile-${i}`, userAgent: 'synthetic-test' })
      insertServerConnectionInPlace(state, conn)
      ids.push(conn.id)
    }
    return { state, ids }
  }
  function releaseAllNew(count: number): number {
    const { state: initial, ids } = build(count)
    const connections = initial.connections
    let state = initial
    const startedAt = performance.now()
    for (const id of ids) {
      state = releaseClosedConnection(state, id).serverState
      if (state.connections !== connections) throw new Error('connections е копиран')
    }
    const ms = performance.now() - startedAt
    assert(connectionCount(state) === 0, `ново (${count}): остават ${connectionCount(state)} записа`)
    return ms
  }
  function releaseAllOld(count: number): number {
    const { state: initial, ids } = build(count)
    let state = initial
    const startedAt = performance.now()
    for (const id of ids) state = removeServerConnection(handleDisconnect(state, id).serverState, id)
    const ms = performance.now() - startedAt
    assert(connectionCount(state) === 0, `старо (${count}): остават ${connectionCount(state)} записа`)
    return ms
  }
  const rows: string[] = []
  for (const count of [1000, 2000]) {
    const oldMs = releaseAllOld(count)
    const newMs = releaseAllNew(count)
    rows.push(`N=${count}: старо ${oldMs.toFixed(0)} ms, ново ${newMs.toFixed(1)} ms`)
    assert(newMs < oldMs, `N=${count}: новото не е по-бързо`)
  }
  const new5000 = releaseAllNew(5000)
  rows.push(`N=5000: ново ${new5000.toFixed(1)} ms`)
  console.log(`        ${rows.join(' | ')}`)
})

// ─── [8] Benchmark: старо срещу ново поведение ─────────────────────────────
function heapMb(): number {
  globalThis.gc?.()
  return process.memoryUsage().heapUsed / 1048576
}

function runCycles(release: (state: ServerState, id: ConnectionId) => ServerState, cycles: number) {
  const heapBeforeMb = heapMb()
  let state = createInitialServerState()
  const startedAt = performance.now()
  for (let i = 0; i < cycles; i += 1) {
    const opened = connect(state, `profile-${i % 500}`)
    state = release(opened.state, opened.id)
  }
  const cyclesMs = performance.now() - startedAt
  // Цена на ЕДНО обновяване (heartbeat при всяко WS съобщение) за жива връзка.
  const live = connect(state, 'profile-live')
  state = live.state
  const updateStartedAt = performance.now()
  for (let i = 0; i < 20; i += 1) {
    state = updateServerConnectionInState(state, live.id, { ...state.connections[live.id]!, lastSeenAt: Date.now() })
  }
  const updateMs = (performance.now() - updateStartedAt) / 20
  // Памет, задържана от state-а: heap след GC с жив state минус heap след GC
  // преди циклите.
  const entries = connectionCount(state)
  const retainedMb = heapMb() - heapBeforeMb
  return { entries, cyclesMs, updateMs, retainedMb, keepAlive: state }
}

check('[8] Benchmark 10 000 цикъла: старо (само handleDisconnect) срещу ново (releaseClosedConnection)', () => {
  const oldRun = runCycles((state, id) => handleDisconnect(state, id).serverState, 10_000)
  oldRun.keepAlive = createInitialServerState() // освобождава стария state преди новото мерене
  const newRun = runCycles((state, id) => releaseClosedConnection(state, id).serverState, 10_000)
  const gcNote = globalThis.gc ? '' : ' (без --expose-gc паметта е приблизителна)'
  console.log(`        старо: записи=${oldRun.entries} цикли=${oldRun.cyclesMs.toFixed(0)}ms 1 обновяване=${oldRun.updateMs.toFixed(2)}ms задържана памет≈${oldRun.retainedMb.toFixed(2)}MB${gcNote}`)
  console.log(`        ново : записи=${newRun.entries} цикли=${newRun.cyclesMs.toFixed(0)}ms 1 обновяване=${newRun.updateMs.toFixed(3)}ms задържана памет≈${newRun.retainedMb.toFixed(2)}MB${gcNote}`)
  const oldEntries = oldRun.entries
  assert(oldEntries === 10_001, `старото поведение трябваше да натрупа 10 001 записа, има ${oldEntries}`)
  assert(newRun.entries === 1, `новото поведение трябва да остави само живата връзка, има ${newRun.entries}`)
  assert(newRun.updateMs < oldRun.updateMs, 'обновяването не стана по-евтино')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

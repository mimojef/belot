/**
 * checkBelotPresenceIndex.ts — Етап 10.1.
 *
 * Индексът за присъствие/заетост (core/belotPresenceIndex.ts) трябва да дава
 * ТОЧНО същите отговори като оригиналните обходи (копирани тук дословно от
 * index.ts: isProfileOnline в координатора, findOtherActiveBelotMatchSeat,
 * findReplayableRoomAttachmentForProfile, isProfileBusyInOtherBelotMatch) при
 * всякакви промени на състоянието — по средата на същия tick включително:
 *  [1] детерминирано: онлайн, заетост, „Преиграй“, except стая, ред на връзките
 *  [2] промени, видими ВЕДНАГА: подмяна на стая, чиста подмяна на връзка,
 *      промени НА МЯСТО (insert/replace/delete), живо състояние на сокета
 *  [3] 3000 случайни стъпки (мутации + заявки) без нито едно разминаване
 *  [4] брой обходи: без промяна — 0 преизграждания; преди оптимизацията всяка
 *      заявка обхождаше всички връзки/стаи
 */

import type { ConnectionId, Seat, ServerConnection, ServerRoom, ServerState } from '../src/core/serverTypes.js'
import { SERVER_SEAT_ORDER } from '../src/core/serverTypes.js'
import { createBelotPresenceIndex } from '../src/core/belotPresenceIndex.js'
import {
  deleteServerConnectionInPlace,
  getServerConnectionsInPlaceEpoch,
  insertServerConnectionInPlace,
  replaceServerConnectionInPlace,
} from '../src/core/serverConnectionsInPlace.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, details = ''): void {
  if (condition) { passed += 1; console.log(`  ok ${label}`) } else { failed += 1; console.error(`  FAIL ${label}${details ? `: ${details}` : ''}`) }
}

type FakeRoom = ServerRoom & { replayable?: boolean }

function makeRoom(id: string, status: string, humans: Array<{ seat: Seat; profileId: string; left?: boolean; viaPublicProfile?: boolean }>, replayable = false): FakeRoom {
  const seats: Record<string, unknown> = {}
  for (const seat of SERVER_SEAT_ORDER) seats[seat] = { participant: null }
  for (const human of humans) {
    seats[human.seat] = {
      participant: {
        kind: 'human',
        permanentlyLeftAt: human.left === true ? 1 : null,
        identity: { profileId: human.viaPublicProfile === true ? null : human.profileId },
        publicProfile: { profileId: human.profileId },
      },
    }
  }
  seats.bottom ??= { participant: null }
  return { id, status, seats, replayable } as unknown as FakeRoom
}

function makeConnection(id: string, profileId: string | null, status = 'connected', roomId: string | null = null, seat: Seat | null = null): ServerConnection {
  return { id, profileId, status, currentRoomId: roomId, currentSeat: seat } as unknown as ServerConnection
}

const state: ServerState = { startedAt: 0, connections: {}, rooms: {} }
const openSockets = new Set<string>()
const isReplayable = (room: ServerRoom): boolean => (room as FakeRoom).replayable === true

// ─── Оригиналните обходи (дословно от index.ts) ──────────────────────────────
function refIsOnline(profileId: string): boolean {
  for (const connection of Object.values(state.connections)) {
    if (connection.profileId === profileId && openSockets.has(connection.id)) return true
  }
  return false
}
function refFindReplayable(profileId: string): ServerRoom | null {
  for (const conn of Object.values(state.connections)) {
    if (conn.profileId !== profileId || conn.status !== 'connected' || conn.currentRoomId == null || conn.currentSeat == null) continue
    const room = state.rooms[conn.currentRoomId] ?? null
    if (room === null || !isReplayable(room)) continue
    const participant = room.seats[conn.currentSeat].participant
    if (participant?.kind === 'human' && participant.permanentlyLeftAt == null) return room
  }
  return null
}
function refFindOther(profileId: string, exceptRoomId: string): ServerRoom | null {
  for (const room of Object.values(state.rooms)) {
    if (room.id === exceptRoomId || room.status !== 'playing') continue
    for (const seat of SERVER_SEAT_ORDER) {
      const participant = room.seats[seat].participant
      if (participant?.kind !== 'human' || participant.permanentlyLeftAt != null) continue
      const participantProfileId = participant.identity.profileId ?? participant.publicProfile?.profileId ?? null
      if (participantProfileId === profileId) return room
    }
  }
  return null
}
function refBusy(profileId: string, exceptRoomId: string): boolean {
  if (refFindOther(profileId, exceptRoomId) !== null) return true
  const endedRoom = refFindReplayable(profileId)
  return endedRoom !== null && endedRoom.id !== exceptRoomId
}

const index = createBelotPresenceIndex({
  getState: () => state,
  getConnectionsEpoch: getServerConnectionsInPlaceEpoch,
  isSocketOpen: (connectionId: ConnectionId) => openSockets.has(connectionId),
  isReplayableMatchEndedRoom: isReplayable,
  seatOrder: SERVER_SEAT_ORDER,
})

// Диагностичната референция (getBusyReference) трябва да е огледало на същите обходи:
// null ⇔ не е зает; иначе точно онази стая/връзка, която би върнал оригиналният обход
// (първо активна игра ≠ except, после ПЪРВОТО съвпадащо прикачване към приключила стая).
function referenceMatchesScans(profileId: string, except: string): boolean {
  const reference = index.getBusyReference(profileId, except)
  const other = refFindOther(profileId, except)
  if (other !== null) return reference !== null && reference.source === 'active_match' && reference.roomId === other.id && reference.connectionId === null
  const ended = refFindReplayable(profileId)
  if (ended === null || ended.id === except) return reference === null
  if (reference === null || reference.source !== 'replayable_ended_room' || reference.roomId !== ended.id || reference.connectionId === null) return false
  const connection = state.connections[reference.connectionId]
  return connection !== undefined && connection.profileId === profileId && connection.currentRoomId === ended.id
}

function same(profileId: string, except: string): boolean {
  return index.isProfileOnline(profileId) === refIsOnline(profileId) &&
    index.isProfileBusyInOtherBelotMatch(profileId, except) === refBusy(profileId, except) &&
    (index.getBusyReference(profileId, except) !== null) === refBusy(profileId, except) &&
    referenceMatchesScans(profileId, except)
}

// Мутации (като в index.ts: чисти замени и промени на място)
const setRoom = (room: ServerRoom): void => { state.rooms = { ...state.rooms, [room.id]: room } }
const removeRoom = (id: string): void => { const next = { ...state.rooms }; delete next[id]; state.rooms = next }
const pureSetConnection = (c: ServerConnection): void => { state.connections = { ...state.connections, [c.id]: c } }
const pureRemoveConnection = (id: string): void => { const next = { ...state.connections }; delete next[id]; state.connections = next }

console.log('\n[1] deterministic cases')
{
  setRoom(makeRoom('r1', 'playing', [{ seat: 'bottom', profileId: 'p1' }, { seat: 'top', profileId: 'p2', viaPublicProfile: true }]))
  setRoom(makeRoom('r2', 'waiting', [{ seat: 'bottom', profileId: 'p3' }]))
  setRoom(makeRoom('r3', 'playing', [{ seat: 'left', profileId: 'p4', left: true }]))
  setRoom(makeRoom('ended', 'playing', [{ seat: 'right', profileId: 'p5' }], true))
  pureSetConnection(makeConnection('c1', 'p1', 'connected', 'r1', 'bottom'))
  pureSetConnection(makeConnection('c5', 'p5', 'connected', 'ended', 'right'))
  openSockets.add('c1')
  check('p1 online', index.isProfileOnline('p1') === true && same('p1', 'x'))
  check('p1 busy in r1 unless r1 is the tournament room', index.isProfileBusyInOtherBelotMatch('p1', 'x') === true && index.isProfileBusyInOtherBelotMatch('p1', 'r1') === false)
  check('seat identified through publicProfile.profileId (p2)', index.isProfileBusyInOtherBelotMatch('p2', 'x') === true)
  check('waiting room does not count (p3)', index.isProfileBusyInOtherBelotMatch('p3', 'x') === false)
  check('left participant does not count (p4)', index.isProfileBusyInOtherBelotMatch('p4', 'x') === false)
  check('replayable attachment counts (p5, offline socket irrelevant)', index.isProfileBusyInOtherBelotMatch('p5', 'x') === true && index.isProfileBusyInOtherBelotMatch('p5', 'ended') === false)
  check('p5 has no open socket → offline', index.isProfileOnline('p5') === false)
  check('unknown profile', same('nobody', 'x') && index.isProfileOnline('nobody') === false)
  // „първата съвпадаща връзка“: две връзки на един профил, първата сочи except стаята
  setRoom(makeRoom('e2', 'finished', [{ seat: 'bottom', profileId: 'p6' }], true))
  setRoom(makeRoom('e3', 'finished', [{ seat: 'bottom', profileId: 'p6' }], true))
  pureSetConnection(makeConnection('c6a', 'p6', 'connected', 'e2', 'bottom'))
  pureSetConnection(makeConnection('c6b', 'p6', 'connected', 'e3', 'bottom'))
  check('first matching attachment decides (e2 is except → not busy, like the original)', index.isProfileBusyInOtherBelotMatch('p6', 'e2') === refBusy('p6', 'e2') && refBusy('p6', 'e2') === false)
  check('…and the other order', index.isProfileBusyInOtherBelotMatch('p6', 'e3') === refBusy('p6', 'e3') && refBusy('p6', 'e3') === true)
}

console.log('\n[1b] getBusyReference (diagnostics only): which room blocks, and why')
{
  const active = index.getBusyReference('p1', 'x')
  check('p1 blocked by an ACTIVE match r1 (no connection id)', active !== null && active.source === 'active_match' && active.roomId === 'r1' && active.connectionId === null, JSON.stringify(active))
  check('own room excluded → no reference (the tournament room never blocks itself)', index.getBusyReference('p1', 'r1') === null)
  const viaPublic = index.getBusyReference('p2', 'x')
  check('seat identified through publicProfile also yields a reference (p2 → r1)', viaPublic !== null && viaPublic.roomId === 'r1' && viaPublic.source === 'active_match')
  check('waiting room → no reference (p3)', index.getBusyReference('p3', 'x') === null)
  check('left participant → no reference (p4)', index.getBusyReference('p4', 'x') === null)
  // p5 е участник в „ended“ (status playing, replayable) → активната игра има предимство пред прикачването
  const p5 = index.getBusyReference('p5', 'x')
  check('p5 sits in a playing room "ended" → active match takes precedence over the attachment', p5 !== null && p5.source === 'active_match' && p5.roomId === 'ended' && p5.connectionId === null, JSON.stringify(p5))
  // само „приключила стая с Преиграй“: p6 е прикачен към e2/e3 (status finished, replayable)
  const p6 = index.getBusyReference('p6', 'e3')
  check('p6 blocked by a finished room with replay (e2), with the attached connection id', p6 !== null && p6.source === 'replayable_ended_room' && p6.roomId === 'e2' && p6.connectionId === 'c6a', JSON.stringify(p6))
  check('first matching attachment decides: e2 is the tournament room → no reference (same as busy=false)', index.getBusyReference('p6', 'e2') === null)
  check('unknown profile → no reference', index.getBusyReference('nobody', 'x') === null)
  const statsBefore = index.getStats()
  for (let i = 0; i < 50; i += 1) index.getBusyReference('p1', 'x')
  const statsAfter = index.getStats()
  check('getBusyReference does not touch the query counters nor trigger rebuilds', statsAfter.busyQueries === statsBefore.busyQueries && statsAfter.onlineQueries === statsBefore.onlineQueries && statsAfter.roomRebuilds === statsBefore.roomRebuilds && statsAfter.connectionRebuilds === statsBefore.connectionRebuilds, JSON.stringify({ statsBefore, statsAfter }))
}

console.log('\n[2] changes are visible immediately (also in the middle of a tick)')
{
  check('p7 free', index.isProfileBusyInOtherBelotMatch('p7', 'x') === false)
  setRoom(makeRoom('r7', 'playing', [{ seat: 'top', profileId: 'p7' }]))
  check('room replaced → p7 busy at once', index.isProfileBusyInOtherBelotMatch('p7', 'x') === true && same('p7', 'x'))
  removeRoom('r7')
  check('room removed → p7 free at once', index.isProfileBusyInOtherBelotMatch('p7', 'x') === false && same('p7', 'x'))
  pureSetConnection(makeConnection('c7', 'p7'))
  openSockets.add('c7')
  check('pure connection add → online at once', index.isProfileOnline('p7') === true)
  openSockets.delete('c7')
  check('socket closed (live readyState) → offline without any state change', index.isProfileOnline('p7') === false)
  openSockets.add('c7')
  pureRemoveConnection('c7')
  check('pure connection removal → offline', index.isProfileOnline('p7') === false)
  // промени НА МЯСТО (референцията на connections не се сменя)
  const ref = state.connections
  insertServerConnectionInPlace(state, makeConnection('c8', 'p8'))
  openSockets.add('c8')
  check('in-place insert keeps the object reference', state.connections === ref)
  check('in-place insert → online at once', index.isProfileOnline('p8') === true && same('p8', 'x'))
  replaceServerConnectionInPlace(state, 'c8', makeConnection('c8', 'p9'))
  check('in-place replace → p8 offline, p9 online at once', index.isProfileOnline('p8') === false && index.isProfileOnline('p9') === true && same('p9', 'x'))
  deleteServerConnectionInPlace(state, 'c8')
  check('in-place delete → offline at once', index.isProfileOnline('p9') === false)
  openSockets.delete('c8')
  // „Преиграй“ прикачване: промяна на connection → busy се сменя
  pureSetConnection(makeConnection('c10', 'p10', 'connected', 'ended', 'right'))
  check('attachment to a replayable room added → busy (participant is p5, not p10 → still free)', index.isProfileBusyInOtherBelotMatch('p10', 'x') === refBusy('p10', 'x'))
  setRoom(makeRoom('ended', 'playing', [{ seat: 'right', profileId: 'p10' }], true))
  check('participant changes with the room → p10 busy', index.isProfileBusyInOtherBelotMatch('p10', 'x') === true && same('p10', 'x'))
}

console.log('\n[3] randomized equivalence (3000 steps: mutations + queries)')
{
  let seed = 12345
  const rnd = (n: number): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n }
  const profiles = Array.from({ length: 14 }, (_, i) => `q${i}`)
  const roomIds = Array.from({ length: 9 }, (_, i) => `rr${i}`)
  const statuses = ['playing', 'playing', 'waiting', 'finished']
  let mismatches = 0
  let firstMismatch = ''
  for (let step = 0; step < 3000; step += 1) {
    const op = rnd(9)
    if (op === 0) {
      const humans: Array<{ seat: Seat; profileId: string; left?: boolean; viaPublicProfile?: boolean }> = []
      for (const seat of SERVER_SEAT_ORDER) if (rnd(3) > 0) humans.push({ seat, profileId: profiles[rnd(profiles.length)]!, left: rnd(5) === 0, viaPublicProfile: rnd(4) === 0 })
      setRoom(makeRoom(roomIds[rnd(roomIds.length)]!, statuses[rnd(statuses.length)]!, humans, rnd(3) === 0))
    } else if (op === 1) removeRoom(roomIds[rnd(roomIds.length)]!)
    else if (op === 2) pureSetConnection(makeConnection(`k${rnd(12)}`, rnd(6) === 0 ? null : profiles[rnd(profiles.length)]!, rnd(4) === 0 ? 'disconnected' : 'connected', rnd(3) === 0 ? null : roomIds[rnd(roomIds.length)]!, rnd(5) === 0 ? null : SERVER_SEAT_ORDER[rnd(4)]!))
    else if (op === 3) pureRemoveConnection(`k${rnd(12)}`)
    else if (op === 4) { const id = `k${rnd(12)}`; const c = makeConnection(id, profiles[rnd(profiles.length)]!, 'connected', roomIds[rnd(roomIds.length)]!, SERVER_SEAT_ORDER[rnd(4)]!); if (id in state.connections) replaceServerConnectionInPlace(state, id, c); else insertServerConnectionInPlace(state, c) }
    else if (op === 5) deleteServerConnectionInPlace(state, `k${rnd(12)}`)
    else if (op === 6) { const id = `k${rnd(12)}`; if (openSockets.has(id)) openSockets.delete(id); else openSockets.add(id) }
    // op 7/8 — само заявки (без промяна)
    for (let q = 0; q < 3; q += 1) {
      const profileId = profiles[rnd(profiles.length)]!
      const except = rnd(4) === 0 ? 'none' : roomIds[rnd(roomIds.length)]!
      if (!same(profileId, except)) { mismatches += 1; if (firstMismatch === '') firstMismatch = `step ${step} op ${op} ${profileId}/${except}` }
    }
  }
  check('0 mismatches against the original scans', mismatches === 0, firstMismatch)
}

console.log('\n[4] number of full scans')
{
  const before = index.getStats()
  for (let i = 0; i < 500; i += 1) { index.isProfileOnline('q1'); index.isProfileBusyInOtherBelotMatch('q2', 'rr1') }
  const after = index.getStats()
  check('1000 queries without any change → 0 rebuilds (originally 1000 full scans of connections + 500 of rooms)', after.connectionRebuilds === before.connectionRebuilds && after.roomRebuilds === before.roomRebuilds, JSON.stringify({ before, after }))
  setRoom(makeRoom('rr1', 'playing', []))
  index.isProfileBusyInOtherBelotMatch('q2', 'rr1'); index.isProfileBusyInOtherBelotMatch('q3', 'rr1')
  check('one room change → exactly 1 room rebuild for the next queries, 0 connection rebuilds', index.getStats().roomRebuilds === after.roomRebuilds + 1 && index.getStats().connectionRebuilds === after.connectionRebuilds)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exitCode = failed > 0 ? 1 : 0

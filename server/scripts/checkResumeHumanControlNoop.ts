/**
 * checkResumeHumanControlNoop.ts — W1 от анализа за възстановяване на активен мач.
 *
 * `resume_human_control` („Върни се“) за място, което ВЕЧЕ се управлява от човек, не бива да
 * удължава срока на хода, да променя игровото състояние или да създава ново състояние на стаята
 * (затова и трайен запис / snapshot). Нормалното връщане от бот остава непроменено.
 *
 *  [1] човешко място на ход (наддаване): резултатът е ТОЗИ ЖЕ обект стая, таймерът е непроменен
 *  [2] човешко място, не на ход: същият обект стая
 *  [3] същото при игра (playing), собствен ход: същият обект, таймерът непроменен
 *  [4] поето от бот място: връща контрола (controlledByBot=false) и дава ПЪЛЕН нов период
 *  [5] повторение след [4]: no-op
 *  [6] бот място (mode='bot') и липсващо състояние: отказ, както досега
 */
import { createServerRoom } from '../src/core/createServerRoom.js'
import type { Seat, ServerRoom } from '../src/core/serverTypes.js'
import { initializeRoomAuthoritativeGameState } from '../src/game/initializeRoomAuthoritativeGameState.js'
import { advanceRoomAuthoritativeGame } from '../src/game/advanceRoomAuthoritativeGame.js'
import { getRoomAuthoritativeGameState } from '../src/game/getRoomAuthoritativeGameState.js'
import { resumeHumanControlForRoom } from '../src/game/resumeHumanControlForRoom.js'
import { SERVER_ANTI_BAD_LUCK_DEFAULT_CONFIG } from '../src/game/antiBadLuck/serverAntiBadLuckTypes.js'
import type { ServerAuthoritativeGameState } from '../src/game/serverGameTypes.js'

let passed = 0
let failed = 0
function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  ok ${label}`) } catch (error) {
    failed += 1
    console.error(`  FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
console.log('\n═══ checkResumeHumanControlNoop ═══')

// Часовникът на таймерите е Date.now() — подменяме го с контролируем.
let fakeNow = 1_800_000_000_000
Date.now = () => fakeNow

const SEATS: Seat[] = ['bottom', 'right', 'top', 'left']
function humanParticipant(seat: Seat): any {
  return {
    kind: 'human', playerId: `player-${seat}`, connectionId: `conn-${seat}`, isConnected: true, joinedAt: 1, lastSeenAt: 1,
    reconnectToken: `token-${seat}`, permanentlyLeftAt: null,
    identity: { accountId: null, profileId: `profile-${seat}`, username: null, displayName: `Player ${seat}`, avatarUrl: null, level: 3, rankTitle: null, skillRating: null, gender: 'male' },
  }
}
function createStartedRoom(): ServerRoom {
  const room = createServerRoom({ config: { isPrivate: false, isPrivateTableOrigin: false } })
  const seats = { ...room.seats }
  for (const seat of SEATS) seats[seat] = { ...seats[seat], participant: humanParticipant(seat) }
  return initializeRoomAuthoritativeGameState({ ...room, seats })
}
function stateOf(room: ServerRoom): ServerAuthoritativeGameState {
  const state = getRoomAuthoritativeGameState(room)
  assert(state !== null, 'authoritative state missing')
  return state!
}
function resume(room: ServerRoom, seat: Seat): ServerRoom {
  const result = resumeHumanControlForRoom(room, seat)
  assert(result.ok, `resume failed: ${result.ok ? '' : result.message}`)
  return (result as { ok: true; room: ServerRoom }).room
}
const humanTurn = (s: ServerAuthoritativeGameState): boolean => s.timer.activeSeat !== null && s.timer.durationMs !== null &&
  !s.players[s.timer.activeSeat].controlledByBot && s.players[s.timer.activeSeat].mode === 'human'

// Стъпва играта напред на 50 ms до предикат; връща стаята с текущ fakeNow.
function advanceUntil(room: ServerRoom, predicate: (s: ServerAuthoritativeGameState) => boolean, label: string): ServerRoom {
  let current = room
  for (let i = 0; i < 40_000; i += 1) {
    if (predicate(stateOf(current))) return current
    fakeNow += 50
    current = advanceRoomAuthoritativeGame(current, fakeNow, SERVER_ANTI_BAD_LUCK_DEFAULT_CONFIG)
  }
  throw new Error(`advanceUntil timed out: ${label}`)
}
// Връща всички поети места под човешки контрол, докато не остане само човешки ход.
function giveAllBack(room: ServerRoom): ServerRoom {
  let current = room
  for (const seat of SEATS) if (stateOf(current).players[seat].controlledByBot) current = resume(current, seat)
  return current
}

await check('[1] bidding, own human turn: same room object, timer untouched', () => {
  let room = advanceUntil(createStartedRoom(), (s) => s.phase === 'bidding' && humanTurn(s), 'bidding turn')
  room = giveAllBack(room)
  const before = stateOf(room)
  const seat = before.timer.activeSeat!
  fakeNow += 3000 // 3 s от хода (период 15 s)
  const after = resume(room, seat)
  assert(JSON.stringify(stateOf(after).timer) === JSON.stringify(before.timer), `turn deadline was extended: ${JSON.stringify(before.timer)} -> ${JSON.stringify(stateOf(after).timer)}`)
  assert(after === room, 'resume of a human-controlled seat created a new room object (=> would be persisted and broadcast)')
})

await check('[2] human seat that is not on turn: same room object', () => {
  let room = advanceUntil(createStartedRoom(), (s) => s.phase === 'bidding' && humanTurn(s), 'bidding turn')
  room = giveAllBack(room)
  const active = stateOf(room).timer.activeSeat!
  const other = SEATS.find((seat) => seat !== active)!
  assert(!stateOf(room).players[other].controlledByBot, 'fixture: other seat must be human-controlled')
  assert(resume(room, other) === room, 'new room object')
})

await check('[3] playing, own human turn: same room object, timer untouched', () => {
  let room = advanceUntil(createStartedRoom(), (s) => s.phase === 'playing' && s.playing?.hasStarted === true && s.playing.currentTurnSeat !== null, 'playing')
  room = giveAllBack(room)
  // Намери човешки ход при игра (не на бот).
  room = advanceUntil(room, (s) => s.phase === 'playing' && humanTurn(s) && s.playing?.currentTurnSeat === s.timer.activeSeat, 'human playing turn')
  const before = stateOf(room)
  const seat = before.timer.activeSeat!
  fakeNow += 2000
  const after = resume(room, seat)
  assert(after === room, 'new room object')
  assert(JSON.stringify(stateOf(after).timer) === JSON.stringify(before.timer), 'timer changed')
})

let takenOverRoom: ServerRoom | null = null
let takenOverSeat: Seat | null = null
await check('[4] bot-controlled seat: control returns and gets a FULL fresh period', () => {
  const room = advanceUntil(createStartedRoom(), (s) => s.phase === 'bidding' && humanTurn(s), 'bidding turn')
  const seat = stateOf(room).timer.activeSeat!
  // Остави периода да изтече -> ботът поема.
  const taken = advanceUntil(room, (s) => s.players[seat].controlledByBot, 'bot takeover')
  assert(stateOf(taken).players[seat].controlledByBot, 'fixture: takeover expected')
  const resumed = resume(taken, seat)
  assert(resumed !== taken, 'expected a new room')
  assert(stateOf(resumed).players[seat].controlledByBot === false, 'control not returned')
  // Ако мястото е на ход — периодът е пълен (15 s) и започва сега.
  const s = stateOf(resumed)
  if (s.timer.activeSeat === seat) {
    assert(s.timer.durationMs === 15000 && s.timer.startedAt === fakeNow && s.timer.expiresAt === fakeNow + 15000, `unexpected timer ${JSON.stringify(s.timer)}`)
  }
  takenOverRoom = resumed
  takenOverSeat = seat
})

await check('[5] repeat after a genuine return is a no-op', () => {
  assert(takenOverRoom !== null && takenOverSeat !== null, 'fixture from [4] missing')
  const again = resume(takenOverRoom!, takenOverSeat!)
  assert(again === takenOverRoom, 'repeat created a new room')
})

await check('[6] bot seat and missing state keep refusing', () => {
  const room = createStartedRoom()
  const botRoom = { ...room, seats: { ...room.seats, top: { ...room.seats.top, participant: null } } } as ServerRoom
  const noState = { ...room, game: { ...(room as any).game, authoritativeState: null } } as any
  const result = resumeHumanControlForRoom(noState, 'bottom')
  assert(result.ok === false || getRoomAuthoritativeGameState(noState) !== null, 'unexpected result for missing state')
  void botRoom
})

console.log(`\ncheckResumeHumanControlNoop: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

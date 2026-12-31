/**
 * checkVoluntaryLeaveMechanisms.ts — Етап 1 на docs/tournament-priority.md.
 *
 * Преизползваемите сървърни механизми за доброволно напускане (по profileId, без
 * клиентска връзка) във всички игри. Само in-process проверки (без сървър, без мрежа):
 *   [A] общият резултатен тип и комбинаторът;
 *   [B] Белот: решението за санкцията (същите отказ-съобщения и ред), кандидат-стаята
 *       (вкл. участник без връзка), целите за напускане (турнирните стаи не се докосват),
 *       еднократна санкция и повторно напускане върху реалното хранилище на санкциите;
 *   [C] Човече: чакалня — напускане по профил при затворен сокет, идемпотентност, задържан старт;
 *   [D] Домино: чакаща маса — напускане по профил при откачена връзка, идемпотентност, жив старт;
 *   [E] Свара: leaveForProfile спрямо бутона „Изход“ (същото състояние и същите пари),
 *       идемпотентност, без втора награда, участник без връзка.
 *
 * Реалният път leave_active_room (вкл. санкцията) се проверява отделно с реален сървър
 * (виж отчета на етапа). Пускане: npx tsx scripts/checkVoluntaryLeaveMechanisms.ts
 */

import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraEconomyStore } from '../src/db/svaraEconomyStore.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createActiveRoomSnapshotStore } from '../src/db/activeRoomSnapshotStore.js'
import { createTableExitPenaltyStore } from '../src/db/tableExitPenaltyStore.js'
import type { PlayerProgressStore } from '../src/db/playerProgressStore.js'
import { createServerRoom } from '../src/core/createServerRoom.js'
import { createHumanParticipant } from '../src/core/createHumanParticipant.js'
import type { HumanRoomParticipant, Seat, ServerRoom } from '../src/core/serverTypes.js'
import {
  buildBelotLeaveCandidate,
  decideBelotLeavePenalty,
  findBelotLeaveTargets,
} from '../src/core/belotVoluntaryLeave.js'
import {
  combineVoluntaryLeaveOutcomes,
  isVoluntaryLeaveReleased,
  voluntaryLeaveRefused,
  voluntaryLeaveRetryLater,
  VOLUNTARY_LEAVE_LEFT,
  VOLUNTARY_LEAVE_NOT_PARTICIPATING,
  VOLUNTARY_LEAVE_PENDING,
} from '../src/core/voluntaryLeave.js'
import { createLudoRoomsStore } from '../src/game/ludoRoomsStore.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { setSvaraPublicAccessProvider } from '../src/games/svara/svaraAccess.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { C, P, create as dominoCreate, join as dominoJoin, makeCtx as makeDominoCtx, memberIds, table as dominoTable } from './dominoTablesTestRig.js'

let passed = 0
let failed = 0
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
function eq(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}
async function check(label: string, run: () => Promise<void> | void): Promise<void> {
  try { await run(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) {
    failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
console.log('\nVoluntary leave mechanisms (Етап 1: tournament priority)\n')

// ═══ [A] Общият резултатен тип ═══════════════════════════════════════════════
await check('[A1] комбинаторът: най-лошият резултат печели; празен списък = няма участие', () => {
  eq(combineVoluntaryLeaveOutcomes([]).status, 'not_participating', 'empty')
  eq(combineVoluntaryLeaveOutcomes([VOLUNTARY_LEAVE_NOT_PARTICIPATING, VOLUNTARY_LEAVE_LEFT]).status, 'left', 'left beats not_participating')
  eq(combineVoluntaryLeaveOutcomes([VOLUNTARY_LEAVE_LEFT, VOLUNTARY_LEAVE_PENDING]).status, 'pending', 'pending beats left')
  eq(combineVoluntaryLeaveOutcomes([VOLUNTARY_LEAVE_PENDING, voluntaryLeaveRetryLater('x')]).status, 'retry_later', 'retry beats pending')
  eq(combineVoluntaryLeaveOutcomes([voluntaryLeaveRetryLater('x'), voluntaryLeaveRefused('y'), VOLUNTARY_LEAVE_LEFT]).status, 'refused', 'refused beats all')
})
await check('[A2] профилът е свободен само при left/not_participating (pending/retry_later/refused НЕ освобождават)', () => {
  assert(isVoluntaryLeaveReleased(VOLUNTARY_LEAVE_LEFT) && isVoluntaryLeaveReleased(VOLUNTARY_LEAVE_NOT_PARTICIPATING), 'released')
  assert(!isVoluntaryLeaveReleased(VOLUNTARY_LEAVE_PENDING), 'pending is not released')
  assert(!isVoluntaryLeaveReleased(voluntaryLeaveRetryLater('x')) && !isVoluntaryLeaveReleased(voluntaryLeaveRefused('x')), 'retry/refused are not released')
})

// ═══ [B] Белот ══════════════════════════════════════════════════════════════
const SEATS = ['bottom', 'right', 'top', 'left'] as const
const STAKE = 5000
const humanOf = (profileId: string, connectionId: string | null, overrides: Partial<HumanRoomParticipant> = {}): HumanRoomParticipant =>
  ({
    ...createHumanParticipant({
      playerId: profileId,
      connectionId,
      reconnectToken: `token-${profileId}`,
      identity: { profileId, displayName: profileId },
    }),
    ...overrides,
  })
function belotRoom(roomId: string, profiles: Array<{ profileId: string; connectionId: string | null }>, extra: Partial<ServerRoom> = {}, stakeAmount: number | null = STAKE): ServerRoom {
  const base = createServerRoom({ roomId, config: { stakeAmount } as never })
  const seats = { ...base.seats }
  profiles.forEach((profile, index) => {
    const seat = SEATS[index]!
    seats[seat] = { ...base.seats[seat], participant: humanOf(profile.profileId, profile.connectionId) }
  })
  return { ...base, status: 'playing', seats, ...extra }
}
const participantAt = (room: ServerRoom, seat: Seat): HumanRoomParticipant => {
  const participant = room.seats[seat].participant
  assert(participant?.kind === 'human', 'human participant expected')
  return participant
}

await check('[B1] решението за санкцията: същите отказ-съобщения и ред; без санкция при безплатна/турнирна/пробна/край на мача', () => {
  const paid = { shouldApplyPenalty: true, participantProfileId: 'p1', acceptPenalty: true, stakeAmount: STAKE }
  eq(decideBelotLeavePenalty(paid), { ok: true, penalty: { profileId: 'p1', stakeAmount: STAKE } }, 'paid + consent')
  eq(decideBelotLeavePenalty({ ...paid, participantProfileId: null, acceptPenalty: false, stakeAmount: 0 }), { ok: false, message: 'Само регистриран профил може да напусне активна маса.' }, 'no profile comes first')
  eq(decideBelotLeavePenalty({ ...paid, acceptPenalty: false, stakeAmount: 0 }), { ok: false, message: 'Потвърди санкцията за напускане на активната маса.' }, 'consent before stake')
  for (const stakeAmount of [0, -1, 1.5, null]) {
    eq(decideBelotLeavePenalty({ ...paid, stakeAmount }), { ok: false, message: 'Невалиден залог за санкция при напускане.' }, `invalid stake ${stakeAmount}`)
  }
  eq(decideBelotLeavePenalty({ shouldApplyPenalty: false, participantProfileId: null, acceptPenalty: false, stakeAmount: null }), { ok: true, penalty: null }, 'no penalty case needs no consent')
})

await check('[B2] кандидат-стая: свързан участник — като преди (връзката се маха, токенът се изчиства, permanentlyLeftAt)', () => {
  const room = belotRoom('r-b2', [{ profileId: 'p1', connectionId: 'c1' }, { profileId: 'p2', connectionId: 'c2' }])
  const built = buildBelotLeaveCandidate({ room, seat: 'right', participant: participantAt(room, 'right'), requestConnectionId: 'c2', atMatchEnded: false })
  const left = participantAt(built.room, 'right')
  assert(left.connectionId === null && left.isConnected === false && left.reconnectToken === null && typeof left.permanentlyLeftAt === 'number', 'left participant')
  eq(built.seatConnectionId, 'c2', 'seat connection reported')
  eq(built.room.leaveVotes ?? [], room.leaveVotes ?? [], 'no leave vote before the match end')
  assert(participantAt(room, 'right').permanentlyLeftAt === null, 'the input room is not mutated')
})

await check('[B3] кандидат-стая: несъответствие на връзката хвърля както преди (ръчен „Изход“ по чужда връзка)', () => {
  const room = belotRoom('r-b3', [{ profileId: 'p1', connectionId: 'c1' }])
  let thrown = false
  try { buildBelotLeaveCandidate({ room, seat: 'bottom', participant: participantAt(room, 'bottom'), requestConnectionId: 'other', atMatchEnded: false }) } catch { thrown = true }
  assert(thrown, 'mismatch must throw')
})

await check('[B4] кандидат-стая: участник БЕЗ връзка (офлайн) се напуска по профил — преди това markHumanParticipantDisconnected хвърляше', () => {
  const room = belotRoom('r-b4', [{ profileId: 'p1', connectionId: null }])
  const built = buildBelotLeaveCandidate({ room, seat: 'bottom', participant: participantAt(room, 'bottom'), requestConnectionId: null, atMatchEnded: false })
  const left = participantAt(built.room, 'bottom')
  assert(left.connectionId === null && left.isConnected === false && left.reconnectToken === null && typeof left.permanentlyLeftAt === 'number', 'offline participant marked left')
  eq(built.seatConnectionId, null, 'no seat connection to detach')
})

await check('[B5] кандидат-стая: по профил за още свързан участник се освобождава връзката, която той реално държи', () => {
  const room = belotRoom('r-b5', [{ profileId: 'p1', connectionId: 'c1' }])
  const built = buildBelotLeaveCandidate({ room, seat: 'bottom', participant: participantAt(room, 'bottom'), requestConnectionId: null, atMatchEnded: false })
  eq(built.seatConnectionId, 'c1', 'the held connection is reported for detaching')
  assert(participantAt(built.room, 'bottom').connectionId === null, 'seat released')
})

await check('[B6] приключил мач: гласът за напускане се добавя еднократно', () => {
  const room = belotRoom('r-b6', [{ profileId: 'p1', connectionId: 'c1' }, { profileId: 'p2', connectionId: 'c2' }])
  const first = buildBelotLeaveCandidate({ room, seat: 'right', participant: participantAt(room, 'right'), requestConnectionId: 'c2', atMatchEnded: true })
  eq(first.room.leaveVotes, ['right'], 'vote added')
  const again = buildBelotLeaveCandidate({ room: { ...room, leaveVotes: ['right'] }, seat: 'right', participant: participantAt(room, 'right'), requestConnectionId: 'c2', atMatchEnded: true })
  eq(again.room.leaveVotes, ['right'], 'no duplicate vote')
})

await check('[B7] цели за напускане: обикновени играещи стаи (вкл. офлайн място); турнирни, напуснали, чужди и приключили без прикачване — НЕ', () => {
  const ordinary = belotRoom('r-ordinary', [{ profileId: 'me', connectionId: null }, { profileId: 'x', connectionId: 'cx' }])
  const tournament = belotRoom('r-tournament', [{ profileId: 'me', connectionId: 'c-t' }])
  const alreadyLeft = belotRoom('r-left', [{ profileId: 'me', connectionId: null }])
  alreadyLeft.seats.bottom = { ...alreadyLeft.seats.bottom, participant: humanOf('me', null, { permanentlyLeftAt: 123 }) }
  const other = belotRoom('r-other', [{ profileId: 'someone', connectionId: 'cs' }])
  const finishedDetached = belotRoom('r-finished', [{ profileId: 'me', connectionId: null }], { status: 'finished' })
  const rooms = Object.fromEntries([ordinary, tournament, alreadyLeft, other, finishedDetached].map((room) => [room.id, room]))
  const targets = findBelotLeaveTargets({
    rooms,
    connections: {},
    profileId: 'me',
    seatOrder: SEATS,
    isTournamentRoom: (room) => room.id === 'r-tournament',
    isReplayableEndedRoom: () => false,
  })
  eq(targets.map((target) => target.room.id), ['r-ordinary'], 'only the ordinary playing room is a target')
})

await check('[B8] цели за напускане: приключила „преиграваема“ стая с жива връзка е цел; без прикачване — не; без дубликати', () => {
  const ended = belotRoom('r-ended', [{ profileId: 'me', connectionId: 'c-me' }], { status: 'playing' })
  const connections = { 'c-me': { profileId: 'me', status: 'connected', currentRoomId: 'r-ended', currentSeat: 'bottom' as Seat } }
  const base = { rooms: { 'r-ended': ended }, profileId: 'me', seatOrder: SEATS, isTournamentRoom: () => false, isReplayableEndedRoom: () => true }
  eq(findBelotLeaveTargets({ ...base, connections }).map((target) => target.room.id), ['r-ended'], 'one target even though both scans match')
  eq(findBelotLeaveTargets({ ...base, connections: { 'c-me': { ...connections['c-me'], status: 'disconnected' } } }).map((target) => target.room.id), ['r-ended'], 'still a target through the playing scan')
  const endedStatusFinished = { ...ended, status: 'finished' as const }
  eq(findBelotLeaveTargets({ ...base, rooms: { 'r-ended': endedStatusFinished }, connections: {} }).length, 0, 'finished and not attached: nothing to leave')
  eq(findBelotLeaveTargets({ ...base, rooms: { 'r-ended': endedStatusFinished }, connections }).length, 1, 'finished but attached to a replayable room: target')
})

// Реалното хранилище на санкциите: кандидат-стая от офлайн участник → точно една санкция и повторно напускане без втора.
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'database', 'migrations')
const penaltyTempDir = await mkdtemp(join(tmpdir(), 'pika-leave-mech-'))
async function freshBelotDb(name: string, profiles: string[], balance = 1_000_000): Promise<string> {
  const path = join(penaltyTempDir, `${name}.sqlite`)
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS server_migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);')
  for (const file of (await readdir(migrationsDir)).filter((f) => extname(f) === '.sql').sort((a, b) => a.localeCompare(b, 'en'))) {
    const sql = (await readFile(join(migrationsDir, file), 'utf8')).trim()
    if (!sql) continue
    if (sql.startsWith('-- MANUAL_TRANSACTION_MIGRATION')) { db.exec(sql); continue }
    db.exec('BEGIN'); db.exec(sql); db.prepare('INSERT INTO server_migrations (filename) VALUES (?)').run(file); db.exec('COMMIT')
  }
  for (const id of profiles) {
    db.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, profile_kind, status) VALUES (?, ?, ?, ?, 'human', 'active')`).run(id, id, id.slice(0, 8), id.slice(0, 8))
    db.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)').run(id, balance)
  }
  db.close()
  return path
}
const sqlRows = <T>(path: string, sql: string, ...params: unknown[]): T[] => {
  const db = new DatabaseSync(path)
  try { return db.prepare(sql).all(...(params as never[])) as T[] } finally { db.close() }
}
const walletOf = (path: string, id: string): number => sqlRows<{ b: number }>(path, 'SELECT yellow_coins_balance b FROM profile_wallets WHERE profile_id = ?', id)[0]!.b

await check('[B9] санкция за офлайн участник: точно една (атомарно с изхода); повторното напускане не начислява втора; състоянието на стаята е записано', async () => {
  const profiles = ['pa', 'pb', 'pc', 'pd']
  const db = await freshBelotDb('penalty', profiles)
  const roomId = 'r-penalty'
  const base = belotRoom(roomId, profiles.map((profileId, index) => ({ profileId, connectionId: index === 1 ? null : `c-${profileId}` })), { game: { ...createServerRoom({ roomId }).game, phase: 'playing' as never, stateVersion: 10 } })
  const snapshots = await createActiveRoomSnapshotStore(db)
  snapshots.upsertRoom(base)
  snapshots.close()
  const penalties = await createTableExitPenaltyStore(db, { getPublicProfile: () => null } as unknown as PlayerProgressStore)
  const decision = decideBelotLeavePenalty({ shouldApplyPenalty: true, participantProfileId: 'pb', acceptPenalty: true, stakeAmount: STAKE })
  assert(decision.ok && decision.penalty !== null, 'penalty decided')
  const built = buildBelotLeaveCandidate({ room: base, seat: 'right', participant: participantAt(base, 'right'), requestConnectionId: null, atMatchEnded: false })
  const candidate: ServerRoom = { ...built.room, game: { ...built.room.game, stateVersion: 11 } }
  const json = JSON.stringify(candidate)
  eq(penalties.applyPenaltyWithRoomSnapshot('pb', roomId, STAKE, candidate, json), 'committed', 'first application')
  eq(walletOf(db, 'pb'), 1_000_000 - STAKE, 'one stake debited')
  // Повторното напускане: участникът вече е permanentlyLeft → не е цел; дори да се опита записът, санкцията е еднократна по (стая, профил).
  eq(findBelotLeaveTargets({ rooms: { [roomId]: candidate }, connections: {}, profileId: 'pb', seatOrder: SEATS, isTournamentRoom: () => false, isReplayableEndedRoom: () => false }).length, 0, 'second leave finds no target')
  const second = penalties.applyPenalty('pb', roomId, STAKE)
  assert(second.ok === true, 'a second direct application is accepted idempotently')
  eq(walletOf(db, 'pb'), 1_000_000 - STAKE, 'no second charge')
  eq(sqlRows<{ n: number }>(db, 'SELECT COUNT(*) n FROM table_exit_penalties WHERE room_id = ?', roomId)[0]!.n, 1, 'exactly one penalty row')
  eq(sqlRows<{ state_version: number }>(db, 'SELECT state_version FROM active_room_snapshots WHERE room_id = ?', roomId)[0]!.state_version, 11, 'leave snapshot persisted together')
  penalties.close()
})

// ═══ [C] Човече: чакалня ════════════════════════════════════════════════════
function ludoStore() {
  const events: string[] = []
  const store = createLudoRoomsStore({
    onRoomsChanged: () => { events.push('changed') },
    onRoomReady: () => { events.push('ready') },
    onMemberKicked: () => { events.push('kicked') },
    onMemberLeft: (_room, player) => { events.push(`left:${player.profileId}`) },
    onRoomRemoved: (_room, reason) => { events.push(`removed:${reason}`) },
  })
  const seat = (n: number) => ({ connectionId: `lc${n}`, profileId: `lp${n}`, displayName: `L${n}`, avatarUrl: null })
  return { store, events, seat }
}

await check('[C1] чакалня: leaveRoom(connectionId) НЕ намира играч след затворен сокет, leaveRoomByProfile го освобождава; повторно = not_in_room', () => {
  const { store, events, seat } = ludoStore()
  const created = store.createRoom({ ...seat(1), stake: 100, playerCount: 4, manualStart: true })
  assert(created.ok, 'room created')
  assert(store.joinRoom({ roomId: created.room.id, ...seat(2) }).ok && store.joinRoom({ roomId: created.room.id, ...seat(3) }).ok, 'joined')
  store.removeConnection('lc2') // затворен сокет: съответствието се маха, играчът остава с остаряла връзка
  eq(store.leaveRoom('lc2'), null, 'the connection-based leave cannot find the player (documented gap)')
  assert(store.getRoomByProfileId('lp2') !== null, 'player still seated')
  events.length = 0
  const result = store.leaveRoomByProfile('lp2')
  assert(result.status === 'left' && result.room !== null, 'left by profile')
  eq(result.room.players.map((p) => p.profileId), ['lp1', 'lp3'], 'remaining players')
  assert(store.getRoomByProfileId('lp2') === null, 'profile released')
  eq(events.includes('left:lp2') && events.includes('changed'), true, 'same callbacks as a normal leave')
  eq(store.leaveRoomByProfile('lp2').status, 'not_in_room', 'second call is idempotent')
})

await check('[C2] чакалня: домакинът напуска по профил → следващият става домакин; последният играч затваря стаята (removed:empty)', () => {
  const { store, events, seat } = ludoStore()
  const created = store.createRoom({ ...seat(1), stake: 100, playerCount: 4, manualStart: true })
  assert(created.ok, 'room created')
  store.joinRoom({ roomId: created.room.id, ...seat(2) })
  const hostLeft = store.leaveRoomByProfile('lp1')
  assert(hostLeft.status === 'left' && hostLeft.room !== null, 'host left')
  eq(hostLeft.room.hostProfileId, 'lp2', 'host reassigned')
  events.length = 0
  const last = store.leaveRoomByProfile('lp2')
  assert(last.status === 'left' && last.room === null, 'room removed with the last player')
  eq(events.includes('removed:empty'), true, 'removed:empty callback')
  eq(store.listRooms().length, 0, 'no rooms left')
})

await check('[C3] чакалня: стартът е задържан (9Д.3Б) → start_held без промяна; leaveRoom остава както преди (връща стаята)', () => {
  const { store, seat } = ludoStore()
  const created = store.createRoom({ ...seat(1), stake: 100, playerCount: 2, manualStart: true })
  assert(created.ok, 'room created')
  store.joinRoom({ roomId: created.room.id, ...seat(2) })
  assert(store.holdRoomStart(created.room.id, { matchId: 'm', profileIds: ['lp1', 'lp2'], stake: 100, initialMatchData: {} as never, initialSnapshot: {} as never }), 'hold set')
  const held = store.leaveRoomByProfile('lp2')
  eq(held.status, 'start_held', 'held start blocks the leave')
  eq(store.getRoomByProfileId('lp2')?.players.length, 2, 'nobody was removed')
  eq(store.leaveRoom('lc2')?.players.length, 2, 'connection-based leave unchanged: returns the room, removes nobody')
  store.releaseRoomStartHold(created.room.id)
  assert(store.leaveRoomByProfile('lp2').status === 'left', 'after the hold is released the leave works')
})

await check('[C4] чакалня: leaveRoom(connectionId) за свързан играч — непроменено поведение', () => {
  const { store, events, seat } = ludoStore()
  const created = store.createRoom({ ...seat(1), stake: 100, playerCount: 4, manualStart: true })
  assert(created.ok, 'room created')
  store.joinRoom({ roomId: created.room.id, ...seat(2) })
  events.length = 0
  const remaining = store.leaveRoom('lc2')
  eq(remaining?.players.map((p) => p.profileId), ['lp1'], 'remaining')
  eq(events, ['left:lp2', 'changed'], 'callbacks and order unchanged')
  eq(store.leaveRoom('lc2'), null, 'second leave: null as before')
})

// ═══ [D] Домино: чакаща маса ═════════════════════════════════════════════════
await check('[D1] Домино: leaveRoom(connectionId) НЕ намира откачен член, leaveRoomByProfile го освобождава със същото събитие; повторно = не е намерен', () => {
  const ctx = makeDominoCtx()
  const t = dominoTable(ctx, { capacity: 4, startMode: 'manual' }, 3)
  ctx.store.detachConnection(C(2))
  const connectionBased = ctx.store.leaveRoom(C(2))
  assert(!connectionBased.ok && connectionBased.code === 'domino_room_not_found', 'connection-based leave cannot find the detached member (documented gap)')
  ctx.take()
  const result = ctx.store.leaveRoomByProfile(P(2))
  assert(result.ok && !result.closed, 'left by profile')
  eq(memberIds(ctx.store.getRoomById(t.id)), [P(1), P(3)], 'remaining members')
  eq(ctx.take(), [`left:${P(2)}:left`], 'the same event and reason as a voluntary leave')
  const again = ctx.store.leaveRoomByProfile(P(2))
  assert(!again.ok && again.code === 'domino_room_not_found', 'second call is idempotent')
  eq(ctx.take(), [], 'no events on the repeated call')
})

await check('[D2] Домино: създателят напуска по профил (откачен) → масата се закрива, останалите се освобождават', () => {
  const ctx = makeDominoCtx()
  const t = dominoTable(ctx, { capacity: 4, startMode: 'manual' }, 3)
  ctx.store.detachConnection(C(1))
  ctx.take()
  const result = ctx.store.leaveRoomByProfile(P(1))
  assert(result.ok && result.closed, 'creator leave closes the table')
  assert(ctx.store.getRoomById(t.id) === null, 'room gone')
  assert(ctx.store.getRoomByProfileId(P(3)) === null, 'other members released')
})

await check('[D3] Домино: масата с жив старт не се променя (domino_room_start_pending)', () => {
  const ctx = makeDominoCtx()
  const t = dominoTable(ctx, { capacity: 2, startMode: 'manual' }, 2)
  assert(ctx.store.startRoom(C(1)).ok, 'start claimed')
  const blocked = ctx.store.leaveRoomByProfile(P(2))
  assert(!blocked.ok && blocked.code === 'domino_room_start_pending', 'blocked by the live start')
  eq(memberIds(ctx.store.getRoomById(t.id)), [P(1), P(2)], 'composition untouched')
})

await check('[D4] Домино: профил без място → domino_room_not_found; releaseProfile (системно освобождаване) остава със своята причина', () => {
  const ctx = makeDominoCtx()
  const none = ctx.store.leaveRoomByProfile('nobody')
  assert(!none.ok && none.code === 'domino_room_not_found', 'no seat')
  const created = dominoCreate(ctx, 1, { capacity: 4, startMode: 'manual' })
  assert(created.ok, 'created')
  dominoJoin(ctx, created.room.id, 2)
  ctx.take()
  assert(ctx.store.releaseProfile(P(2), 'commitment_conflict').ok, 'system release')
  eq(ctx.take(), [`left:${P(2)}:released:commitment_conflict`], 'the system release keeps its own reason')
})

// ═══ [E] Свара ══════════════════════════════════════════════════════════════
class Clock implements SvaraClock {
  constructor(public time = 1_800_000_000_000) {}
  jobs: Array<{ at: number; active: boolean; callback: () => void }> = []
  now = () => this.time
  schedule = (callback: () => void, delay: number) => { const job = { at: this.time + delay, active: true, callback }; this.jobs.push(job); return () => { job.active = false } }
  defer = (callback: () => void) => this.schedule(callback, 0)
  advance(ms: number) {
    const end = this.time + ms
    for (let count = 0; count < 20_000; count++) {
      const job = this.jobs.filter((j) => j.active && j.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!job) break
      this.time = job.at; job.active = false; job.callback()
    }
    this.jobs = this.jobs.filter((j) => j.active)
    this.time = end
  }
}
process.env.SVARA_TEST_ENABLED = '1'
setSvaraPublicAccessProvider(() => true)
const START = 1_000_000
const FEE = 5000
const svaraTempDirs: string[] = []
const svaraClosers: Array<() => void> = []

async function svaraTable(playerCount: number, options: { fill: boolean } = { fill: true }) {
  const ids = Array.from({ length: playerCount }, (_, i) => `sp${i + 1}`)
  const dir = mkdtempSync(join(tmpdir(), 'svara-leave-mech-'))
  svaraTempDirs.push(dir)
  const dbPath = join(dir, 'svara.sqlite')
  await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
  const raw = new DatabaseSync(dbPath)
  for (const id of ids) {
    raw.prepare('INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run(id, id, id)
    raw.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)').run(id, START)
  }
  const economy = await createSvaraEconomyStore(dbPath)
  const snapshots = await createSvaraMatchSnapshotStore(dbPath)
  svaraClosers.push(() => { economy.close(); snapshots.close(); raw.close() })
  const clock = new Clock()
  // Детерминистична случайност: двете маси в една проверка тестват СЪЩОТО раздаване.
  let seed = 12345
  const random = { nextInt: (max: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % max } }
  const errors: string[] = []
  const frames = new Map<string, any[]>()
  const runtime = createSvaraMatchRuntime({ persistence: snapshots, now: clock.now, random } as never)
  const lobby = createSvaraLobby({
    runtime, clock, hasOtherGameCommitment: () => false,
    onError: (e: any) => errors.push(`${e?.code ?? e?.name}: ${e?.message}`),
    svaraConfig: economy, paidEconomy: economy, getProfileRole: () => 'player',
  } as never)
  for (const id of ids) {
    frames.set(id, [])
    lobby.attachConnection(id, { profileId: id, getSession: () => ({ account: { role: 'player' }, profile: { profileId: id } }), send: (f: any) => frames.get(id)!.push(typeof f === 'string' ? JSON.parse(f) : f) } as never)
  }
  let matchId = ''
  const send = (id: string, message: Record<string, unknown>) => {
    frames.set(id, [])
    lobby.handle(id, { requestId: randomUUID(), ...message } as never)
    return frames.get(id)!
  }
  const created = send(ids[0]!, { type: 'create_svara_table', capacity: playerCount, entryFee: FEE, entryPercent: 1, startMode: 'auto' }).find((f) => f.type === 'svara_table_updated')
  matchId = created.table.matchId
  const joiners = options.fill ? ids.slice(1) : ids.slice(1, 2)
  for (const id of joiners) send(id, { type: 'join_svara_table', matchId })
  const row = () => db.prepare('SELECT snapshot_json AS s FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { s: string } | undefined
  const db = raw
  const state = (): any => JSON.parse(row()!.s).state
  const until = (predicate: (s: any) => boolean, limit = 5 * 60_000) => {
    for (let t = 0; t < limit; t += 250) { if (predicate(state())) return; clock.advance(250) }
    throw new Error('condition not reached')
  }
  if (options.fill) until((s) => (s.round?.kind === 'ordinary' || s.round?.kind === 'svara') && !s.round.dealing)
  const comparable = () => {
    const s = state()
    return JSON.stringify({ phase: s.phase, status: s.status, stacks: s.stacks, removedChips: s.removedChips, winnerId: s.winnerId, lockedPots: s.lockedPots, carried: s.carried, history: s.history?.length, round: s.round?.kind ?? null })
  }
  return {
    ids, lobby, send, state, comparable, clock, errors, frames, until,
    get matchId() { return matchId },
    restart: () => lobby.shutdown(),
    handleLeave: (id: string) => send(id, { type: 'leave_svara_table', matchId }),
    coinDelta: () => Object.fromEntries(ids.map((id) => [id, (raw.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(id) as any).b - START])),
    ledgerTypes: () => (raw.prepare('SELECT entry_type AS t, COUNT(*) AS n FROM svara_match_economy_ledger GROUP BY entry_type ORDER BY entry_type').all() as Array<{ t: string; n: number }>),
    finance: () => economy.getFinance(matchId) as any,
  }
}

await check('[E1] Свара (започнал мач, 3 играчи): leaveForProfile = бутона „Изход“ — същото състояние, същите жълтици, същите записи; без допълнителни парични операции', async () => {
  const viaButton = await svaraTable(3)
  const viaProfile = await svaraTable(3)
  eq(viaButton.comparable(), viaProfile.comparable(), 'identical starting point')
  viaButton.handleLeave('sp3')
  const result = viaProfile.lobby.leaveForProfile('sp3')
  eq(result, { status: 'left' }, 'left by profile')
  eq(viaProfile.comparable(), viaButton.comparable(), 'identical resulting state')
  eq(viaProfile.state().status.sp3, 'exited', 'the leaver is exited')
  eq(viaProfile.coinDelta(), viaButton.coinDelta(), 'identical wallets')
  eq(viaProfile.coinDelta(), { sp1: -FEE, sp2: -FEE, sp3: -FEE }, 'entries were collected at the start only; leaving moves no coins')
  eq(viaProfile.ledgerTypes(), viaButton.ledgerTypes(), 'identical ledger rows (no extra money operations)')
})

await check('[E2] Свара: повторно напускане е идемпотентно (not_participating), без промяна в състоянието и парите', async () => {
  const t = await svaraTable(3)
  assert(t.lobby.leaveForProfile('sp3').status === 'left', 'first leave')
  const before = [t.comparable(), JSON.stringify(t.coinDelta()), JSON.stringify(t.ledgerTypes())]
  eq(t.lobby.leaveForProfile('sp3'), { status: 'not_participating' }, 'second leave')
  eq(t.lobby.leaveForProfile('sp3'), { status: 'not_participating' }, 'third leave')
  eq([t.comparable(), JSON.stringify(t.coinDelta()), JSON.stringify(t.ledgerTypes())], before, 'nothing changed')
  eq(t.lobby.leaveForProfile('stranger'), { status: 'not_participating' }, 'a profile without a table')
})

await check('[E3] Свара (чакаща маса): leave-seat освобождава мястото, входът не е удържан и нищо не се връща/плаща', async () => {
  const t = await svaraTable(3, { fill: false })
  eq(t.coinDelta(), { sp1: 0, sp2: 0, sp3: 0 }, 'nothing collected in the lobby')
  eq(t.lobby.leaveForProfile('sp2'), { status: 'left' }, 'seat released')
  eq(t.coinDelta(), { sp1: 0, sp2: 0, sp3: 0 }, 'still no money movement')
  eq(t.lobby.findCommitment('sp2'), null, 'no more commitment')
  assert(t.lobby.findCommitment('sp1') !== null, 'the creator still holds the table')
  eq(t.lobby.leaveForProfile('sp2'), { status: 'not_participating' }, 'idempotent')
})

await check('[E4] Свара (2 играчи): напускането дава победа на другия; наградата се изплаща точно веднъж, повторни напускания и рестарт не плащат втори път', async () => {
  const t = await svaraTable(2)
  eq(t.lobby.leaveForProfile('sp2'), { status: 'left' }, 'forfeit by leaving')
  t.until((s) => s.phase === 'finished') // прозорецът „Покажи/Скрий“ на победителя изтича
  eq(t.state().phase, 'finished', 'the match is over')
  eq(t.state().winnerId, 'sp1', 'the opponent wins')
  const finance = t.finance()
  assert(finance?.status === 'paid' && finance?.winnerProfileId === 'sp1', `prize paid: ${JSON.stringify(finance)}`)
  const delta = t.coinDelta()
  const payouts = t.ledgerTypes().find((row) => row.t === 'svara_winner_payout')?.n
  eq(payouts, 1, 'exactly one payout row')
  for (const id of ['sp1', 'sp2']) t.lobby.leaveForProfile(id)
  t.lobby.leaveForProfile('sp1')
  t.clock.advance(60_000)
  eq(t.coinDelta(), delta, 'wallets unchanged by repeated leaves')
  eq(t.ledgerTypes().find((row) => row.t === 'svara_winner_payout')?.n, 1, 'still exactly one payout')
})

await check('[E5] Свара: участник без активна връзка (сокетът е затворен) също се освобождава; недостъпно лоби → retry_later (не „свободен“)', async () => {
  const t = await svaraTable(3)
  t.lobby.disconnect('sp3')
  eq(t.lobby.leaveForProfile('sp3'), { status: 'left' }, 'offline participant released')
  eq(t.state().status.sp3, 'exited', 'exited in the match')
  t.lobby.shutdown()
  const stopped = t.lobby.leaveForProfile('sp2')
  assert(stopped.status === 'retry_later', `a stopped lobby must not report the profile as free: ${JSON.stringify(stopped)}`)
})

// ─── Край ────────────────────────────────────────────────────────────────────
for (const close of svaraClosers) { try { close() } catch { /* already closed */ } }
for (const dir of svaraTempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* temp */ } }
await rm(penaltyTempDir, { recursive: true, force: true }).catch(() => undefined)

console.log(`\n${'═'.repeat(60)}\nPassed: ${passed}  Failed: ${failed}`)
if (failed > 0) process.exit(1)

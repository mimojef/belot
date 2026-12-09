/**
 * Етап 9Д.4Б — монотонен запис на стаите при Белот (active_room_snapshots) и
 * чистите функции на строгия commit (класификация на трайния ред, тристранно
 * сливане при потвърждение след замразяване). Без сървър; временна база.
 *
 *  [W1–W10] монотонен UPSERT по state_version: по-нова версия; остарял запис;
 *           същата версия само с присъствие / гласове / rebase при рестарт;
 *           противоречие със същата версия; реванш (нов мач); остарял snapshot
 *           не връща приключил мач; неактивен ред; премахване;
 *  [V1–V8]  classifyStoredRoomRow — записан / незаписан / неясен (финал: липсващ ред = неясно);
 *  [F1]     траен маркер за финала (9Д.4В) — само очакваната стая, state_version и мач;
 *  [G1–G4]  mergeConfirmedRoomCandidate — игрово състояние от кандидата,
 *           присъствие и турнирни банери от RAM.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createActiveRoomSnapshotStore, RoomSnapshotWriteRejectedError } from '../src/db/activeRoomSnapshotStore.js'
import { classifyStoredRoomRow, mergeConfirmedRoomCandidate } from '../src/game/belotRoomWriteGuard.js'
import { createServerRoom } from '../src/core/createServerRoom.js'
import type { ServerRoom } from '../src/core/serverTypes.js'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  try { await fn(); passed++; console.log(`  PASS ${label}`) } catch (error) { failed++; console.error(`  FAIL ${label}:`, error instanceof Error ? error.message : error) }
}
console.log('\nBelot room write guard (Етап 9Д.4Б)\n')

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = await mkdtemp(join(tmpdir(), 'pika-belot-9d4b-guard-'))
const dbFile = join(dir, 'guard.sqlite')
{
  const d = new DatabaseSync(dbFile)
  d.exec(await readFile(join(serverRoot, 'database/migrations/20260510_001_create_active_room_snapshots.sql'), 'utf8'))
  d.exec('CREATE TABLE tournament_matches (match_id TEXT PRIMARY KEY, status TEXT, room_id TEXT)') // само за подготвената заявка в store-а
  d.close()
}
const store = await createActiveRoomSnapshotStore(dbFile)
const raw = (roomId: string) => {
  const d = new DatabaseSync(dbFile)
  try { return d.prepare('SELECT state_version, snapshot_json, is_active FROM active_room_snapshots WHERE room_id = ?').get(roomId) as { state_version: number; snapshot_json: string; is_active: number } | undefined } finally { d.close() }
}

type Auth = Record<string, unknown>
function auth(hand: string[], phaseEnteredAt = 1_000, timerStartedAt = 1_000, phase = 'playing'): Auth {
  return { phase, phaseEnteredAt, timer: { startedAt: timerStartedAt, expiresAt: timerStartedAt + 15_000, durationMs: 15_000 }, hands: { bottom: hand }, score: { match: { A: 0, B: 0 } } }
}
function human(playerId: string, connectionId: string | null): Record<string, unknown> {
  return { kind: 'human', playerId, connectionId, isConnected: connectionId !== null, joinedAt: 1, lastSeenAt: 1, reconnectToken: `t-${playerId}`, permanentlyLeftAt: null, identity: { profileId: playerId, displayName: playerId } }
}
function makeRoom(roomId: string, stateVersion: number, authoritativeState: Auth | null, patch: Partial<ServerRoom> = {}): ServerRoom {
  const base = createServerRoom({ roomId })
  const seats = { ...base.seats, bottom: { ...base.seats.bottom, participant: human('p-south', 'c-1') as never }, top: { ...base.seats.top, participant: human('p-north', 'c-2') as never } }
  return { ...base, status: 'playing', seats, ...patch, game: { ...base.game, phase: 'playing' as never, stateVersion, authoritativeState: authoritativeState as never } }
}
function expectRejected(fn: () => void, reason: 'stale_version' | 'conflicting_same_version') {
  try { fn() } catch (error) {
    assert(error instanceof RoomSnapshotWriteRejectedError, `unexpected error ${String(error)}`)
    assert.equal(error.reason, reason)
    return
  }
  assert.fail('write was not rejected')
}

try {
  await check('[W1] new room row is inserted; readRoomRow returns state_version + JSON', () => {
    const r = makeRoom('w1', 5, auth(['7c']))
    store.upsertRoom(r)
    const row = store.readRoomRow('w1')
    assert(row !== null && row.stateVersion === 5 && row.snapshotJson === JSON.stringify(r))
  })

  await check('[W2] newer state_version (move) overwrites', () => {
    store.upsertRoom(makeRoom('w2', 5, auth(['7c', '8c'])))
    const next = makeRoom('w2', 6, auth(['8c']))
    store.upsertRoom(next)
    assert.equal(raw('w2')!.snapshot_json, JSON.stringify(next))
  })

  await check('[W3] stale state_version is rejected (stale_version), row unchanged', () => {
    const current = makeRoom('w3', 7, auth(['8c']))
    store.upsertRoom(current)
    expectRejected(() => store.upsertRoom(makeRoom('w3', 6, auth(['7c', '8c']))), 'stale_version')
    assert.equal(raw('w3')!.snapshot_json, JSON.stringify(current))
  })

  await check('[W4] same state_version with presence-only change (disconnect/reconnect/displacement) is written', () => {
    const a = auth(['7c'])
    store.upsertRoom(makeRoom('w4', 9, a))
    const presence = makeRoom('w4', 9, a)
    presence.seats.bottom = { ...presence.seats.bottom, participant: human('p-south', null) as never }
    store.upsertRoom(presence)
    assert.equal(raw('w4')!.snapshot_json, JSON.stringify(presence))
  })

  await check('[W5] same state_version with a different game state is rejected (conflicting_same_version), row unchanged', () => {
    const current = makeRoom('w5', 9, auth(['7c', '8c']))
    store.upsertRoom(current)
    expectRejected(() => store.upsertRoom(makeRoom('w5', 9, auth(['8c']))), 'conflicting_same_version')
    assert.equal(raw('w5')!.snapshot_json, JSON.stringify(current))
  })

  await check('[W6] restart rebase (same version, only phaseEnteredAt/timer changed) is written', () => {
    store.upsertRoom(makeRoom('w6', 11, auth(['7c'], 1_000, 1_000)))
    const rebased = makeRoom('w6', 11, auth(['7c'], 99_000, 99_000))
    store.upsertRoom(rebased)
    assert.equal(raw('w6')!.snapshot_json, JSON.stringify(rebased))
  })

  await check('[W7] replay: new match (higher version) written; the old match-ended snapshot cannot overwrite it', () => {
    const ended = makeRoom('w7', 40, auth([], 1_000, 1_000, 'match-ended'))
    store.upsertRoom(ended)
    const replay = makeRoom('w7', 42, auth(['9h'], 2_000, 2_000, 'cutting'))
    store.upsertRoom(replay)
    expectRejected(() => store.upsertRoom(ended), 'stale_version')
    assert.equal(raw('w7')!.snapshot_json, JSON.stringify(replay))
  })

  await check('[W8] a stale in-progress snapshot cannot overwrite the durable match-ended state', () => {
    const playing = makeRoom('w8', 30, auth(['7c']))
    store.upsertRoom(playing)
    const ended = makeRoom('w8', 31, auth([], 1_000, 1_000, 'match-ended'))
    store.upsertRoom(ended)
    expectRejected(() => store.upsertRoom(playing), 'stale_version')
    assert.equal(raw('w8')!.snapshot_json, JSON.stringify(ended))
  })

  await check('[W9] same version with only replay votes / updatedAt changed is written', () => {
    const a = auth([], 1_000, 1_000, 'match-ended')
    store.upsertRoom(makeRoom('w9', 50, a))
    const voted = makeRoom('w9', 50, a, { replayVotes: ['bottom'], updatedAt: 123 } as Partial<ServerRoom>)
    store.upsertRoom(voted)
    assert.equal(raw('w9')!.snapshot_json, JSON.stringify(voted))
  })

  await check('[W10] inactive legacy row is not protected; finished room removes the row', () => {
    store.upsertRoom(makeRoom('w10', 20, auth(['7c'])))
    const d = new DatabaseSync(dbFile); d.prepare("UPDATE active_room_snapshots SET is_active = 0 WHERE room_id = 'w10'").run(); d.close()
    const older = makeRoom('w10', 3, auth(['8c']))
    store.upsertRoom(older)
    assert(raw('w10')!.state_version === 3 && raw('w10')!.is_active === 1)
    store.upsertRoom({ ...older, status: 'finished' })
    assert.equal(raw('w10'), undefined)
  })

  const prev = makeRoom('v', 10, auth(['7c', '8c']))
  const cand = { ...prev, game: { ...prev.game, stateVersion: 11, authoritativeState: auth(['8c']) as never } } as ServerRoom
  const candJson = JSON.stringify(cand)
  await check('[V1] missing row → absent', () => assert.equal(classifyStoredRoomRow(null, cand, candJson, prev), 'absent'))
  await check('[V2] exact candidate stored → written', () => assert.equal(classifyStoredRoomRow({ stateVersion: 11, snapshotJson: candJson }, cand, candJson, prev), 'written'))
  await check('[V3] older stored version → absent', () => assert.equal(classifyStoredRoomRow({ stateVersion: 10, snapshotJson: JSON.stringify(prev) }, cand, candJson, prev), 'absent'))
  await check('[V4] same version but different content → unknown (contradiction)', () => assert.equal(classifyStoredRoomRow({ stateVersion: 11, snapshotJson: '{"x":1}' }, cand, candJson, prev), 'unknown'))
  await check('[V5] newer stored version → unknown', () => assert.equal(classifyStoredRoomRow({ stateVersion: 12, snapshotJson: '{}' }, cand, candJson, prev), 'unknown'))
  await check('[V6] same-version candidate (replay vote) not stored → absent', () => {
    const vote = { ...prev, replayVotes: ['bottom'] } as ServerRoom
    assert.equal(classifyStoredRoomRow({ stateVersion: 10, snapshotJson: JSON.stringify(prev) }, vote, JSON.stringify(vote), prev), 'absent')
  })

  await check('[V7] match final (→ finished) with an unclear result: MISSING row → unknown (not proof); row still at the previous version → absent; other row → unknown; the exact finished marker → written', () => {
    const fin = { ...cand, status: 'finished' } as ServerRoom
    const finJson = JSON.stringify(fin)
    assert.equal(classifyStoredRoomRow({ stateVersion: 11, snapshotJson: finJson, roomStatus: 'finished' }, fin, finJson, prev), 'written')
    assert.equal(classifyStoredRoomRow({ stateVersion: 11, snapshotJson: finJson, roomStatus: 'playing' }, fin, finJson, prev), 'unknown')
    assert.equal(classifyStoredRoomRow(null, fin, finJson, prev), 'unknown')
    assert.equal(classifyStoredRoomRow({ stateVersion: 10, snapshotJson: JSON.stringify(prev) }, fin, finJson, prev), 'absent')
    assert.equal(classifyStoredRoomRow({ stateVersion: 9, snapshotJson: '{}' }, fin, finJson, prev), 'unknown')
    assert.equal(classifyStoredRoomRow({ stateVersion: 12, snapshotJson: '{}' }, fin, finJson, prev), 'unknown')
  })
  await check('[V8] action in an already finished match (vote/leave): row already removed → written (nothing to store)', () => {
    const ended = { ...prev, status: 'finished' } as ServerRoom
    const vote = { ...ended, replayVotes: ['bottom'] } as ServerRoom
    assert.equal(classifyStoredRoomRow(null, vote, JSON.stringify(vote), ended), 'written')
  })
  await check('[F1] final marker (9Д.4В): exact candidate stored as finished → written; mismatching state_version/match → 0 rows, row kept', () => {
    const r = makeRoom('f1', 5, auth(['7c']))
    const room = { ...r, game: { ...r.game, startedAt: 111 } } as ServerRoom
    store.upsertRoom(room)
    const fin = { ...room, status: 'finished', game: { ...room.game, stateVersion: 6 } } as ServerRoom
    const finJson = JSON.stringify(fin)
    assert.equal(store.finalizeMatch(fin, finJson, 4, 111), 0)
    assert.equal(store.finalizeMatch(fin, finJson, 5, 222), 0)
    assert.equal(raw('f1')!.state_version, 5)
    assert.equal(store.finalizeMatch(fin, finJson, 5, 111), 1)
    const row = store.readRoomRow('f1')!
    assert.equal(classifyStoredRoomRow(row, fin, finJson, room), 'written')
    assert.equal(store.finalizeMatch(fin, finJson, 5, 111), 0, 'a repeated final is not a second confirmation')
  })
  await check('[G1] unchanged RAM → the candidate itself (same reference)', () => {
    assert.equal(mergeConfirmedRoomCandidate(cand, prev, prev), cand)
  })
  await check('[G2] presence changed while frozen: game from the candidate, connection from RAM', () => {
    const current = { ...prev, seats: { ...prev.seats, top: { ...prev.seats.top, participant: human('p-north', 'c-9') as never } } }
    const merged = mergeConfirmedRoomCandidate(cand, prev, current)
    assert.equal(merged.game, cand.game)
    assert.equal((merged.seats.top.participant as { connectionId: string }).connectionId, 'c-9')
  })
  await check('[G3] leave candidate + RAM disconnect of the same seat: candidate fields win, untouched RAM fields kept', () => {
    const leave = { ...cand, seats: { ...cand.seats, bottom: { ...cand.seats.bottom, participant: { ...human('p-south', null), permanentlyLeftAt: 5, reconnectToken: null } as never } } }
    const current = { ...prev, seats: { ...prev.seats, bottom: { ...prev.seats.bottom, participant: { ...human('p-south', null), lastSeenAt: 77 } as never } } }
    const merged = mergeConfirmedRoomCandidate(leave, prev, current)
    const p = merged.seats.bottom.participant as unknown as Record<string, unknown>
    assert(p.permanentlyLeftAt === 5 && p.reconnectToken === null && p.connectionId === null && p.lastSeenAt === 77, JSON.stringify(p))
  })
  await check('[G4] tournament banner refresh in RAM is kept; candidate game state applied', () => {
    const current = { ...prev, config: { ...prev.config, tournamentBanners: [] } } as ServerRoom
    const merged = mergeConfirmedRoomCandidate(cand, prev, current)
    assert(merged.config === current.config && merged.game === cand.game)
  })
} finally {
  store.close()
  await rm(dir, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

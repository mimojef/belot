/**
 * checkTableInviteAdapterStage5B — Етап 5Б на Домино: заключени маси и покани (подготовка за 5В) върху РЕАЛНАТА общa услуга за покани (createTableInviteService).
 * Отделен скрипт: реалната услуга въвлича общи файлове на сървъра в програмата на TypeScript, а строгата проверка на Домино (виж handoff-а в docs/domino-architecture.md) остава чиста.
 *
 *   [1] Адаптер върху хранилището → услугата за покани: покана → приемане (само право, не сяда) → сядане; собствени права след обновяване; премахнатият не се кани; отключена/пълна/започнала/изтекла маса отказва; таван на правата
 *
 * Пускане: npm run check:domino-table-invites-stage5b (от папка server). Без база, без мрежа, без реален часовник.
 */
import { strict as assert } from 'node:assert'
import { createTableInviteService, type TableInviteGameAdapter } from '../src/tables/tableInviteService.js'
import { DOMINO_GAME_ID, toDominoTableInviteView, type DominoRoomFailure } from '../src/games/domino/tables/index.js'
import { C, P, create, join, makeCtx, memberIds } from './dominoTablesTestRig.js'

const startedAt = Date.now()
let passedChecks = 0
let failedChecks = 0
let assertions = 0

async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const checkStartedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - checkStartedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

function eq(actual: unknown, expected: unknown, message?: string): void {
  assertions += 1
  assert.deepStrictEqual(actual, expected, message)
}

function ok(condition: unknown, message = 'assertion'): void {
  assertions += 1
  assert.ok(condition, message)
}

function good<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  assertions += 1
  assert.ok(result.ok === true, `expected success, got ${JSON.stringify(result)}`)
  return result as Extract<T, { ok: true }>
}

function bad(result: { ok: boolean }, code: string): DominoRoomFailure {
  assertions += 1
  const failure = result as DominoRoomFailure
  assert.ok(failure.ok === false, `expected refusal ${code}, got success`)
  assert.equal(failure.code, code, `expected ${code}, got ${failure.code}`)
  return failure
}

// ── [14] Заключени маси и покани ────────────────────────────────────────────

await check('[1] адаптер върху хранилището + РЕАЛНАТА услуга за покани; премахнатият не се кани; изтекла/започнала маса отказва; таван на правата', () => {
  const ctx = makeCtx()
  type Out = { to: string; message: Record<string, unknown> }
  const toProfiles: Out[] = []
  const toConnections: Out[] = []
  const adapter: TableInviteGameAdapter = {
    gameId: DOMINO_GAME_ID,
    findSeatedTable: (connectionId) => { const room = ctx.store.getRoomByConnectionId(connectionId); return room === null ? null : toDominoTableInviteView(room) },
    getTable: (tableId) => { const room = ctx.store.getRoomById(tableId); return room === null ? null : toDominoTableInviteView(room) },
    authorize: (tableId, profileId) => ctx.store.authorizeProfile(tableId, profileId),
    listTables: () => ctx.store.listRooms().map(toDominoTableInviteView),
  }
  let ids = 0
  const service = createTableInviteService({
    adapters: [adapter],
    areFriends: () => true,
    isBlockedEitherWay: () => false,
    getPublicProfile: (profileId) => ({ displayName: profileId, avatarUrl: null }),
    sendToProfile: (profileId, message) => { toProfiles.push({ to: profileId, message: message as unknown as Record<string, unknown> }) },
    sendToConnection: (connectionId, message) => { toConnections.push({ to: connectionId, message: message as unknown as Record<string, unknown> }) },
    now: ctx.clock.now,
    schedule: ctx.clock.schedule,
    createId: () => `inv${(ids += 1)}`,
  })
  const lastTo = (list: Out[], to: string, type: string): Record<string, unknown> | undefined => [...list].reverse().find((item) => item.to === to && item.message.type === type)?.message
  const inviteTo = (profile: number, tableId: string, targets: number[]) => service.invite(C(profile), P(profile), { gameId: DOMINO_GAME_ID, tableId, toProfileIds: targets.map(P) })
  const respond = (profile: number, inviteId: string, accept: boolean) => service.respond(C(profile), P(profile), { gameId: DOMINO_GAME_ID, inviteId, accept })

  const t = good(create(ctx, 1, { capacity: 4, startMode: 'manual', locked: true })).room.id
  inviteTo(1, t, [2, 3])
  const result = lastTo(toConnections, C(1), 'table_invite_result') as { sent: Array<{ inviteId: string; toProfileId: string }>; rejected: unknown[] }
  eq([result.sent.map((item) => item.toProfileId), result.rejected], [[P(2), P(3)], []])
  const inviteOf = (profile: number): string => result.sent.find((item) => item.toProfileId === P(profile))!.inviteId
  // Без приета покана заключената маса не пуска; приемането САМО дава право (не сяда).
  bad(join(ctx, t, 2), 'domino_room_locked')
  respond(2, inviteOf(2), true)
  ok(lastTo(toConnections, C(2), 'table_invite_accept_confirmed') !== undefined && lastTo(toProfiles, P(1), 'table_invite_accepted') !== undefined)
  eq(memberIds(ctx.store.getRoomById(t)), [P(1)], 'accepting does not seat')
  eq(ctx.store.getRoomById(t)?.authorizedProfileIds, [P(1), P(2)])
  // Собствените права за сядане след обновяване: масата е в списъка на p2, докато не седне.
  service.state(C(2), P(2), { gameId: DOMINO_GAME_ID })
  eq((lastTo(toConnections, C(2), 'table_invite_state') as { authorizedTableIds: string[] }).authorizedTableIds, [t])
  good(join(ctx, t, 2))
  service.state(C(2), P(2), { gameId: DOMINO_GAME_ID })
  eq((lastTo(toConnections, C(2), 'table_invite_state') as { authorizedTableIds: string[]; tableId: string }).authorizedTableIds, [], 'a seated profile no longer lists the table as an invitation')
  // Втората покана: приета, седнал; после премахнат от създателя.
  respond(3, inviteOf(3), true)
  good(join(ctx, t, 3))
  good(ctx.store.kickMember(C(1), P(3)))
  bad(join(ctx, t, 3), 'domino_room_removed')
  inviteTo(1, t, [3])
  const again = lastTo(toConnections, C(1), 'table_invite_result') as { sent: unknown[]; rejected: Array<{ toProfileId: string; code: string }> }
  eq([again.sent.length, again.rejected], [0, [{ toProfileId: P(3), code: 'invalid_target' }]], 'the removed profile cannot be invited back to THIS table')
  eq(toDominoTableInviteView(ctx.store.getRoomById(t)!).removedProfileIds, [P(3)])
  // Покана до вече седнал и до непознат: същите откази като в другите игри.
  inviteTo(1, t, [2])
  eq((lastTo(toConnections, C(1), 'table_invite_result') as { rejected: Array<{ code: string }> }).rejected.map((item) => item.code), ['already_seated'])
  // Само седнал участник кани; чужда маса → not_seated.
  inviteTo(9, t, [4])
  eq((lastTo(toConnections, C(9), 'table_invite_error') as { code: string }).code, 'not_seated')
  // Отключена маса не поддържа покани; започнала маса не приема.
  const open = good(create(ctx, 5, { capacity: 2 })).room.id
  inviteTo(5, open, [6])
  eq((lastTo(toConnections, C(5), 'table_invite_error') as { code: string }).code, 'table_not_locked')
  const small = good(create(ctx, 7, { capacity: 2, locked: true })).room.id
  inviteTo(7, small, [8, 10])
  const smallResult = lastTo(toConnections, C(7), 'table_invite_result') as { sent: Array<{ inviteId: string; toProfileId: string }> }
  respond(8, smallResult.sent[0]!.inviteId, true)
  good(join(ctx, small, 8))
  inviteTo(7, small, [11])
  eq((lastTo(toConnections, C(7), 'table_invite_error') as { code: string }).code, 'table_full')
  const claim = good(ctx.store.startRoom(C(7))).start
  inviteTo(7, small, [11])
  eq((lastTo(toConnections, C(7), 'table_invite_error') as { code: string }).code, 'table_not_waiting', 'a started table is not waiting')
  // Висяща покана към започнала маса не дава право (масата не е чакаща).
  respond(10, smallResult.sent[1]!.inviteId, true)
  eq((lastTo(toConnections, C(10), 'table_invite_error') as { code: string }).code, 'table_unavailable')
  good(ctx.store.abortStart(small, claim.claimId))
  // Изтичане на масата: висяща покана → table_unavailable, без право.
  const timed = good(create(ctx, 12, { capacity: 4, locked: true, waitMinutes: 5 })).room.id
  inviteTo(12, timed, [13])
  const timedInvite = (lastTo(toConnections, C(12), 'table_invite_result') as { sent: Array<{ inviteId: string }> }).sent[0]!.inviteId
  ctx.clock.advance(5 * 60_000)
  respond(13, timedInvite, true)
  ok(['table_unavailable', 'invite_not_found'].includes((lastTo(toConnections, C(13), 'table_invite_error') as { code: string }).code), 'an expired table gives no right')
  eq(ctx.store.getRoomById(timed), null)
  // Състезание за последното място след покана: две приети покани, едно място → печели първото сядане.
  const duel = good(create(ctx, 20, { capacity: 2, locked: true })).room.id
  inviteTo(20, duel, [21, 22])
  const duelInvites = (lastTo(toConnections, C(20), 'table_invite_result') as { sent: Array<{ inviteId: string }> }).sent
  respond(21, duelInvites[0]!.inviteId, true)
  respond(22, duelInvites[1]!.inviteId, true)
  eq(ctx.store.getRoomById(duel)?.authorizedProfileIds, [P(20), P(21), P(22)], 'both have the right')
  good(join(ctx, duel, 22))
  bad(join(ctx, duel, 21), 'domino_room_full')
  eq(memberIds(ctx.store.getRoomById(duel)), [P(20), P(22)])
  // Таванът на правата за сядане (като Свара): над него authorize е false и масата не се променя.
  const capped = makeCtx({ limits: { maxAuthorizedProfiles: 3 } })
  const ct = good(create(capped, 1, { capacity: 4, locked: true })).room.id
  eq([capped.store.authorizeProfile(ct, P(2)), capped.store.authorizeProfile(ct, P(3)), capped.store.authorizeProfile(ct, P(4)), capped.store.authorizeProfile(ct, P(2))], [true, true, false, true], 'at the cap a new right is refused; an existing one stays idempotent')
  eq(capped.store.authorizeProfile('missing', P(2)), false)
  eq(capped.store.authorizeProfile(ct, ''), false)
})

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino table invites Stage 5B (check:domino-table-invites-stage5b): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1

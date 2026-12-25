/**
 * checkTableStartVoiceStage5D — Етап 5Д на Домино: старт, край на мача и възстановяване върху РЕАЛНАТА обща гласова услуга (voiceChatService + истинска временна SQLite база с всички миграции + fake Twirp сървър)
 * заедно с РЕАЛНОТО лоби, РЕАЛНОТО хранилище на масите и РЕАЛНИЯ модул на мачовете (оркестратор, runtime, хранилище на мачовете върху СЪЩИЯ файл, възстановяване, спиране) с фалшиво време.
 * Изолирана конструкция: схемата на Домино се прилага САМО във временната база; шевът за платени мачове е отворен САМО тук (production не го подава никъде).
 *
 *   [S1] чакалня → мач: СЪЩАТА гласова маса, без второ резервиране и без прекъсване (същият clientInstanceId, токен)
 *   [S2] между рундовете масата остава; край на мача — автоматично освобождаване точно веднъж; след края няма достъп
 *   [S3] общ лимит: активният мач пази слота си; изчерпан капацитет отказва нова маса; краят връща слота
 *   [S4] срив между записания краен резултат и освобождаването: общото boot() освобождава масата точно веднъж; резултатът остава
 *   [S5] срив между доказания COMMIT на мача и обвързването на гласа („waiting“ ред при жив мач): масата оцелява, играчите се връщат
 *   [S6] рестарт: жив мач, чакаща маса и приключил мач заедно; кой оцелява; членствата; край на възстановения мач
 *   [S7] напуснал мача губи гласа; смяна на „VIP ограничения за общуване“ в мач: само publish, без изваждане
 *
 * Пускане: npm run check:domino-start-voice-stage5d (от папка server). ~30 s: временни бази + локален fake LiveKit; без мрежа извън 127.0.0.1.
 */
import { strict as assert } from 'node:assert'
import { isSql, sqliteError, E_BUSY, E_IOERR_FSYNC, SNAPSHOT_SELECT } from './dominoTestFaultDb.js'
import { createVoiceWorld, disposeVoiceHarness, freshVoiceDatabase, startFakeLiveKit, type FakeLiveKit, type VoiceWorld } from './tableVoiceTestHarness.js'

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
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }
function eq(actual: unknown, expected: unknown, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }

const COMMIT = /^COMMIT/
const fake: FakeLiveKit = await startFakeLiveKit()

/** Нов свят върху НОВА временна база с модула на мачовете. */
async function scenario(options: { boot?: boolean } = {}) {
  fake.reset()
  const db = await freshVoiceDatabase()
  const world = await createVoiceWorld({ db, fake, match: {}, ...options })
  const profiles = Object.fromEntries(['A', 'B', 'C', 'D', 'E', 'F'].map((name) => [name, db.seedProfile(name)])) as Record<'A' | 'B' | 'C' | 'D' | 'E' | 'F', string>
  world.match!.boot()
  return { w: world, db, ...profiles }
}
type Scene = Awaited<ReturnType<typeof scenario>>

const releaseReason = (s: { db: { raw: { prepare: (sql: string) => { get: (...p: string[]) => unknown } } } }, voiceTableId: string): string | null =>
  (s.db.raw.prepare('SELECT release_reason AS r FROM voice_tables WHERE voice_table_id = ?').get(voiceTableId) as { r: string | null } | undefined)?.r ?? null

/** Създава автоматична маса с глас (2 места) и я запълва: A създава, B сяда; връща данните и мача (стартиран от оркестратора). */
function startPair(s: Scene, w: VoiceWorld, creator: string, joiner: string, tags: [string, string], extra: Record<string, unknown> = {}): { roomId: string; voiceTableId: string; matchId: string; connections: [string, string] } {
  const a = w.connect(creator, tags[0])
  const from = w.lobbyFrames.length
  w.create(a, { capacity: 2, startMode: 'auto', turnSeconds: 5, voiceEnabled: true, ...extra })
  const update = w.lobbyAfter(from, a, 'domino_room_updated')
  assert.ok(update !== undefined && typeof update.voiceTableId === 'string', `the voice room was created: ${JSON.stringify(w.lobbyFrames.slice(from).map((frame) => frame.message))}`)
  const b = w.connect(joiner, tags[1])
  w.join(b, update.room.id as string)
  const left = w.lobbyAfter(from, a, 'domino_room_left')
  assert.ok(left !== undefined && left.reason === 'started' && typeof left.matchId === 'string', `the match started: ${JSON.stringify(w.lobbyFrames.slice(from).map((frame) => frame.message))}`)
  void s
  return { roomId: update.room.id as string, voiceTableId: update.voiceTableId as string, matchId: left.matchId as string, connections: [a, b] }
}

// ═══ [S1] ═════════════════════════════════════════════════════════════════

await check('[S1] чакалня → мач: СЪЩАТА гласова маса без второ резервиране и без прекъсване (същият clientInstanceId; токенът продължава)', async () => {
  const s = await scenario()
  const { w } = s
  w.vip.add(s.A); w.communicationOpen.add(s.B)
  const a = w.connect(s.A, 'cA')
  const from = w.lobbyFrames.length
  w.create(a, { capacity: 2, startMode: 'auto', turnSeconds: 5, voiceEnabled: true })
  const room = w.lobbyAfter(from, a, 'domino_room_updated')
  const voiceTableId = room.voiceTableId as string
  const roomId = room.room.id as string
  const b = w.connect(s.B, 'cB')
  // Преди старта: страниците на двамата са в гласа на ЧАКАЩАТА маса (B седне → после присъствие).
  w.join(b, roomId)
  // (авто старт: B запълва масата → мачът започва в същата стъпка; затова присъствието след това е на същата маса)
  const left = w.lobbyAfter(from, a, 'domino_room_left')
  const matchId = left.matchId as string
  eq([left.reason, w.lobbyAfter(from, b, 'domino_room_left')?.matchId], ['started', matchId], 'both participants were told which match they moved to')
  const row = w.tableRow(voiceTableId)
  eq([row?.phase, row?.serverRoomId, row?.status], ['in_game', matchId, 'active'], 'the SAME voice table is now the match’s')
  eq([w.allTables(), w.counts.reserve, w.counts.ended.get(voiceTableId), w.counts.matchStarted.get(voiceTableId), w.counts.abort.get(voiceTableId)], [1, 1, undefined, 1, undefined], 'one reservation, no release, one hand-over')
  eq([w.match!.info(matchId)?.lifecycle, w.lobby.store.stats().rooms], ['active', 0])
  const presenceA = w.presence(a, s.A, voiceTableId, 'ci-A-page')
  ok(presenceA?.ok === true, `A is in the match voice: ${JSON.stringify(presenceA)}`)
  ok(w.presence(b, s.B, voiceTableId, 'ci-B-page')?.ok === true, 'B too')
  const token = await w.token(s.A, voiceTableId, 'ci-A-page')
  eq(token.status, 200, 'a token is issued for the match table')
  eq(w.voice.describeSpeakPreview(voiceTableId, s.A)?.canSpeak, true, 'the VIP creator can speak')
  eq(w.voice.describeSpeakPreview(voiceTableId, s.B)?.canSpeak, true, 'the unrestricted player can speak (temporary right, nothing persisted)')
  eq(w.entitledAt(voiceTableId, s.B) ?? null, null, 'the temporary right was not recorded as acquired')
  eq(w.errors, [])
  w.dispose()
})

// ═══ [S2] ═════════════════════════════════════════════════════════════════

await check('[S2] между рундовете масата остава; край на мача — автоматично освобождаване точно веднъж; след края няма достъп', async () => {
  const s = await scenario()
  const { w } = s
  w.vip.add(s.A); w.communicationOpen.add(s.B)
  const pair = startPair(s, w, s.A, s.B, ['cA', 'cB'])
  ok(w.match!.playUntilPhase(pair.matchId, 'round-pause'), 'the match reaches the pause between rounds')
  eq([w.tableRow(pair.voiceTableId)?.status, w.counts.matchRemoved.get(pair.voiceTableId)], ['active', undefined], 'between rounds the voice table stays')
  ok(w.presence('cA', s.A, pair.voiceTableId, 'ci-A')?.ok === true, 'and people are still in it')
  w.match!.playToEnd(pair.matchId)
  eq([w.tableRow(pair.voiceTableId)?.status, releaseReason(s, pair.voiceTableId), w.counts.matchRemoved.get(pair.voiceTableId)], ['released', 'server_room_removed', 1], 'released automatically, once')
  eq([w.activeDominoTables(), w.comm.stats()], [0, { reserved: 0, waiting: 0, matches: 0, finishedMatches: 0, matchIndex: 0, pendingReleases: 0, views: 0 }])
  const after = w.presence('cA', s.A, pair.voiceTableId, 'ci-A')
  ok(after?.ok !== true, `no voice access after the end: ${JSON.stringify(after)}`)
  eq((await w.token(s.A, pair.voiceTableId, 'ci-A')).status === 200, false, 'no token after the end')
  // Още една проверка на самото известие: повтореният край не освобождава втори път.
  const orchestrator = w.match!.module.parts().orchestrator!
  const info = w.match!.info(pair.matchId)!
  orchestrator.onNotification({ kind: 'match-finished', matchId: pair.matchId, instance: info.instance, revision: info.revision, result: info.result! })
  eq(w.counts.matchRemoved.get(pair.voiceTableId), 1, 'a repeated end notification does not release again')
  eq(w.errors, [])
  w.dispose()
})

// ═══ [S3] ═════════════════════════════════════════════════════════════════

await check('[S3] общ лимит: активният мач пази слота си; изчерпан капацитет отказва нова маса (и от други игри); краят връща слота', async () => {
  const s = await scenario()
  const { w } = s
  w.vip.add(s.A); w.vip.add(s.C); w.communicationOpen.add(s.B)
  ok(s.db.voiceStore.setMaxTables(1, { profileId: null }).ok, 'max_tables = 1')
  const pair = startPair(s, w, s.A, s.B, ['cA', 'cB'])
  eq([w.activeDominoTables(), w.counts.reserve], [1, 1], 'the hand-over did not take a second slot')
  const c = w.connect(s.C, 'cC')
  w.create(c, { capacity: 2, voiceEnabled: true })
  eq([w.lastLobby(c, 'domino_error').code, w.lastLobby(c, 'domino_error').voiceCode], ['domino_room_voice_unavailable', 'voice_chat_capacity_reached'])
  const svara = w.voice.reserveVoiceTable({ gameId: 'svara', profileId: s.C, isFullAdmin: false })
  ok(!svara.ok && svara.code === 'voice_chat_capacity_reached', 'another game is refused while the Domino match holds the slot')
  w.match!.playToEnd(pair.matchId)
  eq(w.activeDominoTables(), 0)
  const again = w.voice.reserveVoiceTable({ gameId: 'svara', profileId: s.C, isFullAdmin: false })
  ok(again.ok, 'the slot is back after the match')
  eq(w.errors, [])
  w.dispose()
})

// ═══ [S4] ═════════════════════════════════════════════════════════════════

await check('[S4] срив между записания краен резултат и освобождаването: общото boot() освобождава масата точно веднъж; резултатът остава', async () => {
  const s = await scenario()
  const { w } = s
  w.vip.add(s.A); w.communicationOpen.add(s.B)
  const pair = startPair(s, w, s.A, s.B, ['cA', 'cB'])
  const orchestrator = w.match!.module.parts().orchestrator!
  const original = orchestrator.onNotification
  orchestrator.onNotification = (note) => { if (note.kind !== 'match-finished') original(note) } // процесът умира, преди да чуе края
  w.match!.playToEnd(pair.matchId)
  eq(w.tableRow(pair.voiceTableId)?.status, 'active', 'the final result is durable; the voice table is not released yet')
  const result = w.match!.store.getMatchResult(pair.matchId)
  ok(result.status === 'ok' && result.value !== null, 'the final result is stored')
  w.match!.crash()
  w.dispose()
  const restarted = await createVoiceWorld({ db: s.db, fake, match: {} })
  restarted.match!.boot()
  eq([restarted.tableRow(pair.voiceTableId)?.status, releaseReason(s, pair.voiceTableId)], ['released', 'boot_server_room_missing'], 'a finished match is not restored; the common boot released its table')
  eq([restarted.activeDominoTables(), restarted.match!.module.describe().recovery?.total, restarted.comm.stats().matches], [0, 0, 0])
  const stored = restarted.match!.store.getMatchResult(pair.matchId)
  eq(stored.status === 'ok' ? stored.value?.matchId : null, pair.matchId, 'the result survived')
  const unseen = restarted.match!.store.findUnseenResults(s.A)
  eq(unseen.status === 'ok' ? unseen.value.length : -1, 1, 'the player can still be shown the result')
  eq(restarted.errors, [])
  restarted.dispose()
})

// ═══ [S5] ═════════════════════════════════════════════════════════════════

await check('[S5] срив между доказания COMMIT на мача и обвързването на гласа: масата оцелява, играчите се връщат; без второ резервиране', async () => {
  const s = await scenario()
  const { w } = s
  w.vip.add(s.A); w.communicationOpen.add(s.B)
  // Неясен COMMIT, който е записан, но непроверим → претенцията се държи, гласовият ред е още „waiting“.
  w.match!.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
  w.match!.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
  const a = w.connect(s.A, 'cA')
  const from = w.lobbyFrames.length
  w.create(a, { capacity: 2, startMode: 'auto', turnSeconds: 5, voiceEnabled: true })
  const room = w.lobbyAfter(from, a, 'domino_room_updated')
  const voiceTableId = room.voiceTableId as string
  const b = w.connect(s.B, 'cB')
  w.join(b, room.room.id as string)
  const held = w.lobby.store.getRoomById(room.room.id as string)!
  eq([held.startState, w.tableRow(voiceTableId)?.phase], ['held', 'waiting'], 'the match is durable, the voice row is still the waiting room’s')
  const matchId = held.startMatchId!
  w.match!.crash()
  w.dispose()
  const restarted = await createVoiceWorld({ db: s.db, fake, match: {} })
  eq([restarted.tableRow(voiceTableId)?.status, restarted.tableRow(voiceTableId)?.phase, restarted.tableRow(voiceTableId)?.serverRoomId], ['active', 'in_game', matchId], 'the live match keeps its voice table (re-bound to the match before the common boot)')
  restarted.match!.boot()
  eq([restarted.match!.info(matchId)?.lifecycle, restarted.allTables(), restarted.activeDominoTables()], ['active', 1, 1], 'no second reservation; one match; one table')
  const back = restarted.connect(s.B, 'cB-after')
  restarted.communicationOpen.add(s.B)
  ok(restarted.presence(back, s.B, voiceTableId, 'ci-after')?.ok === true, 'the player comes back to the same voice table')
  restarted.match!.playToEnd(matchId)
  eq([restarted.tableRow(voiceTableId)?.status, releaseReason(s, voiceTableId)], ['released', 'server_room_removed'], 'and the end releases it')
  eq(restarted.errors, [])
  restarted.dispose()
})

// ═══ [S6] ═════════════════════════════════════════════════════════════════

await check('[S6] рестарт: жив мач, чакаща маса и приключил мач заедно — кой оцелява; членствата; край на възстановения мач', async () => {
  const s = await scenario()
  const { w } = s
  for (const id of [s.A, s.C, s.E]) w.vip.add(id)
  for (const id of [s.B, s.D, s.F]) w.communicationOpen.add(id)
  const live = startPair(s, w, s.A, s.B, ['cA', 'cB'])
  const finished = startPair(s, w, s.C, s.D, ['cC', 'cD'])
  const orchestrator = w.match!.module.parts().orchestrator!
  const original = orchestrator.onNotification
  // Само приключилият мач „губи“ известието за края.
  orchestrator.onNotification = (note) => { if (note.kind === 'match-finished' && note.matchId === finished.matchId) return; original(note) }
  w.match!.playToEnd(finished.matchId)
  const waitingConnection = w.connect(s.E, 'cE')
  const from = w.lobbyFrames.length
  w.create(waitingConnection, { capacity: 4, voiceEnabled: true })
  const waitingTable = w.lobbyAfter(from, waitingConnection, 'domino_room_updated').voiceTableId as string
  eq([w.tableRow(live.voiceTableId)?.status, w.tableRow(finished.voiceTableId)?.status, w.tableRow(waitingTable)?.status], ['active', 'active', 'active'])
  w.match!.crash()
  w.dispose()
  const restarted = await createVoiceWorld({ db: s.db, fake, match: {} })
  eq([restarted.tableRow(live.voiceTableId)?.status, restarted.tableRow(finished.voiceTableId)?.status, restarted.tableRow(waitingTable)?.status],
    ['active', 'released', 'released'], 'the live match keeps its table; the finished match and the lost waiting room release theirs')
  eq([releaseReason(s, finished.voiceTableId), releaseReason(s, waitingTable)], ['boot_server_room_missing', 'boot_waiting_room_lost'])
  ok(restarted.voice.describeSpeakPreview(live.voiceTableId, s.A) !== null && restarted.voice.describeSpeakPreview(live.voiceTableId, s.B) !== null, 'the memberships of the live match are restored')
  restarted.match!.boot()
  eq([restarted.match!.info(live.matchId)?.lifecycle, restarted.activeDominoTables()], ['active', 1])
  const back = restarted.connect(s.A, 'cA-after')
  ok(restarted.presence(back, s.A, live.voiceTableId, 'ci-A-after')?.ok === true, 'a player of the restored match returns to the same table')
  restarted.match!.playToEnd(live.matchId)
  eq([restarted.tableRow(live.voiceTableId)?.status, releaseReason(s, live.voiceTableId), restarted.activeDominoTables()], ['released', 'server_room_removed', 0], 'the restored match releases its table at the end — exactly once')
  eq(restarted.errors, [])
  restarted.dispose()
})

// ═══ [S7] ═════════════════════════════════════════════════════════════════

await check('[S7] напуснал мача губи гласа; смяна на „VIP ограничения за общуване“ в мач: само publish, без изваждане от мача', async () => {
  const s = await scenario()
  const { w } = s
  w.vip.add(s.A)
  for (const id of [s.B, s.C, s.D]) w.communicationOpen.add(id)
  const connections = [w.connect(s.A, 'cA'), w.connect(s.B, 'cB'), w.connect(s.C, 'cC'), w.connect(s.D, 'cD')]
  const from = w.lobbyFrames.length
  w.create(connections[0]!, { capacity: 4, startMode: 'auto', turnSeconds: 5, voiceEnabled: true })
  const room = w.lobbyAfter(from, connections[0]!, 'domino_room_updated')
  const voiceTableId = room.voiceTableId as string
  for (const connection of connections.slice(1)) w.join(connection, room.room.id as string)
  const matchId = w.lobbyAfter(from, connections[0]!, 'domino_room_left').matchId as string
  for (const [index, profileId] of [s.A, s.B, s.C, s.D].entries()) ok(w.presence(connections[index]!, profileId, voiceTableId, `ci-${index}`)?.ok === true, `player ${index} is in the match voice`)
  // C напуска мача.
  const leaveFrom = w.sent.length
  const runtime = w.match!.module.parts().runtime!
  eq(runtime.submitClientCommand(matchId, s.C, { type: 'leave', matchId, playerId: s.C }).status, 'accepted')
  eq(w.voiceTo('cC', 'voice_access_ended', leaveFrom).at(-1)?.reason, 'left_table', 'a voluntary leaver loses the voice')
  eq([w.voice.describeSpeakPreview(voiceTableId, s.C), w.presence('cC', s.C, voiceTableId, 'ci-C2')?.ok], [null, false])
  ok(w.voice.describeSpeakPreview(voiceTableId, s.D) !== null, 'the others keep it')
  // „VIP ограничения за общуване“ се възстановяват по време на мача: губи се само говоренето на тези без VIP/право; мачът продължава и никой не е изваден.
  w.communicationOpen.clear()
  const policyFrom = w.sent.length
  w.voice.onCommunicationPolicyChanged()
  eq(w.voice.describeSpeakPreview(voiceTableId, s.D)?.canSpeak, false, 'D can no longer speak')
  eq(w.voice.describeSpeakPreview(voiceTableId, s.A)?.canSpeak, true, 'the VIP still can')
  ok(w.voice.describeSpeakPreview(voiceTableId, s.D) !== null, 'D still listens (not removed)')
  eq(w.voiceTo('cD', 'voice_access_ended', policyFrom), [], 'nobody was thrown out of the voice')
  eq([w.match!.info(matchId)?.lifecycle, w.lobbyAfter(from, connections[3]!, 'domino_error')], ['active', undefined], 'the match is untouched by the policy change')
  w.match!.playToEnd(matchId)
  eq([w.tableRow(voiceTableId)?.status, w.counts.matchRemoved.get(voiceTableId)], ['released', 1])
  eq(w.errors, [])
  w.dispose()
})

await fake.close()
await disposeVoiceHarness()
console.log(`\n${passedChecks} passed, ${failedChecks} failed, ${assertions} assertions, ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)
process.exit(failedChecks > 0 ? 1 : 0)

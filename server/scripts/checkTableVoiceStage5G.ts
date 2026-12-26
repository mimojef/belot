/**
 * checkTableVoiceStage5G — Етап 5Г на Домино: гласови маси върху РЕАЛНАТА обща гласова услуга (voiceChatService + истинска временна SQLite база с всички миграции + истинския LiveKit API клиент срещу локален
 * fake Twirp сървър) и РЕАЛНИТЕ лоби, хранилище на масите и комуникационен слой на Домино. Изолирана конструкция: шевът за платени мачове е отворен САМО тук; продукционната преграда се проверява отделно ([V9]).
 *
 *   [V1] общ лимит с другите игри: пълен лимит отказва Домино (voiceCode), без стая и без ред; Домино заема слота и отказва другите игри; разбивка по игра в админ изгледа; освобождаването го връща
 *   [V2] „VIP ограничения за общуване“ × роли × режими: създаване (VIP/обикновен/админ/баннат; ВКЛ./ИЗКЛ.; public/admin_only/off/авариен стоп); опцията ⇔ реалното създаване
 *   [V3] временното право не е трайно: обикновен профил създава и говори при ИЗКЛ.; няма запис на право; при ВКЛ. губи само publish (една ротация), остава на масата; VIP и придобитото не се пипат
 *   [V4] поканата за микрофона: изгледът към седнал носи voiceTableId и решението за говорене; списъкът и външните — не; решението се обновява при смяна на политиката; presence само за седнал и от неговата връзка
 *   [V5] освобождаване ТОЧНО веднъж: напускане, премахване, изход на създателя, изтичане, неуспешно създаване, повторени команди, изключен режим на гласа
 *   [V6] защити: изместена връзка, затворена връзка и връщане, мут (приоритет над VIP и над временното право), бан, отнет достъп до Домино
 *   [V7] изчерпан капацитет и смяна на настройката: редът на причините; създадените маси продължават; нищо не тече
 *   [V8] чакалня → мач: същата маса, без второ резервиране и без прекъсване; напуснал губи гласа; край → removed; рестарт пази мача и освобождава чакалнята и приключилия мач
 *   [V9] преградата за платени мачове (production): отказът е ПРЕДИ резервацията — нито един ред в гласовите таблици; шевът е отворен само в тази конструкция
 *   [V10] без миграции и без промяна на общите гласови модули
 *
 * Пускане: npm run check:domino-voice-integration-stage5g (от папка server). ~20 s: временни бази + локален fake LiveKit; без мрежа извън 127.0.0.1.
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join as joinPath, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DominoCommunicationMatch } from '../src/games/domino/integration/dominoTableCommunication.js'
import { buildVoiceChatAdminSnapshot } from '../src/voice/voiceChatAdminApi.js'
import { createVoiceWorld, decodeJwt, disposeVoiceHarness, freshVoiceDatabase, sleep, startFakeLiveKit, type FakeLiveKit, type VoiceWorld } from './tableVoiceTestHarness.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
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

const fake: FakeLiveKit = await startFakeLiveKit()

/** Нов свят върху НОВА временна база (никакво смесване между сценариите). */
async function scenario(options: { productionGate?: boolean; boot?: boolean; maxLobbyRooms?: number } = {}) {
  fake.reset()
  const db = await freshVoiceDatabase()
  const world = await createVoiceWorld({ db, fake, ...options })
  const profiles = Object.fromEntries(['A', 'B', 'C', 'D', 'E', 'X', 'Y'].map((name) => [name, db.seedProfile(name)])) as Record<'A' | 'B' | 'C' | 'D' | 'E' | 'X' | 'Y', string>
  return { w: world, db, ...profiles }
}
type Scene = Awaited<ReturnType<typeof scenario>>

const releaseReason = (s: { db: { raw: { prepare: (sql: string) => { get: (...p: string[]) => unknown } } } }, voiceTableId: string): string | null =>
  (s.db.raw.prepare('SELECT release_reason AS r FROM voice_tables WHERE voice_table_id = ?').get(voiceTableId) as { r: string | null } | undefined)?.r ?? null
const adminSnapshot = (s: Scene) => buildVoiceChatAdminSnapshot({ store: s.db.voiceStore, getFullAdminProfileId: () => null, isAllowedOrigin: () => true, readJsonBody: async () => null, env: {} }) as unknown as { activeVoiceTables: number; maxTables: number; activeVoiceTablesByGame: Record<string, number> }

/** Създава маса с глас от профила и връща { connectionId, roomId, voiceTableId }; чупи теста, ако не успее. */
function openVoiceRoom(w: VoiceWorld, profileId: string, extra: Record<string, unknown> = {}, tag?: string): { connectionId: string; roomId: string; voiceTableId: string } {
  const connectionId = w.connect(profileId, tag)
  const from = w.lobbyFrames.length
  w.create(connectionId, extra)
  const update = w.lobbyAfter(from, connectionId, 'domino_room_updated')
  assert.ok(update !== undefined && typeof update.voiceTableId === 'string', `the voice room was created: ${JSON.stringify(w.lobbyFrames.slice(from).map((frame) => frame.message))}`)
  return { connectionId, roomId: update.room.id as string, voiceTableId: update.voiceTableId as string }
}

function matchOf(claim: { matchId: string; voiceTableId: string | null; profileIds: readonly string[] }): DominoCommunicationMatch {
  return { matchId: claim.matchId, voiceTableId: claim.voiceTableId, state: { playerOrder: [...claim.profileIds], statuses: Object.fromEntries(claim.profileIds.map((id) => [id, 'active' as const])), phase: 'round-active' } }
}

// ═══ [V1] Общ лимит ═════════════════════════════════════════════════════════

await check('[V1] общ лимит с другите игри: пълен лимит отказва Домино (без стая, без ред); Домино заема слота и отказва другите игри; разбивка по игра; освобождаването го връща', async () => {
  const s = await scenario()
  const { w } = s
  for (const id of [s.A, s.B, s.C]) w.vip.add(id)
  ok(s.db.voiceStore.setMaxTables(1, { profileId: null }).ok, 'max_tables = 1')
  const belot = w.voice.reserveVoiceTableForPrivateRoom({ profileId: s.B, isFullAdmin: false })
  ok(belot.ok, 'Белот заема единствения слот')
  const a = w.connect(s.A)
  w.create(a, {}, 'r1')
  const refusal = w.lastLobby(a, 'domino_error')
  eq([refusal.code, refusal.voiceCode, refusal.requestId], ['domino_room_voice_unavailable', 'voice_chat_capacity_reached', 'r1'], 'the capacity is shared with the other games')
  ok(/заети/.test(refusal.message), 'the user-facing message comes from the shared service')
  eq([w.lobby.store.stats().rooms, w.allDominoTables(), w.comm.stats().reserved], [0, 0, 0], 'no room, no voice row, nothing tracked')
  eq(w.lastLobby(a, 'domino_room_updated'), undefined)
  // Белот освобождава → Домино създава (нищо не е останало от отказа).
  if (belot.ok) w.voice.abortReservation(belot.voiceTableId)
  const room = openVoiceRoom(w, s.A, {}, 'a2')
  eq(w.activeDominoTables(), 1)
  // Домино държи слота → другите игри са отказани; разбивката по игра го показва.
  const svara = w.voice.reserveVoiceTable({ gameId: 'svara', profileId: s.C, isFullAdmin: false })
  ok(!svara.ok && svara.code === 'voice_chat_capacity_reached', `another game is refused while Domino holds the slot: ${JSON.stringify(svara)}`)
  const snapshot = adminSnapshot(s)
  eq([snapshot.activeVoiceTablesByGame.domino, snapshot.activeVoiceTables, snapshot.maxTables], [1, 1, 1], 'the admin view counts Domino like every other game')
  eq(w.voice.adminTables().find((row) => row.voiceTableId === room.voiceTableId)?.gameId, 'domino')
  // Затваряне на масата връща слота.
  w.leave(room.connectionId, room.roomId)
  eq([w.activeDominoTables(), adminSnapshot(s).activeVoiceTables], [0, 0])
  const afterwards = w.voice.reserveVoiceTable({ gameId: 'svara', profileId: s.C, isFullAdmin: false })
  ok(afterwards.ok, 'the slot is back for another game')
  eq(w.errors, [])
  w.dispose()
})

// ═══ [V2] Матрица на създаването ════════════════════════════════════════════

await check('[V2] „VIP ограничения за общуване“ × роли × режими: създаване; опцията ⇔ реалното създаване', async () => {
  const s = await scenario()
  const { w } = s
  const vipUser = s.A; const plain = s.B; const admin = s.C; const bannedVip = s.D; const adminVip = s.E
  w.vip.add(vipUser); w.vip.add(bannedVip); w.vip.add(adminVip)
  w.banned.add(bannedVip)
  w.roles.set(admin, 'admin'); w.roles.set(adminVip, 'admin')
  const attempt = (profileId: string): { ok: boolean; code: string | null; option: { visible: boolean; canCreate: boolean; reason: string | null } } => {
    const option = w.voice.describeCreationOption({ profileId, isFullAdmin: w.roles.get(profileId) === 'admin' })
    const connectionId = w.connect(profileId)
    const from = w.lobbyFrames.length
    w.create(connectionId)
    const update = w.lobbyAfter(from, connectionId, 'domino_room_updated')
    const error = w.lobbyAfter(from, connectionId, 'domino_error')
    if (update !== undefined) {
      w.leave(connectionId, update.room.id)
      return { ok: true, code: null, option }
    }
    eq(error.code, 'domino_room_voice_unavailable')
    return { ok: false, code: error.voiceCode, option }
  }
  const expectations: Array<[string, string, boolean, string | null]> = []
  const run = (label: string, profileId: string, expectedOk: boolean, expectedCode: string | null): void => {
    const result = attempt(profileId)
    eq([result.ok, result.code], [expectedOk, expectedCode], label)
    // Контрактът на опцията „Гласов чат“: показва се и е отключена ⇔ създаването минава (лимитът се проверява само при реалното създаване).
    eq(result.option.canCreate, expectedOk, `${label}: the create-option agrees with the real creation`)
    expectations.push([label, profileId, expectedOk, expectedCode])
  }
  // Ограниченията ДЕЙСТВАТ (по подразбиране): само VIP; админът без VIP също не; баннат — никога.
  run('ON · VIP', vipUser, true, null)
  run('ON · plain', plain, false, 'voice_chat_vip_required')
  run('ON · admin without VIP', admin, false, 'voice_chat_vip_required')
  run('ON · admin with VIP', adminVip, true, null)
  run('ON · banned VIP', bannedVip, false, 'voice_chat_banned')
  eq(w.voice.describeCreationOption({ profileId: plain, isFullAdmin: false }), { visible: true, canCreate: false, reason: 'vip_required' }, 'the locked row opens the VIP window')
  eq(w.voice.describeCreationOption({ profileId: bannedVip, isFullAdmin: false }), { visible: false, canCreate: false, reason: null }, 'banned: no row')
  // Ограниченията са ИЗКЛЮЧЕНИ: временното право за създаване важи за регистриран профил; баненът и лимитът — не.
  w.communicationOpen.add(plain); w.communicationOpen.add(admin); w.communicationOpen.add(bannedVip)
  run('OFF · plain', plain, true, null)
  run('OFF · admin', admin, true, null)
  run('OFF · banned', bannedVip, false, 'voice_chat_banned')
  eq(w.voice.describeCreationOption({ profileId: plain, isFullAdmin: false }), w.voice.describeCreationOption({ profileId: vipUser, isFullAdmin: false }), 'OFF: the option is the same as for a VIP')
  // Връщане: нови маси отново само за VIP.
  w.communicationOpen.clear()
  run('ON again · plain', plain, false, 'voice_chat_vip_required')
  run('ON again · VIP', vipUser, true, null)
  // Режими: admin_only — само пълен admin (и VIP или отворено общуване); off и авариен стоп — никой.
  ok(s.db.voiceStore.setMode('admin_only', { profileId: null }).ok)
  run('admin_only · VIP', vipUser, false, 'voice_chat_admin_only')
  run('admin_only · admin with VIP', adminVip, true, null)
  run('admin_only · admin without VIP', admin, false, 'voice_chat_vip_required')
  w.communicationOpen.add(admin)
  run('admin_only · OFF · admin', admin, true, null)
  w.communicationOpen.clear()
  ok(s.db.voiceStore.setMode('off', { profileId: null }).ok)
  run('off · VIP', vipUser, false, 'voice_chat_off')
  run('off · admin with VIP', adminVip, false, 'voice_chat_off')
  ok(s.db.voiceStore.setMode('public', { profileId: null }).ok)
  run('public again · VIP', vipUser, true, null)
  w.env.VOICE_CHAT_ENABLED = '0'
  run('emergency stop · VIP', vipUser, false, 'voice_chat_off')
  run('emergency stop · admin with VIP', adminVip, false, 'voice_chat_off')
  delete w.env.VOICE_CHAT_ENABLED
  run('emergency stop lifted · VIP', vipUser, true, null)
  // Нищо не е останало заето след всички опити.
  eq([w.activeDominoTables(), w.lobby.store.stats().rooms, w.comm.stats()], [0, 0, { reserved: 0, waiting: 0, matches: 0, finishedMatches: 0, matchIndex: 0, pendingReleases: 0, views: 0 }])
  ok(expectations.length >= 20, `the matrix ran ${expectations.length} combinations`)
  eq(w.errors, [])
  w.dispose()
})

// ═══ [V3] Временното право не е трайно ═════════════════════════════════════

await check('[V3] временното право: обикновен профил създава и говори при ИЗКЛ. без запис на право; при ВКЛ. губи само publish (една ротация), остава на масата; VIP и придобитото право не се пипат', async () => {
  const s = await scenario()
  const { w } = s
  w.vip.add(s.C)
  w.communicationOpen.add(s.A); w.communicationOpen.add(s.B)
  const room = openVoiceRoom(w, s.A, { capacity: 4 }, 'cA')
  eq(w.lastLobby('cA', 'domino_room_updated').voiceSpeak, { canSpeak: true, blockedReason: null, mutedUntil: null }, 'while the restrictions are off the prompt says the creator can speak')
  const b = w.connect(s.B, 'cB'); const c = w.connect(s.C, 'cC')
  w.join(b, room.roomId); w.join(c, room.roomId)
  const joined: Record<string, { token: string; identity: string }> = {}
  for (const [connectionId, profileId] of [['cA', s.A], ['cB', s.B], ['cC', s.C]] as const) {
    const ack = w.presence(connectionId, profileId, room.voiceTableId, `inst-${connectionId}-0000000001`)
    ok(ack?.ok === true, `${connectionId} presence ${JSON.stringify(ack)}`)
    const result = await w.token(profileId, room.voiceTableId, `inst-${connectionId}-0000000001`)
    eq(result.status, 200, `${connectionId} token ${JSON.stringify(result.body)}`)
    joined[connectionId] = { token: String(result.body.token), identity: String(result.body.identity) }
    const roomName = String((decodeJwt(joined[connectionId]!.token).video as Record<string, unknown>).room)
    fake.addParticipant(roomName, joined[connectionId]!.identity)
    ok((decodeJwt(joined[connectionId]!.token).video as Record<string, unknown>).canPublish === true, `${connectionId} may publish`)
  }
  // Временното право НЕ е записано като придобито; на VIP е.
  eq([w.entitledAt(room.voiceTableId, s.A) ?? null, w.entitledAt(room.voiceTableId, s.B) ?? null], [null, null], 'the temporary right is not persisted')
  eq([w.voice.debug.getMembership(room.voiceTableId, s.A)?.entitled, w.voice.debug.getMembership(room.voiceTableId, s.B)?.entitled, w.voice.debug.getMembership(room.voiceTableId, s.C)?.entitled], [false, false, true], 'in memory too; the VIP right is acquired as before')
  ok(w.entitledAt(room.voiceTableId, s.C) !== null && w.entitledAt(room.voiceTableId, s.C) !== undefined, 'the VIP right is acquired')
  // Възстановяване на ограниченията.
  w.communicationOpen.clear()
  const from = w.sent.length
  w.voice.onCommunicationPolicyChanged()
  await sleep(150)
  for (const connectionId of ['cA', 'cB']) {
    const updates = w.voiceTo(connectionId, 'voice_speak_access_updated', from)
    eq([updates.at(-1)?.speak.canSpeak, updates.at(-1)?.speak.blockedReason], [false, 'vip_required'], `${connectionId} is told it can only listen now`)
  }
  eq(w.voiceTo('cC', 'voice_speak_access_updated', from).at(-1)?.speak.canSpeak, true, 'the VIP keeps speaking')
  eq(w.tableRow(room.voiceTableId)?.status, 'active', 'the table continues')
  ok(w.voice.debug.getMembership(room.voiceTableId, s.A) !== null && w.voice.debug.getBinding(room.voiceTableId, s.A) !== null, 'nobody is thrown out of the table')
  eq(w.lobby.store.getRoomById(room.roomId)?.members.length, 3, 'nobody is thrown out of the game table')
  eq([w.entitledAt(room.voiceTableId, s.A) ?? null, w.entitledAt(room.voiceTableId, s.B) ?? null], [null, null], 'no persisted right appeared')
  eq(w.voice.stats().rotationsByReason.speak_revoked, 1, 'exactly one rotation for the table, not one per member')
  // Нови маси отново само за VIP; създадената продължава.
  const d = w.connect(s.D, 'cD')
  w.create(d, {}, 'late')
  eq(w.lastLobby('cD', 'domino_error').voiceCode, 'voice_chat_vip_required')
  // Отваряне наново: подканата се връща без нов запис.
  w.communicationOpen.add(s.A)
  const reopened = w.sent.length
  w.voice.onCommunicationPolicyChanged()
  eq(w.voiceTo('cA', 'voice_speak_access_updated', reopened).at(-1)?.speak.canSpeak, true, 'reopened: the creator can speak again')
  eq(w.entitledAt(room.voiceTableId, s.A) ?? null, null, 'still no persisted right')
  eq(w.errors, [])
  w.dispose()
})

// ═══ [V4] Подканата за микрофона ═══════════════════════════════════════════

await check('[V4] поканата за микрофона при присъединяване: voiceTableId и решението за говорене само към седнал; списъкът и външните — не; обновява се при смяна на политиката; presence само от седнал и от неговата връзка', async () => {
  const s = await scenario()
  const { w } = s
  w.vip.add(s.A)
  const room = openVoiceRoom(w, s.A, { capacity: 4 }, 'cA')
  const b = w.connect(s.B, 'cB'); const x = w.connect(s.X, 'cX')
  const joinFrom = w.lobbyFrames.length
  w.join(b, room.roomId)
  const prompt = w.lobbyAfter(joinFrom, b, 'domino_room_updated')
  eq([prompt.voiceTableId, prompt.voiceSpeak], [room.voiceTableId, { canSpeak: false, blockedReason: 'vip_required', mutedUntil: null }], 'the joiner gets the table and the decision (the microphone prompt)')
  eq(w.lobbyAfter(joinFrom, 'cA', 'domino_room_updated').voiceTableId, room.voiceTableId, 'the other seated players are updated with it')
  // Списъкът и външните — никога.
  for (const connectionId of [b, x, 'cA']) {
    const from = w.lobbyFrames.length
    w.list(connectionId)
    const list = JSON.stringify(w.lobbyAfter(from, connectionId, 'domino_rooms_list'))
    ok(!list.includes(room.voiceTableId) && !list.includes('voiceTableId') && !list.includes('voiceSpeak'), `${connectionId}: the list carries no voice identifier`)
    ok(list.includes('"voice":true'), 'the list says the table has voice')
  }
  eq(w.lastLobby(x, 'domino_room_updated'), undefined, 'an outsider gets no room update')
  // Presence: седнал и от неговата връзка — да; външен, чужда връзка, несъществуваща маса — не.
  ok(w.presence('cA', s.A, room.voiceTableId)?.ok === true, 'the creator')
  ok(w.presence(b, s.B, room.voiceTableId)?.ok === true, 'the joiner')
  eq(w.presence(x, s.X, room.voiceTableId)?.code, 'not_a_player', 'an outsider')
  eq(w.presence(x, s.B, room.voiceTableId, 'ci-x-as-b')?.code, 'not_seat_connection', 'a seated profile from somebody else’s connection')
  eq(w.presence(b, s.B, 'no-such-table')?.ok, false, 'a missing voice table')
  // Смяна на политиката към отворена: решението се обновява БЕЗ нова заявка (към връзката, която държи мястото).
  w.communicationOpen.add(s.B)
  const flip = w.sent.length
  w.voice.onCommunicationPolicyChanged()
  eq(w.voiceTo(b, 'voice_speak_access_updated', flip).at(-1)?.speak.canSpeak, true, 'the prompt follows the policy')
  eq(w.voiceTo(x, 'voice_speak_access_updated', flip), [], 'an outsider is told nothing')
  // Следваща промяна на масата носи актуалното решение.
  const c = w.connect(s.C, 'cC')
  const nextFrom = w.lobbyFrames.length
  w.join(c, room.roomId)
  eq(w.lobbyAfter(nextFrom, b, 'domino_room_updated').voiceSpeak?.canSpeak, true, 'the next room update carries the current decision')
  // Напускане: правото на глас изчезва.
  w.leave(b, room.roomId)
  eq([w.voice.describeSpeakPreview(room.voiceTableId, s.B), w.presence(b, s.B, room.voiceTableId, 'ci-after-leave')?.code], [null, 'not_a_player'])
  eq(w.errors, [])
  w.dispose()
})

// ═══ [V5] Освобождаване точно веднъж ═══════════════════════════════════════

await check('[V5] освобождаване ТОЧНО веднъж: напускане, премахване, изход на създателя, изтичане, неуспешно създаване, повторени команди, изключен режим на гласа', async () => {
  const s = await scenario()
  const { w } = s
  for (const id of [s.A, s.B, s.C, s.D, s.E, s.X, s.Y]) w.vip.add(id)
  const onceEach = (voiceTableId: string): void => {
    const total = (w.counts.abort.get(voiceTableId) ?? 0) + (w.counts.ended.get(voiceTableId) ?? 0) + (w.counts.matchRemoved.get(voiceTableId) ?? 0)
    eq(total, 1, `${voiceTableId}: released exactly once`)
  }

  // а) Напускане на обикновен участник → само неговото участие; б) премахване → губи гласа.
  const one = openVoiceRoom(w, s.A, { capacity: 4 }, 'cA')
  const b = w.connect(s.B, 'cB'); const c = w.connect(s.C, 'cC')
  w.join(b, one.roomId); w.join(c, one.roomId)
  ok(w.presence(c, s.C, one.voiceTableId)?.ok === true)
  w.leave(b, one.roomId)
  eq([w.tableRow(one.voiceTableId)?.status, w.counts.ended.get(one.voiceTableId)], ['active', undefined], 'a member leaving does not release the table')
  eq(w.counts.removed.map((item) => `${item.profileId === s.B ? 'B' : item.profileId === s.C ? 'C' : '?'}:${item.reason}`), ['B:left_waiting_room'])
  const kickFrom = w.sent.length
  w.kick('cA', one.roomId, s.C)
  eq(w.voiceTo(c, 'voice_access_ended', kickFrom).at(-1)?.reason, 'kicked', 'a removed player’s voice session ends at once')
  eq(w.voice.describeSpeakPreview(one.voiceTableId, s.C), null)
  eq(w.tableRow(one.voiceTableId)?.status, 'active', 'the table goes on for the others')
  // в) Създателят напуска → цялата маса, ТОЧНО веднъж; останалите не се махат един по един.
  const d = w.connect(s.D, 'cD'); w.join(d, one.roomId)
  ok(w.presence(d, s.D, one.voiceTableId)?.ok === true)
  const removedBefore = w.counts.removed.length
  const closeFrom = w.sent.length
  w.leave('cA', one.roomId)
  eq([w.tableRow(one.voiceTableId)?.status, releaseReason(s, one.voiceTableId), w.counts.ended.get(one.voiceTableId)], ['released', 'waiting_room_closed', 1])
  eq(w.counts.removed.length, removedBefore, 'no per-member removal when the whole table closes')
  eq(w.voiceTo(d, 'voice_access_ended', closeFrom).at(-1)?.reason, 'table_released', 'every remaining listener is told the table is gone')
  onceEach(one.voiceTableId)
  // г) Повторени команди след края: нищо повече не се вика.
  const snapshot = JSON.stringify([w.counts.reserve, [...w.counts.abort], [...w.counts.ended], w.counts.removed.length])
  w.leave('cA', one.roomId); w.leave(d, one.roomId); w.kick('cA', one.roomId, s.D); w.lobby.store.expireIfDue(one.roomId); w.clock.advance(60 * 60_000)
  eq(JSON.stringify([w.counts.reserve, [...w.counts.abort], [...w.counts.ended], w.counts.removed.length]), snapshot, 'repeated commands and time passing call nothing')

  // д) Изтичане на срока.
  const two = openVoiceRoom(w, s.E, { waitMinutes: 5 }, 'cE')
  const y = w.connect(s.Y, 'cY'); w.join(y, two.roomId)
  w.clock.advance(5 * 60_000 - 1)
  eq(w.tableRow(two.voiceTableId)?.status, 'active', 'one millisecond before the deadline')
  w.clock.advance(1)
  eq([w.tableRow(two.voiceTableId)?.status, releaseReason(s, two.voiceTableId), w.counts.ended.get(two.voiceTableId)], ['released', 'waiting_room_expired', 1])
  onceEach(two.voiceTableId)
  eq(w.lobby.store.getRoomById(two.roomId), null)

  // е) Неуспешно създаване СЛЕД резервацията → точно един abort; редът е освободен с причина; слотът не е зает.
  const before = w.allDominoTables()
  const x = w.connect(s.X, 'cX')
  w.state.verdict = () => ({ ok: false, code: 'cross_game_commitment_blocked', message: 'Вече участваш в друга игра.' })
  w.create(x, {}, 'blocked')
  w.state.verdict = () => ({ ok: true })
  eq(w.lastLobby(x, 'domino_error').code, 'cross_game_commitment_blocked')
  eq(w.allDominoTables(), before + 1, 'the refused attempt left exactly one (released) row')
  const refusedRow = (s.db.raw.prepare(`SELECT voice_table_id AS id, status, release_reason AS reason FROM voice_tables WHERE game_id = 'domino' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get() as { id: string; status: string; reason: string })
  eq([refusedRow.status, refusedRow.reason, w.counts.abort.get(refusedRow.id)], ['released', 'reservation_aborted', 1])
  onceEach(refusedRow.id)
  eq([w.activeDominoTables(), w.lobby.store.stats().rooms, w.comm.stats()], [0, 0, { reserved: 0, waiting: 0, matches: 0, finishedMatches: 0, matchIndex: 0, pendingReleases: 0, views: 0 }], 'no leaked slot or tracked table')

  // ж) Изключен режим на гласа: общата услуга освобождава масите; краят на масата после е безопасен (без грешка, без втора загуба).
  const three = openVoiceRoom(w, s.A, {}, 'cA2')
  const modeOff = s.db.voiceStore.setMode('off', { profileId: null })
  ok(modeOff.ok)
  if (modeOff.ok) w.voice.onModeChanged(modeOff)
  eq(w.tableRow(three.voiceTableId)?.status, 'released', 'voice off releases every table')
  w.leave('cA2', three.roomId)
  eq([w.errors, w.voice.stats().pendingStoreWrites], [[], 0], 'ending the room afterwards is harmless')
  eq(w.counts.ended.get(three.voiceTableId), 1, 'and the end is still reported once (the service ignores an already released table)')
  w.dispose()
})

// ═══ [V6] Защити ════════════════════════════════════════════════════════════

await check('[V6] защити: изместена връзка, затворена връзка и връщане, мут (над VIP и над временното право), бан, отнет достъп до Домино', async () => {
  const s = await scenario()
  const { w } = s
  w.vip.add(s.A); w.vip.add(s.B)
  const room = openVoiceRoom(w, s.A, { capacity: 4 }, 'v1')
  const b = w.connect(s.B, 'b1'); w.join(b, room.roomId)
  ok(w.presence('v1', s.A, room.voiceTableId, 'ci-v1')?.ok === true)
  ok(w.presence(b, s.B, room.voiceTableId, 'ci-b1')?.ok === true)

  // Изместена връзка: старата губи всичко; новата връща мястото и гласа.
  const v2 = w.connect(s.A, 'v2')
  const displacedFrom = w.sent.length
  w.displace('v1')
  w.list(v2)
  eq(w.lastLobby(v2, 'domino_room_updated').voiceTableId, room.voiceTableId, 'the new connection gets the seat back with the voice table')
  eq(w.voiceTo('v1', 'voice_access_ended', displacedFrom).at(-1)?.reason, 'session_displaced')
  eq(w.presence('v1', s.A, room.voiceTableId, 'ci-v1')?.code, 'not_seat_connection', 'the displaced connection can no longer use the voice')
  ok(w.presence(v2, s.A, room.voiceTableId, 'ci-v2')?.ok === true, 'the new connection can')
  const framesBefore = w.lobbyFrames.length
  w.leave('v1', room.roomId)
  eq([w.lobbyFrames.length, w.lobby.store.getRoomById(room.roomId)?.members.length], [framesBefore, 2], 'a command from a displaced connection is ignored without any reply (W2)')
  const policyFrom = w.sent.length
  w.communicationOpen.add(s.C) // обновяване без значение за А — важното е към коя връзка отива
  w.voice.onCommunicationPolicyChanged()
  eq([w.voiceTo('v1', 'voice_speak_access_updated', policyFrom), w.voiceTo(v2, 'voice_speak_access_updated', policyFrom).length > 0], [[], true], 'updates go only to the connection that holds the seat')

  // Затворена връзка: мястото и гласовото участие се пазят; без жива връзка гласът не се ползва; връщането го връща.
  w.close(v2)
  eq([w.lobby.store.getRoomById(room.roomId)?.members.find((member) => member.profileId === s.A)?.connectionId, w.voice.describeSpeakPreview(room.voiceTableId, s.A) !== null], [null, true], 'a closed connection is not a leave: seat and voice membership stay')
  const v3 = w.connect(s.A, 'v3')
  eq(w.presence(v3, s.A, room.voiceTableId, 'ci-v3')?.code, 'not_seat_connection', 'before the seat is reclaimed the new connection holds nothing')
  w.list(v3)
  ok(w.presence(v3, s.A, room.voiceTableId, 'ci-v3')?.ok === true, 'after the seat is reclaimed it can use the voice')

  // Мут: приоритет над VIP и над временното право; без изваждане; слуша.
  w.muted.set(s.B, '2999-01-01T00:00:00.000Z')
  w.communicationOpen.add(s.B)
  const muteFrom = w.sent.length
  w.voice.onChatMuteChanged(s.B)
  eq(w.voice.describeSpeakPreview(room.voiceTableId, s.B), { canSpeak: false, blockedReason: 'muted', mutedUntil: '2999-01-01T00:00:00.000Z' }, 'mute beats VIP and the temporary right')
  eq(w.voiceTo(b, 'voice_speak_access_updated', muteFrom).at(-1)?.speak.blockedReason, 'muted')
  ok(w.presence(b, s.B, room.voiceTableId, 'ci-b1')?.ok === true, 'a muted player still listens')
  w.muted.delete(s.B)
  w.voice.onChatMuteChanged(s.B)
  eq(w.voice.describeSpeakPreview(room.voiceTableId, s.B)?.canSpeak, true)

  // Бан: сесията му приключва; мястото в играта не е работа на гласа.
  w.banned.add(s.B)
  const banFrom = w.sent.length
  w.voice.onProfileRevoked(s.B, 'banned')
  eq(w.voiceTo(b, 'voice_access_ended', banFrom).at(-1)?.reason, 'banned')
  eq(w.voice.describeSpeakPreview(room.voiceTableId, s.B), null, 'the banned profile has no voice membership')
  eq(w.presence(b, s.B, room.voiceTableId, 'ci-b2')?.ok, false, 'and cannot come back')
  w.banned.delete(s.B)

  // Отнет достъп до Домино (флаг/роля): седналият не ползва гласа (като чата), мястото остава до срока.
  w.denied.add(s.A)
  eq(w.presence(v3, s.A, room.voiceTableId, 'ci-v3b')?.code, 'not_a_player')
  eq(w.lobby.store.getRoomByProfileId(s.A)?.id, room.roomId, 'the seat itself stays until the deadline')
  w.denied.delete(s.A)
  ok(w.presence(v3, s.A, room.voiceTableId, 'ci-v3')?.ok === true, 'and comes back with the access')
  eq(w.errors, [])
  w.dispose()
})

// ═══ [V7] Изчерпан капацитет и смяна на настройката ═══════════════════════

await check('[V7] изчерпан капацитет и смяна на настройката: редът на причините; създадените маси продължават; нищо не тече', async () => {
  const s = await scenario()
  const { w } = s
  w.vip.add(s.C)
  ok(s.db.voiceStore.setMaxTables(1, { profileId: null }).ok)
  w.communicationOpen.add(s.A); w.communicationOpen.add(s.B)
  // Обикновен профил при ИЗКЛ. заема единствения слот.
  const room = openVoiceRoom(w, s.A, {}, 'cA')
  eq(w.activeDominoTables(), 1)
  // ВКЛ.: масата продължава; обикновен — vip_required (не „капацитет“: правата се решават първи); VIP — капацитет.
  w.communicationOpen.clear()
  w.voice.onCommunicationPolicyChanged()
  eq(w.tableRow(room.voiceTableId)?.status, 'active', 'the table survives the switch')
  const b = w.connect(s.B, 'cB'); w.create(b, {}, 'b1')
  eq(w.lastLobby(b, 'domino_error').voiceCode, 'voice_chat_vip_required', 'rights first')
  const c = w.connect(s.C, 'cC'); w.create(c, {}, 'c1')
  eq(w.lastLobby(c, 'domino_error').voiceCode, 'voice_chat_capacity_reached', 'a VIP is refused by the capacity')
  // ИЗКЛ. наново: същият обикновен профил вече среща капацитета.
  w.communicationOpen.add(s.B)
  w.create(b, {}, 'b2')
  eq(w.lastLobby(b, 'domino_error').voiceCode, 'voice_chat_capacity_reached')
  eq([w.lobby.store.stats().rooms, w.allDominoTables(), w.comm.stats().reserved], [1, 1, 0], 'only the first table exists; every refusal left nothing')
  // Масата приключва → слотът е свободен; обикновеният създава.
  w.leave('cA', room.roomId)
  w.create(b, {}, 'b3')
  eq(w.lastLobby(b, 'domino_room_updated').voiceTableId !== undefined, true, 'the freed slot is usable at once')
  eq(w.activeDominoTables(), 1)
  // Капацитетът е изчерпан от ДРУГА игра, а ограниченията се сменят: Домино не заобикаля лимита нито в едното състояние.
  w.leave(b, w.lastLobby(b, 'domino_room_updated').room.id)
  const svara = w.voice.reserveVoiceTable({ gameId: 'svara', profileId: s.C, isFullAdmin: false })
  ok(svara.ok)
  for (const open of [true, false]) {
    if (open) w.communicationOpen.add(s.B); else w.communicationOpen.clear()
    w.voice.onCommunicationPolicyChanged()
    w.create(b, {}, `blocked-${open}`)
    eq(w.lastLobby(b, 'domino_error').voiceCode, open ? 'voice_chat_capacity_reached' : 'voice_chat_vip_required', `restrictions ${open ? 'off' : 'on'} with the slot held by another game`)
  }
  eq([w.activeDominoTables(), w.comm.stats().reserved, w.errors], [0, 0, []])
  w.dispose()
})

// ═══ [V8] Чакалня → мач и рестарт ═════════════════════════════════════════

await check('[V8] чакалня → мач: същата маса без второ резервиране и без прекъсване; напусналият губи гласа; край → removed; рестарт пази мача и освобождава чакалнята и приключилия мач', async () => {
  const s = await scenario()
  const { w } = s
  w.vip.add(s.A); w.communicationOpen.add(s.B)
  const room = openVoiceRoom(w, s.A, { capacity: 2 }, 'cA')
  const b = w.connect(s.B, 'cB'); w.join(b, room.roomId)
  ok(w.presence('cA', s.A, room.voiceTableId, 'ci-A-page')?.ok === true)
  ok(w.presence(b, s.B, room.voiceTableId, 'ci-B-page')?.ok === true)
  const tokenBefore = await w.token(s.A, room.voiceTableId, 'ci-A-page')
  eq(tokenBefore.status, 200)
  const tablesBefore = w.allTables()
  // Оркестраторът на 5Д: претенция → мачът е регистриран → доказан COMMIT → finalizeStart.
  const started = w.lobby.store.startRoom('cA')
  ok(started.ok, 'the claim')
  if (!started.ok) return
  const claim = started.start
  const match = matchOf(claim)
  w.matches.set(claim.matchId, match)
  ok(w.lobby.store.finalizeStart(room.roomId, claim.claimId).ok)
  eq([w.tableRow(room.voiceTableId)?.phase, w.tableRow(room.voiceTableId)?.serverRoomId, w.tableRow(room.voiceTableId)?.status], ['in_game', claim.matchId, 'active'], 'the SAME voice table is now the match’s')
  eq([w.allTables(), w.counts.reserve, w.counts.ended.get(room.voiceTableId), w.counts.matchStarted.get(room.voiceTableId)], [tablesBefore, 1, undefined, 1], 'no second reservation, no release in between')
  ok(w.presence('cA', s.A, room.voiceTableId, 'ci-A-page')?.ok === true, 'the creator’s page keeps its voice (same clientInstanceId)')
  ok(w.presence(b, s.B, room.voiceTableId, 'ci-B-page')?.ok === true, 'the joiner’s page too')
  eq((await w.token(s.A, room.voiceTableId, 'ci-A-page')).status, 200, 'and a token is still issued')
  // Напусналият мача губи гласа; ботът, който поема, не го отнема.
  const left = { ...match, state: { ...match.state, statuses: { ...match.state.statuses, [s.B]: 'leaving' as const } } }
  w.matches.set(claim.matchId, left)
  const leaveFrom = w.sent.length
  w.comm.matchChanged(left)
  eq(w.voiceTo(b, 'voice_access_ended', leaveFrom).at(-1)?.reason, 'left_table', 'a voluntary leaver loses the voice')
  eq([w.voice.describeSpeakPreview(room.voiceTableId, s.B), w.presence(b, s.B, room.voiceTableId, 'ci-B-page2')?.ok], [null, false])
  ok(w.voice.describeSpeakPreview(room.voiceTableId, s.A) !== null, 'the other player keeps it')
  // Край: масата остава (финален екран), isAtMatchEnd; едва matchRemoved я освобождава — точно веднъж.
  const finished = { ...left, state: { ...left.state, phase: 'finished' as const } }
  w.matches.set(claim.matchId, finished)
  w.comm.matchChanged(finished)
  eq([w.tableRow(room.voiceTableId)?.status, w.comm.isAtMatchEnd({ voiceTableId: room.voiceTableId, serverRoomId: claim.matchId })], ['active', true])
  w.comm.matchRemoved(claim.matchId); w.comm.matchRemoved(claim.matchId)
  eq([w.tableRow(room.voiceTableId)?.status, releaseReason(s, room.voiceTableId), w.counts.matchRemoved.get(room.voiceTableId)], ['released', 'server_room_removed', 1])
  eq([w.activeDominoTables(), w.comm.stats()], [0, { reserved: 0, waiting: 0, matches: 0, finishedMatches: 0, matchIndex: 0, pendingReleases: 0, views: 0 }])

  // Рестарт: нов свят върху СЪЩАТА база. Чакалня (не се възстановява), жив мач с глас, приключил мач.
  const waiting = openVoiceRoom(w, s.A, { capacity: 4 }, 'cA9')
  w.leave('cA9', waiting.roomId)
  const waiting2 = openVoiceRoom(w, s.A, { capacity: 4 }, 'cA10')
  const live = openVoiceRoom(w, s.B, { capacity: 2 }, 'cB9')
  const joinerLive = w.connect(s.C, 'cC9'); w.communicationOpen.add(s.C); w.join(joinerLive, live.roomId)
  const liveClaim = (w.lobby.store.startRoom('cB9') as { ok: true; start: Parameters<typeof matchOf>[0] }).start
  const liveMatch = matchOf(liveClaim)
  w.matches.set(liveClaim.matchId, liveMatch)
  ok(w.lobby.store.finalizeStart(live.roomId, (liveClaim as unknown as { claimId: string }).claimId).ok)
  w.communicationOpen.add(s.D)
  const done = openVoiceRoom(w, s.D, { capacity: 2 }, 'cD9')
  const doneJoiner = w.connect(s.E, 'cE9'); w.communicationOpen.add(s.E); w.join(doneJoiner, done.roomId)
  const doneClaim = (w.lobby.store.startRoom('cD9') as { ok: true; start: Parameters<typeof matchOf>[0] }).start
  const doneMatch = matchOf(doneClaim)
  w.matches.set(doneClaim.matchId, doneMatch)
  ok(w.lobby.store.finalizeStart(done.roomId, (doneClaim as unknown as { claimId: string }).claimId).ok)
  w.dispose()
  const restarted = await createVoiceWorld({ db: s.db, fake, boot: false })
  restarted.comm.matchRestored(liveMatch)
  restarted.comm.matchRestored({ ...doneMatch, state: { ...doneMatch.state, phase: 'finished' } }) // приключил → не се възстановява
  restarted.matches.set(liveClaim.matchId, liveMatch)
  restarted.voice.boot()
  eq([restarted.tableRow(live.voiceTableId)?.status, restarted.tableRow(waiting2.voiceTableId)?.status, restarted.tableRow(done.voiceTableId)?.status], ['active', 'released', 'released'], 'the live match keeps its table; the waiting table and the finished match release theirs at boot')
  ok(restarted.voice.describeSpeakPreview(live.voiceTableId, s.B) !== null && restarted.voice.describeSpeakPreview(live.voiceTableId, s.C) !== null, 'memberships are restored')
  eq(restarted.voice.describeSpeakPreview(waiting2.voiceTableId, s.A), null)
  const back = restarted.connect(s.B, 'cB-after')
  ok(restarted.presence(back, s.B, live.voiceTableId, 'ci-after-restart')?.ok === true, 'the player comes back to the same voice table after the restart')
  eq([restarted.activeDominoTables(), restarted.errors], [1, []])
  restarted.comm.matchRemoved(liveClaim.matchId)
  eq(restarted.activeDominoTables(), 0, 'the end of the restored match releases it')
  restarted.dispose()
})

// ═══ [V9] Производствената преграда ═══════════════════════════════════════

await check('[V9] преградата за платени мачове (production): отказът е ПРЕДИ резервацията — нито един ред в гласовите таблици; шевът е отворен само в изолираната конструкция', async () => {
  const s = await scenario({ productionGate: true })
  const { w } = s
  w.vip.add(s.A); w.roles.set(s.A, 'admin')
  const rowsBefore = w.allTables()
  const a = w.connect(s.A)
  for (const fee of [5000, 10_000, 100]) {
    w.create(a, { entryFee: fee, voiceEnabled: true }, `v${fee}`)
    const error = w.lastLobby(a, 'domino_error')
    eq([error.code, error.requestId], ['domino_paid_matches_unavailable', `v${fee}`])
  }
  w.create(a, { voiceEnabled: false }, 'plain')
  eq(w.lastLobby(a, 'domino_error').code, 'domino_paid_matches_unavailable')
  eq([w.allTables(), w.counts.reserve, [...w.counts.abort], w.fake.calls.filter((call) => call.startsWith('CreateRoom')).length], [rowsBefore, 0, [], 0], 'not even a reservation was attempted: no row, no hook call, no LiveKit call')
  eq([w.lobby.store.stats().rooms, w.comm.stats().reserved], [0, 0])
  // Контрола: шевът в тази изолирана конструкция реално отваря масата (иначе горното не доказва нищо).
  const open = await scenario()
  open.w.vip.add(open.A)
  const control = openVoiceRoom(open.w, open.A, {}, 'ctl')
  ok(control.voiceTableId.length > 0, 'the isolated seam is what makes the table creatable here')
  eq(w.errors, [])
  w.dispose(); open.w.dispose()
})

// ═══ [V10] Без миграции, без промяна на общите модули ═════════════════════

await check('[V10] без миграции и без промяна на общите гласови модули: game_id приема „domino“ без миграция; нищо за Домино във файловете на общите услуги', () => {
  const migrations = joinPath(serverRoot, 'database', 'migrations')
  // Етап 9А: хранилището на мачовете има собствена миграция (първата за Домино) — тя няма нищо общо с гласа; всички останали остават без Домино.
  for (const file of readdirSync(migrations).filter((name) => name.endsWith('.sql') && name !== '20261226_001_create_domino_store.sql')) {
    ok(!/domino/i.test(readFileSync(joinPath(migrations, file), 'utf8')), `${file} does not mention Domino (no migration is needed or added)`)
  }
  const gameIdMigration = readFileSync(joinPath(migrations, '20261128_001_voice_tables_game_id.sql'), 'utf8')
  ok(/game_id NOT GLOB '\*\[\^a-z0-9_-\]\*'/.test(gameIdMigration), 'the game_id column accepts any lower-case identifier (so "domino" fits the existing constraint)')
  for (const file of readdirSync(joinPath(serverRoot, 'src/voice')).filter((name) => name.endsWith('.ts'))) {
    ok(!/domino/i.test(readFileSync(joinPath(serverRoot, 'src/voice', file), 'utf8')), `src/voice/${file} stays game-agnostic`)
  }
})

await fake.close()
await disposeVoiceHarness()
const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino voice integration Stage 5G (check:domino-voice-integration-stage5g): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
process.exit(failedChecks === 0 ? 0 : 1)

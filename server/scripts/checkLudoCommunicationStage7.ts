/**
 * checkLudoCommunicationStage7.ts — Етап 7: текстов чат в чакалнята и VIP
 * гласов чат в „Не се сърди човече“ върху ОБЩИТЕ услуги (tableChatService +
 * voiceChatService), истинските ludoRoomsStore / ludoMatchRuntime и слоя
 * ludoTableCommunication. Реална временна SQLite база с всички миграции; без
 * LiveKit мрежа. Тестът НЕ проверява реален звук — само сигнализацията и правата.
 *
 *   [V1] voiceEnabled без VIP / без гласова услуга → стаята НЕ се създава, слот не е зает
 *   [V2] ОБЩ лимит с Белот (max_tables): Белот заема слота → „Човече“ получава отказ
 *   [V3] създаване с глас: ред за игра 'ludo', вързана чакалня, създателят е участник;
 *        voiceTableId само за седнал участник
 *   [V4] чакалня: сядане → участие; ставане → участието приключва; presence само от живата
 *        връзка на участника; външен — not_a_player
 *   [C1] текстов чат в чакалнята (заключена и отключена стая): участниците получават;
 *        външен — not_member (абонамент и изпращане)
 *   [V5] премахнат от създателя → губи гласа и чата веднага
 *   [V6] старт: същата гласова маса минава в мача (in_game), без второ резервиране;
 *        текстов чат след старта НЯМА (not_member), историята е изчистена
 *   [V7] прекъсната връзка → ботът поема хода, участникът ПАЗИ гласа; след reconnect —
 *        presence от новата връзка
 *   [V8] напуснал мача (4 играчи) → губи гласа (voice_access_ended, участие, presence);
 *        останалите продължават
 *   [V9] край на мача → гласовата маса се освобождава (слотът се връща)
 *   [V10] изтекла / опразнена чакаща стая → освобождаване (+ край на чата)
 *   [V11] рестарт: започнал мач с глас се пази (boot); чакащата стая (не се възстановява) —
 *        гласът ѝ се освобождава
 *   [A1] админ (Етап 9): общият брой и разбивката по игра; играта на всяка маса; освобождаване
 *   [V12] Белот: резервацията остава с game_id 'belot'
 *
 * Пускане: cd server && npx tsx scripts/checkLudoCommunicationStage7.ts
 */

import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createPrivateRoomChatStore } from '../src/game/privateRoomChatStore.js'
import { createLudoRoomsStore, type LudoRoom, type LudoRoomsClock } from '../src/game/ludoRoomsStore.js'
import { createLudoMatchRuntime, type LudoMatchSnapshot } from '../src/game/ludoMatchRuntime.js'
import { createLudoTableCommunication, type LudoTableCommunication } from '../src/game/ludoTableCommunication.js'
import { createGameTableRegistry } from '../src/tables/gameTableRegistry.js'
import { createTableChatService } from '../src/tables/tableChatService.js'
import { buildVoiceChatAdminSnapshot } from '../src/voice/voiceChatAdminApi.js'
import { createVoiceChatService, type VoiceChatService } from '../src/voice/voiceChatService.js'
import { createVoiceChatStore } from '../src/voice/voiceChatStore.js'
import { createVoiceLiveKitApi } from '../src/voice/voiceLiveKitApi.js'
import { createVoiceLiveKitDispatcher } from '../src/voice/voiceLiveKitDispatcher.js'
import { createVoiceTokenSigner } from '../src/voice/voiceTokenIssuer.js'

const sqliteModule = await import('node:sqlite')
const sourceMigrationsDirectoryPath = resolve(process.cwd(), 'database', 'migrations')

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${label}`)
  } catch (error) {
    failed++
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const tempRoots: string[] = []
const closers: Array<() => void> = []

async function freshDatabase() {
  const root = await mkdtemp(join(tmpdir(), 'ludo-stage7-'))
  tempRoots.push(root)
  await mkdir(join(root, 'database', 'migrations'), { recursive: true })
  await mkdir(join(root, 'database', 'data'), { recursive: true })
  for (const entry of await readdir(sourceMigrationsDirectoryPath, { withFileTypes: true })) {
    if (!entry.isFile() || extname(entry.name).toLowerCase() !== '.sql') continue
    await cp(join(sourceMigrationsDirectoryPath, entry.name), join(root, 'database', 'migrations', entry.name))
  }
  const { databaseFilePath: path } = await ensureServerDatabaseReady({ serverRootOverride: root })
  const voiceStore = await createVoiceChatStore(path)
  closers.push(() => (voiceStore as { close?: () => void }).close?.())
  assert(voiceStore.setMode('public', { profileId: null }).ok, 'setMode public')
  const raw = new sqliteModule.DatabaseSync(path, { open: true, enableForeignKeyConstraints: true })
  closers.push(() => raw.close())
  const seedProfile = (name: string): string => {
    const profileId = randomUUID()
    const accountId = randomUUID()
    raw.prepare(`INSERT INTO accounts (account_id, email, password_hash) VALUES (?, ?, 'x');`).run(accountId, `${accountId}@example.test`)
    raw.prepare(`INSERT INTO profiles (profile_id, account_id, display_name, normalized_display_name, profile_kind) VALUES (?, ?, ?, ?, 'human');`)
      .run(profileId, accountId, name, `${name.toLowerCase()}-${profileId.slice(0, 8)}`)
    return profileId
  }
  return { voiceStore, raw, seedProfile }
}
type Db = Awaited<ReturnType<typeof freshDatabase>>
type Sent = Array<{ connectionId: string; message: any }>

/** Ръчен часовник за срока на чакащите стаи. */
function manualRoomsClock(): LudoRoomsClock & { time: number } {
  return { time: Date.now(), now() { return this.time }, schedule: () => () => {} }
}

function makeHarness(db: Db, options: { vip?: Set<string>; withVoice?: boolean } = {}) {
  const vip = options.vip ?? new Set<string>()
  const sent: Sent = []
  const openConnections = new Set<string>()
  const connectionProfiles = new Map<string, string>()
  const frames = new Map<string, any[]>()
  const errors: unknown[] = []
  const chatEnded: string[] = []
  const snapshots: LudoMatchSnapshot[] = []
  let comm: LudoTableCommunication | null = null
  const voice: VoiceChatService = createVoiceChatService({
    store: db.voiceStore,
    liveKit: {
      api: createVoiceLiveKitApi({ apiUrl: 'http://127.0.0.1:9', apiKey: 'test-only', apiSecret: 'test-only-not-a-real-secret-000000000000' }, { requestTimeoutSeconds: 0.2 }),
      wsUrl: 'ws://127.0.0.1:9',
      signToken: createVoiceTokenSigner({ apiKey: 'test-only', apiSecret: 'test-only-not-a-real-secret-000000000000' }),
    },
    dispatcher: createVoiceLiveKitDispatcher({ retryBaseDelayMs: 5, retryMaxDelayMs: 10, maxAttempts: 1, hardTimeoutMs: 500, breakerFailureThreshold: 50 }),
    games: [
      { gameId: 'belot', resolveSeat: () => ({ relation: 'none' }), listRestoredTables: () => [] },
      // Само за броенето по игра в [A1] (Свара има свой тест — checkSvaraCommunicationStage6).
      { gameId: 'svara', resolveSeat: () => ({ relation: 'none' }), listRestoredTables: () => [] },
      // Точно както в index.ts.
      { gameId: 'ludo', resolveSeat: (profileId, table) => comm!.resolveVoiceSeat(profileId, table), listRestoredTables: () => comm!.listVoiceRestoredTables() },
    ],
    isConnectionOpen: (connectionId) => openConnections.has(connectionId),
    sendToConnection: (connectionId, message) => { sent.push({ connectionId, message }) },
    isVipActive: (profileId) => vip.has(profileId),
    isBanned: () => false,
    getChatMuteStatus: () => ({ isMuted: false, mutedUntil: null }),
    env: {},
    log: () => {},
    reconcilerOptions: { scheduler: { setTimeout: () => 0, clearTimeout: () => {} }, now: () => Date.now(), retryBaseDelayMs: 1_000 },
  })
  const runtime = createLudoMatchRuntime({
    finishedMatchRetentionMs: 600_000,
    onSnapshot: (snapshot) => { snapshots.push(JSON.parse(JSON.stringify(snapshot))); comm!.matchChanged(snapshot) },
  })
  const roomsClock = manualRoomsClock()
  // Куките на стаите — точно както в index.ts (без икономиката на старта).
  const rooms = createLudoRoomsStore({
    onRoomsChanged: () => {},
    onRoomReady: (room, matchId, precomputed) => { runtime.createMatch(room, matchId, precomputed); comm!.matchStarted(room, matchId) },
    onMemberKicked: (room, player) => comm!.memberLeft(room, player.profileId, 'kicked'),
    onMemberJoined: (room, player) => comm!.memberJoined(room, player.profileId),
    onMemberLeft: (room, player) => comm!.memberLeft(room, player.profileId, 'left_waiting_room'),
    onRoomRemoved: (room, reason) => comm!.roomRemoved(room, reason),
  }, roomsClock)
  const chat = createTableChatService({
    registry: createGameTableRegistry([{ gameId: 'ludo', chatDelivery: 'table', findMembership: (cid) => comm!.findChatMembership(cid) }]),
    store: createPrivateRoomChatStore(),
    getConnectionProfileId: (cid) => connectionProfiles.get(cid) ?? null,
    getMuteSnapshot: () => ({ isMuted: false }),
    send: (connectionId, message) => { frames.get(connectionId)?.push(message) },
    mutedMessage: 'muted',
  })
  comm = createLudoTableCommunication({
    ...(options.withVoice === false ? {} : {
      voice: {
        reserve: (profileId) => {
          const result = voice.reserveVoiceTable({ gameId: 'ludo', profileId, isFullAdmin: false })
          return result.ok ? { ok: true, voiceTableId: result.voiceTableId } : { ok: false, message: result.message }
        },
        abortReservation: (id) => voice.abortReservation(id),
        attachWaitingTable: (id, roomId, creator) => voice.attachWaitingTable(id, roomId, creator),
        memberSeated: (id, profileId) => voice.onMemberSeated(id, profileId),
        memberRemoved: (id, profileId, reason) => voice.onMemberRemoved(id, profileId, reason),
        waitingEnded: (id, reason) => voice.onWaitingRoomEnded(id, reason),
        matchStarted: (id, matchId) => voice.onMatchStarted(id, matchId),
        matchRemoved: (id) => voice.onMatchRemoved(id),
        describeSpeak: (id, profileId) => voice.describeSpeakPreview(id, profileId),
      },
    }),
    getRoomById: (roomId) => rooms.getRoomById(roomId),
    getRoomByConnectionId: (connectionId) => rooms.getRoomByConnectionId(connectionId),
    getMatch: (matchId) => runtime.getMatch(matchId),
    liveConnectionIdOf: (profileId) => [...connectionProfiles].reverse().find(([cid, pid]) => pid === profileId && openConnections.has(cid))?.[0] ?? null,
    onTableChatEnded: (roomId) => { chatEnded.push(roomId); chat.clearTable('ludo', roomId) },
    onError: (error) => errors.push(error),
  })
  const attach = (connectionId: string, profileId: string) => {
    frames.set(connectionId, [])
    openConnections.add(connectionId)
    connectionProfiles.set(connectionId, profileId)
  }
  const disconnect = (connectionId: string) => {
    openConnections.delete(connectionId)
    rooms.removeConnection(connectionId)
    voice.onGameConnectionClosed(connectionId)
  }
  /** create_ludo_room — точно както обработчикът в index.ts (резервация → стая → вързване). */
  const create = (connectionId: string, playerCount: 2 | 4, extra: { voiceEnabled?: true; locked?: true; manualStart?: boolean; waitMinutes?: 5 } = {}): { ok: true; room: LudoRoom } | { ok: false; code: string; message: string } => {
    const profileId = connectionProfiles.get(connectionId)!
    let voiceTableId: string | undefined
    if (extra.voiceEnabled === true) {
      const reservation = comm!.reserveVoice(profileId)
      if (!reservation.ok) return { ok: false, code: 'voice_unavailable', message: reservation.message }
      voiceTableId = reservation.voiceTableId
    }
    const result = rooms.createRoom({ connectionId, profileId, displayName: `P-${profileId.slice(0, 4)}`, avatarUrl: null, stake: 100 as never, playerCount,
      manualStart: extra.manualStart ?? true, ...(extra.locked ? { locked: true } : {}), ...(extra.waitMinutes ? { waitMinutes: extra.waitMinutes } : {}), ...(voiceTableId ? { voiceTableId } : {}) })
    if (!result.ok) {
      if (voiceTableId) comm!.abortVoice(voiceTableId)
      return { ok: false, code: result.code, message: result.message }
    }
    comm!.roomCreated(result.room)
    return { ok: true, room: result.room }
  }
  const join = (connectionId: string, roomId: string) => {
    const profileId = connectionProfiles.get(connectionId)!
    return rooms.joinRoom({ roomId, connectionId, profileId, displayName: `P-${profileId.slice(0, 4)}`, avatarUrl: null })
  }
  const start = (roomId: string) => {
    const matchId = randomUUID()
    const room = rooms.getRoomById(roomId)!
    const precomputed = runtime.buildInitialMatch(room, matchId)
    rooms.finalizeRoomStart(roomId, matchId, precomputed)
    return matchId
  }
  const presenceOf = (connectionId: string, profileId: string, voiceTableId: string, clientInstanceId = `ci-${connectionId}`) => {
    const from = sent.length
    voice.handlePresence(connectionId, profileId, { type: 'voice_presence', voiceTableId, clientInstanceId, onTableScreen: true })
    return sent.slice(from).reverse().find((s) => s.connectionId === connectionId && s.message.type === 'voice_presence_result' && s.message.voiceTableId === voiceTableId)?.message
  }
  const last = (connectionId: string, type: string) => [...(frames.get(connectionId) ?? [])].reverse().find((frame) => frame.type === type)
  const activeLudoTables = () => (db.raw.prepare(`SELECT COUNT(*) AS n FROM voice_tables WHERE game_id = 'ludo' AND status = 'active'`).get() as { n: number }).n
  return { vip, sent, errors, chatEnded, snapshots, voice, runtime, rooms, roomsClock, chat, comm: comm!, frames, attach, disconnect, create, join, start, presence: presenceOf, last, activeLudoTables }
}

console.log('\ncheckLudoCommunicationStage7\n')

try {
  const db = await freshDatabase()
  const [A, B, C, D, E, X] = ['Ana', 'Boris', 'Cveti', 'Dimo', 'Emil', 'Xena'].map(db.seedProfile) as [string, string, string, string, string, string]

  await check('[V1] voiceEnabled без VIP / без гласова услуга → стаята не е създадена, слот не е зает', () => {
    const plain = makeHarness(db, { withVoice: false })
    plain.voice.boot()
    plain.attach('a0', A)
    const noService = plain.create('a0', 2, { voiceEnabled: true })
    assert(!noService.ok && noService.code === 'voice_unavailable', `без услуга: ${JSON.stringify(noService)}`)
    assert(plain.rooms.getRoomByProfileId(A) === null, 'без стая')
    const h = makeHarness(db)
    h.voice.boot()
    h.attach('a1', A)
    const noVip = h.create('a1', 2, { voiceEnabled: true })
    assert(!noVip.ok && noVip.code === 'voice_unavailable' && /VIP/.test(noVip.message), `без VIP: ${JSON.stringify(noVip)}`)
    assert(h.rooms.getRoomByProfileId(A) === null, 'без стая без VIP')
    assert(h.activeLudoTables() === 0, 'няма активни гласови маси')
  })

  await check('[V2] ОБЩ лимит с Белот: Белот заема единствения слот → „Човече“ получава отказ (стаята не е създадена)', () => {
    const h = makeHarness(db, { vip: new Set([A, B]) })
    h.voice.boot()
    assert(db.voiceStore.setMaxTables(1, { profileId: null }).ok, 'max_tables=1')
    const belot = h.voice.reserveVoiceTableForPrivateRoom({ profileId: B, isFullAdmin: false })
    assert(belot.ok, `Белот резервира: ${JSON.stringify(belot)}`)
    h.attach('a2', A)
    const refused = h.create('a2', 2, { voiceEnabled: true })
    assert(!refused.ok && refused.code === 'voice_unavailable' && /заети/.test(refused.message), `лимитът е общ: ${JSON.stringify(refused)}`)
    assert(h.rooms.getRoomByProfileId(A) === null, 'без стая')
    if (belot.ok) h.voice.abortReservation(belot.voiceTableId)
    assert(db.voiceStore.setMaxTables(10, { profileId: null }).ok, 'max_tables=10')
  })

  // Общ сценарий [V3]–[V9] — стая с 4 места.
  const h = makeHarness(db, { vip: new Set([A]) })
  h.voice.boot()
  for (const [cid, pid] of [['A', A], ['B', B], ['C', C], ['D', D], ['X', X]] as const) h.attach(cid, pid)
  let room: LudoRoom | null = null
  let voiceTableId = ''
  let matchId = ''

  await check('[V3] създаване с глас: ред за игра ludo, вързана чакалня, създателят е участник; voiceTableId само за седнал', () => {
    const created = h.create('A', 4, { voiceEnabled: true, locked: true })
    assert(created.ok, `създаване: ${JSON.stringify(created)}`)
    room = created.room
    voiceTableId = room.voiceTableId!
    assert(typeof voiceTableId === 'string', 'стаята пази гласовата маса')
    const row = db.voiceStore.getVoiceTable(voiceTableId)
    assert(row?.gameId === 'ludo' && row.status === 'active' && row.phase === 'waiting' && row.privateRoomId === room.id, `ред: ${JSON.stringify(row)}`)
    assert(h.comm.describeSpeak(voiceTableId, A)?.canSpeak === true, 'създателят (VIP) може да говори')
    assert(h.comm.roomVoiceTableIdFor(room, A) === voiceTableId && h.comm.roomVoiceTableIdFor(room, X) === null, 'само за седнал участник')
  })

  await check('[V4] чакалня: сядане → участие; ставане → участието приключва; presence само от живата връзка; външен — отказ', () => {
    assert(h.rooms.authorizeProfile(room!.id, B) && h.rooms.authorizeProfile(room!.id, C) && h.rooms.authorizeProfile(room!.id, D), 'покани (заключена стая)')
    assert(h.join('B', room!.id).ok, 'B сяда')
    assert(h.voice.describeSpeakPreview(voiceTableId, B)?.blockedReason === 'vip_required', 'B без VIP — слуша, говоренето е VIP')
    h.rooms.leaveRoom('B')
    assert(h.voice.describeSpeakPreview(voiceTableId, B) === null, 'B стана → без участие')
    const denied = h.presence('B', B, voiceTableId)
    assert(denied?.ok === false && denied.code === 'not_a_player', `B след ставане: ${JSON.stringify(denied)}`)
    for (const cid of ['B', 'C', 'D']) assert(h.join(cid, room!.id).ok, `${cid} сяда`)
    const outsider = h.presence('X', X, voiceTableId)
    assert(outsider?.ok === false && outsider.code === 'not_a_player', `външен: ${JSON.stringify(outsider)}`)
    const wrongConnection = h.presence('X', B, voiceTableId)
    assert(wrongConnection?.ok === false && wrongConnection.code === 'not_seat_connection', `чужда връзка: ${JSON.stringify(wrongConnection)}`)
    for (const [cid, pid] of [['A', A], ['B', B], ['C', C], ['D', D]] as const) {
      const ok = h.presence(cid, pid, voiceTableId)
      assert(ok?.ok === true, `${cid} presence: ${JSON.stringify(ok)}`)
    }
  })

  await check('[C1] текстов чат в чакалнята (заключена стая): участниците получават; външен — not_member', () => {
    h.chat.subscribe('A', { protocol: 'table', gameId: 'ludo', tableId: room!.id })
    assert(h.last('A', 'table_chat_history')?.tableId === room!.id, 'история')
    h.chat.sendMessage('A', { protocol: 'table', gameId: 'ludo', tableId: room!.id, body: 'здрасти', requestId: 'r1' })
    for (const cid of ['A', 'B', 'C', 'D']) assert(h.last(cid, 'table_chat_message')?.body === 'здрасти', `${cid} получава`)
    assert(h.last('A', 'table_chat_message')?.requestId === 'r1' && h.last('B', 'table_chat_message')?.requestId === undefined, 'ехо само към изпращача')
    assert(h.last('X', 'table_chat_message') === undefined, 'външният не получава')
    h.chat.subscribe('X', { protocol: 'table', gameId: 'ludo', tableId: room!.id })
    h.chat.sendMessage('X', { protocol: 'table', gameId: 'ludo', tableId: room!.id, body: 'аз', requestId: 'rx' })
    const errs = (h.frames.get('X') ?? []).filter((f) => f.type === 'table_chat_error')
    assert(errs.length === 2 && errs.every((f) => f.code === 'not_member'), `външен: ${JSON.stringify(errs)}`)
  })

  await check('[C1] отключена стая без глас: текстов чат работи, без гласова маса', () => {
    // Без boot(): втора гласова услуга върху същата база би освободила масите на общия сценарий.
    const t = makeHarness(db)
    t.attach('e', E); t.attach('x', X)
    const created = t.create('e', 2)
    assert(created.ok && created.room.voiceTableId === undefined, 'без глас')
    assert(t.join('x', created.room.id).ok, 'X сяда')
    t.chat.sendMessage('x', { protocol: 'table', gameId: 'ludo', tableId: created.room.id, body: 'hi', requestId: 'r' })
    assert(t.last('e', 'table_chat_message')?.body === 'hi', 'E получава')
    assert(t.comm.roomVoiceTableIdFor(created.room, E) === null, 'без гласова маса')
    t.rooms.leaveRoom('x'); t.rooms.leaveRoom('e')
  })

  await check('[V5] премахнат от създателя → губи гласа и чата веднага; връща се само с нова покана', () => {
    const before = h.sent.length
    const kicked = h.rooms.kickMember('A', D)
    assert(kicked.ok, 'премахнат')
    assert(h.voice.describeSpeakPreview(voiceTableId, D) === null, 'D без участие')
    assert(h.sent.slice(before).some((s) => s.connectionId === 'D' && s.message.type === 'voice_access_ended'), 'сесията на D е прекратена')
    assert(h.comm.findChatMembership('D') === null, 'D без чат')
    assert(!h.join('D', room!.id).ok, 'без нова покана — не сяда')
    assert(h.rooms.authorizeProfile(room!.id, D) && h.join('D', room!.id).ok, 'нова покана → сяда отново')
    assert(h.voice.describeSpeakPreview(voiceTableId, D) !== null, 'D — отново участник')
  })

  await check('[V6] старт: същата гласова маса минава в мача (in_game), без второ резервиране; текстов чат е отказан', () => {
    const tablesBefore = (db.raw.prepare(`SELECT COUNT(*) AS n FROM voice_tables WHERE game_id = 'ludo'`).get() as { n: number }).n
    matchId = h.start(room!.id)
    const row = db.voiceStore.getVoiceTable(voiceTableId)
    assert(row?.phase === 'in_game' && row.serverRoomId === matchId && row.status === 'active', `in_game: ${JSON.stringify(row)}`)
    const tablesAfter = (db.raw.prepare(`SELECT COUNT(*) AS n FROM voice_tables WHERE game_id = 'ludo'`).get() as { n: number }).n
    assert(tablesAfter === tablesBefore, 'без второ резервиране')
    assert(h.runtime.getMatch(matchId)?.voiceTableId === voiceTableId, 'гласовата маса е в мача')
    assert(h.snapshots.at(-1)?.voiceTableId === voiceTableId, 'и в записа на мача (оцелява рестарт)')
    assert(h.chatEnded.includes(room!.id), 'историята на чата приключи')
    const from = (h.frames.get('A') ?? []).length
    h.chat.sendMessage('A', { protocol: 'table', gameId: 'ludo', tableId: room!.id, body: 'в играта', requestId: 'g1' })
    h.chat.subscribe('B', { protocol: 'table', gameId: 'ludo', tableId: room!.id })
    const aErr = (h.frames.get('A') ?? []).slice(from).find((f) => f.type === 'table_chat_error')
    assert(aErr?.code === 'not_member', `изпращане след старта: ${JSON.stringify(aErr)}`)
    assert(h.last('B', 'table_chat_error')?.code === 'not_member', 'абониране след старта — отказ')
    assert(!(h.frames.get('C') ?? []).some((f) => f.type === 'table_chat_message' && f.body === 'в играта'), 'никой не получава')
    for (const [cid, pid] of [['A', A], ['B', B], ['C', C], ['D', D]] as const) {
      // Същата страница (същият clientInstanceId) — гласът продължава в мача.
      const ok = h.presence(cid, pid, voiceTableId)
      assert(ok?.ok === true, `${cid} presence в мача: ${JSON.stringify(ok)}`)
      assert(h.comm.matchVoiceTableIdFor(h.runtime.getMatch(matchId)!, pid) === voiceTableId, `${cid} получава гласовата маса`)
    }
  })

  await check('[V7] прекъсната връзка → ботът поема, участникът пази гласа; reconnect → presence от новата връзка', () => {
    h.disconnect('C')
    h.runtime.disconnect(C, 'C')
    const match = h.runtime.getMatch(matchId)!
    const color = match.players.find((p) => p.profileId === C)!.color
    assert(match.botControlledColors.has(color), 'ботът пое хода')
    assert(h.voice.describeSpeakPreview(voiceTableId, C) !== null, 'C пази участието')
    assert(h.comm.matchVoiceTableIdFor(match, C) === voiceTableId, 'C пази правото на глас')
    h.attach('C2', C)
    h.runtime.reconnect(C, 'C2')
    const ok = h.presence('C2', C, voiceTableId)
    assert(ok?.ok === true, `presence от новата връзка: ${JSON.stringify(ok)}`)
    const stale = h.presence('B', C, voiceTableId, 'ci-stale')
    assert(stale?.ok === false, 'чужда връзка — отказ')
  })

  await check('[V8] напуснал мача → губи гласа (voice_access_ended, участие, presence); останалите продължават', () => {
    const before = h.sent.length
    assert(h.runtime.leave(matchId, D).ok, 'D напусна')
    assert(h.sent.slice(before).some((s) => s.connectionId === 'D' && s.message.type === 'voice_access_ended'), 'сесията на D е прекратена')
    assert(h.voice.describeSpeakPreview(voiceTableId, D) === null, 'D без участие')
    const denied = h.presence('D', D, voiceTableId, 'ci-D-again')
    assert(denied?.ok === false, `presence след напускане: ${JSON.stringify(denied)}`)
    const seat = h.comm.resolveVoiceSeat(D, db.voiceStore.getVoiceTable(voiceTableId)!)
    assert(seat.relation === 'player' && seat.permanentlyLeft, `окончателно напуснал: ${JSON.stringify(seat)}`)
    assert(h.comm.matchVoiceTableIdFor(h.runtime.getMatch(matchId)!, D) === null, 'без гласова маса към напусналия')
    for (const pid of [A, B, C]) assert(h.voice.describeSpeakPreview(voiceTableId, pid) !== null, 'останалите пазят гласа')
    assert(db.voiceStore.getVoiceTable(voiceTableId)?.status === 'active', 'масата остава активна')
    assert(h.runtime.getMatch(matchId)?.state.status !== 'finished', 'мачът продължава')
  })

  await check('[V9] край на мача → гласовата маса се освобождава (слотът се връща)', () => {
    assert(h.runtime.leave(matchId, B).ok && h.runtime.leave(matchId, C).ok, 'B и C напуснаха')
    assert(h.runtime.getMatch(matchId)?.state.status === 'finished', 'мачът приключи')
    const row = db.voiceStore.getVoiceTable(voiceTableId)
    assert(row?.status !== 'active', `масата е освободена: ${JSON.stringify(row?.status)}`)
    assert(h.comm.matchVoiceTableIdFor(h.runtime.getMatch(matchId)!, A) === null, 'без гласова маса след края')
    assert(h.comm.listVoiceRestoredTables().length === 0, 'няма какво да се възстановява')
    assert(h.errors.length === 0, `без грешки: ${h.errors.map(String).join('; ')}`)
    h.runtime.destroy()
  })

  await check('[V10] изтекла / опразнена чакаща стая → освобождаване на гласа и край на чата', () => {
    const t = makeHarness(db, { vip: new Set([A, B]) })
    t.voice.boot()
    t.attach('a', A); t.attach('b', B)
    const expiring = t.create('a', 2, { voiceEnabled: true, waitMinutes: 5 })
    assert(expiring.ok, 'стая със срок')
    t.roomsClock.time += 5 * 60_000 + 1
    assert(t.rooms.expireIfDue(expiring.room.id), 'изтече')
    assert(db.voiceStore.getVoiceTable(expiring.room.voiceTableId!)?.status !== 'active', 'гласът на изтеклата стая е освободен')
    assert(t.chatEnded.includes(expiring.room.id), 'чатът приключи')
    const empty = t.create('b', 2, { voiceEnabled: true })
    assert(empty.ok, 'нова стая')
    t.rooms.leaveRoom('b')
    assert(db.voiceStore.getVoiceTable(empty.room.voiceTableId!)?.status !== 'active', 'гласът на опразнената стая е освободен')
    assert(t.chatEnded.includes(empty.room.id), 'чатът приключи')
    assert(t.activeLudoTables() === 0, 'няма заети гласови слотове')
  })

  await check('[V11] рестарт: започнал мач с глас се пази (boot); чакащата стая не се възстановява → гласът ѝ се освобождава', () => {
    const vip = new Set([A, C])
    const t1 = makeHarness(db, { vip })
    t1.voice.boot()
    for (const [cid, pid] of [['A', A], ['B', B], ['C', C]] as const) t1.attach(cid, pid)
    const waiting = t1.create('C', 2, { voiceEnabled: true })
    const started = t1.create('A', 2, { voiceEnabled: true })
    assert(waiting.ok && started.ok, 'две стаи с глас')
    assert(t1.join('B', started.room.id).ok, 'B сяда')
    const startedMatchId = t1.start(started.room.id)
    const persisted = t1.snapshots.at(-1)!
    assert(persisted.matchId === startedMatchId && persisted.voiceTableId === started.room.voiceTableId, 'записът съдържа гласовата маса')
    t1.runtime.destroy()
    t1.voice.dispose?.()
    // „Рестарт“: нов runtime + нова гласова услуга върху същата база; чакащите стаи не се възстановяват.
    const t2 = makeHarness(db, { vip })
    t2.runtime.restoreMatch(persisted)
    t2.comm.matchRestored(t2.runtime.getMatch(startedMatchId)!)
    const restored = t2.comm.listVoiceRestoredTables()
    assert(restored.length === 1 && restored[0]!.roomId === startedMatchId && restored[0]!.activeProfileIds.length === 2, `възстановени: ${JSON.stringify(restored)}`)
    t2.voice.boot()
    assert(db.voiceStore.getVoiceTable(started.room.voiceTableId!)?.status === 'active', 'започналият мач пази гласа')
    assert(db.voiceStore.getVoiceTable(waiting.room.voiceTableId!)?.status !== 'active', 'чакащата стая — гласът е освободен')
    assert(t2.voice.describeSpeakPreview(started.room.voiceTableId!, B) !== null, 'участията са възстановени')
    t2.attach('B2', B)
    t2.runtime.reconnect(B, 'B2')
    const ok = t2.presence('B2', B, started.room.voiceTableId!)
    assert(ok?.ok === true, `presence след рестарт: ${JSON.stringify(ok)}`)
    assert(t2.activeLudoTables() === 1, `без втора гласова маса: ${t2.activeLudoTables()}`)
    t2.runtime.leave(startedMatchId, B)
    assert(t2.activeLudoTables() === 0, 'краят след рестарта освобождава масата')
    t2.runtime.destroy()
  })

  await check('[A1] админ (Етап 9): общият брой и разбивката по игра; играта на всяка маса; освобождаването връща слота', () => {
    const t = makeHarness(db, { vip: new Set([A, C, E]) })
    t.voice.boot()
    const before = buildVoiceChatAdminSnapshot({ store: db.voiceStore, getFullAdminProfileId: () => null, isAllowedOrigin: () => true, readJsonBody: async () => null, env: {} })
    const belot = t.voice.reserveVoiceTableForPrivateRoom({ profileId: E, isFullAdmin: false })
    const svara = t.voice.reserveVoiceTable({ gameId: 'svara', profileId: C, isFullAdmin: false })
    t.attach('l', A)
    const ludo = t.create('l', 2, { voiceEnabled: true })
    assert(belot.ok && svara.ok && ludo.ok, 'по една маса за всяка игра')
    const snapshot = buildVoiceChatAdminSnapshot({ store: db.voiceStore, getFullAdminProfileId: () => null, isAllowedOrigin: () => true, readJsonBody: async () => null, env: {} }) as { activeVoiceTables: number; maxTables: number; activeVoiceTablesByGame: Record<string, number> }
    const prev = (before as { activeVoiceTablesByGame: Record<string, number> }).activeVoiceTablesByGame
    for (const game of ['belot', 'svara', 'ludo']) assert(snapshot.activeVoiceTablesByGame[game] === (prev[game] ?? 0) + 1, `${game}: ${JSON.stringify(snapshot.activeVoiceTablesByGame)}`)
    const total = Object.values(snapshot.activeVoiceTablesByGame).reduce((sum, n) => sum + n, 0)
    assert(total === snapshot.activeVoiceTables, `разбивката = общия брой (${total} / ${snapshot.activeVoiceTables})`)
    const rows = t.voice.adminTables()
    assert(belot.ok && rows.find((r) => r.voiceTableId === belot.voiceTableId)?.gameId === 'belot', 'маса на Белот')
    assert(svara.ok && rows.find((r) => r.voiceTableId === svara.voiceTableId)?.gameId === 'svara', 'маса на Свара')
    assert(ludo.ok && rows.find((r) => r.voiceTableId === ludo.room.voiceTableId)?.gameId === 'ludo', 'маса на Човече')
    if (belot.ok) t.voice.abortReservation(belot.voiceTableId)
    if (svara.ok) t.voice.abortReservation(svara.voiceTableId)
    t.rooms.leaveRoom('l')
    const after = buildVoiceChatAdminSnapshot({ store: db.voiceStore, getFullAdminProfileId: () => null, isAllowedOrigin: () => true, readJsonBody: async () => null, env: {} }) as { activeVoiceTables: number }
    assert(after.activeVoiceTables === (before as { activeVoiceTables: number }).activeVoiceTables, 'освобождаването връща слотовете')
  })

  await check('[V12] Белот: резервацията остава с game_id belot', () => {
    const t = makeHarness(db, { vip: new Set([E]) })
    t.voice.boot()
    const reservation = t.voice.reserveVoiceTableForPrivateRoom({ profileId: E, isFullAdmin: false })
    assert(reservation.ok, `Белот: ${JSON.stringify(reservation)}`)
    if (reservation.ok) {
      assert(db.voiceStore.getVoiceTable(reservation.voiceTableId)?.gameId === 'belot', 'game_id belot')
      t.voice.abortReservation(reservation.voiceTableId)
    }
  })
} finally {
  for (const close of closers.reverse()) { try { close() } catch { /* */ } }
  for (const root of tempRoots) await rm(root, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

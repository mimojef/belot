/**
 * Общ тестов стенд на Етап 5Г на Домино: РЕАЛНАТА обща гласова услуга (voiceChatService + voiceChatStore върху истинска временна SQLite база с всички миграции + истинския LiveKit API клиент срещу локален
 * fake Twirp сървър) заедно с РЕАЛНОТО лоби, хранилище на масите и комуникационен слой на Домино. Не е проверка сам по себе си; ползва се от checkTableVoiceStage5G.ts.
 *
 * Името нарочно е БЕЗ „omino“: скриптовете, които внасят общите услуги, не влизат в строгата проверка на типовете за Домино (въвличат стари неизползвани променливи в чужди модули).
 * Само изолирани бази във временна папка и 127.0.0.1 — никога production, реален LiveKit или реални потребители; токени и тайни не се печатат.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createDominoLobby } from '../src/games/domino/integration/dominoLobby.js'
import { createDominoMatchModule, type DominoMatchModule } from '../src/games/domino/integration/dominoMatchModule.js'
import { createDominoRecoveryWithDependencies } from '../src/games/domino/recovery/dominoRecovery.js'
import { createDominoRuntimeWithDependencies } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { createDominoShutdownWithDependencies } from '../src/games/domino/shutdown/dominoShutdown.js'
import { createDominoMatchStoreForDatabase } from '../src/games/domino/store/dominoMatchStore.js'
import { DOMINO_STORE_SCHEMA_SQL } from '../src/games/domino/store/dominoStoreSchema.js'
import { createDominoTableCommunication, type DominoCommunicationMatch, type DominoVoiceHooks } from '../src/games/domino/integration/dominoTableCommunication.js'
import { createDominoWaitingRoomsStore, type DominoParticipationCheck, type DominoParticipationInput } from '../src/games/domino/tables/index.js'
import type { DominoLobbyClientMessage, DominoLobbyServerMessage } from '../src/games/domino/protocol/index.js'
import type { VoiceServerMessage } from '../src/voice/voiceChatProtocol.js'
import { createVoiceChatService, type VoiceChatService, type VoiceHttpResult } from '../src/voice/voiceChatService.js'
import { createVoiceChatStore, type VoiceChatStore } from '../src/voice/voiceChatStore.js'
import { createVoiceLiveKitApi } from '../src/voice/voiceLiveKitApi.js'
import { createVoiceLiveKitDispatcher } from '../src/voice/voiceLiveKitDispatcher.js'
import { createVoiceTokenSigner } from '../src/voice/voiceTokenIssuer.js'
import { createClock } from './dominoTablesTestRig.js'
import { FaultDb } from './dominoTestFaultDb.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'
import { T0, seeded } from './dominoTestTable.js'

const sqliteModule = await import('node:sqlite')
const sourceMigrationsDirectoryPath = resolve(process.cwd(), 'database', 'migrations')

export const API_KEY = `APIdom${randomUUID().slice(0, 8)}`
export const API_SECRET = randomUUID() + randomUUID()

// ── Временна база с всички миграции ─────────────────────────────────────────

const tempRoots: string[] = []
const closers: Array<() => void> = []
export type VoiceDb = { path: string; voiceStore: VoiceChatStore; raw: DatabaseSync; seedProfile: (name: string) => string }

export async function freshVoiceDatabase(): Promise<VoiceDb> {
  const root = await mkdtemp(join(tmpdir(), 'domino-voice-5g-'))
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
  if (!voiceStore.setMode('public', { profileId: null }).ok) throw new Error('setMode public')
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
  return { path, voiceStore, raw, seedProfile }
}

export async function disposeVoiceHarness(): Promise<void> {
  for (const close of closers.reverse()) { try { close() } catch { /* затворен */ } }
  closers.length = 0
  for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true }).catch(() => {})
}

// ── Fake LiveKit (Twirp) ────────────────────────────────────────────────────

export type FakeLiveKit = { url: string; rooms: Map<string, Set<string>>; calls: string[]; addParticipant: (room: string, identity: string) => void; reset: () => void; close: () => Promise<void> }

function verifyAdminJwt(header: string | undefined): boolean {
  if (header === undefined || !header.startsWith('Bearer ')) return false
  const [h, p, signature] = header.slice(7).split('.')
  if (h === undefined || p === undefined || signature === undefined) return false
  if (createHmac('sha256', API_SECRET).update(`${h}.${p}`).digest('base64url') !== signature) return false
  return (JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as { iss?: string }).iss === API_KEY
}

export async function startFakeLiveKit(): Promise<FakeLiveKit> {
  const rooms = new Map<string, Set<string>>()
  const calls: string[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8') })
    req.on('end', () => {
      const reply = (status: number, payload: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)) }
      const method = /^\/twirp\/livekit\.RoomService\/([A-Za-z]+)$/.exec(req.url ?? '')?.[1]
      if (req.method !== 'POST' || method === undefined) return reply(404, { code: 'not_found', msg: 'nf' })
      if (!verifyAdminJwt(req.headers.authorization)) return reply(401, { code: 'unauthenticated', msg: 'bad token' })
      const body = (raw === '' ? {} : JSON.parse(raw)) as Record<string, unknown>
      const room = String(body.room ?? body.name ?? '')
      calls.push(`${method}:${room}`)
      switch (method) {
        case 'CreateRoom':
          if (!rooms.has(room)) rooms.set(room, new Set())
          return reply(200, { sid: `RM_${room.slice(-6)}`, name: room, maxParticipants: Number(body.maxParticipants ?? 0) })
        case 'DeleteRoom':
          return rooms.delete(room) ? reply(200, {}) : reply(404, { code: 'not_found', msg: 'nf' })
        case 'ListRooms':
          return reply(200, { rooms: [...rooms.keys()].map((name) => ({ sid: `RM_${name.slice(-6)}`, name, numParticipants: rooms.get(name)!.size })) })
        case 'UpdateParticipant':
        case 'RemoveParticipant': {
          const participants = rooms.get(room)
          if (participants === undefined || !participants.has(String(body.identity))) return reply(404, { code: 'not_found', msg: 'nf' })
          if (method === 'RemoveParticipant') participants.delete(String(body.identity))
          return reply(200, method === 'UpdateParticipant' ? { identity: body.identity, permission: body.permission ?? {} } : {})
        }
        default:
          return reply(404, { code: 'bad_route', msg: 'nf' })
      }
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    rooms,
    calls,
    addParticipant: (room, identity) => { rooms.get(room)?.add(identity) },
    reset: () => { rooms.clear(); calls.length = 0 },
    close: async () => { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())) },
  }
}

export const decodeJwt = (token: string): Record<string, unknown> => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>
export const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

// ── Светът ──────────────────────────────────────────────────────────────────

export type HookCounts = {
  reserve: number
  abort: Map<string, number>
  attach: Map<string, number>
  ended: Map<string, number>
  matchStarted: Map<string, number>
  matchRemoved: Map<string, number>
  removed: Array<{ voiceTableId: string; profileId: string; reason: string }>
}

export type WorldOptions = {
  db: VoiceDb
  fake: FakeLiveKit
  /** true — продукционната преграда за платени мачове (шевът не се подава); по подразбиране шевът е отворен САМО в тази изолирана конструкция. */
  productionGate?: boolean
  /** Не вика boot() на гласовата услуга (за сценариите с рестарт). */
  boot?: boolean
  maxLobbyRooms?: number
  /**
   * Етап 5Д: добавя РЕАЛНИЯ модул на мачовете (оркестратор, runtime, хранилище на мачовете върху СЪЩИЯ файл на базата, възстановяване, спиране) с фалшиво време; схемата на Домино се прилага САМО в тази
   * изолирана временна база. Гласовият слой следи мачовете сам (без `getMatch`), а възстановените маси на адаптера идват от трайното хранилище — като в index.ts.
   */
  match?: { seed?: number }
}

export async function createVoiceWorld(options: WorldOptions) {
  const { db, fake } = options
  const sent: Array<{ connectionId: string; message: VoiceServerMessage }> = []
  const lobbyFrames: Array<{ connectionId: string; message: DominoLobbyServerMessage }> = []
  const open = new Set<string>()
  const vip = new Set<string>()
  const communicationOpen = new Set<string>()
  const banned = new Set<string>()
  const muted = new Map<string, string | null>()
  const roles = new Map<string, string>()
  const denied = new Set<string>()
  const connections = new Map<string, { profileId: string | null; status: 'connected' | 'disconnected' }>()
  const matches = new Map<string, DominoCommunicationMatch>()
  const env: Record<string, string> = {}
  const errors: unknown[] = []
  const clock = createClock()
  const counts: HookCounts = { reserve: 0, abort: new Map(), attach: new Map(), ended: new Map(), matchStarted: new Map(), matchRemoved: new Map(), removed: [] }
  const bump = (map: Map<string, number>, id: string): void => { map.set(id, (map.get(id) ?? 0) + 1) }
  const state = { verdict: (_input: DominoParticipationInput): ReturnType<DominoParticipationCheck> => ({ ok: true }) }

  // eslint-disable-next-line prefer-const
  let comm: ReturnType<typeof createDominoTableCommunication>
  let matchModule: DominoMatchModule | null = null
  const matchSetup = options.match === undefined ? null : (() => {
    const present = db.raw.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'domino_match_snapshots'").get()
    if (present === undefined) db.raw.exec(DOMINO_STORE_SCHEMA_SQL)
    const matchClock = new FakeClock(T0)
    const scheduler = new FakeScheduler(matchClock)
    const database = new sqliteModule.DatabaseSync(db.path, { enableForeignKeyConstraints: true })
    closers.push(() => { try { if (database.isOpen) database.close() } catch { /* вече затворена */ } })
    let tick = 1_800_000_000_000
    const fault = new FaultDb(database)
    const store = createDominoMatchStoreForDatabase(fault, { now: () => (tick += 1), failStop: (error) => { throw error } })
    return { clock: matchClock, scheduler, store, database, fault }
  })()
  // eslint-disable-next-line prefer-const
  let lobby: ReturnType<typeof createDominoLobby>

  const voice: VoiceChatService = createVoiceChatService({
    store: db.voiceStore,
    liveKit: {
      api: createVoiceLiveKitApi({ apiUrl: fake.url, apiKey: API_KEY, apiSecret: API_SECRET }, { requestTimeoutSeconds: 0.5 }),
      wsUrl: 'ws://127.0.0.1:7880',
      signToken: createVoiceTokenSigner({ apiKey: API_KEY, apiSecret: API_SECRET }),
    },
    dispatcher: createVoiceLiveKitDispatcher({ retryBaseDelayMs: 5, retryMaxDelayMs: 10, maxAttempts: 2, hardTimeoutMs: 1_500, breakerFailureThreshold: 50 }),
    // Точно както в index.ts: другите игри са регистрирани (общият лимит е за всички), Домино — през адаптера на комуникационния слой.
    games: [
      { gameId: 'belot', resolveSeat: () => ({ relation: 'none' }), listRestoredTables: () => [] },
      { gameId: 'svara', resolveSeat: () => ({ relation: 'none' }), listRestoredTables: () => [] },
      { gameId: 'ludo', resolveSeat: () => ({ relation: 'none' }), listRestoredTables: () => [] },
      { gameId: 'domino', resolveSeat: (profileId, table) => comm.resolveVoiceSeat(profileId, table), isAtMatchEnd: (table) => comm.isAtMatchEnd(table), listRestoredTables: () => (matchModule === null ? comm.listVoiceRestoredTables() : matchModule.restoreVoiceFromStore()) },
    ],
    isConnectionOpen: (connectionId) => open.has(connectionId),
    sendToConnection: (connectionId, message) => { sent.push({ connectionId, message }) },
    isVipActive: (profileId) => vip.has(profileId),
    isCommunicationOpen: (profileId) => communicationOpen.has(profileId),
    isBanned: (profileId) => banned.has(profileId),
    getChatMuteStatus: (profileId) => (muted.has(profileId) ? { isMuted: true, mutedUntil: muted.get(profileId) ?? null } : { isMuted: false, mutedUntil: null }),
    env,
    log: () => {},
    reconcilerOptions: { scheduler: { setTimeout: () => 0, clearTimeout: () => {} }, now: () => Date.now(), retryBaseDelayMs: 1_000 },
  })

  // Куките — точно както в index.ts (резервация с isFullAdmin по роля), обвити с броячи „точно веднъж“.
  const hooks: DominoVoiceHooks = {
    reserve: (profileId) => {
      counts.reserve += 1
      const result = voice.reserveVoiceTable({ gameId: 'domino', profileId, isFullAdmin: roles.get(profileId) === 'admin' })
      return result.ok ? { ok: true, voiceTableId: result.voiceTableId } : { ok: false, message: result.message, voiceCode: result.code }
    },
    abortReservation: (id) => { bump(counts.abort, id); voice.abortReservation(id) },
    attachWaitingTable: (id, roomId, creator) => { bump(counts.attach, id); voice.attachWaitingTable(id, roomId, creator) },
    memberSeated: (id, profileId) => voice.onMemberSeated(id, profileId),
    memberRemoved: (id, profileId, reason) => { counts.removed.push({ voiceTableId: id, profileId, reason }); voice.onMemberRemoved(id, profileId, reason) },
    waitingEnded: (id, reason) => { bump(counts.ended, id); voice.onWaitingRoomEnded(id, reason) },
    matchStarted: (id, matchId) => { bump(counts.matchStarted, id); voice.onMatchStarted(id, matchId) },
    matchRemoved: (id) => { bump(counts.matchRemoved, id); voice.onMatchRemoved(id) },
    describeSpeak: (id, profileId) => voice.describeSpeakPreview(id, profileId),
  }
  comm = createDominoTableCommunication({
    voice: hooks,
    getRoomById: (roomId) => lobby.store.getRoomById(roomId),
    ...(matchSetup === null ? { getMatch: (matchId: string) => matches.get(matchId) } : {}),
    liveConnectionIdOf: (profileId) => [...connections].reverse().find(([id, connection]) => connection.profileId === profileId && connection.status === 'connected' && open.has(id))?.[0] ?? null,
    canProfileAccess: (profileId) => !denied.has(profileId),
    onError: (error) => { errors.push(error) },
  })
  let ids = 0
  lobby = createDominoLobby({
    createStore: (hooksFromLobby) => createDominoWaitingRoomsStore({
      clock: matchSetup === null ? clock : { now: () => matchSetup.clock.value, schedule: (callback, delayMs) => { const handle = matchSetup.scheduler.setTimer(callback, delayMs); return () => matchSetup.scheduler.clearTimer(handle) } },
      createId: () => `room-${(ids += 1)}`,
      isAdmissionOpen: () => true,
      ...(matchSetup === null ? {} : { isStartOpen: () => matchModule !== null && matchModule.isStartOpen() }),
      checkParticipation: (input) => state.verdict(input),
      // Шевът е ОТВОРЕН само в тази изолирана конструкция; продукционното свързване (index.ts) не го подава никога.
      ...(options.productionGate === true ? {} : { paidMatchesAvailable: true }),
      ...(options.maxLobbyRooms === undefined ? {} : { limits: { maxRooms: options.maxLobbyRooms } }),
      voice: comm.storePort,
      ...hooksFromLobby,
    }),
    communication: comm,
    getConnection: (id) => connections.get(id) ?? null,
    getSession: (id) => {
      const connection = connections.get(id)
      return connection?.profileId == null ? null : { account: { role: roles.get(connection.profileId) ?? 'marketing' }, profile: { profileId: connection.profileId } }
    },
    getProfileRole: (profileId) => roles.get(profileId) ?? 'marketing',
    getProfile: (profileId) => ({ displayName: `N-${profileId.slice(0, 6)}`, avatarUrl: null }),
    send: (connectionId, message) => { lobbyFrames.push({ connectionId, message }) },
    isFeatureEnabled: () => true,
    ...(matchSetup === null ? {} : { onStartClaimed: (claim: Parameters<NonNullable<Parameters<typeof createDominoLobby>[0]['onStartClaimed']>>[0]) => matchModule!.onStartClaimed(claim) }),
    onError: (error) => { errors.push(error) },
  })
  const matchFailures: string[] = []
  if (matchSetup !== null) {
    const { scheduler, clock: matchClock, store } = matchSetup
    matchModule = createDominoMatchModule({
      enabled: () => true,
      openStore: () => store,
      rooms: () => lobby.store,
      communication: comm,
      checkParticipation: (input) => state.verdict(input),
      canProfileAccess: (profileId) => !denied.has(profileId),
      notifyStartFailure: (roomId) => { matchFailures.push(roomId); lobby.notifyStartFailure(roomId) },
      scheduler: { setTimer: (callback, delayMs) => scheduler.setTimer(callback, delayMs), clearTimer: (handle) => scheduler.clearTimer(handle as never) },
      onError: (error) => { errors.push(error) },
      createRuntime: (runtimeOptions) => createDominoRuntimeWithDependencies({ clock: matchClock, scheduler, random: seeded(options.match?.seed ?? 7), seedSource: seeded((options.match?.seed ?? 7) + 1), seatRandom: seeded((options.match?.seed ?? 7) + 2) }, runtimeOptions),
      createRecovery: (dependencies, recoveryOptions) => createDominoRecoveryWithDependencies({ ...dependencies, scheduler, workClock: () => 0 }, recoveryOptions),
      createShutdown: (dependencies, shutdownOptions) => createDominoShutdownWithDependencies({ ...dependencies, scheduler, now: () => matchClock.value }, shutdownOptions),
      retryDelaysMs: [1000, 2000, 5000],
    })
  }

  if (options.boot !== false) voice.boot()

  // ── Помощници ──
  let connectionSeq = 0
  const world = {
    /** Етап 5Д: модулът на мачовете с фалшиво време (само при `options.match`). */
    match: matchSetup === null ? null : {
      module: matchModule!,
      store: matchSetup.store,
      /** Инжектиране на грешки в записа на мачовете (неясен COMMIT, BUSY). */
      fault: matchSetup.fault,
      clock: matchSetup.clock,
      scheduler: matchSetup.scheduler,
      failures: matchFailures,
      /** Пуска възстановяването (като след `httpServer.listen`) и чака готовност. */
      boot(): void {
        matchModule!.start()
        let waited = 0
        while (matchModule!.readiness() === 'recovering' || matchModule!.readiness() === 'initialization') {
          matchSetup.scheduler.advanceBy(250)
          waited += 250
          if (waited > 120_000) throw new Error('the match module did not become ready')
        }
      },
      pump(ms = 0): void { matchSetup.scheduler.advanceBy(ms) },
      info: (matchId: string) => matchModule!.parts().runtime?.getMatchInfo(matchId) ?? null,
      playToEnd(matchId: string, maxMs = 6 * 3_600_000): void {
        let waited = 0
        for (;;) {
          const current = matchModule!.parts().runtime?.getMatchInfo(matchId) ?? null
          if (current === null || current.lifecycle === 'finished') return
          matchSetup.scheduler.advanceBy(1000)
          waited += 1000
          if (waited > maxMs) throw new Error('the match did not finish')
        }
      },
      playUntilPhase(matchId: string, phase: string, maxMs = 6 * 3_600_000): boolean {
        let waited = 0
        for (;;) {
          const current = matchModule!.parts().runtime?.getMatchInfo(matchId) ?? null
          if (current !== null && current.phase === phase) return true
          if (current === null || current.lifecycle === 'finished') return false
          matchSetup.scheduler.advanceBy(250)
          waited += 250
          if (waited > maxMs) throw new Error('the phase was not reached')
        }
      },
      /** Процесът умира без спиране: таймерите му не се изпълняват повече и връзката към базата се затваря. */
      crash(): void { for (const timer of matchSetup.scheduler.pending()) timer.cancelled = true; try { if (matchSetup.database.isOpen) matchSetup.database.close() } catch { /* затворена */ } },
    },
    db, fake, voice, comm, lobby, hooks, counts, state, sent, lobbyFrames, vip, communicationOpen, banned, muted, roles, denied, connections, matches, env, errors, clock, open,
    /** Нова връзка на профила (като при вход през WebSocket). */
    connect(profileId: string, tag?: string): string {
      const id = tag ?? `conn-${(connectionSeq += 1)}`
      connections.set(id, { profileId, status: 'connected' })
      open.add(id)
      return id
    },
    /** Като index.ts при нова връзка на същия профил: старата е изместена (status 'disconnected'), гласовата услуга е уведомена. */
    displace(oldConnectionId: string): void {
      const connection = connections.get(oldConnectionId)
      if (connection !== undefined) connection.status = 'disconnected'
      voice.onGameConnectionDisplaced(oldConnectionId)
    },
    /** Затворена връзка: както в index.ts (гласът и лобито). */
    close(connectionId: string): void {
      open.delete(connectionId)
      lobby.onConnectionClosed(connectionId)
      voice.onGameConnectionClosed(connectionId)
      connections.delete(connectionId)
    },
    send(connectionId: string, message: DominoLobbyClientMessage): void { lobby.handle(connectionId, message) },
    create(connectionId: string, extra: Record<string, unknown> = {}, requestId?: string): void {
      lobby.handle(connectionId, { type: 'create_domino_room', ...(requestId === undefined ? {} : { requestId }), fields: { capacity: 4, entryFee: 5000, startMode: 'manual', turnSeconds: 15, waitMinutes: 15, locked: false, voiceEnabled: true, ...extra } })
    },
    join(connectionId: string, roomId: string): void { lobby.handle(connectionId, { type: 'join_domino_room', roomId }) },
    leave(connectionId: string, roomId: string): void { lobby.handle(connectionId, { type: 'leave_domino_room', roomId }) },
    kick(connectionId: string, roomId: string, targetProfileId: string): void { lobby.handle(connectionId, { type: 'remove_domino_room_player', roomId, targetProfileId }) },
    list(connectionId: string): void { lobby.handle(connectionId, { type: 'request_domino_rooms_list' }) },
    lastLobby(connectionId: string, type?: string): any { return [...lobbyFrames].reverse().find((frame) => frame.connectionId === connectionId && (type === undefined || frame.message.type === type))?.message },
    lobbyAfter(index: number, connectionId: string, type: string): any { return lobbyFrames.slice(index).find((frame) => frame.connectionId === connectionId && frame.message.type === type)?.message },
    voiceTo(connectionId: string, type: string, from = 0): any[] { return sent.slice(from).filter((entry) => entry.connectionId === connectionId && entry.message.type === type).map((entry) => entry.message) },
    presence(connectionId: string, profileId: string, voiceTableId: string, clientInstanceId = `ci-${connectionId}`): any {
      const from = sent.length
      voice.handlePresence(connectionId, profileId, { type: 'voice_presence', voiceTableId, clientInstanceId, onTableScreen: true })
      return sent.slice(from).reverse().find((entry) => entry.connectionId === connectionId && entry.message.type === 'voice_presence_result' && (entry.message as { voiceTableId?: string }).voiceTableId === voiceTableId)?.message
    },
    token: (profileId: string, voiceTableId: string, clientInstanceId: string): Promise<VoiceHttpResult> => call(voice.handleTokenRequest, profileId, voiceTableId, clientInstanceId),
    speak: (profileId: string, voiceTableId: string, clientInstanceId: string): Promise<VoiceHttpResult> => call(voice.handleSpeakAccessRequest, profileId, voiceTableId, clientInstanceId),
    tableRow: (voiceTableId: string) => db.voiceStore.getVoiceTable(voiceTableId),
    activeDominoTables: (): number => (db.raw.prepare(`SELECT COUNT(*) AS n FROM voice_tables WHERE game_id = 'domino' AND status = 'active'`).get() as { n: number }).n,
    allDominoTables: (): number => (db.raw.prepare(`SELECT COUNT(*) AS n FROM voice_tables WHERE game_id = 'domino'`).get() as { n: number }).n,
    allTables: (): number => (db.raw.prepare(`SELECT COUNT(*) AS n FROM voice_tables`).get() as { n: number }).n,
    entitledAt: (voiceTableId: string, profileId: string): string | null | undefined => (db.raw.prepare('SELECT speaking_entitled_at AS at FROM voice_table_memberships WHERE voice_table_id = ? AND profile_id = ? ORDER BY started_at DESC LIMIT 1').get(voiceTableId, profileId) as { at: string | null } | undefined)?.at,
    dispose(): void { try { voice.dispose() } catch { /* вече */ } },
  }
  function call(fn: VoiceChatService['handleTokenRequest'], profileId: string, voiceTableId: string, clientInstanceId: string): Promise<VoiceHttpResult> {
    return new Promise((done, fail) => {
      let result: VoiceHttpResult | null = null
      fn({ profileId, voiceTableId, clientInstanceId }, (r) => { result = r }).then(() => (result === null ? fail(new Error('без отговор')) : done(result)), fail)
    })
  }
  return world
}

export type VoiceWorld = Awaited<ReturnType<typeof createVoiceWorld>>

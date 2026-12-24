/**
 * Изолирана тестова конструкция за лобито на Домино (Етап 5В): реален WebSocket сървър (`ws`) + РЕАЛНИЯТ парсер на съобщенията + реалното лоби и хранилище на Домино +
 * реалните общи услуги за текстов чат, покани и известие за нова маса. Подменени са само източниците на данни (профили, роли, приятелства, баланс, други игри) и часовникът.
 *
 * Защо отделна конструкция: в production преградата за платени мачове е затворена (Етап 5А) и масата не може да се създаде; шевът `paidMatchesAvailable` се подава САМО тук,
 * на хранилището — никога на index.ts и никога на лобито. Проверката `checkTableLobbyRealStage5V.ts` доказва production свързването с РЕАЛНИЯ сървър.
 *
 * Не е проверка сама по себе си. Името нарочно не съдържа „omino“: реалните общи услуги въвличат общи файлове със стари неизползвани локални променливи, а строгата проверка на
 * Домино (docs/domino-architecture.md, handoff) остава чиста.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import WebSocket, { WebSocketServer, type RawData } from 'ws'
import { createPrivateRoomChatStore } from '../src/game/privateRoomChatStore.js'
import { createPrivateTableCreatedNotifier } from '../src/notifications/privateTableCreatedNotice.js'
import { parseClientMessage } from '../src/protocol/parseClientMessage.js'
import { createGameTableRegistry, type GameTableAdapter } from '../src/tables/gameTableRegistry.js'
import { createTableChatService } from '../src/tables/tableChatService.js'
import { createTableInviteService } from '../src/tables/tableInviteService.js'
import { createDominoLobby } from '../src/games/domino/integration/dominoLobby.js'
import { DOMINO_LOBBY_MESSAGE_TYPES, type DominoLobbyClientMessage } from '../src/games/domino/protocol/dominoLobbyProtocol.js'
import { createDominoParticipationCheck, createDominoWaitingRoomsStore, type DominoCrossGameFinding, type DominoStartClaim, type DominoWaitingRoom } from '../src/games/domino/tables/index.js'
import { createClock } from './dominoTablesTestRig.js'

export type HarnessUser = {
  profileId: string
  role: string
  displayName: string
  level: number
  balance: number
  /** Профилите, с които е приятел (двупосочно се попълва от `befriend`). */
  friends: Set<string>
}

export type Frame = Record<string, any>

/** Клиент: реална WebSocket връзка + записани кадри + бариера за отрицателни проверки. */
export class TestClient {
  readonly frames: Frame[] = []
  closed = false
  connectionId = ''
  constructor(readonly ws: WebSocket, readonly user: HarnessUser) {
    ws.on('message', (raw: RawData) => {
      const frame = JSON.parse(raw.toString()) as Frame
      if (frame.type === 'connected') this.connectionId = String(frame.connectionId)
      this.frames.push(frame)
    })
    ws.on('close', () => { this.closed = true })
    ws.on('error', () => { /* затваряне/отказ на връзка е част от сценариите */ })
  }
  send(message: unknown): void { this.ws.send(JSON.stringify(message)) }
  sendRaw(text: string): void { this.ws.send(text) }
  /** Позиция в потока от кадри (за „от тук нататък“). */
  mark(): number { return this.frames.length }
  since(from: number, type?: string): Frame[] { return this.frames.slice(from).filter((frame) => type === undefined || frame.type === type) }
  async until<T>(label: string, find: () => T | undefined | null | false, timeoutMs = 4000): Promise<T> {
    const end = Date.now() + timeoutMs
    for (;;) {
      const value = find()
      if (value) return value as T
      if (Date.now() > end) throw new Error(`timeout: ${label}; frames=${JSON.stringify(this.frames.slice(-6)).slice(0, 1200)}`)
      await new Promise<void>((done) => setTimeout(done, 5))
    }
  }
  /** Чака кадър от тип (по избор с условие) след позиция. */
  async next(type: string, from: number, where: (frame: Frame) => boolean = () => true): Promise<Frame> {
    return this.until(`${type} from ${from}`, () => this.frames.slice(from).find((frame) => frame.type === type && where(frame)))
  }
  /**
   * Всичко, изпратено досега от този клиент, е обработено и отговорите са получени. Сървърът обработва съобщенията на една връзка по ред; общата услуга за покани отговаря на
   * `request_table_invite_state` винаги (само четене), затова отговорът е бариера.
   */
  async barrier(): Promise<void> {
    const count = (): number => this.frames.filter((frame) => frame.type === 'table_invite_state').length
    const before = count()
    this.send({ type: 'request_table_invite_state', gameId: 'domino' })
    await this.until('barrier', () => count() > before)
  }
  async close(): Promise<void> {
    if (this.closed) return
    await new Promise<void>((done) => { this.ws.once('close', () => done()); this.ws.close() })
  }
}

type ServerConnection = { id: string; profileId: string; status: 'connected' | 'disconnected'; socket: WebSocket }

export type HarnessOptions = {
  /** Подава шева на 5А на ХРАНИЛИЩЕТО (само тук). false → продукционната преграда (всичко се отказва). По подразбиране true. */
  paid?: boolean
  featureEnabled?: boolean
  /** Оркестратор на старта (5Д): записва претенциите; без него лобито връща претенцията и казва `domino_start_unavailable`. */
  recordClaims?: boolean
}

export async function startLobbyHarness(options: HarnessOptions = {}) {
  const clock = createClock()
  const users = new Map<string, HarnessUser>()
  const connections = new Map<string, ServerConnection>()
  const state = {
    featureEnabled: options.featureEnabled !== false,
    open: true,
    shuttingDown: false,
    /** Участие в друга игра (профил → местоположение) или недостъпна проверка. */
    otherGame: new Map<string, Readonly<Record<string, unknown>> | 'unavailable'>(),
    activeFees: new Set<number>([5000, 10_000]),
    blocked: new Set<string>(),
    /** Профили, чиято връзка е жива, но без авторитетна сесия (изтекла/отнета). */
    sessionless: new Set<string>(),
    claims: [] as Array<{ claim: DominoStartClaim; room: DominoWaitingRoom }>,
    errors: [] as unknown[],
    notices: [] as Array<{ to: string; message: Frame }>,
  }
  let idSeq = 0
  let connSeq = 0
  let userSeq = 0

  const send = (connectionId: string, message: unknown): void => {
    const connection = connections.get(connectionId)
    if (connection !== undefined && connection.socket.readyState === WebSocket.OPEN) connection.socket.send(JSON.stringify(message))
  }
  const sendToProfile = (profileId: string, message: unknown): void => {
    for (const connection of connections.values()) if (connection.profileId === profileId && connection.status === 'connected') send(connection.id, message)
  }

  const participation = createDominoParticipationCheck({
    crossGame: (profileId): DominoCrossGameFinding => {
      const other = state.otherGame.get(profileId)
      if (other === 'unavailable') return { status: 'unavailable' }
      return other === undefined ? { status: 'free' } : { status: 'committed', location: other }
    },
    getPlayerLevel: (profileId) => users.get(profileId)?.level ?? null,
    admission: {
      catalog: {
        getActiveLevel: (fee) => (state.activeFees.has(fee) ? { entryFee: fee, minLevel: 1, isEnabled: true, siteCommissionBps: 2500, commissionSource: 'override' as const } : null),
      },
      eligibility: {
        getRoom: (fee) => ({ stakeAmount: fee, minLevel: 1, isEnabled: state.activeFees.has(fee) }),
        hasEnoughBalance: (profileId, fee) => (users.get(profileId)?.balance ?? 0) >= fee,
      },
    },
    // Шевът на 5А за порта: само тук (в production никой не го подава).
    ...(options.paid === false ? {} : { paidMatchesAvailable: true }),
  })

  const lobby = createDominoLobby({
    createStore: (hooks) => createDominoWaitingRoomsStore({
      clock,
      createId: () => `id${(idSeq += 1)}`,
      isAdmissionOpen: () => state.open,
      checkParticipation: participation,
      ...(options.paid === false ? {} : { paidMatchesAvailable: true }),
      ...hooks,
    }),
    getConnection: (connectionId) => connections.get(connectionId) ?? null,
    getSession: (connectionId) => {
      const connection = connections.get(connectionId)
      const user = connection === undefined ? undefined : users.get(connection.profileId)
      return connection === undefined || connection.status !== 'connected' || user === undefined || state.sessionless.has(user.profileId)
        ? null
        : { account: { role: user.role }, profile: { profileId: user.profileId } }
    },
    getProfileRole: (profileId) => users.get(profileId)?.role ?? null,
    getProfile: (profileId) => { const user = users.get(profileId); return user === undefined ? null : { displayName: user.displayName, avatarUrl: null } },
    send: (connectionId, message) => send(connectionId, message),
    isFeatureEnabled: () => state.featureEnabled,
    sendCrossGameBlocked: (connectionId, location) => { send(connectionId, { type: 'cross_game_commitment_blocked', message: 'Вече участвате в друга игра.', location }); return true },
    onRoomCreated: (room) => {
      const creator = users.get(room.creatorProfileId)
      notifier.notify({ gameId: 'domino', tableId: room.id, creatorProfileId: room.creatorProfileId, creatorDisplayName: creator?.displayName ?? '', creatorAvatarUrl: null })
    },
    onRoomClosed: (room) => {
      tableInvites.clearTable('domino', room.id)
      tableChat.clearTable('domino', room.id)
    },
    ...(options.recordClaims === true ? { onStartClaimed: (claim: DominoStartClaim, room: DominoWaitingRoom) => { state.claims.push({ claim, room }) } } : {}),
    onError: (error) => { state.errors.push(error) },
  })

  const dominoAdapter: GameTableAdapter = { gameId: 'domino', chatDelivery: 'table', findMembership: (connectionId) => lobby.findChatMembership(connectionId) }
  const tableChat = createTableChatService({
    registry: createGameTableRegistry([dominoAdapter]),
    store: createPrivateRoomChatStore(),
    getConnectionProfileId: (connectionId) => connections.get(connectionId)?.profileId,
    getMuteSnapshot: () => ({ isMuted: false }),
    send: (connectionId, message) => send(connectionId, message),
    mutedMessage: 'muted',
  })
  const tableInvites = createTableInviteService({
    adapters: [lobby.inviteAdapter],
    areFriends: (profileId, otherProfileId) => users.get(profileId)?.friends.has(otherProfileId) === true,
    isBlockedEitherWay: (profileId, otherProfileId) => state.blocked.has(`${profileId}|${otherProfileId}`) || state.blocked.has(`${otherProfileId}|${profileId}`),
    getPublicProfile: (profileId) => { const user = users.get(profileId); return user === undefined ? null : { displayName: user.displayName, avatarUrl: null } },
    sendToProfile,
    sendToConnection: (connectionId, message) => send(connectionId, message),
    now: clock.now,
    schedule: clock.schedule,
    createId: () => `inv${(idSeq += 1)}`,
    onError: (error) => { state.errors.push(error) },
  })
  const notifier = createPrivateTableCreatedNotifier({
    games: { domino: { canReceive: (recipient) => lobby.canConnectionAccess(recipient.connectionId) } },
    listRecipients: () => [...connections.values()].filter((connection) => connection.status === 'connected').map((connection) => ({ connectionId: connection.id, profileId: connection.profileId })),
    isInActiveGame: () => false,
    send: (connectionId, message) => { send(connectionId, message) },
  })

  // ── Сървърът: същата последователност като index.ts за съобщенията, които засягат Домино ──
  const http = createServer()
  const wss = new WebSocketServer({ server: http })
  wss.on('connection', (socket, request) => {
    const profileId = new URL(request.url ?? '/', 'http://x').searchParams.get('profile') ?? ''
    const user = users.get(profileId)
    if (user === undefined) { socket.close(); return }
    connSeq += 1
    const connection: ServerConnection = { id: `conn${connSeq}`, profileId, status: 'connected', socket }
    // Нова връзка изтласква старата (както displaceProfileConnections): старата остава отворена, но не е 'connected' — закъснели команди от нея трябва да се игнорират.
    for (const other of connections.values()) {
      if (other.profileId === profileId && other.status === 'connected') {
        other.status = 'disconnected'
        send(other.id, { type: 'session_displaced' })
      }
    }
    connections.set(connection.id, connection)
    socket.on('close', () => {
      lobby.onConnectionClosed(connection.id)
      connections.delete(connection.id)
    })
    send(connection.id, { type: 'connected', connectionId: connection.id })
    socket.on('message', (raw: RawData) => {
      const text = raw.toString()
      const message = parseClientMessage(text)
      if (message === null) {
        let parsed: unknown = null
        try { parsed = JSON.parse(text) } catch { /* невалиден JSON */ }
        const type = typeof parsed === 'object' && parsed !== null ? (parsed as { type?: unknown }).type : undefined
        if (typeof type === 'string' && DOMINO_LOBBY_MESSAGE_TYPES.has(type)) lobby.rejectInvalid(connection.id, parsed)
        else send(connection.id, { type: 'error', message: 'Invalid message payload.' })
        return
      }
      if (DOMINO_LOBBY_MESSAGE_TYPES.has(message.type)) {
        lobby.handle(connection.id, message as DominoLobbyClientMessage, state.shuttingDown)
        return
      }
      const connectedProfileId = connections.get(connection.id)?.profileId
      switch (message.type) {
        case 'subscribe_table_chat': tableChat.subscribe(connection.id, { protocol: 'table', gameId: message.gameId, tableId: message.tableId }); return
        case 'send_table_chat_message':
          tableChat.sendMessage(connection.id, { protocol: 'table', gameId: message.gameId, tableId: message.tableId, body: message.body, ...(message.requestId ? { requestId: message.requestId } : {}) })
          return
        case 'invite_to_table': tableInvites.invite(connection.id, connectedProfileId, { gameId: message.gameId, tableId: message.tableId, toProfileIds: message.toProfileIds }); return
        case 'cancel_table_invite': tableInvites.cancel(connection.id, connectedProfileId, { gameId: message.gameId, inviteId: message.inviteId }); return
        case 'request_table_invite_state': tableInvites.state(connection.id, connectedProfileId, { gameId: message.gameId }); return
        case 'respond_table_invite': tableInvites.respond(connection.id, connectedProfileId, { gameId: message.gameId, inviteId: message.inviteId, accept: message.accept }); return
        default: send(connection.id, { type: 'error', message: 'unsupported in harness' })
      }
    })
  })
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', () => done()))
  const port = (http.address() as AddressInfo).port

  const clients: TestClient[] = []
  return {
    clock, lobby, store: lobby.store, state, users, tableInvites, tableChat,
    addUser(role: string, extra: Partial<HarnessUser> = {}): HarnessUser {
      userSeq += 1
      const user: HarnessUser = { profileId: `u${userSeq}`, role, displayName: `User${userSeq}`, level: 5, balance: 1_000_000, friends: new Set(), ...extra }
      users.set(user.profileId, user)
      return user
    },
    befriend(a: HarnessUser, b: HarnessUser): void { a.friends.add(b.profileId); b.friends.add(a.profileId) },
    async connect(user: HarnessUser): Promise<TestClient> {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/?profile=${encodeURIComponent(user.profileId)}`)
      const client = new TestClient(ws, user)
      clients.push(client)
      await new Promise<void>((done, reject) => { ws.once('open', () => done()); ws.once('error', reject) })
      await client.until('connected', () => client.frames.some((frame) => frame.type === 'connected'))
      return client
    },
    /** Сървърната страна на връзка (за проверки на състоянието). */
    serverConnection: (connectionId: string): ServerConnection | undefined => connections.get(connectionId),
    async stop(): Promise<void> {
      for (const client of clients) client.ws.terminate()
      lobby.shutdown()
      tableInvites.shutdown()
      await new Promise<void>((done) => wss.close(() => done()))
      await new Promise<void>((done) => http.close(() => done()))
    },
  }
}

export type LobbyHarness = Awaited<ReturnType<typeof startLobbyHarness>>

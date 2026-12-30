// Домино — лоби и чакални (Етап 5В): обработчик на съобщенията, разпращане на състоянието и адаптери към общите услуги. Тънък модул: цялата логика на масите е в
// `tables/dominoWaitingRoomsStore.ts` (Етап 5Б), този модул само превежда съобщения и известия. В `index.ts` остават регистрации и няколко реда лепило.
//
// Принципи:
//   - Всяка команда се оценява спрямо АВТОРИТЕТНОТО състояние: профилът е от автентикираната връзка (никога от съобщението), ролята — от сесията (`evaluateDominoAccess`:
//     флагът е първи, после сесия, после роля), мястото — от хранилището по връзка. Команда от изместена/остаряла връзка (`status !== 'connected'`) се игнорира без отговор.
//   - Командата към маса носи `roomId` и се изпълнява само ако е ТАЗИ маса на връзката — закъсняла команда към друга маса не засяга сегашната.
//   - Откази: един тип `domino_error` с код, съобщение, `requestId` (ако е подаден) и `field` (при невалидна заявка). Достъпът по флаг/роля се отказва с ЕДИН и същ код
//     (`domino_not_available`) — отказът не разкрива дали играта е изключена или профилът няма роля. Изключение: седнал участник може да напусне масата и без достъп.
//   - Състоянието към клиентите се извежда от потока известия на хранилището (една точка на истина); командите отговарят само с откази. Списъкът се разпраща на абонираните връзки
//     слят в един микротакт (няколко известия от едно действие → един списък).
//   - Не се използват нови общи услуги: чат (`table_chat_*`), покани (`table_invite_*`), известие за нова маса (`private_room_created_notice`) и ангажименти между игри
//     (`session_in_game`, `cross_game_commitment_blocked`) са общите — тук са само адаптерите.
//   - Гласов чат на масата (Етап 5Г): `communication` получава всяко известие на хранилището преди клиентите (гласът следва авторитетното състояние), а изгледът към седнал участник носи `voiceTableId` и
//     `voiceSpeak` (поканата за микрофона — както в останалите игри). Резервацията е в хранилището (порт `voice`), отказът носи `voiceCode`; публичният списък никога не носи гласови данни.
//   - Реалният старт на мач е Етап 5Д (integration/dominoMatchOrchestrator.ts): при претенция се вика `onStartClaimed`; без него претенцията веднага се връща и участниците получават `domino_start_unavailable`.
//     Асинхронните неуспехи на оркестратора се съобщават през `notifyStartFailure`; при успех участниците получават `domino_room_left` с причина 'started' и `matchId`.
//
// Модулът не знае за преградата за платени мачове: хранилището се подава отвън (`createStore`) — шевът на тестовете е само в тестовата конструкция, никога тук и никога в production.

import { evaluateDominoAccess, type DominoAccessSession } from '../tables/dominoAccess.js'
import { isDominoTestFeatureEnabled } from '../tables/dominoFeatureFlag.js'
import { DOMINO_GAME_ID, parseDominoTableRequest } from '../tables/dominoTableConfig.js'
import type { DominoRoomFailure, DominoRoomCloseReason, DominoStartClaim, DominoWaitingRoom, DominoWaitingRoomEvent, DominoWaitingRoomsStore } from '../tables/dominoWaitingRoomsStore.js'
import { toDominoRoomListView, toDominoRoomListViews, toDominoTableInviteView, type DominoTableInviteView } from '../tables/dominoWaitingRoomViews.js'
import type { DominoGameListView, DominoGamesListMessage, DominoLobbyClientMessage, DominoLobbyServerMessage, DominoRoomLeftReason, DominoRoomVoiceSpeak } from '../protocol/dominoLobbyProtocol.js'
import { DOMINO_FINISHED_VISIBILITY_HOURS, DOMINO_LOBBY_GAMES_LIMIT, DOMINO_LOBBY_ID_MAX_LENGTH, readDominoRequestId } from '../protocol/dominoLobbyProtocol.js'

export type DominoLobbyConnection = { profileId: string | null; status: string }
export type DominoLobbyProfile = { displayName: string; avatarUrl: string | null }

/** Мач за разделите „Играещи“/„Приключили“ така, както го дава трайното хранилище (през модула на мачовете): публични данни, играчите по места. */
export type DominoLobbyGameRecord = {
  matchId: string
  capacity: 2 | 4
  entryFee: number
  startedAt: number
  finishedAt: number | null
  winnerProfileId: string | null
  /** Мач с гласов чат (знак; идентификаторът на гласовата маса не излиза от сървъра). */
  voice: boolean
  players: ReadonlyArray<{ profileId: string; seat: number }>
}
/** `available: false` — хранилището на мачовете не е достъпно: празният списък НЕ е доказателство, че няма мачове (лобито не разпраща такъв списък). */
export type DominoLobbyGamesSource = { available: boolean; playing: readonly DominoLobbyGameRecord[]; finished: readonly DominoLobbyGameRecord[] }
/** Профил, изтрит от системата, е заменен в приключилите мачове с несвързан заместител `deleted-…` — той няма име и снимка. */
const DELETED_PROFILE_PREFIX = 'deleted-'

/** Членство за общия текстов чат (структурно съвпада с `GameTableMembership` на `tables/gameTableRegistry.ts`). */
export type DominoChatMembership = {
  tableId: string
  member: { profileId: string | null; displayName: string }
  recipientConnectionIds: readonly string[]
}

/** Адаптер за общата услуга за покани (структурно съвпада с `TableInviteGameAdapter` на `tables/tableInviteService.ts`; съвместимостта е доказана с реалната услуга). */
export type DominoInviteAdapter = {
  gameId: string
  findSeatedTable: (connectionId: string, profileId: string) => DominoTableInviteView | null
  getTable: (tableId: string) => DominoTableInviteView | null
  authorize: (tableId: string, profileId: string) => boolean
  canAccessGame: (profileId: string) => boolean
  listTables: () => readonly DominoTableInviteView[]
}

/** Гласовият слой на масата (Етап 5Г; `dominoTableCommunication`): получава ВСЯКО известие на хранилището ПРЕДИ клиентите и дава гласовата маса за седнал участник. Грешка се докладва и не пречи на масата. */
export type DominoLobbyCommunication = {
  onStoreEvent: (event: DominoWaitingRoomEvent) => void
  roomVoiceFor: (room: DominoWaitingRoom, profileId: string) => { voiceTableId: string; voiceSpeak: DominoRoomVoiceSpeak | null } | null
}

export type DominoLobbyDeps = {
  /** Създава хранилището с куките на лобито. Продукцията подава реалния часовник, генератор и порт за участие БЕЗ шева за платени мачове; тестът — своя конструкция. */
  createStore: (hooks: { onEvent: (event: DominoWaitingRoomEvent) => void; onError: (error: unknown) => void }) => DominoWaitingRoomsStore
  getConnection: (connectionId: string) => DominoLobbyConnection | null
  /** Авторитетната сесия на връзката (валидна, неотменена); null — няма. */
  getSession: (connectionId: string) => DominoAccessSession
  /** Ролята на акаунта по профил (за покани и известия, без сесия). */
  getProfileRole: (profileId: string) => string | null
  getProfile: (profileId: string) => DominoLobbyProfile | null
  send: (connectionId: string, message: DominoLobbyServerMessage) => void
  /**
   * „Играещи“ и „Приключили“: играещите и приключилите от `finishedSinceMs` насам (най-много `limit` във всеки списък, най-новите първи) — от трайното хранилище на мачовете (само четене).
   * Липсва `games` → разделите са винаги празни. Грешка се докладва и не пречи на лобито (списък не се разпраща).
   */
  games?: {
    list: (finishedSinceMs: number, limit: number) => DominoLobbyGamesSource
    /** Часовникът за прозореца на приключилите (подава се отвън: тук няма реален часовник; тестовете подават фалшив). Задължителен, щом има списък. */
    now: () => number
  }
  isFeatureEnabled?: () => boolean
  /** Общият попъп „Вече участвате в друга игра“ (`cross_game_commitment_blocked`); true — изпратен. */
  sendCrossGameBlocked?: (connectionId: string, location: Readonly<Record<string, unknown>>) => boolean
  /** Нова ОТКЛЮЧЕНА маса → общото известие „[Никнейм] създаде маса за [Игра]“. Грешка се докладва и не пречи на масата. */
  onRoomCreated?: (room: DominoWaitingRoom) => void
  /** Масата вече не е в чакалнята (старт, изтичане, затваряне) → поканите и чатът ѝ приключват. */
  onRoomClosed?: (room: DominoWaitingRoom, reason: DominoRoomCloseReason) => void
  /** Претенция за старт (Етап 5Д). Липсва → претенцията се връща и участниците се уведомяват. */
  onStartClaimed?: (claim: DominoStartClaim, room: DominoWaitingRoom) => void
  /** Гласов чат на масата (Етап 5Г). Липсва → масите са без глас (и `voiceEnabled` се отказва от хранилището без порт). */
  communication?: DominoLobbyCommunication
  onError?: (error: unknown) => void
}

const MESSAGES: Record<string, string> = {
  unauthenticated: 'Трябва да влезеш в профила си.',
  domino_not_available: 'Домино не е достъпно за този профил.',
  server_unavailable: 'Домино не е достъпно в момента. Опитай отново.',
  invalid_input: 'Невалидно съобщение.',
  profile_not_found: 'Профилът не беше намерен.',
  domino_start_unavailable: 'Стартът на играта все още не е достъпен.',
  invalid_request: 'Невалидна заявка за маса.',
  unknown_field: 'Заявката съдържа непознато поле.',
  invalid_capacity: 'Невалиден брой играчи: само 2 или 4.',
  invalid_entry_fee: 'Невалиден вход.',
  invalid_start_mode: 'Изберете ръчен или автоматичен старт.',
  invalid_turn_seconds: 'Невалидно време за ход.',
  invalid_wait_minutes: 'Изберете срок за изчакване на масата: 5, 10, 15 или 30 минути.',
  invalid_locked: 'Невалидна стойност за заключване.',
  invalid_voice_enabled: 'Невалидна стойност за гласов чат.',
}

const LEFT_REASON: Record<string, DominoRoomLeftReason> = { left: 'left', removed: 'removed', released: 'released' }

export function createDominoLobby(deps: DominoLobbyDeps) {
  const isFeatureEnabled = deps.isFeatureEnabled ?? isDominoTestFeatureEnabled
  /** Връзки, които са поискали списъка (получават го при всяка промяна, докато имат достъп и са живи). */
  const subscribers = new Set<string>()
  /** Връзки, които са поискали „Играещи“/„Приключили“ (получават ги при всяка промяна на мачовете, докато имат достъп и са живи). */
  const gamesSubscribers = new Set<string>()
  let listBroadcastPending = false
  let gamesBroadcastPending = false
  let stopped = false

  function report(cause: unknown): void {
    try { deps.onError?.(cause) } catch { /* грешката на самия отчет не се разпространява */ }
  }
  function send(connectionId: string | null, message: DominoLobbyServerMessage): void {
    if (connectionId === null) return
    try { deps.send(connectionId, message) } catch (cause) { report(cause) }
  }
  function sendError(connectionId: string, code: string, options: { message?: string; requestId?: string; field?: string | null; voiceCode?: string } = {}): void {
    send(connectionId, {
      type: 'domino_error',
      code,
      message: options.message ?? MESSAGES[code] ?? MESSAGES.invalid_input!,
      ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
      ...(options.field === undefined ? {} : { field: options.field }),
      ...(options.voiceCode === undefined ? {} : { voiceCode: options.voiceCode }),
    })
  }
  function replyFailure(connectionId: string, failure: DominoRoomFailure, requestId: string | undefined): void {
    if (failure.code === 'cross_game_commitment_blocked' && failure.location !== undefined) {
      let shown = false
      try { shown = deps.sendCrossGameBlocked?.(connectionId, failure.location) === true } catch (cause) { report(cause) }
      if (shown) return
    }
    sendError(connectionId, failure.code, { message: failure.message, ...(requestId === undefined ? {} : { requestId }), ...(failure.field === undefined ? {} : { field: failure.field }), ...(failure.voiceCode === undefined ? {} : { voiceCode: failure.voiceCode }) })
  }

  // ── Достъп ──
  function sessionOf(connectionId: string): DominoAccessSession {
    try { return deps.getSession(connectionId) } catch (cause) { report(cause); return null }
  }
  type Access = { allowed: true; profileId: string } | { allowed: false; code: 'unauthenticated' | 'domino_not_available'; profileId: string | null }
  /** Профилът е от връзката; ролята и флагът — от общата проверка на 5А; сесията трябва да е на същия профил. */
  function accessOf(connectionId: string): Access {
    const connection = deps.getConnection(connectionId)
    const profileId = connection?.profileId ?? null
    const session = sessionOf(connectionId)
    const decision = evaluateDominoAccess(session, isFeatureEnabled)
    if (!decision.allowed) {
      // Флагът и ролята → един и същ отказ (без разкриване на причината); липсваща сесия при включен флаг → unauthenticated.
      return { allowed: false, code: decision.reason === 'unauthenticated' ? 'unauthenticated' : 'domino_not_available', profileId }
    }
    if (profileId === null || session?.profile.profileId !== profileId) return { allowed: false, code: 'unauthenticated', profileId }
    return { allowed: true, profileId }
  }
  function canProfileAccess(profileId: string): boolean {
    try {
      const role = deps.getProfileRole(profileId)
      return role !== null && evaluateDominoAccess({ account: { role }, profile: { profileId } }, isFeatureEnabled).allowed
    } catch (cause) {
      report(cause)
      return false
    }
  }

  // ── Известия към клиентите (от потока на хранилището) ──
  /** Състоянието на масата за седнал участник: изгледът + (само за маса с глас) гласовата маса и решението за говорене — по същия механизъм като в останалите игри. Публичният списък никога не ги носи. */
  function roomUpdateFor(room: DominoWaitingRoom, profileId: string): DominoLobbyServerMessage {
    let voice: ReturnType<DominoLobbyCommunication['roomVoiceFor']> = null
    if (room.voiceTableId !== null && deps.communication !== undefined) {
      try { voice = deps.communication.roomVoiceFor(room, profileId) } catch (cause) { report(cause) }
    }
    return { type: 'domino_room_updated', room: toDominoRoomListView(room, profileId), ...(voice === null ? {} : { voiceTableId: voice.voiceTableId, voiceSpeak: voice.voiceSpeak }) }
  }
  function sendRoomToMembers(room: DominoWaitingRoom): void {
    for (const member of room.members) send(member.connectionId, roomUpdateFor(room, member.profileId))
  }
  function listMessageFor(profileId: string, requestId?: string): DominoLobbyServerMessage {
    return {
      type: 'domino_rooms_list',
      ...(requestId === undefined ? {} : { requestId }),
      rooms: toDominoRoomListViews(store.listRooms(), profileId),
      ownRoomId: store.getRoomByProfileId(profileId)?.id ?? null,
    }
  }
  // ── „Играещи“ / „Приключили“ ──
  /**
   * Списъкът на мачовете — еднакъв за всички получатели (публични данни), затова се строи ВЕДНЪЖ на разпращане. Имената и снимките са от публичните профили (веднъж на профил);
   * изтрит/непознат профил → `null`. Недостъпно хранилище или грешка → `null` (нищо не се разпраща: празният списък не е доказателство). Не хвърля.
   */
  function buildGamesMessage(requestId?: string): DominoGamesListMessage | null {
    if (deps.games === undefined) return { type: 'domino_games_list', ...(requestId === undefined ? {} : { requestId }), playing: [], finished: [] }
    let source: DominoLobbyGamesSource
    let serverNow: number
    try {
      serverNow = deps.games.now()
      const finishedSince = Math.max(0, serverNow - DOMINO_FINISHED_VISIBILITY_HOURS * 3_600_000)
      source = deps.games.list(finishedSince, DOMINO_LOBBY_GAMES_LIMIT)
    } catch (cause) { report(cause); return null }
    if (!source.available) return null
    const profiles = new Map<string, DominoLobbyProfile | null>()
    const profileOf = (profileId: string): DominoLobbyProfile | null => {
      if (profileId.startsWith(DELETED_PROFILE_PREFIX)) return null
      if (!profiles.has(profileId)) {
        let found: DominoLobbyProfile | null = null
        try { found = deps.getProfile(profileId) } catch (cause) { report(cause) }
        profiles.set(profileId, found)
      }
      return profiles.get(profileId) ?? null
    }
    const view = (game: DominoLobbyGameRecord, status: 'playing' | 'finished'): DominoGameListView => ({
      matchId: game.matchId,
      status,
      capacity: game.capacity,
      entryFee: game.entryFee,
      players: [...game.players].sort((a, b) => a.seat - b.seat).map((player) => {
        const profile = profileOf(player.profileId)
        return { profileId: player.profileId, displayName: profile?.displayName ?? null, avatarUrl: profile?.avatarUrl ?? null }
      }),
      winnerProfileId: status === 'finished' ? game.winnerProfileId : null,
      startedAt: game.startedAt,
      finishedAt: status === 'finished' ? game.finishedAt : null,
      ...(status === 'playing' && game.voice ? { voice: true as const } : {}),
    })
    return {
      type: 'domino_games_list',
      ...(requestId === undefined ? {} : { requestId }),
      serverNow,
      playing: source.playing.map((game) => view(game, 'playing')),
      finished: source.finished.map((game) => view(game, 'finished')),
    }
  }
  /** Мачовете са се променили (старт, край, анулиране): списъкът се разпраща на абонираните връзки, слят в един микротакт. Без абонати не се чете нищо. Не хвърля. */
  function notifyGamesChanged(): void {
    if (gamesBroadcastPending || stopped || gamesSubscribers.size === 0) return
    gamesBroadcastPending = true
    queueMicrotask(() => {
      gamesBroadcastPending = false
      if (!stopped) broadcastGames()
    })
  }
  function broadcastGames(): void {
    const recipients: string[] = []
    for (const connectionId of [...gamesSubscribers]) {
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected' || !accessOf(connectionId).allowed) { gamesSubscribers.delete(connectionId); continue }
      recipients.push(connectionId)
    }
    if (recipients.length === 0) return
    const message = buildGamesMessage()
    if (message === null) return
    for (const connectionId of recipients) send(connectionId, message)
  }

  function markListDirty(): void {
    if (listBroadcastPending || stopped) return
    listBroadcastPending = true
    queueMicrotask(() => {
      listBroadcastPending = false
      if (!stopped) broadcastList()
    })
  }
  function broadcastList(): void {
    for (const connectionId of [...subscribers]) {
      const connection = deps.getConnection(connectionId)
      const access = accessOf(connectionId)
      if (connection === null || connection.status !== 'connected' || !access.allowed) { subscribers.delete(connectionId); continue }
      send(connectionId, listMessageFor(access.profileId))
    }
  }

  function handleStoreEvent(event: DominoWaitingRoomEvent): void {
    // Гласът се обновява ПРЕДИ клиентите: изгледът към участника носи решението за говорене от вече съгласуваното състояние.
    if (deps.communication !== undefined) {
      try { deps.communication.onStoreEvent(event) } catch (cause) { report(cause) }
    }
    switch (event.type) {
      case 'room_created':
      case 'member_joined':
      case 'start_state_changed':
        sendRoomToMembers(event.room)
        markListDirty()
        return
      case 'member_left': {
        if (event.reason === 'room_closed') return // известието за закриване на масата следва (room_closed)
        send(event.member.connectionId, { type: 'domino_room_left', roomId: event.room.id, reason: LEFT_REASON[event.reason] ?? 'left' })
        // При излизане на създателя масата се затваря: снимката е пълният състав (вкл. напусналия) и следва room_closed — оставащите не получават междинна промяна.
        const closingTable = event.room.members.some((member) => member.profileId === event.member.profileId)
        if (!closingTable) sendRoomToMembers(event.room)
        markListDirty()
        return
      }
      case 'room_closed': {
        const reason: DominoRoomLeftReason = event.reason === 'started' ? 'started' : event.reason === 'expired' ? 'expired' : event.reason === 'disabled' ? 'disabled' : 'closed'
        for (const member of event.room.members) {
          // Създателят, който сам е напуснал, вече е получил своето `domino_room_left`.
          if (event.reason === 'creator_left' && member.profileId === event.room.creatorProfileId) continue
          // При старт участниците получават и мача, в който преминават (само СЛЕД доказан трайен запис — `room_closed('started')` идва единствено от `finalizeStart`).
          send(member.connectionId, { type: 'domino_room_left', roomId: event.room.id, reason, ...(event.reason === 'started' && event.room.startMatchId !== null ? { matchId: event.room.startMatchId } : {}) })
        }
        try { deps.onRoomClosed?.(event.room, event.reason) } catch (cause) { report(cause) }
        markListDirty()
        return
      }
    }
  }

  const store = deps.createStore({ onEvent: handleStoreEvent, onError: report })

  // ── Старт ──
  function afterClaim(claim: DominoStartClaim): void {
    const room = store.getRoomById(claim.roomId)
    if (room === null) return
    if (deps.onStartClaimed !== undefined) {
      try {
        deps.onStartClaimed(claim, room)
        return
      } catch (cause) {
        report(cause)
      }
    }
    // Няма оркестратор (5В без 5Д) или той се провали преди да вземе претенцията: масата се връща към чакане, участниците се уведомяват.
    store.abortStart(claim.roomId, claim.claimId)
    for (const member of room.members) if (member.connectionId !== null) sendError(member.connectionId, 'domino_start_unavailable')
  }

  /** Асинхронен неуспех на старта (Етап 5Д): оркестраторът съобщава на седналите в масата, че стартът не стана и масата продължава да чака (същият код като синхронния отказ). */
  function notifyStartFailure(roomId: string): void {
    const room = store.getRoomById(roomId)
    if (room === null) return
    for (const member of room.members) if (member.connectionId !== null) sendError(member.connectionId, 'domino_start_unavailable')
  }

  // ── Команди ──
  function ownTable(connectionId: string, roomId: string): DominoWaitingRoom | null {
    const own = store.getRoomByConnectionId(connectionId)
    return own !== null && own.id === roomId ? own : null
  }

  function handle(connectionId: string, message: DominoLobbyClientMessage, shuttingDown = false): void {
    const connection = deps.getConnection(connectionId)
    if (connection === null) return
    // Изместена/остаряла връзка: нито отговор, нито промяна (мястото принадлежи на актуалната връзка).
    if (connection.status !== 'connected') return
    const requestId = message.requestId
    const access = accessOf(connectionId)
    if (!access.allowed) {
      // Единственото, което остава без достъп: седнал участник да напусне масата.
      if (message.type === 'leave_domino_room' && store.getRoomByConnectionId(connectionId) !== null) {
        leave(connectionId, message.roomId, requestId)
        return
      }
      sendError(connectionId, access.code, requestId === undefined ? {} : { requestId })
      return
    }
    if (message.type !== 'leave_domino_room' && (shuttingDown || stopped)) {
      sendError(connectionId, 'server_unavailable', requestId === undefined ? {} : { requestId })
      return
    }
    const profileId = access.profileId
    switch (message.type) {
      case 'request_domino_rooms_list': {
        subscribers.add(connectionId)
        // Връщане към чакалнята: мястото на профила се връща към тази връзка (като при „Човече“); старата връзка губи достъп.
        const own = store.reconnectMember(connectionId, profileId)
        if (own !== null) send(connectionId, roomUpdateFor(own, profileId))
        send(connectionId, listMessageFor(profileId, requestId))
        return
      }
      case 'request_domino_games_list': {
        // Само четене: не пипа маси, участие и пари. Недостъпно хранилище → отказ (празен списък би подвел), а абонаментът остава за следващата промяна.
        gamesSubscribers.add(connectionId)
        const games = buildGamesMessage(requestId)
        if (games === null) sendError(connectionId, 'server_unavailable', requestId === undefined ? {} : { requestId })
        else send(connectionId, games)
        return
      }
      case 'create_domino_room': {
        const request = parseDominoTableRequest(message.fields)
        if (!request.ok) {
          sendError(connectionId, request.code, { field: request.field, ...(requestId === undefined ? {} : { requestId }) })
          return
        }
        const profile = deps.getProfile(profileId)
        if (profile === null) { sendError(connectionId, 'profile_not_found', requestId === undefined ? {} : { requestId }); return }
        const result = store.createRoom({ connectionId, profileId, displayName: profile.displayName, avatarUrl: profile.avatarUrl, request: request.request })
        if (!result.ok) { replyFailure(connectionId, result, requestId); return }
        if (!result.room.locked) {
          try { deps.onRoomCreated?.(result.room) } catch (cause) { report(cause) }
        }
        return
      }
      case 'join_domino_room': {
        const profile = deps.getProfile(profileId)
        if (profile === null) { sendError(connectionId, 'profile_not_found', requestId === undefined ? {} : { requestId }); return }
        const result = store.joinRoom({ roomId: message.roomId, connectionId, profileId, displayName: profile.displayName, avatarUrl: profile.avatarUrl })
        if (!result.ok) { replyFailure(connectionId, result, requestId); return }
        if (result.start !== null) afterClaim(result.start)
        return
      }
      case 'leave_domino_room':
        leave(connectionId, message.roomId, requestId)
        return
      case 'start_domino_room': {
        if (ownTable(connectionId, message.roomId) === null) { sendError(connectionId, 'domino_room_not_found', { message: 'Тази маса вече не е налична.', ...(requestId === undefined ? {} : { requestId }) }); return }
        const result = store.startRoom(connectionId)
        if (!result.ok) { replyFailure(connectionId, result, requestId); return }
        afterClaim(result.start)
        return
      }
      case 'remove_domino_room_player': {
        if (ownTable(connectionId, message.roomId) === null) { sendError(connectionId, 'domino_room_not_found', { message: 'Тази маса вече не е налична.', ...(requestId === undefined ? {} : { requestId }) }); return }
        const result = store.kickMember(connectionId, message.targetProfileId)
        if (!result.ok) replyFailure(connectionId, result, requestId)
        return
      }
    }
  }

  function leave(connectionId: string, roomId: string, requestId: string | undefined): void {
    if (ownTable(connectionId, roomId) === null) { sendError(connectionId, 'domino_room_not_found', { message: 'Тази маса вече не е налична.', ...(requestId === undefined ? {} : { requestId }) }); return }
    const result = store.leaveRoom(connectionId)
    if (!result.ok) replyFailure(connectionId, result, requestId)
  }

  /** Познат тип на лобито със грешна форма: типизиран отказ (след проверка на достъпа и връзката), без промяна. */
  function rejectInvalid(connectionId: string, raw: unknown): void {
    const connection = deps.getConnection(connectionId)
    if (connection === null || connection.status !== 'connected') return
    const requestId = readDominoRequestId(raw)
    const access = accessOf(connectionId)
    sendError(connectionId, access.allowed ? 'invalid_input' : access.code, requestId === undefined ? {} : { requestId })
  }

  /** Затворена връзка: мястото се пази (връзката не е напускане) до края на срока на масата; връзката се освобождава. */
  function onConnectionClosed(connectionId: string): void {
    subscribers.delete(connectionId)
    gamesSubscribers.delete(connectionId)
    store.detachConnection(connectionId)
  }

  // ── Адаптери към общите услуги ──
  function findChatMembership(connectionId: string): DominoChatMembership | null {
    const connection = deps.getConnection(connectionId)
    if (connection === null || connection.status !== 'connected' || !accessOf(connectionId).allowed) return null
    const room = store.getRoomByConnectionId(connectionId)
    const member = room?.members.find((item) => item.connectionId === connectionId)
    if (room === null || member === undefined) return null
    return {
      tableId: room.id,
      member: { profileId: member.profileId, displayName: member.displayName },
      recipientConnectionIds: room.members.flatMap((item) => (item.connectionId === null ? [] : [item.connectionId])),
    }
  }

  const inviteAdapter: DominoInviteAdapter = {
    gameId: DOMINO_GAME_ID,
    findSeatedTable: (connectionId, profileId) => {
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected' || connection.profileId !== profileId || !accessOf(connectionId).allowed) return null
      const room = store.getRoomByConnectionId(connectionId)
      if (room === null || !room.members.some((member) => member.connectionId === connectionId && member.profileId === profileId)) return null
      return toDominoTableInviteView(room)
    },
    getTable: (tableId) => {
      if (typeof tableId !== 'string' || tableId.length === 0 || tableId.length > DOMINO_LOBBY_ID_MAX_LENGTH) return null
      const room = store.getRoomById(tableId)
      return room === null ? null : toDominoTableInviteView(room)
    },
    // Поканата не заобикаля достъпа: правото за сядане се дава само на профил с достъп до Домино; сядането пак минава през всички проверки.
    authorize: (tableId, profileId) => canProfileAccess(profileId) && store.authorizeProfile(tableId, profileId),
    canAccessGame: canProfileAccess,
    listTables: () => store.listRooms().map(toDominoTableInviteView),
  }

  function shutdown(): void {
    stopped = true
    subscribers.clear()
    gamesSubscribers.clear()
    store.shutdown()
  }

  return {
    handle,
    rejectInvalid,
    onConnectionClosed,
    findChatMembership,
    inviteAdapter,
    /** Има ли връзката право да вижда масите на Домино (за общото известие за нова маса). */
    canConnectionAccess: (connectionId: string): boolean => accessOf(connectionId).allowed,
    canProfileAccess,
    notifyStartFailure,
    /** Мач е започнал, приключил или е анулиран → „Играещи“/„Приключили“ се разпращат наново на абонираните (слят микротакт). Вика се СЛЕД трайния запис; не хвърля. */
    notifyGamesChanged,
    shutdown,
    /** Хранилището (за тестове и диагностика); командите минават само през `handle`. */
    store,
  }
}

export type DominoLobby = ReturnType<typeof createDominoLobby>

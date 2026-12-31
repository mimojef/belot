import { randomUUID } from 'node:crypto'
import type { MatchStake } from '../matchmaking/matchmakingTypes.js'
import type { LudoInitialMatchData, LudoMatchSnapshot } from './ludoMatchRuntime.js'
import { tableWaitMs, type TableWaitMinutes } from '../tables/tableWaitTimeout.js'
import { DEFAULT_TABLE_TURN_SECONDS, type TableTurnSeconds } from '../tables/tableTurnTime.js'

export type LudoRoomPlayer = {
  connectionId: string
  profileId: string
  displayName: string
  avatarUrl: string | null
}

export type LudoRoom = {
  id: string
  stake: MatchStake
  playerCount: 2 | 4
  manualStart: boolean
  hostProfileId: string
  players: LudoRoomPlayer[]
  createdAt: number
  /**
   * Етап 3А: заключена маса — сяда само създателят и профилите с приета покана.
   * Липсва/false → отключена (досегашното поведение).
   */
  locked?: boolean
  /**
   * Етап 3А: право за сядане за целия живот на стаята (създателят + приелите
   * покана), както authorizedProfileIds в Белот — не се маха при напускане или
   * премахване. Само в паметта (чакащите маси не оцеляват рестарт).
   */
  authorizedProfileIds?: Set<string>
  /**
   * Етап 3Б: време за изчакване (5/10/15/30 мин) и крайният срок — от
   * създаването на стаята. Отпада само при реален старт (finalizeRoomStart).
   * Липсва → без срок (заявка без waitMinutes — сегашните клиенти).
   */
  waitMinutes?: TableWaitMinutes
  expiresAt?: number
  /**
   * Етап 3В: време за избор на ход (s) — от създаването, преминава в мача при
   * старта. Записва се само избор, различен от 15 s; липсва → 15 s.
   */
  turnSeconds?: TableTurnSeconds
  /**
   * Етап 7: VIP гласовият чат на стаята (общият voiceChatService) — резервиран
   * атомарно преди стаята; същата гласова маса продължава в мача. Липсва → без глас.
   */
  voiceTableId?: string
}

export type LudoRoomErrorCode =
  | 'ludo_room_not_found'
  | 'ludo_room_locked'
  | 'ludo_room_expired'
  | 'ludo_room_full'
  | 'ludo_room_duplicate_member'
  | 'ludo_room_not_host'
  | 'ludo_room_not_full'
  | 'ludo_room_invalid_target'
  | 'ludo_room_start_pending'

type Failure = { ok: false; code: LudoRoomErrorCode; message: string }

/** Етап 9Д.3Б: данните на старт с неясен резултат — същият matchId при всяка проверка. */
export type LudoRoomStartHold = {
  matchId: string
  profileIds: string[]
  stake: number
  initialMatchData: LudoInitialMatchData
  initialSnapshot: LudoMatchSnapshot
}
const START_PENDING_MESSAGE = 'Стартът на играта се проверява. Моля, изчакай.'
type Callbacks = {
  onRoomsChanged: () => void
  // matchId се генерира от orchestration слоя (attemptLudoRoomStart.ts) ПРЕДИ
  // detach-а — не тук вътре — защото същият matchId трябва да служи и за
  // ludo_match_economy_ledger scope (виж collectLudoMatchStakes), и за
  // ludoMatchRuntime.createMatch(room, matchId). Store-ът просто го препредава.
  // precomputed (виж task spec §3 "КРИТИЧЕН START TRANSACTION") — същият
  // резултат от ludoMatchRuntime.buildInitialMatch(), който вече е persisted
  // атомарно с debit-а в attemptLudoRoomStart.ts, ПРЕПРЕДАДЕН оттук на
  // createMatch(), за да не се преизчислява (би дал ДРУГ рандом цвят при
  // 2-player стаи от persisted snapshot-а).
  onRoomReady: (room: LudoRoom, matchId: string, precomputed?: LudoInitialMatchData) => void
  onMemberKicked: (room: LudoRoom, player: LudoRoomPlayer) => void
  /**
   * Етап 3А: стаята излезе от чакалнята (старт или последният напусна) — отмяна на поканите.
   * reason (Етап 7): 'started' — реален старт (следва onRoomReady); 'expired' — изтекъл срок; 'empty' — последният напусна.
   */
  onRoomRemoved?: (room: LudoRoom, reason: 'started' | 'expired' | 'empty') => void
  /** Етап 7: седнал участник (за общия гласов чат). */
  onMemberJoined?: (room: LudoRoom, player: LudoRoomPlayer) => void
  /** Етап 7: участникът напусна чакалнята (сам или изваден при старта поради баланс). */
  onMemberLeft?: (room: LudoRoom, player: LudoRoomPlayer) => void
  /**
   * Етап 3Б: срокът за изчакване изтече — стаята вече е премахната (местата и
   * правата за сядане са освободени, onRoomRemoved е извикан). Без удържане.
   */
  onRoomExpired?: (room: LudoRoom) => void
}

/** Етап 3Б: часовник за срока за изчакване (тестовете подават собствен). */
export type LudoRoomsClock = {
  now: () => number
  schedule: (callback: () => void, delayMs: number) => () => void
}

const realLudoRoomsClock: LudoRoomsClock = {
  now: () => Date.now(),
  schedule: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs)
    timer.unref?.()
    return () => clearTimeout(timer)
  },
}

export function createLudoRoomsStore(callbacks: Callbacks, clock: LudoRoomsClock = realLudoRoomsClock) {
  const rooms = new Map<string, LudoRoom>()
  const connectionToRoom = new Map<string, string>()
  const expiryTimers = new Map<string, () => void>()
  // Етап 9Д.3Б: стартът е с НЕЯСЕН резултат (COMMIT хвърли, проверката не
  // доказа записване или отсъствие). Докато е задържан, стаята и участниците
  // остават заети (ангажиментът между игрите в „Човече“ се основава на тази
  // памет): без напускане, изваждане, изтичане, нов старт и нов matchId.
  // Само в паметта — след рестарт истината е в базата (записан мач се
  // възстановява от snapshot-а, незаписан не съществува).
  const startHolds = new Map<string, LudoRoomStartHold>()

  // ── Етап 3Б: срок за изчакване (по образеца на privateRoomsStore.scheduleExpiry) ──
  function cancelExpiry(roomId: string): void {
    expiryTimers.get(roomId)?.()
    expiryTimers.delete(roomId)
  }
  function scheduleExpiry(room: LudoRoom): void {
    if (room.expiresAt === undefined) return
    cancelExpiry(room.id)
    expiryTimers.set(room.id, clock.schedule(() => {
      expiryTimers.delete(room.id)
      // Ранно задействан таймер → нов опит до срока; изчезнала/започнала стая → нищо.
      if (!expireIfDue(room.id) && rooms.get(room.id) === room) scheduleExpiry(room)
    }, Math.max(0, room.expiresAt - clock.now())))
  }
  /**
   * true — срокът е изтекъл и стаята е премахната сега. Вика се и синхронно
   * преди сядане/старт, затова закъснял таймер не позволява старт след срока.
   * Започнала стая вече не е в rooms → стар таймер не може да я засегне.
   */
  function expireIfDue(roomId: string): boolean {
    const room = rooms.get(roomId)
    if (!room || room.expiresAt === undefined || clock.now() < room.expiresAt) return false
    if (startHolds.has(roomId)) return false // Етап 9Д.3Б: задържан старт не изтича
    cancelExpiry(room.id)
    rooms.delete(room.id)
    room.players.forEach((player) => connectionToRoom.delete(player.connectionId))
    callbacks.onRoomsChanged()
    callbacks.onRoomRemoved?.(room, 'expired')
    callbacks.onRoomExpired?.(room)
    return true
  }
  const expiredFailure = (): Failure => fail('ludo_room_expired', 'Времето за изчакване на масата изтече.')

  const fail = (code: LudoRoomErrorCode, message: string): Failure => ({ ok: false, code, message })
  const findByConnection = (connectionId: string): LudoRoom | null => {
    const id = connectionToRoom.get(connectionId)
    return id ? rooms.get(id) ?? null : null
  }
  const findByProfile = (profileId: string): LudoRoom | null =>
    [...rooms.values()].find((room) => room.players.some((player) => player.profileId === profileId)) ?? null
  const findById = (roomId: string): LudoRoom | null => rooms.get(roomId) ?? null

  // ВАЖНО: вече НЕ се вика автоматично от joinRoom/startRoom при пълна стая —
  // виж §"КРИТИЧЕН RE-CHECK ТОЧНО ПРИ START" в task spec-а. Auto-fill и
  // manual start само сигнализират "готова за start опит" (readyToStart /
  // ok:true), а реалният detach+match-create минава ЕДИНСТВЕНО през
  // finalizeRoomStart(), викан от canonical attemptLudoRoomStart()
  // orchestration-а СЛЕД успешен balance recheck + atomic debit. Това е
  // единственият начин room-ът да изчезне от waiting map-а — гарантира, че
  // никой duplicate/race trigger не може да detach-не/start-не един и същ
  // room обект два пъти (виж §"AUTO-START RACE / MANUAL START RACE").
  function finalizeRoomStart(roomId: string, matchId: string, precomputed?: LudoInitialMatchData): LudoRoom | null {
    const room = rooms.get(roomId)
    if (!room) return null
    cancelExpiry(room.id) // Етап 3Б: реален старт → срокът отпада
    rooms.delete(room.id)
    room.players.forEach((player) => connectionToRoom.delete(player.connectionId))
    callbacks.onRoomsChanged()
    callbacks.onRoomRemoved?.(room, 'started')
    callbacks.onRoomReady(room, matchId, precomputed)
    return room
  }

  function createRoom(input: {
    connectionId: string
    profileId: string
    displayName: string
    avatarUrl: string | null
    stake: MatchStake
    playerCount: 2 | 4
    manualStart: boolean
    locked?: boolean
    /** Етап 3Б: само изрично избран срок от заявката; липса → без срок (досегашното поведение). */
    waitMinutes?: TableWaitMinutes
    /** Етап 3В: време за избор на ход; липса → 15 s. */
    turnSeconds?: TableTurnSeconds
    /** Етап 7: вече резервираната гласова маса (index.ts); липса → без глас. */
    voiceTableId?: string
  }): { ok: true; room: LudoRoom } | Failure {
    if (findByConnection(input.connectionId) || findByProfile(input.profileId)) {
      return fail('ludo_room_duplicate_member', 'Вече участваш в Ludo игра.')
    }
    const room: LudoRoom = {
      id: randomUUID(),
      stake: input.stake,
      playerCount: input.playerCount,
      manualStart: input.manualStart,
      hostProfileId: input.profileId,
      players: [{
        connectionId: input.connectionId,
        profileId: input.profileId,
        displayName: input.displayName,
        avatarUrl: input.avatarUrl,
      }],
      createdAt: Date.now(),
      ...(input.locked === true ? { locked: true, authorizedProfileIds: new Set([input.profileId]) } : {}),
      ...(input.waitMinutes !== undefined ? { waitMinutes: input.waitMinutes, expiresAt: clock.now() + tableWaitMs(input.waitMinutes) } : {}),
      ...(input.turnSeconds !== undefined && input.turnSeconds !== DEFAULT_TABLE_TURN_SECONDS ? { turnSeconds: input.turnSeconds } : {}),
      ...(input.voiceTableId !== undefined ? { voiceTableId: input.voiceTableId } : {}),
    }
    rooms.set(room.id, room)
    connectionToRoom.set(input.connectionId, room.id)
    scheduleExpiry(room)
    callbacks.onRoomsChanged()
    return { ok: true, room }
  }

  function joinRoom(input: {
    roomId: string
    connectionId: string
    profileId: string
    displayName: string
    avatarUrl: string | null
  }): { ok: true; room: LudoRoom; readyToStart: boolean } | Failure {
    if (expireIfDue(input.roomId)) return expiredFailure()
    const room = rooms.get(input.roomId)
    if (!room) return fail('ludo_room_not_found', 'Тази Ludo игра вече не е налична.')
    if (findByProfile(input.profileId) || findByConnection(input.connectionId)) {
      return fail('ludo_room_duplicate_member', 'Вече участваш в Ludo игра.')
    }
    if (startHolds.has(room.id)) return fail('ludo_room_start_pending', START_PENDING_MESSAGE)
    if (room.players.length >= room.playerCount) return fail('ludo_room_full', 'Ludo играта вече е пълна.')
    // Етап 3А: заключена маса — последната проверка непосредствено преди
    // заемането на мястото (index.ts вече е минал всички останали проверки).
    if (room.locked === true && !room.authorizedProfileIds?.has(input.profileId)) {
      return fail('ludo_room_locked', 'Масата е заключена — нужна е покана.')
    }

    const joined: LudoRoomPlayer = {
      connectionId: input.connectionId,
      profileId: input.profileId,
      displayName: input.displayName,
      avatarUrl: input.avatarUrl,
    }
    room.players.push(joined)
    connectionToRoom.set(input.connectionId, room.id)
    callbacks.onMemberJoined?.(room, joined)
    const readyToStart = !room.manualStart && room.players.length === room.playerCount
    // При readyToStart НЕ викаме onRoomsChanged тук — caller-ът (index.ts)
    // ще извика attemptLudoRoomStart() веднага след return, което или
    // detach-ва стаята (finalizeRoomStart -> onRoomsChanged), или eject-ва
    // insufficient members (leaveRoom -> onRoomsChanged) — и в двата случая
    // broadcast-ът вече ще се случи с коректното final state, вместо да
    // изпратим подвеждащ "4/4 waiting" snapshot точно преди да изчезне.
    if (!readyToStart) callbacks.onRoomsChanged()
    return { ok: true, room, readyToStart }
  }

  /**
   * Общото ядро на напускането на чакаща стая (стаята и играчът са вече намерени,
   * стартът не е задържан). connectionId е връзката, чието съответствие се маха —
   * при напускане по профил това е последната записана връзка на играча (може да
   * е остаряла след затворен сокет).
   */
  function removePlayerFromRoom(room: LudoRoom, player: LudoRoomPlayer | undefined, connectionId: string): LudoRoom | null {
    connectionToRoom.delete(connectionId)
    room.players = room.players.filter((item) => item !== player)
    if (room.players.length === 0) { rooms.delete(room.id); cancelExpiry(room.id) }
    else if (player?.profileId === room.hostProfileId) room.hostProfileId = room.players[0]!.profileId
    if (player) callbacks.onMemberLeft?.(room, player)
    callbacks.onRoomsChanged()
    if (!rooms.has(room.id)) callbacks.onRoomRemoved?.(room, 'empty')
    return rooms.get(room.id) ?? null
  }

  function leaveRoom(connectionId: string): LudoRoom | null {
    const room = findByConnection(connectionId)
    if (!room) return null
    if (startHolds.has(room.id)) return room // Етап 9Д.3Б: задържан старт — без промяна (викащият отказва)
    const player = room.players.find((item) => item.connectionId === connectionId)
    return removePlayerFromRoom(room, player, connectionId)
  }

  /**
   * Напускане на чакаща стая по профил — за участник без активна връзка
   * (след затворен сокет removeConnection маха съответствието, но играчът остава
   * в стаята с остаряла връзка, затова leaveRoom(connectionId) не го намира).
   * Същото ядро и същите последствия като leaveRoom; идемпотентно —
   * not_in_room при повторно извикване. Задържан старт (Етап 9Д.3Б) не се
   * променя: връща start_held и викащият опитва по-късно.
   */
  function leaveRoomByProfile(profileId: string):
    | { status: 'left'; room: LudoRoom | null; player: LudoRoomPlayer }
    | { status: 'start_held'; room: LudoRoom }
    | { status: 'not_in_room' } {
    const room = findByProfile(profileId)
    if (!room) return { status: 'not_in_room' }
    if (startHolds.has(room.id)) return { status: 'start_held', room }
    const player = room.players.find((item) => item.profileId === profileId)
    if (!player) return { status: 'not_in_room' }
    return { status: 'left', room: removePlayerFromRoom(room, player, player.connectionId), player }
  }

  /** Етап 3А: приета покана → право за сядане на заключената чакаща стая. false — няма такава/не е заключена. */
  function authorizeProfile(roomId: string, profileId: string): boolean {
    const room = rooms.get(roomId)
    if (!room || room.locked !== true) return false
    room.authorizedProfileIds ??= new Set([room.hostProfileId])
    room.authorizedProfileIds.add(profileId)
    return true
  }

  function kickMember(connectionId: string, targetProfileId: string): { ok: true; room: LudoRoom; player: LudoRoomPlayer } | Failure {
    const room = findByConnection(connectionId)
    if (!room) return fail('ludo_room_not_found', 'Не си в Ludo чакалня.')
    if (startHolds.has(room.id)) return fail('ludo_room_start_pending', START_PENDING_MESSAGE)
    const caller = room.players.find((player) => player.connectionId === connectionId)
    if (!caller || caller.profileId !== room.hostProfileId) return fail('ludo_room_not_host', 'Само създателят може да премахва играчи.')
    if (targetProfileId === room.hostProfileId) return fail('ludo_room_invalid_target', 'Създателят не може да премахне себе си.')
    const player = room.players.find((item) => item.profileId === targetProfileId)
    if (!player) return fail('ludo_room_invalid_target', 'Играчът вече не е в стаята.')
    room.players = room.players.filter((item) => item.profileId !== targetProfileId)
    connectionToRoom.delete(player.connectionId)
    // Етап 3А: премахнатият от заключена стая губи правото за сядане — връща
    // се само с нова валидна покана (за разлика от Белот, който не се променя).
    if (room.locked === true) room.authorizedProfileIds?.delete(targetProfileId)
    callbacks.onRoomsChanged()
    callbacks.onMemberKicked(room, player)
    return { ok: true, room, player }
  }

  function startRoom(connectionId: string): { ok: true; room: LudoRoom } | Failure {
    const room = findByConnection(connectionId)
    if (!room) return fail('ludo_room_not_found', 'Не си в Ludo чакалня.')
    if (startHolds.has(room.id)) return fail('ludo_room_start_pending', START_PENDING_MESSAGE)
    const caller = room.players.find((player) => player.connectionId === connectionId)
    if (!caller || caller.profileId !== room.hostProfileId) return fail('ludo_room_not_host', 'Само създателят може да стартира играта.')
    // Етап 3Б: изтекла стая не може да стартира (дори при всички заети места).
    if (expireIfDue(room.id)) return expiredFailure()
    if (!room.manualStart || room.players.length !== room.playerCount) return fail('ludo_room_not_full', 'Играта може да стартира само когато всички места са заети.')
    // Само validation тук — реалният detach минава през finalizeRoomStart(),
    // викан от attemptLudoRoomStart() СЛЕД успешен balance recheck + debit.
    // Виж коментара при finalizeRoomStart по-горе.
    return { ok: true, room }
  }

  function reconnectMember(connectionId: string, profileId: string): LudoRoom | null {
    const room = findByProfile(profileId)
    if (!room) return null
    if (expireIfDue(room.id)) return null // Етап 3Б: изтеклата стая не се възстановява

    const player = room.players.find((item) => item.profileId === profileId)!
    connectionToRoom.delete(player.connectionId)
    player.connectionId = connectionId
    connectionToRoom.set(connectionId, room.id)
    return room
  }

  return {
    createRoom,
    joinRoom,
    leaveRoom,
    leaveRoomByProfile,
    kickMember,
    startRoom,
    reconnectMember,
    /** Етап 9Д.3Б: задържане на старт с неясен резултат (виж startHolds). */
    holdRoomStart: (roomId: string, hold: LudoRoomStartHold): boolean => {
      if (!rooms.has(roomId) || startHolds.has(roomId)) return false
      startHolds.set(roomId, hold)
      return true
    },
    getRoomStartHold: (roomId: string): LudoRoomStartHold | null => startHolds.get(roomId) ?? null,
    isRoomStartHeld: (roomId: string): boolean => startHolds.has(roomId),
    releaseRoomStartHold: (roomId: string): void => { startHolds.delete(roomId) },
    finalizeRoomStart,
    authorizeProfile,
    expireIfDue,
    /** Етап 3Б: спиране на таймерите (при спиране на сървъра). */
    shutdown: () => { for (const cancel of expiryTimers.values()) cancel(); expiryTimers.clear() },
    listRooms: () => [...rooms.values()],
    getRoomById: findById,
    getRoomByConnectionId: findByConnection,
    getRoomByProfileId: findByProfile,
    removeConnection: (connectionId: string) => { connectionToRoom.delete(connectionId) },
  }
}

export type LudoRoomsStore = ReturnType<typeof createLudoRoomsStore>

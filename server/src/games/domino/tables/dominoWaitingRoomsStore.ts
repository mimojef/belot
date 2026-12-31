// Домино — чакални в паметта (Етап 5Б). Само в паметта (решение 27.10: чакащите маси не оцеляват рестарт); без база, без WebSocket, без финанси.
//
// Какво е: хранилище на МАСИ, СЪЗДАДЕНИ ОТ ПОТРЕБИТЕЛИ, за 2 или 4 играча, със седнали реални участници (без отбори, без ботове, без случайни маси).
// Всяко действие е синхронно — един процес, без await: проверката и промяната са в една стъпка, затова две действия не могат да се разминат.
//
// Правила (заданието на собственика за 5Б; поведение като Свара и Човече там, където те съвпадат):
//   - началният брой играчи е само 2 или 4 и мачът стартира САМО при пълна маса (капацитет = брой играчи при старта);
//   - автоматичен старт: при запълване на масата стартовото действие се претендира в същата стъпка като последното сядане;
//   - ръчен старт: само създателят стартира и само при пълна маса; само при ръчен старт създателят може да премахва седнали играчи (D4);
//   - мястото е по ПРОФИЛ, не по връзка: изходът от изгледа на чакалнята и затварянето на връзката НЕ са напускане и не освобождават мястото; то се пази до края на общия срок за изчакване на масата
//     (решение на собственика от 25.12.2026; отделен таймер за отсъствие няма); връщането (reconnectMember) го запазва;
//   - създателят, който напусне (или бъде освободен), закрива масата (като Свара): останалите се освобождават без наказание;
//   - заключена маса: сяда само създателят и профилите с право (приета покана); правото е за живота на масата; премахнатият губи правото и не може да сяда пак на ТАЗИ маса;
//   - срокът за изчакване (5/10/15/30 min, същите опции като при останалите игри) е ЗАДЪЛЖИТЕЛЕН — няма маси без краен срок; тече от създаването, не от последното сядане; изтекла маса не стартира; задържан/претендиран старт не изтича;
//   - защита срещу двойно стартиране: един старт е „претенция“ (DominoStartClaim) с един matchId; докато тя е жива, масата е заключена за сядане, напускане, премахване и изтичане;
//   - неясен резултат на старта → задържане (held) със същия matchId; решава се само с finalizeStart (доказано записан) или releaseStartHold (доказано незаписан);
//   - общата защита срещу участие в различни игри и допустимостта на входа минават през порта checkParticipation непосредствено преди заемането на мястото;
//   - преградата за платени мачове (Етап 5А) се прилага при създаване, сядане и претенция; тук НЕ се удържа и не се връща нищо (Етап 6);
//   - бариерата за готовност (isAdmissionOpen): при затворена бариера създаване, сядане и старт се отказват; напускане, премахване и изтичане остават възможни;
//   - гласова маса (Етап 5Г): `voiceEnabled` резервира през порта `voice` на точното място в реда на проверките (след преградата за платени мачове и евтините проверки, преди порта за участие);
//     неуспешно създаване връща резервацията точно веднъж; освобождаването при край на масата е през потока известия (integration/dominoTableCommunication.ts), не оттук.
//
// Реалният старт на мача (runtime.startMatch, удръжка, преход чакалня → мач) е Етап 5Д: тук само претенцията и данните за нея. Часовникът и генераторът на идентификатори се подават
// (няма реален часовник тук): тестовете ползват фалшив, а свързването (5В) — реалния.

import { types as utilTypes } from 'node:util'
import { tableWaitMs, type TableWaitMinutes } from '../../../tables/tableWaitTimeout.js'
import { evaluateDominoPaidMatchGate } from './dominoPaidMatchGate.js'
import type { DominoParticipationCheck } from './dominoParticipation.js'
import {
  parseDominoTableRequest,
  type DominoStartMode,
  type DominoTableCapacity,
  type DominoTableRequest,
  type DominoTurnSeconds,
} from './dominoTableConfig.js'

// ── Типове ───────────────────────────────────────────────────────────────────

export type DominoRoomsClock = {
  now: () => number
  /** Планира еднократно извикване; връща функция за отмяна. */
  schedule: (callback: () => void, delayMs: number) => () => void
}

export type DominoWaitingRoomLimits = {
  /** Най-много едновременно чакащи маси (структурна граница на паметта). */
  maxRooms: number
  /** Най-много премахнати профили за една маса (като „Свара“). */
  maxRemovedProfiles: number
  /** Най-много профили с право за сядане на една заключена маса (като „Свара“). */
  maxAuthorizedProfiles: number
}

export const DOMINO_WAITING_ROOM_LIMITS: Readonly<DominoWaitingRoomLimits> = Object.freeze({ maxRooms: 500, maxRemovedProfiles: 64, maxAuthorizedProfiles: 64 })

export type DominoStartState = 'idle' | 'starting' | 'held'
export type DominoStartTrigger = 'auto' | 'manual'
/** 'disabled' (Етап 9А) — администраторът спря новите мачове: чакащата маса се затваря безопасно (нищо не е удържано; входът се удържа едва при реалния старт). */
export type DominoRoomCloseReason = 'started' | 'expired' | 'creator_left' | 'disabled'
export type DominoMemberLeaveReason = 'left' | 'removed' | 'released' | 'room_closed'
/** Причина за освобождаване БЕЗ наказание (reason = 'released'). */
export type DominoReleaseCause = 'commitment_conflict' | 'ineligible_at_start'

export type DominoWaitingRoomMember = Readonly<{
  profileId: string
  displayName: string
  avatarUrl: string | null
  /** Текущата връзка на участника; null — връзката е затворена, мястото се пази (връщане през reconnectMember). */
  connectionId: string | null
  joinedAt: number
}>

export type DominoWaitingRoom = Readonly<{
  id: string
  creatorProfileId: string
  capacity: DominoTableCapacity
  entryFee: number
  startMode: DominoStartMode
  turnSeconds: DominoTurnSeconds
  waitMinutes: TableWaitMinutes
  expiresAt: number
  createdAt: number
  locked: boolean
  voiceEnabled: boolean
  voiceTableId: string | null
  members: readonly DominoWaitingRoomMember[]
  authorizedProfileIds: readonly string[]
  removedProfileIds: readonly string[]
  startState: DominoStartState
  /** matchId на жива претенция/задържане; иначе null. */
  startMatchId: string | null
}>

/**
 * Претенция за старт: данните, нужни на оркестратора на 5Д за `runtime.startMatch` и `store.createMatch`. Един matchId за претенцията, задържането и мача.
 * Замразена и доказателна: съставът е точно този при претенцията (масата е заключена за промяна, докато претенцията е жива).
 */
export type DominoStartClaim = Readonly<{
  claimId: string
  matchId: string
  roomId: string
  trigger: DominoStartTrigger
  creatorProfileId: string
  capacity: DominoTableCapacity
  entryFee: number
  turnSeconds: DominoTurnSeconds
  startMode: DominoStartMode
  voiceTableId: string | null
  /** Заключена маса (само с покана): остава заключена и за наблюдателите на започналия мач. */
  locked: boolean
  /** Профилите с право за сядане на заключена маса (поканени/приели; без значение за отворена маса) — основа на правото за наблюдение. */
  authorizedProfileIds: readonly string[]
  /** Участниците в реда на сядане. */
  profileIds: readonly string[]
  claimedAt: number
}>

export type DominoWaitingRoomEvent =
  | { type: 'room_created'; room: DominoWaitingRoom }
  | { type: 'member_joined'; room: DominoWaitingRoom; member: DominoWaitingRoomMember }
  /** При reason 'room_closed' `room` е масата такава, каквато е била при закриването (пълният състав). */
  | { type: 'member_left'; room: DominoWaitingRoom; member: DominoWaitingRoomMember; reason: DominoMemberLeaveReason; cause?: DominoReleaseCause }
  /** При 'started' участниците НЕ получават member_left — те преминават в мача. */
  | { type: 'room_closed'; room: DominoWaitingRoom; reason: DominoRoomCloseReason }
  | { type: 'start_state_changed'; room: DominoWaitingRoom; from: DominoStartState; to: DominoStartState }

export const DOMINO_ROOM_ERROR_MESSAGES = {
  domino_room_invalid_request: 'Невалидни данни за масата.',
  domino_room_unavailable: 'Домино не е достъпно в момента. Опитай отново.',
  domino_room_not_found: 'Тази маса вече не е налична.',
  domino_room_locked: 'Масата е заключена — нужна е покана.',
  domino_room_expired: 'Времето за изчакване на масата изтече.',
  domino_room_full: 'Масата вече е пълна.',
  domino_room_duplicate_member: 'Вече участваш в маса на Домино.',
  domino_room_not_host: 'Само създателят може да направи това.',
  domino_room_not_full: 'Играта може да стартира само когато всички места са заети.',
  domino_room_not_manual: 'Масата е с автоматичен старт.',
  domino_room_invalid_target: 'Този играч не може да бъде премахнат.',
  domino_room_start_pending: 'Стартът на играта се проверява. Моля, изчакай.',
  domino_room_removed: 'Създателят те е премахнал от тази маса.',
  domino_room_removal_unavailable: 'Играчи се премахват само при ръчен старт.',
  domino_room_removal_limit: 'Достигнат е лимитът на премахнати играчи за тази маса.',
  domino_room_limit_reached: 'Достигнат е лимитът на чакащи маси. Опитай по-късно.',
  domino_room_voice_unavailable: 'Гласовата маса не е налична.',
  domino_room_claim_mismatch: 'Стартът вече не е актуален.',
} as const

export type DominoRoomErrorCode = keyof typeof DOMINO_ROOM_ERROR_MESSAGES

/** Отказ. `code` е код на хранилището или (при отказ от порта за участие) неговият код — преминава непроменен; `location` само при участие в друга игра; `voiceCode` само при отказ на гласовата резервация (кодът на общата услуга). */
export type DominoRoomFailure = {
  ok: false
  code: string
  message: string
  field?: string | null
  location?: Readonly<Record<string, unknown>>
  voiceCode?: string
}

/** Резултат на гласовата резервация (формата на общата услуга, без нейните вътрешни типове). `message` е на български, готово за показване; `voiceCode` е кодът на общата услуга (напр. `voice_chat_capacity_reached`). */
export type DominoVoiceReservation =
  | { ok: true; voiceTableId: string }
  | { ok: false; message: string; voiceCode?: string }

/**
 * Порт към общата гласова услуга (Етап 5Г). Резервацията се прави ВЪТРЕ в `createRoom`, на точното място в реда на проверките: СЛЕД преградата за платени мачове, дублираното членство и лимита на масите
 * и ПРЕДИ порта за участие — така масата, която така или иначе не може да бъде създадена, никога не заема гласов слот. Всяка по-късна неуспешна стъпка връща резервацията ТОЧНО веднъж (`abort`);
 * при успех резервацията е на масата и се освобождава само от нейния край (изход на създателя, изтичане) или се предава на мача (Етап 5Д) — това става през потока известия, не оттук.
 */
export type DominoVoicePort = {
  /** Резервира гласова маса за създателя (общият лимит, режимът, VIP/„VIP ограничения за общуване“ и банът са в общата услуга). */
  reserve: (profileId: string) => DominoVoiceReservation
  /** Връща резервация, която не е станала маса. */
  abort: (voiceTableId: string) => void
}

export type DominoWaitingRoomsDeps = {
  clock: DominoRoomsClock
  /** Генератор на идентификатори на маси, претенции и мачове (в продукция — randomUUID; тук няма случайност). */
  createId: () => string
  /** Бариерата за готовност (стартова бариера, спиране). Хвърлено изключение = затворена. */
  isAdmissionOpen: () => boolean
  /**
   * Стартовата бариера (Етап 5Д): докато е затворена (възстановяването при старт не е приключило, модулът е повреден/изключен или сървърът се спира), претенция за старт не се създава — ръчният старт и
   * `retryAutoStart` се отказват (`domino_room_unavailable`), а последното сядане в автоматична маса не започва старт (масата чака; оркестраторът я стартира с `retryAutoStart` при готовност).
   * Създаването, сядането, напускането и изтичането НЕ зависят от нея. Липсва → няма допълнително ограничение.
   */
  isStartOpen?: () => boolean
  checkParticipation: DominoParticipationCheck
  onEvent?: (event: DominoWaitingRoomEvent) => void
  onError?: (error: unknown) => void
  limits?: Partial<DominoWaitingRoomLimits>
  /** Само за изолирани тестове; продукционното свързване НЕ го подава (преградата на Етап 5А остава затворена до Етап 6). */
  paidMatchesAvailable?: boolean
  /** Порт към общата гласова услуга (Етап 5Г). Липсва → заявка с `voiceEnabled: true` се отказва (`domino_room_voice_unavailable`): стая с глас без услуга не се създава автоматично. */
  voice?: DominoVoicePort
}

export type CreateDominoRoomInput = {
  connectionId: string
  profileId: string
  displayName: string
  avatarUrl: string | null
  request: DominoTableRequest
}

export type JoinDominoRoomInput = {
  roomId: string
  connectionId: string
  profileId: string
  displayName: string
  avatarUrl: string | null
}

type MutableMember = { profileId: string; displayName: string; avatarUrl: string | null; connectionId: string | null; joinedAt: number }

type RoomState = {
  id: string
  creatorProfileId: string
  capacity: DominoTableCapacity
  entryFee: number
  startMode: DominoStartMode
  turnSeconds: DominoTurnSeconds
  waitMinutes: TableWaitMinutes
  expiresAt: number
  createdAt: number
  locked: boolean
  voiceEnabled: boolean
  voiceTableId: string | null
  members: MutableMember[]
  authorized: Set<string>
  removed: Set<string>
  start: { state: 'starting' | 'held'; claim: DominoStartClaim } | null
  /** Етап 9А: масата има жива претенция/задържане, докато новите мачове бъдат спрени — затваря се веднага щом претенцията падне (не се прекъсва започнат старт). */
  closeWhenIdle: boolean
}

const ID_MAX_LENGTH = 128
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= ID_MAX_LENGTH

// ── Хранилището ──────────────────────────────────────────────────────────────

export function createDominoWaitingRoomsStore(deps: DominoWaitingRoomsDeps) {
  const limits: DominoWaitingRoomLimits = { ...DOMINO_WAITING_ROOM_LIMITS, ...deps.limits }
  const rooms = new Map<string, RoomState>()
  const byConnection = new Map<string, string>()
  const byProfile = new Map<string, string>()
  const expiryTimers = new Map<string, () => void>()
  const pendingEvents: DominoWaitingRoomEvent[] = []
  let dispatching = false
  let stopped = false

  // ── Известия: опашка, доставяна СЛЕД като състоянието е съгласувано; грешка на получателя не нарушава хранилището ──
  function emit(event: DominoWaitingRoomEvent): void {
    pendingEvents.push(event)
  }
  function flush(): void {
    if (dispatching) return // вложено действие от получател: общият цикъл на външното ще доставя редом
    dispatching = true
    try {
      while (pendingEvents.length > 0) {
        const event = pendingEvents.shift()!
        try {
          deps.onEvent?.(event)
        } catch (cause) {
          try { deps.onError?.(cause) } catch { /* грешката на самата обработка не се разпространява */ }
        }
      }
    } finally {
      dispatching = false
    }
  }
  /** Всяко публично действие минава оттук: промяната е завършена, преди да бъдат доставени известията. */
  function run<T>(action: () => T): T {
    try {
      return action()
    } finally {
      flush()
    }
  }

  const fail = (code: DominoRoomErrorCode, extra: { field?: string | null } = {}): DominoRoomFailure => ({ ok: false, code, message: DOMINO_ROOM_ERROR_MESSAGES[code], ...extra })

  function isAdmissionOpen(): boolean {
    if (stopped) return false
    try {
      return deps.isAdmissionOpen() === true
    } catch {
      return false
    }
  }
  /** Стартовата бариера (Етап 5Д): мач се започва само когато модулът на мачовете е готов. Липсва → само общата бариера; хвърлено изключение = затворена. */
  function isStartOpen(): boolean {
    if (deps.isStartOpen === undefined) return true
    try {
      return deps.isStartOpen() === true
    } catch {
      return false
    }
  }

  // ── Снимки (замразени копия; извикващият никога не държи вътрешно състояние) ──
  function snapshot(room: RoomState): DominoWaitingRoom {
    return Object.freeze({
      id: room.id,
      creatorProfileId: room.creatorProfileId,
      capacity: room.capacity,
      entryFee: room.entryFee,
      startMode: room.startMode,
      turnSeconds: room.turnSeconds,
      waitMinutes: room.waitMinutes,
      expiresAt: room.expiresAt,
      createdAt: room.createdAt,
      locked: room.locked,
      voiceEnabled: room.voiceEnabled,
      voiceTableId: room.voiceTableId,
      members: Object.freeze(room.members.map(snapshotMember)),
      authorizedProfileIds: Object.freeze([...room.authorized]),
      removedProfileIds: Object.freeze([...room.removed]),
      startState: room.start === null ? 'idle' : room.start.state,
      startMatchId: room.start === null ? null : room.start.claim.matchId,
    })
  }
  function snapshotMember(member: MutableMember): DominoWaitingRoomMember {
    return Object.freeze({ profileId: member.profileId, displayName: member.displayName, avatarUrl: member.avatarUrl, connectionId: member.connectionId, joinedAt: member.joinedAt })
  }

  // ── Срок за изчакване ──
  function cancelExpiry(roomId: string): void {
    expiryTimers.get(roomId)?.()
    expiryTimers.delete(roomId)
  }
  function scheduleExpiry(room: RoomState): void {
    if (stopped) return
    cancelExpiry(room.id)
    expiryTimers.set(room.id, deps.clock.schedule(() => {
      expiryTimers.delete(room.id)
      run(() => {
        if (rooms.get(room.id) !== room) return
        // Ранно задействан таймер (разлика в часовниците) → нов опит до срока. Масата с жива претенция/задържане НЕ се пре-планира тук
        // (иначе при изтекъл срок ще се върти без край): таймерът се възстановява при abortStart/releaseStartHold.
        if (!expireIfDue(room.id) && room.start === null) scheduleExpiry(room)
      })
    }, Math.max(0, room.expiresAt - deps.clock.now())))
  }
  /** true — срокът е изтекъл и масата е закрита сега. Вика се синхронно преди всяко действие по масата, затова закъснял таймер не позволява старт след срока. */
  function expireIfDue(roomId: string): boolean {
    const room = rooms.get(roomId)
    if (room === undefined || deps.clock.now() < room.expiresAt) return false
    if (room.start !== null) return false // претендиран/задържан старт не изтича
    closeRoom(room, 'expired')
    return true
  }

  // ── Вътрешни промени ──
  function unindex(roomId: string, member: MutableMember): void {
    if (member.connectionId !== null && byConnection.get(member.connectionId) === roomId) byConnection.delete(member.connectionId)
    if (byProfile.get(member.profileId) === roomId) byProfile.delete(member.profileId)
  }
  /** Закрива масата: освобождава всички участници (reason 'room_closed' за останалите), индексите и таймера. При 'started' не се изпращат member_left. */
  function closeRoom(room: RoomState, reason: DominoRoomCloseReason, leaver?: { member: MutableMember; reason: DominoMemberLeaveReason; cause?: DominoReleaseCause }): void {
    cancelExpiry(room.id)
    rooms.delete(room.id)
    const finalRoom = snapshot(room)
    const members = [...room.members]
    for (const member of members) unindex(room.id, member)
    room.members = []
    if (reason !== 'started') {
      for (const member of members) {
        const own = leaver !== undefined && leaver.member === member
        emit({
          type: 'member_left',
          room: finalRoom,
          member: snapshotMember(member),
          reason: own ? leaver.reason : 'room_closed',
          ...(own && leaver.cause !== undefined ? { cause: leaver.cause } : {}),
        })
      }
    }
    emit({ type: 'room_closed', room: finalRoom, reason })
  }
  /** Премахва един участник (напускане, премахване, освобождаване). Създателят, който си тръгва, закрива масата. */
  function removeMember(room: RoomState, member: MutableMember, reason: Exclude<DominoMemberLeaveReason, 'room_closed'>, cause?: DominoReleaseCause): { closed: boolean } {
    if (member.profileId === room.creatorProfileId) {
      closeRoom(room, 'creator_left', { member, reason, ...(cause === undefined ? {} : { cause }) })
      return { closed: true }
    }
    unindex(room.id, member)
    room.members = room.members.filter((item) => item !== member)
    emit({ type: 'member_left', room: snapshot(room), member: snapshotMember(member), reason, ...(cause === undefined ? {} : { cause }) })
    return { closed: false }
  }
  function setStartState(room: RoomState, next: RoomState['start']): void {
    const from: DominoStartState = room.start === null ? 'idle' : room.start.state
    room.start = next
    const to: DominoStartState = next === null ? 'idle' : next.state
    if (from !== to) emit({ type: 'start_state_changed', room: snapshot(room), from, to })
  }
  function makeClaim(room: RoomState, trigger: DominoStartTrigger): DominoStartClaim {
    const claim: DominoStartClaim = Object.freeze({
      claimId: deps.createId(),
      matchId: deps.createId(),
      roomId: room.id,
      trigger,
      creatorProfileId: room.creatorProfileId,
      capacity: room.capacity,
      entryFee: room.entryFee,
      turnSeconds: room.turnSeconds,
      startMode: room.startMode,
      voiceTableId: room.voiceTableId,
      locked: room.locked,
      authorizedProfileIds: Object.freeze([...room.authorized]),
      profileIds: Object.freeze(room.members.map((member) => member.profileId)),
      claimedAt: deps.clock.now(),
    })
    cancelExpiry(room.id) // докато стартът е жив, срокът не тече; възстановява се при abortStart/releaseStartHold
    setStartState(room, { state: 'starting', claim })
    return claim
  }
  const isFull = (room: RoomState): boolean => room.members.length === room.capacity

  /** Структурна проверка и нормализиране на заявката през общия парсер на Етап 5А (никога тихо коригиране; Proxy/аксесор → отказ без изпълнение на чужд код). */
  function readRequest(request: unknown): { ok: true; request: DominoTableRequest } | { ok: false; field: string | null } {
    if (typeof request !== 'object' || request === null || Array.isArray(request) || utilTypes.isProxy(request)) return { ok: false, field: null }
    const raw: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of Reflect.ownKeys(request)) {
      const descriptor = Object.getOwnPropertyDescriptor(request, key)
      if (typeof key !== 'string' || descriptor === undefined || !('value' in descriptor)) return { ok: false, field: null }
      raw[key] = descriptor.value
    }
    // Разбраната заявка съдържа ВСИЧКИ полета; непълна/допълнена заявка се нормализира от парсера или се отказва (unknown_field).
    const parsed = parseDominoTableRequest(raw)
    if (!parsed.ok) return { ok: false, field: parsed.field }
    return { ok: true, request: parsed.request }
  }

  function participation(profileId: string, entryFee: number): DominoRoomFailure | null {
    let verdict: ReturnType<DominoParticipationCheck>
    try {
      verdict = deps.checkParticipation({ profileId, entryFee })
    } catch (cause) {
      try { deps.onError?.(cause) } catch { /* без разпространение */ }
      return fail('domino_room_unavailable')
    }
    if (typeof verdict !== 'object' || verdict === null || verdict.ok !== true) {
      if (typeof verdict === 'object' && verdict !== null && verdict.ok === false && typeof verdict.code === 'string' && typeof verdict.message === 'string') {
        return { ok: false, code: verdict.code, message: verdict.message, ...(verdict.location === undefined ? {} : { location: verdict.location }) }
      }
      return fail('domino_room_unavailable')
    }
    return null
  }

  // ── Гласова резервация (Етап 5Г) ──
  const VOICE_MESSAGE_MAX_LENGTH = 300
  function abortVoice(voiceTableId: string): void {
    try {
      deps.voice?.abort(voiceTableId)
    } catch (cause) {
      try { deps.onError?.(cause) } catch { /* без разпространение */ }
    }
  }
  /** Резервира гласова маса през порта. Липсващ порт, грешка или невалиден отговор → `domino_room_voice_unavailable`; невалиден идентификатор се връща, за да не остане слот зает. */
  function reserveVoice(profileId: string): { ok: true; voiceTableId: string } | DominoRoomFailure {
    const port = deps.voice
    if (port === undefined) return fail('domino_room_voice_unavailable')
    let verdict: DominoVoiceReservation
    try {
      verdict = port.reserve(profileId)
    } catch (cause) {
      try { deps.onError?.(cause) } catch { /* без разпространение */ }
      return fail('domino_room_voice_unavailable')
    }
    if (typeof verdict !== 'object' || verdict === null) return fail('domino_room_voice_unavailable')
    if (verdict.ok === true) {
      const reservedId: unknown = verdict.voiceTableId
      if (isId(reservedId)) return { ok: true, voiceTableId: reservedId }
      if (typeof reservedId === 'string' && reservedId.length > 0) abortVoice(reservedId)
      return fail('domino_room_voice_unavailable')
    }
    const message = typeof verdict.message === 'string' && verdict.message.length > 0 ? verdict.message.slice(0, VOICE_MESSAGE_MAX_LENGTH) : DOMINO_ROOM_ERROR_MESSAGES.domino_room_voice_unavailable
    return { ok: false, code: 'domino_room_voice_unavailable', message, ...(typeof verdict.voiceCode === 'string' && verdict.voiceCode.length <= 64 ? { voiceCode: verdict.voiceCode } : {}) }
  }

  // ── Публични действия ──

  function createRoom(input: CreateDominoRoomInput): { ok: true; room: DominoWaitingRoom } | DominoRoomFailure {
    return run(() => {
      if (!isAdmissionOpen()) return fail('domino_room_unavailable')
      if (!isId(input.connectionId) || !isId(input.profileId) || typeof input.displayName !== 'string' || !(input.avatarUrl === null || typeof input.avatarUrl === 'string')) {
        return fail('domino_room_invalid_request', { field: null })
      }
      const parsed = readRequest(input.request)
      if (!parsed.ok) return fail('domino_room_invalid_request', { field: parsed.field })
      const request = parsed.request
      const gate = evaluateDominoPaidMatchGate(request.entryFee, deps.paidMatchesAvailable)
      if (!gate.ok) return gate
      if (byProfile.has(input.profileId) || byConnection.has(input.connectionId)) return fail('domino_room_duplicate_member')
      if (rooms.size >= limits.maxRooms) return fail('domino_room_limit_reached')
      // Гласовата маса се резервира ТУК — след всички евтини проверки и преди порта за участие (Етап 5Г); всяка по-късна неуспешна стъпка я връща ТОЧНО веднъж.
      // При успех собствеността минава към масата (`reservedVoiceId = null`); оттам нататък се освобождава само от края на масата (поток известия).
      let reservedVoiceId: string | null = null
      try {
        if (request.voiceEnabled) {
          const reserved = reserveVoice(input.profileId)
          if (!reserved.ok) return reserved
          reservedVoiceId = reserved.voiceTableId
        }
        const refused = participation(input.profileId, request.entryFee)
        if (refused !== null) return refused

        const now = deps.clock.now()
        const room: RoomState = {
          id: deps.createId(),
          creatorProfileId: input.profileId,
          capacity: request.capacity,
          entryFee: request.entryFee,
          startMode: request.startMode,
          turnSeconds: request.turnSeconds,
          waitMinutes: request.waitMinutes,
          expiresAt: now + tableWaitMs(request.waitMinutes),
          createdAt: now,
          locked: request.locked,
          voiceEnabled: request.voiceEnabled,
          voiceTableId: reservedVoiceId,
          members: [{ profileId: input.profileId, displayName: input.displayName, avatarUrl: input.avatarUrl, connectionId: input.connectionId, joinedAt: now }],
          authorized: request.locked ? new Set([input.profileId]) : new Set(),
          removed: new Set(),
          start: null,
          closeWhenIdle: false,
        }
        // Таймерът е ПЪРВИ (единственото, което може да хвърли): масата се регистрира едва когато нищо вече не може да се провали.
        scheduleExpiry(room)
        rooms.set(room.id, room)
        byProfile.set(input.profileId, room.id)
        byConnection.set(input.connectionId, room.id)
        const created = snapshot(room)
        emit({ type: 'room_created', room: created })
        reservedVoiceId = null
        return { ok: true as const, room: created }
      } finally {
        if (reservedVoiceId !== null) abortVoice(reservedVoiceId)
      }
    })
  }

  /** Сядане. При автоматичен старт и запълване претенцията се създава в СЪЩАТА стъпка (`start`), затова един-единствен извикващ получава правото да стартира. */
  function joinRoom(input: JoinDominoRoomInput): { ok: true; room: DominoWaitingRoom; start: DominoStartClaim | null } | DominoRoomFailure {
    return run(() => {
      if (!isAdmissionOpen()) return fail('domino_room_unavailable')
      if (!isId(input.roomId) || !isId(input.connectionId) || !isId(input.profileId) || typeof input.displayName !== 'string' || !(input.avatarUrl === null || typeof input.avatarUrl === 'string')) {
        return fail('domino_room_invalid_request', { field: null })
      }
      if (expireIfDue(input.roomId)) return fail('domino_room_expired')
      const room = rooms.get(input.roomId)
      if (room === undefined) return fail('domino_room_not_found')
      if (byProfile.has(input.profileId) || byConnection.has(input.connectionId)) return fail('domino_room_duplicate_member')
      // Премахнатият от създателя не сяда пак на ТАЗИ маса — нито директно, нито с покана, нито при повторно свързване (всичко минава оттук).
      if (room.removed.has(input.profileId)) return fail('domino_room_removed')
      if (isFull(room)) return fail('domino_room_full')
      if (room.start !== null) return fail('domino_room_start_pending')
      // Заключена маса — последната проверка непосредствено преди заемането на мястото.
      if (room.locked && !room.authorized.has(input.profileId)) return fail('domino_room_locked')
      const gate = evaluateDominoPaidMatchGate(room.entryFee, deps.paidMatchesAvailable)
      if (!gate.ok) return gate
      const refused = participation(input.profileId, room.entryFee)
      if (refused !== null) return refused

      const member: MutableMember = { profileId: input.profileId, displayName: input.displayName, avatarUrl: input.avatarUrl, connectionId: input.connectionId, joinedAt: deps.clock.now() }
      room.members.push(member)
      byProfile.set(member.profileId, room.id)
      byConnection.set(member.connectionId!, room.id)
      emit({ type: 'member_joined', room: snapshot(room), member: snapshotMember(member) })
      const start = room.startMode === 'auto' && isFull(room) && isStartOpen() ? makeClaim(room, 'auto') : null
      return { ok: true as const, room: snapshot(room), start }
    })
  }

  /** Излизане от масата (по връзката). Създателят закрива масата. Не засяга мястото при затворена връзка — за това е detachConnection. */
  function leaveRoom(connectionId: string): { ok: true; room: DominoWaitingRoom; closed: boolean } | DominoRoomFailure {
    return run(() => {
      const roomId = byConnection.get(connectionId)
      const room = roomId === undefined ? undefined : rooms.get(roomId)
      if (room === undefined) return fail('domino_room_not_found')
      if (expireIfDue(room.id)) return fail('domino_room_expired')
      if (room.start !== null) return fail('domino_room_start_pending')
      const member = room.members.find((item) => item.connectionId === connectionId)
      if (member === undefined) return fail('domino_room_not_found')
      const before = snapshot(room)
      const { closed } = removeMember(room, member, 'left')
      return { ok: true as const, room: closed ? before : snapshot(room), closed }
    })
  }

  /**
   * Излизане от масата по профил — за член без активна връзка (след detachConnection
   * мястото се пази, но byConnection вече не го намира и leaveRoom(connectionId) отказва).
   * Същите правила и последици като leaveRoom (reason 'left'; създателят закрива масата);
   * разликата от releaseProfile е, че това е доброволно напускане, а не системно освобождаване.
   * Масата с жив старт не се променя (domino_room_start_pending) — викащият опитва по-късно.
   */
  function leaveRoomByProfile(profileId: string): { ok: true; room: DominoWaitingRoom; closed: boolean } | DominoRoomFailure {
    return run(() => {
      const roomId = byProfile.get(profileId)
      const room = roomId === undefined ? undefined : rooms.get(roomId)
      if (room === undefined) return fail('domino_room_not_found')
      if (expireIfDue(room.id)) return fail('domino_room_expired')
      if (room.start !== null) return fail('domino_room_start_pending')
      const member = room.members.find((item) => item.profileId === profileId)
      if (member === undefined) return fail('domino_room_not_found')
      const before = snapshot(room)
      const { closed } = removeMember(room, member, 'left')
      return { ok: true as const, room: closed ? before : snapshot(room), closed }
    })
  }

  /**
   * Освобождаване на седнал участник БЕЗ наказание по решение на системата (D1: активен мач/друга игра има приоритет; несъответствие при старта).
   * Не засяга масата с жив старт (претенция/задържане): оркестраторът на 5Д първо прекратява претенцията (abortStart) и после освобождава.
   */
  function releaseProfile(profileId: string, cause: DominoReleaseCause): { ok: true; room: DominoWaitingRoom; closed: boolean } | DominoRoomFailure {
    return run(() => {
      const roomId = byProfile.get(profileId)
      const room = roomId === undefined ? undefined : rooms.get(roomId)
      if (room === undefined) return fail('domino_room_not_found')
      if (expireIfDue(room.id)) return fail('domino_room_expired')
      if (room.start !== null) return fail('domino_room_start_pending')
      const member = room.members.find((item) => item.profileId === profileId)
      if (member === undefined) return fail('domino_room_not_found')
      const before = snapshot(room)
      const { closed } = removeMember(room, member, 'released', cause)
      return { ok: true as const, room: closed ? before : snapshot(room), closed }
    })
  }

  /** Премахване на седнал играч от създателя (D4): само създателят, само при ръчен старт, само преди старта, не себе си; забрана за ТАЗИ маса; заключена маса — отнема се и правото. */
  function kickMember(connectionId: string, targetProfileId: string): { ok: true; room: DominoWaitingRoom; member: DominoWaitingRoomMember } | DominoRoomFailure {
    return run(() => {
      const roomId = byConnection.get(connectionId)
      const room = roomId === undefined ? undefined : rooms.get(roomId)
      if (room === undefined) return fail('domino_room_not_found')
      if (expireIfDue(room.id)) return fail('domino_room_expired')
      if (room.start !== null) return fail('domino_room_start_pending')
      const caller = room.members.find((item) => item.connectionId === connectionId)
      if (caller === undefined || caller.profileId !== room.creatorProfileId) return fail('domino_room_not_host')
      if (room.startMode !== 'manual') return fail('domino_room_removal_unavailable')
      if (typeof targetProfileId !== 'string' || targetProfileId === room.creatorProfileId) return fail('domino_room_invalid_target')
      const target = room.members.find((item) => item.profileId === targetProfileId)
      if (target === undefined) return fail('domino_room_invalid_target')
      if (!room.removed.has(targetProfileId) && room.removed.size >= limits.maxRemovedProfiles) return fail('domino_room_removal_limit')
      room.removed.add(targetProfileId)
      room.authorized.delete(targetProfileId) // заключена маса: връща се само ако е възможно (но премахнатият не сяда пак на тази маса)
      const memberSnapshot = snapshotMember(target)
      removeMember(room, target, 'removed')
      return { ok: true as const, room: snapshot(room), member: memberSnapshot }
    })
  }

  /** Ръчен старт: САМО валидация и претенция (реалният старт е 5Д). Само създателят, само при ръчен режим и пълна маса; изтекла маса не стартира. */
  function startRoom(connectionId: string): { ok: true; room: DominoWaitingRoom; start: DominoStartClaim } | DominoRoomFailure {
    return run(() => {
      const roomId = byConnection.get(connectionId)
      const room = roomId === undefined ? undefined : rooms.get(roomId)
      if (room === undefined) return fail('domino_room_not_found')
      if (room.start !== null) return fail('domino_room_start_pending')
      const caller = room.members.find((item) => item.connectionId === connectionId)
      if (caller === undefined || caller.profileId !== room.creatorProfileId) return fail('domino_room_not_host')
      if (expireIfDue(room.id)) return fail('domino_room_expired')
      if (!isAdmissionOpen() || !isStartOpen()) return fail('domino_room_unavailable')
      const gate = evaluateDominoPaidMatchGate(room.entryFee, deps.paidMatchesAvailable)
      if (!gate.ok) return gate
      if (room.startMode !== 'manual') return fail('domino_room_not_manual')
      if (!isFull(room)) return fail('domino_room_not_full')
      const claim = makeClaim(room, 'manual')
      return { ok: true as const, room: snapshot(room), start: claim }
    })
  }

  /** Нов опит за автоматичен старт след потвърдено незаписан (прекратен) старт: само при автоматичен режим, пълна маса и свободна от претенция маса. */
  function retryAutoStart(roomId: string): { ok: true; room: DominoWaitingRoom; start: DominoStartClaim } | DominoRoomFailure {
    return run(() => {
      if (!isId(roomId)) return fail('domino_room_not_found')
      if (expireIfDue(roomId)) return fail('domino_room_expired')
      const room = rooms.get(roomId)
      if (room === undefined) return fail('domino_room_not_found')
      if (room.start !== null) return fail('domino_room_start_pending')
      if (!isAdmissionOpen() || !isStartOpen()) return fail('domino_room_unavailable')
      const gate = evaluateDominoPaidMatchGate(room.entryFee, deps.paidMatchesAvailable)
      if (!gate.ok) return gate
      if (room.startMode !== 'auto') return fail('domino_room_not_manual')
      if (!isFull(room)) return fail('domino_room_not_full')
      const claim = makeClaim(room, 'auto')
      return { ok: true as const, room: snapshot(room), start: claim }
    })
  }

  // ── Живот на претенцията ──
  /** Претенцията е паднала (масата пак чака): или се затваря (администраторът е спрял новите мачове междувременно), или се възстановява срокът. */
  function afterClaimDropped(room: RoomState): { ok: true; room: DominoWaitingRoom } {
    const final = snapshot(room)
    if (room.closeWhenIdle) {
      closeRoom(room, 'disabled')
      return { ok: true as const, room: final }
    }
    scheduleExpiry(room)
    return { ok: true as const, room: final }
  }

  /**
   * Етап 9А: администраторът спря новите мачове — всички чакащи маси се затварят безопасно (причина 'disabled'): нищо не е удържано (входът се удържа едва при реалния старт), участниците се освобождават,
   * гласът и поканите приключват по общия път (room_closed). Маса с жива претенция/задържане НЕ се прекъсва — затваря се веднага щом претенцията падне (afterClaimDropped).
   */
  function closeAllWaiting(): { closed: number; deferred: number } {
    return run(() => {
      let closed = 0
      let deferred = 0
      for (const room of [...rooms.values()]) {
        if (room.start === null) {
          closeRoom(room, 'disabled')
          closed += 1
        } else {
          room.closeWhenIdle = true
          deferred += 1
        }
      }
      return { closed, deferred }
    })
  }

  /** Новите мачове са разрешени отново, преди отложеното затваряне да е станало: масите с жива претенция остават (отложеното затваряне се отменя). */
  function clearDeferredClose(): void {
    for (const room of rooms.values()) room.closeWhenIdle = false
  }

  function claimedRoom(roomId: string, claimId: string): RoomState | null {
    const room = rooms.get(roomId)
    return room !== undefined && room.start !== null && room.start.claim.claimId === claimId ? room : null
  }

  /** Стартът е с неясен резултат (напр. COMMIT хвърли и проверката не доказа нито запис, нито липса): масата и участниците остават заети със същия matchId. */
  function holdStart(roomId: string, claimId: string): { ok: true; room: DominoWaitingRoom } | DominoRoomFailure {
    return run(() => {
      const room = claimedRoom(roomId, claimId)
      if (room === null || room.start === null || room.start.state !== 'starting') return fail('domino_room_claim_mismatch')
      setStartState(room, { state: 'held', claim: room.start.claim })
      return { ok: true as const, room: snapshot(room) }
    })
  }

  /** Стартът е доказано незапочнат (отказ преди записа): претенцията пада, масата се връща към чакане; срокът се възстановява. */
  function abortStart(roomId: string, claimId: string): { ok: true; room: DominoWaitingRoom } | DominoRoomFailure {
    return run(() => {
      const room = claimedRoom(roomId, claimId)
      if (room === null || room.start === null || room.start.state !== 'starting') return fail('domino_room_claim_mismatch')
      setStartState(room, null)
      return afterClaimDropped(room)
    })
  }

  /** Задържан старт, доказано НЕзаписан: масата се връща към чакане (същият matchId не се ползва повече). */
  function releaseStartHold(roomId: string, claimId: string): { ok: true; room: DominoWaitingRoom } | DominoRoomFailure {
    return run(() => {
      const room = claimedRoom(roomId, claimId)
      if (room === null || room.start === null || room.start.state !== 'held') return fail('domino_room_claim_mismatch')
      setStartState(room, null)
      return afterClaimDropped(room)
    })
  }

  /** Стартът е доказано записан: масата се затваря (reason 'started'), участниците и индексите се освобождават. Единствената успешна финализация на претенция. */
  function finalizeStart(roomId: string, claimId: string): { ok: true; room: DominoWaitingRoom; claim: DominoStartClaim } | DominoRoomFailure {
    return run(() => {
      const room = claimedRoom(roomId, claimId)
      if (room === null || room.start === null) return fail('domino_room_claim_mismatch')
      const claim = room.start.claim
      const final = snapshot(room)
      closeRoom(room, 'started')
      return { ok: true as const, room: final, claim }
    })
  }

  // ── Права за сядане (покани) ──

  /** Приета покана → право за сядане на заключената чакаща маса за целия ѝ живот. false — няма такава, не е заключена, не е в чакане, профилът е премахнат от нея или е достигнат таванът. Идемпотентно. */
  function authorizeProfile(roomId: string, profileId: string): boolean {
    return run(() => {
      if (!isId(roomId) || !isId(profileId)) return false
      if (expireIfDue(roomId)) return false
      const room = rooms.get(roomId)
      if (room === undefined || !room.locked || room.start !== null || room.removed.has(profileId)) return false
      if (room.authorized.has(profileId)) return true
      if (room.authorized.size >= limits.maxAuthorizedProfiles) return false
      room.authorized.add(profileId)
      return true
    })
  }

  // ── Връзки ──

  /** Затворена връзка: мястото се ПАЗИ (по профил), връзката се освобождава. */
  function detachConnection(connectionId: string): void {
    run(() => {
      const roomId = byConnection.get(connectionId)
      if (roomId === undefined) return
      byConnection.delete(connectionId)
      const room = rooms.get(roomId)
      const member = room?.members.find((item) => item.connectionId === connectionId)
      if (member !== undefined) member.connectionId = null
    })
  }

  /** Връщане в чакалнята (нова връзка на същия профил): мястото и редът се запазват; старата връзка губи достъп. null — профилът няма място (или масата е изтекла/закрита). */
  function reconnectMember(connectionId: string, profileId: string): DominoWaitingRoom | null {
    return run(() => {
      if (!isId(connectionId) || !isId(profileId)) return null
      const roomId = byProfile.get(profileId)
      if (roomId === undefined) return null
      if (expireIfDue(roomId)) return null
      const room = rooms.get(roomId)
      const member = room?.members.find((item) => item.profileId === profileId)
      if (room === undefined || member === undefined) return null
      // Връзка, вече свързана с място: само ако е СЪЩОТО място (идемпотентно); чуждо място никога не се прехвърля.
      if (byConnection.has(connectionId)) return member.connectionId === connectionId ? snapshot(room) : null
      if (member.connectionId !== null) byConnection.delete(member.connectionId)
      member.connectionId = connectionId
      byConnection.set(connectionId, room.id)
      return snapshot(room)
    })
  }

  // ── Спиране ──
  /** Спиране на сървъра: таймерите се отменят, нови маси/сядания/стартове се отказват. Съществуващите места остават до край на процеса. */
  function shutdown(): void {
    stopped = true
    for (const cancel of expiryTimers.values()) cancel()
    expiryTimers.clear()
  }

  // ── Четене ──
  const lookup = (roomId: string | undefined): DominoWaitingRoom | null => {
    const room = roomId === undefined ? undefined : rooms.get(roomId)
    return room === undefined ? null : snapshot(room)
  }

  return {
    createRoom,
    joinRoom,
    leaveRoom,
    leaveRoomByProfile,
    releaseProfile,
    kickMember,
    startRoom,
    retryAutoStart,
    holdStart,
    abortStart,
    releaseStartHold,
    finalizeStart,
    authorizeProfile,
    detachConnection,
    reconnectMember,
    expireIfDue: (roomId: string): boolean => run(() => expireIfDue(roomId)),
    closeAllWaiting,
    clearDeferredClose,
    shutdown,
    getRoomById: (roomId: string): DominoWaitingRoom | null => lookup(roomId),
    getRoomByConnectionId: (connectionId: string): DominoWaitingRoom | null => lookup(byConnection.get(connectionId)),
    getRoomByProfileId: (profileId: string): DominoWaitingRoom | null => lookup(byProfile.get(profileId)),
    /** Всички чакащи маси по ред на създаване (без скритите данни — изгледът за списъка е dominoWaitingRoomViews.ts). */
    listRooms: (): readonly DominoWaitingRoom[] => Object.freeze([...rooms.values()].map(snapshot)),
    /** Броячи за диагностика и тестове за течове: маси, седнали профили, свързани връзки, активни таймери. */
    stats: () => ({ rooms: rooms.size, seatedProfiles: byProfile.size, boundConnections: byConnection.size, expiryTimers: expiryTimers.size }),
  }
}

export type DominoWaitingRoomsStore = ReturnType<typeof createDominoWaitingRoomsStore>

// Домино — канал на мача (Етап 5Е): игрови команди, защитено състояние към участниците, връщане в играта и непоказани резултати. Тънък слой между връзките (WebSocket) и модула на мачовете (runtime + трайно хранилище).
//
// Принципи (заданието на собственика за 5Е):
//   • Идентичността е само от удостоверената сървърна сесия: профилът е от връзката (`getConnection`), ролята/флагът — от общата проверка на 5А (`evaluateDominoAccess`); съобщението не носи „кой съм“.
//     Команда от изместена/остаряла връзка (`status !== 'connected'`) се игнорира без отговор и без промяна (W2) — мястото принадлежи на актуалната връзка.
//   • Състоянието към клиента е защитеният изглед на получателя от runtime (`getDelivery`): собствена ръка, брой плочки на другите — никога чужди ръце. Праща се към ЖИВАТА връзка на всеки участник при всеки приет
//     преход и при възстановяване на мача; при заявка — пълно състояние. Старите игрови команди никога не се повтарят автоматично: неясен запис → `pending`, окончателният изход идва със следващо съобщение.
//   • Активният мач се открива по ПРОФИЛ в трайното хранилище (не по връзка, браузър, устройство или сесия, и независимо от продължителността на прекъсването); при удостоверяване на връзката сървърът праща
//     `domino_active_match` (задължителното известие за връщане в играта — визуалният попъп е Етап 7), а при непоказани резултати — `domino_results`.
//     Връщане като в Белот (Етап 1 на „Белот като еталон“): известието се подновява и при отваряне на лобито (`reannounce`: само `domino_active_match`, ограничена честота), а временно недостъпно хранилище
//     никога не е „няма мач“ — липсващите части се опитват наново в ограничена верига (най-много `DOMINO_ANNOUNCE_RETRY_DELAYS_MS.length` опита на връзка; затварянето на връзката я прекратява).
//     При нормален старт на мач известие НЕ се праща: първото състояние отваря полето само (известието би поискало допълнително „Върни се“).
//   • Потвърждението на резултата от играча (`acknowledge_domino_result` → `markResultSeen`) е отделно от потвърждението на outbox към финансите.
//   • Етап 9А: известието за АНУЛИРАН мач е трайно по профил (записано с анулирането) и се праща като `domino_cancellations` при удостоверяване на връзката, при заявка и на живо (`onMatchCancelled`, от потребителя на outbox);
//     сумата е от финансовия ledger (идва готова от хранилището); потвърждава се от играча (`acknowledge_domino_cancellation` → `markCancellationSeen`) и повече не се праща.
//   • Без време, таймери и случайност (часът се подава); грешка на получател или модул никога не се разпространява към другите игри: всяко съобщение се обработва в защитена обвивка.

import type { DominoMatchEventView, DominoMatchView } from '../engine/index.js'
import type { DominoOutboxHandler } from '../finance/dominoOutboxProcessor.js'
import type { DominoRuntimeCommandResult, DominoRuntimeDelivery, DominoRuntimeNotification } from '../runtime/index.js'
import type { DominoMarkCancellationSeen, DominoMarkResultSeen, DominoStoreActionResult, DominoStoreRead, DominoUnseenCancellation, DominoUnseenResult } from '../store/index.js'
import { evaluateDominoAccess, type DominoAccessSession } from '../tables/dominoAccess.js'
import { isDominoTestFeatureEnabled } from '../tables/dominoFeatureFlag.js'
import type { DominoActiveGift, DominoGiftServerMessage, DominoMatchClientMessage, DominoMatchErrorCode, DominoMatchServerMessage, DominoMatchStateCause, DominoMatchVoiceSpeak, DominoWireCancellation, DominoWireCommand, DominoWireResult } from '../protocol/dominoMatchProtocol.js'
import type { DominoSpectatorServerMessage } from '../protocol/dominoSpectatorProtocol.js'
import { DOMINO_GIFT_OVERLAY_DURATION_MS, readDominoMatchRequestId } from '../protocol/dominoMatchProtocol.js'

export type DominoChannelConnection = { profileId: string | null; status: string }

/** Повторно известие за активен мач (`reannounce`): най-много едно на връзка за този интервал — заявките на лобито не трупат четения от хранилището. */
export const DOMINO_REANNOUNCE_MIN_INTERVAL_MS = 2_000
/**
 * Временно недостъпно хранилище (или мач, който още не се обслужва за повторно известие): най-много толкова ПОВТОРНИ опита на верига, с тези закъснения; една верига на връзка. След изчерпването новото
 * известие идва само със свързване или заявка на лобито. Недостъпността НИКОГА не означава „няма мач“ — нищо не се праща и нищо не се освобождава.
 */
export const DOMINO_ANNOUNCE_RETRY_DELAYS_MS: readonly number[] = [1_500, 5_000]

/** Частите на известието при удостоверяване: активният мач, непоказаните резултати, непотвърдените анулирания. */
type AnnouncePart = 'match' | 'results' | 'cancellations'
const ALL_ANNOUNCE_PARTS: readonly AnnouncePart[] = ['match', 'results', 'cancellations']

/** Какво каналът иска от модула на мачовете (структурно; `DominoMatchModule` го изпълнява). */
export type DominoChannelModulePort = {
  /** Команда към runtime (липсва runtime → отказ `module-not-ready`). */
  submitCommand: (matchId: string, actorId: string, command: unknown) => DominoRuntimeCommandResult
  getDelivery: (matchId: string, viewerId: string) => DominoRuntimeDelivery | null
  /** Участниците по места (за разпращането); null — мачът не е в runtime. */
  getMatchPlayers: (matchId: string) => readonly string[] | null
  /** Активният мач по профил от трайното хранилище; `unavailable` ≠ „няма“. */
  findActiveMatchOf: (profileId: string) => { status: 'ok'; matchId: string | null } | { status: 'unavailable' }
  findUnseenResults: (profileId: string) => DominoStoreRead<readonly DominoUnseenResult[]>
  /** Реално изплатената награда на профила за мача (от финансовия леджър, след комисионата) или null. Липсва/недостъпно → съобщението е без сума (клиентът не показва награда). */
  findPrizeAmount?: (matchId: string, profileId: string) => DominoStoreRead<number | null>
  markResultSeen: (matchId: string, profileId: string, seenAt: number) => DominoStoreActionResult<DominoMarkResultSeen>
  /** Етап 9А: непотвърдените известия за анулиран мач (трайни; сумата е от леджъра на финансите) и потвърждението им от играча. */
  findUnseenCancellations: (profileId: string) => DominoStoreRead<readonly DominoUnseenCancellation[]>
  markCancellationSeen: (matchId: string, profileId: string, seenAt: number) => DominoStoreActionResult<DominoMarkCancellationSeen>
}

/** Гласът на мача (Етап 7В): гласовата маса и решението за говорене за активен участник; null — без глас (структурно: `DominoTableCommunication`). */
export type DominoChannelCommunicationPort = {
  matchVoiceFor: (matchId: string, profileId: string) => { voiceTableId: string; voiceSpeak: DominoMatchVoiceSpeak | null } | null
}

/**
 * Наблюдението на мача („Гледай“; `dominoSpectators.ts`): зрителите не са участници и не минават през канала на мача — каналът само ги уведомява за събитията на runtime и за затворени връзки, отказва им игровите команди
 * и им показва кой от участниците гледа. Липсва → без наблюдение.
 */
export type DominoChannelSpectatorsPort = {
  onNotification: (note: DominoRuntimeNotification) => void
  onConnectionClosed: (connectionId: string) => void
  /** Връзката гледа ТОЗИ мач (команда към него от зрител се отказва). */
  isWatching: (connectionId: string, matchId: string) => boolean
  /** Профилите са започнали собствен мач: наблюдението им приключва. */
  endForProfiles: (profileIds: readonly string[]) => void
  /** Текущият списък на зрителите на мача за участник, който току-що е получил пълно състояние (праща се винаги, и празен — началният списък за индикатора „Гледат“). */
  viewersMessage: (matchId: string) => DominoSpectatorServerMessage | null
  /** Подарък в мача към всички, които в момента го гледат (само публични полета: презентация — полет + аватар). Липсва → зрителите не виждат подаръците. */
  sendToWatchers?: (matchId: string, message: DominoGiftServerMessage) => void
  shutdown: () => void
}

/**
 * Подаръци в играта (като „Свара“ и „Човече“): плащането, идемпотентността по requestId, проверките за баланс и блокиране са в ОБЩАТА услуга (index.ts → giftItemStore.sendGiftItem, context 'domino',
 * roomId = matchId). Каналът решава само КОЙ на КОГО може да подари в мача и разпраща презентацията; нищо от това не минава през двигателя, оркестратора и финансите на Домино. Липсва → подаряването е недостъпно.
 */
export type DominoGiftSendOutcome =
  | { ok: true; isReplay: boolean; transactionId: string; giftItemId: string; giftName: string; imageUrl: string; chargedPrice: number; senderBalanceAfter: number | null }
  | { ok: false; message: string; code?: string }
export type DominoChannelGiftsPort = {
  send: (input: { senderProfileId: string; recipientProfileId: string; giftItemId: string; requestId: string; matchId: string }) => DominoGiftSendOutcome
  /** Изображението вече не е активен подарък в Домино (изтичане/замяна/край на мача) — за финализиране на изтрит подарък. */
  onImageReleased?: (imageUrl: string) => void
}

/** Членство в чата на мача (формата на `GameTableAdapter.findMembership` на общия регистър на масите). */
export type DominoMatchChatMembership = {
  tableId: string
  member: { profileId: string; displayName: string }
  recipientConnectionIds: string[]
}

/** Минимален интервал между два емотикона от един профил (мимолетно събитие — излишното се отпада тихо, като `rate_limited` в чата). */
export const DOMINO_EMOJI_MIN_INTERVAL_MS = 700

export type DominoMatchChannelDeps = {
  getConnection: (connectionId: string) => DominoChannelConnection | null
  /** Авторитетната сесия на връзката (валидна, неотменена); null — няма. */
  getSession: (connectionId: string) => DominoAccessSession
  send: (connectionId: string, message: DominoMatchServerMessage | DominoSpectatorServerMessage) => void
  module: DominoChannelModulePort
  /** Наблюдението на мача (по избор): уведомяване за събитията, отказ на команди от зрител и индикатор „Гледат“ към участниците. */
  spectators?: DominoChannelSpectatorsPort
  /** Етап 7В: гласът на мача (общата гласова услуга през `dominoComm`); липсва → състоянието е без гласови полета. */
  communication?: DominoChannelCommunicationPort
  /** Етап 7В: името за чата на мача (публичният профил); липсва → чат на мача няма (fail-closed). */
  getDisplayName?: (profileId: string) => string | null
  /** Етап 7В: мачът е доказано приключил — историята на чата му приключва. */
  onMatchEnded?: (matchId: string) => void
  /** Подаръците в играта (по избор): липсва → `send_domino_gift` се отказва с „Подаряването временно не е налично“. */
  gifts?: DominoChannelGiftsPort
  /** Таймерът за изтичането на подарък (60 s): връща функция за отмяна. Каналът не ползва реален таймер — сървърът подава `setTimeout` (без да държи процеса жив), проверките — фалшив часовник. Липсва → подаръците не изтичат по таймер (при заявка/разпращане изтеклите така или иначе не се пращат — срокът се сверява с `nowMs`). */
  schedule?: (callback: () => void, delayMs: number) => () => void
  /** Епоха в ms (за `result_seen_at`). */
  nowMs: () => number
  isFeatureEnabled?: () => boolean
  onError: (cause: unknown) => void
}

const MESSAGES: Record<DominoMatchErrorCode, string> = {
  unauthenticated: 'Трябва да влезеш в профила си.',
  domino_not_available: 'Домино не е достъпно за този профил.',
  server_unavailable: 'Домино не е достъпно в момента. Опитай отново.',
  invalid_input: 'Невалидно съобщение.',
  match_not_found: 'Този мач не е намерен.',
  not_a_participant: 'Не участваш в този мач.',
  busy: 'Сървърът е зает. Опитай отново.',
}

export function createDominoMatchChannel(deps: DominoMatchChannelDeps) {
  const isFeatureEnabled = deps.isFeatureEnabled ?? isDominoTestFeatureEnabled
  /** Живата връзка на профила (една; по-новата измества по-старата) — само за разпращане; командите се оценяват спрямо състоянието на връзката. */
  const liveByProfile = new Map<string, string>()
  /** Команди с неясен запис, чийто изход още не е известен: `matchId|actorId` → къде да се върне окончателният изход. Без повторение. */
  const pending = new Map<string, { connectionId: string; requestId: string | undefined }>()
  const players = new Map<string, readonly string[]>()
  /** Профил → мачът, в който му е доставяно състояние (за чата на мача; пази се САМО докато мачът тече — изчиства се при приключване). */
  const matchOfProfile = new Map<string, string>()
  /** Профил → последният приет емотикон (мимолетно събитие; най-много един на `DOMINO_EMOJI_MIN_INTERVAL_MS`). */
  const lastEmojiAt = new Map<string, number>()
  /** Активните подаръци: мач → получател → подаръкът (най-много един върху аватар; новият замества стария) и отмяната на таймера му. Пази се само докато мачът тече. */
  const activeGifts = new Map<string, Map<string, { gift: DominoActiveGift; cancel: () => void }>>()
  const schedule = deps.schedule ?? ((): (() => void) => () => undefined)
  /** Връзка → часът на последното повторно известие (честотата; чисти се със затварянето на връзката). */
  const lastReannounceAt = new Map<string, number>()
  /** Връзка → единствената висяща верига от повторни опити на известието (профилът е този, за който е започнала; проверява се наново при всеки опит). */
  const announceRetries = new Map<string, { cancel: () => void; profileId: string; parts: Set<AnnouncePart>; attempt: number; servedOnly: boolean }>()
  const counters = {
    commands: 0, accepted: 0, rejected: 0, pending: 0, ignoredDisplaced: 0, deliveries: 0, stateRequests: 0, announced: 0, errors: 0, emojis: 0, emojisDropped: 0, gifts: 0, giftReplays: 0, giftsRefused: 0,
    reannounced: 0, reannounceThrottled: 0, announceRetries: 0, announceRetriesExhausted: 0, startRegistered: 0,
  }
  let stopped = false

  function report(cause: unknown): void {
    counters.errors += 1
    try { deps.onError(cause) } catch { /* грешката на самия отчет не се разпространява */ }
  }
  function send(connectionId: string | undefined, message: DominoMatchServerMessage | DominoSpectatorServerMessage): void {
    if (connectionId === undefined) return
    try { deps.send(connectionId, message) } catch (cause) { report(cause) }
  }
  function sendError(connectionId: string, code: DominoMatchErrorCode, options: { requestId?: string; matchId?: string } = {}): void {
    send(connectionId, {
      type: 'domino_match_error',
      code,
      message: MESSAGES[code],
      ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
      ...(options.matchId === undefined ? {} : { matchId: options.matchId }),
    })
  }
  const withRequest = (requestId: string | undefined): { requestId?: string } => (requestId === undefined ? {} : { requestId })

  // ── Достъп ──
  /**
   * `entitled` — флагът е включен и ролята е допустима (общата проверка на 5А): само такъв профил ползва лобито и нови маси. Профил БЕЗ право (изключен флаг, липсваща/загубена роля) пак е удостоверен и има достъп
   * САМО до собствения си активен мач (команди, състояние, връщане, резултати) — започнатите мачове се довършват независимо от флага (Етап 5З).
   */
  type Access = { allowed: true; profileId: string; entitled: boolean } | { allowed: false; code: 'unauthenticated' }
  /** Профилът е от връзката; сесията трябва да е валидна и на същия профил; правото за Домино е отделно (виж `Access`). */
  function accessOf(connectionId: string): Access {
    const connection = deps.getConnection(connectionId)
    const profileId = connection?.profileId ?? null
    let session: DominoAccessSession = null
    try { session = deps.getSession(connectionId) } catch (cause) { report(cause) }
    if (session === null || profileId === null || session.profile.profileId !== profileId) return { allowed: false, code: 'unauthenticated' }
    return { allowed: true, profileId, entitled: evaluateDominoAccess(session, isFeatureEnabled).allowed }
  }

  /** Собственият активен мач на профил без право на Домино: единственият, до който има достъп. */
  function ownMatchOf(profileId: string): { ok: true; matchId: string } | { ok: false; code: 'domino_not_available' | 'server_unavailable' } {
    const found = deps.module.findActiveMatchOf(profileId)
    if (found.status !== 'ok') return { ok: false, code: 'server_unavailable' }
    return found.matchId === null ? { ok: false, code: 'domino_not_available' } : { ok: true, matchId: found.matchId }
  }

  // ── Изгледи ──
  const botControlledOf = (view: DominoMatchView, profileId: string): boolean =>
    view.players.some((player) => player.playerId === profileId && player.status === 'active' && player.control === 'bot')

  /** Гласът за този участник (Етап 7В): САМО към активен участник на мач с глас; грешка на гласовия слой никога не спира състоянието. */
  function voiceFieldsFor(matchId: string, profileId: string, phase: string): { voiceTableId?: string; voiceSpeak?: DominoMatchVoiceSpeak | null } {
    // Крайното състояние няма глас: гласовата маса се освобождава с доказаното приключване на мача (напусналият също не получава състояние — екранът му се затваря с резултата на командата).
    if (deps.communication === undefined || phase === 'finished') return {}
    try {
      const voice = deps.communication.matchVoiceFor(matchId, profileId)
      return voice === null ? {} : { voiceTableId: voice.voiceTableId, voiceSpeak: voice.voiceSpeak }
    } catch (cause) {
      report(cause)
      return {}
    }
  }

  /**
   * Победителят на приключил мач получава реално изплатената награда (от финансовия леджър, след комисионата) — само за него, само във финалното състояние. Липсваща/недостъпна/нулева → без поле
   * (безплатен мач, загубил или неуспешно четене: клиентът не показва награда). Само четене; нищо във финансите не се променя.
   */
  function prizeFieldFor(delivery: DominoRuntimeDelivery, profileId: string): { prizeAmount?: number } {
    try {
      if (deps.module.findPrizeAmount === undefined || delivery.view.phase !== 'finished' || delivery.view.result === null || delivery.view.result.winnerId !== profileId) return {}
      const found = deps.module.findPrizeAmount(delivery.matchId, profileId)
      return found.status === 'ok' && found.value !== null && Number.isSafeInteger(found.value) && found.value > 0 ? { prizeAmount: found.value } : {}
    } catch (cause) {
      report(cause)
      return {}
    }
  }

  function stateMessage(delivery: DominoRuntimeDelivery, cause: DominoMatchStateCause, requestId: string | undefined, full: boolean, profileId: string): DominoMatchServerMessage {
    const resync = full || delivery.resync === true
    return {
      type: 'domino_match_state',
      matchId: delivery.matchId,
      ...withRequest(requestId),
      cause,
      revision: delivery.revision,
      prevRevision: delivery.prevRevision,
      resync,
      view: delivery.view,
      events: resync ? [] : (delivery.events as readonly DominoMatchEventView[]),
      ...voiceFieldsFor(delivery.matchId, profileId, delivery.view.phase),
      ...prizeFieldFor(delivery, profileId),
    }
  }

  /** Живата връзка на профила (валидна, на същия профил) или undefined. */
  function liveConnectionOf(profileId: string): string | undefined {
    const connectionId = liveByProfile.get(profileId)
    if (connectionId === undefined) return undefined
    const connection = deps.getConnection(connectionId)
    if (connection === null || connection.status !== 'connected' || connection.profileId !== profileId) { liveByProfile.delete(profileId); return undefined }
    return connectionId
  }

  function playersOf(matchId: string): readonly string[] | null {
    const known = players.get(matchId)
    if (known !== undefined) return known
    const fresh = deps.module.getMatchPlayers(matchId)
    if (fresh !== null) players.set(matchId, fresh)
    return fresh
  }

  /** Към живата връзка на всеки участник — неговият защитен изглед (кеширан за ревизията в runtime). Връзка без право/изместена не получава нищо. */
  function deliverToParticipants(matchId: string, cause: DominoMatchStateCause): void {
    const participants = playersOf(matchId)
    if (participants === null) return
    for (const profileId of participants) {
      const connectionId = liveByProfile.get(profileId)
      if (connectionId === undefined) continue
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected' || connection.profileId !== profileId) { liveByProfile.delete(profileId); continue }
      try {
        const delivery = deps.module.getDelivery(matchId, profileId)
        if (delivery === null || delivery.audience !== 'participant') continue
        counters.deliveries += 1
        matchOfProfile.set(profileId, matchId)
        send(connectionId, stateMessage(delivery, cause, undefined, cause !== 'update', profileId))
      } catch (cause2) {
        report(cause2)
      }
    }
  }

  // ── Връщане в играта ──
  /**
   * Известието по профил от трайното хранилище (не от връзка, устройство или сесия), по части: активният мач (`domino_active_match`), непоказаните резултати и непотвърдените анулирания.
   * Всяка част е независима и „недостъпно“ ≠ „няма“: част, която не може да се прочете (или хвърли), се връща в `missing` за ограничено повторение — нищо не се праща вместо нея и нищо не се освобождава.
   * `servedOnly` (повторно известие): мач, който хранилището познава, но работещият процес още не обслужва (задържан старт или възстановяване), НЕ се обявява — първото състояние ще дойде самó, а
   * преждевременното известие би поискало допълнително „Върни се“ при нормален старт; частта се връща в `missing` и се опитва наново.
   */
  function announceParts(connectionId: string, profileId: string, parts: readonly AnnouncePart[], servedOnly: boolean): { hasMatch: boolean; missing: AnnouncePart[] } {
    const missing: AnnouncePart[] = []
    let hasMatch = false
    if (parts.includes('match')) {
      try {
        const found = deps.module.findActiveMatchOf(profileId)
        if (found.status !== 'ok') missing.push('match')
        else if (found.matchId !== null) {
          let botControlled = false
          let phase = 'recovering'
          let served = false
          try {
            const delivery = deps.module.getDelivery(found.matchId, profileId)
            if (delivery !== null) { served = true; botControlled = botControlledOf(delivery.view, profileId); phase = delivery.view.phase }
          } catch (cause) { report(cause) }
          if (servedOnly && !served) missing.push('match')
          else {
            hasMatch = true
            counters.announced += 1
            send(connectionId, { type: 'domino_active_match', matchId: found.matchId, botControlled, phase })
          }
        }
      } catch (cause) {
        report(cause)
        missing.push('match')
      }
    }
    if (parts.includes('results')) {
      try {
        const results = unseenResults(profileId)
        if (results === null) missing.push('results')
        else if (results.length > 0) send(connectionId, { type: 'domino_results', results })
      } catch (cause) {
        report(cause)
        missing.push('results')
      }
    }
    if (parts.includes('cancellations')) {
      try {
        const cancellations = unseenCancellations(profileId)
        if (cancellations === null) missing.push('cancellations')
        else if (cancellations.length > 0) send(connectionId, { type: 'domino_cancellations', cancellations })
      } catch (cause) {
        report(cause)
        missing.push('cancellations')
      }
    }
    return { hasMatch, missing }
  }

  /** Ограничена верига от повторни опити за недостъпните части: една на връзка (новите липсващи части се добавят към нея), най-много `DOMINO_ANNOUNCE_RETRY_DELAYS_MS.length` опита. */
  function scheduleAnnounceRetry(connectionId: string, profileId: string, parts: readonly AnnouncePart[], servedOnly: boolean): void {
    const existing = announceRetries.get(connectionId)
    if (existing !== undefined) {
      for (const part of parts) existing.parts.add(part)
      existing.servedOnly = existing.servedOnly && servedOnly
      return
    }
    armAnnounceRetry(connectionId, profileId, new Set(parts), 0, servedOnly)
  }

  function armAnnounceRetry(connectionId: string, profileId: string, parts: Set<AnnouncePart>, attempt: number, servedOnly: boolean): void {
    const delayMs = DOMINO_ANNOUNCE_RETRY_DELAYS_MS[attempt]
    if (delayMs === undefined) { announceRetries.delete(connectionId); counters.announceRetriesExhausted += 1; return }
    const entry = { cancel: (): void => undefined, profileId, parts, attempt, servedOnly }
    announceRetries.set(connectionId, entry)
    try { entry.cancel = schedule(() => runAnnounceRetry(connectionId), delayMs) } catch (cause) { announceRetries.delete(connectionId); report(cause) }
  }

  function runAnnounceRetry(connectionId: string): void {
    const entry = announceRetries.get(connectionId)
    if (entry === undefined) return
    announceRetries.delete(connectionId)
    try {
      if (stopped) return
      // Връзката още е жива и е на СЪЩИЯ профил (профил, сменен на връзката, никога не получава чужд мач): иначе веригата тихо отпада.
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected' || connection.profileId !== entry.profileId) return
      const access = accessOf(connectionId)
      if (!access.allowed || access.profileId !== entry.profileId) return
      counters.announceRetries += 1
      const outcome = announceParts(connectionId, entry.profileId, [...entry.parts], entry.servedOnly)
      if (outcome.hasMatch) liveByProfile.set(entry.profileId, connectionId)
      if (outcome.missing.length > 0) armAnnounceRetry(connectionId, entry.profileId, new Set(outcome.missing), entry.attempt + 1, entry.servedOnly)
    } catch (cause) {
      report(cause)
    }
  }

  /**
   * Повторно известие за активен мач (отваряне на лобито): само `domino_active_match`, по профил от хранилището, с ограничена честота (`DOMINO_REANNOUNCE_MIN_INTERVAL_MS` на връзка). Клиентът вече пази
   * известие с един и същ `matchId` идемпотентно (един прозорец); без мач — нищо (никога „няма мач“ от недостъпност); временна недостъпност → ограничена верига от повторни опити.
   */
  function reannounce(connectionId: string, shuttingDown = false): void {
    try {
      if (stopped || shuttingDown) return
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected') return
      const access = accessOf(connectionId)
      if (!access.allowed) return
      const now = deps.nowMs()
      const last = lastReannounceAt.get(connectionId)
      if (last !== undefined && now - last < DOMINO_REANNOUNCE_MIN_INTERVAL_MS) { counters.reannounceThrottled += 1; return }
      lastReannounceAt.set(connectionId, now)
      counters.reannounced += 1
      const outcome = announceParts(connectionId, access.profileId, ['match'], true)
      if (outcome.hasMatch) liveByProfile.set(access.profileId, connectionId)
      if (outcome.missing.length > 0) scheduleAnnounceRetry(connectionId, access.profileId, outcome.missing, true)
    } catch (cause) {
      report(cause)
    }
  }

  /** Етап 9А: непотвърдените известия за анулиран мач (null — хранилището е недостъпно; празният списък е „няма“). Сумите са от леджъра на финансите. */
  function unseenCancellations(profileId: string): DominoWireCancellation[] | null {
    const unseen = deps.module.findUnseenCancellations(profileId)
    if (unseen.status !== 'ok') return null
    return unseen.value.map((item) => ({ matchId: item.matchId, cancelledAt: item.cancelledAt, refunded: item.refunded, amount: item.amount }))
  }

  function unseenResults(profileId: string): DominoWireResult[] | null {
    const unseen = deps.module.findUnseenResults(profileId)
    if (unseen.status !== 'ok') return null
    return unseen.value.map((item) => ({
      matchId: item.matchId,
      winnerProfileId: item.result.winnerProfileId,
      reason: item.result.reason,
      winnerControlledByBot: item.result.winnerControlledByBot,
      finishedAt: item.result.finishedAt,
      finalScore: item.participant.finalScore,
      resultDue: item.participant.resultDue,
      prizeAmount: item.prizeAmount !== null && item.prizeAmount !== undefined && Number.isSafeInteger(item.prizeAmount) && item.prizeAmount > 0 ? item.prizeAmount : null,
    }))
  }

  // ── Команди на клиента ──
  function submit(connectionId: string, profileId: string, message: Extract<DominoMatchClientMessage, { type: 'submit_domino_command' }>): void {
    counters.commands += 1
    // Идентичността е от сесията: липсващ `playerId` се попълва; подаден различен се отказва от двигателя (`actor-mismatch`).
    const command: DominoWireCommand & { matchId: string } = { ...message.command, matchId: message.matchId, playerId: message.command.playerId ?? profileId }
    const result = deps.module.submitCommand(message.matchId, profileId, command)
    if (result.status === 'accepted') {
      counters.accepted += 1
      send(connectionId, { type: 'domino_command_result', matchId: message.matchId, ...withRequest(message.requestId), status: 'accepted', revision: result.revision })
      return
    }
    if (result.status === 'pending') {
      counters.pending += 1
      pending.set(`${message.matchId}\u0000${profileId}`, { connectionId, requestId: message.requestId })
      send(connectionId, { type: 'domino_command_result', matchId: message.matchId, ...withRequest(message.requestId), status: 'pending' })
      return
    }
    counters.rejected += 1
    // Отказът (вкл. `module-not-ready`/`server-unavailable`/`overloaded`) се връща като е; клиентът решава изрично дали да опита пак — сървърът никога не повтаря команда.
    send(connectionId, { type: 'domino_command_result', matchId: message.matchId, ...withRequest(message.requestId), status: 'rejected', reason: result.reason })
  }

  function requestState(connectionId: string, profileId: string, message: Extract<DominoMatchClientMessage, { type: 'request_domino_match_state' }>): void {
    counters.stateRequests += 1
    let matchId = message.matchId
    if (matchId === undefined) {
      const found = deps.module.findActiveMatchOf(profileId)
      if (found.status !== 'ok') { sendError(connectionId, 'server_unavailable', withRequest(message.requestId)); return }
      if (found.matchId === null) { send(connectionId, { type: 'domino_match_none', ...withRequest(message.requestId) }); return }
      matchId = found.matchId
    }
    const delivery = deps.module.getDelivery(matchId, profileId)
    if (delivery === null) {
      // Мачът не е в runtime: още не е възстановен (повтори по-късно) или не съществува.
      const found = deps.module.findActiveMatchOf(profileId)
      const known = found.status === 'ok' && found.matchId === matchId
      sendError(connectionId, known || found.status !== 'ok' ? 'server_unavailable' : 'match_not_found', { ...withRequest(message.requestId), matchId })
      return
    }
    if (delivery.audience !== 'participant') { sendError(connectionId, 'not_a_participant', { ...withRequest(message.requestId), matchId }); return }
    liveByProfile.set(profileId, connectionId)
    matchOfProfile.set(profileId, matchId)
    send(connectionId, stateMessage(delivery, 'request', message.requestId, true, profileId))
    // Участникът, който се връща/презарежда, вижда веднага и кой гледа мача.
    const viewers = deps.spectators?.viewersMessage(matchId) ?? null
    if (viewers !== null) send(connectionId, viewers)
    // … и активните подаръци върху аватарите (без нов полет).
    deliverActiveGiftsTo(connectionId, matchId)
  }

  // ── Социално общуване в мача (Етап 7В) ──
  /**
   * Емотикон към масата: мимолетно събитие, което НЕ минава през двигателя (нищо не се записва и не се променя). Подателят е от сесията; само активен участник на неприключил мач; получатели —
   * живите връзки на активните участници (вкл. подателя). Излишното (по-често от `DOMINO_EMOJI_MIN_INTERVAL_MS`) и всичко недопустимо се отпада тихо — без отговор.
   */
  function emoji(profileId: string, message: Extract<DominoMatchClientMessage, { type: 'send_domino_emoji_reaction' }>): void {
    const now = deps.nowMs()
    const last = lastEmojiAt.get(profileId)
    if (last !== undefined && now - last < DOMINO_EMOJI_MIN_INTERVAL_MS) { counters.emojisDropped += 1; return }
    const delivery = deps.module.getDelivery(message.matchId, profileId)
    if (delivery === null || delivery.audience !== 'participant') { counters.emojisDropped += 1; return }
    const view = delivery.view
    if (view.phase === 'finished' || view.players.find((player) => player.playerId === profileId)?.status !== 'active') { counters.emojisDropped += 1; return }
    lastEmojiAt.set(profileId, now)
    counters.emojis += 1
    for (const player of view.players) {
      if (player.status !== 'active') continue
      send(liveConnectionOf(player.playerId), { type: 'domino_emoji_reaction', matchId: message.matchId, playerId: profileId, emojiId: message.emojiId })
    }
  }

  // ── Подаръци в играта ──
  /** Изображението на подаръка вече не е активна справка (изтичане/замяна/край на мача) — за финализирането на изтрит подарък в общата услуга. */
  function releaseGiftImage(imageUrl: string): void {
    if (!imageUrl) return
    try { deps.gifts?.onImageReleased?.(imageUrl) } catch (cause) { report(cause) }
  }
  function currentGifts(matchId: string): DominoActiveGift[] {
    const now = deps.nowMs()
    return [...activeGifts.get(matchId)?.values() ?? []].map((entry) => entry.gift).filter((gift) => Date.parse(gift.expiresAt) > now)
  }
  function rememberGift(matchId: string, gift: DominoActiveGift): void {
    const byRecipient = activeGifts.get(matchId) ?? new Map<string, { gift: DominoActiveGift; cancel: () => void }>()
    const previous = byRecipient.get(gift.recipientProfileId)
    previous?.cancel()
    const cancel = schedule(() => {
      const entries = activeGifts.get(matchId)
      if (entries?.get(gift.recipientProfileId)?.gift.transactionId !== gift.transactionId) return
      entries.delete(gift.recipientProfileId)
      if (entries.size === 0) activeGifts.delete(matchId)
      releaseGiftImage(gift.imageUrl)
    }, Math.max(0, Date.parse(gift.expiresAt) - deps.nowMs()))
    byRecipient.set(gift.recipientProfileId, { gift, cancel })
    activeGifts.set(matchId, byRecipient)
    // Замененият подарък вече не е активна справка към своето изображение.
    if (previous !== undefined && previous.gift.imageUrl !== gift.imageUrl) releaseGiftImage(previous.gift.imageUrl)
  }
  function clearMatchGifts(matchId: string): void {
    const entries = activeGifts.get(matchId)
    if (entries === undefined) return
    activeGifts.delete(matchId)
    for (const { gift, cancel } of entries.values()) { cancel(); releaseGiftImage(gift.imageUrl) }
  }
  /** Пресен изглед (reconnect, заявка за състояние, начало на наблюдение): активните подаръци към ЕДНА връзка, без полет. Празно → нищо. */
  function deliverActiveGiftsTo(connectionId: string, matchId: string): void {
    try {
      if (stopped) return
      const gifts = currentGifts(matchId)
      if (gifts.length > 0) send(connectionId, { type: 'domino_active_gifts', matchId, gifts })
    } catch (cause) {
      report(cause)
    }
  }
  /** Нов подарък към живите връзки на активните участници (вкл. подателя — полетът му е по ехото на сървъра) и към зрителите. */
  function publishGift(matchId: string, view: DominoMatchView, message: DominoGiftServerMessage, senderConnectionId: string): void {
    const sent = new Set<string>()
    const deliverOnce = (connectionId: string | undefined): void => {
      if (connectionId === undefined || sent.has(connectionId)) return
      sent.add(connectionId)
      send(connectionId, message)
    }
    deliverOnce(senderConnectionId)
    for (const player of view.players) if (player.status === 'active') deliverOnce(liveConnectionOf(player.playerId))
    try { deps.spectators?.sendToWatchers?.(matchId, message) } catch (cause) { report(cause) }
  }

  /**
   * Подарък към друг играч на масата: само активен участник на неприключил мач към друг активен участник; зрителят — никога. Всеки отказ отговаря с `domino_gift_send_result` със СЪЩИЯ requestId (за да се
   * освободи прозорецът за избор), БЕЗ да стигне до общата услуга (нищо не се таксува). Плащането, балансът, блокирането и идемпотентността са само в общата услуга; повторен requestId е успех без втори полет/запис.
   */
  function gift(connectionId: string, profileId: string, message: Extract<DominoMatchClientMessage, { type: 'send_domino_gift' }>, entitled: boolean): void {
    const refuse = (text: string, code?: string): void => {
      counters.giftsRefused += 1
      send(connectionId, { type: 'domino_gift_send_result', matchId: message.matchId, requestId: message.requestId, ok: false, message: text, ...(code === undefined ? {} : { code }) })
    }
    if (deps.gifts === undefined) { refuse('Подаряването временно не е налично.'); return }
    // Зрителят не влияе на мача и не участва във финансови операции.
    if (deps.spectators?.isWatching(connectionId, message.matchId) === true) { refuse('Не участваш в тази игра.'); return }
    // Като командите: профил без право на Домино ползва само собствения си активен мач.
    if (!entitled) {
      const own = ownMatchOf(profileId)
      if (!own.ok || own.matchId !== message.matchId) { refuse('Не участваш в тази игра.'); return }
    }
    const delivery = deps.module.getDelivery(message.matchId, profileId)
    if (delivery === null || delivery.audience !== 'participant') { refuse('Не участваш в тази игра.'); return }
    const view = delivery.view
    if (view.phase === 'finished') { refuse('Играта вече е приключила.'); return }
    if (view.players.find((player) => player.playerId === profileId)?.status !== 'active') { refuse('Не участваш в тази игра.'); return }
    if (message.recipientProfileId === profileId) { refuse('Не можеш да си изпратиш подарък сам на себе си.'); return }
    const recipient = view.players.find((player) => player.playerId === message.recipientProfileId)
    if (recipient === undefined || recipient.status !== 'active') { refuse('Играчът вече не е на масата.'); return }
    let outcome: DominoGiftSendOutcome
    try {
      outcome = deps.gifts.send({ senderProfileId: profileId, recipientProfileId: recipient.playerId, giftItemId: message.giftItemId, requestId: message.requestId, matchId: message.matchId })
    } catch (cause) {
      report(cause)
      refuse('Подаряването временно не е налично.')
      return
    }
    if (!outcome.ok) { refuse(outcome.message, outcome.code); return }
    // Идемпотентен повтор (същият requestId) — успех без втори полет/запис.
    if (outcome.isReplay) counters.giftReplays += 1
    else {
      counters.gifts += 1
      const now = deps.nowMs()
      let senderName: string | null = null
      try { senderName = deps.getDisplayName?.(profileId) ?? null } catch (cause) { report(cause) }
      const activeGift: DominoActiveGift = {
        transactionId: outcome.transactionId,
        giftItemId: outcome.giftItemId,
        giftName: outcome.giftName,
        imageUrl: outcome.imageUrl,
        senderProfileId: profileId,
        senderDisplayName: senderName ?? 'Играч',
        recipientProfileId: recipient.playerId,
        sentAt: new Date(now).toISOString(),
        expiresAt: new Date(now + DOMINO_GIFT_OVERLAY_DURATION_MS).toISOString(),
      }
      rememberGift(message.matchId, activeGift)
      publishGift(message.matchId, view, { type: 'domino_gift_sent', matchId: message.matchId, ...activeGift }, connectionId)
    }
    send(connectionId, {
      type: 'domino_gift_send_result',
      matchId: message.matchId,
      requestId: message.requestId,
      ok: true,
      transactionId: outcome.transactionId,
      chargedPrice: outcome.chargedPrice,
      isReplay: outcome.isReplay,
      ...(outcome.senderBalanceAfter !== null ? { senderBalanceAfter: outcome.senderBalanceAfter } : {}),
    })
  }

  /**
   * Членство в текстовия чат на мача (адаптерът на общия регистър на масите; `tableId` = `matchId`). Само активен участник на неприключил мач през ЖИВАТА си връзка с валидна сесия; получатели —
   * живите връзки на активните участници. Мютът, лимитът за честота и валидирането на текста са в общата услуга на чата (не се дублират тук). Всичко друго → null (отказ `not_member`).
   */
  function findChatMembership(connectionId: string): DominoMatchChatMembership | null {
    try {
      if (stopped || deps.getDisplayName === undefined) return null
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected') return null
      const access = accessOf(connectionId)
      if (!access.allowed) return null
      const profileId = access.profileId
      if (liveConnectionOf(profileId) !== connectionId) return null
      const matchId = matchOfProfile.get(profileId)
      if (matchId === undefined) return null
      const delivery = deps.module.getDelivery(matchId, profileId)
      if (delivery === null || delivery.audience !== 'participant' || delivery.view.phase === 'finished') return null
      if (delivery.view.players.find((player) => player.playerId === profileId)?.status !== 'active') return null
      const displayName = deps.getDisplayName(profileId)
      if (displayName === null) return null
      const recipientConnectionIds: string[] = []
      for (const player of delivery.view.players) {
        if (player.status !== 'active') continue
        const live = liveConnectionOf(player.playerId)
        if (live !== undefined) recipientConnectionIds.push(live)
      }
      return { tableId: matchId, member: { profileId, displayName }, recipientConnectionIds }
    } catch (cause) {
      report(cause)
      return null
    }
  }

  /**
   * Входът на съобщенията на мача. Никога не хвърля. Изместена/остаряла връзка — без отговор; без достъп — типизиран отказ; докато сървърът се спира — `server_unavailable`.
   */
  function handle(connectionId: string, message: DominoMatchClientMessage, shuttingDown = false): void {
    try {
      const connection = deps.getConnection(connectionId)
      if (connection === null) return
      if (connection.status !== 'connected') { counters.ignoredDisplaced += 1; return } // W2
      const requestId = 'requestId' in message ? message.requestId : undefined
      const access = accessOf(connectionId)
      if (!access.allowed) { sendError(connectionId, access.code, withRequest(requestId)); return }
      if (shuttingDown || stopped) { sendError(connectionId, 'server_unavailable', withRequest(requestId)); return }
      const profileId = access.profileId
      switch (message.type) {
        case 'submit_domino_command': {
          // Зрителят не влияе на мача: команда към мача, който гледа връзката, се отказва без да стига до runtime.
          if (deps.spectators?.isWatching(connectionId, message.matchId) === true) { sendError(connectionId, 'not_a_participant', { ...withRequest(requestId), matchId: message.matchId }); return }
          if (!access.entitled) {
            const own = ownMatchOf(profileId)
            if (!own.ok) { sendError(connectionId, own.code, { ...withRequest(requestId), matchId: message.matchId }); return }
            if (own.matchId !== message.matchId) { sendError(connectionId, 'domino_not_available', { ...withRequest(requestId), matchId: message.matchId }); return }
          }
          submit(connectionId, profileId, message)
          return
        }
        case 'request_domino_match_state': {
          let asked = message
          if (!access.entitled) {
            const own = ownMatchOf(profileId)
            if (!own.ok) { sendError(connectionId, own.code, withRequest(requestId)); return }
            if (message.matchId !== undefined && message.matchId !== own.matchId) { sendError(connectionId, 'domino_not_available', { ...withRequest(requestId), matchId: message.matchId }); return }
            asked = { ...message, matchId: own.matchId }
          }
          requestState(connectionId, profileId, asked)
          return
        }
        case 'request_domino_results': {
          const results = unseenResults(profileId)
          if (results === null) { sendError(connectionId, 'server_unavailable', withRequest(requestId)); return }
          send(connectionId, { type: 'domino_results', ...withRequest(requestId), results })
          return
        }
        case 'request_domino_cancellations': {
          const cancellations = unseenCancellations(profileId)
          if (cancellations === null) { sendError(connectionId, 'server_unavailable', withRequest(requestId)); return }
          send(connectionId, { type: 'domino_cancellations', ...withRequest(requestId), cancellations })
          return
        }
        case 'acknowledge_domino_cancellation': {
          const marked = deps.module.markCancellationSeen(message.matchId, profileId, deps.nowMs())
          if (marked.status !== 'done') { sendError(connectionId, 'server_unavailable', { ...withRequest(requestId), matchId: message.matchId }); return }
          send(connectionId, { type: 'domino_cancellation_acknowledged', ...withRequest(requestId), matchId: message.matchId, status: marked.value })
          return
        }
        case 'send_domino_emoji_reaction': {
          // Като командите: профил без право на Домино ползва само собствения си активен мач; всичко недопустимо се отпада тихо (мимолетно събитие).
          if (!access.entitled) {
            const own = ownMatchOf(profileId)
            if (!own.ok || own.matchId !== message.matchId) return
          }
          emoji(profileId, message)
          return
        }
        case 'send_domino_gift':
          gift(connectionId, profileId, message, access.entitled)
          return
        case 'acknowledge_domino_result': {
          const marked = deps.module.markResultSeen(message.matchId, profileId, deps.nowMs())
          if (marked.status !== 'done') { sendError(connectionId, 'server_unavailable', { ...withRequest(requestId), matchId: message.matchId }); return }
          send(connectionId, { type: 'domino_result_acknowledged', ...withRequest(requestId), matchId: message.matchId, status: marked.value })
          return
        }
      }
    } catch (cause) {
      report(cause)
    }
  }

  /** Познат тип на мача със грешна форма: типизиран отказ (след проверка на достъпа и връзката), без промяна. */
  function rejectInvalid(connectionId: string, raw: unknown): void {
    try {
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected') return
      const requestId = readDominoMatchRequestId(raw)
      const access = accessOf(connectionId)
      sendError(connectionId, access.allowed ? 'invalid_input' : access.code, withRequest(requestId))
    } catch (cause) {
      report(cause)
    }
  }

  /** Удостоверена връзка (нова или възстановена): тя е живата връзка на профила; ако профилът има активен мач/резултати — известие. Без достъп — нищо. */
  function onConnectionOpened(connectionId: string): void {
    try {
      const connection = deps.getConnection(connectionId)
      if (connection === null || connection.status !== 'connected') return
      const access = accessOf(connectionId)
      if (!access.allowed) return
      if (access.entitled) liveByProfile.set(access.profileId, connectionId)
      // Профил без право на Домино се регистрира като жива връзка само ако има собствен активен мач (иначе каналът не пази нищо за него).
      // Недостъпно хранилище не е „няма мач“: липсващите части се опитват наново (ограничена верига), а не се губят.
      const outcome = announceParts(connectionId, access.profileId, ALL_ANNOUNCE_PARTS, false)
      if (!access.entitled && outcome.hasMatch) liveByProfile.set(access.profileId, connectionId)
      if (outcome.missing.length > 0) scheduleAnnounceRetry(connectionId, access.profileId, outcome.missing, false)
    } catch (cause) {
      report(cause)
    }
  }

  /**
   * Старт на мач: връзките, които лобито вече ползва за членовете на масата (същите, към които отива `domino_room_left`), стават живи връзки за състоянието на мача. Без това участник, чиято връзка е била
   * отворена ПРЕДИ профилът му да получи право на Домино (режимът „Достъпно за всички“ и ролите се сменят в движение, а `onConnectionOpened` оценява правото само при свързването), сяда на масата, но първото
   * състояние на мача никога не му се праща. Нищо не се заобикаля: връзката трябва да е жива (`connected`), на СЪЩИЯ профил и със валидна сесия (`accessOf`); профил без право на Домино се приема само със
   * собствения си активен мач (като при `onConnectionOpened`); друга жива връзка на профила не се измества. Вика се от затварянето на масата с причина „started“ — след доказания запис и ПРЕДИ първото състояние.
   */
  function registerMatchConnections(matchId: string, members: ReadonlyArray<{ profileId: string; connectionId: string | null }>): void {
    try {
      if (stopped) return
      for (const member of members) {
        if (member.connectionId === null) continue
        const connection = deps.getConnection(member.connectionId)
        if (connection === null || connection.status !== 'connected' || connection.profileId !== member.profileId) continue
        const access = accessOf(member.connectionId)
        if (!access.allowed || access.profileId !== member.profileId) continue
        const existing = liveConnectionOf(member.profileId)
        if (existing !== undefined && existing !== member.connectionId) continue
        if (!access.entitled) {
          const own = deps.module.findActiveMatchOf(member.profileId)
          if (own.status !== 'ok' || own.matchId !== matchId) continue
        }
        if (existing === undefined) counters.startRegistered += 1
        liveByProfile.set(member.profileId, member.connectionId)
      }
    } catch (cause) {
      report(cause)
    }
  }

  /** Затворена връзка: не е напускане на мача. Освобождава само разпращането към нея; висящите изходи на команди не се повтарят. */
  function onConnectionClosed(connectionId: string): void {
    try { deps.spectators?.onConnectionClosed(connectionId) } catch (cause) { report(cause) }
    for (const [profileId, live] of liveByProfile) if (live === connectionId) { liveByProfile.delete(profileId); lastEmojiAt.delete(profileId) }
    for (const [key, entry] of pending) if (entry.connectionId === connectionId) pending.delete(key)
    // Повторното известие е на тази връзка: затварянето прекратява веригата и честотата ѝ (нищо не остава за профила).
    const retry = announceRetries.get(connectionId)
    if (retry !== undefined) { announceRetries.delete(connectionId); try { retry.cancel() } catch (cause) { report(cause) } }
    lastReannounceAt.delete(connectionId)
  }

  /** Известията на runtime (през модула): състоянието към участниците; окончателният изход на команда с неясен запис. */
  function onNotification(note: DominoRuntimeNotification): void {
    // Зрителите (ако има наблюдение) са отделен получател: тяхна грешка не пречи на участниците и обратно.
    try { deps.spectators?.onNotification(note) } catch (cause) { report(cause) }
    try {
      switch (note.kind) {
        case 'match-updated':
          deliverToParticipants(note.matchId, 'update')
          return
        case 'match-recovered':
          players.delete(note.matchId)
          deliverToParticipants(note.matchId, 'recovered')
          return
        case 'match-finished': {
          const participants = players.get(note.matchId) ?? deps.module.getMatchPlayers(note.matchId) ?? []
          for (const profileId of participants) {
            if (matchOfProfile.get(profileId) === note.matchId) matchOfProfile.delete(profileId)
            lastEmojiAt.delete(profileId)
          }
          players.delete(note.matchId)
          clearMatchGifts(note.matchId)
          try { deps.onMatchEnded?.(note.matchId) } catch (cause) { report(cause) }
          return
        }
        case 'command-resolved': {
          const key = `${note.matchId}\u0000${note.actorId}`
          const entry = pending.get(key)
          if (entry === undefined) return
          pending.delete(key)
          send(entry.connectionId, {
            type: 'domino_command_result',
            matchId: note.matchId,
            ...withRequest(entry.requestId),
            status: note.outcome,
            resolved: true,
            revision: note.revision,
            ...(note.outcome === 'rejected' ? { reason: note.reason } : {}),
          })
          return
        }
        default:
          return
      }
    } catch (cause) {
      report(cause)
    }
  }

  /** Мачът току-що е започнал (след доказан запис): първото състояние към участниците (клиентът го получава и без заявка). */
  function onMatchStarted(matchId: string): void {
    try {
      players.delete(matchId)
      deliverToParticipants(matchId, 'update')
      // Участниците на новия мач вече не са зрители (един профил — един активен мач; наблюдението на друг мач приключва).
      const participants = playersOf(matchId)
      if (participants !== null) deps.spectators?.endForProfiles(participants)
    } catch (cause) {
      report(cause)
    }
  }

  /** Към живите връзки на участниците на мача: служебно известие (индикаторът „Гледат“ от наблюдението). Никога не хвърля. */
  function sendToParticipants(matchId: string, message: DominoSpectatorServerMessage): void {
    try {
      if (stopped) return
      const participants = playersOf(matchId)
      if (participants === null) return
      for (const profileId of participants) send(liveConnectionOf(profileId), message)
    } catch (cause) {
      report(cause)
    }
  }

  /**
   * Етап 9А: мачът е доказано анулиран в работещия процес (събитието `match-cancelled` от outbox): непотвърденото известие отива на живо към връзките на участниците. Хранилището е истината — никога от
   * паметта; профил без жива връзка го получава при удостоверяване. Никога не хвърля; безсилно повторение (повторен опит на outbox) е безвредно — клиентът пази известието по `matchId`.
   */
  function onMatchCancelled(participantProfileIds: readonly string[], matchId: string): void {
    try {
      if (stopped) return
      for (const profileId of participantProfileIds) {
        const connectionId = liveConnectionOf(profileId)
        if (connectionId === undefined) continue
        const connection = deps.getConnection(connectionId)
        if (connection === null || connection.status !== 'connected' || connection.profileId !== profileId) continue
        const cancellations = unseenCancellations(profileId)?.filter((item) => item.matchId === matchId)
        if (cancellations === undefined || cancellations.length === 0) continue
        matchOfProfile.delete(profileId)
        send(connectionId, { type: 'domino_cancellations', cancellations })
      }
    } catch (cause) {
      report(cause)
    }
  }

  function shutdown(): void {
    stopped = true
    try { deps.spectators?.shutdown() } catch (cause) { report(cause) }
    liveByProfile.clear()
    pending.clear()
    players.clear()
    matchOfProfile.clear()
    lastEmojiAt.clear()
    for (const entries of activeGifts.values()) for (const { cancel } of entries.values()) cancel()
    activeGifts.clear()
    for (const retry of announceRetries.values()) { try { retry.cancel() } catch (cause) { report(cause) } }
    announceRetries.clear()
    lastReannounceAt.clear()
  }

  return {
    handle,
    rejectInvalid,
    onConnectionOpened,
    /** Етап 1 (връщане като в Белот): повторно известие за активен мач при отваряне на лобито (само `domino_active_match`; ограничена честота; без мач — нищо). */
    reannounce,
    /** Старт на мач: връзките на членовете на масата стават живи връзки за състоянието на мача (през проверките за достъп и сесия). */
    registerMatchConnections,
    onConnectionClosed,
    onNotification,
    onMatchStarted,
    onMatchCancelled,
    sendToParticipants,
    findChatMembership,
    /** Активните подаръци към зрител, който току-що започна да гледа (без полет). */
    deliverActiveGiftsTo,
    /** Активен ли е подарък в Домино с това изображение (за финализирането на изтрит подарък в index.ts — като активните подаръци в Белот, „Свара“ и „Човече“). */
    isGiftImageActive(imageUrl: string): boolean {
      const now = deps.nowMs()
      for (const entries of activeGifts.values()) {
        for (const { gift: active } of entries.values()) if (active.imageUrl === imageUrl && Date.parse(active.expiresAt) > now) return true
      }
      return false
    },
    shutdown,
    stats: () => ({ ...counters, live: liveByProfile.size, pending: pending.size, cachedMatches: players.size, chatProfiles: matchOfProfile.size, retrying: announceRetries.size }),
  }
}

export type DominoMatchChannel = ReturnType<typeof createDominoMatchChannel>

/**
 * Етап 9А: обработчикът на outbox „опит за доставка на живо“ на известието за анулиран мач. Истината е в хранилището (известието е трайно и се праща и при удостоверяване), затова обработчикът е САМО опит към
 * свързаните участници: винаги връща `done` (никога не блокира финансовото потвърждение на събитието) и никога не хвърля. Събитие, което не е `match-cancelled`, се пропуска.
 */
export function createDominoCancelNoticeLiveHandler(channel: Pick<DominoMatchChannel, 'onMatchCancelled'>, onError: (cause: unknown) => void): DominoOutboxHandler {
  return {
    name: 'cancel-notice-live',
    handle: (event) => {
      if (event.eventType !== 'match-cancelled') return 'done'
      try {
        const payload = event.payload as { participants?: Array<{ profileId?: unknown }> } | null
        const ids = (payload?.participants ?? []).map((item) => item.profileId).filter((id): id is string => typeof id === 'string')
        channel.onMatchCancelled(ids, event.matchId)
      } catch (cause) {
        try { onError(cause) } catch { /* грешката на самия отчет не се разпространява */ }
      }
      return 'done'
    },
  }
}

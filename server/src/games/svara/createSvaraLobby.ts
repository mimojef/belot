// Single-owner adapter: checks + synchronous runtime mutations never yield to another request.
// Deploy on one process; multi-process hosting requires affinity/shared coordination first.
import { randomUUID } from 'node:crypto'
import { evaluateSvaraAccess, isSvaraAllowedRole, type SvaraAccessSession } from './svaraAccess.js'
import { SvaraMatchError, type SvaraBotStrategy } from './engine/svaraMatch.js'
import { createSvaraMatchRuntime, SvaraRuntimeError, type SvaraMatchRuntime } from './runtime/svaraMatchRuntime.js'
import { createSvaraCommandExecutor } from './runtime/createSvaraCommandExecutor.js'
import { createSvaraRejectedCommandLog } from './svaraRejectedCommandLog.js'
import { createSvaraLifecycle, createSvaraRealClock, svaraSystemRetryDelayMs, type SvaraClock } from './runtime/createSvaraLifecycle.js'
import type { SvaraTestBotsFactory } from './testBots/createSvaraTestBots.js' // ВРЕМЕННО — тестови ботове
import { exitAndAbortTestBotMatch, isLastHumanLeavingTestBotMatch } from './testBots/abortSvaraTestBotMatch.js' // ВРЕМЕННО — тестови ботове
import { isSvaraTestBotId } from './testBots/svaraTestBotIdentity.js' // ВРЕМЕННО — тестови ботове
import { SvaraPersistenceError, type SvaraMatchPersistence } from './runtime/svaraPersistence.js'
import { isSvaraTestFeatureEnabled } from './svaraFeatureFlag.js'
import { parseSvaraLobbyMessage, type SvaraActiveGift, type SvaraFinishedMatch, type SvaraLobbyClientMessage, type SvaraLobbyErrorCode, type SvaraLobbyServerMessage } from './protocol/svaraLobbyProtocol.js'
import { serializeSvaraSnapshotForClient, serializeSvaraSpectatorSnapshotForClient, type SvaraPublicTable } from './protocol/svaraSnapshotProtocol.js'
import { participantsIfCommandStartsMatch, reconcileSvaraPaidMatches, type SvaraPaidEconomy } from './svaraPaidEconomy.js'
import { getSvaraProgressionParticipants, type SvaraProgression } from './svaraProgression.js'
import { formatSvaraBotSummaryLine, formatSvaraExitLine, newSvaraDepartures, type SvaraStuckAdminView } from './svaraTakeoverDiagnostics.js'
import type { SvaraStuckEvent, SvaraStuckInfo } from './runtime/createSvaraLifecycle.js'
import { activeEntryFees, pinGameMatchFinancialTerms, SVARA_DEFAULT_FINANCIAL_CONFIG, type GameFinancialConfig } from '../../economy/gameFinancialConfig.js'
import { tableWaitMs } from '../../tables/tableWaitTimeout.js'

type Transport = {
  /** Handshake identity used only to skip unrelated connections during broadcast. */
  profileId: string | null
  /** Live, validated WS session; re-evaluated before every request and delivery. */
  getSession: () => SvaraAccessSession
  send: (message: SvaraLobbyServerMessage | string) => void
}
export type SvaraRecoveryState = 'initialization' | 'ready' | 'failed' | 'disabled'

/**
 * Етап 6: VIP гласов чат на „Свара“ — тънка обвивка на ОБЩИЯ voiceChatService
 * (index.ts: reserveVoiceTable/attachWaitingTable/onMemberSeated/...). Lobby-то
 * само съобщава авторитетните промени на масата; правата, лимитът и LiveKit са
 * изцяло в общата услуга. Всяко извикване е защитено — грешка в гласа никога
 * не спира играта, уреждането или изплащането.
 */
export type SvaraVoiceHooks = {
  reserve: (profileId: string) => { ok: true; voiceTableId: string } | { ok: false; message: string }
  abortReservation: (voiceTableId: string) => void
  attachWaitingTable: (voiceTableId: string, matchId: string, creatorProfileId: string) => void
  memberSeated: (voiceTableId: string, profileId: string) => void
  memberRemoved: (voiceTableId: string, profileId: string, reason: 'left_waiting_room' | 'permanently_left') => void
  waitingEnded: (voiceTableId: string, reason: 'waiting_room_closed' | 'waiting_room_expired') => void
  matchStarted: (voiceTableId: string, matchId: string) => void
  matchRemoved: (voiceTableId: string) => void
  /** Само четене: решението за говорене преди включване (за svara_table_updated към самия участник). */
  describeSpeak?: (voiceTableId: string, profileId: string) => { canSpeak: boolean; blockedReason: 'vip_required' | 'muted' | null; mutedUntil: string | null } | null
}

/**
 * Подаръци в играта (като „Не се сърди човече“): плащането, идемпотентността
 * по requestId, проверките за баланс и блокиране са в ОБЩАТА услуга
 * (index.ts → giftItemStore.sendGiftItem, context 'svara', roomId = matchId).
 * Lobby-то решава само КОЙ на КОГО може да подари в мача и разпраща
 * презентацията. Липсва → подаряването в Свара е недостъпно.
 */
export type SvaraGiftSendOutcome =
  | { ok: true; isReplay: boolean; transactionId: string; giftItemId: string; giftName: string; imageUrl: string; chargedPrice: number; senderBalanceAfter: number | null }
  | { ok: false; message: string; code?: string }
export type SvaraGiftHooks = {
  send: (input: { senderProfileId: string; recipientProfileId: string; giftItemId: string; requestId: string; matchId: string }) => SvaraGiftSendOutcome
  /** Изображението вече не е активен подарък в Свара (изтичане/замяна/край на мача) — за финализиране на изтрит подарък. */
  onImageReleased?: (imageUrl: string) => void
}
/** Колко време подаръкът стои върху аватара на получателя (като Белот и „Човече“). */
export const SVARA_GIFT_OVERLAY_DURATION_MS = 60_000

/** Етап 6: мястото на профила спрямо гласовата маса (форма на VoiceSeatLookup от voiceChatService). */
export type SvaraVoiceSeat =
  | { relation: 'player'; permanentlyLeft: boolean; seatConnectionId: string | null }
  | { relation: 'none' }
/** Най-дълго време за преглед на резултата на приключил мач в RAM (после само SQLite историята). */
export const SVARA_FINISHED_REVIEW_RETENTION_MS = 10 * 60_000

/** Като „Не се сърди човече“ (PRIVATE_ROOM_FINISHED_VISIBILITY_HOURS): приключилите се виждат 2 часа. */
export const SVARA_FINISHED_VISIBILITY_HOURS = 2

/** Повторен опит за записа на прогреса (ниво/ранг) след временна грешка в базата. */
export const SVARA_PROGRESSION_RETRY_MS = 60_000
/** При старт на сървъра: колко назад се търсят приключили мачове с недовършен запис на прогреса. */
export const SVARA_PROGRESSION_RECOVERY_HOURS = 24

/**
 * Диагностика на връзката на участник в мач (виж `[svara-link]` в index.ts). Само наблюдение: записът се прави СЛЕД вече
 * взетото решение и грешка в приемника никога не стига до мача. Без имена, e-mail, IP, карти и токени.
 *  - reconnect: нова връзка на профил със започнал/приключил мач — доставен ли е snapshot и, ако не, защо. Записва се само
 *    СЛЕД като мачът е определен по вече извършената проверка (без допълнително четене от базата и без обхождане на масите);
 *    връзки без мач и чакащи маси не дават редове.
 *  - disconnect: връзка с изглед на започнал/приключил мач е затворена (сама по себе си не е напускане — R4).
 */
export type SvaraLinkEvent = {
  evt: 'reconnect' | 'disconnect'
  connectionId: string
  profileId: string | null
  matchId: string | null
  result?: 'snapshot_sent' | 'not_delivered'
  reason?: 'no_match' | 'expired' | 'exited'
  phase?: string
  revision?: number
}

/** Резултат от напускане по профил (виж leaveForProfile). Без пари: само дали мястото е освободено. */
export type SvaraLeaveForProfileResult =
  | { status: 'left' }
  | { status: 'not_participating' }
  | { status: 'retry_later'; reason: string }
  | { status: 'refused'; reason: string }

export function createSvaraLobby(deps: {
  /** purpose 'recovery' — бариерата при рестарт (виж initializeRecovery). */
  hasOtherGameCommitment: (profileId: string, purpose?: 'admission' | 'recovery') => boolean
  getPublicProfile?: (profileId: string) => { displayName: string; avatarUrl: string | null; gender?: 'male' | 'female' | null } | null
  runtime?: SvaraMatchRuntime
  persistence?: SvaraMatchPersistence
  onError?: (error: unknown) => void
  /** Етап 9Д.6: мачът е продължил след серия неуспешни системни записи (един ред при възстановяване). */
  onSystemRetryRecovered?: (info: { matchId: string; failures: number; durationMs: number }) => void
  /** Етап 7Б: диагностика на траен технически отказ на системно действие/бот (ред `[svara-stuck]`; с ограничение на честотата). */
  onStuck?: (event: SvaraStuckEvent) => void
  /** Диагностика на връзката на участник (ред `[svara-link]`): само наблюдение — никога не влияе на мача. */
  onLink?: (event: SvaraLinkEvent) => void
  onAdmission?: (profileId: string) => void
  /**
   * Ролята на профил по profileId (без сесия) — при старт на мач се проверява
   * достъпът на ВСИЧКИ човешки участници (напр. след изключване на публичния
   * достъп). Без нея (само тестове) участниците се приемат за допуснати.
   */
  getProfileRole?: (profileId: string) => string | null
  clock?: SvaraClock
  /** ВРЕМЕННО — тестови ботове (docs/svara-test-bots-local.md). Без него ботове няма. */
  testBots?: SvaraTestBotsFactory
  /**
   * Етап 3В.2 — платена „Свара“. Липсва → виртуален режим (както досега).
   * 'unavailable' → платеният режим е включен, но икономиката не е достъпна:
   * нови маси се отказват (fail closed).
   */
  paidEconomy?: SvaraPaidEconomy | 'unavailable'
  /**
   * Етап 4Б: интервалът за увеличаване на антето (ms) от админ настройката.
   * Чете се при създаване на маса и остава в мача. Липсва → фиксирано анте.
   */
  getAnteIncreaseIntervalMs?: () => number
  /** Етап 5: стратегията на заместващите ботове (админ настройка) — само при реален старт на мач по новите правила. */
  getBotStrategy?: () => SvaraBotStrategy
  /** Етап 7 (О5): изключвателят на новите правила (админ настройка); чете се в мига на старта на мач. */
  getBotRulesEnabled?: () => boolean
  /**
   * Етап 4В: активната конфигурация на входовете от базата (водещ източник и
   * във виртуалния режим). Липсва → началната конфигурация (само тестове без
   * база); 'unavailable' → нови маси се отказват.
   */
  svaraConfig?: { getActiveConfig: () => { ok: true; config: GameFinancialConfig } | { ok: false; message: string } } | 'unavailable'
  /**
   * Нива и рангове (общата система, виж svaraProgression.ts). Липсва → без
   * запис (само тестове). Не участва във финансовото уреждане.
   */
  progression?: SvaraProgression
  /**
   * Кампании: платен мач, уреден успешно (svara_match_finance.status='paid').
   * Вика се веднъж на мач (в паметта), СЛЕД изплащането и преди доставката
   * на финалното състояние; не участва във финансовото уреждане и грешка в
   * него не го спира. Надеждността е в базата — пропуск (грешка, рестарт)
   * се довършва от повторната обработка на кампаниите.
   */
  onPaidMatchSettled?: (matchId: string) => void
  /** Общото известие „създаде маса за Свара“ — само след успешно създадена маса (notifications/privateTableCreatedNotice.ts). */
  onPrivateTableCreated?: (input: { matchId: string; creatorProfileId: string }) => void
  /**
   * Етап 3А: масата вече не е чакаща (започна, закрита или приключи) — висящите
   * покани за нея се отменят (tableInviteService.clearTable). Вика се при всяка
   * публикувана промяна извън лоби фазата; трябва да е идемпотентна.
   */
  onTableLeftLobby?: (matchId: string) => void
  /** Етап 6: общият гласов чат. Липсва → масите са без глас (voiceEnabled се отказва). */
  voice?: SvaraVoiceHooks
  /**
   * Етап 6: историята на текстовия чат на масата приключва — закрита чакаща
   * маса или освободен от паметта приключил мач (tableChat.clearTable).
   */
  onTableChatEnded?: (matchId: string) => void
  /** Наблюдение („Гледай“) е VIP функция: активният VIP на профила (сървърният vipStore). Липсва → без VIP (fail closed). */
  isVipActive?: (profileId: string) => boolean
  /** Подаръци в играта — общата услуга (виж SvaraGiftHooks). */
  gifts?: SvaraGiftHooks
  /** Етап 13.5: ограничената диагностика на отказаните команди (по подразбиране console.warn). */
  writeCommandDiagnostics?: (line: string) => void
  /** Етап 4: редовете `[svara-exit]` и `[svara-bots]` (само мачове по новите правила; по подразбиране console.warn). */
  writeTakeoverDiagnostics?: (line: string) => void
}) {
  // An injected runtime is a test/server-owned dependency. Production always supplies persistence.
  if (deps.runtime && deps.persistence) throw new Error('Provide persistence through the injected Svara runtime')
  if (!deps.runtime && !deps.persistence) throw new Error('Svara lobby requires durable persistence or an explicitly injected runtime')
  const runtime = deps.runtime ?? createSvaraMatchRuntime({ persistence: deps.persistence, now: deps.clock?.now, ...(deps.getBotStrategy ? { getBotStrategy: deps.getBotStrategy } : {}),
    // Етап 7: изключвател на новите правила; тестовите ботове никога не стартират мач по новите правила (решение 3, раздел 18.2).
    ...(deps.getBotRulesEnabled ? { getBotRulesEnabled: deps.getBotRulesEnabled, isNewRulesExcludedParticipant: isSvaraTestBotId } : {}) })
  const commands = createSvaraCommandExecutor(runtime)
  const rejectedCommands = createSvaraRejectedCommandLog({ now: () => deps.clock?.now() ?? Date.now(), write: deps.writeCommandDiagnostics ?? ((line) => console.warn(line)) })
  const connections = new Map<string, Transport>()
  // Етап 6Б6Б — два взаимно изключващи се режима на абонамент, по connectionId:
  // subscribers — пълният списък (svara_tables_list); waitingCountSubscribers —
  // само броячът на чакащите маси (svara_waiting_tables_count) → последният
  // доставен брой на връзката (праща се отново само при промяна). Нито един от
  // двата не влияе на съобщенията към участниците (те са по профил, виж publish).
  const subscribers = new Set<string>()
  const waitingCountSubscribers = new Map<string, number>()
  // Подаръци в играта: активният подарък върху аватара на всеки получател
  // (по мач → получател) и таймерът за изтичането му. Само презентация —
  // плащането е вече извършено от общата услуга.
  const activeGifts = new Map<string, Map<string, { gift: SvaraActiveGift; cancel: () => void }>>()
  // Presentation membership only. Never part of the immutable finished state.
  const finishedDismissals = new Map<string, Set<string>>()
  const currentViews = new WeakMap<Transport, string>()
  // Отстранени от създателя на чакаща маса: списъкът живее в записа (snapshot) на самата маса (runtime.removeTablePlayer) —
  // вързан е към КОНКРЕТНАТА маса, оцелява рестарт, а със старта/закриването отпада; нова маса не го наследява.
  function isRemovedFromTable(matchId: string, profileId: string): boolean {
    try { return runtime.hasMatch(matchId) && runtime.getRemovedProfileIds(matchId).includes(profileId) } catch (cause) { deps.onError?.(cause); return false }
  }
  const lifecycle = createSvaraLifecycle(runtime, {
    clock: deps.clock, onError: deps.onError, onSystemRetryRecovered: deps.onSystemRetryRecovered, ...(deps.onStuck ? { onStuck: deps.onStuck } : {}),
    onChange: (matchId, before) => publish(matchId, before.players.map((p) => p.playerId), JSON.stringify(before) !== JSON.stringify(runtime.getPublicTable(matchId))),
  })
  let stopped = false
  // ── Етап 3В.2: платена „Свара“ ────────────────────────────────────────────
  const paidMode = deps.paidEconomy !== undefined
  const paidEconomy = deps.paidEconomy === undefined || deps.paidEconomy === 'unavailable' ? null : deps.paidEconomy
  /** Сървърната награда за победителя; клиентът никога не я смята сам. */
  /** Етап 4В: текущата конфигурация (чете се при всяко ползване — промяна от админа важи веднага). */
  function currentConfig(): GameFinancialConfig | null {
    if (deps.svaraConfig === undefined) return SVARA_DEFAULT_FINANCIAL_CONFIG
    if (deps.svaraConfig === 'unavailable') return null
    try {
      const result = deps.svaraConfig.getActiveConfig()
      if (result.ok) return result.config
      deps.onError?.(new Error(`[svara-config] ${result.message}`))
    } catch (cause) { deps.onError?.(cause) }
    return null
  }
  /** Входовете за НОВИ маси (сортирани) — за формата „Създай игра“. */
  function creationEntryFees(): number[] {
    const config = currentConfig()
    return config ? activeEntryFees(config) : []
  }
  function prizeFor(entryFee: number, participants: number): number | null {
    if (!paidMode) {
      const config = currentConfig()
      if (!config) return null
      const terms = pinGameMatchFinancialTerms(config, { entryFee, paidEntries: participants, pinnedAt: 1 })
      return terms.ok ? terms.terms.prizes[0]! : null
    }
    try { return paidEconomy?.previewPrize(entryFee, participants) ?? null } catch (cause) { deps.onError?.(cause); return null }
  }
  /** Започнал платен мач — от фиксираните условия; иначе — от активната конфигурация. */
  function tablePrize(table: SvaraPublicTable): number | null {
    if (paidEconomy) {
      try {
        const finance = paidEconomy.getFinance(table.matchId)
        if (finance && finance.status !== 'refunded') return (JSON.parse(finance.termsJson) as { prizes: number[] }).prizes[0] ?? null
      } catch (cause) { deps.onError?.(cause); return null }
    }
    return prizeFor(table.entryFee, table.capacity)
  }
  /** Приключил платен мач → изплащане (или 'held' без победител). Идемпотентно. */
  function settlePaidIfFinished(matchId: string): void {
    if (!paidEconomy || !runtime.hasMatch(matchId) || runtime.getPublicTable(matchId).phase !== 'finished') return
    try {
      if (paidEconomy.getFinance(matchId)?.status !== 'collected') return
      const finished = runtime.exportInternalStateForServer(matchId)
      // R22–R24: наградата отива при реалния профил и когато победителят е управляван от бот; признакът се записва в същата транзакция.
      const result = paidEconomy.settleMatch(matchId, finished.winnerId, { winnerControlledByBot: finished.decidedWinner?.byBot === true })
      if (!result.ok) deps.onError?.(new Error(`[svara-paid] settlement failed match=${matchId}: ${result.message}`))
      else if (result.status === 'held') deps.onError?.(new Error(`[svara-paid] match=${matchId} HELD for review: ${result.heldReason}`))
    } catch (cause) { deps.onError?.(cause) }
  }
  /**
   * Удържа входовете ПРЕДИ командата, която стартира мача. Връща null при
   * успех (или ако командата не стартира мач); иначе кода за отказ.
   */
  function collectBeforeStart(table: SvaraPublicTable, playerId: string, command: 'join-seat' | 'start-match'): SvaraLobbyErrorCode | { shortProfileId: string } | null {
    if (!paidMode) return null
    const participants = participantsIfCommandStartsMatch(table, playerId, command)
    if (participants === null) return null
    if (!paidEconomy) return 'paid_unavailable'
    if (participants.some((id) => testBots?.isBot(id))) return 'not_allowed' // платените маси са само с хора
    let result = paidEconomy.collectEntries({ matchId: table.matchId, entryFee: table.entryFee, participantIds: participants })
    if (!result.ok && result.code === 'already-finalized' && paidEconomy.getFinance(table.matchId)?.status === 'collected') {
      // Остатък от неуспешен старт с други участници (маса още в лобито) — връщане, после нов опит.
      const refund = paidEconomy.refundEntries(table.matchId)
      if (refund.ok) result = paidEconomy.collectEntries({ matchId: table.matchId, entryFee: table.entryFee, participantIds: participants })
    }
    if (result.ok) return null
    // Потвърден недостатъчен баланс на конкретен участник (удържането е върнато
    // изцяло — никой не е таксуван). Само тогава мястото му може да се освободи.
    if (result.code === 'insufficient-balance' && result.profileId !== undefined && participants.includes(result.profileId)) {
      return { shortProfileId: result.profileId }
    }
    if (result.code !== 'insufficient-balance') deps.onError?.(new Error(`[svara-paid] entry collection failed match=${table.matchId}: ${result.code} ${result.message}`))
    return result.code === 'insufficient-balance' ? 'insufficient_coins' : 'paid_unavailable'
  }
  /** Само четене при създаване/сядане (удържането остава при старта). Грешка в базата → отказ без място. */
  function entryBalanceRefusal(playerId: string, entryFee: number): SvaraLobbyErrorCode | null {
    if (!paidMode) return null
    if (!paidEconomy) return 'paid_unavailable'
    try {
      return paidEconomy.hasEnoughBalance(playerId, entryFee) ? null : 'insufficient_entry_balance'
    } catch (cause) {
      deps.onError?.(cause)
      return 'server_unavailable'
    }
  }
  function notifyProfile(profileId: string, code: SvaraLobbyErrorCode) {
    for (const transport of connections.values()) if (transport.profileId === profileId) error(transport, code)
  }
  /**
   * Чакащ участник без достатъчно жълтици при опит за старт: мястото му се
   * освобождава с обичайната команда за напускане (създател → масата се
   * закрива по случай №7). Останалите запазват местата си и биват уведомени.
   */
  function releaseShortSeat(matchId: string, profileId: string) {
    const before = runtime.getPublicTable(matchId)
    const seated = before.players.map((p) => p.playerId)
    runtime.executeParticipantCommand(matchId, { playerId: profileId }, `balance-release:${randomUUID()}`, { type: 'leave-seat' })
    lifecycle.refresh(matchId)
    publish(matchId, seated)
    notifyProfile(profileId, 'insufficient_entry_balance')
    const closed = before.creatorId === profileId
    for (const id of seated) if (id !== profileId) notifyProfile(id, closed ? 'table_closed_insufficient_balance' : 'seat_released_insufficient_balance')
  }
  /** Стартът не е станал (грешка/друго състояние) → входовете се връщат веднага. */
  function refundIfNotStarted(matchId: string): void {
    if (!paidEconomy) return
    try {
      if (runtime.hasMatch(matchId) && runtime.getPublicTable(matchId).phase !== 'lobby') return
      const refund = paidEconomy.refundEntries(matchId)
      if (!refund.ok) deps.onError?.(new Error(`[svara-paid] refund after failed start failed match=${matchId}: ${refund.message} — boot reconcile will retry`))
    } catch (cause) { deps.onError?.(cause) }
  }
  let recoveryState: SvaraRecoveryState = deps.persistence ? 'initialization' : 'ready'
  let recoveryAttempted = false
  const clock = deps.clock ?? createSvaraRealClock()

  // ── Освобождаване на приключили мачове от RAM ──────────────────────────────
  // Историята остава в SQLite (releaseMatch трие само записа в паметта).
  // Приключил мач остава в паметта само докато някой човек може още да
  // разгледа резултата (не е излязъл и не го е затворил) и най-много
  // SVARA_FINISHED_REVIEW_RETENTION_MS — иначе мач, чиито участници всички
  // отсъстват (all-absent) или никога не се връщат, би останал завинаги.
  const finishedReleases = new Map<string, () => void>()
  function hasPendingFinishedViewer(matchId: string): boolean {
    const dismissed = finishedDismissals.get(matchId)
    // ВРЕМЕННО — тестови ботове: ботът не може да затвори резултата, затова не се брои.
    return runtime.getPublicTable(matchId).players.some((p) => p.status !== 'exited' && !dismissed?.has(p.playerId) && !testBots?.isBot(p.playerId))
  }
  function releaseFinishedMatch(matchId: string): void {
    finishedReleases.get(matchId)?.()
    finishedReleases.delete(matchId)
    if (!deps.persistence || !runtime.hasMatch(matchId) || runtime.getPublicTable(matchId).phase !== 'finished') return
    runtime.releaseMatch(matchId)
    finishedDismissals.delete(matchId)
    progressionDone.delete(matchId)
    loggedDepartures.delete(matchId)
    botSummaryLogged.delete(matchId)
    campaignSettledDone.delete(matchId)
    endTableChat(matchId)
    endAllSpectators(matchId, 'unavailable')
    clearMatchGifts(matchId)
  }
  function scheduleFinishedRelease(matchId: string): void {
    if (stopped || !deps.persistence || finishedReleases.has(matchId) || !runtime.hasMatch(matchId)) return
    if (runtime.getPublicTable(matchId).phase !== 'finished') return
    // Винаги асинхронно: publish() се вика и от lifecycle прехода, който
    // още чете този мач в същия синхронен цикъл.
    finishedReleases.set(matchId, clock.schedule(() => {
      finishedReleases.delete(matchId)
      if (stopped) return
      try { releaseFinishedMatch(matchId) } catch (cause) { deps.onError?.(cause) }
    }, hasPendingFinishedViewer(matchId) ? SVARA_FINISHED_REVIEW_RETENTION_MS : 0))
  }

  // ── Етап 3Б: време за изчакване на чакащата маса ──────────────────────────
  // Абсолютният срок е в записа на масата (runtime.getWaitingDeadline) —
  // оцелява рестарт без нови минути; стар запис без срок не изтича никога.
  // Изтичането закрива масата с обичайното освобождаване на мястото на
  // създателя (като releaseShortSeat) — без удържане/изплащане: входът се
  // удържа едва при реален старт. Срокът се проверява и синхронно преди всяка
  // заявка за масата, затова закъснял таймер не позволява старт след срока,
  // а стар таймер не пипа вече започнал мач (проверка на фазата).
  const waitingExpiries = new Map<string, () => void>()
  function cancelWaitingExpiry(matchId: string): void {
    waitingExpiries.get(matchId)?.()
    waitingExpiries.delete(matchId)
  }
  // Етап 9Д.6: неуспешен запис при изтичането → ЕДИН чакащ retry на маса (същият
  // backoff като системните команди), вместо масата да чака следващо съобщение.
  const waitingExpiryFailures = new Map<string, number>()
  function scheduleWaitingExpiry(matchId: string, minDelayMs = 0): void {
    if (stopped || waitingExpiries.has(matchId) || !runtime.hasMatch(matchId)) return
    const deadline = runtime.getWaitingDeadline(matchId)
    if (!deadline || runtime.getPublicTable(matchId).phase !== 'lobby') { waitingExpiryFailures.delete(matchId); return }
    waitingExpiries.set(matchId, clock.schedule(() => {
      waitingExpiries.delete(matchId)
      if (stopped || recoveryState !== 'ready') return
      try {
        // Ранно задействан таймер (разлика в часовниците) → нов опит до срока.
        if (!expireWaitingIfDue(matchId)) scheduleWaitingExpiry(matchId)
        else waitingExpiryFailures.delete(matchId)
      } catch (cause) {
        if (cause instanceof SvaraPersistenceError && cause.code === 'write-failed') {
          const failures = (waitingExpiryFailures.get(matchId) ?? 0) + 1
          waitingExpiryFailures.set(matchId, failures)
          if (failures === 1 || failures % 20 === 0) deps.onError?.(cause) // ограничено логване
          scheduleWaitingExpiry(matchId, svaraSystemRetryDelayMs(failures))
        } else deps.onError?.(cause)
      }
    }, Math.max(minDelayMs, deadline.expiresAt - clock.now())))
  }
  /** true — срокът е изтекъл и чакащата маса е закрита сега. */
  function expireWaitingIfDue(matchId: string): boolean {
    if (!runtime.hasMatch(matchId)) return false
    const deadline = runtime.getWaitingDeadline(matchId)
    const table = runtime.getPublicTable(matchId)
    if (!deadline || table.phase !== 'lobby' || clock.now() < deadline.expiresAt) return false
    cancelWaitingExpiry(matchId)
    const seated = table.players.map((p) => p.playerId)
    const comm = communication.get(matchId)
    // Етап 9Д.6: нов commandId при всеки опит е безопасен — командата е leave-seat на създателя
    // (вторият опит след записан първи вижда масата вече затворена: фазата не е 'lobby').
    // Не чака синхронно за чужд lock; грешката → retry с backoff (виж scheduleWaitingExpiry).
    runtime.executeParticipantCommand(matchId, { playerId: table.creatorId }, `waiting-expired:${randomUUID()}`, { type: 'leave-seat' }, undefined, { nonBlocking: true })
    if (comm) comm.expired = true // Етап 6: гласът се освобождава с причина „изтекло чакане“ (след успешния запис)
    lifecycle.refresh(matchId)
    for (const transport of connections.values()) {
      if (transport.profileId !== null && seated.includes(transport.profileId)) deliver(transport, { type: 'svara_table_expired', matchId })
    }
    publish(matchId, seated)
    return true
  }

  // ── Нива и рангове при приключен мач ───────────────────────────────────────
  // Отделно от финансовото уреждане: грешка тук не го спира и не се спира от
  // него. Двойно начисляване няма — ledger-ът в базата е защитата; паметта
  // (progressionDone) само спестява излишни транзакции при следващите publish.
  // Временна грешка → повторен опит със запазения състав (оцелява и след
  // освобождаването на мача от RAM); рестарт по време на чакането се покрива
  // от recoverRecentProgression() при старта.
  const progressionDone = new Set<string>()
  // Етап 4: колко напускания са вече записани като `[svara-exit]` и дали е записан обобщеният ред за ботовете (веднъж на мач).
  const loggedDepartures = new Map<string, number>()
  const botSummaryLogged = new Set<string>()
  const writeTakeoverLine = (line: string) => { try { (deps.writeTakeoverDiagnostics ?? ((text: string) => console.warn(text)))(line) } catch (cause) { deps.onError?.(cause) } }
  /** Нови напускания и край на мача по новите правила → оперативните редове. Чете състоянието без копиране; никога не хвърля. */
  function logTakeoverDiagnostics(matchId: string): void {
    try {
      if (!runtime.hasMatch(matchId)) return
      const lines = runtime.readStateForServer(matchId, (state) => {
        if (state.rulesVersion !== 2) return []
        const out: string[] = []
        const done = loggedDepartures.get(matchId) ?? 0
        const fresh = newSvaraDepartures(state, done)
        if (fresh.length > 0) { loggedDepartures.set(matchId, done + fresh.length); for (const departure of fresh) out.push(formatSvaraExitLine(matchId, departure)) }
        if (state.phase === 'finished' && !botSummaryLogged.has(matchId)) {
          botSummaryLogged.add(matchId)
          const summary = formatSvaraBotSummaryLine(matchId, state)
          if (summary) out.push(summary)
        }
        return out
      })
      for (const line of lines) writeTakeoverLine(line)
    } catch (cause) { deps.onError?.(cause) }
  }
  const progressionRetries = new Map<string, () => void>()
  function recordProgression(matchId: string, playerIds: readonly string[], winnerId: string | null): boolean {
    const progression = deps.progression
    if (!progression) return true
    let ok = true
    for (const playerId of playerIds) {
      if (testBots?.isBot(playerId)) continue // ВРЕМЕННО — тестови ботове: не са профили
      try {
        if (!progression.record(matchId, playerId, playerId === winnerId)) ok = false
      } catch (cause) { ok = false; deps.onError?.(cause) }
    }
    return ok
  }
  /** Клиентът презарежда профила (виж 'svara_progress_updated'). */
  function notifyProgressUpdated(matchId: string, profileIds: readonly string[]): void {
    if (profileIds.length === 0) return
    for (const transport of connections.values()) {
      if (transport.profileId !== null && profileIds.includes(transport.profileId)) deliver(transport, { type: 'svara_progress_updated', matchId })
    }
  }
  function scheduleProgressionRetry(matchId: string, playerIds: readonly string[], winnerId: string | null): void {
    if (stopped || progressionRetries.has(matchId)) return
    deps.onError?.(new Error(`[svara-progression] record failed match=${matchId}; retry in ${SVARA_PROGRESSION_RETRY_MS} ms`))
    progressionRetries.set(matchId, clock.schedule(() => {
      progressionRetries.delete(matchId)
      if (stopped) return
      // Финалното svara_table_updated вече е изпратено със стария профил → всички.
      recordProgressionOnce(matchId, playerIds, winnerId, playerIds)
    }, SVARA_PROGRESSION_RETRY_MS))
  }
  /** notifyIds — кои да бъдат уведомени след успешен запис (останалите получават финалния snapshot). */
  function recordProgressionOnce(matchId: string, playerIds: readonly string[], winnerId: string | null, notifyIds: readonly string[]): void {
    if (!deps.progression || progressionDone.has(matchId) || progressionRetries.has(matchId)) return
    if (!recordProgression(matchId, playerIds, winnerId)) { scheduleProgressionRetry(matchId, playerIds, winnerId); return }
    progressionDone.add(matchId)
    notifyProgressUpdated(matchId, notifyIds)
  }
  // ── Кампании при уреден платен мач (виж deps.onPaidMatchSettled) ─────────────
  const campaignSettledDone = new Set<string>()
  function notifyPaidMatchSettled(matchId: string): void {
    if (!deps.onPaidMatchSettled || !paidEconomy || campaignSettledDone.has(matchId) || !runtime.hasMatch(matchId)) return
    try {
      if (runtime.getPublicTable(matchId).phase !== 'finished') return
      const status = paidEconomy.getFinance(matchId)?.status
      // 'collected' — още неуредено (уреждането се опитва отново при следващия publish).
      if (status === 'collected') return
      campaignSettledDone.add(matchId)
      if (status === 'paid') deps.onPaidMatchSettled(matchId)
    } catch (cause) { deps.onError?.(cause) }
  }
  /** Вика се от publish() веднага след уреждането — преди изпращането на 'finished' към клиентите. */
  function recordProgressionIfFinished(matchId: string): void {
    if (!deps.progression || progressionDone.has(matchId) || progressionRetries.has(matchId) || !runtime.hasMatch(matchId)) return
    try {
      if (runtime.getPublicTable(matchId).phase !== 'finished') return
      const state = runtime.exportInternalStateForServer(matchId)
      const participants = getSvaraProgressionParticipants(state)
      // Напусналите преди края не получават финалното svara_table_updated.
      if (participants) recordProgressionOnce(matchId, participants.playerIds, participants.winnerId, participants.playerIds.filter((id) => state.status[id] === 'exited'))
    } catch (cause) { deps.onError?.(cause) }
  }
  /**
   * При старт: приключили през последните SVARA_PROGRESSION_RECOVERY_HOURS
   * мачове, чийто запис е недовършен (срив/рестарт между приключването и
   * записа или по време на повторния опит). Само мачове след първия запис за
   * „Свара“: мачовете отпреди интеграцията не се начисляват никога (няма
   * възстановяване със задна дата). Без нито един запис — нищо не се чете.
   */
  function recoverRecentProgression(): void {
    const progression = deps.progression
    const persistence = deps.persistence
    if (!progression || !persistence?.listRecentFinished) return
    try {
      const since = progression.liveSince()
      if (since === null) return
      for (const match of persistence.listRecentFinished(SVARA_PROGRESSION_RECOVERY_HOURS)) {
        if (match.finishedAt < since || progressionDone.has(match.matchId)) continue
        if (progression.recordedCount(match.matchId) >= match.playerIds.length) { progressionDone.add(match.matchId); continue }
        // R23: победа на бот не се отчита — признакът е в записания мач (само за още незавършени записи; рядък път).
        let winnerId = match.winnerId
        if (winnerId !== null) {
          const stored = persistence.load(match.matchId)
          if (!stored) continue // не може да се установи → без запис, ново опитване при следващ старт (затворено)
          if (stored.state.decidedWinner?.byBot === true) winnerId = null
        }
        recordProgressionOnce(match.matchId, match.playerIds, winnerId, match.playerIds)
      }
    } catch (cause) { deps.onError?.(cause) }
  }

  // ВРЕМЕННО — тестови ботове. Ботовете ползват само защитения snapshot и
  // същия команден път като човек; системни команди и сурово състояние няма.
  const testBots = deps.testBots?.({
    hasMatch: (matchId) => runtime.hasMatch(matchId),
    getPublicTable: (matchId) => runtime.getPublicTable(matchId),
    getBotSnapshot: (matchId, botId) => runtime.getPlayerSnapshot(matchId, { playerId: botId }),
    submit(matchId, botId, command, expectedRevision) {
      if (stopped || recoveryState !== 'ready' || !testBots?.isBot(botId)) throw new SvaraRuntimeError('command-not-allowed', 'test bot command rejected')
      lifecycle.sync(matchId)
      const before = runtime.getPublicTable(matchId)
      runtime.executeParticipantCommand(matchId, { playerId: botId }, randomUUID(), command, expectedRevision)
      lifecycle.refresh(matchId)
      publish(matchId, before.players.map((p) => p.playerId), JSON.stringify(before) !== JSON.stringify(runtime.getPublicTable(matchId)), lookedEvent(matchId, botId, command))
      progress(matchId)
    },
  }, clock) ?? null

  /** ВРЕМЕННО — тестови ботове: profileId на получател с право да запълва (admin), иначе null. */
  function testBotFillViewer(transport: Transport): string | null {
    if (!testBots?.isEnabled() || paidMode) return null // платените маси са само с хора
    const session = transport.getSession()
    return session?.account.role === 'admin' ? session.profile.profileId : null
  }

  /** Публичното представяне на играч (име/аватар/пол) — само при доставка, никога не се записва. */
  function presentPlayer(playerId: string): { displayName: string | null; avatarUrl: string | null; gender?: 'male' | 'female'; isBot?: true } {
    // ВРЕМЕННО — тестови ботове: име/аватар от модула, никога от базата.
    const bot = testBots?.isBot(playerId) ? testBots.publicProfile(playerId) : null
    if (bot) return { displayName: bot.displayName, avatarUrl: bot.avatarUrl, ...(bot.gender ? { gender: bot.gender } : {}), isBot: true }
    let profile: ReturnType<NonNullable<typeof deps.getPublicProfile>> = null
    try { profile = deps.getPublicProfile?.(playerId) ?? null } catch (cause) { deps.onError?.(cause) }
    // Presentation only: never persist profile data or spread a full profile.
    // Полът на профила (както в Белот) — само за избора на глас; без пол полето липсва.
    const gender = profile?.gender === 'male' || profile?.gender === 'female' ? profile.gender : null
    return { displayName: profile?.displayName?.trim() || null, avatarUrl: profile?.avatarUrl?.trim() || null, ...(gender ? { gender } : {}) }
  }

  /**
   * Финансовият резултат на приключил платен мач — точно от svara_match_finance
   * (сумата при 'paid' е наградата от фиксираните условия, която settleMatch
   * изплаща). Без запис (неплатена маса) — няма поле; никакво клиентско смятане.
   */
  function tablePayout(table: SvaraPublicTable): SvaraPublicTable['payout'] | undefined {
    if (!paidEconomy || table.phase !== 'finished') return undefined
    try {
      const finance = paidEconomy.getFinance(table.matchId)
      if (!finance) return undefined
      if (finance.status !== 'paid') return { status: finance.status === 'collected' ? 'pending' : finance.status, winnerId: null, amount: null }
      const prize = (JSON.parse(finance.termsJson) as { prizes: number[] }).prizes[0]
      return { status: 'paid', winnerId: finance.winnerProfileId, amount: typeof prize === 'number' && Number.isSafeInteger(prize) && prize > 0 ? prize : null }
    } catch (cause) { deps.onError?.(cause); return undefined }
  }

  // ── Общите данни за представяне в рамките на ЕДНО publish() ──
  // Името/аватарът на играч, наградата и изплащането на маса не зависят от
  // получателя, а publish() ги изчисляваше наново за всеки абонат (SQL +
  // JSON.parse; production 06.12.2026: create/leave/срок ~260–290 ms). Кешът
  // живее само докато трае доставката на това публикуване (вложено publish()
  // получава собствен празен кеш) — никога между две публикувания, затова не
  // може да покаже остарели данни. Данните за самия получател (testBotFill,
  // voiceTableId, voiceSpeak) НЕ се кешират и се изчисляват за всеки поотделно.
  type PresentationMemo = {
    players: Map<string, ReturnType<typeof presentPlayer>>
    prize: Map<string, number | null>
    payout: Map<string, SvaraPublicTable['payout'] | undefined>
  }
  let presentationMemo: PresentationMemo | null = null
  const createPresentationMemo = (): PresentationMemo => ({ players: new Map(), prize: new Map(), payout: new Map() })
  function memoized<V>(map: Map<string, V> | undefined, key: string, compute: () => V): V {
    if (!map) return compute()
    if (map.has(key)) return map.get(key) as V
    const value = compute()
    map.set(key, value)
    return value
  }
  /** Ключът включва всичко, от което зависят наградата и изплащането (не само matchId). */
  const tableMemoKey = (table: SvaraPublicTable) => `${table.matchId}|${table.phase}|${table.entryFee}|${table.capacity}`
  const presentPlayerMemo = (playerId: string, memo: PresentationMemo | null) => memoized(memo?.players, playerId, () => presentPlayer(playerId))

  function tableWithProfiles(table: SvaraPublicTable, fillViewerId: string | null = null, viewerId: string | null = null, memo: PresentationMemo | null = presentationMemo): SvaraPublicTable {
    const canFill = fillViewerId !== null && fillViewerId === table.creatorId && table.phase === 'lobby' && table.players.length < table.capacity
    const payout = memoized(memo?.payout, tableMemoKey(table), () => tablePayout(table))
    const voiceTableId = viewerVoiceTableId(table, viewerId)
    const prizeAmount = memoized(memo?.prize, tableMemoKey(table), () => tablePrize(table))
    return { ...table, ...(canFill ? { testBotFill: true } : {}), ...(payout ? { payout } : {}), ...(voiceTableId ? { voiceTableId } : {}), prizeAmount, paid: paidMode, players: table.players.map(({ playerId, status, seat }) => ({ playerId, status, seat, ...presentPlayerMemo(playerId, memo) })) }
  }

  /** Раздел „Приключили“: завършените мачове от последните часове (от записаните snapshot-и). */
  function finishedList(): SvaraFinishedMatch[] {
    try {
      // Етап 6Б2: публичното обобщение (без пълното парсване на snapshot-ите), ако store-ът го има.
      const persistence = deps.persistence
      const summaries = persistence?.listRecentFinishedPublic
        ? persistence.listRecentFinishedPublic(SVARA_FINISHED_VISIBILITY_HOURS)
        : (persistence?.listRecentFinished?.(SVARA_FINISHED_VISIBILITY_HOURS) ?? [])
      return summaries.map((match) => ({
        matchId: match.matchId, capacity: match.capacity, entryFee: match.entryFee, winnerId: match.winnerId, finishedAt: match.finishedAt,
        players: match.playerIds.map((playerId) => ({ playerId })),
      }))
    } catch (cause) { deps.onError?.(cause); return [] }
  }

  function deliver(transport: Transport, payload: SvaraLobbyServerMessage | string) {
    try {
      if (typeof payload !== 'string' && payload.type === 'svara_table_updated') {
        const table = tableWithProfiles(payload.table, testBotFillViewer(transport), transport.profileId)
        // Етап 6: решението за говорене преди включване — само с гласовата маса.
        payload = { ...payload, table, ...(table.voiceTableId && transport.profileId ? { voiceSpeak: describeVoiceSpeak(table.voiceTableId, transport.profileId) } : {}) }
      } else if (typeof payload !== 'string' && payload.type === 'svara_tables_list') {
        const fillViewerId = testBotFillViewer(transport)
        // Един списък повтаря играчи (напр. в приключилите) — общ кеш поне в рамките на тази доставка.
        const memo = presentationMemo ?? createPresentationMemo()
        payload = { ...payload, tables: payload.tables.map((table) => tableWithProfiles(table, fillViewerId, transport.profileId, memo)),
          ...(payload.finished ? { finished: payload.finished.map((match) => ({ ...match, players: match.players.map(({ playerId }) => {
            const { displayName, avatarUrl, isBot } = presentPlayerMemo(playerId, memo)
            return { playerId, displayName, avatarUrl, ...(isBot ? { isBot } : {}) }
          }) })) } : {}) }
      }
      transport.send(payload)
    } catch (cause) { deps.onError?.(cause) }
  }

  /** Броят чакащи маси — същото като масите във фаза „lobby“ в svara_tables_list (общ за всички получатели). */
  const waitingTablesCount = (tables: readonly SvaraPublicTable[]) => tables.reduce((count, table) => count + (table.phase === 'lobby' ? 1 : 0), 0)
  const publicTables = () => runtime.listMatchIds().map((id) => runtime.getPublicTable(id))
    .filter((table) => table.phase === 'lobby' || table.phase === 'in-progress')
  function findCommitment(profileId: string) {
    const current = publicTables().find((table) => table.players.some((p) => p.playerId === profileId && (p.status === 'active' || p.status === 'absent')))
    if (current) return current
    // No recovery yet: retain the durable commitment and never replace an orphaned active match.
    try {
      const matchId = deps.persistence?.findActiveMatchId(profileId)
      return matchId ? { matchId } : null
    } catch (cause) {
      deps.onError?.(cause)
      return { matchId: '' } // fail closed for cross-game admission if the store is unavailable
    }
  }
  /**
   * Етап 6Б3 — findCommitment за много профили в ЕДНО синхронно изпълнение
   * (reconcile на заявките за изтриване): масите в паметта и трайният fallback
   * се четат най-много веднъж. Резултатът за всеки профил е като от
   * findCommitment (вкл. { matchId: '' } и onError при недостъпно хранилище).
   * Само за текущото изпълнение — не се пази между извикванията.
   */
  function createCommitmentLookup() {
    let tables: SvaraPublicTable[] | null = null
    let durable: { ok: true; byPlayer: ReadonlyMap<string, string> } | { ok: false; cause: unknown } | null = null
    return (profileId: string) => {
      tables ??= publicTables()
      const current = tables.find((table) => table.players.some((p) => p.playerId === profileId && (p.status === 'active' || p.status === 'absent')))
      if (current) return current
      try {
        const persistence = deps.persistence
        if (!persistence?.listActiveMatchCommitments) {
          const matchId = persistence?.findActiveMatchId(profileId)
          return matchId ? { matchId } : null
        }
        if (durable === null) {
          try { durable = { ok: true, byPlayer: persistence.listActiveMatchCommitments() } } catch (cause) { durable = { ok: false, cause } }
        }
        if (!durable.ok) throw durable.cause
        const matchId = durable.byPlayer.get(profileId) ?? null
        return matchId ? { matchId } : null
      } catch (cause) {
        deps.onError?.(cause)
        return { matchId: '' }
      }
    }
  }
  /**
   * Общото ядро на „напускам масата“ (Етап 1 на docs/tournament-priority.md): едно и също за бутона „Изход“
   * (handle) и за напускане по профил (leaveForProfile). Нито теглене, нито връщане на пари тук — входовете се
   * удържат само при старт, а уреждането е в publish() (идемпотентно). Чакаща маса → leave-seat; започнал мач → exit.
   */
  function executeLeaveCommand(matchId: string, playerId: string, requestId: string, type: 'leave-seat' | 'exit'): void {
    // ВРЕМЕННО — тестови ботове: изричен изход на последния човек от маса с ботове прекратява мача веднага.
    if (type === 'exit' && testBots && isLastHumanLeavingTestBotMatch(runtime, matchId, playerId, testBots.isBot)) {
      exitAndAbortTestBotMatch(runtime, matchId, playerId, requestId, testBots.isBot)
    } else runtime.executeParticipantCommand(matchId, { playerId }, requestId, { type })
  }
  /**
   * Напускане по профил, без клиентска връзка (за участник с прекъсната връзка). Същият път като handle():
   * лобито → leave-seat, започнал мач → exit (с правилата на играта за напусналия), после refresh/publish/progress.
   * Идемпотентно: вече излязъл/без място = left/not_participating. Недостъпно хранилище или неготов мач =
   * retry_later (fail-closed: профилът не се смята за свободен).
   */
  function leaveTableForProfile(profileId: string): SvaraLeaveForProfileResult {
    if (stopped || recoveryState !== 'ready') return { status: 'retry_later', reason: 'svara_not_ready' }
    const commitment = findCommitment(profileId)
    if (commitment === null) return { status: 'not_participating' }
    const matchId = commitment.matchId
    if (!matchId) return { status: 'retry_later', reason: 'svara_commitment_unavailable' }
    if (!runtime.hasMatch(matchId)) return { status: 'retry_later', reason: 'svara_match_not_loaded' }
    try {
      lifecycle.sync(matchId)
      // Срокът за изчакване печели (като в handle): масата е закрита от изтичането.
      if (expireWaitingIfDue(matchId)) return { status: 'left' }
      const before = runtime.getPublicTable(matchId)
      const seated = before.players.find((p) => p.playerId === profileId)
      if (!seated || seated.status === 'exited' || before.phase === 'finished') return { status: 'not_participating' }
      const type = before.phase === 'lobby' ? 'leave-seat' : 'exit'
      // Нов идентификатор при всеки опит (като при изтичане на чакането): повторен опит след неясен запис вижда вече приложената промяна и се пропуска по-горе.
      executeLeaveCommand(matchId, profileId, `profile-leave:${randomUUID()}`, type)
      lifecycle.refresh(matchId)
      for (const other of connections.values()) {
        if (other.profileId === profileId && currentViews.get(other) === matchId) currentViews.delete(other)
      }
      // publish() праща svara_table_left на всички връзки на излезлия.
      publish(matchId, before.players.map((p) => p.playerId))
      progress(matchId)
      return { status: 'left' }
    } catch (cause) {
      if (cause instanceof SvaraRuntimeError || cause instanceof SvaraMatchError) {
        if (cause.code === 'not-a-participant' || cause.code === 'unknown-player') return { status: 'not_participating' }
        if (cause.code === 'match-not-found' || cause.code === 'stale-action' || cause.code === 'match-paused') return { status: 'retry_later', reason: `svara_${cause.code}` }
        return { status: 'refused', reason: `svara_${cause.code}` }
      }
      deps.onError?.(cause)
      return { status: 'retry_later', reason: 'svara_server_unavailable' }
    }
  }
  function error(transport: Transport, code: SvaraLobbyErrorCode, requestId?: string, gameplay = false, commandId?: string) {
    // Fixed messages: never echo thrown engine errors, payloads, IDs or hidden state.
    const messages: Record<SvaraLobbyErrorCode, string> = {
      feature_disabled: 'Функцията не е достъпна.', unauthenticated: 'Трябва да влезеш в профила си.',
      forbidden_role: 'Нямаш достъп.', invalid_input: 'Невалидна заявка.',
      match_not_found: 'Масата не е намерена.', already_seated: 'Вече имаш място на масата.',
      table_full: 'Всички места са заети.', not_a_participant: 'Не участваш на тази маса.',
      not_allowed: 'Действието не е позволено.', wrong_phase: 'Действието не е позволено в този етап.',
      command_id_conflict: 'Идентификаторът вече е използван за друга команда.',
      other_game_commitment: 'Вече участваш в друга игра.', svara_commitment: 'Вече участваш на маса за Свара.',
      server_unavailable: 'Сървърът временно не е наличен.',
      stale_action: 'Играта вече е обновена. Опитай отново.',
      invalid_action: 'Невалидно игрово действие.', not_your_turn: 'Не е твоят ред.',
      insufficient_chips: 'Недостатъчно игрови чипове.', look_required: 'Първо погледни собствените си карти.',
      player_absent: 'Отсъстваш. Заяви връщане за следващото раздаване.',
      dealing_in_progress: 'Картите тепърва се раздават.',
      player_bot_controlled: 'Ботът играе вместо теб. Върни се в играта, за да продължиш.',
      match_paused: 'Разпределяне на чиповете. Изчакай малко.',
      insufficient_coins: 'Някой от играчите няма достатъчно жълтици за входа. Мачът не започна.',
      paid_unavailable: 'Платените игри временно не са достъпни.',
      insufficient_entry_balance: 'Нямаш достатъчно жълтици за входа на тази маса.',
      seat_released_insufficient_balance: 'Мачът не започна: играч без достатъчно жълтици освободи мястото си.',
      table_closed_insufficient_balance: 'Масата беше закрита: създателят няма достатъчно жълтици за входа.',
      seat_taken: 'Мястото вече е заето. Избери друго свободно място.',
      table_locked: 'Масата е заключена — нужна е покана.',
      table_expired: 'Времето за изчакване на масата изтече.',
      vip_required: 'Наблюдението е VIP функция.',
      removed_from_table: 'Създателят на масата Ви отстрани. Не можете да се присъедините повторно към тази маса.',
      voice_unavailable: 'Гласовият чат не е достъпен. Можете да създадете масата без гласов чат.',
    }
    if (gameplay) deliver(transport, { type: 'svara_command_error', code, message: messages[code], ...(commandId ? { commandId } : {}) })
    else deliver(transport, { type: 'svara_lobby_error', code, message: messages[code], ...(requestId ? { requestId } : {}) })
  }
  /**
   * Етап 13.2/13.5: отказана игрова команда → диагностичен ред и (само за
   * участник в собствения си мач) актуалният му snapshot, за да навакса без
   * намеса. Клиентът отхвърля по-стара/равна revision. Командата не се повтаря.
   * При server_unavailable (вкл. неуспешен/неясен запис, 9Д) — само грешката:
   * състоянието клиентът иска по обичайния път, който първо го проверява.
   */
  function afterRejectedCommand(transport: Transport, playerId: string, matchId: string, commandId: string, expectedRevision: number, reason: SvaraLobbyErrorCode): void {
    try {
      const exists = runtime.hasMatch(matchId)
      rejectedCommands.record({ matchId, commandId, expectedRevision, actualRevision: exists ? runtime.getMatchRevision(matchId) : null, reason })
      if (reason === 'server_unavailable' || !exists || finishedDismissals.get(matchId)?.has(playerId)) return
      if (!runtime.getPublicTable(matchId).players.some((p) => p.playerId === playerId && p.status !== 'exited')) return
      snapshot(transport, matchId, playerId)
    } catch (cause) { deps.onError?.(cause) }
  }
  function finishedView(playerId: string) {
    return runtime.listMatchIds().map((id) => runtime.getPublicTable(id)).find((table) => table.phase === 'finished'
      && table.players.some((p) => p.playerId === playerId && p.status !== 'exited')
      && !finishedDismissals.get(table.matchId)?.has(playerId))
  }
  /** Може ли профилът (по роля, без сесия) да влезе в НОВ мач сега. */
  function profileMayStartMatch(profileId: string): boolean {
    if (testBots?.isBot(profileId)) return true // ВРЕМЕННО — тестови ботове
    if (!deps.getProfileRole) return true
    try {
      const role = deps.getProfileRole(profileId)
      return role !== null && evaluateSvaraAccess({ account: { role }, profile: { profileId } }).allowed
    } catch (cause) { deps.onError?.(cause); return false }
  }
  /**
   * Профил без достъп (напр. публичният достъп е изключен), който вече е в мач:
   * може само да го довърши — игрови команди, състояние, напускане и преглед на
   * резултата за СОБСТВЕНИЯ си мач. Нови маси, присъединяване, старт и списъци — не.
   */
  function mayContinueOwnMatch(profileId: string, input: SvaraLobbyClientMessage): boolean {
    if (input.type !== 'submit_svara_command' && input.type !== 'request_svara_table_state' && input.type !== 'leave_svara_table') return false
    const matchId = 'matchId' in input && typeof input.matchId === 'string' ? input.matchId : null
    if (!matchId) return false
    const commitment = findCommitment(profileId)
    if (commitment && commitment.matchId === matchId) return true
    return finishedView(profileId)?.matchId === matchId
  }
  function isContinuingParticipant(profileId: string): boolean {
    const commitment = findCommitment(profileId)
    return (commitment !== null && commitment.matchId !== '') || finishedView(profileId) !== undefined
  }
  function tablesFor(playerId: string) {
    const tables = publicTables()
    // Only this authenticated participant may restore their unfinished review.
    const reviewing = !findCommitment(playerId) ? finishedView(playerId) : undefined
    return reviewing ? [...tables, reviewing] : tables
  }
  function finishedLeft(transport: Transport, matchId: string, playerId: string, requestId?: string) {
    const current = currentViews.get(transport)
    const commitment = findCommitment(playerId)
    // An old packet must not clear a newer table in the existing client.
    if ((!current || current === matchId) && (!commitment || commitment.matchId === matchId)) {
      currentViews.delete(transport)
      deliver(transport, { type: 'svara_table_left', matchId, ...(requestId ? { requestId } : {}) })
    }
    deliver(transport, { type: 'svara_tables_list', tables: tablesFor(playerId), finished: finishedList() })
  }
  function snapshot(transport: Transport, matchId: string, playerId: string) {
    if (finishedDismissals.get(matchId)?.has(playerId)) { finishedLeft(transport, matchId, playerId); return }
    currentViews.set(transport, matchId)
    // Only the branded 2Б.3.2 builder output may cross the socket boundary.
    deliver(transport, serializeSvaraSnapshotForClient(runtime.getPlayerSnapshot(matchId, { playerId })))
    deliver(transport, lifecycle.timing(matchId))
  }
  /** Събитието „Виж“ след успешна команда look (на човек или бот) — виж 'svara_player_looked'. */
  function lookedEvent(matchId: string, playerId: string, command: { type: string }): SvaraLobbyServerMessage | undefined {
    return command.type === 'look' ? { type: 'svara_player_looked', matchId, playerId, revision: runtime.getMatchRevision(matchId) } : undefined
  }
  function publish(matchId: string, previousPlayers: string[], publicChanged = true, event?: SvaraLobbyServerMessage) {
    // Етап 3В.2: уреждането е преди всичко останало (вкл. по време на
    // възстановяването) — всеки преход към 'finished' минава оттук.
    settlePaidIfFinished(matchId)
    logTakeoverDiagnostics(matchId)
    // Нивото/рангът — преди изпращането на 'finished': клиентът презарежда
    // профила (/api/auth/me) точно при тази фаза.
    recordProgressionIfFinished(matchId)
    // Кампании — след успешно изплащане, преди доставката (клиентът пита за
    // начислените единици при финалното състояние).
    notifyPaidMatchSettled(matchId)
    if (recoveryState !== 'ready') return
    // Етап 6: гласът/чатът — никога не спират доставката (уреждането е по-горе).
    try { syncCommunication(matchId) } catch (cause) { deps.onError?.(cause) }
    const table = runtime.getPublicTable(matchId)
    if (table.phase !== 'lobby') {
      cancelWaitingExpiry(matchId) // Етап 3Б: започнал/закрит — срокът отпада
      try { deps.onTableLeftLobby?.(matchId) } catch (cause) { deps.onError?.(cause) }
    }
    const tables = publicChanged ? publicTables() : []
    // Етап 6Б2: „Приключили“ — само ако има получател на списъка, най-много веднъж за публикуването.
    let finished: SvaraFinishedMatch[] | undefined
    const finishedForSubscribers = () => (finished ??= finishedList())
    const recipients = new Set([...previousPlayers, ...table.players.map((p) => p.playerId)])
    // Етап 6Б6Б: броячът — веднъж за публикуването и само ако има абонати за него.
    const waitingCount = publicChanged && waitingCountSubscribers.size > 0 ? waitingTablesCount(tables) : null
    const countDue = (connectionId: string) => waitingCount !== null && waitingCountSubscribers.has(connectionId) && waitingCountSubscribers.get(connectionId) !== waitingCount
    // Общите данни за представяне — веднъж за това публикуване (виж PresentationMemo).
    const outerMemo = presentationMemo
    presentationMemo = createPresentationMemo()
    try {
      for (const [connectionId, transport] of connections) {
        // Етап 13.3: грешка при един получател (напр. четене на сесията) не спира
        // останалите; при неуспешна проверка на сесията нищо не му се изпраща.
        try {
          if (!subscribers.has(connectionId) && !countDue(connectionId) && (transport.profileId === null || !recipients.has(transport.profileId))) continue
          const session = transport.getSession()
          if (!session?.profile.profileId || session.profile.profileId !== transport.profileId) continue
          const access = evaluateSvaraAccess(session)
          const playerId = session.profile.profileId
          const player = table.players.find((p) => p.playerId === playerId)
          // Без достъп → само участник в СОБСТВЕНИЯ си мач (довършване), без списъци.
          if (!access.allowed && !(access.reason === 'forbidden_role' && player !== undefined)) continue
          if (player && player.status !== 'exited' && !finishedDismissals.get(matchId)?.has(playerId)) {
            if (publicChanged) deliver(transport, { type: 'svara_table_updated', table })
            snapshot(transport, matchId, playerId)
            if (event && !finishedDismissals.get(matchId)?.has(playerId)) deliver(transport, event)
          } else if (previousPlayers.includes(playerId)) {
            if (publicChanged) deliver(transport, { type: 'svara_table_left', matchId })
          }
          if (access.allowed && publicChanged && subscribers.has(connectionId)) deliver(transport, { type: 'svara_tables_list', tables, finished: finishedForSubscribers() })
          // Същата проверка на сесията на живо и на достъпа като за списъка; без промяна на броя — нищо.
          if (access.allowed && countDue(connectionId)) {
            waitingCountSubscribers.set(connectionId, waitingCount!)
            deliver(transport, { type: 'svara_waiting_tables_count', count: waitingCount! })
          }
        } catch (cause) { deps.onError?.(cause) }
      }
      // Наблюдение („Гледай“) — СЛЕД участниците; никога не спира доставката към тях.
      publishSpectators(matchId, event)
    } finally {
      presentationMemo = outerMemo
      // Етап 13.3: освобождаването на приключил мач не зависи от доставката.
      // Асинхронно по таймер — виж scheduleFinishedRelease.
      if (table.phase === 'finished') scheduleFinishedRelease(matchId)
    }
    try { testBots?.onMatchChanged(matchId) } catch (cause) { deps.onError?.(cause) } // ВРЕМЕННО — тестови ботове: само планира таймер
  }

  // ── Наблюдение („Гледай“) — по модела на „Не се сърди човече“ ──
  // Право: всеки влязъл профил с достъп до „Свара“ (същата сървърна проверка
  // като за играта — без роля, без изключения; гостите нямат профил). Мач от
  // ЗАКЛЮЧЕНА маса — само профилите с право за сядане (създателят и приелите
  // покана), без изключение по роля. Зрителят не заема място и не е участник:
  // командите за игра се отказват (not_a_participant), няма глас (не е играч —
  // гласовата маса отказва токен/presence) и няма текстов чат. Получава само
  // отделния spectator snapshot (публичните полета, без `you`), публичните
  // таймери и събития. Правото се проверява и при всяка доставка; абонаментът
  // приключва при излизане, прекъсната връзка, отпаднало право или край на мача.
  const spectatorsByMatch = new Map<string, Set<string>>()
  const spectatingByConnection = new Map<string, string>()
  function spectatorAccess(transport: Transport, matchId: string): 'ok' | 'forbidden' | 'locked' | 'vip' {
    try {
      const session = transport.getSession()
      if (!session?.profile.profileId || session.profile.profileId !== transport.profileId) return 'forbidden'
      if (!evaluateSvaraAccess(session).allowed) return 'forbidden'
      const access = runtime.getTableAccess(matchId)
      // VIP не дава право за чужда заключена маса — проверката е преди VIP.
      if (access?.locked && !access.authorizedProfileIds.includes(session.profile.profileId)) return 'locked'
      // Наблюдението е VIP функция (както в Белот и „Човече“) — сървърният vipStore; без зависимост → без VIP.
      if (deps.isVipActive?.(session.profile.profileId) !== true) return 'vip'
      return 'ok'
    } catch (cause) { deps.onError?.(cause); return 'forbidden' }
  }
  function stopSpectating(connectionId: string): void {
    const matchId = spectatingByConnection.get(connectionId)
    if (matchId === undefined) return
    spectatingByConnection.delete(connectionId)
    const watchers = spectatorsByMatch.get(matchId)
    watchers?.delete(connectionId)
    if (watchers && watchers.size === 0) spectatorsByMatch.delete(matchId)
    publishSpectatorViewers(matchId)
  }
  /** Зрителите на мача без повторения по профил (един профил през няколко връзки — веднъж). */
  function spectatorViewers(matchId: string): Array<{ profileId: string; displayName: string }> {
    const seen = new Set<string>()
    const viewers: Array<{ profileId: string; displayName: string }> = []
    for (const connectionId of spectatorsByMatch.get(matchId) ?? []) {
      const profileId = connections.get(connectionId)?.profileId
      if (!profileId || seen.has(profileId)) continue
      seen.add(profileId)
      viewers.push({ profileId, displayName: presentPlayer(profileId).displayName ?? 'Играч' })
    }
    return viewers
  }
  /** Списъкът със зрителите до един участник — само докато мачът тече. */
  function deliverSpectatorViewers(transport: Transport, matchId: string): void {
    if (!runtime.hasMatch(matchId) || runtime.getPublicTable(matchId).phase !== 'in-progress') return
    deliver(transport, { type: 'svara_spectators', matchId, spectators: spectatorViewers(matchId) })
  }
  /**
   * Промяна в зрителите (гледа / спря / прекъсната връзка / друга маса) → до
   * свързаните участници (не до зрителите), като индикатора в Белот и „Човече“.
   * Само изглед — никога не спира доставката на мача.
   */
  function publishSpectatorViewers(matchId: string): void {
    try {
      if (!runtime.hasMatch(matchId)) return
      const table = runtime.getPublicTable(matchId)
      if (table.phase !== 'in-progress') return
      const message: SvaraLobbyServerMessage = { type: 'svara_spectators', matchId, spectators: spectatorViewers(matchId) }
      for (const transport of connections.values()) {
        const profileId = transport.profileId
        if (!profileId || !table.players.some((p) => p.playerId === profileId && p.status !== 'exited')) continue
        if (transport.getSession()?.profile.profileId !== profileId) continue
        deliver(transport, message)
      }
    } catch (cause) { deps.onError?.(cause) }
  }
  function endSpectator(connectionId: string, matchId: string, reason: 'finished' | 'unavailable' | 'forbidden' | 'vip_required' | 'left', requestId?: string): void {
    stopSpectating(connectionId)
    const transport = connections.get(connectionId)
    if (transport) deliver(transport, { type: 'svara_spectator_ended', matchId, reason, ...(requestId ? { requestId } : {}) })
  }
  function endAllSpectators(matchId: string, reason: 'finished' | 'unavailable'): void {
    for (const connectionId of [...spectatorsByMatch.get(matchId) ?? []]) endSpectator(connectionId, matchId, reason)
  }
  function deliverSpectator(connectionId: string, matchId: string, event?: SvaraLobbyServerMessage): void {
    const transport = connections.get(connectionId)
    if (!transport) { stopSpectating(connectionId); return }
    if (!runtime.hasMatch(matchId)) { endSpectator(connectionId, matchId, 'unavailable'); return }
    const access = spectatorAccess(transport, matchId)
    if (access !== 'ok') { endSpectator(connectionId, matchId, access === 'vip' ? 'vip_required' : 'forbidden'); return }
    const table = runtime.getPublicTable(matchId)
    if (table.phase !== 'in-progress') { endSpectator(connectionId, matchId, table.phase === 'finished' ? 'finished' : 'unavailable'); return }
    // Участник никога не наблюдава собствения си мач като зрител.
    if (table.players.some((p) => p.playerId === transport.profileId)) { endSpectator(connectionId, matchId, 'forbidden'); return }
    const snapshot = serializeSvaraSpectatorSnapshotForClient(runtime.getSpectatorSnapshot(matchId))
    deliver(transport, { type: 'svara_spectator_update', matchId, table: tableWithProfiles(table), snapshot })
    deliver(transport, lifecycle.timing(matchId))
    if (event) deliver(transport, event)
  }
  function publishSpectators(matchId: string, event?: SvaraLobbyServerMessage): void {
    for (const connectionId of [...spectatorsByMatch.get(matchId) ?? []]) {
      try { deliverSpectator(connectionId, matchId, event) } catch (cause) { deps.onError?.(cause); stopSpectating(connectionId) }
    }
  }

  // ── Подаръци в играта ─────────────────────────────────────────────────────
  /** Изпращач и получател: само в течащия мач (активен или „Липсва“); отпаднал/напуснал/бот — не. */
  const isGiftParticipantStatus = (status: string) => status === 'active' || status === 'absent'
  function releaseGiftImage(imageUrl: string): void {
    if (!imageUrl) return
    try { deps.gifts?.onImageReleased?.(imageUrl) } catch (cause) { deps.onError?.(cause) }
  }
  function currentGifts(matchId: string): SvaraActiveGift[] {
    const now = clock.now()
    return [...activeGifts.get(matchId)?.values() ?? []].map((entry) => entry.gift).filter((gift) => Date.parse(gift.expiresAt) > now)
  }
  /** Пресен изглед (reconnect, заявка за състоянието, начало на наблюдение): активните подаръци без полет. */
  function deliverActiveGifts(transport: Transport, matchId: string): void {
    const gifts = currentGifts(matchId)
    if (gifts.length > 0) deliver(transport, { type: 'svara_active_gifts', matchId, gifts })
  }
  function rememberGift(matchId: string, gift: SvaraActiveGift): void {
    const byRecipient = activeGifts.get(matchId) ?? new Map<string, { gift: SvaraActiveGift; cancel: () => void }>()
    const previous = byRecipient.get(gift.recipientProfileId)
    previous?.cancel()
    const cancel = clock.schedule(() => {
      const entries = activeGifts.get(matchId)
      if (entries?.get(gift.recipientProfileId)?.gift.transactionId !== gift.transactionId) return
      entries.delete(gift.recipientProfileId)
      if (entries.size === 0) activeGifts.delete(matchId)
      releaseGiftImage(gift.imageUrl)
    }, Math.max(0, Date.parse(gift.expiresAt) - clock.now()))
    byRecipient.set(gift.recipientProfileId, { gift, cancel })
    activeGifts.set(matchId, byRecipient)
    // Замененият подарък вече не е активна справка към своето изображение.
    if (previous && previous.gift.imageUrl !== gift.imageUrl) releaseGiftImage(previous.gift.imageUrl)
  }
  function clearMatchGifts(matchId: string): void {
    const entries = activeGifts.get(matchId)
    if (!entries) return
    activeGifts.delete(matchId)
    for (const { gift, cancel } of entries.values()) { cancel(); releaseGiftImage(gift.imageUrl) }
  }
  /** До участниците в мача (без напусналите) през всичките им живи връзки и до зрителите. */
  function publishGift(matchId: string, message: SvaraLobbyServerMessage): void {
    const table = runtime.getPublicTable(matchId)
    for (const transport of connections.values()) {
      const profileId = transport.profileId
      if (!profileId || transport.getSession()?.profile.profileId !== profileId) continue
      if (!table.players.some((p) => p.playerId === profileId && p.status !== 'exited')) continue
      deliver(transport, message)
    }
    for (const connectionId of spectatorsByMatch.get(matchId) ?? []) {
      const transport = connections.get(connectionId)
      if (transport) deliver(transport, message)
    }
  }

  // ── Етап 6: текстов и гласов чат (общите tableChatService / voiceChatService) ──
  // Lobby-то само съобщава авторитетните промени: седнал/станал в чакалнята,
  // старт, отпаднал/излязъл в мача, край. Гласът е за активните и „Липсва“;
  // отпадналите и излезлите го губят (сървърът прекратява сесията им);
  // зрители/външни нямат. Без глас на масата → само чатът.
  type CommunicationState = { voiceTableId: string | null; phase: 'waiting' | 'in_game'; members: Set<string>; expired: boolean }
  const communication = new Map<string, CommunicationState>()
  function voiceCall(action: (voice: SvaraVoiceHooks) => void): void {
    if (!deps.voice) return
    try { action(deps.voice) } catch (cause) { deps.onError?.(cause) }
  }
  function endTableChat(matchId: string): void {
    try { deps.onTableChatEnded?.(matchId) } catch (cause) { deps.onError?.(cause) }
  }
  /** Участниците с право на глас: активни и „Липсва“ (без тестовите ботове). */
  function voiceMembers(table: SvaraPublicTable): Set<string> {
    return new Set(table.players.filter((p) => (p.status === 'active' || p.status === 'absent') && !testBots?.isBot(p.playerId)).map((p) => p.playerId))
  }
  function voiceTableIdOf(matchId: string): string | null {
    try { return runtime.getVoiceTableId(matchId) } catch (cause) { deps.onError?.(cause); return null }
  }
  /** Начално състояние без събития (нова маса или възстановяване след рестарт). */
  function seedCommunication(matchId: string): void {
    if (!runtime.hasMatch(matchId) || communication.has(matchId)) return
    const table = runtime.getPublicTable(matchId)
    if (table.phase !== 'lobby' && table.phase !== 'in-progress') return
    communication.set(matchId, { voiceTableId: voiceTableIdOf(matchId), phase: table.phase === 'lobby' ? 'waiting' : 'in_game', members: voiceMembers(table), expired: false })
  }
  function syncCommunication(matchId: string): void {
    const state = communication.get(matchId)
    if (!state) return
    if (!runtime.hasMatch(matchId)) {
      communication.delete(matchId)
      const voiceTableId = state.voiceTableId
      if (voiceTableId) voiceCall((voice) => state.phase === 'waiting' ? voice.waitingEnded(voiceTableId, 'waiting_room_closed') : voice.matchRemoved(voiceTableId))
      endTableChat(matchId)
      return
    }
    const table = runtime.getPublicTable(matchId)
    const voiceTableId = state.voiceTableId
    if (table.phase === 'lobby' || table.phase === 'in-progress') {
      const next = voiceMembers(table)
      // Сядане/ставане в чакалнята (вкл. последното сядане, което стартира мача).
      if (voiceTableId && state.phase === 'waiting') {
        for (const id of next) if (!state.members.has(id)) voiceCall((voice) => voice.memberSeated(voiceTableId, id))
      }
      if (table.phase === 'in-progress' && state.phase === 'waiting') {
        state.phase = 'in_game'
        // Същата гласова маса продължава в мача (без второ резервиране).
        if (voiceTableId) voiceCall((voice) => voice.matchStarted(voiceTableId, matchId))
        // Текстовият чат е само в чакалнята — историята приключва със старта.
        endTableChat(matchId)
      }
      // Ставане в чакалнята; отпадане/изход в мача → правото на глас се губи.
      if (voiceTableId) {
        for (const id of state.members) {
          if (!next.has(id)) voiceCall((voice) => voice.memberRemoved(voiceTableId, id, state.phase === 'waiting' ? 'left_waiting_room' : 'permanently_left'))
        }
      }
      state.members = next
      return
    }
    // Край: закрита чакаща маса или приключил/прекратен мач.
    communication.delete(matchId)
    if (voiceTableId) {
      voiceCall((voice) => state.phase === 'waiting'
        ? voice.waitingEnded(voiceTableId, state.expired ? 'waiting_room_expired' : 'waiting_room_closed')
        : voice.matchRemoved(voiceTableId))
    }
    // Закрита чакаща маса → край на чата (започналият мач го е приключил при старта).
    if (state.phase === 'waiting') endTableChat(matchId)
  }
  /** Гласовата маса за ТОЗИ зрител — само участник с право на глас (активен/„Липсва“). */
  function viewerVoiceTableId(table: SvaraPublicTable, viewerId: string | null): string | null {
    if (!table.voiceChat || viewerId === null || (table.phase !== 'lobby' && table.phase !== 'in-progress')) return null
    const player = table.players.find((p) => p.playerId === viewerId)
    if (!player || (player.status !== 'active' && player.status !== 'absent')) return null
    return voiceTableIdOf(table.matchId)
  }
  function describeVoiceSpeak(voiceTableId: string, profileId: string) {
    if (!deps.voice?.describeSpeak) return null
    try { return deps.voice.describeSpeak(voiceTableId, profileId) } catch (cause) { deps.onError?.(cause); return null }
  }
  /** Живата връзка на профила (една на профил — displaceProfileConnections затваря по-старите). */
  function liveConnectionIdOf(profileId: string): string | null {
    let found: string | null = null
    for (const [connectionId, transport] of connections) {
      if (transport.profileId !== profileId) continue
      try { if (transport.getSession()?.profile.profileId === profileId) found = connectionId } catch (cause) { deps.onError?.(cause) }
    }
    return found
  }
  /**
   * Текстовият чат е САМО в чакалнята: чакащата маса, на която профилът седи.
   * След старта (и в приключил мач) няма текстов чат — остава само гласът;
   * сървърът отказва (not_member), без да разчита на клиента.
   */
  function chatTableOf(profileId: string): string | null {
    return publicTables().find((table) => table.phase === 'lobby' && table.players.some((p) => p.playerId === profileId && p.status !== 'exited'))?.matchId ?? null
  }
  function chatTableForConnection(connectionId: string): { matchId: string; profileId: string } | null {
    const transport = connections.get(connectionId)
    if (!transport?.profileId || stopped || recoveryState !== 'ready') return null
    const session = transport.getSession()
    if (session?.profile.profileId !== transport.profileId) return null
    const matchId = chatTableOf(transport.profileId)
    return matchId ? { matchId, profileId: transport.profileId } : null
  }

  /** Етап 3А: изгледът на масата за общите покани — само от авторитетното състояние. */
  function inviteTableView(matchId: string) {
    if (stopped || recoveryState !== 'ready' || !runtime.hasMatch(matchId)) return null
    try {
      const table = runtime.getPublicTable(matchId)
      const access = runtime.getTableAccess(matchId)
      const removed = new Set(runtime.getRemovedProfileIds(matchId))
      return {
        tableId: matchId,
        locked: access !== null,
        waiting: table.phase === 'lobby',
        seatedProfileIds: table.players.filter((p) => p.status !== 'exited').map((p) => p.playerId),
        // Отстраненият няма право за сядане и не се кани отново (дори да е бил в списъка преди това).
        authorizedProfileIds: (access?.authorizedProfileIds ?? []).filter((id) => removed?.has(id) !== true),
        freeSeats: Math.max(0, table.capacity - table.players.length),
        ...(removed.size > 0 ? { removedProfileIds: [...removed] } : {}),
      }
    } catch (cause) { deps.onError?.(cause); return null }
  }

  function progress(matchId: string) {
    if (stopped) return
    try { lifecycle.sync(matchId) } catch (cause) {
      // A participant command already committed must never be reported rejected
      // because a subsequent system transition failed. Preserve state for audit.
      deps.onError?.(cause)
    }
  }

  return {
    /** Етап 3В.2: за формата „Създай игра“ (HTTP). */
    creationPrize: { paid: paidMode, prizeFor, entryFees: creationEntryFees },
    getRecoveryState: () => recoveryState,
    /** Synchronous startup barrier; call only after the other games' commitments are restored. */
    initializeRecovery(): SvaraRecoveryState {
      if (recoveryAttempted || recoveryState !== 'initialization' || stopped) return recoveryState
      recoveryAttempted = true
      try {
        const snapshots = deps.persistence!.loadActiveMatches()
        for (const snapshot of snapshots) for (const playerId of snapshot.state.seats) {
          if (['active', 'absent'].includes(snapshot.state.status[playerId]!) && deps.hasOtherGameCommitment(playerId, 'recovery')) {
            throw new SvaraPersistenceError('commitment-conflict')
          }
        }
        runtime.restoreMatchesForServer(snapshots)
        // Етап 4: вече записаните напускания не се повтарят в дневника на оператора след рестарт.
        for (const snapshot of snapshots) {
          if (snapshot.state.rulesVersion !== 2) continue
          loggedDepartures.set(snapshot.matchId, snapshot.state.departures?.length ?? 0)
          if (snapshot.state.phase === 'finished') botSummaryLogged.add(snapshot.matchId)
        }
        // Every state and admission guard is now installed. Real Node callbacks
        // cannot run during this synchronous barrier. A failed expiry stops all
        // schedules; committed preceding transitions remain durable for next boot.
        for (const matchId of runtime.listMatchIds()) lifecycle.sync(matchId)
        recoveryState = 'ready'
        // Етап 3В.2: удържани входове на мачове, които не са започнали /
        // приключили по време на престоя → връщане / уреждане (идемпотентно).
        if (paidEconomy && deps.persistence) {
          const persistence = deps.persistence
          const report = reconcileSvaraPaidMatches(paidEconomy, (matchId) => {
            try {
              const stored = persistence.load(matchId)
              return stored ? { kind: 'state', phase: stored.state.phase, winnerId: stored.state.winnerId, winnerControlledByBot: stored.state.decidedWinner?.byBot === true } : { kind: 'missing' }
            } catch { return { kind: 'unreadable' } }
          })
          if (report.refunded.length + report.settled.length + report.unrecoverable.length + report.failed.length > 0) {
            deps.onError?.(new Error(`[svara-paid] boot reconcile ${JSON.stringify(report)}`))
          }
          // Кампании: изплатените при старта (приключили по време на престоя).
          if (deps.onPaidMatchSettled) {
            for (const settled of report.settled) {
              if (settled.status !== 'paid') continue
              try { deps.onPaidMatchSettled(settled.matchId) } catch (cause) { deps.onError?.(cause) }
            }
          }
        }
        recoverRecentProgression()
        // Етап 3Б: чакащите маси със срок — изтекъл → закриване сега; иначе —
        // таймер за оставащото време (без нови минути). Грешка при една маса не
        // спира възстановяването: заявките към нея проверяват срока отново.
        for (const matchId of runtime.listMatchIds()) {
          try { if (!expireWaitingIfDue(matchId)) scheduleWaitingExpiry(matchId) } catch (cause) { deps.onError?.(cause) }
        }
        // ВРЕМЕННО — тестови ботове: възстановените мачове продължават след рестарт.
        for (const matchId of runtime.listMatchIds()) testBots?.onMatchChanged(matchId)
        // Мач, приключил още при възстановяването (напр. изтекло чакане → all-absent).
        for (const matchId of runtime.listMatchIds()) scheduleFinishedRelease(matchId)
        // Етап 6: гласът/чатът на възстановените маси — без събития (общата
        // услуга ги сверява при своя boot чрез listVoiceRestoredTables).
        for (const matchId of runtime.listMatchIds()) seedCommunication(matchId)
      } catch (cause) {
        lifecycle.shutdown()
        const safe = cause instanceof SvaraPersistenceError ? cause : new SvaraPersistenceError('recovery-failed')
        recoveryState = safe.code === 'schema-missing' && !isSvaraTestFeatureEnabled() ? 'disabled' : 'failed'
        if (recoveryState === 'failed') deps.onError?.(safe)
      }
      return recoveryState
    },
    attachConnection(connectionId: string, transport: Transport) { connections.set(connectionId, transport) },
    /** Има ли връзката право да вижда масите на „Свара“ (същата проверка като за списъка) — за общите известия. */
    canConnectionAccess(connectionId: string): boolean {
      const transport = connections.get(connectionId)
      if (!transport || stopped || recoveryState !== 'ready') return false
      const session = transport.getSession()
      return session?.profile.profileId === transport.profileId && evaluateSvaraAccess(session).allowed
    },
    reconnect(connectionId: string) {
      const transport = connections.get(connectionId)
      const link = (matchId: string | null, result: 'snapshot_sent' | 'not_delivered', reason?: SvaraLinkEvent['reason']) => {
        if (!deps.onLink) return
        try {
          const table = matchId && runtime.hasMatch(matchId) ? runtime.getPublicTable(matchId) : null
          if (table?.phase === 'lobby') return // чакаща маса — не е мач
          deps.onLink({
            evt: 'reconnect', connectionId, profileId: transport?.profileId ?? null, matchId, result,
            ...(reason ? { reason } : {}), ...(table ? { phase: table.phase } : {}),
          })
        } catch { /* диагностиката никога не стига до мача */ }
      }
      if (!transport || stopped || recoveryState !== 'ready') return
      const session = transport.getSession()
      const access = evaluateSvaraAccess(session)
      if (session?.profile.profileId !== transport.profileId || !transport.profileId) return
      if (!access.allowed && !(access.reason === 'forbidden_role' && isContinuingParticipant(transport.profileId))) return
      const table = findCommitment(transport.profileId) ?? finishedView(transport.profileId)
      if (!table || !runtime.hasMatch(table.matchId)) { if (table?.matchId) link(table.matchId, 'not_delivered', 'no_match'); return }
      // Етап 3Б: изтекла чакаща маса се закрива преди възстановяването на изгледа.
      try { if (expireWaitingIfDue(table.matchId)) { link(table.matchId, 'not_delivered', 'expired'); return } } catch (cause) { deps.onError?.(cause) }
      progress(table.matchId)
      if (runtime.getPublicTable(table.matchId).players.some((p) => p.playerId === transport.profileId && p.status !== 'exited')) {
        snapshot(transport, table.matchId, transport.profileId)
        deliverSpectatorViewers(transport, table.matchId)
        deliverActiveGifts(transport, table.matchId)
        link(table.matchId, 'snapshot_sent')
      } else {
        link(table.matchId, 'not_delivered', 'exited')
      }
    },
    // Disconnect is NOT leave/exit: no runtime command and no membership change.
    disconnect(connectionId: string) {
      // Диагностика (само наблюдение): само връзка, която е имала изглед на маса — O(1), без обхождане на масите.
      if (deps.onLink) {
        try {
          const transport = connections.get(connectionId)
          const matchId = transport ? currentViews.get(transport) ?? null : null
          if (transport && matchId) {
            const table = runtime.hasMatch(matchId) ? runtime.getPublicTable(matchId) : null
            if (table?.phase === 'lobby') { /* чакаща маса — не е мач */ } else deps.onLink({ evt: 'disconnect', connectionId, profileId: transport.profileId ?? null, matchId, ...(table ? { phase: table.phase } : {}) })
          }
        } catch { /* диагностиката никога не стига до мача */ }
      }
      connections.delete(connectionId); subscribers.delete(connectionId); waitingCountSubscribers.delete(connectionId); stopSpectating(connectionId)
    },
    /**
     * Етап 6Б6Б — възстановен достъп (публичният достъп или ролята): актуалното
     * състояние към вече абонираните връзки според режима им (пълен списък или
     * брояч), дори без промяна на масите — докато нямаха достъп, публикуванията
     * ги пропускаха. Обхват: { profileIds } — само връзките на тези профили (без
     * сесия за останалите); { gainedByPublicAccess } — само абонатите, чиято роля
     * сама по себе си не дава достъп. Сесията на живо и достъпът се проверяват
     * непосредствено преди доставката; без достъп/с невалидна сесия — нищо.
     */
    resyncSubscribers(scope: { profileIds: ReadonlySet<string> } | { gainedByPublicAccess: true }) {
      if (stopped || recoveryState !== 'ready') return
      let tables: SvaraPublicTable[] | null = null
      let finished: SvaraFinishedMatch[] | undefined
      const outerMemo = presentationMemo
      presentationMemo = createPresentationMemo()
      try {
        for (const [connectionId, transport] of connections) {
          const full = subscribers.has(connectionId)
          if (!full && !waitingCountSubscribers.has(connectionId)) continue
          if (transport.profileId === null) continue
          if ('profileIds' in scope && !scope.profileIds.has(transport.profileId)) continue
          const session = transport.getSession()
          if (!session?.profile.profileId || session.profile.profileId !== transport.profileId) continue
          if ('gainedByPublicAccess' in scope && isSvaraAllowedRole(session.account.role)) continue
          if (!evaluateSvaraAccess(session).allowed) continue
          if (full) {
            deliver(transport, { type: 'svara_tables_list', tables: tablesFor(transport.profileId), finished: (finished ??= finishedList()) })
          } else {
            const count = waitingTablesCount(tables ??= publicTables())
            waitingCountSubscribers.set(connectionId, count)
            deliver(transport, { type: 'svara_waiting_tables_count', count })
          }
        }
      } catch (cause) { deps.onError?.(cause) } finally {
        presentationMemo = outerMemo
      }
    },
    /**
     * Периодична проверка (index.ts): изтекъл/отнет VIP или отпаднал достъп →
     * край на наблюдението и без промяна на масата (сигурно и при мач без ходове).
     */
    revalidateSpectators() {
      for (const [connectionId, matchId] of [...spectatingByConnection]) {
        try {
          const transport = connections.get(connectionId)
          if (!transport) { stopSpectating(connectionId); continue }
          if (!runtime.hasMatch(matchId)) { endSpectator(connectionId, matchId, 'unavailable'); continue }
          const access = spectatorAccess(transport, matchId)
          if (access !== 'ok') endSpectator(connectionId, matchId, access === 'vip' ? 'vip_required' : 'forbidden')
        } catch (cause) { deps.onError?.(cause); stopSpectating(connectionId) }
      }
    },
    shutdown() {
      stopped = true
      spectatorsByMatch.clear()
      spectatingByConnection.clear()
      lifecycle.shutdown()
      testBots?.shutdown() // ВРЕМЕННО — тестови ботове
      for (const cancel of finishedReleases.values()) cancel()
      finishedReleases.clear()
      for (const cancel of progressionRetries.values()) cancel()
      progressionRetries.clear()
      for (const cancel of waitingExpiries.values()) cancel()
      waitingExpiries.clear()
      finishedDismissals.clear()
      // Подаръците са само в паметта; изтритите изображения се довършват при следващия старт.
      for (const entries of activeGifts.values()) for (const { cancel } of entries.values()) cancel()
      activeGifts.clear()
    },
    /**
     * Активен ли е подарък в Свара с това изображение (за финализирането на
     * изтрит подарък в index.ts — като активните подаръци в Белот и „Човече“).
     */
    isGiftImageActive(imageUrl: string): boolean {
      const now = clock.now()
      for (const entries of activeGifts.values()) {
        for (const { gift } of entries.values()) if (gift.imageUrl === imageUrl && Date.parse(gift.expiresAt) > now) return true
      }
      return false
    },
    findCommitment,
    /** Напускане по профил без връзка (Етап 1 на docs/tournament-priority.md) — не е свързано с тригер. */
    leaveForProfile: leaveTableForProfile,
    createCommitmentLookup,
    isContinuingParticipant,
    /**
     * Етап 7Б: админ изглед (САМО ЗА ЧЕТЕНЕ) на мачовете с траен технически отказ. Идентификатори, броячи и публични факти —
     * без карти, чипове на играчи, семе или съдържание на записа. Не променя нищо и не решава вместо играта.
     */
    getStuckMatches(): SvaraStuckAdminView[] {
      const out: SvaraStuckAdminView[] = []
      for (const info of lifecycle.stuckMatches()) {
        let facts: Omit<SvaraStuckAdminView, keyof SvaraStuckInfo> = { phase: null, rulesVersion: 1, revision: null, roundKind: null, toActId: null, botControlled: [], botTurnPlayerId: null, paused: false, deadlines: [] }
        try {
          if (runtime.hasMatch(info.matchId)) {
            facts = runtime.readStateForServer(info.matchId, (state) => ({
              phase: state.phase, rulesVersion: state.rulesVersion === 2 ? 2 : 1, revision: runtime.getMatchRevision(info.matchId),
              roundKind: state.round?.kind ?? null,
              toActId: state.round && (state.round.kind === 'ordinary' || state.round.kind === 'svara') ? state.round.betting.toAct ?? null : null,
              botControlled: [...(state.botControlled ?? [])], botTurnPlayerId: state.botTurn?.playerId ?? null, paused: !!state.pause,
              deadlines: lifecycle.exportDeadlines(info.matchId).map((d) => ({ kind: d.kind, deadlineAt: d.deadlineAt, playerId: d.playerId })),
            }))
          }
        } catch { /* диагностика: непълните факти не пречат на списъка */ }
        out.push({ ...info, ...facts })
      }
      return out
    },
    // ── Етап 6: адаптерите на общия текстов и гласов чат (index.ts) ──
    /** Текстовият чат: масата на връзката и получателите (живите връзки на участниците в същата маса). */
    findChatMembership(connectionId: string): { tableId: string; member: { profileId: string; displayName: string }; recipientConnectionIds: string[] } | null {
      try {
        const own = chatTableForConnection(connectionId)
        if (!own) return null
        // Само връзките на участниците в тази маса (не всички връзки на сървъра).
        const seated = new Set(runtime.getPublicTable(own.matchId).players.filter((p) => p.status !== 'exited').map((p) => p.playerId))
        const recipientConnectionIds: string[] = []
        for (const [id, transport] of connections) {
          if (transport.profileId !== null && seated.has(transport.profileId) && chatTableForConnection(id)?.matchId === own.matchId) recipientConnectionIds.push(id)
        }
        const displayName = presentPlayer(own.profileId).displayName ?? 'Играч'
        return { tableId: own.matchId, member: { profileId: own.profileId, displayName }, recipientConnectionIds }
      } catch (cause) { deps.onError?.(cause); return null }
    },
    /** Гласът: мястото на профила спрямо гласовата маса (чакалнята и мачът са със същия id). */
    resolveVoiceSeat(profileId: string, table: { voiceTableId: string; phase: string; privateRoomId: string | null; serverRoomId: string | null }): SvaraVoiceSeat {
      try {
        if (stopped || recoveryState !== 'ready') return { relation: 'none' }
        const matchId = table.phase === 'waiting' ? table.privateRoomId : table.serverRoomId
        if (!matchId || !runtime.hasMatch(matchId) || runtime.getVoiceTableId(matchId) !== table.voiceTableId) return { relation: 'none' }
        const current = runtime.getPublicTable(matchId)
        if (current.phase !== 'lobby' && current.phase !== 'in-progress') return { relation: 'none' }
        const player = current.players.find((p) => p.playerId === profileId)
        if (!player || testBots?.isBot(profileId)) return { relation: 'none' }
        if (player.status !== 'active' && player.status !== 'absent') return { relation: 'player', permanentlyLeft: true, seatConnectionId: null }
        return { relation: 'player', permanentlyLeft: false, seatConnectionId: liveConnectionIdOf(profileId) }
      } catch (cause) { deps.onError?.(cause); return { relation: 'none' } }
    },
    /** Гласът след рестарт: чакащите и текущите маси с глас и активните им участници. */
    listVoiceRestoredTables(): Array<{ phase: 'waiting' | 'in_game'; roomId: string; voiceTableId: string; activeProfileIds: string[] }> {
      if (stopped || recoveryState !== 'ready') return []
      return runtime.listMatchIds().flatMap((matchId) => {
        const voiceTableId = voiceTableIdOf(matchId)
        if (!voiceTableId) return []
        const table = runtime.getPublicTable(matchId)
        if (table.phase !== 'lobby' && table.phase !== 'in-progress') return []
        return [{ phase: table.phase === 'lobby' ? 'waiting' as const : 'in_game' as const, roomId: matchId, voiceTableId, activeProfileIds: [...voiceMembers(table)] }]
      })
    },
    // ── Етап 3А: заключени маси и покани (адаптерът на tableInviteService в index.ts) ──
    /** Чакащата/текущата маса по id за поканите; null — няма такава (или Свара не е готова). */
    getInviteTable: inviteTableView,
    /** Етап 5: всички маси (изгледи за поканите) — за правата за сядане на питащия профил. */
    listInviteTables() {
      if (stopped || recoveryState !== 'ready') return []
      return runtime.listMatchIds().flatMap((matchId) => {
        const view = inviteTableView(matchId)
        return view === null ? [] : [view]
      })
    },
    /** Масата, на която профилът седи през тази връзка (с достъп до Свара), за поканилия. */
    getInviteTableForMember(connectionId: string, profileId: string) {
      const transport = connections.get(connectionId)
      if (!transport || transport.profileId !== profileId || stopped || recoveryState !== 'ready') return null
      const session = transport.getSession()
      if (session?.profile.profileId !== profileId || !evaluateSvaraAccess(session).allowed) return null
      const commitment = findCommitment(profileId)
      if (!commitment || !commitment.matchId || !runtime.hasMatch(commitment.matchId)) return null
      return inviteTableView(commitment.matchId)
    },
    /** Приета покана → право за сядане (записва се в чакащата маса, оцелява рестарт). */
    authorizeTableInvitee(matchId: string, profileId: string): boolean {
      if (stopped || recoveryState !== 'ready' || !runtime.hasMatch(matchId)) return false
      if (isRemovedFromTable(matchId, profileId)) return false // отстранен от създателя — без право за сядане
      try { return runtime.authorizeTablePlayer(matchId, profileId) } catch (cause) { deps.onError?.(cause); return false }
    },
    /** Има ли профилът (по роля, без сесия) достъп до Свара — поканата не заобикаля ограничения достъп. */
    canProfileAccess(profileId: string): boolean {
      if (testBots?.isBot(profileId)) return false // ВРЕМЕННО — ботовете не се канят
      return profileMayStartMatch(profileId)
    },
    handle(connectionId: string, input: SvaraLobbyClientMessage, shuttingDown = false) {
      const transport = connections.get(connectionId)
      if (!transport) return
      const session = transport.getSession()
      const decision = evaluateSvaraAccess(session)
      const requestId = 'requestId' in input && typeof input.requestId === 'string' && input.requestId.trim() && input.requestId.length <= 64 ? input.requestId : undefined
      const isGameplay = input.type === 'submit_svara_command'
      const commandId = isGameplay && typeof input.commandId === 'string' && input.commandId.trim() && input.commandId.length <= 64 ? input.commandId : undefined
      const reject = (code: SvaraLobbyErrorCode) => error(transport, code, requestId, isGameplay, commandId)
      const continuing = !decision.allowed && decision.reason === 'forbidden_role' && recoveryState === 'ready'
        && !!transport.profileId && session?.profile.profileId === transport.profileId && mayContinueOwnMatch(transport.profileId, input)
      if (!decision.allowed && !continuing) { reject(decision.reason); return }
      if (session?.profile.profileId !== transport.profileId) { reject('unauthenticated'); return }
      if (shuttingDown || stopped || recoveryState !== 'ready') { reject('server_unavailable'); return }
      // Defense in depth for direct callers as well as the network parser.
      const message = parseSvaraLobbyMessage(input)
      if (!message) { reject('invalid_input'); return }
      const playerId = session!.profile.profileId!
      try {
        // Expire due work before a command/read/reconnect, even if its Node
        // timer callback has not been dispatched. Admission stays synchronous.
        if ('matchId' in message && runtime.hasMatch(message.matchId)) lifecycle.sync(message.matchId)
        // Етап 3Б: срокът за изчакване печели — проверява се синхронно преди
        // заявката (закъснял таймер не позволява сядане/старт след срока).
        if ('matchId' in message && expireWaitingIfDue(message.matchId)) {
          if (message.type === 'leave_svara_table') {
            currentViews.delete(transport)
            deliver(transport, { type: 'svara_table_left', matchId: message.matchId, requestId })
            return
          }
          if (message.type === 'join_svara_table' || message.type === 'start_svara_table' || message.type === 'fill_svara_table_with_bots') {
            error(transport, 'table_expired', requestId); return
          }
        }
        // Наблюдение: достъп до „Свара“ (сървърна проверка), заключена маса —
        // само с право за сядане; само започнал мач, в който профилът НЕ е
        // участник. Нищо в мача не се променя.
        if (message.type === 'unwatch_svara_table') {
          endSpectator(connectionId, message.matchId, 'left', requestId)
          return
        }
        if (message.type === 'watch_svara_table') {
          if (!runtime.hasMatch(message.matchId)) { reject('match_not_found'); return }
          const access = spectatorAccess(transport, message.matchId)
          if (access === 'locked') { reject('table_locked'); return }
          if (access === 'vip') { reject('vip_required'); return }
          if (access !== 'ok') { reject('forbidden_role'); return }
          const watched = runtime.getPublicTable(message.matchId)
          if (watched.phase !== 'in-progress') { reject('wrong_phase'); return }
          if (watched.players.some((p) => p.playerId === playerId)) { reject('not_allowed'); return }
          stopSpectating(connectionId)
          spectatingByConnection.set(connectionId, message.matchId)
          const watchers = spectatorsByMatch.get(message.matchId) ?? new Set<string>()
          watchers.add(connectionId)
          spectatorsByMatch.set(message.matchId, watchers)
          deliverSpectator(connectionId, message.matchId)
          deliverActiveGifts(transport, message.matchId)
          publishSpectatorViewers(message.matchId)
          return
        }
        // Подарък в играта (като „Не се сърди човече“): само участник в течащия
        // мач към друг участник в течащия мач; зрителите не подаряват. Всеки
        // отказ отговаря със svara_gift_send_result за СЪЩИЯ requestId, за да
        // освободи прозореца за избор. Плащането — само общата услуга.
        if (message.type === 'send_svara_gift') {
          const giftResult = (result: Omit<Extract<SvaraLobbyServerMessage, { type: 'svara_gift_send_result' }>, 'type' | 'matchId' | 'requestId'>) =>
            deliver(transport, { type: 'svara_gift_send_result', matchId: message.matchId, requestId: message.requestId, ...result })
          if (!deps.gifts) { giftResult({ ok: false, message: 'Подаряването временно не е налично.' }); return }
          if (!runtime.hasMatch(message.matchId)) { giftResult({ ok: false, message: 'Масата не съществува.' }); return }
          const giftTable = runtime.getPublicTable(message.matchId)
          if (giftTable.phase !== 'in-progress') { giftResult({ ok: false, message: 'Играта вече е приключила.' }); return }
          const sender = giftTable.players.find((p) => p.playerId === playerId)
          if (!sender || !isGiftParticipantStatus(sender.status)) { giftResult({ ok: false, message: 'Не участваш в тази игра.' }); return }
          if (message.recipientProfileId === playerId) { giftResult({ ok: false, message: 'Не можеш да си изпратиш подарък сам на себе си.' }); return }
          const recipient = giftTable.players.find((p) => p.playerId === message.recipientProfileId)
          if (!recipient || !isGiftParticipantStatus(recipient.status) || testBots?.isBot(recipient.playerId)) {
            giftResult({ ok: false, message: 'Играчът вече не е на масата.' }); return
          }
          let outcome: SvaraGiftSendOutcome
          try {
            outcome = deps.gifts.send({ senderProfileId: playerId, recipientProfileId: recipient.playerId, giftItemId: message.giftItemId, requestId: message.requestId, matchId: message.matchId })
          } catch (cause) {
            deps.onError?.(cause)
            giftResult({ ok: false, message: 'Подаряването временно не е налично.' }); return
          }
          if (!outcome.ok) { giftResult({ ok: false, message: outcome.message, ...(outcome.code ? { code: outcome.code } : {}) }); return }
          // Идемпотентен повтор (същият requestId) — успех без втори полет/запис.
          if (!outcome.isReplay) {
            const now = clock.now()
            const gift: SvaraActiveGift = {
              transactionId: outcome.transactionId, giftItemId: outcome.giftItemId, giftName: outcome.giftName, imageUrl: outcome.imageUrl,
              senderProfileId: playerId, senderDisplayName: presentPlayer(playerId).displayName ?? 'Играч',
              recipientProfileId: recipient.playerId, sentAt: new Date(now).toISOString(), expiresAt: new Date(now + SVARA_GIFT_OVERLAY_DURATION_MS).toISOString(),
            }
            rememberGift(message.matchId, gift)
            publishGift(message.matchId, { type: 'svara_gift_sent', matchId: message.matchId, ...gift })
          }
          giftResult({ ok: true, transactionId: outcome.transactionId, chargedPrice: outcome.chargedPrice, isReplay: outcome.isReplay,
            ...(outcome.senderBalanceAfter !== null ? { senderBalanceAfter: outcome.senderBalanceAfter } : {}) })
          return
        }
        if (message.type === 'submit_svara_command') {
          const refuse = (code: SvaraLobbyErrorCode) => { reject(code); afterRejectedCommand(transport, playerId, message.matchId, message.commandId, message.expectedRevision, code) }
          if (!runtime.hasMatch(message.matchId)) { refuse('match_not_found'); return }
          const before = runtime.getPublicTable(message.matchId)
          if (!before.players.some((p) => p.playerId === playerId)) { refuse('not_a_participant'); return }
          // ВРЕМЕННО — тестови ботове: същото незабавно прекратяване и за изрична
          // игрова команда „exit“ (само при актуален revision; иначе нормален отказ).
          const abortBotMatch = message.command.type === 'exit' && !!testBots && runtime.getMatchRevision(message.matchId) === message.expectedRevision
            && isLastHumanLeavingTestBotMatch(runtime, message.matchId, playerId, testBots.isBot)
          if (abortBotMatch) exitAndAbortTestBotMatch(runtime, message.matchId, playerId, message.commandId, testBots!.isBot)
          const result = abortBotMatch
            ? { type: 'svara_command_result' as const, matchId: message.matchId, commandId: message.commandId, status: 'applied' as const,
                revision: runtime.getMatchRevision(message.matchId), phase: runtime.getPublicTable(message.matchId).phase }
            : commands.execute({ playerId }, message)
          lifecycle.refresh(message.matchId)
          deliver(transport, result)
          if (result.status === 'duplicate') {
            if (before.players.some((p) => p.playerId === playerId && p.status !== 'exited')) snapshot(transport, message.matchId, playerId)
            return
          }
          const after = runtime.getPublicTable(message.matchId)
          publish(message.matchId, before.players.map((p) => p.playerId), JSON.stringify(before) !== JSON.stringify(after),
            abortBotMatch ? undefined : lookedEvent(message.matchId, playerId, message.command))
          progress(message.matchId)
          return
        }
        if (message.type === 'request_svara_tables_list') {
          waitingCountSubscribers.delete(connectionId)
          subscribers.add(connectionId)
          deliver(transport, { type: 'svara_tables_list', tables: tablesFor(playerId), finished: finishedList() })
          return
        }
        // Етап 6Б6Б: само броячът (значката) — без пълния списък и без „Приключили“.
        // Връзката излиза от режима „пълен списък“ и получава текущия брой веднага.
        if (message.type === 'subscribe_svara_waiting_tables_count') {
          subscribers.delete(connectionId)
          const count = waitingTablesCount(publicTables())
          waitingCountSubscribers.set(connectionId, count)
          deliver(transport, { type: 'svara_waiting_tables_count', count })
          return
        }
        if (message.type === 'fill_svara_table_with_bots') {
          // ВРЕМЕННО — тестови ботове. Правото се проверява тук (флаг + admin +
          // създател + чакаща маса), не от видимостта на бутона.
          if (!testBots?.isEnabled()) { reject('feature_disabled'); return }
          if (paidMode) { reject('not_allowed'); return } // Етап 3В.2: платените маси са само с хора
          if (session!.account.role !== 'admin') { reject('forbidden_role'); return }
          if (!runtime.hasMatch(message.matchId)) { reject('match_not_found'); return }
          const before = runtime.getPublicTable(message.matchId)
          if (before.creatorId !== playerId || !before.players.some((p) => p.playerId === playerId)) { reject('not_allowed'); return }
          if (before.phase !== 'lobby') { reject('wrong_phase'); return }
          const free = before.capacity - before.players.length
          if (free <= 0) { reject('table_full'); return }
          // Същата участническа команда като при човек; при „При запълване“
          // последното сядане стартира мача от самия engine.
          for (const botId of testBots.createBotIds(before.players.map((p) => p.playerId), free)) {
            runtime.executeParticipantCommand(message.matchId, { playerId: botId }, message.requestId, { type: 'join-seat' })
          }
          lifecycle.refresh(message.matchId)
          deliver(transport, { type: 'svara_table_updated', table: runtime.getPublicTable(message.matchId), requestId })
          publish(message.matchId, before.players.map((p) => p.playerId))
          progress(message.matchId)
          return
        }
        if (message.type === 'create_svara_table' || message.type === 'join_svara_table') {
          if (deps.hasOtherGameCommitment(playerId)) { error(transport, 'other_game_commitment', requestId); return }
          const commitment = findCommitment(playerId)
          if (commitment) {
            error(transport, message.type === 'join_svara_table' && commitment.matchId === message.matchId ? 'already_seated' : 'svara_commitment', requestId)
            return
          }
        }
        if (message.type === 'create_svara_table') {
          // Етап 3В.2: платен режим → само вход от активната конфигурация с точна награда.
          if (paidMode && prizeFor(message.entryFee, message.capacity) === null) { error(transport, 'paid_unavailable', requestId); return }
          // Етап 4В: само активен вход от конфигурацията в базата (не твърдо зададен списък).
          if (!creationEntryFees().includes(message.entryFee)) { error(transport, deps.svaraConfig === 'unavailable' ? 'server_unavailable' : 'invalid_input', requestId); return }
          const balanceRefusal = entryBalanceRefusal(playerId, message.entryFee)
          if (balanceRefusal) { error(transport, balanceRefusal, requestId); return }
          // Етап 6: гласовата маса се резервира АТОМАРНО преди масата (общият
          // лимит и правата — в voiceChatService). Не може → масата НЕ се създава;
          // клиентът може да я създаде без глас (както в Белот).
          let voiceTableId: string | undefined
          if (message.voiceEnabled === true) {
            let reservation: ReturnType<SvaraVoiceHooks['reserve']>
            try {
              reservation = deps.voice ? deps.voice.reserve(playerId) : { ok: false, message: 'Гласовият чат не е достъпен за тази игра.' }
            } catch (cause) {
              deps.onError?.(cause)
              reservation = { ok: false, message: 'Гласовият чат временно не е наличен. Можете да създадете масата без гласов чат.' }
            }
            if (!reservation.ok) {
              deliver(transport, { type: 'svara_lobby_error', code: 'voice_unavailable', message: reservation.message, ...(requestId ? { requestId } : {}) })
              return
            }
            voiceTableId = reservation.voiceTableId
          }
          const matchId = randomUUID()
          let anteIncreaseIntervalMs: number | undefined
          try { anteIncreaseIntervalMs = deps.getAnteIncreaseIntervalMs?.() } catch (cause) { deps.onError?.(cause) }
          try {
            runtime.registerMatch({ matchId, creator: { playerId }, capacity: message.capacity, entryFee: message.entryFee, entryPercent: message.entryPercent, startMode: message.startMode,
              ...(anteIncreaseIntervalMs !== undefined ? { anteIncreaseIntervalMs } : {}), ...(message.locked ? { locked: true } : {}),
              // Етап 3Б: само изрично избран срок (без него — без срок, както досега);
              // тече от създаването; абсолютен — в записа на масата.
              ...(message.waitMinutes !== undefined ? { waitingDeadline: { minutes: message.waitMinutes, expiresAt: clock.now() + tableWaitMs(message.waitMinutes) } } : {}),
              // Етап 3В: изборът влиза в config на мача (постоянен до края); без него — 15 s.
              ...(message.turnSeconds !== undefined ? { turnSeconds: message.turnSeconds } : {}),
              ...(voiceTableId !== undefined ? { voiceTableId } : {}) })
          } catch (cause) {
            // Неуспешно създаване → резервираният гласов слот не остава зает.
            const reserved = voiceTableId
            if (reserved !== undefined) voiceCall((voice) => voice.abortReservation(reserved))
            throw cause
          }
          if (voiceTableId !== undefined) {
            const reserved = voiceTableId
            voiceCall((voice) => voice.attachWaitingTable(reserved, matchId, playerId))
          }
          seedCommunication(matchId)
          scheduleWaitingExpiry(matchId)
          deps.onAdmission?.(playerId)
          currentViews.set(transport, matchId)
          deliver(transport, { type: 'svara_table_updated', table: runtime.getPublicTable(matchId), requestId })
          publish(matchId, [])
          // Заключена маса — само персоналните покани (Етап 3А), без общото известие.
          if (!message.locked) {
            try { deps.onPrivateTableCreated?.({ matchId, creatorProfileId: playerId }) } catch (cause) { deps.onError?.(cause) }
          }
          return
        }
        if (!runtime.hasMatch(message.matchId)) {
          // A released finished match remains durable. Reads/retries cannot
          // resurrect its engine, mutate its archive or dismiss another view.
          if (message.type === 'leave_svara_table' || message.type === 'request_svara_table_state') {
            const archived = deps.persistence?.load(message.matchId)
            if (archived?.state.phase === 'finished') {
              if (!archived.state.seats.includes(playerId)) { reject('not_a_participant'); return }
              finishedLeft(transport, message.matchId, playerId, requestId)
              return
            }
          }
          error(transport, 'match_not_found', requestId); return
        }
        let before = runtime.getPublicTable(message.matchId)
        if (message.type === 'leave_svara_table' && before.phase === 'finished') {
          if (!before.players.some((p) => p.playerId === playerId)) { reject('not_a_participant'); return }
          const dismissed = finishedDismissals.get(message.matchId) ?? new Set<string>()
          dismissed.add(playerId)
          finishedDismissals.set(message.matchId, dismissed)
          lifecycle.refresh(message.matchId)
          // Последният човек, който може да разглежда резултата, го затвори →
          // веднага от RAM (само паметта; историята остава в SQLite).
          if (!hasPendingFinishedViewer(message.matchId)) releaseFinishedMatch(message.matchId)
          finishedLeft(transport, message.matchId, playerId, requestId)
          return
        }
        // Отстраняване от създателя: всичко се проверява тук, синхронно, непосредствено преди
        // промяната (старт, отстраняване и сядане не могат да се разминат — един процес, без await).
        if (message.type === 'remove_svara_table_player') {
          if (before.phase !== 'lobby') { reject('wrong_phase'); return }
          if (before.creatorId !== playerId || !before.players.some((p) => p.playerId === playerId && p.status !== 'exited')) { reject('not_allowed'); return }
          if (before.startMode !== 'manual') { reject('not_allowed'); return }
          const targetId = message.targetProfileId
          if (targetId === playerId) { reject('not_allowed'); return } // създателят не може да отстрани себе си
          if (testBots?.isBot(targetId)) { reject('not_allowed'); return } // ВРЕМЕННО — тестовите ботове не се отстраняват
          if (!before.players.some((p) => p.playerId === targetId && p.status !== 'exited')) { reject('not_a_participant'); return }
          const seatedBefore = before.players.map((p) => p.playerId)
          // Освобождаване на мястото (като при собствено напускане — без удържане/наказание, входът се взема едва при
          // старт) И забраната — в един атомарен запис на snapshot-а; при лимит от забрани/неуспех — отказ без промяна.
          if (!runtime.removeTablePlayer(message.matchId, targetId, `removed-by-creator:${randomUUID()}`)) { reject('not_allowed'); return }
          lifecycle.refresh(message.matchId)
          for (const [, other] of connections) {
            if (other.profileId !== targetId) continue
            if (currentViews.get(other) === message.matchId) currentViews.delete(other)
            // Известието е преди svara_table_left, което publish() праща на всички връзки на отстранения.
            deliver(other, { type: 'svara_table_removed', matchId: message.matchId })
          }
          deliver(transport, { type: 'svara_table_updated', table: runtime.getPublicTable(message.matchId), requestId })
          publish(message.matchId, seatedBefore)
          progress(message.matchId)
          return
        }
        if (message.type === 'request_svara_table_state') {
          if (!before.players.some((p) => p.playerId === playerId && p.status !== 'exited')) {
            error(transport, 'not_a_participant'); return
          }
          snapshot(transport, message.matchId, playerId)
          deliverSpectatorViewers(transport, message.matchId)
          deliverActiveGifts(transport, message.matchId)
          return
        }
        // Отстранен от създателя на ТАЗИ маса — забраната важи за директна заявка, покана,
        // презареждане и reconnect (всичко минава оттук), преди баланса и удържането.
        if (message.type === 'join_svara_table' && isRemovedFromTable(message.matchId, playerId)) {
          error(transport, 'removed_from_table', requestId); return
        }
        // Етап 3А: заключена маса — само създателят и профилите с приета покана
        // (преди мястото, баланса и удържането; runtime-ът проверява отново
        // непосредствено преди заемането на мястото).
        if (message.type === 'join_svara_table') {
          const access = runtime.getTableAccess(message.matchId)
          if (access && !access.authorizedProfileIds.includes(playerId)) { error(transport, 'table_locked', requestId); return }
        }
        if (message.type === 'join_svara_table' && before.phase === 'lobby' && before.players.length >= before.capacity) {
          error(transport, 'table_full', requestId); return
        }
        // Избрано място: проверка преди баланса и удържането (заето → без опит за старт).
        if (message.type === 'join_svara_table' && before.phase === 'lobby' && message.seat !== undefined) {
          if (message.seat >= before.capacity) { error(transport, 'invalid_input', requestId); return }
          if (before.players.some((p) => p.seat === message.seat)) { error(transport, 'seat_taken', requestId); return }
        }
        if (message.type === 'join_svara_table' && before.phase === 'lobby') {
          const balanceRefusal = entryBalanceRefusal(playerId, before.entryFee)
          if (balanceRefusal) { error(transport, balanceRefusal, requestId); return }
        }
        const type = message.type === 'join_svara_table' ? 'join-seat'
          : message.type === 'start_svara_table' ? 'start-match'
          : before.phase === 'lobby' ? 'leave-seat' : 'exit'
        if (type === 'join-seat' || type === 'start-match') {
          // Нов мач само ако ВСИЧКИ човешки участници имат достъп в момента
          // (напр. публичният достъп е изключен, докато обикновен играч чака на масата).
          const starters = participantsIfCommandStartsMatch(before, playerId, type)
          if (starters && starters.some((id) => !profileMayStartMatch(id))) { error(transport, 'not_allowed', requestId); return }
          // Етап 3В.2: удържане на ВСИЧКИ входове преди командата, която стартира мача.
          const refusal = collectBeforeStart(before, playerId, type)
          if (typeof refusal === 'string') { error(transport, refusal, requestId); return }
          if (refusal) {
            // Новият участник сам няма достатъчно → само той не сяда.
            if (type === 'join-seat' && refusal.shortProfileId === playerId) { error(transport, 'insufficient_entry_balance', requestId); return }
            // Вече седнал участник (вкл. създателя) → освобождаване на мястото му;
            // мачът не започва и никой не е таксуван. Еднакво за авто и ръчен старт.
            releaseShortSeat(message.matchId, refusal.shortProfileId)
            if (type === 'start-match') { progress(message.matchId); return }
            // Създателят е освободен → масата е закрита; новият не сяда.
            if (runtime.getPublicTable(message.matchId).phase !== 'lobby') {
              error(transport, 'table_closed_insufficient_balance', requestId); progress(message.matchId); return
            }
            // Масата остава активна и вече не е пълна → новият сяда (без старт).
            before = runtime.getPublicTable(message.matchId)
          }
          const seat = message.type === 'join_svara_table' ? message.seat : undefined
          try {
            runtime.executeParticipantCommand(message.matchId, { playerId }, message.requestId, seat === undefined ? { type } : { type, seat })
          } finally {
            refundIfNotStarted(message.matchId) // no-op, ако мачът е започнал или няма удържане
          }
        } else executeLeaveCommand(message.matchId, playerId, message.requestId, type)
        lifecycle.refresh(message.matchId)
        if (message.type === 'join_svara_table') deps.onAdmission?.(playerId)
        if (message.type === 'join_svara_table') currentViews.set(transport, message.matchId)
        if (message.type === 'leave_svara_table') currentViews.delete(transport)
        if (message.type === 'leave_svara_table') deliver(transport, { type: 'svara_table_left', matchId: message.matchId, requestId })
        else deliver(transport, { type: 'svara_table_updated', table: runtime.getPublicTable(message.matchId), requestId })
        publish(message.matchId, before.players.map((p) => p.playerId))
        progress(message.matchId)
      } catch (cause) {
        if (cause instanceof SvaraRuntimeError || cause instanceof SvaraMatchError) {
          const codes: Record<string, SvaraLobbyErrorCode> = {
            'invalid-input': 'invalid_input', 'invalid-command': 'invalid_input',
            'match-not-found': 'match_not_found', 'not-a-participant': 'not_a_participant',
            'not-allowed': 'not_allowed', 'command-not-allowed': 'not_allowed',
            'wrong-phase': 'wrong_phase', 'command-id-conflict': 'command_id_conflict',
            'stale-action': 'stale_action', 'betting:not-your-turn': 'not_your_turn',
            'betting:insufficient-chips': 'insufficient_chips', 'betting:look-required': 'look_required',
            'player-absent': 'player_absent', 'player-bot-controlled': 'player_bot_controlled', 'match-paused': 'match_paused', 'seat-taken': 'seat_taken', 'dealing-in-progress': 'dealing_in_progress',
            'table-locked': 'table_locked',
          }
          const code = codes[cause.code] ?? (cause.code.startsWith('betting:') ? 'invalid_action' : 'server_unavailable')
          reject(code)
          if (message.type === 'submit_svara_command') afterRejectedCommand(transport, playerId, message.matchId, message.commandId, message.expectedRevision, code)
        } else {
          deps.onError?.(cause)
          reject('server_unavailable')
          if (message.type === 'submit_svara_command') afterRejectedCommand(transport, playerId, message.matchId, message.commandId, message.expectedRevision, 'server_unavailable')
        }
      }
    },
  }
}

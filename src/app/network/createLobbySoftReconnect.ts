// Тихо възстановяване на игровия WS без презареждане на страницата, само
// когато е безопасно. Два контекста:
//
//   'lobby' (Етап 1 — лоби, чакалня на частна маса):
//     прекъсване (beginOutage)    -> компактна лента; цял екран след 15 s
//     отворен WS (handleOpen)     -> чака 'connected'
//     'connected' (noteConnected) -> същият backend процес? иначе reload
//                                 -> синхронизация (паралелно): сесия
//                                    (/api/auth/me) + лоби (членство и пр.)
//
//   'active_room' (Етап 2 — участник в реален Belot мач):
//     прекъсване                  -> масата остава видима със съобщението в
//                                    стаята; БЕЗ цял екран след 15 s (едва
//                                    след SOFT_RECONNECT_MAX_OUTAGE_MS —
//                                    досегашният fallback)
//     'connected'                 -> същият backend процес? иначе reload
//                                 -> ПОСЛЕДОВАТЕЛНО: първо сесията трябва да
//                                    е потвърдено същата; едва тогава
//                                    resume_room (syncActiveRoom) — никакво
//                                    автоматично прикрепяне при сменена или
//                                    невалидна сесия
//
//   успех                         -> onRecovered(context)
//   неуспех/просрочване/>120 s    -> onReload (досегашният безопасен reload)
//
// Ново прекъсване по време на синхронизацията я анулира (generation) —
// закъснели резултати от стария опит се игнорират. Нищо не се изпраща
// повторно; модулът само решава кога е безопасно да се продължи.

import {
  decideSoftReconnectAfterConnected,
  decideSoftReconnectOutcome,
  getSoftReconnectRetryDelayMs,
  MAX_SILENT_RECONNECT_ATTEMPTS_PER_OUTAGE,
  isTransientActiveRoomSyncFailure,
  OFFLINE_FULL_SCREEN_DELAY_MS,
  SOFT_RECONNECT_MAX_OUTAGE_MS,
  SOFT_RECONNECT_SYNC_TIMEOUT_MS,
  type OfflineReloadDetail,
  type OfflineReloadVia,
  type SoftReconnectFailureReason,
} from './socketReconnectPolicy'

export type SoftReconnectSessionCheck = 'same' | 'changed' | 'error'
export type SoftReconnectContext = 'lobby' | 'active_room'
/** Етап 0 (диагностика): защо syncActiveRoom е завършил с неуспех. */
export type SoftReconnectSyncFailure = { reason: 'resume_refused' | 'resume_precondition' | 'resume_failed'; code?: string }
/**
 * Етап 2: удостоверителната сесия, видяна от сървъра при WS handshake —
 * непрозрачен authRef (HMAC на сесията с ключ на backend процеса, не е
 * удостоверение и не съдържа sessionId/token) и profileId. undefined = стар
 * сървър без тези полета.
 */
export type ConnectedAuthIdentity = { authRef: string | null; profileId: string | null }
/** Етап 2: как е потвърдена същата сесия при тихото възстановяване на активна стая. */
export type SoftReconnectAuthCheck = 'ws' | 'http'

export type LobbySoftReconnectDeps = {
  now: () => number
  setTimeout: (callback: () => void, delayMs: number) => unknown
  clearTimeout: (id: unknown) => void
  /** Сравнява текущата сесия (/api/auth/me) с тази отпреди прекъсването. */
  verifySession: () => Promise<SoftReconnectSessionCheck>
  /** Възстановява лоби абонаментите по новата връзка (чат, теми, ...). */
  onResumeLobby: () => void
  /** Изпраща resync заявките; done(true) след авторитетно потвърдено състояние. */
  syncLobby: (done: (ok: boolean) => void) => void
  /**
   * Активна стая: resume_room (с reconnectOf); done(true) едва след
   * room_resumed + авторитетен room_snapshot за същата стая. Вика се само
   * след потвърдена същата сесия. attempt — номерът на опита в текущото
   * прекъсване (Етап 0, само за диагностика); failure — защо е неуспешен.
   */
  syncActiveRoom?: (done: (ok: boolean, failure?: SoftReconnectSyncFailure) => void, attempt: number) => void
  onShowBanner: () => void
  /** Активна стая: съобщението в стаята (масата остава видима). */
  onShowActiveRoomOutage?: () => void
  onShowFullScreen: () => void
  /** info.authCheck — Етап 2: 'ws' => сесията е потвърдена по WS, без /api/auth/me. */
  onRecovered: (context: SoftReconnectContext, info?: { authCheck: SoftReconnectAuthCheck }) => void
  /**
   * Етап 2: профилът, с който клиентът играе (currentAuthSession) — WS
   * идентичността трябва да съвпада и с него. Без зависимост — не се проверява.
   */
  getExpectedProfileId?: () => string | null
  /**
   * Етап 3: временен неуспех в активна стая -> нов тих опит вместо reload.
   * Зависимостта трябва да изостави текущия socket (нова връзка) и да насрочи
   * свързване след consumeRetryDelayMs(). Без нея — досегашното презареждане.
   */
  onTransientFailure?: (info: { reason: SoftReconnectFailureReason; code?: string; attempt: number; retry: number; delayMs: number }) => void
  /** Етап 3 (тестове): източник на случайност за jitter-а на паузата. */
  random?: () => number
  /**
   * S1В-2 (флаг lobbyReconcile; само контекст 'lobby'): вика се ВЕДНЪЖ при начало на прекъсването и се латчва за него.
   * true → продължителното прекъсване (над 120 s) не е основание за reload, а неуспешна синхронизация (сесия по HTTP,
   * лоби, просрочване) се повтаря тихо (onTransientFailure) вместо reload. Непроменени: смяна на процеса (restart) и
   * смяна на сесията (session) → reload. Без зависимостта / false — досегашното поведение, без промяна.
   */
  isReconcileEnabled?: () => boolean
  /**
   * S1В-2 (само reconcile-латчнато прекъсване в 'lobby'): вярно, докато потребителят още е в лоби контекст. Щом стане
   * невярно (игра/зрител е поела, напр. mount по време на синхронизацията), прекъсването на лобито се ОТКАЗВА тихо:
   * без reload, без нов опит за свързване, без recovered и без намеса в играта — собственият път на играта
   * (Белот/Свара/Човече) поема непроменен. Без зависимостта — не се проверява.
   */
  isLobbyContext?: () => boolean
  /** S1В-2: прекъсването е отказано, защото контекстът вече не е лоби (лобито прибира лентата/пилюлата/екрана си). */
  onAbandoned?: () => void
  /** detail — Етап 0: причина, номер на опита и продължителност (само диагностика). */
  onReload: (via: OfflineReloadVia, detail?: OfflineReloadDetail) => void
}

export type LobbySoftReconnect = {
  /** WS се затвори в лоби контекст ('lobby') или в активна игра ('active_room'). */
  beginOutage: (context?: SoftReconnectContext) => void
  /** WS се отвори. true = в ход е тихо възстановяване (обичайният onOpen път се пропуска). */
  handleOpen: () => boolean
  /** Всяко 'connected' съобщение (и първото след зареждане). identity — Етап 2 (undefined при стар сървър). */
  noteConnected: (serverInstanceId: string | undefined, identity?: ConnectedAuthIdentity) => void
  isOutageActive: () => boolean
  /** Контекстът на текущото прекъсване (null — няма). */
  getOutageContext: () => SoftReconnectContext | null
  /** Етап 3: паузата преди следващото свързване след временен неуспех (еднократно). */
  consumeRetryDelayMs: () => number | null
  /**
   * S1В-2: reconcile-латчнато лоби прекъсване, чийто контекст вече не е лоби (игра е поела) → тих отказ (onAbandoned).
   * true — прекъсването е отказано; false — нищо не е променено (вкл. legacy прекъсване и active_room).
   */
  abandonIfContextLeft: () => boolean
  /**
   * S2А: прекъсването е в състояние „reloading“, но решението за reload е взето СЛЕД успешна синхронизация — сесията е
   * потвърдена същата (session 'same') и лобито е синхронизирано (единствената причина за reload остава продължителността
   * над 120 s). Само състоянието „reloading“ НЕ е основание за reload: при такова решение, спряно от политиката, няма
   * какво да се презарежда. Невярно при reload преди синхронизация (отваряне/connected), неуспешна синхронизация и смяна
   * на сесията/процеса.
   */
  isReloadHeldAfterConfirmedSync: () => boolean
  /**
   * S2А: завършва прекъсването като възстановено (onRecovered), без reload — само ако `isReloadHeldAfterConfirmedSync()`.
   * true — възстановено; false — нищо не е променено.
   */
  recoverHeldReload: () => boolean
}

type Outage = {
  startedAt: number
  context: SoftReconnectContext
  phase: 'down' | 'awaiting_connected' | 'syncing' | 'reloading'
  /** Етап 0: брой стартирани синхронизации в това прекъсване (само диагностика). */
  attempt: number
  /** Етап 2: как е потвърдена сесията при последния опит (активна стая). */
  authCheck?: SoftReconnectAuthCheck
  /** Етап 3: брой тихи повторни опити след временен неуспех. */
  retries: number
  /** Етап 3: паузата преди следващото свързване (взима се веднъж). */
  pendingRetryDelayMs: number | null
  /** S1В-2: латчнат режим reconcile (само 'lobby'); false → досегашното поведение. */
  reconcile: boolean
  /** S2А: решението за reload е взето след успешна синхронизация (сесия 'same' + лоби/стая синхронизирани). */
  reloadSyncConfirmed: boolean
}

export function createLobbySoftReconnect(deps: LobbySoftReconnectDeps): LobbySoftReconnect {
  let knownServerInstanceId: string | null = null
  // Етап 2: WS идентичността при последното свързване извън прекъсване
  // (отправната точка за „същата сесия“). undefined — стар сървър.
  let knownAuthIdentity: ConnectedAuthIdentity | undefined
  let outage: Outage | null = null
  let generation = 0
  let fullScreenTimer: unknown = null
  let syncTimer: unknown = null

  function clearTimers(): void {
    if (fullScreenTimer !== null) deps.clearTimeout(fullScreenTimer)
    if (syncTimer !== null) deps.clearTimeout(syncTimer)
    fullScreenTimer = null
    syncTimer = null
  }

  function abandonIfContextLeft(): boolean {
    if (outage === null || !outage.reconcile || outage.context !== 'lobby' || outage.phase === 'reloading') return false
    let stillLobby = true
    try {
      stillLobby = deps.isLobbyContext?.() !== false
    } catch {
      stillLobby = true // неуспешна проверка не е основание да се изоставя прекъсването
    }
    if (stillLobby) return false
    outage = null
    generation += 1 // закъснели резултати от текущия опит се игнорират
    clearTimers()
    deps.onAbandoned?.()
    return true
  }

  function reload(via: OfflineReloadVia, reason: SoftReconnectFailureReason, code?: string, syncConfirmed = false): void {
    if (outage === null || outage.phase === 'reloading') return
    outage.phase = 'reloading'
    outage.reloadSyncConfirmed = syncConfirmed
    generation += 1
    clearTimers()
    const detail: OfflineReloadDetail = { reason, attempt: outage.attempt, outageMs: deps.now() - outage.startedAt }
    if (code !== undefined) detail.code = code
    if (outage.authCheck !== undefined) detail.authCheck = outage.authCheck
    if (outage.retries > 0) detail.retries = outage.retries
    deps.onReload(via, detail)
  }

  function recovered(): void {
    if (outage === null) return
    const context = outage.context
    const authCheck = outage.authCheck
    outage = null
    generation += 1
    clearTimers()
    if (authCheck === undefined) deps.onRecovered(context)
    else deps.onRecovered(context, { authCheck })
  }

  function startLobbySync(): void {
    if (outage === null) return
    outage.phase = 'syncing'
    outage.attempt += 1
    generation += 1
    const syncGeneration = generation
    const startedAt = outage.startedAt
    const reconcile = outage.reconcile
    let session: SoftReconnectSessionCheck | null = null
    let lobbySynced: boolean | null = null

    const settle = (timedOut: boolean): void => {
      if (syncGeneration !== generation || outage === null || outage.phase !== 'syncing') return
      if (abandonIfContextLeft()) return // S1В-2: играта е поела — без recovered/reload/нов опит
      // Ранен неуспех — без да чакаме другата половина.
      const failedEarly = session === 'changed' || session === 'error' || lobbySynced === false
      if (!timedOut && !failedEarly && (session === null || lobbySynced === null)) return
      const outcome = decideSoftReconnectOutcome({
        outageStartedAt: startedAt,
        now: deps.now(),
        session: session ?? 'error',
        lobbySynced: lobbySynced === true,
        skipStale: reconcile,
      })
      if (outcome.kind === 'reload') {
        // Етап 0: само причината за лога; outcome (via) е непроменен.
        const reason: SoftReconnectFailureReason = outcome.via === 'stale' ? 'stale'
          : session === 'changed' ? 'session_changed'
            : session === 'error' ? 'auth_error'
              : lobbySynced === false ? 'lobby_sync_failed'
                : session === null ? 'auth_timeout'
                  : 'lobby_sync_timeout'
        // S1В-2: reconcile — неуспешна синхронизация (не смяна на сесията) се повтаря тихо с нова връзка, без reload.
        if (reconcile && outcome.via === 'sync' && deps.onTransientFailure !== undefined && outage !== null) {
          scheduleTransientRetry(reason, undefined, outage.attempt)
          return
        }
        // S2А: stale след успешна синхронизация (сесия 'same' + лоби синхронизирано) е потвърдено възстановяване.
        reload(outcome.via, reason, undefined, outcome.via === 'stale' && session === 'same' && lobbySynced === true)
        return
      }
      recovered()
    }

    syncTimer = deps.setTimeout(() => {
      syncTimer = null
      settle(true)
    }, SOFT_RECONNECT_SYNC_TIMEOUT_MS)

    deps.onResumeLobby()
    deps.verifySession().then(
      (result) => { session = result; settle(false) },
      () => { session = 'error'; settle(false) },
    )
    deps.syncLobby((ok) => { lobbySynced = ok; settle(false) })
  }

  // Етап 3: текущият опит се анулира (закъснели отговори се игнорират чрез
  // generation), прекъсването продължава, а main.ts изоставя socket-а и
  // насрочва нова връзка след паузата. Нищо игрово не се изпраща повторно.
  function scheduleTransientRetry(reason: SoftReconnectFailureReason, code: string | undefined, attempt: number): void {
    if (outage === null) return
    outage.retries += 1
    outage.phase = 'down'
    generation += 1
    if (syncTimer !== null) deps.clearTimeout(syncTimer)
    syncTimer = null
    const delayMs = getSoftReconnectRetryDelayMs(outage.retries, deps.random)
    outage.pendingRetryDelayMs = delayMs
    const info: { reason: SoftReconnectFailureReason; code?: string; attempt: number; retry: number; delayMs: number } = { reason, attempt, retry: outage.retries, delayMs }
    if (code !== undefined) info.code = code
    deps.onTransientFailure?.(info)
  }

  // Активна стая: сесията ПЪРВО; resume_room само след потвърдена същата сесия.
  // Етап 2: при нов сървър сесията се потвърждава веднага от 'connected'
  // (WS handshake-ът вече е удостоверил връзката) — без да се чака HTTP.
  // При стар сървър — досегашната проверка през /api/auth/me.
  function startActiveRoomSync(identity: ConnectedAuthIdentity | undefined): void {
    if (outage === null) return
    outage.phase = 'syncing'
    outage.attempt += 1
    generation += 1
    const syncGeneration = generation
    const startedAt = outage.startedAt
    const attempt = outage.attempt
    const isCurrent = (): boolean => syncGeneration === generation && outage !== null && outage.phase === 'syncing'
    // Етап 0: докъде е стигнал опитът — за разграничаване на HTTP timeout
    // (проверката на сесията) от resume timeout. Не влияе на решението.
    let stage: 'auth' | 'resume' = 'auth'

    const finish = (session: SoftReconnectSessionCheck, synced: boolean, failure?: { reason: SoftReconnectFailureReason; code?: string }): void => {
      if (!isCurrent()) return
      const outcome = decideSoftReconnectOutcome({ outageStartedAt: startedAt, now: deps.now(), session, lobbySynced: synced })
      if (outcome.kind === 'reload') {
        const reason: SoftReconnectFailureReason = outcome.via === 'stale' ? 'stale'
          : failure !== undefined ? failure.reason
            : session === 'changed' ? 'session_changed'
              : session === 'error' ? 'auth_error'
                : 'resume_failed'
        const code = outcome.via === 'stale' ? undefined : failure?.code
        // Етап 3: временен неуспех -> нов тих опит (нова връзка, пауза),
        // в рамките на същото прекъсване (120 s се броят от първото затваряне).
        if (outcome.via !== 'stale' && deps.onTransientFailure !== undefined && outage !== null && isTransientActiveRoomSyncFailure(reason, code)) {
          scheduleTransientRetry(reason, code, attempt)
          return
        }
        reload(outcome.via, reason, code, outcome.via === 'stale' && session === 'same' && synced)
        return
      }
      recovered()
    }

    syncTimer = deps.setTimeout(() => {
      syncTimer = null
      finish('error', false, { reason: stage === 'auth' ? 'auth_timeout' : 'resume_timeout' })
    }, SOFT_RECONNECT_SYNC_TIMEOUT_MS)

    const known = knownAuthIdentity
    if (identity !== undefined && known !== undefined) {
      outage.authCheck = 'ws'
      const expectedProfileId = deps.getExpectedProfileId?.()
      const sameSession =
        identity.authRef !== null &&
        identity.authRef === known.authRef &&
        identity.profileId === known.profileId &&
        (expectedProfileId === undefined || identity.profileId === expectedProfileId)
      if (!sameSession) {
        // Сменена, изтекла или оттеглена сесия, или друг профил — досегашното
        // безопасно презареждане (via=session), без resume_room.
        finish('changed', false, { reason: 'session_changed', code: identity.authRef === null ? 'ws_session_missing' : 'ws_identity_changed' })
        return
      }
      if (deps.syncActiveRoom === undefined) {
        finish('same', false, { reason: 'resume_precondition', code: 'no_sync_handler' })
        return
      }
      stage = 'resume'
      deps.syncActiveRoom((ok, failure) => finish('same', ok, ok ? undefined : (failure ?? { reason: 'resume_failed' })), attempt)
      return
    }

    outage.authCheck = 'http'
    deps.verifySession().then(
      (session) => {
        if (!isCurrent()) return
        if (session !== 'same' || deps.syncActiveRoom === undefined) {
          finish(session, false, session === 'same' ? { reason: 'resume_precondition', code: 'no_sync_handler' } : undefined)
          return
        }
        stage = 'resume'
        deps.syncActiveRoom((ok, failure) => finish('same', ok, ok ? undefined : (failure ?? { reason: 'resume_failed' })), attempt)
      },
      () => finish('error', false),
    )
  }

  return {
    beginOutage(context = 'lobby') {
      abandonIfContextLeft() // S1В-2: остатъчно лоби прекъсване не бива да засенчва нов контекст
      if (outage === null) {
        outage = {
          startedAt: deps.now(), context, phase: 'down', attempt: 0, retries: 0, pendingRetryDelayMs: null,
          reconcile: context === 'lobby' && deps.isReconcileEnabled?.() === true,
          reloadSyncConfirmed: false,
        }
        generation += 1
        if (context === 'active_room') {
          deps.onShowActiveRoomOutage?.()
          // Без цял екран след 15 s — масата остава видима; при изтичане на
          // срока за тихо възстановяване — досегашният fallback.
          fullScreenTimer = deps.setTimeout(() => {
            fullScreenTimer = null
            if (outage !== null && outage.phase !== 'reloading') deps.onShowFullScreen()
          }, SOFT_RECONNECT_MAX_OUTAGE_MS)
          return
        }
        deps.onShowBanner()
        fullScreenTimer = deps.setTimeout(() => {
          fullScreenTimer = null
          if (abandonIfContextLeft()) return // S1В-2: без цял екран върху играта
          if (outage !== null && outage.phase !== 'reloading') deps.onShowFullScreen()
        }, OFFLINE_FULL_SCREEN_DELAY_MS)
        return
      }
      if (outage.phase === 'reloading') return
      // Ново прекъсване в същото прекъсване (напр. по време на синхронизацията):
      // началото и контекстът се пазят — 120 s се броят от първото затваряне.
      outage.phase = 'down'
      generation += 1
      if (syncTimer !== null) deps.clearTimeout(syncTimer)
      syncTimer = null
    },
    handleOpen() {
      if (abandonIfContextLeft()) return false // S1В-2: обичайният onOpen път на играта продължава непроменен
      if (outage === null) return false
      if (outage.phase === 'reloading') return true
      if (!outage.reconcile && deps.now() - outage.startedAt > SOFT_RECONNECT_MAX_OUTAGE_MS) {
        reload('stale', 'stale')
        return true
      }
      outage.phase = 'awaiting_connected'
      return true
    },
    noteConnected(serverInstanceId, identity) {
      abandonIfContextLeft() // S1В-2: след отказ това е обикновено свързване (нова отправна точка)
      if (outage === null) {
        // Обикновено свързване (първо, след login, извън тихото възстановяване):
        // текущият процес става отправна точка.
        if (typeof serverInstanceId === 'string' && serverInstanceId.length > 0) knownServerInstanceId = serverInstanceId
        knownAuthIdentity = identity
        return
      }
      if (outage.phase !== 'awaiting_connected') return
      const decision = decideSoftReconnectAfterConnected({
        outageStartedAt: outage.startedAt,
        now: deps.now(),
        knownServerInstanceId,
        serverInstanceId,
        skipStale: outage.reconcile,
      })
      if (decision.kind === 'reload') {
        reload(decision.via, decision.via)
        return
      }
      // Етап 4: таванът от опити гарантира, че клиентът държи proof за всеки
      // собствен опит в прекъсването (виж MAX_SILENT_RECONNECT_ATTEMPTS_PER_OUTAGE).
      if (outage.context === 'active_room' && outage.attempt >= MAX_SILENT_RECONNECT_ATTEMPTS_PER_OUTAGE) {
        reload('sync', 'attempts_exhausted')
        return
      }
      if (outage.context === 'active_room') startActiveRoomSync(identity)
      else startLobbySync()
    },
    isOutageActive() {
      return outage !== null
    },
    getOutageContext() {
      return outage?.context ?? null
    },
    consumeRetryDelayMs() {
      if (outage === null || outage.pendingRetryDelayMs === null) return null
      const delayMs = outage.pendingRetryDelayMs
      outage.pendingRetryDelayMs = null
      return delayMs
    },
    abandonIfContextLeft,
    isReloadHeldAfterConfirmedSync() {
      return outage !== null && outage.phase === 'reloading' && outage.reloadSyncConfirmed
    },
    recoverHeldReload() {
      if (outage === null || outage.phase !== 'reloading' || !outage.reloadSyncConfirmed) return false
      recovered()
      return true
    },
  }
}

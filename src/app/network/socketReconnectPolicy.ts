// Pure решения за WebSocket close/open reconnect политиката (main.ts
// onClose/onOpen + offline overlay). Изнесени тук, за да са unit-testable
// без DOM/socket — main.ts само изпълнява ефектите на върнатото решение.
//
// Активна Svara маса се презаверява чрез нейния read-only протокол.
// Phase 3B.2 (D2): активна Belot spectator сесия е отделно изключение
// от established global политиката "реален disconnect -> forced lobby
// reload": spectator state-ът е ephemeral (няма reconnectToken/resume_room),
// затова reload би го унищожил. Вместо това spectator-ът се reconnect-ва и
// lobby-то re-watch-ва СЪЩАТА маса (Phase 3A 'connected' handler). Всички
// останали клонове (participant, lobby, zombie bid recovery) са byte/
// behavior equivalent на предишния inline код в main.ts.

export type SocketCloseDecision =
  | 'svara-reconnect'
  /** Spectator: reconnect без forced lobby reload; spectator session се пази. */
  | 'belot-spectator-reconnect'
  /**
   * Participant, socket-ът е изоставен от клиента като мъртъв (submit
   * watchdog / liveness): тих reconnect + resume_room в същата стая, БЕЗ
   * offline overlay и forced lobby reload — мрежата не е доказано паднала,
   * само тази TCP връзка. Реален outage пак се хваща от network health
   * монитора.
   */
  | 'active-room-silent-reconnect'
  /** Participant в активна стая: established reload-on-reconnect + resume. */
  | 'active-room-reconnect'
  /** Lobby: established reload-on-reconnect. */
  | 'lobby-reconnect'
  /**
   * Net-recovery S1Б: участник в мач на „Човече“ при ефективен флаг `ludoCtx` — НИКОГА reload: бордът остава
   * монтиран, входът е заключен, неблокираща лента; възстановяване по нов `connected` + авторитетно състояние.
   */
  | 'ludo-reconnect'
  /** Етап 5Е: участник в мач на Домино при ефективен `dominoCtx` — никога reload; състоянието се потвърждава от `connected` + авторитетно `domino_match_state`. */
  | 'domino-reconnect'

export function decideSocketCloseAction(input: {
  isBelotSpectatorSessionActive: boolean
  hasActiveRoom: boolean
  hasActiveSvaraMatch?: boolean
  isZombieBidReconnectInFlight?: boolean
  /** S1Б: само при ефективен `ludoCtx` и участник в мач; липсва/false → досегашното поведение. */
  hasActiveLudoMatch?: boolean
  /** Етап 5Е: само при ефективен `dominoCtx` и участник в мач на Домино; липсва/false → досегашното поведение. */
  hasActiveDominoMatch?: boolean
}): SocketCloseDecision {
  if (input.isBelotSpectatorSessionActive) return 'belot-spectator-reconnect'
  if (input.hasActiveRoom && input.isZombieBidReconnectInFlight === true) return 'active-room-silent-reconnect'
  if (input.hasActiveRoom) return 'active-room-reconnect'
  if (input.hasActiveLudoMatch === true) return 'ludo-reconnect'
  if (input.hasActiveDominoMatch === true) return 'domino-reconnect'
  if (input.hasActiveSvaraMatch) return 'svara-reconnect'
  return 'lobby-reconnect'
}

export type SocketOpenDecision =
  | 'svara-resync'
  /**
   * Net-recovery S1Б: Ludo мач при ефективен `ludoCtx` — без reload (дори shouldReloadLobbyOnReconnect да е вдигнат);
   * състоянието се потвърждава от `connected` + `ludo_game_state`, входът остава заключен до тогава.
   */
  | 'ludo-resync'
  /** Етап 5Е: мач на Домино при ефективен `dominoCtx` — без reload; входът се потвърждава от `connected` + авторитетно `domino_match_state`. */
  | 'domino-resync'
  /** Explicit bid-recovery reconnect: тих resume_room в същата стая (непроменено). */
  | 'zombie-bid-resume'
  /** Spectator: re-watch на същата маса (watch_belot_room), НИКОГА resume_room/reload. */
  | 'belot-spectator-rewatch'
  /** Spectator reconnect, но сесията междувременно е изчезнала — затвори view-а, продължи като lobby. */
  | 'belot-spectator-session-lost'
  /** Established global политика: forceOfflineLobbyReload(). */
  | 'forced-lobby-reload'
  /** Participant: resume_room с reconnectToken (непроменено). */
  | 'active-room-resume'
  | 'lobby'

export function decideSocketOpenAction(input: {
  isZombieBidReconnectInFlight: boolean
  isBelotSpectatorReconnectInFlight: boolean
  spectatingBelotRoomId: string | null
  shouldReloadLobbyOnReconnect: boolean
  hasActiveRoom: boolean
  hasActiveSvaraMatch?: boolean
  /** S1Б: само при ефективен `ludoCtx` и участник в мач; липсва/false → досегашното поведение. */
  hasActiveLudoMatch?: boolean
  /** Етап 5Е: само при ефективен `dominoCtx` и участник в мач на Домино. */
  hasActiveDominoMatch?: boolean
}): SocketOpenDecision {
  if (input.isZombieBidReconnectInFlight && input.hasActiveRoom) return 'zombie-bid-resume'
  if (input.isBelotSpectatorReconnectInFlight) {
    return input.spectatingBelotRoomId !== null ? 'belot-spectator-rewatch' : 'belot-spectator-session-lost'
  }
  if (input.hasActiveLudoMatch === true && !input.hasActiveRoom) return 'ludo-resync'
  if (input.hasActiveDominoMatch === true && !input.hasActiveRoom) return 'domino-resync'
  if (input.hasActiveSvaraMatch && !input.hasActiveRoom) return 'svara-resync'
  if (input.shouldReloadLobbyOnReconnect) return 'forced-lobby-reload'
  if (input.hasActiveRoom) return 'active-room-resume'
  return 'lobby'
}

/**
 * Offline overlay-ят (offline event / network health monitor) по дизайн
 * насрочва forced lobby reload при възстановяване. За активна spectator
 * сесия — не: overlay-ят може да се покаже, но възстановяването минава през
 * socket reconnect + re-watch. Svara изчаква списък с членство, snapshot и
 * timing; нейният retry възстановява WS. Останалите retry пътища остават
 * user-driven hard reload.
 */
export function shouldOfflineRecoveryForceLobbyReload(isBelotSpectatorSessionActive: boolean, hasActiveSvaraMatch = false, hasActiveLudoMatch = false, hasActiveDominoMatch = false): boolean {
  return !isBelotSpectatorSessionActive && !hasActiveSvaraMatch && !hasActiveLudoMatch && !hasActiveDominoMatch
}

// ─── Тихо възстановяване в лобито/чакалнята (без презареждане) ─────────────
//
// Кратко прекъсване на игровия WS в лоби контекст (не активна игра, не Svara,
// не зрител) се възстановява без reload, САМО ако: прекъсването е под
// SOFT_RECONNECT_MAX_OUTAGE_MS, backend процесът е същият (serverInstanceId),
// сесията е същата и синхронизацията е успешна. Всичко останало -> досегашният
// безопасен reload (forceOfflineLobbyReload).

/** Максимална продължителност на прекъсване за тихо възстановяване. */
export const SOFT_RECONNECT_MAX_OUTAGE_MS = 120_000
/** След толкова продължаващо прекъсване компактната лента става цял екран. */
export const OFFLINE_FULL_SCREEN_DELAY_MS = 15_000
/** Срок за синхронизацията след повторно свързване (сесия + членство). */
export const SOFT_RECONNECT_SYNC_TIMEOUT_MS = 10_000

/**
 * Причина за принудително презареждане — фиксиран списък, без лични данни.
 * Попада в адреса (/lobby?offlineReload=...&via=...) и така в nginx лога.
 */
export type OfflineReloadVia =
  | 'ws' // досегашният път (активна игра и др.) след прекъсване на WS
  | 'health' // възстановен /health след показан екран (не-лоби контекст)
  | 'online' // събитие online без активно тихо възстановяване
  | 'retry' // бутонът „Опитай отново“
  | 'restart' // друг backend процес (рестарт/deploy) или стар сървър без идентификатор
  | 'stale' // прекъсване над SOFT_RECONNECT_MAX_OUTAGE_MS
  | 'session' // сесията е изтекла/сменена по време на прекъсването
  | 'sync' // неуспешна или просрочена синхронизация
  | 'offline_page' // public/offline.html (SW fallback) — там стойността е записана директно
  // net-recovery S2А: изричното натискане на „Презареди страницата“ (потребителят сам избира reload).
  // Различно от `retry` (досегашният бутон „Опитай отново“, който презарежда без да пита) — тази причина не е автоматична.
  | 'user_confirmed'
  // net-recovery S2В (флаг `pwaSafe`): презареждане на ТЕКУЩИЯ адрес (не /lobby?offlineReload=…), защото страницата остава на място.
  | 'pwa_update' // новият Service Worker пое контрола (`controlling` на vite-plugin-pwa)
  | 'chunk_failure' // недостъпен JS chunk (`vite:preloadError`) — страницата е на остарял build

/**
 * Етап 0 (диагностика): конкретната причина за неуспешно тихо възстановяване.
 * Само за адреса (nginx лог) — решението за презареждане не зависи от нея.
 *   auth_timeout        — HTTP проверката на сесията не отговори в срока
 *   auth_error          — HTTP проверката върна грешка (мрежа / 5xx)
 *   session_changed     — сесията е друга/невалидна
 *   resume_timeout      — resume_room е изпратен, но room_resumed + snapshot не дойдоха в срока
 *   resume_refused      — сървърът отказа (room_resume_failed; code = неговият код)
 *   resume_precondition — условията за resume_room не бяха изпълнени (code = кое)
 *   resume_failed       — неуспех без конкретизация
 *   lobby_sync_timeout / lobby_sync_failed — лоби синхронизацията
 *   restart / stale     — друг backend процес / прекъсване над лимита
 */
export type SoftReconnectFailureReason =
  | 'auth_timeout'
  | 'auth_error'
  | 'session_changed'
  | 'resume_timeout'
  | 'resume_refused'
  | 'resume_precondition'
  | 'resume_failed'
  | 'lobby_sync_timeout'
  | 'lobby_sync_failed'
  | 'restart'
  | 'stale'
  /** Етап 4: достигнат е таванът от опити в едно прекъсване (мигаща мрежа). */
  | 'attempts_exhausted'

export type OfflineReloadDetail = {
  reason: SoftReconnectFailureReason
  /** Номер на опита в текущото прекъсване (1, 2, ...). */
  attempt: number
  /** Продължителност на прекъсването до решението за презареждане. */
  outageMs: number
  /** Машинен код (напр. other_session_active); само [a-z0-9_], до 40 знака. */
  code?: string
  /** Етап 2: как е проверена сесията — ws (от connected) или http (/api/auth/me). */
  authCheck?: 'ws' | 'http'
  /** Етап 3: брой тихи повторни опити след временен неуспех преди презареждането. */
  retries?: number
}

const OFFLINE_RELOAD_CODE_PATTERN = /^[a-z0-9_]{1,40}$/

export function buildOfflineReloadUrl(now: number, via: OfflineReloadVia, detail?: OfflineReloadDetail): string {
  const base = `/lobby?offlineReload=${now}&via=${via}`
  if (detail === undefined) return base
  const attempt = Number.isInteger(detail.attempt) && detail.attempt >= 0 ? Math.min(detail.attempt, 1000) : 0
  const outageMs = Number.isFinite(detail.outageMs) && detail.outageMs >= 0 ? Math.round(detail.outageMs) : 0
  let url = `${base}&reason=${detail.reason}&attempt=${attempt}&outageMs=${outageMs}`
  if (detail.code !== undefined) url += `&code=${OFFLINE_RELOAD_CODE_PATTERN.test(detail.code) ? detail.code : 'other'}`
  if (detail.authCheck === 'ws' || detail.authCheck === 'http') url += `&authCheck=${detail.authCheck}`
  if (detail.retries !== undefined && Number.isInteger(detail.retries) && detail.retries >= 0) url += `&retries=${Math.min(detail.retries, 1000)}`
  return url
}

/**
 * Етап 3: временен ли е неуспехът на тихото възстановяване на активна стая
 * (нов тих опит с нова връзка) или окончателен (досегашното презареждане /
 * изричен избор). Окончателни: сменена/изтекла сесия, отказ от сървъра (вкл.
 * друго устройство), друга стая, друг backend процес, над 120 s.
 */
export function isTransientActiveRoomSyncFailure(reason: SoftReconnectFailureReason, code?: string): boolean {
  switch (reason) {
    case 'auth_timeout':
    case 'auth_error':
    case 'resume_timeout':
    case 'resume_failed':
      return true
    case 'resume_precondition':
      return code === 'socket_not_open'
    default:
      return false
  }
}

/**
 * Етап 4: най-много опити (връзки с 'connected') в едно тихо възстановяване
 * на активна стая. Клиентът пази proof-а на ВСЕКИ от тях и подава всички
 * предишни, затова никой собствен опит не може да остане недоказан (и да
 * предизвика other_session_active). Над тавана — досегашното безопасно
 * презареждане (reason=attempts_exhausted); случва се само при силно мигаща мрежа.
 */
export const MAX_SILENT_RECONNECT_ATTEMPTS_PER_OUTAGE = 32
export const MAX_SILENT_RECONNECT_PRIOR_ATTEMPTS = MAX_SILENT_RECONNECT_ATTEMPTS_PER_OUTAGE
export type SilentReconnectAttemptProof = { connectionId: string; proof: string }
export function appendSilentReconnectAttemptProof(
  list: readonly SilentReconnectAttemptProof[],
  entry: SilentReconnectAttemptProof,
  max: number = MAX_SILENT_RECONNECT_PRIOR_ATTEMPTS,
): SilentReconnectAttemptProof[] {
  return [...list.filter((item) => item.connectionId !== entry.connectionId), entry].slice(-max)
}

/**
 * Етап 3: броячът на паузите между свързванията (getReconnectDelayMs) НЕ се
 * нулира при отваряне на socket-а, докато тихото възстановяване на активна
 * стая не е завършило — иначе бързо падащи връзки биха се опитвали отново
 * през ~750 ms без растяща пауза. Нулира се след успешно възстановяване.
 */
export function shouldResetReconnectBackoffOnOpen(outageContext: 'lobby' | 'active_room' | null): boolean {
  return outageContext !== 'active_room'
}

/**
 * Етап 3: събитие 'online' по време на прекъсване. За активна стая незабавно
 * свързване се позволява само ВЕДНЪЖ на прекъсване; следващите 'online'
 * събития не заобикалят паузата (насроченото свързване остава). Лоби — както досега.
 */
export function decideBrowserOnlineReconnect(input: {
  outageContext: 'lobby' | 'active_room'
  socketConnected: boolean
  fastReconnectUsed: boolean
}): 'connect_now' | 'keep_backoff' | 'none' {
  if (input.socketConnected) return 'none'
  if (input.outageContext === 'active_room' && input.fastReconnectUsed) return 'keep_backoff'
  return 'connect_now'
}

/** Етап 3: пауза преди N-тия повторен опит: 1, 2, 4, 8 s (таван) с ±25% jitter. */
export const SOFT_RECONNECT_RETRY_BASE_MS = 1_000
export const SOFT_RECONNECT_RETRY_MAX_MS = 8_000
export function getSoftReconnectRetryDelayMs(retryIndex: number, random: () => number = Math.random): number {
  const exponent = Math.max(0, Math.min(retryIndex - 1, 10))
  const base = Math.min(SOFT_RECONNECT_RETRY_BASE_MS * 2 ** exponent, SOFT_RECONNECT_RETRY_MAX_MS)
  const factor = 0.75 + Math.min(Math.max(random(), 0), 1) * 0.5
  return Math.max(250, Math.round(base * factor))
}

export type SoftReconnectAfterConnected =
  | { kind: 'sync' }
  | { kind: 'reload'; via: Extract<OfflineReloadVia, 'restart' | 'stale'> }

/** Решение при пристигане на 'connected' по време на тихо възстановяване. */
export function decideSoftReconnectAfterConnected(input: {
  outageStartedAt: number
  now: number
  knownServerInstanceId: string | null
  serverInstanceId: string | null | undefined
  /** S1В-2 (lobbyReconcile, само лоби): дългото прекъсване не е основание за reload — вместо това reconcile. Default false. */
  skipStale?: boolean
}): SoftReconnectAfterConnected {
  if (input.skipStale !== true && input.now - input.outageStartedAt > SOFT_RECONNECT_MAX_OUTAGE_MS) return { kind: 'reload', via: 'stale' }
  if (
    typeof input.serverInstanceId !== 'string' || input.serverInstanceId.length === 0
    || input.knownServerInstanceId === null || input.serverInstanceId !== input.knownServerInstanceId
  ) {
    return { kind: 'reload', via: 'restart' }
  }
  return { kind: 'sync' }
}

export type AuthSessionIdentity = { sessionId: string; profileId: string | null } | null

/** Същата сесия: и двете гостови (null), или същият sessionId и профил. */
export function isSameAuthSessionIdentity(before: AuthSessionIdentity, after: AuthSessionIdentity): boolean {
  if (before === null || after === null) return before === after
  return before.sessionId === after.sessionId && before.profileId === after.profileId
}

/** Резултат от синхронизацията -> възстановено или безопасно презареждане. */
export function decideSoftReconnectOutcome(input: {
  outageStartedAt: number
  now: number
  session: 'same' | 'changed' | 'error'
  lobbySynced: boolean
  /** S1В-2 (lobbyReconcile, само лоби): без reload при продължително прекъсване. Default false. */
  skipStale?: boolean
}): { kind: 'recovered' } | { kind: 'reload'; via: Extract<OfflineReloadVia, 'session' | 'sync' | 'stale'> } {
  if (input.session === 'changed') return { kind: 'reload', via: 'session' }
  if (input.session === 'error' || !input.lobbySynced) return { kind: 'reload', via: 'sync' }
  if (input.skipStale !== true && input.now - input.outageStartedAt > SOFT_RECONNECT_MAX_OUTAGE_MS) return { kind: 'reload', via: 'stale' }
  return { kind: 'recovered' }
}

// ─── S1В-2: reconcile вместо stale (ARCHITECTURE A§9.1) ──────────────────────
//
// Дълбочина на синхронизацията според отсъствието (изминало време от последното доказателство за свежи данни:
// мълчанието на стария сокет + продължителността на прекъсването). Начални стойности по A§9.1 („~2–5 мин“, „~30 мин“).
/** Над толкова отсъствие към основната синхронизация се добавят REST данни (профил/баланс, броячи, отворен личен чат). */
export const LOBBY_RECONCILE_REST_AFTER_MS = 120_000
/** Над толкова отсъствие се проверява и за нов build (registration.update(), само искане — без reload). */
export const LOBBY_RECONCILE_BUILD_CHECK_AFTER_MS = 30 * 60_000

export type LobbyReconcileDepth = 'basic' | 'rest' | 'build'

export function decideLobbyReconcileDepth(absenceMs: number): LobbyReconcileDepth {
  if (!Number.isFinite(absenceMs) || absenceMs < LOBBY_RECONCILE_REST_AFTER_MS) return 'basic'
  return absenceMs >= LOBBY_RECONCILE_BUILD_CHECK_AFTER_MS ? 'build' : 'rest'
}

/**
 * Изчакване преди следващия опит за свързване: досегашната линейна стъпка
 * (base * (attempt + 1), до max) с ±25% jitter — клиентите след рестарт не
 * се свързват в една и съща секунда. random() ∈ [0, 1).
 */
export function getReconnectDelayMs(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const linear = Math.min(baseMs + attempt * baseMs, maxMs)
  const factor = 0.75 + Math.min(Math.max(random(), 0), 1) * 0.5
  return Math.max(250, Math.round(linear * factor))
}

/** Health polling: 30 s при отворен WS, 3 s при прекъснат. */
export const HEALTH_POLL_CONNECTED_MS = 30_000
export const HEALTH_POLL_DISCONNECTED_MS = 3_000
/** Една health заявка се прекъсва след толкова (броене като неуспех). */
export const HEALTH_REQUEST_TIMEOUT_MS = 8_000

export function getHealthPollDelayMs(isSocketOpen: boolean): number {
  return isSocketOpen ? HEALTH_POLL_CONNECTED_MS : HEALTH_POLL_DISCONNECTED_MS
}

/**
 * Вид на целия екран. Само navigator.onLine === false доказва липса на мрежа;
 * мрежова грешка при /health НЕ доказва липса на интернет (може да е
 * сървърът/пътят до него) -> „Връзката със сървъра е прекъсната“.
 */
export type OfflineScreenKind = 'internet' | 'server'

export function classifyOfflineScreen(navigatorOnLine: boolean): OfflineScreenKind {
  return navigatorOnLine === false ? 'internet' : 'server'
}

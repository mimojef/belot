// ConnectionSupervisor (net-recovery S2Б; ARCHITECTURE A§4, A§5; флагове `supervisor`, `wakeObserve`, `wakeAct`).
//
// Собственик на цикъла за свързване за лоби и Ludo (и за първоначалното свързване на лобито, когато е латчнат
// `firstConnectNoReload`) и — при ефективен флаг `svaraCtx` — за участник в мач на Свара. Белот, зрители и самостоятелните
// страници остават на legacy пътя (`scheduleServerReconnect`). Всичко е ЗАД ФЛАГ: при `supervisor` = 0 модулът е изцяло неактивен — няма епизод,
// латч, таймер или решение.
//
//  • Собственикът се латчва веднъж при началото на прекъсването (`supervisor` е клас A) и важи до края му — никога
//    двама едновременно (I-4). Контекстът се проверява при всяко искане: щом лобито/Ludo е напуснато (игра, зрител),
//    епизодът се прекратява и legacy пътят поема.
//  • Опитите са по ЕДИН график: backoff 1 → 2 → 4 → 8 → 15 s с ±25% jitter; нулиране само след ≥30 s стабилност
//    (отворен и потвърден `connected` без затваряне) — мигаща връзка продължава да расте.
//  • Няма опити, докато браузърът е офлайн или страницата е скрита; при `online` / видима страница се продължава
//    с малко случайно разпръскване (без бури след масово възстановяване).
//  • Watchdog: сокет в CONNECTING над 9 s се прекъсва (затварянето минава през обичайния път → backoff, не мигновен
//    нов опит); при последователни прекъсвания срокът расте (9 → 13 → 18 → 25 s), за да се свърже и бавна, но работеща
//    връзка. Проверява се епохата — закъснели събития от стари сокети са без ефект.
//  • Събуждане (A§5): събития (`visible`, `pageshow`, `online`, `focus`, `resume`, смяна на мрежата) + закъснение на
//    ВЕЧЕ СЪЩЕСТВУВАЩИ таймери; всички сигнали в рамките на 250 ms се сливат в една проверка. Съмнение при OPEN сокет с
//    тишина ≥2 s → `ping` със срок 3 s; без отговор → изоставяне на сокета; отговор → нищо. `wakeObserve` само
//    брои; `wakeAct` действа. Здрава връзка никога не се прекъсва само заради забавен таймер или неуспешна health
//    проверка — първо се проверява с ping.
//  • Видимо време: часовникът на прекъсването е натрупаното ВИДИМО време (за ескалация на UI), не стенен часовник.
//
// Таймерите са само еднократни и само докато има нужда (backoff, watchdog, стабилност, коалесиране, ping, ескалация);
// няма постоянен или периодичен таймер. Модулът няма импорти от игри.

import type { CycleFlags } from './cycleOwners'
import type { ReconnectNowResult, ReconnectReason } from './transportControl'

export type SupervisedContext = 'lobby' | 'ludo' | 'boot' | 'svara' | 'domino'
export type SupervisorCounter = 'watchdog' | 'wakeSuspect' | 'liveAbandon'
export type WakeSource = 'visible' | 'pageshow' | 'online' | 'focus' | 'resume' | 'network_change' | 'lateness'
export type TimerSource = 'retry' | 'health' | 'sync'

export const SUPERVISOR_BACKOFF_STEPS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const
export const SUPERVISOR_JITTER_RATIO = 0.25
/**
 * Свара (флаг `svaraCtx`): таван на паузата между опитите — същият като на досегашния път (`SERVER_RECONNECT_MAX_DELAY_MS`, 5 s):
 * играч в мач със срок за ход (15/20/30 s) не бива да чака по-дълго от преди. Watchdog-ът, събуждането и графикът остават.
 */
export const SUPERVISOR_SVARA_MAX_BACKOFF_MS = 5_000
/** Домино (флаг `dominoCtx`, Етап 5Е): същият таван като на Свара — играч в мач със срок за ход (5–30 s) не бива да чака по-дълго. */
export const SUPERVISOR_DOMINO_MAX_BACKOFF_MS = 5_000
export const SUPERVISOR_STABLE_MS = 30_000
export const SUPERVISOR_WATCHDOG_STEPS_MS = [9_000, 13_000, 18_000, 25_000] as const
export const SUPERVISOR_WAKE_COALESCE_MS = 250
export const SUPERVISOR_PROBE_DEADLINE_MS = 3_000
export const SUPERVISOR_WAKE_MIN_SILENCE_MS = 2_000
/**
 * Колко ПОСЛЕДОВАТЕЛНИ пропуснати срока (всеки с нов ping и пълен срок) са нужни, преди сокетът да бъде изоставен.
 * Един пропуснат ping на бавна, но работеща връзка не е достатъчен: следва потвърждаващ опит.
 */
export const SUPERVISOR_PROBE_MISSES_TO_ABANDON = 2
/** Най-много толкова се разпръсква възобновяването след `online`/видима страница (срещу бури). */
export const SUPERVISOR_RESUME_JITTER_MAX_MS = 1_000
/** Най-малко толкова между два започнати опита (защита при премигващи събития). */
export const SUPERVISOR_MIN_ATTEMPT_SPACING_MS = 1_000
export const SUPERVISOR_LATENESS_FLOOR_MS = 5_000

export type SupervisorClientLike = {
  getConnectionInfo: () => { state: 'connecting' | 'open' | 'closing' | 'closed'; epoch: number; startedAt: number | null }
  abortConnecting: (reason?: string) => boolean
  abandonUnresponsiveSocket: (reason: string) => boolean
  getLastServerMessageAt: () => number | null
  ping: () => void
}

export type SupervisorEnv = {
  document: Pick<Document, 'visibilityState' | 'addEventListener'>
  window: Pick<Window, 'addEventListener'>
  navigator?: { connection?: { addEventListener?: (type: string, listener: () => void) => void } }
}

export type ConnectionSupervisorDeps = {
  /** Латчът на флаговете за прекъсването (собственик 'supervisor'). */
  flags: CycleFlags
  now: () => number
  setTimeout: (callback: () => void, delayMs: number) => unknown
  clearTimeout: (id: unknown) => void
  random?: () => number
  getClient: () => SupervisorClientLike
  /** Единственият път до сокета (single-flight, abort на висящо свързване). */
  reconnectNow: (reason: ReconnectReason) => ReconnectNowResult
  /** Абонамент за започнатите опити (TransportControl.onAttemptStarted). */
  onAttemptStarted?: (listener: (info: { reason: ReconnectReason; epoch: number }) => void) => () => void
  /** Контекстът, който supervisor-ът може да води СЕГА (null — Белот/Свара/зрител/самостоятелна страница → legacy). */
  getContext: () => SupervisedContext | null
  /** Отлагане до края на текущата синхронна обработка (по подразбиране queueMicrotask) — само за тестове. */
  defer?: (callback: () => void) => void
  /** Първоначално свързване: допустимо ли е watchdog преди първия епизод (латчнат firstConnectNoReload). */
  isBootSupervised?: () => boolean
  isOnline: () => boolean
  isHidden: () => boolean
  isPageUnloading: () => boolean
  count: (name: SupervisorCounter) => void
  /**
   * Контекст със СОБСТВЕН автомат за проверка на живота (Свара: `svaraLivenessMonitor`): при подозрение след събуждане
   * supervisor-ът не праща свой ping, а го прехвърля (true = прехвърлено) — един автомат, без двойни ping/срокове/изоставяне.
   */
  delegateLivenessCheck?: (ctx: SupervisedContext) => boolean
  /**
   * Собствеността е освободена (контекстът е напуснат), докато опитът за свързване е чакал, а сокетът е затворен: ако не се
   * направи нищо, никой не би свързал отново. Приемникът връща пътя на досегашния график (legacy).
   */
  onReleasedWhileClosed?: () => void
}

type Episode = {
  ctx: SupervisedContext
  /** Колко пъти е искан график (стъпка на backoff). */
  attempt: number
  lastAttemptAt: number | null
  /** Какво чака възобновяването: мрежа или видима страница. */
  waiting: 'online' | 'visible' | null
  visibleMs: number
  visibleSince: number | null
}

type TimerHandle = { id: unknown }
/** Проверка на живота: `misses` — вече пропуснати СЪЩИНСКИ срокове (замразяването на таба не се брои). */
type ProbeState = { sentAt: number; epoch: number; reason: string; misses: number }

export type ConnectionSupervisor = {
  /** Страницата слуша събитията за събуждане (visibilitychange, pageshow, online, offline, focus, resume, смяна на мрежата). */
  install: (env?: SupervisorEnv) => void
  /** true — supervisor-ът е собственик на текущото прекъсване (латчнат). */
  isOwner: () => boolean
  /**
   * Заместител на `scheduleServerReconnect` за собственото прекъсване. true — обработено (график или вече тече опит);
   * false — не е собственик (legacy пътят продължава). Никога два таймера.
   */
  requestAttempt: (delayOverrideMs?: number) => boolean
  /** Чакащият график се отменя (изричен опит от TransportControl започва веднага). */
  cancelPendingAttempt: () => void
  onSocketOpened: () => void
  /** `connected` — от тук тече срокът на стабилност. */
  onConnected: () => void
  /** Свара: мачът е потвърден от сървъра след възстановяване — нулира стъпките на графика (само за контекст `svara`). */
  noteRecovered: () => void
  onSocketClosed: () => void
  /** Контекстът е напуснат (игра/зрител) — прекъсването се връща на legacy пътя. */
  standDown: () => void
  /** Първоначалното свързване започна (boot): watchdog при латчнат firstConnectNoReload. */
  noteBootConnectStarted: () => void
  noteOnline: () => boolean
  noteOffline: () => boolean
  noteVisibilityChange: () => void
  notePageShow: (persisted: boolean) => void
  noteFocus: () => void
  noteResume: () => void
  noteNetworkChange: () => void
  /** Вече съществуващ таймер е изстрелян — закъснение над max(5 s, 2×срок) е сигнал за събуждане. */
  noteTimerFired: (source: TimerSource, scheduledAt: number, delayMs: number) => void
  /** Health проверката е неуспешна при OPEN сокет: само проверка с ping (не изоставяне). true — обработено. */
  probe: (reason: string) => boolean
  /**
   * Сървърно съобщение е обработено: ако има чакащи действия и контекстът вече е напуснал лобито/Ludo (игра/зрител е
   * поела), собствеността се освобождава и ВСИЧКИ чакащи действия се отменят (микрозадача; в покой — нищо).
   */
  noteServerMessage: () => void
  /** Натрупано ВИДИМО време на текущото прекъсване (0 — няма). */
  getVisibleOutageMs: () => number
  /** Единична ескалация на UI, когато видимото време достигне прага; заменя предишната. Без епизод — веднага. */
  whenVisibleOutageReaches: (thresholdMs: number, callback: () => void) => void
  getState: () => {
    owner: boolean
    ctx: SupervisedContext | null
    attempt: number
    waiting: 'online' | 'visible' | null
    watchdogFails: number
    timers: { retry: boolean; watchdog: boolean; stable: boolean; wake: boolean; probe: boolean; escalation: boolean }
  }
}

export function backoffDelayMs(attemptIndex: number, random: () => number = Math.random): number {
  const step = SUPERVISOR_BACKOFF_STEPS_MS[Math.min(Math.max(0, attemptIndex), SUPERVISOR_BACKOFF_STEPS_MS.length - 1)]!
  const factor = 1 - SUPERVISOR_JITTER_RATIO + Math.min(Math.max(random(), 0), 1) * 2 * SUPERVISOR_JITTER_RATIO
  return Math.max(250, Math.round(step * factor))
}

export function watchdogTimeoutMs(consecutiveFailures: number): number {
  return SUPERVISOR_WATCHDOG_STEPS_MS[Math.min(Math.max(0, consecutiveFailures), SUPERVISOR_WATCHDOG_STEPS_MS.length - 1)]!
}

export function createConnectionSupervisor(deps: ConnectionSupervisorDeps): ConnectionSupervisor {
  const random = deps.random ?? Math.random
  let episode: Episode | null = null
  let watchdogFails = 0
  let retry: (TimerHandle & { scheduledAt: number; delay: number; reason: ReconnectReason }) | null = null
  let watchdog: (TimerHandle & { epoch: number }) | null = null
  let stable: (TimerHandle & { epoch: number }) | null = null
  let wake: TimerHandle | null = null
  let probe: (TimerHandle & ProbeState) | null = null
  let escalation: (TimerHandle | null) = null
  let escalationRequest: { thresholdMs: number; callback: () => void } | null = null
  const wakeSources = new Set<WakeSource>()
  let installed = false
  let contextCheckQueued = false

  // ─── помощници ──────────────────────────────────────────────────────────────
  const safe = <T>(read: () => T, fallback: T): T => {
    try { return read() } catch { return fallback }
  }
  const context = (): SupervisedContext | null => safe(() => deps.getContext(), null)
  const online = (): boolean => safe(() => deps.isOnline(), true)
  const hidden = (): boolean => safe(() => deps.isHidden(), false)
  const unloading = (): boolean => safe(() => deps.isPageUnloading(), false)
  const info = () => deps.getClient().getConnectionInfo()
  const clear = (handle: TimerHandle | null): void => { if (handle !== null) { try { deps.clearTimeout(handle.id) } catch { /* без значение */ } } }

  function clearRetry(): void { clear(retry); retry = null }
  function clearWatchdog(): void { clear(watchdog); watchdog = null }
  function clearStable(): void { clear(stable); stable = null }
  function clearWake(): void { clear(wake); wake = null; wakeSources.clear() }
  function clearProbe(): void { clear(probe); probe = null }
  function clearEscalationTimer(): void { clear(escalation); escalation = null }

  // ─── епизод (латч на собственика) ───────────────────────────────────────────
  function ensureEpisode(): boolean {
    if (unloading()) return false
    const ctx = context()
    if (episode !== null) {
      if (ctx === null) {
        standDown()
        return false
      }
      episode.ctx = ctx
      return true
    }
    if (ctx === null) return false
    // Флагът се чете СЕГА (няма латч) — изключен → legacy, без нищо (нито латч, нито епизод).
    if (!deps.flags.isEnabled('supervisor')) return false
    deps.flags.beginCycle()
    if (!deps.flags.isEnabled('supervisor')) { // латчната стойност от по-стар цикъл е изключена
      deps.flags.endCycle()
      return false
    }
    const current = deps.now()
    episode = { ctx, attempt: 0, lastAttemptAt: null, waiting: null, visibleMs: 0, visibleSince: hidden() ? null : current }
    return true
  }

  function endEpisode(): void {
    if (episode === null) return
    clearRetry(); clearStable(); clearEscalationTimer()
    escalationRequest = null
    episode = null
    deps.flags.endCycle()
  }

  /**
   * Освобождава собствеността и ОТМЕНЯ всички чакащи действия (график, watchdog, стабилност, проверка на живота,
   * коалесирана проверка, ескалация). Вика се щом контекстът напусне лобито/Ludo (Белот, Свара, зрител) — сокетът вече е
   * на играта и supervisor-ът не бива да го пипа (нито abort, нито изоставяне, нито нов опит).
   */
  function release(attemptWasPending = false): void {
    const pending = attemptWasPending || retry !== null || (episode !== null && episode.waiting !== null)
    clearRetry(); clearWatchdog(); clearStable(); clearProbe(); clearWake(); clearEscalationTimer()
    escalationRequest = null
    if (episode !== null) endEpisode()
    // Отменен чакащ опит при затворен сокет → предава се на досегашния график (иначе връзката остава без собственик).
    if (pending && !unloading() && info().state === 'closed') safe(() => { deps.onReleasedWhileClosed?.() }, undefined)
  }

  function standDown(attemptWasPending = false): void {
    if (episode === null && probe === null && wake === null) return
    release(attemptWasPending)
  }

  /** Контекстът напуснат ли е — ако да, освобождава всичко. true — освободено (със сокета не се прави нищо). */
  function releaseIfContextLeft(): boolean {
    if (context() !== null) return false
    if (episode !== null || probe !== null || wake !== null || retry !== null) release()
    return true
  }

  // ─── график на опитите ──────────────────────────────────────────────────────
  function armRetry(delayMs: number, reason: ReconnectReason): void {
    clearRetry()
    const delay = Math.max(0, Math.round(delayMs))
    const scheduledAt = deps.now()
    const handle = { id: null as unknown, scheduledAt, delay, reason }
    handle.id = deps.setTimeout(() => {
      if (retry !== handle) return // обезсилен (нов график / отмяна)
      retry = null
      noteTimerFired('retry', scheduledAt, delay)
      runAttempt(reason)
    }, delay)
    retry = handle
  }

  /** Малко случайно разпръскване (0..1 s), но не по-рано от минималното разстояние между опити. */
  function resumeDelayMs(): number {
    const base = Math.round(random() * SUPERVISOR_RESUME_JITTER_MAX_MS)
    const last = episode?.lastAttemptAt ?? null
    if (last === null) return base
    return Math.max(base, last + SUPERVISOR_MIN_ATTEMPT_SPACING_MS - deps.now())
  }

  function runAttempt(reason: ReconnectReason): void {
    if (episode === null || unloading()) return
    if (context() === null) { standDown(true); return }
    const current = info()
    if (current.state === 'open') return // вече е свързан — стабилността се оценява при `connected`
    // Опит още тече: собственият график не го прекъсва (бавна, но работеща връзка) — решава watchdog-ът. Само събития
    // за промяна на мрежата/събуждане (online/wake) могат да заменят застояло свързване (TransportControl: ≥2 s).
    if (current.state === 'connecting' && reason === 'supervisor') return
    if (!online()) { episode.waiting = 'online'; return }
    if (hidden()) { episode.waiting = 'visible'; return }
    episode.waiting = null
    const result = deps.reconnectNow(reason)
    episode.lastAttemptAt = deps.now()
    if (result === 'rate_limited') armRetry(SUPERVISOR_MIN_ATTEMPT_SPACING_MS, reason)
  }

  /** Възобновяване при `online` / видима страница: бърз, но разпръснат опит; чакащият backoff се заменя. */
  function expedite(reason: ReconnectReason): void {
    if (episode === null || unloading()) return
    if (releaseIfContextLeft()) return
    if (!online() || hidden()) return
    const current = info()
    if (current.state === 'open') return
    armRetry(resumeDelayMs(), reason)
  }

  // ─── watchdog ───────────────────────────────────────────────────────────────
  function armWatchdog(epoch: number): void {
    clearWatchdog()
    const ms = watchdogTimeoutMs(watchdogFails)
    const handle = { id: null as unknown, epoch }
    handle.id = deps.setTimeout(() => {
      if (watchdog !== handle) return
      watchdog = null
      onWatchdog(epoch)
    }, ms)
    watchdog = handle
  }

  function onWatchdog(epoch: number): void {
    if (unloading()) return
    const current = info()
    // Само ако ТОЗИ сокет още виси: отворен/затворен/сменен сокет не се пипа (закъснели събития от стар сокет).
    if (current.state !== 'connecting' || current.epoch !== epoch) return
    // Контекстът е напуснат (игра/зрител): висящото свързване е на играта — не се пипа.
    if (episode !== null && releaseIfContextLeft()) return
    if (episode === null && !bootSupervised()) return
    deps.count('watchdog')
    watchdogFails += 1
    // Затварянето минава през обичайния път (onClose → график с backoff) — няма мигновен нов опит (без бури).
    deps.getClient().abortConnecting('watchdog')
  }

  function bootSupervised(): boolean {
    return safe(() => deps.isBootSupervised?.() === true && deps.flags.isEnabled('supervisor'), false)
  }

  function armWatchdogForAttempt(epoch: number): void {
    if (unloading()) return
    if (episode !== null || bootSupervised()) armWatchdog(epoch)
  }

  // ─── събуждане и проверка на живота ─────────────────────────────────────────
  function noteWakeSignal(source: WakeSource): void {
    if (!deps.flags.isEnabled('wakeObserve') && !deps.flags.isEnabled('wakeAct')) return
    if (unloading() || context() === null) return
    wakeSources.add(source)
    if (wake !== null) return // коалесиране: всички сигнали в прозореца → една проверка
    const handle = { id: null as unknown }
    handle.id = deps.setTimeout(() => {
      if (wake !== handle) return
      wake = null
      runWakeCheck()
    }, SUPERVISOR_WAKE_COALESCE_MS)
    wake = handle
  }

  function runWakeCheck(): void {
    wakeSources.clear()
    if (unloading() || context() === null) return
    const client = deps.getClient()
    const current = client.getConnectionInfo()
    // Затворен/свързващ сокет: пътят на прекъсването (график/watchdog) е отговорен.
    if (current.state !== 'open') return
    const last = client.getLastServerMessageAt()
    const silence = last === null ? Number.POSITIVE_INFINITY : deps.now() - last
    if (silence < SUPERVISOR_WAKE_MIN_SILENCE_MS) return // скорошно доказателство за живот
    deps.count('wakeSuspect')
    if (!deps.flags.isEnabled('wakeAct')) return // wakeObserve: само брояч
    const ctx = context()
    if (ctx !== null && safe(() => deps.delegateLivenessCheck?.(ctx) === true, false)) return // собственият автомат на контекста (Свара)
    startProbe('wake')
  }

  function startProbe(reason: string): void {
    const client = deps.getClient()
    const current = client.getConnectionInfo()
    if (current.state !== 'open') return
    if (probe !== null && probe.epoch === current.epoch) return // най-много една проверка наведнъж
    clearProbe()
    sendProbePing(client, { epoch: current.epoch, reason, misses: 0 })
  }

  function sendProbePing(client: SupervisorClientLike, state: { epoch: number; reason: string; misses: number }): void {
    const sentAt = deps.now()
    try { client.ping() } catch { /* без значение: срокът решава */ }
    armProbe({ sentAt, epoch: state.epoch, reason: state.reason, misses: state.misses })
  }

  function armProbe(state: ProbeState): void {
    const handle = { id: null as unknown, ...state }
    handle.id = deps.setTimeout(() => {
      if (probe !== handle) return
      probe = null
      onProbeDeadline(handle)
    }, SUPERVISOR_PROBE_DEADLINE_MS)
    probe = handle
  }

  function onProbeDeadline(state: ProbeState): void {
    if (unloading()) return
    // Контекстът е напуснат (игра/зрител): сокетът е на играта — никога не се изоставя от тази проверка.
    if (releaseIfContextLeft()) return
    const client = deps.getClient()
    const current = client.getConnectionInfo()
    if (current.state !== 'open' || current.epoch !== state.epoch) return // сокетът вече е сменен/затворен — нищо
    // ДОКАЗАТЕЛСТВО ЗА ЖИВОТ: каквото и да е сървърно съобщение от ТЕКУЩИЯ сокет след ping-а (не само pong) — връзката е жива.
    const last = client.getLastServerMessageAt()
    if (last !== null && last >= state.sentAt) return
    // Замразен/забавен таб: таймерът е изстрелян много по-късно от срока — изтеклото във фонов режим време НЕ е пропуснат
    // ping (pong-ът може още да чака в опашката). Не се брои като пропуск: нов ping с пълен срок, пропуските остават същите.
    if (deps.now() - state.sentAt > SUPERVISOR_PROBE_DEADLINE_MS * 2) {
      sendProbePing(client, { epoch: state.epoch, reason: state.reason, misses: state.misses })
      return
    }
    // Истински пропуснат срок. Един не е достатъчен (бавна, но работеща връзка): потвърждаващ ping с пълен срок.
    const misses = state.misses + 1
    if (misses < SUPERVISOR_PROBE_MISSES_TO_ABANDON) {
      sendProbePing(client, { epoch: state.epoch, reason: state.reason, misses })
      return
    }
    deps.count('liveAbandon')
    client.abandonUnresponsiveSocket(`supervisor_${state.reason}`)
  }

  function noteTimerFired(source: TimerSource, scheduledAt: number, delayMs: number): void {
    const lateness = deps.now() - (scheduledAt + delayMs)
    if (lateness > Math.max(SUPERVISOR_LATENESS_FLOOR_MS, 2 * delayMs)) noteWakeSignal('lateness')
    void source
  }

  // ─── видимо време и ескалация на UI ─────────────────────────────────────────
  function getVisibleOutageMs(): number {
    if (episode === null) return 0
    return episode.visibleMs + (episode.visibleSince === null ? 0 : Math.max(0, deps.now() - episode.visibleSince))
  }

  function armEscalation(): void {
    clearEscalationTimer()
    if (episode === null || escalationRequest === null || hidden()) return
    const remaining = escalationRequest.thresholdMs - getVisibleOutageMs()
    if (remaining <= 0) { fireEscalation(); return }
    const handle = { id: null as unknown }
    handle.id = deps.setTimeout(() => {
      if (escalation !== handle) return
      escalation = null
      if (releaseIfContextLeft()) return
      if (getVisibleOutageMs() >= (escalationRequest?.thresholdMs ?? Number.POSITIVE_INFINITY)) fireEscalation()
      else armEscalation()
    }, Math.ceil(remaining))
    escalation = handle
  }

  function fireEscalation(): void {
    const request = escalationRequest
    escalationRequest = null
    clearEscalationTimer()
    if (request !== null) request.callback()
  }

  function onVisibilityChanged(): void {
    if (episode !== null) {
      const current = deps.now()
      if (hidden()) {
        if (episode.visibleSince !== null) episode.visibleMs += Math.max(0, current - episode.visibleSince)
        episode.visibleSince = null
        clearEscalationTimer()
      } else if (episode.visibleSince === null) {
        episode.visibleSince = current
        armEscalation()
      }
    }
  }

  // ─── публичен интерфейс ─────────────────────────────────────────────────────
  deps.onAttemptStarted?.((attempt) => { armWatchdogForAttempt(attempt.epoch) })

  const supervisor: ConnectionSupervisor = {
    install(env) {
      if (installed) return
      installed = true
      const doc = env?.document ?? document
      const win = env?.window ?? window
      const nav = env?.navigator ?? (typeof navigator === 'undefined' ? undefined : (navigator as unknown as SupervisorEnv['navigator']))
      doc.addEventListener('visibilitychange', () => supervisor.noteVisibilityChange())
      doc.addEventListener('resume', () => supervisor.noteResume())
      win.addEventListener('pageshow', (event) => supervisor.notePageShow((event as PageTransitionEvent).persisted === true))
      win.addEventListener('online', () => { supervisor.noteOnline() })
      win.addEventListener('offline', () => { supervisor.noteOffline() })
      win.addEventListener('focus', () => supervisor.noteFocus())
      try { nav?.connection?.addEventListener?.('change', () => supervisor.noteNetworkChange()) } catch { /* без значение */ }
    },

    isOwner() {
      if (episode === null) return false
      if (context() === null) { standDown(); return false }
      return true
    },

    requestAttempt(delayOverrideMs) {
      if (!ensureEpisode() || episode === null) return false
      const current = info()
      if (current.state === 'open' || current.state === 'connecting') return true // опитът тече — watchdog/стабилността решават
      if (retry !== null) return true // единствен график
      const delay = delayOverrideMs ?? (episode.ctx === 'svara' || episode.ctx === 'domino'
        ? Math.min(backoffDelayMs(episode.attempt, random), episode.ctx === 'domino' ? SUPERVISOR_DOMINO_MAX_BACKOFF_MS : SUPERVISOR_SVARA_MAX_BACKOFF_MS)
        : backoffDelayMs(episode.attempt, random))
      episode.attempt += 1
      if (!online()) { episode.waiting = 'online'; return true }
      if (hidden()) { episode.waiting = 'visible'; return true }
      armRetry(delay, 'supervisor')
      return true
    },

    cancelPendingAttempt() { clearRetry() },

    onSocketOpened() {
      clearWatchdog()
      clearRetry()
      watchdogFails = 0
      // Връзката е отворена — прекъсването е приключило от гледна точка на UI: чакащата ескалация (пълен екран) се отхвърля.
      clearEscalationTimer()
      escalationRequest = null
      if (episode !== null) episode.waiting = null
    },

    onConnected() {
      if (episode === null) return
      clearStable()
      const epoch = info().epoch
      const handle = { id: null as unknown, epoch }
      handle.id = deps.setTimeout(() => {
        if (stable !== handle) return
        stable = null
        const current = info()
        // ≥30 s без затваряне → backoff се нулира и епизодът (латчът) приключва.
        if (current.state === 'open' && current.epoch === epoch) endEpisode()
      }, SUPERVISOR_STABLE_MS)
      stable = handle
    },

    noteRecovered() {
      // Свара: стъпките се нулират САМО при потвърдено възстановяване на мача (сървърът потвърди участника, snapshot + срок) —
      // не при отворен socket или `connected`: мигаща, но невъзстановена връзка продължава да расте (до тавана 5 s).
      if (episode !== null && (episode.ctx === 'svara' || episode.ctx === 'domino')) episode.attempt = 0
    },

    onSocketClosed() {
      clearWatchdog()
      clearStable()
      clearProbe()
      clearWake() // сокетът е затворен — отложената проверка на живота е излишна (пътят на прекъсването е отговорен)
      if (episode !== null && context() === null) standDown()
    },

    standDown,

    noteBootConnectStarted() {
      if (unloading()) return
      if (bootSupervised()) armWatchdog(info().epoch)
    },

    noteOnline() {
      noteWakeSignal('online') // и при здрав на вид OPEN сокет: смяна на мрежата го прави съмнителен
      if (!supervisor.isOwner() || episode === null) return false
      episode.waiting = null
      expedite('online')
      return true
    },

    noteOffline() {
      if (!supervisor.isOwner() || episode === null) return false
      clearRetry()
      episode.waiting = 'online'
      return true
    },

    noteVisibilityChange() {
      const wasHidden = episode !== null && episode.visibleSince === null
      onVisibilityChanged()
      if (hidden()) return
      noteWakeSignal('visible')
      // Връщане след скриване/сън: чакащият backoff се заменя с бърз, но разпръснат опит (без бури).
      if (episode !== null && (wasHidden || episode.waiting === 'visible')) expedite('wake')
    },

    notePageShow(persisted) {
      noteWakeSignal('pageshow')
      void persisted
      if (episode !== null && !hidden() && info().state !== 'open') expedite('wake')
    },

    noteFocus() {
      noteWakeSignal('focus')
      // Някои платформи връщат страницата само с focus/pageshow (без visibilitychange): чакащото „видима страница“ се освобождава и оттук.
      if (episode !== null && episode.waiting === 'visible' && !hidden()) expedite('wake')
    },
    noteResume() {
      noteWakeSignal('resume')
      if (episode !== null && !hidden() && info().state !== 'open') expedite('wake')
    },
    noteNetworkChange() {
      noteWakeSignal('network_change')
      if (episode !== null && online() && !hidden() && info().state !== 'open') expedite('online')
    },

    noteTimerFired,

    probe(reason) {
      if (!deps.flags.isEnabled('supervisor')) return false
      if (context() !== 'lobby') return false
      startProbe(reason)
      return true
    },

    noteServerMessage() {
      if (episode === null && probe === null && wake === null) return // в покой: нищо
      if (contextCheckQueued) return
      contextCheckQueued = true
      const run = (): void => { contextCheckQueued = false; releaseIfContextLeft() }
      if (deps.defer !== undefined) deps.defer(run)
      else queueMicrotask(run)
    },

    getVisibleOutageMs,

    whenVisibleOutageReaches(thresholdMs, callback) {
      if (episode === null) { callback(); return }
      escalationRequest = { thresholdMs, callback }
      armEscalation()
    },

    getState() {
      return {
        owner: episode !== null,
        ctx: episode?.ctx ?? null,
        attempt: episode?.attempt ?? 0,
        waiting: episode?.waiting ?? null,
        watchdogFails,
        timers: { retry: retry !== null, watchdog: watchdog !== null, stable: stable !== null, wake: wake !== null, probe: probe !== null, escalation: escalation !== null },
      }
    },
  }

  return supervisor
}

// Олекотена клиентска диагностика на лаг в „Белот“ (Етап 2 — само наблюдение).
//
// Принцип: декоратор около WebSocket клиента (observeBelotLagClient*). Играта,
// watchdog-ът, liveness мониторът, reconnect/silent resume и анимациите НЕ са
// променени и не знаят за нея — всяко извикване минава непроменено, а грешка
// тук се поглъща (safe).
//
// Натоварване: записът е O(1) в предварително заделени масиви (без обекти,
// текст и съдържание на съобщения). Един таймер на 1 s, само докато тече мач,
// в който участваме. Мрежа: НИЩО при нормална игра; при установен проблем —
// един кратък отчет (след възстановяване, с разсейване) и най-много една HTTP
// проба с timeout. Никога карти, чат, имена, адреси, токени.
//
// Включва се само ако сървърът я обяви в 'connected' (lagDiagnostics: true);
// стар сървър или изключена диагностика -> нищо не се записва и не се слуша.

import type { GameServerClient, RoomSnapshotMessage, ServerMessage } from '../network/createGameServerClient'

/** Компактни кодове в отчета (имената им са на сървъра — LAG_EVENT_NAMES). */
export const LAG_EVENT = {
  state: 1, rendered: 2, myTurn: 3, click: 4, sent: 5, ack: 6, watchdog1: 7, watchdog2: 8,
  explicitResume: 9, silentResume: 10, closeCalled: 11, socketClosed: 12, connectStart: 13, open: 14,
  connected: 15, recovered: 16, online: 17, offline: 18, visibility: 19, jsStall: 20, missedTurn: 21,
  rejected: 22, probe: 23, resumed: 24, resumeFailed: 25,
} as const

export const LAG_TRIGGERS = ['watchdog', 'late_ack', 'late_state', 'late_render', 'js_stall', 'missed_turn', 'late_action', 'connection_lost'] as const
/**
 * Докосвания по време на СОБСТВЕНИЯ ход (броячи за конкретния ход, 06.12.2026):
 * ok — разрешена карта; bad — неразрешена (затъмнена) карта; dialog — в активен
 * прозорец; other — друга част на екрана; retarget — click на карта, отпаднал
 * заради retargeting; blocked — click, спрян от друго клиентско условие.
 * Реда пази сървърът (BELOT_LAG_TAP_NAMES).
 */
export const LAG_TAP = { ok: 0, bad: 1, dialog: 2, other: 3, retarget: 4, blocked: 5 } as const
const TAP_KINDS = 6
const COUNTER_MAX = 999
export type LagTrigger = (typeof LAG_TRIGGERS)[number]
export const LAG_CLASSES = ['ws_stuck', 'network', 'ws_delay', 'js_block', 'mixed', 'render_delay', 'missed_turn', 'late_action', 'hidden_tab', 'other'] as const
export type LagClass = (typeof LAG_CLASSES)[number]

// Огледало на getSubmitWatchdogDelayMs / BID_RESYNC_RESPONSE_TIMEOUT_MS
// (createActiveRoomFlowController.ts), за да не се пипа watchdog-ът —
// съвпадението се пази от scripts/checkBelotLagDiagnostics.ts.
const TURN_FRACTION = 0.3
const WATCHDOG_MIN_MS = 1_500
const WATCHDOG_MAX_MS = 5_000
export const LAG_WATCHDOG2_MS = 5_000
/** Прагът за „проблем“ = първата watchdog проверка за ТОВА време за ход (5 s -> 1.5 s, 15 s -> 4.5 s). */
export function getLagThresholdMs(turnMs: number): number {
  return Math.min(WATCHDOG_MAX_MS, Math.max(WATCHDOG_MIN_MS, Math.round(turnMs * TURN_FRACTION)))
}

const EVENT_CAPACITY = 64
const STATE_CAPACITY = 32
const REPORT_EVENTS_MAX = 56
const REPORT_WINDOW_MS = 30_000
const HEARTBEAT_MS = 1_000
const STALL_RECORD_MS = 250
/** Заспал компютър/таб — не е лаг. */
const SLEEP_GAP_MS = 60_000
const HIDDEN_GRACE_MS = 3_000
const IDLE_STOP_MS = 90_000
const SETTLE_MS = 4_000
const SETTLE_MAX_MS = 60_000
const EPISODE_MIN_INTERVAL_MS = 60_000
const MAX_REPORTS_PER_PAGE = 12
const MAX_PENDING_REPORTS = 2
const MAX_SEND_ATTEMPTS = 2
const SEND_TIMEOUT_MS = 8_000
const SEND_BACKOFF_MS = 10 * 60_000
const SEND_JITTER_MIN_MS = 2_000
const SEND_JITTER_SPAN_MS = 13_000
export const LAG_PROBE_TIMEOUT_MS = 3_000
const PROBE_MIN_INTERVAL_MS = 60_000
const MAX_PROBES_PER_PAGE = 10
const OFFSET_BUCKET_MS = 5 * 60_000
const LONG_TASK_RING = 8
const MAX_INT = 600_000
/** Таб във фон: кадрите и таймерите са забавени нормално — не се броят. */
const HIDDEN_FLAG = 4

const PHASE = { none: 0, cutting: 1, bidding: 2, playing: 3 } as const
const KIND = { play: 1, bid: 2, cut: 3 } as const
const CLOSE_REASON: Record<string, number> = { submit_watchdog: 1, liveness_timeout: 2, health_unreachable: 3, browser_offline: 4, soft_reconnect_retry: 5 }

type Ring = {
  push: (t: number, code: number, a: number, b: number) => void
  readInto: (out: number[][], since: number) => void
  clear: () => void
}

function createRing(capacity: number): Ring {
  const times = new Float64Array(capacity)
  const codes = new Uint8Array(capacity)
  const as = new Int32Array(capacity)
  const bs = new Int32Array(capacity)
  let total = 0
  return {
    push(t, code, a, b) {
      const i = total % capacity
      times[i] = t
      codes[i] = code
      as[i] = a
      bs[i] = b
      total += 1
    },
    readInto(out, since) {
      for (let n = Math.max(0, total - capacity); n < total; n += 1) {
        const i = n % capacity
        if (times[i]! >= since) out.push([times[i]!, codes[i]!, as[i]!, bs[i]!])
      }
    },
    clear() { total = 0 },
  }
}

export type LagSummary = {
  deliveryMs: number
  renderMs: number
  stallMs: number
  ackMs: number
  watchdog1LateMs: number
  watchdog2LateMs: number
  longTaskMs: number
  /** 0 — няма проба, 1 — отговор, 2 — timeout, 3 — мрежова грешка. */
  probe: number
  closed: boolean
  hidden: boolean
  pointerDowns: number
  /**
   * JavaScript блокиране, което се ЗАСТЪПВА по време с конкретното мрежово
   * закъснение (състояние/ACK; 06.12.2026). Липсва (стар запис) -> както преди:
   * максимумите за целия прозорец.
   */
  jsCorrMs?: number
}

/** Разграничаване по измереното — без предположения за първопричината. */
export function classifyLagEpisode(trigger: LagTrigger, s: LagSummary, thresholdMs: number): LagClass {
  if (s.hidden) return 'hidden_tab'
  const jsWindow = Math.max(s.stallMs, s.watchdog1LateMs, s.watchdog2LateMs, s.longTaskMs)
  // За мрежово закъснение се брои само блокиране, засечено в същото време (закъснял
  // watchdog таймер е по дефиниция в интервала на чакането); тежък кадър секунди
  // по-рано не е причина за закъсняло по-късно състояние.
  const js = s.jsCorrMs === undefined ? jsWindow : Math.max(s.jsCorrMs, s.watchdog1LateMs, s.watchdog2LateMs)
  const net = Math.max(s.deliveryMs, s.ackMs)
  const jsBlocked = js >= thresholdMs * 0.6
  const netDelayed = net >= thresholdMs || s.closed || trigger === 'watchdog' || trigger === 'connection_lost'
  // Цялото закъснение се покрива от блокирания JavaScript.
  if (jsBlocked && s.probe <= 1 && !s.closed && net <= js * 1.25 + 750) return 'js_block'
  if (jsBlocked && netDelayed) return 'mixed'
  if (netDelayed) return s.probe === 1 ? 'ws_stuck' : s.probe >= 2 ? 'network' : 'ws_delay'
  if (jsWindow >= thresholdMs * 0.6) return 'js_block'
  if (s.renderMs >= thresholdMs) return 'render_delay'
  if (trigger === 'missed_turn') return 'missed_turn'
  if (trigger === 'late_action') return 'late_action'
  return 'other'
}

export type BelotLagReport = {
  v: 1
  build: string
  roomId: string
  /** Връзката, по която се е случило (за съпоставяне с [ws-close]/[resume]). */
  connectionId: string
  trigger: LagTrigger
  cls: LagClass
  turnMs: number
  thresholdMs: number
  /** Сървърно време (оценка) на началото на епизода; null — няма отправна точка. */
  serverAt: number | null
  sum: LagSummary
  /** [ms спрямо началото на епизода, код, a, b] */
  ev: number[][]
  /**
   * Незадължително (06.12.2026; стар сървър го игнорира):
   * taps — докосванията в хода на епизода, по реда на LAG_TAP;
   * sup — потиснати от 60-секундния лимит епизоди след предишния отчет, по реда на LAG_TRIGGERS.
   */
  ext?: { taps?: number[]; sup?: number[] }
}

export type BelotLagListeners = {
  onOnline: () => void
  onOffline: () => void
  onVisibility: (hidden: boolean) => void
  /** category — LAG_TAP.ok/bad/dialog/other (по целта на докосването); липсва -> other. */
  onPointerDown: (category?: number) => void
  onLongTask: (durationMs: number, endedAt: number) => void
}

export type BelotLagDeps = {
  /** Монотонен часовник (performance.now). */
  now: () => number
  build: string
  isHidden: () => boolean
  getBufferedAmount: () => number
  isConnected: () => boolean
  /** Възрастта на текущото входно събитие (клик) в ms; 0 — неизвестна. */
  getInputDelayMs: () => number
  setTimeout: (callback: () => void, ms: number) => number
  clearTimeout: (id: number) => void
  requestFrame: (callback: () => void) => void
  random: () => number
  /** true — отговор (какъвто и да е). */
  probe: (timeoutMs: number) => Promise<true | 'timeout' | 'failed'>
  /** HTTP статус или 0 при мрежова грешка/timeout. */
  post: (report: BelotLagReport, auth: { connectionId: string; proof: string }, timeoutMs: number) => Promise<number>
  /** Слушатели само докато наблюдаваме мач. Връща функция за махането им. */
  attachListeners: (handlers: BelotLagListeners) => () => void
}

export type BelotLagDiagnostics = ReturnType<typeof createBelotLagDiagnostics>

export function createBelotLagDiagnostics(deps: BelotLagDeps) {
  const events = createRing(EVENT_CAPACITY)
  const states = createRing(STATE_CAPACITY)

  let enabled = false
  let watching = false
  let detachListeners: (() => void) | null = null
  let heartbeatId: number | null = null
  let heartbeatDueAt = 0
  let lastStateAt = 0

  let roomId = ''
  let connectionId = ''
  let proof = ''
  let turnMs = 15_000
  let lastVisibilityChangeAt = -Infinity

  // Отместване сървър − монотонен часовник: максимумът (най-малката латентност)
  // в текущия и предишния прозорец — O(1), без списък с проби.
  let offsetCurrent = -Infinity
  let offsetPrevious = -Infinity
  let offsetBucketAt = 0

  // Текущ собствен ход
  let turnPhase: number = PHASE.none
  let turnDeadline = 0
  let turnAt = 0
  let turnSubmitted = false
  let turnPointerDowns = 0
  let wasBotControlled = false

  // Изпратено действие, чакащо потвърждение
  let pendingKind = 0
  let pendingAt = 0
  let pendingPhase = 0
  let pendingDeadline = 0
  let watchdog1At = 0
  let resumedSeen = false
  let outage = false

  let renderPendingAt = -1
  let renderReported = false
  let longTaskMaxMs = 0
  let longTaskMaxAt = -Infinity
  // Последните long task-ове (начало/край) — за времева корелация със закъснение.
  const longTaskStarts = new Float64Array(LONG_TASK_RING)
  const longTaskEnds = new Float64Array(LONG_TASK_RING)
  let longTaskCount = 0
  // Докосвания в текущия собствен ход (нулират се при нов ход) и потиснати епизоди.
  const turnTaps: number[] = new Array(TAP_KINDS).fill(0)
  const suppressed: number[] = new Array(LAG_TRIGGERS.length).fill(0)

  let probeCount = 0
  let lastProbeAt = -Infinity

  let episode: {
    trigger: LagTrigger
    at: number
    connectionId: string
    thresholdMs: number
    turnMs: number
    pointerDowns: number
    taps: number[]
    hidden: boolean
    timerId: number
  } | null = null
  let lastEpisodeAt = -Infinity
  let reportCount = 0
  let pendingReports: Array<{ report: BelotLagReport; attempts: number }> = []
  let sendTimerId: number | null = null
  let sending = false
  let sendBlockedUntil = -Infinity

  function safe(run: () => void): void {
    try { run() } catch { /* диагностиката никога не прекъсва играта */ }
  }

  function int(value: number): number {
    return Number.isFinite(value) ? Math.max(-MAX_INT, Math.min(MAX_INT, Math.round(value))) : 0
  }

  function mark(code: number, a = 0, b = 0): void {
    events.push(deps.now(), code, int(a), int(b))
  }

  function threshold(): number {
    return getLagThresholdMs(turnMs)
  }

  function recentlyHidden(now: number): boolean {
    return deps.isHidden() || now - lastVisibilityChangeAt < HIDDEN_GRACE_MS
  }

  function currentOffset(): number {
    return Math.max(offsetCurrent, offsetPrevious)
  }

  /** Закъснението на доставката спрямо най-бързата скорошна. */
  function noteServerTime(serverNow: number, now: number): number {
    if (!Number.isFinite(serverNow) || serverNow <= 0) return 0
    if (now - offsetBucketAt > OFFSET_BUCKET_MS) {
      offsetPrevious = offsetCurrent
      offsetCurrent = -Infinity
      offsetBucketAt = now
    }
    const sample = serverNow - now
    if (sample > offsetCurrent) offsetCurrent = sample
    return Math.max(0, currentOffset() - sample)
  }

  // ─── Наблюдение само по време на мач ──────────────────────────────────────

  function resetMatch(nextRoomId: string): void {
    roomId = nextRoomId
    events.clear()
    states.clear()
    turnPhase = PHASE.none
    pendingKind = 0
    wasBotControlled = false
    outage = false
    resumedSeen = false
    renderPendingAt = -1
    longTaskMaxMs = 0
    longTaskMaxAt = -Infinity
    longTaskCount = 0
    turnTaps.fill(0)
    suppressed.fill(0)
  }

  /** Брояч за ТЕКУЩИЯ собствен ход, преди изпратено действие. */
  function countTap(kind: number): void {
    if (turnPhase === PHASE.none || turnSubmitted) return
    // Картите в ръката се играят само в разиграването; при цепене/обявяване са „друго“.
    const k = (kind === LAG_TAP.ok || kind === LAG_TAP.bad) && turnPhase !== PHASE.playing ? LAG_TAP.other : kind
    if (turnTaps[k]! < COUNTER_MAX) turnTaps[k]! += 1
  }

  function startWatching(nextRoomId: string): void {
    if (roomId !== nextRoomId) resetMatch(nextRoomId)
    if (watching) return
    watching = true
    lastVisibilityChangeAt = deps.isHidden() ? deps.now() : -Infinity
    detachListeners = deps.attachListeners({
      onOnline: () => mark(LAG_EVENT.online),
      onOffline: () => mark(LAG_EVENT.offline),
      onVisibility: (hidden) => {
        lastVisibilityChangeAt = deps.now()
        if (hidden && episode !== null) episode.hidden = true
        mark(LAG_EVENT.visibility, hidden ? 1 : 0)
      },
      onPointerDown: (category) => {
        if (turnPhase !== PHASE.none && !turnSubmitted) turnPointerDowns += 1
        countTap(category === LAG_TAP.ok || category === LAG_TAP.bad || category === LAG_TAP.dialog ? category : LAG_TAP.other)
      },
      onLongTask: (durationMs, endedAt) => {
        if (durationMs >= longTaskMaxMs || endedAt - longTaskMaxAt > REPORT_WINDOW_MS) {
          longTaskMaxMs = durationMs
          longTaskMaxAt = endedAt
        }
        const i = longTaskCount % LONG_TASK_RING
        longTaskStarts[i] = endedAt - durationMs
        longTaskEnds[i] = endedAt
        longTaskCount += 1
      },
    })
    scheduleHeartbeat()
  }

  function stopWatching(): void {
    if (!watching) return
    watching = false
    detachListeners?.()
    detachListeners = null
    if (heartbeatId !== null) deps.clearTimeout(heartbeatId)
    heartbeatId = null
    turnPhase = PHASE.none
    pendingKind = 0
    renderPendingAt = -1
    outage = false
  }

  function scheduleHeartbeat(): void {
    heartbeatDueAt = deps.now() + HEARTBEAT_MS
    heartbeatId = deps.setTimeout(() => {
      heartbeatId = null
      safe(onHeartbeat)
      if (watching) scheduleHeartbeat()
    }, HEARTBEAT_MS)
  }

  function onHeartbeat(): void {
    const now = deps.now()
    const late = now - heartbeatDueAt
    if (late >= STALL_RECORD_MS && late < SLEEP_GAP_MS && !recentlyHidden(now)) {
      mark(LAG_EVENT.jsStall, late)
      if (late >= threshold()) openEpisode('js_stall')
    }
    // Кадър, който изобщо не идва (GPU/композитор), при жив JavaScript.
    if (renderPendingAt >= 0 && !renderReported && now - renderPendingAt >= threshold() && late < STALL_RECORD_MS && !recentlyHidden(now)) {
      renderReported = true
      openEpisode('late_render')
    }
    if (now - lastStateAt > IDLE_STOP_MS && episode === null) stopWatching()
  }

  // ─── Състояние от сървъра ─────────────────────────────────────────────────

  function readTurn(message: RoomSnapshotMessage): number {
    const game = message.game
    if (!game) return PHASE.none
    if (game.authoritativePhase === 'playing') return game.playing?.currentTurnSeat === message.yourSeat ? PHASE.playing : PHASE.none
    if (game.authoritativePhase === 'bidding') return game.bidding?.canSubmitBid === true ? PHASE.bidding : PHASE.none
    if (game.authoritativePhase === 'cutting') return game.cutting?.canSubmitCut === true ? PHASE.cutting : PHASE.none
    return PHASE.none
  }

  function onSnapshot(message: RoomSnapshotMessage): void {
    const game = message.game
    if (!game || message.yourSeat === null || message.isGuestTrial || proof === '') return
    if (message.roomStatus === 'finished' || game.authoritativePhase === 'match-ended') {
      stopWatching()
      return
    }
    startWatching(message.roomId)
    const now = deps.now()
    lastStateAt = now
    if (typeof game.humanTurnTimeoutMs === 'number' && game.humanTurnTimeoutMs > 0) turnMs = game.humanTurnTimeoutMs
    const delivery = noteServerTime(game.serverNow ?? 0, now)
    let botControlled = false
    for (const seat of message.seats) {
      if (seat.seat === message.yourSeat) {
        botControlled = seat.isControlledByBot
        break
      }
    }
    const phase = botControlled ? PHASE.none : readTurn(message)
    const deadline = game.timerDeadlineAt ?? 0
    states.push(now, LAG_EVENT.state, int(delivery), (phase !== PHASE.none ? 1 : 0) + (botControlled ? 2 : 0) + (recentlyHidden(now) ? HIDDEN_FLAG : 0))

    if (resumedSeen) {
      resumedSeen = false
      outage = false
      mark(LAG_EVENT.recovered)
    }

    // Потвърждение: ходът вече не е същият.
    if (pendingKind !== 0 && (phase !== pendingPhase || deadline !== pendingDeadline)) {
      const ackMs = now - pendingAt
      mark(LAG_EVENT.ack, ackMs, pendingKind)
      pendingKind = 0
      if (ackMs >= threshold() && !recentlyHidden(now)) openEpisode('late_ack')
    }

    // Пропуснат ход: бот пое мястото, без да е изпратено действие.
    if (botControlled && !wasBotControlled && (!turnSubmitted || turnPhase === PHASE.none)) onMissedTurn(now)
    wasBotControlled = botControlled

    if (delivery >= threshold() && !recentlyHidden(now)) openEpisode('late_state')

    if (phase === PHASE.none) {
      turnPhase = PHASE.none
    } else if (phase !== turnPhase || deadline !== turnDeadline) {
      turnPhase = phase
      turnDeadline = deadline
      turnAt = now
      turnSubmitted = false
      turnPointerDowns = 0
      turnTaps.fill(0)
      mark(LAG_EVENT.myTurn, deadline > 0 && Number.isFinite(currentOffset()) ? deadline - (now + currentOffset()) : 0, phase)
    }
  }

  function onMissedTurn(now: number): void {
    const limit = threshold()
    mark(LAG_EVENT.missedTurn, turnPhase !== PHASE.none ? now - turnAt : -1, turnPointerDowns)
    // Отсъстващ играч сам по себе си НЕ е проблем: нужна е техническа следа
    // (закъсняло състояние/рисуване/таймер/връзка) или опит за действие.
    let evidence = turnPointerDowns > 0 || outage || (renderPendingAt >= 0 && now - renderPendingAt >= limit * 0.6)
    const list: number[][] = []
    const since = now - turnMs - limit
    events.readInto(list, since)
    states.readInto(list, since)
    for (const [, code, a, b] of list) {
      if ((code === LAG_EVENT.state || code === LAG_EVENT.rendered) && (b! & HIDDEN_FLAG) !== 0) continue
      if ((code === LAG_EVENT.state || code === LAG_EVENT.rendered || code === LAG_EVENT.jsStall || code === LAG_EVENT.ack) && a! >= limit * 0.6) evidence = true
      if (code === LAG_EVENT.socketClosed || code === LAG_EVENT.closeCalled || code === LAG_EVENT.offline) evidence = true
      // Ход, за който сме научили прекалено късно.
      if (code === LAG_EVENT.myTurn && a! > 0 && a! < turnMs * 0.5) evidence = true
    }
    if (evidence && !recentlyHidden(now)) openEpisode('missed_turn')
  }

  function afterMessage(): void {
    if (!watching || renderPendingAt >= 0) return
    const requestedAt = deps.now()
    renderPendingAt = requestedAt
    renderReported = false
    // Регистрира се СЛЕД обработката -> изпълнява се след рендера на играта в
    // същия кадър (без промяна в самия рендер).
    deps.requestFrame(() => safe(() => {
      if (renderPendingAt !== requestedAt) return
      const now = deps.now()
      renderPendingAt = -1
      if (!watching) return
      const delay = now - requestedAt
      states.push(now, LAG_EVENT.rendered, int(delay), recentlyHidden(now) ? HIDDEN_FLAG : 0)
      if (delay >= threshold() && !recentlyHidden(now)) openEpisode('late_render')
    }))
  }

  // ─── Епизод и отчет ───────────────────────────────────────────────────────

  function openEpisode(trigger: LagTrigger): void {
    const now = deps.now()
    if (!watching || episode !== null) return
    if (now - lastEpisodeAt < EPISODE_MIN_INTERVAL_MS || reportCount >= MAX_REPORTS_PER_PAGE) {
      // Лимитът остава; само се брои колко епизода по тип не са отчетени (O(1), с таван).
      const i = LAG_TRIGGERS.indexOf(trigger)
      if (i >= 0 && suppressed[i]! < COUNTER_MAX) suppressed[i]! += 1
      return
    }
    lastEpisodeAt = now
    reportCount += 1
    episode = { trigger, at: now, connectionId, thresholdMs: threshold(), turnMs, pointerDowns: turnPointerDowns, taps: turnTaps.slice(), hidden: recentlyHidden(now), timerId: 0 }
    armSettle()
  }

  /**
   * JS блокиране (heartbeat/watchdog закъснение, long task), застъпващо се по
   * време с най-закъснелите сигнали (състояние, ACK) — колко ms от закъснението
   * се покриват от блокирания JavaScript. 0 — няма времева връзка.
   */
  function correlatedJsMs(list: number[][], since: number, thresholdMs: number): number {
    const blocks: number[][] = []
    for (const [t, code, a, b] of list) {
      if (code === LAG_EVENT.jsStall && a! > 0) blocks.push([t! - a!, t!])
      else if ((code === LAG_EVENT.watchdog1 || code === LAG_EVENT.watchdog2) && b! > 0) blocks.push([t! - b!, t!])
    }
    for (let n = Math.max(0, longTaskCount - LONG_TASK_RING); n < longTaskCount; n += 1) {
      const i = n % LONG_TASK_RING
      if (longTaskEnds[i]! >= since) blocks.push([longTaskStarts[i]!, longTaskEnds[i]!])
    }
    if (blocks.length === 0) return 0
    let best = 0
    for (const [t, code, a, b] of list) {
      const isState = code === LAG_EVENT.state && (b! & HIDDEN_FLAG) === 0
      if (!(isState || code === LAG_EVENT.ack) || a! < thresholdMs * 0.6) continue
      const from = t! - a!
      let covered = 0
      for (const [start, end] of blocks) covered += Math.max(0, Math.min(end!, t!) - Math.max(start!, from))
      best = Math.max(best, Math.min(a!, covered))
    }
    return Math.round(best)
  }

  function armSettle(): void {
    if (episode === null) return
    episode.timerId = deps.setTimeout(() => safe(() => {
      if (episode === null) return
      const unsettled = outage || pendingKind !== 0 || renderPendingAt >= 0
      if (unsettled && deps.now() - episode.at < SETTLE_MAX_MS) armSettle()
      else finalizeEpisode()
    }), SETTLE_MS)
  }

  function finalizeEpisode(): void {
    if (episode === null) return
    const current = episode
    episode = null
    const since = current.at - REPORT_WINDOW_MS
    const list: number[][] = []
    states.readInto(list, since)
    events.readInto(list, since)
    list.sort((x, y) => x[0]! - y[0]!)
    const sum: LagSummary = {
      deliveryMs: 0,
      renderMs: 0,
      stallMs: 0,
      ackMs: 0,
      watchdog1LateMs: 0,
      watchdog2LateMs: 0,
      longTaskMs: longTaskMaxAt >= since ? int(longTaskMaxMs) : 0,
      probe: 0,
      closed: false,
      hidden: current.hidden,
      pointerDowns: Math.min(999, Math.max(current.pointerDowns, turnPointerDowns)),
    }
    for (const [, code, a, b] of list) {
      if ((code === LAG_EVENT.state || code === LAG_EVENT.rendered) && (b! & HIDDEN_FLAG) !== 0) continue
      if (code === LAG_EVENT.state) sum.deliveryMs = Math.max(sum.deliveryMs, a!)
      else if (code === LAG_EVENT.rendered) sum.renderMs = Math.max(sum.renderMs, a!)
      else if (code === LAG_EVENT.jsStall) sum.stallMs = Math.max(sum.stallMs, a!)
      else if (code === LAG_EVENT.ack) sum.ackMs = Math.max(sum.ackMs, a!)
      else if (code === LAG_EVENT.watchdog1) sum.watchdog1LateMs = Math.max(sum.watchdog1LateMs, b!)
      else if (code === LAG_EVENT.watchdog2) sum.watchdog2LateMs = Math.max(sum.watchdog2LateMs, b!)
      else if (code === LAG_EVENT.probe) sum.probe = b!
      else if (code === LAG_EVENT.closeCalled || code === LAG_EVENT.socketClosed) sum.closed = true
    }
    sum.jsCorrMs = int(correlatedJsMs(list, since, current.thresholdMs))
    const offset = currentOffset()
    const ext: NonNullable<BelotLagReport['ext']> = {}
    if (current.taps.some((n) => n > 0)) ext.taps = current.taps
    if (suppressed.some((n) => n > 0)) { ext.sup = suppressed.slice(); suppressed.fill(0) }
    pendingReports.push({
      attempts: 0,
      report: {
        v: 1,
        build: deps.build,
        roomId,
        connectionId: current.connectionId,
        trigger: current.trigger,
        cls: classifyLagEpisode(current.trigger, sum, current.thresholdMs),
        turnMs: int(current.turnMs),
        thresholdMs: current.thresholdMs,
        serverAt: Number.isFinite(offset) ? Math.round(current.at + offset) : null,
        sum,
        ev: list.slice(-REPORT_EVENTS_MAX).map(([t, code, a, b]) => [int(t! - current.at), code!, a!, b!]),
        ...(ext.taps || ext.sup ? { ext } : {}),
      },
    })
    if (pendingReports.length > MAX_PENDING_REPORTS) pendingReports = pendingReports.slice(-MAX_PENDING_REPORTS)
    scheduleSend()
  }

  // Един отчет наведнъж, със случайно разсейване (масово прекъсване не се
  // превръща във вълна от заявки). Без връзка — чака следващото възстановяване.
  function scheduleSend(): void {
    if (!enabled || sendTimerId !== null || sending || pendingReports.length === 0) return
    if (!deps.isConnected() || outage || proof === '' || deps.now() < sendBlockedUntil) return
    sendTimerId = deps.setTimeout(() => {
      sendTimerId = null
      safe(sendNext)
    }, Math.round(SEND_JITTER_MIN_MS + deps.random() * SEND_JITTER_SPAN_MS))
  }

  function sendNext(): void {
    const item = pendingReports[0]
    if (!enabled || item === undefined || sending || !deps.isConnected() || outage || proof === '') return
    item.attempts += 1
    sending = true
    const done = (status: number): void => {
      sending = false
      // 403/404 — диагностиката е изключена на сървъра; 429 — лимитът е изчерпан.
      if (status === 403 || status === 404) {
        disable()
        return
      }
      if (status === 429) {
        sendBlockedUntil = deps.now() + SEND_BACKOFF_MS
        pendingReports = []
        return
      }
      // Мрежова грешка (0): най-много още един опит, при следващо състояние.
      if (pendingReports[0] === item && (status !== 0 || item.attempts >= MAX_SEND_ATTEMPTS)) pendingReports.shift()
      if (status !== 0) scheduleSend()
    }
    deps.post(item.report, { connectionId, proof }, SEND_TIMEOUT_MS).then((status) => safe(() => done(status)), () => safe(() => done(0)))
  }

  function disable(): void {
    enabled = false
    if (episode !== null) deps.clearTimeout(episode.timerId)
    episode = null
    if (sendTimerId !== null) deps.clearTimeout(sendTimerId)
    sendTimerId = null
    pendingReports = []
    stopWatching()
  }

  // Една ограничена HTTP проба при първата watchdog проверка. Не се повтаря.
  function runProbe(): void {
    const now = deps.now()
    if (probeCount >= MAX_PROBES_PER_PAGE || now - lastProbeAt < PROBE_MIN_INTERVAL_MS) return
    probeCount += 1
    lastProbeAt = now
    const done = (result: number): void => safe(() => mark(LAG_EVENT.probe, deps.now() - now, result))
    deps.probe(LAG_PROBE_TIMEOUT_MS).then((r) => done(r === true ? 1 : r === 'timeout' ? 2 : 3), () => done(3))
  }

  function onConnected(clientId: string, attemptProof: string | null | undefined, allowed: boolean): void {
    if (!allowed) {
      disable()
      proof = ''
      return
    }
    enabled = true
    connectionId = clientId
    proof = attemptProof ?? ''
    if (proof === '') stopWatching()
    if (watching) mark(LAG_EVENT.connected)
    scheduleSend()
  }

  function onMessageBefore(message: ServerMessage): void {
    if (message.type === 'room_snapshot') {
      if (enabled) onSnapshot(message)
      return
    }
    if (message.type === 'connected') {
      onConnected(message.clientId, message.attemptProof, message.lagDiagnostics === true)
      return
    }
    if (!watching) return
    if (message.type === 'room_resumed') {
      if (message.roomId !== roomId) return
      resumedSeen = true
      mark(LAG_EVENT.resumed)
    } else if (message.type === 'room_resume_failed') {
      if (message.roomId !== roomId) return
      outage = false
      mark(LAG_EVENT.resumeFailed)
    } else if (message.type === 'error') {
      const type = message.requestType
      const kind = type === 'submit_play_card' ? KIND.play : type === 'submit_bid_action' ? KIND.bid : type === 'submit_cut_index' ? KIND.cut : 0
      if (kind === 0) return
      mark(LAG_EVENT.rejected, pendingKind === kind ? deps.now() - pendingAt : -1, kind)
      if (pendingKind === kind) pendingKind = 0
      openEpisode('late_action')
    }
  }

  function onResumeSent(silent: boolean): void {
    if (!watching) return
    mark(silent ? LAG_EVENT.silentResume : LAG_EVENT.explicitResume, 0, deps.getBufferedAmount())
    // Цепенето няма watchdog; при прекъсване explicit е част от reconnect-а.
    if (silent || outage || pendingKind === 0 || pendingKind === KIND.cut) return
    // Първата watchdog проверка: планиран (спрямо клика) и действителен момент.
    const now = deps.now()
    const planned = threshold()
    watchdog1At = now
    mark(LAG_EVENT.watchdog1, planned, now - pendingAt - planned)
    openEpisode('watchdog')
    runProbe()
  }

  return {
    onMessageBefore: (message: ServerMessage): void => safe(() => onMessageBefore(message)),
    onMessageAfter: (message: ServerMessage): void => {
      if (message.type !== 'room_snapshot') return
      safe(() => {
        afterMessage()
        if (pendingReports.length > 0) scheduleSend()
      })
    },
    onSubmit: (kind: keyof typeof KIND): void => safe(() => {
      if (!watching) return
      mark(LAG_EVENT.click, deps.getInputDelayMs(), KIND[kind])
      turnSubmitted = true
      pendingKind = KIND[kind]
      pendingAt = deps.now()
      pendingPhase = turnPhase
      pendingDeadline = turnDeadline
      watchdog1At = 0
    }),
    onSubmitSent: (kind: keyof typeof KIND): void => safe(() => {
      if (watching) mark(LAG_EVENT.sent, deps.getBufferedAmount(), KIND[kind])
    }),
    onResumeSent: (silent: boolean): void => safe(() => onResumeSent(silent)),
    onCloseCalled: (reason: string): void => safe(() => {
      if (!watching) return
      if (reason === 'submit_watchdog' && watchdog1At > 0) mark(LAG_EVENT.watchdog2, LAG_WATCHDOG2_MS, deps.now() - watchdog1At - LAG_WATCHDOG2_MS)
      mark(LAG_EVENT.closeCalled, CLOSE_REASON[reason] ?? 9, deps.getBufferedAmount())
    }),
    onSocketClosed: (): void => safe(() => {
      if (!watching) return
      mark(LAG_EVENT.socketClosed)
      outage = true
      pendingKind = 0
      openEpisode('connection_lost')
    }),
    /** Click на карта, отпаднал заради retargeting или спрян от друго клиентско условие. */
    onHandTapOutcome: (kind: 'retarget' | 'blocked'): void => safe(() => {
      if (watching) countTap(kind === 'retarget' ? LAG_TAP.retarget : LAG_TAP.blocked)
    }),
    onConnectStart: (): void => safe(() => { if (watching) mark(LAG_EVENT.connectStart) }),
    onOpen: (): void => safe(() => { if (watching) mark(LAG_EVENT.open) }),
    onLeave: (): void => safe(stopWatching),
    /** Само за тестове. */
    getDebugState: () => ({
      enabled, watching, outage, reportCount, probeCount,
      pendingReports: pendingReports.length,
      episode: episode?.trigger ?? null,
    }),
  }
}

type ClientOptionsLike = { onOpen?: () => void; onClose?: () => void; onMessage?: (message: ServerMessage) => void }

/** Обвива callback-ите на WebSocket клиента — оригиналните се викат непроменени. */
export function observeBelotLagClientOptions<T extends ClientOptionsLike>(diagnostics: BelotLagDiagnostics, options: T): T {
  return {
    ...options,
    onOpen: () => {
      diagnostics.onOpen()
      options.onOpen?.()
    },
    onClose: () => {
      diagnostics.onSocketClosed()
      options.onClose?.()
    },
    onMessage: (message: ServerMessage) => {
      diagnostics.onMessageBefore(message)
      options.onMessage?.(message)
      diagnostics.onMessageAfter(message)
    },
  }
}

/** Обвива методите на клиента — аргументите, редът и резултатите са непроменени. */
export function observeBelotLagClient(diagnostics: BelotLagDiagnostics, client: GameServerClient): GameServerClient {
  return {
    ...client,
    connect: () => {
      if (!client.isConnected()) diagnostics.onConnectStart()
      client.connect()
    },
    abandonUnresponsiveSocket: (reason) => {
      diagnostics.onCloseCalled(reason)
      return client.abandonUnresponsiveSocket(reason)
    },
    resumeRoom: (...args) => {
      client.resumeRoom(...args)
      diagnostics.onResumeSent(args[3] !== undefined || args[2] === true)
    },
    submitPlayCard: (...args) => {
      diagnostics.onSubmit('play')
      client.submitPlayCard(...args)
      diagnostics.onSubmitSent('play')
    },
    submitBidAction: (...args) => {
      diagnostics.onSubmit('bid')
      client.submitBidAction(...args)
      diagnostics.onSubmitSent('bid')
    },
    submitCutIndex: (...args) => {
      diagnostics.onSubmit('cut')
      client.submitCutIndex(...args)
      diagnostics.onSubmitSent('cut')
    },
    leaveActiveRoom: (...args) => {
      client.leaveActiveRoom(...args)
      diagnostics.onLeave()
    },
  }
}

// Lobby ReconnectAdapter и управление на цикъла на възстановяване (net-recovery S1В-2; ARCHITECTURE A§6, A§9.1).
//
// Самостоятелен модул (без импорти от игри и без DOM): всичко специфично се подава отвън от main.ts.
// Поведение — по два независими флага на netFlags (клас A; стойността се латчва при начало на цикъла):
//   • `lobbyReconcile` — продължителното прекъсване (над 120 s) НЕ е основание за reload: след същия процес и същата
//     сесия лобито се синхронизира наново (абонаменти + членство — createLobbySoftReconnect), а според отсъствието
//     се добавят REST данни (≥120 s) и проверка за нова версия (≥30 мин). Неуспешна синхронизация се повтаря тихо
//     (нова връзка с backoff), без reload. Смяна на процеса (`restart`) и на сесията (`session`) — непроменени.
//   • `lobbySoftRetry` — неблокираща лента вместо „пилюла“ + цял екран; „Опитай отново“ = reconnectNow('user_retry'),
//     никога reload; след ≥2 неуспешни опита — втори, изричен бутон „Презареди страницата“ (ReloadGate).
// Без нито един от двата флага цикъл няма и досегашният път е непроменен.
//
// Цикъл: beginCycle() при първата загуба, endCycle() ТОЧНО ВЕДНЪЖ на всеки изход през finish() — възстановено,
// планиран reload, преминаване към игра. Оператор-ът на цикъла е `cycleOwners.forOwner('lobby')` (общият латч е
// един и не е броячен; виж cycleOwners.ts). Латчът не се разчита на 10-минутната горна граница.

import { decideLobbyReconcileDepth, type LobbyReconcileDepth } from '../socketReconnectPolicy'
import type { CycleFlags } from './cycleOwners'
import type { AdapterRestoreResult, Handshake, LostInfo, ReconnectAdapter } from './reconnectAdapter'
import type { ReconnectNowResult, ReconnectReason } from './transportControl'
import type { LobbyBarView } from './lobbyConnectionBar'

/** „Опитай отново“ се показва след толкова прекъсване (кратките прекъсвания не мигат с бутон). */
export const LOBBY_RETRY_BUTTON_DELAY_MS = 5_000
/** „Свързване…“ — най-много толкова, после изричният опит е неуспешен. */
export const LOBBY_RETRY_ATTEMPT_TIMEOUT_MS = 10_000
/** Минимум между изрични опити (в съгласие с TransportControl). */
export const LOBBY_RETRY_MIN_INTERVAL_MS = 2_000
/** След толкова неуспешни опита се показва „Презареди страницата“. */
export const LOBBY_RELOAD_AFTER_FAILED_ATTEMPTS = 2

export type LobbyReconnectDeps = {
  flags: CycleFlags
  now: () => number
  setTimeout: (callback: () => void, delayMs: number) => unknown
  clearTimeout: (id: unknown) => void
  /** Лоби контекст в момента (не игра/зрител/Свара/мач на „Човече“). */
  isLobbyContext: () => boolean
  /** Момент на последното доказателство за свеж сървър (последно съобщение по стария сокет); null — неизвестно. */
  getLastEvidenceAt: () => number | null
  isSocketOpen: () => boolean
  reconnectNow: (reason: ReconnectReason) => ReconnectNowResult
  /** Изричният избор „Презареди страницата“ (минава през ReloadGate; при приет reload вика onReloadScheduled). */
  reload: () => void
  renderBar: (view: LobbyBarView) => void
  /** Неизпратена чернова на чата (за ReloadGate: данни в риск). */
  hasUnsentDraft: () => boolean
  /** REST опресняване (профил/баланс, броячи, отворен личен чат) — вика се след потвърдена синхронизация. */
  refreshRest: () => void
  /** Искане за проверка за нова версия (без reload). */
  checkBuild: () => void
}

export type LobbyReconnect = {
  adapter: ReconnectAdapter
  /** Започва цикъл (ако поне един от флаговете е ефективен) и пази лентата/латча; false — досегашният път. */
  handleLost: (info: LostInfo) => boolean
  /** Сокетът е отворен (но още не е потвърден `connected`/синхронизацията). */
  onSocketOpened: () => void
  /** Тихата синхронизация е неуспешна, но не е причина за reload — нов опит с нова връзка. */
  onSyncFailed: () => void
  /** createLobbySoftReconnect потвърди възстановяването: дълбочина по отсъствие → край на цикъла. */
  onSoftRecovered: () => void
  /** Планиран е reload (ReloadGate прие решение 'reload') или друга причина контекстът да не е вече лоби. */
  onReloadScheduled: () => void
  /** Контекстът вече не е лоби (игра/зрител): лентата и латчът се освобождават, прекъсването не се пипа. */
  standDown: () => void
  retryClick: () => void
  reloadClick: () => void
  /** Диагностика/тестове. */
  isCycleActive: () => boolean
  /** Латчнато `lobbyReconcile` за текущия цикъл. */
  isReconcileLatched: () => boolean
  /** Латчнато `lobbySoftRetry` за текущия цикъл: лентата замества пилюлата/цял екран. */
  isBarMode: () => boolean
  getPhase: () => 'idle' | 'lost' | 'syncing'
  getFailedAttempts: () => number
  getLastDepth: () => LobbyReconcileDepth | null
  hasPendingTimers: () => boolean
}

export function createLobbyReconnect(deps: LobbyReconnectDeps): LobbyReconnect {
  let phase: 'idle' | 'lost' | 'syncing' = 'idle'
  let cycleActive = false
  let reconcileLatched = false
  let softRetryLatched = false
  let lostAt = 0
  let evidenceAt: number | null = null
  let failedAttempts = 0
  let retryAttempt: { failed: boolean } | null = null
  let lastRetryAt: number | null = null
  let retryButtonDue = false
  let lastDepth: LobbyReconcileDepth | null = null
  let restoreResolver: ((result: AdapterRestoreResult) => void) | null = null
  const timers = { retryDelay: null as unknown, attempt: null as unknown }

  function clearTimer(name: keyof typeof timers): void {
    if (timers[name] !== null) {
      deps.clearTimeout(timers[name])
      timers[name] = null
    }
  }

  function arm(name: keyof typeof timers, delayMs: number, callback: () => void): void {
    clearTimer(name)
    timers[name] = deps.setTimeout(() => {
      timers[name] = null
      callback()
    }, delayMs)
  }

  function safe(action: () => void): void {
    try {
      action()
    } catch {
      // Допълнителното опресняване никога не прекъсва възстановяването.
    }
  }

  /** ЕДИНСТВЕНОТО място, което затваря цикъл: endCycle() точно веднъж, без останали таймери/лента. */
  function finish(result: AdapterRestoreResult): void {
    clearTimer('retryDelay')
    clearTimer('attempt')
    phase = 'idle'
    failedAttempts = 0
    retryAttempt = null
    lastRetryAt = null
    retryButtonDue = false
    reconcileLatched = false
    softRetryLatched = false
    deps.renderBar({ kind: 'hidden' })
    if (cycleActive) {
      cycleActive = false
      deps.flags.endCycle()
    }
    const pending = restoreResolver
    restoreResolver = null
    pending?.(result)
  }

  function renderLost(): void {
    if (!softRetryLatched || (phase !== 'lost' && phase !== 'syncing')) return
    deps.renderBar({
      kind: phase,
      retryVisible: retryButtonDue || failedAttempts > 0 || retryAttempt !== null,
      retryBusy: retryAttempt !== null && !retryAttempt.failed,
      reloadVisible: failedAttempts >= LOBBY_RELOAD_AFTER_FAILED_ATTEMPTS,
    })
  }

  function failRetryAttempt(): void {
    if (retryAttempt === null || retryAttempt.failed) return
    retryAttempt.failed = true
    clearTimer('attempt')
    failedAttempts += 1
    retryAttempt = null
  }

  /** Един неуспешен опит — едно отчитане (изричният опит, ако тече, се брои точно веднъж). */
  function noteFailedAttempt(): void {
    if (retryAttempt !== null && !retryAttempt.failed) failRetryAttempt()
    else failedAttempts += 1
  }

  function handleLost(_info: LostInfo): boolean {
    if (!cycleActive) {
      if (!deps.flags.isEnabled('lobbyReconcile') && !deps.flags.isEnabled('lobbySoftRetry')) return false
      deps.flags.beginCycle()
      cycleActive = true
      // Стойностите са латчнати от beginCycle(): до края на цикъла важат тези (kill switch → следващия цикъл).
      reconcileLatched = deps.flags.isEnabled('lobbyReconcile')
      softRetryLatched = deps.flags.isEnabled('lobbySoftRetry')
      lostAt = deps.now()
      evidenceAt = safeEvidence()
      lastDepth = null
    } else if (phase === 'syncing') {
      // Сокетът падна по време на синхронизацията: неуспешен опит.
      noteFailedAttempt()
    } else if (retryAttempt !== null) {
      failRetryAttempt() // сокетът падна по време на изричен опит
    }
    phase = 'lost'
    if (softRetryLatched && timers.retryDelay === null && !retryButtonDue) {
      arm('retryDelay', LOBBY_RETRY_BUTTON_DELAY_MS, () => {
        retryButtonDue = true
        renderLost()
      })
    }
    renderLost()
    return true
  }

  function safeEvidence(): number | null {
    try {
      const value = deps.getLastEvidenceAt()
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
    } catch {
      return null
    }
  }

  function onSocketOpened(): void {
    if (!cycleActive || phase === 'idle') return
    phase = 'syncing'
    renderLost()
  }

  function onSyncFailed(): void {
    if (!cycleActive) return
    noteFailedAttempt()
    phase = 'lost'
    renderLost()
  }

  function onSoftRecovered(): void {
    if (!cycleActive) return
    if (reconcileLatched) {
      const absenceMs = Math.max(0, deps.now() - (evidenceAt ?? lostAt))
      const depth = decideLobbyReconcileDepth(absenceMs)
      lastDepth = depth
      if (depth !== 'basic') safe(deps.refreshRest)
      if (depth === 'build') safe(deps.checkBuild)
    }
    finish('resumed')
  }

  function retryClick(): void {
    if (!cycleActive || !softRetryLatched || (phase !== 'lost' && phase !== 'syncing')) return
    if (retryAttempt !== null && !retryAttempt.failed) return
    const current = deps.now()
    if (lastRetryAt !== null && current - lastRetryAt < LOBBY_RETRY_MIN_INTERVAL_MS) return
    lastRetryAt = current
    retryAttempt = { failed: false }
    deps.reconnectNow('user_retry')
    arm('attempt', LOBBY_RETRY_ATTEMPT_TIMEOUT_MS, () => {
      failRetryAttempt()
      renderLost()
    })
    renderLost()
  }

  function reloadClick(): void {
    if (!cycleActive || !softRetryLatched) return
    if (failedAttempts < LOBBY_RELOAD_AFTER_FAILED_ATTEMPTS) return
    // Цикълът се затваря от onReloadScheduled(), ако ReloadGate приеме решението; иначе лентата остава.
    deps.reload()
  }

  function onReloadScheduled(): void {
    if (cycleActive) finish('needsReload')
  }

  function standDown(): void {
    if (cycleActive) finish('refused')
  }

  const adapter: ReconnectAdapter = {
    id: 'lobby',
    isActive: () => cycleActive || (deps.isLobbyContext() && (deps.flags.isEnabled('lobbyReconcile') || deps.flags.isEnabled('lobbySoftRetry'))),
    onTransportLost: (info) => { handleLost(info) },
    onTransportRestored: (_handshake: Handshake) => new Promise<AdapterRestoreResult>((done) => {
      if (!cycleActive) {
        done('resumed')
        return
      }
      const previous = restoreResolver
      restoreResolver = (result) => {
        previous?.(result)
        done(result)
      }
    }),
    isDirty: () => deps.hasUnsentDraft(),
    ui: {
      showLost: () => renderLost(),
      showRestored: () => deps.renderBar({ kind: 'hidden' }),
    },
  }

  return {
    adapter,
    handleLost,
    onSocketOpened,
    onSyncFailed,
    onSoftRecovered,
    onReloadScheduled,
    standDown,
    retryClick,
    reloadClick,
    isCycleActive: () => cycleActive,
    isReconcileLatched: () => cycleActive && reconcileLatched,
    isBarMode: () => cycleActive && softRetryLatched,
    getPhase: () => phase,
    getFailedAttempts: () => failedAttempts,
    getLastDepth: () => lastDepth,
    hasPendingTimers: () => timers.retryDelay !== null || timers.attempt !== null,
  }
}

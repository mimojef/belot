// Ludo ReconnectAdapter и управление на цикъла на възстановяване (net-recovery S1Б; ARCHITECTURE A§6, A§7, A§8).
//
// Самостоятелен модул (без импорти от игри и без DOM): всичко игрово се подава отвън от main.ts.
// Поведение (само при ефективен флаг `ludoCtx`; без него — досегашният път без промяна):
//   • загуба на транспорта в мач → бордът остава монтиран, входът е заключен, показва се НЕБЛОКИРАЩА лента;
//     никога reload от Ludo контекст (health/online/retry/stale/ws) и никога автоматичен `ludo_reclaim_request`;
//   • възстановяването се потвърждава само от авторитетно `ludo_game_state` по нов `connected` (не от отварянето на сокета);
//   • `ludo_match_not_found` за монтиран мач (флаг `ludoEndResolve`) → проверка по A§8.1: `ended_confirmed` само от B3
//     `ended` (или списъка при стар сървър); иначе `unresolved` — без твърдение „приключила“;
//   • „Опитай отново“ = reconnectNow('user_retry'); след ≥2 неуспешни опита → „Презареди страницата“ (изричен избор).
//
// Цикъл (netFlags клас A): beginCycle() при първото основание (загуба / not_found), endCycle() ТОЧНО ВЕДНЪЖ на всеки
// изход през finish() — възстановено, край на мача, напускане, затворен мач, планиран reload. Латчът не се разчита на
// 10-минутната горна граница.

import type { NetFlagsStore } from '../netFlags'
import type { AdapterRestoreResult, Handshake, LostInfo, ReconnectAdapter } from './reconnectAdapter'
import type { ReconnectNowResult, ReconnectReason } from './transportControl'
import type { LudoBarView } from './ludoConnectionBar'
import { createLudoEndResolve, type LudoEndResolve, type LudoEndResolveSnapshot, type LudoMatchStatusReply } from './ludoEndResolve'

/** „Опитай отново“ се показва след толкова прекъсване (кратките прекъсвания не мигат с бутон). */
export const LUDO_RETRY_BUTTON_DELAY_MS = 5_000
/** „Свързване…“ — най-много толкова, после опитът е неуспешен. */
export const LUDO_RETRY_ATTEMPT_TIMEOUT_MS = 10_000
/** Срок за авторитетно състояние след отворен сокет; после се пита наново и опитът се брои за неуспешен. */
export const LUDO_SYNC_TIMEOUT_MS = 10_000
/** Минимум между изрични опити (в съгласие с TransportControl). */
export const LUDO_RETRY_MIN_INTERVAL_MS = 2_000
/** След толкова неуспешни опита се показва „Презареди страницата“. */
export const LUDO_RELOAD_AFTER_FAILED_ATTEMPTS = 2

export type LudoMatchView = { matchId: string; status: 'in_progress' | 'finished'; revision: number }

export type LudoReconnectDeps = {
  flags: Pick<NetFlagsStore, 'isEnabled' | 'beginCycle' | 'endCycle'>
  now: () => number
  setTimeout: (callback: () => void, delayMs: number) => unknown
  clearTimeout: (id: unknown) => void
  /** Мачът на този играч (само участник; зрител → null). */
  getMatch: () => LudoMatchView | null
  getExpectedProfileId: () => string | null
  setInputLocked: (locked: boolean) => void
  /** ludo_game_state_request; false — сокетът не е OPEN. */
  requestResync: () => boolean
  requestStatus: (matchId: string) => boolean
  requestGamesList: () => boolean
  /** Финалният прозорец за мач, потвърден като приключил само по B3/списък (без пълен снапшот). */
  presentConfirmedEnd: (winnerProfileId: string | null) => void
  /** Затваря мача ЛОКАЛНО и връща към списъка — БЕЗ leave_ludo_match (не се напуска/губи мач). */
  exitToGames: () => void
  reconnectNow: (reason: ReconnectReason) => ReconnectNowResult
  /** Изричният избор „Презареди страницата“. */
  reload: () => void
  isSocketOpen: () => boolean
  renderBar: (view: LudoBarView) => void
  /** Телеметрия (по желание). */
  onOutageBegin?: () => void
  onRecovered?: () => void
}

export type LudoReconnect = {
  adapter: ReconnectAdapter
  /** Участник в мач И ефективен `ludoCtx` (латчнат през цикъл) — основание за пътя `ludo-reconnect`/`ludo-resync`. */
  isContextActive: () => boolean
  handleLost: (info: LostInfo) => boolean
  onSocketOpened: () => void
  onConnected: (handshake: Handshake) => void
  /**
   * Авторитетно `ludo_game_state` по текущата връзка. Потвърждава само ако: връзката е проверена (`connected.profileId` = очаквания),
   * мачът е текущият и снапшотът не е по-стар от държаното състояние (`revision`; равен е валиден — нищо не се е променило).
   */
  onStateConfirmed: (matchId: string, revision?: number) => void
  /** `ludo_match_not_found` (код на грешка) докато има монтиран мач. */
  onNotFound: () => void
  onStatus: (reply: LudoMatchStatusReply) => void
  onGamesList: (finishedMatchIds: readonly string[]) => void
  /** Мачът е монтиран/разрушен (onActiveGameViewChanged). */
  onGameViewChanged: () => void
  /** Планиран е reload (ReloadGate прие решение 'reload'). */
  onReloadScheduled: () => void
  retryClick: () => void
  reloadClick: () => void
  recheckClick: () => void
  exitClick: () => void
  /** Диагностика/тестове. */
  getPhase: () => 'idle' | 'lost' | 'syncing' | 'resolving'
  isCycleActive: () => boolean
  getFailedAttempts: () => number
  hasPendingTimers: () => boolean
}

export function createLudoReconnect(deps: LudoReconnectDeps): LudoReconnect {
  let phase: 'idle' | 'lost' | 'syncing' | 'resolving' = 'idle'
  let cycleActive = false
  let failedAttempts = 0
  let retryAttempt: { startedAt: number; failed: boolean } | null = null
  let lastRetryAt: number | null = null
  let retryButtonDue = false
  let connectionVerified = false
  let endedConfirmed = false
  let restoreResolver: ((result: AdapterRestoreResult) => void) | null = null
  const timers = { retryDelay: null as unknown, attempt: null as unknown, sync: null as unknown }

  const resolve: LudoEndResolve = createLudoEndResolve({
    requestStatus: (matchId) => deps.requestStatus(matchId),
    requestGamesList: () => deps.requestGamesList(),
    requestResync: () => { deps.requestResync() },
    now: deps.now,
    setTimeout: deps.setTimeout,
    clearTimeout: deps.clearTimeout,
    onChange: (snapshot) => onResolveChange(snapshot),
  })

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

  /** Започва цикъл (клас A латч) само ако изискваният флаг е ефективен; връща латчнатата стойност. */
  function ensureCycle(required: 'ludoCtx' | 'ludoEndResolve'): boolean {
    if (!cycleActive) {
      if (!deps.flags.isEnabled(required)) return false
      deps.flags.beginCycle()
      cycleActive = true
    }
    return deps.flags.isEnabled(required)
  }

  /** ЕДИНСТВЕНОТО място, което затваря цикъл: endCycle() точно веднъж, без останали таймери/лента/резолвъри. */
  function finish(result: AdapterRestoreResult, options: { unlock?: boolean } = {}): void {
    clearTimer('retryDelay')
    clearTimer('attempt')
    clearTimer('sync')
    phase = 'idle'
    failedAttempts = 0
    retryAttempt = null
    lastRetryAt = null
    retryButtonDue = false
    resolve.cancel() // connectionVerified е свойство на връзката, не на цикъла — не се нулира тук
    deps.renderBar({ kind: 'hidden' })
    if (options.unlock !== false) deps.setInputLocked(false)
    if (cycleActive) {
      cycleActive = false
      deps.flags.endCycle()
    }
    const pending = restoreResolver
    restoreResolver = null
    pending?.(result)
  }

  function noteFailedAttempt(): void {
    failedAttempts += 1
  }

  function renderLost(): void {
    if (phase !== 'lost' && phase !== 'syncing') return
    deps.renderBar({
      kind: phase,
      retryVisible: retryButtonDue || failedAttempts > 0 || retryAttempt !== null,
      retryBusy: retryAttempt !== null && !retryAttempt.failed,
      reloadVisible: failedAttempts >= LUDO_RELOAD_AFTER_FAILED_ATTEMPTS,
    })
  }

  function failRetryAttempt(): void {
    if (retryAttempt === null || retryAttempt.failed) return
    retryAttempt.failed = true
    clearTimer('attempt')
    noteFailedAttempt()
    retryAttempt = null
  }

  function onResolveChange(snapshot: LudoEndResolveSnapshot): void {
    if (!cycleActive || snapshot.state === 'idle') return
    switch (snapshot.state) {
      case 'checking':
      case 'unresolved':
        phase = 'resolving'
        deps.renderBar(snapshot.state === 'unresolved' && snapshot.final ? { kind: 'unresolved' } : { kind: 'checking' })
        return
      case 'active':
        // B3: мачът тече — не е приключил; чака се новото авторитетно състояние.
        phase = 'syncing'
        arm('sync', LUDO_SYNC_TIMEOUT_MS, onSyncTimeout)
        renderLost()
        return
      case 'left':
        phase = 'resolving'
        deps.renderBar({ kind: 'left' })
        return
      case 'ended_confirmed':
        endedConfirmed = true
        try {
          deps.presentConfirmedEnd(snapshot.winnerProfileId)
        } finally {
          // Състоянието е определено; входът остава заключен до затваряне на мача (финалният прозорец е модален).
          finish('refused', { unlock: false })
        }
        return
    }
  }

  function onSyncTimeout(): void {
    if (!cycleActive || (phase !== 'syncing' && phase !== 'lost')) return
    if (retryAttempt !== null && !retryAttempt.failed) failRetryAttempt() // един опит — едно отчитане
    else noteFailedAttempt()
    if (deps.isSocketOpen()) {
      deps.requestResync()
      arm('sync', LUDO_SYNC_TIMEOUT_MS, onSyncTimeout)
    }
    renderLost()
  }

  const adapter: ReconnectAdapter = {
    id: 'ludo',
    isActive: () => deps.getMatch() !== null,
    onTransportLost: (info) => { handleLost(info) },
    onTransportRestored: (handshake) => {
      onConnected(handshake)
      return new Promise<AdapterRestoreResult>((done) => {
        if (!cycleActive) {
          done('resumed')
          return
        }
        const previous = restoreResolver
        restoreResolver = (result) => {
          previous?.(result)
          done(result)
        }
      })
    },
    isDirty: () => false,
    ui: {
      showLost: () => renderLost(),
      showRestored: () => deps.renderBar({ kind: 'hidden' }),
    },
  }

  function handleLost(_info: LostInfo): boolean {
    if (deps.getMatch() === null) return false
    const wasActive = cycleActive
    if (!ensureCycle('ludoCtx')) return false
    if (!wasActive) deps.onOutageBegin?.()
    // Проверка по затворен сокет няма смисъл — ще се поднови след потвърдена връзка (нов `ludo_game_state_request`).
    resolve.cancel()
    clearTimer('sync')
    connectionVerified = false
    if (retryAttempt !== null) failRetryAttempt() // сокетът падна по време на изричен опит
    phase = 'lost'
    deps.setInputLocked(true)
    if (timers.retryDelay === null && !retryButtonDue) {
      arm('retryDelay', LUDO_RETRY_BUTTON_DELAY_MS, () => {
        retryButtonDue = true
        renderLost()
      })
    }
    renderLost()
    return true
  }

  function onSocketOpened(): void {
    if (!cycleActive || phase === 'idle' || phase === 'resolving') return
    phase = 'syncing'
    arm('sync', LUDO_SYNC_TIMEOUT_MS, onSyncTimeout)
    renderLost()
  }

  function onConnected(handshake: Handshake): void {
    const expected = deps.getExpectedProfileId()
    connectionVerified = expected !== null && handshake.profileId === expected
  }

  function onStateConfirmed(matchId: string, revision?: number): void {
    if (!cycleActive || phase === 'idle' || phase === 'lost') return
    // Само от проверена връзка: чужд профил/непотвърден `connected` не отключва входа.
    if (!connectionVerified) return
    const match = deps.getMatch()
    if (match === null || match.matchId !== matchId) return
    // Остарял снапшот (по-ниска ревизия от държаната; контролерът го е отхвърлил) не е „актуално авторитетно състояние“.
    if (revision !== undefined && revision < match.revision) return
    deps.onRecovered?.()
    finish('resumed')
  }

  function onNotFound(): void {
    const match = deps.getMatch()
    // Локално приключил мач: финалният прозорец вече е/ще бъде показан — „не е намерена“ е очаквана след retention.
    if (match === null || match.status === 'finished' || endedConfirmed) return
    if (!ensureCycle('ludoEndResolve')) return
    phase = 'resolving'
    clearTimer('sync')
    deps.setInputLocked(true)
    deps.renderBar({ kind: 'checking' })
    resolve.start(match.matchId)
  }

  function onStatus(reply: LudoMatchStatusReply): void {
    if (!cycleActive) return
    // B3 се зачита само върху ПРОВЕРЕНА връзка (connected.profileId = очаквания профил); иначе — като `unknown`.
    resolve.onStatus(connectionVerified ? reply : { matchId: reply.matchId, state: 'unknown' })
  }

  function onGamesList(finishedMatchIds: readonly string[]): void {
    if (!cycleActive) return
    resolve.onGamesList({ finishedMatchIds: connectionVerified ? finishedMatchIds : [] })
  }

  function onGameViewChanged(): void {
    if (deps.getMatch() === null) {
      endedConfirmed = false
      finish('refused')
    }
  }

  function retryClick(): void {
    if (!cycleActive || (phase !== 'lost' && phase !== 'syncing')) return
    if (retryAttempt !== null && !retryAttempt.failed) return
    const current = deps.now()
    if (lastRetryAt !== null && current - lastRetryAt < LUDO_RETRY_MIN_INTERVAL_MS) return
    lastRetryAt = current
    retryAttempt = { startedAt: current, failed: false }
    deps.reconnectNow('user_retry')
    if (deps.isSocketOpen()) deps.requestResync()
    arm('attempt', LUDO_RETRY_ATTEMPT_TIMEOUT_MS, () => {
      failRetryAttempt()
      renderLost()
    })
    renderLost()
  }

  function reloadClick(): void {
    if (!cycleActive) return
    if (failedAttempts < LUDO_RELOAD_AFTER_FAILED_ATTEMPTS) return
    finish('needsReload', { unlock: false })
    deps.reload()
  }

  function recheckClick(): void {
    if (!cycleActive || phase !== 'resolving') return
    resolve.retry()
  }

  function exitClick(): void {
    if (!cycleActive) return
    finish('refused')
    deps.exitToGames()
  }

  function onReloadScheduled(): void {
    if (cycleActive) finish('needsReload', { unlock: false })
  }

  return {
    adapter,
    isContextActive: () => deps.getMatch() !== null && deps.flags.isEnabled('ludoCtx'),
    handleLost,
    onSocketOpened,
    onConnected,
    onStateConfirmed,
    onNotFound,
    onStatus,
    onGamesList,
    onGameViewChanged,
    onReloadScheduled,
    retryClick,
    reloadClick,
    recheckClick,
    exitClick,
    getPhase: () => phase,
    isCycleActive: () => cycleActive,
    getFailedAttempts: () => failedAttempts,
    hasPendingTimers: () => timers.retryDelay !== null || timers.attempt !== null || timers.sync !== null || resolve.hasPendingTimer(),
  }
}

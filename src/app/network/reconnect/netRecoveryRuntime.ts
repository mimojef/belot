// Свързва частите на net-recovery S1Φ в едно място за main.ts (ARCHITECTURE A§2):
//   netFlags хранилище · ReloadGate-core · регистър на адаптерите · телеметрия ·
//   наблюдатели (скрито време, брой табове).
//
// Всичко е ПАСИВНО: без таймери, без нов мрежов трафик освен кохортното резюме при
// hidden/pagehide, без промяна на решенията. С всички флагове 0 и без ендпоинт клиентът
// не прави нищо допълнително. Модулът няма импорти от игри.

import type { OfflineReloadDetail, OfflineReloadVia } from '../socketReconnectPolicy'
import { createNetFlagsStore, type NetFlagsStore } from '../netFlags'
import { createHiddenTimeTracker } from './hiddenTimeTracker'
import { createNetTelemetry, type NetDiagCounter, type NetTelemetry, type TelemetryContext } from './netTelemetry'
import { createReconnectAdapterRegistry, type ReconnectAdapterRegistry } from './reconnectAdapter'
import { createTransportControl, type TransportClientLike, type TransportControl } from './transportControl'
import { createReloadGate, type ReloadConnState, type ReloadContextId, type ReloadGate, type ReloadPolicy } from './reloadGate'
import { createTabPresence, type TabPresence } from './tabPresence'

/** Сокет, който е бил отворен поне толкова, преди да се затвори, започва нов епизод на прекъсване. */
export const NET_EPISODE_STABLE_MS = 10_000

export type NetRecoveryRuntimeDeps = {
  build: string
  /** Контекстът на страницата в момента (лоби/игра). Изключение → 'none'. */
  getContext: () => ReloadContextId
  getConnState: () => ReloadConnState
  getApiBaseUrl: () => string
  isPageUnloading: () => boolean
  getLayout: () => 'm' | 'd'
  isStandalone: () => boolean
  buildOfflineReloadUrl: (now: number, via: OfflineReloadVia, detail?: OfflineReloadDetail) => string
  /** Текущият WS клиент (за TransportControl) и отмяна на чакащия backoff на legacy пътя. */
  getTransportClient: () => TransportClientLike
  cancelPendingReconnect: () => void
  /** Подмяна на глобалите (тестове). */
  env?: {
    document: Pick<Document, 'visibilityState' | 'addEventListener'>
    window: Pick<Window, 'addEventListener' | 'location'>
    now: () => number
    setTimeout: (callback: () => void, delayMs: number) => unknown
    clearNavigationCache: () => Promise<unknown> | null
    sendBeacon?: (url: string, body: string) => boolean
    fetchKeepalive?: (url: string, body: string) => void
    createTabPresence?: () => TabPresence
    storage?: () => { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void } | null
  }
  policy?: ReloadPolicy
}

export type NetRecoveryRuntime = {
  flags: NetFlagsStore
  reloadGate: ReloadGate
  adapters: ReconnectAdapterRegistry
  telemetry: NetTelemetry
  /** Изрично свързване (single-flight). В S1Φ никой съществуващ път не го вика — виж transportControl.ts. */
  transport: TransportControl
  /** `connected` → авторитетно състояние на флаговете (липсва → всичко изключено). */
  applyConnected: (raw: unknown) => void
  /** `net_flags` → live промяна. */
  applyLive: (message: unknown) => boolean
  onSocketOpened: () => void
  onSocketClosed: () => void
  /** Започва тихо възстановяване в лоби контекст. */
  onLobbyOutageBegin: () => void
  /** Тихото възстановяване в лоби контекст приключи успешно. */
  onLobbyRecovered: () => void
  /** S1Б: започва възстановяване в мач на „Човече“ (броячи lu_outage). */
  onLudoOutageBegin: () => void
  /** S1Б: възстановяването в мач на „Човече“ приключи успешно (lu_softOk + време за възстановяване). */
  onLudoRecovered: () => void
  /** Потребителят натисна „Опитай отново“. */
  onRetryClick: () => void
  getHiddenSeconds: () => number
}

function toTelemetryContext(context: ReloadContextId): TelemetryContext {
  return context === 'lobby' ? 'lb' : context === 'ludo' ? 'lu' : 'ot'
}

function prefixFor(context: ReloadContextId): 'lb_' | 'lu_' | null {
  return context === 'lobby' ? 'lb_' : context === 'ludo' ? 'lu_' : null
}

export function createNetRecoveryRuntime(deps: NetRecoveryRuntimeDeps): NetRecoveryRuntime {
  const env = deps.env ?? {
    document,
    window,
    now: () => Date.now(),
    setTimeout: (callback: () => void, delayMs: number) => window.setTimeout(callback, delayMs),
    clearNavigationCache: () => ('caches' in window ? caches.delete('navigation-cache') : null),
    sendBeacon: (url: string, body: string) => typeof navigator.sendBeacon === 'function' && navigator.sendBeacon(url, body),
    fetchKeepalive: (url: string, body: string) => {
      void fetch(url, { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }).catch(() => {})
    },
  }

  const flags = createNetFlagsStore()
  const adapters = createReconnectAdapterRegistry()
  const tabs = (env.createTabPresence ?? createTabPresence)()
  const hidden = createHiddenTimeTracker({ isHidden: () => env.document.visibilityState === 'hidden', now: env.now })

  function safeContext(): ReloadContextId {
    try {
      return deps.getContext()
    } catch {
      return 'none'
    }
  }

  function countFor(name: 'outage' | 'softOk' | 'reloadAuto' | 'reloadUser' | 'retryClick', context: ReloadContextId): void {
    const prefix = prefixFor(context)
    if (prefix === null) return
    telemetry.count(`${prefix}${name}` as NetDiagCounter)
  }

  function sendSummary(body: string): void {
    const url = `${deps.getApiBaseUrl()}/api/net-diag/summary`
    try {
      if (env.sendBeacon?.(url, body) === true) return
      env.fetchKeepalive?.(url, body)
    } catch {
      // Телеметрията никога не хвърля към приложението.
    }
  }

  const telemetry = createNetTelemetry({
    now: env.now,
    isEnabled: () => flags.isEnabled('telemetry'),
    getFlagNames: () => flags.getEnabledNames(),
    getContext: () => toTelemetryContext(safeContext()),
    isHidden: () => env.document.visibilityState === 'hidden',
    build: deps.build,
    getLayout: deps.getLayout,
    isStandalone: deps.isStandalone,
    send: sendSummary,
    getStorage: env.storage,
  })

  const reloadGate = createReloadGate({
    now: env.now,
    buildUrl: deps.buildOfflineReloadUrl,
    clearNavigationCache: env.clearNavigationCache,
    navigate: (url) => env.window.location.replace(url),
    setTimeout: env.setTimeout,
    isPageUnloading: deps.isPageUnloading,
    policy: deps.policy,
    getFields: () => ({
      ctx: safeContext(),
      hid: hidden.getHiddenSeconds(),
      conn: deps.getConnState(),
      dirty: adapters.isDirty() ? 1 : 0,
      tabs: tabs.count(),
    }),
    onDecision: ({ via, outcome, fields }) => {
      if (outcome !== 'reload') return
      countFor(via === 'retry' ? 'reloadUser' : 'reloadAuto', fields.ctx)
    },
  })

  const transport = createTransportControl({ getClient: deps.getTransportClient, cancelPendingReconnect: deps.cancelPendingReconnect, now: env.now })

  let lastOpenedAt: number | null = null
  let episodeStartedAt: number | null = null
  let outageStartedAt: number | null = null
  let ludoOutageStartedAt: number | null = null

  env.document.addEventListener('visibilitychange', () => {
    hidden.onVisibilityChange()
    telemetry.onVisibilityChange()
    if (env.document.visibilityState === 'hidden') telemetry.flush('hidden')
  })
  env.window.addEventListener('pagehide', () => {
    tabs.leave()
    telemetry.flush('pagehide')
  })
  env.window.addEventListener('pageshow', (event) => {
    if ((event as PageTransitionEvent).persisted === true) tabs.announce()
  })

  return {
    flags,
    reloadGate,
    adapters,
    telemetry,
    transport,
    applyConnected: (raw) => flags.applyConnected(raw),
    applyLive: (message) => flags.applyLive(message),
    onSocketOpened() {
      lastOpenedAt = env.now()
    },
    onSocketClosed() {
      const current = env.now()
      const wasStable = lastOpenedAt !== null && current - lastOpenedAt >= NET_EPISODE_STABLE_MS
      if (episodeStartedAt === null || wasStable) {
        episodeStartedAt = current
        hidden.markWindow()
      }
    },
    onLobbyOutageBegin() {
      if (outageStartedAt !== null) return // поредният срив в същото прекъсване не е ново прекъсване
      outageStartedAt = env.now()
      countFor('outage', 'lobby')
    },
    onLobbyRecovered() {
      if (outageStartedAt !== null) telemetry.recordRecoveryMs(env.now() - outageStartedAt)
      outageStartedAt = null
      countFor('softOk', 'lobby')
    },
    onLudoOutageBegin() {
      // Вика се само при начало на цикъл (ludoReconnect) — всеки цикъл е отделно прекъсване.
      ludoOutageStartedAt = env.now()
      countFor('outage', 'ludo')
    },
    onLudoRecovered() {
      if (ludoOutageStartedAt !== null) telemetry.recordRecoveryMs(env.now() - ludoOutageStartedAt)
      ludoOutageStartedAt = null
      countFor('softOk', 'ludo')
    },
    onRetryClick() {
      countFor('retryClick', safeContext())
    },
    getHiddenSeconds: () => hidden.getHiddenSeconds(),
  }
}

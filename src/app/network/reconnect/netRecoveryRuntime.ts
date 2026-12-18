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
import { createReloadGate, isCurrentUrlReload, type ReloadConnState, type ReloadContextId, type ReloadGate, type ReloadPendingInfo, type ReloadPolicy } from './reloadGate'
import { createReloadDirtyRegistry, type ReloadDirtyRegistry } from './reloadDirtyProviders'
import { createReloadLease, type LeaseLocks, type LeaseStorage } from './reloadLease'
import { createReloadLoopGuard, type LoopGuardStorage } from './reloadLoopGuard'
import { createReloadPolicy } from './reloadPolicy'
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
    /** S2А: хранилище на lease между табове (localStorage). */
    localStorage?: () => LeaseStorage | null
    /** S2А: хранилище на loop guard (sessionStorage — оцелява при reload на същия таб). */
    sessionStorage?: () => LoopGuardStorage | null
    /** S2А: Web Locks за критичната секция на lease; null → без заключване. */
    locks?: () => LeaseLocks | null
    /** S2А: идентификатор на страницата за lease (не е идентификатор на потребител). */
    instanceId?: string
  }
  /** Подмяна на политиката (тестове). По подразбиране — P1 политиката на флага `reloadPolicy`. */
  policy?: ReloadPolicy
  /** S2А: „епоха“ на причината за reload — промяна от заявката до прегледа на отложеното решение значи, че е възстановено по друг път. */
  getReasonEpoch?: (via: OfflineReloadVia) => number
  /** S2А: все още ли е актуална причината на отложен reload (напр. още има неразрешено прекъсване). */
  isReasonCurrent?: (via: OfflineReloadVia, detail: OfflineReloadDetail | undefined) => boolean
  /**
   * S2В: небезопасно ли е състоянието за презареждане на текущата страница по тази причина (`pwa_update`/`chunk_failure`):
   * търсене, покани, неготово зареждане/връзка и пр. (играта, чернови, мач, чакалня и глас се четат от ctx и доставчиците).
   */
  isPwaUnsafe?: (via: OfflineReloadVia) => boolean
  /** S2А: запис на чернови преди reload (при `user_confirmed` и при включен `reloadPolicy`). */
  saveBeforeReload?: () => void
  /** S2А: навигацията е отказана в последния момент (друг таб) — извикващият сваля флаговете си за „насрочен reload“. */
  onReloadAborted?: (via: OfflineReloadVia) => void
  /** S2А: чакащото отложено решение се появи/изчезна. */
  onReloadPendingChange?: (pending: ReloadPendingInfo | null) => void
}

export type NetRecoveryRuntime = {
  flags: NetFlagsStore
  reloadGate: ReloadGate
  adapters: ReconnectAdapterRegistry
  telemetry: NetTelemetry
  /** Изрично свързване (single-flight). В S1Φ никой съществуващ път не го вика — виж transportControl.ts. */
  transport: TransportControl
  /** S2А: доставчици на „dirty“ за ReloadGate P1 (регистрират се от main.ts; Белот/Свара не регистрират). */
  dirtyProviders: ReloadDirtyRegistry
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
  /**
   * S2Б: лоби прекъсването е ИЗОСТАВЕНО, защото контекстът напусна лобито (игра/зрител е поела). Затваря се в телеметрията
   * като „изоставено“ — не е възстановено (без `lb_softOk`, без запис във времето за възстановяване), а следващото лоби
   * прекъсване започва ново (`lb_outage`, отчита се от своето начало), вместо да се брои като продължение на изоставеното.
   */
  onLobbyOutageAbandoned: () => void
  /** S1Б: започва възстановяване в мач на „Човече“ (броячи lu_outage). */
  onLudoOutageBegin: () => void
  /** S1Б: възстановяването в мач на „Човече“ приключи успешно (lu_softOk + време за възстановяване). */
  onLudoRecovered: () => void
  /** Потребителят натисна „Опитай отново“. */
  onRetryClick: () => void
  getHiddenSeconds: () => number
}

function defaultLocalStorage(): LeaseStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function defaultSessionStorage(): LoopGuardStorage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}

function defaultLocks(): LeaseLocks | null {
  try {
    return typeof navigator !== 'undefined' && typeof navigator.locks?.request === 'function' ? (navigator.locks as unknown as LeaseLocks) : null
  } catch {
    return null
  }
}

function randomInstanceId(): string {
  try {
    const bytes = new Uint8Array(8)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  } catch {
    return String(Math.random()).slice(2, 14)
  }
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

  // S2А: ReloadGate P1. Всичко е пасивно при изключен флаг `reloadPolicy`: политиката връща 'reload' без да докосва
  // хранилища, доставчиците се четат само при решение и няма нови таймери.
  const dirtyProviders = createReloadDirtyRegistry()
  const policy =
    deps.policy ??
    createReloadPolicy({
      isEnabled: () => flags.isEnabled('reloadPolicy'),
      dirty: dirtyProviders,
      loopGuard: createReloadLoopGuard({ getStorage: env.sessionStorage ?? defaultSessionStorage, now: env.now }),
      lease: createReloadLease({
        getStorage: env.localStorage ?? defaultLocalStorage,
        now: env.now,
        instanceId: env.instanceId ?? randomInstanceId(),
        getLocks: env.locks ?? defaultLocks,
        setTimeout: env.setTimeout,
      }),
      // S2В: `pwa_update`/`chunk_failure` (флаг `pwaSafe`, клас B). `chunk_failure` има свой журнал: 1 за 10 мин и fail-closed.
      pwa: {
        isEnabled: () => flags.isEnabled('pwaSafe'),
        isUnsafe: (via) => {
          try {
            return deps.isPwaUnsafe?.(via) === true
          } catch {
            return false
          }
        },
        chunkGuard: createReloadLoopGuard({
          getStorage: env.sessionStorage ?? defaultSessionStorage,
          now: env.now,
          storageKey: 'pika.net.chunk.reload.log',
          max: 1,
          failClosed: true,
        }),
      },
    })

  const reloadGate = createReloadGate({
    now: env.now,
    buildUrl: deps.buildOfflineReloadUrl,
    clearNavigationCache: env.clearNavigationCache,
    navigate: (url) => env.window.location.replace(url),
    reloadCurrent: () => env.window.location.reload(),
    setTimeout: env.setTimeout,
    isPageUnloading: deps.isPageUnloading,
    policy,
    getFields: () => ({
      ctx: safeContext(),
      hid: hidden.getHiddenSeconds(),
      conn: deps.getConnState(),
      // С включен `reloadPolicy` полето отразява и новите доставчици; иначе — както досега (само адаптерите).
      dirty: adapters.isDirty() || (flags.isEnabled('reloadPolicy') && dirtyProviders.isDirty()) ? 1 : 0,
      tabs: tabs.count(),
    }),
    onDecision: ({ via, outcome, fields }) => {
      if (outcome !== 'reload') return
      if (isCurrentUrlReload(via)) return // обновяването/chunk не е прекъсване на лобито/мача — не влиза в KPI на reload-ите
      countFor(via === 'retry' || via === 'user_confirmed' ? 'reloadUser' : 'reloadAuto', fields.ctx)
    },
    isHidden: () => env.document.visibilityState === 'hidden',
    getReasonEpoch: deps.getReasonEpoch,
    isReasonCurrent: deps.isReasonCurrent,
    beforeReload: (via) => {
      if (via === 'user_confirmed' || flags.isEnabled('reloadPolicy') || (isCurrentUrlReload(via) && flags.isEnabled('pwaSafe'))) deps.saveBeforeReload?.()
    },
    onAborted: deps.onReloadAborted,
    onPendingChange: deps.onReloadPendingChange,
  })

  const transport = createTransportControl({ getClient: deps.getTransportClient, cancelPendingReconnect: deps.cancelPendingReconnect, now: env.now })

  let lastOpenedAt: number | null = null
  let episodeStartedAt: number | null = null
  let outageStartedAt: number | null = null
  let ludoOutageStartedAt: number | null = null

  env.document.addEventListener('visibilitychange', () => {
    hidden.onVisibilityChange()
    telemetry.onVisibilityChange()
    if (env.document.visibilityState === 'hidden') {
      telemetry.flush('hidden')
      // S2А: скритата страница е „чист момент“ за отложен reload (преглед по събитие, без таймер).
      reloadGate.reevaluate('visibility')
    }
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
    dirtyProviders,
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
    onLobbyOutageAbandoned() {
      outageStartedAt = null // без recordRecoveryMs и без softOk: изоставеното не е възстановено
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

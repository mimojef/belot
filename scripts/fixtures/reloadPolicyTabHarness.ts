// net-recovery S2А — браузърен fixture за ИСТИНСКИТЕ ReloadGate + политика + lease + loop guard
// (само тест; не е част от приложението). Реални localStorage / sessionStorage / Web Locks в Chromium;
// навигацията е заменена със запис, за да може няколко таба в един контекст да се състезават безопасно.
//   ?id=<идентификатор на таба>   ?locks=0 → без Web Locks (проверка на резервния протокол)
import { createReloadGate, type ReloadGate } from '/src/app/network/reconnect/reloadGate.ts'
import { createReloadPolicy } from '/src/app/network/reconnect/reloadPolicy.ts'
import { createReloadLease, RELOAD_LEASE_KEY, type LeaseLocks } from '/src/app/network/reconnect/reloadLease.ts'
import { createReloadLoopGuard, RELOAD_LOOP_STORAGE_KEY } from '/src/app/network/reconnect/reloadLoopGuard.ts'
import { createReloadDirtyRegistry, isEditableTextFocused } from '/src/app/network/reconnect/reloadDirtyProviders.ts'
import { buildOfflineReloadUrl, type OfflineReloadVia } from '/src/app/network/socketReconnectPolicy.ts'

const params = new URLSearchParams(window.location.search)
const tabId = params.get('id') ?? Math.random().toString(36).slice(2, 8)
const useLocks = params.get('locks') !== '0'

type Built = { gate: ReloadGate; navigations: string[]; aborted: number; decisions: string[] }
let current: Built | null = null
let generation = 0

function build(): Built {
  generation += 1
  const dirty = createReloadDirtyRegistry()
  dirty.register({ id: 'composer_focus', isDirty: () => isEditableTextFocused(document) })
  const built: Built = { navigations: [], aborted: 0, decisions: [], gate: null as unknown as ReloadGate }
  const policy = createReloadPolicy({
    isEnabled: () => true,
    dirty,
    loopGuard: createReloadLoopGuard({ getStorage: () => sessionStorage, now: () => Date.now() }),
    lease: createReloadLease({
      getStorage: () => localStorage,
      now: () => Date.now(),
      instanceId: `${tabId}-${generation}`,
      getLocks: () => (useLocks && typeof navigator.locks?.request === 'function' ? (navigator.locks as unknown as LeaseLocks) : null),
      setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
    }),
  })
  built.gate = createReloadGate({
    now: () => Date.now(),
    buildUrl: buildOfflineReloadUrl,
    clearNavigationCache: () => ('caches' in window ? caches.delete('navigation-cache') : null),
    navigate: (url) => { built.navigations.push(url) },
    setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
    isPageUnloading: () => false,
    policy,
    getFields: () => ({ ctx: 'lobby', hid: 0, conn: 'o', dirty: dirty.isDirty() ? 1 : 0, tabs: 1 }),
    isHidden: () => document.visibilityState === 'hidden',
    getReasonEpoch: () => 0,
    onAborted: () => { built.aborted += 1 },
    onDecision: (event) => { built.decisions.push(`${event.via}:${event.outcome}`) },
  })
  return built
}

function fresh(): void {
  current?.gate.cancelPending()
  localStorage.removeItem(RELOAD_LEASE_KEY)
  sessionStorage.removeItem(RELOAD_LOOP_STORAGE_KEY)
  current = build()
}
// ?keep=1 — не чисти общите хранилища при зареждане (проверка, че loop guard оцелява реален reload на таба).
if (params.get('keep') === '1') current = build()
else fresh()

;(window as unknown as { __rp: unknown }).__rp = {
  tabId,
  fresh,
  /** Само изчиства състоянието на gate-а на този таб (не пипа общото lease). */
  rebuild: () => { current?.gate.cancelPending(); current = build() },
  request: (via: OfflineReloadVia) => current!.gate.request(via).outcome,
  reevaluate: () => current!.gate.reevaluate('manual'),
  navigations: () => current!.navigations.length,
  navigationUrls: () => current!.navigations.slice(),
  aborted: () => current!.aborted,
  pending: () => current!.gate.getPending(),
  decisions: () => current!.decisions.slice(),
  lease: () => localStorage.getItem(RELOAD_LEASE_KEY),
  loopLog: () => sessionStorage.getItem(RELOAD_LOOP_STORAGE_KEY),
  hasLocks: () => typeof navigator.locks?.request === 'function',
}

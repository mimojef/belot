// net-recovery S2В — браузърен fixture: ИСТИНСКИТЕ initPwa (src/pwa.ts) + vite-plugin-pwa registerSW + workbox-window + ИСТИНСКИЯТ
// Service Worker, ReloadGate + политика + контролер + координатор, както ги окабелява src/main.ts (само тест; не е част от приложението).
// Навигацията НЕ е подменена: reload-ът е истинският (броят се в sessionStorage по таб).
//   ?id=<таб>  ?flag=0 → флагът pwaSafe изключен  ?legacyInit=1 → initPwa(cb) БЕЗ опции (досегашното поведение на библиотеката)
import { initPwa } from '/src/pwa.ts'
import { createNetRecoveryRuntime } from '/src/app/network/reconnect/netRecoveryRuntime.ts'
import { createPwaReloadController } from '/src/app/network/reconnect/pwaReloadController.ts'
import { isCurrentUrlReload } from '/src/app/network/reconnect/reloadGate.ts'
import { isEditableTextFocused } from '/src/app/network/reconnect/reloadDirtyProviders.ts'
import { buildOfflineReloadUrl } from '/src/app/network/socketReconnectPolicy.ts'
import * as coordinator from '/src/pwaUpdateCoordinator.ts'

const params = new URLSearchParams(window.location.search)
const tabId = params.get('id') ?? 'x'
const flagOn = params.get('flag') !== '0'
const legacyInit = params.get('legacyInit') === '1'

const boots = Number(sessionStorage.getItem('pw.boots') ?? '0') + 1
sessionStorage.setItem('pw.boots', String(boots))

const events: string[] = []
/** Журналът оцелява при reload (sessionStorage на таба): `<зареждане>:<събитие>`. */
function record(entry: string): void {
  events.push(entry)
  try {
    const all = JSON.parse(sessionStorage.getItem('pw.log') ?? '[]') as string[]
    all.push(`${boots}:${entry}`)
    sessionStorage.setItem('pw.log', JSON.stringify(all))
  } catch { /* без значение */ }
}
const state = { ctx: 'lobby' as 'lobby' | 'belot', unloading: false }
let forcedVisibility: DocumentVisibilityState | null = null
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => forcedVisibility ?? 'visible' })
window.addEventListener('pagehide', () => { state.unloading = true })
window.addEventListener('beforeunload', () => { state.unloading = true })

const safetyState = (): coordinator.PwaUpdateSafetyState => ({
  bootstrapComplete: true, hasActiveRoom: state.ctx === 'belot', isSearching: false, hasPrivateRoomInvite: false, hasQueuedPrivateRoomInvites: false,
  isInPrivateRoomsScreen: false, isConnected: true, isReconnecting: false, hasActiveLudoMatch: false, hasActiveSvaraMatch: false,
  hasPrivateRoomMembership: false, hasActiveVoice: false, hasDirtyInput: flagOn && isEditableTextFocused(document),
})

const client = { connect: () => {}, abortConnecting: () => false, getConnectionInfo: () => ({ state: 'open' as const, epoch: 1, startedAt: 0 }) }
const runtime = createNetRecoveryRuntime({
  build: 'e2e', getContext: () => state.ctx, getConnState: () => 'o', getApiBaseUrl: () => '', isPageUnloading: () => state.unloading, getLayout: () => 'd', isStandalone: () => false,
  buildOfflineReloadUrl, getTransportClient: () => client, cancelPendingReconnect: () => {},
  getReasonEpoch: () => 0,
  isReasonCurrent: (via) => (isCurrentUrlReload(via) ? controller.isReasonCurrent(via as 'pwa_update' | 'chunk_failure') : true),
  isPwaUnsafe: (via) => (via === 'chunk_failure' ? !coordinator.isPwaChunkRecoveryStateSafe(safetyState()) : !coordinator.isPwaUpdateStateSafe(safetyState())),
  saveBeforeReload: () => {},
  onReloadPendingChange: () => {},
})
runtime.flags.applyConnected({ rev: 1, flags: flagOn ? { pwaSafe: 100 } : {} })
runtime.dirtyProviders.register({ id: 'composer_focus', isDirty: () => isEditableTextFocused(document) })

const controller = createPwaReloadController({
  isEnabled: () => runtime.flags.isEnabled('pwaSafe'),
  legacyReload: () => { record('legacy_reload'); window.location.reload() },
  request: (via) => runtime.reloadGate.request(via).outcome,
  isGateBusy: () => runtime.reloadGate.isScheduled() || runtime.reloadGate.getPending() !== null,
  isOnline: () => navigator.onLine !== false,
  isPageUnloading: () => state.unloading,
  now: () => Date.now(),
  onUpdateApplied: () => coordinator.clearPendingPwaUpdate(),
  log: (event, via) => { record(`${event}:${via ?? ''}`) },
})

// както main.ts::requestPwaUpdateApplyAttempt (идентификаторът на build е различен за всяко зареждане — в production е различен за всяка версия)
function attempt(trigger: 'event' | 'message'): void {
  if (runtime.flags.isEnabled('pwaSafe') && !coordinator.shouldAttemptPwaApply(trigger, safetyState(), Date.now())) return
  void coordinator.tryApplyPendingPwaUpdate(safetyState, `e2e-${tabId}-${boots}`)
}

const onUpdateAvailable = (applyFn: coordinator.PwaApplyFn): void => {
  record('needRefresh')
  coordinator.setPendingPwaUpdate(applyFn)
  // само ако е поискано (иначе тестът решава кога таб прилага)
  if (params.get('auto') === '1') attempt('event')
}
if (legacyInit) initPwa(onUpdateAvailable)
else initPwa(onUpdateAvailable, { onControllerChanged: () => controller.onControllerChanged() })

window.addEventListener('vite:preloadError', () => { controller.onChunkFailure() })
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') controller.onSafeMomentHint()
  else if (runtime.flags.isEnabled('pwaSafe')) { attempt('event'); controller.onSafeMomentHint() }
})

;(window as unknown as { __pw: unknown }).__pw = {
  tabId, boots,
  events: () => events.slice(),
  log: () => JSON.parse(sessionStorage.getItem('pw.log') ?? '[]') as string[],
  set: (patch: Partial<typeof state>) => { Object.assign(state, patch) },
  hide: () => { forcedVisibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')) },
  show: () => { forcedVisibility = null; document.dispatchEvent(new Event('visibilitychange')) },
  update: async () => { const registration = await navigator.serviceWorker.getRegistration(); await registration?.update() },
  attempt: () => attempt('event'),
  message: () => attempt('message'),
  chunkFail: () => window.dispatchEvent(new Event('vite:preloadError', { cancelable: true })),
  pending: () => runtime.reloadGate.getPending(),
  controlled: () => navigator.serviceWorker.controller !== null,
  hasWaiting: async () => (await navigator.serviceWorker.getRegistration())?.waiting != null,
  swUrl: () => navigator.serviceWorker.controller?.scriptURL ?? null,
  focusComposer: () => (document.getElementById('composer') as HTMLInputElement).focus(),
  blurComposer: () => (document.getElementById('composer') as HTMLInputElement).blur(),
  gateScheduled: () => runtime.reloadGate.isScheduled(),
}

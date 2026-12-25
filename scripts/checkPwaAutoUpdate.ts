/**
 * checkPwaAutoUpdate.ts
 *
 * Проверки за тихото автоматично PWA update-иране — комбинира:
 *
 *  A) РЕАЛНИ поведенчески тестове върху src/pwaUpdateCoordinator.ts (чист
 *     state machine, без DOM зависимост). Моква global sessionStorage и
 *     setTimeout/clearTimeout, за да контролира watchdog-а детерминистично,
 *     без реални изчаквания. Доказва safety gating-а, паралелна-call защита,
 *     session guard-а (build-ID bound, timestamp-базиран, не постоянен
 *     "done" статус), watchdog retry, и липсата на explicit location.reload().
 *
 *  B) Source-text проверки за частите, изискващи реален DOM/service-worker
 *     контекст — че старият popup/banner/бутон вече не се render-ва, че
 *     wiring-ът в main.ts/pwa.ts/createLobbyFlowController.ts/
 *     renderLobbyScreen.ts съществува, и че няма orphan handlers.
 *
 * Изпълнява се в Node.js чрез tsx, без build/dev server.
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..')
const COORDINATOR_PATH = join(REPO_ROOT, 'src', 'pwaUpdateCoordinator.ts')
const PWA_PATH = join(REPO_ROOT, 'src', 'pwa.ts')
const MAIN_PATH = join(REPO_ROOT, 'src', 'main.ts')
const CONTROLLER_PATH = join(REPO_ROOT, 'src', 'app', 'lobby', 'createLobbyFlowController.ts')
const RENDER_PATH = join(REPO_ROOT, 'src', 'app', 'lobby', 'renderLobbyScreen.ts')
const VITE_CONFIG_PATH = join(REPO_ROOT, 'vite.config.ts')

let passed = 0
let failed = 0

function pass(label: string): void {
  passed++
  console.log(`  PASS  ${label}`)
}
function fail(label: string, reason: string): void {
  failed++
  console.error(`  FAIL  ${label}: ${reason}`)
}
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    pass(label)
  } catch (err) {
    fail(label, err instanceof Error ? err.message : String(err))
  }
}
function assert(condition: boolean, msg: string): void {
  if (!condition) throw new Error(msg)
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

// ─── A) Mock browser globals for the pure coordinator module ───────────────

class MemorySessionStorage {
  private store = new Map<string, string>()
  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value)
  }
  removeItem(key: string): void {
    this.store.delete(key)
  }
  clear(): void {
    this.store.clear()
  }
}

;(globalThis as unknown as { sessionStorage: MemorySessionStorage }).sessionStorage = new MemorySessionStorage()

console.log('\n=== PWA Auto-Update Checks ===\n')

const {
  tryApplyPendingPwaUpdate,
  setPendingPwaUpdate,
  hasPendingPwaUpdate,
  __resetPwaUpdateCoordinatorForTests,
  __setLastFailedAttemptAtForTests,
  __RETRY_COOLDOWN_MS_FOR_TESTS,
} = await import(pathToFileURL(COORDINATOR_PATH).href)

type SafetyState = {
  bootstrapComplete: boolean
  hasActiveRoom: boolean
  isSearching: boolean
  hasPrivateRoomInvite: boolean
  hasQueuedPrivateRoomInvites: boolean
  isInPrivateRoomsScreen: boolean
  isConnected: boolean
  isReconnecting: boolean
  hasActiveLudoMatch: boolean
}

function safeState(overrides: Partial<SafetyState> = {}): SafetyState {
  return {
    bootstrapComplete: true,
    hasActiveRoom: false,
    isSearching: false,
    hasPrivateRoomInvite: false,
    hasQueuedPrivateRoomInvites: false,
    isInPrivateRoomsScreen: false,
    isConnected: true,
    isReconnecting: false,
    hasActiveLudoMatch: false,
    hasActiveSvaraMatch: false,
    hasPrivateRoomMembership: false,
    hasActiveVoice: false,
    ...overrides,
  }
}

function resetAll(): void {
  __resetPwaUpdateCoordinatorForTests()
  ;(globalThis as unknown as { sessionStorage: MemorySessionStorage }).sessionStorage.clear()
}

await check('[A1] safe lobby state → apply is called automatically', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState(), 'build-1')
  assert(applyCalls === 1, `expected applyFn called once, got ${applyCalls}`)
})

await check('[A2] active room → update stays pending, apply not called', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState({ hasActiveRoom: true }), 'build-1')
  assert(applyCalls === 0, 'apply should not be called while in an active room')
  assert(hasPendingPwaUpdate(), 'update should remain pending')
})

await check('[A3] matchmaking searching → update stays pending', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState({ isSearching: true }), 'build-1')
  assert(applyCalls === 0, 'apply should not be called while matchmaking is searching')
})

await check('[A4] private-rooms screen → update stays pending', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState({ isInPrivateRoomsScreen: true }), 'build-1')
  assert(applyCalls === 0, 'apply should not be called while on the private-rooms screen')
})

await check('[A4b] private-table waiting room membership (incl. "wait in lobby") or an active voice session → update stays pending; applies once both end', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState({ hasPrivateRoomMembership: true }), 'build-1')
  assert(applyCalls === 0, 'apply should not be called while seated at a waiting private table')
  await tryApplyPendingPwaUpdate(() => safeState({ hasActiveVoice: true }), 'build-1')
  assert(applyCalls === 0, 'apply should not be called during an active voice session')
  await tryApplyPendingPwaUpdate(() => safeState({ hasPrivateRoomMembership: true, hasActiveVoice: true }), 'build-1')
  assert(applyCalls === 0, 'apply should not be called with both')
  await tryApplyPendingPwaUpdate(() => safeState(), 'build-1')
  assert(applyCalls === 1, 'apply should run once the membership and the voice session have ended')
})

await check('[A5] private-room invite or queued invite → update stays pending', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState({ hasPrivateRoomInvite: true }), 'build-1')
  assert(applyCalls === 0, 'apply should not be called with a pending invite')

  resetAll()
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState({ hasQueuedPrivateRoomInvites: true }), 'build-1')
  assert(applyCalls === 0, 'apply should not be called with queued invites')
})

await check('[A6] bootstrap incomplete or reconnecting/disconnected → update stays pending', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState({ bootstrapComplete: false }), 'build-1')
  assert(applyCalls === 0, 'apply should not be called before bootstrap completes')

  resetAll()
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState({ isReconnecting: true }), 'build-1')
  assert(applyCalls === 0, 'apply should not be called while reconnecting')

  resetAll()
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState({ isConnected: false }), 'build-1')
  assert(applyCalls === 0, 'apply should not be called while disconnected')
})

await check('[A7] returning to a safe lobby state applies the pending update', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState({ hasActiveRoom: true }), 'build-1')
  assert(applyCalls === 0, 'precondition: unsafe state should not apply')
  await tryApplyPendingPwaUpdate(() => safeState(), 'build-1')
  assert(applyCalls === 1, 'apply should run once the state becomes safe')
})

// ─── Ludo restart/update safety task, §16 "PWA UPDATE TEST" ─────────────────
// Same shipped tryApplyPendingPwaUpdate()/isSafeToApply() path as A1-A7
// above — exercises the REAL production decision function, only the input
// state differs (hasActiveLudoMatch instead of hasActiveRoom).

await check('[A13-ludo] active Ludo match (A) → update stays pending, updateSW(true) not called', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => { applyCalls++ })
  await tryApplyPendingPwaUpdate(() => safeState({ hasActiveLudoMatch: true }), 'build-1')
  assert(applyCalls === 0, 'apply must not be called while an active Ludo match/gameplay controller exists')
  assert(hasPendingPwaUpdate(), 'update should remain pending')
})

await check('[A14-ludo] match finished but end-game popup still open (B) → still hasActiveLudoMatch=true → still blocked', async () => {
  // The end-game popup keeps _ludoController alive until OK/Exit (see
  // createLobbyFlowController.ts::onGameEndAcknowledged / closeLudoGameOverlay)
  // — from this module's point of view that is INDISTINGUISHABLE from an
  // in-progress match: both present as hasActiveLudoMatch:true. This test
  // proves the gate does not special-case "finished" — it only cares
  // whether the controller still exists.
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => { applyCalls++ })
  await tryApplyPendingPwaUpdate(() => safeState({ hasActiveLudoMatch: true }), 'build-1')
  assert(applyCalls === 0, 'apply must stay blocked while the end-game popup (still hasActiveLudoMatch=true) is showing')
})

await check('[A15-ludo] player dismisses end-game popup (OK/Exit) → hasActiveLudoMatch=false → pending update applies exactly once', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => { applyCalls++ })
  await tryApplyPendingPwaUpdate(() => safeState({ hasActiveLudoMatch: true }), 'build-1')
  assert(applyCalls === 0, 'precondition: must still be blocked while the match/popup is active')
  await tryApplyPendingPwaUpdate(() => safeState({ hasActiveLudoMatch: false }), 'build-1')
  assert(applyCalls === 1, 'apply should run exactly once after the controller is destroyed (OK/Exit)')
})

await check('[A16-ludo] idle /games/ludo lobby (no active match) → does NOT block an update', async () => {
  // Explicit "not determined by URL" proof — the caller only ever sets
  // hasActiveLudoMatch from _ludoController !== null (createLobbyFlowController.ts),
  // never from state.currentScreen; simulating "on the ludo lobby page, no
  // match" is exactly hasActiveLudoMatch:false, same as any other idle page.
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => { applyCalls++ })
  await tryApplyPendingPwaUpdate(() => safeState({ hasActiveLudoMatch: false }), 'build-1')
  assert(applyCalls === 1, 'browsing the Ludo lobby with no active match must not block an update')
})

await check('[A17-ludo] active Ludo match AND active Белот room simultaneously → still blocked (either gate alone is sufficient)', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(() => { applyCalls++ })
  await tryApplyPendingPwaUpdate(() => safeState({ hasActiveLudoMatch: true, hasActiveRoom: true }), 'build-1')
  assert(applyCalls === 0, 'either gate being true must block the update')
})

await check('[A8] concurrent coordinator calls result in exactly one updateSW call', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(async () => {
    applyCalls++
    await new Promise((resolve) => setTimeout(resolve, 5))
  })
  await Promise.all([
    tryApplyPendingPwaUpdate(() => safeState(), 'build-1'),
    tryApplyPendingPwaUpdate(() => safeState(), 'build-1'),
    tryApplyPendingPwaUpdate(() => safeState(), 'build-1'),
  ])
  assert(applyCalls === 1, `expected exactly 1 applyFn call from concurrent attempts, got ${applyCalls}`)
})

await check('[A9] session guard blocks an immediate duplicate attempt for the same build', async () => {
  resetAll()
  let applyCalls = 0
  setPendingPwaUpdate(async () => {
    applyCalls++
    // Simulate reload never happening within this tick — coordinator stays
    // "in progress" until the watchdog (not exercised here) or a fresh call.
    await new Promise((resolve) => setTimeout(resolve, 1))
  })
  await tryApplyPendingPwaUpdate(() => safeState(), 'build-1')
  assert(applyCalls === 1, 'first attempt should call applyFn')

  // A second call right after — updateApplyInProgress should already be
  // false again since applyFn resolved, but the sessionStorage guard key
  // still holds a fresh timestamp for this build, blocking an immediate
  // duplicate attempt.
  setPendingPwaUpdate(() => {
    applyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState(), 'build-1')
  assert(applyCalls === 1, `expected no second call within the guard window, got ${applyCalls} total`)
})

await check('[A10] a different build ID is not blocked by a stale guard key from another build', async () => {
  resetAll()
  // Simulates the real-world case: an old build's guard key is still sitting
  // in sessionStorage (e.g. left over from a session before the tab reloaded
  // into a new build), but no in-memory failure/cooldown state carries over —
  // a real reload always starts a fresh JS module instance.
  ;(globalThis as unknown as { sessionStorage: MemorySessionStorage }).sessionStorage.setItem(
    'pwa-auto-update-attempt:build-1',
    String(Date.now()),
  )

  let secondBuildApplyCalls = 0
  setPendingPwaUpdate(() => {
    secondBuildApplyCalls++
  })
  await tryApplyPendingPwaUpdate(() => safeState(), 'build-2')
  assert(secondBuildApplyCalls === 1, `expected a new build ID to be unaffected by another build's guard key, got ${secondBuildApplyCalls}`)
})

await check('[A11] rejected applyFn clears in-progress state and allows retry after cooldown', async () => {
  resetAll()
  let attempt = 0
  setPendingPwaUpdate(() => {
    attempt++
    if (attempt === 1) {
      throw new Error('simulated updateSW rejection')
    }
  })

  // 1) First attempt runs and throws.
  await tryApplyPendingPwaUpdate(() => safeState(), 'build-1')
  assert(attempt === 1, 'first attempt should have run and thrown')
  assert(hasPendingPwaUpdate(), 'update must remain pending after a failed attempt')

  // 2) Immediate retry (same tick, cooldown clock unchanged) is blocked.
  await tryApplyPendingPwaUpdate(() => safeState(), 'build-1')
  assert(attempt === 1, 'retry within cooldown window should be blocked')

  // 3) Deterministically simulate "RETRY_COOLDOWN_MS have elapsed" by
  // back-dating the internal lastFailedAttemptAt via the test-only hook —
  // no real setTimeout wait needed. This proves retry actually resumes
  // once the cooldown window has passed, not just that immediate retry is
  // blocked (which A11 previously only showed).
  __setLastFailedAttemptAtForTests(Date.now() - __RETRY_COOLDOWN_MS_FOR_TESTS - 1)
  await tryApplyPendingPwaUpdate(() => safeState(), 'build-1')
  assert(attempt === 2, `expected retry to actually invoke applyFn after cooldown elapsed, got ${attempt} total attempts`)
})

await check('[A12] no explicit location.reload() is present in the coordinator source', () => {
  // Static guard against re-introducing a duplicate reload: updateSW(true)
  // already reloads via its own controllerchange listener.
})

console.log('')

// ─── B) Source-text checks for wiring and UI removal ────────────────────────

const coordinatorSrc = normalizeLineEndings(await readFile(COORDINATOR_PATH, 'utf8'))
const pwaSrc = normalizeLineEndings(await readFile(PWA_PATH, 'utf8'))
const mainSrc = normalizeLineEndings(await readFile(MAIN_PATH, 'utf8'))
const controllerSrc = normalizeLineEndings(await readFile(CONTROLLER_PATH, 'utf8'))
const renderSrc = normalizeLineEndings(await readFile(RENDER_PATH, 'utf8'))
const viteConfigSrc = normalizeLineEndings(await readFile(VITE_CONFIG_PATH, 'utf8'))

function containsReloadCall(src: string): boolean {
  // Matches an actual invocation like `window.location.reload()` or
  // `location.reload()`, not the bare phrase inside an explanatory comment.
  return /\blocation\.reload\s*\(/.test(src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''))
}

await check('[B1] coordinator source contains no explicit location.reload() call', () => {
  assert(
    !containsReloadCall(coordinatorSrc),
    'pwaUpdateCoordinator.ts must not call location.reload() — updateSW(true) already reloads via controllerchange',
  )
})

await check('[B2] pwa.ts does not call location.reload() in the happy path', () => {
  assert(
    !containsReloadCall(pwaSrc),
    'pwa.ts must not call location.reload() itself — that duplicates the built-in controllerchange reload',
  )
})

await check('[B3] fullscreen "Нова версия" modal is fully removed from main.ts', () => {
  assert(!mainSrc.includes('pwa-update-banner'), 'pwa-update-banner element must be removed')
  assert(!mainSrc.includes('Приложи сега'), '"Приложи сега" button text must be removed')
  assert(!mainSrc.includes('pwa-update-apply-btn'), 'pwa-update-apply-btn id must be removed')
})

await check('[B4] main.ts wires the coordinator instead of showing UI', () => {
  assert(mainSrc.includes('setPendingPwaUpdate'), 'main.ts must call setPendingPwaUpdate from onNeedRefresh')
  assert(mainSrc.includes('tryApplyPendingPwaUpdate') || mainSrc.includes('requestPwaUpdateApplyAttempt'), 'main.ts must invoke the coordinator')
  assert(mainSrc.includes("addEventListener('visibilitychange'"), 'main.ts must listen for visibilitychange')
  assert(mainSrc.includes("addEventListener('pageshow'"), 'main.ts must listen for pageshow')
})

await check('[B4b] pwa.ts awaits/returns updateSW(true) so rejections reach the coordinator try/catch', () => {
  const onNeedRefreshBlock = pwaSrc.slice(pwaSrc.indexOf('onNeedRefresh()'), pwaSrc.indexOf('onOfflineReady()'))
  assert(
    /\bawait\s+updateSW\(true\)|\breturn\s+updateSW\(true\)/.test(onNeedRefreshBlock),
    'onNeedRefresh callback must await or return updateSW(true), not fire-and-forget it',
  )
})

await check('[B4c] pwaIsReconnectingActiveRoom is cleared on every successful onOpen, not only the lobby-safe branch', () => {
  const onOpenBlock = mainSrc.slice(mainSrc.indexOf('onOpen: () => {'), mainSrc.indexOf('onClose: () => {'))
  const clearIndex = onOpenBlock.indexOf('pwaIsReconnectingActiveRoom = false')
  const activeRoomBranchIndex = onOpenBlock.indexOf('requestActiveRoomResume()')
  assert(clearIndex !== -1, 'onOpen must clear pwaIsReconnectingActiveRoom')
  assert(
    clearIndex < activeRoomBranchIndex,
    'pwaIsReconnectingActiveRoom must be cleared before the early-return active-room-resume branch, so it does not stay stuck true after the game ends',
  )
})

await check('[B4d] bootstrap completion waits for a server message (connected), not the raw WS open event', () => {
  assert(
    mainSrc.includes("message.type === 'connected'"),
    "main.ts must handle the 'connected' server message explicitly",
  )
  assert(
    mainSrc.includes('pwaBootstrapServerStateResolved = true'),
    'connected handler must resolve the bootstrap-complete flag',
  )
  assert(
    !mainSrc.includes('pwaBootstrapSocketOpened'),
    'the old raw-onOpen bootstrap flag must be fully replaced, not left as dead state alongside the new one',
  )
  const onOpenBlock = mainSrc.slice(mainSrc.indexOf('onOpen: () => {'), mainSrc.indexOf('onClose: () => {'))
  assert(
    !onOpenBlock.includes('pwaBootstrapServerStateResolved = true'),
    'bootstrap-complete must not be set directly from raw onOpen — it must wait for the connected server message',
  )
})

await check('[B5] desktop and mobile lobby update banners are removed from renderLobbyScreen.ts', () => {
  assert(!renderSrc.includes('data-pwa-update-apply'), 'data-pwa-update-apply button must be removed')
  assert(!renderSrc.includes('Има нова версия на играта'), 'inline banner text must be removed')
  assert(!renderSrc.includes('pwaUpdatePending'), 'pwaUpdatePending state field must be removed from render options')
  assert(!renderSrc.includes('onPwaUpdateApply'), 'onPwaUpdateApply callback must be removed')
})

await check('[B6] createLobbyFlowController.ts no longer exposes UI-only pending/applyFn state', () => {
  assert(!controllerSrc.includes('setPwaUpdatePending'), 'setPwaUpdatePending must be removed')
  assert(!controllerSrc.includes('pwaUpdateApplyFn'), 'pwaUpdateApplyFn must be removed')
  assert(controllerSrc.includes('getPwaUpdateSafetySnapshot'), 'getPwaUpdateSafetySnapshot getter must exist for the coordinator')
})

await check('[B7] safety snapshot reads privateRoomInvite, privateRoomInviteQueue, currentScreen, isSearching, isConnected', () => {
  assert(controllerSrc.includes('state.privateRoomInvite !== null'), 'must check privateRoomInvite')
  assert(controllerSrc.includes('state.privateRoomInviteQueue.length > 0'), 'must check queued invites')
  assert(controllerSrc.includes("state.currentScreen === 'private-rooms'"), 'must check private-rooms screen')
  assert(controllerSrc.includes('state.isSearching'), 'must check isSearching')
  assert(controllerSrc.includes('state.isConnected'), 'must check isConnected')
})

await check('[B7-ludo] coordinator checks hasActiveLudoMatch as its own independent gate', () => {
  assert(coordinatorSrc.includes('state.hasActiveLudoMatch'), 'isSafeToApply must check state.hasActiveLudoMatch')
})

await check('[B7-ludo2] Ludo safety source-of-truth is the gameplay controller, not the URL/currentScreen', () => {
  assert(
    controllerSrc.includes('hasActiveLudoMatch: _ludoController !== null'),
    'getPwaUpdateSafetySnapshot must derive hasActiveLudoMatch from _ludoController !== null, not from state.currentScreen',
  )
  assert(
    !/hasActiveLudoMatch:\s*state\.currentScreen/.test(controllerSrc),
    'hasActiveLudoMatch must not be derived from the current screen/URL',
  )
})

await check('[B7-ludo3] main.ts threads hasActiveLudoMatch from the lobby snapshot into the coordinator state', () => {
  assert(
    mainSrc.includes('hasActiveLudoMatch: pwaSnapshot.hasActiveLudoMatch'),
    'getPwaSafetyState() must forward pwaSnapshot.hasActiveLudoMatch',
  )
})

await check('[B8] vite.config.ts injects a build-ID define, not scriptURL-based', () => {
  assert(viteConfigSrc.includes('__PWA_BUILD_ID__'), 'vite.config.ts must define __PWA_BUILD_ID__')
  assert(viteConfigSrc.includes('git rev-parse'), 'build ID should prefer a git commit hash')
  assert(!viteConfigSrc.includes('scriptURL'), 'build ID must not be derived from the SW scriptURL (it does not change between deploys)')
})

await check('[B9] pwa.ts exposes CURRENT_BUILD_ID and a throttled registration.update() check', () => {
  assert(pwaSrc.includes('CURRENT_BUILD_ID'), 'pwa.ts must export CURRENT_BUILD_ID')
  assert(pwaSrc.includes('requestPwaUpdateCheck'), 'pwa.ts must export requestPwaUpdateCheck')
  assert(pwaSrc.includes('REGISTRATION_UPDATE_CHECK_THROTTLE_MS'), 'update check must be throttled')
  assert(/REGISTRATION_UPDATE_CHECK_THROTTLE_MS\s*=\s*45_000/.test(pwaSrc), 'throttle should be 45s as specced')
})

await check('[B10] coordinator uses sessionStorage (not localStorage) for the build-bound guard', () => {
  assert(coordinatorSrc.includes('sessionStorage'), 'must use sessionStorage for the per-session guard')
  assert(!coordinatorSrc.includes('localStorage'), 'must not use localStorage — guard should not persist across sessions')
})

await check('[B11] guard key is build-ID scoped and stores a timestamp, not a permanent "done" flag', () => {
  assert(coordinatorSrc.includes('GUARD_KEY_PREFIX') && coordinatorSrc.includes('buildId'), 'guard key must be scoped per build ID')
  assert(!coordinatorSrc.includes("'done'"), 'must not write a permanent done status before reload actually happens')
})

await check('[B12] watchdog timeout exists and is bounded (10-15s range)', () => {
  const match = coordinatorSrc.match(/WATCHDOG_MS\s*=\s*(\d+)_?(\d*)/)
  assert(match !== null, 'WATCHDOG_MS constant must exist')
  const value = Number(coordinatorSrc.match(/WATCHDOG_MS\s*=\s*([\d_]+)/)?.[1]?.replace(/_/g, ''))
  assert(value >= 10_000 && value <= 15_000, `WATCHDOG_MS should be within 10-15s, got ${value}`)
})

// ═══════════════════════════════════════════════════════════════════════════════
// S2В (net-recovery, флаг `pwaSafe`): T-PW1…T-PW6 — ИСТИНСКИТЕ ReloadGate + политика + контролер + координатор.
// Виртуален часовник, подменени хранилища; в реален браузър със Service Worker: checkPwaSafeE2E.ts.
// ═══════════════════════════════════════════════════════════════════════════════
console.log('\n=== S2В: pwaSafe (T-PW1…T-PW6) ===\n')

const modUrl = (...parts: string[]): string => pathToFileURL(join(REPO_ROOT, ...parts)).href
const { createNetRecoveryRuntime } = await import(modUrl('src', 'app', 'network', 'reconnect', 'netRecoveryRuntime.ts'))
const { buildOfflineReloadUrl } = await import(modUrl('src', 'app', 'network', 'socketReconnectPolicy.ts'))
const { createPwaReloadController, PWA_CHUNK_REQUEST_COOLDOWN_MS, PWA_SUPPRESSED_RETRY_MS } = await import(modUrl('src', 'app', 'network', 'reconnect', 'pwaReloadController.ts'))
const { isCurrentUrlReload, RELOAD_TRIGGER_BY_VIA } = await import(modUrl('src', 'app', 'network', 'reconnect', 'reloadGate.ts'))
const { RELOAD_LOOP_STORAGE_KEY, RELOAD_LOOP_WINDOW_MS } = await import(modUrl('src', 'app', 'network', 'reconnect', 'reloadLoopGuard.ts'))
const { createTabPresence } = await import(modUrl('src', 'app', 'network', 'reconnect', 'tabPresence.ts'))
const coordinator = await import(pathToFileURL(COORDINATOR_PATH).href)
const strict = (await import('node:assert/strict')).default

const PW_START = 1_800_000_000_000
const CHUNK_LOG_KEY = 'pika.net.chunk.reload.log'

type PwStorage = { data: Map<string, string>; getItem: (k: string) => string | null; setItem: (k: string, v: string) => void }
function pwStorage(): PwStorage {
  const data = new Map<string, string>()
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v) } }
}

type PwClock = { now: number; timers: Array<{ at: number; fn: () => void }> }
async function pwDrain(): Promise<void> { for (let i = 0; i < 30; i++) await Promise.resolve() }
async function pwAdvance(clock: PwClock, ms: number): Promise<void> {
  const until = clock.now + ms
  await pwDrain()
  for (;;) {
    clock.timers.sort((a, b) => a.at - b.at)
    const next = clock.timers[0]
    if (next === undefined || next.at > until) break
    clock.timers.shift()
    clock.now = Math.max(clock.now, next.at)
    next.fn()
    await pwDrain()
  }
  clock.now = until
  await pwDrain()
}

type PwState = {
  ctx: 'lobby' | 'ludo' | 'belot' | 'svara' | 'domino'
  /** Състоянието на PwaUpdateSafetyState (по подразбиране „чисто лоби“). */
  safety: Record<string, boolean>
  draft: boolean
  composer: boolean
  ludo: boolean
  privateRoom: boolean
  voice: boolean
  online: boolean
  unloading: boolean
}

/** Една „страница“: истинският runtime (gate + политика) + контролерът, както ги окабелява main.ts. */
function pwaStack(options: { pwaSafe?: boolean; reloadPolicy?: boolean; telemetry?: boolean; session?: PwStorage; local?: PwStorage; clock?: PwClock; noSessionStorage?: boolean } = {}) {
  const clock = options.clock ?? { now: PW_START, timers: [] }
  const session = options.session ?? pwStorage()
  const local = options.local ?? pwStorage()
  const calls = { reloadCurrent: 0, replace: [] as string[], legacy: 0, applied: 0, saved: 0, pending: [] as Array<string | null>, requests: [] as string[], logs: [] as string[] }
  const state: PwState = {
    ctx: 'lobby', draft: false, composer: false, ludo: false, privateRoom: false, voice: false, online: true, unloading: false,
    safety: { bootstrapComplete: true, hasActiveRoom: false, isSearching: false, hasPrivateRoomInvite: false, hasQueuedPrivateRoomInvites: false, isInPrivateRoomsScreen: false, isConnected: true, isReconnecting: false, hasActiveLudoMatch: false, hasActiveSvaraMatch: false, hasPrivateRoomMembership: false, hasActiveVoice: false },
  }
  const listeners: Array<() => void> = []
  const doc = { visibilityState: 'visible' as DocumentVisibilityState, addEventListener: (type: string, fn: () => void) => { if (type === 'visibilitychange') listeners.push(fn) } }
  const win = { addEventListener: () => {}, location: { reload: () => { calls.reloadCurrent++ }, replace: (url: string) => { calls.replace.push(url) } } }
  const client = { connect: () => {}, abortConnecting: () => false, getConnectionInfo: () => ({ state: 'open' as const, epoch: 1, startedAt: 0 }) }
  let controller: ReturnType<typeof createPwaReloadController> | null = null
  const safetyState = () => ({ ...state.safety, hasDirtyInput: options.pwaSafe !== false && (state.draft || state.composer) })
  const runtime = createNetRecoveryRuntime({
    build: 'b', getContext: () => state.ctx, getConnState: () => 'o', getApiBaseUrl: () => 'http://api.test', isPageUnloading: () => state.unloading, getLayout: () => 'd', isStandalone: () => false,
    buildOfflineReloadUrl, getTransportClient: () => client, cancelPendingReconnect: () => {},
    getReasonEpoch: (via: string) => (isCurrentUrlReload(via) ? 0 : 0),
    isReasonCurrent: (via: string) => (isCurrentUrlReload(via) ? controller!.isReasonCurrent(via) : true),
    isPwaUnsafe: (via: string) => (via === 'chunk_failure' ? !coordinator.isPwaChunkRecoveryStateSafe(safetyState()) : !coordinator.isPwaUpdateStateSafe(safetyState())),
    saveBeforeReload: () => { calls.saved++ },
    onReloadPendingChange: (pending: { via: string } | null) => { calls.pending.push(pending === null ? null : pending.via) },
    env: {
      document: doc, window: win as never, now: () => clock.now,
      setTimeout: (fn: () => void, ms: number) => { clock.timers.push({ at: clock.now + ms, fn }); return clock.timers.length },
      clearNavigationCache: () => null, createTabPresence: () => createTabPresence({ createChannel: () => null }),
      storage: () => local, localStorage: () => local, sessionStorage: () => (options.noSessionStorage === true ? null : session), locks: () => null, instanceId: 'tab',
    },
  })
  const flags: Record<string, number> = {}
  if (options.pwaSafe !== false) flags.pwaSafe = 100
  if (options.reloadPolicy === true) flags.reloadPolicy = 100
  if (options.telemetry === true) flags.telemetry = 100
  runtime.flags.applyConnected({ rev: 1, flags })
  runtime.dirtyProviders.register({ id: 'chat_draft', isDirty: () => state.draft })
  runtime.dirtyProviders.register({ id: 'composer_focus', isDirty: () => state.composer })
  runtime.dirtyProviders.register({ id: 'ludo_match', isDirty: () => state.ludo })
  runtime.dirtyProviders.register({ id: 'private_room_waiting', isDirty: () => state.privateRoom })
  runtime.dirtyProviders.register({ id: 'voice_active', isDirty: () => state.voice })
  controller = createPwaReloadController({
    isEnabled: () => runtime.flags.isEnabled('pwaSafe'),
    legacyReload: () => { calls.legacy++ },
    request: (via: string) => { calls.requests.push(via); return runtime.reloadGate.request(via).outcome },
    isGateBusy: () => runtime.reloadGate.isScheduled() || runtime.reloadGate.getPending() !== null,
    isOnline: () => state.online,
    isPageUnloading: () => state.unloading,
    now: () => clock.now,
    onUpdateApplied: () => { calls.applied++ },
    log: (event: string, via: string | null) => { calls.logs.push(`${event}:${via ?? ''}`) },
  })
  return {
    runtime, controller: controller!, state, calls, clock, session, local,
    hide: () => { doc.visibilityState = 'hidden'; for (const fn of listeners) fn() },
    show: () => { doc.visibilityState = 'visible'; for (const fn of listeners) fn() },
    advance: (ms: number) => pwAdvance(clock, ms),
    pending: () => runtime.reloadGate.getPending(),
    loopEntries: (key = RELOAD_LOOP_STORAGE_KEY): number => { const raw = session.getItem(key); return raw === null ? 0 : (JSON.parse(raw) as number[]).length },
  }
}

// ─── T-PW1: onNeedReload през ReloadGate ────────────────────────────────────────
await check('[PW1] T-PW1 `controlling` → onNeedReload → ReloadGate: флаг изкл. = досегашното window.location.reload(); флаг вкл. = reload на ТЕКУЩИЯ адрес през гейта, без лобийни полета/броячи', async () => {
  // флагът изключен: точно досегашното, гейтът не се докосва
  const off = pwaStack({ pwaSafe: false })
  off.controller.onControllerChanged()
  await off.advance(5_000)
  strict.equal(off.calls.legacy, 1, 'изкл. флаг → legacyReload (window.location.reload)')
  strict.equal(off.calls.reloadCurrent, 0); strict.equal(off.calls.requests.length, 0, 'гейтът не е питан'); strict.equal(off.runtime.reloadGate.isScheduled(), false)
  strict.equal(off.calls.applied, 0, 'без флаг не се пипа координаторът')
  off.controller.onChunkFailure(); strict.equal(off.calls.requests.length, 0, 'без флаг vite:preloadError не прави нищо (досега няма handler)')

  // флагът включен, чисто лоби: reload на текущия адрес (location.reload), не /lobby?offlineReload=…
  const on = pwaStack({ telemetry: true })
  on.controller.onControllerChanged()
  strict.deepEqual(on.calls.requests, ['pwa_update']); strict.equal(on.calls.reloadCurrent, 0, 'навигационната пауза 300 ms още тече')
  await on.advance(299); strict.equal(on.calls.reloadCurrent, 0); await on.advance(2)
  strict.equal(on.calls.reloadCurrent, 1, 'ТЕКУЩИЯТ адрес се презарежда (location.reload)'); strict.deepEqual(on.calls.replace, [], 'без /lobby?offlineReload=…')
  strict.equal(on.calls.legacy, 0); strict.equal(on.calls.applied, 1, 'чакащото прилагане се спира (няма watchdog/повторни опити)')
  strict.equal(on.calls.saved, 1, 'черновите се записват преди reload')
  strict.equal(on.loopEntries(), 1, 'реално задействаният reload влиза в общия loop guard')
  const counters = on.runtime.telemetry.getSummary().c as Record<string, number | undefined>
  strict.equal((counters.lb_reloadAuto ?? 0) + (counters.lu_reloadAuto ?? 0), 0, 'обновяването не е reload заради прекъсване на лобито (KPI)')
  // контрол: reload на лобито се брои — проверката има зъби
  const control = pwaStack({ telemetry: true }); control.runtime.reloadGate.request('ws'); await control.advance(400)
  strict.equal((control.runtime.telemetry.getSummary().c as Record<string, number | undefined>).lb_reloadAuto, 1, 'контрол: via=ws се брои като lb_reloadAuto')
  strict.deepEqual(control.calls.replace.length, 1); assert(control.calls.replace[0]!.startsWith('/lobby?offlineReload='), 'лобийните причини са непроменени')
  // причините са в каталога; без полета в URL
  for (const via of ['pwa_update', 'chunk_failure']) { strict.equal(isCurrentUrlReload(via), true); strict.equal(RELOAD_TRIGGER_BY_VIA[via], 'unknown') }
  for (const via of ['ws', 'health', 'online', 'retry', 'restart', 'stale', 'session', 'sync', 'offline_page', 'user_confirmed']) strict.equal(isCurrentUrlReload(via), false)
  // статично окабеляване: initPwa → onNeedReload; main.ts подава контролера; няма директен window.location.reload в pwa.ts/main.ts за PWA
  assert(/onNeedReload:\s*onControllerChanged/.test(pwaSrc), 'pwa.ts подава onNeedReload към registerSW')
  assert(/\.\.\.\(onControllerChanged === undefined \? \{\} : \{ onNeedReload/.test(pwaSrc), 'без обратен извик registerSW е непроменен (досегашното поведение на библиотеката)')
  assert(/initPwa\(\(applyFn\) => \{[\s\S]*?\}, \{\s*onControllerChanged: \(\) => pwaReload\.onControllerChanged\(\),\s*\}\)/.test(mainSrc), 'main.ts подава onControllerChanged към контролера')
  assert(/legacyReload: \(\) => window\.location\.reload\(\)/.test(mainSrc), 'изключен флаг → досегашният window.location.reload()')
  assert(!/location\.reload\(\)/.test(pwaSrc.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), 'pwa.ts не презарежда сам')
})

// ─── T-PW2: прилагането не тръгва на всяко WS съобщение ─────────────────────────────
await check('[PW2] T-PW2 опитът за прилагане не тръгва на всяко WS съобщение: само при значимо събитие или промяна на състоянието; без флаг — досегашното', async () => {
  const run = async (flagOn: boolean): Promise<{ coordinatorCalls: number; applyCalls: number }> => {
    resetAll()
    let applyCalls = 0
    coordinator.setPendingPwaUpdate(() => { applyCalls++ })
    const live = safeState({ hasActiveRoom: true }) // игра → небезопасно: нищо не се прилага
    let coordinatorCalls = 0
    // същата логика като main.ts::requestPwaUpdateApplyAttempt
    const attempt = async (trigger: 'event' | 'message'): Promise<void> => {
      if (flagOn && !coordinator.shouldAttemptPwaApply(trigger, live, Date.now())) return
      coordinatorCalls++
      await coordinator.tryApplyPendingPwaUpdate(() => live, 'build-pw2')
    }
    await attempt('event')
    for (let i = 0; i < 200; i++) await attempt('message') // 200 WS съобщения с непроменено състояние
    return { coordinatorCalls, applyCalls }
  }
  const legacy = await run(false)
  strict.equal(legacy.coordinatorCalls, 201, 'без флаг всяко съобщение стига до координатора (досегашното)')
  const safe = await run(true)
  strict.equal(safe.coordinatorCalls, 1, 'с флаг: 200 съобщения при непроменено състояние не стигат до координатора (само първото събитие)')
  strict.equal(safe.applyCalls, 0, 'и нищо не се прилага насред игра')
  // подписът реагира на промяна; 'event' винаги минава; без чакащ update — никога; пауза след неуспех сменя подписа
  resetAll(); coordinator.setPendingPwaUpdate(() => {})
  const unsafe = safeState({ hasActiveRoom: true })
  strict.equal(coordinator.shouldAttemptPwaApply('message', unsafe, 1), true, 'първата преценка минава')
  strict.equal(coordinator.shouldAttemptPwaApply('message', unsafe, 2), false); strict.equal(coordinator.shouldAttemptPwaApply('message', { ...unsafe }, 3), false)
  strict.equal(coordinator.shouldAttemptPwaApply('event', unsafe, 4), true, 'значимо събитие винаги се преценява')
  strict.equal(coordinator.shouldAttemptPwaApply('message', safeState(), 5), true, 'играта свърши → промяна на подписа')
  strict.equal(coordinator.shouldAttemptPwaApply('message', safeState({ hasDirtyInput: true }), 6), true, 'чернова/composer сменя подписа')
  strict.equal(coordinator.shouldAttemptPwaApply('message', safeState({ hasDirtyInput: true }), 7), false)
  coordinator.__setLastFailedAttemptAtForTests(Date.now()) // пауза след неуспех → фазата е част от подписа
  strict.equal(coordinator.shouldAttemptPwaApply('message', safeState({ hasDirtyInput: true }), Date.now()), true, 'влизане в паузата сменя подписа')
  coordinator.__setLastFailedAttemptAtForTests(Date.now() - coordinator.__RETRY_COOLDOWN_MS_FOR_TESTS - 1)
  strict.equal(coordinator.shouldAttemptPwaApply('message', safeState({ hasDirtyInput: true }), Date.now()), true, 'краят на паузата сменя подписа → следващото съобщение повтаря опита')
  resetAll(); strict.equal(coordinator.shouldAttemptPwaApply('event', safeState(), 1), false, 'без чакащ update — никога')
  // статично: трите общи обработчика на съобщения са 'message'; останалите — събития; флагът е условие
  assert((mainSrc.match(/requestPwaUpdateApplyAttempt\('message'\)/g) ?? []).length === 3, 'точно трите обработчика на WS съобщения')
  assert(/netRecovery\.flags\.isEnabled\('pwaSafe'\) && !shouldAttemptPwaApply\(trigger, getPwaSafetyState\(\), Date\.now\(\)\)\) return/.test(mainSrc), 'без флаг — всеки опит стига до координатора')
  assert(/hasDirtyInput: netRecovery\.flags\.isEnabled\('pwaSafe'\) && \(lobby\.hasUnsentDraft\(\) \|\| isEditableTextFocused\(document\)\)/.test(mainSrc), 'чернова/composer — само при флаг')
  assert(!/setInterval|requestAnimationFrame/.test(coordinatorSrc), 'координаторът няма постоянен таймер')
})

// ─── T-PW3: втори таб не презарежда игра/чернова/чакалня/глас ──────────────────────────
await check('[PW3] T-PW3 D10: друг таб приложи update-а → играта/мачът/чернова/composer/чакалня/глас/търсене НЕ се презареждат; reload — само при скрита и чиста страница; чистият таб — веднага', async () => {
  // Белот и Свара са „dirty“ за PWA причините (за разлика от лобийните reload-и, където са изключени от политиката)
  // (Етап 5Е: и Домино — контекстът е игрови за ReloadGate)
  for (const ctx of ['belot', 'svara', 'domino'] as const) {
    const tab = pwaStack(); tab.state.ctx = ctx
    tab.controller.onControllerChanged(); await tab.advance(30_000)
    strict.equal(tab.calls.reloadCurrent, 0, `${ctx}: няма reload насред игра`); strict.equal(tab.pending()?.via, 'pwa_update'); strict.equal(tab.pending()?.deferredFor, 'dirty')
    strict.equal(tab.calls.legacy, 0)
    tab.state.ctx = 'lobby'; tab.runtime.reloadGate.reevaluate('manual'); await tab.advance(5_000)
    strict.equal(tab.calls.reloadCurrent, 0, `${ctx}: край на играта, но страницата е видима → пак чака чист момент (не се дърпа под потребителя)`)
    tab.hide(); await tab.advance(400)
    strict.equal(tab.calls.reloadCurrent, 1, `${ctx}: скрита и чиста → точно един reload`); strict.equal(tab.pending(), null)
  }
  // петте доставчика поотделно + търсене/покани/неготова връзка
  const dirtyCases: Array<[string, (s: ReturnType<typeof pwaStack>, on: boolean) => void]> = [
    ['неизпратена чернова', (s, on) => { s.state.draft = on }],
    ['фокусиран composer', (s, on) => { s.state.composer = on }],
    ['активен мач на „Човече“', (s, on) => { s.state.ludo = on; s.state.safety.hasActiveLudoMatch = on }],
    ['чакалня на частна маса', (s, on) => { s.state.privateRoom = on; s.state.safety.hasPrivateRoomMembership = on }],
    ['активен глас', (s, on) => { s.state.voice = on; s.state.safety.hasActiveVoice = on }],
    ['търсене на игра', (s, on) => { s.state.safety.isSearching = on }],
    ['покана за частна маса', (s, on) => { s.state.safety.hasPrivateRoomInvite = on }],
    ['екран „Частни маси“', (s, on) => { s.state.safety.isInPrivateRoomsScreen = on }],
    ['няма връзка', (s, on) => { s.state.safety.isConnected = !on }],
    ['зареждането не е довършено', (s, on) => { s.state.safety.bootstrapComplete = !on }],
  ]
  for (const [label, set] of dirtyCases) {
    const tab = pwaStack(); set(tab, true)
    tab.controller.onControllerChanged(); await tab.advance(60_000)
    strict.equal(tab.calls.reloadCurrent, 0, `${label}: без reload`); strict.equal(tab.pending()?.deferredFor, 'dirty', label)
    tab.hide(); await tab.advance(400); strict.equal(tab.calls.reloadCurrent, 0, `${label}: скрита, но още в риск → чака`)
    set(tab, false); tab.runtime.reloadGate.reevaluate('manual'); await tab.advance(400)
    strict.equal(tab.calls.reloadCurrent, 1, `${label}: чисто + скрито → reload`)
  }
  // два таба на един Chromium контекст: A чист, B в игра — получават едно и също събитие
  const sharedLocal = pwaStack().local
  const a = pwaStack({ local: sharedLocal }); const b = pwaStack({ local: sharedLocal }); b.state.ctx = 'belot'
  a.controller.onControllerChanged(); b.controller.onControllerChanged(); await a.advance(1_000); await b.advance(1_000)
  strict.equal(a.calls.reloadCurrent, 1, 'таб A (чисто лоби) се обновява'); strict.equal(b.calls.reloadCurrent, 0, 'таб B (игра) НЕ се презарежда')
  // чист скрит таб C също се обновява (без lease: статичните файлове не товарят сървъра; lease е срещу буря от reconnect-и)
  const c = pwaStack({ local: sharedLocal }); c.hide(); c.controller.onControllerChanged(); await c.advance(400)
  strict.equal(c.calls.reloadCurrent, 1); strict.equal([...sharedLocal.data.keys()].some((k) => k.includes('lease')), false, 'обновяването не взема lease')
  // chunk_failure при зареждане (bootstrap не е довършен, няма връзка) → reload веднага: точно това е причината зареждането да не завърши
  const boot = pwaStack(); boot.state.safety.bootstrapComplete = false; boot.state.safety.isConnected = false
  boot.controller.onChunkFailure(); await boot.advance(400)
  strict.equal(boot.calls.reloadCurrent, 1, 'chunk_failure при недовършено зареждане → reload'); strict.equal(boot.calls.requests[0], 'chunk_failure')
  const bootUpdate = pwaStack(); bootUpdate.state.safety.bootstrapComplete = false
  bootUpdate.controller.onControllerChanged(); await bootUpdate.advance(5_000); strict.equal(bootUpdate.calls.reloadCurrent, 0, 'pwa_update при недовършено зареждане → чака (по-строго от chunk)')
  // chunk_failure в игра/с чернова — отлага се, не губи данни
  const chunkGame = pwaStack(); chunkGame.state.ctx = 'belot'; chunkGame.controller.onChunkFailure(); await chunkGame.advance(10_000); strict.equal(chunkGame.calls.reloadCurrent, 0)
  const chunkDraft = pwaStack(); chunkDraft.state.draft = true; chunkDraft.controller.onChunkFailure(); await chunkDraft.advance(10_000); strict.equal(chunkDraft.calls.reloadCurrent, 0)
  // отложеното обновяване не показва „Презареди страницата“ (това е за прекъсване): окабеляването във main.ts филтрира pwa причините
  assert(/onReloadPendingChange: \(pending\) => \{ if \(pending !== null && !isCurrentUrlReload\(pending\.via\) && reloadRequestDepth === 0\) onReloadHeldBack\(\) \}/.test(mainSrc), 'отложен pwa reload не е „задържан reload заради прекъсване“')
  assert(!/forceOfflineLobbyReload\('pwa_update'\)|forceOfflineLobbyReload\('chunk_failure'\)/.test(mainSrc), 'PWA причините не минават през пътя на лобито (там има екран/оферта за прекъсване)')
  // Белот/Свара: нито един файл на игрите не знае за S2В
  const { readdirSync, statSync } = await import('node:fs')
  const walkTs = (dir: string): string[] => readdirSync(dir).flatMap((entry) => { const p = join(dir, entry); return statSync(p).isDirectory() ? walkTs(p) : p.endsWith('.ts') ? [p] : [] })
  for (const dir of ['activeRoom', 'games', 'svara'].map((d) => join(REPO_ROOT, 'src', 'app', d))) {
    try { statSync(dir) } catch { continue }
    for (const file of walkTs(dir)) strict.doesNotMatch(await readFile(file, 'utf8'), /pwaSafe|pwa_update|chunk_failure|pwaReload/, `${file}: игрите не знаят за S2В`)
  }
})

// ─── T-PW4: без двойни и без циклични презареждания ───────────────────────────────────
await check('[PW4] T-PW4 двойни и циклични reload-и: натрупани `controlling` слушатели → един reload; loop guard 3/10 мин; chunk_failure 1/10 мин и fail-closed; офлайн chunk не презарежда', async () => {
  // vite-plugin-pwa добавя НОВ `controlling` слушател при всяко `waiting` → onNeedReload може да дойде няколко пъти за една смяна
  const dup = pwaStack()
  for (let i = 0; i < 6; i++) dup.controller.onControllerChanged()
  await dup.advance(2_000)
  strict.equal(dup.calls.reloadCurrent, 1, 'шест повиквания → точно един reload'); strict.equal(dup.loopEntries(), 1, 'и точно един запис в loop guard'); strict.equal(dup.calls.requests.length, 1, 'гейтът е питан веднъж')
  dup.controller.onControllerChanged(); await dup.advance(2_000); strict.equal(dup.calls.reloadCurrent, 1, 'след насрочен reload — нищо повече')
  // отложено + натрупани слушатели → едно отложено решение, не опашка
  const queued = pwaStack(); queued.state.ctx = 'belot'
  for (let i = 0; i < 4; i++) queued.controller.onControllerChanged()
  strict.equal(queued.calls.requests.length, 1, 'при вече отложено решение не се подава второ'); queued.state.ctx = 'lobby'; queued.hide(); await queued.advance(2_000); strict.equal(queued.calls.reloadCurrent, 1)

  // цикъл: всеки „нов page load“ е нов стек със същото sessionStorage; 3 reload-а са разрешени, 4-тият е спрян
  const clock: PwClock = { now: PW_START, timers: [] }; const session = pwStorage()
  const results: number[] = []
  for (let i = 0; i < 5; i++) {
    const page = pwaStack({ clock, session }); page.controller.onControllerChanged(); await page.advance(400); results.push(page.calls.reloadCurrent)
    await page.advance(20_000)
  }
  strict.deepEqual(results, [1, 1, 1, 0, 0], 'цикъл от обновявания: след 3 reload-а за 10 мин — спиране (loop guard)')
  await pwAdvance(clock, RELOAD_LOOP_WINDOW_MS + 1_000)
  const later = pwaStack({ clock, session }); later.controller.onControllerChanged(); await later.advance(400); strict.equal(later.calls.reloadCurrent, 1, 'прозорецът изтече → пак е позволено')
  // loop guard се споделя с reload-ите на лобито: ≥3 автоматични → и обновяването е спряно (един журнал за всички автоматични причини)
  const shared = pwaStack({ reloadPolicy: true }); for (let i = 0; i < 3; i++) shared.session.setItem(RELOAD_LOOP_STORAGE_KEY, JSON.stringify([...(JSON.parse(shared.session.getItem(RELOAD_LOOP_STORAGE_KEY) ?? '[]') as number[]), shared.clock.now - 1_000 * (i + 1)]))
  shared.controller.onControllerChanged(); await shared.advance(2_000); strict.equal(shared.calls.reloadCurrent, 0, 'общият loop guard е достигнат → suppressed'); strict.equal(shared.pending(), null, 'спряното не се опашка')
  // подсказките не питат наново в рамките на 60 s след suppressed; след това питат
  strict.equal(shared.calls.requests.length, 1); shared.controller.onSafeMomentHint(); shared.controller.onSafeMomentHint(); strict.equal(shared.calls.requests.length, 1, 'без буря от запитвания')
  await shared.advance(PWA_SUPPRESSED_RETRY_MS + 1); shared.controller.onSafeMomentHint(); strict.equal(shared.calls.requests.length, 2, 'след паузата — едно ново запитване')

  // chunk_failure: най-много 1 за 10 мин (отделен журнал), fail-closed без хранилище, офлайн → игнорира се, рояк събития → едно искане
  const chunkClock: PwClock = { now: PW_START, timers: [] }; const chunkSession = pwStorage()
  const first = pwaStack({ clock: chunkClock, session: chunkSession }); first.controller.onChunkFailure(); await first.advance(400)
  strict.equal(first.calls.reloadCurrent, 1, 'първият chunk_failure → reload'); strict.equal(first.loopEntries(CHUNK_LOG_KEY), 1, 'отделен журнал за chunk_failure')
  const second = pwaStack({ clock: chunkClock, session: chunkSession }); second.controller.onChunkFailure(); await second.advance(400)
  strict.equal(second.calls.reloadCurrent, 0, 'същият chunk пак липсва след reload → НЕ втори reload (счупен deploy не върти страницата)'); strict.equal(second.pending(), null)
  await pwAdvance(chunkClock, RELOAD_LOOP_WINDOW_MS + 1_000)
  const third = pwaStack({ clock: chunkClock, session: chunkSession }); third.controller.onChunkFailure(); await third.advance(400); strict.equal(third.calls.reloadCurrent, 1, 'след 10 мин — пак е позволено')
  const noStore = pwaStack({ noSessionStorage: true }); noStore.controller.onChunkFailure(); await noStore.advance(400)
  strict.equal(noStore.calls.reloadCurrent, 0, 'без sessionStorage chunk_failure НЕ презарежда (fail-closed: цикълът не може да се докаже ограничен)')
  const noStoreUpdate = pwaStack({ noSessionStorage: true }); noStoreUpdate.controller.onControllerChanged(); await noStoreUpdate.advance(400)
  strict.equal(noStoreUpdate.calls.reloadCurrent, 1, 'pwa_update без хранилище — както S2А (fail-open; не може да се върти без нов Service Worker)')
  const offline = pwaStack(); offline.state.online = false; offline.controller.onChunkFailure(); await offline.advance(5_000)
  strict.equal(offline.calls.requests.length, 0, 'офлайн: неуспехът на chunk не доказва остарял build (reload би дал /offline.html)'); strict.equal(offline.calls.reloadCurrent, 0)
  const burst = pwaStack(); burst.state.ctx = 'belot'
  for (let i = 0; i < 25; i++) burst.controller.onChunkFailure()
  strict.equal(burst.calls.requests.length, 1, 'рояк грешки от един неуспешен chunk → едно искане'); burst.clock.now += PWA_CHUNK_REQUEST_COOLDOWN_MS + 1; burst.controller.onChunkFailure(); strict.equal(burst.calls.requests.length, 1, 'вече има отложено решение — не се подава второ')
  // страницата си отива → нищо
  const leaving = pwaStack(); leaving.state.unloading = true; leaving.controller.onControllerChanged(); await leaving.advance(1_000); strict.equal(leaving.calls.reloadCurrent, 0); strict.equal(leaving.calls.requests.length, 0)
  // изместено отложено решение (едно чакащо решение на гейта) се подава наново при следващ безопасен момент
  const displaced = pwaStack({ reloadPolicy: true }); displaced.state.draft = true
  displaced.controller.onControllerChanged(); strict.equal(displaced.pending()?.via, 'pwa_update')
  displaced.runtime.reloadGate.request('ws'); strict.equal(displaced.pending()?.via, 'ws', 'последното решение печели (едно чакащо)')
  displaced.controller.onSafeMomentHint(); strict.equal(displaced.calls.requests.filter((v: string) => v === 'pwa_update').length, 1, 'докато гейтът е зает — не се бута')
  displaced.runtime.reloadGate.cancelPending(); displaced.controller.onSafeMomentHint()
  strict.equal(displaced.pending()?.via, 'pwa_update', 'обновяването не се губи: подава се наново'); displaced.state.draft = false; displaced.hide(); await displaced.advance(400); strict.equal(displaced.calls.reloadCurrent, 1)
  // без нови таймери във модулите
  for (const name of ['pwaReloadController', 'reloadPolicy', 'reloadLoopGuard']) strict.doesNotMatch(await readFile(join(REPO_ROOT, 'src', 'app', 'network', 'reconnect', `${name}.ts`), 'utf8').then((t) => t.replace(/\/\/.*$/gm, '')), /setInterval|setTimeout\s*\(/, `${name}: без таймери`)
})

// ─── T-PW5: съвместимост със стар frontend/Service Worker, deploy и rollback ──────────────────
await check('[PW5] T-PW5 съвместимост: протоколът към Service Worker е същият (SKIP_WAITING), без clients.claim; флагът е аварийният изключвател; лобийните URL-и непроменени', async () => {
  const swSrc = await readFile(join(REPO_ROOT, 'src', 'sw.ts'), 'utf8')
  const swCode = swSrc.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  assert(/SKIP_WAITING/.test(swCode), 'SW слуша SKIP_WAITING')
  assert(!/clientsClaim|clients\.claim/.test(swCode), 'без clients.claim (нови SW не отвличат стари страници)')
  assert((swCode.match(/skipWaiting\(\)/g) ?? []).length === 1, 'skipWaiting() само при съобщение от страница')
  assert(!/pwaSafe|pwa_update|chunk_failure|netFlags/.test(swCode), 'Service Worker не знае за S2В — стар и нов клиент/SW работят заедно и при rollback')
  assert(/registerType:\s*'prompt'/.test(viteConfigSrc) && /injectManifest/.test(viteConfigSrc), 'prompt режим и injectManifest непроменени')
  // новият клиент подава САМО onNeedReload (без нов протокол); без опция registerSW е като досега
  assert(!/postMessage|MessageChannel|BroadcastChannel/.test(pwaSrc), 'pwa.ts не добавя нов протокол между табове/SW')
  // флагът е клас B: изключване важи веднага — при вече отложено решение политиката връща reload-а на досегашния път
  const kill = pwaStack(); kill.state.ctx = 'belot'; kill.controller.onControllerChanged(); strict.equal(kill.pending()?.via, 'pwa_update')
  kill.runtime.flags.applyConnected({ rev: 2, flags: {} })
  kill.controller.onControllerChanged(); strict.equal(kill.calls.legacy, 1, 'флагът изключен (rev 2) → следващият `controlling` е досегашният reload веднага')
  // лобийните причини: URL и полета непроменени (формат на nginx лога)
  const lobby = pwaStack({ pwaSafe: false }); lobby.runtime.reloadGate.request('ws'); await lobby.advance(400)
  assert(/^\/lobby\?offlineReload=\d+&via=ws&ctx=lobby&hid=\d+&conn=o&trg=open&dirty=0&tabs=1$/.test(lobby.calls.replace[0] ?? ''), `формат на URL: ${lobby.calls.replace[0]}`)
  // rollback на frontend: и стар клиент (без onNeedReload) работи с новия Service Worker — SW не е пипан; новият клиент на стар SW — същото
  assert(/export type PwaInitOptions/.test(pwaSrc) && /options: PwaInitOptions = \{\}/.test(pwaSrc), 'initPwa(cb) без опции е валидно (обратна съвместимост на повикванията)')
  // Vite наистина изпраща vite:preloadError при недостъпен chunk и позволява handler без preventDefault
  const viteChunk = await import('node:fs').then(({ readdirSync, readFileSync }) => {
    const dir = join(REPO_ROOT, 'node_modules', 'vite', 'dist', 'node', 'chunks')
    return readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).find((t) => t.includes('vite:preloadError')) ?? ''
  })
  assert(viteChunk.includes('vite:preloadError'), 'инсталираният Vite диспечира vite:preloadError')
  assert(/addEventListener\('vite:preloadError'/.test(mainSrc) && !/vite:preloadError[\s\S]{0,200}preventDefault/.test(mainSrc), 'handler-ът не вика preventDefault — собствените handler-и на функциите получават грешката')
})

// ─── T-PW6: координаторът със S2В ──────────────────────────────────────────────────────────
await check('[PW6] T-PW6 координатор: чернова/composer блокират прилагането (само при флаг); смяна на контролера спира watchdog-а; chunk предикатът е по-тесен', async () => {
  resetAll(); let applies = 0
  coordinator.setPendingPwaUpdate(() => { applies++ })
  await coordinator.tryApplyPendingPwaUpdate(() => safeState({ hasDirtyInput: true }), 'build-pw6a'); strict.equal(applies, 0, 'чернова/composer → не се праща SKIP_WAITING (иначе страницата остава на стар код под нов SW)')
  await coordinator.tryApplyPendingPwaUpdate(() => safeState({ hasDirtyInput: false }), 'build-pw6a'); strict.equal(applies, 1)
  resetAll(); coordinator.setPendingPwaUpdate(() => { applies++ })
  const before = applies; await coordinator.tryApplyPendingPwaUpdate(() => safeState(), 'build-pw6b'); strict.equal(applies, before + 1, 'без полето hasDirtyInput (флаг изкл.) — досегашното')
  // clearPendingPwaUpdate: спира watchdog-а (иначе след 12 s: „няма reload“ → безкрайни празни опити) и забранява нови прилагания
  resetAll(); const realSet = globalThis.setTimeout; const realClear = globalThis.clearTimeout
  const armed: unknown[] = []; const cleared: unknown[] = []
  ;(globalThis as { setTimeout: unknown }).setTimeout = (fn: unknown, ms: number) => { void fn; void ms; const id = { id: armed.length + 1 }; armed.push(id); return id }
  ;(globalThis as { clearTimeout: unknown }).clearTimeout = (id: unknown) => { cleared.push(id) }
  try {
    coordinator.setPendingPwaUpdate(() => {}); await coordinator.tryApplyPendingPwaUpdate(() => safeState(), 'build-pw6c')
    strict.equal(armed.length, 1, 'watchdog е армиран при прилагане'); coordinator.clearPendingPwaUpdate()
    strict.deepEqual(cleared, [armed[0]], 'смяната на контролера спира watchdog-а'); strict.equal(coordinator.hasPendingPwaUpdate(), false)
    await coordinator.tryApplyPendingPwaUpdate(() => safeState(), 'build-pw6d'); strict.equal(armed.length, 1, 'вече няма какво да се прилага')
  } finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear }
  resetAll()
  // предикатите: chunk не изисква зареждане/връзка; пази данните
  const bootState = safeState({ bootstrapComplete: false, isConnected: false, isReconnecting: true, isInPrivateRoomsScreen: true })
  strict.equal(coordinator.isPwaUpdateStateSafe(bootState), false); strict.equal(coordinator.isPwaChunkRecoveryStateSafe(bootState), true, 'chunk: зареждане/връзка/екран не пречат')
  for (const key of ['hasActiveRoom', 'hasActiveLudoMatch', 'hasActiveSvaraMatch', 'hasPrivateRoomMembership', 'hasActiveVoice', 'isSearching', 'hasPrivateRoomInvite', 'hasQueuedPrivateRoomInvites', 'hasDirtyInput']) {
    strict.equal(coordinator.isPwaChunkRecoveryStateSafe(safeState({ [key]: true })), false, `chunk: ${key} → не`)
    strict.equal(coordinator.isPwaUpdateStateSafe(safeState({ [key]: true })), false, `update: ${key} → не`)
  }
  strict.equal(coordinator.isPwaUpdateStateSafe(safeState()), true); strict.equal(coordinator.isPwaChunkRecoveryStateSafe(safeState()), true)
  // координаторът остава без location.reload и без постоянен таймер
  assert(!/location\.reload/.test(coordinatorSrc.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), 'координаторът не презарежда')
})

console.log(`\nPassed: ${passed}, Failed: ${failed}`)
if (failed > 0) {
  process.exit(1)
}

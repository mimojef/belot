/**
 * Централен координатор за тихо автоматично прилагане на PWA update-и.
 *
 * updateSW(true) (от virtual:pwa-register) изпраща SKIP_WAITING и resolve-ва
 * веднага след това — НЕ изчаква controllerchange/reload. Реалният reload
 * идва от отделен, вече закачен `controlling` listener вътре в vite-plugin-pwa
 * (виж node_modules/vite-plugin-pwa/dist/client/build/register.js). Затова
 * не можем да третираме resolve-натия updateSW(true) promise като "update
 * завършен" — само watchdog timeout (страницата все още жива след разумен
 * срок) казва надеждно, че reload не е настъпил и трябва да позволим retry.
 */

export type PwaUpdateSafetyState = {
  bootstrapComplete: boolean
  hasActiveRoom: boolean
  isSearching: boolean
  hasPrivateRoomInvite: boolean
  hasQueuedPrivateRoomInvites: boolean
  isInPrivateRoomsScreen: boolean
  isConnected: boolean
  isReconnecting: boolean
  // Ludo паралел на hasActiveRoom — виж audit findings-а: Белот-овото
  // hasActiveRoom() е Белот-специфичен модул (createActiveRoomFlowController.ts),
  // не знае нищо за Ludo-вия _ludoController. Source of truth: реалното
  // съществуване на active gameplay controller-а (main.ts::getPwaSafetyState,
  // прокарано от createLobbyFlowController.ts::getPwaUpdateSafetySnapshot),
  // НЕ URL/currentScreen — остава true докато end-game popup-ът стои отворен
  // (controller-ът се destroy-ва едва при OK/Exit), и false само докато
  // потребителят разглежда /games/ludo лобито БЕЗ активен match.
  hasActiveLudoMatch: boolean
  // Етап 2Б.3.7.3 — огледален на hasActiveLudoMatch по-горе. Доказан реален
  // архитектурен пропуск, намерен при real-browser QA: координаторът
  // изобщо не знаеше нищо за Свара и би сметнал активен Svara мач за
  // "безопасен" момент за тихо презареждане на страницата при pending PWA
  // update — точно каквото Белот/Ludo изрично избягват чрез hasActiveRoom/
  // hasActiveLudoMatch. Source of truth: _svaraLobbyController.isInActiveMatch() —
  // true само докато текущата маса е в 'in-progress' фаза, не и докато
  // потребителят просто разглежда списъка/чакащата стая.
  hasActiveSvaraMatch: boolean
  /**
   * Член на чакаща частна маса (вкл. чакалнята и „Изчакай в лоби“): тихото
   * презареждане би прекъснало гласа и би сменило страницата (нова гласова
   * сесия за всички на масата).
   */
  hasPrivateRoomMembership: boolean
  /** Активна или възстановяваща се гласова сесия на тази страница. */
  hasActiveVoice: boolean
  /**
   * S2В (флаг `pwaSafe`): неизпратена чернова на текущия профил или фокусиран composer — прилагането (и reload-ът след него)
   * би ги загубило. Липсва/false при изключен флаг (досегашното поведение).
   */
  hasDirtyInput?: boolean
}

export type PwaApplyFn = () => void | Promise<void>

const WATCHDOG_MS = 12_000
const RETRY_COOLDOWN_MS = 30_000
const GUARD_KEY_PREFIX = 'pwa-auto-update-attempt:'

let pendingApplyFn: PwaApplyFn | null = null
let updateApplyInProgress = false
let lastFailedAttemptAt: number | null = null
let watchdogTimerId: ReturnType<typeof setTimeout> | null = null

export function hasPendingPwaUpdate(): boolean {
  return pendingApplyFn !== null
}

export function setPendingPwaUpdate(applyFn: PwaApplyFn): void {
  pendingApplyFn = applyFn
}

/**
 * S2В: новият Service Worker вече контролира страницата (собствено прилагане или от друг таб) — чакащото прилагане е
 * безсмислено: спира watchdog-а (иначе след 12 s той отчита „няма reload“ и започват безкрайни повторни опити с празен SKIP_WAITING).
 */
export function clearPendingPwaUpdate(): void {
  pendingApplyFn = null
  updateApplyInProgress = false
  clearWatchdog()
}

/** Подпис на всичко, което решава дали прилагането е безопасно, плюс фазата на прилагане (в ход / пауза след неуспех). */
function getApplySignature(state: PwaUpdateSafetyState, now: number): string {
  const bits = [
    state.bootstrapComplete, state.hasActiveRoom, state.isSearching, state.hasPrivateRoomInvite, state.hasQueuedPrivateRoomInvites,
    state.isInPrivateRoomsScreen, state.isConnected, state.isReconnecting, state.hasActiveLudoMatch, state.hasActiveSvaraMatch,
    state.hasPrivateRoomMembership, state.hasActiveVoice, state.hasDirtyInput === true,
  ]
  const phase = updateApplyInProgress ? 'p' : withinRetryCooldown(now) ? 'c' : 'i'
  return `${bits.map((bit) => (bit ? '1' : '0')).join('')}:${phase}`
}

let lastEvaluatedSignature = ''

/**
 * S2В (флаг `pwaSafe`): дали да се прави опит за прилагане. 'event' — значимо събитие (нов update, край на зареждането, връщане в
 * страницата, възстановена връзка, край на мач): винаги. 'message' — произволно WS съобщение: досега ВСЯКО съобщение
 * караше координатора да преценява (D10); сега само когато нещо от решаващото безопасността състояние се е променило от
 * последната преценка (подпис) — без таймер и без постоянно запитване. Без чакащ update — никога.
 */
export function shouldAttemptPwaApply(trigger: 'event' | 'message', state: PwaUpdateSafetyState, now: number): boolean {
  if (pendingApplyFn === null) return false
  const signature = getApplySignature(state, now)
  if (trigger === 'message' && signature === lastEvaluatedSignature) return false
  lastEvaluatedSignature = signature
  return true
}

/** Състоянието е безопасно за прилагане на update-а (и за презареждане след него). Една дефиниция за координатора и за ReloadGate. */
export function isPwaUpdateStateSafe(state: PwaUpdateSafetyState): boolean {
  return isSafeToApply(state)
}

/**
 * S2В: състоянието е безопасно за презареждане заради недостъпен chunk (`chunk_failure`). По-тясно от `isPwaUpdateStateSafe`:
 * не изисква завършено зареждане и връзка — недостъпният chunk най-често е точно причината те да не завършат. Пази само това,
 * което reload би загубил: активна игра/мач, чакалня/членство, глас, търсене, покани и неизпратен текст.
 */
export function isPwaChunkRecoveryStateSafe(state: PwaUpdateSafetyState): boolean {
  if (state.hasActiveRoom) return false
  if (state.hasActiveLudoMatch) return false
  if (state.hasActiveSvaraMatch) return false
  if (state.hasPrivateRoomMembership) return false
  if (state.hasActiveVoice) return false
  if (state.isSearching) return false
  if (state.hasPrivateRoomInvite) return false
  if (state.hasQueuedPrivateRoomInvites) return false
  if (state.hasDirtyInput === true) return false
  return true
}

function isSafeToApply(state: PwaUpdateSafetyState): boolean {
  if (!state.bootstrapComplete) return false
  if (state.hasActiveRoom) return false
  if (state.hasActiveLudoMatch) return false
  if (state.hasActiveSvaraMatch) return false
  if (state.hasPrivateRoomMembership) return false
  if (state.hasActiveVoice) return false
  if (state.hasDirtyInput === true) return false
  if (state.isSearching) return false
  if (state.hasPrivateRoomInvite) return false
  if (state.hasQueuedPrivateRoomInvites) return false
  if (state.isInPrivateRoomsScreen) return false
  if (!state.isConnected) return false
  if (state.isReconnecting) return false
  return true
}

function withinRetryCooldown(now: number): boolean {
  return lastFailedAttemptAt !== null && now - lastFailedAttemptAt < RETRY_COOLDOWN_MS
}

function clearWatchdog(): void {
  if (watchdogTimerId !== null) {
    clearTimeout(watchdogTimerId)
    watchdogTimerId = null
  }
}

/**
 * Единствената точка, която реално прилага pending update-а. Всички event
 * handlers викат само нея — никой не прилага update директно.
 */
export async function tryApplyPendingPwaUpdate(
  getSafetyState: () => PwaUpdateSafetyState,
  buildId: string,
): Promise<void> {
  if (pendingApplyFn === null) return
  if (updateApplyInProgress) return

  const now = Date.now()
  if (withinRetryCooldown(now)) return

  const guardKey = `${GUARD_KEY_PREFIX}${buildId}`
  const existingAttempt = readGuardAttemptTimestamp(guardKey)
  if (existingAttempt !== null && now - existingAttempt < WATCHDOG_MS) {
    // Опит вече в ход за този build (напр. паралелно събитие) — не дублирай.
    return
  }

  if (!isSafeToApply(getSafetyState())) return

  const applyFn = pendingApplyFn
  updateApplyInProgress = true
  writeGuardAttemptTimestamp(guardKey, now)

  clearWatchdog()
  watchdogTimerId = setTimeout(() => {
    // Страницата е все още жива WATCHDOG_MS след опита → reload не е
    // настъпил (controllerchange никога не дойде, или е бил отхвърлен
    // някъде по веригата). Позволи контролиран бъдещ retry.
    watchdogTimerId = null
    updateApplyInProgress = false
    lastFailedAttemptAt = Date.now()
    clearGuardAttempt(guardKey)
    console.warn('[pwa] update apply watchdog timed out — no reload observed, will retry later')
  }, WATCHDOG_MS)

  try {
    // Само изпраща SKIP_WAITING; НЕ чака controllerchange/reload.
    // Не викаме location.reload() тук — vite-plugin-pwa вече го прави
    // чрез своя вграден `controlling` listener след истинския controllerchange.
    await Promise.resolve(applyFn())
    // Ако страницата все още работи, watchdog-ът по-горе ще прихване
    // липсващ reload. Ако reload наистина настъпи, целият JS контекст
    // (включително този timer) изчезва заедно със старата страница —
    // няма нужда от explicit success/"done" маркиране.
  } catch (error) {
    clearWatchdog()
    updateApplyInProgress = false
    lastFailedAttemptAt = Date.now()
    clearGuardAttempt(guardKey)
    console.warn('[pwa] update apply failed, will retry later', error)
  }
}

function readGuardAttemptTimestamp(guardKey: string): number | null {
  try {
    const raw = sessionStorage.getItem(guardKey)
    if (raw === null) return null
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : null
  } catch {
    return null
  }
}

function writeGuardAttemptTimestamp(guardKey: string, timestamp: number): void {
  try {
    sessionStorage.setItem(guardKey, String(timestamp))
  } catch { /* sessionStorage unavailable — guard degrades to in-memory only */ }
}

function clearGuardAttempt(guardKey: string): void {
  try {
    sessionStorage.removeItem(guardKey)
  } catch { /* ignore */ }
}

// Изложено само за тестове — рестартира вътрешния module state между сценарии.
export function __resetPwaUpdateCoordinatorForTests(): void {
  pendingApplyFn = null
  updateApplyInProgress = false
  lastFailedAttemptAt = null
  lastEvaluatedSignature = ''
  clearWatchdog()
}

// Изложено само за тестове — позволява детерминистична симулация "cooldown-ът
// вече е изтекъл", без реални setTimeout изчаквания в теста.
export function __setLastFailedAttemptAtForTests(timestamp: number | null): void {
  lastFailedAttemptAt = timestamp
}

export const __RETRY_COOLDOWN_MS_FOR_TESTS = RETRY_COOLDOWN_MS

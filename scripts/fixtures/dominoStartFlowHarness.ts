// Fixture за checkDominoStartFlow.ts — РЕАЛНОТО свързване на клиента на Домино като в main.ts: следенето на мача (createDominoReconnect) → мост (createDominoMatchBridge) → изпълнител с повторен опит
// (createDominoScreenRunner) → РЕАЛНИЯТ екран на мача (createDominoMatchScreen) и РЕАЛНИЯТ прозорец „Върни се“ (createDominoMandatoryReturn). Сървърните съобщения идват от теста (window.__sf.feed) —
// реални кадри от РЕАЛНИЯ сървърен код (оркестратор, хранилище, лоби, канал). Единственото изкуствено е динамичният внос на екрана: `failLoads`/`loadDelayMs`/`setHang` го карат да се проваля/забавя/зависва.
// Сроковете (изчакване на полето, срок на опит за зареждане) са кратки, само за проверката; в main.ts са `DOMINO_BOARD_OPEN_GRACE_MS` и `DOMINO_SCREEN_LOAD_TIMEOUT_MS`.
import { createDominoMatchScreen, type DominoMatchScreen } from '/src/app/games/domino/board/createDominoMatchScreen.ts'
import { createDominoMandatoryReturn, DOMINO_MANDATORY_RETURN_OVERLAY_ID } from '/src/app/games/domino/dominoMandatoryReturn.ts'
import { createDominoMatchBridge, createDominoScreenRunner } from '/src/app/games/domino/dominoScreenRunner.ts'
import { createDominoReconnect } from '/src/app/network/reconnect/dominoReconnect.ts'

const params = new URLSearchParams(window.location.search)
let currentProfile: string | null = params.get('me') ?? 'p1'
const graceMs = Number(params.get('grace') ?? 900)
const loadTimeoutMs = Number(params.get('timeout') ?? 1800)
let failLoads = 0
let loadDelayMs = 0
/** Зависнал внос: `load` не завършва, докато не бъде пуснат (`releaseHang`). */
let hang = false
const hangReleases: Array<() => void> = []
let loads = 0
let recovered = 0
let screenRef: DominoMatchScreen | null = null
const requests: string[] = []
const closes: string[] = []
const errors: string[] = []
const settled: Array<string | null> = []
/** Мачовете, които полето е отворило (`onBoardOpened`) — „закъсняло зареждане не отваря стар мач“. */
const opened: string[] = []
/** Действия, подадени през СЪЩАТА опашка на изпълнителя (`queueMarker`) — кои са се изпълнили. */
const markers: string[] = []

// Колко пъти прозорецът „Върни се“ е бил показан (и кога) — за проверка „никога не се появява при нормален старт“.
let overlayShown = 0
new MutationObserver((records) => {
  for (const record of records) {
    for (const node of record.addedNodes) if (node instanceof HTMLElement && node.id === DOMINO_MANDATORY_RETURN_OVERLAY_ID) overlayShown += 1
  }
}).observe(document.body, { childList: true })

const mandatory = createDominoMandatoryReturn({
  isSignedIn: () => currentProfile !== null,
  isLandingShown: () => false,
  isBoardOpen: (matchId) => screenRef !== null && screenRef.isOpen() && screenRef.getMatchId() === matchId,
  // Както в main.ts: „Върни се“ зарежда полето (при предишен неуспех — наново) и иска състояние; неуспехът връща прозореца веднага.
  onReturn: (matchId) => runner.run((screen) => screen.reopen(matchId), { explicit: true }),
  boardOpenGraceMs: graceMs,
})

const runner = createDominoScreenRunner<DominoMatchScreen>({
  load: async () => {
    loads += 1
    if (loadDelayMs > 0) await new Promise<void>((resolve) => window.setTimeout(resolve, loadDelayMs))
    if (hang) await new Promise<void>((resolve) => { hangReleases.push(resolve) })
    if (failLoads > 0) { failLoads -= 1; throw new Error('Failed to fetch dynamically imported module') }
    // Един екран при закъсняло завършване на изоставен внос (както в main.ts).
    if (screenRef !== null) return screenRef
    const screen = createDominoMatchScreen({
      get localProfileId(): string { return currentProfile ?? '' },
      getServerNow: () => Date.now(),
      loadProfile: async () => null,
      knownProfiles: () => new Map(),
      sendCommand: () => true,
      requestState: (matchId) => { requests.push(matchId) },
      acknowledgeResult: () => undefined,
      requestResults: () => undefined,
      onClose: (reason, matchId) => { closes.push(`${reason}:${matchId}`); if (reason === 'left') tracker.forget(matchId) },
      onReturnRequired: (matchId) => mandatory.note(matchId),
      isReturnPending: (matchId) => mandatory.isPending(matchId),
      onReturnSettled: (matchId) => { settled.push(matchId); mandatory.clear(matchId ?? undefined) },
      onBoardOpened: (matchId) => { opened.push(matchId); mandatory.sync() },
    })
    screenRef = screen
    return screen
  },
  onError: (error) => { errors.push(error instanceof Error ? error.message : String(error)) },
  loadTimeoutMs,
})

const bridge = createDominoMatchBridge<DominoMatchScreen, Parameters<DominoMatchScreen['applyState']>[0], Parameters<DominoMatchScreen['applyActiveMatch']>[0]>({
  runner,
  mandatory: { expect: (matchId) => mandatory.expect(matchId), note: (matchId) => mandatory.note(matchId), clear: (matchId) => mandatory.clear(matchId) },
  isCurrent: (matchId) => tracker.getSession().matchId === matchId,
  applyState: (screen, message) => screen.applyState(message),
  applyActiveMatch: (screen, message) => screen.applyActiveMatch(message),
  isLiveState: (message) => message.view.phase !== 'finished',
  matchIdOfState: (message) => message.matchId,
  isLiveActive: (message) => message.phase !== 'finished',
  matchIdOfActive: (message) => message.matchId,
})

const tracker = createDominoReconnect({
  flags: { isEnabled: () => true, beginCycle: () => undefined, endCycle: () => undefined },
  setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: (id) => window.clearTimeout(id as number),
  getExpectedProfileId: () => currentProfile,
  requestState: (matchId) => { requests.push(`tracker:${matchId ?? ''}`); return true },
  onState: (message) => { void bridge.onState(message) },
  onActiveMatch: (message) => { void bridge.onActiveMatch(message) },
  onMatchGone: (info) => { mandatory.clear(info.matchId ?? undefined); void runner.run((screen) => screen.applyMatchGone(info)) },
  onCommandResult: (message) => { void runner.run((screen) => screen.applyCommandResult(message)) },
  onResults: (message) => { void runner.run((screen) => screen.applyResults(message)) },
  onRecovered: () => { recovered += 1 },
})

;(window as unknown as Record<string, unknown>).__sf = {
  /** Сървърно съобщение на мача (като `dominoRecoveryRef.onServerMessage` в main.ts). */
  feed: (message: Parameters<typeof tracker.onServerMessage>[0]) => tracker.onServerMessage(message),
  setFailLoads: (count: number) => { failLoads = count },
  setLoadDelay: (ms: number) => { loadDelayMs = ms },
  setProfile: (profileId: string | null) => { currentProfile = profileId; mandatory.sync() },
  /** Зависнал внос: от тук нататък `load` не завършва до `releaseHang`. */
  setHang: (value: boolean) => { hang = value },
  /** Подава през реалния изпълнител (неизрично, по ред) действие, което само записва етикета си. */
  queueMarker: (label: string) => { void runner.run(() => { markers.push(label) }) },
  /** Вносът най-после завършва (късно): чакащите `load` продължават и създават екрана. */
  releaseHang: () => { hang = false; for (const release of hangReleases.splice(0)) release() },
  /** Смяна на профила, както `resetDominoForProfileChange` в main.ts. */
  switchProfile: (profileId: string | null) => { currentProfile = profileId; mandatory.clear(); tracker.forget(); runner.invalidate(); try { screenRef?.close() } catch { /* без значение */ } },
  /** Потвърдено напускане, както го прави екранът: полето се затваря; `forget` — както в `onClose('left')` на main.ts. */
  confirmedLeave: (matchId: string, forget: boolean) => { screenRef?.close(); closes.push(`left:${matchId}`); if (forget) tracker.forget(matchId) },
  lose: () => tracker.handleLost({ at: Date.now(), epoch: 1, cause: 'close' }),
  connected: () => tracker.onConnected({ clientId: 'c2', serverInstanceId: 's1', profileId: currentProfile, epoch: 2 }),
  session: () => tracker.getSession(),
  click: () => { (document.querySelector('[data-domino-active-match-return="1"]') as HTMLElement | null)?.click() },
  overlayNotice: () => document.querySelector('[data-mandatory-return-notice="1"]')?.textContent ?? null,
  state: () => ({
    overlay: document.getElementById(DOMINO_MANDATORY_RETURN_OVERLAY_ID) !== null,
    overlayShown,
    boardOpen: document.querySelector('[data-domino-match="1"]') !== null,
    boardMatch: screenRef?.getMatchId() ?? null,
    screenOpen: screenRef?.isOpen() ?? false,
    loads,
    recovered,
    requests: [...requests],
    closes: [...closes],
    errors: [...errors],
    settled: [...settled],
    opened: [...opened],
    markers: [...markers],
    mandatoryMatch: mandatory.getMatchId(),
    expectedMatch: mandatory.getExpectedMatchId(),
  }),
}

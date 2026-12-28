// Fixture за checkDominoStage7G.ts — РЕАЛНИЯТ екран на игровото поле на Домино и РЕАЛНИЯТ помощник за задължително връщане (dominoMandatoryReturn) върху изгледи от РЕАЛНИЯ двигател (подадени през
// window.__dm). Без сървър и без мрежа: всичко, което екранът би изпратил/извикал (заявки, потвърждения, звуци, опресняване на баланса), се записва; „сървърът“ е тестът.
import { createDominoMatchScreen, type DominoMatchAudioPort } from '/src/app/games/domino/board/createDominoMatchScreen.ts'
import { createDominoMandatoryReturn } from '/src/app/games/domino/dominoMandatoryReturn.ts'

const profiles = new Map<string, { displayName: string; avatarUrl: string | null }>()
const commands: Array<{ matchId: string; command: Record<string, unknown>; requestId: string }> = []
const closes: Array<{ reason: string; matchId: string }> = []
const requests: string[] = []
const audio: string[] = []
const settled: Array<string | null> = []
const opened: string[] = []
let walletRefreshes = 0
let resultsRequests = 0
// Етап 9А: известия за анулиран мач — потвържденията към сървъра и заявките за известия (записват се; „сървърът“ е тестът).
const cancelAcks: string[] = []
let cancelRequests = 0
// Етап 9Б: заявките за кампанийни единици към сървъра (записват се; „сървърът“ е тестът). Включва се само с `?credit=1`, за да не се променя поведението на останалите проверки.
const creditRequests: string[] = []
let soundEnabled = true
let landing = false
let signedIn = true
let serverNow = Date.now()

const params = new URLSearchParams(window.location.search)
const localProfileId = params.get('me') ?? 'ann'
// `?legacy=1` — без задължителния прозорец (досегашният път: директно състояние).
const withMandatory = params.get('legacy') !== '1'
const withCampaignCredit = params.get('credit') === '1'

const audioPort: DominoMatchAudioPort = {
  prime: () => { audio.push('prime') },
  tilePlaced: () => { audio.push('place') },
  tileDrawn: () => { audio.push('draw') },
  dealTick: () => { audio.push('deal-tick') },
  roundEnded: () => { audio.push('round-end') },
  matchEnded: (won) => { audio.push(`match-end:${won ? 'win' : 'loss'}`) },
  pass: (gender) => { audio.push(`pass:${gender ?? 'unknown'}`) },
  isEnabled: () => soundEnabled,
  setEnabled: (enabled) => { soundEnabled = enabled; audio.push(`enabled:${enabled}`) },
  stop: () => { audio.push('stop') },
}

const mandatory = createDominoMandatoryReturn({
  isSignedIn: () => signedIn,
  isLandingShown: () => landing,
  isBoardOpen: (matchId) => screen.isOpen() && screen.getMatchId() === matchId,
  onReturn: (matchId) => { screen.reopen(matchId) },
})

const screen = createDominoMatchScreen({
  localProfileId,
  getServerNow: () => serverNow,
  loadProfile: async (id) => profiles.get(id) ?? null,
  knownProfiles: () => profiles,
  sendCommand: (matchId, command, requestId) => { commands.push({ matchId, command: command as unknown as Record<string, unknown>, requestId }); return true },
  requestState: (matchId) => { requests.push(matchId) },
  acknowledgeResult: (matchId) => { requests.push(`ack:${matchId}`) },
  onClose: (reason, matchId) => { closes.push({ reason, matchId }) },
  onWalletRefresh: () => { walletRefreshes += 1 },
  audio: audioPort,
  requestResults: () => { resultsRequests += 1 },
  acknowledgeCancellation: (matchId) => { cancelAcks.push(matchId) },
  requestCancellations: () => { cancelRequests += 1 },
  ...(withCampaignCredit ? { requestCampaignCredit: (matchId: string) => { creditRequests.push(matchId) } } : {}),
  ...(withMandatory
    ? {
        onReturnRequired: (matchId: string) => mandatory.note(matchId),
        isReturnPending: (matchId: string) => mandatory.isPending(matchId),
        onReturnSettled: (matchId: string | null) => { settled.push(matchId); mandatory.clear(matchId ?? undefined) },
        onBoardOpened: (matchId: string) => { opened.push(matchId); mandatory.sync() },
      }
    : {}),
})

;(window as unknown as Record<string, unknown>).__dm = {
  screen,
  mandatory,
  commands,
  closes,
  requests,
  audio,
  settled,
  opened,
  walletRefreshes: () => walletRefreshes,
  resultsRequests: () => resultsRequests,
  cancelAcks,
  cancelRequests: () => cancelRequests,
  creditRequests,
  applyCampaignCredit: (id: string, credit: Parameters<typeof screen.applyCampaignCredit>[1]) => screen.applyCampaignCredit(id, credit),
  setProfiles(entries: Array<[string, { displayName: string; avatarUrl: string | null }]>) { profiles.clear(); for (const [id, info] of entries) profiles.set(id, info) },
  setNow(value: number) { serverNow = value },
  setLanding(value: boolean) { landing = value; mandatory.sync() },
  setSignedIn(value: boolean) { signedIn = value; mandatory.sync() },
  isSoundEnabled: () => soundEnabled,
  applyState: (message: Parameters<typeof screen.applyState>[0]) => screen.applyState(message),
  applyActiveMatch: (message: Parameters<typeof screen.applyActiveMatch>[0]) => screen.applyActiveMatch(message),
  applyMatchGone: (info: Parameters<typeof screen.applyMatchGone>[0]) => screen.applyMatchGone(info),
  applyResults: (message: Parameters<typeof screen.applyResults>[0]) => screen.applyResults(message),
  applyCancellations: (message: Parameters<typeof screen.applyCancellations>[0]) => screen.applyCancellations(message),
  applyCommandResult: (message: Parameters<typeof screen.applyCommandResult>[0]) => screen.applyCommandResult(message),
  reopen: (id: string) => screen.reopen(id),
}

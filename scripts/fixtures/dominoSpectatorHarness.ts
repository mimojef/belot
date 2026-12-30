// Fixture за checkDominoSpectatorBrowser.ts — РЕАЛНИЯТ екран на игровото поле на Домино (createDominoMatchScreen) в режим „зрител“ („Гледай“), върху ПУБЛИЧНИ изгледи от РЕАЛНИЯ двигател (window.__ds).
// Без сървър и без мрежа. Всичко, което зрителят НЕ бива да прави (команди, потвърждения, баланс, кампании, чат), е закачено към записващи функции — проверката твърди, че те остават празни.
import { createDominoMatchScreen } from '/src/app/games/domino/board/createDominoMatchScreen.ts'

const profiles = new Map<string, { displayName: string; avatarUrl: string | null }>()
/** Всичко, което екранът би изпратил/поискал навън. За зрител трябва да е празно (освен изричната заявка за наблюдение `watch:`). */
const outgoing: string[] = []
const closes: Array<{ reason: string; matchId: string }> = []
const sounds: string[] = []
/** Пуснат (течащ) сървърен часовник: `setNow` го поставя на дадено сървърно време, после тече с реалното (раздаването и звуците са по кадри от него). */
let clockOffset = 0

const screen = createDominoMatchScreen({
  spectator: true,
  localProfileId: 'viewer',
  getServerNow: () => Date.now() + clockOffset,
  loadProfile: async (id) => profiles.get(id) ?? null,
  knownProfiles: () => profiles,
  sendCommand: (matchId, command) => { outgoing.push(`command:${matchId}:${JSON.stringify(command)}`); return true },
  requestState: (matchId) => { outgoing.push(`watch:${matchId}`) },
  acknowledgeResult: (matchId) => { outgoing.push(`ack:${matchId}`) },
  onWalletRefresh: () => { outgoing.push('wallet') },
  requestResults: () => { outgoing.push('results') },
  acknowledgeCancellation: (matchId) => { outgoing.push(`cancel-ack:${matchId}`) },
  requestCancellations: () => { outgoing.push('cancellations') },
  requestCampaignCredit: (matchId) => { outgoing.push(`campaign:${matchId}`) },
  onReturnRequired: (matchId) => { outgoing.push(`return-required:${matchId}`) },
  onReturnSettled: () => { outgoing.push('return-settled') },
  onBoardOpened: (matchId) => { outgoing.push(`board-opened:${matchId}`) },
  sendEmojiReaction: undefined,
  chat: undefined,
  onClose: (reason, matchId) => { closes.push({ reason, matchId }) },
  audio: {
    prime: () => {},
    tilePlaced: () => { sounds.push('placed') },
    tileDrawn: () => { sounds.push('drawn') },
    dealTick: () => { sounds.push('deal') },
    roundEnded: () => { sounds.push('round-ended') },
    matchEnded: (won) => { sounds.push(`match-ended:${won}`) },
    pass: () => { sounds.push('pass') },
    isEnabled: () => true,
    setEnabled: () => {},
    stop: () => {},
  },
})

;(window as unknown as Record<string, unknown>).__ds = {
  screen,
  outgoing,
  closes,
  sounds,
  setProfiles(entries: Array<[string, { displayName: string; avatarUrl: string | null }]>) { profiles.clear(); for (const [id, info] of entries) profiles.set(id, info) },
  setNow(value: number) { clockOffset = value - Date.now() },
  applyUpdate: (message: Parameters<typeof screen.applySpectatorState>[0]) => screen.applySpectatorState(message),
  applyEnded: (message: Parameters<typeof screen.applySpectatorEnded>[0]) => screen.applySpectatorEnded(message),
  // Участнически входове, които в режим „зрител“ трябва да са безвредни (не отварят екрана, нищо не изпращат).
  applyParticipantState: (message: Parameters<typeof screen.applyState>[0]) => screen.applyState(message),
  applyResults: (message: Parameters<typeof screen.applyResults>[0]) => screen.applyResults(message),
}

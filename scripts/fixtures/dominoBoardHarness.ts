// Fixture за checkDominoBoardBrowser7B.ts — РЕАЛНИЯТ екран на игровото поле на Домино (createDominoMatchScreen) върху изгледи, произведени от РЕАЛНИЯ двигател (в Node) и подадени през
// window.__dm. Без сървър и без мрежа: командите се записват в window.__dm.commands; „сървърът“ е тестът.
import { createDominoMatchScreen } from '/src/app/games/domino/board/createDominoMatchScreen.ts'

const profiles = new Map<string, { displayName: string; avatarUrl: string | null }>()
const commands: Array<{ matchId: string; command: Record<string, unknown>; requestId: string }> = []
const closes: Array<{ reason: string; matchId: string }> = []
const requests: string[] = []
let serverNow = Date.now()
let connected = true

const params = new URLSearchParams(window.location.search)
const localProfileId = params.get('me') ?? 'ann'

const screen = createDominoMatchScreen({
  localProfileId,
  getServerNow: () => serverNow,
  loadProfile: async (id) => profiles.get(id) ?? null,
  knownProfiles: () => profiles,
  sendCommand: (matchId, command, requestId) => { if (!connected) return false; commands.push({ matchId, command: command as unknown as Record<string, unknown>, requestId }); return true },
  requestState: (matchId) => { requests.push(matchId) },
  acknowledgeResult: (matchId) => { requests.push(`ack:${matchId}`) },
  onClose: (reason, matchId) => { closes.push({ reason, matchId }) },
})

;(window as unknown as Record<string, unknown>).__dm = {
  screen,
  commands,
  closes,
  requests,
  setProfiles(entries: Array<[string, { displayName: string; avatarUrl: string | null }]>) { profiles.clear(); for (const [id, info] of entries) profiles.set(id, info) },
  setNow(value: number) { serverNow = value },
  setConnected(value: boolean) { connected = value },
  applyState: (message: Parameters<typeof screen.applyState>[0]) => screen.applyState(message),
  applyCommandResult: (message: Parameters<typeof screen.applyCommandResult>[0]) => screen.applyCommandResult(message),
  applyResults: (message: Parameters<typeof screen.applyResults>[0]) => screen.applyResults(message),
}

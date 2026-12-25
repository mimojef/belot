// Fixture за checkDominoBoardBrowser7B.ts — РЕАЛНИЯТ екран на игровото поле на Домино (createDominoMatchScreen) върху изгледи, произведени от РЕАЛНИЯ двигател (в Node) и подадени през
// window.__dm. Без сървър и без мрежа: командите се записват в window.__dm.commands; „сървърът“ е тестът.
import { createDominoMatchScreen } from '/src/app/games/domino/board/createDominoMatchScreen.ts'
// Етап 7В: РЕАЛНИЯТ общ панел на чата на масите (същият като в чакалнята и в мача на живо) с фалшив транспорт, който записва всичко.
import { createTableChatPanel } from '/src/app/tables/createTableChatPanel.ts'

const profiles = new Map<string, { displayName: string; avatarUrl: string | null }>()
const commands: Array<{ matchId: string; command: Record<string, unknown>; requestId: string }> = []
const closes: Array<{ reason: string; matchId: string }> = []
const requests: string[] = []
let serverNow = Date.now()
let connected = true
// Етап 7В: записи на общуването (чат, емотикони, глас).
const emojis: Array<{ matchId: string; emojiId: string }> = []
const chatCalls: string[] = []
const chatTargets: Array<string | null> = []
const chatSent: Array<{ gameId: string; tableId: string; body: string; requestId: string }> = []
let chatResyncs = 0
let controlsReady = 0
let voiceTable = false

const params = new URLSearchParams(window.location.search)
const localProfileId = params.get('me') ?? 'ann'

const chatPanel = createTableChatPanel({
  subscribe: (gameId, tableId) => { chatCalls.push(`sub:${gameId}:${tableId}`) },
  unsubscribe: (gameId, tableId) => { chatCalls.push(`unsub:${gameId}:${tableId}`) },
  send: (gameId, tableId, body, requestId) => { chatSent.push({ gameId, tableId, body, requestId }) },
  getSelfProfileId: () => localProfileId,
  onIncomingMessage: () => screen.noteIncomingChat(),
})

const screen = createDominoMatchScreen({
  localProfileId,
  getServerNow: () => serverNow,
  loadProfile: async (id) => profiles.get(id) ?? null,
  knownProfiles: () => profiles,
  sendCommand: (matchId, command, requestId) => { if (!connected) return false; commands.push({ matchId, command: command as unknown as Record<string, unknown>, requestId }); return true },
  requestState: (matchId) => { requests.push(matchId) },
  acknowledgeResult: (matchId) => { requests.push(`ack:${matchId}`) },
  onClose: (reason, matchId) => { closes.push({ reason, matchId }) },
  chat: {
    setTarget: (matchId) => { chatTargets.push(matchId); chatPanel.setTarget(matchId === null ? null : { gameId: 'domino', tableId: matchId }) },
    mount: (host) => chatPanel.mountInline(host, 'dark'),
    resync: () => { chatResyncs += 1; chatPanel.resync() },
  },
  sendEmojiReaction: (matchId, emojiId) => { emojis.push({ matchId, emojiId }) },
  isVoiceTable: () => voiceTable,
  onControlsReady: () => { controlsReady += 1 },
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
  // Етап 7В
  emojis,
  chatCalls,
  chatTargets,
  chatSent,
  chatResyncs: () => chatResyncs,
  controlsReady: () => controlsReady,
  setVoiceTable(value: boolean) { voiceTable = value },
  applyEmoji: (message: Parameters<typeof screen.applyEmojiReaction>[0]) => screen.applyEmojiReaction(message),
  chatServer: (message: { type: string }) => chatPanel.handleServerMessage(message),
}

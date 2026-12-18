// Браузърна тестова "сглобка" за checkChatDraftPersistence.ts (S1В-1: чернови на чата).
//
// Реалният createLobbyFlowController + renderLobbyScreen в истински браузър (Vite dev server, без jsdom),
// РЕАЛЕН sessionStorage, но със stub-нати мрежови callback-ове. Профилът/потвърждението на сесията идват
// от URL (?profile=p1|none&confirmed=0|1), за да оцелеят при презареждане; смяната на профил в страницата
// (logout/login както в main.ts: сесията се сменя, после resetToLobby) е през __draftHarness.switchProfile.
import { createLobbyFlowController } from '/src/app/lobby/createLobbyFlowController.ts'
import type { ChatConversationSnapshot, ChatMessageSnapshot } from '/src/app/network/createGameServerClient.ts'

const params = new URLSearchParams(window.location.search)
const initialProfile = params.get('profile') ?? 'p1'
let profileId: string | null = initialProfile === 'none' ? null : initialProfile
let confirmed = params.get('confirmed') !== '0'
// Лоби чатът (живият чат в лобито) пише само екипът: admin / pika_team / marketing (isPikaAnnouncementAuthorAuthSession).
const role = params.get('role') ?? 'pika_team'

const root = document.createElement('div')
document.body.appendChild(root)

const friends: Record<string, any> = {
  'friendship-a': { profileId: 'friend-a', displayName: 'Anna', avatarUrl: null, isOnline: true },
  'friendship-b': { profileId: 'friend-b', displayName: 'Boris', avatarUrl: null, isOnline: true },
}
const messagesByFriendship: Record<string, ChatMessageSnapshot[]> = { 'friendship-a': [], 'friendship-b': [] }

function makeConversation(friendshipId: string): ChatConversationSnapshot {
  const msgs = messagesByFriendship[friendshipId] ?? []
  return {
    friendshipId,
    kind: 'friend',
    friend: friends[friendshipId],
    lastMessage: msgs[msgs.length - 1] ?? null,
    updatedAt: new Date().toISOString(),
    unreadCount: 0,
  } as ChatConversationSnapshot
}
const conversations = (): ChatConversationSnapshot[] => ['friendship-a', 'friendship-b'].map(makeConversation)

const personalSent: Array<{ friendshipId: string; body: string }> = []
const lobbySent: Array<{ body: string; requestId: string }> = []
let holdPersonalSend = false
let heldPersonalSend: { friendshipId: string; resolve: (value: any) => void } | null = null

const controller = createLobbyFlowController({
  root,
  joinMatchmaking: () => {},
  leaveMatchmaking: () => {},
  onMatchFound: () => {},
  onLobbyChatSend: (body: string, requestId: string) => { lobbySent.push({ body, requestId }) },
  getAuthSession: () => (profileId === null ? null : ({ account: { role }, profile: { profileId, displayName: `Me ${profileId}` } as any })),
  isAuthSessionConfirmed: () => confirmed,
  onChatConversationsLoad: async () => ({ ok: true, conversations: profileId === null ? [] : conversations() }),
  onChatMessagesLoad: async (friendshipId: string) => ({ ok: true, messages: messagesByFriendship[friendshipId] ?? [] }),
  onChatSend: async (friendshipId: string, body: string) => {
    if (body.includes('__FAIL_SEND__')) return { ok: false, message: 'Симулирана грешка при изпращане.' }
    personalSent.push({ friendshipId, body })
    const message: ChatMessageSnapshot = {
      messageId: `own-${Date.now()}-${Math.random()}`,
      friendshipId,
      senderProfileId: 'me',
      body,
      createdAt: new Date().toISOString(),
      isOwnMessage: true,
    } as ChatMessageSnapshot
    messagesByFriendship[friendshipId] = [...(messagesByFriendship[friendshipId] ?? []), message]
    const ok = { ok: true, messages: messagesByFriendship[friendshipId], conversation: makeConversation(friendshipId), hasMore: false }
    if (holdPersonalSend) {
      holdPersonalSend = false
      return await new Promise((resolve) => { heldPersonalSend = { friendshipId, resolve: (fail: boolean) => resolve(fail ? { ok: false, message: 'Сървърна грешка (задържано).' } : ok) } })
    }
    return ok
  },
  onChatMarkRead: async () => {},
} as any)

let lobbySeq = 0
;(window as any).__draftHarness = {
  controller,
  openConversation: (friendshipId: string) => { controller.openChatWithFriend(friendshipId) },
  openLobbyChat: () => {
    controller.resetToLobby()
    controller.setConnected(true)
    controller.render()
  },
  /** Като main.ts при logout/login: сесията се сменя, после resetToLobby (+ списъкът с разговори). */
  switchProfile: (next: string | null) => {
    profileId = next
    confirmed = true
    controller.setChatConversations(next === null ? [] : conversations())
    controller.resetToLobby()
  },
  /** Сървърът потвърди сесията (/api/auth/me): по избор с друг профил от кешираната. */
  confirmSession: (next?: string | null) => {
    if (next !== undefined) profileId = next
    confirmed = true
    controller.setChatConversations(profileId === null ? [] : conversations())
    controller.render()
  },
  holdNextPersonalSend: () => { holdPersonalSend = true },
  releasePersonalSend: (fail = false) => {
    if (heldPersonalSend === null) return false
    const held = heldPersonalSend
    heldPersonalSend = null
    held.resolve(fail)
    return true
  },
  personalSent: () => personalSent,
  lobbySent: () => lobbySent,
  /** Успех на последното изпращане в лоби чата (сървърът връща съобщението със същия requestId). */
  deliverLobbyChatSuccess: (requestId?: string) => {
    const last = lobbySent[lobbySent.length - 1]
    if (last === undefined) return false
    lobbySeq++
    controller.handleServerMessage({
      type: 'lobby_chat_message',
      seq: lobbySeq,
      messageId: `lobby-${Date.now()}-${Math.random()}`,
      senderProfileId: profileId ?? 'x',
      senderDisplayName: 'Me',
      senderIsChatAdmin: false,
      senderRole: 'player',
      body: last.body,
      createdAt: new Date().toISOString(),
      requestId: requestId ?? last.requestId,
    } as any)
    return true
  },
  deliverLobbyChatError: (requestId?: string) => {
    const last = lobbySent[lobbySent.length - 1]
    if (last === undefined) return false
    controller.handleServerMessage({ type: 'lobby_chat_error', message: 'Грешка в лоби чата.', requestId: requestId ?? last.requestId } as any)
    return true
  },
  getProfile: () => profileId,
}

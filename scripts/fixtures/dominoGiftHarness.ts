// Fixture за checkDominoGiftsUi.ts — РЕАЛНИЯТ екран на игровото поле на Домино с подаръците между играчите (икони до аватарите, общият прозорец за избор, полет и подарък върху аватара), върху изгледи
// от РЕАЛНИЯ двигател (подадени през window.__dg). Без сървър и без мрежа: всичко, което екранът би изпратил (подарък, блокиране) се записва; каталогът, балансът и блокирането са управляеми от проверката.
// `?mode=spectator` — същото поле в режим „зрител“ („Гледай“): без връзки за подаряване (както в main.ts), но вижда полета и подаръка върху аватара.
import { createDominoMatchScreen } from '/src/app/games/domino/board/createDominoMatchScreen.ts'

const profiles = new Map<string, { displayName: string; avatarUrl: string | null }>()
const commands: Array<{ matchId: string; command: Record<string, unknown>; requestId: string }> = []
const requests: string[] = []
const sent: Array<{ matchId: string; recipientProfileId: string; giftItemId: string; requestId: string }> = []
const blockCalls: string[] = []
const balances: number[] = []
const catalogLoads = { count: 0 }
const blocked = new Map<string, 'profile_blocked_by_viewer' | 'profile_blocked_viewer'>()
const state = { balance: 10_000, connected: true, catalogFails: false }
let clockOffset = 0

const params = new URLSearchParams(window.location.search)
const spectator = params.get('mode') === 'spectator'
const localProfileId = params.get('me') ?? 'ann'

/** Малки кръгли картинки (без мрежа): data-URI, за да се вижда подаръкът върху аватара и в прозореца. */
const art = (fill: string): string => `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${fill}"/><circle cx="32" cy="32" r="18" fill="#fff" opacity=".85"/></svg>`)}`
const CATALOG = [
  { giftItemId: 'g-rose', name: 'Роза', imageUrl: art('#d63a5c'), price: 1000 },
  { giftItemId: 'g-cup', name: 'Купа', imageUrl: art('#d4a520'), price: 3000 },
  { giftItemId: 'g-car', name: 'Кола', imageUrl: art('#2a9d8f'), price: 20_000 },
]

const gifts = spectator
  ? undefined
  : {
      onSend: (matchId: string, recipientProfileId: string, giftItemId: string, requestId: string) => { sent.push({ matchId, recipientProfileId, giftItemId, requestId }) },
      onCatalogLoad: async () => {
        catalogLoads.count += 1
        return state.catalogFails ? { ok: false as const, message: 'Каталогът не е наличен.' } : { ok: true as const, items: CATALOG }
      },
      onRecipientProfileLoad: async (profileId: string) => {
        const code = blocked.get(profileId)
        return code === undefined ? { ok: true as const, profile: { profileId } } : { ok: false as const, message: 'Профилът не е достъпен.', code }
      },
      onBlockProfile: async (profileId: string) => { blockCalls.push(profileId); return { blocked: true } },
      isConnected: () => state.connected,
      getWalletBalance: () => state.balance,
      onBalanceUpdate: (newBalance: number) => { state.balance = newBalance; balances.push(newBalance) },
    }

const screen = createDominoMatchScreen({
  spectator,
  localProfileId: spectator ? 'viewer' : localProfileId,
  getServerNow: () => Date.now() + clockOffset,
  loadProfile: async (id) => profiles.get(id) ?? null,
  knownProfiles: () => profiles,
  sendCommand: (matchId, command, requestId) => { commands.push({ matchId, command: command as unknown as Record<string, unknown>, requestId }); return true },
  requestState: (matchId) => { requests.push(matchId) },
  acknowledgeResult: (matchId) => { requests.push(`ack:${matchId}`) },
  onClose: () => { /* без значение */ },
  gifts,
})

;(window as unknown as Record<string, unknown>).__dg = {
  screen,
  commands,
  requests,
  sent,
  blockCalls,
  balances,
  catalogLoads,
  state,
  setProfiles(entries: Array<[string, { displayName: string; avatarUrl: string | null }]>) { profiles.clear(); for (const [id, info] of entries) profiles.set(id, info) },
  setBlocked(profileId: string, code: 'profile_blocked_by_viewer' | 'profile_blocked_viewer' | null) { if (code === null) blocked.delete(profileId); else blocked.set(profileId, code) },
  alignClock(serverTime: number) { clockOffset = serverTime - Date.now() },
  catalog: CATALOG,
  art,
}

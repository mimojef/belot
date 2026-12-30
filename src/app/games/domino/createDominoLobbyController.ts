// Домино — лоби на масите (Етап 7А): списък на създадените маси, „Нова маса“, чакалня, покани, текстов и гласов чат, баланс.
//
// Само изглед върху сървърния протокол от Етап 5В (`domino_rooms_list`, `domino_room_updated`, `domino_room_left`, `domino_error`): контролерът не пази правила, не избира места и не смята
// награди — рисува каквото е изпратил сървърът и праща команди с `roomId`. Преизползва общите компоненти на „Свара“ и „Не се сърди човече“: формата „Нова маса“
// (app/tables/tableCreateForm.ts + lobby/mobileCreateForm.ts + mobileEntryPicker.ts), чакалнята (app/tables/tableWaitingRoom.ts), поканите (createTableInviteController),
// значката за глас (tableListVoiceBadge) и стиловете на лобито на „Човече“ (светъл мобилен и тъмен десктоп вариант). Без случайни маси: няма подбор и „Играй случайно“.
//
// Игровото поле НЕ е част от този етап: при започнал мач (`domino_room_left` с причина 'started') лобито показва ясно съобщение; екранът на играта е следващ етап.
//
// Разделите „Чакащи“ / „Играещи“ / „Приключили“ са същите като в „Не се сърди човече“ и „Свара“ (раздели с брояч, карти, празни състояния, светъл мобилен и тъмен десктоп вариант):
// чакащите са масите от `domino_rooms_list`, играещите и приключилите (последните 2 часа) — от `domino_games_list`, който сървърът праща при заявка и при всяка промяна на мачовете.
// Само изглед: без „Гледай“ (наблюдението на мачове не е част от тази версия).

import type { DominoCreateRoomInput, DominoGameListView, DominoRoomLeftReason, DominoRoomVoiceSpeakSnapshot, DominoRoomView } from '../../network/createGameServerClient'
import { VIOLET_3D_BUTTON_CLASS } from '../../../ui/layout/violet3dButton'
import { renderTableListVoiceBadge } from '../../tables/tableListVoiceBadge'
import { DESKTOP_CREATE_BACKDROP_STYLE, DESKTOP_CREATE_CARD_STYLE, DESKTOP_CREATE_THEME_ATTRIBUTE, ensureMobileCreateFormStyles, MOBILE_CREATE_BACKDROP_STYLE, MOBILE_CREATE_CARD_STYLE, renderMobileCreateHeader } from '../../lobby/mobileCreateForm'
import { bindMobileEntryPicker, mobileEntryPickerCardAttributes, type MobileEntryPickerState } from '../../lobby/mobileEntryPicker'
import { bindTableWaitingCountdown, ensureTableWaitingRoomStyles, renderTableWaitingRoom, type TableWaitingSeat } from '../../tables/tableWaitingRoom'
import { sharedServerClock } from '../../network/serverClock'
import { createDefaultTableCreateDraft, formatTableWaitUntil, readTableCreateDraft, readTableCreateForm, renderTableCreateForm, type TableCreateDraft, type TableCreateEntry, type TableCreateFormConfig } from '../../tables/tableCreateForm'
import { DOMINO_EMPTY_ICON_SRC, DOMINO_ICON_URL, renderDominoLobbyBanner } from './dominoBanners'
import { computeFinishedDeadlines, filterVisibleFinished, nextFinishedExpiryDelayMs } from './dominoFinishedWindow'
import type { DominoCreationOptions, DominoTurnSecondsOption } from './dominoAccess'

/** Имената на полетата в общата форма (същите като в заявката към сървъра). */
const DOMINO_CREATE_FIELDS = { playerCount: 'capacity', entry: 'entryFee' } as const
const DOMINO_PLAYER_COUNTS = [2, 4] as const
/** Без отговор на заявката — бутонът се отключва (сървърът пак пази от двойна маса и двоен старт). */
const DOMINO_PENDING_TIMEOUT_MS = 15_000

export type DominoLobbyMessageKind = 'info' | 'warning' | 'error'
/** Разделите на лобито (като „Човече“ и „Свара“). */
export type DominoLifecycleTab = 'waiting' | 'playing' | 'finished'
/** Играч без достъпен профил (изтрит/непознат) — същият текст като в „Свара“. */
const UNKNOWN_PLAYER_NAME = 'Профилът не е достъпен'

export type DominoLobbyTableInvites = {
  pendingCount: (tableId: string) => number
  /** Право за сядане в заключената маса (приета покана) — по последните сървърни данни. */
  isAuthorized: (tableId: string) => boolean
  open: (table: { tableId: string; seatedProfileIds: string[]; freeSeats: number }) => void
  sync: (table: { tableId: string; seatedProfileIds: string[]; freeSeats: number; available: boolean } | null) => void
}

/** Авторитетните събития на масата на профила — за гласовия контекст (main.ts) и известията; следват се и извън екрана на лобито. */
export type DominoLobbyEvent =
  | { kind: 'room'; room: DominoRoomView; voiceTableId: string | null; voiceSpeak: DominoRoomVoiceSpeakSnapshot | null }
  | { kind: 'left'; roomId: string; reason: DominoRoomLeftReason; matchId: string | null }
  | { kind: 'list'; rooms: DominoRoomView[] }

export type DominoLobbyCommunicationInput = { root: HTMLElement; room: DominoRoomView | null; voiceTableId: string | null; voiceSpeak: DominoRoomVoiceSpeakSnapshot | null; light: boolean }

type Options = {
  root: HTMLElement
  localProfileId: string
  /** Remount на екрана: собствената чакалня вече е била отворена — не се връща в списъка. */
  initialOwnRoomOpen?: boolean
  /** Remount на екрана (напр. след прозореца „Наблюдението е VIP функция“): разделът „Чакащи“/„Играещи“/„Приключили“ остава същият. */
  initialLifecycleTab?: DominoLifecycleTab
  /** Входовете и наградите от общия каталог (GET /api/games/domino/access) — само сървърните стойности. */
  creationOptions: DominoCreationOptions
  /** Текущият баланс (null — неизвестен). Сървърът решава при сядане и при старта. */
  getBalance: () => number | null
  /** Текущото ниво на профила (null — неизвестно → 1). */
  getLevel: () => number | null
  /** Видимостта и правото за гласов чат в „Нова маса“ (общите правила на Белот); null — скрит. */
  loadVoiceCreateOption?: () => Promise<{ visible: boolean; canCreate?: boolean } | null>
  /** „Гласов чат“ без VIP → VIP прозорецът (магазинът). */
  onGetVip?: () => void
  /** След всяко рендериране: текстовият чат и гласовата лента (общите услуги) се закачат към мястото си в чакалнята. Възлите им са постоянни. */
  onCommunicationRendered?: (input: DominoLobbyCommunicationInput) => void
  onBack: () => void
  /** Поиска се списък (при отваряне/свързване); отговорът е domino_rooms_list. */
  onRefresh: () => void
  /** Поискват се „Играещи“ и „Приключили“ (при отваряне); отговорът е domino_games_list, после при всяка промяна на мачовете. */
  onRefreshGames: () => void
  /** „Гледай“ в секция „Играещи“: само заявка към сървъра (watch_domino_match); достъпът и откази се решават там. Липсва → без бутон. */
  onWatch?: (matchId: string) => void
  onCreate: (input: DominoCreateRoomInput) => void
  onJoin: (roomId: string) => void
  onLeave: (roomId: string) => void
  onKick: (roomId: string, targetProfileId: string) => void
  onStart: (roomId: string) => void
  /** Балансът се обновява от сървъра (удръжка при старт, освобождаване, край): външен опреснител на сесията. */
  onWalletRefresh?: () => void
  /** Общите покани от чакалнята — само за заключена маса; сървърът проверява всичко. Липсва → без бутон. */
  tableInvites?: DominoLobbyTableInvites
}

const esc = (value: unknown) => String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]!)
const amountFormatter = new Intl.NumberFormat('bg-BG', { useGrouping: 'always' })
const formatAmount = (value: number): string => amountFormatter.format(value)

/** Текстът за затваряне на масата/освобождаване — само по причината от сървъра; 'left' и 'started' нямат текст за грешка. */
export function describeDominoRoomLeft(reason: DominoRoomLeftReason): { text: string; kind: DominoLobbyMessageKind } | null {
  switch (reason) {
    case 'removed': return { text: 'Бяхте премахнат от масата от създателя.', kind: 'warning' }
    case 'closed': return { text: 'Създателят закри масата.', kind: 'warning' }
    case 'expired': return { text: 'Времето за изчакване изтече — масата беше закрита. Входът не е удържан.', kind: 'warning' }
    case 'released': return { text: 'Бяхте освободен от масата — вече не отговаряте на условията (баланс, ниво или участие в друга игра). Входът не е удържан.', kind: 'warning' }
    case 'started': return { text: 'Мачът започна. Входът е удържан.', kind: 'info' }
    case 'disabled': return { text: 'Новите мачове на Домино са временно спрени — масата беше закрита. Входът не е удържан.', kind: 'warning' }
    default: return null
  }
}

// Същият avatar-slot UX модел като „Човече“ (2×2/1×2 мрежа от места), със собствени класове (без зависимост от стиловете на другата игра).
const SLOT_CSS = `
  .dom-slots { display:grid; grid-template-columns:1fr 1fr; gap:clamp(6px, 2vw, 12px); }
  .dom-slot-occupant { display:flex; align-items:center; gap:6px; min-width:0; width:100%; box-sizing:border-box; border:1px solid rgba(255,255,255,0.12); border-radius:9px; padding:7px 8px; }
  .dom-slot-avatar-wrap { position:relative; box-sizing:border-box; width:clamp(28px, 9vw, 40px); height:clamp(28px, 9vw, 40px); flex-shrink:0; border-radius:9px; overflow:hidden; background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.15); }
  .dom-slot-name-wrap { min-width:0; display:flex; flex-direction:column; gap:2px; }
  .dom-slot-name { font-size:11px; font-weight:700; color:rgba(255,255,255,0.88); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; min-width:0; }
  .dom-slot-creator { font-size:9px; font-weight:800; color:#f4c95b; }
  .dom-slot-empty { box-sizing:border-box; width:100%; min-height:50px; border-radius:9px; border:1px dashed rgba(255,255,255,0.14); background:rgba(255,255,255,0.03); color:rgba(255,255,255,0.35); font-size:11px; display:flex; align-items:center; justify-content:center; text-align:center; padding:6px; }
  @media (min-width: 421px) { .dom-slot-name { font-size:12px; } .dom-slot-creator { font-size:10px; } .dom-slot-empty { font-size:12px; min-height:56px; padding:8px; } }
`
const LIGHT_CSS = `
  [data-domino-light="1"].dom-lobby-page { padding:4px 0 20px; }
  [data-domino-light="1"] .dom-tabs-row { display:flex; gap:6px; }
  [data-domino-light="1"] .dom-slots { grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:8px; }
  [data-domino-light="1"] .dom-slot-occupant { border-color:#E4E7EC; background:#F9FAFB; }
  [data-domino-light="1"] .dom-slot-avatar-wrap { background:#F4F0FF; border-color:#D9CCFF; }
  [data-domino-light="1"] .dom-slot-name { color:#111827; }
  [data-domino-light="1"] .dom-slot-creator { color:#6941C6; }
  [data-domino-light="1"] .dom-slot-empty { border-color:#D0D5DD; background:#FFFFFF; color:#667085; }
`
const LIGHT_PANEL_STYLE = 'box-sizing:border-box;min-width:0;background:#FFFFFF;border:1px solid #E4E7EC;border-radius:12px;padding:12px;box-shadow:0 1px 2px rgba(16,24,40,0.05);'
const LIGHT_PRIMARY_BUTTON_STYLE = 'border:0;border-radius:10px;color:#FFFFFF;font-family:inherit;font-weight:800;cursor:pointer;white-space:nowrap;'
const LIGHT_SECONDARY_BUTTON_STYLE = 'box-sizing:border-box;border:1px solid #D0D5DD;border-radius:10px;background:#FFFFFF;color:#6941C6;font-family:inherit;font-weight:800;cursor:pointer;white-space:nowrap;'
const LIGHT_META_STYLE = 'font-size:12.5px;line-height:1.4;font-weight:600;color:#667085;'
const LIGHT_MESSAGE_STYLE: Record<DominoLobbyMessageKind, string> = {
  info: 'background:#EFF8FF;border:1px solid #B2DDFF;color:#175CD3;',
  warning: 'background:#FFFAEB;border:1px solid #FEDF89;color:#B54708;',
  error: 'background:#FEF3F2;border:1px solid #FECDCA;color:#B42318;',
}
const DARK_BUTTON = 'border:1px solid rgba(212,165,32,.55);border-radius:7px;background:#0b0b0b;color:#f4c95b;min-height:42px;padding:0 16px;font-weight:800;cursor:pointer;'
const DARK_PANEL = 'background:#090909;border:1px solid rgba(212,165,32,.35);border-radius:8px;padding:16px;'
const DARK_BACK_BUTTON = 'box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:38px;padding:0 16px 0 12px;border:1px solid rgba(255,255,255,.16);border-radius:999px;background:rgba(255,255,255,.03);color:rgba(255,255,255,.82);font-size:14px;line-height:normal;font-weight:700;cursor:pointer;'
const DARK_CREATE_BUTTON = 'box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:8px;height:42px;padding:0 20px;flex:1 1 auto;min-width:0;max-width:220px;border:1px solid rgba(244,201,91,.5);border-radius:10px;background:linear-gradient(135deg,#f6d27a 0%,#d4a520 55%,#c98f13 100%);color:#1a1200;font-size:14px;line-height:normal;font-weight:800;cursor:pointer;white-space:nowrap;'
const BACK_CHEVRON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M15 18l-6-6 6-6"/></svg>'
const CREATE_PLUS = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"/></svg>'

export function createDominoLobbyController(options: Options) {
  let rooms: DominoRoomView[] = []
  // „Играещи“ / „Приключили“ — само каквото е изпратил сървърът (domino_games_list); приключилите са за последните 2 часа (прозорецът е на сървъра).
  let playingGames: DominoGameListView[] = []
  let finishedGames: DominoGameListView[] = []
  // Срок (местен час) на всеки приключил мач: отворено лоби го изважда само, щом 2-часовият му прозорец изтече (без нов push и без презареждане).
  let finishedDeadlines = new Map<string, number>()
  let finishedExpiryTimer: ReturnType<typeof setTimeout> | null = null
  let lifecycleTab: DominoLifecycleTab = options.initialLifecycleTab ?? 'waiting'
  let myRoom: DominoRoomView | null = null
  let myVoiceTableId: string | null = null
  let myVoiceSpeak: DominoRoomVoiceSpeakSnapshot | null = null
  // Седя на маса: или съм в нейната чакалня, или разглеждам списъка (където масата е най-отгоре с „ТВОЯТА МАСА“ и „ВЛЕЗ“). Само изглед — участието на сървъра не се променя.
  let ownRoomOpen = false
  let restoreOwnRoomOpen = options.initialOwnRoomOpen === true
  let joinPendingRoomId: string | null = null
  let createOpen = false
  let createModalKey: string | null = null
  let createDraft: TableCreateDraft<DominoTurnSecondsOption> = { ...createDefaultTableCreateDraft(2), turnSeconds: options.creationOptions.turnSeconds.default }
  let createPending = false
  let createError: string | null = null
  let createPendingTimer: ReturnType<typeof setTimeout> | null = null
  let voiceVisible = false
  let voiceCanCreate = false
  let entryPicker: MobileEntryPickerState = { open: false, pending: null }
  let message = ''
  let messageKind: DominoLobbyMessageKind = 'error'
  let leavePending = false
  let startPending = false
  let startPendingTimer: ReturnType<typeof setTimeout> | null = null
  let invitedRoomId: string | null = null
  let disposeWaitingCountdown: () => void = () => {}
  let light = false
  let destroyed = false
  let lastRenderedBalance: number | null = null
  let lastRenderedLevel: number | null = null

  function shouldOpenOwnRoom(room: DominoRoomView): boolean {
    if (restoreOwnRoomOpen) { restoreOwnRoomOpen = false; return true }
    return createPending || joinPendingRoomId === room.id
  }
  function setCreatePending(pending: boolean, errorText: string | null = null): void {
    createPending = pending
    createError = errorText
    if (createPendingTimer !== null) { clearTimeout(createPendingTimer); createPendingTimer = null }
    if (pending) createPendingTimer = setTimeout(() => { createPendingTimer = null; if (createPending && !destroyed) { setCreatePending(false, 'Няма отговор от сървъра. Опитай отново.'); render() } }, DOMINO_PENDING_TIMEOUT_MS)
  }
  function setStartPending(pending: boolean): void {
    startPending = pending
    if (startPendingTimer !== null) { clearTimeout(startPendingTimer); startPendingTimer = null }
    if (pending) startPendingTimer = setTimeout(() => { startPendingTimer = null; if (startPending && !destroyed) { startPending = false; render() } }, DOMINO_PENDING_TIMEOUT_MS)
  }
  function closeCreate(): void {
    createOpen = false
    entryPicker = { open: false, pending: null }
    setCreatePending(false)
  }
  async function loadVoiceVisibility(): Promise<void> {
    if (!options.loadVoiceCreateOption) return
    let visible = false
    let canCreate = false
    try {
      const option = await options.loadVoiceCreateOption()
      visible = option?.visible === true
      canCreate = visible && option?.canCreate === true
    } catch { visible = false; canCreate = false }
    if (destroyed) return
    const changed = visible !== voiceVisible || canCreate !== voiceCanCreate
    voiceVisible = visible
    voiceCanCreate = canCreate
    // Без право — изборът не се изпраща (сървърът пак би отказал).
    if (!canCreate && createDraft.voiceEnabled) createDraft = { ...createDraft, voiceEnabled: false }
    if (changed && createOpen) render()
  }

  function hasRoomInvite(room: DominoRoomView): boolean {
    return invitedRoomId === room.id || room.viewer.authorized || options.tableInvites?.isAuthorized(room.id) === true
  }

  // ─── Рисуване ───────────────────────────────────────────────────────────

  /** Играч на място: в чакащата маса (с „Създател“) и в картите на играещите/приключилите мачове (име/снимка `null` → „Профилът не е достъпен“). */
  function occupantSlotHtml(player: { profileId: string; displayName: string | null; avatarUrl: string | null; isCreator?: boolean }): string {
    const avatarInner = player.avatarUrl
      ? `<img src="${esc(player.avatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;" />`
      : '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:16px;color:rgba(128,128,128,0.7);">👤</div>'
    const name = player.displayName !== null && player.displayName.trim() !== '' ? player.displayName : UNKNOWN_PLAYER_NAME
    return `<div class="dom-slot-occupant" data-domino-slot-player="${esc(player.profileId)}">
      <div class="dom-slot-avatar-wrap">${avatarInner}</div>
      <div class="dom-slot-name-wrap"><div class="dom-slot-name">${esc(name)}</div>${player.isCreator === true ? '<div class="dom-slot-creator">Създател</div>' : ''}</div>
    </div>`
  }

  function renderEmptyState(text: string): string {
    const containerStyle = light
      ? `${LIGHT_PANEL_STYLE}padding:28px 16px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:12px;`
      : 'background:linear-gradient(180deg,#0d0d0d 0%,#080808 100%);border:1px solid rgba(212,165,32,.4);border-radius:16px;padding:clamp(28px,5vw,44px) 20px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:14px;'
    // Размер и място — както при „Свара“: 64×64 в светлия мобилен изглед, 80×80 в тъмния/десктоп изглед.
    const iconHtml = light
      ? `<img src="${DOMINO_EMPTY_ICON_SRC}" alt="" width="64" height="64" decoding="async" style="width:64px;height:64px;display:block;object-fit:contain;opacity:.9;">`
      : `<img src="${DOMINO_EMPTY_ICON_SRC}" alt="" width="80" height="80" decoding="async" style="width:80px;height:80px;display:block;object-fit:contain;">`
    return `<div data-domino-empty="1" style="${containerStyle}">
      ${iconHtml}
      <div style="${light ? 'font-size:15px;font-weight:700;color:#667085;line-height:1.45;' : 'font-size:17px;font-weight:800;color:#fff;'}">${esc(text)}</div>
    </div>`
  }

  function voiceBadgeHtml(on: boolean): string {
    return on ? renderTableListVoiceBadge(light, 'data-domino-voice-badge') : ''
  }

  function waitingMetaSuffix(room: DominoRoomView): string {
    const parts: string[] = []
    if (room.locked) parts.push(hasRoomInvite(room) || myRoom?.id === room.id ? 'Заключена' : '<span data-domino-room-invite-required="1">Заключена · Необходима е покана</span>')
    if (room.turnSeconds !== 15) parts.push(`Ход ${room.turnSeconds} s`)
    parts.push(`<span data-domino-room-wait-until="1">${formatTableWaitUntil(room.expiresAt)}</span>`)
    return ` · ${parts.join(' · ')}`
  }

  function roomJoinButtonHtml(room: DominoRoomView, lightStyle: string, darkStyle: string): string {
    const style = light ? lightStyle : darkStyle
    if (myRoom !== null && myRoom.id !== room.id) {
      return `<button type="button" data-domino-room-busy="${esc(room.id)}" disabled aria-disabled="true" aria-label="Вече участваш в друга маса" title="Вече участваш в друга маса" style="${style}cursor:not-allowed;opacity:.55;">+</button>`
    }
    if (room.viewer.removed) {
      return `<button type="button" data-domino-room-removed="${esc(room.id)}" disabled aria-disabled="true" aria-label="Премахнат си от тази маса" title="Премахнат си от тази маса" style="${style}cursor:not-allowed;opacity:.55;">⛔</button>`
    }
    if (room.state === 'starting' || room.freeSeats === 0) {
      return `<button type="button" data-domino-room-full="${esc(room.id)}" disabled aria-disabled="true" aria-label="Масата е пълна" title="Масата е пълна" style="${style}cursor:not-allowed;opacity:.55;">…</button>`
    }
    if (room.locked && !hasRoomInvite(room)) {
      return `<button type="button" data-domino-room-locked="${esc(room.id)}" disabled aria-disabled="true" aria-label="Необходима е покана" title="Необходима е покана" style="${style}cursor:not-allowed;opacity:.55;">🔒</button>`
    }
    return `<button data-domino-room-join="${esc(room.id)}" aria-label="Влез в играта" ${light ? `class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" ` : ''}style="${style}">+</button>`
  }

  function roomCardHtml(room: DominoRoomView): string {
    const own = myRoom?.id === room.id
    const invited = !own && myRoom === null && (invitedRoomId === room.id || (room.locked && hasRoomInvite(room)))
    const card = roomCardInnerHtml(room, own)
    if (!invited) return card
    const note = `<div data-domino-invited-note="1" style="margin-bottom:8px;font-size:13px;font-weight:800;color:${light ? '#6941C6' : '#f4c95b'};">Поканен си — натисни „+“, за да заемеш свободно място</div>`
    return `<div data-domino-invited-room="${esc(room.id)}" style="border-radius:14px;padding:3px;${light ? 'background:#D9CCFF;' : 'background:linear-gradient(135deg,#f6d27a,#8b5cf6);'}"><div style="border-radius:12px;${light ? 'background:#FFFFFF;' : 'background:#090909;'}padding:10px 10px 0;">${note}</div>${card}</div>`
  }

  function roomCardInnerHtml(room: DominoRoomView, own: boolean): string {
    const host = room.players.find((player) => player.isCreator)
    const ownLabel = own ? `<div data-domino-own-label="1" style="${light ? 'font-size:10.5px;font-weight:800;letter-spacing:0.04em;color:#6941C6;margin-bottom:3px;' : 'font-size:10px;font-weight:800;letter-spacing:0.04em;color:#f4c95b;margin-bottom:2px;'}">ТВОЯТА МАСА</div>` : ''
    const action = own
      ? (light
        ? `<button type="button" data-domino-own-room-enter="${esc(room.id)}" class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_BUTTON_STYLE}flex:0 0 auto;height:36px;padding:0 18px;font-size:13px;">ВЛЕЗ</button>`
        : `<button type="button" data-domino-own-room-enter="${esc(room.id)}" style="flex:0 0 auto;padding:7px 20px;border:0;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);border-radius:9px;color:#101010;font-size:13px;font-weight:900;cursor:pointer;white-space:nowrap;font-family:inherit;">ВЛЕЗ</button>`)
      : roomJoinButtonHtml(room, `${LIGHT_PRIMARY_BUTTON_STYLE}flex:0 0 auto;width:44px;height:44px;padding:0;font-size:24px;line-height:1;`, `${DARK_BUTTON}width:46px;padding:0;font-size:25px;`)
    const slotsHtml = Array.from({ length: room.capacity }, (_, index) => {
      const player = room.players[index]
      return player ? occupantSlotHtml(player) : '<div class="dom-slot-empty">Свободно място</div>'
    }).join('')
    const meta = `${room.players.length}/${room.capacity} · Вход ${formatAmount(room.entryFee)} · ${room.startMode === 'manual' ? 'Ръчен старт' : 'При запълване'}${waitingMetaSuffix(room)}`
    const prize = options.creationOptions.entries.find((entry) => entry.entryFee === room.entryFee)?.prizeByCapacity[room.capacity] ?? null
    const prizeLine = prize === null ? '' : ` · Награда ${formatAmount(prize)}`
    if (light) {
      return `<article data-domino-room="${esc(room.id)}" ${own ? 'data-domino-own-room="1" ' : ''}style="${LIGHT_PANEL_STYLE}${own ? 'border:1px solid #B9A6F3;background:#FCFBFF;' : ''}">
      <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;margin-bottom:12px;">
        <div style="flex:1;min-width:0;">${ownLabel}
          <div style="display:flex;align-items:center;gap:6px;min-width:0;"><strong style="display:block;min-width:0;font-size:15px;font-weight:800;line-height:1.3;color:#111827;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(host?.displayName ?? 'Играч')}</strong>${voiceBadgeHtml(room.voice)}</div>
          <div style="${LIGHT_META_STYLE}margin-top:3px;">${meta}${prizeLine}</div>
        </div>${action}
      </div>
      <div class="dom-slots">${slotsHtml}</div>
    </article>`
    }
    return `<article data-domino-room="${esc(room.id)}" ${own ? 'data-domino-own-room="1" ' : ''}style="${DARK_PANEL}${own ? 'border:1px solid rgba(244,201,91,0.35);' : ''}">
      <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:flex-start;margin-bottom:12px;">
        <div>${ownLabel}
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><strong>${esc(host?.displayName ?? 'Играч')}</strong>${voiceBadgeHtml(room.voice)}</div>
          <div style="margin-top:6px;color:rgba(255,255,255,.62);font-size:13px;">${meta}${prizeLine}</div>
        </div>${action}
      </div>
      <div class="dom-slots">${slotsHtml}</div>
    </article>`
  }

  function renderActionRow(rightContent: string): string {
    const backStyle = light
      ? `${LIGHT_SECONDARY_BUTTON_STYLE}display:inline-flex;align-items:center;gap:6px;height:42px;padding:0 14px 0 10px;color:#344054;font-size:14px;line-height:normal;`
      : DARK_BACK_BUTTON
    return `<div style="display:flex;align-items:center;justify-content:space-between;gap:${light ? '8px' : '10px'};margin-bottom:${light ? '12px' : '20px'};">
      <button data-domino-lobby-back="1" aria-label="Назад" style="${backStyle}flex-shrink:0;">${BACK_CHEVRON}<span>Назад</span></button>
      ${rightContent}
    </div>`
  }

  /** Насрочва прерисуване в момента, в който най-близкият приключил мач излезе от прозореца; после насрочва следващия. Нищо не прави при унищожен контролер. */
  function scheduleFinishedExpiry(): void {
    if (finishedExpiryTimer !== null) { clearTimeout(finishedExpiryTimer); finishedExpiryTimer = null }
    if (destroyed) return
    const delay = nextFinishedExpiryDelayMs(finishedDeadlines, Date.now())
    if (delay === null) return
    finishedExpiryTimer = setTimeout(() => {
      finishedExpiryTimer = null
      if (destroyed) return
      finishedGames = filterVisibleFinished(finishedGames, finishedDeadlines, Date.now())
      scheduleFinishedExpiry()
      // Собствената чакалня не се прекъсва (списъкът се показва при връщане в него — render() го филтрира).
      if (myRoom === null || !ownRoomOpen) render()
    }, delay)
  }

  function renderList(): string {
    // Собствената маса е най-отгоре („ТВОЯТА МАСА“ + „ВЛЕЗ“) и се брои веднъж — по най-пресните данни.
    const waiting = myRoom === null ? rooms : [myRoom, ...rooms.filter((room) => room.id !== myRoom!.id)]
    // „Приключили“: само мачовете още в 2-часовия прозорец (и в брояча, и в списъка).
    const finished = filterVisibleFinished(finishedGames, finishedDeadlines, Date.now())
    const createButton = light
      ? `<button data-domino-create-open="1" class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_BUTTON_STYLE}display:inline-flex;align-items:center;justify-content:center;gap:8px;height:42px;padding:0 14px;flex:1 1 auto;min-width:0;font-size:14px;line-height:normal;">${CREATE_PLUS}<span>Създай игра</span></button>`
      : `<button data-domino-create-open="1" style="${DARK_CREATE_BUTTON}">${CREATE_PLUS}<span>Създай игра</span></button>`
    const tabsHtml = `<div class="dom-tabs-row" data-domino-lifecycle-tabs="1" style="margin-bottom:${light ? '12px' : '16px'};" role="tablist">
      ${lifecycleTabButtonHtml('waiting', 'Чакащи', waiting.length)}
      ${lifecycleTabButtonHtml('playing', 'Играещи', playingGames.length)}
      ${lifecycleTabButtonHtml('finished', 'Приключили', finished.length)}
    </div>`
    const grid = (cards: string[]): string => `<div style="display:grid;gap:10px;">${cards.join('')}</div>`
    const content = lifecycleTab === 'waiting'
      ? (waiting.length === 0 ? renderEmptyState('В момента няма чакащи маси. Създай нова.') : grid(waiting.map(roomCardHtml)))
      : lifecycleTab === 'playing'
        ? (playingGames.length === 0 ? renderEmptyState('В момента няма играещи игри.') : grid(playingGames.map((game) => gameCardHtml(game, 'playing'))))
        : (finished.length === 0 ? renderEmptyState('В момента няма приключили игри.') : grid(finished.map((game) => gameCardHtml(game, 'finished'))))
    // „Създай игра“ е само в „Чакащи“ (като при „Човече“); в другите раздели редът има само „Назад“.
    return `${renderActionRow(lifecycleTab === 'waiting' ? createButton : '')}${tabsHtml}${content}`
  }

  /** Раздел с брояч — същите стилове като `lifecycleTabButtonHtml` на „Човече“ и „Свара“ (светъл мобилен и тъмен десктоп вариант). */
  function lifecycleTabButtonHtml(tab: DominoLifecycleTab, label: string, count: number): string {
    const isActive = lifecycleTab === tab
    const common = `type="button" role="tab" data-domino-lifecycle-tab="${tab}" data-domino-tab-count="${count}" data-active="${isActive ? 'true' : 'false'}" aria-selected="${isActive ? 'true' : 'false'}"`
    if (light) {
      return `<button ${common} style="
      flex:1 1 0;min-width:0;display:flex;align-items:center;justify-content:center;gap:4px;
      height:40px;padding:0 4px;box-sizing:border-box;border-radius:10px;
      border:1px solid ${isActive ? '#D9CCFF' : '#E4E7EC'};background:${isActive ? '#F4F0FF' : '#FFFFFF'};
      color:${isActive ? '#6941C6' : '#475467'};box-shadow:0 1px 2px rgba(16,24,40,0.05);
      font-family:inherit;font-size:12px;font-weight:800;cursor:pointer;white-space:nowrap;
    "><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;">${label}</span>
      <span data-domino-tab-badge="1" style="
        flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;box-sizing:border-box;
        background:${isActive ? '#7950E8' : '#F2F4F7'};color:${isActive ? '#FFFFFF' : '#475467'};
        border-radius:999px;font-size:11px;font-weight:800;
      ">${count}</span>
    </button>`
    }
    // grid-area — за подредбата на телефон (2 реда: „Играещи“ + „Приключили“, под тях „Чакащи“); на десктоп контейнерът е flex и свойството се игнорира.
    return `<button ${common} style="
      display:flex;align-items:center;gap:4px;min-width:0;grid-area:${tab};
      background:${isActive ? 'rgba(212,165,32,0.18)' : 'rgba(255,255,255,0.05)'};
      border:1px solid ${isActive ? 'rgba(212,165,32,0.55)' : 'rgba(255,255,255,0.1)'};
      border-radius:9px;color:${isActive ? '#f4c95b' : 'rgba(255,255,255,0.6)'};
      font-size:13px;font-weight:700;cursor:pointer;flex:1 1 auto;justify-content:center;padding:7px 4px;
    "><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;">${label}</span>
      <span data-domino-tab-badge="1" style="
        display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 4px;flex-shrink:0;
        background:${isActive ? 'rgba(212,165,32,0.35)' : 'rgba(255,255,255,0.1)'};
        border-radius:999px;font-size:11px;font-weight:800;
      ">${count}</span>
    </button>`
  }

  function formatDateTime(timestampMs: number): string {
    const date = new Date(timestampMs)
    return `${date.toLocaleDateString('bg-BG', { day: '2-digit', month: '2-digit' })} ${date.toLocaleTimeString('bg-BG', { hour: '2-digit', minute: '2-digit' })}`
  }

  /** Карта на играещ или приключил мач — като `gameCardHtml` на „Човече“: състояние, вход (+ знак за глас при играещ), играчите по места, победител и край при приключил. Единственото действие е „Гледай“ при играещ мач. */
  function gameCardHtml(game: DominoGameListView, kind: 'playing' | 'finished'): string {
    const slotsHtml = Array.from({ length: game.capacity }, (_, index) => {
      const player = game.players[index]
      return player ? occupantSlotHtml(player) : '<div class="dom-slot-empty">—</div>'
    }).join('')
    const winner = kind === 'finished' && game.winnerProfileId !== null ? game.players.find((player) => player.profileId === game.winnerProfileId) ?? null : null
    const statusLabel = kind === 'playing' ? 'Играе се' : 'Приключила'
    const statusColor = light ? (kind === 'playing' ? '#6941C6' : '#475467') : (kind === 'playing' ? '#f4c95b' : 'rgba(255,255,255,.85)')
    const winnerName = winner === null ? '' : (winner.displayName !== null && winner.displayName.trim() !== '' ? winner.displayName : UNKNOWN_PLAYER_NAME)
    const winnerLine = winner === null
      ? ''
      : `<div data-domino-game-winner="1" style="margin-top:10px;font-size:12px;font-weight:800;color:${light ? '#B54708;overflow-wrap:anywhere' : '#f4c95b'};">🏆 Победител: ${esc(winnerName)}</div>`
    const footerLine = kind === 'finished' && game.finishedAt !== null
      ? `<div data-domino-game-finished-at="1" style="margin-top:10px;${light ? 'font-size:12px;font-weight:600;color:#667085;' : 'font-size:11px;color:rgba(255,255,255,.45);'}">Приключила: ${formatDateTime(game.finishedAt)}</div>`
      : ''
    // „Гледай“ — само за играещ мач (никога за приключил) и само ако профилът не е участник в него; сървърът решава всичко (достъп, VIP, заключена маса).
    const watchButtonHtml = kind === 'playing' && options.onWatch !== undefined && !game.players.some((player) => player.profileId === options.localProfileId)
      ? `<button type="button" data-domino-watch-match="${esc(game.matchId)}" style="${light ? `${LIGHT_SECONDARY_BUTTON_STYLE}height:36px;padding:0 14px;font-size:13px;` : `${DARK_BUTTON}min-height:34px;padding:0 14px;font-size:12px;`}">👁 Гледай</button>`
      : ''
    return `<article data-domino-game="${esc(game.matchId)}" data-domino-game-kind="${kind}" style="${light ? LIGHT_PANEL_STYLE : DARK_PANEL}">
      <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
        <strong style="color:${statusColor};">${statusLabel}</strong>
        <div style="display:flex;align-items:center;gap:10px;">
          <div style="${light ? LIGHT_META_STYLE : 'color:rgba(255,255,255,.62);font-size:13px;'}display:flex;align-items:center;gap:6px;"><span>Вход ${formatAmount(game.entryFee)}</span>${kind === 'playing' ? voiceBadgeHtml(game.voice === true) : ''}</div>
          ${watchButtonHtml}
        </div>
      </div>
      <div class="dom-slots">${slotsHtml}</div>
      ${winnerLine}
      ${footerLine}
    </article>`
  }

  function waitingInviteRoom(room: DominoRoomView) {
    return { tableId: room.id, seatedProfileIds: room.players.map((player) => player.profileId), freeSeats: room.freeSeats, available: room.locked && room.freeSeats > 0 && room.state === 'waiting' }
  }

  function renderBalanceLine(room: DominoRoomView): string {
    const balance = options.getBalance()
    const short = balance !== null && balance < room.entryFee
    const base = light ? 'box-sizing:border-box;margin-bottom:10px;padding:10px 12px;border-radius:10px;font-size:13px;font-weight:700;line-height:1.45;' : 'box-sizing:border-box;margin-bottom:12px;padding:10px 14px;border-radius:10px;font-size:13px;font-weight:700;line-height:1.45;'
    const tone = short
      ? (light ? 'background:#FEF3F2;border:1px solid #FECDCA;color:#B42318;' : 'background:rgba(239,68,68,.12);border:1px solid rgba(248,113,113,.45);color:#fecaca;')
      : (light ? 'background:#F9FAFB;border:1px solid #E4E7EC;color:#344054;' : 'background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.12);color:rgba(255,255,255,.82);')
    const text = `Баланс: <strong data-domino-balance-value="1">${balance === null ? '—' : formatAmount(balance)}</strong> · Входът ${formatAmount(room.entryFee)} се удържа едва при старта на мача.`
    const warning = short ? ' Балансът не стига — при старта ще бъдеш освободен от масата.' : ''
    return `<div data-domino-balance="1"${short ? ' data-domino-balance-short="1"' : ''} role="status" style="${base}${tone}">${text}${warning}</div>`
  }

  function renderWaiting(room: DominoRoomView): string {
    ensureTableWaitingRoomStyles()
    const kickStyle = light
      ? 'align-self:flex-start;height:30px;padding:0 10px;border-radius:9px;border:1px solid #FECDCA;background:#FFFFFF;color:#B42318;font:inherit;font-size:12px;font-weight:800;cursor:pointer;'
      : 'align-self:flex-start;height:30px;padding:0 10px;border-radius:9px;border:1px solid rgba(248,113,113,.45);background:transparent;color:#fecaca;font:inherit;font-size:12px;font-weight:800;cursor:pointer;'
    const seats: TableWaitingSeat[] = Array.from({ length: room.capacity }, (_, index) => {
      const player = room.players[index]
      if (!player) return { index, occupant: null }
      const removable = room.viewer.canRemovePlayers && !player.isCreator
      return {
        index,
        occupant: {
          profileId: player.profileId,
          displayName: player.displayName,
          avatarUrl: player.avatarUrl,
          isCreator: player.isCreator,
          isSelf: player.profileId === options.localProfileId,
          actionHtml: removable ? `<button type="button" data-domino-room-kick="${esc(player.profileId)}" style="${kickStyle}">Премахни</button>` : '',
        },
      }
    })
    const invite = waitingInviteRoom(room)
    const prize = options.creationOptions.entries.find((entry) => entry.entryFee === room.entryFee)?.prizeByCapacity[room.capacity] ?? null
    return `${renderBalanceLine(room)}${renderTableWaitingRoom({
      gameName: 'Домино',
      iconUrl: DOMINO_ICON_URL,
      theme: light ? 'light' : 'dark',
      rootAttributes: 'data-domino-waiting="1"',
      entry: room.entryFee,
      prize,
      capacity: room.capacity,
      seats,
      startMode: room.startMode,
      turnSeconds: room.turnSeconds,
      waitExpiresAt: room.expiresAt,
      locked: room.locked,
      viewerIsCreator: room.viewer.isCreator,
      canStart: room.viewer.canStart && room.state === 'waiting', // сървърното правило (ръчен старт, пълна маса); сървърът проверява отново
      startPending: startPending || room.state === 'starting',
      leavePending,
      leaveAttributes: 'data-domino-room-leave="1"',
      startAttributes: 'data-domino-room-start="1"',
      waitInLobbyAttributes: 'data-domino-wait-in-lobby="1"',
      invite: options.tableInvites ? { available: invite.available, pendingCount: options.tableInvites.pendingCount(room.id) } : null,
      serverNow: sharedServerClock.getServerNow(),
      // Гласът (лентата на общия voiceMobileUi — само при маса с глас и седнал участник) и текстовият чат (общият tableChatService); възлите се закачат след рендерирането.
      communicationHtml: `${myVoiceTableId ? '<div data-voice-waiting-strip="1" style="margin-bottom:10px;"></div>' : ''}<div data-table-chat-host="1"></div>`,
      voiceSpeaking: myVoiceTableId !== null,
    })}`
  }

  function renderCreateModal(): string {
    ensureMobileCreateFormStyles()
    const dark = !light
    const entries: TableCreateEntry[] = options.creationOptions.entries.map((entry) => ({
      value: entry.entryFee,
      prizeByPlayerCount: { 2: entry.prizeByCapacity[2], 4: entry.prizeByCapacity[4] },
      minLevel: entry.minLevel,
    }))
    const backdropStyle = dark ? DESKTOP_CREATE_BACKDROP_STYLE : MOBILE_CREATE_BACKDROP_STYLE
    const cardStyle = dark ? `${DESKTOP_CREATE_CARD_STYLE}min-width:0;` : `${MOBILE_CREATE_CARD_STYLE}width:400px;min-width:0;`
    if (entries.length === 0) {
      return `<div data-domino-create-backdrop="1" style="${backdropStyle}"><div ${dark ? `${DESKTOP_CREATE_THEME_ATTRIBUTE} ` : ''}role="dialog" aria-modal="true" aria-label="Нова маса" style="${cardStyle}">
      <div>${renderMobileCreateHeader('Нова маса', 'data-domino-create-close="1"')}</div>
      <p class="mcf-message" data-domino-no-entries="1">В момента няма налични конфигурирани залози.</p></div></div>`
    }
    const config: TableCreateFormConfig<DominoTurnSecondsOption> = {
      formAttribute: 'data-domino-create-form="1"',
      theme: dark ? 'dark' : 'light',
      fieldNames: DOMINO_CREATE_FIELDS,
      playerCounts: DOMINO_PLAYER_COUNTS,
      iconUrl: DOMINO_ICON_URL,
      draft: createDraft,
      turnSecondsOptions: options.creationOptions.turnSeconds.options,
      entries,
      balance: options.getBalance(),
      level: options.getLevel(),
      entryPicker,
      voice: !voiceVisible ? 'hidden' : voiceCanCreate ? 'available' : 'vip-required',
      pending: createPending,
      errorText: createError,
      submitLabel: 'Създай маса',
      submitClass: dark ? '' : `lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}`,
    }
    const rendered = renderTableCreateForm(config)
    return `<div data-domino-create-backdrop="1" style="${backdropStyle}"><div data-domino-create-card="1" ${dark ? `${DESKTOP_CREATE_THEME_ATTRIBUTE} ` : ''}${mobileEntryPickerCardAttributes(entryPicker.open)} role="dialog" aria-modal="true" aria-label="Нова маса" style="${cardStyle}">
      <div>${renderMobileCreateHeader('Нова маса', 'data-domino-create-close="1"')}</div>
      ${rendered.formHtml}
      ${rendered.pickerScreenHtml}
    </div></div>`
  }

  /** Всичко, от което зависи прозорецът, ОСВЕН черновата и избора на вход (те са в DOM-а на формата). */
  function createModalStateKey(): string {
    return JSON.stringify([light, createPending, createError, voiceVisible, voiceCanCreate, options.getBalance() ?? null, options.getLevel() ?? null, options.creationOptions])
  }

  function render(): void {
    if (destroyed) return
    const chatFocus = captureChatFocus()
    light = options.root.closest('[data-lobby-member-mobile-light="1"]') !== null
    lastRenderedBalance = options.getBalance()
    lastRenderedLevel = options.getLevel()
    const body = myRoom && ownRoomOpen ? renderWaiting(myRoom) : renderList()
    const messageHtml = message
      ? (light
        ? `<div data-domino-lobby-message="${messageKind}" role="${messageKind === 'error' ? 'alert' : 'status'}" style="${LIGHT_MESSAGE_STYLE[messageKind]}margin-bottom:12px;padding:10px 12px;border-radius:10px;font-size:13.5px;font-weight:700;line-height:1.4;overflow-wrap:anywhere;">${esc(message)}</div>`
        : `<div data-domino-lobby-message="${messageKind}" role="${messageKind === 'error' ? 'alert' : 'status'}" style="margin-bottom:14px;color:${messageKind === 'error' ? '#fecaca' : '#f4c95b'};font-weight:700;">${esc(message)}</div>`)
      : ''
    if (light) {
      commitPage(`<section data-domino-lobby="1" data-domino-light="1" class="dom-lobby-page" style="background:transparent;color:#111827;font-family:inherit;box-sizing:border-box;overflow-x:hidden;">
      <style>${SLOT_CSS}${LIGHT_CSS}</style>
      <div style="max-width:920px;margin:0 auto;">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;margin-bottom:12px;">
          <img src="${DOMINO_ICON_URL}" alt="" width="36" height="36" style="width:36px;height:36px;flex:0 0 auto;display:block;object-fit:contain;">
          <h1 style="margin:0;min-width:0;color:#17233C;font-size:20px;font-weight:800;line-height:1.2;overflow-wrap:anywhere;">Частни маси – Домино</h1>
        </div>
        <div style="border:1px solid #E4E7EC;border-radius:12px;overflow:hidden;line-height:0;margin-bottom:12px;background:#FFFFFF;box-shadow:0 1px 2px rgba(16,24,40,0.05);">${renderDominoLobbyBanner('0')}</div>
        ${messageHtml}${body}
      </div>
    </section>`)
    } else {
      commitPage(`<section data-domino-lobby="1" class="dom-lobby-page" style="background:#030303;color:#fff;font-family:Arial,sans-serif;box-sizing:border-box;overflow-x:hidden;">
      <style>
        [data-domino-lobby-back]:hover { border-color:rgba(212,165,32,.55); color:#f4c95b; background:rgba(212,165,32,.08); }
        [data-domino-lifecycle-tab]:hover { filter:brightness(1.1); }
        .dom-lobby-page { padding:clamp(14px,3vw,32px); }
        .dom-tabs-row { display:flex; gap:8px; }
        @media (max-width: 480px) {
          .dom-lobby-page { padding:12px 7px; margin:0 -12px; }
          .dom-tabs-row { display:grid; grid-template-columns:1fr 1fr; grid-template-areas:"playing finished" "waiting waiting"; gap:6px; }
          [data-domino-lifecycle-tab] { font-size:12px; }
        }
        ${SLOT_CSS}
      </style>
      <div style="max-width:920px;margin:0 auto;">
        <div style="border:2px solid rgba(212,165,32,0.78);border-radius:14px;overflow:hidden;line-height:0;margin-bottom:18px;background:#000000;">${renderDominoLobbyBanner('12px')}</div>
        ${messageHtml}${body}
      </div>
    </section>`)
    }
    wire()
    notifyCommunication(chatFocus)
  }

  /**
   * Прозорецът „Нова маса“ живее в отделен възел до страницата (като при „Човече“): честите обновявания на списъка пререндират САМО страницата и не прекъсват скрола/
   * touch жеста; прозорецът се пререндерира само при промяна на собственото му състояние (createModalStateKey) и тогава скролът се запазва.
   */
  function commitPage(pageHtml: string): void {
    const page = options.root.querySelector<HTMLElement>(':scope > [data-domino-lobby]')
    let host = options.root.querySelector<HTMLElement>(':scope > [data-domino-create-host]')
    if (page && host) {
      page.outerHTML = pageHtml
    } else {
      options.root.innerHTML = `${pageHtml}<div data-domino-create-host="1"></div>`
      host = options.root.querySelector<HTMLElement>(':scope > [data-domino-create-host]')!
      createModalKey = null
    }
    if (!createOpen) {
      if (host.childElementCount > 0) host.innerHTML = ''
      createModalKey = null
      return
    }
    const key = createModalStateKey()
    if (key === createModalKey && host.childElementCount > 0) return
    const previousScrollTop = host.querySelector<HTMLElement>('[data-domino-create-card]')?.scrollTop ?? 0
    host.innerHTML = renderCreateModal()
    createModalKey = key
    const card = host.querySelector<HTMLElement>('[data-domino-create-card]')
    if (card && previousScrollTop > 0) card.scrollTop = previousScrollTop
    wireCreateModal(host)
  }

  function wire(): void {
    disposeWaitingCountdown()
    disposeWaitingCountdown = myRoom ? bindTableWaitingCountdown(options.root, () => sharedServerClock.getServerNow()) : () => {}
    options.tableInvites?.sync(myRoom ? waitingInviteRoom(myRoom) : null)
    options.root.querySelector('[data-table-waiting-invite-open]')?.addEventListener('click', () => {
      if (!myRoom || !options.tableInvites) return
      const invite = waitingInviteRoom(myRoom)
      if (invite.available) options.tableInvites.open(invite)
    })
    // „Назад“ е само в списъка: излиза от екрана БЕЗ да напуска масата (тя остава активна и сървърът пази мястото до срока).
    options.root.querySelector('[data-domino-lobby-back]')?.addEventListener('click', () => { options.onBack() })
    // „Изчакай в лоби“ / „ВЛЕЗ“ — чиста клиентска навигация между чакалнята и списъка: нищо не се изпраща.
    options.root.querySelector('[data-domino-wait-in-lobby]')?.addEventListener('click', () => {
      if (!myRoom || !ownRoomOpen) return
      ownRoomOpen = false
      render()
    })
    options.root.querySelectorAll<HTMLElement>('[data-domino-own-room-enter]').forEach((el) => el.addEventListener('click', () => {
      if (!myRoom || el.dataset.dominoOwnRoomEnter !== myRoom.id) return
      ownRoomOpen = true
      render()
      options.onWalletRefresh?.()
    }))
    options.root.querySelectorAll<HTMLElement>('[data-domino-watch-match]').forEach((el) => el.addEventListener('click', () => {
      const matchId = el.dataset.dominoWatchMatch
      if (matchId !== undefined && matchId !== '') options.onWatch?.(matchId)
    }))
    options.root.querySelectorAll<HTMLElement>('[data-domino-lifecycle-tab]').forEach((el) => el.addEventListener('click', () => {
      const tab = el.dataset.dominoLifecycleTab as DominoLifecycleTab
      if (tab === lifecycleTab || (tab !== 'waiting' && tab !== 'playing' && tab !== 'finished')) return
      lifecycleTab = tab
      render()
    }))
    options.root.querySelector('[data-domino-create-open]')?.addEventListener('click', () => {
      createOpen = true
      createDraft = { ...createDefaultTableCreateDraft(2), turnSeconds: options.creationOptions.turnSeconds.default }
      entryPicker = { open: false, pending: null }
      setCreatePending(false)
      render()
      void loadVoiceVisibility()
      options.onWalletRefresh?.()
    })
    options.root.querySelectorAll<HTMLElement>('[data-domino-room-join]').forEach((el) => el.addEventListener('click', () => {
      const roomId = el.dataset.dominoRoomJoin!
      joinPendingRoomId = roomId
      options.onJoin(roomId)
    }))
    options.root.querySelector('[data-domino-room-leave]')?.addEventListener('click', () => { requestExit() })
    options.root.querySelectorAll<HTMLElement>('[data-domino-room-kick]').forEach((el) => el.addEventListener('click', () => {
      if (myRoom) options.onKick(myRoom.id, el.dataset.dominoRoomKick!)
    }))
    options.root.querySelector('[data-domino-room-start]')?.addEventListener('click', () => {
      // Една заявка до отговора на сървъра (сървърът проверява създателя, пълнотата и баланса на всички).
      if (!myRoom || startPending) return
      setStartPending(true)
      render()
      options.onStart(myRoom.id)
    })
  }

  function wireCreateModal(host: HTMLElement): void {
    host.querySelector('[data-domino-create-close]')?.addEventListener('click', () => { closeCreate(); render() })
    const createForm = host.querySelector<HTMLFormElement>('[data-domino-create-form]')
    if (createForm) {
      createForm.addEventListener('change', () => {
        createDraft = readTableCreateDraft(createForm, DOMINO_CREATE_FIELDS, createDraft, options.creationOptions.turnSeconds.options)
      })
      bindMobileEntryPicker(host.querySelector<HTMLElement>('[data-domino-create-card][data-entry-picker-card]'), { onStateChange: (next) => { entryPicker = next } })
    }
    createForm?.addEventListener('submit', (event) => {
      event.preventDefault()
      // Една заявка до отговора на сървъра (бързо двойно натискане не създава втора маса).
      if (createPending) return
      const values = readTableCreateForm(event.currentTarget as HTMLFormElement, {
        fieldNames: DOMINO_CREATE_FIELDS,
        playerCounts: DOMINO_PLAYER_COUNTS,
        entries: options.creationOptions.entries.map((entry) => ({ value: entry.entryFee, prizeByPlayerCount: {} })),
        turnSecondsOptions: options.creationOptions.turnSeconds.options,
      })
      if (!values || (values.playerCount !== 2 && values.playerCount !== 4)) return
      createDraft = values
      setCreatePending(true)
      // Прозорецът остава отворен до отговора: успех → собствената маса (setMyRoom), отказ → съобщение във формата.
      options.onCreate({
        capacity: values.playerCount,
        entryFee: values.entry,
        startMode: values.manualStart ? 'manual' : 'auto',
        waitMinutes: values.waitMinutes,
        turnSeconds: values.turnSeconds,
        locked: values.locked,
        voiceEnabled: voiceVisible && voiceCanCreate && values.voiceEnabled,
      })
      render()
    })
    // „Гласов чат“ без VIP → VIP прозорецът (формата се затваря).
    host.querySelector('[data-domino-create-form] [data-table-create-voice="vip-required"]')?.addEventListener('click', () => {
      closeCreate()
      render()
      options.onGetVip?.()
    })
  }

  function notifyCommunication(focused: { element: HTMLInputElement | HTMLTextAreaElement; start: number | null; end: number | null } | null = null): void {
    try { options.onCommunicationRendered?.({ root: options.root, room: myRoom !== null && ownRoomOpen ? myRoom : null, voiceTableId: myVoiceTableId, voiceSpeak: myVoiceSpeak, light }) } catch { /* чатът/гласът никога не спират лобито */ }
    if (focused !== null && focused.element.isConnected && document.activeElement !== focused.element) {
      try {
        focused.element.focus({ preventScroll: true })
        if (focused.start !== null && focused.end !== null) focused.element.setSelectionRange(focused.start, focused.end)
      } catch { /* без значение */ }
    }
  }
  function captureChatFocus(): { element: HTMLInputElement | HTMLTextAreaElement; start: number | null; end: number | null } | null {
    const active = document.activeElement
    if (!(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) || !options.root.contains(active) || active.closest('[data-table-chat-host="1"]') === null) return null
    return { element: active, start: active.selectionStart, end: active.selectionEnd }
  }

  function requestExit(): void {
    if (leavePending) return
    if (myRoom === null) { options.onBack(); return }
    leavePending = true
    message = ''
    render()
    options.onLeave(myRoom.id)
  }

  function adoptMyRoom(room: DominoRoomView | null): void {
    const previousId = myRoom?.id ?? null
    if (room === null) {
      myRoom = null
      ownRoomOpen = false
      joinPendingRoomId = null
      myVoiceTableId = null
      myVoiceSpeak = null
      setStartPending(false)
      return
    }
    if (room.id !== previousId) {
      message = ''
      ownRoomOpen = shouldOpenOwnRoom(room)
      myVoiceTableId = null
      myVoiceSpeak = null
    }
    myRoom = room
  }

  render()
  options.onRefresh()
  options.onRefreshGames()
  options.onWalletRefresh?.()
  return {
    /** domino_rooms_list: цялото състояние (всички маси + собствената). Гласовата маса не е в списъка — пази се от последния domino_room_updated за същата маса. */
    setRooms(next: DominoRoomView[], ownRoomId: string | null) {
      rooms = next
      const listed = next.find((room) => room.viewer.seated) ?? (ownRoomId === null ? null : next.find((room) => room.id === ownRoomId) ?? null)
      adoptMyRoom(listed)
      if (listed === null) leavePending = false
      render()
    },
    /**
     * domino_games_list: „Играещи“ и „Приключили“ — цялото състояние (заменя предишното). Прерисува се само ако списъкът е на екрана: в чакалнята на собствената маса (чат, глас) нищо не се пипа;
     * при връщане в списъка („Изчакай в лоби“) render() показва вече получените данни.
     */
    setGames(playing: DominoGameListView[], finished: DominoGameListView[], serverNow?: number) {
      playingGames = playing
      finishedGames = finished
      // Сроковете са спрямо сървърното „сега“ от самия списък (резервно — калибрираният сървърен часовник), не спрямо часовника на клиента.
      const basis = typeof serverNow === 'number' && Number.isFinite(serverNow) && serverNow > 0 ? serverNow : sharedServerClock.getServerNow()
      finishedDeadlines = computeFinishedDeadlines(finished, basis, Date.now())
      scheduleFinishedExpiry()
      if (myRoom !== null && ownRoomOpen) return
      render()
    },
    /** domino_room_updated: състоянието на масата на седнал участник (създаване/сядане по моя заявка, всяка промяна). */
    setMyRoom(room: DominoRoomView, voice?: { voiceTableId?: string; voiceSpeak?: DominoRoomVoiceSpeakSnapshot | null }) {
      if (!room.viewer.seated) return
      adoptMyRoom(room)
      if (voice?.voiceTableId !== undefined) { myVoiceTableId = voice.voiceTableId; myVoiceSpeak = voice.voiceSpeak ?? null }
      rooms = rooms.some((entry) => entry.id === room.id) ? rooms.map((entry) => (entry.id === room.id ? room : entry)) : [...rooms, room]
      // Успешно създаване (или сядане) — формата се затваря; чакалнята се отваря (shouldOpenOwnRoom).
      if (createOpen) closeCreate()
      invitedRoomId = null
      leavePending = false
      if (room.state === 'waiting') setStartPending(false)
      render()
    },
    /** domino_room_left: масата вече не е моя (напуснах, премахнат съм, затворена е, изтече, започна мачът). */
    roomLeft(roomId: string, reason: DominoRoomLeftReason, matchId?: string) {
      const wasMine = myRoom?.id === roomId
      if (wasMine) adoptMyRoom(null)
      // Остарелият изглед на масата не остава в списъка до новия отговор на сървъра (поискан по-долу).
      rooms = rooms.filter((entry) => entry.id !== roomId)
      leavePending = false
      if (createOpen && createPending) closeCreate()
      const info = describeDominoRoomLeft(reason)
      message = wasMine || reason === 'started' ? (info?.text ?? '') : ''
      messageKind = info?.kind ?? 'info'
      void matchId
      render()
      // Входът се удържа при старта (и се връща/губи при край): опресняваме баланса от сървъра.
      options.onWalletRefresh?.()
      options.onRefresh()
    },
    /** Сървърен отказ (domino_error) или локално съобщение. */
    showMessage(next: string, kind: DominoLobbyMessageKind = 'error') {
      // Отказ на чакащата заявка за създаване — съобщението е във формата (празен текст затваря формата).
      if (createOpen && createPending) {
        if (next === '') closeCreate()
        else { setCreatePending(false, next); render(); return }
      }
      setStartPending(false)
      leavePending = false
      joinPendingRoomId = null // отказ на присъединяване освобождава намерението за отваряне на чакалнята
      message = next
      messageKind = kind
      render()
    },
    /** Броят висящи покани се е променил — обновява значката в чакалнята. */
    refreshInvites() { render() },
    /** Балансът/нивото са обновени от сървъра (сесията) — прерисува чакалнята и формата, само ако стойностите са се променили. */
    refreshBalance() { if (destroyed) return; if (options.getBalance() !== lastRenderedBalance || options.getLevel() !== lastRenderedLevel) render() },
    /** „VIP ограничения за общуване“ са сменени: опресняване на „Гласов чат“ във „Нова маса“, само при отворен прозорец. */
    refreshVoiceCreateOption() { if (createOpen) void loadVoiceVisibility() },
    /** Приета покана — отбелязва масата в списъка, за да заеме място. */
    focusInvitedRoom(roomId: string) {
      if (myRoom !== null) return
      invitedRoomId = roomId
      lifecycleTab = 'waiting' // поканената маса е в „Чакащи“
      message = 'Поканата е приета. Влез в масата и заеми свободно място.'
      messageKind = 'info'
      render()
      options.root.querySelector(`[data-domino-invited-room="${CSS.escape(roomId)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      options.onRefresh()
    },
    requestExit,
    /** Собствената маса е отворена (чакалнята), не списъкът — за гласа и за пренасянето при remount. */
    isOwnRoomOpen(): boolean { return myRoom !== null && ownRoomOpen },
    getLifecycleTab(): DominoLifecycleTab { return lifecycleTab },
    getMyRoom(): DominoRoomView | null { return myRoom },
    destroy() {
      destroyed = true
      if (createPendingTimer !== null) { clearTimeout(createPendingTimer); createPendingTimer = null }
      if (startPendingTimer !== null) { clearTimeout(startPendingTimer); startPendingTimer = null }
      if (finishedExpiryTimer !== null) { clearTimeout(finishedExpiryTimer); finishedExpiryTimer = null }
      disposeWaitingCountdown()
      options.root.innerHTML = ''
      createModalKey = null
    },
  }
}

export type DominoLobbyController = ReturnType<typeof createDominoLobbyController>

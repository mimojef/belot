import type { LudoRoomMatchSnapshot, LudoRoomSnapshot, MatchStake, TableCreateSettings } from '../../network/createGameServerClient'
import { VIOLET_3D_BUTTON_CLASS } from '../../../ui/layout/violet3dButton'
import { renderTableListVoiceBadge } from '../../tables/tableListVoiceBadge'
import { DESKTOP_CREATE_BACKDROP_STYLE, DESKTOP_CREATE_CARD_STYLE, DESKTOP_CREATE_THEME_ATTRIBUTE, ensureMobileCreateFormStyles, MOBILE_CREATE_BACKDROP_STYLE, MOBILE_CREATE_CARD_STYLE, renderMobileCreateHeader } from '../../lobby/mobileCreateForm'
import { bindMobileEntryPicker, mobileEntryPickerCardAttributes, type MobileEntryPickerState } from '../../lobby/mobileEntryPicker'
import { bindTableWaitingCountdown, ensureTableWaitingRoomStyles, renderTableWaitingRoom, type TableWaitingSeat } from '../../tables/tableWaitingRoom'
import { sharedServerClock } from '../../network/serverClock'
import { createDefaultTableCreateDraft, formatTableWaitUntil, readTableCreateDraft, readTableCreateForm, renderTableCreateForm, type TableCreateDraft, type TableCreateEntry, type TableCreateFormConfig } from '../../tables/tableCreateForm'

/** Етап 4: имената на полетата в общата форма — досегашните (тестовете и обработчиците не се променят). */
const LUDO_CREATE_FIELDS = { playerCount: 'playerCount', entry: 'stake' } as const
const LUDO_PLAYER_COUNTS = [2, 4] as const
/** Без отговор на заявката за създаване — бутонът се отключва (сървърът пак пази от двойна стая). */
const LUDO_CREATE_PENDING_TIMEOUT_MS = 15_000

type Options = {
  /** Remount на екрана: собствената чакаща стая вече е била отворена — не се връща в списъка. */
  initialOwnRoomOpen?: boolean
  root: HTMLElement
  localProfileId: string
  stakes: MatchStake[]
  /**
   * Етап 4: реалната награда за 2/4 играчи по вход — изчислена от СЪРВЪРА
   * (/api/rooms → ludoPrizes); липсва → „—“ (без клиентска формула).
   */
  prizesByStake?: Record<number, Partial<Record<2 | 4, number | null>>>
  /** Етап 4: изискваното ниво по вход (match_rooms) — „Човече“ го прилага при създаване. */
  minLevelByStake?: Record<number, number>
  /** Текущият баланс (null — неизвестен) — недостъпните входове се обозначават. */
  getBalance?: () => number | null
  /** Етап 4: текущото ниво на профила (null — неизвестно → 1). */
  getLevel?: () => number | null
  /** Видимостта и правото за гласов чат в „Нова маса“ (общите правила на Белот); null — скрит. */
  loadVoiceCreateOption?: () => Promise<{ visible: boolean; canCreate?: boolean } | null>
  /** Етап 7: „Гласов чат“ без VIP → VIP прозорецът (магазинът). */
  onGetVip?: () => void
  /**
   * Етап 7: след всяко рендериране — текстовият чат и гласовата лента (общите
   * услуги) се закачат към мястото си в чакалнята. Възлите им са постоянни.
   */
  onCommunicationRendered?: (input: { root: HTMLElement; room: LudoRoomSnapshot | null; light: boolean }) => void
  onBack: () => void
  onRefresh: () => void
  onRefreshGames: () => void
  onCreate: (stake: MatchStake, playerCount: 2 | 4, manualStart: boolean, settings: TableCreateSettings) => void
  onJoin: (roomId: string) => void
  onLeave: () => void
  onKick: (profileId: string) => void
  onStart: () => void
  // "Гледай" (Spectator mode, Phase 2) — само за 'playing' game cards.
  onWatch: (matchId: string) => void
  /**
   * Етап 5: общите покани от чакалнята (Етап 3А) — само за заключена чакаща
   * стая; сървърът проверява всичко. Липсва → без бутон за покани.
   */
  tableInvites?: LudoTableInvites
}

export type LudoTableInvites = {
  pendingCount: (tableId: string) => number
  /** Право за сядане в заключената стая (приета покана) — по последните сървърни данни. */
  isAuthorized: (tableId: string) => boolean
  open: (table: { tableId: string; seatedProfileIds: string[]; freeSeats: number }) => void
  sync: (table: { tableId: string; seatedProfileIds: string[]; freeSeats: number; available: boolean } | null) => void
}

/** Без отговор на „Стартирай“ — бутонът се отключва (сървърът пак пази от двоен старт). */
const LUDO_START_PENDING_TIMEOUT_MS = 15_000

type LifecycleTab = 'waiting' | 'playing' | 'finished'

// Вид на съобщението под банера — само визуален (светлият вариант го
// различава с цвят); тъмният вариант го показва по старому.
export type LudoLobbyMessageKind = 'info' | 'warning' | 'error'

const esc = (value: unknown) => String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]!)

const COLOR_DOT: Record<'red' | 'blue' | 'green' | 'yellow', string> = {
  red: '#e0473e',
  blue: '#3b82f6',
  green: '#22a559',
  yellow: '#f4c95b',
}

// Mirror на TEAM_SLOT_CSS/prl-* класовете в renderPrivateRoomsPage
// (renderLobbyScreen.ts) — същия avatar-slot UX модел, Ludo gold/dark
// цветова схема вместо purple accent, 2x2 N-up grid вместо 2-team grid
// (Ludo е individual game, без отбори).
const SLOT_CSS = `
  .ludo-slots {
    display:grid;
    grid-template-columns:1fr 1fr;
    gap:clamp(6px, 2vw, 12px);
  }
  .ludo-slot-occupant {
    display:flex;
    align-items:center;
    gap:6px;
    min-width:0;
    width:100%;
    box-sizing:border-box;
    border:1px solid rgba(255,255,255,0.12);
    border-radius:9px;
    padding:7px 8px;
  }
  .ludo-slot-avatar-wrap {
    position:relative;
    box-sizing:border-box;
    width:clamp(28px, 9vw, 40px);
    height:clamp(28px, 9vw, 40px);
    flex-shrink:0;
    border-radius:9px;
    overflow:visible;
    background:rgba(255,255,255,0.08);
    border:1px solid rgba(255,255,255,0.15);
  }
  .ludo-slot-name-wrap {
    min-width:0;
    display:flex;
    flex-direction:column;
    gap:2px;
  }
  .ludo-slot-name {
    font-size:11px;
    font-weight:700;
    color:rgba(255,255,255,0.88);
    white-space:nowrap;
    overflow:hidden;
    text-overflow:ellipsis;
    min-width:0;
  }
  .ludo-slot-creator {
    font-size:9px;
    font-weight:800;
    color:#f4c95b;
  }
  .ludo-slot-empty {
    box-sizing:border-box;
    width:100%;
    min-height:50px;
    border-radius:9px;
    border:1px dashed rgba(255,255,255,0.14);
    background:rgba(255,255,255,0.03);
    color:rgba(255,255,255,0.35);
    font-size:11px;
    display:flex;
    align-items:center;
    justify-content:center;
    text-align:center;
    padding:6px;
  }
  @media (min-width: 421px) {
    .ludo-slot-name { font-size:12px; }
    .ludo-slot-creator { font-size:10px; }
    .ludo-slot-empty { font-size:12px; min-height:56px; padding:8px; }
  }
`

// ─── Светъл мобилен вариант (телефон, обща светла рамка на лобито) ──────
// Включва се, когато mount-ът е вътре в data-lobby-member-mobile-light
// (проверява се при всеки render — и след повторно монтиране). Правилата са
// само под data-ludo-light="1"; desktop/таблет получават тъмния вариант.
const LIGHT_TITLE_ICON_URL = '/assets/lobby-mobile/icons/icon-private-tables-ludo.webp'
const LIGHT_PANEL_STYLE = 'box-sizing:border-box;min-width:0;background:#FFFFFF;border:1px solid #E4E7EC;border-radius:12px;padding:12px;box-shadow:0 1px 2px rgba(16,24,40,0.05);'
// Основните бутони са .lobby-violet-btn (фонът идва от класа).
const LIGHT_PRIMARY_BUTTON_STYLE = 'border:0;border-radius:10px;color:#FFFFFF;font-family:inherit;font-weight:800;cursor:pointer;white-space:nowrap;'
const LIGHT_SECONDARY_BUTTON_STYLE = 'box-sizing:border-box;border:1px solid #D0D5DD;border-radius:10px;background:#FFFFFF;color:#6941C6;font-family:inherit;font-weight:800;cursor:pointer;white-space:nowrap;'
const LIGHT_META_STYLE = 'font-size:12.5px;line-height:1.4;font-weight:600;color:#667085;'
const LIGHT_MESSAGE_STYLE: Record<LudoLobbyMessageKind, string> = {
  info: 'background:#EFF8FF;border:1px solid #B2DDFF;color:#175CD3;',
  warning: 'background:#FFFAEB;border:1px solid #FEDF89;color:#B54708;',
  error: 'background:#FEF3F2;border:1px solid #FECDCA;color:#B42318;',
}
const LIGHT_CSS = `
  [data-ludo-light="1"].ludo-lobby-page { padding:4px 0 20px; }
  [data-ludo-light="1"] .ludo-tabs-row { display:flex; gap:6px; }
  [data-ludo-light="1"] .ludo-slots { grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:8px; }
  [data-ludo-light="1"] .ludo-slot-occupant { border-color:#E4E7EC; background:#F9FAFB; }
  [data-ludo-light="1"] .ludo-slot-avatar-wrap { background:#F4F0FF; border-color:#D9CCFF; }
  [data-ludo-light="1"] .ludo-slot-name { color:#111827; }
  [data-ludo-light="1"] .ludo-slot-creator { color:#6941C6; }
  [data-ludo-light="1"] .ludo-slot-empty { border-color:#D0D5DD; background:#FFFFFF; color:#667085; }
`

export function createLudoLobbyController(options: Options) {
  let rooms: LudoRoomSnapshot[] = []
  let myRoom: LudoRoomSnapshot | null = null
  // Седя в чакаща стая: или съм в нейната чакалня, или разглеждам списъка „Чакащи“ (където стаята е най-отгоре с
  // „ТВОЯТА МАСА“ и „ВЛЕЗ“). Само изглед — участието на сървъра не се променя; нова/присъединена стая се отваря,
  // презареждане/повторно отваряне на „Чакащи“ — списъкът.
  let ownRoomOpen = false
  let restoreOwnRoomOpen = options.initialOwnRoomOpen === true
  let joinPendingRoomId: string | null = null
  function shouldOpenOwnRoom(room: LudoRoomSnapshot): boolean {
    if (restoreOwnRoomOpen) { restoreOwnRoomOpen = false; return true }
    return createPending || joinPendingRoomId === room.id
  }
  let playingGames: LudoRoomMatchSnapshot[] = []
  let finishedGames: LudoRoomMatchSnapshot[] = []
  let lifecycleTab: LifecycleTab = 'waiting'
  let createOpen = false
  /** Ключът на последно рендерирания прозорец „Нова маса“ (commitPage); null — няма рендериран. */
  let createModalKey: string | null = null
  // Изборът във формата „Създай игра“ — пази се при прерисуване, докато е отворена.
  let createDraft: TableCreateDraft = createDefaultTableCreateDraft(2)
  // Етап 4: заключване до отговора на сървъра и отказът във формата.
  let createPending = false
  let createError: string | null = null
  let createPendingTimer: ReturnType<typeof setTimeout> | null = null
  // Етап 7: гласовият чат във „Нова маса“ — общите правила (режим, VIP); сървърът проверява отново.
  let voiceVisible = false
  let voiceCanCreate = false
  function setCreatePending(pending: boolean, errorText: string | null = null): void {
    createPending = pending
    createError = errorText
    if (createPendingTimer !== null) { clearTimeout(createPendingTimer); createPendingTimer = null }
    if (pending) createPendingTimer = setTimeout(() => { createPendingTimer = null; if (createPending) { setCreatePending(false, 'Няма отговор от сървъра. Опитай отново.'); render() } }, LUDO_CREATE_PENDING_TIMEOUT_MS)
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
    const changed = visible !== voiceVisible || canCreate !== voiceCanCreate
    voiceVisible = visible
    voiceCanCreate = canCreate
    // Без право — изборът не се изпраща (сървърът пак би отказал).
    if (!canCreate && createDraft.voiceEnabled) createDraft = { ...createDraft, voiceEnabled: false }
    if (changed && createOpen) render()
  }
  let entryPicker: MobileEntryPickerState = { open: false, pending: null }
  let message = ''
  let messageKind: LudoLobbyMessageKind = 'error'
  let leavePending = false
  // Етап 5: „Стартирай“ е изпратено — бутонът е заключен до отговора (без двоен старт).
  let startPending = false
  let startPendingTimer: ReturnType<typeof setTimeout> | null = null
  function setStartPending(pending: boolean): void {
    startPending = pending
    if (startPendingTimer !== null) { clearTimeout(startPendingTimer); startPendingTimer = null }
    if (pending) startPendingTimer = setTimeout(() => { startPendingTimer = null; if (startPending) { startPending = false; render() } }, LUDO_START_PENDING_TIMEOUT_MS)
  }
  // Етап 5: приета покана — стаята се отбелязва в списъка.
  let invitedRoomId: string | null = null
  let disposeWaitingCountdown: () => void = () => {}
  // Светлият вариант — преизчислява се в началото на всеки render().
  let light = false

  const button = 'border:1px solid rgba(212,165,32,.55);border-radius:7px;background:#0b0b0b;color:#f4c95b;min-height:42px;padding:0 16px;font-weight:800;cursor:pointer;'
  const panel = 'background:#090909;border:1px solid rgba(212,165,32,.35);border-radius:8px;padding:16px;'
  const backButtonStyle = 'box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:38px;padding:0 16px 0 12px;border:1px solid rgba(255,255,255,.16);border-radius:999px;background:rgba(255,255,255,.03);color:rgba(255,255,255,.82);font-size:14px;line-height:normal;font-weight:700;cursor:pointer;transition:border-color .15s ease,color .15s ease,background .15s ease;'
  const createButtonStyle = 'box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:8px;height:42px;padding:0 20px;flex:1 1 auto;min-width:0;max-width:220px;border:1px solid rgba(244,201,91,.5);border-radius:10px;background:linear-gradient(135deg,#f6d27a 0%,#d4a520 55%,#c98f13 100%);color:#1a1200;font-size:14px;line-height:normal;font-weight:800;cursor:pointer;box-shadow:0 1px 0 rgba(255,255,255,.25) inset,0 6px 16px rgba(212,165,32,.22);white-space:nowrap;'
  const backChevronSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M15 18l-6-6 6-6"/></svg>'
  const createPlusSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"/></svg>'

  function formatDateTime(timestampMs: number): string {
    const date = new Date(timestampMs)
    const datePart = date.toLocaleDateString('bg-BG', { day: '2-digit', month: '2-digit' })
    const timePart = date.toLocaleTimeString('bg-BG', { hour: '2-digit', minute: '2-digit' })
    return `${datePart} ${timePart}`
  }

  // Заета маса — ако room е дадена, чете hostProfileId от нея (waiting tab);
  // иначе (playing/finished tab, LudoRoomMatchSnapshot occupant) показва
  // цветния dot вместо ★ badge, тъй като match snapshot-ите нямат isHost
  // флаг (само color assignment) — creator marker е специфичен само за
  // чакалнята, mirror на task spec §4.
  function occupantSlotHtml(params: {
    displayName: string
    avatarUrl: string | null
    isCreator: boolean
    color: 'red' | 'blue' | 'green' | 'yellow' | null
    onProfileClickAttr: string
  }): string {
    const { displayName, avatarUrl, isCreator, color, onProfileClickAttr } = params
    const avatarInner = avatarUrl
      ? `<img src="${esc(avatarUrl)}" style="width:100%;height:100%;object-fit:cover;border-radius:9px;" />`
      : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:16px;color:rgba(255,255,255,0.5);">👤</div>`
    const colorDot = color
      ? `<div style="position:absolute;top:-4px;right:-4px;background:${COLOR_DOT[color]};border-radius:50%;width:12px;height:12px;border:1.5px solid ${light ? '#FFFFFF' : '#090909'};"></div>`
      : ''
    const creatorBadge = isCreator ? `<div class="ludo-slot-creator">Създател</div>` : ''
    return `<div class="ludo-slot-occupant"${onProfileClickAttr}>
      <div class="ludo-slot-avatar-wrap">
        <div style="width:100%;height:100%;border-radius:9px;overflow:hidden;">${avatarInner}</div>
        ${colorDot}
      </div>
      <div class="ludo-slot-name-wrap">
        <div class="ludo-slot-name">${esc(displayName)}</div>
        ${creatorBadge}
      </div>
    </div>`
  }

  function render(): void {
    const chatFocus = captureChatFocus()
    light = options.root.closest('[data-lobby-member-mobile-light="1"]') !== null
    const body = myRoom && ownRoomOpen ? renderWaiting(myRoom) : renderTabbedList()
    if (light) {
      commitPage(`<section data-ludo-lobby="1" data-ludo-light="1" class="ludo-lobby-page" style="background:transparent;color:#111827;font-family:inherit;box-sizing:border-box;overflow-x:hidden;">
      <style>
        .ludo-action-row { flex-wrap:nowrap; gap:8px; }
        ${SLOT_CSS}
        ${LIGHT_CSS}
      </style>
      <div style="max-width:920px;margin:0 auto;">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;margin-bottom:12px;">
          <img src="${LIGHT_TITLE_ICON_URL}" alt="" width="36" height="36" decoding="async" style="width:36px;height:36px;flex:0 0 auto;display:block;object-fit:contain;">
          <h1 style="margin:0;min-width:0;color:#17233C;font-size:20px;font-weight:800;line-height:1.2;overflow-wrap:anywhere;">Частни маси – Не се сърди човече</h1>
        </div>
        <div style="border:1px solid #E4E7EC;border-radius:12px;overflow:hidden;line-height:0;margin-bottom:12px;background:#FFFFFF;box-shadow:0 1px 2px rgba(16,24,40,0.05);">
          <img src="/images/games/ludo-lobby-banner.webp" alt="Не се сърди човече" style="display:block;width:100%;height:auto;">
        </div>
        ${message ? `<div data-ludo-lobby-message="${messageKind}" role="${messageKind === 'error' ? 'alert' : 'status'}" style="${LIGHT_MESSAGE_STYLE[messageKind]}margin-bottom:12px;padding:10px 12px;border-radius:10px;font-size:13.5px;font-weight:700;line-height:1.4;overflow-wrap:anywhere;">${esc(message)}</div>` : ''}
        ${body}
      </div>
    </section>`)
      wire()
      notifyCommunication(chatFocus)
      return
    }
    commitPage(`<section data-ludo-lobby="1" class="ludo-lobby-page" style="background:#030303;color:#fff;font-family:Arial,sans-serif;box-sizing:border-box;overflow-x:hidden;">
      <style>
        [data-ludo-lobby-back]:hover { border-color:rgba(212,165,32,.55); color:#f4c95b; background:rgba(212,165,32,.08); }
        [data-ludo-lifecycle-tab]:hover { filter:brightness(1.1); }
        .ludo-lobby-page { padding:clamp(14px,3vw,32px); }
        .ludo-action-row { flex-wrap:nowrap; gap:10px; }
        .ludo-tabs-row { display:flex; gap:8px; }
        @media (max-width: 480px) {
          /* Mobile lobby shell-ът (renderMobileLobbyScreenContent,
             renderLobbyScreen.ts) mount-ва Ludo вътре в <main style="padding:12px">
             — споделен wrapper за всички mobile views (private-rooms/players/shop
             и т.н.), не може да се промени глобално без да засегне тях.
             Компенсираме точно тези 12px чрез negative margin, само в Ludo
             mobile контекста, за да остане ~7px реален safe inset. */
          .ludo-lobby-page { padding:12px 7px; margin:0 -12px; }
          .ludo-action-row { gap:8px; }
          .ludo-tabs-row {
            display:grid;
            grid-template-columns:1fr 1fr;
            grid-template-areas:"playing finished" "waiting waiting";
            gap:6px;
          }
          [data-ludo-lifecycle-tab] { font-size:12px; }
          [data-ludo-create-open] { padding:0 12px; }
        }
        ${SLOT_CSS}
      </style>
      <div style="max-width:920px;margin:0 auto;">
        <div style="border:2px solid rgba(212,165,32,0.78);border-radius:14px;overflow:hidden;line-height:0;margin-bottom:18px;background:#000000;">
          <img src="/images/games/ludo-lobby-banner.webp" alt="Не се сърди човече" style="display:block;width:100%;height:auto;border-radius:12px;">
        </div>
        ${message ? `<div style="margin-bottom:14px;color:#f4c95b;">${esc(message)}</div>` : ''}
        ${body}
      </div>
    </section>`)
    wire()
    notifyCommunication(chatFocus)
  }

  /**
   * Прозорецът „Нова маса“ живее в отделен възел до страницата. Обновяванията на
   * списъците (setRooms/setGames — чести в production) пререндерират САМО страницата:
   * иначе прозорецът се създаваше наново при всяко обновяване — скролът му се
   * връщаше в началото, а touch жестът на телефона прекъсваше (елементът под пръста
   * изчезваше). Прозорецът се пререндерира само при промяна на собственото му
   * състояние (createModalStateKey) и тогава позицията на скрола се запазва.
   * Полетата (черновата, изборът на вход) живеят в самия DOM на формата.
   */
  function commitPage(pageHtml: string): void {
    const page = options.root.querySelector<HTMLElement>(':scope > [data-ludo-lobby]')
    let host = options.root.querySelector<HTMLElement>(':scope > [data-ludo-create-host]')
    if (page && host) {
      page.outerHTML = pageHtml
    } else {
      options.root.innerHTML = `${pageHtml}<div data-ludo-create-host="1"></div>`
      host = options.root.querySelector<HTMLElement>(':scope > [data-ludo-create-host]')!
      createModalKey = null
    }
    if (!createOpen) {
      if (host.childElementCount > 0) host.innerHTML = ''
      createModalKey = null
      return
    }
    const key = createModalStateKey()
    if (key === createModalKey && host.childElementCount > 0) return
    const previousScrollTop = host.querySelector<HTMLElement>('[data-ludo-create-card]')?.scrollTop ?? 0
    host.innerHTML = renderCreateModal()
    createModalKey = key
    const card = host.querySelector<HTMLElement>('[data-ludo-create-card]')
    if (card && previousScrollTop > 0) card.scrollTop = previousScrollTop
    wireCreateModal(host)
  }

  /** Всичко, от което зависи прозорецът, ОСВЕН черновата и избора на вход (те са в DOM-а). */
  function createModalStateKey(): string {
    return JSON.stringify([light, createPending, createError, voiceVisible, voiceCanCreate, options.getBalance?.() ?? null, options.getLevel?.() ?? null,
      options.stakes, options.prizesByStake ?? null, options.minLevelByStake ?? null])
  }

  function renderActionRow(rightContent: string): string {
    const backStyle = light
      ? `${LIGHT_SECONDARY_BUTTON_STYLE}display:inline-flex;align-items:center;gap:6px;height:42px;padding:0 14px 0 10px;color:#344054;font-size:14px;line-height:normal;`
      : backButtonStyle
    return `<div class="ludo-action-row" style="display:flex;align-items:center;justify-content:space-between;margin-bottom:${light ? '12px' : '20px'};">
      <button data-ludo-lobby-back="1" aria-label="Назад" style="${backStyle}flex-shrink:0;">${backChevronSvg}<span>Назад</span></button>
      ${rightContent}
    </div>`
  }

  function renderEmptyState(text: string): string {
    const dieFill = light ? '#F4F0FF' : '#141414'
    const dieStroke = light ? '#7950E8' : '#f4c95b'
    const containerStyle = light
      ? `${LIGHT_PANEL_STYLE}padding:28px 16px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:12px;`
      : 'background:linear-gradient(180deg,#0d0d0d 0%,#080808 100%);border:1px solid rgba(212,165,32,.4);border-radius:16px;padding:clamp(28px,5vw,44px) 20px;box-shadow:0 1px 0 rgba(255,255,255,.03) inset,0 14px 34px rgba(0,0,0,.35);display:flex;flex-direction:column;align-items:center;text-align:center;gap:14px;'
    return `<div style="${containerStyle}">
      <svg width="112" height="80" viewBox="0 0 112 80" fill="none" aria-hidden="true" focusable="false">
        <circle cx="24" cy="52" r="13" fill="none" stroke="#e0473e" stroke-width="2.2" opacity=".85"/>
        <circle cx="52" cy="60" r="13" fill="none" stroke="#3b82f6" stroke-width="2.2" opacity=".85"/>
        <circle cx="80" cy="52" r="13" fill="none" stroke="#22a559" stroke-width="2.2" opacity=".85"/>
        <g transform="translate(40,10)">
          <rect x="0" y="0" width="32" height="32" rx="8" fill="${dieFill}" stroke="${dieStroke}" stroke-width="1.6"/>
          <circle cx="9" cy="9" r="2.4" fill="${dieStroke}"/>
          <circle cx="23" cy="9" r="2.4" fill="${dieStroke}"/>
          <circle cx="9" cy="23" r="2.4" fill="${dieStroke}"/>
          <circle cx="23" cy="23" r="2.4" fill="${dieStroke}"/>
          <circle cx="16" cy="16" r="2.4" fill="${dieStroke}"/>
        </g>
      </svg>
      <div>
        <div style="${light ? 'font-size:15px;font-weight:700;color:#667085;line-height:1.45;' : 'font-size:17px;font-weight:800;color:#fff;'}">${esc(text)}</div>
      </div>
    </div>`
  }

  /** Етап 5: право за влизане в заключена стая — приета покана (сега или по сървърното състояние след refresh). */
  function hasRoomInvite(roomId: string): boolean {
    return invitedRoomId === roomId || options.tableInvites?.isAuthorized(roomId) === true
  }

  /**
   * „+“ на чакащата стая. Заключена стая без право → неактивно „Необходима е
   * покана“ (сървърът също отказва). Мястото и цветът се определят от сървъра.
   */
  function roomJoinButtonHtml(room: LudoRoomSnapshot, style: string): string {
    // Вече участвам в собствена чакаща стая → в другите не се сяда (сървърът също отказва: ludo_room_duplicate_member).
    if (myRoom !== null && myRoom.id !== room.id) {
      return `<button type="button" data-ludo-room-busy="${esc(room.id)}" disabled aria-disabled="true" aria-label="Вече участваш в друга маса" title="Вече участваш в друга маса" style="${style}cursor:not-allowed;opacity:.55;">+</button>`
    }
    if (room.locked === true && !hasRoomInvite(room.id)) {
      return `<button type="button" data-ludo-room-locked="${esc(room.id)}" disabled aria-disabled="true" aria-label="Необходима е покана" title="Необходима е покана" style="${style}cursor:not-allowed;opacity:.55;">🔒</button>`
    }
    return `<button data-ludo-room-join="${esc(room.id)}" aria-label="Влез в играта" ${light ? `class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" ` : ''}style="${style}">+</button>`
  }

  function waitingRoomCardHtml(room: LudoRoomSnapshot): string {
    if (myRoom?.id === room.id) return plainWaitingRoomCardHtml(room, true)
    const invited = myRoom === null && (invitedRoomId === room.id || (room.locked === true && hasRoomInvite(room.id)))
    if (!invited) return plainWaitingRoomCardHtml(room)
    // Етап 5: приета покана — същата карта, отбелязана, с подкана за влизане.
    const note = `<div data-ludo-invited-note="1" style="margin-bottom:8px;font-size:13px;font-weight:800;color:${light ? '#6941C6' : '#f4c95b'};">Поканен си — натисни „+“, за да заемеш свободно място</div>`
    return `<div data-ludo-invited-room="${esc(room.id)}" style="border-radius:14px;padding:3px;${light ? 'background:#D9CCFF;' : 'background:linear-gradient(135deg,#f6d27a,#8b5cf6);'}"><div style="border-radius:12px;${light ? 'background:#FFFFFF;' : 'background:#090909;'}padding:10px 10px 0;">${note}</div>${plainWaitingRoomCardHtml(room)}</div>`
  }

  function plainWaitingRoomCardHtml(room: LudoRoomSnapshot, own = false): string {
    const host = room.players.find((player) => player.isHost)
    // Собствена стая най-отгоре (както в Белот): „ТВОЯТА МАСА“ + „ВЛЕЗ“ вместо „+“ — чиста навигация към същата чакалня.
    const ownLabel = own
      ? `<div data-ludo-own-label="1" style="${light ? 'font-size:10.5px;font-weight:800;letter-spacing:0.04em;color:#6941C6;margin-bottom:3px;' : 'font-size:10px;font-weight:800;letter-spacing:0.04em;color:#f4c95b;margin-bottom:2px;'}">ТВОЯТА МАСА</div>`
      : ''
    const actionHtml = (lightStyle: string, darkStyle: string): string => own
      ? (light
        ? `<button type="button" data-ludo-own-room-enter="${esc(room.id)}" class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_BUTTON_STYLE}flex:0 0 auto;height:36px;padding:0 18px;font-size:13px;">ВЛЕЗ</button>`
        : `<button type="button" data-ludo-own-room-enter="${esc(room.id)}" style="flex:0 0 auto;padding:7px 20px;border:0;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);border-radius:9px;color:#101010;font-size:13px;font-weight:900;cursor:pointer;white-space:nowrap;font-family:inherit;">ВЛЕЗ</button>`)
      : roomJoinButtonHtml(room, light ? lightStyle : darkStyle)
    const slotsHtml = Array.from({ length: room.playerCount }, (_, index) => {
      const player = room.players[index]
      if (!player) return `<div class="ludo-slot-empty">Свободно място</div>`
      return occupantSlotHtml({
        displayName: player.displayName,
        avatarUrl: player.avatarUrl,
        isCreator: player.isHost,
        color: null,
        onProfileClickAttr: '',
      })
    }).join('')
    if (light) {
      return `<article ${own ? 'data-ludo-own-room="1" ' : ''}style="${LIGHT_PANEL_STYLE}${own ? 'border:1px solid #B9A6F3;background:#FCFBFF;' : ''}">
      <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;margin-bottom:12px;">
        <div style="flex:1;min-width:0;">
          ${ownLabel}
          <div style="display:flex;align-items:center;gap:6px;min-width:0;">
            <strong style="display:block;min-width:0;font-size:15px;font-weight:800;line-height:1.3;color:#111827;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(host?.displayName ?? 'Играч')}</strong>
            ${voiceBadgeHtml(room.voiceChat === true)}
          </div>
          <div style="${LIGHT_META_STYLE}margin-top:3px;">${room.players.length}/${room.playerCount} · Вход ${room.stake} · ${room.manualStart ? 'Ръчен старт' : 'При запълване'}${waitingMetaSuffix(room)}</div>
        </div>
        ${actionHtml(`${LIGHT_PRIMARY_BUTTON_STYLE}flex:0 0 auto;width:44px;height:44px;padding:0;font-size:24px;line-height:1;`, '')}
      </div>
      <div class="ludo-slots">${slotsHtml}</div>
    </article>`
    }
    return `<article ${own ? 'data-ludo-own-room="1" ' : ''}style="${panel}${own ? 'border:1px solid rgba(244,201,91,0.35);' : ''}">
      <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:flex-start;margin-bottom:12px;">
        <div>
          ${ownLabel}
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><strong>${esc(host?.displayName ?? 'Играч')}</strong>${voiceBadgeHtml(room.voiceChat === true)}</div>
          <div style="margin-top:6px;color:rgba(255,255,255,.62);font-size:13px;">${room.players.length}/${room.playerCount} · Вход ${room.stake} · ${room.manualStart ? 'Ръчен старт' : 'При запълване'}${waitingMetaSuffix(room)}</div>
        </div>
        ${actionHtml('', `${button}width:46px;padding:0;font-size:25px;`)}
      </div>
      <div class="ludo-slots">${slotsHtml}</div>
    </article>`
  }

  /** Гласова маса (сървърната настройка) — същият знак като в Белот; обикновена → нищо. */
  function voiceBadgeHtml(voiceChat: boolean): string {
    return voiceChat ? renderTableListVoiceBadge(light, 'data-ludo-voice-badge') : ''
  }

  function gameCardHtml(game: LudoRoomMatchSnapshot, kind: 'playing' | 'finished'): string {
    const slotsHtml = Array.from({ length: game.playerCount }, (_, index) => {
      const player = game.players[index]
      if (!player) return `<div class="ludo-slot-empty">—</div>`
      return occupantSlotHtml({
        displayName: player.displayName,
        avatarUrl: player.avatarUrl,
        isCreator: false,
        color: player.color,
        onProfileClickAttr: '',
      })
    }).join('')
    const winner = kind === 'finished' && game.winnerProfileId !== null
      ? game.players.find((player) => player.profileId === game.winnerProfileId) ?? null
      : null
    const statusLabel = kind === 'playing' ? 'Играе се' : 'Приключила'
    const footerLine = kind === 'finished' && game.finishedAt !== null
      ? `<div style="margin-top:10px;${light ? 'font-size:12px;font-weight:600;color:#667085;' : 'font-size:11px;color:rgba(255,255,255,.45);'}">Приключила: ${formatDateTime(game.finishedAt)}</div>`
      : ''
    const winnerLine = winner
      ? `<div style="margin-top:10px;font-size:12px;font-weight:800;color:${light ? '#B54708;overflow-wrap:anywhere' : '#f4c95b'};">🏆 Победител: ${esc(winner.displayName)}</div>`
      : ''
    // "Гледай" (Spectator mode, Phase 2) — само за реално активни ('playing')
    // игри, никога за приключили (виж task-а т.7 "Ludo Spectator Mode
    // Phase 1" audit-а — matchId вече е наличен в LudoRoomMatchSnapshot,
    // нулева backend промяна нужна тук).
    const watchButtonHtml = kind === 'playing'
      ? `<button type="button" data-ludo-watch-match="${esc(game.matchId)}" style="${light ? `${LIGHT_SECONDARY_BUTTON_STYLE}height:36px;padding:0 14px;font-size:13px;` : `${button}min-height:34px;padding:0 14px;font-size:12px;`}">👁 Гледай</button>`
      : ''
    const statusColor = light
      ? (kind === 'playing' ? '#6941C6' : '#475467')
      : (kind === 'playing' ? '#f4c95b' : 'rgba(255,255,255,.85)')
    return `<article style="${light ? LIGHT_PANEL_STYLE : panel}">
      <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
        <strong style="color:${statusColor};">${statusLabel}</strong>
        <div style="display:flex;align-items:center;gap:10px;">
          <div style="${light ? LIGHT_META_STYLE : 'color:rgba(255,255,255,.62);font-size:13px;'}display:flex;align-items:center;gap:6px;"><span>Вход ${game.stake}</span>${kind === 'playing' ? voiceBadgeHtml(game.voiceChat === true) : ''}</div>
          ${watchButtonHtml}
        </div>
      </div>
      <div class="ludo-slots">${slotsHtml}</div>
      ${winnerLine}
      ${footerLine}
    </article>`
  }

  function lifecycleTabButtonHtml(tab: LifecycleTab, label: string, count: number): string {
    const isActive = lifecycleTab === tab
    if (light) {
      return `<button type="button" data-ludo-lifecycle-tab="${tab}" data-active="${isActive ? 'true' : 'false'}" aria-selected="${isActive ? 'true' : 'false'}" style="
      flex:1 1 0;min-width:0;display:flex;align-items:center;justify-content:center;gap:4px;
      height:40px;padding:0 4px;box-sizing:border-box;border-radius:10px;
      border:1px solid ${isActive ? '#D9CCFF' : '#E4E7EC'};background:${isActive ? '#F4F0FF' : '#FFFFFF'};
      color:${isActive ? '#6941C6' : '#475467'};box-shadow:0 1px 2px rgba(16,24,40,0.05);
      font-family:inherit;font-size:12px;font-weight:800;cursor:pointer;white-space:nowrap;
    "><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;">${label}</span>
      <span style="
        flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;box-sizing:border-box;
        background:${isActive ? '#7950E8' : '#F2F4F7'};color:${isActive ? '#FFFFFF' : '#475467'};
        border-radius:999px;font-size:11px;font-weight:800;
      ">${count}</span>
    </button>`
    }
    // grid-area имена за mobile 2-row layout-а (виж .ludo-tabs-row по-долу) —
    // без ефект на desktop, където .ludo-tabs-row е display:flex и
    // grid-area просто се игнорира.
    const gridArea = tab === 'waiting' ? 'waiting' : tab === 'playing' ? 'playing' : 'finished'
    return `<button type="button" data-ludo-lifecycle-tab="${tab}" data-active="${isActive ? 'true' : 'false'}" aria-selected="${isActive ? 'true' : 'false'}" style="
      display:flex;align-items:center;gap:4px;min-width:0;grid-area:${gridArea};
      background:${isActive ? 'rgba(212,165,32,0.18)' : 'rgba(255,255,255,0.05)'};
      border:1px solid ${isActive ? 'rgba(212,165,32,0.55)' : 'rgba(255,255,255,0.1)'};
      border-radius:9px;color:${isActive ? '#f4c95b' : 'rgba(255,255,255,0.6)'};
      font-size:13px;font-weight:700;cursor:pointer;flex:1 1 auto;justify-content:center;padding:7px 4px;
    "><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;">${label}</span>
      <span style="
        display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 4px;flex-shrink:0;
        background:${isActive ? 'rgba(212,165,32,0.35)' : 'rgba(255,255,255,0.1)'};
        border-radius:999px;font-size:11px;font-weight:800;
      ">${count}</span>
    </button>`
  }

  function renderTabbedList(): string {
    // Собствената чакаща стая е най-отгоре („ТВОЯТА МАСА“ + „ВЛЕЗ“) и се брои веднъж — по най-пресните данни.
    const waitingRooms = myRoom === null ? rooms : [myRoom, ...rooms.filter((room) => room.id !== myRoom!.id)]
    const createButton = light
      ? `<button data-ludo-create-open="1" class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_BUTTON_STYLE}display:inline-flex;align-items:center;justify-content:center;gap:8px;height:42px;padding:0 14px;flex:1 1 auto;min-width:0;font-size:14px;line-height:normal;">${createPlusSvg}<span>Създай игра</span></button>`
      : `<button data-ludo-create-open="1" style="${createButtonStyle}">${createPlusSvg}<span>Създай игра</span></button>`
    const tabsHtml = `<div class="ludo-tabs-row" style="margin-bottom:${light ? '12px' : '16px'};" role="tablist">
      ${lifecycleTabButtonHtml('waiting', 'Чакащи', waitingRooms.length)}
      ${lifecycleTabButtonHtml('playing', 'Играещи', playingGames.length)}
      ${lifecycleTabButtonHtml('finished', 'Приключили', finishedGames.length)}
    </div>`

    const content = lifecycleTab === 'waiting'
      ? (waitingRooms.length === 0
        ? renderEmptyState('В момента няма чакащи игри.')
        : `<div style="display:grid;gap:10px;">${waitingRooms.map(waitingRoomCardHtml).join('')}</div>`)
      : lifecycleTab === 'playing'
        ? (playingGames.length === 0
          ? renderEmptyState('В момента няма играещи игри.')
          : `<div style="display:grid;gap:10px;">${playingGames.map((game) => gameCardHtml(game, 'playing')).join('')}</div>`)
        : (finishedGames.length === 0
          ? renderEmptyState('В момента няма приключили игри.')
          : `<div style="display:grid;gap:10px;">${finishedGames.map((game) => gameCardHtml(game, 'finished')).join('')}</div>`)

    return `${renderActionRow(lifecycleTab === 'waiting' ? createButton : '')}
      ${tabsHtml}
      ${content}`
  }

  /** Етап 4: заключване, време за ход и сървърният срок за изчакване в реда на чакащата стая. */
  function waitingMetaSuffix(room: LudoRoomSnapshot): string {
    const parts: string[] = []
    if (room.locked) parts.push(hasRoomInvite(room.id) || myRoom?.id === room.id ? 'Заключена' : '<span data-ludo-room-invite-required="1">Заключена · Необходима е покана</span>')
    // Етап 7: VIP гласовият чат се обозначава с иконката до името (voiceBadgeHtml).
    if (room.turnSeconds !== undefined && room.turnSeconds !== 15) parts.push(`Ход ${room.turnSeconds} s`)
    if (room.expiresAt !== undefined) parts.push(`<span data-ludo-room-wait-until="1">${formatTableWaitUntil(room.expiresAt)}</span>`)
    return parts.length === 0 ? '' : ` · ${parts.join(' · ')}`
  }

  /** Етап 5: заключена чакаща стая със свободно място — само тогава поканата реално може да бъде изпратена. */
  function waitingInviteRoom(room: LudoRoomSnapshot) {
    const freeSeats = Math.max(0, room.playerCount - room.players.length)
    return { tableId: room.id, seatedProfileIds: room.players.map((player) => player.profileId), freeSeats, available: room.locked === true && freeSeats > 0 }
  }

  /** Етап 5: общата чакалня (src/app/tables/tableWaitingRoom.ts) — само сървърните данни. */
  function renderWaiting(room: LudoRoomSnapshot): string {
    ensureTableWaitingRoomStyles()
    const isHost = room.players.some((player) => player.profileId === options.localProfileId && player.isHost)
    const kickStyle = light
      ? 'align-self:flex-start;height:30px;padding:0 10px;border-radius:9px;border:1px solid #FECDCA;background:#FFFFFF;color:#B42318;font:inherit;font-size:12px;font-weight:800;cursor:pointer;'
      : 'align-self:flex-start;height:30px;padding:0 10px;border-radius:9px;border:1px solid rgba(248,113,113,.45);background:transparent;color:#fecaca;font:inherit;font-size:12px;font-weight:800;cursor:pointer;'
    // Местата — по реда на сървъра (room.players); цветовете се определят при старта.
    const seats: TableWaitingSeat[] = Array.from({ length: room.playerCount }, (_, index) => {
      const player = room.players[index]
      if (!player) return { index, occupant: null }
      return {
        index,
        occupant: {
          profileId: player.profileId,
          displayName: player.displayName,
          avatarUrl: player.avatarUrl,
          isCreator: player.isHost,
          isSelf: player.profileId === options.localProfileId,
          actionHtml: isHost && !player.isHost ? `<button type="button" data-ludo-room-kick="${esc(player.profileId)}" style="${kickStyle}">Премахни</button>` : '',
        },
      }
    })
    const invite = waitingInviteRoom(room)
    return renderTableWaitingRoom({
      gameName: 'Не се сърди човече',
      iconUrl: LIGHT_TITLE_ICON_URL,
      theme: light ? 'light' : 'dark',
      rootAttributes: 'data-ludo-waiting="1"',
      entry: room.stake,
      prize: options.prizesByStake?.[room.stake]?.[room.playerCount] ?? null,
      capacity: room.playerCount,
      seats,
      startMode: room.manualStart ? 'manual' : 'auto',
      turnSeconds: room.turnSeconds ?? 15,
      waitExpiresAt: room.expiresAt ?? null,
      locked: room.locked === true,
      viewerIsCreator: isHost,
      canStart: room.canManualStart, // сървърното правило
      startPending,
      leavePending,
      leaveAttributes: 'data-ludo-room-leave="1"',
      startAttributes: 'data-ludo-room-start="1"',
      waitInLobbyAttributes: 'data-ludo-wait-in-lobby="1"',
      invite: options.tableInvites ? { available: invite.available, pendingCount: options.tableInvites.pendingCount(room.id) } : null,
      serverNow: sharedServerClock.getServerNow(),
      // Етап 7: гласът (лентата на общия voiceMobileUi — само при стая с глас и
      // седнал участник) и текстовият чат (общият tableChatService). Възлите се
      // закачат след рендерирането (onCommunicationRendered) — не се дублират.
      communicationHtml: `${room.voiceTableId ? '<div data-voice-waiting-strip="1" style="margin-bottom:10px;"></div>' : ''}<div data-table-chat-host="1"></div>`,
      // Зеленото микрофонче „говори“ — само на гласова маса (voiceTableId идва само към участник).
      voiceSpeaking: Boolean(room.voiceTableId),
    })
  }

  function renderCreateModal(): string {
    const stakes = options.stakes
    // Общата форма „Нова маса“ (Етап 4, src/app/tables/tableCreateForm.ts) — обща със
    // „Свара“; светъл мобилен и тъмен десктоп вариант (mobileCreateForm.ts).
    ensureMobileCreateFormStyles()
    const dark = !light
    // Наградите — само сървърните (ludoPrizes); ограниченията — същите като
    // сървърните при създаване (ниво от match_rooms, баланс).
    const entries: TableCreateEntry[] = stakes.map((stake) => ({
      value: stake,
      prizeByPlayerCount: { 2: options.prizesByStake?.[stake]?.[2] ?? null, 4: options.prizesByStake?.[stake]?.[4] ?? null },
      minLevel: options.minLevelByStake?.[stake] ?? null,
    }))
    const config: TableCreateFormConfig = {
      formAttribute: 'data-ludo-create-form="1"',
      theme: dark ? 'dark' : 'light',
      fieldNames: LUDO_CREATE_FIELDS,
      playerCounts: LUDO_PLAYER_COUNTS,
      iconUrl: LIGHT_TITLE_ICON_URL,
      draft: createDraft,
      entries,
      balance: options.getBalance?.() ?? null,
      level: options.getLevel?.() ?? null,
      entryPicker,
      voice: !voiceVisible ? 'hidden' : voiceCanCreate ? 'available' : 'vip-required',
      pending: createPending,
      errorText: createError,
      submitLabel: 'Създай маса',
      submitClass: dark ? '' : `lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}`,
    }
    // z-index 9500 (общите стилове) и на двата варианта — над общия хедър (120),
    // менюто (140), долната навигация (110) и горната десктоп навигация (100) в
    // същия stacking context на лобито. Досегашният десктоп z-index 2 оставяше
    // горната част на прозореца под навигационната лента (като „Нова маса“ на Белот).
    // Прозорецът — същите размери и отстъпи като „Нова маса“ на Белот (renderLobbyScreen.ts).
    const backdropStyle = dark ? DESKTOP_CREATE_BACKDROP_STYLE : MOBILE_CREATE_BACKDROP_STYLE
    const cardStyle = dark ? `${DESKTOP_CREATE_CARD_STYLE}min-width:0;` : `${MOBILE_CREATE_CARD_STYLE}width:400px;min-width:0;`
    if (entries.length === 0) {
      return `<div data-ludo-create-backdrop="1" style="${backdropStyle}"><div ${dark ? `${DESKTOP_CREATE_THEME_ATTRIBUTE} ` : ''}role="dialog" aria-modal="true" aria-label="Нова маса" style="${cardStyle}">
      <div>${renderMobileCreateHeader('Нова маса', 'data-ludo-create-close="1"')}</div>
      <p class="mcf-message">В момента няма налични конфигурирани залози.</p></div></div>`
    }
    const rendered = renderTableCreateForm(config)
    // Затварянето е бутонът × в заглавието (същият data-ludo-create-close).
    return `<div data-ludo-create-backdrop="1" style="${backdropStyle}"><div data-ludo-create-card="1" ${dark ? `${DESKTOP_CREATE_THEME_ATTRIBUTE} ` : ''}${mobileEntryPickerCardAttributes(entryPicker.open)} role="dialog" aria-modal="true" aria-label="Нова маса" style="${cardStyle}">
      <div>${renderMobileCreateHeader('Нова маса', 'data-ludo-create-close="1"')}</div>
      ${rendered.formHtml}
      ${rendered.pickerScreenHtml}
    </div></div>`
  }

  function wire(): void {
    // Етап 5: отброяването на срока за изчакване (абсолютен сървърен момент) и поканите.
    disposeWaitingCountdown()
    disposeWaitingCountdown = myRoom ? bindTableWaitingCountdown(options.root, () => sharedServerClock.getServerNow()) : () => {}
    options.tableInvites?.sync(myRoom ? waitingInviteRoom(myRoom) : null)
    options.root.querySelector('[data-table-waiting-invite-open]')?.addEventListener('click', () => {
      if (!myRoom || !options.tableInvites) return
      const invite = waitingInviteRoom(myRoom)
      if (invite.available) options.tableInvites.open(invite)
    })
    // „Назад“ е само в списъка: излиза от екрана, БЕЗ да напуска собствената чакаща стая (тя остава активна).
    options.root.querySelector('[data-ludo-lobby-back]')?.addEventListener('click', () => {
      options.onBack()
    })
    // „Изчакай в лоби“ / „ВЛЕЗ“ — чиста клиентска навигация между чакалнята и списъка: нищо не се изпраща,
    // участието, входът и мястото на сървъра не се променят (нова стая, второ участие и ново удържане няма).
    options.root.querySelector('[data-ludo-wait-in-lobby]')?.addEventListener('click', () => {
      if (!myRoom || !ownRoomOpen) return
      ownRoomOpen = false
      render()
    })
    options.root.querySelectorAll<HTMLElement>('[data-ludo-own-room-enter]').forEach((el) => el.addEventListener('click', () => {
      if (!myRoom || el.dataset.ludoOwnRoomEnter !== myRoom.id) return
      ownRoomOpen = true
      render()
    }))
    options.root.querySelectorAll<HTMLElement>('[data-ludo-lifecycle-tab]').forEach((el) => el.addEventListener('click', () => {
      const tab = el.dataset.ludoLifecycleTab as LifecycleTab
      if (tab === lifecycleTab) return
      lifecycleTab = tab
      render()
    }))
    options.root.querySelector('[data-ludo-create-open]')?.addEventListener('click', () => {
      createOpen = true
      createDraft = createDefaultTableCreateDraft(2)
      entryPicker = { open: false, pending: null }
      setCreatePending(false)
      render()
      void loadVoiceVisibility()
    })
    options.root.querySelectorAll<HTMLElement>('[data-ludo-room-join]').forEach((el) => el.addEventListener('click', () => { joinPendingRoomId = el.dataset.ludoRoomJoin!; options.onJoin(el.dataset.ludoRoomJoin!) }))
    options.root.querySelector('[data-ludo-room-leave]')?.addEventListener('click', () => {
      requestExit()
    })
    options.root.querySelectorAll<HTMLElement>('[data-ludo-room-kick]').forEach((el) => el.addEventListener('click', () => options.onKick(el.dataset.ludoRoomKick!)))
    options.root.querySelector('[data-ludo-room-start]')?.addEventListener('click', () => {
      // Етап 5: една заявка до отговора на сървъра (сървърът проверява създателя и местата).
      if (!myRoom || startPending) return
      setStartPending(true)
      render()
      options.onStart()
    })
    options.root.querySelectorAll<HTMLElement>('[data-ludo-watch-match]').forEach((el) => el.addEventListener('click', () => options.onWatch(el.dataset.ludoWatchMatch!)))
  }

  /** Слушателите на прозореца „Нова маса“ — само при нов рендер на прозореца (commitPage), никога двойно. */
  function wireCreateModal(host: HTMLElement): void {
    host.querySelector('[data-ludo-create-close]')?.addEventListener('click', () => { closeCreate(); render() })
    const createForm = host.querySelector<HTMLFormElement>('[data-ludo-create-form]')
    if (createForm) {
      createForm.addEventListener('change', () => {
        createDraft = readTableCreateDraft(createForm, LUDO_CREATE_FIELDS, createDraft)
      })
      bindMobileEntryPicker(host.querySelector<HTMLElement>('[data-ludo-create-card][data-entry-picker-card]'), { onStateChange: (next) => { entryPicker = next } })
    }
    createForm?.addEventListener('submit', (event) => {
      event.preventDefault()
      // Етап 4: една заявка до отговора на сървъра (бързо двойно натискане не създава втора).
      if (createPending) return
      const values = readTableCreateForm(event.currentTarget as HTMLFormElement, { fieldNames: LUDO_CREATE_FIELDS, playerCounts: LUDO_PLAYER_COUNTS, entries: options.stakes.map((stake) => ({ value: stake, prizeByPlayerCount: {} })) })
      if (!values || (values.playerCount !== 2 && values.playerCount !== 4)) return
      createDraft = values
      setCreatePending(true)
      // Прозорецът остава отворен до отговора: успех → собствената стая (setMyRoom), отказ → съобщение във формата.
      options.onCreate(values.entry, values.playerCount, values.manualStart, { locked: values.locked, waitMinutes: values.waitMinutes, turnSeconds: values.turnSeconds,
        ...(voiceVisible && voiceCanCreate && values.voiceEnabled ? { voiceEnabled: true } : {}) })
      render()
    })
    // Етап 7: „Гласов чат“ без VIP → VIP прозорецът (формата се затваря).
    host.querySelector('[data-ludo-create-form] [data-table-create-voice="vip-required"]')?.addEventListener('click', () => {
      closeCreate()
      render()
      options.onGetVip?.()
    })
  }

  /**
   * Етап 7: чатът и гласът се закачат към местата си след всяко рендериране.
   * Списъкът се обновява често (всяка промяна на стая) — полето за писане в
   * чата запазва фокуса и курсора при преместването на постоянния възел.
   */
  function notifyCommunication(focused: { element: HTMLInputElement | HTMLTextAreaElement; start: number | null; end: number | null } | null = null): void {
    try { options.onCommunicationRendered?.({ root: options.root, room: myRoom !== null && ownRoomOpen ? myRoom : null, light }) } catch { /* чатът/гласът никога не спират играта */ }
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
    if (myRoom === null) {
      options.onBack()
      return
    }
    leavePending = true
    message = ''
    render()
    options.onLeave()
  }

  render()
  options.onRefresh()
  options.onRefreshGames()
  return {
    setRooms(next: LudoRoomSnapshot[]) {
      rooms = next
      const listed = next.find((room) => room.players.some((player) => player.profileId === options.localProfileId)) ?? null
      // Етап 7: списъкът никога не съдържа гласовата маса — пази се от последния ludo_room_updated за същата стая.
      const previousRoomId = myRoom?.id ?? null
      myRoom = listed !== null && myRoom?.id === listed.id && myRoom.voiceTableId ? { ...listed, voiceTableId: myRoom.voiceTableId } : listed
      // Списъкът може да изпревари ludo_room_updated след създаване/сядане по моя заявка.
      if (myRoom === null) ownRoomOpen = false
      else if (myRoom.id !== previousRoomId) ownRoomOpen = shouldOpenOwnRoom(myRoom)
      render()
    },
    setMyRoom(room: LudoRoomSnapshot | null) {
      // Нова стая (създаване/сядане по моя заявка) → чакалнята се отваря; обновяване на същата — изгледът не се променя.
      if (room === null) ownRoomOpen = false
      else if (room.id !== myRoom?.id) ownRoomOpen = shouldOpenOwnRoom(room)
      if (room === null) joinPendingRoomId = null
      // Етап 4: успешно създаване (или сядане) — формата се затваря; навигацията е досегашната (чакащата стая).
      if (room !== null && createOpen) closeCreate()
      if (room === null) setStartPending(false)
      if (room !== null) invitedRoomId = null
      myRoom = room
      leavePending = false
      render()
    },
    setGames(playing: LudoRoomMatchSnapshot[], finished: LudoRoomMatchSnapshot[]) { playingGames = playing; finishedGames = finished; render() },
    // kind — само визуален (светлият вариант); по подразбиране 'error' —
    // сървърните грешки минават без втори аргумент.
    showMessage(next: string, kind: LudoLobbyMessageKind = 'error') {
      // Етап 4: отказ на чакащата заявка за създаване — съобщението е във формата
      // (празен текст — напр. отделен прозорец за баланса — затваря формата).
      if (createOpen && createPending) {
        if (next === '') closeCreate()
        else { setCreatePending(false, next); render(); return }
      }
      setStartPending(false)
      joinPendingRoomId = null // отказ на присъединяване освобождава намерението за отваряне на чакалнята
      message = next
      messageKind = kind
      render()
    },
    /** Етап 5: броят висящи покани се е променил — обновява значката в чакалнята. */
    refreshInvites() { render() },
    /** „VIP ограничения за общуване“ са сменени: опресняване на „Гласов чат“ във „Нова маса“, само при отворен прозорец (без презареждане). */
    refreshVoiceCreateOption() { if (createOpen) void loadVoiceVisibility() },
    /** Етап 5: приета покана — отбелязва стаята в „Чакащи“, за да заеме място. */
    focusInvitedRoom(roomId: string) {
      if (myRoom !== null) return
      invitedRoomId = roomId
      lifecycleTab = 'waiting'
      message = 'Поканата е приета. Влез в стаята и заеми свободно място.'
      messageKind = 'info'
      render()
      options.root.querySelector(`[data-ludo-invited-room="${CSS.escape(roomId)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      options.onRefresh()
    },
    requestExit,
    /** Собствената чакаща стая е отворена (чакалнята), не списъкът — за гласа и за пренасянето при remount. */
    isOwnRoomOpen(): boolean { return myRoom !== null && ownRoomOpen },
    destroy() {
      if (createPendingTimer !== null) { clearTimeout(createPendingTimer); createPendingTimer = null }
      if (startPendingTimer !== null) { clearTimeout(startPendingTimer); startPendingTimer = null }
      disposeWaitingCountdown()
      options.root.innerHTML = ''
      createModalKey = null
    },
  }
}

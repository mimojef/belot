// Свара — реален мултиплейър лоби/маса (Етап 2Б.3.7.2/2Б.3.7.3). Чист view
// слой, mirror на createLudoLobbyController.ts: само рендира каквото
// сървърът е изпратил и вика options.onXxx callback-ите при потребителско
// действие. Няма собствена игрова логика, няма локално генериране на
// карти/банки/ред на ход — всичко идва от SvaraPublicTable/
// SvaraMatchSnapshotMessage. Визуалното оформление на активната маса (места,
// карти, дилър, countdown пръстен, fullscreen) е в table/renderSvaraActiveTable.ts.

import type {
  CampaignMatchCreditSnapshot,
  PlayerGender,
  SvaraMatchSnapshotMessage,
  SvaraMatchTimingMessage,
  SvaraPlayerLookedMessage,
  SvaraParticipantCommand,
  SvaraCommandContext,
  SvaraFinishedMatch,
  SvaraPublicTable,
  SvaraSeatStatus,
  SvaraSpectatorSnapshot,
  SvaraSpectatorViewer,
  SvaraStartMode,
  TableCreateSettings,
} from '../../network/createGameServerClient'
import { renderTableListVoiceBadge } from '../../tables/tableListVoiceBadge'
import { sharedServerClock } from '../../network/serverClock'
import { playSvaraSound } from './table/svaraSound'
import { createSvaraExitChipFlight } from './table/svaraExitChipFlight'
import { svaraVisualNow } from './table/svaraPauseClock'
/** Звукът при появата на зрител — същият като в Белот. */
const SVARA_SPECTATOR_VIEWER_APPEARS_SOUND_SRC = '/audio/game-sounds/spectator-viewer-appears.mp3'
import { resolveSvaraMatchEndOutcome, SVARA_MATCH_END_ANIMATION_MS } from './table/svaraMatchEndPopup'
import { detectSvaraAnteChange, formatSvaraAnteCountdown, SVARA_ANTE_FLASH_MS, type SvaraAnteSeen } from './table/svaraAnteIndicator'
import { DESKTOP_CREATE_CARD_STYLE, DESKTOP_CREATE_THEME_ATTRIBUTE, ensureMobileCreateFormStyles, MOBILE_CREATE_CARD_STYLE, renderMobileCreateHeader } from '../../lobby/mobileCreateForm'
import { bindMobileEntryPicker, mobileEntryPickerCardAttributes, type MobileEntryPickerState } from '../../lobby/mobileEntryPicker'
import { bindTableWaitingCountdown, ensureTableWaitingRoomStyles, renderTableWaitingAvatarAction, renderTableWaitingRoom, type TableWaitingSeat } from '../../tables/tableWaitingRoom'
import { createDefaultTableCreateDraft, formatTableWaitUntil, readTableCreateDraft, readTableCreateForm, renderTableCreateForm, type TableCreateDraft, type TableCreateFormConfig } from '../../tables/tableCreateForm'
import { isGameSoundsEnabled, setGameSoundsEnabled } from '../../audio/gameSoundSettings'
import {
  renderSvaraActiveTable,
  patchSvaraResultPresentation,
  patchSvaraDecisionTable,
  renderSvaraSceneSeatHuds,
  renderSvaraSceneStatusHtml,
  svaraScenePotTotal,
  SVARA_FOLD_BUBBLE_TOTAL_MS,
  SVARA_LOOK_FLIP_TOTAL_MS,
  SVARA_TOP_BAR_HEIGHT_PX,
  type SvaraActiveFoldEffect,
  type SvaraActiveLookEffect,
  type RenderSvaraActiveTableInput,
} from './table/renderSvaraActiveTable'
import { deriveSvaraActionButtons } from './table/svaraBettingActions'
import { createSvaraBetAnimationTracker, detectSvaraFinalCall, detectSvaraFinalStayBlind, isSvaraOpeningPay, svaraBlindPotRaiseAmount, svaraRaiseAmount, type SvaraNewBetEntry } from './table/svaraBetAnimationTracker'
import { createSvaraFoldAnimationTracker, detectSvaraFinalFold } from './table/svaraFoldAnimationTracker'
import { createSvaraLookAnimationTracker } from './table/svaraLookAnimationTracker'
import { playSvaraLookVoice, preloadSvaraLookVoice } from './table/svaraLookVoice'
import { computeSvaraDealingVisualState } from './table/svaraTableAnimation'
import { playSvaraFoldVoice, preloadSvaraFoldVoice } from './table/svaraFoldVoice'
import { playSvaraAllInVoice, playSvaraBetVoice, playSvaraBlindVoice, playSvaraPayVoice, playSvaraRaiseVoice, preloadSvaraPayVoice } from './table/svaraPayVoice'
import { getSvaraDecisionWindow, patchSvaraDecisionWindow } from './table/svaraDecisionWindows'
import { fetchSvaraTableCreationOptions, type SvaraTableCreationOptions } from './svaraAccess'
import { createSvaraRealScene } from './table/svaraRealScene'
import { VIOLET_3D_BUTTON_CLASS } from '../../../ui/layout/violet3dButton'
import { computeSvaraResultVisualState } from './table/svaraResultAnimation'
import { createSvaraGifts, type SvaraGiftOptions } from './svaraGifts'
import type { SvaraActiveGift, SvaraGiftSendResultMessage } from '../../network/createGameServerClient'

export type SvaraCreateDialogState = {
  open: boolean
  /** Етап 4: черновата на общата форма (playerCount = capacity, entry = entryFee). */
  draft: TableCreateDraft
  options: SvaraTableCreationOptions | null
  /** Етап 4: заявката е изпратена — бутонът е заключен до отговора (без двойно създаване). */
  pending?: boolean
  /** Етап 4: отказът на сървъра — показва се във формата. */
  errorText?: string | null
}

/** Етап 4: имената на полетата в общата форма — досегашните (тестовете и обработчиците не се променят). */
const SVARA_CREATE_FIELDS = { playerCount: 'capacity', entry: 'entryFee' } as const
const SVARA_PLAYER_COUNTS = [2, 3, 4] as const
/** Без отговор на заявката за създаване — бутонът се отключва (сървърът пак пази от двойна маса). */
const SVARA_CREATE_PENDING_TIMEOUT_MS = 15_000

export function createSvaraCreateDialogState(): SvaraCreateDialogState {
  return { open: false, draft: createDefaultTableCreateDraft(2, 5000), options: null }
}

type Options = {
  root: HTMLElement
  localProfileId: string
  apiBaseUrl?: string
  createDialogState?: SvaraCreateDialogState
  /** Текущият баланс (null — неизвестен) — недостъпните входове се обозначават в мобилния избор на вход. */
  getBalance?: () => number | null
  onRefresh: () => void
  onCreate: (capacity: 2 | 3 | 4, entryFee: number, startMode: SvaraStartMode, settings: TableCreateSettings) => void
  /** Видимостта и правото за гласов чат в „Нова маса“ (общите правила на Белот); null — скрит. */
  loadVoiceCreateOption?: () => Promise<{ visible: boolean; canCreate?: boolean } | null>
  /** Етап 6: „Гласов чат“ без VIP → VIP прозорецът (магазинът). */
  onGetVip?: () => void
  /**
   * Етап 6: след всяко рендериране — текстовият чат и гласът (общите услуги)
   * се закачат към своите места: чакалнята (слотът за комуникация) или горния
   * бар на масата. Възлите им са постоянни (не се дублират).
   */
  onCommunicationRendered?: (input: { root: HTMLElement; table: SvaraPublicTable | null; light: boolean }) => void
  /** seat — избраното свободно място (зеленият „+“ — единственият начин за присъединяване от списъка). */
  onJoin: (matchId: string, seat: number) => void
  onLeave: (matchId: string) => void
  onStart: (matchId: string) => void
  /** Създателят отстранява играч от чакаща маса с ръчен старт — сървърът проверява всичко (создател, режим, фаза). */
  onRemovePlayer?: (matchId: string, targetProfileId: string) => void
  /** Remount на екрана: собствената чакаща маса вече е била отворена — не се връща в списъка. */
  initialOwnTableOpen?: boolean
  onRequestTableState: (matchId: string) => void
  /** Етап 13.1: поредният номер на WS връзката — расте при всяко ново свързване. */
  getConnectionEpoch?: () => number
  onOpenProfile?: (profileId: string, displayName: string | null) => void
  /** Задание 2Б.3.7.4 §15 — реалните участнически команди (bet/fold/look/all-in/request-return/...). */
  onSubmitCommand: (matchId: string, commandId: string, expectedRevision: number, command: SvaraParticipantCommand, context?: SvaraCommandContext) => void
  /**
   * Етап 5: общите покани от чакалнята (Етап 3А) — само за заключена чакаща
   * маса; сървърът проверява всичко. Липсва → без бутон за покани.
   */
  tableInvites?: SvaraTableInvites
  /**
   * Наблюдение („Гледай“) в „Играещи“ — за влязъл профил (екранът на „Свара“ е
   * само за профили с достъп). Сървърът проверява правото отново (вкл.
   * заключените маси). Липсва → без бутон.
   */
  canWatch?: () => boolean
  /** false (или Promise<false>) — заявката НЕ е изпратена (напр. прозорецът за VIP) → бутонът се освобождава. */
  onWatch?: (matchId: string) => void | boolean | Promise<boolean>

  onUnwatch?: (matchId: string) => void
  /**
   * Кампании: заявка за спечелените единици в края на платен мач (както в
   * Белот и „Не се сърди човече“) — за всеки участник, след изплащането.
   * Отговорът идва през applyCampaignMatchCreditResult. Липсва → без ред.
   */
  onCampaignMatchCreditRequest?: (matchId: string) => void
  /**
   * Подаръци в играта (като „Не се сърди човече“): общият каталог, проверката
   * за блокиране, баланс и изпращането. Липсва → без икона за подарък.
   */
  gifts?: SvaraGiftOptions
}

export type SvaraTableInvites = {
  pendingCount: (tableId: string) => number
  /** Право за сядане на заключената маса (приета покана) — по последните сървърни данни. */
  isAuthorized: (tableId: string) => boolean
  open: (table: { tableId: string; seatedProfileIds: string[]; freeSeats: number }) => void
  sync: (table: { tableId: string; seatedProfileIds: string[]; freeSeats: number; available: boolean } | null) => void
}

/** Без отговор на „Стартирай“ — бутонът се отключва (сървърът пак пази от двоен старт). */
const SVARA_START_PENDING_TIMEOUT_MS = 15_000
// Етап 13.2: ограничено автоматично синхронизиране след отказана команда (ако snapshot не пристигне).
const SVARA_RESYNC_DELAYS_MS = [1_500, 3_000, 6_000]
// Съобщението над активната маса изчезва само: скоро след потвърдено актуално състояние, най-късно след горната граница.
const SVARA_NOTICE_AFTER_SYNC_MS = 2_500
const SVARA_NOTICE_MAX_MS = 12_000

const esc = (value: unknown) => String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]!)
const amountFormatter = new Intl.NumberFormat('bg-BG', { useGrouping: 'always' })
const formatAmount = (value: number): string => amountFormatter.format(value)

// ─── Светъл мобилен вариант (телефон, само предигровите екрани) ─────────
// Включва се, когато mount-ът е в data-lobby-member-mobile-light (рамката я
// дава само извън активна игра — виж isMobileSvaraLobbyView в
// renderLobbyScreen.ts) и масата не е активна; активната маса никога не е светла.
// Стиловете са тези на светлото мобилно Ludo (createLudoLobbyController.ts).
const LIGHT_PANEL_STYLE = 'box-sizing:border-box;min-width:0;background:#FFFFFF;border:1px solid #E4E7EC;border-radius:12px;padding:12px;box-shadow:0 1px 2px rgba(16,24,40,0.05);'
const LIGHT_PRIMARY_BUTTON_STYLE = 'border:0;border-radius:10px;color:#FFFFFF;font-family:inherit;font-weight:800;cursor:pointer;white-space:nowrap;'
const LIGHT_SECONDARY_BUTTON_STYLE = 'box-sizing:border-box;border:1px solid #D0D5DD;border-radius:10px;background:#FFFFFF;color:#6941C6;font-family:inherit;font-weight:800;cursor:pointer;white-space:nowrap;'
const LIGHT_META_STYLE = 'font-size:12.5px;line-height:1.4;font-weight:600;color:#667085;'
const LIGHT_MESSAGE_STYLE = 'background:#FFFAEB;border:1px solid #FEDF89;color:#B54708;'
const LIGHT_FONT_FAMILY = "system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif"
const LIGHT_PRIMARY_CLASS = `lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}`
const LIGHT_EMPTY_ICON_URL = '/assets/lobby-mobile/icons/icon-private-tables-svara.webp'
const backChevronSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M15 18l-6-6 6-6"/></svg>'
const createPlusSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"/></svg>'

// Тъмният (десктоп/таблет) вариант на предигровите екрани — правилата на
// .ludo-lobby-page/.ludo-action-row/.ludo-tabs-row от createLudoLobbyController.
const DARK_LOBBY_CSS = `
  [data-svara-lobby] .svara-action-row [data-svara-back-to-games]:hover { border-color:rgba(212,165,32,.55); color:#f4c95b; background:rgba(212,165,32,.08); }
  .svara-lobby-page { padding:clamp(14px,3vw,32px); }
  .svara-action-row { flex-wrap:nowrap; gap:10px; }
  .svara-tabs-row { display:flex; gap:8px; }
  @media (max-width: 480px) {
    .svara-lobby-page { padding:12px 7px; margin:0 -12px; }
    .svara-action-row { gap:8px; }
    [data-svara-lifecycle-tab] { font-size:12px; }
    .svara-action-row [data-svara-create-open] { padding:0 12px; }
    .svara-tabs-row { display:grid; grid-template-columns:1fr 1fr; grid-template-areas:"playing finished" "waiting waiting"; gap:6px; }
  }
`

type SvaraLifecycleTab = 'waiting' | 'playing' | 'finished'

const STATUS_LABEL: Record<SvaraSeatStatus, string> = {
  active: 'активен',
  absent: 'отсъства',
  exited: 'напуснал',
  eliminated: 'отпаднал',
}

export function createSvaraLobbyController(options: Options) {
  let tables: SvaraPublicTable[] = []
  // Раздел „Приключили“ — последните завършени мачове от сървъра.
  let finishedMatches: SvaraFinishedMatch[] = []
  let lifecycleTab: SvaraLifecycleTab = 'waiting'
  let myTable: SvaraPublicTable | null = null
  // Седя на чакаща маса: или съм в нейната чакалня, или разглеждам списъка „Чакащи“ (където масата е най-отгоре
  // с „ТВОЯТА МАСА“ и „ВЛЕЗ“). Само изглед — мястото на сървъра не се променя при прехвърлянето; започнала маса
  // винаги се показва. Нова/присъединена маса се отваря; презареждане/повторно отваряне на „Чакащи“ — списъкът.
  let ownTableOpen = false
  // Remount: първата получена собствена чакаща маса се отваря в чакалнята, ако е била отворена преди remount-а.
  let restoreOwnTableOpen = options.initialOwnTableOpen === true
  function shouldOpenOwnTable(table: SvaraPublicTable, explicit = false): boolean {
    if (table.phase !== 'lobby') return false
    if (restoreOwnTableOpen) { restoreOwnTableOpen = false; return true }
    // explicit — сървърният отговор на МОЯ заявка (носи requestId): създаване или сядане.
    return explicit || (createOpen && dialogState.pending === true) || joinPendingMatchId === table.matchId
  }
  const showsOwnWaitingRoom = (): boolean => myTable !== null && myTable.phase === 'lobby' && ownTableOpen
  // Отстраняване: профилите, за които заявката е изпратена (бутонът е заключен до обновяване на масата).
  const removePendingProfileIds = new Set<string>()
  let snapshot: SvaraMatchSnapshotMessage | null = null
  let timing: SvaraMatchTimingMessage | null = null
  // Наблюдение („Гледай“): наблюдаваната маса (само когато няма собствена).
  // Рисува се със същия рендер на масата; snapshot е изгледът на зрителя —
  // без собствено място, карти и опции (виж spectatorViewSnapshot).
  let spectatorTable: SvaraPublicTable | null = null
  let watchPendingMatchId: string | null = null
  /** Масата за рисуване: собствената или наблюдаваната (само за изгледа и анимациите). */
  const viewTable = (): SvaraPublicTable | null => myTable ?? spectatorTable
  const dialogState: SvaraCreateDialogState = options.createDialogState ?? createSvaraCreateDialogState()
  let createOpen = dialogState.open
  let createDialogElement: HTMLDialogElement | null = null
  let creationOptions: SvaraTableCreationOptions | null = dialogState.options
  let creationLoading = false
  let creationRequest = 0
  let createDraft = dialogState.draft
  // Етап 6: гласовият чат във „Нова маса“ — общите правила (режим, VIP); сървърът проверява отново.
  let voiceVisible = false
  let voiceCanCreate = false
  let createPendingTimer: ReturnType<typeof setTimeout> | null = null
  function setCreatePending(pending: boolean, errorText: string | null = null): void {
    dialogState.pending = pending
    dialogState.errorText = errorText
    if (createPendingTimer !== null) { clearTimeout(createPendingTimer); createPendingTimer = null }
    if (pending) createPendingTimer = setTimeout(() => { createPendingTimer = null; if (dialogState.pending) { setCreatePending(false, 'Няма отговор от сървъра. Опитай отново.'); render() } }, SVARA_CREATE_PENDING_TIMEOUT_MS)
  }
  function closeCreateDialog(): void {
    dialogState.open = createOpen = false
    creationRequest++
    setCreatePending(false)
  }
  // Мобилният избор на вход (светлият вариант) — пази се при прерисуване.
  let entryPicker: MobileEntryPickerState = { open: false, pending: null }
  let message = ''
  let leavePending = false
  let joinPendingMatchId: string | null = null
  // Етап 5: „Стартирай“ е изпратено — бутонът е заключен до отговора (без двоен старт).
  let startPending = false
  let startPendingTimer: ReturnType<typeof setTimeout> | null = null
  function setStartPending(pending: boolean): void {
    startPending = pending
    if (startPendingTimer !== null) { clearTimeout(startPendingTimer); startPendingTimer = null }
    if (pending) startPendingTimer = setTimeout(() => { startPendingTimer = null; if (startPending) { startPending = false; render() } }, SVARA_START_PENDING_TIMEOUT_MS)
  }
  // Етап 5: приета покана — масата се отбелязва в списъка, за да избере място.
  let invitedTableId: string | null = null
  let disposeWaitingCountdown: () => void = () => {}
  // Задание §15 — само ЕДНА игрова команда наведнъж; бутоните са неактивни,
  // докато чакаме отговор (svara_command_result/svara_command_error),
  // идентифициран по commandId, за да не го обърка закъснял по-стар отговор.
  let actionPending = false
  let pendingActionCommandId: string | null = null
  // An ACK may arrive before the updated snapshot. Keep this choice locked
  // until authoritative state resolves it, rather than enabling a second click.
  let pendingDecision: { key: string; commandId: string } | null = null
  // Етап 13.1: по коя връзка е изпратена чакащата команда.
  let pendingCommandEpoch = 0
  let resyncTimer: ReturnType<typeof setTimeout> | null = null
  function stopResync(): void {
    if (resyncTimer !== null) { clearTimeout(resyncTimer); resyncTimer = null }
  }
  /** Етап 13.2: само заявки за състоянието — командата никога не се изпраща повторно. */
  function startResync(matchId: string): void {
    stopResync()
    let attempt = 0
    const schedule = (): void => {
      resyncTimer = setTimeout(() => {
        resyncTimer = null
        if (myTable?.matchId !== matchId) return
        options.onRequestTableState(matchId)
        attempt += 1
        if (attempt < SVARA_RESYNC_DELAYS_MS.length) schedule()
      }, SVARA_RESYNC_DELAYS_MS[attempt])
    }
    schedule()
  }
  let noticeText = ''
  let noticeSynced = false
  let noticeTimer: ReturnType<typeof setTimeout> | null = null
  function clearNoticeTimer(): void {
    if (noticeTimer !== null) { clearTimeout(noticeTimer); noticeTimer = null }
  }
  function armNoticeTimer(delayMs: number): void {
    clearNoticeTimer()
    const text = noticeText
    noticeTimer = setTimeout(() => {
      noticeTimer = null
      if (message !== text) return
      message = ''
      render()
    }, delayMs)
  }
  /**
   * Етап 13.2: съобщението над активната маса е отделен слой ВЪРХУ нея —
   * не я измества (без resize на сцената) и не сменя обвивката (без пълно
   * прерисуване, което прекъсва анимациите).
   */
  function syncTableNotice(): void {
    const view = viewTable()
    const table = view !== null && view.phase !== 'lobby' ? options.root.querySelector<HTMLElement>('[data-svara-table]') : null
    let node = table?.querySelector<HTMLElement>(':scope > [data-svara-table-notice]') ?? null
    if (!table || !message) {
      node?.remove()
      noticeText = ''
      clearNoticeTimer()
      return
    }
    if (noticeText !== message) {
      noticeText = message
      noticeSynced = false
      armNoticeTimer(SVARA_NOTICE_MAX_MS)
    }
    if (!node) {
      node = document.createElement('div')
      node.dataset.svaraTableNotice = '1'
      node.setAttribute('role', 'status')
      node.style.cssText = `position:absolute;left:50%;top:${SVARA_TOP_BAR_HEIGHT_PX + 8}px;transform:translateX(-50%);z-index:41;width:max-content;max-width:calc(100% - 24px);box-sizing:border-box;padding:8px 14px;border-radius:10px;border:1px solid rgba(212,165,32,0.45);background:rgba(15,23,42,0.94);color:#f4c95b;font-weight:700;font-size:14px;line-height:1.35;text-align:center;pointer-events:none;`
      table.appendChild(node)
    }
    if (node.textContent !== message) node.textContent = message
    // Отвореният прозорец за решение показва грешката сам.
    node.style.display = table.querySelector('[data-svara-decision-window]') ? 'none' : ''
  }
  // Задание §14 — проследява кои записи от round.actions вече са анимирани,
  // scoped по roundId (reconnect-safe, виж svaraBetAnimationTracker.ts).
  const betAnimationTracker = createSvaraBetAnimationTracker()
  // Задание §11/§13/§14 — отделни tracker instances (виж коментарите в самите
  // файлове защо не се преизползва betAnimationTracker-а).
  const foldAnimationTracker = createSvaraFoldAnimationTracker()
  const lookAnimationTracker = createSvaraLookAnimationTracker()
  // Общата визуална сцена от демото (места, тесте, карти, чипове, банка,
  // „СВАРА!“, победител). Постоянна: оцелява при всяко обновяване на DOM-а
  // на масата; следва само сървърните snapshot-и.
  const tableScene = createSvaraRealScene({
    onOpenProfile: (playerId) => {
      const player = viewTable()?.players.find((participant) => participant.playerId === playerId)
      if (player && !player.isBot) options.onOpenProfile?.(player.playerId, player.displayName ?? null) // ВРЕМЕННО: ботовете нямат профил
    },
    // Иконата за подарък до чуждо каре (само участник в течащия мач).
    onGiftIconClick: (playerId) => {
      const player = viewTable()?.players.find((participant) => participant.playerId === playerId)
      svaraGifts.open(playerId, player?.displayName ?? 'Играч')
    },
  })
  const exitChipFlight = createSvaraExitChipFlight()
  // ── Подаръци в играта (като „Не се сърди човече“) ──
  // Същото правило като на сървъра (send_svara_gift): само участник в
  // СОБСТВЕНИЯ течащ мач, активен или „Липсва“, към друг такъв участник (не
  // бот). Зрителят (spectatorTable) никога не подарява — само вижда полета и
  // подаръка върху аватара. Сървърът проверява всичко отново.
  function canSendGiftTo(playerId: string): boolean {
    if (!options.gifts || myTable === null || spectatorTable !== null || myTable.phase !== 'in-progress') return false
    if (playerId === options.localProfileId || snapshot?.matchId !== myTable.matchId || snapshot.result.finished) return false
    const inGame = (id: string) => {
      const status = snapshot!.seats.find((seat) => seat.playerId === id)?.status
      return status === 'active' || status === 'absent'
    }
    if (!inGame(options.localProfileId) || !inGame(playerId)) return false
    return myTable.players.find((player) => player.playerId === playerId)?.isBot !== true
  }
  const svaraGifts = createSvaraGifts({
    options: options.gifts,
    getMatchId: () => viewTable()?.matchId ?? null,
    canSendTo: canSendGiftTo,
    getAvatarElement: (playerId) => {
      const seat = options.root.querySelector<HTMLElement>(`[data-svara-scene-profile="${CSS.escape(playerId)}"]`)
      return seat?.querySelector<HTMLElement>('[data-svara-belot-profile-seat-btn]') ?? seat
    },
    // На цял екран е видимо само поддървото на масата — прозорецът и полетът са в него.
    getContainer: () => (tableElementRef && document.fullscreenElement === tableElementRef ? tableElementRef : null),
    onChange: () => render(),
  })
  // Активните, все още визуализирани fold/look ефекти — анкетирани към
  // АБСОЛЮТНО сървърно "сега" в момента на откриване (sharedServerClock), не
  // локален performance.now()/Date.now() старт; elapsedMs за рендиране се
  // преизчислява наново на всеки render() (виж §7/§14 reconnect/no-restart).
  type ActiveFoldEffectState = { seatIndex: number; voluntary: boolean; startedAtServerMs: number }
  let activeFoldEffects: ActiveFoldEffectState[] = []
  let activeLookEffectStartedAtServerMs: number | null = null
  // Игровите анимации в истинската Свара са ВИНАГИ включени — без настройка и
  // независимо от prefers-reduced-motion (без тях действията не са разбираеми).
  // Старата локална настройка „Анимации: изкл.“ не се чете; премахва се.
  try { window.localStorage.removeItem('pika.svara.animations') } catch { /* личен режим */ }
  // Менюто „Настройки“ от горния бар на масата (Звуци в играта).
  let settingsOpen = false
  // Потвърждението за напускане от иконата за изход (само при активна маса).
  let exitConfirmOpen = false
  function setExitConfirmOpen(open: boolean): void {
    if (exitConfirmOpen === open) return
    exitConfirmOpen = open
    render()
  }
  function setSettingsOpen(open: boolean): void {
    if (settingsOpen === open) return
    settingsOpen = open
    render()
  }

  const panel = 'background:#090909;border:1px solid rgba(212,165,32,.35);border-radius:8px;padding:16px;'
  // Бутоните „Назад“ / „+ Създай игра“ — същите стилове като createLudoLobbyController.
  const backButtonStyle = 'box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:38px;padding:0 16px 0 12px;border:1px solid rgba(255,255,255,.16);border-radius:999px;background:rgba(255,255,255,.03);color:rgba(255,255,255,.82);font-size:14px;line-height:normal;font-weight:700;cursor:pointer;transition:border-color .15s ease,color .15s ease,background .15s ease;'
  const createButtonStyle = 'box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:8px;height:42px;padding:0 20px;flex:1 1 auto;min-width:0;max-width:220px;border:1px solid rgba(244,201,91,.5);border-radius:10px;background:linear-gradient(135deg,#f6d27a 0%,#d4a520 55%,#c98f13 100%);color:#1a1200;font-size:14px;line-height:normal;font-weight:800;cursor:pointer;box-shadow:0 1px 0 rgba(255,255,255,.25) inset,0 6px 16px rgba(212,165,32,.22);white-space:nowrap;'
  // Светлият вариант — преизчислява се в началото на всеки render().
  let light = false

  function render(): void {
    pruneExpiredEffects(sharedServerClock.getServerNow())
    // Получателят на отворения прозорец за подарък напусна/отпадна или мачът свърши.
    svaraGifts.closeIfInvalid()
    const isActiveTable = viewTable() !== null && viewTable()!.phase !== 'lobby'
    light = !isActiveTable && options.root.closest('[data-lobby-member-mobile-light="1"]') !== null
    ensureTick()
    const body = myTable ? (myTable.phase !== 'lobby' ? renderActiveTable(myTable) : ownTableOpen ? renderWaiting(myTable) : renderTableList())
      : spectatorTable ? renderActiveTable(spectatorTable) : renderTableList()
    if (light) {
      options.root.innerHTML = `<section data-svara-lobby="1" data-svara-light="1" style="background:transparent;color:#111827;font-family:inherit;box-sizing:border-box;padding:0;overflow-x:hidden;">
        <div data-svara-light-banner="1" style="border:1px solid #E4E7EC;border-radius:12px;overflow:hidden;line-height:0;margin-bottom:12px;background:#FFFFFF;box-shadow:0 1px 2px rgba(16,24,40,0.05);">
          <img src="/assets/lobby-mobile/svara-banner.webp" alt="Свара" width="1200" height="400" style="display:block;width:100%;height:auto;">
        </div>
        ${message ? `<div data-svara-lobby-message="1" role="status" style="${LIGHT_MESSAGE_STYLE}margin-bottom:12px;padding:10px 12px;border-radius:10px;font-size:13.5px;font-weight:700;line-height:1.4;overflow-wrap:anywhere;">${esc(message)}</div>` : ''}
        ${renderLightActionRow()}
        ${body}
        ${createOpen ? renderCreateModal() : ''}
      </section>`
      createDialogElement?.remove()
      createDialogElement = options.root.querySelector<HTMLDialogElement>('dialog[data-svara-create-backdrop]')
      if (createDialogElement) document.body.appendChild(createDialogElement)
      wire()
      ensureResultFrame()
      syncTableMotion()
      syncTableNotice()
      notifyCommunication()
      return
    }
    // Активната маса получава по-широк контейнер (нужно за landscape/desktop
    // без прекомерно разтягане, виж заданието §11/§12) — списъкът/чакащата
    // маса остават в по-тесния 860px panel layout от 2Б.3.7.2.
    const flashes = Array.from(options.root.querySelectorAll<HTMLElement>('[data-svara-bet-flash]'))
    // Активната маса заема цялата налична ширина (сукното е без рамка, като
    // в Белот); списъкът/чакащата маса остават в 860px panel layout.
    // Предигровите екрани следват структурата на „Не се сърди човече“
    // (createLudoLobbyController, тъмният вариант): голям банер, 920px
    // центриран контейнер, ред „Назад“ / „+ Създай игра“, раздел „Чакащи“.
    const html = isActiveTable
      ? `<section data-svara-lobby="1" style="background:#030303;color:#fff;font-family:Arial,sans-serif;box-sizing:border-box;padding:0;overflow-x:hidden;">
      <div style="max-width:none;margin:0 auto;">
        ${body}
      </div>
      ${createOpen ? renderCreateModal() : ''}
    </section>`
      : `<section data-svara-lobby="1" class="svara-lobby-page" style="background:#030303;color:#fff;font-family:Arial,sans-serif;box-sizing:border-box;overflow-x:hidden;">
      <style>${DARK_LOBBY_CSS}</style>
      <div style="max-width:920px;margin:0 auto;">
        <div style="position:relative;border:2px solid rgba(212,165,32,0.78);border-radius:14px;overflow:hidden;line-height:0;margin-bottom:18px;background:#000000;">
          <img src="/assets/lobby-mobile/svara-banner.webp" alt="Свара" width="1200" height="400" style="display:block;width:100%;height:auto;border-radius:12px;">
        </div>
        ${message ? `<div style="margin-bottom:14px;color:#f4c95b;">${esc(message)}</div>` : ''}
        ${renderDarkActionRow()}
        ${body}
      </div>
      ${createOpen ? renderCreateModal() : ''}
    </section>`
    // Fullscreen belongs to this exact DOM node. Updating its contents keeps
    // the decision dialog in fullscreen through snapshots and command ACKs.
    const patched = isActiveTable && patchActiveTable(html)
    if (patched) { /* обновено по региони */ } else if (fullscreenSupported && tableElementRef && document.fullscreenElement === tableElementRef && isActiveTable) {
      // Подаръци на цял екран: прозорецът, toast-ът, полетът и известието за блокиране живеят в масата
      // (единственото видимо поддърво) — пренасят се през подмяната ѝ.
      const giftLayers = Array.from(tableElementRef.querySelectorAll<HTMLElement>(':scope > [data-svara-gift-modal-host], :scope > [data-svara-gift-toast], :scope > [data-svara-gift-flight-layer], :scope > [data-svara-gift-block-popup]'))
      const template = document.createElement('template')
      template.innerHTML = html
      const nextTable = template.content.querySelector<HTMLElement>('[data-svara-table]')
      if (nextTable) {
        tableElementRef.innerHTML = nextTable.innerHTML
        tableElementRef.style.cssText = nextTable.style.cssText
      }
      for (const layer of giftLayers) tableElementRef.appendChild(layer)
    } else options.root.innerHTML = html
    if (!patched) {
      const liveTable = options.root.querySelector('[data-svara-table]')
      if (liveTable) recordRegions(liveTable, 'table')
    }
    // Preserve the actual WAAPI nodes through countdown/look/fold renders.
    // Replacing innerHTML used to truncate the 900ms flash at the next tick.
    const flashScope = JSON.stringify([snapshot?.matchId, snapshot?.round?.roundId])
    for (const flash of flashes) {
      if (flash.dataset.svaraBetScope !== flashScope) continue
      options.root.querySelector(`[data-svara-seat-index="${Number(flash.dataset.svaraBetFlash)}"] [data-svara-seat-flash-mount]`)?.appendChild(flash)
    }
    // CSS zoom also scales native top-layer elements while they remain under
    // the lobby shell. Own this modal under body and remove it on every remount.
    createDialogElement?.remove()
    createDialogElement = options.root.querySelector<HTMLDialogElement>('dialog[data-svara-create-backdrop]')
    if (createDialogElement) document.body.appendChild(createDialogElement)
    wire()
    ensureResultFrame()
    syncTableMotion()
    syncTableNotice()
    notifyCommunication()
  }

  /** Етап 6: чатът и гласът се закачат към местата си след всяко рендериране. */
  function notifyCommunication(): void {
    try { options.onCommunicationRendered?.({ root: options.root, table: myTable !== null && myTable.phase === 'lobby' && !ownTableOpen ? null : myTable, light }) } catch { /* чатът/гласът никога не спират играта */ }
  }

  // Светъл ред с действия (като Ludo): „Назад“ към „Игри“ (същият
  // data-svara-back-to-games, обслужван от lobby flow controller-а) и
  // „Създай игра“, докато няма собствена маса.
  function renderLightActionRow(): string {
    const back = `<button type="button" data-svara-back-to-games="1" aria-label="Назад" style="${LIGHT_SECONDARY_BUTTON_STYLE}display:inline-flex;align-items:center;gap:6px;height:42px;padding:0 14px 0 10px;color:#344054;font-size:14px;line-height:normal;flex-shrink:0;">${backChevronSvg}<span>Назад</span></button>`
    const create = myTable || lifecycleTab !== 'waiting' ? '' : `<button type="button" data-svara-create-open="1" class="${LIGHT_PRIMARY_CLASS}" style="${LIGHT_PRIMARY_BUTTON_STYLE}display:inline-flex;align-items:center;justify-content:center;gap:8px;height:42px;padding:0 14px;flex:1 1 auto;min-width:0;font-size:14px;line-height:normal;">${createPlusSvg}<span>Създай игра</span></button>`
    return `<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:nowrap;gap:8px;margin-bottom:12px;">${back}${create}</div>`
  }

  // Тъмен ред с действия — същите стилове като „Не се сърди човече“.
  function renderDarkActionRow(): string {
    return `<div class="svara-action-row" style="display:flex;align-items:center;justify-content:space-between;margin-bottom:20px;">
      <button type="button" data-svara-back-to-games="1" aria-label="Назад" style="${backButtonStyle}flex-shrink:0;">${backChevronSvg}<span>Назад</span></button>
      ${myTable || lifecycleTab !== 'waiting' ? '' : `<button type="button" data-svara-create-open="1" style="${createButtonStyle}">${createPlusSvg}<span>Създай игра</span></button>`}
    </div>`
  }

  // Раздели „Чакащи“ / „Играещи“ / „Приключили“ — същите стилове като
  // lifecycleTabButtonHtml в createLudoLobbyController (тъмен и светъл вариант).
  // Данните: чакащи = маси във фаза lobby, играещи = in-progress (от
  // svara_tables_list), приключили = finished от сървъра (последните 2 часа).
  function lifecycleTabButtonHtml(tab: SvaraLifecycleTab, label: string, count: number): string {
    const isActive = lifecycleTab === tab
    if (light) {
      return `<button type="button" data-svara-lifecycle-tab="${tab}" data-active="${isActive ? 'true' : 'false'}" aria-selected="${isActive ? 'true' : 'false'}" style="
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
    return `<button type="button" data-svara-lifecycle-tab="${tab}" data-active="${isActive ? 'true' : 'false'}" aria-selected="${isActive ? 'true' : 'false'}" style="
      display:flex;align-items:center;gap:4px;min-width:0;grid-area:${tab};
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

  function formatDateTime(timestampMs: number): string {
    const date = new Date(timestampMs)
    return `${date.toLocaleDateString('bg-BG', { day: '2-digit', month: '2-digit' })} ${date.toLocaleTimeString('bg-BG', { hour: '2-digit', minute: '2-digit' })}`
  }

  /** Играч в карта на играещ/приключил мач (без бутони за действие). */
  function playerChipHtml(player: { playerId: string; displayName?: string | null; avatarUrl?: string | null; isBot?: boolean }, trailing: string): string {
    const displayName = player.displayName?.trim() || 'Профилът не е достъпен'
    const avatar = player.avatarUrl
      ? `<img src="${esc(player.avatarUrl)}" alt="" draggable="false" style="width:100%;height:100%;object-fit:cover;display:block;" />`
      : `<span aria-hidden="true">${esc(displayName.charAt(0).toUpperCase())}</span>`
    const bot = player.isBot ? `<span data-svara-bot-badge="1" title="Бот" style="flex-shrink:0;${light ? 'border:1px solid #B2DDFF;background:#EFF8FF;color:#175CD3;' : 'border:1px solid rgba(120,190,255,.6);color:#9fd0ff;'}border-radius:6px;padding:1px 5px;font-size:10px;font-weight:800;">БОТ</span>` : ''
    return `<div style="box-sizing:border-box;display:flex;align-items:center;gap:8px;min-width:0;${light ? 'border:1px solid #E4E7EC;border-radius:10px;background:#F9FAFB;' : 'border:1px solid rgba(255,255,255,.12);border-radius:9px;'}padding:8px 10px;">
      <span style="width:34px;height:34px;flex:0 0 34px;border-radius:9px;overflow:hidden;display:flex;align-items:center;justify-content:center;${light ? 'background:#F4F0FF;border:1px solid #D9CCFF;color:#6941C6;' : 'background:#101010;border:1px solid rgba(212,165,32,.34);color:#d4a520;'}font-size:17px;font-weight:800;">${avatar}</span>
      <span title="${esc(displayName)}" style="font-weight:700;font-size:${light ? '13px' : '12px'};${light ? 'color:#111827;' : ''}min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;">${esc(displayName)}</span>
      ${bot}${trailing}
    </div>`
  }

  function slotsGridStyle(): string {
    return light ? 'display:grid;grid-template-columns:minmax(0,1fr);gap:8px;' : 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr));gap:8px;'
  }

  function gameCardHtml(header: string, meta: string, slots: string, footer: string): string {
    return `<article style="${light ? LIGHT_PANEL_STYLE : panel}">
      <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
        ${header}
        <div style="${light ? LIGHT_META_STYLE : 'color:rgba(255,255,255,.62);font-size:13px;'}">${meta}</div>
      </div>
      <div style="${slotsGridStyle()}">${slots}</div>
      ${footer}
    </article>`
  }

  /** Гласова маса (сървърната настройка) — същият знак като в Белот; обикновена → нищо. */
  function voiceBadgeHtml(table: SvaraPublicTable): string {
    return table.voiceChat === true ? renderTableListVoiceBadge(light, 'data-svara-voice-badge') : ''
  }

  function playingCardHtml(table: SvaraPublicTable): string {
    const slots = table.players.map((player) => playerChipHtml(player, `<span style="font-size:11px;${light ? 'color:#667085;font-weight:600;' : 'color:rgba(255,255,255,.65);'}flex-shrink:0;">${STATUS_LABEL[player.status]}</span>`)).join('')
    // Наблюдение („Гледай“): влязъл профил; заключена маса — само с право за
    // сядане (по последните данни за поканите). Сървърът проверява правото отново.
    const canWatch = table.phase === 'in-progress' && options.canWatch?.() === true && !!options.onWatch && myTable === null
      && !table.players.some((player) => player.playerId === options.localProfileId)
      && (!table.locked || options.tableInvites?.isAuthorized(table.matchId) === true)
    const pending = watchPendingMatchId === table.matchId
    const watch = canWatch
      ? `<div style="margin-top:10px;display:flex;justify-content:flex-end;"><button type="button" data-svara-watch-match="${esc(table.matchId)}" ${pending ? 'disabled aria-busy="true"' : ''} style="${light ? `${LIGHT_SECONDARY_BUTTON_STYLE}height:36px;padding:0 14px;font-size:13px;` : 'height:36px;padding:0 14px;border-radius:8px;border:1px solid rgba(212,165,32,.55);background:#0b0b0b;color:#f4c95b;font:800 13px Arial,sans-serif;cursor:pointer;'}">${pending ? 'Отваряне…' : '👁 Гледай'}</button></div>`
      : ''
    return gameCardHtml(`<strong style="color:${light ? '#6941C6' : '#f4c95b'};">Играе се</strong>`, `<span style="display:inline-flex;align-items:center;gap:6px;vertical-align:middle;"><span>${table.players.length} играчи · Вход ${formatAmount(table.entryFee)}</span>${voiceBadgeHtml(table)}</span>`, slots, watch)
  }

  function finishedCardHtml(match: SvaraFinishedMatch): string {
    const winner = match.winnerId === null ? null : match.players.find((player) => player.playerId === match.winnerId) ?? null
    const slots = match.players.map((player) => playerChipHtml(player, player.playerId === match.winnerId ? '<span aria-label="Победител" style="flex-shrink:0;">🏆</span>' : '')).join('')
    // Победител само ако сървърът го е определил (state.winnerId); никога не се извежда.
    const winnerLine = winner
      ? `<div data-svara-finished-winner="1" style="margin-top:10px;font-size:12px;font-weight:800;color:${light ? '#B54708' : '#f4c95b'};overflow-wrap:anywhere;">🏆 Победител: ${esc(winner.displayName?.trim() || 'Профилът не е достъпен')}</div>`
      : `<div data-svara-finished-winner="0" style="margin-top:10px;font-size:12px;font-weight:700;color:${light ? '#667085' : 'rgba(255,255,255,.6)'};">Няма определен победител</div>`
    const footer = `${winnerLine}<div style="margin-top:10px;${light ? 'font-size:12px;font-weight:600;color:#667085;' : 'font-size:11px;color:rgba(255,255,255,.45);'}">Приключила: ${formatDateTime(match.finishedAt)}</div>`
    return gameCardHtml(`<strong style="color:${light ? '#475467' : 'rgba(255,255,255,.85)'};">Приключила</strong>`, `${match.players.length} играчи · Вход ${formatAmount(match.entryFee)}`, slots, footer)
  }

  function renderEmptyState(text: string): string {
    if (light) {
      return `<div style="${LIGHT_PANEL_STYLE}padding:28px 16px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:12px;">
        <img src="${LIGHT_EMPTY_ICON_URL}" alt="" width="64" height="64" decoding="async" style="width:64px;height:64px;display:block;object-fit:contain;opacity:.9;">
        <div style="font-size:15px;font-weight:700;color:#667085;line-height:1.45;">${esc(text)}</div>
      </div>`
    }
    return `<div style="background:linear-gradient(180deg,#0d0d0d 0%,#080808 100%);border:1px solid rgba(212,165,32,.4);border-radius:16px;padding:clamp(28px,5vw,44px) 20px;box-shadow:0 1px 0 rgba(255,255,255,.03) inset,0 14px 34px rgba(0,0,0,.35);display:flex;flex-direction:column;align-items:center;text-align:center;gap:14px;">
      <img src="${LIGHT_EMPTY_ICON_URL}" alt="" width="80" height="80" decoding="async" style="width:80px;height:80px;display:block;object-fit:contain;">
      <div style="font-size:17px;font-weight:800;color:#fff;">${esc(text)}</div>
    </div>`
  }

  /** Играчът на мястото (по сървърния номер; при по-стар сървър — индексът). */
  function playerAtSeat(table: SvaraPublicTable, seat: number): SvaraPublicTable['players'][number] | undefined {
    return table.players.find((player, index) => (player.seat ?? index) === seat)
  }

  /**
   * Местата на чакаща маса в списъка — 2×2 (Място 1 | Място 2 / Място 3 | Място 4),
   * само реално наличните (capacity). Заето: профилна снимка + ник; свободно:
   * зелен „+“, който заема точно това място (сървърът потвърждава).
   */
  function listSeatsHtml(table: SvaraPublicTable, canJoin: boolean, inviteRequired = false): string {
    const seat = (index: number): string => {
      const player = playerAtSeat(table, index)
      const seatLabel = `Място ${index + 1}`
      if (player) {
        const displayName = player.displayName?.trim() || 'Профилът не е достъпен'
        const avatar = player.avatarUrl
          ? `<img data-svara-player-avatar="1" src="${esc(player.avatarUrl)}" alt="" draggable="false" style="width:100%;height:100%;object-fit:cover;display:block;" />`
          : `<span data-svara-avatar-placeholder="1" aria-hidden="true">${esc(displayName.charAt(0).toUpperCase())}</span>`
        const box = light
          ? 'background:#F4F0FF;border:1px solid #D9CCFF;color:#6941C6;'
          : 'background:#101010;border:1px solid rgba(212,165,32,.34);color:#d4a520;'
        return `<button type="button" data-svara-list-seat="${index}" data-svara-profile-id="${esc(player.playerId)}" aria-label="${esc(`${seatLabel}: ${displayName}`)}" style="box-sizing:border-box;display:flex;align-items:center;gap:7px;min-width:0;height:44px;padding:0 8px;border-radius:10px;cursor:pointer;font:inherit;text-align:left;${light ? 'border:1px solid #E4E7EC;background:#F9FAFB;color:#111827;' : 'border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.03);color:#f8fafc;'}">
          <span style="width:32px;height:32px;flex:0 0 32px;border-radius:8px;overflow:hidden;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:800;${box}">${avatar}</span>
          <span data-svara-player-name="1" title="${esc(displayName)}" style="min-width:0;flex:1;font-size:12.5px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(displayName)}</span>
          ${player.playerId === table.creatorId ? `<span data-svara-creator="1" aria-label="Създател на масата" style="flex-shrink:0;color:${light ? '#6941C6' : '#f4c95b'};">★</span>` : ''}
        </button>`
      }
      const plusStyle = 'box-sizing:border-box;display:flex;align-items:center;justify-content:center;height:44px;border-radius:10px;font-size:24px;font-weight:900;line-height:1;font-family:inherit;'
      // Заключена маса без право за сядане: неактивно място (сървърът също отказва).
      if (canJoin && inviteRequired) {
        return `<div data-svara-seat-locked="${index}" aria-disabled="true" aria-label="${seatLabel}: необходима е покана" title="Необходима е покана" style="${plusStyle}gap:5px;padding:0 6px;font-size:11.5px;font-weight:800;text-align:center;cursor:not-allowed;${light ? 'border:1px dashed #D0D5DD;background:#F9FAFB;color:#667085;' : 'border:1px dashed rgba(255,255,255,.18);background:rgba(255,255,255,.03);color:rgba(255,255,255,.62);'}"><span aria-hidden="true">🔒</span><span>Необходима е покана</span></div>`
      }
      if (canJoin) {
        return `<button type="button" data-svara-seat-join="${esc(table.matchId)}:${index}" aria-label="Заеми ${seatLabel}" title="Заеми ${seatLabel}" style="${plusStyle}cursor:pointer;${light ? 'border:1.5px dashed #12B76A;background:#ECFDF3;color:#039855;' : 'border:1.5px dashed rgba(34,197,94,.75);background:rgba(34,197,94,.12);color:#22c55e;'}">+</button>`
      }
      return `<div data-svara-seat-free="${index}" aria-label="${seatLabel}: свободно" style="${plusStyle}${light ? 'border:1px dashed #D0D5DD;background:#F9FAFB;color:#98A2B3;' : 'border:1px dashed rgba(255,255,255,.14);background:rgba(255,255,255,.03);color:rgba(255,255,255,.3);'}">+</div>`
    }
    return `<div data-svara-list-seats="${esc(table.matchId)}" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:10px;min-width:0;">${Array.from({ length: table.capacity }, (_, index) => seat(index)).join('')}</div>`
  }

  /** Етап 5: право за сядане на заключена маса — приета покана (сега или по сървърното състояние след refresh). */
  function hasTableInvite(matchId: string): boolean {
    return invitedTableId === matchId || options.tableInvites?.isAuthorized(matchId) === true
  }

  function tableCardHtml(table: SvaraPublicTable): string {
    const invited = myTable === null && table.phase === 'lobby'
      && (invitedTableId === table.matchId || (table.locked === true && hasTableInvite(table.matchId)))
    if (invited) return invitedCardHtml(table)
    return plainTableCardHtml(table)
  }

  /** Етап 5: приета покана — същата карта, отбелязана, с подкана за избор на място. */
  function invitedCardHtml(table: SvaraPublicTable): string {
    const note = `<div data-svara-invited-note="1" style="margin-bottom:8px;font-size:13px;font-weight:800;color:${light ? '#6941C6' : '#f4c95b'};">Поканен си — избери свободно място</div>`
    return `<div data-svara-invited-table="${esc(table.matchId)}" style="border-radius:14px;padding:3px;${light ? 'background:#D9CCFF;' : 'background:linear-gradient(135deg,#f6d27a,#8b5cf6);'}"><div style="border-radius:12px;${light ? 'background:#FFFFFF;padding:10px 10px 0;' : 'background:#090909;padding:10px 10px 0;'}">${note}</div>${plainTableCardHtml(table)}</div>`
  }

  function plainTableCardHtml(table: SvaraPublicTable, own = false): string {
    const joining = joinPendingMatchId === table.matchId
    const full = table.players.length >= table.capacity
    // Присъединяване само през „+“ на избраното място; статусът е в реда с капацитета.
    const status = joining ? ' · Влизане…' : full ? ' · Пълна' : ''
    // „+“ само на чакаща, непълна маса, когато играчът още няма маса и няма чакаща заявка.
    const canJoinSeat = table.phase === 'lobby' && !full && myTable === null && joinPendingMatchId === null
    const seatsHtml = listSeatsHtml(table, canJoinSeat, table.locked === true && !hasTableInvite(table.matchId))
    // Собствена маса най-отгоре (както в Белот): „ТВОЯТА МАСА“ + „ВЛЕЗ“ — чиста навигация към същата чакалня.
    const ownLabel = own
      ? `<div data-svara-own-label="1" style="${light ? 'font-size:10.5px;font-weight:800;letter-spacing:0.04em;color:#6941C6;margin-bottom:3px;' : 'font-size:10px;font-weight:800;letter-spacing:0.04em;color:#f4c95b;margin-bottom:2px;'}">ТВОЯТА МАСА</div>`
      : ''
    const enterButton = own
      ? (light
        ? `<button type="button" data-svara-own-table-enter="${esc(table.matchId)}" class="${LIGHT_PRIMARY_CLASS}" style="${LIGHT_PRIMARY_BUTTON_STYLE}flex:0 0 auto;height:36px;padding:0 18px;font-size:13px;">ВЛЕЗ</button>`
        : `<button type="button" data-svara-own-table-enter="${esc(table.matchId)}" style="flex:0 0 auto;padding:7px 20px;border:0;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);border-radius:9px;color:#101010;font-size:13px;font-weight:900;cursor:pointer;white-space:nowrap;font-family:inherit;">ВЛЕЗ</button>`)
      : ''
    if (light) {
      return `<article ${own ? 'data-svara-own-table="1" ' : ''}style="${LIGHT_PANEL_STYLE}${own ? 'border:1px solid #B9A6F3;background:#FCFBFF;' : ''}">
      <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;">
        <div style="flex:1;min-width:0;">
          ${ownLabel}
          <div style="display:flex;align-items:center;gap:6px;min-width:0;">
            <strong style="display:block;min-width:0;font-size:15px;font-weight:800;line-height:1.3;color:#111827;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Маса ${esc(table.matchId.slice(0, 8))}</strong>
            ${voiceBadgeHtml(table)}
          </div>
          <div data-svara-list-meta="1" style="${LIGHT_META_STYLE}margin-top:3px;">${table.players.length}/${table.capacity} · ${table.startMode === 'manual' ? 'Ръчен старт' : 'При запълване'}${waitingMetaSuffix(table)}${status}</div>
          ${tableAmountsHtml(table)}
        </div>
        ${enterButton}
      </div>
      ${seatsHtml}
    </article>`
    }
    return `<article ${own ? 'data-svara-own-table="1" ' : ''}style="${panel}${own ? 'border:1px solid rgba(244,201,91,0.35);' : ''}">
      <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center;">
        <div>
          ${ownLabel}
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><strong>Маса ${esc(table.matchId.slice(0, 8))}</strong>${voiceBadgeHtml(table)}</div>
          <div data-svara-list-meta="1" style="margin-top:6px;color:rgba(255,255,255,.62);font-size:13px;">${table.players.length}/${table.capacity} · ${table.startMode === 'manual' ? 'Ръчен старт' : 'При запълване'}${waitingMetaSuffix(table)}${status}</div>
          ${tableAmountsHtml(table)}
        </div>
        ${enterButton}
      </div>
      ${seatsHtml}
    </article>`
  }

  function renderTableList(): string {
    // Собствената чакаща маса е най-отгоре („ТВОЯТА МАСА“ + „ВЛЕЗ“) и се брои веднъж — по най-пресните данни.
    const own = myTable !== null && myTable.phase === 'lobby' ? myTable : null
    const waiting = [...(own ? [own] : []), ...tables.filter((table) => table.phase === 'lobby' && table.matchId !== own?.matchId)]
    const playing = tables.filter((table) => table.phase === 'in-progress')
    const tabsHtml = `<div class="svara-tabs-row" style="${light ? 'display:flex;gap:6px;margin-bottom:12px;' : 'margin-bottom:16px;'}" role="tablist">
      ${lifecycleTabButtonHtml('waiting', 'Чакащи', waiting.length)}
      ${lifecycleTabButtonHtml('playing', 'Играещи', playing.length)}
      ${lifecycleTabButtonHtml('finished', 'Приключили', finishedMatches.length)}
    </div>`
    const list = (cards: string[]) => `<div style="display:grid;gap:10px;">${cards.join('')}</div>`
    const content = lifecycleTab === 'waiting'
      ? (waiting.length === 0 ? renderEmptyState('В момента няма чакащи маси за Свара.') : list(waiting.map((table) => (table.matchId === own?.matchId ? plainTableCardHtml(table, true) : tableCardHtml(table)))))
      : lifecycleTab === 'playing'
        ? (playing.length === 0 ? renderEmptyState('В момента няма играещи маси за Свара.') : list(playing.map(playingCardHtml)))
        : (finishedMatches.length === 0 ? renderEmptyState('В момента няма приключили маси за Свара.') : list(finishedMatches.map(finishedCardHtml)))
    return `${tabsHtml}${content}`
  }

  /** Етап 4: заключване, време за ход и сървърният срок за изчакване на чакащата маса. */
  function waitingMetaSuffix(table: SvaraPublicTable): string {
    if (table.phase !== 'lobby') return ''
    const parts: string[] = []
    if (table.locked) parts.push('Заключена')
    // Етап 6: VIP гласовият чат се обозначава с иконката до името (voiceBadgeHtml).
    if (table.turnSeconds !== undefined && table.turnSeconds !== 15) parts.push(`Ход ${table.turnSeconds} s`)
    if (table.waitExpiresAt !== undefined) parts.push(`<span data-svara-wait-until="1">${formatTableWaitUntil(table.waitExpiresAt)}</span>`)
    return parts.length === 0 ? '' : ` · ${parts.join(' · ')}`
  }

  function tableAmountsHtml(table: SvaraPublicTable): string {
    // Етап 3В.2: само сървърната награда — без локален разчет.
    const prize = typeof table.prizeAmount === 'number' && Number.isSafeInteger(table.prizeAmount) && table.prizeAmount > 0 ? table.prizeAmount : null
    const coin = '<img src="/assets/lobby/icon-coin.png" alt="" aria-hidden="true" style="width:17px;height:17px;display:block;object-fit:contain;flex:0 0 auto;" />'
    if (light) {
      return `<div style="display:grid;gap:4px;margin-top:6px;font-size:12.5px;line-height:1.4;font-weight:600;color:#344054;">
      <div data-svara-waiting-entry="1" style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">Вход: <span style="display:inline-flex;align-items:center;gap:5px;">${coin}<span>${formatAmount(table.entryFee)} жълтици</span></span></div>
      ${prize === null ? '' : `<div data-svara-waiting-prize="1" style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;color:#B54708;">Награда: <span style="display:inline-flex;align-items:center;gap:5px;">${coin}<span>${formatAmount(prize)} жълтици</span></span></div>`}
    </div>`
    }
    return `<div style="display:grid;gap:5px;margin-top:7px;font-size:13px;line-height:1.4;">
      <div data-svara-waiting-entry="1" style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">Вход: <span style="display:inline-flex;align-items:center;gap:5px;">${coin}<span>${formatAmount(table.entryFee)} жълтици</span></span></div>
      ${prize === null ? '' : `<div data-svara-waiting-prize="1" style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;color:#f4c95b;">Награда: <span style="display:inline-flex;align-items:center;gap:5px;">${coin}<span>${formatAmount(prize)} жълтици</span></span></div>`}
    </div>`
  }

  /** Етап 5: заключена чакаща маса със свободно място — само тогава поканата реално може да бъде изпратена. */
  function waitingInviteTable(table: SvaraPublicTable) {
    const seatedProfileIds = table.players.filter((player) => player.status !== 'exited').map((player) => player.playerId)
    const freeSeats = Math.max(0, table.capacity - table.players.length)
    return { tableId: table.matchId, seatedProfileIds, freeSeats, available: table.phase === 'lobby' && table.locked === true && freeSeats > 0 }
  }

  /** Етап 5: общата чакалня (src/app/tables/tableWaitingRoom.ts) — само сървърните данни. */
  function renderWaiting(table: SvaraPublicTable): string {
    ensureTableWaitingRoomStyles()
    const isHost = table.creatorId === options.localProfileId
    const prize = typeof table.prizeAmount === 'number' && Number.isSafeInteger(table.prizeAmount) && table.prizeAmount > 0 ? table.prizeAmount : null
    // Отстраняване: само създателят, само при ръчен старт (чакащата маса е по определение преди старта);
    // не върху собствения му аватар; ботовете (временни) не се отстраняват. Сървърът проверява всичко отново.
    const canRemovePlayers = isHost && table.phase === 'lobby' && table.startMode === 'manual' && !!options.onRemovePlayer
    const seats: TableWaitingSeat[] = Array.from({ length: table.capacity }, (_, index) => {
      const player = playerAtSeat(table, index)
      if (!player) return { index, occupant: null }
      const displayNameForLabel = player.displayName?.trim() || 'Профилът не е достъпен'
      const removable = canRemovePlayers && player.playerId !== options.localProfileId && player.playerId !== table.creatorId && player.isBot !== true
      return {
        index,
        occupant: {
          ...(removable ? { avatarActionHtml: renderTableWaitingAvatarAction({ attributes: `data-svara-remove-player="${esc(player.playerId)}"`, label: `Отстрани ${displayNameForLabel}`, disabled: removePendingProfileIds.has(player.playerId) }) } : {}),
          profileId: player.playerId,
          displayName: player.displayName?.trim() || 'Профилът не е достъпен',
          avatarUrl: player.avatarUrl ?? null,
          isCreator: player.playerId === table.creatorId,
          isSelf: player.playerId === options.localProfileId,
          profileAttributes: `data-svara-profile-id="${esc(player.playerId)}"`,
          // ВРЕМЕННО — тестовите ботове остават ясно обозначени (както досега).
          badgeHtml: player.isBot ? '<span class="twr-badge" data-svara-bot-badge="1" title="Бот" style="align-self:flex-start;">БОТ</span>' : '',
          statusText: player.status === 'active' ? null : STATUS_LABEL[player.status],
          attributes: `data-svara-waiting-seat="${esc(player.playerId)}"`,
        },
      }
    })
    const invite = waitingInviteTable(table)
    return renderTableWaitingRoom({
      gameName: 'Свара',
      iconUrl: LIGHT_EMPTY_ICON_URL,
      theme: light ? 'light' : 'dark',
      rootAttributes: 'data-svara-waiting="1"',
      summaryAttributes: 'data-svara-waiting-capacity="1"',
      entry: table.entryFee,
      prize,
      capacity: table.capacity,
      seats,
      startMode: table.startMode,
      turnSeconds: table.turnSeconds ?? 15,
      waitExpiresAt: table.waitExpiresAt ?? null,
      locked: table.locked === true,
      viewerIsCreator: isHost,
      // Същото правило като сървърното (startMatchByCreator): само при заети всички места.
      canStart: table.startMode === 'manual' && table.players.length === table.capacity,
      startPending,
      leavePending,
      leaveAttributes: 'data-svara-table-leave="1"',
      startAttributes: 'data-svara-table-start="1"',
      waitInLobbyAttributes: 'data-svara-wait-in-lobby="1"',
      invite: options.tableInvites ? { available: invite.available, pendingCount: options.tableInvites.pendingCount(table.matchId) } : null,
      serverNow: sharedServerClock.getServerNow(),
      // Етап 6: гласът (лентата на общия voiceMobileUi — само при маса с глас и
      // право на глас) и текстовият чат (общият tableChatService). Възлите се
      // закачат след рендерирането (onCommunicationRendered) — не се дублират.
      communicationHtml: `${table.voiceTableId ? '<div data-voice-waiting-strip="1" style="margin-bottom:10px;"></div>' : ''}<div data-table-chat-host="1"></div>`,
      // Зеленото микрофонче „говори“ — само на гласова маса (voiceTableId идва само към участник).
      voiceSpeaking: Boolean(table.voiceTableId),
      compat: {
        name: 'data-svara-player-name="1"',
        avatar: 'data-svara-player-avatar="1"',
        avatarPlaceholder: 'data-svara-avatar-placeholder="1"',
        creator: 'data-svara-creator="1"',
        status: 'data-svara-player-status="1"',
        entry: 'data-svara-waiting-entry="1"',
        prize: 'data-svara-waiting-prize="1"',
      },
    })
  }

  // Етап 2Б.3.7.3 — поддържа ли браузърът Fullscreen API изобщо (напр. iOS
  // Safari не поддържа requestFullscreen за произволен елемент) и дали
  // МАСАТА в момента е в цял екран; само за видимостта на бутона/иконата —
  // реалното превключване е browser-native (requestFullscreen/exitFullscreen).
  const fullscreenSupported = typeof document !== 'undefined' && typeof document.documentElement.requestFullscreen === 'function'
  let isFullscreen = false
  let tableElementRef: HTMLElement | null = null
  // Периодичен re-render САМО докато чака активен сървърен срок (ход/избор и
  // т.н.) — пръстенът/текстът винаги се извеждат наново от deadlineAt +
  // sharedServerClock на всеки тик, никога от локален "старт" timestamp,
  // затова rerender/reconnect никога не го рестартира (виж svaraCountdown.ts).
  let tickTimer: ReturnType<typeof setInterval> | null = null
  let tickIntervalMs: number | null = null
  let resultFrame: number | null = null

  function showingResult(): boolean {
    const round = snapshot?.round
    const table = viewTable()
    return table !== null && table.phase !== 'lobby' && snapshot?.matchId === table.matchId
      && (round?.kind === 'showdown-display' || (round?.kind === 'reveal-choice' && round.decision === 'revealed'))
  }

  function patchResult(): void {
    const table = viewTable()
    if (table && showingResult()) { patchSvaraResultPresentation(options.root, activeTableInput(table)); syncTableMotion() }
  }

  // ── Наблюдение („Гледай“) ──
  /**
   * Изгледът на зрителя във формата на участнически snapshot за общия рендер:
   * публичните полета са от сървъра; `you` е празен — без място на масата,
   * карти, точки, опции за залагане или решения (рендерът не показва действия).
   */
  function spectatorViewSnapshot(next: SvaraSpectatorSnapshot): SvaraMatchSnapshotMessage {
    return {
      ...next,
      type: 'svara_match_snapshot',
      you: { playerId: '', seatIndex: 0, status: 'active', looked: false, returnPending: false, svaraDecision: null, cards: null, handPoints: null, betting: null, revealChoice: null },
    } as SvaraMatchSnapshotMessage
  }
  function stopWatching(text = ''): void {
    const watched = spectatorTable?.matchId ?? watchPendingMatchId
    spectatorTable = null
    watchPendingMatchId = null
    if (myTable === null) { snapshot = null; timing = null }
    message = text
    if (watched) options.onUnwatch?.(watched)
    render()
  }

  function showingDecisionPhase(): boolean {
    const round = snapshot?.round
    return myTable !== null && snapshot?.matchId === myTable.matchId
      && (round?.kind === 'svara-joining' || (round?.kind === 'reveal-choice' && round.decision === 'pending'))
  }

  function currentDecision() {
    if (!myTable || snapshot?.matchId !== myTable.matchId) return null
    return getSvaraDecisionWindow(snapshot, timing, svaraVisualNow(sharedServerClock.getServerNow(), snapshot, timing), options.localProfileId)
  }

  function patchDecision(): void {
    if (!myTable) return
    const model = currentDecision()
    patchSvaraDecisionWindow(options.root.querySelector('[data-svara-decision-mount]'), model,
      actionPending || (pendingDecision !== null && pendingDecision.key === model?.key), message)
    patchSvaraDecisionTable(options.root, activeTableInput(myTable))
    syncTableMotion()
  }

  function handleDecisionClick(event: Event): void {
    const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[data-svara-decision-action]') : null
    if (!target || !options.root.contains(target) || target.disabled || actionPending || pendingDecision) return
    const model = currentDecision()
    if (!model || model.key !== target.dataset.svaraDecisionKey) return
    const action = model.actions.find((entry) => entry.kind === target.dataset.svaraDecisionAction)
    if (action) { message = ''; submitParticipantCommand(action.command, model.key) }
  }
  options.root.addEventListener('click', handleDecisionClick)

  function ensureResultFrame(): void {
    const deadline = timing?.deadlines.find((entry) => entry.kind === 'showdown-display' || entry.kind === 'payout-display' || entry.kind === 'reveal-display')
    const hasLiveResultDeadline = timing?.matchId === snapshot?.matchId && timing?.revision === snapshot?.revision
      && deadline !== undefined && sharedServerClock.getServerNow() < deadline.deadlineAt
    if (!showingResult() || !hasLiveResultDeadline) {
      if (resultFrame !== null) cancelAnimationFrame(resultFrame)
      resultFrame = null
      return
    }
    if (resultFrame !== null || typeof requestAnimationFrame !== 'function') return
    resultFrame = requestAnimationFrame(() => {
      resultFrame = null
      patchResult()
      ensureResultFrame()
    })
  }

  // Задание §5/§9/§11 — докато дадена ЧИСТО презентационна анимация реално
  // тече (раздаване/look-flip/fold-fade), тиковете трябва да са достатъчно
  // чести за плавност (~30fps); извън това старите 250ms са напълно
  // достатъчни за countdown текст/пръстен. Никога не променя сървърния
  // дедлайн — само честотата на локалния re-render.
  function isDealingAnimationActive(): boolean {
    const round = snapshot?.round ?? null
    if (!round || (round.kind !== 'ordinary' && round.kind !== 'svara') || !round.dealing) return false
    return timing?.deadlines.some((deadline) => deadline.kind === 'dealing') ?? false
  }
  // Раздаване, обръщане и отказ вече са WAAPI анимации в слоя за движение —
  // няма нужда от чести (33 ms) пълни рендерирания; тиковете (250 ms) са само
  // за обратното броене. isDealingAnimationActive остава за диагностика.
  function hasActiveVisualAnimation(): boolean {
    void isDealingAnimationActive
    return false
  }

  // Задание §11/§14 — изхвърля fold балончета/look-flip ефекти, чиято пълна
  // визуална продължителност вече е изтекла спрямо АБСОЛЮТНОТО сървърно
  // "сега" (не локален timeout) — пазят се само докато реално се рисуват.
  function pruneExpiredEffects(serverNow: number): void {
    activeFoldEffects = activeFoldEffects.filter((effect) => serverNow - effect.startedAtServerMs < SVARA_FOLD_BUBBLE_TOTAL_MS)
    if (activeLookEffectStartedAtServerMs !== null && serverNow - activeLookEffectStartedAtServerMs >= SVARA_LOOK_FLIP_TOTAL_MS) {
      activeLookEffectStartedAtServerMs = null
    }
  }

  // Индикатор „Вход X — MM:SS“: само текстът на брояча се обновява локално по
  // sharedServerClock (без пълно рендиране и без заявки към сървъра).
  let anteTimer: ReturnType<typeof setInterval> | null = null
  function patchAnteCountdown(): void {
    const serverNow = sharedServerClock.getServerNow()
    for (const el of options.root.querySelectorAll<HTMLElement>('[data-svara-ante-countdown]')) {
      const text = formatSvaraAnteCountdown(Number(el.dataset.svaraAnteCountdown), serverNow)
      if (el.textContent !== text) el.textContent = text
    }
  }
  function syncAnteTimer(): void {
    const table = viewTable()
    const needed = table !== null && table.phase !== 'lobby' && snapshot?.matchId === table.matchId
      && snapshot.phase === 'in-progress' && (snapshot.table.ante?.nextIncreaseAt ?? null) !== null
    if (needed && anteTimer === null) anteTimer = setInterval(patchAnteCountdown, 500)
    else if (!needed && anteTimer !== null) { clearInterval(anteTimer); anteTimer = null }
  }

  // „Вход X“ в центъра на сукното при действително, току-що приложено ново
  // анте (времево или след отпадане). Първото виждане е само база — без
  // анимация при зареждане, remount, reconnect или възстановяване.
  let anteSeen: SvaraAnteSeen | null = null
  function flushAnteChange(): void {
    const table = viewTable()
    if (!snapshot || !table || snapshot.matchId !== table.matchId) return
    const amount = detectSvaraAnteChange(anteSeen, snapshot, sharedServerClock.getServerNow())
    anteSeen = { matchId: snapshot.matchId, chips: snapshot.table.entryChips, changedAt: snapshot.table.ante?.changedAt ?? null }
    if (amount !== null) playAnteFlash(amount)
  }
  function playAnteFlash(amount: number): void {
    const felt = options.root.querySelector<HTMLElement>('[data-svara-felt]')
    if (!felt) return
    felt.querySelector('[data-svara-ante-flash]')?.remove()
    const el = document.createElement('div')
    el.dataset.svaraAnteFlash = String(amount)
    el.setAttribute('aria-live', 'polite')
    el.textContent = `Вход ${formatAmount(amount)}`
    el.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:25;pointer-events:none;white-space:nowrap;'
      + 'font-size:clamp(26px,8vw,46px);font-weight:900;letter-spacing:.02em;color:#f6d36b;'
      + 'text-shadow:0 0 14px rgba(246,211,107,.55),0 2px 4px rgba(0,0,0,.95),0 0 2px rgba(80,50,0,.9);'
    felt.appendChild(el)
    try {
      const animation = el.animate([
        { opacity: 0, transform: 'translate(-50%,-50%) scale(.85)', offset: 0 },
        { opacity: 1, transform: 'translate(-50%,-50%) scale(1.05)', offset: 0.18 },
        { opacity: 1, transform: 'translate(-50%,-50%) scale(1)', offset: 0.75 },
        { opacity: 0, transform: 'translate(-50%,-50%) scale(1)', offset: 1 },
      ], { duration: SVARA_ANTE_FLASH_MS, easing: 'ease-out', fill: 'forwards' })
      animation.onfinish = () => el.remove()
      animation.oncancel = () => el.remove()
    } catch {
      setTimeout(() => el.remove(), SVARA_ANTE_FLASH_MS)
    }
  }

  function ensureTick(): void {
    syncAnteTimer()
    const hasActiveDeadline = (timing?.deadlines.length ?? 0) > 0
    const needsTick = hasActiveDeadline || hasActiveVisualAnimation()
    const desiredIntervalMs = hasActiveVisualAnimation() ? 33 : 250
    if (needsTick && (tickTimer === null || tickIntervalMs !== desiredIntervalMs)) {
      if (tickTimer !== null) clearInterval(tickTimer)
      tickIntervalMs = desiredIntervalMs
      tickTimer = setInterval(() => {
        if (showingResult()) patchResult()
        else if (showingDecisionPhase()) patchDecision()
        else render()
      }, desiredIntervalMs)
    } else if (!needsTick && tickTimer !== null) {
      clearInterval(tickTimer)
      tickTimer = null
      tickIntervalMs = null
    }
  }

  // Прозорците при отпадане/край на мача (27.11.2026): кога е показан за
  // първи път (анимациите — само тогава) и дали отпадането вече е видяно.
  // В sessionStorage — без повторна анимация/втори прозорец при повторни
  // съобщения, remount, reconnect или refresh.
  const MATCH_END_STORAGE_KEY = 'svara-match-end-seen'
  const matchEndSeen: Record<string, number> = (() => {
    try { return JSON.parse(sessionStorage.getItem(MATCH_END_STORAGE_KEY) ?? '{}') as Record<string, number> } catch { return {} }
  })()
  function rememberMatchEnd(key: string, at: number): number {
    const existing = matchEndSeen[key]
    if (typeof existing === 'number') return existing
    matchEndSeen[key] = at
    try { sessionStorage.setItem(MATCH_END_STORAGE_KEY, JSON.stringify(matchEndSeen)) } catch { /* без памет — пак работи */ }
    return at
  }
  function matchEndHints(table: SvaraPublicTable): { eliminatedEarlier: boolean; animate: boolean; campaignCredit: CampaignMatchCreditSnapshot | null } {
    const eliminatedEarlier = typeof matchEndSeen[`${table.matchId}:eliminated`] === 'number'
    const outcome = resolveSvaraMatchEndOutcome({ snapshot, table, localProfileId: options.localProfileId, eliminatedEarlier })
    if (!outcome) return { eliminatedEarlier, animate: false, campaignCredit: null }
    const now = Date.now()
    const first = rememberMatchEnd(`${table.matchId}:${outcome.kind}`, now)
    // Кампании: приключил и изплатен мач → еднократна заявка от ВСЕКИ участник
    // (победител, загубил, отпаднал). Дали има единици решава само сървърът за
    // този профил — при правило без „Само при победа“ ги има и губещият.
    const finished = snapshot?.matchId === table.matchId && snapshot.result.finished
    if (finished && table.payout?.status === 'paid' && myTable?.matchId === table.matchId) requestCampaignMatchCredit(table.matchId)
    const campaignCredit = finished && campaignCreditState?.matchId === table.matchId ? campaignCreditState.credit : null
    return { eliminatedEarlier, animate: now - first < SVARA_MATCH_END_ANIMATION_MS, campaignCredit }
  }

  // ── Кампании: спечелените единици в края на мача (mirror на „Не се сърди човече“) ──
  // Ограничени повторни опити (начислението може да е минало през повторната
  // обработка); без безкрайно питане. null отговор не изтрива получен вече.
  const CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS = [1500, 3000, 6000]
  let campaignCreditState: { matchId: string; credit: CampaignMatchCreditSnapshot | null; retries: number; timer: ReturnType<typeof setTimeout> | null } | null = null
  function clearCampaignCreditTimer(): void {
    if (campaignCreditState?.timer) { clearTimeout(campaignCreditState.timer); campaignCreditState.timer = null }
  }
  function requestCampaignMatchCredit(matchId: string): void {
    if (!options.onCampaignMatchCreditRequest || campaignCreditState?.matchId === matchId) return
    clearCampaignCreditTimer()
    campaignCreditState = { matchId, credit: null, retries: 0, timer: null }
    options.onCampaignMatchCreditRequest(matchId)
    scheduleCampaignCreditRetry()
  }
  function scheduleCampaignCreditRetry(): void {
    const state = campaignCreditState
    if (!state || state.credit !== null || state.retries >= CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS.length) return
    const delay = CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS[state.retries]!
    state.retries += 1
    state.timer = setTimeout(() => {
      state.timer = null
      if (campaignCreditState !== state || state.credit !== null) return
      options.onCampaignMatchCreditRequest?.(state.matchId)
      scheduleCampaignCreditRetry()
    }, delay)
  }

  function activeTableInput(table: SvaraPublicTable): RenderSvaraActiveTableInput {
    // Етап 6 (R47): по време на паузата след напускане представянето (пръстени, показ, срокове) е замразено.
    const serverNow = svaraVisualNow(sharedServerClock.getServerNow(), snapshot, timing)
    const dealingDeadlineAt = timing?.deadlines.find((deadline) => deadline.kind === 'dealing')?.deadlineAt ?? null
    const dealingVisual = computeSvaraDealingVisualState(snapshot?.round ?? null, dealingDeadlineAt, serverNow, snapshot?.seats ?? [])
    const activeFoldEffectsInput: SvaraActiveFoldEffect[] = activeFoldEffects.map((effect) => ({
      seatIndex: effect.seatIndex,
      voluntary: effect.voluntary,
      elapsedMs: serverNow - effect.startedAtServerMs,
      startedAtServerMs: effect.startedAtServerMs,
    }))
    const activeLookEffectInput: SvaraActiveLookEffect | null = activeLookEffectStartedAtServerMs === null
      ? null
      : { elapsedMs: serverNow - activeLookEffectStartedAtServerMs }
    return {
      table,
      snapshot,
      timing,
      localProfileId: options.localProfileId,
      serverNow,
      isFullscreen,
      fullscreenSupported,
      leavePending,
      actionPending,
      dealingVisual,
      activeFoldEffects: showingResult() ? [] : activeFoldEffectsInput,
      activeLookEffect: showingResult() ? null : activeLookEffectInput,
      reducedMotion: false,
      decisionPending: actionPending || (pendingDecision !== null && pendingDecision.key === currentDecision()?.key),
      decisionMessage: message,
      settingsOpen,
      exitConfirmOpen,
      gameSoundsEnabled: isGameSoundsEnabled(),
      matchEnd: matchEndHints(table),
      spectator: myTable === null && spectatorTable !== null && spectatorTable.matchId === table.matchId,
      // Индикатор за зрители — само участник в собствения си мач (зрителят не го вижда).
      spectatorViewers: myTable !== null && myTable.matchId === table.matchId && table.phase === 'in-progress' && spectatorViewers?.matchId === table.matchId ? spectatorViewers.viewers : [],
      spectatorViewersOpen,
      // Подаръци: на кого локалният участник може да подари сега (иконата) и
      // активните подаръци върху аватарите (виждат ги и зрителите).
      giftTargets: (snapshot?.matchId === table.matchId ? snapshot.seats : []).map((seat) => seat.playerId).filter(canSendGiftTo),
      giftOverlays: svaraGifts.overlaysFor(table.matchId),
    }
  }

  // Индикатор за зрители (като Белот/„Човече“): последният сървърен списък за
  // мача (svara_spectators). Звук само при реален преход 0 → ≥1 за вече
  // получен списък на същия мач — първият (пресен изглед/remount) е без звук.
  let spectatorViewers: { matchId: string; viewers: SvaraSpectatorViewer[] } | null = null
  let spectatorViewersOpen = false
  function setSpectatorViewersOpen(open: boolean): void {
    if (spectatorViewersOpen === open) return
    spectatorViewersOpen = open
    render()
  }

  function syncTableMotion(): void {
    const host = options.root.querySelector<HTMLElement>('[data-svara-scene-host]')
    const table = viewTable()
    if (!table || table.phase === 'lobby' || !snapshot || snapshot.matchId !== table.matchId || !host) { tableScene.reset(); exitChipFlight.reset(); return }
    const realNow = sharedServerClock.getServerNow()
    const serverNow = svaraVisualNow(realNow, snapshot, timing)
    const liveTiming = timing?.matchId === snapshot.matchId ? timing : null
    const tableInput = activeTableInput(table)
    tableScene.update(host, {
      snapshot, timing: liveTiming, serverNow, localProfileId: options.localProfileId, animations: true, table,
      resultVisual: computeSvaraResultVisualState(snapshot, liveTiming, serverNow),
      seatHuds: renderSvaraSceneSeatHuds(tableInput),
      statusHtml: renderSvaraSceneStatusHtml(tableInput),
      potTotal: svaraScenePotTotal(tableInput),
    })
    animateFoldBubbles(serverNow)
    // Етап 6 (R30): чиповете на напусналия към получателите — само представяне, най-много веднъж на напускане.
    exitChipFlight.sync(host, snapshot, liveTiming, realNow)
  }

  // Балончето „Бягам!“/„Времето изтече!“ — една WAAPI анимация спрямо
  // сървърния момент на отказа; обновяване на масата не я рестартира.
  function animateFoldBubbles(serverNow: number): void {
    for (const el of options.root.querySelectorAll<HTMLElement>('[data-svara-fold-bubble]')) {
      const start = el.dataset.svaraFoldStart ? Number(el.dataset.svaraFoldStart) : NaN
      if (el.dataset.svaraFoldAnimated || !Number.isFinite(start)) continue
      el.dataset.svaraFoldAnimated = '1'
      const total = SVARA_FOLD_BUBBLE_TOTAL_MS
      el.animate([{ opacity: 0, offset: 0 }, { opacity: 1, offset: 150 / total }, { opacity: 1, offset: (total - 250) / total }, { opacity: 0, offset: 1 }],
        { duration: total, delay: -(serverNow - start), fill: 'both' })
    }
  }

  // ── Обновяване по региони вместо пълно преизграждане ─────────────────────
  // Всеки регион (място, център, бар с действия, ...) се подменя САМО ако
  // неговият HTML се е променил. Слоят за движение и летящите „+N“ не са
  // рендирани региони и никога не се унищожават.
  const renderedRegionHtml = new Map<string, string>()
  let renderedShell: string | null = null
  function regionKey(el: Element, index: number): string {
    const data = (el as HTMLElement).dataset
    if (data.svaraSeatIndex !== undefined) return `seat:${data.svaraSeatIndex}`
    for (const name of ['svaraFelt', 'svaraFeltCenter', 'svaraAnteIndicator', 'svaraSpectatorViewers', 'svaraResultOverlay', 'svaraResultBanner', 'svaraDiagnostics', 'svaraActionBar', 'svaraDecisionMount', 'svaraTopBar', 'svaraSettingsMount', 'svaraExitConfirmMount'] as const) {
      if (data[name] !== undefined) return name
    }
    return `#${index}`
  }
  const isPersistentNode = (el: Element) => (el as HTMLElement).dataset.svaraSceneStage !== undefined || (el as HTMLElement).dataset.svaraBetFlash !== undefined
    || (el as HTMLElement).dataset.svaraTableNotice !== undefined
    // Етап 6: слоят с чиповете на напусналия (живее ~2 s в сукното; не е рендериран регион).
    || (el as HTMLElement).dataset.svaraExitChips !== undefined
    || (el as HTMLElement).dataset.svaraAnteFlash !== undefined
    // Подаръците на цял екран (прозорец, toast, полет, известие за блокиране) — закачени към масата, не са регион.
    || (el as HTMLElement).dataset.svaraGiftModalHost !== undefined || (el as HTMLElement).dataset.svaraGiftToast !== undefined
    || (el as HTMLElement).dataset.svaraGiftFlightLayer !== undefined || (el as HTMLElement).dataset.svaraGiftBlockPopup !== undefined
  function recordRegions(container: Element, path: string): void {
    ;[...container.children].filter((c) => !isPersistentNode(c)).forEach((child, i) => {
      const key = `${path}/${regionKey(child, i)}`
      if (regionKey(child, i) === 'svaraFelt') recordRegions(child, key)
      else renderedRegionHtml.set(key, child.outerHTML)
    })
  }
  function reconcileRegions(live: HTMLElement, next: HTMLElement, path: string): void {
    for (const attr of [...next.attributes]) if (live.getAttribute(attr.name) !== attr.value) live.setAttribute(attr.name, attr.value)
    const nextChildren = [...next.children]
    const liveChildren = [...live.children].filter((c) => !isPersistentNode(c))
    const nextKeys = nextChildren.map(regionKey)
    if (nextKeys.join('|') !== liveChildren.map(regionKey).join('|')) {
      const anchor = [...live.children].find(isPersistentNode) ?? null
      for (const child of liveChildren) child.remove()
      for (const child of nextChildren) live.insertBefore(child, anchor)
      recordRegions(live, path)
      return
    }
    nextChildren.forEach((child, i) => {
      const key = `${path}/${nextKeys[i]}`
      if (nextKeys[i] === 'svaraFelt') { reconcileRegions(liveChildren[i] as HTMLElement, child as HTMLElement, key); return }
      const html = child.outerHTML
      if (renderedRegionHtml.get(key) === html) return
      liveChildren[i]!.replaceWith(child)
      renderedRegionHtml.set(key, html)
    })
  }
  /** true — масата е обновена по региони; false — нужно е пълно рендиране. */
  function patchActiveTable(html: string): boolean {
    const template = document.createElement('template')
    template.innerHTML = html
    const section = template.content.firstElementChild
    const nextTable = template.content.querySelector<HTMLElement>('[data-svara-table]')
    const liveTable = options.root.querySelector<HTMLElement>('[data-svara-table]')
    if (!section || !nextTable) { renderedShell = null; renderedRegionHtml.clear(); return false }
    const shellClone = section.cloneNode(true) as HTMLElement
    shellClone.querySelector('[data-svara-table]')?.replaceChildren()
    const shell = shellClone.outerHTML
    if (!liveTable || renderedShell !== shell) {
      renderedShell = shell
      renderedRegionHtml.clear()
      return false
    }
    reconcileRegions(liveTable, nextTable, 'table')
    return true
  }

  function renderActiveTable(table: SvaraPublicTable): string {
    return renderSvaraActiveTable(activeTableInput(table))
  }

  // Задание §13 — floating "+N" над аватара, плавно смалява/избледнява към
  // баджа отдолу. Чисто презентационно — играе се ПОСЛЕ DOM вече отразява
  // новото състояние (badge текстът е актуален), само визуален flourish.
  function playBetFlash(seatIndex: number, amount: number): void {
    const mount = options.root.querySelector<HTMLElement>(`[data-svara-seat-index="${seatIndex}"] [data-svara-seat-flash-mount]`)
    if (!mount) return
    const el = document.createElement('div')
    el.dataset.svaraBetFlash = String(seatIndex)
    el.dataset.svaraBetScope = JSON.stringify([snapshot?.matchId, snapshot?.round?.roundId])
    el.textContent = `+${amount}`
    el.style.cssText = 'position:absolute;left:50%;top:4%;transform:translate(-50%,0);font-size:clamp(16px,5vw,26px);font-weight:900;color:#f4c95b;text-shadow:0 2px 6px rgba(0,0,0,.9);pointer-events:none;z-index:10;white-space:nowrap;'
    mount.appendChild(el)
    try {
      const animation = el.animate(
        [
          { transform: 'translate(-50%,0) scale(1.3)', opacity: 1, offset: 0 },
          { transform: 'translate(-50%,36px) scale(0.75)', opacity: 0, offset: 1 },
        ],
        { duration: 900, easing: 'ease-out', fill: 'forwards' },
      )
      animation.onfinish = () => el.remove()
      animation.oncancel = () => el.remove()
    } catch {
      // Браузър без Element.animate() поддръжка (изключително рядко) — просто
      // премахваме елемента веднага, без да чупим рендирането.
      el.remove()
    }
  }

  // Звукът на чиповете е в сцената, при КАЦАНЕТО им (svaraRealScene.ts:
  // betChipsWithLandingSound — играч → банка; payout — банка → спечелил).

  // Последното „Плати“, приключило наддаването направо в сравняване (виж
  // detectSvaraFinalCall): „+N“ и звукът както при всяко „Плати“; чиповете
  // ги пуска сцената (там е и редът спрямо обръщането на картите).
  let previousSnapshotForBets: SvaraMatchSnapshotMessage | null = null
  // Мачът, за който tracker-ите по-горе пазят видените действия. roundId се
  // повтаря във всеки мач (deal-1, deal-2, …) — без нулиране при НОВ мач в
  // същата страница началните действия се смятат за вече показани (без глас,
  // балонче, „+N“ и чипове). Нулира се само при реална смяна на matchId —
  // reconnect/resume и нова снимка на СЪЩИЯ мач запазват паметта (без повторение).
  let animationMatchId: string | null = null
  function resetAnimationMemoryOnMatchChange(matchId: string): void {
    if (animationMatchId === matchId) return
    if (animationMatchId !== null) {
      betAnimationTracker.reset()
      foldAnimationTracker.reset()
      lookAnimationTracker.reset()
      previousSnapshotForBets = null
    }
    animationMatchId = matchId
  }
  const finalCallsShown = new Set<string>()
  function flushFinalCall(): void {
    const prev = previousSnapshotForBets
    previousSnapshotForBets = snapshot
    // „Оставам на тъмно“ като последно действие (27.11.2026): без чипове — само обявата.
    const finalStay = detectSvaraFinalStayBlind(prev, snapshot)
    if (finalStay && snapshot && !finalCallsShown.has(`${snapshot.matchId}:${finalStay.roundId}`)) {
      finalCallsShown.add(`${snapshot.matchId}:${finalStay.roundId}`)
      const staySeat = snapshot.seats.find((s) => s.playerId === finalStay.playerId)
      if (staySeat) announceStayBlind(staySeat.seatIndex)
      return
    }
    const finalCall = detectSvaraFinalCall(prev, snapshot)
    if (!finalCall || !snapshot || finalCallsShown.has(`${snapshot.matchId}:${finalCall.roundId}`)) return
    finalCallsShown.add(`${snapshot.matchId}:${finalCall.roundId}`)
    const seat = snapshot.seats.find((s) => s.playerId === finalCall.playerId)
    if (seat) playBetFlash(seat.seatIndex, finalCall.added)
    if (seat && finalCall.allIn) announceAllIn(seat.seatIndex, finalCall.added)
    else if (seat && finalCall.call) announcePay(seat.seatIndex, finalCall.added)
  }

  // „Плати“ (call, без повишаване): гласът „Плащам!“, балончето „Плащам N“ и
  // „+N“ над банката (същото като при „Вдигам“) тръгват заедно; N е реално
  // внесеното с това действие. Вика се само за
  // нови действия (виж betAnimationTracker / finalCallsShown) — без повторение
  // при reconnect или дублиран snapshot.
  // Полът на профила на играча на това място (както в Белот: от сървърните
  // данни на профила, ботовете вкл.); без пол → мъжкият запис.
  function seatVoiceGender(seatIndex: number): PlayerGender | null {
    const playerId = snapshot?.seats.find((s) => s.seatIndex === seatIndex)?.playerId
    return playerId ? viewTable()?.players.find((p) => p.playerId === playerId)?.gender ?? null : null
  }

  function announcePay(seatIndex: number, added: number): void {
    tableScene.showSpeech(seatIndex, `Плащам ${formatAmount(added)}`)
    tableScene.showPotRaise(formatAmount(added))
    playSvaraPayVoice(seatVoiceGender(seatIndex))
  }

  // „Оставам на тъмно“ (27.11.2026): двойният тъмен залог вече е равен на
  // текущия — без нови чипове, без „+N“ и без чипове към банката.
  function announceStayBlind(seatIndex: number): void {
    tableScene.showSpeech(seatIndex, 'Оставам на тъмно')
  }

  // „Заложи“ или ×N при първо откриване на светло (виж isSvaraOpeningPay): гласът
  // „Залагам!“, балончето „Залагам N“ и „+N“ над банката; N = реално внесеното.
  function announceOpeningBet(seatIndex: number, added: number): void {
    tableScene.showSpeech(seatIndex, `Залагам ${formatAmount(added)}`)
    tableScene.showPotRaise(formatAmount(added))
    playSvaraBetVoice(seatVoiceGender(seatIndex))
  }

  // Реален Ол-ин (действието изразходва цялата наличност — сървърният флаг
  // allIn или бутонът Ол-ин): гласът „Ол-ин!“, балончето „ОЛ-ИН!“ и „+N“ над
  // банката (N = реално внесеното). С приоритет пред „Залагам“, „Вдигам“,
  // „Плащам“ и „Тъмни“ — вместо тях, не заедно с тях.
  function announceAllIn(seatIndex: number, added: number): void {
    tableScene.showSpeech(seatIndex, 'ОЛ-ИН!')
    tableScene.showPotRaise(formatAmount(added))
    playSvaraAllInVoice(seatVoiceGender(seatIndex))
  }

  // Повишаване (обикновен залог над текущия, вкл. ×5/×10/×20/×50, но не
  // първото откриване на светло — то е „Залагам“): гласът
  // „Вдигам!“, балончето „Вдигам +N“ и „+N“ над банката тръгват заедно.
  // N = увеличението на текущия залог (новото ниво минус предишното), не
  // внесената сума. Видовете повишаване — виж svaraRaiseAmount (обикновен
  // залог, Ол-ин и на тъмно над текущия залог); „Плати“ (call) не е.
  //
  // Залог на тъмно (blind-bet или Ол-ин без поглеждане) — вместо „Вдигам“: гласът „Тъмни!“ и балончето
  // „Тъмни N“ (N = реално внесеното с действието), а „+N“ над банката само
  // ако реално вдига текущия залог — също с реално внесеното (svaraBlindPotRaiseAmount),
  // не с увеличението в „светла“ стойност (тъмният се брои двойно само за изравняването).
  function announceRaiseIfAny(seatIndex: number, entry: SvaraNewBetEntry): void {
    const amount = svaraRaiseAmount(entry)
    // Ол-ин без поглеждане: сървърът го записва с blind: true (само тогава).
    if (entry.kind === 'blind-bet' || (entry.kind === 'all-in' && entry.blind)) {
      tableScene.showSpeech(seatIndex, `Тъмни ${formatAmount(entry.added)}`)
      const potRaise = svaraBlindPotRaiseAmount(entry)
      if (potRaise !== null) tableScene.showPotRaise(formatAmount(potRaise))
      playSvaraBlindVoice(seatVoiceGender(seatIndex))
      return
    }
    if (amount === null) return
    const raise = formatAmount(amount)
    tableScene.showSpeech(seatIndex, `Вдигам +${raise}`)
    tableScene.showPotRaise(raise)
    playSvaraRaiseVoice(seatVoiceGender(seatIndex))
  }

  function flushBetAnimations(): void {
    if (snapshot) { preloadSvaraPayVoice(); preloadSvaraFoldVoice(); preloadSvaraLookVoice() }
    flushFinalCall()
    const round = snapshot?.round ?? null
    const newEntries = betAnimationTracker.detectNewEntries(round)
    if (newEntries.length === 0 || !snapshot) return
    for (const entry of newEntries) {
      const seat = snapshot.seats.find((s) => s.playerId === entry.playerId)
      if (entry.kind === 'stay-blind') { if (seat) announceStayBlind(seat.seatIndex); continue }
      if (seat) playBetFlash(seat.seatIndex, entry.added)
      if (seat && (entry.allIn || entry.kind === 'all-in')) { announceAllIn(seat.seatIndex, entry.added); continue }
      if (seat && entry.kind === 'call') announcePay(seat.seatIndex, entry.added)
      if (seat) announceRaiseIfAny(seat.seatIndex, entry)
      // Първо откриване на светло („Заложи“ или ×N при текущ залог 0): не е
      // „Вдигам“ и не е „Плащам“ — балонче „Залагам N“, „+N“ и глас „Залагам!“.
      if (seat && isSvaraOpeningPay(entry)) announceOpeningBet(seat.seatIndex, entry.added)
    }
    tableScene.onBets(newEntries.filter((entry) => entry.added > 0).flatMap((entry) => {
      const seat = snapshot?.seats.find((s) => s.playerId === entry.playerId)
      return seat ? [{ seatIndex: seat.seatIndex, added: entry.added }] : []
    }))
    syncTableMotion()
  }

  // Задание §9/§10/§11/§13/§14 — открива РЕАЛНО нови (неанимирани досега)
  // откази/поглеждания спрямо последния snapshot и стартира съответния
  // ефект, анкетиран към сървърното "сега" в момента на откриване. Baseline
  // при първо виждане на даден roundId (reconnect/remount) никога не
  // анимира тук — виж самите tracker файлове. Гласът „Бягам!“ се пуска
  // ТОЧНО за доброволните откази, никога за forced-fold (задание §13).
  // Доброволно „Бягам“: гласът „Бягам!“ и балончето „Бягам!“ (балончето от
  // Белот, като при „Плащам“/„Вдигам“) тръгват заедно; без „+N“ над банката.
  // Само за нови откази — без повторение при reconnect/дублиран snapshot.
  const finalFoldsShown = new Set<string>()
  // „Виж“ на всеки играч — по изричното сървърно събитие 'svara_player_looked'
  // (праща се само след успешна команда look, след snapshot-а със същата
  // revision; не се повтаря при reconnect). Гласът „Поглеждам!“ и балончето
  // „Поглеждам!“ тръгват заедно; без „+N“. Обръщането на картите не се пипа.
  const looksShown = new Set<string>()
  function announceLook(event: SvaraPlayerLookedMessage): void {
    if (!snapshot || snapshot.matchId !== event.matchId || event.revision < snapshot.revision) return
    const key = `${event.matchId}:${event.revision}:${event.playerId}`
    if (looksShown.has(key)) return
    looksShown.add(key)
    const seat = snapshot.seats.find((s) => s.playerId === event.playerId)
    if (!seat) return
    tableScene.showSpeech(seat.seatIndex, 'Поглеждам!')
    playSvaraLookVoice(seatVoiceGender(seat.seatIndex))
  }
  function announceFold(seatIndex: number): void {
    tableScene.showSpeech(seatIndex, 'Бягам!')
    playSvaraFoldVoice(seatVoiceGender(seatIndex))
  }

  function flushFoldAndLookAnimations(): void {
    if (!snapshot) return
    const round = snapshot.round
    const newFolds = foldAnimationTracker.detectNewFolds(round)
    if (newFolds.length > 0) {
      const nowServer = sharedServerClock.getServerNow()
      for (const fold of newFolds) {
        const seat = snapshot.seats.find((s) => s.playerId === fold.playerId)
        if (!seat) continue
        activeFoldEffects.push({ seatIndex: seat.seatIndex, voluntary: fold.voluntary, startedAtServerMs: nowServer })
        if (fold.voluntary) announceFold(seat.seatIndex)
      }
    }
    // Последното „Бягам“ (наддаването приключва направо в „Покажи/Скрий“ или
    // сравняване). previousSnapshotForBets все още е предишният snapshot —
    // обновява се след това във flushFinalCall (виж setSnapshot).
    const finalFold = detectSvaraFinalFold(previousSnapshotForBets, snapshot)
    if (finalFold && !finalFoldsShown.has(`${snapshot.matchId}:${finalFold.roundId}`)) {
      finalFoldsShown.add(`${snapshot.matchId}:${finalFold.roundId}`)
      const seat = snapshot.seats.find((s) => s.playerId === finalFold.playerId)
      if (seat) announceFold(seat.seatIndex)
    }
    const newLook = lookAnimationTracker.detectNewLook(round?.roundId ?? null, snapshot.you.looked)
    if (newLook) { activeLookEffectStartedAtServerMs = sharedServerClock.getServerNow(); tableScene.onLook() }
    if (newFolds.length > 0 || newLook) render()
  }

  // „Създай игра“ — общата форма „Нова маса“ (Етап 4, src/app/tables/tableCreateForm.ts),
  // общa със „Не се сърди човече“; светъл мобилен и тъмен десктоп вариант. Диалогът
  // се мести в document.body (извън рамката), затова шрифтът е зададен изрично.
  function createFormConfig(dark: boolean): TableCreateFormConfig | null {
    const entry = creationOptions?.entries.find((option) => option.entryFee === createDraft.entry)
    if (!entry || !creationOptions) return null
    return {
      formAttribute: 'data-svara-create-form="1"',
      theme: dark ? 'dark' : 'light',
      fieldNames: SVARA_CREATE_FIELDS,
      playerCounts: SVARA_PLAYER_COUNTS,
      iconUrl: '/assets/lobby-mobile/icons/icon-private-tables-svara.webp',
      draft: createDraft,
      // Входовете и наградите (prizeByCapacity) са сървърните; „Свара“ не прилага ниво при създаване.
      entries: creationOptions.entries.map((option) => ({ value: option.entryFee, prizeByPlayerCount: { 2: option.prizeByCapacity?.[2] ?? null, 3: option.prizeByCapacity?.[3] ?? null, 4: option.prizeByCapacity?.[4] ?? null } })),
      balance: options.getBalance?.() ?? null,
      level: null,
      entryPicker,
      infoHtml: `<div class="mcf-info" aria-live="polite">
        <div data-svara-create-chips="1">Получаваш: ${formatAmount(entry.startingChips)} виртуални чипа</div>
        <div data-svara-create-ante="1">Анте за раздаване: ${formatAmount(entry.entryChips)} чипа</div>
      </div>`,
      voice: !voiceVisible ? 'hidden' : voiceCanCreate ? 'available' : 'vip-required',
      pending: dialogState.pending === true,
      errorText: dialogState.errorText ?? null,
      submitLabel: 'Създай маса',
      submitClass: dark ? '' : LIGHT_PRIMARY_CLASS,
    }
  }

  function renderCreateModal(): string {
    ensureMobileCreateFormStyles()
    const dark = !light
    const config = createFormConfig(dark)
    const rendered = config ? renderTableCreateForm(config) : null
    // Затварянето е бутонът × в заглавието (същият data-svara-create-close).
    const header = `<div>${renderMobileCreateHeader('Нова маса', 'data-svara-create-close="1"', 'svara-create-title')}</div>`
    const content = rendered ? `${header}${rendered.formHtml}${rendered.pickerScreenHtml}` : `${header}<p role="status" class="mcf-message">${creationLoading ? 'Зареждане на настройките…' : 'Настройките за създаване не са достъпни. Опитай отново.'}</p>
      ${creationLoading ? '' : `<div class="mcf-actions"><button type="button" data-svara-create-retry="1" class="mcf-secondary">Опитай отново</button></div>`}`
    const pickerAttributes = rendered ? mobileEntryPickerCardAttributes(entryPicker.open) : ''
    if (!dark) {
      return `<dialog data-svara-create-backdrop="1" aria-labelledby="svara-create-title" style="position:fixed;inset:0;margin:0;border:0;width:100vw;height:100dvh;max-width:none;max-height:none;box-sizing:border-box;background:rgba(30,14,78,0.55);color:#1C1442;font-family:${LIGHT_FONT_FAMILY};font-size:16px;display:grid;place-items:center;padding:max(12px,env(safe-area-inset-top)) 12px max(12px,env(safe-area-inset-bottom));"><div data-svara-create-panel="1" ${pickerAttributes} style="${MOBILE_CREATE_CARD_STYLE}width:min(100%,400px);min-width:0;">${content}</div></dialog>`
    }
    // Диалогът е в document.body — извън zoom-а на десктоп лобито. Същият мащаб
    // (--lobby-scale) като „Нова маса“ на Белот/Човече; височината се дели на него.
    const scale = desktopLobbyScale()
    return `<dialog data-svara-create-backdrop="1" aria-labelledby="svara-create-title" style="position:fixed;inset:0;margin:0;border:0;width:100vw;height:100dvh;max-width:none;max-height:none;box-sizing:border-box;background:rgba(4,2,10,0.74);color:#F3EEFF;font-family:Arial,sans-serif;font-size:16px;display:grid;place-items:center;padding:24px;"><div data-svara-create-panel="1" ${DESKTOP_CREATE_THEME_ATTRIBUTE} ${pickerAttributes} style="${DESKTOP_CREATE_CARD_STYLE}min-width:0;zoom:${scale};max-height:calc((100dvh - 48px) / ${scale});">${content}</div></dialog>`
  }

  function desktopLobbyScale(): number {
    try {
      const value = Number.parseFloat(getComputedStyle(options.root).getPropertyValue('--lobby-scale'))
      return Number.isFinite(value) && value > 0.3 && value <= 2 ? value : 1
    } catch { return 1 }
  }

  /** Етап 6: общите правила за гласовия чат (Белот) — видимост и право за създаване. */
  async function loadVoiceVisibility(): Promise<void> {
    if (!options.loadVoiceCreateOption) return
    let visible = false
    let canCreate = false
    try {
      const option = await options.loadVoiceCreateOption()
      visible = option?.visible === true
      canCreate = visible && option?.canCreate === true
    } catch { visible = false; canCreate = false }
    if ((visible === voiceVisible && canCreate === voiceCanCreate) || !createOpen) { voiceVisible = visible; voiceCanCreate = canCreate; return }
    voiceVisible = visible
    voiceCanCreate = canCreate
    // Без право — изборът не се изпраща (сървърът пак би отказал).
    if (!canCreate && createDraft.voiceEnabled) dialogState.draft = createDraft = { ...createDraft, voiceEnabled: false }
    render()
  }

  async function loadCreationOptions(): Promise<void> {
    const request = ++creationRequest
    creationLoading = true
    creationOptions = null
    dialogState.options = null
    render()
    const result = await fetchSvaraTableCreationOptions(options.apiBaseUrl ?? '')
    if (request !== creationRequest || !createOpen) return
    creationOptions = result
    dialogState.options = result
    // Етап 4В: входовете са от сървъра (админ може да изключи 5 000) — ако
    // избраният го няма, се избира първият разрешен, без твърдо зададен списък.
    if (result && result.entries.length > 0 && !result.entries.some((entry) => entry.entryFee === createDraft.entry)) {
      dialogState.draft = createDraft = { ...createDraft, entry: result.entries[0]!.entryFee }
    }
    creationLoading = false
    render()
  }

  // Слушателите се закачат веднъж на елемент (обновяването по региони пази
  // непроменените елементи — без двойни команди).
  const boundListeners = new WeakMap<Element, Set<string>>()
  function on(el: Element | null | undefined, type: string, listener: (event: Event) => void): void {
    if (!el) return
    const types = boundListeners.get(el) ?? new Set<string>()
    if (types.has(type)) return
    types.add(type)
    boundListeners.set(el, types)
    el.addEventListener(type, listener)
  }

  function wire(): void {
    // Етап 5: отброяването на срока за изчакване (абсолютен сървърен момент) и поканите.
    disposeWaitingCountdown()
    disposeWaitingCountdown = myTable?.phase === 'lobby' ? bindTableWaitingCountdown(options.root, () => sharedServerClock.getServerNow()) : () => {}
    options.tableInvites?.sync(myTable && myTable.phase === 'lobby' ? waitingInviteTable(myTable) : null)
    const createDialog = createDialogElement
    if (createDialog) {
      if (!createDialog.open) createDialog.showModal()
      on(createDialog, 'cancel', (event) => {
        event.preventDefault()
        closeCreateDialog()
        render()
      })
    }
    options.root.querySelectorAll<HTMLElement>('[data-svara-lifecycle-tab]').forEach((el) => on(el, 'click', () => {
      const tab = el.dataset.svaraLifecycleTab
      if ((tab === 'waiting' || tab === 'playing' || tab === 'finished') && tab !== lifecycleTab) { lifecycleTab = tab; render() }
    }))
    on(options.root.querySelector('[data-svara-create-open]'), 'click', () => {
      dialogState.open = createOpen = true
      dialogState.draft = createDraft = createDefaultTableCreateDraft(2, 5000)
      setCreatePending(false)
      entryPicker = { open: false, pending: null }
      void loadCreationOptions()
      void loadVoiceVisibility()
    })
    on(createDialog?.querySelector('[data-svara-create-retry]'), 'click', () => { void loadCreationOptions() })
    on(createDialog?.querySelector('[data-svara-create-close]'), 'click', () => { closeCreateDialog(); render() })
    options.root.querySelectorAll<HTMLElement>('[data-svara-seat-join]').forEach((el) => on(el, 'click', () => {
      const raw = el.dataset.svaraSeatJoin ?? ''
      const separator = raw.lastIndexOf(':')
      const matchId = raw.slice(0, separator)
      const seat = Number(raw.slice(separator + 1))
      if (!matchId || !Number.isSafeInteger(seat) || seat < 0 || seat > 3 || joinPendingMatchId || myTable) return
      joinPendingMatchId = matchId
      message = ''
      render()
      options.onJoin(matchId, seat)
    }))
    // Активна маса: иконата за изход първо иска потвърждение; в чакалнята
    // („Напусни“) напускането е веднага, както досега.
    on(options.root.querySelector('[data-svara-table-leave]'), 'click', () => {
      // Наблюдение („Гледай“): иконата за изход е „Назад“ (без потвърждение — зрителят не участва).
      if (myTable === null && spectatorTable !== null) { stopWatching(); return }
      if (myTable && myTable.phase !== 'lobby') { if (!leavePending) { settingsOpen = false; setExitConfirmOpen(true) } } else requestExit()
    })
    on(options.root.querySelector('[data-svara-exit-cancel]'), 'click', () => { if (!leavePending) setExitConfirmOpen(false) })
    on(options.root.querySelector('[data-svara-exit-confirm-backdrop]'), 'click', (event) => {
      if (event.target === event.currentTarget && !leavePending) setExitConfirmOpen(false)
    })
    // „Напусни“ — съществуващата логика; requestExit() пази от двойно изпращане (leavePending).
    on(options.root.querySelector('[data-svara-exit-confirm]'), 'click', () => requestExit())
    // Бутонът „Изход“ в банера на приключил/прекратен мач — същото leave_svara_table.
    on(options.root.querySelector('[data-svara-result-exit]'), 'click', () => requestExit())
    on(options.root.querySelector('[data-svara-table-start]'), 'click', () => {
      // Етап 5: една заявка до отговора на сървъра (сървърът проверява създателя и местата).
      if (!myTable || myTable.phase !== 'lobby' || startPending) return
      setStartPending(true)
      render()
      options.onStart(myTable.matchId)
    })
    on(options.root.querySelector('[data-table-waiting-invite-open]'), 'click', () => {
      if (!myTable || !options.tableInvites) return
      const invite = waitingInviteTable(myTable)
      if (invite.available) options.tableInvites.open(invite)
    })
    // „Изчакай в лоби“ / „ВЛЕЗ“ — чиста клиентска навигация между чакалнята и списъка: нищо не се изпраща,
    // мястото, входът и участието на сървъра не се променят (нова маса, второ участие и ново удържане няма).
    on(options.root.querySelector('[data-svara-wait-in-lobby]'), 'click', () => {
      if (!myTable || myTable.phase !== 'lobby' || !ownTableOpen) return
      ownTableOpen = false
      render()
    })
    options.root.querySelectorAll<HTMLElement>('[data-svara-own-table-enter]').forEach((el) => on(el, 'click', () => {
      if (!myTable || myTable.phase !== 'lobby' || el.dataset.svaraOwnTableEnter !== myTable.matchId) return
      ownTableOpen = true
      render()
    }))
    // Отстраняване на играч (само създателят вижда бутона; сървърът проверява правото, режима и фазата).
    options.root.querySelectorAll<HTMLElement>('[data-svara-remove-player]').forEach((el) => on(el, 'click', (event) => {
      event.stopPropagation()
      const targetProfileId = el.dataset.svaraRemovePlayer ?? ''
      if (!targetProfileId || !myTable || myTable.phase !== 'lobby' || removePendingProfileIds.has(targetProfileId) || !options.onRemovePlayer) return
      if (myTable.creatorId !== options.localProfileId || targetProfileId === options.localProfileId) return
      removePendingProfileIds.add(targetProfileId)
      message = ''
      render()
      options.onRemovePlayer(myTable.matchId, targetProfileId)
    }))
    on(options.root.querySelector('[data-svara-table-refresh]'), 'click', () => { if (myTable) options.onRequestTableState(myTable.matchId) })
    on(options.root.querySelector('[data-svara-spectator-back]'), 'click', () => stopWatching())
    options.root.querySelectorAll<HTMLElement>('[data-svara-watch-match]').forEach((el) => on(el, 'click', () => {
      const matchId = el.dataset.svaraWatchMatch ?? ''
      if (!matchId || myTable !== null || watchPendingMatchId !== null || !options.onWatch) return
      watchPendingMatchId = matchId
      message = ''
      render()
      void Promise.resolve(options.onWatch(matchId)).then((sent) => {
        // „Гледай“ без VIP: прозорецът е отворен, заявка няма — бутонът се освобождава.
        if (sent === false && watchPendingMatchId === matchId && spectatorTable === null) { watchPendingMatchId = null; render() }
      }).catch(() => { if (watchPendingMatchId === matchId && spectatorTable === null) { watchPendingMatchId = null; render() } })
    }))
    options.root.querySelectorAll<HTMLElement>('[data-svara-profile-id]').forEach((element) => on(element, 'click', () => {
      const player = viewTable()?.players.find((participant) => participant.playerId === element.dataset.svaraProfileId)
      if (player && !player.isBot) options.onOpenProfile?.(player.playerId, player.displayName ?? null) // ВРЕМЕННО: ботовете нямат профил
    }))
    const createForm = createDialog?.querySelector<HTMLFormElement>('[data-svara-create-form]')
    bindMobileEntryPicker(createDialog?.querySelector<HTMLElement>('[data-svara-create-panel][data-entry-picker-card]') ?? null, { onStateChange: (next) => { entryPicker = next } })
    if (createForm) on(createForm, 'change', () => {
      dialogState.draft = createDraft = readTableCreateDraft(createForm, SVARA_CREATE_FIELDS, createDraft)
      const entry = creationOptions?.entries.find((option) => option.entryFee === createDraft.entry)
      if (!entry) return
      const chips = createForm.querySelector('[data-svara-create-chips]')
      const ante = createForm.querySelector('[data-svara-create-ante]')
      if (chips) chips.textContent = `Получаваш: ${formatAmount(entry.startingChips)} виртуални чипа`
      if (ante) ante.textContent = `Анте за раздаване: ${formatAmount(entry.entryChips)} чипа`
    })
    if (createForm) on(createForm, 'submit', (event) => {
      event.preventDefault()
      // Етап 4: една заявка до отговора на сървъра (бързо двойно натискане не създава втора).
      if (dialogState.pending) return
      const values = readTableCreateForm(event.currentTarget as HTMLFormElement, { fieldNames: SVARA_CREATE_FIELDS, playerCounts: SVARA_PLAYER_COUNTS, entries: creationOptions?.entries.map((entry) => ({ value: entry.entryFee, prizeByPlayerCount: {} })) ?? [] })
      if (!values || (values.playerCount !== 2 && values.playerCount !== 3 && values.playerCount !== 4)) return
      dialogState.draft = createDraft = values
      setCreatePending(true)
      // Прозорецът остава отворен до отговора: успех → собствената маса (setMyTable), отказ → съобщение във формата.
      options.onCreate(values.playerCount, values.entry, values.manualStart ? 'manual' : 'auto', { locked: values.locked, waitMinutes: values.waitMinutes, turnSeconds: values.turnSeconds,
        ...(voiceVisible && voiceCanCreate && values.voiceEnabled ? { voiceEnabled: true } : {}) })
      render()
    })
    on(createDialog?.querySelector('[data-table-create-voice="vip-required"]'), 'click', () => {
      closeCreateDialog()
      render()
      options.onGetVip?.()
    })
    tableElementRef = options.root.querySelector<HTMLElement>('[data-svara-table="1"]')
    on(options.root.querySelector('[data-svara-fullscreen-toggle]'), 'click', () => { void toggleFullscreen() })
    on(options.root.querySelector('[data-svara-settings-toggle]'), 'click', () => setSettingsOpen(!settingsOpen))
    on(options.root.querySelector('[data-svara-settings-close]'), 'click', () => setSettingsOpen(false))
    on(options.root.querySelector('[data-svara-settings-backdrop]'), 'click', () => setSettingsOpen(false))
    // Етап 6 (R11): „Върни се в играта“ — единственият начин ботът да отстъпи управлението (идемпотентна команда).
    on(options.root.querySelector('[data-svara-bot-return]'), 'click', () => submitParticipantCommand({ type: 'request-return' }))
    on(options.root.querySelector('[data-svara-spectator-viewers-toggle]'), 'click', () => setSpectatorViewersOpen(!spectatorViewersOpen))
    on(options.root.querySelector('[data-svara-spectator-viewers-backdrop]'), 'click', () => setSpectatorViewersOpen(false))
    // Общата настройка „Звуци в играта“ (запазва се в gameSoundSettings.ts;
    // изключването спира и вече звучащите игрови звуци).
    on(options.root.querySelector('[data-svara-sounds-toggle]'), 'click', () => { setGameSoundsEnabled(!isGameSoundsEnabled()); render() })
    options.root.querySelectorAll<HTMLElement>('[data-svara-action-button]').forEach((el) => on(el, 'click', () => {
      const kind = el.dataset.svaraActionButton
      if (kind === 'request-return') { submitParticipantCommand({ type: 'request-return' }); return }
      const button = deriveSvaraActionButtons(snapshot?.you.betting ?? null, snapshot?.you.looked ?? false).find((b) => b.kind === kind)
      if (button && !button.disabled) submitParticipantCommand(button.command)
    }))
  }

  // Задание §15 — само ЕДНА команда в движение, защитена с commandId/
  // expectedRevision; никога не намаляваме локален баланс/успех оптимистично.
  function submitParticipantCommand(command: SvaraParticipantCommand, decisionKey?: string): void {
    if (actionPending || myTable === null || snapshot === null) return
    const commandId = crypto.randomUUID()
    actionPending = true
    pendingActionCommandId = commandId
    pendingCommandEpoch = options.getConnectionEpoch?.() ?? 0
    if (decisionKey) pendingDecision = { key: decisionKey, commandId }
    render()
    // Етап 6: идентичността на възможността от същия snapshot (само новите правила) — сървърът я ползва само за закъсняла команда.
    const context = snapshot.you.commandContext ?? undefined
    options.onSubmitCommand(myTable.matchId, commandId, snapshot.revision, command, context)
  }

  // Етап 2Б.3.7.3, задание §13 — бутонът само отразява/предизвиква реалния
  // browser Fullscreen API; НЕ опитва принудително fullscreen при зареждане,
  // само вследствие на explicit click. Отказ/липса на поддръжка се поглъща
  // тихо (напр. браузър без permission) — бутонът просто остава в same state.
  async function toggleFullscreen(): Promise<void> {
    if (!fullscreenSupported || !tableElementRef) return
    try {
      if (document.fullscreenElement === tableElementRef) {
        await document.exitFullscreen()
      } else {
        await tableElementRef.requestFullscreen()
      }
    } catch {
      // Отказан/неподдържан достъп — без промяна, без throw нагоре.
    }
  }

  function handleFullscreenChange(): void {
    const next = document.fullscreenElement === tableElementRef && tableElementRef !== null
    if (next !== isFullscreen) {
      isFullscreen = next
      render()
    }
  }
  if (fullscreenSupported) document.addEventListener('fullscreenchange', handleFullscreenChange)
  // Escape затваря потвърждението за напускане (освен докато напускането тече).
  function handleExitConfirmKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && exitConfirmOpen && !leavePending) setExitConfirmOpen(false)
  }
  document.addEventListener('keydown', handleExitConfirmKeydown)

  function requestExit(): void {
    if (leavePending || myTable === null) return
    leavePending = true
    message = ''
    render()
    options.onLeave(myTable.matchId)
  }

  render()
  if (createOpen && !creationOptions) void loadCreationOptions()
  options.onRefresh()
  return {
    // Автоматично разпознаване на собствена маса от общия списък — покрива
    // restore след reconnect/page reload: сървърът праща svara_tables_list
    // (вкл. in-progress маси, виж publicTables() филтъра) при всяко mount,
    // а тук откриваме дали локалният профил вече е участник, без да чакаме
    // отделен join-success/table_updated event, който reload-ът е пропуснал.
    setTables(next: SvaraPublicTable[], finished?: SvaraFinishedMatch[]) {
      tables = next
      if (finished) finishedMatches = finished
      if (myTable === null) {
        const owned = next.find((table) => table.players.some((p) => p.playerId === options.localProfileId && p.status !== 'exited'))
        if (owned) {
          // Списъкът може да изпревари svara_table_updated след създаване/сядане по моя заявка.
          ownTableOpen = shouldOpenOwnTable(owned)
          myTable = owned
          leavePending = false
          joinPendingMatchId = null
          // Формата (напр. отворена от "Създай игра" в основното лоби) не важи при собствена маса.
          if (createOpen) closeCreateDialog()
          if (owned.phase !== 'lobby') options.onRequestTableState(owned.matchId)
        }
      }
      render()
    },
    /** myTable===null напуска локално (lobby list); иначе актуализира текущата маса (lobby или активна фаза). */
    setMyTable(table: SvaraPublicTable | null, ack: { explicit?: boolean } = {}) {
      if (table?.matchId !== myTable?.matchId) { settingsOpen = false; exitConfirmOpen = false; stopResync() }
      // Нова маса (успешно създаване) или сядане по моя заявка → чакалнята се отваря; иначе (обновяване на
      // същата маса, възстановяване) изгледът не се променя. Без маса → списъкът.
      if (table === null) ownTableOpen = false
      else if (table.matchId !== myTable?.matchId) ownTableOpen = shouldOpenOwnTable(table, ack.explicit === true)
      if (table === null || table.phase !== 'lobby') removePendingProfileIds.clear()
      else for (const pendingId of [...removePendingProfileIds]) if (!table.players.some((player) => player.playerId === pendingId && player.status !== 'exited')) removePendingProfileIds.delete(pendingId)
      // Етап 4: успешно създаване (или сядане) — формата се затваря; навигацията е досегашната (собствената маса).
      if (table !== null && createOpen) closeCreateDialog()
      // Собствена маса → наблюдението приключва (никога двата изгледа заедно).
      if (table !== null && (spectatorTable !== null || watchPendingMatchId !== null)) {
        const watched = spectatorTable?.matchId ?? watchPendingMatchId
        spectatorTable = null
        watchPendingMatchId = null
        if (watched) options.onUnwatch?.(watched)
      }
      myTable = table
      if (table === null || table.phase !== 'lobby') setStartPending(false)
      if (table !== null) invitedTableId = null
      if (table === null) { snapshot = null; timing = null; pendingDecision = null; actionPending = false; pendingActionCommandId = null }
      leavePending = false
      joinPendingMatchId = null
      render()
    },
    setSnapshot(next: SvaraMatchSnapshotMessage | null) {
      if (next) resetAnimationMemoryOnMatchChange(next.matchId)
      snapshot = next
      if (pendingDecision) {
        const round = next?.round
        const resolved = !next || !round || pendingDecision.key !== JSON.stringify([next.matchId, round.roundId, round.kind === 'svara-joining' ? 'joining' : 'reveal'])
          || (round.kind === 'svara-joining' ? next.you.svaraDecision !== 'undecided' || round.closed
            : round.kind !== 'reveal-choice' || round.decision !== 'pending')
        if (resolved) { pendingDecision = null; actionPending = false; pendingActionCommandId = null; message = '' }
      }
      render()
      flushFoldAndLookAnimations()
      flushBetAnimations()
      flushAnteChange()
    },
    setTiming(next: SvaraMatchTimingMessage | null) { timing = next; render() },
    // ── Наблюдение („Гледай“) ──
    /** Актуализация от сървъра за наблюдаваната маса (само без собствена маса). */
    setSpectatorUpdate(table: SvaraPublicTable, next: SvaraSpectatorSnapshot) {
      if (myTable !== null) { options.onUnwatch?.(table.matchId); return }
      if (spectatorTable === null && watchPendingMatchId !== table.matchId) { options.onUnwatch?.(table.matchId); return }
      if (spectatorTable === null) { settingsOpen = false; exitConfirmOpen = false; message = '' }
      watchPendingMatchId = null
      spectatorTable = table
      resetAnimationMemoryOnMatchChange(table.matchId)
      snapshot = spectatorViewSnapshot(next)
      render()
      flushFoldAndLookAnimations()
      flushBetAnimations()
      flushAnteChange()
    },
    setSpectatorTiming(next: SvaraMatchTimingMessage) {
      if (myTable !== null || spectatorTable?.matchId !== next.matchId) return
      timing = next
      render()
    },
    /** Сървърът прекрати наблюдението (край на мача, липсващ мач, отпаднало право или „Назад“). */
    endSpectating(matchId: string, reason: 'finished' | 'unavailable' | 'forbidden' | 'vip_required' | 'left') {
      if (spectatorTable?.matchId !== matchId && watchPendingMatchId !== matchId) return
      spectatorTable = null
      watchPendingMatchId = null
      if (myTable === null) { snapshot = null; timing = null }
      message = reason === 'finished' ? 'Мачът приключи.'
        : reason === 'unavailable' ? 'Масата вече не е налична за наблюдение.'
          : reason === 'forbidden' ? 'Наблюдението не е разрешено.'
            : reason === 'vip_required' ? 'Наблюдението е прекратено — нужен е активен VIP.' : ''
      render()
    },
    getSpectatingMatchId(): string | null { return spectatorTable?.matchId ?? watchPendingMatchId },
    /**
     * Принудителен remount (несвързан пълен render на лобито изтрива DOM-а на
     * Свара) по време на гледане: абонаментът на сървъра НЕ е прекратен
     * (destroy с keepSpectating) — новият екземпляр продължава да приема
     * svara_spectator_update за същия мач, вместо да се върне в списъка.
     */
    resumeSpectating(matchId: string) {
      if (myTable !== null || spectatorTable !== null) return
      watchPendingMatchId = matchId
      render()
    },
    /**
     * Back по време на собствен започнал/приключил мач (игровата рамка): СЪЩОТО
     * потвърждение като от иконата за изход — нищо не се изпраща без изричното
     * „Напусни“. true — потвърждението е показано (или вече е отворено / напускането
     * тече); false — няма активна собствена маса (обичайната навигация).
     */
    openExitConfirm(): boolean {
      if (myTable === null || myTable.phase === 'lobby') return false
      if (leavePending || exitConfirmOpen) return true
      settingsOpen = false
      setExitConfirmOpen(true)
      return true
    },
    // ── Подаръци в играта (svara_gift_sent / svara_active_gifts / svara_gift_send_result) ──
    applyGiftSent(matchId: string, gift: SvaraActiveGift) { svaraGifts.applySent(matchId, gift) },
    setActiveGifts(matchId: string, gifts: readonly SvaraActiveGift[]) { svaraGifts.setActive(matchId, gifts) },
    applyGiftSendResult(message: SvaraGiftSendResultMessage) { svaraGifts.handleSendResult(message) },
    /** Общ отказ на чакащ подарък (svara_lobby_error със същия requestId) — true, ако е бил за него. */
    failPendingGift(requestId: string, text: string): boolean { return svaraGifts.failPending(requestId, text) },
    /** Кой гледа мача (svara_spectators) — само за индикатора при участника. */
    setSpectatorViewers(matchId: string, viewers: SvaraSpectatorViewer[]) {
      const previous = spectatorViewers?.matchId === matchId ? spectatorViewers.viewers : null
      spectatorViewers = { matchId, viewers: viewers.map((viewer) => ({ profileId: viewer.profileId, displayName: viewer.displayName })) }
      if (viewers.length === 0) spectatorViewersOpen = false
      // Звук при появата на иконата (като Белот/„Човече“): реален преход 0 → ≥1.
      if (previous !== null && previous.length === 0 && viewers.length > 0 && myTable?.matchId === matchId) {
        playSvaraSound(SVARA_SPECTATOR_VIEWER_APPEARS_SOUND_SRC)
      }
      render()
    },
    // Отказана lobby заявка (вкл. напускане) освобождава бутоните — иначе
    // „Изход“ остава завинаги неактивен („…“) до следващо обновяване на масата,
    // което при приключил мач никога не идва.
    showMessage(next: string) {
      joinPendingMatchId = null
      removePendingProfileIds.clear() // отказ на отстраняване (или друга грешка) освобождава бутоните
      // Отказ на „Гледай“ (напр. без право/мачът приключи) освобождава бутона.
      if (spectatorTable === null) watchPendingMatchId = null
      leavePending = false
      setStartPending(false)
      // Етап 4: отказ на чакащата заявка за създаване — съобщението е във формата.
      // Празен текст (напр. прозорецът „Зареди“ при недостатъчен баланс) затваря формата.
      if (createOpen && dialogState.pending) {
        if (next === '') closeCreateDialog()
        else { setCreatePending(false, next); render(); return }
      }
      message = next
      noticeText = ''
      render()
    },
    // Задание §15 — само СЪЩАТА (или вече изчистената) commandId освобождава
    // бутоните; закъснял отговор за по-стара/отменена команда никога не
    // засяга по-новото pending действие.
    onPlayerLooked(event: SvaraPlayerLookedMessage) { announceLook(event) },
    onCommandResult(commandId: string) {
      if (pendingActionCommandId !== commandId) return
      actionPending = false
      pendingActionCommandId = null
      render()
    },
    onCommandError(nextMessage: string, commandId?: string) {
      if (commandId !== undefined && pendingActionCommandId !== commandId) return
      actionPending = false
      if (commandId === undefined || pendingDecision?.commandId === commandId) pendingDecision = null
      pendingActionCommandId = null
      message = nextMessage
      noticeText = ''
      // Етап 13.2: сървърът праща актуалното състояние при отказ; ако не пристигне — ограничени заявки.
      if (myTable !== null) startResync(myTable.matchId)
      render()
    },
    /**
     * Етап 13.1: сървърът потвърди актуалното състояние на собствения мач
     * (вкл. със същата revision). Чакаща команда, изпратена по ПРЕДИШНА връзка,
     * вече няма да получи отговор → бутоните се освобождават; новото действие
     * е само по избор на играча. По същата връзка отговорът тепърва идва.
     */
    confirmServerState(matchId: string, revision: number) {
      if (myTable?.matchId !== matchId || (snapshot?.matchId === matchId && revision < snapshot.revision)) return
      stopResync()
      if (noticeText && !noticeSynced) { noticeSynced = true; armNoticeTimer(SVARA_NOTICE_AFTER_SYNC_MS) }
      if ((!actionPending && pendingDecision === null) || (options.getConnectionEpoch?.() ?? 0) === pendingCommandEpoch) return
      actionPending = false
      pendingActionCommandId = null
      pendingDecision = null
      render()
    },
    getMyTableId(): string | null { return myTable?.matchId ?? null },
    /** Собствената чакаща маса е отворена (чакалнята), не списъкът — за гласа и за пренасянето при remount. */
    isOwnTableOpen(): boolean { return showsOwnWaitingRoom() },
    /** Етап 5: броят висящи покани се е променил — обновява значката в чакалнята. */
    refreshInvites() { if (myTable === null || myTable.phase === 'lobby') render() },
    /** „VIP ограничения за общуване“ са сменени: опресняване на „Гласов чат“ във „Нова маса“, само при отворен прозорец (без презареждане). */
    refreshVoiceCreateOption() { if (createOpen) void loadVoiceVisibility() },
    /** Етап 5: приета покана — отбелязва масата в „Чакащи“, за да избере свободно място. */
    focusInvitedTable(matchId: string) {
      if (myTable !== null) return
      invitedTableId = matchId
      lifecycleTab = 'waiting'
      message = 'Поканата е приета. Избери свободно място на масата.'
      render()
      options.root.querySelector(`[data-svara-invited-table="${CSS.escape(matchId)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      options.onRefresh()
    },
    /** Пренася се през принудителен remount (виж lobby flow controller-а). */
    getMyTable(): SvaraPublicTable | null { return myTable },
    // Mirror на Ludo's _ludoController !== null сигнала за PWA update
    // safety (виж pwaUpdateCoordinator.ts's hasActiveSvaraMatch doc
    // коментар) — true само докато масата реално играе, не само докато
    // потребителят разглежда списъка/чакащата стая.
    isInActiveMatch(): boolean { return myTable !== null && myTable.phase !== 'lobby' },
    isSpectating(): boolean { return spectatorTable !== null },
    /** Кампании — отговорът на request_campaign_match_credit (gameKind 'svara'); чужд/стар мач се игнорира. */
    applyCampaignMatchCreditResult(matchId: string, credit: CampaignMatchCreditSnapshot | null) {
      if (!campaignCreditState || campaignCreditState.matchId !== matchId || credit === null) return
      campaignCreditState.credit = credit
      clearCampaignCreditTimer()
      render()
    },
    requestExit,
    destroy(destroyOptions: { keepSpectating?: boolean } = {}) {
      clearCampaignCreditTimer()
      // Наблюдение („Гледай“): напускане на екрана → край на абонамента.
      // Принудителен remount (keepSpectating) — абонаментът остава за новия екземпляр.
      const watched = spectatorTable?.matchId ?? watchPendingMatchId
      if (watched) { spectatorTable = null; watchPendingMatchId = null; if (!destroyOptions.keepSpectating) options.onUnwatch?.(watched) }
      creationRequest++
      createOpen = false
      if (createPendingTimer !== null) { clearTimeout(createPendingTimer); createPendingTimer = null }
      if (startPendingTimer !== null) { clearTimeout(startPendingTimer); startPendingTimer = null }
      stopResync()
      clearNoticeTimer()
      disposeWaitingCountdown()
      createDialogElement?.remove()
      createDialogElement = null
      options.root.removeEventListener('click', handleDecisionClick)
      if (resultFrame !== null) { cancelAnimationFrame(resultFrame); resultFrame = null }
      if (tickTimer !== null) { clearInterval(tickTimer); tickTimer = null }
      if (anteTimer !== null) { clearInterval(anteTimer); anteTimer = null }
      tableScene.destroy()
      svaraGifts.destroy()
      if (fullscreenSupported) document.removeEventListener('fullscreenchange', handleFullscreenChange)
      document.removeEventListener('keydown', handleExitConfirmKeydown)
      if (fullscreenSupported && document.fullscreenElement === tableElementRef && tableElementRef !== null) {
        void document.exitFullscreen().catch(() => {})
      }
      options.root.innerHTML = ''
    },
  }
}

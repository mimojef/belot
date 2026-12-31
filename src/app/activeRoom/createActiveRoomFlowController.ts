import { CO_PLAY_RESTRICTED_CODE, showCoPlayRestrictedNotice } from '../coPlay/showCoPlayRestrictedNotice'
import {
  type ActiveTableGiftSnapshot,
  type BelotSpectatorSnapshotMessage,
  type CampaignMatchCreditSnapshot,
  type ClientBidAction,
  type MatchFoundMessage,
  type MatchStake,
  type RoomBiddingSnapshot,
  type RoomCuttingSnapshot,
  type RoomGameSnapshot,
  type RoomSeatSnapshot,
  type RoomSnapshotMessage,
  type TournamentAttendanceSnapshot,
  type TournamentRoundType,
  type RoomWinningBidSnapshot,
  type Seat,
  type ServerMessage,
} from '../network/createGameServerClient'
import {
  createCuttingSeatPanelsHtml,
  type DealtHandsData,
  type SeatEmojiBubble,
  type SeatPhraseBubble,
} from './cutting/renderCuttingSeatPanels'
import { getAnimatedEmojiPreviewUrl } from '../animatedEmoji/animatedEmojiAssets'
import {
  removeMobilePhraseBubbleFromOverlay,
  removeMobilePhraseOverlay,
  syncMobilePhraseOverlay,
} from './cutting/syncMobilePhraseOverlay'
import {
  type ActiveRoomFlowController,
  type ActiveRoomState,
  type ActiveTableGiftOverlay,
  type BiddingUiState,
  type CreateActiveRoomFlowControllerOptions,
  type CuttingAnimationCache,
  type DealingAnimationCache,
  type EmojiReactionUiState,
  type PhraseReactionUiState,
  type PlayingUiCache,
} from './activeRoomTypes'
import {
  ACTIVE_ROOM_MOBILE_BOTTOM_NAV_HEIGHT,
  ACTIVE_ROOM_STAGE_HEIGHT,
  ACTIVE_ROOM_STAGE_WIDTH,
  ACTIVE_ROOM_VIEWPORT_HORIZONTAL_PADDING,
  ACTIVE_ROOM_VIEWPORT_VERTICAL_PADDING,
  SERVER_DEAL_ORDER,
  createBiddingUiState,
  createCuttingAnimationCache,
  createDealingAnimationCache,
  createEmojiReactionUiState,
  createPhraseReactionUiState,
  createPlayingUiCache,
  escapeHtml,
  getActiveCampaignTheme,
  getActiveRoomStageMetrics,
  getActiveRoomTableBackground,
  getSeatAfterDealerForDealFallback,
  resetPlayingUiCache,
  computeNextLastKnownWinningBid,
  setActiveCampaignTheme,
  setActiveBelotVisual,
  getActiveBelotVisual,
  getBelotVisualImageFailureVersion,
  setBelotVisualImageFailureListener,
} from './activeRoomShared'
import { isPhoneLayoutViewport } from '../../ui/layout/viewportStage'
import {
  getCuttingCycleKey,
  getDealFirstThreePhaseKey,
  getDealLastThreePhaseKey,
  getDealNextTwoPhaseKey,
  shouldKeepFirstThreeHandsVisible,
  shouldKeepLastThreeHandsVisible,
  shouldKeepNextTwoHandsVisible,
} from './activeRoomPhaseHelpers'
import {
  addBidBubble as addBidBubbleToState,
  clearBiddingUiState as clearBiddingUiStateFromStore,
  clearPendingBidSubmission as clearPendingBidSubmissionFromStore,
  getBidBubblesForRender as getBidBubblesForRenderFromStore,
} from './biddingUiState'
import { createCuttingVisualCountdownTracker } from './cutting/cuttingVisualCountdown'
import {
  computeSeatCountdownRemainingMs,
  getReactionWarningThresholdMs,
  resolveHumanTurnTimeoutMs,
} from './reactionCountdown'
import { sharedServerClock } from '../network/serverClock'
import { isErrorResponseTo, isOtherGameErrorForBelot } from '../network/serverErrorCorrelation'
import {
  CUTTING_VISUAL_ANIMATION_TOTAL_MS,
  type RenderCuttingAnimationState,
  renderCuttingScreen,
} from './renderCuttingScreen'
import {
  DEAL_FIRST_THREE_VISUAL_TOTAL_MS,
  DEAL_FIRST_THREE_PACKET_DELAY_STEP_MS,
  DEAL_FIRST_THREE_PACKET_START_DELAY_MS,
  DEAL_FIRST_THREE_REVEAL_AFTER_PACKET_MS,
  DEAL_LAST_THREE_VISUAL_TOTAL_MS,
  DEAL_NEXT_TWO_VISUAL_TOTAL_MS,
  DEAL_PACKET_DURATION_MS,
  DEAL_PACKET_DELAY_STEP_MS,
  DEAL_REVEAL_OVERLAP_MS,
  DEAL_PACKET_START_DELAY_MS,
  type RenderDealingAnimationState,
  renderDealFirstThreePacketsHtml,
  renderDealLastThreePacketsHtml,
  renderDealNextTwoPacketsHtml,
  renderDealingScreen,
  syncDealingScreenTargets,
} from './renderDealingScreen'
import {
  type DealPacketOverlayState,
  createDealPacketOverlayState,
  getDealPacketOverlayElapsedMs,
  mountDealPacketOverlay,
  unmountDealPacketOverlay,
} from './dealPacketOverlay'
import {
  getBidActionLabel,
  renderBiddingStageHtml,
  createBiddingInteractionHtml,
} from './renderBiddingScreen'
import { sortLocalHandForAllTrumps, sortLocalHandForDisplay, type SortDisplayOptions } from './sortLocalHand'
import { renderPlayingScreen, removeBottomHandOverlay, type RenderPlayingScreenOptions } from './renderPlayingScreen'
import { disposePlayingTransientPresentation } from './renderPlayingScreen'
import {
  BELOT_SPECTATOR_VIEWER_APPEARS_SOUND_SRC,
  getBelotSpectatorViewerOriginRect,
  removeBelotSpectatorViewersOverlay,
  syncBelotSpectatorViewersOverlay,
  type BelotSpectatorViewer,
} from './renderBelotSpectatorViewers'
import { renderScoringScreen } from './renderScoringPanel'
import { renderMatchEndedScreen } from './renderMatchEndedScreen'
import { renderScoreHud } from './renderScoreHud'
import { showStakeDeductionEffect } from './renderStakeDeductionEffect'
import {
  renderActiveRoomDesktopActionBar,
  renderActiveRoomMobileActionBar,
  renderActiveRoomSettingsPanel,
  renderGameSoundsToggleState,
} from './renderActiveRoomActionBar'
import { isGameSoundsEnabled, playGameSound, setGameSoundsEnabled } from '../audio/gameSoundSettings'
import { GIFT_BACK_IN_GAME_PICKER_Z_INDEX } from '../gifts/giftItemReceivedActions'
import { PHRASE_REACTIONS, getPhraseReactionText } from './phraseReactions'
import {
  renderPhrasePickerPanelHtml,
  renderPhraseToggleIconHtml,
  renderPhraseToggleSurfaceStyle,
} from '../phraseReactions/phraseReactionPickerUi'
import {
  removeSeatProfileOverlay,
  showSeatProfileOverlay,
  updateSeatProfileOverlay,
} from './renderSeatProfileOverlay'
import {
  mountStandaloneProfileAccessBlockPopup,
  type ProfileAccessBlockCode,
  type ProfileAccessBlockPopupState,
} from '../../ui/overlays/renderProfileAccessBlockPopup'
import { isProfileAccessBlockCode, precheckGiftRecipient, setGiftPrecheckPending } from '../gifts/giftRecipientPrecheck'
import { syncActiveSpectatorTeamLabels } from './spectatorTeamLabels'

const SEAT_LABELS: Record<Seat, string> = {
  bottom: 'Долу',
  right: 'Дясно',
  top: 'Горе',
  left: 'Ляво',
}


// submit_bid_action е fire-and-forget (createGameServerClient.ts) — ако
// сървърът никога не отговори (silent drop, изгубен snapshot и т.н.),
// markBiddingPopupPending() няма собствен self-recovery и popup-ът би
// останал блокиран завинаги. Двата timeout-а по-долу ограничават колко
// дълго чакаме, преди да опитаме resync, и после reconnect fallback.
// Реален healthy round-trip приключва за части от секундата; 5s е щедър
// marge за нормален mobile latency, но достатъчно кратък играчът да не
// седи дълго на заклещен UI.
const BID_RESPONSE_WATCHDOG_MS = 5_000
const BID_RESYNC_RESPONSE_TIMEOUT_MS = 5_000
// Огледален watchdog за изиграване на карта (виж submitPlayCardFromUi).
const PLAY_RESPONSE_WATCHDOG_MS = 5_000
// Етап 1: двата текста на банера за връзката и подреждането на червените
// съобщения под него.
const CONNECTION_BANNER_TEXT_RECONNECTING = 'Връзката със сървъра се възстановява...'
const CONNECTION_BANNER_TEXT_RESYNCING = 'Възстановяване на играта...'
const TOP_NOTICE_GAP_PX = 8
const PLAYING_INPUT_NOTICE_BASE_TOP_PX = 18
const BIDDING_ERROR_BASE_TOP_PX = 24
// Частните маси могат да имат 5/10 сек ход — тогава 5 сек watchdog би
// проверил едва в края на хода. Първата проверка (идемпотентен resync) е
// ~30% от времето за ход, в [1.5, 5] сек. Таймерът за реакция НЕ се променя;
// отключване става само по отговора на resync-а, така че по-ранна проверка
// не може да доведе до двойно действие.
const SUBMIT_WATCHDOG_TURN_FRACTION = 0.3
const SUBMIT_WATCHDOG_MIN_MS = 1_500

function getSubmitWatchdogDelayMs(turnTimeoutMs: number, maxMs: number): number {
  return Math.min(maxMs, Math.max(SUBMIT_WATCHDOG_MIN_MS, Math.round(turnTimeoutMs * SUBMIT_WATCHDOG_TURN_FRACTION)))
}

// Огледало на server round ladder-а (round_of_16/quarterfinal/semifinal/final),
// виж tournamentRoundTypeLabel в renderTournamentsScreen.ts — дублирано тук
// умишлено (малък pure string helper), за да не се вкарва cross-module
// зависимост само заради едно label switch-ване.
function tournamentWaitingRoundLabel(roundType: string | null): string {
  if (roundType === 'round_of_16') return 'Осминафинал'
  if (roundType === 'quarterfinal') return 'Четвъртфинал'
  if (roundType === 'final') return 'Финал'
  if (roundType === 'semifinal') return 'Полуфинал'
  return 'Турнирен мач'
}

// syncSeatPanels highlight patch — виж isSeatPanelsMarkupEquivalentIgnoringHighlight.
const SEAT_PANEL_ANCHOR_IGNORED_ATTRIBUTES: ReadonlySet<string> = new Set(['data-seat-highlighted'])
const SEAT_PANEL_PROFILE_CARD_IGNORED_ATTRIBUTES: ReadonlySet<string> = new Set(['style'])
const SEAT_PANEL_COUNTDOWN_FILL_IGNORED_ATTRIBUTES: ReadonlySet<string> = new Set([
  'style',
  'data-countdown-key',
  'data-countdown-active',
])
const SEAT_PANEL_DIFFED_CONTENT_ATTRIBUTES: readonly string[] = [
  'data-seat-bid-bubble',
  'data-seat-declaration-bubble',
  'data-seat-emoji-bubble',
  'data-seat-phrase-bubble',
  'data-active-room-seat-card-fan',
  'data-seat-gift-overlay',
]


export function createActiveRoomFlowController(
  options: CreateActiveRoomFlowControllerOptions,
): ActiveRoomFlowController {
  const pendingRoomSnapshots = new Map<string, RoomSnapshotMessage>()
  // STATE B silent attach watch (armPendingTournamentSilentEntry) — see the
  // room_snapshot branch of handleServerMessage below.
  let pendingTournamentSilentEntry: { roomId: string; seat: Seat; stake: MatchStake } | null = null
  let activeRoomState: ActiveRoomState | null = null
  // След загубена връзка: true до първия room_snapshot на новата връзка
  // (сървърът attach-ва connection-а едва при resume_room, затова той е
  // авторитетното състояние СЛЕД прекъсването). Дотогава показаният ход е
  // отпреди прекъсването — карта/обява не се изпращат, банерът остава.
  let awaitingResumeSnapshot = false
  // Етап 2: room_resumed за ТАЗИ стая след загубената връзка — едва след
  // него snapshot-ът се приема за авторитетен (отключва действията).
  let resumeAcknowledged = true
  // In-game/private-room seat popup denial state — mount-натo self-contained
  // на document.body (виж renderProfileAccessBlockPopup.ts), тъй като active
  // room-ът няма lobby root DOM да вгради inline HTML в него. Общ path с
  // lobby-я — не копирано UI/block logic, виж task brief-а.
  let profileAccessBlockPopup: ProfileAccessBlockPopupState = null
  let profileAccessBlockSuccessTimeoutId: number | null = null
  const cuttingVisualCountdown = createCuttingVisualCountdownTracker()
  const cuttingAnimation: CuttingAnimationCache = createCuttingAnimationCache()
  const dealingAnimation: DealingAnimationCache = createDealingAnimationCache()
  const dealNextTwoAnimation: DealingAnimationCache = createDealingAnimationCache()
  const dealLastThreeAnimation: DealingAnimationCache = createDealingAnimationCache()
  const firstThreeOverlay: DealPacketOverlayState = createDealPacketOverlayState()
  const nextTwoOverlay: DealPacketOverlayState = createDealPacketOverlayState()
  const lastThreeOverlay: DealPacketOverlayState = createDealPacketOverlayState()
  const biddingUiState: BiddingUiState = createBiddingUiState()
  // Watchdog state за submit_bid_action fire-and-forget freeze (виж
  // BID_RESPONSE_WATCHDOG_MS по-горе). resyncRequested/reconnectTriggered
  // дедуплират: най-много един resync опит и най-много един reconnect
  // fallback на pending bid.
  const bidWatchdog: {
    bidResponseTimerId: number | null
    resyncTimeoutId: number | null
    resyncRequested: boolean
    // room_resumed за НАШАТА resync заявка е получен: сървърът обработва
    // съобщенията от един socket синхронно и по ред, значи snapshot-ът след
    // него отразява състоянието СЛЕД изпратената обява. Само той може да
    // отключи UI-я — по-ранен (in-flight) snapshot не доказва нищо.
    resyncAnswered: boolean
    reconnectFallbackTriggered: boolean
  } = {
    bidResponseTimerId: null,
    resyncTimeoutId: null,
    resyncRequested: false,
    resyncAnswered: false,
    reconnectFallbackTriggered: false,
  }
  // Същият watchdog за submit_play_card. Преди него изгубена команда (zombie
  // mobile socket, send при не-OPEN socket) оставяше pendingPlayCardSent=true
  // до края на хода: всички следващи tap-ове се игнорираха и след 15 сек
  // ботът играеше друга карта. Никога не изпраща картата повторно.
  const playWatchdog: {
    responseTimerId: number | null
    resyncTimeoutId: number | null
    resyncRequested: boolean
    resyncAnswered: boolean
    // Сървърът е върнал error, докато картата чака — error-ите нямат
    // корелация с командата, затова не отключваме веднага, а през resync.
    rejectedByServer: boolean
    reconnectFallbackTriggered: boolean
  } = {
    responseTimerId: null,
    resyncTimeoutId: null,
    resyncRequested: false,
    resyncAnswered: false,
    rejectedByServer: false,
    reconnectFallbackTriggered: false,
  }
  const emojiReactionUiState: EmojiReactionUiState = createEmojiReactionUiState()
  const phraseReactionUiState: PhraseReactionUiState = createPhraseReactionUiState()
  let emojiPickerOpen = false
  let phrasePickerOpen = false
  const EMOJI_BUBBLE_DURATION_MS = 4000
  const TABLE_GIFT_FLIGHT_MS = 1600
  const TABLE_GIFT_FADE_MS = 320
  const PHRASE_BUBBLE_DURATION_MS = 4500
  const EMOJI_COUNT = 24
  const SCORING_VISUAL_COUNTDOWN_MS = 5000
  const TOURNAMENT_ROUND_RESULT_AUTO_TRANSITION_MS = 2500
  const playingCache: PlayingUiCache = createPlayingUiCache()
  let lastKnownWinningBid: NonNullable<RoomWinningBidSnapshot> | null = null
  let scoringCountdownIntervalId: number | null = null
  let scoringVisualCountdownKey: string | null = null
  let scoringVisualCountdownStartedAt = 0
  let stablePhaseRenderKey: string | null = null
  let lastLeaveWarningHtml: string | null = null
  const playedScoringPresentationKeys = new Set<string>()
  let reactionCountdownAudioIntervalId: number | null = null
  // Едно Белот участие — виж setTournamentReplayBlocked.
  const tournamentReplayBlockedRoomIds = new Set<string>()
  let matchEndedSoundPlayed = false
  // Absolute Unix-ms timestamp на ПЪРВИЯ match-ended render с награда — виж
  // renderMatchEndedScreen.ts::RenderMatchEndedScreenOptions.prizeAnimationStartedAt
  // doc коментара за пълния root cause/rationale (numeric counting animation
  // трябва да има ЕДИН стабилен deadline, не да се рестартира при всеки
  // re-render, предизвикан от WebSocket room_snapshot по време на тази фаза —
  // leave/replay vote, bot-takeover, reconnect catch-up и др.). Заменя
  // предишните matchEndedPrizeAnimated (boolean gate) +
  // matchEndedPrizeAnimatedTimerId (setTimeout, ръчно синхронизиран с
  // animation duration-а) — вече излишни: renderMatchEndedScreen сам
  // управлява RAF lifecycle-а вътрешно спрямо този timestamp.
  let matchEndedPrizeAnimationStartedAt: number | null = null
  // Authoritative partner-rating submit state за текущия match-ended
  // lifecycle — виж renderMatchEndedScreen.ts::RenderMatchEndedScreenOptions.partnerRatingStatus
  // doc коментара за пълния root cause на re-render persistence bug-а.
  // Заменя старата чиста DOM-mutation disable логика: старият код
  // disable-ваше rating бутоните само визуално след клик, без да пази state
  // тук — всеки следващ пълен re-render (room_snapshot от leave/replay
  // vote, bot-takeover, reconnect) пресъздаваше root.innerHTML от нула и
  // връщаше активните бутони.
  //
  // Tri-state (НЕ просто boolean) — виж post-fix audit-а за "false-success
  // UI" риска: клик само по себе си НЕ е достатъчен за permanent SUBMITTED
  // state, защото server request може реално да се провали (network/server
  // причина, различна от duplicate). 'submitting' е temporary optimistic
  // disable (предотвратява double-click, докато чакаме server response) —
  // 'submitted' е ЕДИНСТВЕНО след server-confirmed success ИЛИ
  // alreadyRated:true response (виж handleServerMessage
  // 'partner_rating_result' клона по-долу). При generic (non-duplicate)
  // failure state се връща на 'idle', позволявайки retry.
  //
  // Reset-ва се на СЪЩИТЕ места като matchEndedPrizeAnimationStartedAt
  // (напускане на match-ended lifecycle / нова игра) — виж resets по-долу —
  // ПЛЮС при replay в СЪЩАТА стая (виж matchEndedPartnerRatingMatchKey
  // по-долу за защита срещу "submitted от Match 1 блокира UI за Match 2").
  let matchEndedPartnerRatingState: 'idle' | 'submitting' | 'submitted' = 'idle'
  // Match-identity key (matchEnded.endedAt — уникален timestamp per match),
  // за да различим "нов match-ended lifecycle в СЪЩАТА стая" (replay
  // success, room_snapshot преход обратно в match-ended след нов рунд) от
  // "същия match-ended lifecycle, поредният countdown re-render". За
  // разлика от matchEndedSoundPlayed/matchEndedPrizeAnimationStartedAt (reset-
  // вани само при enterActiveRoom/enterActiveRoomFromResume — извън обхвата
  // на тази промяна), partner rating state ТРЯБВА да се нулира и тук:
  // грешно заключен 'submitted' state от предишен match би блокирал
  // легитимна нова оценка за новия match в същата стая.
  let matchEndedPartnerRatingMatchKey: number | null = null
  // Client-generated correlation id (crypto.randomUUID(), established
  // pattern — виж sendTableGift/pendingRequestId по-долу за identичен
  // idempotency-key подход) за ТЕКУЩИЯ pending partner_rating submit.
  // Причина: matchEndedPartnerRatingMatchKey САМ ПО СЕБЕ СИ не е достатъчен
  // guard в handleServerMessage-а — той пази render-level "кой match е
  // текущ" state, докато race-ът тук е между ДВЕ pending submissions
  // (Match 1's delayed response пристига точно докато Match 2 вече е
  // 'submitting', СЪЩИЯ roomId) — нужна е identичност per submit ACTION,
  // не per match. Задава се при click, изчиства се при resolve (виж
  // handleServerMessage 'partner_rating_result' клона по-долу) — null
  // означава "няма pending submit", всеки message пристигнал тогава се
  // игнорира автоматично (requestId guard-ът никога няма да съвпадне).
  let matchEndedPartnerRatingRequestId: string | null = null
  // Фаза 6 — реално начислените кампанийни единици за ТОЗИ конкретен
  // приключил мач (не натрупания профилен total, виж task spec §4). `null`
  // означава "нищо за показване точно сега" — умишлено НЕ различава "никога
  // няма да получи" от "все още се обработва" (виж CampaignMatchCreditResultMessage
  // doc коментара в createGameServerClient.ts). Mirror на
  // matchEndedPartnerRatingState lifecycle-а — reset-ва се на СЪЩИТЕ места
  // (enterActiveRoom/enterActiveRoomFromResume/enterActiveRoomAsSpectator)
  // ПЛЮС при replay в СЪЩАТА стая (виж matchEndedCampaignCreditMatchKey).
  let matchEndedCampaignCredit: CampaignMatchCreditSnapshot | null = null
  // Match-identity key (matchEnded.endedAt), identичен на
  // matchEndedPartnerRatingMatchKey по-горе — различава нов match-ended
  // lifecycle в СЪЩАТА стая (replay success) от поредния re-render на СЪЩИЯ
  // match-ended екран. При промяна тригерира ЕДНОКРАТНА заявка (виж
  // requestCampaignMatchCreditForCurrentMatch по-долу).
  let matchEndedCampaignCreditMatchKey: number | null = null
  // Bounded retry state — виж CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS по-долу.
  // НЕ infinite polling (task spec §5 изрична забрана): след изчерпване на
  // delay масива, заявки спират тихо — екранът просто не показва единици
  // (идентично на "никога няма да получи" случая, виж null doc коментара
  // по-горе).
  let matchEndedCampaignCreditRetryCount = 0
  let matchEndedCampaignCreditRetryTimerId: number | null = null
  // Собствен стабилен deadline за numeric counting animation-а на
  // кампанийните единици — отделен от matchEndedPrizeAnimationStartedAt,
  // защото кредитът обикновено пристига СЛЕД първия match-ended render
  // (delayed crediting, виж task spec §5), значи animation-ът му трябва
  // собствен start момент, не споделен с жълтиците.
  let matchEndedCampaignCreditAnimationStartedAt: number | null = null
  let replayStakeEffectShown = false
  let initialStakeEffectShown = false
  let shouldSilenceNextBiddingSnapshot = false
  let matchEndedCountdownDeadlineAt: number | null = null
  // Tournament round-result екран (§8 в task spec-а) — feeder match info
  // (sibling match от текущия round, който определя следващия съперник) се
  // fetch-ва еднократно (HTTP) при завършек на не-финален турнирен мач,
  // после се обновява само чрез tournament_feeder_match_completed push
  // (§9 от планирането: "WS push само при completion", не polling).
  let tournamentRoundResultMatchId: string | null = null
  let tournamentRoundResultFeederLabel: string | null = null
  let tournamentRoundResultFeederMatchId: string | null = null
  let tournamentRoundResultFeederStatus: 'in_progress' | 'completed' | null = null
  let tournamentRoundResultFeederScoreA: number | null = null
  let tournamentRoundResultFeederScoreB: number | null = null
  let tournamentRoundResultFetchInFlight = false
  let tournamentRoundResultAutoTransitionTimerId: number | null = null
  let tournamentRoundResultAutoTransitionKey: string | null = null
  let tournamentRoundResultCompletedTransitionKey: string | null = null
  // Final-резултат prize сума (§ "Champion/Runner-up prize popup" в task
  // spec-а) — matchEnded.awardedPrizeAmount е structurally null за турнирни
  // стаи (виж payoutMatchWinners exclusion в server/src/index.ts), затова
  // единственият authoritative източник е viewer.myPrizeAmount от
  // tournament detail fetch-а, огледално на tournamentRoundResultFeeder*
  // pattern-а по-горе.
  let tournamentFinalResultMatchId: string | null = null
  let tournamentFinalResultPrizeAmount: number | null = null
  let tournamentFinalResultFetchInFlight = false
  let tournamentFinalResultPendingRetryTimerId: number | null = null
  let tournamentFinalResultFastRetryCount = 0
  let tournamentFinalResultSlowRetryCount = 0

  function getSeatGender(seat: Seat): RoomSeatSnapshot['gender'] {
    return activeRoomState?.seats.find((entry) => entry.seat === seat)?.gender ?? null
  }
  let matchEndedCountdownSeconds = 120
  let matchEndedCountdownIntervalId: number | null = null
  // Phase 5B: spectator final board. При първия match-ended snapshot на
  // spectator session-а изгледът се замразява (replay/нов мач в същата стая
  // НЕ го презаписва) и след SPECTATOR_FINAL_BOARD_MS се излиза през
  // canonical Изход пътя (onSpectatorExitRequested -> unwatch -> Частни маси
  // -> Играещи). Чисто client-side, ephemeral; token-ът пази стар timer от
  // това да затвори нов spectator session.
  const SPECTATOR_FINAL_BOARD_MS = 10_000
  let spectatorFinalBoard: { roomId: string; token: number; timerId: number } | null = null
  let spectatorFinalBoardTokenSeq = 0

  // Belot viewer-indicator ("{име} гледа вашата игра") — САМО за participant
  // (controlledSeat !== null). Състоянието е отделно от phase render-а:
  // update-ът само sync-ва body-level иконата/popover-а (виж
  // renderBelotSpectatorViewers.ts) — никакъв scheduleActiveRoomRender.
  // belotSpectatorViewersHydrated=false -> следващият списък е hydration
  // (вход/resume/reconnect) и НЕ пуска звук; звук само при реален 0 -> 1+.
  let belotSpectatorViewers: BelotSpectatorViewer[] = []
  let belotSpectatorViewersHydrated = false
  let isBelotSpectatorViewersPopoverOpen = false

  function clearBelotSpectatorViewersState(): void {
    belotSpectatorViewers = []
    belotSpectatorViewersHydrated = false
    isBelotSpectatorViewersPopoverOpen = false
    removeBelotSpectatorViewersOverlay()
  }

  function syncBelotSpectatorViewersIndicator(): void {
    const visible =
      activeRoomState !== null &&
      activeRoomState.viewerRole === 'participant' &&
      activeRoomState.controlledSeat !== null &&
      belotSpectatorViewers.length > 0
    if (!visible) isBelotSpectatorViewersPopoverOpen = false
    syncBelotSpectatorViewersOverlay({
      visible,
      viewers: belotSpectatorViewers,
      popoverOpen: isBelotSpectatorViewersPopoverOpen,
      onIconClick: () => {
        isBelotSpectatorViewersPopoverOpen = !isBelotSpectatorViewersPopoverOpen
        syncBelotSpectatorViewersIndicator()
      },
      onOutsideClick: () => {
        isBelotSpectatorViewersPopoverOpen = false
        syncBelotSpectatorViewersIndicator()
      },
    })
  }

  function applyBelotRoomSpectators(viewers: BelotSpectatorViewer[]): void {
    if (!activeRoomState || activeRoomState.controlledSeat === null) return
    const wasEmpty = belotSpectatorViewers.length === 0
    const shouldPlayAppearSound = belotSpectatorViewersHydrated && wasEmpty && viewers.length > 0
    belotSpectatorViewers = viewers.map((viewer) => ({ profileId: viewer.profileId, displayName: viewer.displayName }))
    belotSpectatorViewersHydrated = true
    if (shouldPlayAppearSound) playGameSound(BELOT_SPECTATOR_VIEWER_APPEARS_SOUND_SRC)
    syncBelotSpectatorViewersIndicator()
  }

  function clearSpectatorFinalBoard(): void {
    if (spectatorFinalBoard !== null) {
      window.clearTimeout(spectatorFinalBoard.timerId)
      spectatorFinalBoard = null
    }
  }

  function isSpectatorFinalBoardFrozen(roomId: string): boolean {
    return spectatorFinalBoard !== null && spectatorFinalBoard.roomId === roomId
  }

  // Вика се след като spectator activeRoomState.game е обновен/създаден.
  function syncSpectatorFinalBoard(): void {
    if (!activeRoomState || activeRoomState.viewerRole !== 'spectator') return
    if (spectatorFinalBoard !== null) return
    if (activeRoomState.game?.authoritativePhase !== 'match-ended') return
    const roomId = activeRoomState.roomId
    const token = ++spectatorFinalBoardTokenSeq
    const timerId = window.setTimeout(() => {
      if (spectatorFinalBoard === null || spectatorFinalBoard.token !== token) return
      spectatorFinalBoard = null
      if (!activeRoomState || activeRoomState.viewerRole !== 'spectator' || activeRoomState.roomId !== roomId) return
      options.onSpectatorExitRequested(roomId)
    }, SPECTATOR_FINAL_BOARD_MS)
    spectatorFinalBoard = { roomId, token, timerId }
  }
  // Targeted ticker за tournament attendance екрана (§"3-MINUTE SCREEN
  // REALTIME BEHAVIOR" в task spec-а) — patch-ва само timer текста между
  // реалните room_snapshot push-ове (сървърът вече push-ва цял snapshot при
  // всеки coordinator tick/presence промяна), вместо да прави пълен
  // renderActiveRoomScreen() rebuild всяка секунда (старото поведение).
  let tournamentAttendanceTickerIntervalId: number | null = null
  let tournamentAttendanceTickerRenderKey: string | null = null
  // Етап 5: кога е получен последният сървърен снимък на явяването — таймерът тече
  // между снимките (сървърът праща нов само при промяна/тик на координатора), като
  // оставащите секунди на снимъка се намаляват с изминалото локално време (без
  // зависимост от разликата между часовниците).
  let tournamentAttendanceSnapshotReceivedAtMs: number | null = null

  function getMatchEndedCountdownSeconds(): number {
    if (matchEndedCountdownDeadlineAt === null) {
      return matchEndedCountdownSeconds
    }

    return Math.max(0, Math.ceil((matchEndedCountdownDeadlineAt - Date.now()) / 1000))
  }

  function syncMatchEndedCountdownDisplay(): void {
    matchEndedCountdownSeconds = getMatchEndedCountdownSeconds()
    const el = options.root.querySelector<HTMLElement>('[data-match-ended-countdown="1"]')
    if (el) {
      el.textContent = `${matchEndedCountdownSeconds}с`
      el.style.color = matchEndedCountdownSeconds <= 30 ? '#f87171' : 'rgba(226,232,240,0.44)'
    }

    if (matchEndedCountdownSeconds <= 0) {
      clearMatchEndedCountdown()
      returnToLobbyFromMatchEnded()
    }
  }

  function clearMatchEndedCountdown(): void {
    if (matchEndedCountdownIntervalId !== null) {
      clearInterval(matchEndedCountdownIntervalId)
      matchEndedCountdownIntervalId = null
    }
    matchEndedCountdownDeadlineAt = null
    clearTournamentRoundResultAutoTransitionTimer()
  }

  function startMatchEndedCountdown(): void {
    clearMatchEndedCountdown()
    matchEndedCountdownDeadlineAt = Date.now() + 120_000
    matchEndedCountdownSeconds = 120
    matchEndedCountdownIntervalId = window.setInterval(() => {
      syncMatchEndedCountdownDisplay()
    }, 1000)
  }

  // Фаза 6 — bounded retry delays за кампанийния credit lookup. НЕ infinite
  // polling (task spec §5) — след тези 3 опита (общо ~10.5 сек покритие на
  // delayed-crediting прозореца) спираме тихо, екранът просто не показва
  // единици (идентично на "никога няма да получи" случая).
  const CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS = [1500, 3000, 6000]

  function clearCampaignMatchCreditRetryTimer(): void {
    if (matchEndedCampaignCreditRetryTimerId !== null) {
      window.clearTimeout(matchEndedCampaignCreditRetryTimerId)
      matchEndedCampaignCreditRetryTimerId = null
    }
  }

  function resetCampaignMatchCreditState(): void {
    clearCampaignMatchCreditRetryTimer()
    matchEndedCampaignCredit = null
    matchEndedCampaignCreditMatchKey = null
    matchEndedCampaignCreditRetryCount = 0
    matchEndedCampaignCreditAnimationStartedAt = null
  }

  // Изпраща request_campaign_match_credit за ТЕКУЩИЯ match-ended lifecycle
  // и, ако отговорът (или липсата му при временна мрежова грешка) остане
  // "нищо за показване", планира ограничен брой retry опити — виж
  // CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS по-горе. matchKey guard-ът по-долу
  // гарантира, че закъснял retry timer от ПРЕДИШЕН match-ended lifecycle
  // (replay success в СЪЩАТА стая) никога не препокрива/заявява за грешния
  // мач — mirror на matchEndedPartnerRatingMatchKey guard-а.
  function requestCampaignMatchCreditForCurrentMatch(roomId: string, matchKey: number): void {
    if (!options.requestCampaignMatchCredit) return
    options.requestCampaignMatchCredit(roomId, matchKey)
    scheduleCampaignMatchCreditRetry(roomId, matchKey)
  }

  function scheduleCampaignMatchCreditRetry(roomId: string, matchKey: number): void {
    if (matchEndedCampaignCreditRetryCount >= CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS.length) return
    const delay = CAMPAIGN_MATCH_CREDIT_RETRY_DELAYS_MS[matchEndedCampaignCreditRetryCount]
    matchEndedCampaignCreditRetryCount += 1
    matchEndedCampaignCreditRetryTimerId = window.setTimeout(() => {
      matchEndedCampaignCreditRetryTimerId = null
      // Guard: ако вече сме в НОВ match-ended lifecycle (replay в СЪЩАТА
      // стая) или кредитът вече е резолюиран от по-ранен response, не прави
      // нищо — retry-то е за остарял lifecycle.
      if (matchEndedCampaignCreditMatchKey !== matchKey || matchEndedCampaignCredit !== null) return
      if (!options.requestCampaignMatchCredit) return
      options.requestCampaignMatchCredit(roomId, matchKey)
      scheduleCampaignMatchCreditRetry(roomId, matchKey)
    }, delay)
  }

  function clearTournamentRoundResultAutoTransitionTimer(): void {
    if (tournamentRoundResultAutoTransitionTimerId !== null) {
      clearTimeout(tournamentRoundResultAutoTransitionTimerId)
      tournamentRoundResultAutoTransitionTimerId = null
    }
    tournamentRoundResultAutoTransitionKey = null
  }

  function clearTournamentRoundResultState(): void {
    clearTournamentRoundResultAutoTransitionTimer()
    tournamentRoundResultMatchId = null
    tournamentRoundResultFeederLabel = null
    tournamentRoundResultFeederMatchId = null
    tournamentRoundResultFeederStatus = null
    tournamentRoundResultFeederScoreA = null
    tournamentRoundResultFeederScoreB = null
    tournamentRoundResultCompletedTransitionKey = null
  }

  // Намира "sibling" мача от СЪЩИЯ round (двойката, чийто победител определя
  // следващия съперник) — pairing правилото на coordinator-а е adjacent по
  // match/round_index ред (winner[0] vs winner[1], winner[2] vs winner[3]...),
  // виж коментара при ensureNextRound в tournamentCoordinator.ts. Round
  // matches идват в roundIndex ред от HTTP detail-а, затова индексът в
  // масива директно определя pair-а: (0,1), (2,3)...
  function findTournamentFeederMatch(
    detail: import('../network/createGameServerClient').TournamentDetailSnapshot,
    completedMatchId: string,
  ): { label: string; matchId: string; status: 'in_progress' | 'completed'; scoreA: number | null; scoreB: number | null } | null {
    for (const round of detail.rounds) {
      const index = round.matches.findIndex((match) => match.matchId === completedMatchId)
      if (index === -1) continue
      const siblingIndex = index % 2 === 0 ? index + 1 : index - 1
      const sibling = round.matches[siblingIndex]
      if (!sibling) return null
      const roundLabel = tournamentWaitingRoundLabel(round.roundType)
      return {
        label: `${roundLabel} — Мач ${round.matches.indexOf(sibling) + 1}`,
        matchId: sibling.matchId,
        status: sibling.status === 'completed' ? 'completed' : 'in_progress',
        scoreA: sibling.finalScoreTeamA ?? sibling.liveScoreTeamA ?? null,
        scoreB: sibling.finalScoreTeamB ?? sibling.liveScoreTeamB ?? null,
      }
    }
    return null
  }

  // Споделено между нормалния round-result екран и walkover-result екрана
  // (§7 в task spec-а) — и двата показват същата "Изчаква се краят на
  // другия полуфинал" кутия, захранена от tournamentRoundResultFeeder* state-а.
  function computeFeederStatusText(): string {
    return tournamentRoundResultFeederStatus === 'completed'
      ? `${tournamentRoundResultFeederScoreA ?? 0} : ${tournamentRoundResultFeederScoreB ?? 0} — завършен`
      : tournamentRoundResultFeederStatus === 'in_progress'
        ? tournamentRoundResultFeederScoreA !== null && tournamentRoundResultFeederScoreB !== null
          ? `${tournamentRoundResultFeederScoreA} : ${tournamentRoundResultFeederScoreB} — мачът е в ход`
          : 'Мачът е в ход'
        : 'Изчаква се...'
  }

  function getTournamentRoundResultTransitionContext(): {
    key: string
    tournamentId: string
    semifinalMatchId: string
    currentRoundType: TournamentRoundType
    wonRound: boolean
    semifinalScoreA: number | null
    semifinalScoreB: number | null
    feeder: { tournamentId: string; label: string; scoreA: number | null; scoreB: number | null; status: 'in_progress' | 'completed' } | null
  } | null {
    if (
      activeRoomState === null ||
      !activeRoomState.isTournamentMatchOrigin ||
      activeRoomState.tournamentId === null ||
      activeRoomState.tournamentRoundType === null ||
      activeRoomState.tournamentRoundType === 'final' ||
      activeRoomState.tournamentMatchId === null ||
      activeRoomState.game?.matchEnded == null ||
      // game.matchEnded вече е populated по време на самата 'scoring' фаза на
      // печелившата ръка (сървърът изчислява winner/matchEnded в момента на
      // влизане в scoring, преди authoritative-ния 5s summaryVisibleMs delay
      // — виж startServerScoringPhase.ts). Без тази проверка, произволно
      // tournament_match_assigned съобщение (coordinator-ът ги преизпраща на
      // всеки tick за ВСЕКИ runnable мач, включително вече in_progress —
      // виж main.ts:completePendingTournamentRoundResultTransition()) би
      // приело контекста за валиден и би прекъснало scoring панела преди
      // сървърът реално да е преминал в 'match-ended'.
      activeRoomState.game.authoritativePhase !== 'match-ended'
    ) {
      return null
    }
    const tournamentId = activeRoomState.tournamentId
    const localTeam = activeRoomState.seat === 'bottom' || activeRoomState.seat === 'top' ? 'A' : 'B'
    const wonRound = activeRoomState.game.matchEnded.winnerTeam === localTeam
    const feeder = tournamentRoundResultFeederLabel !== null
      ? {
          tournamentId,
          label: tournamentRoundResultFeederLabel,
          scoreA: tournamentRoundResultFeederScoreA,
          scoreB: tournamentRoundResultFeederScoreB,
          status: tournamentRoundResultFeederStatus ?? 'in_progress',
        }
      : null
    return {
      key: `${activeRoomState.roomId}:${activeRoomState.tournamentMatchId}:${activeRoomState.game.matchEnded.winnerTeam}`,
      tournamentId,
      semifinalMatchId: activeRoomState.tournamentMatchId,
      currentRoundType: activeRoomState.tournamentRoundType,
      wonRound,
      semifinalScoreA: activeRoomState.game.matchEnded.finalScore.teamA,
      semifinalScoreB: activeRoomState.game.matchEnded.finalScore.teamB,
      feeder,
    }
  }

  function completeTournamentRoundResultTransition(expectedKey?: string): boolean {
    const context = getTournamentRoundResultTransitionContext()
    if (context === null) return false
    if (expectedKey !== undefined && context.key !== expectedKey) return false
    if (!context.wonRound) return false
    if (tournamentRoundResultCompletedTransitionKey === context.key) return false

    tournamentRoundResultCompletedTransitionKey = context.key
    clearTournamentRoundResultAutoTransitionTimer()
    options.acknowledgeTournamentSemifinalResult(context.tournamentId, context.semifinalMatchId)
    returnToLobbyFromMatchEnded()
    options.onEnterWaitingForNextTournamentRound(context.feeder, context.tournamentId, {
      currentRoundType: context.currentRoundType,
      semifinalScoreA: context.semifinalScoreA,
      semifinalScoreB: context.semifinalScoreB,
    })
    return true
  }

  function continueFromTournamentRoundResultButton(): boolean {
    const context = getTournamentRoundResultTransitionContext()
    if (context === null) return false
    if (context.wonRound) {
      return completeTournamentRoundResultTransition(context.key)
    }
    if (tournamentRoundResultCompletedTransitionKey === context.key) return false
    tournamentRoundResultCompletedTransitionKey = context.key
    clearTournamentRoundResultAutoTransitionTimer()
    returnToLobbyFromMatchEnded()
    return true
  }

  function ensureTournamentRoundResultAutoTransitionTimer(): void {
    const context = getTournamentRoundResultTransitionContext()
    if (context === null || !context.wonRound) {
      clearTournamentRoundResultAutoTransitionTimer()
      return
    }
    if (
      tournamentRoundResultAutoTransitionTimerId !== null &&
      tournamentRoundResultAutoTransitionKey === context.key
    ) {
      return
    }

    clearTournamentRoundResultAutoTransitionTimer()
    tournamentRoundResultAutoTransitionKey = context.key
    tournamentRoundResultAutoTransitionTimerId = window.setTimeout(() => {
      completeTournamentRoundResultTransition(context.key)
    }, TOURNAMENT_ROUND_RESULT_AUTO_TRANSITION_MS)
  }

  // Walkover-специфичен аналог на completeTournamentRoundResultTransition/
  // ensureTournamentRoundResultAutoTransitionTimer по-горе. Не може да се
  // преизползва directly getTournamentRoundResultTransitionContext(), защото
  // тя изисква реален activeRoomState.game?.matchEnded snapshot — а при
  // walkover room.game.phase остава 'bootstrap' завинаги (виж коментара при
  // walkover клона по-долу), т.е. контекстът винаги би бил null. Затова
  // walkover-ът има собствен, паралелен "complete" helper — споделен между
  // ръчния "Към турнира" бутон И auto-transition таймера, за да не се
  // дублира acknowledgement логиката на две места.
  //
  // acknowledgeTournamentSemifinalResult е idempotent на сървъра (UNIQUE
  // constraint + ON CONFLICT DO NOTHING в
  // tournament_semifinal_result_acknowledgements, виж миграция
  // 20260801_003) — затова е безопасно да бъде извикан и от manual click,
  // и от auto-timer при race, без клиентски dedup guard за самия ack.
  function acknowledgeTournamentSemifinalWalkoverIfNeeded(
    tournamentId: string,
    semifinalMatchId: string,
    wonByWalkover: boolean,
    isFinalRound: boolean,
  ): void {
    if (wonByWalkover && !isFinalRound) {
      options.acknowledgeTournamentSemifinalResult(tournamentId, semifinalMatchId)
    }
  }

  function completeTournamentWalkoverTransition(
    key: string,
    tournamentId: string,
    semifinalMatchId: string,
    wonByWalkover: boolean,
    isFinalRound: boolean,
    currentRoundType: TournamentRoundType,
    feeder: { tournamentId: string; label: string; scoreA: number | null; scoreB: number | null; status: 'in_progress' | 'completed' } | null,
  ): void {
    if (tournamentRoundResultCompletedTransitionKey === key) return
    tournamentRoundResultCompletedTransitionKey = key
    clearTournamentRoundResultAutoTransitionTimer()
    acknowledgeTournamentSemifinalWalkoverIfNeeded(tournamentId, semifinalMatchId, wonByWalkover, isFinalRound)
    returnToLobbyFromMatchEnded()
    if (wonByWalkover && !isFinalRound) {
      options.onEnterWaitingForNextTournamentRound(feeder, tournamentId, {
        currentRoundType,
        semifinalScoreA: null,
        semifinalScoreB: null,
      })
    }
  }

  function ensureTournamentWalkoverAutoTransitionTimer(
    key: string,
    tournamentId: string,
    semifinalMatchId: string,
    wonByWalkover: boolean,
    isFinalRound: boolean,
    currentRoundType: TournamentRoundType,
    feeder: { tournamentId: string; label: string; scoreA: number | null; scoreB: number | null; status: 'in_progress' | 'completed' } | null,
  ): void {
    if (!wonByWalkover || isFinalRound) {
      clearTournamentRoundResultAutoTransitionTimer()
      return
    }
    if (
      tournamentRoundResultAutoTransitionTimerId !== null &&
      tournamentRoundResultAutoTransitionKey === key
    ) {
      return
    }

    clearTournamentRoundResultAutoTransitionTimer()
    tournamentRoundResultAutoTransitionKey = key
    tournamentRoundResultAutoTransitionTimerId = window.setTimeout(() => {
      completeTournamentWalkoverTransition(key, tournamentId, semifinalMatchId, wonByWalkover, isFinalRound, currentRoundType, feeder)
    }, TOURNAMENT_ROUND_RESULT_AUTO_TRANSITION_MS)
  }

  function shouldEnterTournamentInterRoundWaitingImmediately(): boolean {
    const context = getTournamentRoundResultTransitionContext()
    return context !== null && context.wonRound
  }

  function continueFromTournamentFinalResult(tournamentId: string): void {
    returnToLobbyFromMatchEnded()
    options.onTournamentFinalResultContinue(tournamentId)
  }

  function renderTournamentFinalResultScreen(input: {
    mobileLayoutAttribute: string
    tableBackground: string
  }): boolean {
    if (
      activeRoomState === null ||
      activeRoomState.game === null ||
      activeRoomState.game.matchEnded === null ||
      !activeRoomState.isTournamentMatchOrigin ||
      activeRoomState.tournamentRoundType !== 'final' ||
      activeRoomState.tournamentId === null
    ) {
      return false
    }

    const matchEnded = activeRoomState.game.matchEnded
    const localTeam = activeRoomState.seat === 'bottom' || activeRoomState.seat === 'top' ? 'A' : 'B'
    const wonFinal = matchEnded.winnerTeam === localTeam
    const finalScore = matchEnded.finalScore ?? activeRoomState.game.score.match
    const myScore = localTeam === 'A' ? finalScore.teamA : finalScore.teamB
    const opponentScore = localTeam === 'A' ? finalScore.teamB : finalScore.teamA
    const tournamentId = activeRoomState.tournamentId

    if (
      activeRoomState.tournamentMatchId !== null &&
      tournamentFinalResultMatchId !== activeRoomState.tournamentMatchId
    ) {
      tournamentFinalResultMatchId = activeRoomState.tournamentMatchId
      tournamentFinalResultPrizeAmount = null
      clearTournamentFinalResultPendingRetry()
      void loadTournamentFinalResultPrizeInfo(tournamentId, activeRoomState.tournamentMatchId)
    }

    // viewer.myPrizeAmount (authoritative, settlement-backed) — НЕ
    // matchEnded.awardedPrizeAmount, което е structurally null за турнирни
    // стаи (виж коментара при loadTournamentFinalResultPrizeInfo).
    const prizeAmount = tournamentFinalResultPrizeAmount
    const prizeText = prizeAmount !== null && prizeAmount > 0
      ? `Награда: +${prizeAmount.toLocaleString('bg-BG')} жълтици`
      : 'Наградата се обработва.'

    cuttingVisualCountdown.resetCuttingVisualCountdownState()
    clearMatchEndedCountdown()
    if (!matchEndedSoundPlayed) {
      matchEndedSoundPlayed = true
      options.gameAudio?.playMatchEnded()
    }

    options.root.innerHTML = `
      <div
        ${input.mobileLayoutAttribute}
        style="
          min-height:100vh;width:100%;box-sizing:border-box;display:flex;align-items:center;justify-content:center;
          overflow:hidden;background:${input.tableBackground};font-family:Inter, system-ui, sans-serif;
        "
      >
        <div style="
          width:min(92vw, 500px);max-height:calc(100dvh - 32px);overflow:auto;box-sizing:border-box;
          border:1px solid ${wonFinal ? 'rgba(34,197,94,0.45)' : 'rgba(250,204,21,0.38)'};
          border-radius:8px;padding:24px;background:rgba(15,23,42,0.94);color:#f8fafc;
          box-shadow:0 24px 70px rgba(2,6,23,0.45);text-align:center;
        ">
          <div style="font-size:13px;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;color:#93c5fd;">Финал</div>
          <div data-tournament-final-result-title="1" style="margin-top:10px;font-size:28px;font-weight:900;color:${wonFinal ? '#22c55e' : '#facc15'};">${wonFinal ? 'Вие спечелихте турнира!' : 'Класирахте се на второ място!'}</div>
          <div style="margin-top:12px;font-size:20px;font-weight:900;">${myScore} : ${opponentScore}</div>
          <div data-tournament-final-result-prize="1" style="margin-top:12px;font-size:14px;font-weight:800;color:${prizeAmount !== null && prizeAmount > 0 ? '#dcfce7' : '#fde68a'};">${escapeHtml(prizeText)}</div>
          <div style="margin-top:20px;">
            <button type="button" data-tournament-final-result-detail="1" style="height:44px;padding:0 20px;border:1px solid rgba(255,255,255,0.22);border-radius:8px;background:rgba(255,255,255,0.06);color:#f8fafc;font-size:14px;font-weight:900;cursor:pointer;">Към турнира</button>
          </div>
        </div>
      </div>
    `
    options.root.querySelector('[data-tournament-final-result-detail]')?.addEventListener('click', () => {
      continueFromTournamentFinalResult(tournamentId)
    })
    return true
  }

  async function loadTournamentRoundResultFeederInfo(tournamentId: string, completedMatchId: string): Promise<void> {
    if (tournamentRoundResultFetchInFlight) return
    tournamentRoundResultFetchInFlight = true
    try {
      const detail = await options.fetchTournamentDetail(tournamentId)
      if (detail === null || tournamentRoundResultMatchId !== completedMatchId) return
      const feeder = findTournamentFeederMatch(detail, completedMatchId)
      if (feeder === null) return
      tournamentRoundResultFeederLabel = feeder.label
      tournamentRoundResultFeederMatchId = feeder.matchId
      tournamentRoundResultFeederStatus = feeder.status
      tournamentRoundResultFeederScoreA = feeder.scoreA
      tournamentRoundResultFeederScoreB = feeder.scoreB
      scheduleActiveRoomRender()
    } finally {
      tournamentRoundResultFetchInFlight = false
    }
  }

  // FAST фазата покрива happy-path случая (settlement обикновено вече е
  // приключил синхронно преди този fetch, виж коментара по-долу). SLOW
  // фазата покрива доказан production gap: ако първият settlement опит
  // fail-не, tournamentCoordinator.reconcileSettlementDueTournament го
  // retry-ва едва на СЛЕДВАЩИЯ coordinator tick (DEFAULT_INTERVAL_MS = 5s
  // production, 1s local-test) — над FAST бюджета (1.75s). SLOW бюджетът
  // (~12s допълнително, общо ~13.75s) покрива поне два такива tick-а, докато
  // остава строго bounded (не unbounded polling).
  const TOURNAMENT_FINAL_RESULT_FAST_RETRY_MS = 350
  const TOURNAMENT_FINAL_RESULT_FAST_RETRY_MAX_ATTEMPTS = 5
  const TOURNAMENT_FINAL_RESULT_SLOW_RETRY_MS = 2000
  const TOURNAMENT_FINAL_RESULT_SLOW_RETRY_MAX_ATTEMPTS = 6

  function clearTournamentFinalResultPendingRetry(): void {
    if (tournamentFinalResultPendingRetryTimerId !== null) {
      window.clearTimeout(tournamentFinalResultPendingRetryTimerId)
      tournamentFinalResultPendingRetryTimerId = null
    }
    tournamentFinalResultFastRetryCount = 0
    tournamentFinalResultSlowRetryCount = 0
  }

  // matchEnded.awardedPrizeAmount е structurally null за турнирни стаи (виж
  // payoutMatchWinners exclusion в server/src/index.ts) — единственият
  // authoritative източник за реално начислената награда е
  // viewer.myPrizeAmount от tournament detail.
  async function loadTournamentFinalResultPrizeInfo(tournamentId: string, finalMatchId: string): Promise<void> {
    if (tournamentFinalResultFetchInFlight) return
    tournamentFinalResultFetchInFlight = true
    try {
      const detail = await options.fetchTournamentDetail(tournamentId)
      if (detail === null || tournamentFinalResultMatchId !== finalMatchId) return
      if (detail.viewer.myPrizeAmount !== null) {
        tournamentFinalResultPrizeAmount = detail.viewer.myPrizeAmount
        clearTournamentFinalResultPendingRetry()
        scheduleActiveRoomRender()
        return
      }
      const scheduleRetry = (delayMs: number): void => {
        tournamentFinalResultPendingRetryTimerId = window.setTimeout(() => {
          tournamentFinalResultPendingRetryTimerId = null
          if (tournamentFinalResultMatchId === finalMatchId) {
            void loadTournamentFinalResultPrizeInfo(tournamentId, finalMatchId)
          }
        }, delayMs)
      }
      if (tournamentFinalResultFastRetryCount < TOURNAMENT_FINAL_RESULT_FAST_RETRY_MAX_ATTEMPTS) {
        tournamentFinalResultFastRetryCount += 1
        scheduleRetry(TOURNAMENT_FINAL_RESULT_FAST_RETRY_MS)
        return
      }
      if (tournamentFinalResultSlowRetryCount < TOURNAMENT_FINAL_RESULT_SLOW_RETRY_MAX_ATTEMPTS) {
        tournamentFinalResultSlowRetryCount += 1
        scheduleRetry(TOURNAMENT_FINAL_RESULT_SLOW_RETRY_MS)
        return
      }
      // И двете bounded фази са изчерпани — спри окончателно, без повече
      // fetch-ове. Popup-ът остава на "Наградата се обработва.".
    } finally {
      tournamentFinalResultFetchInFlight = false
    }
  }

  // Phase 3B: ползва controlledSeat (НЕ perspectiveSeat `seat`) — spectator
  // (controlledSeat=null) винаги получава null тук, независимо от кой е
  // визуално "bottom". Виж §2/§11 брифа — това е единствения source на
  // bot-takeover-popup/countdown-bot-check решенията по-долу.
  function getLocalSeatSnapshot(): RoomSeatSnapshot | null {
    if (!activeRoomState || activeRoomState.controlledSeat === null) {
      return null
    }

    return activeRoomState.seats.find((seat) => seat.seat === activeRoomState!.controlledSeat) ?? null
  }

  function formatCoinAmount(value: number): string {
    return value.toLocaleString('bg-BG')
  }

  function isMatchEndedState(): boolean {
    if (!activeRoomState) {
      return false
    }

    return (
      activeRoomState.roomStatus === 'finished' ||
      activeRoomState.game?.authoritativePhase === 'match-ended' ||
      activeRoomState.game?.matchEnded != null
    )
  }

  function shouldWarnBeforeLeavingActiveRoom(): boolean {
    if (!activeRoomState) {
      return false
    }

    return activeRoomState.roomStatus !== null && !isMatchEndedState()
  }

  function renderFloatingLeaveButton(): string {
    if (isPhoneLayoutViewport()) {
      return renderActiveRoomMobileActionBar()
    }

    return renderActiveRoomDesktopActionBar()
  }

  function renderLeavePenaltyWarning(): string {
    if (!activeRoomState) {
      return ''
    }

    const phase = activeRoomState.game?.authoritativePhase ?? null
    const isPlayingPhase =
      phase === 'cutting' ||
      phase === 'deal-first-3' ||
      phase === 'deal-next-2' ||
      phase === 'bidding' ||
      phase === 'deal-last-3' ||
      phase === 'playing' ||
      phase === 'scoring'
    const extraPenaltyAmount = activeRoomState.stake
    const totalLossAmount = activeRoomState.stake + extraPenaltyAmount

    const bodyHtml = activeRoomState.isGuestTrial
      ? `
          <div style="font-size:24px;line-height:1.18;font-weight:900;color:#f8fafc;">
            Напускане на играта
          </div>
          <div style="margin-top:12px;font-size:15px;line-height:1.55;color:#d4d4d8;">
            Сигурен ли си, че искаш да напуснеш играта?
          </div>
        `
      : isPlayingPhase
      ? `
          <div style="font-size:12px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#f6d36b;margin-bottom:10px;">
            Предупреждение
          </div>
          <div style="font-size:24px;line-height:1.18;font-weight:900;color:#f8fafc;">
            Напускане на масата
          </div>
          <div style="margin-top:12px;font-size:15px;line-height:1.55;color:#d4d4d8;">
            Залогът вече е платен. Ако напуснеш сега, губиш залога
            <strong style="color:#f6d36b;">${formatCoinAmount(activeRoomState.stake)}</strong>
            жълтици плюс още толкова като санкция. Обща загуба:
            <strong style="color:#f6d36b;">${formatCoinAmount(totalLossAmount)}</strong>
            жълтици.
          </div>
        `
      : `
          <div style="font-size:24px;line-height:1.18;font-weight:900;color:#f8fafc;">
            Напускане на стаята
          </div>
          <div style="margin-top:12px;font-size:15px;line-height:1.55;color:#d4d4d8;">
            Сигурен ли си, че искаш да напуснеш стаята?
          </div>
        `

    const confirmLabel = !activeRoomState.isGuestTrial && isPlayingPhase ? 'Напусни и плати' : 'Напусни'

    return `
      <div
        data-active-room-leave-warning="1"
        style="
          position:fixed;
          inset:0;
          z-index:11000;
          display:flex;
          align-items:center;
          justify-content:center;
          padding:22px;
          box-sizing:border-box;
          background:rgba(0,0,0,0.68);
          font-family:Inter, system-ui, sans-serif;
        "
      >
        <div
          style="
            width:min(92vw, 460px);
            border:1px solid rgba(251,191,36,0.34);
            border-radius:18px;
            padding:26px;
            background:linear-gradient(180deg, rgba(24,24,27,0.98) 0%, rgba(9,9,11,0.98) 100%);
            box-shadow:0 28px 80px rgba(0,0,0,0.54);
            color:#f8fafc;
            text-align:left;
          "
        >
          ${bodyHtml}

          <div
            style="
              margin-top:24px;
              display:flex;
              justify-content:flex-end;
              gap:12px;
              flex-wrap:wrap;
            "
          >
            <button
              type="button"
              data-active-room-leave-cancel="1"
              style="
                border:1px solid rgba(212,212,216,0.22);
                border-radius:12px;
                padding:12px 16px;
                background:rgba(39,39,42,0.92);
                color:#f4f4f5;
                font-size:14px;
                font-weight:900;
                cursor:pointer;
              "
            >
              Остани
            </button>

            <button
              type="button"
              data-active-room-leave-confirm="1"
              style="
                border:1px solid rgba(251,191,36,0.55);
                border-radius:12px;
                padding:12px 16px;
                background:linear-gradient(180deg, #f6d36b 0%, #c98b1a 100%);
                color:#171717;
                font-size:14px;
                font-weight:900;
                cursor:pointer;
                box-shadow:0 14px 30px rgba(0,0,0,0.28);
              "
            >
              ${confirmLabel}
            </button>
          </div>
        </div>
      </div>
    `
  }

  function closeActiveRoomSettingsPanel(): void {
    document.body.querySelector('[data-active-room-settings-backdrop="1"]')?.remove()
    document.body
      .querySelector('[data-active-room-settings-button="1"]')
      ?.setAttribute('aria-expanded', 'false')
  }

  // "Настройки" panel от ⚙️ бутона до "Изход" (mobile и desktop). Toggle-ът обновява
  // само собствения си бутон — без re-render на масата.
  function openActiveRoomSettingsPanel(): void {
    if (document.body.querySelector('[data-active-room-settings-backdrop="1"]')) {
      return
    }

    const placement = document.body.querySelector('[data-active-room-mobile-action-bar="1"]')
      ? 'mobile'
      : 'desktop'
    document.body.insertAdjacentHTML('beforeend', renderActiveRoomSettingsPanel(isGameSoundsEnabled(), placement))
    document.body
      .querySelector('[data-active-room-settings-button="1"]')
      ?.setAttribute('aria-expanded', 'true')

    const backdrop = document.body.querySelector<HTMLElement>('[data-active-room-settings-backdrop="1"]')
    backdrop?.addEventListener('click', (event) => {
      if (event.target === backdrop) {
        closeActiveRoomSettingsPanel()
      }
    })
    backdrop
      ?.querySelector('[data-active-room-settings-close="1"]')
      ?.addEventListener('click', closeActiveRoomSettingsPanel)

    const toggle = backdrop?.querySelector<HTMLButtonElement>('[data-active-room-game-sounds-toggle="1"]')
    toggle?.addEventListener('click', () => {
      const nextEnabled = !isGameSoundsEnabled()
      setGameSoundsEnabled(nextEnabled)
      const state = renderGameSoundsToggleState(nextEnabled)
      toggle.setAttribute('aria-checked', nextEnabled ? 'true' : 'false')
      toggle.style.borderColor = state.borderColor
      toggle.style.background = state.background
      toggle.style.color = state.color
      toggle.textContent = state.label
    })
  }

  function removeLeaveButton(): void {
    closeActiveRoomSettingsPanel()
    removeConnectionBanner()
    document.body.querySelector('[data-active-room-leave-button="1"]')?.remove()
    document.body.querySelector('[data-active-room-mobile-action-bar="1"]')?.remove()
    document.body.querySelector('[data-active-room-desktop-action-bar="1"]')?.remove()
    // Warning-ът живее в options.root (не document.body), но трябва да умре
    // заедно с останалия leave UI на всяко от местата, откъдето тази функция
    // вече се вика (match-ended, room exit/reset) — иначе би останал stale
    // DOM node И stale lastLeaveWarningHtml кеш, разчитайки единствено на
    // бъдещ options.root.innerHTML wipe, който не е гарантиран тук.
    options.root.querySelector('[data-active-room-leave-warning="1"]')?.remove()
    lastLeaveWarningHtml = null
  }

  function syncLeaveControls(): void {
    // §13 брифа: spectator action bar е ВИНАГИ само ⚙️ Настройки + Изход,
    // във всяка фаза вкл. match-ended — за разлика от participant, чийто
    // floating "Изход" се крие на match-ended (екранът там вече има
    // собствени "Към лобито"/"Преиграй" бутони, виж §18/renderMatchEndedScreen).
    const shouldHideForMatchEnded =
      isMatchEndedState() && activeRoomState?.viewerRole !== 'spectator'
    if (!activeRoomState || shouldHideForMatchEnded) {
      removeLeaveButton()
      return
    }

    if (!document.body.querySelector('[data-active-room-leave-button="1"]')) {
      document.body.insertAdjacentHTML('beforeend', renderFloatingLeaveButton())
      document.body
        .querySelector<HTMLButtonElement>('[data-active-room-leave-button="1"]')
        ?.addEventListener('click', () => {
          if (!activeRoomState) {
            return
          }

          // §14 брифа: spectator "Изход" НИКОГА не минава през
          // leaveActiveRoom (penalty warning/participant leave semantics) —
          // optimistic local cleanup веднага, независимо от connection
          // state (deterministic UX, не чака server ACK).
          if (activeRoomState.viewerRole === 'spectator') {
            options.onSpectatorExitRequested(activeRoomState.roomId)
            return
          }

          if (!options.isConnected()) {
            activeRoomState.errorText = 'Няма връзка със сървъра.'
            scheduleActiveRoomRender()
            return
          }

          requestActiveRoomLeave()
        })
      document.body
        .querySelector<HTMLButtonElement>('[data-active-room-settings-button="1"]')
        ?.addEventListener('click', () => {
          if (document.body.querySelector('[data-active-room-settings-backdrop="1"]')) {
            closeActiveRoomSettingsPanel()
          } else {
            openActiveRoomSettingsPanel()
          }
        })
    }

    const existingWarningHost = options.root.querySelector<HTMLElement>(
      '[data-active-room-leave-warning="1"]',
    )

    if (!activeRoomState.leavePenaltyWarningOpen) {
      existingWarningHost?.remove()
      lastLeaveWarningHtml = null
      return
    }

    const html = renderLeavePenaltyWarning()

    if (existingWarningHost && html === lastLeaveWarningHtml) {
      return
    }

    if (existingWarningHost) {
      existingWarningHost.outerHTML = html
    } else {
      options.root.insertAdjacentHTML('beforeend', html)
    }

    // outerHTML/insertAdjacentHTML създават НОВ node — старата referenced
    // node (ако имаше) е вече detached, затова re-query-ваме fresh преди да
    // cache-нем и bind-нем. Cache-ваме HTML-а само СЛЕД потвърдено успешен
    // DOM materialization — ако fresh host по някаква причина липсва, НЕ
    // cache-ваме нищо, за да не заклещим DOM/cache в перманентно
    // разминаване (следващият sync ще опита пак от нулата).
    const freshWarningHost = options.root.querySelector<HTMLElement>(
      '[data-active-room-leave-warning="1"]',
    )

    if (!freshWarningHost) {
      return
    }

    lastLeaveWarningHtml = html
    freshWarningHost.addEventListener('click', (event) => {
      const target = event.target as HTMLElement
      if (target.closest('[data-active-room-leave-cancel="1"]')) {
        if (!activeRoomState) {
          return
        }

        activeRoomState.leavePenaltyWarningOpen = false
        scheduleActiveRoomRender()
        return
      }

      if (target.closest('[data-active-room-leave-confirm="1"]')) {
        if (!activeRoomState) {
          return
        }

        if (!options.isConnected()) {
          activeRoomState.errorText = 'Няма връзка със сървъра.'
          activeRoomState.leavePenaltyWarningOpen = false
          scheduleActiveRoomRender()
          return
        }

        activeRoomState.leavePenaltyWarningOpen = false
        options.leaveActiveRoom(activeRoomState.roomId, true)
      }
    })
  }

  function requestActiveRoomLeave(): void {
    if (!activeRoomState) {
      return
    }

    if (!options.isConnected()) {
      activeRoomState.errorText = 'Няма връзка със сървъра.'
      activeRoomState.leavePenaltyWarningOpen = false
      scheduleActiveRoomRender()
      return
    }

    if (shouldWarnBeforeLeavingActiveRoom()) {
      activeRoomState.leavePenaltyWarningOpen = true
      scheduleActiveRoomRender()
      return
    }

    options.leaveActiveRoom(activeRoomState.roomId)
  }

  function renderPersistentBotTakeoverPopup(): string {
    return `
      <div
        data-bot-takeover-overlay="1"
        style="
          position:fixed;
          inset:0;
          z-index:10000;
          display:flex;
          align-items:center;
          justify-content:center;
          background:rgba(2,6,23,0.62);
          font-family:Inter, system-ui, sans-serif;
        "
      >
        <div style="
          width:min(88vw, 480px);
          background:rgba(15,23,42,0.98);
          border:1px solid rgba(148,163,184,0.22);
          border-radius:24px;
          padding:32px 28px;
          box-shadow:0 32px 72px rgba(0,0,0,0.42);
          text-align:center;
        ">
          <img
            src="/images/ui/robot_100x100.png"
            alt="Robot"
            style="
              width:64px;
              height:64px;
              object-fit:contain;
              margin-bottom:18px;
              filter:drop-shadow(0 10px 18px rgba(0,0,0,0.28));
            "
          >
          <div style="
            color:#f8fafc;
            font-size:18px;
            font-weight:700;
            line-height:1.5;
            margin-bottom:28px;
          ">
            Поради изтичане на времето за реакция,<br>играта беше поета от робот.
          </div>
          <button
            type="button"
            data-bot-takeover-dismiss="1"
            style="
              border:0;
              border-radius:14px;
              padding:14px 32px;
              background:linear-gradient(180deg,#3b82f6 0%,#1d4ed8 100%);
              color:#fff;
              font-size:16px;
              font-weight:800;
              cursor:pointer;
              font-family:inherit;
              box-shadow:0 8px 20px rgba(29,78,216,0.32);
            "
          >
            Върни се
          </button>
        </div>
      </div>
    `
  }

  function removePersistentBotTakeoverPopup(): void {
    document.body.querySelector('[data-bot-takeover-overlay="1"]')?.remove()
  }

  function removeSeatPanels(): void {
    document.body.querySelector('[data-seat-panels-host="1"]')?.remove()
    removeMobilePhraseOverlay()
    removeBiddingPopupOverlay()
  }

  const BIDDING_POPUP_HOST_ATTR = 'data-bidding-popup-host'

  // Bid popup живее в собствен host, синхронизиран с incremental DOM
  // diffing — same причина/похват като bottom-hand card buttons
  // (renderPlayingScreen.ts): submitBidActionFromUi разчита изцяло на
  // нативния 'click' event; ако options.root.innerHTML rewrite-ва popup-а
  // между pointerdown/pointerup на потребителя (напр. при room_snapshot
  // по време на активен bidding turn), браузърът не синтезира 'click' на
  // detached node-а и tap-ът се губи. Popup структурата е statична
  // (същите tiles) докато е visible, затова diff-ът само patch-ва
  // disabled/style атрибути на съществуващи бутони; rebuild само при
  // появяване/изчезване/промяна в набора активни бутони.
  function syncBiddingPopupOverlay(html: string): void {
    if (html === '') {
      removeBiddingPopupOverlay()
      return
    }

    let host = document.body.querySelector<HTMLDivElement>(`[${BIDDING_POPUP_HOST_ATTR}]`)
    if (!host) {
      host = document.createElement('div')
      host.setAttribute(BIDDING_POPUP_HOST_ATTR, '1')
      document.body.appendChild(host)
      host.innerHTML = html
      return
    }

    const temp = document.createElement('div')
    temp.innerHTML = html

    const newPopup = temp.querySelector<HTMLElement>('[data-bidding-popup="1"]')
    const existingPopup = host.querySelector<HTMLElement>('[data-bidding-popup="1"]')

    if (!newPopup || !existingPopup) {
      host.innerHTML = html
      return
    }

    const buttonKey = (btn: HTMLElement) => btn.dataset.bidAction ?? btn.dataset.bidSuit ?? ''
    const newButtons = Array.from(newPopup.querySelectorAll<HTMLButtonElement>('button[data-bid-action], button[data-bid-suit]'))
    const existingButtons = Array.from(existingPopup.querySelectorAll<HTMLButtonElement>('button[data-bid-action], button[data-bid-suit]'))
    const newKeys = new Set(newButtons.map(buttonKey))
    const existingKeys = new Set(existingButtons.map(buttonKey))
    const sameButtonSet = newKeys.size === existingKeys.size && [...newKeys].every((k) => existingKeys.has(k))

    if (!sameButtonSet) {
      host.innerHTML = html
      return
    }

    // Патчваме popup wrapper-а (opacity/transform/filter/pointer-events —
    // enter animation и pending-submission state) и всеки бутон, без да
    // пресъздаваме DOM node-овете.
    for (const attr of ['data-bidding-popup-enter', 'data-bidding-popup-final-opacity', 'data-bidding-popup-final-filter', 'data-bidding-popup-stage-scale']) {
      const newValue = newPopup.getAttribute(attr)
      if (newValue !== null && existingPopup.getAttribute(attr) !== newValue) {
        existingPopup.setAttribute(attr, newValue)
      }
    }
    const newPopupStyle = newPopup.getAttribute('style') ?? ''
    if (existingPopup.getAttribute('style') !== newPopupStyle) {
      existingPopup.setAttribute('style', newPopupStyle)
    }

    for (const newButton of newButtons) {
      const key = buttonKey(newButton)
      const existingButton = existingButtons.find((b) => buttonKey(b) === key)
      if (!existingButton) continue

      if (existingButton.disabled !== newButton.disabled) {
        existingButton.disabled = newButton.disabled
      }
      const newButtonStyle = newButton.getAttribute('style') ?? ''
      if (existingButton.getAttribute('style') !== newButtonStyle) {
        existingButton.setAttribute('style', newButtonStyle)
      }
    }
  }

  function removeBiddingPopupOverlay(): void {
    document.body.querySelector(`[${BIDDING_POPUP_HOST_ATTR}]`)?.remove()
  }

  // Атрибути, които сравнението за highlight patch пропуска, защото се
  // синхронизират отделно: подсветката (тук) и countdown fill-ът (diff-ът в
  // syncSeatPanels, вкл. рестарта при нов ход).
  function getSeatPanelHighlightIgnoredAttributes(element: Element): ReadonlySet<string> | null {
    if (element.hasAttribute('data-active-room-seat-anchor')) return SEAT_PANEL_ANCHOR_IGNORED_ATTRIBUTES
    if (element.hasAttribute('data-seat-profile-card')) return SEAT_PANEL_PROFILE_CARD_IGNORED_ATTRIBUTES
    if (element.hasAttribute('data-seat-countdown-fill')) return SEAT_PANEL_COUNTDOWN_FILL_IGNORED_ATTRIBUTES
    return null
  }

  function areSeatPanelAttributesEquivalent(current: Element, next: Element): boolean {
    // Gift overlay slot-ът се мутира отвън (syncTableGiftOverlays /
    // hideTableGiftOverlayNode) и full rebuild-ът също го запазва — затова
    // при него сравняваме само ключа на seat-а.
    if (next.hasAttribute('data-seat-gift-overlay') || current.hasAttribute('data-seat-gift-overlay')) {
      return current.getAttribute('data-seat-gift-overlay') === next.getAttribute('data-seat-gift-overlay')
    }

    const ignored = getSeatPanelHighlightIgnoredAttributes(next)
    let compared = 0
    for (const attr of Array.from(next.attributes)) {
      if (ignored?.has(attr.name)) continue
      if (current.getAttribute(attr.name) !== attr.value) return false
      compared += 1
    }
    let currentCount = 0
    for (const attr of Array.from(current.attributes)) {
      if (!ignored?.has(attr.name)) currentCount += 1
    }
    return currentCount === compared
  }

  function areSeatPanelNodesEquivalentIgnoringHighlight(current: Node, next: Node): boolean {
    if (current.nodeType !== next.nodeType) return false
    if (next.nodeType !== Node.ELEMENT_NODE) {
      return current.nodeValue === next.nodeValue
    }

    const currentElement = current as Element
    const nextElement = next as Element
    if (currentElement.tagName !== nextElement.tagName) return false
    if (!areSeatPanelAttributesEquivalent(currentElement, nextElement)) return false

    // Съдържанието на тези wrapper-и се синхронизира от diff-а в
    // syncSeatPanels (балончета, ветрила) или отвън (gift overlay).
    for (const attr of SEAT_PANEL_DIFFED_CONTENT_ATTRIBUTES) {
      if (nextElement.hasAttribute(attr)) return true
    }

    return areSeatPanelChildNodesEquivalentIgnoringHighlight(currentElement, nextElement)
  }

  function areSeatPanelChildNodesEquivalentIgnoringHighlight(current: Node, next: Node): boolean {
    const currentChildren = current.childNodes
    const nextChildren = next.childNodes
    if (currentChildren.length !== nextChildren.length) return false
    for (let index = 0; index < nextChildren.length; index += 1) {
      if (!areSeatPanelNodesEquivalentIgnoringHighlight(currentChildren[index]!, nextChildren[index]!)) {
        return false
      }
    }
    return true
  }

  function isSeatPanelsMarkupEquivalentIgnoringHighlight(host: HTMLElement, temp: DocumentFragment): boolean {
    // Самият host носи собствени атрибути (data-seat-panels-host, mobile
    // z-index) — сравняваме само съдържанието му.
    return areSeatPanelChildNodesEquivalentIgnoringHighlight(host, temp)
  }

  function applySeatPanelHighlightAttributes(existingAnchor: HTMLElement, nextAnchor: HTMLElement): void {
    const nextHighlighted = nextAnchor.getAttribute('data-seat-highlighted')
    if (nextHighlighted === null) {
      existingAnchor.removeAttribute('data-seat-highlighted')
    } else if (existingAnchor.getAttribute('data-seat-highlighted') !== nextHighlighted) {
      existingAnchor.setAttribute('data-seat-highlighted', nextHighlighted)
    }

    const existingCard = existingAnchor.querySelector<HTMLElement>('[data-seat-profile-card]')
    const nextCard = nextAnchor.querySelector<HTMLElement>('[data-seat-profile-card]')
    if (!existingCard || !nextCard) return
    const nextStyle = nextCard.getAttribute('style')
    if (nextStyle === null) {
      existingCard.removeAttribute('style')
    } else if (existingCard.getAttribute('style') !== nextStyle) {
      existingCard.setAttribute('style', nextStyle)
    }
  }

  function syncSeatPanels(html: string): void {
    let host = document.body.querySelector<HTMLDivElement>('[data-seat-panels-host="1"]')

    // hasChildNodes() вместо innerHTML.length > 0 — същият резултат (host-ът
    // се пълни само през innerHTML, който не създава празни text node-ове),
    // без да сериализира цялото поддърво при всяко извикване.
    if (host && host.hasChildNodes()) {
      // <template> парсва в инертен документ: временните <img> (аватари,
      // карти) не стартират зареждане, нищо не се стилизира. Възлите се
      // четат само за сравнение; единственият преместен в host-а е
      // countdown fill-ът (adoption-ът е автоматичен).
      const template = document.createElement('template')
      template.innerHTML = html
      const temp = template.content
      let ok = true
      const anchorPairs: Array<{ existing: HTMLElement; next: HTMLElement }> = []
      let highlightChanged = false

      // Force full rebuild if any seat's avatarUrl changed. Смяна САМО на
      // подсветката (всеки ход в bidding/playing) се patch-ва на място по-долу.
      for (const anchor of Array.from(temp.querySelectorAll<HTMLElement>('[data-active-room-seat-anchor]'))) {
        const seatKey = anchor.getAttribute('data-active-room-seat-anchor')!
        const existing = host.querySelector<HTMLElement>(`[data-active-room-seat-anchor="${seatKey}"]`)
        if (
          !existing ||
          existing.getAttribute('data-seat-avatar-url') !== anchor.getAttribute('data-seat-avatar-url')
        ) {
          ok = false
          break
        }
        anchorPairs.push({ existing, next: anchor })
        if (existing.getAttribute('data-seat-highlighted') !== anchor.getAttribute('data-seat-highlighted')) {
          highlightChanged = true
        }
      }

      // Преди: всяка смяна на data-seat-highlighted -> full rebuild на целия
      // host (повторно парсване, нов <style> с @keyframes, нови аватари и
      // ветрила) при всеки ход. Сега: ако новият markup е идентичен с текущия
      // DOM във всичко, освен подсветката (атрибута на anchor-а + style на
      // профилното каре) и регионите, които diff-ът по-долу синхронизира
      // сам, patch-ваме само тези два атрибута. При КАКВАТО И ДА Е друга
      // разлика (име, ниво, dealer badge, cutter badge, позиция, gift икона,
      // <style>, ...) остава старото поведение — full rebuild — така
      // patch-ът никога не оставя остарял панел, който rebuild-ът би поправил.
      if (ok && highlightChanged) {
        // Активна countdown лента без ключ: diff-ът по-долу не може да
        // различи нов ход от продължаващ (рестартът е по data-countdown-key),
        // а full rebuild винаги я стартира наново — пазим старото поведение.
        const hasUnkeyedActiveCountdown = Array.from(
          temp.querySelectorAll<HTMLElement>('[data-seat-countdown-fill]'),
        ).some((fill) => fill.getAttribute('data-countdown-active') === '1' && !fill.getAttribute('data-countdown-key'))

        if (!hasUnkeyedActiveCountdown && isSeatPanelsMarkupEquivalentIgnoringHighlight(host, temp)) {
          for (const { existing, next } of anchorPairs) {
            applySeatPanelHighlightAttributes(existing, next)
          }
        } else {
          ok = false
        }
      }

      // Update countdown fill styles — only restart animation when the countdown key changes.
      // Same key = same turn still running, let CSS animation continue undisturbed.
      for (const fill of Array.from(temp.querySelectorAll<HTMLElement>('[data-seat-countdown-fill]'))) {
        const seat = fill.getAttribute('data-seat-countdown-fill')!
        const existing = host.querySelector<HTMLElement>(`[data-seat-countdown-fill="${seat}"]`)
        if (!existing) { ok = false; break }
        const newKey = fill.getAttribute('data-countdown-key') ?? ''
        const existingKey = existing.getAttribute('data-countdown-key') ?? ''
        const newActive = fill.getAttribute('data-countdown-active') ?? '0'
        const existingActive = existing.getAttribute('data-countdown-active') ?? '0'
        const sameCountdown = newKey !== '' && newKey === existingKey
        if (!sameCountdown || newActive !== existingActive) {
          const newStyle = fill.getAttribute('style') ?? ''
          if (newKey !== existingKey && newActive === '1') {
            // Нов ход на същия seat: идентичен style string (напр. същият
            // animation-delay) не би рестартирал CSS анимацията — подменяме
            // fill елемента с новия (празен div, без външни референции):
            // нов елемент винаги стартира CSS анимацията наново, от позицията
            // на новия deadline. Преди: animation='none' + offsetWidth —
            // принудителен style/layout на целия документ при всеки ход.
            existing.replaceWith(fill)
            continue
          }
          if (newKey !== existingKey) existing.setAttribute('data-countdown-key', newKey)
          if (newActive !== existingActive) existing.setAttribute('data-countdown-active', newActive)
          if (existing.getAttribute('style') !== newStyle) {
            existing.setAttribute('style', newStyle)
          }
        }
      }

      // Update bid bubble wrappers (innerHTML only)
      if (ok) {
        for (const bHost of Array.from(temp.querySelectorAll<HTMLElement>('[data-seat-bid-bubble]'))) {
          const seat = bHost.getAttribute('data-seat-bid-bubble')!
          const existing = host.querySelector<HTMLElement>(`[data-seat-bid-bubble="${seat}"]`)
          if (!existing) { ok = false; break }
          if (existing.innerHTML !== bHost.innerHTML) {
            existing.innerHTML = bHost.innerHTML
          }
        }
      }

      // Update declaration bubble wrappers (innerHTML only)
      if (ok) {
        for (const bHost of Array.from(temp.querySelectorAll<HTMLElement>('[data-seat-declaration-bubble]'))) {
          const seat = bHost.getAttribute('data-seat-declaration-bubble')!
          const existing = host.querySelector<HTMLElement>(`[data-seat-declaration-bubble="${seat}"]`)
          if (!existing) { ok = false; break }
          if (existing.innerHTML !== bHost.innerHTML) {
            existing.innerHTML = bHost.innerHTML
          }
        }
      }

      // Update emoji bubble wrappers (innerHTML only) — сравняваме по
      // data-emoji-reaction-key (стабилен за живота на конкретната
      // reaction instance), не по цялото innerHTML, защото
      // animation-delay в markup-а се преизчислява от elapsedMs при
      // всеки render и би различавал string-и дори за СЪЩАТА активна
      // reaction. Replacement само когато ключът реално се е сменил (нова
      // reaction) — иначе <img> DOM node-ът остава недокоснат и animated
      // webp playback-ът не се рестартира.
      if (ok) {
        for (const bHost of Array.from(temp.querySelectorAll<HTMLElement>('[data-seat-emoji-bubble]'))) {
          const seat = bHost.getAttribute('data-seat-emoji-bubble')!
          const existing = host.querySelector<HTMLElement>(`[data-seat-emoji-bubble="${seat}"]`)
          if (!existing) { ok = false; break }
          const newKey = bHost.querySelector<HTMLElement>('[data-emoji-reaction-key]')
            ?.getAttribute('data-emoji-reaction-key') ?? null
          const existingKey = existing.querySelector<HTMLElement>('[data-emoji-reaction-key]')
            ?.getAttribute('data-emoji-reaction-key') ?? null
          if (newKey !== existingKey) {
            existing.innerHTML = bHost.innerHTML
          }
        }
      }

      if (ok) {
        for (const bHost of Array.from(temp.querySelectorAll<HTMLElement>('[data-seat-phrase-bubble]'))) {
          const seat = bHost.getAttribute('data-seat-phrase-bubble')!
          const existing = host.querySelector<HTMLElement>(`[data-seat-phrase-bubble="${seat}"]`)
          if (!existing) { ok = false; break }
          if (existing.innerHTML !== bHost.innerHTML) {
            existing.innerHTML = bHost.innerHTML
          }
        }
      }

      // Update card fan content (innerHTML only)
      if (ok) {
        const newFans = Array.from(temp.querySelectorAll<HTMLElement>('[data-active-room-seat-card-fan]'))
        const existingFans = Array.from(host.querySelectorAll<HTMLElement>('[data-active-room-seat-card-fan]'))
        const newSeats = new Set(newFans.map((f) => f.getAttribute('data-active-room-seat-card-fan')!))
        const existingSeats = new Set(existingFans.map((f) => f.getAttribute('data-active-room-seat-card-fan')!))

        // If fan set differs structurally, fall back to full rebuild
        const setsEqual = newSeats.size === existingSeats.size && [...newSeats].every((s) => existingSeats.has(s))
        if (!setsEqual) {
          ok = false
        } else {
          for (const fan of newFans) {
            const seat = fan.getAttribute('data-active-room-seat-card-fan')!
            const existing = host.querySelector<HTMLElement>(`[data-active-room-seat-card-fan="${seat}"]`)!
            if (existing.innerHTML !== fan.innerHTML) {
              existing.innerHTML = fan.innerHTML
            }
          }
        }
      }

      if (ok) return
    }

    // Full rebuild (first render или structural change — напр. нов card fan
    // seat set при trick completion, промяна на dealer/highlight и т.н.).
    // ROOT CAUSE на intermittent table gift flicker: host.innerHTML = html
    // по-долу пресъздава ЦЯЛОТО seat-panels поддърво, включително
    // [data-seat-gift-overlay] slot-овете — те се връщат към празния,
    // display:none template от renderSeatGiftOverlaySlot(). syncTableGiftOverlays()
    // се извиква СЛЕД целия render pass (от syncActiveRoomOverlayEffects,
    // синхронно в същия JS tick), но между двете DOM мутации overlay-ът
    // реално изчезва и се пресъздава наново — достатъчно, за да позволи на
    // браузъра да paint-не intermediate frame по средата на активен fade
    // transition/layout batch, особено докато countdown/card-fan анимации
    // вече текат паралелно. Затова snapshot-ваме съществуващите gift-overlay
    // nodes ПРЕДИ rebuild-а и ги restore-ваме ВЕДНАГА след него, в СЪЩАТА
    // синхронна функция — overlay-ът никога не е реално празен между двете
    // стъпки, вместо да разчитаме overlay sync-ът да дойде "достатъчно бързо"
    // по-късно в render pass-а.
    const preservedGiftOverlays = host
      ? Array.from(host.querySelectorAll<HTMLElement>('[data-seat-gift-overlay]')).map((node) => ({
          seat: node.getAttribute('data-seat-gift-overlay'),
          transactionId: node.dataset.giftTransactionId,
          innerHTML: node.innerHTML,
          style: node.getAttribute('style'),
        }))
      : []

    if (!host) {
      const el = document.createElement('div')
      el.setAttribute('data-seat-panels-host', '1')
      document.body.appendChild(el)
      host = el
    }
    host.innerHTML = html

    for (const preserved of preservedGiftOverlays) {
      if (!preserved.seat || !preserved.transactionId) continue
      const freshNode = host.querySelector<HTMLElement>(`[data-seat-gift-overlay="${preserved.seat}"]`)
      if (!freshNode) continue
      freshNode.dataset.giftTransactionId = preserved.transactionId
      freshNode.innerHTML = preserved.innerHTML
      if (preserved.style) freshNode.setAttribute('style', preserved.style)
    }
  }

  function patchEmojiOnlyInPanels(html: string): void {
    const host = document.body.querySelector<HTMLElement>('[data-seat-panels-host="1"]')
    if (!host) return
    const temp = document.createElement('div')
    temp.innerHTML = html
    for (const bHost of Array.from(temp.querySelectorAll<HTMLElement>('[data-seat-emoji-bubble]'))) {
      const seat = bHost.getAttribute('data-seat-emoji-bubble')!
      const existing = host.querySelector<HTMLElement>(`[data-seat-emoji-bubble="${seat}"]`)
      if (!existing) continue
      if (existing.innerHTML !== bHost.innerHTML) {
        existing.innerHTML = bHost.innerHTML
      }
    }
    for (const bHost of Array.from(temp.querySelectorAll<HTMLElement>('[data-seat-phrase-bubble]'))) {
      const seat = bHost.getAttribute('data-seat-phrase-bubble')!
      const existing = host.querySelector<HTMLElement>(`[data-seat-phrase-bubble="${seat}"]`)
      if (!existing) continue
      if (existing.innerHTML !== bHost.innerHTML) {
        existing.innerHTML = bHost.innerHTML
      }
    }
  }

  function clearPhraseInPanels(seat: Seat): void {
    const host = document.body.querySelector<HTMLElement>('[data-seat-panels-host="1"]')
    if (!host) return
    const el = host.querySelector<HTMLElement>(`[data-seat-phrase-bubble="${seat}"]`)
    if (el) el.innerHTML = ''
  }

  function clearEmojiInPanels(seat: Seat): void {
    const host = document.body.querySelector<HTMLElement>('[data-seat-panels-host="1"]')
    if (!host) return
    const el = host.querySelector<HTMLElement>(`[data-seat-emoji-bubble="${seat}"]`)
    if (el) el.innerHTML = ''
  }

  function syncPersistentBotTakeoverPopup(): void {
    const localSeatSnapshot = getLocalSeatSnapshot()

    if (!activeRoomState || isMatchEndedState() || !localSeatSnapshot?.isControlledByBot) {
      removePersistentBotTakeoverPopup()
      return
    }

    if (document.body.querySelector('[data-bot-takeover-overlay="1"]')) {
      return
    }

    document.body.insertAdjacentHTML('beforeend', renderPersistentBotTakeoverPopup())

    const dismissBtn = document.body.querySelector<HTMLButtonElement>('[data-bot-takeover-dismiss="1"]')
    dismissBtn?.addEventListener('click', () => {
      if (!activeRoomState) {
        return
      }

      if (!options.isConnected() || awaitingResumeSnapshot) {
        activeRoomState.errorText = awaitingResumeSnapshot
          ? 'Изчаква се актуалното състояние на играта.'
          : 'Няма връзка със сървъра.'
        scheduleActiveRoomRender()
        return
      }

      options.resumeHumanControl(activeRoomState.roomId)
    })
  }

  function getContractSortOptions(): SortDisplayOptions {
    if (!lastKnownWinningBid) return { contract: 'default' }
    if (lastKnownWinningBid.contract === 'no-trumps') return { contract: 'no-trumps' }
    if (lastKnownWinningBid.contract === 'all-trumps') return { contract: 'all-trumps' }
    return { contract: 'suit', trumpSuit: lastKnownWinningBid.trumpSuit! }
  }

  function createSeatCardHtml(seat: RoomSeatSnapshot): string {
    const displayName = seat.isOccupied ? seat.displayName : 'Свободно място'
    const occupancyText = seat.isOccupied
      ? seat.isBot
        ? 'Бот'
        : 'Играч'
      : 'Празно'
    const connectionText = seat.isOccupied
      ? seat.isConnected
        ? 'Свързан'
        : 'Изключен'
      : '—'

    return `
      <div
        style="
          border:1px solid rgba(148,163,184,0.22);
          border-radius:18px;
          padding:16px;
          background:rgba(15,23,42,0.58);
          box-shadow:0 14px 36px rgba(2,6,23,0.28);
        "
      >
        <div
          style="
            display:flex;
            align-items:center;
            justify-content:space-between;
            gap:12px;
            margin-bottom:12px;
          "
        >
          <div
            style="
              font-size:12px;
              font-weight:800;
              letter-spacing:0.08em;
              text-transform:uppercase;
              color:#93c5fd;
            "
          >
            ${SEAT_LABELS[seat.seat]}
          </div>

          <div
            style="
              font-size:11px;
              font-weight:800;
              color:${seat.isOccupied ? '#c4b5fd' : '#94a3b8'};
              text-transform:uppercase;
              letter-spacing:0.06em;
            "
          >
            ${occupancyText}
          </div>
        </div>

        <div
          style="
            display:flex;
            align-items:center;
            gap:12px;
          "
        >
          <div style="position:relative;width:56px;height:56px;flex:0 0 56px;">
            <div
              style="
                width:100%;
                height:100%;
                border-radius:16px;
                background:linear-gradient(180deg, #1e293b 0%, #0f172a 100%);
                border:1px solid rgba(148,163,184,0.24);
                overflow:hidden;
              "
            >
              ${
                seat.avatarUrl
                  ? `<img
                      src="${escapeHtml(seat.avatarUrl)}"
                      alt="${escapeHtml(displayName)}"
                      style="width:100%;height:100%;object-fit:cover;display:block;"
                    />`
                  : `<div
                      style="
                        width:100%;
                        height:100%;
                        display:flex;
                        align-items:center;
                        justify-content:center;
                        color:#94a3b8;
                        font-size:11px;
                        font-weight:800;
                        letter-spacing:0.06em;
                        text-transform:uppercase;
                      "
                    >
                      Аватар
                    </div>`
              }
            </div>
            ${typeof seat.level === 'number' && seat.level >= 1 ? `<div style="position:absolute;right:5px;bottom:5px;display:flex;align-items:center;justify-content:center;padding:0 2px;line-height:1;z-index:1;color:#ffffff;font-size:14px;font-weight:400;text-shadow:-2px -2px 0 #000,0 -2px 0 #000,2px -2px 0 #000,-2px 0 0 #000,2px 0 0 #000,-2px 2px 0 #000,0 2px 0 #000,2px 2px 0 #000;">${Math.trunc(seat.level)}</div>` : ''}
          </div>

          <div style="min-width:0;flex:1 1 auto;">
            <div
              style="
                font-size:16px;
                font-weight:800;
                color:#f8fafc;
                white-space:nowrap;
                overflow:hidden;
                text-overflow:ellipsis;
              "
            >
              ${escapeHtml(displayName)}
            </div>

            <div
              style="
                margin-top:4px;
                font-size:12px;
                color:#cbd5e1;
              "
            >
              ${connectionText}
            </div>
          </div>
        </div>
      </div>
    `
  }

  // Етап 5: точният статус на играч в екрана за изчакване. Онлайн (зелено) — реално
  // наличен; В друга игра (оранжево) — на линия, но още зает; Офлайн (червено) — без
  // връзка; неизвестно (липсва запис или сървърът не може да установи заетостта) —
  // неутрално „Проверка…“, никога подвеждащо „Онлайн“/„Офлайн“.
  function getTournamentRosterStatusDisplay(
    rosterEntry: { isOnline: boolean; presence?: 'online' | 'in_other_game' | 'offline' | 'unknown' } | undefined,
  ): { text: string; color: string } {
    if (rosterEntry === undefined) return { text: 'Проверка…', color: 'rgba(248,250,252,0.55)' }
    const presence = rosterEntry.presence ?? (rosterEntry.isOnline ? 'online' : 'offline')
    switch (presence) {
      case 'online':
        return { text: 'Онлайн', color: '#22c55e' }
      case 'in_other_game':
        return { text: 'В друга игра', color: '#f97316' }
      case 'offline':
        return { text: 'Офлайн', color: '#ef4444' }
      default:
        return { text: 'Проверка…', color: 'rgba(248,250,252,0.55)' }
    }
  }

  // Нов dedicated 3-минутен/pre-game tournament attendance екран (§"НОВ
  // 3-MINUTE WAITING SCREEN" в task spec-а) — заменя старата generic room
  // waiting card. Пълен rebuild само когато roster/state/resolutionKind
  // реално се промени (см. renderKey guard-а в главния render клон по-долу);
  // самият timer текст се patch-ва targeted от syncTournamentAttendanceCountdownDisplay,
  // без нов renderActiveRoomScreen() call всяка секунда.
  function renderTournamentAttendanceScreenHtml(
    tournamentAttendance: NonNullable<typeof activeRoomState>['tournamentAttendance'] & object,
    scoreHudHtml: string,
    mobileLayoutAttribute: string,
    tableBackground: string,
  ): string {
    const isCountdown = tournamentAttendance.state === 'countdown'
    const title = isCountdown
      ? tournamentAttendance.resolutionKind === 'bots_inserted'
        ? 'Липсващите места са запълнени с ботове'
        : 'Всички играчи са на масата'
      : 'Изчакване на играчите'
    const roundLabel = tournamentWaitingRoundLabel(activeRoomState!.tournamentRoundType)
    const botReplacementBySeat = new Map(
      activeRoomState!.tournamentBotReplacements.filter((item) => item.replacementActive).map((item) => [item.seat, item]),
    )
    const teamASeats: Seat[] = ['bottom', 'top']
    const teamBSeats: Seat[] = ['left', 'right']
    const renderTeamRosterHtml = (teamSeats: Seat[], teamLabel: string): string => {
      const rows = teamSeats.map((seat) => {
        const rosterEntry = tournamentAttendance.roster.find((item) => item.seat === seat)
        const isBotReplaced = botReplacementBySeat.has(seat)
        const displayName = rosterEntry?.displayName ?? 'Играч'
        const { text: statusText, color: statusColor } = isBotReplaced
          ? { text: 'БОТ', color: '#facc15' }
          : getTournamentRosterStatusDisplay(rosterEntry)
        return `
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:1px 10px;padding:5px 0;">
            <span style="font-size:13px;font-weight:700;color:#f1f5f9;overflow-wrap:anywhere;min-width:0;">${escapeHtml(displayName)}</span>
            <span style="font-size:11px;font-weight:900;letter-spacing:0.03em;color:${statusColor};flex:0 0 auto;white-space:nowrap;">${statusText}</span>
          </div>
        `
      }).join('')
      return `
        <div style="flex:1;min-width:0;text-align:left;">
          <div style="font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.05em;color:#93c5fd;margin-bottom:4px;">${escapeHtml(teamLabel)}</div>
          ${rows}
        </div>
      `
    }
    const botRuleText = 'Ако играч не се яви до края на времето, мястото му временно ще бъде поето от бот. Играчът може да си поеме мястото, когато се появи.'

    return `
      <div
        ${mobileLayoutAttribute}
        style="
          min-height:100vh;
          width:100%;
          box-sizing:border-box;
          display:flex;
          align-items:center;
          justify-content:center;
          overflow:hidden;
          background:${tableBackground};
          font-family:Inter, system-ui, sans-serif;
        "
      >
        <div
          style="
            width:min(92vw, 540px);
            max-height:calc(100dvh - 32px);
            overflow:auto;
            box-sizing:border-box;
            border:1px solid rgba(255,255,255,0.18);
            border-radius:8px;
            padding:24px;
            background:rgba(15,23,42,0.92);
            color:#f8fafc;
            box-shadow:0 24px 70px rgba(2,6,23,0.45);
            text-align:center;
          "
        >
          <div style="font-size:13px;font-weight:900;text-transform:uppercase;color:#93c5fd;">${escapeHtml(roundLabel)}</div>
          <div style="margin-top:10px;font-size:20px;font-weight:900;line-height:1.3;">${escapeHtml(title)}</div>
          <div style="margin-top:6px;font-size:13px;line-height:1.5;color:rgba(248,250,252,0.65);">Мачът ще започне, когато всички се явят или след изтичане на времето.</div>
          <div data-tournament-attendance-timer="1" style="margin-top:16px;font-size:40px;font-weight:900;color:#facc15;font-variant-numeric:tabular-nums;"></div>
          <div style="margin-top:18px;display:flex;gap:18px;align-items:flex-start;justify-content:center;">
            ${renderTeamRosterHtml(teamASeats, 'Отбор A')}
            <div style="align-self:center;font-size:12px;font-weight:900;color:rgba(248,250,252,0.4);">VS</div>
            ${renderTeamRosterHtml(teamBSeats, 'Отбор Б')}
          </div>
          <div style="margin-top:16px;font-size:13px;line-height:1.5;color:#cbd5e1;">${escapeHtml(botRuleText)}</div>
        </div>
        ${scoreHudHtml}
      </div>
    `
  }

  function getTournamentAttendanceCountdownSeconds(): number {
    const tournamentAttendance = activeRoomState?.tournamentAttendance ?? null
    if (tournamentAttendance === null) return 0
    const snapshotSeconds = tournamentAttendance.state === 'countdown'
      ? tournamentAttendance.startSecondsRemaining
      : tournamentAttendance.secondsRemaining
    if (tournamentAttendanceSnapshotReceivedAtMs === null) return snapshotSeconds
    const elapsedSeconds = Math.max(0, Math.floor((Date.now() - tournamentAttendanceSnapshotReceivedAtMs) / 1000))
    return Math.max(0, snapshotSeconds - elapsedSeconds)
  }

  function syncTournamentAttendanceCountdownDisplay(): void {
    const el = options.root.querySelector<HTMLElement>('[data-tournament-attendance-timer="1"]')
    if (!el) return
    const seconds = Math.max(0, getTournamentAttendanceCountdownSeconds())
    el.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
  }

  function clearTournamentAttendanceTicker(): void {
    if (tournamentAttendanceTickerIntervalId !== null) {
      window.clearInterval(tournamentAttendanceTickerIntervalId)
      tournamentAttendanceTickerIntervalId = null
    }
    tournamentAttendanceTickerRenderKey = null
  }

  function startTournamentAttendanceTicker(): void {
    if (tournamentAttendanceTickerIntervalId !== null) {
      window.clearInterval(tournamentAttendanceTickerIntervalId)
    }
    syncTournamentAttendanceCountdownDisplay()
    tournamentAttendanceTickerIntervalId = window.setInterval(() => {
      syncTournamentAttendanceCountdownDisplay()
    }, 1000)
  }

  function clearScoringCountdownTicker(): void {
    if (scoringCountdownIntervalId === null) {
      scoringVisualCountdownKey = null
      scoringVisualCountdownStartedAt = 0
      return
    }

    window.clearInterval(scoringCountdownIntervalId)
    scoringCountdownIntervalId = null
    scoringVisualCountdownKey = null
    scoringVisualCountdownStartedAt = 0
  }

  function clearStablePhaseRenderKey(): void {
    stablePhaseRenderKey = null
  }

  function clearScoringPresentationGuards(): void {
    playedScoringPresentationKeys.clear()
  }

  function clearRenderStabilityGuards(): void {
    clearStablePhaseRenderKey()
    clearScoringPresentationGuards()
  }

  function getScoringPresentationKey(): string | null {
    const game = activeRoomState?.game ?? null
    const scoring = game?.scoring ?? null
    if (activeRoomState === null || game === null || scoring === null) {
      return null
    }

    return JSON.stringify({
      roomId: activeRoomState.roomId,
      phase: game.authoritativePhase,
      winningBid: scoring.winningBid,
      rawHandPoints: scoring.rawHandPoints,
      rawHandTricksWon: scoring.rawHandTricksWon,
      declarationPoints: scoring.declarationPoints,
      belotePoints: scoring.belotePoints,
      sumPoints: scoring.sumPoints,
      officialRoundPoints: scoring.officialRoundPoints,
      matchTotals: scoring.matchTotals,
      carryOver: scoring.carryOver,
      awardedCarryOver: scoring.awardedCarryOver ?? null,
      outcomeLabel: scoring.outcomeLabel,
      outcomeShortLabel: scoring.outcomeShortLabel,
      counterMultiplier: scoring.counterMultiplier,
      declarations: game.declarations.map((declaration) => ({
        seat: declaration.seat,
        team: declaration.team,
        type: declaration.type,
        points: declaration.points,
        cardIds: declaration.cardIds,
        announced: declaration.announced,
        valid: declaration.valid,
      })),
    })
  }

  function shouldAnimateScoringPresentation(): boolean {
    const key = getScoringPresentationKey()
    if (key === null) {
      return false
    }
    if (playedScoringPresentationKeys.has(key)) {
      return false
    }
    playedScoringPresentationKeys.add(key)
    return true
  }

  function getScoringVisualCountdownKey(): string | null {
    if (
      !activeRoomState ||
      activeRoomState.game?.authoritativePhase !== 'scoring' ||
      !activeRoomState.game.scoring
    ) {
      return null
    }

    return [
      activeRoomState.roomId,
      'scoring',
    ].join(':')
  }

  function syncScoringVisualCountdownState(): void {
    const countdownKey = getScoringVisualCountdownKey()

    if (countdownKey === null) {
      scoringVisualCountdownKey = null
      scoringVisualCountdownStartedAt = 0
      return
    }

    if (scoringVisualCountdownKey === countdownKey) {
      return
    }

    scoringVisualCountdownKey = countdownKey
    scoringVisualCountdownStartedAt = performance.now()
  }

  function getScoringVisualCountdownSeconds(): number {
    syncScoringVisualCountdownState()

    if (
      scoringVisualCountdownKey === null ||
      !Number.isFinite(scoringVisualCountdownStartedAt) ||
      scoringVisualCountdownStartedAt <= 0
    ) {
      return 5
    }

    const elapsedMs = Math.max(0, performance.now() - scoringVisualCountdownStartedAt)
    const remainingMs = Math.max(0, SCORING_VISUAL_COUNTDOWN_MS - elapsedMs)

    return Math.max(1, Math.ceil(remainingMs / 1000))
  }

  function getScoringCountdownText(): string {
    return `${getScoringVisualCountdownSeconds()} сек.`
  }

  function updateScoringCountdownText(): void {
    const countdownElement = options.root.querySelector<HTMLElement>('[data-scoring-countdown="1"]')

    if (countdownElement === null) {
      return
    }

    countdownElement.textContent = getScoringCountdownText()
  }

  function syncScoringCountdownTicker(): void {
    const isScoringPhase = activeRoomState?.game?.authoritativePhase === 'scoring'

    if (!isScoringPhase) {
      clearScoringCountdownTicker()
      return
    }

    updateScoringCountdownText()

    if (scoringCountdownIntervalId !== null) {
      return
    }

    scoringCountdownIntervalId = window.setInterval(() => {
      if (activeRoomState?.game?.authoritativePhase !== 'scoring') {
        clearScoringCountdownTicker()
        return
      }

      updateScoringCountdownText()
    }, 250)
  }

  function getLocalReactionCountdownRemainingMs(): number | null {
    const game = activeRoomState?.game ?? null
    const timerDeadlineAt = game?.timerDeadlineAt ?? null

    if (game === null || timerDeadlineAt === null) {
      return null
    }

    // Phase 3B §10: countdown warning audio е participant-only — spectator
    // (controlledSeat=null) никога не "е на ред", независимо кой е визуално
    // 'bottom'.
    const seat = activeRoomState!.controlledSeat
    if (seat === null) {
      return null
    }
    const localSeatSnapshot = getLocalSeatSnapshot()

    if (localSeatSnapshot?.isBot || localSeatSnapshot?.isControlledByBot) {
      return null
    }

    if (
      game.authoritativePhase === 'cutting' &&
      game.cutting?.cutterSeat === seat &&
      game.cutting.selectedCutIndex === null
    ) {
      const currentCutCycleKey = getCuttingCycleKey(activeRoomState!.roomId, game)

      if (
        currentCutCycleKey !== null &&
        cuttingAnimation.pendingCycleKey !== currentCutCycleKey
      ) {
        return Math.max(0, timerDeadlineAt - sharedServerClock.getServerNow())
      }
    }

    if (
      game.authoritativePhase === 'bidding' &&
      game.bidding?.canSubmitBid &&
      !biddingUiState.pendingBidSent
    ) {
      return Math.max(0, timerDeadlineAt - sharedServerClock.getServerNow())
    }

    if (
      game.authoritativePhase === 'playing' &&
      game.playing?.currentTurnSeat === seat &&
      !playingCache.pendingPlayCardSent
    ) {
      return Math.max(0, timerDeadlineAt - sharedServerClock.getServerNow())
    }

    return null
  }

  function updateReactionCountdownAudio(): void {
    const remainingMs = getLocalReactionCountdownRemainingMs()
    const warningThresholdMs = getReactionWarningThresholdMs(
      resolveHumanTurnTimeoutMs(activeRoomState?.game),
    )
    const shouldPlay =
      remainingMs !== null &&
      remainingMs > 0 &&
      remainingMs <= warningThresholdMs

    options.gameAudio?.syncReactionCountdownWarning(shouldPlay)
  }

  function clearReactionCountdownAudioTicker(): void {
    if (reactionCountdownAudioIntervalId !== null) {
      window.clearInterval(reactionCountdownAudioIntervalId)
      reactionCountdownAudioIntervalId = null
    }

    options.gameAudio?.syncReactionCountdownWarning(false)
  }

  function syncReactionCountdownAudioTicker(): void {
    if (!options.gameAudio) {
      return
    }

    const remainingMs = getLocalReactionCountdownRemainingMs()

    if (remainingMs === null || remainingMs <= 0) {
      clearReactionCountdownAudioTicker()
      return
    }

    updateReactionCountdownAudio()

    if (reactionCountdownAudioIntervalId !== null) {
      return
    }

    reactionCountdownAudioIntervalId = window.setInterval(() => {
      const nextRemainingMs = getLocalReactionCountdownRemainingMs()

      if (nextRemainingMs === null || nextRemainingMs <= 0) {
        clearReactionCountdownAudioTicker()
        return
      }

      updateReactionCountdownAudio()
    }, 200)
  }

  function cancelCuttingAnimationCompletionTimer(): void {
    if (cuttingAnimation.completionTimerId === null) {
      return
    }

    window.clearTimeout(cuttingAnimation.completionTimerId)
    cuttingAnimation.completionTimerId = null
  }

  function clearCuttingAnimationLatch(): void {
    cuttingAnimation.activeCycleKey = null
    cuttingAnimation.activeSelectionKey = null
    cuttingAnimation.renderedSelectionKey = null
    cuttingAnimation.startedAt = 0
    cuttingAnimation.latchedCuttingSnapshot = null
    cuttingAnimation.latchedCutterDisplayName = ''
    cuttingAnimation.latchedDealerSeat = null
    cuttingAnimation.isAnimating = false
    cuttingAnimation.hasCompleted = false
  }

  function clearPendingCutSubmission(): void {
    cuttingAnimation.pendingCycleKey = null
  }

  function resetCuttingAnimationState(): void {
    cancelCuttingAnimationCompletionTimer()
    cuttingAnimation.armedCycleKey = null
    clearPendingCutSubmission()
    clearCuttingAnimationLatch()
  }

  function cancelDealingAnimationCompletionTimer(): void {
    if (dealingAnimation.completionTimerId === null) {
      return
    }

    window.clearTimeout(dealingAnimation.completionTimerId)
    dealingAnimation.completionTimerId = null
  }

  function clearDealingAnimationState(): void {
    cancelDealingAnimationCompletionTimer()
    unmountDealPacketOverlay(firstThreeOverlay)
    options.gameAudio?.clearDealPacketSounds()
    dealingAnimation.activePhaseKey = null
    dealingAnimation.renderedPhaseKey = null
    dealingAnimation.renderedFirstDealSeat = null
    dealingAnimation.startedAt = 0
    dealingAnimation.isAnimating = false
    dealingAnimation.hasCompleted = false
  }

  function scheduleDealingAnimationCompletion(): void {
    if (!dealingAnimation.isAnimating || dealingAnimation.completionTimerId !== null) {
      return
    }

    const remainingMs = Math.max(
      0,
      DEAL_FIRST_THREE_VISUAL_TOTAL_MS - (performance.now() - dealingAnimation.startedAt),
    )

    dealingAnimation.completionTimerId = window.setTimeout(() => {
      dealingAnimation.completionTimerId = null

      if (!activeRoomState || !dealingAnimation.isAnimating) {
        return
      }

      dealingAnimation.isAnimating = false
      dealingAnimation.hasCompleted = true
      unmountDealPacketOverlay(firstThreeOverlay)
      scheduleActiveRoomRender()
    }, remainingMs)
  }

  function cancelDealNextTwoAnimationCompletionTimer(): void {
    if (dealNextTwoAnimation.completionTimerId === null) {
      return
    }
    window.clearTimeout(dealNextTwoAnimation.completionTimerId)
    dealNextTwoAnimation.completionTimerId = null
  }

  function clearDealNextTwoAnimationState(): void {
    cancelDealNextTwoAnimationCompletionTimer()
    unmountDealPacketOverlay(nextTwoOverlay)
    options.gameAudio?.clearDealPacketSounds()
    dealNextTwoAnimation.activePhaseKey = null
    dealNextTwoAnimation.renderedPhaseKey = null
    dealNextTwoAnimation.renderedFirstDealSeat = null
    dealNextTwoAnimation.startedAt = 0
    dealNextTwoAnimation.isAnimating = false
    dealNextTwoAnimation.hasCompleted = false
  }

  function scheduleDealNextTwoAnimationCompletion(): void {
    if (!dealNextTwoAnimation.isAnimating || dealNextTwoAnimation.completionTimerId !== null) {
      return
    }

    const remainingMs = Math.max(
      0,
      DEAL_NEXT_TWO_VISUAL_TOTAL_MS - (performance.now() - dealNextTwoAnimation.startedAt),
    )

    dealNextTwoAnimation.completionTimerId = window.setTimeout(() => {
      dealNextTwoAnimation.completionTimerId = null

      if (!activeRoomState || !dealNextTwoAnimation.isAnimating) {
        return
      }

      dealNextTwoAnimation.isAnimating = false
      dealNextTwoAnimation.hasCompleted = true
      unmountDealPacketOverlay(nextTwoOverlay)
      // If the server has already moved past deal-next-2, trigger a re-render now.
      const postAnimPhase = activeRoomState.game?.authoritativePhase ?? null
      if (postAnimPhase !== null && postAnimPhase !== 'deal-next-2') {
        scheduleActiveRoomRender()
      }
    }, remainingMs)
  }

  function cancelDealLastThreeAnimationCompletionTimer(): void {
    if (dealLastThreeAnimation.completionTimerId === null) {
      return
    }
    window.clearTimeout(dealLastThreeAnimation.completionTimerId)
    dealLastThreeAnimation.completionTimerId = null
  }

  function clearDealLastThreeAnimationState(): void {
    cancelDealLastThreeAnimationCompletionTimer()
    unmountDealPacketOverlay(lastThreeOverlay)
    options.gameAudio?.clearDealPacketSounds()
    dealLastThreeAnimation.activePhaseKey = null
    dealLastThreeAnimation.renderedPhaseKey = null
    dealLastThreeAnimation.renderedFirstDealSeat = null
    dealLastThreeAnimation.startedAt = 0
    dealLastThreeAnimation.isAnimating = false
    dealLastThreeAnimation.hasCompleted = false
  }

  function scheduleDealLastThreeAnimationCompletion(): void {
    if (!dealLastThreeAnimation.isAnimating || dealLastThreeAnimation.completionTimerId !== null) {
      return
    }

    const remainingMs = Math.max(
      0,
      DEAL_LAST_THREE_VISUAL_TOTAL_MS - (performance.now() - dealLastThreeAnimation.startedAt),
    )

    dealLastThreeAnimation.completionTimerId = window.setTimeout(() => {
      dealLastThreeAnimation.completionTimerId = null

      if (!activeRoomState || !dealLastThreeAnimation.isAnimating) {
        return
      }

      dealLastThreeAnimation.isAnimating = false
      dealLastThreeAnimation.hasCompleted = true
      unmountDealPacketOverlay(lastThreeOverlay)
      const postAnimPhase = activeRoomState.game?.authoritativePhase ?? null
      if (postAnimPhase !== null && postAnimPhase !== 'deal-last-3') {
        scheduleActiveRoomRender()
      }
    }, remainingMs)
  }

  function cancelBidWatchdog(): void {
    if (bidWatchdog.bidResponseTimerId !== null) {
      window.clearTimeout(bidWatchdog.bidResponseTimerId)
      bidWatchdog.bidResponseTimerId = null
    }
    if (bidWatchdog.resyncTimeoutId !== null) {
      window.clearTimeout(bidWatchdog.resyncTimeoutId)
      bidWatchdog.resyncTimeoutId = null
    }
    bidWatchdog.resyncRequested = false
    bidWatchdog.resyncAnswered = false
    bidWatchdog.reconnectFallbackTriggered = false
  }

  function handleBidResyncTimedOut(): void {
    bidWatchdog.resyncTimeoutId = null
    if (!activeRoomState || !biddingUiState.pendingBidSent) {
      return
    }
    if (bidWatchdog.reconnectFallbackTriggered) {
      return
    }
    bidWatchdog.reconnectFallbackTriggered = true
    options.forceReconnectForZombieConnection()
  }

  function handleBidWatchdogExpired(): void {
    bidWatchdog.bidResponseTimerId = null
    if (!activeRoomState || !biddingUiState.pendingBidSent) {
      return
    }
    if (bidWatchdog.resyncRequested) {
      return
    }
    bidWatchdog.resyncRequested = true
    options.requestBidResync()
    bidWatchdog.resyncTimeoutId = window.setTimeout(
      handleBidResyncTimedOut,
      BID_RESYNC_RESPONSE_TIMEOUT_MS,
    )
  }

  // При server error, докато обявата чака: error-ът няма корелация с
  // командата (може да е за друго, по-рано изпратено съобщение) — питаме
  // сървъра веднага и отключваме само по отговора на resync-а.
  function requestBidResyncNow(): void {
    if (bidWatchdog.bidResponseTimerId !== null) {
      window.clearTimeout(bidWatchdog.bidResponseTimerId)
      bidWatchdog.bidResponseTimerId = null
    }
    if (bidWatchdog.resyncRequested) {
      return
    }
    bidWatchdog.resyncRequested = true
    options.requestBidResync()
    bidWatchdog.resyncTimeoutId = window.setTimeout(
      handleBidResyncTimedOut,
      BID_RESYNC_RESPONSE_TIMEOUT_MS,
    )
  }

  function startBidResponseWatchdog(): void {
    cancelBidWatchdog()
    bidWatchdog.bidResponseTimerId = window.setTimeout(
      handleBidWatchdogExpired,
      getSubmitWatchdogDelayMs(resolveHumanTurnTimeoutMs(activeRoomState?.game), BID_RESPONSE_WATCHDOG_MS),
    )
  }

  function cancelPlayWatchdog(): void {
    if (playWatchdog.responseTimerId !== null) {
      window.clearTimeout(playWatchdog.responseTimerId)
      playWatchdog.responseTimerId = null
    }
    if (playWatchdog.resyncTimeoutId !== null) {
      window.clearTimeout(playWatchdog.resyncTimeoutId)
      playWatchdog.resyncTimeoutId = null
    }
    playWatchdog.resyncRequested = false
    playWatchdog.resyncAnswered = false
    playWatchdog.rejectedByServer = false
    playWatchdog.reconnectFallbackTriggered = false
  }

  // Незабавна resync заявка (без да чакаме response таймера) — при server
  // error, докато картата чака. Отключването пак минава само през отговора.
  function requestPlayResyncNow(): void {
    if (playWatchdog.responseTimerId !== null) {
      window.clearTimeout(playWatchdog.responseTimerId)
      playWatchdog.responseTimerId = null
    }
    if (playWatchdog.resyncRequested) {
      return
    }
    playWatchdog.resyncRequested = true
    options.requestBidResync()
    playWatchdog.resyncTimeoutId = window.setTimeout(
      handlePlayResyncTimedOut,
      BID_RESYNC_RESPONSE_TIMEOUT_MS,
    )
  }

  function handlePlayResyncTimedOut(): void {
    playWatchdog.resyncTimeoutId = null
    if (!activeRoomState || !playingCache.pendingPlayCardSent) {
      return
    }
    if (playWatchdog.reconnectFallbackTriggered) {
      return
    }
    playWatchdog.reconnectFallbackTriggered = true
    // close -> setConnected(false) отключва ръката; reconnect -> тих resume.
    options.forceReconnectForZombieConnection()
  }

  function handlePlayWatchdogExpired(): void {
    playWatchdog.responseTimerId = null
    if (!activeRoomState || !playingCache.pendingPlayCardSent) {
      return
    }
    // resume_room е идемпотентен; room_resumed + snapshot идват СЛЕД
    // евентуално забавената карта (същият socket, синхронна обработка по
    // ред), затова само те еднозначно показват дали картата е приложена.
    requestPlayResyncNow()
  }

  function submitPlayCardFromUi(roomId: string, cardId: string, declarationKeys?: string[]): boolean {
    if (!activeRoomState) {
      return false
    }

    if (!options.isConnected()) {
      showPlayingInputNotice('Няма връзка със сървъра. Картата не е изиграна.')
      return false
    }

    if (awaitingResumeSnapshot) {
      showPlayingInputNotice('Изчаква се актуалното състояние на играта. Картата не е изиграна.')
      return false
    }

    options.submitPlayCard(roomId, cardId, declarationKeys)
    cancelPlayWatchdog()
    playWatchdog.responseTimerId = window.setTimeout(
      handlePlayWatchdogExpired,
      getSubmitWatchdogDelayMs(resolveHumanTurnTimeoutMs(activeRoomState.game), PLAY_RESPONSE_WATCHDOG_MS),
    )
    return true
  }

  function releasePendingPlayCard(): void {
    cancelPlayWatchdog()
    if (!playingCache.pendingPlayCardSent) {
      return
    }
    playingCache.pendingPlayCardSent = false
    playingCache.pendingPlayCardId = null
    // Неприложена карта = неприложени анонси; сървърният списък е авторитетът.
    playingCache.submittedDeclarationKeys = [...(activeRoomState?.game?.ownDeclarationKeys ?? [])]
  }

  function showPlayingInputNotice(text: string): void {
    document.body.querySelector('[data-playing-input-notice]')?.remove()
    const notice = document.createElement('div')
    notice.setAttribute('data-playing-input-notice', '1')
    notice.setAttribute('data-notice-base-top', String(PLAYING_INPUT_NOTICE_BASE_TOP_PX))
    notice.textContent = text
    notice.style.cssText = [
      'position:fixed',
      'left:50%',
      `top:${getTopNoticeTopPx(PLAYING_INPUT_NOTICE_BASE_TOP_PX)}px`,
      'transform:translateX(-50%)',
      'z-index:10000',
      'max-width:min(92vw,520px)',
      'padding:10px 16px',
      'border-radius:12px',
      'background:rgba(127,29,29,0.92)',
      'border:1px solid rgba(248,113,113,0.4)',
      'color:#fee2e2',
      'font:700 14px/1.35 Inter, system-ui, sans-serif',
      'text-align:center',
      'pointer-events:none',
    ].join(';')
    document.body.appendChild(notice)
    window.setTimeout(() => notice.remove(), 2600)
  }

  function clearBiddingUiState(): void {
    cancelBidWatchdog()
    clearBiddingUiStateFromStore(biddingUiState)
  }

  function clearPendingBidSubmission(): void {
    cancelBidWatchdog()
    clearPendingBidSubmissionFromStore(biddingUiState)
  }

  function addBidBubble(seat: Seat, label: string): void {
    addBidBubbleToState(biddingUiState, seat, label, () => scheduleActiveRoomRender())
  }

  function getBidBubblesForRender() {
    return getBidBubblesForRenderFromStore(biddingUiState)
  }

  function addEmojiBubble(seat: Seat, emojiId: string): void {
    const existing = emojiReactionUiState.timerIds[seat]
    if (existing !== undefined) {
      window.clearTimeout(existing)
    }
    emojiReactionUiState.activeBubbles[seat] = { emojiId, startedAt: performance.now() }
    emojiReactionUiState.timerIds[seat] = window.setTimeout(() => {
      delete emojiReactionUiState.activeBubbles[seat]
      delete emojiReactionUiState.timerIds[seat]
      clearEmojiInPanels(seat)
    }, EMOJI_BUBBLE_DURATION_MS)
  }

  function addPhraseBubble(seat: Seat, phraseId: string): void {
    const existing = phraseReactionUiState.timerIds[seat]
    if (existing !== undefined) {
      window.clearTimeout(existing)
    }
    phraseReactionUiState.activeBubbles[seat] = { phraseId, startedAt: performance.now() }
    phraseReactionUiState.timerIds[seat] = window.setTimeout(() => {
      delete phraseReactionUiState.activeBubbles[seat]
      delete phraseReactionUiState.timerIds[seat]
      clearPhraseInPanels(seat)
      removeMobilePhraseBubbleFromOverlay(seat)
    }, PHRASE_BUBBLE_DURATION_MS)
  }

  function clearEmojiReactionUiState(): void {
    for (const timerId of Object.values(emojiReactionUiState.timerIds)) {
      if (timerId !== undefined) window.clearTimeout(timerId)
    }
    emojiReactionUiState.activeBubbles = {}
    emojiReactionUiState.timerIds = {}
  }

  function clearPhraseReactionUiState(): void {
    for (const timerId of Object.values(phraseReactionUiState.timerIds)) {
      if (timerId !== undefined) window.clearTimeout(timerId)
    }
    phraseReactionUiState.activeBubbles = {}
    phraseReactionUiState.timerIds = {}
  }

  function getEmojiBubblesForRender(): Partial<Record<Seat, SeatEmojiBubble>> | null {
    const result: Partial<Record<Seat, SeatEmojiBubble>> = {}
    for (const [seat, bubble] of Object.entries(emojiReactionUiState.activeBubbles) as [Seat, { emojiId: string; startedAt: number }][]) {
      result[seat] = {
        emojiId: bubble.emojiId,
        elapsedMs: Math.round(performance.now() - bubble.startedAt),
        reactionKey: `${seat}:${bubble.emojiId}:${bubble.startedAt}`,
      }
    }
    return Object.keys(result).length > 0 ? result : null
  }

  function getPhraseBubblesForRender(): Partial<Record<Seat, SeatPhraseBubble>> | null {
    const result: Partial<Record<Seat, SeatPhraseBubble>> = {}
    for (const [seat, bubble] of Object.entries(phraseReactionUiState.activeBubbles) as [Seat, { phraseId: string; startedAt: number }][]) {
      const text = getPhraseReactionText(bubble.phraseId)
      if (text === null) {
        continue
      }
      result[seat] = {
        text,
        elapsedMs: Math.round(performance.now() - bubble.startedAt),
      }
    }
    return Object.keys(result).length > 0 ? result : null
  }

  function renderEmojiPickerHtml(stageScale: number): string {
    const isPhoneLayout = isPhoneLayoutViewport()
    const uiScale = isPhoneLayout ? 1 : stageScale
    const uiScaleKey = `${isPhoneLayout ? 'phone' : 'desktop'}:${uiScale.toFixed(3)}`
    const rows: string[] = []
    for (let i = 1; i <= EMOJI_COUNT; i++) {
      const id = String(i).padStart(2, '0')
      rows.push(`
        <button
          type="button"
          data-emoji-pick="${id}"
          style="
            width:52px;height:52px;border:0;background:transparent;cursor:pointer;
            border-radius:10px;padding:2px;
            display:flex;align-items:center;justify-content:center;
            transition:background 0.12s;
          "
          onmouseenter="this.style.background='rgba(255,255,255,0.15)'"
          onmouseleave="this.style.background='transparent'"
        >
          <img src="${getAnimatedEmojiPreviewUrl(id)}" alt="" style="width:44px;height:44px;object-fit:contain;">
        </button>
      `)
    }
    return `
      <div
        data-emoji-picker="1"
        data-reaction-ui-scale="${uiScaleKey}"
        style="
          position:fixed;
          bottom:${isPhoneLayout ? `${ACTIVE_ROOM_MOBILE_BOTTOM_NAV_HEIGHT + 8}px` : '76px'};
          right:${isPhoneLayout ? '14px' : '16px'};
          top:${isPhoneLayout ? '14px' : 'auto'};
          transform:scale(${uiScale});
          transform-origin:bottom right;
          z-index:9999;
          background:rgba(20,20,24,0.96);
          border:1px solid rgba(255,255,255,0.12);
          border-radius:16px;
          padding:12px;
          box-shadow:0 8px 32px rgba(0,0,0,0.5);
          -webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);
          ${isPhoneLayout ? 'display:flex;flex-direction:column;overflow:hidden;' : ''}
        "
      >
        <div
          style="
            display:grid;
            grid-template-columns:repeat(${isPhoneLayout ? '3' : '8'},52px);
            gap:4px;
            ${isPhoneLayout ? 'overflow-y:auto;min-height:0;justify-content:center;' : ''}
          "
        >
          ${rows.join('')}
        </div>
      </div>
    `
  }

  function renderPhrasePickerHtml(stageScale: number): string {
    const isPhoneLayout = isPhoneLayoutViewport()
    const uiScale = isPhoneLayout ? 1 : stageScale
    const uiScaleKey = `${isPhoneLayout ? 'phone' : 'desktop'}:${uiScale.toFixed(3)}`
    return renderPhrasePickerPanelHtml({
      phrases: PHRASE_REACTIONS,
      isPhoneLayout,
      uiScale,
      uiScaleKey,
      phoneBottomPx: ACTIVE_ROOM_MOBILE_BOTTOM_NAV_HEIGHT + 8,
      panelAttribute: 'data-phrase-picker',
      pickAttribute: 'data-phrase-pick',
    })
  }

  function ensureEmojiButton(isScoring: boolean, stageScale: number): void {
    // §12 брифа: spectator не изпраща emoji/phrase — бутоните изобщо не се
    // mount-ват (не просто disabled), defense-in-depth отвъд server guard-а.
    if (isScoring || !activeRoomState || activeRoomState.viewerRole === 'spectator') {
      removeEmojiButton()
      return
    }

    const isPhoneLayout = isPhoneLayoutViewport()
    const uiScale = isPhoneLayout ? 1 : stageScale
    const uiScaleKey = `${isPhoneLayout ? 'phone' : 'desktop'}:${uiScale.toFixed(3)}`
    const emojiToggle = document.body.querySelector<HTMLButtonElement>('[data-emoji-toggle="1"]')
    const phraseToggle = document.body.querySelector<HTMLButtonElement>('[data-phrase-toggle="1"]')

    if (emojiToggle && emojiToggle.dataset.reactionUiScale !== uiScaleKey) {
      emojiToggle.remove()
      document.body.querySelector('[data-emoji-picker="1"]')?.remove()
    }

    if (phraseToggle && phraseToggle.dataset.reactionUiScale !== uiScaleKey) {
      phraseToggle.remove()
      document.body.querySelector('[data-phrase-picker="1"]')?.remove()
    }

    if (!document.body.querySelector('[data-emoji-toggle="1"]')) {
      document.body.insertAdjacentHTML('beforeend', `
        <button
          type="button"
          data-emoji-toggle="1"
          data-reaction-ui-scale="${uiScaleKey}"
          style="
            position:fixed;
            bottom:${isPhoneLayout ? '5px' : '16px'};
            right:${isPhoneLayout ? '18px' : '16px'};
            z-index:9998;
            width:${isPhoneLayout ? '40px' : '80px'};height:${isPhoneLayout ? '40px' : '80px'};
            transform:scale(${uiScale});
            transform-origin:bottom right;
            border:0;border-radius:50%;
            background:rgba(20,20,24,0.92);
            border:2px solid rgba(212,165,32,0.80);
            box-shadow:0 0 12px rgba(212,165,32,0.25), 0 6px 20px rgba(0,0,0,0.50);
            cursor:pointer;
            display:flex;align-items:center;justify-content:center;
            -webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);
          "
        >
          <img src="${getAnimatedEmojiPreviewUrl('08')}" alt="" style="width:${isPhoneLayout ? '30px' : '56px'};height:${isPhoneLayout ? '30px' : '56px'};object-fit:contain;">
        </button>
      `)
      document.body.querySelector('[data-emoji-toggle="1"]')?.addEventListener('click', () => {
        emojiPickerOpen = !emojiPickerOpen
        if (emojiPickerOpen) {
          phrasePickerOpen = false
          document.body.querySelector('[data-phrase-picker="1"]')?.remove()
        }
        syncEmojiPickerPanel(stageScale)
      })
    }

    if (!document.body.querySelector('[data-phrase-toggle="1"]')) {
      document.body.insertAdjacentHTML('beforeend', `
        <button
          type="button"
          data-phrase-toggle="1"
          data-reaction-ui-scale="${uiScaleKey}"
          aria-label="Фрази"
          style="
            position:fixed;
            bottom:${isPhoneLayout ? '5px' : '16px'};
            right:${isPhoneLayout ? '64px' : '108px'};
            z-index:9998;
            width:${isPhoneLayout ? '40px' : '80px'};height:${isPhoneLayout ? '40px' : '80px'};
            transform:scale(${uiScale});
            transform-origin:bottom right;
            ${renderPhraseToggleSurfaceStyle(isPhoneLayout)}
          "
        >
          ${renderPhraseToggleIconHtml(isPhoneLayout ? 0.5 : 1)}
        </button>
      `)
      document.body.querySelector('[data-phrase-toggle="1"]')?.addEventListener('click', () => {
        phrasePickerOpen = !phrasePickerOpen
        if (phrasePickerOpen) {
          emojiPickerOpen = false
          document.body.querySelector('[data-emoji-picker="1"]')?.remove()
        }
        syncPhrasePickerPanel(stageScale)
      })
    }
  }

  function removeEmojiButton(): void {
    document.body.querySelector('[data-emoji-toggle="1"]')?.remove()
    document.body.querySelector('[data-emoji-picker="1"]')?.remove()
    document.body.querySelector('[data-phrase-toggle="1"]')?.remove()
    document.body.querySelector('[data-phrase-picker="1"]')?.remove()
    emojiPickerOpen = false
    phrasePickerOpen = false
  }

  function syncEmojiPickerPanel(stageScale: number): void {
    let existing = document.body.querySelector('[data-emoji-picker="1"]')
    const isPhoneLayout = isPhoneLayoutViewport()
    const uiScale = isPhoneLayout ? 1 : stageScale
    const uiScaleKey = `${isPhoneLayout ? 'phone' : 'desktop'}:${uiScale.toFixed(3)}`
    if (emojiPickerOpen && existing && existing.getAttribute('data-reaction-ui-scale') !== uiScaleKey) {
      existing.remove()
      existing = null
    }
    if (emojiPickerOpen && !existing) {
      document.body.insertAdjacentHTML('beforeend', renderEmojiPickerHtml(stageScale))
      document.body.querySelectorAll<HTMLButtonElement>('[data-emoji-pick]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const emojiId = btn.getAttribute('data-emoji-pick')
          if (!activeRoomState || !emojiId) return
          options.sendEmojiReaction(activeRoomState.roomId, emojiId)
          emojiPickerOpen = false
          document.body.querySelector('[data-emoji-picker="1"]')?.remove()
        })
      })
    } else if (!emojiPickerOpen && existing) {
      existing.remove()
    }
  }

  function syncPhrasePickerPanel(stageScale: number): void {
    let existing = document.body.querySelector('[data-phrase-picker="1"]')
    const isPhoneLayout = isPhoneLayoutViewport()
    const uiScale = isPhoneLayout ? 1 : stageScale
    const uiScaleKey = `${isPhoneLayout ? 'phone' : 'desktop'}:${uiScale.toFixed(3)}`
    if (phrasePickerOpen && existing && existing.getAttribute('data-reaction-ui-scale') !== uiScaleKey) {
      existing.remove()
      existing = null
    }
    if (phrasePickerOpen && !existing) {
      document.body.insertAdjacentHTML('beforeend', renderPhrasePickerHtml(stageScale))
      document.body.querySelectorAll<HTMLButtonElement>('[data-phrase-pick]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const phraseId = btn.getAttribute('data-phrase-pick')
          if (!activeRoomState || !phraseId) return
          options.sendPhraseReaction(activeRoomState.roomId, phraseId)
          phrasePickerOpen = false
          document.body.querySelector('[data-phrase-picker="1"]')?.remove()
        })
      })
    } else if (!phrasePickerOpen && existing) {
      existing.remove()
    }
  }

  function closeReactionPickersOnOutsideClick(target: Element): void {
    const isInsideEmojiPicker = target.closest('[data-emoji-picker="1"]') !== null
    const isEmojiToggle = target.closest('[data-emoji-toggle="1"]') !== null
    const isInsidePhrasePicker = target.closest('[data-phrase-picker="1"]') !== null
    const isPhraseToggle = target.closest('[data-phrase-toggle="1"]') !== null

    if (emojiPickerOpen && !isInsideEmojiPicker && !isEmojiToggle) {
      emojiPickerOpen = false
      document.body.querySelector('[data-emoji-picker="1"]')?.remove()
    }

    if (phrasePickerOpen && !isInsidePhrasePicker && !isPhraseToggle) {
      phrasePickerOpen = false
      document.body.querySelector('[data-phrase-picker="1"]')?.remove()
    }
  }

  function getBidActionAudioLabel(action: RoomBiddingSnapshot['entries'][number]['action']): string {
    if (action.type === 'pass') return 'Пас'
    if (action.type === 'no-trumps') return 'Без коз'
    if (action.type === 'all-trumps') return 'Всичко коз'
    if (action.type === 'double') return 'Контра'
    if (action.type === 'redouble') return 'Реконтра'
    if (action.type === 'suit') {
      if (action.suit === 'clubs') return 'Спатия'
      if (action.suit === 'diamonds') return 'Каро'
      if (action.suit === 'hearts') return 'Купа'
      return 'Пика'
    }
    return ''
  }

  function scheduleDealFirstThreePacketSounds(sequenceKey: string): void {
    options.gameAudio?.scheduleDealPacketSounds(sequenceKey, {
      packetCount: SERVER_DEAL_ORDER.length,
      packetStartDelayMs: DEAL_FIRST_THREE_PACKET_START_DELAY_MS,
      packetDelayStepMs: DEAL_FIRST_THREE_PACKET_DELAY_STEP_MS,
      packetLiftOffsetMs: 0,
    })
  }

  function scheduleDefaultDealPacketSounds(sequenceKey: string): void {
    options.gameAudio?.scheduleDealPacketSounds(sequenceKey, {
      packetCount: SERVER_DEAL_ORDER.length,
      packetStartDelayMs: DEAL_PACKET_START_DELAY_MS,
      packetDelayStepMs: DEAL_PACKET_DELAY_STEP_MS,
      packetLiftOffsetMs: 0,
    })
  }

  function markBiddingPopupPending(): void {
    const popup = document.body.querySelector<HTMLElement>('[data-bidding-popup="1"]')
    if (!popup) {
      return
    }

    const stageScale = Number.parseFloat(popup.dataset.biddingPopupStageScale ?? '1') || 1
    popup.style.pointerEvents = 'none'
    popup.style.opacity = '0.72'
    popup.style.transform = `translateX(-50%) scale(${stageScale * 0.985})`
    popup.style.filter = 'saturate(0.9)'

    popup.querySelectorAll<HTMLButtonElement>('button').forEach((button) => {
      button.disabled = true
    })
  }

  function activateBiddingPopupEnter(turnKey: string | null): void {
    if (turnKey === null || biddingUiState.popupAnimatedTurnKey === turnKey) {
      return
    }

    const popup = document.body.querySelector<HTMLElement>('[data-bidding-popup="1"]')
    if (!popup || popup.dataset.biddingPopupEnter !== '1') {
      return
    }

    biddingUiState.popupAnimatedTurnKey = turnKey
    window.requestAnimationFrame(() => {
      if (!popup.isConnected) {
        return
      }

      popup.style.opacity = popup.dataset.biddingPopupFinalOpacity ?? '1'
      const stageScale = Number.parseFloat(popup.dataset.biddingPopupStageScale ?? '1') || 1
      popup.style.transform = `translateX(-50%) scale(${stageScale})`
      popup.style.filter = popup.dataset.biddingPopupFinalFilter ?? 'none'
    })
  }

  function submitBidActionFromUi(action: ClientBidAction): void {
    options.gameAudio?.primeGameplaySfx()

    if (!activeRoomState || biddingUiState.pendingBidSent) {
      return
    }

    if (!options.isConnected() || awaitingResumeSnapshot) {
      clearPendingBidSubmission()
      activeRoomState.errorText = awaitingResumeSnapshot
        ? 'Изчаква се актуалното състояние на играта.'
        : 'Няма връзка със сървъра.'
      scheduleActiveRoomRender()
      return
    }

    biddingUiState.pendingBidSent = true
    activeRoomState.errorText = null
    markBiddingPopupPending()
    options.submitBidAction(activeRoomState.roomId, action)
    startBidResponseWatchdog()
  }

  // Phase 3B: параметърът е controlledSeat (Seat | null), не perspectiveSeat
  // — за spectator (null) `entry.seat === localSeat` никога не може да
  // съвпадне, затова bot-takeover/pendingBidSent-reset логиката по-долу е
  // автоматично безопасна. (Bot-takeover тук е и допълнително защитен от
  // wasMyTurn, derive-нато от server-trusted biddingSnapshot.canSubmitBid.)
  function syncBiddingUiState(
    biddingSnapshot: RoomBiddingSnapshot | null,
    localSeat: Seat | null,
  ): void {
    if (!biddingSnapshot) {
      clearBiddingUiState()
      return
    }

    const currentCount = biddingSnapshot.entries.length

    // Detect new entries since last render
    if (currentCount > biddingUiState.lastKnownEntriesCount) {
      for (let i = biddingUiState.lastKnownEntriesCount; i < currentCount; i++) {
        const entry = biddingSnapshot.entries[i]
        if (entry) {
          const bidLabel = getBidActionLabel(entry.action)
          addBidBubble(entry.seat, bidLabel)
          options.gameAudio?.playBidBubble(getBidActionAudioLabel(entry.action), getSeatGender(entry.seat))
          // If this entry is for the local seat and we didn't send it → bot takeover
          if (entry.seat === localSeat && !biddingUiState.pendingBidSent && biddingUiState.wasMyTurn) {
            biddingUiState.showBotTakeover = true
          }
          if (entry.seat === localSeat) {
            biddingUiState.pendingBidSent = false
          }
        }
      }
      biddingUiState.lastKnownEntriesCount = currentCount
    }

    biddingUiState.wasMyTurn = biddingSnapshot.canSubmitBid
  }

  function syncDealNextTwoAnimationState(roomId: string, game: RoomGameSnapshot | null): void {
    const phaseKey = getDealNextTwoPhaseKey(roomId, game)

    if (phaseKey === null) {
      if (!dealNextTwoAnimation.isAnimating) {
        clearDealNextTwoAnimationState()
      }
      return
    }

    if (dealNextTwoAnimation.activePhaseKey === phaseKey) {
      return
    }

    cancelDealNextTwoAnimationCompletionTimer()
    dealNextTwoAnimation.activePhaseKey = phaseKey
    dealNextTwoAnimation.renderedPhaseKey = null
    dealNextTwoAnimation.renderedFirstDealSeat = null
    dealNextTwoAnimation.startedAt = performance.now()
    dealNextTwoAnimation.isAnimating = true
    dealNextTwoAnimation.hasCompleted = false
    scheduleDefaultDealPacketSounds(phaseKey)
    scheduleDealNextTwoAnimationCompletion()
  }

  function syncDealLastThreeAnimationState(roomId: string, game: RoomGameSnapshot | null): void {
    const phaseKey = getDealLastThreePhaseKey(roomId, game)

    if (phaseKey === null) {
      if (!dealLastThreeAnimation.isAnimating) {
        clearDealLastThreeAnimationState()
      }
      return
    }

    if (dealLastThreeAnimation.activePhaseKey === phaseKey) {
      return
    }

    cancelDealLastThreeAnimationCompletionTimer()
    dealLastThreeAnimation.activePhaseKey = phaseKey
    dealLastThreeAnimation.renderedPhaseKey = null
    dealLastThreeAnimation.renderedFirstDealSeat = null
    dealLastThreeAnimation.startedAt = performance.now()
    dealLastThreeAnimation.isAnimating = true
    dealLastThreeAnimation.hasCompleted = false
    scheduleDefaultDealPacketSounds(phaseKey)
    scheduleDealLastThreeAnimationCompletion()
  }

  function syncDealingAnimationState(roomId: string, game: RoomGameSnapshot | null): void {
    const phaseKey = getDealFirstThreePhaseKey(roomId, game)

    if (phaseKey === null) {
      if (!dealingAnimation.isAnimating) {
        clearDealingAnimationState()
      }

      return
    }

    if (dealingAnimation.activePhaseKey === phaseKey) {
      return
    }

    cancelDealingAnimationCompletionTimer()
    dealingAnimation.activePhaseKey = phaseKey
    dealingAnimation.renderedPhaseKey = null
    dealingAnimation.renderedFirstDealSeat = null
    dealingAnimation.startedAt = performance.now()
    dealingAnimation.isAnimating = true
    dealingAnimation.hasCompleted = false
    scheduleDealFirstThreePacketSounds(phaseKey)
    scheduleDealingAnimationCompletion()
  }

  function scheduleCuttingAnimationCompletion(): void {
    if (!cuttingAnimation.isAnimating || cuttingAnimation.completionTimerId !== null) {
      return
    }

    const remainingMs = Math.max(
      0,
      CUTTING_VISUAL_ANIMATION_TOTAL_MS - (performance.now() - cuttingAnimation.startedAt),
    )

    cuttingAnimation.completionTimerId = window.setTimeout(() => {
      cuttingAnimation.completionTimerId = null

      if (!activeRoomState || !cuttingAnimation.isAnimating) {
        return
      }

      cuttingAnimation.isAnimating = false
      cuttingAnimation.hasCompleted = true
      scheduleActiveRoomRender()
    }, remainingMs)
  }

  function startCuttingAnimation(
    cuttingSnapshot: RoomCuttingSnapshot,
    cutterDisplayName: string,
    dealerSeat: Seat | null,
    cycleKey: string,
    selectionKey: string,
  ): void {
    cancelCuttingAnimationCompletionTimer()
    cuttingAnimation.activeCycleKey = cycleKey
    cuttingAnimation.activeSelectionKey = selectionKey
    cuttingAnimation.renderedSelectionKey = null
    cuttingAnimation.startedAt = performance.now()
    cuttingAnimation.latchedCuttingSnapshot = { ...cuttingSnapshot }
    cuttingAnimation.latchedCutterDisplayName = cutterDisplayName
    cuttingAnimation.latchedDealerSeat = dealerSeat
    cuttingAnimation.isAnimating = true
    cuttingAnimation.hasCompleted = false
    scheduleCuttingAnimationCompletion()
  }

  function syncCuttingAnimationState(
    roomId: string,
    game: RoomGameSnapshot | null,
    cuttingSnapshot: RoomCuttingSnapshot | null,
    cutterDisplayName: string,
    dealerSeat: Seat | null,
  ): void {
    const cycleKey = getCuttingCycleKey(roomId, game)
    const isAwaitingHumanCutSelection = game?.authoritativePhase === 'cutting'

    if (
      cuttingSnapshot &&
      cuttingSnapshot.selectedCutIndex === null &&
      cycleKey !== null &&
      isAwaitingHumanCutSelection
    ) {
      const shouldResetForNewPendingCycle =
        cuttingAnimation.activeCycleKey !== null &&
        (cuttingAnimation.activeCycleKey !== cycleKey ||
          (cuttingAnimation.activeCycleKey === cycleKey && cuttingAnimation.hasCompleted))

      if (shouldResetForNewPendingCycle) {
        cancelCuttingAnimationCompletionTimer()
        clearCuttingAnimationLatch()
      }

      if (cuttingAnimation.pendingCycleKey !== null && cuttingAnimation.pendingCycleKey !== cycleKey) {
        clearPendingCutSubmission()
      }

      cuttingAnimation.armedCycleKey = cycleKey
      return
    }

    if (cuttingSnapshot && cuttingSnapshot.selectedCutIndex !== null) {
      const selectionCycleKey =
        cuttingAnimation.activeCycleKey ?? cuttingAnimation.armedCycleKey ?? cycleKey
      const selectionKey =
        selectionCycleKey !== null ? `${selectionCycleKey}:${cuttingSnapshot.selectedCutIndex}` : null

      if (selectionCycleKey === null || selectionKey === null) {
        return
      }

      clearPendingCutSubmission()

      if (cuttingAnimation.activeCycleKey === selectionCycleKey) {
        if (cuttingAnimation.activeSelectionKey === selectionKey) {
          cuttingAnimation.latchedCuttingSnapshot = { ...cuttingSnapshot }
          cuttingAnimation.latchedCutterDisplayName = cutterDisplayName
          cuttingAnimation.latchedDealerSeat = dealerSeat
        }

        return
      }

      if (!cuttingAnimation.isAnimating) {
        startCuttingAnimation(
          cuttingSnapshot,
          cutterDisplayName,
          dealerSeat,
          selectionCycleKey,
          selectionKey,
        )
        return
      }

      return
    }

    if (!cuttingSnapshot && !cuttingAnimation.isAnimating) {
      resetCuttingAnimationState()
    }
  }

  // Coalescing scheduler за renderActiveRoomScreen() — render fix №1 (виж
  // read-only audit-а: ~30 synchronous call sites, включително WebSocket
  // snapshot handling, timer callbacks и animation-completion callbacks,
  // могат да се струпат в кратък burst — reconnect catch-up, няколко
  // съобщения близо едно до друго, deal/cut completion timers).
  //
  // Най-много ЕДНА pending render заявка наведнъж — втора/трета заявка,
  // пристигнала преди flush-а, само marks pending отново, без допълнителна
  // DOM работа. renderActiveRoomScreen() чете activeRoomState (и
  // cutting/dealing animation state closures) FRESH в момента, в който
  // реално се изпълни — значи coalesced render винаги вижда най-актуалния
  // authoritative state, никога междинен/stale snapshot.
  //
  // requestAnimationFrame, НЕ queueMicrotask: отделните WebSocket съобщения
  // пристигат като отделни macrotasks (не синхронни извиквания в рамките на
  // един tick) — queueMicrotask би flush-нал СЛЕД всяко съобщение
  // поотделно (микротаск опашката вече е drain-ната преди следващата WS
  // message task да започне), т.е. нулев coalescing ефект точно за burst
  // сценария, който адресираме. rAF е единственият механизъм, който реално
  // събира N отделни tasks в рамките на един browser frame в ЕДИН render
  // pass, точно преди paint-а — идентичен established pattern вече се
  // ползва в createViewportResizeHandler (viewportStage.ts).
  //
  // preferAnimationPatch merge: НЕ last-write-wins. Съществуващата семантика
  // на самия параметър (виж renderActiveRoomScreen/§cutting branch по-долу)
  // е бинарна: true = "PATCH_ALLOWED" (caller-ът позволява patch, АКО
  // callee-то реши, че има какво да се preserve-не), false = "FULL_REQUIRED"
  // (caller-ът изисква нормален/пълен render — leave/tournament banner/
  // ancillary UI страни ефекти, които в момента живеят само в trailing блока
  // на FULL пътя, виж read-only audit-а). FULL_REQUIRED е STRICT superset на
  // PATCH_ALLOWED-ефектите (FULL прави и cutting rebuild, ако е нужен, ПЛЮС
  // всичко, до което PATCH early-return никога не достига) — затова FULL
  // трябва да доминира монотонно в рамките на един pending batch, независимо
  // от реда, в който заявките пристигат:
  //
  //   PATCH + PATCH = PATCH
  //   PATCH + FULL  = FULL
  //   FULL  + PATCH = FULL
  //   FULL  + FULL  = FULL
  //
  // pendingFullRenderRequired е monotonic within всеки pending frame — веднъж
  // вдигнат на true от коя да е FULL_REQUIRED заявка, никоя следваща
  // PATCH_ALLOWED заявка не може да го свали обратно на false преди flush-а.
  // Нулира се безопасно веднага след flush-а, за да не "изтече" в следващия
  // pending прозорец.
  //
  // Fresh safety net непроменен: дори batch-ът да е чист PATCH_ALLOWED
  // (pendingFullRenderRequired остава false), renderActiveRoomScreen пак
  // проверява cutAnimationForRender fresh при самото изпълнение — ако
  // анимацията вече е приключила до момента на flush-а, пада обратно на
  // FULL там, независимо от подадения флаг.
  let pendingActiveRoomRenderHandle: number | null = null
  let pendingFullRenderRequired = false

  // "Визия на Белот" — неработещо ръчно изображение → прерисуване с
  // резервното (кампания/стандартна) веднага, без да чакаме следващ snapshot.
  setBelotVisualImageFailureListener(() => scheduleActiveRoomRender())

  function scheduleActiveRoomRender(preferAnimationPatch = false): void {
    if (!preferAnimationPatch) {
      pendingFullRenderRequired = true
    }

    if (pendingActiveRoomRenderHandle !== null) {
      return
    }

    pendingActiveRoomRenderHandle = window.requestAnimationFrame(() => {
      pendingActiveRoomRenderHandle = null
      const shouldPreferAnimationPatch = !pendingFullRenderRequired
      pendingFullRenderRequired = false
      renderActiveRoomScreen(shouldPreferAnimationPatch)
    })
  }

  function renderActiveRoomScreen(preferAnimationPatch = false): void {
    if (!activeRoomState) {
      clearReactionCountdownAudioTicker()
      return
    }

    const isPhoneLayout = isPhoneLayoutViewport()
    const mobileLayoutAttribute = isPhoneLayout ? 'data-mobile-layout="1"' : ''
    const tableBackground = getActiveRoomTableBackground(isPhoneLayout)

    lastKnownWinningBid = computeNextLastKnownWinningBid(lastKnownWinningBid, activeRoomState.game)

    const cuttingSnapshot = activeRoomState.game?.cutting ?? null
    const dealerSeat = activeRoomState.game?.dealerSeat ?? null
    const firstDealSeat = activeRoomState.game?.firstDealSeat ?? null
    const cutterSeat = cuttingSnapshot?.cutterSeat ?? null
    const cutterSeatSnapshot =
      cutterSeat !== null
        ? activeRoomState.seats.find((seat) => seat.seat === cutterSeat) ?? null
        : null
    const cutterDisplayName =
      cutterSeatSnapshot?.displayName.trim()
        ? cutterSeatSnapshot.displayName.trim()
        : cutterSeat !== null
          ? SEAT_LABELS[cutterSeat]
          : 'играч'
    syncCuttingAnimationState(
      activeRoomState.roomId,
      activeRoomState.game,
      cuttingSnapshot,
      cutterDisplayName,
      dealerSeat,
    )

    const authoritativePhase = activeRoomState.game?.authoritativePhase ?? null
    const shouldKeepFirstThreeHands = shouldKeepFirstThreeHandsVisible(activeRoomState.game)
    const currentCutCycleKey = getCuttingCycleKey(activeRoomState.roomId, activeRoomState.game)
    const isCutSubmissionPending =
      currentCutCycleKey !== null &&
      cuttingAnimation.pendingCycleKey === currentCutCycleKey &&
      cuttingSnapshot?.selectedCutIndex === null
    const shouldRenderCompletedCutAnimation =
      cuttingAnimation.hasCompleted &&
      cuttingSnapshot !== null &&
      !shouldKeepFirstThreeHands &&
      authoritativePhase !== 'deal-first-3'
    const shouldRenderCutAnimation =
      cuttingAnimation.isAnimating || shouldRenderCompletedCutAnimation
    if (!shouldRenderCutAnimation) {
      syncDealingAnimationState(activeRoomState.roomId, activeRoomState.game)
      if (
        authoritativePhase === 'deal-next-2' ||
        dealingAnimation.hasCompleted ||
        !dealingAnimation.isAnimating
      ) {
        syncDealNextTwoAnimationState(activeRoomState.roomId, activeRoomState.game)
        if (dealNextTwoAnimation.hasCompleted || !dealNextTwoAnimation.isAnimating) {
          syncDealLastThreeAnimationState(activeRoomState.roomId, activeRoomState.game)
        }
      }
    }

    const shouldRenderDealFirstThreeAnimation =
      (authoritativePhase === 'deal-first-3' && !dealingAnimation.hasCompleted) ||
      dealingAnimation.isAnimating
    const shouldRenderCompletedDealFirstThreeHands =
      !shouldRenderDealFirstThreeAnimation &&
      shouldKeepFirstThreeHands &&
      authoritativePhase !== 'bidding' &&
      authoritativePhase !== 'deal-last-3' &&
      authoritativePhase !== 'playing' &&
      authoritativePhase !== 'scoring'
    const shouldRenderDealNextTwoAnimation =
      (authoritativePhase === 'deal-next-2' && !dealNextTwoAnimation.hasCompleted) ||
      dealNextTwoAnimation.isAnimating
    const shouldRenderCompletedDealNextTwoHands =
      !shouldRenderDealNextTwoAnimation &&
      shouldKeepNextTwoHandsVisible(activeRoomState.game) &&
      authoritativePhase !== 'bidding' &&
      authoritativePhase !== 'deal-last-3' &&
      authoritativePhase !== 'playing' &&
      authoritativePhase !== 'scoring'
    const shouldRenderDealLastThreeAnimation =
      (authoritativePhase === 'deal-last-3' && !dealLastThreeAnimation.hasCompleted) ||
      dealLastThreeAnimation.isAnimating
    const shouldRenderCompletedDealLastThreeHands =
      !shouldRenderDealLastThreeAnimation &&
      shouldKeepLastThreeHandsVisible(activeRoomState.game) &&
      authoritativePhase !== 'playing' &&
      authoritativePhase !== 'scoring'
    const isShowingAnyDealPhase =
      shouldRenderDealFirstThreeAnimation ||
      shouldRenderCompletedDealFirstThreeHands ||
      shouldRenderDealNextTwoAnimation ||
      shouldRenderCompletedDealNextTwoHands ||
      shouldRenderDealLastThreeAnimation ||
      shouldRenderCompletedDealLastThreeHands
    const isShowingNextRoundPause = authoritativePhase === 'next-round'
    const isShowingBiddingPhase =
      !isShowingAnyDealPhase && authoritativePhase === 'bidding'
    const isShowingScoringPhase =
      !isShowingAnyDealPhase && authoritativePhase === 'scoring'
    const isShowingMatchEndedPhase = authoritativePhase === 'match-ended'
    const isShowingPlayingPhase =
      !isShowingAnyDealPhase && authoritativePhase === 'playing'
    if (!isShowingMatchEndedPhase && matchEndedCountdownIntervalId !== null) {
      clearMatchEndedCountdown()
      matchEndedCountdownSeconds = 120
    }
    if (!isShowingScoringPhase) {
      clearScoringCountdownTicker()
    }
    syncReactionCountdownAudioTicker()
    if (!isShowingPlayingPhase) {
      resetPlayingUiCache(playingCache)
      removeBottomHandOverlay()
    }
    // Bidding popup/bottom-hand card buttons live in their own document.body
    // host (see syncBiddingPopupOverlay/syncBottomHandOverlay) instead of
    // options.root, so a native 'click' still fires even if a server
    // snapshot rewrites root mid-gesture (b6354f2). That means neither host
    // is wiped by root's own re-render — removal must be driven explicitly
    // by authoritativePhase, unconditionally, on every render call. Bidding
    // can end and jump straight to 'deal-last-3'/'next-round'/'playing' in
    // a single atomic server snapshot (submitServerBidAction resolves and
    // transitions phase in one step — see finalizeServerBiddingPhase), with
    // no intermediate "bidding but nobody's turn" render to hang this off
    // of. Keying cleanup off authoritativePhase directly (not the render-
    // local isShowingBiddingPhase, which can be temporarily suppressed by a
    // lingering deal animation) guarantees removal fires the instant the
    // phase is no longer 'bidding', regardless of which phase it jumped to.
    if (authoritativePhase !== 'bidding') {
      removeBiddingPopupOverlay()
    }
    const hasSeatPanelPhase =
      isShowingPlayingPhase ||
      isShowingAnyDealPhase ||
      isShowingBiddingPhase ||
      authoritativePhase === 'cutting' ||
      authoritativePhase === 'next-round'
    if (!hasSeatPanelPhase) {
      removeSeatPanels()
    }
    const shouldSyncBiddingSnapshot =
      isShowingBiddingPhase || authoritativePhase === 'deal-last-3' || isShowingNextRoundPause

    if (shouldSyncBiddingSnapshot) {
      syncBiddingUiState(activeRoomState.game?.bidding ?? null, activeRoomState.controlledSeat)
    } else if (!isShowingNextRoundPause) {
      clearBiddingUiState()
    }

    const cuttingSnapshotForRender =
      shouldRenderCutAnimation
        ? cuttingAnimation.latchedCuttingSnapshot ?? cuttingSnapshot
        : isShowingAnyDealPhase || isShowingBiddingPhase
          ? null
          : cuttingSnapshot
    const dealerSeatForRender =
      shouldRenderCutAnimation
        ? cuttingAnimation.latchedDealerSeat ?? dealerSeat
        : dealerSeat
    const dealFirstSeatForRender = firstDealSeat ?? getSeatAfterDealerForDealFallback(dealerSeat)
    const cutterSeatForRender = cuttingSnapshotForRender?.cutterSeat ?? null
    const cutterDisplayNameForRender =
      shouldRenderCutAnimation && cuttingAnimation.latchedCutterDisplayName.trim()
        ? cuttingAnimation.latchedCutterDisplayName
        : cutterDisplayName
    // Вече gate-нато допълнително от cuttingSnapshotForRender.canSubmitCut
    // (server-trusted, false за spectator) на call site-а по-долу — тук
    // ползваме controlledSeat за defense-in-depth консистентност (§8 брифа).
    const isLocalPlayerCutter =
      cutterSeatForRender !== null && activeRoomState.controlledSeat === cutterSeatForRender
    const cutAnimationForRender: RenderCuttingAnimationState | null =
      shouldRenderCutAnimation && cuttingAnimation.latchedCuttingSnapshot?.selectedCutIndex !== null
        ? {
            elapsedMs: cuttingAnimation.isAnimating
              ? performance.now() - cuttingAnimation.startedAt
              : CUTTING_VISUAL_ANIMATION_TOTAL_MS,
            totalDurationMs: CUTTING_VISUAL_ANIMATION_TOTAL_MS,
          }
        : null
    const dealAnimationForRender: RenderDealingAnimationState | null =
      shouldRenderDealLastThreeAnimation && dealLastThreeAnimation.activePhaseKey !== null
        ? {
            elapsedMs: dealLastThreeAnimation.isAnimating
              ? performance.now() - dealLastThreeAnimation.startedAt
              : DEAL_LAST_THREE_VISUAL_TOTAL_MS,
            totalDurationMs: DEAL_LAST_THREE_VISUAL_TOTAL_MS,
          }
        : shouldRenderDealNextTwoAnimation && dealNextTwoAnimation.activePhaseKey !== null
        ? {
            elapsedMs: dealNextTwoAnimation.isAnimating
              ? performance.now() - dealNextTwoAnimation.startedAt
              : DEAL_NEXT_TWO_VISUAL_TOTAL_MS,
            totalDurationMs: DEAL_NEXT_TWO_VISUAL_TOTAL_MS,
          }
        : shouldRenderDealFirstThreeAnimation && dealingAnimation.activePhaseKey !== null
          ? {
              elapsedMs: dealingAnimation.isAnimating
                ? performance.now() - dealingAnimation.startedAt
                : DEAL_FIRST_THREE_VISUAL_TOTAL_MS,
              totalDurationMs: DEAL_FIRST_THREE_VISUAL_TOTAL_MS,
            }
          : null
    const activeDealPhase: 'deal-first-3' | 'deal-next-2' | 'deal-last-3' =
      shouldRenderDealLastThreeAnimation || shouldRenderCompletedDealLastThreeHands
        ? 'deal-last-3'
        : shouldRenderDealNextTwoAnimation || shouldRenderCompletedDealNextTwoHands
          ? 'deal-next-2'
          : 'deal-first-3'
    const { stageScale, scaledStageWidth, scaledStageHeight } = getActiveRoomStageMetrics()
    const scoreHudHtml = activeRoomState.game
      ? renderScoreHud({
          game: activeRoomState.game,
          seats: activeRoomState.seats,
          localSeat: activeRoomState.seat,
          controlledSeat: activeRoomState.controlledSeat,
          winningBid: lastKnownWinningBid,
          stageScale,
        })
      : ''

    const tournamentAttendance = activeRoomState.tournamentAttendance
    if (
      tournamentAttendance !== null &&
      tournamentAttendance.state !== 'started' &&
      tournamentAttendance.state !== 'completed'
    ) {
      const renderKey = JSON.stringify({
        roomId: activeRoomState.roomId,
        state: tournamentAttendance.state,
        resolutionKind: tournamentAttendance.resolutionKind,
        roster: tournamentAttendance.roster,
      })
      if (renderKey !== tournamentAttendanceTickerRenderKey) {
        options.root.innerHTML = renderTournamentAttendanceScreenHtml(
          tournamentAttendance,
          scoreHudHtml,
          mobileLayoutAttribute,
          tableBackground,
        )
        tournamentAttendanceTickerRenderKey = renderKey
        startTournamentAttendanceTicker()
      } else {
        syncTournamentAttendanceCountdownDisplay()
      }
      return
    }
    clearTournamentAttendanceTicker()

    // Walkover резултат (виж fix(tournaments): route both teams after
    // walkover) — мачът е приключил СЛУЖЕБНО, преди реален game state изобщо
    // да е стартирал (room.game.phase остава 'bootstrap' на сървъра до
    // момента на затваряне на стаята). Без този клон клиентът пада в generic
    // "Зареждане на играта..." fallback ЗАВИНАГИ, защото нито един
    // cutting/dealing/bidding/playing/match-ended клон по-долу не съвпада с
    // bootstrap фаза — точно симптомът от production инцидента.
    // "Печели ли локалният играч" се извежда от missingPlayers (ако моят seat
    // НЕ е сред липсващите, моят отбор е присъствал и печели служебно) — без
    // нужда от допълнително сравнение по team id. Победителят на не-финален
    // кръг минава през СЪЩИЯ next-round waiting/feeder flow като нормално
    // спечелен мач (loadTournamentRoundResultFeederInfo +
    // onEnterWaitingForNextTournamentRound) — не се създава отделен waiting
    // екран, само transient result съобщението се различава (няма реален
    // резултат за показване).
    if (tournamentAttendance !== null && tournamentAttendance.walkover !== null) {
      const localSeat = activeRoomState.seat
      const wonByWalkover = !tournamentAttendance.missingPlayers.some((player) => player.seat === localSeat)
      const isFinalRound = activeRoomState.tournamentRoundType === 'final'
      const roundLabel = tournamentWaitingRoundLabel(activeRoomState.tournamentRoundType)

      if (
        wonByWalkover &&
        !isFinalRound &&
        activeRoomState.tournamentMatchId !== null &&
        tournamentRoundResultMatchId !== activeRoomState.tournamentMatchId
      ) {
        clearTournamentRoundResultState()
        tournamentRoundResultMatchId = activeRoomState.tournamentMatchId
        if (activeRoomState.tournamentId !== null) {
          void loadTournamentRoundResultFeederInfo(activeRoomState.tournamentId, activeRoomState.tournamentMatchId)
        }
      }

      const title = wonByWalkover ? 'Служебна победа' : 'Служебна загуба'
      const subtitle = wonByWalkover
        ? (isFinalRound ? 'Спечелихте финала служебно.' : 'Класирахте се за финала.')
        : (isFinalRound ? 'Загубихте финала служебно.' : 'Вашият отбор отпадна, защото съотборникът ви не се включи навреме.')
      const showFeederBox = wonByWalkover && !isFinalRound && tournamentRoundResultFeederLabel !== null
      const feederStatusText = computeFeederStatusText()

      const buildWalkoverFeeder = (): { tournamentId: string; label: string; scoreA: number | null; scoreB: number | null; status: 'in_progress' | 'completed' } | null => {
        const tid = activeRoomState?.tournamentId ?? null
        return wonByWalkover && !isFinalRound && tid !== null && tournamentRoundResultFeederLabel !== null
          ? {
              tournamentId: tid,
              label: tournamentRoundResultFeederLabel,
              scoreA: tournamentRoundResultFeederScoreA,
              scoreB: tournamentRoundResultFeederScoreB,
              status: tournamentRoundResultFeederStatus ?? 'in_progress' as const,
            }
          : null
      }

      // Победителят чрез walkover трябва да изпрати semifinal acknowledgement
      // независимо дали ще натисне ръчно "Към турнира", или ще излезе през
      // auto-transition таймера по-долу — финалният мач не трябва да зависи
      // от ръчен click (виж completeTournamentWalkoverTransition/
      // ensureTournamentWalkoverAutoTransitionTimer по-горе).
      if (activeRoomState.tournamentId !== null && activeRoomState.tournamentMatchId !== null && activeRoomState.tournamentRoundType !== null) {
        const walkoverKey = `${activeRoomState.roomId}:${activeRoomState.tournamentMatchId}:walkover:${wonByWalkover}`
        ensureTournamentWalkoverAutoTransitionTimer(
          walkoverKey,
          activeRoomState.tournamentId,
          activeRoomState.tournamentMatchId,
          wonByWalkover,
          isFinalRound,
          activeRoomState.tournamentRoundType,
          buildWalkoverFeeder(),
        )
      }

      options.root.innerHTML = `
        <div
          ${mobileLayoutAttribute}
          style="
            min-height:100vh;
            width:100%;
            box-sizing:border-box;
            display:flex;
            align-items:center;
            justify-content:center;
            overflow:hidden;
            background:${tableBackground};
            font-family:Inter, system-ui, sans-serif;
          "
        >
          <div
            style="
              width:min(92vw, 480px);
              max-height:calc(100dvh - 32px);
              overflow:auto;
              box-sizing:border-box;
              border:1px solid ${wonByWalkover ? 'rgba(34,197,94,0.45)' : 'rgba(255,255,255,0.18)'};
              border-radius:8px;
              padding:24px;
              background:rgba(15,23,42,0.94);
              color:#f8fafc;
              box-shadow:0 24px 70px rgba(2,6,23,0.45);
              text-align:center;
            "
          >
            <div style="font-size:13px;font-weight:900;text-transform:uppercase;color:#93c5fd;">${escapeHtml(roundLabel)}</div>
            <div style="margin-top:12px;font-size:24px;font-weight:900;color:${wonByWalkover ? '#22c55e' : '#f87171'};">${escapeHtml(title)}</div>
            <div style="margin-top:10px;font-size:14px;line-height:1.5;color:rgba(248,250,252,0.75);">${escapeHtml(subtitle)}</div>
            ${showFeederBox ? `
              <div style="margin-top:16px;padding:12px;border-radius:8px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);">
                <div style="font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.05em;color:#93c5fd;">Изчаква се краят на другия полуфинал</div>
                <div style="margin-top:4px;font-size:14px;font-weight:800;">${escapeHtml(tournamentRoundResultFeederLabel ?? '')}</div>
                <div style="margin-top:6px;font-size:13px;font-weight:700;color:${tournamentRoundResultFeederStatus === 'completed' ? '#22c55e' : '#facc15'};">${escapeHtml(feederStatusText)}</div>
              </div>
            ` : ''}
            <div style="margin-top:20px;">
              <button type="button" data-tournament-walkover-continue="1" style="height:44px;padding:0 20px;border:1px solid rgba(255,255,255,0.22);border-radius:8px;background:rgba(255,255,255,0.06);color:#f8fafc;font-size:14px;font-weight:900;cursor:pointer;">Към турнира</button>
            </div>
          </div>
        </div>
      `
      options.root.querySelector('[data-tournament-walkover-continue]')?.addEventListener('click', () => {
        const tournamentId = activeRoomState?.tournamentId ?? null
        const tournamentMatchId = activeRoomState?.tournamentMatchId ?? null
        const currentRoundType = activeRoomState?.tournamentRoundType ?? null
        const roomId = activeRoomState?.roomId ?? null
        if (tournamentId === null || tournamentMatchId === null || currentRoundType === null || roomId === null) {
          returnToLobbyFromMatchEnded()
          return
        }
        const walkoverKey = `${roomId}:${tournamentMatchId}:walkover:${wonByWalkover}`
        completeTournamentWalkoverTransition(
          walkoverKey,
          tournamentId,
          tournamentMatchId,
          wonByWalkover,
          isFinalRound,
          currentRoundType,
          buildWalkoverFeeder(),
        )
      })
      return
    }

    if (cuttingSnapshotForRender) {
      if (!initialStakeEffectShown) {
        initialStakeEffectShown = true
        showStakeDeductionEffect(activeRoomState.stake, {
          x: window.innerWidth / 2,
          y: window.innerHeight / 2,
        }, { isInGame: true })
      }

      if (matchEndedSoundPlayed && !replayStakeEffectShown) {
        replayStakeEffectShown = true
        showStakeDeductionEffect(activeRoomState.stake, {
          x: window.innerWidth / 2,
          y: window.innerHeight / 2,
        }, { isInGame: true })
      }

      const cutterSeatSnapshotForCountdown =
        cutterSeatForRender !== null
          ? activeRoomState.seats.find((seat) => seat.seat === cutterSeatForRender) ?? null
          : null
      const cuttingVisualCountdownContext = {
        roomId: activeRoomState.roomId,
        game: activeRoomState.game,
        isCutterBot:
          cutterSeatSnapshotForCountdown?.isBot === true ||
          cutterSeatSnapshotForCountdown?.isControlledByBot === true,
      }

      cuttingVisualCountdown.syncCuttingVisualCountdownState(cuttingVisualCountdownContext)
      const cuttingCountdownRemainingMs =
        cuttingVisualCountdown.getCuttingVisualCountdownRemainingMs(
          cuttingVisualCountdownContext,
        )
      const cuttingCountdownRemainingMsForRender =
        shouldRenderCutAnimation || isCutSubmissionPending
          ? null
          : cuttingCountdownRemainingMs
      const bidBubblesForRender = getBidBubblesForRender()
      const cuttingScreenHtml = renderCuttingScreen({
        cuttingSnapshot: cuttingSnapshotForRender,
        cutterDisplayName: cutterDisplayNameForRender,
        isInteractive:
          cutAnimationForRender === null &&
          !isCutSubmissionPending &&
          cuttingSnapshotForRender.canSubmitCut &&
          isLocalPlayerCutter,
        cutAnimation: cutAnimationForRender,
      })
      const cuttingPanelsHtml = createCuttingSeatPanelsHtml({
        seats: activeRoomState.seats,
        localSeat: activeRoomState.seat,
        controlledSeat: activeRoomState.controlledSeat,
        dealerSeat: dealerSeatForRender,
        cutterSeat: cutterSeatForRender,
        cuttingCountdownRemainingMs: cuttingCountdownRemainingMsForRender,
        countdownTotalMs: resolveHumanTurnTimeoutMs(activeRoomState.game),
        countdownKey: cutterSeatForRender !== null &&
          cuttingCountdownRemainingMsForRender !== null &&
          activeRoomState.game?.timerDeadlineAt != null
          ? `c:${cutterSeatForRender}:${activeRoomState.game.timerDeadlineAt}`
          : null,
        panelScale: stageScale,
        escapeHtml,
        dealtHands: null,
        bidBubbles: isShowingNextRoundPause ? bidBubblesForRender : null,
        emojiBubbles: getEmojiBubblesForRender(),
        phraseBubbles: getPhraseBubblesForRender(),
        tournamentBotReplacements: activeRoomState.tournamentBotReplacements,
      })
      const cuttingStableRenderKey = cutAnimationForRender === null
        ? JSON.stringify({
            phase: 'cutting',
            roomId: activeRoomState.roomId,
            mobileLayoutAttribute,
            stageScale: stageScale.toFixed(3),
            scaledStageWidth,
            scaledStageHeight,
            dealerSeat: dealerSeatForRender,
            cutterSeat: cutterSeatForRender,
            cutterDisplayName: cutterDisplayNameForRender,
            deckCount: cuttingSnapshotForRender.deckCount,
            selectedCutIndex: cuttingSnapshotForRender.selectedCutIndex,
            canSubmitCut: cuttingSnapshotForRender.canSubmitCut,
            isLocalPlayerCutter,
            isCutSubmissionPending,
            tournamentBotReplacements: activeRoomState.tournamentBotReplacements,
            // Фаза 10 — тематичната маса/гръб на картите не влиза в нищо
            // от полетата по-горе, затова без това поле active_campaign_
            // theme push по време на cutting щеше да се игнорира от fast
            // dedup клона долу (нищо "cutting-specific" не се е променило),
            // оставяйки стар фон/гръб до следваща ИГРОВА промяна.
            activeCampaignTheme: getActiveCampaignTheme(),
            belotVisual: getActiveBelotVisual(),
        belotVisualImageFailureVersion: getBelotVisualImageFailureVersion(),
          })
        : null

      if (
        cuttingStableRenderKey !== null &&
        stablePhaseRenderKey === cuttingStableRenderKey &&
        options.root.querySelector('[data-active-room-phase="cutting"]') !== null
      ) {
        syncSeatPanels(cuttingPanelsHtml)
        syncMobilePhraseOverlay({
          seats: activeRoomState.seats,
          localSeat: activeRoomState.seat,
          phraseBubbles: getPhraseBubblesForRender(),
          panelScale: stageScale,
        })
        syncActiveRoomOverlayEffects()
        return
      }

      if (preferAnimationPatch && cutAnimationForRender !== null) {
        const cuttingVisualRoot = options.root.querySelector<HTMLDivElement>(
          '[data-active-room-cutting-visual="1"]',
        )

        if (cuttingVisualRoot) {
          const cuttingRenderSelectionKey = cuttingAnimation.activeSelectionKey !== null
            ? `${cuttingAnimation.activeSelectionKey}|scale:${stageScale.toFixed(3)}`
            : null

          if (
            cuttingAnimation.isAnimating &&
            cuttingAnimation.activeSelectionKey !== null &&
            cuttingAnimation.renderedSelectionKey === cuttingRenderSelectionKey
          ) {
            patchEmojiOnlyInPanels(cuttingPanelsHtml)
            syncActiveRoomOverlayEffects()
            return
          }

          cuttingVisualRoot.innerHTML = cuttingScreenHtml
          cuttingAnimation.renderedSelectionKey = cuttingRenderSelectionKey
          syncSeatPanels(cuttingPanelsHtml)
          syncActiveRoomOverlayEffects()
          return
        }
      }

      options.root.innerHTML = `
        <div
          ${mobileLayoutAttribute}
          data-active-room-phase="cutting"
          style="
            position:relative;
            min-height:100vh;
            width:100%;
            box-sizing:border-box;
            display:flex;
            align-items:center;
            justify-content:center;
            overflow:hidden;
            background:${tableBackground};
            font-family:Inter, system-ui, sans-serif;
          "
        >
          <div
            style="
              position:relative;
              width:${scaledStageWidth}px;
              height:${scaledStageHeight}px;
              flex:0 0 auto;
            "
          >
            <div
              style="
                position:absolute;
                left:50%;
                top:50%;
                width:${ACTIVE_ROOM_STAGE_WIDTH}px;
                height:${ACTIVE_ROOM_STAGE_HEIGHT}px;
                transform:translate(-50%, -50%) scale(${stageScale});
                transform-origin:center center;
              "
            >
              <div
                data-active-room-cutting-visual="1"
                style="
                  position:relative;
                  width:100%;
                  height:100%;
                  overflow:hidden;
                "
              >
                ${cuttingScreenHtml}
              </div>
            </div>
          </div>
          ${scoreHudHtml}
        </div>
      `

      stablePhaseRenderKey = cuttingStableRenderKey
      syncSeatPanels(cuttingPanelsHtml)
      syncMobilePhraseOverlay({
        seats: activeRoomState.seats,
        localSeat: activeRoomState.seat,
        phraseBubbles: getPhraseBubblesForRender(),
        panelScale: stageScale,
      })

      if (cutAnimationForRender !== null) {
        cuttingAnimation.renderedSelectionKey = cuttingAnimation.activeSelectionKey !== null
          ? `${cuttingAnimation.activeSelectionKey}|scale:${stageScale.toFixed(3)}`
          : null
      }
    } else if (isShowingAnyDealPhase) {
      cuttingVisualCountdown.resetCuttingVisualCountdownState()

      const handCounts = activeRoomState.game?.handCounts ?? {
        bottom: 0,
        right: 0,
        top: 0,
        left: 0,
      }
      const showPackets =
        shouldRenderDealFirstThreeAnimation ||
        shouldRenderDealNextTwoAnimation ||
        shouldRenderDealLastThreeAnimation
      // Overlay mode: deal packets live in the active-room visual layer so
      // they can sit above the table but below the seat panels.
      const isUsingFirstThreeOverlay =
        shouldRenderDealFirstThreeAnimation &&
        activeDealPhase === 'deal-first-3' &&
        !shouldRenderDealNextTwoAnimation &&
        !shouldRenderDealLastThreeAnimation
      const isUsingNextTwoOverlay =
        shouldRenderDealNextTwoAnimation &&
        activeDealPhase === 'deal-next-2' &&
        !shouldRenderDealLastThreeAnimation
      const isUsingLastThreeOverlay =
        shouldRenderDealLastThreeAnimation &&
        activeDealPhase === 'deal-last-3'
      const isUsingDealPacketOverlay = isUsingFirstThreeOverlay || isUsingNextTwoOverlay || isUsingLastThreeOverlay

      if (!isUsingFirstThreeOverlay && firstThreeOverlay.element !== null) {
        unmountDealPacketOverlay(firstThreeOverlay)
      }
      if (!isUsingNextTwoOverlay && nextTwoOverlay.element !== null) {
        unmountDealPacketOverlay(nextTwoOverlay)
      }
      if (!isUsingLastThreeOverlay && lastThreeOverlay.element !== null) {
        unmountDealPacketOverlay(lastThreeOverlay)
      }

      const rawOwnHand = activeRoomState.game?.ownHand ?? []

      const dealMaxCards =
        shouldRenderDealLastThreeAnimation || shouldRenderCompletedDealLastThreeHands
          ? 8
          : shouldRenderDealNextTwoAnimation || shouldRenderCompletedDealNextTwoHands
            ? 5
            : 3
      const dealPrevCards = showPackets
        ? shouldRenderDealLastThreeAnimation
          ? 5
          : shouldRenderDealNextTwoAnimation
            ? 3
            : 0
        : dealMaxCards
      const isLastThreeDeal = shouldRenderDealLastThreeAnimation || shouldRenderCompletedDealLastThreeHands
      const displaySortOptions: SortDisplayOptions = isLastThreeDeal
        ? getContractSortOptions()
        : { contract: 'default' }
      const displayOwnHand = sortLocalHandForDisplay(rawOwnHand.slice(0, dealMaxCards), displaySortOptions)
      const previousDisplayOwnHand = showPackets
        ? sortLocalHandForDisplay(rawOwnHand.slice(0, dealPrevCards), { contract: 'default' })
        : null
      const ownHand = displayOwnHand

      const dealingScreenHtml = renderDealingScreen({
        firstDealSeat: dealFirstSeatForRender,
        selectedCutIndex:
          cuttingAnimation.latchedCuttingSnapshot?.selectedCutIndex ??
          cuttingSnapshot?.selectedCutIndex ??
          null,
        localSeat: activeRoomState.seat,
        handCounts,
        ownHand,
        stageScale,
        dealAnimation: dealAnimationForRender,
        showPackets: isUsingDealPacketOverlay ? false : showPackets,
        // For deal-last-3 overlay the packets are in the overlay layer (showPackets=false above),
        // but the pile in the root must still animate as if packets are flying from it.
        showPileAnim: isUsingLastThreeOverlay ? showPackets : undefined,
        dealPhase: activeDealPhase,
      })

      const computeSeatAnimDelays = (): Partial<Record<Seat, number>> => {
        const firstIdx = SERVER_DEAL_ORDER.indexOf(dealFirstSeatForRender ?? 'bottom')
        const order = [0, 1, 2, 3].map(
          (offset) => SERVER_DEAL_ORDER[(firstIdx + offset) % 4],
        ) as Seat[]
        const delays: Partial<Record<Seat, number>> = {}
        const packetStartDelayMs =
          activeDealPhase === 'deal-first-3'
            ? DEAL_FIRST_THREE_PACKET_START_DELAY_MS
            : DEAL_PACKET_START_DELAY_MS
        const packetDelayStepMs =
          activeDealPhase === 'deal-first-3'
            ? DEAL_FIRST_THREE_PACKET_DELAY_STEP_MS
            : DEAL_PACKET_DELAY_STEP_MS
        const revealAfterPacketMs =
          activeDealPhase === 'deal-first-3'
            ? DEAL_FIRST_THREE_REVEAL_AFTER_PACKET_MS
            : DEAL_PACKET_DURATION_MS - DEAL_REVEAL_OVERLAP_MS
        order.forEach((seat, i) => {
          const packetStartMs = packetStartDelayMs + i * packetDelayStepMs
          delays[seat] = packetStartMs + revealAfterPacketMs
        })
        return delays
      }
      const hideNewCardsUntilAnimDelaySeats: Partial<Record<Seat, boolean>> = {}
      if (showPackets && (activeDealPhase === 'deal-next-2' || activeDealPhase === 'deal-last-3')) {
        SERVER_DEAL_ORDER.forEach((seat) => {
          hideNewCardsUntilAnimDelaySeats[seat] = true
        })
      }

      const dealtHandsForPanels: DealtHandsData | null = isShowingAnyDealPhase
        ? {
            handCounts,
            ownHand: displayOwnHand,
            previousOwnHand: previousDisplayOwnHand,
            // Own-hand identity = controlledSeat (spectator: null), НЕ perspective.
            ownHandSeat: activeRoomState.controlledSeat,
            maxCardsPerSeat: dealMaxCards,
            hideNewCardsUntilAnimDelaySeats,
            replaceLocalHandAtRevealSeats:
              showPackets && activeDealPhase === 'deal-last-3' && activeRoomState.controlledSeat !== null
                ? { [activeRoomState.controlledSeat]: true }
                : undefined,
            animStartIndex:
              shouldRenderDealLastThreeAnimation
                ? 5
                : shouldRenderDealNextTwoAnimation
                  ? 3
                  : 0,
            seatAnimDelays: showPackets
              ? (() => {
                  const raw = computeSeatAnimDelays()
                  const overlayState = isUsingFirstThreeOverlay
                    ? firstThreeOverlay
                    : isUsingNextTwoOverlay
                      ? nextTwoOverlay
                      : isUsingLastThreeOverlay
                        ? lastThreeOverlay
                        : null
                  if (overlayState === null) return raw
                  const elapsed = getDealPacketOverlayElapsedMs(overlayState)
                  const compensated: Partial<Record<Seat, number>> = {}
                  for (const seat of Object.keys(raw) as Seat[]) {
                    compensated[seat] = Math.max(0, (raw[seat] ?? 0) - elapsed)
                  }
                  return compensated
                })()
              : null,
          }
        : null

      const activeAnimCache =
        shouldRenderDealLastThreeAnimation
          ? dealLastThreeAnimation
          : shouldRenderDealNextTwoAnimation
            ? dealNextTwoAnimation
            : dealingAnimation

      if (dealAnimationForRender !== null && showPackets && !isUsingDealPacketOverlay) {
        const dealingVisualRoot = options.root.querySelector<HTMLDivElement>(
          '[data-active-room-dealing-visual="1"]',
        )

        if (
          dealingVisualRoot !== null &&
          activeAnimCache.isAnimating &&
          activeAnimCache.activePhaseKey !== null &&
          activeAnimCache.renderedPhaseKey === activeAnimCache.activePhaseKey &&
          activeAnimCache.renderedFirstDealSeat === dealFirstSeatForRender
        ) {
          return
        }
      }
      const dealOverlayEarlyReturnPanelsHtml = (): string => createCuttingSeatPanelsHtml({
        seats: activeRoomState!.seats,
        localSeat: activeRoomState!.seat,
        controlledSeat: activeRoomState!.controlledSeat,
        dealerSeat,
        cutterSeat: null,
        cuttingCountdownRemainingMs: null,
        panelScale: stageScale,
        escapeHtml,
        dealtHands: dealtHandsForPanels,
        bidBubbles: getBidBubblesForRender(),
        emojiBubbles: getEmojiBubblesForRender(),
        phraseBubbles: getPhraseBubblesForRender(),
        tournamentBotReplacements: activeRoomState!.tournamentBotReplacements,
      })

      if (
        isUsingFirstThreeOverlay &&
        firstThreeOverlay.phaseKey === dealingAnimation.activePhaseKey &&
        firstThreeOverlay.stageScale === stageScale &&
        firstThreeOverlay.element !== null &&
        firstThreeOverlay.element.isConnected
      ) {
        patchEmojiOnlyInPanels(dealOverlayEarlyReturnPanelsHtml())
        return
      }
      if (
        isUsingNextTwoOverlay &&
        nextTwoOverlay.phaseKey === dealNextTwoAnimation.activePhaseKey &&
        nextTwoOverlay.stageScale === stageScale &&
        nextTwoOverlay.element !== null &&
        nextTwoOverlay.element.isConnected
      ) {
        patchEmojiOnlyInPanels(dealOverlayEarlyReturnPanelsHtml())
        return
      }
      if (
        isUsingLastThreeOverlay &&
        lastThreeOverlay.phaseKey === dealLastThreeAnimation.activePhaseKey &&
        lastThreeOverlay.stageScale === stageScale &&
        lastThreeOverlay.element !== null &&
        lastThreeOverlay.element.isConnected
      ) {
        patchEmojiOnlyInPanels(dealOverlayEarlyReturnPanelsHtml())
        return
      }

      options.root.innerHTML = `
        <div
          ${mobileLayoutAttribute}
          style="
            position:relative;
            min-height:100vh;
            width:100%;
            box-sizing:border-box;
            display:flex;
            align-items:center;
            justify-content:center;
            overflow:hidden;
            background:${tableBackground};
            font-family:Inter, system-ui, sans-serif;
          "
        >
          <div
            style="
              position:relative;
              width:${scaledStageWidth}px;
              height:${scaledStageHeight}px;
              flex:0 0 auto;
            "
          >
            <div
              style="
                position:absolute;
                left:50%;
                top:50%;
                width:${ACTIVE_ROOM_STAGE_WIDTH}px;
                height:${ACTIVE_ROOM_STAGE_HEIGHT}px;
                transform:translate(-50%, -50%) scale(${stageScale});
                transform-origin:center center;
              "
            >
              <div
                data-active-room-dealing-visual="1"
                style="
                  position:relative;
                  width:100%;
                  height:100%;
                  overflow:visible;
                "
              >
                ${dealingScreenHtml}
              </div>
            </div>
          </div>
          ${scoreHudHtml}
        </div>
      `

      syncSeatPanels(createCuttingSeatPanelsHtml({
        seats: activeRoomState.seats,
        localSeat: activeRoomState.seat,
        controlledSeat: activeRoomState.controlledSeat,
        dealerSeat,
        cutterSeat: null,
        cuttingCountdownRemainingMs: null,
        panelScale: stageScale,
        escapeHtml,
        dealtHands: dealtHandsForPanels,
        bidBubbles: getBidBubblesForRender(),
        emojiBubbles: getEmojiBubblesForRender(),
        phraseBubbles: getPhraseBubblesForRender(),
        tournamentBotReplacements: activeRoomState.tournamentBotReplacements,
      }))
      syncMobilePhraseOverlay({
        seats: activeRoomState.seats,
        localSeat: activeRoomState.seat,
        phraseBubbles: getPhraseBubblesForRender(),
        panelScale: stageScale,
      })

      if (isUsingFirstThreeOverlay && dealingAnimation.activePhaseKey !== null) {
        const overlayHost =
          options.root.firstElementChild instanceof HTMLElement
            ? options.root.firstElementChild
            : options.root
        mountDealPacketOverlay(
          firstThreeOverlay,
          dealingAnimation.activePhaseKey,
          renderDealFirstThreePacketsHtml(dealFirstSeatForRender, activeRoomState.seat),
          stageScale,
          ACTIVE_ROOM_STAGE_WIDTH,
          ACTIVE_ROOM_STAGE_HEIGHT,
          overlayHost,
        )
      }
      if (isUsingNextTwoOverlay && dealNextTwoAnimation.activePhaseKey !== null) {
        const overlayHost =
          options.root.firstElementChild instanceof HTMLElement
            ? options.root.firstElementChild
            : options.root
        mountDealPacketOverlay(
          nextTwoOverlay,
          dealNextTwoAnimation.activePhaseKey,
          renderDealNextTwoPacketsHtml(dealFirstSeatForRender, activeRoomState.seat),
          stageScale,
          ACTIVE_ROOM_STAGE_WIDTH,
          ACTIVE_ROOM_STAGE_HEIGHT,
          overlayHost,
        )
      }
      if (isUsingLastThreeOverlay && dealLastThreeAnimation.activePhaseKey !== null) {
        const overlayHost =
          options.root.firstElementChild instanceof HTMLElement
            ? options.root.firstElementChild
            : options.root
        mountDealPacketOverlay(
          lastThreeOverlay,
          dealLastThreeAnimation.activePhaseKey,
          renderDealLastThreePacketsHtml(dealFirstSeatForRender, activeRoomState.seat),
          stageScale,
          ACTIVE_ROOM_STAGE_WIDTH,
          ACTIVE_ROOM_STAGE_HEIGHT,
          overlayHost,
        )
      }

      if (dealAnimationForRender !== null && !isUsingDealPacketOverlay) {
        activeAnimCache.renderedPhaseKey = activeAnimCache.activePhaseKey
        activeAnimCache.renderedFirstDealSeat = dealFirstSeatForRender
      }

      syncDealingScreenTargets(options.root, stageScale)
    } else if (isShowingBiddingPhase) {
      cuttingVisualCountdown.resetCuttingVisualCountdownState()

      const biddingGame = activeRoomState.game!
      const biddingSnapshot = biddingGame.bidding!
      const handCounts = biddingGame.handCounts ?? { bottom: 0, right: 0, top: 0, left: 0 }
      const ownHand = sortLocalHandForAllTrumps(biddingGame.ownHand ?? [])

      const dealtHandsForBidding: DealtHandsData = {
        handCounts,
        ownHand,
        previousOwnHand: null,
        ownHandSeat: activeRoomState.controlledSeat,
        maxCardsPerSeat: 5,
        animStartIndex: 0,
        seatAnimDelays: null,
      }

      const bidBubbles = getBidBubblesForRender()

      const biddingStageHtml = renderBiddingStageHtml(
        biddingSnapshot.winningBid,
        biddingSnapshot.currentBidderSeat,
        handCounts,
      )
      const biddingCurrentSeatSnapshot =
        biddingSnapshot.currentBidderSeat !== null
          ? activeRoomState.seats.find((seat) => seat.seat === biddingSnapshot.currentBidderSeat) ?? null
          : null
      const biddingCountdownTotalMs = resolveHumanTurnTimeoutMs(biddingGame)
      const biddingCountdownRemainingMs =
        biddingSnapshot.currentBidderSeat !== null
          ? computeSeatCountdownRemainingMs({
              deadlineAt: biddingGame.timerDeadlineAt,
              totalMs: biddingCountdownTotalMs,
              isBotSeat:
                biddingCurrentSeatSnapshot?.isBot === true ||
                biddingCurrentSeatSnapshot?.isControlledByBot === true,
              serverNow: sharedServerClock.getServerNow(),
            })
          : null

      const biddingPopupTurnKey =
        biddingSnapshot.canSubmitBid &&
        biddingSnapshot.currentBidderSeat === activeRoomState.controlledSeat &&
        !biddingUiState.pendingBidSent
          ? `${activeRoomState.roomId}:${biddingSnapshot.currentBidderSeat}:${biddingSnapshot.entries.length}:${biddingGame.timerDeadlineAt ?? 'none'}`
          : null
      const showBidPopup = biddingPopupTurnKey !== null
      const animateBidPopup =
        showBidPopup &&
        biddingPopupTurnKey !== null &&
        biddingUiState.popupAnimatedTurnKey !== biddingPopupTurnKey

      const biddingInteractionHtml = createBiddingInteractionHtml({
        biddingSnapshot,
        isPendingSubmission: biddingUiState.pendingBidSent,
        showBidPopup,
        animateBidPopup,
        showBotTakeover: false,
        stageScale,
      })

      const biddingErrorHtml = activeRoomState.errorText
        ? `
          <div
            data-bidding-error="1"
            data-notice-base-top="${BIDDING_ERROR_BASE_TOP_PX}"
            style="
              position:fixed;
              left:50%;
              top:${getTopNoticeTopPx(BIDDING_ERROR_BASE_TOP_PX)}px;
              transform:translateX(-50%);
              z-index:18;
              width:min(92vw, 560px);
              border-radius:16px;
              padding:14px 16px;
              background:rgba(127,29,29,0.86);
              border:1px solid rgba(248,113,113,0.34);
              box-shadow:0 14px 32px rgba(69,10,10,0.24);
              color:#fee2e2;
              font-size:14px;
              font-weight:700;
              line-height:1.4;
              text-align:center;
              font-family:Inter, system-ui, sans-serif;
            "
          >
            ${escapeHtml(activeRoomState.errorText)}
          </div>
        `
        : ''

      const biddingSeatPanelsHtml = createCuttingSeatPanelsHtml({
        seats: activeRoomState.seats,
        localSeat: activeRoomState.seat,
        controlledSeat: activeRoomState.controlledSeat,
        dealerSeat,
        cutterSeat: null,
        cuttingCountdownRemainingMs: null,
        countdownSeat: biddingSnapshot.currentBidderSeat,
        countdownRemainingMs: biddingCountdownRemainingMs,
        countdownTotalMs: biddingCountdownTotalMs,
        countdownKey: biddingSnapshot.currentBidderSeat !== null && biddingGame.timerDeadlineAt !== null
          ? `b:${biddingSnapshot.currentBidderSeat}:${biddingGame.timerDeadlineAt}`
          : null,
        highlightSeat: biddingSnapshot.currentBidderSeat,
        highlightBadgeLabel: null,
        panelScale: stageScale,
        escapeHtml,
        dealtHands: dealtHandsForBidding,
        bidBubbles,
        emojiBubbles: getEmojiBubblesForRender(),
        phraseBubbles: getPhraseBubblesForRender(),
        tournamentBotReplacements: activeRoomState.tournamentBotReplacements,
      })
      const biddingStableRenderKey = JSON.stringify({
        phase: 'bidding',
        roomId: activeRoomState.roomId,
        mobileLayoutAttribute,
        stageScale: stageScale.toFixed(3),
        scaledStageWidth,
        scaledStageHeight,
        dealerSeat,
        currentBidderSeat: biddingSnapshot.currentBidderSeat,
        entries: biddingSnapshot.entries,
        winningBid: biddingSnapshot.winningBid,
        validActions: biddingSnapshot.validActions,
        canSubmitBid: biddingSnapshot.canSubmitBid,
        pendingBidSent: biddingUiState.pendingBidSent,
        showBidPopup,
        showBotTakeover: biddingUiState.showBotTakeover,
        errorText: activeRoomState.errorText,
        handCounts,
        ownHandIds: ownHand.map((card) => card.id),
        tournamentBotReplacements: activeRoomState.tournamentBotReplacements,
        // Фаза 10 — виж аналогичния коментар в cuttingStableRenderKey по-горе.
        activeCampaignTheme: getActiveCampaignTheme(),
        belotVisual: getActiveBelotVisual(),
            belotVisualImageFailureVersion: getBelotVisualImageFailureVersion(),
      })

      if (
        stablePhaseRenderKey === biddingStableRenderKey &&
        options.root.querySelector('[data-active-room-phase="bidding"]') !== null
      ) {
        syncSeatPanels(biddingSeatPanelsHtml)
        syncBiddingPopupOverlay(biddingInteractionHtml)
        activateBiddingPopupEnter(animateBidPopup ? biddingPopupTurnKey : null)
        syncMobilePhraseOverlay({
          seats: activeRoomState.seats,
          localSeat: activeRoomState.seat,
          phraseBubbles: getPhraseBubblesForRender(),
          panelScale: stageScale,
        })
        syncActiveRoomOverlayEffects()
        return
      }

      options.root.innerHTML = `
        <div
          ${mobileLayoutAttribute}
          data-active-room-phase="bidding"
          style="
            position:relative;
            min-height:100vh;
            width:100%;
            box-sizing:border-box;
            display:flex;
            align-items:center;
            justify-content:center;
            overflow:hidden;
            background:${tableBackground};
            font-family:Inter, system-ui, sans-serif;
          "
        >
          <div
            style="
              position:relative;
              width:${scaledStageWidth}px;
              height:${scaledStageHeight}px;
              flex:0 0 auto;
            "
          >
            <div
              style="
                position:absolute;
                left:50%;
                top:50%;
                width:${ACTIVE_ROOM_STAGE_WIDTH}px;
                height:${ACTIVE_ROOM_STAGE_HEIGHT}px;
                transform:translate(-50%, -50%) scale(${stageScale});
                transform-origin:center center;
              "
            >
              <div
                style="
                  position:relative;
                  width:100%;
                  height:100%;
                  overflow:visible;
                "
              >
                ${biddingStageHtml}
              </div>
            </div>
          </div>
          ${scoreHudHtml}
          ${biddingErrorHtml}
        </div>
      `
      stablePhaseRenderKey = biddingStableRenderKey
      syncBiddingPopupOverlay(biddingInteractionHtml)
      activateBiddingPopupEnter(animateBidPopup ? biddingPopupTurnKey : null)

      syncSeatPanels(biddingSeatPanelsHtml)
      syncMobilePhraseOverlay({
        seats: activeRoomState.seats,
        localSeat: activeRoomState.seat,
        phraseBubbles: getPhraseBubblesForRender(),
        panelScale: stageScale,
      })

      // Wire bid popup buttons. Popup-ът вече живее в собствен host
      // (syncBiddingPopupOverlay), чиито button node-ове се reuse-ват
      // между re-renders — attach-ът затова е guard-нат с
      // data-listeners-bound, за да не се закачат дублирани listeners на
      // reused node-ове.
      document.body
        .querySelectorAll<HTMLButtonElement>(`[${BIDDING_POPUP_HOST_ATTR}] [data-bid-suit]`)
        .forEach((btn) => {
          if (btn.dataset.listenersBound === '1') return
          btn.dataset.listenersBound = '1'
          btn.addEventListener('click', () => {
            const suit = btn.dataset.bidSuit as 'clubs' | 'diamonds' | 'hearts' | 'spades'
            submitBidActionFromUi({ type: 'suit', suit })
          })
        })

      document.body
        .querySelectorAll<HTMLButtonElement>(`[${BIDDING_POPUP_HOST_ATTR}] [data-bid-action]`)
        .forEach((btn) => {
          if (btn.dataset.listenersBound === '1') return
          btn.dataset.listenersBound = '1'
          btn.addEventListener('click', () => {
            const action = btn.dataset.bidAction as ClientBidAction['type']
            if (action === 'pass' || action === 'no-trumps' || action === 'all-trumps' || action === 'double' || action === 'redouble') {
              submitBidActionFromUi({ type: action })
            }
          })
        })

      const dismissBtn = options.root.querySelector<HTMLButtonElement>('[data-bot-takeover-dismiss="1"]')
      dismissBtn?.addEventListener('click', () => {
        biddingUiState.showBotTakeover = false
        scheduleActiveRoomRender()
      })
    } else if (
      isShowingMatchEndedPhase &&
      activeRoomState.game &&
      activeRoomState.isTournamentMatchOrigin &&
      activeRoomState.tournamentRoundType !== null &&
      activeRoomState.tournamentRoundType !== 'final'
    ) {
      // Не-финален турнирен мач — вместо стандартния replay/new-game екран,
      // показваме резултата от рунда + live feeder match (§8/§10 в task
      // spec-а). Финалът продължава по стандартния renderMatchEndedScreen
      // path по-долу (payout animation, settlement — непроменено).
      cuttingVisualCountdown.resetCuttingVisualCountdownState()
      const matchEnded = activeRoomState.game.matchEnded
      const localTeam = activeRoomState.seat === 'bottom' || activeRoomState.seat === 'top' ? 'A' : 'B'
      const wonRound = matchEnded?.winnerTeam === localTeam
      const finalScore = matchEnded?.finalScore ?? activeRoomState.game.score.match
      const myScore = localTeam === 'A' ? finalScore.teamA : finalScore.teamB
      const opponentScore = localTeam === 'A' ? finalScore.teamB : finalScore.teamA

      if (!matchEndedSoundPlayed) {
        matchEndedSoundPlayed = true
        options.gameAudio?.playMatchEnded()
      }
      if (
        wonRound &&
        activeRoomState.tournamentMatchId !== null &&
        tournamentRoundResultMatchId !== activeRoomState.tournamentMatchId
      ) {
        clearTournamentRoundResultState()
        tournamentRoundResultMatchId = activeRoomState.tournamentMatchId
        if (activeRoomState.tournamentId !== null) {
          void loadTournamentRoundResultFeederInfo(activeRoomState.tournamentId, activeRoomState.tournamentMatchId)
        }
      }

      const roundLabel = tournamentWaitingRoundLabel(activeRoomState.tournamentRoundType)
      const feederStatusText = computeFeederStatusText()
      if (shouldEnterTournamentInterRoundWaitingImmediately()) {
        completeTournamentRoundResultTransition()
        return
      }
      ensureTournamentRoundResultAutoTransitionTimer()

      options.root.innerHTML = `
        <div
          ${mobileLayoutAttribute}
          style="
            min-height:100vh;
            width:100%;
            box-sizing:border-box;
            display:flex;
            align-items:center;
            justify-content:center;
            overflow:hidden;
            background:${tableBackground};
            font-family:Inter, system-ui, sans-serif;
          "
        >
          <div
            style="
              width:min(92vw, 480px);
              max-height:calc(100dvh - 32px);
              overflow:auto;
              box-sizing:border-box;
              border:1px solid ${wonRound ? 'rgba(34,197,94,0.45)' : 'rgba(255,255,255,0.18)'};
              border-radius:8px;
              padding:24px;
              background:rgba(15,23,42,0.94);
              color:#f8fafc;
              box-shadow:0 24px 70px rgba(2,6,23,0.45);
              text-align:center;
            "
          >
            <div style="font-size:28px;font-weight:900;color:${wonRound ? '#22c55e' : '#f87171'};">${wonRound ? 'Победихте!' : 'Загубихте мача'}</div>
            <div style="margin-top:10px;font-size:18px;font-weight:800;">${myScore} : ${opponentScore}</div>
            ${wonRound ? `
              <div style="margin-top:14px;font-size:14px;font-weight:700;color:#dbeafe;">Продължавате към следващия кръг.</div>
              ${tournamentRoundResultFeederLabel !== null ? `
                <div style="margin-top:16px;padding:12px;border-radius:8px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);">
                  <div style="font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.05em;color:#93c5fd;">Очаквате победителя от</div>
                  <div style="margin-top:4px;font-size:14px;font-weight:800;">${escapeHtml(tournamentRoundResultFeederLabel)}</div>
                  <div style="margin-top:6px;font-size:13px;font-weight:700;color:${tournamentRoundResultFeederStatus === 'completed' ? '#22c55e' : '#facc15'};">${escapeHtml(feederStatusText)}</div>
                </div>
              ` : ''}
            ` : `
              <div style="margin-top:14px;font-size:14px;font-weight:800;color:rgba(248,250,252,0.82);">Отпадате от турнира.</div>
              <div style="margin-top:14px;font-size:14px;font-weight:700;color:rgba(248,250,252,0.7);">Достигнат кръг: ${escapeHtml(roundLabel)}</div>
            `}
            <div style="margin-top:20px;">
              <button type="button" data-tournament-round-result-lobby="1" style="height:44px;padding:0 20px;border:1px solid rgba(255,255,255,0.22);border-radius:8px;background:rgba(255,255,255,0.06);color:#f8fafc;font-size:14px;font-weight:900;cursor:pointer;">${wonRound ? 'Към турнира' : 'Към лобито'}</button>
            </div>
          </div>
        </div>
      `
      options.root.querySelector('[data-tournament-round-result-lobby]')?.addEventListener('click', () => {
        continueFromTournamentRoundResultButton()
      })
      return
    } else if (
      isShowingMatchEndedPhase &&
      activeRoomState.game &&
      activeRoomState.isTournamentMatchOrigin &&
      activeRoomState.tournamentRoundType === 'final'
    ) {
      if (renderTournamentFinalResultScreen({ mobileLayoutAttribute, tableBackground })) return
    } else if (isShowingMatchEndedPhase && activeRoomState.game) {
      cuttingVisualCountdown.resetCuttingVisualCountdownState()
      // Phase 5A: 120-сек countdown-ът е participant replay/decision timer —
      // при 0 вика returnToLobbyFromMatchEnded() (leave_active_room). Spectator
      // не гласува и не е участник: не го armва; view-ът се затваря от
      // сървъра (room removal -> belot_spectate_ended) или чрез Изход.
      const isParticipantMatchEnded = activeRoomState.controlledSeat !== null
      if (!matchEndedSoundPlayed) {
        matchEndedSoundPlayed = true
        options.gameAudio?.playMatchEnded()
        if (isParticipantMatchEnded) startMatchEndedCountdown()
      }

      // Replay-in-same-room защита: ако match identity (endedAt) се е
      // променила спрямо последния match-ended lifecycle, за който сме
      // видели rating state — това е НОВ match (replay success, нов рунд в
      // СЪЩАТА стая, roomId непроменен) — партньорската оценка от
      // предишния match не важи за този. Виж matchEndedPartnerRatingMatchKey
      // doc коментара по-горе.
      const currentMatchEndedKey = activeRoomState.game.matchEnded?.endedAt ?? null
      if (currentMatchEndedKey !== null && currentMatchEndedKey !== matchEndedPartnerRatingMatchKey) {
        matchEndedPartnerRatingMatchKey = currentMatchEndedKey
        matchEndedPartnerRatingState = 'idle'
        // Defense-in-depth (primary защита е requestId guard-ът в
        // handleServerMessage) — изчиства pending submit correlation-а на
        // предишния match, за да не остане "жив" pending-submitting
        // прозорец за requestId, който никога няма да получи resolve.
        matchEndedPartnerRatingRequestId = null
      }

      // Фаза 6 — same replay-in-same-room защита за кампанийния credit
      // lookup, виж matchEndedCampaignCreditMatchKey doc коментара по-горе.
      // Заявката се изпраща ЕДНОКРАТНО при влизане в НОВ match-ended
      // lifecycle (не при всеки re-render) — само за реални участници
      // (spectator/controlledSeat===null никога няма личен credit, виж task
      // spec §7) и никога за Guest Trial (§7, остава изключен до отделно
      // одобрение, mirror на onReplayVote-а по-долу).
      if (currentMatchEndedKey !== null && currentMatchEndedKey !== matchEndedCampaignCreditMatchKey) {
        matchEndedCampaignCreditMatchKey = currentMatchEndedKey
        matchEndedCampaignCredit = null
        matchEndedCampaignCreditRetryCount = 0
        matchEndedCampaignCreditAnimationStartedAt = null
        clearCampaignMatchCreditRetryTimer()
        if (isParticipantMatchEnded && !activeRoomState.isGuestTrial) {
          requestCampaignMatchCreditForCurrentMatch(activeRoomState.roomId, currentMatchEndedKey)
        }
      }

      // Ако някой е гласувал за изход → скочи на 30 сек.
      const leaveVotes = activeRoomState.game.matchEnded?.leaveVotes ?? []
      const currentCountdownSeconds = getMatchEndedCountdownSeconds()
      if (isParticipantMatchEnded && leaveVotes.length > 0 && currentCountdownSeconds > 30) {
        const shortenedDeadlineAt = Date.now() + 30_000
        matchEndedCountdownDeadlineAt =
          matchEndedCountdownDeadlineAt === null
            ? shortenedDeadlineAt
            : Math.min(matchEndedCountdownDeadlineAt, shortenedDeadlineAt)
      }

      matchEndedCountdownSeconds = getMatchEndedCountdownSeconds()
      if (isParticipantMatchEnded && matchEndedCountdownSeconds <= 0) {
        clearMatchEndedCountdown()
        returnToLobbyFromMatchEnded()
        return
      }

      renderMatchEndedScreen({
        root: options.root,
        game: activeRoomState.game,
        seats: activeRoomState.seats,
        localSeat: activeRoomState.seat,
        controlledSeat: activeRoomState.controlledSeat,
        stageScale,
        scaledStageWidth,
        scaledStageHeight,
        prizeAmount: activeRoomState.game?.matchEnded?.awardedPrizeAmount ?? null,
        // Стабилен deadline за numeric prize counting animation-а (виж
        // renderMatchEndedScreen.ts doc коментара) — подаваме СЪЩИЯ
        // timestamp на всеки re-render (WebSocket room_snapshot по време на
        // тази фаза), за да не се рестартира animation-ът от нула.
        // onPrizeAnimationStart го инициализира еднократно, при първия
        // render с реална награда.
        prizeAnimationStartedAt: matchEndedPrizeAnimationStartedAt,
        onPrizeAnimationStart: (startedAt) => {
          matchEndedPrizeAnimationStartedAt = startedAt
        },
        // Фаза 6 — точният, действително начислен резултат за ТОЗИ мач (не
        // натрупания профилен total, виж task spec §4). `null` докато
        // кредитът не е резолюиран (pending ИЛИ genuinely absent, виж
        // matchEndedCampaignCredit doc коментара по-горе) — екранът просто
        // не показва нищо допълнително, идентично на "няма кампания"/flag
        // off случая (§8).
        campaignUnitCredit: matchEndedCampaignCredit,
        campaignUnitAnimationStartedAt: matchEndedCampaignCreditAnimationStartedAt,
        onCampaignUnitAnimationStart: (startedAt) => {
          matchEndedCampaignCreditAnimationStartedAt = startedAt
        },
        partnerRatingStatus: matchEndedPartnerRatingState,
        countdownSeconds: matchEndedCountdownSeconds,
        isPrivateTableOrigin:
          activeRoomState.isPrivateTableOrigin || activeRoomState.isTournamentMatchOrigin,
        newMatchButtonsHidden: tournamentReplayBlockedRoomIds.has(activeRoomState.roomId),
        onReturnToLobby: returnToLobbyFromMatchEnded,
        onStartNewGame: startNewGameFromMatchEnded,
        onSubmitPartnerRating: (ratingValue) => {
          if (!activeRoomState || matchEndedPartnerRatingRequestId === null) {
            return
          }

          options.submitPartnerRating(activeRoomState.roomId, ratingValue, matchEndedPartnerRatingRequestId)
        },
        onPartnerRatingSubmitted: () => {
          // requestId се генерира ТУК (синхронно, преди onSubmitPartnerRating
          // по-долу да прочете matchEndedPartnerRatingRequestId) — established
          // pattern, виж sendTableGift/pendingRequestId (crypto.randomUUID()
          // idempotency key). Позволява на handleServerMessage
          // 'partner_rating_result' клона по-долу да различи delayed
          // response от ПРЕДИШЕН submit (Match 1, или дори предишен click в
          // СЪЩИЯ match при F3 retry) от резултата на ТОЗИ конкретен submit
          // — виж doc коментара на matchEndedPartnerRatingRequestId по-горе
          // за пълния "Match 1 result по време на Match 2 submitting" race.
          matchEndedPartnerRatingRequestId = crypto.randomUUID()
          // Temporary optimistic disable ONLY — permanent 'submitted' state
          // (и completed текста в renderMatchEndedScreen) се задава
          // ЕДИНСТВЕНО в handleServerMessage 'partner_rating_result' клона
          // по-долу, след потвърден server response. Виж tri-state doc
          // коментара на matchEndedPartnerRatingState по-горе.
          matchEndedPartnerRatingState = 'submitting'
        },
        onReplayVote: () => {
          if (!activeRoomState) {
            return
          }

          if (activeRoomState.isGuestTrial) {
            returnToLobbyFromMatchEnded()
            options.onGuestTrialReplayRequested()
            return
          }

          options.sendReplayVote(activeRoomState.roomId)
        },
        onLeaveVote: () => {
          if (!activeRoomState) {
            return
          }

          options.sendLeaveMatchVote(activeRoomState.roomId)
        },
      })
    } else if (isShowingScoringPhase && activeRoomState.game?.scoring) {
      clearStablePhaseRenderKey()
      cuttingVisualCountdown.resetCuttingVisualCountdownState()
      renderScoringScreen({
        root: options.root,
        game: activeRoomState.game,
        seats: activeRoomState.seats,
        localSeat: activeRoomState.seat,
        controlledSeat: activeRoomState.controlledSeat,
        winningBid: lastKnownWinningBid,
        countdownSeconds: getScoringVisualCountdownSeconds(),
        animateSumCounters: shouldAnimateScoringPresentation(),
        stageScale,
        scaledStageWidth,
        scaledStageHeight,
      })
      syncScoringCountdownTicker()
    } else if (isShowingPlayingPhase && activeRoomState.game) {
      clearStablePhaseRenderKey()
      cuttingVisualCountdown.resetCuttingVisualCountdownState()
      renderPlayingScreen({
        root: options.root,
        game: activeRoomState.game,
        seats: activeRoomState.seats,
        localSeat: activeRoomState.seat,
        controlledSeat: activeRoomState.controlledSeat,
        roomId: activeRoomState.roomId,
        winningBid: lastKnownWinningBid,
        stageScale,
        scaledStageWidth,
        scaledStageHeight,
        submitPlayCard: submitPlayCardFromUi,
        // Етап 2: и решението „Долу картите“ е заключено до авторитетния
        // snapshot след възстановяване на връзката.
        submitSweepDecision: options.submitSweepDecision === undefined
          ? undefined
          : (roomId: string, decision: 'accept' | 'decline') => {
              if (!options.isConnected() || awaitingResumeSnapshot) return
              options.submitSweepDecision?.(roomId, decision)
            },
        onDeclarationBubbleShown: (seat, lines) => {
          options.gameAudio?.playDeclarationBubble(lines, getSeatGender(seat))
        },
        onPlayedCardLanded: () => {
          options.gameAudio?.playCardOnTable()
        },
        onSweepCaptionShow: (claimantSeat) => {
          options.gameAudio?.playDownTheCards(getSeatGender(claimantSeat))
        },
        syncSeatPanels,
        emojiBubbles: getEmojiBubblesForRender(),
        phraseBubbles: getPhraseBubblesForRender(),
        tournamentBotReplacements: activeRoomState.tournamentBotReplacements,
        cache: playingCache,
      } satisfies RenderPlayingScreenOptions)
    } else if (activeRoomState.game !== null) {
      cuttingVisualCountdown.resetCuttingVisualCountdownState()
      options.root.innerHTML = `
        <div
          ${mobileLayoutAttribute}
          style="
            position:relative;
            min-height:100vh;
            width:100%;
            box-sizing:border-box;
            display:flex;
            align-items:center;
            justify-content:center;
            overflow:hidden;
            background:${tableBackground};
            font-family:Inter, system-ui, sans-serif;
          "
        >
          <div
            style="
              width:min(90vw, 560px);
              border:1px solid rgba(255,255,255,0.16);
              border-radius:24px;
              padding:28px 30px;
              background:rgba(15,23,42,0.72);
              box-shadow:0 24px 60px rgba(2,6,23,0.34);
              text-align:center;
              color:#e2e8f0;
            "
          >
            <div
              style="
                font-size:13px;
                font-weight:900;
                letter-spacing:0.08em;
                text-transform:uppercase;
                color:#93c5fd;
              "
            >
              Зареждане
            </div>

            <div
              style="
                margin-top:12px;
                font-size:28px;
                font-weight:900;
                color:#f8fafc;
              "
            >
              Зареждане на играта...
            </div>

            <div
              style="
                margin-top:10px;
                font-size:15px;
                line-height:1.5;
                color:#cbd5e1;
              "
            >
              Зареждане на играта...
            </div>
          </div>
          ${scoreHudHtml}
        </div>
      `
    } else {
      cuttingVisualCountdown.resetCuttingVisualCountdownState()
      const seatsHtml =
        activeRoomState.seats.length > 0
          ? activeRoomState.seats.map(createSeatCardHtml).join('')
          : `
            <div
              style="
                border:1px dashed rgba(148,163,184,0.28);
                border-radius:18px;
                padding:24px;
                color:#cbd5e1;
                text-align:center;
                background:rgba(15,23,42,0.42);
              "
            >
              Зареждане на играта...
            </div>
          `

      options.root.innerHTML = `
        <div
          ${mobileLayoutAttribute}
          style="
            min-height:100vh;
            box-sizing:border-box;
            padding:${ACTIVE_ROOM_VIEWPORT_VERTICAL_PADDING / 2}px ${ACTIVE_ROOM_VIEWPORT_HORIZONTAL_PADDING / 2}px;
            display:flex;
            align-items:center;
            justify-content:center;
            overflow:hidden;
            background:
              radial-gradient(circle at top, rgba(59,130,246,0.18), transparent 34%),
              linear-gradient(180deg, #081120 0%, #0f172a 100%);
            font-family:Inter, system-ui, sans-serif;
          "
        >
          <div
            style="
              position:relative;
              width:${scaledStageWidth}px;
              height:${scaledStageHeight}px;
              flex:0 0 auto;
            "
          >
            <div
              style="
                position:absolute;
                left:50%;
                top:50%;
                width:${ACTIVE_ROOM_STAGE_WIDTH}px;
                height:${ACTIVE_ROOM_STAGE_HEIGHT}px;
                transform:translate(-50%, -50%) scale(${stageScale});
                transform-origin:center center;
              "
            >
              <div
                style="
                  position:relative;
                  width:100%;
                  height:100%;
                  overflow:hidden;
                  background:
                    radial-gradient(circle at top, rgba(59,130,246,0.18), transparent 34%),
                    linear-gradient(180deg, #081120 0%, #0f172a 100%);
                  color:#e2e8f0;
                "
              >
                <div
                  style="
                    width:1180px;
                    margin:0 auto;
                    padding:34px 0 40px;
                    display:grid;
                    gap:20px;
                  "
                >
                  <div
                    style="
                      border:1px solid rgba(148,163,184,0.18);
                      border-radius:24px;
                      padding:24px;
                      background:rgba(15,23,42,0.72);
                      box-shadow:0 24px 60px rgba(2,6,23,0.34);
                    "
                  >
                    <div
                      style="
                        display:flex;
                        flex-wrap:wrap;
                        align-items:center;
                        justify-content:space-between;
                        gap:16px;
                      "
                    >
                      <div>
                        <div
                          style="
                            font-size:12px;
                            font-weight:900;
                            letter-spacing:0.08em;
                            text-transform:uppercase;
                            color:#93c5fd;
                            margin-bottom:8px;
                          "
                        >
                          Зареждане
                        </div>

                        <h1
                          style="
                            margin:0;
                            font-size:30px;
                            line-height:1.1;
                            font-weight:900;
                            color:#f8fafc;
                          "
                        >
                          Зареждане на играта...
                        </h1>

                        <div
                          style="
                            margin-top:10px;
                            font-size:15px;
                            color:#cbd5e1;
                          "
                        >
                          Изчакваме информация от сървъра.
                        </div>
                      </div>

                      <button
                        type="button"
                        data-active-room-leave-button="1"
                        style="
                          border:0;
                          border-radius:16px;
                          padding:14px 18px;
                          border:1px solid rgba(251,191,36,0.45);
                          background:linear-gradient(180deg, #f6d36b 0%, #c98b1a 100%);
                          color:#171717;
                          font-size:14px;
                          font-weight:900;
                          cursor:pointer;
                          box-shadow:0 14px 32px rgba(0,0,0,0.28);
                        "
                      >
                        Напусни активната стая
                      </button>
                    </div>
                  </div>

                  <div
                    style="
                      display:grid;
                      grid-template-columns:repeat(4, minmax(0, 1fr));
                      gap:16px;
                    "
                  >
                    <div
                      style="
                        border:1px solid rgba(148,163,184,0.18);
                        border-radius:20px;
                        padding:18px;
                        background:rgba(15,23,42,0.72);
                      "
                    >
                      <div style="font-size:12px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#93c5fd;">
                        Стая
                      </div>
                      <div style="margin-top:8px;font-size:18px;font-weight:800;color:#f8fafc;">
                        ${escapeHtml(activeRoomState.roomId)}
                      </div>
                    </div>

                    <div
                      style="
                        border:1px solid rgba(148,163,184,0.18);
                        border-radius:20px;
                        padding:18px;
                        background:rgba(15,23,42,0.72);
                      "
                    >
                      <div style="font-size:12px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#93c5fd;">
                        Твоето място
                      </div>
                      <div style="margin-top:8px;font-size:18px;font-weight:800;color:#f8fafc;">
                        ${SEAT_LABELS[activeRoomState.seat]}
                      </div>
                    </div>

                    <div
                      style="
                        border:1px solid rgba(148,163,184,0.18);
                        border-radius:20px;
                        padding:18px;
                        background:rgba(15,23,42,0.72);
                      "
                    >
                      <div style="font-size:12px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#93c5fd;">
                        Залог
                      </div>
                      <div style="margin-top:8px;font-size:18px;font-weight:800;color:#f8fafc;">
                        ${activeRoomState.stake}
                      </div>
                    </div>

                    <div
                      style="
                        border:1px solid rgba(148,163,184,0.18);
                        border-radius:20px;
                        padding:18px;
                        background:rgba(15,23,42,0.72);
                      "
                    >
                      <div style="font-size:12px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#93c5fd;">
                        Статус
                      </div>
                      <div style="margin-top:8px;font-size:18px;font-weight:800;color:#f8fafc;">
                        ${
                          activeRoomState.isConnected
                            ? 'Свързан със сървъра'
                            : 'Връзката е прекъсната'
                        }
                      </div>
                    </div>
                  </div>

                  <div
                    style="
                      border:1px solid rgba(148,163,184,0.18);
                      border-radius:24px;
                      padding:24px;
                      background:rgba(15,23,42,0.72);
                    "
                  >
                    <div
                      style="
                        display:flex;
                        flex-wrap:wrap;
                        gap:10px 18px;
                        font-size:14px;
                        color:#cbd5e1;
                      "
                    >
                      <div><strong style="color:#f8fafc;">Хора:</strong> ${activeRoomState.humanPlayers}</div>
                      <div><strong style="color:#f8fafc;">Ботове:</strong> ${activeRoomState.botPlayers}</div>
                      <div><strong style="color:#f8fafc;">Статус на стаята:</strong> ${activeRoomState.roomStatus ?? 'няма още'}</div>
                      <div><strong style="color:#f8fafc;">Старт:</strong> ${
                        activeRoomState.shouldStartImmediately ? 'веднага' : 'нормален'
                      }</div>
                    </div>

                    ${
                      activeRoomState.errorText
                        ? `
                          <div
                            style="
                              margin-top:16px;
                              border-radius:16px;
                              padding:14px 16px;
                              background:rgba(127,29,29,0.34);
                              border:1px solid rgba(248,113,113,0.24);
                              color:#fecaca;
                              font-size:14px;
                              font-weight:700;
                            "
                          >
                            ${escapeHtml(activeRoomState.errorText)}
                          </div>
                        `
                        : ''
                    }
                  </div>

                  <div
                    style="
                      display:grid;
                      grid-template-columns:repeat(4, minmax(0, 1fr));
                      gap:16px;
                    "
                  >
                    ${seatsHtml}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      `
    }

    ensureEmojiButton(Boolean(isShowingScoringPhase || isShowingMatchEndedPhase), stageScale)
    syncEmojiPickerPanel(stageScale)
    syncPhrasePickerPanel(stageScale)
    syncActiveRoomOverlayEffects()

    options.root
      .querySelectorAll<HTMLButtonElement>('[data-active-room-cut-index]')
      .forEach((button) => {
        button.addEventListener('click', () => {
          options.gameAudio?.primeGameplaySfx()

          if (!activeRoomState) {
            return
          }

          const cutIndex = Number(button.dataset.activeRoomCutIndex)

          if (!Number.isInteger(cutIndex)) {
            return
          }

          if (!options.isConnected() || awaitingResumeSnapshot) {
            activeRoomState.errorText = awaitingResumeSnapshot
              ? 'Изчаква се актуалното състояние на играта.'
              : 'Няма връзка със сървъра.'
            scheduleActiveRoomRender()
            return
          }

          const currentCycleKey = getCuttingCycleKey(activeRoomState.roomId, activeRoomState.game)

          if (
            currentCycleKey === null ||
            cuttingAnimation.pendingCycleKey === currentCycleKey ||
            cuttingAnimation.isAnimating
          ) {
            return
          }

          cuttingAnimation.pendingCycleKey = currentCycleKey
          if (!isPhoneLayoutViewport()) {
            scheduleActiveRoomRender()
          }
          options.submitCutIndex(activeRoomState.roomId, cutIndex)
        })
      })
  }

  function renderTournamentBannerInnerHtml(banner: { message: string }): string {
    return `
      <div style="display:flex;gap:12px;align-items:flex-start;border:1px solid rgba(250,204,21,0.35);border-radius:8px;background:rgba(15,23,42,0.94);box-shadow:0 16px 44px rgba(2,6,23,0.35);color:#f8fafc;padding:12px 14px;font-size:14px;line-height:1.4;">
        <div style="flex:1;min-width:0;">${escapeHtml(banner.message)}</div>
        <button type="button" data-tournament-banner-dismiss="1" aria-label="Затвори" style="width:28px;height:28px;border:0;border-radius:999px;background:rgba(255,255,255,0.12);color:#fff;font-weight:900;cursor:pointer;">×</button>
      </div>
    `
  }

  // Идемпотентен sync (замества append-only appendTournamentBanners()).
  // Server-side контракт (tournamentCoordinator.ts addBanner(): existing id
  // → връща room-а непроменен) гарантира render-relevant полетата на даден
  // banner.id са immutable за живота му — затова dataset.bannerId-only
  // сравнение е достатъчно, не е нужен content-aware key.
  function syncTournamentBanners(): void {
    if (!activeRoomState) {
      options.root.querySelector('[data-tournament-banner-host="1"]')?.remove()
      return
    }

    const activeBanners = activeRoomState.tournamentBanners.filter(
      (banner) => Date.parse(banner.expiresAt) > Date.now(),
    )
    activeRoomState.tournamentBanners = activeBanners

    const existing = options.root.querySelector<HTMLElement>('[data-tournament-banner-host="1"]')

    if (activeBanners.length === 0) {
      existing?.remove()
      return
    }

    const topBanner = activeBanners[activeBanners.length - 1]!

    if (existing) {
      if (existing.dataset.bannerId === topBanner.id) {
        return
      }

      existing.dataset.bannerId = topBanner.id
      existing.innerHTML = renderTournamentBannerInnerHtml(topBanner)
      return
    }

    const host = document.createElement('div')
    host.setAttribute('data-tournament-banner-host', '1')
    host.dataset.bannerId = topBanner.id
    host.style.cssText = [
      'position:fixed',
      'left:50%',
      'top:max(12px, env(safe-area-inset-top))',
      'transform:translateX(-50%)',
      'z-index:40',
      'width:min(92vw, 560px)',
      'pointer-events:auto',
    ].join(';')
    host.innerHTML = renderTournamentBannerInnerHtml(topBanner)
    // Делегиран listener върху persistent host-а (bind-нат само тук, при
    // създаване) — НЕ closure към конкретния banner.id. Четем
    // host.dataset.bannerId fresh при click, така че dismiss винаги уцелва
    // текущо показания banner, включително след content-update без rebind.
    host.addEventListener('click', (event) => {
      if (!(event.target as HTMLElement).closest('[data-tournament-banner-dismiss="1"]')) {
        return
      }
      if (!activeRoomState) return
      const dismissedId = host.dataset.bannerId
      activeRoomState.tournamentBanners = activeRoomState.tournamentBanners.filter(
        (item) => item.id !== dismissedId,
      )
      scheduleActiveRoomRender()
    })
    options.root.appendChild(host)
  }

  // ── Table gift overlays (Stage 2) ───────────────────────────────────────
  // Dedup СТРОГО по transactionId (никога по sender/recipient/gift — два
  // еднакви подаръка от същия човек са две отделни събития). Bounded:
  // пазим само последните TABLE_GIFT_DEDUP_LIMIT id-та.
  const processedTableGiftTransactionIds = new Set<string>()
  const TABLE_GIFT_DEDUP_LIMIT = 64
  const tableGiftOverlayTimerIds: Partial<Record<Seat, number>> = {}

  /**
   * Presentation-only suppression — НЕ е server/canonical state. Докато
   * седалка присъства тук, syncTableGiftOverlays() изцяло пропуска тоя
   * seat: DOM-ът остава такъв, какъвто е бил (стар overlay, ако имаше, или
   * празен avatar) — новият canonical gift в activeTableGiftOverlays[seat]
   * НЕ се разкрива визуално, докато полетът не приключи. Стойността е
   * transactionId-то, чието landing в момента се очаква за тоя seat —
   * позволява stale-callback защита (§9 от брифа): ако втори live gift
   * пристигне към същия seat, докато първият още лети, mapping-ът се
   * презаписва с новия transactionId; late onfinish на СТАРАТА анимация
   * проверява дали все още е "текущият очакван" преди да revela-не overlay,
   * иначе е no-op (по-новият полет вече ще си има собствен onfinish).
   */
  const pendingLandingTransactionIdBySeat: Partial<Record<Seat, string>> = {}

  function rememberTableGiftTransaction(transactionId: string): void {
    processedTableGiftTransactionIds.add(transactionId)
    if (processedTableGiftTransactionIds.size > TABLE_GIFT_DEDUP_LIMIT) {
      const oldest = processedTableGiftTransactionIds.values().next().value
      if (oldest !== undefined) {
        processedTableGiftTransactionIds.delete(oldest)
      }
    }
  }

  /**
   * Reconnect path. Пълни overlay state-а от room_snapshot — БЕЗ да пуска
   * летящата анимация (тя тръгва изключително от live table_gift_item_sent
   * push). Транзакциите се маркират като видени, за да не се анимира
   * повторно, ако същият broadcast дойде след snapshot-а.
   */
  function applyActiveTableGiftsFromSnapshot(gifts: ActiveTableGiftSnapshot[]): void {
    if (!activeRoomState) return

    const nowMs = Date.now()

    for (const gift of gifts) {
      if (Date.parse(gift.expiresAt) <= nowMs) continue

      rememberTableGiftTransaction(gift.transactionId)
      activeRoomState.activeTableGiftOverlays[gift.recipientSeat] = {
        transactionId: gift.transactionId,
        giftItemId: gift.giftItemId,
        giftName: gift.giftName,
        imageUrl: gift.imageUrl,
        senderSeat: gift.senderSeat,
        senderKind: gift.senderKind ?? 'participant',
        senderDisplayName: gift.senderDisplayName,
        expiresAt: gift.expiresAt,
      }
      // Reconnect семантика (§6 от брифа): overlay-ът трябва да се покаже
      // ВЕДНАГА, без flight/pending-landing изчакване. Ако тоя seat случайно
      // е бил suppressed от полет, прекъснат преди reconnect-а (rare race —
      // потребителят refresh-ва точно докато gift-ът лети), премахваме
      // маркера тук explicit — snapshot path никога не вика
      // playTableGiftFlightAnimation, значи никой onfinish/fallback не би
      // го освободил сам, и overlay-ът би останал hidden завинаги.
      delete pendingLandingTransactionIdBySeat[gift.recipientSeat]
    }
  }

  function clearTableGiftOverlayTimer(seat: Seat): void {
    const timerId = tableGiftOverlayTimerIds[seat]
    if (timerId !== undefined) {
      window.clearTimeout(timerId)
      delete tableGiftOverlayTimerIds[seat]
    }
  }

  // seat е АБСОЛЮТЕН server seat — DOM slot-овете са keyed по абсолютен
  // seat (визуалната ротация е в позиционирането на anchor-а).
  function hideTableGiftOverlayNode(seat: Seat): void {
    const host = document.body.querySelector<HTMLElement>('[data-seat-panels-host="1"]')
    const node = host?.querySelector<HTMLElement>(`[data-seat-gift-overlay="${seat}"]`)
    if (!node) return
    // Fade-in transition-ът е изчистен (виж syncTableGiftOverlays) — трябва
    // да се презададе тук, само за fade-out момента.
    node.style.transition = `opacity ${TABLE_GIFT_FADE_MS}ms ease`
    node.style.opacity = '0'
    window.setTimeout(() => {
      if (node.dataset.giftTransactionId === undefined) return
      node.style.display = 'none'
      node.innerHTML = ''
      delete node.dataset.giftTransactionId
    }, TABLE_GIFT_FADE_MS)
  }

  // ROOT CAUSE на "gift image по-малка от avatar area": image-ът беше
  // хардкоднат на 82% width/height с padding около него. Slot-ът
  // (renderSeatGiftOverlaySlot, position:absolute;inset:0 спрямо СЪЩИЯ
  // data-profile-seat-btn container, в който живее и avatar <img>-ът) вече
  // е точно avatar-size — тук само трябва image-ът реално да запълни целия
  // slot (100%/100%), а не 82% от него. Gift изображенията са квадратни,
  // avatar <img> ползва object-fit:cover — object-fit:cover тук дава
  // идентичен резултат за квадратен source в квадратен/почти-квадратен
  // target и гарантира пълно покритие без празни ивици, точно като avatar-а.
  // Img-ът тук нарочно НЕ носи собствен position:absolute/inset:0 — wrapping
  // div-ът (renderSeatGiftOverlaySlot) вече е position:absolute;inset:0
  // спрямо data-profile-seat-btn, така img-ът просто трябва да запълни тоя
  // wrapper (100%/100%), точно както avatar <img>-ът запълва directно
  // data-profile-seat-btn-а. Двоен absolute positioning (wrapper + img)
  // не променя финалните dimensions, но е ненужна layout/compositing
  // разлика спрямо avatar path-а — премахнат за максимално еквивалентен
  // render path (виж брифа "gift image да използва максимално същия
  // DOM/CSS/rendering path като normal avatar image").
  function renderTableGiftOverlayInnerHtml(overlay: ActiveTableGiftOverlay): string {
    return `
      <img
        src="${escapeHtml(overlay.imageUrl)}"
        alt="${escapeHtml(overlay.giftName)}"
        style="
          width:100%;
          height:100%;
          object-fit:cover;
          display:block;
        "
      />
    `
  }

  /**
   * Идемпотентен DOM sync за 60-секундните overlay-и (моделиран по
   * syncTournamentBanners): филтрира по expiresAt, пише само когато
   * transactionId се е сменил, и въоръжава self-clear таймер с ОСТАВАЩОТО
   * време (expiresAt - now), не с фиксирани 60 сек — сървърът е
   * authoritative за изтичането, така reconnect показва точния остатък.
   */
  function syncTableGiftOverlays(): void {
    if (!activeRoomState) return

    const host = document.body.querySelector<HTMLElement>('[data-seat-panels-host="1"]')
    if (!host) return

    const nowMs = Date.now()

    for (const [seatKey, overlay] of Object.entries(activeRoomState.activeTableGiftOverlays) as [
      Seat,
      ActiveTableGiftOverlay | undefined,
    ][]) {
      if (!overlay) continue

      // Presentation timing fix: докато летящата анимация за ТОЗИ конкретен
      // transaction still тича, DOM-ът за seat-а остава напълно недокоснат —
      // canonical state (по-горе) вече е новия gift, но визуално не го
      // разкриваме преди landing (виж playTableGiftFlightAnimation onfinish).
      // Стар overlay (ако имаше) си остава видим точно както е бил.
      if (pendingLandingTransactionIdBySeat[seatKey] === overlay.transactionId) {
        continue
      }

      const remainingMs = Date.parse(overlay.expiresAt) - nowMs

      if (remainingMs <= 0) {
        clearTableGiftOverlayTimer(seatKey)
        delete activeRoomState.activeTableGiftOverlays[seatKey]
        hideTableGiftOverlayNode(seatKey)
        continue
      }

      const node = host.querySelector<HTMLElement>(`[data-seat-gift-overlay="${seatKey}"]`)
      if (!node) continue

      if (node.dataset.giftTransactionId !== overlay.transactionId) {
        node.dataset.giftTransactionId = overlay.transactionId
        node.innerHTML = renderTableGiftOverlayInnerHtml(overlay)
      }

      // Винаги (re)прилагаме визуалното състояние — пълен rebuild на
      // seat panels нулира inline стиловете.
      // ROOT CAUSE на "gift overlay изглежда по-меко от normal avatar
      // <img>": persistent `transition:opacity` (зададена веднъж тук и
      // никога не махана) държи node-а в composited-layer state за
      // ЦЕЛИТЕ 60 секунди показване, не само за 320ms fade-in момента —
      // nested fractional scale(0.8/0.9) × panelScale transform-ите от
      // parent-ите после минават през допълнителен raster/resize stage
      // на тоя composited layer, вместо direct non-layered paint (какъвто
      // получава avatar <img>, който няма НИКАКЪВ transition). Затова
      // transition-ът тук се маха веднага след fade-in-а завърши — node-ът
      // остава статично видим (opacity:1, без active transition) през
      // останалата част от 60-те секунди, идентично на avatar paint path-а.
      node.style.display = 'flex'
      node.style.transition = `opacity ${TABLE_GIFT_FADE_MS}ms ease`
      node.style.opacity = '1'
      window.setTimeout(() => {
        node.style.transition = ''
      }, TABLE_GIFT_FADE_MS)

      if (tableGiftOverlayTimerIds[seatKey] === undefined) {
        tableGiftOverlayTimerIds[seatKey] = window.setTimeout(() => {
          delete tableGiftOverlayTimerIds[seatKey]
          if (activeRoomState) {
            delete activeRoomState.activeTableGiftOverlays[seatKey]
          }
          hideTableGiftOverlayNode(seatKey)
        }, remainingMs)
      }
    }
  }

  function clearAllTableGiftOverlays(): void {
    // Летящите подаръци и "От {име}" надписите живеят в document.body —
    // teardown (Изход/напускане/нова стая) ги прекратява, вместо да
    // долетят/останат над lobby-то.
    for (const flight of [...activeTableGiftFlights]) flight.cancel()
    activeTableGiftFlights.clear()
    clearAllSpectatorGiftSenderLabels()
    for (const seat of Object.keys(tableGiftOverlayTimerIds) as Seat[]) {
      clearTableGiftOverlayTimer(seat)
    }
    processedTableGiftTransactionIds.clear()
    // Изчиства и pending-landing suppression state-а — иначе stale entry
    // от прекъснат полет (напр. напускане на стаята по средата на
    // анимацията) би "заключил" overlay-а на тоя seat скрит завинаги в
    // следваща стая/reconnect, тъй като новите gift-ове там никога няма да
    // имат СЪЩИЯ transactionId, за да минат release guard-а естествено.
    for (const seat of Object.keys(pendingLandingTransactionIdBySeat) as Seat[]) {
      delete pendingLandingTransactionIdBySeat[seat]
    }
    if (activeRoomState) {
      activeRoomState.activeTableGiftOverlays = {}
    }
    document.body.querySelector('[data-table-gift-flight-layer="1"]')?.remove()
  }

  /**
   * Летяща анимация от avatar-а на изпращача към avatar-а на получателя.
   *
   * Techniques (следва CLAUDE.md CSS правилата):
   *  - Отделен, преизползван position:fixed / pointer-events:none слой,
   *    закачен веднъж към document.body — не се пресъздава за всеки полет.
   *  - Web Animations API с translate/scale/opacity — НИКОГА top/left, за
   *    да няма layout thrashing.
   *  - Всеки полет е собствен DOM node, затова паралелни подаръци към
   *    различни получатели просто летят едновременно, без нужда от
   *    изкуствен single-lane FIFO queue (заданието изрично разрешава
   *    по-простото решение, ако визуално е чисто).
   */
  // Маха тоя seat от pending-landing suppression-а САМО ако transactionId-то
  // все още съвпада с очакваното (stale-callback защита, §9 от брифа) —
  // late onfinish/fallback на изпреварен (по-стар) полет никога не бива да
  // revela-не/скрие overlay-а на по-нов, вече landнал gift. Праща render,
  // за да може syncTableGiftOverlays() реално да покаже canonical state-а.
  function releasePendingTableGiftLanding(recipientSeat: Seat, transactionId: string): void {
    if (pendingLandingTransactionIdBySeat[recipientSeat] !== transactionId) {
      return
    }
    delete pendingLandingTransactionIdBySeat[recipientSeat]
    syncTableGiftOverlays()
  }

  // Belot spectator gift: "От {име}" надпис върху долната част на avatar-а на
  // получателя, 4 s след РЕАЛНИЯ landing (никога от snapshot hydration).
  // Body-level fixed елемент (не вътре в overlay node-а — той е clip-нат и
  // се пренаписва при panel rebuild). Keyed по recipient seat (по-нов gift на
  // същия получател заменя надписа — "последният печели"), guard-нат по
  // transactionId (стар timer не маха по-нов надпис).
  // Origin на летящия подарък: седалката на participant sender-а, или
  // spectator viewer anchor-ът горе вдясно (spectator sender няма седалка).
  type TableGiftFlightOrigin = { kind: 'seat'; seat: Seat } | { kind: 'spectator' }
  const SPECTATOR_GIFT_SENDER_LABEL_MS = 4000
  const spectatorGiftSenderLabelBySeat: Partial<Record<Seat, { transactionId: string; timerId: number }>> = {}
  const activeTableGiftFlights = new Set<Animation>()

  function removeSpectatorGiftSenderLabel(seat: Seat): void {
    const entry = spectatorGiftSenderLabelBySeat[seat]
    if (entry) window.clearTimeout(entry.timerId)
    delete spectatorGiftSenderLabelBySeat[seat]
    document.body.querySelector(`[data-table-gift-sender-label="${seat}"]`)?.remove()
  }

  function clearAllSpectatorGiftSenderLabels(): void {
    for (const seat of Object.keys(spectatorGiftSenderLabelBySeat) as Seat[]) {
      removeSpectatorGiftSenderLabel(seat)
    }
    document.body.querySelectorAll('[data-table-gift-sender-label]').forEach((node) => node.remove())
  }

  function showSpectatorGiftSenderLabel(recipientSeat: Seat, transactionId: string): void {
    const overlay = activeRoomState?.activeTableGiftOverlays[recipientSeat]
    // Всеки landing на този получател маха стария надпис (и participant gift).
    removeSpectatorGiftSenderLabel(recipientSeat)
    if (!overlay || overlay.transactionId !== transactionId || overlay.senderKind !== 'spectator') return
    const anchor = document.body.querySelector<HTMLElement>(
      `[data-seat-panels-host="1"] [data-profile-seat-btn="${recipientSeat}"]`,
    )
    const rect = anchor?.getBoundingClientRect()
    if (!rect || rect.width === 0) return

    const label = document.createElement('div')
    label.setAttribute('data-table-gift-sender-label', recipientSeat)
    label.dataset.transactionId = transactionId
    label.textContent = `От ${overlay.senderDisplayName}`
    const maxWidthPx = Math.max(120, Math.min(220, window.innerWidth - 16))
    label.style.cssText = [
      'position:fixed',
      'left:0px',
      `top:${Math.round(rect.bottom - 6)}px`,
      'transform:translateY(-100%)',
      `max-width:${maxWidthPx}px`,
      'padding:3px 9px',
      'border-radius:999px',
      'background:rgba(10,10,10,0.82)',
      'border:1px solid rgba(212,165,32,0.7)',
      'color:#f8e7b0',
      'font:700 12px/1.3 Inter, system-ui, sans-serif',
      'white-space:nowrap',
      'overflow:hidden',
      'text-overflow:ellipsis',
      'pointer-events:none',
      'z-index:61',
      'box-sizing:border-box',
    ].join(';')
    document.body.appendChild(label)
    // Центриран върху avatar-а, но clamp-нат в viewport-а (mobile странични места).
    const labelWidth = label.getBoundingClientRect().width
    const centeredLeft = rect.left + rect.width / 2 - labelWidth / 2
    const clampedLeft = Math.max(8, Math.min(window.innerWidth - 8 - labelWidth, centeredLeft))
    label.style.left = `${Math.round(clampedLeft)}px`

    const timerId = window.setTimeout(() => {
      if (spectatorGiftSenderLabelBySeat[recipientSeat]?.transactionId !== transactionId) return
      removeSpectatorGiftSenderLabel(recipientSeat)
    }, SPECTATOR_GIFT_SENDER_LABEL_MS)
    spectatorGiftSenderLabelBySeat[recipientSeat] = { transactionId, timerId }
  }

  // Live landing (или fallback reveal без анимация): release на overlay-а +
  // spectator sender надпис. Надписът е вързан за транзакцията, НЕ за
  // pending-landing маркера (snapshot hydration може да го е махнал рано —
  // известен общ timing проблем, не се поправя тук).
  // Визуалният център на масата за spectator gift waypoint-а: средата на
  // четирите profile anchor-а (top/bottom/left/right са разположени около
  // масата във всяка фаза, desktop и mobile). Fallback: центърът на viewport-а.
  function getTableGiftFlightCenter(panelsHost: HTMLElement): { x: number; y: number } {
    const centers = Array.from(panelsHost.querySelectorAll<HTMLElement>('[data-profile-seat-btn]'))
      .map((node) => node.getBoundingClientRect())
      .filter((rect) => rect.width > 0 && rect.height > 0)
      .map((rect) => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }))
    if (centers.length < 2) return { x: window.innerWidth / 2, y: window.innerHeight / 2 }
    const xs = centers.map((c) => c.x)
    const ys = centers.map((c) => c.y)
    return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 }
  }

  function landTableGift(recipientSeat: Seat, transactionId: string): void {
    releasePendingTableGiftLanding(recipientSeat, transactionId)
    showSpectatorGiftSenderLabel(recipientSeat, transactionId)
  }

  function playTableGiftFlightAnimation(
    origin: TableGiftFlightOrigin,
    recipientSeat: Seat,
    imageUrl: string,
    transactionId: string,
  ): void {
    // Fallback (§7 от брифа): ако анимацията не може безопасно да
    // стартира (без Web Animations API, липсващ seat-panels host, липсващ
    // sender/recipient DOM anchor, или zero-size rect — все още не е
    // layout-нато), overlay-ът НЕ бива да остане hidden завинаги — веднага
    // освобождаваме suppression-а и показваме canonical state-а directно.
    if (typeof document.createElement('div').animate !== 'function') {
      landTableGift(recipientSeat, transactionId)
      return
    }

    const panelsHost = document.body.querySelector<HTMLElement>('[data-seat-panels-host="1"]')
    if (!panelsHost) {
      landTableGift(recipientSeat, transactionId)
      return
    }

    // ВАЖНО (потвърдено срещу реалния DOM): data-profile-seat-btn и
    // data-seat-gift-overlay носят АБСОЛЮТНИЯ server seat, не визуалния —
    // per-player ротацията се прилага чрез ПОЗИЦИОНИРАНЕТО на anchor-а
    // (getCuttingSeatPanelAnchorStyle(visualSeat, ...)), не чрез стойността
    // на атрибута. Затова тук се търси директно по абсолютния seat, а
    // getBoundingClientRect връща вече правилната визуална позиция.
    const toSeatNode = panelsHost.querySelector<HTMLElement>(
      `[data-profile-seat-btn="${recipientSeat}"]`,
    )
    // Spectator sender: viewer иконата горе вдясно (участник) или невидимият
    // anchor на същата позиция (spectator viewer) — виж
    // getBelotSpectatorViewerOriginRect.
    const fromRect: DOMRect | null = origin.kind === 'spectator'
      ? getBelotSpectatorViewerOriginRect()
      : panelsHost.querySelector<HTMLElement>(`[data-profile-seat-btn="${origin.seat}"]`)?.getBoundingClientRect() ?? null

    if (!fromRect || !toSeatNode) {
      landTableGift(recipientSeat, transactionId)
      return
    }

    const toRect = toSeatNode.getBoundingClientRect()

    if (fromRect.width === 0 || toRect.width === 0) {
      landTableGift(recipientSeat, transactionId)
      return
    }

    let layer = document.body.querySelector<HTMLElement>('[data-table-gift-flight-layer="1"]')
    if (!layer) {
      layer = document.createElement('div')
      layer.setAttribute('data-table-gift-flight-layer', '1')
      layer.style.cssText = [
        'position:fixed',
        'inset:0',
        'pointer-events:none',
        'z-index:60',
      ].join(';')
      document.body.appendChild(layer)
    }

    const flyer = document.createElement('img')
    flyer.src = imageUrl
    flyer.alt = ''
    // Landing-геометрия (§3 от брифа): базовият flyer размер е ТОЧНО
    // recipient avatar rect-а (toRect), не fixed константа — при landing
    // (scale 1, offset 1 в keyframe-овете по-долу) flyer-ът вече съвпада
    // 1:1 с permanent 60-sec overlay-а (position:absolute;inset:0;
    // width:100%;height:100% спрямо СЪЩИЯ data-profile-seat-btn container,
    // виж renderTableGiftOverlayInnerHtml) — нула visual "jump" при
    // прехвърлянето. minWidthPx guard-ва срещу изроден 0px rect edge case.
    const minWidthPx = Math.max(toRect.width, 1)
    const minHeightPx = Math.max(toRect.height, 1)
    flyer.style.cssText = [
      'position:absolute',
      'left:0',
      'top:0',
      `width:${minWidthPx}px`,
      `height:${minHeightPx}px`,
      'object-fit:cover',
      'filter:drop-shadow(0 8px 18px rgba(0,0,0,0.5))',
      'will-change:transform,opacity',
    ].join(';')
    layer.appendChild(flyer)

    const fromX = fromRect.left + fromRect.width / 2 - minWidthPx / 2
    const fromY = fromRect.top + fromRect.height / 2 - minHeightPx / 2
    const toX = toRect.left + toRect.width / 2 - minWidthPx / 2
    const toY = toRect.top + toRect.height / 2 - minHeightPx / 2

    // Participant sender: непроменената дъга (лека дъга нагоре между seat-овете).
    // Belot spectator sender: 2 сегмента — от viewer anchor-а горе вдясно по
    // диагонал към центъра на масата, после към получателя (иначе дъгата
    // "min(fromY,toY) - 60" от горния ръб минава по самия горен край на екрана).
    let keyframes: Keyframe[]
    if (origin.kind === 'spectator') {
      const center = getTableGiftFlightCenter(panelsHost)
      const centerX = center.x - minWidthPx / 2
      const centerY = center.y - minHeightPx / 2
      keyframes = [
        // Поява при spectator anchor-а.
        { transform: `translate(${fromX}px, ${fromY}px) scale(0.2)`, opacity: 0, offset: 0 },
        { transform: `translate(${fromX}px, ${fromY}px) scale(1)`, opacity: 1, offset: 0.1 },
        // Сегмент 1: диагонално към центъра на масата.
        { transform: `translate(${centerX}px, ${centerY}px) scale(1.08)`, opacity: 1, offset: 0.48 },
        // Сегмент 2: от центъра към получателя + bounce.
        { transform: `translate(${toX}px, ${toY}px) scale(1.22)`, opacity: 1, offset: 0.88 },
        { transform: `translate(${toX}px, ${toY}px) scale(0.92)`, opacity: 0.9, offset: 1 },
      ]
    } else {
      keyframes = [
        // Поява при изпращача.
        { transform: `translate(${fromX}px, ${fromY}px) scale(0.2)`, opacity: 0, offset: 0 },
        { transform: `translate(${fromX}px, ${fromY}px) scale(1)`, opacity: 1, offset: 0.13 },
        // Полет с лека дъга нагоре.
        {
          transform: `translate(${(fromX + toX) / 2}px, ${Math.min(fromY, toY) - 60}px) scale(1.08)`,
          opacity: 1,
          offset: 0.62,
        },
        // Кацане + bounce.
        { transform: `translate(${toX}px, ${toY}px) scale(1.22)`, opacity: 1, offset: 0.88 },
        { transform: `translate(${toX}px, ${toY}px) scale(0.92)`, opacity: 0.9, offset: 1 },
      ]
    }

    const animation = flyer.animate(
      keyframes,
      {
        duration: TABLE_GIFT_FLIGHT_MS,
        easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)',
        fill: 'both',
      },
    )

    activeTableGiftFlights.add(animation)
    animation.onfinish = () => {
      flyer.remove()
      activeTableGiftFlights.delete(animation)
      // Landing: освобождава suppression-а САМО ако transactionId-то все
      // още е "текущо очакваното" за тоя seat (виж releasePendingTableGiftLanding
      // stale-callback защитата) — после syncTableGiftOverlays() реално
      // разкрива canonical overlay-а. Ако вече е надминат от по-нов gift
      // (различен transactionId в pendingLandingTransactionIdBySeat), този
      // late callback е no-op — по-новият полет ще си свърши работата сам.
      // Реалният landing активира и spectator "От {име}" надписа (guard по
      // transactionId вътре в showSpectatorGiftSenderLabel).
      landTableGift(recipientSeat, transactionId)
    }
    animation.oncancel = () => {
      flyer.remove()
      activeTableGiftFlights.delete(animation)
      // Fallback (§7): cancel (напр. room end/cleanup по средата на полета)
      // не бива да остави overlay-а hidden завинаги.
      releasePendingTableGiftLanding(recipientSeat, transactionId)
    }
  }

  // ── In-game gift selector (Stage 2) ─────────────────────────────────────
  // Самостоятелен, лек модал в active-room слоя (lobby модалът живее в друг
  // DOM tree/контролер и не се преизползва). Fresh catalog fetch при всяко
  // отваряне — същият root-cause fix като в Stage 1 openGiftItemModal.
  type TableGiftCatalogItem = {
    giftItemId: string
    name: string
    imageUrl: string
    price: number
  }

  let tableGiftModal: {
    recipientSeat: Seat
    recipientProfileId: string
    recipientName: string
    items: TableGiftCatalogItem[]
    isLoading: boolean
    errorText: string | null
    submittingGiftItemId: string | null
    pendingRequestId: string | null
  } | null = null
  let tableGiftCatalogRequestToken = 0
  let tableGiftToastTimerId: number | null = null
  // Проверка за блокиране преди отваряне на селектора — един in-flight
  // наведнъж (повторни кликове се игнорират). closeTableGiftModal (вкл. всички
  // reset/exit пътища) я инвалидира; резултатът се прилага само ако СЪЩАТА
  // стая и СЪЩИЯТ получател на мястото са все още актуални.
  let tableGiftPrecheck: { token: number; roomId: string; seat: Seat; profileId: string } | null = null
  let tableGiftPrecheckToken = 0

  function getMyYellowCoinsBalance(): number | null {
    return options.getAuthSession?.()?.profile?.yellowCoinsBalance ?? null
  }

  function clearTableGiftPrecheck(): void {
    tableGiftPrecheck = null
    setGiftPrecheckPending('belot-table-gift', null)
  }

  function showTableGiftRecipientBlocked(profileId: string, code: ProfileAccessBlockCode): void {
    profileAccessBlockPopup = { profileId, code }
    renderProfileAccessBlockPopupState()
  }

  function openTableGiftModal(recipientSeat: Seat): void {
    if (!activeRoomState || tableGiftPrecheck !== null) return

    const seatSnapshot = activeRoomState.seats.find((s) => s.seat === recipientSeat)
    if (!seatSnapshot || !seatSnapshot.profileId) return
    const controlledSeat = activeRoomState.controlledSeat
    if (controlledSeat !== null && recipientSeat === controlledSeat) return

    const token = ++tableGiftPrecheckToken
    const roomId = activeRoomState.roomId
    const profileId = seatSnapshot.profileId
    tableGiftPrecheck = { token, roomId, seat: recipientSeat, profileId }
    setGiftPrecheckPending('belot-table-gift', `[data-active-room-gift-icon="${recipientSeat}"]`)

    void (async () => {
      const result = await precheckGiftRecipient(options.onProfileByIdLoad, profileId)
      if (tableGiftPrecheck?.token !== token) return
      clearTableGiftPrecheck()
      // Остарял резултат: друга/напусната стая или друг играч на мястото.
      if (!activeRoomState || activeRoomState.roomId !== roomId) return
      if (activeRoomState.seats.find((s) => s.seat === recipientSeat)?.profileId !== profileId) return

      if (result.status === 'blocked') {
        showTableGiftRecipientBlocked(profileId, result.code)
        return
      }
      if (result.status === 'error') {
        showTableGiftToast(result.message)
        return
      }
      openTableGiftModalAfterPrecheck(recipientSeat)
    })()
  }

  function openTableGiftModalAfterPrecheck(recipientSeat: Seat): void {
    if (!activeRoomState) return

    const seatSnapshot = activeRoomState.seats.find((s) => s.seat === recipientSeat)
    // Bots вече са допустими gift targets (Stage 2.1), стига да имат реален
    // profileId (regular matchmaking bots имат стабилен DB-backed profileId
    // — виж resolveTableGiftParticipants.ts). Празни места и rare bot без
    // profileId (bot pool изчерпан fallback) остават блокирани тук, и на
    // сървъра. !seatSnapshot.profileId покрива и null, и undefined (по-стар
    // snapshot).
    if (!seatSnapshot || !seatSnapshot.profileId) return

    // Собственото (КОНТРОЛИРАНО) място, не perspective seat-ът — spectator
    // (controlledSeat=null) може да подари и на визуално долния играч.
    const controlledSeat = activeRoomState.controlledSeat
    if (controlledSeat !== null && recipientSeat === controlledSeat) return

    tableGiftModal = {
      recipientSeat,
      recipientProfileId: seatSnapshot.profileId,
      recipientName: seatSnapshot.displayName,
      items: [],
      isLoading: true,
      errorText: null,
      submittingGiftItemId: null,
      pendingRequestId: null,
    }
    syncTableGiftModal()

    const requestToken = ++tableGiftCatalogRequestToken

    if (!options.onGiftItemCatalogLoad) {
      tableGiftModal.isLoading = false
      tableGiftModal.errorText = 'Подаряването временно не е налично.'
      syncTableGiftModal()
      return
    }

    void (async () => {
      const result = await options.onGiftItemCatalogLoad!()
      // Stale response — модалът е затворен/презареден междувременно.
      if (requestToken !== tableGiftCatalogRequestToken || tableGiftModal === null) return
      tableGiftModal.isLoading = false
      if (result.ok) {
        tableGiftModal.items = result.items
      } else {
        tableGiftModal.errorText = result.message
      }
      syncTableGiftModal()
    })()
  }

  function closeTableGiftModal(): void {
    clearTableGiftPrecheck()
    tableGiftCatalogRequestToken += 1
    tableGiftModal = null
    syncTableGiftModal()
  }

  function submitTableGift(giftItemId: string): void {
    if (!activeRoomState || tableGiftModal === null) return
    // Guard срещу repeat click — същият pattern като giftItemModalSubmittingId.
    if (tableGiftModal.submittingGiftItemId !== null) return

    if (!options.isConnected() || !options.sendTableGift) {
      tableGiftModal.errorText = 'Няма връзка със сървъра.'
      syncTableGiftModal()
      return
    }

    // requestId се генерира client-side — idempotency key за
    // giftItemStore.sendGiftItem (UNIQUE request_id). Повторен submit със
    // същия requestId не дебитира повторно и не праща втори broadcast.
    const requestId = crypto.randomUUID()
    tableGiftModal.submittingGiftItemId = giftItemId
    tableGiftModal.pendingRequestId = requestId
    tableGiftModal.errorText = null
    syncTableGiftModal()

    options.sendTableGift(
      activeRoomState.roomId,
      tableGiftModal.recipientProfileId,
      giftItemId,
      requestId,
    )
  }

  function handleTableGiftSendResult(message: {
    requestId: string
    ok: boolean
    message?: string
    code?: ProfileAccessBlockCode
    chargedPrice?: number
    senderBalanceAfter?: number
  }): void {
    if (tableGiftModal === null || tableGiftModal.pendingRequestId !== message.requestId) {
      return
    }

    if (!message.ok) {
      // Единственото изключение от "не затваряй модала при грешка": сървърът
      // отказа заради блокиране (напр. block, направен докато селекторът е
      // отворен) — затваряме селектора и показваме popup-а за СЪЩИЯ получател,
      // към който е бил този request.
      if (isProfileAccessBlockCode(message.code)) {
        const blockedProfileId = tableGiftModal.recipientProfileId
        closeTableGiftModal()
        showTableGiftRecipientBlocked(blockedProfileId, message.code)
        return
      }
      tableGiftModal.submittingGiftItemId = null
      tableGiftModal.pendingRequestId = null
      tableGiftModal.errorText = message.message ?? 'Подаръкът не беше изпратен.'
      syncTableGiftModal()
      return
    }

    // Server-authoritative нов баланс — пише се в СЪЩОТО поле, което чете
    // цялото останало UI (никакво второ огледало на баланса).
    const authSession = options.getAuthSession?.() ?? null
    if (authSession?.profile && typeof message.senderBalanceAfter === 'number') {
      authSession.profile.yellowCoinsBalance = message.senderBalanceAfter
    }

    // Селекторът се затваря САМО след success отговор от сървъра.
    closeTableGiftModal()
    showTableGiftToast(
      typeof message.chargedPrice === 'number'
        ? `Подаръкът е изпратен. -${message.chargedPrice} жълтици`
        : 'Подаръкът е изпратен.',
    )
  }

  // Non-blocking toast — НЕ спира игрови таймери и не блокира input.
  function showTableGiftToast(text: string): void {
    document.body.querySelector('[data-table-gift-toast="1"]')?.remove()
    if (tableGiftToastTimerId !== null) {
      window.clearTimeout(tableGiftToastTimerId)
      tableGiftToastTimerId = null
    }

    const toast = document.createElement('div')
    toast.setAttribute('data-table-gift-toast', '1')
    toast.style.cssText = [
      'position:fixed',
      'left:50%',
      'bottom:max(96px, env(safe-area-inset-bottom))',
      'transform:translateX(-50%)',
      'z-index:70',
      'padding:10px 18px',
      'border-radius:999px',
      'background:linear-gradient(180deg, rgba(34,34,34,0.97) 0%, rgba(12,12,12,0.98) 100%)',
      'border:1px solid rgba(245,187,55,0.75)',
      'color:#fde68a',
      'font-size:14px',
      'font-weight:800',
      'box-shadow:0 12px 26px rgba(0,0,0,0.45)',
      'pointer-events:none',
    ].join(';')
    toast.textContent = text
    document.body.appendChild(toast)

    tableGiftToastTimerId = window.setTimeout(() => {
      tableGiftToastTimerId = null
      toast.remove()
    }, 3200)
  }

  function renderTableGiftModalInnerHtml(): string {
    if (tableGiftModal === null) return ''

    const balance = getMyYellowCoinsBalance()
    const balanceText = balance === null ? '—' : String(balance)

    const bodyHtml = tableGiftModal.isLoading
      ? `<div style="padding:24px;text-align:center;color:#cbd5f5;font-size:14px;font-weight:700;">Зареждане…</div>`
      : tableGiftModal.items.length === 0
        ? `<div style="padding:24px;text-align:center;color:#cbd5f5;font-size:14px;font-weight:700;">Няма налични подаръци.</div>`
        : `<div style="
              display:grid;
              grid-template-columns:repeat(auto-fill, minmax(104px, 1fr));
              gap:10px;
              padding:14px;
              max-height:min(52vh, 380px);
              overflow-y:auto;
            ">
            ${tableGiftModal.items
              .map((item) => {
                const isSubmitting = tableGiftModal!.submittingGiftItemId === item.giftItemId
                const isAnySubmitting = tableGiftModal!.submittingGiftItemId !== null
                // Недостатъчен баланс — визуално disabled; сървърът пак
                // валидира авторитетно (client-side е само UX).
                const cannotAfford = balance !== null && balance < item.price
                const isDisabled = cannotAfford || isAnySubmitting
                return `
                  <div
                    ${isDisabled ? '' : `data-table-gift-pick="${escapeHtml(item.giftItemId)}"`}
                    style="
                      border-radius:14px;
                      border:1px solid ${isSubmitting ? 'rgba(245,187,55,0.95)' : 'rgba(148,163,184,0.35)'};
                      background:rgba(15,23,42,0.85);
                      padding:8px;
                      text-align:center;
                      cursor:${isDisabled ? 'not-allowed' : 'pointer'};
                      opacity:${cannotAfford ? '0.42' : '1'};
                    "
                  >
                    <img
                      src="${escapeHtml(item.imageUrl)}"
                      alt="${escapeHtml(item.name)}"
                      style="width:100%;height:72px;object-fit:contain;display:block;"
                    />
                    <div style="margin-top:6px;font-size:12px;font-weight:800;color:#e2e8f0;overflow-wrap:anywhere;">${escapeHtml(item.name)}</div>
                    <div style="margin-top:2px;font-size:12px;font-weight:900;color:#fde68a;">${item.price} ж.</div>
                  </div>
                `
              })
              .join('')}
          </div>`

    const errorHtml = tableGiftModal.errorText
      ? `<div style="padding:0 14px 12px;color:#fca5a5;font-size:13px;font-weight:800;">${escapeHtml(tableGiftModal.errorText)}</div>`
      : ''

    return `
      <div
        data-table-gift-modal-backdrop="1"
        style="
          position:fixed;
          inset:0;
          background:rgba(3,7,18,0.72);
          display:flex;
          align-items:center;
          justify-content:center;
          padding:16px;
        "
      >
        <div style="
          width:min(94vw, 460px);
          border-radius:20px;
          border:1px solid rgba(245,187,55,0.6);
          background:linear-gradient(180deg, rgba(30,30,30,0.99) 0%, rgba(10,10,10,0.99) 100%);
          box-shadow:0 24px 60px rgba(0,0,0,0.6);
          overflow:hidden;
        ">
          <div style="
            display:flex;
            align-items:center;
            justify-content:space-between;
            gap:10px;
            padding:14px;
            border-bottom:1px solid rgba(148,163,184,0.22);
          ">
            <div style="font-size:15px;font-weight:900;color:#f8fafc;overflow-wrap:anywhere;">
              Подарък за ${escapeHtml(tableGiftModal.recipientName)}
            </div>
            <div
              data-table-gift-modal-close="1"
              style="
                cursor:pointer;
                color:#cbd5f5;
                font-size:20px;
                font-weight:900;
                line-height:1;
                padding:2px 6px;
              "
            >×</div>
          </div>
          <div style="padding:10px 14px 0;font-size:13px;font-weight:800;color:#fde68a;">
            Твой баланс: ${escapeHtml(balanceText)} жълтици
          </div>
          ${bodyHtml}
          ${errorHtml}
        </div>
      </div>
    `
  }

  function syncTableGiftModal(): void {
    const existing = document.body.querySelector<HTMLElement>('[data-table-gift-modal-host="1"]')

    if (tableGiftModal === null) {
      existing?.remove()
      return
    }

    if (existing) {
      existing.innerHTML = renderTableGiftModalInnerHtml()
      return
    }

    const host = document.createElement('div')
    host.setAttribute('data-table-gift-modal-host', '1')
    // Каноничният in-game gift picker слой (същият като "Подари и ти"): над
    // масата/HUD-а/анимациите (летяща карта 9001, sweep 9500-9600, action bar
    // ≤ 9401), под игровите модали (declaration 9999, bot takeover 10000,
    // leave warning 11000). Преди беше 65 -> изиграна карта минаваше отгоре.
    host.style.cssText = `position:fixed;inset:0;z-index:${GIFT_BACK_IN_GAME_PICKER_Z_INDEX};`
    host.innerHTML = renderTableGiftModalInnerHtml()
    // Делегиран listener, закачен само веднъж при създаване — четем
    // текущия target при всеки click (никакъв closure към конкретен item).
    host.addEventListener('click', (event) => {
      const target = event.target
      if (!(target instanceof Element)) return

      if (
        target.closest('[data-table-gift-modal-close="1"]') ||
        target.matches('[data-table-gift-modal-backdrop="1"]')
      ) {
        closeTableGiftModal()
        return
      }

      const pick = target.closest<HTMLElement>('[data-table-gift-pick]')
      if (pick) {
        const giftItemId = pick.getAttribute('data-table-gift-pick')
        if (giftItemId) submitTableGift(giftItemId)
      }
    })
    document.body.appendChild(host)
  }

  function syncActiveRoomOverlayEffects(): void {
    syncTournamentBanners()
    syncLeaveControls()
    syncPersistentBotTakeoverPopup()
    syncTableGiftOverlays()
    syncBelotSpectatorViewersIndicator()
  }

  function applyRoomSnapshotToActiveRoom(message: RoomSnapshotMessage): boolean {
    if (!activeRoomState || activeRoomState.viewerRole !== 'participant') {
      return false
    }

    if (message.roomId !== activeRoomState.roomId) {
      return false
    }

    // wasPendingBidSentBeforeSnapshot различава по-долу "bid-ът никога не е
    // бил приложен" (currentBidderSeat все още сочи локалния играч) от
    // нормалното разрешаване (нов entry за локалния seat, обработено от
    // syncBiddingUiState в renderActiveRoomScreen). Snapshot, генериран
    // ПРЕДИ сървърът да обработи обявата (напр. emoji на друг играч при
    // забавен сървър), също показва "още е твой ред" — затова отключва само
    // snapshot-ът след room_resumed на нашия resync (resyncAnswered).
    const wasPendingBidSentBeforeSnapshot = biddingUiState.pendingBidSent
    const wasBidResyncAnswered = bidWatchdog.resyncAnswered
    const wasPlayResyncAnswered = playWatchdog.resyncAnswered
    const wasPlayRejectedByServer = playWatchdog.rejectedByServer

    // Изоставеният socket е игнориран в транспорта, затова snapshot при жива
    // връзка идва от новата — след resume_room, т.е. авторитетен.
    if (awaitingResumeSnapshot && options.isConnected() && resumeAcknowledged) {
      awaitingResumeSnapshot = false
      syncConnectionBanner()
    }

    activeRoomState.roomStatus = message.roomStatus
    activeRoomState.reconnectToken = message.reconnectToken
    activeRoomState.seats = message.seats
    activeRoomState.game = message.game ?? null
    activeRoomState.errorText = null
    activeRoomState.isGuestTrial = message.isGuestTrial
    activeRoomState.isPrivateTableOrigin = message.isPrivateTableOrigin
    activeRoomState.isTournamentMatchOrigin = message.isTournamentMatchOrigin
    activeRoomState.tournamentId = message.tournamentId ?? null
    activeRoomState.tournamentMatchId = message.tournamentMatchId ?? null
    activeRoomState.tournamentRoundType = message.tournamentRoundType ?? null
    activeRoomState.tournamentAttendance = message.tournamentAttendance ?? null
    tournamentAttendanceSnapshotReceivedAtMs = message.tournamentAttendance ? Date.now() : null
    activeRoomState.tournamentBotReplacements = message.tournamentBotReplacements ?? []
    activeRoomState.tournamentBanners = message.tournamentBanners ?? []
    applyActiveTableGiftsFromSnapshot(message.activeTableGifts ?? [])
    if (message.stakeAmount !== null && message.stakeAmount > 0) {
      activeRoomState.stake = message.stakeAmount as MatchStake
    }

    const tournamentRoundResultContext = getTournamentRoundResultTransitionContext()
    if (
      tournamentRoundResultAutoTransitionKey !== null &&
      (tournamentRoundResultContext === null || tournamentRoundResultContext.key !== tournamentRoundResultAutoTransitionKey)
    ) {
      clearTournamentRoundResultAutoTransitionTimer()
    }

    if (shouldSilenceNextBiddingSnapshot) {
      const biddingSnapshot = activeRoomState.game?.bidding ?? null
      if (biddingSnapshot) {
        biddingUiState.lastKnownEntriesCount = biddingSnapshot.entries.length
        biddingUiState.wasMyTurn = biddingSnapshot.canSubmitBid
        biddingUiState.pendingBidSent = false
      }
      shouldSilenceNextBiddingSnapshot = false
    }

    // Resync отговорът показва, че сървърът ВСЕ ОЩЕ чака точно от този играч
    // обява — предишният bid никога не е бил приложен. Разблокирай UI-я —
    // НЕ пращаме автоматично втори bid. По-ранен snapshot оставя popup-а
    // pending и watchdog-а активен.
    const isStillAwaitingThisBid =
      wasPendingBidSentBeforeSnapshot &&
      biddingUiState.pendingBidSent &&
      activeRoomState.game?.authoritativePhase === 'bidding' &&
      activeRoomState.game.bidding?.currentBidderSeat === activeRoomState.controlledSeat
    if (!isStillAwaitingThisBid) {
      cancelBidWatchdog()
    } else if (wasBidResyncAnswered) {
      cancelBidWatchdog()
      biddingUiState.pendingBidSent = false
      activeRoomState.errorText = 'Обявата не беше потвърдена. Опитайте отново.'
    }

    // Изпратена карта: същото правило — отключва само snapshot-ът след
    // room_resumed на нашия resync, ако ходът все още е наш и картата е в
    // ръката (т.е. командата е отхвърлена или изгубена).
    if (playingCache.pendingPlayCardSent) {
      const game = activeRoomState.game
      const pendingCardId = playingCache.pendingPlayCardId
      const isStillAwaitingThisPlay =
        game !== null &&
        game.authoritativePhase === 'playing' &&
        game.playing?.currentTurnSeat === activeRoomState.controlledSeat &&
        pendingCardId !== null &&
        (game.ownHand ?? []).some((card) => card.id === pendingCardId)

      if (!isStillAwaitingThisPlay) {
        cancelPlayWatchdog()
      } else if (wasPlayResyncAnswered) {
        releasePendingPlayCard()
        showPlayingInputNotice(
          wasPlayRejectedByServer
            ? 'Ходът не беше приет. Опитайте отново.'
            : 'Картата не беше потвърдена от сървъра. Изберете отново.',
        )
      }
    } else {
      cancelPlayWatchdog()
    }

    scheduleActiveRoomRender(
      cuttingAnimation.isAnimating ||
        dealingAnimation.isAnimating ||
        dealNextTwoAnimation.isAnimating ||
        dealLastThreeAnimation.isAnimating,
    )
    return true
  }

  function enterActiveRoomFromResume(roomId: string, seat: Seat, stake: MatchStake): void {
    clearBelotSpectatorViewersState()
    resetCuttingAnimationState()
    clearDealingAnimationState()
    clearDealNextTwoAnimationState()
    clearDealLastThreeAnimationState()
    clearScoringCountdownTicker()
    clearTournamentAttendanceTicker()
    clearRenderStabilityGuards()
    clearTournamentRoundResultAutoTransitionTimer()
    clearReactionCountdownAudioTicker()
    clearBiddingUiState()
    clearEmojiReactionUiState()
    clearPhraseReactionUiState()
    clearAllTableGiftOverlays()
    closeTableGiftModal()
    shouldSilenceNextBiddingSnapshot = true
    lastKnownWinningBid = null
    matchEndedSoundPlayed = false
    matchEndedPrizeAnimationStartedAt = null
    matchEndedPartnerRatingState = 'idle'
    matchEndedPartnerRatingMatchKey = null
    matchEndedPartnerRatingRequestId = null
    resetCampaignMatchCreditState()
    replayStakeEffectShown = false
    initialStakeEffectShown = true
    clearMatchEndedCountdown()
    matchEndedCountdownSeconds = 120
    clearTournamentRoundResultState()
    resetPlayingUiCache(playingCache)
    removePersistentBotTakeoverPopup()
    removeSeatProfileOverlay()
    closeProfileAccessBlockPopup()
    removeSeatPanels()
    removeLeaveButton()
    awaitingResumeSnapshot = false
    activeRoomState = {
      roomId,
      seat,
      viewerRole: 'participant',
      controlledSeat: seat,
      stake,
      humanPlayers: 4,
      botPlayers: 0,
      shouldStartImmediately: false,
      roomStatus: null,
      reconnectToken: null,
      seats: [],
      game: null,
      isConnected: options.isConnected(),
      errorText: null,
      leavePenaltyWarningOpen: false,
      isGuestTrial: false,
      isPrivateTableOrigin: false,
      isTournamentMatchOrigin: false,
      tournamentId: null,
      tournamentMatchId: null,
      tournamentRoundType: null,
      tournamentAttendance: null,
      tournamentBotReplacements: [],
      tournamentBanners: [],
      activeTableGiftOverlays: {},
    }

    const pendingRoomSnapshot = pendingRoomSnapshots.get(roomId)
    if (pendingRoomSnapshot) {
      applyRoomSnapshotToActiveRoom(pendingRoomSnapshot)
      return
    }

    scheduleActiveRoomRender()
  }

  // ─── Belot Spectator Mode ("Гледай", Phase 3B) ──────────────────────────
  // Spectator reuse-ва СЪЩИЯ activeRoom renderer — explicit viewer model
  // (виж activeRoomTypes.ts коментара): seat='bottom' е ФИКСИРАНА visual
  // perspective (geometry/rotation само), viewerRole='spectator',
  // controlledSeat=null е единственият decision/turn/bot-takeover/countdown/
  // gift/profile-interaction gate. НИКОГА reconnectToken, НИКОГА
  // tournament/participant fields, НИКОГА resume/join заявка.
  function enterActiveRoomAsSpectator(roomId: string, snapshot: BelotSpectatorSnapshotMessage): void {
    clearBelotSpectatorViewersState()
    clearSpectatorFinalBoard()
    resetCuttingAnimationState()
    clearDealingAnimationState()
    clearDealNextTwoAnimationState()
    clearDealLastThreeAnimationState()
    clearScoringCountdownTicker()
    clearTournamentAttendanceTicker()
    clearRenderStabilityGuards()
    clearTournamentRoundResultAutoTransitionTimer()
    clearReactionCountdownAudioTicker()
    clearBiddingUiState()
    clearEmojiReactionUiState()
    clearPhraseReactionUiState()
    clearAllTableGiftOverlays()
    closeTableGiftModal()
    shouldSilenceNextBiddingSnapshot = true
    lastKnownWinningBid = null
    matchEndedSoundPlayed = false
    matchEndedPrizeAnimationStartedAt = null
    matchEndedPartnerRatingState = 'idle'
    matchEndedPartnerRatingMatchKey = null
    matchEndedPartnerRatingRequestId = null
    resetCampaignMatchCreditState()
    replayStakeEffectShown = false
    initialStakeEffectShown = true
    clearMatchEndedCountdown()
    matchEndedCountdownSeconds = 120
    clearTournamentRoundResultState()
    resetPlayingUiCache(playingCache)
    removePersistentBotTakeoverPopup()
    removeSeatProfileOverlay()
    closeProfileAccessBlockPopup()
    removeSeatPanels()
    removeLeaveButton()
    removeBottomHandOverlay()
    removeBiddingPopupOverlay()

    awaitingResumeSnapshot = false
    activeRoomState = {
      roomId,
      seat: 'bottom',
      viewerRole: 'spectator',
      controlledSeat: null,
      stake: (snapshot.stakeAmount !== null && snapshot.stakeAmount > 0 ? snapshot.stakeAmount : 5000) as MatchStake,
      humanPlayers: 4,
      botPlayers: 0,
      shouldStartImmediately: false,
      roomStatus: snapshot.roomStatus,
      reconnectToken: null,
      seats: snapshot.seats,
      game: snapshot.game,
      isConnected: options.isConnected(),
      errorText: null,
      leavePenaltyWarningOpen: false,
      isGuestTrial: snapshot.isGuestTrial,
      isPrivateTableOrigin: snapshot.isPrivateTableOrigin,
      isTournamentMatchOrigin: snapshot.isTournamentMatchOrigin,
      tournamentId: null,
      tournamentMatchId: null,
      tournamentRoundType: null,
      tournamentAttendance: null,
      tournamentBotReplacements: [],
      tournamentBanners: [],
      activeTableGiftOverlays: {},
    }
    applyActiveTableGiftsFromSnapshot(snapshot.activeTableGifts)
    syncActiveSpectatorTeamLabels({ roomId, isTournamentMatchOrigin: snapshot.isTournamentMatchOrigin })
    syncSpectatorFinalBoard()

    scheduleActiveRoomRender()
  }

  // mirror на applyRoomSnapshotToActiveRoom, за spectator envelope — виж
  // §5 брифа "SPECTATOR SNAPSHOT APPLICATION": никакъв currentSeat/
  // reconnectToken/own-hand identity не се синтезира тук, само копира вече
  // public полетата от snapshot-а.
  function applySpectatorSnapshotToActiveRoom(snapshot: BelotSpectatorSnapshotMessage): boolean {
    if (!activeRoomState || activeRoomState.viewerRole !== 'spectator') {
      return false
    }

    if (snapshot.roomId !== activeRoomState.roomId) {
      return false
    }

    // Phase 5B: финалното табло е замразено — replay/нов мач в същата стая
    // (dealing/bidding snapshot-и) не го презаписва до auto-exit/Изход.
    if (isSpectatorFinalBoardFrozen(snapshot.roomId)) {
      return true
    }

    activeRoomState.roomStatus = snapshot.roomStatus
    activeRoomState.seats = snapshot.seats
    activeRoomState.game = snapshot.game
    activeRoomState.errorText = null
    activeRoomState.isGuestTrial = snapshot.isGuestTrial
    activeRoomState.isPrivateTableOrigin = snapshot.isPrivateTableOrigin
    activeRoomState.isTournamentMatchOrigin = snapshot.isTournamentMatchOrigin
    applyActiveTableGiftsFromSnapshot(snapshot.activeTableGifts)
    if (snapshot.stakeAmount !== null && snapshot.stakeAmount > 0) {
      activeRoomState.stake = snapshot.stakeAmount as MatchStake
    }
    syncActiveSpectatorTeamLabels({ roomId: snapshot.roomId, isTournamentMatchOrigin: snapshot.isTournamentMatchOrigin })
    syncSpectatorFinalBoard()

    scheduleActiveRoomRender(
      cuttingAnimation.isAnimating ||
        dealingAnimation.isAnimating ||
        dealNextTwoAnimation.isAnimating ||
        dealLastThreeAnimation.isAnimating,
    )
    return true
  }

  // Единствена cleanup пътека за spectator view — викана И от explicit
  // "Изход", И от belot_spectate_ended/denied-while-viewing (виж §14/§15
  // брифа). Optimistic/immediate — не чака server ACK.
  function exitSpectatorView(): void {
    // Phase 5B: всеки spectator teardown (Изход, ended/denied, session-lost)
    // отменя final-board timer-а; турнирните етикети се връщат към default.
    clearSpectatorFinalBoard()
    syncActiveSpectatorTeamLabels(null)
    if (!activeRoomState || activeRoomState.viewerRole !== 'spectator') {
      return
    }

    resetCuttingAnimationState()
    clearDealingAnimationState()
    clearDealNextTwoAnimationState()
    clearDealLastThreeAnimationState()
    clearScoringCountdownTicker()
    clearTournamentAttendanceTicker()
    clearRenderStabilityGuards()
    clearTournamentRoundResultAutoTransitionTimer()
    clearReactionCountdownAudioTicker()
    clearBiddingUiState()
    clearEmojiReactionUiState()
    clearPhraseReactionUiState()
    clearAllTableGiftOverlays()
    closeTableGiftModal()
    resetPlayingUiCache(playingCache)
    // Phase 3B.2 (D9): body-level transient artifacts (летяща карта, sweep
    // caption, "Белот +20") — иначе продължават над lobby-то след Изход.
    disposePlayingTransientPresentation()
    removePersistentBotTakeoverPopup()
    removeSeatProfileOverlay()
    closeProfileAccessBlockPopup()
    removeSeatPanels()
    removeLeaveButton()
    removeBottomHandOverlay()
    removeBiddingPopupOverlay()
    options.root.innerHTML = ''
    clearBelotSpectatorViewersState()
    activeRoomState = null
  }

  function isSpectatorView(): boolean {
    return activeRoomState?.viewerRole === 'spectator'
  }

  function isActiveRoomParticipant(): boolean {
    return activeRoomState !== null && activeRoomState.viewerRole === 'participant'
  }

  function enterActiveRoom(message: MatchFoundMessage, stakeAlreadyShown = false): void {
    clearBelotSpectatorViewersState()
    clearSpectatorFinalBoard()
    resetCuttingAnimationState()
    clearDealingAnimationState()
    clearDealNextTwoAnimationState()
    clearDealLastThreeAnimationState()
    clearScoringCountdownTicker()
    clearTournamentAttendanceTicker()
    clearRenderStabilityGuards()
    clearReactionCountdownAudioTicker()
    clearBiddingUiState()
    clearEmojiReactionUiState()
    clearPhraseReactionUiState()
    clearAllTableGiftOverlays()
    closeTableGiftModal()
    lastKnownWinningBid = null
    matchEndedSoundPlayed = false
    matchEndedPrizeAnimationStartedAt = null
    matchEndedPartnerRatingState = 'idle'
    matchEndedPartnerRatingMatchKey = null
    matchEndedPartnerRatingRequestId = null
    resetCampaignMatchCreditState()
    replayStakeEffectShown = false
    initialStakeEffectShown = stakeAlreadyShown
    clearMatchEndedCountdown()
    matchEndedCountdownSeconds = 120
    clearTournamentRoundResultState()
    resetPlayingUiCache(playingCache)
    removePersistentBotTakeoverPopup()
    removeSeatProfileOverlay()
    closeProfileAccessBlockPopup()
    removeSeatPanels()
    removeLeaveButton()
    awaitingResumeSnapshot = false
    activeRoomState = {
      roomId: message.roomId,
      seat: message.seat,
      viewerRole: 'participant',
      controlledSeat: message.seat,
      stake: message.stake,
      humanPlayers: message.humanPlayers,
      botPlayers: message.botPlayers,
      shouldStartImmediately: message.shouldStartImmediately,
      roomStatus: null,
      reconnectToken: null,
      seats: [],
      game: null,
      isConnected: options.isConnected(),
      errorText: null,
      leavePenaltyWarningOpen: false,
      isGuestTrial: false,
      isPrivateTableOrigin: false,
      isTournamentMatchOrigin: false,
      tournamentId: null,
      tournamentMatchId: null,
      tournamentRoundType: null,
      tournamentAttendance: null,
      tournamentBotReplacements: [],
      tournamentBanners: [],
      activeTableGiftOverlays: {},
    }

    const pendingRoomSnapshot = pendingRoomSnapshots.get(message.roomId)

    if (pendingRoomSnapshot) {
      applyRoomSnapshotToActiveRoom(pendingRoomSnapshot)
      return
    }

    scheduleActiveRoomRender()
  }

  function renderProfileAccessBlockPopupState(): void {
    mountStandaloneProfileAccessBlockPopup(profileAccessBlockPopup, {
      onClose: closeProfileAccessBlockPopup,
      onUnblock: unblockFromProfileAccessBlockPopup,
      onBlock: blockFromProfileAccessBlockPopup,
    })
  }

  function closeProfileAccessBlockPopup(): void {
    if (profileAccessBlockSuccessTimeoutId !== null) {
      window.clearTimeout(profileAccessBlockSuccessTimeoutId)
      profileAccessBlockSuccessTimeoutId = null
    }
    profileAccessBlockPopup = null
    renderProfileAccessBlockPopupState()
  }

  function unblockFromProfileAccessBlockPopup(profileId: string): void {
    void (async () => {
      const result = await options.onBlockProfileFull(profileId)
      if (profileAccessBlockPopup?.profileId !== profileId) return
      if ('ok' in result && !result.ok) return
      // За разлика от lobby-я, RoomSeatSnapshot не носи profileId (клиентът
      // никога не получава opponent profileId-та напред), затова не можем
      // да resolve-нем кой seat съответства на profileId, за да
      // auto-reopen-нем профила тук. Затваряме popup-a — потребителят може
      // да кликне seat-а отново, ако иска да види профила, точно както при
      // всеки друг клик върху зает seat.
      profileAccessBlockPopup = null
      renderProfileAccessBlockPopupState()
    })()
  }

  // "Блокирай" от access-denial popup-a (target вече е блокирал viewer-а).
  // Reuse-ва СЪЩИЯ authoritative onBlockProfileFull endpoint като нормалния
  // "Блокирай" бутон в profile popup-a (renderSeatProfileOverlay.ts's
  // _onBlockProfile) — не local UI state. Профилът на target-а не се отваря
  // — само viewer -> target block се записва server-side, резултирайки в
  // mutual block. Success показва кратко inline потвърждение, после
  // popup-ът се затваря автоматично; failure оставя popup-a отворен с
  // inline server error.
  function blockFromProfileAccessBlockPopup(profileId: string): void {
    if (profileAccessBlockPopup?.profileId !== profileId) return

    profileAccessBlockPopup = { ...profileAccessBlockPopup, blockSubmitting: true, blockErrorText: null }
    renderProfileAccessBlockPopupState()

    void (async () => {
      const result = await options.onBlockProfileFull(profileId)
      if (profileAccessBlockPopup?.profileId !== profileId) return

      if ('ok' in result && !result.ok) {
        profileAccessBlockPopup = {
          ...profileAccessBlockPopup,
          blockSubmitting: false,
          // Защитен профил (екип Pika.bg): main.ts вече показа централния
          // informational popup — тук само освобождаваме loading state-а,
          // без дублиран inline текст.
          blockErrorText: result.protectedStaffProfile
            ? null
            : result.limitReached
              ? 'Достигнахте лимита блокирани играчи.'
              : result.message,
        }
        renderProfileAccessBlockPopupState()
        return
      }

      if (profileAccessBlockSuccessTimeoutId !== null) {
        window.clearTimeout(profileAccessBlockSuccessTimeoutId)
        profileAccessBlockSuccessTimeoutId = null
      }
      profileAccessBlockPopup = { profileId, code: profileAccessBlockPopup.code, blockSuccess: true }
      renderProfileAccessBlockPopupState()

      profileAccessBlockSuccessTimeoutId = window.setTimeout(() => {
        profileAccessBlockSuccessTimeoutId = null
        if (profileAccessBlockPopup?.profileId === profileId && profileAccessBlockPopup.blockSuccess) {
          profileAccessBlockPopup = null
          renderProfileAccessBlockPopupState()
        }
      }, 900)
    })()
  }

  function handleServerMessage(message: ServerMessage): boolean {
    if (message.type === 'room_snapshot') {
      pendingRoomSnapshots.set(message.roomId, message)

      // STATE B gameplay entry (§ "GAMEPLAY ENTRY") — while silently attached
      // and still lobby-visible (activeRoomState === null), watch this room's
      // snapshot stream for the authoritative signal that attendance has
      // resolved (bot replacement/walkover included — existing resolution
      // paths, unchanged) or the match has actually started. No client-side
      // wall-clock timeout — this is driven purely by the server-pushed
      // snapshot. See isTournamentAttendanceReadyForSilentEntry for why this
      // requires an actual populated attendance snapshot (unlike the
      // pre-existing in-room "should the raw attendance card show" check,
      // which also treats a null attendance as "ready" — safe there because
      // it only ever runs for an already-seated player past room creation,
      // not for a freshly-armed watch that could observe the very first,
      // not-yet-attendance-hydrated commit of a brand-new tournament room).
      if (
        activeRoomState === null &&
        pendingTournamentSilentEntry !== null &&
        pendingTournamentSilentEntry.roomId === message.roomId &&
        isTournamentAttendanceReadyForSilentEntry(message.tournamentAttendance)
      ) {
        const entry = pendingTournamentSilentEntry
        pendingTournamentSilentEntry = null
        enterActiveRoomFromResume(entry.roomId, entry.seat, entry.stake)
        return true
      }

      if (applyRoomSnapshotToActiveRoom(message)) {
        return true
      }

      return false
    }

    if (message.type === 'tournament_feeder_match_completed') {
      if (tournamentRoundResultFeederMatchId === message.matchId) {
        tournamentRoundResultFeederStatus = 'completed'
        tournamentRoundResultFeederScoreA = message.finalScoreTeamA
        tournamentRoundResultFeederScoreB = message.finalScoreTeamB
        scheduleActiveRoomRender()
      }
      return false
    }

    if (message.type === 'tournament_feeder_score_progress') {
      if (tournamentRoundResultFeederMatchId === message.matchId) {
        tournamentRoundResultFeederStatus = 'in_progress'
        tournamentRoundResultFeederScoreA = message.scoreTeamA
        tournamentRoundResultFeederScoreB = message.scoreTeamB
        scheduleActiveRoomRender()
      }
      return false
    }

    if (message.type === 'active_campaign_theme') {
      setActiveCampaignTheme(message.theme)
      setActiveBelotVisual(message.belotVisual ?? null)
      scheduleActiveRoomRender()
      return false
    }

    if (!activeRoomState) {
      return false
    }

    if (message.type === 'partner_rating_result' && message.roomId === activeRoomState.roomId) {
      // Server-confirmed ack за submit-натия partner rating — виж
      // matchEndedPartnerRatingState doc коментара по-горе за пълния
      // "false-success UI" root cause/fix rationale.
      //
      // Stale-message safety, layer 1 (различна стая): message.roomId ===
      // activeRoomState.roomId по-горе отхвърля закъснял резултат за ДРУГА
      // стая (различен roomId), тъй като activeRoomState вече сочи към
      // новата стая по времето, в което delayed message-ът пристига.
      //
      // Stale-message safety, layer 2 (СЪЩАТА стая, различен match/submit —
      // КРИТИЧЕН race, потвърден с explicit repro): roomId САМ ПО СЕБЕ СИ
      // НЕ Е достатъчен guard, ако replay продължи в СЪЩАТА стая — Match
      // 1's delayed partner_rating_result може да пристигне точно докато
      // Match 2 (СЪЩИЯ roomId) вече е 'submitting', след легитимен нов
      // submit click. matchEndedPartnerRatingMatchKey reset-ва state-а на
      // 'idle' при ВЛИЗАНЕ в новия match, но не помага, ако delayed
      // съобщението пристигне СЛЕД като потребителят вече е кликнал за
      // Match 2 (тогава state вече е 'submitting' отново, разрешавайки
      // grешния match да premине guard-а по-долу). Затова
      // message.requestId === matchEndedPartnerRatingRequestId е
      // задължителен — requestId е echo-нат от сървъра от точно
      // submit_partner_rating заявката, която controller-ът генерира при
      // ТОЗИ конкретен click (виж onPartnerRatingSubmitted по-горе), значи
      // Match 1's requestId никога няма да съвпадне с Match 2's.
      //
      // Terminal-state safety (double/out-of-order result, S7): guard-ът
      // `=== 'submitting'` по-долу е ЕДИНСТВЕНАТА врата към промяна на
      // state-а — щом веднъж стане 'submitted', никой следващ
      // partner_rating_result (късен duplicate success, закъснял generic
      // failure от преди success-а да пристигне) не минава guard-а, значи
      // 'submitted' е de facto terminal за текущия submit, никога не се
      // връща обратно на 'idle'.
      if (
        matchEndedPartnerRatingState === 'submitting' &&
        message.requestId === matchEndedPartnerRatingRequestId
      ) {
        matchEndedPartnerRatingRequestId = null
        if (message.ok || message.alreadyRated) {
          // ok:true (реален success) ИЛИ alreadyRated:true (сървърът вече
          // ИМА тази оценка — duplicate response е safe да третираме като
          // completed, не като retry-able грешка, виж F4 сценария).
          matchEndedPartnerRatingState = 'submitted'
        } else {
          // Generic (non-duplicate) failure — връщаме на 'idle', за да НЕ
          // остане лъжливо "Оценката е изпратена" и потребителят да може
          // да опита отново (F3 сценарий).
          matchEndedPartnerRatingState = 'idle'
        }
        scheduleActiveRoomRender()
      }
      return true
    }

    if (message.type === 'campaign_match_credit_result' && message.roomId === activeRoomState.roomId) {
      // Stale-message guard mirror на partner_rating_result-а (layer 2 —
      // СЪЩАТА стая, различен match-ended lifecycle): ако роля е СЪЩИЯТ
      // roomId, но по времето на пристигане вече сме в НОВ match-ended
      // lifecycle (replay success), matchEndedCampaignCreditMatchKey вече е
      // сменен от requestCampaignMatchCreditForCurrentMatch-а за новия мач —
      // delayed response за СТАРИЯ мач просто се отхвърля тук (не презаписва
      // текущия lifecycle's state). Изрична event_at проверка на сървъра
      // (виж index.ts handler-а) вече предотвратява ПОГРЕШНО приписване на
      // данни между мачове — тази guard е допълнителна defense-in-depth за
      // "кой lifecycle е текущ в UI-а точно сега".
      if (matchEndedCampaignCreditMatchKey !== null && message.credit !== null) {
        matchEndedCampaignCredit = message.credit
        clearCampaignMatchCreditRetryTimer()
        scheduleActiveRoomRender()
      }
      return true
    }

    if (message.type === 'left_active_room' && message.roomId === activeRoomState.roomId) {
      resetCuttingAnimationState()
      clearDealingAnimationState()
      clearDealNextTwoAnimationState()
      clearDealLastThreeAnimationState()
      clearScoringCountdownTicker()
      clearRenderStabilityGuards()
      clearTournamentRoundResultState()
      clearReactionCountdownAudioTicker()
      clearBiddingUiState()
      clearEmojiReactionUiState()
      clearPhraseReactionUiState()
      clearAllTableGiftOverlays()
      closeTableGiftModal()
      removeEmojiButton()
      lastKnownWinningBid = null
      resetPlayingUiCache(playingCache)
      removePersistentBotTakeoverPopup()
      removeSeatProfileOverlay()
      closeProfileAccessBlockPopup()
      removeSeatPanels()
      removeLeaveButton()
      clearBelotSpectatorViewersState()
      activeRoomState = null
      options.showLobby(
        message.penalty
          ? `Санкция при напускане: ${formatCoinAmount(message.penalty.chargedAmount)} жълтици.`
          : null,
        message.roomId,
      )
      return true
    }

    if (message.type === 'room_resumed' && message.roomId === activeRoomState.roomId) {
      // Отговор на resync заявка: сървърът е обработил всичко изпратено преди
      // нея; следващият room_snapshot (изпратен синхронно веднага след това)
      // е авторитетен за изпратената обява/карта.
      resumeAcknowledged = true
      if (bidWatchdog.resyncRequested) bidWatchdog.resyncAnswered = true
      if (playWatchdog.resyncRequested) playWatchdog.resyncAnswered = true
      activeRoomState.isConnected = true
      activeRoomState.errorText = null
      syncConnectionBanner()
      scheduleActiveRoomRender()
      return true
    }

    if (message.type === 'room_resume_failed' && message.roomId === activeRoomState.roomId) {
      resetCuttingAnimationState()
      clearDealingAnimationState()
      clearDealNextTwoAnimationState()
      clearDealLastThreeAnimationState()
      clearScoringCountdownTicker()
      clearRenderStabilityGuards()
      clearTournamentRoundResultState()
      clearReactionCountdownAudioTicker()
      clearBiddingUiState()
      clearEmojiReactionUiState()
      clearPhraseReactionUiState()
      clearAllTableGiftOverlays()
      closeTableGiftModal()
      removeEmojiButton()
      lastKnownWinningBid = null
      resetPlayingUiCache(playingCache)
      removePersistentBotTakeoverPopup()
      removeSeatProfileOverlay()
      closeProfileAccessBlockPopup()
      removeSeatPanels()
      removeLeaveButton()
      clearBelotSpectatorViewersState()
      activeRoomState = null
      options.showLobby(message.message, message.roomId)
      return true
    }

    if (message.type === 'player_profile' && message.roomId === activeRoomState.roomId) {
      if (
        (message.code === 'profile_blocked_by_viewer' || message.code === 'profile_blocked_viewer') &&
        message.deniedProfileId != null
      ) {
        // Server-side profile access denial (block в която и да е посока) —
        // общ denied-profile popup, не generic empty-content текст. Затваря
        // seat loading overlay-a (той никога не е получил profile данните),
        // и mount-ва standalone denial popup-a вместо него.
        removeSeatProfileOverlay()
        profileAccessBlockPopup = { profileId: message.deniedProfileId, code: message.code }
        renderProfileAccessBlockPopupState()
        return true
      }

      const seatSnapshot = activeRoomState.seats.find((s) => s.seat === message.seat) ?? null
      if (seatSnapshot) {
        updateSeatProfileOverlay(seatSnapshot, message.profile, message.message ?? null)
      }
      return true
    }

    if (message.type === 'error') {
      // „Забрана за съвместна игра“ (Етап 5) — известие, не отговор на игрова
      // команда (повторен мач: гласът вече е „изход“ в snapshot-а; join_room:
      // отказ). Само информационният прозорец — без общото съобщение за
      // грешка и без да се пипат чакащите cut/bid/play заявки.
      if (message.code === CO_PLAY_RESTRICTED_CODE) {
        showCoPlayRestrictedNotice(message.message, message.context === 'replay' ? 'replay' : 'private_room')
        return true
      }
      // Етап 3Б.2: „Преиграй“ временно отказан (задържано изплащане, още
      // незаписано). Същият информационен прозорец, с неутрално заглавие —
      // крайният екран не рисува errorText.
      if (message.code === 'replay_blocked_held_payout') {
        showCoPlayRestrictedNotice(message.message, 'replay', 'Преиграването е временно спряно')
        return true
      }
      // Етап 9Д.4В: отказан повторен мач — недостатъчен баланс или временно
      // недостъпна база (отделни кодове). Същият информационен прозорец, защото
      // крайният екран не рисува errorText. „Временно недостъпно“ е за реванша
      // само ако е отговор на request_replay или известие без команда на крайния
      // екран (другите гласували) — не за изход от масата.
      if (message.code === 'replay_insufficient_balance') {
        showCoPlayRestrictedNotice(message.message, 'replay', 'Преиграването не започна')
        return true
      }
      if (
        message.code === 'room_action_unavailable'
        && (message.requestType === 'request_replay' || (message.requestType == null && isMatchEndedState()))
      ) {
        showCoPlayRestrictedNotice(message.message, 'replay', 'Преиграването е временно спряно')
        return true
      }
      // Етап 1: грешка от друга игра (напр. Ludo) не принадлежи на масата —
      // не пипа нито чакащите действия, нито съобщенията (main.ts вече не я
      // подава насам; това е втора защита).
      if (isOtherGameErrorForBelot(message)) {
        console.warn('[active-room] ignored error from another game:', message.code ?? message.requestType ?? message.message)
        return true
      }
      // Етап 1: чакащото действие се пипа само от отговора на СЪЩАТА команда
      // (requestType от сървъра). Стар сървър без корелация — досегашното
      // поведение (isErrorResponseTo връща true).
      if (isErrorResponseTo(message, ['submit_cut_index'])) clearPendingCutSubmission()
      if (isErrorResponseTo(message, ['submit_bid_action'])) {
        if (biddingUiState.pendingBidSent) {
          // Същото правило като при картата по-долу: без незабавно отключване
          // (иначе втора обява, докато първата още чака), а resync.
          requestBidResyncNow()
        } else {
          clearPendingBidSubmission()
        }
      }
      if (playingCache.pendingPlayCardSent && isErrorResponseTo(message, ['submit_play_card'])) {
        // error-ът няма корелация с командата — може да е отговор на друго,
        // по-рано изпратено съобщение, докато картата още чака на сървъра.
        // Незабавно отключване би позволило втора карта за същия ход, затова
        // питаме сървъра (resync) и отключваме само по неговия отговор.
        // errorText не се рисува в playing фазата — съобщението идва от
        // snapshot handler-а при отключване.
        console.warn('[active-room] error while a card play is pending:', message.message)
        playWatchdog.rejectedByServer = true
        requestPlayResyncNow()
      }
      // Defense-in-depth: ако table gift request-ът получи generic
      // {type:'error'} response вместо изричен table_gift_send_result
      // (напр. заради бъдещ подобен parser/routing gap, мрежова грешка на
      // сървъра, или каквото и да е неочаквано), UI не трябва да остане
      // permanently disabled — освобождаваме submitting state тук, вместо
      // да разчитаме единствено на table_gift_send_result handler-а.
      if (tableGiftModal !== null && tableGiftModal.submittingGiftItemId !== null && isErrorResponseTo(message, ['send_table_gift'])) {
        tableGiftModal.submittingGiftItemId = null
        tableGiftModal.pendingRequestId = null
        tableGiftModal.errorText = message.message
      }
      activeRoomState.errorText = message.message
      scheduleActiveRoomRender()
      syncTableGiftModal()
      return true
    }

    if (message.type === 'emoji_reaction' && message.roomId === activeRoomState.roomId) {
      addEmojiBubble(message.seat as Seat, message.emojiId)
      // Fix №4: emoji state не участва в cuttingStableRenderKey/biddingStableRenderKey
      // и не се консултира от renderPlayingScreen — PATCH_ALLOWED е безопасно тук.
      // Ако конкурентен FULL_REQUIRED snapshot пристигне в същия RAF batch,
      // монотонният merge (pendingFullRenderRequired) продължава да доминира.
      scheduleActiveRoomRender(true)
      return true
    }

    if (message.type === 'phrase_reaction' && message.roomId === activeRoomState.roomId) {
      addPhraseBubble(message.seat as Seat, message.phraseId)
      // Fix №4: същата обосновка като emoji_reaction по-горе.
      scheduleActiveRoomRender(true)
      return true
    }

    if (message.type === 'table_gift_item_sent' && message.roomId === activeRoomState.roomId) {
      // Dedup СТРОГО по transactionId — мрежов дубликат на СЪЩАТА транзакция
      // е no-op; два отделни подаръка (различни transactionId) винаги се
      // показват и двата, дори при еднакви sender/recipient/gift.
      if (processedTableGiftTransactionIds.has(message.transactionId)) {
        return true
      }
      rememberTableGiftTransaction(message.transactionId)

      // Нов подарък към същия получател ЗАМЕСТВА стария в CANONICAL state-а
      // веднага (server е authoritative, timer-ът за стария се отменя, за
      // да не скрие предсрочно новия overlay след landing) — но ВИЗУАЛНО
      // разкриването е suppressed до landing (виж pendingLandingTransactionIdBySeat
      // коментара по-горе и §2-4 от presentation timing брифа): докато
      // новият полет тича, старият overlay (ако имаше) остава на екрана
      // непроменен, синхронизиран от syncTableGiftOverlays skip-guard-а.
      clearTableGiftOverlayTimer(message.recipientSeat)
      activeRoomState.activeTableGiftOverlays[message.recipientSeat] = {
        transactionId: message.transactionId,
        giftItemId: message.giftItemId,
        giftName: message.giftName,
        imageUrl: message.imageUrl,
        senderSeat: message.senderSeat,
        senderKind: message.senderKind ?? 'participant',
        senderDisplayName: message.senderDisplayName,
        expiresAt: message.expiresAt,
      }
      pendingLandingTransactionIdBySeat[message.recipientSeat] = message.transactionId

      // Летящата анимация тръгва САМО оттук (live push). Reconnect минава
      // през applyActiveTableGiftsFromSnapshot и никога не я пуска.
      // playTableGiftFlightAnimation е отговорна да махне pending-landing
      // маркера (onfinish success) ИЛИ да го махне веднага (fallback, ако
      // sender/recipient DOM anchor липсва — виж §7 от брифа, overlay-ът
      // никога не бива да остане hidden завинаги).
      // Spectator sender няма място -> origin е spectator viewer anchor-ът
      // горе вдясно (никакъв fake seat).
      const flightOrigin: TableGiftFlightOrigin =
        message.senderKind === 'spectator' || message.senderSeat === null
          ? { kind: 'spectator' }
          : { kind: 'seat', seat: message.senderSeat }
      playTableGiftFlightAnimation(flightOrigin, message.recipientSeat, message.imageUrl, message.transactionId)

      // Gift overlay state не участва в cuttingStableRenderKey/
      // biddingStableRenderKey и не се чете от renderPlayingScreen — същата
      // обосновка като emoji_reaction: PATCH_ALLOWED е безопасно.
      scheduleActiveRoomRender(true)
      return true
    }

    if (message.type === 'table_gift_send_result' && message.roomId === activeRoomState.roomId) {
      handleTableGiftSendResult(message)
      return true
    }

    // Belot viewer-indicator — само overlay sync, БЕЗ phase render.
    if (message.type === 'belot_room_spectators' && message.roomId === activeRoomState.roomId) {
      applyBelotRoomSpectators(message.spectators)
      return true
    }

    return false
  }

  function getResumeInfo(): { roomId: string; reconnectToken: string } | null {
    if (!activeRoomState || !activeRoomState.reconnectToken) {
      return null
    }

    return {
      roomId: activeRoomState.roomId,
      reconnectToken: activeRoomState.reconnectToken,
    }
  }

  function setConnected(value: boolean): void {
    if (!activeRoomState) {
      return
    }

    if (!value) {
      clearPendingCutSubmission()
      clearPendingBidSubmission()
      releasePendingPlayCard()
      awaitingResumeSnapshot = true
      resumeAcknowledged = false
      // Viewer-indicator: списъкът след reconnect/resume е hydration (без звук).
      belotSpectatorViewersHydrated = false
    }

    activeRoomState.isConnected = value
    syncConnectionBanner()
    scheduleActiveRoomRender()
  }

  function setConnectionError(message: string | null): void {
    if (!activeRoomState) {
      return
    }

    if (message) {
      clearPendingCutSubmission()
      clearPendingBidSubmission()
      releasePendingPlayCard()
    }

    // Етап 1: състоянието на връзката се показва само от банера — текстът
    // не влиза в errorText (иначе се дублира като червен блок под банера).
    activeRoomState.errorText = null
    syncConnectionBanner()
    scheduleActiveRoomRender()
  }

  // Видим индикатор при прекъсната връзка. errorText не се рисува в playing
  // фазата, а seat таймерът е локална анимация и продължава — без банера
  // играчът вижда "жива" маса, докато транспортът се възстановява.
  function syncConnectionBanner(): void {
    if (!activeRoomState || (activeRoomState.isConnected && !awaitingResumeSnapshot)) {
      removeConnectionBanner()
      return
    }
    let banner = document.body.querySelector<HTMLElement>('[data-active-room-connection-banner="1"]')
    if (!banner) {
      banner = document.createElement('div')
      banner.setAttribute('data-active-room-connection-banner', '1')
      banner.setAttribute('role', 'status')
      banner.style.cssText = [
        'position:fixed',
        'left:50%',
        'top:12px',
        'transform:translateX(-50%)',
        'z-index:10001',
        'max-width:min(92vw,520px)',
        'padding:10px 16px',
        'border-radius:12px',
        'background:rgba(15,23,42,0.94)',
        'border:1px solid rgba(212,165,32,0.55)',
        'color:#fde68a',
        'font:700 14px/1.35 Inter, system-ui, sans-serif',
        'text-align:center',
        'pointer-events:none',
      ].join(';')
      document.body.appendChild(banner)
    }
    // Етап 1: точно две състояния, по реалния транспорт (не по errorText):
    // затворен socket -> връзката се възстановява; отворен, но играта още не
    // е синхронизирана (room_resumed + авторитетен snapshot) -> възстановяване.
    const text = options.isConnected() ? CONNECTION_BANNER_TEXT_RESYNCING : CONNECTION_BANNER_TEXT_RECONNECTING
    if (banner.textContent !== text) banner.textContent = text
    banner.setAttribute('data-connection-banner-state', options.isConnected() ? 'resyncing' : 'reconnecting')
    layoutTopNotices()
  }

  function removeConnectionBanner(): void {
    document.body.querySelector('[data-active-room-connection-banner="1"]')?.remove()
    layoutTopNotices()
  }

  // Етап 1: червените съобщения горе (input notice в playing фазата, грешка в
  // bidding фазата) никога не се застъпват с банера — подреждат се под него.
  // Всяко пази собствената си позиция в data-notice-base-top.
  function getTopNoticeTopPx(baseTopPx: number): number {
    const banner = document.body.querySelector<HTMLElement>('[data-active-room-connection-banner="1"]')
    if (!banner) return baseTopPx
    return Math.max(baseTopPx, Math.ceil(banner.getBoundingClientRect().bottom) + TOP_NOTICE_GAP_PX)
  }

  function layoutTopNotices(): void {
    document.body.querySelectorAll<HTMLElement>('[data-notice-base-top]').forEach((element) => {
      const baseTopPx = Number(element.getAttribute('data-notice-base-top'))
      if (!Number.isFinite(baseTopPx)) return
      const top = `${getTopNoticeTopPx(baseTopPx)}px`
      if (element.style.top !== top) element.style.top = top
    })
  }

  function setConnectionState(isConnected: boolean, message: string | null): void {
    if (!activeRoomState) {
      return
    }

    if (!isConnected || message) {
      clearPendingCutSubmission()
      clearPendingBidSubmission()
    }
    // Затворен socket никога няма да отговори на изпратената карта — иначе
    // ръката остава заключена и след reconnect (zombie-resume пътя минава
    // само през setConnectionState). Ако картата е приложена преди close-а,
    // resume snapshot-ът я показва; втори tap би бил отхвърлен от сървъра.
    if (!isConnected) releasePendingPlayCard()
    if (!isConnected) {
      awaitingResumeSnapshot = true
      resumeAcknowledged = false
    }
    // Viewer-indicator: списъкът след reconnect/resume е hydration (без звук).
    if (!isConnected) belotSpectatorViewersHydrated = false

    activeRoomState.isConnected = isConnected
    // Етап 1: съобщението за връзката (message) се показва само от банера —
    // в errorText то се дублираше като червен блок под него.
    void message
    activeRoomState.errorText = null
    syncConnectionBanner()
    scheduleActiveRoomRender()
  }

  function leaveActiveRoom(): void {
    if (!activeRoomState) {
      return
    }

    requestActiveRoomLeave()
  }

  function returnToLobbyFromMatchEnded(): void {
    if (!activeRoomState) {
      return
    }

    const roomId = activeRoomState.roomId

    resetCuttingAnimationState()
    clearDealingAnimationState()
    clearDealNextTwoAnimationState()
    clearDealLastThreeAnimationState()
    clearScoringCountdownTicker()
    clearRenderStabilityGuards()
    clearReactionCountdownAudioTicker()
    clearBiddingUiState()
    clearEmojiReactionUiState()
    clearPhraseReactionUiState()
    clearAllTableGiftOverlays()
    closeTableGiftModal()
    clearTournamentFinalResultPendingRetry()
    tournamentFinalResultMatchId = null
    tournamentFinalResultPrizeAmount = null
    lastKnownWinningBid = null
    resetPlayingUiCache(playingCache)
    removePersistentBotTakeoverPopup()
    removeSeatProfileOverlay()
    closeProfileAccessBlockPopup()
    removeSeatPanels()
    removeLeaveButton()
    options.leaveActiveRoom(roomId)
    clearBelotSpectatorViewersState()
    activeRoomState = null
    options.showLobby(null, roomId)
  }

  function startNewGameFromMatchEnded(): void {
    if (!activeRoomState) {
      return
    }

    const roomId = activeRoomState.roomId
    const stake = activeRoomState.stake
    const displayName = activeRoomState.seats
      .find((seat) => seat.seat === activeRoomState?.seat)
      ?.displayName.trim()

    resetCuttingAnimationState()
    clearDealingAnimationState()
    clearDealNextTwoAnimationState()
    clearDealLastThreeAnimationState()
    clearScoringCountdownTicker()
    clearRenderStabilityGuards()
    clearReactionCountdownAudioTicker()
    clearBiddingUiState()
    clearEmojiReactionUiState()
    clearPhraseReactionUiState()
    clearAllTableGiftOverlays()
    closeTableGiftModal()
    lastKnownWinningBid = null
    resetPlayingUiCache(playingCache)
    removePersistentBotTakeoverPopup()
    removeSeatProfileOverlay()
    closeProfileAccessBlockPopup()
    removeSeatPanels()
    removeLeaveButton()
    options.leaveActiveRoom(roomId)
    clearBelotSpectatorViewersState()
    activeRoomState = null
    options.startNewGame(stake, displayName || undefined)
  }

  function hasActiveRoom(): boolean {
    return activeRoomState !== null
  }

  // Едно Белот участие: стаите (приключил обикновен мач), в които локалният
  // участник има текущ турнирен мач -> „Преиграй“ е скрит. Сървърът изпраща
  // belot_match_ended_tournament_status; изчиства се при край на участието.
  function setTournamentReplayBlocked(roomId: string | null): void {
    if (roomId === null) {
      if (tournamentReplayBlockedRoomIds.size === 0) return
      tournamentReplayBlockedRoomIds.clear()
    } else {
      if (tournamentReplayBlockedRoomIds.has(roomId)) return
      tournamentReplayBlockedRoomIds.add(roomId)
    }
    if (activeRoomState !== null && isMatchEndedState()) renderActiveRoomScreen()
  }

  // Етап 2: целта на тихото възстановяване — само участник в реален Belot
  // мач (случаен, частен, турнирен) с reconnectToken; не зрител, не пробна игра.
  function getSilentResumeTarget(): { roomId: string; reconnectToken: string } | null {
    if (
      activeRoomState === null ||
      activeRoomState.viewerRole !== 'participant' ||
      activeRoomState.isGuestTrial ||
      !activeRoomState.reconnectToken
    ) {
      return null
    }
    return { roomId: activeRoomState.roomId, reconnectToken: activeRoomState.reconnectToken }
  }

  // Етап 2: прекъсване при тихо възстановяване — масата остава видима със
  // съобщението „Връзката със сървъра се възстановява...“, действията са
  // заключени до room_resumed + авторитетния snapshot; пропуснатите
  // балончета на обявите не се показват.
  function prepareForSilentReconnect(): void {
    if (activeRoomState === null) return
    shouldSilenceNextBiddingSnapshot = true
    setConnectionState(false, null)
  }

  function isCurrentRoomMatchEnded(): boolean {
    return activeRoomState !== null && activeRoomState.roomStatus === 'finished'
  }

  function getActiveNonTournamentRoomInfo(): { roomId: string; stakeAmount: number } | null {
    if (activeRoomState === null || activeRoomState.isTournamentMatchOrigin) {
      return null
    }
    return { roomId: activeRoomState.roomId, stakeAmount: activeRoomState.stake }
  }

  function getCurrentRoomId(): string | null {
    return activeRoomState?.roomId ?? null
  }

  // A tournament room's very first commit (ensureMatchRoom's brand-new-room
  // branch in tournamentCoordinator.ts) writes the bare room BEFORE
  // resolveAttendance's follow-up commitSnapshot populates
  // config.tournamentAttendance — so tournamentAttendance === null on a
  // tournament-origin room can genuinely mean "not hydrated yet", not just
  // "attendance lifecycle doesn't apply". This watch is only ever armed for a
  // known tournament round-transition room (armPendingTournamentSilentEntry
  // callers), so unlike the null-tolerant check the in-room attendance-card
  // gate uses for an already-seated player, treating null here as "ready"
  // would risk a premature enter on that first snapshot. Require an actual
  // populated attendance snapshot confirming started/completed instead.
  function isTournamentAttendanceReadyForSilentEntry(
    attendance: TournamentAttendanceSnapshot | null | undefined,
  ): boolean {
    return attendance != null && (attendance.state === 'started' || attendance.state === 'completed')
  }

  // Counterpart to armPendingTournamentSilentEntry's idempotency guard — must
  // be called when a silent resume_room is known to have failed (e.g.
  // room_resume_failed) so a later retry for the SAME roomId isn't blocked by
  // the stale watch left over from the failed attempt.
  function clearPendingTournamentSilentEntry(roomId: string): void {
    if (pendingTournamentSilentEntry !== null && pendingTournamentSilentEntry.roomId === roomId) {
      pendingTournamentSilentEntry = null
    }
  }

  function armPendingTournamentSilentEntry(input: { roomId: string; seat: Seat; stake: MatchStake }): void {
    if (pendingTournamentSilentEntry !== null && pendingTournamentSilentEntry.roomId === input.roomId) {
      return
    }
    pendingTournamentSilentEntry = input
    // A room_snapshot for this room may already be cached (e.g. it arrived
    // before this arm call, or a previous arm for the same room already
    // primed pendingRoomSnapshots) — re-check it immediately instead of only
    // reacting to the NEXT push, so a match that's already attendance-resolved
    // by the time the lobby calls this doesn't wait for another snapshot.
    const cached = pendingRoomSnapshots.get(input.roomId)
    if (
      cached !== undefined &&
      activeRoomState === null &&
      isTournamentAttendanceReadyForSilentEntry(cached.tournamentAttendance)
    ) {
      pendingTournamentSilentEntry = null
      enterActiveRoomFromResume(input.roomId, input.seat, input.stake)
    }
  }

  document.body.addEventListener('click', (e) => {
    const target = e.target
    if (!(target instanceof Element)) return

    closeReactionPickersOnOutsideClick(target)

    // Gift иконата седи ВЪТРЕ в data-profile-seat-btn — прихващаме я преди
    // profile popup-а, за да не се отворят и двете от един клик. Spectator
    // също може да подарява (table gift към играчите на гледаната маса —
    // единственото позволено spectator действие освен Настройки/Изход).
    const giftIcon = target.closest<HTMLElement>('[data-active-room-gift-icon]')
    if (giftIcon && activeRoomState) {
      e.stopPropagation()
      const giftSeat = giftIcon.getAttribute('data-active-room-gift-icon') as Seat | null
      if (giftSeat) openTableGiftModal(giftSeat)
      return
    }

    // §12/§21 брифа: profile clicks са disabled за spectator.
    if (activeRoomState?.viewerRole === 'spectator') {
      return
    }

    const btn = target.closest<HTMLElement>('[data-profile-seat-btn]')
    if (!btn || !activeRoomState) return
    const seatAttr = btn.getAttribute('data-profile-seat-btn') as Seat | null
    if (!seatAttr) return
    const seatSnapshot = activeRoomState.seats.find((s) => s.seat === seatAttr)
    if (!seatSnapshot) return
    const isOwnSeat = seatAttr === activeRoomState.seat
    showSeatProfileOverlay(
      seatSnapshot,
      () => removeSeatProfileOverlay(),
      isOwnSeat,
      isOwnSeat ? null : options.getFriendshipAction,
      isOwnSeat ? null : options.onSendFriendRequest,
      isOwnSeat ? null : options.onLikeProfile,
      isOwnSeat ? null : options.onBlockProfile,
    )
    options.requestPlayerProfile(activeRoomState.roomId, seatAttr)
  })

  return {
    render: renderActiveRoomScreen,
    enterActiveRoom,
    enterActiveRoomFromResume,
    enterActiveRoomAsSpectator,
    applySpectatorSnapshotToActiveRoom,
    exitSpectatorView,
    isSpectatorView,
    handleServerMessage,
    completePendingTournamentRoundResultTransition: completeTournamentRoundResultTransition,
    getResumeInfo,
    setConnected,
    setConnectionError,
    setConnectionState,
    leaveActiveRoom,
    hasActiveRoom,
    showProfileAccessBlockPopup: (profileId: string, code: ProfileAccessBlockCode) => {
      if (!activeRoomState) return
      removeSeatProfileOverlay()
      showTableGiftRecipientBlocked(profileId, code)
    },
    isActiveRoomParticipant,
    getActiveNonTournamentRoomInfo,
    getCurrentRoomId,
    setTournamentReplayBlocked,
    isCurrentRoomMatchEnded,
    getSilentResumeTarget,
    prepareForSilentReconnect,
    syncConnectionIndicator: syncConnectionBanner,
    armPendingTournamentSilentEntry,
    clearPendingTournamentSilentEntry,
  }
}

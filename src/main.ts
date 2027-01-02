import './style.css'
// Native-only инициализация (защита „без реални плащания“) — първи страничен ефект, преди каквато и да е мрежова заявка.
import './platform/nativeBootstrap'
import { IS_NATIVE_APP, getNativeServerOrigin } from './platform/runtimeConfig'
import { NATIVE_GIFT_UNAVAILABLE_MESSAGE, createNativeBilling, getNativeBridge, type NativeCheckoutOutcome, type NativePurchaseKind } from './platform/nativeBilling'

import type { AdminSvaraHeldData } from './app/lobby/adminSvaraHeldPayouts'
import {
  initPwa,
  isRunningAsStandalone,
  canInstallPwa,
  triggerPwaInstall,
  requestPwaUpdateCheck,
  CURRENT_BUILD_ID,
} from './pwa'
import {
  clearPendingPwaUpdate,
  isPwaChunkRecoveryStateSafe,
  isPwaUpdateStateSafe,
  setPendingPwaUpdate,
  shouldAttemptPwaApply,
  tryApplyPendingPwaUpdate,
  type PwaUpdateSafetyState,
} from './pwaUpdateCoordinator'
import {
  markPendingChatRefresh,
  clearPendingChatRefresh,
  attemptPendingChatRefresh as attemptPendingChatRefreshTracker,
} from './pendingChatRefreshTracker'
import { createActiveRoomFlowController } from './app/activeRoom/createActiveRoomFlowController'
import { createBelotLagBrowserDeps } from './app/diagnostics/belotLagBrowserDeps'
import { createBelotLagDiagnostics, observeBelotLagClient, observeBelotLagClientOptions } from './app/diagnostics/belotLagDiagnostics'
import { setBelotHandTapListener } from './app/diagnostics/belotHandTapSignal'
import {
  isMatchEndedPreviewRequest,
  renderMatchEndedPreview,
} from './app/activeRoom/previewMatchEndedScreen'
import { createGameAudioController } from './app/audio/createGameAudioController'
import {
  createLobbyFlowController,
  GUEST_TRIAL_STAKE,
  type LobbyFlowController,
} from './app/lobby/createLobbyFlowController'
import { validateProfileDisplayName } from './app/lobby/profileDisplayNameValidation'
import { readProfileImageFileAsDataUrl } from './app/profileImages/profileImageUploadHelpers'
import type { GiftLimitErrorPayload } from './app/lobby/formatGiftLimitError'
import { canOfferGiftBack, renderGiftItemReceivedActionsHtml } from './app/gifts/giftItemReceivedActions'
import type { AvatarCropSelection, GuestContactFormInput } from './app/lobby/renderLobbyScreen'
import { formatTopicsSectionMuteErrorText } from './app/lobby/renderTopicsScreen'
import type { PlayerAccountRole, ActiveProfileBanSnapshot } from './ui/overlays/renderPlayerProfilePopup'
import type { MonitoringSnapshot, MonitoringHistoryResult, HistoryWindow, WsConnectionsResult, CpuIncidentSummary, CpuIncidentDetail } from './app/adminServer/adminServerTypes'
import { isValidHistoryWindow } from './app/adminServer/adminServerTypes'
import type { AdminTournamentDetailRow, AdminTournamentFilters, AdminTournamentSummaryRow } from './app/adminTournaments/adminTournamentTypes'
import { expandEarnRuleGroups } from './app/adminCampaigns/adminCampaignEarnRuleGroups'
import type { AdminCampaignEditorDraft, AdminCampaignLiveTop10Entry, AdminCampaignReferenceData, AdminCampaignRow, AdminCampaignThemeAssetKind, AdminCampaignArchiveListRow, AdminCampaignArchiveDetailResponse } from './app/adminCampaigns/adminCampaignTypes'
import type { AdminCampaignAction } from './app/adminCampaigns/renderAdminCampaignsPanel'
import type { AdminBelotVisualAssetKind, AdminBelotVisualResult } from './app/adminBelotVisual/renderAdminBelotVisualSection'
import {
  createGameServerClient,
  isDominoMatchServerMessage,
  isDominoSpectatorServerMessage,
  type DominoGiftServerMessage,
  type DominoSpectatorEndedMessage,
  type DominoSpectatorErrorCode,
  type DominoSpectatorServerMessage,
  type ConnectedMessage,
  type AdminSettingsSnapshot,
  type AdminStatsSnapshot,
  type DailyRewardTierSnapshot,
  type ChatConversationSnapshot,
  type ChatMessageSnapshot,
  type CoinCheckoutResponse,
  type CoinResumeCheckoutResponse,
  type CoinHidePurchaseResponse,
  type CoinPackageInput,
  type CoinPackageSnapshot,
  type GiftItemSnapshot,
  type VipPackageSnapshot,
  type VipPurchaseSnapshot,
  type CoinPackageStatus,
  type CoinPurchaseSnapshot,
  type BundlePackageSnapshot,
  type BundlePackageInput,
  type BundlePackageStatus,
  type BundlePurchaseSnapshot,
  type BundleCheckoutResponse,
  type ShopPromotionsSnapshot,
  type ShopBannerOffer,
  type ShopOfferPurchaseSnapshot,
  type ShopPurchaseStartFailure,
  type FriendshipsSnapshot,
  type GameServerClient,
  type LeaderboardsSnapshot,
  type MissionTemplateInput,
  type MissionTemplateSnapshot,
  type MatchRoomSnapshot,
  type AdminMatchRoomGamePrizes,
  type LudoEntryPrizes,
  type AdminMatchRoomInput,
  type PlayerMissionProgressSnapshot,
  type PlayerPublicProfileSnapshot,
  type GuestContactMessageListItem,
  type SupportMessageSnapshot,
  type SupportConversationSnapshot,
  type AdminVisitorListResult,
  type AdminVisitorSourcesResult,
  type VisitorListPeriod,
  type VisitorListType,
  type VisitorDeviceFilter,
  type VisitorOsFilter,
  type TournamentSummarySnapshot,
  type TournamentDetailSnapshot,
  type TournamentCreateInput,
  type TopicSnapshot,
  type TopicMessageSnapshot,
  type TopicReplySnapshot,
  type TopicThreadRepliesCursor,
  type TopicThreadRepliesPageResult,
  type TopicThreadRepliesReadState,
  type TournamentPartnerCandidateSnapshot,
  type TournamentPartnerInviteSnapshot,
  type TournamentMatchAssignmentSnapshot,
  type AdminRegisteredProfileRow,
  type AdminProfileLinkedProfileRow,
  type AdCampaignManagementDto,
  type CrossGameCommitmentLocation,
  type BelotSpectateEndedMessage,
  type BelotSpectateDeniedMessage,
  type PlayerCampaignProfileSummary,
  type PlayerGender,
  type DominoMatchStateMessage,
  type DominoActiveMatchMessage,
} from './app/network/createGameServerClient'
import {
  buildOfflineReloadUrl,
  classifyOfflineScreen,
  decideSocketCloseAction,
  decideSocketOpenAction,
  getHealthPollDelayMs,
  getReconnectDelayMs,
  OFFLINE_FULL_SCREEN_DELAY_MS,
  HEALTH_REQUEST_TIMEOUT_MS,
  isSameAuthSessionIdentity,
  shouldOfflineRecoveryForceLobbyReload,
  type AuthSessionIdentity,
  type OfflineReloadDetail,
  appendSilentReconnectAttemptProof,
  decideBrowserOnlineReconnect,
  shouldResetReconnectBackoffOnOpen,
  type SilentReconnectAttemptProof,
  type OfflineReloadVia,
} from './app/network/socketReconnectPolicy'
import { createLobbySoftReconnect, type ConnectedAuthIdentity, type SoftReconnectSessionCheck, type SoftReconnectSyncFailure } from './app/network/createLobbySoftReconnect'
import { isOtherGameErrorForBelot } from './app/network/serverErrorCorrelation'
import { createConnectionLivenessMonitor, LIVENESS_IDLE_BEFORE_PING_MS, LIVENESS_PONG_TIMEOUT_MS } from './app/network/createConnectionLivenessMonitor'
import { createNetRecoveryRuntime } from './app/network/reconnect/netRecoveryRuntime'
import { isEditableTextFocused } from './app/network/reconnect/reloadDirtyProviders'
import { describeReloadHeld, type ReloadHeldDraft } from './app/network/reconnect/reloadHeldText'
import { createConnectionSupervisor, type ConnectionSupervisor, type SupervisedContext } from './app/network/reconnect/connectionSupervisor'
import { isCurrentUrlReload, type ReloadOutcome } from './app/network/reconnect/reloadGate'
import { createPwaReloadController, type PwaReloadVia } from './app/network/reconnect/pwaReloadController'
import { createLudoReconnect, type LudoReconnect } from './app/network/reconnect/ludoReconnect'
import { createDominoReconnect, type DominoReconnect } from './app/network/reconnect/dominoReconnect'
import { createDominoMandatoryReturn, type DominoMandatoryReturn } from './app/games/domino/dominoMandatoryReturn'
import { createDominoMatchBridge, createDominoScreenRunner } from './app/games/domino/dominoScreenRunner'
import type { DominoMatchAudioPort } from './app/games/domino/board/createDominoMatchScreen'
import { isGameSoundsEnabled, playGameSound, setGameSoundsEnabled } from './app/audio/gameSoundSettings'
import type { DominoLobbyCommunicationInput, DominoLobbyEvent } from './app/games/domino/createDominoLobbyController'
import { sharedServerClock } from './app/network/serverClock'
import { showTournamentStartWarningModal } from './app/tournamentWarning/showTournamentStartWarningModal'
import { showTournamentParticipationBlockedModal } from './app/tournamentWarning/showTournamentParticipationBlockedModal'
import { createServerClockSync } from './app/network/serverClockSync'
import { createLudoConnectionBar } from './app/network/reconnect/ludoConnectionBar'
import { createLobbyReconnect, type LobbyReconnect } from './app/network/reconnect/lobbyReconnect'
import { createLobbyConnectionBar } from './app/network/reconnect/lobbyConnectionBar'
import { createCycleOwners } from './app/network/reconnect/cycleOwners'
import { createFirstConnect, type FirstConnect } from './app/network/reconnect/firstConnect'
import { createViewportResizeHandler, isPhoneLayoutViewport } from './ui/layout/viewportStage'
import { MOBILE_LIGHT_PAGE_BACKGROUND } from './ui/layout/mobileLightPageBackground'
import { MOBILE_LIGHT_FONT_FAMILY, getMobileLightUiContext } from './ui/layout/mobileLightUi'
import { createProfileLikeNotification } from './ui/notifications/profileLikeNotification'
import { createFriendRequestNotification } from './ui/notifications/friendRequestNotification'
import { createPartnerRatingNotification } from './ui/notifications/partnerRatingNotification'
import { createMuteEndNoticePopupController } from './ui/notifications/muteEndNoticePopup'
import { createChatMessageNotification } from './ui/notifications/chatMessageNotification'
import { createPrivateRoomCreatedNotification } from './ui/notifications/privateRoomCreatedNotification'
import { findPrivateTableNoticeGame } from './ui/notifications/privateTableNoticeGames'
import { createTournamentEconomyNotification } from './ui/notifications/tournamentEconomyNotification'
import { createTournamentAutoExitNotice } from './ui/notifications/tournamentAutoExitNotice'
import type { TournamentEconomyNoticeReason } from './ui/notifications/tournamentEconomyNotificationQueue'
import { createTournamentPartnerInvitePopup } from './ui/notifications/tournamentPartnerInvitePopup'
import { createTournamentMatchStartPopup } from './ui/notifications/tournamentMatchStartPopup'
import { createTournamentJoinPromptPopup } from './ui/notifications/tournamentJoinPromptPopup'
import { createTournamentReclaimModal } from './ui/notifications/tournamentReclaimModal'
import { isTournamentForceReturnRequired, resolveTournamentReturnDestination } from './app/lobby/resolveTournamentReturnDestination'
import { createTournamentFeederWaitingStrip, type TournamentFeederWaitingState } from './ui/notifications/tournamentFeederWaitingStrip'
import { installMobileNoticeLayout } from './ui/notifications/mobileNoticeLayout'
import { createVisitorPageViewTracker, getAnonymousVisitorId } from './app/visitors/createVisitorPageViewTracker'
import { mountConsentUi } from './app/consent/consentUi'
import { initializeAnalytics } from './app/analytics/initializeAnalytics'
import { trackCompleteRegistration } from './app/analytics/metaPixel'
import {
  PROTECTED_STAFF_PROFILE_BLOCK_MESSAGE,
  PROTECTED_STAFF_PROFILE_ERROR_CODE,
  showProtectedStaffBlockNotice,
} from './app/social/protectedStaffBlockNotice'
import {
  extractAndClearResetToken,
  renderResetPasswordScreen,
  type ResetPasswordScreenState,
} from './app/passwordReset/renderResetPasswordScreen'
import {
  showPendingDeletionPrompt,
  type PendingDeletionActionResult,
} from './app/profileDeletion/showPendingDeletionPrompt'
import { showAutoCancelledDeletionNotice } from './app/profileDeletion/showAutoCancelledDeletionNotice'
import {
  showSelfDeletionDialog,
  type SelfDeletionSubmitResult,
} from './app/profileDeletion/showSelfDeletionDialog'
// Само типове: самите прозорци (admin "Заявки за изтриване", admin
// "Персонализация" и "Персонализация" от профила) се зареждат с dynamic
// import при първо отваряне — виж openLazyPopup по-долу. `import type`
// (не `import { type … }`) — при verbatimModuleSyntax второто оставя
// side-effect import и модулът остава в основния bundle.
import type {
  AdminProfileDeletionFilters,
  AdminProfileDeletionRow,
} from './app/adminProfileDeletions/showAdminProfileDeletionsPanel'
import type { ProfileCustomizationWindowDeps } from './app/profileCustomization/showProfileCustomizationWindow'
import {
  getPendingProfileCustomizationCheckout,
  rememberPendingProfileCustomizationCheckout,
  showProfileCustomizationPurchasePopup,
  wasProfileCustomizationResultShown,
} from './app/profileCustomization/showProfileCustomizationPurchasePopup'
import { isLobbyMobileLightFrameActive } from './app/lobby/renderLobbyScreen'
import {
  extractAndClearVerificationLocator,
  renderRegistrationVerificationPage,
  type RegistrationVerificationPageState,
} from './app/registrationVerification/renderRegistrationVerificationPage'
import { VIOLET_3D_BUTTON_CLASS, ensureViolet3dButtonStyles } from './ui/layout/violet3dButton'
import type { VoiceContext, VoiceController } from './app/voice/createVoiceController'
import { createLazyVoiceController } from './app/voice/voiceFacade'
import { installVoiceDiagnosticsRequest } from './app/voice/voiceDiagnosticsRequest'
import { createVoiceOwnVipStatusSource, type VoiceOwnVipLoadResult, type VoiceOwnVipStatusSource } from './app/voice/voiceOwnVipStatus'
import { createVoiceSpeakPreviewTracker } from './app/voice/voiceSpeakPreview'
import { createTableChatPanel, type TableChatPanel } from './app/tables/createTableChatPanel'
import { createVoiceMobileUi, type VoiceMobileUi } from './app/voice/ui/createVoiceMobileUi'
import { isInVoice, type VoiceUiSeat } from './app/voice/ui/voiceUiStatus'
import { setVoiceSpeakingSlotsEnabled } from './app/voice/ui/voiceSpeakingIndicator'
import type { LudoGameStateSnapshot, LudoRoomSnapshot, RoomSnapshotMessage, SvaraPublicTable } from './app/network/createGameServerClient'
import { parsePurchaseFailureCode } from './app/lobby/shopPromotionsPricing'

// Общият 3D стил на основните виолетови бутони в светлия мобилен дизайн —
// веднъж, преди първия рендер (класът се слага само в светлите клонове).
ensureViolet3dButtonStyles()

const rootElementCandidate = document.querySelector<HTMLDivElement>('#app')

if (!rootElementCandidate) {
  throw new Error('Root element #app was not found.')
}

const rootElement: HTMLDivElement = rootElementCandidate

// Определя се веднага — преди lobby/client bootstrap — за да guard-ва всички async callbacks.
const _isResetPasswordPath = window.location.pathname === '/reset-password'
// Email → dedicated registration verification page (§"EMAIL → DIRECT
// REGISTRATION VERIFICATION PAGE") — mirror на _isResetPasswordPath pattern-а.
const _isVerifyRegistrationPath = window.location.pathname === '/verify-registration'
// §"PUBLIC LOCATOR" (revised design) — locator-ът пътува в URL QUERY string
// (?verification=...), НЕ fragment (query е по-устойчив при email
// click-tracking redirect chains). Extract-ва се и СЕ ИЗЧИСТВА ОТ ADDRESS
// BAR-А тук, на най-ранната възможна точка на route bootstrap-а — ПРЕДИ
// mountConsentUi()/initializeAnalytics() (виж края на тоя файл) — hygiene
// (за да няма прозорец, в който Meta Pixel-овия автоматичен PageView
// (fbq('track','PageView'), чете document.location.href) би могъл да види
// locator-а в URL-а), НЕ security dependency: locator-ът е ПУБЛИЧЕН
// identifier, possession alone не дава никаква capability (виж
// registrationVerificationLinkToken.ts doc коментара). Locator-ът пази се
// само в тази локална променлива — никъде другаде (нито global state, нито
// re-derive-ва се от URL по-късно, защото URL-ът вече е изчистен).
const _verifyRegistrationLocator = _isVerifyRegistrationPath ? extractAndClearVerificationLocator() : null
// Комбиниран guard за ВСИЧКИ "dedicated standalone page, не нормалния lobby
// bootstrap" пътища — всеки съществуващ _isResetPasswordPath gate по-долу се
// разширява с този флаг наведнъж (не поотделно за всеки dedicated route),
// за да не пропуснем нов route case-by-case, ако в бъдеще се добави трети.
const _isStandaloneDedicatedPath = _isResetPasswordPath || _isVerifyRegistrationPath

// Extract-нато (не само inline в onMessage) конкретно за да е тествано
// изолирано — виж checkInitialNavUrlSync.ts. lobby.handleServerMessage(message)
// е ЕДИНСТВЕНОТО място, което reset-ва вътрешния _pendingInitialNav флаг и
// извиква navigateFromPath(_loadPath) (createLobbyFlowController.ts) — ако
// navigateInitialPath() е стартирал преди state.isConnected===true (нормален
// race при WS handshake на fresh load), _pendingInitialNav остава true, и
// syncUrlPath() (URL sync при всяка нормална navigation, викана накрая на
// всеки render()) вечно early-return-ва, докато флагът не бъде reset-нат тук.
// Без forward-а: DOM се сменя коректно при клик по nav бутоните (render()
// работи независимо), но window.location.pathname никога не се обновява —
// URL остава "залепен" за route-а от последния page load/refresh, докато
// refresh накрая не прочете stale-ия pathname (production regression,
// потвърден чрез live browser инструментация — виж bug report).
export function handleConnectedServerMessage(
  lobby: LobbyFlowController,
  message: ConnectedMessage,
  onServerStateResolved: () => void,
): void {
  lobby.handleServerMessage(message)
  // Сървърът праща 'connected' синхронно ПЪРВО в connection handler-а си, а
  // евентуално 'session_in_game' (ако профилът има активна игра) веднага
  // след него в СЪЩИЯ handler — двете пристигат в тази подредба през WS
  // message опашката. Изчакваме един tick, за да може 'session_in_game' (ако
  // предстои) да бъде обработено първо, преди да маркираме bootstrap-а за
  // завършен — сурово onOpen не е достатъчен сигнал, защото не гарантира, че
  // сървърът вече е казал дали има resume-able сесия.
  window.setTimeout(onServerStateResolved, 0)
}

// Лендинг страницата е извън блока, в който живее `lobby`: след затварянето ѝ (бутон „Играй Белот Сега“) контролерът
// на лобито преценява наново задължителния прозорец за активна Свара (задава се по-долу, където `lobby` вече съществува).
let onLandingOverlayDismissed: (() => void) | null = null

if (isMatchEndedPreviewRequest()) {
  const renderPreview = (): void => {
    renderMatchEndedPreview(rootElement)
  }

  const disposeViewportResizeHandler = createViewportResizeHandler(renderPreview)

  window.addEventListener('beforeunload', () => {
    disposeViewportResizeHandler()
  })

  renderPreview()
} else {
let client: GameServerClient
let lobby: LobbyFlowController
const gameAudio = createGameAudioController()

const PRIVATE_ROOM_IN_GAME_NOTIFICATIONS_KEY = 'pika.privateRoomInGameNotificationsEnabled'

function loadPrivateRoomInGameNotificationsEnabled(): boolean {
  try {
    return localStorage.getItem(PRIVATE_ROOM_IN_GAME_NOTIFICATIONS_KEY) !== 'false'
  } catch {
    return true
  }
}

let privateRoomInGameNotificationsEnabled = loadPrivateRoomInGameNotificationsEnabled()

function setPrivateRoomInGameNotificationsEnabled(enabled: boolean): void {
  privateRoomInGameNotificationsEnabled = enabled
  try {
    localStorage.setItem(PRIVATE_ROOM_IN_GAME_NOTIFICATIONS_KEY, enabled ? 'true' : 'false')
  } catch {
    // Ignore storage failures; the in-memory setting still applies for this tab.
  }
  lobby?.setPrivateRoomInGameNotificationsEnabled(enabled)
  privateRoomCreatedNotification?.syncPreferences()
}

const PRIVATE_ROOM_CREATED_SOUND_KEY = 'pika.privateRoomCreatedSoundEnabled'

function loadPrivateRoomCreatedSoundEnabled(): boolean {
  try {
    return localStorage.getItem(PRIVATE_ROOM_CREATED_SOUND_KEY) !== 'false'
  } catch {
    return true
  }
}

let privateRoomCreatedSoundEnabled = loadPrivateRoomCreatedSoundEnabled()

function setPrivateRoomCreatedSoundEnabled(enabled: boolean): void {
  privateRoomCreatedSoundEnabled = enabled
  try {
    localStorage.setItem(PRIVATE_ROOM_CREATED_SOUND_KEY, enabled ? 'true' : 'false')
  } catch {
    // Ignore storage failures; the in-memory setting still applies for this tab.
  }
  lobby?.setPrivateRoomCreatedSoundEnabled(enabled)
}

const likeNotifContainer = document.createElement('div')
likeNotifContainer.id = 'global-like-notifications'
document.body.appendChild(likeNotifContainer)

const likeNotification = createProfileLikeNotification({
  container: likeNotifContainer,
  onLike: async (profileId) => {
    await submitProfileLike(profileId)
  },
})

const friendReqNotifContainer = document.createElement('div')
friendReqNotifContainer.id = 'global-friend-request-notifications'
document.body.appendChild(friendReqNotifContainer)

const friendRequestNotification = createFriendRequestNotification({
  container: friendReqNotifContainer,
  onAccept: async (friendshipId) => {
    const result = await submitFriendAction(friendshipId, 'accept')
    if (!result.ok) return result
    lobby?.setFriendships(result.friendships)
    lobby?.removePendingFriendRequest(friendshipId)
    return result
  },
  onReject: async (friendshipId) => {
    const result = await submitFriendAction(friendshipId, 'reject')
    if (!result.ok) return result
    lobby?.setFriendships(result.friendships)
    lobby?.removePendingFriendRequest(friendshipId)
    return result
  },
})

const partnerRatingNotifContainer = document.createElement('div')
partnerRatingNotifContainer.id = 'global-partner-rating-notifications'
document.body.appendChild(partnerRatingNotifContainer)

const partnerRatingNotification = createPartnerRatingNotification({
  container: partnerRatingNotifContainer,
})

const chatMessageNotifContainer = document.createElement('div')
chatMessageNotifContainer.id = 'global-chat-message-notifications'
document.body.appendChild(chatMessageNotifContainer)

const chatMessageNotification = createChatMessageNotification({
  container: chatMessageNotifContainer,
  isInGame: () => activeRoom.hasActiveRoom(),
  onView: (friendshipId) => {
    lobby?.openChatWithFriend(friendshipId)
  },
})

const privateRoomCreatedNotifContainer = document.createElement('div')
privateRoomCreatedNotifContainer.id = 'global-private-room-created-notifications'
document.body.appendChild(privateRoomCreatedNotifContainer)

const privateRoomCreatedNotification = createPrivateRoomCreatedNotification({
  container: privateRoomCreatedNotifContainer,
  // "По време на игра" важи еднакво за Belot (activeRoom.hasActiveRoom())
  // И Ludo (lobby.hasActiveLudoMatch(), mirror на established
  // getPwaUpdateSafetySnapshot semantics) — една унифицирана проверка,
  // не отделна/дублирана Ludo-специфична логика тук. lobby е `let`,
  // присвоен по-долу в модула — optional chaining покрива closure-а,
  // ако getActiveGame() бъде извикан преди assignment-а (established
  // pattern, mirror на onEnterPrivateRooms по-долу).
  // + активен мач на „Свара“: „Виж“ (навигация) не се предлага по време на игра.
  // Еднакво за трите игри: започнал мач ИЛИ наблюдение на започнал мач
  // (Белот — activeRoom, вкл. зрител; „Човече“ — играта/наблюдението;
  // „Свара“ — собствен мач или наблюдение; „Домино“ — отвореното игрово поле на мача, вкл. прозореца с резултата).
  // Чакащите маси (и чакалнята на Домино) не се броят.
  getActiveGame: () => {
    if (activeRoom.hasActiveRoom()) return 'belot'
    if (lobby?.hasActiveLudoMatch()) return 'ludo'
    if (lobby?.hasActiveSvaraGameView()) return 'svara'
    if (dominoMatchScreenRef?.isOpen() === true || dominoSpectatorScreenRef?.isOpen() === true) return 'domino'
    return null
  },
  areInGameNotificationsEnabled: () => privateRoomInGameNotificationsEnabled,
  isSoundEnabled: () => privateRoomCreatedSoundEnabled,
  onDisableInGameNotifications: () => {
    setPrivateRoomInGameNotificationsEnabled(false)
  },
  // Навигацията идва само от клиентския регистър за gameId (не от сървъра).
  onOpenTables: (notice) => {
    if (lobby) findPrivateTableNoticeGame(notice.game.id)?.openTables(lobby)
  },
})

window.addEventListener('storage', (event) => {
  if (event.key === PRIVATE_ROOM_IN_GAME_NOTIFICATIONS_KEY) {
    const enabled = event.newValue !== 'false'
    privateRoomInGameNotificationsEnabled = enabled
    lobby?.setPrivateRoomInGameNotificationsEnabled(enabled)
    privateRoomCreatedNotification.syncPreferences()
    return
  }
  if (event.key === PRIVATE_ROOM_CREATED_SOUND_KEY) {
    const enabled = event.newValue !== 'false'
    privateRoomCreatedSoundEnabled = enabled
    lobby?.setPrivateRoomCreatedSoundEnabled(enabled)
  }
})

const tournamentEconomyNotifContainer = document.createElement('div')
tournamentEconomyNotifContainer.id = 'global-tournament-economy-notifications'
document.body.appendChild(tournamentEconomyNotifContainer)

const tournamentEconomyNotification = createTournamentEconomyNotification({
  container: tournamentEconomyNotifContainer,
})

const tournamentPartnerInviteNotifContainer = document.createElement('div')
tournamentPartnerInviteNotifContainer.id = 'global-tournament-partner-invite-notifications'
document.body.appendChild(tournamentPartnerInviteNotifContainer)

const tournamentPartnerInvitePopup = createTournamentPartnerInvitePopup({
  container: tournamentPartnerInviteNotifContainer,
  onDismiss: (inviteId) => dismissTournamentPartnerInvitePopupRequest(inviteId),
  onView: async (inviteId) => {
    const result = await viewTournamentPartnerInviteNotificationRequest(inviteId)
    if (result.ok) {
      lobby?.navigateToTournamentDetail(result.tournamentId)
      void lobby?.refreshPendingTournamentPartnerInvites()
    }
    return result
  },
  onExpiredRefresh: async (inviteId) => {
    const result = await loadPendingTournamentPartnerInvites()
    if (result.ok) {
      void lobby?.refreshPendingTournamentPartnerInvites()
      return result.invites.some((invite) => invite.inviteId === inviteId && invite.popupDismissedAt === null)
    }
    return true
  },
})

const SERVER_RESTART_WAIT_MESSAGE = 'Изчаква се рестарт на сървъра.'
const SERVER_RESUME_WAIT_MESSAGE = 'Възстановяване на играта...'
const SERVER_CONNECTION_ERROR_MESSAGE = 'Възникна грешка при връзката със сървъра.'
const SERVER_RECONNECT_DELAY_MS = 1_000
const SERVER_RECONNECT_MAX_DELAY_MS = 5_000
const MAX_PROFILE_GALLERY_IMAGES = 6

let reconnectTimerId: number | null = null
let connectionErrorTimerId: number | null = null
let reconnectAttempt = 0
let pendingTournamentEntryAfterLeave: TournamentMatchAssignmentSnapshot | null = null
// STATE B silent attach idempotency guard (§ "SILENT ATTACH") — resume_room
// itself is idempotent server-side, but this avoids re-sending it (and
// re-arming activeRoom's watch) on every fetchTournamentDetail refresh while
// the same round-transition room is already attached.
let silentAttachedRoundTransitionRoomId: string | null = null
let isPageUnloading = false
let isRefreshingAuthConnection = false
let isSessionDisplaced = false
/**
 * True докато showModerationForcedExitPopup (BAN/DELETE forced-exit, round 4
 * §8) стои на екрана — сетва се веднага при session_banned/session_deleted,
 * нулира се ЕДИНСТВЕНО вътре в onForcedLogout callback-а (OK или 20-сек
 * countdown expiry), огледално на isSessionDisplaced/isPageUnloading guard-а
 * на onClose по-долу. Без този флаг: сървърът затваря socket-а веднага след
 * session_banned/session_deleted, onClose() задейства нормалния reconnect
 * flow, клиентът се reconnect-ва след няколко секунди, onOpen() вижда
 * shouldReloadLobbyOnReconnect===true и вика forceOfflineLobbyReload() ->
 * window.location.replace(...) — пълна page navigation, която маха popup-а
 * (и неговия interval) много преди 20-те секунди да изтекат. НЕ добавя нов
 * timer/forced-logout път — само пропуска reload/reconnect side effects-ите
 * в onClose, докато popup-ът реално стои.
 */
let isModerationForcedExitPending = false
/**
 * Самоизтриване (Етап 4I) — true от изпращането на заявката от ТОЗИ таб до
 * отговора (и завинаги след приемането ѝ, до чистото презареждане от
 * "Разбрах"). Сървърът затваря socket-а при приемане
 * (session_deletion_requested); без флага onClose() би стартирал
 * reconnect/forceOfflineLobbyReload и би махнал потвърждението с крайната дата.
 */
let isSelfDeletionExitPending = false
let shouldReloadLobbyOnReconnect = false
let offlineLobbyReloadScheduled = false
let pwaBootstrapAuthSessionLoaded = false
let pwaBootstrapGuestStatusLoaded = false
let pwaBootstrapServerStateResolved = false
let pwaIsReconnectingActiveRoom = false
// Scoped за forceReconnectForZombieConnection (bid-response watchdog
// fallback, createActiveRoomFlowController.ts) — единственият тригер, който
// го сеща на true. Без него, onOpen()'s shouldReloadLobbyOnReconnect клон
// (сетнат безусловно от showOfflineConnectionOverlay() на всеки onClose,
// виж initOfflineOverlay по-долу) би пренасочил играча към
// forceOfflineLobbyReload() -> /lobby при ВСЯКО reconnect, включително
// точно този explicit "bid response изгубен, socket е zombie" случай —
// вместо тих resume_room round-trip в СЪЩАТА активна стая. НЕ променя
// поведението за нормален connection loss (реален close извън тази
// callback) — shouldReloadLobbyOnReconnect/forceOfflineLobbyReload остават
// непокътнати за lobby и всеки друг reconnect сценарий.
let isZombieBidReconnectInFlight = false
// net-recovery S1Б: Ludo reconnect контекстът (създава се след lobby/client — виж по-долу) и заключването на входа на мача.
let dominoRecoveryRef: DominoReconnect | null = null
/** Етап 7Г: задължителният прозорец „Върни се в играта“ за активен мач на Домино (създава се след екрана на мача — виж по-долу). */
let dominoMandatoryRef: DominoMandatoryReturn | null = null
/**
 * `domino_active_match` е пристигнало (синхронно, ПРЕДИ flush-а на кампанийните известия), но полето още не го е обработило (lazy зареждане) — мачът вече е „активна игра“ за кампанийния попъп. Падa, когато екранът го е обработил
 * (тогава го държат задължителният прозорец „Върни се“ / отвореното поле) — никога не остава „залепнал“.
 */
let dominoActiveMatchUnsettled = false
/** Профилът, за който се следи мач на Домино (прозорец „Върни се“, следена сесия, поле): смяната/излизането изчиства всичко за предишния профил (виж `resetDominoForProfileChange`). */
let dominoSyncedProfileId: string | null = null
/** Изпълнителят на екрана на мача (създава се по-долу; обявен тук, за да го вижда `resetDominoForProfileChange`, който може да се вика рано). */
let dominoScreenRunnerRef: { invalidate: () => void } | null = null
/** Игровото поле на Домино (създава се лениво — виж `loadDominoMatchScreen`). Обявено тук, а не при екрана, защото общото известие „създаде маса“ го чете през `getActiveGame` (който чете и `activeRoom`, обявен по-късно). */
let dominoMatchScreenRef: import('./app/games/domino/board/createDominoMatchScreen').DominoMatchScreen | null = null
let ludoRecoveryRef: LudoReconnect | null = null
/** S1В-2: Lobby ReconnectAdapter (цикъл само при ефективен lobbyReconcile/lobbySoftRetry). */
let lobbyRecoveryRef: LobbyReconnect | null = null
/** S1В-3: първоначално свързване без reload (цикъл само при ефективен firstConnectNoReload). */
let firstConnectRef: FirstConnect | null = null
/** S2Б: собственик на цикъла за свързване на лоби/Ludo (само при ефективен флаг `supervisor`; иначе — неактивен). */
let connectionSupervisor: ConnectionSupervisor | null = null
let ludoInputLocked = false
// Phase 3B.2 (D2): сетва се от onClose САМО при активна Belot spectator
// сесия; консумира се в onOpen — spectator-ът re-watch-ва същата маса
// вместо forced lobby reload (виж socketReconnectPolicy.ts).
let isBelotSpectatorReconnectInFlight = false
// Етап 2 — тихо възстановяване на активна игра (виж createLobbySoftReconnect,
// контекст 'active_room'). clientId на последната успешна връзка (от
// 'connected') — става reconnectOf при следващото прекъсване.
let lastConnectedClientId: string | null = null
// Стаята/мястото, което се възстановява, и предишната връзка.
let activeRoomSoftReconnectTarget: { roomId: string; reconnectToken: string; reconnectOf: string } | null = null
// Текущият опит за resume_room: done(true) след room_resumed + авторитетен snapshot.
let activeRoomSoftReconnectSync: { roomId: string; resumed: boolean; done: (ok: boolean, failure?: SoftReconnectSyncFailure) => void } | null = null
// Етап 4: { connectionId, attemptProof } на собствените опити в текущото
// тихо възстановяване (само в паметта; всички опити — до тавана от 32; изчиства се
// при край на прекъсването).
let silentReconnectAttemptProofs: SilentReconnectAttemptProof[] = []
// Етап 3: дали в текущото тихо възстановяване вече е използвано еднократното
// незабавно свързване при 'online' (следващите спазват паузата).
let onlineFastReconnectUsed = false
// session_in_game за ДРУГА стая по време на възстановяването -> безопасният път.
let activeRoomSoftReconnectMismatch = false
let showOfflineConnectionOverlay: () => void = () => {
  shouldReloadLobbyOnReconnect = true
}
let hideOfflineConnectionOverlay: () => void = () => {}
// Тихо възстановяване в лоби контекст (виж createLobbySoftReconnect и
// initOfflineOverlay) — UI куките се задават от initOfflineOverlay.
let hasGameServerConnectedOnce = false
/**
 * S1В-3: момент на последния успешен /api/guest/trial-status (сървърът поставя HttpOnly cookie `belot_guest_id`, а WS
 * handshake го чете само при връзка). Сокет, започнат преди този момент, може да е без гост-идентичност.
 */
let guestCookieEnsuredAt: number | null = null
/** S1В-3: началното състояние още не е довършено след възстановено първоначално свързване (чака `connected`). */
let firstConnectInitPending = false
let firstConnectInitRunning = false
/** S1В-3: куката за бутона на offline екрана („Опитай отново“ ↔ „Презареди страницата“); задава се от initOfflineOverlay. */
let syncFirstConnectOverlayAction: () => void = () => {}
let notifyHealthMonitorSocketState: () => void = () => {}
let showConnectionRecoveringUi: () => void = () => {}
let showConnectionLostFullScreen: () => void = () => {}
let hideConnectionRecoveryUi: () => void = () => {}
// net-recovery S2А (ReloadGate P1, флаг `reloadPolicy`): автоматичният reload е отложен/спрян → потребителят има изричен избор.
/** „Епоха“ на причината за reload: расте при всяко махане на екрана/лентата за прекъсване (връзката е възстановена по друг път). */
let reloadReasonEpoch = 0
/** Политиката не позволи автоматичен reload — потребителят има изричен избор „Презареди страницата“ (reload `user_confirmed`). */
let reloadConfirmOffered = false
/** Къде е предложен изборът: неблокираща лента (лоби / „Човече“) или блокиращият екран (първоначално зареждане, самостоятелни страници). */
let reloadOfferSurface: 'overlay' | 'lobby-bar' | 'ludo-bar' | null = null
/** Потвърден ли е записът на черновете (четене обратно от sessionStorage) — само при 'saved' текстът твърди „запазено“. */
let reloadOfferDraft: ReloadHeldDraft = 'none'
/** >0 по време на ReloadGate.request() от forceOfflineLobbyReload — отложеното решение тогава се обработва от самия него, не от onPendingChange. */
let reloadRequestDepth = 0
/** Само премахва екрана и пилюлата за прекъсване (без епоха и без оферта) — задава се от initOfflineOverlay. */
let removeConnectionRecoveryElements: () => void = () => {}
let currentAuthSession: AuthSession | null = null
// S1В-1: сесията от локалния кеш е само за бързо показване — черновете на чата се свързват с профил
// едва след като сървърът потвърди сесията (/api/auth/me или нов вход). Остава true до края на страницата.
let isAuthSessionServerConfirmed = false
// Гласов чат (Етап 3) — един controller за цялото приложение. Създава се
// преди WS клиента (виж createAppVoiceController); до тогава куките са no-op.
let voiceController: VoiceController | null = null
/** Най-много една отложена синхронизация на контекста (microtask) наведнъж. */
let isVoiceContextSyncQueued = false
/** Гласов чат (Етап 4) — мобилният интерфейс върху voiceController. */
let voiceMobileUi: VoiceMobileUi | null = null
/** Собственият VIP статус за гласовия интерфейс — от /api/vip/status, НЕ от profile.isVip на сесията (там е винаги null). */
let voiceOwnVipStatus: VoiceOwnVipStatusSource | null = null
let isVoiceUiRefreshQueued = false
/**
 * Етап 6/7: текстовият чат в чакалнята (общият tableChatService) — ЕДИН панел
 * за „Свара“ и „Човече“ (поглъща всички table_chat_*), създава се при първата
 * чакалня; tableChatOwner — коя игра го ползва в момента (играч е само в една).
 */
let tableChatPanel: TableChatPanel | null = null
let tableChatOwner: 'svara' | 'ludo' | 'domino' | 'domino-match' | null = null
/**
 * Етап 7: гласовата маса на „Човече“ за този участник — само от авторитетните
 * съобщения към него (ludo_room_updated / ludo_game_*): чакалнята и мачът са
 * с една и съща маса. Нулира се при изход/премахване/край и при нова връзка.
 */
type LudoVoiceSeat = { profileId: string; displayName: string; avatarUrl: string | null }
let ludoVoice: { phase: 'waiting'; roomId: string; voiceTableId: string; seats: LudoVoiceSeat[] } | { phase: 'game'; matchId: string; voiceTableId: string; seats: LudoVoiceSeat[] } | null = null
/**
 * Етап 7: нова връзка при маса с глас — авторитетното състояние (стая/мач)
 * още не е пристигнало: гласът се затваря, а намерението се пази до отговора
 * (същата маса → възстановяване), както awaitingSnapshot при Белот.
 */
let ludoVoiceAwaiting: { phase: 'waiting'; roomId: string } | { phase: 'game'; matchId: string } | null = null
/**
 * Етап 7А: гласовата маса на „Домино“ за този участник — само от авторитетните съобщения към него (domino_room_updated / domino_room_left): чакалнята и мачът ще са с една и съща
 * маса. Нулира се при изход/премахване/старт и при нова връзка (тогава `dominoVoiceAwaiting` пази гласа затворен до отговора на сървъра). Игровият екран (следващ етап) ще добави фаза 'game'.
 */
type DominoVoiceSeat = { profileId: string; displayName: string; avatarUrl: string | null }
// Етап 7В: при старт на мача (domino_room_left, reason 'started') същата гласова маса минава от фаза 'waiting' във фаза 'match' БЕЗ прекъсване (контекстът остава 'game'); първото domino_match_state е
// авторитетно: с voiceTableId → гласът остава, без → гласът се затваря (напуснал/отпаднал/мач без глас).
let dominoVoice: { phase: 'waiting'; roomId: string; voiceTableId: string; seats: DominoVoiceSeat[] } | { phase: 'match'; matchId: string; voiceTableId: string; seats: DominoVoiceSeat[] } | null = null
let dominoVoiceAwaiting: { phase: 'waiting'; roomId: string } | { phase: 'match'; matchId: string } | null = null
/** Сървърното решение за говорене преди включване — от вече пристигналите WS съобщения (без заявки). */
const voiceSpeakPreview = createVoiceSpeakPreviewTracker()
/** Последният room_snapshot на активната маса — само voiceTableId и местата. */
let voiceRoomSnapshot: { roomId: string; voiceTableId: string | null; yourSeat: string | null; seats: RoomSnapshotMessage['seats'] } | null = null
/**
 * Гласова маса, която преминава от чакалнята в играта (private_room_full):
 * мост до първия room_snapshot на новата стая — виж resolveVoiceContext.
 */
let voiceGameStartTransition: {
  roomId: string
  voiceTableId: string
  selfProfileId: string
  seats: Array<{ profileId: string | null; isBot: boolean }>
} | null = null

const SESSION_CACHE_KEY = 'pika_session_cache'

// via — причината от фиксиран списък (OfflineReloadVia), без лични данни;
// вижда се в nginx лога като ...&via=<причина>.
// net-recovery S1Φ: решението и навигацията минават през ReloadGate-core (фаза P0 — поведението е
// идентично на досегашното; единствената разлика са добавените полета ctx/hid/conn/trg/dirty/tabs в адреса).
function forceOfflineLobbyReload(via: OfflineReloadVia, detail?: OfflineReloadDetail): void {
  if (offlineLobbyReloadScheduled || isPageUnloading) return
  let outcome: ReloadOutcome
  reloadRequestDepth += 1
  try {
    outcome = netRecovery.reloadGate.request(via, detail).outcome
  } finally {
    reloadRequestDepth -= 1
  }
  if (outcome === 'reload') {
    offlineLobbyReloadScheduled = true
    ludoRecoveryRef?.onReloadScheduled() // S1Б: цикълът се затваря (endCycle) и при планиран reload
    lobbyRecoveryRef?.onReloadScheduled() // S1В-2: същото за лоби цикъла
    firstConnectRef?.onReloadScheduled() // S1В-3: и за цикъла на първоначалното свързване
    return
  }
  if (outcome === 'suppressed' && (netRecovery.reloadGate.isScheduled() || isPageUnloading)) return // single-flight / страницата си отива — не е решение на политиката
  onReloadHeldBack()
}

/**
 * S2А: възстановяването е потвърдено — сесията е същата и синхронизацията на лобито е приключила успешно (единствената
 * причина за reload е била продължителността >120 s). Само състоянието „reloading“ не е основание за презареждане:
 * отложеният reload се отменя, прекъсването завършва като възстановено, а REST данните се опресняват (както при
 * дълбочина „rest“ на reconcile). Отворен WebSocket сам по себе си НЕ е потвърждение.
 */
function cancelHeldReloadAfterConfirmedSync(): boolean {
  if (!lobbySoftReconnect.isReloadHeldAfterConfirmedSync()) return false
  netRecovery.reloadGate.cancelPending()
  if (!lobbySoftReconnect.recoverHeldReload()) return false
  refreshLobbyRestData()
  return true
}

/** Къде да се предложи изборът: неблокираща лента, когато интерфейсът вече е достъпен (лоби/чат, мач на „Човече“); иначе — екранът. */
function chooseReloadOfferSurface(): 'overlay' | 'lobby-bar' | 'ludo-bar' {
  // Първоначално зареждане (още няма успешно свързване) и самостоятелни страници: няма достъпен интерфейс → блокиращият екран.
  if (!hasGameServerConnectedOnce || _isStandaloneDedicatedPath) return 'overlay'
  const context = getNetRecoveryContext()
  if (context === 'ludo') return 'ludo-bar'
  if (context === 'lobby') return 'lobby-bar'
  return 'overlay'
}

/** Рисува предложението на избраната повърхност (идемпотентно). */
function renderReloadOffer(): void {
  if (!reloadConfirmOffered) return
  if (reloadOfferSurface === 'lobby-bar') lobbyConnectionBar.render({ kind: 'reloadHeld', draft: reloadOfferDraft })
  else if (reloadOfferSurface === 'ludo-bar') ludoConnectionBar.render({ kind: 'reloadHeld', draft: reloadOfferDraft })
}

/** Махa лентите със спрян reload, освен тази на `keep`. */
function hideHeldReloadBars(keep: 'overlay' | 'lobby-bar' | 'ludo-bar' | null): void {
  if (keep !== 'lobby-bar' && lobbyConnectionBar.getView().kind === 'reloadHeld') lobbyConnectionBar.render({ kind: 'hidden' })
  if (keep !== 'ludo-bar' && ludoConnectionBar.getView().kind === 'reloadHeld') ludoConnectionBar.render({ kind: 'hidden' })
}

/** Маха предложението (възстановено по друг път или reload тръгна). */
function clearReloadOffer(): void {
  reloadConfirmOffered = false
  reloadOfferSurface = null
  reloadOfferDraft = 'none'
  hideHeldReloadBars(null)
}

/**
 * S2А: ReloadGate (флаг `reloadPolicy`) не позволи автоматичния reload — данни в риск (чернова, пишене, мач, чакалня, глас),
 * вече направен reload от друг таб или достигнат loop guard. Страницата остава; ако сесията е потвърдена и синхронизацията е
 * приключила успешно, reload-ът се отменя. Иначе потребителят получава изричен избор „Презареди страницата“ (`user_confirmed`):
 * в неблокираща лента (лоби/чат/мач на „Човече“) или — при първоначално зареждане — на блокиращия екран. Отложеното решение
 * се преглежда наново, щом страницата се скрие чиста — но само ако причината още е актуална.
 */
function onReloadHeldBack(): void {
  if (cancelHeldReloadAfterConfirmedSync()) return
  reloadConfirmOffered = true
  // Твърдението „запазено“ само при потвърден запис (прочетен обратно); иначе — предупреждение или нищо.
  reloadOfferDraft = lobby.confirmDraftsSaved()
  reloadOfferSurface = chooseReloadOfferSurface()
  hideHeldReloadBars(reloadOfferSurface)
  if (reloadOfferSurface === 'overlay') {
    showConnectionLostFullScreen() // идемпотентно: ако екранът вече е показан, само се обновява
    syncFirstConnectOverlayAction()
    return
  }
  // Лентата замества екрана/пилюлата за прекъсване (без да ги „възстановява“: епохата и решението остават).
  removeConnectionRecoveryElements()
  renderReloadOffer()
}

/**
 * S2А: още ли е актуална причината за отложен reload. Нужно е неразрешено прекъсване (флагът за reload или активното тихо
 * прекъсване), КОЕТО НЕ Е потвърдено като възстановено: потвърдена сесия + успешна синхронизация отменят reload-а. Само
 * състоянието „reloading“ или отворен WebSocket не са основание.
 */
function isReloadReasonStillCurrent(): boolean {
  if (offlineLobbyReloadScheduled || isPageUnloading) return false
  if (lobbySoftReconnect.isReloadHeldAfterConfirmedSync()) return false
  return shouldReloadLobbyOnReconnect || lobbySoftReconnect.isOutageActive()
}

/** Контекстът на страницата за net-recovery (лоби/игра). */
function getNetRecoveryContext(): 'belot' | 'ludo' | 'svara' | 'lobby' {
  if (activeRoom.hasActiveRoom()) return 'belot'
  if (lobby.hasActiveLudoMatch()) return 'ludo'
  if (isSvaraReconnectContext()) return 'svara'
  return 'lobby'
}

// net-recovery S1Φ: netFlags хранилище, ReloadGate-core, регистър на адаптерите, TransportControl и
// кохортна телеметрия. Пасивно: с всички флагове 0 и без ендпоинт не прави нищо допълнително.
const netRecovery = createNetRecoveryRuntime({
  build: CURRENT_BUILD_ID,
  getContext: getNetRecoveryContext,
  getConnState: () => {
    const state = client.getConnectionInfo().state
    return state === 'open' ? 'o' : state === 'connecting' ? 'c' : 'x'
  },
  getApiBaseUrl,
  isPageUnloading: () => isPageUnloading,
  getLayout: () => (isPhoneLayoutViewport() ? 'm' : 'd'),
  isStandalone: isRunningAsStandalone,
  buildOfflineReloadUrl,
  getTransportClient: () => client,
  cancelPendingReconnect: () => { clearReconnectTimer(); connectionSupervisor?.cancelPendingAttempt() },
  // S2А (ReloadGate P1; без ефект при изключен `reloadPolicy`): отложен reload се изпълнява само ако причината още е актуална.
  // S2В: причините `pwa_update`/`chunk_failure` нямат нищо общо с прекъсването на лобито — собствена „епоха“ (константа) и собствена актуалност.
  getReasonEpoch: (via) => (isCurrentUrlReload(via) ? 0 : reloadReasonEpoch),
  isReasonCurrent: (via) => (isCurrentUrlReload(via) ? pwaReload.isReasonCurrent(via as PwaReloadVia) : isReloadReasonStillCurrent()),
  isPwaUnsafe: (via) => {
    const state = getPwaSafetyState()
    return via === 'chunk_failure' ? !isPwaChunkRecoveryStateSafe(state) : !isPwaUpdateStateSafe(state)
  },
  saveBeforeReload: () => lobby.flushDrafts(),
  // Друг таб е презаредил в последния момент → тук нищо не се презарежда: свалят се флаговете за „насрочен reload“.
  onReloadAborted: () => { offlineLobbyReloadScheduled = false },
  // Решението е (пак) отложено — и когато това стане в последния момент (друг таб) — потребителят получава изричния избор.
  // (само извън самата заявка — там решението го обработва forceOfflineLobbyReload; тук: преглед/отказ в последния момент.)
  // S2В: отложен reload заради обновяване/chunk НЕ е прекъсване на връзката — без „Презареди страницата“ и без екран за връзка.
  onReloadPendingChange: (pending) => { if (pending !== null && !isCurrentUrlReload(pending.via) && reloadRequestDepth === 0) onReloadHeldBack() },
})

/**
 * S2В (флаг `pwaSafe`, клас B): заявка към ReloadGate за `pwa_update`/`chunk_failure` (презареждане на ТЕКУЩИЯ адрес). При
 * положително решение се вдига същият „насрочен reload“, както във forceOfflineLobbyReload (екраните за прекъсване не мигат).
 * Отложеното/спряното решение не показва нищо — страницата остава непроменена (чистият момент го преглежда наново).
 */
function requestPwaGateReload(via: PwaReloadVia): ReloadOutcome {
  if (offlineLobbyReloadScheduled || isPageUnloading) return 'suppressed'
  reloadRequestDepth += 1
  let outcome: ReloadOutcome
  try {
    outcome = netRecovery.reloadGate.request(via).outcome
  } finally {
    reloadRequestDepth -= 1
  }
  if (outcome === 'reload') {
    offlineLobbyReloadScheduled = true
    ludoRecoveryRef?.onReloadScheduled()
    lobbyRecoveryRef?.onReloadScheduled()
    firstConnectRef?.onReloadScheduled()
  }
  return outcome
}

const pwaReload = createPwaReloadController({
  isEnabled: () => netRecovery.flags.isEnabled('pwaSafe'),
  legacyReload: () => window.location.reload(), // флагът изключен → досегашното поведение на vite-plugin-pwa
  request: requestPwaGateReload,
  isGateBusy: () => offlineLobbyReloadScheduled || netRecovery.reloadGate.isScheduled() || netRecovery.reloadGate.getPending() !== null,
  isOnline: () => navigator.onLine !== false,
  isPageUnloading: () => isPageUnloading,
  now: () => Date.now(),
  onUpdateApplied: () => clearPendingPwaUpdate(),
  log: (event, via) => console.info('[pwa-safe]', event, via ?? ''),
})

// S2А: доставчици на „dirty“ за ReloadGate P1. Белот и Свара не регистрират нищо (политиката ги пропуска по контекст).
netRecovery.dirtyProviders.register({ id: 'chat_draft', isDirty: () => lobby.hasUnsentDraft() })
netRecovery.dirtyProviders.register({ id: 'composer_focus', isDirty: () => isEditableTextFocused(document) })
netRecovery.dirtyProviders.register({ id: 'ludo_match', isDirty: () => lobby.hasActiveLudoMatch() })
netRecovery.dirtyProviders.register({ id: 'private_room_waiting', isDirty: () => lobby.getMyPrivateRoom() !== null })
netRecovery.dirtyProviders.register({ id: 'voice_active', isDirty: () => voiceController !== null && isInVoice(voiceController.getSnapshot()) })

// S1В-2: общият латч на клас A флаговете е един и не е броячен — Ludo и лоби цикълът го делят през `cycleOwners`
// (endCycle() само когато и последният собственик е приключил).
const cycleOwners = createCycleOwners(netRecovery.flags)

/**
 * S2Б: контекстът, който supervisor-ът може да води СЕГА. Белот (активна стая/зрител), самостоятелни страници, Свара без
 * `svaraCtx` и мач на „Човече“ без `ludoCtx` остават на legacy пътя (null). Първоначалното свързване — само при активен цикъл на S1В-3.
 * Свара (флаг `svaraCtx`, заедно със `supervisor`): участник в мач — висящо свързване се прекъсва от watchdog-а (9 s), опитите са
 * един график с backoff, събуждането проверява живота на сокета. Всичко останало на Свара (потвърждаване на мача по новата връзка,
 * резултат, бот, „Върни се“) е непроменено.
 */
function getSupervisedContext(): SupervisedContext | null {
  if (_isStandaloneDedicatedPath) return null
  if (activeRoom.hasActiveRoom() || isBelotSpectatorSessionActive()) return null
  if (isSvaraReconnectContext()) return netRecovery.flags.isEnabled('svaraCtx') ? 'svara' : null
  // Домино (Етап 5Е): следен активен мач при ефективен `dominoCtx` — същият таван на паузата като на Свара; екранът е Етап 7.
  if (isDominoRecoveryContext()) return 'domino'
  if (lobby.hasActiveLudoMatch()) return isLudoRecoveryContext() ? 'ludo' : null
  if (!hasGameServerConnectedOnce) return firstConnectRef?.isCycleActive() === true ? 'boot' : null
  return isLobbySoftReconnectEligible() ? 'lobby' : null
}

connectionSupervisor = createConnectionSupervisor({
  flags: cycleOwners.forOwner('supervisor'),
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: (id) => window.clearTimeout(id as number),
  getClient: () => client,
  reconnectNow: (reason) => netRecovery.transport.reconnectNow(reason),
  onAttemptStarted: (listener) => netRecovery.transport.onAttemptStarted(listener),
  getContext: getSupervisedContext,
  // Висящо свързване при зареждане (без `close`): само при латчнат firstConnectNoReload и не на страници, чувствителни към Stripe
  // (там остава досегашният път с reload).
  isBootSupervised: () => !hasGameServerConnectedOnce && !_isStandaloneDedicatedPath
    && netRecovery.flags.isEnabled('firstConnectNoReload') && !(isStripePaymentReturn || getPendingProfileCustomizationCheckout() !== null),
  isOnline: () => navigator.onLine !== false,
  isHidden: () => document.visibilityState === 'hidden',
  isPageUnloading: () => isPageUnloading,
  count: (name) => netRecovery.telemetry.count(name),
  // Свара има собствен автомат за проверка на живота (`svaraLivenessMonitor`): при събуждане supervisor-ът го вика вместо да праща втори ping.
  delegateLivenessCheck: (ctx) => { if (ctx !== 'svara') return false; svaraLivenessMonitor.check(); return true },
  // Контекстът е напуснат при чакащ опит и затворен сокет → досегашният (legacy) график поема, иначе никой не би свързал.
  onReleasedWhileClosed: () => { if (!client.isConnected() && client.getConnectionInfo().state === 'closed') scheduleServerReconnect() },
})
connectionSupervisor.install()

function saveSessionCache(session: AuthSession): void {
  try {
    localStorage.setItem(SESSION_CACHE_KEY, JSON.stringify(session))
  } catch { /* ignore */ }
}

function loadSessionCache(): AuthSession | null {
  try {
    const raw = localStorage.getItem(SESSION_CACHE_KEY)
    return raw ? (JSON.parse(raw) as AuthSession) : null
  } catch {
    return null
  }
}

function clearSessionCache(): void {
  try { localStorage.removeItem(SESSION_CACHE_KEY) } catch { /* ignore */ }
}
let supportUnreadIntervalId: ReturnType<typeof setInterval> | null = null
let publicSignupBonusYellowCoins = 100000
let publicProfileNameChangePrice = 50000
let publicOnlinePlayersCount = 0
// „Домино е достъпно за всички регистрирани“ (GET /api/settings/public → dominoOpenToAll): само за банера в „Игри“ за гости; не е достъп до играта.
let publicDominoOpenToAll = false

type AuthSession = {
  sessionId: string
  account: {
    accountId: string
    email: string
    role: string
    status: string
  }
  profile: PlayerPublicProfileSnapshot
  /** Derived UI-only сигнал от сървъра — non-null само за pika_team gift bypass profile-а (server: withPikaTeamGiftBypassFlag). Authoritative проверката остава сървърна (yellowCoinGiftStore.sendGift); това поле само казва на gift modal-а какъв max/text да покаже. */
  pikaTeamGiftMaxAmount?: number | null
  /** Informational UI сигнал — non-null само за role==='pika_team' (server: withPikaTeamGiftBypassFlag). Authoritative проверката остава сървърна (yellowCoinGiftStore.sendGiftCore §4.5). */
  pikaTeamDailyGiftLimitStatus?: { limit: number; used: number; remaining: number } | null
  /** Mirror на pikaTeamGiftMaxAmount по-горе, но за role==='marketing' (отделен, независим механизъм). */
  marketingGiftMaxAmount?: number | null
  /** Mirror на pikaTeamDailyGiftLimitStatus по-горе, но за role==='marketing' (отделен pool). */
  marketingDailyGiftLimitStatus?: { limit: number; used: number; remaining: number } | null
  /** Derived UI-only сигнал от сървъра (server: withPikaTeamGiftBypassFlag → canSessionAccessSvara) — показва картата "Свара" в "Игри". Authoritative проверката е GET /api/games/svara/access. */
  svaraTestAccess?: boolean
  /** Derived UI-only сигнал от сървъра (server: withPikaTeamGiftBypassFlag → canSessionAccessDomino) — показва картата "Домино" в "Игри" (затворен тестов достъп). Authoritative проверката е GET /api/games/domino/access. */
  dominoTestAccess?: boolean
  /** Самоизтриване (Етап 4I) — derived UI-only сигнал (server: withPikaTeamGiftBypassFlag → canSessionOfferProfileSelfDeletion) за бутона "Изтрий" в собствения профил. Authoritative проверката е POST /api/account/deletion-request. */
  profileSelfDeletionAvailable?: boolean
  /** Персонализация (Етап 2) — UI сигнал (server: PROFILE_CUSTOMIZATION_ENABLED). Authoritative е /api/profile-customization. */
  profileCustomizationAvailable?: boolean
}

type AuthResponse = {
  ok: boolean
  session?: AuthSession | null
  message?: string
  code?: string
  bannedUntil?: string
  reason?: string
  remainingDays?: number
  /** Email verification pending-first flow (виж server/src/db/authStore.ts's register() doc коментар) — register()/verify-registration-email()/resend-registration-code() response полета. pendingRegistrationId е opaque identifier, НИКОГА самият код. */
  pendingRegistrationId?: string
  maskedEmail?: string
  expiresAt?: string
  attemptsRemaining?: number
  /** Самоизтриване (Етап 3/4H) — PROFILE_PENDING_DELETION: без сесия, само краткосрочен токен за отмяна и срокът на заявката от сървъра. */
  restoreAvailable?: boolean
  restoreToken?: string
  scheduledFor?: string
  gracePeriodDays?: number
  isBanned?: boolean
  /** Етап 4K2 — еднократно уведомление за автоматично отменена заявка за изтриване (само в отговора на входа). */
  profileDeletionAutoCancellationNotice?: string
}

type AdminProfileResponse = {
  ok: boolean
  profile?: PlayerPublicProfileSnapshot
  message?: string
  code?: string
}

type PlayersResponse = {
  ok: boolean
  players?: PlayerPublicProfileSnapshot[]
  message?: string
  page?: number
  pageSize?: number
  totalCount?: number
  totalPages?: number
  snapshot?: string
  snapshotReset?: boolean
}

type LeaderboardsResponse = {
  ok: boolean
  leaderboards?: LeaderboardsSnapshot
  message?: string
}

type PublicSettingsResponse = {
  ok: boolean
  onlinePlayersCount?: number
  settings?: {
    signupBonusYellowCoins?: number
    profileNameChangePrice?: number
    dominoOpenToAll?: boolean
  }
  message?: string
}

type AdminSettingsResponse = {
  ok: boolean
  settings?: AdminSettingsSnapshot
  message?: string
}

type CoinPackagesResponse = {
  ok: boolean
  packages?: CoinPackageSnapshot[]
  package?: CoinPackageSnapshot
  message?: string
}

type VipPackagesResponse = {
  ok: boolean
  packages?: VipPackageSnapshot[]
  message?: string
}

type VipCheckoutResponse = {
  ok: boolean
  checkoutUrl?: string
  checkoutSessionId?: string
  message?: string
}

type VipPurchasesResponse = {
  ok: boolean
  purchases?: VipPurchaseSnapshot[]
  message?: string
}

type BundlePackagesResponse = {
  ok: boolean
  packages?: BundlePackageSnapshot[]
  package?: BundlePackageSnapshot
  message?: string
}

type BundlePurchasesResponse = {
  ok: boolean
  purchases?: BundlePurchaseSnapshot[]
  message?: string
}

type CoinPurchasesResponse = {
  ok: boolean
  purchases?: CoinPurchaseSnapshot[]
  purchase?: CoinPurchaseSnapshot
  message?: string
}

type FriendshipsResponse = {
  ok: boolean
  friendships?: FriendshipsSnapshot
  message?: string
}

type ChatConversationsResponse = {
  ok: boolean
  conversations?: ChatConversationSnapshot[]
  message?: string
}

type ChatMessagesResponse = {
  ok: boolean
  messages?: ChatMessageSnapshot[]
  hasMore?: boolean
  conversation?: ChatConversationSnapshot
  newMessage?: ChatMessageSnapshot
  message?: string
  code?: 'blocked' | 'vip_required' | 'vip_counterpart_required' | 'self' | 'recipient_not_found' | 'conversation_not_found' | 'invalid_conversation_kind' | 'message_required' | 'topic_muted'
  /** Само при code==='topic_muted' — GLOBAL TOPICS MUTE брифа §1.D/E (vip_dm е част от "Теми" enforcement scope-а). */
  mutedUntil?: string
  reason?: string
}

function formatPersonalChatError(data: { code?: ChatMessagesResponse['code']; message?: string; mutedUntil?: string; reason?: string }): string {
  switch (data.code) {
    case 'blocked':
      return 'Не можете да изпращате съобщения в този разговор.'
    case 'vip_required':
      return 'Личните съобщения към потребители извън приятелите са достъпни само за VIP.'
    case 'vip_counterpart_required':
      return 'Този потребител в момента не е активен VIP.'
    case 'self':
      return 'Не можете да изпратите лично съобщение до себе си.'
    case 'recipient_not_found':
      return 'Потребителят не беше намерен.'
    case 'conversation_not_found':
      return 'Разговорът не беше намерен.'
    case 'invalid_conversation_kind':
      return 'Този разговор не е достъпен тук.'
    case 'message_required':
      return 'Изпрати съобщение, за да започнеш този разговор.'
    case 'topic_muted':
      // GLOBAL TOPICS MUTE брифа §10 — exact сървърен mutedUntil/reason,
      // Теми → Лични (vip_dm) е част от Topics-section enforcement scope-а.
      // Reuse на единствения formatter (FINAL PRE-COMMIT CHECK §1/§2) —
      // никакво локално дублиране на текста/expiry форматирането тук.
      return formatTopicsSectionMuteErrorText(data.mutedUntil, data.reason)
    default:
      return data.message ?? 'Съобщението не беше изпратено.'
  }
}

type GiftCoinsResponse = {
  ok: boolean
  senderProfile?: PlayerPublicProfileSnapshot
  recipientProfile?: PlayerPublicProfileSnapshot
  message?: string
  code?: 'RECIPIENT_WINDOW_LIMIT_PARTIAL' | 'RECIPIENT_WINDOW_LIMIT_FULL' | 'PIKA_TEAM_DAILY_GIFT_LIMIT_EXCEEDED' | 'MARKETING_DAILY_GIFT_LIMIT_EXCEEDED'
  receivedInWindow?: number
  remainingAllowance?: number
  attemptedAmount?: number
  nextReleaseAt?: string | null
  nextReleaseAmount?: number
  limit?: number
  used?: number
  remaining?: number
  // Informational UI refresh след успешен pika_team gift (виж
  // notifyGiftRecipientAndRespond в index.ts) — undefined за нормални
  // sender-и, не се показва нищо в UI.
  pikaTeamDailyGiftLimitStatus?: { limit: number; used: number; remaining: number }
  // Mirror на pikaTeamDailyGiftLimitStatus по-горе, но за role==='marketing' (отделен pool).
  marketingDailyGiftLimitStatus?: { limit: number; used: number; remaining: number }
}

type DailyMissionsApiResponse = {
  ok: boolean
  missions?: PlayerMissionProgressSnapshot[]
  unclaimedCount?: number
  date?: string
  rewardYellowCoins?: number
  message?: string
}

type AdminMissionsApiResponse = {
  ok: boolean
  activeMissions?: MissionTemplateSnapshot[]
  stagedMissions?: MissionTemplateSnapshot[]
  mission?: MissionTemplateSnapshot
  message?: string
}

function getApiBaseUrl(): string {
  // Native (Capacitor) билд: страницата се сервира от самото приложение, затова API адресът е абсолютен (runtimeConfig).
  const nativeServerOrigin = getNativeServerOrigin()
  if (nativeServerOrigin !== null) return nativeServerOrigin

  const hostname = window.location.hostname
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    const protocol = window.location.protocol === 'https:' ? 'https:' : 'http:'
    return `${protocol}//${hostname}:3001`
  }
  return ''
}

async function readAuthResponse(response: Response): Promise<AuthResponse> {
  try {
    return (await response.json()) as AuthResponse
  } catch {
    return {
      ok: false,
      message: 'Невалиден отговор от сървъра.',
    }
  }
}

function startSupportUnreadPolling(): void {
  if (supportUnreadIntervalId !== null) return
  supportUnreadIntervalId = setInterval(() => {
    if (currentAuthSession !== null && !activeRoom.hasActiveRoom()) {
      lobby.refreshSupportUnread()
    }
  }, 30_000)
}

function stopSupportUnreadPolling(): void {
  if (supportUnreadIntervalId === null) return
  clearInterval(supportUnreadIntervalId)
  supportUnreadIntervalId = null
}

/**
 * Излизане или смяна на профила (`nextProfileId` — новият профил или null): прозорецът „Върни се“, следената сесия на мача и отвореното поле на предишния профил отпадат — нищо за активен мач не се
 * пренася към следващия. Първото свързване на профила (нищо не е било следено за друг профил) не изчиства нищо: фактът от студен старт е за същия профил.
 */
function resetDominoForProfileChange(nextProfileId: string | null): void {
  const previous = dominoSyncedProfileId
  dominoSyncedProfileId = nextProfileId
  if (previous === null && nextProfileId !== null) return
  dominoMandatoryRef?.clear()
  dominoRecoveryRef?.forget()
  // Още неизпълнени действия на предишния профил (чакат зареждането на екрана) не се изпълняват, дори вносът да завърши по-късно.
  dominoScreenRunnerRef?.invalidate()
  try { dominoMatchScreenRef?.close() } catch { /* полето никога не спира смяната на профила */ }
}

function syncLobbyWithAuthSession(): void {
  if (currentAuthSession === null) {
    lobby.setFriendships(null)
    lobby.setChatConversations([])
    lobby.clearTopicsDirectoryMetadata()
    // Сървърният факт за активен мач е за предишния профил и не се пренася към следващия влязъл.
    resetDominoForProfileChange(null)
    return
  }

  // Друг профил в същия таб (без излизане между тях): нищо за мача на предишния не остава. Същият профил — само показва отложения прозорец „Върни се“ (студен старт: фактът е пристигнал преди сесията).
  if (dominoSyncedProfileId !== currentAuthSession.profile.profileId) resetDominoForProfileChange(currentAuthSession.profile.profileId)
  dominoMandatoryRef?.sync()

  saveSessionCache(currentAuthSession)
  lobby.setDisplayName(currentAuthSession.profile.displayName)
  lobby.setLocalAvatarUrl(currentAuthSession.profile.avatarUrl)
  // Баланс/ниво на масите на „Домино“ (чакалня, форма „Нова маса“) — само ако се е променил; без заявка.
  lobby.refreshDominoBalance()
}

async function syncLobbyFriendships(): Promise<void> {
  if (currentAuthSession === null) {
    lobby.setFriendships(null)
    return
  }

  const result = await loadFriendships()

  if (result.ok) {
    lobby.setFriendships(result.friendships)
  }
}

// Единствената точка, която реално дърпа /api/chat/conversations и прилага
// резултата в lobby state-а. Изчиства pendingChatRefreshAfterGame при успех,
// независимо кой я е извикал — loadAuthSession() я вика безусловно при всяко
// връщане в лоби; attemptPendingChatRefresh() я вика условно, само докато
// маркерът е активен. Ако едната вече е синхронизирала успешно, другата няма
// какво да върши (маркерът вече е false) — така се избягва дублирана заявка.
async function syncLobbyChatConversations(): Promise<boolean> {
  if (currentAuthSession === null) {
    lobby.setChatConversations([])
    return true
  }

  const result = await loadChatConversations()

  if (result.ok) {
    lobby.setChatConversations(result.conversations)
    clearPendingChatRefresh()
    return true
  }

  return false
}

async function syncLobbyTopicsDirectoryMetadata(): Promise<boolean> {
  if (currentAuthSession === null) {
    lobby.clearTopicsDirectoryMetadata()
    return true
  }

  return lobby.refreshTopicsDirectoryMetadata()
}

// Извиква се на всеки сигурен lifecycle момент (връщане в лоби, PWA resume),
// докато pendingChatRefreshTracker веднъж успее. canAttemptNow е локалната ни
// преценка (не сме в игра, имаме сесия) — самата успешност на заявката пак
// зависи от сървъра (виж коментара в pendingChatRefreshTracker.ts).
async function attemptPendingChatRefresh(): Promise<void> {
  const canAttemptNow = !activeRoom.hasActiveRoom() && currentAuthSession !== null
  await attemptPendingChatRefreshTracker(canAttemptNow, syncLobbyChatConversations)
}

function refreshGameServerConnectionForAuth(): void {
  isRefreshingAuthConnection = true
  clearReconnectTimer()
  client.disconnect('auth_refresh')
  lobby.setConnected(false)

  window.setTimeout(() => {
    if (!isRefreshingAuthConnection) {
      return
    }

    isRefreshingAuthConnection = false
    client.connect()
  }, 80)
}

async function loadAuthSession(): Promise<void> {
  const cached = loadSessionCache()
  if (cached !== null) {
    currentAuthSession = cached
    syncLobbyWithAuthSession()
    void syncLobbyTopicsDirectoryMetadata()
    lobby.refreshDailyRewardsStatus()
    if (!activeRoom.hasActiveRoom() && !_isStandaloneDedicatedPath) {
      lobby.render()
    }
  }

  try {
    const response = await fetch(`${getApiBaseUrl()}/api/auth/me`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = await readAuthResponse(response)
    currentAuthSession = data.ok ? data.session ?? null : null
    isAuthSessionServerConfirmed = true
    if (currentAuthSession !== null) {
      saveSessionCache(currentAuthSession)
    } else {
      clearSessionCache()
    }
    syncLobbyWithAuthSession()
    if (currentAuthSession !== null) {
      lobby.refreshMissionsCount()
      lobby.refreshDailyRewardsStatus()
      lobby.refreshSupportUnread()
      startSupportUnreadPolling()
      // „Празнични оферти“: без изкуствено забавяне и без HTTP заявка — офертата идва по WebSocket със самото
      // свързване. Ако е пристигнала преди потвърждението на сесията, се прилага сега (контролерът проверява,
      // че е лоби, не е игра и няма друг popup).
      lobby.flushBufferedShopBannerPush()
    } else {
      lobby.refreshDailyRewardsStatus()
      stopSupportUnreadPolling()
      stopMonitoringPolling()
      stopAdminInfoAccessPolling()
    }
    await syncLobbyFriendships()
    await syncLobbyChatConversations()
    await syncLobbyTopicsDirectoryMetadata()
    if (!activeRoom.hasActiveRoom() && !_isStandaloneDedicatedPath) {
      lobby.render()
    }
  } catch {
    if (currentAuthSession === null) currentAuthSession = null
  }
}

/**
 * Общ "нова автентикирана сесия е готова" side-effect chain — извиква се и
 * от успешен login, и от успешна email-verification (production report-а
 * "PENDING REGISTRATION"/"VERIFY ENDPOINT") — register() вече НЕ произвежда
 * сесия директно, само verify-registration-email() го прави.
 */
async function applyNewAuthSession(session: AuthSession, isNewRegistration: boolean): Promise<void> {
  currentAuthSession = session
  isAuthSessionServerConfirmed = true
  saveSessionCache(currentAuthSession)
  // Маркерът е module-level state, не е обвързан с конкретен профил — нова
  // сесия не трябва да наследи "pending" от преди (напр. предишен профил в
  // същия таб/PWA runtime, или guest сесия).
  clearPendingChatRefresh()
  syncLobbyWithAuthSession()
  lobby.clearTopicsDirectoryMetadata()
  lobby.resetToLobby()
  lobby.refreshDailyRewardsStatus()
  lobby.refreshSupportUnread()
  startSupportUnreadPolling()
  await syncLobbyFriendships()
  await syncLobbyChatConversations()
  await syncLobbyTopicsDirectoryMetadata()
  refreshGameServerConnectionForAuth()
  // Meta CompleteRegistration — само за реално завършена (верифицирана)
  // регистрация, никога login. eventId е стабилен спрямо accountId (веднъж
  // заделен от сървъра при успешен verify), не случаен UUID — идемпотентен
  // дори при бъдещо CAPI.
  if (isNewRegistration) {
    trackCompleteRegistration(`complete-registration-${session.account.accountId}`)
  }
}

async function submitLoginRequest(
  email: string,
  password: string,
  rememberMe: boolean,
): Promise<{
  errorText: string | null
  bannedInfo?: { bannedUntil: string; reason: string; remainingDays: number } | null
  /** Активен account НЯМА за този email, но unexpired pending registration + правилна парола -> клиентът автоматично отваря verification popup-а (spec §"ЗАТВАРЯ САЙТА ПРЕДИ КОДА"). */
  verificationRequired?: { pendingRegistrationId: string; maskedEmail: string } | null
  /** Етап 4H — показан е ограниченият екран за чакащо изтриване (без сесия). */
  pendingDeletionPromptShown?: boolean
}> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email, password, rememberMe }),
    })
    const data = await readAuthResponse(response)

    if (!response.ok || !data.ok || !data.session) {
      // Структуриран PROFILE_BANNED отговор (spec §5A).
      if (data.code === 'PROFILE_BANNED' && data.bannedUntil && data.reason && typeof data.remainingDays === 'number') {
        return {
          errorText: data.message ?? 'Профилът е баннат.',
          bannedInfo: { bannedUntil: data.bannedUntil, reason: data.reason, remainingDays: data.remainingDays },
        }
      }
      if (data.code === 'EMAIL_VERIFICATION_REQUIRED' && data.pendingRegistrationId && data.maskedEmail) {
        return {
          errorText: null,
          verificationRequired: { pendingRegistrationId: data.pendingRegistrationId, maskedEmail: data.maskedEmail },
        }
      }
      // Етап 4H — активна заявка за самоизтриване (вкл. след "Забравена
      // парола"): ограниченият екран с изричен избор, без нормален вход.
      if (data.code === 'PROFILE_PENDING_DELETION') {
        showPendingDeletionPrompt(data, {
          cancelRequest: (restoreToken) => postPendingDeletionAction('cancel', restoreToken),
          keepRequest: (restoreToken) => postPendingDeletionAction('keep', restoreToken),
          onGoToLogin: () => lobby.openAuthModal('login'),
        })
        return { errorText: null, pendingDeletionPromptShown: true }
      }
      return { errorText: data.message ?? 'Заявката не беше успешна.' }
    }

    await applyNewAuthSession(data.session, false)
    if (typeof data.profileDeletionAutoCancellationNotice === 'string') {
      showAutoCancelledDeletionNotice(data.profileDeletionAutoCancellationNotice)
    }
    return { errorText: null }
  } catch {
    return { errorText: 'Няма връзка със сървъра за профили.' }
  }
}

async function postPendingDeletionAction(action: 'cancel' | 'keep', restoreToken: string): Promise<PendingDeletionActionResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/account/deletion-request/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ restoreToken }),
    })
    const data = (await response.json().catch(() => null)) as { ok?: boolean; code?: string; message?: string; state?: string } | null
    if (response.ok && data?.ok === true) {
      // Етап 4J1 — "cancelled" само при окончателна отмяна; всичко друго е междинно.
      return { ok: true, state: data.state === 'cancelled' ? 'cancelled' : 'pending_confirmation', message: data.message ?? null }
    }
    return { ok: false, code: data?.code ?? null, message: data?.message ?? null }
  } catch {
    return { ok: false, code: null, message: null }
  }
}

/** Самоизтриване (Етап 4I) — съществуващият API; сървърът проверява сесията, паролата и всички правила. */
async function postSelfDeletionRequest(password: string): Promise<SelfDeletionSubmitResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/account/deletion-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        password,
        confirm: true,
        ...(currentAuthSession?.profile.profileId ? { profileId: currentAuthSession.profile.profileId } : {}),
      }),
    })
    const data = (await response.json().catch(() => null)) as {
      ok?: boolean
      code?: string
      message?: string
      scheduledFor?: string
      gracePeriodDays?: number
    } | null
    if (response.ok && data?.ok === true) {
      return {
        ok: true,
        scheduledFor: typeof data.scheduledFor === 'string' ? data.scheduledFor : null,
        gracePeriodDays: typeof data.gracePeriodDays === 'number' ? data.gracePeriodDays : null,
      }
    }
    return { ok: false, code: data?.code ?? (response.status === 401 && !data?.code ? 'NOT_AUTHENTICATED' : null), message: data?.message ?? null }
  } catch {
    return { ok: false, code: null, message: null }
  }
}

function openSelfDeletionDialog(): void {
  if (currentAuthSession === null || currentAuthSession.profileSelfDeletionAvailable !== true) return
  showSelfDeletionDialog({
    submit: postSelfDeletionRequest,
    onSubmitStart: () => { isSelfDeletionExitPending = true },
    onSubmitFailed: () => { isSelfDeletionExitPending = false },
    onAccepted: () => {
      // Сървърът вече е отнел сесиите и затваря socket-ите; тук само
      // изчистваме локалното състояние (идемпотентно спрямо
      // session_deletion_requested, ако WS съобщението е пристигнало първо).
      if (currentAuthSession !== null) performLocalLogoutAfterBanOrDelete()
    },
    // Чисто презареждане без запис в историята — "Назад" не може да върне
    // стар екран с достъп.
    onAcceptedClose: () => { window.location.replace('/lobby') },
  })
}

/** Етап 4J — "Заявки за изтриване": само четене; правата и лимитът са на сървъра. */
async function fetchAdminProfileDeletions(filters: AdminProfileDeletionFilters): Promise<{ ok: true; rows: AdminProfileDeletionRow[]; limit: number } | { ok: false; message: string }> {
  try {
    const query = new URLSearchParams()
    if (filters.kind !== '') query.set('kind', filters.kind)
    if (filters.category !== '') query.set('category', filters.category)
    const suffix = query.toString() === '' ? '' : `?${query.toString()}`
    const response = await fetch(`${getApiBaseUrl()}/api/admin/profile-deletions${suffix}`, { credentials: 'include', cache: 'no-store' })
    const data = (await response.json().catch(() => null)) as { ok?: boolean; rows?: AdminProfileDeletionRow[]; limit?: number; message?: string } | null
    if (response.ok && data?.ok === true && Array.isArray(data.rows)) {
      return { ok: true, rows: data.rows, limit: typeof data.limit === 'number' ? data.limit : data.rows.length }
    }
    return { ok: false, message: data?.message ?? 'Списъкът не може да бъде зареден.' }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function postAdminProfileDeletionCancel(requestId: string, reason: string): Promise<{ ok: true; state: 'cancelled' | 'pending_confirmation' } | { ok: false; code: string | null; message: string }> {
  // Вика се само от вече отворения панел — модулът му е зареден (кеширан).
  let describeAdminProfileDeletionCancelError: (code: string | null, message: string | null) => string
  try {
    ({ describeAdminProfileDeletionCancelError } = await loadAdminProfileDeletionsPanelModule())
  } catch {
    return { ok: false, code: null, message: 'Няма връзка със сървъра.' }
  }
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/profile-deletions/${encodeURIComponent(requestId)}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ reason }),
    })
    const data = (await response.json().catch(() => null)) as { ok?: boolean; code?: string; message?: string; state?: string } | null
    if (response.ok && data?.ok === true) return { ok: true, state: data.state === 'cancelled' ? 'cancelled' : 'pending_confirmation' }
    const code = typeof data?.code === 'string' ? data.code : null
    return { ok: false, code, message: describeAdminProfileDeletionCancelError(code, data?.message ?? null) }
  } catch {
    return { ok: false, code: null, message: describeAdminProfileDeletionCancelError(null, null) }
  }
}

// ─── Lazy прозорци (bundle оптимизация, Етап 1) ───────────────────────────
// Прозорците по-долу са отделни chunks (dynamic import), а не част от
// основния bundle. Общи правила:
//  - едно зареждане на прозорец наведнъж — повторни натискания, докато chunk-ът
//    се зарежда, се игнорират (без двойно отваряне);
//  - след зареждане прозорецът се показва само ако потребителят е още в същия
//    контекст (същият профил, същият екран, без влизане/излизане от игра);
//  - неуспешно зареждане -> кратко неблокиращо съобщение; следващо натискане
//    опитва отново. Веднъж зареден, модулът е кеширан от браузъра и
//    отварянето е практически синхронно, както преди.

const loadAdminProfileDeletionsPanelModule = () => import('./app/adminProfileDeletions/showAdminProfileDeletionsPanel')
const loadAdminProfileCustomizationPanelModule = () => import('./app/adminProfileCustomization/showAdminProfileCustomizationPanel')
const loadProfileCustomizationWindowModule = () => import('./app/profileCustomization/showProfileCustomizationWindow')

type LazyPopupOpenContext = {
  profileId: string | null
  screen: string | null
  activeGame: 'belot' | 'ludo' | 'svara' | null
}

function captureLazyPopupOpenContext(): LazyPopupOpenContext {
  let activeGame: LazyPopupOpenContext['activeGame'] = null
  if (activeRoom.hasActiveRoom()) activeGame = 'belot'
  else if (lobby?.hasActiveLudoMatch()) activeGame = 'ludo'
  else if (lobby?.hasActiveSvaraGameView()) activeGame = 'svara'
  return {
    profileId: currentAuthSession?.profile.profileId ?? null,
    screen: lobby?.getCurrentScreen() ?? null,
    activeGame,
  }
}

function isSameLazyPopupOpenContext(a: LazyPopupOpenContext, b: LazyPopupOpenContext): boolean {
  return a.profileId === b.profileId && a.screen === b.screen && a.activeGame === b.activeGame
}

const LAZY_POPUP_STATUS_HOST_ID = 'lazy-popup-load-status'
const LAZY_POPUP_LOADING_DELAY_MS = 350
const LAZY_POPUP_ERROR_VISIBLE_MS = 5_000
const LAZY_POPUP_LOAD_ERROR_TEXT = 'Прозорецът не можа да се зареди. Проверете връзката и опитайте отново.'
let lazyPopupStatusHideTimer: number | null = null

/** Неблокиращо съобщение (pointer-events:none) — не покрива и не спира интерфейса. */
function showLazyPopupStatus(kind: 'loading' | 'error', text: string): void {
  hideLazyPopupStatus()
  const host = document.createElement('div')
  host.id = LAZY_POPUP_STATUS_HOST_ID
  host.setAttribute('data-lazy-popup-status', kind)
  host.setAttribute('role', kind === 'error' ? 'alert' : 'status')
  host.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite')
  host.style.cssText = 'position:fixed;left:50%;bottom:calc(24px + env(safe-area-inset-bottom, 0px));transform:translateX(-50%);z-index:210001;max-width:min(92vw,420px);box-sizing:border-box;padding:12px 16px;border-radius:8px;border:1px solid rgba(212,165,32,0.55);background:rgba(17,17,17,0.96);color:#f8fafc;font:600 14px/1.45 Arial,Helvetica,sans-serif;text-align:center;box-shadow:0 12px 32px rgba(0,0,0,0.4);pointer-events:none;'
  host.textContent = text
  document.body.appendChild(host)
  if (kind === 'error') {
    lazyPopupStatusHideTimer = window.setTimeout(hideLazyPopupStatus, LAZY_POPUP_ERROR_VISIBLE_MS)
  }
}

function hideLazyPopupStatus(kind?: 'loading'): void {
  const host = document.getElementById(LAZY_POPUP_STATUS_HOST_ID)
  if (kind !== undefined && host?.getAttribute('data-lazy-popup-status') !== kind) return
  if (lazyPopupStatusHideTimer !== null) {
    window.clearTimeout(lazyPopupStatusHideTimer)
    lazyPopupStatusHideTimer = null
  }
  host?.remove()
}

const lazyPopupLoadsInFlight = new Set<string>()

function openLazyPopup<TModule>(key: string, load: () => Promise<TModule>, show: (module: TModule) => void): void {
  if (lazyPopupLoadsInFlight.has(key)) return
  const context = captureLazyPopupOpenContext()
  lazyPopupLoadsInFlight.add(key)
  const loadingTimer = window.setTimeout(() => showLazyPopupStatus('loading', 'Зареждане…'), LAZY_POPUP_LOADING_DELAY_MS)
  void (async () => {
    let module: TModule
    try {
      module = await load()
    } catch {
      if (isSameLazyPopupOpenContext(context, captureLazyPopupOpenContext())) {
        showLazyPopupStatus('error', LAZY_POPUP_LOAD_ERROR_TEXT)
      }
      return
    } finally {
      window.clearTimeout(loadingTimer)
      hideLazyPopupStatus('loading')
      lazyPopupLoadsInFlight.delete(key)
    }
    if (!isSameLazyPopupOpenContext(context, captureLazyPopupOpenContext())) return
    show(module)
  })()
}

function openAdminProfileDeletionsPanel(): void {
  // Само UI предпазител — сървърът проверява ролята при всяка заявка.
  if (currentAuthSession?.account.role !== 'admin') return
  openLazyPopup('admin-profile-deletions', loadAdminProfileDeletionsPanelModule, (module) => {
    if (currentAuthSession?.account.role !== 'admin') return
    module.showAdminProfileDeletionsPanel({ fetchList: fetchAdminProfileDeletions, cancelRequest: postAdminProfileDeletionCancel })
  })
}

/**
 * "Персонализация" (Етап 2) — прозорецът от собствения профил. Показва се
 * само при session.profileCustomizationAvailable (feature flag); всичко
 * останало (цени, покупка, активиране) е на сървъра. Тема: светлата мобилна
 * на телефон, тъмната на десктоп.
 */
function openProfileCustomizationWindow(stripeReturn: ProfileCustomizationWindowDeps['stripeReturn'] = null): void {
  if (currentAuthSession === null || currentAuthSession.profileCustomizationAvailable !== true) return
  openLazyPopup('profile-customization-window', loadProfileCustomizationWindowModule, (module) => {
    // Сесията/флагът се проверяват пак — може да са се сменили, докато chunk-ът се зарежда.
    if (currentAuthSession === null || currentAuthSession.profileCustomizationAvailable !== true) return
    const ownProfileId = currentAuthSession.profile.profileId
    module.showProfileCustomizationWindow({
      getApiBaseUrl,
      displayName: currentAuthSession.profile.displayName,
      theme: isLobbyMobileLightFrameActive() ? 'light' : 'dark',
      nameHighlightRole: currentAuthSession.account.role,
      stripeReturn,
      navigateToCheckout: (url) => { window.location.assign(url) },
      // Пълен admin в собствения профил: И "Плати" (реален Stripe), И "Приложи
      // безплатно (Админ)". Сървърът проверява ролята при всяка заявка.
      adminGrant: currentAuthSession.account.role === 'admin' && ownProfileId !== null
        ? { targetProfileId: ownProfileId, isSelf: true }
        : null,
    })
  })
}

/** Пълен admin в ЧУЖД профил: "Персонализация" -> само безплатно предоставяне (без Stripe). */
function openAdminProfileCustomizationGrantWindow(targetProfileId: string): void {
  // Само UI предпазител — сървърът проверява ролята при всяка заявка.
  if (currentAuthSession?.account.role !== 'admin') return
  if (targetProfileId === currentAuthSession.profile.profileId) {
    openProfileCustomizationWindow()
    return
  }
  // Същият ключ като собствения прозорец — един и същ DOM host.
  openLazyPopup('profile-customization-window', loadProfileCustomizationWindowModule, (module) => {
    if (currentAuthSession?.account.role !== 'admin') return
    module.showProfileCustomizationWindow({
      getApiBaseUrl,
      // Никът и ролята на получателя идват от сървъра (target в snapshot-а).
      displayName: '',
      theme: isLobbyMobileLightFrameActive() ? 'light' : 'dark',
      nameHighlightRole: null,
      stripeReturn: null,
      navigateToCheckout: () => { /* в административен режим няма плащане */ },
      adminGrant: { targetProfileId, isSelf: false },
    })
  })
}

/**
 * Персонализация (Етап 3) — попъп след връщане от Stripe. Само session id-то
 * идва от URL-а; статусът/сумата/артикулът се проверяват на сървъра. Тема:
 * активният интерфейс. null = отказано плащане.
 */
function openProfileCustomizationPurchasePopup(checkoutSessionId: string | null): void {
  if (currentAuthSession === null) return
  showProfileCustomizationPurchasePopup({
    getApiBaseUrl,
    checkoutSessionId,
    displayName: currentAuthSession.profile.displayName,
    nameHighlightRole: currentAuthSession.account.role,
    theme: isLobbyMobileLightFrameActive() ? 'light' : 'dark',
  })
}

/** "Персонализация" (Етап 1) — само пълен admin; правата са на сървъра (не зависят от feature flag-а). */
function openAdminProfileCustomizationPanel(): void {
  // Само UI предпазител — сървърът проверява ролята при всяка заявка.
  if (currentAuthSession?.account.role !== 'admin') return
  openLazyPopup('admin-profile-customization', loadAdminProfileCustomizationPanelModule, (module) => {
    if (currentAuthSession?.account.role !== 'admin') return
    module.showAdminProfileCustomizationPanel({ getApiBaseUrl })
  })
}

/**
 * „Гласови разговори“ (гласов чат, Етап 6) — само пълен admin; правата са на
 * сървъра. Отделен chunk (dynamic import) — не увеличава главния bundle.
 */
function openAdminVoiceChatPanel(): void {
  if (currentAuthSession?.account.role !== 'admin') return
  void import('./app/adminVoiceChat/showAdminVoiceChatPanel')
    .then((module) => module.showAdminVoiceChatPanel({ getApiBaseUrl }))
    .catch(() => {})
}

/**
 * „Забрани за съвместна игра“ (Етап 5) — само пълен admin; правата са на
 * сървъра. Отделен chunk (dynamic import) — не увеличава главния bundle.
 */
function openAdminCoPlayRestrictionsPanel(): void {
  if (currentAuthSession?.account.role !== 'admin') return
  void import('./app/adminCoPlayRestrictions/showAdminCoPlayRestrictionsPanel')
    .then((module) => module.showAdminCoPlayRestrictionsPanel({ getApiBaseUrl }))
    .catch(() => {})
}

/**
 * „Празнични оферти“ (Етап 3) — само пълен admin; правата са на сървъра
 * (/api/admin/shop-promotions). Отделен chunk (dynamic import) — не увеличава
 * главния bundle. Работи и при изключен SHOP_PROMOTIONS_ENABLED (само четене и спиране).
 */
function openAdminShopPromotionsPanel(): void {
  if (currentAuthSession?.account.role !== 'admin') return
  void import('./app/adminShopPromotions/showAdminShopPromotionsPanel')
    .then((module) => module.showAdminShopPromotionsPanel({ getApiBaseUrl }))
    .catch(() => {})
}

async function submitRegisterRequest(body: Record<string, string>): Promise<{
  errorText: string | null
  pending?: { pendingRegistrationId: string; maskedEmail: string; expiresAt: string; deliveryWarning?: string } | null
}> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(body),
    })
    const data = await readAuthResponse(response)

    // Direct mode success (registration_verification_mode='direct',
    // server-authoritative — виж task-а §9/§10). Frontend НЕ избира/знае
    // mode-а предварително, реагира само на response shape-а: session
    // присъства -> регистрацията е завършена ВЕДНАГА, mirror на
    // submitLoginRequest()'s success клон точно над тук — applyNewAuthSession()
    // тук, caller-ът (createLobbyFlowController.ts's submitRegister())
    // просто re-reads options.getAuthSession() след errorText===null &&
    // !pending, СЪЩИЯТ established pattern, никакъв нов "session" field в
    // return contract-а. pendingRegistrationId никога не присъства
    // едновременно с session в реален response.
    if (response.ok && data.ok && data.session) {
      await applyNewAuthSession(data.session, true)
      return { errorText: null }
    }

    // pendingRegistrationId/maskedEmail/expiresAt присъстват и на 503
    // EMAIL_DELIVERY_FAILED (hardening pass §4) — pending редът Е реален
    // (само доставката е провалила), затова НЕ третираме това като hard
    // failure: отваряме verification popup-а директно, с ясно
    // предупреждение + resend опция, вместо клиентът да остане в
    // "регистрацията никога не е започнала" състояние.
    if (data.pendingRegistrationId && data.maskedEmail && data.expiresAt) {
      return {
        errorText: null,
        pending: {
          pendingRegistrationId: data.pendingRegistrationId,
          maskedEmail: data.maskedEmail,
          expiresAt: data.expiresAt,
          deliveryWarning: data.code === 'EMAIL_DELIVERY_FAILED' ? (data.message ?? 'Не успяхме да изпратим кода. Опитайте отново след малко.') : undefined,
        },
      }
    }

    return { errorText: data.message ?? 'Заявката не беше успешна.' }
  } catch {
    return { errorText: 'Няма връзка със сървъра за профили.' }
  }
}

async function submitVerifyRegistrationEmailRequest(
  pendingRegistrationId: string,
  code: string,
  rememberMe: boolean,
): Promise<{ errorText: string | null; attemptsRemaining?: number; code?: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/auth/verify-registration-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ pendingRegistrationId, code, rememberMe }),
    })
    const data = await readAuthResponse(response)

    if (!response.ok || !data.ok || !data.session) {
      return { errorText: data.message ?? 'Заявката не беше успешна.', attemptsRemaining: data.attemptsRemaining, code: data.code }
    }

    await applyNewAuthSession(data.session, true)
    return { errorText: null }
  } catch {
    return { errorText: 'Няма връзка със сървъра за профили.' }
  }
}

async function submitResendRegistrationCodeRequest(
  pendingRegistrationId: string,
): Promise<{ errorText: string | null; maskedEmail?: string; expiresAt?: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/auth/resend-registration-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ pendingRegistrationId }),
    })
    const data = await readAuthResponse(response)

    if (!response.ok || !data.ok || !data.maskedEmail || !data.expiresAt) {
      return { errorText: data.message ?? 'Заявката не беше успешна.' }
    }

    return { errorText: null, maskedEmail: data.maskedEmail, expiresAt: data.expiresAt }
  } catch {
    return { errorText: 'Няма връзка със сървъра за профили.' }
  }
}

/** Display-name-taken recovery (hardening pass §1) — сменя display_name-а на pending registration-а без нов email/парола/код/24 часа. */
async function submitUpdatePendingRegistrationDisplayNameRequest(
  pendingRegistrationId: string,
  displayName: string,
): Promise<{ errorText: string | null; maskedEmail?: string; expiresAt?: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/auth/update-pending-registration-display-name`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ pendingRegistrationId, displayName }),
    })
    const data = await readAuthResponse(response)

    if (!response.ok || !data.ok) {
      return { errorText: data.message ?? 'Заявката не беше успешна.' }
    }

    return { errorText: null, maskedEmail: data.maskedEmail, expiresAt: data.expiresAt }
  } catch {
    return { errorText: 'Няма връзка със сървъра за профили.' }
  }
}

/** "Смени имейла" recovery (hardening pass §3) — best-effort explicit cancel на стар (вероятно typo-нат) pending registration. Fire-and-forget от UI перспектива — грешки тук никога не бива да пречат на потребителя да продължи. */
async function submitCancelPendingRegistrationRequest(pendingRegistrationId: string): Promise<void> {
  try {
    await fetch(`${getApiBaseUrl()}/api/auth/cancel-pending-registration`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ pendingRegistrationId }),
    })
  } catch {
    // best-effort — мълчаливо игнорираме network грешки тук
  }
}

async function submitLogout(): Promise<void> {
  try {
    await fetch(`${getApiBaseUrl()}/api/auth/logout`, {
      method: 'POST',
      credentials: 'include',
    })
  } catch {
    // ignore network errors — proceed with local logout
  }
  currentAuthSession = null
  clearSessionCache()
  clearPendingChatRefresh()
  stopSupportUnreadPolling()
  stopMonitoringPolling()
  stopAdminInfoAccessPolling()
  syncLobbyWithAuthSession()
  lobby.resetToLobby()
  lobby.refreshDailyRewardsStatus()
}

/**
 * Локален logout БЕЗ /api/auth/logout round-trip (spec §5B) — сървърът вече
 * знае за bana/delete-а (той самият е причината socket-ът да получи
 * 'session_banned'/'session_deleted'), затова допълнителна logout заявка би
 * била просто излишен network round-trip. Reuse-ва СЪЩОТО local cleanup като
 * submitLogout, само без fetch-а.
 */
function performLocalLogoutAfterBanOrDelete(): void {
  currentAuthSession = null
  clearSessionCache()
  clearPendingChatRefresh()
  stopSupportUnreadPolling()
  stopMonitoringPolling()
  stopAdminInfoAccessPolling()
  syncLobbyWithAuthSession()
  lobby.resetToLobby()
  lobby.refreshDailyRewardsStatus()
}

async function loadPlayersDirectory(
  page: number,
  snapshotToken: string | null,
): Promise<
  | {
      ok: true
      players: PlayerPublicProfileSnapshot[]
      page: number
      pageSize: number
      totalCount: number
      totalPages: number
      snapshot: string
      snapshotReset: boolean
    }
  | { ok: false; message: string }
> {
  try {
    const params = new URLSearchParams({ page: String(page) })
    if (snapshotToken) params.set('snapshot', snapshotToken)

    const response = await fetch(`${getApiBaseUrl()}/api/players?${params.toString()}`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as PlayersResponse

    if (
      !response.ok ||
      !data.ok ||
      !Array.isArray(data.players) ||
      typeof data.page !== 'number' ||
      typeof data.pageSize !== 'number' ||
      typeof data.totalCount !== 'number' ||
      typeof data.totalPages !== 'number' ||
      typeof data.snapshot !== 'string'
    ) {
      return {
        ok: false,
        message: data.message ?? 'Списъкът с играчи не беше зареден.',
      }
    }

    return {
      ok: true,
      players: data.players,
      page: data.page,
      pageSize: data.pageSize,
      totalCount: data.totalCount,
      totalPages: data.totalPages,
      snapshot: data.snapshot,
      snapshotReset: data.snapshotReset === true,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за играчи.',
    }
  }
}

async function searchPlayersDirectory(
  query: string,
  signal: AbortSignal,
): Promise<
  | { ok: true; players: PlayerPublicProfileSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/players/search?q=${encodeURIComponent(query)}`,
      {
        method: 'GET',
        credentials: 'include',
        signal,
      },
    )
    const data = (await response.json()) as PlayersResponse

    if (!response.ok || !data.ok || !Array.isArray(data.players)) {
      return { ok: false, message: data.message ?? 'Търсенето не беше успешно.' }
    }

    return { ok: true, players: data.players }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error
    }
    return { ok: false, message: 'Няма връзка със сървъра за играчи.' }
  }
}

async function loadGuestTrialStatus(): Promise<
  | { ok: true; gamesUsed: number; remaining: number; maxGames: number; stake: number }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/guest/trial-status`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as {
      ok: boolean
      gamesUsed?: number
      remaining?: number
      maxGames?: number
      stake?: number
      message?: string
    }

    if (!response.ok || !data.ok || data.remaining === undefined) {
      return {
        ok: false,
        message: data.message ?? 'Пробният статус не беше зареден.',
      }
    }

    guestCookieEnsuredAt = Date.now()
    return {
      ok: true,
      gamesUsed: data.gamesUsed ?? 0,
      remaining: data.remaining,
      maxGames: data.maxGames ?? 3,
      stake: data.stake ?? 5000,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра.',
    }
  }
}

async function loadLeaderboards(): Promise<
  | { ok: true; leaderboards: LeaderboardsSnapshot }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/leaderboards`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as LeaderboardsResponse

    if (!response.ok || !data.ok || !data.leaderboards) {
      return {
        ok: false,
        message: data.message ?? 'Класациите не бяха заредени.',
      }
    }

    return {
      ok: true,
      leaderboards: data.leaderboards,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за класации.',
    }
  }
}

async function loadShopPackages(): Promise<
  | { ok: true; packages: CoinPackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/shop/packages`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as CoinPackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Магазинът не беше зареден.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за магазина.',
    }
  }
}

// checkoutSessionId (само при polling след Stripe redirect) — сървърът добавя
// и собствена покупка по тази сесия, дори да е скрита от историята (напр.
// остаряла поръчка, платена по още отворена стара сесия).
function withCheckoutSessionQuery(path: string, checkoutSessionId?: string): string {
  return checkoutSessionId
    ? `${path}?checkoutSessionId=${encodeURIComponent(checkoutSessionId)}`
    : path
}

async function loadShopPurchases(checkoutSessionId?: string): Promise<
  | { ok: true; purchases: CoinPurchaseSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}${withCheckoutSessionQuery('/api/shop/purchases', checkoutSessionId)}`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as CoinPurchasesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.purchases)) {
      return {
        ok: false,
        message: data.message ?? 'Историята на покупки не беше заредена.',
      }
    }

    return {
      ok: true,
      purchases: data.purchases,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за покупки.',
    }
  }
}

// „Празнични оферти“ (Етап 4): отказът на платежен маршрут носи код (price_changed,
// preview_mode, offer_unavailable, checkout_session_not_recorded) и — при price_changed —
// сумата, която сървърът би таксувал сега. Контролерът решава какво да покаже/обнови.
function readShopPurchaseFailure(data: unknown, fallbackMessage: string): ShopPurchaseStartFailure {
  const record = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {}
  const message = typeof record.message === 'string' && record.message.length > 0 ? record.message : fallbackMessage
  const code = parsePurchaseFailureCode(record.code)
  const current = typeof record.currentPriceCents === 'number' && Number.isFinite(record.currentPriceCents) ? record.currentPriceCents : undefined
  return {
    ok: false,
    message,
    ...(code === undefined ? {} : { code }),
    ...(current === undefined ? {} : { currentPriceCents: current }),
  }
}

// expectedPriceCents = ТОЧНО показаната на потребителя цена (потвърждение, не цена):
// сървърът винаги определя цената сам и връща 409 price_changed при разминаване.
function buildCheckoutRequestBody(
  packageId: string,
  recipientProfileId: string | null | undefined,
  expectedPriceCents: number | null | undefined,
): Record<string, unknown> {
  const body: Record<string, unknown> = { packageId }
  if (recipientProfileId) body.recipientProfileId = recipientProfileId
  if (typeof expectedPriceCents === 'number' && Number.isSafeInteger(expectedPriceCents) && expectedPriceCents >= 0) {
    body.expectedPriceCents = expectedPriceCents
  }
  return body
}

// ─── Google Play Billing (Android, Етап 2): ОБЩА ТОЧКА за native checkout ─────────────────────────────
// Вика се от стартерите САМО при IS_NATIVE_APP (в уеб билда клоновете се изрязват; Stripe пътят е непроменен).
// Клиентът не начислява нищо: prepare → native покупка → verify (сървърът пита Google Play и начислява).
// Подаряване, оферти и персонализация не са налични в мобилната версия (отложени).
let nativeBillingInstance: ReturnType<typeof createNativeBilling> | null = null
function getNativeBilling(): ReturnType<typeof createNativeBilling> {
  if (nativeBillingInstance === null) {
    nativeBillingInstance = createNativeBilling({ bridge: getNativeBridge(), fetchImpl: (...args) => fetch(...args), apiBase: getApiBaseUrl() })
  }
  return nativeBillingInstance
}

async function presentNativePlayPurchase(outcome: Extract<NativeCheckoutOutcome, { ok: true }>): Promise<void> {
  if (outcome.status !== 'credited') return // pending → само съобщение; already_credited → нищо ново за показване
  await loadAuthSession() // баланс и VIP статус идват от сървъра
  if (outcome.kind === 'coin') {
    showStripeCoinRewardOverlay(outcome.yellowCoinsAmount, () => {
      lobby.maybeShowCampaignRewardCongratulations()
    })
    return
  }
  const sessionId = `play:${outcome.playPurchaseId}`
  if (outcome.kind === 'bundle') {
    const result = await loadBundlePurchases(sessionId)
    const purchase = result.ok ? result.purchases.find((p) => p.providerCheckoutSessionId === sessionId) : undefined
    if (purchase !== undefined) showBundlePurchaseSuccessMessage(purchase)
    return
  }
  const vipResult = await loadVipPurchases()
  const vipPurchase = vipResult.ok ? vipResult.purchases.find((p) => p.providerCheckoutSessionId === sessionId) : undefined
  if (vipPurchase !== undefined) await showVipPurchaseSuccessMessage(vipPurchase)
}

async function startNativePlayPurchase(
  kind: NativePurchaseKind,
  packageId: string,
  recipientProfileId?: string | null,
): Promise<{ ok: true; message: string; purchases: CoinPurchaseSnapshot[] } | ShopPurchaseStartFailure> {
  if (recipientProfileId) return { ok: false, message: NATIVE_GIFT_UNAVAILABLE_MESSAGE }
  const outcome = await getNativeBilling().checkout({ kind, packageId })
  if (!outcome.ok) return { ok: false, message: outcome.message }
  await presentNativePlayPurchase(outcome)
  const purchasesResult = kind === 'coin' ? await loadShopPurchases() : null
  return { ok: true, message: outcome.message, purchases: purchasesResult !== null && purchasesResult.ok ? purchasesResult.purchases : [] }
}

// При старт (и след вход) довършва прекъснати Google Play покупки; сървърът решава какво да начисли.
async function recoverNativePlayPurchases(): Promise<void> {
  try {
    const summary = await getNativeBilling().recover()
    if (summary.credited > 0) await loadAuthSession()
  } catch {
    // Възстановяването е best-effort; покупките остават непотребени в Google Play и се опитват пак при следващ старт.
  }
}

async function startShopPurchase(
  packageId: string,
  recipientProfileId?: string | null,
  expectedPriceCents?: number | null,
): Promise<
  | { ok: true; purchases: CoinPurchaseSnapshot[]; message: string }
  | ShopPurchaseStartFailure
> {
  if (IS_NATIVE_APP) return startNativePlayPurchase('coin', packageId, recipientProfileId)
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/shop/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      // "Подари авоари" (§25 в брифа) — recipientProfileId се подава САМО в
      // gift mode; сървърът resolve-ва canonical recipient/eligibility,
      // клиентът никога не подава display name/price/coins. expectedPriceCents
      // е само потвърждение на показаната цена.
      body: JSON.stringify(buildCheckoutRequestBody(packageId, recipientProfileId, expectedPriceCents)),
    })
    const data = (await response.json()) as CoinCheckoutResponse

    if (!response.ok || !data.ok) {
      return readShopPurchaseFailure(data, 'Stripe плащането не беше стартирано.')
    }

    window.location.assign(data.checkoutUrl)

    const purchasesResult = await loadShopPurchases()

    return {
      ok: true,
      purchases: purchasesResult.ok ? purchasesResult.purchases : [data.purchase],
      message: 'Пренасочване към Stripe Checkout...',
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за Stripe плащане.',
    }
  }
}

async function loadVipPackages(): Promise<
  | { ok: true; packages: VipPackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/vip/packages`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as VipPackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'VIP офертите не бяха заредени.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за VIP офертите.',
    }
  }
}

async function loadVipPurchases(): Promise<
  | { ok: true; purchases: VipPurchaseSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/vip/purchases`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as VipPurchasesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.purchases)) {
      return {
        ok: false,
        message: data.message ?? 'Историята на VIP покупки не беше заредена.',
      }
    }

    return {
      ok: true,
      purchases: data.purchases,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за VIP покупки.',
    }
  }
}

async function startVipPurchase(
  packageId: string,
  recipientProfileId?: string | null,
  expectedPriceCents?: number | null,
): Promise<
  | { ok: true; message: string }
  | ShopPurchaseStartFailure
> {
  if (IS_NATIVE_APP) return startNativePlayPurchase('vip', packageId, recipientProfileId)
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/vip/checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify(buildCheckoutRequestBody(packageId, recipientProfileId, expectedPriceCents)),
    })
    const data = (await response.json()) as VipCheckoutResponse

    if (!response.ok || !data.ok || !data.checkoutUrl) {
      return readShopPurchaseFailure(data, 'Stripe плащането не беше стартирано.')
    }

    window.location.assign(data.checkoutUrl)

    return {
      ok: true,
      message: 'Пренасочване към Stripe Checkout...',
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за Stripe плащане.',
    }
  }
}

async function loadBundlePackages(): Promise<
  | { ok: true; packages: BundlePackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/shop/bundle-packages`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as BundlePackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Пакетите не бяха заредени.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за пакетите.',
    }
  }
}

async function loadBundlePurchases(checkoutSessionId?: string): Promise<
  | { ok: true; purchases: BundlePurchaseSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}${withCheckoutSessionQuery('/api/shop/bundle-purchases', checkoutSessionId)}`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as BundlePurchasesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.purchases)) {
      return {
        ok: false,
        message: data.message ?? 'Историята на покупки на пакети не беше заредена.',
      }
    }

    return {
      ok: true,
      purchases: data.purchases,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за покупки на пакети.',
    }
  }
}

async function startBundlePurchase(
  packageId: string,
  recipientProfileId?: string | null,
  expectedPriceCents?: number | null,
): Promise<
  | { ok: true; message: string }
  | ShopPurchaseStartFailure
> {
  if (IS_NATIVE_APP) return startNativePlayPurchase('bundle', packageId, recipientProfileId)
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/shop/bundle-checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify(buildCheckoutRequestBody(packageId, recipientProfileId, expectedPriceCents)),
    })
    const data = (await response.json()) as BundleCheckoutResponse

    if (!response.ok || !data.ok || !data.checkoutUrl) {
      return readShopPurchaseFailure(data, 'Stripe плащането не беше стартирано.')
    }

    window.location.assign(data.checkoutUrl)

    return {
      ok: true,
      message: 'Пренасочване към Stripe Checkout...',
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за Stripe плащане.',
    }
  }
}

// ─── „Празнични оферти“ (Етап 4): промоции, банер оферти, покупка на оферта ───

// Относителният URL на изображението от сървъра става абсолютен (API базата).
function absolutizePromoImageUrl(url: string | null): string | null {
  if (url === null) return null
  return /^https?:/i.test(url) ? url : `${getApiBaseUrl()}${url}`
}

// Публичен изглед на намаленията. Без промоции / изключена функция / грешка
// → null: магазинът работи както досега (редовни цени).
async function loadShopPromotions(): Promise<ShopPromotionsSnapshot | null> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/shop/promotions`, { method: 'GET', credentials: 'include', cache: 'no-store' })
    const data = (await response.json()) as { ok?: boolean; enabled?: boolean; discount?: ShopPromotionsSnapshot['discount'] }
    if (!response.ok || data.ok !== true || typeof data.enabled !== 'boolean') return null
    const discount = data.discount ?? null
    return {
      enabled: data.enabled,
      discount: discount === null ? null : { ...discount, imageUrl: absolutizePromoImageUrl(discount.imageUrl) },
    }
  } catch {
    return null
  }
}

async function loadShopBannerOffers(): Promise<ShopBannerOffer[]> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/shop/promotions/banner-offers`, { method: 'GET', credentials: 'include', cache: 'no-store' })
    const data = (await response.json()) as { ok?: boolean; offers?: ShopBannerOffer[] }
    if (!response.ok || data.ok !== true || !Array.isArray(data.offers)) return []
    return data.offers.map((offer) => ({ ...offer, imageUrl: absolutizePromoImageUrl(offer.imageUrl) ?? offer.imageUrl }))
  } catch {
    return []
  }
}

// Отчита показване (честота: веднъж за профил / дневно). Тиха операция — грешка не пречи.
async function recordShopBannerOfferShown(offerId: string): Promise<void> {
  try {
    await fetch(`${getApiBaseUrl()}/api/shop/promotions/banner-offers/${encodeURIComponent(offerId)}/shown`, { method: 'POST', credentials: 'include', keepalive: true })
  } catch {
    // Показването е само за честотата; никога не блокира лобито.
  }
}

async function startShopOfferPurchase(
  offerId: string,
  expectedPriceCents: number,
): Promise<{ ok: true; message: string } | ShopPurchaseStartFailure> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/shop/offer-checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ offerId, expectedPriceCents }),
    })
    const data = (await response.json()) as { ok?: boolean; checkoutUrl?: string }
    if (!response.ok || data.ok !== true || typeof data.checkoutUrl !== 'string' || data.checkoutUrl.length === 0) {
      return readShopPurchaseFailure(data, 'Stripe плащането не беше стартирано.')
    }
    window.location.assign(data.checkoutUrl)
    return { ok: true, message: 'Пренасочване към Stripe Checkout...' }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра за Stripe плащане.' }
  }
}

async function loadShopOfferPurchases(checkoutSessionId?: string): Promise<
  | { ok: true; purchases: ShopOfferPurchaseSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}${withCheckoutSessionQuery('/api/shop/offer-purchases', checkoutSessionId)}`, { method: 'GET', credentials: 'include' })
    const data = (await response.json()) as { ok?: boolean; purchases?: ShopOfferPurchaseSnapshot[]; message?: string }
    if (!response.ok || data.ok !== true || !Array.isArray(data.purchases)) {
      return { ok: false, message: data.message ?? 'Историята на офертите не беше заредена.' }
    }
    return { ok: true, purchases: data.purchases }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра за покупки на оферти.' }
  }
}

async function resumeShopPurchase(purchaseId: string): Promise<
  | { ok: true; checkoutUrl: string }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/shop/purchases/${encodeURIComponent(purchaseId)}/resume-checkout`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      },
    )
    const data = (await response.json()) as CoinResumeCheckoutResponse

    if (!response.ok || !data.ok) {
      return {
        ok: false,
        message: data.ok ? 'Checkout не беше стартиран.' : data.message,
      }
    }

    return { ok: true, checkoutUrl: data.checkoutUrl }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function hideShopPurchase(purchaseId: string): Promise<
  | { ok: true; purchases: CoinPurchaseSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/shop/purchases/${encodeURIComponent(purchaseId)}/hide`,
      {
        method: 'PATCH',
        credentials: 'include',
      },
    )
    const data = (await response.json()) as CoinHidePurchaseResponse

    if (!response.ok || !data.ok) {
      return {
        ok: false,
        message: data.ok ? 'Скриването не беше успешно.' : data.message,
      }
    }

    return { ok: true, purchases: data.purchases }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

function formatRewardAmount(value: number): string {
  return new Intl.NumberFormat('bg-BG').format(Math.max(0, Math.trunc(value)))
}

function playStripeRewardSound(): void {
  try {
    const audio = new Audio('/audio/game-sounds/coins.mp3')
    audio.volume = 0.75
    void audio.play().catch(() => {})
  } catch {
    // Browser audio policies can block playback after a redirect.
  }
}

// Фаза 9.1 — true докато "+X" coin purchase анимацията (вкл. hold+fade-out
// фазата, не само brояча) е активна. Проверява се от
// createLobbyFlowController.ts::isSafeToShowCampaignRewardCongratulations
// (viz getIsCoinRewardOverlayActive option по-долу), за да не се покаже
// поздравителният popup върху анимацията.
let isStripeCoinRewardOverlayActive = false

/**
 * `onComplete` (Фаза 9.1) — извиква се ТОЧНО когато анимацията реално е
 * премахната от DOM-а (не по-рано) — точката, в която §2's "4. Нормалната
 * анимация за покупката приключва. 5. Показва се поздравителният popup..."
 * естествено се задейства. Вика се и в early-return клона (safeAmount<=0),
 * за да не загуби caller-ят изобщо trigger-а при тоя edge case.
 */
function showStripeCoinRewardOverlay(amount: number, onComplete?: () => void): void {
  const safeAmount = Math.max(0, Math.trunc(amount))
  if (safeAmount <= 0) {
    onComplete?.()
    return
  }

  document.getElementById('stripe-coin-reward-overlay')?.remove()

  const overlay = document.createElement('div')
  overlay.id = 'stripe-coin-reward-overlay'
  overlay.style.cssText = [
    'position:fixed',
    'inset:0',
    'z-index:1000000',
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'pointer-events:none',
    'font-family:Arial, Helvetica, sans-serif',
  ].join(';')

  const numberEl = document.createElement('div')
  numberEl.textContent = '+0'
  numberEl.style.cssText = [
    'font-size:clamp(58px, 11vw, 138px)',
    'line-height:1',
    'font-weight:900',
    'letter-spacing:0',
    'color:#22c55e',
    'text-shadow:0 0 18px rgba(34,197,94,0.7),0 0 46px rgba(34,197,94,0.42),0 10px 24px rgba(0,0,0,0.78)',
    'transform:scale(0.72)',
    'opacity:0',
    'filter:drop-shadow(0 0 18px rgba(34,197,94,0.58))',
    'will-change:transform,opacity',
  ].join(';')

  overlay.appendChild(numberEl)
  document.body.appendChild(overlay)
  playStripeRewardSound()
  isStripeCoinRewardOverlayActive = true

  const durationMs = 1500
  const start = performance.now()

  const tick = (now: number): void => {
    const progress = Math.min(1, (now - start) / durationMs)
    const eased = 1 - Math.pow(1 - progress, 3)
    const currentAmount = Math.round(safeAmount * eased)
    const introProgress = Math.min(1, progress / 0.22)
    const pulse = Math.sin(progress * Math.PI) * 0.08

    numberEl.textContent = `+${formatRewardAmount(currentAmount)}`
    numberEl.style.opacity = String(introProgress)
    numberEl.style.transform = `scale(${0.72 + introProgress * 0.28 + pulse})`

    if (progress < 1) {
      requestAnimationFrame(tick)
      return
    }

    numberEl.textContent = `+${formatRewardAmount(safeAmount)}`
    numberEl.style.transform = 'scale(1.03)'

    window.setTimeout(() => {
      overlay.style.transition = 'opacity 0.45s ease, transform 0.45s ease'
      overlay.style.opacity = '0'
      overlay.style.transform = 'scale(1.03)'
      window.setTimeout(() => {
        overlay.remove()
        isStripeCoinRewardOverlayActive = false
        onComplete?.()
      }, 480)
    }, 850)
  }

  requestAnimationFrame(tick)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms)
  })
}

async function waitForPaidStripePurchase(
  checkoutSessionId: string,
): Promise<CoinPurchaseSnapshot | null> {
  const normalizedSessionId = checkoutSessionId.trim()
  if (!normalizedSessionId) return null

  const startedAt = Date.now()
  const timeoutMs = 8500

  while (Date.now() - startedAt <= timeoutMs) {
    const result = await loadShopPurchases(normalizedSessionId)

    if (result.ok) {
      const purchase = result.purchases.find((item) => {
        return item.providerCheckoutSessionId === normalizedSessionId
      })

      if (purchase?.status === 'paid') {
        return purchase
      }
    }

    await delay(700)
  }

  return null
}

// Mirror на waitForPaidStripePurchase (coins), но полира /api/vip/purchases —
// success redirect URL-ът е СПОДЕЛЕН template за coins/VIP/resume checkout
// (виж STRIPE_SUCCESS_URL fallback-а в server/src/index.ts), значи клиентът
// НЕ знае от URL-а самия дали sesion_id принадлежи на coin или VIP покупка.
// Webhook-ът остава единственият source of truth за settlement — това е
// само polling за "вече ли webhook-ът пристигна", никога fake-success само
// от redirect параметъра.
async function waitForPaidVipPurchase(
  checkoutSessionId: string,
): Promise<VipPurchaseSnapshot | null> {
  const normalizedSessionId = checkoutSessionId.trim()
  if (!normalizedSessionId) return null

  const startedAt = Date.now()
  const timeoutMs = 8500

  while (Date.now() - startedAt <= timeoutMs) {
    const result = await loadVipPurchases()

    if (result.ok) {
      const purchase = result.purchases.find((item) => {
        return item.providerCheckoutSessionId === normalizedSessionId
      })

      if (purchase?.status === 'paid') {
        return purchase
      }
    }

    await delay(700)
  }

  return null
}

// Mirror на waitForPaidVipPurchase — полира /api/shop/bundle-purchases.
// Ползва се и за normal bundle success popup (showBundlePurchaseSuccessMessage),
// и за GIFT bundle fulfillment detection (payerSuccessText !== null, виж
// handleStripePaymentSuccessReturn) — settled ledger row е единственият
// source of truth и за двата случая.
async function waitForPaidBundlePurchase(
  checkoutSessionId: string,
): Promise<BundlePurchaseSnapshot | null> {
  const normalizedSessionId = checkoutSessionId.trim()
  if (!normalizedSessionId) return null

  const startedAt = Date.now()
  const timeoutMs = 8500

  while (Date.now() - startedAt <= timeoutMs) {
    const result = await loadBundlePurchases(normalizedSessionId)

    if (result.ok) {
      const purchase = result.purchases.find((item) => {
        return item.providerCheckoutSessionId === normalizedSessionId
      })

      if (purchase?.status === 'paid') {
        return purchase
      }
    }

    await delay(700)
  }

  return null
}

// Mirror на waitForPaidBundlePurchase — полира /api/shop/offer-purchases. Success redirect URL-ът е
// СПОДЕЛЕН за всички продукти, затова оферта се разпознава по точна сесия (providerCheckoutSessionId).
async function waitForPaidOfferPurchase(
  checkoutSessionId: string,
): Promise<ShopOfferPurchaseSnapshot | null> {
  const normalizedSessionId = checkoutSessionId.trim()
  if (!normalizedSessionId) return null

  const startedAt = Date.now()
  const timeoutMs = 8500

  while (Date.now() - startedAt <= timeoutMs) {
    const result = await loadShopOfferPurchases(normalizedSessionId)

    if (result.ok) {
      const purchase = result.purchases.find((item) => item.providerCheckoutSessionId === normalizedSessionId)
      if (purchase?.status === 'paid') return purchase
    }

    await delay(700)
  }

  return null
}

function formatVipActiveUntilLabel(activeUntilIso: string): string | null {
  const parsed = new Date(activeUntilIso)
  if (!Number.isFinite(parsed.getTime())) return null
  return parsed.toLocaleDateString('bg-BG', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

// Пуска се ТОЧНО веднъж, само на прехода loading -> server-confirmed paid
// (виж handleStripePaymentSuccessReturn). Established fire-and-forget pattern
// (mirror на playStripeRewardSound) — playback failure никога не блокира
// popup-а/payment flow-а.
function playVipPurchaseConfirmedSound(): void {
  try {
    const audio = new Audio('/audio/Notifications/notification-3.mp3')
    audio.volume = 0.75
    void audio.play().catch(() => {})
  } catch {
    // Browser audio policies can block playback after a redirect.
  }
}

async function showVipPurchaseSuccessMessage(purchase: VipPurchaseSnapshot): Promise<void> {
  lobby.invalidateOwnVipStatus()
  voiceOwnVipStatus?.refresh()

  // Датата на popup-а идва от ОБНОВЕНИЯ server VIP status (не от client-side
  // изчисление "днес + days") — webhook settlement-ът вече е приложил
  // extend-not-overwrite логиката (27+30=57 и т.н.) сървърно, значи само
  // сървърът знае реалния краен active_until.
  const statusResult = await loadOwnVipStatus()
  const activeUntilLabel =
    statusResult.ok && statusResult.activeUntil ? formatVipActiveUntilLabel(statusResult.activeUntil) : null

  // Звукът се пуска ТОЧНО тук — единственото място, където loading фазата
  // transition-ва в confirmed paid success. Никога при първоначалния loading
  // popup, никога при delayed/timeout, никога повторно при re-render (тази
  // функция се извиква само веднъж на успешен redirect, guard-нато от
  // sessionStorage seenKey в handleStripePaymentSuccessReturn).
  playVipPurchaseConfirmedSound()

  // §29 в брифа — payer вижда "Подаръкът за <recipient> е изпратен успешно",
  // НЕ "Получихте X дни VIP", когато покупката е gift (recipientProfileId
  // != null). Recipient snapshot идва от ledger реда (purchase, вече
  // fulfill-нат от webhook-a), НЕ от client-side gift navigation state
  // (което е изгубено след Stripe redirect).
  lobby.showVipPurchaseSuccessPopup(
    purchase.days,
    activeUntilLabel,
    purchase.recipientDisplayNameSnapshot,
  )
}

// Mirror на showVipPurchaseSuccessMessage — normal (non-gift) bundle purchase.
// Gift bundle покупки НЕ стигат тук (payerSuccessText!==null гейт-ва към
// showPaidGiftPayerSuccessModal ПРЕДИ тази функция да се извика, виж
// handleStripePaymentSuccessReturn). title/yellowCoinsAmount/vipDays идват
// изцяло от settled BundlePurchaseSnapshot (webhook-fulfilled ledger row) —
// никога от current package config/URL.
// Банер оферта: съдържанието идва от settled ledger snapshot (никога от текущата оферта).
function showOfferPurchaseSuccessMessage(purchase: ShopOfferPurchaseSnapshot): void {
  if (purchase.vipDays > 0) lobby.invalidateOwnVipStatus()
  playVipPurchaseConfirmedSound()
  lobby.showBundlePurchaseSuccessPopup(purchase.offerName, purchase.yellowCoinsAmount, purchase.vipDays)
}

function showBundlePurchaseSuccessMessage(purchase: BundlePurchaseSnapshot): void {
  // Bundle credit-ва VIP тоже (27+30=57 extend семантика) — own VIP status
  // трябва да се invalidate-не, mirror на showVipPurchaseSuccessMessage,
  // за да не показва profile popup-ът stale active_until след bundle покупка.
  lobby.invalidateOwnVipStatus()

  // Звукът се пуска тук — единственото място, където loading фазата
  // transition-ва в confirmed paid success за bundle (mirror на
  // playVipPurchaseConfirmedSound извикването в showVipPurchaseSuccessMessage).
  playVipPurchaseConfirmedSound()

  lobby.showBundlePurchaseSuccessPopup(
    purchase.titleSnapshot,
    purchase.yellowCoinsAmount,
    purchase.vipDays,
  )
}

async function handleStripePaymentSuccessReturn(checkoutSessionId: string | null): Promise<void> {
  const normalizedSessionId = checkoutSessionId?.trim() ?? ''
  if (!normalizedSessionId || currentAuthSession === null) return

  const seenKey = `stripe_reward_seen_${normalizedSessionId}`
  try {
    if (sessionStorage.getItem(seenKey) === '1') return
  } catch {
    // Ignore storage failures; the backend remains the source of truth.
  }

  // UX fix: показва loading modal ВЕДНАГА при redirect landing, преди exact
  // session correlation-ът по-долу да е резолвнат — потребителят вижда
  // незабавна обратна връзка вместо "нищо не се случва" между Stripe
  // redirect-а и webhook потвърждението. Same popup instance transition-ва
  // към success/delayed по-долу — никога отделен втори stacked popup.
  lobby.showVipPurchaseProcessingPopup()

  // Success redirect URL е СПОДЕЛЕН template за coins/VIP/bundle (виж
  // коментара до waitForPaidVipPurchase) — не знаем от URL-а сам по себе си
  // кой тип покупка е session_id-то, затова стартираме трите lookup-а
  // паралелно (Round 3 разширение — преди само coin/VIP). ВАЖНО:
  // session_id принадлежи ТОЧНО на един purchase type — другите poller-и
  // никога няма да намерят match и ще изчерпят собствения си 8.5s timeout
  // напразно. Promise.all() тук би блокирал success прехода до по-бавния от
  // трите. Затова reагираме на ПЪРВИЯ non-null резултат веднага, докато
  // останалите poller-и продължават в background-а (fire-and-forget —
  // резултатът им вече е ирелевантен, session_id вече е разрешен
  // еднозначно). Само ако И ТРИТЕ резултата дойдат null, значи нито едно
  // потвърждение не пристигна до края на съответния timeout → delayed.
  type ResolvedPurchase =
    | { kind: 'coin'; purchase: CoinPurchaseSnapshot }
    | { kind: 'vip'; purchase: VipPurchaseSnapshot }
    | { kind: 'bundle'; purchase: BundlePurchaseSnapshot }
    | { kind: 'offer'; purchase: ShopOfferPurchaseSnapshot }

  const resolved = await new Promise<ResolvedPurchase | null>((resolvePromise) => {
    let settled = false
    let nullCount = 0
    const pollerCount = 4

    const settleOnce = (value: ResolvedPurchase | null): void => {
      if (settled) return
      settled = true
      resolvePromise(value)
    }

    waitForPaidStripePurchase(normalizedSessionId).then((purchase) => {
      if (purchase !== null) {
        settleOnce({ kind: 'coin', purchase })
        return
      }
      nullCount += 1
      if (nullCount === pollerCount) settleOnce(null)
    })

    waitForPaidVipPurchase(normalizedSessionId).then((purchase) => {
      if (purchase !== null) {
        settleOnce({ kind: 'vip', purchase })
        return
      }
      nullCount += 1
      if (nullCount === pollerCount) settleOnce(null)
    })

    waitForPaidBundlePurchase(normalizedSessionId).then((purchase) => {
      if (purchase !== null) {
        settleOnce({ kind: 'bundle', purchase })
        return
      }
      nullCount += 1
      if (nullCount === pollerCount) settleOnce(null)
    })

    waitForPaidOfferPurchase(normalizedSessionId).then((purchase) => {
      if (purchase !== null) {
        settleOnce({ kind: 'offer', purchase })
        return
      }
      nullCount += 1
      if (nullCount === pollerCount) settleOnce(null)
    })
  })

  if (resolved === null) {
    // И трите poller-а изчерпаха собствения си timeout без нито едно
    // потвърдено плащане. Coins/bundle flow-ът остава напълно непроменен
    // (без delayed UX за тях — извън обхвата на тази задача) — само VIP
    // loading popup-ът се превключва в 'delayed', за да НЕ остане завинаги
    // на "Изчакваме потвърждение" без изход.
    lobby.showVipPurchaseDelayedPopup()
    return
  }

  try {
    sessionStorage.setItem(seenKey, '1')
  } catch {
    // Ignore storage failures.
  }

  await loadAuthSession()
  lobby.resetToLobby()

  // Банер оферта (Празнични оферти): само за купувача, без подаръци — собствен success popup.
  if (resolved.kind === 'offer') {
    showOfferPurchaseSuccessMessage(resolved.purchase)
    return
  }

  // "Подари авоари" (§3 в брифа) — унифициран payer success modal за
  // трите продукта, САМО за gift покупки (payerSuccessText != null,
  // backend-composed от immutable snapshot данни — canonical source of
  // truth, виж coinPurchaseStore/vipPurchaseStore/bundlePurchaseStore.ts
  // rowToSnapshot коментара). Normal (non-gift) self-purchase success
  // feedback остава по product type: coin -> "+X" overlay animation,
  // VIP/bundle -> success popup (unified modal, productKind branch).
  if (resolved.purchase.payerSuccessText !== null) {
    lobby.closeVipPurchaseProcessingPopupSilently()
    lobby.showPaidGiftPayerSuccessModal(resolved.purchase.payerSuccessText)
    return
  }

  if (resolved.kind === 'coin') {
    lobby.closeVipPurchaseProcessingPopupSilently()
    // Фаза 9.1 — §2 "4. Нормалната анимация... приключва. 5. Показва се
    // поздравителният popup...": onComplete е единствената нова жица тук,
    // точно след overlay.remove(). Ако известието още не е пристигнало
    // дотук, опашката просто е празна — realtime push-ът (пристигнал
    // по-късно, докато играчът е още online) ще опита показването сам,
    // виж enqueueCampaignRewardNotifications в createLobbyFlowController.ts.
    showStripeCoinRewardOverlay(resolved.purchase.yellowCoinsAmount, () => {
      lobby.maybeShowCampaignRewardCongratulations()
    })
    return
  }

  if (resolved.kind === 'bundle') {
    showBundlePurchaseSuccessMessage(resolved.purchase)
    return
  }

  await showVipPurchaseSuccessMessage(resolved.purchase)
}

async function loadPublicSettings(): Promise<void> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/settings/public`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as PublicSettingsResponse
    const signupBonus = data.settings?.signupBonusYellowCoins
    const nameChangePrice = data.settings?.profileNameChangePrice

    if (response.ok && data.ok && typeof signupBonus === 'number' && Number.isInteger(signupBonus)) {
      publicSignupBonusYellowCoins = Math.max(0, signupBonus)
    }

    if (
      response.ok &&
      data.ok &&
      typeof nameChangePrice === 'number' &&
      Number.isInteger(nameChangePrice)
    ) {
      publicProfileNameChangePrice = Math.max(0, nameChangePrice)
    }

    if (response.ok && data.ok) {
      if (typeof data.onlinePlayersCount === 'number') {
        publicOnlinePlayersCount = data.onlinePlayersCount
      }
      // Старият сървър няма полето → false (банерът за гости остава скрит).
      publicDominoOpenToAll = data.settings?.dominoOpenToAll === true
      if (!activeRoom.hasActiveRoom()) lobby.render()
    }
  } catch {
    // Keep the local fallback.
  }
}

type DailyRewardsApiResponse = {
  ok: boolean
  activeTiers?: DailyRewardTierSnapshot[]
  stagedTiers?: DailyRewardTierSnapshot[]
  tiers?: DailyRewardTierSnapshot[]
  yellowCoinsAwarded?: number
  newBalance?: number | null
  message?: string
}

async function loadAdminDailyRewards(): Promise<
  | { ok: true; activeTiers: DailyRewardTierSnapshot[]; stagedTiers: DailyRewardTierSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/daily-rewards`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as DailyRewardsApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.activeTiers) || !Array.isArray(data.stagedTiers)) {
      return { ok: false, message: data.message ?? 'Наградите не бяха заредени.' }
    }
    return { ok: true, activeTiers: data.activeTiers, stagedTiers: data.stagedTiers }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function addAdminDailyReward(yellowCoinsAmount: number): Promise<
  | { ok: true; activeTiers: DailyRewardTierSnapshot[]; stagedTiers: DailyRewardTierSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/daily-rewards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ yellowCoinsAmount }),
    })
    const data = (await response.json()) as DailyRewardsApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.activeTiers) || !Array.isArray(data.stagedTiers)) {
      return { ok: false, message: data.message ?? 'Наградата не беше добавена.' }
    }
    return { ok: true, activeTiers: data.activeTiers, stagedTiers: data.stagedTiers }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function removeAdminDailyReward(tierId: string): Promise<
  | { ok: true; activeTiers: DailyRewardTierSnapshot[]; stagedTiers: DailyRewardTierSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/daily-rewards/${encodeURIComponent(tierId)}`,
      { method: 'DELETE', credentials: 'include' },
    )
    const data = (await response.json()) as DailyRewardsApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.activeTiers) || !Array.isArray(data.stagedTiers)) {
      return { ok: false, message: data.message ?? 'Наградата не беше премахната.' }
    }
    return { ok: true, activeTiers: data.activeTiers, stagedTiers: data.stagedTiers }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadDailyRewards(): Promise<
  | { ok: true; tiers: DailyRewardTierSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/daily-rewards`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as DailyRewardsApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.tiers)) {
      return { ok: false, message: data.message ?? 'Наградите не бяха заредени.' }
    }
    return { ok: true, tiers: data.tiers }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function claimDailyReward(tierId: string): Promise<
  | { ok: true; yellowCoinsAwarded: number; newBalance: number | null; tiers: DailyRewardTierSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/daily-rewards/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ tierId }),
    })
    const data = (await response.json()) as DailyRewardsApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.tiers)) {
      return { ok: false, message: data.message ?? 'Наградата не беше взета.' }
    }
    const awarded = data.yellowCoinsAwarded ?? 0
    if (currentAuthSession !== null && typeof data.newBalance === 'number') {
      currentAuthSession = {
        ...currentAuthSession,
        profile: {
          ...currentAuthSession.profile,
          yellowCoinsBalance: data.newBalance,
        },
      }
      syncLobbyWithAuthSession()
    }
    return { ok: true, yellowCoinsAwarded: awarded, newBalance: data.newBalance ?? null, tiers: data.tiers }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminStats(): Promise<
  | { ok: true; stats: AdminStatsSnapshot }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/stats`, {
      method: 'GET',
      credentials: 'include',
    })
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп до статистиките.', forbidden: true }
    }
    const data = (await response.json()) as { ok: boolean; stats?: AdminStatsSnapshot; message?: string }
    if (!response.ok || !data.ok || !data.stats) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на статистиките.' }
    }
    return { ok: true, stats: data.stats }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminVisitors(params: {
  period: VisitorListPeriod
  type: VisitorListType
  device: VisitorDeviceFilter
  os: VisitorOsFilter
  limit: number
  offset: number
}): Promise<{ ok: true } & AdminVisitorListResult | { ok: false; message: string; forbidden?: boolean }> {
  try {
    const qs = new URLSearchParams({
      period: params.period,
      type: params.type,
      device: params.device,
      os: params.os,
      limit: String(params.limit),
      offset: String(params.offset),
    })
    const response = await fetch(`${getApiBaseUrl()}/api/admin/visitors?${qs}`, {
      method: 'GET',
      credentials: 'include',
    })
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп до посетителите.', forbidden: true }
    }
    const data = (await response.json()) as { ok: boolean; rows?: AdminVisitorListResult['rows']; total?: number; message?: string }
    if (!response.ok || !data.ok || !Array.isArray(data.rows) || typeof data.total !== 'number') {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на посетителите.' }
    }
    return { ok: true, rows: data.rows, total: data.total }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminVisitorSources(params: {
  period: VisitorListPeriod
  type: VisitorListType
  device: VisitorDeviceFilter
  os: VisitorOsFilter
}): Promise<{ ok: true } & AdminVisitorSourcesResult | { ok: false; message: string; forbidden?: boolean }> {
  try {
    const qs = new URLSearchParams({ period: params.period, type: params.type, device: params.device, os: params.os })
    const response = await fetch(`${getApiBaseUrl()}/api/admin/visitor-sources?${qs}`, {
      method: 'GET',
      credentials: 'include',
    })
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп до източниците.', forbidden: true }
    }
    const data = (await response.json()) as { ok: boolean; rows?: AdminVisitorSourcesResult['rows']; total?: number; message?: string }
    if (!response.ok || !data.ok || !Array.isArray(data.rows) || typeof data.total !== 'number') {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на източници.' }
    }
    return { ok: true, rows: data.rows, total: data.total }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminPayments(params: {
  period: string
  limit: number
  offset: number
}): Promise<
  | {
      ok: true
      purchases: import('./app/adminPayments/adminPaymentsTypes').AdminPaymentListRow[]
      pagination: { limit: number; offset: number; total: number; hasMore: boolean }
      summary: { totalsByCurrency: Record<string, number> }
    }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const qs = new URLSearchParams({
      period: params.period,
      limit: String(params.limit),
      offset: String(params.offset),
    })
    const response = await fetch(`${getApiBaseUrl()}/api/admin/payments?${qs}`, {
      method: 'GET',
      credentials: 'include',
    })
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп до плащанията.', forbidden: true }
    }
    type PaymentsResponse = {
      ok: boolean
      purchases?: import('./app/adminPayments/adminPaymentsTypes').AdminPaymentListRow[]
      pagination?: { limit: number; offset: number; total: number; hasMore: boolean }
      summary?: { totalsByCurrency: Record<string, number> }
      message?: string
    }
    const data = (await response.json()) as PaymentsResponse
    if (!response.ok || !data.ok || !Array.isArray(data.purchases) || !data.pagination || !data.summary) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на плащанията.' }
    }
    return { ok: true, purchases: data.purchases, pagination: data.pagination, summary: data.summary }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminPaymentDetail(purchaseId: string): Promise<
  | { ok: true; purchase: import('./app/adminPayments/adminPaymentsTypes').AdminPaymentDetailRow }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/payments/${encodeURIComponent(purchaseId)}`,
      { method: 'GET', credentials: 'include' },
    )
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп до това плащане.', forbidden: true }
    }
    type DetailResponse = {
      ok: boolean
      purchase?: import('./app/adminPayments/adminPaymentsTypes').AdminPaymentDetailRow
      message?: string
    }
    const data = (await response.json()) as DetailResponse
    if (!response.ok || !data.ok || !data.purchase) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на плащането.' }
    }
    return { ok: true, purchase: data.purchase }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminTournaments(filters: AdminTournamentFilters): Promise<
  | { ok: true; tournaments: AdminTournamentSummaryRow[]; page: number; limit: number; totalCount: number; canWrite: boolean }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const qs = new URLSearchParams({
      page: String(filters.page),
      limit: String(filters.limit),
    })
    for (const key of ['status', 'settlementState', 'visibility', 'startMode', 'integrityState', 'search'] as const) {
      const value = filters[key]
      if (value) qs.set(key, value)
    }
    const response = await fetch(`${getApiBaseUrl()}/api/admin/tournaments?${qs}`, {
      method: 'GET',
      credentials: 'include',
    })
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп до admin турнири.', forbidden: true }
    }
    const data = (await response.json()) as {
      ok: boolean
      tournaments?: AdminTournamentSummaryRow[]
      page?: number
      limit?: number
      totalCount?: number
      canWrite?: boolean
      message?: string
    }
    if (!response.ok || !data.ok || !Array.isArray(data.tournaments) || typeof data.totalCount !== 'number') {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на турнирите.' }
    }
    return {
      ok: true,
      tournaments: data.tournaments,
      page: data.page ?? filters.page,
      limit: data.limit ?? filters.limit,
      totalCount: data.totalCount,
      canWrite: data.canWrite === true,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminTournamentDetail(tournamentId: string): Promise<
  | { ok: true; tournament: AdminTournamentDetailRow; canWrite: boolean }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/tournaments/${encodeURIComponent(tournamentId)}`, {
      method: 'GET',
      credentials: 'include',
    })
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп до този admin турнир.', forbidden: true }
    }
    const data = (await response.json()) as {
      ok: boolean
      tournament?: AdminTournamentDetailRow
      canWrite?: boolean
      message?: string
    }
    if (!response.ok || !data.ok || !data.tournament) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на турнира.' }
    }
    return { ok: true, tournament: data.tournament, canWrite: data.canWrite === true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function postAdminTournamentAction(
  tournamentId: string,
  action: 'reconcile' | 'cancel-open',
): Promise<
  | { ok: true; status?: string; alreadyCancelled?: boolean; refundedEntries?: number; totalRefunded?: number }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/tournaments/${encodeURIComponent(tournamentId)}/${action}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш право за тази операция.', forbidden: true }
    }
    const data = (await response.json()) as {
      ok: boolean
      status?: string
      alreadyCancelled?: boolean
      refundedEntries?: number
      totalRefunded?: number
      message?: string
    }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Операцията не беше успешна.' }
    }
    return {
      ok: true,
      status: data.status,
      alreadyCancelled: data.alreadyCancelled,
      refundedEntries: data.refundedEntries,
      totalRefunded: data.totalRefunded,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

type AdminCampaignsSnapshotResult =
  | { ok: true; campaigns: AdminCampaignRow[]; referenceData: AdminCampaignReferenceData }
  | { ok: false; message: string; forbidden?: boolean }

async function parseAdminCampaignsSnapshotResponse(response: Response): Promise<AdminCampaignsSnapshotResult> {
  if (response.status === 403) {
    return { ok: false, message: 'Нямаш достъп до админ кампаниите.', forbidden: true }
  }
  const data = (await response.json()) as {
    ok: boolean
    campaigns?: AdminCampaignRow[]
    referenceData?: AdminCampaignReferenceData
    message?: string
  }
  if (!response.ok || !data.ok || !Array.isArray(data.campaigns) || !data.referenceData) {
    return { ok: false, message: data.message ?? 'Грешка при зареждане на кампаниите.' }
  }
  return { ok: true, campaigns: data.campaigns, referenceData: data.referenceData }
}

async function loadAdminCampaigns(): Promise<AdminCampaignsSnapshotResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/campaigns`, {
      method: 'GET',
      credentials: 'include',
    })
    return await parseAdminCampaignsSnapshotResponse(response)
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function saveAdminCampaign(draft: AdminCampaignEditorDraft): Promise<AdminCampaignsSnapshotResult> {
  try {
    const body = JSON.stringify({
      name: draft.name,
      startsAt: draft.startsAt,
      endsAt: draft.endsAt,
      unitNameSingular: draft.unitNameSingular,
      unitNamePlural: draft.unitNamePlural,
      giftSenderProfileId: draft.giftSenderProfileId,
      // Редовете „вход + игри“ се записват като отделни правила (игра, вход).
      earnRules: expandEarnRuleGroups(draft.earnRuleGroups),
      packageEarnRules: draft.packageEarnRules,
      rewardTiers: draft.rewardTiers,
      defaultRule: draft.defaultRule,
      tableKinds: draft.tableKinds,
    })
    const response = draft.campaignId
      ? await fetch(`${getApiBaseUrl()}/api/admin/campaigns/${encodeURIComponent(draft.campaignId)}`, {
          method: 'PUT',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body,
        })
      : await fetch(`${getApiBaseUrl()}/api/admin/campaigns`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body,
        })
    return await parseAdminCampaignsSnapshotResponse(response)
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function postAdminCampaignAction(campaignId: string, action: AdminCampaignAction): Promise<AdminCampaignsSnapshotResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/campaigns/${encodeURIComponent(campaignId)}/${action}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    return await parseAdminCampaignsSnapshotResponse(response)
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function saveAdminCampaignMarketingSender(
  campaignId: string,
  giftSenderProfileId: string | null,
): Promise<AdminCampaignsSnapshotResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/campaigns/${encodeURIComponent(campaignId)}/marketing-sender`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ giftSenderProfileId }),
    })
    return await parseAdminCampaignsSnapshotResponse(response)
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

// "Визия на Белот" (основен админ панел) — GET/PATCH /api/admin/belot-visual.
async function requestAdminBelotVisual(path: string, init: RequestInit): Promise<AdminBelotVisualResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/belot-visual${path}`, { credentials: 'include', ...init })
    const body = await response.json().catch(() => null) as { ok?: boolean; message?: string; visual?: unknown } | null
    if (response.ok && body?.ok === true && body.visual && typeof body.visual === 'object') {
      return { ok: true, visual: body.visual as Extract<AdminBelotVisualResult, { ok: true }>['visual'] }
    }
    return { ok: false, message: body?.message ?? 'Действието не можа да бъде изпълнено.' }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

function patchAdminBelotVisualJson(path: string, payload: unknown): Promise<AdminBelotVisualResult> {
  return requestAdminBelotVisual(path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

async function saveAdminCampaignThemeAsset(
  campaignId: string,
  kind: AdminCampaignThemeAssetKind,
  imageDataUrl: string,
): Promise<AdminCampaignsSnapshotResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/campaigns/${encodeURIComponent(campaignId)}/theme-assets/${encodeURIComponent(kind)}`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageDataUrl }),
    })
    return await parseAdminCampaignsSnapshotResponse(response)
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function removeAdminCampaignThemeAsset(
  campaignId: string,
  kind: AdminCampaignThemeAssetKind,
): Promise<AdminCampaignsSnapshotResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/campaigns/${encodeURIComponent(campaignId)}/theme-assets/${encodeURIComponent(kind)}`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageDataUrl: null }),
    })
    return await parseAdminCampaignsSnapshotResponse(response)
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminCampaignArchiveList(): Promise<
  | { ok: true; campaigns: AdminCampaignArchiveListRow[] }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/campaigns/archive`, { method: 'GET', credentials: 'include' })
    if (response.status === 403) return { ok: false, message: 'Нямаш достъп до архива на кампаниите.', forbidden: true }
    const data = (await response.json()) as { ok: boolean; campaigns?: AdminCampaignArchiveListRow[]; message?: string }
    if (!response.ok || !data.ok || !Array.isArray(data.campaigns)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на архива.' }
    }
    return { ok: true, campaigns: data.campaigns }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminCampaignArchiveDetail(campaignId: string): Promise<AdminCampaignArchiveDetailResponse> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/campaigns/${encodeURIComponent(campaignId)}/archive`, { method: 'GET', credentials: 'include' })
    const data = (await response.json()) as AdminCampaignArchiveDetailResponse
    return data
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminCampaignLiveTop10(campaignId: string): Promise<
  | { ok: true; entries: AdminCampaignLiveTop10Entry[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/campaigns/${encodeURIComponent(campaignId)}/live-top10`, { method: 'GET', credentials: 'include' })
    const data = (await response.json()) as { ok: boolean; top10?: AdminCampaignLiveTop10Entry[]; message?: string }
    if (!response.ok || !data.ok || !Array.isArray(data.top10)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на Топ 10.' }
    }
    return { ok: true, entries: data.top10 }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function triggerAdminCampaignArchiveNow(campaignId: string): Promise<{ ok: true } | { ok: false; message?: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/campaigns/${encodeURIComponent(campaignId)}/archive`, { method: 'POST', credentials: 'include' })
    const data = (await response.json()) as { ok: boolean; message?: string; reason?: string }
    if (!response.ok || !data.ok) return { ok: false, message: data.message ?? (data.reason === 'reconciliation_incomplete' ? 'Кампанията все още чака reconciliation.' : 'Архивирането не бе завършено.') }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdCampaignManagement(): Promise<
  | { ok: true; campaigns: AdCampaignManagementDto[] }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/ad-campaigns`, {
      method: 'GET',
      credentials: 'include',
    })
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп до рекламните кампании.', forbidden: true }
    }
    const data = (await response.json()) as {
      ok: boolean
      campaigns?: AdCampaignManagementDto[]
      message?: string
    }
    if (!response.ok || !data.ok || !Array.isArray(data.campaigns)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на рекламите.' }
    }
    return { ok: true, campaigns: data.campaigns }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function createAdCampaignSubmit(input: { imageDataUrl: string; targetUrl: string }): Promise<
  | { ok: true; campaign: AdCampaignManagementDto }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/ad-campaigns`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    const data = (await response.json()) as {
      ok: boolean
      campaign?: AdCampaignManagementDto
      message?: string
    }
    if (!response.ok || !data.ok || !data.campaign) {
      return { ok: false, message: data.message ?? 'Кампанията не можа да бъде създадена.' }
    }
    return { ok: true, campaign: data.campaign }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function sendAdCampaignSubmit(campaignId: string): Promise<
  | { ok: true; campaign: AdCampaignManagementDto }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/ad-campaigns/${encodeURIComponent(campaignId)}/send`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    const data = (await response.json()) as {
      ok: boolean
      campaign?: AdCampaignManagementDto
      message?: string
    }
    if (!response.ok || !data.ok || !data.campaign) {
      return { ok: false, message: data.message ?? 'Кампанията не можа да бъде изпратена.' }
    }
    return { ok: true, campaign: data.campaign }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function deleteAdCampaignSubmit(campaignId: string): Promise<
  | { ok: true }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/ad-campaigns/${encodeURIComponent(campaignId)}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    const data = (await response.json()) as { ok: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Кампанията не можа да бъде изтрита.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminSettings(): Promise<
  | { ok: true; settings: AdminSettingsSnapshot }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/settings`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as AdminSettingsResponse

    if (!response.ok || !data.ok || !data.settings) {
      return {
        ok: false,
        message: data.message ?? 'Админ настройките не бяха заредени.',
      }
    }

    publicSignupBonusYellowCoins = data.settings.signupBonusYellowCoins
    publicProfileNameChangePrice = data.settings.profileNameChangePrice
    return {
      ok: true,
      settings: data.settings,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за админ настройки.',
    }
  }
}

async function submitAdminSettings(
  settings: AdminSettingsSnapshot,
): Promise<
  | { ok: true; settings: AdminSettingsSnapshot }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/settings`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify(settings),
    })
    const data = (await response.json()) as AdminSettingsResponse

    if (!response.ok || !data.ok || !data.settings) {
      return {
        ok: false,
        message: data.message ?? 'Админ настройките не бяха записани.',
      }
    }

    publicSignupBonusYellowCoins = data.settings.signupBonusYellowCoins
    publicProfileNameChangePrice = data.settings.profileNameChangePrice
    return {
      ok: true,
      settings: data.settings,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за админ настройки.',
    }
  }
}

async function loadAdminCoinPackages(): Promise<
  | { ok: true; packages: CoinPackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/coin-packages`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as CoinPackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Админ пакетите не бяха заредени.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за админ пакетите.',
    }
  }
}

async function submitAdminCoinPackage(
  input: CoinPackageInput,
): Promise<
  | { ok: true; packages: CoinPackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/coin-packages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify(input),
    })
    const data = (await response.json()) as CoinPackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Пакетът не беше записан.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за запис на пакет.',
    }
  }
}

async function setAdminCoinPackageStatus(
  packageId: string,
  status: CoinPackageStatus,
): Promise<
  | { ok: true; packages: CoinPackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/coin-packages/${encodeURIComponent(packageId)}/status`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({ status }),
      },
    )
    const data = (await response.json()) as CoinPackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Статусът на пакета не беше променен.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за промяна на пакет.',
    }
  }
}

async function deleteAdminCoinPackage(packageId: string): Promise<
  | { ok: true; packages: CoinPackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/coin-packages/${encodeURIComponent(packageId)}`,
      {
        method: 'DELETE',
        credentials: 'include',
      },
    )
    const data = (await response.json()) as CoinPackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Пакетът не беше изтрит.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за изтриване на пакет.',
    }
  }
}

async function loadAdminBundlePackages(): Promise<
  | { ok: true; packages: BundlePackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/bundle-packages`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as BundlePackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Админ пакетите не бяха заредени.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за админ пакетите.',
    }
  }
}

async function submitAdminBundlePackage(
  input: BundlePackageInput,
): Promise<
  | { ok: true; packages: BundlePackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/bundle-packages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify(input),
    })
    const data = (await response.json()) as BundlePackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Пакетът не беше записан.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за запис на пакет.',
    }
  }
}

async function setAdminBundlePackageStatus(
  packageId: string,
  status: BundlePackageStatus,
): Promise<
  | { ok: true; packages: BundlePackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/bundle-packages/${encodeURIComponent(packageId)}/status`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({ status }),
      },
    )
    const data = (await response.json()) as BundlePackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Статусът на пакета не беше променен.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за промяна на пакет.',
    }
  }
}

async function deleteAdminBundlePackage(packageId: string): Promise<
  | { ok: true; packages: BundlePackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/bundle-packages/${encodeURIComponent(packageId)}`,
      {
        method: 'DELETE',
        credentials: 'include',
      },
    )
    const data = (await response.json()) as BundlePackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Пакетът не беше изтрит.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за изтриване на пакет.',
    }
  }
}

// Virtual item gift system (Етап 1) — ОТДЕЛЕН domain от
// loadAdminCoinPackages/submitAdminCoinPackage/etc по-горе (директен coin
// transfer каталог). Виж giftItemStore.ts (сървър) и CLAUDE.md брифа "не
// дублирай, не чупи".
type GiftItemsAdminResponse = { ok: boolean; items?: GiftItemSnapshot[]; totalChargedYellowCoins?: number; message?: string }

async function loadAdminGiftItems(): Promise<
  | { ok: true; items: GiftItemSnapshot[]; totalChargedYellowCoins: number }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/gift-items`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as GiftItemsAdminResponse

    if (!response.ok || !data.ok || !Array.isArray(data.items)) {
      return { ok: false, message: data.message ?? 'Подаръците не бяха заредени.' }
    }

    return { ok: true, items: data.items, totalChargedYellowCoins: data.totalChargedYellowCoins ?? 0 }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра за подаръците.' }
  }
}

async function submitAdminGiftItem(input: {
  giftItemId?: string | null
  name: string
  imageUrl: string
  price: number
  sortOrder: number
  isActive: boolean
}): Promise<
  | { ok: true; items: GiftItemSnapshot[]; totalChargedYellowCoins: number }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/gift-items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    })
    const data = (await response.json()) as GiftItemsAdminResponse

    if (!response.ok || !data.ok || !Array.isArray(data.items)) {
      return { ok: false, message: data.message ?? 'Подаръкът не беше записан.' }
    }

    return { ok: true, items: data.items, totalChargedYellowCoins: data.totalChargedYellowCoins ?? 0 }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра за запис на подарък.' }
  }
}

async function setAdminGiftItemStatus(
  giftItemId: string,
  isActive: boolean,
): Promise<
  | { ok: true; items: GiftItemSnapshot[]; totalChargedYellowCoins: number }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/gift-items/${encodeURIComponent(giftItemId)}/status`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ isActive }),
      },
    )
    const data = (await response.json()) as GiftItemsAdminResponse

    if (!response.ok || !data.ok || !Array.isArray(data.items)) {
      return { ok: false, message: data.message ?? 'Статусът не беше променен.' }
    }

    return { ok: true, items: data.items, totalChargedYellowCoins: data.totalChargedYellowCoins ?? 0 }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра за промяна на подарък.' }
  }
}

async function deleteAdminGiftItem(giftItemId: string): Promise<
  | { ok: true; items: GiftItemSnapshot[]; totalChargedYellowCoins: number }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/gift-items/${encodeURIComponent(giftItemId)}`,
      {
        method: 'DELETE',
        credentials: 'include',
      },
    )
    const data = (await response.json()) as GiftItemsAdminResponse

    if (!response.ok || !data.ok || !Array.isArray(data.items)) {
      return { ok: false, message: data.message ?? 'Подаръкът не беше изтрит.' }
    }

    return { ok: true, items: data.items, totalChargedYellowCoins: data.totalChargedYellowCoins ?? 0 }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра за изтриване на подарък.' }
  }
}

async function uploadAdminGiftItemImage(imageDataUrl: string): Promise<
  | { ok: true; imageUrl: string }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/gift-items/upload-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ imageDataUrl }),
    })
    const data = (await response.json()) as { ok: boolean; imageUrl?: string; message?: string }

    if (!response.ok || !data.ok || typeof data.imageUrl !== 'string') {
      return { ok: false, message: data.message ?? 'Снимката не беше качена.' }
    }

    return { ok: true, imageUrl: data.imageUrl }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра за качване на снимка.' }
  }
}

async function loadGiftItemCatalog(): Promise<
  | { ok: true; items: GiftItemSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/gift-items`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as GiftItemsAdminResponse

    if (!response.ok || !data.ok || !Array.isArray(data.items)) {
      return { ok: false, message: data.message ?? 'Подаръците не бяха заредени.' }
    }

    return { ok: true, items: data.items }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра за подаръците.' }
  }
}

async function sendGiftItem(
  recipientProfileId: string,
  giftItemId: string,
  requestId: string,
): Promise<
  | { ok: true; itemName: string; senderBalanceAfter: number }
  | { ok: false; message: string; code?: 'profile_blocked_by_viewer' | 'profile_blocked_viewer' }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/profile/${encodeURIComponent(recipientProfileId)}/send-gift-item`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ giftItemId, requestId }),
      },
    )
    const data = (await response.json()) as {
      ok: boolean
      giftItem?: GiftItemSnapshot
      senderBalanceAfter?: number
      message?: string
      code?: string
    }

    if (!response.ok || !data.ok) {
      // Блокиране (която и да е посока) — кодът стига до picker-а, за да
      // покаже съществуващия profile access block popup.
      const code = data.code === 'profile_blocked_by_viewer' || data.code === 'profile_blocked_viewer' ? data.code : undefined
      return { ok: false, message: data.message ?? 'Подаръкът не беше изпратен.', ...(code ? { code } : {}) }
    }

    return {
      ok: true,
      itemName: data.giftItem?.name ?? '',
      senderBalanceAfter: data.senderBalanceAfter ?? 0,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра за изпращане на подарък.' }
  }
}

async function markGiftItemDeliveryShown(transactionId: string): Promise<void> {
  try {
    await fetch(
      `${getApiBaseUrl()}/api/gift-items/deliveries/${encodeURIComponent(transactionId)}/mark-shown`,
      {
        method: 'POST',
        credentials: 'include',
      },
    )
  } catch {
    // best-effort — следващ WS connect ще донесе pending delivery-то отново, не е критично
  }
}

// "Подари авоари" ACK (§9/§10.C в брифа) — mirror на markGiftItemDeliveryShown
// по-горе. best-effort fire-and-forget: ако response-ът се загуби (network
// error), notification-ът остава unread server-side и просто ще дойде
// отново при следващ WS connect/bootstrap — idempotent retry, established
// pattern, не критична грешка.
async function acknowledgePaidGiftNotification(
  purchaseId: string,
  purchaseType: 'coin' | 'vip' | 'bundle',
): Promise<void> {
  try {
    await fetch(
      `${getApiBaseUrl()}/api/paid-gift-notifications/${purchaseType}/${encodeURIComponent(purchaseId)}/ack`,
      {
        method: 'POST',
        credentials: 'include',
      },
    )
  } catch {
    // best-effort — следващ WS connect ще донесе notification-а отново, не е критично
  }
}

// Фаза 9 — mirror на acknowledgePaidGiftNotification по-горе, за
// campaign_reward_notifications. Best-effort fire-and-forget (§8: "При
// временна мрежова грешка... не приемай локално скриване за доказателство,
// че известието е успешно потвърдено на сървъра") — при грешка редът
// остава 'pending' server-side, ще бъде доставен пак при следващ connect.
async function acknowledgeCampaignRewardNotification(notificationId: string): Promise<void> {
  try {
    await fetch(
      `${getApiBaseUrl()}/api/campaign-reward-notifications/${encodeURIComponent(notificationId)}/ack`,
      {
        method: 'POST',
        credentials: 'include',
      },
    )
  } catch {
    // best-effort — следващ WS connect ще донесе известието отново, не е критично
  }
}

async function loadLobbyPackages(): Promise<
  | { ok: true; packages: CoinPackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/lobby/packages`, {
      method: 'GET',
    })
    const data = (await response.json()) as CoinPackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Лоби офертите не бяха заредени.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за лоби оферти.',
    }
  }
}

async function setAdminCoinPackageLobbyVisibility(
  packageId: string,
  showInLobby: boolean,
): Promise<
  | { ok: true; packages: CoinPackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/coin-packages/${encodeURIComponent(packageId)}/lobby`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({ showInLobby }),
      },
    )
    const data = (await response.json()) as CoinPackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Лоби видимостта не беше променена.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за промяна на лоби видимост.',
    }
  }
}

async function setAdminCoinPackageTopOffer(
  packageId: string,
  isTopOffer: boolean,
): Promise<
  | { ok: true; packages: CoinPackageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/coin-packages/${encodeURIComponent(packageId)}/top-offer`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({ isTopOffer }),
      },
    )
    const data = (await response.json()) as CoinPackagesResponse

    if (!response.ok || !data.ok || !Array.isArray(data.packages)) {
      return {
        ok: false,
        message: data.message ?? 'Топ офертата не беше променена.',
      }
    }

    return {
      ok: true,
      packages: data.packages,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за промяна на топ оферта.',
    }
  }
}

async function readFriendshipsResponse(response: Response): Promise<FriendshipsResponse> {
  try {
    return (await response.json()) as FriendshipsResponse
  } catch {
    return {
      ok: false,
      message: 'Невалиден отговор от сървъра.',
    }
  }
}

async function loadFriendships(): Promise<
  | { ok: true; friendships: FriendshipsSnapshot }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/friends`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = await readFriendshipsResponse(response)

    if (!response.ok || !data.ok || !data.friendships) {
      return {
        ok: false,
        message: data.message ?? 'Приятелите не бяха заредени.',
      }
    }

    return {
      ok: true,
      friendships: data.friendships,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за приятели.',
    }
  }
}

async function submitFriendRequest(profileId: string): Promise<
  | { ok: true; friendships: FriendshipsSnapshot }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/friends/request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify({ profileId }),
    })
    const data = await readFriendshipsResponse(response)

    if (!response.ok || !data.ok || !data.friendships) {
      return {
        ok: false,
        message: data.message ?? 'Поканата не беше изпратена.',
      }
    }

    return {
      ok: true,
      friendships: data.friendships,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за приятели.',
    }
  }
}

async function submitFriendAction(
  friendshipId: string,
  action: 'accept' | 'reject' | 'cancel' | 'remove',
): Promise<
  | { ok: true; friendships: FriendshipsSnapshot }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/friends/${encodeURIComponent(friendshipId)}/${action}`,
      {
        method: 'POST',
        credentials: 'include',
      },
    )
    const data = await readFriendshipsResponse(response)

    if (!response.ok || !data.ok || !data.friendships) {
      return {
        ok: false,
        message: data.message ?? 'Поканата не беше обработена.',
      }
    }

    return {
      ok: true,
      friendships: data.friendships,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за приятели.',
    }
  }
}

async function submitProfileBlock(
  profileId: string,
): Promise<{ blocked: boolean } | { ok: false; message: string; limitReached?: true; protectedStaffProfile?: true }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/profiles/${encodeURIComponent(profileId)}/block`, {
      method: 'POST',
      credentials: 'include',
    })
    const data = await response.json() as {
      ok?: boolean
      blocked?: boolean
      message?: string
      limitReached?: boolean
      code?: string
    }

    // Server отказва блокиране на профил от екипа на Pika.bg (pika_team /
    // marketing). Централен informational popup за ВСИЧКИ block entry
    // points (lobby/in-game profile popup + access-denial popup-и) —
    // извикващите само освобождават loading state без дублиран inline текст.
    if (data.code === PROTECTED_STAFF_PROFILE_ERROR_CODE) {
      const message = data.message ?? PROTECTED_STAFF_PROFILE_BLOCK_MESSAGE
      showProtectedStaffBlockNotice(message)
      return { ok: false, message, protectedStaffProfile: true }
    }

    if (!response.ok || !data.ok) {
      return {
        ok: false,
        message: data.message ?? 'Операцията не успя.',
        ...(data.limitReached ? { limitReached: true as const } : {}),
      }
    }

    return { blocked: data.blocked ?? false }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function readChatConversationsResponse(
  response: Response,
): Promise<ChatConversationsResponse> {
  try {
    return (await response.json()) as ChatConversationsResponse
  } catch {
    return {
      ok: false,
      message: 'Невалиден отговор от сървъра.',
    }
  }
}

async function readChatMessagesResponse(
  response: Response,
): Promise<ChatMessagesResponse> {
  try {
    return (await response.json()) as ChatMessagesResponse
  } catch {
    return {
      ok: false,
      message: 'Невалиден отговор от сървъра.',
    }
  }
}

async function loadChatConversations(includeArchived = false): Promise<
  | { ok: true; conversations: ChatConversationSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/chat/conversations${includeArchived ? '?archived=1' : ''}`,
      {
        method: 'GET',
        credentials: 'include',
      },
    )
    const data = await readChatConversationsResponse(response)

    if (!response.ok || !data.ok || !Array.isArray(data.conversations)) {
      return {
        ok: false,
        message: data.message ?? 'Разговорите не бяха заредени.',
      }
    }

    return {
      ok: true,
      conversations: data.conversations,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за чат.',
    }
  }
}

async function startPikaSupportChat(recipientProfileId: string): Promise<
  | { ok: true; friendshipId: string }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/chat/pika-support/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify({ recipientProfileId }),
    })
    const data = await response.json().catch(() => ({})) as {
      ok?: boolean
      message?: string
      friendshipId?: string
    }

    if (!response.ok || !data.ok || typeof data.friendshipId !== 'string') {
      return {
        ok: false,
        message: data.message ?? 'Разговорът не беше започнат.',
      }
    }

    return {
      ok: true,
      friendshipId: data.friendshipId,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за чат.',
    }
  }
}

// Атомарен start+send за ПЪРВОТО vip_dm съобщение (виж §4/§9 в task
// spec-а) — заменя старото startVipDmChat (create-only, без съобщение).
// Server-side get-or-create vip_dm + insert съобщение стават в 1 SQLite
// транзакция (chatStore.startVipDmConversationWithMessage); ако insert-ът
// се провали, нов vip_dm ред не остава persistent.
async function startVipDmFirstMessage(
  recipientProfileId: string,
  body: string,
  imageDataUrl?: string | null,
): Promise<
  | { ok: true; conversation: ChatConversationSnapshot; messages: ChatMessageSnapshot[]; newMessage?: ChatMessageSnapshot }
  | { ok: false; message: string; code?: ChatMessagesResponse['code']; mutedUntil?: string; reason?: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/chat/vip-dm/start-with-message`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify(
        imageDataUrl ? { recipientProfileId, body, imageDataUrl } : { recipientProfileId, body },
      ),
    })
    const data = await readChatMessagesResponse(response)

    if (
      !response.ok ||
      !data.ok ||
      !data.conversation ||
      !Array.isArray(data.messages)
    ) {
      return {
        ok: false,
        message: formatPersonalChatError(data),
        code: data.code,
        mutedUntil: data.mutedUntil,
        reason: data.reason,
      }
    }

    return {
      ok: true,
      conversation: data.conversation,
      messages: data.messages,
      newMessage: data.newMessage,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за чат.',
    }
  }
}

async function loadChatMessages(
  friendshipId: string,
  beforeCursor: string | null = null,
): Promise<
  | { ok: true; messages: ChatMessageSnapshot[]; hasMore: boolean }
  | { ok: false; message: string }
> {
  try {
    const qs = beforeCursor !== null ? `?before=${encodeURIComponent(beforeCursor)}` : ''
    const response = await fetch(
      `${getApiBaseUrl()}/api/chat/${encodeURIComponent(friendshipId)}/messages${qs}`,
      {
        method: 'GET',
        credentials: 'include',
      },
    )
    const data = await readChatMessagesResponse(response)

    if (!response.ok || !data.ok || !Array.isArray(data.messages)) {
      return {
        ok: false,
        message: data.message ?? 'Съобщенията не бяха заредени.',
      }
    }

    return {
      ok: true,
      messages: data.messages,
      hasMore: data.hasMore ?? false,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за чат.',
    }
  }
}

// Модерация на общия лайв чат в лобито — само пълен admin (сървърът проверява
// ролята НА МОМЕНТА, виж handleLobbyChatDeleteRequest в server/src/index.ts).
// UI обновяването идва по WS (lobby_chat_message_deleted broadcast до всички
// абонирани, вкл. самия admin), затова тук не правим оптимистично премахване.
async function deleteLobbyChatMessage(messageId: string): Promise<void> {
  try {
    await fetch(
      `${getApiBaseUrl()}/api/lobby-chat/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'DELETE',
        credentials: 'include',
      },
    )
  } catch {
    // Мълчаливо: липса на връзка тук не е критична — admin може да опита пак.
  }
}

/**
 * Единственият path, който маркира разговор като прочетен — и на сървъра
 * (source of truth за shouldNotify при бъдещи съобщения), и локално в
 * chat popup опашката. Реда е строго: сървърна заявка ПЪРВО; локалният
 * queue reset (chatMessageNotification.markRead) се извиква САМО при
 * потвърден успех — иначе клиентът би "забравил" за непрочетена поредица,
 * докато сървърът все още я смята за непрочетена, и следващо съобщение от
 * същия подател грешно би получило shouldNotify=false (защото сървърът вече
 * знае, че получателят реално е видял разговора).
 *
 * Reuse-ва се от: явния "маркирай прочетено" клик в чат списъка
 * (onChatMarkRead) И от chat_message_received handler-а, когато съобщението
 * пристига докато разговорът с подателя вече е отворен и видим.
 */
async function markChatConversationRead(friendshipId: string): Promise<boolean> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/chat/${encodeURIComponent(friendshipId)}/read`, {
      method: 'POST',
      credentials: 'include',
    })

    if (!response.ok) {
      return false
    }

    chatMessageNotification.markRead(friendshipId)
    return true
  } catch {
    return false
  }
}

async function sendChatMessage(
  friendshipId: string,
  body: string,
  imageDataUrl?: string | null,
): Promise<
  | {
      ok: true
      conversation: ChatConversationSnapshot
      messages: ChatMessageSnapshot[]
      hasMore: boolean
      newMessage?: ChatMessageSnapshot
    }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/chat/${encodeURIComponent(friendshipId)}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify(
          imageDataUrl ? { body, imageDataUrl } : { body },
        ),
      },
    )
    const data = await readChatMessagesResponse(response)

    if (
      !response.ok ||
      !data.ok ||
      !data.conversation ||
      !Array.isArray(data.messages)
    ) {
      if (data.code) {
        return {
          ok: false,
          message: formatPersonalChatError(data),
        }
      }
      return {
        ok: false,
        message: data.message ?? 'Съобщението не беше изпратено.',
      }
    }

    return {
      ok: true,
      conversation: data.conversation,
      messages: data.messages,
      hasMore: data.hasMore ?? false,
      newMessage: data.newMessage,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за чат.',
    }
  }
}

/**
 * Изтрива СОБСТВЕНО лично съобщение (и за двамата участници). Сървърът сам
 * установява авторството от сесията; тук се подават само friendshipId и
 * messageId. Без оптимистично локално премахване — извикващият премахва
 * съобщението само при ok: true.
 */
async function deleteChatMessage(
  friendshipId: string,
  messageId: string,
): Promise<
  | { ok: true; conversation: ChatConversationSnapshot | null }
  | { ok: false; message: string; code?: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/chat/${encodeURIComponent(friendshipId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'DELETE',
        credentials: 'include',
      },
    )
    const data = await readChatMessagesResponse(response)

    if (!response.ok || !data.ok) {
      return {
        ok: false,
        message: data.message ?? 'Съобщението не беше изтрито.',
        code: data.code,
      }
    }

    return { ok: true, conversation: data.conversation ?? null }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за чат.',
    }
  }
}

/**
 * Окончателно изтрива целия личен разговор (за двамата участници). Сървърът
 * сам проверява участието от сесията; подава се само friendshipId. Без
 * оптимистично локално изчистване — извикващият чисти само при ok: true.
 */
async function deleteChatConversation(
  friendshipId: string,
): Promise<
  | { ok: true; conversation: ChatConversationSnapshot | null }
  | { ok: false; message: string; code?: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/chat/${encodeURIComponent(friendshipId)}/messages`,
      {
        method: 'DELETE',
        credentials: 'include',
      },
    )
    const data = await readChatMessagesResponse(response)

    if (!response.ok || !data.ok) {
      return {
        ok: false,
        message: data.message ?? 'Разговорът не беше изтрит.',
        code: data.code,
      }
    }

    return { ok: true, conversation: data.conversation ?? null }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за чат.',
    }
  }
}

type SupportMessagesApiResponse = {
  ok: boolean
  messages?: SupportMessageSnapshot[]
  unreadCount?: number
  message?: string
}

type SupportConversationsApiResponse = {
  ok: boolean
  conversations?: SupportConversationSnapshot[]
  message?: string
}

type AdminGuestContactMessagesApiResponse = {
  ok: boolean
  messages?: GuestContactMessageListItem[]
  message?: string
}

type GuestContactApiResponse = {
  ok: boolean
  message?: string
}

async function loadSupportMessages(): Promise<
  | { ok: true; messages: SupportMessageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/support/messages`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as SupportMessagesApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.messages)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане.' }
    }
    return { ok: true, messages: data.messages }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function sendSupportMessage(body: string, imageDataUrl?: string | null): Promise<
  | { ok: true; messages: SupportMessageSnapshot[] }
  | { ok: false; code?: string; remainingMinutes?: number; message?: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/support/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ body, website: '', ...(imageDataUrl ? { imageDataUrl } : {}) }),
    })
    const data = (await response.json()) as SupportMessagesApiResponse & { code?: string; remainingMinutes?: number }
    if (!response.ok || !data.ok) {
      return { ok: false, code: data.code, remainingMinutes: data.remainingMinutes, message: data.message }
    }
    if (!Array.isArray(data.messages)) {
      return { ok: false, message: 'Грешка при изпращане.' }
    }
    return { ok: true, messages: data.messages }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function sendGuestContactMessage(input: GuestContactFormInput): Promise<
  | { ok: true; message: string }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/contact/guest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    const data = (await response.json()) as GuestContactApiResponse

    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Съобщението не беше изпратено.' }
    }

    return { ok: true, message: data.message ?? 'Благодарим! Съобщението беше изпратено.' }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminSupportConversations(filter: 'active' | 'archived' = 'active'): Promise<
  | { ok: true; conversations: SupportConversationSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/support/admin/conversations?filter=${filter}`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as SupportConversationsApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.conversations)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане.' }
    }
    return { ok: true, conversations: data.conversations }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminGuestContactMessages(): Promise<
  | { ok: true; messages: GuestContactMessageListItem[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/guest-contact/messages`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as AdminGuestContactMessagesApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.messages)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане.' }
    }
    return { ok: true, messages: data.messages }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

type AdminMonitoringApiResponse = {
  ok: boolean
  snapshot?: MonitoringSnapshot
  message?: string
}

async function loadAdminMonitoring(): Promise<
  | { ok: true; snapshot: MonitoringSnapshot }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/monitoring/current`, {
      method: 'GET',
      credentials: 'include',
    })
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп до мониторинга.', forbidden: true }
    }
    if (response.status === 503) {
      return { ok: false, message: 'Мониторингът временно не е наличен.' }
    }
    const data = (await response.json()) as AdminMonitoringApiResponse
    if (!response.ok || !data.ok || !data.snapshot) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на мониторинга.' }
    }
    return { ok: true, snapshot: data.snapshot }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

function isWsConnectionsResult(data: unknown): data is WsConnectionsResult {
  if (data === null || typeof data !== 'object') return false
  const d = data as Record<string, unknown>
  if (!Array.isArray(d['entries'])) return false
  const sm = d['summary']
  if (sm === null || typeof sm !== 'object') return false
  const s = sm as Record<string, unknown>
  return (
    typeof s['registrySize'] === 'number' &&
    typeof s['openSocketCount'] === 'number' &&
    typeof s['connectedStateCount'] === 'number' &&
    typeof s['uniqueOnlineProfiles'] === 'number' &&
    typeof s['guestOpenSockets'] === 'number' &&
    typeof s['authenticatedOpenSockets'] === 'number' &&
    typeof s['profilesWithMultipleOpenSockets'] === 'number'
  )
}

async function loadAdminConnections(): Promise<
  | { ok: true; result: WsConnectionsResult }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/monitoring/connections`, {
      method: 'GET',
      credentials: 'include',
    })
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп.', forbidden: true }
    }
    const data = await response.json() as { ok?: boolean; message?: string } & Record<string, unknown>
    if (!response.ok || data['ok'] !== true) {
      return { ok: false, message: (data['message'] as string | undefined) ?? 'Грешка при зареждане на връзките.' }
    }
    if (!isWsConnectionsResult(data)) {
      return { ok: false, message: 'Невалиден формат на отговора за WS връзки.' }
    }
    return { ok: true, result: data }
  } catch {
    return { ok: false, message: 'Няма връзка.' }
  }
}

async function loadAdminRegisteredProfiles(period: 'today' | 'yesterday' | 'all', page?: number): Promise<
  | { ok: true; rows: AdminRegisteredProfileRow[]; totalCount?: number; page?: number }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const pageQuery = period === 'all' ? `&page=${encodeURIComponent(String(page ?? 1))}` : ''
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/registered-profiles?period=${encodeURIComponent(period)}${pageQuery}`,
      { method: 'GET', credentials: 'include' },
    )
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп.', forbidden: true }
    }
    const data = (await response.json()) as { ok?: boolean; message?: string; rows?: unknown; totalCount?: number; page?: number }
    if (!response.ok || data.ok !== true || !Array.isArray(data.rows)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на регистрираните профили.' }
    }
    return { ok: true, rows: data.rows as AdminRegisteredProfileRow[], totalCount: data.totalCount, page: data.page }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

/** Detailed "Свързани профили" за profile popup risk секцията (само пълен admin). */
async function loadAdminProfileRiskDetail(profileId: string): Promise<
  | { ok: true; linkedProfiles: AdminProfileLinkedProfileRow[] }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(profileId)}/risk-detail`,
      { method: 'GET', credentials: 'include' },
    )
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп.', forbidden: true }
    }
    const data = (await response.json()) as { ok?: boolean; message?: string; linkedProfiles?: unknown }
    if (!response.ok || data.ok !== true || !Array.isArray(data.linkedProfiles)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на свързаните профили.' }
    }
    return { ok: true, linkedProfiles: data.linkedProfiles as AdminProfileLinkedProfileRow[] }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

/** "Провери отново" — forced recheck (само пълен admin). */
async function submitAdminProfileRiskRecheck(profileId: string): Promise<
  | { ok: true; riskDetected: boolean; linkedProfilesCount: number }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(profileId)}/risk-recheck`,
      { method: 'POST', credentials: 'include' },
    )
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп.', forbidden: true }
    }
    const data = (await response.json()) as { ok?: boolean; message?: string; riskDetected?: boolean; linkedProfilesCount?: number }
    if (!response.ok || data.ok !== true) {
      return { ok: false, message: data.message ?? 'Грешка при повторната проверка.' }
    }
    return { ok: true, riskDetected: data.riskDetected ?? false, linkedProfilesCount: data.linkedProfilesCount ?? 0 }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminCpuIncidents(): Promise<
  | { ok: true; incidents: CpuIncidentSummary[] }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/monitoring/cpu-incidents`, {
      method: 'GET',
      credentials: 'include',
    })
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп.', forbidden: true }
    }
    if (response.status === 503) {
      return { ok: false, message: 'CPU инцидентите временно не са налични.' }
    }
    const data = (await response.json()) as { ok?: boolean; message?: string; incidents?: unknown }
    if (!response.ok || data.ok !== true || !Array.isArray(data.incidents)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на CPU инцидентите.' }
    }
    return { ok: true, incidents: data.incidents as CpuIncidentSummary[] }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminCpuIncidentDetail(incidentId: number): Promise<
  | { ok: true; detail: CpuIncidentDetail }
  | { ok: false; message: string; forbidden?: boolean }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/monitoring/cpu-incidents/${encodeURIComponent(String(incidentId))}`,
      { method: 'GET', credentials: 'include' },
    )
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп.', forbidden: true }
    }
    if (response.status === 404) {
      return { ok: false, message: 'Инцидентът не беше намерен.' }
    }
    const data = (await response.json()) as {
      ok?: boolean
      message?: string
      summary?: unknown
      timeline?: unknown
      spikeSamples?: unknown
    }
    if (!response.ok || data.ok !== true || !data.summary || !Array.isArray(data.timeline)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на детайлите.' }
    }
    return {
      ok: true,
      detail: {
        summary: data.summary as CpuIncidentDetail['summary'],
        timeline: data.timeline as CpuIncidentDetail['timeline'],
        spikeSamples: Array.isArray(data.spikeSamples) ? (data.spikeSamples as CpuIncidentDetail['spikeSamples']) : [],
      },
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

let monitoringIntervalId: ReturnType<typeof setInterval> | null = null
let monitoringGeneration = 0
let monitoringFetchInFlightGeneration: number | null = null

function startMonitoringPolling(): void {
  if (monitoringIntervalId !== null) return
  const runOnePoll = (gen: number): void => {
    if (monitoringFetchInFlightGeneration === gen) return
    monitoringFetchInFlightGeneration = gen
    void (async () => {
      try {
        const [monResult, connResult] = await Promise.all([
          loadAdminMonitoring(),
          loadAdminConnections(),
        ])
        if (gen !== monitoringGeneration) return
        if (!monResult.ok && monResult.forbidden) {
          // Ролята е отнета междувременно (напр. subadmin revoke-нат, докато
          // е бил на "Сървър") — backend вече отказва; безопасно връщаме UI.
          lobby.forceLeaveAdminScreenForbidden('Достъпът до администраторския панел беше отнет.')
          return
        }
        if (monResult.ok) {
          lobby.setAdminMonitoringSnapshot(monResult.snapshot)
        } else {
          lobby.setAdminMonitoringError(monResult.message)
        }
        if (connResult.ok) {
          lobby.setAdminWsConnections(connResult.result)
        }
      } finally {
        if (monitoringFetchInFlightGeneration === gen) {
          monitoringFetchInFlightGeneration = null
        }
      }
    })()
  }
  runOnePoll(monitoringGeneration)
  monitoringIntervalId = setInterval(() => {
    runOnePoll(monitoringGeneration)
  }, 5_000)
}

function stopMonitoringPolling(): void {
  if (monitoringIntervalId === null) return
  clearInterval(monitoringIntervalId)
  monitoringIntervalId = null
  monitoringGeneration++
  monitoringFetchInFlightGeneration = null
}

// ─── "Информация" family — лек role-check polling (без monitoring/stats заявки) ──
//
// За разлика от "Сървър" (чиито 5s tick-ове и без друго дърпат реални данни,
// така че forbidden се засича като страничен ефект), екраните "Информация"
// (stats/visitors/visitor-sources/payments/payment-detail) нямат собствен
// polling — веднъж заредени, си стоят статично. За да засечем subadmin
// revoke, докато потребителят просто седи на "Информация" без действие,
// пускаме единствено /api/auth/me (вече съществуващ, лек endpoint — само
// session lookup, без stats/monitoring агрегации) на същия 5s интервал.

async function loadCurrentAccountRole(): Promise<{ ok: true; role: string | null } | { ok: false }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/auth/me`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = await readAuthResponse(response)
    if (!data.ok) return { ok: false }
    return { ok: true, role: data.session?.account.role ?? null }
  } catch {
    return { ok: false }
  }
}

let adminInfoAccessIntervalId: ReturnType<typeof setInterval> | null = null
let adminInfoAccessGeneration = 0
let adminInfoAccessFetchInFlightGeneration: number | null = null

function startAdminInfoAccessPolling(): void {
  if (adminInfoAccessIntervalId !== null) return
  const runOnePoll = (gen: number): void => {
    if (adminInfoAccessFetchInFlightGeneration === gen) return
    adminInfoAccessFetchInFlightGeneration = gen
    void (async () => {
      try {
        const result = await loadCurrentAccountRole()
        // Ако polling-ът е бил спрян/рестартиран междувременно (напр.
        // потребителят вече е напуснал "Информация"), generation-ът вече не
        // съвпада — резултатът е stale, изхвърляме го без да пренасочваме.
        if (gen !== adminInfoAccessGeneration) return
        if (!result.ok) return // мрежова грешка — не е доказателство за отнет достъп
        if (result.role !== 'admin' && result.role !== 'subadmin') {
          lobby.forceLeaveAdminScreenForbidden('Достъпът до администраторския панел беше отнет.')
        }
      } finally {
        if (adminInfoAccessFetchInFlightGeneration === gen) {
          adminInfoAccessFetchInFlightGeneration = null
        }
      }
    })()
  }
  runOnePoll(adminInfoAccessGeneration)
  adminInfoAccessIntervalId = setInterval(() => {
    runOnePoll(adminInfoAccessGeneration)
  }, 5_000)
}

function stopAdminInfoAccessPolling(): void {
  if (adminInfoAccessIntervalId === null) return
  clearInterval(adminInfoAccessIntervalId)
  adminInfoAccessIntervalId = null
  adminInfoAccessGeneration++
  adminInfoAccessFetchInFlightGeneration = null
}

function isFiniteNonNegative(v: unknown): v is number {
  return typeof v === 'number' && isFinite(v) && v >= 0
}

function isFinitePositive(v: unknown): v is number {
  return typeof v === 'number' && isFinite(v) && v > 0
}

function isFiniteNumberOrNull(v: unknown): v is number | null {
  return v === null || (typeof v === 'number' && isFinite(v))
}

function validateHistoryPoint(p: unknown): p is MonitoringHistoryResult['points'][number] {
  if (p === null || typeof p !== 'object') return false
  const r = p as Record<string, unknown>
  return (
    isFinitePositive(r.t) &&
    isFiniteNumberOrNull(r.serverCpu) &&
    isFiniteNumberOrNull(r.nodeCpu) &&
    isFiniteNonNegative(r.ramUsedMb) &&
    isFiniteNonNegative(r.ramPercent) &&
    isFiniteNonNegative(r.rssMb) &&
    isFiniteNonNegative(r.wsConns) &&
    isFiniteNonNegative(r.onlinePlayers) &&
    isFiniteNonNegative(r.activeRooms) &&
    isFiniteNonNegative(r.mmWaiters)
  )
}

function validateHistoryPeaks(pk: unknown): pk is MonitoringHistoryResult['peaks'] {
  if (pk === null || typeof pk !== 'object') return false
  const r = pk as Record<string, unknown>
  return (
    isFiniteNumberOrNull(r.serverCpu) &&
    isFiniteNumberOrNull(r.nodeCpu) &&
    isFiniteNonNegative(r.ramUsedMb) &&
    isFiniteNonNegative(r.ramPercent) &&
    isFiniteNonNegative(r.rssMb) &&
    isFiniteNonNegative(r.wsConns) &&
    isFiniteNonNegative(r.onlinePlayers) &&
    isFiniteNonNegative(r.activeRooms) &&
    isFiniteNonNegative(r.mmWaiters)
  )
}

function validatePeakMoment(m: unknown): m is MonitoringHistoryResult['peakMoments']['wsConns'] {
  if (m === null || typeof m !== 'object') return false
  const r = m as Record<string, unknown>
  return (
    isFiniteNonNegative(r.value) &&
    (r.sampledAt === null || isFinitePositive(r.sampledAt))
  )
}

function validatePeakMoments(pm: unknown): pm is MonitoringHistoryResult['peakMoments'] {
  if (pm === null || typeof pm !== 'object') return false
  const r = pm as Record<string, unknown>
  return (
    validatePeakMoment(r.wsConns) &&
    validatePeakMoment(r.onlinePlayers) &&
    validatePeakMoment(r.activeRooms) &&
    validatePeakMoment(r.mmWaiters)
  )
}

async function loadAdminMonitoringHistory(
  window: HistoryWindow,
  signal: AbortSignal,
): Promise<{ ok: true; result: MonitoringHistoryResult } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/monitoring/history?window=${encodeURIComponent(window)}`,
      { method: 'GET', credentials: 'include', signal },
    )
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп до мониторинга.' }
    }
    if (response.status === 503) {
      return { ok: false, message: 'Историята временно не е налична.' }
    }
    const data = (await response.json()) as Record<string, unknown>
    if (!response.ok || data.ok !== true) {
      const msg = typeof data.message === 'string' ? data.message : 'Грешка при зареждане на историята.'
      return { ok: false, message: msg }
    }
    if (!isValidHistoryWindow(data.window)) {
      return { ok: false, message: 'Невалиден формат на историята.' }
    }
    if (!Array.isArray(data.points)) {
      return { ok: false, message: 'Невалиден формат на историята.' }
    }
    for (const pt of data.points) {
      if (!validateHistoryPoint(pt)) {
        return { ok: false, message: 'Невалиден формат на историята.' }
      }
    }
    if (!validateHistoryPeaks(data.peaks)) {
      return { ok: false, message: 'Невалиден формат на историята.' }
    }
    if (!validatePeakMoments(data.peakMoments)) {
      return { ok: false, message: 'Невалиден формат на историята.' }
    }
    const result: MonitoringHistoryResult = {
      window: data.window,
      points: data.points,
      peaks: data.peaks as MonitoringHistoryResult['peaks'],
      peakMoments: data.peakMoments as MonitoringHistoryResult['peakMoments'],
    }
    return { ok: true, result }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, message: '__aborted__' }
    }
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

let historyGeneration = 0
let historyAbortController: AbortController | null = null

function fetchAdminHistory(window: HistoryWindow): void {
  const gen = historyGeneration
  // set loading synchronously before the first render — no blank intermediate frame
  lobby.setAdminHistoryLoading(true)
  const controller = new AbortController()
  historyAbortController = controller
  void (async () => {
    try {
      const result = await loadAdminMonitoringHistory(window, controller.signal)
      if (gen !== historyGeneration) return
      if (!result.ok && result.message === '__aborted__') return
      if (result.ok) {
        lobby.setAdminHistoryResult(result.result)
      } else {
        lobby.setAdminHistoryError(result.message)
      }
    } finally {
      if (historyAbortController === controller) {
        historyAbortController = null
      }
    }
  })()
}

function invalidateHistoryGeneration(): void {
  historyGeneration++
  if (historyAbortController !== null) {
    historyAbortController.abort()
    historyAbortController = null
  }
}

async function markAdminGuestContactMessageRead(messageId: string): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/guest-contact/messages/${encodeURIComponent(messageId)}/read`,
      { method: 'PATCH', credentials: 'include' },
    )
    const data = (await response.json()) as { ok: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Съобщението не беше маркирано като прочетено.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadAdminSupportMessages(profileId: string): Promise<
  | { ok: true; messages: SupportMessageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/support/admin/messages/${encodeURIComponent(profileId)}`,
      { method: 'GET', credentials: 'include' },
    )
    const data = (await response.json()) as SupportMessagesApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.messages)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане.' }
    }
    return { ok: true, messages: data.messages }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function sendAdminSupportReply(profileId: string, body: string, imageDataUrl?: string | null): Promise<
  | { ok: true; messages: SupportMessageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/support/admin/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ profileId, body, ...(imageDataUrl ? { imageDataUrl } : {}) }),
    })
    const data = (await response.json()) as SupportMessagesApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.messages)) {
      return { ok: false, message: data.message ?? 'Грешка при изпращане.' }
    }
    return { ok: true, messages: data.messages }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function deleteUserSupportConversation(): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/support/messages`, {
      method: 'DELETE',
      credentials: 'include',
    })
    const data = (await response.json()) as { ok: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Грешка при изтриване.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function archiveAdminSupportConversation(profileId: string): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/support/admin/conversations/${encodeURIComponent(profileId)}/archive`,
      { method: 'POST', credentials: 'include' },
    )
    const data = (await response.json()) as { ok: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Грешка при архивиране.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

// Кошчето в „Поддръжка“ — HARD DELETE на собствено admin съобщение (само
// собственическият акаунт; сървърът проверява права и авторство).
async function deleteAdminSupportMessage(messageId: string): Promise<
  | { ok: true; profileId: string; messages: SupportMessageSnapshot[] }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/support/admin/messages/${encodeURIComponent(messageId)}`,
      { method: 'DELETE', credentials: 'include' },
    )
    const data = (await response.json()) as { ok: boolean; message?: string; profileId?: string; messages?: SupportMessageSnapshot[] }
    if (!response.ok || !data.ok || typeof data.profileId !== 'string' || !Array.isArray(data.messages)) {
      return { ok: false, message: data.message ?? 'Съобщението не беше изтрито.' }
    }
    return { ok: true, profileId: data.profileId, messages: data.messages }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function unarchiveAdminSupportConversation(profileId: string): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/support/admin/conversations/${encodeURIComponent(profileId)}/unarchive`,
      { method: 'POST', credentials: 'include' },
    )
    const data = (await response.json()) as { ok: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Грешка при връщане в активни.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function submitProfileLike(
  profileId: string,
): Promise<{ ok: true; liked: boolean; likesCount: number } | { ok: false }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/profiles/${encodeURIComponent(profileId)}/like`, {
      method: 'POST',
      credentials: 'include',
    })
    const data = (await response.json()) as { ok: boolean; liked?: boolean; likesCount?: number }
    if (data.ok && typeof data.liked === 'boolean' && typeof data.likesCount === 'number') {
      return { ok: true, liked: data.liked, likesCount: data.likesCount }
    }
    return { ok: false }
  } catch {
    return { ok: false }
  }
}

type GiftCoinsSubmitResult =
  | {
      ok: true
      senderProfile: PlayerPublicProfileSnapshot
      recipientProfile: PlayerPublicProfileSnapshot
      pikaTeamDailyGiftLimitStatus?: { limit: number; used: number; remaining: number }
      marketingDailyGiftLimitStatus?: { limit: number; used: number; remaining: number }
    }
  | ({ ok: false; message: string } & GiftLimitErrorPayload)
  | {
      ok: false
      message: string
      code: 'PIKA_TEAM_DAILY_GIFT_LIMIT_EXCEEDED'
      limit: number
      used: number
      remaining: number
    }
  | {
      ok: false
      message: string
      code: 'MARKETING_DAILY_GIFT_LIMIT_EXCEEDED'
      limit: number
      used: number
      remaining: number
    }
  | { ok: false; message: string }

// Общо ядро за submitGiftCoins/submitGiftCoinsBypass по-долу — идентична
// fetch/response обработка и за двата gift endpoint-а (нормален friend gift
// и pika_team direct bypass), различава се само URL-ът и request body-то.
async function submitGiftCoinsToUrl(url: string, requestBody: Record<string, unknown>, amount: number): Promise<GiftCoinsSubmitResult> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify(requestBody),
    })
    const data = (await response.json()) as GiftCoinsResponse

    if (!response.ok || !data.ok || !data.senderProfile || !data.recipientProfile) {
      if (
        data.code === 'RECIPIENT_WINDOW_LIMIT_PARTIAL' ||
        data.code === 'RECIPIENT_WINDOW_LIMIT_FULL'
      ) {
        return {
          ok: false,
          message: data.message ?? 'Лимитът е достигнат.',
          code: data.code,
          receivedInWindow: data.receivedInWindow ?? 0,
          remainingAllowance: data.remainingAllowance ?? 0,
          attemptedAmount: data.attemptedAmount ?? amount,
          nextReleaseAt: data.nextReleaseAt ?? null,
          nextReleaseAmount: data.nextReleaseAmount ?? 0,
        }
      }
      if (data.code === 'PIKA_TEAM_DAILY_GIFT_LIMIT_EXCEEDED') {
        // Синхронизира stale modal informational status (limit/used/
        // remaining) от fresh server error payload — server е authoritative
        // gate за самия enforcement, а cached remaining в client state никога
        // не е блокирал request-а (виж gift form submit handler-а,
        // renderLobbyScreen.ts); тук само обновяваме показаните на
        // потребителя стойности след отказ, за да не остане stale след
        // Admin decrease. saveSessionCache directly (не syncLobbyWithAuthSession)
        // — избягва двоен render() в рамките на един gift attempt:
        // syncLobbyWithAuthSession() вика setDisplayName/setLocalAvatarUrl,
        // които ВИНАГИ render-ват вътрешно (createLobbyFlowController.ts),
        // а submitGiftCoinsCore вече ще извика render() веднага след като
        // получи този резултат обратно — displayName/avatarUrl не се
        // променят от gift response-а, значи няма нужда от техния sync тук.
        if (currentAuthSession !== null) {
          currentAuthSession = {
            ...currentAuthSession,
            pikaTeamDailyGiftLimitStatus: {
              limit: data.limit ?? 0,
              used: data.used ?? 0,
              remaining: data.remaining ?? 0,
            },
          }
          saveSessionCache(currentAuthSession)
        }

        return {
          ok: false,
          message: data.message ?? 'Достигнат е дневният лимит за подаряване на жълтици.',
          code: data.code,
          limit: data.limit ?? 0,
          used: data.used ?? 0,
          remaining: data.remaining ?? 0,
        }
      }
      // Mirror на PIKA_TEAM_DAILY_GIFT_LIMIT_EXCEEDED branch-а по-горе, но за
      // role='marketing' (отделен pool, виж yellowCoinGiftStore.ts).
      if (data.code === 'MARKETING_DAILY_GIFT_LIMIT_EXCEEDED') {
        if (currentAuthSession !== null) {
          currentAuthSession = {
            ...currentAuthSession,
            marketingDailyGiftLimitStatus: {
              limit: data.limit ?? 0,
              used: data.used ?? 0,
              remaining: data.remaining ?? 0,
            },
          }
          saveSessionCache(currentAuthSession)
        }

        return {
          ok: false,
          message: data.message ?? 'Достигнат е дневният лимит за подаряване на жълтици.',
          code: data.code,
          limit: data.limit ?? 0,
          used: data.used ?? 0,
          remaining: data.remaining ?? 0,
        }
      }
      return {
        ok: false,
        message: data.message ?? 'Подаръкът не беше изпратен.',
      }
    }

    if (currentAuthSession !== null) {
      currentAuthSession = {
        ...currentAuthSession,
        profile: data.senderProfile,
        // Informational refresh (limit/used/remaining) без глобален
        // rerender/session reload — виж CLAUDE.md "Profile gift UI".
        // undefined (не pika_team sender) оставя предишната стойност
        // непроменена, вместо да я изтрие.
        ...(data.pikaTeamDailyGiftLimitStatus !== undefined
          ? { pikaTeamDailyGiftLimitStatus: data.pikaTeamDailyGiftLimitStatus }
          : {}),
        ...(data.marketingDailyGiftLimitStatus !== undefined
          ? { marketingDailyGiftLimitStatus: data.marketingDailyGiftLimitStatus }
          : {}),
      }
      // saveSessionCache directly (не syncLobbyWithAuthSession) — избягва
      // двоен render() в рамките на един gift attempt (виж коментара на
      // PIKA_TEAM_DAILY_GIFT_LIMIT_EXCEEDED error branch-а по-горе за
      // пълния rationale). submitGiftCoinsCore вика render() веднага след
      // като получи този резултат обратно.
      saveSessionCache(currentAuthSession)
    }

    return {
      ok: true,
      senderProfile: data.senderProfile,
      recipientProfile: data.recipientProfile,
      pikaTeamDailyGiftLimitStatus: data.pikaTeamDailyGiftLimitStatus,
      marketingDailyGiftLimitStatus: data.marketingDailyGiftLimitStatus,
    }
  } catch {
    return {
      ok: false,
      message: 'Няма връзка със сървъра за подарък.',
    }
  }
}

async function submitGiftCoins(friendshipId: string, amount: number): Promise<GiftCoinsSubmitResult> {
  return submitGiftCoinsToUrl(
    `${getApiBaseUrl()}/api/friends/${encodeURIComponent(friendshipId)}/gift-coins`,
    { amount },
    amount,
  )
}

// pika_team friendship-gate bypass — mirror на submitGiftCoins по-горе,
// единствената разлика е endpoint-ът (/direct, адресиран по profileId
// вместо friendshipId) и че getSession auth-ва вместо friendship row.
// Server-side authoritative gate: isPikaTeamGiftFriendshipBypassSession
// (server/src/db/authStore.ts) — 403 за всеки session, който не е
// role='pika_team'.
async function submitGiftCoinsBypass(recipientProfileId: string, amount: number): Promise<GiftCoinsSubmitResult> {
  return submitGiftCoinsToUrl(
    `${getApiBaseUrl()}/api/friends/gift-coins/direct`,
    { recipientProfileId, amount },
    amount,
  )
}

async function fileToDataUrl(file: File): Promise<string> {
  return await readProfileImageFileAsDataUrl(file)
}

async function resizeImageToDataUrl(
  file: File,
  maxSize: number,
  quality: number,
): Promise<{ dataUrl: string; scale: number }> {
  const rawDataUrl = await fileToDataUrl(file)

  return await new Promise((resolve, reject) => {
    const img = new Image()
    img.addEventListener('error', () => reject(new Error('Снимката не можа да бъде заредена.')))
    img.addEventListener('load', () => {
      const scale = Math.min(1, maxSize / Math.max(img.naturalWidth, img.naturalHeight))
      const w = Math.round(img.naturalWidth * scale)
      const h = Math.round(img.naturalHeight * scale)

      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        resolve({ dataUrl: rawDataUrl, scale: 1 })
        return
      }
      ctx.drawImage(img, 0, 0, w, h)
      resolve({ dataUrl: canvas.toDataURL('image/jpeg', quality), scale })
    })
    img.src = rawDataUrl
  })
}

async function imageFileToServerUploadDataUrl(
  file: File,
  _options: { mode: 'gallery' },
): Promise<string> {
  const { dataUrl } = await resizeImageToDataUrl(file, 1600, 0.85)
  return dataUrl
}

async function submitProfileImageData(
  targetProfileId: string | null,
  endpoint: 'avatar' | 'gallery',
  imageDataUrl: string,
  crop?: AvatarCropSelection,
): Promise<AuthResponse> {
  const path = targetProfileId === null
    ? `/api/profile/me/${endpoint}`
    : `/api/admin/profiles/${encodeURIComponent(targetProfileId)}/${endpoint}`
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    credentials: 'include',
    body: JSON.stringify({
      imageDataUrl,
      ...(crop
        ? {
            cropX: crop.x,
            cropY: crop.y,
            cropSize: crop.size,
          }
        : {}),
    }),
  })
  const data = targetProfileId === null
    ? await readAuthResponse(response)
    : ((await response.json().catch(() => ({ ok: false, message: 'Невалиден отговор от сървъра.' }))) as AdminProfileResponse)

  if (!response.ok || !data.ok || (targetProfileId === null && !(data as AuthResponse).session)) {
    throw new Error(data.message ?? 'Профилът не беше обновен.')
  }

  return data as AuthResponse
}

async function deleteProfileGalleryImage(targetProfileId: string | null, imageId: string): Promise<string | null> {
  try {
    const path = targetProfileId === null
      ? `/api/profile/me/gallery/${encodeURIComponent(imageId)}`
      : `/api/admin/profiles/${encodeURIComponent(targetProfileId)}/gallery/${encodeURIComponent(imageId)}`
    const response = await fetch(
      `${getApiBaseUrl()}${path}`,
      {
        method: 'DELETE',
        credentials: 'include',
      },
    )
    const data = targetProfileId === null
      ? await readAuthResponse(response)
      : ((await response.json().catch(() => ({ ok: false, message: 'Невалиден отговор от сървъра.' }))) as AdminProfileResponse)

    if (!response.ok || !data.ok || (targetProfileId === null && !(data as AuthResponse).session)) {
      return data.message ?? 'Снимката не беше изтрита.'
    }

    if (targetProfileId === null) {
      currentAuthSession = (data as AuthResponse).session ?? currentAuthSession
      syncLobbyWithAuthSession()
    }
    return null
  } catch {
    return 'Няма връзка със сървъра за профили.'
  }
}

async function submitPresetAvatarUrl(targetProfileId: string | null, avatarUrl: string): Promise<string | null> {
  try {
    const path = targetProfileId === null
      ? '/api/profile/me'
      : `/api/admin/profiles/${encodeURIComponent(targetProfileId)}/avatar`
    const response = await fetch(`${getApiBaseUrl()}${path}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ avatarUrl }),
    })
    const data = targetProfileId === null
      ? await readAuthResponse(response)
      : ((await response.json().catch(() => ({ ok: false, message: 'Невалиден отговор от сървъра.' }))) as AdminProfileResponse)

    if (!response.ok || !data.ok || (targetProfileId === null && !(data as AuthResponse).session)) {
      return data.message ?? 'Аватарът не беше обновен.'
    }

    if (targetProfileId === null) {
      currentAuthSession = (data as AuthResponse).session ?? currentAuthSession
      syncLobbyWithAuthSession()
    }
    return null
  } catch {
    return 'Няма връзка със сървъра.'
  }
}

async function submitProfileNameChange(targetProfileId: string | null, displayName: string): Promise<string | null> {
  const validation = validateProfileDisplayName(displayName, {
    profileId: targetProfileId ?? currentAuthSession?.profile.profileId ?? null,
  })
  if (!validation.ok) {
    return validation.message
  }

  try {
    const path = targetProfileId === null
      ? '/api/profile/me/display-name'
      : `/api/admin/profiles/${encodeURIComponent(targetProfileId)}/display-name`
    const response = await fetch(`${getApiBaseUrl()}${path}`, {
      method: targetProfileId === null ? 'POST' : 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'include',
      body: JSON.stringify({ displayName: validation.canonicalDisplayName }),
    })
    const data = targetProfileId === null
      ? await readAuthResponse(response)
      : ((await response.json().catch(() => ({ ok: false, message: 'Невалиден отговор от сървъра.' }))) as AdminProfileResponse)

    if (!response.ok || !data.ok || (targetProfileId === null && !(data as AuthResponse).session)) {
      return data.message ?? 'Името не беше сменено.'
    }

    if (targetProfileId === null) {
      currentAuthSession = (data as AuthResponse).session ?? currentAuthSession
      syncLobbyWithAuthSession()
    }
    return null
  } catch {
    return 'Няма връзка със сървъра за смяна на име.'
  }
}

async function loadAdminTargetRole(
  profileId: string,
): Promise<{ ok: true; role: PlayerAccountRole | null } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(profileId)}/subadmin`,
      { method: 'GET', credentials: 'include' },
    )
    if (response.status === 403) {
      return { ok: false, message: 'Нямаш достъп.' }
    }
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; role?: PlayerAccountRole | null; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Ролята не можа да бъде заредена.' }
    }
    return { ok: true, role: data.role ?? null }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function adminGrantVip(
  targetProfileId: string,
  days: number,
): Promise<{ ok: true; profile: PlayerPublicProfileSnapshot } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(targetProfileId)}/vip-grant`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ days }),
      },
    )
    const data = (await response.json().catch(() => ({ ok: false, message: 'Невалиден отговор от сървъра.' }))) as AdminProfileResponse
    if (!response.ok || !data.ok || !data.profile) {
      return { ok: false, message: data.message ?? 'VIP не беше даден.' }
    }
    return { ok: true, profile: data.profile }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function adminGetActiveBan(
  targetProfileId: string,
): Promise<{ ok: true; activeBan: ActiveProfileBanSnapshot | null } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(targetProfileId)}/ban`,
      { method: 'GET', credentials: 'include' },
    )
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; activeBan?: ActiveProfileBanSnapshot | null; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Не успяхме да заредим бан статуса.' }
    }
    return { ok: true, activeBan: data.activeBan ?? null }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

// Фаза 8 (профилен popup "Кампании") — read-only, работи за собствен ИЛИ
// чужд разглеждан профил (виж getProfileAccessDenial server-side), затова
// НЕ е admin-only (за разлика от adminGetActiveBan по-горе). Mirror на
// loadProfileById-ия HTTP паттерн.
async function fetchProfileCampaignSummary(
  targetProfileId: string,
): Promise<{ ok: true; summary: PlayerCampaignProfileSummary | null } | { ok: false }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/profiles/${encodeURIComponent(targetProfileId)}/campaign-summary`,
      { method: 'GET', credentials: 'include' },
    )
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; summary?: PlayerCampaignProfileSummary | null }
    if (!response.ok || !data.ok) {
      return { ok: false }
    }
    return { ok: true, summary: data.summary ?? null }
  } catch {
    return { ok: false }
  }
}

async function adminBanProfile(
  targetProfileId: string,
  days: number,
  reason: string,
): Promise<{ ok: true; ban: ActiveProfileBanSnapshot } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(targetProfileId)}/ban`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ days, reason }),
      },
    )
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; ban?: ActiveProfileBanSnapshot; message?: string }
    if (!response.ok || !data.ok || !data.ban) {
      return { ok: false, message: data.message ?? 'Банът не беше приложен.' }
    }
    return { ok: true, ban: data.ban }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function adminUnbanProfile(
  targetProfileId: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(targetProfileId)}/ban`,
      { method: 'DELETE', credentials: 'include' },
    )
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Банът не беше премахнат.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

/**
 * Admin hard-delete UX/reliability fix (production report) — server-ът
 * връща { ok:true, pending:true|false, message? } (виж
 * handleAdminProfileHardDeleteRequest в index.ts): pending:true означава, че
 * target профилът в момента е реален участник в играеща се стая и
 * физическото DELETE FROM profiles е ОТЛОЖЕНО до края на текущия мач (виж
 * applyPendingModerationForRoomParticipants) — профилът СЪЩЕСТВУВА все още.
 * Преди този fix `pending` се четеше от response тялото, но НИКОГА не се
 * връщаше нагоре — { ok:true } изглеждаше идентично за "изтрит вече" И за
 * "ще бъде изтрит по-късно", което правеше admin hard-delete flow-а
 * intermittently подвеждащ (виж production report §HIGH). `pending`/`message`
 * тук са directно каквото сървърът е върнал — не се "измислят" клиентски.
 */
async function adminHardDeleteProfile(
  targetProfileId: string,
  reason: string,
  supportRequestMessageId?: string | null,
): Promise<
  | { ok: true; pending: boolean; message?: string }
  | { ok: false; message: string; code?: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(targetProfileId)}`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(
          supportRequestMessageId ? { reason, supportRequestMessageId } : { reason },
        ),
      },
    )
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      pending?: boolean
      message?: string
      code?: string
    }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Профилът не беше изтрит.', code: data.code }
    }
    return { ok: true, pending: data.pending === true, message: data.message }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadOwnVipStatus(): Promise<{ ok: true; activeUntil: string | null } | { ok: false }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/vip/status`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      status?: { isActive?: boolean; activeUntil?: string | null }
    }
    if (!response.ok || !data.ok) {
      return { ok: false }
    }
    return { ok: true, activeUntil: data.status?.activeUntil ?? null }
  } catch {
    return { ok: false }
  }
}

async function submitSubadminRoleChange(
  profileId: string,
  action: 'grant' | 'revoke',
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(profileId)}/subadmin`,
      { method: action === 'grant' ? 'POST' : 'DELETE', credentials: 'include' },
    )
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Действието не бе завършено.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

/** Огледално на submitSubadminRoleChange, за chat_admin роля. */
async function submitChatAdminRoleChange(
  profileId: string,
  action: 'grant' | 'revoke',
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(profileId)}/chat-admin`,
      { method: action === 'grant' ? 'POST' : 'DELETE', credentials: 'include' },
    )
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Действието не бе завършено.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function submitPikaTeamRoleChange(
  profileId: string,
  action: 'grant' | 'revoke',
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(profileId)}/pika-team`,
      { method: action === 'grant' ? 'POST' : 'DELETE', credentials: 'include' },
    )
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Действието не бе завършено.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function submitTopChatAdminRoleChange(
  profileId: string,
  action: 'grant' | 'revoke',
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(profileId)}/top-chat-admin`,
      { method: action === 'grant' ? 'POST' : 'DELETE', credentials: 'include' },
    )
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Действието не бе завършено.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function submitMarketingRoleChange(
  profileId: string,
  action: 'grant' | 'revoke',
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/profiles/${encodeURIComponent(profileId)}/marketing`,
      { method: action === 'grant' ? 'POST' : 'DELETE', credentials: 'include' },
    )
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Действието не бе завършено.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function submitChangePassword(
  currentPassword: string,
  newPassword: string,
): Promise<string | null> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/account/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ currentPassword, newPassword }),
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return data.message ?? 'Паролата не беше сменена.'
    }
    return null
  } catch {
    return 'Няма връзка със сървъра.'
  }
}

async function submitProfileUpdate(
  targetProfileId: string | null,
  avatarFile: File | null,
  avatarCrop: AvatarCropSelection | null,
  galleryFiles: File[],
): Promise<string | null> {
  if (avatarFile === null && galleryFiles.length === 0) {
    return null
  }

  try {
    const currentGalleryCount = targetProfileId === null
      ? currentAuthSession?.profile.galleryImages.length ?? 0
      : 0
    const remainingGallerySlots = Math.max(
      0,
      MAX_PROFILE_GALLERY_IMAGES - currentGalleryCount,
    )

    if (targetProfileId !== null && galleryFiles.length > 0) {
      return 'Администраторската редакция позволява само изтриване на снимки от галерията.'
    }

    if (galleryFiles.length > remainingGallerySlots) {
      return `Галерията може да има най-много ${MAX_PROFILE_GALLERY_IMAGES} снимки.`
    }

    if (avatarFile !== null) {
      if (avatarCrop === null) {
        return 'Очертай квадрат върху снимката за аватар.'
      }

      const { dataUrl: avatarDataUrl, scale: avatarScale } = await resizeImageToDataUrl(avatarFile, 1200, 0.88)
      const scaledCrop: AvatarCropSelection = {
        x: Math.round(avatarCrop.x * avatarScale),
        y: Math.round(avatarCrop.y * avatarScale),
        size: Math.round(avatarCrop.size * avatarScale),
      }
      const data = await submitProfileImageData(targetProfileId, 'avatar', avatarDataUrl, scaledCrop)
      if (targetProfileId === null) currentAuthSession = data.session ?? currentAuthSession
    }

    for (const galleryFile of galleryFiles.slice(0, remainingGallerySlots)) {
      const imageDataUrl = await imageFileToServerUploadDataUrl(galleryFile, {
        mode: 'gallery',
      })
      const data = await submitProfileImageData(null, 'gallery', imageDataUrl)
      currentAuthSession = data.session ?? currentAuthSession
    }

    if (targetProfileId === null) syncLobbyWithAuthSession()
    return null
  } catch (error) {
    return error instanceof Error
      ? error.message
      : 'Няма връзка със сървъра за профили.'
  }
}

async function loadDailyMissions(): Promise<
  | { ok: true; missions: PlayerMissionProgressSnapshot[]; unclaimedCount: number; date: string }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/missions/daily`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as DailyMissionsApiResponse

    if (!response.ok || !data.ok || !Array.isArray(data.missions)) {
      return { ok: false, message: data.message ?? 'Мисиите не бяха заредени.' }
    }

    return { ok: true, missions: data.missions, unclaimedCount: data.unclaimedCount ?? 0, date: data.date ?? '' }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра за мисии.' }
  }
}

async function claimMissionReward(missionId: string): Promise<
  | { ok: true; rewardYellowCoins: number; missions: PlayerMissionProgressSnapshot[]; unclaimedCount: number }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/missions/${encodeURIComponent(missionId)}/claim`,
      { method: 'POST', credentials: 'include' },
    )
    const data = (await response.json()) as DailyMissionsApiResponse

    if (!response.ok || !data.ok || !Array.isArray(data.missions)) {
      return { ok: false, message: data.message ?? 'Наградата не беше взета.' }
    }

    if (currentAuthSession !== null && typeof data.rewardYellowCoins === 'number') {
      currentAuthSession = {
        ...currentAuthSession,
        profile: {
          ...currentAuthSession.profile,
          yellowCoinsBalance:
            (currentAuthSession.profile.yellowCoinsBalance ?? 0) + data.rewardYellowCoins,
        },
      }
      syncLobbyWithAuthSession()
    }

    return {
      ok: true,
      rewardYellowCoins: data.rewardYellowCoins ?? 0,
      missions: data.missions,
      unclaimedCount: data.unclaimedCount ?? 0,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра за вземане на награда.' }
  }
}

type AdminMissionsBothLists = { activeMissions: MissionTemplateSnapshot[]; stagedMissions: MissionTemplateSnapshot[] }

async function loadAdminMissions(): Promise<
  | ({ ok: true } & AdminMissionsBothLists)
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/missions`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as AdminMissionsApiResponse

    if (!response.ok || !data.ok || !Array.isArray(data.activeMissions) || !Array.isArray(data.stagedMissions)) {
      return { ok: false, message: data.message ?? 'Мисиите не бяха заредени.' }
    }

    return { ok: true, activeMissions: data.activeMissions, stagedMissions: data.stagedMissions }
  } catch {
    return { ok: false, message: 'Няма връзка.' }
  }
}

async function submitAdminMission(
  input: MissionTemplateInput,
): Promise<({ ok: true } & AdminMissionsBothLists) | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/missions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(input),
    })
    const data = (await response.json()) as AdminMissionsApiResponse

    if (!response.ok || !data.ok || !Array.isArray(data.activeMissions) || !Array.isArray(data.stagedMissions)) {
      return { ok: false, message: data.message ?? 'Мисията не беше записана.' }
    }

    return { ok: true, activeMissions: data.activeMissions, stagedMissions: data.stagedMissions }
  } catch {
    return { ok: false, message: 'Няма връзка.' }
  }
}

async function setAdminMissionActive(
  missionId: string,
  isActive: boolean,
): Promise<({ ok: true } & AdminMissionsBothLists) | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/missions/${encodeURIComponent(missionId)}/active`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ isActive }),
      },
    )
    const data = (await response.json()) as AdminMissionsApiResponse

    if (!response.ok || !data.ok || !Array.isArray(data.activeMissions) || !Array.isArray(data.stagedMissions)) {
      return { ok: false, message: data.message ?? 'Активността не беше променена.' }
    }

    return { ok: true, activeMissions: data.activeMissions, stagedMissions: data.stagedMissions }
  } catch {
    return { ok: false, message: 'Няма връзка.' }
  }
}

async function deleteAdminMission(
  missionId: string,
): Promise<({ ok: true } & AdminMissionsBothLists) | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/admin/missions/${encodeURIComponent(missionId)}`,
      { method: 'DELETE', credentials: 'include' },
    )
    const data = (await response.json()) as AdminMissionsApiResponse

    if (!response.ok || !data.ok || !Array.isArray(data.activeMissions) || !Array.isArray(data.stagedMissions)) {
      return { ok: false, message: data.message ?? 'Мисията не беше изтрита.' }
    }

    return { ok: true, activeMissions: data.activeMissions, stagedMissions: data.stagedMissions }
  } catch {
    return { ok: false, message: 'Няма връзка.' }
  }
}

type MatchRoomsApiResponse = { ok: boolean; rooms?: MatchRoomSnapshot[]; gamePrizes?: AdminMatchRoomGamePrizes[]; ludoPrizes?: LudoEntryPrizes[]; message?: string }
type AdminMatchRoomsResult = { ok: true; rooms: MatchRoomSnapshot[]; gamePrizes: AdminMatchRoomGamePrizes[] } | { ok: false; message: string }

/** Етап 4В: общият каталог на масите с наградите по игри (само за админ). */
/** „Свара“ — задържани изплащания (само пълен admin; сървърът валидира и уражда). */
async function requestAdminSvaraHeld(init?: RequestInit): Promise<{ ok: true; data: AdminSvaraHeldData } | { ok: false; message: string }> {
  try {
    const path = init ? '/api/admin/svara/held-payouts/settle' : '/api/admin/svara/held-payouts'
    const response = await fetch(`${getApiBaseUrl()}${path}`, { credentials: 'include', ...(init ?? {}) })
    const data = (await response.json()) as Partial<AdminSvaraHeldData> & { ok?: boolean; message?: string }
    if (!response.ok || data.ok !== true || !Array.isArray(data.held) || !Array.isArray(data.resolved)) {
      return { ok: false, message: data.message ?? 'Задържаните изплащания не бяха заредени.' }
    }
    return { ok: true, data: { paidMatchesEnabled: data.paidMatchesEnabled === true, held: data.held, resolved: data.resolved, names: data.names ?? {} } }
  } catch {
    return { ok: false, message: 'Няма връзка.' }
  }
}

async function loadAdminMatchRooms(): Promise<AdminMatchRoomsResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/rooms`, { credentials: 'include' })
    const data = (await response.json()) as MatchRoomsApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.rooms)) {
      return { ok: false, message: data.message ?? 'Стаите не бяха заредени.' }
    }
    return { ok: true, rooms: data.rooms, gamePrizes: Array.isArray(data.gamePrizes) ? data.gamePrizes : [] }
  } catch {
    return { ok: false, message: 'Няма връзка.' }
  }
}

async function loadMatchRooms(): Promise<{ ok: true; rooms: MatchRoomSnapshot[]; ludoPrizes?: LudoEntryPrizes[] } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/rooms`, { credentials: 'include' })
    const data = (await response.json()) as MatchRoomsApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.rooms)) {
      return { ok: false, message: data.message ?? 'Стаите не бяха заредени.' }
    }
    // Етап 4: наградите на „Човече“ — само от сървъра (стар сървър без полето → не се показват).
    return { ok: true, rooms: data.rooms, ...(Array.isArray(data.ludoPrizes) ? { ludoPrizes: data.ludoPrizes } : {}) }
  } catch {
    return { ok: false, message: 'Няма връзка.' }
  }
}

async function upsertAdminMatchRoom(
  room: AdminMatchRoomInput,
): Promise<AdminMatchRoomsResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/rooms`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(room),
    })
    const data = (await response.json()) as MatchRoomsApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.rooms)) {
      return { ok: false, message: data.message ?? 'Записът не беше успешен.' }
    }
    return { ok: true, rooms: data.rooms, gamePrizes: Array.isArray(data.gamePrizes) ? data.gamePrizes : [] }
  } catch {
    return { ok: false, message: 'Няма връзка.' }
  }
}

async function deleteAdminMatchRoom(
  stakeAmount: number,
): Promise<AdminMatchRoomsResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/rooms/${stakeAmount}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    const data = (await response.json()) as MatchRoomsApiResponse
    if (!response.ok || !data.ok || !Array.isArray(data.rooms)) {
      return { ok: false, message: data.message ?? 'Изтриването не беше успешно.' }
    }
    return { ok: true, rooms: data.rooms, gamePrizes: Array.isArray(data.gamePrizes) ? data.gamePrizes : [] }
  } catch {
    return { ok: false, message: 'Няма връзка.' }
  }
}

async function loadProfileById(
  profileId: string,
): Promise<
  | { ok: true; profile: PlayerPublicProfileSnapshot }
  | { ok: false; message: string; code?: 'profile_blocked_by_viewer' | 'profile_blocked_viewer' }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/profiles/${encodeURIComponent(profileId)}`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as {
      ok: boolean
      message?: string
      profile?: PlayerPublicProfileSnapshot
      code?: 'profile_blocked_by_viewer' | 'profile_blocked_viewer'
    }
    if (!response.ok && (data.code === 'profile_blocked_by_viewer' || data.code === 'profile_blocked_viewer')) {
      return { ok: false, message: data.message ?? 'Профилът не е достъпен.', code: data.code }
    }
    if (!response.ok || !data.ok || !data.profile) {
      return { ok: false, message: data.message ?? 'Профилът не беше зареден.' }
    }
    return { ok: true, profile: data.profile }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadTopics(): Promise<
  | { ok: true; topics: TopicSnapshot[]; viewerSectionMute: { isMuted: boolean; mutedUntil: string | null; reason: string | null } | null }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as {
      ok: boolean
      message?: string
      topics?: TopicSnapshot[]
      viewerSectionMute?: { isMuted: boolean; mutedUntil: string | null; reason: string | null }
    }
    if (!response.ok || !data.ok || !Array.isArray(data.topics)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на темите.' }
    }
    return { ok: true, topics: data.topics, viewerSectionMute: data.viewerSectionMute ?? null }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadTopicMessages(
  topicId: string,
  beforeSeq: number | null,
): Promise<
  | { ok: true; messages: TopicMessageSnapshot[]; hasMore: boolean; oldestSeq: number | null }
  | { ok: false; message: string }
> {
  try {
    const qs = new URLSearchParams()
    if (beforeSeq !== null) qs.set('before', String(beforeSeq))
    const response = await fetch(
      `${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/messages?${qs.toString()}`,
      { method: 'GET', credentials: 'include' },
    )
    const data = (await response.json()) as {
      ok: boolean
      message?: string
      messages?: TopicMessageSnapshot[]
      hasMore?: boolean
      oldestSeq?: number | null
    }
    if (!response.ok || !data.ok || !Array.isArray(data.messages)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на съобщенията.' }
    }
    return {
      ok: true,
      messages: data.messages,
      hasMore: data.hasMore ?? false,
      oldestSeq: data.oldestSeq ?? null,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function markTopicSeen(
  topicId: string,
): Promise<{ ok: true; lastSeenSeq: number; unreadCount: number } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/seen`, {
      method: 'POST',
      credentials: 'include',
    })
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      message?: string
      lastSeenSeq?: number
      unreadCount?: number
    }
    if (!response.ok || !data.ok || typeof data.lastSeenSeq !== 'number') {
      return { ok: false, message: data.message ?? 'Грешка при отбелязване на темата като прочетена.' }
    }
    return { ok: true, lastSeenSeq: data.lastSeenSeq, unreadCount: data.unreadCount ?? 0 }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

// throughSeq — „Теми“: прочетено само до последния реално видян отговор
// (без него сървърът маркира цялата нишка — досегашното поведение).
// keepalive: изпращането оцелява при затваряне/refresh на страницата.
async function markTopicThreadSeen(
  topicId: string,
  rootMessageId: string,
  throughSeq?: number,
): Promise<
  | { ok: true; lastSeenSeq: number; unreadCount: number; topicUnreadCount: number }
  | { ok: false; message: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/messages/${encodeURIComponent(rootMessageId)}/seen`,
      {
        method: 'POST',
        credentials: 'include',
        ...(throughSeq !== undefined
          ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ throughSeq }), keepalive: true }
          : {}),
      },
    )
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      message?: string
      lastSeenSeq?: number
      unreadCount?: number
      topicUnreadCount?: number
    }
    if (!response.ok || !data.ok || typeof data.lastSeenSeq !== 'number') {
      return { ok: false, message: data.message ?? 'Грешка при отбелязване на разговора като прочетен.' }
    }
    return {
      ok: true,
      lastSeenSeq: data.lastSeenSeq,
      unreadCount: data.unreadCount ?? 0,
      topicUnreadCount: data.topicUnreadCount ?? 0,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadTopicReplies(
  topicId: string,
  rootMessageId: string,
  afterSeq: number | null,
): Promise<
  | { ok: true; replies: TopicReplySnapshot[]; hasMore: boolean; oldestSeq: number | null; deletedMessageIds: string[] }
  | { ok: false; message: string }
> {
  try {
    const qs = new URLSearchParams()
    if (afterSeq !== null) qs.set('after', String(afterSeq))
    const response = await fetch(
      `${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/messages/${encodeURIComponent(rootMessageId)}/replies?${qs.toString()}`,
      { method: 'GET', credentials: 'include' },
    )
    const data = (await response.json()) as {
      ok: boolean
      message?: string
      replies?: TopicReplySnapshot[]
      hasMore?: boolean
      oldestSeq?: number | null
      deletedMessageIds?: string[]
    }
    if (!response.ok || !data.ok || !Array.isArray(data.replies)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на отговорите.' }
    }
    return {
      ok: true,
      replies: data.replies,
      hasMore: data.hasMore ?? false,
      oldestSeq: data.oldestSeq ?? null,
      deletedMessageIds: Array.isArray(data.deletedMessageIds) ? data.deletedMessageIds : [],
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

// „Теми“ — прозорец от отговори на нишка (без „Покажи още“): около първия
// непрочетен, последната страница или съседна страница при скрол.
async function loadTopicThreadReplies(
  topicId: string,
  rootMessageId: string,
  cursor: TopicThreadRepliesCursor,
): Promise<TopicThreadRepliesPageResult> {
  try {
    const qs = new URLSearchParams()
    qs.set('limit', '30')
    if ('window' in cursor) qs.set('window', cursor.window)
    else if ('beforeSeq' in cursor) qs.set('before', String(cursor.beforeSeq))
    else qs.set('after', String(cursor.afterSeq))
    const response = await fetch(
      `${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/messages/${encodeURIComponent(rootMessageId)}/replies?${qs.toString()}`,
      { method: 'GET', credentials: 'include' },
    )
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      message?: string
      replies?: TopicReplySnapshot[]
      hasMoreBefore?: boolean
      hasMoreAfter?: boolean
      deletedMessageIds?: string[]
      readState?: TopicThreadRepliesReadState
    }
    if (!response.ok || !data.ok || !Array.isArray(data.replies)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на отговорите.' }
    }
    return {
      ok: true,
      replies: data.replies,
      hasMoreBefore: data.hasMoreBefore === true,
      hasMoreAfter: data.hasMoreAfter === true,
      deletedMessageIds: Array.isArray(data.deletedMessageIds) ? data.deletedMessageIds : [],
      readState: data.readState ?? null,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

// ─── Topics Moderation (Етап 4) ─────────────────────────────────────────
//
// Moderation actions минават през HTTP (established convention — виж
// deleteLobbyChatMessage по-долу за прецедента), НЕ WS — реалният WS канал
// се ползва само за realtime NOTIFY на резултата (topic_lock_state_changed/
// topic_mute_state_changed/topic_deleted WS messages, wire-нати в
// createGameServerClient.ts).

type TopicLockSnapshot = {
  isLocked: boolean
  lockedUntil: string | null
  lockedByAccountId: string | null
  lockedReason: string | null
}

type TopicMuteSnapshot = {
  isMuted: boolean
  mutedUntil: string | null
  mutedByAccountId: string | null
  reason: string | null
}

type TopicMuteEvidenceSelfEntry = {
  muteHistoryId: string
  sourceKind: 'lafche_post' | 'topic_root' | 'topic_reply' | 'unspecified'
  sourceBodySnapshot: string
  sourceAttachment: { viewUrl: string; downloadUrl: string; width: number; height: number } | null
  sourceCreatedAt: string | null
  originalMessagePostDeleted: boolean
  reasonText: string | null
  reasonCategory: 'insults' | 'provocation' | 'spam' | 'inappropriate_content' | 'other' | null
  durationMs: number
  mutedUntil: string
  status: 'active' | 'expired' | 'manually_unmuted'
  unmutedAt: string | null
  createdAt: string
}

async function lockTopic(
  topicId: string,
  reason: string,
  durationMs: number,
): Promise<{ ok: true; lock: TopicLockSnapshot } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/lock`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason, durationMs }),
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string; lock?: TopicLockSnapshot }
    if (!response.ok || !data.ok || !data.lock) {
      return { ok: false, message: data.message ?? 'Грешка при заключване на темата.' }
    }
    return { ok: true, lock: data.lock }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function unlockTopic(
  topicId: string,
): Promise<{ ok: true; lock: TopicLockSnapshot } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/unlock`, {
      method: 'POST',
      credentials: 'include',
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string; lock?: TopicLockSnapshot }
    if (!response.ok || !data.ok || !data.lock) {
      return { ok: false, message: data.message ?? 'Грешка при отключване на темата.' }
    }
    return { ok: true, lock: data.lock }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadTopicMuteStatus(
  topicId: string,
  profileId: string,
): Promise<{ ok: true; mute: TopicMuteSnapshot } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/mute-status?profileId=${encodeURIComponent(profileId)}`,
      { method: 'GET', credentials: 'include' },
    )
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string; mute?: TopicMuteSnapshot }
    if (!response.ok || !data.ok || !data.mute) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на статуса.' }
    }
    return { ok: true, mute: data.mute }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

/**
 * Profile-scoped mute lookup за profile popup mute overlay — reuse на
 * СЪЩИЯ /api/topics/mute-status endpoint семейство, но БЕЗ :topicId
 * segment (виж handleProfileMuteStatusRequest в server/src/index.ts:
 * mute статусът е section-wide, profile popup-ът може да се отвори от
 * произволен контекст без "текущ topic"). 403 (viewer без mute permission)
 * се връща като ok:false тук — profile popup-ът не показва mute UI на
 * обикновен потребител, така и очакваме.
 */
async function loadProfileMuteStatus(
  profileId: string,
): Promise<{ ok: true; mute: TopicMuteSnapshot } | { ok: false; message: string }> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/topics/mute-status?profileId=${encodeURIComponent(profileId)}`,
      { method: 'GET', credentials: 'include' },
    )
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string; mute?: TopicMuteSnapshot }
    if (!response.ok || !data.ok || !data.mute) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на статуса.' }
    }
    return { ok: true, mute: data.mute }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadMyTopicMuteEvidence(): Promise<
  { ok: true; entries: TopicMuteEvidenceSelfEntry[] } | { ok: false; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/mute-evidence/mine`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string; entries?: TopicMuteEvidenceSelfEntry[] }
    if (!response.ok || !data.ok || !data.entries) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на историята.' }
    }
    return { ok: true, entries: data.entries }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

type TopicMuteEvidenceModeratorEntry = {
  muteHistoryId: string
  muteAuditLogId: string
  sourceTopicId: string
  sourceMessageId: string | null
  sourceKind: 'lafche_post' | 'topic_root' | 'topic_reply' | 'unspecified'
  sourceBodySnapshot: string
  sourceAttachment: { viewUrl: string; downloadUrl: string; width: number; height: number } | null
  sourceCreatedAt: string | null
  originalMessageDeletedAt: string | null
  mutedByAccountId: string | null
  mutedByRole: 'admin' | 'subadmin' | 'pika_team' | 'top_chat_admin'
  reasonText: string | null
  reasonCategory: 'insults' | 'provocation' | 'spam' | 'inappropriate_content' | 'other' | null
  durationMs: number
  mutedUntil: string
  status: 'active' | 'expired' | 'manually_unmuted'
  unmutedAt: string | null
  unmutedByAccountId: string | null
  createdAt: string
}

async function loadTopicMuteEvidenceForProfile(
  profileId: string,
): Promise<{ ok: true; entries: TopicMuteEvidenceModeratorEntry[] } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/mute-evidence/profile/${encodeURIComponent(profileId)}`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string; entries?: TopicMuteEvidenceModeratorEntry[] }
    if (!response.ok || !data.ok || !data.entries) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на историята.' }
    }
    return { ok: true, entries: data.entries }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function muteProfileInTopic(
  topicId: string,
  profileId: string,
  reason: string,
  durationMs: number,
  sourceMessageId: string | null,
  sourceKind: 'lafche_post' | 'topic_root' | 'topic_reply' | 'unspecified',
  reasonCategory: 'insults' | 'provocation' | 'spam' | 'inappropriate_content' | 'other' | null,
): Promise<{ ok: true; mute: TopicMuteSnapshot } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/mute`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId, reason, durationMs, sourceMessageId, sourceKind, reasonCategory }),
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string; mute?: TopicMuteSnapshot }
    if (!response.ok || !data.ok || !data.mute) {
      return { ok: false, message: data.message ?? 'Грешка при заглушаване.' }
    }
    return { ok: true, mute: data.mute }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function unmuteProfileInTopic(
  topicId: string,
  profileId: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/unmute`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId }),
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Грешка при отглушаване.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

/**
 * Profile-scoped early unmute за mute overlay иконата в profile popup-а —
 * reuse на СЪЩИЯ topicModerationStore.unmuteProfileInTopics primitive
 * server-side, но БЕЗ :topicId (виж handleProfileUnmuteRequest в
 * server/src/index.ts). Mirror на unmuteProfileInTopic по-горе.
 */
async function unmuteProfileGlobal(
  profileId: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/unmute`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId }),
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Грешка при отглушаване.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

/**
 * НАЛАГАНЕ на мют от профилния popup (само admin/pika_team — сървърът
 * проверява ролята от сесията). Без topicId/публикация — същият единен мют.
 * mute се връща и при 409 already_muted, за да се синхронизира overlay-ят.
 */
async function muteProfileGlobal(
  profileId: string,
  reason: string,
  durationMs: number,
  reasonCategory: 'insults' | 'provocation' | 'spam' | 'inappropriate_content' | 'other' | null,
): Promise<{ ok: true; mute: TopicMuteSnapshot } | { ok: false; message: string; mute?: TopicMuteSnapshot }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/profile-mute`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId, reason, durationMs, reasonCategory }),
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string; mute?: TopicMuteSnapshot }
    if (!response.ok || !data.ok || !data.mute) {
      return { ok: false, message: data.message ?? 'Грешка при заглушаване.', ...(data.mute ? { mute: data.mute } : {}) }
    }
    return { ok: true, mute: data.mute }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function deleteTopic(
  topicId: string,
  reason: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}`, {
      method: 'DELETE',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Грешка при изтриване на темата.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function deleteTopicMessage(
  topicId: string,
  messageId: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/messages/${encodeURIComponent(messageId)}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Грешка при изтриване на съобщението.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function editTopicMessage(
  topicId: string,
  messageId: string,
  body: string,
): Promise<
  | { ok: true; body: string; editedAt: string | null; changed: boolean; parentMessageId: string | null }
  | { ok: false; code?: string; message: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    })
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      code?: string
      message?: string
      body?: string
      editedAt?: string | null
      changed?: boolean
      parentMessageId?: string | null
    }
    if (!response.ok || !data.ok || typeof data.body !== 'string') {
      return { ok: false, code: data.code, message: data.message ?? 'Грешка при редактиране на съобщението.' }
    }
    return {
      ok: true,
      body: data.body,
      editedAt: data.editedAt ?? null,
      changed: Boolean(data.changed),
      parentMessageId: data.parentMessageId ?? null,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function reportTopic(
  topicId: string,
  reason: string,
): Promise<{ ok: true } | { ok: false; code?: string; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/topics/${encodeURIComponent(topicId)}/report`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; code?: string; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, code: data.code, message: data.message ?? 'Грешка при докладването.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

type TopicReportSnapshot = {
  reportId: string
  topicId: string
  reporterProfileId: string | null
  reason: string
  status: 'pending' | 'reviewed' | 'dismissed'
  reviewedByAccountId: string | null
  reviewedAt: string | null
  createdAt: string
}

async function loadTopicReports(
  status: 'pending' | 'reviewed' | 'dismissed' | null,
): Promise<{ ok: true; reports: TopicReportSnapshot[]; pendingCount: number } | { ok: false; message: string }> {
  try {
    const qs = status !== null ? `?status=${encodeURIComponent(status)}` : ''
    const response = await fetch(`${getApiBaseUrl()}/api/admin/topic-reports${qs}`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      message?: string
      reports?: TopicReportSnapshot[]
      pendingCount?: number
    }
    if (!response.ok || !data.ok || !Array.isArray(data.reports)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на докладите.' }
    }
    return { ok: true, reports: data.reports, pendingCount: data.pendingCount ?? 0 }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function reviewTopicReport(
  reportId: string,
  status: 'reviewed' | 'dismissed',
): Promise<{ ok: true; report: TopicReportSnapshot } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/admin/topic-reports/${encodeURIComponent(reportId)}/review`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    })
    const data = (await response.json().catch(() => ({}))) as { ok?: boolean; message?: string; report?: TopicReportSnapshot }
    if (!response.ok || !data.ok || !data.report) {
      return { ok: false, message: data.message ?? 'Грешка при преглед на доклада.' }
    }
    return { ok: true, report: data.report }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

// Отделен от loadOwnVipStatus (profile popup use case, само activeUntil) —
// composer gating в "Теми" се нуждае и от hasClaimedLaunchGift, за да избере
// правилния VIP popup текст ("Вземи 30 дни безплатно" vs "Виж VIP плановете").
async function loadTopicsVipGateStatus(): Promise<
  | { ok: true; isActive: boolean; hasClaimedLaunchGift: boolean; launchGiftDays: number; communicationOpen: boolean }
  | { ok: false }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/vip/status`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      status?: { isActive?: boolean }
      hasClaimedLaunchGift?: boolean
      launchGiftDays?: number
      communicationOpen?: boolean
    }
    if (!response.ok || !data.ok) {
      return { ok: false }
    }
    return {
      ok: true,
      isActive: data.status?.isActive ?? false,
      hasClaimedLaunchGift: data.hasClaimedLaunchGift ?? false,
      launchGiftDays: data.launchGiftDays ?? 0,
      // „VIP ограничения за общуване“ изключени за този профил (отделно от isActive — то остава за „Гледай“).
      communicationOpen: data.communicationOpen === true,
    }
  } catch {
    return { ok: false }
  }
}

async function claimTopicsLaunchGiftRequest(): Promise<
  | { ok: true; isActive: boolean; activeUntil: string | null }
  | { ok: false; alreadyClaimed: boolean; giftDisabled: boolean }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/vip/claim-launch-gift`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
    })
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean
      code?: string
      status?: { isActive?: boolean; activeUntil?: string | null }
    }
    if (!response.ok || !data.ok) {
      return {
        ok: false,
        alreadyClaimed: data.code === 'already_claimed',
        giftDisabled: data.code === 'gift_disabled',
      }
    }
    const isActive = data.status?.isActive ?? true
    const activeUntil = data.status?.activeUntil ?? null
    if (currentAuthSession !== null) {
      currentAuthSession = {
        ...currentAuthSession,
        profile: {
          ...currentAuthSession.profile,
          isVip: isActive,
        },
      }
      saveSessionCache(currentAuthSession)
    }
    // Гласов чат: свеж статус от /api/vip/status (на гласова маса; иначе нищо).
    voiceOwnVipStatus?.refresh()
    return { ok: true, isActive, activeUntil }
  } catch {
    return { ok: false, alreadyClaimed: false, giftDisabled: false }
  }
}

async function loadTournaments(
  params: { mine: boolean; page: number },
): Promise<
  | { ok: true; tournaments: TournamentSummarySnapshot[]; page: number; limit: number; totalCount: number }
  | { ok: false; message: string }
> {
  try {
    const qs = new URLSearchParams()
    if (params.mine) qs.set('mine', 'true')
    qs.set('page', String(params.page))
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments?${qs.toString()}`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as {
      ok: boolean
      message?: string
      tournaments?: TournamentSummarySnapshot[]
      page?: number
      limit?: number
      totalCount?: number
    }
    if (!response.ok || !data.ok || !Array.isArray(data.tournaments)) {
      return { ok: false, message: data.message ?? 'Грешка при зареждане на турнирите.' }
    }
    return {
      ok: true,
      tournaments: data.tournaments,
      page: data.page ?? 1,
      limit: data.limit ?? 20,
      totalCount: data.totalCount ?? data.tournaments.length,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadTournamentBetaAccessInfo(): Promise<
  { enabled: boolean; hasAccess: boolean } | null
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/beta-access`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as { ok: boolean; enabled?: boolean; hasAccess?: boolean }
    if (!response.ok || !data.ok || typeof data.enabled !== 'boolean' || typeof data.hasAccess !== 'boolean') {
      return null
    }
    return { enabled: data.enabled, hasAccess: data.hasAccess }
  } catch {
    return null
  }
}

async function submitTournamentBetaAccessPasswordRequest(
  password: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/beta-access`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    })
    const data = (await response.json()) as { ok: boolean; message?: string }
    if (!response.ok || !data.ok) {
      return { ok: false, message: data.message ?? 'Невалидна парола за достъп.' }
    }
    return { ok: true }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function createTournamentRequest(
  input: TournamentCreateInput,
): Promise<
  | { ok: true; tournament: TournamentSummarySnapshot }
  | { ok: false; message: string; reason?: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    const data = (await response.json()) as { ok: boolean; message?: string; reason?: string; tournament?: TournamentSummarySnapshot }
    if (!response.ok || !data.ok || !data.tournament) {
      return { ok: false, message: data.message ?? 'Турнирът не беше създаден.', reason: data.reason }
    }
    return { ok: true, tournament: data.tournament }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadTournamentDetail(
  tournamentId: string,
): Promise<
  | { ok: true; tournament: TournamentDetailSnapshot }
  | { ok: false; message: string; requiresPassword?: boolean }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as {
      ok: boolean
      message?: string
      requiresPassword?: boolean
      tournament?: TournamentDetailSnapshot
    }
    if (!response.ok || !data.ok || !data.tournament) {
      return { ok: false, message: data.message ?? 'Турнирът не е намерен.', requiresPassword: data.requiresPassword }
    }
    return { ok: true, tournament: data.tournament }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function unlockTournamentDetail(
  tournamentId: string,
  password: string,
): Promise<
  | { ok: true; tournament: TournamentDetailSnapshot }
  | { ok: false; message: string; requiresPassword?: boolean }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    })
    const data = (await response.json()) as {
      ok: boolean
      message?: string
      requiresPassword?: boolean
      tournament?: TournamentDetailSnapshot
    }
    if (!response.ok || !data.ok || !data.tournament) {
      return { ok: false, message: data.message ?? 'Грешна парола.', requiresPassword: data.requiresPassword }
    }
    return { ok: true, tournament: data.tournament }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

type TournamentEntryActionErrorResponse = {
  ok: false
  message?: string
  reason?: string
  requiresPassword?: boolean
  /** Само за join, reason==='registered_tournament_starts_soon'/
   * 'scheduled_tournament_time_conflict' (§"BLOCK CASE A"/"BLOCK CASE B" в
   * multi-tournament registration task spec-а) — undefined за всички
   * останали tournament action responses. */
  blockingTournamentId?: string
  scheduledStartAt?: string
  blockingScheduledStartAt?: string
  requestedTournamentScheduledStartAt?: string
}

async function joinTournamentRequest(
  tournamentId: string,
  password: string | null,
): Promise<
  | { ok: true; alreadyJoined: boolean; debitedAmount?: number; walletBalance: number; tournament: TournamentSummarySnapshot }
  | {
      ok: false
      message: string
      reason?: string
      requiresPassword?: boolean
      blockingTournamentId?: string
      scheduledStartAt?: string
      blockingScheduledStartAt?: string
      requestedTournamentScheduledStartAt?: string
    }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}/join`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(password !== null ? { password } : {}),
    })
    const data = (await response.json()) as
      | { ok: true; alreadyJoined: boolean; debitedAmount?: number; walletBalance: number; tournament: TournamentSummarySnapshot }
      | TournamentEntryActionErrorResponse
    if (!response.ok || !data.ok) {
      return {
        ok: false,
        message: (data as TournamentEntryActionErrorResponse).message ?? 'Записването не бе успешно.',
        reason: (data as TournamentEntryActionErrorResponse).reason,
        requiresPassword: (data as TournamentEntryActionErrorResponse).requiresPassword,
        blockingTournamentId: (data as TournamentEntryActionErrorResponse).blockingTournamentId,
        scheduledStartAt: (data as TournamentEntryActionErrorResponse).scheduledStartAt,
        blockingScheduledStartAt: (data as TournamentEntryActionErrorResponse).blockingScheduledStartAt,
        requestedTournamentScheduledStartAt: (data as TournamentEntryActionErrorResponse).requestedTournamentScheduledStartAt,
      }
    }
    if (currentAuthSession !== null) {
      currentAuthSession = {
        ...currentAuthSession,
        profile: { ...currentAuthSession.profile, yellowCoinsBalance: data.walletBalance },
      }
      syncLobbyWithAuthSession()
    }
    return {
      ok: true,
      alreadyJoined: data.alreadyJoined,
      debitedAmount: data.debitedAmount,
      walletBalance: data.walletBalance,
      tournament: data.tournament,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function leaveTournamentRequest(
  tournamentId: string,
): Promise<
  | { ok: true; alreadyRefunded: boolean; refundedAmount: number; walletBalance: number; tournament: TournamentSummarySnapshot }
  | { ok: false; message: string; reason?: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}/leave`, {
      method: 'POST',
      credentials: 'include',
    })
    const data = (await response.json()) as
      | {
          ok: true
          alreadyRefunded: boolean
          refundedAmount: number
          walletBalance: number
          tournament: TournamentSummarySnapshot
        }
      | TournamentEntryActionErrorResponse
    if (!response.ok || !data.ok) {
      return {
        ok: false,
        message: (data as TournamentEntryActionErrorResponse).message ?? 'Отказването не бе успешно.',
        reason: (data as TournamentEntryActionErrorResponse).reason,
      }
    }
    if (currentAuthSession !== null) {
      currentAuthSession = {
        ...currentAuthSession,
        profile: { ...currentAuthSession.profile, yellowCoinsBalance: data.walletBalance },
      }
      syncLobbyWithAuthSession()
    }
    return {
      ok: true,
      alreadyRefunded: data.alreadyRefunded,
      refundedAmount: data.refundedAmount,
      walletBalance: data.walletBalance,
      tournament: data.tournament,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function cancelTournamentRequest(
  tournamentId: string,
): Promise<
  | {
      ok: true
      alreadyCancelled: boolean
      refundedEntries: number
      totalRefunded: number
      walletBalance: number
      tournament: TournamentSummarySnapshot
    }
  | { ok: false; message: string; reason?: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}/cancel`, {
      method: 'POST',
      credentials: 'include',
    })
    const data = (await response.json()) as
      | {
          ok: true
          alreadyCancelled: boolean
          refundedEntries: number
          totalRefunded: number
          walletBalance: number
          tournament: TournamentSummarySnapshot
        }
      | TournamentEntryActionErrorResponse
    if (!response.ok || !data.ok) {
      return {
        ok: false,
        message: (data as TournamentEntryActionErrorResponse).message ?? 'Отмяната не бе успешна.',
        reason: (data as TournamentEntryActionErrorResponse).reason,
      }
    }
    if (currentAuthSession !== null) {
      currentAuthSession = {
        ...currentAuthSession,
        profile: { ...currentAuthSession.profile, yellowCoinsBalance: data.walletBalance },
      }
      syncLobbyWithAuthSession()
    }
    return {
      ok: true,
      alreadyCancelled: data.alreadyCancelled,
      refundedEntries: data.refundedEntries,
      totalRefunded: data.totalRefunded,
      walletBalance: data.walletBalance,
      tournament: data.tournament,
    }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

// Creator/admin moderation (§"SERVER API" в task spec-а — тесни dedicated
// endpoints, не generic arbitrary tournament mutation). Връщат пълния
// TournamentDetailSnapshot directно (server-ът вече го build-ва в отговора),
// не само summary — teams[] реално се промени.
async function forceRemoveTournamentTeamRequest(
  tournamentId: string,
  teamId: string,
): Promise<
  | { ok: true; tournament: TournamentDetailSnapshot }
  | { ok: false; message: string; reason?: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}/teams/${encodeURIComponent(teamId)}/remove`,
      { method: 'POST', credentials: 'include' },
    )
    const data = (await response.json()) as
      | { ok: true; tournament: TournamentDetailSnapshot }
      | TournamentEntryActionErrorResponse
    if (!response.ok || !data.ok) {
      return {
        ok: false,
        message: (data as TournamentEntryActionErrorResponse).message ?? 'Отписването не бе успешно.',
        reason: (data as TournamentEntryActionErrorResponse).reason,
      }
    }
    return { ok: true, tournament: data.tournament }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function forceRemoveTournamentEntryRequest(
  tournamentId: string,
  entryId: string,
): Promise<
  | { ok: true; tournament: TournamentDetailSnapshot }
  | { ok: false; message: string; reason?: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}/entries/${encodeURIComponent(entryId)}/remove`,
      { method: 'POST', credentials: 'include' },
    )
    const data = (await response.json()) as
      | { ok: true; tournament: TournamentDetailSnapshot }
      | TournamentEntryActionErrorResponse
    if (!response.ok || !data.ok) {
      return {
        ok: false,
        message: (data as TournamentEntryActionErrorResponse).message ?? 'Отписването не бе успешно.',
        reason: (data as TournamentEntryActionErrorResponse).reason,
      }
    }
    return { ok: true, tournament: data.tournament }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

// Creator-only "Редактирай старт" (§ "EDIT SCHEDULED START" в task spec-а) —
// тесен PATCH, пипа ИЗКЛЮЧИТЕЛНО scheduled_start_at. Не generic tournament
// update endpoint.
async function updateTournamentScheduledStartRequest(
  tournamentId: string,
  scheduledStartAt: string,
): Promise<
  | { ok: true; tournament: TournamentSummarySnapshot }
  | { ok: false; message: string; reason?: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}/scheduled-start`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scheduledStartAt }),
    })
    const data = (await response.json()) as
      | { ok: true; tournament: TournamentSummarySnapshot }
      | TournamentEntryActionErrorResponse
    if (!response.ok || !data.ok) {
      return {
        ok: false,
        message: (data as TournamentEntryActionErrorResponse).message ?? 'Промяната не бе успешна.',
        reason: (data as TournamentEntryActionErrorResponse).reason,
      }
    }
    return { ok: true, tournament: data.tournament }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

type TournamentPartnerInviteActionResponse =
  | {
      ok: true
      alreadyResolved?: boolean
      debitedAmount?: number
      invite: TournamentPartnerInviteSnapshot
      walletBalance: number
      tournament: TournamentSummarySnapshot
    }
  | {
      ok: false
      message: string
      reason?: string
      requiresPassword?: boolean
      /** Само за reason==='registered_tournament_starts_soon'/
       * 'scheduled_tournament_time_conflict' (§"SOLO + PARTNER FLOW
       * CONSISTENCY" в multi-tournament registration task spec-а) —
       * undefined за всички други reasons. */
      blockingTournamentId?: string
      scheduledStartAt?: string
      blockingScheduledStartAt?: string
      requestedTournamentScheduledStartAt?: string
    }

async function loadTournamentPartnerCandidates(
  tournamentId: string,
): Promise<
  | { ok: true; candidates: TournamentPartnerCandidateSnapshot[] }
  | { ok: false; message: string; reason?: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}/partner-candidates`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as { ok: boolean; message?: string; reason?: string; candidates?: TournamentPartnerCandidateSnapshot[] }
    if (!response.ok || !data.ok || !Array.isArray(data.candidates)) {
      return { ok: false, message: data.message ?? 'Приятелите не бяха заредени.', reason: data.reason }
    }
    return { ok: true, candidates: data.candidates }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function searchTournamentPartnerCandidates(
  tournamentId: string,
  query: string,
  signal: AbortSignal,
): Promise<
  | { ok: true; candidates: TournamentPartnerCandidateSnapshot[] }
  | { ok: false; message: string; reason?: string }
> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}/partner-candidates/search?q=${encodeURIComponent(query)}`,
      {
        method: 'GET',
        credentials: 'include',
        signal,
      },
    )
    const data = (await response.json()) as { ok: boolean; message?: string; reason?: string; candidates?: TournamentPartnerCandidateSnapshot[] }
    if (!response.ok || !data.ok || !Array.isArray(data.candidates)) {
      return { ok: false, message: data.message ?? 'Търсенето не беше успешно.', reason: data.reason }
    }
    return { ok: true, candidates: data.candidates }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error
    }
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function loadPendingTournamentPartnerInvites(): Promise<
  | { ok: true; invites: TournamentPartnerInviteSnapshot[] }
  | { ok: false; message: string; reason?: string }
> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/partner-invites/pending`, {
      method: 'GET',
      credentials: 'include',
    })
    const data = (await response.json()) as { ok: boolean; message?: string; reason?: string; invites?: TournamentPartnerInviteSnapshot[] }
    if (!response.ok || !data.ok || !Array.isArray(data.invites)) {
      return { ok: false, message: data.message ?? 'Поканите не бяха заредени.', reason: data.reason }
    }
    return { ok: true, invites: data.invites }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function dismissTournamentPartnerInvitePopupRequest(
  inviteId: string,
): Promise<{ ok: true; tournamentId: string } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/partner-invites/${encodeURIComponent(inviteId)}/dismiss-popup`, {
      method: 'POST',
      credentials: 'include',
    })
    const data = (await response.json()) as { ok: boolean; message?: string; tournamentId?: string }
    if (!response.ok || !data.ok || typeof data.tournamentId !== 'string') {
      return { ok: false, message: data.message ?? 'Поканата не беше затворена.' }
    }
    void lobby?.refreshPendingTournamentPartnerInvites()
    return { ok: true, tournamentId: data.tournamentId }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function viewTournamentPartnerInviteNotificationRequest(
  inviteId: string,
): Promise<{ ok: true; tournamentId: string } | { ok: false; message: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/partner-invites/${encodeURIComponent(inviteId)}/view`, {
      method: 'POST',
      credentials: 'include',
    })
    const data = (await response.json()) as { ok: boolean; message?: string; tournamentId?: string }
    if (!response.ok || !data.ok || typeof data.tournamentId !== 'string') {
      return { ok: false, message: data.message ?? 'Поканата не беше отворена.' }
    }
    return { ok: true, tournamentId: data.tournamentId }
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function createTournamentPartnerInviteRequest(
  tournamentId: string,
  inviteeProfileId: string,
  password: string | null,
): Promise<TournamentPartnerInviteActionResponse> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}/partner-invites`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inviteeProfileId, ...(password !== null ? { password } : {}) }),
    })
    const data = (await response.json()) as TournamentPartnerInviteActionResponse
    if (!response.ok || !data.ok) {
      const errorData = data as Extract<TournamentPartnerInviteActionResponse, { ok: false }>
      return {
        ok: false,
        message: errorData.message ?? 'Поканата не бе изпратена.',
        reason: errorData.reason,
        requiresPassword: errorData.requiresPassword,
        blockingTournamentId: errorData.blockingTournamentId,
        scheduledStartAt: errorData.scheduledStartAt,
        blockingScheduledStartAt: errorData.blockingScheduledStartAt,
        requestedTournamentScheduledStartAt: errorData.requestedTournamentScheduledStartAt,
      }
    }
    if (currentAuthSession !== null) {
      currentAuthSession = {
        ...currentAuthSession,
        profile: { ...currentAuthSession.profile, yellowCoinsBalance: data.walletBalance },
      }
      syncLobbyWithAuthSession()
    }
    return data
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

async function respondTournamentPartnerInviteRequest(
  tournamentId: string,
  inviteId: string,
  action: 'accept' | 'decline' | 'cancel',
): Promise<TournamentPartnerInviteActionResponse> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}/partner-invites/${encodeURIComponent(inviteId)}/${action}`, {
      method: 'POST',
      credentials: 'include',
    })
    const data = (await response.json()) as TournamentPartnerInviteActionResponse
    if (!response.ok || !data.ok) {
      const errorData = data as Extract<TournamentPartnerInviteActionResponse, { ok: false }>
      return {
        ok: false,
        message: errorData.message ?? 'Поканата не бе обработена.',
        reason: errorData.reason,
        blockingTournamentId: errorData.blockingTournamentId,
        scheduledStartAt: errorData.scheduledStartAt,
        blockingScheduledStartAt: errorData.blockingScheduledStartAt,
        requestedTournamentScheduledStartAt: errorData.requestedTournamentScheduledStartAt,
      }
    }
    if (currentAuthSession !== null) {
      currentAuthSession = {
        ...currentAuthSession,
        profile: { ...currentAuthSession.profile, yellowCoinsBalance: data.walletBalance },
      }
      syncLobbyWithAuthSession()
    }
    return data
  } catch {
    return { ok: false, message: 'Няма връзка със сървъра.' }
  }
}

lobby = createLobbyFlowController({
  root: rootElement,
  onBeforeRender: () => syncVoiceContext(),
  onPrivateRoomWaitingRendered: (root) => voiceMobileUi?.syncWaitingStrip(root),
  suppressRendering: _isStandaloneDedicatedPath,
  joinMatchmaking: (stake, displayName) => {
    client.joinMatchmaking(stake, displayName)
  },
  joinGuestTrial: (stake) => {
    client.joinGuestTrial(stake)
  },
  leaveMatchmaking: () => {
    client.leaveMatchmaking()
  },
  onGuestTrialStatusLoad: () => loadGuestTrialStatus(),
  onMatchFound: (message, stakeAlreadyShown) => {
    lobby.suspendLobbyChatForActiveRoom()
    activeRoom.enterActiveRoom(message, stakeAlreadyShown)
  },
  onLobbyChatSubscribe: () => {
    client.subscribeLobbyChat()
  },
  onLobbyChatUnsubscribe: () => {
    client.unsubscribeLobbyChat()
  },
  onLobbyChatSend: (body, requestId) => {
    client.sendLobbyChatMessage(body, requestId)
  },
  onLobbyChatDeleteMessage: (messageId) => {
    void deleteLobbyChatMessage(messageId)
  },
  onTopicMessagesSubscribe: (topicId, afterSeq) => {
    client.subscribeTopicMessages(topicId, afterSeq)
  },
  onTopicMessagesUnsubscribe: (topicId) => {
    client.unsubscribeTopicMessages(topicId)
  },
  onTopicMessageSend: (topicId, body, requestId, imageDataUrl) => {
    client.sendTopicMessage(topicId, body, requestId, imageDataUrl)
  },
  onTopicReplySend: (topicId, parentMessageId, body, requestId, imageDataUrl) => {
    client.sendTopicReply(topicId, parentMessageId, body, requestId, imageDataUrl)
  },
  onTopicMessageLikeToggle: (messageId, requestId) => {
    client.toggleTopicMessageLike(messageId, requestId)
  },
  onTopicCreateSubmit: (title, requestId) => {
    client.createTopic(title, requestId)
  },
  onTopicsDirectorySubscribe: () => {
    client.subscribeTopicsDirectory()
  },
  onTopicsDirectoryUnsubscribe: () => {
    client.unsubscribeTopicsDirectory()
  },
  getAuthSession: () => currentAuthSession,
  isAuthSessionConfirmed: () => isAuthSessionServerConfirmed,
  getIsInGame: () => activeRoom.hasActiveRoom(),
  // „Домино“: отвореното поле ИЛИ мач, към който играчът още не се е върнал (задължителният прозорец) — кампанийният попъп чака в опашката, докато има активна игра (виж isAnyGameViewActive в лобито).
  getIsInDominoMatch: () => dominoMatchScreenRef?.isOpen() === true || (dominoMandatoryRef?.getMatchId() ?? null) !== null || (dominoMandatoryRef?.getExpectedMatchId() ?? null) !== null || dominoActiveMatchUnsettled,
  getIsCoinRewardOverlayActive: () => isStripeCoinRewardOverlayActive,
  onShowInGameProfileAccessBlockPopup: (profileId, code) => activeRoom.showProfileAccessBlockPopup(profileId, code),
  onShowModerationForcedExitPopup: (input) => {
    showModerationForcedExitPopup(input)
  },
  onLoginSubmit: (email, password, rememberMe) => submitLoginRequest(email, password, rememberMe),
  onProfileSelfDeleteRequest: () => openSelfDeletionDialog(),
  onAdminProfileDeletionsRequest: () => openAdminProfileDeletionsPanel(),
  onAdminProfileCustomizationRequest: () => openAdminProfileCustomizationPanel(),
  onAdminVoiceChatRequest: () => openAdminVoiceChatPanel(),
  onAdminCoPlayRestrictionsRequest: () => openAdminCoPlayRestrictionsPanel(),
  onAdminShopPromotionsRequest: () => openAdminShopPromotionsPanel(),
  onProfileCustomizationRequest: () => openProfileCustomizationWindow(),
  onAdminProfileCustomizationGrantRequest: (profileId) => openAdminProfileCustomizationGrantWindow(profileId),
  onRegisterSubmit: (displayName, email, password, gender) =>
    {
      const validation = validateProfileDisplayName(displayName)
      if (!validation.ok) return Promise.resolve({ errorText: validation.message })
      return submitRegisterRequest({
        displayName: validation.canonicalDisplayName,
        email,
        password,
        // СЪЩИЯТ localStorage-backed anonymous visitor id като site-visit
        // tracking-а (createVisitorPageViewTracker.ts) — записва се за site
        // visit history/admin dependency detection, не участва в решение
        // дали регистрацията да мине (виж authStore.ts's register()).
        visitorId: getAnonymousVisitorId(),
        ...(gender !== null ? { gender } : {}),
      }).then((result) => ({ errorText: result.errorText, pending: result.pending }))
    },
  onVerifyRegistrationEmailSubmit: (pendingRegistrationId, code, rememberMe) =>
    submitVerifyRegistrationEmailRequest(pendingRegistrationId, code, rememberMe),
  onResendRegistrationCodeSubmit: (pendingRegistrationId) =>
    submitResendRegistrationCodeRequest(pendingRegistrationId),
  onUpdatePendingRegistrationDisplayNameSubmit: (pendingRegistrationId, displayName) =>
    submitUpdatePendingRegistrationDisplayNameRequest(pendingRegistrationId, displayName),
  onCancelPendingRegistrationSubmit: (pendingRegistrationId) =>
    submitCancelPendingRegistrationRequest(pendingRegistrationId),
  onProfileEditSubmit: (targetProfileId, avatarFile, avatarCrop, galleryFiles) =>
    submitProfileUpdate(targetProfileId, avatarFile, avatarCrop, galleryFiles),
  onPresetAvatarApply: (targetProfileId, avatarUrl) => submitPresetAvatarUrl(targetProfileId, avatarUrl),
  getSignupBonusYellowCoins: () => publicSignupBonusYellowCoins,
  getDominoOpenToAll: () => publicDominoOpenToAll,
  getOnlinePlayersCount: () => publicOnlinePlayersCount,
  getProfileNameChangePrice: () => publicProfileNameChangePrice,
  getApiBaseUrl: () => getApiBaseUrl(),
  onProfileGalleryDelete: (targetProfileId, imageId) => deleteProfileGalleryImage(targetProfileId, imageId),
  onProfileNameChangeSubmit: (targetProfileId, displayName) => submitProfileNameChange(targetProfileId, displayName),
  onAdminGrantVip: (targetProfileId, days) => adminGrantVip(targetProfileId, days),
  onAdminGetActiveBan: (targetProfileId) => adminGetActiveBan(targetProfileId),
  onProfilePopupCampaignSummaryLoad: (targetProfileId) => fetchProfileCampaignSummary(targetProfileId),
  onAdminBanProfile: (targetProfileId, days, reason) => adminBanProfile(targetProfileId, days, reason),
  onAdminUnbanProfile: (targetProfileId) => adminUnbanProfile(targetProfileId),
  onAdminHardDeleteProfile: (targetProfileId, reason, supportRequestMessageId) =>
    adminHardDeleteProfile(targetProfileId, reason, supportRequestMessageId),
  onChangePasswordSubmit: (currentPassword, newPassword) => submitChangePassword(currentPassword, newPassword),
  onPlayersLoad: (page, snapshotToken) => loadPlayersDirectory(page, snapshotToken),
  onPlayersSearch: (query, signal) => searchPlayersDirectory(query, signal),
  onLeaderboardsLoad: () => loadLeaderboards(),
  onLobbyPackagesLoad: () => loadLobbyPackages(),
  onShopPackagesLoad: () => loadShopPackages(),
  onShopPurchasesLoad: () => loadShopPurchases(),
  onShopPurchaseStart: (packageId, recipientProfileId, expectedPriceCents) => startShopPurchase(packageId, recipientProfileId, expectedPriceCents),
  onShopPurchaseResume: (purchaseId) => resumeShopPurchase(purchaseId),
  onShopPurchaseHide: (purchaseId) => hideShopPurchase(purchaseId),
  onVipPackagesLoad: () => loadVipPackages(),
  onVipPurchaseStart: (packageId, recipientProfileId, expectedPriceCents) => startVipPurchase(packageId, recipientProfileId, expectedPriceCents),
  onBundlePackagesLoad: () => loadBundlePackages(),
  onBundlePurchasesLoad: () => loadBundlePurchases(),
  onBundlePurchaseStart: (packageId, recipientProfileId, expectedPriceCents) => startBundlePurchase(packageId, recipientProfileId, expectedPriceCents),
  onShopPromotionsLoad: () => loadShopPromotions(),
  onShopBannerOffersLoad: () => loadShopBannerOffers(),
  onShopBannerOfferShown: (offerId) => recordShopBannerOfferShown(offerId),
  onShopOfferPurchaseStart: (offerId, expectedPriceCents) => startShopOfferPurchase(offerId, expectedPriceCents),
  onAdminDailyRewardsLoad: () => loadAdminDailyRewards(),
  onAdminDailyRewardAdd: (amount) => addAdminDailyReward(amount),
  onAdminDailyRewardRemove: (tierId) => removeAdminDailyReward(tierId),
  onDailyRewardsLoad: () => loadDailyRewards(),
  onDailyRewardClaim: (tierId) => claimDailyReward(tierId),
  onAdminStatsLoad: () => loadAdminStats(),
  onAdminSettingsLoad: () => loadAdminSettings(),
  onAdminSettingsSubmit: (settings) => submitAdminSettings(settings),
  onAdminCoinPackagesLoad: () => loadAdminCoinPackages(),
  onAdminCoinPackageSubmit: (input) => submitAdminCoinPackage(input),
  onAdminCoinPackageStatusChange: (packageId, status) =>
    setAdminCoinPackageStatus(packageId, status),
  onAdminCoinPackageDelete: (packageId) => deleteAdminCoinPackage(packageId),
  onAdminCoinPackageLobbyToggle: (packageId, showInLobby) =>
    setAdminCoinPackageLobbyVisibility(packageId, showInLobby),
  onAdminCoinPackageTopOfferToggle: (packageId, isTopOffer) =>
    setAdminCoinPackageTopOffer(packageId, isTopOffer),
  onAdminBundlePackagesLoad: () => loadAdminBundlePackages(),
  onAdminBundlePackageSubmit: (input) => submitAdminBundlePackage(input),
  onAdminBundlePackageStatusChange: (packageId, status) =>
    setAdminBundlePackageStatus(packageId, status),
  onAdminBundlePackageDelete: (packageId) => deleteAdminBundlePackage(packageId),
  onFriendshipsLoad: () => loadFriendships(),
  onFriendRequestSubmit: (profileId) => submitFriendRequest(profileId),
  onFriendAccept: (friendshipId) => submitFriendAction(friendshipId, 'accept'),
  onFriendReject: (friendshipId) => submitFriendAction(friendshipId, 'reject'),
  onFriendCancel: (friendshipId) => submitFriendAction(friendshipId, 'cancel'),
  onFriendRemove: (friendshipId) => submitFriendAction(friendshipId, 'remove'),
  onBlockProfile: (profileId) => submitProfileBlock(profileId),
  onLoadBlockedPlayers: async () => {
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/blocks`, { credentials: 'include' })
      const data = await response.json() as { ok?: boolean; profiles?: PlayerPublicProfileSnapshot[]; count?: number; limit?: number; message?: string }
      if (!response.ok || !data.ok) return { ok: false, message: data.message ?? 'Грешка при зареждане.' }
      return { ok: true, profiles: data.profiles ?? [], count: data.count ?? 0, limit: data.limit ?? 50 }
    } catch {
      return { ok: false, message: 'Няма връзка със сървъра.' }
    }
  },
  onLikeProfile: (profileId) => submitProfileLike(profileId),
  onGiftCoinsSubmit: (friendshipId, amount) => submitGiftCoins(friendshipId, amount),
  onGiftCoinsBypassSubmit: (recipientProfileId, amount) => submitGiftCoinsBypass(recipientProfileId, amount),
  // Mirror на onLudoMatchEndedProfileRefresh по-долу — fresh /api/auth/me,
  // за да не показва gift modal-ът стар кеширан pikaTeamGiftMaxAmount/
  // marketingGiftMaxAmount/*DailyGiftLimitStatus, ако admin е сменил
  // дневния лимит, докато sender-ът вече стои logged-in.
  onGiftModalOpenRefresh: () => { void loadAuthSession() },
  onAdminGiftItemsLoad: () => loadAdminGiftItems(),
  onAdminGiftItemSubmit: (input) => submitAdminGiftItem(input),
  onAdminGiftItemStatusChange: (giftItemId, isActive) => setAdminGiftItemStatus(giftItemId, isActive),
  onAdminGiftItemDelete: (giftItemId) => deleteAdminGiftItem(giftItemId),
  onAdminGiftItemImageUpload: (imageDataUrl) => uploadAdminGiftItemImage(imageDataUrl),
  onGiftItemCatalogLoad: () => loadGiftItemCatalog(),
  onGiftItemSubmit: (recipientProfileId, giftItemId, requestId) =>
    sendGiftItem(recipientProfileId, giftItemId, requestId),
  onMarkGiftItemDeliveryShown: (transactionId) => markGiftItemDeliveryShown(transactionId),
  onAcknowledgePaidGiftNotification: (purchaseId, purchaseType) => acknowledgePaidGiftNotification(purchaseId, purchaseType),
  onCampaignRewardNotificationAck: (notificationId) => acknowledgeCampaignRewardNotification(notificationId),
  onPikaSupportChatStart: (recipientProfileId) => startPikaSupportChat(recipientProfileId),
  onVipDmFirstMessageSend: (recipientProfileId, body, imageDataUrl) => startVipDmFirstMessage(recipientProfileId, body, imageDataUrl),
  onChatConversationsLoad: (includeArchived) => loadChatConversations(includeArchived),
  onChatMessagesLoad: (friendshipId, beforeCursor) => loadChatMessages(friendshipId, beforeCursor),
  onChatMarkRead: async (friendshipId) => {
    await markChatConversationRead(friendshipId)
  },
  onChatSend: (friendshipId, body, imageDataUrl) => sendChatMessage(friendshipId, body, imageDataUrl),
  onChatMessageDelete: (friendshipId, messageId) => deleteChatMessage(friendshipId, messageId),
  onChatConversationDelete: (friendshipId) => deleteChatConversation(friendshipId),
  onLogout: () => submitLogout(),
  onDailyMissionsLoad: () => loadDailyMissions(),
  onMissionClaim: (missionId) => claimMissionReward(missionId),
  onAdminMissionsLoad: () => loadAdminMissions(),
  onAdminMissionSubmit: (input) => submitAdminMission(input),
  onAdminMissionActiveToggle: (missionId, isActive) => setAdminMissionActive(missionId, isActive),
  onAdminMissionDelete: (missionId) => deleteAdminMission(missionId),
  onMatchRoomsLoad: () => loadMatchRooms(),
  onAdminMatchRoomsLoad: () => loadAdminMatchRooms(),
  onAdminSvaraHeldLoad: () => requestAdminSvaraHeld(),
  onAdminSvaraHeldSettle: (input) => requestAdminSvaraHeld({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }),
  onAdminMatchRoomUpsert: (room) => upsertAdminMatchRoom(room),
  onAdminMatchRoomDelete: (stakeAmount) => deleteAdminMatchRoom(stakeAmount),
  onPrivateRoomsOpen: () => { client.requestPrivateRoomsList() },
  onPrivateRoomsClose: () => {},
  onPrivateGamesOpen: () => { client.requestPrivateGamesList() },
  onPrivateRoomCreate: (stake, isLocked, waitMinutes, manualStart, humanTurnTimeoutMs, invitePartner, voiceEnabled) => { client.createPrivateRoom(stake, isLocked, waitMinutes, manualStart, humanTurnTimeoutMs, invitePartner, voiceEnabled === true) },
  loadVoiceCreateOption: () => loadVoiceCreateOption(),
  onPrivateRoomJoinSlot: (privateRoomId, team, slotIndex) => { client.joinPrivateRoomSlot(privateRoomId, team, slotIndex) },
  onPrivateRoomLeave: () => { client.leavePrivateRoom() },
  onPrivateRoomInvite: (toProfiles) => { client.inviteToPrivateRoom(toProfiles) },
  onCancelPrivateRoomInvite: (inviteId) => { client.cancelPrivateRoomInvite(inviteId) },
  onPrivateRoomInviteRespond: (inviteId, accept) => { client.respondPrivateRoomInvite(inviteId, accept) },
  onPrivateRoomPartnerInvite: (toProfileId) => { client.invitePrivateRoomPartner(toProfileId) },
  onPrivateRoomPartnerInviteCancel: () => { client.cancelPrivateRoomPartnerInvite() },
  onPrivateRoomPartnerSeatRelease: () => { client.releasePrivateRoomPartnerSeat() },
  onPrivateRoomPartnerNoticeDismiss: () => { client.dismissPrivateRoomPartnerNotice() },
  onPrivateRoomAddBot: (team) => { client.addBotToPrivateRoomTeam(team) },
  onPrivateRoomRemoveBot: (team) => { client.removeBotFromPrivateRoomTeam(team) },
  onPrivateRoomStart: () => { client.startPrivateRoom() },
  onPrivateRoomKick: (team, slotIndex) => { client.kickFromPrivateRoom(team, slotIndex) },
  onPrivateRoomChatSubscribe: (privateRoomId) => { client.subscribePrivateRoomChat(privateRoomId) },
  onPrivateRoomChatUnsubscribe: (privateRoomId) => { client.unsubscribePrivateRoomChat(privateRoomId) },
  onPrivateRoomChatSend: (privateRoomId, body, requestId) => { client.sendPrivateRoomChatMessage(privateRoomId, body, requestId) },
  onLudoRoomsOpen: () => { client.requestLudoRoomsList() },
  onLudoGamesOpen: () => { client.requestLudoGamesList() },
  onLudoInsufficientBalanceEjected: () => { showLudoInsufficientBalanceModal() },
  onLudoRoomCreate: (stake, playerCount, manualStart, settings) => { client.createLudoRoom(stake, playerCount, manualStart, settings) },
  onLudoRoomJoin: (ludoRoomId) => { client.joinLudoRoom(ludoRoomId) },
  onLudoRoomLeave: () => { client.leaveLudoRoom() },
  onLudoRoomKick: (profileId) => { client.kickFromLudoRoom(profileId) },
  onLudoRoomStart: () => { client.startLudoRoom() },
  // Домино (Етап 7А): лобито на масите — само команди към сървъра; правилата и състоянието са там.
  onDominoRoomsOpen: () => { client.requestDominoRoomsList() },
  onDominoGamesOpen: () => { client.requestDominoGamesList() },
  onDominoWatchMatch: (matchId) => { requestDominoSpectate(matchId) },
  onDominoRoomCreate: (input) => { client.createDominoRoom(input) },
  onDominoRoomJoin: (roomId) => { client.joinDominoRoom(roomId) },
  onDominoRoomLeave: (roomId) => { client.leaveDominoRoom(roomId) },
  onDominoRoomKick: (roomId, targetProfileId) => { client.removeDominoRoomPlayer(roomId, targetProfileId) },
  onDominoRoomStart: (roomId) => { client.startDominoRoom(roomId) },
  // Входът се удържа при старта на мача (Етап 6): балансът се опреснява от сървъра при влизане, старт, освобождаване и край.
  onDominoWalletRefresh: () => refreshAuthSessionInBackground(),
  onLudoGameStateOpen: () => { client.requestLudoGameState() },
  // Етап 1: сляпата проба за Ludo мач при всяко свързване не се праща, докато
  // профилът играе на Белот маса (вкл. тихото възстановяване) — двете игри са
  // взаимно изключени (cross-game guard), а отговорът „не е намерена“ стигаше
  // до масата. Извън Белот маса (refresh, reconnect в лобито/Ludo) — без промяна.
  shouldProbeLudoGameStateOnConnect: () => !(activeRoom.hasActiveRoom() && !activeRoom.isSpectatorView()),
  // S1Б: връща дали кадърът е изпратен (изпуснатият end_ack се праща наново при следващото connected — флаг ludoCtx).
  onLudoMatchLeave: (matchId, source) => client.leaveLudoMatch(matchId, source),
  isLudoInputLocked: () => ludoInputLocked,
  shouldRetryDroppedLudoEndAck: () => netRecovery.flags.isEnabled('ludoCtx'),
  shouldPresentFinishedLudoOnMount: () => netRecovery.flags.isEnabled('ludoEndResolve'),
  // Виж task-а "Ludo -> level/rank progression: stale profile cache след
  // мач" — createLobbyFlowController.ts::onGameEndAcknowledged вика това
  // ЕДИНСТВЕНО след реално приключен И acknowledged Ludo match (никога за
  // requestExit()/spectator). Reuse-ва СЪЩИЯ established mechanism, който
  // Belot's createActiveRoomFlowController.ts::showLobby() вече ползва за
  // точно същия проблем (fresh /api/auth/me fetch + currentAuthSession
  // update) — никаква нова fetch логика тук, само извикване на loadAuthSession().
  onLudoMatchEndedProfileRefresh: () => { void loadAuthSession() },
  onLudoRollRequest: (matchId, revision) => { client.requestLudoRoll(matchId, revision) },
  onLudoMoveRequest: (matchId, revision, slot) => { client.requestLudoMove(matchId, revision, slot) },
  onLudoReclaimRequest: (matchId, revision) => { client.requestLudoReclaim(matchId, revision) },
  onLudoEmojiReactionSend: (matchId, emojiId) => { client.sendLudoEmojiReaction(matchId, emojiId) },
  onLudoPhraseReactionSend: (matchId, phraseId) => { client.sendLudoPhraseReaction(matchId, phraseId) },
  onLudoCampaignMatchCreditRequest: (matchId) => { client.requestCampaignMatchCredit('ludo', matchId) },
  // Кампании — спечелените единици в края на платен мач в „Свара“ (roomId = matchId).
  onSvaraCampaignMatchCreditRequest: (matchId) => { client.requestCampaignMatchCredit('svara', matchId) },
  onSendLudoGift: (matchId, recipientProfileId, giftItemId, requestId) => {
    client.sendLudoGift(matchId, recipientProfileId, giftItemId, requestId)
  },
  onLudoWatchMatch: (matchId) => { client.watchLudoMatch(matchId) },
  onLudoUnwatchMatch: (matchId) => { client.unwatchLudoMatch(matchId) },
  onWatchBelotRoom: (roomId) => { client.watchBelotRoom(roomId) },
  onUnwatchBelotRoom: (roomId) => { client.unwatchBelotRoom(roomId) },
  onSvaraTablesOpen: () => { client.requestSvaraTablesList() },
  onSvaraWaitingTablesCountSubscribe: () => { client.subscribeSvaraWaitingTablesCount() },
  // Започнал мач на „Свара“ отваря екрана си сам — освен над активна Белот маса/зрител.
  canAutoOpenSvaraMatch: () => !activeRoom.hasActiveRoom() && !isBelotSpectatorSessionActive(),
  onSvaraReconnectResolved: () => {
    connectionSupervisor?.noteRecovered() // S2Б (svaraCtx): стъпките на графика се нулират само при потвърдено възстановяване на мача
    shouldReloadLobbyOnReconnect = false
    pwaIsReconnectingActiveRoom = false
    hideOfflineConnectionOverlay()
    requestPwaUpdateApplyAttempt()
  },
  // Платена „Свара“: същото фоново /api/auth/me (със защитите за сесия и
  // закъснял отговор), след като сървърът вече е удържал/изплатил.
  onSvaraWalletRefresh: () => refreshAuthSessionInBackground(),
  // The form chooses capacity/entry/start mode; new-table admission fixes 1% on the server.
  onSvaraTableCreate: (capacity, entryFee, startMode, settings) => { client.createSvaraTable(capacity, entryFee, 1, startMode, settings) },
  onSvaraTableJoin: (matchId, seat) => { client.joinSvaraTable(matchId, seat) },
  onSvaraTableLeave: (matchId) => { client.leaveSvaraTable(matchId) },
  onSvaraTableStart: (matchId) => { client.startSvaraTable(matchId) },
  onSvaraTableRemovePlayer: (matchId, targetProfileId) => { client.removeSvaraTablePlayer(matchId, targetProfileId) },
  // Етап 5: общите покани от чакалните на Свара/Човече (сървърът — tableInviteService.ts).
  onTableInvite: (gameId, tableId, toProfileIds) => { client.inviteToTable(gameId, tableId, toProfileIds) },
  onTableInviteCancel: (gameId, inviteId) => { client.cancelTableInvite(gameId, inviteId) },
  onTableInviteRespond: (gameId, inviteId, accept) => { client.respondTableInvite(gameId, inviteId, accept) },
  onTableInviteStateRequest: (gameId) => { client.requestTableInviteState(gameId) },
  onSvaraTableStateRequest: (matchId) => { client.requestSvaraTableState(matchId) },
  // Наблюдение („Гледай“) на „Свара“ (сървърът проверява достъпа).
  onSvaraWatch: (matchId) => { client.watchSvaraTable(matchId) },
  onSvaraUnwatch: (matchId) => { client.unwatchSvaraTable(matchId) },
  // Подарък в играта на „Свара“ (като onSendLudoGift).
  onSvaraGiftSend: (matchId, recipientProfileId, giftItemId, requestId) => { client.sendSvaraGift(matchId, recipientProfileId, giftItemId, requestId) },
  onSvaraSubmitCommand: (matchId, commandId, expectedRevision, command, context) => { client.submitSvaraCommand(matchId, commandId, expectedRevision, command, context) },
  // Етап 6: текстовият чат и гласът на „Свара“ — след всяко рендериране.
  onSvaraCommunicationRendered: (input) => syncSvaraCommunication(input),
  // Етап 7: текстовият чат и гласът на „Човече“ — чакалнята и долната лента на играта.
  onLudoCommunicationRendered: (input) => syncLudoCommunication(input),
  // Етап 7А: текстовият чат и гласът на „Домино“ — чакалнята, след всяко рендериране; гласовият контекст следва авторитетните събития.
  onDominoCommunicationRendered: (input) => syncDominoCommunication(input),
  onDominoRoomEvent: (event) => {
    try { trackDominoVoice(event) } catch { /* гласът никога не прекъсва лобито */ }
    try { rememberDominoProfiles(event) } catch { /* имената са само за показване */ }
  },
  onLudoGameRendered: () => syncLudoGameVoiceButton(),
  // Играта на „Човече“ се отваря асинхронно (lazy модули) — известието за маси
  // следва отварянето/затварянето ѝ веднага, без да чака следващо съобщение.
  onActiveGameViewChanged: () => {
    try { privateRoomCreatedNotification.syncGameState() } catch { /* известието никога не спира играта */ }
    // S1Б: мачът се монтира/разрушава → liveness монитор (start/stop с мача) и затваряне на цикъла при край.
    try { ludoRecoveryRef?.onGameViewChanged(); syncLudoLivenessMonitor() } catch { /* възстановяването никога не спира играта */ }
    try { adoptLobbyOutageAfterLudoExit() } catch { /* възстановяването никога не спира лобито */ }
  },
  onTournamentMatchesSubscribe: (tournamentId, token) => { client.subscribeTournamentMatches(tournamentId, token) },
  onTournamentMatchesUnsubscribe: (tournamentId) => { client.unsubscribeTournamentMatches(tournamentId) },
  onSupportMessagesLoad: () => loadSupportMessages(),
  onSupportSend: (body, imageDataUrl) => sendSupportMessage(body, imageDataUrl),
  onGuestContactSend: (input) => sendGuestContactMessage(input),
  onSupportUnreadLoad: async () => {
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/support/unread`, {
        method: 'GET',
        credentials: 'include',
      })
      const data = (await response.json()) as { ok: boolean; unreadCount?: number }
      if (response.ok && data.ok && typeof data.unreadCount === 'number') {
        const supportUnreadCount = data.unreadCount
        let guestUnreadCount = 0

        if (currentAuthSession?.account.role === 'admin') {
          try {
            const guestResponse = await fetch(`${getApiBaseUrl()}/api/admin/guest-contact/messages/unread-count`, {
              method: 'GET',
              credentials: 'include',
            })
            const guestData = (await guestResponse.json()) as { ok: boolean; unreadCount?: number }

            if (guestResponse.ok && guestData.ok && typeof guestData.unreadCount === 'number') {
              guestUnreadCount = guestData.unreadCount
            }
          } catch {
            // Keep the existing support unread badge behavior if guest count cannot be loaded.
          }
        }

        return {
          ok: true,
          unreadCount: supportUnreadCount + guestUnreadCount,
          supportUnreadCount,
          guestUnreadCount,
        }
      }
      return { ok: false }
    } catch {
      return { ok: false }
    }
  },
  onAdminSupportConversationsLoad: (filter) => loadAdminSupportConversations(filter),
  onAdminGuestContactMessagesLoad: () => loadAdminGuestContactMessages(),
  onAdminGuestContactMessageRead: (messageId) => markAdminGuestContactMessageRead(messageId),
  onAdminSupportMessagesLoad: (profileId) => loadAdminSupportMessages(profileId),
  onAdminSupportReply: (profileId, body, imageDataUrl) => sendAdminSupportReply(profileId, body, imageDataUrl),
  onAdminSupportDeleteConversation: (profileId) => archiveAdminSupportConversation(profileId),
  onAdminSupportUnarchiveConversation: (profileId) => unarchiveAdminSupportConversation(profileId),
  onAdminSupportMessageDelete: (messageId) => deleteAdminSupportMessage(messageId),
  onSupportDeleteConversation: () => deleteUserSupportConversation(),
  initialPrivateRoomInGameNotificationsEnabled: privateRoomInGameNotificationsEnabled,
  onPrivateRoomInGameNotificationsChange: (enabled) => {
    setPrivateRoomInGameNotificationsEnabled(enabled)
  },
  initialPrivateRoomCreatedSoundEnabled: privateRoomCreatedSoundEnabled,
  onPrivateRoomCreatedSoundChange: (enabled) => {
    setPrivateRoomCreatedSoundEnabled(enabled)
  },
  onAdminServerScreenEnter: () => {
    startMonitoringPolling()
    fetchAdminHistory('1h')
  },
  onAdminCpuIncidentsLoad: () => loadAdminCpuIncidents(),
  onAdminCpuIncidentDetailLoad: (incidentId) => loadAdminCpuIncidentDetail(incidentId),
  onAdminRegisteredProfilesLoad: (period, page) => loadAdminRegisteredProfiles(period, page),
  onAdminProfileRiskDetailLoad: (profileId) => loadAdminProfileRiskDetail(profileId),
  onAdminProfileRiskRecheck: (profileId) => submitAdminProfileRiskRecheck(profileId),
  onAdminServerScreenLeave: () => {
    stopMonitoringPolling()
    invalidateHistoryGeneration()
  },
  onAdminInfoFamilyScreenEnter: () => {
    startAdminInfoAccessPolling()
  },
  onAdminInfoFamilyScreenLeave: () => {
    stopAdminInfoAccessPolling()
  },
  onAdminGetTargetRole: (profileId) => loadAdminTargetRole(profileId),
  onGetOwnVipStatus: () => loadOwnVipStatus(),
  onAdminGrantSubadmin: (profileId) => submitSubadminRoleChange(profileId, 'grant'),
  onAdminRevokeSubadmin: (profileId) => submitSubadminRoleChange(profileId, 'revoke'),
  onAdminGrantChatAdmin: (profileId) => submitChatAdminRoleChange(profileId, 'grant'),
  onAdminRevokeChatAdmin: (profileId) => submitChatAdminRoleChange(profileId, 'revoke'),
  onAdminGrantPikaTeam: (profileId) => submitPikaTeamRoleChange(profileId, 'grant'),
  onAdminRevokePikaTeam: (profileId) => submitPikaTeamRoleChange(profileId, 'revoke'),
  onAdminGrantTopChatAdmin: (profileId) => submitTopChatAdminRoleChange(profileId, 'grant'),
  onAdminRevokeTopChatAdmin: (profileId) => submitTopChatAdminRoleChange(profileId, 'revoke'),
  onAdminGrantMarketing: (profileId) => submitMarketingRoleChange(profileId, 'grant'),
  onAdminRevokeMarketing: (profileId) => submitMarketingRoleChange(profileId, 'revoke'),
  onAdminHistoryWindowChange: (window: HistoryWindow) => {
    invalidateHistoryGeneration()
    fetchAdminHistory(window)
  },
  onAdminVisitorsPeriodClick: (_period: string) => {
    lobby.navigateAdminVisitors()
  },
  onAdminVisitorsBackClick: () => {
    lobby.navigateAdminInfo()
  },
  onAdminVisitorsLoad: (params) => loadAdminVisitors(params),
  onAdminVisitorSourcesLoad: (params) => loadAdminVisitorSources(params),
  onAdminPaymentsLoad: (params) => loadAdminPayments(params),
  onAdminPaymentDetailLoad: (purchaseId) => loadAdminPaymentDetail(purchaseId),
  onAdminTournamentsLoad: (filters) => loadAdminTournaments(filters),
  onAdminTournamentDetailLoad: (tournamentId) => loadAdminTournamentDetail(tournamentId),
  onAdminTournamentReconcile: (tournamentId) => postAdminTournamentAction(tournamentId, 'reconcile') as Promise<
    | { ok: true; status: string }
    | { ok: false; message: string; forbidden?: boolean }
  >,
  onAdminTournamentCancelOpen: (tournamentId) => postAdminTournamentAction(tournamentId, 'cancel-open') as Promise<
    | { ok: true; alreadyCancelled: boolean; refundedEntries: number; totalRefunded: number }
    | { ok: false; message: string; forbidden?: boolean }
  >,
  onAdminCampaignsLoad: () => loadAdminCampaigns(),
  onAdminCampaignSaveRequest: (draft) => saveAdminCampaign(draft),
  onAdminCampaignActionRequest: (campaignId, action) => postAdminCampaignAction(campaignId, action),
  onAdminCampaignMarketingSenderSaveRequest: (campaignId, giftSenderProfileId) => saveAdminCampaignMarketingSender(campaignId, giftSenderProfileId),
  onAdminCampaignThemeAssetUploadRequest: (campaignId, kind, imageDataUrl) => saveAdminCampaignThemeAsset(campaignId, kind, imageDataUrl),
  onAdminCampaignLiveTop10Request: (campaignId) => loadAdminCampaignLiveTop10(campaignId),
  onAdminCampaignThemeAssetRemoveRequest: (campaignId, kind) => removeAdminCampaignThemeAsset(campaignId, kind),
  onAdminBelotVisualLoad: () => requestAdminBelotVisual('', { method: 'GET' }),
  onAdminBelotVisualToggleRequest: (enabled) => patchAdminBelotVisualJson('', { enabled }),
  onAdminBelotVisualAssetUploadRequest: (kind: AdminBelotVisualAssetKind, imageDataUrl) => patchAdminBelotVisualJson(`/assets/${encodeURIComponent(kind)}`, { imageDataUrl }),
  onAdminBelotVisualAssetRemoveRequest: (kind: AdminBelotVisualAssetKind) => patchAdminBelotVisualJson(`/assets/${encodeURIComponent(kind)}`, { imageDataUrl: null }),
  onAdminCampaignArchiveListLoad: () => loadAdminCampaignArchiveList(),
  onAdminCampaignArchiveDetailLoad: (campaignId) => loadAdminCampaignArchiveDetail(campaignId),
  onAdminCampaignArchiveNowRequest: (campaignId) => triggerAdminCampaignArchiveNow(campaignId),
  onAdCampaignsLoad: () => loadAdCampaignManagement(),
  onAdCampaignCreateSubmit: (input) => createAdCampaignSubmit(input),
  onAdCampaignSendSubmit: (campaignId) => sendAdCampaignSubmit(campaignId),
  onAdCampaignDeleteSubmit: (campaignId) => deleteAdCampaignSubmit(campaignId),
  onAdCampaignManagementScreenEnter: () => {
    client.subscribeAdCampaignManagement()
  },
  onAdCampaignManagementScreenLeave: () => {
    client.unsubscribeAdCampaignManagement()
  },
  onShopBannerOffersRecheck: () => {
    if (!client.isConnected()) return false
    client.requestShopBannerOffers()
    return true
  },
  requestPendingAdCampaigns: () => {
    client.requestPendingAdCampaigns()
  },
  onAdCampaignMarkShown: (dispatchId) => {
    client.markAdCampaignDispatchShown(dispatchId)
  },
  onAdCampaignDismissDispatch: (dispatchId) => {
    client.dismissAdCampaignDispatch(dispatchId)
  },
  onAdCampaignClickDispatch: (dispatchId) => {
    client.clickAdCampaignDispatch(dispatchId)
  },
  onTournamentsLoad: (params) => loadTournaments(params),
  onTournamentBetaAccessInfoLoad: () => loadTournamentBetaAccessInfo(),
  onTournamentBetaAccessSubmit: (password) => submitTournamentBetaAccessPasswordRequest(password),
  onTopicsLoad: () => loadTopics(),
  onTopicMarkSeen: (topicId) => markTopicSeen(topicId),
  onTopicThreadMarkSeen: (topicId, rootMessageId, throughSeq) => markTopicThreadSeen(topicId, rootMessageId, throughSeq),
  onTopicThreadRepliesLoad: (topicId, rootMessageId, cursor) => loadTopicThreadReplies(topicId, rootMessageId, cursor),
  onProfileByIdLoad: (profileId) => loadProfileById(profileId),
  onTopicMessagesLoad: (topicId, beforeSeq) => loadTopicMessages(topicId, beforeSeq),
  onTopicRepliesLoad: (topicId, rootMessageId, afterSeq) => loadTopicReplies(topicId, rootMessageId, afterSeq),
  onTopicLock: (topicId, reason, durationMs) => lockTopic(topicId, reason, durationMs),
  onTopicUnlock: (topicId) => unlockTopic(topicId),
  onTopicMuteStatusLoad: (topicId, profileId) => loadTopicMuteStatus(topicId, profileId),
  onProfileMuteStatusLoad: (profileId) => loadProfileMuteStatus(profileId),
  onTopicMuteHistoryLoad: () => loadMyTopicMuteEvidence(),
  onTopicMuteHistoryLoadForProfile: (profileId) => loadTopicMuteEvidenceForProfile(profileId),
  onTopicMuteProfile: (topicId, profileId, reason, durationMs, sourceMessageId, sourceKind, reasonCategory) =>
    muteProfileInTopic(topicId, profileId, reason, durationMs, sourceMessageId, sourceKind, reasonCategory),
  onTopicUnmuteProfile: (topicId, profileId) => unmuteProfileInTopic(topicId, profileId),
  onProfileUnmuteProfile: (profileId) => unmuteProfileGlobal(profileId),
  onProfileMuteProfile: (profileId, reason, durationMs, reasonCategory) =>
    muteProfileGlobal(profileId, reason, durationMs, reasonCategory),
  onTopicDelete: (topicId, reason) => deleteTopic(topicId, reason),
  onTopicMessageDelete: (topicId, messageId) => deleteTopicMessage(topicId, messageId),
  onTopicMessageEdit: (topicId, messageId, body) => editTopicMessage(topicId, messageId, body),
  onTopicReport: (topicId, reason) => reportTopic(topicId, reason),
  onTopicReportsLoad: (status) => loadTopicReports(status),
  onTopicReportReview: (reportId, status) => reviewTopicReport(reportId, status),
  onGetTopicsVipGateStatus: () => loadTopicsVipGateStatus(),
  // „VIP ограничения за общуване“ сменени (WS) → свеж статус за подкана/панела на гласа без презареждане.
  onVipCommunicationPolicyUpdated: () => voiceOwnVipStatus?.refresh(),
  onClaimTopicsLaunchGift: () => claimTopicsLaunchGiftRequest(),
  onTournamentCreate: (input) => createTournamentRequest(input),
  onTournamentDetailLoad: (tournamentId) => loadTournamentDetail(tournamentId),
  onTournamentActiveMatchRecovered: (assignment) => {
    if (assignment !== null && assignment.reconnectToken !== null) {
      tournamentMatchStartPopup.setAssignment(assignment)
    } else if (assignment === null) {
      tournamentMatchStartPopup.setAssignment(null)
    }
  },
  onTournamentRoundTransitionAssignment: (assignment) => {
    // STATE B (generic across R16->QF/QF->SF/SF->Final) — silently seat-attach
    // via the Phase 1 resume_room {silent:true} protocol so the round starts
    // on time even while the lobby keeps showing the unified inter-round
    // screen, and arm activeRoom's watch so it can enter gameplay itself the
    // instant the room's tournamentAttendance resolves — no visible
    // navigation here, unlike the old direct (non-silent) resumeRoom call.
    tournamentMatchStartPopup.clearAssignmentForRoom(assignment.roomId)
    attemptTournamentRoundTransitionSilentAttach(assignment)
  },
  onTournamentSemifinalResultAckNeeded: (tournamentId, semifinalMatchId) => {
    client.acknowledgeTournamentSemifinalResult(tournamentId, semifinalMatchId)
  },
  onTournamentUnlock: (tournamentId, password) => unlockTournamentDetail(tournamentId, password),
  onTournamentJoin: (tournamentId, password) => joinTournamentRequest(tournamentId, password),
  onTournamentLeave: (tournamentId) => leaveTournamentRequest(tournamentId),
  onTournamentCancel: (tournamentId) => cancelTournamentRequest(tournamentId),
  onTournamentForceRemoveTeam: (tournamentId, teamId) => forceRemoveTournamentTeamRequest(tournamentId, teamId),
  onTournamentForceRemoveEntry: (tournamentId, entryId) => forceRemoveTournamentEntryRequest(tournamentId, entryId),
  onTournamentScheduleUpdate: (tournamentId, scheduledStartAt) => updateTournamentScheduledStartRequest(tournamentId, scheduledStartAt),
  onTournamentPartnerCandidatesLoad: (tournamentId) => loadTournamentPartnerCandidates(tournamentId),
  onTournamentPartnerCandidatesSearch: (tournamentId, query, signal) => searchTournamentPartnerCandidates(tournamentId, query, signal),
  onPendingTournamentPartnerInvitesLoad: () => loadPendingTournamentPartnerInvites(),
  onTournamentPartnerInviteCreate: (tournamentId, inviteeProfileId, password) => createTournamentPartnerInviteRequest(tournamentId, inviteeProfileId, password),
  onTournamentPartnerInviteRespond: (tournamentId, inviteId, action) => respondTournamentPartnerInviteRequest(tournamentId, inviteId, action),
  onTournamentEconomyNotice: (notice: { reason: TournamentEconomyNoticeReason; amount: number }) => {
    tournamentEconomyNotification.handleIncoming({
      eventId: crypto.randomUUID(),
      reason: notice.reason,
      amount: notice.amount,
    })
  },
  onTournamentEnterActiveMatch: (roomId, reconnectToken) => {
    // Директен resume, огледало на tournamentMatchStartPopup.onEnterTournamentMatch
    // по-долу — тук НЕ показваме showSessionInGameOverlay ("В момента се играе
    // игра с този профил"): този бутон се render-ва само когато t.myActiveMatch
    // вече е authoritative-потвърден мач на ТОЗИ профил (виж
    // renderTournamentMatchAssignmentCallout), не сценарий на конфликт с друга
    // активна сесия. Production инцидент root cause: преди тази поправка бутонът
    // оставаше свързан към предишния (pre-tournamentMatchStartPopup) overlay flow
    // и играчите никога не пращаха resume_room, затова attendance/ready
    // оставаше 0 и мачът приключваше служебно на deadline.
    client.resumeRoom(roomId, reconnectToken)
  },
  onNotifFriendRequestClick: (friendshipId) => {
    const req = lobby?.getPendingFriendRequest(friendshipId)
    if (!req) return
    friendRequestNotification.showRequest({
      friendshipId: req.friendshipId,
      fromProfileId: req.fromProfileId,
      fromDisplayName: req.fromDisplayName,
      fromAvatarUrl: req.fromAvatarUrl,
    })
  },
  onMarkGiftNotificationRead: async (giftId) => {
    try {
      await fetch(`${getApiBaseUrl()}/api/gifts/${encodeURIComponent(giftId)}/read-notification`, {
        method: 'POST',
        credentials: 'include',
      })
    } catch {
      // best-effort — notification already removed from UI
    }
  },
  onMarkAcceptanceNotificationRead: async (friendshipId) => {
    const response = await fetch(
      `${getApiBaseUrl()}/api/friends/${encodeURIComponent(friendshipId)}/read-acceptance`,
      { method: 'POST', credentials: 'include' },
    )
    if (!response.ok) {
      throw new Error(`read-acceptance failed: ${response.status}`)
    }
  },
})

const activeRoom = createActiveRoomFlowController({
  root: rootElement,
  gameAudio,
  isConnected: () => client.isConnected(),
  leaveActiveRoom: (roomId, acceptPenalty = false) => {
    client.leaveActiveRoom(roomId, acceptPenalty)
  },
  submitCutIndex: (roomId, cutIndex) => {
    client.submitCutIndex(roomId, cutIndex)
  },
  submitBidAction: (roomId, action) => {
    client.submitBidAction(roomId, action)
  },
  submitPlayCard: (roomId, cardId, declarationKeys) => {
    client.submitPlayCard(roomId, cardId, declarationKeys)
  },
  submitSweepDecision: (roomId, decision) => {
    client.submitSweepDecision(roomId, decision)
  },
  resumeHumanControl: (roomId) => {
    client.resumeHumanControl(roomId)
  },
  submitPartnerRating: (roomId, ratingValue, requestId) => {
    client.submitPartnerRating(roomId, ratingValue, requestId)
  },
  requestCampaignMatchCredit: (roomId, matchEndedAt) => {
    client.requestCampaignMatchCredit('belot', roomId, matchEndedAt)
  },
  sendReplayVote: (roomId) => {
    client.sendReplayVote(roomId)
  },
  sendLeaveMatchVote: (roomId) => {
    client.sendLeaveMatchVote(roomId)
  },
  sendEmojiReaction: (roomId, emojiId) => {
    client.sendEmojiReaction(roomId, emojiId)
  },
  sendPhraseReaction: (roomId, phraseId) => {
    client.sendPhraseReaction(roomId, phraseId)
  },
  sendTableGift: (roomId, recipientProfileId, giftItemId, requestId) => {
    client.sendTableGift(roomId, recipientProfileId, giftItemId, requestId)
  },
  // Reuse на СЪЩИЯ public catalog endpoint като lobby gift модала.
  onGiftItemCatalogLoad: () => loadGiftItemCatalog(),
  onProfileByIdLoad: (profileId) => loadProfileById(profileId),
  getAuthSession: () => currentAuthSession,
  requestPlayerProfile: (roomId, seat) => {
    client.requestPlayerProfile(roomId, seat)
  },
  getFriendshipAction: (profileId) => lobby?.getFriendshipActionForProfile(profileId) ?? null,
  onSendFriendRequest: async (profileId) => {
    const result = await submitFriendRequest(profileId)
    if (result.ok) {
      lobby?.setFriendships(result.friendships)
      return { ok: true, newLabel: 'Поканата е изпратена' }
    }
    return { ok: false, message: result.message }
  },
  onLikeProfile: (profileId) => submitProfileLike(profileId),
  onBlockProfile: async (profileId) => {
    const result = await submitProfileBlock(profileId)
    if ('ok' in result && !result.ok) return { message: result.protectedStaffProfile ? null : result.message }
    return { message: 'blocked' in result && result.blocked ? 'Играчът е блокиран.' : 'Операцията не успя.' }
  },
  onBlockProfileFull: (profileId) => submitProfileBlock(profileId),
  showLobby: (errorText = null, leftRoomId = null) => {
    // Ако tournamentMatchStartPopup в момента сочи точно към стаята, която
    // играчът напуска (мач приключил — win/loss/walkover), изчистваме stale
    // assignment-а тук, вместо да оставим countdown-а да замръзне на 00:00
    // и бутонът "Влез в турнира" да сочи към вече затворена/чужда стая.
    if (leftRoomId !== null) {
      tournamentMatchStartPopup.clearAssignmentForRoom(leftRoomId)
    }
    // Отложената (по време на другата игра) проверка за връщане в турнира —
    // освен ако играчът вече влиза в турнира през известие.
    if (deferredTournamentReturnId !== null) {
      const deferredId = deferredTournamentReturnId
      deferredTournamentReturnId = null
      if (pendingTournamentJoinAfterLeave === null && pendingTournamentEntryAfterLeave === null) {
        void resolveAndRouteTournamentReturn(deferredId)
      }
    }
    lobby.setConnected(client.isConnected())
    lobby.resetToLobby()
    lobby.setErrorText(errorText)
    void loadAuthSession()
    void attemptPendingChatRefresh()
    requestPwaUpdateApplyAttempt()
    // Фаза 9 (§5) — Белот стаята (End Game/replay-declined/guest-trial-end...)
    // точно се напусна, играчът е потвърдено обратно в лобито. Безопасен
    // момент да опитаме следващото опашено кампанийно поздравление, ако има.
    lobby.maybeShowCampaignRewardCongratulations()
    // „Празнични оферти“: оферта, активирана докато играчът е играл, се показва при връщането в лобито
    // (без заявка, освен ако сървърът е казал, че я е задържал заради играта).
    lobby.maybeShowShopBannerOffers()
  },
  startNewGame: (stake, displayName) => {
    lobby.setConnected(client.isConnected())
    lobby.startMatchmaking(stake, displayName)
    void attemptPendingChatRefresh()
  },
  onGuestTrialReplayRequested: () => {
    lobby.setConnected(client.isConnected())
    lobby.startMatchmaking(GUEST_TRIAL_STAKE)
  },
  fetchTournamentDetail: async (tournamentId) => {
    const result = await loadTournamentDetail(tournamentId)
    return result.ok ? result.tournament : null
  },
  acknowledgeTournamentSemifinalResult: (tournamentId, semifinalMatchId) => {
    client.acknowledgeTournamentSemifinalResult(tournamentId, semifinalMatchId)
  },
  onEnterWaitingForNextTournamentRound: (_feeder, tournamentId, result) => {
    currentFeederWaitingState = null
    tournamentFeederWaitingStrip.setState(null)
    lobby?.showTournamentInterRoundPendingResult(tournamentId, result)
  },
  onTournamentFinalResultContinue: (tournamentId) => {
    currentFeederWaitingState = null
    tournamentFeederWaitingStrip.setState(null)
    tournamentMatchStartPopup.setAssignment(null)
    lobby?.showTournamentDetail(tournamentId)
  },
  requestBidResync: () => {
    // Съществуващият resume_room round-trip е безопасен/идемпотентен дори
    // ако тази връзка вече е коректно attach-ната към стаята (виж
    // tryResumeRoomForConnection на сървъра — при съвпадащ roomId/token
    // връща веднага, БЕЗ state мутация, но пак праща room_resumed + свеж
    // room_snapshot). Не изобретяваме нов resync protocol.
    requestActiveRoomResume()
  },
  forceReconnectForZombieConnection: () => {
    recoverFromUnresponsiveSocket('submit_watchdog')
  },
  // Belot Spectator Mode ("Гледай", Phase 3B) — "Изход" докато гледаш.
  // Optimistic/immediate local cleanup (activeRoom.exitSpectatorView) +
  // explicit unwatch_belot_room send & lobby navigation (виж §14 брифа:
  // "ако server ACK се забави, UX не трябва да остане блокиран"). Единен
  // helper с belot_spectate_ended handling по-долу (виж §15 "не дублирай
  // два различни cleanup flow-а").
  onSpectatorExitRequested: (_roomId) => {
    activeRoom.exitSpectatorView()
    lobby?.unwatchBelotSpectatorRoom()
  },
})

const tournamentFeederWaitingStripContainer = document.createElement('div')
tournamentFeederWaitingStripContainer.id = 'global-tournament-feeder-waiting-strip'
document.body.appendChild(tournamentFeederWaitingStripContainer)

const tournamentFeederWaitingStrip = createTournamentFeederWaitingStrip({
  container: tournamentFeederWaitingStripContainer,
})
let currentFeederWaitingState: TournamentFeederWaitingState | null = null

const tournamentMatchStartNotifContainer = document.createElement('div')
tournamentMatchStartNotifContainer.id = 'global-tournament-match-start-notifications'
document.body.appendChild(tournamentMatchStartNotifContainer)

const tournamentMatchStartPopup = createTournamentMatchStartPopup({
  container: tournamentMatchStartNotifContainer,
  isInOtherActiveGame: () => activeRoom.getActiveNonTournamentRoomInfo(),
  isViewingAssignedRoom: (roomId) => activeRoom.getCurrentRoomId() === roomId,
  onEnterTournamentMatch: (assignment) => {
    if (assignment.reconnectToken === null) return
    client.resumeRoom(assignment.roomId, assignment.reconnectToken)
  },
  onLeaveAndEnterTournamentMatch: (assignment, conflictRoomId) => {
    deferredTournamentReturnId = null
    tournamentAutoResumeBlockedRoomId = null
    // Етап 5: сървърът вече може да е извел играча от тази игра (автоматично извеждане при
    // старта на турнира) — тогава НЕ се праща повторна заявка „напусни“, влиза се директно.
    if (activeRoom.getActiveNonTournamentRoomInfo()?.roomId !== conflictRoomId) {
      pendingTournamentEntryAfterLeave = null
      if (assignment.reconnectToken !== null) client.resumeRoom(assignment.roomId, assignment.reconnectToken)
      return
    }
    pendingTournamentEntryAfterLeave = assignment
    client.leaveActiveRoom(conflictRoomId, true)
  },
})

window.setInterval(() => tournamentMatchStartPopup.tick(), 1000)

// ─── Едно Белот участие: известие „Започнал турнир“ ─────────────────────────
// Показва се при край на обикновен мач (belot_match_ended_tournament_status),
// докато турнирният мач на играча тече. Стои до приемане/отказ или до края
// на участието (tournament_participation_ended). Отказът е за конкретния
// турнирен мач (sessionStorage — и след презареждане).
const tournamentJoinPromptContainer = document.createElement('div')
tournamentJoinPromptContainer.id = 'global-tournament-join-prompt'
document.body.appendChild(tournamentJoinPromptContainer)

const TOURNAMENT_JOIN_PROMPT_DISMISSED_STORAGE_KEY = 'belot-tournament-join-prompt-dismissed'
let tournamentJoinPromptTarget: { tournamentId: string; matchId: string; roomId: string } | null = null
// Приел е: първо се напуска приключилата стая, после се влиза в турнира.
let pendingTournamentJoinAfterLeave: string | null = null
// Последното известие от съществуващия popup по време на друга игра (за
// изчистване при край на турнирния мач/участието).
let otherGameTournamentPopupTarget: { tournamentId: string; matchId: string; roomId: string } | null = null
// Блокиращият modal не се показва, докато играчът е в друга игра — отлага
// се до връщането в лобито.
let deferredTournamentReturnId: string | null = null
// Турнирна стая, чийто вход сървърът отказа заради друг активен мач (друго
// устройство) — без автоматични повторни resume_room опити за нея.
let tournamentAutoResumeBlockedRoomId: string | null = null

function readDismissedTournamentJoinPromptMatchIds(): Set<string> {
  try {
    const raw = window.sessionStorage.getItem(TOURNAMENT_JOIN_PROMPT_DISMISSED_STORAGE_KEY)
    const parsed: unknown = raw === null ? [] : JSON.parse(raw)
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [])
  } catch {
    return new Set()
  }
}

function markTournamentJoinPromptDismissed(matchId: string): void {
  const ids = readDismissedTournamentJoinPromptMatchIds()
  ids.add(matchId)
  try {
    window.sessionStorage.setItem(TOURNAMENT_JOIN_PROMPT_DISMISSED_STORAGE_KEY, JSON.stringify([...ids].slice(-20)))
  } catch {
    // sessionStorage недостъпен — отказът важи до края на страницата
  }
}

const tournamentJoinPrompt = createTournamentJoinPromptPopup({
  container: tournamentJoinPromptContainer,
  onAccept: () => {
    void acceptTournamentJoinPrompt()
  },
  onDismiss: () => {
    if (tournamentJoinPromptTarget !== null) markTournamentJoinPromptDismissed(tournamentJoinPromptTarget.matchId)
    closeTournamentJoinPrompt()
  },
})

function showTournamentJoinPrompt(assignment: TournamentMatchAssignmentSnapshot): void {
  if (readDismissedTournamentJoinPromptMatchIds().has(assignment.matchId)) return
  tournamentMatchStartPopup.setAssignment(null)
  otherGameTournamentPopupTarget = null
  tournamentJoinPromptTarget = { tournamentId: assignment.tournamentId, matchId: assignment.matchId, roomId: assignment.roomId }
  tournamentJoinPrompt.show()
}

// Полуфинал -> финал: известието остава и води към актуалния мач.
function updateTournamentJoinPromptAssignment(assignment: TournamentMatchAssignmentSnapshot): void {
  if (tournamentJoinPromptTarget === null || tournamentJoinPromptTarget.tournamentId !== assignment.tournamentId) return
  tournamentJoinPromptTarget = { tournamentId: assignment.tournamentId, matchId: assignment.matchId, roomId: assignment.roomId }
}

function closeTournamentJoinPrompt(): void {
  tournamentJoinPromptTarget = null
  tournamentJoinPrompt.hide()
}

// Влизане по актуалното назначение (съществуващите resume_room/takeover и
// STATE A/B пътища), след като приключилата стая вече е напусната.
async function routeTournamentJoin(tournamentId: string): Promise<void> {
  const result = await loadTournamentDetail(tournamentId)
  if (!result.ok) return
  const destination = resolveTournamentReturnDestination(result.tournament)
  if (destination === null) return
  if (!('assignment' in destination)) {
    if (isTournamentForceReturnRequired(result.tournament)) {
      const ack = await acknowledgeTournamentBotReturn(tournamentId)
      if (!ack.ok) return
    }
    lobby.navigateToTournamentDetail(destination.tournamentId)
    return
  }
  const { assignment } = destination
  if (assignment.reconnectToken === null) return
  tournamentAutoResumeBlockedRoomId = null
  client.resumeRoom(assignment.roomId, assignment.reconnectToken)
}

async function acceptTournamentJoinPrompt(): Promise<void> {
  const target = tournamentJoinPromptTarget
  if (target === null) return
  // Актуалното назначение — ако участието вече е приключило, само затваря.
  const result = await loadTournamentDetail(target.tournamentId)
  if (!result.ok) return
  if (resolveTournamentReturnDestination(result.tournament) === null) {
    closeTournamentJoinPrompt()
    return
  }
  closeTournamentJoinPrompt()
  deferredTournamentReturnId = null
  const otherGame = activeRoom.getActiveNonTournamentRoomInfo()
  if (otherGame !== null) {
    // Приключилата стая — без глоба (сървърът не начислява при край на мача).
    pendingTournamentJoinAfterLeave = target.tournamentId
    client.leaveActiveRoom(otherGame.roomId, false)
    return
  }
  await routeTournamentJoin(target.tournamentId)
}

// Етап 5: известие след успешно автоматично извеждане от игра при старта на турнира.
const tournamentAutoExitNoticeContainer = document.createElement('div')
tournamentAutoExitNoticeContainer.id = 'global-tournament-auto-exit-notice'
document.body.appendChild(tournamentAutoExitNoticeContainer)
const tournamentAutoExitNotice = createTournamentAutoExitNotice({ container: tournamentAutoExitNoticeContainer })

// Телефон: турнирните известия под светлия хедър / над долната навигация,
// без застъпване помежду им (desktop — без промяна).
installMobileNoticeLayout({
  appRoot: rootElement,
  topContainers: [tournamentAutoExitNoticeContainer, tournamentEconomyNotifContainer, tournamentPartnerInviteNotifContainer, tournamentMatchStartNotifContainer, tournamentJoinPromptContainer],
  bottomContainers: [tournamentFeederWaitingStripContainer],
})

const tournamentReclaimModalContainer = document.createElement('div')
tournamentReclaimModalContainer.id = 'global-tournament-reclaim-modal'
document.body.appendChild(tournamentReclaimModalContainer)

// Blocking "Поеми играта" modal (§"BLOCKING MODAL" / "ОСНОВЕН ПРИНЦИП" в
// допълнението) — vezan е към ACTIVE TOURNAMENT PARTICIPATION lifecycle-а
// на профила, НЕ към lifecycle-а на един конкретен match/room. Затова не
// пази assignment/destination state тук — currentTournamentReclaimTournamentId
// пази само КОЙ турнир в момента изисква връщане; конкретният destination
// (attendance/countdown/gameplay/STATE A/STATE B) се re-resolve-ва ИЗЦЯЛО
// наново при всеки re-check (login/reconnect push, match completion push,
// и особено при самия button click — виж resolveAndRouteTournamentReturn
// по-долу), никога от кеширан snapshot.
const tournamentReclaimModal = createTournamentReclaimModal({
  container: tournamentReclaimModalContainer,
  onReclaimClick: () => {
    void resolveAndRouteTournamentReturn(currentTournamentReclaimTournamentId, { fromButtonClick: true })
  },
})
let currentTournamentReclaimTournamentId: string | null = null

// Единствената authoritative проверка "трябва ли да блокирам сайта за този
// турнир" + "къде да route-на при click" (§"НЕ ВРЪЗВАЙ BLOCKING MODAL САМО
// С ACTIVE ROOM" в допълнението) — fetch-va СЪЩИЯ tournament detail endpoint,
// който вече храни tournament-detail екрана, и минава през
// resolveTournamentReturnDestination (myActiveMatch/myInterRoundWaiting).
// null резултат = authoritative "no active participation" (elimination/
// finished/terminal) — единственото легитимно основание да СЕ затвори modal-ът
// автоматично; всякакво друго non-null поддържа/route-ва modal-а нататък.
async function resolveAndRouteTournamentReturn(
  tournamentId: string | null,
  options: { fromButtonClick: boolean } = { fromButtonClick: false },
): Promise<void> {
  if (tournamentId === null) return
  // Едно Белот участие: докато играчът е в друга Belot игра — без блокиращ
  // modal (и без HTTP заявка); проверката се прави при връщане в лобито.
  if (!options.fromButtonClick && activeRoom.getActiveNonTournamentRoomInfo() !== null) {
    deferredTournamentReturnId = tournamentId
    return
  }
  const result = await loadTournamentDetail(tournamentId)
  if (!options.fromButtonClick && activeRoom.getActiveNonTournamentRoomInfo() !== null) {
    deferredTournamentReturnId = tournamentId
    return
  }
  if (!result.ok) {
    // Detail fetch неуспешен (напр. временна мрежова грешка) — не затваряй
    // modal-а спекулативно на base на нищо, задръж текущото видимо
    // състояние до следващия authoritative re-check.
    return
  }
  // КЛЮЧОВА ПОПРАВКА (§"КРИТИЧНО РАЗГРАНИЧЕНИЕ" в допълнението): "активно
  // tournament participation" (destination !== null) НЕ е доказателство за
  // force-return — нормален participant, който лично е играл, също се
  // вижда в STATE A/B. Единственото authoritative "трябва да покажа
  // blocking modal" условие е isTournamentForceReturnRequired
  // (viewerHasUnresolvedBotReplacement, computed server-side от реални
  // tournament_match_no_show_replacements редове), проверено ПЪРВО.
  if (!isTournamentForceReturnRequired(result.tournament)) {
    if (currentTournamentReclaimTournamentId === tournamentId) {
      currentTournamentReclaimTournamentId = null
      tournamentReclaimModal.hide()
    }
    return
  }
  const destination = resolveTournamentReturnDestination(result.tournament)
  // Едно Белот участие: отказано „Започнал турнир“ за същия мач -> без
  // автоматичен блокиращ modal (ръчният вход остава; бутонът пак работи).
  if (
    !options.fromButtonClick &&
    destination !== null &&
    'assignment' in destination &&
    readDismissedTournamentJoinPromptMatchIds().has(destination.assignment.matchId)
  ) {
    if (currentTournamentReclaimTournamentId === tournamentId) {
      currentTournamentReclaimTournamentId = null
      tournamentReclaimModal.hide()
    }
    return
  }
  if (destination === null) {
    // Force-return е бил TRUE, но вече няма active destination — team-ът е
    // елиминиран/турнирът е приключил за профила. Authoritative "no active
    // participation" сигнал, единственото друго легитимно основание за
    // auto-close, редом до successful reclaim (виж room_resumed handler-а).
    currentTournamentReclaimTournamentId = null
    tournamentReclaimModal.hide()
    return
  }
  currentTournamentReclaimTournamentId = tournamentId
  tournamentReclaimModal.show(result.tournament.name)
  if (!options.fromButtonClick) return
  // Само реален click route-ва някъде — самото show()/re-resolve при push
  // не трябва да "скача" автоматично никъде, само да update-не modal-а.
  switch (destination.kind) {
    case 'state-a':
    case 'state-b': {
      // §"AUTHORITATIVE RETURN ACTION" във второто допълнение — STATE A/B
      // нямат runnable match/room да swap-нат (за разлика от gameplay по-
      // долу), затова тук е единственото място, където трябва explicit
      // server-side "human се върна" action, за да не остане persisted
      // replacement ред 'active' завинаги само защото играчът е navigate-нал
      // към detail екрана. Ако acknowledge fail-не, НЕ навигираме — modal-ът
      // остава видим и requirement-ът legitimately остава true (виж
      // ACKNOWLEDGE_BOT_RETURN_FAILURE_MESSAGES в index.ts).
      const ack = await acknowledgeTournamentBotReturn(tournamentId)
      if (!ack.ok) {
        if (ack.reason === 'beta_access_required') {
          currentTournamentReclaimTournamentId = null
          tournamentReclaimModal.hide()
          lobby.openTournamentBetaAccessModal()
        }
        return
      }
      currentTournamentReclaimTournamentId = null
      tournamentReclaimModal.hide()
      lobby.navigateToTournamentDetail(destination.tournamentId)
      return
    }
    case 'attendance':
    case 'countdown':
    case 'gameplay': {
      // reuse съществуващия resume_room flow. tryTakeoverNoShowBot на
      // сървъра вече покрива И countdown (бот е седнал на мястото от
      // момента на bot-fill resolution-а, доста преди gameplay да
      // стартира), не само истински in_progress gameplay — виж
      // ensureTournamentBotsInRuntime в tournamentCoordinator.ts.
      const { assignment } = destination
      if (assignment.reconnectToken === null) return
      client.resumeRoom(assignment.roomId, assignment.reconnectToken)
      return
    }
  }
}

// Server-authoritative "human се върна" action ИЗВЪН gameplay (§"AUTHORITATIVE
// RETURN ACTION" във второто допълнение) — reuse на съществуващия
// tournament_match_no_show_replacements lifecycle (markReplacementCompletedStatement),
// идентично на gameplay reclaim пътя, само без room/seat swap. Idempotent
// (двоен click връща alreadyResolved:true, не грешка).
async function acknowledgeTournamentBotReturn(
  tournamentId: string,
): Promise<{ ok: true } | { ok: false; reason?: string }> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tournaments/${encodeURIComponent(tournamentId)}/acknowledge-bot-return`, {
      method: 'POST',
      credentials: 'include',
    })
    const data = (await response.json()) as { ok: boolean; reason?: string }
    return response.ok && data.ok ? { ok: true } : { ok: false, reason: data.reason }
  } catch {
    return { ok: false }
  }
}

function clearReconnectTimer(): void {
  if (reconnectTimerId === null) {
    return
  }

  window.clearTimeout(reconnectTimerId)
  reconnectTimerId = null
}

function scheduleServerReconnect(delayOverrideMs?: number): void {
  if (isPageUnloading) {
    return
  }

  // S2Б: при собственик supervisor (латчнат флаг `supervisor`; лоби/Ludo/първоначално свързване) — ЕДИН график с backoff,
  // gate за офлайн/скрита страница и watchdog; legacy таймерът не се ползва (никога двама собственици). Иначе — досегашното.
  if (connectionSupervisor?.requestAttempt(delayOverrideMs) === true) {
    return
  }

  if (reconnectTimerId !== null) {
    return
  }

  // Досегашната линейна стъпка (1..5 s) с ±25% jitter. Етап 3: след временен
  // неуспех на тихото възстановяване — паузата от координатора (1, 2, 4, 8 s).
  const delayMs = delayOverrideMs ?? getReconnectDelayMs(reconnectAttempt, SERVER_RECONNECT_DELAY_MS, SERVER_RECONNECT_MAX_DELAY_MS)

  reconnectAttempt += 1
  reconnectTimerId = window.setTimeout(() => {
    reconnectTimerId = null
    client.connect()
  }, delayMs)
}

// STATE B silent attach (§ "SILENT ATTACH") — shared by the lobby's
// onTournamentRoundTransitionAssignment (first attempt, fired once
// myActiveMatch is round_transition) and the tournament_match_assigned
// handler below (retry vehicle: the coordinator re-sends this message on
// every tick for every runnable match, so a failed first attempt gets
// naturally retried on the next tick once silentAttachedRoundTransitionRoomId
// is cleared — see the room_resume_failed handler — without a new client
// timer/poll). Guarded by silentAttachedRoundTransitionRoomId so a
// successful attach is never re-sent.
function attemptTournamentRoundTransitionSilentAttach(assignment: TournamentMatchAssignmentSnapshot): void {
  if (assignment.reconnectToken === null) return
  if (silentAttachedRoundTransitionRoomId === assignment.roomId) return
  silentAttachedRoundTransitionRoomId = assignment.roomId
  activeRoom.armPendingTournamentSilentEntry({
    roomId: assignment.roomId,
    seat: assignment.seat,
    stake: 5000,
  })
  client.resumeRoom(assignment.roomId, assignment.reconnectToken, true)
}

// Мъртва (полуотворена) връзка по време на активна стая — от submit
// watchdog-а (изгубена карта/обява) или от liveness монитора (тишина + без
// pong). client.disconnect() тук НЕ стига: при полуотворена TCP връзка
// браузърът чака Close frame от сървъра (Chromium — 60 сек) преди 'close',
// а дотогава ръката е заключена и snapshot-и не идват (играта "замръзва",
// докато сървърът продължава). abandonUnresponsiveSocket() вика onClose()
// веднага -> тих reconnect + resume_room в същата стая (виж
// isZombieBidReconnectInFlight). Никога не изпраща ход повторно.
function recoverFromUnresponsiveSocket(reason: string): void {
  if (!activeRoom.hasActiveRoom()) return
  console.warn('[game-server] unresponsive socket, reconnecting:', reason)
  isZombieBidReconnectInFlight = true
  if (!client.abandonUnresponsiveSocket(reason)) {
    scheduleServerReconnect()
  }
}

// Само докато сме participant в активна стая (има какво да resume-нем):
// там тишината от сървъра означава замръзнала игра. Пинг се праща само при
// тишина, затова при нормална игра натоварване няма.
const activeRoomLivenessMonitor = createConnectionLivenessMonitor({
  isEnabled: () => activeRoom.getResumeInfo() !== null,
  getMsSinceLastServerMessage: () => client.getMsSinceLastServerMessage(),
  sendPing: () => client.ping(),
  onUnresponsive: () => recoverFromUnresponsiveSocket('liveness_timeout'),
})
activeRoomLivenessMonitor.start()

// Свара: същата проверка за жива връзка, но отделен инстанс със собствена
// реакция — пътят на Свара (onClose → 'svara-reconnect' → svara-resync), без
// да се засяга Белот. Полуотворен socket (readyState OPEN, но нищо не стига)
// иначе остава незабелязан: масата „замръзва“, ходовете изтичат на сървъра, а
// екранът „Връзката със сървъра е прекъсната“ чака отговор по мъртвия socket.
// Изоставя се само OPEN socket на контекст на Свара → повторно извикване (вкл.
// едновременно от offline/health/liveness) е без ефект, без цикли.
// Причината за последното изоставяне — за диагностиката `[svara-recovery]` (close събитието, което следва, е резултат от нея).
const SVARA_RESYNC_DIAG_MS = 20_000
let lastSvaraAbandonReason: string | null = null
function abandonSvaraSocket(reason: string): boolean {
  if (!isSvaraReconnectContext() || !client.isConnected()) return false
  console.warn('[game-server] unresponsive Svara socket, reconnecting:', reason)
  lastSvaraAbandonReason = reason
  lobby.noteSvaraRecovery('outage_begin', { cause: 'abandon', reason })
  return client.abandonUnresponsiveSocket(reason)
}
const svaraLivenessMonitor = createConnectionLivenessMonitor({
  isEnabled: () => isSvaraReconnectContext(),
  getMsSinceLastServerMessage: () => client.getMsSinceLastServerMessage(),
  sendPing: () => client.ping(),
  onUnresponsive: () => { abandonSvaraSocket('svara_liveness_timeout') },
})
svaraLivenessMonitor.start()

// ─── net-recovery S1Б: Ludo reconnect (флагове ludoCtx / ludoLiveness / ludoEndResolve) ───
// Мъртъв (полуотворен) socket в мач на „Човече“ → изоставя се → пътят `ludo-reconnect` (без reload). Само при участник в
// мач, ефективен `ludoCtx` (liveness без него би довела до reload — затова зависи и от двата флага).
function abandonLudoSocket(reason: string): boolean {
  if (!isLudoRecoveryContext() || !client.isConnected()) return false
  console.warn('[game-server] unresponsive Ludo socket, reconnecting:', reason)
  return client.abandonUnresponsiveSocket(reason)
}
const ludoLivenessMonitor = createConnectionLivenessMonitor({
  isEnabled: () => isLudoRecoveryContext() && netRecovery.flags.isEnabled('ludoLiveness'),
  getMsSinceLastServerMessage: () => client.getMsSinceLastServerMessage(),
  sendPing: () => client.ping(),
  onUnresponsive: () => { abandonLudoSocket('ludo_liveness') },
})
// Мониторът върви САМО докато трае мачът (start при монтиране, stop при разрушаване) — няма постоянен интервал.
let ludoLivenessRunning = false
function syncLudoLivenessMonitor(): void {
  const shouldRun = lobby.hasActiveLudoParticipantMatch() && netRecovery.flags.isEnabled('ludoCtx') && netRecovery.flags.isEnabled('ludoLiveness')
  if (shouldRun && !ludoLivenessRunning) {
    ludoLivenessRunning = true
    ludoLivenessMonitor.start()
  } else if (!shouldRun && ludoLivenessRunning) {
    ludoLivenessRunning = false
    ludoLivenessMonitor.stop()
  }
}
netRecovery.flags.subscribe(() => { try { syncLudoLivenessMonitor() } catch { /* без ефект върху играта */ } })

const ludoConnectionBar = createLudoConnectionBar({
  onRetry: () => { netRecovery.onRetryClick(); ludoRecoveryRef?.retryClick() },
  // S2А: при спрян автоматичен reload лентата има само изричния избор (`user_confirmed`); иначе — досегашният път на адаптера.
  onReload: () => { if (reloadConfirmOffered && reloadOfferSurface === 'ludo-bar') forceOfflineLobbyReload('user_confirmed'); else ludoRecoveryRef?.reloadClick() },
  onRecheck: () => { ludoRecoveryRef?.recheckClick() },
  onExitToList: () => { ludoRecoveryRef?.exitClick() },
})
ludoRecoveryRef = createLudoReconnect({
  flags: cycleOwners.forOwner('ludo'),
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: (id) => window.clearTimeout(id as number),
  getMatch: () => lobby.getActiveLudoMatchInfo(),
  getExpectedProfileId: () => currentAuthSession?.profile.profileId ?? null,
  setInputLocked: (locked) => {
    ludoInputLocked = locked
    document.querySelector('[data-ludo-overlay-root="1"]')?.toggleAttribute('data-ludo-input-locked', locked)
  },
  requestResync: () => {
    if (!client.isConnected()) return false
    client.requestLudoGameState()
    return true
  },
  requestStatus: (matchId) => client.requestLudoMatchStatus(matchId),
  requestGamesList: () => {
    if (!client.isConnected()) return false
    client.requestLudoGamesList()
    return true
  },
  presentConfirmedEnd: (winnerProfileId) => lobby.presentLudoConfirmedEnd(winnerProfileId),
  exitToGames: () => lobby.exitLudoMatchLocally(),
  reconnectNow: (reason) => netRecovery.transport.reconnectNow(reason),
  // Изричният избор „Презареди страницата“ — единственият reload от Ludo контекст (минава през ReloadGate; S2А: `user_confirmed`).
  reload: () => forceOfflineLobbyReload('user_confirmed'),
  isSocketOpen: () => client.isConnected(),
  // S2А: докато е предложен избор за reload, лентата на адаптера не го презаписва.
  renderBar: (view) => { if (reloadConfirmOffered && reloadOfferSurface === 'ludo-bar') return; ludoConnectionBar.render(view) },
  onOutageBegin: () => netRecovery.onLudoOutageBegin(),
  onRecovered: () => netRecovery.onLudoRecovered(),
})
netRecovery.adapters.register(ludoRecoveryRef.adapter)

// Домино (Етап 5Е): ReconnectAdapter и следене на мача — само мрежов слой, без екран. Единствената заявка е `request_domino_match_state`; игрови команди никога не се повтарят автоматично.
dominoRecoveryRef = createDominoReconnect({
  flags: cycleOwners.forOwner('domino'),
  setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: (id) => window.clearTimeout(id as number),
  getExpectedProfileId: () => currentAuthSession?.profile.profileId ?? null,
  requestState: (matchId) => {
    if (!client.isConnected()) return false
    client.requestDominoMatchState(matchId ?? undefined)
    return true
  },
  // Игровото поле (Етап 7Б): защитеното състояние, известието за активен мач, изходът на команда и непоказаните резултати. Екранът се зарежда динамично (само при мач) и получава съобщенията по ред.
  // Състоянията и известията минават ПО РЕД през моста (известие след първото състояние намира вече отворено поле — без прозорец „Върни се“ при нормален старт); ако екранът не може да се зареди, мачът не остава
  // без път назад: вдига се прозорецът „Върни се“ с повторен опит.
  onState: (message) => { void dominoMatchBridge.onState(message) },
  onActiveMatch: (message) => {
    if (message.phase !== 'finished') dominoActiveMatchUnsettled = true
    void dominoMatchBridge.onActiveMatch(message).then(() => { dominoActiveMatchUnsettled = false; lobby.syncCampaignRewardCongratulationsWithGameState() })
  },
  // Етап 7Г: сървърът не познава мача на профила — задължителният прозорец отпада; за отворен мач — проверка за анулиране.
  onMatchGone: (info) => {
    // Фактът за мача пада ВЕДНАГА (независимо от опашката за зареждане на екрана): зависнал внос не оставя прозорец „Върни се“ за мач, който сървърът не познава.
    dominoMandatoryRef?.clear(info.matchId ?? undefined)
    void withDominoMatchScreen((screen) => screen.applyMatchGone(info)).then(() => lobby.syncCampaignRewardCongratulationsWithGameState())
  },
  onCommandResult: (message) => { void withDominoMatchScreen((screen) => screen.applyCommandResult(message)) },
  onResults: (message) => { void withDominoMatchScreen((screen) => screen.applyResults(message)) },
  // Етап 9А: трайно известие за анулиран мач (при удостоверяване, при заявка и на живо) — със сумата от финансовия ledger на сървъра.
  onCancellations: (message) => {
    for (const notice of message.cancellations) dominoMandatoryRef?.clear(notice.matchId) // анулираният мач няма какво да се „връща“ — и без зареден екран
    void withDominoMatchScreen((screen) => screen.applyCancellations(message))
  },
  // Етап 7В: емотикон на играч към масата.
  onEmojiReaction: (message) => { void withDominoMatchScreen((screen) => screen.applyEmojiReaction(message)) },
})
netRecovery.adapters.register(dominoRecoveryRef.adapter)
/** Етап 5Е: активен мач на Домино при ефективен `dominoCtx` (следен от известието за активен мач и от защитеното състояние). */
function isDominoRecoveryContext(): boolean {
  return dominoRecoveryRef?.isContextActive() === true
}

// ── Домино: игрово поле (Етап 7Б) ──
/** Известните имена/аватари на участниците (от чакалнята и от профилите) — за таблото и местата. */
const dominoKnownProfiles = new Map<string, { displayName: string; avatarUrl: string | null }>()
/** Полът на профилите (за гласа „Пас“ — мъжки/женски): публична част от профила; сървърът на Домино не го праща. Зарежда се веднъж на профил. */
const dominoProfileGenders = new Map<string, PlayerGender | null>()

/**
 * Етап 7Г: след край/напускане/анулиране на мача изплащането или връщането на входа е асинхронно (трайна опашка на сървъра), затова балансът се опреснява веднага и още два пъти (без да се трупат
 * заявки; всяко ново извикване започва наново). Не е живо пресмятане на клиента — само четене на сметката от сървъра.
 */
let dominoBalanceRefreshTimers: number[] = []
function refreshDominoBalanceStaged(): void {
  for (const id of dominoBalanceRefreshTimers) window.clearTimeout(id)
  dominoBalanceRefreshTimers = []
  refreshAuthSessionInBackground()
  for (const delayMs of [2500, 7000]) dominoBalanceRefreshTimers.push(window.setTimeout(() => refreshAuthSessionInBackground(), delayMs))
}

dominoMandatoryRef = createDominoMandatoryReturn({
  isSignedIn: () => currentAuthSession !== null,
  isLandingShown: () => document.getElementById('pwa-landing-overlay') !== null,
  isBoardOpen: (matchId) => dominoMatchScreenRef !== null && dominoMatchScreenRef.isOpen() && dominoMatchScreenRef.getMatchId() === matchId,
  // „Върни се“: полето се зарежда (при предишен неуспех — наново) и иска състояние; неуспехът връща прозореца веднага, с пояснение.
  onReturn: (matchId) => dominoScreenRunner.run((screen) => screen.reopen(matchId), { explicit: true }),
})

/** Етап 7Г: кратките звукови ефекти на мача — общият контролер на игровите звуци (Белот) и общата настройка „Звуци по време на игра“; нови файлове няма. */
const dominoAudio: DominoMatchAudioPort = {
  prime: () => gameAudio.primeGameplaySfx(),
  tilePlaced: () => gameAudio.playCardOnTable(),
  tileDrawn: () => gameAudio.playCardMove(),
  // Раздаването: един щрак на кръг (7 на рунд), даден от екрана по кадрите на анимацията — свързан с кацането на плочките (не планировчикът на „пакетите“ от Белот: те бяха 3 отделни звука без връзка с картината).
  dealTick: () => gameAudio.playCardMove(),
  roundEnded: () => { if (document.visibilityState === 'visible') playGameSound('/audio/game-sounds/scoring.mp3', { volume: 0.3 }) },
  matchEnded: () => gameAudio.playMatchEnded(),
  // Индикатор „Гледат“: същият общ звук „зрител гледа“ като в Белот и „Свара“; общата настройка „Звуци по време на игра“ важи (playGameSound), само при видим таб.
  spectatorViewerAppears: () => { if (document.visibilityState === 'visible') playGameSound('/audio/game-sounds/spectator-viewer-appears.mp3') },
  // Пас (28.12.2026): същите мъжки/женски гласове „Пас“ като в Белот, през общия контролер (реч на опашка — последователните пасове не се застъпват; настройката „Звуци по време на игра“ важи).
  pass: (gender) => gameAudio.playBidBubble('Пас', gender),
  isEnabled: () => isGameSoundsEnabled(),
  setEnabled: (enabled) => setGameSoundsEnabled(enabled),
  stop: () => { /* звуците на раздаването са по кадри на екрана — нищо планирано за спиране */ },
}

/**
 * Домино: съобщенията на мача не носят сървърно време, а срокът на хода е абсолютно СЪРВЪРНО време → докато полето е отворено, общият сървърен часовник се калибрира с `ping` → `pong` (виж
 * network/serverClockSync.ts). Без това броячът се сравнява с неточния часовник на устройството (часовник, изостанал с 2,7 s, показваше ход от 5 s като 7–8 s).
 */
const dominoClockSync = createServerClockSync({ sendPing: () => { if (client.isConnected()) client.ping() } })
/** Калибрирането е общо за полето на участника и за зрителското поле (никога не са отворени заедно, но затварянето на едното не бива да спира другото): броят на ползвателите решава кога да тръгне/спре. */
let dominoClockUsers = 0
function acquireDominoClock(): () => void {
  if (dominoClockUsers === 0) dominoClockSync.start()
  dominoClockUsers += 1
  let released = false
  return () => {
    if (released) return
    released = true
    dominoClockUsers -= 1
    if (dominoClockUsers === 0) dominoClockSync.stop()
  }
}
/** Известните имена/аватари (виж `dominoKnownProfiles`) — общи за полето на участника и на зрителя. */
function dominoKnownProfilesView(): ReadonlyMap<string, { displayName: string; avatarUrl: string | null }> {
  const self = currentAuthSession
  if (self?.profile.profileId) dominoKnownProfiles.set(self.profile.profileId, { displayName: self.profile.displayName, avatarUrl: self.profile.avatarUrl ?? null })
  return dominoKnownProfiles
}
async function loadDominoProfileInfo(profileId: string): Promise<{ displayName: string; avatarUrl: string | null } | null> {
  const result = await loadProfileById(profileId)
  if (result.ok) {
    // Етап 7В: името/аватарът стават известни и за гласовия панел.
    dominoKnownProfiles.set(profileId, { displayName: result.profile.displayName, avatarUrl: result.profile.avatarUrl ?? null })
    dominoProfileGenders.set(profileId, result.profile.gender ?? null)
    if (dominoVoice?.phase === 'match') scheduleVoiceUiRefresh()
  }
  return result.ok ? { displayName: result.profile.displayName, avatarUrl: result.profile.avatarUrl ?? null } : null
}
/** Пас (28.12.2026): полът на профила избира мъжкия/женския глас; неуспешна заявка → хвърля (екранът опитва пак до 3 пъти), непознат пол → null → мъжки глас. */
async function loadDominoProfileGender(profileId: string): Promise<PlayerGender | null> {
  if (dominoProfileGenders.has(profileId)) return dominoProfileGenders.get(profileId) ?? null
  const result = await loadProfileById(profileId)
  if (!result.ok) throw new Error('profile-unavailable')
  const gender = result.profile.gender ?? null
  dominoProfileGenders.set(profileId, gender)
  return gender
}

/**
 * Зарежда (динамичен внос) и създава екрана на мача — САМО за `dominoScreenRunner`, който не кешира неуспеха (следващото използване опитва наново) и пази реда на съобщенията.
 * Профилът на екрана се чете при всяко ползване (getter), а не се хваща при създаването: създаден преди сесията или преди смяна на профила, екранът иначе би пропускал всяко състояние (`me === undefined`).
 */
async function loadDominoMatchScreen(): Promise<import('./app/games/domino/board/createDominoMatchScreen').DominoMatchScreen> {
  if (dominoMatchScreenRef !== null) return dominoMatchScreenRef
  {
    const { createDominoMatchScreen } = await import('./app/games/domino/board/createDominoMatchScreen')
    // Закъсняло завършване на изоставен (изтекъл) внос, докато нов опит вече е създал екрана: един екран — втори не се създава.
    if (dominoMatchScreenRef !== null) return dominoMatchScreenRef
    const screen = createDominoMatchScreen({
      get localProfileId(): string { return currentAuthSession?.profile.profileId ?? '' },
      getServerNow: () => sharedServerClock.getServerNow(),
      startClockSync: acquireDominoClock,
      knownProfiles: dominoKnownProfilesView,
      loadProfile: loadDominoProfileInfo,
      loadGender: loadDominoProfileGender,
      sendCommand: (matchId, command, requestId) => {
        if (!client.isConnected()) return false
        client.submitDominoCommand(matchId, command, requestId)
        return true
      },
      requestState: (matchId) => { if (client.isConnected()) client.requestDominoMatchState(matchId) },
      acknowledgeResult: (matchId) => { if (client.isConnected()) client.acknowledgeDominoResult(matchId) },
      onWalletRefresh: () => refreshDominoBalanceStaged(),
      // Етап 7Г: звукове, проверка за приключил/анулиран мач и задължителният прозорец за връщане.
      audio: dominoAudio,
      requestResults: () => { if (client.isConnected()) client.requestDominoResults() },
      // Етап 9Б: спечелените кампанийни единици за приключил мач — общото съобщение (gameKind „domino“, matchId); отговорът идва като campaign_match_credit_result (виж onMessage).
      requestCampaignCredit: (matchId) => { if (client.isConnected()) client.requestCampaignMatchCredit('domino', matchId) },
      // Етап 9А: известието за анулиран мач се потвърждава изрично (сървърът го пази, докато не бъде потвърдено) и се иска от сървъра при заподозряно липсващ мач.
      acknowledgeCancellation: (matchId) => { if (client.isConnected()) client.acknowledgeDominoCancellation(matchId) },
      requestCancellations: () => { if (client.isConnected()) client.requestDominoCancellations() },
      onReturnRequired: (matchId) => dominoMandatoryRef?.note(matchId),
      isReturnPending: (matchId) => dominoMandatoryRef?.isPending(matchId) === true,
      onReturnSettled: (matchId) => { dominoMandatoryRef?.clear(matchId ?? undefined); queueMicrotask(() => { try { lobby.syncCampaignRewardCongratulationsWithGameState() } catch { /* попъпът никога не спира играта */ } }) },
      onBoardOpened: () => dominoMandatoryRef?.sync(),
      // Етап 7В: общуване в мача — общият панел на масите (чат), общият каталог на емотиконите и общата гласова услуга (бутонът и индикаторите „говори“).
      chat: {
        setTarget: (matchId) => {
          const panel = ensureTableChatPanel()
          if (matchId === null) {
            if (tableChatOwner === 'domino-match') { tableChatOwner = null; panel.setTarget(null) }
            return
          }
          tableChatOwner = 'domino-match'
          panel.setTarget({ gameId: 'domino', tableId: matchId })
        },
        mount: (host) => ensureTableChatPanel().mountInline(host, 'dark'),
        resync: () => { if (tableChatOwner === 'domino-match') tableChatPanel?.resync() },
      },
      sendEmojiReaction: (matchId, emojiId) => { if (client.isConnected()) client.sendDominoEmojiReaction(matchId, emojiId) },
      // Подаръци между играчите: общата система (каталог, прозорец за избор, проверка за блокиране, цените и таксуването са на сървъра — `send_domino_gift` → общата услуга). Само участниците; зрителското поле няма тези връзки.
      gifts: {
        onSend: (matchId, recipientProfileId, giftItemId, requestId) => { if (client.isConnected()) client.sendDominoGift(matchId, recipientProfileId, giftItemId, requestId) },
        onCatalogLoad: () => loadGiftItemCatalog(),
        onRecipientProfileLoad: (profileId) => loadProfileById(profileId),
        onBlockProfile: (profileId) => submitProfileBlock(profileId),
        isConnected: () => client.isConnected(),
        getWalletBalance: () => currentAuthSession?.profile.yellowCoinsBalance ?? null,
        onBalanceUpdate: (newBalance) => {
          if (currentAuthSession?.profile) currentAuthSession.profile.yellowCoinsBalance = newBalance
        },
      },
      isVoiceTable: () => dominoVoice?.phase === 'match',
      onControlsReady: () => scheduleVoiceUiRefresh(),
      // Общото известие „създаде маса“: при отваряне на полето минава към компактната лента (без „Виж“), при затваряне — към обикновения попъп (както при Белот, „Свара“ и „Човече“).
      onViewChanged: () => {
        try { privateRoomCreatedNotification.syncGameState() } catch { /* известието никога не спира играта */ }
        // Полето на Домино се отвори/затвори: отворен кампанийен попъп се връща в опашката, а при край на мача опашката се опитва да се покаже (потвърденият резултат е затворен преди това).
        try { lobby.syncCampaignRewardCongratulationsWithGameState() } catch { /* попъпът никога не спира играта */ }
      },
      onClose: (reason, closedMatchId) => {
        refreshDominoBalanceStaged()
        // Потвърдено напускане: за напусналия сървърът вече не праща състояния на този мач (публичен изглед), а следената сесия иначе остава и би погълнала първото състояние на СЛЕДВАЩИЯ му мач.
        if (reason === 'left') dominoRecoveryRef?.forget(closedMatchId)
        // Етап 7В: екранът на мача е затворен (напуснах/край/затворен): гласът на мача не остава в контекста (напусналият не получава последно състояние; сървърът вече го е махнал от гласовата маса).
        if (dominoVoice?.phase === 'match') { dominoVoice = null; if (!isVoiceContextSyncQueued) { isVoiceContextSyncQueued = true; queueMicrotask(syncVoiceContext) } }
        // След края/напускането — обратно в лобито на Домино (списъкът се опреснява от сървъра).
        if (reason !== 'closed') lobby.navigateToDominoLobby()
      },
    })
    dominoMatchScreenRef = screen
    return screen
  }
}

/** Опашката и зареждането на екрана на мача (виж `dominoScreenRunner.ts`): ред на съобщенията, без кеширане на неуспех, резултат „изпълнено или не“. */
const dominoScreenRunner = createDominoScreenRunner({
  load: loadDominoMatchScreen,
  onError: (error) => console.error('[domino-board] failed', error instanceof Error ? error.message : String(error)),
})
dominoScreenRunnerRef = dominoScreenRunner

/** Мостът от мрежовия слой към екрана: състояния и известия по ред; неприложено съобщение за неприключил мач вдига „Върни се“. */
const dominoMatchBridge = createDominoMatchBridge<import('./app/games/domino/board/createDominoMatchScreen').DominoMatchScreen, DominoMatchStateMessage, DominoActiveMatchMessage>({
  runner: dominoScreenRunner,
  // Фактът за активния мач се записва ВЕДНАГА (`expect`), преди зареждането на екрана; прозорецът „Върни се“ се показва, ако полето не се отвори в срок (зависнал внос) или зареждането пропадне.
  mandatory: { expect: (matchId) => dominoMandatoryRef?.expect(matchId), note: (matchId) => dominoMandatoryRef?.note(matchId), clear: (matchId) => dominoMandatoryRef?.clear(matchId) },
  // Само авторитетният (следеният) мач: закъсняло съобщение за приключил/напуснат/сменен мач не се прилага.
  isCurrent: (matchId) => dominoRecoveryRef?.getSession().matchId === matchId,
  applyState: (screen, message) => screen.applyState(message),
  applyActiveMatch: (screen, message) => screen.applyActiveMatch(message),
  isLiveState: (message) => message.view.phase !== 'finished',
  matchIdOfState: (message) => message.matchId,
  isLiveActive: (message) => message.phase !== 'finished',
  matchIdOfActive: (message) => message.matchId,
})

/** Подава съобщение на екрана по ред (динамичното зареждане не размества съобщенията). Грешка в екрана никога не спира останалото приложение. */
function withDominoMatchScreen(action: (screen: import('./app/games/domino/board/createDominoMatchScreen').DominoMatchScreen) => void): Promise<void> {
  return dominoScreenRunner.run(action).then(() => undefined)
}

// ── Домино: наблюдение („Гледай“) ──
// Второ, отделно поле (същият екран в режим „зрител“): само публичният изглед от `domino_spectator_*`; никакви команди, чат, потвърждения, баланс или задължително връщане. Не е „мач на профила“ — не влиза в
// `getIsInDominoMatch`/задължителното връщане/възстановяването на участника; броя се само като отворена игра за известията (`getActiveGame`).
type DominoMatchScreenInstance = import('./app/games/domino/board/createDominoMatchScreen').DominoMatchScreen
/** Мачът, който гледаме или чакаме отговор за („Гледай“ е натиснато); null — не гледаме. Заявява се наново при нова връзка. */
let dominoSpectatorMatchId: string | null = null
let dominoSpectatorScreenRef: DominoMatchScreenInstance | null = null
let dominoSpectatorScreenLoading: Promise<DominoMatchScreenInstance> | null = null
let dominoSpectatorQueue: Promise<void> = Promise.resolve()

function loadDominoSpectatorScreen(): Promise<DominoMatchScreenInstance> {
  if (dominoSpectatorScreenRef !== null) return Promise.resolve(dominoSpectatorScreenRef)
  dominoSpectatorScreenLoading ??= import('./app/games/domino/board/createDominoMatchScreen').then(({ createDominoMatchScreen }) => {
    const screen = createDominoMatchScreen({
      spectator: true,
      localProfileId: currentAuthSession?.profile.profileId ?? '',
      getServerNow: () => sharedServerClock.getServerNow(),
      startClockSync: acquireDominoClock,
      knownProfiles: dominoKnownProfilesView,
      loadProfile: loadDominoProfileInfo,
      loadGender: loadDominoProfileGender,
      // Зрителят не праща игрови команди и не потвърждава резултати (нищо от това не е свързано с мрежата); „заявка за състояние“ е повторна заявка за наблюдение.
      sendCommand: () => false,
      acknowledgeResult: () => {},
      requestState: (id) => { if (client.isConnected()) client.watchDominoMatch(id) },
      audio: dominoAudio,
      onViewChanged: () => {
        try { privateRoomCreatedNotification.syncGameState() } catch { /* известието никога не спира играта */ }
        try { lobby.syncCampaignRewardCongratulationsWithGameState() } catch { /* попъпът никога не спира играта */ }
      },
      // Изход (или „Към лобито“ след края): наблюдението спира (идемпотентно на сървъра); лобито остава отдолу — „Играещи“/„Приключили“ се опресняват.
      onClose: (_reason, id) => {
        if (dominoSpectatorMatchId === id) dominoSpectatorMatchId = null
        if (client.isConnected()) {
          client.unwatchDominoMatch(id)
          client.requestDominoGamesList()
        }
      },
    })
    dominoSpectatorScreenRef = screen
    return screen
  })
  return dominoSpectatorScreenLoading
}

/** Подава съобщение на зрителското поле по ред (динамичното зареждане не размества съобщенията). */
function withDominoSpectatorScreen(action: (screen: DominoMatchScreenInstance) => void): Promise<void> {
  dominoSpectatorQueue = dominoSpectatorQueue.then(async () => {
    try { action(await loadDominoSpectatorScreen()) } catch (error) { console.error('[domino-spectator] failed', error instanceof Error ? error.message : String(error)) }
  })
  return dominoSpectatorQueue
}

/** „Гледай“ от секция „Играещи“: само заявка — сървърът проверява достъпа, VIP и заключените маси; полето се отваря от първото публично състояние. */
function requestDominoSpectate(matchId: string): void {
  if (dominoMatchScreenRef?.isOpen() === true) return
  if (!client.isConnected()) { lobby.showDominoLobbyMessage('Няма връзка със сървъра.', 'error'); return }
  dominoSpectatorMatchId = matchId
  client.watchDominoMatch(matchId)
}

/** Отказът на сървъра → причината за прекратяване на отворено поле (или съобщение в лобито, ако полето още не е отворено). */
function spectatorEndReasonOfError(code: DominoSpectatorErrorCode): DominoSpectatorEndedMessage['reason'] {
  if (code === 'vip_required') return 'vip_required'
  if (code === 'table_locked' || code === 'not_allowed') return 'forbidden'
  return 'unavailable'
}

function handleDominoSpectatorMessage(message: DominoSpectatorServerMessage): void {
  switch (message.type) {
    case 'domino_spectator_update':
      // Само за мача, който гледаме; собствено игрово поле има предимство (сървърът така или иначе не праща на участник).
      if (message.matchId !== dominoSpectatorMatchId || dominoMatchScreenRef?.isOpen() === true) return
      void withDominoSpectatorScreen((screen) => screen.applySpectatorState(message))
      return
    case 'domino_spectator_ended':
      if (message.matchId !== dominoSpectatorMatchId) return
      void withDominoSpectatorScreen((screen) => {
        if (message.reason === 'left') {
          // Започнах свой мач: сървърът прекрати наблюдението — полето се затваря тихо, мачът на участника го поема.
          dominoSpectatorMatchId = null
          screen.close()
          return
        }
        if (screen.applySpectatorEnded(message)) return
        // Полето още не е било отворено (отказ/край преди първото състояние): съобщение в лобито.
        dominoSpectatorMatchId = null
        if (message.reason !== 'finished') lobby.showDominoLobbyMessage(spectatorEndText(message.reason), 'warning')
      })
      return
    case 'domino_spectator_error':
      // Отказ на заявката „Гледай“ (или на повторната заявка след нова връзка). Без чакаща заявка (остаряло/чуждо) — игнорира се.
      if (dominoSpectatorMatchId === null || (message.matchId !== undefined && message.matchId !== dominoSpectatorMatchId)) return
      void withDominoSpectatorScreen((screen) => {
        const openId = screen.isOpen() ? screen.getMatchId() : null
        if (openId !== null && openId === dominoSpectatorMatchId && screen.applySpectatorEnded({ type: 'domino_spectator_ended', matchId: openId, reason: spectatorEndReasonOfError(message.code) })) return
        dominoSpectatorMatchId = null
        lobby.showDominoLobbyMessage(message.message, 'error')
      })
      return
    case 'domino_spectators':
      // Кой гледа — само към участниците (индикаторът „Гледат“ в полето на участника); зрителското поле не го показва. Опашката пази реда след състоянието на мача.
      void withDominoMatchScreen((screen) => screen.applySpectators(message))
      return
  }
}
/**
 * Домино: подаръци в мача (domino_gift_sent / domino_active_gifts / domino_gift_send_result). Подаръкът минава през същата опашка като състоянията на мача — така полетът и подаръкът върху аватара идват след отварянето на полето.
 * Гледам ли мача (зрителско поле) — към него (то само показва); иначе към полето на участника. Отговорът на изпращането е само към участник.
 */
function handleDominoGiftMessage(message: DominoGiftServerMessage): void {
  const spectating = message.type !== 'domino_gift_send_result' && dominoSpectatorMatchId !== null && message.matchId === dominoSpectatorMatchId
  const run = spectating ? withDominoSpectatorScreen : withDominoMatchScreen
  switch (message.type) {
    case 'domino_gift_sent':
      void run((screen) => screen.applyGiftSent(message))
      return
    case 'domino_active_gifts':
      void run((screen) => screen.setActiveGifts(message))
      return
    case 'domino_gift_send_result':
      void run((screen) => screen.applyGiftSendResult(message))
      return
  }
}
function spectatorEndText(reason: DominoSpectatorEndedMessage['reason']): string {
  if (reason === 'vip_required') return 'Наблюдението е прекратено — нужен е активен VIP.'
  if (reason === 'forbidden') return 'Наблюдението не е разрешено.'
  return 'Масата вече не е налична за наблюдение.'
}

/**
 * REST данните, които WS синхронизацията не покрива (профил/баланс, броячи на мисии/награди/поддръжка, покани за партньор).
 * Само заявки — без reload. Ползва се от дълбочина „rest“ на reconcile (S1В-2) и при отменен отложен reload (S2А).
 */
function refreshLobbyRestData(): void {
  refreshAuthSessionInBackground()
  lobby.refreshMissionsCount()
  lobby.refreshDailyRewardsStatus()
  lobby.refreshSupportUnread()
  void lobby.refreshPendingTournamentPartnerInvites().catch(() => { /* опресняването е по възможност */ })
}

// S1В-2: Lobby ReconnectAdapter + неблокираща лента. С двата флага на 0 (по подразбиране) цикъл не се започва.
const lobbyConnectionBar = createLobbyConnectionBar({
  onRetry: () => { netRecovery.onRetryClick(); lobbyRecoveryRef?.retryClick() },
  // S2А: при спрян автоматичен reload лентата има само изричния избор (`user_confirmed`); иначе — досегашният път на адаптера.
  onReload: () => { if (reloadConfirmOffered && reloadOfferSurface === 'lobby-bar') forceOfflineLobbyReload('user_confirmed'); else lobbyRecoveryRef?.reloadClick() },
}, { isLight: () => isPhoneLayoutViewport() })
lobbyRecoveryRef = createLobbyReconnect({
  flags: cycleOwners.forOwner('lobby'),
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: (id) => window.clearTimeout(id as number),
  isLobbyContext: isLobbyContextNow,
  getLastEvidenceAt: () => client.getLastServerMessageAt(),
  isSocketOpen: () => client.isConnected(),
  reconnectNow: (reason) => netRecovery.transport.reconnectNow(reason),
  // Изричният избор „Презареди страницата“ (след ≥2 неуспешни опита) — минава през ReloadGate (S2А: `user_confirmed`).
  reload: () => forceOfflineLobbyReload('user_confirmed'),
  renderBar: (view) => { if (reloadConfirmOffered && reloadOfferSurface === 'lobby-bar') return; lobbyConnectionBar.render(view) },
  hasUnsentDraft: () => lobby.hasUnsentDraft(),
  // Дълбочина „rest“ (отсъствие ≥120 s): REST данните, които WS синхронизацията не покрива. Само заявки — без reload.
  refreshRest: () => refreshLobbyRestData(),
  // Дълбочина „build“ (отсъствие ≥30 мин): само искане за проверка за нова версия (прилагането си остава на PWA координатора).
  checkBuild: () => requestPwaUpdateCheckAndRetryApply(),
})
netRecovery.adapters.register(lobbyRecoveryRef.adapter)

// S1В-3: първоначално свързване без ненужен reload. С флага на 0 (по подразбиране) цикъл не се започва и досегашният
// път (блокиращ екран + reload при успех) е непроменен. Резервният път на Белот не минава оттук.
firstConnectRef = createFirstConnect({
  flags: cycleOwners.forOwner('firstConnect'),
  reconnectNow: (reason) => netRecovery.transport.reconnectNow(reason),
  // След ≥2 неуспешни изрични опита бутонът предлага „Презареди страницата“ (минава през ReloadGate; S2А: `user_confirmed`).
  reload: () => forceOfflineLobbyReload('user_confirmed'),
  // Връщане от Stripe / чакаща поръчка за персонализация: boot стъпките им зависят от сесията и не се повтарят без reload
  // (адресът вече е изчистен от параметрите) → досегашният защитен път, без промени във финансовата логика.
  isStripeSensitivePage: () => isStripePaymentReturn || getPendingProfileCustomizationCheckout() !== null,
  onRecovered: onFirstConnectRecovered,
  onStateChanged: () => syncFirstConnectOverlayAction(),
})

/** S1В-3: първоначалното свързване е възстановено без reload — екранът се маха, началното състояние чака `connected`. */
function onFirstConnectRecovered(info: { disturbed: boolean }): void {
  // В латчнат цикъл флагът за reload никога не се вдига; защитно изчистване, за да не стигне до решението при отваряне.
  shouldReloadLobbyOnReconnect = false
  // Без неуспешно затваряне и без екран за недостъпност нищо не е пропаднало (напр. само `online` по време на нормално свързване).
  if (!info.disturbed) return
  hideConnectionRecoveryUi()
  firstConnectInitPending = true
}

/**
 * S1В-3: сигнал за недостъпност ПРЕДИ първото затваряне на сокета (блокиращ екран заради офлайн/`/health`, `online`) също
 * започва цикъла — иначе `/health` OK в този прозорец презарежда (`via=health`) още преди сокетът да е затворил. Решението е
 * същото като при затваряне (само lobby контекст преди първото свързване; без Stripe/самостоятелни страници; флагът решава).
 */
function engageFirstConnect(reason: 'offline_screen' | 'online'): boolean {
  if (firstConnectRef === null) return false
  if (hasGameServerConnectedOnce) return firstConnectRef.isCycleActive()
  return firstConnectRef.engage({
    closeDecision: decideSocketCloseAction({
      isBelotSpectatorSessionActive: isBelotSpectatorSessionActive(),
      hasActiveSvaraMatch: isSvaraReconnectContext(),
      hasActiveRoom: activeRoom.hasActiveRoom(),
      isZombieBidReconnectInFlight,
      hasActiveLudoMatch: isLudoRecoveryContext(),
      hasActiveDominoMatch: isDominoRecoveryContext(),
    }),
    hasConnectedOnce: hasGameServerConnectedOnce,
    isStandaloneDedicatedPath: _isStandaloneDedicatedPath,
    reason,
  })
}

/**
 * S1В-3: довършва началното състояние на страница, чието първо свързване е пропаднало (и затова boot заявките може да са
 * пропаднали тихо — настройки, сесия, гост cookie). Вика се най-много веднъж (по `connected`); без повторен boot и без втори сокет:
 * само HTTP заявки и, ако е нужно за гост, ЕДНО тихо ново свързване (cookie-то е ново спрямо handshake-а).
 */
async function completeFirstConnectInit(connectedAsGuest: boolean, socketStartedAt: number | null, epoch: number): Promise<void> {
  if (firstConnectInitRunning) return
  firstConnectInitRunning = true
  try {
    void loadPublicSettings()
    // Сесията се взема наново (при boot отговор 5xx/мрежова грешка изчиства кеша и показва гост); loadAuthSession е идемпотентна.
    await loadAuthSession()
    if (!connectedAsGuest) return
    if (guestCookieEnsuredAt !== null && socketStartedAt !== null && guestCookieEnsuredAt <= socketStartedAt) return
    const status = await loadGuestTrialStatus()
    if (!status.ok || isPageUnloading) return
    // Само ако това още е същата връзка и страницата не е в игра: иначе закъснял отговор не пипа нищо.
    if (netRecovery.transport.epoch() !== epoch || !client.isConnected()) return
    if (activeRoom.hasActiveRoom() || isLudoRecoveryContext() || isSvaraReconnectContext()) return
    refreshGameServerConnectionForAuth()
  } finally {
    firstConnectInitRunning = false
  }
}

/** S1В-2: потребителят е в лоби контекст (не в игра/зрител) — общо за лоби адаптера и reconcile прекъсването. */
function isLobbyContextNow(): boolean {
  return !activeRoom.hasActiveRoom() && !lobby.hasActiveLudoMatch() && !isSvaraReconnectContext() && !isBelotSpectatorSessionActive()
}

/** S1В-2: текущото прекъсване на връзката е поето от Ludo пътя (затварянето е минало през `ludo-reconnect`). */
let ludoOwnedCloseSinceOpen = false

/**
 * S1В-2 (преход игра → лоби при прекъсната връзка): мачът на „Човече“ е затворен локално, докато сокетът още не е
 * свързан — лобито поема прекъсването (лента + синхронизация по новата връзка) вместо да остане без собственик.
 * Само за прекъсване, поето от Ludo пътя, и само при ефективен флаг (handleLost започва цикъл само тогава);
 * иначе — досегашният път без промяна. Белот и Свара не се засягат.
 */
function adoptLobbyOutageAfterLudoExit(): void {
  if (!ludoOwnedCloseSinceOpen) return
  if (lobbyRecoveryRef === null || client.isConnected() || lobbySoftReconnect.isOutageActive()) return
  if (!isLobbySoftReconnectEligible()) return
  if (!lobbyRecoveryRef.handleLost({ at: Date.now(), epoch: netRecovery.transport.epoch(), cause: 'unknown' })) return
  ludoOwnedCloseSinceOpen = false
  lobby.setConnected(false)
  netRecovery.onLobbyOutageBegin()
  lobbySoftReconnect.beginOutage()
  notifyHealthMonitorSocketState()
}
// След заспиване/фон на мобилен браузър полуотворена връзка е най-вероятна —
// проверка веднага при връщане, без да чакаме следващия (throttled) tick.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    activeRoomLivenessMonitor.check()
    svaraLivenessMonitor.check()
    ludoLivenessMonitor.check()
  }
})

function requestActiveRoomResume(): boolean {
  const resumeInfo = activeRoom.getResumeInfo()

  if (resumeInfo === null) {
    return false
  }

  client.resumeRoom(resumeInfo.roomId, resumeInfo.reconnectToken)
  return true
}

// Belot spectator сесия = lobby-owned spectatingBelotRoomId (оцелява и
// докато view-ът още чака първия snapshot) ИЛИ отворен spectator view.
function isBelotSpectatorSessionActive(): boolean {
  return lobby.getSpectatingBelotRoomId() !== null || activeRoom.isSpectatorView()
}

/**
 * net-recovery S1Б: участник в мач на „Човече“ при ефективен флаг `ludoCtx` (латчнат през цикъла на възстановяване).
 * Без флага — false и всичко остава на досегашния път.
 */
function isLudoRecoveryContext(): boolean {
  return ludoRecoveryRef?.isContextActive() === true
}

function isSvaraReconnectContext(): boolean {
  // A remaining Svara result/cache cannot override another active game.
  return !activeRoom.hasActiveRoom()
    && !lobby.hasActiveLudoMatch()
    && (lobby.hasPendingSvaraReconnect() || lobby.hasSvaraTableView() || lobby.getPwaUpdateSafetySnapshot().hasActiveSvaraMatch)
}

// Phase 3B.2 (D8): ЕДИНСТВЕНИЯТ server-driven spectator termination път
// (belot_spectate_ended / belot_spectate_denied). Редът е съществен:
// 1) activeRoom teardown ПЪРВО (view, анимации, body-level artifacts) — докато
//    activeRoom е жив, lobby render-ът е suppressed (getIsInGame), което
//    преди оставяше празен root до пристигането на private_games_list;
// 2) lobby-то чисти spectator сесията, навигира към Частни маси -> Играещи и
//    render-ва НЕЗАБАВНО (кеширан списък), после request-ва свеж списък.
// Manual "Изход" (onSpectatorExitRequested) минава през същата подредба.
function finishBelotSpectatorView(message: BelotSpectateEndedMessage | BelotSpectateDeniedMessage): void {
  if (activeRoom.isSpectatorView() && activeRoom.getCurrentRoomId() === message.roomId) {
    activeRoom.exitSpectatorView()
  }
  lobby.handleServerMessage(message)
}

function showSessionDisplacedOverlay(): void {
  const existing = document.getElementById('session-displaced-overlay')
  if (existing) return

  const overlay = document.createElement('div')
  overlay.id = 'session-displaced-overlay'

  // Телефон: светъл системен екран (като reset-password) с "Поеми сесията".
  // Бутонът е обикновено презареждане — същото като ръчен Refresh: новата
  // страница се удостоверява и свързва наново, а сървърът
  // (displaceProfileConnections) прекратява другата сесия. Без собствена
  // логика за поемане; ако сесията е невалидна, презареждането води до
  // нормалния вход. Само по натискане (без автоматичен цикъл), еднократно.
  if (isPhoneLayoutViewport()) {
    overlay.style.cssText =
      `position:fixed;inset:0;z-index:200000;background:${MOBILE_LIGHT_PAGE_BACKGROUND};color:#17233C;display:flex;flex-direction:column;align-items:center;padding:24px 16px;box-sizing:border-box;overflow-y:auto;font-family:system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;`
    overlay.innerHTML = `
      <div style="margin:auto 0;width:100%;max-width:400px;display:flex;flex-direction:column;align-items:center;gap:20px;">
        <img src="/assets/lobby-mobile/logo-pika-text.webp" alt="Pika.bg" width="144" height="48" style="width:144px;height:48px;display:block;object-fit:contain;">
        <div style="width:100%;box-sizing:border-box;border-radius:12px;border:1px solid #E4E7EC;background:#FFFFFF;box-shadow:0 12px 32px rgba(23,35,60,0.10);padding:24px 18px;display:flex;flex-direction:column;align-items:center;text-align:center;">
          <span style="width:52px;height:52px;border-radius:50%;background:#F4F0FF;color:#7950E8;display:flex;align-items:center;justify-content:center;">
            <svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/></svg>
          </span>
          <h1 style="margin:16px 0 0;font-size:22px;font-weight:800;line-height:1.2;color:#17233C;">Сесията е прекратена</h1>
          <p style="margin:8px 0 0;font-size:14px;font-weight:500;line-height:1.5;color:#667085;">
            Профилът ти е отворен на друго устройство или в друг раздел, затова тази сесия беше спряна.
          </p>
          <button type="button" data-session-displaced-takeover="1" class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" style="margin-top:20px;width:100%;height:50px;border:0;border-radius:8px;color:#FFFFFF;font-family:inherit;font-size:16px;font-weight:800;cursor:pointer;">Поеми сесията</button>
          <p style="margin:12px 0 0;font-size:12px;font-weight:500;line-height:1.45;color:#98A2B3;">
            Сесията на другото устройство ще бъде прекратена.
          </p>
        </div>
      </div>
    `
    const takeoverButton = overlay.querySelector<HTMLButtonElement>('[data-session-displaced-takeover="1"]')
    takeoverButton?.addEventListener('click', () => {
      if (takeoverButton.disabled) return
      takeoverButton.disabled = true
      takeoverButton.textContent = 'Зареждане...'
      window.location.reload()
    }, { once: true })
    document.body.appendChild(overlay)
    return
  }

  overlay.style.cssText =
    'position:fixed;inset:0;z-index:200000;background:rgba(0,0,0,0.92);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;font-family:Arial,Helvetica,sans-serif;'
  overlay.innerHTML = `
    <div style="font-size:48px;">⚠️</div>
    <div style="font-size:20px;font-weight:900;color:#ffffff;text-align:center;max-width:420px;line-height:1.4;">
      Вече има отворена сесия с този профил на друго устройство или таб.
    </div>
    <div style="font-size:14px;color:rgba(255,255,255,0.55);text-align:center;">
      Тази сесия е деактивирана.
    </div>
  `
  document.body.appendChild(overlay)
}

/**
 * Споделен forced-exit moderation popup (round 4 брифа §8) — ЕДИНСТВЕНАТА
 * имплементация на 20-секундния countdown modal, ползвана И от BAN, И от
 * DELETE enforcement (session_banned/session_deleted WS съобщения), вместо
 * два дублирани countdown механизма. Blocking — няма X/Escape/click-outside
 * close, единствено OK бутон или countdown expiry (00:00) водят до
 * onForcedLogout(), и двата пътя idempotent (guard-нати чрез closed флаг,
 * timer винаги clearInterval-нат преди да extractnе, за да няма multiple
 * intervals дори при (теоретично) повторно извикване).
 */
function showModerationForcedExitPopup(input: {
  title: string
  bodyHtml: string
  onForcedLogout: () => void
}): void {
  const existing = document.getElementById('moderation-forced-exit-popup')
  existing?.remove()

  const COUNTDOWN_START_SECONDS = 20
  let remainingSeconds = COUNTDOWN_START_SECONDS
  let intervalId: ReturnType<typeof setInterval> | null = null
  let closed = false

  const host = document.createElement('div')
  host.id = 'moderation-forced-exit-popup'
  host.style.cssText = 'position:fixed;inset:0;z-index:210000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,0.82);font-family:Arial,Helvetica,sans-serif;'
  host.innerHTML = `
    <div role="dialog" aria-modal="true" style="position:relative;width:min(92vw,440px);border-radius:8px;border:2px solid rgba(248,113,113,0.55);background:linear-gradient(180deg,rgba(32,32,32,0.98) 0%,rgba(8,8,8,0.99) 100%);box-shadow:0 34px 80px rgba(0,0,0,0.48);padding:24px;">
      <div style="font-size:22px;font-weight:900;color:#f8fafc;margin-bottom:14px;">${escapeHtmlMain(input.title)}</div>
      ${input.bodyHtml}
      <div id="moderation-forced-exit-countdown" style="font-size:13px;color:rgba(148,163,184,0.85);margin:14px 0 18px;">
        Автоматичен изход след: ${COUNTDOWN_START_SECONDS} сек.
      </div>
      <button id="moderation-forced-exit-ok" type="button" style="width:100%;height:44px;border:0;border-radius:8px;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;font-size:15px;font-weight:900;cursor:pointer;font-family:inherit;">
        OK
      </button>
    </div>
  `
  document.body.appendChild(host)

  const countdownEl = host.querySelector<HTMLElement>('#moderation-forced-exit-countdown')

  const finish = () => {
    if (closed) return
    closed = true
    if (intervalId !== null) {
      clearInterval(intervalId)
      intervalId = null
    }
    host.remove()
    input.onForcedLogout()
  }

  intervalId = setInterval(() => {
    remainingSeconds -= 1
    if (remainingSeconds <= 0) {
      finish()
      return
    }
    if (countdownEl) {
      countdownEl.textContent = `Автоматичен изход след: ${remainingSeconds} сек.`
    }
  }, 1000)

  host.querySelector<HTMLButtonElement>('#moderation-forced-exit-ok')?.addEventListener('click', finish)
}

function removeLandingOverlay(): void {
  document.getElementById('pwa-landing-overlay')?.remove()
  document.body.style.overflow = ''
  lobby.syncSvaraMandatoryReturn()
  dominoMandatoryRef?.sync()
}

function playPlayerSeatFillSound(): void {
  const audio = new Audio('/audio/ui/player-seat-fill.mp3')
  audio.volume = 0.6
  void audio.play().catch(() => {/* autoplay policy */})
}

function showCoinsGiftedPopup(amount: number, fromDisplayName: string): void {
  const existing = document.getElementById('coins-gifted-popup')
  existing?.remove()
  playPlayerSeatFillSound()

  const host = document.createElement('div')
  host.id = 'coins-gifted-popup'
  host.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,0.72);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);font-family:Arial,Helvetica,sans-serif;'

  host.innerHTML = `
    <div role="dialog" aria-modal="true" style="position:relative;width:min(92vw,400px);border-radius:12px;border:2px solid rgba(212,165,32,0.72);background:linear-gradient(180deg,rgba(32,32,32,0.98) 0%,rgba(8,8,8,0.99) 100%);box-shadow:0 34px 80px rgba(0,0,0,0.48);padding:32px 28px;display:flex;flex-direction:column;align-items:center;gap:18px;text-align:center;">
      <div style="width:56px;height:56px;border-radius:999px;background:linear-gradient(180deg,rgba(212,165,32,0.18) 0%,rgba(212,165,32,0.08) 100%);border:2px solid rgba(212,165,32,0.50);display:flex;align-items:center;justify-content:center;"><img src="/assets/lobby-mobile/icons/icon-balance-coin.webp" alt="" aria-hidden="true" width="28" height="28" style="width:28px;height:28px;display:block;object-fit:contain;"></div>
      <div style="width:100%;min-width:0;overflow-wrap:anywhere;">
        <div style="font-size:20px;font-weight:900;color:#f8fafc;line-height:1.2;">${escapeHtmlMain(fromDisplayName)} ви подари</div>
        <div style="font-size:26px;font-weight:900;color:#f4c95b;margin-top:6px;">${amount.toLocaleString('bg-BG')} жълтици</div>
      </div>
      <button id="coins-gifted-ok" type="button" style="width:100%;height:44px;border:0;border-radius:8px;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;font-size:15px;font-weight:900;cursor:pointer;font-family:inherit;">OK</button>
    </div>
  `

  document.body.appendChild(host)
  host.querySelector<HTMLButtonElement>('#coins-gifted-ok')?.addEventListener('click', () => host.remove())
}

// Virtual item gift system (Етап 1) — ОТДЕЛЕН domain от
// showCoinsGiftedPopup по-горе (директен coin transfer). Огледален
// standalone document.body-appended popup, но за virtual item подарък
// (картинка вместо сума). Виж giftItemStore.ts (сървър).
//
// "Подари и ти": fromProfileId (стабилен sender id от сървъра) → съществуващия
// gift picker с recipient = подателя (lobby.openGiftBackFromSender): lobby
// picker извън игра, in-game picker по време на Белот/Ludo. Без fromProfileId
// бутонът не се показва.
function showGiftItemReceivedPopup(itemName: string, imageUrl: string, fromDisplayName: string, fromProfileId: string | null = null): void {
  const existing = document.getElementById('gift-item-received-popup')
  existing?.remove()
  playPlayerSeatFillSound()

  // Показва се и по време на Белот/Ludo — тогава lobby.openGiftBackFromSender
  // отваря in-game picker-а (createGiftPickerModal) без да напуска играта.
  const showGiftBack = canOfferGiftBack(fromProfileId, currentAuthSession?.profile.profileId ?? null)
  const renderActions = (state: { pending: boolean; errorText: string | null }) => renderGiftItemReceivedActionsHtml({
    okAttribute: 'data-gift-item-received-ok',
    giftBackAttribute: 'data-gift-item-received-gift-back',
    showGiftBack: showGiftBack && state.errorText === null,
    isGiftBackPending: state.pending,
    errorText: state.errorText,
  })

  const host = document.createElement('div')
  host.id = 'gift-item-received-popup'
  // Нисък екран: картата (картинка + бутони) може да е по-висока от екрана —
  // host-ът скролира, а margin:auto на картата я центрира, без да реже горния
  // ѝ край; картинката не надвишава 40% от височината.
  host.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:24px;overflow-y:auto;background:rgba(0,0,0,0.72);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);font-family:Arial,Helvetica,sans-serif;'

  host.innerHTML = `
    <div role="dialog" aria-modal="true" style="position:relative;width:min(92vw,400px);margin:auto;border-radius:12px;border:2px solid rgba(212,165,32,0.72);background:linear-gradient(180deg,rgba(32,32,32,0.98) 0%,rgba(8,8,8,0.99) 100%);box-shadow:0 34px 80px rgba(0,0,0,0.48);padding:32px 28px;display:flex;flex-direction:column;align-items:center;gap:18px;text-align:center;">
      <img src="${escapeHtmlMain(imageUrl)}" alt="${escapeHtmlMain(itemName)}" style="max-width:min(250px,100%);max-height:min(250px,40vh);object-fit:contain;" />
      <div style="width:100%;min-width:0;overflow-wrap:anywhere;">
        <div style="font-size:20px;font-weight:900;color:#f8fafc;line-height:1.2;">${escapeHtmlMain(fromDisplayName)} ви подари</div>
        <div style="font-size:20px;font-weight:900;color:#f4c95b;margin-top:6px;">${escapeHtmlMain(itemName)}</div>
      </div>
      <div data-gift-item-received-actions-host="1" style="width:100%;display:flex;flex-direction:column;gap:12px;">${renderActions({ pending: false, errorText: null })}</div>
    </div>
  `

  document.body.appendChild(host)

  let isGiftBackInFlight = false
  host.addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof Element)) return

    if (target.closest('[data-gift-item-received-ok="1"]')) {
      host.remove()
      return
    }

    if (!target.closest('[data-gift-item-received-gift-back="1"]') || isGiftBackInFlight) return
    isGiftBackInFlight = true
    const actionsHost = host.querySelector<HTMLElement>('[data-gift-item-received-actions-host="1"]')
    if (actionsHost) actionsHost.innerHTML = renderActions({ pending: true, errorText: null })

    void lobby.openGiftBackFromSender(fromProfileId, fromDisplayName).then((result) => {
      isGiftBackInFlight = false
      if (!host.isConnected) return
      if (result.status === 'opened') {
        host.remove()
        return
      }
      // Блокиране → received popup-ът се затваря и се показва съществуващият
      // profile access block popup (само ако popup-ът е все още отворен).
      if (result.status === 'blocked') {
        host.remove()
        lobby.showGiftRecipientBlockedPopup(result.profileId, result.code)
        return
      }
      if (actionsHost) {
        actionsHost.innerHTML = renderActions({
          pending: false,
          errorText: result.status === 'error' ? result.message : null,
        })
      }
    })
  })
}

function escapeHtmlMain(value: string): string {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function showSessionInGameOverlay(roomId: string, reconnectToken: string): void {
  const existing = document.getElementById('session-in-game-overlay')
  if (existing) return

  const overlay = document.createElement('div')
  overlay.id = 'session-in-game-overlay'
  overlay.style.cssText =
    'position:fixed;inset:0;z-index:200000;background:rgba(0,0,0,0.92);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;font-family:Arial,Helvetica,sans-serif;'
  // data-mobile-notice-part — светла карта в светлата мобилна рамка (виж
  // ui/notifications/mobileNoticeLayout.ts); иначе визията е непроменена.
  overlay.setAttribute('data-mobile-notice-part', 'overlay')
  overlay.innerHTML = `
    <div data-mobile-notice-part="card" style="display:flex;flex-direction:column;align-items:center;gap:16px;box-sizing:border-box;">
      <div style="font-size:48px;">🎮</div>
      <div data-mobile-notice-part="title" style="font-size:20px;font-weight:900;color:#ffffff;text-align:center;max-width:420px;line-height:1.4;">
        В момента се играе игра с този профил.
      </div>
      <div data-mobile-notice-part="text" style="font-size:14px;color:rgba(255,255,255,0.55);text-align:center;max-width:380px;">
        Можеш да се върнеш в играта от това устройство, но другата сесия ще бъде прекратена.
      </div>
      <button data-session-rejoin="1" data-mobile-notice-part="primary" style="margin-top:8px;padding:14px 32px;border:0;border-radius:8px;background:#d4a520;color:#000000;font-size:16px;font-weight:900;cursor:pointer;letter-spacing:0.04em;">
        Върни ме в играта
      </button>
    </div>
  `
  document.body.appendChild(overlay)

  overlay.querySelector('[data-session-rejoin="1"]')?.addEventListener('click', () => {
    removeLandingOverlay()
    overlay.remove()
    client.resumeRoom(roomId, reconnectToken)
  })
}

// Cross-game commitment guard (Ludo <-> Белот) UX — server-ът казва КЪДЕ е
// текущият commitment (виж CrossGameCommitmentLocation), тук само навигираме
// според него. НЕ прави auto-leave никъде — "Виж" само отвежда потребителя
// до съществуващия commitment, той сам решава дали да напусне.
function navigateToCrossGameCommitment(location: CrossGameCommitmentLocation): void {
  if (location.gameType === 'ludo') {
    if (location.kind === 'waiting_room') {
      // showLudoLobbyPage() self-refresh-ва през onRefresh->request_ludo_rooms_list;
      // ludoRoomsStore.reconnectMember() на сървъра възстановява СЪЩАТА стая
      // по profileId — не създава нова.
      lobby.goToLudoLobby()
    } else {
      // Explicit restore заявка (виж task-а "ludo_match_not_found lifecycle
      // UX bug") — lobby.requestLudoMatchRestore() (не directно client.
      // requestLudoGameState()) маркира тази заявка като "expected active
      // match", за да остане meaningful error handling ако match-ът реално
      // липсва по неочаквана причина, докато тихите background проби
      // (connect-time/visibility-resync) никога не показват грешка.
      // openLudoGameOverlay() отваря overlay-я при успешен отговор,
      // откъдето и да е викнато.
      lobby.requestLudoMatchRestore()
    }
    return
  }
  if (location.gameType === 'domino') {
    // Етап 7А: чакаща маса → лобито на Домино (същата маса се възстановява по профил; нова не се създава). Започнал мач: игровото поле още не е изградено (следващ етап) —
    // мрежовият слой вече следи мача (domino_active_match / domino_match_state), затова тук няма какво да се отвори.
    if (location.kind === 'waiting_room') lobby.navigateToDominoLobby()
    // Етап 7Б: активен мач → игровото поле (състоянието се иска наново; затворен мач се отваря пак).
    // Етап 7Г: през същия изричен път като „Върни се в играта“ (иначе задължителният прозорец би задържал състоянието).
    else if (dominoMandatoryRef !== null) dominoMandatoryRef.beginReturn(location.matchId)
    else void withDominoMatchScreen((screen) => screen.reopen(location.matchId))
    return
  }
  if (location.gameType === 'svara') {
    // Чакаща маса и започнал мач: страницата на „Свара“ сама разпознава
    // собствената маса (svara_tables_list) и възстановява мача — без нова заявка.
    lobby.navigateToSvaraTables()
    return
  }
  if (location.kind === 'waiting_room') {
    lobby.goToPrivateRoomWaiting()
  } else {
    // join_matchmaking за profile, вече на опашката за същия stake, е
    // idempotent server-side (връща текущия matchmaking_joined/status, не
    // създава нов запис) — виж join_matchmaking handler-а в server/src/index.ts.
    lobby.startMatchmaking(location.stake)
  }
}

function showCrossGameCommitmentModal(location: CrossGameCommitmentLocation): void {
  document.getElementById('cross-game-commitment-modal')?.remove()

  const overlay = document.createElement('div')
  overlay.id = 'cross-game-commitment-modal'
  overlay.style.cssText =
    'position:fixed;inset:0;z-index:200001;display:flex;align-items:center;justify-content:center;padding:24px;font-family:Arial,Helvetica,sans-serif;'
  overlay.innerHTML = `
    <div data-cross-game-modal-backdrop="1" style="position:absolute;inset:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);"></div>
    <div role="dialog" aria-modal="true" aria-label="Вече участвате в друга игра" style="position:relative;width:min(92vw,440px);border-radius:8px;border:2px solid rgba(212,165,32,0.72);background:linear-gradient(180deg,rgba(32,32,32,0.98) 0%,rgba(8,8,8,0.99) 100%);box-shadow:0 34px 80px rgba(0,0,0,0.55);padding:24px;">
      <div style="display:grid;gap:16px;text-align:center;">
        <div style="font-size:20px;line-height:1.35;font-weight:900;color:#f8fafc;">Вече участвате в друга игра.</div>
        <div style="font-size:15px;line-height:1.5;color:rgba(255,255,255,0.72);font-weight:700;">Можете да я отворите и да я напуснете, преди да започнете нова.</div>
        <div style="display:flex;justify-content:center;gap:12px;flex-wrap:wrap;margin-top:6px;">
          <button type="button" data-cross-game-modal-close="1" style="height:46px;min-width:130px;border:1px solid rgba(212,165,32,0.62);border-radius:8px;background:#080808;color:#f8fafc;font-size:15px;font-weight:900;cursor:pointer;">Затвори</button>
          <button type="button" data-cross-game-modal-view="1" style="height:46px;min-width:130px;border:0;border-radius:8px;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;font-size:15px;font-weight:900;cursor:pointer;">Виж</button>
        </div>
      </div>
    </div>
  `
  document.body.appendChild(overlay)

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') close()
  }

  function close(): void {
    document.removeEventListener('keydown', onKeydown)
    overlay.remove()
  }

  document.addEventListener('keydown', onKeydown)
  overlay.querySelector('[data-cross-game-modal-backdrop="1"]')?.addEventListener('click', close)
  overlay.querySelector('[data-cross-game-modal-close="1"]')?.addEventListener('click', close)
  overlay.querySelector('[data-cross-game-modal-view="1"]')?.addEventListener('click', () => {
    close()
    navigateToCrossGameCommitment(location)
  })
}

// Ludo economy re-check ejection (viж attemptLudoRoomStart.ts §"КРИТИЧЕН
// RE-CHECK ТОЧНО ПРИ START") — non-dismissing modal (сървърът вече е
// eject-нал профила и НИКОЙ не е debit-нат, виж task spec §3), огледален
// визуален стил на showCrossGameCommitmentModal (established Pika.bg modal
// pattern — тъмен градиент фон, златна рамка, backdrop blur, responsive).
// Единствен бутон "OK" — само затваря, никаква навигация (§3: "След OK
// играчът трябва да е в normal /games/ludo lobby" — вече е там, тъй като
// _ludoLobbyController.setMyRoom(null) вече се е случило преди този callback).
function showLudoInsufficientBalanceModal(): void {
  document.getElementById('ludo-insufficient-balance-modal')?.remove()

  const overlay = document.createElement('div')
  overlay.id = 'ludo-insufficient-balance-modal'
  // Светъл мобилен вид — само на телефон в светлия интерфейс (модалът е в
  // document.body, затова видът се определя по монтирания екран). Текстове,
  // бутон и затваряне — без промяна.
  if (getMobileLightUiContext() !== null) {
    overlay.style.cssText =
      `position:fixed;inset:0;z-index:200001;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;font-family:${MOBILE_LIGHT_FONT_FAMILY};`
    overlay.innerHTML = `
    <div data-ludo-insufficient-balance-modal-backdrop="1" style="position:absolute;inset:0;background:rgba(16,24,40,0.45);"></div>
    <div role="dialog" aria-modal="true" aria-label="Недостатъчно жълтици" style="position:relative;box-sizing:border-box;width:min(100%,400px);border-radius:12px;border:1px solid #E4E7EC;background:#FFFFFF;box-shadow:0 20px 48px rgba(16,24,40,0.18);padding:22px 20px 20px;">
      <div style="display:grid;gap:12px;text-align:center;">
        <div style="font-size:20px;line-height:1.3;font-weight:800;color:#17233C;">Недостатъчно жълтици</div>
        <div style="font-size:15px;line-height:1.5;color:#111827;font-weight:500;overflow-wrap:anywhere;">Вие бяхте изключен от стая в която участвахте поради липса на достатъчно жълтици.</div>
        <div style="display:flex;justify-content:center;margin-top:6px;">
          <button type="button" data-ludo-insufficient-balance-modal-ok="1" class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" style="height:46px;width:100%;max-width:220px;border:0;border-radius:10px;color:#FFFFFF;font-family:inherit;font-size:15px;font-weight:800;cursor:pointer;">OK</button>
        </div>
      </div>
    </div>
  `
  } else {
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:200001;display:flex;align-items:center;justify-content:center;padding:24px;font-family:Arial,Helvetica,sans-serif;'
    overlay.innerHTML = `
    <div data-ludo-insufficient-balance-modal-backdrop="1" style="position:absolute;inset:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);"></div>
    <div role="dialog" aria-modal="true" aria-label="Недостатъчно жълтици" style="position:relative;width:min(92vw,440px);border-radius:8px;border:2px solid rgba(212,165,32,0.72);background:linear-gradient(180deg,rgba(32,32,32,0.98) 0%,rgba(8,8,8,0.99) 100%);box-shadow:0 34px 80px rgba(0,0,0,0.55);padding:24px;">
      <div style="display:grid;gap:16px;text-align:center;">
        <div style="font-size:20px;line-height:1.35;font-weight:900;color:#f8fafc;">Недостатъчно жълтици</div>
        <div style="font-size:15px;line-height:1.5;color:rgba(255,255,255,0.72);font-weight:700;">Вие бяхте изключен от стая в която участвахте поради липса на достатъчно жълтици.</div>
        <div style="display:flex;justify-content:center;gap:12px;flex-wrap:wrap;margin-top:6px;">
          <button type="button" data-ludo-insufficient-balance-modal-ok="1" style="height:46px;min-width:130px;border:0;border-radius:8px;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;font-size:15px;font-weight:900;cursor:pointer;">OK</button>
        </div>
      </div>
    </div>
  `
  }
  document.body.appendChild(overlay)

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') close()
  }

  function close(): void {
    document.removeEventListener('keydown', onKeydown)
    overlay.remove()
  }

  document.addEventListener('keydown', onKeydown)
  overlay.querySelector('[data-ludo-insufficient-balance-modal-backdrop="1"]')?.addEventListener('click', close)
  overlay.querySelector('[data-ludo-insufficient-balance-modal-ok="1"]')?.addEventListener('click', close)
}

// OK -> server ack (известието се маркира за целия профил; другите сесии
// получават mute_end_notices_cleared). Ако връзката е паднала, ack-ът не
// стига до сървъра и известието ще дойде пак при reconnect — затова
// popup-ът не се губи, а и не се дублира в рамките на тази сесия.
const muteEndNoticePopup = createMuteEndNoticePopupController({
  onAcknowledge: (noticeId) => {
    client.ackMuteEndNotice(noticeId)
  },
})

voiceController = createAppVoiceController()
voiceOwnVipStatus = createVoiceOwnVipStatusSource({
  load: () => loadVoiceOwnVipStatus(),
  // Отложено (microtask): статусът може да се смени по време на рендериране на лобито.
  onChange: () => scheduleVoiceUiRefresh(),
})
voiceMobileUi = createVoiceMobileUi({
  voice: voiceController,
  getSeats: () => resolveVoiceUiSeats(),
  getOwnVipStatus: () => voiceOwnVipStatus?.get() ?? 'unknown',
  getSpeakPreview: (voiceTableId) => voiceSpeakPreview.get(voiceTableId),
  isPhoneLayout: () => isPhoneLayoutViewport(),
  onGetVip: () => lobby.openVipShop(),
})

// Лоби контекст за тихо възстановяване: не активна игра, Svara, зрител или
// самостоятелна страница; поне едно успешно свързване; без вече насрочен
// reload от досегашния път.
function isLobbySoftReconnectEligible(): boolean {
  return hasGameServerConnectedOnce
    && !_isStandaloneDedicatedPath
    && !shouldReloadLobbyOnReconnect
    && !activeRoom.hasActiveRoom()
    && !isSvaraReconnectContext()
    && !isLudoRecoveryContext() // S1Б: участник в мач при `ludoCtx` — собственият Ludo път (никога лоби reload)
    && !isBelotSpectatorSessionActive()
}

function toAuthSessionIdentity(session: AuthSession | null | undefined): AuthSessionIdentity {
  return session ? { sessionId: session.sessionId, profileId: session.profile.profileId ?? null } : null
}

// Същата валидна сесия като преди прекъсването (една заявка на възстановяване).
async function verifyAuthSessionUnchanged(): Promise<SoftReconnectSessionCheck> {
  const before = toAuthSessionIdentity(currentAuthSession)
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/auth/me`, { method: 'GET', credentials: 'include', cache: 'no-store' })
    if (response.status >= 500) return 'error'
    const data = await readAuthResponse(response)
    const after = data.ok ? toAuthSessionIdentity(data.session ?? null) : null
    return isSameAuthSessionIdentity(before, after) ? 'same' : 'changed'
  } catch {
    return 'error'
  }
}

const lobbySoftReconnect = createLobbySoftReconnect({
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: (id) => window.clearTimeout(id as number),
  verifySession: verifyAuthSessionUnchanged,
  // S1В-2: латчнато при начало на цикъла на лоби адаптера (lobbyReconcile); без него — досегашното (stale → reload).
  isReconcileEnabled: () => lobbyRecoveryRef?.isReconcileLatched() === true,
  // S1В-2: игра, поела по време на лоби прекъсването (reconcile), го прекратява тихо — без reload/нов опит/намеса.
  isLobbyContext: isLobbyContextNow,
  onAbandoned: () => {
    netRecovery.onLobbyOutageAbandoned() // S2Б: изоставеното прекъсване се затваря в телеметрията (следващото е ново, не продължение)
    lobbyRecoveryRef?.standDown()
    hideConnectionRecoveryUi()
  },
  onResumeLobby: () => {
    // Същото като обичайния 'lobby' клон на onOpen — без resyncPrivateRoomMembership
    // (заменен от beginReconnectSync) и без setErrorText(null).
    lobby.setConnected(true)
    lobby.forceLobbyChatResubscribeIfOnLobbyScreen()
    lobby.forceTopicMessagesResubscribeIfOnTopicsScreen()
    lobby.forceTopicsDirectoryResubscribeIfOnTopicsScreen()
    lobby.refreshOpenPersonalChatAfterReconnect()
  },
  syncLobby: (done) => lobby.beginReconnectSync(done),
  // Етап 2: вика се само след потвърдена същата сесия (/api/auth/me).
  syncActiveRoom: (done, attempt) => {
    const target = activeRoomSoftReconnectTarget
    if (
      target === null ||
      activeRoomSoftReconnectMismatch ||
      activeRoom.getCurrentRoomId() !== target.roomId ||
      !client.isConnected()
    ) {
      // Етап 0: кое условие не е изпълнено — само за диагностиката.
      done(false, {
        reason: 'resume_precondition',
        code: target === null ? 'no_target'
          : activeRoomSoftReconnectMismatch ? 'session_in_game_other_room'
            : activeRoom.getCurrentRoomId() !== target.roomId ? 'room_changed'
              : 'socket_not_open',
      })
      return
    }
    activeRoomSoftReconnectSync = { roomId: target.roomId, resumed: false, done }
    const priorAttempts = silentReconnectAttemptProofs.filter((p) => p.connectionId !== lastConnectedClientId)
    client.resumeRoom(target.roomId, target.reconnectToken, undefined, target.reconnectOf, attempt, priorAttempts)
  },
  // S1В-2: при lobbySoftRetry неблокиращата лента на адаптера замества пилюлата и целия екран (лобито остава достъпно).
  onShowBanner: () => { if (lobbyRecoveryRef?.isBarMode() !== true) showConnectionRecoveringUi() },
  onShowActiveRoomOutage: () => activeRoom.prepareForSilentReconnect(),
  onShowFullScreen: () => {
    if (lobbySoftReconnect.getOutageContext() === 'lobby' && lobbyRecoveryRef?.isBarMode() === true) return
    // S2Б: при собственик supervisor ескалацията е по натрупаното ВИДИМО време (сън/фон не се броят); иначе — веднага (както преди).
    if (connectionSupervisor?.isOwner() === true) {
      connectionSupervisor.whenVisibleOutageReaches(OFFLINE_FULL_SCREEN_DELAY_MS, () => {
        if (lobbySoftReconnect.isOutageActive() && !lobbySoftReconnect.isReloadHeldAfterConfirmedSync() && !reloadConfirmOffered) showConnectionLostFullScreen()
      })
      return
    }
    showConnectionLostFullScreen()
  },
  // Етап 2: WS идентичността трябва да съвпада и с профила, с който играем.
  getExpectedProfileId: () => currentAuthSession?.profile.profileId ?? null,
  onRecovered: (context, info) => {
    if (context === 'lobby') {
      netRecovery.onLobbyRecovered()
      lobbyRecoveryRef?.onSoftRecovered() // S1В-2: дълбочина по отсъствие + край на цикъла (endCycle)
    }
    if (context === 'active_room') {
      activeRoomSoftReconnectTarget = null
      activeRoomSoftReconnectSync = null
      silentReconnectAttemptProofs = []
      // Етап 3: успешно възстановяване — паузите започват отначало.
      reconnectAttempt = 0
      onlineFastReconnectUsed = false
      pwaIsReconnectingActiveRoom = false
      hideConnectionRecoveryUi()
      // Етап 2: сесията е потвърдена по WS — /api/auth/me се прави след това,
      // във фона (опресняване на профила + подновяване на сесията), без да
      // блокира и без да решава нищо за възстановяването.
      if (info?.authCheck === 'ws') refreshAuthSessionInBackground()
      // Гласът: едва след прикрепянето към мястото (сървърът приема presence
      // само от връзката на мястото); работещата LiveKit връзка не се пипа.
      voiceController?.setGameConnection(true)
      requestPwaUpdateApplyAttempt()
      return
    }
    hideConnectionRecoveryUi()
    // Гласът: presence от вече пренасочената връзка на мястото (lease/grace
    // непроменени; без ново включване на микрофона).
    voiceController?.setGameConnection(true)
    requestPwaUpdateApplyAttempt()
  },
  // Етап 3: временен неуспех в активна стая — без reload: текущият socket
  // се изоставя (onClose -> prepareForSilentReconnect + свързване след
  // паузата от координатора). Нищо игрово не се изпраща повторно; закъснели
  // съобщения от изоставения socket се игнорират в транспорта.
  onTransientFailure: (info) => {
    console.warn('[soft-reconnect] transient failure, retrying silently:', info.reason, info.code ?? '', `retry=${info.retry} delay=${info.delayMs}ms`)
    if (lobbySoftReconnect.getOutageContext() === 'lobby') lobbyRecoveryRef?.onSyncFailed() // S1В-2 (само reconcile)
    activeRoomSoftReconnectSync = null
    if (!client.abandonUnresponsiveSocket('soft_reconnect_retry')) {
      scheduleServerReconnect(lobbySoftReconnect.consumeRetryDelayMs() ?? undefined)
    }
  },
  onReload: (via, detail) => {
    activeRoomSoftReconnectTarget = null
    activeRoomSoftReconnectSync = null
    silentReconnectAttemptProofs = []
    forceOfflineLobbyReload(via, detail)
  },
})

// Етап 2: допустимост за тихо възстановяване на активна игра — участник в
// реален Belot мач (не пробна игра, не зрител, не Svara), поне едно успешно
// свързване, известна предишна връзка, без вече насрочен reload.
function getActiveRoomSoftReconnectCandidate(): { roomId: string; reconnectToken: string } | null {
  if (
    !hasGameServerConnectedOnce ||
    _isStandaloneDedicatedPath ||
    shouldReloadLobbyOnReconnect ||
    offlineLobbyReloadScheduled ||
    lastConnectedClientId === null ||
    isBelotSpectatorSessionActive()
  ) {
    return null
  }
  return activeRoom.getSilentResumeTarget()
}

// Етап 2: идентичността от 'connected'; undefined — стар сървър (без полетата).
function readConnectedAuthIdentity(message: { authRef?: string | null; profileId?: string | null }): ConnectedAuthIdentity | undefined {
  if (!('authRef' in message)) return undefined
  return {
    authRef: typeof message.authRef === 'string' && message.authRef.length > 0 ? message.authRef : null,
    profileId: typeof message.profileId === 'string' && message.profileId.length > 0 ? message.profileId : null,
  }
}

// Етап 2: неблокиращо /api/auth/me след тихо възстановяване по WS. Резултатът
// се прилага САМО ако: (1) това е последната такава заявка; (2) клиентът е
// още в същата сесия, в която е тръгнала; (3) отговорът е за същата сесия и
// профил. Иначе се игнорира — закъснял отговор не презаписва друга сесия.
// Не се повтаря; мрежова грешка/timeout не променят нищо.
const BACKGROUND_AUTH_REFRESH_TIMEOUT_MS = 15_000
let backgroundAuthRefreshSeq = 0
function refreshAuthSessionInBackground(): void {
  const requestSeq = ++backgroundAuthRefreshSeq
  const expected = toAuthSessionIdentity(currentAuthSession)
  if (expected === null) return
  const abortController = typeof AbortController === 'undefined' ? null : new AbortController()
  const timeoutId = window.setTimeout(() => abortController?.abort(), BACKGROUND_AUTH_REFRESH_TIMEOUT_MS)
  void (async () => {
    try {
      const response = await fetch(`${getApiBaseUrl()}/api/auth/me`, {
        method: 'GET', credentials: 'include', cache: 'no-store', signal: abortController?.signal,
      })
      if (response.status >= 500) return
      const data = await readAuthResponse(response)
      if (requestSeq !== backgroundAuthRefreshSeq) return
      if (!isSameAuthSessionIdentity(expected, toAuthSessionIdentity(currentAuthSession))) return
      const session = data.ok ? data.session ?? null : null
      if (session === null || !isSameAuthSessionIdentity(expected, toAuthSessionIdentity(session))) {
        // Отговор за друга/липсваща сесия: не се прилага. Ако сесията наистина
        // е отнета, сървърът затваря WS връзките ѝ и следва досегашният път.
        console.warn('[auth] background /api/auth/me returned a different session — ignored')
        return
      }
      currentAuthSession = session
      saveSessionCache(session)
      syncLobbyWithAuthSession()
    } catch {
      // мрежова грешка / timeout — без промяна
    } finally {
      window.clearTimeout(timeoutId)
    }
  })()
}

function completeActiveRoomSoftReconnectSync(ok: boolean, failure?: SoftReconnectSyncFailure): void {
  const sync = activeRoomSoftReconnectSync
  if (sync === null) return
  activeRoomSoftReconnectSync = null
  sync.done(ok, failure)
}

// Диагностика на лаг (само наблюдение): декоратор около клиента и callback-ите
// му. Без нея поведението е същото; включва се от сървъра в 'connected'.
const belotLagDiagnostics = createBelotLagDiagnostics(createBelotLagBrowserDeps({
  build: CURRENT_BUILD_ID,
  apiBaseUrl: getApiBaseUrl,
  isConnected: () => client.isConnected(),
  getBufferedAmount: () => client.getBufferedAmount(),
}))
setBelotHandTapListener((outcome) => belotLagDiagnostics.onHandTapOutcome(outcome))

client = observeBelotLagClient(belotLagDiagnostics, createGameServerClient(observeBelotLagClientOptions(belotLagDiagnostics, {
  onOpen: () => {
    netRecovery.onSocketOpened()
    ludoRecoveryRef?.onSocketOpened()
    dominoRecoveryRef?.onSocketOpened()
    lobbyRecoveryRef?.onSocketOpened()
    // S1В-3: първоначалното свързване е възстановено без reload (екранът се маха; началното състояние — по `connected`).
    firstConnectRef?.onSocketOpened()
    connectionSupervisor?.onSocketOpened() // S2Б: watchdog/график се прекратяват; стабилността тече от `connected`
    ludoOwnedCloseSinceOpen = false
    clearReconnectTimer()
    // Етап 3: при незавършено тихо възстановяване на активна стая паузата
    // продължава да расте; нулира се при успешно възстановяване (onRecovered).
    if (shouldResetReconnectBackoffOnOpen(lobbySoftReconnect.getOutageContext())) reconnectAttempt = 0
    hasGameServerConnectedOnce = true
    notifyHealthMonitorSocketState()

    if (connectionErrorTimerId !== null) {
      clearTimeout(connectionErrorTimerId)
      connectionErrorTimerId = null
    }

    // Връзката е успешно възстановена — reconnect-ът вече не е "в ход",
    // независимо дали resume-ваме активна стая или се връщаме в чист lobby.
    // activeRoom.hasActiveRoom() продължава самостоятелно да блокира apply
    // по време на самата игра/resume; този флаг само не бива да остава
    // "заклещен" true завинаги след като играта приключи.
    pwaIsReconnectingActiveRoom = false

    // Silent attach failure/retry (§ "SILENT ATTACH FAILURE / RETRY") — a WS
    // drop between sending resume_room{silent:true} and receiving a response
    // never fires room_resume_failed, so without this the guard would stay
    // permanently stuck (same failure mode as an explicit rejection, just
    // silent). The new connection.id makes any prior silent attach stale
    // server-side anyway (tryResumeRoomForConnection is keyed to
    // connection.id) — resetting here lets the next tournament_match_assigned
    // tick or tournament-detail fetch retry; resume_room is idempotent, so a
    // harmless duplicate if the original attempt actually did succeed. Mirrors
    // the existing lobby private-room resync hook below for the same class of
    // "silently-held state might be stale after reconnect".
    if (silentAttachedRoundTransitionRoomId !== null) {
      activeRoom.clearPendingTournamentSilentEntry(silentAttachedRoundTransitionRoomId)
      silentAttachedRoundTransitionRoomId = null
    }

    // Тихо възстановяване в лоби контекст (лоби/чакалня): продължава след
    // 'connected' (същият backend процес) и синхронизацията. Гласовият
    // контролер научава за връзката едва след нея — сървърът приема
    // voice_presence само от връзката на мястото, а тя се пренасочва при
    // синхронизацията (reconnectMember).
    if (lobbySoftReconnect.handleOpen()) {
      // Етап 1: банерът на масата минава от „Връзката със сървъра се
      // възстановява...“ на „Възстановяване на играта...“ (транспортът е
      // отворен, синхронизацията предстои). Само визуализация.
      activeRoom.syncConnectionIndicator()
      return
    }

    voiceController?.setGameConnection(true)

    // Explicit bid-recovery reconnect (forceReconnectForZombieConnection) —
    // винаги тих resume в СЪЩАТА активна стая, никога forceOfflineLobbyReload
    // navigation, дори shouldReloadLobbyOnReconnect да е сетнат от
    // showOfflineConnectionOverlay() по-рано в същия close/reconnect цикъл.
    // Едностреличен bypass: консумира се веднага, не остава "заклещен".
    // Стаята вече не е активна при zombie reconnect (играчът е напуснал
    // междувременно по друг път) — decideSocketOpenAction продължава по
    // нормалния flow, все едно случаят никога не е бил "zombie bid reconnect".
    const wasZombieBidReconnect = isZombieBidReconnectInFlight
    isZombieBidReconnectInFlight = false
    // Phase 3B.2 (D2): същият едностреличен pattern за spectator reconnect.
    const wasBelotSpectatorReconnect = isBelotSpectatorReconnectInFlight
    isBelotSpectatorReconnectInFlight = false
    const openDecision = decideSocketOpenAction({
      isZombieBidReconnectInFlight: wasZombieBidReconnect,
      isBelotSpectatorReconnectInFlight: wasBelotSpectatorReconnect,
      spectatingBelotRoomId: lobby.getSpectatingBelotRoomId(),
      hasActiveSvaraMatch: isSvaraReconnectContext(),
      shouldReloadLobbyOnReconnect,
      hasActiveRoom: activeRoom.hasActiveRoom(),
      hasActiveLudoMatch: isLudoRecoveryContext(),
      hasActiveDominoMatch: isDominoRecoveryContext(),
    })

    if (openDecision === 'svara-resync') {
      lobby.noteSvaraRecovery('socket_open')
      // Потвърждаването на мача не бива да остава безследно висящо: ако след срока още чака — причината се записва (само диагностика).
      window.setTimeout(() => {
        if (client.isConnected() && lobby.hasPendingSvaraReconnect()) lobby.noteSvaraRecovery('unresolved', { stage: 'pending_after_open', afterMs: SVARA_RESYNC_DIAG_MS })
      }, SVARA_RESYNC_DIAG_MS)
      shouldReloadLobbyOnReconnect = false
      // The connected handler requests membership; snapshot + timing finish
      // recovery. Opening a transport alone does not authorize the old view.
      if (!lobby.hasPendingSvaraReconnect()) lobby.beginSvaraReconnect()
      lobby.setConnected(true)
      return
    }

    if (openDecision === 'zombie-bid-resume') {
      shouldReloadLobbyOnReconnect = false
      // Ако междувременно network health мониторът е показал offline
      // overlay-я, транспортът вече е обратно — иначе той остава над играта.
      hideOfflineConnectionOverlay()
      activeRoom.setConnectionState(true, SERVER_RESUME_WAIT_MESSAGE)
      requestActiveRoomResume()
      return
    }

    if (openDecision === 'belot-spectator-rewatch') {
      // НЕ resume_room/reconnectToken, НЕ forced lobby reload: lobby-ният
      // 'connected' handler (Phase 3A) праща watch_belot_room за същата
      // маса; belot_spectator_snapshot възстановява view-а, а
      // belot_spectate_denied (напр. vip_required) минава през
      // finishBelotSpectatorView -> Частни маси -> Играещи, без VIP popup.
      shouldReloadLobbyOnReconnect = false
      hideOfflineConnectionOverlay()
      activeRoom.setConnectionState(true, SERVER_RESUME_WAIT_MESSAGE)
      requestPwaUpdateApplyAttempt()
      return
    }

    if (openDecision === 'belot-spectator-session-lost') {
      // Сесията е приключила по време на прекъсването — затвори view-а и
      // продължи по нормалния lobby reconnect flow по-долу.
      shouldReloadLobbyOnReconnect = false
      hideOfflineConnectionOverlay()
      activeRoom.exitSpectatorView()
    } else if (openDecision === 'ludo-resync') {
      // S1Б: никога reload от Ludo контекст. Входът остава заключен до `connected` + авторитетно `ludo_game_state`
      // (потвърждава се в onMessage → ludoRecovery.onStateConfirmed); продължава общата лоби синхронизация по-долу.
      shouldReloadLobbyOnReconnect = false
      hideOfflineConnectionOverlay()
    } else if (openDecision === 'domino-resync') {
      // Етап 5Е: никога reload от контекста на Домино. Защитеното състояние идва по заявка след `connected` (адаптерът я праща); старите команди не се повтарят.
      shouldReloadLobbyOnReconnect = false
      hideOfflineConnectionOverlay()
    } else if (openDecision === 'forced-lobby-reload') {
      forceOfflineLobbyReload('ws')
      return
    } else if (openDecision === 'active-room-resume') {
      activeRoom.setConnectionState(true, SERVER_RESUME_WAIT_MESSAGE)
      requestActiveRoomResume()
      return
    }

    if (!_isStandaloneDedicatedPath) {
      lobby.setConnected(true)
      lobby.setErrorText(null)
      // Нова WS връзка = нов connection.id на сървъра, старият lobby chat
      // subscribe (ако имаше такъв на предишната връзка) вече не важи там.
      // Форсира свеж subscribe_lobby_chat САМО ако клиентът реално е на
      // началния екран в момента на reconnect-а (виж коментара над
      // reconcileLobbyChatSubscription в createLobbyFlowController.ts).
      lobby.forceLobbyChatResubscribeIfOnLobbyScreen()
      // Огледално, но за Topics realtime (Етап 2) — нов connection.id прави
      // старата WS subscription невалидна server-side. Resubscribe-ва с
      // gap-closing afterSeq САМО ако клиентът реално е на "Теми" екрана.
      lobby.forceTopicMessagesResubscribeIfOnTopicsScreen()
      // Огледално, но за directory-wide "нова тема се появи" interest
      // (Custom Topic Creation) — mirror на горното.
      lobby.forceTopicsDirectoryResubscribeIfOnTopicsScreen()
      // Пропуснати по време на прекъсването нови/изтрити лични съобщения —
      // презарежда САМО реално отворен личен разговор (не сме в игра тук).
      lobby.refreshOpenPersonalChatAfterReconnect()
      // Огледално на горното, но за членство в частна маса: ако потребителят
      // е бил в чакалня на частна маса (или е избрал "Изчакай в лоби") към
      // момента на прекъсването/презареждането (кратка мобилна връзка,
      // screen lock, Wi-Fi/4G смяна, F5), server-side членството в
      // privateRoomsStore все още сочи към стария (мъртъв) connection.id.
      // request_private_rooms_list е единственият тригер за server-side
      // reconnectMember() — вика се безусловно (виж коментара в
      // createLobbyFlowController.ts), за да проработи и след hard refresh,
      // когато state.myPrivateRoom вече не помни нищо локално.
      lobby.resyncPrivateRoomMembership()
    }

    requestPwaUpdateApplyAttempt()
  },
  onClose: () => {
    // Банер оферти: списъкът може да остарее, докато връзката е прекъсната; сървърът го синхронизира със свързването.
    lobby.markShopBannerOffersStale()
    // Гласов чат: 120 s клиентски защитен таймер (само ако гласът е в употреба).
    voiceController?.setGameConnection(false)
    if (isSessionDisplaced || isPageUnloading || isModerationForcedExitPending || isSelfDeletionExitPending) {
      return
    }
    netRecovery.onSocketClosed()
    connectionSupervisor?.onSocketClosed() // S2Б: watchdog/проверка на живота/стабилност се прекратяват за този сокет

    if (isRefreshingAuthConnection) {
      isRefreshingAuthConnection = false
      lobby.setConnected(false)
      client.connect()
      return
    }

    // S1В-2: лоби цикълът не надживява прехода към игра/зрител — латчът и лентата се освобождават, а
    // собственият път на играта (Белот/Свара/Човече) поема, непроменен. Остатъчното reconcile прекъсване на лобито
    // (което иначе би засенчило active_room кандидата и би отвлякло onOpen) се отказва ПРЕДИ тези пътища.
    lobbySoftReconnect.abandonIfContextLeft()
    if (lobbyRecoveryRef?.isCycleActive() === true && !isLobbySoftReconnectEligible()) lobbyRecoveryRef.standDown()

    // Етап 2 — тихо възстановяване на активна игра (вкл. мъртва връзка от
    // watchdog/liveness/health — същите проверки за процес, сесия, срок и
    // друго устройство). Масата остава видима, действията са заключени.
    // Пореден кратък срив в същото прекъсване: началото (120 s) се пази.
    if (lobbySoftReconnect.getOutageContext() === 'active_room') {
      isZombieBidReconnectInFlight = false
      // Ако новата връзка вече беше прикрепена към мястото, тя е „предишната“.
      if (activeRoomSoftReconnectSync?.resumed === true && activeRoomSoftReconnectTarget !== null && lastConnectedClientId !== null) {
        activeRoomSoftReconnectTarget = { ...activeRoomSoftReconnectTarget, reconnectOf: lastConnectedClientId }
      }
      activeRoomSoftReconnectSync = null
      activeRoom.prepareForSilentReconnect()
      lobbySoftReconnect.beginOutage('active_room')
      notifyHealthMonitorSocketState()
      scheduleServerReconnect(lobbySoftReconnect.consumeRetryDelayMs() ?? undefined)
      return
    }
    const softReconnectCandidate = lobbySoftReconnect.isOutageActive() ? null : getActiveRoomSoftReconnectCandidate()
    if (softReconnectCandidate !== null && lastConnectedClientId !== null) {
      isZombieBidReconnectInFlight = false
      activeRoomSoftReconnectTarget = { ...softReconnectCandidate, reconnectOf: lastConnectedClientId }
      activeRoomSoftReconnectSync = null
      activeRoomSoftReconnectMismatch = false
      silentReconnectAttemptProofs = []
      onlineFastReconnectUsed = false
      pwaIsReconnectingActiveRoom = true
      lobbySoftReconnect.beginOutage('active_room')
      notifyHealthMonitorSocketState()
      scheduleServerReconnect()
      return
    }

    const closeDecision = decideSocketCloseAction({
      isBelotSpectatorSessionActive: isBelotSpectatorSessionActive(),
      hasActiveSvaraMatch: isSvaraReconnectContext(),
      hasActiveRoom: activeRoom.hasActiveRoom(),
      isZombieBidReconnectInFlight,
      hasActiveLudoMatch: isLudoRecoveryContext(),
      hasActiveDominoMatch: isDominoRecoveryContext(),
    })

    if (closeDecision === 'active-room-silent-reconnect') {
      // Изоставен мъртъв socket (recoverFromUnresponsiveSocket): без
      // целоекранния offline overlay — той вдига shouldReloadLobbyOnReconnect и
      // никога не се скрива в zombie-bid-resume клона на onOpen. Играчът
      // вижда in-room съобщението, ръката е отключена (setConnectionState).
      pwaIsReconnectingActiveRoom = true
      activeRoom.setConnectionState(false, SERVER_RESUME_WAIT_MESSAGE)
      scheduleServerReconnect()
      return
    }

    if (closeDecision === 'ludo-reconnect' && ludoRecoveryRef?.handleLost({ at: Date.now(), epoch: netRecovery.transport.epoch(), cause: 'close' }) === true) {
      // S1Б (флаг ludoCtx): бордът остава монтиран, входът е заключен, неблокираща лента; НИКОГА reload и НИКОГА
      // автоматичен ludo_reclaim_request. Свързването продължава с общия backoff; „Опитай отново“ = reconnectNow('user_retry').
      shouldReloadLobbyOnReconnect = false
      pwaIsReconnectingActiveRoom = true
      ludoOwnedCloseSinceOpen = true // S1В-2: ако мачът се затвори локално преди връзката → лобито поема прекъсването
      lobby.setConnected(false)
      notifyHealthMonitorSocketState()
      scheduleServerReconnect()
      return
    }

    if (closeDecision === 'domino-reconnect' && dominoRecoveryRef?.handleLost({ at: Date.now(), epoch: netRecovery.transport.epoch(), cause: 'close' }) === true) {
      // Етап 5Е (флаг dominoCtx): никога reload; командите не се повтарят; възстановяването се потвърждава от `connected` + авторитетно `domino_match_state`.
      shouldReloadLobbyOnReconnect = false
      pwaIsReconnectingActiveRoom = true
      lobby.setConnected(false)
      notifyHealthMonitorSocketState()
      scheduleServerReconnect()
      return
    }

    if (closeDecision === 'svara-reconnect') {
      // Диагностика: изоставеният от клиента socket вече е записан с причината си; тук — реалното затваряне (напр. 1006).
      if (lastSvaraAbandonReason === null) lobby.noteSvaraRecovery('outage_begin', { cause: 'close' })
      lastSvaraAbandonReason = null
      lobby.beginSvaraReconnect()
      shouldReloadLobbyOnReconnect = false
      pwaIsReconnectingActiveRoom = true
      showOfflineConnectionOverlay()
      scheduleServerReconnect()
      return
    }

    if (closeDecision === 'belot-spectator-reconnect') {
      // Phase 3B.2 (D2): spectator session state се пази; НЕ се насрочва
      // forced lobby reload (showOfflineConnectionOverlay би сетнал
      // shouldReloadLobbyOnReconnect). In-room reconnect съобщението стига;
      // onOpen re-watch-ва същата маса.
      isBelotSpectatorReconnectInFlight = true
      pwaIsReconnectingActiveRoom = true
      activeRoom.setConnectionState(false, SERVER_RESTART_WAIT_MESSAGE)
      scheduleServerReconnect()
      return
    }

    // Лоби контекст (лоби/чакалня), след поне едно успешно свързване:
    // компактна лента вместо целия екран, без флаг за презареждане — тихо
    // възстановяване при същия backend, същата сесия и успешна синхронизация
    // (createLobbySoftReconnect). Иначе — досегашният безопасен reload.
    if (closeDecision === 'lobby-reconnect' && isLobbySoftReconnectEligible()) {
      lobby.setConnected(false)
      netRecovery.onLobbyOutageBegin()
      // S1В-2: цикълът (латчът на флаговете) започва ПРЕДИ прекъсването, за да го латчне isReconcileEnabled; ново
      // прекъсване в едно вече течащо без цикъл не започва цикъл (флагът се латчва само при начало).
      if (!lobbySoftReconnect.isOutageActive() || lobbyRecoveryRef?.isCycleActive() === true) {
        lobbyRecoveryRef?.handleLost({ at: Date.now(), epoch: netRecovery.transport.epoch(), cause: 'close' })
      }
      lobbySoftReconnect.beginOutage()
      notifyHealthMonitorSocketState()
      // Пауза след временен неуспех на синхронизацията (само reconcile); иначе null → досегашният backoff.
      scheduleServerReconnect(lobbySoftReconnect.consumeRetryDelayMs() ?? undefined)
      return
    }

    // S1В-3: САМО `lobby-reconnect` преди първото успешно свързване и само при ефективен firstConnectNoReload — без reload
    // (новата страница няма какво да освежава). Белот `active-room-reconnect` и всичко останало — непроменено по-долу.
    const firstConnectNoReload = firstConnectRef?.handleFailedClose({
      closeDecision,
      hasConnectedOnce: hasGameServerConnectedOnce,
      isStandaloneDedicatedPath: _isStandaloneDedicatedPath,
    }) === true

    showOfflineConnectionOverlay()
    notifyHealthMonitorSocketState()

    if (closeDecision === 'active-room-reconnect') {
      shouldReloadLobbyOnReconnect = true
      pwaIsReconnectingActiveRoom = true
      activeRoom.setConnectionState(false, SERVER_RESTART_WAIT_MESSAGE)
      scheduleServerReconnect()
      return
    }

    if (!firstConnectNoReload) shouldReloadLobbyOnReconnect = true
    if (!_isStandaloneDedicatedPath) {
      lobby.setConnected(false)
      scheduleServerReconnect()

      connectionErrorTimerId = window.setTimeout(() => {
        connectionErrorTimerId = null
        lobby.setErrorText(SERVER_RESTART_WAIT_MESSAGE)
      }, 1500)
    }
  },
  onError: () => {
    if (activeRoom.hasActiveRoom()) {
      activeRoom.setConnectionError(SERVER_CONNECTION_ERROR_MESSAGE)
      return
    }

    if (!_isStandaloneDedicatedPath) {
      lobby.setErrorText(SERVER_CONNECTION_ERROR_MESSAGE)
    }
  },
  onMessage: (message) => {
    // S2Б: ако играта е поела (Белот/Свара/зрител) докато supervisor-ът има чакащо действие — собствеността се освобождава и
    // всичко чакащо се отменя (микрозадача СЛЕД синхронната обработка; в покой е O(1) и без таймер).
    connectionSupervisor?.noteServerMessage()
    // Гласов чат (Етап 3): собствените съобщения + проследяване на контекста.
    // Контекстът се преизчислява СЛЕД синхронната обработка (microtask) —
    // лобито/активната маса вече са приложили съобщението.
    // Чакалня -> игра на гласова маса: членството се пази до първия
    // room_snapshot на новата стая (лобито още помни масата в този момент).
    if (message.type === 'private_room_full') {
      const startingRoom = lobby.getMyPrivateRoom()
      const selfProfileId = currentAuthSession?.profile.profileId ?? null
      voiceGameStartTransition = startingRoom !== null && startingRoom.voiceTableId != null && selfProfileId !== null
        ? {
            roomId: message.roomId,
            voiceTableId: startingRoom.voiceTableId,
            selfProfileId,
            seats: startingRoom.slots.map((slot) => ({ profileId: slot.occupant?.profileId ?? null, isBot: slot.occupant?.isBot ?? false })),
          }
        : null
    }
    if (message.type === 'room_snapshot') {
      if (voiceGameStartTransition !== null && voiceGameStartTransition.roomId === message.roomId) voiceGameStartTransition = null
      voiceRoomSnapshot = { roomId: message.roomId, voiceTableId: message.voiceTableId ?? null, yourSeat: message.yourSeat, seats: message.seats }
      // Синхронно, преди activeRoom да рендерира: слотовете „говори“ само на гласова маса.
      setVoiceSpeakingSlotsEnabled((message.voiceTableId ?? null) !== null && message.yourSeat !== null)
    }
    // Етап 6/7: чатът в чакалнята на „Свара“/„Човече“ (table_chat_*) — само панелът.
    if (tableChatPanel !== null && tableChatPanel.handleServerMessage(message)) return
    // Етап 7: гласовата маса на „Човече“ (само следене — съобщението продължава нататък).
    try { trackLudoVoice(message) } catch { /* гласът никога не прекъсва играта */ }
    // Етап 7А: нова връзка при маса на „Домино“ с глас — гласът се затваря до авторитетния отговор (domino_room_updated), без да се губи намерението.
    if (message.type === 'connected' && dominoVoice !== null) { dominoVoiceAwaiting = dominoVoice.phase === 'waiting' ? { phase: 'waiting', roomId: dominoVoice.roomId } : { phase: 'match', matchId: dominoVoice.matchId }; dominoVoice = null }
    // Етап 7В: гласът на мача на „Домино“ следва авторитетното domino_match_state (само следене — съобщението продължава към екрана).
    try { trackDominoMatchVoice(message) } catch { /* гласът никога не прекъсва играта */ }
    // Етап 9Б: отговорът за кампанийните единици на мач на „Домино“ (roomId носи matchId) — само към вече зареденото поле; съобщението продължава към общите контролери (чужд мач се игнорира и от двете страни).
    if (message.type === 'campaign_match_credit_result') dominoMatchScreenRef?.applyCampaignCredit(message.roomId, message.credit)
    // Решението за говорене преди включване (voiceSpeak / voice_speak_access_updated /
    // voice_presence_result) — преди контролера, който поглъща гласовите съобщения.
    if (voiceSpeakPreview.applyServerMessage(message)) scheduleVoiceUiRefresh()
    if (voiceController !== null && voiceController.handleServerMessage(message)) return
    if (!isVoiceContextSyncQueued) {
      isVoiceContextSyncQueued = true
      queueMicrotask(syncVoiceContext)
    }
    // Известия за приключил мют — глобален popup над лоби/чакалня/активна
    // игра; не минава през lobby/activeRoom controller-ите и не пипа
    // gameplay state. Обработват се преди всичко останало.
    if (message.type === 'mute_end_notices') {
      muteEndNoticePopup.enqueue(message.notices)
      return
    }

    if (message.type === 'mute_end_notices_cleared') {
      muteEndNoticePopup.clear(message.noticeIds)
      return
    }

    // net-recovery S1Φ: live промяна на флаговете (само при реална промяна на сървъра).
    if (message.type === 'net_flags') {
      netRecovery.applyLive(message)
      return
    }

    // net-recovery S1Б: B3 отговорът е само за reconnect слоя (лобито не го познава).
    if (message.type === 'ludo_match_status') {
      ludoRecoveryRef?.onStatus(message)
      return
    }
    // Само наблюдение (съобщението продължава към лобито): потвърждение на синхронизацията, списък за резервния път,
    // `ludo_match_not_found`. Отложено (microtask) — лобито/контролерът вече са приложили съобщението.
    if (message.type === 'ludo_game_state') {
      const confirmedMatchId = message.snapshot.matchId
      const confirmedRevision = message.snapshot.revision
      queueMicrotask(() => ludoRecoveryRef?.onStateConfirmed(confirmedMatchId, confirmedRevision))
    } else if (message.type === 'ludo_games_list') {
      ludoRecoveryRef?.onGamesList(message.finished.map((entry) => entry.matchId))
    } else if (message.type === 'error' && message.code === 'ludo_match_not_found') {
      queueMicrotask(() => ludoRecoveryRef?.onNotFound())
    }

    if (message.type === 'connected') {
      // net-recovery S1Φ: авторитетно състояние на флаговете за тази връзка (липсва → всичко изключено).
      netRecovery.applyConnected(message.netFlags)
      connectionSupervisor?.onConnected() // S2Б: от тук тече срокът на стабилност (≥30 s без затваряне → нулиране на backoff)
      // S1В-3: начално състояние на страница, чието първо свързване е пропаднало и е възстановено без reload (най-много веднъж).
      if (firstConnectInitPending) {
        firstConnectInitPending = false
        const connectedIdentity = readConnectedAuthIdentity(message)
        void completeFirstConnectInit(connectedIdentity !== undefined && connectedIdentity.authRef === null, client.getConnectionInfo().startedAt, netRecovery.transport.epoch())
      }
      // S1Б: връзката е проверена (connected.profileId = очаквания профил) — основа на B3/списъка (A§8.1) и потвърждението на синхронизацията.
      ludoRecoveryRef?.onConnected({
        clientId: typeof message.clientId === 'string' ? message.clientId : null,
        serverInstanceId: typeof message.serverInstanceId === 'string' ? message.serverInstanceId : null,
        profileId: typeof message.profileId === 'string' ? message.profileId : null,
        epoch: netRecovery.transport.epoch(),
      })
      // Етап 5Е: Домино — проверен профил по нов `connected` → пълно защитено състояние по заявка (не от отварянето на сокета).
      dominoRecoveryRef?.onConnected({
        clientId: typeof message.clientId === 'string' ? message.clientId : null,
        serverInstanceId: typeof message.serverInstanceId === 'string' ? message.serverInstanceId : null,
        profileId: typeof message.profileId === 'string' ? message.profileId : null,
        epoch: netRecovery.transport.epoch(),
      })
      // Етап 2: идентификаторът на тази връзка — reconnectOf при следващото прекъсване.
      if (typeof message.clientId === 'string' && message.clientId.length > 0) lastConnectedClientId = message.clientId
      // Етап 4: proof на всяка връзка, отворена по време на тихото
      // възстановяване (собствен опит на тази страница) — до 5, само в паметта.
      if (lobbySoftReconnect.getOutageContext() === 'active_room' && typeof message.attemptProof === 'string' && message.attemptProof.length > 0 && typeof message.clientId === 'string') {
        silentReconnectAttemptProofs = appendSilentReconnectAttemptProof(silentReconnectAttemptProofs, { connectionId: message.clientId, proof: message.attemptProof })
      }
      handleConnectedServerMessage(lobby, message, () => {
        pwaBootstrapServerStateResolved = true
        requestPwaUpdateApplyAttempt()
      })
      // Отправна точка за backend процеса / продължение на тихото възстановяване.
      // Етап 2: + удостоверителната сесия на този handshake (липсва при стар сървър).
      lobbySoftReconnect.noteConnected(message.serverInstanceId, readConnectedAuthIdentity(message))
      // Етап 6: нова връзка → историята на чата на масата отново (пропуснатите съобщения).
      tableChatPanel?.resync()
      // Домино „Гледай“: сървърът забравя абонамента с връзката — заявява се наново (следва ново пълно публично състояние; отказът затваря полето със съобщение).
      if (dominoSpectatorMatchId !== null) client.watchDominoMatch(dominoSpectatorMatchId)
      return
    }

    // Етап 2 — тихо възстановяване на активна игра.
    if (activeRoomSoftReconnectTarget !== null && lobbySoftReconnect.getOutageContext() === 'active_room') {
      const target = activeRoomSoftReconnectTarget
      // Сървърът праща session_in_game при всяко свързване, докато профилът е в
      // игра: за същата стая — поглъща се (възстановяването продължава);
      // за друга — безопасният път (reload -> изричен избор).
      if (message.type === 'session_in_game') {
        if (message.roomId !== target.roomId) {
          activeRoomSoftReconnectMismatch = true
          completeActiveRoomSoftReconnectSync(false, { reason: 'resume_precondition', code: 'session_in_game_other_room' })
        }
        return
      }
      const sync = activeRoomSoftReconnectSync
      if (sync !== null && message.type === 'room_resume_failed' && message.roomId === sync.roomId) {
        // Отказ (друго устройство, невалидна връзка, изтекла стая) — без
        // „лоби“ междинно състояние: следва досегашното презареждане.
        completeActiveRoomSoftReconnectSync(false, { reason: 'resume_refused', code: message.code ?? 'unspecified' })
        return
      }
      if (sync !== null && message.type === 'room_resumed' && message.roomId === sync.roomId) {
        sync.resumed = true
      } else if (sync !== null && sync.resumed && message.type === 'room_snapshot' && message.roomId === sync.roomId) {
        // Авторитетният snapshot се прилага синхронно по-долу; успехът — след него.
        queueMicrotask(() => {
          if (activeRoomSoftReconnectSync === sync) completeActiveRoomSoftReconnectSync(true)
        })
      }
    }

    if (message.type === 'session_displaced') {
      voiceController?.endSession('displaced')
      isSessionDisplaced = true
      showSessionDisplacedOverlay()
      return
    }

    if (message.type === 'session_banned') {
      voiceController?.endSession('banned')
      // Immediate/deferred-then-fired ban enforcement за online профил
      // (round 4 брифа §3/§5) — споделеният 20-сек countdown popup
      // (showModerationForcedExitPopup), НЕ старото login-time PROFILE_BANNED
      // popup (това е за unauthenticated login опит, различен сценарий).
      // Local logout се извършва ЕДИНСТВЕНО при OK/countdown expiry
      // (onForcedLogout), не веднага при получаване на съобщението —
      // потребителят трябва да прочете причината/срока преди да бъде изваден.
      //
      // isModerationForcedExitPending=true ПРЕДИ showModerationForcedExitPopup
      // (round 5 fix) — сървърът затваря socket-а веднага след това съобщение;
      // без флага onClose() би стартирал нормалния reconnect flow, който при
      // успешен reconnect навигира ЦЯЛАТА страница (forceOfflineLobbyReload)
      // и маха popup-а много преди 20-те секунди да изтекат (виж
      // isModerationForcedExitPending декларацията за пълния lifecycle).
      isModerationForcedExitPending = true
      const untilDate = new Date(message.bannedUntil)
      const untilText = Number.isFinite(untilDate.getTime())
        ? untilDate.toLocaleString('bg-BG', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
        : '—'
      const daysWord = message.remainingDays === 1 ? 'ден' : 'дни'
      showModerationForcedExitPopup({
        title: 'Профилът е баннат',
        bodyHtml: `
          <div style="font-size:15px;line-height:1.55;color:rgba(226,232,240,0.88);margin-bottom:10px;">
            Този профил е баннат за ${message.remainingDays} ${daysWord}.
          </div>
          <div style="font-size:14px;line-height:1.5;color:rgba(226,232,240,0.78);margin-bottom:10px;">
            Причина: ${escapeHtmlMain(message.reason)}
          </div>
          <div style="font-size:13px;color:rgba(148,163,184,0.85);">
            Банът изтича на: ${escapeHtmlMain(untilText)}
          </div>
        `,
        onForcedLogout: () => {
          isModerationForcedExitPending = false
          performLocalLogoutAfterBanOrDelete()
        },
      })
      return
    }

    if (message.type === 'session_deletion_requested') {
      // Самоизтриване — заявка за изтриване, подадена от друг таб/устройство:
      // сесията вече е отнета на сървъра. Локален изход без popup (финалните
      // popup-и са бъдещ етап).
      performLocalLogoutAfterBanOrDelete()
      return
    }

    if (message.type === 'session_deleted') {
      voiceController?.endSession('deleted')
      // Immediate/deferred-then-fired access cutoff за online профил, тъкмо
      // hard-deleted от admin (round 4 брифа §4/§6) — същият споделен
      // 20-сек countdown popup mechanism. Виж коментара при session_banned
      // по-горе за isModerationForcedExitPending.
      isModerationForcedExitPending = true
      showModerationForcedExitPopup({
        title: 'Профилът е изтрит',
        bodyHtml: `
          <div style="font-size:15px;line-height:1.55;color:rgba(226,232,240,0.88);margin-bottom:10px;">
            Този профил беше изтрит от администратор.
          </div>
          <div style="font-size:14px;line-height:1.5;color:rgba(226,232,240,0.78);margin-bottom:10px;">
            Причина: ${escapeHtmlMain(message.reason)}
          </div>
        `,
        onForcedLogout: () => {
          isModerationForcedExitPending = false
          performLocalLogoutAfterBanOrDelete()
        },
      })
      return
    }

    if (message.type === 'session_in_game') {
      // Играта е започнала през прекъсването: синхронизацията не показва
      // „масата не е налична“ — съществуващият прозорец води към играта.
      lobby.markReconnectSyncSessionInGame()
      lobby.suspendLobbyChatForActiveRoom()
      showSessionInGameOverlay(message.roomId, message.reconnectToken)
      return
    }

    // Домино „Гледай“: публичните съобщения на наблюдателя — отделно от възстановяването на участника (то не ги вижда).
    if (isDominoSpectatorServerMessage(message)) {
      handleDominoSpectatorMessage(message)
      return
    }

    if (isDominoMatchServerMessage(message)) {
      // Подаръци в мача: към полето (участник/зрител); не са част от възстановяването на мача.
      if (message.type === 'domino_gift_sent' || message.type === 'domino_active_gifts' || message.type === 'domino_gift_send_result') {
        handleDominoGiftMessage(message)
        return
      }
      // Общ отказ на сървъра (напр. `server_unavailable`) за чакащ подарък — прозорецът за избор показва причината; за друга заявка (команда) не прави нищо. Продължава към обичайния път.
      if (message.type === 'domino_match_error' && message.requestId !== undefined) dominoMatchScreenRef?.failPendingGift(message.requestId, message.message)
      // Етап 5Е: сървърните съобщения на мача (известие за активен мач, защитено състояние, изход на команда, резултати). Екранът (Етап 7) се закача през `onState`/`onActiveMatch`.
      dominoRecoveryRef?.onServerMessage(message)
      return
    }

    if (message.type === 'cross_game_commitment_blocked') {
      // Отказаното сядане не оставя бутона „+“ да чака отговор (без премигване/повторен опит).
      lobby.releasePendingGameRequests()
      showCrossGameCommitmentModal(message.location)
      return
    }

    // Етап 2 „приоритет на турнирите“: сървърът е спрял заявка за нова игра/
    // покана/реванш, защото скоро започва турнир, в който профилът е записан.
    // „Продължи“ повтаря спряната заявка еднократно (на сървъра); „Отказ“ я
    // изхвърля. Връщането във вече започната игра не стига дотук.
    if (message.type === 'tournament_start_warning') {
      const warningId = message.warningId
      showTournamentStartWarningModal(
        { tournamentName: message.tournamentName, startMode: message.startMode, startsAt: message.startsAt },
        {
          getServerNow: () => sharedServerClock.getServerNow(),
          onContinue: () => client.resolveTournamentStartWarning(warningId, 'continue'),
          onCancel: () => {
            lobby.releasePendingGameRequests()
            client.resolveTournamentStartWarning(warningId, 'cancel')
          },
        },
      )
      return
    }

    // Етап 4 „приоритет на турнирите“: нова обикновена игра е отказана — участвате в
    // започнал турнир. Заявката не се пази; само се освобождава чакащото бутон състояние.
    if (message.type === 'tournament_participation_blocked') {
      lobby.releasePendingGameRequests()
      showTournamentParticipationBlockedModal({
        message: message.message,
        onOpenTournament: () => { void resolveAndRouteTournamentReturn(message.tournamentId) },
      })
      return
    }

    if (message.type === 'profile_liked') {
      likeNotification.show({
        fromProfileId: message.fromProfileId,
        fromDisplayName: message.fromDisplayName,
        fromAvatarUrl: message.fromAvatarUrl,
      })
      return
    }

    if (message.type === 'partner_rating_submitted') {
      partnerRatingNotification.show({
        raterDisplayName: message.raterDisplayName,
        ratingValue: message.ratingValue,
      })
      return
    }

    if (message.type === 'chat_message_deleted' || message.type === 'chat_conversation_cleared') {
      // Като chat_message_received: по време на игра chat GET заявките биха
      // 403-нали, затова само маркираме, че conversation state е остарял.
      // След играта разговорът се зарежда наново при отваряне (openChatConversation).
      if (!activeRoom.hasActiveRoom()) {
        lobby.handleServerMessage(message)
      } else {
        markPendingChatRefresh()
      }
      return
    }

    if (message.type === 'chat_message_received') {
      const isOwnMessage = currentAuthSession !== null
        && message.senderProfileId === currentAuthSession.profile.profileId
      const isInGameNow = activeRoom.hasActiveRoom()
      const alreadyOpen = !isInGameNow && lobby.isConversationOpen(message.friendshipId)

      if (!isOwnMessage && !alreadyOpen) {
        chatMessageNotification.handleIncoming({
          friendshipId: message.friendshipId,
          messageId: message.messageId,
          fromDisplayName: message.fromDisplayName,
          shouldNotify: message.shouldNotify,
        })
      }

      if (alreadyOpen) {
        // Разговорът е реално отворен и видим — съобщението се смята за
        // веднага прочетено. Маркира се и на СЪРВЪРА (source of truth за
        // shouldNotify при следващи съобщения), не само локално — иначе,
        // ако потребителят излезе от разговора без изричен mark-read клик,
        // следващото съобщение от този подател погрешно пак би получило
        // shouldNotify=false (сървърът все още би виждал стар unread запис).
        void markChatConversationRead(message.friendshipId)
      }

      if (!isInGameNow) {
        lobby.handleServerMessage(message)
      } else if (!isOwnMessage) {
        // Докато сме в игра, chat GET заявки (lobby.handleServerMessage би
        // задействал такава чрез refreshChatAfterNotification) биха 403-нали
        // — виж isProfileInActiveGame на сървъра. Затова тук само отбелязваме,
        // че conversation/unread state е остарял; реалният refresh се случва
        // при следващ сигурен lifecycle момент — виж attemptPendingChatRefresh().
        markPendingChatRefresh()
      }
      return
    }

    if (
      message.type === 'lobby_chat_history' ||
      message.type === 'lobby_chat_message' ||
      message.type === 'lobby_chat_message_deleted' ||
      message.type === 'lobby_chat_error'
    ) {
      // Абонаментът вече се сваля изрично при влизане/възстановяване на игра
      // (suspendLobbyChatForActiveRoom), затова сървърът не би трябвало да
      // праща тези съобщения по време на игра — проверката тук е допълнителна
      // защита, не основният механизъм.
      if (!activeRoom.hasActiveRoom()) {
        lobby.handleServerMessage(message)
      }
      return
    }

    if (message.type === 'pending_friend_requests') {
      lobby.handleServerMessage(message)
      return
    }

    // „VIP ограничения за общуване“: смяната се отразява и по време на игра (лобито иначе не получава съобщения при
    // активна стая) — контролерът обновява състоянието без render в игра и известява гласовия интерфейс (подканата за
    // микрофона е за текущото състояние), така че след излизане от играта няма остаряло „отворено/затворено“.
    if (message.type === 'vip_communication_policy_updated') {
      lobby.handleServerMessage(message)
      return
    }

    // „Празнични оферти“: банер оферти в реално време. Подава се на лобито и при активна стая —
    // контролерът сам решава (не показва по време на игра, показва при връщане в лобито).
    if (message.type === 'shop_banner_offers') {
      lobby.handleServerMessage({
        ...message,
        offers: message.offers.map((offer) => ({ ...offer, imageUrl: absolutizePromoImageUrl(offer.imageUrl) ?? offer.imageUrl })),
      })
      return
    }

    // Фаза 9 — realtime push-ът пристига ТОЧНО при края на мача, докато
    // Белот стаята (End Game) още е активна. Общият fallback по-долу
    // подава към лобито само без активна стая, което изпускаше известието.
    // Винаги го опашваме — контролерът сам изчаква безопасен момент
    // (isSafeToShowCampaignRewardCongratulations / resetToLobby).
    if (message.type === 'pending_campaign_reward_notifications') {
      lobby.handleServerMessage(message)
      return
    }

    if (message.type === 'friend_request_received') {
      lobby.handleServerMessage(message)
      friendRequestNotification.showRequest({
        friendshipId: message.friendshipId,
        fromProfileId: message.fromProfileId,
        fromDisplayName: message.fromDisplayName,
        fromAvatarUrl: message.fromAvatarUrl,
      })
      return
    }

    if (message.type === 'profile_visibility_changed') {
      lobby.handleServerMessage(message)
      return
    }

    if (message.type === 'friend_request_cancelled') {
      lobby.handleServerMessage(message)
      return
    }

    if (message.type === 'friend_request_rejected') {
      lobby.handleServerMessage(message)
      return
    }

    if (message.type === 'pending_acceptance_notifications') {
      lobby.handleServerMessage(message)
      return
    }

    if (message.type === 'tournament_partner_invite_received') {
      lobby.handleServerMessage(message)
      tournamentPartnerInvitePopup.enqueue(message.invite)
      return
    }

    if (message.type === 'tournament_partner_invite_popup_dismissed') {
      lobby.handleServerMessage(message)
      tournamentPartnerInvitePopup.remove(message.inviteId)
      return
    }

    if (message.type === 'tournament_partner_invite_resolved') {
      lobby.handleServerMessage(message)
      tournamentPartnerInvitePopup.remove(message.inviteId)
      return
    }

    // Етап 5: сървърът вече изведе играча от текущата му игра (left_active_room /
    // ludo_match_left / svara_table_left / domino_room_left са стигнали преди това).
    // Тук: известие + чистене на остатъците от „Напусни и влез“; Домино (активен
    // мач) няма отделно съобщение за напускане — полето му се затваря безмълвно,
    // без команда „leave“. Следва tournament_match_assigned със самото прехвърляне.
    if (message.type === 'tournament_auto_exit_notice') {
      if (otherGameTournamentPopupTarget !== null) {
        tournamentMatchStartPopup.clearAssignmentForRoom(otherGameTournamentPopupTarget.roomId)
        otherGameTournamentPopupTarget = null
      }
      const dominoScreen = dominoMatchScreenRef
      if (dominoScreen !== null && dominoScreen.isOpen() && dominoScreen.getView()?.phase !== 'finished') {
        void withDominoMatchScreen((screen) => screen.close())
      }
      dominoMandatoryRef?.clear()
      tournamentAutoExitNotice.show({ tournamentId: message.tournamentId, matchId: message.matchId })
      return
    }

    if (message.type === 'tournament_match_assigned') {
      updateTournamentJoinPromptAssignment(message.assignment)
      // Едно Белот участие: играчът е в друга (обикновена) Belot игра. Сървърът
      // отказва вход в турнира, докато е прикрепен там — затова без HTTP detail
      // заявки и resume_room опити на всеки tick; само съществуващото известие.
      // В края на обикновения мач — само „Започнал турнир“ (виж
      // belot_match_ended_tournament_status).
      if (
        activeRoom.getActiveNonTournamentRoomInfo() !== null &&
        activeRoom.getCurrentRoomId() !== message.assignment.roomId
      ) {
        if (tournamentJoinPromptTarget !== null || activeRoom.isCurrentRoomMatchEnded()) return
        if (message.assignment.reconnectToken !== null) {
          otherGameTournamentPopupTarget = {
            tournamentId: message.assignment.tournamentId,
            matchId: message.assignment.matchId,
            roomId: message.assignment.roomId,
          }
          tournamentMatchStartPopup.setAssignment(message.assignment)
        }
        return
      }
      activeRoom.completePendingTournamentRoundResultTransition()
      lobby.handleServerMessage(message)
      currentFeederWaitingState = null
      tournamentFeederWaitingStrip.setState(null)
      if (message.assignment.deadlineKind === 'round_transition') {
        // The coordinator re-sends tournament_match_assigned on every tick for
        // every runnable match — this doubles as the retry vehicle for a
        // silent attach that previously failed (guard cleared by
        // room_resume_failed below), independent of which screen is showing,
        // without adding a new client-side poll/timer.
        attemptTournamentRoundTransitionSilentAttach(message.assignment)
        // A → B AUTO NAVIGATION (§ "КЛЮЧОВО: A → B AUTO NAVIGATION") —
        // event-driven auto-return: this push is the authoritative signal
        // that STATE B is ready for this player, regardless of where they
        // currently are in the SPA (lobby home, tournaments list, players,
        // chat, ...). If they're already looking at this exact tournament's
        // detail screen, navigateToTournamentDetail would just re-fetch and
        // flash the loading state for no reason — getCurrentTournamentDetailId()
        // lets us skip that and leave the in-place STATE A→B transition
        // (already working, driven by fetchTournamentDetail re-renders)
        // alone. lobby.navigateToTournamentDetail is the SAME function the
        // tournaments list "Отвори" click uses — no second renderer, no
        // polling: this fires exactly once per assignment, straight from the
        // WS push.
        if (lobby.getCurrentTournamentDetailId() !== message.assignment.tournamentId) {
          lobby.navigateToTournamentDetail(message.assignment.tournamentId)
        }
      }
      // Generic across every round transition (R16->QF/QF->SF/SF->Final, not
      // just the final) — the unified lobby STATE A/B overlay is the single,
      // UNCONDITIONAL owner of this UX for round_transition assignments,
      // regardless of which lobby screen is currently showing. Gating this on
      // lobby?.getCurrentScreen() === 'tournament-detail' used to let the
      // global popup (and its non-silent onEnterTournamentMatch ->
      // client.resumeRoom without silent:true -> room_resumed -> unconditional
      // enterActiveRoomFromResume in the room_resumed handler below) race the
      // silent attach armed above: any WS push landing while the player is on
      // a different lobby screen — e.g. still on the tournaments list, or
      // between screens during fetchTournamentDetail — set the popup's
      // assignment, and tournamentMatchStartPopup's own render() only hides
      // itself once activeRoom.getCurrentRoomId() matches, which stays null
      // during the whole STATE B silent-attach window. Clicking the popup
      // then bypassed isTournamentAttendanceReadyForSilentEntry entirely,
      // producing the raw activeRoom attendance screen alongside STATE B.
      // Only 'first_match' assignments (a real new tournament entry) still use
      // the global popup as a fallback for "navigated away".
      if (message.assignment.deadlineKind === 'round_transition') {
        tournamentMatchStartPopup.clearAssignmentForRoom(message.assignment.roomId)
        return
      }
      // §"КРИТИЧНО РАЗГРАНИЧЕНИЕ" в допълнението — самото "не съм attach-нат
      // към собствената си стая" НЕ доказва bot-replacement (нормален
      // late-но-still-within-attendance играч е точно в това състояние преди
      // да е дошъл replacement). Затова тук НЕ решаваме директно дали да
      // покажем blocking modal-а от самия assignment push — винаги
      // делегираме на resolveAndRouteTournamentReturn, който прави fresh
      // authoritative detail fetch и проверява viewerHasUnresolvedBotReplacement
      // ПЪРВО. Ако force-return не е TRUE (attendance/countdown преди bot
      // insertion — §"ATTENDANCE LOGIN ПРЕДИ DEADLINE"/"COUNTDOWN LOGIN"),
      // функцията просто не показва modal-а — авто-влизането в правилния
      // (attendance/countdown) екран става чрез същия silent resume по-долу,
      // а не чрез blocking UI.
      if (activeRoom.getCurrentRoomId() !== message.assignment.roomId) {
        tournamentMatchStartPopup.clearAssignmentForRoom(message.assignment.roomId)
        // Без повтаряне на всеки tick: блокиращият modal вече е видим за този
        // турнир (бутонът му прави свежа проверка), или сървърът отказа входа
        // заради друг активен мач на профила (друго устройство).
        // Също: играчът е отказал „Започнал турнир“ за ТОЗИ мач — без
        // автоматичен блокиращ modal и автоматичен вход; ръчно влизане
        // остава през екрана на турнира („Продължи играта“).
        if (
          (tournamentReclaimModal.isVisible() && currentTournamentReclaimTournamentId === message.assignment.tournamentId) ||
          tournamentAutoResumeBlockedRoomId === message.assignment.roomId ||
          readDismissedTournamentJoinPromptMatchIds().has(message.assignment.matchId)
        ) {
          return
        }
        void resolveAndRouteTournamentReturn(message.assignment.tournamentId).then(() => {
          // Ако force-return НЕ е бил TRUE (нормален участник, все още преди
          // bot insertion — §"ATTENDANCE LOGIN ПРЕДИ DEADLINE"/"COUNTDOWN
          // LOGIN"), resolveAndRouteTournamentReturn само скри евентуален
          // stale modal и не route-ва (fromButtonClick е false по default) —
          // трябва отделен, безусловен normal resume тук, за да влезе играчът
          // автоматично в attendance/countdown екрана си БЕЗ бутон.
          // tournamentReclaimModal.isVisible() различава двата пътя без
          // повторно пресмятане на force-return тук. Нормален (не-silent)
          // resume — за разлика от STATE B silent attach, тук няма нужда от
          // armPendingTournamentSilentEntry watch, room_resumed вече рендира
          // правилния attendance/countdown екран directno.
          if (
            !tournamentReclaimModal.isVisible() &&
            message.assignment.reconnectToken !== null &&
            activeRoom.getActiveNonTournamentRoomInfo() === null
          ) {
            client.resumeRoom(message.assignment.roomId, message.assignment.reconnectToken)
          }
        })
        return
      }
      if (currentTournamentReclaimTournamentId === message.assignment.tournamentId) {
        currentTournamentReclaimTournamentId = null
        tournamentReclaimModal.hide()
      }
      if (message.assignment.reconnectToken !== null) {
        tournamentMatchStartPopup.setAssignment(message.assignment)
      } else {
        tournamentMatchStartPopup.clearAssignmentForRoom(message.assignment.roomId)
      }
      return
    }

    // Login/reconnect докато профилът е между кръгове, без runnable match в
    // момента (STATE A/B — виж коментара на server-side push-а в index.ts).
    if (message.type === 'tournament_active_participation') {
      void resolveAndRouteTournamentReturn(message.tournamentId)
      return
    }

    // Едно Белот участие — край на обикновен мач на участник, който продължава
    // в турнир: скрит „Преиграй“; ако турнирният му мач тече — „Започнал
    // турнир“ вместо съществуващото известие за друга игра.
    if (message.type === 'belot_match_ended_tournament_status') {
      activeRoom.setTournamentReplayBlocked(message.roomId)
      tournamentMatchStartPopup.setAssignment(null)
      otherGameTournamentPopupTarget = null
      if (message.assignment !== null && pendingTournamentEntryAfterLeave === null) {
        showTournamentJoinPrompt(message.assignment)
      }
      return
    }

    // Участието в турнира приключи (елиминиран отбор / изигран финал /
    // административна отмяна) — отворените турнирни известия се затварят.
    if (message.type === 'tournament_participation_ended') {
      if (tournamentJoinPromptTarget?.tournamentId === message.tournamentId) closeTournamentJoinPrompt()
      tournamentMatchStartPopup.clearAssignmentForTournament(message.tournamentId)
      if (otherGameTournamentPopupTarget?.tournamentId === message.tournamentId) otherGameTournamentPopupTarget = null
      if (deferredTournamentReturnId === message.tournamentId) deferredTournamentReturnId = null
      activeRoom.setTournamentReplayBlocked(null)
      if (currentTournamentReclaimTournamentId === message.tournamentId) {
        void resolveAndRouteTournamentReturn(message.tournamentId)
      }
      return
    }

    if (message.type === 'tournament_feeder_match_completed') {
      // Известието по време на друга игра сочи към вече приключилия мач.
      if (otherGameTournamentPopupTarget?.matchId === message.matchId) {
        tournamentMatchStartPopup.clearAssignmentForRoom(otherGameTournamentPopupTarget.roomId)
        otherGameTournamentPopupTarget = null
      }
      lobby.handleServerMessage(message)
      // §"CORRECT MATCH-COMPLETION HANDLING" в допълнението — КРИТИЧНА
      // поправка: match completion сам по себе си НЕ доказва elimination
      // (ако bot-controlled team-ът е спечелил, участието продължава към
      // STATE A/STATE B). Затова НИКОГА не затваряме modal-а директно тук —
      // винаги re-resolve-ваме authoritative state (fresh detail fetch);
      // resolveAndRouteTournamentReturn само тогава решава дали да затвори
      // (destination === null, т.е. team наистина елиминиран/tournament
      // приключил за профила) или да update-не modal-а към новия destination
      // (STATE A/STATE B/следващ match), без auto-route (fromButtonClick: false).
      if (currentTournamentReclaimTournamentId === message.tournamentId) {
        void resolveAndRouteTournamentReturn(message.tournamentId)
      }
      if (currentFeederWaitingState !== null) {
        currentFeederWaitingState = {
          ...currentFeederWaitingState,
          status: 'completed',
          scoreA: message.finalScoreTeamA,
          scoreB: message.finalScoreTeamB,
        }
        tournamentFeederWaitingStrip.setState(currentFeederWaitingState)
      }
      activeRoom.handleServerMessage(message)
      return
    }

    // Live feeder резултат, докато чакащият (walkover или нормално спечелил)
    // отбор е обратно в лобито и вижда tournamentFeederWaitingStrip-а (§2/§7
    // в task spec-а: "Live score update-ите се получават без refresh") —
    // без този клон съобщението стигаше само до createActiveRoomFlowController,
    // но там няма активна стая, в която да го рендира (играчът вече е напуснал
    // active-room flow-а), затова лентата никога не се обновяваше на живо.
    if (message.type === 'tournament_feeder_score_progress') {
      lobby.handleServerMessage(message)
      if (currentFeederWaitingState !== null) {
        currentFeederWaitingState = {
          ...currentFeederWaitingState,
          status: 'in_progress',
          scoreA: message.scoreTeamA,
          scoreB: message.scoreTeamB,
        }
        tournamentFeederWaitingStrip.setState(currentFeederWaitingState)
      }
      activeRoom.handleServerMessage(message)
      return
    }

    if (message.type === 'friend_acceptance_notification_read') {
      lobby.handleServerMessage(message)
      return
    }

    if (message.type === 'friend_request_accepted') {
      lobby.handleServerMessage(message)
      // Also show the live 4-second confirmation popup.
      friendRequestNotification.showAccepted({
        fromDisplayName: message.fromDisplayName,
        fromAvatarUrl: message.fromAvatarUrl,
      })
      return
    }

    if (message.type === 'private_room_created_notice') {
      // Едно Белот участие: по време на търсене на случайна маса известието
      // (с бутон „Влез“) не се показва — първо се прекратява търсенето.
      if (lobby.isSearchingMatchmaking()) return
      // Общото известие за всички игри: непозната/изключена игра → нищо.
      const game = findPrivateTableNoticeGame(message.gameId)
      if (!game) return
      privateRoomCreatedNotification.handleIncoming({
        notificationId: message.notificationId,
        game: { id: game.id, name: game.name, color: game.color, lightColor: game.lightColor },
        creatorDisplayName: message.creatorDisplayName,
        creatorAvatarUrl: message.creatorAvatarUrl,
        recipientInActiveGame: message.recipientInActiveGame,
      })
      return
    }

    if (message.type === 'tournament_economy_notice') {
      // Defense-in-depth (§"REFUND POPUP СЕ ПОКАЗВА СЛЕД LOGOUT") — ако тази
      // сесия вече няма authenticated profile (напр. logout е приключил, но
      // push-ът е бил in-flight, или е stale по каквато и да е бъдеща причина),
      // popup-ът не трябва да се показва. Известието не се губи — то си остава
      // persistent server-side (tournament_partner_left_notice_log /
      // tournament_economy_notice_log) и се доставя наново при следващия
      // login/reconnect (виж flush блока при connection setup в index.ts).
      // Authoritative fix-ът е server-side (disconnectConnectionsForSession
      // затваря stale socket-а при logout), този guard е само подсигуряване.
      if (currentAuthSession === null) {
        return
      }
      tournamentEconomyNotification.handleIncoming({
        eventId: message.eventId,
        reason: message.reason,
        amount: message.amount,
      })
      // Таксата е върната (отмяна/изключване) — евентуално отворено турнирно
      // известие за този турнир вече не важи.
      if (tournamentJoinPromptTarget?.tournamentId === message.tournamentId) closeTournamentJoinPrompt()
      tournamentMatchStartPopup.clearAssignmentForTournament(message.tournamentId)
      // Auto-release realtime update (§ "КОГАТО ЕДИНИЯТ PARTNER СЕ ОТПИШЕ") —
      // ако играчът в момента гледа точно този турнир, освежи detail-а веднага
      // (roster/team state), за да не остане phantom teammate/stale "Чакаме
      // отговор от ..." UI видим след committed auto-release. Не polling —
      // еднократен refetch, задействан от точно този authoritative push,
      // огледално на tournament_feeder_match_completed/tournament_match_assigned.
      if (message.reason === 'partner_left') {
        lobby.handleServerMessage(message)
      }
      return
    }

    if (message.type === 'coins_gifted') {
      if (currentAuthSession !== null) {
        currentAuthSession = {
          ...currentAuthSession,
          profile: {
            ...currentAuthSession.profile,
            yellowCoinsBalance: message.recipientNewBalance,
          },
        }
        syncLobbyWithAuthSession()
      }
      showCoinsGiftedPopup(message.amount, message.fromDisplayName)
      return
    }

    // Virtual item gift system (Етап 1) — ОТДЕЛЕН domain от coins_gifted
    // по-горе (директен coin transfer, вдига баланс). Item подаръкът НЕ
    // засяга получателя баланс (виж giftItemStore.sendGiftItem — само
    // sender се дебитва), затова тук няма currentAuthSession balance sync.
    if (message.type === 'gift_item_received') {
      showGiftItemReceivedPopup(message.itemName, message.imageUrl, message.fromDisplayName, message.fromProfileId ?? null)
      return
    }

    // Defense-in-depth (§3 в task spec-а: "Не изпращай resume_room към
    // приключила или чужда стая") — покрива и рядкия случай, в който
    // tournamentMatchStartPopup вече е показал stale assignment, ПРЕДИ
    // showLobby(..., leftRoomId) да е успял да го изчисти (напр. играчът
    // никога не е влизал в activeRoomState за тази стая — activeRoom.handleServerMessage
    // guard-ва с "if (!activeRoomState) return false" и никога не вижда това
    // съобщение). Идемпотентно — no-op ако popup-ът не сочи към тази стая.
    if (message.type === 'room_resume_failed') {
      // Едно Белот участие: входът в турнира е отказан, защото профилът
      // управлява друг активен мач (друго устройство) — без авто-повторения.
      if (message.message === 'Вече участвате в активна игра.') {
        tournamentAutoResumeBlockedRoomId = message.roomId
      }
      tournamentMatchStartPopup.clearAssignmentForRoom(message.roomId)
      // Silent attach failure (§ "SILENT ATTACH FAILURE / RETRY") — without
      // this, silentAttachedRoundTransitionRoomId would stay set forever for
      // this roomId (it's only ever set, never cleared, on the happy path),
      // permanently blocking attemptTournamentRoundTransitionSilentAttach's
      // guard from retrying — leaving the player stuck looking at STATE B
      // with no actual seat attachment while the server counts them absent.
      // Clearing both guards here lets the next tournament_match_assigned
      // tick (or the next tournament-detail fetch) retry cleanly.
      if (silentAttachedRoundTransitionRoomId === message.roomId) {
        silentAttachedRoundTransitionRoomId = null
        activeRoom.clearPendingTournamentSilentEntry(message.roomId)
      }
    }

    // Response to resume_room {silent:true} (STATE B, § "SILENT ATTACH") —
    // seat attachment already happened server-side, identically to
    // room_resumed, but this is intentionally NOT navigation: activeRoom's
    // armPendingTournamentSilentEntry watch (armed alongside the resumeRoom
    // call in onTournamentRoundTransitionAssignment above) picks up the
    // resulting room_snapshot stream and decides when to actually enter.
    if (message.type === 'room_attached_silent') {
      if (tournamentJoinPromptTarget?.roomId === message.roomId) closeTournamentJoinPrompt()
      tournamentMatchStartPopup.clearAssignmentForRoom(message.roomId)
      // Same as room_resumed below — silent attach also means the profile is
      // now seated in its own STATE B match, so the blocking requirement no
      // longer applies to it (see the show-condition in
      // tournament_match_assigned above).
      currentTournamentReclaimTournamentId = null
      tournamentReclaimModal.hide()
      return
    }

    if (message.type === 'room_resumed' && !activeRoom.hasActiveRoom()) {
      // Влязъл е в турнирния си мач (по който и да е път) — известието
      // „Започнал турнир“ вече не е нужно.
      if (tournamentJoinPromptTarget?.roomId === message.roomId) closeTournamentJoinPrompt()
      tournamentAutoResumeBlockedRoomId = null
      // Ако modal-ът е бил за друга стая (обикновен мач след reconnect),
      // проверката се повтаря при връщане в лобито.
      if (currentTournamentReclaimTournamentId !== null) deferredTournamentReturnId = currentTournamentReclaimTournamentId
      removeLandingOverlay()
      lobby.suspendLobbyChatForActiveRoom()
      activeRoom.enterActiveRoomFromResume(message.roomId, message.seat, 5000)
      // Reclaim/attach успешен (§"BOT SEAT RECLAIM") — играчът вече Е
      // attach-нат към собствената си стая (attendance/countdown/gameplay),
      // затова "не съм attach-нат" show-условието вече не важи; скрий
      // modal-а веднага вместо да чакаме следващия tournament_match_assigned
      // tick. currentTournamentReclaimTournamentId се nulls тук safe,
      // независимо дали изобщо е бил активен за тази стая.
      currentTournamentReclaimTournamentId = null
      tournamentReclaimModal.hide()
      tournamentMatchStartPopup.clearAssignmentForRoom(message.roomId)
      return
    }

    // Belot Spectator Mode ("Гледай", Phase 3B) — lobby.handleServerMessage
    // остава единствен owner на session/VIP bookkeeping-а (Phase 3A:
    // spectatingBelotRoomId, pending watch intent, VIP popup flow,
    // navigation-after-ended) — тук само оркестрираме activeRoom view-а
    // (отваря/обновява/затваря), mirror на room_resumed по-горе. Викаме
    // lobby.handleServerMessage ПЪРВО за всеки тип, после решаваме дали
    // activeRoom трябва да реагира.
    if (message.type === 'belot_spectate_started') {
      lobby.handleServerMessage(message)
      return
    }

    if (message.type === 'belot_spectator_snapshot') {
      lobby.handleServerMessage(message)
      // Stale guard (lobby вече проверява вътрешно, но не touch-ва
      // activeRoom само на базата на своето state) — реагираме само ако
      // ТОЗИ roomId е реално текущо watched-ата стая.
      if (lobby.getSpectatingBelotRoomId() !== message.roomId) {
        return
      }
      if (activeRoom.isSpectatorView() && activeRoom.getCurrentRoomId() === message.roomId) {
        activeRoom.applySpectatorSnapshotToActiveRoom(message)
      } else if (!activeRoom.hasActiveRoom()) {
        // §4 брифа: НЕ отваряй game screen преди първи валиден snapshot —
        // точно тук пристига той за първи път.
        removeLandingOverlay()
        lobby.suspendLobbyChatForActiveRoom()
        activeRoom.enterActiveRoomAsSpectator(message.roomId, message)
      }
      return
    }

    if (message.type === 'belot_spectate_ended' || message.type === 'belot_spectate_denied') {
      // §15/§16 брифа: lobby решава popup/info-text/navigation; activeRoom
      // само затваря своя view ако той реално е за тази стая (покрива и
      // "vip_required по време на reconnect, докато вече гледаш" случая,
      // §16 — НЕ отваря VIP popup автоматично, lobby-то вече не прави това
      // за background denial). Phase 3B.2 (D8): teardown преди lobby
      // render-а — виж finishBelotSpectatorView.
      finishBelotSpectatorView(message)
      return
    }

    // "Напусни мача и влез в турнира" (tournamentMatchStartPopup, §4 в task
    // spec-а) праща leave_active_room, после веднага resume_room за
    // турнирната стая на same WS connection — сървърът обработва двете
    // съобщения последователно, затова pending-ът тук просто изчаква
    // left_active_room потвърждение, преди да прати resume_room, вместо
    // client-side race с два fire-and-forget извиквания.
    if (message.type === 'left_active_room' && pendingTournamentEntryAfterLeave !== null) {
      const assignment = pendingTournamentEntryAfterLeave
      pendingTournamentEntryAfterLeave = null
      if (assignment.reconnectToken !== null) {
        client.resumeRoom(assignment.roomId, assignment.reconnectToken)
      }
    }

    // „Включи се в турнира“: приключилата стая е напусната -> актуалното
    // назначение (resume_room / takeover / STATE A/B).
    if (message.type === 'left_active_room' && pendingTournamentJoinAfterLeave !== null) {
      const tournamentId = pendingTournamentJoinAfterLeave
      pendingTournamentJoinAfterLeave = null
      void routeTournamentJoin(tournamentId)
    }

    // Ludo wallet realtime update — server-push authoritative balance, виж
    // task spec §"WALLET REALTIME UPDATE" + coins_gifted.recipientNewBalance
    // прецедента по-горе. Не return-ва рано (за разлика от session_in_game/
    // cross_game_commitment_blocked) — само синхронизира auth session-a,
    // после потокът продължава нормално към lobby.handleServerMessage по-долу,
    // което си върши СЪЩАТА UI логика както преди (room/match rendering).
    if (
      (message.type === 'ludo_game_started' || message.type === 'ludo_game_state') &&
      currentAuthSession !== null
    ) {
      currentAuthSession = {
        ...currentAuthSession,
        profile: { ...currentAuthSession.profile, yellowCoinsBalance: message.walletBalance },
      }
      syncLobbyWithAuthSession()
    }

    // Етап 1: грешка от друга игра (Ludo/Svara) при отворена Белот маса не
    // принадлежи на масата и не пипа нейните чакащи действия.
    if (message.type === 'error' && activeRoom.hasActiveRoom() && isOtherGameErrorForBelot(message)) {
      console.warn('[game-server] error from another game ignored at the Belot table:', message.code ?? message.requestType ?? message.message)
      requestPwaUpdateApplyAttempt('message')
      return
    }

    if (activeRoom.handleServerMessage(message)) {
      requestPwaUpdateApplyAttempt('message')
      return
    }

    // Едно Белот участие: мястото на чакаща частна маса е освободено, докато
    // сме в активна игра — лобито само забравя членството (без render).
    if (message.type === 'private_room_left' && activeRoom.hasActiveRoom()) {
      lobby.forgetPrivateRoomMembership(message.privateRoomId)
    }

    if (!activeRoom.hasActiveRoom() && !_isStandaloneDedicatedPath) {
      lobby.handleServerMessage(message)
    }
    requestPwaUpdateApplyAttempt('message')
  },
})))

const disposeViewportResizeHandler = createViewportResizeHandler(() => {
  const activeElement = document.activeElement
  const isTextInputFocused =
    activeElement instanceof HTMLInputElement ||
    activeElement instanceof HTMLTextAreaElement ||
    activeElement instanceof HTMLSelectElement ||
    activeElement instanceof HTMLElement && activeElement.isContentEditable

  if (isPhoneLayoutViewport() && isTextInputFocused) {
    return
  }

  if (activeRoom.hasActiveRoom()) {
    activeRoom.render()
    return
  }

  if (!_isStandaloneDedicatedPath) {
    lobby.render()
  }
})

window.addEventListener('beforeunload', () => {
  isPageUnloading = true
  clearReconnectTimer()
  disposeViewportResizeHandler()
  client.disconnect('page_unload')
})

const stripeReturnParams = new URLSearchParams(window.location.search)
const stripeReturnScreen = stripeReturnParams.get('screen')
const stripeReturnPayment = stripeReturnParams.get('payment')
const stripeReturnCheckoutSessionId = stripeReturnParams.get('session_id')
// Персонализация (Етап 2) — собствени return URL-и (/lobby?customization=...),
// отделни от магазина: не стартират coin/VIP/bundle lookup-ите.
const stripeReturnCustomization = stripeReturnParams.get('customization')
const isStripePaymentReturn =
  stripeReturnPayment === 'success' ||
  stripeReturnPayment === 'cancel' ||
  stripeReturnScreen === 'shop' ||
  stripeReturnCustomization === 'success' ||
  stripeReturnCustomization === 'cancel'
const offlineReloadParam = stripeReturnParams.get('offlineReload')
const recoveryReloadParam = stripeReturnParams.get('recoveryReload')

// offlineReload е умишлено само /lobby (forceOfflineLobbyReload() винаги
// генерира точно /lobby?offlineReload=...) — непроменен flow.
if (offlineReloadParam !== null && window.location.pathname === '/lobby') {
  history.replaceState(null, '', '/lobby')
}

// recoveryReload (index.html bootstrap recovery) трябва да върне
// потребителя на ТОЧНО пътя, откъдето е тръгнал (/, /lobby, /strategy...),
// не само /lobby — маха се тук, независимо от pathname, без да пипа други
// query параметри или hash.
if (recoveryReloadParam !== null) {
  const cleanedUrl = new URL(window.location.href)
  cleanedUrl.searchParams.delete('recoveryReload')
  history.replaceState(null, '', cleanedUrl.pathname + cleanedUrl.search + cleanedUrl.hash)
}

// main.ts стигна дотук изпълнимо → bootstrap-ът реално успя този път.
// Изчисти auto-retry guard-а от index.html recovery script-а, за да може
// легитимен БЪДЕЩ bootstrap проблем в същата сесия пак да получи един
// автоматичен опит, вместо направо да скача към ръчния бутон.
try {
  sessionStorage.removeItem('pika-bootstrap-recovery-auto-retry')
} catch { /* sessionStorage недостъпен — няма какво да чистим */ }

// Landing страница — показва се само в браузър и без валиден path (не в standalone режим)
// Трябва да е ПРЕДИ lobby.render() за да може syncUrlPath() да я засече
const _initialPath = window.location.pathname
const _VALID_PATHS = new Set([
  '/lobby',
  '/players',
  '/ranking',
  '/tournaments',
  '/topics',
  '/shop',
  '/games',
  '/games/ludo',
  '/games/domino',
  '/games/svara',
  '/friends',
  '/blocked',
  '/settings',
  '/chat',
  '/admin',
  '/admin/server',
  '/admin/guest-contact',
  '/admin/visitors',
  '/terms',
  '/privacy',
  '/contact',
  '/rules',
  '/strategy',
  '/learn',
  '/faq',
  '/about',
  '/fair-play',
  '/reset-password',
  '/verify-registration',
])
onLandingOverlayDismissed = () => { lobby.syncSvaraMandatoryReturn(); dominoMandatoryRef?.sync() }
if (!isStripePaymentReturn && !isRunningAsStandalone() && !_VALID_PATHS.has(_initialPath)) {
  showLandingOverlay()
}

if (_isResetPasswordPath) {
  // Читаме token от hash веднага — fragment се изчиства от address bar.
  // Token се пази само в локалната state променлива — никъде другаде.
  const _resetToken = extractAndClearResetToken()

  let _resetState: ResetPasswordScreenState = _resetToken
    ? { phase: 'form', token: _resetToken, errorText: null, submitting: false }
    : { phase: 'no-token' }

  function _renderReset(): void {
    renderResetPasswordScreen(rootElement, _resetState, {
      onGoToLogin: () => {
        window.location.assign('/lobby')
      },
      onSubmit: (token, newPassword) => {
        if (_resetState.phase !== 'form' || _resetState.submitting) return
        _resetState = { phase: 'form', token, errorText: null, submitting: true }
        _renderReset()
        void (async () => {
          const KNOWN_CODES = new Set([
            'INVALID_PASSWORD', 'INVALID_OR_EXPIRED_TOKEN', 'RATE_LIMITED', 'PASSWORD_CHANGED',
          ])
          let responseBody: { ok: boolean; code?: string; message?: string } | null = null
          try {
            const response = await fetch(`${getApiBaseUrl()}/api/auth/reset-password`, {
              method: 'POST',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token, newPassword }),
            })
            responseBody = (await response.json()) as typeof responseBody
          } catch {
            responseBody = null
          }
          const rb = responseBody as { ok: boolean; code?: string; message?: string } | null
          if (rb?.code === 'PASSWORD_CHANGED') {
            _resetState = { phase: 'success' }
          } else {
            const errorText =
              rb !== null && rb.message && KNOWN_CODES.has(rb.code ?? '')
                ? rb.message
                : 'Възникна грешка при смяната на паролата. Моля, опитайте отново.'
            _resetState = { phase: 'form', token, errorText, submitting: false }
          }
          _renderReset()
        })()
      },
    })
  }

  _renderReset()
} else if (_isVerifyRegistrationPath) {
  // Email → dedicated registration verification page (§"EMAIL → DIRECT
  // REGISTRATION VERIFICATION PAGE"). §"PUBLIC LOCATOR" — encrypted opaque
  // verificationLocator (НИКОГА raw pendingRegistrationId) пътува тук;
  // locator-ът вече е extract-нат и query-то вече е изчистено от address
  // bar-а на най-ранната точка на bootstrap-а (виж _verifyRegistrationLocator
  // const в началото на тоя файл).
  const _verifyLocator = _verifyRegistrationLocator ?? ''

  let _verifyState: RegistrationVerificationPageState = _verifyLocator
    ? { phase: 'loading' }
    : { phase: 'invalid' }

  function _renderVerify(): void {
    renderRegistrationVerificationPage(rootElement, _verifyState, {
      onCodeChange: (code) => {
        if (_verifyState.phase === 'form') {
          _verifyState = { ..._verifyState, code }
        }
      },
      onRememberMeChange: (checked) => {
        if (_verifyState.phase === 'form') {
          _verifyState = { ..._verifyState, rememberMe: checked }
        }
      },
      onGoToLogin: (prefillEmail) => {
        // Login popup prefill — best-effort, БЕЗ URL/query state (виж task
        // spec-а "НЕ съхранявай или prefill-вай password от URL/server
        // response" — тук само email-а, никога парола). Самото lobby
        // bootstrap-ва нормално след redirect-а, login modal-ът се отваря
        // explicit чрез query param, познат на съществуващия router
        // (openAuthModal-style, mirror на ?screen= конвенцията другаде в
        // тоя файл).
        const target = prefillEmail
          ? `/lobby?auth=login&email=${encodeURIComponent(prefillEmail)}`
          : '/lobby?auth=login'
        window.location.assign(target)
      },
      onGoToRegister: () => {
        window.location.assign('/lobby?auth=register')
      },
      onCancelDisplayNameChange: () => {
        if (_verifyState.phase !== 'displayName') return
        _verifyState = {
          phase: 'form',
          maskedEmail: _verifyState.maskedEmail,
          expiresAt: _verifyState.expiresAt,
          resendAvailableAtMs: _verifyState.resendAvailableAtMs,
          nowMs: Date.now(),
          code: _verifyState.code,
          rememberMe: _verifyState.rememberMe,
          errorText: null,
          submitting: false,
          resending: false,
        }
        _renderVerify()
      },
      onDisplayNameDraftChange: (displayName) => {
        if (_verifyState.phase === 'displayName') {
          _verifyState = { ..._verifyState, displayNameDraft: displayName }
        }
      },
      onSubmitDisplayName: (displayName) => {
        if (_verifyState.phase !== 'displayName' || _verifyState.submitting) return
        // PUBLIC LOCATOR модел — locator alone НЕ е достатъчен за display name
        // update. `code`-ът е СЪЩИЯТ, вече доказан верен код от последния
        // verify опит (виж onSubmitCode's DISPLAY_NAME_TAKEN branch по-долу) —
        // captured тук (синхронно, преди reassignment-а долу) и пазен само в
        // локална променлива/JS state, никога localStorage/sessionStorage/
        // URL/console. Server-ът re-verify-ва го независимо (defense-in-depth).
        const provenCode = _verifyState.code
        _verifyState = { ..._verifyState, submitting: true, errorText: null }
        _renderVerify()
        void (async () => {
          type UpdateNameResponseBody = { ok: boolean; code?: string; message?: string; maskedEmail?: string; expiresAt?: string }
          let responseBody: UpdateNameResponseBody | null = null
          let responseStatus = 0
          try {
            const response = await fetch(`${getApiBaseUrl()}/api/auth/update-pending-registration-display-name`, {
              method: 'POST',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ verificationLocator: _verifyLocator, code: provenCode, displayName }),
            })
            responseStatus = response.status
            responseBody = (await response.json()) as UpdateNameResponseBody
          } catch {
            responseBody = null
          }

          if (_verifyState.phase !== 'displayName') return

          if (responseBody?.ok) {
            _verifyState = {
              phase: 'form',
              maskedEmail: responseBody.maskedEmail ?? _verifyState.maskedEmail,
              expiresAt: responseBody.expiresAt ?? _verifyState.expiresAt,
              resendAvailableAtMs: _verifyState.resendAvailableAtMs,
              nowMs: Date.now(),
              code: _verifyState.code,
              rememberMe: _verifyState.rememberMe,
              errorText: null,
              submitting: false,
              resending: false,
            }
            _renderVerify()
            return
          }

          if (responseStatus === 410 || responseBody?.code === 'REGISTRATION_EXPIRED') {
            _verifyState = { phase: 'expired' }
            _renderVerify()
            return
          }

          const errorText = responseBody?.message ?? 'Възникна грешка. Моля, опитайте отново.'
          _verifyState = { ..._verifyState, submitting: false, errorText }
          _renderVerify()
        })()
      },
      onSubmitCode: (code) => {
        if (_verifyState.phase !== 'form' || _verifyState.submitting) return
        const rememberMe = _verifyState.rememberMe
        _verifyState = { ..._verifyState, submitting: true, errorText: null }
        _renderVerify()
        void (async () => {
          type VerifyCodeResponseBody = { ok: boolean; code?: string; message?: string; session?: unknown }
          const KNOWN_CODES = new Set(['INVALID_CODE', 'TOO_MANY_ATTEMPTS', 'DISPLAY_NAME_TAKEN', 'EMAIL_TAKEN'])
          let responseBody: VerifyCodeResponseBody | null = null
          let responseStatus = 0
          try {
            const response = await fetch(`${getApiBaseUrl()}/api/auth/verify-registration-email`, {
              method: 'POST',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              // §"REMEMBER ME" — explicit true/false ВИНАГИ, никога разчитане
              // на server default (undefined !== false на сървъра).
              body: JSON.stringify({ verificationLocator: _verifyLocator, code, rememberMe }),
            })
            responseStatus = response.status
            responseBody = (await response.json()) as VerifyCodeResponseBody
          } catch {
            responseBody = null
          }

          if (_verifyState.phase !== 'form') return

          if (responseBody?.ok && responseBody.session) {
            // Real session вече е created server-side, Set-Cookie вече е
            // приложен от browser-а (fetch credentials:'include', same-origin
            // response) — виж task spec-а "REMEMBER ME" анализа: confirmation
            // чрез follow-up /api/auth/me е по-надежден сигнал за "cookie-то
            // реално се хвана в ТОЗИ browser" от просто "response-ът е ok",
            // защото HttpOnly cookie-та не могат да се четат директно от JS
            // (напр. rare in-app-browser storage restrictions). §"DEVICE
            // BEHAVIOR" (MODEL A) — това НЕ е device distinction, само
            // session-establishment fallback: всеки browser с валиден линк +
            // верен код активира регистрацията еднакво.
            const maskedEmailForDisplay = _verifyState.maskedEmail
            let autoLoginConfirmed = false
            try {
              const meResponse = await fetch(`${getApiBaseUrl()}/api/auth/me`, {
                method: 'GET',
                credentials: 'include',
              })
              const meBody = (await meResponse.json()) as { ok: boolean; session?: unknown } | null
              autoLoginConfirmed = meResponse.ok && meBody?.ok === true && !!meBody.session
            } catch {
              autoLoginConfirmed = false
            }

            _verifyState = { phase: 'success', autoLoginConfirmed, maskedEmail: maskedEmailForDisplay }
            _renderVerify()
            if (autoLoginConfirmed) {
              window.location.assign('/lobby')
            }
            return
          }

          if (responseStatus === 410 || responseBody?.code === 'REGISTRATION_EXPIRED') {
            _verifyState = { phase: 'expired' }
            _renderVerify()
            return
          }
          if (responseBody?.code === 'REGISTRATION_INACTIVE') {
            _verifyState = { phase: 'inactive' }
            _renderVerify()
            return
          }
          if (responseStatus === 404 || responseBody?.code === 'REGISTRATION_NOT_FOUND') {
            _verifyState = { phase: 'invalid' }
            _renderVerify()
            return
          }
          if (responseBody?.code === 'DISPLAY_NAME_TAKEN') {
            // "DISPLAY_NAME_TAKEN recovery" — не dead-end, mirror на старото
            // popup поведение: inline форма за ново име, БЕЗ да разкриваме
            // raw pendingRegistrationId (продължаваме да носим само
            // _verifyLocator). `code` вече е доказан верен ТУК (verify-ят
            // мина code проверката, конфликтът е само на display_name), пазен
            // в state за update-display-name-endpoint-а по-горе.
            _verifyState = {
              phase: 'displayName',
              maskedEmail: _verifyState.maskedEmail,
              expiresAt: _verifyState.expiresAt,
              displayNameDraft: '',
              errorText: null,
              submitting: false,
              code: _verifyState.code,
              rememberMe,
              resendAvailableAtMs: _verifyState.resendAvailableAtMs,
            }
            _renderVerify()
            return
          }

          const errorText =
            responseBody !== null && responseBody.message && KNOWN_CODES.has(responseBody.code ?? '')
              ? responseBody.message
              : responseBody?.message ?? 'Възникна грешка. Моля, опитайте отново.'
          _verifyState = { ..._verifyState, submitting: false, errorText }
          _renderVerify()
        })()
      },
      // PUBLIC LOCATOR модел — locator alone вече НЕ е достатъчен за resend
      // (би rotate-нал кода без authorization proof — виж final report-а
      // "Resend" секцията). "Изпрати нов код" вече НЕ resend-ва directno —
      // transitions към email-confirmation стъпката (resendConfirmEmail
      // phase); реалният resend request се изпраща само от
      // onSubmitResendEmail по-долу, СЪС submitted email.
      onResend: () => {
        if (_verifyState.phase !== 'form' || _verifyState.resending) return
        _verifyState = {
          phase: 'resendConfirmEmail',
          maskedEmail: _verifyState.maskedEmail,
          expiresAt: _verifyState.expiresAt,
          emailDraft: '',
          errorText: null,
          submitting: false,
          code: _verifyState.code,
          rememberMe: _verifyState.rememberMe,
          resendAvailableAtMs: _verifyState.resendAvailableAtMs,
        }
        _renderVerify()
      },
      onResendEmailDraftChange: (email) => {
        if (_verifyState.phase === 'resendConfirmEmail') {
          _verifyState = { ..._verifyState, emailDraft: email }
        }
      },
      onCancelResendConfirm: () => {
        if (_verifyState.phase !== 'resendConfirmEmail') return
        _verifyState = {
          phase: 'form',
          maskedEmail: _verifyState.maskedEmail,
          expiresAt: _verifyState.expiresAt,
          resendAvailableAtMs: _verifyState.resendAvailableAtMs,
          nowMs: Date.now(),
          code: _verifyState.code,
          rememberMe: _verifyState.rememberMe,
          errorText: null,
          submitting: false,
          resending: false,
        }
        _renderVerify()
      },
      onSubmitResendEmail: (email) => {
        if (_verifyState.phase !== 'resendConfirmEmail' || _verifyState.submitting) return
        _verifyState = { ..._verifyState, submitting: true, errorText: null }
        _renderVerify()
        void (async () => {
          type ResendResponseBody = { ok: boolean; code?: string; message?: string; maskedEmail?: string; expiresAt?: string }
          let responseBody: ResendResponseBody | null = null
          try {
            const response = await fetch(`${getApiBaseUrl()}/api/auth/resend-registration-code`, {
              method: 'POST',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ verificationLocator: _verifyLocator, email }),
            })
            responseBody = (await response.json()) as ResendResponseBody
          } catch {
            responseBody = null
          }

          if (_verifyState.phase !== 'resendConfirmEmail') return

          if (!responseBody?.ok) {
            _verifyState = {
              ..._verifyState,
              submitting: false,
              errorText: responseBody?.message ?? 'Изпращането временно не е налично.',
            }
            _renderVerify()
            return
          }

          // Успешен resend -> обратно към 'form', код-полето празно (старият
          // код вече е невалиден — новият е в новия email), resend cooldown
          // рестартиран.
          _verifyState = {
            phase: 'form',
            maskedEmail: responseBody.maskedEmail ?? _verifyState.maskedEmail,
            expiresAt: responseBody.expiresAt ?? _verifyState.expiresAt,
            resendAvailableAtMs: Date.now() + 60_000,
            nowMs: Date.now(),
            code: '',
            rememberMe: _verifyState.rememberMe,
            errorText: null,
            submitting: false,
            resending: false,
          }
          _renderVerify()
        })()
      },
    })
  }

  _renderVerify()

  if (_verifyLocator) {
    void (async () => {
      type StatusResponseBody = {
        ok: boolean
        status?: 'valid' | 'expired' | 'inactive'
        maskedEmail?: string
        expiresAt?: string
        resendAvailableAtMs?: number
      }
      let statusBody: StatusResponseBody | null = null
      try {
        const response = await fetch(`${getApiBaseUrl()}/api/auth/registration-verification-status`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ verificationLocator: _verifyLocator }),
        })
        statusBody = (await response.json()) as StatusResponseBody
      } catch {
        statusBody = null
      }

      if (!statusBody?.ok) {
        _verifyState = { phase: 'invalid' }
        _renderVerify()
        return
      }

      if (statusBody.status === 'expired') {
        _verifyState = { phase: 'expired' }
        _renderVerify()
        return
      }

      if (statusBody.status === 'inactive') {
        _verifyState = { phase: 'inactive' }
        _renderVerify()
        return
      }

      _verifyState = {
        phase: 'form',
        maskedEmail: statusBody.maskedEmail ?? '',
        expiresAt: statusBody.expiresAt ?? '',
        resendAvailableAtMs: statusBody.resendAvailableAtMs ?? 0,
        nowMs: Date.now(),
        code: '',
        // §"REMEMBER ME" — same default като popup-а (checked).
        rememberMe: true,
        errorText: null,
        submitting: false,
        resending: false,
      }
      _renderVerify()
    })()
  }
} else if (isStripePaymentReturn) {
  history.replaceState(null, '', '/lobby')
  lobby.resetToLobby()
} else {
  lobby.render()
}

const visitorPageViewTracker = createVisitorPageViewTracker({
  endpointUrl: `${getApiBaseUrl()}/api/visits/page-view`,
  getViewLayout: () => isPhoneLayoutViewport() ? 'mobile' : 'desktop',
})
visitorPageViewTracker.start()

// GDPR consent banner/modal + analytics (AdSense/Meta Pixel) bootstrap —
// самостоятелен от лобито/играта, монтира се директно в document.body и
// работи на всеки екран (виж src/app/consent/consentUi.ts).
mountConsentUi()
initializeAnalytics()

// PWA — тихо автоматично обновяване. Никакъв popup/banner: onNeedRefresh
// само записва pending update-а и моли coordinator-а да прецени дали
// клиентът в момента е в безопасно състояние (виж getPwaSafetyState по-долу
// и pwaUpdateCoordinator.ts за пълния watchdog/retry lifecycle).
// S2В (флаг `pwaSafe`): смяната на контролиращия Service Worker (`controlling`) минава през ReloadGate — без флага
// `onControllerChanged` вика досегашното `window.location.reload()`. Така друг таб, приложил update-а, не презарежда
// насред игра/чернова/чакалня/глас (D10), а презареждането се отлага до чист момент.
initPwa((applyFn) => {
  setPendingPwaUpdate(applyFn)
  requestPwaUpdateApplyAttempt()
}, {
  onControllerChanged: () => pwaReload.onControllerChanged(),
})

// S2В: недостъпен JS chunk (стар build след deploy/rollback). Не се вика preventDefault() — собствените обработчици на
// функциите (напр. „Презареди страницата“ на публичните страници) продължават да получават грешката. Без флага — нищо.
window.addEventListener('vite:preloadError', () => {
  pwaReload.onChunkFailure()
})

function getPwaSafetyState(): PwaUpdateSafetyState {
  const pwaSnapshot = lobby.getPwaUpdateSafetySnapshot()
  return {
    bootstrapComplete: pwaBootstrapAuthSessionLoaded && pwaBootstrapGuestStatusLoaded && pwaBootstrapServerStateResolved,
    hasActiveRoom: activeRoom.hasActiveRoom(),
    isSearching: pwaSnapshot.isSearching,
    hasPrivateRoomInvite: pwaSnapshot.hasPrivateRoomInvite,
    hasQueuedPrivateRoomInvites: pwaSnapshot.hasQueuedPrivateRoomInvites,
    isInPrivateRoomsScreen: pwaSnapshot.isInPrivateRoomsScreen,
    isConnected: pwaSnapshot.isConnected,
    isReconnecting: pwaIsReconnectingActiveRoom,
    hasActiveLudoMatch: pwaSnapshot.hasActiveLudoMatch,
    hasActiveSvaraMatch: pwaSnapshot.hasActiveSvaraMatch,
    // Чакалнята не е екранът „Частни маси“ — без тези две проверки тихото
    // обновяване презарежда играч в гласова чакалня при всяко съобщение.
    hasPrivateRoomMembership: lobby.getMyPrivateRoom() !== null,
    hasActiveVoice: voiceController !== null && isInVoice(voiceController.getSnapshot()),
    // S2В: неизпратена чернова / фокусиран composer — само при включен `pwaSafe` (иначе точно досегашното).
    hasDirtyInput: netRecovery.flags.isEnabled('pwaSafe') && (lobby.hasUnsentDraft() || isEditableTextFocused(document)),
  }
}

/**
 * Опит за прилагане на чакащия PWA update. 'event' — значимо събитие (нов update, край на зареждането, връщане в страницата,
 * възстановена връзка, край на мач). 'message' — произволно WS съобщение: при включен `pwaSafe` координаторът го пропуска,
 * докато нищо от решаващото безопасността състояние не се е променило (D10: досега ВСЯКО съобщение караше нова преценка).
 * Без чакащ update — нищо. Без флага — точно досегашното (всеки опит стига до координатора).
 */
function requestPwaUpdateApplyAttempt(trigger: 'event' | 'message' = 'event'): void {
  if (netRecovery.flags.isEnabled('pwaSafe') && !shouldAttemptPwaApply(trigger, getPwaSafetyState(), Date.now())) return
  void tryApplyPendingPwaUpdate(getPwaSafetyState, CURRENT_BUILD_ID)
}

// Явна проверка за нова версия при връщане в сайта — не прилага/reload-ва,
// само моли browser-а да провери /sw.js за промяна (throttled в pwa.ts).
// Ако вече има pending update, опитваме apply веднага след проверката —
// coordinator-ът пак ще прецени safety, така че е безопасно по време на игра.
function requestPwaUpdateCheckAndRetryApply(): void {
  requestPwaUpdateCheck()
  requestPwaUpdateApplyAttempt()
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    requestPwaUpdateCheckAndRetryApply()
    pwaReload.onSafeMomentHint() // S2В: пропуснато/изместено отложено обновяване се подава наново (само при флаг)
    void attemptPendingChatRefresh()
  } else if (netRecovery.flags.isEnabled('pwaSafe')) {
    // S2В: скритата страница е чист момент — чакащият update се прилага, без да се чака следващо съобщение/връщане.
    requestPwaUpdateApplyAttempt()
    pwaReload.onSafeMomentHint()
  }
})

window.addEventListener('pageshow', () => {
  requestPwaUpdateCheckAndRetryApply()
  pwaReload.onSafeMomentHint()
  void attemptPendingChatRefresh()
})

window.addEventListener('focus', () => {
  void attemptPendingChatRefresh()
})

void loadPublicSettings()
void loadAuthSession().then(() => {
  if (IS_NATIVE_APP && currentAuthSession !== null) void recoverNativePlayPurchases()
  if (!_isStandaloneDedicatedPath) {
    lobby.navigateInitialPath()
  }
  if (stripeReturnPayment === 'success') {
    void handleStripePaymentSuccessReturn(stripeReturnCheckoutSessionId)
  }
  // Персонализация: попъп с резултата (проверен на сървъра). Чакащата поръчка
  // се помни при забавен webhook и се проверява пак при следващо зареждане;
  // вече показан резултат не се показва повторно.
  if (stripeReturnCustomization === 'success' && stripeReturnCheckoutSessionId) {
    rememberPendingProfileCustomizationCheckout(stripeReturnCheckoutSessionId)
    if (!wasProfileCustomizationResultShown(stripeReturnCheckoutSessionId)) openProfileCustomizationPurchasePopup(stripeReturnCheckoutSessionId)
  } else if (stripeReturnCustomization === 'cancel') {
    openProfileCustomizationPurchasePopup(null)
  } else if (currentAuthSession !== null) {
    const pendingCheckout = getPendingProfileCustomizationCheckout()
    if (pendingCheckout !== null) openProfileCustomizationPurchasePopup(pendingCheckout)
  }
  pwaBootstrapAuthSessionLoaded = true
  requestPwaUpdateApplyAttempt()
})

// Гарантира, че belot_guest_id cookie-то съществува преди WebSocket handshake-а,
// защото сървърът чете guest identity само от cookie-тата на connection request-а.
void loadGuestTrialStatus().finally(() => {
  pwaBootstrapGuestStatusLoaded = true
  requestPwaUpdateApplyAttempt()
  client.connect()
  connectionSupervisor?.noteBootConnectStarted() // S2Б: watchdog за висящо първоначално свързване (само при латчнати флагове)
})

// Offline overlay и компактна лента за възстановяване на връзката.
//
// Лоби контекст (лоби/чакалня, след поне едно свързване): кратко прекъсване
// на WS показва само компактната лента; целият екран — след 15 s продължаващо
// прекъсване (createLobbySoftReconnect). Активна игра, Svara, зрители и
// самостоятелните страници — досегашното поведение (целият екран веднага,
// reload при възстановяване), с коректно класифициран текст.
//
// Класификация: само navigator.onLine === false -> „Няма връзка с интернет“.
// Неуспешен /health (вкл. мрежова грешка) НЕ доказва липса на интернет ->
// „Връзката със сървъра е прекъсната“.
;(function initOfflineOverlay() {
  let overlayEl: HTMLElement | null = null
  let bannerEl: HTMLElement | null = null
  let networkMonitorInFlight = false
  let consecutiveNetworkFailures = 0
  let healthTimerId: number | null = null
  /** Номер на текущата health заявка — закъснял отговор от по-стара се игнорира. */
  let healthRequestSeq = 0
  // Логото на светлия телефонен вариант — заредено предварително, докато
  // има връзка, и преизползвано, за да се показва и без интернет.
  const OFFLINE_LIGHT_LOGO_URL = '/assets/lobby-mobile/logo-pika-text.webp'
  const offlineLightLogo = new Image(168, 56)
  offlineLightLogo.alt = 'Pika.bg'
  offlineLightLogo.style.cssText = 'width:168px;height:56px;display:block;object-fit:contain;'
  if (isPhoneLayoutViewport()) offlineLightLogo.src = OFFLINE_LIGHT_LOGO_URL

  const OFFLINE_SCREEN_TITLES = {
    internet: 'Няма връзка с интернет',
    server: 'Връзката със сървъра е прекъсната',
  } as const
  const OFFLINE_SCREEN_TEXT = 'Опитваме се да възстановим връзката автоматично.'
  const RECOVERING_BANNER_TEXT = 'Връзката със сървъра се възстановява…'

  function updateOfflineOverlayText(): void {
    if (overlayEl === null) return
    const kind = classifyOfflineScreen(navigator.onLine)
    const title = overlayEl.querySelector<HTMLElement>('[data-offline-title="1"]')
    if (title !== null && title.textContent !== OFFLINE_SCREEN_TITLES[kind]) title.textContent = OFFLINE_SCREEN_TITLES[kind]
    overlayEl.setAttribute('data-offline-screen', kind)
  }

  /** Само визуализацията на целия екран (без флагове за презареждане). */
  function renderOfflineOverlayElement(): void {
    if (overlayEl) {
      updateOfflineOverlayText()
      return
    }
    const el = document.createElement('div')
    el.setAttribute('data-offline-overlay', '1')
    el.setAttribute('role', 'alert')
    if (isPhoneLayoutViewport()) {
      // Телефон (гости и регистрирани): светлият вид на новото мобилно лоби.
      // Текстът, бутонът и handler-ът са същите като при тъмния вариант.
      el.style.cssText = [
        'position:fixed;inset:0;z-index:99998;',
        `background:${MOBILE_LIGHT_PAGE_BACKGROUND};`,
        'color:#17233C;',
        "font-family:system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;",
        'display:flex;flex-direction:column;align-items:center;justify-content:center;',
        'padding:24px;text-align:center;box-sizing:border-box;',
      ].join('')
      el.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;gap:14px;width:100%;max-width:320px;">
          <div data-offline-logo-slot="1" style="margin-bottom:10px;"></div>
          <h1 data-offline-title="1" style="font-size:22px;font-weight:800;margin:0;color:#17233C;"></h1>
          <p data-offline-text="1" style="font-size:15px;font-weight:500;color:#667085;line-height:1.5;margin:0;">${OFFLINE_SCREEN_TEXT}</p>
          <button id="offline-retry-btn" class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" style="
            margin-top:10px;width:100%;max-width:260px;height:48px;padding:0 28px;border:0;border-radius:8px;
            color:#FFFFFF;font-family:inherit;font-size:15px;font-weight:800;cursor:pointer;
          ">Опитай отново</button>
        </div>
      `
      if (!offlineLightLogo.src) offlineLightLogo.src = OFFLINE_LIGHT_LOGO_URL
      el.querySelector('[data-offline-logo-slot="1"]')?.appendChild(offlineLightLogo)
    } else {
      el.style.cssText = [
        'position:fixed;inset:0;z-index:99998;',
        'background:#0a0a0a;',
        'color:#f8fafc;',
        'font-family:system-ui,-apple-system,sans-serif;',
        'display:flex;flex-direction:column;align-items:center;justify-content:center;',
        'gap:20px;padding:24px;text-align:center;',
      ].join('')
      el.innerHTML = `
        <div style="font-size:64px;line-height:1;opacity:0.6;">📡</div>
        <h1 data-offline-title="1" style="font-size:22px;font-weight:900;margin:0;"></h1>
        <p data-offline-text="1" style="font-size:15px;font-weight:600;color:rgba(255,255,255,0.54);max-width:300px;line-height:1.5;margin:0;">${OFFLINE_SCREEN_TEXT}</p>
        <button id="offline-retry-btn" style="
          margin-top:8px;height:48px;padding:0 28px;border:0;border-radius:10px;
          background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);
          color:#080808;font-size:15px;font-weight:900;cursor:pointer;
        ">Опитай отново</button>
      `
    }
    el.querySelector('#offline-retry-btn')?.addEventListener('click', () => hardReload('retry'))
    document.body.appendChild(el)
    overlayEl = el
    updateOfflineOverlayText()
    updateFirstConnectOverlayAction()
  }

  /**
   * Бутонът на екрана: „Презареди страницата“ при (а) S1В-3 — ≥2 неуспешни изрични опита в цикъл на първоначално свързване или
   * (б) S2А — политиката не позволи автоматичния reload (данни в риск / друг таб / loop guard). Иначе — „Опитай отново“.
   */
  function updateFirstConnectOverlayAction(): void {
    if (overlayEl === null) return
    const offered = firstConnectRef?.isReloadOffered() === true || reloadConfirmOffered
    const button = overlayEl.querySelector<HTMLElement>('#offline-retry-btn')
    if (button) {
      const label = offered ? 'Презареди страницата' : 'Опитай отново'
      if (button.textContent !== label) button.textContent = label
    }
    // S2А: при спрян автоматичен reload — текстът твърди „запазено“ само при потвърден запис (прочетен обратно).
    const text = overlayEl.querySelector<HTMLElement>('[data-offline-text="1"]')
    if (text) {
      const wanted = reloadConfirmOffered ? describeReloadHeld(reloadOfferDraft) : OFFLINE_SCREEN_TEXT
      if (text.textContent !== wanted) text.textContent = wanted
    }
  }
  syncFirstConnectOverlayAction = updateFirstConnectOverlayAction

  // Досегашният път (активна игра, Svara, зрители, самостоятелни страници).
  function showOfflineOverlay(): void {
    // S1Б: в мач на „Човече“ при `ludoCtx` никога не се показва блокиращ екран / не се вдига reload (лентата е неблокираща).
    if (isLudoRecoveryContext()) return
    if (isSvaraReconnectContext() && !lobby.hasPendingSvaraReconnect()) lobby.beginSvaraReconnect()
    // Phase 3B.2 (D2): активна Belot spectator сесия НЕ насрочва forced
    // lobby reload — възстановява се чрез socket reconnect + re-watch.
    // S1В-3: в латчнат цикъл на първоначално свързване reload флагът не се вдига (екранът остава, възстановяването е без reload);
    // цикълът започва още тук, ако екранът излиза ПРЕДИ първото затваряне (офлайн при boot, /health още преди сокета).
    const firstConnectNoReload = engageFirstConnect('offline_screen')
    if (shouldOfflineRecoveryForceLobbyReload(isBelotSpectatorSessionActive(), isSvaraReconnectContext(), false, isDominoRecoveryContext()) && !firstConnectNoReload) {
      shouldReloadLobbyOnReconnect = true
    }
    renderOfflineOverlayElement()
  }

  showOfflineConnectionOverlay = showOfflineOverlay

  function hideOfflineOverlay(): void {
    overlayEl?.remove()
    overlayEl = null
    // S2А: екранът за прекъсване се маха (връзката е възстановена по друг път) → отложеният reload вече не е актуален.
    reloadReasonEpoch += 1
    clearReloadOffer()
  }

  /** S2А: само визуалното махане на екрана и пилюлата (неблокиращата лента ги замества) — без епоха и без отмяна на предложението. */
  removeConnectionRecoveryElements = () => {
    overlayEl?.remove()
    overlayEl = null
    bannerEl?.remove()
    bannerEl = null
  }

  hideOfflineConnectionOverlay = hideOfflineOverlay

  function showRecoveringBanner(): void {
    if (bannerEl !== null) return
    const light = isPhoneLayoutViewport()
    const el = document.createElement('div')
    el.setAttribute('data-connection-recovering-banner', '1')
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
    el.style.cssText = [
      'position:fixed;left:50%;top:calc(10px + env(safe-area-inset-top, 0px));transform:translateX(-50%);',
      'z-index:99990;pointer-events:none;box-sizing:border-box;max-width:calc(100vw - 24px);',
      'display:flex;align-items:center;gap:8px;padding:8px 14px;border-radius:999px;',
      'font-size:13px;font-weight:700;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;',
      light
        ? `font-family:${MOBILE_LIGHT_FONT_FAMILY};background:#FFFFFF;color:#17233C;border:1px solid #E4E7EC;box-shadow:0 8px 24px rgba(16,24,40,0.14);`
        : 'font-family:system-ui,-apple-system,sans-serif;background:rgba(20,20,24,0.94);color:#F8FAFC;border:1px solid rgba(212,165,32,0.55);box-shadow:0 8px 24px rgba(0,0,0,0.45);',
    ].join('')
    el.innerHTML = `
      <style>@keyframes pikaConnPulse { 0%,100% { opacity:0.35; } 50% { opacity:1; } }</style>
      <span aria-hidden="true" style="width:8px;height:8px;flex:0 0 auto;border-radius:50%;background:${light ? '#7950E8' : '#F4C432'};animation:pikaConnPulse 1.2s ease-in-out infinite;"></span>
      <span>${RECOVERING_BANNER_TEXT}</span>
    `
    document.body.appendChild(el)
    bannerEl = el
  }

  function hideRecoveringBanner(): void {
    bannerEl?.remove()
    bannerEl = null
  }

  showConnectionRecoveringUi = showRecoveringBanner
  showConnectionLostFullScreen = () => {
    renderOfflineOverlayElement()
  }
  hideConnectionRecoveryUi = () => {
    hideRecoveringBanner()
    hideOfflineOverlay()
  }

  // ─── /health монитор ──────────────────────────────────────────────────
  // Един setTimeout цикъл (никога две заявки едновременно): 30 s при отворен
  // WS, 3 s при прекъснат. Заявката се прекъсва след HEALTH_REQUEST_TIMEOUT_MS.
  // Смяна на състоянието на WS прави по-старите резултати невалидни.
  function scheduleHealthCheck(delayMs: number): void {
    if (healthTimerId !== null) window.clearTimeout(healthTimerId)
    const scheduledAt = Date.now()
    healthTimerId = window.setTimeout(() => {
      healthTimerId = null
      // S2Б: закъснение на ВЕЧЕ СЪЩЕСТВУВАЩ таймер (>max(5 s, 2×срок)) е сигнал за събуждане след сън — без нов таймер.
      connectionSupervisor?.noteTimerFired('health', scheduledAt, delayMs)
      void checkNetworkHealth()
    }, delayMs)
  }

  notifyHealthMonitorSocketState = () => {
    healthRequestSeq += 1
    consecutiveNetworkFailures = 0
    if (networkMonitorInFlight) return // завършващата заявка насрочва следващата
    scheduleHealthCheck(getHealthPollDelayMs(client.isConnected()))
  }

  function handleHealthResult(ok: boolean): void {
    if (ok) {
      consecutiveNetworkFailures = 0
      if (isLudoRecoveryContext()) {
        // S1Б: мрежата е достъпна — никакъв reload; ако сокетът е затворен, свързването е насрочено (backoff с jitter).
        if (!client.isConnected()) scheduleServerReconnect()
        return
      }
      // S1В-3: първоначално свързване (латчнат цикъл) — мрежата е достъпна, но reload не е нужен (нова страница няма какво да
      // освежава): само свързване (насрочено с backoff); екранът се маха при отваряне на сокета.
      if (firstConnectRef?.isCycleActive() === true) {
        // Преди първия опит за свързване (епоха 0) boot сам ще свърже; иначе — насрочено свързване (backoff с jitter).
        if (!client.isConnected() && client.getConnectionInfo().epoch > 0) scheduleServerReconnect()
        return
      }
      // Тихото възстановяване управлява собствения си UI.
      if (overlayEl === null || lobbySoftReconnect.isOutageActive()) return
      if (shouldReloadLobbyOnReconnect) {
        forceOfflineLobbyReload('health')
      } else if (isSvaraReconnectContext()) {
        // OPEN не доказва жива връзка: проверката за жива връзка изоставя
        // полуотворения socket (ping → 5 s без отговор), после ново свързване.
        if (client.isConnected()) {
          svaraLivenessMonitor.check()
          lobby.requestSvaraTablesList()
        } else scheduleServerReconnect()
      } else if (!shouldOfflineRecoveryForceLobbyReload(isBelotSpectatorSessionActive(), isSvaraReconnectContext(), false, isDominoRecoveryContext())) {
        // Spectator: мрежата е обратно — само махни overlay-я; socket
        // reconnect-ът re-watch-ва същата маса.
        hideOfflineOverlay()
      }
      return
    }

    consecutiveNetworkFailures += 1
    if (consecutiveNetworkFailures < 2) return
    if (isLudoRecoveryContext()) {
      // S1Б: без блокиращ екран/reload. Скорошно съобщение по WS доказва жива връзка; дълго мълчание → изоставяне (мъртъв сокет).
      if (client.isConnected() && (client.getMsSinceLastServerMessage() ?? 0) >= LIVENESS_IDLE_BEFORE_PING_MS + LIVENESS_PONG_TIMEOUT_MS) {
        abandonLudoSocket('health_unreachable')
      }
      return
    }
    if (isLobbySoftReconnectEligible() || lobbySoftReconnect.isOutageActive() || getActiveRoomSoftReconnectCandidate() !== null) {
      // Сървърът не отговаря, а WS изглежда отворен (полуотворена връзка) ->
      // изоставя се и минава по тихия път (лента; цял екран след 15 s).
      // S2Б (флаг `supervisor`, лоби): временно неуспешна /health проверка НЕ прекъсва здрава връзка — първо ping със срок 3 s;
      // изоставяне само ако няма никакъв отговор. Без флага (и за Белот) — досегашното.
      if (client.isConnected() && connectionSupervisor?.probe('health_unreachable') !== true) client.abandonUnresponsiveSocket('health_unreachable')
      return
    }
    // Свара: /health не отговаря, а WS е OPEN. Скорошно съобщение по WS доказва
    // жива връзка (/health сам не е доказателство) → само проверка с ping, без
    // екран и без смяна на здрава връзка (иначе — цикъл на всеки 30 s). Мълчал
    // по-дълго от прага на проверката за жива връзка → изоставя се (пътят на Свара).
    if (isSvaraReconnectContext() && client.isConnected()) {
      const idleMs = client.getMsSinceLastServerMessage() ?? 0
      if (idleMs < LIVENESS_IDLE_BEFORE_PING_MS + LIVENESS_PONG_TIMEOUT_MS) {
        svaraLivenessMonitor.check()
        return
      }
      if (abandonSvaraSocket('health_unreachable')) return
    }
    showOfflineOverlay()
  }

  async function checkNetworkHealth(): Promise<void> {
    if (networkMonitorInFlight || offlineLobbyReloadScheduled || isPageUnloading) return
    networkMonitorInFlight = true
    const requestSeq = ++healthRequestSeq
    const abortController = typeof AbortController === 'undefined' ? null : new AbortController()
    const timeoutId = window.setTimeout(() => abortController?.abort(), HEALTH_REQUEST_TIMEOUT_MS)
    let ok = false
    try {
      const response = await fetch(`${getApiBaseUrl()}/health`, {
        method: 'GET',
        cache: 'no-store',
        signal: abortController?.signal,
      })
      ok = response.ok
    } catch {
      ok = false
    } finally {
      window.clearTimeout(timeoutId)
      networkMonitorInFlight = false
    }
    if (offlineLobbyReloadScheduled || isPageUnloading) return
    if (requestSeq === healthRequestSeq) handleHealthResult(ok)
    scheduleHealthCheck(getHealthPollDelayMs(client.isConnected()))
  }

  function hardReload(via: OfflineReloadVia): void {
    if (via === 'retry') netRecovery.onRetryClick()
    // S2А: политиката спря автоматичния reload и бутонът вече е „Презареди страницата“ → кликът е изричното потвърждение
    // (`user_confirmed`; не е досегашният автоматичен `retry`) — не се спира от dirty, loop guard или lease.
    if (via === 'retry' && reloadConfirmOffered) {
      forceOfflineLobbyReload('user_confirmed')
      return
    }
    // S1В-3 (firstConnectNoReload): „Опитай отново“ при първоначално свързване е изричен опит (TransportControl), не reload;
    // след ≥2 неуспешни — „Презареди страницата“ през ReloadGate (вътре в модула).
    if (via === 'retry' && firstConnectRef?.isCycleActive() === true) {
      firstConnectRef.retryClick()
      return
    }
    // S1В-2 (lobbySoftRetry): „Опитай отново“ в лоби цикъл е изрично свързване, не reload.
    if (via === 'retry' && lobbyRecoveryRef?.isBarMode() === true) {
      lobbyRecoveryRef.retryClick()
      return
    }
    if (isSvaraReconnectContext()) {
      if (!lobby.hasPendingSvaraReconnect()) lobby.beginSvaraReconnect()
      shouldReloadLobbyOnReconnect = false
      // Retry a real transport, then revalidate membership via connected.
      // Never re-submit a game command or infer that the old seat still exists.
      client.disconnect()
      scheduleServerReconnect()
      return
    }
    forceOfflineLobbyReload(via)
    // Изчисти navigation кеша на SW за да се вземе свеж index.html от мрежата
  }

  // 'offline': в лоби контекст — тихият път (лента; цял екран след 15 s);
  // иначе досегашният цял екран.
  function handleBrowserOffline(): void {
    if (isLudoRecoveryContext()) {
      // S1Б: при 'offline' сокетът най-често е мъртъв, но остава OPEN → изоставя се сега (пътят `ludo-reconnect`).
      if (client.isConnected()) abandonLudoSocket('browser_offline')
      return
    }
    if (lobbySoftReconnect.isOutageActive()) {
      updateOfflineOverlayText()
      return
    }
    if ((isLobbySoftReconnectEligible() || getActiveRoomSoftReconnectCandidate() !== null) && client.isConnected()) {
      client.abandonUnresponsiveSocket('browser_offline')
      return
    }
    // Свара: при 'offline' socket-ът най-често е вече мъртъв, но остава OPEN →
    // изоставя се сега (пътят на Свара), иначе при 'online' би се чакало по него.
    if (abandonSvaraSocket('browser_offline')) return
    showOfflineOverlay()
  }

  // Автоматично възстановяване при 'online' — за активна spectator сесия без
  // reload (state-ът е ephemeral). Svara чака сървърно потвърждение; лоби
  // контекстът с тихо възстановяване — нов опит веднага, без reload; за
  // останалите екрани explicit "Опитай отново" остава hard reload.
  function handleBrowserOnline(): void {
    // S2Б: при собственик supervisor опитите са ЕДИН график (с разпръскване срещу бури) — тук няма директно свързване.
    const supervised = connectionSupervisor?.isOwner() === true
    if (isLudoRecoveryContext()) {
      // S1Б: смяна на мрежа — без reload. Затворен/висящ сокет → single-flight свързване (отменя и висящ CONNECTING);
      // OPEN сокет → проверка за жива връзка (само при `ludoLiveness`).
      if (client.isConnected()) ludoLivenessMonitor.check()
      else if (!supervised) netRecovery.transport.reconnectNow('online')
      return
    }
    // S1В-3: първоначално свързване (латчнат цикъл или още непрочетен сигнал преди първото затваряне) — без reload;
    // единичен опит през TransportControl (отменя висящ CONNECTING).
    if (engageFirstConnect('online')) {
      updateOfflineOverlayText()
      // Преди първия опит за свързване (епоха 0) boot сам ще свърже — след гост cookie (не се изпреварва от `online`).
      if (client.getConnectionInfo().epoch > 0) firstConnectRef?.onBrowserOnline()
      return
    }
    const outageContext = lobbySoftReconnect.getOutageContext()
    if (outageContext === 'lobby' && lobbyRecoveryRef?.isCycleActive() === true) {
      // S1В-2: single-flight през TransportControl (отменя висящ backoff/CONNECTING); OPEN сокет → синхронизацията тече.
      updateOfflineOverlayText()
      if (!client.isConnected() && !supervised) netRecovery.transport.reconnectNow('online')
      return
    }
    if (outageContext !== null) {
      updateOfflineOverlayText()
      if (supervised) return // S2Б: графикът е на supervisor-а (online → разпръснат опит)
      // Етап 3: в активна стая незабавно свързване само веднъж на прекъсване.
      const decision = decideBrowserOnlineReconnect({ outageContext, socketConnected: client.isConnected(), fastReconnectUsed: onlineFastReconnectUsed })
      if (decision === 'connect_now') {
        if (outageContext === 'active_room') onlineFastReconnectUsed = true
        clearReconnectTimer()
        client.connect()
      } else if (decision === 'keep_backoff') {
        scheduleServerReconnect() // no-op, ако вече има насрочено свързване
      }
      return
    }
    if (overlayEl === null && isLobbySoftReconnectEligible()) return
    if (isSvaraReconnectContext()) {
      if (!lobby.hasPendingSvaraReconnect()) lobby.beginSvaraReconnect()
      if (client.isConnected()) {
        // OPEN не доказва жива връзка (виж handleHealthResult).
        svaraLivenessMonitor.check()
        lobby.requestSvaraTablesList()
      } else if (!supervised) {
        // Мрежата е обратно — свързване веднага (насрочените опити са без ефект след това).
        // S2Б (`svaraCtx`): при собственик supervisor опитът е негов (online → разпръснат опит, отменя и висящ CONNECTING).
        clearReconnectTimer()
        client.connect()
      }
      return
    }
    if (!shouldOfflineRecoveryForceLobbyReload(isBelotSpectatorSessionActive())) {
      hideOfflineOverlay()
      return
    }
    hardReload('online')
  }

  if (!navigator.onLine) showOfflineOverlay()
  window.addEventListener('offline', handleBrowserOffline)
  window.addEventListener('online', handleBrowserOnline)
  scheduleHealthCheck(getHealthPollDelayMs(false))
})()
// ─── Гласов чат (Етап 3) — минимална техническа интеграция ─────────────────
// Само контекст и транспорт; визуалният интерфейс е за Етапи 4/5. Тук е
// само минималният посредник (voiceFacade) — controller-ът и livekit-client
// са в lazy chunk assets/voice-* и се зареждат при изрично включване.

// Етап H3: заявка за панела „Диагностика на звука“ (измерване на телефони) —
// ?voicediag=1 се запомня за таба (sessionStorage) преди рутерът да промени
// адреса; ?voicediag=0 я премахва. При prerender (Chrome адресна лента) се
// записва повторно при активирането — иначе записът се губи. Заявката сама НЕ
// дава достъп: панелът е само за пълен администратор (diagnosticsAccess по-долу,
// проверява се постоянно).
installVoiceDiagnosticsRequest()

function createAppVoiceController(): VoiceController {
  const controller = createLazyVoiceController({
    sendPresence: (message) => client.sendVoicePresence(message),
    // HTTPS транспортът (token/speak-access) е в lazy runtime-а.
    apiBaseUrl: getApiBaseUrl,
    // Етап H3: панелът и тестовото превключване — само пълен администратор (текущата сесия).
    diagnosticsAccess: () => ({ fullAdmin: currentAuthSession?.account.role === 'admin', profileId: currentAuthSession?.profile.profileId ?? null }),
  })
  window.addEventListener('pageshow', (event) => controller.onPageShow(event.persisted))
  window.addEventListener('pagehide', () => controller.onPageHide())
  if (import.meta.env.DEV) {
    // Само за ръчно тестване в dev (без токени в snapshot-а).
    ;(window as unknown as { __pikaVoice?: VoiceController }).__pikaVoice = controller
  }
  return controller
}

/** Контекстът на гласа — само от авторитетните snapshot-и на клиента; евтино, без DOM. */
function resolveVoiceContext(): VoiceContext {
  const selfProfileId = currentAuthSession?.profile.profileId ?? null
  if (selfProfileId === null || lobby === undefined || activeRoom === undefined) return { kind: 'none' }
  if (activeRoom.hasActiveRoom()) {
    if (activeRoom.isSpectatorView()) return { kind: 'none' }
    const snapshot = voiceRoomSnapshot
    const currentRoomId = activeRoom.getCurrentRoomId()
    // Чакалня -> игра: стаята е отворена (private_room_full), а първият ѝ
    // room_snapshot още не е пристигнал. Членството в СЪЩАТА гласова маса е
    // запазено (сървърът я премества в играта) — гласът продължава, вместо
    // временно „none“ да прекрати LiveKit сесията. Важи само за тази стая и
    // само до първия ѝ snapshot (той е авторитетен: друга маса или без глас ->
    // обичайното прекратяване).
    if (
      voiceGameStartTransition !== null &&
      voiceGameStartTransition.roomId === currentRoomId &&
      voiceGameStartTransition.selfProfileId === selfProfileId &&
      (snapshot === null || snapshot.roomId !== currentRoomId)
    ) {
      return {
        kind: 'table',
        voiceTableId: voiceGameStartTransition.voiceTableId,
        screen: 'game',
        selfProfileId,
        seats: voiceGameStartTransition.seats,
      }
    }
    // Активна стая без своя snapshot (напр. след повторно свързване): членството
    // още не е потвърдено -> гласовата връзка се затваря, намерението чака
    // авторитетния snapshot (без таймер и без заявки).
    if (snapshot === null || snapshot.roomId !== currentRoomId) return { kind: 'none', awaitingSnapshot: true }
    if (snapshot.voiceTableId === null || snapshot.yourSeat === null) {
      return { kind: 'none' }
    }
    return {
      kind: 'table',
      voiceTableId: snapshot.voiceTableId,
      screen: 'game',
      selfProfileId,
      seats: snapshot.seats.map((seat) => ({ profileId: seat.profileId, isBot: seat.isBot })),
    }
  }
  // Етап 6: „Свара“ — същата гласова маса в чакалнята и в мача (един id).
  // Сървърът праща voiceTableId само на активен/„Липсва“ участник: отпаднал,
  // излязъл или зрител → без контекст (гласът се затваря).
  const svaraTable = lobby.getSvaraMyTable()
  if (svaraTable !== null && svaraTable.voiceTableId && (svaraTable.phase === 'lobby' || svaraTable.phase === 'in-progress')) {
    return {
      kind: 'table',
      voiceTableId: svaraTable.voiceTableId,
      // Чакалня само докато масата е отворена; в списъка „Чакащи“ (без напускане на масата) — като „Изчакай в лоби“ в Белот.
      screen: svaraTable.phase !== 'lobby' ? 'game' : lobby.isSvaraOwnTableOpen() ? 'waiting' : 'off_table',
      selfProfileId,
      seats: svaraTable.players.map((player) => ({ profileId: player.isBot ? null : player.playerId, isBot: player.isBot === true })),
    }
  }
  // Етап 7: „Човече“ — същата гласова маса в чакалнята и в мача. Сървърът праща
  // voiceTableId само на седнал/активен участник: напуснал, премахнат или
  // зрител → без контекст (гласът се затваря). Започнал мач → винаги 'game'
  // (екранът на играта е над всичко; без прекъсване, докато се зарежда).
  // Етап 7А/7В: „Домино“ — същата гласова маса в чакалнята и в мача (един id, без прекъсване при старта). Чакалня само докато е отворена; в списъка „Чакащи“ — 'off_table'; започнал мач → винаги 'game'.
  if (dominoVoice !== null) {
    return {
      kind: 'table',
      voiceTableId: dominoVoice.voiceTableId,
      screen: dominoVoice.phase === 'match' ? 'game' : lobby.getCurrentScreen() === 'domino-lobby' && lobby.isDominoOwnRoomOpen() ? 'waiting' : 'off_table',
      selfProfileId,
      seats: dominoVoice.seats.map((seat) => ({ profileId: seat.profileId, isBot: false })),
    }
  }
  if (dominoVoiceAwaiting !== null) return { kind: 'none', awaitingSnapshot: true }
  if (ludoVoice !== null) {
    return {
      kind: 'table',
      voiceTableId: ludoVoice.voiceTableId,
      // Чакалня само докато стаята е отворена; в списъка „Чакащи“ (без напускане на стаята) — като „Изчакай в лоби“ в Белот.
      screen: ludoVoice.phase === 'game' ? 'game' : lobby.getCurrentScreen() === 'ludo-lobby' && lobby.isLudoOwnRoomOpen() ? 'waiting' : 'off_table',
      selfProfileId,
      seats: ludoVoice.seats.map((seat) => ({ profileId: seat.profileId, isBot: false })),
    }
  }
  if (ludoVoiceAwaiting !== null) return { kind: 'none', awaitingSnapshot: true }
  const privateRoom = lobby.getMyPrivateRoom()
  const voiceTableId = privateRoom?.voiceTableId ?? null
  if (privateRoom === null || voiceTableId === null) return { kind: 'none' }
  return {
    kind: 'table',
    voiceTableId,
    screen: lobby.getCurrentScreen() === 'private-room-waiting' ? 'waiting' : 'off_table',
    selfProfileId,
    seats: privateRoom.slots.map((slot) => ({ profileId: slot.occupant?.profileId ?? null, isBot: slot.occupant?.isBot ?? false })),
  }
}

/** Местата за гласовия панел: аз, после останалите (имена/аватари от авторитетните snapshot-и). */
function resolveVoiceUiSeats(): VoiceUiSeat[] {
  const selfProfileId = currentAuthSession?.profile.profileId ?? null
  let seats: VoiceUiSeat[] = []
  if (activeRoom !== undefined && activeRoom.hasActiveRoom() && voiceRoomSnapshot !== null && voiceRoomSnapshot.roomId === activeRoom.getCurrentRoomId()) {
    seats = voiceRoomSnapshot.seats
      .filter((seat) => seat.isOccupied)
      .map((seat) => ({ profileId: seat.isBot ? null : seat.profileId, displayName: seat.displayName, avatarUrl: seat.avatarUrl, isBot: seat.isBot, isSelf: !seat.isBot && seat.profileId !== null && seat.profileId === selfProfileId }))
  } else if (lobby !== undefined && lobby.getSvaraMyTable()?.voiceTableId) {
    // Етап 6: „Свара“ — участниците с право на глас (активни/„Липсва“), без ботовете.
    seats = (lobby.getSvaraMyTable()?.players ?? [])
      .filter((player) => !player.isBot && (player.status === 'active' || player.status === 'absent'))
      .map((player) => ({ profileId: player.playerId, displayName: player.displayName ?? 'Играч', avatarUrl: player.avatarUrl ?? null, isBot: false, isSelf: player.playerId === selfProfileId }))
  } else if (dominoVoice !== null) {
    // Етап 7А: „Домино“ — седналите в чакалнята участници.
    // Етап 7В: имената/аватарите се четат наново от известните профили (мачът може да е отворен след презареждане; непознатите идват от екрана на мача).
    seats = dominoVoice.seats.map((seat) => { const known = dominoKnownProfiles.get(seat.profileId); return { profileId: seat.profileId, displayName: known?.displayName ?? seat.displayName, avatarUrl: known?.avatarUrl ?? seat.avatarUrl, isBot: false, isSelf: seat.profileId === selfProfileId } })
  } else if (ludoVoice !== null) {
    // Етап 7: „Човече“ — седналите (чакалня) / активните (мач) участници.
    seats = ludoVoice.seats.map((seat) => ({ profileId: seat.profileId, displayName: seat.displayName, avatarUrl: seat.avatarUrl, isBot: false, isSelf: seat.profileId === selfProfileId }))
  } else if (lobby !== undefined) {
    const privateRoom = lobby.getMyPrivateRoom()
    seats = (privateRoom?.slots ?? []).flatMap((slot) => (slot.occupant === null ? [] : [{
      profileId: slot.occupant.isBot ? null : slot.occupant.profileId,
      displayName: slot.occupant.displayName,
      avatarUrl: slot.occupant.avatarUrl,
      isBot: slot.occupant.isBot,
      isSelf: !slot.occupant.isBot && slot.occupant.profileId !== null && slot.occupant.profileId === selfProfileId,
    }]))
  }
  return [...seats.filter((seat) => seat.isSelf), ...seats.filter((seat) => !seat.isSelf)]
}

/** GET /api/voice/create-option — видимост на „Гласов чат“ във „Нова маса“ (без резервация). */
async function loadVoiceCreateOption(): Promise<{ visible: boolean; canCreate: boolean; reason: 'vip_required' | null } | null> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/voice/create-option`, { credentials: 'include', cache: 'no-store' })
    if (!response.ok) return null
    const body = await response.json() as { ok?: unknown; visible?: unknown; canCreate?: unknown; reason?: unknown }
    if (body.ok !== true || typeof body.visible !== 'boolean' || typeof body.canCreate !== 'boolean') return null
    return { visible: body.visible, canCreate: body.canCreate, reason: body.reason === 'vip_required' ? 'vip_required' : null }
  } catch {
    return null
  }
}

/**
 * Етап 6: текстовият чат и гласът на „Свара“ след всяко рендериране на
 * контролера. Текстов чат — САМО в чакалнята (след старта остава само гласът;
 * сървърът също отказва). Възелът е постоянен — само се премества.
 */
function syncSvaraCommunication(input: { root: HTMLElement; table: SvaraPublicTable | null; light: boolean }): void {
  try {
    const selfProfileId = currentAuthSession?.profile.profileId ?? null
    const table = input.table
    const me = table !== null && selfProfileId !== null ? table.players.find((player) => player.playerId === selfProfileId) : undefined
    const chatActive = table !== null && me !== undefined && me.status !== 'exited' && table.phase === 'lobby'
    if (chatActive || tableChatPanel !== null) {
      const panel = ensureTableChatPanel()
      if (chatActive) {
        tableChatOwner = 'svara'
        panel.setTarget({ gameId: 'svara', tableId: table.matchId })
        panel.mountInline(input.root.querySelector('[data-table-chat-host="1"]'), input.light ? 'light' : 'dark')
      } else if (tableChatOwner !== 'ludo' && tableChatOwner !== 'domino' && tableChatOwner !== 'domino-match') {
        tableChatOwner = null
        panel.setTarget(null)
      }
    }
  } catch {
    // Чатът никога не прекъсва играта.
  }
  // Гласът: лентата в чакалнята и бутонът в горния бар (общият voiceMobileUi).
  try { voiceMobileUi?.syncWaitingStrip(input.root) } catch { /* гласът никога не прекъсва играта */ }
  if (!isVoiceContextSyncQueued) {
    isVoiceContextSyncQueued = true
    queueMicrotask(syncVoiceContext)
  }
  // Само ако горният бар е прерисуван и бутонът още не е в него — иначе
  // честите прерисувания на масата биха пресъздавали отворения панел.
  const anchor = input.root.querySelector('[data-voice-game-anchor="1"]')
  if (anchor !== null && anchor.querySelector('[data-voice-game-toggle="1"]') === null) scheduleVoiceUiRefresh()
}

/** Етап 6/7: общият панел за текстов чат в чакалнята (един за „Свара“ и „Човече“). */
function ensureTableChatPanel(): TableChatPanel {
  tableChatPanel ??= createTableChatPanel({
    subscribe: (gameId, tableId) => client.subscribeTableChat(gameId, tableId),
    unsubscribe: (gameId, tableId) => client.unsubscribeTableChat(gameId, tableId),
    send: (gameId, tableId, body, requestId) => client.sendTableChatMessage(gameId, tableId, body, requestId),
    getSelfProfileId: () => currentAuthSession?.profile.profileId ?? null,
    // Етап 7В: чатът на мача — значка „непрочетени“ върху бутона в игралното поле.
    onIncomingMessage: () => { if (tableChatOwner === 'domino-match') dominoMatchScreenRef?.noteIncomingChat() },
  })
  return tableChatPanel
}

/**
 * Етап 7: текстовият чат и гласовата лента в чакалнята на „Човече“ след всяко
 * рендериране на лобито. Текстов чат — САМО в чакащата стая (след старта
 * стаята не съществува; сървърът също отказва). Възелът е постоянен.
 */
function syncLudoCommunication(input: { root: HTMLElement; room: LudoRoomSnapshot | null; light: boolean }): void {
  try {
    const selfProfileId = currentAuthSession?.profile.profileId ?? null
    const room = input.room
    const chatActive = room !== null && selfProfileId !== null && room.players.some((player) => player.profileId === selfProfileId)
    if (chatActive || tableChatPanel !== null) {
      const panel = ensureTableChatPanel()
      if (chatActive) {
        tableChatOwner = 'ludo'
        panel.setTarget({ gameId: 'ludo', tableId: room.id })
        panel.mountInline(input.root.querySelector('[data-table-chat-host="1"]'), input.light ? 'light' : 'dark')
      } else if (tableChatOwner !== 'svara' && tableChatOwner !== 'domino' && tableChatOwner !== 'domino-match') {
        tableChatOwner = null
        panel.setTarget(null)
      }
    }
  } catch {
    // Чатът никога не прекъсва играта.
  }
  // Гласът: лентата в чакалнята (общият voiceMobileUi).
  try { voiceMobileUi?.syncWaitingStrip(input.root) } catch { /* гласът никога не прекъсва играта */ }
  if (!isVoiceContextSyncQueued) {
    isVoiceContextSyncQueued = true
    queueMicrotask(syncVoiceContext)
  }
}

/**
 * Етап 7А: текстовият чат и гласовата лента в чакалнята на „Домино“ след всяко рендериране на лобито. Текстов чат — САМО в чакащата маса (след старта масата не съществува;
 * сървърът също отказва). Възелът е постоянен — само се премества. Общият панел и общата гласова лента — същите като на „Свара“ и „Човече“.
 */
function syncDominoCommunication(input: DominoLobbyCommunicationInput): void {
  try {
    const selfProfileId = currentAuthSession?.profile.profileId ?? null
    const room = input.room
    const chatActive = room !== null && selfProfileId !== null && room.players.some((player) => player.profileId === selfProfileId)
    if (chatActive || tableChatPanel !== null) {
      const panel = ensureTableChatPanel()
      if (chatActive) {
        tableChatOwner = 'domino'
        panel.setTarget({ gameId: 'domino', tableId: room.id })
        panel.mountInline(input.root.querySelector('[data-table-chat-host="1"]'), input.light ? 'light' : 'dark')
      } else if (tableChatOwner !== 'svara' && tableChatOwner !== 'ludo' && tableChatOwner !== 'domino-match') {
        tableChatOwner = null
        panel.setTarget(null)
      }
    }
  } catch {
    // Чатът никога не прекъсва лобито.
  }
  // Гласът: лентата в чакалнята (общият voiceMobileUi).
  try { voiceMobileUi?.syncWaitingStrip(input.root) } catch { /* гласът никога не прекъсва лобито */ }
  if (!isVoiceContextSyncQueued) {
    isVoiceContextSyncQueued = true
    queueMicrotask(syncVoiceContext)
  }
}

/** Етап 7Б: имената и аватарите на участниците от чакалнята — игровото поле ги ползва веднага (без заявка); непознатите се зареждат по профил. */
function rememberDominoProfiles(event: DominoLobbyEvent): void {
  const rooms = event.kind === 'room' ? [event.room] : event.kind === 'list' ? event.rooms : []
  for (const room of rooms) for (const player of room.players) dominoKnownProfiles.set(player.profileId, { displayName: player.displayName, avatarUrl: player.avatarUrl })
}

/** Етап 7А: гласовата маса на „Домино“ от авторитетните събития на лобито (от createLobbyFlowController). Само следене; нищо не се изпраща. */
function trackDominoVoice(event: DominoLobbyEvent): void {
  switch (event.kind) {
    case 'list': {
      // Масата ми я няма в списъка (рестарт/изтичане/затваряне) → без глас и без очакване (само за чакалнята; гласът на започнал мач следва domino_match_state).
      const mine = event.rooms.find((room) => room.viewer.seated)
      if (mine === undefined) {
        if (dominoVoice?.phase === 'waiting') dominoVoice = null
        if (dominoVoiceAwaiting?.phase === 'waiting') dominoVoiceAwaiting = null
      } else if (dominoVoiceAwaiting?.phase === 'waiting' && dominoVoiceAwaiting.roomId !== mine.id) dominoVoiceAwaiting = null
      return
    }
    case 'room': {
      dominoVoiceAwaiting = null
      dominoVoice = event.voiceTableId === null ? null : { phase: 'waiting', roomId: event.room.id, voiceTableId: event.voiceTableId, seats: event.room.players.map((player) => ({ profileId: player.profileId, displayName: player.displayName, avatarUrl: player.avatarUrl })) }
      return
    }
    case 'left': {
      // Мачът започна (reason 'started', с matchId): ТАЗИ гласова маса минава в мача без прекъсване (контекстът става 'game'; първото domino_match_state е авторитетно).
      // Напуснах/премахнат съм/изтече/затворена е: без глас за тази маса.
      const toMatch = event.reason === 'started' && event.matchId !== null ? event.matchId : null
      if (dominoVoice?.phase === 'waiting' && dominoVoice.roomId === event.roomId) {
        dominoVoice = toMatch === null ? null : { phase: 'match', matchId: toMatch, voiceTableId: dominoVoice.voiceTableId, seats: dominoVoice.seats }
      }
      if (dominoVoiceAwaiting?.phase === 'waiting' && dominoVoiceAwaiting.roomId === event.roomId) dominoVoiceAwaiting = toMatch === null ? null : { phase: 'match', matchId: toMatch }
      return
    }
  }
}

/** Етап 7В: гласовата маса на мача на „Домино“ от авторитетното domino_match_state към този участник (voiceTableId е само към активен участник на мач с глас). Само следене; нищо не се изпраща. */
function trackDominoMatchVoice(message: { type: string }): void {
  const m = message as Record<string, unknown>
  switch (message.type) {
    case 'domino_match_state': {
      const matchId = m.matchId
      if (typeof matchId !== 'string' || matchId === '') return
      const voiceTableId = m.voiceTableId
      const finished = (m.view as { phase?: unknown } | undefined)?.phase === 'finished'
      if (typeof voiceTableId === 'string' && voiceTableId !== '' && !finished) {
        const players = ((m.view as { players?: Array<{ playerId?: unknown; status?: unknown }> } | undefined)?.players ?? []).filter((player) => player.status === 'active' && typeof player.playerId === 'string')
        dominoVoice = {
          phase: 'match',
          matchId,
          voiceTableId,
          seats: players.map((player) => { const profileId = player.playerId as string; const known = dominoKnownProfiles.get(profileId); return { profileId, displayName: known?.displayName ?? 'Играч', avatarUrl: known?.avatarUrl ?? null } }),
        }
        dominoVoiceAwaiting = null
      } else {
        // Без глас в този мач (или вече без право/край на мача) — гласът се затваря.
        if (dominoVoice?.phase === 'match' && dominoVoice.matchId === matchId) dominoVoice = null
        if (dominoVoiceAwaiting?.phase === 'match' && dominoVoiceAwaiting.matchId === matchId) dominoVoiceAwaiting = null
      }
      return
    }
    case 'domino_match_none':
      if (dominoVoice?.phase === 'match') dominoVoice = null
      if (dominoVoiceAwaiting?.phase === 'match') dominoVoiceAwaiting = null
      return
    case 'domino_match_error':
      if (m.code === 'match_not_found' || m.code === 'not_a_participant' || m.code === 'domino_not_available') {
        if (dominoVoice?.phase === 'match') dominoVoice = null
        if (dominoVoiceAwaiting?.phase === 'match') dominoVoiceAwaiting = null
      }
      return
    default:
      return
  }
}

/** Етап 7: играта на „Човече“ е прерисувана — гласовият бутон се вгражда наново в долната лента. */
function syncLudoGameVoiceButton(): void {
  const anchor = document.querySelector('[data-ludo-overlay-root="1"] [data-voice-game-anchor="1"]')
  if (anchor !== null && anchor.querySelector('[data-voice-game-toggle="1"]') === null) scheduleVoiceUiRefresh()
}

/** Етап 7: гласовата маса на „Човече“ от авторитетните съобщения към този участник. */
function trackLudoVoice(message: { type: string }): void {
  const m = message as Record<string, unknown>
  switch (message.type) {
    case 'ludo_rooms_list': {
      // Очакваната чакаща стая вече я няма (напр. рестарт) → без намерение.
      const rooms = Array.isArray(m.rooms) ? m.rooms as LudoRoomSnapshot[] : []
      const awaiting = ludoVoiceAwaiting
      if (awaiting?.phase === 'waiting' && !rooms.some((room) => room.id === awaiting.roomId)) ludoVoiceAwaiting = null
      return
    }
    case 'error':
      if (ludoVoiceAwaiting?.phase === 'game' && m.code === 'ludo_match_not_found') ludoVoiceAwaiting = null
      return
    case 'ludo_room_updated': {
      ludoVoiceAwaiting = null
      const room = m.room as LudoRoomSnapshot | undefined
      if (room && typeof room.voiceTableId === 'string' && room.voiceTableId !== '') {
        ludoVoice = { phase: 'waiting', roomId: room.id, voiceTableId: room.voiceTableId, seats: room.players.map((player) => ({ profileId: player.profileId, displayName: player.displayName, avatarUrl: player.avatarUrl })) }
      } else if (ludoVoice?.phase === 'waiting') {
        ludoVoice = null
      }
      return
    }
    case 'ludo_game_started':
    case 'ludo_game_state': {
      const snapshot = m.snapshot as LudoGameStateSnapshot | undefined
      if (!snapshot) return
      ludoVoiceAwaiting = null
      const voiceTableId = m.voiceTableId
      if (typeof voiceTableId === 'string' && voiceTableId !== '') {
        const left = new Set<string>(snapshot.state.leftColors)
        ludoVoice = { phase: 'game', matchId: snapshot.matchId, voiceTableId, seats: snapshot.players.filter((player) => !left.has(player.color)).map((player) => ({ profileId: player.profileId, displayName: player.displayName, avatarUrl: player.avatarUrl })) }
      } else if (ludoVoice !== null && (ludoVoice.phase === 'waiting' || ludoVoice.matchId === snapshot.matchId)) {
        // Без глас в този мач (или вече без право/край) — гласът се затваря.
        ludoVoice = null
      }
      return
    }
    case 'ludo_room_left':
    case 'ludo_room_kicked':
      if (ludoVoice?.phase === 'waiting') ludoVoice = null
      if (ludoVoiceAwaiting?.phase === 'waiting') ludoVoiceAwaiting = null
      return
    case 'ludo_match_left':
      if (ludoVoice?.phase === 'game') ludoVoice = null
      if (ludoVoiceAwaiting?.phase === 'game') ludoVoiceAwaiting = null
      return
    case 'connected':
      // Нова връзка: чака се авторитетното състояние наново (стая/мач).
      if (ludoVoice !== null) ludoVoiceAwaiting = ludoVoice.phase === 'waiting' ? { phase: 'waiting', roomId: ludoVoice.roomId } : { phase: 'game', matchId: ludoVoice.matchId }
      ludoVoice = null
      return
    default:
      return
  }
}

function syncVoiceContext(): void {
  isVoiceContextSyncQueued = false
  // Същите моменти (след всяко сървърно съобщение и рендериране на лоби/игра):
  // известието „създаде маса“ следва влизането в игра/излизането от нея.
  try { privateRoomCreatedNotification.syncGameState() } catch { /* известието никога не спира играта */ }
  if (voiceController === null) return
  try {
    const context = resolveVoiceContext()
    voiceController.setContext(context)
    // Една заявка към /api/vip/status при нова гласова маса и при влизане в
    // чакалнята (без периодично презареждане); извън гласова маса — нищо.
    voiceOwnVipStatus?.sync(context.kind === 'table'
      ? { profileId: context.selfProfileId, voiceTableId: context.voiceTableId, screen: context.screen }
      : null)
  } catch {
    // Гласът никога не прекъсва лобито/играта.
  }
}

/**
 * GET /api/vip/status — собственият VIP статус за гласовия интерфейс (същият
 * сървърен vipStore, по който се решава правото за говорене). Без isActive
 * от boolean тип -> грешка (неизвестното не се приема за „без VIP“).
 */
async function loadVoiceOwnVipStatus(): Promise<VoiceOwnVipLoadResult> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/vip/status`, { method: 'GET', credentials: 'include', cache: 'no-store' })
    if (!response.ok) return { ok: false }
    const data = (await response.json().catch(() => null)) as { ok?: unknown; status?: { isActive?: unknown }; communicationOpen?: unknown } | null
    if (data?.ok !== true || typeof data.status?.isActive !== 'boolean') return { ok: false }
    // „VIP ограничения за общуване“ изключени → сървърното правило за говорене е като за VIP (подкана „Включи
    // микрофона“); истинският VIP статус и създаването на гласова маса не се променят. Сървърът пак решава при включване.
    return { ok: true, isActive: data.status.isActive || data.communicationOpen === true }
  } catch {
    return { ok: false }
  }
}

function scheduleVoiceUiRefresh(): void {
  if (isVoiceUiRefreshQueued) return
  isVoiceUiRefreshQueued = true
  queueMicrotask(() => {
    isVoiceUiRefreshQueued = false
    try {
      voiceMobileUi?.refresh()
    } catch {
      // Гласът никога не прекъсва лобито/играта.
    }
  })
}

}

function showLandingOverlay(): void {
  const overlay = document.createElement('div')
  overlay.id = 'pwa-landing-overlay'

  const isNarrowPortraitLanding =
    window.innerWidth <= 640 &&
    window.innerHeight > window.innerWidth
  const isMobileLanding = isPhoneLayoutViewport() || isNarrowPortraitLanding

  // Desktop/таблет: оригиналният хоризонтален лендинг — непроменен.
  // Телефон: новият вертикален банер (894×1758), който съдържа цялата
  // визуална композиция — HTML-ът добавя само CTA бутона и невидимо заглавие
  // за екранни четци. Две зони: горе скролируема област само с банера
  // (100% ширина), долу отделна зона с бутона — винаги видима и никога
  // върху банера.
  overlay.style.cssText = (isMobileLanding ? [
    'position:fixed;inset:0;z-index:99999',
    // Цветовете на горния/долния ръб на банера — без видим шев около него.
    'background:linear-gradient(180deg,#F2F1FD 0%,#E7DBFB 100%)',
    'display:flex;flex-direction:column;overflow:hidden',
  ] : [
    'position:fixed;inset:0;z-index:99999;background:#0a0a0a',
    'display:flex;align-items:center;justify-content:center',
  ]).concat([
    'font-family:system-ui,-apple-system,sans-serif',
    'transition:opacity 0.35s ease',
  ]).join(';')

  // Колоната на банера и бутона: цялата налична ширина (таван 480px за
  // телефон в landscape), независимо от височината.
  const mobileColumnWidth = 'width:min(100%,480px)'

  overlay.innerHTML = isMobileLanding ? `
    <div id="pwa-landing-scroll" style="
      flex:1 1 auto;min-height:0;display:flex;flex-direction:column;
      overflow-x:hidden;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;
    ">
      <section aria-labelledby="pwa-landing-title" style="${mobileColumnWidth};flex:none;margin:0 auto;">
        <h1 id="pwa-landing-title" style="
          position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;
          overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;
        ">Pika.bg — Играй Белот Онлайн</h1>
        <img
          src="/assets/landing-page/landing-mobile-v2.webp"
          width="894" height="1758"
          alt="Влез в играта, събери приятели и покажи уменията си на масата. Общество, награди, честна игра и бърза игра."
          draggable="false" decoding="async" fetchpriority="high"
          style="display:block;width:100%;height:auto;"
        >
      </section>
    </div>
    <div style="flex:none;display:flex;justify-content:center;padding:8px 0 calc(12px + env(safe-area-inset-bottom, 0px));">
      <div style="${mobileColumnWidth};box-sizing:border-box;padding:0 3.5%;">
        <button id="pwa-install-btn" class="pwa-cta-glow pwa-cta-3d" style="
          width:100%;height:50px;border:0;border-radius:14px;
          color:#FFFFFF;font-family:inherit;
          font-size:17px;font-weight:800;cursor:pointer;
          letter-spacing:0.01em;white-space:nowrap;
        ">Играй Белот Сега</button>
      </div>
    </div>
  ` : `
    <div style="position:relative;width:min(100vw,calc(100vh * (1672/941)));aspect-ratio:1672/941;">
      <img src="/assets/landing-page/landing-page.webp" style="width:100%;height:100%;display:block;">
      <div style="position:absolute;left:22%;top:63%;transform:translate(-50%,-50%);display:flex;flex-direction:column;align-items:center;">
        <div style="
          margin-bottom:2.8%;
          font-size:1.5vw;font-weight:400;
          color:rgba(255,255,255,0.82);
          text-align:center;
          text-shadow:0 2px 8px rgba(0,0,0,0.8);
          max-width:30vw;line-height:1.5;
        ">Влез в играта и изпробвай уменията си срещу най-добрите.</div>
        <button id="pwa-install-btn" style="
          height:3.6vw;padding:0 4vw;border:0;border-radius:0.8vw;
          background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);
          color:#080808;font-size:1.5vw;font-weight:900;cursor:pointer;
          box-shadow:0 6px 32px rgba(212,165,32,0.45);
          letter-spacing:0.01em;white-space:nowrap;
        ">Играй Белот Сега</button>
      </div>
    </div>
  `

  document.body.style.overflow = 'hidden'
  document.body.appendChild(overlay)

  const btn = overlay.querySelector<HTMLButtonElement>('#pwa-install-btn')!

  // Hover: desktop — оригиналните inline стойности. Телефонният бутон
  // (фон, сянка, hover и натиснато състояние) е изцяло в .pwa-cta-3d —
  // inline стил би надделял над :active.
  if (!isMobileLanding) {
    btn.addEventListener('mouseenter', () => {
      btn.style.filter = 'brightness(1.15)'
      btn.style.transform = 'translateY(-2px)'
      btn.style.boxShadow = '0 10px 40px rgba(212,165,32,0.65)'
    })
    btn.addEventListener('mouseleave', () => {
      btn.style.filter = ''
      btn.style.transform = ''
      btn.style.boxShadow = '0 6px 32px rgba(212,165,32,0.45)'
    })
  }

  function dismissOverlay(): void {
    document.body.style.overflow = ''
    overlay.style.opacity = '0'
    setTimeout(() => {
      overlay.remove()
      history.replaceState(null, '', '/lobby')
      // Пазеният сървърен факт за активна Свара се показва веднага след влизане в лобито (не върху лендинга).
      onLandingOverlayDismissed?.()
    }, 360)
  }

  btn.addEventListener('click', async () => {
    if (canInstallPwa()) {
      btn.disabled = true
      btn.textContent = 'Инсталиране...'
      const outcome = await triggerPwaInstall()
      if (outcome === 'accepted') {
        dismissOverlay()
      } else {
        btn.disabled = false
        btn.textContent = 'Играй Белот Сега'
        dismissOverlay()
      }
    } else {
      dismissOverlay()
    }
  })
}


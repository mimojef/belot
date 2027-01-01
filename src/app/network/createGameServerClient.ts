export type Seat = 'bottom' | 'right' | 'top' | 'left'
export type Team = 'A' | 'B'
export type RoomStatus = 'waiting' | 'playing' | 'finished'
export type MatchStake = number
import type { LudoEngineEvent } from '../games/ludo/engine/ludoEngineEvents'
import type { LudoGameState, LudoPieceSlot } from '../games/ludo/engine/ludoEngineTypes'
// Shop -> "Пакети" Premium Visual System (audit §2 "ЕДИН SOURCE OF TRUTH ЗА
// KEYS") — reuse на ЕДИНСТВЕНИЯ shared visual key списък, споделен и от
// сървъра (server/src/db/shopBundlePackageStore.ts write validation). НЕ
// дублиран allowlist тук. Файлът физически живее в server/src/shared/ (не
// frontend src/) заради server tsconfig.json rootDir/emit ограничение — виж
// bundlePackageVisualKeys.ts doc коментара за пълния module-boundary
// rationale. Frontend-специфични метаданни (label/artwork URL/preview)
// остават в src/app/lobby/bundlePackageVisualCatalog.ts, НЕ тук.
import type { BundlePackageVisualKey } from '../../../server/src/shared/bundlePackageVisualKeys'
import type { HumanTurnTimeoutMs } from '../../../server/src/shared/humanTurnTimeoutOptions'
import { sharedServerClock } from './serverClock'
import { IS_NATIVE_APP, getNativeServerOrigin, getNativeServerWebSocketUrl } from '../../platform/runtimeConfig'
import { absolutizeServerMediaUrlsInJson } from '../../platform/nativeMediaUrls'
import type { VoicePresenceClientMessage, VoiceServerMessage } from '../voice/voiceProtocol'
import type { NicknameHighlightRole } from '../lobby/roleNicknameColor'
import type { ProfileCustomizationDisplay } from '../profileCustomization/customizationDisplay'

export type MatchRoomSnapshot = {
  stakeAmount: number
  minLevel: number
  prizeAmount: number
  isEnabled: boolean
  /** Етап 4В: общата комисиона на входа за всички игри (bps); null — по подразбиране (20%). */
  siteCommissionBps?: number | null
}

/** Етап 4: реалната награда в „Не се сърди човече“ по вход (GET /api/rooms → ludoPrizes; сървърна формула). */
export type LudoEntryPrizes = { stakeAmount: number; byPlayerCount: Partial<Record<'2' | '4', number | null>> }

/** Етап 4В: сървърно изчислените награди по игри за вход от общия каталог (само за админ). */
export type AdminMatchRoomGamePrizes = {
  stakeAmount: number
  /** null — входът не се предлага в „Свара“ (несъвместим). */
  svara: Record<'2' | '3' | '4', number | null>
  ludo: Record<'2' | '4', number | null>
  /** Етап 9А: Домино — наградата по общата формула за същия вход от общия каталог (само преглед; няма отделен каталог). Липсва при стар сървър. */
  domino?: Record<'2' | '4', number | null>
}

export type AdminMatchRoomInput = {
  stakeAmount: number
  minLevel: number
  isEnabled: boolean
  /** Обща комисиона в %; null — по подразбиране. */
  commissionPercent: string | null
}

export type ClientBidAction =
  | { type: 'pass' }
  | { type: 'suit'; suit: 'clubs' | 'diamonds' | 'hearts' | 'spades' }
  | { type: 'no-trumps' }
  | { type: 'all-trumps' }
  | { type: 'double' }
  | { type: 'redouble' }

export type PlayerGalleryImageSnapshot = {
  imageId: string
  imageUrl: string
  sortOrder: number
}

export type PlayerGender = 'male' | 'female'

export type PlayerGameStatsEntry = {
  completedGamesCount: number
  wonGamesCount: number
}

/** Етап 3: отделните броячи по игра (Белот/Свара/Ludo). Общата статистика = completedGamesCount/wonGamesCount. */
export type PlayerGameStatsSnapshot = {
  belot: PlayerGameStatsEntry
  svara: PlayerGameStatsEntry
  ludo: PlayerGameStatsEntry
  /** Етап 9Б: Домино — приключили мачове (рундовете не се броят). */
  domino: PlayerGameStatsEntry
}

export type PlayerPublicProfileSnapshot = {
  profileId: string | null
  displayName: string
  avatarUrl: string | null
  level: number | null
  rankTitle: string | null
  skillRating: number | null
  completedGamesCount: number | null
  wonGamesCount: number | null
  currentRankGames: number | null
  nextRankGames: number | null
  gamesUntilNextRank: number | null
  rankProgressRatio: number | null
  /** Етап 3: статистика по игра; липсва при стар сървър. */
  gameStats?: PlayerGameStatsSnapshot | null
  averageRating: number | null
  totalRatingsCount: number | null
  yellowCoinsBalance: number | null
  galleryImages: PlayerGalleryImageSnapshot[]
  gender: PlayerGender | null
  isOnline?: boolean
  isBot?: boolean
  likesCount: number | null
  hasLikedByMe: boolean | null
  isBlockedByMe: boolean | null
  isVip: boolean | null
  /** Authoritative VIP expiration (ISO) — null ако профилът никога не е имал VIP или той е изтекъл. */
  vipActiveUntil: string | null
}

export type TournamentStatus =
  | 'open'
  | 'starting'
  | 'semifinal_in_progress'
  | 'final_in_progress'
  | 'finished'
  | 'cancelled'
  | 'admin_cancelled'
  | 'auto_cancelled'
  | 'failed'

export type TournamentVisibility = 'public' | 'password'
export type TournamentStartMode = 'fill' | 'scheduled'

export type TournamentCreatorSnapshot = {
  profileId: string | null
  displayName: string
  avatarUrl: string | null
}

export type TournamentPrizePreview = {
  totalEntryFees: number
  systemFee: number
  prizePool: number
  firstTeamPrize: number
  secondTeamPrize: number
  firstPlayerPrize: number
  secondPlayerPrize: number
  systemFeePercent: number
  winnerSharePercent: number
  runnerUpSharePercent: number
  financialRulesVersion: string
  persisted: boolean
}

export type TournamentEntryStatus =
  | 'confirmed'
  | 'withdrawn'
  | 'refunded'
  | 'eliminated'
  | 'finalist'
  | 'champion'

export type TournamentViewerParticipation = {
  isParticipant: boolean
  entryStatus: TournamentEntryStatus | null
  joinedAs: 'solo' | 'partner_inviter' | 'partner_invitee' | null
  canJoinSolo: boolean
  canInvitePartner: boolean
  canLeave: boolean
  canCancel: boolean
  /** Creator ИЛИ role:admin, докато турнирът е 'open' — управлява render-а
   * на "Отпиши отбор"/"Отпиши играч" бутоните в ОТБОРИ секцията. */
  canModerateTeams: boolean
  myPlacement: 'champion' | 'runner_up' | 'eliminated' | null
  myPrizeAmount: number | null
}

export type TournamentTeamMemberSnapshot = {
  entryId: string
  profileId: string
  displayName: string
  avatarUrl: string | null
  joinedAt: string
  joinedAs: 'solo' | 'partner_inviter' | 'partner_invitee'
}

export type TournamentTeamSnapshot = {
  teamId: string
  status: string
  members: TournamentTeamMemberSnapshot[]
}

export type TournamentMatchStatus =
  | 'awaiting_players'
  | 'countdown'
  | 'in_progress'
  | 'completed'
  | 'walkover'
  | 'cancelled'

export type TournamentRoundType = 'round_of_16' | 'quarterfinal' | 'semifinal' | 'final'

export type TournamentMatchSnapshot = {
  matchId: string
  roundId: string
  roomId: string | null
  teamAId: string
  teamBId: string
  status: TournamentMatchStatus
  winnerTeamId: string | null
  resultKind: string | null
  roomReady: boolean
  attendance?: {
    state: 'waiting' | 'resolved' | 'countdown' | 'started' | 'completed'
    deadlineAt: string | null
    secondsRemaining: number
    resolutionKind: 'all_present' | 'walkover' | 'bots_inserted' | null
    gameStartAt: string | null
    startSecondsRemaining: number
  }
  finalScoreTeamA?: number | null
  finalScoreTeamB?: number | null
  liveScoreTeamA?: number | null
  liveScoreTeamB?: number | null
  progressLabel?: string
  finalStartAt?: string | null
  startedAt: string | null
  completedAt: string | null
}

export type TournamentRoundSnapshot = {
  roundId: string
  roundType: TournamentRoundType
  roundIndex: number
  matches: TournamentMatchSnapshot[]
}

export type TournamentMatchAssignmentSnapshot = {
  tournamentId: string
  tournamentName: string
  matchId: string
  roomId: string
  roundType: TournamentRoundType
  seat: Seat
  teamId: string
  partnerProfileId: string
  opponentTeamId: string
  reconnectToken: string | null
  deadlineKind: 'first_match' | 'round_transition' | null
  attendanceDeadlineAt: string | null
  gameStartAt: string | null
  matchStatus: 'awaiting_players' | 'countdown' | 'in_progress'
}

export type TournamentInterRoundWaitingSiblingSnapshot = {
  matchId: string
  roundIndex: number
  teamA: TournamentTeamSnapshot
  teamB: TournamentTeamSnapshot
  scoreA: number | null
  scoreB: number | null
  status: TournamentMatchStatus
  winnerTeamId: string | null
  progressLabel: string
}

// Представя РЕАЛНИЯ, в момента блокиращ мач някъде по-надолу в bracket
// дървото — за случая, когато sibling по-долу още не съществува като match
// row (dependency-based progression: sibling слотът чака собствените си
// feeder-и от по-ранен кръг). Взаимно изключващо се с sibling — точно едно
// от двете е non-null. winnerTeamId умишлено липсва — blocking match по
// дефиниция все още не е завършен за целите тук.
export type TournamentInterRoundBlockingMatchSnapshot = {
  roundType: TournamentRoundType
  roundIndex: number
  matchId: string
  teamA: TournamentTeamSnapshot
  teamB: TournamentTeamSnapshot
  scoreA: number | null
  scoreB: number | null
  status: TournamentMatchStatus
  progressLabel: string
}

export type TournamentInterRoundWaitingSnapshot = {
  tournamentId: string
  currentRoundType: TournamentRoundType
  nextRoundType: TournamentRoundType
  completedMatchId: string
  sibling: TournamentInterRoundWaitingSiblingSnapshot | null
  blockingMatch: TournamentInterRoundBlockingMatchSnapshot | null
  ownResultAcknowledged: boolean
  otherFinalistReady: boolean
  nextMatchId: string | null
  nextRoomId: string | null
  nextMatchStartAt: string | null
  serverNow: string
  // legacy aliases (Phase 1 backward compat) — mirror the generic fields
  // above 1:1. See server/src/tournament/tournamentDto.ts's
  // TournamentInterRoundWaitingDto comment.
  completedSemifinalMatchId: string
  siblingSemifinal: TournamentInterRoundWaitingSiblingSnapshot | null
  finalMatchId: string | null
  finalRoomId: string | null
  finalStartAt: string | null
}

export type TournamentPartnerInviteSnapshot = {
  inviteId: string
  tournamentId: string
  teamId: string
  inviterProfileId: string
  inviteeProfileId: string
  inviter: TournamentCreatorSnapshot
  invitee: TournamentCreatorSnapshot
  status: string
  expiresAt: string
  popupDismissedAt: string | null
  notificationReadAt: string | null
  createdAt: string
  respondedAt: string | null
  tournamentName?: string
  entryFee?: number
  startMode?: TournamentStartMode
  scheduledStartAt?: string | null
}

export type TournamentPartnerCandidateSnapshot = {
  profileId: string
  displayName: string
  avatarUrl: string | null
  online: boolean
  eligible: boolean
  unavailableReason: string | null
}

export type TournamentSummarySnapshot = {
  tournamentId: string
  name: string
  creator: TournamentCreatorSnapshot
  visibility: TournamentVisibility
  requiresPassword: boolean
  status: TournamentStatus
  statusLabel: string
  championTeamId: string | null
  runnerUpTeamId: string | null
  settlementState: 'pending' | 'settled'
  settledAt: string | null
  entryFee: number
  playerCapacity: number
  confirmedEntriesCount: number
  reservedPlacesCount: number
  occupiedPlacesCount: number
  completedTeamsCount: number
  formingTeamsCount: number
  availablePlaces: number
  isFull: boolean
  startMode: TournamentStartMode
  scheduledStartAt: string | null
  fillExpiresAt: string | null
  shuffleEnabled: boolean
  teamsShuffledAt: string | null
  createdAt: string
  prizePreview: TournamentPrizePreview
  isMine: boolean
  viewer: TournamentViewerParticipation
}

export type TournamentDetailSnapshot = TournamentSummarySnapshot & {
  cancelReason: string | null
  startedAt: string | null
  finishedAt: string | null
  myTeam: TournamentTeamSnapshot | null
  teams: TournamentTeamSnapshot[]
  rounds: TournamentRoundSnapshot[]
  myActiveMatch: TournamentMatchAssignmentSnapshot | null
  myInterRoundWaiting: TournamentInterRoundWaitingSnapshot | null
  incomingPartnerInvite: TournamentPartnerInviteSnapshot | null
  outgoingPartnerInvite: TournamentPartnerInviteSnapshot | null
  // Authoritative "виewer-ът реално е бил bot-replaced и не е reclaim-нал"
  // доказателство (§"КРИТИЧНО РАЗГРАНИЧЕНИЕ" в допълнението) — НЕ derivable
  // от myActiveMatch/myInterRoundWaiting самостоятелно.
  viewerHasUnresolvedBotReplacement: boolean
  // "Турнирни срещи" (Виж игрите) — optional за съвместимост със стар сървър.
  matchesLiveToken?: string | null
  belotSpectatingEnabled?: boolean
}

export type TournamentCreateInput = {
  name: string
  entryFee: number
  teamCapacity: number
  visibility: TournamentVisibility
  password?: string
  startMode: TournamentStartMode
  scheduledStartAt?: string
  shuffleEnabled?: boolean
}

export type TournamentJoinEntrySnapshot = {
  entryId: string
  status: TournamentEntryStatus
  joinedAs: 'solo' | 'partner_inviter' | 'partner_invitee'
  createdAt: string
}

export type FriendshipStatus = 'pending' | 'accepted'
export type FriendshipDirection = 'incoming' | 'outgoing' | 'accepted'

export type FriendRelationshipSnapshot = {
  friendshipId: string
  status: FriendshipStatus
  direction: FriendshipDirection
  profile: PlayerPublicProfileSnapshot
  createdAt: string
  updatedAt: string
  isOnline?: boolean
  isInGame?: boolean
}

export type FriendshipsSnapshot = {
  incomingPending: FriendRelationshipSnapshot[]
  outgoingPending: FriendRelationshipSnapshot[]
  friends: FriendRelationshipSnapshot[]
}

export type ChatAttachmentSnapshot = {
  attachmentId: string
  width: number
  height: number
  byteSize: number
  viewUrl: string
  downloadUrl: string
}

export type ChatMessageSnapshot = {
  messageId: string
  friendshipId: string
  senderProfileId: string
  body: string
  createdAt: string
  isOwnMessage: boolean
  attachment: ChatAttachmentSnapshot | null
  // Opaque server pagination cursor (виж server's chatStore.ts ChatMessageSnapshot
  // doc коментара) — клиентът само го подава обратно като `before` при "load
  // older", никога не го интерпретира/парсва.
  cursor: string
}

export type ChatConversationKind = 'friend' | 'vip_dm' | 'pika_support'

export type ChatConversationSnapshot = {
  friendshipId: string
  friend: PlayerPublicProfileSnapshot
  // Server-derived, per-participant: точно `friend` по-горе е official
  // Pika.bg profile ИЛИ role==='pika_team'. НЕ deriv-вай "Екип Pika.bg" badge
  // от `kind` — kind е symmetric свойство на целия разговор (важи еднакво и
  // за двете страни), докато това поле е за КОНКРЕТНИЯ показан participant.
  friendIsPikaTeam: boolean
  // Server-derived, per-participant: ТЕКУЩАТА роля на `friend`, само ако
  // никът му се оцветява отличително (виж lobby/roleNicknameColor.ts).
  friendNameHighlightRole?: NicknameHighlightRole | null
  /** Персонализация (Етап 3) — активните екстри на събеседника/зрителя; липсват при изключена функция. */
  friendCustomization?: ProfileCustomizationDisplay
  viewerCustomization?: ProfileCustomizationDisplay
  lastMessage: ChatMessageSnapshot | null
  updatedAt: string
  unreadCount: number
  kind: ChatConversationKind
  isArchived: boolean
  // Другият участник е изтрил целия разговор и оттогава няма нови съобщения —
  // неговото име за уведомлението „X изтри този чат.“. null/липсва иначе.
  clearedByDisplayName?: string | null
}

export type LeaderboardCategory = 'balance' | 'rank' | 'wins' | 'rating'

export type LeaderboardsSnapshot = Record<
  LeaderboardCategory,
  PlayerPublicProfileSnapshot[]
>

export type DailyRewardTierSnapshot = {
  tierId: string
  sortOrder: number
  yellowCoinsAmount: number
  claimedToday?: boolean
}

export type SupportMessageSnapshot = {
  messageId: string
  profileId: string
  body: string
  isFromAdmin: boolean
  createdAt: string
  /**
   * Само в admin изгледа (GET /api/support/admin/messages/:profileId): true =
   * собствено съобщение на собственическия акаунт, което може да изтрие.
   * Авторът на admin съобщенията никога не се изпраща към клиента.
   */
  canDelete?: boolean
  attachment: {
    attachmentId: string
    width: number
    height: number
    byteSize: number
    viewUrl: string
    downloadUrl: string
  } | null
}

/**
 * Ненулево само за архивирани разговори на hard-deleted профили (виж
 * support_deletion_archives, server/src/db/supportStore.ts) — самото му
 * присъствие сигнализира на admin/Pika Team UI-я, че разговорът е read-only
 * архив, НЕ жива conversation (profiles редът за profileId вече не съществува).
 * EXPLICIT ATTRIBUTION ONLY — редът съществува единствено когато сървърът е
 * validate-нал конкретно user-authored support съобщение като deletion
 * request (виж profileHardDeleteService.ts), затова requestMessageId/
 * requestedAt са гарантирано non-null тук.
 */
export type SupportDeletionArchiveSnapshot = {
  profileId: string
  usernameSnapshot: string
  displayNameSnapshot: string
  requestMessageId: string
  requestedAt: string
  deletedAt: string
  deletedByProfileId: string | null
  reason: string
}

export type SupportConversationSnapshot = {
  profileId: string
  displayName: string
  avatarUrl: string | null
  lastMessageBody: string
  lastMessageIsFromAdmin: boolean
  unreadByAdmin: number
  updatedAt: string
  deletionArchive: SupportDeletionArchiveSnapshot | null
}

export type GuestContactMessageListItem = {
  messageId: string
  name: string
  email: string
  subject: string
  createdAt: string
  readByAdmin: boolean
  emailDeliveryStatus: 'pending' | 'sent' | 'failed'
  preview: string
}

export type AdminSettingsSnapshot = {
  signupBonusYellowCoins: number
  profileNameChangePrice: number
  vipPrice30DaysCents: number
  vipPrice180DaysCents: number
  vipPrice365DaysCents: number
  /** Дневен лимит (календарен ден, Europe/Sofia) за подаряване от pika_team, виж server/src/db/adminSettingsStore.ts. */
  pikaTeamDailyGiftLimit: number
  /** Дневен лимит (календарен ден, Europe/Sofia) за подаряване от marketing — ОТДЕЛЕН, независим pool от pikaTeamDailyGiftLimit, виж server/src/db/adminSettingsStore.ts. */
  marketingDailyGiftLimit: number
  /** Брой VIP дни при еднократен launch gift за писане в "Теми", виж server/src/db/adminSettingsStore.ts. */
  freeTopicsVipDays: number
  /** "Метод за регистрация" (email verification code vs direct) — виж server/src/db/adminSettingsStore.ts RegistrationVerificationMode doc коментара. SERVER-AUTHORITATIVE — само admin панела го чете/пише, register() flow-ът реагира на response shape-а, не на тази стойност directno (виж createLobbyFlowController.ts submitRegister()). */
  registrationVerificationMode: 'email_code' | 'direct'
  /** "Anti Bad Luck праг" — 0 (изключено) | 5..10. SERVER-AUTHORITATIVE (allowlist валидация в server/src/db/adminSettingsStore.ts); само admin панела го чете/пише, никога не идва в game/lobby snapshot. */
  antiBadLuckThreshold: 0 | 5 | 6 | 7 | 8 | 9 | 10
  /** "Метод на размесване" — 'RANDOM_INSERT' (Случайно вмъкване, default) | 'ALTERNATING_ENDS' (Редуване горе–долу). Прилага се само при antiBadLuckThreshold 0. SERVER-AUTHORITATIVE (enum валидация в server/src/db/adminSettingsStore.ts); само admin панела го чете/пише. */
  physicalShuffleMode: 'RANDOM_INSERT' | 'ALTERNATING_ENDS'
  /** "Белот — изчакване на случайна маса" — цели секунди 20..600, default 180. SERVER-AUTHORITATIVE (валидация в server/src/db/adminSettingsStore.ts); важи само за НОВИ случайни маси — чакащите пазят своя таймер. */
  belotRandomTableWaitSeconds: number
  /** „Свара — интервал за увеличаване на антето“ — цели минути 1..30, default 10. SERVER-AUTHORITATIVE; важи само за НОВИ маси — започнатите пазят своя интервал. */
  svaraAnteIncreaseIntervalMinutes: number
  /** „Свара — Достъпна за всички“ — default false (само служебните роли). SERVER-AUTHORITATIVE; важи веднага. */
  svaraPublicAccessEnabled: boolean
  /** „Свара — стратегия на заместващите ботове“ — default 'aggressive'. SERVER-AUTHORITATIVE; фиксира се при старта на мача, промяната важи само за НОВОзапочнати мачове. */
  svaraBotStrategy: 'cautious' | 'normal' | 'aggressive'
  /** „Свара — нови правила със заместващи ботове“ — изключвател, default false. SERVER-AUTHORITATIVE; важи само за НОВОзапочнати мачове (започнатите пазят правилата си). */
  svaraBotRulesEnabled: boolean
  /** „Домино — нови мачове“ (Етап 9А) — авариен превключвател, default true. false → нови маси/сядане/старт се отказват и чакащите маси се затварят без удръжка; започналите мачове продължават. SERVER-AUTHORITATIVE; важи веднага. */
  dominoNewMatchesEnabled: boolean
  /** „Домино — Достъпно за всички“ — default false (само служебните роли). SERVER-AUTHORITATIVE; важи веднага; не отваря платените мачове. */
  dominoPublicAccessEnabled: boolean
  /** „Домино — платени мачове“ (Етап 10) — default false (преградата е затворена). SERVER-AUTHORITATIVE; важи веднага; за НОВИ маси/сядане/старт — започналите мачове се довършват. Не заобикаля ролите. */
  dominoPaidMatchesEnabled: boolean
  /** „Домино — цел в точки“ — цели числа 10..1000, default 50 (2 играча) / 100 (4 играча). SERVER-AUTHORITATIVE; важи само за мачове, които започват след промяната. */
  dominoTargetScore2Players: number
  dominoTargetScore4Players: number
  /** „VIP ограничения за общуване“ — ЕФЕКТИВНА стойност, default true. false = регистрираните без VIP пишат в Лафче/Теми и говорят в гласови маси (създаването на гласова маса и „Гледай“ остават VIP). SERVER-AUTHORITATIVE; важи веднага. */
  vipCommunicationRestrictionsEnabled: boolean
  /** UTC ISO на автоматичното възстановяване (само при изключени ограничения); null = до ръчно включване. SERVER-AUTHORITATIVE (бъдеще, най-много 365 дни напред). */
  vipCommunicationRestoreAt: string | null
}

export type AdminPaymentPeriodStats = {
  count: number
  totalCents: number
}

export type AdminVisitorSummary = {
  today: number
  yesterday: number
  last7days: number
  last30days: number
  newToday: number
  newYesterday: number
}

export type AdminViewLayoutPeriodCounts = {
  mobile: number
  desktop: number
}

export type AdminViewLayoutSummary = {
  today: AdminViewLayoutPeriodCounts
  yesterday: AdminViewLayoutPeriodCounts
  last7days: AdminViewLayoutPeriodCounts
  last30days: AdminViewLayoutPeriodCounts
}

export type AdminRegisteredProfilesStats = {
  total: number
  today: number
  yesterday: number
}

export type AdminRegisteredProfilesPeriod = 'today' | 'yesterday' | 'all'

export type AdminRegisteredProfileRow = {
  profileId: string
  username: string | null
  displayName: string
  createdAt: string
  email: string | null
  /** Само когато viewer-ът е пълен admin — виж handleAdminRegisteredProfilesListRequest в server/src/index.ts. */
  riskDetected?: boolean
  linkedProfilesCount?: number
  /**
   * false = linkedProfilesCount е груб/частичен (профилът е бил намерен
   * само indirectly, като linked partner на друг target) — UI НЕ трябва да
   * показва числото като точно. true/undefined = точен резултат.
   */
  riskCheckComplete?: boolean
}

/** Detailed "Свързани профили" ред — on-demand fetch при profile popup click (само пълен admin). */
export type AdminProfileLinkedProfileRow = {
  profileId: string
  username: string | null
  displayName: string
  sharedVisitorIdsCount: number
  sharedIpCount: number
}

export type AdminGamesPlayedStats = {
  /** Общо завършени мачове (Белот + Свара + Човече + Домино), без гост-пробните. */
  userGamesToday: number
  userGamesYesterday: number
  belotGamesToday?: number
  belotGamesYesterday?: number
  svaraGamesToday?: number
  svaraGamesYesterday?: number
  ludoGamesToday?: number
  ludoGamesYesterday?: number
  /** Етап 9Б: приключили мачове на Домино (анулираните не се броят). */
  dominoGamesToday?: number
  dominoGamesYesterday?: number
  guestTrialGamesToday: number
  guestTrialGamesYesterday: number
}

export type AdminStatsSnapshot = {
  onlineCount: number
  registeredProfiles: AdminRegisteredProfilesStats
  payments: {
    today: AdminPaymentPeriodStats
    yesterday: AdminPaymentPeriodStats
    last7days: AdminPaymentPeriodStats
    thisMonth: AdminPaymentPeriodStats
    allTime: AdminPaymentPeriodStats
  }
  visitors: AdminVisitorSummary
  viewLayout: AdminViewLayoutSummary
  gamesPlayed: AdminGamesPlayedStats
}

export type VisitorListPeriod = 'today' | 'yesterday' | '7d' | '30d'
export type VisitorListType = 'all' | 'guest' | 'registered'
export type VisitorDeviceFilter = 'all' | 'mobile' | 'desktop' | 'tablet' | 'unknown'
export type VisitorOsFilter = 'all' | 'android' | 'ios' | 'windows' | 'macos' | 'linux' | 'chromeos' | 'unknown'
export type AdminVisitorsView = 'visitors' | 'sources'

export type AdminVisitorSourceRow = {
  label: string
  visitors: number
  percent: number
}

export type AdminVisitorSourcesResult = {
  rows: AdminVisitorSourceRow[]
  total: number
}

export type AdminVisitorRow = {
  anonymousVisitorId: string
  isRegistered: boolean
  displayName: string | null
  email: string | null
  lastIpAddress: string | null
  lastDeviceType: string | null
  lastOsType: string | null
  firstSource: string | null
  firstReferrer: string | null
  firstSeenAt: string
  lastSeenAt: string
  pageViews: number
  reloads: number
}

export type AdminVisitorListResult = {
  rows: AdminVisitorRow[]
  total: number
}

export type CoinPackageStatus = 'active' | 'inactive'

export type CoinPackageSnapshot = {
  packageId: string
  packageKey: string
  title: string
  description: string
  yellowCoinsAmount: number
  priceCents: number
  currency: string
  status: CoinPackageStatus
  sortOrder: number
  showInLobby: boolean
  isTopOffer: boolean
}

export type CoinPackageInput = {
  packageId?: string | null
  /** Игнорирано от сървъра (server-side generated/preserved, виж coinPackageStore.ts's upsertPackage) — подавано само за structural съвместимост, frontend винаги изпраща ''. */
  packageKey: string
  title: string
  description: string
  yellowCoinsAmount: number
  priceCents: number
  currency: string
  status: CoinPackageStatus
  sortOrder: number
  showInLobby: boolean
  isTopOffer: boolean
}

export type VipPackageId = 'vip_30' | 'vip_180' | 'vip_365'

export type VipPackageSnapshot = {
  packageId: VipPackageId
  title: string
  days: number
  priceCents: number
  currency: string
}

export type VipPurchaseStatus = 'pending' | 'paid' | 'canceled' | 'failed'

export type VipPurchaseSnapshot = {
  purchaseId: string
  packageId: VipPackageId
  days: number
  priceCents: number
  currency: string
  provider: string
  providerCheckoutSessionId: string | null
  status: VipPurchaseStatus
  creditedAt: string | null
  vipGrantId: string | null
  createdAt: string
  updatedAt: string
  /** "Подари авоари" — non-null само за gift покупки. Виж server/src/db/vipPurchaseStore.ts VipPurchaseSnapshot. */
  recipientProfileId: string | null
  recipientDisplayNameSnapshot: string | null
  /** §3 в брифа — payer success modal текст, non-null само за paid gift покупки. Виж server/src/db/vipPurchaseStore.ts. */
  payerSuccessText: string | null
}

// Shop -> "Пакети" (X жълтици + X дни VIP = единична EUR цена) — DB-driven
// admin-configurable каталог, mirror на CoinPackageSnapshot/CoinPackageInput
// структурно (bundlePackageStore.ts на сървъра), plus vipDays поле.
export type BundlePackageStatus = 'active' | 'inactive'

export type BundlePackageSnapshot = {
  packageId: string
  packageKey: string
  title: string
  description: string
  yellowCoinsAmount: number
  vipDays: number
  priceCents: number
  currency: string
  status: BundlePackageStatus
  sortOrder: number
  /** `null` = "без избрана визия" (established default за legacy редове) — Shop resolve-ва fallback (виж bundlePackageVisualCatalog.ts), НИКОГА derive-нат от title/coins/sortOrder. */
  visualKey: BundlePackageVisualKey | null
}

export type BundlePackageInput = {
  packageId?: string | null
  /** Игнорирано от сървъра (server-side generated/preserved, виж shopBundlePackageStore.ts's upsertPackage) — подавано само за structural съвместимост с CoinPackageInput pattern-а. */
  packageKey: string
  title: string
  description: string
  yellowCoinsAmount: number
  vipDays: number
  priceCents: number
  currency: string
  status: BundlePackageStatus
  sortOrder: number
  /** `null` = "без избрана визия" — валидно. Непознат string се reject-ва server-side (400). */
  visualKey: string | null
}

export type BundlePurchaseStatus = 'pending' | 'paid' | 'canceled' | 'failed'

export type BundlePurchaseSnapshot = {
  purchaseId: string
  packageId: string | null
  packageKeySnapshot: string
  titleSnapshot: string
  yellowCoinsAmount: number
  vipDays: number
  priceCents: number
  currency: string
  provider: string
  providerCheckoutSessionId: string | null
  status: BundlePurchaseStatus
  creditedAt: string | null
  hiddenAt: string | null
  createdAt: string
  updatedAt: string
  /** "Подари авоари" — non-null само за gift покупки. Виж server/src/db/bundlePurchaseStore.ts BundlePurchaseSnapshot. */
  recipientProfileId: string | null
  recipientDisplayNameSnapshot: string | null
  /** §3 в брифа — payer success modal текст, non-null само за paid gift покупки. */
  payerSuccessText: string | null
}

export type BundleCheckoutResponse =
  | {
      ok: true
      checkoutUrl: string
      checkoutSessionId: string
      purchase: BundlePurchaseSnapshot
    }
  | {
      ok: false
      message: string
    }

export type MissionType =
  | 'win_games'
  | 'win_capot_games'
  | 'win_contra_games'
  | 'play_games'
  | 'announce_tersa'
  | 'announce_50'
  | 'announce_100'
  | 'announce_kare'
  | 'announce_belot'

export type MissionTemplateSnapshot = {
  missionId: string
  missionType: MissionType
  title: string
  targetCount: number
  rewardYellowCoins: number
  isActive: boolean
  isStaged: boolean
  sortOrder: number
}

export type MissionTemplateInput = {
  missionId?: string | null
  missionType: MissionType
  title: string
  targetCount: number
  rewardYellowCoins: number
  isStaged?: boolean
  sortOrder?: number
}

export type AdminMissionsResponse = {
  ok: true
  activeMissions: MissionTemplateSnapshot[]
  stagedMissions: MissionTemplateSnapshot[]
}

export type PlayerMissionProgressSnapshot = {
  progressId: string
  missionId: string
  missionType: MissionType
  title: string
  targetCount: number
  rewardYellowCoins: number
  progressCount: number
  isClaimed: boolean
  isCompleted: boolean
}

export type DailyMissionsResponse = {
  ok: true
  missions: PlayerMissionProgressSnapshot[]
  unclaimedCount: number
  date: string
}

export type CoinPurchaseStatus = 'pending' | 'paid' | 'canceled' | 'failed'

export type CoinPurchaseSnapshot = {
  purchaseId: string
  packageId: string | null
  packageKey: string
  title: string
  yellowCoinsAmount: number
  priceCents: number
  currency: string
  provider: string
  providerCheckoutSessionId: string | null
  status: CoinPurchaseStatus
  creditedAt: string | null
  hiddenAt: string | null
  createdAt: string
  updatedAt: string
  /** "Подари авоари" — non-null само за gift покупки. Виж server/src/db/coinPurchaseStore.ts CoinPurchaseSnapshot. */
  recipientProfileId: string | null
  recipientDisplayNameSnapshot: string | null
  /** §3 в брифа — payer success modal текст, non-null само за paid gift покупки. */
  payerSuccessText: string | null
}

export type CoinCheckoutResponse =
  | {
      ok: true
      checkoutUrl: string
      checkoutSessionId: string
      purchase: CoinPurchaseSnapshot
    }
  | {
      ok: false
      message: string
    }

export type CoinResumeCheckoutResponse =
  | {
      ok: true
      checkoutUrl: string
      purchase: CoinPurchaseSnapshot
    }
  | {
      ok: false
      message: string
    }

export type CoinHidePurchaseResponse =
  | {
      ok: true
      purchases: CoinPurchaseSnapshot[]
    }
  | {
      ok: false
      message: string
    }

export type ClientMessage =
  // Гласов чат — presence/lease (без токени).
  | VoicePresenceClientMessage
  | {
      type: 'ping'
    }
  | {
      type: 'create_room'
      displayName?: string
    }
  | {
      type: 'join_room'
      roomId: string
      displayName?: string
    }
  | {
      type: 'join_matchmaking'
      displayName?: string
      stake: MatchStake
    }
  | {
      type: 'join_guest_trial'
      stake: MatchStake
    }
  | {
      type: 'leave_matchmaking'
    }
  | {
      type: 'request_player_profile'
      roomId: string
      seat: Seat
    }
  | {
      type: 'resume_room'
      roomId: string
      reconnectToken: string
      silent?: boolean
      // Етап 2: предишната връзка на тази страница (тихо възстановяване) —
      // сървърът никога не измества друга жива сесия.
      reconnectOf?: string
      // Етап 0 (диагностика): номер на опита в текущото прекъсване — само за
      // сървърния лог [resume].
      reconnectAttempt?: number
      // Етап 4: собствените предишни опити в текущото прекъсване (сървърни proof-ове).
      priorAttempts?: Array<{ connectionId: string; proof: string }>
    }
  | {
      type: 'tournament_semifinal_result_acknowledge'
      tournamentId: string
      semifinalMatchId: string
    }
  | {
      type: 'leave_active_room'
      roomId: string
      acceptPenalty?: boolean
    }
  | {
      type: 'submit_bid_action'
      roomId: string
      action: ClientBidAction
    }
  | {
      type: 'submit_cut_index'
      roomId: string
      cutIndex: number
    }
  | {
      type: 'submit_play_card'
      roomId: string
      cardId: string
      declarationKeys?: string[]
    }
  | {
      // "Долу картите" — OK/X отговор на sweep offer-а.
      type: 'submit_sweep_decision'
      roomId: string
      decision: 'accept' | 'decline'
    }
  | {
      type: 'resume_human_control'
      roomId: string
    }
  | {
      type: 'submit_partner_rating'
      roomId: string
      ratingValue: number
      requestId: string
    }
  | {
      type: 'request_replay'
      roomId: string
    }
  | {
      type: 'request_leave_match'
      roomId: string
    }
  | {
      type: 'send_emoji_reaction'
      roomId: string
      emojiId: string
    }
  | {
      type: 'send_phrase_reaction'
      roomId: string
      phraseId: string
    }
  | {
      type: 'send_table_gift'
      roomId: string
      recipientProfileId: string
      giftItemId: string
      requestId: string
    }
  | {
      type: 'create_private_room'
      stake: MatchStake
      isLocked: boolean
      waitMinutes: 5 | 10 | 15 | 30
      manualStart?: boolean
      humanTurnTimeoutMs?: HumanTurnTimeoutMs
      invitePartner?: boolean
      /** Гласов чат (Етап 4) — само VIP; липсващо = false. */
      voiceEnabled?: boolean
      displayName?: string
    }
  | {
      type: 'join_private_room'
      privateRoomId: string
      team: Team
      slotIndex: 0 | 1
      displayName?: string
    }
  | {
      type: 'leave_private_room'
    }
  | {
      type: 'invite_to_private_room'
      toProfiles: Array<{ profileId: string; displayName: string }>
    }
  | {
      type: 'cancel_private_room_invite'
      inviteId: string
    }
  | {
      type: 'invite_private_room_partner'
      toProfileId: string
    }
  | {
      type: 'cancel_private_room_partner_invite'
    }
  | {
      type: 'release_private_room_partner_seat'
    }
  | {
      type: 'dismiss_private_room_partner_notice'
    }
  | {
      type: 'respond_private_room_invite'
      inviteId: string
      accept: boolean
    }
  // Етап 2 „приоритет на турнирите“: отговор на tournament_start_warning.
  | {
      type: 'resolve_tournament_start_warning'
      warningId: string
      decision: 'continue' | 'cancel'
    }
  | {
      type: 'request_private_rooms_list'
    }
  | { type: 'request_ludo_rooms_list' }
  // Домино (Етап 5В; затворен тестов достъп): лоби и чакални. Чатът и поканите са общите table_chat_* / table_invite_* с gameId 'domino'.
  | DominoLobbyOutgoingMessage
  | DominoMatchOutgoingMessage
  | { type: 'create_ludo_room'; stake: MatchStake; playerCount: 2 | 4; manualStart: boolean; locked?: true; waitMinutes?: TableWaitMinutesOption; turnSeconds?: TableTurnSecondsOption; voiceEnabled?: true }
  | { type: 'join_ludo_room'; ludoRoomId: string }
  | { type: 'leave_ludo_room' }
  | { type: 'kick_from_ludo_room'; profileId: string }
  | { type: 'start_ludo_room' }
  | { type: 'ludo_game_state_request' }
  | { type: 'ludo_match_status_request'; matchId: string }
  | { type: 'leave_ludo_match'; matchId: string; source?: LudoLeaveSource }
  | { type: 'ludo_roll_request'; matchId: string; expectedRevision: number }
  | { type: 'ludo_move_request'; matchId: string; expectedRevision: number; slot: LudoPieceSlot }
  | { type: 'ludo_reclaim_request'; matchId: string; expectedRevision: number }
  | { type: 'send_ludo_emoji_reaction'; matchId: string; emojiId: string }
  // Готова фраза — mirror на send_phrase_reaction (Белот), id от
  // LUDO_PHRASE_REACTIONS каталога (ludoPhraseReactions.ts).
  | { type: 'send_ludo_phrase_reaction'; matchId: string; phraseId: string }
  // In-game gift — mirror на send_table_gift по-горе, matchId вместо roomId.
  | { type: 'send_ludo_gift'; matchId: string; recipientProfileId: string; giftItemId: string; requestId: string }
  // Spectator mode ("Гледай", Phase 2) — mirror на server-а (виж
  // server/src/protocol/messageTypes.ts Phase 1).
  | { type: 'watch_ludo_match'; matchId: string }
  | { type: 'unwatch_ludo_match'; matchId: string }
  // Свара (Етап 2Б.3.7.2) — mirror 1:1 на server/src/games/svara/protocol/
  // svaraLobbyProtocol.ts::SvaraLobbyClientMessage. Достъпно само зад
  // SVARA_TEST_ENABLED + тестовите роли (виж svaraAccess.ts); сървърът е
  // единственият авторитет за маси/карти/банки — тук само транспортни типове.
  | { type: 'request_svara_tables_list' }
  /** Етап 6Б6Б: само броячът на чакащите маси — само при connected.svaraWaitingTablesCount (стар сървър не го познава). */
  | { type: 'subscribe_svara_waiting_tables_count' }
  | { type: 'create_svara_table'; requestId: string; capacity: 2 | 3 | 4; entryFee: number; entryPercent: SvaraEntryPercent; startMode: SvaraStartMode; locked?: true; waitMinutes?: TableWaitMinutesOption; turnSeconds?: TableTurnSecondsOption; voiceEnabled?: true }
  | { type: 'join_svara_table'; matchId: string; requestId: string; seat?: number }
  | { type: 'leave_svara_table'; matchId: string; requestId: string }
  | { type: 'start_svara_table'; matchId: string; requestId: string }
  /** Отстраняване на играч от чакаща маса с ръчен старт — само създателят; сървърът проверява всичко. */
  | { type: 'remove_svara_table_player'; matchId: string; requestId: string; targetProfileId: string }
  // Етап 5: общите покани за заключени маси (Етап 3А, сървърът — tableInviteService.ts).
  | { type: 'invite_to_table'; gameId: TableInviteGameId; tableId: string; toProfileIds: string[] }
  | { type: 'cancel_table_invite'; gameId: TableInviteGameId; inviteId: string }
  | { type: 'respond_table_invite'; gameId: TableInviteGameId; inviteId: string; accept: boolean }
  | { type: 'request_table_invite_state'; gameId: TableInviteGameId }
  // ВРЕМЕННО — тестови ботове за Свара (docs/svara-test-bots-local.md); сървърът проверява правото.
  | { type: 'fill_svara_table_with_bots'; matchId: string; requestId: string }
  | { type: 'request_svara_table_state'; matchId: string }
  /** Наблюдение („Гледай“) — сървърът проверява достъпа. */
  | { type: 'watch_svara_table' | 'unwatch_svara_table'; matchId: string; requestId: string }
  /** Подарък в играта — сървърът проверява участниците и плащането (общата услуга). */
  | { type: 'send_svara_gift'; matchId: string; recipientProfileId: string; giftItemId: string; requestId: string }
  | { type: 'submit_svara_command'; matchId: string; commandId: string; expectedRevision: number; context?: SvaraCommandContext; command: SvaraParticipantCommand }
  | {
      // "Играещи"/"Приключили" табове — виж PrivateGamesListMessage.
      type: 'request_private_games_list'
    }
  // Belot Spectator Mode ("Гледай", Phase 2A/2C/3A) — mirror на server-а
  // (server/src/protocol/messageTypes.ts). Spectator НИКОГА не използва
  // join_room/resume_room/leave_active_room — само тези два типа.
  | { type: 'watch_belot_room'; roomId: string }
  | { type: 'unwatch_belot_room'; roomId: string }
  // "Турнирни срещи" — live резултати за ЕДИН турнир; token идва от
  // TournamentDetailSnapshot.matchesLiveToken.
  | { type: 'subscribe_tournament_matches'; tournamentId: string; token: string }
  | { type: 'unsubscribe_tournament_matches'; tournamentId: string }
  | {
      // "Играещи"/"Приключили" табове за /games/ludo — виж LudoGamesListMessage.
      type: 'request_ludo_games_list'
    }
  | {
      type: 'add_bot_to_private_room_team'
      team: Team
    }
  | {
      type: 'remove_bot_from_private_room_team'
      team: Team
    }
  | {
      type: 'start_private_room'
    }
  | {
      type: 'kick_from_private_room'
      team: Team
      slotIndex: 0 | 1
    }
  | {
      type: 'subscribe_private_room_chat'
      privateRoomId: string
    }
  | {
      type: 'unsubscribe_private_room_chat'
      privateRoomId: string
    }
  | {
      type: 'send_private_room_chat_message'
      privateRoomId: string
      body: string
      requestId?: string
    }
  // Етап 6: общият чат на масата (Свара).
  | { type: 'subscribe_table_chat' | 'unsubscribe_table_chat'; gameId: string; tableId: string }
  | { type: 'send_table_chat_message'; gameId: string; tableId: string; body: string; requestId?: string }
  | {
      type: 'subscribe_lobby_chat'
    }
  | {
      type: 'unsubscribe_lobby_chat'
    }
  | {
      type: 'send_lobby_chat_message'
      body: string
      requestId?: string
    }
  | {
      type: 'subscribe_topic_messages'
      topicId: string
      /** Задължителен gap-closing cursor — виж Етап 2 брифа т.1. 0 за тема без позната история. */
      afterSeq: number
    }
  | {
      type: 'unsubscribe_topic_messages'
      topicId: string
    }
  | {
      type: 'send_topic_message'
      topicId: string
      body: string
      /** Задължителен (за разлика от lobby chat) — единствен ack-correlation механизъм. */
      requestId: string
      /** Base64 data URL на избраната снимка (attachment feature) — опционален, max 1/съобщение. */
      imageDataUrl?: string
    }
  | {
      type: 'send_topic_reply'
      topicId: string
      parentMessageId: string
      body: string
      requestId: string
      imageDataUrl?: string
    }
  | {
      type: 'toggle_topic_message_like'
      messageId: string
      requestId: string
    }
  | {
      type: 'create_topic'
      title: string
      requestId: string
    }
  | {
      type: 'subscribe_topics_directory'
    }
  | {
      type: 'unsubscribe_topics_directory'
    }
  | {
      type: 'subscribe_ad_campaign_management'
    }
  | {
      type: 'unsubscribe_ad_campaign_management'
    }
  | {
      type: 'request_pending_ad_campaigns'
    }
  | {
      type: 'request_shop_banner_offers'
    }
  | {
      type: 'ack_mute_end_notice'
      noticeId: string
    }
  | {
      type: 'ad_campaign_mark_shown'
      dispatchId: string
    }
  | {
      type: 'ad_campaign_dismiss'
      dispatchId: string
    }
  | {
      type: 'ad_campaign_click'
      dispatchId: string
    }
  | {
      // Фаза 6 (Белот) / Фаза 7 (Ludo разширение) — виж
      // server/src/protocol/messageTypes.ts ClientMessage::
      // request_campaign_match_credit doc коментара за пълния security
      // rationale (read-only, profileId се резолюва сървърно от
      // connection-а, roomId тук е само query key — за Ludo носи
      // snapshot.matchId) и за matchEndedAt anti-staleness
      // discriminator-а (само за gameKind:'belot' — Ludo matchId вече е
      // match-unique, никога не се нуждае от него).
      // „Свара“ — като Ludo: roomId носи matchId, без matchEndedAt.
      // „Домино“ (Етап 9Б) — същото: roomId носи matchId, без matchEndedAt.
      type: 'request_campaign_match_credit'
      gameKind: 'belot' | 'ludo' | 'svara' | 'domino'
      roomId: string
      matchEndedAt?: number
    }

export type PrivateRoomOccupantSnapshot = {
  profileId: string | null
  displayName: string
  avatarUrl: string | null
  level: number | null
  rankTitle: string | null
  isHost: boolean
  isBot: boolean
}

export type PrivateRoomSlotSnapshot = {
  team: Team
  slotIndex: 0 | 1
  occupant: PrivateRoomOccupantSnapshot | null
}

export type LudoRoomPlayerSnapshot = {
  profileId: string
  displayName: string
  avatarUrl: string | null
  isHost: boolean
}

export type LudoRoomSnapshot = {
  id: string
  stake: MatchStake
  playerCount: 2 | 4
  manualStart: boolean
  players: LudoRoomPlayerSnapshot[]
  createdAt: number
  canManualStart: boolean
  /** Етап 3В/4: време за избор на ход (s); липсва при по-стар сървър → 15. */
  turnSeconds?: TableTurnSecondsOption
  /** Етап 4: заключена стая (Етап 3А). */
  locked?: true
  /** Етап 4: срокът за изчакване — само при избран срок; абсолютен сървърен момент (ms). */
  waitMinutes?: TableWaitMinutesOption
  expiresAt?: number
  /** Етап 7: стаята е с VIP гласов чат (знак в списъка). */
  voiceChat?: true
  /** Етап 7: гласовата маса — само в ludo_room_updated към седнал участник. */
  voiceTableId?: string
}

/** Етап 3Б/3В/4: стойностите от общата форма „Нова маса“ (Свара и Човече). */
export type TableWaitMinutesOption = 5 | 10 | 15 | 30
export type TableTurnSecondsOption = 15 | 20 | 30
/** voiceEnabled (Етап 6/7) — „Свара“ и „Човече“; липсва/false → без глас. */
export type TableCreateSettings = { locked: boolean; waitMinutes: TableWaitMinutesOption; turnSeconds: TableTurnSecondsOption; voiceEnabled?: boolean }

// ─── Свара (Етап 2Б.3.7.2) ──────────────────────────────────────────────────
// Клиентски типове, mirror 1:1 на сървърния протокол (НЕ отделен модел на
// engine state): server/src/games/svara/protocol/svaraLobbyProtocol.ts и
// svaraSnapshotProtocol.ts. Сървърът остава единственият авторитет — тук
// само транспортните форми на вече построените от него публични полета.
// Чуждите/непогледнати карти никога не достигат до тук (сървърният builder
// изрично ги пропуска); клиентът не прави собствена видимост/engine логика.

export type SvaraEntryPercent = 1 | 2 | 3 | 5
export type SvaraStartMode = 'auto' | 'manual'
export type SvaraSeatStatus = 'active' | 'absent' | 'exited' | 'eliminated'
/** Самите карти — опаково за клиента (напр. "7S", "AH"); не се парсират тук. */
export type SvaraCardCode = string

export type SvaraPublicTable = {
  matchId: string
  phase: 'lobby' | 'in-progress' | 'finished' | 'closed'
  capacity: 2 | 3 | 4
  creatorId: string
  startMode: SvaraStartMode
  entryFee: number
  entryPercent: SvaraEntryPercent
  startingChips: number
  entryChips: number
  /** seat — номерът на мястото (0..capacity-1) от сървъра; липсва при по-стар сървър (тогава — индексът). */
  players: Array<{ playerId: string; status: SvaraSeatStatus; seat?: number; displayName?: string | null; avatarUrl?: string | null
    /** Полът на профила (както RoomSeatSnapshot.gender в Белот) — избира мъжки/женски глас. */
    gender?: PlayerGender | null
    /** ВРЕМЕННО — тестови ботове: сървърно обозначение (само представяне). */
    isBot?: boolean }>
  /** ВРЕМЕННО — тестови ботове: сървърът го праща само на получател с право на „Запълни с ботове“. */
  testBotFill?: boolean
  /** Етап 3В.2: наградата за победителя, изчислена от сървъра (null/липсва — не се показва). */
  prizeAmount?: number | null
  /** Финансовият резултат на приключил платен мач (сървърен; виж server SvaraPublicTable.payout). */
  payout?: { status: 'paid' | 'held' | 'pending' | 'refunded'; winnerId: string | null; amount: number | null }
  /** Етап 3В.2: true — платена маса. */
  paid?: boolean
  /** Етап 3В: време за действие при ход (s); липсва при по-стар сървър → 15. */
  turnSeconds?: TableTurnSecondsOption
  /** Етап 4: заключена чакаща маса (Етап 3А). */
  locked?: true
  /** Етап 4: срокът за изчакване на чакащата маса — само при избран срок; абсолютен сървърен момент (ms). */
  waitMinutes?: number
  waitExpiresAt?: number
  /** Етап 6: масата е с гласов чат. */
  voiceChat?: true
  /** Етап 6: гласовата маса — сървърът я праща само на участник с право на глас (активен/„Липсва“). */
  voiceTableId?: string
}

export type SvaraBettingAction =
  | { kind: 'fold' | 'call' | 'all-in' | 'no-bet' | 'stay-blind' }
  | { kind: 'bet' | 'blind-bet'; total: number }

/** Етап 6: идентичността на възможността, за която е командата (от snapshot.you.commandContext). */
export type SvaraCommandContext = { roundId: string; actionVersion: number }

/** Само тези участнически команди са позволени през submit_svara_command. */
export type SvaraParticipantCommand =
  | { type: 'look' }
  | { type: 'act'; action: SvaraBettingAction }
  | { type: 'svara-join' }
  | { type: 'svara-decline' }
  | { type: 'request-return' }
  | { type: 'exit' }
  | { type: 'reveal-cards' }
  | { type: 'hide-cards' }

export type SvaraBettingOptions = {
  canAct: boolean
  fold: boolean
  noBet: boolean
  call: number | null
  bet: { min: number; max: number } | null
  blindBet: { min: number; max: number } | null
  /** Пълният целеви общ залог при ол-ин (voluntary + stack), НЕ булев флаг — виж server/src/games/svara/engine/svaraBetting.ts's SvaraBettingOptions. */
  allIn: number | null
  lookRequired: boolean
  /** „Оставам на тъмно“ (27.11.2026): двойният тъмен залог вече е равен на текущия; липсва при стари сървъри. */
  stayBlind?: boolean
}

export type SvaraSnapshotSeat = {
  seatIndex: number
  playerId: string
  status: SvaraSeatStatus
  stack: number
  isDealer: boolean
  isToAct: boolean
  inRound: boolean
  folded: boolean
  allIn: boolean
  /** Брой карти в ръката (без самите карти) — публично видимо за всички. */
  cardCount: number
  roundContribution: number
  /** Общият бюджет за отсъствие (6 мин за мача): сървърният момент на изчерпване, само докато тече. */
  absenceDeadlineAt?: number
  /** Етап 6 (само мачове по новите правила): мястото се управлява от заместващ бот — публично за всички. Липсва при стари мачове/сървъри. */
  botControlled?: boolean
}

/** Етап 6: разпределянето на чиповете на напусналия (двусекундната пауза) — само представяне; чиповете са вече преместени от сървъра. */
export type SvaraSnapshotExitDistribution = {
  leaverId: string
  free: number
  transfers: Array<{ playerId: string; amount: number }>
  remainder: number
  remainderTo: string | null
}
export type SvaraSnapshotPause = { id: string; distributions: SvaraSnapshotExitDistribution[] }

export type SvaraSnapshotAction = {
  playerId: string
  kind: SvaraBettingAction['kind'] | 'forced-fold'
  total: number
  added: number
  allIn: boolean
  blind: boolean
}

export type SvaraSnapshotPotLayer = {
  index: number
  amount: number
  kind: 'uncalled' | 'contested'
  eligible: string[]
}

export type SvaraSnapshotBettingRound = {
  kind: 'ordinary' | 'svara'
  roundId: string
  dealerId: string
  potId: string | null
  participants: string[]
  currentBet: number
  blind: { status: 'available' | 'active' | 'closed'; lastBlindTotal: number }
  /** 27.11.2026: играчите на тъмно, чийто залог се брои двойно (currentBet е в светла стойност). */
  blindPlayers?: string[]
  carriedIn: number
  potTotal: number
  provisionalPots: SvaraSnapshotPotLayer[]
  isFourthHeadsUp: boolean
  noBetAllowed: boolean
  actions: SvaraSnapshotAction[]
  /** 2Б.3.7.4Б: тече ли сървърната фаза на представяне на раздаването (Вход + карти). */
  dealing: boolean
}

/** 2Б.3.7.6А §7 — една стъпка от последователното изплащане на показаното сравняване. */
export type SvaraSnapshotPayoutStep = {
  stepId: string
  potId: string
  isMain: boolean
  amount: number
  winners: string[]
  share: number | null
  removed: number
  sequence: number
}

export type SvaraSnapshotRound =
  | SvaraSnapshotBettingRound
  | { kind: 'svara-joining'; roundId: string; potId: string; fee: number; joiners: string[]; closed: boolean;
      decisions: Array<{ playerId: string; status: 'undecided' | 'joined' | 'declined' }> }
  | { kind: 'allin-svara'; roundId: string; potIds: string[]; iteration: number }
  /** Избор „Покажи“/„Скрий“ (Етап 2Б.3.7.1) — cards/handPoints само след 'revealed'. */
  | { kind: 'reveal-choice'; roundId: string; winnerId: string; decision: 'pending' | 'revealed'; cards: SvaraCardCode[] | null; handPoints: number | null }
  /**
   * 2Б.3.7.6А — истинско showdown (2+ сравняващи играчи, без избор). Картите
   * и точките на ВСИЧКИТЕ сравняващи се са публични за всички на масата,
   * щом този round kind съществува — за разлика от историята (виж
   * SvaraSnapshotHistoryRecord), където никога не се изпращат.
   */
  | {
      kind: 'showdown-display'
      roundId: string
      dealerId: string | null
      comparedPlayers: string[]
      cards: Record<string, SvaraCardCode[]>
      comparisonPoints: Record<string, number>
      payout: SvaraSnapshotPayoutStep[]
      svaraTie: boolean
      displayPhase: 'showdown' | 'payout'
    }

export type SvaraSnapshotLockedPot = {
  potId: string
  kind: 'ordinary' | 'allin'
  amount: number
  eligible: string[]
  isMain: boolean
  continuation: number
}

export type SvaraSnapshotPotOutcome =
  | { kind: 'uncalled-return'; playerId: string }
  | { kind: 'awarded'; winner: string; byShowdown: boolean }
  | { kind: 'locked'; lockedPotId: string; tiedPlayers: string[]; lockKind: 'ordinary' | 'allin' }
  | { kind: 'carried'; carryId: string }
  | { kind: 'split'; tiedPlayers: string[]; share: number; removed: number }

export type SvaraSnapshotHistoryRecord = {
  roundId: string
  kind: 'ordinary' | 'svara' | 'allin-svara'
  dealerId: string | null
  participants: string[]
  folded: string[]
  contributions: Array<{ playerId: string; amount: number }>
  anyVoluntaryBet: boolean
  pots: Array<{ potId: string; source: 'round' | 'locked'; amount: number; eligible: string[]; outcome: SvaraSnapshotPotOutcome }>
}

/** Собствен индивидуален snapshot, построен от сървъра само за доверения зрител. */
export type SvaraMatchSnapshotMessage = {
  type: 'svara_match_snapshot'
  protocolVersion: number
  matchId: string
  /** Монотонен брой приложени команди — за подреждане/игнориране на остарели snapshot-и. */
  revision: number
  phase: 'lobby' | 'in-progress' | 'finished' | 'closed'
  table: {
    capacity: 2 | 3 | 4
    startMode: SvaraStartMode
    creatorId: string
    entryFee: number
    entryPercent: SvaraEntryPercent
    startingChips: number
    entryChips: number
    /** Етап 3В: време за действие при ход (s); липсва при по-стар сървър → 15. */
    turnSeconds?: TableTurnSecondsOption
    /** Динамично анте: срок на следващото времево увеличение и момент на последната промяна (сървърно време). */
    ante?: { nextIncreaseAt: number | null; changedAt: number | null }
  }
  seats: SvaraSnapshotSeat[]
  dealerId: string | null
  toActId: string | null
  you: {
    playerId: string
    seatIndex: number
    status: SvaraSeatStatus
    looked: boolean
    returnPending: boolean
    svaraDecision: 'joined' | 'declined' | 'undecided' | null
    /** Собствените карти — само след „поглеждане“/автоматично разкриване; иначе null. */
    cards: SvaraCardCode[] | null
    /** Бройките на собствените карти (сървърната оценка) — само когато `cards` са видими. */
    handPoints?: number | null
    betting: SvaraBettingOptions | null
    /** Само за самия победител, докато изборът „Покажи“/„Скрий“ чака. */
    revealChoice: { canDecide: boolean } | null
    /** Етап 6 (само новите правила): ботът играе вместо играча — показва се „Върни се в играта“. */
    botControlled?: boolean
    /** Етап 6 (само новите правила): напускането сега отнема наградата на играча (предупреждението в диалога, R25). */
    exitForfeitsReward?: boolean
    /** Етап 6 (само новите правила): идентичността на текущата възможност — връща се в `context` на командата (закъсняла команда, решение 6). */
    commandContext?: { roundId: string; actionVersion: number } | null
  }
  /** Етап 6 (само новите правила): двусекундната пауза след напускане; null — няма. */
  pause?: SvaraSnapshotPause | null
  round: SvaraSnapshotRound | null
  lockedPots: SvaraSnapshotLockedPot[]
  carriedTotal: number
  removedChips: number
  totalChips: number
  history: { totalRounds: number; showdownReveal: 'withheld'; recent: SvaraSnapshotHistoryRecord[] }
  result: {
    finished: boolean
    closed: boolean
    winnerId: string | null
    aborted: boolean
    reason: 'prolonged-absence' | 'all-absent' | 'opponent-left' | null
    message: string | null
    /** Етап 6 (само новите правила): кой е напуснал, когато мачът свърши с 'opponent-left'. */
    leftPlayerId?: string | null
  }
}

export type SvaraDeadlineKind = 'dealing' | 'turn' | 'svara-joining' | 'presence-wait' | 'reveal-choice' | 'reveal-display' | 'showdown-display' | 'payout-display' | 'exit-pause'
export type SvaraDeadlineInfo = { kind: SvaraDeadlineKind; deadlineAt: number; remainingMs: number; playerId: string | null }

export type SvaraLobbyErrorCode =
  | 'feature_disabled' | 'unauthenticated' | 'forbidden_role'
  | 'invalid_input' | 'match_not_found' | 'already_seated' | 'table_full'
  | 'not_a_participant' | 'not_allowed' | 'wrong_phase' | 'command_id_conflict'
  | 'other_game_commitment' | 'svara_commitment' | 'server_unavailable'
  | 'stale_action' | 'invalid_action' | 'not_your_turn' | 'insufficient_chips' | 'look_required'
  | 'player_absent' | 'dealing_in_progress' | 'insufficient_coins' | 'paid_unavailable'
  // Етап 6 (новите правила): заместен от бот / двусекундната пауза след напускане.
  | 'player_bot_controlled' | 'match_paused'
  | 'insufficient_entry_balance' | 'seat_released_insufficient_balance' | 'table_closed_insufficient_balance'
  // Етап 6: гласова маса не може да бъде резервирана — масата не е създадена.
  | 'voice_unavailable'
  // Наблюдение („Гледай“) — VIP функция: без активен VIP сървърът отказва.
  | 'vip_required'
  // Отстранен от създателя на тази маса — без повторно сядане, докато масата съществува.
  | 'removed_from_table'

export type PrivateRoomSnapshot = {
  id: string
  kind: 'open' | 'locked'
  stake: MatchStake
  // Винаги дължина 4, фиксиран ред A0,A1,B0,B1.
  slots: PrivateRoomSlotSnapshot[]
  createdAt: number
  expiresAt: number
  manualStart: boolean
  // "Време за реакция" (ms). Optional — стар сървър по време на deploy не го праща.
  humanTurnTimeoutMs?: number
  canManualStart: boolean
  // "Покани партньор". Optional — стар сървър по време на deploy не го праща.
  partnerReservation?: PrivateRoomPartnerReservationSnapshot | null
  // Гласов чат (Етап 2б). voiceTableId идва само към седнал играч.
  voiceEnabled?: boolean
  voiceTableId?: string | null
  // "Поканен си" — само за получателя: заключена маса с приета от него покана,
  // на която в момента не седи. Сървърът проверява правото при сядане.
  // Optional — стар сървър по време на deploy не го праща.
  viewerInvited?: boolean
  // Само към седнал играч: профилите, които ТОЙ е поканил и още не са
  // отговорили (бутонът "Изпратена"). Липсва -> клиентът не пипа маркировката.
  ownPendingInviteProfileIds?: string[]
}

export type PrivateRoomPartnerReservationSnapshot = {
  team: Team
  slotIndex: 0 | 1
  invitePending: boolean
  // Само в snapshot-а към домакина (собственика на резервацията).
  invite: { inviteId: string; toProfileId: string; toDisplayName: string; expiresAt: number } | null
  // Изходът на последната покана (само към домакина) — глобалното известие.
  // Optional — стар сървър не го праща.
  notice?: PrivateRoomPartnerNoticeSnapshot | null
}

export type PrivateRoomPartnerNoticeSnapshot = {
  kind: 'declined' | 'expired' | 'unavailable' | 'accepted'
  toDisplayName: string
  createdAt: number
}

export type RoomSeatSnapshot = {
  seat: Seat
  /** null за празно място или бот — само реални профили могат да получат подарък. */
  profileId: string | null
  displayName: string
  isOccupied: boolean
  isBot: boolean
  isControlledByBot: boolean
  isConnected: boolean
  avatarUrl: string | null
  level: number | null
  rankTitle: string | null
  skillRating: number | null
  gender: PlayerGender | null
}

export type RoomGamePhaseSnapshot =
  | 'bootstrap'
  | 'cutting'
  | 'bidding'
  | 'playing'
  | 'scoring'
  | 'finished'

export type RoomAuthoritativePhaseSnapshot =
  | 'new-game'
  | 'choose-first-dealer'
  | 'cutting'
  | 'cut-resolve'
  | 'deal-first-3'
  | 'deal-next-2'
  | 'bidding'
  | 'deal-last-3'
  | 'playing'
  | 'scoring'
  | 'next-round'
  | 'match-ended'

export type RoomCuttingSnapshot = {
  cutterSeat: Seat | null
  selectedCutIndex: number | null
  deckCount: number
  canSubmitCut: boolean
}

export type RoomBidActionSnapshot =
  | { type: 'pass' }
  | { type: 'suit'; suit: 'clubs' | 'diamonds' | 'hearts' | 'spades' }
  | { type: 'no-trumps' }
  | { type: 'all-trumps' }
  | { type: 'double' }
  | { type: 'redouble' }

export type RoomBidEntrySnapshot = {
  seat: Seat
  action: RoomBidActionSnapshot
}

export type RoomWinningBidSnapshot = {
  seat: Seat
  contract: 'suit' | 'no-trumps' | 'all-trumps'
  trumpSuit: 'clubs' | 'diamonds' | 'hearts' | 'spades' | null
  doubled: boolean
  redoubled: boolean
} | null

export type RoomValidBidActionsSnapshot = {
  pass: boolean
  suits: { clubs: boolean; diamonds: boolean; hearts: boolean; spades: boolean }
  noTrumps: boolean
  allTrumps: boolean
  double: boolean
  redouble: boolean
}

export type RoomBiddingSnapshot = {
  currentBidderSeat: Seat | null
  canSubmitBid: boolean
  entries: RoomBidEntrySnapshot[]
  winningBid: RoomWinningBidSnapshot
  validActions: RoomValidBidActionsSnapshot | null
}

export type RoomCardSnapshot = {
  id: string
  suit: 'clubs' | 'diamonds' | 'hearts' | 'spades'
  rank: '7' | '8' | '9' | '10' | 'J' | 'Q' | 'K' | 'A'
}

export type RoomPlayCardSnapshot = {
  seat: Seat
  card: RoomCardSnapshot
}

export type RoomCompletedTrickSnapshot = {
  trickIndex: number
  leaderSeat: Seat
  plays: RoomPlayCardSnapshot[]
  winnerSeat: Seat
}

export type RoomDeclarationSnapshot = {
  seat: Seat
  team: Team
  type: 'sequence' | 'square' | 'belote'
  publicLabel: string
  // Публична проекция от сървъра: null само за Каре с още неизиграна карта
  // (стойността издава ранга); cards/cardIds съдържат само изиграни карти.
  // При scoring всичко е изиграно -> пълна metadata.
  points: number | null
  cards: RoomCardSnapshot[]
  cardIds: string[]
  suit: 'clubs' | 'diamonds' | 'hearts' | 'spades' | null
  highRank: '7' | '8' | '9' | '10' | 'J' | 'Q' | 'K' | 'A' | null
  declaredAtTrickIndex: number
  announced: boolean
  valid: boolean
}

export type RoomSweepOfferSnapshot = {
  seat: Seat
  expiresAt: number
}

export type RoomSweepAutoCreditedBeloteSnapshot = {
  seat: Seat
  team: Team
  suit: 'clubs' | 'diamonds' | 'hearts' | 'spades'
}

export type RoomSweepResolutionSnapshot = {
  winnerSeat: Seat
  winnerTeam: Team
  throwOrder: Seat[]
  handsAtResolution: Record<Seat, RoomCardSnapshot[]>
  autoCreditedBelotes: RoomSweepAutoCreditedBeloteSnapshot[]
  resolvedAt: number
}

export type RoomPlayingSnapshot = {
  winningBid: RoomWinningBidSnapshot
  currentTurnSeat: Seat | null
  currentTrickPlays: RoomPlayCardSnapshot[]
  completedTricksCount: number
  latestCompletedTrick: RoomCompletedTrickSnapshot | null
  validCardIds: string[] | null
  // "Долу картите" — sweepOffer е seat-gated (само за offered seat-а);
  // sweepResolution НЕ е seat-gated (всички играчи виждат reveal анимацията).
  sweepOffer: RoomSweepOfferSnapshot | null
  sweepResolution: RoomSweepResolutionSnapshot | null
}

export type RoomTeamPointsSnapshot = {
  teamA: number
  teamB: number
}

export type RoomScoringSnapshot = {
  winningBid: RoomWinningBidSnapshot
  rawHandPoints: RoomTeamPointsSnapshot
  rawHandTricksWon: RoomTeamPointsSnapshot
  declarationPoints: RoomTeamPointsSnapshot
  belotePoints: RoomTeamPointsSnapshot
  sumPoints: RoomTeamPointsSnapshot
  officialRoundPoints: RoomTeamPointsSnapshot
  matchTotals: RoomTeamPointsSnapshot
  // Висящите за следващото раздаване — НЕ присъдените в това.
  carryOver: RoomTeamPointsSnapshot
  // Висящите, присъдени в това раздаване (вече включени в officialRoundPoints).
  // Optional — по-стар сървър не го изпраща.
  awardedCarryOver?: RoomTeamPointsSnapshot
  isCapotRound: boolean
  isNonCapotRound: boolean
  outcomeLabel: string
  outcomeShortLabel: string
  counterMultiplier: number
}

export type RoomMatchEndedSnapshot = {
  winnerTeam: Team
  targetScore: number
  finalScore: RoomTeamPointsSnapshot
  endedAt: number
  replayVotes: Seat[]
  leaveVotes: Seat[]
  awardedPrizeAmount: number | null
}

export type RoomScoreSnapshot = {
  match: RoomTeamPointsSnapshot
}

export type RoomGameSnapshot = {
  phase: RoomGamePhaseSnapshot | null
  authoritativePhase: RoomAuthoritativePhaseSnapshot | null
  timerDeadlineAt: number | null
  // "Време за реакция" — пълната продължителност на човешки ход (ms).
  // Optional за съвместимост със стар сървър по време на deploy; липсващ =
  // DEFAULT_HUMAN_TURN_TIMEOUT_MS (виж resolveHumanTurnTimeoutMs).
  humanTurnTimeoutMs?: number
  // Server Date.now() при построяване на snapshot-а (clock offset sample).
  serverNow?: number
  dealerSeat: Seat | null
  firstDealSeat: Seat | null
  cutting: RoomCuttingSnapshot | null
  bidding: RoomBiddingSnapshot | null
  playing: RoomPlayingSnapshot | null
  scoring: RoomScoringSnapshot | null
  matchEnded: RoomMatchEndedSnapshot | null
  declarations: RoomDeclarationSnapshot[]
  score: RoomScoreSnapshot
  handCounts: Record<Seat, number>
  ownHand: RoomCardSnapshot[]
  /** Ключовете на вече записаните обяви на собственото място (вкл. от бот). Само за собственика. */
  ownDeclarationKeys?: string[]
}

export type ConnectedMessage = {
  type: 'connected'
  clientId: string
  message: string
  /** Непрозрачен идентификатор на backend процеса; липсва при стар сървър. */
  serverInstanceId?: string
  /**
   * Етап 2: удостоверителната сесия на този WS handshake — непрозрачен HMAC
   * с ключ на backend процеса (не е sessionId/token; null без сесия) и
   * профилът; липсват при стар сървър. Клиентът ги сравнява с тези отпреди прекъсването.
   */
  authRef?: string | null
  profileId?: string | null
  /**
   * Етап 4: случайно доказателство за ТАЗИ връзка (само за удостоверени).
   * Клиентът го подава в resume_room.priorAttempts, ако тази връзка стане
   * негов предишен опит. Не е удостоверение; не се логва.
   */
  attemptProof?: string | null
  /** Диагностика на лаг (само наблюдение): true — сървърът приема отчети. Липсва при стар сървър. */
  lagDiagnostics?: boolean
  /**
   * Етап 6Б6Б: true — сървърът поддържа subscribe_svara_waiting_tables_count
   * (само броячът на чакащите маси в „Свара“). Липсва при стар сървър →
   * клиентът запазва стария абонамент за пълния списък.
   */
  svaraWaitingTablesCount?: true
  /**
   * net-recovery S1Φ (A§10.2): състоянието на netFlags при тази връзка. Липсва, когато няма нищо
   * включено (или при стар сървър) — клиентът го чете като „всичко изключено“.
   */
  netFlags?: NetFlagsPayload
}

export type NetFlagsPayload = {
  rev: number
  flags: Record<string, number>
}

/** net-recovery S1Φ: live промяна на netFlags (само при реална промяна на ефективните флагове). */
export type NetFlagsMessage = {
  type: 'net_flags'
  rev: number
  flags: Record<string, number>
}

export type PongMessage = {
  type: 'pong'
  timestamp: number
}

export type PrivateRoomActionErrorCode =
  | 'private_room_slot_taken'
  | 'private_room_team_full'
  | 'private_room_partner_blocked'
  | 'private_room_partner_blocked_by_viewer'
  | 'private_room_creator_blocked_you'
  | 'private_room_bot_owner_missing'
  | 'private_room_not_creator'
  | 'private_room_not_ready_to_start'
  | 'private_room_kick_target_invalid'
  | 'private_room_slot_reserved'
  | 'private_room_partner_invite_pending'
  | 'private_room_partner_invite_invalid'
  | 'private_room_partner_unavailable'
  | 'private_room_partner_insufficient_balance'
  | 'private_room_partner_level_required'
  | 'private_room_partner_reservation_missing'
  // „Забрана за съвместна игра“: административно наказание (случайна/частна
  // маса, покана, повторен мач). Клиентът показва информационен прозорец.
  | 'co_play_restricted'

export type ErrorMessage = {
  type: 'error'
  message: string
  /**
   * Етап 1: типът на клиентската заявка, чийто отговор е тази грешка
   * (добавя се централно в sendJsonMessage). null — грешката не е синхронен
   * отговор на заявка от тази връзка. Липсващ ключ — стар сървър без корелация.
   */
  requestType?: string | null
  /** Само при code 'co_play_restricted' от повторен мач. */
  context?: 'replay'
  code?:
    | 'private_room_stake_unavailable'
    | 'private_room_insufficient_balance'
    | 'private_room_level_required'
    // Етап 3Б.2: „Преиграй“ временно отказан (задържано изплащане, още незаписано).
    | 'replay_blocked_held_payout'
    // Етап 9Д.4В: отказан повторен мач — недостатъчен баланс / временно недостъпна база.
    | 'replay_insufficient_balance'
    | 'room_action_unavailable'
    | 'ludo_room_not_found'
    | 'ludo_room_full'
    | 'ludo_room_duplicate_member'
    | 'ludo_room_not_host'
    | 'ludo_room_not_full'
    | 'ludo_room_invalid_target'
    | 'ludo_match_not_found'
    | 'ludo_match_not_participant'
    | 'ludo_match_not_turn'
    | 'ludo_match_stale_action'
    | 'ludo_match_action_rejected'
    | 'ludo_match_finished'
    // „Гледай“: заключена маса / наблюдението е VIP функция (сървърни откази).
    | 'ludo_match_watch_locked'
    | 'ludo_match_watch_vip_required'
    | PrivateRoomActionErrorCode
}

export type GuestTrialErrorMessage = {
  type: 'guest_trial_error'
  message: string
  reason: 'guest_trial_limit_reached' | 'guest_trial_invalid_stake' | 'guest_trial_unavailable'
  remaining: number
}

export type GuestTrialStatusMessage = {
  type: 'guest_trial_status'
  gamesUsed: number
  remaining: number
  maxGames: number
  stake: MatchStake
}

export type RoomCreatedMessage = {
  type: 'room_created'
  roomId: string
  seat: Seat
  hostDisplayName: string
}

export type RoomJoinedMessage = {
  type: 'room_joined'
  roomId: string
  seat: Seat
  displayName: string
}

export type RoomResumedMessage = {
  type: 'room_resumed'
  roomId: string
  seat: Seat
}

export type RoomResumeFailedMessage = {
  type: 'room_resume_failed'
  roomId: string
  message: string
  // Само при resume_room с reconnectOf (тихо възстановяване).
  code?: 'other_session_active' | 'reconnect_unavailable'
}

// Response to resume_room { silent: true } — confirms the exact same seat
// attachment as RoomResumedMessage, but is a distinct type so a handler can
// tell "attached" apart from "attached AND navigate to the active-room
// screen" (see main.ts's room_resumed handler vs this one).
export type RoomAttachedSilentMessage = {
  type: 'room_attached_silent'
  roomId: string
  seat: Seat
  profileId: string | null
}

export type ActiveRoomLeftMessage = {
  type: 'left_active_room'
  roomId: string
  removed: boolean
  penalty?: {
    penaltyAmount: number
    chargedAmount: number
    balanceAfter: number
  }
}

export type PartnerRatingSubmittedMessage = {
  type: 'partner_rating_submitted'
  roomId: string
  ratingValue: number
  raterDisplayName: string
}

// Explicit success/failure ack обратно към submitting connection-а (за
// разлика от PartnerRatingSubmittedMessage, notification към ПАРТНЬОРА) —
// виж server/src/protocol/messageTypes.ts::PartnerRatingResultMessage doc
// коментара за пълния root cause/rationale, вкл. requestId correlation-а
// (roomId сам по себе си не различава delayed резултат от предишен match в
// СЪЩАТА стая от текущ pending submit).
export type PartnerRatingResultMessage = {
  type: 'partner_rating_result'
  roomId: string
  requestId: string
  ok: boolean
  alreadyRated: boolean
  message?: string
}

// Фаза 6 (Белот End Game "спечелени тематични единици") — виж
// server/src/protocol/messageTypes.ts::CampaignMatchCreditSnapshot /
// CampaignMatchCreditResultMessage doc коментарите за пълния rationale.
// `credit: null` умишлено НЕ различава "никога няма да получи" от "все
// още се обработва" (reconciliation retry) — контролерът прави ограничен
// bounded retry, виж createActiveRoomFlowController.ts.
export type CampaignMatchCreditSnapshot = {
  campaignId: string
  campaignName: string
  unitNameSingular: string
  unitNamePlural: string
  unitIconUrl: string | null
  unitsAmount: number
}

export type CampaignMatchCreditResultMessage = {
  type: 'campaign_match_credit_result'
  roomId: string
  credit: CampaignMatchCreditSnapshot | null
}

// Фаза 10 (тематични изображения на кампаниите) — push-only (сървър ->
// всички локални connections), mirror на server/src/protocol/messageTypes.ts
// doc коментара. `theme: null` = няма активна тематизирана кампания в
// момента -> клиентът се връща към стандартните Белот ресурси. Виж
// src/app/activeRoom/activeRoomShared.ts::setActiveCampaignTheme за
// consuming страната.
export type CampaignThemeAssets = {
  unitIconUrl: string | null
  tableBgDesktopUrl: string | null
  tableBgMobileUrl: string | null
  cardBackUrl: string | null
  /** package_key -> бонус единици за покупка в активната кампания (само > 0). */
  packageUnits?: Record<string, number>
}

export type ActiveCampaignThemeMessage = {
  type: 'active_campaign_theme'
  theme: CampaignThemeAssets | null
  // "Визия на Белот" — ефективните изображения на масата, разрешени на
  // сървъра (ръчна визия → активна кампания → null = стандартна).
  // Optional — стар сървър по време на deploy не го праща.
  belotVisual?: BelotVisualAssets
}

export type BelotVisualAssets = {
  tableBgDesktopUrl: string | null
  tableBgMobileUrl: string | null
  cardBackUrl: string | null
}

// Фаза 8 (профилен popup "Кампании под Ранг" + "Виж всички награди" +
// последна приключила кампания) — виж
// server/src/campaigns/campaignCreditStore.ts::PlayerCampaignProfileSummary
// doc коментарите за пълния rationale. Fetched чрез HTTP GET
// /api/profiles/:profileId/campaign-summary (не WS — mirror на вече
// съществуващия by-id профил fetch, виж loadProfileById в main.ts), затова
// тук е чист read-only snapshot тип, не ClientMessage/ServerMessage member.
export type PlayerCampaignTierRewardStatus = 'granted' | 'pending' | 'locked'

export type PlayerCampaignTierRewardView =
  | { rewardType: 'yellow_coins'; amount: number }
  | { rewardType: 'vip_days'; days: number }
  | { rewardType: 'gift_item'; giftItemId: string; name: string | null; imageUrl: string | null }

export type PlayerCampaignTierRewardEntry = {
  tierRewardId: string
  reward: PlayerCampaignTierRewardView
  status: PlayerCampaignTierRewardStatus
}

export type PlayerCampaignTierView = {
  tierId: string
  thresholdUnits: number
  rewards: PlayerCampaignTierRewardEntry[]
}

export type ActiveCampaignProfileProgress = {
  campaignId: string
  campaignName: string
  unitNameSingular: string
  unitNamePlural: string
  unitIconUrl: string | null
  unitsTotal: number
  tiers: PlayerCampaignTierView[]
  nextIncompleteTier: PlayerCampaignTierView | null
  /** Текстът под брояча по действащите правила на кампанията (сървърът го изгражда); null/липсва — не се показва. */
  earnHint?: string | null
}

export type LastFinishedCampaignProfileResult = {
  campaignId: string
  campaignName: string
  unitNameSingular: string
  unitNamePlural: string
  unitIconUrl: string | null
  unitsTotal: number
}

export type PlayerCampaignProfileSummary = {
  active: ActiveCampaignProfileProgress | null
  lastFinished: LastFinishedCampaignProfileResult | null
}

// Фаза 9 (поздравителен popup за действително предоставени кампанийни
// награди) — виж server/src/campaigns/campaignCreditStore.ts::
// GrantedRewardSummary/CampaignRewardNotificationSnapshot doc коментарите.
// Push-only (сървър -> клиент, durable flush при connect/reconnect,
// mirror на established pending_paid_gift_notifications pattern) — НЕ
// въвежда нов ClientMessage член, затова няма parser-case риска от Фаза 7.
export type CampaignGrantedRewardSummary =
  | { type: 'yellow_coins'; amount: number }
  | { type: 'vip_days'; interval: { unit: 'days' | 'months' | 'years'; amount: number }; activeUntil: string }
  | { type: 'gift_item'; giftItemId: string; name: string; imageUrl: string; senderDisplayName: string }

export type CampaignRewardNotificationPayload = {
  campaignName: string
  unitNameSingular: string
  unitNamePlural: string
  unitIconUrl?: string | null
  unitsTotal: number
  rewards: CampaignGrantedRewardSummary[]
}

export type PendingCampaignRewardNotification = {
  notificationId: string
  campaignId: string
  payload: CampaignRewardNotificationPayload
}

export type PendingCampaignRewardNotificationsMessage = {
  type: 'pending_campaign_reward_notifications'
  notifications: PendingCampaignRewardNotification[]
}

export type RoomSnapshotMessage = {
  type: 'room_snapshot'
  roomId: string
  roomStatus: RoomStatus
  yourSeat: Seat | null
  reconnectToken: string | null
  seats: RoomSeatSnapshot[]
  game?: RoomGameSnapshot | null
  stakeAmount: number | null
  isGuestTrial: boolean
  isPrivateTableOrigin: boolean
  isTournamentMatchOrigin: boolean
  // Гласов чат (Етап 2б): само към играч на мястото си; null = масата е без глас.
  voiceTableId?: string | null
  tournamentId?: string | null
  tournamentMatchId?: string | null
  tournamentRoundType?: TournamentRoundType | null
  tournamentAttendance?: TournamentAttendanceSnapshot | null
  tournamentBotReplacements?: TournamentBotReplacementSnapshot[]
  tournamentBanners?: TournamentRoomBannerSnapshot[]
  /** Неизтекли table gift overlay-и — reconnect-safe (виж §11 в контролера). */
  activeTableGifts?: ActiveTableGiftSnapshot[]
}

export type TournamentAttendancePlayerSummary = {
  seat: Seat
  team: 'A' | 'B'
  displayName: string
  avatarUrl: string | null
}

// Етап 5: online — на линия и реално свободен; in_other_game — на линия, но още зает в друга игра;
// offline — без връзка; unknown — заетостта временно не може да се установи (не се показва подвеждащ статус).
export type TournamentRosterPresence = 'online' | 'in_other_game' | 'offline' | 'unknown'

export type TournamentAttendanceRosterEntry = TournamentAttendancePlayerSummary & {
  isOnline: boolean
  // Липсва само при по-стар сървър — тогава се ползва isOnline.
  presence?: TournamentRosterPresence
}

export type TournamentAttendanceSnapshot = {
  state: 'waiting' | 'resolved' | 'countdown' | 'started' | 'completed'
  serverNow: string
  deadlineAt: string | null
  secondsRemaining: number
  missingPlayers: TournamentAttendancePlayerSummary[]
  missingByTeam: Record<'A' | 'B', TournamentAttendancePlayerSummary[]>
  roster: TournamentAttendanceRosterEntry[]
  resolutionKind: 'all_present' | 'walkover' | 'bots_inserted' | null
  gameStartAt: string | null
  startSecondsRemaining: number
  walkover: {
    winnerTeamId: string
    loserTeamId: string
    reason: string
    completedAt: string
  } | null
}

export type TournamentBotReplacementSnapshot = {
  seat: Seat
  replacedPlayer: TournamentAttendancePlayerSummary
  takeoverAvailableForMe: boolean
  takeoverPending: boolean
  takeoverCompleted: boolean
  replacementActive: boolean
}

export type TournamentRoomBannerSnapshot = {
  id: string
  kind: 'bots_inserted' | 'takeover_pending' | 'takeover_completed'
  message: string
  createdAt: string
  expiresAt: string
}

export type PlayerProfileMessage = {
  type: 'player_profile'
  roomId: string
  seat: Seat
  profile: PlayerPublicProfileSnapshot | null
  ok?: boolean
  code?: 'profile_blocked_by_viewer' | 'profile_blocked_viewer'
  message?: string
  deniedProfileId?: string | null
}

export type ChatMessageReceivedMessage = {
  type: 'chat_message_received'
  friendshipId: string
  senderProfileId: string
  fromDisplayName: string
  fromAvatarUrl: string | null
  messageId: string
  shouldNotify: boolean
}

/** Собствено лично съобщение е изтрито от изпращача (за двамата участници). */
export type ChatMessageDeletedMessage = {
  type: 'chat_message_deleted'
  friendshipId: string
  messageId: string
}

/** Целият личен разговор е изтрит окончателно от участник (за двамата). */
export type ChatConversationClearedMessage = {
  type: 'chat_conversation_cleared'
  friendshipId: string
  clearedByProfileId: string
}

export type MatchmakingQueuedPlayerPreview = {
  id: string
  name: string
  avatarUrl: string | null
  isBot?: boolean
}

export type MatchmakingJoinedMessage = {
  type: 'matchmaking_joined'
  stake: MatchStake
  queuedPlayers: number
  requiredPlayers: number
  countdownEndsAt: number
  remainingMs: number
  totalDurationMs?: number
  previewBotDisplayNames?: string[]
  queuedPlayerPreviews?: MatchmakingQueuedPlayerPreview[]
}

export type MatchmakingStatusMessage = {
  type: 'matchmaking_status'
  stake: MatchStake
  queuedPlayers: number
  requiredPlayers: number
  countdownEndsAt: number
  remainingMs: number
  totalDurationMs?: number
  previewBotDisplayNames?: string[]
  queuedPlayerPreviews?: MatchmakingQueuedPlayerPreview[]
  localStakeDeducted?: true
}

export type MatchmakingLeftMessage = {
  type: 'matchmaking_left'
  removed: boolean
}

export type MatchmakingExpiredMessage = {
  type: 'matchmaking_expired'
  stake: number
}

export type SessionDisplacedMessage = {
  type: 'session_displaced'
}

export type SessionBannedMessage = {
  type: 'session_banned'
  bannedUntil: string
  reason: string
  remainingDays: number
}

export type SessionDeletedMessage = {
  type: 'session_deleted'
  reason: string
}

// Самоизтриване — профилът току-що подаде заявка за изтриване от друг
// таб/устройство; сесията вече е отнета. Локален изход без popup.
export type SessionDeletionRequestedMessage = {
  type: 'session_deletion_requested'
}

// Самоизтриване — контрагент (приятел/разговор) е скрит или възстановен.
export type ProfileVisibilityChangedMessage = {
  type: 'profile_visibility_changed'
  profileId: string
  hidden: boolean
}

export type SessionInGameMessage = {
  type: 'session_in_game'
  roomId: string
  reconnectToken: string
}

// Огледално на server/src/protocol/messageTypes.ts — виж коментара там за
// пълния rationale. Client-ът само чете location и навигира, никога не
// гадае къде е активният cross-game commitment.
export type CrossGameCommitmentLocation =
  | { gameType: 'ludo'; kind: 'waiting_room'; ludoRoomId: string }
  | { gameType: 'ludo'; kind: 'active_match'; matchId: string }
  | { gameType: 'belot'; kind: 'waiting_room'; privateRoomId: string }
  | { gameType: 'belot'; kind: 'matchmaking'; stake: MatchStake }
  | { gameType: 'svara'; kind: 'waiting_room' | 'active_match'; matchId: string }
  // Домино (Етап 5Е): чакаща маса или активен мач; екранът е Етап 7.
  | { gameType: 'domino'; kind: 'waiting_room'; roomId: string }
  | { gameType: 'domino'; kind: 'active_match'; matchId: string }

export type CrossGameCommitmentBlockedMessage = {
  type: 'cross_game_commitment_blocked'
  message: string
  location: CrossGameCommitmentLocation
}

/**
 * Етап 2 „приоритет на турнирите“: заявката за нова игра е спряна на сървъра,
 * защото до турнир, в който профилът е записан, остават под 20 минути (или
 * турнирът стартира при запълване — тогава startsAt е null и няма таймер).
 * Заявката се изпълнява само след resolveTournamentStartWarning(…, 'continue').
 */
export type TournamentStartWarningMessage = {
  type: 'tournament_start_warning'
  warningId: string
  tournamentId: string
  tournamentName: string
  startMode: 'fill' | 'scheduled'
  startsAt: string | null
  requestType: string
}

/**
 * Етап 4 „приоритет на турнирите“: заявка за нова обикновена игра е отказана,
 * защото профилът участва в ЗАПОЧНАЛ турнир (до отпадане/приключване на
 * участието). Важи за четирите игри; не се пази заявка за повторение.
 */
export type TournamentParticipationBlockedMessage = {
  type: 'tournament_participation_blocked'
  tournamentId: string
  message: string
}

/**
 * Етап 5: участникът е УСПЕШНО изведен автоматично от текущата си игра при
 * реален старт на турнира. Сървърът вече е изпълнил напускането — клиентът НЕ
 * праща повторна заявка „напусни“.
 */
export type TournamentAutoExitNoticeMessage = {
  type: 'tournament_auto_exit_notice'
  tournamentId: string
  matchId: string
}

export type MatchFoundMessage = {
  type: 'match_found'
  roomId: string
  seat: Seat
  stake: MatchStake
  humanPlayers: number
  botPlayers: number
  shouldStartImmediately: boolean
}

export type EmojiReactionMessage = {
  type: 'emoji_reaction'
  roomId: string
  seat: Seat
  emojiId: string
}

export type PhraseReactionMessage = {
  type: 'phrase_reaction'
  roomId: string
  seat: Seat
  phraseId: string
}

/** Активен table gift overlay (Stage 2), keyed по получател. */
export type ActiveTableGiftSnapshot = {
  transactionId: string
  giftItemId: string
  giftName: string
  imageUrl: string
  senderProfileId: string
  /** null само за подарък от Belot spectator. */
  senderSeat: Seat | null
  /** Липсва при по-стари записи -> 'participant'. */
  senderKind?: 'participant' | 'spectator'
  senderDisplayName: string
  recipientSeat: Seat
  sentAt: string
  expiresAt: string
}

/**
 * Room-wide push при нов table gift. Пристига САМО за реално нови
 * транзакции — idempotent replay не произвежда второ съобщение.
 * senderSeat/recipientSeat са АБСОЛЮТНИ server seats.
 */
export type TableGiftItemSentMessage = {
  type: 'table_gift_item_sent'
  roomId: string
  transactionId: string
  giftItemId: string
  giftName: string
  imageUrl: string
  senderProfileId: string
  /** 'spectator' -> senderSeat е null; полетът тръгва от spectator anchor-а и
   * след кацане се показва "От {senderDisplayName}". Липсва -> 'participant'. */
  senderKind?: 'participant' | 'spectator'
  senderSeat: Seat | null
  senderDisplayName: string
  // Phase 4B: spectator копието на event-а не носи recipientProfileId и
  // chargedPrice (само participant-ите ги получават); presentation-ът не ги чете.
  recipientProfileId?: string
  recipientSeat: Seat
  chargedPrice?: number
  sentAt: string
  expiresAt: string
}

/** Личен отговор към изпращача (успех/грешка + нов баланс). */
export type TableGiftSendResultMessage = {
  type: 'table_gift_send_result'
  roomId: string
  requestId: string
  ok: boolean
  message?: string
  /** Само при блокиране sender↔recipient (която и да е посока) — кодовете на profile access block popup-а. */
  code?: 'profile_blocked_by_viewer' | 'profile_blocked_viewer'
  transactionId?: string
  chargedPrice?: number
  senderBalanceAfter?: number
  isReplay?: boolean
}

export type PrivateRoomsListMessage = {
  type: 'private_rooms_list'
  rooms: PrivateRoomSnapshot[]
}

/** Брой реални играчи, чакащи на всеки залог на случайните маси (значката на каретата). Залог без чакащи липсва (= 0). Виж server/src/protocol/messageTypes.ts. */
export type MatchmakingWaitingCountsMessage = {
  type: 'matchmaking_waiting_counts'
  counts: Record<string, number>
}

// ─── Свара (Етап 2Б.3.7.2) — сървърни съобщения ────────────────────────────
export type SvaraMatchTimingMessage = {
  type: 'svara_match_timing'
  matchId: string
  revision: number
  serverNow: number
  deadlines: SvaraDeadlineInfo[]
}
/** Еднократно събитие: playerId погледна собствените си карти с „Виж“ (без карти/бройки; не се повтаря при reconnect). */
export type SvaraPlayerLookedMessage = {
  type: 'svara_player_looked'
  matchId: string
  playerId: string
  revision: number
}
/** Нивото/рангът от приключил мач са записани (за напуснали преди края / след повторен опит) — презареди профила. */
export type SvaraProgressUpdatedMessage = { type: 'svara_progress_updated'; matchId: string }
export type SvaraCommandResultMessage = {
  type: 'svara_command_result'
  matchId: string
  commandId: string
  status: 'applied' | 'duplicate'
  revision: number
  phase: SvaraPublicTable['phase']
}
export type SvaraCommandErrorMessage = { type: 'svara_command_error'; code: SvaraLobbyErrorCode; message: string; commandId?: string }
/** Приключил мач за раздела „Приключили“ (сървърът го дава само с тестов достъп). */
export type SvaraFinishedMatch = {
  matchId: string
  capacity: 2 | 3 | 4
  entryFee: number
  winnerId: string | null
  finishedAt: number
  players: Array<{ playerId: string; displayName?: string | null; avatarUrl?: string | null; isBot?: boolean }>
}
export type SvaraTablesListMessage = { type: 'svara_tables_list'; tables: SvaraPublicTable[]; finished?: SvaraFinishedMatch[] }
/** Етап 6Б6Б: броят чакащи маси (същото като масите във фаза „lobby“ в svara_tables_list) — при абониране и при промяна. */
export type SvaraWaitingTablesCountMessage = { type: 'svara_waiting_tables_count'; count: number }
/** voiceSpeak (Етап 6) — решението за говорене преди включване; само към участник с право на глас. */
export type SvaraTableUpdatedMessage = { type: 'svara_table_updated'; table: SvaraPublicTable; requestId?: string; voiceSpeak?: { canSpeak: boolean; blockedReason: 'vip_required' | 'muted' | null; mutedUntil: string | null } | null }
export type SvaraTableLeftMessage = { type: 'svara_table_left'; matchId: string; requestId?: string }
/** Създателят отстрани този играч от чакащата маса (идва преди svara_table_left). */
export type SvaraTableRemovedMessage = { type: 'svara_table_removed'; matchId: string }
/**
 * Наблюдение („Гледай“): отделният публичен snapshot на зрителя — същите
 * публични полета като участническия, но БЕЗ `you` (без карти/опции/място).
 */
export type SvaraSpectatorSnapshot = Omit<SvaraMatchSnapshotMessage, 'type' | 'you'> & { type: 'svara_spectator_snapshot' }
export type SvaraSpectatorUpdateMessage = { type: 'svara_spectator_update'; matchId: string; table: SvaraPublicTable; snapshot: SvaraSpectatorSnapshot }
export type SvaraSpectatorEndedMessage = { type: 'svara_spectator_ended'; matchId: string; reason: 'finished' | 'unavailable' | 'forbidden' | 'vip_required' | 'left'; requestId?: string }
/** Кой гледа мача (само до участниците) — за индикатора за зрители. */
export type SvaraSpectatorViewer = { profileId: string; displayName: string }
export type SvaraSpectatorsMessage = { type: 'svara_spectators'; matchId: string; spectators: SvaraSpectatorViewer[] }
export type SvaraLobbyErrorMessage = { type: 'svara_lobby_error'; code: SvaraLobbyErrorCode; message: string; requestId?: string }
/** Подарък в играта (mirror на server SvaraActiveGift) — само публични полета. */
export type SvaraActiveGift = {
  transactionId: string
  giftItemId: string
  giftName: string
  imageUrl: string
  senderProfileId: string
  senderDisplayName: string
  recipientProfileId: string
  sentAt: string
  expiresAt: string
}
/** Нов подарък в мача — до участниците и зрителите (полет + подарък върху аватара). */
export type SvaraGiftSentMessage = { type: 'svara_gift_sent'; matchId: string } & SvaraActiveGift
/** Личният отговор към изпращача (като ludo_gift_send_result). */
export type SvaraGiftSendResultMessage = {
  type: 'svara_gift_send_result'
  matchId: string
  requestId: string
  ok: boolean
  message?: string
  code?: string
  transactionId?: string
  chargedPrice?: number
  senderBalanceAfter?: number
  isReplay?: boolean
}
/** Активните подаръци при пресен изглед (reconnect/заявка/начало на наблюдение) — без полет. */
export type SvaraActiveGiftsMessage = { type: 'svara_active_gifts'; matchId: string; gifts: SvaraActiveGift[] }
/** Етап 3Б: чакащата маса е закрита след срока за изчакване (идва преди svara_table_left). */
export type SvaraTableExpiredMessage = { type: 'svara_table_expired'; matchId: string }

// ─── Етап 5: общите покани за заключени маси (mirror на server TableInvite*Message) ───
export type TableInviteGameId = 'svara' | 'ludo' | 'domino'
export type TableInviteRejectionCode = 'invalid_target' | 'not_friend' | 'blocked' | 'no_game_access' | 'already_seated' | 'already_invited' | 'table_full' | 'invite_limit'
export type TableInviteErrorCode = 'unauthenticated' | 'unsupported_game' | 'not_seated' | 'table_not_locked' | 'table_not_waiting' | 'table_full' | 'table_unavailable' | 'invite_not_found' | 'invite_expired' | 'no_game_access'
export type TableInviteResultMessage = {
  type: 'table_invite_result'
  gameId: TableInviteGameId
  tableId: string
  sent: Array<{ inviteId: string; toProfileId: string; expiresAt: number }>
  rejected: Array<{ toProfileId: string; code: TableInviteRejectionCode }>
}
export type TableInviteErrorMessage = { type: 'table_invite_error'; gameId: TableInviteGameId; code: TableInviteErrorCode; message: string; inviteId?: string }
export type TableInviteReceivedMessage = {
  type: 'table_invite_received'
  inviteId: string
  gameId: TableInviteGameId
  tableId: string
  fromProfileId: string
  fromDisplayName: string
  fromAvatarUrl: string | null
  expiresAt: number
}
export type TableInviteClosedMessage = { type: 'table_invite_cancelled' | 'table_invite_expired'; inviteId: string; gameId: TableInviteGameId; tableId: string }
export type TableInviteAnsweredMessage = { type: 'table_invite_accepted' | 'table_invite_declined'; inviteId: string; gameId: TableInviteGameId; tableId: string; toDisplayName: string }
export type TableInviteAcceptConfirmedMessage = { type: 'table_invite_accept_confirmed'; inviteId: string; gameId: TableInviteGameId; tableId: string }
/** Етап 5: само за питащия — собствените висящи покани и собствените права за сядане. */
export type TableInviteStateMessage = {
  type: 'table_invite_state'
  gameId: TableInviteGameId
  tableId: string | null
  outgoing: Array<{ inviteId: string; toProfileId: string; expiresAt: number }>
  authorizedTableIds: string[]
  /** Още неотговорените покани КЪМ този профил (възстановяване след refresh); липсва при по-стар сървър. */
  incoming?: Array<{ inviteId: string; tableId: string; fromProfileId: string; fromDisplayName: string; fromAvatarUrl: string | null; expiresAt: number }>
}
export type TableInviteServerMessage =
  | TableInviteStateMessage
  | TableInviteResultMessage
  | TableInviteErrorMessage
  | TableInviteReceivedMessage
  | TableInviteClosedMessage
  | TableInviteAnsweredMessage
  | TableInviteAcceptConfirmedMessage

// ── Домино — лоби и чакални (Етап 5В; сървър: server/src/games/domino/protocol/dominoLobbyProtocol.ts). Само мрежови типове; екраните са Етап 7. ──
/** Идентификаторът на играта в общите услуги за чат и покани. (TableInviteGameId се разширява с екрана на Етап 7.) */
export type DominoGameId = 'domino'
export type DominoRoomViewer = {
  seated: boolean
  isCreator: boolean
  /** Създателят го е премахнал от тази маса. */
  removed: boolean
  /** Има право да седне на заключената маса (създател или приета покана). */
  authorized: boolean
  canStart: boolean
  canRemovePlayers: boolean
}
export type DominoRoomPlayerView = { profileId: string; displayName: string; avatarUrl: string | null; isCreator: boolean }
/** Изгледът на масата за зрителя (в списъка и за седнал участник); без връзки, права за сядане, премахнати, гласова маса и претенция. */
export type DominoRoomView = {
  id: string
  capacity: 2 | 4
  entryFee: number
  startMode: 'manual' | 'auto'
  turnSeconds: 5 | 10 | 15 | 20 | 30
  waitMinutes: 5 | 10 | 15 | 30
  /** Абсолютният краен срок на масата (ms); мястото се пази до него (затворена връзка не е напускане). */
  expiresAt: number
  createdAt: number
  locked: boolean
  voice: boolean
  freeSeats: number
  state: 'waiting' | 'starting'
  players: DominoRoomPlayerView[]
  viewer: DominoRoomViewer
}
/** requestId е по избор (до 64 знака) и се връща в отказите. Създаването носи полетата на заявката плоско (непознато поле → отказ). */
export type DominoLobbyOutgoingMessage =
  | { type: 'request_domino_rooms_list'; requestId?: string }
  | { type: 'request_domino_games_list'; requestId?: string }
  | { type: 'create_domino_room'; requestId?: string; capacity: 2 | 4; entryFee: number; startMode: 'manual' | 'auto'; waitMinutes: 5 | 10 | 15 | 30; turnSeconds?: 5 | 10 | 15 | 20 | 30; locked?: boolean; voiceEnabled?: boolean }
  | { type: 'join_domino_room'; requestId?: string; roomId: string }
  | { type: 'leave_domino_room'; requestId?: string; roomId: string }
  | { type: 'start_domino_room'; requestId?: string; roomId: string }
  | { type: 'remove_domino_room_player'; requestId?: string; roomId: string; targetProfileId: string }
/** Защо масата вече не е на играча (left — сам напусна; removed — премахнат от създателя; released — освободен без наказание; closed — създателят напусна; expired — изтече срокът; started — мачът започна). */
export type DominoRoomLeftReason = 'left' | 'removed' | 'released' | 'closed' | 'expired' | 'started' | 'disabled'
export type DominoRoomsListMessage = { type: 'domino_rooms_list'; requestId?: string; rooms: DominoRoomView[]; ownRoomId: string | null }
/** Играч в карта на играещ/приключил мач; изтрит/непознат профил → име и снимка `null` (екранът показва „Профилът не е достъпен“). */
export type DominoGameOccupantView = { profileId: string; displayName: string | null; avatarUrl: string | null }
/** Мач за разделите „Играещи“/„Приключили“ (сървър: dominoLobbyProtocol.ts) — само публични данни; играчите са по места. `voice` е само за играещ мач с гласов чат. */
export type DominoGameListView = {
  matchId: string
  status: 'playing' | 'finished'
  capacity: 2 | 4
  entryFee: number
  players: DominoGameOccupantView[]
  winnerProfileId: string | null
  startedAt: number
  finishedAt: number | null
  voice?: true
}
/** Играещите и приключилите (последните 2 часа), най-новите първи; праща се при заявка и при всяка промяна (старт, край, анулиране на мач). */
export type DominoGamesListMessage = {
  type: 'domino_games_list'
  requestId?: string
  /** Сървърното „сега“ към момента на списъка: от него клиентът смята кога приключилите мачове излизат от прозореца (независимо от собствения си часовник). */
  serverNow?: number
  playing: DominoGameListView[]
  finished: DominoGameListView[]
}
/** Решението за говорене преди включване на микрофона (Етап 5Г; като при Свара и Човече). `voiceTableId` и `voiceSpeak` са само за седнал участник в маса с глас — никога в списъка. */
export type DominoRoomVoiceSpeakSnapshot = { canSpeak: boolean; blockedReason: 'vip_required' | 'muted' | null; mutedUntil: string | null }
export type DominoRoomUpdatedMessage = { type: 'domino_room_updated'; room: DominoRoomView; voiceTableId?: string; voiceSpeak?: DominoRoomVoiceSpeakSnapshot | null }
export type DominoRoomLeftMessage = { type: 'domino_room_left'; roomId: string; reason: DominoRoomLeftReason; matchId?: string }
/** `voiceCode` (Етап 5Г) — само при отказ на гласовата резервация (domino_room_voice_unavailable): кодът на общата услуга (voice_chat_vip_required, voice_chat_capacity_reached …). */
export type DominoErrorMessage = { type: 'domino_error'; code: string; message: string; requestId?: string; field?: string | null; voiceCode?: string }
export type DominoLobbyServerMessage = DominoRoomsListMessage | DominoGamesListMessage | DominoRoomUpdatedMessage | DominoRoomLeftMessage | DominoErrorMessage
/** Етап 7А: настройките на нова маса (плоските полета на `create_domino_room`; сървърът ги валидира отново и никога не ги коригира тихо). */
export type DominoCreateRoomInput = { capacity: 2 | 4; entryFee: number; startMode: 'manual' | 'auto'; waitMinutes: 5 | 10 | 15 | 30; turnSeconds: 5 | 10 | 15 | 20 | 30; locked: boolean; voiceEnabled: boolean }
const DOMINO_LOBBY_SERVER_TYPES: ReadonlySet<string> = new Set(['domino_rooms_list', 'domino_games_list', 'domino_room_updated', 'domino_room_left', 'domino_error'])
export function isDominoLobbyServerMessage(message: { type: string }): message is DominoLobbyServerMessage {
  return DOMINO_LOBBY_SERVER_TYPES.has(message.type)
}

// ── Домино — мач (Етап 5Е; сървър: server/src/games/domino/protocol/dominoMatchProtocol.ts). Само мрежови типове и методи; екраните са Етап 7. ──
// Идентичността е само от сесията на връзката (съобщението не носи „кой съм“). Състоянието е ЗАЩИТЕНИЯТ изглед на получателя; старите команди никога не се повтарят автоматично.
export type DominoWireCommand =
  | { type: 'place'; playerId?: string; roundNo: number; turnSeq: number; step: number; tile: number; end?: string }
  | { type: 'draw'; playerId?: string; roundNo: number; turnSeq: number; step: number; slotId: string }
  | { type: 'leave'; playerId?: string }
  | { type: 'resume'; playerId?: string; controlEpoch: number }
export type DominoMatchOutgoingMessage =
  | { type: 'submit_domino_command'; requestId?: string; matchId: string; command: DominoWireCommand }
  | { type: 'request_domino_match_state'; requestId?: string; matchId?: string }
  | { type: 'request_domino_results'; requestId?: string }
  | { type: 'acknowledge_domino_result'; requestId?: string; matchId: string }
  /** Етап 9А: непотвърдените известия за анулиран мач и изричното потвърждение на едно от тях. */
  | { type: 'request_domino_cancellations'; requestId?: string }
  | { type: 'acknowledge_domino_cancellation'; requestId?: string; matchId: string }
  /** Етап 7В: емотикон към масата (мимолетно събитие; общият каталог „01“…„24“). */
  | { type: 'send_domino_emoji_reaction'; matchId: string; emojiId: string }
  /** Подарък към друг играч на масата (общата система за подаръци, контекст „domino“); requestId е задължителен — ключът за идемпотентност на плащането. Само участник; зрителят няма достъп. */
  | { type: 'send_domino_gift'; matchId: string; recipientProfileId: string; giftItemId: string; requestId: string }
  /** „Гледай“ (наблюдение на играещ мач): само публичният изглед; сървърът проверява достъпа, VIP и заключените маси. Не е игрова команда. */
  | { type: 'watch_domino_match'; requestId?: string; matchId: string }
  | { type: 'unwatch_domino_match'; requestId?: string; matchId: string }
export type DominoMatchPlayerView = { playerId: string; status: 'active' | 'leaving' | 'eliminated'; control: 'human' | 'bot'; controlEpoch: number; canResume: boolean; resumePending: boolean; score: number }
/** Защитеният изглед на мача за получателя (подмножество на полетата; екранът на Етап 7 го уточнява). Никога чужди ръце, купчина или скрити позиции. */
export type DominoMatchViewSnapshot = {
  matchId: string
  phase: 'round-active' | 'round-pause' | 'finished'
  roundNo: number
  targetScore: number
  turnSeconds: number
  timing: { kind: 'deal' | 'human-turn' | 'bot-turn' | 'pause'; startedAt: number; [key: string]: unknown } | null
  players: DominoMatchPlayerView[]
  round: { viewer: { playerId: string | null; role: 'player' | 'spectator' }; own: { hand: number[]; actions: { moves: Array<{ tile: number; end: string }>; draw: { slotIds: string[] } | null } } | null; [key: string]: unknown }
  result: { winnerId: string; reason: 'target' | 'last-remaining'; winnerControlledByBot: boolean } | null
  [key: string]: unknown
}
export type DominoMatchStateCause = 'request' | 'update' | 'recovered'
export type DominoCommandResultMessage = { type: 'domino_command_result'; matchId: string; requestId?: string; status: 'accepted' | 'pending' | 'rejected'; revision?: number; reason?: string; resolved?: true }
/** Етап 7В: `voiceTableId`/`voiceSpeak` — гласът на мача (същата гласова маса като в чакалнята), САМО към активен участник на мач с глас; липсват при напуснал/отпаднал/без глас. */
export type DominoMatchStateMessage = { type: 'domino_match_state'; matchId: string; requestId?: string; cause: DominoMatchStateCause; revision: number; prevRevision: number; resync: boolean; view: DominoMatchViewSnapshot; events: Array<Record<string, unknown>>; voiceTableId?: string; voiceSpeak?: DominoRoomVoiceSpeakSnapshot | null; /** Реално изплатената награда на победителя (от финансовия леджър на сървъра, след комисионата) — само към победителя във финалното състояние на платен мач; иначе липсва. */ prizeAmount?: number }
/** Етап 7В: емотикон на играч към масата (`playerId` е от сесията на подателя; идва и към самия подател). */
export type DominoEmojiReactionMessage = { type: 'domino_emoji_reaction'; matchId: string; playerId: string; emojiId: string }
/** Подарък в мача (mirror на server DominoActiveGift) — само публични полета. */
export type DominoActiveGift = {
  transactionId: string
  giftItemId: string
  giftName: string
  imageUrl: string
  senderProfileId: string
  senderDisplayName: string
  recipientProfileId: string
  sentAt: string
  expiresAt: string
}
/** Нов подарък в мача — до активните участници и зрителите (полет + подарък върху аватара). */
export type DominoGiftSentMessage = { type: 'domino_gift_sent'; matchId: string } & DominoActiveGift
/** Личният отговор към изпращача (със същия requestId; isReplay — повторен запис без ново таксуване). */
export type DominoGiftSendResultMessage = { type: 'domino_gift_send_result'; matchId: string; requestId: string; ok: boolean; message?: string; code?: string; transactionId?: string; chargedPrice?: number; senderBalanceAfter?: number; isReplay?: boolean }
/** Активните подаръци при пресен изглед (reconnect/заявка за състояние/начало на наблюдение) — без полет. */
export type DominoActiveGiftsMessage = { type: 'domino_active_gifts'; matchId: string; gifts: DominoActiveGift[] }
export type DominoGiftServerMessage = DominoGiftSentMessage | DominoGiftSendResultMessage | DominoActiveGiftsMessage
/** Задължителното известие за активен мач (по профил): `botControlled` — мястото е под бот и е нужна команда `resume`. */
export type DominoActiveMatchMessage = { type: 'domino_active_match'; matchId: string; botControlled: boolean; phase: string }
export type DominoMatchNoneMessage = { type: 'domino_match_none'; requestId?: string }
export type DominoWireResult = { matchId: string; winnerProfileId: string; reason: 'target' | 'last-remaining'; winnerControlledByBot: boolean; finishedAt: number; finalScore: number | null; resultDue: boolean; /** Реално изплатената награда на получателя (леджър, след комисионата); null — не е победител/безплатен мач/без изплащане. Липсва при по-стар сървър. */ prizeAmount?: number | null }
export type DominoResultsMessage = { type: 'domino_results'; requestId?: string; results: DominoWireResult[] }
export type DominoResultAcknowledgedMessage = { type: 'domino_result_acknowledged'; requestId?: string; matchId: string; status: 'marked' | 'already-seen' | 'not-due' | 'not-found' }
/** Етап 9А: известие за анулиран мач. `refunded`/`amount` са от финансовия ledger на сървъра (реално върнатият вход); безплатен мач → `refunded: false, amount: 0`. */
export type DominoWireCancellation = { matchId: string; cancelledAt: number; refunded: boolean; amount: number }
export type DominoCancellationsMessage = { type: 'domino_cancellations'; requestId?: string; cancellations: DominoWireCancellation[] }
export type DominoCancellationAcknowledgedMessage = { type: 'domino_cancellation_acknowledged'; requestId?: string; matchId: string; status: 'marked' | 'already-seen' | 'not-due' | 'not-found' }
export type DominoMatchErrorMessage = { type: 'domino_match_error'; code: 'unauthenticated' | 'domino_not_available' | 'server_unavailable' | 'invalid_input' | 'match_not_found' | 'not_a_participant' | 'busy'; message: string; requestId?: string; matchId?: string }
export type DominoMatchServerMessage = DominoCommandResultMessage | DominoMatchStateMessage | DominoActiveMatchMessage | DominoMatchNoneMessage | DominoResultsMessage | DominoResultAcknowledgedMessage | DominoMatchErrorMessage | DominoEmojiReactionMessage | DominoCancellationsMessage | DominoCancellationAcknowledgedMessage | DominoGiftServerMessage
const DOMINO_MATCH_SERVER_TYPES: ReadonlySet<string> = new Set(['domino_command_result', 'domino_match_state', 'domino_active_match', 'domino_match_none', 'domino_results', 'domino_result_acknowledged', 'domino_match_error', 'domino_emoji_reaction', 'domino_cancellations', 'domino_cancellation_acknowledged', 'domino_gift_sent', 'domino_gift_send_result', 'domino_active_gifts'])
export function isDominoMatchServerMessage(message: { type: string }): message is DominoMatchServerMessage {
  return DOMINO_MATCH_SERVER_TYPES.has(message.type)
}

// Домино — НАБЛЮДЕНИЕ на активен мач („Гледай“). Отделени от съобщенията на мача: зрителят не е участник и не влиза във възстановяването на мача.
/** Публичният изглед на мача за зрител (без ръце, купчина и скрити позиции; `view.round.own` е винаги null). `events` — събитията на прехода `prevRevision → revision`; при `resync` — само изгледът. */
export type DominoSpectatorUpdateMessage = { type: 'domino_spectator_update'; matchId: string; revision: number; prevRevision: number; resync: boolean; view: DominoMatchViewSnapshot; events: Array<Record<string, unknown>> }
export type DominoSpectatorEndReason = 'finished' | 'unavailable' | 'forbidden' | 'vip_required' | 'left'
export type DominoSpectatorEndedMessage = { type: 'domino_spectator_ended'; matchId: string; reason: DominoSpectatorEndReason }
/** Към участниците: кой гледа мача в момента. */
export type DominoSpectatorViewer = { profileId: string; displayName: string }
export type DominoSpectatorsMessage = { type: 'domino_spectators'; matchId: string; spectators: DominoSpectatorViewer[] }
export type DominoSpectatorErrorCode = 'unauthenticated' | 'domino_not_available' | 'server_unavailable' | 'invalid_input' | 'match_not_found' | 'table_locked' | 'vip_required' | 'wrong_phase' | 'not_allowed'
export type DominoSpectatorErrorMessage = { type: 'domino_spectator_error'; code: DominoSpectatorErrorCode; message: string; requestId?: string; matchId?: string }
export type DominoSpectatorServerMessage = DominoSpectatorUpdateMessage | DominoSpectatorEndedMessage | DominoSpectatorsMessage | DominoSpectatorErrorMessage
const DOMINO_SPECTATOR_SERVER_TYPES: ReadonlySet<string> = new Set(['domino_spectator_update', 'domino_spectator_ended', 'domino_spectators', 'domino_spectator_error'])
export function isDominoSpectatorServerMessage(message: { type: string }): message is DominoSpectatorServerMessage {
  return DOMINO_SPECTATOR_SERVER_TYPES.has(message.type)
}

export type LudoRoomsListMessage = { type: 'ludo_rooms_list'; rooms: LudoRoomSnapshot[] }
/** Етап 7: решението за говорене преди включване (само към участник на стая/мач с глас). */
export type LudoVoiceSpeakSnapshot = { canSpeak: boolean; blockedReason: 'vip_required' | 'muted' | null; mutedUntil: string | null }
export type LudoRoomUpdatedMessage = { type: 'ludo_room_updated'; room: LudoRoomSnapshot; voiceSpeak?: LudoVoiceSpeakSnapshot | null }
export type LudoRoomLeftMessage = { type: 'ludo_room_left'; ludoRoomId: string }
/** Етап 3Б: чакащата стая е закрита след срока за изчакване (идва преди ludo_room_left). */
export type LudoRoomExpiredMessage = { type: 'ludo_room_expired'; ludoRoomId: string }
export type LudoRoomKickedMessage = {
  type: 'ludo_room_kicked'
  ludoRoomId: string
  reason?: 'insufficient_balance'
}
export type LudoRoomStartedMessage = {
  type: 'ludo_room_started'
  ludoRoomId: string
  stake: MatchStake
  players: LudoRoomPlayerSnapshot[]
}
export type LudoGamePlayerSnapshot = {
  profileId: string
  displayName: string
  avatarUrl: string | null
  color: 'red' | 'blue' | 'green' | 'yellow'
}
export type LudoGameStateSnapshot = {
  matchId: string
  ludoRoomId: string
  stake: MatchStake
  revision: number
  serverNow: number
  deadlineAt: number | null
  players: LudoGamePlayerSnapshot[]
  state: LudoGameState
  events: readonly LudoEngineEvent[]
  botControlledColors: readonly ('red' | 'blue' | 'green' | 'yellow')[]
  winnerProfileId: string | null
  /** Етап 3В: време за избор на ход (s) — само при избор, различен от 15; липсва → 15. */
  turnSeconds?: TableTurnSecondsOption
}
export type LudoGameStartedMessage = {
  type: 'ludo_game_started'
  snapshot: LudoGameStateSnapshot
  walletBalance: number
  prizeAmount: number | null
  activeLudoGifts?: ActiveLudoGiftSnapshot[]
  /** Етап 7: гласовата маса — само към участник с право на глас (активен, не напуснал). */
  voiceTableId?: string
  voiceSpeak?: LudoVoiceSpeakSnapshot | null
}
export type LudoGameStateMessage = {
  type: 'ludo_game_state'
  snapshot: LudoGameStateSnapshot
  walletBalance: number
  prizeAmount: number | null
  activeLudoGifts?: ActiveLudoGiftSnapshot[]
  /** Етап 7: виж LudoGameStartedMessage. */
  voiceTableId?: string
  voiceSpeak?: LudoVoiceSpeakSnapshot | null
}
// Spectator mode ("Гледай", Ludo Spectator Mode Phase 2) — reuse-ва СЪЩИЯ
// LudoGameStateSnapshot 1:1 (виж server/src/protocol/messageTypes.ts Phase 1
// doc коментара) — единствената разлика спрямо LudoGameStartedMessage/
// LudoGameStateMessage: никога walletBalance/prizeAmount (participant-only
// финансови полета). Един тип за initial (директен отговор на
// watch_ludo_match) И за всеки следващ live update.
export type LudoSpectatorGameStateMessage = {
  type: 'ludo_spectator_game_state'
  snapshot: LudoGameStateSnapshot
  activeLudoGifts?: ActiveLudoGiftSnapshot[]
}
/** Наблюдението на мач на „Човече“ е прекратено от сървъра (VIP е изтекъл или отнет). */
export type LudoSpectatorEndedMessage = { type: 'ludo_spectator_ended'; matchId: string; reason: 'vip_required' }

// Viewer-indicator ("наднича във вашата игра") — изпраща се ЕДИНСТВЕНО до
// participants (виж server/src/index.ts broadcastLudoMatchSpectatorsToParticipants),
// НИКОГА до самите spectators. Дедуплицирано по profileId server-side — един
// профил с няколко tabs/connections се появява точно веднъж.
export type LudoMatchSpectatorSnapshot = {
  profileId: string
  displayName: string
}
export type LudoMatchSpectatorsMessage = {
  type: 'ludo_match_spectators'
  matchId: string
  spectators: LudoMatchSpectatorSnapshot[]
}
/**
 * Откъде идва потвърденото напускане на Ludo мач (S1А-2, само диагностика — сървърът
 * го записва в [ludo-leave], но не влияе на leave()): `back_confirm` — системен Back,
 * потвърден в диалога; `exit_confirm` — бутон „Изход“, потвърден в диалога;
 * `end_ack` — „ОК“ след приключил мач.
 */
export type LudoLeaveSource = 'back_confirm' | 'exit_confirm' | 'end_ack'
export type LudoMatchLeftMessage = { type: 'ludo_match_left'; matchId: string }
// B3 (net-recovery S1Б; A§8.2) — авторитетно състояние на мач по matchId; `unknown` е единственият отговор за
// липсващ мач / не-участник / без профил / лимит / грешка. winnerProfileId/finishedAt — само при `ended`.
export type LudoMatchStatusMessage = {
  type: 'ludo_match_status'
  matchId: string
  state: 'active' | 'left' | 'ended' | 'pending' | 'unknown'
  winnerProfileId?: string | null
  finishedAt?: number | null
}
// Realtime social reaction — transient presentation only, никога не се
// персистира в LudoGameStateSnapshot/state (виж task-а §9 "restart/
// reconnect: не replay-вай стари emoji animations"). color е sender-ът,
// server-resolved от profileId (клиентът никога не изпраща/получава color
// от друг участник за себе си — виж server handler-а в index.ts).
export type LudoEmojiReactionMessage = {
  type: 'ludo_emoji_reaction'
  matchId: string
  color: 'red' | 'blue' | 'green' | 'yellow'
  emojiId: string
}

// Готова фраза — същата transient семантика като LudoEmojiReactionMessage;
// phraseId е id от фиксирания каталог, текстът се взима локално.
export type LudoPhraseReactionMessage = {
  type: 'ludo_phrase_reaction'
  matchId: string
  color: 'red' | 'blue' | 'green' | 'yellow'
  phraseId: string
}

// Ludo in-game gifts — 1:1 mirror на ActiveTableGiftSnapshot/
// TableGiftItemSentMessage/TableGiftSendResultMessage (Belot Stage 2) по-
// горе, matchId/LudoColor вместо roomId/Seat. Виж server/src/index.ts
// activeLudoGiftsByMatchId doc коментара за пълния server rationale.
export type ActiveLudoGiftSnapshot = {
  transactionId: string
  giftItemId: string
  giftName: string
  imageUrl: string
  senderProfileId: string
  senderColor: 'red' | 'blue' | 'green' | 'yellow'
  senderDisplayName: string
  recipientColor: 'red' | 'blue' | 'green' | 'yellow'
  sentAt: string
  expiresAt: string
}

export type LudoGiftSentMessage = {
  type: 'ludo_gift_sent'
  matchId: string
  transactionId: string
  giftItemId: string
  giftName: string
  imageUrl: string
  senderProfileId: string
  senderColor: 'red' | 'blue' | 'green' | 'yellow'
  senderDisplayName: string
  recipientProfileId: string
  recipientColor: 'red' | 'blue' | 'green' | 'yellow'
  chargedPrice: number
  sentAt: string
  expiresAt: string
}

export type LudoGiftSendResultMessage = {
  type: 'ludo_gift_send_result'
  matchId: string
  requestId: string
  ok: boolean
  message?: string
  /** Само при блокиране sender↔recipient (която и да е посока) — кодовете на profile access block popup-а. */
  code?: 'profile_blocked_by_viewer' | 'profile_blocked_viewer'
  transactionId?: string
  chargedPrice?: number
  senderBalanceAfter?: number
  isReplay?: boolean
}

// "Играещи"/"Приключили" lobby listing за /games/ludo — mirror на
// PrivateRoomMatchSnapshot/PrivateGamesListMessage. Individual game — един
// players масив вместо team A/B (Ludo няма отбори).
export type LudoRoomMatchOccupantSnapshot = {
  profileId: string
  displayName: string
  avatarUrl: string | null
  color: 'red' | 'blue' | 'green' | 'yellow'
}

export type LudoRoomMatchSnapshot = {
  matchId: string
  ludoRoomId: string
  status: 'playing' | 'finished'
  stake: MatchStake
  playerCount: 2 | 4
  players: LudoRoomMatchOccupantSnapshot[]
  winnerProfileId: string | null
  startedAt: number
  finishedAt: number | null
  /** Гласова маса (VIP гласов чат на стаята) — само за играещ мач; без id на гласовата маса. */
  voiceChat?: true
}

export type LudoGamesListMessage = {
  type: 'ludo_games_list'
  playing: LudoRoomMatchSnapshot[]
  finished: LudoRoomMatchSnapshot[]
}

export type PrivateRoomUpdatedMessage = {
  type: 'private_room_updated'
  room: PrivateRoomSnapshot
}

export type PrivateRoomLeftMessage = {
  type: 'private_room_left'
  privateRoomId: string
}

export type PrivateRoomExpiredMessage = {
  type: 'private_room_expired'
  privateRoomId: string
}

export type PrivateRoomInviteReceivedMessage = {
  type: 'private_room_invite_received'
  inviteId: string
  fromProfileId: string
  fromDisplayName: string
  fromAvatarUrl: string | null
  privateRoomId: string
  stake: MatchStake
  expiresAt: number
  // 'partner' = "Покани партньор" — приемането сяда директно на резервираното място.
  inviteKind?: 'partner'
}

export type PrivateRoomPartnerInviteStatusMessage = {
  type: 'private_room_partner_invite_status'
  status: 'declined' | 'expired' | 'unavailable'
  toDisplayName: string
  message: string
}

export type PrivateRoomInviteAcceptedMessage = {
  type: 'private_room_invite_accepted'
  toDisplayName: string
}

export type PrivateRoomInviteAcceptConfirmedMessage = {
  type: 'private_room_invite_accept_confirmed'
  privateRoomId: string
}

export type PrivateRoomInviteDeclinedMessage = {
  type: 'private_room_invite_declined'
  toDisplayName: string
}

export type PrivateRoomInviteExpiredMessage = {
  type: 'private_room_invite_expired'
  inviteId: string
}

export type PrivateRoomInviteCancelledMessage = {
  type: 'private_room_invite_cancelled'
  inviteId: string
}

export type PrivateRoomFriendBusyMessage = {
  type: 'private_room_friend_busy'
  busyFriends: Array<{ displayName: string }>
}

export type PrivateRoomMemberLeftMessage = {
  type: 'private_room_member_left'
  displayName: string
}

export type PrivateRoomClosedMessage = {
  type: 'private_room_closed'
  privateRoomId: string
}

export type PrivateRoomKickedMessage = {
  type: 'private_room_kicked'
  privateRoomId: string
}

export type PrivateRoomFullMessage = {
  type: 'private_room_full'
  roomId: string
  seat: Seat
  stake: MatchStake
}

export type PrivateRoomCreatedNoticeMessage = {
  type: 'private_room_created_notice'
  /** Играта (privateTableNoticeGames.ts); непозната → не се показва. */
  gameId: string
  notificationId: string
  creatorDisplayName: string
  creatorAvatarUrl: string | null
  recipientInActiveGame: boolean
}

// --- "Играещи"/"Приключили" lobby listing — тесен, lobby-safe DTO. НИКОГА
// hands/deck/bidding internals/trick state, само public team/score/timestamp. ---

export type PrivateRoomMatchOccupantSnapshot = {
  profileId: string | null
  displayName: string
  avatarUrl: string | null
  isBot: boolean
}

export type PrivateRoomMatchSnapshot = {
  roomId: string
  status: 'playing' | 'finished'
  stake: MatchStake
  teamA: [PrivateRoomMatchOccupantSnapshot, PrivateRoomMatchOccupantSnapshot]
  teamB: [PrivateRoomMatchOccupantSnapshot, PrivateRoomMatchOccupantSnapshot]
  teamAScore: number
  teamBScore: number
  startedAt: number
  finishedAt: number | null
  /** Масата е създадена с гласов чат (не че участниците са говорили); липсва/false при стари записи. */
  voiceEnabled?: boolean
}

export type PrivateGamesListMessage = {
  type: 'private_games_list'
  playing: PrivateRoomMatchSnapshot[]
  finished: PrivateRoomMatchSnapshot[]
  /** Server-authoritative capability (Phase 3A) — виж messageTypes.ts коментара. */
  belotSpectatingEnabled: boolean
}

// ─── Belot Spectator Mode ("Гледай", Phase 2A/2C/3A) ───────────────────────
// Spectator е read-only WS subscriber — НИКОГА room_snapshot, seat,
// reconnectToken или currentRoomId (виж server/src/core/belotSpectatorRegistry.ts).
// Phase 3A пази/маршрутизира тези съобщения, но още НЕ рендерира пълен
// spectator playing screen (виж createLobbyFlowController.ts коментара) —
// затова `game` тук reuse-ва СЪЩИЯ RoomGameSnapshot тип, вместо нов частичен
// shape, за да не се налага повторно typing при Phase 3B.
export type RoomSpectatorGameSnapshot = Omit<RoomGameSnapshot, 'ownHand' | 'ownDeclarationKeys'> & { ownHand: []; ownDeclarationKeys?: [] }

export type BelotSpectatorSnapshotMessage = {
  type: 'belot_spectator_snapshot'
  viewerRole: 'spectator'
  roomId: string
  roomStatus: RoomStatus
  yourSeat: null
  reconnectToken: null
  seats: RoomSeatSnapshot[]
  game: RoomSpectatorGameSnapshot | null
  stakeAmount: number | null
  isGuestTrial: boolean
  isPrivateTableOrigin: boolean
  isTournamentMatchOrigin: boolean
  activeTableGifts: ActiveTableGiftSnapshot[]
}

export type BelotSpectateStartedMessage = {
  type: 'belot_spectate_started'
  roomId: string
}

export type BelotSpectateDenialCode =
  | 'feature_disabled'
  | 'connection_inactive'
  | 'not_authenticated'
  | 'vip_required'
  | 'room_not_found'
  | 'room_not_watchable'
  | 'participant'
  | 'active_game_commitment'
  | 'ludo_spectating'
  | 'already_watching_other_room'

export type BelotSpectateDeniedMessage = {
  type: 'belot_spectate_denied'
  roomId: string
  code: BelotSpectateDenialCode
  message: string
}

export type BelotSpectateEndedReason =
  | 'unwatched'
  | 'room_removed'
  | 'game_commitment'
  | 'ludo_spectating'
  | 'replaced'
  // Наблюдението е VIP функция: VIP е изтекъл или отнет по време на гледане.
  | 'vip_required'

export type BelotSpectateEndedMessage = {
  type: 'belot_spectate_ended'
  roomId: string
  reason: BelotSpectateEndedReason
}

/** Viewer-indicator: само за участниците на масата ("{име} гледа вашата игра"). */
export type BelotRoomSpectatorSnapshot = {
  profileId: string
  displayName: string
}

export type BelotRoomSpectatorsMessage = {
  type: 'belot_room_spectators'
  roomId: string
  spectators: BelotRoomSpectatorSnapshot[]
}

export type PrivateGameScoreUpdatedMessage = {
  type: 'private_game_score_updated'
  roomId: string
  teamAScore: number
  teamBScore: number
}

// --- Чат в чакалнята на частна маса (изолиран от lobby/friend/game chat) ---

export type PrivateRoomChatMessageSnapshot = {
  seq: number
  messageId: string
  senderProfileId: string | null
  senderDisplayName: string
  body: string
  createdAt: number
}

export type PrivateRoomChatHistoryMessage = {
  type: 'private_room_chat_history'
  privateRoomId: string
  messages: PrivateRoomChatMessageSnapshot[]
}

export type PrivateRoomChatMessageEventMessage = PrivateRoomChatMessageSnapshot & {
  type: 'private_room_chat_message'
  privateRoomId: string
  requestId?: string
}

export type PrivateRoomChatErrorCode =
  | 'not_authenticated'
  | 'not_member'
  | 'empty_body'
  | 'body_too_long'
  | 'invalid_body'
  | 'rate_limited'
  | 'duplicate_message'
  | 'muted'
  | 'mute_check_unavailable'

export type PrivateRoomChatErrorMessage = {
  type: 'private_room_chat_error'
  code: PrivateRoomChatErrorCode
  message: string
  requestId?: string
  /** Само при code === 'muted' — server-authoritative срок/причина на единния мют. */
  mutedUntil?: string
  reason?: string
}

// Етап 6: общият чат на масите (server/src/tables/tableChatService.ts) — същото
// съдържание като private_room_chat_*, с gameId + tableId (сега — „Свара“).
export type TableChatHistoryMessage = {
  type: 'table_chat_history'
  gameId: string
  tableId: string
  messages: PrivateRoomChatMessageSnapshot[]
}

export type TableChatMessageEventMessage = PrivateRoomChatMessageSnapshot & {
  type: 'table_chat_message'
  gameId: string
  tableId: string
  requestId?: string
}

export type TableChatErrorMessage = {
  type: 'table_chat_error'
  gameId: string
  tableId: string
  code: PrivateRoomChatErrorCode
  message: string
  requestId?: string
  mutedUntil?: string
  reason?: string
}

/** Известие за приключил мют — 'expired' (естествено) или 'unmuted' (предсрочно). */
export type MuteEndNoticeSnapshot = {
  noticeId: string
  kind: 'expired' | 'unmuted'
  mutedUntil: string | null
  endedAt: string
}

export type MuteEndNoticesMessage = {
  type: 'mute_end_notices'
  notices: MuteEndNoticeSnapshot[]
}

export type MuteEndNoticesClearedMessage = {
  type: 'mute_end_notices_cleared'
  noticeIds: string[]
}

export type ProfileLikedMessage = {
  type: 'profile_liked'
  fromProfileId: string
  fromDisplayName: string
  fromAvatarUrl: string | null
}

export type FriendRequestReceivedMessage = {
  type: 'friend_request_received'
  friendshipId: string
  fromProfileId: string
  fromDisplayName: string
  fromAvatarUrl: string | null
}

export type FriendRequestCancelledMessage = {
  type: 'friend_request_cancelled'
  friendshipId: string
  fromProfileId: string
}

export type FriendRequestRejectedMessage = {
  type: 'friend_request_rejected'
  friendshipId: string
}

export type FriendRequestAcceptedMessage = {
  type: 'friend_request_accepted'
  friendshipId: string
  fromProfileId: string
  fromDisplayName: string
  fromAvatarUrl: string | null
}

export type PendingFriendRequestsMessage = {
  type: 'pending_friend_requests'
  requests: Array<{
    friendshipId: string
    fromProfileId: string
    fromDisplayName: string
    fromAvatarUrl: string | null
  }>
}

export type PendingAcceptanceNotificationsMessage = {
  type: 'pending_acceptance_notifications'
  notifications: Array<{
    friendshipId: string
    fromProfileId: string
    fromDisplayName: string
    fromAvatarUrl: string | null
  }>
}

export type FriendAcceptanceNotificationReadMessage = {
  type: 'friend_acceptance_notification_read'
  friendshipId: string
}

export type CoinsGiftedMessage = {
  type: 'coins_gifted'
  amount: number
  fromDisplayName: string
  recipientNewBalance: number
}

export type PendingGiftNotificationsMessage = {
  type: 'pending_gift_notifications'
  gifts: Array<{ giftId: string; amount: number; fromDisplayName: string }>
}

// Virtual item gift system (Етап 1) — ОТДЕЛЕН domain от coins_gifted/
// pending_gift_notifications по-горе (директен coin transfer). Виж
// server/src/db/giftItemStore.ts.
export type GiftItemSnapshot = {
  giftItemId: string
  name: string
  imageUrl: string
  price: number
  isActive: boolean
  sortOrder: number
}

export type GiftItemReceivedMessage = {
  type: 'gift_item_received'
  transactionId: string
  itemName: string
  imageUrl: string
  fromDisplayName: string
  /** Стабилен sender profile_id — единственият идентификатор за "Подари и
   * ти" (fromDisplayName е само за показване). Optional за стари сървъри. */
  fromProfileId?: string | null
}

export type PendingGiftItemNotificationsMessage = {
  type: 'pending_gift_item_notifications'
  deliveries: Array<{
    transactionId: string
    giftItemId: string
    itemName: string
    imageUrl: string
    fromDisplayName: string
    fromProfileId?: string | null
  }>
}

// "Подари авоари" (Paid Gift Shop) durable recipient notification — ОТДЕЛЕН
// domain от CoinsGiftedMessage/PendingGiftNotificationsMessage (служебно
// "Подари жълтици") И GiftItemReceivedMessage/PendingGiftItemNotificationsMessage
// (Item Gift System) по-горе. bodyText е server-composed, immutable snapshot
// текст ("<PAYER> ви подари <reward>.") — клиентът НЕ реконструира текста.
export type PaidGiftNotificationReceivedMessage = {
  type: 'paid_gift_notification_received'
  purchaseId: string
  purchaseType: 'coin' | 'vip' | 'bundle'
  bodyText: string
}

export type PendingPaidGiftNotificationsMessage = {
  type: 'pending_paid_gift_notifications'
  notifications: Array<{
    purchaseId: string
    purchaseType: 'coin' | 'vip' | 'bundle'
    bodyText: string
  }>
}

export type TournamentPartnerInviteReceivedMessage = {
  type: 'tournament_partner_invite_received'
  invite: TournamentPartnerInviteSnapshot
}

export type TournamentPartnerInvitePopupDismissedMessage = {
  type: 'tournament_partner_invite_popup_dismissed'
  inviteId: string
  tournamentId: string
  popupDismissedAt: string | null
  notificationReadAt: string | null
}

export type TournamentPartnerInviteResolvedMessage = {
  type: 'tournament_partner_invite_resolved'
  inviteId: string
  tournamentId: string
  status: string
}

export type TournamentMatchAssignedMessage = {
  type: 'tournament_match_assigned'
  assignment: TournamentMatchAssignmentSnapshot
}

// Едно Белот участие: участието в турнира приключи (елиминиран отбор или
// изигран финал) — затваря известието „Започнал турнир“ за този турнир.
export type TournamentParticipationEndedMessage = {
  type: 'tournament_participation_ended'
  tournamentId: string
}

// Едно Белот участие: край на обикновен мач на участник с текущ турнирен
// мач — „Преиграй“ е скрит; assignment != null -> известие „Започнал турнир“.
export type BelotMatchEndedTournamentStatusMessage = {
  type: 'belot_match_ended_tournament_status'
  roomId: string
  replayBlocked: true
  assignment: TournamentMatchAssignmentSnapshot | null
}

// Realtime notice за team composition промяна извън partner-invite lifecycle
// (в момента: solo auto-pair, §A/§B "auto-pair solo players") — LEK payload,
// самото известие е само тригер за authoritative refetch (виж
// handleServerMessage), не носи готови данни за merge. Отделен от
// tournament_partner_invite_resolved нарочно — там ВИНАГИ участва invite,
// тук никога няма такъв, reuse на онова име би било подвеждащо.
export type TournamentTeamUpdatedMessage = {
  type: 'tournament_team_updated'
  tournamentId: string
  teamId: string
}

// Realtime notice за промяна на scheduled_start_at от creator-а (§ "EDIT
// SCHEDULED START" в task spec-а) — same lek-payload/authoritative-refetch
// pattern като tournament_team_updated. Отделен тип нарочно: reuse-ване на
// tournament_team_updated тук би било подвеждащо (никаква team composition
// промяна не участва в тази мутация).
export type TournamentScheduleUpdatedMessage = {
  type: 'tournament_schedule_updated'
  tournamentId: string
}

export type TournamentActiveParticipationMessage = {
  type: 'tournament_active_participation'
  tournamentId: string
}

export type TournamentFeederMatchCompletedMessage = {
  type: 'tournament_feeder_match_completed'
  tournamentId: string
  matchId: string
  roundType: TournamentRoundType
  winnerTeamId: string
  finalScoreTeamA: number | null
  finalScoreTeamB: number | null
}

export type TournamentFeederScoreProgressMessage = {
  type: 'tournament_feeder_score_progress'
  tournamentId: string
  matchId: string
  teamAId: string
  teamBId: string
  scoreTeamA: number
  scoreTeamB: number
  status: 'in_progress'
}

// "Турнирни срещи" (Виж игрите) — mirror на server/src/protocol/messageTypes.ts.
// Пристигат само докато клиентът е абониран (subscribe_tournament_matches).
export type TournamentMatchLiveScoreMessage = {
  type: 'tournament_match_live_score'
  tournamentId: string
  matchId: string
  roomId: string
  scoreTeamA: number
  scoreTeamB: number
}

export type TournamentMatchesChangedMessage = {
  type: 'tournament_matches_changed'
  tournamentId: string
}

// Server-initiated entry-fee refund notice (§4/§5 в task spec-а) — само за
// creator cancellation / fill-expiry auto-cancel refund-и до реално
// refund-нати online профили. Debit известията (join/partner invite) идват
// directly от HTTP response-а, не оттук.
export type TournamentEconomyNoticeMessage = {
  type: 'tournament_economy_notice'
  eventId: string
  tournamentId: string
  reason: 'creator_cancelled' | 'fill_expired' | 'scheduled_underfilled' | 'partner_left' | 'force_removed_by_creator' | 'force_removed_by_admin'
  amount: number
  occurredAt: string
}

// --- Общ лайв чат в лобито (разделен от ChatMessageReceivedMessage — това
// е публичен broadcast поток, не 1:1 нотификация между приятели) ---

export type LobbyChatMessageSnapshot = {
  seq: number
  messageId: string
  senderProfileId: string
  senderDisplayName: string
  /** Snapshot към момента на изпращане — само за оцветяване на името в чата. */
  senderIsChatAdmin: boolean
  senderRole: 'player' | 'chat_admin' | 'pika_team' | 'top_chat_admin' | 'subadmin' | 'admin'
  body: string
  createdAt: string
}

export type LobbyChatHistoryMessage = {
  type: 'lobby_chat_history'
  messages: LobbyChatMessageSnapshot[]
}

export type LobbyChatMessageEventMessage = LobbyChatMessageSnapshot & {
  type: 'lobby_chat_message'
  requestId?: string
}

export type LobbyChatMessageDeletedMessage = {
  type: 'lobby_chat_message_deleted'
  messageId: string
}

export type LobbyChatErrorCode =
  | 'not_authenticated'
  | 'guest_not_allowed'
  | 'empty_body'
  | 'body_too_long'
  | 'invalid_body'
  | 'duplicate_message'
  | 'rate_limited'
  | 'not_found'
  | 'already_deleted'
  | 'forbidden'

export type LobbyChatErrorMessage = {
  type: 'lobby_chat_error'
  code: LobbyChatErrorCode
  message: string
  requestId?: string
}

// --- "Теми" (topics) — Етап 1 добави чисто REST read-only слой (GET
// /api/topics, GET /api/topics/:id/messages) за initial/older история.
// Етап 2 добавя WS realtime push за НОВИ root съобщения (TopicMessage*
// типовете по-долу, ЧАСТ от ServerMessage union-а) — REST слоят по-горе
// остава непроменен и продължава да е canonical за history/pagination.

export type TopicSnapshot = {
  topicId: string
  slug: string
  title: string
  description: string | null
  isGeneral: boolean
  createdByProfileId: string | null
  status: 'active' | 'locked' | 'removed'
  sortOrder: number
  createdAt: string
  unreadCount: number
  /** Moderation (Етап 4) — null докато темата никога не е била заключвана. Server-authoritative expiry, виж topicModerationStore.ts. */
  lockedUntil: string | null
  lockedReason: string | null
}

/** Огледално на server-side TopicAttachmentSnapshot (protocol/messageTypes.ts). */
export type TopicAttachmentSnapshot = {
  attachmentId: string
  width: number
  height: number
  byteSize: number
  viewUrl: string
  downloadUrl: string
}

export type TopicMessageSnapshot = {
  seq: number
  messageId: string
  topicId: string
  parentMessageId: string | null
  senderProfileId: string
  senderDisplayName: string
  /** Derived от canonical profile data при read — ТЕКУЩИЯТ avatar, не snapshot от момента на писане. */
  senderAvatarUrl: string | null
  senderRole: 'player' | 'chat_admin' | 'pika_team' | 'top_chat_admin' | 'subadmin' | 'admin'
  /** Derived при четене — ТЕКУЩАТА роля на автора, само ако никът му се оцветява отличително (виж lobby/roleNicknameColor.ts). Optional за съвместимост с по-стар сървър. */
  senderNameHighlightRole?: NicknameHighlightRole | null
  /** Персонализация (Етап 3) — ТЕКУЩАТА активна персонализация на автора; липсва при изключена функция. */
  senderCustomization?: ProfileCustomizationDisplay
  body: string
  createdAt: string
  lastActivityAt: string
  unreadCount: number
  editedAt: string | null
  /** Етап 3 — batch-computed, виж server-side getMessageAggregatesByIds. */
  likeCount: number
  replyCount: number
  viewerHasLiked: boolean
  attachment: TopicAttachmentSnapshot | null
  /** Derived at read time — авторът В МОМЕНТА има ли активно section-wide Topics заглушаване (мутиращ индикатор брифа §1/§8). Никога reason/mutedUntil/moderator тук — само boolean. */
  isTopicsSectionMuted: boolean
}

/**
 * Reply (Етап 3) — огледално на TopicMessageSnapshot, но БЕЗ replyCount
 * (replies са едно ниво, никога нямат собствени replies) и БЕЗ VIP
 * badge-related данни (Продуктово решение: не показвай VIP badge до
 * авторите на replies).
 */
export type TopicReplySnapshot = {
  seq: number
  messageId: string
  topicId: string
  parentMessageId: string
  senderProfileId: string
  senderDisplayName: string
  senderAvatarUrl: string | null
  senderRole: 'player' | 'chat_admin' | 'pika_team' | 'top_chat_admin' | 'subadmin' | 'admin'
  /** Виж TopicMessageSnapshot.senderNameHighlightRole. */
  senderNameHighlightRole?: NicknameHighlightRole | null
  /** Персонализация (Етап 3) — ТЕКУЩАТА активна персонализация на автора; липсва при изключена функция. */
  senderCustomization?: ProfileCustomizationDisplay
  body: string
  createdAt: string
  editedAt: string | null
  likeCount: number
  viewerHasLiked: boolean
  attachment: TopicAttachmentSnapshot | null
  /** Derived at read time — виж TopicMessageSnapshot.isTopicsSectionMuted. */
  isTopicsSectionMuted: boolean
  /**
   * Само в REST страниците на нишка („Теми“): непрочетен ли е за зрителя
   * към момента на заявката (същите прагове като броячите). Live push-ът
   * не го носи — клиентът го приема за непрочетен, ако не е собствен.
   */
  isUnread?: boolean
}

/** Read-state контекст на отворена нишка („Теми“) от REST страницата с отговори. */
export type TopicThreadRepliesReadState = {
  lastSeenSeq: number
  firstUnreadSeq: number | null
  rootIsUnread: boolean
}

/**
 * Прозорец от отговори на нишка („Теми“): 'unread' = около първия непрочетен
 * (или края), 'latest' = последната страница, before/after = съседна страница.
 */
export type TopicThreadRepliesCursor =
  | { window: 'unread' }
  | { window: 'latest' }
  | { beforeSeq: number }
  | { afterSeq: number }

export type TopicThreadRepliesPageResult =
  | {
      ok: true
      replies: TopicReplySnapshot[]
      hasMoreBefore: boolean
      hasMoreAfter: boolean
      deletedMessageIds: string[]
      readState: TopicThreadRepliesReadState | null
    }
  | { ok: false; message: string }

export type TopicMessageCatchupMessage = {
  type: 'topic_message_catchup'
  topicId: string
  messages: TopicMessageSnapshot[]
  /** true = имало е повече нови съобщения от afterSeq, отколкото cap-ът позволява — падни обратно на REST recent refresh. */
  truncated: boolean
}

export type TopicMessageReceivedMessage = TopicMessageSnapshot & {
  type: 'topic_message'
  requestId?: string
}

export type TopicMessageErrorCode =
  | 'not_authenticated'
  | 'guest_not_allowed'
  | 'vip_required'
  | 'topic_not_found'
  | 'topic_locked'
  | 'topic_muted'
  | 'empty_body'
  | 'body_too_long'
  | 'invalid_body'
  | 'duplicate_message'
  | 'rate_limited'
  | 'invalid_image'
  | 'attachment_upload_failed'

export type TopicMessageErrorMessage = {
  type: 'topic_message_error'
  code: TopicMessageErrorCode
  message: string
  requestId?: string
  mutedUntil?: string
  topicId?: string
  reason?: string
}

// ─── Replies (Етап 3) ────────────────────────────────────────────────────

export type TopicReplyReceivedMessage = TopicReplySnapshot & {
  type: 'topic_reply'
  requestId?: string
}

export type TopicReplyErrorCode =
  | TopicMessageErrorCode
  | 'parent_not_found'
  | 'reply_to_reply_denied'

export type TopicReplyErrorMessage = {
  type: 'topic_reply_error'
  code: TopicReplyErrorCode
  message: string
  requestId: string
  mutedUntil?: string
  topicId?: string
  reason?: string
}

// ─── Likes (Етап 3) ──────────────────────────────────────────────────────

export type TopicMessageLikeChangedMessage = {
  type: 'topic_message_like_changed'
  messageId: string
  likeCount: number
}

export type TopicMessageLikeChangedSelfMessage = {
  type: 'topic_message_like_changed_self'
  messageId: string
  likeCount: number
  viewerHasLiked: boolean
  requestId: string
}

export type TopicMessageLikeErrorCode =
  | 'not_authenticated'
  | 'guest_not_allowed'
  | 'message_not_found'
  | 'rate_limited'

export type TopicMessageLikeErrorMessage = {
  type: 'topic_message_like_error'
  code: TopicMessageLikeErrorCode
  message: string
  requestId: string
}

/** Push при успешно създадена тема — до originator-а с matching requestId (popup lifecycle), до други directory subscribers БЕЗ requestId (mirror на server-side messageTypes.ts). Клиентът upsert-ва по topic.topicId. */
export type TopicCreatedMessage = {
  type: 'topic_created'
  topic: TopicSnapshot
  requestId?: string
}

export type TopicCreateErrorCode =
  | 'not_authenticated'
  | 'guest_not_allowed'
  | 'vip_required'
  | 'topic_muted'
  | 'empty_title'
  | 'title_too_long'
  | 'invalid_title'
  | 'topic_title_exists'
  | 'rate_limited'

export type TopicCreateErrorMessage = {
  type: 'topic_create_error'
  code: TopicCreateErrorCode
  message: string
  requestId: string
  mutedUntil?: string
  reason?: string
}

// ─── Moderation (Етап 4) ────────────────────────────────────────────────

/** HTTP response shape за lock/unlock actions — огледално на server-side TopicLockSnapshot (topicModerationStore.ts). */
export type TopicLockSnapshot = {
  isLocked: boolean
  lockedUntil: string | null
  lockedByAccountId: string | null
  lockedReason: string | null
}

/** HTTP response shape за mute/unmute actions — огледално на server-side TopicMuteSnapshot. */
export type TopicMuteSnapshot = {
  isMuted: boolean
  mutedUntil: string | null
  mutedByAccountId: string | null
  reason: string | null
}

export type TopicReportStatus = 'pending' | 'reviewed' | 'dismissed'

export type TopicReportSnapshot = {
  reportId: string
  topicId: string
  reporterProfileId: string | null
  reason: string
  status: TopicReportStatus
  reviewedByAccountId: string | null
  reviewedAt: string | null
  createdAt: string
}

export type TopicMuteEvidenceSourceKind = 'lafche_post' | 'topic_root' | 'topic_reply' | 'unspecified'
export type TopicMuteEvidenceStatus = 'active' | 'expired' | 'manually_unmuted'
export type TopicMuteEvidenceReasonCategory = 'insults' | 'provocation' | 'spam' | 'inappropriate_content' | 'other'

/** GET /api/topics/mute-evidence/mine отговор — БЕЗ moderator identity (mute-evidence брифа §6). */
export type TopicMuteEvidenceSelfEntry = {
  muteHistoryId: string
  sourceKind: TopicMuteEvidenceSourceKind
  sourceBodySnapshot: string
  sourceAttachment: { viewUrl: string; downloadUrl: string; width: number; height: number } | null
  sourceCreatedAt: string | null
  originalMessagePostDeleted: boolean
  reasonText: string | null
  reasonCategory: TopicMuteEvidenceReasonCategory | null
  durationMs: number
  mutedUntil: string
  status: TopicMuteEvidenceStatus
  unmutedAt: string | null
  createdAt: string
}

/** GET /api/topics/mute-evidence/profile/:profileId отговор — internal/moderator, с moderator identity. */
export type TopicMuteEvidenceModeratorEntry = {
  muteHistoryId: string
  muteAuditLogId: string
  sourceTopicId: string
  sourceMessageId: string | null
  sourceKind: TopicMuteEvidenceSourceKind
  sourceBodySnapshot: string
  sourceAttachment: { viewUrl: string; downloadUrl: string; width: number; height: number } | null
  sourceCreatedAt: string | null
  originalMessageDeletedAt: string | null
  mutedByAccountId: string | null
  mutedByRole: 'admin' | 'subadmin' | 'pika_team' | 'top_chat_admin'
  reasonText: string | null
  reasonCategory: TopicMuteEvidenceReasonCategory | null
  durationMs: number
  mutedUntil: string
  status: TopicMuteEvidenceStatus
  unmutedAt: string | null
  unmutedByAccountId: string | null
  createdAt: string
}

/** Public broadcast — ВСИЧКИ subscribers на темата виждат lock/unlock realtime, без refresh. */
export type TopicLockStateChangedMessage = {
  type: 'topic_lock_state_changed'
  topicId: string
  isLocked: boolean
  lockedUntil: string | null
  lockedReason: string | null
}

/**
 * Target-only (private) — САМО заглушеният/отглушеният потребител получава
 * това, не broadcast към всички subscribers. scope='topics_section' —
 * state-ът важи за ЦЯЛАТА секция "Теми" (create topic, root post, reply,
 * vip_dm), не само за `topicId` — `topicId` е само audit/source context,
 * НЕ enforcement scope филтър.
 */
export type TopicMuteStateChangedMessage = {
  type: 'topic_mute_state_changed'
  scope: 'topics_section'
  topicId: string
  isMuted: boolean
  mutedUntil: string | null
  reason: string | null
}

/** Public broadcast при изтриване на тема — клиентът маха subscription-а си локално и се прибира в Topics directory. */
export type TopicDeletedMessage = {
  type: 'topic_deleted'
  topicId: string
}

/**
 * Public broadcast при moderator delete на ОТДЕЛНО root съобщение или reply
 * (individual message/reply moderation) — различно от TopicDeletedMessage
 * (whole-topic delete). `parentMessageId === null` → target-ът е бил ROOT,
 * клиентът маха root И всички locally-loaded replies към него;
 * `parentMessageId !== null` → target-ът е бил REPLY, маха се само той.
 */
export type TopicMessageDeletedMessage = {
  type: 'topic_message_deleted'
  topicId: string
  messageId: string
  parentMessageId: string | null
  deletedAt: string
}

export type TopicMessageEditedMessage = {
  type: 'topic_message_edited'
  topicId: string
  messageId: string
  parentMessageId: string | null
  body: string
  editedAt: string
}

/**
 * Public broadcast (mute indicator icon брифа §7) — САМО boolean флаг за
 * конкретен профил, НЕ reason/mutedUntil/moderator identity (тези остават
 * private, само в target-only topic_mute_state_changed push-а и
 * moderator-only unmute popup-а). Изпраща се до ВСИЧКИ connections,
 * активно subscribe-нати за поне една Topics тема в момента (виж
 * topicMessageSubscribersByTopicId server-side) — не e per-topic, защото
 * section-wide mute важи навсякъде, а не само в темата, от която е
 * задействано модераторското действие.
 */
export type TopicProfileMuteStateChangedMessage = {
  type: 'topic_profile_mute_state_changed'
  profileId: string
  isTopicsSectionMuted: boolean
}

export type TopicUnreadCountChangedMessage = {
  type: 'topic_unread_count_changed'
  topicId: string
  unreadCount: number
}

export type TopicSeenUpdatedMessage = {
  type: 'topic_seen_updated'
  topicId: string
  lastSeenSeq: number
  unreadCount: number
}

export type TopicThreadUnreadCountChangedMessage = {
  type: 'topic_thread_unread_count_changed'
  topicId: string
  rootMessageId: string
  unreadCount: number
  topicUnreadCount: number
}

export type TopicThreadSeenUpdatedMessage = {
  type: 'topic_thread_seen_updated'
  topicId: string
  rootMessageId: string
  lastSeenSeq: number
  unreadCount: number
  topicUnreadCount: number
}

export type ServerMessage =
  | VoiceServerMessage
  | ConnectedMessage
  | NetFlagsMessage
  | PongMessage
  | ErrorMessage
  | GuestTrialErrorMessage
  | GuestTrialStatusMessage
  | RoomCreatedMessage
  | RoomJoinedMessage
  | RoomResumedMessage
  | RoomAttachedSilentMessage
  | RoomResumeFailedMessage
  | ActiveRoomLeftMessage
  | PartnerRatingSubmittedMessage
  | PartnerRatingResultMessage
  | CampaignMatchCreditResultMessage
  | RoomSnapshotMessage
  | PlayerProfileMessage
  | ChatMessageReceivedMessage
  | ChatMessageDeletedMessage
  | ChatConversationClearedMessage
  | MatchmakingJoinedMessage
  | MatchmakingStatusMessage
  | MatchmakingLeftMessage
  | MatchmakingExpiredMessage
  | MatchFoundMessage
  | SessionDisplacedMessage
  | SessionBannedMessage
  | SessionDeletedMessage
  | SessionDeletionRequestedMessage
  | ProfileVisibilityChangedMessage
  | SessionInGameMessage
  | CrossGameCommitmentBlockedMessage
  | TournamentStartWarningMessage
  | TournamentParticipationBlockedMessage
  | TournamentAutoExitNoticeMessage
  | EmojiReactionMessage
  | PhraseReactionMessage
  | TableGiftItemSentMessage
  | TableGiftSendResultMessage
  | PrivateRoomsListMessage
  | MatchmakingWaitingCountsMessage
  | SvaraMatchTimingMessage
  | SvaraPlayerLookedMessage
  | SvaraProgressUpdatedMessage
  | SvaraCommandResultMessage
  | SvaraCommandErrorMessage
  | SvaraTablesListMessage
  | SvaraWaitingTablesCountMessage
  | SvaraTableUpdatedMessage
  | SvaraTableLeftMessage
  | SvaraTableRemovedMessage
  | SvaraSpectatorUpdateMessage
  | SvaraSpectatorEndedMessage
  | SvaraSpectatorsMessage
  | SvaraGiftSentMessage
  | SvaraGiftSendResultMessage
  | SvaraActiveGiftsMessage
  | SvaraLobbyErrorMessage
  | SvaraTableExpiredMessage
  | TableInviteServerMessage
  | SvaraMatchSnapshotMessage
  | DominoLobbyServerMessage
  | DominoMatchServerMessage
  | DominoSpectatorServerMessage
  | LudoRoomsListMessage
  | LudoRoomUpdatedMessage
  | LudoRoomLeftMessage
  | LudoRoomExpiredMessage
  | LudoRoomKickedMessage
  | LudoRoomStartedMessage
  | LudoGameStartedMessage
  | LudoGameStateMessage
  | LudoSpectatorGameStateMessage
  | LudoSpectatorEndedMessage
  | LudoMatchSpectatorsMessage
  | LudoMatchLeftMessage
  | LudoMatchStatusMessage
  | LudoEmojiReactionMessage
  | LudoPhraseReactionMessage
  | LudoGiftSentMessage
  | LudoGiftSendResultMessage
  | PrivateRoomUpdatedMessage
  | PrivateRoomLeftMessage
  | PrivateRoomExpiredMessage
  | PrivateRoomInviteReceivedMessage
  | PrivateRoomInviteAcceptedMessage
  | PrivateRoomInviteAcceptConfirmedMessage
  | PrivateRoomInviteDeclinedMessage
  | PrivateRoomInviteExpiredMessage
  | PrivateRoomInviteCancelledMessage
  | PrivateRoomFriendBusyMessage
  | PrivateRoomPartnerInviteStatusMessage
  | PrivateRoomMemberLeftMessage
  | PrivateRoomClosedMessage
  | PrivateRoomKickedMessage
  | PrivateRoomFullMessage
  | PrivateRoomCreatedNoticeMessage
  | PrivateGamesListMessage
  | PrivateGameScoreUpdatedMessage
  | BelotSpectatorSnapshotMessage
  | BelotSpectateStartedMessage
  | BelotSpectateDeniedMessage
  | BelotSpectateEndedMessage
  | BelotRoomSpectatorsMessage
  | LudoGamesListMessage
  | PrivateRoomChatHistoryMessage
  | PrivateRoomChatMessageEventMessage
  | PrivateRoomChatErrorMessage
  | TableChatHistoryMessage
  | TableChatMessageEventMessage
  | TableChatErrorMessage
  | MuteEndNoticesMessage
  | MuteEndNoticesClearedMessage
  | ProfileLikedMessage
  | FriendRequestReceivedMessage
  | FriendRequestCancelledMessage
  | FriendRequestRejectedMessage
  | FriendRequestAcceptedMessage
  | PendingFriendRequestsMessage
  | PendingAcceptanceNotificationsMessage
  | FriendAcceptanceNotificationReadMessage
  | CoinsGiftedMessage
  | PendingGiftNotificationsMessage
  | GiftItemReceivedMessage
  | PendingGiftItemNotificationsMessage
  | PaidGiftNotificationReceivedMessage
  | PendingPaidGiftNotificationsMessage
  | PendingCampaignRewardNotificationsMessage
  | ActiveCampaignThemeMessage
  | ShopBannerOffersMessage
  | TournamentPartnerInviteReceivedMessage
  | TournamentPartnerInvitePopupDismissedMessage
  | TournamentPartnerInviteResolvedMessage
  | TournamentTeamUpdatedMessage
  | TournamentScheduleUpdatedMessage
  | TournamentMatchAssignedMessage
  | TournamentActiveParticipationMessage
  | TournamentParticipationEndedMessage
  | BelotMatchEndedTournamentStatusMessage
  | TournamentFeederMatchCompletedMessage
  | TournamentFeederScoreProgressMessage
  | TournamentMatchLiveScoreMessage
  | TournamentMatchesChangedMessage
  | TournamentEconomyNoticeMessage
  | LobbyChatHistoryMessage
  | LobbyChatMessageEventMessage
  | LobbyChatMessageDeletedMessage
  | LobbyChatErrorMessage
  | TopicMessageCatchupMessage
  | TopicMessageReceivedMessage
  | TopicMessageErrorMessage
  | TopicReplyReceivedMessage
  | TopicReplyErrorMessage
  | TopicMessageLikeChangedMessage
  | TopicMessageLikeChangedSelfMessage
  | TopicMessageLikeErrorMessage
  | TopicCreatedMessage
  | TopicCreateErrorMessage
  | TopicLockStateChangedMessage
  | TopicMuteStateChangedMessage
  | TopicDeletedMessage
  | TopicMessageDeletedMessage
  | TopicMessageEditedMessage
  | TopicProfileMuteStateChangedMessage
  | TopicUnreadCountChangedMessage
  | TopicSeenUpdatedMessage
  | TopicThreadUnreadCountChangedMessage
  | TopicThreadSeenUpdatedMessage
  | AdCampaignPendingAdsMessage
  | AdCampaignDispatchInvalidatedMessage
  | AdCampaignDeletedMessage
  | AdCampaignManagementCreatedMessage
  | AdCampaignManagementDispatchedMessage
  | AdCampaignManagementDeletedMessage
  | AdminAggregateDataChangedMessage
  | VipCommunicationPolicyUpdatedMessage
  | SupportMessageDeletedMessage

// --- "Рекламни кампании" (ad campaigns) — delivery push + management realtime sync ---

export type AdCampaignDispatchClientDto = {
  dispatchId: string
  campaignId: string
  imageUrl: string
  /** null = кампания без target link/path — клиентът НЕ показва бутон "Виж". */
  targetUrl: string | null
  sentAt: string
}

export type AdCampaignManagementDto = {
  campaignId: string
  imageUrl: string
  targetUrl: string | null
  createdAt: string
  createdByProfileId: string | null
  createdByDisplayName: string | null
  createdByRole: 'admin' | 'pika_team' | 'marketing'
  dispatchCount: number
  lastDispatchAt: string | null
}

export type AdCampaignPendingAdsMessage = {
  type: 'ad_campaign_pending_ads'
  dispatches: AdCampaignDispatchClientDto[]
}

export type AdCampaignDispatchInvalidatedMessage = {
  type: 'ad_campaign_dispatch_invalidated'
  dispatchId: string
}

export type AdCampaignDeletedMessage = {
  type: 'ad_campaign_deleted'
  campaignId: string
}

export type AdCampaignManagementCreatedMessage = {
  type: 'ad_campaign_management_created'
  campaign: AdCampaignManagementDto
}

export type AdCampaignManagementDispatchedMessage = {
  type: 'ad_campaign_management_dispatched'
  campaign: AdCampaignManagementDto
}

export type AdCampaignManagementDeletedMessage = {
  type: 'ad_campaign_management_deleted'
  campaignId: string
}

/**
 * Admin Information/Registered Profiles aggregate refresh fix (production
 * follow-up report) — минимален INVALIDATION сигнал, БЕЗ payload данни
 * (backend остава единствен source of truth), изпратен от сървъра
 * (broadcastAdminAggregateDataChangedToAdminConnections в index.ts) към
 * admin/subadmin WS connections ЕДИНСТВЕНО СЛЕД реално успешен hard-delete
 * COMMIT (immediate ИЛИ deferred match-end completion) — никога при
 * pending:true. Виж handleServerMessage в createLobbyFlowController.ts.
 */
export type AdminAggregateDataChangedMessage = {
  type: 'admin_aggregate_data_changed'
}

/**
 * „VIP ограничения за общуване“ — сменено е ефективното състояние (ръчно от администратор или по дата).
 * open=true: регистрираните без VIP пишат в Лафче/Теми и говорят в гласови маси; open=false: ограниченията
 * действат. Само сигнал към вече свързани клиенти (без презареждане) — сървърът остава авторитет при всяко
 * писане/говорене (виж vip_communication_policy_updated в server/src/index.ts, syncVipCommunicationPolicy).
 */
export type VipCommunicationPolicyUpdatedMessage = {
  type: 'vip_communication_policy_updated'
  open: boolean
}

/**
 * „Поддръжка“ — собственикът е изтрил (hard delete) свое admin съобщение.
 * Получават го потребителят на разговора и пълните admin-и (виж
 * broadcastSupportMessageDeleted в server/src/index.ts). Без данни за автора.
 */
export type SupportMessageDeletedMessage = {
  type: 'support_message_deleted'
  profileId: string
  messageId: string
}

type CreateGameServerClientOptions = {
  url?: string
  onOpen?: () => void
  onClose?: () => void
  onError?: (event: Event) => void
  onMessage?: (message: ServerMessage) => void
}

export type GameServerClient = {
  connect: () => void
  /**
   * Explicit, client-initiated disconnect. `reason` е optional, bounded
   * diagnostic identifier (НЕ PII/secret — виж CLOSE_REASON_MAX_BYTES по-долу
   * и callers-ите: 'auth_refresh'/'bid_watchdog'/'page_unload') — праща се
   * като WebSocket close reason (normal close code 1000), за да може сървърът
   * да различи explicit disconnect от normal/abnormal network close в своя
   * '[ws-close]' diagnostic log. НЕ добавяй нов caller без bounded, non-PII
   * reason string.
   */
  disconnect: (reason?: string) => void
  /**
   * Изоставя текущия socket като мъртъв и ВЕДНАГА вика onClose(), без да
   * чака closing handshake-а. При полуотворена TCP връзка (мобилна мрежа,
   * Wi-Fi/4G смяна, събуждане от sleep) readyState остава OPEN, send()
   * "успява" без нищо да стигне до сървъра, а след close() браузърът чака
   * Close frame от сървъра — Chromium до 60 сек — преди да изпрати 'close'.
   * Късните събития на изоставения socket се игнорират (socket !== thisSocket).
   * Връща false, ако няма текущ socket.
   */
  abandonUnresponsiveSocket: (reason: string) => boolean
  /**
   * net-recovery S1Φ (адитивен; Белот и Свара не го викат): прекратява текущия socket САМО ако е
   * CONNECTING (висящо свързване). При OPEN/CLOSING/липсващ socket — no-op (false). Затваря през
   * обичайния път (close 1000): ако нов connect() е стартиран преди 'close' събитието, то се
   * игнорира от защитата за собственост (socket !== thisSocket); иначе onClose се вика веднъж.
   */
  abortConnecting: (reason?: string) => boolean
  /**
   * net-recovery S1Φ: само за четене — състояние на текущия socket, епоха (нараства при всеки нов
   * socket) и кога е започнало свързването (Date.now()); null без socket.
   */
  getConnectionInfo: () => { state: 'connecting' | 'open' | 'closing' | 'closed'; epoch: number; startedAt: number | null }
  /** Милисекунди от последното съобщение (или open) на текущия OPEN socket; null без такъв. */
  getMsSinceLastServerMessage: () => number | null
  /**
   * S1В-2: Date.now() на последното съобщение (или open) по текущия или последния socket — остава известно и след затваряне
   * (за дълбочината на синхронизацията по отсъствие). null — още не е получавано нищо.
   */
  getLastServerMessageAt: () => number | null
  isConnected: () => boolean
  /** Неизпратени байтове в текущия socket (само за диагностика). */
  getBufferedAmount: () => number
  /** Гласов чат: voice_presence (presence/lease). false = WS не е отворен (нищо не е изпратено). */
  sendVoicePresence: (message: VoicePresenceClientMessage) => boolean
  ping: () => void
  createRoom: (displayName?: string) => void
  joinRoom: (roomId: string, displayName?: string) => void
  joinMatchmaking: (stake: MatchStake, displayName?: string) => void
  joinGuestTrial: (stake: MatchStake) => void
  leaveMatchmaking: () => void
  requestPlayerProfile: (roomId: string, seat: Seat) => void
  resumeRoom: (roomId: string, reconnectToken: string, silent?: boolean, reconnectOf?: string, reconnectAttempt?: number, priorAttempts?: Array<{ connectionId: string; proof: string }>) => void
  acknowledgeTournamentSemifinalResult: (tournamentId: string, semifinalMatchId: string) => void
  leaveActiveRoom: (roomId: string, acceptPenalty?: boolean) => void
  submitBidAction: (roomId: string, action: ClientBidAction) => void
  submitCutIndex: (roomId: string, cutIndex: number) => void
  submitPlayCard: (roomId: string, cardId: string, declarationKeys?: string[]) => void
  submitSweepDecision: (roomId: string, decision: 'accept' | 'decline') => void
  resumeHumanControl: (roomId: string) => void
  submitPartnerRating: (roomId: string, ratingValue: number, requestId: string) => void
  requestCampaignMatchCredit: (gameKind: 'belot' | 'ludo' | 'svara' | 'domino', roomId: string, matchEndedAt?: number) => void
  sendReplayVote: (roomId: string) => void
  sendLeaveMatchVote: (roomId: string) => void
  sendEmojiReaction: (roomId: string, emojiId: string) => void
  sendPhraseReaction: (roomId: string, phraseId: string) => void
  sendTableGift: (
    roomId: string,
    recipientProfileId: string,
    giftItemId: string,
    requestId: string,
  ) => void
  requestPrivateRoomsList: () => void
  requestLudoRoomsList: () => void
  createLudoRoom: (stake: MatchStake, playerCount: 2 | 4, manualStart: boolean, settings?: TableCreateSettings) => void
  joinLudoRoom: (ludoRoomId: string) => void
  leaveLudoRoom: () => void
  kickFromLudoRoom: (profileId: string) => void
  startLudoRoom: () => void
  requestLudoGameState: () => void
  /** true — кадърът е изпратен (сокетът е OPEN); false — изпуснат (net-recovery S1Б: end_ack при затворен сокет). */
  leaveLudoMatch: (matchId: string, source?: LudoLeaveSource) => boolean
  /** B3 (net-recovery S1Б; A§8.2): само четене. true — изпратено; false — сокетът не е OPEN. */
  requestLudoMatchStatus: (matchId: string) => boolean
  requestLudoRoll: (matchId: string, expectedRevision: number) => void
  requestLudoMove: (matchId: string, expectedRevision: number, slot: LudoPieceSlot) => void
  requestLudoReclaim: (matchId: string, expectedRevision: number) => void
  sendLudoEmojiReaction: (matchId: string, emojiId: string) => void
  sendLudoPhraseReaction: (matchId: string, phraseId: string) => void
  sendLudoGift: (matchId: string, recipientProfileId: string, giftItemId: string, requestId: string) => void
  requestLudoGamesList: () => void
  watchLudoMatch: (matchId: string) => void
  unwatchLudoMatch: (matchId: string) => void
  watchBelotRoom: (roomId: string) => void
  unwatchBelotRoom: (roomId: string) => void
  // Свара (Етап 2Б.3.7.2) — mirror на Ludo методите по-горе. requestId за
  // create/join/leave/start се генерира тук (crypto.randomUUID()), както при
  // другите send-and-forget convenience методи в тоя клиент; само
  // submitSvaraCommand приема commandId от caller-а (идемпотентност/retry).
  requestSvaraTablesList: () => void
  /** Домино (Етап 5Е): защитеното състояние (без matchId — активният мач на профила), команда, непоказани резултати, потвърждение на резултат. Командите НЕ се повтарят автоматично. */
  requestDominoRoomsList: (requestId?: string) => void
  requestDominoGamesList: (requestId?: string) => void
  createDominoRoom: (input: DominoCreateRoomInput, requestId?: string) => void
  joinDominoRoom: (roomId: string, requestId?: string) => void
  leaveDominoRoom: (roomId: string, requestId?: string) => void
  startDominoRoom: (roomId: string, requestId?: string) => void
  removeDominoRoomPlayer: (roomId: string, targetProfileId: string, requestId?: string) => void
  requestDominoMatchState: (matchId?: string, requestId?: string) => void
  submitDominoCommand: (matchId: string, command: DominoWireCommand, requestId?: string) => void
  requestDominoResults: (requestId?: string) => void
  acknowledgeDominoResult: (matchId: string, requestId?: string) => void
  requestDominoCancellations: (requestId?: string) => void
  acknowledgeDominoCancellation: (matchId: string, requestId?: string) => void
  /** Етап 7В: емотикон към масата на мача (без отговор). */
  sendDominoEmojiReaction: (matchId: string, emojiId: string) => void
  sendDominoGift: (matchId: string, recipientProfileId: string, giftItemId: string, requestId: string) => void
  /** Наблюдение на активен мач („Гледай“): само публичният изглед; отговорът е domino_spectator_update (или domino_spectator_error). „Излез“ приключва наблюдението. Зрителят не изпраща игрови команди. */
  watchDominoMatch: (matchId: string, requestId?: string) => void
  unwatchDominoMatch: (matchId: string, requestId?: string) => void
  /** Етап 6Б6Б: само броячът на чакащите маси (изход от режима „пълен списък“). Само към сървър с connected.svaraWaitingTablesCount. */
  subscribeSvaraWaitingTablesCount: () => void
  /** Връща requestId на заявката (отказът svara_lobby_error носи същия). */
  createSvaraTable: (capacity: 2 | 3 | 4, entryFee: number, entryPercent: SvaraEntryPercent, startMode: SvaraStartMode, settings?: TableCreateSettings) => string
  /** seat — избраното свободно място; без него сървърът дава първото свободно. */
  joinSvaraTable: (matchId: string, seat?: number) => void
  leaveSvaraTable: (matchId: string) => void
  startSvaraTable: (matchId: string) => void
  removeSvaraTablePlayer: (matchId: string, targetProfileId: string) => void
  inviteToTable: (gameId: TableInviteGameId, tableId: string, toProfileIds: string[]) => void
  cancelTableInvite: (gameId: TableInviteGameId, inviteId: string) => void
  respondTableInvite: (gameId: TableInviteGameId, inviteId: string, accept: boolean) => void
  /** Етап 2 „приоритет на турнирите“: „Продължи“ (повтаря спряната заявка еднократно) или „Отказ“. */
  resolveTournamentStartWarning: (warningId: string, decision: 'continue' | 'cancel') => void
  requestTableInviteState: (gameId: TableInviteGameId) => void
  /** ВРЕМЕННО — тестови ботове за Свара. */
  fillSvaraTableWithBots: (matchId: string) => void
  requestSvaraTableState: (matchId: string) => void
  /** Наблюдение („Гледай“) на започнал мач (сървърът проверява достъпа). */
  watchSvaraTable: (matchId: string) => void
  unwatchSvaraTable: (matchId: string) => void
  sendSvaraGift: (matchId: string, recipientProfileId: string, giftItemId: string, requestId: string) => void
  submitSvaraCommand: (matchId: string, commandId: string, expectedRevision: number, command: SvaraParticipantCommand, context?: SvaraCommandContext) => void
  subscribeTournamentMatches: (tournamentId: string, token: string) => void
  unsubscribeTournamentMatches: (tournamentId: string) => void
  requestPrivateGamesList: () => void
  createPrivateRoom: (stake: MatchStake, isLocked: boolean, waitMinutes: 5 | 10 | 15 | 30, manualStart: boolean, humanTurnTimeoutMs: HumanTurnTimeoutMs, invitePartner: boolean, voiceEnabled?: boolean) => void
  joinPrivateRoomSlot: (privateRoomId: string, team: Team, slotIndex: 0 | 1) => void
  leavePrivateRoom: () => void
  inviteToPrivateRoom: (toProfiles: Array<{ profileId: string; displayName: string }>) => void
  cancelPrivateRoomInvite: (inviteId: string) => void
  respondPrivateRoomInvite: (inviteId: string, accept: boolean) => void
  invitePrivateRoomPartner: (toProfileId: string) => void
  cancelPrivateRoomPartnerInvite: () => void
  releasePrivateRoomPartnerSeat: () => void
  dismissPrivateRoomPartnerNotice: () => void
  addBotToPrivateRoomTeam: (team: Team) => void
  removeBotFromPrivateRoomTeam: (team: Team) => void
  startPrivateRoom: () => void
  kickFromPrivateRoom: (team: Team, slotIndex: 0 | 1) => void
  subscribePrivateRoomChat: (privateRoomId: string) => void
  unsubscribePrivateRoomChat: (privateRoomId: string) => void
  sendPrivateRoomChatMessage: (privateRoomId: string, body: string, requestId?: string) => void
  /** Етап 6: общият чат на масата (Свара) — членството проверява сървърът. */
  subscribeTableChat: (gameId: string, tableId: string) => void
  unsubscribeTableChat: (gameId: string, tableId: string) => void
  sendTableChatMessage: (gameId: string, tableId: string, body: string, requestId?: string) => void
  subscribeLobbyChat: () => void
  unsubscribeLobbyChat: () => void
  sendLobbyChatMessage: (body: string, requestId?: string) => void
  subscribeTopicMessages: (topicId: string, afterSeq: number) => void
  unsubscribeTopicMessages: (topicId: string) => void
  sendTopicMessage: (topicId: string, body: string, requestId: string, imageDataUrl?: string) => void
  sendTopicReply: (topicId: string, parentMessageId: string, body: string, requestId: string, imageDataUrl?: string) => void
  toggleTopicMessageLike: (messageId: string, requestId: string) => void
  createTopic: (title: string, requestId: string) => void
  subscribeTopicsDirectory: () => void
  unsubscribeTopicsDirectory: () => void
  subscribeAdCampaignManagement: () => void
  unsubscribeAdCampaignManagement: () => void
  requestPendingAdCampaigns: () => void
  /** „Празнични оферти“: пита сървъра за допустима банер оферта (отговорът е `shop_banner_offers`). */
  requestShopBannerOffers: () => void
  ackMuteEndNotice: (noticeId: string) => void
  markAdCampaignDispatchShown: (dispatchId: string) => void
  dismissAdCampaignDispatch: (dispatchId: string) => void
  clickAdCampaignDispatch: (dispatchId: string) => void
}

/**
 * Протокол „приоритет на турнирите“ (версия 1): ТОЗИ клиент познава и показва tournament_start_warning
 * и tournament_participation_blocked. Заявява се при свързване (?tp=1 в URL на WebSocket); сървърът
 * праща тези съобщения само на връзка, която го е заявила — иначе връща обичайния отказ на играта.
 * Стар сървър параметъра просто игнорира (`ws` сравнява пътя без query низа).
 */
export const TOURNAMENT_PRIORITY_PROTOCOL_PARAM = 'tp'
export const TOURNAMENT_PRIORITY_PROTOCOL_VERSION = 1

function withTournamentPriorityProtocol(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    parsed.searchParams.set(TOURNAMENT_PRIORITY_PROTOCOL_PARAM, String(TOURNAMENT_PRIORITY_PROTOCOL_VERSION))
    return parsed.toString()
  } catch {
    return rawUrl
  }
}

function getDefaultServerUrl(): string {
  // Native (Capacitor) билд: WebSocket към абсолютния адрес на сървъра (wss://…/ws), не към origin-а на приложението.
  const nativeServerUrl = getNativeServerWebSocketUrl()
  if (nativeServerUrl !== null) return nativeServerUrl

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const hostname = window.location.hostname
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return `${protocol}//${hostname}:3001/ws`
  }
  return `${protocol}//${window.location.host}/ws`
}

/** Етап 4: полетата от общата форма — срокът и времето за реакция винаги изрично; locked — само при заключена маса. */
function tableCreateSettingsFields(settings: TableCreateSettings | undefined): { locked?: true; waitMinutes?: TableWaitMinutesOption; turnSeconds?: TableTurnSecondsOption } {
  if (settings === undefined) return {}
  return { ...(settings.locked ? { locked: true as const } : {}), waitMinutes: settings.waitMinutes, turnSeconds: settings.turnSeconds }
}

function isServerMessage(value: unknown): value is ServerMessage {
  return typeof value === 'object' && value !== null && 'type' in value
}

/** Native: относителните медийни адреси (/uploads/…, галерия) стават абсолютни към game сървъра (виж platform/nativeMediaUrls.ts). В уеб билда е no-op. */
function normalizeServerMessageText(rawText: string): string {
  if (!IS_NATIVE_APP) return rawText
  const serverOrigin = getNativeServerOrigin()
  return serverOrigin === null ? rawText : absolutizeServerMediaUrlsInJson(rawText, serverOrigin)
}

function safeParseServerMessage(rawText: string): ServerMessage | null {
  try {
    const parsed = JSON.parse(normalizeServerMessageText(rawText)) as unknown

    if (!isServerMessage(parsed)) {
      return null
    }

    return parsed
  } catch {
    return null
  }
}

export function createGameServerClient(
  options: CreateGameServerClientOptions = {},
): GameServerClient {
  const url = withTournamentPriorityProtocol(options.url ?? getDefaultServerUrl())
  let socket: WebSocket | null = null
  // Последен признак на живот (open или съобщение) на ТЕКУЩИЯ socket — за
  // liveness проверката (createConnectionLivenessMonitor).
  let lastServerMessageAt = 0
  // net-recovery S1Φ: епоха на сокетите (нараства при всеки нов socket) и началото на текущото свързване.
  let socketEpoch = 0
  let socketStartedAt: number | null = null

  function send(message: ClientMessage): void {
    trySend(message)
  }

  /** Като send(), но съобщава дали кадърът е изпратен (net-recovery S1Б). */
  function trySend(message: ClientMessage): boolean {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      console.warn('[game-server] socket is not open')
      return false
    }

    socket.send(JSON.stringify(message))
    return true
  }

  function connect(): void {
    if (
      socket &&
      (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
    ) {
      return
    }

    // Socket-instance ownership guard — `thisSocket` е stable reference към
    // ИМЕННО тази WebSocket instance, capture-ната в closure-а на всеки от
    // 4-те listener-а по-долу. Всеки listener проверява `socket === thisSocket`
    // ПРЕДИ да пипне shared `socket` променливата или да извика lifecycle
    // callback — гарантира, че stale close/error/message/open от ПО-СТАР
    // socket (напр. бавен/забавен network close, пристигнал СЛЕД като нов
    // connect() вече е презаписал `socket` с по-нова instance) никога не може
    // да занули по-новата връзка или да third-не onXxx() от нейно име (виж
    // GameServerClient.disconnect() doc коментара за race-а, който това
    // предотвратява). Message-и от `thisSocket` физически не могат да
    // пристигнат на друга instance (browser WebSocket event target-ите са per-
    // instance), но guard-ът тук пази срещу СЪЩИЯ stale-ownership проблем: A's
    // late-arriving message не бива да се третира като принадлежащ на "текущата"
    // връзка, ако B вече е поела тази роля.
    const thisSocket = new WebSocket(url)
    socket = thisSocket
    socketEpoch += 1
    socketStartedAt = Date.now()

    thisSocket.addEventListener('open', () => {
      if (socket !== thisSocket) return
      lastServerMessageAt = Date.now()
      options.onOpen?.()
    })

    thisSocket.addEventListener('close', () => {
      if (socket !== thisSocket) return
      socket = null
      options.onClose?.()
    })

    thisSocket.addEventListener('error', (event) => {
      if (socket !== thisSocket) return
      options.onError?.(event)
    })

    thisSocket.addEventListener('message', (event) => {
      if (socket !== thisSocket) return

      const receivedAt = Date.now()
      lastServerMessageAt = receivedAt
      const message = safeParseServerMessage(String(event.data))

      if (!message) {
        console.warn('[game-server] invalid server message:', event.data)
        return
      }

      // Clock offset sample при самото получаване (преди буфериране/render),
      // за да позиционира countdown лентите спрямо server deadline-а.
      if (message.type === 'room_snapshot' || message.type === 'belot_spectator_snapshot') {
        sharedServerClock.recordServerNowSample(message.game?.serverNow, receivedAt)
      }
      if (message.type === 'svara_match_timing') {
        sharedServerClock.recordServerNowSample(message.serverNow, receivedAt)
      }
      // `pong.timestamp` е сървърното Date.now() при отговора на `ping` — проба със същата семантика като останалите (сървърно време − получаване = отместване − еднопосочна латентност).
      // „Домино“ няма съобщение със сървърно време и калибрира часовника с пингове (serverClockSync.ts); иначе броячът на хода би се сравнявал с неточния часовник на устройството.
      if (message.type === 'pong') {
        sharedServerClock.recordServerNowSample(message.timestamp, receivedAt)
      }

      console.log('[game-server] message', message.type, message)
      options.onMessage?.(message)
    })
  }

  // WebSocket spec (WHATWG HTML §websocket, close(code, reason)): reason,
  // ONCE UTF-8 ENCODED, must be ≤123 bytes, иначе close() хвърля SyntaxError
  // SYNCHRONOUSLY. String.prototype.slice() брои UTF-16 code units, НЕ UTF-8
  // bytes — 100 non-ASCII символа (напр. кирилица, 2 bytes/char) могат лесно
  // да encode-нат до >200 bytes, далеч над лимита. Bound-ваме по РЕАЛНАТА
  // encoded дължина (codepoint-safe truncation, никога не реже surrogate
  // pair по средата), за да не throw-не close() за какъвто и да е бъдещ
  // caller — не само за днешните 3 chisto-ASCII literal reasons.
  const CLOSE_REASON_MAX_BYTES = 100
  const closeReasonEncoder = new TextEncoder()

  function boundCloseReasonBytes(reason: string): string {
    if (closeReasonEncoder.encode(reason).byteLength <= CLOSE_REASON_MAX_BYTES) {
      return reason
    }
    const codepoints = Array.from(reason)
    while (codepoints.length > 0) {
      codepoints.pop()
      const candidate = codepoints.join('')
      if (closeReasonEncoder.encode(candidate).byteLength <= CLOSE_REASON_MAX_BYTES) {
        return candidate
      }
    }
    return ''
  }

  function disconnect(reason?: string): void {
    if (!socket) {
      return
    }

    // ВАЖНО: `socket` НЕ се null-ва тук веднага (за разлика от старото
    // поведение). close listener-ът, регистриран в connect() по-горе, е
    // ЕДИНСТВЕНИЯТ, който прави cleanup (socket=null + onClose()) — той го
    // прави, когато реалният WS close event пристигне, guard-нат срещу
    // stale-ownership (виж connect() doc коментара). Ако null-нем тук
    // synchronously, разваляме точно тази гаранция: последващ connect(),
    // случил се ПРЕДИ реалният close event на тази instance да пристигне,
    // веднага презаписва `socket` с нова instance — точно сценарият, който
    // guard-ът в close listener-а е проектиран да разпознае safe (thisSocket
    // !== socket -> skip). Explicit disconnect() продължава да води до точно
    // ЕДИН onClose() извикване, защото closeCode 1000 гарантирано тригва
    // browser-ния 'close' event на ТОЗИ socket.
    //
    // normal close code 1000 + optional bounded, non-PII diagnostic reason —
    // праща се в WS close frame-а, който сървърът чете (виж index.ts's
    // '[ws-close]' log) за да различи explicit disconnect от network close.
    // Explicit if/else (не подаване на `undefined` directно) — избягва
    // разчитане на WebIDL default-value поведение за optional параметъра
    // между различни browser engines.
    if (reason !== undefined) {
      socket.close(1000, boundCloseReasonBytes(reason))
    } else {
      socket.close(1000)
    }
  }

  function abandonUnresponsiveSocket(reason: string): boolean {
    const deadSocket = socket
    if (!deadSocket) {
      return false
    }

    // Null-ваме synchronously (за разлика от disconnect()): close listener-ът
    // на изоставения socket вече няма да мине guard-а, затова onClose() се
    // вика ТУК — точно веднъж — и connect() може веднага да отвори нов socket.
    socket = null
    try {
      deadSocket.close(4000, boundCloseReasonBytes(reason))
    } catch {
      // Best effort — socket-ът и без това е изоставен.
    }
    options.onClose?.()
    return true
  }

  function abortConnecting(reason?: string): boolean {
    const pending = socket
    if (pending === null || pending.readyState !== WebSocket.CONNECTING) {
      return false
    }
    // Същият затварящ път като disconnect(): close 1000 (+ ограничена диагностична причина).
    try {
      if (reason !== undefined) {
        pending.close(1000, boundCloseReasonBytes(reason))
      } else {
        pending.close(1000)
      }
    } catch {
      return false
    }
    return true
  }

  function getConnectionInfo(): { state: 'connecting' | 'open' | 'closing' | 'closed'; epoch: number; startedAt: number | null } {
    if (socket === null) return { state: 'closed', epoch: socketEpoch, startedAt: null }
    const readyState = socket.readyState
    const state = readyState === WebSocket.CONNECTING ? 'connecting'
      : readyState === WebSocket.OPEN ? 'open'
        : readyState === WebSocket.CLOSING ? 'closing'
          : 'closed'
    return { state, epoch: socketEpoch, startedAt: socketStartedAt }
  }

  function getMsSinceLastServerMessage(): number | null {
    if (socket?.readyState !== WebSocket.OPEN) {
      return null
    }
    return Math.max(0, Date.now() - lastServerMessageAt)
  }

  function getLastServerMessageAt(): number | null {
    return lastServerMessageAt > 0 ? lastServerMessageAt : null
  }

  function isConnected(): boolean {
    return socket?.readyState === WebSocket.OPEN
  }

  function ping(): void {
    send({ type: 'ping' })
  }

  function createRoom(displayName?: string): void {
    send({
      type: 'create_room',
      displayName,
    })
  }

  function joinRoom(roomId: string, displayName?: string): void {
    send({
      type: 'join_room',
      roomId,
      displayName,
    })
  }

  function joinMatchmaking(stake: MatchStake, displayName?: string): void {
    send({
      type: 'join_matchmaking',
      stake,
      displayName,
    })
  }

  function leaveMatchmaking(): void {
    send({
      type: 'leave_matchmaking',
    })
  }

  function joinGuestTrial(stake: MatchStake): void {
    send({
      type: 'join_guest_trial',
      stake,
    })
  }

  function requestPlayerProfile(roomId: string, seat: Seat): void {
    send({
      type: 'request_player_profile',
      roomId,
      seat,
    })
  }

  // silent requests the server perform the exact same seat attachment but
  // respond with room_attached_silent instead of room_resumed, so the caller
  // can attach a tournament round-transition room in the background without
  // navigating to the active-room screen (see activeRoom's
  // armPendingTournamentSilentEntry / the lobby's STATE B silent attach).
  function resumeRoom(roomId: string, reconnectToken: string, silent?: boolean, reconnectOf?: string, reconnectAttempt?: number, priorAttempts?: Array<{ connectionId: string; proof: string }>): void {
    send({
      type: 'resume_room',
      roomId,
      reconnectToken,
      ...(silent === true ? { silent: true } : {}),
      ...(reconnectOf !== undefined ? { reconnectOf } : {}),
      ...(reconnectAttempt !== undefined ? { reconnectAttempt } : {}),
      ...(priorAttempts !== undefined && priorAttempts.length > 0 ? { priorAttempts } : {}),
    })
  }

  function acknowledgeTournamentSemifinalResult(tournamentId: string, semifinalMatchId: string): void {
    send({
      type: 'tournament_semifinal_result_acknowledge',
      tournamentId,
      semifinalMatchId,
    })
  }

  function leaveActiveRoom(roomId: string, acceptPenalty = false): void {
    send({
      type: 'leave_active_room',
      roomId,
      acceptPenalty,
    })
  }

  function submitBidAction(roomId: string, action: ClientBidAction): void {
    send({
      type: 'submit_bid_action',
      roomId,
      action,
    })
  }

  function submitCutIndex(roomId: string, cutIndex: number): void {
    send({
      type: 'submit_cut_index',
      roomId,
      cutIndex,
    })
  }

  function submitPlayCard(
    roomId: string,
    cardId: string,
    declarationKeys: string[] = [],
  ): void {
    send({
      type: 'submit_play_card',
      roomId,
      cardId,
      declarationKeys,
    })
  }

  function submitSweepDecision(roomId: string, decision: 'accept' | 'decline'): void {
    send({
      type: 'submit_sweep_decision',
      roomId,
      decision,
    })
  }

  function resumeHumanControl(roomId: string): void {
    send({
      type: 'resume_human_control',
      roomId,
    })
  }

  function submitPartnerRating(roomId: string, ratingValue: number, requestId: string): void {
    send({
      type: 'submit_partner_rating',
      roomId,
      ratingValue,
      requestId,
    })
  }

  function requestCampaignMatchCredit(gameKind: 'belot' | 'ludo' | 'svara' | 'domino', roomId: string, matchEndedAt?: number): void {
    send({
      type: 'request_campaign_match_credit',
      gameKind,
      roomId,
      matchEndedAt,
    })
  }

  function sendReplayVote(roomId: string): void {
    send({
      type: 'request_replay',
      roomId,
    })
  }

  function sendLeaveMatchVote(roomId: string): void {
    send({
      type: 'request_leave_match',
      roomId,
    })
  }

  function sendEmojiReaction(roomId: string, emojiId: string): void {
    send({
      type: 'send_emoji_reaction',
      roomId,
      emojiId,
    })
  }

  function sendPhraseReaction(roomId: string, phraseId: string): void {
    send({
      type: 'send_phrase_reaction',
      roomId,
      phraseId,
    })
  }

  function sendTableGift(
    roomId: string,
    recipientProfileId: string,
    giftItemId: string,
    requestId: string,
  ): void {
    send({
      type: 'send_table_gift',
      roomId,
      recipientProfileId,
      giftItemId,
      requestId,
    })
  }

  function requestPrivateRoomsList(): void {
    send({ type: 'request_private_rooms_list' })
  }

  function requestLudoRoomsList(): void { send({ type: 'request_ludo_rooms_list' }) }
  function createLudoRoom(stake: MatchStake, playerCount: 2 | 4, manualStart: boolean, settings?: TableCreateSettings): void {
    // Етап 4: общата форма изпраща срока и времето за реакция ИЗРИЧНО; без settings — досегашната заявка.
    send({ type: 'create_ludo_room', stake, playerCount, manualStart, ...tableCreateSettingsFields(settings),
      // Етап 7: гласов чат — само при изричен избор (правото решава сървърът).
      ...(settings?.voiceEnabled === true ? { voiceEnabled: true } : {}) })
  }
  function joinLudoRoom(ludoRoomId: string): void { send({ type: 'join_ludo_room', ludoRoomId }) }
  function leaveLudoRoom(): void { send({ type: 'leave_ludo_room' }) }
  function kickFromLudoRoom(profileId: string): void { send({ type: 'kick_from_ludo_room', profileId }) }
  function startLudoRoom(): void { send({ type: 'start_ludo_room' }) }
  function requestLudoGameState(): void { send({ type: 'ludo_game_state_request' }) }
  // `source` е само диагностичен (сървърът го логва, но не влияе на leave()); без него
  // кадърът е същият като преди (стар backend също го игнорира).
  function leaveLudoMatch(matchId: string, source?: LudoLeaveSource): boolean {
    return trySend(source === undefined ? { type: 'leave_ludo_match', matchId } : { type: 'leave_ludo_match', matchId, source })
  }
  function requestLudoMatchStatus(matchId: string): boolean { return trySend({ type: 'ludo_match_status_request', matchId }) }
  function requestLudoRoll(matchId: string, expectedRevision: number): void { send({ type: 'ludo_roll_request', matchId, expectedRevision }) }
  function requestLudoMove(matchId: string, expectedRevision: number, slot: LudoPieceSlot): void { send({ type: 'ludo_move_request', matchId, expectedRevision, slot }) }
  function requestLudoReclaim(matchId: string, expectedRevision: number): void { send({ type: 'ludo_reclaim_request', matchId, expectedRevision }) }
  function sendLudoEmojiReaction(matchId: string, emojiId: string): void { send({ type: 'send_ludo_emoji_reaction', matchId, emojiId }) }
  function sendLudoPhraseReaction(matchId: string, phraseId: string): void { send({ type: 'send_ludo_phrase_reaction', matchId, phraseId }) }
  function sendLudoGift(matchId: string, recipientProfileId: string, giftItemId: string, requestId: string): void {
    send({ type: 'send_ludo_gift', matchId, recipientProfileId, giftItemId, requestId })
  }
  function requestLudoGamesList(): void { send({ type: 'request_ludo_games_list' }) }
  // Spectator mode ("Гледай", Phase 2) — read-only subscription към ЧУЖД
  // активен match, виж server/src/index.ts watch_ludo_match/unwatch_ludo_match
  // handler-ите (Phase 1).
  function watchLudoMatch(matchId: string): void { send({ type: 'watch_ludo_match', matchId }) }
  function unwatchLudoMatch(matchId: string): void { send({ type: 'unwatch_ludo_match', matchId }) }
  // Belot Spectator Mode ("Гледай", Phase 3A) — НИКОГА join_room/resume_room/
  // leave_active_room; spectator няма reconnectToken (виж server-а).
  function watchBelotRoom(roomId: string): void { send({ type: 'watch_belot_room', roomId }) }
  function unwatchBelotRoom(roomId: string): void { send({ type: 'unwatch_belot_room', roomId }) }
  function requestSvaraTablesList(): void { send({ type: 'request_svara_tables_list' }) }
  // Домино — лоби и чакални (Етап 7А). Само изпращане: правилата, правото и състоянието са на сървъра; `roomId` пази от закъсняла команда към друга маса.
  function dominoRequestFields(requestId?: string): { requestId?: string } { return requestId === undefined ? {} : { requestId } }
  function requestDominoRoomsList(requestId?: string): void { send({ type: 'request_domino_rooms_list', ...dominoRequestFields(requestId) }) }
  /** „Играещи“ и „Приключили“ (само четене); отговорът е domino_games_list, после при всяка промяна на мачовете. */
  function requestDominoGamesList(requestId?: string): void { send({ type: 'request_domino_games_list', ...dominoRequestFields(requestId) }) }
  function createDominoRoom(input: DominoCreateRoomInput, requestId?: string): void {
    send({ type: 'create_domino_room', ...dominoRequestFields(requestId), capacity: input.capacity, entryFee: input.entryFee, startMode: input.startMode, waitMinutes: input.waitMinutes, turnSeconds: input.turnSeconds,
      ...(input.locked ? { locked: true } : {}), ...(input.voiceEnabled ? { voiceEnabled: true } : {}) })
  }
  function joinDominoRoom(roomId: string, requestId?: string): void { send({ type: 'join_domino_room', ...dominoRequestFields(requestId), roomId }) }
  function leaveDominoRoom(roomId: string, requestId?: string): void { send({ type: 'leave_domino_room', ...dominoRequestFields(requestId), roomId }) }
  function startDominoRoom(roomId: string, requestId?: string): void { send({ type: 'start_domino_room', ...dominoRequestFields(requestId), roomId }) }
  function removeDominoRoomPlayer(roomId: string, targetProfileId: string, requestId?: string): void { send({ type: 'remove_domino_room_player', ...dominoRequestFields(requestId), roomId, targetProfileId }) }
  function requestDominoMatchState(matchId?: string, requestId?: string): void { send({ type: 'request_domino_match_state', ...(requestId === undefined ? {} : { requestId }), ...(matchId === undefined ? {} : { matchId }) }) }
  function submitDominoCommand(matchId: string, command: DominoWireCommand, requestId?: string): void { send({ type: 'submit_domino_command', ...(requestId === undefined ? {} : { requestId }), matchId, command }) }
  function watchDominoMatch(matchId: string, requestId?: string): void { send({ type: 'watch_domino_match', ...(requestId === undefined ? {} : { requestId }), matchId }) }
  function unwatchDominoMatch(matchId: string, requestId?: string): void { send({ type: 'unwatch_domino_match', ...(requestId === undefined ? {} : { requestId }), matchId }) }
  function requestDominoResults(requestId?: string): void { send({ type: 'request_domino_results', ...(requestId === undefined ? {} : { requestId }) }) }
  function acknowledgeDominoResult(matchId: string, requestId?: string): void { send({ type: 'acknowledge_domino_result', ...(requestId === undefined ? {} : { requestId }), matchId }) }
  function requestDominoCancellations(requestId?: string): void { send({ type: 'request_domino_cancellations', ...(requestId === undefined ? {} : { requestId }) }) }
  function acknowledgeDominoCancellation(matchId: string, requestId?: string): void { send({ type: 'acknowledge_domino_cancellation', ...(requestId === undefined ? {} : { requestId }), matchId }) }
  function sendDominoEmojiReaction(matchId: string, emojiId: string): void { send({ type: 'send_domino_emoji_reaction', matchId, emojiId }) }
  function sendDominoGift(matchId: string, recipientProfileId: string, giftItemId: string, requestId: string): void { send({ type: 'send_domino_gift', matchId, recipientProfileId, giftItemId, requestId }) }
  function subscribeSvaraWaitingTablesCount(): void { send({ type: 'subscribe_svara_waiting_tables_count' }) }
  function createSvaraTable(capacity: 2 | 3 | 4, entryFee: number, entryPercent: SvaraEntryPercent, startMode: SvaraStartMode, settings?: TableCreateSettings): string {
    const requestId = crypto.randomUUID()
    send({ type: 'create_svara_table', requestId, capacity, entryFee, entryPercent, startMode, ...tableCreateSettingsFields(settings),
      // Етап 6: гласов чат — само при изричен избор (правото решава сървърът).
      ...(settings?.voiceEnabled === true ? { voiceEnabled: true } : {}) })
    return requestId
  }
  function joinSvaraTable(matchId: string, seat?: number): void {
    send({ type: 'join_svara_table', matchId, requestId: crypto.randomUUID(), ...(seat === undefined ? {} : { seat }) })
  }
  function leaveSvaraTable(matchId: string): void { send({ type: 'leave_svara_table', matchId, requestId: crypto.randomUUID() }) }
  function startSvaraTable(matchId: string): void { send({ type: 'start_svara_table', matchId, requestId: crypto.randomUUID() }) }
  function removeSvaraTablePlayer(matchId: string, targetProfileId: string): void { send({ type: 'remove_svara_table_player', matchId, requestId: crypto.randomUUID(), targetProfileId }) }
  function inviteToTable(gameId: TableInviteGameId, tableId: string, toProfileIds: string[]): void { send({ type: 'invite_to_table', gameId, tableId, toProfileIds }) }
  function cancelTableInvite(gameId: TableInviteGameId, inviteId: string): void { send({ type: 'cancel_table_invite', gameId, inviteId }) }
  function respondTableInvite(gameId: TableInviteGameId, inviteId: string, accept: boolean): void { send({ type: 'respond_table_invite', gameId, inviteId, accept }) }
  function requestTableInviteState(gameId: TableInviteGameId): void { send({ type: 'request_table_invite_state', gameId }) }
  // ВРЕМЕННО — тестови ботове за Свара.
  function fillSvaraTableWithBots(matchId: string): void { send({ type: 'fill_svara_table_with_bots', matchId, requestId: crypto.randomUUID() }) }
  function requestSvaraTableState(matchId: string): void { send({ type: 'request_svara_table_state', matchId }) }
  function watchSvaraTable(matchId: string): void { send({ type: 'watch_svara_table', matchId, requestId: crypto.randomUUID() }) }
  function unwatchSvaraTable(matchId: string): void { send({ type: 'unwatch_svara_table', matchId, requestId: crypto.randomUUID() }) }
  function sendSvaraGift(matchId: string, recipientProfileId: string, giftItemId: string, requestId: string): void {
    send({ type: 'send_svara_gift', matchId, recipientProfileId, giftItemId, requestId })
  }
  function submitSvaraCommand(matchId: string, commandId: string, expectedRevision: number, command: SvaraParticipantCommand, context?: SvaraCommandContext): void {
    send({ type: 'submit_svara_command', matchId, commandId, expectedRevision, ...(context ? { context } : {}), command })
  }
  function subscribeTournamentMatches(tournamentId: string, token: string): void {
    send({ type: 'subscribe_tournament_matches', tournamentId, token })
  }
  function unsubscribeTournamentMatches(tournamentId: string): void {
    send({ type: 'unsubscribe_tournament_matches', tournamentId })
  }

  function requestPrivateGamesList(): void {
    send({ type: 'request_private_games_list' })
  }

  function createPrivateRoom(stake: MatchStake, isLocked: boolean, waitMinutes: 5 | 10 | 15 | 30, manualStart: boolean, humanTurnTimeoutMs: HumanTurnTimeoutMs, invitePartner: boolean, voiceEnabled = false): void {
    send({ type: 'create_private_room', stake, isLocked, waitMinutes, manualStart, humanTurnTimeoutMs, invitePartner, ...(voiceEnabled ? { voiceEnabled: true } : {}) })
  }

  function joinPrivateRoomSlot(privateRoomId: string, team: Team, slotIndex: 0 | 1): void {
    send({ type: 'join_private_room', privateRoomId, team, slotIndex })
  }

  function leavePrivateRoom(): void {
    send({ type: 'leave_private_room' })
  }

  function inviteToPrivateRoom(toProfiles: Array<{ profileId: string; displayName: string }>): void {
    send({ type: 'invite_to_private_room', toProfiles })
  }

  function cancelPrivateRoomInvite(inviteId: string): void {
    send({ type: 'cancel_private_room_invite', inviteId })
  }

  function respondPrivateRoomInvite(inviteId: string, accept: boolean): void {
    send({ type: 'respond_private_room_invite', inviteId, accept })
  }

  function resolveTournamentStartWarning(warningId: string, decision: 'continue' | 'cancel'): void {
    send({ type: 'resolve_tournament_start_warning', warningId, decision })
  }

  function invitePrivateRoomPartner(toProfileId: string): void {
    send({ type: 'invite_private_room_partner', toProfileId })
  }

  function cancelPrivateRoomPartnerInvite(): void {
    send({ type: 'cancel_private_room_partner_invite' })
  }

  function releasePrivateRoomPartnerSeat(): void {
    send({ type: 'release_private_room_partner_seat' })
  }

  function dismissPrivateRoomPartnerNotice(): void {
    send({ type: 'dismiss_private_room_partner_notice' })
  }

  function addBotToPrivateRoomTeam(team: Team): void {
    send({ type: 'add_bot_to_private_room_team', team })
  }

  function removeBotFromPrivateRoomTeam(team: Team): void {
    send({ type: 'remove_bot_from_private_room_team', team })
  }

  function startPrivateRoom(): void {
    send({ type: 'start_private_room' })
  }

  function kickFromPrivateRoom(team: Team, slotIndex: 0 | 1): void {
    send({ type: 'kick_from_private_room', team, slotIndex })
  }

  function subscribePrivateRoomChat(privateRoomId: string): void {
    send({ type: 'subscribe_private_room_chat', privateRoomId })
  }

  function unsubscribePrivateRoomChat(privateRoomId: string): void {
    send({ type: 'unsubscribe_private_room_chat', privateRoomId })
  }

  function sendPrivateRoomChatMessage(privateRoomId: string, body: string, requestId?: string): void {
    send({ type: 'send_private_room_chat_message', privateRoomId, body, requestId })
  }

  function subscribeTableChat(gameId: string, tableId: string): void {
    send({ type: 'subscribe_table_chat', gameId, tableId })
  }

  function unsubscribeTableChat(gameId: string, tableId: string): void {
    send({ type: 'unsubscribe_table_chat', gameId, tableId })
  }

  function sendTableChatMessage(gameId: string, tableId: string, body: string, requestId?: string): void {
    send({ type: 'send_table_chat_message', gameId, tableId, body, ...(requestId ? { requestId } : {}) })
  }

  function subscribeLobbyChat(): void {
    send({ type: 'subscribe_lobby_chat' })
  }

  function unsubscribeLobbyChat(): void {
    send({ type: 'unsubscribe_lobby_chat' })
  }

  function sendLobbyChatMessage(body: string, requestId?: string): void {
    send({ type: 'send_lobby_chat_message', body, requestId })
  }

  function subscribeTopicMessages(topicId: string, afterSeq: number): void {
    send({ type: 'subscribe_topic_messages', topicId, afterSeq })
  }

  function unsubscribeTopicMessages(topicId: string): void {
    send({ type: 'unsubscribe_topic_messages', topicId })
  }

  function sendTopicMessage(topicId: string, body: string, requestId: string, imageDataUrl?: string): void {
    send({ type: 'send_topic_message', topicId, body, requestId, ...(imageDataUrl !== undefined ? { imageDataUrl } : {}) })
  }

  function sendTopicReply(topicId: string, parentMessageId: string, body: string, requestId: string, imageDataUrl?: string): void {
    send({ type: 'send_topic_reply', topicId, parentMessageId, body, requestId, ...(imageDataUrl !== undefined ? { imageDataUrl } : {}) })
  }

  function toggleTopicMessageLike(messageId: string, requestId: string): void {
    send({ type: 'toggle_topic_message_like', messageId, requestId })
  }

  function createTopic(title: string, requestId: string): void {
    send({ type: 'create_topic', title, requestId })
  }

  function subscribeTopicsDirectory(): void {
    send({ type: 'subscribe_topics_directory' })
  }

  function unsubscribeTopicsDirectory(): void {
    send({ type: 'unsubscribe_topics_directory' })
  }

  function subscribeAdCampaignManagement(): void {
    send({ type: 'subscribe_ad_campaign_management' })
  }

  function unsubscribeAdCampaignManagement(): void {
    send({ type: 'unsubscribe_ad_campaign_management' })
  }

  function requestPendingAdCampaigns(): void {
    send({ type: 'request_pending_ad_campaigns' })
  }

  function requestShopBannerOffers(): void {
    send({ type: 'request_shop_banner_offers' })
  }

  function ackMuteEndNotice(noticeId: string): void {
    send({ type: 'ack_mute_end_notice', noticeId })
  }

  function markAdCampaignDispatchShown(dispatchId: string): void {
    send({ type: 'ad_campaign_mark_shown', dispatchId })
  }

  function dismissAdCampaignDispatch(dispatchId: string): void {
    send({ type: 'ad_campaign_dismiss', dispatchId })
  }

  function clickAdCampaignDispatch(dispatchId: string): void {
    send({ type: 'ad_campaign_click', dispatchId })
  }

  return {
    connect,
    disconnect,
    abandonUnresponsiveSocket,
    abortConnecting,
    getConnectionInfo,
    getMsSinceLastServerMessage,
    getLastServerMessageAt,
    isConnected,
    getBufferedAmount: () => socket?.bufferedAmount ?? 0,
    sendVoicePresence: (message: VoicePresenceClientMessage): boolean => {
      if (!isConnected()) return false
      send(message)
      return true
    },
    ping,
    createRoom,
    joinRoom,
    joinMatchmaking,
    joinGuestTrial,
    leaveMatchmaking,
    requestPlayerProfile,
    resumeRoom,
    acknowledgeTournamentSemifinalResult,
    leaveActiveRoom,
    submitBidAction,
    submitCutIndex,
    submitPlayCard,
    submitSweepDecision,
    resumeHumanControl,
    submitPartnerRating,
    requestCampaignMatchCredit,
    sendReplayVote,
    sendLeaveMatchVote,
    sendEmojiReaction,
    sendPhraseReaction,
    sendTableGift,
    requestPrivateRoomsList,
    requestLudoRoomsList,
    createLudoRoom,
    joinLudoRoom,
    leaveLudoRoom,
    kickFromLudoRoom,
    startLudoRoom,
    requestLudoGameState,
    leaveLudoMatch,
    requestLudoMatchStatus,
    requestLudoRoll,
    requestLudoMove,
    requestLudoReclaim,
    sendLudoEmojiReaction,
    sendLudoPhraseReaction,
    sendLudoGift,
    requestLudoGamesList,
    watchLudoMatch,
    unwatchLudoMatch,
    watchBelotRoom,
    unwatchBelotRoom,
    requestSvaraTablesList,
    requestDominoRoomsList,
    requestDominoGamesList,
    createDominoRoom,
    joinDominoRoom,
    leaveDominoRoom,
    startDominoRoom,
    removeDominoRoomPlayer,
    requestDominoMatchState,
    submitDominoCommand,
    watchDominoMatch,
    unwatchDominoMatch,
    requestDominoResults,
    acknowledgeDominoResult,
    requestDominoCancellations,
    acknowledgeDominoCancellation,
    sendDominoEmojiReaction,
    sendDominoGift,
    subscribeSvaraWaitingTablesCount,
    createSvaraTable,
    joinSvaraTable,
    leaveSvaraTable,
    startSvaraTable,
    removeSvaraTablePlayer,
    inviteToTable,
    cancelTableInvite,
    respondTableInvite,
    resolveTournamentStartWarning,
    requestTableInviteState,
    fillSvaraTableWithBots, // ВРЕМЕННО — тестови ботове
    requestSvaraTableState,
    watchSvaraTable,
    unwatchSvaraTable,
    sendSvaraGift,
    submitSvaraCommand,
    subscribeTournamentMatches,
    unsubscribeTournamentMatches,
    requestPrivateGamesList,
    createPrivateRoom,
    joinPrivateRoomSlot,
    leavePrivateRoom,
    inviteToPrivateRoom,
    cancelPrivateRoomInvite,
    respondPrivateRoomInvite,
    invitePrivateRoomPartner,
    cancelPrivateRoomPartnerInvite,
    releasePrivateRoomPartnerSeat,
    dismissPrivateRoomPartnerNotice,
    addBotToPrivateRoomTeam,
    removeBotFromPrivateRoomTeam,
    startPrivateRoom,
    kickFromPrivateRoom,
    subscribePrivateRoomChat,
    unsubscribePrivateRoomChat,
    sendPrivateRoomChatMessage,
    subscribeTableChat,
    unsubscribeTableChat,
    sendTableChatMessage,
    subscribeLobbyChat,
    unsubscribeLobbyChat,
    sendLobbyChatMessage,
    subscribeTopicMessages,
    unsubscribeTopicMessages,
    sendTopicMessage,
    sendTopicReply,
    toggleTopicMessageLike,
    createTopic,
    subscribeTopicsDirectory,
    unsubscribeTopicsDirectory,
    subscribeAdCampaignManagement,
    unsubscribeAdCampaignManagement,
    requestPendingAdCampaigns,
    requestShopBannerOffers,
    ackMuteEndNotice,
    markAdCampaignDispatchShown,
    dismissAdCampaignDispatch,
    clickAdCampaignDispatch,
  }
}

// ─── „Празнични оферти“ (Етап 4): публични изгледи на промоциите ─────────────
// Огледало на server/src/shopPromotions/shopPromotionService.ts (ShopDiscountView,
// BannerOfferView) и на GET /api/shop/promotions[/banner-offers]. Клиентът само
// ПОКАЗВА тези стойности — цената, която се таксува, се определя на сървъра;
// клиентът праща `expectedPriceCents` единствено като потвърждение.

export type ShopPromoCategory = 'coins' | 'vip' | 'bundle'

/**
 * Сравнение за показване (зачертана цена + процент) — определя се САМО на
 * сървъра и присъства само при потвърдена 30-дневна история преди старта на
 * кампанията и реално намаление спрямо нея. null = без сравнителна цена.
 */
export type ShopPromoComparison = {
  referencePriceCents: number
  percent: number | null
}

export type ShopPromoDiscountItem = {
  category: ShopPromoCategory
  productId: string
  /** Текущата редовна цена на каталога (за съгласуваност; не е сравнителна цена). */
  regularPriceCents: number
  /** Таксуваната цена. */
  salePriceCents: number
  currency: string
  comparison: ShopPromoComparison | null
}

export type ShopPromoDiscount = {
  campaignId: string
  /** true = непубликувана кампания, видима само на администратора в режим „Преглед“. */
  isPreview: boolean
  /** Абсолютен URL (клиентът добавя API базата); null = без изображение. */
  imageUrl: string | null
  startsAt: string | null
  endsAt: string | null
  items: ShopPromoDiscountItem[]
}

export type ShopPromotionsSnapshot = {
  enabled: boolean
  discount: ShopPromoDiscount | null
}

export type ShopBannerOffer = {
  offerId: string
  isPreview: boolean
  /** Абсолютен URL (клиентът добавя API базата). */
  imageUrl: string
  coinsAmount: number
  vipDays: number
  priceCents: number
  currency: 'EUR'
  frequency: 'once_per_profile' | 'daily' | 'every_session' | 'hourly' | 'session_hourly'
  priority: number
  /** Само session_hourly: общият часов интервал още тече — допустима е само при ново зареждане на страницата. */
  intervalBlocked?: boolean
}

/** WS push (сървърът → онлайн профил): персонален списък банер оферти в реално време. imageUrl е относителен до обработката в main.ts. */
export type ShopBannerOffersMessage = {
  type: 'shop_banner_offers'
  offers: ShopBannerOffer[]
  /** Всички публично активни оферти — показан банер, чиято оферта липсва тук, се затваря (прекратена/изтекла). */
  liveOfferIds: string[]
  /** Профилът е в игра: офертите се искат при връщане в лобито. */
  deferred: boolean
  /** „На всеки час“: след колко ms най-рано оферта, още недопустима по интервал, става допустима (null = няма). */
  recheckInMs: number | null
}

export type ShopOfferPurchaseStatus = 'pending' | 'paid' | 'canceled' | 'failed'

export type ShopOfferPurchaseSnapshot = {
  purchaseId: string
  offerId: string
  offerName: string
  yellowCoinsAmount: number
  vipDays: number
  priceCents: number
  currency: string
  provider: string
  providerCheckoutSessionId: string | null
  status: ShopOfferPurchaseStatus
  creditedAt: string | null
  vipGrantId: string | null
  hiddenAt: string | null
  createdAt: string
  updatedAt: string
}

/** Кодовете на отказ от платежните маршрути, които клиентът обработва специално. */
export type ShopPurchaseFailureCode =
  | 'price_changed'
  | 'preview_mode'
  | 'offer_unavailable'
  | 'checkout_session_not_recorded'

/** Резултат на старт на покупка (монети/VIP/пакет/оферта) към контролера. */
export type ShopPurchaseStartFailure = {
  ok: false
  message: string
  code?: ShopPurchaseFailureCode
  /** Сумата, която сървърът би таксувал сега (само при price_changed). */
  currentPriceCents?: number
}

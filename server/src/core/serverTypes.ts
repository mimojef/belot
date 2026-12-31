import type { ServerAuthoritativeGameState } from '../game/serverGameTypes.js'
import type { BelotFinancialTerms } from '../economy/belotFinancialTerms.js'
import type {
  TournamentId,
  TournamentMatchId,
  TournamentRoundType,
  TournamentTeamId,
} from '../tournament/tournamentTypes.js'

export type ConnectionId = string
export type RoomId = string
export type PlayerId = string
export type ProfileId = string
export type AccountId = string
export type TimerId = string

export type Seat = 'bottom' | 'right' | 'top' | 'left'
export type Team = 'A' | 'B'

export const SERVER_SEAT_ORDER: Seat[] = ['bottom', 'right', 'top', 'left']
export const SERVER_TEAM_A_SEATS: Seat[] = ['bottom', 'top']
export const SERVER_TEAM_B_SEATS: Seat[] = ['right', 'left']

export type ServerSeatMap<T> = Record<Seat, T>

export type ConnectionStatus = 'connected' | 'disconnected'
export type PlayerKind = 'human' | 'bot'
export type RoomStatus = 'waiting' | 'playing' | 'finished'
export type BotDifficulty = 'easy' | 'normal' | 'hard'

export type BotBehaviorPreset =
  | 'balanced'
  | 'aggressive'
  | 'conservative'
  | 'supportive'

export type BotLogicSource = 'existing-core-v1'

export type ServerGamePhase =
  | 'bootstrap'
  | 'cutting'
  | 'bidding'
  | 'playing'
  | 'scoring'
  | 'finished'

export type PlayerGender = 'male' | 'female'

export type PlayerIdentitySnapshot = {
  accountId: AccountId | null
  profileId: ProfileId | null
  username: string | null
  displayName: string
  avatarUrl: string | null
  level: number | null
  rankTitle: string | null
  skillRating: number | null
  gender: PlayerGender | null
}

export type PlayerGalleryImageSnapshot = {
  imageId: string
  imageUrl: string
  sortOrder: number
}

export type PlayerGameStatsEntry = {
  completedGamesCount: number
  wonGamesCount: number
}

/** Етап 3: отделните броячи по игра (profile_progress.*_games_count). Общата статистика = completedGamesCount/wonGamesCount. */
export type PlayerGameStatsSnapshot = {
  belot: PlayerGameStatsEntry
  svara: PlayerGameStatsEntry
  ludo: PlayerGameStatsEntry
  /** Етап 9Б: Домино — приключили мачове (рундовете не се броят); победа само ако победителят не е управляван от бот при приключването. */
  domino: PlayerGameStatsEntry
}

export type PlayerPublicProfileSnapshot = {
  profileId: ProfileId | null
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
  /** Етап 3: статистика по игра (Белот/Свара/Ludo); липсва при снимки, които не идват от profile_progress. */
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
  vipActiveUntil: string | null
}

export type HumanRoomParticipant = {
  kind: 'human'
  playerId: PlayerId
  connectionId: ConnectionId | null
  isConnected: boolean
  joinedAt: number
  lastSeenAt: number
  reconnectToken: string | null
  /**
   * Non-null само когато играчът окончателно и доброволно е напуснал масата
   * (потвърдил е санкцията при "Излез") — за разлика от временен disconnect
   * (reconnectToken се пази) или bot takeover при изтекъл timer
   * (controlledByBot в authoritative game state, participant.kind остава
   * 'human' до края на мача за history/attribution). Единствен писател:
   * leave_active_room handler-ът в index.ts. Четец: isProfileInActiveGame —
   * позволява на напусналия профил да ползва чат, докато ботът довършва
   * мача вместо него, без да пипа kind/mode/controlledByBot.
   */
  permanentlyLeftAt: number | null
  identity: PlayerIdentitySnapshot
  publicProfile?: PlayerPublicProfileSnapshot | null
  isGuestTrial?: boolean
  /**
   * Exact match_economy_ledger scope string под който е записан ЭТОГО
   * participant-а stake_debit — ако изобще е имал такъв (root-cause audit
   * follow-up: "economy-safe technical-abort"). САМО matchmaking human
   * participants го имат ненулево (`queue:${entryId}` — виж
   * createMatchedRoomFromEntries.ts), защото ТОЗИ e единствения случай,
   * където debit scope-ът не може да се reconstruct-не от room-а самия
   * (private-room human/bot stakes и matchmaking bot stakes са винаги
   * room-scoped — `${roomId}:v{N}` — discoverable директно от DB чрез LIKE
   * pattern, виж matchEconomyStore.getRoomStakeLedgerScope, затова НЕ им
   * трябва този field). `undefined` след JSON round-trip на legacy snapshot
   * (записан преди това поле да съществува) означава "неизвестна
   * provenance" — explicit различно от `null` ("нямаше stake"), но
   * evaluateAutoAbortEligibility третира и двете като "not traceable" с
   * `?? null` normalization, за да не разчита на TS-only разлика, която
   * runtime JSON round-trip не гарантира.
   */
  stakeLedgerScope?: string | null
}

export type BotRoomParticipant = {
  kind: 'bot'
  playerId: PlayerId
  joinedAt: number
  botCode: string
  difficulty: BotDifficulty
  botProfileId?: ProfileId
  behaviorPreset?: BotBehaviorPreset
  logicSource?: BotLogicSource
  tournamentNoShowReplacement?: {
    tournamentId: TournamentId
    matchId: TournamentMatchId
    assignedProfileId: ProfileId
    assignedSeat: Seat
    replacementReason: 'no_show'
    insertedAt: string
    status: 'active' | 'takeover_pending' | 'completed'
  }
  identity: PlayerIdentitySnapshot
  publicProfile?: PlayerPublicProfileSnapshot | null
}

export type RoomParticipant = HumanRoomParticipant | BotRoomParticipant

export type TournamentAttendancePlayerSummary = {
  seat: Seat
  team: Team
  displayName: string
  avatarUrl: string | null
}

// Presence на точно този играч в момента на snapshot-а (§"КАКВО СЕ ВИЖДА НА
// 3-MINUTE SCREEN" в task spec-а) — project-wide online семантика (виж
// isProfileOnline dep в tournamentCoordinator.ts), не room-scoped
// attachment. isOnline е computed at snapshot-time, не persisted.
//
// Етап 5: presence е точното състояние за екрана за изчакване —
//   online        — на линия и РЕАЛНО свободен от други игри (единственото „зелено“);
//   in_other_game — на линия, но все още зает в друга обикновена игра (оранжево);
//   offline       — няма активна връзка (червено);
//   unknown       — на линия, но заетостта временно не може да се установи
//                   (недостъпно хранилище на Свара/Домино) — неутрално, не подвежда.
// isOnline остава за обратна съвместимост и е true САМО при presence === 'online'.
export type TournamentRosterPresence = 'online' | 'in_other_game' | 'offline' | 'unknown'

export type TournamentAttendanceRosterEntry = TournamentAttendancePlayerSummary & {
  isOnline: boolean
  presence: TournamentRosterPresence
}

export type TournamentAttendanceSnapshot = {
  state: 'waiting' | 'resolved' | 'countdown' | 'started' | 'completed'
  serverNow: string
  deadlineAt: string | null
  secondsRemaining: number
  missingPlayers: TournamentAttendancePlayerSummary[]
  missingByTeam: Record<Team, TournamentAttendancePlayerSummary[]>
  // Пълен 4-играчен roster с per-seat presence — нужен на новия dedicated
  // 3-минутен waiting екран (§"КАКВО СЕ ВИЖДА НА 3-MINUTE SCREEN"), за
  // разлика от missingPlayers/missingByTeam (само липсващите). Подредена
  // по seat assignment, не по presence.
  roster: TournamentAttendanceRosterEntry[]
  resolutionKind: 'all_present' | 'walkover' | 'bots_inserted' | null
  gameStartAt: string | null
  startSecondsRemaining: number
  walkover: {
    winnerTeamId: TournamentTeamId
    loserTeamId: TournamentTeamId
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

export type RoomSeatSlot = {
  seat: Seat
  team: Team
  participant: RoomParticipant | null
}

/**
 * Активен table gift overlay върху avatar-а на ПОЛУЧАТЕЛЯ (Stage 2).
 * Ephemeral, self-expiring, reconnect-safe room-scoped state — точно същият
 * pattern като TournamentRoomBannerSnapshot (ISO timestamps, lazy expiry
 * filtering в createRoomSnapshotMessage, никакъв polling/timer на сървъра).
 * НЕ влиза в authoritative game state (serverGameTypes.ts) — това е
 * ancillary room metadata, не gameplay.
 */
export type ActiveTableGiftSnapshot = {
  transactionId: string
  giftItemId: string
  giftName: string
  imageUrl: string
  senderProfileId: ProfileId
  /** null само когато подаръкът е изпратен от Belot spectator (няма място). */
  senderSeat: Seat | null
  /** Липсва при по-стари (restore-нати) записи -> третира се като 'participant'. */
  senderKind?: TableGiftSenderKind
  senderDisplayName: string
  recipientSeat: Seat
  sentAt: string
  expiresAt: string
}

export type TableGiftSenderKind = 'participant' | 'spectator'

export type ServerRoomConfig = {
  maxPlayers: 4
  allowBots: boolean
  isPrivate: boolean
  joinCode: string | null
  stakeAmount?: number | null
  /**
   * Етап 3Б: финансовите условия, фиксирани при създаване на масата (вход +
   * награда за победител). payoutMatchWinners ги предпочита пред текущото
   * match_rooms.prize_amount. Липсващо = стара маса / турнир / гост.
   * Виж economy/belotFinancialTerms.ts.
   */
  financialTerms?: BelotFinancialTerms
  targetScore: number
  turnTimeMs: number
  reconnectGraceMs: number
  /**
   * "Време за реакция" override — задава се само за игри от частна маса
   * (HUMAN_TURN_TIMEOUT_OPTIONS_MS). Копира се в authoritative state при
   * инициализация (вкл. replay), откъдето го четат таймерите. Липсващ/null =
   * стандартните SERVER_TIMING_CONFIG.*HumanTimeoutMs.
   */
  humanTurnTimeoutMs?: number | null
  isGuestTrial?: boolean
  /**
   * True само за игри, стартирали от частна маса (нормален 4-human старт
   * или "Запълни с ботове"). За разлика от `isPrivate` (който важи и за
   * guest trial стаите), това поле управлява само end-game UI
   * ("Нова игра" бутонът се крие) — виж createRoomSnapshotMessage.ts.
   */
  isPrivateTableOrigin?: boolean
  /**
   * True само за маси, създадени от опашката за случайна игра
   * (createMatchedRoomFromEntries). Само маркер за трайния вид на масата
   * (кампании: 'random'); не влияе на играта. Липсващо = стара маса или друг
   * произход — видът е неизвестен (не се приема за случайна).
   */
  isMatchmakingOrigin?: boolean
  /**
   * Гласов чат (Етап 2б): постоянният voiceTableId, пренесен от PrivateRoom
   * при старта; запазва се в JSON snapshot-а и през "Преиграй" (същата
   * ServerRoom). Липсващ/null = масата е без гласов чат.
   */
  voiceTableId?: string | null
  isTournamentMatchOrigin?: boolean
  tournamentId?: TournamentId
  tournamentMatchId?: TournamentMatchId
  tournamentRoundType?: TournamentRoundType
  tournamentAttendance?: TournamentAttendanceSnapshot | null
  tournamentBotReplacements?: TournamentBotReplacementSnapshot[]
  tournamentBanners?: TournamentRoomBannerSnapshot[]
  /**
   * Keyed по RECIPIENT seat — нов подарък към същия получател ЗАМЕСТВА стария
   * (по конструкция, чрез overwrite на ключа). Изтеклите записи се филтрират
   * lazy при snapshot build, не се чистят с таймер.
   */
  activeTableGifts?: Partial<Record<Seat, ActiveTableGiftSnapshot>>
}

export type ServerBootstrapAuthoritativeState = {
  kind: 'bootstrap'
  roomId: RoomId
  createdAt: number
  updatedAt: number
  maxPlayers: number
  allowBots: boolean
  isPrivate: boolean
  targetScore: number
  turnTimeMs: number
  reconnectGraceMs: number
}

export type ServerRoomAuthoritativeState =
  | ServerBootstrapAuthoritativeState
  | ServerAuthoritativeGameState
  | null

export type ServerRoomGameSnapshot = {
  phase: ServerGamePhase | null
  stateVersion: number
  startedAt: number | null
  updatedAt: number | null
  activeTimerId: TimerId | null
  timerDeadlineAt: number | null
  authoritativeState: ServerRoomAuthoritativeState
}

export type ServerRoom = {
  id: RoomId
  status: RoomStatus
  createdAt: number
  updatedAt: number
  hostPlayerId: PlayerId | null
  config: ServerRoomConfig
  seats: ServerSeatMap<RoomSeatSlot>
  game: ServerRoomGameSnapshot
  replayVotes: Seat[]
  leaveVotes: Seat[]
  awardedPrizePerSeat?: Partial<Record<Seat, number>>
}

export type ServerConnection = {
  id: ConnectionId
  status: ConnectionStatus
  connectedAt: number
  lastSeenAt: number
  remoteAddress: string | null
  userAgent: string | null
  currentRoomId: RoomId | null
  currentSeat: Seat | null
  playerId: PlayerId | null
  profileId: ProfileId | null
  /** account_sessions.session_id за сесията, под която е authenticate-нат
   * connection-ът при handshake (null за guest/unauthenticated). Отделно от
   * profileId, защото един profile може да има НЯКОЛКО едновременни валидни
   * сесии (различни табове/browser-и — виж authStore.ts's per-login session
   * ред) — logout инвалидира ТОЧНО ЕДНА сесия, затова unbind/disconnect при
   * logout трябва да таргетира по sessionId, не по profileId (виж
   * disconnectConnectionsForSession в index.ts). */
  sessionId: string | null
}

export type ServerState = {
  startedAt: number
  connections: Record<ConnectionId, ServerConnection>
  rooms: Record<RoomId, ServerRoom>
}

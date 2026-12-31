import type { HumanTurnTimeoutMs } from '../shared/humanTurnTimeoutOptions.js'
import type { SvaraLobbyClientMessage, SvaraLobbyServerMessage } from '../games/svara/protocol/svaraLobbyProtocol.js'
import type { DominoLobbyClientMessage, DominoLobbyServerMessage } from '../games/domino/protocol/dominoLobbyProtocol.js'
import type { DominoMatchClientMessage, DominoMatchServerMessage } from '../games/domino/protocol/dominoMatchProtocol.js'
import type { DominoSpectatorClientMessage, DominoSpectatorServerMessage } from '../games/domino/protocol/dominoSpectatorProtocol.js'
import type {
  ActiveTableGiftSnapshot,
  PlayerIdentitySnapshot,
  PlayerGender,
  PlayerPublicProfileSnapshot,
  RoomId,
  RoomStatus,
  Seat,
  Team,
  TournamentAttendanceSnapshot,
  TournamentBotReplacementSnapshot,
  TournamentRoomBannerSnapshot,
} from '../core/serverTypes.js'
import type { MatchStake } from '../matchmaking/matchmakingTypes.js'
import type { TournamentMatchAssignment } from '../tournament/tournamentCoordinator.js'
import type { TournamentPartnerInviteDto } from '../tournament/tournamentDto.js'
import type { TournamentRoundType } from '../tournament/tournamentTypes.js'
import type { TopicSnapshot } from '../db/topicStore.js'
import type { NameHighlightRole } from '../core/nameHighlightRole.js'
import type { VoiceSpeakPreview } from '../voice/voiceChatProtocol.js'
import type { ProfileCustomizationDisplay } from '../profileCustomization/profileCustomizationStore.js'
import type { VoicePresenceClientMessage, VoiceServerMessage } from '../voice/voiceChatProtocol.js'
import type { LudoLeaveSource } from '../diagnostics/ludoLifecycleDiagnostics.js'
import type { LudoEngineEvent } from '../game/ludoEngine/ludoEngineEvents.js'
import type { LudoColor, LudoGameState, LudoPieceSlot } from '../game/ludoEngine/ludoEngineTypes.js'
import type { TableWaitMinutes } from '../tables/tableWaitTimeout.js'
import type { TableTurnSeconds } from '../tables/tableTurnTime.js'

export type TournamentMatchAssignedMessage = {
  type: 'tournament_match_assigned'
  assignment: TournamentMatchAssignment
}

// Login/reconnect докато профилът е между кръгове (STATE A/B), без runnable
// match в момента — виж коментара на connection-setup push-а в index.ts.
// Клиентът само знае, че трябва да fetch-не authoritative tournament detail
// за tournamentId и сам да resolve-не destination-а (myInterRoundWaiting) —
// не носи самия destination, за да няма duplicate state изчисление.
export type TournamentActiveParticipationMessage = {
  type: 'tournament_active_participation'
  tournamentId: string
}

// Едно Белот участие: участието на профила в турнира приключи (отборът е
// елиминиран или финалът е изигран) — клиентът затваря известието
// „Започнал турнир“, ако е за този турнир.
export type TournamentParticipationEndedMessage = {
  type: 'tournament_participation_ended'
  tournamentId: string
}

// Едно Белот участие: изпраща се веднъж при край на обикновен мач на
// участник с текущ турнирен мач — „Преиграй“ е блокиран за него;
// assignment != null, ако турнирният му мач тече в момента (известие
// „Започнал турнир“).
export type BelotMatchEndedTournamentStatusMessage = {
  type: 'belot_match_ended_tournament_status'
  roomId: string
  replayBlocked: true
  assignment: TournamentMatchAssignment | null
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

// "Турнирни срещи" (Виж игрите) — live push само до connections, които
// изрично следят срещите на ТОЗИ турнир (subscribe_tournament_matches).
// Резултатът е authoritative room score.match (същият източник като
// liveScoreTeamA/B в tournament detail DTO-то) и се изпраща само при реална
// промяна. Lifecycle промените (старт/край на мач, нов кръг, край на турнира)
// идват като tournament_matches_changed — клиентът презарежда detail-а по
// HTTP (със същите access проверки), вместо сървърът да дублира DTO-то тук.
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

// Server-initiated entry-fee refund notice (§4 в task spec-а) — изпраща се
// само до реално refund-нати online профили при creator cancellation или
// fill-expiry auto-cancel. Debit-нотификациите (join/partner invite create
// или accept) НЕ минават оттук — те се показват директно от authoritative
// HTTP response-а на действащия клиент, за да няма двойно известие.
// eventId е уникален per push и служи за client-side dedup (виж
// tournamentEconomyNotificationQueue.ts на клиента).
export type TournamentEconomyNoticeMessage = {
  type: 'tournament_economy_notice'
  eventId: string
  tournamentId: string
  reason: 'creator_cancelled' | 'fill_expired' | 'scheduled_underfilled' | 'partner_left' | 'force_removed_by_creator' | 'force_removed_by_admin'
  amount: number
  occurredAt: string
}

export type ClientBidAction =
  | {
      type: 'pass'
    }
  | {
      type: 'suit'
      suit: 'clubs' | 'diamonds' | 'hearts' | 'spades'
    }
  | {
      type: 'no-trumps'
    }
  | {
      type: 'all-trumps'
    }
  | {
      type: 'double'
    }
  | {
      type: 'redouble'
    }

export type ClientMessage =
  | SvaraLobbyClientMessage
  // Домино (Етап 5В, затворен тестов достъп): лоби и чакални; чатът и поканите са общите table_chat_* / table_invite_* с gameId 'domino'.
  | DominoLobbyClientMessage
  | DominoMatchClientMessage
  // Домино: наблюдение на активен мач („Гледай“) — отделен протокол от мача (зрителят не е участник).
  | DominoSpectatorClientMessage
  // Гласов чат (Етап 2б) — presence/lease на частната маса; без токени.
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
      roomId: RoomId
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
      roomId: RoomId
      seat: Seat
    }
  | {
      type: 'resume_room'
      roomId: RoomId
      reconnectToken: string
      // Phase 1 protocol foundation for the unified inter-round popup (task
      // spec §7) — when true, the server performs the exact same seat
      // attachment as a normal resume_room (tryResumeRoomForConnection/
      // attachConnectionToRoomSeat, unchanged), but responds with
      // room_attached_silent instead of room_resumed, so the client is not
      // instructed to navigate to the active-room screen. No lobby UI uses
      // this yet in Phase 1 — this is protocol foundation only.
      silent?: boolean
      // Етап 2 (тихо възстановяване на активна игра): connectionId на
      // предишната връзка на ТАЗИ страница. Тогава resume_room никога не
      // измества друга жива сесия на профила — при съмнение отказва
      // (room_resume_failed с code) и клиентът минава към изричния избор.
      reconnectOf?: string
      // Етап 0 (диагностика): номер на опита за тихо възстановяване в текущото
      // прекъсване. Само за лога [resume] — не влияе на решението.
      reconnectAttempt?: number
      // Етап 4: собствените предишни опити на тази страница в текущото
      // прекъсване, всеки със сървърния attemptProof от неговото 'connected'.
      // Използва се само заедно с reconnectOf. До 32 записа (= таванът от опити
      // в едно прекъсване на клиента); плюс веригата на сървъра (core/reconnectAttemptProofs.ts).
      priorAttempts?: Array<{ connectionId: string; proof: string }>
    }
  | {
      type: 'tournament_semifinal_result_acknowledge'
      tournamentId: string
      semifinalMatchId: string
    }
  | {
      type: 'leave_active_room'
      roomId: RoomId
      acceptPenalty?: boolean
    }
  | {
      type: 'submit_bid_action'
      roomId: RoomId
      action: ClientBidAction
    }
  | {
      type: 'submit_cut_index'
      roomId: RoomId
      cutIndex: number
    }
  | {
      type: 'submit_play_card'
      roomId: RoomId
      cardId: string
      declarationKeys?: string[]
    }
  | {
      // "Долу картите" — OK/X отговор на sweep offer-а (виж
      // RoomSweepOfferSnapshot). roomId/seat се извеждат server-side от
      // connection-а, не от client payload-а.
      type: 'submit_sweep_decision'
      roomId: RoomId
      decision: 'accept' | 'decline'
    }
  | {
      type: 'resume_human_control'
      roomId: RoomId
    }
  | {
      type: 'submit_partner_rating'
      roomId: RoomId
      ratingValue: number
      // Client-generated correlation id (UUID) за ТОЗИ конкретен submit
      // click — сървърът само го echo-ва непроменен обратно в
      // partner_rating_result, НЕ го ползва за никаква game logic/DB
      // scoping (DB idempotency продължава да разчита изцяло на
      // server-owned room.game.stateVersion — виж
      // playerProgressStore.ts::submitPartnerRating). Позволява на клиента
      // да различи delayed response от Match 1 от текущ pending submit за
      // Match 2 в СЪЩАТА стая (same roomId) — виж
      // createActiveRoomFlowController.ts stale-result audit-а.
      requestId: string
    }
  | {
      type: 'request_replay'
      roomId: RoomId
    }
  | {
      type: 'request_leave_match'
      roomId: RoomId
    }
  | {
      type: 'send_emoji_reaction'
      roomId: RoomId
      emojiId: string
    }
  | {
      type: 'send_phrase_reaction'
      roomId: RoomId
      phraseId: string
    }
  | {
      type: 'send_table_gift'
      roomId: RoomId
      recipientProfileId: string
      giftItemId: string
      requestId: string
    }
  | {
      type: 'create_private_room'
      stake: MatchStake
      isLocked: boolean
      waitMinutes: PrivateRoomWaitMinutes
      manualStart?: boolean
      // "Време за реакция" (ms) — липсващо = DEFAULT_HUMAN_TURN_TIMEOUT_MS.
      humanTurnTimeoutMs?: HumanTurnTimeoutMs
      // "Покани партньор" — резервира мястото под домакина (A1). Липсващо = false.
      invitePartner?: boolean
      // "Гласов чат" (Етап 2б) — само VIP; липсващо = false. Ако гласова маса не
      // може да бъде създадена, масата НЕ се създава (клиентът пита изрично
      // дали да създаде без глас).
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
  // "Покани партньор" — само домакинът, само за резервираното място. Отговорът
  // на поканения минава през respond_private_room_invite (същият inviteId).
  | {
      type: 'invite_private_room_partner'
      toProfileId: string
    }
  | {
      type: 'cancel_private_room_partner_invite'
    }
  // Действия от известието за отказ/изтичане: "Освободи мястото" и
  // затваряне на известието "прие".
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
  // 'continue' = съгласие със последствията от доброволното напускане и
  // еднократно повтаряне на заявката, която е била спряна; 'cancel' = отказ.
  | {
      type: 'resolve_tournament_start_warning'
      warningId: string
      decision: 'continue' | 'cancel'
    }
  | {
      type: 'request_private_rooms_list'
    }
  | { type: 'request_ludo_rooms_list' }
  // locked (Етап 3А) — заключена маса: сяда само създателят и приелите покана.
  // waitMinutes (Етап 3Б) — време за изчакване 5/10/15/30 мин; липсва → без срок (досегашното поведение).
  // turnSeconds (Етап 3В) — време за избор на ход 15/20/30 s; липсва → 15 s (досегашното поведение). Зарът остава 5 s.
  // voiceEnabled (Етап 7) — VIP гласов чат (общият voiceChatService); липсва → без глас.
  | { type: 'create_ludo_room'; stake: MatchStake; playerCount: 2 | 4; manualStart: boolean; locked?: true; waitMinutes?: TableWaitMinutes; turnSeconds?: TableTurnSeconds; voiceEnabled?: true }
  | { type: 'join_ludo_room'; ludoRoomId: string }
  | { type: 'leave_ludo_room' }
  | { type: 'kick_from_ludo_room'; profileId: string }
  | { type: 'start_ludo_room' }
  | { type: 'ludo_game_state_request' }
  // B3 (net-recovery S1Б; A§8.2) — САМО четене: авторитетно състояние на мач по matchId за участник в него.
  // Не е reconnect/leave и няма странични ефекти; отговор: LudoMatchStatusMessage.
  | { type: 'ludo_match_status_request'; matchId: string }
  // source (net-recovery 1А-1) — САМО диагностика какъв поток е довел до напускането; сървърът го логва и
  // никога не го ползва за решение. Липсва при стар клиент (парсерът не добавя ключа).
  | { type: 'leave_ludo_match'; matchId: string; source?: LudoLeaveSource }
  | { type: 'ludo_roll_request'; matchId: string; expectedRevision: number }
  | { type: 'ludo_move_request'; matchId: string; expectedRevision: number; slot: LudoPieceSlot }
  | { type: 'ludo_reclaim_request'; matchId: string; expectedRevision: number }
  | { type: 'send_ludo_emoji_reaction'; matchId: string; emojiId: string }
  // Готова фраза (mirror на Belot's send_phrase_reaction) — само id от
  // фиксирания Ludo каталог (ludo_phrase_01..14), никога свободен текст.
  | { type: 'send_ludo_phrase_reaction'; matchId: string; phraseId: string }
  // In-game gift (виж LudoGiftSentMessage/LudoGiftSendResultMessage doc
  // коментарите по-долу и resolveLudoGiftParticipants.ts) — mirror на
  // send_table_gift по-горе, matchId вместо roomId. requestId е client-
  // generated idempotency key (giftItemStore.sendGiftItem UNIQUE
  // request_id), same convention.
  | { type: 'send_ludo_gift'; matchId: string; recipientProfileId: string; giftItemId: string; requestId: string }
  // Spectator mode ("Гледай", виж task-а "Ludo Spectator Mode Phase 1") —
  // read-only subscription към ЧУЖД активен match, НЕ participant action.
  // Една connection гледа максимум ЕДИН match наведнъж (виж index.ts
  // ludoSpectatorMatchIdByConnectionId — скалар, mirror на Topics
  // subscription модела).
  | { type: 'watch_ludo_match'; matchId: string }
  | { type: 'unwatch_ludo_match'; matchId: string }
  // Belot Spectator Mode ("Гледай", Phase 2A) — read-only subscription към
  // играеща частна Белот маса (roomId = ServerRoom id от "Играещи"), НЕ
  // participant action. Една connection гледа максимум ЕДНА маса.
  | { type: 'watch_belot_room'; roomId: RoomId }
  | { type: 'unwatch_belot_room'; roomId: RoomId }
  // "Турнирни срещи" (Виж игрите) — read-only live subscription към
  // резултатите на срещите в ЕДИН турнир. token идва от tournament detail
  // DTO-то (matchesLiveToken) — само клиент, минал HTTP access проверките
  // (beta gate, парола), може да се абонира. Една connection следи максимум
  // един турнир.
  | { type: 'subscribe_tournament_matches'; tournamentId: string; token: string }
  | { type: 'unsubscribe_tournament_matches'; tournamentId: string }
  | {
      // "Играещи"/"Приключили" табове — виж PrivateGamesListMessage.
      type: 'request_private_games_list'
    }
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
      // Host-only — вика се само когато room.manualStart===true И стаята вече
      // е 4/4 waiting (виж PrivateRoomSnapshot.manualStart/canManualStart).
      // Server е authoritative за creator/waiting/ready проверките — виж
      // handleStartPrivateRoomRequest в index.ts.
      type: 'start_private_room'
    }
  | {
      // Host-only — маха реален (не бот) занял слот играч от WAITING стаята.
      // Server проверява creator/waiting/target-occupancy authoritative —
      // виж handleKickFromPrivateRoomRequest в index.ts. Няма permanent
      // ban/block ефект — kicked играчът може да опита да влезе отново.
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
  // Общият чат на чакалните (Етап 1; server/src/tables/tableChatService.ts).
  // gameId/tableId от клиента само се сравняват с авторитетното участие.
  | {
      type: 'subscribe_table_chat'
      gameId: string
      tableId: string
    }
  | {
      type: 'unsubscribe_table_chat'
      gameId: string
      tableId: string
    }
  | {
      type: 'send_table_chat_message'
      gameId: string
      tableId: string
      body: string
      requestId?: string
    }
  // Общите покани за заключени маси (Етап 3А; server/src/tables/tableInviteService.ts) —
  // засега за Свара и Човече; Белот остава със своите *_private_room_invite.
  // gameId/tableId/inviteId от клиента само се сравняват с авторитетното състояние.
  | {
      type: 'invite_to_table'
      gameId: string
      tableId: string
      toProfileIds: string[]
    }
  | {
      type: 'cancel_table_invite'
      gameId: string
      inviteId: string
    }
  | {
      type: 'respond_table_invite'
      gameId: string
      inviteId: string
      accept: boolean
    }
  // Етап 5: възстановяване след refresh — само собствените висящи покани на
  // масата, на която профилът седи, и собствените права за сядане (само четене).
  | {
      type: 'request_table_invite_state'
      gameId: string
    }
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
      /**
       * Последният seq, който клиентът вече знае за тази тема (от REST load
       * или предишна WS сесия) — ЗАДЪЛЖИТЕЛЕН gap-closing cursor (Етап 2
       * брифа т.1): всеки subscribe затваря прозореца между REST snapshot-а
       * и регистрацията на WS interest-а. `0` за тема без никакви познати
       * съобщения все още (празна история).
       */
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
      /** Задължителен (за разлика от lobby chat) — единствен ack-correlation механизъм, виж Етап 2 брифа т.7. */
      requestId: string
      /** Опционален `data:image/...;base64,...` — reuse на СЪЩИЯ decode/validate/process pipeline като friend chat (imageAttachments.ts), виж index.ts. Максимум 1 attachment/съобщение. */
      imageDataUrl?: string
    }
  | {
      type: 'send_topic_reply'
      topicId: string
      /** Винаги root съобщение — reply-към-reply се отхвърля server-side (Етап 3, едно ниво). */
      parentMessageId: string
      body: string
      requestId: string
      imageDataUrl?: string
    }
  | {
      type: 'toggle_topic_message_like'
      /** Работи еднакво за root съобщение и reply — likes не различават нивото. */
      messageId: string
      requestId: string
    }
  | {
      type: 'create_topic'
      title: string
      /** Задължителен — единствен ack-correlation механизъм, mirror на send_topic_message. */
      requestId: string
    }
  | {
      /** Directory-wide "гледам списъка с теми" interest — reuse на subscribe_lobby_chat pattern-а, за да получава клиентът topic_created broadcast без polling. */
      type: 'subscribe_topics_directory'
    }
  | {
      type: 'unsubscribe_topics_directory'
    }
  | {
      /** Admin/pika_team/marketing management view realtime sync — виж adCampaignManagementSubscriberConnectionIds в index.ts. */
      type: 'subscribe_ad_campaign_management'
    }
  | {
      type: 'unsubscribe_ad_campaign_management'
    }
  | {
      /** Изпраща се от клиента при реален Lobby entry (switchToLobby hook) — виж delivery state machine брифа. */
      type: 'request_pending_ad_campaigns'
    }
  | {
      /**
       * „Празнични оферти“: клиентът пита сървъра дали има допустима банер оферта (часов интервал изтекъл, връщане от игра,
       * връщане на преден план). Отговорът е обичайното `shop_banner_offers`; допустимостта е изцяло на сървъра.
       */
      type: 'request_shop_banner_offers'
    }
  | {
      /** OK на popup "Заглушението изтече/е премахнато" — важи за профила на всички устройства. */
      type: 'ack_mute_end_notice'
      noticeId: string
    }
  | {
      /** Best-effort analytics timestamp — НЕ гейтва pending статуса (виж shown_at семантика брифа). */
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
      // Фаза 6 — End Game "спечелени тематични единици" lookup. ЧИСТО
      // read-only заявка, профилът се резолюва СЪРВЪРНО от connection-а
      // (виж index.ts handler-а) — roomId тук е САМО query key, НИКОГА
      // authorization bypass (campaign_unit_ledger заявката е вътрешно
      // scoped по profile_id, затова произволен roomId просто би върнал
      // "няма ред", никога чужди данни). Mirror на submit_partner_rating's
      // request/response shape, но без roomId/seat membership проверка —
      // няма write операция, няма game-state мутация.
      //
      // matchEndedAt (= authoritativeState.matchEnded.endedAt, Unix-ms) —
      // ЗАДЪЛЖИТЕЛЕН anti-staleness discriminator. ФАЗА 6.1 ПОПРАВКА: преди
      // тая фаза campaign_unit_ledger's natural key за belot_win използваше
      // source_id=room.id директно — room.id ОСТАВА СЪЩ при replay в СЪЩАТА
      // стая (виж index.ts applyReplayRestart — reuses room.id), значи
      // Мач 2's INSERT ... OR IGNORE колизираше със Мач 1's ред и биваше
      // ТИХО пропускан (реално изгубена награда, не само грешен display).
      // Поправено в campaignGameHooks.ts::recordBelotMatchForCampaign:
      // source_id вече е `${room.id}:v${stateVersion}` (match-unique, виж
      // doc коментара там). matchEndedAt тук остава ЗАДЪЛЖИТЕЛЕН
      // defense-in-depth discriminator — handler-ът сравнява normalize-натия
      // timestamp срещу campaign_unit_ledger.event_at (виж
      // campaignCreditStore.ts::getMatchCreditSnapshot) и връща null (не
      // fabricate-ва), ако не съвпада точно, покривайки и старите legacy
      // редове (source_id=голия room.id), за които sourceId сам по себе си
      // не би различил мач 1 от мач 2.
      //
      // ФАЗА 7 разширение — gameKind discriminator. roomId тук е ОБЩ "match
      // identifier" field за ДВЕТЕ игри (за Белот: room.id; за Ludo:
      // snapshot.matchId — виж campaignGameHooks.ts::recordLudoMatchForCampaign,
      // sourceId=snapshot.matchId е ВЕЧЕ match-unique при създаването си,
      // randomUUID() per match, никога преизползван при "нова игра" — за
      // разлика от Белот room.id, затова Ludo lookup-ът НЕ се нуждае от
      // matchEndedAt anti-staleness discriminator) — не преименуваме полето,
      // за да не пипаме непроменения, вече тестван Белот call site/тестове
      // (минимално безопасно разширение, виж task spec §4). matchEndedAt
      // остава ЗАДЪЛЖИТЕЛЕН за gameKind:'belot' (непроменено поведение),
      // ИЗРИЧНО ОТСЪСТВА (undefined) за gameKind:'ludo' — handler-ът го
      // проверява само когато е нужно, виж index.ts handler-а и
      // campaignCreditStore.ts::getMatchCreditSnapshot (expectedEventAtIso
      // параметър вече nullable).
      // „Свара“ (Етап 2 на кампаниите) — като Ludo: roomId носи matchId
      // (уникален за мача, source_id на 'svara_win'), без matchEndedAt.
      // „Домино“ (Етап 9Б) — като Ludo/„Свара“: roomId носи matchId (source_id на 'domino_win'), без matchEndedAt.
      type: 'request_campaign_match_credit'
      gameKind: 'belot' | 'ludo' | 'svara' | 'domino'
      roomId: RoomId
      matchEndedAt?: number
    }

export type RoomSeatSnapshot = {
  seat: Seat
  /**
   * null за празно място или бот без профил. Нужно на клиента, за да реши
   * кому може да прати table gift (само реални човешки профили) — виж
   * gift icon условието в renderCuttingSeatPanels.ts.
   */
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

/**
 * ПУБЛИЧНАТА проекция на една декларация — еднаква за всеки viewer (играчи и
 * spectator), виж createPublicDeclarationSnapshots в
 * createRoomSnapshotMessage.ts (единствен source of truth за disclosure
 * правилата). cards/cardIds съдържат САМО вече изиграни карти; suit/highRank
 * са null, докато комбинацията не е изцяло изиграна (Белот: suit е видим
 * от изиграната карта); points е null само за Каре с неизиграна карта
 * (100/150/200 издава ранга). При scoring/match-ended всички карти са
 * изиграни, затова metadata-та е пълна.
 */
export type RoomDeclarationSnapshot = {
  seat: Seat
  team: 'A' | 'B'
  type: 'sequence' | 'square' | 'belote'
  publicLabel: string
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
  team: 'A' | 'B'
  suit: 'clubs' | 'diamonds' | 'hearts' | 'spades'
}

export type RoomSweepResolutionSnapshot = {
  winnerSeat: Seat
  winnerTeam: 'A' | 'B'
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
  // "Долу картите" — sweepOffer е seat-gated (само за offered seat-а, като
  // canSubmitBid); sweepResolution НЕ е seat-gated (всички 4 играча трябва
  // да видят reveal/throw-down анимацията).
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
  awardedCarryOver: RoomTeamPointsSnapshot
  isCapotRound: boolean
  isNonCapotRound: boolean
  outcomeLabel: string
  outcomeShortLabel: string
  counterMultiplier: number
}

export type RoomMatchEndedSnapshot = {
  winnerTeam: 'A' | 'B'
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
  // Пълната продължителност на човешки ход ("Време за реакция") за тази игра —
  // клиентът я ползва като animation-duration на countdown лентата.
  humanTurnTimeoutMs: number
  // Server Date.now() в момента на построяване на snapshot-а — клиентът оценява
  // разликата между часовниците, за да позиционира лентата спрямо
  // timerDeadlineAt.
  serverNow: number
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
  /**
   * Ключовете на ВЕЧЕ записаните обяви на собственото място (вкл. обявени от
   * бот при поемане). Само за собственика — ключът съдържа id-тата на
   * собствените му карти, които той вече знае от ownHand. Клиентът ги ползва
   * да не предлага/подава повторно записана обява и застъпващи я комбинации.
   * Spectator-ите и другите места получават [].
   */
  ownDeclarationKeys: string[]
}

export type RoomSnapshotMessage = {
  type: 'room_snapshot'
  roomId: RoomId
  roomStatus: RoomStatus
  yourSeat: Seat | null
  reconnectToken: string | null
  seats: RoomSeatSnapshot[]
  game?: RoomGameSnapshot | null
  stakeAmount: number | null
  isGuestTrial: boolean
  isPrivateTableOrigin: boolean
  isTournamentMatchOrigin: boolean
  /**
   * Гласов чат (Етап 2б): voiceTableId на масата, ако е създадена с глас
   * (иначе null). Само в room_snapshot към играчите — никога в
   * belot_spectator_snapshot. Не дава достъп сам по себе си: токен се издава
   * само по HTTPS след авторитетна проверка на участието.
   */
  voiceTableId: string | null
  /** Гласов чат: решението за говорене на самия играч преди включване (само при voiceTableId). */
  voiceSpeak?: VoiceSpeakPreview | null
  tournamentId?: string | null
  tournamentMatchId?: string | null
  tournamentRoundType?: TournamentRoundType | null
  tournamentAttendance?: TournamentAttendanceSnapshot | null
  tournamentBotReplacements?: TournamentBotReplacementSnapshot[]
  tournamentBanners?: TournamentRoomBannerSnapshot[]
  /**
   * Активни (неизтекли) table gift overlay-и в стаята. Reconnect-safe:
   * клиентът пресмята remaining time от expiresAt и показва overlay-а без да
   * пуска повторно летящата анимация (тя тръгва само от live
   * table_gift_item_sent push).
   */
  activeTableGifts?: ActiveTableGiftSnapshot[]
}

// ─── Belot Spectator Mode ("Гледай", Phase 2A — server foundation) ─────────
// Spectator-ът е websocket subscriber БЕЗ game membership (виж
// core/belotSpectatorRegistry.ts) — никога не получава room_snapshot, seat,
// reconnectToken или currentRoomId. Получава изключително
// belot_spectator_snapshot, построен от createSpectatorRoomSnapshotMessage
// (allowlist projection, без никакви private/decision полета).

// Декларациите вече са публичната проекция за всички viewers
// (RoomDeclarationSnapshot) — spectator-ът ползва същата форма.
export type RoomSpectatorGameSnapshot = Omit<RoomGameSnapshot, 'ownHand' | 'ownDeclarationKeys'> & {
  ownHand: []
  ownDeclarationKeys: []
}

export type BelotSpectatorSnapshotMessage = {
  type: 'belot_spectator_snapshot'
  viewerRole: 'spectator'
  roomId: RoomId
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
  roomId: RoomId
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
  roomId: RoomId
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
  roomId: RoomId
  reason: BelotSpectateEndedReason
}

/**
 * Viewer-indicator за участниците ("гледа вашата игра"). САМО public полета —
 * deduplicate-нато по profileId (един човек = един ред, независимо от tabs).
 */
export type BelotRoomSpectatorSnapshot = {
  profileId: string
  displayName: string
}

/** Изпраща се ЕДИНСТВЕНО до participant connections на стаята, никога до spectators. */
export type BelotRoomSpectatorsMessage = {
  type: 'belot_room_spectators'
  roomId: RoomId
  spectators: BelotRoomSpectatorSnapshot[]
}

export type ConnectedMessage = {
  type: 'connected'
  clientId: string
  message: string
  /** Непрозрачен идентификатор на backend процеса (нов при всеки старт). */
  serverInstanceId: string
  /**
   * Етап 2: удостоверителната сесия на този WS handshake — непрозрачен HMAC
   * с ключ на backend процеса (не е sessionId/token; null без сесия) и
   * профилът. Клиентът ги сравнява с тези отпреди прекъсването.
   */
  authRef?: string | null
  profileId?: string | null
  /**
   * Етап 4: случайно доказателство за ТАЗИ връзка (само за удостоверени).
   * Клиентът го подава в resume_room.priorAttempts, ако тази връзка стане
   * негов предишен опит. Не е удостоверение; не се логва.
   */
  attemptProof?: string | null
  /** Диагностика на лаг (само наблюдение): true — приемат се отчети (виж diagnostics/belotLagDiagnostics.ts). */
  lagDiagnostics?: boolean
  /**
   * Етап 6Б6Б: true — сървърът поддържа subscribe_svara_waiting_tables_count
   * (абонамент само за брояча на чакащите маси в „Свара“). Липсва при стар
   * сървър → клиентът запазва стария абонамент за пълния списък.
   */
  svaraWaitingTablesCount?: true
  /**
   * net-recovery S1Φ (A§10.2): текущото състояние на netFlags (rev + флаговете със стойност > 0).
   * Пропуска се, когато няма нищо включено (rev 0) — липсата значи „всичко изключено“. Стар клиент го игнорира.
   */
  netFlags?: NetFlagsPayload
}

export type NetFlagsPayload = {
  rev: number
  flags: Record<string, number>
}

/** net-recovery S1Φ: live broadcast при реална промяна на ефективните флагове. Стар клиент го игнорира. */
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
  // Поканата НЕ е създадена: приятелят няма жълтици за входа на масата.
  | 'private_room_partner_insufficient_balance'
  // Поканата НЕ е създадена: приятелят няма нужното ниво за залога на масата.
  | 'private_room_partner_level_required'
  // Резервацията/масата вече не съществува (остаряло действие от известието).
  | 'private_room_partner_reservation_missing'
  // Едно Белот участие: профилът вече е в активен мач / на чакаща частна маса /
  // в опашката за случайна маса. Ръчен старт: член вече е в друг активен мач
  // (мястото му е освободено, масата не стартира).
  | 'belot_active_match_conflict'
  | 'belot_private_seat_conflict'
  | 'belot_matchmaking_conflict'
  // Още е прикрепен към приключил мач с възможност за „Преиграй“.
  | 'belot_finished_match_conflict'
  // Профилът има място в текущ турнирен мач (вкл. бот „вместо X“).
  | 'belot_tournament_conflict'
  // „Забрана за съвместна игра“: в чакалнята има играч от акаунт, с който
  // профилът няма право да участва на обща маса (административно наказание).
  | 'co_play_restricted'
  | 'private_room_member_in_active_game'
  // Гласов чат (Етап 2б) — масата НЕ е създадена; клиентът пита изрично дали
  // да я създаде без гласов чат (никога автоматично).
  | 'voice_chat_off'
  | 'voice_chat_admin_only'
  | 'voice_chat_vip_required'
  | 'voice_chat_banned'
  | 'voice_chat_unavailable'
  | 'voice_chat_capacity_reached'
  | 'voice_chat_busy'

export type ErrorMessage = {
  type: 'error'
  message: string
  /**
   * Етап 1: типът на клиентската заявка, чийто отговор е тази грешка
   * (добавя се централно в sendJsonMessage). null — грешката не е синхронен
   * отговор на заявка от тази връзка. Липсващ ключ — стар сървър без корелация.
   */
  requestType?: string | null
  /** „Забрана за съвместна игра“: само при code 'co_play_restricted' от повторен мач. */
  context?: 'replay'
  code?:
    | 'private_room_stake_unavailable'
    | 'private_room_insufficient_balance'
    | 'private_room_level_required'
    | 'spectator_action_forbidden'
    | 'svara_commitment_active'
    // Етап 3Б.2: „Преиграй“ е отказан — задържаното изплащане на мача още не
    // е записано в регистъра (snapshot-ът на мача се пази).
    | 'replay_blocked_held_payout'
    // Етап 9Д.4В: отказан повторен мач — недостатъчен баланс / временно недостъпна база.
    | 'replay_insufficient_balance'
    | 'room_action_unavailable'
    | PrivateRoomActionErrorCode
  // Гласов чат (Етап 2б) — само при code 'voice_chat_capacity_reached'.
  voiceActiveTables?: number
  voiceMaxTables?: number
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

export type PlayerProfileMessage = {
  type: 'player_profile'
  roomId: RoomId
  seat: Seat
  profile: PlayerPublicProfileSnapshot | null
  ok?: boolean
  code?: 'profile_blocked_by_viewer' | 'profile_blocked_viewer'
  message?: string
  /**
   * Target profileId при access denial (profile е null в тези случаи).
   * Нужен на клиента, за да предложи "Блокирай"/"Отблокирай" от denial
   * popup-а без profile read достъп до target-а — виж
   * renderProfileAccessBlockPopup.ts. Отсъства когато profile !== null
   * (тогава profile.profileId вече е наличен).
   */
  deniedProfileId?: string | null
}

export type RoomCreatedMessage = {
  type: 'room_created'
  roomId: RoomId
  seat: Seat
  hostDisplayName: string
}

export type RoomJoinedMessage = {
  type: 'room_joined'
  roomId: RoomId
  seat: Seat
  displayName: string
}

export type RoomResumedMessage = {
  type: 'room_resumed'
  roomId: RoomId
  seat: Seat
}

// Response to resume_room { silent: true } — confirms the exact same server-
// side seat attachment as room_resumed (same tryResumeRoomForConnection/
// attachConnectionToRoomSeat path, see index.ts), but is a distinct message
// type so the client can tell "attach succeeded" apart from "attach
// succeeded AND you should navigate to the active-room screen" without
// relying on a boolean flag that existing room_resumed handlers might
// overlook. Phase 1 protocol foundation only — see ClientMessage's
// resume_room.silent comment; no client code sends silent:true yet.
export type RoomAttachedSilentMessage = {
  type: 'room_attached_silent'
  roomId: RoomId
  seat: Seat
  profileId: string | null
}

export type RoomResumeFailedMessage = {
  type: 'room_resume_failed'
  roomId: RoomId
  message: string
  // Само при resume_room с reconnectOf (тихо възстановяване) — клиентът
  // минава към досегашния безопасен път.
  code?: 'other_session_active' | 'reconnect_unavailable'
}

export type ActiveRoomLeftMessage = {
  type: 'left_active_room'
  roomId: RoomId
  removed: boolean
  penalty?: {
    penaltyAmount: number
    chargedAmount: number
    balanceAfter: number
  }
}

export type PartnerRatingSubmittedMessage = {
  type: 'partner_rating_submitted'
  roomId: RoomId
  ratingValue: number
  raterDisplayName: string
}

// Явен success/failure ack, пратен ОБРАТНО към submitting connection-а (за
// разлика от PartnerRatingSubmittedMessage, което е notification към
// ПАРТНЬОРА). Позволява на клиента да различи SUBMITTING (temporary
// optimistic disable) от SUBMITTED (server-confirmed permanent state) —
// виж createActiveRoomFlowController.ts partner rating audit-а.
// alreadyRated=true при duplicate response (UNIQUE constraint в
// profile_partner_ratings) — client-ът третира duplicate като safe/
// completed state (сървърът вече ИМА оценката), не като retry-able грешка.
// requestId е чист echo на message.requestId от submit_partner_rating-а,
// който предизвика този резултат — roomId САМ ПО СЕБЕ СИ НЕ Е достатъчен,
// за да различи delayed response от ПРЕДИШЕН match (replay в СЪЩАТА стая,
// same roomId) от текущ pending submit — виж createActiveRoomFlowController.ts
// stale-result audit-а ("Match 1 result пристига докато Match 2 е
// submitting" race). Сървърът НЕ валидира/интерпретира requestId-то — то е
// client correlation token, не game-authoritative identity (DB
// idempotency продължава да разчита изцяло на room.game.stateVersion).
export type PartnerRatingResultMessage = {
  type: 'partner_rating_result'
  roomId: RoomId
  requestId: string
  ok: boolean
  alreadyRated: boolean
  message?: string
}

// Фаза 6 — отговор на request_campaign_match_credit. `credit: null` значи
// "нищо за показване точно сега" — умишлено НЕ различава "никога няма да
// получи" (flag off/без кампания/неелигибилен/губещ/spectator) от "все още
// се обработва" (campaign hook fail-нал временно, reconciliation ще го
// хване по-късно) — И ДВЕТЕ визуално резолюират еднакво ("не показвай
// нищо", виж task spec §8), затова protocol-ът не се усложнява с trinary
// статус. Клиентът прави ограничен (не infinite) bounded retry само докато
// е на СЪЩИЯ match-ended екран — виж createActiveRoomFlowController.ts.
// unitsAmount е ВИНАГИ > 0 тук (сървърът филтрира confirmed-0 резултати,
// mirror на "не показвай +0 тикви" изискването) — campaignId е ОРИГИНАЛНИЯТ
// campaign_unit_ledger.campaign_id ред (никога "текущата активна кампания"),
// затова името/иконката/единиците остават коректни дори кампанията вече да
// е приключила/архивирана междувременно (task spec §6).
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
  roomId: RoomId
  credit: CampaignMatchCreditSnapshot | null
}

// Фаза 10 (тематични изображения на кампаниите) — push-only (сървър ->
// ВСИЧКИ локално свързани connections, не profile-scoped — Belot масата
// е тематизирана за всеки на нея, вкл. гост/guest trial, независимо от
// profileId). Изпраща се: (1) на всяко ново WS connection (bootstrap,
// покрива login/reconnect/restart — виж index.ts connection handler-а),
// и (2) веднага след всяка промяна на активната тема (admin
// activate/stop/delete на кампания, upload/remove на тематичен ресурс,
// scheduler-ово automatic activate/finish). `theme: null` значи "няма
// активна кампания с тематична конфигурация в момента" -> клиентът
// трябва да се върне към стандартните ресурси. Полетата са 1:1 с
// campaigns.{unit_icon_url, table_bg_desktop_url, table_bg_mobile_url,
// card_back_url} на ТЕКУЩАТА активна кампания — чисто визуален slice,
// никаква финансова/административна информация.
export type CampaignThemeAssets = {
  unitIconUrl: string | null
  tableBgDesktopUrl: string | null
  tableBgMobileUrl: string | null
  cardBackUrl: string | null
  /**
   * Публичните бонус единици за покупка на пакет в магазина (package_key ->
   * units_per_purchase от campaign_package_earn_rules на активната кампания;
   * само > 0). Чисто визуално ("+20 🎃" до пакета) — същото число, което
   * campaignPurchaseHooks начислява; без цени/суми/админ данни.
   */
  packageUnits: Record<string, number>
}

export type ActiveCampaignThemeMessage = {
  type: 'active_campaign_theme'
  theme: CampaignThemeAssets | null
  // "Визия на Белот" — ефективните изображения на Белот масата, вече
  // разрешени на сървъра поотделно за всяко: ръчна визия (Admin → основен
  // панел, ако е включена и изображението е качено) → активна кампания →
  // null (стандартна визия). Клиентът ползва това вместо theme.* за масата
  // и гърба на картите; theme остава за кампанията (иконка/бонуси).
  belotVisual: BelotVisualAssets
}

/** „Празнични оферти“: персонални банер оферти в реално време (виж shopBannerOffersBroadcaster.ts). */
export type ShopBannerOffersMessage = {
  type: 'shop_banner_offers'
  offers: Array<{
    offerId: string
    isPreview: boolean
    imageUrl: string
    coinsAmount: number
    vipDays: number
    priceCents: number
    currency: 'EUR'
    frequency: 'once_per_profile' | 'daily' | 'every_session' | 'hourly' | 'session_hourly'
    priority: number
    /** Само session_hourly: общият часов интервал още тече (допустима е само при ново зареждане). */
    intervalBlocked?: boolean
  }>
  /** Всички публично активни оферти (без честота) — за затваряне на показан банер при прекратяване/изтичане. */
  liveOfferIds: string[]
  /** Има активни оферти, но профилът е в игра — клиентът ги иска при връщане в лобито. */
  deferred: boolean
  /**
   * „На всеки час“: след колко ms най-рано някоя часова оферта, която още не е допустима по интервал, става допустима
   * (null = няма такава). Клиентът пуска ЕДНО еднократно запитване (без периодичност) след това време.
   */
  recheckInMs: number | null
}

export type BelotVisualAssets = {
  tableBgDesktopUrl: string | null
  tableBgMobileUrl: string | null
  cardBackUrl: string | null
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
  stake: MatchStake
}

export type MatchFoundMessage = {
  type: 'match_found'
  roomId: RoomId
  seat: Seat
  stake: MatchStake
  humanPlayers: number
  botPlayers: number
  shouldStartImmediately: boolean
}

export type SessionDisplacedMessage = {
  type: 'session_displaced'
}

/**
 * Изпраща се на всички живи socket-и на профил, който тъкмо е бил banned от
 * admin (spec §5B) — веднага след insertBanStatement/COMMIT, ПРЕДИ socket.close(),
 * за да client-ът успее да покаже ban popup-а (mirror на 'session_displaced'
 * pattern-а, виж displaceProfileConnections/banProfileConnections в index.ts).
 */
export type SessionBannedMessage = {
  type: 'session_banned'
  bannedUntil: string
  reason: string
  remainingDays: number
}

/**
 * Изпраща се на всички живи socket-и на профил, който тъкмо е бил hard-deleted
 * от admin (spec §8/§11 "delete на online profile прекратява active access") —
 * отделен от SessionBannedMessage, за да client-ът не показва подвеждащ "баннат
 * за ощеX дни" текст за необратимо изтрит профил. reason е server-validated/
 * trimmed текстът от admin DELETE заявката (immediate или pending-след-игра) —
 * НЕ носи admin identity, само причината.
 */
export type SessionDeletedMessage = {
  type: 'session_deleted'
  reason: string
}

/**
 * Самоизтриване, Етап 3 — изпраща се на всички живи socket-и на профил,
 * който току-що е подал заявка за изтриване (сесиите вече са отнети);
 * socket-ът се затваря веднага след това. Клиентът прави локален изход без
 * popup (финалните popup-и са бъдещ етап).
 */
export type SessionDeletionRequestedMessage = {
  type: 'session_deletion_requested'
}

/**
 * Самоизтриване, Етап 3 — до контрагентите (приятели/разговори) на профил,
 * който е скрит (hidden:true) или възстановен (hidden:false). Клиентът
 * премахва профила локално или презарежда приятелите/разговорите от
 * сървъра (който вече филтрира). Не носи други данни за профила.
 */
export type ProfileVisibilityChangedMessage = {
  type: 'profile_visibility_changed'
  profileId: string
  hidden: boolean
}

export type SessionInGameMessage = {
  type: 'session_in_game'
  roomId: RoomId
  reconnectToken: string
}

// Structured "къде точно е текущият commitment" за cross-game guard-а (Ludo
// <-> Белот, виж hasActiveLudoCommitment/hasActiveBelotCommitment в index.ts).
// Огледално на session_in_game по-горе (roomId+reconnectToken за "resume
// точно тази активна Белот стая"), но generic за двата game типа и трите
// останали commitment форми — client-ът само навигира по тези данни, никога
// не гадае къде е активният commitment.
export type CrossGameCommitmentLocation =
  | { gameType: 'ludo'; kind: 'waiting_room'; ludoRoomId: string }
  | { gameType: 'ludo'; kind: 'active_match'; matchId: string }
  | { gameType: 'belot'; kind: 'waiting_room'; privateRoomId: string }
  | { gameType: 'belot'; kind: 'matchmaking'; stake: MatchStake }
  // Свара: чакаща маса или започнал мач (клиентът отваря /games/svara — страницата
  // сама разпознава собствената маса и възстановява мача).
  | { gameType: 'svara'; kind: 'waiting_room' | 'active_match'; matchId: string }
  // Домино (Етап 5Е): чакаща маса или активен мач (клиентът го разпознава; екранът е Етап 7). Активният мач има приоритет пред чакалнята.
  | { gameType: 'domino'; kind: 'waiting_room'; roomId: string }
  | { gameType: 'domino'; kind: 'active_match'; matchId: string }

export type CrossGameCommitmentBlockedMessage = {
  type: 'cross_game_commitment_blocked'
  message: string
  location: CrossGameCommitmentLocation
}

/**
 * Етап 2 „приоритет на турнирите“: заявка за НОВА игра (или приемане на
 * покана / реванш) е спряна, защото до турнир, в който профилът е записан,
 * остават под 20 минути (или турнирът стартира при запълване — тогава
 * startsAt е null и клиентът не показва таймер). Заявката се пази на
 * сървъра и се изпълнява само след resolve_tournament_start_warning с
 * 'continue' и този warningId (еднократно).
 */
export type TournamentStartWarningMessage = {
  type: 'tournament_start_warning'
  warningId: string
  tournamentId: string
  tournamentName: string
  startMode: 'fill' | 'scheduled'
  startsAt: string | null
  // Типът на спряната заявка (само за клиентска диагностика/текст).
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
 * Етап 5 „приоритет на турнирите“: участникът е УСПЕШНО изведен автоматично от
 * текущата си игра при реален старт на турнира (сървърът вече е изпълнил
 * напускането — клиентът НЕ праща повторна заявка „напусни“). Показва се еднократно.
 */
export type TournamentAutoExitNoticeMessage = {
  type: 'tournament_auto_exit_notice'
  tournamentId: string
  matchId: string
}

export type EmojiReactionMessage = {
  type: 'emoji_reaction'
  roomId: RoomId
  seat: Seat
  emojiId: string
}

export type PhraseReactionMessage = {
  type: 'phrase_reaction'
  roomId: RoomId
  seat: Seat
  phraseId: string
}

/**
 * Room-wide broadcast при УСПЕШЕН НОВ table gift transaction (Stage 2).
 * Изпраща се точно веднъж на transaction — idempotent replay (същият
 * requestId) НЕ произвежда втори broadcast (виж isReplay в giftItemStore).
 * senderSeat/recipientSeat са АБСОЛЮТНИ server seats; клиентът ги
 * трансформира във visual seat space преди DOM lookup.
 */
export type TableGiftItemSentMessage = {
  type: 'table_gift_item_sent'
  roomId: RoomId
  transactionId: string
  giftItemId: string
  giftName: string
  imageUrl: string
  senderProfileId: string
  /** 'spectator' -> Belot spectator sender: senderSeat е null, клиентът
   * стартира полета от spectator viewer anchor-а и показва "От {име}". */
  senderKind: 'participant' | 'spectator'
  senderSeat: Seat | null
  senderDisplayName: string
  recipientProfileId: string
  recipientSeat: Seat
  chargedPrice: number
  sentAt: string
  expiresAt: string
}

export type TableGiftSendResultMessage = {
  type: 'table_gift_send_result'
  roomId: RoomId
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

// --- Private rooms ---

export type PrivateRoomWaitMinutes = 5 | 10 | 15 | 30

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

export type PrivateRoomSnapshot = {
  id: string
  kind: 'open' | 'locked'
  stake: MatchStake
  // Винаги дължина 4, фиксиран ред A0,A1,B0,B1 — празните слотове се изпращат
  // явно (occupant:null), клиентът вече не гадае team по позиция в масив.
  slots: PrivateRoomSlotSnapshot[]
  createdAt: number
  expiresAt: number
  // "Ръчен старт от създателя" — при true, 4/4 НЕ стартира match-а
  // автоматично; само creator-ът (occupant.isHost===true) може да изпрати
  // start_private_room, и то само когато canManualStart===true.
  manualStart: boolean
  // "Време за реакция" (ms), фиксирано при създаване на масата.
  humanTurnTimeoutMs: HumanTurnTimeoutMs
  // Server-derived: manualStart===true И всичките 4 слота са заети (readiness
  // все още не е гарантирана тук — block-partnership отказът стига до
  // клиента чрез съществуващия private_room_partner_blocked error path при
  // реален start опит, не преизчислен предварително в snapshot-а).
  canManualStart: boolean
  // "Покани партньор" — null = масата е без резервация. `invite` се попълва
  // САМО в snapshot-а към собственика на резервацията (домакина); всички
  // останали (вкл. lobby списъка) виждат само invitePending.
  partnerReservation: PrivateRoomPartnerReservationSnapshot | null
  // Гласов чат (Етап 2б): масата е създадена с глас (иконата в лобито).
  voiceEnabled: boolean
  // Само в snapshot-а към играч, който седи на масата; null за всички останали.
  voiceTableId: string | null
  // Персонално за получателя: заключена маса, за която той има приета покана
  // (privateRoomsStore.authorizedProfileIds), но в момента не седи на нея.
  // Създателят не се брои. Другите получатели винаги виждат false — кой е
  // поканен не се разкрива. Само показва "+"; сървърът проверява при сядане.
  viewerInvited: boolean
  // Само в snapshot-а към седнал играч: кои профили ТОЙ е поканил и поканата
  // още чака отговор (бутонът "Изпратена"). Липсва във всички други snapshot-и.
  ownPendingInviteProfileIds?: string[]
}

export type PrivateRoomPartnerReservationSnapshot = {
  team: Team
  slotIndex: 0 | 1
  invitePending: boolean
  invite: { inviteId: string; toProfileId: string; toDisplayName: string; expiresAt: number } | null
  // Известие към домакина за изхода на последната покана (само в неговия
  // snapshot). Валидно до room.expiresAt — същия краен срок на масата.
  notice: { kind: 'declined' | 'expired' | 'unavailable' | 'accepted'; toDisplayName: string; createdAt: number } | null
}

export type PrivateRoomsListMessage = {
  type: 'private_rooms_list'
  rooms: PrivateRoomSnapshot[]
}

// Брой РЕАЛНИ играчи, чакащи на всеки залог на случайните маси в Белот
// (значката на каретата в лобито). Само бройки — без имена/ID. Залог без
// чакащи липсва в обекта (= 0). Праща се при отваряне на WS и при реална
// промяна (виж broadcastMatchmakingWaitingCountsIfChanged в index.ts).
export type MatchmakingWaitingCountsMessage = {
  type: 'matchmaking_waiting_counts'
  counts: Record<string, number>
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
  /** Етап 3В: време за избор на ход (s) — изборът при създаването; без избор — 15. */
  turnSeconds: TableTurnSeconds
  /** Етап 4: заключена стая (Етап 3А); кой има право остава на сървъра. */
  locked?: true
  /** Етап 4: срокът за изчакване (Етап 3Б) — само при изрично избран срок; абсолютен сървърен момент (ms). */
  waitMinutes?: TableWaitMinutes
  expiresAt?: number
  /** Етап 7: стаята е с VIP гласов чат (за списъка). */
  voiceChat?: true
  /** Етап 7: гласовата маса — само в ludo_room_updated към седнал участник. */
  voiceTableId?: string
}

/** Етап 7: решението за говорене преди включване (както voiceSpeak в Белот/Свара). */
export type LudoVoiceSpeakSnapshot = { canSpeak: boolean; blockedReason: 'vip_required' | 'muted' | null; mutedUntil: string | null }

export type LudoRoomsListMessage = { type: 'ludo_rooms_list'; rooms: LudoRoomSnapshot[] }
export type LudoRoomUpdatedMessage = { type: 'ludo_room_updated'; room: LudoRoomSnapshot; voiceSpeak?: LudoVoiceSpeakSnapshot | null }
export type LudoRoomLeftMessage = { type: 'ludo_room_left'; ludoRoomId: string }
// reason: undefined = премахнат от host-а (оригиналното значение);
// 'insufficient_balance' = auto-eject от attemptLudoRoomStart.ts заради
// недостатъчен баланс точно при start recheck-а (виж task spec §3) — client-ът
// показва различен UI за двата случая (inline съобщение vs. non-dismissing modal).
export type LudoRoomKickedMessage = {
  type: 'ludo_room_kicked'
  ludoRoomId: string
  reason?: 'insufficient_balance'
}
/**
 * Етап 3Б: времето за изчакване изтече — чакащата стая е закрита (без
 * удържане). Към седналите; веднага след него идва обичайното ludo_room_left
 * (сегашните клиенти се връщат към списъка с него).
 */
export type LudoRoomExpiredMessage = {
  type: 'ludo_room_expired'
  ludoRoomId: string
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
}

// walletBalance: RECIPIENT-ът own authoritative balance point-in-time на
// изпращането (следва coins_gifted.recipientNewBalance прецедента за
// server-push wallet realtime update — виж §"WALLET REALTIME UPDATE").
// prizeAmount: non-null само на recipient-а, който Е match winner-ът, точно
// в snapshot-а, където settlement-ът е приключил (§"END GAME UI / PRIZE") —
// authoritative числото идва директно от ludoEconomyStore.payoutLudoMatchWinner,
// client-ът никога не го смята сам.
export type LudoGameStartedMessage = {
  type: 'ludo_game_started'
  snapshot: LudoGameStateSnapshot
  walletBalance: number
  prizeAmount: number | null
  /** Виж ActiveLudoGiftSnapshot doc коментара по-долу — reconnect-safe active gift reconciliation. */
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

// Spectator mode ("Гледай", Ludo Spectator Mode Phase 1) — reuse-ва СЪЩИЯ
// LudoGameStateSnapshot 1:1 (виж audit-а: connectionId вече е stripped на
// ludoMatchRuntime ниво, LudoGameState е чисто rule-state, Ludo е perfect-
// information игра — няма скрита за spectator информация вътре в snapshot-а
// самия). Единствената разлика спрямо LudoGameStartedMessage/
// LudoGameStateMessage: НИКОГА walletBalance/prizeAmount — тези са
// participant-only финансови полета, изчислени per-recipient server-side
// (виж index.ts onSnapshot broadcast loop-а), нямат смисъл и не бива да
// изтичат към spectator, който никога не залага/печели от този match.
// Един тип за initial (директен отговор на watch_ludo_match) И за всеки
// следващ live update (spectator broadcast loop) — spectator-ът винаги
// презаписва локалния си state с authoritative snapshot-а, никога не
// replay-ва история (виж createLudoFlowController.ts constructor seeding
// pattern-а, презизползван непроменен за spectator в бъдеща Phase).
export type LudoSpectatorGameStateMessage = {
  type: 'ludo_spectator_game_state'
  snapshot: LudoGameStateSnapshot
  activeLudoGifts?: ActiveLudoGiftSnapshot[]
}

/** Наблюдението на мач на „Човече“ е прекратено от сървъра (напр. VIP е изтекъл или отнет). */
export type LudoSpectatorEndedMessage = { type: 'ludo_spectator_ended'; matchId: string; reason: 'vip_required' }

// Viewer-indicator ("наднича във вашата игра", Ludo Spectator Mode —
// viewer icon) — изпраща се ЕДИНСТВЕНО до participants (виж
// broadcastLudoMatchSpectatorsToParticipants в index.ts), НИКОГА до самите
// spectators. Дедуплицирано по profileId (не connectionId) — един профил с
// няколко tabs/connections се появява точно веднъж (виж
// buildLudoMatchSpectatorsMessage doc коментара). displayName е снимка към
// момента на broadcast-а (playerProgressStore.getPublicProfile), не се
// persist-ва никъде — чисто ephemeral presentation, огледално на
// LudoEmojiReactionMessage.
export type LudoMatchSpectatorSnapshot = {
  profileId: string
  displayName: string
}
export type LudoMatchSpectatorsMessage = {
  type: 'ludo_match_spectators'
  matchId: string
  spectators: LudoMatchSpectatorSnapshot[]
}
export type LudoMatchLeftMessage = { type: 'ludo_match_left'; matchId: string }
// B3 (net-recovery S1Б; A§8.2). `unknown` е ЕДИНСТВЕНИЯТ отговор за липсващ мач, липса на профил, не-участник,
// превишен лимит и грешка в БД (без оракул за изброяване). winnerProfileId/finishedAt — само при `ended`.
export type LudoMatchStatusMessage = {
  type: 'ludo_match_status'
  matchId: string
  state: 'active' | 'left' | 'ended' | 'pending' | 'unknown'
  winnerProfileId?: string | null
  finishedAt?: number | null
}
// Realtime social reaction — transient presentation only, НИКОГА не се
// персистира в LudoGameState/snapshot (виж ludoMatchRuntime.ts handler-а —
// broadcast-ва се директно, не минава през reduceLudoGame/commit). color е
// sender-ят, resolve-нат server-side от profileId (виж index.ts handler-а
// за 'send_ludo_emoji_reaction') — клиентът никога не диктува чий цвят е.
export type LudoEmojiReactionMessage = {
  type: 'ludo_emoji_reaction'
  matchId: string
  color: LudoColor
  emojiId: string
}
// Готова фраза — същата transient семантика като LudoEmojiReactionMessage
// (никога не се персистира; color се resolve-ва server-side от profileId).
// phraseId е id от фиксирания каталог, текстът живее само в клиента.
export type LudoPhraseReactionMessage = {
  type: 'ludo_phrase_reaction'
  matchId: string
  color: LudoColor
  phraseId: string
}

// ─── Ludo in-game gifts — 1:1 mirror на Belot table gift (Stage 2, виж
// TableGiftItemSentMessage/TableGiftSendResultMessage/ActiveTableGiftSnapshot
// по-горе), адаптирано за matchId/LudoColor вместо roomId/Seat. Reuse-ва
// ИЗЦЯЛО giftItemStore.sendGiftItem (context='ludo', contextId=matchId) —
// нула паралелна payment/economy логика, виж resolveLudoGiftParticipants.ts
// за server-authoritative match membership валидацията.
//
// Ephemeral, self-expiring, reconnect-safe presentation state — държи се
// в index.ts-local Map (activeLudoGiftsByMatchId), НИКОГА в
// ludoMatchRuntime.ts/LudoGameState (не е gameplay, не участва в
// authoritative engine state machine-а). 60 секунди (виж
// LUDO_GIFT_OVERLAY_DURATION_MS в index.ts), идентично на Belot-овия
// TABLE_GIFT_OVERLAY_DURATION_MS.
export type ActiveLudoGiftSnapshot = {
  transactionId: string
  giftItemId: string
  giftName: string
  imageUrl: string
  senderProfileId: string
  senderColor: LudoColor
  senderDisplayName: string
  recipientColor: LudoColor
  sentAt: string
  expiresAt: string
}

/**
 * Room-wide (match-wide) broadcast при УСПЕШЕН НОВ Ludo gift transaction.
 * Изпраща се точно веднъж на transaction (idempotent replay guard в
 * giftItemStore) — до всички currently-connected participants (с изключение
 * на leftColors, mirror на Belot's onSnapshot broadcast loop) И до всички
 * активни spectators на match-а (виж index.ts broadcastLudoSpectatorSnapshot
 * fan-out convention — presentation-only, spectators никога не могат да
 * пращат, само да видят).
 */
export type LudoGiftSentMessage = {
  type: 'ludo_gift_sent'
  matchId: string
  transactionId: string
  giftItemId: string
  giftName: string
  imageUrl: string
  senderProfileId: string
  senderColor: LudoColor
  senderDisplayName: string
  recipientProfileId: string
  recipientColor: LudoColor
  chargedPrice: number
  sentAt: string
  expiresAt: string
}

/** Личен отговор към изпращача (успех/грешка + нов баланс) — mirror на TableGiftSendResultMessage. */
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
// players масив вместо team A/B разделение (Ludo няма отбори).
export type LudoRoomMatchOccupantSnapshot = {
  profileId: string
  displayName: string
  avatarUrl: string | null
  color: LudoColor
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
  /**
   * Гласов чат: решението за говорене на САМИЯ получател преди включване
   * (само към седнал играч на гласова маса; иначе липсва/null).
   */
  voiceSpeak?: VoiceSpeakPreview | null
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
  // 'partner' = "Покани партньор": приемането сяда директно на резервираното
  // място. Липсващо = старата locked-room покана (само authorization).
  inviteKind?: 'partner'
}

// Към домакина: поканата за партньор приключи без сядане — бутонът "Покани
// партньор" отново е активен (свежият snapshot идва с private_room_updated).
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

// Изпраща се само на приемащата връзка при успешен accept — за разлика от
// private_room_updated (значи "това Е твоята стая"), приемащият все още не е
// зает слот, само получава room-lifetime authorization (виж
// privateRoomsStore.authorizedProfileIds). Клиентът ползва privateRoomId, за
// да навигира към preview на точно тази стая.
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

// Изпраща се САМО на изритания играч (не на оставащите — те получават
// свежия snapshot през private_room_updated, mirror на handlePrivateRoomLeft
// pattern-а). Клиентът показва dedicated modal ("Бяхте изключен от
// създателя на масата."), не generic error/toast — виж
// handleKickFromPrivateRoomRequest в index.ts.
export type PrivateRoomKickedMessage = {
  type: 'private_room_kicked'
  privateRoomId: string
}

export type PrivateRoomFullMessage = {
  type: 'private_room_full'
  roomId: RoomId
  seat: Seat
  stake: MatchStake
}

// Broadcast-ва се до всички допустими онлайн потребители (без създателя) при
// успешно създаване на нова частна маса. `notificationId` = id-то на самата
// частна стая (уникално per creation, стабилно при redelivery/reconnect —
// клиентът го ползва за dedup). `recipientInActiveGame` се изчислява
// персонализирано за всеки получател на сървъра (isProfileInActiveGame),
// клиентът никога не решава сам този статус.
export type PrivateRoomCreatedNoticeMessage = {
  type: 'private_room_created_notice'
  /** gameId:tableId — уникално за едно създаване (общото известие за всички игри). */
  notificationId: string
  /** Играта (ключ от клиентския регистър privateTableNoticeGames.ts); непозната → клиентът не показва нищо. */
  gameId: string
  creatorDisplayName: string
  creatorAvatarUrl: string | null
  recipientInActiveGame: boolean
}

// --- Private table "Играещи"/"Приключили" lobby listing (виж
// privateRoomMatchStore.ts) — тесен, lobby-safe DTO. НИКОГА hands/deck/
// bidding internals/trick state — само public team/score/timestamp данни,
// mirror на PrivateRoomOccupantSnapshot shape-а по-горе. ---

export type PrivateRoomMatchOccupantSnapshot = {
  profileId: string | null
  displayName: string
  avatarUrl: string | null
  isBot: boolean
}

export type PrivateRoomMatchSnapshot = {
  roomId: RoomId
  status: 'playing' | 'finished'
  stake: MatchStake
  teamA: [PrivateRoomMatchOccupantSnapshot, PrivateRoomMatchOccupantSnapshot]
  teamB: [PrivateRoomMatchOccupantSnapshot, PrivateRoomMatchOccupantSnapshot]
  teamAScore: number
  teamBScore: number
  startedAt: number
  finishedAt: number | null
  /** Масата е създадена с гласов чат (не че участниците са говорили); false при стари записи. */
  voiceEnabled?: boolean
}

export type PrivateGamesListMessage = {
  type: 'private_games_list'
  playing: PrivateRoomMatchSnapshot[]
  finished: PrivateRoomMatchSnapshot[]
  /**
   * Server-authoritative capability (Phase 3A) — mirror на
   * isBelotSpectatorFeatureEnabled() (виж core/belotSpectatorFeatureFlag.ts).
   * Всеки ред в `playing` вече structurally satisfies isBelotRoomWatchable
   * (само private-table-origin, non-tournament, non-guest-trial, status
   * 'playing' маси се записват тук — виж recordPrivateRoomMatchStarted), така
   * че клиентът не се нуждае от per-room watchable флаг — само от този
   * общ feature gate, за да знае дали да показва "Гледай" бутона въобще.
   */
  belotSpectatingEnabled: boolean
}

// Targeted score-only delta push докато "Играещи" таб е отворен — избягва
// пращане на пълния playing/finished списък при всяка score промяна (виж
// §7 брифа: без global render, targeted patch). Клиентът merge-ва по roomId
// в locally-cached playing списъка, не заменя целия масив.
export type PrivateGameScoreUpdatedMessage = {
  type: 'private_game_score_updated'
  roomId: RoomId
  teamAScore: number
  teamBScore: number
}

// --- Private room waiting-room chat (изолиран, ефимерен чат за живота на
// чакалнята — виж privateRoomChatStore.ts. Не се бърка с lobby/friend/game
// chat.) ---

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

export type PrivateRoomChatMessageReceivedMessage = PrivateRoomChatMessageSnapshot & {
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
  // Активен мют (единен за Лафче, Теми и чатовете на частните маси).
  | 'muted'
  // Проверката за мют не можа да бъде изпълнена — съобщението НЕ е публикувано.
  | 'mute_check_unavailable'

export type PrivateRoomChatErrorMessage = {
  type: 'private_room_chat_error'
  code: PrivateRoomChatErrorCode
  message: string
  requestId?: string
  // Само при code === 'muted' (server-authoritative срок/причина).
  mutedUntil?: string
  reason?: string
}

// --- Общ чат на чакалните (Етап 1). Същото съдържание като private_room_chat_*,
// но с gameId + tableId (изолация по игра и маса). Белот продължава да
// разпраща private_room_chat_message (кешираните PWA клиенти). ---

export type TableChatHistoryMessage = {
  type: 'table_chat_history'
  gameId: string
  tableId: string
  messages: PrivateRoomChatMessageSnapshot[]
}

export type TableChatMessageReceivedMessage = PrivateRoomChatMessageSnapshot & {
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

// --- Общи покани за заключени маси (Етап 3А, tableInviteService.ts). Приемането
// НЕ сяда — само дава право за сядане на масата (както поканите на Белот). ---

export type TableInviteRejectionCode =
  | 'invalid_target'
  | 'not_friend'
  | 'blocked'
  | 'no_game_access'
  | 'already_seated'
  | 'already_invited'
  | 'table_full'
  | 'invite_limit'

export type TableInviteErrorCode =
  | 'unauthenticated'
  | 'unsupported_game'
  | 'not_seated'
  | 'table_not_locked'
  | 'table_not_waiting'
  | 'table_full'
  | 'table_unavailable'
  | 'invite_not_found'
  | 'invite_expired'
  | 'no_game_access'

export type TableInviteResultMessage = {
  type: 'table_invite_result'
  gameId: string
  tableId: string
  sent: Array<{ inviteId: string; toProfileId: string; expiresAt: number }>
  rejected: Array<{ toProfileId: string; code: TableInviteRejectionCode }>
}

export type TableInviteErrorMessage = {
  type: 'table_invite_error'
  gameId: string
  code: TableInviteErrorCode
  message: string
  inviteId?: string
}

export type TableInviteReceivedMessage = {
  type: 'table_invite_received'
  inviteId: string
  gameId: string
  tableId: string
  fromProfileId: string
  fromDisplayName: string
  fromAvatarUrl: string | null
  expiresAt: number
}

export type TableInviteClosedMessage = {
  type: 'table_invite_cancelled' | 'table_invite_expired'
  inviteId: string
  gameId: string
  tableId: string
}

export type TableInviteAnsweredMessage = {
  type: 'table_invite_accepted' | 'table_invite_declined'
  inviteId: string
  gameId: string
  tableId: string
  toDisplayName: string
}

export type TableInviteAcceptConfirmedMessage = {
  type: 'table_invite_accept_confirmed'
  inviteId: string
  gameId: string
  tableId: string
}

/**
 * Етап 5: отговор на request_table_invite_state — само за питащия профил.
 * outgoing: още валидните покани, изпратени ОТ него, за масата, на която седи
 * (tableId; null — не седи на чакаща маса). authorizedTableIds: чакащите
 * заключени маси на играта, за които ТОЙ има право за сядане и още не седи.
 * incoming: още неотговорените покани КЪМ него (възстановяване след refresh).
 */
export type TableInviteStateMessage = {
  type: 'table_invite_state'
  gameId: string
  tableId: string | null
  outgoing: Array<{ inviteId: string; toProfileId: string; expiresAt: number }>
  authorizedTableIds: string[]
  incoming: Array<{ inviteId: string; tableId: string; fromProfileId: string; fromDisplayName: string; fromAvatarUrl: string | null; expiresAt: number }>
}

export type TableInviteOutgoingMessage =
  | TableInviteStateMessage
  | TableInviteResultMessage
  | TableInviteErrorMessage
  | TableInviteReceivedMessage
  | TableInviteClosedMessage
  | TableInviteAnsweredMessage
  | TableInviteAcceptConfirmedMessage

// --- Известия за приключил мют (виж topic_mute_end_notices) ---
export type MuteEndNoticeSnapshot = {
  noticeId: string
  kind: 'expired' | 'unmuted'
  mutedUntil: string | null
  endedAt: string
}

// Непотвърдени известия — при connect и веднага след създаване (онлайн).
export type MuteEndNoticesMessage = {
  type: 'mute_end_notices'
  notices: MuteEndNoticeSnapshot[]
}

// Известието е обработено (OK на друго устройство или супресирано от нов
// мют) — клиентът затваря/маха съответния popup от опашката.
export type MuteEndNoticesClearedMessage = {
  type: 'mute_end_notices_cleared'
  noticeIds: string[]
}

// --- Личен (1:1 приятелски) чат — push нотификация при ново съобщение ---
// (самото изпращане/четене е HTTP REST, виж handleChatRequest в index.ts;
// това съобщение носи само метаданни за известяване — клиентът прави GET
// refresh на историята, за да получи пълното съдържание, вкл. attachment.)
export type ChatMessageReceivedMessage = {
  type: 'chat_message_received'
  friendshipId: string
  senderProfileId: string
  fromDisplayName: string
  fromAvatarUrl: string | null
  messageId: string
  shouldNotify: boolean
}

// --- Личен чат — собствено съобщение е изтрито от изпращача си ---
// Изпраща се до ВСИЧКИ връзки на двамата участници (вкл. другите табове на
// изпращача). Без съдържание — клиентът премахва съобщението по messageId и
// обновява списъка с разговори (preview/непрочетени) с GET.
export type ChatMessageDeletedMessage = {
  type: 'chat_message_deleted'
  friendshipId: string
  messageId: string
}

// --- Личен чат — целият разговор е изтрит окончателно от участник ---
// До ВСИЧКИ връзки на двамата участници. Без съдържание — клиентът изчиства
// разговора и презарежда списъка (уведомлението „X изтри този чат.“ идва
// като clearedByDisplayName в conversation snapshot-а).
export type ChatConversationClearedMessage = {
  type: 'chat_conversation_cleared'
  friendshipId: string
  clearedByProfileId: string
}

// --- Client messages for private rooms ---
// (extends ClientMessage union below)

export type ServerMessage =
  | SvaraLobbyServerMessage
  | DominoLobbyServerMessage
  | DominoMatchServerMessage
  | DominoSpectatorServerMessage
  | VoiceServerMessage
  | ConnectedMessage
  | NetFlagsMessage
  | PongMessage
  | ErrorMessage
  | GuestTrialErrorMessage
  | GuestTrialStatusMessage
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
  | PlayerProfileMessage
  | RoomCreatedMessage
  | RoomJoinedMessage
  | RoomResumedMessage
  | RoomAttachedSilentMessage
  | RoomResumeFailedMessage
  | ActiveRoomLeftMessage
  | PartnerRatingSubmittedMessage
  | PartnerRatingResultMessage
  | RoomSnapshotMessage
  | MatchmakingJoinedMessage
  | MatchmakingStatusMessage
  | MatchmakingLeftMessage
  | MatchmakingExpiredMessage
  | MatchFoundMessage
  | EmojiReactionMessage
  | PhraseReactionMessage
  | TableGiftItemSentMessage
  | TableGiftSendResultMessage
  | PrivateRoomsListMessage
  | MatchmakingWaitingCountsMessage
  | LudoRoomsListMessage
  | LudoGamesListMessage
  | LudoRoomUpdatedMessage
  | LudoRoomLeftMessage
  | LudoRoomKickedMessage
  | LudoRoomExpiredMessage
  | LudoRoomStartedMessage
  | LudoGameStartedMessage
  | LudoGameStateMessage
  | LudoSpectatorGameStateMessage
  | LudoSpectatorEndedMessage
  | LudoMatchSpectatorsMessage
  | BelotSpectatorSnapshotMessage
  | BelotSpectateStartedMessage
  | BelotSpectateDeniedMessage
  | BelotSpectateEndedMessage
  | BelotRoomSpectatorsMessage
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
  | PrivateRoomPartnerInviteStatusMessage
  | PrivateRoomFriendBusyMessage
  | PrivateRoomMemberLeftMessage
  | PrivateRoomClosedMessage
  | PrivateRoomKickedMessage
  | PrivateRoomFullMessage
  | PrivateRoomCreatedNoticeMessage
  | PrivateGamesListMessage
  | PrivateGameScoreUpdatedMessage
  | PrivateRoomChatHistoryMessage
  | PrivateRoomChatMessageReceivedMessage
  | PrivateRoomChatErrorMessage
  | TableChatHistoryMessage
  | TableChatMessageReceivedMessage
  | TableChatErrorMessage
  | TableInviteOutgoingMessage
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
  | TournamentPartnerInviteReceivedMessage
  | TournamentPartnerInvitePopupDismissedMessage
  | TournamentPartnerInviteResolvedMessage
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
  | LobbyChatMessageReceivedMessage
  | LobbyChatMessageDeletedMessage
  | LobbyChatErrorMessage
  | ChatMessageReceivedMessage
  | ChatMessageDeletedMessage
  | ChatConversationClearedMessage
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

export type TournamentPartnerInviteReceivedMessage = {
  type: 'tournament_partner_invite_received'
  invite: TournamentPartnerInviteDto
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

// --- Lobby live chat (общ публичен чат в лобито — виж lobbyChatStore.ts) ---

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

export type LobbyChatMessageReceivedMessage = LobbyChatMessageSnapshot & {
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

// --- "Теми" realtime (root съобщения, Етап 2) — REST (GET /api/topics,
// GET /api/topics/:id/messages) остава canonical за initial/older история;
// тези WS типове са само за: (1) регистриране на interest в текущо
// активната тема, (2) send на ново root съобщение, (3) live push към
// subscribers, (4) bounded gap-closing catch-up при (re)subscribe. Никога не
// broadcast-ват пълна история — виж topicMessageStore.getMessagesAfter.

/**
 * Attachment metadata — reuse на СЪЩИЯ shape като ChatAttachmentSnapshot
 * (chatStore.ts) — viewUrl/downloadUrl вече построени server-side (index.ts),
 * WS payload носи само безопасен descriptor/reference, НИКОГА raw image bytes
 * (изричното изискване от брифа).
 */
export type TopicAttachmentSnapshot = {
  attachmentId: string
  width: number
  height: number
  byteSize: number
  viewUrl: string
  downloadUrl: string
}

/**
 * Съвместим DTO с TopicMessageSnapshot от REST response-а (index.ts
 * enrichment слой, GET /api/topics/:id/messages) — включително
 * senderAvatarUrl, batch-hydrate-нат от canonical profile данни, НЕ по едно
 * запитване на съобщение. WS push (local instant, cross-instance poll,
 * catch-up) трябва да носи същия shape, за да може клиентът да ги merge-ва
 * без DTO-специфични клонове.
 */
export type TopicMessageBroadcastSnapshot = {
  seq: number
  messageId: string
  topicId: string
  parentMessageId: string | null
  senderProfileId: string
  senderDisplayName: string
  senderAvatarUrl: string | null
  senderRole: 'player' | 'chat_admin' | 'pika_team' | 'top_chat_admin' | 'subadmin' | 'admin'
  /** Derived at read time — ТЕКУЩАТА роля на автора, само ако никът му се оцветява отличително (виж core/nameHighlightRole.ts); иначе null. */
  senderNameHighlightRole: NameHighlightRole | null
  /**
   * Персонализация (Етап 3) — ТЕКУЩАТА активна персонализация на автора,
   * derived при четене (не копие в съобщението). Липсва изцяло при изключен
   * PROFILE_CUSTOMIZATION_ENABLED; празен обект = няма активни екстри.
   */
  senderCustomization?: ProfileCustomizationDisplay
  body: string
  createdAt: string
  lastActivityAt: string
  unreadCount: number
  editedAt: string | null
  /** Attachment feature — максимум 1 image/съобщение, null ако няма. */
  attachment: TopicAttachmentSnapshot | null
  /**
   * Етап 3 — включено в root push-а (не в reply push-а, виж
   * TopicReplyBroadcastSnapshot), за да не се налага отделна REST/WS заявка
   * за aggregate данни веднага след live-append на ново root съобщение.
   * likeCount/replyCount на прясно вмъкнато съобщение винаги са 0 в
   * практика (никой не може да е like-нал/отговорил преди broadcast-а да
   * пристигне), но полетата се пращат explicit за shape симетрия с REST.
   */
  likeCount: number
  replyCount: number
  /**
   * Per-viewer — САМО в payload-а, изпратен КЪМ ТОЗИ subscriber (viewer-side
   * agregation се прави individually per subscriber connection при
   * broadcast, виж index.ts). НЕ е глобално константно поле в DB реда.
   */
  viewerHasLiked: boolean
  /** Derived at read time — авторът В МОМЕНТА има ли активно section-wide Topics заглушаване (mute indicator icon брифа). Само boolean — reason/mutedUntil/moderator НЕ се пращат тук. */
  isTopicsSectionMuted: boolean
}

/**
 * Reply push (нов reply / cross-instance poll / catch-up) — НЕ включва
 * replyCount (replies са едно ниво, reply-и-към-reply не съществуват), и НЕ
 * показва VIP badge-related данни (Етап 3 брифа: "не показвай VIP badge до
 * авторите" — важи и за replies, senderRole вече не носи VIP информация).
 */
export type TopicReplyBroadcastSnapshot = {
  seq: number
  messageId: string
  topicId: string
  parentMessageId: string
  senderProfileId: string
  senderDisplayName: string
  senderAvatarUrl: string | null
  senderRole: 'player' | 'chat_admin' | 'pika_team' | 'top_chat_admin' | 'subadmin' | 'admin'
  /** Derived at read time — виж TopicMessageBroadcastSnapshot.senderNameHighlightRole. */
  senderNameHighlightRole: NameHighlightRole | null
  /**
   * Персонализация (Етап 3) — ТЕКУЩАТА активна персонализация на автора,
   * derived при четене (не копие в съобщението). Липсва изцяло при изключен
   * PROFILE_CUSTOMIZATION_ENABLED; празен обект = няма активни екстри.
   */
  senderCustomization?: ProfileCustomizationDisplay
  body: string
  createdAt: string
  editedAt: string | null
  attachment: TopicAttachmentSnapshot | null
  likeCount: number
  viewerHasLiked: boolean
  /** Derived at read time — виж TopicMessageBroadcastSnapshot.isTopicsSectionMuted. */
  isTopicsSectionMuted: boolean
}

export type TopicMessageCatchupMessage = {
  type: 'topic_message_catchup'
  topicId: string
  messages: TopicMessageBroadcastSnapshot[]
  /**
   * true = имало е повече от cap-а нови съобщения от afterSeq насам — този
   * batch е непълен. Клиентът трябва да падне обратно на обикновен REST
   * recent refresh (същата функция като initial load), merge-нат по
   * messageId, БЕЗ да форсира scroll до дъното ако потребителят е бил
   * scroll-нал нагоре (виж Етап 2 брифа, т.8).
   */
  truncated: boolean
}

export type TopicMessageReceivedMessage = TopicMessageBroadcastSnapshot & {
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
  /** Само при code==='topic_muted' — точния expiry за UI banner-а ("Заглушен сте до 14:30"), server-authoritative, не client timer. */
  mutedUntil?: string
  /** Само при code==='topic_locked'|'topic_muted' — за да може клиентът да потвърди грешката е за АКТИВНАТА тема (rapid topic switch guard), не остаряла заявка от вече напусната тема. */
  topicId?: string
  /** Само при code==='topic_muted' — точната причина, зададена от модератора (GLOBAL TOPICS MUTE брифа §9: клиентът никога не трябва да разчита само на realtime push-а за да покаже reason). */
  reason?: string
}

// ─── Replies (Етап 3) ────────────────────────────────────────────────────

export type TopicReplyReceivedMessage = TopicReplyBroadcastSnapshot & {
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
  /** Само при code==='topic_muted' — точната причина, зададена от модератора (виж TopicMessageErrorMessage.reason коментара). */
  reason?: string
}

// ─── Likes (Етап 3) ──────────────────────────────────────────────────────
//
// Разделени в ДВЕ съобщения нарочно: `topic_message_like_changed` е
// PUBLIC broadcast към всички subscribers на темата (само messageId +
// likeCount — viewer-agnostic aggregate, никаква liker identity разкрита).
// `topic_message_like_changed_self` се изпраща САМО към connection-а на
// потребителя, който е направил toggle-а — носи и viewerHasLiked (private
// state, само собственика трябва да го знае) + requestId за ack-correlation
// с pending optimistic UI toggle-а на клиента.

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

// ─── Topic creation (Custom Topic Creation) ──────────────────────────────

/**
 * Push при успешно създадена тема. До originator-а идва с matching
 * `requestId` (popup lifecycle correlation) — до всички ДРУГИ
 * topics-directory subscribers идва БЕЗ requestId (established
 * isOriginator convention, mirror на topic_message/topic_reply). Клиентът
 * upsert-ва по `topic.topicId`, не append-ва слепешката — гарантира, че
 * directory broadcast и direct success response (edge-case near-simultaneous
 * delivery) никога не създават duplicate chip.
 */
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
  /** Само при code==='topic_muted' — server-authoritative expiry, виж TopicMessageErrorMessage коментара за пълния rationale. */
  mutedUntil?: string
  /** Само при code==='topic_muted' — точната причина, зададена от модератора (GLOBAL TOPICS MUTE брифа §9: клиентът никога не трябва да разчита само на realtime push-а за да покаже reason). */
  reason?: string
}

// ─── Moderation (Етап 4) ────────────────────────────────────────────────
//
// Moderation ЗАПИСВАНЕТО (lock/unlock/mute/unmute/delete) минава през HTTP
// (established convention за moderation actions — виж
// handleLobbyChatDeleteRequest: "прясна cookie-based сесийна проверка на
// всяко изтриване, не роля кеширана само при WS handshake"), но
// РЕЗУЛТАТНОТО state promяна се broadcast-ва към subscribers през
// СЪЩИЯ WS канал като останалите Topics realtime събития (reuse на
// topicMessageSubscribersByTopicId — не втора паралелна infrastructure).

/**
 * Public broadcast към ВСИЧКИ subscribers на темата при lock/unlock —
 * composer state се обновява realtime без refresh (брифа т.10). Носи
 * ПЪЛНОТО текущо lock state (не delta) — клиентът просто overwrite-ва
 * локалния view, симетрично на topic_message_like_changed shape-а.
 */
export type TopicLockStateChangedMessage = {
  type: 'topic_lock_state_changed'
  topicId: string
  isLocked: boolean
  lockedUntil: string | null
  lockedReason: string | null
}

/**
 * Target-only (private) push при mute/unmute — САМО до connections на
 * заглушения потребител, НЕ broadcast към всички subscribers (брифа т.10:
 * "останалите клиенти не трябва да получават чувствителна/ненужна
 * moderation информация"). Виж broadcastToProfileConnections в index.ts.
 *
 * GLOBAL TOPICS MUTE брифа §12: `scope: 'topics_section'` е explicit
 * маркер, че isMuted/mutedUntil/reason важат за ЦЯЛАТА секция "Теми"
 * (create topic, root post, reply, vip_dm), не само за `topicId`.
 * `topicId` остава само audit/source context (от коя тема е задействано
 * действието) — клиентът НЕ трябва да го използва като enforcement scope
 * филтър (напр. "приложи push-а само ако topicId === activeTopicId" е
 * грешно след тази промяна).
 */
export type TopicMuteStateChangedMessage = {
  type: 'topic_mute_state_changed'
  scope: 'topics_section'
  topicId: string
  isMuted: boolean
  mutedUntil: string | null
  reason: string | null
}

/**
 * Public broadcast при изтриване на тема — subscribed клиенти трябва
 * безопасно да се приберат обратно в Topics directory (брифа т.10), без
 * stale subscription/crash. Клиентът маха subscription-а си локално при
 * получаване (аналогично на unsubscribe_topic_messages).
 */
export type TopicDeletedMessage = {
  type: 'topic_deleted'
  topicId: string
}

/**
 * Public broadcast при moderator delete на ОТДЕЛНО root съобщение или reply
 * (individual message/reply moderation — различно от TopicDeletedMessage,
 * който е whole-topic delete). Explicit `parentMessageId` snapshot вместо
 * fragile client-side DOM inspection (individual-message-moderation брифа
 * §15): `parentMessageId === null` → target-ът е бил ROOT, клиентът маха
 * root И всички locally-loaded replies към него; `parentMessageId !== null`
 * → target-ът е бил REPLY, клиентът маха само него.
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
 * private, само в target-only TopicMuteStateChangedMessage push-а и
 * moderator-only unmute popup-а). Изпраща се до ВСИЧКИ connections,
 * активно subscribe-нати за поне една Topics тема в момента — не e
 * per-topic, защото section-wide mute важи навсякъде.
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

// Push-ва се при 3-те delivery checkpoint-а (connect/bootstrap, реален Lobby
// entry, "Изпрати" fan-out) — виж delivery state machine брифа. Клиентът
// добавя dispatches в локална опашка и показва popup-а за първия, ако в
// момента няма отворен.
export type AdCampaignPendingAdsMessage = {
  type: 'ad_campaign_pending_ads'
  dispatches: AdCampaignDispatchClientDto[]
}

// Multi-tab sync — праща се до ВСИЧКИ connections на profile-а веднага след
// dismiss/click в който и да е таб, за да не се покаже същият dispatch
// повторно другаде.
export type AdCampaignDispatchInvalidatedMessage = {
  type: 'ad_campaign_dispatch_invalidated'
  dispatchId: string
}

// Global popup invalidation при delete на campaign — праща се до ВСИЧКИ
// connections (не само на конкретен profile), за да затвори/премахне от
// опашката всеки клиент с отворен/queued popup за тази campaign.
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

export function getDisplayNameFromIdentity(
  identity: PlayerIdentitySnapshot | null | undefined,
): string {
  if (!identity) {
    return 'Играч'
  }

  return identity.displayName?.trim() || 'Играч'
}

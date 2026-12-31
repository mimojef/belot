import { normalizeLudoLeaveSource } from '../diagnostics/ludoLifecycleDiagnostics.js'
import { parseVoicePresenceMessage } from '../voice/voiceChatProtocol.js'
import { GAME_TABLE_ID_MAX_LENGTH, isGameTableGameId } from '../tables/gameTableRegistry.js'
import { TABLE_INVITE_MAX_TARGETS } from '../tables/tableInviteService.js'
import { parseTableWaitMinutes } from '../tables/tableWaitTimeout.js'
import { parseTableTurnSeconds } from '../tables/tableTurnTime.js'
import {
  SUPPORTED_MATCH_STAKES,
  type MatchStake,
} from '../matchmaking/matchmakingTypes.js'
import { SERVER_SEAT_ORDER, type Seat } from '../core/serverTypes.js'
import type { ClientBidAction, ClientMessage, PrivateRoomWaitMinutes } from './messageTypes.js'
import { parseSvaraLobbyMessage, SVARA_LOBBY_MESSAGE_TYPES } from '../games/svara/protocol/svaraLobbyProtocol.js'
import { DOMINO_LOBBY_MESSAGE_TYPES, parseDominoLobbyMessage } from '../games/domino/protocol/dominoLobbyProtocol.js'
import { DOMINO_MATCH_MESSAGE_TYPES, parseDominoMatchMessage } from '../games/domino/protocol/dominoMatchProtocol.js'
import { DOMINO_SPECTATOR_MESSAGE_TYPES, parseDominoSpectatorMessage } from '../games/domino/protocol/dominoSpectatorProtocol.js'
import {
  DEFAULT_HUMAN_TURN_TIMEOUT_MS,
  isHumanTurnTimeoutMs,
} from '../shared/humanTurnTimeoutOptions.js'

const ALLOWED_PRIVATE_ROOM_WAIT_MINUTES: readonly PrivateRoomWaitMinutes[] = [5, 10, 15, 30]
const DEFAULT_PRIVATE_ROOM_WAIT_MINUTES: PrivateRoomWaitMinutes = 15

// Returns the normalized value if `value` is missing (undefined), the exact
// default if `value` is present but invalid signals a parse failure so the
// whole message is rejected — a legacy client omitting the field is fine, but
// a client (or attacker) sending a bogus value is not silently coerced.
function parsePrivateRoomWaitMinutes(value: unknown): PrivateRoomWaitMinutes | null {
  if (value === undefined) {
    return DEFAULT_PRIVATE_ROOM_WAIT_MINUTES
  }

  if (typeof value === 'number' && (ALLOWED_PRIVATE_ROOM_WAIT_MINUTES as readonly number[]).includes(value)) {
    return value as PrivateRoomWaitMinutes
  }

  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function parsePrivateRoomTeam(value: unknown): 'A' | 'B' | null {
  return value === 'A' || value === 'B' ? value : null
}

function parsePrivateRoomSlotIndex(value: unknown): 0 | 1 | null {
  return value === 0 || value === 1 ? value : null
}

function normalizeOptionalDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }

  const trimmed = value.trim()

  if (trimmed.length === 0) {
    return undefined
  }

  return trimmed
}

function normalizeRequiredText(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }

  const trimmed = value.trim()

  if (trimmed.length === 0) {
    return null
  }

  return trimmed
}

function isSupportedStake(value: unknown): value is MatchStake {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    SUPPORTED_MATCH_STAKES.includes(value as MatchStake)
  )
}

// create_private_room намерено допуска всяко положително цяло число тук —
// само формата се проверява. Дали залогът реално е конфигуриран/активен/
// покрит от баланс и ниво се решава от checkPrivateRoomStakeEligibility в
// index.ts, за да може клиентът да получи структуриран error code (напр.
// private_room_stake_unavailable) вместо генеричен "Invalid message payload".
function isPositiveIntegerStake(value: unknown): value is MatchStake {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function isSeat(value: unknown): value is Seat {
  return typeof value === 'string' && SERVER_SEAT_ORDER.includes(value as Seat)
}

function isBidSuit(
  value: unknown,
): value is 'clubs' | 'diamonds' | 'hearts' | 'spades' {
  return (
    value === 'clubs' ||
    value === 'diamonds' ||
    value === 'hearts' ||
    value === 'spades'
  )
}

function normalizeBidAction(value: unknown): ClientBidAction | null {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return null
  }

  if (value.type === 'pass') {
    return { type: 'pass' }
  }

  if (value.type === 'no-trumps') {
    return { type: 'no-trumps' }
  }

  if (value.type === 'all-trumps') {
    return { type: 'all-trumps' }
  }

  if (value.type === 'double') {
    return { type: 'double' }
  }

  if (value.type === 'redouble') {
    return { type: 'redouble' }
  }

  if (value.type === 'suit' && isBidSuit(value.suit)) {
    return {
      type: 'suit',
      suit: value.suit,
    }
  }

  return null
}

function normalizeCutIndex(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return null
  }

  if (value < 0 || value > 31) {
    return null
  }

  return value
}

function normalizeDeclarationKeys(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }

  return value
    .filter((item): item is string => typeof item === 'string')
    .slice(0, 8)
}

function normalizePartnerRatingValue(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return null
  }

  if (value < 1 || value > 6) {
    return null
  }

  return value
}

export function parseClientMessage(rawText: string): ClientMessage | null {
  try {
    const parsed = JSON.parse(rawText) as unknown

    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      return null
    }

    if (SVARA_LOBBY_MESSAGE_TYPES.has(parsed.type)) return parseSvaraLobbyMessage(parsed)
    if (DOMINO_LOBBY_MESSAGE_TYPES.has(parsed.type)) return parseDominoLobbyMessage(parsed)
    if (DOMINO_MATCH_MESSAGE_TYPES.has(parsed.type)) return parseDominoMatchMessage(parsed)
    if (DOMINO_SPECTATOR_MESSAGE_TYPES.has(parsed.type)) return parseDominoSpectatorMessage(parsed)

    if (parsed.type === 'ping') {
      return { type: 'ping' }
    }

    // Гласов чат (Етап 2б) — presence/lease; невалиден формат -> null.
    if (parsed.type === 'voice_presence') {
      return parseVoicePresenceMessage(parsed)
    }

    if (parsed.type === 'create_room') {
      return {
        type: 'create_room',
        displayName: normalizeOptionalDisplayName(parsed.displayName),
      }
    }

    if (parsed.type === 'join_room') {
      const roomId = normalizeRequiredText(parsed.roomId)

      if (roomId === null) {
        return null
      }

      return {
        type: 'join_room',
        roomId,
        displayName: normalizeOptionalDisplayName(parsed.displayName),
      }
    }

    if (
      parsed.type === 'join_matchmaking' ||
      parsed.type === 'enter_matchmaking' ||
      parsed.type === 'find_match'
    ) {
      if (!isSupportedStake(parsed.stake)) {
        return null
      }

      return {
        type: 'join_matchmaking',
        stake: parsed.stake,
        displayName: normalizeOptionalDisplayName(parsed.displayName),
      }
    }

    if (
      parsed.type === 'leave_matchmaking' ||
      parsed.type === 'cancel_matchmaking' ||
      parsed.type === 'stop_matchmaking'
    ) {
      return {
        type: 'leave_matchmaking',
      }
    }

    if (parsed.type === 'join_guest_trial') {
      if (typeof parsed.stake !== 'number' || !Number.isInteger(parsed.stake)) {
        return null
      }

      return {
        type: 'join_guest_trial',
        stake: parsed.stake,
      }
    }

    if (parsed.type === 'request_player_profile') {
      const roomId = normalizeRequiredText(parsed.roomId)

      if (roomId === null) {
        return null
      }

      if (!isSeat(parsed.seat)) {
        return null
      }

      return {
        type: 'request_player_profile',
        roomId,
        seat: parsed.seat,
      }
    }

    if (parsed.type === 'resume_room') {
      const roomId = normalizeRequiredText(parsed.roomId)
      const reconnectToken = normalizeRequiredText(parsed.reconnectToken)

      if (roomId === null || reconnectToken === null) {
        return null
      }

      // silent (§ "SILENT ATTACH") was previously dropped here — the client
      // sent it, the resume_room handler in index.ts and the ClientMessage
      // type both already branched on message.silent === true, but this
      // parser rebuilt the validated message WITHOUT copying the field
      // through, so the handler always saw undefined and replied
      // room_resumed (navigating) instead of room_attached_silent regardless
      // of what the client actually sent — a STATE B silent attach would
      // always fall through to the raw active-room attendance screen.
      return {
        type: 'resume_room',
        roomId,
        reconnectToken,
        silent: parsed.silent === true,
        ...(typeof parsed.reconnectOf === 'string' && parsed.reconnectOf.length > 0 && parsed.reconnectOf.length <= 128
          ? { reconnectOf: parsed.reconnectOf }
          : {}),
        // Етап 0 (диагностика): само цяло число 1..1000; иначе се игнорира.
        ...(typeof parsed.reconnectAttempt === 'number' && Number.isInteger(parsed.reconnectAttempt) && parsed.reconnectAttempt >= 1 && parsed.reconnectAttempt <= 1000
          ? { reconnectAttempt: parsed.reconnectAttempt }
          : {}),
        // Етап 4: само масив от до 32 { connectionId, proof } с ограничена
        // дължина; невалидните записи се пропускат, иначе полето липсва.
        ...(() => {
          if (!Array.isArray(parsed.priorAttempts)) return {}
          const priorAttempts = (parsed.priorAttempts as unknown[])
            .slice(0, 32)
            .filter((item): item is { connectionId: string; proof: string } =>
              typeof item === 'object' && item !== null &&
              typeof (item as { connectionId?: unknown }).connectionId === 'string' &&
              typeof (item as { proof?: unknown }).proof === 'string' &&
              (item as { connectionId: string }).connectionId.length > 0 && (item as { connectionId: string }).connectionId.length <= 128 &&
              (item as { proof: string }).proof.length > 0 && (item as { proof: string }).proof.length <= 64)
            .map((item) => ({ connectionId: item.connectionId, proof: item.proof }))
          return priorAttempts.length > 0 ? { priorAttempts } : {}
        })(),
      }
    }

    if (parsed.type === 'leave_active_room') {
      const roomId = normalizeRequiredText(parsed.roomId)

      if (roomId === null) {
        return null
      }

      return {
        type: 'leave_active_room',
        roomId,
        acceptPenalty: parsed.acceptPenalty === true,
      }
    }

    if (parsed.type === 'submit_bid_action') {
      const roomId = normalizeRequiredText(parsed.roomId)
      const action = normalizeBidAction(parsed.action)

      if (roomId === null || action === null) {
        return null
      }

      return {
        type: 'submit_bid_action',
        roomId,
        action,
      }
    }

    if (parsed.type === 'submit_cut_index') {
      const roomId = normalizeRequiredText(parsed.roomId)
      const cutIndex = normalizeCutIndex(parsed.cutIndex)

      if (roomId === null || cutIndex === null) {
        return null
      }

      return {
        type: 'submit_cut_index',
        roomId,
        cutIndex,
      }
    }

    if (parsed.type === 'submit_play_card') {
      const roomId = normalizeRequiredText(parsed.roomId)
      const cardId = normalizeRequiredText(parsed.cardId)
      const declarationKeys = normalizeDeclarationKeys(parsed.declarationKeys)

      if (roomId === null || cardId === null) {
        return null
      }

      return {
        type: 'submit_play_card',
        roomId,
        cardId,
        declarationKeys,
      }
    }

    if (parsed.type === 'submit_sweep_decision') {
      const roomId = normalizeRequiredText(parsed.roomId)
      const decision = parsed.decision === 'accept' || parsed.decision === 'decline'
        ? parsed.decision
        : null

      if (roomId === null || decision === null) {
        return null
      }

      return {
        type: 'submit_sweep_decision',
        roomId,
        decision,
      }
    }

    if (parsed.type === 'resume_human_control') {
      const roomId = normalizeRequiredText(parsed.roomId)

      if (roomId === null) {
        return null
      }

      return {
        type: 'resume_human_control',
        roomId,
      }
    }

    if (parsed.type === 'submit_partner_rating') {
      const roomId = normalizeRequiredText(parsed.roomId)
      const ratingValue = normalizePartnerRatingValue(parsed.ratingValue)
      // Client correlation id — сървърът само echo-ва тази стойност
      // непроменена обратно в partner_rating_result, не я тълкува. Виж
      // messageTypes.ts::PartnerRatingResultMessage doc коментара за
      // пълния stale-result rationale.
      const requestId = normalizeRequiredText(parsed.requestId)

      if (roomId === null || ratingValue === null || requestId === null) {
        return null
      }

      return {
        type: 'submit_partner_rating',
        roomId,
        ratingValue,
        requestId,
      }
    }

    if (parsed.type === 'request_replay') {
      const roomId = normalizeRequiredText(parsed.roomId)

      if (roomId === null) {
        return null
      }

      return {
        type: 'request_replay',
        roomId,
      }
    }

    if (parsed.type === 'request_leave_match') {
      const roomId = normalizeRequiredText(parsed.roomId)

      if (roomId === null) {
        return null
      }

      return {
        type: 'request_leave_match',
        roomId,
      }
    }

    if (parsed.type === 'send_emoji_reaction') {
      const roomId = normalizeRequiredText(parsed.roomId)
      const emojiId = normalizeRequiredText(parsed.emojiId)

      if (roomId === null || emojiId === null) {
        return null
      }

      if (!/^(?:0[1-9]|1[0-9]|2[0-4])$/.test(emojiId)) {
        return null
      }

      return {
        type: 'send_emoji_reaction',
        roomId,
        emojiId,
      }
    }

    if (parsed.type === 'send_phrase_reaction') {
      const roomId = normalizeRequiredText(parsed.roomId)
      const phraseId = normalizeRequiredText(parsed.phraseId)

      if (roomId === null || phraseId === null) {
        return null
      }

      if (!/^phrase_(?:0[1-9]|1[0-9]|2[0-4])$/.test(phraseId)) {
        return null
      }

      return {
        type: 'send_phrase_reaction',
        roomId,
        phraseId,
      }
    }

    if (parsed.type === 'send_table_gift') {
      // Root cause fix: send_table_gift липсваше тук изцяло — TypeScript
      // ClientMessage union-ът вече го знаеше (index.ts компилираше чисто),
      // но runtime parser-ът (тоя whitelist) никога не беше обновен при
      // Stage 2 имплементацията. Резултат: parseClientMessage връщаше null
      // за ВСЯКО send_table_gift съобщение → index.ts пращаше generic
      // {type:'error', message:'Invalid message payload.'} → клиентският
      // table_gift_send_result listener никога не се задейства →
      // tableGiftModal.submittingGiftItemId остава завинаги non-null (UI
      // заклещен в disabled/"not-allowed" състояние). Важи еднакво за
      // human И bot recipient — заявката никога не стигаше до
      // resolveTableGiftParticipants/sendGiftItem изобщо.
      const roomId = normalizeRequiredText(parsed.roomId)
      const recipientProfileId = normalizeRequiredText(parsed.recipientProfileId)
      const giftItemId = normalizeRequiredText(parsed.giftItemId)
      const requestId = normalizeRequiredText(parsed.requestId)

      if (roomId === null || recipientProfileId === null || giftItemId === null || requestId === null) {
        return null
      }

      return {
        type: 'send_table_gift',
        roomId,
        recipientProfileId,
        giftItemId,
        requestId,
      }
    }

    if (parsed.type === 'request_private_rooms_list') {
      return { type: 'request_private_rooms_list' }
    }

    if (parsed.type === 'request_ludo_rooms_list') return { type: 'request_ludo_rooms_list' }
    if (parsed.type === 'request_ludo_games_list') return { type: 'request_ludo_games_list' }

    if (parsed.type === 'create_ludo_room') {
      if (!isPositiveIntegerStake(parsed.stake)) return null
      if (parsed.playerCount !== 2 && parsed.playerCount !== 4) return null
      if (parsed.locked !== undefined && typeof parsed.locked !== 'boolean') return null
      // Етап 3Б: само 5/10/15/30; липса → без срок; друга стойност → отказ (без тихо коригиране).
      const wait = parseTableWaitMinutes(parsed.waitMinutes)
      if (wait === null) return null
      // Етап 3В: само 15/20/30; липса → 15 s (прилага се от сървъра); друга стойност → отказ.
      const turn = parseTableTurnSeconds(parsed.turnSeconds)
      if (turn === null) return null
      // Етап 7: гласов чат — само boolean; правото (VIP/режим/лимит) решава voiceChatService.
      if (parsed.voiceEnabled !== undefined && typeof parsed.voiceEnabled !== 'boolean') return null
      return {
        type: 'create_ludo_room',
        stake: parsed.stake,
        playerCount: parsed.playerCount,
        manualStart: parsed.manualStart === true,
        ...(parsed.locked === true ? { locked: true as const } : {}),
        ...(wait.minutes !== undefined ? { waitMinutes: wait.minutes } : {}),
        ...(turn.seconds !== undefined ? { turnSeconds: turn.seconds } : {}),
        ...(parsed.voiceEnabled === true ? { voiceEnabled: true as const } : {}),
      }
    }

    if (parsed.type === 'join_ludo_room') {
      const ludoRoomId = normalizeRequiredText(parsed.ludoRoomId)
      return ludoRoomId === null ? null : { type: 'join_ludo_room', ludoRoomId }
    }

    if (parsed.type === 'leave_ludo_room') return { type: 'leave_ludo_room' }
    if (parsed.type === 'start_ludo_room') return { type: 'start_ludo_room' }

    if (parsed.type === 'ludo_game_state_request') return { type: 'ludo_game_state_request' }
    if (parsed.type === 'ludo_match_status_request') {
      const matchId = normalizeRequiredText(parsed.matchId)
      return matchId === null || matchId.length > 128 ? null : { type: 'ludo_match_status_request', matchId }
    }
    if (parsed.type === 'leave_ludo_match') {
      const matchId = normalizeRequiredText(parsed.matchId)
      if (matchId === null) return null
      // Диагностичен източник (net-recovery 1А-1): ключът се добавя само ако клиентът го е пратил;
      // стар клиент → точно предишният резултат. Непозната стойност → 'invalid' (никога не се отхвърля съобщението).
      return parsed.source === undefined
        ? { type: 'leave_ludo_match', matchId }
        : { type: 'leave_ludo_match', matchId, source: normalizeLudoLeaveSource(parsed.source) }
    }

    if (parsed.type === 'ludo_roll_request') {
      const matchId = normalizeRequiredText(parsed.matchId)
      if (matchId === null || typeof parsed.expectedRevision !== 'number' || !Number.isSafeInteger(parsed.expectedRevision) || parsed.expectedRevision < 0) return null
      return { type: 'ludo_roll_request', matchId, expectedRevision: parsed.expectedRevision }
    }

    if (parsed.type === 'ludo_move_request') {
      const matchId = normalizeRequiredText(parsed.matchId)
      if (matchId === null || typeof parsed.expectedRevision !== 'number' || !Number.isSafeInteger(parsed.expectedRevision) || parsed.expectedRevision < 0) return null
      if (parsed.slot !== 0 && parsed.slot !== 1 && parsed.slot !== 2 && parsed.slot !== 3) return null
      return { type: 'ludo_move_request', matchId, expectedRevision: parsed.expectedRevision, slot: parsed.slot }
    }

    if (parsed.type === 'ludo_reclaim_request') {
      const matchId = normalizeRequiredText(parsed.matchId)
      if (matchId === null || typeof parsed.expectedRevision !== 'number' || !Number.isSafeInteger(parsed.expectedRevision) || parsed.expectedRevision < 0) return null
      return { type: 'ludo_reclaim_request', matchId, expectedRevision: parsed.expectedRevision }
    }

    if (parsed.type === 'send_ludo_gift') {
      // Mirror на send_table_gift parsing по-горе — виж root-cause коментара
      // там за защо тоя whitelist ред е задължителен (TS union само по себе
      // си НЕ прави runtime parser-а permissive).
      const matchId = normalizeRequiredText(parsed.matchId)
      const recipientProfileId = normalizeRequiredText(parsed.recipientProfileId)
      const giftItemId = normalizeRequiredText(parsed.giftItemId)
      const requestId = normalizeRequiredText(parsed.requestId)

      if (matchId === null || recipientProfileId === null || giftItemId === null || requestId === null) {
        return null
      }

      return {
        type: 'send_ludo_gift',
        matchId,
        recipientProfileId,
        giftItemId,
        requestId,
      }
    }

    if (parsed.type === 'send_ludo_emoji_reaction') {
      const matchId = normalizeRequiredText(parsed.matchId)
      const emojiId = normalizeRequiredText(parsed.emojiId)
      if (matchId === null || emojiId === null) return null
      // Същият catalog range като send_emoji_reaction (Belot) по-горе — "01"
      // до "24", виж animatedEmojiAssets.ts::ANIMATED_EMOJI_COUNT (клиентски
      // shared source, недостъпен тук server-side, затова идентичният regex
      // patterned е copy-нат explicit, не import-нат cross-runtime).
      if (!/^(?:0[1-9]|1[0-9]|2[0-4])$/.test(emojiId)) return null
      return { type: 'send_ludo_emoji_reaction', matchId, emojiId }
    }

    if (parsed.type === 'send_ludo_phrase_reaction') {
      const matchId = normalizeRequiredText(parsed.matchId)
      const phraseId = normalizeRequiredText(parsed.phraseId)
      if (matchId === null || phraseId === null) return null
      // Само id от фиксирания каталог (ludoPhraseReactions.ts, 14 фрази) —
      // произволен текст никога не минава през този механизъм.
      if (!/^ludo_phrase_(?:0[1-9]|1[0-4])$/.test(phraseId)) return null
      return { type: 'send_ludo_phrase_reaction', matchId, phraseId }
    }

    // Spectator mode ("Гледай", Ludo Spectator Mode Phase 1) — same matchId
    // validation style като leave_ludo_match по-горе (единствено поле, no
    // extra numeric/enum fields).
    if (parsed.type === 'watch_ludo_match') {
      const matchId = normalizeRequiredText(parsed.matchId)
      return matchId === null ? null : { type: 'watch_ludo_match', matchId }
    }

    if (parsed.type === 'unwatch_ludo_match') {
      const matchId = normalizeRequiredText(parsed.matchId)
      return matchId === null ? null : { type: 'unwatch_ludo_match', matchId }
    }

    // Belot Spectator Mode ("Гледай", Phase 2A) — mirror на watch_ludo_match
    // validation стила (единствено задължително текстово поле).
    if (parsed.type === 'watch_belot_room') {
      const roomId = normalizeRequiredText(parsed.roomId)
      return roomId === null ? null : { type: 'watch_belot_room', roomId }
    }

    if (parsed.type === 'unwatch_belot_room') {
      const roomId = normalizeRequiredText(parsed.roomId)
      return roomId === null ? null : { type: 'unwatch_belot_room', roomId }
    }

    if (parsed.type === 'subscribe_tournament_matches') {
      const tournamentId = normalizeRequiredText(parsed.tournamentId)
      const token = normalizeRequiredText(parsed.token)
      return tournamentId === null || token === null
        ? null
        : { type: 'subscribe_tournament_matches', tournamentId, token }
    }

    if (parsed.type === 'unsubscribe_tournament_matches') {
      const tournamentId = normalizeRequiredText(parsed.tournamentId)
      return tournamentId === null ? null : { type: 'unsubscribe_tournament_matches', tournamentId }
    }

    if (parsed.type === 'kick_from_ludo_room') {
      const profileId = normalizeRequiredText(parsed.profileId)
      return profileId === null ? null : { type: 'kick_from_ludo_room', profileId }
    }

    if (parsed.type === 'request_private_games_list') {
      return { type: 'request_private_games_list' }
    }

    if (parsed.type === 'create_private_room') {
      if (!isPositiveIntegerStake(parsed.stake)) {
        return null
      }

      const waitMinutes = parsePrivateRoomWaitMinutes(parsed.waitMinutes)
      if (waitMinutes === null) {
        return null
      }

      // Същата семантика като waitMinutes: липсващо поле (legacy клиент) =
      // стандартът, невалидна стойност = отхвърляне на цялото съобщение.
      const humanTurnTimeoutMs =
        parsed.humanTurnTimeoutMs === undefined
          ? DEFAULT_HUMAN_TURN_TIMEOUT_MS
          : isHumanTurnTimeoutMs(parsed.humanTurnTimeoutMs)
            ? parsed.humanTurnTimeoutMs
            : null
      if (humanTurnTimeoutMs === null) {
        return null
      }

      return {
        type: 'create_private_room',
        stake: parsed.stake,
        isLocked: parsed.isLocked === true,
        waitMinutes,
        manualStart: parsed.manualStart === true,
        humanTurnTimeoutMs,
        invitePartner: parsed.invitePartner === true,
        voiceEnabled: parsed.voiceEnabled === true,
        displayName: normalizeOptionalDisplayName(parsed.displayName),
      }
    }

    if (parsed.type === 'join_private_room') {
      const privateRoomId = normalizeRequiredText(parsed.privateRoomId)
      const team = parsePrivateRoomTeam(parsed.team)
      const slotIndex = parsePrivateRoomSlotIndex(parsed.slotIndex)

      if (privateRoomId === null || team === null || slotIndex === null) {
        return null
      }

      return {
        type: 'join_private_room',
        privateRoomId,
        team,
        slotIndex,
        displayName: normalizeOptionalDisplayName(parsed.displayName),
      }
    }

    if (parsed.type === 'leave_private_room') {
      return { type: 'leave_private_room' }
    }

    if (parsed.type === 'invite_to_private_room') {
      if (!Array.isArray(parsed.toProfiles)) return null
      const toProfiles: Array<{ profileId: string; displayName: string }> = []
      for (const item of parsed.toProfiles) {
        const profileId = normalizeRequiredText(item?.profileId)
        const displayName = normalizeRequiredText(item?.displayName)
        if (profileId === null || displayName === null) return null
        toProfiles.push({ profileId, displayName })
      }
      if (toProfiles.length === 0) return null
      return { type: 'invite_to_private_room', toProfiles }
    }

    if (parsed.type === 'cancel_private_room_invite') {
      const inviteId = normalizeRequiredText(parsed.inviteId)
      if (inviteId === null) return null
      return { type: 'cancel_private_room_invite', inviteId }
    }

    if (parsed.type === 'invite_private_room_partner') {
      const toProfileId = normalizeRequiredText(parsed.toProfileId)
      if (toProfileId === null) return null
      return { type: 'invite_private_room_partner', toProfileId }
    }

    if (parsed.type === 'cancel_private_room_partner_invite') {
      return { type: 'cancel_private_room_partner_invite' }
    }

    if (parsed.type === 'release_private_room_partner_seat') {
      return { type: 'release_private_room_partner_seat' }
    }

    if (parsed.type === 'dismiss_private_room_partner_notice') {
      return { type: 'dismiss_private_room_partner_notice' }
    }

    if (parsed.type === 'add_bot_to_private_room_team') {
      const team = parsePrivateRoomTeam(parsed.team)
      if (team === null) return null
      return { type: 'add_bot_to_private_room_team', team }
    }

    if (parsed.type === 'remove_bot_from_private_room_team') {
      const team = parsePrivateRoomTeam(parsed.team)
      if (team === null) return null
      return { type: 'remove_bot_from_private_room_team', team }
    }

    if (parsed.type === 'start_private_room') {
      return { type: 'start_private_room' }
    }

    if (parsed.type === 'kick_from_private_room') {
      const team = parsePrivateRoomTeam(parsed.team)
      const slotIndex = parsePrivateRoomSlotIndex(parsed.slotIndex)
      if (team === null || slotIndex === null) return null
      return { type: 'kick_from_private_room', team, slotIndex }
    }

    if (parsed.type === 'tournament_semifinal_result_acknowledge') {
      const tournamentId = normalizeRequiredText(parsed.tournamentId)
      const semifinalMatchId = normalizeRequiredText(parsed.semifinalMatchId)
      if (tournamentId === null || semifinalMatchId === null) return null
      return { type: 'tournament_semifinal_result_acknowledge', tournamentId, semifinalMatchId }
    }

    if (parsed.type === 'subscribe_private_room_chat') {
      const privateRoomId = normalizeRequiredText(parsed.privateRoomId)
      if (privateRoomId === null) return null
      return { type: 'subscribe_private_room_chat', privateRoomId }
    }

    if (parsed.type === 'unsubscribe_private_room_chat') {
      const privateRoomId = normalizeRequiredText(parsed.privateRoomId)
      if (privateRoomId === null) return null
      return { type: 'unsubscribe_private_room_chat', privateRoomId }
    }

    if (parsed.type === 'send_private_room_chat_message') {
      // Само структурна проверка — семантичната валидация (дължина,
      // забранени символи, членство, rate limit) е в index.ts, за да върне
      // конкретен `private_room_chat_error.code` + requestId.
      const privateRoomId = normalizeRequiredText(parsed.privateRoomId)
      if (privateRoomId === null || typeof parsed.body !== 'string') return null

      const requestId = typeof parsed.requestId === 'string' && parsed.requestId.trim() !== ''
        ? parsed.requestId.trim().slice(0, 100)
        : undefined

      return {
        type: 'send_private_room_chat_message',
        privateRoomId,
        body: parsed.body,
        ...(requestId !== undefined ? { requestId } : {}),
      }
    }

    // Общ чат на чакалните (Етап 1) — само структурна проверка; членството,
    // mute, валидацията на текста и лимитите са в tableChatService.ts.
    if (
      parsed.type === 'subscribe_table_chat' ||
      parsed.type === 'unsubscribe_table_chat' ||
      parsed.type === 'send_table_chat_message'
    ) {
      const gameId = isGameTableGameId(parsed.gameId) ? parsed.gameId : null
      const tableId = normalizeRequiredText(parsed.tableId)
      if (gameId === null || tableId === null || tableId.length > GAME_TABLE_ID_MAX_LENGTH) return null
      if (parsed.type !== 'send_table_chat_message') return { type: parsed.type, gameId, tableId }
      if (typeof parsed.body !== 'string') return null
      const requestId = typeof parsed.requestId === 'string' && parsed.requestId.trim() !== ''
        ? parsed.requestId.trim().slice(0, 100)
        : undefined
      return {
        type: 'send_table_chat_message',
        gameId,
        tableId,
        body: parsed.body,
        ...(requestId !== undefined ? { requestId } : {}),
      }
    }

    // Общи покани за заключени маси (Етап 3А) — само структурна проверка;
    // членството, приятелството, достъпът и правото са в tableInviteService.ts.
    if (parsed.type === 'invite_to_table' || parsed.type === 'cancel_table_invite' || parsed.type === 'respond_table_invite') {
      const gameId = isGameTableGameId(parsed.gameId) ? parsed.gameId : null
      if (gameId === null) return null
      if (parsed.type === 'invite_to_table') {
        const tableId = normalizeRequiredText(parsed.tableId)
        if (tableId === null || tableId.length > GAME_TABLE_ID_MAX_LENGTH) return null
        if (!Array.isArray(parsed.toProfileIds) || parsed.toProfileIds.length === 0 || parsed.toProfileIds.length > TABLE_INVITE_MAX_TARGETS) return null
        const toProfileIds: string[] = []
        for (const value of parsed.toProfileIds) {
          const profileId = normalizeRequiredText(value)
          if (profileId === null || profileId.length > GAME_TABLE_ID_MAX_LENGTH) return null
          if (!toProfileIds.includes(profileId)) toProfileIds.push(profileId)
        }
        return { type: 'invite_to_table', gameId, tableId, toProfileIds }
      }
      const inviteId = normalizeRequiredText(parsed.inviteId)
      if (inviteId === null || inviteId.length > GAME_TABLE_ID_MAX_LENGTH) return null
      if (parsed.type === 'cancel_table_invite') return { type: 'cancel_table_invite', gameId, inviteId }
      if (typeof parsed.accept !== 'boolean') return null
      return { type: 'respond_table_invite', gameId, inviteId, accept: parsed.accept }
    }

    if (parsed.type === 'request_table_invite_state') {
      const gameId = isGameTableGameId(parsed.gameId) ? parsed.gameId : null
      if (gameId === null) return null
      return { type: 'request_table_invite_state', gameId }
    }

    if (parsed.type === 'subscribe_lobby_chat') {
      return { type: 'subscribe_lobby_chat' }
    }

    if (parsed.type === 'unsubscribe_lobby_chat') {
      return { type: 'unsubscribe_lobby_chat' }
    }

    if (parsed.type === 'send_lobby_chat_message') {
      // Само структурна проверка (тип на полето) — семантичните правила
      // (дължина в Unicode code points, забранени символи, rate limit)
      // се прилагат в index.ts, за да могат да върнат конкретен
      // `lobby_chat_error.code` + requestId, а не generic parse failure.
      if (typeof parsed.body !== 'string') {
        return null
      }

      const requestId = typeof parsed.requestId === 'string' && parsed.requestId.trim() !== ''
        ? parsed.requestId.trim().slice(0, 100)
        : undefined

      return {
        type: 'send_lobby_chat_message',
        body: parsed.body,
        ...(requestId !== undefined ? { requestId } : {}),
      }
    }

    if (parsed.type === 'subscribe_topic_messages') {
      const topicId = normalizeRequiredText(parsed.topicId)
      if (topicId === null) return null

      // afterSeq е ЗАДЪЛЖИТЕЛЕН gap-closing cursor (Етап 2 брифа т.1) — 0 е
      // валиден baseline за тема без позната история, но полето трябва да
      // присъства структурно (не undefined), за да не се "изплъзне" случайно
      // subscribe без cursor покрай бъдещ refactor на клиента.
      if (typeof parsed.afterSeq !== 'number' || !Number.isInteger(parsed.afterSeq) || parsed.afterSeq < 0) {
        return null
      }

      return {
        type: 'subscribe_topic_messages',
        topicId,
        afterSeq: parsed.afterSeq,
      }
    }

    if (parsed.type === 'unsubscribe_topic_messages') {
      const topicId = normalizeRequiredText(parsed.topicId)
      if (topicId === null) return null
      return { type: 'unsubscribe_topic_messages', topicId }
    }

    if (parsed.type === 'send_topic_message') {
      // Само структурна проверка (тип на полетата) — семантичните правила
      // (VIP, topic status, дължина, rate limit) са в index.ts, за да могат
      // да върнат конкретен `topic_message_error.code` + requestId.
      const topicId = normalizeRequiredText(parsed.topicId)
      if (topicId === null || typeof parsed.body !== 'string') return null

      // requestId е ЗАДЪЛЖИТЕЛЕН тук (за разлика от send_lobby_chat_message)
      // — единствен ack-correlation механизъм за draft clearing/pending state
      // (Етап 2 брифа т.7); липсващ/празен requestId е structural failure,
      // не се подразбира default.
      const requestId = normalizeRequiredText(parsed.requestId)
      if (requestId === null) return null

      // imageDataUrl е опционален — само тип-проверка (string), decode/
      // validate/process pipeline-ът (imageAttachments.ts) е в index.ts,
      // симетрично на принципа "структура тук, семантика там" по-горе.
      const imageDataUrl = typeof parsed.imageDataUrl === 'string' ? parsed.imageDataUrl : undefined

      return {
        type: 'send_topic_message',
        topicId,
        body: parsed.body,
        requestId: requestId.slice(0, 100),
        ...(imageDataUrl !== undefined ? { imageDataUrl } : {}),
      }
    }

    if (parsed.type === 'send_topic_reply') {
      // Само структурна проверка — семантика (VIP, parent exists/root-only,
      // topic status, дължина, rate limit) е в index.ts (виж send_topic_message
      // коментара по-горе за същия принцип).
      const topicId = normalizeRequiredText(parsed.topicId)
      const parentMessageId = normalizeRequiredText(parsed.parentMessageId)
      if (topicId === null || parentMessageId === null || typeof parsed.body !== 'string') return null

      const requestId = normalizeRequiredText(parsed.requestId)
      if (requestId === null) return null

      const imageDataUrl = typeof parsed.imageDataUrl === 'string' ? parsed.imageDataUrl : undefined

      return {
        type: 'send_topic_reply',
        topicId,
        parentMessageId,
        body: parsed.body,
        requestId: requestId.slice(0, 100),
        ...(imageDataUrl !== undefined ? { imageDataUrl } : {}),
      }
    }

    if (parsed.type === 'toggle_topic_message_like') {
      const messageId = normalizeRequiredText(parsed.messageId)
      if (messageId === null) return null

      const requestId = normalizeRequiredText(parsed.requestId)
      if (requestId === null) return null

      return {
        type: 'toggle_topic_message_like',
        messageId,
        requestId: requestId.slice(0, 100),
      }
    }

    if (parsed.type === 'create_topic') {
      // Само структурна проверка — семантичните правила (title validation,
      // VIP, rate limit, duplicate) са в index.ts, mirror на send_topic_message.
      if (typeof parsed.title !== 'string') return null

      const requestId = normalizeRequiredText(parsed.requestId)
      if (requestId === null) return null

      return {
        type: 'create_topic',
        title: parsed.title,
        requestId: requestId.slice(0, 100),
      }
    }

    if (parsed.type === 'subscribe_topics_directory') {
      return { type: 'subscribe_topics_directory' }
    }

    if (parsed.type === 'unsubscribe_topics_directory') {
      return { type: 'unsubscribe_topics_directory' }
    }

    if (parsed.type === 'respond_private_room_invite') {
      const inviteId = normalizeRequiredText(parsed.inviteId)

      if (inviteId === null) {
        return null
      }

      return {
        type: 'respond_private_room_invite',
        inviteId,
        accept: parsed.accept === true,
      }
    }

    if (parsed.type === 'resolve_tournament_start_warning') {
      const warningId = normalizeRequiredText(parsed.warningId)

      if (warningId === null) {
        return null
      }

      if (parsed.decision !== 'continue' && parsed.decision !== 'cancel') {
        return null
      }

      return {
        type: 'resolve_tournament_start_warning',
        warningId,
        decision: parsed.decision,
      }
    }

    if (parsed.type === 'subscribe_ad_campaign_management') {
      return { type: 'subscribe_ad_campaign_management' }
    }

    if (parsed.type === 'unsubscribe_ad_campaign_management') {
      return { type: 'unsubscribe_ad_campaign_management' }
    }

    if (parsed.type === 'request_pending_ad_campaigns') {
      return { type: 'request_pending_ad_campaigns' }
    }

    if (parsed.type === 'request_shop_banner_offers') {
      return { type: 'request_shop_banner_offers' }
    }

    if (parsed.type === 'ack_mute_end_notice') {
      const noticeId = normalizeRequiredText(parsed.noticeId)
      return noticeId === null ? null : { type: 'ack_mute_end_notice', noticeId }
    }

    if (parsed.type === 'ad_campaign_mark_shown') {
      const dispatchId = normalizeRequiredText(parsed.dispatchId)
      if (dispatchId === null) return null
      return { type: 'ad_campaign_mark_shown', dispatchId }
    }

    if (parsed.type === 'ad_campaign_dismiss') {
      const dispatchId = normalizeRequiredText(parsed.dispatchId)
      if (dispatchId === null) return null
      return { type: 'ad_campaign_dismiss', dispatchId }
    }

    if (parsed.type === 'ad_campaign_click') {
      const dispatchId = normalizeRequiredText(parsed.dispatchId)
      if (dispatchId === null) return null
      return { type: 'ad_campaign_click', dispatchId }
    }

    // Фаза 6 (Белот) / Фаза 7 (Ludo разширение) — виж messageTypes.ts::
    // ClientMessage::request_campaign_match_credit doc коментара.
    // КРИТИЧНА поправка: тоя case липсваше тук от самото въвеждане на
    // съобщението във Фаза 6 — всяко такова съобщение, изпратено от
    // реален клиент, се отхвърляше тихо от parseClientMessage (return null
    // по-долу, преди да стигне index.ts's handler), значи цялата "спечелени
    // тематични единици" функционалност никога не е работила end-to-end
    // през реален WebSocket round-trip, независимо че handler/store кодът
    // е бил коректен — виж checkCampaignMatchCreditWebSocketAuthorization.ts
    // за real-server regression теста, който го откри.
    //
    // matchEndedAt е ЗАДЪЛЖИТЕЛЕН само логически за gameKind:'belot'
    // (index.ts handler-ът сам проверява Number.isFinite и връща null
    // credit при липса/невалидна стойност, не хвърля) — тук validate-ваме
    // само ФОРМАТА: undefined е валиден passthrough (Ludo случая), present-
    // но-невалидно отхвърля ЦЯЛОТО съобщение (established pattern, виж
    // humanTurnTimeoutMs по-горе).
    if (parsed.type === 'request_campaign_match_credit') {
      const gameKind = parsed.gameKind === 'belot' || parsed.gameKind === 'ludo' || parsed.gameKind === 'svara' || parsed.gameKind === 'domino' ? parsed.gameKind : null
      const roomId = normalizeRequiredText(parsed.roomId)
      const matchEndedAt =
        parsed.matchEndedAt === undefined
          ? undefined
          : typeof parsed.matchEndedAt === 'number' && Number.isFinite(parsed.matchEndedAt)
            ? parsed.matchEndedAt
            : null

      if (gameKind === null || roomId === null || matchEndedAt === null) {
        return null
      }

      return {
        type: 'request_campaign_match_credit',
        gameKind,
        roomId,
        matchEndedAt,
      }
    }

    return null
  } catch {
    return null
  }
}

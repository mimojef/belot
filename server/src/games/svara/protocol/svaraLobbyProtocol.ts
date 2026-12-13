import type { SvaraEntryPercent, SvaraStartMode } from '../engine/svaraMatch.js'
import type { SvaraParticipantCommand } from '../runtime/svaraMatchRuntime.js'
import type { SvaraDeadlineKind } from '../runtime/svaraDeadlines.js'
import type { SvaraMatchSnapshotMessage, SvaraPublicTable, SvaraSpectatorSnapshotMessage } from './svaraSnapshotProtocol.js'
import { isSvaraEntryFeeShape, SVARA_TEST_ENTRY_PERCENT } from '../svaraTableCreationOptions.js'
import { parseTableWaitMinutes, type TableWaitMinutes } from '../../../tables/tableWaitTimeout.js'
import { parseTableTurnSeconds, type TableTurnSeconds } from '../../../tables/tableTurnTime.js'
export type { SvaraPublicTable } from './svaraSnapshotProtocol.js'

export type SvaraLobbyClientMessage =
  | SvaraGameplayClientMessage
  /** Пълен списък с маси (страницата на „Свара“): отговор веднага + при всяка публична промяна; връзката излиза от режима „брояч“. */
  | { type: 'request_svara_tables_list' }
  /**
   * Етап 6Б6Б: само броячът на чакащите маси (значката в основното лоби).
   * Връзката излиза от режима „пълен списък“ (ако е била в него) и получава
   * текущия брой веднага, после само при промяна. Идемпотентно. Стар сървър
   * не го познава — клиентът го праща само ако connected.svaraWaitingTablesCount.
   */
  | { type: 'subscribe_svara_waiting_tables_count' }
  /**
   * locked (Етап 3А) — заключена маса: сяда само създателят и приелите покана.
   * waitMinutes (Етап 3Б) — време за изчакване 5/10/15/30 мин; липсва → без срок (досегашното поведение).
   * turnSeconds (Етап 3В) — време за действие при ход 15/20/30 s; липсва → 15 s (досегашното поведение).
   * voiceEnabled (Етап 6) — VIP гласов чат (общият voiceChatService); липсва → без глас.
   */
  | { type: 'create_svara_table'; requestId: string; capacity: 2 | 3 | 4; entryFee: number; entryPercent: SvaraEntryPercent; startMode: SvaraStartMode; locked?: true; waitMinutes?: TableWaitMinutes; turnSeconds?: TableTurnSeconds; voiceEnabled?: true }
  /** seat — избраното свободно място (0..capacity-1); без него — първото свободно. */
  | { type: 'join_svara_table'; matchId: string; requestId: string; seat?: number }
  | { type: 'leave_svara_table' | 'start_svara_table'; matchId: string; requestId: string }
  /**
   * Отстраняване на играч от чакаща маса с РЪЧЕН старт — само създателят, само преди старта.
   * Забраната за повторно сядане важи за тази маса до закриването ѝ (в паметта на lobby-то).
   */
  | { type: 'remove_svara_table_player'; matchId: string; requestId: string; targetProfileId: string }
  | { type: 'request_svara_table_state'; matchId: string }
  /** Наблюдение („Гледай“): достъп до „Свара“; заключена маса — само с право за сядане (проверка в lobby-то). Начало/край на абонамента за започнал мач. */
  | { type: 'watch_svara_table' | 'unwatch_svara_table'; matchId: string; requestId: string }
  // ВРЕМЕННО — тестови ботове (docs/svara-test-bots-local.md). Сървърът проверява флаг, роля admin и създател.
  | { type: 'fill_svara_table_with_bots'; matchId: string; requestId: string }
  /**
   * Подарък в играта (като „Не се сърди човече“): само участник в течащия мач
   * към друг участник; плащането е общото giftItemStore.sendGiftItem
   * (context 'svara'). requestId — ключ за идемпотентност (двойно натискане).
   */
  | { type: 'send_svara_gift'; matchId: string; recipientProfileId: string; giftItemId: string; requestId: string }

/** Активен подарък върху аватара на получателя (60 s) — само публични полета. */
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

export type SvaraGameplayClientMessage = {
  type: 'submit_svara_command'
  matchId: string
  commandId: string
  expectedRevision: number
  /**
   * Етап 4 (само мачове по новите правила): идентичността на възможността, за която е командата (от
   * `you.commandContext`). Сървърът я ползва само за закъсняла команда с остаряла ревизия (решение 6);
   * иначе се игнорира. Липсва → досегашното поведение.
   */
  context?: { roundId: string; actionVersion: number }
  command: Extract<SvaraParticipantCommand, { type: 'look' | 'act' | 'svara-join' | 'svara-decline' | 'request-return' | 'exit' | 'reveal-cards' | 'hide-cards' }>
}

export type SvaraLobbyErrorCode =
  | 'feature_disabled' | 'unauthenticated' | 'forbidden_role'
  | 'invalid_input' | 'match_not_found' | 'already_seated' | 'table_full'
  | 'not_a_participant' | 'not_allowed' | 'wrong_phase' | 'command_id_conflict'
  | 'other_game_commitment' | 'svara_commitment' | 'server_unavailable'
  | 'stale_action' | 'invalid_action' | 'not_your_turn' | 'insufficient_chips' | 'look_required'
  | 'player_absent' | 'dealing_in_progress'
  // Етап 4 (новите правила): играчът е заместен от бот (трябва „Върни се“) / двусекундната пауза след напускане.
  | 'player_bot_controlled' | 'match_paused'
  // Етап 3В.2 (платена „Свара“, изключена по подразбиране)
  | 'insufficient_coins' | 'paid_unavailable'
  // Недостатъчен баланс за входа: собственият (създаване/сядане/освободено място)
  // и уведомленията към останалите при освобождаване/закриване преди старта.
  | 'insufficient_entry_balance' | 'seat_released_insufficient_balance' | 'table_closed_insufficient_balance'
  // Избраното място вече е заето (едновременни заявки — печели първата).
  | 'seat_taken'
  // Етап 3А: заключена маса — нужна е приета покана.
  | 'table_locked'
  // Етап 6: гласова маса не може да бъде резервирана (режим, VIP, лимит) — масата не е създадена.
  | 'voice_unavailable'
  // Етап 3Б: времето за изчакване на масата изтече (масата е закрита).
  | 'table_expired'
  // Наблюдение („Гледай“) — VIP функция: без активен VIP наблюдението се отказва.
  | 'vip_required'
  // Отстранен от създателя на тази маса — не може да седне отново, докато масата съществува.
  | 'removed_from_table'

/** Приключил мач за раздела „Приключили“ — без карти и вътрешно състояние. */
export type SvaraFinishedMatch = {
  matchId: string
  capacity: 2 | 3 | 4
  entryFee: number
  winnerId: string | null
  /** Епоха (ms). */
  finishedAt: number
  players: Array<{ playerId: string; displayName?: string | null; avatarUrl?: string | null; isBot?: boolean }>
}

export type SvaraLobbyServerMessage =
  | { type: 'svara_match_timing'; matchId: string; revision: number; serverNow: number;
      deadlines: Array<{ kind: SvaraDeadlineKind; deadlineAt: number; remainingMs: number; playerId: string | null }> }
  | { type: 'svara_command_result'; matchId: string; commandId: string; status: 'applied' | 'duplicate'; revision: number; phase: SvaraPublicTable['phase'] }
  | { type: 'svara_command_error'; code: SvaraLobbyErrorCode; message: string; commandId?: string }
  /** finished — раздел „Приключили“ (последните завършени мачове, само публични полета). */
  | { type: 'svara_tables_list'; tables: SvaraPublicTable[]; finished?: SvaraFinishedMatch[] }
  /**
   * voiceSpeak (Етап 6) — само към участник с право на глас на маса с глас:
   * сървърното решение за говорене преди включване (както voiceSpeak в Белот).
   */
  | { type: 'svara_table_updated'; table: SvaraPublicTable; requestId?: string; voiceSpeak?: { canSpeak: boolean; blockedReason: 'vip_required' | 'muted' | null; mutedUntil: string | null } | null }
  | { type: 'svara_table_left'; matchId: string; requestId?: string }
  /**
   * Само към отстранения играч: създателят го е отстранил от чакащата маса.
   * Праща се преди обичайното svara_table_left (което го връща в списъка) — клиентът
   * показва еднократно известие. Стар клиент го игнорира и излиза с svara_table_left.
   */
  | { type: 'svara_table_removed'; matchId: string }
  /**
   * Етап 6Б6Б: броят чакащи маси (фаза „lobby“) — същото като броя на масите
   * във фаза „lobby“ в svara_tables_list (общ за всички с достъп). Само към
   * връзките в режим „брояч“: при абониране и при промяна на броя.
   */
  | { type: 'svara_waiting_tables_count'; count: number }
  | { type: 'svara_lobby_error'; code: SvaraLobbyErrorCode; message: string; requestId?: string }
  /**
   * Еднократно събитие: playerId успешно погледна СОБСТВЕНИТЕ си карти с „Виж“
   * (не автоматично разкриване). Праща се на всички на масата веднага след
   * snapshot-а със същата revision; без карти/бройки, не се пази и не се
   * повтаря при reconnect.
   */
  | { type: 'svara_player_looked'; matchId: string; playerId: string; revision: number }
  /**
   * Нивото/рангът от приключил мач са записани. Само към участници, които не
   * получават финалното svara_table_updated (напуснали преди края, или запис
   * след повторен опит/рестарт) — клиентът презарежда профила. Без данни.
   */
  | { type: 'svara_progress_updated'; matchId: string }
  /**
   * Етап 3Б: времето за изчакване изтече — чакащата маса е закрита (без
   * удържане). Към седналите в момента; веднага след него идва обичайното
   * svara_table_left (сегашните клиенти излизат от масата с него).
   */
  | { type: 'svara_table_expired'; matchId: string }
  | SvaraMatchSnapshotMessage
  /**
   * Наблюдение („Гледай“): публичната маса (имена/аватари като в списъка,
   * без гласова маса) + отделният spectator snapshot (без `you`).
   */
  | { type: 'svara_spectator_update'; matchId: string; table: SvaraPublicTable; snapshot: SvaraSpectatorSnapshotMessage }
  /** Край на наблюдението: мачът приключи/липсва, правото отпадна или зрителят излезе. */
  | { type: 'svara_spectator_ended'; matchId: string; reason: 'finished' | 'unavailable' | 'forbidden' | 'vip_required' | 'left'; requestId?: string }
  /**
   * Кой гледа мача (без повторения по профил) — само до участниците, при
   * всяка промяна на зрителите и при пресен изглед (reconnect/заявка за
   * състоянието). Само изглед; не е част от мача. Празен списък — няма зрители.
   */
  | { type: 'svara_spectators'; matchId: string; spectators: Array<{ profileId: string; displayName: string }> }
  /** Нов подарък в мача — до участниците (без напусналите) и зрителите; презентация (полет + аватар). */
  | ({ type: 'svara_gift_sent'; matchId: string } & SvaraActiveGift)
  /** Личният отговор към изпращача (като ludo_gift_send_result). */
  | { type: 'svara_gift_send_result'; matchId: string; requestId: string; ok: boolean; message?: string; code?: string
      transactionId?: string; chargedPrice?: number; senderBalanceAfter?: number; isReplay?: boolean }
  /** Активните подаръци в мача при пресен изглед (reconnect/заявка за състоянието/начало на наблюдение) — без полет. */
  | { type: 'svara_active_gifts'; matchId: string; gifts: SvaraActiveGift[] }

export const SVARA_LOBBY_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'request_svara_tables_list', 'subscribe_svara_waiting_tables_count', 'create_svara_table', 'join_svara_table',
  'leave_svara_table', 'start_svara_table', 'remove_svara_table_player', 'request_svara_table_state',
  'submit_svara_command',
  'watch_svara_table', 'unwatch_svara_table', // административно наблюдение
  'fill_svara_table_with_bots', // ВРЕМЕННО — тестови ботове
  'send_svara_gift',
])

const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 64

/** Rebuild from a whitelist. Identity, system commands and engine state are never copied. */
export function parseSvaraLobbyMessage(input: Record<string, unknown>): SvaraLobbyClientMessage | null {
  if (input.type === 'submit_svara_command') {
    if (!validId(input.matchId) || !validId(input.commandId) || !Number.isSafeInteger(input.expectedRevision) || (input.expectedRevision as number) < 0) return null
    const command = input.command
    if (!command || typeof command !== 'object' || Array.isArray(command)) return null
    const c = command as Record<string, unknown>
    let normalized: SvaraGameplayClientMessage['command']
    if (c.type === 'look' || c.type === 'svara-join' || c.type === 'svara-decline' || c.type === 'request-return' || c.type === 'exit' || c.type === 'reveal-cards' || c.type === 'hide-cards') normalized = { type: c.type }
    else if (c.type === 'act') {
      if (!c.action || typeof c.action !== 'object' || Array.isArray(c.action)) return null
      const a = c.action as Record<string, unknown>
      if (a.kind === 'bet' || a.kind === 'blind-bet') {
        if (typeof a.total !== 'number' || !Number.isSafeInteger(a.total) || a.total <= 0) return null
        normalized = { type: 'act', action: { kind: a.kind, total: a.total } }
      } else if (a.kind === 'fold' || a.kind === 'call' || a.kind === 'all-in' || a.kind === 'no-bet' || a.kind === 'stay-blind') {
        normalized = { type: 'act', action: { kind: a.kind } }
      } else return null
    } else return null
    // Етап 4: незадължителен контекст на закъсняла команда — само точната форма; всяка друга стойност → отказ.
    let context: { roundId: string; actionVersion: number } | undefined
    if (input.context !== undefined) {
      const raw = input.context as Record<string, unknown> | null
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !validId(raw.roundId) || !Number.isSafeInteger(raw.actionVersion) || (raw.actionVersion as number) < 0) return null
      context = { roundId: raw.roundId, actionVersion: raw.actionVersion as number }
    }
    return { type: input.type, matchId: input.matchId, commandId: input.commandId, expectedRevision: input.expectedRevision as number, ...(context ? { context } : {}), command: normalized }
  }
  if (input.type === 'request_svara_tables_list' || input.type === 'subscribe_svara_waiting_tables_count') return { type: input.type }
  if (input.type === 'request_svara_table_state') {
    return validId(input.matchId) ? { type: input.type, matchId: input.matchId } : null
  }
  if (!validId(input.requestId)) return null
  if (input.type === 'create_svara_table') {
    if (input.capacity !== 2 && input.capacity !== 3 && input.capacity !== 4) return null
    // Етап 4В: само формата на входа; разрешеността се проверява от lobby-то спрямо базата.
    if (!isSvaraEntryFeeShape(input.entryFee)) return null
    if (input.startMode !== 'auto' && input.startMode !== 'manual') return null
    if (input.entryPercent !== undefined && input.entryPercent !== SVARA_TEST_ENTRY_PERCENT) return null
    if (input.locked !== undefined && typeof input.locked !== 'boolean') return null
    // Етап 3Б: само разрешените стойности; липса → без срок; друга стойност → отказ.
    const wait = parseTableWaitMinutes(input.waitMinutes)
    if (wait === null) return null
    // Етап 3В: само 15/20/30; липса → 15 s (прилага се от сървъра); друга стойност → отказ.
    const turn = parseTableTurnSeconds(input.turnSeconds)
    if (turn === null) return null
    // Етап 6: гласов чат — само boolean; правото (VIP/режим/лимит) решава voiceChatService.
    if (input.voiceEnabled !== undefined && typeof input.voiceEnabled !== 'boolean') return null
    const entryPercent = SVARA_TEST_ENTRY_PERCENT
    return { type: input.type, requestId: input.requestId, capacity: input.capacity, entryFee: input.entryFee, entryPercent, startMode: input.startMode,
      ...(input.locked === true ? { locked: true as const } : {}), ...(wait.minutes !== undefined ? { waitMinutes: wait.minutes } : {}),
      ...(turn.seconds !== undefined ? { turnSeconds: turn.seconds } : {}), ...(input.voiceEnabled === true ? { voiceEnabled: true as const } : {}) }
  }
  if (input.type === 'join_svara_table') {
    if (!validId(input.matchId)) return null
    if (input.seat === undefined) return { type: input.type, matchId: input.matchId, requestId: input.requestId }
    if (typeof input.seat !== 'number' || !Number.isSafeInteger(input.seat) || input.seat < 0 || input.seat > 3) return null
    return { type: input.type, matchId: input.matchId, requestId: input.requestId, seat: input.seat }
  }
  if (input.type === 'send_svara_gift') {
    if (!validId(input.matchId) || !validId(input.recipientProfileId) || !validId(input.giftItemId)) return null
    return { type: input.type, matchId: input.matchId, recipientProfileId: input.recipientProfileId.trim(), giftItemId: input.giftItemId.trim(), requestId: input.requestId }
  }
  if (input.type === 'remove_svara_table_player') {
    if (!validId(input.matchId) || !validId(input.targetProfileId)) return null
    return { type: input.type, matchId: input.matchId, requestId: input.requestId, targetProfileId: input.targetProfileId.trim() }
  }
  if (input.type === 'leave_svara_table' || input.type === 'start_svara_table' || input.type === 'fill_svara_table_with_bots'
    || input.type === 'watch_svara_table' || input.type === 'unwatch_svara_table') {
    return validId(input.matchId) ? { type: input.type, matchId: input.matchId, requestId: input.requestId } : null
  }
  return null
}

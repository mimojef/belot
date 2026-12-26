// Фаза 3 на системата "Кампании": автоматично начисляване на тематични
// единици при РЕАЛНИ победи в Белот и Ludo. Единствените три call sites,
// от които `campaignCreditStore.creditCampaignUnits()` се вика извън
// admin/retry пътищата (виж campaignCreditStore.ts): двата live-completion
// hook-а по-долу + периодичния reconciliation job (§8 одит, виж doc
// коментара при createCampaignCreditReconciliationJob).
//
// Дизайн принципи (виж task spec §7/§8/§13):
// - Клиентът НИКОГА не определя units/stake/winner — всичко идва от вече
//   authoritative server state (ServerRoom.game.authoritativeState.matchEnded
//   за Белот, LudoMatchSnapshot.state за Ludo), СЛЕД като нормалният резултат
//   (recordCompletedMatch/payoutMatchWinners, settleLudoMatchIfNeeded/
//   recordLudoMatchProgression) вече е финализиран от caller-а.
// - И двете hook функции НИКОГА не хвърлят — вътрешен try/catch, log и
//   безопасен no-op/false return. Белот call site-ът ДОПЪЛНИТЕЛНО е обвит в
//   runMatchCompletionSideEffect() (виж index.ts) — defense in depth, не
//   заместване.
// - Синтетични ботове (kind==='bot', ВСЕКИ, не само temp-bot-* както
//   recordCompletedMatch) и Guest Trial никога не получават начисление.
//   Guest Trial за Белот се проверява тук на room-ниво (config.isGuestTrial);
//   универсалната per-profile defense-in-depth проверка (profile_kind/
//   is_temporary) живее в campaignCreditStore.creditCampaignUnits самата
//   (приложима и за Ludo, което няма room-level guest-trial концепция).
// - Турнирни мачове (isTournamentMatchOrigin) са изрично ИЗКЛЮЧЕНИ от
//   автоматично начисляване в тая фаза — stakeAmount:0 за тях е "без реална
//   икономика" маркер (виж tournamentCoordinator.ts), не "доказана нулева
//   залог-кампания" — да им се задели campaign earn rule e отделно бизнес
//   решение, невзето досега, затова не го предполагаме едностранно тук.
//   ФАЗА 12 §2 ОДИТ-ПОПРАВКА: тая изрична exclusion важеше само за
//   fast-path hook-а (recordBelotMatchForCampaign по-долу) — но
//   belot_match_completion_ledger/profile_match_results пазят редове
//   БЕЗУСЛОВНО за ВСЕКИ мач (вкл. турнирни), затова периодичния
//   reconciliation safety net по-долу щеше да "довърши" точно тия изрично
//   пропуснати редове, грешно начисляващи кампанийни единици за турнирен
//   резултат. Поправено чрез NOT_TOURNAMENT_MATCH_SQL (join срещу
//   tournament_matches.room_id, UNIQUE колона) във ВСИЧКИТЕ 8
//   reconciliation SQL заявки (4 нови + 4 legacy) по-долу.
//
// ВАЖНА КОРЕКЦИЯ (одит след първия Фаза 3 commit, виж §1/§2 от одитната
// задача): recordLudoMatchForCampaign-ия булев резултат ВЕЧЕ НЕ гейтва
// activeLudoMatchSnapshotStore.markMatchRemoved в index.ts (виж коментара
// там). Причина: при ПЕРСИСТЕНТНА (не еднократна) кампанийна грешка това
// щеше да остави finished snapshot-и ДА СЕ ТРУПАТ безкрайно в
// active_ludo_match_snapshots, докато не дойде restart — директно противно
// на §7 ("кампаниите никога не блокират нормалното приключване"). Вместо
// това recovery-то за Ludo (точно като за Белот) минава изцяло през
// createCampaignCreditReconciliationJob по-долу, който ползва
// ludo_room_matches (пише се БЕЗУСЛОВНО при всеки finished match,
// независимо от campaign резултата, виж index.ts — никога не се трие) като
// durable source of truth. recordLudoMatchForCampaign продължава да се вика
// от onSnapshot/boot-recovery (fast-path: веднага начислява при успех, без
// да чака следващия reconciliation tick) — булевия резултат се ползва само
// за diagnostic логване, не за да блокира нищо.

import type { Seat } from '../core/serverTypes.js'
import { SERVER_SEAT_ORDER, type ServerRoom } from '../core/serverTypes.js'
import { getTeamBySeat } from '../game/serverStateHelpers.js'
import type { LudoMatchSnapshot } from '../game/ludoMatchRuntime.js'
import { dbDateToUtc } from '../db/dbDate.js'
// Фаза 6.1 — reuse на ЕДИНСТВЕНИЯ authoritative формат за "уникален mач в
// рамките на тая стая" (`${room.id}:v${room.game.stateVersion}`), вместо да
// дублираме шаблона тук. Същата функция вече е доказана за real-money stake/
// payout ledger-а (matchEconomyStore.ts::collectRoomStakes/payoutMatchWinners)
// — виж doc коментара при recordBelotMatchForCampaign по-долу за пълния root
// cause/rationale на Фаза 6.1.
import { getRoomStakeLedgerScope } from '../db/matchEconomyStore.js'
import { isCampaignsFeatureEnabled } from './campaignsFeatureFlag.js'
import type { CampaignCreditScanHints, CampaignCreditStore } from './campaignCreditStore.js'
import { campaignDidWin, isDominoCampaignWin, isExpectedCampaignCreditSkip, parseSvaraSettledMatchRow, PERMISSIVE_CAMPAIGN_CREDIT_SCAN_HINTS } from './campaignCreditStore.js'
import { isHumanSeatBotControlledAtMatchEnd } from '../game/belotSeatControlAtEnd.js'
import { didLudoPlayerWinForStats } from '../game/ludoMatchProgression.js'
import { msUntilNextSlot } from '../utils/alignedInterval.js'
import { DOMINO_MATCH_TABLE_KIND, LUDO_MATCH_TABLE_KIND, SVARA_MATCH_TABLE_KIND, resolveBelotRoomTableKind } from './campaignTableKind.js'
// type-only — campaignPurchaseHooks.ts самата ИМПОРТИРА cursor helper-ите
// от тоя файл (виж по-долу); пълен VALUE import тук би създал circular
// runtime dependency между двата модула. Самата reconcile функция се
// инжектира отвън (виж CampaignCreditReconciliationJobDeps.reconcilePurchases
// по-долу) — index.ts е единствената точка, която импортира ОБЕ стойности.
import type { PurchaseCampaignReconciliationResult, PurchaseReconciliationBounds } from './campaignPurchaseHooks.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

// Преди "Само при победа" checkbox-а (campaign_earn_rules.credit_mode) тая
// функция се викаше само за seats от печелившия отбор, оттук и старото
// име. Сега се вика за ВСЕКИ seat (печеливш и губещ) — "Само при победа"
// решението живее в resolveUnitsAmountForEvent (campaignCreditStore.ts), не
// тук. Поведението на самата функция е непроменено: връща profileId само
// за реален човешки участник (не бот), независимо от резултата на мача.
function getHumanParticipantProfileId(room: ServerRoom, seat: Seat): string | null {
  const participant = room.seats[seat].participant
  if (participant === null || participant.kind === 'bot') return null
  return participant.identity.profileId ?? participant.publicProfile?.profileId ?? null
}

/**
 * Белот — извиква се ОТ ВЪТРЕ в shouldRunMatchCompletionSideEffects guard-а
 * (index.ts), СЛЕД playerProgressStore.recordCompletedMatch/
 * matchEconomyStore.payoutMatchWinners. `isTournamentMatch` се подава от
 * caller-а (isTournamentMatchRoom(room) е private helper в index.ts) — не го
 * дублираме тук, за да няма drift риск между двете копия на логиката.
 *
 * ФАЗА 6.1 ПОПРАВКА (критичен дефект, открит при Фаза 6 финалния одит):
 * sourceId ТУК беше `room.id` directно — но „Играй пак“ (applyReplayRestart
 * в index.ts) ПАЗИ room.id СЪЩИЯ, само увеличава room.game.stateVersion и
 * стартира нов мач в СЪЩАТА стая. campaign_unit_ledger's natural key е
 * (campaign_id, profile_id, source_type, source_id) — с голия room.id като
 * source_id, Мач 2's INSERT ... OR IGNORE колизираше със Мач 1's ВЕЧЕ
 * съществуващ ред и биваше ТИХО пропуснат: Мач 2 НИКОГА не получаваше
 * своите тикви (не просто грешен display — реално изгубена награда).
 *
 * ПОПРАВКА: sourceId вече е getRoomStakeLedgerScope(room) =
 * `${room.id}:v${room.game.stateVersion}` — ТОЧНО същия established формат,
 * който matchEconomyStore.ts вече ползва за РЕАЛНИТЕ пари (stake_debit/
 * winner_payout в match_economy_ledger), доказано коректен за replay-in-
 * same-room сценария (stateVersion се увеличава при всеки
 * applyReplayRestart/initializeRoomAuthoritativeGameState, но остава
 * СТАБИЛЕН през целия match-ended lifecycle на дадения мач — виж
 * syncRoomWithAuthoritativeState.ts/advanceRoomAuthoritativeGame.ts
 * reference-equality short circuit-а). Мач 1 и Мач 2 вече получават РАЗЛИЧНИ
 * source_id стойности -> и двата коректно се начисляват, без колизия.
 *
 * Обратна съвместимост: стари ledger редове с source_id=голия room.id
 * ОСТАВАТ непипнати (без миграция) — reconciliation-ът по-долу разпознава
 * И двата формата (виж doc коментара там), а getMatchCreditSnapshot в
 * campaignCreditStore.ts приема и двата при lookup.
 */
export function recordBelotMatchForCampaign(deps: {
  campaignCreditStore: CampaignCreditStore
  room: ServerRoom
  isTournamentMatch: boolean
  /**
   * Фаза 9 — извиква се ВЕДНАГА след успешно (не alreadyCredited) записан
   * durable notification ред, за realtime WS push към играча, АКО е online
   * в момента (виж index.ts::pushCampaignRewardNotificationRealtime).
   * Чисто side-channel callback — campaignGameHooks.ts остава без директен
   * import на WS/socket слоя, mirror на вече установеното decoupling
   * (campaignCreditStore.ts doc коментара за "чист DB модул"). Опционален —
   * тестове без този callback продължават непроменени.
   */
  onRewardNotification?: (profileId: string, notification: import('./campaignCreditStore.js').CampaignRewardNotificationForPush) => void
}): void {
  try {
    if (!isCampaignsFeatureEnabled()) return
    const { room, isTournamentMatch, campaignCreditStore, onRewardNotification } = deps
    if (room.config.isGuestTrial === true) return
    if (isTournamentMatch) return

    const state = room.game.authoritativeState
    if (
      state === null ||
      !('phase' in state) ||
      state.phase !== 'match-ended' ||
      state.matchEnded === null
    ) {
      return
    }

    const stakeAmount = room.config.stakeAmount
    if (typeof stakeAmount !== 'number' || !Number.isFinite(stakeAmount)) {
      console.error(
        `[campaign-game-hooks] belot room=${room.id} missing numeric stakeAmount — skipping campaign credit (insufficient info, not defaulting to 0)`,
      )
      return
    }

    const eventAt = new Date(state.matchEnded.endedAt)
    const winnerTeam = state.matchEnded.winnerTeam
    const matchSourceId = getRoomStakeLedgerScope(room)
    // Действителният вид на масата (същата функция записва
    // belot_match_completion_ledger.table_kind — еднакво при повторна обработка).
    const tableKind = resolveBelotRoomTableKind(room.config)

    // Итерира ВСИЧКИ seats (не само печелившия отбор) — "Само при победа"
    // (credit_mode) решението се прави вътре в resolveUnitsAmountForEvent,
    // спрямо didWin. Губещ участник под credit_mode='winner_only' (default)
    // получава 0 единици (ledger ред се пише, retry-идемпотентно), точно
    // както преди просто не се извикваше изобщо.
    for (const seat of SERVER_SEAT_ORDER) {
      const profileId = getHumanParticipantProfileId(room, seat)
      if (profileId === null) continue
      // Оценката е ИНДИВИДУАЛНА по място: победа на отбора И мястото не е под заместващ бот при приключването (същото решение като в статистиката). Заместеният остава участник
      // („Всички участници“), човешкият му партньор получава победата си.
      const didWin = campaignDidWin(getTeamBySeat(seat) === winnerTeam, isHumanSeatBotControlledAtMatchEnd(room, seat))

      const result = campaignCreditStore.creditCampaignUnits({
        profileId,
        sourceType: 'belot_win',
        sourceId: matchSourceId,
        eventAt,
        stakeAmount,
        didWin,
        tableKind,
      })

      if (!result.ok && !isExpectedCampaignCreditSkip(result.reason)) {
        console.error(
          `[campaign-game-hooks] belot campaign credit failed room=${room.id} match=${matchSourceId} profile=${profileId} reason=${result.reason}`,
        )
      }

      if (result.ok && result.notification !== null) {
        onRewardNotification?.(profileId, result.notification)
      }
    }
  } catch (error) {
    console.error('[campaign-game-hooks] unexpected error crediting belot match', error)
  }
}

/**
 * Ludo — извиква се ОТ ВЪТРЕ в ludoMatchRuntime onSnapshot callback-а (и от
 * съответния boot-recovery блок), СЛЕД settleLudoMatchIfNeeded/
 * recordLudoMatchProgression. Връща `false` само за DIAGNOSTIC логване в
 * index.ts — виж doc коментара най-отгоре: резултатът НЕ гейтва
 * markMatchRemoved (за да не се трупат finished snapshots при персистентна
 * грешка). `no_eligible_campaign`/`ineligible_profile` са валидни, ОЧАКВАНИ
 * изходи (не грешки) — връщат true.
 */
export function recordLudoMatchForCampaign(deps: {
  campaignCreditStore: CampaignCreditStore
  snapshot: LudoMatchSnapshot
  eventAt: Date
  /** Фаза 9 — виж doc коментара на recordBelotMatchForCampaign-ия еднакъв параметър по-горе. */
  onRewardNotification?: (profileId: string, notification: import('./campaignCreditStore.js').CampaignRewardNotificationForPush) => void
}): boolean {
  try {
    if (!isCampaignsFeatureEnabled()) return true
    const { snapshot, eventAt, campaignCreditStore, onRewardNotification } = deps
    if (snapshot.state.status !== 'finished') return true
    if (snapshot.state.winnerColor === null) return true

    // Итерира ВСИЧКИ играчи (не само победителя) — "Само при победа"
    // решението живее в resolveUnitsAmountForEvent, спрямо didWin.
    let allOk = true
    for (const player of snapshot.players) {
      // Същото решение като профилната статистика (общата функция): победител под управление на заместващ бот в мига на приключването е участник без победа.
      const didWin = didLudoPlayerWinForStats(snapshot, player.color)
      const result = campaignCreditStore.creditCampaignUnits({
        profileId: player.profileId,
        sourceType: 'ludo_win',
        sourceId: snapshot.matchId,
        eventAt,
        stakeAmount: snapshot.stake,
        didWin,
        tableKind: LUDO_MATCH_TABLE_KIND,
      })

      if (!result.ok && !isExpectedCampaignCreditSkip(result.reason)) {
        console.error(
          `[campaign-game-hooks] ludo campaign credit failed match=${snapshot.matchId} profile=${player.profileId} reason=${result.reason} (fast-path miss — reconciliation job ще го довърши)`,
        )
        allOk = false
        continue
      }
      if (result.ok && result.notification !== null) {
        onRewardNotification?.(player.profileId, result.notification)
      }
    }
    return allOk
  } catch (error) {
    console.error('[campaign-game-hooks] unexpected error crediting ludo match (fast-path miss — reconciliation job ще го довърши)', error)
    return false
  }
}

/**
 * „Свара“ — извиква се от лобито СЛЕД успешно уреждане на платен мач
 * (svara_match_finance.status='paid', виж createSvaraLobby onPaidMatchSettled).
 * Фактите се четат от базата (campaignCreditStore.readSvaraSettledMatch) —
 * ТЕ СЪЩИТЕ колони, които ползва повторната обработка: участници, победител,
 * фиксиран вход и действителният момент на приключване (finished_at — по него
 * се определя периодът на кампанията, не по момента на уреждането).
 * Без победител/неуреден мач → нищо. Всички участници — ЕДНА транзакция
 * (и никаква, ако няма какво да се запише). Никога не хвърля.
 */
export function recordSvaraMatchForCampaign(deps: {
  campaignCreditStore: CampaignCreditStore
  matchId: string
  /** Фаза 9 — виж doc коментара на recordBelotMatchForCampaign-ия еднакъв параметър по-горе. */
  onRewardNotification?: (profileId: string, notification: import('./campaignCreditStore.js').CampaignRewardNotificationForPush) => void
}): boolean {
  try {
    if (!isCampaignsFeatureEnabled()) return true
    const { campaignCreditStore, matchId, onRewardNotification } = deps
    // Без кандидат-кампания (вкл. приключила неархивирана) — без четене на мача.
    if (!campaignCreditStore.hasCreditCandidateCampaign()) return true
    const match = campaignCreditStore.readSvaraSettledMatch(matchId)
    if (match === null) return true
    const results = campaignCreditStore.creditMatchParticipants({
      sourceType: 'svara_win',
      sourceId: match.matchId,
      eventAt: match.finishedAt,
      stakeAmount: match.entryFee,
      tableKind: SVARA_MATCH_TABLE_KIND,
      // Победител, управляван от заместващ бот: участник без победа (campaignDidWin) — „Само при победа“ не го начислява, „Всички участници“ — го начислява (еднакво във всички игри).
      participants: match.participants.map((profileId) => ({ profileId, didWin: campaignDidWin(profileId === match.winnerProfileId, match.winnerControlledByBot) })),
    })
    let allOk = true
    for (const { profileId, result } of results) {
      if (!result.ok && !isExpectedCampaignCreditSkip(result.reason)) {
        console.error(
          `[campaign-game-hooks] svara campaign credit failed match=${match.matchId} profile=${profileId} reason=${result.reason} (fast-path miss — reconciliation job ще го довърши)`,
        )
        allOk = false
        continue
      }
      if (result.ok && result.notification !== null) {
        onRewardNotification?.(profileId, result.notification)
      }
    }
    return allOk
  } catch (error) {
    console.error('[campaign-game-hooks] unexpected error crediting svara match (fast-path miss — reconciliation job ще го довърши)', error)
    return false
  }
}

/**
 * „Домино“ (Етап 9Б) — вика се от обработчика на приключил мач на потребителя на outbox на Домино (integration/dominoCompletion.ts). Фактите (участници, победител, фиксиран вход и момент на приключване)
 * идват от трайното събитие „мачът е приключил“ и от записа на масата — същите при всяко повторение. Анулираните мачове никога не стигат дотук (събитието е друго).
 *
 * Правило на собственика: победа под управление на бот не носи кампания за ПОБЕДА — победителят, управляван от бот, е участник с didWin=false: правило „Само при победа“ не му начислява нищо, а
 * правило „Всички участници“ (кампания за изигран мач) го начислява като всеки друг участник (както мисиите: „изиграй мач“ се брои, „спечели мач“ — не). Останалите участници — както винаги.
 * Всички участници — ЕДНА транзакция; повторението е идемпотентно (UNIQUE по кампания, профил, вид и мач). Освен от трайния outbox на Домино (повтаря се до успех, вкл. след рестарт), пропуснатите
 * начисления (и кампания със задна дата) се довършват от периодичната повторна обработка (reconcileMissingDominoCampaignCredits) — със СЪЩИТЕ факти и СЪЩОТО решение за победа.
 * Връща `false` САМО при временна грешка (обработчикът връща `retry`); очакваните откази (няма кампания, недопустим профил) са `true`. Никога не хвърля.
 */
export function recordDominoMatchForCampaign(deps: {
  campaignCreditStore: CampaignCreditStore
  matchId: string
  entryFee: number
  /** Действителният момент на приключване (Unix ms) — по него се определя периодът на кампанията. */
  finishedAtMs: number
  winnerProfileId: string
  winnerControlledByBot: boolean
  participants: readonly string[]
  /** Фаза 9 — виж doc коментара на recordBelotMatchForCampaign-ия еднакъв параметър по-горе. */
  onRewardNotification?: (profileId: string, notification: import('./campaignCreditStore.js').CampaignRewardNotificationForPush) => void
}): boolean {
  try {
    if (!isCampaignsFeatureEnabled()) return true
    const { campaignCreditStore, matchId, onRewardNotification } = deps
    // Без кандидат-кампания (вкл. приключила неархивирана) — нищо за записване.
    if (!campaignCreditStore.hasCreditCandidateCampaign()) return true
    if (!Number.isSafeInteger(deps.entryFee) || deps.entryFee <= 0) return true
    const eventAt = new Date(deps.finishedAtMs)
    if (!Number.isFinite(eventAt.getTime())) return true
    const results = campaignCreditStore.creditMatchParticipants({
      sourceType: 'domino_win',
      sourceId: matchId,
      eventAt,
      stakeAmount: deps.entryFee,
      tableKind: DOMINO_MATCH_TABLE_KIND,
      participants: deps.participants.map((profileId) => ({ profileId, didWin: isDominoCampaignWin(profileId, deps.winnerProfileId, deps.winnerControlledByBot) })),
    })
    let allOk = true
    for (const { profileId, result } of results) {
      if (!result.ok && !isExpectedCampaignCreditSkip(result.reason)) {
        console.error(`[campaign-game-hooks] domino campaign credit failed match=${matchId} profile=${profileId} reason=${result.reason} (the durable outbox retries)`)
        allOk = false
        continue
      }
      if (result.ok && result.notification !== null) {
        onRewardNotification?.(profileId, result.notification)
      }
    }
    return allOk
  } catch (error) {
    console.error('[campaign-game-hooks] unexpected error crediting domino match (the durable outbox retries)', error)
    return false
  }
}

// ─── Reconciliation (§8 "възстановяване на пропуснати кампанийни
// начисления", §2 от одитната задача "безопасен, ограничен и идемпотентен
// retry механизъм") ───
//
// И двете функции по-долу са ЧИСТО READ-ONLY на изходните results-таблици
// (profile_match_results / ludo_room_matches) + делегират самото начисление
// на campaignCreditStore.creditCampaignUnits (което вече е идемпотентно,
// archived-aware, window-aware — виж campaignCreditStore.ts). Нито Белот,
// нито Ludo completion логиката зависи от тях — те са чисто ДОПЪЛНИТЕЛНА
// защитна мрежа за случаите, когато live hook-ът (recordBelotMatchForCampaign/
// recordLudoMatchForCampaign) е fail-нал временно, СЛЕД като реалният мач
// (пари/ELO/статистика) вече е коректно финализиран.
//
// Ограничения (виж §2 от одитната задача):
//   - production job-ът пази durable cursor за Belot и Ludo поотделно и
//     сканира малка страница след cursor-а; когато стигне края, wrap-ва към
//     началото. Така няма 48ч прозорец, който да изгуби валидни печалби, и
//     няма първи 500 "заседнали" реда, които да блокират останалите.
//   - `limit` cap-ва броя редове за обработка в един run (defense-in-depth
//     срещу неочакван backlog) и cursor-ът се мести след всеки опит; crash
//     преди cursor update просто води до идемпотентен retry.
//   - Никога не инвентира ставка (Белот: доказана чрез match_economy_ledger
//     или explicit "недостоверно, пропусни"; Ludo: stake е директна NOT NULL
//     колона в ludo_room_matches — няма ambiguous случай).
//   - Никога не начислява архивирана/грешна кампания — изцяло делегирано на
//     campaignCreditStore.resolveCampaignForEvent (archived_at IS NULL filter
//     + eventAt-window lookup, непроменено от Фаза 2), затова един стар мач
//     никога не се приписва на по-нова кампания.

export type BelotCampaignReconciliationResult = {
  scanned: number
  credited: number
  skippedInsufficientStakeInfo: number
  failed: number
  cursorWrapped: boolean
}

export type ReconciliationBounds = {
  /** ISO timestamp — само редове с completed_at/finished_at >= тоя момент се сканират. */
  sinceIso?: string
  /** Максимален брой редове за обработка в тоя извикване. */
  limit?: number
  /**
   * Production job mode: persist a stable cursor per source table and advance
   * through the backlog in small pages. Direct/manual calls stay stateless by
   * default, which keeps existing one-shot maintenance checks predictable.
   */
  useDurableCursor?: boolean
  /**
   * Етап 2 (A) — сканират се само редове със събитие в този интервал (виж
   * computeReconciliationEventWindow). undefined -> без филтър (досегашното
   * поведение; ръчни/stateless извиквания).
   */
  eventWindow?: ReconciliationEventWindow
  /**
   * Етап 2 (C) — контролер на порциите (job-ът го подава). undefined ->
   * досегашното единично синхронно изпълнение.
   */
  slicer?: ReconciliationSliceController
  /** Етап 2 — прегледани редове на заявка (default 1000) и на tick за източник (default 20 000). */
  pageSize?: number
  maxExaminedRows?: number
  /**
   * Подсказка: видове маси, които приема поне една кандидат-кампания
   * (campaignCreditStore.getCreditScanHints). Само в durable cursor режим:
   * ред с вид, който никоя не приема, не изисква обработка (би завършил
   * без запис). undefined -> всички (досегашното поведение).
   */
  scanHints?: CampaignCreditScanHints
  /**
   * Само durable режим (production job): проходи вместо вечно въртене. Виж
   * ReconciliationVerification. undefined -> досегашното поведение (cursor + wrap).
   */
  verification?: ReconciliationVerification
}

// ─── Периодични таймери: верифицирани проходи вместо вечно въртене ───
//
// Проблем (production диагностика 11–12.12.2026): ред, който не се нуждае от
// начисление, но НЕ записва нищо (губещ при „само при победа“, ред извън
// периода, невалиден профил), остава „липсващ“ в campaign_unit_ledger
// ЗАВИНАГИ. Cursor-ът + wrap-ът го връщаха на всеки цикъл: на всеки tick ~500
// реда за Белот/Свара и всички за Ludo се обработваха отново (creditCampaignUnits
// → няколко SQL) и пак завършваха с отказ — ~0,7 s синхронна работа на 5 минути,
// без нито едно начисление (credited=0).
//
// Сега job-ът минава през историята в ПРОХОД: cursor-ът тръгва от началото,
// върви напред до края на данните (без wrap) и след това проверява само
// НОВИТЕ редове. Нов проход започва когато:
//   - процесът е нов (състоянието е в паметта -> рестартът винаги прави проход);
//   - отпечатъкът на кампаниите/правилата се е променил (нов период, статус,
//     правило, приключване на кампания — проверените редове може да са вече
//     начислими);
//   - предишният проход е ЗАВЪРШЕН преди поне reverifyAfterMs (периодична
//     защитна мрежа за закъснели редове);
//   - в предишния tick е имало грешка при начисляване (повторен опит).
// Начисляването остава същото и идемпотентно (creditCampaignUnits + UNIQUE
// ledger): проходът само решава КОИ редове да се преглеждат.

export type ReconciliationPassState = {
  fingerprint: string
  startedAtMs: number
  completed: boolean
}

export type ReconciliationPassEvent = {
  source: ReconciliationSourceType
  kind: 'started' | 'completed'
  reason?: 'initial' | 'config_changed' | 'periodic'
}

export type ReconciliationVerification = {
  /** campaignCreditStore.getCreditConfigFingerprint() за този tick. */
  fingerprint: string
  nowMs: number
  /** Нов проход най-рано толкова след началото на предходния ЗАВЪРШЕН проход. */
  reverifyAfterMs: number
  /** Състояние по източник; живее в паметта на job-а. */
  state: Map<ReconciliationSourceType, ReconciliationPassState>
  onPass?: (event: ReconciliationPassEvent) => void
}

/** 0/1 параметри за SQL флага needs_credit. */
function scanHintParams(hints: CampaignCreditScanHints | undefined): { privateParam: number; randomParam: number; unknownParam: number } {
  const resolved = hints ?? PERMISSIVE_CAMPAIGN_CREDIT_SCAN_HINTS
  return {
    privateParam: resolved.acceptsPrivate ? 1 : 0,
    randomParam: resolved.acceptsRandom ? 1 : 0,
    unknownParam: resolved.acceptsUnknown ? 1 : 0,
  }
}

const RECONCILIATION_UNBOUNDED_SINCE_ISO = '1970-01-01T00:00:00.000Z'
const RECONCILIATION_DEFAULT_LIMIT = 10_000
const RECONCILIATION_INITIAL_CURSOR = { eventAt: '', sourceId: '', profileId: '' }

// Фаза 5 добавя 3 нови source_type ключове (purchase reconciliation,
// campaignPurchaseHooks.ts) — виж migration
// 20261015_001_extend_campaign_credit_reconciliation_state_source_types.sql
// за CHECK constraint rebuild-а. Hелпърите по-долу са export-нати изрично
// за да ги преизползва campaignPurchaseHooks.ts — "не създавай втори
// независим и противоречив механизъм" (виж Фаза 5 §7).
// Фаза 6.2 — 'belot_win_legacy' е ОТДЕЛЕН durable cursor за legacy sweep-а
// (profile_match_results, pre-belot_match_completion_ledger редове) — виж
// 20261017_001_extend_campaign_credit_reconciliation_state_for_belot_legacy.sql
// doc коментара за пълния "защо" (без собствен cursor, постоянно
// недопустим prefix на пагинацията би блокирал напредването към следващи,
// допустими редове).
export type ReconciliationSourceType = 'belot_win' | 'belot_win_legacy' | 'ludo_win' | 'svara_win' | 'domino_win' | 'package_purchase_coin' | 'package_purchase_bundle' | 'package_purchase_vip'

export type ReconciliationCursor = {
  eventAt: string
  sourceId: string
  profileId: string
}

export function normalizeReconciliationLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return RECONCILIATION_DEFAULT_LIMIT
  return Math.max(1, Math.floor(limit))
}

export function getReconciliationCursor(
  database: SqliteDatabase,
  sourceType: ReconciliationSourceType,
): ReconciliationCursor {
  database.prepare(`
    INSERT OR IGNORE INTO campaign_credit_reconciliation_state (
      source_type, cursor_event_at, cursor_source_id, cursor_profile_id
    ) VALUES (?, '', '', '');
  `).run(sourceType)

  const row = database.prepare(`
    SELECT cursor_event_at, cursor_source_id, cursor_profile_id
    FROM campaign_credit_reconciliation_state
    WHERE source_type = ?
    LIMIT 1;
  `).get(sourceType) as
    | { cursor_event_at: string; cursor_source_id: string; cursor_profile_id: string }
    | undefined

  return row === undefined
    ? RECONCILIATION_INITIAL_CURSOR
    : { eventAt: row.cursor_event_at, sourceId: row.cursor_source_id, profileId: row.cursor_profile_id }
}

export function saveReconciliationCursor(
  database: SqliteDatabase,
  sourceType: ReconciliationSourceType,
  cursor: ReconciliationCursor,
): void {
  database.prepare(`
    INSERT INTO campaign_credit_reconciliation_state (
      source_type, cursor_event_at, cursor_source_id, cursor_profile_id, updated_at
    ) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(source_type) DO UPDATE SET
      cursor_event_at = excluded.cursor_event_at,
      cursor_source_id = excluded.cursor_source_id,
      cursor_profile_id = excluded.cursor_profile_id,
      updated_at = CURRENT_TIMESTAMP;
  `).run(sourceType, cursor.eventAt, cursor.sourceId, cursor.profileId)
}

export function resetReconciliationCursor(database: SqliteDatabase, sourceType: ReconciliationSourceType): void {
  saveReconciliationCursor(database, sourceType, RECONCILIATION_INITIAL_CURSOR)
}

// Performance fix B1 — durable cursor-ът се записва ВЕДНЪЖ след batch-а, не
// след всеки ред (всеки autocommit запис е отделен fsync; ~1.08 ms × ~1672
// реда/tick в production). Семантика, идентична с предишния per-row finally:
//   - lastProcessed напредва в НАЧАЛОТО на всяка итерация, т.е. и за
//     credited, skipped (no_eligible_campaign/ineligible/not_winner/
//     insufficient stake info → `return` от processRow) и failed редове;
//   - finally записва cursor-а на последния опитан ред и при нормален край,
//     и при неочаквано exception (което след това се препредава);
//   - ако самият запис се провали, cursor-ът остава на предишната позиция и
//     следващият tick повтаря batch-а — безопасно, защото credit-ите са
//     идемпотентни (INSERT OR IGNORE по UNIQUE(campaign_id, profile_id,
//     source_type, source_id)) и вече credit-натите редове се филтрират от
//     NOT EXISTS.
// НЕ увива batch-а в обща транзакция: creditCampaignUnits() пише през ДРУГА
// връзка с BEGIN IMMEDIATE, която би чакала (busy_timeout) отворена write
// транзакция на тази.
export function runReconciliationBatch<Row>(
  rows: readonly Row[],
  processRow: (row: Row) => void,
  saveCursorForRow: ((row: Row) => void) | null,
): void {
  let lastProcessed: { row: Row } | null = null
  try {
    for (const row of rows) {
      lastProcessed = { row }
      processRow(row)
    }
  } finally {
    if (lastProcessed !== null && saveCursorForRow !== null) saveCursorForRow(lastProcessed.row)
  }
}

// ─── Етап 2: филтър по прозореца на кампаниите + обработка на порции ───
//
// (A) Филтър по прозореца. Ред, чието събитие е извън периода на ВСЯКА
// кандидат-кампания, винаги завършва с no_eligible_campaign — сканирането му
// е чиста загуба, а заради wrap-а на cursor-а такива редове се сканират
// отново и отново. Сканираме само обхващащия интервал на кандидатите,
// разширен до цели UTC дни с резерв (−1 ден / +2 дни). Границите са
// 'YYYY-MM-DD' и се сравняват лексикографски срещу суровия TEXT — така
// работят еднакво за ISO ('…T…Z', belot_match_completion_ledger.ended_at) и
// за SQLite CURRENT_TIMESTAMP ('YYYY-MM-DD HH:MM:SS', останалите таблици):
// всяка стойност от ден D започва с 'D' и е >= 'D' и < 'D+1'. Всички
// съхранени моменти са UTC (toISOString/CURRENT_TIMESTAMP), затова първите
// 10 символа са UTC денят — същото тълкуване, което dbDateToUtc() дава в
// resolveCampaignForEvent(). Интервалът е строго по-широк от прозореца на
// всяка кампания; окончателната проверка (creditCampaignUnits ->
// resolveCampaignForEvent) остава непроменена и решаваща. Непарсваем период
// -> без филтър (fail-open).
//
// (C) Порции. node:sqlite е синхронен — async/await сам по себе си НЕ пуска
// event loop-а. Затова работата на tick-а се разделя на порции (до N реда
// или ~budget ms) и между тях event loop-ът се освобождава със setImmediate.
// Порцията се мери като wall време между две освобождавания, т.е. включва
// ВСИЧКО синхронно в нея: отваряне на връзка, prepare, SQL, начисления,
// запис на cursor-а. Бюджетът не е твърда гаранция — единична синхронна
// операция може да го надхвърли; затова се отчита реалният максимум.

export type ReconciliationEventWindow = {
  /** 'YYYY-MM-DD' (или '' = без долна граница) — включително. */
  fromInclusive: string
  /** 'YYYY-MM-DD' (или '99999' = без горна граница) — изключително. */
  toExclusive: string
}

export type ReconciliationEventWindowDecision =
  | { kind: 'none' }
  | { kind: 'unbounded'; reason: string }
  | { kind: 'range'; window: ReconciliationEventWindow }

const RECONCILIATION_DAY_MS = 86_400_000
const RECONCILIATION_WINDOW_LEAD_DAYS = 1
const RECONCILIATION_WINDOW_TRAIL_DAYS = 2
// Извън [1000, 9999) годините не са 4-цифрени в toISOString() и
// лексикографското сравнение би се счупило — там границата се маха.
const RECONCILIATION_MIN_BOUNDED_MS = Date.UTC(1000, 0, 1)
const RECONCILIATION_MAX_BOUNDED_MS = Date.UTC(9999, 0, 1)
const RECONCILIATION_UNBOUNDED_FROM = ''
// '9999-12-31…' < '99999' (на 5-та позиция '-' < '9').
const RECONCILIATION_UNBOUNDED_TO = '99999'

function formatReconciliationUtcDay(dayIndex: number): string {
  return new Date(dayIndex * RECONCILIATION_DAY_MS).toISOString().slice(0, 10)
}

export function computeReconciliationEventWindow(
  windows: readonly { startsAt: string; effectiveEnd: string }[],
): ReconciliationEventWindowDecision {
  if (windows.length === 0) return { kind: 'none' }
  let minStartMs = Number.POSITIVE_INFINITY
  let maxEndMs = Number.NEGATIVE_INFINITY
  for (const window of windows) {
    // Същото парсване като resolveCampaignForEvent().
    const startMs = new Date(dbDateToUtc(window.startsAt)).getTime()
    const endMs = new Date(dbDateToUtc(window.effectiveEnd)).getTime()
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
      return { kind: 'unbounded', reason: 'unparseable_campaign_period' }
    }
    if (startMs < minStartMs) minStartMs = startMs
    if (endMs > maxEndMs) maxEndMs = endMs
  }
  const fromDay = Math.floor(minStartMs / RECONCILIATION_DAY_MS) - RECONCILIATION_WINDOW_LEAD_DAYS
  const toDay = Math.floor(maxEndMs / RECONCILIATION_DAY_MS) + RECONCILIATION_WINDOW_TRAIL_DAYS
  return {
    kind: 'range',
    window: {
      fromInclusive: fromDay * RECONCILIATION_DAY_MS < RECONCILIATION_MIN_BOUNDED_MS
        ? RECONCILIATION_UNBOUNDED_FROM
        : formatReconciliationUtcDay(fromDay),
      toExclusive: toDay * RECONCILIATION_DAY_MS >= RECONCILIATION_MAX_BOUNDED_MS
        ? RECONCILIATION_UNBOUNDED_TO
        : formatReconciliationUtcDay(toDay),
    },
  }
}

/** SQL фрагмент + параметри за филтъра по прозореца (празен без прозорец). */
export function reconciliationEventWindowClause(
  column: string,
  window: ReconciliationEventWindow | undefined,
): { sql: string; params: string[] } {
  if (window === undefined) return { sql: '', params: [] }
  return {
    sql: `\n        AND ${column} >= ? AND ${column} < ?`,
    params: [window.fromInclusive, window.toExclusive],
  }
}

/**
 * Същият прозорец като reconciliationEventWindowClause, но за колона с Unix ms (целочислена; „Домино“): границите 'YYYY-MM-DD' (UTC дни) се превръщат в ms.
 * '' (без долна граница) → 0; '99999' (без горна граница) → най-голямото безопасно цяло число; непарсваема граница → без филтър (fail-open, както за останалите).
 */
export function reconciliationEventWindowMsClause(
  column: string,
  window: ReconciliationEventWindow | undefined,
): { sql: string; params: number[] } {
  if (window === undefined) return { sql: '', params: [] }
  const from = window.fromInclusive === RECONCILIATION_UNBOUNDED_FROM ? 0 : Date.parse(`${window.fromInclusive}T00:00:00.000Z`)
  const to = window.toExclusive === RECONCILIATION_UNBOUNDED_TO ? Number.MAX_SAFE_INTEGER : Date.parse(`${window.toExclusive}T00:00:00.000Z`)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return { sql: '', params: [] }
  return { sql: `\n        AND ${column} >= ? AND ${column} < ?`, params: [from, to] }
}

export type ReconciliationRowSource = 'belotPrimary' | 'belotLegacy' | 'ludo' | 'svara' | 'domino' | 'coin' | 'bundle' | 'vip'

export const RECONCILIATION_ROW_SOURCES: readonly ReconciliationRowSource[] = [
  'belotPrimary', 'belotLegacy', 'ludo', 'svara', 'domino', 'coin', 'bundle', 'vip',
]

export type ReconciliationSliceStats = {
  /** Брой порции (синхронни сегменти между освобождаванията на event loop-а). */
  slices: number
  /** Най-дългият непрекъснат синхронен сегмент (ms). */
  maxSliceMs: number
  /** Сума на всички порции = реално синхронно време в main thread-а (ms). */
  busyMs: number
  /** Брой отделно измерени SQL операции (select/cursor/open/ред). */
  sqlCount: number
  sqlTotalMs: number
  maxSqlMs: number
  maxSqlLabel: string | null
  /** Обработени редове (опит за начисление) по източник. */
  rowsBySource: Record<ReconciliationRowSource, number>
  /** Прегледани редове (вкл. вече начислените) по източник. */
  examinedBySource: Record<ReconciliationRowSource, number>
}

export type ReconciliationSliceController = {
  /** true след stop()/shutdown — обработката спира при следващата граница. */
  isAborted: () => boolean
  /** Отчита обработен ред; true = бюджетът на порцията е изчерпан. */
  rowProcessed: (source: ReconciliationRowSource) => boolean
  /** Отчита прегледани редове (само статистика). */
  rowsExamined: (source: ReconciliationRowSource, count: number) => void
  /** true = бюджетът на порцията (редове или време) е изчерпан. */
  budgetExhausted: () => boolean
  /** Освобождава event loop-а, ако бюджетът (редове или време) е изчерпан. */
  checkpoint: () => Promise<void>
  /** Приключва порцията и освобождава event loop-а безусловно. */
  yieldNow: () => Promise<void>
  /** await извън порция (напр. dynamic import) — не се брои като блокиране. */
  awaitOutsideSlice: <T>(promise: Promise<T>) => Promise<T>
  /** Измерва отделна синхронна SQL операция (вътре в текущата порция). */
  timeSql: <T>(label: string, fn: () => T) => T
}

export type ReconciliationSliceControllerOptions = {
  maxRowsPerSlice: number
  sliceBudgetMs: number
  nowMs: () => number
  yieldToEventLoop: () => Promise<void>
  isAborted: () => boolean
  onSlice?: (durationMs: number) => void
}

export function createReconciliationSliceController(
  options: ReconciliationSliceControllerOptions,
): ReconciliationSliceController & { finish: () => ReconciliationSliceStats } {
  const stats: ReconciliationSliceStats = {
    slices: 0,
    maxSliceMs: 0,
    busyMs: 0,
    sqlCount: 0,
    sqlTotalMs: 0,
    maxSqlMs: 0,
    maxSqlLabel: null,
    rowsBySource: { belotPrimary: 0, belotLegacy: 0, ludo: 0, svara: 0, domino: 0, coin: 0, bundle: 0, vip: 0 },
    examinedBySource: { belotPrimary: 0, belotLegacy: 0, ludo: 0, svara: 0, domino: 0, coin: 0, bundle: 0, vip: 0 },
  }
  let sliceStartedAt = options.nowMs()
  let rowsInSlice = 0
  let inSlice = true

  function endSlice(): void {
    if (!inSlice) return
    inSlice = false
    const durationMs = Math.max(0, options.nowMs() - sliceStartedAt)
    stats.slices += 1
    stats.busyMs += durationMs
    if (durationMs > stats.maxSliceMs) stats.maxSliceMs = durationMs
    try {
      options.onSlice?.(durationMs)
    } catch {
      // мониторингът никога не чупи reconciliation-а
    }
  }

  function startSlice(): void {
    inSlice = true
    rowsInSlice = 0
    sliceStartedAt = options.nowMs()
  }

  function budgetExhausted(): boolean {
    return rowsInSlice >= options.maxRowsPerSlice || options.nowMs() - sliceStartedAt >= options.sliceBudgetMs
  }

  async function yieldNow(): Promise<void> {
    endSlice()
    try {
      await options.yieldToEventLoop()
    } finally {
      startSlice()
    }
  }

  return {
    isAborted: options.isAborted,
    rowProcessed: (source) => {
      stats.rowsBySource[source] += 1
      rowsInSlice += 1
      return budgetExhausted()
    },
    rowsExamined: (source, count) => {
      stats.examinedBySource[source] += count
    },
    budgetExhausted,
    checkpoint: async () => {
      if (budgetExhausted()) await yieldNow()
    },
    yieldNow,
    awaitOutsideSlice: async (promise) => {
      endSlice()
      try {
        return await promise
      } finally {
        startSlice()
      }
    },
    timeSql: (label, fn) => {
      const startedAt = options.nowMs()
      try {
        return fn()
      } finally {
        const durationMs = Math.max(0, options.nowMs() - startedAt)
        stats.sqlCount += 1
        stats.sqlTotalMs += durationMs
        if (stats.maxSqlLabel === null || durationMs > stats.maxSqlMs) {
          stats.maxSqlMs = durationMs
          stats.maxSqlLabel = label
        }
      }
    },
    finish: () => {
      endSlice()
      return stats
    },
  }
}

/** Без контролер -> старото единично синхронно поведение. */
function timeReconciliationSql<T>(slicer: ReconciliationSliceController | undefined, label: string, fn: () => T): T {
  return slicer === undefined ? fn() : slicer.timeSql(label, fn)
}

export async function openReconciliationDatabase(
  databaseFilePath: string,
  slicer: ReconciliationSliceController | undefined,
): Promise<SqliteDatabase> {
  const sqliteModule = slicer === undefined
    ? await import('node:sqlite')
    : await slicer.awaitOutsideSlice(import('node:sqlite'))
  return timeReconciliationSql(slicer, 'db.open', () => {
    const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
      open: true,
      enableForeignKeyConstraints: true,
    })
    database.exec('PRAGMA busy_timeout = 5000;')
    return database
  })
}

// ─── Етап 2: сканиране с ограничен брой ПРЕГЛЕДАНИ редове ───
//
// Защо: "липсва ли начисление" (NOT EXISTS срещу campaign_unit_ledger, турнир,
// legacy съответствие) беше във WHERE. Когато в интервала почти няма редове за
// обработка (всичко вече е начислено, legacy редовете имат съответствие в
// новия ledger, режим all_participants), една заявка обхождаше ЦЕЛИЯ интервал,
// за да намери LIMIT реда — O(редове в интервала) в една синхронна операция.
//
// Сега базовата заявка съдържа само индексируеми условия (интервал + cursor
// диапазон) и LIMIT ограничава ПРЕГЛЕДАНИТЕ редове (страница). Проверката се
// връща като флаг (needs_credit) и се прилага в JS. На tick се преглеждат
// най-много maxExaminedRows реда на източник, на страници от pageSize, с
// освобождаване на event loop-а между тях.
//
// Cursor семантика (непроменена по същество): cursor-ът сочи последния
// ОБРАБОТЕН ред — вече включително прегледаните редове, които не се нуждаят
// от начисление (те не изискват действие). Фази: (1) след cursor-а до края,
// (2) wrap: от началото до cursor-а включително. Пълен цикъл без нито един
// ред за обработка -> reset към началото (както преди). Лимитът `limit` е
// както досега — най-много толкова реда за обработка на tick. Неочаквано
// exception в ред -> cursor-ът сочи този ред, грешката се препредава (B1).
// Записът на cursor-а: при всяко освобождаване на event loop-а и в края.

const DEFAULT_RECONCILIATION_PAGE_SIZE = 1_000
const DEFAULT_RECONCILIATION_MAX_EXAMINED_ROWS = 20_000

export type ReconciliationPageBounds = {
  /** Изключителна долна граница (cursor ключ) или null = от началото. */
  lower: ReconciliationCursor | null
  /** Включителна горна граница (wrap фазата) или null = до края. */
  upperInclusive: ReconciliationCursor | null
}

export type BoundedReconciliationScan<Row> = {
  database: SqliteDatabase
  slicer: ReconciliationSliceController | undefined
  rowSource: ReconciliationRowSource
  cursorSourceType: ReconciliationSourceType
  /** Най-много редове за обработка на tick (досегашният limit). */
  limit: number
  /** Най-много прегледани редове в една заявка. */
  pageSize: number
  /** Най-много прегледани редове на tick за този източник. */
  maxExaminedRows: number
  /** Проходи вместо cursor + wrap (виж ReconciliationVerification). */
  verification?: ReconciliationVerification
  /** Редове в реда на cursor ключа, най-много pageLimit, в границите. */
  selectPage: (bounds: ReconciliationPageBounds, pageLimit: number) => Row[]
  keyOf: (row: Row) => ReconciliationCursor
  needsCredit: (row: Row) => boolean
  processRow: (row: Row) => void
}

export function resolveReconciliationPaging(
  bounds: { pageSize?: number; maxExaminedRows?: number; verification?: ReconciliationVerification },
): { pageSize: number; maxExaminedRows: number; verification: ReconciliationVerification | undefined } {
  const pageSize = bounds.pageSize !== undefined && Number.isFinite(bounds.pageSize) && bounds.pageSize >= 1
    ? Math.floor(bounds.pageSize)
    : DEFAULT_RECONCILIATION_PAGE_SIZE
  const maxExaminedRows = bounds.maxExaminedRows !== undefined && Number.isFinite(bounds.maxExaminedRows) && bounds.maxExaminedRows >= 1
    ? Math.floor(bounds.maxExaminedRows)
    : DEFAULT_RECONCILIATION_MAX_EXAMINED_ROWS
  // verification минава през същия spread (...paging) към runBoundedReconciliationScan.
  return { pageSize, maxExaminedRows, verification: bounds.verification }
}

function reconciliationCursorParams(cursor: ReconciliationCursor | null): string[] {
  return cursor === null ? [] : [cursor.eventAt, cursor.sourceId, cursor.profileId]
}

/**
 * selectPage за runBoundedReconciliationScan: подготвя (и кешира) по една
 * заявка за всяка комбинация от граници. Параметри: prefixParams (напр.
 * прозорецът), долна граница (3), горна граница (3), LIMIT.
 */
export function createReconciliationPageSelector<Row>(
  database: SqliteDatabase,
  buildSql: (hasLower: boolean, hasUpper: boolean) => string,
  prefixParams: readonly (string | number)[],
): (bounds: ReconciliationPageBounds, pageLimit: number) => Row[] {
  const statements = new Map<string, ReturnType<SqliteDatabase['prepare']>>()
  return (bounds, pageLimit) => {
    const hasLower = bounds.lower !== null
    const hasUpper = bounds.upperInclusive !== null
    const key = `${hasLower ? 1 : 0}${hasUpper ? 1 : 0}`
    let statement = statements.get(key)
    if (statement === undefined) {
      statement = database.prepare(buildSql(hasLower, hasUpper))
      statements.set(key, statement)
    }
    return statement.all(
      ...prefixParams,
      ...reconciliationCursorParams(bounds.lower),
      ...reconciliationCursorParams(bounds.upperInclusive),
      pageLimit,
    ) as Row[]
  }
}

export async function runBoundedReconciliationScan<Row>(
  scan: BoundedReconciliationScan<Row>,
): Promise<{ cursorWrapped: boolean }> {
  const { database, slicer, rowSource, cursorSourceType, verification } = scan
  let passState: ReconciliationPassState | null = null
  if (verification !== undefined) {
    const previous = verification.state.get(cursorSourceType)
    const reason: ReconciliationPassEvent['reason'] | null = previous === undefined
      ? 'initial'
      : previous.fingerprint !== verification.fingerprint
        ? 'config_changed'
        : previous.completed && verification.nowMs - previous.startedAtMs >= verification.reverifyAfterMs
          ? 'periodic'
          : null
    if (reason !== null) {
      timeReconciliationSql(slicer, `${rowSource}.cursorReset`, () => resetReconciliationCursor(database, cursorSourceType))
      passState = { fingerprint: verification.fingerprint, startedAtMs: verification.nowMs, completed: false }
      verification.state.set(cursorSourceType, passState)
      verification.onPass?.({ source: cursorSourceType, kind: 'started', reason })
    } else {
      passState = previous ?? null
    }
  }
  const startCursor = timeReconciliationSql(slicer, `${rowSource}.cursorRead`, () => getReconciliationCursor(database, cursorSourceType))
  const hasStartCursor = startCursor.eventAt !== ''
  let frontier: ReconciliationCursor | null = null
  let savedFrontier: ReconciliationCursor | null = null
  let processed = 0
  let examined = 0
  let cursorWrapped = false
  let fullCycle = false
  let reachedEnd = false

  const saveFrontier = (): void => {
    if (frontier === null || frontier === savedFrontier) return
    const cursor = frontier
    timeReconciliationSql(slicer, 'cursor.save', () => saveReconciliationCursor(database, cursorSourceType, cursor))
    savedFrontier = cursor
  }

  try {
    // Проход: само напред от cursor-а (без wrap) — виж ReconciliationVerification.
    const phases: Array<'after' | 'through'> = hasStartCursor && verification === undefined ? ['after', 'through'] : ['after']
    scanLoop: for (const phase of phases) {
      let lower: ReconciliationCursor | null = phase === 'after' && hasStartCursor ? startCursor : null
      const upperInclusive = phase === 'through' ? startCursor : null
      for (;;) {
        if (slicer?.isAborted() === true) break scanLoop
        const pageLimit = Math.min(scan.pageSize, scan.maxExaminedRows - examined)
        if (pageLimit <= 0) break scanLoop
        const pageBounds: ReconciliationPageBounds = { lower, upperInclusive }
        const page = timeReconciliationSql(slicer, `${rowSource}.selectPage`, () => scan.selectPage(pageBounds, pageLimit))
        examined += page.length
        slicer?.rowsExamined(rowSource, page.length)
        for (const row of page) {
          if (slicer?.isAborted() === true) break scanLoop
          if (!scan.needsCredit(row)) {
            frontier = scan.keyOf(row)
            continue
          }
          if (processed >= scan.limit) break scanLoop
          frontier = scan.keyOf(row)
          processed += 1
          if (phase === 'through') cursorWrapped = true
          if (slicer === undefined) {
            scan.processRow(row)
          } else {
            slicer.timeSql(`${rowSource}.row`, () => scan.processRow(row))
            if (slicer.rowProcessed(rowSource)) {
              saveFrontier()
              await slicer.yieldNow()
            }
          }
        }
        if (page.length < pageLimit) {
          // краят на фазата: при 'after' без начален cursor и при 'through' = пълен цикъл
          if (phase === 'through' || !hasStartCursor) fullCycle = true
          reachedEnd = true
          break
        }
        lower = scan.keyOf(page[page.length - 1]!)
        if (slicer !== undefined && slicer.budgetExhausted()) {
          saveFrontier()
          await slicer.yieldNow()
        }
      }
    }
  } finally {
    if (verification !== undefined) {
      // Проход: cursor-ът остава на последния прегледан ред (без reset) —
      // следващият tick проверява само редовете след него.
      saveFrontier()
      if (reachedEnd && passState !== null && !passState.completed) {
        passState.completed = true
        verification.onPass?.({ source: cursorSourceType, kind: 'completed' })
      }
    } else if (fullCycle && processed === 0) {
      // Пълен цикъл без нито един ред за обработка — както досега: cursor-ът
      // се връща в началото (или остава там, без излишен запис).
      if (hasStartCursor) {
        timeReconciliationSql(slicer, `${rowSource}.cursorReset`, () => resetReconciliationCursor(database, cursorSourceType))
      }
    } else {
      saveFrontier()
    }
  }
  return { cursorWrapped }
}

export async function reconcileMissingBelotCampaignCredits(
  databaseFilePath: string,
  campaignCreditStore: CampaignCreditStore,
  bounds: ReconciliationBounds = {},
): Promise<BelotCampaignReconciliationResult> {
  const result: BelotCampaignReconciliationResult = {
    scanned: 0,
    credited: 0,
    skippedInsufficientStakeInfo: 0,
    failed: 0,
    cursorWrapped: false,
  }

  if (!isCampaignsFeatureEnabled()) return result

  const sinceIso = bounds.sinceIso ?? RECONCILIATION_UNBOUNDED_SINCE_ISO
  const limit = normalizeReconciliationLimit(bounds.limit ?? RECONCILIATION_DEFAULT_LIMIT)
  const slicer = bounds.slicer
  const paging = resolveReconciliationPaging(bounds)

  const database = await openReconciliationDatabase(databaseFilePath, slicer)

  try {
    // ─── Фаза 6.2 — ПЪРВИЧЕН източник: belot_match_completion_ledger ───
    // match-scoped (PRIMARY KEY (match_scope, profile_id)), пише се атомарно
    // В playerProgressStore.ts::recordCompletedMatch (ПЪРВАТА side-effect
    // стъпка след shouldRunMatchCompletionSideEffects guard-а, преди payout
    // и преди тоя campaign hook) — виж 20261016_001_create_belot_match_completion_ledger.sql
    // doc коментара за пълния design rationale (защо не match_economy_ledger
    // — няма ред при нулев залог; защо не разширение на profile_match_results
    // — би пипнало admin "изиграни игри" статистика).
    //
    // stake_amount/ended_at ТУК са АВТОРИТЕТНИ колони (записани В МОМЕНТА на
    // приключване), НЕ извеждани от match_economy_ledger наличие/липса —
    // точно изискването от task spec §1/§2. match_scope е ТОЧНО същия
    // формат, който fast-path hook-ът (recordBelotMatchForCampaign) пише
    // като source_id — точно равенство е достатъчно, НЕ LIKE prefix.
    type BelotNewMissingCreditRow = {
      match_scope: string
      profile_id: string
      room_id: string
      stake_amount: number
      ended_at: string
      did_win: number
      table_kind: string | null
    }

    const NOT_ALREADY_CREDITED_NEW_SQL = `
          NOT EXISTS (
            SELECT 1 FROM campaign_unit_ledger cul
            WHERE cul.source_type = 'belot_win'
              AND cul.profile_id = bmcl.profile_id
              AND cul.source_id = bmcl.match_scope
          )`

    // Фаза 12 §2 одит-поправка: fast-path hook-ът (recordBelotMatchForCampaign
    // по-горе) изрично изключва турнирни мачове (isTournamentMatch guard) от
    // кампанийно начисляване — но belot_match_completion_ledger/
    // profile_match_results пазят редове БЕЗУСЛОВНО за ВСЕКИ мач, вкл.
    // турнирни (recordCompletedMatch в playerProgressStore.ts няма tournament
    // филтър). Без тая проверка тук, тоя reconciliation safety net би
    // "довършил" турнирен мач, който fast-path-ът НАПРАВЛЕНО е пропуснал —
    // грешно начисление на кампанийни единици за изрично изключен турнирен
    // резултат. tournament_matches.room_id е UNIQUE (виж
    // 20260730_001_create_tournament_core_tables.sql) — безопасен join key,
    // без нужда от нова колона в белот таблиците.
    const NOT_TOURNAMENT_MATCH_SQL = (roomIdExpr: string): string => `
          NOT EXISTS (
            SELECT 1 FROM tournament_matches tm WHERE tm.room_id = ${roomIdExpr}
          )`

    // "Само при победа" (Фаза 13): did_win филтъра е премахнат от ВСИЧКИТЕ
    // 4 заявки по-долу — губещи участници вече ТРЯБВА да са candidate-и
    // тук, за да работи reconciliation и за credit_mode='all_participants'
    // правила. did_win се селектира и подава като didWin на самия
    // creditCampaignUnits() извикване, което вече самò решава (спрямо
    // campaign_earn_rules.credit_mode) дали губещ участник реално дължи
    // единици — "winner_only" (default) продължава да пише 0-единичен
    // ledger ред за губещ, точно както преди did_win=1 филтъра просто не
    // го правеше candidate изобщо (идентичен краен резултат за
    // съществуващи кампании/правила).
    //
    // Етап 2: (A) филтър по прозореца (празен без bounds.eventWindow) и
    // (B) row-value cursor условие (ended_at, match_scope, profile_id) >/<=
    // (?, ?, ?) — семантично идентично с предишната OR форма (ended_at и
    // match_scope са NOT NULL, profile_id IS NOT NULL е отделен филтър), но
    // позволява seek по idx_belot_match_completion_ledger_campaign_reconciliation_seek
    // в реда на ORDER BY, без TEMP B-TREE (виж 20261105_002 миграцията).
    const belotWindow = reconciliationEventWindowClause('bmcl.ended_at', bounds.eventWindow)
    // Подсказка за вида маса (само durable режим, виж ReconciliationBounds.scanHints).
    const hintParams = scanHintParams(bounds.scanHints)
    const selectNewMissingCreditsSinceStatement = database.prepare(`
      SELECT bmcl.match_scope AS match_scope, bmcl.profile_id AS profile_id, bmcl.room_id AS room_id,
             bmcl.stake_amount AS stake_amount, bmcl.ended_at AS ended_at, bmcl.did_win AS did_win,
             bmcl.table_kind AS table_kind
      FROM belot_match_completion_ledger bmcl
      WHERE bmcl.is_guest_trial = 0
        AND bmcl.profile_id IS NOT NULL${belotWindow.sql}
        AND bmcl.ended_at >= ?
        AND ${NOT_ALREADY_CREDITED_NEW_SQL}
        AND ${NOT_TOURNAMENT_MATCH_SQL('bmcl.room_id')}
      ORDER BY bmcl.ended_at ASC, bmcl.match_scope ASC, bmcl.profile_id ASC
      LIMIT ?;
    `)

    // Durable cursor режим (production job): страница с ограничен брой
    // прегледани редове; "липсва ли начисление" + турнирът са флаг
    // needs_credit, не WHERE (виж runBoundedReconciliationScan).
    const BELOT_PRIMARY_AFTER_CURSOR_SQL = `
        AND (bmcl.ended_at, bmcl.match_scope, bmcl.profile_id) > (?, ?, ?)`
    const BELOT_PRIMARY_THROUGH_CURSOR_SQL = `
        AND (bmcl.ended_at, bmcl.match_scope, bmcl.profile_id) <= (?, ?, ?)`
    type BelotNewPageRow = BelotNewMissingCreditRow & { needs_credit: number }
    const selectBelotPrimaryPage = createReconciliationPageSelector<BelotNewPageRow>(database, (hasLower, hasUpper) => `
      SELECT bmcl.match_scope AS match_scope, bmcl.profile_id AS profile_id, bmcl.room_id AS room_id,
             bmcl.stake_amount AS stake_amount, bmcl.ended_at AS ended_at, bmcl.did_win AS did_win,
             bmcl.table_kind AS table_kind,
             CASE WHEN ((bmcl.table_kind = 'private' AND ?) OR (bmcl.table_kind = 'random' AND ?) OR (bmcl.table_kind IS NULL AND ?))
               AND ${NOT_ALREADY_CREDITED_NEW_SQL}
               AND ${NOT_TOURNAMENT_MATCH_SQL('bmcl.room_id')}
             THEN 1 ELSE 0 END AS needs_credit
      FROM belot_match_completion_ledger bmcl
      WHERE bmcl.is_guest_trial = 0
        AND bmcl.profile_id IS NOT NULL${belotWindow.sql}${hasLower ? BELOT_PRIMARY_AFTER_CURSOR_SQL : ''}${hasUpper ? BELOT_PRIMARY_THROUGH_CURSOR_SQL : ''}
      ORDER BY bmcl.ended_at ASC, bmcl.match_scope ASC, bmcl.profile_id ASC
      LIMIT ?;
    `, [hintParams.privateParam, hintParams.randomParam, hintParams.unknownParam, ...belotWindow.params])

    const processBelotPrimaryRow = (row: BelotNewMissingCreditRow): void => {
      result.scanned += 1

      try {
        const creditResult = campaignCreditStore.creditCampaignUnits({
          profileId: row.profile_id,
          sourceType: 'belot_win',
          sourceId: row.match_scope,
          eventAt: new Date(dbDateToUtc(row.ended_at)),
          stakeAmount: row.stake_amount,
          didWin: row.did_win === 1,
          // Трайният вид от приключването (NULL = неизвестен).
          tableKind: row.table_kind === 'private' || row.table_kind === 'random' ? row.table_kind : null,
        })

        if (creditResult.ok) {
          result.credited += 1
        } else if (!isExpectedCampaignCreditSkip(creditResult.reason)) {
          console.error(
            `[campaign-game-hooks] belot reconciliation credit failed match=${row.match_scope} profile=${row.profile_id} reason=${creditResult.reason}`,
          )
        }
      } catch (error) {
        result.failed += 1
        console.error(
          `[campaign-game-hooks] belot reconciliation unexpected failure match=${row.match_scope} profile=${row.profile_id}`,
          error,
        )
      }
    }

    if (bounds.useDurableCursor === true) {
      const scanResult = await runBoundedReconciliationScan<BelotNewPageRow>({
        database,
        slicer,
        rowSource: 'belotPrimary',
        cursorSourceType: 'belot_win',
        limit,
        ...paging,
        selectPage: selectBelotPrimaryPage,
        keyOf: (row) => ({ eventAt: row.ended_at, sourceId: row.match_scope, profileId: row.profile_id }),
        needsCredit: (row) => row.needs_credit === 1,
        processRow: processBelotPrimaryRow,
      })
      if (scanResult.cursorWrapped) result.cursorWrapped = true
    } else {
      // ended_at е TEXT ISO; lexicographic >= работи за форматите, които
      // тая кодова база произвежда. Stateless/manual извиквания пазят старата
      // sinceIso escape hatch; production job-ът ползва durable cursor-а.
      const newRows = selectNewMissingCreditsSinceStatement.all(...belotWindow.params, sinceIso, limit) as BelotNewMissingCreditRow[]
      runReconciliationBatch(newRows, processBelotPrimaryRow, null)
    }

    // stop()/shutdown по време на паузата — legacy sweep-ът не започва;
    // cursor-ът на primary scan-а вече е записан.
    if (slicer?.isAborted() === true) return result
    await slicer?.checkpoint()

    // ─── Фаза 6.1/6.2 — LEGACY sweep: profile_match_results ───
    // СОБСТВЕН durable cursor ('belot_win_legacy', виж
    // 20261017_001_extend_campaign_credit_reconciliation_state_for_belot_legacy.sql) —
    // КРИТИЧНА поправка (одит след първия Фаза 6.2 diff): чист LIMIT БЕЗ
    // cursor би спрял да напредва, ако префикса по completed_at ASC е
    // ПОСТОЯННО недопустим (напр. извън прозореца на ВСЯКА кампания) — NOT
    // EXISTS филтъра никога не маха такъв ред от "липсващи", затова
    // следващия tick би върнал СЪЩИТЕ редове отново, вместо да напредне
    // towards следващите, допустими редове отвъд тях. Durable cursor-ът
    // (идентичен 4-statement cursor/wrap pattern на primary scan-а по-горе)
    // напредва МОНОТОННО през (completed_at, room_id, profile_id)
    // подредбата на ВСЕКИ обработен ред — независимо дали в крайна сметка
    // се credit-ва, или само се "прескача" (no_eligible_campaign/
    // ineligible_profile/insufficient stake info) — виж checkCampaignBelotReliableReconciliation.ts
    // [S19]/[S20] за explicit regression тест на "2000 исторически реда,
    // първите 500 извън прозорец" сценария.
    //
    // Покрива ИЗКЛЮЧИТЕЛНО исторически мачове, за които НИКОГА не е писан
    // ред в belot_match_completion_ledger (т.е. completed-match side
    // effect-ът е run-нал ПРЕДИ тая миграция да съществува) — НЕ дублира
    // нищо, което primary scan-ът по-горе вече ще/е обработил, защото
    // изключваме всеки (room_id, profile_id), който ИМА ред в новата
    // таблица, дори ако тоя ред още чака reconciliation (ще се обработи от
    // primary scan-а).
    //
    // ПРИЕТ edge-case trade-off (виж checkCampaignBelotReliableReconciliation.ts
    // [S14] за explicit тест на границата): проверката е по (room_id,
    // profile_id), не по конкретен мач — ако ЕДНА И СЪЩА стая/профил
    // двойка съдържа И pre-6.2 legacy мач, И post-6.2 нов мач (изисква
    // стаята да е "жива" точно през deploy момента на тая миграция — на
    // практика невъзможно, кампаниите никога не са били активни в
    // продукция), legacy частта остава ПОСТОЯННО непокрита от тоя sweep.
    // Failure mode-ът е БЕЗОПАСЕН (под-начисление, НИКОГА двойно
    // начисление) — съзнателно предпочетено пред риска от double-credit
    // race (primary scan-ът cursor/limit-paginира, legacy sweep-ът има
    // СОБСТВЕН независим cursor — без тая изключваща проверка, двата биха
    // могли да credit-нат ЕДИН И СЪЩИ реален мач под ДВА различни
    // source_id формата в рамките на един tick).
    type BelotLegacyMissingCreditRow = {
      room_id: string
      profile_id: string
      completed_at: string
      did_win: number
    }

    const NOT_ALREADY_CREDITED_LEGACY_SQL = `
          NOT EXISTS (
            SELECT 1 FROM campaign_unit_ledger cul
            WHERE cul.source_type = 'belot_win'
              AND cul.profile_id = pmr.profile_id
              AND (cul.source_id = pmr.room_id OR cul.source_id LIKE pmr.room_id || ':v%')
          )`
    const NOT_IN_NEW_LEDGER_SQL = `
          NOT EXISTS (
            SELECT 1 FROM belot_match_completion_ledger bmcl2
            WHERE bmcl2.room_id = pmr.room_id AND bmcl2.profile_id = pmr.profile_id
          )`

    // "Само при победа" (Фаза 13) — did_win филтъра премахнат, mirror на
    // primary scan-а по-горе (виж doc коментара там за пълния rationale).
    // Етап 2 (A): същият филтър по прозореца върху completed_at.
    const legacyWindow = reconciliationEventWindowClause('pmr.completed_at', bounds.eventWindow)
    const selectLegacyMissingCreditsSinceStatement = database.prepare(`
      SELECT pmr.room_id AS room_id, pmr.profile_id AS profile_id, pmr.completed_at AS completed_at, pmr.did_win AS did_win
      FROM profile_match_results pmr
      WHERE pmr.is_guest_trial = 0
        AND pmr.profile_id IS NOT NULL${legacyWindow.sql}
        AND pmr.completed_at >= ?
        AND ${NOT_ALREADY_CREDITED_LEGACY_SQL}
        AND ${NOT_IN_NEW_LEDGER_SQL}
        AND ${NOT_TOURNAMENT_MATCH_SQL('pmr.room_id')}
      ORDER BY pmr.completed_at ASC, pmr.room_id ASC, pmr.profile_id ASC
      LIMIT ?;
    `)

    // Seek-based cursor (performance fix C1): row-value сравнение по
    // ТОЧНО cursor ключа (completed_at, room_id, profile_id) — семантично
    // идентично с предишната OR форма (completed_at/room_id са NOT NULL, а
    // profile_id IS NOT NULL е отделен филтър), но позволява seek по
    // idx_profile_match_results_campaign_reconciliation_seek
    // (is_guest_trial, completed_at, room_id, profile_id, did_win) в реда на
    // ORDER BY — без пълно обхождане и TEMP B-TREE (виж
    // 20261021_002_create_profile_match_results_campaign_reconciliation_seek_index.sql).
    // Етап 2: страница с ограничен брой прегледани редове (същият seek
    // индекс и row-value предикати); трите NOT EXISTS проверки са флаг
    // needs_credit. NOT_IN_NEW_LEDGER е първа — евтина индексна проверка,
    // която за всеки ред след въвеждането на новия ledger е false
    // (AND се изчислява отляво надясно с прекъсване).
    const LEGACY_AFTER_CURSOR_SQL = `
        AND (pmr.completed_at, pmr.room_id, pmr.profile_id) > (?, ?, ?)`
    const LEGACY_THROUGH_CURSOR_SQL = `
        AND (pmr.completed_at, pmr.room_id, pmr.profile_id) <= (?, ?, ?)`
    type BelotLegacyPageRow = BelotLegacyMissingCreditRow & { needs_credit: number }
    const selectLegacyPage = createReconciliationPageSelector<BelotLegacyPageRow>(database, (hasLower, hasUpper) => `
      SELECT pmr.room_id AS room_id, pmr.profile_id AS profile_id, pmr.completed_at AS completed_at, pmr.did_win AS did_win,
             CASE WHEN ? AND ${NOT_IN_NEW_LEDGER_SQL}
               AND ${NOT_ALREADY_CREDITED_LEGACY_SQL}
               AND ${NOT_TOURNAMENT_MATCH_SQL('pmr.room_id')}
             THEN 1 ELSE 0 END AS needs_credit
      FROM profile_match_results pmr
      WHERE pmr.is_guest_trial = 0
        AND pmr.profile_id IS NOT NULL${legacyWindow.sql}${hasLower ? LEGACY_AFTER_CURSOR_SQL : ''}${hasUpper ? LEGACY_THROUGH_CURSOR_SQL : ''}
      ORDER BY pmr.completed_at ASC, pmr.room_id ASC, pmr.profile_id ASC
      LIMIT ?;
    `, [hintParams.unknownParam, ...legacyWindow.params])

    const selectOwnStakeDebitStatement = database.prepare(`
      SELECT amount FROM match_economy_ledger
      WHERE room_id = ? AND profile_id = ? AND entry_type = 'stake_debit'
      LIMIT 1;
    `)

    const selectAnyStakeDebitForRoomStatement = database.prepare(`
      SELECT 1 FROM match_economy_ledger WHERE room_id = ? AND entry_type = 'stake_debit' LIMIT 1;
    `)

    // Cursor-ът напредва на ВСЕКИ обработен ред — credited, skipped
    // (no_eligible_campaign/ineligible_profile/insufficient stake info), ИЛИ
    // failed — виж doc коментара най-отгоре за пълния "защо" (иначе
    // постоянно недопустим prefix блокира напредването). Записва се в края
    // и при всяко освобождаване на event loop-а (runBoundedReconciliationScan).
    const processLegacyRow = (row: BelotLegacyMissingCreditRow): void => {
      result.scanned += 1

      try {
        const ownStakeRow = selectOwnStakeDebitStatement.get(row.room_id, row.profile_id) as
          | { amount: number }
          | undefined

        let stakeAmount: number
        if (ownStakeRow !== undefined) {
          stakeAmount = ownStakeRow.amount
        } else {
          const anyStakeRow = selectAnyStakeDebitForRoomStatement.get(row.room_id) as { [key: string]: unknown } | undefined
          if (anyStakeRow !== undefined) {
            // Друг участник в стаята е дебитиран, този — не: аномалия, не
            // познаваме реалната ставка за ТОЗИ профил.
            console.error(
              `[campaign-game-hooks] belot reconciliation (legacy sweep): room=${row.room_id} profile=${row.profile_id} has no stake_debit while another participant does — insufficient info, skipping`,
            )
            result.skippedInsufficientStakeInfo += 1
            // (беше `continue`; редът вече е отчетен като обработен от
            // runReconciliationBatch, т.е. cursor-ът минава след него)
            return
          }
          // Никой в стаята няма stake_debit ред -> доказана нулева ставка
          // (ТОЗИ heuristic е ограничен до pre-Фаза-6.2 исторически редове
          // без belot_match_completion_ledger еквивалент — новите редове
          // по-горе вече ползват авторитетния stake_amount, без heuristic).
          stakeAmount = 0
        }

        const creditResult = campaignCreditStore.creditCampaignUnits({
          profileId: row.profile_id,
          sourceType: 'belot_win',
          sourceId: row.room_id,
          eventAt: new Date(dbDateToUtc(row.completed_at)),
          stakeAmount,
          didWin: row.did_win === 1,
          // Исторически ред — видът на масата е неизвестен (не се класифицира).
          tableKind: null,
        })

        if (creditResult.ok) {
          result.credited += 1
        } else if (!isExpectedCampaignCreditSkip(creditResult.reason)) {
          console.error(
            `[campaign-game-hooks] belot reconciliation (legacy sweep) credit failed room=${row.room_id} profile=${row.profile_id} reason=${creditResult.reason}`,
          )
        }
      } catch (error) {
        result.failed += 1
        console.error(
          `[campaign-game-hooks] belot reconciliation (legacy sweep) unexpected failure room=${row.room_id} profile=${row.profile_id}`,
          error,
        )
      }
    }

    if (bounds.useDurableCursor === true) {
      const scanResult = await runBoundedReconciliationScan<BelotLegacyPageRow>({
        database,
        slicer,
        rowSource: 'belotLegacy',
        cursorSourceType: 'belot_win_legacy',
        limit,
        ...paging,
        selectPage: selectLegacyPage,
        keyOf: (row) => ({ eventAt: row.completed_at, sourceId: row.room_id, profileId: row.profile_id }),
        needsCredit: (row) => row.needs_credit === 1,
        processRow: processLegacyRow,
      })
      if (scanResult.cursorWrapped) result.cursorWrapped = true
    } else {
      // Stateless/manual извиквания (без durable cursor) пазят старата
      // sinceIso-bounded еднократна страница — production job-ът винаги
      // ползва useDurableCursor:true (виж createCampaignCreditReconciliationJob).
      const legacyRows = selectLegacyMissingCreditsSinceStatement.all(...legacyWindow.params, sinceIso, limit) as BelotLegacyMissingCreditRow[]
      runReconciliationBatch(legacyRows, processLegacyRow, null)
    }
  } finally {
    database.close()
  }

  return result
}

export type LudoCampaignReconciliationResult = {
  scanned: number
  credited: number
  failed: number
  cursorWrapped: boolean
}

/**
 * Ludo reconciliation — mirror на Белот-ия, но по-просто: ludo_room_matches
 * (server/database/migrations/20260925_001_create_ludo_room_matches.sql) е
 * additive read-model таблица, пишеща се БЕЗУСЛОВНО за всеки finished match
 * (виж index.ts::ludoRoomMatchStore.recordMatchFinished call site-а — извън
 * payout/progression/campaign гейтовете), НИКОГА не се трие, и носи `stake`
 * като директна NOT NULL колона (за разлика от Белот, тук няма нужда от
 * derivation през match_economy_ledger — stake е ВИНАГИ доказан факт).
 */
export async function reconcileMissingLudoCampaignCredits(
  databaseFilePath: string,
  campaignCreditStore: CampaignCreditStore,
  bounds: ReconciliationBounds = {},
): Promise<LudoCampaignReconciliationResult> {
  const result: LudoCampaignReconciliationResult = { scanned: 0, credited: 0, failed: 0, cursorWrapped: false }

  if (!isCampaignsFeatureEnabled()) return result

  const sinceIso = bounds.sinceIso ?? RECONCILIATION_UNBOUNDED_SINCE_ISO
  const limit = normalizeReconciliationLimit(bounds.limit ?? RECONCILIATION_DEFAULT_LIMIT)
  const slicer = bounds.slicer
  const paging = resolveReconciliationPaging(bounds)

  const database = await openReconciliationDatabase(databaseFilePath, slicer)

  try {
    // "Само при победа" (Фаза 13) — за разлика от Белот,
    // ludo_room_matches пази ЕДИН ред на мач (не на участник); пълният
    // ростер е в players_json (JSON масив LudoRoomMatchOccupant, виж
    // 20260925_001_create_ludo_room_matches.sql doc коментара). За да
    // работи credit_mode='all_participants' reconciliation, резултата
    // тук е РАЗВЪРНАТ по участник чрез json_each/json_extract (JSON1,
    // вече доказано наличен — campaign_tier_rewards.reward_payload_json
    // CHECK(json_valid(...)) и т.н. го ползват). Cursor-ът вече напредва
    // по (finished_at, match_id, participant_profile_id) — mirror на
    // Белот-ия per-участник модел, не per-мач.
    type LudoMissingCreditRow = {
      match_id: string
      participant_profile_id: string
      winner_profile_id: string
      stake: number
      finished_at: string
    }

    // Победата на участника е ЕДНА за статистиката и кампаниите: ledger редът на профилната статистика (source 'ludo_match', ключ мач+профил) вече носи did_win, определен от
    // didLudoPlayerWinForStats (победител под заместващ бот в мига на приключването = без победа). Повторната обработка го чете оттам; мач БЕЗ такъв ред (преди внедряването на статистиката
    // или още недовършен запис) пази досегашното решение (победителят е печелил) — исторически начисления не се преизчисляват. Липсва таблица → досегашното.
    let selectLudoStatsOutcomeStatement: ReturnType<SqliteDatabase['prepare']> | null = null
    try {
      selectLudoStatsOutcomeStatement = database.prepare(`SELECT did_win FROM profile_completed_game_ledger WHERE scope_id = ? AND profile_id = ? AND source = 'ludo_match'`)
    } catch { selectLudoStatsOutcomeStatement = null }
    const ludoDidWin = (matchId: string, profileId: string, winnerProfileId: string): boolean => {
      const stored = selectLudoStatsOutcomeStatement?.get(matchId, profileId) as { did_win: number } | undefined
      return stored === undefined ? profileId === winnerProfileId : stored.did_win === 1
    }

    // Етап 2 (A): филтър по прозореца върху finished_at (NULL стойностите
    // отпадат и без него — `NULL >= ?` не е true).
    const ludoWindow = reconciliationEventWindowClause('lrm.finished_at', bounds.eventWindow)
    const PARTICIPANT_PROFILE_ID_SQL = `json_extract(je.value, '$.profileId')`
    const NOT_ALREADY_CREDITED_LUDO_SQL = `
          NOT EXISTS (
            SELECT 1 FROM campaign_unit_ledger cul
            WHERE cul.source_type = 'ludo_win'
              AND cul.source_id = lrm.match_id
              AND cul.profile_id = ${PARTICIPANT_PROFILE_ID_SQL}
          )`

    const selectMissingCreditsSinceStatement = database.prepare(`
      SELECT lrm.match_id AS match_id, ${PARTICIPANT_PROFILE_ID_SQL} AS participant_profile_id,
             lrm.winner_profile_id AS winner_profile_id, lrm.stake AS stake, lrm.finished_at AS finished_at
      FROM ludo_room_matches lrm, json_each(lrm.players_json) je
      WHERE lrm.status = 'finished'
        AND lrm.winner_profile_id IS NOT NULL${ludoWindow.sql}
        AND lrm.finished_at >= ?
        AND ${NOT_ALREADY_CREDITED_LUDO_SQL}
      ORDER BY lrm.finished_at ASC, lrm.match_id ASC, participant_profile_id ASC
      LIMIT ?;
    `)

    // Етап 2: страница с ограничен брой прегледани редове. Cursor условието
    // е row value (finished_at, match_id, участник) — семантично като
    // предишната OR форма (и при NULL участник: решава първият различен
    // член), SQLite seek-ва по (finished_at, match_id) от него.
    // "Вече начислено" е флаг needs_credit, не WHERE.
    const LUDO_AFTER_CURSOR_SQL = `
        AND (lrm.finished_at, lrm.match_id, ${PARTICIPANT_PROFILE_ID_SQL}) > (?, ?, ?)`
    const LUDO_THROUGH_CURSOR_SQL = `
        AND (lrm.finished_at, lrm.match_id, ${PARTICIPANT_PROFILE_ID_SQL}) <= (?, ?, ?)`
    type LudoPageRow = LudoMissingCreditRow & { needs_credit: number }
    const selectLudoPage = createReconciliationPageSelector<LudoPageRow>(database, (hasLower, hasUpper) => `
      SELECT lrm.match_id AS match_id, ${PARTICIPANT_PROFILE_ID_SQL} AS participant_profile_id,
             lrm.winner_profile_id AS winner_profile_id, lrm.stake AS stake, lrm.finished_at AS finished_at,
             CASE WHEN ? AND ${NOT_ALREADY_CREDITED_LUDO_SQL} THEN 1 ELSE 0 END AS needs_credit
      FROM ludo_room_matches lrm, json_each(lrm.players_json) je
      WHERE lrm.status = 'finished'
        AND lrm.winner_profile_id IS NOT NULL${ludoWindow.sql}
        AND lrm.finished_at IS NOT NULL${hasLower ? LUDO_AFTER_CURSOR_SQL : ''}${hasUpper ? LUDO_THROUGH_CURSOR_SQL : ''}
      ORDER BY lrm.finished_at ASC, lrm.match_id ASC, participant_profile_id ASC
      LIMIT ?;
    `, [scanHintParams(bounds.scanHints).privateParam, ...ludoWindow.params])

    const processLudoRow = (row: LudoMissingCreditRow): void => {
      result.scanned += 1

      try {
        const creditResult = campaignCreditStore.creditCampaignUnits({
          profileId: row.participant_profile_id,
          sourceType: 'ludo_win',
          sourceId: row.match_id,
          eventAt: new Date(dbDateToUtc(row.finished_at)),
          stakeAmount: row.stake,
          didWin: ludoDidWin(row.match_id, row.participant_profile_id, row.winner_profile_id),
          tableKind: LUDO_MATCH_TABLE_KIND,
        })

        if (creditResult.ok) {
          result.credited += 1
        } else if (!isExpectedCampaignCreditSkip(creditResult.reason)) {
          console.error(
            `[campaign-game-hooks] ludo reconciliation credit failed match=${row.match_id} profile=${row.participant_profile_id} reason=${creditResult.reason}`,
          )
        }
      } catch (error) {
        result.failed += 1
        console.error(
          `[campaign-game-hooks] ludo reconciliation unexpected failure match=${row.match_id} profile=${row.participant_profile_id}`,
          error,
        )
      }
    }

    if (bounds.useDurableCursor === true) {
      const scanResult = await runBoundedReconciliationScan<LudoPageRow>({
        database,
        slicer,
        rowSource: 'ludo',
        cursorSourceType: 'ludo_win',
        limit,
        ...paging,
        selectPage: selectLudoPage,
        keyOf: (row) => ({ eventAt: row.finished_at, sourceId: row.match_id, profileId: row.participant_profile_id }),
        needsCredit: (row) => row.needs_credit === 1,
        processRow: processLudoRow,
      })
      if (scanResult.cursorWrapped) result.cursorWrapped = true
    } else {
      const rows = selectMissingCreditsSinceStatement.all(...ludoWindow.params, sinceIso, limit) as LudoMissingCreditRow[]
      runReconciliationBatch(rows, processLudoRow, null)
    }
  } finally {
    database.close()
  }

  return result
}

export type SvaraCampaignReconciliationResult = {
  scanned: number
  credited: number
  skippedInvalid: number
  failed: number
  cursorWrapped: boolean
}

/**
 * „Свара“ reconciliation — durable източници: svara_match_finance (само
 * status='paid' с победител — успешно уреден платен мач; held/refunded/
 * collected никога) + svara_match_snapshots.finished_at (действителният
 * момент на приключване; приключилият snapshot е неизменим). Разгъва се по
 * участник (participants_json, json_each). Cursor 'svara_win' по
 * (finished_at, match_id, участник) — seek по
 * idx_svara_match_snapshots_finished_at (частичен, match_status='finished');
 * тежкият snapshot_json НЕ се чете. Мач, уреден по-късно (held → paid от
 * админ), се хваща при следващия цикъл (cursor-ът прави wrap).
 */
export async function reconcileMissingSvaraCampaignCredits(
  databaseFilePath: string,
  campaignCreditStore: CampaignCreditStore,
  bounds: ReconciliationBounds = {},
): Promise<SvaraCampaignReconciliationResult> {
  const result: SvaraCampaignReconciliationResult = { scanned: 0, credited: 0, skippedInvalid: 0, failed: 0, cursorWrapped: false }

  if (!isCampaignsFeatureEnabled()) return result

  const sinceIso = bounds.sinceIso ?? RECONCILIATION_UNBOUNDED_SINCE_ISO
  const limit = normalizeReconciliationLimit(bounds.limit ?? RECONCILIATION_DEFAULT_LIMIT)
  const slicer = bounds.slicer
  const paging = resolveReconciliationPaging(bounds)

  const database = await openReconciliationDatabase(databaseFilePath, slicer)

  try {
    type SvaraMissingCreditRow = {
      match_id: string
      participant_profile_id: string
      participants_json: string
      winner_profile_id: string | null
      entry_fee: unknown
      finished_at: string
      winner_controlled_by_bot: number
    }

    const svaraWindow = reconciliationEventWindowClause('s.finished_at', bounds.eventWindow)
    const NOT_ALREADY_CREDITED_SVARA_SQL = `
          NOT EXISTS (
            SELECT 1 FROM campaign_unit_ledger cul
            WHERE cul.source_type = 'svara_win'
              AND cul.source_id = s.match_id
              AND cul.profile_id = je.value
          )`
    // INDEXED BY + CROSS JOIN: тръгва се ЗАДЪЛЖИТЕЛНО от частичния покриващ
    // индекс (finished_at, match_id). Без тях планировчикът тръгва от всички
    // платени мачове и чете snapshot-ите по PK — а finished_at е след тежкия
    // snapshot_json (обхождане на целия JSON за всеки ред).
    const SVARA_FROM_SQL = `
      FROM svara_match_snapshots s INDEXED BY idx_svara_match_snapshots_finished_at
      CROSS JOIN svara_match_finance f ON f.match_id = s.match_id
      CROSS JOIN json_each(f.participants_json) je
      WHERE s.match_status = 'finished' AND s.finished_at IS NOT NULL
        AND f.status = 'paid' AND f.winner_profile_id IS NOT NULL`
    const SVARA_COLUMNS_SQL = `s.match_id AS match_id, je.value AS participant_profile_id, f.participants_json AS participants_json,
             f.winner_profile_id AS winner_profile_id, json_extract(f.terms_json, '$.entryFee') AS entry_fee, s.finished_at AS finished_at,
             f.winner_controlled_by_bot AS winner_controlled_by_bot`

    const selectMissingCreditsSinceStatement = database.prepare(`
      SELECT ${SVARA_COLUMNS_SQL}
      ${SVARA_FROM_SQL}${svaraWindow.sql}
        AND s.finished_at >= ?
        AND ${NOT_ALREADY_CREDITED_SVARA_SQL}
      ORDER BY s.finished_at ASC, s.match_id ASC, je.value ASC
      LIMIT ?;
    `)

    const SVARA_AFTER_CURSOR_SQL = `
        AND (s.finished_at, s.match_id, je.value) > (?, ?, ?)`
    const SVARA_THROUGH_CURSOR_SQL = `
        AND (s.finished_at, s.match_id, je.value) <= (?, ?, ?)`
    type SvaraPageRow = SvaraMissingCreditRow & { needs_credit: number }
    const selectSvaraPage = createReconciliationPageSelector<SvaraPageRow>(database, (hasLower, hasUpper) => `
      SELECT ${SVARA_COLUMNS_SQL},
             CASE WHEN ? AND ${NOT_ALREADY_CREDITED_SVARA_SQL} THEN 1 ELSE 0 END AS needs_credit
      ${SVARA_FROM_SQL}${svaraWindow.sql}${hasLower ? SVARA_AFTER_CURSOR_SQL : ''}${hasUpper ? SVARA_THROUGH_CURSOR_SQL : ''}
      ORDER BY s.finished_at ASC, s.match_id ASC, je.value ASC
      LIMIT ?;
    `, [scanHintParams(bounds.scanHints).privateParam, ...svaraWindow.params])

    const processSvaraRow = (row: SvaraMissingCreditRow): void => {
      result.scanned += 1

      try {
        // Същият парсер като незабавното начисляване → еднакви факти.
        const match = parseSvaraSettledMatchRow(row)
        if (match === null || !match.participants.includes(row.participant_profile_id)) {
          result.skippedInvalid += 1
          console.error(`[campaign-game-hooks] svara reconciliation: invalid settled match row match=${row.match_id} — skipping`)
          return
        }
        // Победител, управляван от заместващ бот, е УЧАСТНИК без победа (общото решение campaignDidWin): не се изключва от начисляването.
        const creditResult = campaignCreditStore.creditCampaignUnits({
          profileId: row.participant_profile_id,
          sourceType: 'svara_win',
          sourceId: match.matchId,
          eventAt: match.finishedAt,
          stakeAmount: match.entryFee,
          didWin: campaignDidWin(row.participant_profile_id === match.winnerProfileId, match.winnerControlledByBot),
          tableKind: SVARA_MATCH_TABLE_KIND,
        })

        if (creditResult.ok) {
          result.credited += 1
        } else if (!isExpectedCampaignCreditSkip(creditResult.reason)) {
          console.error(
            `[campaign-game-hooks] svara reconciliation credit failed match=${row.match_id} profile=${row.participant_profile_id} reason=${creditResult.reason}`,
          )
        }
      } catch (error) {
        result.failed += 1
        console.error(
          `[campaign-game-hooks] svara reconciliation unexpected failure match=${row.match_id} profile=${row.participant_profile_id}`,
          error,
        )
      }
    }

    if (bounds.useDurableCursor === true) {
      const scanResult = await runBoundedReconciliationScan<SvaraPageRow>({
        database,
        slicer,
        rowSource: 'svara',
        cursorSourceType: 'svara_win',
        limit,
        ...paging,
        selectPage: selectSvaraPage,
        keyOf: (row) => ({ eventAt: row.finished_at, sourceId: row.match_id, profileId: row.participant_profile_id }),
        needsCredit: (row) => row.needs_credit === 1,
        processRow: processSvaraRow,
      })
      if (scanResult.cursorWrapped) result.cursorWrapped = true
    } else {
      // finished_at е 'YYYY-MM-DD HH:MM:SS' (UTC) — sinceIso се свежда до същия формат.
      const sinceSqlite = sinceIso.slice(0, 19).replace('T', ' ')
      const rows = selectMissingCreditsSinceStatement.all(...svaraWindow.params, sinceSqlite, limit) as SvaraMissingCreditRow[]
      runReconciliationBatch(rows, processSvaraRow, null)
    }
  } finally {
    database.close()
  }

  return result
}

export type DominoCampaignReconciliationResult = {
  scanned: number
  credited: number
  skippedInvalid: number
  failed: number
  cursorWrapped: boolean
}

/** Таблиците на Домино, от които чете повторната обработка. Липсва някоя (стара база без Домино) → нищо за обработване. */
const DOMINO_RECONCILIATION_TABLES = ['domino_match_snapshots', 'domino_match_results', 'domino_match_tables', 'domino_match_players'] as const
const DOMINO_FINISHED_AT_INDEX = 'idx_domino_match_snapshots_finished_at'

/**
 * „Домино“ reconciliation (Етап 9Б, допълнение) — довършва пропуснатите кампанийни начисления и начислява за кампания със ЗАДНА дата (мачове, приключили преди кампанията да е създадена или
 * променена). Трайните източници са таблиците на самия мач: приключилият snapshot (момент на приключване в Unix ms; приключилият запис е неизменен), крайният резултат (победител и
 * „управляван от бот“), условията на масата (фиксираният вход) и участниците (ВСИЧКИ първоначални — и напусналите, и заместените от бот). Анулираните мачове (match_status ≠ 'finished'), безплатните
 * мачове (вход 0) и мачовете без запис за резултат не се броят. Тежкият snapshot_json НЕ се чете. Курсорът 'domino_win' е по (finished_at_ms, match_id, участник) — seek по
 * idx_domino_match_snapshots_finished_at (частичен, match_status='finished'); без индекса (стара изолирана база) заявката е същата, само без подсказката.
 *
 * Решението е СЪЩОТО като при незабавното начисляване от outbox-а: победа само за победител, който не е бил управляван от бот (isDominoCampaignWin); бот-победителят остава участник (кампания „Всички
 * участници“ го начислява като изигран мач). Начисляването е идемпотентно (UNIQUE по кампания, профил, вид и мач) — повторният проход и съвпадението с outbox-а никога не удвояват.
 */
export async function reconcileMissingDominoCampaignCredits(
  databaseFilePath: string,
  campaignCreditStore: CampaignCreditStore,
  bounds: ReconciliationBounds = {},
): Promise<DominoCampaignReconciliationResult> {
  const result: DominoCampaignReconciliationResult = { scanned: 0, credited: 0, skippedInvalid: 0, failed: 0, cursorWrapped: false }

  if (!isCampaignsFeatureEnabled()) return result

  const sinceIso = bounds.sinceIso ?? RECONCILIATION_UNBOUNDED_SINCE_ISO
  const limit = normalizeReconciliationLimit(bounds.limit ?? RECONCILIATION_DEFAULT_LIMIT)
  const slicer = bounds.slicer
  const paging = resolveReconciliationPaging(bounds)

  const database = await openReconciliationDatabase(databaseFilePath, slicer)

  try {
    const present = new Set((database.prepare(
      `SELECT name FROM sqlite_master WHERE (type = 'table' AND name IN (${DOMINO_RECONCILIATION_TABLES.map(() => '?').join(', ')})) OR (type = 'index' AND name = ?)`,
    ).all(...DOMINO_RECONCILIATION_TABLES, DOMINO_FINISHED_AT_INDEX) as Array<{ name: string }>).map((row) => row.name))
    if (!DOMINO_RECONCILIATION_TABLES.every((name) => present.has(name))) return result
    const indexHint = present.has(DOMINO_FINISHED_AT_INDEX) ? ` INDEXED BY ${DOMINO_FINISHED_AT_INDEX}` : ''

    type DominoMissingCreditRow = {
      match_id: string
      participant_profile_id: string
      winner_profile_id: string
      winner_controlled_by_bot: number
      entry_fee: unknown
      finished_at_ms: unknown
    }

    const dominoWindow = reconciliationEventWindowMsClause('s.finished_at_ms', bounds.eventWindow)
    const NOT_ALREADY_CREDITED_DOMINO_SQL = `
          NOT EXISTS (
            SELECT 1 FROM campaign_unit_ledger cul
            WHERE cul.source_type = 'domino_win'
              AND cul.source_id = s.match_id
              AND cul.profile_id = p.profile_id
          )`
    // CROSS JOIN: тръгва се от приключилите мачове по момента на приключване (частичният индекс), после по PK към резултата, масата и участниците.
    const DOMINO_FROM_SQL = `
      FROM domino_match_snapshots s${indexHint}
      CROSS JOIN domino_match_results r ON r.match_id = s.match_id
      CROSS JOIN domino_match_tables t ON t.match_id = s.match_id
      CROSS JOIN domino_match_players p ON p.match_id = s.match_id
      WHERE s.match_status = 'finished' AND s.finished_at_ms IS NOT NULL AND t.entry_fee > 0`
    const DOMINO_COLUMNS_SQL = `s.match_id AS match_id, p.profile_id AS participant_profile_id, r.winner_profile_id AS winner_profile_id,
             r.winner_controlled_by_bot AS winner_controlled_by_bot, t.entry_fee AS entry_fee, s.finished_at_ms AS finished_at_ms`

    const selectMissingCreditsSinceStatement = database.prepare(`
      SELECT ${DOMINO_COLUMNS_SQL}
      ${DOMINO_FROM_SQL}${dominoWindow.sql}
        AND s.finished_at_ms >= ?
        AND ${NOT_ALREADY_CREDITED_DOMINO_SQL}
      ORDER BY s.finished_at_ms ASC, s.match_id ASC, p.profile_id ASC
      LIMIT ?;
    `)

    // finished_at_ms е цяло число, а курсорът е текст (общата таблица): само първият компонент се превръща в число (началният курсор '' не стига дотук — той е „без долна граница“).
    const DOMINO_AFTER_CURSOR_SQL = `
        AND (s.finished_at_ms, s.match_id, p.profile_id) > (CAST(? AS INTEGER), ?, ?)`
    const DOMINO_THROUGH_CURSOR_SQL = `
        AND (s.finished_at_ms, s.match_id, p.profile_id) <= (CAST(? AS INTEGER), ?, ?)`
    type DominoPageRow = DominoMissingCreditRow & { needs_credit: number }
    const selectDominoPage = createReconciliationPageSelector<DominoPageRow>(database, (hasLower, hasUpper) => `
      SELECT ${DOMINO_COLUMNS_SQL},
             CASE WHEN ? AND ${NOT_ALREADY_CREDITED_DOMINO_SQL} THEN 1 ELSE 0 END AS needs_credit
      ${DOMINO_FROM_SQL}${dominoWindow.sql}${hasLower ? DOMINO_AFTER_CURSOR_SQL : ''}${hasUpper ? DOMINO_THROUGH_CURSOR_SQL : ''}
      ORDER BY s.finished_at_ms ASC, s.match_id ASC, p.profile_id ASC
      LIMIT ?;
    `, [scanHintParams(bounds.scanHints).privateParam, ...dominoWindow.params])

    const processDominoRow = (row: DominoMissingCreditRow): void => {
      result.scanned += 1

      try {
        const entryFee = Number(row.entry_fee)
        const finishedAtMs = Number(row.finished_at_ms)
        const eventAt = new Date(finishedAtMs)
        if (!Number.isSafeInteger(entryFee) || entryFee <= 0 || !Number.isSafeInteger(finishedAtMs) || !Number.isFinite(eventAt.getTime())) {
          result.skippedInvalid += 1
          console.error(`[campaign-game-hooks] domino reconciliation: invalid finished match row match=${row.match_id} — skipping`)
          return
        }
        const creditResult = campaignCreditStore.creditCampaignUnits({
          profileId: row.participant_profile_id,
          sourceType: 'domino_win',
          sourceId: row.match_id,
          eventAt,
          stakeAmount: entryFee,
          didWin: isDominoCampaignWin(row.participant_profile_id, row.winner_profile_id, row.winner_controlled_by_bot === 1),
          tableKind: DOMINO_MATCH_TABLE_KIND,
        })

        if (creditResult.ok) {
          result.credited += 1
        } else if (!isExpectedCampaignCreditSkip(creditResult.reason)) {
          console.error(
            `[campaign-game-hooks] domino reconciliation credit failed match=${row.match_id} profile=${row.participant_profile_id} reason=${creditResult.reason}`,
          )
        }
      } catch (error) {
        result.failed += 1
        console.error(
          `[campaign-game-hooks] domino reconciliation unexpected failure match=${row.match_id} profile=${row.participant_profile_id}`,
          error,
        )
      }
    }

    if (bounds.useDurableCursor === true) {
      const scanResult = await runBoundedReconciliationScan<DominoPageRow>({
        database,
        slicer,
        rowSource: 'domino',
        cursorSourceType: 'domino_win',
        limit,
        ...paging,
        selectPage: selectDominoPage,
        keyOf: (row) => ({ eventAt: String(row.finished_at_ms), sourceId: row.match_id, profileId: row.participant_profile_id }),
        needsCredit: (row) => row.needs_credit === 1,
        processRow: processDominoRow,
      })
      if (scanResult.cursorWrapped) result.cursorWrapped = true
    } else {
      const sinceMs = Date.parse(sinceIso)
      const rows = selectMissingCreditsSinceStatement.all(...dominoWindow.params, Number.isFinite(sinceMs) ? sinceMs : 0, limit) as DominoMissingCreditRow[]
      runReconciliationBatch(rows, processDominoRow, null)
    }
  } finally {
    database.close()
  }

  return result
}

// ─── Периодичен reconciliation job (§2 от одитната задача) ───
//
// Архитектурен модел — mirror на campaignScheduler.ts: setInterval tick,
// inFlight guard (предотвратява overlapping runs), error isolation (грешка в
// един tick не събаря сървъра/следващите tick-ове), .unref() (не държи
// процеса жив), tickNow() връща Promise (await-able за тестове). Първият
// tick след start() е отложен с initialDelayMs (виж start()). Feature flag-ът НЕ спира стартирането на
// job-а самия (mirror на campaignScheduler.ts доктрината) — проверява се
// ВЪТРЕ във всеки reconcile* извикване (евтино, без DB connection, ако е
// изключен — виж §3 от одитната задача "без съществена допълнителна работа,
// докато флагът е изключен").
//
// НЕ е същото като campaignScheduler.ts (campaign lifecycle активиране/
// приключване) — тоя job е изцяло в обхвата на Фаза 3 (credit retry), не
// активира/приключва кампании. getHealth() дава diagnostic видимост за
// пропуснати/неуспешни начисления (§2: "Осигури диагностична видимост").
export type CampaignCreditReconciliationHealth = {
  state: 'idle' | 'running' | 'stopped'
  inFlight: boolean
  lastTickAt: string | null
  lastSuccessAt: string | null
  lastError: string | null
  lastBelotResult: BelotCampaignReconciliationResult | null
  lastLudoResult: LudoCampaignReconciliationResult | null
  lastSvaraResult: SvaraCampaignReconciliationResult | null
  lastDominoResult: DominoCampaignReconciliationResult | null
  lastPurchaseResult: PurchaseCampaignReconciliationResult | null
  /** Последният tick е пропуснал историческите сканирания и защо (null = изпълнен). */
  lastSkipReason: 'no_credit_candidate_campaign' | null
  // ─── Етап 2 — показатели на последния tick (null преди първия tick) ───
  /** Общо wall време на tick-а, ВКЛЮЧИТЕЛНО паузите между порциите. */
  lastTickDurationMs: number | null
  /** Най-дългият непрекъснат синхронен сегмент = реалното блокиране на main thread-а. */
  lastTickMaxSliceMs: number | null
  /** Брой синхронни сегменти (порции). */
  lastTickSlices: number | null
  /** Сума на сегментите = общо синхронно време в main thread-а. */
  lastTickBusyMs: number | null
  /** Най-бавната отделна SQL операция (select/cursor/open/ред) и етикетът ѝ. */
  lastTickMaxSqlMs: number | null
  lastTickMaxSqlLabel: string | null
  lastTickSqlTotalMs: number | null
  /** Обработени редове (опит за начисление) по източник. */
  lastTickRowsBySource: Record<ReconciliationRowSource, number> | null
  /** Прегледани редове (вкл. вече начислените) по източник — ограничени от maxExaminedRows. */
  lastTickExaminedBySource: Record<ReconciliationRowSource, number> | null
  /** Интервалът, по който е филтрирано (null = без филтър/пропуснат tick). */
  lastTickEventWindow: ReconciliationEventWindow | null
}

export type CampaignCreditReconciliationJob = {
  start: () => void
  stop: () => void
  /** Връща Promise, await-able за тестове/ръчно извикване. */
  tickNow: () => Promise<void>
  getHealth: () => CampaignCreditReconciliationHealth
  close: () => void
}

export type CampaignCreditReconciliationJobDeps = {
  databaseFilePath: string
  campaignCreditStore: CampaignCreditStore
  intervalMs?: number
  lookbackHours?: number
  limit?: number
  now?: () => Date
  /**
   * Callback-ът връща Promise-а на tick-а (никога rejected — runTick() хваща
   * грешките), за да може timing wrapper-ът (index.ts timedSetInterval) да
   * отчете цялото async времетраене в jobAsync.
   */
  setInterval?: (fn: () => unknown, ms: number) => ReturnType<typeof globalThis.setInterval>
  clearInterval?: (id: ReturnType<typeof globalThis.setInterval>) => void
  /** Отлагане на първия tick след start() (default 30 s) — виж start(). */
  initialDelayMs?: number
  setTimeout?: (fn: () => unknown, ms: number) => ReturnType<typeof globalThis.setTimeout>
  clearTimeout?: (id: ReturnType<typeof globalThis.setTimeout>) => void
  /**
   * Фаза 5 — инжектирана зависимост (не статичен import, виж доc коментара
   * най-отгоре за circular-import rationale). index.ts подава
   * campaignPurchaseHooks.js::reconcileMissingPurchaseCampaignCredits тук.
   * Optional — ако не е подадена (напр. по-стари тестове), purchase
   * reconciliation просто не се изпълнява в тоя job instance.
   */
  reconcilePurchases?: (
    databaseFilePath: string,
    campaignCreditStore: CampaignCreditStore,
    bounds: PurchaseReconciliationBounds,
  ) => Promise<PurchaseCampaignReconciliationResult>
  /**
   * Eligibility gate — index.ts подава campaignCreditStore.hasCreditCandidateCampaign.
   * false -> tick-ът пропуска историческите сканирания. Optional — без него
   * (напр. по-стари тестове със spy store) поведението е непроменено.
   */
  hasCreditCandidateCampaign?: () => boolean
  /**
   * Етап 2 (A) — index.ts подава campaignCreditStore.listCreditCandidateWindows.
   * Без него -> без филтър по прозореца (досегашното поведение). Грешка или
   * непарсваем период -> без филтър (fail-open).
   */
  getCreditCandidateWindows?: () => readonly { startsAt: string; effectiveEnd: string }[]
  /**
   * index.ts подава campaignCreditStore.getCreditScanHints — видовете маси,
   * приемани от кандидат-кампаниите (изчислява се веднъж на tick). Без него
   * или при грешка -> всички (fail-open, досегашното поведение).
   */
  getCreditScanHints?: () => CampaignCreditScanHints
  /**
   * index.ts подава campaignCreditStore.getCreditConfigFingerprint. С него job-ът
   * работи с верифицирани проходи (виж ReconciliationVerification); без него
   * или при грешка -> досегашният cursor + wrap (fail-open).
   */
  getCreditConfigFingerprint?: () => string
  /** Нов пълен проход най-рано толкова след началото на предходния завършен (default 6 ч). */
  reverifyAfterMs?: number
  /**
   * Подравняване на интервала към стенния часовник: tick-овете са в
   * offsetMs + k·intervalMs (UTC епоха), след първия tick (initialDelayMs).
   * Без него интервалът тръгва от start() (досегашното поведение).
   */
  intervalOffsetMs?: number
  /** Етап 2 (C) — бюджет на порция (default 50 реда / 20 ms). */
  maxRowsPerSlice?: number
  sliceBudgetMs?: number
  /** Етап 2 — прегледани редове на заявка (default 1000) и на tick за източник (default 20 000). */
  pageSize?: number
  maxExaminedRows?: number
  /** Монотонен часовник за измерване на порциите (default performance.now). */
  monotonicNowMs?: () => number
  /** Освобождаване на event loop-а между порциите (default setImmediate). */
  yieldToEventLoop?: () => Promise<void>
  /**
   * Мониторинг: продължителност на всяка порция (index.ts -> main-thread
   * timing 'job' група). Отделно от jobAsync, който мери целия tick
   * ВКЛЮЧИТЕЛНО паузите.
   */
  onSlice?: (durationMs: number) => void
}

const DEFAULT_RECONCILIATION_INTERVAL_MS = 300_000
const DEFAULT_RECONCILIATION_REVERIFY_AFTER_MS = 6 * 60 * 60 * 1000
const DEFAULT_RECONCILIATION_INITIAL_DELAY_MS = 30_000
const DEFAULT_RECONCILIATION_LIMIT = 500
const DEFAULT_RECONCILIATION_MAX_ROWS_PER_SLICE = 50
const DEFAULT_RECONCILIATION_SLICE_BUDGET_MS = 20

function defaultYieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => { setImmediate(resolve) })
}

function sanitizeReconciliationError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createCampaignCreditReconciliationJob(
  deps: CampaignCreditReconciliationJobDeps,
): CampaignCreditReconciliationJob {
  const intervalMs = deps.intervalMs ?? DEFAULT_RECONCILIATION_INTERVAL_MS
  const limit = deps.limit ?? DEFAULT_RECONCILIATION_LIMIT
  const now = deps.now ?? (() => new Date())
  const setTimer = deps.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms))
  const clearTimer = deps.clearInterval ?? ((id) => globalThis.clearInterval(id))
  const initialDelayMs = deps.initialDelayMs ?? DEFAULT_RECONCILIATION_INITIAL_DELAY_MS
  const setInitialTimer = deps.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms))
  const clearInitialTimer = deps.clearTimeout ?? ((id) => globalThis.clearTimeout(id))

  let intervalId: ReturnType<typeof globalThis.setInterval> | null = null
  let initialTimeoutId: ReturnType<typeof globalThis.setTimeout> | null = null
  let inFlight = false
  let stopped = false
  let lastTickAt: string | null = null
  let lastSuccessAt: string | null = null
  let lastError: string | null = null
  let lastBelotResult: BelotCampaignReconciliationResult | null = null
  let lastLudoResult: LudoCampaignReconciliationResult | null = null
  let lastSvaraResult: SvaraCampaignReconciliationResult | null = null
  let lastDominoResult: DominoCampaignReconciliationResult | null = null
  let lastPurchaseResult: PurchaseCampaignReconciliationResult | null = null
  let lastSkipReason: CampaignCreditReconciliationHealth['lastSkipReason'] = null
  let alignTimeoutId: ReturnType<typeof globalThis.setTimeout> | null = null
  const reverifyAfterMs = deps.reverifyAfterMs ?? DEFAULT_RECONCILIATION_REVERIFY_AFTER_MS
  // Верифицирани проходи (виж ReconciliationVerification): състоянието е в
  // паметта — нов процес = нов проход; празнене = нов проход при следващия tick.
  const passState = new Map<ReconciliationSourceType, ReconciliationPassState>()

  function logPassEvent(event: ReconciliationPassEvent): void {
    console.log(
      event.kind === 'started'
        ? `[campaign-credit-reconciliation] verification pass started source=${event.source} reason=${event.reason}`
        : `[campaign-credit-reconciliation] verification pass completed source=${event.source}`,
    )
  }

  // Eligibility gate: без кандидат-кампания всеки сканиран ред би завършил с
  // no_eligible_campaign (credited=0), а самото сканиране (нова DatabaseSync
  // връзка, исторически ledger заявки, ~1600 транзакции) блокира event loop-а
  // за секунди на всеки 5 минути. Пропускането не мести cursor-ите — при нова
  // кандидат-кампания обработката продължава оттам, където е спряла. Грешка в
  // проверката -> fail-open (досегашното пълно сканиране). Логва се само при
  // смяна на решението, не на всеки tick.
  type GateDecision = 'execute' | 'skip' | 'check_failed'
  let lastGateDecision: GateDecision | null = null

  function decideGate(): GateDecision {
    if (deps.hasCreditCandidateCampaign === undefined) return 'execute'
    try {
      return deps.hasCreditCandidateCampaign() ? 'execute' : 'skip'
    } catch (error) {
      if (lastGateDecision !== 'check_failed') {
        console.error('[campaign-credit-reconciliation] eligibility check failed; running full reconciliation (fail-open)', error)
      }
      return 'check_failed'
    }
  }

  function recordGateDecision(decision: GateDecision): void {
    if (decision === 'skip' && lastGateDecision !== 'skip') {
      console.log('[campaign-credit-reconciliation] no credit-eligible campaign (active or non-archived finished/stopped); skipping historical scans')
    } else if (decision === 'execute' && lastGateDecision === 'skip') {
      console.log('[campaign-credit-reconciliation] credit-eligible campaign found; resuming historical scans')
    }
    lastGateDecision = decision
  }

  // Етап 2 (A) — интервал за сканиране от периодите на кандидат-кампаниите.
  // Логва се само при смяна (не на всеки tick).
  let lastWindowLogKey: string | null = null

  function decideEventWindow(): { skip: true } | { skip: false; window: ReconciliationEventWindow | undefined } {
    if (deps.getCreditCandidateWindows === undefined) return { skip: false, window: undefined }
    let decision: ReconciliationEventWindowDecision
    try {
      decision = computeReconciliationEventWindow(deps.getCreditCandidateWindows())
    } catch (error) {
      decision = { kind: 'unbounded', reason: 'window_lookup_failed' }
      if (lastWindowLogKey !== 'unbounded:window_lookup_failed') {
        console.error('[campaign-credit-reconciliation] campaign window lookup failed; scanning without window filter (fail-open)', error)
      }
    }
    const logKey = decision.kind === 'range'
      ? `range:${decision.window.fromInclusive}:${decision.window.toExclusive}`
      : decision.kind === 'unbounded' ? `unbounded:${decision.reason}` : 'none'
    if (logKey !== lastWindowLogKey) {
      if (decision.kind === 'range') {
        console.log(`[campaign-credit-reconciliation] scan window [${decision.window.fromInclusive}, ${decision.window.toExclusive})`)
      } else if (decision.kind === 'unbounded' && decision.reason !== 'window_lookup_failed') {
        console.warn(`[campaign-credit-reconciliation] scan window disabled (${decision.reason}); scanning without window filter (fail-open)`)
      }
      lastWindowLogKey = logKey
    }
    if (decision.kind === 'none') return { skip: true }
    return { skip: false, window: decision.kind === 'range' ? decision.window : undefined }
  }

  // Етап 2 (C) — порции.
  const maxRowsPerSlice = deps.maxRowsPerSlice ?? DEFAULT_RECONCILIATION_MAX_ROWS_PER_SLICE
  const sliceBudgetMs = deps.sliceBudgetMs ?? DEFAULT_RECONCILIATION_SLICE_BUDGET_MS
  const monotonicNowMs = deps.monotonicNowMs ?? (() => performance.now())
  const yieldToEventLoop = deps.yieldToEventLoop ?? defaultYieldToEventLoop
  let lastTickDurationMs: number | null = null
  let lastTickStats: ReconciliationSliceStats | null = null
  let lastTickEventWindow: ReconciliationEventWindow | null = null
  let tickEventWindow: ReconciliationEventWindow | null = null

  async function runTickBody(slicer: ReconciliationSliceController): Promise<void> {
    if (!isCampaignsFeatureEnabled()) return
    const gateDecision = decideGate()
    recordGateDecision(gateDecision)
    if (gateDecision === 'skip') {
      lastSkipReason = 'no_credit_candidate_campaign'
      return
    }
    // Кандидатът може да е изчезнал между gate-а и тук (архивиране) — същото
    // пропускане, без cursor промени.
    const windowDecision = decideEventWindow()
    if (windowDecision.skip) {
      lastSkipReason = 'no_credit_candidate_campaign'
      return
    }
    lastSkipReason = null
    const eventWindow = windowDecision.window
    tickEventWindow = eventWindow ?? null
    let scanHints: CampaignCreditScanHints | undefined
    try {
      scanHints = deps.getCreditScanHints?.()
    } catch (error) {
      scanHints = undefined
      console.error('[campaign-credit-reconciliation] scan hints lookup failed; scanning all table kinds (fail-open)', error)
    }
    let verification: ReconciliationVerification | undefined
    if (deps.getCreditConfigFingerprint !== undefined) {
      try {
        verification = { fingerprint: deps.getCreditConfigFingerprint(), nowMs: now().getTime(), reverifyAfterMs, state: passState, onPass: logPassEvent }
      } catch (error) {
        verification = undefined
        console.error('[campaign-credit-reconciliation] config fingerprint failed; using cursor + wrap scanning (fail-open)', error)
      }
    }
    const belotResult = await reconcileMissingBelotCampaignCredits(
      deps.databaseFilePath, deps.campaignCreditStore, { limit, useDurableCursor: true, eventWindow, slicer, pageSize: deps.pageSize, maxExaminedRows: deps.maxExaminedRows, scanHints, verification },
    )
    lastBelotResult = belotResult
    if (stopped) return
    await slicer.checkpoint()
    const ludoResult = await reconcileMissingLudoCampaignCredits(
      deps.databaseFilePath, deps.campaignCreditStore, { limit, useDurableCursor: true, eventWindow, slicer, pageSize: deps.pageSize, maxExaminedRows: deps.maxExaminedRows, scanHints, verification },
    )
    lastLudoResult = ludoResult
    if (stopped) return
    await slicer.checkpoint()
    const svaraResult = await reconcileMissingSvaraCampaignCredits(
      deps.databaseFilePath, deps.campaignCreditStore, { limit, useDurableCursor: true, eventWindow, slicer, pageSize: deps.pageSize, maxExaminedRows: deps.maxExaminedRows, scanHints, verification },
    )
    lastSvaraResult = svaraResult
    if (stopped) return
    await slicer.checkpoint()
    const dominoResult = await reconcileMissingDominoCampaignCredits(
      deps.databaseFilePath, deps.campaignCreditStore, { limit, useDurableCursor: true, eventWindow, slicer, pageSize: deps.pageSize, maxExaminedRows: deps.maxExaminedRows, scanHints, verification },
    )
    lastDominoResult = dominoResult
    if (stopped) return
    await slicer.checkpoint()
    const purchaseResult = deps.reconcilePurchases
      ? await deps.reconcilePurchases(deps.databaseFilePath, deps.campaignCreditStore, { limit, eventWindow, slicer, pageSize: deps.pageSize, maxExaminedRows: deps.maxExaminedRows, verification })
      : null
    lastPurchaseResult = purchaseResult
    // Грешка при начисляване (напр. временен SQLITE_BUSY): cursor-ът вече е минал
    // реда, затова следващият tick започва нов проход и опитва пак (идемпотентно).
    const failedInTick = belotResult.failed + ludoResult.failed + svaraResult.failed + dominoResult.failed
      + (purchaseResult === null ? 0 : purchaseResult.coin.failed + purchaseResult.bundle.failed + purchaseResult.vip.failed)
    if (failedInTick > 0) passState.clear()
    if (svaraResult.scanned > 0) {
      console.log(
        `[campaign-credit-reconciliation] svara scanned=${svaraResult.scanned} credited=${svaraResult.credited} skippedInvalid=${svaraResult.skippedInvalid} failed=${svaraResult.failed} wrapped=${svaraResult.cursorWrapped ? 1 : 0}`,
      )
    }
    if (dominoResult.scanned > 0) {
      console.log(
        `[campaign-credit-reconciliation] domino scanned=${dominoResult.scanned} credited=${dominoResult.credited} skippedInvalid=${dominoResult.skippedInvalid} failed=${dominoResult.failed} wrapped=${dominoResult.cursorWrapped ? 1 : 0}`,
      )
    }
    if (belotResult.scanned > 0 || ludoResult.scanned > 0) {
      console.log(
        `[campaign-credit-reconciliation] belot scanned=${belotResult.scanned} credited=${belotResult.credited} skippedInsufficientStakeInfo=${belotResult.skippedInsufficientStakeInfo} failed=${belotResult.failed} wrapped=${belotResult.cursorWrapped ? 1 : 0} | ludo scanned=${ludoResult.scanned} credited=${ludoResult.credited} failed=${ludoResult.failed} wrapped=${ludoResult.cursorWrapped ? 1 : 0}`,
      )
    }
    if (purchaseResult !== null && (purchaseResult.coin.scanned > 0 || purchaseResult.bundle.scanned > 0 || purchaseResult.vip.scanned > 0)) {
      console.log(
        `[campaign-credit-reconciliation] coin scanned=${purchaseResult.coin.scanned} credited=${purchaseResult.coin.credited} failed=${purchaseResult.coin.failed} wrapped=${purchaseResult.coin.cursorWrapped ? 1 : 0} | bundle scanned=${purchaseResult.bundle.scanned} credited=${purchaseResult.bundle.credited} failed=${purchaseResult.bundle.failed} wrapped=${purchaseResult.bundle.cursorWrapped ? 1 : 0} | vip scanned=${purchaseResult.vip.scanned} credited=${purchaseResult.vip.credited} failed=${purchaseResult.vip.failed} wrapped=${purchaseResult.vip.cursorWrapped ? 1 : 0}`,
      )
    }
  }

  function runTick(): Promise<void> {
    if (stopped || inFlight) return Promise.resolve()
    inFlight = true
    lastTickAt = now().toISOString()
    tickEventWindow = null
    // Първата порция започва тук — в синхронната част на timer callback-а.
    const tickStartedAt = monotonicNowMs()
    const slicer = createReconciliationSliceController({
      maxRowsPerSlice,
      sliceBudgetMs,
      nowMs: monotonicNowMs,
      yieldToEventLoop,
      isAborted: () => stopped,
      onSlice: deps.onSlice,
    })
    return runTickBody(slicer)
      .then(() => {
        // Прекъснат от stop() tick не е "успешен", но не е и грешка.
        if (!stopped) lastSuccessAt = new Date().toISOString()
        lastError = null
      })
      .catch((error: unknown) => {
        lastError = sanitizeReconciliationError(error)
        console.error('[campaign-credit-reconciliation] tick failed', error)
      })
      .finally(() => {
        lastTickStats = slicer.finish()
        lastTickDurationMs = Math.max(0, monotonicNowMs() - tickStartedAt)
        lastTickEventWindow = tickEventWindow
        inFlight = false
      })
  }

  function roundMs(value: number): number {
    return Math.round(value * 100) / 100
  }

  function start(): void {
    if (intervalId !== null || alignTimeoutId !== null) return
    stopped = false
    // Performance fix A — първият tick НЕ се изпълнява в startup event-loop
    // итерацията (production: ~7 s синхронна работа там блокираше worker
    // assign ACK-овете). Реален setTimeout с отлагане, не microtask/
    // nextTick/setImmediate (setImmediate се изпълнява в check phase на СЪЩАТА
    // итерация, преди poll pass-а с ACK-овете). Отлагането е безопасно:
    // изходните ledger-и са durable, а credit-ите — идемпотентни.
    // Callback-ите връщат Promise-а на runTick() (вместо `void`), за да
    // отчете timing wrapper-ът и async частта (след await import) в jobAsync.
    // runTick() не reject-ва (catch вътре) и пази inFlight guard-а.
    initialTimeoutId = setInitialTimer(() => {
      initialTimeoutId = null
      return runTick()
    }, initialDelayMs)
    if (typeof initialTimeoutId === 'object' && initialTimeoutId !== null && 'unref' in initialTimeoutId) {
      ;(initialTimeoutId as { unref: () => void }).unref()
    }
    if (deps.intervalOffsetMs === undefined) {
      intervalId = setTimer(() => runTick(), intervalMs)
      if (typeof intervalId === 'object' && intervalId !== null && 'unref' in intervalId) {
        ;(intervalId as { unref: () => void }).unref()
      }
    } else {
      // Подравняване към стенния часовник: интервалът тръгва в следващия слот
      // (offsetMs + k·intervalMs), не от момента на start().
      alignTimeoutId = setInitialTimer(() => {
        alignTimeoutId = null
        intervalId = setTimer(() => runTick(), intervalMs)
        if (typeof intervalId === 'object' && intervalId !== null && 'unref' in intervalId) {
          ;(intervalId as { unref: () => void }).unref()
        }
        return runTick()
      }, msUntilNextSlot(now().getTime(), intervalMs, deps.intervalOffsetMs))
      if (typeof alignTimeoutId === 'object' && alignTimeoutId !== null && 'unref' in alignTimeoutId) {
        ;(alignTimeoutId as { unref: () => void }).unref()
      }
    }
  }

  function stop(): void {
    stopped = true
    if (initialTimeoutId !== null) {
      clearInitialTimer(initialTimeoutId)
      initialTimeoutId = null
    }
    if (alignTimeoutId !== null) {
      clearInitialTimer(alignTimeoutId)
      alignTimeoutId = null
    }
    if (intervalId !== null) {
      clearTimer(intervalId)
      intervalId = null
    }
  }

  return {
    start,
    stop,
    tickNow: () => runTick(),
    getHealth: () => ({
      state: stopped ? 'stopped' : intervalId === null && alignTimeoutId === null ? 'idle' : 'running',
      inFlight,
      lastTickAt,
      lastSuccessAt,
      lastError,
      lastBelotResult,
      lastLudoResult,
      lastSvaraResult,
      lastDominoResult,
      lastPurchaseResult,
      lastSkipReason,
      lastTickDurationMs: lastTickDurationMs === null ? null : roundMs(lastTickDurationMs),
      lastTickMaxSliceMs: lastTickStats === null ? null : roundMs(lastTickStats.maxSliceMs),
      lastTickSlices: lastTickStats === null ? null : lastTickStats.slices,
      lastTickBusyMs: lastTickStats === null ? null : roundMs(lastTickStats.busyMs),
      lastTickMaxSqlMs: lastTickStats === null ? null : roundMs(lastTickStats.maxSqlMs),
      lastTickMaxSqlLabel: lastTickStats === null ? null : lastTickStats.maxSqlLabel,
      lastTickSqlTotalMs: lastTickStats === null ? null : roundMs(lastTickStats.sqlTotalMs),
      lastTickRowsBySource: lastTickStats === null ? null : { ...lastTickStats.rowsBySource },
      lastTickExaminedBySource: lastTickStats === null ? null : { ...lastTickStats.examinedBySource },
      lastTickEventWindow,
    }),
    close: () => stop(),
  }
}

// Campaign Credit Store — Фаза 2 на системата "Кампании": начисляване на
// тематични единици от игри/покупки/административни корекции, проверка на
// наградни прагове и СЛУЖЕБНО (платформата финансира, никой друг профил не
// се дебитира) предоставяне на награди (жълтици/VIP дни/подарък от избрания
// marketing профил на кампанията) + durable popup известие.
//
// Транзакционен модел: собствена DatabaseSync connection + busy_timeout
// (mirror на campaignsStore.ts/vipStore.ts/giftItemStore.ts). ЦЯЛОТО
// начисляване + threshold check + reward granting + claim + notification е
// ЕДНА `BEGIN IMMEDIATE` ... `COMMIT` транзакция (viж runInTransaction).
// Критично: НЕ викаме vipStore.grantVip()/giftItemStore.sendGiftItem()/
// missionStore.claimMissionReward() тук — всяка от тях отваря СОБСТВЕНА
// BEGIN/COMMIT върху СОБСТВЕНА connection (доказано при проектирането на
// плана), затова reward-предоставянето по-долу е REIMPLEMENTED inline върху
// ТАЗИ connection, mirror на establishния bundlePurchaseStore.ts паттерн
// ("reimplement локалната логика, не викай друг store отвътре на транзакция").
// VIP calendar math се преизползва чрез чисто импортираната addCalendarInterval
// (pure функция, без DB достъп) от vipStore.ts — не се дублира ръчно.
//
// Служебно финансиране (одобрено бизнес решение, Фаза 2 §1): жълтиците и VIP
// дните идват директно от платформата (просто INSERT/UPDATE, без debit на
// друг профил). Подаръкът се "подарява" от името на кампанийния marketing
// профил (sender_profile_id в gift_item_transactions), но БЕЗ да го дебитира,
// без block-check, без да пипа дневния лимит на yellowCoinGiftStore.ts (тя е
// отделен, несвързан механизъм за coin-gifting, не gift-item catalog
// изпращане) и без да изисква приятелство.
//
// Изчисляване на единиците (§3): caller-ите подават СУРОВИ факти за
// събитието (stakeAmount / packageKey), НЕ готово units количество —
// campaign_earn_rules/campaign_package_earn_rules се четат ТУК, вътре в
// същата транзакция, след резолюция на кампанията (earn rules са per-
// campaign, затова lookup-ът логично следва campaign resolution, не я
// предхожда). Липсваща конфигурация за даден залог/пакет -> 0 единици
// (валидно, преднамерено "admin не е задал ставка", не грешка) — ledger
// редът ВСЕ ПАК се пише (с units_amount=0), за да е retry-идемпотентен.

import { createHash, randomUUID } from 'node:crypto'
import { addCalendarInterval, type VipInterval } from '../db/vipStore.js'
import { dbDateToUtc } from '../db/dbDate.js'
import { escapeSqlLikePattern } from '../db/normalizeProfileIdentityText.js'
import type { CampaignTableKind } from './campaignTableKind.js'
import { isCampaignTableKindEligible } from './campaignTableKind.js'
import {
  campaignRuleTimelineSets,
  createCampaignRuleSetReader,
  decideCampaignGameCredit,
  serializeCampaignEarnRuleSet,
  type CampaignGameKind,
} from './campaignEarnRuleSet.js'
import { describeCampaignEarnHint } from './campaignEarnHint.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

export type CampaignEventSourceType = 'belot_win' | 'ludo_win' | 'svara_win' | 'domino_win' | 'package_purchase' | 'admin_adjustment'

export type CampaignGameSourceType = 'belot_win' | 'ludo_win' | 'svara_win' | 'domino_win'

export type CreditGameOrPurchaseEventInput =
  // didWin е ЗАДЪЛЖИТЕЛЕН за игрови събития — "Само при победа" checkbox
  // (campaign_earn_rules.credit_mode) се решава ТУК, в resolveUnitsAmountForEvent,
  // не от caller-а (campaignGameHooks.ts вече не филтрира по win/loss преди
  // извикването — подава ВСЕКИ допустим реален участник, за да работи
  // 'all_participants' режимът; 'winner_only' си остава 0 единици за
  // губещите, точно както по-рано просто не бяха извиквани).
  // tableKind — действителният сървърен вид на масата (campaignTableKind.ts);
  // null/липсва = неизвестен (допустим само за стара кампания без филтър).
  | {
      profileId: string
      sourceType: CampaignGameSourceType
      sourceId: string
      eventAt: Date
      stakeAmount: number
      didWin: boolean
      tableKind?: CampaignTableKind | null
    }
  | { profileId: string; sourceType: 'package_purchase'; sourceId: string; eventAt: Date; packageKey: string }

/** Един мач, всички участници — creditMatchParticipants (една транзакция на мач). */
export type CreditMatchParticipantsInput = {
  sourceType: CampaignGameSourceType
  sourceId: string
  eventAt: Date
  stakeAmount: number
  tableKind: CampaignTableKind | null
  participants: ReadonlyArray<{ profileId: string; didWin: boolean }>
}

/**
 * Уреден (изплатен) платен мач на „Свара“ — фактите за начисляването, еднакви
 * за незабавната и повторната обработка: svara_match_finance (status='paid',
 * участници, победител, фиксиран вход) + svara_match_snapshots.finished_at
 * (действителният момент на приключване — по него се определя периодът).
 */
export type SvaraSettledMatchForCampaign = {
  matchId: string
  entryFee: number
  participants: string[]
  winnerProfileId: string
  finishedAt: Date
  /**
   * R22–R24: победителят е бил управляван от заместващ бот. Наградата в жълтици е при реалния профил; за кампаниите той е УЧАСТНИК без победа (campaignDidWin): „Само при победа“ не го начислява,
   * „Всички участници“ — го начислява като всеки друг (еднакво във всички игри). Четат се САМО от svara_match_finance (не от snapshot-а).
   */
  winnerControlledByBot: boolean
}

/**
 * Видът начисление в справката „спечелени единици“ по вид игра на съобщението request_campaign_match_credit (gameKind → source_type на ledger-а). Единствено място на съпоставянето —
 * протоколът добавя вид игра тук, без да пипа обработчика на съобщението.
 */
export function campaignGameSourceTypeOfGameKind(gameKind: 'belot' | 'ludo' | 'svara' | 'domino'): CampaignGameSourceType {
  return gameKind === 'belot' ? 'belot_win' : gameKind === 'svara' ? 'svara_win' : gameKind === 'domino' ? 'domino_win' : 'ludo_win'
}

/**
 * ЕДНО общо решение „печели ли профилът за кампаниите“ за ВСИЧКИ игри (Белот, „Не се сърди човече“, „Свара“, „Домино“): победа на профила (индивидуален резултат или резултат на отбора, по правилата на играта)
 * И профилът НЕ е бил управляван от бот в мига на приключването. Управляваният от бот остава УЧАСТНИК: изигран мач, прогрес на нивото и мисии/кампании за УЧАСТИЕ („Всички участници“) се начисляват както
 * на всеки друг, а победата, мисията за победа и кампанията за победа („Само при победа“) — не. Решението е по профил (при Белот — по място): човешкият партньор на заместения получава победата си.
 * Същото правило се прилага от незабавното начисляване, повторната обработка и готовността за архивиране — нищо не се решава на две места.
 */
export function campaignDidWin(outcomeWon: boolean, controlledByBot: boolean): boolean {
  return outcomeWon === true && controlledByBot !== true
}

/** „Домино“: участникът печели САМО ако е победителят И не е бил управляван от бот при приключването (частен случай на campaignDidWin). */
export function isDominoCampaignWin(profileId: string, winnerProfileId: string, winnerControlledByBot: boolean): boolean {
  return campaignDidWin(profileId === winnerProfileId, winnerControlledByBot)
}

/**
 * Подсказка за повторната обработка: кои видове маси приема ПОНЕ ЕДНА
 * кандидат-кампания (по всички нейни версии). Ред с вид, който никоя не
 * приема, винаги завършва без запис (table_kind_excluded/no_eligible_campaign)
 * — сканирането може да го прескочи. Надмножество по конструкция.
 */
export type CampaignCreditScanHints = {
  acceptsPrivate: boolean
  acceptsRandom: boolean
  acceptsUnknown: boolean
}

export const PERMISSIVE_CAMPAIGN_CREDIT_SCAN_HINTS: CampaignCreditScanHints = {
  acceptsPrivate: true,
  acceptsRandom: true,
  acceptsUnknown: true,
}

export type ManualAdjustmentInput = {
  campaignId: string
  profileId: string
  unitsDelta: number
  reason: string
  adminProfileId: string
}

export type GrantedRewardSummary =
  | { type: 'yellow_coins'; amount: number }
  | { type: 'vip_days'; interval: VipInterval; activeUntil: string }
  | { type: 'gift_item'; giftItemId: string; name: string; imageUrl: string; senderDisplayName: string }

export type SkippedRewardSummary = {
  tierRewardId: string
  rewardType: 'gift_item'
  reason: 'invalid_sender' | 'sender_equals_recipient' | 'gift_item_unavailable'
}

/**
 * Фаза 9 — точният замразен snapshot на durable notification реда,
 * записан (ако изобщо е записан, виж `notification: null` по-долу) в СЪЩАТА
 * транзакция от creditCore/retryPendingGiftReward. Експозира се нагоре от
 * `CreditCampaignUnitsResult`/`RetryPendingGiftRewardResult`, за да могат
 * caller-ите в index.ts (campaignGameHooks.ts/campaignPurchaseHooks.ts call
 * sites) да push-нат realtime WS известие към играча, ако е online В
 * МОМЕНТА на предоставянето — без caller-ите да дублират payload-изграждащата
 * логика (виж doc коментара на insertNotificationStatement.run по-долу).
 */
export type CampaignRewardNotificationPayload = {
  campaignName: string
  unitNameSingular: string
  unitNamePlural: string
  /** Иконата на единицата (за поздравителния popup). Липсва в по-стари редове — listPendingNotifications я допълва от campaigns. */
  unitIconUrl?: string | null
  unitsTotal: number
  rewards: GrantedRewardSummary[]
}

function withUnitIconUrl(payload: CampaignRewardNotificationPayload, campaignUnitIconUrl: string | null): CampaignRewardNotificationPayload {
  if (typeof payload.unitIconUrl === 'string' && payload.unitIconUrl.length > 0) return payload
  return { ...payload, unitIconUrl: campaignUnitIconUrl }
}

export type CampaignRewardNotificationForPush = {
  notificationId: string
  campaignId: string
  payload: CampaignRewardNotificationPayload
}

export type CreditCampaignUnitsResult =
  | {
      ok: true
      campaignId: string
      alreadyCredited: boolean
      unitsCredited: number
      unitsTotal: number
      grantedRewards: GrantedRewardSummary[]
      skippedRewards: SkippedRewardSummary[]
      /** non-null САМО когато ТОЧНО тая извикване реално записа нов durable notification ред (granted.length>0, !alreadyCredited). */
      notification: CampaignRewardNotificationForPush | null
    }
  // 'not_winner' — "Само при победа" (credit_mode='winner_only', default):
  // правило СЪЩЕСТВУВА за тая игра+залог, но входът didWin=false. Чисто
  // skip, НЕ пише ledger/totals ред (запазва точно досегашното поведение:
  // преди "Само при победа" checkbox-а, caller-ите просто НЕ викаха
  // creditCampaignUnits за губещи, значи нямаше изобщо ред — не 0-единичен
  // ред, mirror на "липсваща конфигурация" прецедента). Третира се като
  // ОЧАКВАН, не грешка резултат навсякъде, където 'no_eligible_campaign'/
  // 'ineligible_profile' вече се третират така.
  // 'table_kind_excluded' — глобалният филтър на кампанията не допуска вида
  // маса на мача (или видът е неизвестен при кампания с филтър). Също
  // очакван изход без запис.
  | { ok: false; reason: 'no_eligible_campaign' | 'campaign_already_archived' | 'negative_total_rejected' | 'ineligible_profile' | 'not_winner' | 'table_kind_excluded' }

/** Очакван (не грешка) отказ — без запис и без лог за грешка. */
export function isExpectedCampaignCreditSkip(reason: string): boolean {
  return reason === 'no_eligible_campaign' || reason === 'ineligible_profile' || reason === 'not_winner' || reason === 'table_kind_excluded'
}

export type CampaignRewardNotificationSnapshot = {
  notificationId: string
  campaignId: string
  status: 'pending' | 'acknowledged'
  payload: unknown
  createdAt: string
  acknowledgedAt: string | null
}

export type AcknowledgeNotificationResult =
  | { ok: true }
  | { ok: false; reason: 'notification_not_found' | 'not_owner' }

export type PendingGiftRewardGap = {
  campaignId: string
  profileId: string
  tierRewardId: string
  giftItemId: string
  thresholdUnits: number
}

export type RetryPendingGiftRewardResult =
  | { ok: true; alreadyClaimed: boolean; summary: GrantedRewardSummary | null; notification: CampaignRewardNotificationForPush | null }
  | { ok: false; reason: 'campaign_not_found' | 'tier_reward_not_found' | 'invalid_sender' | 'sender_equals_recipient' | 'gift_item_unavailable' }

/**
 * Фаза 6 (Белот End Game "спечелени тематични единици") — точният,
 * действително начислен резултат за КОНКРЕТЕН мач, не натрупания профилен
 * total (виж task spec §4: "Не използвай общия натрупан брой"). campaignId
 * тук е ОРИГИНАЛНИЯТ campaign_unit_ledger.campaign_id ред, никога "текущата
 * активна кампания" (§6) — коректен дори кампанията да е приключила/
 * архивирана между начисляването и прочитането.
 */
export type MatchCreditSnapshot = {
  campaignId: string
  campaignName: string
  unitNameSingular: string
  unitNamePlural: string
  unitIconUrl: string | null
  unitsAmount: number
}

/**
 * Фаза 8 (профилен popup "Кампании под Ранг" + "Виж всички награди" +
 * последна приключила кампания) — read-only изгледни типове. `status` тук е
 * UI-ниво разлика между "праг все още не е достигнат" (locked), "праг е
 * достигнат, но ИМЕННО тая награда още няма campaign_reward_claims ред"
 * (pending — почти изключително gift-item доставки, неуспели веднъж, виж
 * grantCampaignGiftItemInline по-горе) и "действително предоставена"
 * (granted) — виж task spec §3: "Не бъркай достигнат праг с успешно
 * предоставена награда."
 */
export type CampaignProfileTierRewardStatus = 'granted' | 'pending' | 'locked'

export type CampaignProfileTierRewardView =
  | { rewardType: 'yellow_coins'; amount: number }
  | { rewardType: 'vip_days'; days: number }
  | { rewardType: 'gift_item'; giftItemId: string; name: string | null; imageUrl: string | null }

export type CampaignProfileTierRewardEntry = {
  tierRewardId: string
  reward: CampaignProfileTierRewardView
  status: CampaignProfileTierRewardStatus
}

export type CampaignProfileTierView = {
  tierId: string
  thresholdUnits: number
  rewards: CampaignProfileTierRewardEntry[]
}

export type ActiveCampaignProfileProgress = {
  campaignId: string
  campaignName: string
  unitNameSingular: string
  unitNamePlural: string
  unitIconUrl: string | null
  unitsTotal: number
  /** Всички прагове, възходящ ред по threshold_units — за "Виж всички награди" (§4). */
  tiers: CampaignProfileTierView[]
  /**
   * Първият праг (възходящ ред), който има ХОТЯ БИ една награда със статус
   * различен от 'granted' — покрива И "следващ непрекосен праг" (locked), И
   * "прекосен праг с още дължима награда" (pending), виж §3 doc коментара
   * по-горе. `null` = всички прагове са напълно предоставени ("Всички
   * награди са получени!", §3).
   */
  nextIncompleteTier: CampaignProfileTierView | null
  /** Описателният текст под брояча по действащите правила (campaignEarnHint.ts); null — не се показва. */
  earnHint: string | null
}

/**
 * Последна действително проведена (реално активирана поне веднъж, виж
 * campaign_activated filter-а в SQL-а по-долу) и вече приключила/спряна
 * кампания за даден профил (§6). Soft-delete (campaigns.deleted_at) НЕ я
 * крие тук — виж doc коментара при selectLastFinishedCampaignForProfileSummaryStatement.
 */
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

export type CampaignCreditCandidateWindow = {
  campaignId: string
  /** campaigns.starts_at (суров DB низ). */
  startsAt: string
  /** getEffectiveWindowEndIso(): ends_at, или моментът на campaign_stopped за спряна кампания. */
  effectiveEnd: string
}

export type CampaignCreditStore = {
  creditCampaignUnits: (input: CreditGameOrPurchaseEventInput) => CreditCampaignUnitsResult
  /**
   * Всички участници на един мач в ЕДНА транзакция (само ако поне един има
   * какво да запише — иначе без транзакция). Резултатите са в реда на
   * participants; семантиката за всеки е като creditCampaignUnits.
   */
  creditMatchParticipants: (input: CreditMatchParticipantsInput) => Array<{ profileId: string; result: CreditCampaignUnitsResult }>
  /** null — мачът не е уреден (status≠'paid'), няма победител или момент на приключване. */
  readSvaraSettledMatch: (matchId: string) => SvaraSettledMatchForCampaign | null
  /** Подсказка за сканирането (виж CampaignCreditScanHints). */
  getCreditScanHints: () => CampaignCreditScanHints
  /**
   * Отпечатък на всичко, от което зависи решението „начислява се / очакван отказ“
   * за кандидат-кампаниите: период, статус, ефективен край и правилата по версии.
   * Същият отпечатък = вече проверените редове дават същия резултат (виж
   * ReconciliationVerification в campaignGameHooks.ts).
   */
  getCreditConfigFingerprint: () => string
  /**
   * Евтина проверка само върху campaigns (без игрови ledger таблици): има ли
   * поне една кампания, която resolveCampaignForEvent() изобщо би могъл да
   * избере (CREDIT_CANDIDATE_CAMPAIGN_SQL). false означава, че ВСЯКО
   * creditCampaignUnits() извикване за game/purchase събитие ще върне
   * no_eligible_campaign/ineligible_profile — reconciliation job-ът ползва
   * това, за да пропусне историческите сканирания (виж campaignGameHooks.ts).
   */
  hasCreditCandidateCampaign: () => boolean
  /**
   * Етап 2 (филтър по прозореца) — периодите на ВСИЧКИ кандидат-кампании
   * (същия CREDIT_CANDIDATE_CAMPAIGN_SQL) с ЕФЕКТИВНИЯ край от
   * getEffectiveWindowEndIso() — точно стойностите, които
   * resolveCampaignForEvent() сравнява. Суровите DB низове се връщат
   * непроменени; reconciliation job-ът ги парсва по същия начин
   * (dbDateToUtc), за да изчисли по-широк безопасен интервал за сканиране.
   */
  listCreditCandidateWindows: () => CampaignCreditCandidateWindow[]
  applyManualAdjustment: (input: ManualAdjustmentInput) => CreditCampaignUnitsResult
  getProfileCampaignTotal: (campaignId: string, profileId: string) => number
  /**
   * Фаза 8 — пълният read-only изглед за профилния popup (активен прогрес +
   * прагове + последна приключила кампания), за КОНКРЕТЕН вече разрешен за
   * преглед (access-control е отговорност на caller-а — index.ts HTTP
   * handler, виж getProfileAccessDenial) profileId. Никакво начисляване или
   * страничен ефект — чисти SELECT-и. Безопасно за own ИЛИ чужд профил —
   * просто връща ТОЧНО тематичните данни на подадения profileId, без да
   * разкрива финансови журнали/admin настройки (§8/§9).
   */
  getProfileCampaignSummary: (profileId: string, options?: { includeDomino?: boolean }) => PlayerCampaignProfileSummary
  /**
   * Read-only lookup за ЕДИН конкретен (profileId, sourceType, sourceId)
   * campaign_unit_ledger ред — caller-ът (index.ts's WS handler) ВИНАГИ
   * подава server-resolved profileId от connection-а, никога client-подаден
   * (виж task spec §4 "не позволявай заявител да получава чужди лични
   * начисления"). Връща null при 0 units_amount (валидно "липсва rule"
   * изходно, не грешка — виж creditCore-а) ИЛИ при липсващ ред — caller-ът
   * не различава двата случая (виж CampaignMatchCreditResultMessage doc
   * коментара в messageTypes.ts).
   *
   * expectedEventAtIso — ЗАДЪЛЖИТЕЛНА anti-staleness проверка. Фаза 6.1
   * направи belot_win's source_id match-unique
   * (`${room.id}:v${stateVersion}`, виж campaignGameHooks.ts::
   * recordBelotMatchForCampaign), но ТОЗИ lookup приема sourceId параметъра
   * като голия roomId (caller-ът — index.ts's WS handler — не знае/не
   * подава stateVersion) и го съпоставя И срещу точно равенство (стари
   * legacy редове с голия room.id), И срещу `${sourceId}:v%` префикс (нови
   * scoped редове) — виж SQL-а по-долу. event_at остава задължителна
   * допълнителна проверка defense-in-depth: гарантира коректност дори за
   * старите legacy редове (точно равенство на sourceId сам по себе си не
   * различава мач 1 от мач 2 в същата стая, виж doc коментара в
   * messageTypes.ts).
   *
   * ФАЗА 7 — expectedEventAtIso вече е NULL-able: за sourceType='ludo_win'
   * sourceId (snapshot.matchId) е ВЕЧЕ match-unique при самото създаване
   * (randomUUID() per match, никога преизползван — за разлика от Белот
   * room.id при "Играй пак") — event_at anti-staleness проверка просто не е
   * нужна там. `null` означава "пропусни event_at филтъра, точното
   * sourceId съвпадение е достатъчно"; за 'belot_win' caller-ът ПРОДЪЛЖАВА
   * да подава реална стойност (непроменено поведение).
   */
  getMatchCreditSnapshot: (
    profileId: string,
    sourceType: CampaignGameSourceType,
    sourceId: string,
    expectedEventAtIso: string | null,
  ) => MatchCreditSnapshot | null
  listPendingNotifications: (profileId: string) => CampaignRewardNotificationSnapshot[]
  acknowledgeNotification: (notificationId: string, profileId: string) => AcknowledgeNotificationResult
  /**
   * Всички due-и-незаявени gift-item награди (threshold_units <= текущия
   * total на играча), независимо от archived_at на кампанията — веднъж
   * прекосен прагът, задължението за наградата е исторически факт и трябва
   * да остане разрешимо дори след архивиране (§2 от задачата за корекции).
   * Скениране за admin/бъдещ reconciliation UI — не пипа ledger/totals.
   */
  listPendingGiftRewardGaps: (campaignId?: string) => PendingGiftRewardGap[]
  /**
   * Еднократен, идемпотентен опит за предоставяне на КОНКРЕТНА пропусната
   * gift-item награда (напр. след като admin е сменил невалидния marketing
   * подател). Никога не пипа campaign_unit_ledger/campaign_profile_totals
   * (единиците са вече начислени — това само довършва ДОСТАВКАТА).
   * alreadyClaimed=true при replay (вече предоставена междувременно) — без
   * повторен debit/grant. Успешен retry създава нормалното "получи награда"
   * известие; неуспешен retry НЕ създава известие за пропусната награда
   * (§2: "не трябва да... създава известие за неполучена награда").
   */
  retryPendingGiftReward: (campaignId: string, profileId: string, tierRewardId: string) => RetryPendingGiftRewardResult
  close: () => void
}

type CampaignRow = {
  campaign_id: string
  name: string
  status: string
  starts_at: string
  ends_at: string
  unit_name_singular: string
  unit_name_plural: string
  gift_sender_profile_id: string | null
  unit_icon_url: string | null
  archived_at: string | null
}

type TierRewardDueRow = {
  tier_reward_id: string
  threshold_units: number
  reward_type: string
  reward_payload_json: string
}

function toSqliteDateTimeString(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ')
}

class NegativeTotalRejectedError extends Error {
  constructor() {
    super('negative_total_rejected')
  }
}

// Кампании, които могат да получат game/purchase начисление: active, както и
// finished/stopped до архивирането им (закъснели начисления в прозореца им).
// draft/scheduled и архивираните никога. deleted_at нарочно НЕ участва
// (непроменено поведение). Единствен източник за selectCandidateCampaigns и
// hasCreditCandidateCampaign — двете не бива да се разминават.
const CREDIT_CANDIDATE_CAMPAIGN_SQL = `archived_at IS NULL AND status IN ('active', 'finished', 'stopped')`

/**
 * Общ парсер за реда на уреден мач на „Свара“ (незабавно начисляване и
 * повторна обработка ползват ЕДНИ И СЪЩИ колони → еднакви факти). Невалиден
 * ред → null (не се начислява; никога не се измислят стойности).
 */
export function parseSvaraSettledMatchRow(row: {
  match_id: string
  participants_json: string
  winner_profile_id: string | null
  entry_fee: unknown
  finished_at: string | null
  winner_controlled_by_bot?: number | null
}): SvaraSettledMatchForCampaign | null {
  let participants: unknown
  try {
    participants = JSON.parse(row.participants_json)
  } catch {
    return null
  }
  if (!Array.isArray(participants) || participants.length < 2 || participants.length > 4) return null
  if (participants.some((id) => typeof id !== 'string' || id.trim() === '')) return null
  if (new Set(participants).size !== participants.length) return null
  const winnerProfileId = row.winner_profile_id
  if (winnerProfileId === null || !participants.includes(winnerProfileId)) return null
  const entryFee = row.entry_fee
  if (typeof entryFee !== 'number' || !Number.isSafeInteger(entryFee) || entryFee <= 0) return null
  if (row.finished_at === null) return null
  const finishedAt = new Date(dbDateToUtc(row.finished_at.includes('T') ? row.finished_at : row.finished_at.replace(' ', 'T')))
  if (!Number.isFinite(finishedAt.getTime())) return null
  return { matchId: row.match_id, entryFee, participants: participants as string[], winnerProfileId, finishedAt, winnerControlledByBot: row.winner_controlled_by_bot === 1 }
}

export async function createCampaignCreditStore(databaseFilePath: string): Promise<CampaignCreditStore> {
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })

  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')
  database.exec('PRAGMA busy_timeout = 5000;')

  // ─── Profile eligibility (Фаза 3 §"Изключване на неелигибилни събития")
  // defense-in-depth, УНИВЕРСАЛНА за всеки caller (Belot/Ludo/бъдещи игри) —
  // синтетични ботове (profile_kind='bot') и гост/временни профили
  // (is_temporary=1, СЪЩИЯТ флаг, ползван вече от coinPurchaseStore.ts/
  // bundlePurchaseStore.ts/vipPurchaseStore.ts/tournamentEconomyStore.ts за
  // идентична цел — "guest/temporary профили изключени") никога не получават
  // автоматично game-win начисление. Само за creditCampaignUnits (реални
  // игрови събития) — НЕ за applyManualAdjustment (explicit admin действие,
  // извън обхвата на тая проверка) и НЕ за retryPendingGiftReward (довършва
  // ВЕЧЕ начислена по-рано награда, не начислява нови единици).

  const selectProfileEligibilityStatement = database.prepare(`
    SELECT profile_kind, is_temporary FROM profiles WHERE profile_id = ? LIMIT 1;
  `)

  function isProfileEligibleForGameCredit(profileId: string): boolean {
    const row = selectProfileEligibilityStatement.get(profileId) as
      | { profile_kind: string; is_temporary: number }
      | undefined
    if (row === undefined) return false
    return row.profile_kind === 'human' && row.is_temporary === 0
  }

  // ─── Campaign resolution (time-window, за game/purchase събития) ───

  const selectCampaignByIdStatement = database.prepare(`
    SELECT campaign_id, name, status, starts_at, ends_at, unit_name_singular, unit_name_plural,
           gift_sender_profile_id, archived_at, unit_icon_url
    FROM campaigns
    WHERE campaign_id = ?
    LIMIT 1;
  `)

  const selectCandidateCampaignsStatement = database.prepare(`
    SELECT campaign_id, name, status, starts_at, ends_at, unit_name_singular, unit_name_plural,
           gift_sender_profile_id, archived_at, unit_icon_url
    FROM campaigns
    WHERE ${CREDIT_CANDIDATE_CAMPAIGN_SQL}
      AND datetime(starts_at) <= datetime(?)
    ORDER BY datetime(starts_at) DESC, starts_at DESC;
  `)

  // Същият предикат без eventAt условието — необходимо условие
  // resolveCampaignForEvent() да намери кампания за КОЕТО И ДА Е събитие.
  // Нарочно по-широк (без starts_at): false е сигурен само когато наистина
  // няма кандидат.
  const selectAnyCreditCandidateCampaignStatement = database.prepare(`
    SELECT 1 FROM campaigns
    WHERE ${CREDIT_CANDIDATE_CAMPAIGN_SQL}
    LIMIT 1;
  `)

  function hasCreditCandidateCampaign(): boolean {
    return selectAnyCreditCandidateCampaignStatement.get() !== undefined
  }

  const selectStoppedEventStatement = database.prepare(`
    SELECT created_at FROM campaign_events
    WHERE campaign_id = ? AND event_type = 'campaign_stopped'
    ORDER BY created_at ASC
    LIMIT 1;
  `)

  // "Авторитетен момент на изключването" за ръчно спряна кампания — ends_at
  // продължава да сочи ОРИГИНАЛНО планирания край (Фаза 1 stopCampaign не
  // го пипа), затова не е надеждна граница за елигибилност след ръчно
  // спиране. Самата campaign_stopped audit редица (Фаза 1) вече пази точния
  // момент на спиране надеждно — reuse, вместо нова колона/несигурно
  // предположение (§10 от задачата).
  function getEffectiveWindowEndIso(campaign: CampaignRow): string {
    if (campaign.status !== 'stopped') return campaign.ends_at
    const row = selectStoppedEventStatement.get(campaign.campaign_id) as { created_at: string } | undefined
    return row === undefined ? campaign.ends_at : new Date(dbDateToUtc(row.created_at)).toISOString()
  }

  // Етап 2 — същият предикат като selectCandidateCampaignsStatement, без
  // eventAt условието (нужни са периодите на всички кандидати).
  const selectAllCreditCandidateCampaignsStatement = database.prepare(`
    SELECT campaign_id, name, status, starts_at, ends_at, unit_name_singular, unit_name_plural,
           gift_sender_profile_id, archived_at, unit_icon_url
    FROM campaigns
    WHERE ${CREDIT_CANDIDATE_CAMPAIGN_SQL};
  `)

  function listCreditCandidateWindows(): CampaignCreditCandidateWindow[] {
    const rows = selectAllCreditCandidateCampaignsStatement.all() as CampaignRow[]
    return rows.map((row) => ({
      campaignId: row.campaign_id,
      startsAt: row.starts_at,
      effectiveEnd: getEffectiveWindowEndIso(row),
    }))
  }

  function resolveCampaignForEvent(
    eventAt: Date,
  ): { ok: true; campaign: CampaignRow } | { ok: false; reason: 'no_eligible_campaign' } {
    const eventAtIso = eventAt.toISOString()
    const eventAtMs = eventAt.getTime()
    const candidates = selectCandidateCampaignsStatement.all(eventAtIso) as CampaignRow[]
    for (const candidate of candidates) {
      const effectiveEndIso = getEffectiveWindowEndIso(candidate)
      const startsAtMs = new Date(dbDateToUtc(candidate.starts_at)).getTime()
      const endsAtMs = new Date(dbDateToUtc(effectiveEndIso)).getTime()
      if (startsAtMs <= eventAtMs && eventAtMs < endsAtMs) {
        return { ok: true, campaign: candidate }
      }
    }
    return { ok: false, reason: 'no_eligible_campaign' }
  }

  // ─── Earn-rule lookup (§3 "Изчисляване на тематичните единици") ───
  //
  // Игри: campaignEarnRuleSet.ts — приоритет A (вид маса) → B (индивидуално
  // правило, вкл. 0 единици) → C (общо правило) → D (нищо), по версията на
  // правилата, действала в момента на приключване на мача.

  const ruleSetReader = createCampaignRuleSetReader(database)

  const selectPackageEarnRuleStatement = database.prepare(`
    SELECT units_per_purchase FROM campaign_package_earn_rules WHERE campaign_id = ? AND package_key = ? LIMIT 1;
  `)

  // "Само при победа" (credit_mode='winner_only', default) — ако приложимото
  // правило (индивидуално или общо) е 'winner_only' и didWin=false,
  // резултатът е SKIP ('not_winner'): НИКАКЪВ ledger/totals ред не се пише —
  // точно както преди "Само при победа" checkbox-а. Това е РАЗЛИЧНО от
  // "липсваща конфигурация" (D), където ledger ред СЕ пише с units_amount=0 —
  // reconciliation идемпотентността изисква стабилен запис.
  // 'table_kind_excluded' — също SKIP без запис.
  type CreditDecision =
    | { ok: false; reason: 'ineligible_profile' | 'no_eligible_campaign' | 'not_winner' | 'table_kind_excluded' }
    | { ok: true; campaign: CampaignRow; unitsAmount: number }

  function gameKindOfSource(sourceType: CampaignGameSourceType): CampaignGameKind {
    return sourceType === 'belot_win' ? 'belot' : sourceType === 'ludo_win' ? 'ludo' : sourceType === 'domino_win' ? 'domino' : 'svara'
  }

  /**
   * Пълното решение (само четене). Вика се ВЕДНЪЖ извън транзакцията
   * (евтина предварителна проверка — без BEGIN IMMEDIATE, когато няма какво
   * да се запише) и ОТНОВО вътре в нея (авторитетно). Кандидат-кампаниите са
   * CREDIT_CANDIDATE_CAMPAIGN_SQL — активна И приключила/спряна, но още
   * неархивирана: проверката никога не блокира дължимо закъсняло начисление.
   */
  function decideCredit(input: CreditGameOrPurchaseEventInput): CreditDecision {
    // Фаза 5 — defense-in-depth и за package_purchase (виж
    // isProfileEligibleForGameCredit doc коментара) — универсална за всеки
    // автоматичен game/purchase credit път.
    if (!isProfileEligibleForGameCredit(input.profileId)) return { ok: false, reason: 'ineligible_profile' }
    const resolved = resolveCampaignForEvent(input.eventAt)
    if (!resolved.ok) return { ok: false, reason: resolved.reason }
    const campaignId = resolved.campaign.campaign_id
    if (input.sourceType === 'package_purchase') {
      const row = selectPackageEarnRuleStatement.get(campaignId, input.packageKey) as
        | { units_per_purchase: number }
        | undefined
      return { ok: true, campaign: resolved.campaign, unitsAmount: row?.units_per_purchase ?? 0 }
    }
    const decision = decideCampaignGameCredit(ruleSetReader.ruleSetAt(campaignId, input.eventAt.toISOString()), {
      gameKind: gameKindOfSource(input.sourceType),
      stakeAmount: input.stakeAmount,
      didWin: input.didWin,
      tableKind: input.tableKind ?? null,
    })
    if (decision.kind !== 'units') return { ok: false, reason: decision.kind }
    return { ok: true, campaign: resolved.campaign, unitsAmount: decision.units }
  }

  // ─── Ledger / totals ───

  const insertLedgerStatement = database.prepare(`
    INSERT OR IGNORE INTO campaign_unit_ledger (campaign_id, profile_id, source_type, source_id, units_amount, event_at)
    VALUES (?, ?, ?, ?, ?, ?);
  `)

  const selectTotalsStatement = database.prepare(`
    SELECT units_total FROM campaign_profile_totals WHERE campaign_id = ? AND profile_id = ? LIMIT 1;
  `)

  const ensureTotalsRowStatement = database.prepare(`
    INSERT INTO campaign_profile_totals (campaign_id, profile_id, units_total)
    VALUES (?, ?, 0)
    ON CONFLICT(campaign_id, profile_id) DO NOTHING;
  `)

  const updateTotalsStatement = database.prepare(`
    UPDATE campaign_profile_totals
    SET units_total = units_total + ?, updated_at = CURRENT_TIMESTAMP
    WHERE campaign_id = ? AND profile_id = ?;
  `)

  function getProfileCampaignTotalInternal(campaignId: string, profileId: string): number {
    const row = selectTotalsStatement.get(campaignId, profileId) as { units_total: number } | undefined
    return row?.units_total ?? 0
  }

  // Фаза 6.1 — source_id за belot_win вече е
  // `${room.id}:v${stateVersion}` (виж campaignGameHooks.ts::
  // recordBelotMatchForCampaign doc коментара за пълния root cause: "Играй
  // пак" пази room.id, второ начисление в същата стая със голия room.id
  // като source_id колизираше със първото). Caller-ът тук (index.ts's WS
  // handler) подава roomId (голия, client-познатия identifier) — затова
  // съпоставяме И срещу точно равенство (стари/legacy редове), И срещу
  // `${roomId}:v%` префикс (нови scoped редове), комбинирано с точното
  // event_at съвпадение (вече гарантира "точно тоя мач", виж по-долу) —
  // никога не показва мач 1's данни за мач 2's заявка. ESCAPE изрично
  // неутрализира '%'/'_' в caller-подадения roomId (той е client-visible
  // стойност, макар да е само lookup key, не authorization) — за ludo_win
  // sourceId вече Е уникален match id без ':v' суфикс, затова LIKE клона
  // там просто никога не съвпада (безобиден no-op).
  const selectMatchCreditStatement = database.prepare(`
    SELECT cul.campaign_id AS campaign_id, cul.units_amount AS units_amount,
           c.name AS campaign_name, c.unit_name_singular AS unit_name_singular,
           c.unit_name_plural AS unit_name_plural, c.unit_icon_url AS unit_icon_url
    FROM campaign_unit_ledger cul
    JOIN campaigns c ON c.campaign_id = cul.campaign_id
    WHERE cul.profile_id = ? AND cul.source_type = ?
      AND (cul.source_id = ? OR cul.source_id LIKE ? ESCAPE '\\')
      AND cul.event_at = ? AND cul.units_amount > 0
    LIMIT 1;
  `)

  // Фаза 7 — вариант БЕЗ event_at филтър, за sourceType='ludo_win' (sourceId
  // вече е match-unique, виж doc коментара на getMatchCreditSnapshot типа
  // по-горе). LIKE клона остава no-op за ludo (никога ':v' суфикс), но го
  // пазим за SQL консистентност/бъдещ reuse.
  const selectMatchCreditStatementNoEventAtCheck = database.prepare(`
    SELECT cul.campaign_id AS campaign_id, cul.units_amount AS units_amount,
           c.name AS campaign_name, c.unit_name_singular AS unit_name_singular,
           c.unit_name_plural AS unit_name_plural, c.unit_icon_url AS unit_icon_url
    FROM campaign_unit_ledger cul
    JOIN campaigns c ON c.campaign_id = cul.campaign_id
    WHERE cul.profile_id = ? AND cul.source_type = ?
      AND (cul.source_id = ? OR cul.source_id LIKE ? ESCAPE '\\')
      AND cul.units_amount > 0
    LIMIT 1;
  `)

  function getMatchCreditSnapshotInternal(
    profileId: string,
    sourceType: CampaignGameSourceType,
    sourceId: string,
    expectedEventAtIso: string | null,
  ): MatchCreditSnapshot | null {
    const scopedSourceIdLikePattern = `${escapeSqlLikePattern(sourceId)}:v%`
    const row = (
      expectedEventAtIso === null
        ? selectMatchCreditStatementNoEventAtCheck.get(
            profileId,
            sourceType,
            sourceId,
            scopedSourceIdLikePattern,
          )
        : selectMatchCreditStatement.get(
            profileId,
            sourceType,
            sourceId,
            scopedSourceIdLikePattern,
            expectedEventAtIso,
          )
    ) as
      | {
          campaign_id: string
          units_amount: number
          campaign_name: string
          unit_name_singular: string
          unit_name_plural: string
          unit_icon_url: string | null
        }
      | undefined
    if (row === undefined) return null
    return {
      campaignId: row.campaign_id,
      campaignName: row.campaign_name,
      unitNameSingular: row.unit_name_singular,
      unitNamePlural: row.unit_name_plural,
      unitIconUrl: row.unit_icon_url,
      unitsAmount: row.units_amount,
    }
  }

  // ─── Reward granting (reimplemented inline — виж коментара най-отгоре) ───

  const ensureWalletStatement = database.prepare(`
    INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 0)
    ON CONFLICT(profile_id) DO NOTHING;
  `)

  const creditWalletStatement = database.prepare(`
    UPDATE profile_wallets
    SET yellow_coins_balance = yellow_coins_balance + ?, updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ?;
  `)

  const selectVipStatusStatement = database.prepare(`
    SELECT active_until FROM vip_status WHERE profile_id = ? LIMIT 1;
  `)

  const insertVipGrantStatement = database.prepare(`
    INSERT INTO vip_grants (
      grant_id, profile_id, reason, interval_unit, interval_amount, granted_by_profile_id, resulting_active_until
    ) VALUES (?, ?, 'campaign_reward', ?, ?, NULL, ?);
  `)

  const upsertVipStatusStatement = database.prepare(`
    INSERT INTO vip_status (profile_id, active_until, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(profile_id) DO UPDATE SET active_until = excluded.active_until, updated_at = CURRENT_TIMESTAMP;
  `)

  function grantYellowCoinsInline(profileId: string, amount: number): GrantedRewardSummary {
    ensureWalletStatement.run(profileId)
    creditWalletStatement.run(amount, profileId)
    return { type: 'yellow_coins', amount }
  }

  function grantVipDaysInline(profileId: string, interval: VipInterval): GrantedRewardSummary {
    // Mirror на vipStore.ts::applyGrant — текущ active_until (ако е в
    // бъдещето) е базата за удължаване, иначе тръгва от сега. Никаква
    // загуба на вече платено/предоставено VIP време (§6 от задачата).
    const currentRow = selectVipStatusStatement.get(profileId) as { active_until: string } | undefined
    const now = new Date()
    const currentActiveUntil = currentRow ? new Date(dbDateToUtc(currentRow.active_until)) : null
    const extensionBase = currentActiveUntil && currentActiveUntil.getTime() > now.getTime() ? currentActiveUntil : now

    const newActiveUntil = addCalendarInterval(extensionBase, interval)
    const newActiveUntilSqlite = toSqliteDateTimeString(newActiveUntil)

    insertVipGrantStatement.run(randomUUID(), profileId, interval.unit, interval.amount, newActiveUntilSqlite)
    upsertVipStatusStatement.run(profileId, newActiveUntilSqlite)

    return { type: 'vip_days', interval, activeUntil: dbDateToUtc(newActiveUntilSqlite.replace(' ', 'T')) }
  }

  const selectSenderRoleStatement = database.prepare(`
    SELECT a.role AS role FROM profiles p JOIN accounts a ON a.account_id = p.account_id WHERE p.profile_id = ? LIMIT 1;
  `)

  const selectProfileDisplayNameStatement = database.prepare(`
    SELECT display_name FROM profiles WHERE profile_id = ? LIMIT 1;
  `)

  const selectGiftItemStatement = database.prepare(`
    SELECT gift_item_id, name, image_url, price, is_active, deleted_at FROM gift_items WHERE gift_item_id = ? LIMIT 1;
  `)

  const insertGiftTransactionStatement = database.prepare(`
    INSERT INTO gift_item_transactions (
      transaction_id, gift_item_id, sender_profile_id, recipient_profile_id, charged_price, context, room_id, request_id
    ) VALUES (?, ?, ?, ?, ?, 'campaign_reward', NULL, ?);
  `)

  // Mirror на giftItemStore.createDeliveryNotification — ЕДИНСТВЕНИЯТ
  // съществуващ механизъм, по който подаръкът реално "се появява" на
  // получателя (live WS push, ако е online В МОМЕНТА на обикновено
  // 'profile'-context изпращане, инак persisted delivery-log ред, flush-нат
  // при следващо connect — виж server/src/index.ts:21119). Без този ред,
  // gift_item_transactions редът е коректен за финансова история, но
  // получателят НЯМА как да "види" подаръка през съществуващия UI
  // механизъм. Нямаме достъп до live connection registry тук (campaignCreditStore
  // е чист DB модул, съзнателно изолиран от WS слоя в тази фаза) — затова
  // ВИНАГИ пишем delivery-log ред (не опитваме live push); ако получателят е
  // online точно сега, просто ще го види при следващия си connect/refresh
  // вместо инстантно — приемлив, безопасен trade-off, не загубена доставка.
  // createDeliveryNotification() в giftItemStore.ts НЕ отваря собствена
  // транзакция (само единичен prepared statement run) — безопасно за
  // reimplement тук, без nested-transaction риск.
  const insertDeliveryLogStatement = database.prepare(`
    INSERT INTO gift_item_delivery_log (
      transaction_id, recipient_profile_id, gift_item_id, item_name, image_url, from_display_name
    ) VALUES (?, ?, ?, ?, ?, ?);
  `)

  /**
   * Служебна, безплатна gift-item доставка от marketing подателя на
   * кампанията — reimplement на giftItemStore.sendGiftItem СТРУКТУРАТА, но
   * БЕЗ debit/block-check/приятелство (§7). Никога не заобикаля
   * `CHECK (sender_profile_id <> recipient_profile_id)` — explicit проверка
   * ПРЕДИ INSERT, graceful reason при конфликт, не throw (виж §7:
   * "не маркирай наградата като успешно предоставена, ако доставката е
   * невъзможна", "не го заобикаляй без разрешение").
   */
  function grantCampaignGiftItemInline(
    campaign: CampaignRow,
    recipientProfileId: string,
    tierRewardId: string,
    giftItemId: string,
  ):
    | { ok: true; summary: GrantedRewardSummary }
    | { ok: false; reason: 'invalid_sender' | 'sender_equals_recipient' | 'gift_item_unavailable' } {
    const giftSenderProfileId = campaign.gift_sender_profile_id
    if (giftSenderProfileId === null) {
      return { ok: false, reason: 'invalid_sender' }
    }

    const senderRoleRow = selectSenderRoleStatement.get(giftSenderProfileId) as { role: string } | undefined
    if (senderRoleRow === undefined || senderRoleRow.role !== 'marketing') {
      return { ok: false, reason: 'invalid_sender' }
    }

    // SQL CHECK (sender_profile_id <> recipient_profile_id) — спазен чрез
    // explicit предварителна проверка, НЕ заобиколен. Ако marketing
    // подателят на кампанията съвпада с получателя на наградата, подаръкът
    // остава незаявен (campaign_reward_claims ред не се пише) — следващо
    // начисление за същия играч ще опита пак (self-healing, ако admin смени
    // подателя), наградата никога не се маркира фалшиво успешна.
    if (giftSenderProfileId === recipientProfileId) {
      return { ok: false, reason: 'sender_equals_recipient' }
    }

    const giftItem = selectGiftItemStatement.get(giftItemId) as
      | { gift_item_id: string; name: string; image_url: string; price: number; is_active: number; deleted_at: string | null }
      | undefined
    if (giftItem === undefined || giftItem.is_active !== 1 || giftItem.deleted_at !== null) {
      return { ok: false, reason: 'gift_item_unavailable' }
    }

    const senderDisplayNameRow = selectProfileDisplayNameStatement.get(giftSenderProfileId) as
      | { display_name: string }
      | undefined
    const senderDisplayName = senderDisplayNameRow?.display_name ?? 'Pika.bg'

    const transactionId = randomUUID()
    // Детерминистичен request_id — КЛЮЧИРАН по tier_reward_id, НЕ по
    // giftItemId: два различни прага (напр. 500 и 1000 тикви), предоставящи
    // ЕДИН И СЪЩ gift item на един играч, трябва да бъдат ДВЕ отделни,
    // валидни доставки, не колизия на UNIQUE(request_id). tier_reward_id
    // вече еднозначно идентифицира "тази конкретна награда на тази
    // конкретна кампания" — primary idempotency guard си остава
    // campaign_reward_claims (threshold loop-ът никога не вика тази функция
    // повторно за вече claim-нат tier_reward_id); request_id UNIQUE е
    // допълнителен DB-level backstop за СЪЩИЯ tier_reward_id, не за gift item-а.
    const requestId = `campaign:${campaign.campaign_id}:${recipientProfileId}:${tierRewardId}`
    insertGiftTransactionStatement.run(
      transactionId,
      giftItem.gift_item_id,
      giftSenderProfileId,
      recipientProfileId,
      giftItem.price,
      requestId,
    )
    insertDeliveryLogStatement.run(transactionId, recipientProfileId, giftItem.gift_item_id, giftItem.name, giftItem.image_url, senderDisplayName)

    return {
      ok: true,
      summary: {
        type: 'gift_item',
        giftItemId: giftItem.gift_item_id,
        name: giftItem.name,
        imageUrl: giftItem.image_url,
        senderDisplayName,
      },
    }
  }

  // ─── Reward tiers due / claims ───

  const selectDueUnclaimedTierRewardsStatement = database.prepare(`
    SELECT ctr.tier_reward_id, crt.threshold_units, ctr.reward_type, ctr.reward_payload_json
    FROM campaign_reward_tiers crt
    JOIN campaign_tier_rewards ctr ON ctr.tier_id = crt.tier_id
    LEFT JOIN campaign_reward_claims crc
      ON crc.campaign_id = crt.campaign_id AND crc.profile_id = ? AND crc.tier_reward_id = ctr.tier_reward_id
    WHERE crt.campaign_id = ? AND crt.threshold_units <= ? AND crc.tier_reward_id IS NULL
    ORDER BY crt.threshold_units ASC;
  `)

  const insertClaimStatement = database.prepare(`
    INSERT INTO campaign_reward_claims (campaign_id, profile_id, tier_reward_id, granted_reward_ref)
    VALUES (?, ?, ?, ?);
  `)

  const insertCampaignEventStatement = database.prepare(`
    INSERT INTO campaign_events (event_id, campaign_id, event_type, actor_profile_id, payload_json)
    VALUES (?, ?, ?, NULL, ?);
  `)

  const insertNotificationStatement = database.prepare(`
    INSERT INTO campaign_reward_notifications (notification_id, campaign_id, profile_id, payload_json)
    VALUES (?, ?, ?, ?);
  `)

  /**
   * Извлича всички due-и-незаявени tier rewards при нов unitsTotal и ги
   * предоставя надеждно в тази (вече отворена) транзакция. Връща списък на
   * реално предоставените + пропуснатите (с причина) — викащата функция
   * решава дали да създаде notification. Никога не хвърля за "очаквани"
   * gift-item проблеми (invalid_sender/sender_equals_recipient/
   * gift_item_unavailable) — те се логват в campaign_events и се пропускат,
   * без да провалят останалите награди от същия threshold batch (§4/§8).
   */
  function grantDueRewardsInCurrentTransaction(
    campaign: CampaignRow,
    profileId: string,
    unitsTotal: number,
  ): { granted: GrantedRewardSummary[]; skipped: SkippedRewardSummary[] } {
    const dueRows = selectDueUnclaimedTierRewardsStatement.all(profileId, campaign.campaign_id, unitsTotal) as TierRewardDueRow[]
    const granted: GrantedRewardSummary[] = []
    const skipped: SkippedRewardSummary[] = []

    for (const row of dueRows) {
      const payload = JSON.parse(row.reward_payload_json) as Record<string, unknown>

      if (row.reward_type === 'yellow_coins') {
        const amount = Number(payload.amount)
        const summary = grantYellowCoinsInline(profileId, amount)
        insertClaimStatement.run(campaign.campaign_id, profileId, row.tier_reward_id, null)
        granted.push(summary)
        continue
      }

      if (row.reward_type === 'vip_days') {
        const interval: VipInterval = { unit: payload.unit as VipInterval['unit'], amount: Number(payload.amount) }
        const summary = grantVipDaysInline(profileId, interval)
        insertClaimStatement.run(campaign.campaign_id, profileId, row.tier_reward_id, null)
        granted.push(summary)
        continue
      }

      // reward_type === 'gift_item'
      const giftItemId = String(payload.giftItemId)
      const result = grantCampaignGiftItemInline(campaign, profileId, row.tier_reward_id, giftItemId)
      if (result.ok) {
        insertClaimStatement.run(campaign.campaign_id, profileId, row.tier_reward_id, giftItemId)
        granted.push(result.summary)
      } else {
        skipped.push({ tierRewardId: row.tier_reward_id, rewardType: 'gift_item', reason: result.reason })
        insertCampaignEventStatement.run(
          randomUUID(),
          campaign.campaign_id,
          'campaign_gift_reward_skipped',
          JSON.stringify({ profileId, tierRewardId: row.tier_reward_id, giftItemId, reason: result.reason, actorType: 'system' }),
        )
      }
    }

    return { granted, skipped }
  }

  // ─── Core credit flow (shared by game/purchase events and manual adjustments) ───

  function creditCore(
    campaign: CampaignRow,
    profileId: string,
    sourceType: CampaignEventSourceType,
    sourceId: string,
    unitsAmount: number,
    eventAtIso: string,
  ): CreditCampaignUnitsResult {
    const insertResult = insertLedgerStatement.run(
      campaign.campaign_id,
      profileId,
      sourceType,
      sourceId,
      unitsAmount,
      eventAtIso,
    ) as { changes?: number }

    if ((insertResult.changes ?? 0) === 0) {
      // Вече начислено (natural-key idempotency) — ПЪЛНАТА предходна
      // транзакция (ledger+totals+rewards+notification) вече е commit-ната
      // атомарно при оригиналния опит; replay връща текущия total без
      // повторно изпълнение на наградите (§4: "При повторно извикване върни
      // запазения резултат, без повторно изпълнение на наградите").
      return {
        ok: true,
        campaignId: campaign.campaign_id,
        alreadyCredited: true,
        unitsCredited: 0,
        unitsTotal: getProfileCampaignTotalInternal(campaign.campaign_id, profileId),
        grantedRewards: [],
        skippedRewards: [],
        notification: null,
      }
    }

    ensureTotalsRowStatement.run(campaign.campaign_id, profileId)
    updateTotalsStatement.run(unitsAmount, campaign.campaign_id, profileId)
    const unitsTotal = getProfileCampaignTotalInternal(campaign.campaign_id, profileId)

    if (unitsTotal < 0) {
      // Само administrative adjustments могат логически да доведат до
      // отрицателен тотал (игрови/покупкови начисления са винаги >= 0 по
      // earn-rule дизайн) — §11: "Не допускай отрицателен краен общ резултат."
      throw new NegativeTotalRejectedError()
    }

    const { granted, skipped } = grantDueRewardsInCurrentTransaction(campaign, profileId, unitsTotal)

    let notification: CampaignRewardNotificationForPush | null = null
    if (granted.length > 0) {
      const notificationId = randomUUID()
      const payload: CampaignRewardNotificationPayload = {
        campaignName: campaign.name,
        unitNameSingular: campaign.unit_name_singular,
        unitNamePlural: campaign.unit_name_plural,
        unitIconUrl: campaign.unit_icon_url,
        unitsTotal,
        rewards: granted,
      }
      insertNotificationStatement.run(notificationId, campaign.campaign_id, profileId, JSON.stringify(payload))
      notification = { notificationId, campaignId: campaign.campaign_id, payload }
    }

    return {
      ok: true,
      campaignId: campaign.campaign_id,
      alreadyCredited: false,
      unitsCredited: unitsAmount,
      unitsTotal,
      grantedRewards: granted,
      skippedRewards: skipped,
      notification,
    }
  }

  function runInTransaction(fn: () => CreditCampaignUnitsResult): CreditCampaignUnitsResult {
    database.exec('BEGIN IMMEDIATE;')
    try {
      const result = fn()
      database.exec('COMMIT;')
      return result
    } catch (error) {
      try {
        database.exec('ROLLBACK;')
      } catch {
        // surface original error
      }
      if (error instanceof NegativeTotalRejectedError) {
        return { ok: false, reason: 'negative_total_rejected' }
      }
      throw error
    }
  }

  /** Mirror на runInTransaction, за caller-и с различна резултатна форма
   * (напр. retryPendingGiftReward) — без NegativeTotalRejectedError special
   * case, който е специфичен само за единиц-начисляващите пътища. */
  function runInSimpleTransaction<T>(fn: () => T): T {
    database.exec('BEGIN IMMEDIATE;')
    try {
      const result = fn()
      database.exec('COMMIT;')
      return result
    } catch (error) {
      try {
        database.exec('ROLLBACK;')
      } catch {
        // surface original error
      }
      throw error
    }
  }

  const selectExistingLedgerRowStatement = database.prepare(`
    SELECT 1 AS found FROM campaign_unit_ledger
    WHERE campaign_id = ? AND profile_id = ? AND source_type = ? AND source_id = ?
    LIMIT 1;
  `)

  /**
   * Предварителна проверка БЕЗ транзакция: null → има какво да се запише
   * (следва BEGIN IMMEDIATE); иначе готовият резултат — идентичен с този,
   * който транзакцията би върнала (отказ без запис или вече начислено).
   */
  function precheckCredit(input: CreditGameOrPurchaseEventInput): CreditCampaignUnitsResult | null {
    const decision = decideCredit(input)
    if (!decision.ok) return { ok: false, reason: decision.reason }
    const campaignId = decision.campaign.campaign_id
    if (selectExistingLedgerRowStatement.get(campaignId, input.profileId, input.sourceType, input.sourceId) !== undefined) {
      return {
        ok: true,
        campaignId,
        alreadyCredited: true,
        unitsCredited: 0,
        unitsTotal: getProfileCampaignTotalInternal(campaignId, input.profileId),
        grantedRewards: [],
        skippedRewards: [],
        notification: null,
      }
    }
    return null
  }

  /** Авторитетното решение + запис — САМО вътре в отворена транзакция. */
  function creditInCurrentTransaction(input: CreditGameOrPurchaseEventInput): CreditCampaignUnitsResult {
    const decision = decideCredit(input)
    if (!decision.ok) return { ok: false, reason: decision.reason }
    return creditCore(decision.campaign, input.profileId, input.sourceType, input.sourceId, decision.unitsAmount, input.eventAt.toISOString())
  }

  function creditCampaignUnits(input: CreditGameOrPurchaseEventInput): CreditCampaignUnitsResult {
    const precheck = precheckCredit(input)
    if (precheck !== null) return precheck
    return runInTransaction(() => creditInCurrentTransaction(input))
  }

  function creditMatchParticipants(input: CreditMatchParticipantsInput): Array<{ profileId: string; result: CreditCampaignUnitsResult }> {
    const events = input.participants.map((participant) => ({
      profileId: participant.profileId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      eventAt: input.eventAt,
      stakeAmount: input.stakeAmount,
      didWin: participant.didWin,
      tableKind: input.tableKind,
    }))
    const results = new Map<number, CreditCampaignUnitsResult>()
    const pending: number[] = []
    events.forEach((event, index) => {
      const precheck = precheckCredit(event)
      if (precheck === null) pending.push(index)
      else results.set(index, precheck)
    })
    if (pending.length > 0) {
      // Игровите начисления са >= 0 — NegativeTotalRejectedError не е възможен;
      // всяка друга грешка връща ЦЕЛИЯ мач (повторната обработка го довършва).
      runInSimpleTransaction(() => {
        for (const index of pending) results.set(index, creditInCurrentTransaction(events[index]!))
      })
    }
    return events.map((event, index) => ({ profileId: event.profileId, result: results.get(index)! }))
  }

  // ─── „Свара“: уреден платен мач (лениво — таблиците идват от по-нови миграции) ───

  let selectSvaraSettledMatchStatement: ReturnType<SqliteDatabase['prepare']> | null = null

  function readSvaraSettledMatch(matchId: string): SvaraSettledMatchForCampaign | null {
    selectSvaraSettledMatchStatement ??= database.prepare(`
      SELECT f.match_id AS match_id, f.participants_json AS participants_json, f.winner_profile_id AS winner_profile_id,
             json_extract(f.terms_json, '$.entryFee') AS entry_fee, s.finished_at AS finished_at, f.winner_controlled_by_bot AS winner_controlled_by_bot
      FROM svara_match_finance f
      JOIN svara_match_snapshots s ON s.match_id = f.match_id
      WHERE f.match_id = ? AND f.status = 'paid' AND f.winner_profile_id IS NOT NULL
        AND s.match_status = 'finished' AND s.finished_at IS NOT NULL
      LIMIT 1;
    `)
    const row = selectSvaraSettledMatchStatement.get(matchId) as
      | { match_id: string; participants_json: string; winner_profile_id: string; entry_fee: unknown; finished_at: string; winner_controlled_by_bot: number }
      | undefined
    if (row === undefined) return null
    return parseSvaraSettledMatchRow(row)
  }

  // ─── Подсказки за сканирането ───

  function getCreditScanHints(): CampaignCreditScanHints {
    const hints: CampaignCreditScanHints = { acceptsPrivate: false, acceptsRandom: false, acceptsUnknown: false }
    for (const campaign of selectAllCreditCandidateCampaignsStatement.all() as CampaignRow[]) {
      for (const rules of campaignRuleTimelineSets(ruleSetReader.loadTimeline(campaign.campaign_id))) {
        if (isCampaignTableKindEligible(rules.tableKinds, 'private')) hints.acceptsPrivate = true
        if (isCampaignTableKindEligible(rules.tableKinds, 'random')) hints.acceptsRandom = true
        if (isCampaignTableKindEligible(rules.tableKinds, null)) hints.acceptsUnknown = true
      }
    }
    return hints
  }

  function getCreditConfigFingerprint(): string {
    const parts = (selectAllCreditCandidateCampaignsStatement.all() as CampaignRow[])
      .map((campaign) => {
        const timeline = ruleSetReader.loadTimeline(campaign.campaign_id)
        return {
          id: campaign.campaign_id,
          status: campaign.status,
          startsAt: campaign.starts_at,
          endsAt: campaign.ends_at,
          effectiveEnd: getEffectiveWindowEndIso(campaign),
          versions: timeline.versions.map((version) => [version.effectiveFrom, serializeCampaignEarnRuleSet(version.rules)]),
          live: timeline.live === null ? null : serializeCampaignEarnRuleSet(timeline.live),
        }
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  }

  const insertManualAdjustmentStatement = database.prepare(`
    INSERT INTO campaign_manual_adjustments (adjustment_id, campaign_id, profile_id, units_delta, reason, admin_profile_id)
    VALUES (?, ?, ?, ?, ?, ?);
  `)

  function applyManualAdjustment(input: ManualAdjustmentInput): CreditCampaignUnitsResult {
    const adjustmentId = randomUUID()
    return runInTransaction(() => {
      const campaign = selectCampaignByIdStatement.get(input.campaignId) as CampaignRow | undefined
      if (campaign === undefined) return { ok: false, reason: 'no_eligible_campaign' }
      if (campaign.archived_at !== null) return { ok: false, reason: 'campaign_already_archived' }

      insertManualAdjustmentStatement.run(
        adjustmentId,
        input.campaignId,
        input.profileId,
        input.unitsDelta,
        input.reason,
        input.adminProfileId,
      )
      return creditCore(campaign, input.profileId, 'admin_adjustment', adjustmentId, input.unitsDelta, new Date().toISOString())
    })
  }

  // ─── Notifications ───

  const selectPendingNotificationsStatement = database.prepare(`
    SELECT n.notification_id, n.campaign_id, n.status, n.payload_json, n.created_at, n.acknowledged_at,
           c.unit_icon_url AS unit_icon_url
    FROM campaign_reward_notifications n
    LEFT JOIN campaigns c ON c.campaign_id = n.campaign_id
    WHERE n.profile_id = ? AND n.status = 'pending'
    ORDER BY n.created_at ASC;
  `)

  const selectNotificationOwnerStatement = database.prepare(`
    SELECT profile_id, status FROM campaign_reward_notifications WHERE notification_id = ? LIMIT 1;
  `)

  const acknowledgeNotificationStatement = database.prepare(`
    UPDATE campaign_reward_notifications
    SET status = 'acknowledged', acknowledged_at = CURRENT_TIMESTAMP
    WHERE notification_id = ? AND profile_id = ?;
  `)

  function listPendingNotifications(profileId: string): CampaignRewardNotificationSnapshot[] {
    const rows = selectPendingNotificationsStatement.all(profileId) as Array<{
      notification_id: string
      campaign_id: string
      status: string
      payload_json: string
      created_at: string
      acknowledged_at: string | null
      unit_icon_url: string | null
    }>
    return rows.map((row) => ({
      notificationId: row.notification_id,
      campaignId: row.campaign_id,
      status: row.status as 'pending' | 'acknowledged',
      payload: withUnitIconUrl(JSON.parse(row.payload_json) as CampaignRewardNotificationPayload, row.unit_icon_url),
      createdAt: row.created_at,
      acknowledgedAt: row.acknowledged_at,
    }))
  }

  function acknowledgeNotification(notificationId: string, profileId: string): AcknowledgeNotificationResult {
    const owner = selectNotificationOwnerStatement.get(notificationId) as { profile_id: string | null; status: string } | undefined
    if (owner === undefined) return { ok: false, reason: 'notification_not_found' }
    if (owner.profile_id !== profileId) return { ok: false, reason: 'not_owner' }
    acknowledgeNotificationStatement.run(notificationId, profileId)
    return { ok: true }
  }

  // ─── Recovery на пропуснати gift-item награди (§2 от Фаза 2 корекции) ───
  // Умишлено БЕЗ archived_at филтър в двете заявки по-долу — прекосеният
  // праг е вече исторически факт (campaign_profile_totals), задължението за
  // наградата надживява архивирането на кампанията. Нито една от двете
  // функции не пипа campaign_unit_ledger/campaign_profile_totals.
  //
  // cpt.profile_id IS NOT NULL (самоизтриване, Етап 4E2): след окончателно
  // изтриване на профил редовете му в campaign_profile_totals и
  // campaign_reward_claims имат profile_id NULL, а NULL никога не съвпада в
  // LEFT JOIN-а — вече ПРЕДОСТАВЕНИТЕ му награди биха изглеждали "дължими"
  // (без получател), биха блокирали архивирането завинаги и биха се появили
  // в retry списъка. Несъществуващ профил не може да има дължима награда.

  const selectAllPendingGiftGapsStatement = database.prepare(`
    SELECT crt.campaign_id, cpt.profile_id, ctr.tier_reward_id, crt.threshold_units, ctr.reward_payload_json
    FROM campaign_profile_totals cpt
    JOIN campaign_reward_tiers crt ON crt.campaign_id = cpt.campaign_id AND crt.threshold_units <= cpt.units_total
    JOIN campaign_tier_rewards ctr ON ctr.tier_id = crt.tier_id AND ctr.reward_type = 'gift_item'
    LEFT JOIN campaign_reward_claims crc
      ON crc.campaign_id = crt.campaign_id AND crc.profile_id = cpt.profile_id AND crc.tier_reward_id = ctr.tier_reward_id
    WHERE crc.tier_reward_id IS NULL AND cpt.profile_id IS NOT NULL
    ORDER BY crt.campaign_id ASC, crt.threshold_units ASC;
  `)

  const selectPendingGiftGapsForCampaignStatement = database.prepare(`
    SELECT crt.campaign_id, cpt.profile_id, ctr.tier_reward_id, crt.threshold_units, ctr.reward_payload_json
    FROM campaign_profile_totals cpt
    JOIN campaign_reward_tiers crt ON crt.campaign_id = cpt.campaign_id AND crt.threshold_units <= cpt.units_total
    JOIN campaign_tier_rewards ctr ON ctr.tier_id = crt.tier_id AND ctr.reward_type = 'gift_item'
    LEFT JOIN campaign_reward_claims crc
      ON crc.campaign_id = crt.campaign_id AND crc.profile_id = cpt.profile_id AND crc.tier_reward_id = ctr.tier_reward_id
    WHERE crc.tier_reward_id IS NULL AND crt.campaign_id = ? AND cpt.profile_id IS NOT NULL
    ORDER BY crt.threshold_units ASC;
  `)

  function listPendingGiftRewardGaps(campaignId?: string): PendingGiftRewardGap[] {
    const rows = (
      campaignId === undefined
        ? selectAllPendingGiftGapsStatement.all()
        : selectPendingGiftGapsForCampaignStatement.all(campaignId)
    ) as Array<{ campaign_id: string; profile_id: string; tier_reward_id: string; threshold_units: number; reward_payload_json: string }>
    return rows.map((row) => ({
      campaignId: row.campaign_id,
      profileId: row.profile_id,
      tierRewardId: row.tier_reward_id,
      giftItemId: String((JSON.parse(row.reward_payload_json) as Record<string, unknown>).giftItemId),
      thresholdUnits: row.threshold_units,
    }))
  }

  const selectTierRewardForRetryStatement = database.prepare(`
    SELECT ctr.tier_reward_id, ctr.reward_type, ctr.reward_payload_json
    FROM campaign_tier_rewards ctr
    JOIN campaign_reward_tiers crt ON crt.tier_id = ctr.tier_id
    WHERE ctr.tier_reward_id = ? AND crt.campaign_id = ?
    LIMIT 1;
  `)

  const selectExistingClaimStatement = database.prepare(`
    SELECT 1 AS found FROM campaign_reward_claims WHERE campaign_id = ? AND profile_id = ? AND tier_reward_id = ? LIMIT 1;
  `)

  function retryPendingGiftReward(campaignId: string, profileId: string, tierRewardId: string): RetryPendingGiftRewardResult {
    return runInSimpleTransaction<RetryPendingGiftRewardResult>(() => {
      const campaign = selectCampaignByIdStatement.get(campaignId) as CampaignRow | undefined
      if (campaign === undefined) {
        return { ok: false, reason: 'campaign_not_found' }
      }
      // Съзнателно НЕ проверяваме campaign.archived_at тук — вече начислено/
      // прекосено задължение за награда трябва да остане разрешимо дори
      // след архивиране (§2: "кампанията вече е приключила, но дължимата
      // награда все още не е предоставена").

      const tierReward = selectTierRewardForRetryStatement.get(tierRewardId, campaignId) as
        | { tier_reward_id: string; reward_type: string; reward_payload_json: string }
        | undefined
      if (tierReward === undefined || tierReward.reward_type !== 'gift_item') {
        return { ok: false, reason: 'tier_reward_not_found' }
      }

      if (selectExistingClaimStatement.get(campaignId, profileId, tierRewardId) !== undefined) {
        // Вече предоставена междувременно (напр. друг retry опит, или
        // нормален threshold loop я е хванал по-рано) — idempotent replay,
        // без повторен grant, без ново известие.
        return { ok: true, alreadyClaimed: true, summary: null, notification: null }
      }

      const giftItemId = String((JSON.parse(tierReward.reward_payload_json) as Record<string, unknown>).giftItemId)
      const result = grantCampaignGiftItemInline(campaign, profileId, tierRewardId, giftItemId)
      if (!result.ok) {
        insertCampaignEventStatement.run(
          randomUUID(),
          campaignId,
          'campaign_gift_reward_retry_failed',
          JSON.stringify({ profileId, tierRewardId, giftItemId, reason: result.reason, actorType: 'system' }),
        )
        // Нищо не е променено — следващ retry (след отстраняване на
        // причината) ще опита пак. Без известие за неполучена награда.
        return { ok: false, reason: result.reason }
      }

      insertClaimStatement.run(campaignId, profileId, tierRewardId, giftItemId)
      const notificationId = randomUUID()
      const payload: CampaignRewardNotificationPayload = {
        campaignName: campaign.name,
        unitNameSingular: campaign.unit_name_singular,
        unitNamePlural: campaign.unit_name_plural,
        unitIconUrl: campaign.unit_icon_url,
        unitsTotal: getProfileCampaignTotalInternal(campaignId, profileId),
        rewards: [result.summary],
      }
      insertNotificationStatement.run(notificationId, campaignId, profileId, JSON.stringify(payload))
      return {
        ok: true,
        alreadyClaimed: false,
        summary: result.summary,
        notification: { notificationId, campaignId, payload },
      }
    })
  }

  // ─── Фаза 8 — профилен popup read-only summary ───

  type CampaignBasicSummaryRow = {
    campaign_id: string
    name: string
    unit_name_singular: string
    unit_name_plural: string
    unit_icon_url: string | null
  }

  const selectActiveCampaignForProfileSummaryStatement = database.prepare(`
    SELECT campaign_id, name, unit_name_singular, unit_name_plural, unit_icon_url
    FROM campaigns
    WHERE status = 'active' AND deleted_at IS NULL
    LIMIT 1;
  `)

  // Последна РЕАЛНО активирана поне веднъж (EXISTS campaign_activated —
  // изключва scheduled кампании, изтекли преди да бъдат активирани, viж
  // expireScheduledCampaignWithoutActivating/'campaign_expired_before_activation'
  // в campaignsStore.ts, §6: "не показвай... планирана кампания, изтекла
  // преди активиране, като проведена") кампания, вече приключена/спряна.
  // ORDER BY updated_at DESC — finishCampaign/stopCampaign пипат updated_at
  // точно в момента на преход и нищо не го променя после (кампания в
  // 'finished'/'stopped' вече не е editable, виж campaignsStore.ts
  // updateCampaign guard-а), затова е надежден "кога приключи" sort key,
  // без нужда от допълнителен JOIN към campaign_events. ПРЕДНАМЕРЕНО БЕЗ
  // deleted_at филтър — soft-delete не трябва да заличи резултата (§6:
  // "Soft-delete на кампания не трябва да унищожи резултата").
  const selectLastFinishedCampaignForProfileSummaryStatement = database.prepare(`
    SELECT campaign_id, name, unit_name_singular, unit_name_plural, unit_icon_url
    FROM campaigns c
    WHERE c.status IN ('finished', 'stopped')
      AND EXISTS (
        SELECT 1 FROM campaign_events ce
        WHERE ce.campaign_id = c.campaign_id AND ce.event_type = 'campaign_activated'
      )
    ORDER BY c.updated_at DESC, c.rowid DESC
    LIMIT 1;
  `)

  const selectCampaignTierRewardRowsForSummaryStatement = database.prepare(`
    SELECT crt.tier_id AS tier_id, crt.threshold_units AS threshold_units,
           ctr.tier_reward_id AS tier_reward_id, ctr.reward_type AS reward_type,
           ctr.reward_payload_json AS reward_payload_json
    FROM campaign_reward_tiers crt
    JOIN campaign_tier_rewards ctr ON ctr.tier_id = crt.tier_id
    WHERE crt.campaign_id = ?
    ORDER BY crt.threshold_units ASC, ctr.rowid ASC;
  `)

  const selectProfileClaimedTierRewardIdsStatement = database.prepare(`
    SELECT tier_reward_id FROM campaign_reward_claims WHERE campaign_id = ? AND profile_id = ?;
  `)

  function buildTierViewsForProfileSummary(
    campaignId: string,
    profileId: string,
    unitsTotal: number,
  ): CampaignProfileTierView[] {
    const rows = selectCampaignTierRewardRowsForSummaryStatement.all(campaignId) as Array<{
      tier_id: string
      threshold_units: number
      tier_reward_id: string
      reward_type: CampaignAdminRewardTypeLocal
      reward_payload_json: string
    }>
    const claimedIds = new Set(
      (selectProfileClaimedTierRewardIdsStatement.all(campaignId, profileId) as Array<{ tier_reward_id: string }>).map(
        (row) => row.tier_reward_id,
      ),
    )

    const tiersById = new Map<string, CampaignProfileTierView>()
    const tierOrder: string[] = []

    for (const row of rows) {
      let tier = tiersById.get(row.tier_id)
      if (tier === undefined) {
        tier = { tierId: row.tier_id, thresholdUnits: row.threshold_units, rewards: [] }
        tiersById.set(row.tier_id, tier)
        tierOrder.push(row.tier_id)
      }

      const reward = parseRewardViewForSummary(row.reward_type, row.reward_payload_json)
      if (reward === null) continue

      const status: CampaignProfileTierRewardStatus = claimedIds.has(row.tier_reward_id)
        ? 'granted'
        : row.threshold_units <= unitsTotal
          ? 'pending'
          : 'locked'

      tier.rewards.push({ tierRewardId: row.tier_reward_id, reward, status })
    }

    return tierOrder.map((tierId) => tiersById.get(tierId)!)
  }

  type CampaignAdminRewardTypeLocal = 'yellow_coins' | 'vip_days' | 'gift_item'

  function parseRewardViewForSummary(
    rewardType: CampaignAdminRewardTypeLocal,
    rewardPayloadJson: string,
  ): CampaignProfileTierRewardView | null {
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(rewardPayloadJson) as Record<string, unknown>
    } catch {
      return null
    }

    if (rewardType === 'yellow_coins') {
      const amount = Number(payload.amount)
      return Number.isFinite(amount) && amount > 0 ? { rewardType: 'yellow_coins', amount } : null
    }

    if (rewardType === 'vip_days') {
      const days = Number(payload.amount)
      return Number.isFinite(days) && days > 0 ? { rewardType: 'vip_days', days } : null
    }

    const giftItemId = typeof payload.giftItemId === 'string' ? payload.giftItemId : ''
    if (giftItemId.length === 0) return null
    const giftItemRow = selectGiftItemStatement.get(giftItemId) as
      | { gift_item_id: string; name: string; image_url: string; price: number; is_active: number; deleted_at: string | null }
      | undefined
    return {
      rewardType: 'gift_item',
      giftItemId,
      name: giftItemRow?.name ?? null,
      imageUrl: giftItemRow?.image_url ?? null,
    }
  }

  const selectEarningPackageUnitsStatement = database.prepare(`
    SELECT units_per_purchase FROM campaign_package_earn_rules WHERE campaign_id = ? AND units_per_purchase > 0;
  `)

  /** Текстът по правилата, действащи в момента. Грешка в правилата → без текст (обобщението не се проваля). */
  function describeActiveCampaignEarnHint(campaign: CampaignBasicSummaryRow, includeDomino: boolean): string | null {
    try {
      return describeCampaignEarnHint({
        rules: ruleSetReader.ruleSetAt(campaign.campaign_id, new Date().toISOString()),
        purchaseUnits: (selectEarningPackageUnitsStatement.all(campaign.campaign_id) as Array<{ units_per_purchase: number }>)
          .map((row) => row.units_per_purchase),
        unitNameSingular: campaign.unit_name_singular,
        unitNamePlural: campaign.unit_name_plural,
        includeDomino,
      })
    } catch (error) {
      console.error(`[campaign-credit-store] earn hint failed campaign=${campaign.campaign_id}`, error)
      return null
    }
  }

  function getProfileCampaignSummary(profileId: string, options?: { includeDomino?: boolean }): PlayerCampaignProfileSummary {
    const activeCampaignRow = selectActiveCampaignForProfileSummaryStatement.get() as CampaignBasicSummaryRow | undefined
    let active: ActiveCampaignProfileProgress | null = null
    if (activeCampaignRow !== undefined) {
      const unitsTotal = getProfileCampaignTotalInternal(activeCampaignRow.campaign_id, profileId)
      const tiers = buildTierViewsForProfileSummary(activeCampaignRow.campaign_id, profileId, unitsTotal)
      const nextIncompleteTier = tiers.find((tier) => tier.rewards.some((entry) => entry.status !== 'granted')) ?? null
      active = {
        campaignId: activeCampaignRow.campaign_id,
        campaignName: activeCampaignRow.name,
        unitNameSingular: activeCampaignRow.unit_name_singular,
        unitNamePlural: activeCampaignRow.unit_name_plural,
        unitIconUrl: activeCampaignRow.unit_icon_url,
        unitsTotal,
        tiers,
        nextIncompleteTier,
        earnHint: describeActiveCampaignEarnHint(activeCampaignRow, options?.includeDomino !== false),
      }
    }

    const lastFinishedRow = selectLastFinishedCampaignForProfileSummaryStatement.get() as CampaignBasicSummaryRow | undefined
    let lastFinished: LastFinishedCampaignProfileResult | null = null
    if (lastFinishedRow !== undefined) {
      lastFinished = {
        campaignId: lastFinishedRow.campaign_id,
        campaignName: lastFinishedRow.name,
        unitNameSingular: lastFinishedRow.unit_name_singular,
        unitNamePlural: lastFinishedRow.unit_name_plural,
        unitIconUrl: lastFinishedRow.unit_icon_url,
        unitsTotal: getProfileCampaignTotalInternal(lastFinishedRow.campaign_id, profileId),
      }
    }

    return { active, lastFinished }
  }

  return {
    creditCampaignUnits,
    creditMatchParticipants,
    readSvaraSettledMatch,
    getCreditScanHints,
    getCreditConfigFingerprint,
    hasCreditCandidateCampaign,
    listCreditCandidateWindows,
    applyManualAdjustment,
    getProfileCampaignTotal: getProfileCampaignTotalInternal,
    getMatchCreditSnapshot: getMatchCreditSnapshotInternal,
    getProfileCampaignSummary,
    listPendingNotifications,
    acknowledgeNotification,
    listPendingGiftRewardGaps,
    retryPendingGiftReward,
    close: () => database.close(),
  }
}

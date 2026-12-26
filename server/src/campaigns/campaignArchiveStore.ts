// Campaign Archive Store — Фаза 11: окончателен архив на приключили/спрени
// кампании (замразена обобщена статистика + Топ 10), reconciliation-gated
// архивиране, и read-only изгледи за admin "Приключили кампании" екрана.
//
// Транзакционен модел: собствена DatabaseSync connection + busy_timeout
// (mirror на campaignsStore.ts/campaignCreditStore.ts/campaignAdminStore.ts).
// archiveCampaign() е ЕДНА `BEGIN IMMEDIATE` ... `COMMIT` транзакция —
// write lock-ът гарантира, че никакво конкурентно creditCampaignUnits()
// извикване не може да вмъкне нов campaign_unit_ledger/campaign_reward_claims
// ред за тая кампания между readiness recheck-а и самия INSERT в
// campaign_archive_summary/campaign_archive_top10 (задачата §5: "При
// промяна между проверката и самото архивиране трябва да има
// транзакционна защита срещу състезание с кредитиращите операции").
//
// "Reconciliation complete" тук е ЦЕЛЕНАСОЧЕНА, campaign-scoped проверка
// (виж checkCampaignArchivalReadiness) — НЕ извод от текущата позиция на
// глобалните durable cursor-и в campaign_credit_reconciliation_state
// (campaignGameHooks.ts). Причина: тия cursor-и напредват монотонно през
// ВСЕ РАСТЯЩИ таблици (нови мачове/покупки продължават да се случват и
// след края на тая кампания) — "cursor >= campaign.endsAt" НИТО е
// необходимо (cursor-ът може изобщо да не е напреднал, защото fast-path
// hook-ът вече е credit-нал всичко навреме, без backlog), НИТО достатъчно
// (cursor-ът може да е далеко напред, докато ТАЗИ кампания все пак има
// изолиран пропуск, напр. от insufficient-stake-info skip). Директна,
// per-campaign "има ли ОЩЕ ред в тоя времеви прозорец, който не е вече в
// campaign_unit_ledger" проверка е единствения безопасен начин да се
// гарантира §4's "безопасен механизъм за достигане до край на приложимите
// записи".
//
// §4 изрично: "Непрочетените поздравителни известия сами по себе си не
// трябва да блокират архивирането" — campaign_reward_notifications
// (pending/acknowledged) НЕ участва в readiness проверката по-долу,
// умишлено. "Непредоставените дължими награди... трябва да бъдат изрично
// отчетени и разрешени" — campaignCreditStore.listPendingGiftRewardGaps()
// (вече съществуващ, Фаза 2 корекция) Е включена, реюзната, не дублирана.

import { randomUUID } from 'node:crypto'
import type { CampaignActionActor, CampaignId } from './campaignsStore.js'
import type { CampaignCreditStore } from './campaignCreditStore.js'
import { campaignDidWin, isDominoCampaignWin, parseSvaraSettledMatchRow } from './campaignCreditStore.js'
import { dbDateToUtc } from '../db/dbDate.js'
import {
  campaignRuleSetAt,
  campaignRuleSetLetsLosersEarn,
  campaignRuleTimelineSets,
  createCampaignRuleSetReader,
  decideCampaignGameCredit,
  type CampaignGameKind,
} from './campaignEarnRuleSet.js'
import {
  DOMINO_MATCH_TABLE_KIND,
  isCampaignTableKindEligible,
  LUDO_MATCH_TABLE_KIND,
  SVARA_MATCH_TABLE_KIND,
  type CampaignTableKind,
} from './campaignTableKind.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

export type CampaignArchivalReadiness = {
  pendingBelotWin: number
  pendingBelotLegacy: number
  pendingLudoWin: number
  pendingSvaraWin: number
  /** Етап 9Б: недоставени събития „мачът е приключил“ на Домино в периода на кампанията (отчитането им е още в ход). */
  pendingDominoWin: number
  pendingPurchaseCoin: number
  pendingPurchaseBundle: number
  pendingPurchaseVip: number
  pendingGiftRewardGaps: number
}

function readinessIsClear(readiness: CampaignArchivalReadiness): boolean {
  return (
    readiness.pendingBelotWin === 0 &&
    readiness.pendingBelotLegacy === 0 &&
    readiness.pendingLudoWin === 0 &&
    readiness.pendingSvaraWin === 0 &&
    readiness.pendingDominoWin === 0 &&
    readiness.pendingPurchaseCoin === 0 &&
    readiness.pendingPurchaseBundle === 0 &&
    readiness.pendingPurchaseVip === 0 &&
    readiness.pendingGiftRewardGaps === 0
  )
}

export type CampaignArchiveSummary = {
  campaignId: CampaignId
  endedReason: 'expired' | 'stopped'
  participantsCount: number
  totalUnits: number
  unitsFromBelot: number
  unitsFromLudo: number
  unitsFromSvara: number
  /** Етап 9Б: единици от „Домино“ (0 за досегашните архиви). */
  unitsFromDomino: number
  unitsFromPurchases: number
  unitsFromAdminAdjustments: number
  rewardsGrantedCount: number
  unitIconUrlAtArchive: string | null
  archivedAt: string
}

export type CampaignArchiveTop10Entry = {
  rank: number
  profileId: string | null
  displayNameAtArchive: string
  rankTitleAtArchive: string | null
  unitsTotal: number
}

export type CampaignArchiveDetail = {
  campaignId: CampaignId
  name: string
  startsAt: string
  endsAt: string
  unitNameSingular: string
  unitNamePlural: string
  summary: CampaignArchiveSummary
  top10: CampaignArchiveTop10Entry[]
}

/** Admin "Приключили кампании" списък — покрива архивирани И finished/stopped-но-още-неархивирани (§7: "Покажи ясно ако кампанията... все още очаква reconciliation или архивиране"). */
export type AdminFinishedCampaignListRow = {
  campaignId: CampaignId
  name: string
  status: 'finished' | 'stopped'
  startsAt: string
  endsAt: string
  unitNameSingular: string
  unitNamePlural: string
  archivedAt: string | null
  /** null докато не е архивирана — admin UI показва "очаква архивиране" вместо число. */
  totalUnits: number | null
  participantsCount: number | null
}

export type GetArchivalReadinessResult =
  | { ok: true; campaignStatus: 'finished' | 'stopped'; readiness: CampaignArchivalReadiness; ready: boolean }
  | { ok: false; reason: 'campaign_not_found' | 'already_archived' | 'not_finished' }

export type ArchiveCampaignResult =
  | { ok: true; alreadyArchived: boolean; detail: CampaignArchiveDetail }
  | { ok: false; reason: 'campaign_not_found' | 'not_finished' }
  | { ok: false; reason: 'reconciliation_incomplete'; readiness: CampaignArchivalReadiness }

export type CampaignArchiveStore = {
  getArchivalReadiness: (campaignId: CampaignId) => GetArchivalReadinessResult
  /**
   * unitIconUrlAtArchive — ПРЕ-изчислен от caller-а (index.ts, единственото
   * място с upload-path/filesystem достъп, виж doc коментара в
   * campaignThemeAssets.ts) чрез еднократно физическо копиране на текущия
   * campaigns.unit_icon_url ПРЕДИ тая извикване, ако кампанията има иконка.
   * Тоя store остава чист DB модул, без директна fs зависимост (mirror на
   * установения принцип в campaignCreditStore.ts/campaignAdminStore.ts).
   * Идемпотентно — повторно извикване върху вече архивирана кампания
   * връща `alreadyArchived:true` със СЪЩЕСТВУВАЩИЯ (непроменен) детайл,
   * игнорирайки подадения unitIconUrlAtArchive (вече архивираното копие
   * остава единствения валиден snapshot — "Повторното архивиране трябва
   * да бъде идемпотентно, а не да презаписва историческите резултати").
   */
  archiveCampaign: (
    campaignId: CampaignId,
    actor: CampaignActionActor,
    unitIconUrlAtArchive: string | null,
  ) => ArchiveCampaignResult
  getArchiveDetail: (campaignId: CampaignId) => CampaignArchiveDetail | null
  listFinishedCampaignsForAdmin: () => AdminFinishedCampaignListRow[]
  /** Кандидати за автоматично архивиране (scheduler job) — finished/stopped, не-изтрити, не-архивирани. */
  listArchivableCandidateIds: () => CampaignId[]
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
  archived_at: string | null
  deleted_at: string | null
}

export async function createCampaignArchiveStore(
  databaseFilePath: string,
  campaignCreditStore: CampaignCreditStore,
): Promise<CampaignArchiveStore> {
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })
  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')
  database.exec('PRAGMA busy_timeout = 5000;')

  const selectCampaignStatement = database.prepare(`
    SELECT campaign_id, name, status, starts_at, ends_at, unit_name_singular, unit_name_plural, archived_at, deleted_at
    FROM campaigns
    WHERE campaign_id = ?
    LIMIT 1;
  `)

  const selectStoppedEventStatement = database.prepare(`
    SELECT created_at FROM campaign_events
    WHERE campaign_id = ? AND event_type = 'campaign_stopped'
    ORDER BY created_at ASC
    LIMIT 1;
  `)

  // Mirror на campaignCreditStore.ts::getEffectiveWindowEndIso — виж doc
  // коментара там за пълния rationale ("ends_at продължава да сочи
  // оригинално планирания край дори след ръчно спиране"). Тук е
  // независимо дефинирана (не imported) само защото оригиналната е
  // closure-local върху ДРУГА DatabaseSync connection, не защото логиката
  // реално се различава — запазвай 1:1 синхронизирана с оригинала.
  function getEffectiveWindowEndIso(campaign: CampaignRow): string {
    if (campaign.status !== 'stopped') return campaign.ends_at
    const row = selectStoppedEventStatement.get(campaign.campaign_id) as { created_at: string } | undefined
    return row === undefined ? campaign.ends_at : row.created_at
  }

  function insertEvent(campaignId: CampaignId, eventType: string, actor: CampaignActionActor, payload: Record<string, unknown>): void {
    const actorProfileId = actor.type === 'admin' ? actor.profileId : null
    database.prepare(`
      INSERT INTO campaign_events (event_id, campaign_id, event_type, actor_profile_id, payload_json)
      VALUES (?, ?, ?, ?, ?);
    `).run(randomUUID(), campaignId, eventType, actorProfileId, JSON.stringify({ ...payload, actorType: actor.type }))
  }

  function rollback(): void {
    try {
      database.exec('ROLLBACK;')
    } catch {
      // ignore — само след вече известена грешка по-горе
    }
  }

  // ─── Readiness (campaign-scoped "каквото ВСЕ ОЩЕ не е credit-нато в тоя прозорец") ───

  // Елигибилност (profile_kind='human' AND is_temporary=0) и турнирно
  // изключване (Белот) МИРОРват точно проверките, прилагани при реалното
  // начисляване (campaignCreditStore.ts::isProfileEligibleForGameCredit,
  // campaignGameHooks.ts::recordBelotMatchForCampaign's isTournamentMatch
  // guard) — defense-in-depth поправка от Фаза 12 §2 одита. Без тях, ред в
  // belot_match_completion_ledger/ludo_room_matches за ПОСТОЯНЕН каталожен
  // бот (profile_kind='bot', is_temporary=0 — различен от ефемерен
  // 'temp-bot-*', който никога не получава ред там) или за турнирен мач
  // (изрично изключен от начисляване, виж campaignGameHooks.ts doc
  // коментара) НИКОГА не би удовлетворил NOT EXISTS campaign_unit_ledger
  // проверката (creditCampaignUnits отказва да пише ред за тях) — readiness
  // би останал "pending" ЗАВИНАГИ, блокирайки архивирането permanently,
  // директно противно на задачата: "Недопустимите събития не трябва да
  // блокират архивирането завинаги."
  const ELIGIBLE_PROFILE_SQL = `
          EXISTS (
            SELECT 1 FROM profiles p
            WHERE p.profile_id = {alias}.{column} AND p.profile_kind = 'human' AND p.is_temporary = 0
          )`

  // Фаза 12.1 — "дължимо" = събитие, за което creditCampaignUnits() реално
  // би начислил > 0 единици за ТАЗИ кампания. Без такова правило
  // начисляването пише 0 единици или изобщо не пише ред — такова събитие не
  // е дължимо и не бива да блокира архива.
  //
  // Етап 2 (Свара/общо правило/видове маси/версии) — за игрите решението
  // вече НЕ се дублира в SQL: заявките връщат кандидат-редовете (период,
  // допустим профил, не-турнир, без начисление) с евтин предварителен филтър
  // (победител или кампания, при която губещ може да получи единици; вид
  // маса, приеман от поне една версия), а окончателното "дължимо" се решава
  // от СЪЩАТА функция като начисляването (decideCampaignGameCredit) по
  // версията на правилата, действала в момента на мача, и със същата точна
  // проверка на периода (ms, както resolveCampaignForEvent). Параметрите на
  // всяка заявка: начало, край, [флагове на филтъра].

  // Mirror на legacy sweep-а (campaignGameHooks.ts): собствен stake_debit ->
  // неговата сума; друг участник в стаята е дебитиран, този не -> NULL
  // (insufficient info — reconciliation прескача реда, никога не го
  // начислява, затова не може и да блокира); никой не е дебитиран -> 0.
  const LEGACY_BELOT_STAKE_SQL = `
          (CASE
            WHEN EXISTS (
              SELECT 1 FROM match_economy_ledger mel
              WHERE mel.room_id = pmr.room_id AND mel.profile_id = pmr.profile_id AND mel.entry_type = 'stake_debit'
            ) THEN (
              SELECT mel.amount FROM match_economy_ledger mel
              WHERE mel.room_id = pmr.room_id AND mel.profile_id = pmr.profile_id AND mel.entry_type = 'stake_debit'
              LIMIT 1
            )
            WHEN EXISTS (
              SELECT 1 FROM match_economy_ledger mel WHERE mel.room_id = pmr.room_id AND mel.entry_type = 'stake_debit'
            ) THEN NULL
            ELSE 0
          END)`

  // Белот (нов ledger): видът маса е трайната колона table_kind (NULL = неизвестен).
  const selectPendingBelotWinCandidatesStatement = database.prepare(`
    SELECT bmcl.stake_amount AS stake_amount, bmcl.did_win AS did_win, bmcl.table_kind AS table_kind, bmcl.ended_at AS event_at
    FROM belot_match_completion_ledger bmcl
    WHERE bmcl.is_guest_trial = 0 AND bmcl.profile_id IS NOT NULL
      AND datetime(bmcl.ended_at) >= datetime(?) AND datetime(bmcl.ended_at) <= datetime(?)
      AND (bmcl.did_win = 1 OR ?)
      AND ((bmcl.table_kind = 'private' AND ?) OR (bmcl.table_kind = 'random' AND ?) OR (bmcl.table_kind IS NULL AND ?))
      AND ${ELIGIBLE_PROFILE_SQL.replace('{alias}', 'bmcl').replace('{column}', 'profile_id')}
      AND NOT EXISTS (
        SELECT 1 FROM tournament_matches tm WHERE tm.room_id = bmcl.room_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM campaign_unit_ledger cul
        WHERE cul.source_type = 'belot_win' AND cul.profile_id = bmcl.profile_id AND cul.source_id = bmcl.match_scope
      );
  `)

  // Белот (legacy): видът маса винаги е неизвестен; ставката — LEGACY_BELOT_STAKE_SQL (NULL → никога не се начислява).
  const selectPendingBelotLegacyCandidatesStatement = database.prepare(`
    SELECT ${LEGACY_BELOT_STAKE_SQL} AS stake_amount, pmr.did_win AS did_win, pmr.completed_at AS event_at
    FROM profile_match_results pmr
    WHERE pmr.is_guest_trial = 0 AND pmr.profile_id IS NOT NULL
      AND datetime(pmr.completed_at) >= datetime(?) AND datetime(pmr.completed_at) <= datetime(?)
      AND (pmr.did_win = 1 OR ?)
      AND ?
      AND ${ELIGIBLE_PROFILE_SQL.replace('{alias}', 'pmr').replace('{column}', 'profile_id')}
      AND NOT EXISTS (
        SELECT 1 FROM tournament_matches tm WHERE tm.room_id = pmr.room_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM campaign_unit_ledger cul
        WHERE cul.source_type = 'belot_win' AND cul.profile_id = pmr.profile_id
          AND (cul.source_id = pmr.room_id OR cul.source_id LIKE pmr.room_id || ':v%')
      )
      AND NOT EXISTS (
        SELECT 1 FROM belot_match_completion_ledger bmcl2
        WHERE bmcl2.room_id = pmr.room_id AND bmcl2.profile_id = pmr.profile_id
      );
  `)

  // Ludo: за разлика от Белот, ludo_room_matches пази ЕДИН ред на мач, не
  // на участник — пълният ростер е в players_json (виж doc коментара в
  // campaignGameHooks.ts::reconcileMissingLudoCampaignCredits за същия
  // json_each подход, вече доказано наличен). Разгъва по участник, за да
  // може губещ participant под credit_mode='all_participants' коректно
  // да блокира архива, докато не е начислен. Видът маса — винаги частна.
  const selectPendingLudoWinCandidatesStatement = database.prepare(`
    SELECT lrm.stake AS stake_amount,
           COALESCE(
             (SELECT pcgl.did_win FROM profile_completed_game_ledger pcgl
              WHERE pcgl.scope_id = lrm.match_id AND pcgl.profile_id = json_extract(je.value, '$.profileId') AND pcgl.source = 'ludo_match'),
             CASE WHEN json_extract(je.value, '$.profileId') = lrm.winner_profile_id THEN 1 ELSE 0 END
           ) AS did_win,
           lrm.finished_at AS event_at
    FROM ludo_room_matches lrm, json_each(lrm.players_json) je
    WHERE lrm.status = 'finished' AND lrm.winner_profile_id IS NOT NULL
      AND datetime(lrm.finished_at) >= datetime(?) AND datetime(lrm.finished_at) <= datetime(?)
      AND (json_extract(je.value, '$.profileId') = lrm.winner_profile_id OR ?)
      AND ?
      AND EXISTS (
        SELECT 1 FROM profiles p
        WHERE p.profile_id = json_extract(je.value, '$.profileId') AND p.profile_kind = 'human' AND p.is_temporary = 0
      )
      AND NOT EXISTS (
        SELECT 1 FROM campaign_unit_ledger cul
        WHERE cul.source_type = 'ludo_win' AND cul.source_id = lrm.match_id
          AND cul.profile_id = json_extract(je.value, '$.profileId')
      );
  `)

  // „Свара“: само успешно уредени платени мачове (status='paid', победител),
  // по действителния момент на приключване (finished_at — 'YYYY-MM-DD
  // HH:MM:SS', затова границите се подават в същия формат: индексът
  // idx_svara_match_snapshots_finished_at). Без snapshot_json. Видът маса —
  // винаги частна. Параметри: начало, край (включително, секунди), флагове.
  let selectPendingSvaraWinCandidatesStatement: ReturnType<SqliteDatabase['prepare']> | null = null
  function pendingSvaraWinCandidatesStatement(): ReturnType<SqliteDatabase['prepare']> {
    selectPendingSvaraWinCandidatesStatement ??= database.prepare(`
      SELECT s.match_id AS match_id, f.participants_json AS participants_json, f.winner_profile_id AS winner_profile_id,
             json_extract(f.terms_json, '$.entryFee') AS entry_fee, s.finished_at AS finished_at, f.winner_controlled_by_bot AS winner_controlled_by_bot, je.value AS profile_id
      FROM svara_match_snapshots s INDEXED BY idx_svara_match_snapshots_finished_at
      CROSS JOIN svara_match_finance f ON f.match_id = s.match_id
      CROSS JOIN json_each(f.participants_json) je
      WHERE s.match_status = 'finished' AND s.finished_at IS NOT NULL
        AND s.finished_at >= ? AND s.finished_at <= ?
        AND f.status = 'paid' AND f.winner_profile_id IS NOT NULL
        AND (je.value = f.winner_profile_id OR ?)
        AND ?
        AND EXISTS (
          SELECT 1 FROM profiles p
          WHERE p.profile_id = je.value AND p.profile_kind = 'human' AND p.is_temporary = 0
        )
        AND NOT EXISTS (
          SELECT 1 FROM campaign_unit_ledger cul
          WHERE cul.source_type = 'svara_win' AND cul.source_id = s.match_id AND cul.profile_id = je.value
        );
    `)
    return selectPendingSvaraWinCandidatesStatement
  }

  // „Домино“ (Етап 9Б): само приключили мачове (match_status='finished') с платен вход, по действителния момент на приключване (finished_at_ms, Unix ms — покрива го частичният индекс
  // idx_domino_match_snapshots_finished_at). Разгъва се по участник (ВСИЧКИ първоначални участници); тежкият snapshot_json не се чете. Видът маса — винаги частна. Решението „победа“ е на isDominoCampaignWin
  // (победител, управляван от бот, остава участник с didWin=false). Параметри: начало, край (включително, ms), флагове. Липсва таблица/индекс → null (нищо не блокира). Анулираните мачове не са тук.
  let selectPendingDominoWinStatement: ReturnType<SqliteDatabase['prepare']> | null | undefined
  function pendingDominoWinCandidatesStatement(): ReturnType<SqliteDatabase['prepare']> | null {
    if (selectPendingDominoWinStatement !== undefined) return selectPendingDominoWinStatement
    const build = (indexHint: string): ReturnType<SqliteDatabase['prepare']> => database.prepare(`
      SELECT s.match_id AS match_id, p.profile_id AS profile_id, r.winner_profile_id AS winner_profile_id,
             r.winner_controlled_by_bot AS winner_controlled_by_bot, t.entry_fee AS entry_fee, s.finished_at_ms AS finished_at_ms
      FROM domino_match_snapshots s${indexHint}
      CROSS JOIN domino_match_results r ON r.match_id = s.match_id
      CROSS JOIN domino_match_tables t ON t.match_id = s.match_id
      CROSS JOIN domino_match_players p ON p.match_id = s.match_id
      WHERE s.match_status = 'finished' AND s.finished_at_ms IS NOT NULL
        AND s.finished_at_ms >= ? AND s.finished_at_ms <= ?
        AND t.entry_fee > 0
        AND (p.profile_id = r.winner_profile_id OR ?)
        AND ?
        AND EXISTS (
          SELECT 1 FROM profiles pr
          WHERE pr.profile_id = p.profile_id AND pr.profile_kind = 'human' AND pr.is_temporary = 0
        )
        AND NOT EXISTS (
          SELECT 1 FROM campaign_unit_ledger cul
          WHERE cul.source_type = 'domino_win' AND cul.source_id = s.match_id AND cul.profile_id = p.profile_id
        );
    `)
    try {
      selectPendingDominoWinStatement = build(' INDEXED BY idx_domino_match_snapshots_finished_at')
    } catch {
      try {
        selectPendingDominoWinStatement = build('') // стара изолирана база без индекса за приключване
      } catch {
        selectPendingDominoWinStatement = null // няма таблици на Домино
      }
    }
    return selectPendingDominoWinStatement
  }

  // packageKeyColumn — същата колона, която campaignPurchaseHooks.ts
  // (PURCHASE_LEDGER_CONFIGS) подава като packageKey при начисляване.
  function makePendingPurchaseStatement(
    tableName: 'coin_purchase_ledger' | 'bundle_purchase_ledger' | 'vip_purchase_ledger',
    packageKeyColumn: 'package_key_snapshot' | 'package_id',
  ): ReturnType<SqliteDatabase['prepare']> {
    return database.prepare(`
      SELECT COUNT(*) AS c FROM ${tableName} t
      WHERE t.status = 'paid' AND t.credited_at IS NOT NULL AND t.profile_id IS NOT NULL
        AND datetime(t.credited_at) >= datetime(?) AND datetime(t.credited_at) < datetime(?)
        AND ${ELIGIBLE_PROFILE_SQL.replace('{alias}', 't').replace('{column}', 'profile_id')}
        AND NOT EXISTS (
          SELECT 1 FROM campaign_unit_ledger cul
          WHERE cul.source_type = 'package_purchase' AND cul.source_id = t.purchase_id AND cul.profile_id = t.profile_id
        )
        AND EXISTS (
          SELECT 1 FROM campaign_package_earn_rules per
          WHERE per.campaign_id = ? AND per.package_key = t.${packageKeyColumn} AND per.units_per_purchase > 0
        );
    `)
  }
  const countPendingCoinStatement = makePendingPurchaseStatement('coin_purchase_ledger', 'package_key_snapshot')
  const countPendingBundleStatement = makePendingPurchaseStatement('bundle_purchase_ledger', 'package_key_snapshot')
  const countPendingVipStatement = makePendingPurchaseStatement('vip_purchase_ledger', 'package_id')

  const ruleSetReader = createCampaignRuleSetReader(database)

  function toSqliteSeconds(ms: number): string {
    return new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
  }

  function computeReadiness(campaign: CampaignRow): CampaignArchivalReadiness {
    const startsAt = campaign.starts_at
    const effectiveEndIso = getEffectiveWindowEndIso(campaign)
    const one = (stmt: ReturnType<SqliteDatabase['prepare']>) =>
      (stmt.get(startsAt, effectiveEndIso, campaign.campaign_id) as { c: number }).c

    // Игри — решението на начисляването (виж doc коментара по-горе).
    const startMs = new Date(dbDateToUtc(startsAt)).getTime()
    const endMs = new Date(dbDateToUtc(effectiveEndIso)).getTime()
    const timeline = ruleSetReader.loadTimeline(campaign.campaign_id)
    const ruleSets = campaignRuleTimelineSets(timeline)
    const losersFlag = ruleSets.some(campaignRuleSetLetsLosersEarn) ? 1 : 0
    const acceptsFlag = (kind: CampaignTableKind | null) => (ruleSets.some((rules) => isCampaignTableKindEligible(rules.tableKinds, kind)) ? 1 : 0)
    const privateFlag = acceptsFlag('private')
    const randomFlag = acceptsFlag('random')
    const unknownFlag = acceptsFlag(null)
    const isDue = (event: { gameKind: CampaignGameKind; eventAt: Date; stakeAmount: number | null; didWin: boolean; tableKind: CampaignTableKind | null }): boolean => {
      const eventMs = event.eventAt.getTime()
      // Точно като resolveCampaignForEvent (ms): извън периода → никога за тази кампания.
      if (!Number.isFinite(eventMs) || !(startMs <= eventMs && eventMs < endMs)) return false
      if (event.stakeAmount === null) return false
      const decision = decideCampaignGameCredit(campaignRuleSetAt(timeline, event.eventAt.toISOString()), {
        gameKind: event.gameKind,
        stakeAmount: event.stakeAmount,
        didWin: event.didWin,
        tableKind: event.tableKind,
      })
      return decision.kind === 'units' && decision.units > 0
    }
    const eventAtOf = (raw: string) => new Date(dbDateToUtc(raw))

    let pendingBelotWin = 0
    for (const row of selectPendingBelotWinCandidatesStatement.all(
      startsAt, effectiveEndIso, losersFlag, privateFlag, randomFlag, unknownFlag,
    ) as Array<{ stake_amount: number; did_win: number; table_kind: string | null; event_at: string }>) {
      const tableKind = row.table_kind === 'private' || row.table_kind === 'random' ? row.table_kind : null
      if (isDue({ gameKind: 'belot', eventAt: eventAtOf(row.event_at), stakeAmount: row.stake_amount, didWin: row.did_win === 1, tableKind })) pendingBelotWin += 1
    }

    let pendingBelotLegacy = 0
    for (const row of selectPendingBelotLegacyCandidatesStatement.all(
      startsAt, effectiveEndIso, losersFlag, unknownFlag,
    ) as Array<{ stake_amount: number | null; did_win: number; event_at: string }>) {
      if (isDue({ gameKind: 'belot', eventAt: eventAtOf(row.event_at), stakeAmount: row.stake_amount, didWin: row.did_win === 1, tableKind: null })) pendingBelotLegacy += 1
    }

    let pendingLudoWin = 0
    for (const row of selectPendingLudoWinCandidatesStatement.all(
      startsAt, effectiveEndIso, losersFlag, privateFlag,
    ) as Array<{ stake_amount: number; did_win: number; event_at: string }>) {
      if (isDue({ gameKind: 'ludo', eventAt: eventAtOf(row.event_at), stakeAmount: row.stake_amount, didWin: row.did_win === 1, tableKind: LUDO_MATCH_TABLE_KIND })) pendingLudoWin += 1
    }

    let pendingSvaraWin = 0
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      for (const row of pendingSvaraWinCandidatesStatement().all(
        toSqliteSeconds(Math.floor(startMs / 1000) * 1000), toSqliteSeconds(Math.ceil(endMs / 1000) * 1000), losersFlag, privateFlag,
      ) as Array<{ match_id: string; participants_json: string; winner_profile_id: string | null; entry_fee: unknown; finished_at: string; winner_controlled_by_bot: number; profile_id: string }>) {
        // Същият парсер като начисляването; невалиден ред не се начислява → не е дължим.
        const match = parseSvaraSettledMatchRow(row)
        if (match === null || !match.participants.includes(row.profile_id)) continue
        if (isDue({ gameKind: 'svara', eventAt: match.finishedAt, stakeAmount: match.entryFee, didWin: campaignDidWin(row.profile_id === match.winnerProfileId, match.winnerControlledByBot), tableKind: SVARA_MATCH_TABLE_KIND })) pendingSvaraWin += 1
      }
    }

    let pendingDominoWin = 0
    const dominoStatement = pendingDominoWinCandidatesStatement()
    if (dominoStatement !== null && Number.isFinite(startMs) && Number.isFinite(endMs)) {
      for (const row of dominoStatement.all(startMs, endMs, losersFlag, privateFlag) as Array<{
        match_id: string; profile_id: string; winner_profile_id: string; winner_controlled_by_bot: number; entry_fee: number; finished_at_ms: number
      }>) {
        if (isDue({
          gameKind: 'domino',
          eventAt: new Date(Number(row.finished_at_ms)),
          stakeAmount: Number(row.entry_fee),
          didWin: isDominoCampaignWin(row.profile_id, row.winner_profile_id, row.winner_controlled_by_bot === 1),
          tableKind: DOMINO_MATCH_TABLE_KIND,
        })) pendingDominoWin += 1
      }
    }

    return {
      pendingBelotWin,
      pendingBelotLegacy,
      pendingLudoWin,
      pendingSvaraWin,
      pendingDominoWin,
      pendingPurchaseCoin: one(countPendingCoinStatement),
      pendingPurchaseBundle: one(countPendingBundleStatement),
      pendingPurchaseVip: one(countPendingVipStatement),
      pendingGiftRewardGaps: campaignCreditStore.listPendingGiftRewardGaps(campaign.campaign_id).length,
    }
  }

  function getArchivalReadiness(campaignId: CampaignId): GetArchivalReadinessResult {
    const campaign = selectCampaignStatement.get(campaignId) as CampaignRow | undefined
    if (campaign === undefined) return { ok: false, reason: 'campaign_not_found' }
    if (campaign.archived_at !== null) return { ok: false, reason: 'already_archived' }
    if (campaign.status !== 'finished' && campaign.status !== 'stopped') return { ok: false, reason: 'not_finished' }
    const readiness = computeReadiness(campaign)
    return { ok: true, campaignStatus: campaign.status, readiness, ready: readinessIsClear(readiness) }
  }

  // ─── Archive aggregation + freeze ───

  const selectUnitsBySourceTypeStatement = database.prepare(`
    SELECT source_type, COALESCE(SUM(units_amount), 0) AS total
    FROM campaign_unit_ledger
    WHERE campaign_id = ?
    GROUP BY source_type;
  `)

  const countParticipantsStatement = database.prepare(`
    SELECT COUNT(*) AS c FROM campaign_profile_totals WHERE campaign_id = ?;
  `)

  const countRewardsGrantedStatement = database.prepare(`
    SELECT COUNT(*) AS c FROM campaign_reward_claims WHERE campaign_id = ?;
  `)

  // Tie-break: units_total DESC, profile_id ASC (стабилно, детерминистично,
  // не изисква нова колона — задачата §6 иска САМО "предварително
  // определен стабилен вторичен критерий", не конкретна формула).
  // profile_id IS NOT NULL — hard-deleted участник (виж doc коментара най-
  // отгоре, §6/§11) не може да получи display_name_at_archive snapshot,
  // затова не влиза в Топ 10 (но продължава да участва в total_units/
  // participants_count чрез campaign_profile_totals реда си, непипнат).
  // profile_kind/is_temporary филтъра е defense-in-depth, НЕ primary
  // gate — creditCampaignUnits() вече никога не пише ред за бот/temp
  // профил (виж isProfileEligibleForGameCredit), но проверката тук е
  // евтина (индексиран JOIN) и прави Топ 10 computation-а коректен дори
  // ако тая гаранция някога се промени независимо.
  const selectTop10CandidatesStatement = database.prepare(`
    SELECT cpt.profile_id AS profile_id, cpt.units_total AS units_total,
           p.display_name AS display_name, p.rank_title AS rank_title
    FROM campaign_profile_totals cpt
    JOIN profiles p ON p.profile_id = cpt.profile_id
    WHERE cpt.campaign_id = ? AND cpt.profile_id IS NOT NULL
      AND p.profile_kind = 'human' AND p.is_temporary = 0
    ORDER BY cpt.units_total DESC, cpt.profile_id ASC
    LIMIT 10;
  `)

  const insertTop10RowStatement = database.prepare(`
    INSERT INTO campaign_archive_top10 (campaign_id, rank, profile_id, display_name_at_archive, rank_title_at_archive, units_total)
    VALUES (?, ?, ?, ?, ?, ?);
  `)

  const insertSummaryStatement = database.prepare(`
    INSERT INTO campaign_archive_summary (
      campaign_id, ended_reason, participants_count, total_units,
      units_from_belot, units_from_ludo, units_from_svara, units_from_domino, units_from_purchases, units_from_admin_adjustments,
      rewards_granted_count, unit_icon_url_at_archive
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
  `)

  const markCampaignArchivedStatement = database.prepare(`
    UPDATE campaigns SET archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE campaign_id = ?;
  `)

  function archiveCampaign(
    campaignId: CampaignId,
    actor: CampaignActionActor,
    unitIconUrlAtArchive: string | null,
  ): ArchiveCampaignResult {
    database.exec('BEGIN IMMEDIATE;')
    try {
      const campaign = selectCampaignStatement.get(campaignId) as CampaignRow | undefined
      if (campaign === undefined) {
        rollback()
        return { ok: false, reason: 'campaign_not_found' }
      }
      if (campaign.archived_at !== null) {
        // Идемпотентно — виж doc коментара на CampaignArchiveStore.archiveCampaign.
        database.exec('COMMIT;')
        const detail = getArchiveDetailInternal(campaignId)!
        return { ok: true, alreadyArchived: true, detail }
      }
      if (campaign.status !== 'finished' && campaign.status !== 'stopped') {
        rollback()
        return { ok: false, reason: 'not_finished' }
      }

      // Re-check ВЪТРЕ в BEGIN IMMEDIATE lock-а — транзакционна защита срещу
      // състезание с конкурентен creditCampaignUnits() (§5).
      const readiness = computeReadiness(campaign)
      if (!readinessIsClear(readiness)) {
        rollback()
        return { ok: false, reason: 'reconciliation_incomplete', readiness }
      }

      const unitsBySource = selectUnitsBySourceTypeStatement.all(campaignId) as Array<{ source_type: string; total: number }>
      const unitsOf = (sourceType: string) => unitsBySource.find((row) => row.source_type === sourceType)?.total ?? 0
      const unitsFromBelot = unitsOf('belot_win')
      const unitsFromLudo = unitsOf('ludo_win')
      const unitsFromSvara = unitsOf('svara_win')
      const unitsFromDomino = unitsOf('domino_win')
      const unitsFromPurchases = unitsOf('package_purchase')
      const unitsFromAdminAdjustments = unitsOf('admin_adjustment')
      const totalUnits = unitsFromBelot + unitsFromLudo + unitsFromSvara + unitsFromDomino + unitsFromPurchases + unitsFromAdminAdjustments

      const participantsCount = (countParticipantsStatement.get(campaignId) as { c: number }).c
      const rewardsGrantedCount = (countRewardsGrantedStatement.get(campaignId) as { c: number }).c
      const endedReason: 'expired' | 'stopped' = campaign.status === 'stopped' ? 'stopped' : 'expired'

      insertSummaryStatement.run(
        campaignId, endedReason, participantsCount, totalUnits,
        unitsFromBelot, unitsFromLudo, unitsFromSvara, unitsFromDomino, unitsFromPurchases, unitsFromAdminAdjustments,
        rewardsGrantedCount, unitIconUrlAtArchive,
      )

      const top10Candidates = selectTop10CandidatesStatement.all(campaignId) as Array<{
        profile_id: string; units_total: number; display_name: string; rank_title: string | null
      }>
      top10Candidates.forEach((row, index) => {
        insertTop10RowStatement.run(campaignId, index + 1, row.profile_id, row.display_name, row.rank_title, row.units_total)
      })

      markCampaignArchivedStatement.run(campaignId)
      insertEvent(campaignId, 'campaign_archived', actor, {
        endedReason, participantsCount, totalUnits, rewardsGrantedCount, top10Count: top10Candidates.length,
      })

      database.exec('COMMIT;')
      const detail = getArchiveDetailInternal(campaignId)!
      return { ok: true, alreadyArchived: false, detail }
    } catch (error) {
      rollback()
      throw error
    }
  }

  // ─── Read-only detail/list views ───

  const selectArchiveSummaryStatement = database.prepare(`
    SELECT campaign_id, ended_reason, participants_count, total_units,
           units_from_belot, units_from_ludo, units_from_svara, units_from_domino, units_from_purchases, units_from_admin_adjustments,
           rewards_granted_count, unit_icon_url_at_archive, archived_at
    FROM campaign_archive_summary
    WHERE campaign_id = ?
    LIMIT 1;
  `)

  const selectArchiveTop10Statement = database.prepare(`
    SELECT rank, profile_id, display_name_at_archive, rank_title_at_archive, units_total
    FROM campaign_archive_top10
    WHERE campaign_id = ?
    ORDER BY rank ASC;
  `)

  function getArchiveDetailInternal(campaignId: CampaignId): CampaignArchiveDetail | null {
    const campaign = selectCampaignStatement.get(campaignId) as CampaignRow | undefined
    const summaryRow = selectArchiveSummaryStatement.get(campaignId) as
      | {
          campaign_id: string; ended_reason: string; participants_count: number; total_units: number
          units_from_belot: number; units_from_ludo: number; units_from_svara: number; units_from_domino: number; units_from_purchases: number; units_from_admin_adjustments: number
          rewards_granted_count: number; unit_icon_url_at_archive: string | null; archived_at: string
        }
      | undefined
    if (campaign === undefined || summaryRow === undefined) return null

    const top10Rows = selectArchiveTop10Statement.all(campaignId) as Array<{
      rank: number; profile_id: string | null; display_name_at_archive: string; rank_title_at_archive: string | null; units_total: number
    }>

    return {
      campaignId: campaign.campaign_id,
      name: campaign.name,
      startsAt: campaign.starts_at,
      endsAt: campaign.ends_at,
      unitNameSingular: campaign.unit_name_singular,
      unitNamePlural: campaign.unit_name_plural,
      summary: {
        campaignId: summaryRow.campaign_id,
        endedReason: summaryRow.ended_reason as 'expired' | 'stopped',
        participantsCount: summaryRow.participants_count,
        totalUnits: summaryRow.total_units,
        unitsFromBelot: summaryRow.units_from_belot,
        unitsFromLudo: summaryRow.units_from_ludo,
        unitsFromSvara: summaryRow.units_from_svara,
        unitsFromDomino: summaryRow.units_from_domino,
        unitsFromPurchases: summaryRow.units_from_purchases,
        unitsFromAdminAdjustments: summaryRow.units_from_admin_adjustments,
        rewardsGrantedCount: summaryRow.rewards_granted_count,
        unitIconUrlAtArchive: summaryRow.unit_icon_url_at_archive,
        archivedAt: summaryRow.archived_at,
      },
      top10: top10Rows.map((row) => ({
        rank: row.rank,
        profileId: row.profile_id,
        displayNameAtArchive: row.display_name_at_archive,
        rankTitleAtArchive: row.rank_title_at_archive,
        unitsTotal: row.units_total,
      })),
    }
  }

  // Draft/scheduled кампании, НИКОГА активирани, НЕ се показват като
  // "действително проведени" (§7: "Не показвай чернови или кампании, които
  // никога не са били активирани, като действително проведени") — mirror
  // на selectLastFinishedCampaignForProfileSummaryStatement филтъра
  // (EXISTS campaign_activated). Soft-delete НЕ се крие тук умишлено —
  // admin-ът управлява soft-deleted кампании през СЪЩИЯ existing filter
  // UI (renderAdminCampaignsPanel.ts's filter-и), не през тоя нов екран;
  // архивът/Топ10 на soft-deleted кампания остава видим при explicit избор.
  const selectFinishedCampaignsForAdminStatement = database.prepare(`
    SELECT c.campaign_id, c.name, c.status, c.starts_at, c.ends_at,
           c.unit_name_singular, c.unit_name_plural, c.archived_at,
           cas.total_units, cas.participants_count
    FROM campaigns c
    LEFT JOIN campaign_archive_summary cas ON cas.campaign_id = c.campaign_id
    WHERE c.status IN ('finished', 'stopped')
      AND EXISTS (SELECT 1 FROM campaign_events ce WHERE ce.campaign_id = c.campaign_id AND ce.event_type = 'campaign_activated')
    ORDER BY c.updated_at DESC, c.rowid DESC;
  `)

  function listFinishedCampaignsForAdmin(): AdminFinishedCampaignListRow[] {
    const rows = selectFinishedCampaignsForAdminStatement.all() as Array<{
      campaign_id: string; name: string; status: string; starts_at: string; ends_at: string
      unit_name_singular: string; unit_name_plural: string; archived_at: string | null
      total_units: number | null; participants_count: number | null
    }>
    return rows.map((row) => ({
      campaignId: row.campaign_id,
      name: row.name,
      status: row.status as 'finished' | 'stopped',
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      unitNameSingular: row.unit_name_singular,
      unitNamePlural: row.unit_name_plural,
      archivedAt: row.archived_at,
      totalUnits: row.total_units,
      participantsCount: row.participants_count,
    }))
  }

  const selectArchivableCandidateIdsStatement = database.prepare(`
    SELECT campaign_id FROM campaigns
    WHERE status IN ('finished', 'stopped') AND archived_at IS NULL AND deleted_at IS NULL
    ORDER BY updated_at ASC;
  `)

  function listArchivableCandidateIds(): CampaignId[] {
    return (selectArchivableCandidateIdsStatement.all() as Array<{ campaign_id: string }>).map((row) => row.campaign_id)
  }

  return {
    getArchivalReadiness,
    archiveCampaign,
    getArchiveDetail: getArchiveDetailInternal,
    listFinishedCampaignsForAdmin,
    listArchivableCandidateIds,
    close: () => database.close(),
  }
}

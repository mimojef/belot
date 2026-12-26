import { randomUUID } from 'node:crypto'
import type { CampaignActionActor, CampaignRecord, CampaignStatus } from './campaignsStore.js'
import { VIP_PACKAGE_CATALOG, VIP_PACKAGE_IDS } from '../db/vipPurchaseStore.js'
import { buildSvaraConfigFromCommonEntries, type CommonEntryRow } from '../db/svaraEconomyStore.js'
import { activeEntryFees } from '../economy/gameFinancialConfig.js'
import { appendCampaignRuleVersion, createCampaignRuleSetReader } from './campaignEarnRuleSet.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

export type CampaignAdminGameKind = 'belot' | 'ludo' | 'svara' | 'domino'
export const CAMPAIGN_ADMIN_GAME_KINDS: readonly CampaignAdminGameKind[] = ['belot', 'ludo', 'svara', 'domino']
export type CampaignAdminRewardType = 'yellow_coins' | 'vip_days' | 'gift_item'

// Фаза 10 — четирите тематични визуални ресурса. Козметична конфигурация:
// редактируема за draft/scheduled/active/finished/stopped кампания (виж
// updateThemeAsset doc коментара по-долу за rationale) — НИКОГА заключена
// като earn rules/tiers/базовите полета (saveCampaignConfiguration), mirror
// на updateMarketingSender's "always editable" философия, но дори по-широко
// (marketing sender е заключен за finished/stopped; тематичните изображения
// — §3 от задачата — трябва да могат да се сменят по всяко време, стига
// кампанията да не е soft-deleted).
export type CampaignThemeAssetKind = 'unit_icon' | 'table_bg_desktop' | 'table_bg_mobile' | 'card_back'

// "Само при победа" checkbox — 'winner_only' (default, досегашно
// поведение) значи само победителите в завършен мач получават тикви;
// 'all_participants' значи всички допустими реални участници, независимо
// от резултата. Виж resolveUnitsAmountForEvent (campaignCreditStore.ts).
export type CampaignAdminEarnRuleCreditMode = 'winner_only' | 'all_participants'

/**
 * Индивидуално правило (изключение) за една игра и един вход. unitsPerWin 0 е
 * позволено: изключва комбинацията от начисляване въпреки общото правило.
 * Заменя изцяло общото правило за тази комбинация (вкл. „Само при победа“).
 */
export type CampaignAdminEarnRule = {
  gameKind: CampaignAdminGameKind
  stakeAmount: number
  unitsPerWin: number
  creditMode: CampaignAdminEarnRuleCreditMode
}

/**
 * Общо правило (fallback) — важи за всички допустими платени входове на
 * включените игри, вкл. входове, добавени по-късно в каталога; без отделни
 * записи по вход. enabled=false — изключено изцяло (досегашните кампании).
 */
export type CampaignAdminDefaultRule = {
  enabled: boolean
  belot: boolean
  ludo: boolean
  svara: boolean
  /** Етап 9Б: „Домино“ (по подразбиране включено за нова кампания; за досегашните е изключено). */
  domino: boolean
  unitsPerWin: number
  creditMode: CampaignAdminEarnRuleCreditMode
}

/**
 * Видове маси, участващи в кампанията — глобално, с предимство пред всички
 * правила. null — досегашна кампания (без филтър: предишната допустимост).
 */
export type CampaignAdminTableKinds = { private: boolean; random: boolean } | null

/**
 * Нова кампания: общото правило е включено за Белот, Човече и Свара, 1 единица, само при победа. „Домино“ НЕ е включено по подразбиране, докато играта е в затворен тест (Етап 10, решение на собственика
 * от 27.12.2026) — администраторът го избира ИЗРИЧНО (чекбокс „Домино“ в общото правило или индивидуално правило за „Домино“). Стойността се сменя на `true` при публичното пускане (Етап 12).
 */
export const NEW_CAMPAIGN_DEFAULT_RULE: CampaignAdminDefaultRule = {
  enabled: true, belot: true, ludo: true, svara: true, domino: false, unitsPerWin: 1, creditMode: 'winner_only',
}
/** Досегашна кампания (миграцията): общото правило е изключено. */
export const LEGACY_CAMPAIGN_DEFAULT_RULE: CampaignAdminDefaultRule = {
  enabled: false, belot: false, ludo: false, svara: false, domino: false, unitsPerWin: 1, creditMode: 'winner_only',
}
/** Нова кампания: само частни маси. */
export const NEW_CAMPAIGN_TABLE_KINDS: NonNullable<CampaignAdminTableKinds> = { private: true, random: false }

export type CampaignAdminPackageEarnRule = {
  packageKey: string
  unitsPerPurchase: number
}

export type CampaignAdminTierReward =
  | { rewardType: 'yellow_coins'; amount: number }
  | { rewardType: 'vip_days'; days: number }
  | { rewardType: 'gift_item'; giftItemId: string }

export type CampaignAdminRewardTier = {
  tierId: string | null
  thresholdUnits: number
  rewards: CampaignAdminTierReward[]
}

export type CampaignAdminCampaignSnapshot = CampaignRecord & {
  earnRules: CampaignAdminEarnRule[]
  packageEarnRules: CampaignAdminPackageEarnRule[]
  rewardTiers: CampaignAdminRewardTier[]
  defaultRule: CampaignAdminDefaultRule
  tableKinds: CampaignAdminTableKinds
}

export type CampaignAdminMarketingProfile = {
  profileId: string
  displayName: string
}

export type CampaignAdminPurchasePackage = {
  packageKey: string
  title: string
  kind: 'coins' | 'bundle' | 'vip'
  yellowCoinsAmount: number
  vipDays: number | null
  status: 'active' | 'inactive'
}

export type CampaignAdminGiftItem = {
  giftItemId: string
  name: string
  imageUrl: string
  price: number
  isActive: boolean
}

export type CampaignAdminReferenceData = {
  /**
   * Допустимите входове по игра, от централния каталог match_rooms (включени
   * стаи). „Свара“ — само съвместимите с нея входове (същата функция като
   * формата „Нова маса“: buildSvaraConfigFromCommonEntries). „Домино“ — целият общ каталог (като Белот и „Човече“; няма отделен каталог).
   */
  allowedStakes: {
    belot: number[]
    ludo: number[]
    svara: number[]
    domino: number[]
  }
  purchasePackages: CampaignAdminPurchasePackage[]
  giftItems: CampaignAdminGiftItem[]
  marketingProfiles: CampaignAdminMarketingProfile[]
}

export type CampaignAdminSnapshot = {
  campaigns: CampaignAdminCampaignSnapshot[]
  referenceData: CampaignAdminReferenceData
}

export type CampaignAdminSaveInput = {
  campaignId?: string | null
  name: string
  startsAt: string
  endsAt: string
  unitNameSingular: string
  unitNamePlural: string
  giftSenderProfileId?: string | null
  earnRules: CampaignAdminEarnRule[]
  packageEarnRules: CampaignAdminPackageEarnRule[]
  rewardTiers: CampaignAdminRewardTier[]
  /** Липсва → нова кампания: NEW_CAMPAIGN_DEFAULT_RULE; съществуваща: без промяна. */
  defaultRule?: CampaignAdminDefaultRule
  /** Липсва → нова кампания: NEW_CAMPAIGN_TABLE_KINDS; съществуваща: без промяна. null — само за досегашна кампания без филтър. */
  tableKinds?: CampaignAdminTableKinds
}

export type CampaignAdminStoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; message: string; reason?: string }

// Текущо (не замразено) класиране — campaign_profile_totals В МОМЕНТА на
// извикването, за "Топ 10" бутона на активна кампания (виж доc коментара на
// getLiveTop10 по-долу). displayName/rankTitle са ТЕКУЩИ (не snapshot) —
// умишлено различно от campaignArchiveStore.ts's замразен Топ 10, който
// пази display_name_at_archive/rank_title_at_archive.
export type CampaignAdminLiveTop10Entry = {
  rank: number
  profileId: string
  displayName: string
  unitsTotal: number
}

export type CampaignAdminStore = {
  getSnapshot: () => CampaignAdminSnapshot
  saveCampaignConfiguration: (
    input: CampaignAdminSaveInput,
    actor: CampaignActionActor,
  ) => CampaignAdminStoreResult<CampaignAdminCampaignSnapshot>
  updateMarketingSender: (
    campaignId: string,
    giftSenderProfileId: string | null,
    actor: CampaignActionActor,
  ) => CampaignAdminStoreResult<CampaignAdminCampaignSnapshot>
  updateThemeAsset: (
    campaignId: string,
    kind: CampaignThemeAssetKind,
    url: string | null,
    actor: CampaignActionActor,
  ) => CampaignAdminStoreResult<CampaignAdminCampaignSnapshot>
  validateCampaignReady: (campaignId: string) => CampaignAdminStoreResult<CampaignAdminCampaignSnapshot>
  /** Read-only, винаги преизчислено от campaign_profile_totals — никакъв кеш/snapshot. Null = кампанията не съществува. */
  getLiveTop10: (campaignId: string) => CampaignAdminLiveTop10Entry[] | null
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
  unit_icon_url: string | null
  table_bg_desktop_url: string | null
  table_bg_mobile_url: string | null
  card_back_url: string | null
  gift_sender_profile_id: string | null
  archived_at: string | null
  deleted_at: string | null
  created_at: string
  updated_at: string
}

type CampaignEarnRuleRow = {
  campaign_id: string
  game_kind: CampaignAdminGameKind
  stake_amount: number
  units_per_win: number
  credit_mode: CampaignAdminEarnRuleCreditMode
}

type CampaignPackageEarnRuleRow = {
  campaign_id: string
  package_key: string
  units_per_purchase: number
}

type CampaignRewardTierRow = {
  tier_id: string
  campaign_id: string
  threshold_units: number
}

type CampaignTierRewardRow = {
  tier_id: string
  reward_type: CampaignAdminRewardType
  reward_payload_json: string
}

type NormalizedCampaignInput = {
  name: string
  startsAt: string
  endsAt: string
  unitNameSingular: string
  unitNamePlural: string
  giftSenderProfileId: string | null
  earnRules: CampaignAdminEarnRule[]
  packageEarnRules: CampaignAdminPackageEarnRule[]
  rewardTiers: CampaignAdminRewardTier[]
  /** undefined — не е подадено (решава saveCampaignConfiguration спрямо новата/съществуващата кампания). */
  defaultRule: CampaignAdminDefaultRule | undefined
  tableKinds: CampaignAdminTableKinds | undefined
}

type CampaignRuleSettingsRow = {
  campaign_id: string
  default_rule_enabled: number
  default_rule_belot: number
  default_rule_ludo: number
  default_rule_svara: number
  default_rule_domino: number
  default_rule_units_per_win: number
  default_rule_credit_mode: CampaignAdminEarnRuleCreditMode
  include_private_tables: number | null
  include_random_tables: number | null
}

function ruleSettingsFromRow(row: CampaignRuleSettingsRow | undefined): { defaultRule: CampaignAdminDefaultRule; tableKinds: CampaignAdminTableKinds } {
  if (row === undefined) return { defaultRule: { ...LEGACY_CAMPAIGN_DEFAULT_RULE }, tableKinds: null }
  return {
    defaultRule: {
      enabled: row.default_rule_enabled === 1,
      belot: row.default_rule_belot === 1,
      ludo: row.default_rule_ludo === 1,
      svara: row.default_rule_svara === 1,
      domino: row.default_rule_domino === 1,
      unitsPerWin: row.default_rule_units_per_win,
      creditMode: row.default_rule_credit_mode === 'all_participants' ? 'all_participants' : 'winner_only',
    },
    // И двете NULL — досегашна кампания; непълна двойка се чете строго (виж campaignTableKind.ts).
    tableKinds: row.include_private_tables === null && row.include_random_tables === null
      ? null
      : { private: row.include_private_tables === 1, random: row.include_random_tables === 1 },
  }
}

function normalizeNonNegativeInteger(value: unknown, max: number): number | null {
  const numberValue = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(numberValue) || numberValue < 0 || numberValue > max) return null
  return numberValue
}

function normalizeText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : ''
}

function normalizeOptionalText(value: unknown, maxLength: number): string | null {
  const text = normalizeText(value, maxLength)
  return text.length > 0 ? text : null
}

function normalizePositiveInteger(value: unknown, max: number): number | null {
  const numberValue = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(numberValue) || numberValue < 1 || numberValue > max) return null
  return numberValue
}

function normalizeIsoDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  // Изисква явен UTC/offset суфикс ('Z' или '+HH:MM'/'-HH:MM'). Без него
  // Date.parse тълкува низа спрямо СИСТЕМНИЯ TZ на Node процеса (production
  // VPS: обикновено UTC, НЕ Europe/Sofia) — точната причина за реален
  // production инцидент с изместени начални/крайни дати на кампании
  // (клиентът пращаше "YYYY-MM-DDTHH:mm" без timezone суфикс). Клиентът
  // (src/app/adminCampaigns/campaignSofiaDateTime.ts) вече винаги конвертира
  // явно към Europe/Sofia и праща explicit UTC ISO тук — тая проверка е
  // defense-in-depth срещу бъдещ caller, който пропусне тая конверсия, не
  // срещу текущия known caller.
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

function isValidPeriod(startsAtIso: string, endsAtIso: string): boolean {
  return Date.parse(endsAtIso) > Date.parse(startsAtIso)
}

function rowToCampaignRecord(row: CampaignRow): CampaignRecord {
  return {
    campaignId: row.campaign_id,
    name: row.name,
    status: row.status as CampaignStatus,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    unitNameSingular: row.unit_name_singular,
    unitNamePlural: row.unit_name_plural,
    unitIconUrl: row.unit_icon_url,
    tableBgDesktopUrl: row.table_bg_desktop_url,
    tableBgMobileUrl: row.table_bg_mobile_url,
    cardBackUrl: row.card_back_url,
    giftSenderProfileId: row.gift_sender_profile_id,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function resultError(message: string, reason?: string): { ok: false; message: string; reason?: string } {
  return reason === undefined ? { ok: false, message } : { ok: false, message, reason }
}

function parseRewardPayload(row: CampaignTierRewardRow): CampaignAdminTierReward | null {
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(row.reward_payload_json) as Record<string, unknown>
  } catch {
    return null
  }

  if (row.reward_type === 'yellow_coins') {
    const amount = normalizePositiveInteger(payload.amount, 100_000_000)
    return amount === null ? null : { rewardType: 'yellow_coins', amount }
  }

  if (row.reward_type === 'vip_days') {
    const days = normalizePositiveInteger(payload.amount, 3650)
    return days === null ? null : { rewardType: 'vip_days', days }
  }

  const giftItemId = normalizeOptionalText(payload.giftItemId, 96)
  return giftItemId === null ? null : { rewardType: 'gift_item', giftItemId }
}

export async function createCampaignAdminStore(databaseFilePath: string): Promise<CampaignAdminStore> {
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })

  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')
  database.exec('PRAGMA busy_timeout = 5000;')

  const SELECT_CAMPAIGN_COLUMNS = `
    campaign_id, name, status, starts_at, ends_at, unit_name_singular, unit_name_plural,
    unit_icon_url, table_bg_desktop_url, table_bg_mobile_url, card_back_url,
    gift_sender_profile_id, archived_at, deleted_at, created_at, updated_at
  `

  const selectCampaignByIdStatement = database.prepare(`
    SELECT ${SELECT_CAMPAIGN_COLUMNS}
    FROM campaigns
    WHERE campaign_id = ?
    LIMIT 1;
  `)

  const selectCampaignsStatement = database.prepare(`
    SELECT ${SELECT_CAMPAIGN_COLUMNS}
    FROM campaigns
    ORDER BY created_at DESC;
  `)

  const insertCampaignStatement = database.prepare(`
    INSERT INTO campaigns (
      campaign_id, name, status, starts_at, ends_at, unit_name_singular, unit_name_plural, gift_sender_profile_id
    ) VALUES (?, ?, 'draft', ?, ?, ?, ?, ?);
  `)

  const updateCampaignStatement = database.prepare(`
    UPDATE campaigns
    SET
      name = ?,
      starts_at = ?,
      ends_at = ?,
      unit_name_singular = ?,
      unit_name_plural = ?,
      gift_sender_profile_id = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE campaign_id = ?;
  `)

  // Общо правило и видове маси (миграция 20261201_001). Отделно от
  // insert/updateCampaignStatement — досегашните заявки остават непроменени.
  const updateRuleSettingsStatement = database.prepare(`
    UPDATE campaigns
    SET
      default_rule_enabled = ?,
      default_rule_belot = ?,
      default_rule_ludo = ?,
      default_rule_svara = ?,
      default_rule_domino = ?,
      default_rule_units_per_win = ?,
      default_rule_credit_mode = ?,
      include_private_tables = ?,
      include_random_tables = ?
    WHERE campaign_id = ?;
  `)

  const selectRuleSettingsByIdStatement = database.prepare(`
    SELECT campaign_id, default_rule_enabled, default_rule_belot, default_rule_ludo, default_rule_svara, default_rule_domino,
      default_rule_units_per_win, default_rule_credit_mode, include_private_tables, include_random_tables
    FROM campaigns
    WHERE campaign_id = ?
    LIMIT 1;
  `)

  const updateMarketingSenderStatement = database.prepare(`
    UPDATE campaigns
    SET gift_sender_profile_id = ?, updated_at = CURRENT_TIMESTAMP
    WHERE campaign_id = ?;
  `)

  // Фаза 10 — по една prepared statement на ресурс (не динамично генериран
  // SQL с interpolated column име) — explicit, одитируем набор от 4
  // statement-а, всеки с фиксирана колона. THEME_ASSET_UPDATE_STATEMENTS
  // по-долу маппва kind -> statement БЕЗ interpolation на каквото и да е
  // user-/caller-подадено в самия SQL текст.
  const updateUnitIconStatement = database.prepare(`
    UPDATE campaigns SET unit_icon_url = ?, updated_at = CURRENT_TIMESTAMP WHERE campaign_id = ?;
  `)
  const updateTableBgDesktopStatement = database.prepare(`
    UPDATE campaigns SET table_bg_desktop_url = ?, updated_at = CURRENT_TIMESTAMP WHERE campaign_id = ?;
  `)
  const updateTableBgMobileStatement = database.prepare(`
    UPDATE campaigns SET table_bg_mobile_url = ?, updated_at = CURRENT_TIMESTAMP WHERE campaign_id = ?;
  `)
  const updateCardBackStatement = database.prepare(`
    UPDATE campaigns SET card_back_url = ?, updated_at = CURRENT_TIMESTAMP WHERE campaign_id = ?;
  `)
  const themeAssetUpdateStatements: Record<CampaignThemeAssetKind, ReturnType<SqliteDatabase['prepare']>> = {
    unit_icon: updateUnitIconStatement,
    table_bg_desktop: updateTableBgDesktopStatement,
    table_bg_mobile: updateTableBgMobileStatement,
    card_back: updateCardBackStatement,
  }

  const insertEventStatement = database.prepare(`
    INSERT INTO campaign_events (event_id, campaign_id, event_type, actor_profile_id, payload_json)
    VALUES (?, ?, ?, ?, ?);
  `)

  const insertEarnRuleStatement = database.prepare(`
    INSERT INTO campaign_earn_rules (campaign_id, game_kind, stake_amount, units_per_win, credit_mode)
    VALUES (?, ?, ?, ?, ?);
  `)

  // "Само при победа" заключване за активна кампания (одит след риск-проверка,
  // виж doc коментара на saveCampaignConfiguration за пълния "защо") —
  // трябва да знаем ТЕКУЩИЯ credit_mode на вече съществуващо правило, за да
  // го презапазим вместо подаденото от клиента.
  const selectExistingEarnRuleCreditModesStatement = database.prepare(`
    SELECT game_kind, stake_amount, credit_mode FROM campaign_earn_rules WHERE campaign_id = ?;
  `)

  // Версиите на правилата (campaign_rule_versions) — същият четец, който
  // ползва начисляването (campaignCreditStore.ts).
  const ruleSetReader = createCampaignRuleSetReader(database)
  const deleteRuleVersionsStatement = database.prepare(`DELETE FROM campaign_rule_versions WHERE campaign_id = ?;`)

  const insertPackageEarnRuleStatement = database.prepare(`
    INSERT INTO campaign_package_earn_rules (campaign_id, package_key, units_per_purchase)
    VALUES (?, ?, ?);
  `)

  const insertRewardTierStatement = database.prepare(`
    INSERT INTO campaign_reward_tiers (tier_id, campaign_id, threshold_units)
    VALUES (?, ?, ?);
  `)

  const insertTierRewardStatement = database.prepare(`
    INSERT INTO campaign_tier_rewards (tier_reward_id, tier_id, reward_type, reward_payload_json)
    VALUES (?, ?, ?, ?);
  `)

  const countOverlappingCampaignsStatement = database.prepare(`
    SELECT COUNT(*) AS count
    FROM campaigns
    WHERE deleted_at IS NULL
      AND status IN ('scheduled', 'active')
      AND campaign_id != ?
      AND starts_at < ?
      AND ends_at > ?;
  `)

  const selectMarketingProfileStatement = database.prepare(`
    SELECT p.profile_id
    FROM profiles p
    JOIN accounts a ON a.account_id = p.account_id
    WHERE p.profile_id = ?
      AND p.status = 'active'
      AND a.status = 'active'
      AND a.role = 'marketing'
    LIMIT 1;
  `)

  const selectMarketingProfilesStatement = database.prepare(`
    SELECT p.profile_id, p.display_name
    FROM profiles p
    JOIN accounts a ON a.account_id = p.account_id
    WHERE p.status = 'active'
      AND a.status = 'active'
      AND a.role = 'marketing'
    ORDER BY p.display_name COLLATE NOCASE ASC;
  `)

  const selectAllowedStakesStatement = database.prepare(`
    SELECT stake_amount
    FROM match_rooms
    WHERE is_enabled = 1
    ORDER BY stake_amount ASC;
  `)

  const selectCoinPackagesStatement = database.prepare(`
    SELECT package_key, title, yellow_coins_amount, status
    FROM coin_packages
    ORDER BY sort_order ASC, yellow_coins_amount ASC;
  `)

  const selectBundlePackagesStatement = database.prepare(`
    SELECT package_key, title, yellow_coins_amount, vip_days, status
    FROM shop_bundle_packages
    ORDER BY sort_order ASC, yellow_coins_amount ASC;
  `)

  const selectGiftItemsStatement = database.prepare(`
    SELECT gift_item_id, name, image_url, price, is_active
    FROM gift_items
    WHERE deleted_at IS NULL
    ORDER BY sort_order ASC, price ASC;
  `)

  const selectActiveGiftItemStatement = database.prepare(`
    SELECT gift_item_id
    FROM gift_items
    WHERE gift_item_id = ? AND is_active = 1 AND deleted_at IS NULL
    LIMIT 1;
  `)

  function rollback(): void {
    try {
      database.exec('ROLLBACK;')
    } catch {
      // ignore rollback failure after an already-known error
    }
  }

  function insertEvent(
    campaignId: string,
    eventType: string,
    actor: CampaignActionActor,
    payload: Record<string, unknown>,
  ): void {
    insertEventStatement.run(
      randomUUID(),
      campaignId,
      eventType,
      actor.type === 'admin' ? actor.profileId : null,
      JSON.stringify({ ...payload, actorType: actor.type }),
    )
  }

  function getCampaignRecord(campaignId: string): CampaignRecord | null {
    const row = selectCampaignByIdStatement.get(campaignId) as CampaignRow | undefined
    return row === undefined ? null : rowToCampaignRecord(row)
  }

  function listAllowedStakes(): number[] {
    const rows = selectAllowedStakesStatement.all() as Array<{ stake_amount: number }>
    return rows.map((row) => row.stake_amount)
  }

  function listPurchasePackages(): CampaignAdminPurchasePackage[] {
    const coins = (selectCoinPackagesStatement.all() as Array<{
      package_key: string
      title: string
      yellow_coins_amount: number
      status: 'active' | 'inactive'
    }>).map((row) => ({
      packageKey: row.package_key,
      title: row.title,
      kind: 'coins' as const,
      yellowCoinsAmount: row.yellow_coins_amount,
      vipDays: null,
      status: row.status,
    }))

    const bundles = (selectBundlePackagesStatement.all() as Array<{
      package_key: string
      title: string
      yellow_coins_amount: number
      vip_days: number
      status: 'active' | 'inactive'
    }>).map((row) => ({
      packageKey: row.package_key,
      title: row.title,
      kind: 'bundle' as const,
      yellowCoinsAmount: row.yellow_coins_amount,
      vipDays: row.vip_days,
      status: row.status,
    }))

    // VIP пакети — code-level catalog (vipPurchaseStore.VIP_PACKAGE_CATALOG),
    // НЕ DB таблица (цените са admin-configurable, но самите 3 packageId-та
    // са фиксирани server-side константи, виж doc коментара там). Винагu
    // "active" — няма admin UI за деактивиране на VIP пакет. Добавено във
    // Фаза 5, за да могат admin-ите реално да конфигурират earn rule за
    // чисти VIP покупки (не само coin/bundle) — package_key стойностите
    // ('vip_30'/'vip_180'/'vip_365') са РЕАЛНИТЕ VipPackageId константи,
    // не измислени — виж campaignPurchaseHooks.ts за crediting страната.
    const vipPackages = VIP_PACKAGE_IDS.map((packageId) => ({
      packageKey: packageId,
      title: VIP_PACKAGE_CATALOG[packageId].title,
      kind: 'vip' as const,
      yellowCoinsAmount: 0,
      vipDays: VIP_PACKAGE_CATALOG[packageId].days,
      status: 'active' as const,
    }))

    return [...coins, ...bundles, ...vipPackages]
  }

  function listGiftItems(): CampaignAdminGiftItem[] {
    return (selectGiftItemsStatement.all() as Array<{
      gift_item_id: string
      name: string
      image_url: string
      price: number
      is_active: number
    }>).map((row) => ({
      giftItemId: row.gift_item_id,
      name: row.name,
      imageUrl: row.image_url,
      price: row.price,
      isActive: row.is_active !== 0,
    }))
  }

  function listMarketingProfiles(): CampaignAdminMarketingProfile[] {
    return (selectMarketingProfilesStatement.all() as Array<{ profile_id: string; display_name: string }>).map((row) => ({
      profileId: row.profile_id,
      displayName: row.display_name,
    }))
  }

  // „Свара“: само входовете от общия каталог, съвместими с нея (кратни на 100,
  // точно разпределение при 2/3/4 играчи) — същата функция, от която идват
  // входовете на формата „Нова маса“ (svaraEconomyStore.getActiveConfig).
  // Грешка/несъвместим каталог → празен списък (fail-closed: правило за
  // „Свара“ не може да се запише за несъществуващ вход).
  function listAllowedSvaraStakes(): number[] {
    try {
      const hasCommission = (database.prepare('PRAGMA table_info(match_rooms)').all() as Array<{ name: string }>).some((c) => c.name === 'site_commission_bps')
      const rows = database.prepare(`SELECT stake_amount, is_enabled${hasCommission ? ', site_commission_bps' : ''} FROM match_rooms ORDER BY stake_amount ASC;`).all() as CommonEntryRow[]
      const config = buildSvaraConfigFromCommonEntries(rows)
      return config.ok ? activeEntryFees(config.config) : []
    } catch {
      return []
    }
  }

  function getReferenceData(): CampaignAdminReferenceData {
    const allowedStakes = listAllowedStakes()
    return {
      allowedStakes: {
        belot: allowedStakes,
        ludo: allowedStakes,
        svara: listAllowedSvaraStakes(),
        domino: allowedStakes,
      },
      purchasePackages: listPurchasePackages(),
      giftItems: listGiftItems(),
      marketingProfiles: listMarketingProfiles(),
    }
  }

  function validateMarketingProfile(profileId: string | null): boolean {
    if (profileId === null) return true
    return selectMarketingProfileStatement.get(profileId) !== undefined
  }

  // keepExistingStakes — при записване на СЪЩЕСТВУВАЩА кампания вече записано
  // индивидуално правило остава допустимо, дори входът му да е изключен
  // по-късно от каталога (иначе всяка редакция, напр. удължаване, би била
  // блокирана, а правилото — принудително премахнато). Нови комбинации се
  // проверяват спрямо текущия каталог, както досега. Активирането
  // (validateCampaignReady) запазва строгата проверка.
  function normalizeInput(input: CampaignAdminSaveInput, keepExistingStakes = false): CampaignAdminStoreResult<NormalizedCampaignInput> {
    const name = normalizeText(input.name, 120)
    const startsAt = normalizeIsoDate(input.startsAt)
    const endsAt = normalizeIsoDate(input.endsAt)
    const unitNameSingular = normalizeText(input.unitNameSingular, 40)
    const unitNamePlural = normalizeText(input.unitNamePlural, 40)
    const giftSenderProfileId = normalizeOptionalText(input.giftSenderProfileId, 96)

    if (name.length < 2) return resultError('Името на кампанията трябва да е поне 2 символа.', 'invalid_name')
    if (startsAt === null || endsAt === null || !isValidPeriod(startsAt, endsAt)) {
      return resultError('Периодът на кампанията е невалиден.', 'invalid_period')
    }
    if (unitNameSingular.length === 0 || unitNamePlural.length === 0) {
      return resultError('Имената на единицата са задължителни.', 'invalid_unit_names')
    }
    if (!validateMarketingProfile(giftSenderProfileId)) {
      return resultError('Подателят трябва да е активен профил с роля „marketing“.', 'invalid_marketing_profile')
    }

    const commonStakes = new Set(listAllowedStakes())
    const allowedStakesByGame: Record<CampaignAdminGameKind, Set<number>> = {
      belot: commonStakes,
      ludo: commonStakes,
      svara: new Set(listAllowedSvaraStakes()),
      domino: commonStakes,
    }
    const existingCampaignId = keepExistingStakes ? normalizeOptionalText(input.campaignId, 96) : null
    const existingRuleKeys = new Set(
      existingCampaignId === null
        ? []
        : (selectExistingEarnRuleCreditModesStatement.all(existingCampaignId) as Array<{ game_kind: string; stake_amount: number }>)
            .map((row) => `${row.game_kind}:${row.stake_amount}`),
    )
    const purchasePackageKeys = new Set(listPurchasePackages().map((pack) => pack.packageKey))
    const activeGiftItemIds = new Set(listGiftItems().filter((item) => item.isActive).map((item) => item.giftItemId))

    const earnRules: CampaignAdminEarnRule[] = []
    const earnKeys = new Set<string>()
    if (!Array.isArray(input.earnRules)) return resultError('Правилата за игри са невалидни.', 'invalid_earn_rules')
    for (const rawRule of input.earnRules) {
      const gameKind = rawRule?.gameKind
      if (gameKind !== 'belot' && gameKind !== 'ludo' && gameKind !== 'svara' && gameKind !== 'domino') {
        return resultError('Невалиден тип игра в правило за начисляване.', 'invalid_game_kind')
      }
      const stakeAmount = normalizePositiveInteger(rawRule.stakeAmount, 1_000_000_000)
      // 0 е позволено: индивидуалното правило изключва комбинацията (игра, вход)
      // от начисляване въпреки общото правило.
      const unitsPerWin = normalizeNonNegativeInteger(rawRule.unitsPerWin, 1_000_000)
      if (stakeAmount === null || unitsPerWin === null) {
        return resultError('Входът трябва да е положително, а единиците — неотрицателно цяло число.', 'invalid_earn_rule_numbers')
      }
      if (!allowedStakesByGame[gameKind].has(stakeAmount) && !existingRuleKeys.has(`${gameKind}:${stakeAmount}`)) {
        return resultError(
          gameKind === 'svara'
            ? 'Избран е вход, който „Свара“ не поддържа.'
            : 'Избран е залог, който не съществува като включена стая.',
          'invalid_stake',
        )
      }
      const key = `${gameKind}:${stakeAmount}`
      if (earnKeys.has(key)) {
        return resultError('Има повторено правило за една и съща игра и залог.', 'duplicate_earn_rule')
      }
      earnKeys.add(key)
      // Strict allow-list, default 'winner_only' — липсващо/невалидно
      // поле (напр. по-стар клиент) запазва ДОСЕГАШНОТО поведение, не
      // грешка (DB колоната има СЪЩИЯ default, виж миграцията).
      const creditMode: CampaignAdminEarnRuleCreditMode = rawRule.creditMode === 'all_participants' ? 'all_participants' : 'winner_only'
      earnRules.push({ gameKind, stakeAmount, unitsPerWin, creditMode })
    }

    const packageEarnRules: CampaignAdminPackageEarnRule[] = []
    const packageKeys = new Set<string>()
    if (!Array.isArray(input.packageEarnRules)) return resultError('Правилата за покупки са невалидни.', 'invalid_package_rules')
    for (const rawRule of input.packageEarnRules) {
      const packageKey = normalizeText(rawRule?.packageKey, 120)
      const unitsPerPurchase = normalizePositiveInteger(rawRule?.unitsPerPurchase, 1_000_000)
      if (packageKey.length === 0 || unitsPerPurchase === null) {
        return resultError('Пакетът и единиците за покупка са задължителни.', 'invalid_package_rule')
      }
      if (!purchasePackageKeys.has(packageKey)) {
        return resultError('Избран е пакет, който не съществува в магазина.', 'invalid_package_key')
      }
      if (packageKeys.has(packageKey)) {
        return resultError('Има повторено правило за един и същ пакет.', 'duplicate_package_rule')
      }
      packageKeys.add(packageKey)
      packageEarnRules.push({ packageKey, unitsPerPurchase })
    }

    const rewardTiers: CampaignAdminRewardTier[] = []
    const tierThresholds = new Set<number>()
    if (!Array.isArray(input.rewardTiers)) return resultError('Наградните прагове са невалидни.', 'invalid_reward_tiers')
    for (const rawTier of input.rewardTiers) {
      const thresholdUnits = normalizePositiveInteger(rawTier?.thresholdUnits, 1_000_000_000)
      if (thresholdUnits === null) return resultError('Прагът трябва да е положително цяло число.', 'invalid_tier_threshold')
      if (tierThresholds.has(thresholdUnits)) return resultError('Има повторен награден праг.', 'duplicate_tier_threshold')
      if (!Array.isArray(rawTier.rewards) || rawTier.rewards.length === 0) {
        return resultError('Всеки праг трябва да има поне една награда.', 'empty_tier_rewards')
      }

      const rewards: CampaignAdminTierReward[] = []
      for (const rawReward of rawTier.rewards) {
        if (rawReward.rewardType === 'yellow_coins') {
          const amount = normalizePositiveInteger(rawReward.amount, 100_000_000)
          if (amount === null) return resultError('Наградата жълтици трябва да е положително цяло число.', 'invalid_yellow_coin_reward')
          rewards.push({ rewardType: 'yellow_coins', amount })
          continue
        }

        if (rawReward.rewardType === 'vip_days') {
          const days = normalizePositiveInteger(rawReward.days, 3650)
          if (days === null) return resultError('VIP дните трябва да са положително цяло число.', 'invalid_vip_reward')
          rewards.push({ rewardType: 'vip_days', days })
          continue
        }

        if (rawReward.rewardType === 'gift_item') {
          const giftItemId = normalizeText(rawReward.giftItemId, 96)
          if (!activeGiftItemIds.has(giftItemId) || selectActiveGiftItemStatement.get(giftItemId) === undefined) {
            return resultError('Подарък-наградата трябва да е активен артикул от каталога.', 'invalid_gift_item')
          }
          rewards.push({ rewardType: 'gift_item', giftItemId })
          continue
        }

        return resultError('Невалиден тип награда.', 'invalid_reward_type')
      }

      tierThresholds.add(thresholdUnits)
      rewardTiers.push({ tierId: null, thresholdUnits, rewards })
    }

    // Общо правило — undefined: не е подадено (решава се при записа).
    let defaultRule: CampaignAdminDefaultRule | undefined
    if (input.defaultRule !== undefined) {
      const raw = input.defaultRule as Partial<Record<keyof CampaignAdminDefaultRule, unknown>> | null
      if (raw === null || typeof raw !== 'object') return resultError('Общото правило е невалидно.', 'invalid_default_rule')
      const flags = ['enabled', 'belot', 'ludo', 'svara'] as const
      if (flags.some((flag) => typeof raw[flag] !== 'boolean')) return resultError('Общото правило е невалидно.', 'invalid_default_rule')
      // Етап 9Б: `domino` е по избор (по-стар клиент го пропуска → изключено, никога тихо включено); подадено, но не булево → невалидно.
      if (raw.domino !== undefined && typeof raw.domino !== 'boolean') return resultError('Общото правило е невалидно.', 'invalid_default_rule')
      const unitsPerWin = normalizePositiveInteger(raw.unitsPerWin, 1_000_000)
      if (unitsPerWin === null) return resultError('Единиците в общото правило трябва да са положително цяло число.', 'invalid_default_rule_units')
      defaultRule = {
        enabled: raw.enabled === true,
        belot: raw.belot === true,
        ludo: raw.ludo === true,
        svara: raw.svara === true,
        domino: raw.domino === true,
        unitsPerWin,
        creditMode: raw.creditMode === 'all_participants' ? 'all_participants' : 'winner_only',
      }
    }

    // Видове маси — undefined: не е подадено; null: само досегашна кампания (проверява се при записа).
    let tableKinds: CampaignAdminTableKinds | undefined
    if (input.tableKinds === null) {
      tableKinds = null
    } else if (input.tableKinds !== undefined) {
      const raw = input.tableKinds as Partial<Record<'private' | 'random', unknown>>
      if (typeof raw !== 'object' || typeof raw.private !== 'boolean' || typeof raw.random !== 'boolean') {
        return resultError('Видовете маси са невалидни.', 'invalid_table_kinds')
      }
      tableKinds = { private: raw.private, random: raw.random }
    }

    return finishNormalizedInput({
      name,
      startsAt,
      endsAt,
      unitNameSingular,
      unitNamePlural,
      giftSenderProfileId,
      earnRules,
      packageEarnRules,
      rewardTiers,
      defaultRule,
      tableKinds,
    })
  }

  /** Общите изисквания след нормализацията — след като общото правило е известно (вкл. наследеното/по подразбиране). */
  function finishNormalizedInput(value: NormalizedCampaignInput): CampaignAdminStoreResult<NormalizedCampaignInput> {
    const { rewardTiers, giftSenderProfileId } = value
    if (rewardTiers.length === 0) {
      return resultError('Кампанията трябва да има поне един награден праг.', 'empty_reward_tiers')
    }
    if (rewardTiers.some((tier) => tier.rewards.some((reward) => reward.rewardType === 'gift_item')) && giftSenderProfileId === null) {
      return resultError('Подарък-наградите изискват marketing подател.', 'missing_gift_sender')
    }
    return { ok: true, value }
  }

  /**
   * Поне едно правило за начисляване: индивидуално правило за игра, правило
   * за покупка или включено общо правило с поне една игра. Вика се СЛЕД като
   * общото правило е определено (подадено, наследено или по подразбиране).
   */
  function requireAnyEarnRule(
    earnRules: readonly CampaignAdminEarnRule[],
    packageEarnRules: readonly CampaignAdminPackageEarnRule[],
    defaultRule: CampaignAdminDefaultRule,
  ): { ok: false; message: string; reason?: string } | null {
    const activeDefaultRule = defaultRule.enabled && (defaultRule.belot || defaultRule.ludo || defaultRule.svara || defaultRule.domino)
    if (earnRules.length + packageEarnRules.length === 0 && !activeDefaultRule) {
      return resultError('Кампанията трябва да има поне едно правило за начисляване.', 'empty_earn_rules')
    }
    return null
  }

  function getRuleSettings(campaignId: string): { defaultRule: CampaignAdminDefaultRule; tableKinds: CampaignAdminTableKinds } {
    return ruleSettingsFromRow(selectRuleSettingsByIdStatement.get(campaignId) as CampaignRuleSettingsRow | undefined)
  }

  function writeRuleSettings(campaignId: string, defaultRule: CampaignAdminDefaultRule, tableKinds: CampaignAdminTableKinds): void {
    updateRuleSettingsStatement.run(
      defaultRule.enabled ? 1 : 0,
      defaultRule.belot ? 1 : 0,
      defaultRule.ludo ? 1 : 0,
      defaultRule.svara ? 1 : 0,
      defaultRule.domino ? 1 : 0,
      defaultRule.unitsPerWin,
      defaultRule.creditMode,
      tableKinds === null ? null : tableKinds.private ? 1 : 0,
      tableKinds === null ? null : tableKinds.random ? 1 : 0,
      campaignId,
    )
  }

  function hasOverlap(campaignId: string, startsAt: string, endsAt: string): boolean {
    const row = countOverlappingCampaignsStatement.get(campaignId, endsAt, startsAt) as { count: number }
    return row.count > 0
  }

  // Разделено на "rules" (earn_rules/package_earn_rules) и "tiers"
  // (reward_tiers/tier_rewards) — виж doc коментара на saveCampaignConfiguration
  // за защо активна кампания може да презаписва само "rules" половината.
  // "Rules" нямат никакъв downstream FK reference (никой ред в
  // campaign_unit_ledger/campaign_reward_claims сочи към конкретен earn_rule
  // ред по identity — ledger-ът пази units_amount като замразен snapshot),
  // затова delete+reinsert е безопасен независимо от статуса.
  function deleteRulesConfiguration(campaignId: string): void {
    database.prepare(`DELETE FROM campaign_package_earn_rules WHERE campaign_id = ?;`).run(campaignId)
    database.prepare(`DELETE FROM campaign_earn_rules WHERE campaign_id = ?;`).run(campaignId)
  }

  // "Tiers" ИМАТ downstream FK reference: campaign_tier_rewards.tier_id ->
  // campaign_reward_tiers (ON DELETE RESTRICT), и campaign_reward_claims.
  // tier_reward_id -> campaign_tier_rewards (ON DELETE RESTRICT). Ако праг
  // вече е бил достигнат от играч (campaign_reward_claims ред съществува),
  // DELETE FROM campaign_tier_rewards би хвърлил FOREIGN KEY constraint
  // failed — delete+reinsert е безопасен САМО когато кампанията още няма
  // claims (draft/scheduled), затова НИКОГА не се вика за активна кампания.
  function deleteTiersConfiguration(campaignId: string): void {
    database.prepare(`DELETE FROM campaign_tier_rewards WHERE tier_id IN (SELECT tier_id FROM campaign_reward_tiers WHERE campaign_id = ?);`).run(campaignId)
    database.prepare(`DELETE FROM campaign_reward_tiers WHERE campaign_id = ?;`).run(campaignId)
  }

  function deleteConfiguration(campaignId: string): void {
    deleteTiersConfiguration(campaignId)
    deleteRulesConfiguration(campaignId)
  }

  function insertRulesConfiguration(campaignId: string, input: NormalizedCampaignInput): void {
    for (const rule of input.earnRules) {
      insertEarnRuleStatement.run(campaignId, rule.gameKind, rule.stakeAmount, rule.unitsPerWin, rule.creditMode)
    }

    for (const rule of input.packageEarnRules) {
      insertPackageEarnRuleStatement.run(campaignId, rule.packageKey, rule.unitsPerPurchase)
    }
  }

  function insertTiersConfiguration(campaignId: string, input: NormalizedCampaignInput): void {
    for (const tier of input.rewardTiers) {
      const tierId = randomUUID()
      insertRewardTierStatement.run(tierId, campaignId, tier.thresholdUnits)
      for (const reward of tier.rewards) {
        if (reward.rewardType === 'yellow_coins') {
          insertTierRewardStatement.run(randomUUID(), tierId, 'yellow_coins', JSON.stringify({ amount: reward.amount }))
        } else if (reward.rewardType === 'vip_days') {
          // "days" (мн.ч.) — трябва да съвпада ТОЧНО с vip_grants.interval_unit
          // CHECK constraint-а ('days'|'months'|'years', виж
          // 20260810_001_create_vip_status_and_grants.sql) и с
          // campaignCreditStore.ts::grantVipDaysInline, който го препредава
          // директно без нормализация. Открито и коригирано във Фаза 5
          // (§2 задължителна Фаза 4 проверка) — старата 'day' (ед.ч.) стойност
          // никога не беше exercised от Фаза 4's собствени тестове (само
          // конфигурация/валидация, никога реално прекосяване на праг).
          insertTierRewardStatement.run(randomUUID(), tierId, 'vip_days', JSON.stringify({ unit: 'days', amount: reward.days }))
        } else {
          insertTierRewardStatement.run(randomUUID(), tierId, 'gift_item', JSON.stringify({ giftItemId: reward.giftItemId }))
        }
      }
    }
  }

  function insertConfiguration(campaignId: string, input: NormalizedCampaignInput): void {
    insertRulesConfiguration(campaignId, input)
    insertTiersConfiguration(campaignId, input)
  }

  function attachConfiguration(campaigns: CampaignRecord[]): CampaignAdminCampaignSnapshot[] {
    if (campaigns.length === 0) return []
    const ids = campaigns.map((campaign) => campaign.campaignId)
    const placeholders = ids.map(() => '?').join(', ')

    const earnRows = database.prepare(`
      SELECT campaign_id, game_kind, stake_amount, units_per_win, credit_mode
      FROM campaign_earn_rules
      WHERE campaign_id IN (${placeholders})
      ORDER BY game_kind ASC, stake_amount ASC;
    `).all(...ids) as CampaignEarnRuleRow[]

    const packageRows = database.prepare(`
      SELECT campaign_id, package_key, units_per_purchase
      FROM campaign_package_earn_rules
      WHERE campaign_id IN (${placeholders})
      ORDER BY package_key ASC;
    `).all(...ids) as CampaignPackageEarnRuleRow[]

    const tierRows = database.prepare(`
      SELECT tier_id, campaign_id, threshold_units
      FROM campaign_reward_tiers
      WHERE campaign_id IN (${placeholders})
      ORDER BY threshold_units ASC;
    `).all(...ids) as CampaignRewardTierRow[]

    const tierIds = tierRows.map((tier) => tier.tier_id)
    const tierRewardsByTierId = new Map<string, CampaignAdminTierReward[]>()
    if (tierIds.length > 0) {
      const tierPlaceholders = tierIds.map(() => '?').join(', ')
      const rewardRows = database.prepare(`
        SELECT tier_id, reward_type, reward_payload_json
        FROM campaign_tier_rewards
        WHERE tier_id IN (${tierPlaceholders})
        ORDER BY rowid ASC;
      `).all(...tierIds) as CampaignTierRewardRow[]
      for (const row of rewardRows) {
        const reward = parseRewardPayload(row)
        if (reward === null) continue
        const existing = tierRewardsByTierId.get(row.tier_id) ?? []
        existing.push(reward)
        tierRewardsByTierId.set(row.tier_id, existing)
      }
    }

    const earnByCampaignId = new Map<string, CampaignAdminEarnRule[]>()
    for (const row of earnRows) {
      const existing = earnByCampaignId.get(row.campaign_id) ?? []
      existing.push({ gameKind: row.game_kind, stakeAmount: row.stake_amount, unitsPerWin: row.units_per_win, creditMode: row.credit_mode })
      earnByCampaignId.set(row.campaign_id, existing)
    }

    const packageByCampaignId = new Map<string, CampaignAdminPackageEarnRule[]>()
    for (const row of packageRows) {
      const existing = packageByCampaignId.get(row.campaign_id) ?? []
      existing.push({ packageKey: row.package_key, unitsPerPurchase: row.units_per_purchase })
      packageByCampaignId.set(row.campaign_id, existing)
    }

    const tiersByCampaignId = new Map<string, CampaignAdminRewardTier[]>()
    for (const row of tierRows) {
      const existing = tiersByCampaignId.get(row.campaign_id) ?? []
      existing.push({
        tierId: row.tier_id,
        thresholdUnits: row.threshold_units,
        rewards: tierRewardsByTierId.get(row.tier_id) ?? [],
      })
      tiersByCampaignId.set(row.campaign_id, existing)
    }

    const ruleSettingsRows = database.prepare(`
      SELECT campaign_id, default_rule_enabled, default_rule_belot, default_rule_ludo, default_rule_svara, default_rule_domino,
        default_rule_units_per_win, default_rule_credit_mode, include_private_tables, include_random_tables
      FROM campaigns
      WHERE campaign_id IN (${placeholders});
    `).all(...ids) as CampaignRuleSettingsRow[]
    const ruleSettingsByCampaignId = new Map(ruleSettingsRows.map((row) => [row.campaign_id, row]))

    return campaigns.map((campaign) => ({
      ...campaign,
      earnRules: earnByCampaignId.get(campaign.campaignId) ?? [],
      packageEarnRules: packageByCampaignId.get(campaign.campaignId) ?? [],
      rewardTiers: tiersByCampaignId.get(campaign.campaignId) ?? [],
      ...ruleSettingsFromRow(ruleSettingsByCampaignId.get(campaign.campaignId)),
    }))
  }

  function getCampaignSnapshot(campaignId: string): CampaignAdminCampaignSnapshot | null {
    const campaign = getCampaignRecord(campaignId)
    if (campaign === null) return null
    return attachConfiguration([campaign])[0] ?? null
  }

  function getSnapshot(): CampaignAdminSnapshot {
    const rows = selectCampaignsStatement.all() as CampaignRow[]
    return {
      campaigns: attachConfiguration(rows.map(rowToCampaignRecord)),
      referenceData: getReferenceData(),
    }
  }

  // "Топ 10" бутон за АКТИВНА кампания — текущо класиране, БЕЗ да се чака
  // архивиране. Mirror на campaignArchiveStore.ts's selectTop10CandidatesStatement
  // (същия ORDER/LIMIT/бот-филтър), но срещу ЖИВИ display_name/rank_title
  // (не frozen at_archive snapshot колони — кампанията още не е архивирана,
  // архивиране не е предпоставка за тоя read). Чисто read-only — никога не
  // пипа campaign_unit_ledger/campaign_profile_totals.
  const selectLiveTop10Statement = database.prepare(`
    SELECT cpt.profile_id AS profile_id, cpt.units_total AS units_total, p.display_name AS display_name
    FROM campaign_profile_totals cpt
    JOIN profiles p ON p.profile_id = cpt.profile_id
    WHERE cpt.campaign_id = ? AND cpt.profile_id IS NOT NULL
      AND p.profile_kind = 'human' AND p.is_temporary = 0
    ORDER BY cpt.units_total DESC, cpt.profile_id ASC
    LIMIT 10;
  `)

  function getLiveTop10(campaignId: string): CampaignAdminLiveTop10Entry[] | null {
    if (getCampaignRecord(campaignId) === null) return null
    const rows = selectLiveTop10Statement.all(campaignId) as Array<{ profile_id: string; units_total: number; display_name: string }>
    return rows.map((row, index) => ({
      rank: index + 1,
      profileId: row.profile_id,
      displayName: row.display_name,
      unitsTotal: row.units_total,
    }))
  }

  // Активна кампания — РАЗШИРЕНО редактиране (production incident: admin
  // пропусна да зададе Ludo earn rule и нямаше начин да я поправи без
  // клониране/спиране). Разрешено: name/endsAt/earnRules/packageEarnRules/
  // giftSenderProfileId. ЗАКЛЮЧЕНО: startsAt (кампанията вече е почнала —
  // игнорира се подадената стойност, винаги се пази съществуващата) и
  // rewardTiers (виж deleteTiersConfiguration doc коментара — DELETE FROM
  // campaign_reward_tiers би хвърлил FOREIGN KEY constraint failed, ако
  // праг вече е бил claim-нат от играч; delete+reinsert е безопасен само
  // докато кампанията още няма claims). Earn/package rules са безопасни да
  // се презаписват в активна кампания, защото campaign_unit_ledger пази
  // units_amount като ЗАМРАЗЕН в момента на начисляване snapshot — ново
  // правило важи само за БЪДЕЩИ начисления (resolveUnitsAmountForEvent го
  // чете в реално време при всяко ново начисление), никога не презаписва
  // вече записани ledger редове. 0-единично начислен ред (липсващо правило
  // в момента на играта) НЕ се преначислява автоматично след добавяне на
  // правилото — natural-key INSERT OR IGNORE в campaign_unit_ledger вече
  // съдържа реда (дори с units_amount=0), затова reconciliation job-ът
  // никога повторно не го пипа (виж checkCampaignAdminActiveEdit.ts [6] за
  // explicit regression тест на точно тоя инвариант).
  function saveCampaignConfiguration(
    input: CampaignAdminSaveInput,
    actor: CampaignActionActor,
  ): CampaignAdminStoreResult<CampaignAdminCampaignSnapshot> {
    const requestedCampaignId = normalizeOptionalText(input.campaignId, 96)
    database.exec('BEGIN IMMEDIATE;')
    try {
      const existing = requestedCampaignId === null ? null : getCampaignRecord(requestedCampaignId)
      if (requestedCampaignId !== null && existing === null) {
        rollback()
        return resultError('Кампанията не беше намерена.', 'campaign_not_found')
      }
      if (existing !== null && existing.deletedAt !== null) {
        rollback()
        return resultError('Изтрита кампания не може да се редактира.', 'campaign_deleted')
      }
      const isActiveEdit = existing !== null && existing.status === 'active'
      if (existing !== null && existing.status !== 'draft' && existing.status !== 'scheduled' && !isActiveEdit) {
        rollback()
        return resultError('Настройките са заключени след приключване на кампанията.', 'not_editable')
      }

      const normalized = normalizeInput(input, true)
      if (!normalized.ok) {
        rollback()
        return normalized
      }

      const next = normalized.value
      const campaignId = existing?.campaignId ?? randomUUID()

      // Общо правило и видове маси:
      //  • нова кампания — подаденото или по подразбиране (общото правило
      //    включено; само частни маси); „без филтър“ (null) не е позволено;
      //  • досегашна (draft/scheduled) — неподаденото се пази; null (без
      //    филтър) остава само ако кампанията вече е такава;
      //  • активна — видовете маси и „Само при победа“ на общото правило са
      //    ЗАКЛЮЧЕНИ (подаденото се игнорира, както credit_mode на
      //    индивидуалните правила по-долу): иначе повторната обработка би
      //    приложила новата допустимост към вече изиграни мачове.
      const existingSettings = existing === null ? null : getRuleSettings(existing.campaignId)
      let defaultRule: CampaignAdminDefaultRule = next.defaultRule ?? existingSettings?.defaultRule ?? { ...NEW_CAMPAIGN_DEFAULT_RULE }
      let tableKinds: CampaignAdminTableKinds
      if (existingSettings === null) {
        if (next.tableKinds === null) {
          rollback()
          return resultError('Изберете видовете маси, участващи в кампанията.', 'invalid_table_kinds')
        }
        tableKinds = next.tableKinds ?? { ...NEW_CAMPAIGN_TABLE_KINDS }
      } else if (isActiveEdit) {
        tableKinds = existingSettings.tableKinds
        defaultRule = { ...defaultRule, creditMode: existingSettings.defaultRule.creditMode }
      } else if (next.tableKinds === undefined) {
        tableKinds = existingSettings.tableKinds
      } else if (next.tableKinds === null) {
        if (existingSettings.tableKinds !== null) {
          rollback()
          return resultError('Изберете видовете маси, участващи в кампанията.', 'invalid_table_kinds')
        }
        tableKinds = null
      } else {
        tableKinds = next.tableKinds
      }
      const missingRule = requireAnyEarnRule(next.earnRules, next.packageEarnRules, defaultRule)
      if (missingRule !== null) {
        rollback()
        return missingRule
      }
      // startsAt е заключен за активна кампания — игнорира подаденото,
      // винаги пази съществуващата стойност (не reject, за да не чупи
      // UI round-trip през datetime-local конверсията на непипнатото поле).
      const effectiveStartsAt = isActiveEdit ? existing.startsAt : next.startsAt
      if (isActiveEdit && !isValidPeriod(effectiveStartsAt, next.endsAt)) {
        rollback()
        return resultError('Новият краен срок трябва да е след началото на кампанията.', 'invalid_period')
      }
      if (existing !== null && (existing.status === 'scheduled' || isActiveEdit) && hasOverlap(campaignId, effectiveStartsAt, next.endsAt)) {
        rollback()
        return resultError('Периодът се застъпва с друга планирана или активна кампания.', 'overlaps_existing_campaign')
      }

      // Версии на правилата (campaignEarnRuleSet.ts): досегашна кампания без
      // версии → ТЕКУЩИТЕ (досегашни) правила стават базова версия ('' — от
      // началото) ПРЕДИ промяната: вече изиграните мачове продължават да се
      // оценяват по правилата, важали за тях, и при повторна обработка.
      // Само при АКТИВНА кампания: преди активиране няма начисления, затова
      // записът по-долу замества правилата за целия период.
      if (isActiveEdit && !ruleSetReader.hasVersions(campaignId)) {
        appendCampaignRuleVersion(database, campaignId, ruleSetReader.loadLive(campaignId), '')
      }

      if (existing === null) {
        insertCampaignStatement.run(
          campaignId,
          next.name,
          next.startsAt,
          next.endsAt,
          next.unitNameSingular,
          next.unitNamePlural,
          next.giftSenderProfileId,
        )
        insertConfiguration(campaignId, next)
      } else {
        updateCampaignStatement.run(
          next.name,
          effectiveStartsAt,
          next.endsAt,
          next.unitNameSingular,
          next.unitNamePlural,
          next.giftSenderProfileId,
          campaignId,
        )
        if (isActiveEdit) {
          // Rewardtiers/tier_rewards НЕ се пипат тук — виж doc коментара
          // по-горе и на deleteTiersConfiguration.
          //
          // "Само при победа" (credit_mode) е ЗАКЛЮЧЕН за активна кампания
          // (одит, Фаза 13 §корекция): след активиране подаденото credit_mode
          // от клиента се ИГНОРИРА — за ВЕЧЕ съществуващо (game_kind, stake)
          // правило се пази ТЕКУЩАТА стойност от базата, а за НОВО правило
          // (залог, който досега нямаше правило) ВИНАГИ се форсира
          // 'winner_only' (безопасният default), никога подаденото.
          // Причина: credit_mode се чете FRESH при всяко извикване на
          // creditCampaignUnits (reconciliation включително) — промяна СЛЕД
          // активиране би могла retroactively да credit-не губещи от стари,
          // вече завършени мачове (reconciliation ги намира като "липсващ
          // ред" и ги начислява според ТЕКУЩОТО правило, не правилото от
          // момента на мача). Mirror на effectiveStartsAt заключването
          // по-горе — заключваме полето, не цялата редакция.
          const existingCreditModeByKey = new Map<string, CampaignAdminEarnRuleCreditMode>()
          for (const row of selectExistingEarnRuleCreditModesStatement.all(campaignId) as Array<{
            game_kind: CampaignAdminGameKind
            stake_amount: number
            credit_mode: CampaignAdminEarnRuleCreditMode
          }>) {
            existingCreditModeByKey.set(`${row.game_kind}:${row.stake_amount}`, row.credit_mode)
          }
          const lockedEarnRules = next.earnRules.map((rule) => ({
            ...rule,
            creditMode: existingCreditModeByKey.get(`${rule.gameKind}:${rule.stakeAmount}`) ?? 'winner_only',
          }))
          deleteRulesConfiguration(campaignId)
          insertRulesConfiguration(campaignId, { ...next, earnRules: lockedEarnRules })
        } else {
          deleteConfiguration(campaignId)
          insertConfiguration(campaignId, next)
        }
      }

      writeRuleSettings(campaignId, defaultRule, tableKinds)
      // Новата версия важи за мачове, приключили от този момент нататък (нова
      // кампания — от началото). Непроменен набор → без нова версия.
      // Чернова/планирана: единствена версия за целия период — иначе при минало
      // начало мачовете преди редакцията биха се оценявали по отхвърлена чернова.
      if (!isActiveEdit) deleteRuleVersionsStatement.run(campaignId)
      appendCampaignRuleVersion(database, campaignId, ruleSetReader.loadLive(campaignId), isActiveEdit ? new Date().toISOString() : '')

      insertEvent(campaignId, existing === null ? 'campaign_admin_created' : 'campaign_admin_config_updated', actor, {
        earnRules: next.earnRules.length,
        packageEarnRules: next.packageEarnRules.length,
        rewardTiers: next.rewardTiers.length,
        activeRestrictedEdit: isActiveEdit,
        defaultRule,
        tableKinds,
      })
      database.exec('COMMIT;')

      const snapshot = getCampaignSnapshot(campaignId)
      if (snapshot === null) return resultError('Кампанията беше записана, но не беше прочетена обратно.', 'reload_failed')
      return { ok: true, value: snapshot }
    } catch (error) {
      rollback()
      throw error
    }
  }

  function validateCampaignReady(campaignId: string): CampaignAdminStoreResult<CampaignAdminCampaignSnapshot> {
    const snapshot = getCampaignSnapshot(campaignId)
    if (snapshot === null || snapshot.deletedAt !== null) {
      return resultError('Кампанията не беше намерена.', 'campaign_not_found')
    }

    const validation = normalizeInput({
      campaignId,
      name: snapshot.name,
      startsAt: snapshot.startsAt,
      endsAt: snapshot.endsAt,
      unitNameSingular: snapshot.unitNameSingular,
      unitNamePlural: snapshot.unitNamePlural,
      giftSenderProfileId: snapshot.giftSenderProfileId,
      earnRules: snapshot.earnRules,
      packageEarnRules: snapshot.packageEarnRules,
      rewardTiers: snapshot.rewardTiers,
      defaultRule: snapshot.defaultRule,
      tableKinds: snapshot.tableKinds,
    })

    if (!validation.ok) return validation
    const missingRule = requireAnyEarnRule(snapshot.earnRules, snapshot.packageEarnRules, snapshot.defaultRule)
    if (missingRule !== null) return missingRule
    return { ok: true, value: snapshot }
  }

  function updateMarketingSender(
    campaignIdInput: string,
    giftSenderProfileIdInput: string | null,
    actor: CampaignActionActor,
  ): CampaignAdminStoreResult<CampaignAdminCampaignSnapshot> {
    const campaignId = normalizeText(campaignIdInput, 96)
    const giftSenderProfileId = normalizeOptionalText(giftSenderProfileIdInput, 96)
    database.exec('BEGIN IMMEDIATE;')
    try {
      const existing = getCampaignRecord(campaignId)
      if (existing === null || existing.deletedAt !== null) {
        rollback()
        return resultError('Кампанията не беше намерена.', 'campaign_not_found')
      }
      if (existing.status !== 'draft' && existing.status !== 'scheduled' && existing.status !== 'active') {
        rollback()
        return resultError('Подателят може да се сменя само за draft, scheduled или active кампания.', 'not_editable')
      }
      if (!validateMarketingProfile(giftSenderProfileId)) {
        rollback()
        return resultError('Подателят трябва да е активен профил с роля „marketing“.', 'invalid_marketing_profile')
      }

      updateMarketingSenderStatement.run(giftSenderProfileId, campaignId)
      insertEvent(campaignId, 'campaign_gift_sender_updated', actor, { giftSenderProfileId })
      database.exec('COMMIT;')

      const snapshot = getCampaignSnapshot(campaignId)
      if (snapshot === null) return resultError('Кампанията беше записана, но не беше прочетена обратно.', 'reload_failed')
      return { ok: true, value: snapshot }
    } catch (error) {
      rollback()
      throw error
    }
  }

  /**
   * Фаза 10 — качва/премахва ЕДИН от четирите тематични ресурса. За разлика
   * от updateMarketingSender (заключен за finished/stopped), тук е
   * редактируем за ВСЕКИ нормален статус (§3: "трябва да могат да се
   * сменят дори след активиране на кампанията" — и неявно, след приключване,
   * тъй като тематичните изображения са чисто козметични, не бизнес-критични
   * параметри). Единствената забрана е soft-deleted кампания. `url: null`
   * премахва персонализацията (връща се стандартния ресурс) — файлово
   * cleanup-ът (delete на стария upload, ако има) е отговорност на HTTP
   * caller-а (index.ts), не на тоя чист DB store.
   */
  function updateThemeAsset(
    campaignIdInput: string,
    kind: CampaignThemeAssetKind,
    urlInput: string | null,
    actor: CampaignActionActor,
  ): CampaignAdminStoreResult<CampaignAdminCampaignSnapshot> {
    const campaignId = normalizeText(campaignIdInput, 96)
    const url = normalizeOptionalText(urlInput, 512)
    const statement = themeAssetUpdateStatements[kind]

    if (statement === undefined) {
      return resultError('Невалиден тип тематичен ресурс.', 'invalid_theme_asset_kind')
    }

    database.exec('BEGIN IMMEDIATE;')
    try {
      const existing = getCampaignRecord(campaignId)
      if (existing === null || existing.deletedAt !== null) {
        rollback()
        return resultError('Кампанията не беше намерена.', 'campaign_not_found')
      }
      // Фаза 11 — веднъж архивирана, НИКОЯ част от кампанията не се пипа
      // повече (§8 "по-късна редакция... да не променя вече архивирания
      // изглед") — иконата вече си има ОТДЕЛНО, неизменяемо архивно копие
      // (campaignArchiveStore.ts::archiveCampaign), затова тая заключка не
      // чупи архивния изглед, само предотвратява безсмислена ПО-НАТАТЪШНА
      // редакция на вече приключил/архивиран запис.
      if (existing.archivedAt !== null) {
        rollback()
        return resultError('Архивирана кампания не може да бъде редактирана.', 'campaign_archived')
      }

      statement.run(url, campaignId)
      insertEvent(campaignId, 'campaign_theme_asset_updated', actor, { kind, url })
      database.exec('COMMIT;')

      const snapshot = getCampaignSnapshot(campaignId)
      if (snapshot === null) return resultError('Кампанията беше записана, но не беше прочетена обратно.', 'reload_failed')
      return { ok: true, value: snapshot }
    } catch (error) {
      rollback()
      throw error
    }
  }

  return {
    getSnapshot,
    saveCampaignConfiguration,
    updateMarketingSender,
    updateThemeAsset,
    validateCampaignReady,
    getLiveTop10,
    close: () => database.close(),
  }
}

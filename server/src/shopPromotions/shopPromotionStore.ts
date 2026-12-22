import { randomUUID } from 'node:crypto'
import {
  normalizeRuleSetInput,
  resolveCatalogPrices,
  validateRuleSetAgainstCatalog,
  SHOP_MAX_PRICE_CENTS,
  SHOP_MIN_SALE_PRICE_CENTS,
  type DiscountRuleSet,
  type ProductDiscountRule,
  type ShopCatalogProduct,
  type ShopCategory,
} from './shopPricing.js'

// Store на „Празнични оферти“: жизнен цикъл на кампаниите за намаления и на
// банер офертите, административен журнал, честота на показване, история на
// цените и статистика (само брой покупки + оборот).
//
// Модел (огледало на campaignsStore.ts): собствена DatabaseSync връзка; всяка
// мутация е BEGIN IMMEDIATE → повторно четене на реда СЛЕД като е взет write
// lock-ът → типизиран отказ с ROLLBACK при очаквано невалидно състояние →
// COMMIT. Редактирането на не-чернови и триенето на не-чернови е блокирано
// ТУК (на сървъра) И от DB тригерите (защита в дълбочина).
//
// Времена: UTC ISO низове. Хронологичното сравнение на низове е валидно, защото
// форматът е с фиксирана дължина (…T…Z, милисекунди). Europe/Sofia се прилага
// само при представяне (клиент); „честота — веднъж дневно“ е единственото
// място на сървъра, което знае за София (виж shopPromotionService.ts).
//
// Жизнен цикъл (идентичен за двата модула):
//   draft ──activate──► scheduled (starts_at в бъдещето) ──auto──► active
//   draft ──activate──► active    (без начало или начало ≤ сега)
//   scheduled ──unschedule──► draft        (само ако никога не е била публична)
//   active ──stop / ends_at──► stopped / finished
//   finished|stopped ──archive──► (скрита от основния списък)
//   всяко състояние ──duplicate──► нова чернова
// finished/stopped НЕ могат да се активират повторно; изтриват се САМО чернови.

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>
type SqlInput = string | number | bigint | null | Uint8Array

export type PromotionStatus = 'draft' | 'scheduled' | 'active' | 'finished' | 'stopped'
export type BannerFrequency = 'once_per_profile' | 'daily' | 'every_session' | 'hourly' | 'session_hourly'
export const BANNER_FREQUENCIES: readonly BannerFrequency[] = ['once_per_profile', 'daily', 'every_session', 'hourly', 'session_hourly']

/** Честоти с общ часови интервал (прозорец по last_shown_at): „На всеки час“ и „При всяка сесия и на всеки час“. */
export function isHourlyWindowFrequency(frequency: BannerFrequency): boolean {
  return frequency === 'hourly' || frequency === 'session_hourly'
}

/** „На всеки час“ = интервал от 60 минути след последното показване. */
export const HOURLY_BANNER_INTERVAL_MINUTES = 60

/**
 * Кодиране в базата: hourly = 'every_session' + repeat_minutes 60 (миграция 20261223_001);
 * session_hourly = 'every_session' + repeat_minutes 60 + repeat_on_session 1 (миграция 20261225_001).
 */
function encodeFrequency(frequency: BannerFrequency): { column: 'once_per_profile' | 'daily' | 'every_session'; repeatMinutes: number | null; repeatOnSession: number | null } {
  if (frequency === 'hourly') return { column: 'every_session', repeatMinutes: HOURLY_BANNER_INTERVAL_MINUTES, repeatOnSession: null }
  if (frequency === 'session_hourly') return { column: 'every_session', repeatMinutes: HOURLY_BANNER_INTERVAL_MINUTES, repeatOnSession: 1 }
  return { column: frequency, repeatMinutes: null, repeatOnSession: null }
}
function decodeFrequency(column: string, repeatMinutes: number | null | undefined, repeatOnSession?: number | null): BannerFrequency {
  if (column === 'every_session' && repeatMinutes === HOURLY_BANNER_INTERVAL_MINUTES) return repeatOnSession === 1 ? 'session_hourly' : 'hourly'
  return column as BannerFrequency
}

export type PromotionActor =
  | { type: 'admin'; profileId: string; displayName: string | null }
  | { type: 'system' }

export type PromotionFailureReason =
  | 'not_found'
  | 'invalid_input'
  | 'invalid_state'
  | 'locked'
  | 'overlap'
  | 'validation_failed'
  | 'image_required'

export type PromotionFailure = {
  ok: false
  reason: PromotionFailureReason
  message: string
  /** Подробности (напр. всички грешки от проверката преди активиране). */
  details?: string[]
}

export type StoreResult<T> = { ok: true; value: T } | PromotionFailure

export type PromotionSubjectType = 'discount_campaign' | 'banner_offer'

export type DiscountCampaignSnapshot = {
  campaignId: string
  name: string
  status: PromotionStatus
  startsAt: string | null
  endsAt: string | null
  imageId: string | null
  startedAt: string | null
  finishedAt: string | null
  archivedAt: string | null
  duplicatedFromId: string | null
  createdByProfileId: string | null
  createdAt: string
  updatedAt: string
  rules: DiscountRuleSet
}

export type BannerOfferSnapshot = {
  offerId: string
  name: string
  status: PromotionStatus
  coinsAmount: number
  vipDays: number
  priceCents: number
  currency: 'EUR'
  priority: number
  frequency: BannerFrequency
  startsAt: string | null
  endsAt: string | null
  imageId: string | null
  startedAt: string | null
  finishedAt: string | null
  archivedAt: string | null
  /** ≠ null = паузирана (status остава 'active'): не се показва и не се купува; „Продължи“ го изчиства. */
  pausedAt: string | null
  duplicatedFromId: string | null
  createdByProfileId: string | null
  createdAt: string
  updatedAt: string
}

export type PromotionStats = { purchasesCount: number; revenueCents: number }

export type PromotionEventRow = {
  eventId: number
  subjectType: PromotionSubjectType
  subjectId: string
  eventType: string
  actorType: 'admin' | 'system'
  actorProfileId: string | null
  actorDisplayName: string | null
  payload: unknown
  createdAt: string
}

export type PriceHistoryRow = {
  historyId: number
  category: ShopCategory
  productId: string
  eventKind: 'baseline' | 'regular_change' | 'promotion_start' | 'promotion_end'
  regularPriceCents: number
  salePriceCents: number | null
  currency: string
  content: { title: string; coins: number; vipDays: number }
  isAvailable: boolean
  promotionId: string | null
  recordedAt: string
}

export type LowestPriceWindow = {
  lowestPriceCents: number | null
  /** 'full' — историята покрива целия прозорец; 'partial' — започва по-късно; 'none' — няма данни. */
  coverage: 'full' | 'partial' | 'none'
  /**
   * true САМО когато историята покрива целия прозорец и в него няма данни,
   * които налагат предположение. Само потвърдена стойност може да се показва
   * като „най-ниска цена за последните 30 дни“. Иначе е само „известна най-ниска“.
   */
  confirmed: boolean
  historyStartedAt: string | null
}

export type ReferencePriceReason =
  | 'partial_history'
  | 'no_history'
  | 'price_change_during_promotion'
  | 'content_changed'

/**
 * Сравнителна цена на продукт в кампания: най-ниската доказана цена за 30-те
 * дни ПРЕДИ началото ѝ (без самото намаление; предишните промоции участват).
 * `referencePriceCents` е годна за показване само при `confirmed`.
 */
export type ReferencePrice = {
  category: ShopCategory
  productId: string
  referencePriceCents: number | null
  confirmed: boolean
  coverage: 'full' | 'partial' | 'none'
  reason: ReferencePriceReason | null
  windowStart: string
  windowEnd: string
  computedAt: string
}

export type DiscountCampaignInput = {
  name: unknown
  startsAt?: unknown
  endsAt?: unknown
  rules?: unknown
}

export type BannerOfferInput = {
  name: unknown
  coinsAmount?: unknown
  vipDays?: unknown
  priceCents: unknown
  priority?: unknown
  frequency?: unknown
  startsAt?: unknown
  endsAt?: unknown
}

export type PromotionImageRecord = {
  imageId: string
  content: Buffer
  contentType: 'image/webp'
  width: number
  height: number
}

export type PublicPromotionState = {
  discount: DiscountCampaignSnapshot | null
  /** Фиксираните сравнителни цени на активната кампания (празно без кампания). */
  discountReferences: ReferencePrice[]
  offers: BannerOfferSnapshot[]
}

export type ShopPromotionStore = {
  // ─── Намаления ───
  createDiscountCampaign(input: DiscountCampaignInput, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot>
  updateDiscountCampaign(campaignId: string, input: DiscountCampaignInput, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot>
  setDiscountCampaignImage(campaignId: string, image: ProcessedImageInput | null, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot>
  activateDiscountCampaign(campaignId: string, actor: PromotionActor): StoreResult<{ campaign: DiscountCampaignSnapshot; warnings: string[] }>
  unscheduleDiscountCampaign(campaignId: string, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot>
  stopDiscountCampaign(campaignId: string, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot>
  duplicateDiscountCampaign(campaignId: string, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot>
  deleteDiscountCampaign(campaignId: string, actor: PromotionActor): StoreResult<{ campaignId: string }>
  archiveDiscountCampaign(campaignId: string, archived: boolean, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot>
  getDiscountCampaign(campaignId: string): DiscountCampaignSnapshot | null
  listDiscountCampaigns(options?: { includeArchived?: boolean }): DiscountCampaignSnapshot[]
  // ─── Банер оферти ───
  createBannerOffer(input: BannerOfferInput, actor: PromotionActor): StoreResult<BannerOfferSnapshot>
  updateBannerOffer(offerId: string, input: BannerOfferInput, actor: PromotionActor): StoreResult<BannerOfferSnapshot>
  setBannerOfferImage(offerId: string, image: ProcessedImageInput | null, actor: PromotionActor): StoreResult<BannerOfferSnapshot>
  activateBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot>
  unscheduleBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot>
  stopBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot>
  /** Пауза на активна оферта (запазва всичко; скрива я от публичното състояние). */
  pauseBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot>
  /**
   * Сменя САМО честотата на насрочена, активна или паузирана оферта (чернова се редактира с updateBannerOffer;
   * приключена/прекратена е заключена). Запазва ID, статус, пауза, история на показванията (last_shown_at),
   * покупки и приходи; в журнала записва старата и новата стойност.
   */
  updateBannerOfferFrequency(offerId: string, frequency: unknown, actor: PromotionActor): StoreResult<BannerOfferSnapshot>
  /** Продължава паузирана оферта; не може при изтекъл краен срок. */
  resumeBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot>
  duplicateBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot>
  deleteBannerOffer(offerId: string, actor: PromotionActor): StoreResult<{ offerId: string }>
  archiveBannerOffer(offerId: string, archived: boolean, actor: PromotionActor): StoreResult<BannerOfferSnapshot>
  getBannerOffer(offerId: string): BannerOfferSnapshot | null
  listBannerOffers(options?: { includeArchived?: boolean }): BannerOfferSnapshot[]
  // ─── Време / публично състояние ───
  /** Прилага дължимите преходи (scheduled→active, active→finished). true = има промяна. */
  advanceDueTransitions(): boolean
  /** Само приключване на изтекли активни (за изключен флаг; не стартира насрочени). */
  finishExpiredActive(): boolean
  /** Най-близкият край на активна промоция или null. */
  getNextActiveEndIso(): string | null
  /** Публично активните към момента (след advanceDueTransitions). */
  loadPublicState(): PublicPromotionState
  /** Най-ранният бъдещ момент на смяна на състояние (начало/край) или null. */
  getNextBoundaryIso(): string | null
  // ─── Изображения ───
  getImage(imageId: string): PromotionImageRecord | null
  // ─── Честота на банерите ───
  getLastShownAt(profileId: string, offerIds: readonly string[]): Map<string, string>
  recordShown(profileId: string, offerId: string): void
  // ─── Журнал / история / статистика ───
  listEvents(options?: { subjectType?: PromotionSubjectType; subjectId?: string; limit?: number }): PromotionEventRow[]
  listPriceHistory(category: ShopCategory, productId: string, limit?: number): PriceHistoryRow[]
  getLowestPriceInWindow(category: ShopCategory, productId: string, windowDays?: number): LowestPriceWindow
  /**
   * Сравнителна цена КЪМ момента `asOfIso` (30 дни назад до него), само четене,
   * без запис. Кампаниите я фиксират при старта; за преглед/админ се смята „сега“.
   */
  computeReferencePrice(category: ShopCategory, productId: string, asOfIso: string): ReferencePrice
  /** Фиксираните (записани при старта) сравнителни цени на кампания. */
  listReferencePrices(campaignId: string): ReferencePrice[]
  getPriceHistoryStartedAt(): string | null
  getDiscountStats(): Map<string, PromotionStats>
  getOfferStats(): Map<string, PromotionStats>
  close(): void
}

export type ProcessedImageInput = { content: Buffer; width: number; height: number }

export type ShopPromotionStoreDeps = {
  /** Каталогът на магазина (редовни цени) — за проверка преди активиране и история. */
  getCatalog: () => ShopCatalogProduct[]
  now?: () => Date
}

const INFINITY_ISO = '9999-12-31T23:59:59.999Z'

// Единственото ИСТОРИЧЕСКО изключение: Черният петък 2026 — временно увеличено количество жълтици на
// СЪЩАТА цена (+50%, 20.11–23.11.2026), доказано от архивни снимки и потвърдено от собственика
// (docs/shop-price-history-evidence/owner-attestation-2026-12-20.md). Изключението важи само за ред с
// точно този идентификатор и само за края на бонуса в тези дати; нов бонус изисква промяна на кода.
const HISTORICAL_BONUS_ID = 'owner-attested-black-friday-2026'
const HISTORICAL_BONUS_START_AFTER = '2026-11-01T00:00:00.000Z'
const HISTORICAL_BONUS_END_BEFORE = '2026-11-30T00:00:00.000Z'
const NAME_MAX_LENGTH = 120
const ISO_INPUT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/
const MIN_SCHEDULE_YEAR = 2000
const MAX_SCHEDULE_YEAR = 2100
const MAX_EVENTS_LIMIT = 500
const MAX_EVENT_PAYLOAD_CHARS = 4000

type ModuleSpec = {
  table: 'shop_discount_campaigns' | 'shop_banner_offers'
  idColumn: 'campaign_id' | 'offer_id'
  subject: PromotionSubjectType
}

const DISCOUNT_SPEC: ModuleSpec = { table: 'shop_discount_campaigns', idColumn: 'campaign_id', subject: 'discount_campaign' }
const OFFER_SPEC: ModuleSpec = { table: 'shop_banner_offers', idColumn: 'offer_id', subject: 'banner_offer' }

type CommonRow = {
  status: PromotionStatus
  starts_at: string | null
  ends_at: string | null
  image_id: string | null
  started_at: string | null
  finished_at: string | null
  archived_at: string | null
  name: string
}

type DiscountRow = CommonRow & {
  campaign_id: string
  duplicated_from_id: string | null
  created_by_profile_id: string | null
  created_at: string
  updated_at: string
}

type OfferRow = CommonRow & {
  offer_id: string
  coins_amount: number
  vip_days: number
  price_cents: number
  currency: string
  priority: number
  frequency: 'once_per_profile' | 'daily' | 'every_session'
  repeat_minutes: number | null
  repeat_on_session?: number | null
  paused_at: string | null
  duplicated_from_id: string | null
  created_by_profile_id: string | null
  created_at: string
  updated_at: string
}

function fail(reason: PromotionFailureReason, message: string, details?: string[]): PromotionFailure {
  return details === undefined ? { ok: false, reason, message } : { ok: false, reason, message, details }
}

function parseOptionalIso(value: unknown, label: string): { ok: true; value: string | null } | PromotionFailure {
  if (value === undefined || value === null || value === '') return { ok: true, value: null }
  if (typeof value !== 'string' || !ISO_INPUT_PATTERN.test(value)) {
    return fail('invalid_input', `${label}: невалиден формат (очаква се ISO дата и час със зона).`)
  }
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return fail('invalid_input', `${label}: невалидна дата.`)
  const date = new Date(ms)
  const year = date.getUTCFullYear()
  if (year < MIN_SCHEDULE_YEAR || year > MAX_SCHEDULE_YEAR) {
    return fail('invalid_input', `${label}: годината е извън допустимия диапазон.`)
  }
  return { ok: true, value: date.toISOString() }
}

function parseName(value: unknown): { ok: true; value: string } | PromotionFailure {
  if (typeof value !== 'string') return fail('invalid_input', 'Липсва вътрешно наименование.')
  const name = value.trim()
  if (name.length === 0 || name.length > NAME_MAX_LENGTH) {
    return fail('invalid_input', `Наименованието трябва да е от 1 до ${NAME_MAX_LENGTH} символа.`)
  }
  return { ok: true, value: name }
}

function parseSchedule(
  startsAtRaw: unknown,
  endsAtRaw: unknown,
): { ok: true; startsAt: string | null; endsAt: string | null } | PromotionFailure {
  const starts = parseOptionalIso(startsAtRaw, 'Начало')
  if (!starts.ok) return starts
  const ends = parseOptionalIso(endsAtRaw, 'Край')
  if (!ends.ok) return ends
  if (starts.value !== null && ends.value !== null && ends.value <= starts.value) {
    return fail('invalid_input', 'Краят трябва да е след началото.')
  }
  return { ok: true, startsAt: starts.value, endsAt: ends.value }
}

function readIntegerInRange(value: unknown, label: string, min: number, max: number): { ok: true; value: number } | PromotionFailure {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    return fail('invalid_input', `${label}: трябва да е цяло число от ${min} до ${max}.`)
  }
  return { ok: true, value }
}

function truncateName(name: string, suffix: string): string {
  const max = NAME_MAX_LENGTH - suffix.length
  return `${name.length > max ? name.slice(0, max) : name}${suffix}`
}

export async function createShopPromotionStore(
  databaseFilePath: string,
  deps: ShopPromotionStoreDeps,
): Promise<ShopPromotionStore> {
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })
  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA busy_timeout = 5000;')
  database.exec('PRAGMA journal_mode = WAL;')

  // Миграция 20261225_001 добавя repeat_on_session. Ред на разгръщане/rollback: докато колоната липсва, нищо друго не се чупи —
  // колоната не се пише (освен за session_hourly, което се отказва с ясно съобщение).
  const hasRepeatOnSession = (database.prepare('PRAGMA table_info(shop_banner_offers)').all() as Array<{ name: string }>).some((column) => column.name === 'repeat_on_session')
  const SESSION_HOURLY_NEEDS_MIGRATION = (): PromotionFailure =>
    fail('invalid_state', 'Честотата „При всяка сесия и на всеки час“ изисква миграция 20261225_001 (още не е приложена).')
  /** Колони/стойности за честотата: repeat_on_session само ако колоната съществува. */
  function frequencyInsertParts(frequency: BannerFrequency): { columns: string; marks: string; values: Array<string | number | null> } {
    const encoded = encodeFrequency(frequency)
    return hasRepeatOnSession
      ? { columns: 'frequency, repeat_minutes, repeat_on_session', marks: '?, ?, ?', values: [encoded.column, encoded.repeatMinutes, encoded.repeatOnSession] }
      : { columns: 'frequency, repeat_minutes', marks: '?, ?', values: [encoded.column, encoded.repeatMinutes] }
  }
  function frequencySetParts(frequency: BannerFrequency): { set: string; values: Array<string | number | null> } {
    const encoded = encodeFrequency(frequency)
    return hasRepeatOnSession
      ? { set: 'frequency = ?, repeat_minutes = ?, repeat_on_session = ?', values: [encoded.column, encoded.repeatMinutes, encoded.repeatOnSession] }
      : { set: 'frequency = ?, repeat_minutes = ?', values: [encoded.column, encoded.repeatMinutes] }
  }

  const nowFn = deps.now ?? (() => new Date())
  const statementCache = new Map<string, ReturnType<SqliteDatabase['prepare']>>()

  function stmt(sql: string): ReturnType<SqliteDatabase['prepare']> {
    let prepared = statementCache.get(sql)
    if (prepared === undefined) {
      prepared = database.prepare(sql)
      statementCache.set(sql, prepared)
    }
    return prepared
  }

  function all<T>(sql: string, ...params: SqlInput[]): T[] {
    return stmt(sql).all(...params) as T[]
  }

  function get<T>(sql: string, ...params: SqlInput[]): T | undefined {
    return stmt(sql).get(...params) as T | undefined
  }

  function run(sql: string, ...params: SqlInput[]): number {
    const result = stmt(sql).run(...params) as { changes?: number | bigint }
    return Number(result.changes ?? 0)
  }

  /**
   * IMMEDIATE транзакция. fn връща StoreResult: при отказ — ROLLBACK (нищо от
   * направеното в нея не остава), при успех — COMMIT. Нарушение на защитните
   * тригери се превръща в отказ 'locked', а не в 500.
   */
  function transaction<T>(fn: () => StoreResult<T>): StoreResult<T> {
    database.exec('BEGIN IMMEDIATE;')
    let committed = false
    try {
      const result = fn()
      if (result.ok) {
        database.exec('COMMIT;')
        committed = true
      }
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('shop_promotion_locked') || message.includes('shop_promotion_delete_draft_only')) {
        return fail('locked', 'Активни и приключили промоции не могат да се променят или изтриват.')
      }
      if (message.includes('shop_promotion_invalid_frequency')) {
        return fail('invalid_input', 'Невалидна честота на показване.')
      }
      throw error
    } finally {
      if (!committed) {
        try {
          database.exec('ROLLBACK;')
        } catch {
          // няма отворена транзакция (напр. вече е rollback-ната)
        }
      }
    }
  }

  // ─── Журнал ───

  function appendEvent(
    subject: PromotionSubjectType,
    subjectId: string,
    eventType: string,
    actor: PromotionActor,
    payload: unknown,
    createdAtIso: string,
  ): void {
    let payloadJson: string | null = null
    if (payload !== undefined && payload !== null) {
      payloadJson = JSON.stringify(payload)
      if (payloadJson.length > MAX_EVENT_PAYLOAD_CHARS) {
        payloadJson = JSON.stringify({ truncated: true })
      }
    }
    run(
      `INSERT INTO shop_promotion_events
         (subject_type, subject_id, event_type, actor_type, actor_profile_id, actor_display_name, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      subject,
      subjectId,
      eventType,
      actor.type,
      actor.type === 'admin' ? actor.profileId : null,
      actor.type === 'admin' ? actor.displayName : null,
      payloadJson,
      createdAtIso,
    )
  }

  // ─── Правила ───

  function readRules(campaignId: string): DiscountRuleSet {
    const rows = all<{
      scope: 'global' | 'category' | 'product'
      category: ShopCategory | null
      product_id: string | null
      percent: number | null
      fixed_price_cents: number | null
      excluded: number
    }>(
      `SELECT scope, category, product_id, percent, fixed_price_cents, excluded
         FROM shop_discount_rules WHERE campaign_id = ? ORDER BY scope, category, product_id`,
      campaignId,
    )
    const rules: DiscountRuleSet = { globalPercent: null, categoryPercent: {}, products: [] }
    for (const row of rows) {
      if (row.scope === 'global') rules.globalPercent = row.percent
      else if (row.scope === 'category' && row.category !== null && row.percent !== null) {
        rules.categoryPercent[row.category] = row.percent
      } else if (row.scope === 'product' && row.category !== null && row.product_id !== null) {
        rules.products.push({
          category: row.category,
          productId: row.product_id,
          percent: row.percent,
          fixedPriceCents: row.fixed_price_cents,
          excluded: row.excluded === 1,
        })
      }
    }
    return rules
  }

  function writeRules(campaignId: string, rules: DiscountRuleSet): void {
    run('DELETE FROM shop_discount_rules WHERE campaign_id = ?', campaignId)
    const insert = (
      scope: 'global' | 'category' | 'product',
      category: ShopCategory | null,
      productId: string | null,
      percent: number | null,
      fixed: number | null,
      excluded: boolean,
    ): void => {
      run(
        `INSERT INTO shop_discount_rules
           (rule_id, campaign_id, scope, category, product_id, percent, fixed_price_cents, excluded)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        randomUUID(), campaignId, scope, category, productId, percent, fixed, excluded ? 1 : 0,
      )
    }
    if (rules.globalPercent !== null) insert('global', null, null, rules.globalPercent, null, false)
    for (const [category, percent] of Object.entries(rules.categoryPercent)) {
      insert('category', category as ShopCategory, null, percent as number, null, false)
    }
    for (const rule of rules.products) {
      insert('product', rule.category, rule.productId, rule.percent, rule.fixedPriceCents, rule.excluded)
    }
  }

  // ─── Снимки ───

  function toDiscountSnapshot(row: DiscountRow): DiscountCampaignSnapshot {
    return {
      campaignId: row.campaign_id,
      name: row.name,
      status: row.status,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      imageId: row.image_id,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      archivedAt: row.archived_at,
      duplicatedFromId: row.duplicated_from_id,
      createdByProfileId: row.created_by_profile_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      rules: readRules(row.campaign_id),
    }
  }

  function toOfferSnapshot(row: OfferRow): BannerOfferSnapshot {
    return {
      offerId: row.offer_id,
      name: row.name,
      status: row.status,
      coinsAmount: row.coins_amount,
      vipDays: row.vip_days,
      priceCents: row.price_cents,
      currency: 'EUR',
      priority: row.priority,
      frequency: decodeFrequency(row.frequency, row.repeat_minutes, row.repeat_on_session),
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      imageId: row.image_id,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      archivedAt: row.archived_at,
      pausedAt: row.paused_at ?? null,
      duplicatedFromId: row.duplicated_from_id,
      createdByProfileId: row.created_by_profile_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function selectDiscountRow(campaignId: string): DiscountRow | undefined {
    return get<DiscountRow>('SELECT * FROM shop_discount_campaigns WHERE campaign_id = ?', campaignId)
  }

  function selectOfferRow(offerId: string): OfferRow | undefined {
    return get<OfferRow>('SELECT * FROM shop_banner_offers WHERE offer_id = ?', offerId)
  }

  function getDiscountCampaign(campaignId: string): DiscountCampaignSnapshot | null {
    const row = selectDiscountRow(campaignId)
    return row === undefined ? null : toDiscountSnapshot(row)
  }

  function getBannerOffer(offerId: string): BannerOfferSnapshot | null {
    const row = selectOfferRow(offerId)
    return row === undefined ? null : toOfferSnapshot(row)
  }

  function mustDiscount(campaignId: string): DiscountCampaignSnapshot {
    const snapshot = getDiscountCampaign(campaignId)
    if (snapshot === null) throw new Error(`shop_discount_campaign_missing_after_write:${campaignId}`)
    return snapshot
  }

  function mustOffer(offerId: string): BannerOfferSnapshot {
    const snapshot = getBannerOffer(offerId)
    if (snapshot === null) throw new Error(`shop_banner_offer_missing_after_write:${offerId}`)
    return snapshot
  }

  // ─── Изображения ───

  function insertImage(image: ProcessedImageInput, createdAtIso: string): string {
    const imageId = randomUUID()
    run(
      `INSERT INTO shop_promotion_images (image_id, content, content_type, width, height, byte_size, created_at)
       VALUES (?, ?, 'image/webp', ?, ?, ?, ?)`,
      imageId, new Uint8Array(image.content), image.width, image.height, image.content.length, createdAtIso,
    )
    return imageId
  }

  function copyImage(sourceImageId: string, createdAtIso: string): string | null {
    const newId = randomUUID()
    const changes = run(
      `INSERT INTO shop_promotion_images (image_id, content, content_type, width, height, byte_size, created_at)
       SELECT ?, content, content_type, width, height, byte_size, ?
         FROM shop_promotion_images WHERE image_id = ?`,
      newId, createdAtIso, sourceImageId,
    )
    return changes > 0 ? newId : null
  }

  function deleteImageRow(imageId: string | null): void {
    if (imageId === null) return
    run('DELETE FROM shop_promotion_images WHERE image_id = ?', imageId)
  }

  function getImage(imageId: string): PromotionImageRecord | null {
    const row = get<{ image_id: string; content: Uint8Array; width: number; height: number }>(
      'SELECT image_id, content, width, height FROM shop_promotion_images WHERE image_id = ?',
      imageId,
    )
    if (row === undefined) return null
    return {
      imageId: row.image_id,
      content: Buffer.from(row.content),
      contentType: 'image/webp',
      width: row.width,
      height: row.height,
    }
  }

  // ─── История на цените ───

  function recordPromotionPriceEvents(
    kind: 'promotion_start' | 'promotion_end',
    campaignId: string,
    rules: DiscountRuleSet,
    recordedAtIso: string,
  ): void {
    if (kind === 'promotion_end') {
      // Краят се записва за ВСЕКИ продукт, за който има отворен promotion_start
      // — от самата история, не от текущия каталог. Така продукт, който междувременно
      // е станал неактивен или е изтрит, не остава завинаги „на промоция“ в историята.
      const open = all<{ category: string; product_id: string; currency: string; content_json: string; regular: number }>(
        `SELECT s.category, s.product_id, s.currency, s.content_json,
                (SELECT h.regular_price_cents FROM shop_price_history h
                  WHERE h.category = s.category AND h.product_id = s.product_id
                  ORDER BY h.recorded_at DESC, h.history_id DESC LIMIT 1) AS regular
           FROM shop_price_history s
          WHERE s.promotion_id = ? AND s.event_kind = 'promotion_start'`,
        campaignId,
      )
      for (const product of open) {
        run(
          `INSERT INTO shop_price_history
             (category, product_id, event_kind, regular_price_cents, sale_price_cents,
              currency, content_json, is_available, promotion_id, recorded_at)
           VALUES (?, ?, 'promotion_end', ?, NULL, ?, ?, 1, ?, ?)`,
          product.category, product.product_id, product.regular, product.currency, product.content_json,
          campaignId, recordedAtIso,
        )
      }
      return
    }
    const catalog = deps.getCatalog()
    const prices = resolveCatalogPrices(catalog, rules)
    for (let index = 0; index < catalog.length; index += 1) {
      const product = catalog[index] as ShopCatalogProduct
      const price = prices[index]
      if (price === undefined || !price.discounted) continue
      if (kind === 'promotion_start') {
        // Сравнителната цена се фиксира ТУК — ПРЕДИ записа на началото на тази
        // промоция в историята, за да не включва самото намаление. Не се
        // променя до края на кампанията (тригер в базата забранява UPDATE).
        const reference = computeReferencePrice(product.category, product.productId, recordedAtIso)
        run(
          `INSERT OR IGNORE INTO shop_discount_reference_prices
             (campaign_id, category, product_id, reference_price_cents, confirmed, coverage, reason,
              window_start, window_end, computed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          campaignId, product.category, product.productId, reference.referencePriceCents,
          reference.confirmed ? 1 : 0, reference.coverage, reference.reason,
          reference.windowStart, reference.windowEnd, reference.computedAt,
        )
      }
      run(
        `INSERT INTO shop_price_history
           (category, product_id, event_kind, regular_price_cents, sale_price_cents,
            currency, content_json, is_available, promotion_id, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        product.category,
        product.productId,
        kind,
        product.regularPriceCents,
        kind === 'promotion_start' ? price.salePriceCents : null,
        product.currency,
        JSON.stringify({ title: product.title, coins: product.coinsAmount, vipDays: product.vipDays }),
        campaignId,
        recordedAtIso,
      )
    }
  }

  // ─── Припокриване (само за намаленията: най-много една активна) ───

  function findDiscountOverlap(
    candidateId: string,
    candidateStartsAt: string | null,
    candidateEndsAt: string | null,
    nowIso: string,
  ): DiscountRow | null {
    const start = candidateStartsAt !== null && candidateStartsAt > nowIso ? candidateStartsAt : nowIso
    const end = candidateEndsAt ?? INFINITY_ISO
    const others = all<DiscountRow>(
      `SELECT * FROM shop_discount_campaigns
        WHERE status IN ('scheduled', 'active') AND campaign_id <> ?`,
      candidateId,
    )
    for (const other of others) {
      const otherStart = other.status === 'active' ? (other.started_at ?? nowIso) : (other.starts_at ?? nowIso)
      const otherEnd = other.ends_at ?? INFINITY_ISO
      if (start < otherEnd && otherStart < end) return other
    }
    return null
  }

  // ─── Автоматични преходи ───

  // Фаза „край“: изтекли активни → finished (освобождава слота и каталога).
  // Отделна от фазата „начало“, за да може при ИЗКЛЮЧЕН флаг (и при ръчно
  // прекратяване) да се приключва изтекло, без никога да се стартира насрочено.
  function finishExpiredModule(spec: ModuleSpec, nowIso: string): boolean {
    let changed = false
    const system: PromotionActor = { type: 'system' }
    const isDiscount = spec.table === 'shop_discount_campaigns'

    const dueEnd = all<{ id: string; ends_at: string }>(
      `SELECT ${spec.idColumn} AS id, ends_at FROM ${spec.table}
        WHERE status = 'active' AND ends_at IS NOT NULL AND ends_at <= ?`,
      nowIso,
    )
    for (const row of dueEnd) {
      run(
        `UPDATE ${spec.table} SET status = 'finished', finished_at = ?, updated_at = ?
          WHERE ${spec.idColumn} = ? AND status = 'active'`,
        row.ends_at, nowIso, row.id,
      )
      if (isDiscount) recordPromotionPriceEvents('promotion_end', row.id, readRules(row.id), row.ends_at)
      appendEvent(spec.subject, row.id, 'auto_finished', system, { endsAt: row.ends_at }, nowIso)
      changed = true
    }
    return changed
  }

  function advanceModule(spec: ModuleSpec, nowIso: string): boolean {
    // 1) Изтекли активни → finished (освобождава слота преди нови стартове).
    let changed = finishExpiredModule(spec, nowIso)
    const system: PromotionActor = { type: 'system' }
    const isDiscount = spec.table === 'shop_discount_campaigns'

    // 2) Насрочени, чието време е дошло.
    const dueStart = all<{ id: string; starts_at: string; ends_at: string | null }>(
      `SELECT ${spec.idColumn} AS id, starts_at, ends_at FROM ${spec.table}
        WHERE status = 'scheduled' AND starts_at IS NOT NULL AND starts_at <= ?
        ORDER BY starts_at`,
      nowIso,
    )
    for (const row of dueStart) {
      if (row.ends_at !== null && row.ends_at <= nowIso) {
        // Целият прозорец е минал, без сървърът да е видял началото (напр. рестарт).
        run(
          `UPDATE ${spec.table} SET status = 'finished', finished_at = ?, updated_at = ?
            WHERE ${spec.idColumn} = ? AND status = 'scheduled'`,
          row.ends_at, nowIso, row.id,
        )
        appendEvent(spec.subject, row.id, 'auto_expired_unstarted', system, { startsAt: row.starts_at, endsAt: row.ends_at }, nowIso)
        changed = true
        continue
      }
      if (isDiscount) {
        // Конфигурацията се проверява ОТНОВО при действителното начало (каталогът
        // може да е променен след активирането). Невалидна кампания никога не става
        // публична: връща се в чернова, а причините се записват в журнала.
        const validation = validateRuleSetAgainstCatalog(readRules(row.id), deps.getCatalog())
        if (validation.errors.length > 0) {
          run(
            `UPDATE shop_discount_campaigns SET status = 'draft', updated_at = ?
              WHERE campaign_id = ? AND status = 'scheduled'`,
            nowIso, row.id,
          )
          appendEvent(spec.subject, row.id, 'auto_start_rejected', system, {
            startsAt: row.starts_at,
            endsAt: row.ends_at,
            reasons: validation.errors,
          }, nowIso)
          console.warn(`[shop-promotions] campaign=${row.id} не стартира: конфигурацията вече не е валидна (${validation.errors.length} грешки)`)
          changed = true
          continue
        }
      }
      try {
        run(
          `UPDATE ${spec.table} SET status = 'active', started_at = ?, updated_at = ?
            WHERE ${spec.idColumn} = ? AND status = 'scheduled'`,
          row.starts_at, nowIso, row.id,
        )
      } catch (error) {
        // Втора активна кампания (не бива да се случва — проверено при активиране).
        console.error(`[shop-promotions] auto-start blocked ${spec.subject}=${row.id}:`, error instanceof Error ? error.message : error)
        continue
      }
      if (isDiscount) recordPromotionPriceEvents('promotion_start', row.id, readRules(row.id), row.starts_at)
      appendEvent(spec.subject, row.id, 'auto_started', system, { startsAt: row.starts_at }, nowIso)
      changed = true
    }

    return changed
  }

  function hasDueTransition(nowIso: string): boolean {
    const row = get<{ due: number }>(
      `SELECT (
         EXISTS (SELECT 1 FROM shop_discount_campaigns WHERE (status = 'active' AND ends_at IS NOT NULL AND ends_at <= ?1)
                                                        OR (status = 'scheduled' AND starts_at IS NOT NULL AND starts_at <= ?1))
         OR EXISTS (SELECT 1 FROM shop_banner_offers WHERE (status = 'active' AND ends_at IS NOT NULL AND ends_at <= ?1)
                                                      OR (status = 'scheduled' AND starts_at IS NOT NULL AND starts_at <= ?1))
       ) AS due`,
      nowIso,
    )
    return row !== undefined && row.due === 1
  }

  function advanceDueTransitions(): boolean {
    const nowIso = nowFn().toISOString()
    if (!hasDueTransition(nowIso)) return false
    const result = transaction<boolean>(() => {
      // Повторна проверка под write lock-а (друг процес може вече да е приложил прехода).
      const changedDiscount = advanceModule(DISCOUNT_SPEC, nowIso)
      const changedOffer = advanceModule(OFFER_SPEC, nowIso)
      return { ok: true, value: changedDiscount || changedOffer }
    })
    return result.ok ? result.value : false
  }

  // При ИЗКЛЮЧЕН флаг: приключва само изтеклите активни (освобождава каталога),
  // без да стартира насрочени и без да създава публично състояние.
  function finishExpiredActive(): boolean {
    const nowIso = nowFn().toISOString()
    const row = get<{ due: number }>(
      `SELECT (
         EXISTS (SELECT 1 FROM shop_discount_campaigns WHERE status = 'active' AND ends_at IS NOT NULL AND ends_at <= ?1)
         OR EXISTS (SELECT 1 FROM shop_banner_offers WHERE status = 'active' AND ends_at IS NOT NULL AND ends_at <= ?1)
       ) AS due`,
      nowIso,
    )
    if (row === undefined || row.due !== 1) return false
    const result = transaction<boolean>(() => {
      const changedDiscount = finishExpiredModule(DISCOUNT_SPEC, nowIso)
      const changedOffer = finishExpiredModule(OFFER_SPEC, nowIso)
      return { ok: true, value: changedDiscount || changedOffer }
    })
    return result.ok ? result.value : false
  }

  // Най-близкият край на активна промоция (ISO) или null — таймерът при изключен флаг.
  function getNextActiveEndIso(): string | null {
    const row = get<{ boundary: string | null }>(
      `SELECT MIN(boundary) AS boundary FROM (
         SELECT MIN(ends_at) AS boundary FROM shop_discount_campaigns WHERE status = 'active' AND ends_at IS NOT NULL
         UNION ALL SELECT MIN(ends_at) FROM shop_banner_offers WHERE status = 'active' AND ends_at IS NOT NULL
       )`,
    )
    return row?.boundary ?? null
  }

  // ─── Общи преходи ───

  type LockedRow = { status: PromotionStatus; started_at: string | null; image_id: string | null; name: string }

  function lockRow(spec: ModuleSpec, id: string): LockedRow | undefined {
    return get<LockedRow>(
      `SELECT status, started_at, image_id, name FROM ${spec.table} WHERE ${spec.idColumn} = ?`,
      id,
    )
  }

  const NOT_FOUND = (): PromotionFailure => fail('not_found', 'Промоцията не е намерена.')
  const ONLY_DRAFT_EDITABLE = (): PromotionFailure =>
    fail('locked', 'Само чернови могат да се редактират. За промяна прекратете промоцията и създайте нова или я дублирайте.')

  function unscheduleGeneric(spec: ModuleSpec, id: string, actor: PromotionActor): StoreResult<null> {
    return transaction<null>(() => {
      const row = lockRow(spec, id)
      if (row === undefined) return NOT_FOUND()
      if (row.status !== 'scheduled' || row.started_at !== null) {
        return fail('invalid_state', 'В чернова може да се върне само насрочена промоция, която никога не е била публично активна.')
      }
      const nowIso = nowFn().toISOString()
      run(`UPDATE ${spec.table} SET status = 'draft', updated_at = ? WHERE ${spec.idColumn} = ?`, nowIso, id)
      appendEvent(spec.subject, id, 'unscheduled', actor, null, nowIso)
      return { ok: true, value: null }
    })
  }

  function archiveGeneric(spec: ModuleSpec, id: string, archived: boolean, actor: PromotionActor): StoreResult<null> {
    return transaction<null>(() => {
      const row = lockRow(spec, id)
      if (row === undefined) return NOT_FOUND()
      if (row.status !== 'finished' && row.status !== 'stopped') {
        return fail('invalid_state', 'Архивират се само приключили или прекратени промоции.')
      }
      const nowIso = nowFn().toISOString()
      run(
        `UPDATE ${spec.table} SET archived_at = ?, updated_at = ? WHERE ${spec.idColumn} = ?`,
        archived ? nowIso : null, nowIso, id,
      )
      appendEvent(spec.subject, id, archived ? 'archived' : 'unarchived', actor, null, nowIso)
      return { ok: true, value: null }
    })
  }

  function deleteGeneric(spec: ModuleSpec, id: string, actor: PromotionActor): StoreResult<null> {
    return transaction<null>(() => {
      const row = lockRow(spec, id)
      if (row === undefined) return NOT_FOUND()
      // Само чернови, които никога не са били публично активни.
      if (row.status !== 'draft' || row.started_at !== null) {
        return fail('locked', 'Изтриват се само чернови, които никога не са били активирани.')
      }
      const nowIso = nowFn().toISOString()
      run(`DELETE FROM ${spec.table} WHERE ${spec.idColumn} = ?`, id)
      deleteImageRow(row.image_id)
      appendEvent(spec.subject, id, 'deleted', actor, { name: row.name }, nowIso)
      return { ok: true, value: null }
    })
  }

  // ─── Намаления: операции ───

  function createDiscountCampaign(input: DiscountCampaignInput, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot> {
    const name = parseName(input.name)
    if (!name.ok) return name
    const schedule = parseSchedule(input.startsAt, input.endsAt)
    if (!schedule.ok) return schedule
    const rules = normalizeRuleSetInput(input.rules)
    if (!rules.ok) return fail('invalid_input', rules.message)

    return transaction<DiscountCampaignSnapshot>(() => {
      const campaignId = randomUUID()
      const nowIso = nowFn().toISOString()
      run(
        `INSERT INTO shop_discount_campaigns
           (campaign_id, name, status, starts_at, ends_at, created_by_profile_id, created_at, updated_at)
         VALUES (?, ?, 'draft', ?, ?, ?, ?, ?)`,
        campaignId, name.value, schedule.startsAt, schedule.endsAt,
        actor.type === 'admin' ? actor.profileId : null, nowIso, nowIso,
      )
      writeRules(campaignId, rules.value)
      appendEvent('discount_campaign', campaignId, 'created', actor, { name: name.value }, nowIso)
      return { ok: true, value: mustDiscount(campaignId) }
    })
  }

  function updateDiscountCampaign(campaignId: string, input: DiscountCampaignInput, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot> {
    const name = parseName(input.name)
    if (!name.ok) return name
    const schedule = parseSchedule(input.startsAt, input.endsAt)
    if (!schedule.ok) return schedule
    const rules = normalizeRuleSetInput(input.rules)
    if (!rules.ok) return fail('invalid_input', rules.message)

    return transaction<DiscountCampaignSnapshot>(() => {
      const row = lockRow(DISCOUNT_SPEC, campaignId)
      if (row === undefined) return NOT_FOUND()
      if (row.status !== 'draft') return ONLY_DRAFT_EDITABLE()
      const nowIso = nowFn().toISOString()
      run(
        `UPDATE shop_discount_campaigns SET name = ?, starts_at = ?, ends_at = ?, updated_at = ?
          WHERE campaign_id = ?`,
        name.value, schedule.startsAt, schedule.endsAt, nowIso, campaignId,
      )
      writeRules(campaignId, rules.value)
      appendEvent('discount_campaign', campaignId, 'updated', actor, { name: name.value }, nowIso)
      return { ok: true, value: mustDiscount(campaignId) }
    })
  }

  function setImageGeneric(
    spec: ModuleSpec,
    id: string,
    image: ProcessedImageInput | null,
    actor: PromotionActor,
  ): StoreResult<null> {
    return transaction<null>(() => {
      const row = lockRow(spec, id)
      if (row === undefined) return NOT_FOUND()
      if (row.status !== 'draft') return ONLY_DRAFT_EDITABLE()
      const nowIso = nowFn().toISOString()
      const newImageId = image === null ? null : insertImage(image, nowIso)
      run(`UPDATE ${spec.table} SET image_id = ?, updated_at = ? WHERE ${spec.idColumn} = ?`, newImageId, nowIso, id)
      deleteImageRow(row.image_id)
      appendEvent(
        spec.subject, id, image === null ? 'image_removed' : 'image_set', actor,
        image === null ? null : { width: image.width, height: image.height, bytes: image.content.length },
        nowIso,
      )
      return { ok: true, value: null }
    })
  }

  function setDiscountCampaignImage(campaignId: string, image: ProcessedImageInput | null, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot> {
    const result = setImageGeneric(DISCOUNT_SPEC, campaignId, image, actor)
    return result.ok ? { ok: true, value: mustDiscount(campaignId) } : result
  }

  function activateDiscountCampaign(campaignId: string, actor: PromotionActor): StoreResult<{ campaign: DiscountCampaignSnapshot; warnings: string[] }> {
    return transaction<{ campaign: DiscountCampaignSnapshot; warnings: string[] }>(() => {
      const nowDate = nowFn()
      const nowIso = nowDate.toISOString()
      // Първо уреждаме дължимите преходи, за да не блокира изтекла кампания слота.
      advanceModule(DISCOUNT_SPEC, nowIso)

      const row = selectDiscountRow(campaignId)
      if (row === undefined) return NOT_FOUND()
      if (row.status !== 'draft') {
        return fail('invalid_state', 'Активират се само чернови. Приключилите промоции не се активират повторно — дублирайте ги.')
      }
      if (row.ends_at !== null && row.ends_at <= nowIso) {
        return fail('invalid_input', 'Крайната дата вече е минала.')
      }

      const rules = readRules(campaignId)
      const validation = validateRuleSetAgainstCatalog(rules, deps.getCatalog())
      if (validation.errors.length > 0) {
        return fail('validation_failed', 'Конфигурацията не е валидна и не може да бъде активирана.', validation.errors)
      }

      const overlap = findDiscountOverlap(campaignId, row.starts_at, row.ends_at, nowIso)
      if (overlap !== null) {
        return fail(
          'overlap',
          `Периодът се припокрива с кампания „${overlap.name}“. Позволена е само една кампания за намаления в даден момент.`,
        )
      }

      const startsNow = row.starts_at === null || row.starts_at <= nowIso
      if (startsNow) {
        run(
          `UPDATE shop_discount_campaigns SET status = 'active', started_at = ?, updated_at = ? WHERE campaign_id = ?`,
          nowIso, nowIso, campaignId,
        )
        recordPromotionPriceEvents('promotion_start', campaignId, rules, nowIso)
      } else {
        run(
          `UPDATE shop_discount_campaigns SET status = 'scheduled', updated_at = ? WHERE campaign_id = ?`,
          nowIso, campaignId,
        )
      }
      appendEvent('discount_campaign', campaignId, 'activated', actor, {
        mode: startsNow ? 'immediate' : 'scheduled',
        startsAt: row.starts_at,
        endsAt: row.ends_at,
        discountedProducts: validation.discountedCount,
        warnings: validation.warnings.length,
      }, nowIso)
      return { ok: true, value: { campaign: mustDiscount(campaignId), warnings: validation.warnings } }
    })
  }

  function unscheduleDiscountCampaign(campaignId: string, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot> {
    const result = unscheduleGeneric(DISCOUNT_SPEC, campaignId, actor)
    return result.ok ? { ok: true, value: mustDiscount(campaignId) } : result
  }

  function stopDiscountCampaign(campaignId: string, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot> {
    return transaction<DiscountCampaignSnapshot>(() => {
      const nowIso = nowFn().toISOString()
      // Само приключване на изтеклото: ръчното прекратяване (вкл. при изключен
      // флаг) никога не стартира насрочена промоция като страничен ефект.
      finishExpiredModule(DISCOUNT_SPEC, nowIso)
      const row = lockRow(DISCOUNT_SPEC, campaignId)
      if (row === undefined) return NOT_FOUND()
      if (row.status !== 'active') {
        return fail('invalid_state', 'Прекратява се само активна промоция (насрочена се връща в чернова, приключилата вече е приключила).')
      }
      run(
        `UPDATE shop_discount_campaigns SET status = 'stopped', finished_at = ?, updated_at = ? WHERE campaign_id = ?`,
        nowIso, nowIso, campaignId,
      )
      recordPromotionPriceEvents('promotion_end', campaignId, readRules(campaignId), nowIso)
      appendEvent('discount_campaign', campaignId, 'stopped', actor, null, nowIso)
      return { ok: true, value: mustDiscount(campaignId) }
    })
  }

  function duplicateDiscountCampaign(campaignId: string, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot> {
    return transaction<DiscountCampaignSnapshot>(() => {
      const source = selectDiscountRow(campaignId)
      if (source === undefined) return NOT_FOUND()
      const nowIso = nowFn().toISOString()
      const newId = randomUUID()
      // Старите дати нямат смисъл за копието — администраторът задава нови.
      run(
        `INSERT INTO shop_discount_campaigns
           (campaign_id, name, status, starts_at, ends_at, duplicated_from_id, created_by_profile_id, created_at, updated_at)
         VALUES (?, ?, 'draft', NULL, NULL, ?, ?, ?, ?)`,
        newId, truncateName(source.name, ' (копие)'), campaignId,
        actor.type === 'admin' ? actor.profileId : null, nowIso, nowIso,
      )
      writeRules(newId, readRules(campaignId))
      if (source.image_id !== null) {
        const copiedImageId = copyImage(source.image_id, nowIso)
        if (copiedImageId !== null) {
          run('UPDATE shop_discount_campaigns SET image_id = ? WHERE campaign_id = ?', copiedImageId, newId)
        }
      }
      appendEvent('discount_campaign', newId, 'duplicated', actor, { fromId: campaignId }, nowIso)
      return { ok: true, value: mustDiscount(newId) }
    })
  }

  function deleteDiscountCampaign(campaignId: string, actor: PromotionActor): StoreResult<{ campaignId: string }> {
    const result = deleteGeneric(DISCOUNT_SPEC, campaignId, actor)
    return result.ok ? { ok: true, value: { campaignId } } : result
  }

  function archiveDiscountCampaign(campaignId: string, archived: boolean, actor: PromotionActor): StoreResult<DiscountCampaignSnapshot> {
    const result = archiveGeneric(DISCOUNT_SPEC, campaignId, archived, actor)
    return result.ok ? { ok: true, value: mustDiscount(campaignId) } : result
  }

  function listDiscountCampaigns(options: { includeArchived?: boolean } = {}): DiscountCampaignSnapshot[] {
    const rows = all<DiscountRow>(
      `SELECT * FROM shop_discount_campaigns ${options.includeArchived === true ? '' : 'WHERE archived_at IS NULL'}
        ORDER BY created_at DESC, campaign_id`,
    )
    return rows.map(toDiscountSnapshot)
  }

  // ─── Банер оферти: операции ───

  type ParsedOffer = {
    name: string
    coinsAmount: number
    vipDays: number
    priceCents: number
    priority: number
    frequency: BannerFrequency
    startsAt: string | null
    endsAt: string | null
  }

  function parseOfferInput(input: BannerOfferInput): { ok: true; value: ParsedOffer } | PromotionFailure {
    const name = parseName(input.name)
    if (!name.ok) return name
    const coins = readIntegerInRange(input.coinsAmount ?? 0, 'Жълтици', 0, 1_000_000_000)
    if (!coins.ok) return coins
    const vipDays = readIntegerInRange(input.vipDays ?? 0, 'VIP дни', 0, 3650)
    if (!vipDays.ok) return vipDays
    if (coins.value === 0 && vipDays.value === 0) {
      return fail('invalid_input', 'Офертата трябва да съдържа жълтици, VIP дни или и двете.')
    }
    const price = readIntegerInRange(input.priceCents, 'Цена (евроцентове)', SHOP_MIN_SALE_PRICE_CENTS, SHOP_MAX_PRICE_CENTS)
    if (!price.ok) return price
    const priority = readIntegerInRange(input.priority ?? 100, 'Приоритет', 1, 1000)
    if (!priority.ok) return priority
    const frequencyRaw = input.frequency ?? 'daily'
    if (typeof frequencyRaw !== 'string' || !(BANNER_FREQUENCIES as readonly string[]).includes(frequencyRaw)) {
      return fail('invalid_input', 'Невалидна честота на показване.')
    }
    const schedule = parseSchedule(input.startsAt, input.endsAt)
    if (!schedule.ok) return schedule
    return {
      ok: true,
      value: {
        name: name.value,
        coinsAmount: coins.value,
        vipDays: vipDays.value,
        priceCents: price.value,
        priority: priority.value,
        frequency: frequencyRaw as BannerFrequency,
        startsAt: schedule.startsAt,
        endsAt: schedule.endsAt,
      },
    }
  }

  function createBannerOffer(input: BannerOfferInput, actor: PromotionActor): StoreResult<BannerOfferSnapshot> {
    const parsed = parseOfferInput(input)
    if (!parsed.ok) return parsed
    const offer = parsed.value
    if (offer.frequency === 'session_hourly' && !hasRepeatOnSession) return SESSION_HOURLY_NEEDS_MIGRATION()
    const createFrequency = frequencyInsertParts(offer.frequency)
    return transaction<BannerOfferSnapshot>(() => {
      const offerId = randomUUID()
      const nowIso = nowFn().toISOString()
      run(
        `INSERT INTO shop_banner_offers
           (offer_id, name, status, coins_amount, vip_days, price_cents, currency, priority, ${createFrequency.columns},
            starts_at, ends_at, created_by_profile_id, created_at, updated_at)
         VALUES (?, ?, 'draft', ?, ?, ?, 'EUR', ?, ${createFrequency.marks}, ?, ?, ?, ?, ?)`,
        offerId, offer.name, offer.coinsAmount, offer.vipDays, offer.priceCents, offer.priority, ...createFrequency.values,
        offer.startsAt, offer.endsAt, actor.type === 'admin' ? actor.profileId : null, nowIso, nowIso,
      )
      appendEvent('banner_offer', offerId, 'created', actor, {
        name: offer.name, coins: offer.coinsAmount, vipDays: offer.vipDays, priceCents: offer.priceCents,
      }, nowIso)
      return { ok: true, value: mustOffer(offerId) }
    })
  }

  function updateBannerOffer(offerId: string, input: BannerOfferInput, actor: PromotionActor): StoreResult<BannerOfferSnapshot> {
    const parsed = parseOfferInput(input)
    if (!parsed.ok) return parsed
    const offer = parsed.value
    if (offer.frequency === 'session_hourly' && !hasRepeatOnSession) return SESSION_HOURLY_NEEDS_MIGRATION()
    const updateFrequency = frequencySetParts(offer.frequency)
    return transaction<BannerOfferSnapshot>(() => {
      const row = lockRow(OFFER_SPEC, offerId)
      if (row === undefined) return NOT_FOUND()
      if (row.status !== 'draft') return ONLY_DRAFT_EDITABLE()
      const nowIso = nowFn().toISOString()
      run(
        `UPDATE shop_banner_offers
            SET name = ?, coins_amount = ?, vip_days = ?, price_cents = ?, priority = ?, ${updateFrequency.set},
                starts_at = ?, ends_at = ?, updated_at = ?
          WHERE offer_id = ?`,
        offer.name, offer.coinsAmount, offer.vipDays, offer.priceCents, offer.priority, ...updateFrequency.values,
        offer.startsAt, offer.endsAt, nowIso, offerId,
      )
      appendEvent('banner_offer', offerId, 'updated', actor, {
        name: offer.name, coins: offer.coinsAmount, vipDays: offer.vipDays, priceCents: offer.priceCents,
      }, nowIso)
      return { ok: true, value: mustOffer(offerId) }
    })
  }

  function setBannerOfferImage(offerId: string, image: ProcessedImageInput | null, actor: PromotionActor): StoreResult<BannerOfferSnapshot> {
    const result = setImageGeneric(OFFER_SPEC, offerId, image, actor)
    return result.ok ? { ok: true, value: mustOffer(offerId) } : result
  }

  function activateBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot> {
    return transaction<BannerOfferSnapshot>(() => {
      const nowIso = nowFn().toISOString()
      advanceModule(OFFER_SPEC, nowIso)
      const row = selectOfferRow(offerId)
      if (row === undefined) return NOT_FOUND()
      if (row.status !== 'draft') {
        return fail('invalid_state', 'Активират се само чернови. Приключилите оферти не се активират повторно — дублирайте ги.')
      }
      if (row.image_id === null) {
        return fail('image_required', 'Банерът няма изображение — качете го преди активиране.')
      }
      if (row.ends_at !== null && row.ends_at <= nowIso) {
        return fail('invalid_input', 'Крайната дата вече е минала.')
      }
      const errors: string[] = []
      if (row.coins_amount === 0 && row.vip_days === 0) errors.push('Офертата няма съдържание.')
      if (row.price_cents < SHOP_MIN_SALE_PRICE_CENTS) errors.push(`Цената е под минималната (${SHOP_MIN_SALE_PRICE_CENTS} цента).`)
      if (errors.length > 0) return fail('validation_failed', 'Офертата не е валидна.', errors)

      const startsNow = row.starts_at === null || row.starts_at <= nowIso
      if (startsNow) {
        run(`UPDATE shop_banner_offers SET status = 'active', started_at = ?, updated_at = ? WHERE offer_id = ?`, nowIso, nowIso, offerId)
      } else {
        run(`UPDATE shop_banner_offers SET status = 'scheduled', updated_at = ? WHERE offer_id = ?`, nowIso, offerId)
      }
      appendEvent('banner_offer', offerId, 'activated', actor, {
        mode: startsNow ? 'immediate' : 'scheduled', startsAt: row.starts_at, endsAt: row.ends_at,
      }, nowIso)
      return { ok: true, value: mustOffer(offerId) }
    })
  }

  function unscheduleBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot> {
    const result = unscheduleGeneric(OFFER_SPEC, offerId, actor)
    return result.ok ? { ok: true, value: mustOffer(offerId) } : result
  }

  function stopBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot> {
    return transaction<BannerOfferSnapshot>(() => {
      const nowIso = nowFn().toISOString()
      finishExpiredModule(OFFER_SPEC, nowIso)
      const row = lockRow(OFFER_SPEC, offerId)
      if (row === undefined) return NOT_FOUND()
      if (row.status !== 'active') {
        return fail('invalid_state', 'Прекратява се само активна оферта (насрочена се връща в чернова).')
      }
      run(`UPDATE shop_banner_offers SET status = 'stopped', finished_at = ?, updated_at = ? WHERE offer_id = ?`, nowIso, nowIso, offerId)
      appendEvent('banner_offer', offerId, 'stopped', actor, null, nowIso)
      return { ok: true, value: mustOffer(offerId) }
    })
  }

  function pauseBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot> {
    return transaction<BannerOfferSnapshot>(() => {
      const nowIso = nowFn().toISOString()
      finishExpiredModule(OFFER_SPEC, nowIso)
      const row = selectOfferRow(offerId)
      if (row === undefined) return NOT_FOUND()
      if (row.status !== 'active') {
        return fail('invalid_state', 'На пауза може да се постави само активна оферта.')
      }
      if (row.paused_at !== null) {
        return fail('invalid_state', 'Офертата вече е на пауза.')
      }
      run(`UPDATE shop_banner_offers SET paused_at = ?, updated_at = ? WHERE offer_id = ? AND status = 'active' AND paused_at IS NULL`, nowIso, nowIso, offerId)
      appendEvent('banner_offer', offerId, 'paused', actor, null, nowIso)
      return { ok: true, value: mustOffer(offerId) }
    })
  }

  function updateBannerOfferFrequency(offerId: string, frequencyRaw: unknown, actor: PromotionActor): StoreResult<BannerOfferSnapshot> {
    if (typeof frequencyRaw !== 'string' || !(BANNER_FREQUENCIES as readonly string[]).includes(frequencyRaw)) {
      return fail('invalid_input', 'Невалидна честота на показване.')
    }
    const next = frequencyRaw as BannerFrequency
    if (next === 'session_hourly' && !hasRepeatOnSession) return SESSION_HOURLY_NEEDS_MIGRATION()
    return transaction<BannerOfferSnapshot>(() => {
      const nowIso = nowFn().toISOString()
      // Изтекла активна оферта се приключва (както при всяко друго достъпване) и вече е заключена.
      finishExpiredModule(OFFER_SPEC, nowIso)
      const row = selectOfferRow(offerId)
      if (row === undefined) return NOT_FOUND()
      if (row.status === 'draft') {
        return fail('invalid_state', 'Черновата се редактира с пълния редактор (Редактирай → Запази).')
      }
      if (row.status !== 'scheduled' && row.status !== 'active') {
        return fail('locked', 'Честотата на приключила или прекратена оферта не може да се променя.')
      }
      const previous = decodeFrequency(row.frequency, row.repeat_minutes, row.repeat_on_session)
      if (previous === next) {
        return fail('invalid_input', 'Офертата вече е с тази честота.')
      }
      const updateParts = frequencySetParts(next)
      // САМО честота (+ updated_at): last_shown_at, статус, пауза, покупки и приходи не се докосват.
      run(
        `UPDATE shop_banner_offers SET ${updateParts.set}, updated_at = ? WHERE offer_id = ? AND status IN ('scheduled', 'active')`,
        ...updateParts.values, nowIso, offerId,
      )
      appendEvent('banner_offer', offerId, 'frequency_changed', actor, {
        name: row.name,
        from: previous,
        to: next,
        status: row.status,
        paused: row.status === 'active' && row.paused_at !== null,
      }, nowIso)
      return { ok: true, value: mustOffer(offerId) }
    })
  }

  function resumeBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot> {
    return transaction<BannerOfferSnapshot>(() => {
      const nowIso = nowFn().toISOString()
      // Изтекъл краен срок → приключва се (както при всяко друго достъпване) и вече не може да се продължи.
      finishExpiredModule(OFFER_SPEC, nowIso)
      const row = selectOfferRow(offerId)
      if (row === undefined) return NOT_FOUND()
      if (row.status === 'finished' && row.ends_at !== null && row.ends_at <= nowIso) {
        return fail('invalid_state', 'Крайният срок на офертата е изтекъл — не може да се продължи.')
      }
      if (row.status !== 'active' || row.paused_at === null) {
        return fail('invalid_state', 'Продължава се само оферта, която е на пауза.')
      }
      if (row.ends_at !== null && row.ends_at <= nowIso) {
        return fail('invalid_state', 'Крайният срок на офертата е изтекъл — не може да се продължи.')
      }
      run(`UPDATE shop_banner_offers SET paused_at = NULL, updated_at = ? WHERE offer_id = ? AND status = 'active' AND paused_at IS NOT NULL`, nowIso, offerId)
      appendEvent('banner_offer', offerId, 'resumed', actor, { pausedAt: row.paused_at }, nowIso)
      return { ok: true, value: mustOffer(offerId) }
    })
  }

  function duplicateBannerOffer(offerId: string, actor: PromotionActor): StoreResult<BannerOfferSnapshot> {
    return transaction<BannerOfferSnapshot>(() => {
      const source = selectOfferRow(offerId)
      if (source === undefined) return NOT_FOUND()
      const nowIso = nowFn().toISOString()
      const newId = randomUUID()
      const dupFrequency = hasRepeatOnSession
        ? { columns: 'frequency, repeat_minutes, repeat_on_session', marks: '?, ?, ?', values: [source.frequency, source.repeat_minutes, source.repeat_on_session ?? null] }
        : { columns: 'frequency, repeat_minutes', marks: '?, ?', values: [source.frequency, source.repeat_minutes] }
      run(
        `INSERT INTO shop_banner_offers
           (offer_id, name, status, coins_amount, vip_days, price_cents, currency, priority, ${dupFrequency.columns},
            starts_at, ends_at, duplicated_from_id, created_by_profile_id, created_at, updated_at)
         VALUES (?, ?, 'draft', ?, ?, ?, 'EUR', ?, ${dupFrequency.marks}, NULL, NULL, ?, ?, ?, ?)`,
        newId, truncateName(source.name, ' (копие)'), source.coins_amount, source.vip_days, source.price_cents,
        source.priority, ...dupFrequency.values, offerId, actor.type === 'admin' ? actor.profileId : null, nowIso, nowIso,
      )
      if (source.image_id !== null) {
        const copiedImageId = copyImage(source.image_id, nowIso)
        if (copiedImageId !== null) {
          run('UPDATE shop_banner_offers SET image_id = ? WHERE offer_id = ?', copiedImageId, newId)
        }
      }
      appendEvent('banner_offer', newId, 'duplicated', actor, { fromId: offerId }, nowIso)
      return { ok: true, value: mustOffer(newId) }
    })
  }

  function deleteBannerOffer(offerId: string, actor: PromotionActor): StoreResult<{ offerId: string }> {
    const result = deleteGeneric(OFFER_SPEC, offerId, actor)
    return result.ok ? { ok: true, value: { offerId } } : result
  }

  function archiveBannerOffer(offerId: string, archived: boolean, actor: PromotionActor): StoreResult<BannerOfferSnapshot> {
    const result = archiveGeneric(OFFER_SPEC, offerId, archived, actor)
    return result.ok ? { ok: true, value: mustOffer(offerId) } : result
  }

  function listBannerOffers(options: { includeArchived?: boolean } = {}): BannerOfferSnapshot[] {
    const rows = all<OfferRow>(
      `SELECT * FROM shop_banner_offers ${options.includeArchived === true ? '' : 'WHERE archived_at IS NULL'}
        ORDER BY created_at DESC, offer_id`,
    )
    return rows.map(toOfferSnapshot)
  }

  // ─── Публично състояние ───

  function loadPublicState(): PublicPromotionState {
    advanceDueTransitions()
    const discountRow = get<DiscountRow>(`SELECT * FROM shop_discount_campaigns WHERE status = 'active' LIMIT 1`)
    const offerRows = all<OfferRow>(
      `SELECT * FROM shop_banner_offers WHERE status = 'active' AND paused_at IS NULL ORDER BY priority, created_at, offer_id`,
    )
    return {
      discount: discountRow === undefined ? null : toDiscountSnapshot(discountRow),
      // Една заявка при зареждане на кеша (не при всеки достъп).
      discountReferences: discountRow === undefined ? [] : listReferencePrices(discountRow.campaign_id),
      offers: offerRows.map(toOfferSnapshot),
    }
  }

  function getNextBoundaryIso(): string | null {
    const row = get<{ boundary: string | null }>(
      `SELECT MIN(boundary) AS boundary FROM (
         SELECT MIN(starts_at) AS boundary FROM shop_discount_campaigns WHERE status = 'scheduled' AND starts_at IS NOT NULL
         UNION ALL SELECT MIN(ends_at) FROM shop_discount_campaigns WHERE status = 'active' AND ends_at IS NOT NULL
         UNION ALL SELECT MIN(starts_at) FROM shop_banner_offers WHERE status = 'scheduled' AND starts_at IS NOT NULL
         UNION ALL SELECT MIN(ends_at) FROM shop_banner_offers WHERE status = 'active' AND ends_at IS NOT NULL
       )`,
    )
    return row?.boundary ?? null
  }

  // ─── Честота ───

  function getLastShownAt(profileId: string, offerIds: readonly string[]): Map<string, string> {
    const result = new Map<string, string>()
    if (offerIds.length === 0) return result
    const placeholders = offerIds.map(() => '?').join(', ')
    const rows = all<{ offer_id: string; last_shown_at: string }>(
      `SELECT offer_id, last_shown_at FROM shop_banner_offer_frequency
        WHERE profile_id = ? AND offer_id IN (${placeholders})`,
      profileId, ...offerIds,
    )
    for (const row of rows) result.set(row.offer_id, row.last_shown_at)
    return result
  }

  function recordShown(profileId: string, offerId: string): void {
    run(
      `INSERT INTO shop_banner_offer_frequency (profile_id, offer_id, last_shown_at) VALUES (?, ?, ?)
       ON CONFLICT(profile_id, offer_id) DO UPDATE SET last_shown_at = excluded.last_shown_at`,
      profileId, offerId, nowFn().toISOString(),
    )
  }

  // ─── Журнал / история / статистика ───

  function listEvents(options: { subjectType?: PromotionSubjectType; subjectId?: string; limit?: number } = {}): PromotionEventRow[] {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), MAX_EVENTS_LIMIT)
    const conditions: string[] = []
    const params: SqlInput[] = []
    if (options.subjectType !== undefined) {
      conditions.push('subject_type = ?')
      params.push(options.subjectType)
    }
    if (options.subjectId !== undefined) {
      conditions.push('subject_id = ?')
      params.push(options.subjectId)
    }
    const rows = all<{
      event_id: number
      subject_type: PromotionSubjectType
      subject_id: string
      event_type: string
      actor_type: 'admin' | 'system'
      actor_profile_id: string | null
      actor_display_name: string | null
      payload_json: string | null
      created_at: string
    }>(
      `SELECT * FROM shop_promotion_events ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
        ORDER BY event_id DESC LIMIT ${limit}`,
      ...params,
    )
    return rows.map((row) => {
      let payload: unknown = null
      if (row.payload_json !== null) {
        try {
          payload = JSON.parse(row.payload_json)
        } catch {
          payload = null
        }
      }
      return {
        eventId: row.event_id,
        subjectType: row.subject_type,
        subjectId: row.subject_id,
        eventType: row.event_type,
        actorType: row.actor_type,
        actorProfileId: row.actor_profile_id,
        actorDisplayName: row.actor_display_name,
        payload,
        createdAt: row.created_at,
      }
    })
  }

  type HistoryDbRow = {
    history_id: number
    category: ShopCategory
    product_id: string
    event_kind: PriceHistoryRow['eventKind']
    regular_price_cents: number
    sale_price_cents: number | null
    currency: string
    content_json: string
    is_available: number
    promotion_id: string | null
    recorded_at: string
  }

  function toHistoryRow(row: HistoryDbRow): PriceHistoryRow {
    let content: PriceHistoryRow['content'] = { title: '', coins: 0, vipDays: 0 }
    try {
      content = JSON.parse(row.content_json) as PriceHistoryRow['content']
    } catch {
      // оставяме празното съдържание — редът се връща с цената
    }
    return {
      historyId: row.history_id,
      category: row.category,
      productId: row.product_id,
      eventKind: row.event_kind,
      regularPriceCents: row.regular_price_cents,
      salePriceCents: row.sale_price_cents,
      currency: row.currency,
      content,
      isAvailable: row.is_available === 1,
      promotionId: row.promotion_id,
      recordedAt: row.recorded_at,
    }
  }

  function listPriceHistory(category: ShopCategory, productId: string, limit = 100): PriceHistoryRow[] {
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 500)
    return all<HistoryDbRow>(
      `SELECT * FROM shop_price_history WHERE category = ? AND product_id = ?
        ORDER BY history_id DESC LIMIT ${safeLimit}`,
      category, productId,
    ).map(toHistoryRow)
  }

  function getPriceHistoryStartedAt(): string | null {
    return get<{ started: string | null }>('SELECT MIN(recorded_at) AS started FROM shop_price_history')?.started ?? null
  }

  /**
   * Най-ниската ефективна цена в последните N дни (по подразбиране 30) по
   * записаната история. История преди първия запис НЕ съществува и не се
   * измисля: при по-къс период coverage е 'partial'.
   */
  function getLowestPriceInWindow(category: ShopCategory, productId: string, windowDays = 30): LowestPriceWindow {
    const evaluated = evaluateLowestPrice(category, productId, nowFn().toISOString(), windowDays)
    return {
      lowestPriceCents: evaluated.lowestPriceCents,
      coverage: evaluated.coverage,
      confirmed: evaluated.confirmed,
      historyStartedAt: evaluated.historyStartedAt,
    }
  }

  function contentKeyOf(row: HistoryDbRow): string {
    // Цената е сравнима само за същия продукт: жълтици, VIP дни и валута.
    try {
      const content = JSON.parse(row.content_json) as { coins?: unknown; vipDays?: unknown }
      return `${String(content.coins)}|${String(content.vipDays)}|${row.currency.toUpperCase()}`
    } catch {
      return `unreadable|${row.history_id}`
    }
  }

  /**
   * Край на ИСТОРИЧЕСКИЯ временен бонус (Черен петък 2026: повече жълтици на същата цена). Не е промяна
   * на цената и не прави прозореца непотвърден САМО когато едновременно: предходният ред носи
   * temporaryBonus.id = HISTORICAL_BONUS_ID (записва се само от миграцията с доказателство); и двата
   * реда са regular_change в историческия период; цената и валутата са същите; жълтиците НЕ се
   * увеличават; VIP дните са същите. Всяка друга промяна на съдържанието (бъдещи редакции, друг бонус,
   * увеличение) остава блокираща.
   */
  function isHistoricalBonusEnd(previous: HistoryDbRow | null, row: HistoryDbRow): boolean {
    if (previous === null) return false
    if (previous.event_kind !== 'regular_change' || row.event_kind !== 'regular_change') return false
    if (previous.recorded_at < HISTORICAL_BONUS_START_AFTER || row.recorded_at > HISTORICAL_BONUS_END_BEFORE) return false
    if (previous.regular_price_cents !== row.regular_price_cents || previous.currency.toUpperCase() !== row.currency.toUpperCase()) return false
    try {
      const before = JSON.parse(previous.content_json) as { coins?: number; vipDays?: number; temporaryBonus?: { id?: unknown } }
      const after = JSON.parse(row.content_json) as { coins?: number; vipDays?: number }
      return before.temporaryBonus?.id === HISTORICAL_BONUS_ID
        && Number(after.coins) <= Number(before.coins)
        && Number(after.vipDays) === Number(before.vipDays)
    } catch {
      return false
    }
  }

  type AttestationDbRow = { regular_price_cents: number; currency: string; coins: number; vip_days: number }

  /**
   * АТЕСТИРАНА начална стойност (не запис на промяна): собственикът потвърждава, че продуктът е държал
   * това състояние от attested_since. Ползва се САМО като начално състояние, когато историята няма запис
   * на/преди началото на прозореца, атестираната дата е на/преди него и атестираното състояние СЪВПАДА с
   * първия записан ред (цена, валута, съдържание). Иначе се игнорира.
   */
  function findApplicableAttestation(
    category: ShopCategory,
    productId: string,
    windowStartIso: string,
    first: HistoryDbRow | undefined,
  ): AttestationDbRow | null {
    if (first === undefined) return null
    const attestation = get<AttestationDbRow>(
      `SELECT regular_price_cents, currency, coins, vip_days FROM shop_price_attestations
        WHERE category = ? AND product_id = ? AND attested_since <= ? ORDER BY attested_since LIMIT 1`,
      category, productId, windowStartIso,
    )
    if (attestation === undefined) return null
    if (attestation.regular_price_cents !== first.regular_price_cents || attestation.currency.toUpperCase() !== first.currency.toUpperCase()) return null
    if (contentKeyOf(first) !== `${attestation.coins}|${attestation.vip_days}|${attestation.currency.toUpperCase()}`) return null
    return attestation
  }

  /**
   * Най-ниската ефективна цена в [asOf − windowDays, asOf] по записаната история.
   * Предишните промоции участват (ефективна цена = продажна, когато има такава).
   * Потвърдена е САМО при пълно покритие и без аномалия: редовна цена, сменена
   * по време на промоция, или промяна на съдържанието/валутата в прозореца
   * (цената вече не е за същия продукт). Историята не се измисля.
   */
  function evaluateLowestPrice(
    category: ShopCategory,
    productId: string,
    asOfIso: string,
    windowDays: number,
  ): LowestPriceWindow & { reason: ReferencePriceReason | null; windowStart: string } {
    const windowStartIso = new Date(Date.parse(asOfIso) - windowDays * 86_400_000).toISOString()
    const rows = all<HistoryDbRow>(
      `SELECT * FROM shop_price_history WHERE category = ? AND product_id = ? AND recorded_at <= ?
        ORDER BY recorded_at, history_id`,
      category, productId, asOfIso,
    )
    const historyStartedAt = getPriceHistoryStartedAt()
    if (rows.length === 0) {
      return { lowestPriceCents: null, coverage: 'none', confirmed: false, historyStartedAt, reason: 'no_history', windowStart: windowStartIso }
    }

    let regular: number | null = null
    let sale: number | null = null
    let lowest: number | null = null
    let contentKey: string | null = null
    const consider = (): void => {
      if (regular === null) return
      const effective = sale ?? regular
      if (lowest === null || effective < lowest) lowest = effective
    }
    // Редовна цена, сменена докато продуктът е на промоция, е недостоверна за
    // изчислението (каталогът я заключва, така че това е аномалия): не се
    // представя като потвърдена.
    let anomaly = false
    let contentChanged = false
    // Смяната на съдържанието се отчита само ВЪТРЕ в прозореца: състоянието към
    // началото му е базата за сравнение.
    let inWindow = false
    let previousRow: HistoryDbRow | null = null
    const apply = (row: HistoryDbRow): void => {
      if (row.event_kind === 'regular_change' && sale !== null) anomaly = true
      regular = row.regular_price_cents
      if (row.event_kind === 'promotion_start') sale = row.sale_price_cents
      else if (row.event_kind === 'promotion_end') sale = null
      const key = contentKeyOf(row)
      if (inWindow && contentKey !== null && key !== contentKey && !isHistoricalBonusEnd(previousRow, row)) contentChanged = true
      contentKey = key
      previousRow = row
    }

    let coverage: 'full' | 'partial' = 'partial'
    let index = 0
    while (index < rows.length && (rows[index] as HistoryDbRow).recorded_at <= windowStartIso) {
      apply(rows[index] as HistoryDbRow)
      coverage = 'full'
      index += 1
    }
    if (coverage !== 'full') {
      const attestation = findApplicableAttestation(category, productId, windowStartIso, rows[0])
      if (attestation !== null) {
        regular = attestation.regular_price_cents
        contentKey = `${attestation.coins}|${attestation.vip_days}|${attestation.currency.toUpperCase()}`
        coverage = 'full'
      }
    }
    inWindow = true
    consider()
    for (; index < rows.length; index += 1) {
      apply(rows[index] as HistoryDbRow)
      consider()
    }

    let reason: ReferencePriceReason | null = null
    if (coverage !== 'full') reason = 'partial_history'
    else if (anomaly) reason = 'price_change_during_promotion'
    else if (contentChanged) reason = 'content_changed'
    return {
      lowestPriceCents: lowest,
      coverage,
      confirmed: reason === null,
      historyStartedAt,
      reason,
      windowStart: windowStartIso,
    }
  }

  function computeReferencePrice(category: ShopCategory, productId: string, asOfIso: string): ReferencePrice {
    const evaluated = evaluateLowestPrice(category, productId, asOfIso, 30)
    return {
      category,
      productId,
      referencePriceCents: evaluated.lowestPriceCents !== null && evaluated.lowestPriceCents > 0 ? evaluated.lowestPriceCents : null,
      confirmed: evaluated.confirmed && evaluated.lowestPriceCents !== null && evaluated.lowestPriceCents > 0,
      coverage: evaluated.coverage,
      reason: evaluated.reason,
      windowStart: evaluated.windowStart,
      windowEnd: asOfIso,
      computedAt: nowFn().toISOString(),
    }
  }

  type ReferenceDbRow = {
    category: ShopCategory
    product_id: string
    reference_price_cents: number | null
    confirmed: number
    coverage: 'full' | 'partial' | 'none'
    reason: ReferencePriceReason | null
    window_start: string
    window_end: string
    computed_at: string
  }

  function listReferencePrices(campaignId: string): ReferencePrice[] {
    return all<ReferenceDbRow>(
      `SELECT category, product_id, reference_price_cents, confirmed, coverage, reason, window_start, window_end, computed_at
         FROM shop_discount_reference_prices WHERE campaign_id = ? ORDER BY category, product_id`,
      campaignId,
    ).map((row) => ({
      category: row.category,
      productId: row.product_id,
      referencePriceCents: row.reference_price_cents,
      confirmed: row.confirmed === 1,
      coverage: row.coverage,
      reason: row.reason,
      windowStart: row.window_start,
      windowEnd: row.window_end,
      computedAt: row.computed_at,
    }))
  }

  function getDiscountStats(): Map<string, PromotionStats> {
    const rows = all<{ promotion_id: string; purchases: number; revenue: number }>(
      `SELECT promotion_id, COUNT(*) AS purchases, COALESCE(SUM(price_cents), 0) AS revenue FROM (
         SELECT promotion_id, price_cents FROM coin_purchase_ledger WHERE promotion_id IS NOT NULL AND status = 'paid'
         UNION ALL
         SELECT promotion_id, price_cents_snapshot FROM vip_purchase_ledger WHERE promotion_id IS NOT NULL AND status = 'paid'
         UNION ALL
         SELECT promotion_id, price_cents FROM bundle_purchase_ledger WHERE promotion_id IS NOT NULL AND status = 'paid'
       ) GROUP BY promotion_id`,
    )
    return new Map(rows.map((row) => [row.promotion_id, { purchasesCount: Number(row.purchases), revenueCents: Number(row.revenue) }]))
  }

  function getOfferStats(): Map<string, PromotionStats> {
    const rows = all<{ offer_id: string; purchases: number; revenue: number }>(
      `SELECT offer_id, COUNT(*) AS purchases, COALESCE(SUM(price_cents), 0) AS revenue
         FROM shop_offer_purchase_ledger WHERE status = 'paid' GROUP BY offer_id`,
    )
    return new Map(rows.map((row) => [row.offer_id, { purchasesCount: Number(row.purchases), revenueCents: Number(row.revenue) }]))
  }

  function close(): void {
    statementCache.clear()
    database.close()
  }

  return {
    createDiscountCampaign,
    updateDiscountCampaign,
    setDiscountCampaignImage,
    activateDiscountCampaign,
    unscheduleDiscountCampaign,
    stopDiscountCampaign,
    duplicateDiscountCampaign,
    deleteDiscountCampaign,
    archiveDiscountCampaign,
    getDiscountCampaign,
    listDiscountCampaigns,
    createBannerOffer,
    updateBannerOffer,
    setBannerOfferImage,
    activateBannerOffer,
    unscheduleBannerOffer,
    stopBannerOffer,
    pauseBannerOffer,
    updateBannerOfferFrequency,
    resumeBannerOffer,
    duplicateBannerOffer,
    deleteBannerOffer,
    archiveBannerOffer,
    getBannerOffer,
    listBannerOffers,
    advanceDueTransitions,
    finishExpiredActive,
    getNextActiveEndIso,
    loadPublicState,
    getNextBoundaryIso,
    getImage,
    getLastShownAt,
    recordShown,
    listEvents,
    listPriceHistory,
    getLowestPriceInWindow,
    computeReferencePrice,
    listReferencePrices,
    getPriceHistoryStartedAt,
    getDiscountStats,
    getOfferStats,
    close,
  }
}

export type { ProductDiscountRule }

import { classifyFailedAttach, type GuardedAttachResult } from '../shop/guardedCheckoutAttach.js'
import { randomUUID } from 'node:crypto'
import type { PurchaseFulfillmentFailure } from '../db/purchaseFulfillmentFailure.js'
import { isTransientDatabaseError } from '../db/classifyFulfillmentError.js'
import { dbDateToUtc } from '../db/dbDate.js'
import { addCalendarInterval, type VipInterval } from '../db/vipStore.js'
import { buildPeriodWhereClause, type AdminPaymentPeriod } from '../db/sofiaDayBounds.js'
import type {
  AdminPaymentDetailRow,
  AdminPaymentListRow,
  AdminPaymentStats,
  PaymentMethodSnapshot,
  PaymentPeriodStats,
} from '../db/coinPurchaseStore.js'
import type { PriceChangedFailure } from './purchasePricing.js'

// Покупки на банер оферти („Празнични оферти“, Етап 2) — таблица
// shop_offer_purchase_ledger. Огледало на bundlePurchaseStore (coins + VIP дни
// в ЕДНА транзакция), но без подаръци: наградата винаги е за купувача.
//
// Гаранции:
//   * Цената и съдържанието са immutable snapshot, записан при createPendingPurchase;
//     клиентът не подава нищо освен идентификатор на офертата и потвърдената цена.
//   * Най-много ЕДНА неприключена (pending, непоказана-скрита) покупка на
//     (профил, оферта) — уникален индекс; конкурентни/двойни заявки получават
//     същия ред. След платена покупка нова покупка на същата оферта е позволена.
//   * Кредитирането (CAS pending→paid + портфейл + VIP grant + VIP статус) е в
//     ЕДНА транзакция; повторен/конкурентен webhook не кредитира втори път.
//   * BEGIN IMMEDIATE транзакциите са къси и никога не обхващат мрежова заявка.

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

export type ShopOfferPurchaseStatus = 'pending' | 'paid' | 'canceled' | 'failed'

/** Условията на офертата, които сървърът таксува (идват само от service-а). */
export type ShopOfferTerms = {
  offerId: string
  name: string
  coinsAmount: number
  vipDays: number
  priceCents: number
  currency: string
}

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

export type FulfillPaidShopOfferParams = {
  checkoutSessionId: string
  /** metadata.purchaseId — само pointer; сумата/съдържанието идват от ledger реда. */
  purchaseId: string
  stripePaymentStatus: string
  stripeCurrency: string
  stripeAmountTotalCents: number
  /**
   * metadata.profileId от подписаното събитие. Нужно САМО за присъединяване на
   * осиротяла сесия (ред без сесия): трябва да съвпада с купувача на реда.
   */
  metadataProfileId?: string
}

export type FulfillPaidShopOfferResult =
  | {
      ok: true
      purchase: ShopOfferPurchaseSnapshot
      payerProfileId: string
      alreadyCredited: boolean
      /** Нова дата на VIP-а; празно, когато офертата е само с жълтици или alreadyCredited без статус. */
      newActiveUntil: string
    }
  | PurchaseFulfillmentFailure

export type CreatePendingOfferPurchaseResult =
  | { ok: true; purchase: ShopOfferPurchaseSnapshot }
  | { ok: false; message: string }
  | PriceChangedFailure

export type ShopOfferPurchaseStore = {
  listProfilePurchases: (profileId: string) => ShopOfferPurchaseSnapshot[]
  /**
   * expectedPriceCents е ЗАДЪЛЖИТЕЛНО (нов endpoint, няма стари клиенти):
   * липсваща или различна стойност → price_changed, без запис.
   */
  createPendingPurchase: (
    profileId: string,
    offer: ShopOfferTerms,
    expectedPriceCents: number | null | undefined,
  ) => CreatePendingOfferPurchaseResult
  getPurchaseById: (purchaseId: string) => ShopOfferPurchaseSnapshot | null
  /**
   * true САМО ако снимката на pending реда съвпада с текущите условия на
   * офертата (null = офертата вече не се продава).
   */
  isPurchaseOfferCurrent: (purchaseId: string, currentOffer: ShopOfferTerms | null) => boolean
  retirePendingPurchase: (purchaseId: string) => boolean
  attachCheckoutSession: (purchaseId: string, checkoutSessionId: string) => ShopOfferPurchaseSnapshot | null
  /** Хендлърите: CAS запис на нова сесия (виж shop/guardedCheckoutAttach.ts). */
  attachCheckoutSessionGuarded: (
    purchaseId: string,
    checkoutSessionId: string,
    expectedPreviousSessionId: string | null,
  ) => GuardedAttachResult<ShopOfferPurchaseSnapshot>
  findByCheckoutSessionId: (checkoutSessionId: string) => ShopOfferPurchaseSnapshot | null
  findProfilePurchaseByCheckoutSessionId: (profileId: string, checkoutSessionId: string) => ShopOfferPurchaseSnapshot | null
  markPurchaseCanceledByCheckoutSessionId: (checkoutSessionId: string) => void
  markPurchaseFailedByCheckoutSessionId: (checkoutSessionId: string) => void
  fulfillPaidPurchase: (params: FulfillPaidShopOfferParams) => FulfillPaidShopOfferResult
  needsPaymentMethodSnapshot: (purchaseId: string) => boolean
  updatePaymentMethodSnapshot: (purchaseId: string, snapshot: PaymentMethodSnapshot) => void
  getAdminPaymentStats: (now?: Date) => AdminPaymentStats
  getAdminPaymentListByPeriod: (params: { period: AdminPaymentPeriod; now?: Date }) => AdminPaymentListRow[]
  getAdminPaymentDetail: (purchaseId: string) => AdminPaymentDetailRow | null
  close: () => void
}

type OfferPurchaseRow = {
  purchase_id: string
  offer_id: string
  offer_name_snapshot: string
  yellow_coins_amount: number
  vip_days_snapshot: number
  price_cents: number
  currency: string
  provider: string
  provider_checkout_session_id: string | null
  status: ShopOfferPurchaseStatus
  credited_at: string | null
  vip_grant_id: string | null
  hidden_at: string | null
  created_at: string
  updated_at: string
}

type OfferPurchaseInternalRow = OfferPurchaseRow & {
  /** NULL само след hard-delete на купувача (FK ON DELETE SET NULL) — тогава не се кредитира. */
  profile_id: string | null
}

type VipStatusRow = { active_until: string }

const SELECT_COLUMNS = `
  purchase_id,
  offer_id,
  offer_name_snapshot,
  yellow_coins_amount,
  vip_days_snapshot,
  price_cents,
  currency,
  provider,
  provider_checkout_session_id,
  status,
  credited_at,
  vip_grant_id,
  hidden_at,
  created_at,
  updated_at
`

function rowToSnapshot(row: OfferPurchaseRow): ShopOfferPurchaseSnapshot {
  return {
    purchaseId: row.purchase_id,
    offerId: row.offer_id,
    offerName: row.offer_name_snapshot,
    yellowCoinsAmount: row.yellow_coins_amount,
    vipDays: row.vip_days_snapshot,
    priceCents: row.price_cents,
    currency: row.currency,
    provider: row.provider,
    providerCheckoutSessionId: row.provider_checkout_session_id,
    status: row.status,
    creditedAt: row.credited_at,
    vipGrantId: row.vip_grant_id,
    hiddenAt: row.hidden_at ?? null,
    createdAt: dbDateToUtc(row.created_at),
    updatedAt: dbDateToUtc(row.updated_at),
  }
}

function isSnapshotCurrent(row: OfferPurchaseRow, offer: ShopOfferTerms): boolean {
  return (
    row.offer_id === offer.offerId
    && row.offer_name_snapshot === offer.name
    && row.yellow_coins_amount === offer.coinsAmount
    && row.vip_days_snapshot === offer.vipDays
    && row.price_cents === offer.priceCents
    && row.currency.toUpperCase() === offer.currency.toUpperCase()
  )
}

function failureContext(row: OfferPurchaseInternalRow): Pick<PurchaseFulfillmentFailure, 'purchaseId' | 'payerProfileId' | 'expectedAmountCents' | 'expectedCurrency'> {
  return {
    purchaseId: row.purchase_id,
    payerProfileId: row.profile_id,
    expectedAmountCents: row.price_cents,
    expectedCurrency: row.currency,
  }
}

function normalizeId(value: string): string {
  return value.trim().slice(0, 96)
}

function toSqliteDateTimeString(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ')
}

export async function createShopOfferPurchaseStore(databaseFilePath: string): Promise<ShopOfferPurchaseStore> {
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })

  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA busy_timeout = 5000;')
  database.exec('PRAGMA journal_mode = WAL;')

  const selectProfilePurchasesStatement = database.prepare(`
    SELECT ${SELECT_COLUMNS}
    FROM shop_offer_purchase_ledger
    WHERE profile_id = ?
      AND hidden_at IS NULL
    ORDER BY created_at DESC
    LIMIT 30;
  `)

  const selectPendingPurchaseStatement = database.prepare(`
    SELECT ${SELECT_COLUMNS}
    FROM shop_offer_purchase_ledger
    WHERE profile_id = ?
      AND offer_id = ?
      AND status = 'pending'
      AND hidden_at IS NULL
    ORDER BY created_at DESC
    LIMIT 1;
  `)

  const insertPendingPurchaseStatement = database.prepare(`
    INSERT INTO shop_offer_purchase_ledger (
      purchase_id,
      profile_id,
      offer_id,
      offer_name_snapshot,
      yellow_coins_amount,
      vip_days_snapshot,
      price_cents,
      currency,
      provider,
      status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'stripe', 'pending');
  `)

  const selectPurchaseStatement = database.prepare(`
    SELECT ${SELECT_COLUMNS}
    FROM shop_offer_purchase_ledger
    WHERE purchase_id = ?
    LIMIT 1;
  `)

  const selectPurchaseWithProfileStatement = database.prepare(`
    SELECT profile_id, ${SELECT_COLUMNS}
    FROM shop_offer_purchase_ledger
    WHERE purchase_id = ?
    LIMIT 1;
  `)

  const selectPurchaseBySessionStatement = database.prepare(`
    SELECT ${SELECT_COLUMNS}
    FROM shop_offer_purchase_ledger
    WHERE provider_checkout_session_id = ?
    LIMIT 1;
  `)

  const selectPurchaseBySessionWithProfileStatement = database.prepare(`
    SELECT profile_id, ${SELECT_COLUMNS}
    FROM shop_offer_purchase_ledger
    WHERE provider_checkout_session_id = ?
    LIMIT 1;
  `)

  // CAS за хендлърите: нова сесия се записва само върху pending, НЕскрит ред, чиято
  // сесия е очакваната предишна (или вече е точно тази). Виж shop/guardedCheckoutAttach.ts.
  const attachCheckoutSessionGuardedStatement = database.prepare(`
    UPDATE shop_offer_purchase_ledger
    SET provider_checkout_session_id = ?1, updated_at = CURRENT_TIMESTAMP
    WHERE purchase_id = ?2
      AND status = 'pending'
      AND hidden_at IS NULL
      AND (provider_checkout_session_id IS ?3 OR provider_checkout_session_id = ?1);
  `)

  const attachCheckoutSessionStatement = database.prepare(`
    UPDATE shop_offer_purchase_ledger
    SET provider_checkout_session_id = ?, updated_at = CURRENT_TIMESTAMP
    WHERE purchase_id = ?
      AND status = 'pending';
  `)

  // Прекъсване между създаване на Stripe сесията и записа на id-то й: редът
  // остава pending без сесия. Закачането „само ако няма сесия“ позволява на
  // webhook-а да присъедини ТОЧНО тази сесия (идентичност: подписано събитие +
  // metadata.purchaseId + съвпадение на сума/валута по-късно), без никога да
  // презапише вече закачена друга сесия.
  // Присъединяването е валидирано (сума, валута, купувач) преди този UPDATE; сумата
  // и валутата са повторени и в условието, за да е цялата проверка атомарна.
  const attachCheckoutSessionIfUnsetStatement = database.prepare(`
    UPDATE shop_offer_purchase_ledger
    SET provider_checkout_session_id = ?, updated_at = CURRENT_TIMESTAMP
    WHERE purchase_id = ?
      AND status = 'pending'
      AND provider_checkout_session_id IS NULL
      AND price_cents = ?
      AND UPPER(currency) = ?;
  `)

  const markCanceledBySessionStatement = database.prepare(`
    UPDATE shop_offer_purchase_ledger
    SET status = 'canceled', updated_at = CURRENT_TIMESTAMP
    WHERE provider_checkout_session_id = ?
      AND status = 'pending';
  `)

  const markFailedBySessionStatement = database.prepare(`
    UPDATE shop_offer_purchase_ledger
    SET status = 'failed', updated_at = CURRENT_TIMESTAMP
    WHERE provider_checkout_session_id = ?
      AND status = 'pending';
  `)

  const retireStalePendingStatement = database.prepare(`
    UPDATE shop_offer_purchase_ledger
    SET hidden_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE purchase_id = ?
      AND status = 'pending'
      AND hidden_at IS NULL;
  `)

  const updatePaymentMethodSnapshotStatement = database.prepare(`
    UPDATE shop_offer_purchase_ledger
    SET
      stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?),
      stripe_charge_id         = COALESCE(stripe_charge_id, ?),
      payment_method_type      = COALESCE(payment_method_type, ?),
      wallet_type              = COALESCE(wallet_type, ?),
      card_brand               = COALESCE(card_brand, ?),
      card_last4               = COALESCE(card_last4, ?),
      card_country             = COALESCE(card_country, ?),
      updated_at               = CURRENT_TIMESTAMP
    WHERE purchase_id = ?;
  `)

  const needsPaymentMethodSnapshotStatement = database.prepare(`
    SELECT 1 FROM shop_offer_purchase_ledger
    WHERE purchase_id = ?
      AND (stripe_payment_intent_id IS NULL OR payment_method_type IS NULL)
    LIMIT 1;
  `)

  // CAS: само ЕДИН от N конкурентни webhook-а реално обръща реда.
  const markPaidByPurchaseIdStatement = database.prepare(`
    UPDATE shop_offer_purchase_ledger
    SET status = 'paid', credited_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE purchase_id = ?
      AND status = 'pending';
  `)

  const attachVipGrantIdStatement = database.prepare(`
    UPDATE shop_offer_purchase_ledger
    SET vip_grant_id = ?
    WHERE purchase_id = ?;
  `)

  const ensureWalletStatement = database.prepare(`
    INSERT INTO profile_wallets (profile_id, yellow_coins_balance)
    VALUES (?, 0)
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

  const upsertVipStatusStatement = database.prepare(`
    INSERT INTO vip_status (profile_id, active_until, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(profile_id) DO UPDATE SET
      active_until = excluded.active_until,
      updated_at = CURRENT_TIMESTAMP;
  `)

  // reason='purchase' (като bundle/VIP покупките); линкът към покупката е в
  // offer_purchase_id (уникален индекс → най-много един grant на покупка).
  const insertVipGrantStatement = database.prepare(`
    INSERT INTO vip_grants (
      grant_id, profile_id, reason, interval_unit, interval_amount,
      granted_by_profile_id, resulting_active_until,
      offer_purchase_id, amount_paid_cents, currency
    ) VALUES (?, ?, 'purchase', 'days', ?, NULL, ?, ?, ?, ?);
  `)

  function getPurchaseById(purchaseId: string): ShopOfferPurchaseSnapshot | null {
    const row = selectPurchaseStatement.get(normalizeId(purchaseId)) as OfferPurchaseRow | undefined
    return row ? rowToSnapshot(row) : null
  }

  function getPurchaseWithProfileById(purchaseId: string): OfferPurchaseInternalRow | null {
    return (selectPurchaseWithProfileStatement.get(purchaseId) as OfferPurchaseInternalRow | undefined) ?? null
  }

  function getPurchaseWithProfileBySessionId(sessionId: string): OfferPurchaseInternalRow | null {
    return (selectPurchaseBySessionWithProfileStatement.get(sessionId) as OfferPurchaseInternalRow | undefined) ?? null
  }

  function listProfilePurchases(profileId: string): ShopOfferPurchaseSnapshot[] {
    const normalizedProfileId = normalizeId(profileId)
    if (normalizedProfileId.length === 0) return []
    return (selectProfilePurchasesStatement.all(normalizedProfileId) as OfferPurchaseRow[]).map(rowToSnapshot)
  }

  function createPendingPurchase(
    profileId: string,
    offer: ShopOfferTerms,
    expectedPriceCents: number | null | undefined,
  ): CreatePendingOfferPurchaseResult {
    const normalizedProfileId = normalizeId(profileId)
    if (normalizedProfileId.length === 0) {
      return { ok: false, message: 'Невалидна заявка за покупка.' }
    }

    // „Момент на приемане“: сверката със сумата, потвърдена от клиента, и
    // записът на snapshot-а са един синхронен интервал (без await).
    if (expectedPriceCents === undefined || expectedPriceCents === null || expectedPriceCents !== offer.priceCents) {
      return {
        ok: false,
        code: 'price_changed',
        reason: expectedPriceCents === undefined || expectedPriceCents === null ? 'expected_price_missing' : 'mismatch',
        message: 'Цената на офертата е променена. Обнови магазина и потвърди новата цена.',
        currentPriceCents: offer.priceCents,
        regularPriceCents: offer.priceCents,
        promotionId: null,
      }
    }

    const purchaseId = randomUUID()

    try {
      // IMMEDIATE + четене вътре: конкурентна заявка изчаква и вижда вече
      // създадения pending ред (reuse) вместо да се блъсне в уникалния индекс.
      database.exec('BEGIN IMMEDIATE;')

      const existingPending = selectPendingPurchaseStatement.get(
        normalizedProfileId,
        offer.offerId,
      ) as OfferPurchaseRow | undefined

      if (existingPending && isSnapshotCurrent(existingPending, offer)) {
        database.exec('COMMIT;')
        return { ok: true, purchase: rowToSnapshot(existingPending) }
      }

      // Остарелият pending ред се скрива (НЕ се cancel-ва): ако за него още има
      // отворена Stripe сесия и бъде платена, webhook-ът я намира по session id
      // и кредитира по условията, с които е стартирано онова плащане.
      if (existingPending) {
        retireStalePendingStatement.run(existingPending.purchase_id)
      }

      insertPendingPurchaseStatement.run(
        purchaseId,
        normalizedProfileId,
        offer.offerId,
        offer.name,
        offer.coinsAmount,
        offer.vipDays,
        offer.priceCents,
        offer.currency.toUpperCase(),
      )

      database.exec('COMMIT;')
    } catch (error) {
      try {
        database.exec('ROLLBACK;')
      } catch {
        // surface the original error
      }
      throw error
    }

    const purchase = getPurchaseById(purchaseId)
    if (purchase === null) {
      return { ok: false, message: 'Покупката не беше записана.' }
    }
    return { ok: true, purchase }
  }

  function isPurchaseOfferCurrent(purchaseId: string, currentOffer: ShopOfferTerms | null): boolean {
    if (currentOffer === null) return false
    const row = selectPurchaseStatement.get(normalizeId(purchaseId)) as OfferPurchaseRow | undefined
    return row !== undefined && row.status === 'pending' && isSnapshotCurrent(row, currentOffer)
  }

  function retirePendingPurchase(purchaseId: string): boolean {
    const result = retireStalePendingStatement.run(purchaseId) as { changes?: number }
    return (result.changes ?? 0) > 0
  }

  function attachCheckoutSessionGuarded(
    purchaseId: string,
    checkoutSessionId: string,
    expectedPreviousSessionId: string | null,
  ): GuardedAttachResult<ShopOfferPurchaseSnapshot> {
    const result = attachCheckoutSessionGuardedStatement.run(
      checkoutSessionId,
      purchaseId,
      expectedPreviousSessionId,
    ) as { changes?: number | bigint }
    const row = getPurchaseById(purchaseId)
    if (Number(result.changes ?? 0) > 0 && row !== null) return { ok: true, purchase: row }
    return classifyFailedAttach(row, expectedPreviousSessionId)
  }

  function attachCheckoutSession(purchaseId: string, checkoutSessionId: string): ShopOfferPurchaseSnapshot | null {
    attachCheckoutSessionStatement.run(checkoutSessionId, purchaseId)
    return getPurchaseById(purchaseId)
  }

  function findByCheckoutSessionId(checkoutSessionId: string): ShopOfferPurchaseSnapshot | null {
    const row = selectPurchaseBySessionStatement.get(checkoutSessionId) as OfferPurchaseRow | undefined
    return row ? rowToSnapshot(row) : null
  }

  function findProfilePurchaseByCheckoutSessionId(
    profileId: string,
    checkoutSessionId: string,
  ): ShopOfferPurchaseSnapshot | null {
    const normalizedProfileId = normalizeId(profileId)
    const normalizedSessionId = checkoutSessionId.trim()
    if (normalizedProfileId.length === 0 || normalizedSessionId.length === 0) return null
    const row = getPurchaseWithProfileBySessionId(normalizedSessionId)
    return row !== null && row.profile_id === normalizedProfileId ? rowToSnapshot(row) : null
  }

  function markPurchaseCanceledByCheckoutSessionId(checkoutSessionId: string): void {
    markCanceledBySessionStatement.run(checkoutSessionId)
  }

  function markPurchaseFailedByCheckoutSessionId(checkoutSessionId: string): void {
    markFailedBySessionStatement.run(checkoutSessionId)
  }

  function fulfillByInternalRow(row: OfferPurchaseInternalRow): FulfillPaidShopOfferResult {
    if (row.status === 'paid' && row.credited_at !== null) {
      const statusRow = row.profile_id
        ? (selectVipStatusStatement.get(row.profile_id) as VipStatusRow | undefined)
        : undefined
      return {
        ok: true,
        purchase: rowToSnapshot(row),
        payerProfileId: row.profile_id ?? '',
        alreadyCredited: true,
        newActiveUntil: statusRow ? dbDateToUtc(statusRow.active_until) : '',
      }
    }

    if (row.status !== 'pending') {
      return {
        ok: false,
        reason: 'not_creditable',
        ...failureContext(row),
        message: `Покупката е в статус "${row.status}" и не може да бъде кредитирана.`,
      }
    }

    // Купувачът е hard-deleted между checkout и webhook: FK ON DELETE SET NULL
    // нулира profile_id. Без тази проверка наградата би отишла в „никого“ —
    // safe-fail, редът остава pending за ръчен преглед (payment_review_issues).
    if (row.profile_id === null) {
      return {
        ok: false,
        reason: 'not_creditable',
        ...failureContext(row),
        message: 'Купувачът вече не съществува. Плащането не е кредитирано автоматично — необходим е ръчен преглед.',
      }
    }

    const recipientProfileId = row.profile_id
    let newActiveUntilSqlite = ''

    try {
      database.exec('BEGIN IMMEDIATE;')

      // CAS ПЪРВО, преди каквато и да е награда: губещият конкурентен опит
      // спира тук с changes=0 без да докосне портфейла/VIP.
      const updateResult = markPaidByPurchaseIdStatement.run(row.purchase_id) as { changes?: number }

      if ((updateResult.changes ?? 0) === 0) {
        database.exec('ROLLBACK;')

        const fresh = getPurchaseWithProfileById(row.purchase_id)
        if (fresh?.status === 'paid') {
          const statusRow = selectVipStatusStatement.get(recipientProfileId) as VipStatusRow | undefined
          return {
            ok: true,
            purchase: rowToSnapshot(fresh),
            payerProfileId: recipientProfileId,
            alreadyCredited: true,
            newActiveUntil: statusRow ? dbDateToUtc(statusRow.active_until) : '',
          }
        }
        return { ok: false, reason: 'credit_failed', transient: true, message: 'Покупката вече беше обработена от друг процес.' }
      }

      if (row.yellow_coins_amount > 0) {
        ensureWalletStatement.run(recipientProfileId)
        creditWalletStatement.run(row.yellow_coins_amount, recipientProfileId)
      }

      if (row.vip_days_snapshot > 0) {
        // 27+30=57: VIP се удължава от max(сега, текущия active_until).
        const currentStatusRow = selectVipStatusStatement.get(recipientProfileId) as VipStatusRow | undefined
        const now = new Date()
        const currentActiveUntil = currentStatusRow ? new Date(dbDateToUtc(currentStatusRow.active_until)) : null
        const extensionBase = currentActiveUntil && currentActiveUntil.getTime() > now.getTime()
          ? currentActiveUntil
          : now
        const interval: VipInterval = { unit: 'days', amount: row.vip_days_snapshot }
        newActiveUntilSqlite = toSqliteDateTimeString(addCalendarInterval(extensionBase, interval))

        const grantId = randomUUID()
        insertVipGrantStatement.run(
          grantId,
          recipientProfileId,
          row.vip_days_snapshot,
          newActiveUntilSqlite,
          row.purchase_id,
          row.price_cents,
          row.currency,
        )
        attachVipGrantIdStatement.run(grantId, row.purchase_id)
        upsertVipStatusStatement.run(recipientProfileId, newActiveUntilSqlite)
      }

      database.exec('COMMIT;')
    } catch (error) {
      try {
        database.exec('ROLLBACK;')
      } catch {
        // surface the original error
      }
      return {
        ok: false,
        reason: 'credit_failed',
        transient: isTransientDatabaseError(error),
        ...failureContext(row),
        message: error instanceof Error ? error.message : 'Грешка при активиране на офертата.',
      }
    }

    const fulfilled = getPurchaseById(row.purchase_id)
    if (fulfilled === null) {
      return { ok: false, reason: 'credit_failed', transient: true, message: 'Офертата беше активирана, но покупката не може да се прочете.' }
    }

    return {
      ok: true,
      purchase: fulfilled,
      payerProfileId: recipientProfileId,
      alreadyCredited: false,
      newActiveUntil: newActiveUntilSqlite ? dbDateToUtc(newActiveUntilSqlite) : '',
    }
  }

  function fulfillPaidPurchase(params: FulfillPaidShopOfferParams): FulfillPaidShopOfferResult {
    const { checkoutSessionId, purchaseId, stripePaymentStatus, stripeCurrency, stripeAmountTotalCents, metadataProfileId } = params

    if (!checkoutSessionId) {
      return { ok: false, reason: 'purchase_not_found', message: 'Липсва checkout session id.' }
    }

    let internalRow = getPurchaseWithProfileBySessionId(checkoutSessionId)

    if (internalRow === null && purchaseId && stripePaymentStatus === 'paid') {
      // Сесията не е закачена към нито един ред. Ако metadata.purchaseId сочи
      // pending ред БЕЗ сесия (прекъсване между създаването на сесията и записа
      // на id-то), присъединяваме точно тази сесия — но САМО след като купувачът,
      // валутата и сумата съвпадат със snapshot-а на реда. Невалидна сесия не
      // се записва и така не блокира по-късното присъединяване на валидна;
      // вече закачена друга сесия не се пипа.
      const candidate = getPurchaseWithProfileById(purchaseId)
      if (candidate !== null && candidate.status === 'pending' && candidate.provider_checkout_session_id === null) {
        if (candidate.profile_id === null || metadataProfileId === undefined || metadataProfileId !== candidate.profile_id) {
          return {
            ok: false,
            reason: 'purchase_id_mismatch',
            ...failureContext(candidate),
            message: 'Осиротялата сесия не съвпада с купувача на покупката — не е присъединена.',
          }
        }
        if (stripeCurrency.toUpperCase() !== candidate.currency.toUpperCase()) {
          return {
            ok: false,
            reason: 'currency_mismatch',
            ...failureContext(candidate),
            message: `Валутата от Stripe (${stripeCurrency}) не съвпада с очакваната (${candidate.currency}) — сесията не е присъединена.`,
          }
        }
        if (stripeAmountTotalCents !== candidate.price_cents) {
          return {
            ok: false,
            reason: 'amount_mismatch',
            ...failureContext(candidate),
            message: `Платената сума от Stripe (${stripeAmountTotalCents}) не съвпада с очакваната цена (${candidate.price_cents}) — сесията не е присъединена.`,
          }
        }
        const attached = attachCheckoutSessionIfUnsetStatement.run(
          checkoutSessionId,
          candidate.purchase_id,
          candidate.price_cents,
          candidate.currency.toUpperCase(),
        ) as { changes?: number }
        if ((attached.changes ?? 0) > 0) {
          internalRow = getPurchaseWithProfileBySessionId(checkoutSessionId)
        }
      }
    }

    if (internalRow === null) {
      return { ok: false, reason: 'purchase_not_found', message: 'Покупката не беше намерена за тази checkout сесия.' }
    }

    if (purchaseId && internalRow.purchase_id !== purchaseId) {
      return { ok: false, reason: 'purchase_id_mismatch', ...failureContext(internalRow), message: 'Несъответствие между checkout сесията и purchaseId.' }
    }

    if (internalRow.status === 'paid' && internalRow.credited_at !== null) {
      return fulfillByInternalRow(internalRow)
    }

    if (stripePaymentStatus !== 'paid') {
      return { ok: false, reason: 'not_paid', message: `Stripe payment_status "${stripePaymentStatus}" не е "paid".` }
    }

    if (stripeCurrency.toUpperCase() !== internalRow.currency.toUpperCase()) {
      return {
        ok: false,
        reason: 'currency_mismatch',
        ...failureContext(internalRow),
        message: `Валутата от Stripe (${stripeCurrency}) не съвпада с очакваната (${internalRow.currency}).`,
      }
    }

    if (stripeAmountTotalCents !== internalRow.price_cents) {
      return {
        ok: false,
        reason: 'amount_mismatch',
        ...failureContext(internalRow),
        message: `Платената сума от Stripe (${stripeAmountTotalCents}) не съвпада с очакваната цена (${internalRow.price_cents}).`,
      }
    }

    return fulfillByInternalRow(internalRow)
  }

  function needsPaymentMethodSnapshot(purchaseId: string): boolean {
    return needsPaymentMethodSnapshotStatement.get(purchaseId) !== undefined
  }

  function updatePaymentMethodSnapshot(purchaseId: string, snapshot: PaymentMethodSnapshot): void {
    updatePaymentMethodSnapshotStatement.run(
      snapshot.stripePaymentIntentId,
      snapshot.stripeChargeId,
      snapshot.paymentMethodType,
      snapshot.walletType,
      snapshot.cardBrand,
      snapshot.cardLast4,
      snapshot.cardCountry,
      purchaseId,
    )
  }

  // ─── Admin → Плащания ───

  function getAdminPaymentStats(now: Date = new Date()): AdminPaymentStats {
    function query(period: AdminPaymentPeriod): PaymentPeriodStats {
      const { sql, params } = buildPeriodWhereClause(period, now, 'credited_at')
      const row = database.prepare(`
        SELECT COUNT(*) AS count, COALESCE(SUM(price_cents), 0) AS total_cents
        FROM shop_offer_purchase_ledger
        WHERE status = 'paid' AND ${sql}
      `).get(...params) as { count: number; total_cents: number }
      return { count: row.count, totalCents: row.total_cents }
    }

    return {
      today: query('today'),
      yesterday: query('yesterday'),
      last7days: query('last7days'),
      thisMonth: query('thisMonth'),
      allTime: query('allTime'),
    }
  }

  function getAdminPaymentListByPeriod(params: { period: AdminPaymentPeriod; now?: Date }): AdminPaymentListRow[] {
    const { period, now = new Date() } = params
    const { sql, params: whereParams } = buildPeriodWhereClause(period, now, 'spl.credited_at')

    type ListRow = {
      purchase_id: string
      profile_id: string | null
      account_id: string | null
      username: string | null
      display_name: string | null
      email: string | null
      profile_kind: string | null
      offer_id: string
      offer_name_snapshot: string
      yellow_coins_amount: number
      vip_days_snapshot: number
      price_cents: number
      currency: string
      provider: string
      status: ShopOfferPurchaseStatus
      provider_checkout_session_id: string | null
      payment_method_type: string | null
      wallet_type: string | null
      card_brand: string | null
      card_last4: string | null
      card_country: string | null
      created_at: string
      credited_at: string | null
      hidden_at: string | null
    }

    const listRows = database.prepare(`
      SELECT
        spl.purchase_id,
        spl.profile_id,
        p.account_id,
        p.username,
        p.display_name,
        a.email,
        p.profile_kind,
        spl.offer_id,
        spl.offer_name_snapshot,
        spl.yellow_coins_amount,
        spl.vip_days_snapshot,
        spl.price_cents,
        spl.currency,
        spl.provider,
        spl.status,
        spl.provider_checkout_session_id,
        spl.payment_method_type,
        spl.wallet_type,
        spl.card_brand,
        spl.card_last4,
        spl.card_country,
        spl.created_at,
        spl.credited_at,
        spl.hidden_at
      FROM shop_offer_purchase_ledger spl
      LEFT JOIN profiles p ON p.profile_id = spl.profile_id
      LEFT JOIN accounts a ON a.account_id = p.account_id
      WHERE spl.status = 'paid' AND ${sql}
      ORDER BY spl.credited_at DESC, spl.purchase_id DESC;
    `).all(...whereParams) as ListRow[]

    return listRows.map((r): AdminPaymentListRow => ({
      source: 'offer',
      purchaseId: r.purchase_id,
      profileId: r.profile_id ?? null,
      accountId: r.account_id ?? null,
      username: r.username ?? null,
      displayName: r.display_name ?? null,
      email: r.email ?? null,
      profileKind: r.profile_kind ?? null,
      packageKey: r.offer_id,
      packageTitle: r.offer_name_snapshot,
      yellowCoinsAmount: r.yellow_coins_amount,
      vipDays: r.vip_days_snapshot,
      priceCents: r.price_cents,
      currency: r.currency.toUpperCase(),
      provider: r.provider,
      status: r.status,
      providerCheckoutSessionId: r.provider_checkout_session_id ?? null,
      paymentMethodType: r.payment_method_type ?? null,
      walletType: r.wallet_type ?? null,
      cardBrand: r.card_brand ?? null,
      cardLast4: r.card_last4 ?? null,
      cardCountry: r.card_country ?? null,
      createdAt: dbDateToUtc(r.created_at),
      creditedAt: r.credited_at ? dbDateToUtc(r.credited_at) : null,
      hiddenAt: r.hidden_at ? dbDateToUtc(r.hidden_at) : null,
      recipientProfileId: null,
      recipientDisplayName: null,
    }))
  }

  function getAdminPaymentDetail(purchaseId: string): AdminPaymentDetailRow | null {
    type DetailRow = {
      purchase_id: string
      profile_id: string | null
      account_id: string | null
      username: string | null
      display_name: string | null
      email: string | null
      profile_kind: string | null
      offer_id: string
      offer_name_snapshot: string
      yellow_coins_amount: number
      vip_days_snapshot: number
      price_cents: number
      currency: string
      provider: string
      status: ShopOfferPurchaseStatus
      provider_checkout_session_id: string | null
      stripe_payment_intent_id: string | null
      stripe_charge_id: string | null
      payment_method_type: string | null
      wallet_type: string | null
      card_brand: string | null
      card_last4: string | null
      card_country: string | null
      created_at: string
      credited_at: string | null
      updated_at: string
      hidden_at: string | null
      yellow_coins_balance: number | null
    }

    const r = database.prepare(`
      SELECT
        spl.purchase_id,
        spl.profile_id,
        p.account_id,
        p.username,
        p.display_name,
        a.email,
        p.profile_kind,
        spl.offer_id,
        spl.offer_name_snapshot,
        spl.yellow_coins_amount,
        spl.vip_days_snapshot,
        spl.price_cents,
        spl.currency,
        spl.provider,
        spl.status,
        spl.provider_checkout_session_id,
        spl.stripe_payment_intent_id,
        spl.stripe_charge_id,
        spl.payment_method_type,
        spl.wallet_type,
        spl.card_brand,
        spl.card_last4,
        spl.card_country,
        spl.created_at,
        spl.credited_at,
        spl.updated_at,
        spl.hidden_at,
        pw.yellow_coins_balance
      FROM shop_offer_purchase_ledger spl
      LEFT JOIN profiles p ON p.profile_id = spl.profile_id
      LEFT JOIN accounts a ON a.account_id = p.account_id
      LEFT JOIN profile_wallets pw ON pw.profile_id = spl.profile_id
      WHERE spl.purchase_id = ?
      LIMIT 1;
    `).get(normalizeId(purchaseId)) as DetailRow | undefined

    if (!r) return null

    return {
      source: 'offer',
      purchaseId: r.purchase_id,
      profileId: r.profile_id ?? null,
      accountId: r.account_id ?? null,
      username: r.username ?? null,
      displayName: r.display_name ?? null,
      email: r.email ?? null,
      profileKind: r.profile_kind ?? null,
      packageKey: r.offer_id,
      packageTitle: r.offer_name_snapshot,
      yellowCoinsAmount: r.yellow_coins_amount,
      vipDays: r.vip_days_snapshot,
      priceCents: r.price_cents,
      currency: r.currency.toUpperCase(),
      provider: r.provider,
      status: r.status,
      providerCheckoutSessionId: r.provider_checkout_session_id ?? null,
      stripePaymentIntentId: r.stripe_payment_intent_id ?? null,
      stripeChargeId: r.stripe_charge_id ?? null,
      paymentMethodType: r.payment_method_type ?? null,
      walletType: r.wallet_type ?? null,
      cardBrand: r.card_brand ?? null,
      cardLast4: r.card_last4 ?? null,
      cardCountry: r.card_country ?? null,
      createdAt: dbDateToUtc(r.created_at),
      creditedAt: r.credited_at ? dbDateToUtc(r.credited_at) : null,
      updatedAt: dbDateToUtc(r.updated_at),
      hiddenAt: r.hidden_at ? dbDateToUtc(r.hidden_at) : null,
      currentYellowCoinsBalance: r.yellow_coins_balance ?? null,
      recipientProfileId: null,
      recipientDisplayName: null,
    }
  }

  function close(): void {
    database.close()
  }

  return {
    listProfilePurchases,
    createPendingPurchase,
    getPurchaseById,
    isPurchaseOfferCurrent,
    retirePendingPurchase,
    attachCheckoutSession,
    attachCheckoutSessionGuarded,
    findByCheckoutSessionId,
    findProfilePurchaseByCheckoutSessionId,
    markPurchaseCanceledByCheckoutSessionId,
    markPurchaseFailedByCheckoutSessionId,
    fulfillPaidPurchase,
    needsPaymentMethodSnapshot,
    updatePaymentMethodSnapshot,
    getAdminPaymentStats,
    getAdminPaymentListByPeriod,
    getAdminPaymentDetail,
    close,
  }
}

// Google Play Billing v1 — сървърна логика (prepare → verify → начисляване → consume; recover; voided purchases).
//
// Принципи (виж заданието на Етап 2):
//   • Сървърът е авторитетен: нищо не се начислява от клиентски твърдения — само след проверка през Google Play Developer API.
//   • Начисляването минава през СЪЩЕСТВУВАЩИТЕ публични fulfillPaidPurchase на coin/vip/bundle магазините (те са идемпотентни и
//     са единственото място, което пипа баланс/VIP). Тук не се пише в портфейли и не се променя логика за баланс/refund.
//   • „Pending запис“ до потвърждението е САМО редът в play_purchases (prepared/pending) — той е единственият pending източник.
//     prepare и PENDING състоянието на Play не създават ledger ред и не начисляват нищо.
//   • Ledger редът (provider='google_play', provider_checkout_session_id='play:<id>') се създава при verify и се начислява в
//     един синхронен блок БЕЗ await (insert → начисляване → paid → показване). При неуспех/изключение се изтрива (rollback);
//     остатъци от срив се чистят при стартиране и в maintenance. Така извън блока pending Play ledger ред не съществува и
//     Stripe методите (които не филтрират по provider) никога не го намират. DB тригерите (миграция 20270102_002) пазят
//     namespace-а на session id (`play:` ⇔ google_play), неизменността на provider и „плащането“ на Play ред само през gate.
//   • Void/refund НЕ удържа нищо автоматично: записва се в СЪЩЕСТВУВАЩИЯ payment-review поток (recordIssue, съществуващ вид
//     'not_creditable') за ръчен преглед. Няма дълг, отрицателен баланс, clawback или блокиране.
//   • Един purchase token принадлежи на най-много един play_purchases ред, един профил и един продукт (UNIQUE + проверки).

import { createHmac, randomUUID } from 'node:crypto'
import type { PaymentReviewIssueKind, PaymentReviewIssuePurchaseType, PaymentReviewIssueStore } from '../db/paymentReviewIssueStore.js'
import type { PurchaseFulfillmentFailure } from '../db/purchaseFulfillmentFailure.js'
import { VIP_PACKAGE_CATALOG, isVipPackageId } from '../db/vipPurchaseStore.js'
import type { FulfillPaidPurchaseParams } from '../db/coinPurchaseStore.js'
import type { FulfillPaidVipPurchaseParams } from '../db/vipPurchaseStore.js'
import type { FulfillPaidBundlePurchaseParams } from '../db/bundlePurchaseStore.js'
import type { PlayApi, PlayProductPurchase, PlayVoidedPurchase } from './googlePlayApiClient.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

export type PlayProductKind = 'coin' | 'vip' | 'bundle'
export type PlayPurchaseRowState = 'prepared' | 'pending' | 'credited' | 'rejected' | 'voided'

export const PLAY_PRODUCT_ID_PATTERN = /^pika_[a-z0-9_]{3,59}$/
const MAX_TOKEN_LENGTH = 4096
const MIN_TOKEN_LENGTH = 10
const MAX_OPEN_PREPARED_PER_PROFILE = 50
const MAX_RECOVER_ITEMS = 20
const MAX_CONSUME_ATTEMPTS = 50
const VOIDED_LOOKBACK_MS = 29 * 24 * 60 * 60 * 1000
const ISSUE_KINDS: ReadonlySet<string> = new Set(['purchase_not_found', 'purchase_id_mismatch', 'currency_mismatch', 'amount_mismatch', 'duplicate_payment', 'not_creditable', 'credit_failed'])

export type PlayProduct = {
  productId: string
  kind: PlayProductKind
  packageRef: string
  title: string
  yellowCoinsAmount: number
  vipDays: number
  referencePriceCents: number
  currency: string
  status: 'active' | 'inactive'
  sortOrder: number
}

type PlayProductRow = {
  product_id: string
  product_kind: PlayProductKind
  package_ref: string
  title: string
  yellow_coins_amount: number
  vip_days: number
  reference_price_cents: number
  currency: string
  status: 'active' | 'inactive'
  sort_order: number
}

type PlayPurchaseRow = {
  play_purchase_id: string
  profile_id: string | null
  profile_id_snapshot: string
  product_id: string
  product_kind: PlayProductKind
  obfuscated_account_id: string
  state: PlayPurchaseRowState
  purchase_token: string | null
  order_id: string | null
  test_purchase: number
  region_code: string | null
  credited_at: string | null
  consumed_at: string | null
  voided_at: string | null
  consume_attempts: number
  last_error: string | null
}

export type PrepareFailureCode = 'invalid_request' | 'unknown_product' | 'product_inactive' | 'too_many_open'
export type PrepareResult =
  | { ok: true; playPurchaseId: string; productId: string; kind: PlayProductKind; obfuscatedAccountId: string; obfuscatedProfileId: string }
  | { ok: false; code: PrepareFailureCode; message: string }

export type VerifyFailureCode =
  | 'invalid_request'
  | 'invalid_token'
  | 'token_owned_by_other'
  | 'product_mismatch'
  | 'account_mismatch'
  | 'unknown_prepared'
  | 'prepared_already_used'
  | 'test_purchase_not_allowed'
  | 'purchase_not_completed'
  | 'rejected'
  | 'voided'
  | 'play_unavailable'
  | 'play_misconfigured'
  | 'credit_failed'
export type VerifyResult =
  | {
      ok: true
      status: 'credited' | 'already_credited' | 'pending'
      playPurchaseId: string
      productId: string
      kind: PlayProductKind
      yellowCoinsAmount: number
      vipDays: number
      /** true → начислено е, но consume още не е потвърден (ще се повтори от reconciliation; срокът на Play е 3 дни). */
      consumePending: boolean
    }
  | { ok: false; code: VerifyFailureCode; message: string; retryable: boolean }

export type PlayCreditedEvent = {
  kind: PlayProductKind
  payerProfileId: string | null
  ledgerPurchaseId: string
  /** coin/bundle: package_key_snapshot; vip: vip_30|vip_180|vip_365 — същото, което ползва Stripe пътят за кампании. */
  packageKey: string
  creditedAtIso: string | null
}

export type PlayBillingServiceDeps = {
  databaseFilePath: string
  api: PlayApi
  obfuscationKey: string
  acceptTestPurchases: boolean
  fulfill: {
    coin: (params: FulfillPaidPurchaseParams) => CoinLikeResult
    vip: (params: FulfillPaidVipPurchaseParams) => VipLikeResult
    bundle: (params: FulfillPaidBundlePurchaseParams) => BundleLikeResult
  }
  paymentReviewIssueStore: Pick<PaymentReviewIssueStore, 'recordIssue' | 'resolveTransientIssuesForSession'>
  /** Извиква се СЛЕД реално начисляване (кампании и др.); грешката му никога не отменя начисляването. */
  onCredited?: (event: PlayCreditedEvent) => void
  now?: () => Date
  newId?: () => string
  log?: (message: string) => void
}

type FulfillOk = { ok: true; alreadyCredited: boolean; payerProfileId: string | null; purchase: { purchaseId: string; creditedAt: string | null } }
type CoinLikeResult = (FulfillOk & { purchase: { packageKey: string } }) | PurchaseFulfillmentFailure
type VipLikeResult = (FulfillOk & { purchase: { packageId: string } }) | PurchaseFulfillmentFailure
type BundleLikeResult = (FulfillOk & { purchase: { packageKeySnapshot: string } }) | PurchaseFulfillmentFailure

export type PlayBillingService = {
  listProducts(): PlayProduct[]
  prepare(profileId: string, request: { productId?: string | null; kind?: string | null; packageId?: string | null }): PrepareResult
  verify(profileId: string, request: { productId: string; purchaseToken: string; playPurchaseId?: string | null }): Promise<VerifyResult>
  recover(profileId: string, items: Array<{ productId: string; purchaseToken: string }>): Promise<Array<VerifyResult & { productId: string }>>
  /** Консумира начислени, но неконсумирани покупки и обработва voided purchases. Извиква се от таймер. */
  runMaintenance(): Promise<{ consumed: number; consumeFailed: number; voidedProcessed: number; voidedPollOk: boolean }>
  processVoidedPurchases(items: PlayVoidedPurchase[]): { voided: number; issuesRecorded: number; ignored: number }
  close(): void
}

function rowToProduct(row: PlayProductRow): PlayProduct {
  return {
    productId: row.product_id,
    kind: row.product_kind,
    packageRef: row.package_ref,
    title: row.title,
    yellowCoinsAmount: row.yellow_coins_amount,
    vipDays: row.vip_days,
    referencePriceCents: row.reference_price_cents,
    currency: row.currency,
    status: row.status,
    sortOrder: row.sort_order,
  }
}

export function computeObfuscatedAccountId(obfuscationKey: string, profileId: string): string {
  return createHmac('sha256', obfuscationKey).update(`pika-play-account:${profileId}`).digest('base64url')
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /UNIQUE constraint failed/i.test(message)
}

export async function createPlayBillingService(deps: PlayBillingServiceDeps): Promise<PlayBillingService> {
  const sqlite = await import('node:sqlite')
  const database: SqliteDatabase = new sqlite.DatabaseSync(deps.databaseFilePath, { open: true, enableForeignKeyConstraints: true })
  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')
  database.exec('PRAGMA busy_timeout = 5000;')

  const now = deps.now ?? (() => new Date())
  const newId = deps.newId ?? randomUUID
  const log = deps.log ?? ((message: string) => console.log(`[play-billing] ${message}`))

  const selectProduct = database.prepare('SELECT * FROM play_products WHERE product_id = ?')
  const selectCoinPackageKey = database.prepare('SELECT package_key FROM coin_packages WHERE package_id = ?')
  const selectBundlePackageKey = database.prepare('SELECT package_key FROM shop_bundle_packages WHERE package_id = ?')
  const selectProductForPackage = database.prepare(
    "SELECT product_id FROM play_products WHERE product_kind = ? AND package_ref = ? AND status = 'active' ORDER BY sort_order ASC, product_id ASC LIMIT 1",
  )
  const selectActiveProducts = database.prepare("SELECT * FROM play_products WHERE status = 'active' ORDER BY sort_order ASC, product_id ASC")
  const selectPurchaseById = database.prepare('SELECT * FROM play_purchases WHERE play_purchase_id = ?')
  const selectPurchaseByToken = database.prepare('SELECT * FROM play_purchases WHERE purchase_token = ?')
  const selectPurchaseByOrder = database.prepare('SELECT * FROM play_purchases WHERE order_id = ?')
  const countOpenPrepared = database.prepare("SELECT COUNT(*) AS n FROM play_purchases WHERE profile_id_snapshot = ? AND state = 'prepared'")
  const selectReusablePrepared = database.prepare(
    "SELECT * FROM play_purchases WHERE profile_id_snapshot = ? AND product_id = ? AND state = 'prepared' AND purchase_token IS NULL ORDER BY created_at DESC, play_purchase_id ASC LIMIT 1",
  )
  const insertPrepared = database.prepare(
    "INSERT INTO play_purchases (play_purchase_id, profile_id, profile_id_snapshot, product_id, product_kind, obfuscated_account_id, state) VALUES (?, ?, ?, ?, ?, ?, 'prepared')",
  )
  const bindToken = database.prepare(`
    UPDATE play_purchases
    SET purchase_token = ?, order_id = ?, test_purchase = ?, region_code = ?, state = 'pending', updated_at = CURRENT_TIMESTAMP
    WHERE play_purchase_id = ? AND state IN ('prepared', 'pending') AND (purchase_token IS NULL OR purchase_token = ?)
  `)
  const setRejected = database.prepare(
    "UPDATE play_purchases SET state = 'rejected', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE play_purchase_id = ? AND state IN ('prepared', 'pending')",
  )
  const markCredited = database.prepare(
    "UPDATE play_purchases SET state = 'credited', credited_at = COALESCE(credited_at, CURRENT_TIMESTAMP), last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE play_purchase_id = ? AND state IN ('pending', 'credited')",
  )
  const markConsumed = database.prepare(
    'UPDATE play_purchases SET consumed_at = COALESCE(consumed_at, CURRENT_TIMESTAMP), last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE play_purchase_id = ?',
  )
  const bumpConsumeAttempt = database.prepare(
    'UPDATE play_purchases SET consume_attempts = consume_attempts + 1, last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE play_purchase_id = ?',
  )
  const markVoided = database.prepare(
    "UPDATE play_purchases SET state = 'voided', voided_at = COALESCE(voided_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP WHERE play_purchase_id = ? AND state <> 'voided'",
  )
  const selectUnconsumed = database.prepare(
    "SELECT * FROM play_purchases WHERE state = 'credited' AND consumed_at IS NULL AND consume_attempts < ? ORDER BY credited_at ASC LIMIT 25",
  )
  const setIssueProvider = database.prepare("UPDATE payment_review_issues SET provider = 'google_play' WHERE checkout_session_id = ? AND issue_kind = ?")

  // Ledger: вмъкване (скрит pending) и показване след начисляване. provider='google_play'; package_id е NULL за coin/bundle
  // (извън уникалния pending индекс); VIP изисква vip_30/180/365, затова скритият ред не влиза в индекса.
  const insertCoinLedger = database.prepare(`
    INSERT OR IGNORE INTO coin_purchase_ledger (
      purchase_id, profile_id, package_id, package_key_snapshot, title_snapshot, yellow_coins_amount, price_cents, currency,
      provider, status, provider_checkout_session_id, hidden_at, promotion_id, regular_price_cents
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'google_play', 'pending', ?, CURRENT_TIMESTAMP, NULL, ?)
  `)
  const insertVipLedger = database.prepare(`
    INSERT OR IGNORE INTO vip_purchase_ledger (
      purchase_id, profile_id, package_id, days_snapshot, price_cents_snapshot, currency,
      provider, status, provider_checkout_session_id, hidden_at, promotion_id, regular_price_cents
    ) VALUES (?, ?, ?, ?, ?, ?, 'google_play', 'pending', ?, CURRENT_TIMESTAMP, NULL, ?)
  `)
  const insertBundleLedger = database.prepare(`
    INSERT OR IGNORE INTO bundle_purchase_ledger (
      purchase_id, profile_id, package_id, package_key_snapshot, title_snapshot, yellow_coins_amount, vip_days_snapshot, price_cents, currency,
      provider, status, provider_checkout_session_id, hidden_at, promotion_id, regular_price_cents
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 'google_play', 'pending', ?, CURRENT_TIMESTAMP, NULL, ?)
  `)
  const unhideLedger: Record<PlayProductKind, ReturnType<SqliteDatabase['prepare']>> = {
    coin: database.prepare("UPDATE coin_purchase_ledger SET hidden_at = NULL WHERE purchase_id = ? AND provider = 'google_play' AND status = 'paid'"),
    vip: database.prepare("UPDATE vip_purchase_ledger SET hidden_at = NULL WHERE purchase_id = ? AND provider = 'google_play' AND status = 'paid'"),
    bundle: database.prepare("UPDATE bundle_purchase_ledger SET hidden_at = NULL WHERE purchase_id = ? AND provider = 'google_play' AND status = 'paid'"),
  }

  // ── Изолация Stripe ↔ Play (виж миграция 20270102_002_play_billing_isolation.sql) ──
  // Единственият pending източник е play_purchases. Play ledger ред със status='pending' съществува САМО вътре в синхронния блок на
  // creditSynchronously; всичко останало (неуспех, срив) се изтрива, а Stripe методите (които не филтрират по provider) никога
  // не виждат такъв ред.
  const selectLedgerIdentity: Record<PlayProductKind, ReturnType<SqliteDatabase['prepare']>> = {
    coin: database.prepare('SELECT provider, provider_checkout_session_id AS session_id, status FROM coin_purchase_ledger WHERE purchase_id = ?'),
    vip: database.prepare('SELECT provider, provider_checkout_session_id AS session_id, status FROM vip_purchase_ledger WHERE purchase_id = ?'),
    bundle: database.prepare('SELECT provider, provider_checkout_session_id AS session_id, status FROM bundle_purchase_ledger WHERE purchase_id = ?'),
  }
  const deletePendingPlayLedger: Record<PlayProductKind, ReturnType<SqliteDatabase['prepare']>> = {
    coin: database.prepare("DELETE FROM coin_purchase_ledger WHERE purchase_id = ? AND provider = 'google_play' AND provider_checkout_session_id = ? AND status = 'pending'"),
    vip: database.prepare("DELETE FROM vip_purchase_ledger WHERE purchase_id = ? AND provider = 'google_play' AND provider_checkout_session_id = ? AND status = 'pending'"),
    bundle: database.prepare("DELETE FROM bundle_purchase_ledger WHERE purchase_id = ? AND provider = 'google_play' AND provider_checkout_session_id = ? AND status = 'pending'"),
  }
  const purgeAllPendingPlayLedger: Record<PlayProductKind, ReturnType<SqliteDatabase['prepare']>> = {
    coin: database.prepare("DELETE FROM coin_purchase_ledger WHERE provider = 'google_play' AND status = 'pending'"),
    vip: database.prepare("DELETE FROM vip_purchase_ledger WHERE provider = 'google_play' AND status = 'pending'"),
    bundle: database.prepare("DELETE FROM bundle_purchase_ledger WHERE provider = 'google_play' AND status = 'pending'"),
  }
  const openCreditGate = database.prepare('INSERT OR REPLACE INTO play_credit_gate (purchase_id) VALUES (?)')
  const closeCreditGate = database.prepare('DELETE FROM play_credit_gate WHERE purchase_id = ?')
  const purgeCreditGates = database.prepare('DELETE FROM play_credit_gate')

  /** Изчиства остатъци от срив между insert и начисляване (pending Play ledger редове и отворени gate-ове). Никога не пипа Stripe редове. */
  function purgeStalePlayLedger(): number {
    let removed = 0
    try {
      for (const kind of ['coin', 'vip', 'bundle'] as const) {
        removed += Number((purgeAllPendingPlayLedger[kind].run() as { changes: number | bigint }).changes)
      }
      purgeCreditGates.run()
    } catch (error) {
      log(`purge на остатъци от Play ledger НЕ успя: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (removed > 0) log(`изчистени ${removed} остатъчни pending Play ledger реда (срив между insert и начисляване)`)
    return removed
  }
  purgeStalePlayLedger()

  const playSessionId = (playPurchaseId: string): string => `play:${playPurchaseId}`
  const obfuscatedAccountIdFor = (profileId: string): string => computeObfuscatedAccountId(deps.obfuscationKey, profileId)

  function getProduct(productId: string): PlayProductRow | null {
    return (selectProduct.get(productId) as PlayProductRow | undefined) ?? null
  }

  /** Съдържанието на VIP продукта трябва да съвпада с кодовия каталог (същата проверка важи за ledger реда). */
  function isProductDefinitionConsistent(product: PlayProductRow): boolean {
    if (product.product_kind !== 'vip') return true
    return isVipPackageId(product.package_ref) && VIP_PACKAGE_CATALOG[product.package_ref].days === product.vip_days
  }

  // ─────────────────────────────── prepare ───────────────────────────────

  /** Клиентът знае само ID-то на пакета от уеб каталога (или vip_30/180/365) — сървърът намира съответния Play продукт. */
  function resolveProductId(request: { productId?: string | null; kind?: string | null; packageId?: string | null }): { ok: true; productId: string } | { ok: false; code: PrepareFailureCode; message: string } {
    const direct = typeof request.productId === 'string' ? request.productId.trim() : ''
    if (direct !== '') return { ok: true, productId: direct }
    const kind = typeof request.kind === 'string' ? request.kind.trim() : ''
    const packageId = typeof request.packageId === 'string' ? request.packageId.trim() : ''
    if ((kind !== 'coin' && kind !== 'vip' && kind !== 'bundle') || packageId === '') {
      return { ok: false, code: 'invalid_request', message: 'Невалидна заявка за покупка.' }
    }
    let packageRef: string | null = null
    if (kind === 'vip') packageRef = isVipPackageId(packageId) ? packageId : null
    else if (kind === 'coin') packageRef = (selectCoinPackageKey.get(packageId) as { package_key: string } | undefined)?.package_key ?? null
    else packageRef = (selectBundlePackageKey.get(packageId) as { package_key: string } | undefined)?.package_key ?? null
    const mapped = packageRef === null ? undefined : (selectProductForPackage.get(kind, packageRef) as { product_id: string } | undefined)
    if (mapped === undefined) return { ok: false, code: 'unknown_product', message: 'Този продукт не е наличен в мобилната версия.' }
    return { ok: true, productId: mapped.product_id }
  }

  function prepare(profileId: string, request: { productId?: string | null; kind?: string | null; packageId?: string | null }): PrepareResult {
    const resolved = resolveProductId(request)
    if (!resolved.ok) return resolved
    const productId = resolved.productId
    const normalizedProfileId = typeof profileId === 'string' ? profileId.trim() : ''
    if (normalizedProfileId === '' || !PLAY_PRODUCT_ID_PATTERN.test(productId)) {
      return { ok: false, code: 'invalid_request', message: 'Невалидна заявка за покупка.' }
    }
    const product = getProduct(productId)
    if (product === null) return { ok: false, code: 'unknown_product', message: 'Непознат продукт.' }
    if (product.status !== 'active' || !isProductDefinitionConsistent(product)) {
      return { ok: false, code: 'product_inactive', message: 'Този продукт не е наличен в момента.' }
    }

    const obfuscatedAccountId = obfuscatedAccountIdFor(normalizedProfileId)
    const reusable = selectReusablePrepared.get(normalizedProfileId, productId) as PlayPurchaseRow | undefined
    if (reusable !== undefined) {
      return { ok: true, playPurchaseId: reusable.play_purchase_id, productId, kind: product.product_kind, obfuscatedAccountId, obfuscatedProfileId: reusable.play_purchase_id }
    }
    const open = (countOpenPrepared.get(normalizedProfileId) as { n: number }).n
    if (open >= MAX_OPEN_PREPARED_PER_PROFILE) {
      return { ok: false, code: 'too_many_open', message: 'Твърде много започнати покупки. Опитай по-късно.' }
    }
    const playPurchaseId = newId()
    insertPrepared.run(playPurchaseId, normalizedProfileId, normalizedProfileId, productId, product.product_kind, obfuscatedAccountId)
    return { ok: true, playPurchaseId, productId, kind: product.product_kind, obfuscatedAccountId, obfuscatedProfileId: playPurchaseId }
  }

  // ─────────────────────────────── payment review ───────────────────────────────

  function recordReviewIssue(input: {
    playPurchaseId: string
    /** По подразбиране = playPurchaseId. null → записът не се връзва към purchase_id (колизия с ред на друг доставчик). */
    purchaseId?: string | null
    purchaseType: PaymentReviewIssuePurchaseType
    payerProfileId: string | null
    kind: PaymentReviewIssueKind
    transient: boolean
    detail: string
    expectedAmount: number | null
    expectedCurrency: string | null
  }): void {
    try {
      const sessionId = playSessionId(input.playPurchaseId)
      deps.paymentReviewIssueStore.recordIssue({
        checkoutSessionId: sessionId,
        stripeEventId: null,
        stripePaymentIntentId: null,
        purchaseType: input.purchaseType,
        purchaseId: input.purchaseId === undefined ? input.playPurchaseId : input.purchaseId,
        metadataPurchaseId: null,
        payerProfileId: input.payerProfileId,
        issueKind: input.kind,
        isTransient: input.transient,
        detail: input.detail,
        stripeAmountTotal: null,
        stripeCurrency: null,
        expectedAmount: input.expectedAmount,
        expectedCurrency: input.expectedCurrency,
      })
      setIssueProvider.run(sessionId, input.kind)
    } catch (error) {
      log(`payment review issue NOT recorded purchase=${input.playPurchaseId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function issueKindFor(failure: PurchaseFulfillmentFailure): PaymentReviewIssueKind {
    const reason = failure.reason ?? 'credit_failed'
    return ISSUE_KINDS.has(reason) ? (reason as PaymentReviewIssueKind) : 'credit_failed'
  }

  // ─────────────────────────────── consume ───────────────────────────────

  /** Консумира (= acknowledge + позволява ново купуване). Никога не хвърля; връща дали е потвърдено консумирано. */
  async function consumeIfNeeded(row: PlayPurchaseRow): Promise<boolean> {
    if (row.consumed_at !== null) return true
    if (row.purchase_token === null) return false
    const result = await deps.api.consumeProduct(row.product_id, row.purchase_token)
    if (result.ok) {
      markConsumed.run(row.play_purchase_id)
      return true
    }
    // Вече консумирана покупка не е грешка: сверяваме състоянието при Google.
    const state = await deps.api.getProductPurchase(row.purchase_token)
    if (state.ok && state.value.consumed) {
      markConsumed.run(row.play_purchase_id)
      return true
    }
    bumpConsumeAttempt.run(`consume: ${result.kind} HTTP ${result.status}`.slice(0, 200), row.play_purchase_id)
    return false
  }

  // ─────────────────────────────── verify ───────────────────────────────

  function fail(code: VerifyFailureCode, message: string, retryable = false): VerifyResult {
    return { ok: false, code, message, retryable }
  }

  function okResult(row: PlayPurchaseRow, product: PlayProductRow, status: 'credited' | 'already_credited' | 'pending', consumePending: boolean): VerifyResult {
    return {
      ok: true,
      status,
      playPurchaseId: row.play_purchase_id,
      productId: product.product_id,
      kind: product.product_kind,
      yellowCoinsAmount: product.yellow_coins_amount,
      vipDays: product.vip_days,
      consumePending,
    }
  }

  /**
   * Вмъква скрит pending ledger ред, начислява през СЪЩЕСТВУВАЩИЯ store и финализира — синхронно, без await.
   *
   * Изолация: (1) ако purchase_id вече е зает от ред, който НЕ е точно този Play ред (provider='google_play' и session 'play:<id>'),
   * се отказва без да се пипа чуждият ред (Stripe редът никога не се начислява през Play пътя); (2) credit gate-ът е отворен само за
   * времето на fulfillment и само за този purchase_id; (3) при всеки неуспех/изключение pending Play редът се ИЗТРИВА (rollback) —
   * извън този блок pending Play ledger ред не съществува, така че Stripe методите не могат да го намерят.
   */
  function creditSynchronously(row: PlayPurchaseRow, product: PlayProductRow): { ok: true; alreadyCredited: boolean; event: PlayCreditedEvent } | { ok: false; failure: PurchaseFulfillmentFailure } {
    const id = row.play_purchase_id
    const sessionId = playSessionId(id)
    const profileId = row.profile_id_snapshot
    const price = product.reference_price_cents
    const currency = product.currency.toUpperCase()
    const kind = product.product_kind

    let inserted: { changes: number | bigint }
    try {
      if (kind === 'coin') {
        inserted = insertCoinLedger.run(id, profileId, product.package_ref, product.title, product.yellow_coins_amount, price, currency, sessionId, price)
      } else if (kind === 'vip') {
        inserted = insertVipLedger.run(id, profileId, product.package_ref, product.vip_days, price, currency, sessionId, price)
      } else {
        inserted = insertBundleLedger.run(id, profileId, product.package_ref, product.title, product.yellow_coins_amount, product.vip_days, price, currency, sessionId, price)
      }
    } catch (error) {
      return { ok: false, failure: { ok: false, reason: 'credit_failed', transient: true, message: `Play ledger ред не можа да бъде създаден: ${error instanceof Error ? error.message : String(error)}` } }
    }

    // INSERT OR IGNORE мълчи при колизия на purchase_id → редът на този id трябва да е точно нашият Play ред.
    const existing = selectLedgerIdentity[kind].get(id) as { provider: string; session_id: string | null; status: string } | undefined
    if (existing === undefined || existing.provider !== 'google_play' || existing.session_id !== sessionId) {
      return {
        ok: false,
        failure: { ok: false, reason: 'purchase_id_mismatch', transient: false, purchaseId: null, message: 'Идентификаторът на Play покупката е зает от ledger ред на друг доставчик. Не е начислено; редът на другия доставчик не е променян.' },
      }
    }

    let result: CoinLikeResult | VipLikeResult | BundleLikeResult
    openCreditGate.run(id)
    try {
      if (kind === 'coin') {
        result = deps.fulfill.coin({ checkoutSessionId: sessionId, purchaseId: id, amountPaidCents: price, currency })
      } else if (kind === 'vip') {
        result = deps.fulfill.vip({ checkoutSessionId: sessionId, purchaseId: id, stripePaymentStatus: 'paid', stripeCurrency: currency, stripeAmountTotalCents: price })
      } else {
        result = deps.fulfill.bundle({ checkoutSessionId: sessionId, purchaseId: id, stripePaymentStatus: 'paid', stripeCurrency: currency, stripeAmountTotalCents: price })
      }
      if (result.ok) {
        markCredited.run(id)
        unhideLedger[kind].run(id)
      }
    } catch (error) {
      // Купувачът е платил, но нищо не е записано: пълен rollback на pending реда; повторен verify/recover ще опита отново.
      result = { ok: false, reason: 'credit_failed', transient: true, message: `Неочаквана грешка при начисляване: ${error instanceof Error ? error.message : String(error)}` }
    } finally {
      try { closeCreditGate.run(id) } catch (error) { log(`gate НЕ е затворен purchase=${id}: ${error instanceof Error ? error.message : String(error)}`) }
    }
    if (!result.ok) {
      // Rollback: само pending Play редът на тази покупка (paid редове не се пипат — повторният опит ги намира идемпотентно).
      try { deletePendingPlayLedger[kind].run(id, sessionId) } catch (error) { log(`rollback на pending Play ledger ред НЕ успя purchase=${id}: ${error instanceof Error ? error.message : String(error)}`) }
      return { ok: false, failure: result }
    }

    const purchase = result.purchase as Record<string, unknown>
    const packageKey =
      product.product_kind === 'coin' ? String(purchase.packageKey ?? product.package_ref)
      : product.product_kind === 'vip' ? String(purchase.packageId ?? product.package_ref)
      : String(purchase.packageKeySnapshot ?? product.package_ref)
    return {
      ok: true,
      alreadyCredited: result.alreadyCredited,
      event: { kind: product.product_kind, payerProfileId: result.payerProfileId, ledgerPurchaseId: id, packageKey, creditedAtIso: (purchase.creditedAt as string | null | undefined) ?? null },
    }
  }

  async function verify(profileId: string, request: { productId: string; purchaseToken: string; playPurchaseId?: string | null }): Promise<VerifyResult> {
    const normalizedProfileId = typeof profileId === 'string' ? profileId.trim() : ''
    const productId = typeof request.productId === 'string' ? request.productId.trim() : ''
    const purchaseToken = typeof request.purchaseToken === 'string' ? request.purchaseToken.trim() : ''
    const claimedPreparedId = typeof request.playPurchaseId === 'string' && request.playPurchaseId.trim() !== '' ? request.playPurchaseId.trim() : null
    if (normalizedProfileId === '' || !PLAY_PRODUCT_ID_PATTERN.test(productId) || purchaseToken.length < MIN_TOKEN_LENGTH || purchaseToken.length > MAX_TOKEN_LENGTH) {
      return fail('invalid_request', 'Невалидна заявка за потвърждение на покупка.')
    }
    const product = getProduct(productId)
    if (product === null) return fail('invalid_request', 'Непознат продукт.')

    // 1) Вече известен токен: собственик/продукт/състояние (идемпотентност + защита от повторно ползване).
    const known = selectPurchaseByToken.get(purchaseToken) as PlayPurchaseRow | undefined
    if (known !== undefined) {
      if (known.profile_id_snapshot !== normalizedProfileId) {
        recordReviewIssue({ playPurchaseId: known.play_purchase_id, purchaseType: known.product_kind, payerProfileId: known.profile_id_snapshot, kind: 'duplicate_payment', transient: false, detail: 'Google Play purchase token е предявен от друг профил. Не е начислено втори път.', expectedAmount: null, expectedCurrency: null })
        return fail('token_owned_by_other', 'Тази покупка принадлежи на друг профил.')
      }
      if (known.product_id !== productId) return fail('product_mismatch', 'Покупката е за друг продукт.')
      if (claimedPreparedId !== null && claimedPreparedId !== known.play_purchase_id) return fail('prepared_already_used', 'Този токен вече е свързан с друга започната покупка.')
      if (known.state === 'credited') {
        const consumed = await consumeIfNeeded(known)
        return okResult(known, product, 'already_credited', !consumed)
      }
      if (known.state === 'voided') return fail('voided', 'Тази покупка е анулирана от Google Play.')
      if (known.state === 'rejected') return fail('rejected', 'Тази покупка не е завършена.')
      // 'pending' → пак питаме Google (може вече да е PURCHASED).
    }

    // 2) Проверка при Google Play (единственият източник на истина за покупката).
    const remote = await deps.api.getProductPurchase(purchaseToken)
    if (!remote.ok) {
      if (remote.kind === 'invalid_token') return fail('invalid_token', 'Google Play не разпознава тази покупка.')
      if (remote.kind === 'auth') { log(`Google Play API отказа достъп (HTTP ${remote.status}) — провери service account-а`); return fail('play_misconfigured', 'Плащането временно не може да бъде потвърдено.', true) }
      return fail('play_unavailable', 'Google Play временно не отговаря. Опитай отново.', true)
    }
    const purchase: PlayProductPurchase = remote.value

    // 3) Свързване с prepared реда: obfuscatedProfileId (от Google) е authoritative; клиентското твърдение само се сверява.
    const preparedId = purchase.obfuscatedProfileId
    if (preparedId === null) return fail('unknown_prepared', 'Покупката не е започната от това приложение.')
    if (claimedPreparedId !== null && claimedPreparedId !== preparedId) return fail('prepared_already_used', 'Несъответствие между започнатата и платената покупка.')
    if (known !== undefined && known.play_purchase_id !== preparedId) return fail('prepared_already_used', 'Този токен вече е свързан с друга започната покупка.')
    const initial = selectPurchaseById.get(preparedId) as PlayPurchaseRow | undefined
    if (initial === undefined) return fail('unknown_prepared', 'Покупката не е започната от това приложение.')
    if (initial.profile_id_snapshot !== normalizedProfileId) return fail('account_mismatch', 'Покупката принадлежи на друг профил.')
    if (purchase.obfuscatedAccountId !== obfuscatedAccountIdFor(normalizedProfileId)) return fail('account_mismatch', 'Покупката принадлежи на друг профил.')
    if (initial.product_id !== productId) return fail('product_mismatch', 'Покупката е за друг продукт.')
    if (purchase.productIds.length !== 1 || purchase.productIds[0] !== productId || purchase.quantity !== 1) return fail('product_mismatch', 'Платеният продукт не съвпада със заявения.')
    if (purchase.testPurchase && !deps.acceptTestPurchases) return fail('test_purchase_not_allowed', 'Тестови покупки не се приемат в тази среда.')

    // ── От тук нататък до финализирането НЯМА await ──
    const row = selectPurchaseById.get(preparedId) as PlayPurchaseRow
    if (row.state === 'credited') {
      // конкурентна заявка вече е начислила
      if (row.purchase_token !== purchaseToken) return fail('prepared_already_used', 'Тази започната покупка вече е използвана с друг токен.')
      return okResult(row, product, 'already_credited', row.consumed_at === null)
    }
    if (row.state === 'voided') return fail('voided', 'Тази покупка е анулирана от Google Play.')
    if (row.state === 'rejected') return fail('rejected', 'Тази покупка не е завършена.')

    if (purchase.purchaseState === 'CANCELLED' || purchase.purchaseState === 'UNKNOWN') {
      try { bindToken.run(purchaseToken, purchase.orderId, purchase.testPurchase ? 1 : 0, purchase.regionCode, row.play_purchase_id, purchaseToken) } catch (error) {
        if (isUniqueConstraintError(error)) return fail('token_owned_by_other', 'Тази покупка вече е използвана.')
        throw error
      }
      setRejected.run(`play_state=${purchase.purchaseState}`, row.play_purchase_id)
      return fail('purchase_not_completed', 'Плащането не е завършено.')
    }

    let bound: { changes: number | bigint }
    try {
      bound = bindToken.run(purchaseToken, purchase.orderId, purchase.testPurchase ? 1 : 0, purchase.regionCode, row.play_purchase_id, purchaseToken)
    } catch (error) {
      if (isUniqueConstraintError(error)) return fail('token_owned_by_other', 'Тази покупка вече е използвана.')
      throw error
    }
    if (Number(bound.changes) !== 1) return fail('prepared_already_used', 'Тази започната покупка вече е използвана с друг токен.')

    if (purchase.purchaseState === 'PENDING') {
      // Нищо не се начислява. Довършването се вижда при следващ verify/recover.
      return okResult(selectPurchaseById.get(preparedId) as PlayPurchaseRow, product, 'pending', false)
    }

    if (!isProductDefinitionConsistent(product)) {
      recordReviewIssue({ playPurchaseId: row.play_purchase_id, purchaseType: product.product_kind, payerProfileId: normalizedProfileId, kind: 'not_creditable', transient: false, detail: `Google Play покупка за продукт ${product.product_id} с неконсистентна дефиниция — не е начислено.`, expectedAmount: product.reference_price_cents, expectedCurrency: product.currency })
      return fail('credit_failed', 'Покупката не може да бъде начислена автоматично. Свържи се с поддръжката.')
    }

    const credited = creditSynchronously(row, product)
    if (!credited.ok) {
      const failure = credited.failure
      recordReviewIssue({ playPurchaseId: row.play_purchase_id, purchaseId: failure.reason === 'purchase_id_mismatch' ? null : undefined, purchaseType: product.product_kind, payerProfileId: normalizedProfileId, kind: issueKindFor(failure), transient: failure.transient === true, detail: `Google Play: ${failure.message}`, expectedAmount: failure.expectedAmountCents ?? product.reference_price_cents, expectedCurrency: failure.expectedCurrency ?? product.currency })
      return fail('credit_failed', 'Покупката не може да бъде начислена автоматично. Свържи се с поддръжката.', failure.transient === true)
    }

    // Помощни, неблокиращи последствия (никога не отменят начисляването).
    try { deps.paymentReviewIssueStore.resolveTransientIssuesForSession(playSessionId(row.play_purchase_id), 'Начислено при повторен опит (Google Play).') } catch { /* не е критично */ }
    if (!credited.alreadyCredited) {
      log(`credited purchase=${row.play_purchase_id} kind=${product.product_kind} product=${product.product_id}`)
      try { deps.onCredited?.(credited.event) } catch (error) { log(`onCredited error: ${error instanceof Error ? error.message : String(error)}`) }
    }

    const finalRow = selectPurchaseById.get(preparedId) as PlayPurchaseRow
    const consumed = await consumeIfNeeded(finalRow)
    return okResult(finalRow, product, credited.alreadyCredited ? 'already_credited' : 'credited', !consumed)
  }

  async function recover(profileId: string, items: Array<{ productId: string; purchaseToken: string }>): Promise<Array<VerifyResult & { productId: string }>> {
    const out: Array<VerifyResult & { productId: string }> = []
    for (const item of items.slice(0, MAX_RECOVER_ITEMS)) {
      const result = await verify(profileId, { productId: item.productId, purchaseToken: item.purchaseToken })
      out.push({ ...result, productId: typeof item.productId === 'string' ? item.productId : '' })
    }
    return out
  }

  // ─────────────────────────────── void / refund → съществуващия payment review ───────────────────────────────

  function processVoidedPurchases(items: PlayVoidedPurchase[]): { voided: number; issuesRecorded: number; ignored: number } {
    let voided = 0
    let issuesRecorded = 0
    let ignored = 0
    for (const item of items) {
      const row = (selectPurchaseByToken.get(item.purchaseToken) as PlayPurchaseRow | undefined)
        ?? (item.orderId !== null ? (selectPurchaseByOrder.get(item.orderId) as PlayPurchaseRow | undefined) : undefined)
      if (row === undefined || row.state === 'voided') { ignored++; continue }
      const wasCredited = row.state === 'credited'
      markVoided.run(row.play_purchase_id)
      voided++
      if (!wasCredited) continue // нищо не е начислено → няма какво да се прегледа
      const product = getProduct(row.product_id)
      recordReviewIssue({
        playPurchaseId: row.play_purchase_id,
        purchaseType: row.product_kind,
        payerProfileId: row.profile_id_snapshot,
        kind: 'not_creditable',
        transient: false,
        detail: `Google Play анулира покупката (voided/refund/chargeback; source=${item.voidedSource ?? '?'} reason=${item.voidedReason ?? '?'}). Монетите/VIP НЕ са удържани автоматично — за ръчен преглед.`,
        expectedAmount: product?.reference_price_cents ?? null,
        expectedCurrency: product?.currency ?? null,
      })
      issuesRecorded++
    }
    return { voided, issuesRecorded, ignored }
  }

  let lastVoidedPollOkMs: number | null = null

  async function runMaintenance(): Promise<{ consumed: number; consumeFailed: number; voidedProcessed: number; voidedPollOk: boolean }> {
    // Синхронно, преди първия await: никой verify не е „по средата“ (creditSynchronously няма await) → всеки pending Play ред е остатък.
    purgeStalePlayLedger()
    let consumed = 0
    let consumeFailed = 0
    for (const row of selectUnconsumed.all(MAX_CONSUME_ATTEMPTS) as PlayPurchaseRow[]) {
      if (await consumeIfNeeded(row)) consumed++
      else consumeFailed++
    }
    const endMs = now().getTime()
    const startMs = lastVoidedPollOkMs === null ? endMs - VOIDED_LOOKBACK_MS : Math.max(endMs - VOIDED_LOOKBACK_MS, lastVoidedPollOkMs - 24 * 60 * 60 * 1000)
    const voidedResult = await deps.api.listVoidedPurchases(startMs, endMs)
    if (!voidedResult.ok) return { consumed, consumeFailed, voidedProcessed: 0, voidedPollOk: false }
    lastVoidedPollOkMs = endMs
    return { consumed, consumeFailed, voidedProcessed: processVoidedPurchases(voidedResult.value).voided, voidedPollOk: true }
  }

  return {
    listProducts: () => (selectActiveProducts.all() as PlayProductRow[]).filter(isProductDefinitionConsistent).map(rowToProduct),
    prepare,
    verify,
    recover,
    runMaintenance,
    processVoidedPurchases,
    close: () => database.close(),
  }
}

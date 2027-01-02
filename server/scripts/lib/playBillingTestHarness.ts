/**
 * Общ тестов harness за Google Play Billing: фалшив Google Play API + реална схема (всички миграции върху временна база),
 * реални coin/vip/bundle магазини и реален paymentReviewIssueStore. Ползва се от checkPlayBilling.ts и checkPlayBillingIsolation.ts.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../../src/db/ensureServerDatabaseReady.js'
import { createCoinPurchaseStore } from '../../src/db/coinPurchaseStore.js'
import { createVipPurchaseStore } from '../../src/db/vipPurchaseStore.js'
import { createBundlePurchaseStore } from '../../src/db/bundlePurchaseStore.js'
import { createPaymentReviewIssueStore } from '../../src/db/paymentReviewIssueStore.js'
import { runFulfillment } from '../../src/shop/recordUncreditedPaidCheckout.js'
import type { PlayApi, PlayApiFailure, PlayApiResult, PlayProductPurchase, PlayVoidedPurchase } from '../../src/playBilling/googlePlayApiClient.js'
import { createPlayBillingService, type PlayBillingService, type PlayBillingServiceDeps, type PlayCreditedEvent } from '../../src/playBilling/playBillingService.js'

export const OBFUSCATION_KEY = 'unit-test-obfuscation-key-0123456789abcdef-NOT-A-SECRET'

// ─────────────────────────── фалшив Google Play API ───────────────────────────
export class FakePlayApi implements PlayApi {
  purchases = new Map<string, PlayProductPurchase>()
  consumed = new Set<string>()
  consumeCalls: string[] = []
  getCalls = 0
  voided: PlayVoidedPurchase[] = []
  getFailure: PlayApiFailure | null = null
  consumeFails = false
  voidedFails = false

  async getProductPurchase(token: string): Promise<PlayApiResult<PlayProductPurchase>> {
    this.getCalls++
    if (this.getFailure !== null) return this.getFailure
    const found = this.purchases.get(token)
    if (found === undefined) return { ok: false, kind: 'invalid_token', status: 404, message: 'not found' }
    return { ok: true, value: { ...found, consumed: this.consumed.has(token) } }
  }
  async consumeProduct(_productId: string, token: string): Promise<PlayApiResult<null>> {
    this.consumeCalls.push(token)
    if (this.consumeFails) return { ok: false, kind: 'transient', status: 500, message: 'boom' }
    this.consumed.add(token)
    return { ok: true, value: null }
  }
  async listVoidedPurchases(): Promise<PlayApiResult<PlayVoidedPurchase[]>> {
    if (this.voidedFails) return { ok: false, kind: 'transient', status: 503, message: 'down' }
    return { ok: true, value: this.voided }
  }
}

// ─────────────────────────── среда ───────────────────────────
export type Stores = {
  coin: Awaited<ReturnType<typeof createCoinPurchaseStore>>
  vip: Awaited<ReturnType<typeof createVipPurchaseStore>>
  bundle: Awaited<ReturnType<typeof createBundlePurchaseStore>>
  review: Awaited<ReturnType<typeof createPaymentReviewIssueStore>>
}
export type RealFulfill = PlayBillingServiceDeps['fulfill']

export type EnvOptions = {
  acceptTestPurchases?: boolean
  /** Позволява на теста да обгърне/замени начисляването (напр. инжектиран провал). Получава реалните функции. */
  wrapFulfill?: (real: RealFulfill) => RealFulfill
  newId?: () => string
}

export type Env = {
  dir: string
  dbPath: string
  db: DatabaseSync
  api: FakePlayApi
  service: PlayBillingService
  events: PlayCreditedEvent[]
  stores: Stores
  realFulfill: RealFulfill
  /** Създава НОВ service върху същата база (напр. за проверка на стартовото почистване). */
  makeService: (options?: EnvOptions) => Promise<PlayBillingService>
  close: () => Promise<void>
}

export async function createEnv(options: EnvOptions = {}): Promise<Env> {
  const dir = await mkdtemp(join(tmpdir(), 'belot-play-billing-check-'))
  const dbPath = join(dir, 'belot-v2.sqlite')
  await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true })
  db.exec('PRAGMA busy_timeout = 5000;')
  const coin = await createCoinPurchaseStore(dbPath)
  const vip = await createVipPurchaseStore(dbPath)
  const bundle = await createBundlePurchaseStore(dbPath)
  const review = await createPaymentReviewIssueStore(dbPath)
  const api = new FakePlayApi()
  const events: PlayCreditedEvent[] = []
  const realFulfill: RealFulfill = {
    coin: (p) => runFulfillment(() => coin.fulfillPaidPurchase(p)),
    vip: (p) => runFulfillment(() => vip.fulfillPaidPurchase(p)),
    bundle: (p) => runFulfillment(() => bundle.fulfillPaidPurchase(p)),
  }
  const opened: PlayBillingService[] = []
  let idCounter = 0
  const makeService = async (opts: EnvOptions = options): Promise<PlayBillingService> => {
    const service = await createPlayBillingService({
      databaseFilePath: dbPath,
      api,
      obfuscationKey: OBFUSCATION_KEY,
      acceptTestPurchases: opts.acceptTestPurchases === true,
      fulfill: opts.wrapFulfill === undefined ? realFulfill : opts.wrapFulfill(realFulfill),
      paymentReviewIssueStore: review,
      onCredited: (event) => events.push(event),
      newId: opts.newId ?? (() => `00000000-0000-4000-8000-${String(++idCounter).padStart(12, '0')}`),
      log: () => {},
    })
    opened.push(service)
    return service
  }
  const service = await makeService(options)

  // Продуктите се въвеждат оперативно (няма seed). Фикстури — НЕ са реални търговски стойности.
  const insertProduct = db.prepare(`INSERT INTO play_products (product_id, product_kind, package_ref, title, yellow_coins_amount, vip_days, reference_price_cents, status, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  insertProduct.run('pika_coin_pack_a', 'coin', 'pack_a', 'Пакет А', 1000, 0, 499, 'active', 1)
  insertProduct.run('pika_coin_pack_a_bonus', 'coin', 'pack_a_bonus', 'Пакет А + бонус', 1200, 0, 499, 'active', 2)
  insertProduct.run('pika_vip_30', 'vip', 'vip_30', 'VIP 30 дни', 0, 30, 999, 'active', 3)
  insertProduct.run('pika_bundle_starter', 'bundle', 'starter', 'Стартов пакет', 500, 7, 399, 'active', 4)
  insertProduct.run('pika_coin_old', 'coin', 'old', 'Стар пакет', 100, 0, 99, 'inactive', 5)

  return {
    dir, dbPath, db, api, service, events, realFulfill, makeService,
    stores: { coin, vip, bundle, review },
    close: async () => {
      for (const s of opened) s.close()
      coin.close(); vip.close(); bundle.close(); review.close(); db.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

export async function withEnv(options: EnvOptions, fn: (env: Env) => Promise<void>): Promise<void> {
  const env = await createEnv(options)
  try { await fn(env) } finally { await env.close() }
}

let profileCounter = 0
export function addProfile(env: Env, name: string): string {
  const profileId = `prof-${++profileCounter}`
  const accountId = `acc-${profileId}`
  env.db.prepare('INSERT OR IGNORE INTO accounts (account_id) VALUES (?)').run(accountId)
  env.db.prepare("INSERT INTO profiles (profile_id, account_id, profile_kind, display_name, normalized_display_name, status, is_temporary) VALUES (?, ?, 'human', ?, ?, 'active', 0)").run(profileId, accountId, name, name.toLowerCase())
  return profileId
}
export const balanceOf = (env: Env, profileId: string): number =>
  ((env.db.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number } | undefined)?.b) ?? 0
export const vipUntilOf = (env: Env, profileId: string): string | null =>
  ((env.db.prepare('SELECT active_until AS a FROM vip_status WHERE profile_id = ?').get(profileId) as { a: string } | undefined)?.a) ?? null

export type LedgerRow = { provider: string; status: string; hidden_at: string | null; credited_at: string | null; provider_checkout_session_id: string | null }
export const LEDGERS = ['coin_purchase_ledger', 'vip_purchase_ledger', 'bundle_purchase_ledger'] as const
export const ledgerRow = (env: Env, table: string, purchaseId: string): LedgerRow | undefined =>
  env.db.prepare(`SELECT provider, status, hidden_at, credited_at, provider_checkout_session_id FROM ${table} WHERE purchase_id = ?`).get(purchaseId) as LedgerRow | undefined
export type PlayRow = { state: string; purchase_token: string | null; order_id: string | null; consumed_at: string | null; credited_at: string | null; consume_attempts: number }
export const playRow = (env: Env, id: string): PlayRow =>
  env.db.prepare('SELECT state, purchase_token, order_id, consumed_at, credited_at, consume_attempts FROM play_purchases WHERE play_purchase_id = ?').get(id) as PlayRow

/** Брой ledger редове с дадения provider (и статус), общо за трите таблици. */
export function countLedger(env: Env, provider: string, status?: string): number {
  let total = 0
  for (const table of LEDGERS) {
    const row = (status === undefined
      ? env.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE provider = ?`).get(provider)
      : env.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE provider = ? AND status = ?`).get(provider, status)) as { n: number }
    total += Number(row.n)
  }
  return total
}

let tokenCounter = 0
/** prepare + „Google връща покупка“ (по подразбиране PURCHASED). */
export function startPurchase(env: Env, profileId: string, productId: string, overrides: Partial<PlayProductPurchase> = {}): { playPurchaseId: string; token: string } {
  const prepared = env.service.prepare(profileId, { productId })
  if (!prepared.ok) throw new Error(`prepare failed: ${prepared.code}`)
  const token = `token-${++tokenCounter}-${'x'.repeat(40)}`
  env.api.purchases.set(token, {
    purchaseState: 'PURCHASED',
    productIds: [productId],
    quantity: 1,
    orderId: `GPA.0000-0000-0000-${String(tokenCounter).padStart(5, '0')}`,
    obfuscatedAccountId: prepared.obfuscatedAccountId,
    obfuscatedProfileId: prepared.obfuscatedProfileId,
    testPurchase: false,
    regionCode: 'BG',
    acknowledged: false,
    consumed: false,
    ...overrides,
  })
  return { playPurchaseId: prepared.playPurchaseId, token }
}
export const reviewIssues = (env: Env): Array<{ checkout_session_id: string; issue_kind: string; provider: string; purchase_type: string; status: string; detail: string }> =>
  env.db.prepare('SELECT checkout_session_id, issue_kind, provider, purchase_type, status, detail FROM payment_review_issues ORDER BY first_seen_at').all() as never

/**
 * checkShopPromotionsFinalFixesStore.ts
 *
 * „Празнични оферти“, Етап 2 — финални корекции след независимия финансов одит
 * (store ниво, РЕАЛНИ store-ове върху мигрирана временна база, управляем часовник):
 *
 *   M2  изключен флаг: приключване на изтекли промоции без да се стартира насрочено;
 *       освобождаване на каталога; един таймер само при активна промоция с край;
 *       ръчното прекратяване не стартира насрочена промоция
 *   L1  присъединяване на осиротяла Stripe сесия: проверка на купувач, валута и
 *       сума ПРЕДИ записа; невалидна сесия не блокира по-късната валидна;
 *       без двойно начисляване
 *   L2  guarded attach на сесията във всички четири store-а (coin, VIP, bundle,
 *       shop_offer) + settleGuardedCheckoutAttach (прекратяване само на
 *       неприетата новосъздадена сесия) + resume на покупка с race
 */
import { DatabaseSync } from 'node:sqlite'
import type Stripe from 'stripe'
import { createAdminSettingsStore } from '../src/db/adminSettingsStore.js'
import { createCoinPackageStore } from '../src/db/coinPackageStore.js'
import { createCoinPurchaseStore } from '../src/db/coinPurchaseStore.js'
import { createShopBundlePackageStore } from '../src/db/shopBundlePackageStore.js'
import { createBundlePurchaseStore } from '../src/db/bundlePurchaseStore.js'
import { createVipPurchaseStore, VIP_PACKAGE_CATALOG, type VipPackageId } from '../src/db/vipPurchaseStore.js'
import { settleGuardedCheckoutAttach, type GuardedAttachResult } from '../src/shop/guardedCheckoutAttach.js'
import { resumeCoinPurchaseCheckout } from '../src/shop/resumeCoinPurchaseCheckout.js'
import { createShopOfferPurchaseStore, type ShopOfferTerms } from '../src/shopPromotions/shopOfferPurchaseStore.js'
import { createShopPromotionService } from '../src/shopPromotions/shopPromotionService.js'
import { createShopPromotionStore, type PromotionActor, type StoreResult } from '../src/shopPromotions/shopPromotionStore.js'
import type { ShopCatalogProduct } from '../src/shopPromotions/shopPricing.js'
import { createClock, createTempDatabase, createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsFinalFixesStore')
const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-1', displayName: 'Админ' }
const IMAGE = { content: Buffer.from('RIFF0000WEBPfake-image-bytes'), width: 100, height: 100 }

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
raw.exec('PRAGMA foreign_keys = ON;')
raw.exec('PRAGMA busy_timeout = 5000;')

function seedHuman(id: string): void {
  raw.exec(`INSERT INTO accounts (account_id, email, password_hash) VALUES ('acc-${id}', '${id}@example.test', 'x');`)
  raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name, account_id, profile_kind, status, is_temporary)
            VALUES ('${id}', 'Играч ${id}', 'играч ${id}', 'acc-${id}', 'human', 'active', 0);`)
}
raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('admin-1', 'admin-1', 'admin-1');`)
const BUYERS = Array.from({ length: 40 }, (_, i) => `buyer-${i + 1}`)
for (const id of BUYERS) seedHuman(id)
let buyerCursor = 0
const nextBuyer = (): string => BUYERS[buyerCursor++] ?? (() => { throw new Error('buyers exhausted') })()

const coinPackageStore = await createCoinPackageStore(databaseFilePath)
const bundlePackageStore = await createShopBundlePackageStore(databaseFilePath)
const settingsStore = await createAdminSettingsStore(databaseFilePath)
const coinPurchases = await createCoinPurchaseStore(databaseFilePath)
const vipPurchases = await createVipPurchaseStore(databaseFilePath)
const bundlePurchases = await createBundlePurchaseStore(databaseFilePath)
const offerPurchases = await createShopOfferPurchaseStore(databaseFilePath)

const seededCoin = coinPackageStore.upsertPackage({
  packageKey: '', title: 'Тест жълтици', description: 'd', yellowCoinsAmount: 1_000_000, priceCents: 1000,
  currency: 'EUR', status: 'active', sortOrder: 5, showInLobby: false, isTopOffer: false,
})
const seededBundle = bundlePackageStore.upsertPackage({
  packageKey: '', title: 'Тест пакет', description: 'd', yellowCoinsAmount: 500_000, vipDays: 10, priceCents: 2000,
  currency: 'EUR', status: 'active', sortOrder: 5, visualKey: null,
})
if (!seededCoin.ok || !seededBundle.ok) throw new Error('seed failed')
const COIN = seededCoin.package
const BUNDLE = seededBundle.package
const vipRegular = (id: VipPackageId): number => {
  const s = settingsStore.getSettings()
  return id === 'vip_30' ? s.vipPrice30DaysCents : id === 'vip_180' ? s.vipPrice180DaysCents : s.vipPrice365DaysCents
}

function readCatalog(): ShopCatalogProduct[] {
  const products: ShopCatalogProduct[] = []
  for (const p of coinPackageStore.listAdminPackages()) {
    if (p.status !== 'active') continue
    products.push({ category: 'coins', productId: p.packageId, title: p.title, regularPriceCents: p.priceCents, currency: p.currency.toUpperCase(), coinsAmount: p.yellowCoinsAmount, vipDays: 0 })
  }
  for (const id of Object.keys(VIP_PACKAGE_CATALOG) as VipPackageId[]) {
    products.push({ category: 'vip', productId: id, title: VIP_PACKAGE_CATALOG[id].title, regularPriceCents: vipRegular(id), currency: 'EUR', coinsAmount: 0, vipDays: VIP_PACKAGE_CATALOG[id].days })
  }
  for (const p of bundlePackageStore.listPublicPackages()) {
    products.push({ category: 'bundle', productId: p.packageId, title: p.title, regularPriceCents: p.priceCents, currency: p.currency.toUpperCase(), coinsAmount: p.yellowCoinsAmount, vipDays: p.vipDays })
  }
  return products
}

const clock = createClock('2027-03-01T10:00:00.000Z')
let enabled = true
const timers: Array<{ fn: () => void; ms: number; handle: object; cleared: boolean }> = []
const promoStore = await createShopPromotionStore(databaseFilePath, { getCatalog: readCatalog, now: clock.now })
const service = createShopPromotionService({
  store: promoStore,
  getCatalog: readCatalog,
  isEnabled: () => enabled,
  now: clock.now,
  hasActiveGameCommitment: () => false,
  setTimer: (fn, ms) => {
    const entry = { fn, ms, handle: {}, cleared: false }
    timers.push(entry)
    return entry.handle
  },
  clearTimer: (handle) => {
    const entry = timers.find((candidate) => candidate.handle === handle)
    if (entry !== undefined) entry.cleared = true
  },
})
const liveTimers = () => timers.filter((entry) => !entry.cleared)
coinPurchases.setPurchasePricingResolver((p) => service.resolvePurchasePricing(p))
vipPurchases.setPurchasePricingResolver((p) => service.resolvePurchasePricing(p))
bundlePurchases.setPurchasePricingResolver((p) => service.resolvePurchasePricing(p))

function ok<T>(result: StoreResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: отказ ${result.reason}: ${result.message} ${(result.details ?? []).join('; ')}`)
  return result.value
}
const hour = 3_600_000
const isoIn = (ms: number): string => new Date(clock.now().getTime() + ms).toISOString()
function activateCampaign(name: string, rules: Record<string, unknown>, startsInMs: number | null, endsInMs: number | null): string {
  const created = ok(promoStore.createDiscountCampaign({
    name, rules,
    ...(startsInMs === null ? {} : { startsAt: isoIn(startsInMs) }),
    ...(endsInMs === null ? {} : { endsAt: isoIn(endsInMs) }),
  }, ADMIN), `create ${name}`)
  ok(promoStore.setDiscountCampaignImage(created.campaignId, IMAGE, ADMIN), 'image')
  ok(promoStore.activateDiscountCampaign(created.campaignId, ADMIN), `activate ${name}`)
  return created.campaignId
}
const statusOf = (table: string, idColumn: string, id: string): string =>
  (raw.prepare(`SELECT status FROM ${table} WHERE ${idColumn} = ?`).get(id) as { status: string }).status
const campaignStatus = (id: string): string => statusOf('shop_discount_campaigns', 'campaign_id', id)
const wallet = (profileId: string): number =>
  ((raw.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number } | undefined)?.b) ?? 0
const coinPrice = (): number => (raw.prepare('SELECT price_cents AS p FROM coin_packages WHERE package_id = ?').get(COIN.packageId) as { p: number }).p
function catalogEditAllowed(): { allowed: boolean; error: string } {
  try {
    raw.prepare('UPDATE coin_packages SET price_cents = price_cents + 1 WHERE package_id = ?').run(COIN.packageId)
    return { allowed: true, error: '' }
  } catch (error) {
    return { allowed: false, error: error instanceof Error ? error.message : String(error) }
  }
}

// ═══ M2. Изключен флаг ═══

await t.check('[M2-1] изтекла активна кампания при изключен флаг се приключва; насрочената НЕ се стартира; каталогът се освобождава', () => {
  enabled = true
  const first = activateCampaign('M2 първа', { globalPercent: 10 }, null, hour)
  service.invalidate()
  t.assertEqual(campaignStatus(first), 'active', 'първата е активна')
  const locked = catalogEditAllowed()
  t.assert(!locked.allowed && locked.error.includes('shop_promotion_catalog_locked'), `каталогът е заключен докато кампанията е активна: ${JSON.stringify(locked)}`)

  const second = activateCampaign('M2 втора (насрочена)', { globalPercent: 15 }, 2 * hour, 3 * hour)
  t.assertEqual(campaignStatus(second), 'scheduled', 'втората е насрочена')

  // Флагът се изключва; времето стига до края на първата И до началото на втората.
  enabled = false
  clock.advanceMs(2.5 * hour)
  service.settleWhileDisabled()

  t.assertEqual(campaignStatus(first), 'finished', 'изтеклата е приключена и при изключен флаг')
  t.assertEqual(campaignStatus(second), 'scheduled', 'насрочената НЕ е стартирана при изключен флаг')
  const released = catalogEditAllowed()
  t.assert(released.allowed, `каталогът е освободен след приключването: ${released.error}`)
  const historyEnds = (raw.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE promotion_id = ? AND event_kind = 'promotion_end'`).get(first) as { c: number }).c
  t.assert(historyEnds > 0, 'ценовата история има promotion_end за приключената кампания')
  t.assertEqual(service.getPublicState(), { discount: null, discountReferences: [], offers: [] }, 'нищо публично при изключен флаг')
  t.assertEqual(service.resolvePurchasePricing({ category: 'coins', productId: COIN.packageId, title: 't', regularPriceCents: 1000, currency: 'EUR', coinsAmount: 1, vipDays: 0 }).promotionId, null, 'без промо цена при изключен флаг')
  // Изчистване за следващите проверки: втората се връща в чернова и се изтрива.
  ok(promoStore.unscheduleDiscountCampaign(second, ADMIN), 'unschedule')
})

await t.check('[M2-2] един таймер до края на активната промоция при изключен флаг; при стартиране на таймера се приключва; без промоции — без таймер', () => {
  enabled = true
  const live = activateCampaign('M2 таймер', { globalPercent: 10 }, null, hour)
  service.invalidate()
  enabled = false
  const before = timers.length
  service.settleWhileDisabled()
  const armed = liveTimers().filter((entry) => timers.indexOf(entry) >= before)
  t.assertEqual(armed.length, 1, 'точно един жив таймер за изключен флаг')
  t.assert(armed[0]!.ms >= hour - 1000 && armed[0]!.ms <= hour + 1000, `таймерът е до края на кампанията: ${armed[0]!.ms} ms`)
  t.assertEqual(campaignStatus(live), 'active', 'още активна преди края')

  clock.advanceMs(hour + 5_000)
  armed[0]!.cleared = true // таймерът е „изстрелян“ (setTimeout вече не е жив)
  armed[0]!.fn()
  t.assertEqual(campaignStatus(live), 'finished', 'таймерът приключва изтеклата кампания')
  t.assertEqual(liveTimers().filter((entry) => timers.indexOf(entry) >= before).length, 0, 'без активни промоции — няма нов таймер')

  // Повторно извикване без промоции: нито таймер, нито грешка.
  const countBefore = timers.length
  service.settleWhileDisabled()
  t.assertEqual(timers.length, countBefore, 'без активна промоция не се насрочва таймер')
})

await t.check('[M2-3] ръчното прекратяване при изключен флаг (store) работи и не стартира дължима насрочена промоция; включването на флага приключва ръчно', () => {
  enabled = true
  const running = activateCampaign('M2 ръчна', { globalPercent: 10 }, null, 1 * hour)
  service.invalidate()
  const queued = activateCampaign('M2 следваща', { globalPercent: 20 }, 1 * hour, 2 * hour)
  enabled = false
  // Прекратяване на още активната кампания
  const stopped = promoStore.stopDiscountCampaign(running, ADMIN)
  t.assert(stopped.ok, JSON.stringify(stopped))
  t.assertEqual(campaignStatus(running), 'stopped', 'прекратена')
  service.invalidate()
  // Времето минава над началото на насрочената; още един stop (грешен ред) не я стартира като страничен ефект
  clock.advanceMs(1.5 * hour)
  const again = promoStore.stopDiscountCampaign(running, ADMIN)
  t.assert(!again.ok, 'повторен stop е отказ (не е активна)')
  t.assertEqual(campaignStatus(queued), 'scheduled', 'насрочената остава насрочена — stop не стартира нищо')
  ok(promoStore.unscheduleDiscountCampaign(queued, ADMIN), 'cleanup')
})

// ═══ L1. Осиротяла сесия ═══

let offerSeq = 0
function newOffer(coins: number, vipDays: number, priceCents: number): ShopOfferTerms {
  const previouslyEnabled = enabled
  enabled = true
  offerSeq += 1
  const created = ok(promoStore.createBannerOffer({ name: `L1 оферта ${offerSeq}`, coinsAmount: coins, vipDays, priceCents }, ADMIN), 'offer')
  ok(promoStore.setBannerOfferImage(created.offerId, IMAGE, ADMIN), 'image')
  ok(promoStore.activateBannerOffer(created.offerId, ADMIN), 'activate')
  service.invalidate()
  const purchasable = service.assertOfferPurchasable(created.offerId)
  if (!purchasable.ok) throw new Error(`офертата не е за покупка: ${purchasable.reason}`)
  const o = purchasable.offer
  enabled = previouslyEnabled
  return { offerId: o.offerId, name: o.name, coinsAmount: o.coinsAmount, vipDays: o.vipDays, priceCents: o.priceCents, currency: o.currency }
}
function pendingOffer(profileId: string, offer: ShopOfferTerms) {
  const result = offerPurchases.createPendingPurchase(profileId, offer, offer.priceCents)
  if (!result.ok) throw new Error(JSON.stringify(result))
  return result.purchase
}
const offerLedger = (purchaseId: string) => raw.prepare('SELECT status, provider_checkout_session_id AS session, credited_at FROM shop_offer_purchase_ledger WHERE purchase_id = ?').get(purchaseId) as { status: string; session: string | null; credited_at: string | null }
function fulfillOrphan(sessionId: string, purchaseId: string, amount: number, over: Partial<{ currency: string; profile: string | undefined }> = {}) {
  return offerPurchases.fulfillPaidPurchase({
    checkoutSessionId: sessionId,
    purchaseId,
    stripePaymentStatus: 'paid',
    stripeCurrency: over.currency ?? 'eur',
    stripeAmountTotalCents: amount,
    ...('profile' in over ? (over.profile === undefined ? {} : { metadataProfileId: over.profile }) : {}),
  })
}

await t.check('[L1-1] грешна сума при осиротяла сесия → отказ, сесията НЕ се записва, без кредит; по-късната вярна сесия се присъединява', () => {
  const buyer = nextBuyer()
  const offer = newOffer(250_000, 0, 399)
  const p = pendingOffer(buyer, offer)
  const bad = fulfillOrphan('cs_orphan_bad_amount', p.purchaseId, 398, { profile: buyer })
  t.assert(!bad.ok && bad.reason === 'amount_mismatch', JSON.stringify(bad))
  t.assertEqual(offerLedger(p.purchaseId).session, null, 'невалидната сесия не е записана')
  t.assertEqual(wallet(buyer), 0, 'без кредит')
  // Повторение на невалидната сесия — пак отказ, пак незаписана
  const badAgain = fulfillOrphan('cs_orphan_bad_amount', p.purchaseId, 398, { profile: buyer })
  t.assert(!badAgain.ok && badAgain.reason === 'amount_mismatch', 'повторение')
  t.assertEqual(offerLedger(p.purchaseId).session, null, 'пак незаписана')

  const good = fulfillOrphan('cs_orphan_good', p.purchaseId, 399, { profile: buyer })
  t.assert(good.ok && !good.alreadyCredited, JSON.stringify(good))
  t.assertEqual(offerLedger(p.purchaseId).session, 'cs_orphan_good', 'вярната сесия е присъединена след отхвърлената')
  t.assertEqual(wallet(buyer), 250_000, 'кредит точно веднъж')
})

await t.check('[L1-2] грешна валута → отказ преди записа; вярната сесия след това минава', () => {
  const buyer = nextBuyer()
  const offer = newOffer(100_000, 0, 299)
  const p = pendingOffer(buyer, offer)
  const bad = fulfillOrphan('cs_orphan_bad_ccy', p.purchaseId, 299, { currency: 'usd', profile: buyer })
  t.assert(!bad.ok && bad.reason === 'currency_mismatch', JSON.stringify(bad))
  t.assertEqual(offerLedger(p.purchaseId).session, null, 'незаписана')
  const good = fulfillOrphan('cs_orphan_good_ccy', p.purchaseId, 299, { profile: buyer })
  t.assert(good.ok, JSON.stringify(good))
  t.assertEqual(wallet(buyer), 100_000, 'кредит веднъж')
})

await t.check('[L1-3] идентичност: липсващ или чужд metadata.profileId → purchase_id_mismatch, без запис и кредит', () => {
  const buyer = nextBuyer()
  const other = nextBuyer()
  const offer = newOffer(120_000, 0, 349)
  const p = pendingOffer(buyer, offer)
  const missing = fulfillOrphan('cs_orphan_nometa', p.purchaseId, 349, { profile: undefined })
  t.assert(!missing.ok && missing.reason === 'purchase_id_mismatch', JSON.stringify(missing))
  const foreign = fulfillOrphan('cs_orphan_foreign', p.purchaseId, 349, { profile: other })
  t.assert(!foreign.ok && foreign.reason === 'purchase_id_mismatch', JSON.stringify(foreign))
  const empty = fulfillOrphan('cs_orphan_empty', p.purchaseId, 349, { profile: '' })
  t.assert(!empty.ok && empty.reason === 'purchase_id_mismatch', JSON.stringify(empty))
  t.assertEqual(offerLedger(p.purchaseId).session, null, 'нищо не е записано')
  t.assertEqual([wallet(buyer), wallet(other)], [0, 0], 'без кредит на никого')
  const good = fulfillOrphan('cs_orphan_owner', p.purchaseId, 349, { profile: buyer })
  t.assert(good.ok, JSON.stringify(good))
  t.assertEqual([wallet(buyer), wallet(other)], [120_000, 0], 'само купувачът получава')
})

await t.check('[L1-4] две валидни осиротели сесии за един ред: първата присъединява и кредитира, втората не презаписва и не кредитира; повторение е идемпотентно', () => {
  const buyer = nextBuyer()
  const offer = newOffer(200_000, 3, 499)
  const p = pendingOffer(buyer, offer)
  const first = fulfillOrphan('cs_orphan_first', p.purchaseId, 499, { profile: buyer })
  t.assert(first.ok && !first.alreadyCredited, JSON.stringify(first))
  const second = fulfillOrphan('cs_orphan_second', p.purchaseId, 499, { profile: buyer })
  t.assert(!second.ok && second.reason === 'purchase_not_found', JSON.stringify(second))
  const repeat = fulfillOrphan('cs_orphan_first', p.purchaseId, 499, { profile: buyer })
  t.assert(repeat.ok && repeat.alreadyCredited, JSON.stringify(repeat))
  t.assertEqual(offerLedger(p.purchaseId).session, 'cs_orphan_first', 'първата остава')
  t.assertEqual(wallet(buyer), 200_000, 'без двойно начисляване')
  const grants = (raw.prepare('SELECT COUNT(*) AS c FROM vip_grants WHERE offer_purchase_id = ?').get(p.purchaseId) as { c: number }).c
  t.assertEqual(grants, 1, 'един VIP grant')
})

// ═══ L2. Guarded attach във всички store-ове ═══

type Adapter = {
  name: string
  create(profileId: string): { purchaseId: string }
  attach(purchaseId: string, sessionId: string, expectedPrevious: string | null): GuardedAttachResult<{ status: string; providerCheckoutSessionId: string | null }>
  cancel(sessionId: string): void
  retire(purchaseId: string): boolean
  get(purchaseId: string): { status: string; providerCheckoutSessionId: string | null } | null
}
function must<T>(result: { ok: boolean } & Record<string, unknown>, label: string): T {
  if (!result.ok) throw new Error(`${label}: ${JSON.stringify(result)}`)
  return result as unknown as T
}
enabled = false // за L2 — редовни цени
const adapters: Adapter[] = [
  {
    name: 'coin',
    create: (profileId) => must<{ purchase: { purchaseId: string } }>(coinPurchases.createPendingPurchase(profileId, COIN.packageId, null, { expectedPriceCents: coinPrice() }), 'coin').purchase,
    attach: (id, s, prev) => coinPurchases.attachCheckoutSessionGuarded(id, s, prev),
    cancel: (s) => coinPurchases.markPurchaseCanceledByCheckoutSessionId(s),
    retire: (id) => coinPurchases.retirePendingPurchase(id),
    get: (id) => coinPurchases.getPurchaseById(id),
  },
  {
    name: 'vip',
    create: (profileId) => must<{ purchase: { purchaseId: string } }>(vipPurchases.createPendingPurchase(profileId, 'vip_30', vipRegular('vip_30'), null, { expectedPriceCents: vipRegular('vip_30') }), 'vip').purchase,
    attach: (id, s, prev) => vipPurchases.attachCheckoutSessionGuarded(id, s, prev),
    cancel: (s) => vipPurchases.markPurchaseCanceledByCheckoutSessionId(s),
    retire: (id) => vipPurchases.retirePendingPurchase(id),
    get: (id) => vipPurchases.getPurchaseById(id),
  },
  {
    name: 'bundle',
    create: (profileId) => must<{ purchase: { purchaseId: string } }>(bundlePurchases.createPendingPurchase(profileId, BUNDLE.packageId, null, { expectedPriceCents: 2000 }), 'bundle').purchase,
    attach: (id, s, prev) => bundlePurchases.attachCheckoutSessionGuarded(id, s, prev),
    cancel: (s) => bundlePurchases.markPurchaseCanceledByCheckoutSessionId(s),
    retire: (id) => bundlePurchases.retirePendingPurchase(id),
    get: (id) => bundlePurchases.getPurchaseById(id),
  },
  {
    name: 'shop_offer',
    create: (profileId) => pendingOffer(profileId, newOffer(50_000, 0, 199)),
    attach: (id, s, prev) => offerPurchases.attachCheckoutSessionGuarded(id, s, prev),
    cancel: (s) => offerPurchases.markPurchaseCanceledByCheckoutSessionId(s),
    retire: (id) => offerPurchases.retirePendingPurchase(id),
    get: (id) => offerPurchases.getPurchaseById(id),
  },
]
enabled = false

for (const a of adapters) {
  await t.check(`[L2-${a.name}] guarded attach: успех, същата сесия, конкурентна друга сесия, замяна на изтекла, остаряла очаквана, canceled, скрит ред, липсващ ред`, () => {
    const profile = nextBuyer()
    const p = a.create(profile)
    const S = (n: number) => `cs_${a.name}_${n}_${profile}`

    // успешно присъединена
    const r1 = a.attach(p.purchaseId, S(1), null)
    t.assert(r1.ok && r1.purchase.providerCheckoutSessionId === S(1), `успех: ${JSON.stringify(r1)}`)
    // вече присъединена същата валидна сесия (преизползване на отворена сесия)
    const r2 = a.attach(p.purchaseId, S(1), S(1))
    t.assert(r2.ok && r2.purchase.providerCheckoutSessionId === S(1), `същата сесия: ${JSON.stringify(r2)}`)
    const r2b = a.attach(p.purchaseId, S(1), null)
    t.assert(r2b.ok, `същата сесия е идемпотентна и при „очаквана null“: ${JSON.stringify(r2b)}`)
    // конкурентно присъединена ДРУГА сесия — отказ, редът пази първата
    const r3 = a.attach(p.purchaseId, S(2), null)
    t.assert(!r3.ok && r3.reason === 'session_conflict', `конфликт: ${JSON.stringify(r3)}`)
    t.assertEqual(a.get(p.purchaseId)?.providerCheckoutSessionId, S(1), 'първата сесия не е презаписана')
    // остаряла очаквана предишна (null), докато редът вече има сесия
    const r4 = a.attach(p.purchaseId, S(3), 'cs_някоя_друга')
    t.assert(!r4.ok && r4.reason === 'session_conflict', `остаряла очаквана: ${JSON.stringify(r4)}`)
    // замяна на изтекла: очакваната предишна = текущата
    const r5 = a.attach(p.purchaseId, S(4), S(1))
    t.assert(r5.ok && r5.purchase.providerCheckoutSessionId === S(4), `замяна на изтекла: ${JSON.stringify(r5)}`)
    // canceled ред
    a.cancel(S(4))
    const r6 = a.attach(p.purchaseId, S(5), S(4))
    t.assert(!r6.ok && r6.reason === 'not_pending', `canceled: ${JSON.stringify(r6)}`)
    t.assertEqual(a.get(p.purchaseId)?.providerCheckoutSessionId, S(4), 'canceled редът не е променен')

    // скрит (retired) pending ред
    const hiddenProfile = nextBuyer()
    const h = a.create(hiddenProfile)
    t.assert(a.retire(h.purchaseId), 'retire')
    const r7 = a.attach(h.purchaseId, `cs_${a.name}_hidden`, null)
    t.assert(!r7.ok && r7.reason === 'not_pending', `скрит: ${JSON.stringify(r7)}`)
    t.assertEqual(a.get(h.purchaseId)?.providerCheckoutSessionId, null, 'скритият ред не е получил сесия')

    // липсващ ред
    const r8 = a.attach('няма-такава-покупка', 'cs_x', null)
    t.assert(!r8.ok && r8.reason === 'not_found', `липсващ: ${JSON.stringify(r8)}`)
  })
}

await t.check('[L2-paid] платен ред не приема нова сесия (not_pending) и не се променя', () => {
  const buyer = nextBuyer()
  const offer = newOffer(60_000, 0, 249)
  const p = pendingOffer(buyer, offer)
  const attached = offerPurchases.attachCheckoutSessionGuarded(p.purchaseId, 'cs_paid_row', null)
  t.assert(attached.ok, 'attach')
  const paid = offerPurchases.fulfillPaidPurchase({
    checkoutSessionId: 'cs_paid_row', purchaseId: p.purchaseId, stripePaymentStatus: 'paid', stripeCurrency: 'eur', stripeAmountTotalCents: 249,
  })
  t.assert(paid.ok, JSON.stringify(paid))
  const late = offerPurchases.attachCheckoutSessionGuarded(p.purchaseId, 'cs_after_paid', 'cs_paid_row')
  t.assert(!late.ok && late.reason === 'not_pending', JSON.stringify(late))
  t.assertEqual(offerLedger(p.purchaseId).session, 'cs_paid_row', 'сесията на платения ред е непроменена')
})

// ─── settleGuardedCheckoutAttach: какво се прекратява в Stripe ───

function fakeStripe(options: { failExpire?: boolean } = {}): { stripe: Pick<Stripe, 'checkout'>; expired: string[] } {
  const expired: string[] = []
  const stripe = {
    checkout: {
      sessions: {
        expire: async (id: string) => {
          if (options.failExpire === true) throw new Error('stripe down')
          expired.push(id)
          return {} as Stripe.Checkout.Session
        },
      },
    },
  } as unknown as Pick<Stripe, 'checkout'>
  return { stripe, expired }
}
const snap = (status: string, session: string | null) => ({ status, providerCheckoutSessionId: session })

await t.check('[L2-settle-1] успешен запис → без прекратяване; връща покупката', async () => {
  const { stripe, expired } = fakeStripe()
  const result = await settleGuardedCheckoutAttach({
    stripe, session: { id: 'cs_new' }, reused: false, purchaseId: 'p1', logLabel: 'test',
    attach: () => ({ ok: true, purchase: snap('pending', 'cs_new') }),
  })
  t.assert(result.ok && result.purchase.providerCheckoutSessionId === 'cs_new', JSON.stringify(result))
  t.assertEqual(expired, [], 'нищо не е прекратено')
})

await t.check('[L2-settle-2] новосъздадена сесия, която редът не е приел → 409 без URL и сесията се прекратява (canceled / конфликт / липсващ)', async () => {
  for (const failure of [
    { reason: 'not_pending' as const, purchase: snap('canceled', 'cs_old') },
    { reason: 'session_conflict' as const, purchase: snap('pending', 'cs_other') },
    { reason: 'not_found' as const, purchase: null },
  ]) {
    const { stripe, expired } = fakeStripe()
    const result = await settleGuardedCheckoutAttach({
      stripe, session: { id: 'cs_new' }, reused: false, purchaseId: 'p1', logLabel: 'test',
      attach: () => ({ ok: false, ...failure }),
    })
    t.assert(!result.ok && result.status === 409 && result.code === 'checkout_session_not_recorded', JSON.stringify(result))
    t.assertEqual(expired, ['cs_new'], `прекратена точно новата сесия (${failure.reason})`)
  }
})

await t.check('[L2-settle-3] НЕ се прекратява валидна сесия: преизползвана отворена сесия, или сесия, закачена към реда от конкурентна заявка', async () => {
  const reusedRun = fakeStripe()
  const reused = await settleGuardedCheckoutAttach({
    stripe: reusedRun.stripe, session: { id: 'cs_open' }, reused: true, purchaseId: 'p1', logLabel: 'test',
    attach: () => ({ ok: false, reason: 'not_pending', purchase: snap('pending', 'cs_open') }),
  })
  t.assert(!reused.ok, 'отказ')
  t.assertEqual(reusedRun.expired, [], 'преизползвана сесия не се прекратява')

  const ownedRun = fakeStripe()
  const owned = await settleGuardedCheckoutAttach({
    stripe: ownedRun.stripe, session: { id: 'cs_same' }, reused: false, purchaseId: 'p1', logLabel: 'test',
    attach: () => ({ ok: false, reason: 'not_pending', purchase: snap('paid', 'cs_same') }),
  })
  t.assert(!owned.ok, 'отказ')
  t.assertEqual(ownedRun.expired, [], 'сесия, която редът вече държи, не се прекратява')
})

await t.check('[L2-settle-4] грешка при прекратяването не хвърля — пак 409 (без URL)', async () => {
  const { stripe } = fakeStripe({ failExpire: true })
  const result = await settleGuardedCheckoutAttach({
    stripe, session: { id: 'cs_new' }, reused: false, purchaseId: 'p1', logLabel: 'test',
    attach: () => ({ ok: false, reason: 'session_conflict', purchase: snap('pending', 'cs_other') }),
  })
  t.assert(!result.ok && result.status === 409, JSON.stringify(result))
})

// ─── resume на покупка на монети със състезание ───

await t.check('[L2-resume] resume: докато Stripe създава нова сесия редът става canceled → 409 checkout_session_not_recorded, нова сесия прекратена, без URL', async () => {
  const buyer = nextBuyer()
  const created = must<{ purchase: { purchaseId: string } }>(coinPurchases.createPendingPurchase(buyer, COIN.packageId, null, { expectedPriceCents: coinPrice() }), 'coin')
  const purchaseId = created.purchase.purchaseId
  const attached = coinPurchases.attachCheckoutSessionGuarded(purchaseId, 'cs_resume_old', null)
  t.assert(attached.ok, 'старата сесия е записана')

  const expired: string[] = []
  const stripe = {
    checkout: {
      sessions: {
        retrieve: async (id: string) => ({ id, status: 'expired', url: null }) as unknown as Stripe.Checkout.Session,
        create: async () => {
          // Състезание: докато Stripe създава сесията, редът е прекратен (expired webhook на старата).
          coinPurchases.markPurchaseCanceledByCheckoutSessionId('cs_resume_old')
          return { id: 'cs_resume_new', url: 'https://checkout.mock.test/pay/cs_resume_new', status: 'open' } as unknown as Stripe.Checkout.Session
        },
        expire: async (id: string) => { expired.push(id); return {} as Stripe.Checkout.Session },
      },
    },
  } as unknown as Pick<Stripe, 'checkout'>

  const result = await resumeCoinPurchaseCheckout({
    store: coinPurchases, stripe, purchaseId, profileId: buyer,
    successUrl: 'http://localhost/success', cancelUrl: 'http://localhost/cancel',
  })
  t.assert(!result.ok && result.status === 409 && result.code === 'checkout_session_not_recorded', JSON.stringify(result))
  t.assertEqual(expired, ['cs_resume_new'], 'новата неизползвана сесия е прекратена')
  t.assertEqual(coinPurchases.getPurchaseById(purchaseId)?.providerCheckoutSessionId, 'cs_resume_old', 'редът не е получил непотвърдената сесия')
})

await t.check('[L2-resume-ok] resume без състезание → записва сесията и връща URL', async () => {
  const buyer = nextBuyer()
  const created = must<{ purchase: { purchaseId: string } }>(coinPurchases.createPendingPurchase(buyer, COIN.packageId, null, { expectedPriceCents: coinPrice() }), 'coin')
  const purchaseId = created.purchase.purchaseId
  coinPurchases.attachCheckoutSessionGuarded(purchaseId, 'cs_resume_ok_old', null)
  const expired: string[] = []
  const stripe = {
    checkout: {
      sessions: {
        retrieve: async (id: string) => ({ id, status: 'expired', url: null }) as unknown as Stripe.Checkout.Session,
        create: async () => ({ id: 'cs_resume_ok_new', url: 'https://checkout.mock.test/pay/cs_resume_ok_new', status: 'open' }) as unknown as Stripe.Checkout.Session,
        expire: async (id: string) => { expired.push(id); return {} as Stripe.Checkout.Session },
      },
    },
  } as unknown as Pick<Stripe, 'checkout'>
  const result = await resumeCoinPurchaseCheckout({
    store: coinPurchases, stripe, purchaseId, profileId: buyer,
    successUrl: 'http://localhost/success', cancelUrl: 'http://localhost/cancel',
  })
  t.assert(result.ok && result.checkoutUrl.endsWith('cs_resume_ok_new'), JSON.stringify(result))
  t.assertEqual(expired, [], 'нищо не е прекратено')
  t.assertEqual(coinPurchases.getPurchaseById(purchaseId)?.providerCheckoutSessionId, 'cs_resume_ok_new', 'сесията е записана')
})

service.dispose()
for (const closable of [offerPurchases, coinPurchases, vipPurchases, bundlePurchases, settingsStore, coinPackageStore, bundlePackageStore, promoStore]) {
  try { closable.close() } catch { /* вече затворен */ }
}
raw.close()
await cleanup().catch(() => undefined)
t.finish()

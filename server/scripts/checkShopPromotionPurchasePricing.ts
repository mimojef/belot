/**
 * checkShopPromotionPurchasePricing.ts
 *
 * „Празнични оферти“, Етап 2 — отстъпки в съществуващия магазин (store ниво,
 * РЕАЛНИ store-ове върху мигрирана временна база, управляем часовник):
 *   • обикновени покупки без промоции (флагът изключен / без кампания);
 *   • намалени жълтици, VIP и пакети; снимка в ledger: крайна цена, редовна цена,
 *     promotion_id, жълтици, VIP дни, валута, получател;
 *   • подаръци с намаление;
 *   • остаряла и манипулирана клиентска цена; липсваща expectedPriceCents;
 *   • покупка точно при изтичане на кампанията;
 *   • повторно ползване на pending ред; остарял pending ред след край/спиране;
 *   • финална проверка преди нова сесия (isPurchaseOfferCurrent);
 *   • флаг изключен при активна кампания → редовна цена.
 */
import { DatabaseSync } from 'node:sqlite'
import { createAdminSettingsStore } from '../src/db/adminSettingsStore.js'
import { createCoinPackageStore } from '../src/db/coinPackageStore.js'
import { createCoinPurchaseStore } from '../src/db/coinPurchaseStore.js'
import { createShopBundlePackageStore } from '../src/db/shopBundlePackageStore.js'
import { createBundlePurchaseStore } from '../src/db/bundlePurchaseStore.js'
import { createVipPurchaseStore, VIP_PACKAGE_CATALOG, type VipPackageId } from '../src/db/vipPurchaseStore.js'
import { parseExpectedPriceCents, evaluateExpectedPrice } from '../src/shopPromotions/purchasePricing.js'
import { createShopPromotionService } from '../src/shopPromotions/shopPromotionService.js'
import { createShopPromotionStore, type PromotionActor, type StoreResult } from '../src/shopPromotions/shopPromotionStore.js'
import type { ShopCatalogProduct } from '../src/shopPromotions/shopPricing.js'
import { createClock, createTempDatabase, createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionPurchasePricing')
const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-1', displayName: 'Админ' }

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
raw.exec('PRAGMA foreign_keys = ON;')

function seedProfile(id: string, human = false): void {
  if (human) {
    raw.exec(`INSERT INTO accounts (account_id, email, password_hash) VALUES ('acc-${id}', '${id}@example.test', 'x');`)
    raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name, account_id, profile_kind, status, is_temporary)
              VALUES ('${id}', 'Играч ${id}', 'играч ${id}', 'acc-${id}', 'human', 'active', 0);`)
  } else {
    raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('${id}', '${id}', '${id}');`)
  }
}
seedProfile('admin-1')
seedProfile('buyer-1', true)
seedProfile('buyer-2', true)
seedProfile('buyer-3', true)
seedProfile('friend-1', true)

const coinPackageStore = await createCoinPackageStore(databaseFilePath)
const bundlePackageStore = await createShopBundlePackageStore(databaseFilePath)
const settingsStore = await createAdminSettingsStore(databaseFilePath)
const coinPurchases = await createCoinPurchaseStore(databaseFilePath)
const vipPurchases = await createVipPurchaseStore(databaseFilePath)
const bundlePurchases = await createBundlePurchaseStore(databaseFilePath)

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
const VIP_REGULAR = (id: VipPackageId): number => {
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
    products.push({ category: 'vip', productId: id, title: VIP_PACKAGE_CATALOG[id].title, regularPriceCents: VIP_REGULAR(id), currency: 'EUR', coinsAmount: 0, vipDays: VIP_PACKAGE_CATALOG[id].days })
  }
  for (const p of bundlePackageStore.listPublicPackages()) {
    products.push({ category: 'bundle', productId: p.packageId, title: p.title, regularPriceCents: p.priceCents, currency: p.currency.toUpperCase(), coinsAmount: p.yellowCoinsAmount, vipDays: p.vipDays })
  }
  return products
}

const clock = createClock('2027-01-10T10:00:00.000Z')
let enabled = true
const promoStore = await createShopPromotionStore(databaseFilePath, { getCatalog: readCatalog, now: clock.now })
const service = createShopPromotionService({
  store: promoStore,
  getCatalog: readCatalog,
  isEnabled: () => enabled,
  now: clock.now,
  hasActiveGameCommitment: () => false,
  setTimer: () => ({}),
  clearTimer: () => undefined,
})
coinPurchases.setPurchasePricingResolver((p) => service.resolvePurchasePricing(p))
vipPurchases.setPurchasePricingResolver((p) => service.resolvePurchasePricing(p))
bundlePurchases.setPurchasePricingResolver((p) => service.resolvePurchasePricing(p))

const IMAGE = { content: Buffer.from('RIFF0000WEBPfake-image-bytes'), width: 100, height: 100 }
function ok<T>(result: StoreResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: отказ ${result.reason}: ${result.message} ${(result.details ?? []).join('; ')}`)
  return result.value
}
function startCampaign(name: string, rules: Record<string, unknown>, endsAt?: string): string {
  const created = ok(promoStore.createDiscountCampaign({ name, rules, ...(endsAt ? { endsAt } : {}) }, ADMIN), `create ${name}`)
  ok(promoStore.setDiscountCampaignImage(created.campaignId, IMAGE, ADMIN), 'image')
  ok(promoStore.activateDiscountCampaign(created.campaignId, ADMIN), `activate ${name}`)
  service.invalidate()
  return created.campaignId
}
function stopCampaign(id: string): void {
  ok(promoStore.stopDiscountCampaign(id, ADMIN), 'stop')
  service.invalidate()
}
const count = (table: string): number => (raw.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c
function ledgerRow(table: string, purchaseId: string): Record<string, unknown> {
  return raw.prepare(`SELECT * FROM ${table} WHERE purchase_id = ?`).get(purchaseId) as Record<string, unknown>
}

// ═══ 1. Обикновени покупки без промоции ═══

await t.check('[1] без кампания: монети/VIP/пакет по редовна цена; promotion_id = NULL, редовната цена е записана', () => {
  const coin = coinPurchases.createPendingPurchase('buyer-1', COIN.packageId, null, { expectedPriceCents: 1000 })
  t.assert(coin.ok && coin.purchase.priceCents === 1000 && coin.purchase.promotionId === null && coin.purchase.regularPriceCents === 1000, JSON.stringify(coin))
  const vip = vipPurchases.createPendingPurchase('buyer-1', 'vip_30', VIP_REGULAR('vip_30'), null, { expectedPriceCents: VIP_REGULAR('vip_30') })
  t.assert(vip.ok && vip.purchase.priceCents === VIP_REGULAR('vip_30') && vip.purchase.promotionId === null, JSON.stringify(vip))
  const bundle = bundlePurchases.createPendingPurchase('buyer-1', BUNDLE.packageId, null, { expectedPriceCents: 2000 })
  t.assert(bundle.ok && bundle.purchase.priceCents === 2000 && bundle.purchase.promotionId === null && bundle.purchase.regularPriceCents === 2000, JSON.stringify(bundle))
})

await t.check('[2] стар клиент (без expectedPriceCents) без кампания → позволено (съвместимост)', () => {
  const coin = coinPurchases.createPendingPurchase('buyer-2', COIN.packageId)
  t.assert(coin.ok && coin.purchase.priceCents === 1000, JSON.stringify(coin))
  const vip = vipPurchases.createPendingPurchase('buyer-2', 'vip_180', VIP_REGULAR('vip_180'))
  t.assert(vip.ok, JSON.stringify(vip))
  const bundle = bundlePurchases.createPendingPurchase('buyer-2', BUNDLE.packageId)
  t.assert(bundle.ok, JSON.stringify(bundle))
})

await t.check('[3] parseExpectedPriceCents: липсва → null; невалидно → отказ (не „липсва“)', () => {
  t.assertEqual(parseExpectedPriceCents({}), { ok: true, value: null }, 'липсва')
  t.assertEqual(parseExpectedPriceCents({ expectedPriceCents: null }), { ok: true, value: null }, 'null')
  t.assertEqual(parseExpectedPriceCents({ expectedPriceCents: 799 }), { ok: true, value: 799 }, 'валидно')
  for (const bad of ['799', 7.99, -1, NaN, Infinity, true, {}, [], 1e12]) {
    t.assert(!parseExpectedPriceCents({ expectedPriceCents: bad }).ok, `невалидно: ${String(bad)}`)
  }
  t.assert(evaluateExpectedPrice({ priceCents: 500, regularPriceCents: 500, promotionId: null }, undefined) === null, 'без кампания липсата е ок')
  t.assert(evaluateExpectedPrice({ priceCents: 400, regularPriceCents: 500, promotionId: 'c1' }, undefined)?.reason === 'expected_price_missing', 'с кампания липсата не е ок')
})

// ═══ 2. Намалени покупки ═══

let campaignId = ''
await t.check('[4] активна кампания: жълтици −20% → снимка с крайна/редовна цена и promotion_id', () => {
  campaignId = startCampaign('пролет', { globalPercent: 20 })
  const coin = coinPurchases.createPendingPurchase('buyer-3', COIN.packageId, null, { expectedPriceCents: 800 })
  t.assert(coin.ok, JSON.stringify(coin))
  if (!coin.ok) return
  t.assertEqual([coin.purchase.priceCents, coin.purchase.regularPriceCents, coin.purchase.promotionId, coin.purchase.yellowCoinsAmount], [800, 1000, campaignId, 1_000_000], 'снимка')
  const row = ledgerRow('coin_purchase_ledger', coin.purchase.purchaseId)
  t.assertEqual([row.price_cents, row.regular_price_cents, row.promotion_id, row.currency, row.yellow_coins_amount], [800, 1000, campaignId, 'EUR', 1_000_000], 'ledger ред')
})

await t.check('[5] VIP със −20%: цената е на сървъра; дни и валута непроменени', () => {
  const regular = VIP_REGULAR('vip_365')
  const expected = Math.floor((regular * 80 + 50) / 100)
  const vip = vipPurchases.createPendingPurchase('buyer-3', 'vip_365', regular, null, { expectedPriceCents: expected })
  t.assert(vip.ok, JSON.stringify(vip))
  if (!vip.ok) return
  t.assertEqual([vip.purchase.priceCents, vip.purchase.regularPriceCents, vip.purchase.promotionId, vip.purchase.days, vip.purchase.currency], [expected, regular, campaignId, 365, 'EUR'], 'снимка')
  const row = ledgerRow('vip_purchase_ledger', vip.purchase.purchaseId)
  t.assertEqual([row.price_cents_snapshot, row.regular_price_cents, row.promotion_id], [expected, regular, campaignId], 'ledger')
})

await t.check('[6] пакет със −20%: жълтици + VIP дни непроменени, цената намалена', () => {
  const bundle = bundlePurchases.createPendingPurchase('buyer-3', BUNDLE.packageId, null, { expectedPriceCents: 1600 })
  t.assert(bundle.ok, JSON.stringify(bundle))
  if (!bundle.ok) return
  t.assertEqual([bundle.purchase.priceCents, bundle.purchase.regularPriceCents, bundle.purchase.promotionId, bundle.purchase.yellowCoinsAmount, bundle.purchase.vipDays], [1600, 2000, campaignId, 500_000, 10], 'снимка')
})

await t.check('[7] подаръци с намаление: получател + намалена цена в снимката (монети, VIP, пакет)', () => {
  const coin = coinPurchases.createPendingPurchase('buyer-1', COIN.packageId, 'friend-1', { expectedPriceCents: 800 })
  t.assert(coin.ok && coin.purchase.recipientProfileId === 'friend-1' && coin.purchase.priceCents === 800 && coin.purchase.promotionId === campaignId, JSON.stringify(coin))
  const vipExpected = Math.floor((VIP_REGULAR('vip_30') * 80 + 50) / 100)
  const vip = vipPurchases.createPendingPurchase('buyer-1', 'vip_30', VIP_REGULAR('vip_30'), 'friend-1', { expectedPriceCents: vipExpected })
  t.assert(vip.ok && vip.purchase.recipientProfileId === 'friend-1' && vip.purchase.priceCents === vipExpected && vip.purchase.promotionId === campaignId, JSON.stringify(vip))
  const bundle = bundlePurchases.createPendingPurchase('buyer-1', BUNDLE.packageId, 'friend-1', { expectedPriceCents: 1600 })
  t.assert(bundle.ok && bundle.purchase.recipientProfileId === 'friend-1' && bundle.purchase.priceCents === 1600 && bundle.purchase.promotionId === campaignId, JSON.stringify(bundle))
})

// ═══ 3. Остаряла / манипулирана / липсваща клиентска цена ═══

await t.check('[8] остаряла цена (редовна при активна кампания) → price_changed, БЕЗ нов ред', () => {
  const before = [count('coin_purchase_ledger'), count('vip_purchase_ledger'), count('bundle_purchase_ledger')]
  const coin = coinPurchases.createPendingPurchase('buyer-2', COIN.packageId, null, { expectedPriceCents: 1000 })
  t.assert(!coin.ok && 'code' in coin && coin.code === 'price_changed' && coin.currentPriceCents === 800 && coin.regularPriceCents === 1000 && coin.reason === 'mismatch', JSON.stringify(coin))
  const vip = vipPurchases.createPendingPurchase('buyer-2', 'vip_30', VIP_REGULAR('vip_30'), null, { expectedPriceCents: VIP_REGULAR('vip_30') })
  t.assert(!vip.ok && 'code' in vip && vip.code === 'price_changed', JSON.stringify(vip))
  const bundle = bundlePurchases.createPendingPurchase('buyer-2', BUNDLE.packageId, null, { expectedPriceCents: 2000 })
  t.assert(!bundle.ok && 'code' in bundle && bundle.code === 'price_changed', JSON.stringify(bundle))
  t.assertEqual([count('coin_purchase_ledger'), count('vip_purchase_ledger'), count('bundle_purchase_ledger')], before, 'нови редове не са създадени')
})

await t.check('[9] манипулирана цена (1 цент / 0 / по-ниска) → price_changed; сървърът никога не приема клиентската', () => {
  for (const forged of [1, 0, 799, 801]) {
    const coin = coinPurchases.createPendingPurchase('buyer-2', COIN.packageId, null, { expectedPriceCents: forged })
    t.assert(!coin.ok && 'code' in coin && coin.code === 'price_changed' && coin.currentPriceCents === 800, `forged=${forged}: ${JSON.stringify(coin)}`)
  }
})

await t.check('[10] липсваща expectedPriceCents при активно намаление → price_changed (не се таксува непотвърдена промяна)', () => {
  const coin = coinPurchases.createPendingPurchase('buyer-2', COIN.packageId)
  t.assert(!coin.ok && 'code' in coin && coin.code === 'price_changed' && coin.reason === 'expected_price_missing', JSON.stringify(coin))
  const vip = vipPurchases.createPendingPurchase('buyer-2', 'vip_30', VIP_REGULAR('vip_30'))
  t.assert(!vip.ok && 'code' in vip && vip.reason === 'expected_price_missing', JSON.stringify(vip))
})

await t.check('[11] липсваща expectedPriceCents за продукт БЕЗ намаление при активна кампания → позволено', () => {
  stopCampaign(campaignId) // глобалната (−20%) вече не важи; в даден момент е позволена само една кампания
  const idCampaign = startCampaign('само VIP 365', { products: [{ category: 'vip', productId: 'vip_365', percent: 10 }] })
  const coin = coinPurchases.createPendingPurchase('buyer-2', COIN.packageId)
  t.assert(coin.ok && coin.purchase.priceCents === 1000 && coin.purchase.promotionId === null, JSON.stringify(coin))
  const vip365 = vipPurchases.createPendingPurchase('buyer-2', 'vip_365', VIP_REGULAR('vip_365'))
  t.assert(!vip365.ok && 'code' in vip365 && vip365.reason === 'expected_price_missing', 'VIP 365 е намален → изисква потвърждение')
  stopCampaign(idCampaign)
})

// ═══ 4. Времеви граници и повторно ползване на pending ред ═══

await t.check('[12] покупка при изтичане: точно преди края — намалена; точно на края — редовна', () => {
  clock.set('2027-01-10T10:00:00.000Z')
  const id = startCampaign('до 11:00', { globalPercent: 20 }, '2027-01-10T11:00:00.000Z')
  clock.set('2027-01-10T10:59:59.999Z')
  const before = coinPurchases.createPendingPurchase('buyer-2', COIN.packageId, null, { expectedPriceCents: 800 })
  t.assert(before.ok && before.purchase.promotionId === id, JSON.stringify(before))
  clock.set('2027-01-10T11:00:00.000Z')
  const after = coinPurchases.createPendingPurchase('buyer-2', COIN.packageId, null, { expectedPriceCents: 800 })
  t.assert(!after.ok && 'code' in after && after.code === 'price_changed' && after.currentPriceCents === 1000, JSON.stringify(after))
  const regular = coinPurchases.createPendingPurchase('buyer-2', COIN.packageId, null, { expectedPriceCents: 1000 })
  t.assert(regular.ok && regular.purchase.priceCents === 1000 && regular.purchase.promotionId === null, JSON.stringify(regular))
  // Старият (намален) pending ред е скрит, не отказан: валидна стара сесия още може да го плати.
  if (before.ok) {
    const old = ledgerRow('coin_purchase_ledger', before.purchase.purchaseId)
    t.assert(old.status === 'pending' && old.hidden_at !== null, `старият ред: ${JSON.stringify(old)}`)
  }
})

await t.check('[13] pending ред се ползва повторно при същите условия; ново ред след спиране на кампанията', () => {
  clock.set('2027-02-01T10:00:00.000Z')
  const id = startCampaign('февруари', { globalPercent: 10 })
  const first = vipPurchases.createPendingPurchase('buyer-1', 'vip_180', VIP_REGULAR('vip_180'), null, { expectedPriceCents: Math.floor((VIP_REGULAR('vip_180') * 90 + 50) / 100) })
  const second = vipPurchases.createPendingPurchase('buyer-1', 'vip_180', VIP_REGULAR('vip_180'), null, { expectedPriceCents: Math.floor((VIP_REGULAR('vip_180') * 90 + 50) / 100) })
  t.assert(first.ok && second.ok && first.purchase.purchaseId === second.purchase.purchaseId, 'същият ред')
  stopCampaign(id)
  const third = vipPurchases.createPendingPurchase('buyer-1', 'vip_180', VIP_REGULAR('vip_180'), null, { expectedPriceCents: VIP_REGULAR('vip_180') })
  t.assert(third.ok && first.ok && third.purchase.purchaseId !== first.purchase.purchaseId && third.purchase.priceCents === VIP_REGULAR('vip_180') && third.purchase.promotionId === null, JSON.stringify(third))
  if (first.ok) {
    const old = ledgerRow('vip_purchase_ledger', first.purchase.purchaseId)
    t.assert(old.status === 'pending' && old.hidden_at !== null, 'старият ред е скрит (не cancel-нат)')
  }
})

await t.check('[14] isPurchaseOfferCurrent: актуален докато кампанията тече; неактуален след спиране (монети, VIP, пакет)', () => {
  clock.set('2027-03-01T10:00:00.000Z')
  const id = startCampaign('март', { globalPercent: 25 })
  const coin = coinPurchases.createPendingPurchase('buyer-3', COIN.packageId, null, { expectedPriceCents: 750 })
  const vipPrice = Math.floor((VIP_REGULAR('vip_30') * 75 + 50) / 100)
  const vip = vipPurchases.createPendingPurchase('buyer-3', 'vip_30', VIP_REGULAR('vip_30'), null, { expectedPriceCents: vipPrice })
  const bundle = bundlePurchases.createPendingPurchase('buyer-3', BUNDLE.packageId, null, { expectedPriceCents: 1500 })
  t.assert(coin.ok && vip.ok && bundle.ok, 'покупките са създадени')
  if (!coin.ok || !vip.ok || !bundle.ok) return
  t.assert(coinPurchases.isPurchaseOfferCurrent(coin.purchase.purchaseId), 'монети: актуален')
  t.assert(vipPurchases.isPurchaseOfferCurrent(vip.purchase.purchaseId, VIP_REGULAR('vip_30')), 'VIP: актуален')
  t.assert(bundlePurchases.isPurchaseOfferCurrent(bundle.purchase.purchaseId), 'пакет: актуален')
  stopCampaign(id)
  t.assert(!coinPurchases.isPurchaseOfferCurrent(coin.purchase.purchaseId), 'монети: остарял след спиране')
  t.assert(!vipPurchases.isPurchaseOfferCurrent(vip.purchase.purchaseId, VIP_REGULAR('vip_30')), 'VIP: остарял след спиране')
  t.assert(!bundlePurchases.isPurchaseOfferCurrent(bundle.purchase.purchaseId), 'пакет: остарял след спиране')
})

await t.check('[15] флагът изключен при активна кампания → редовна цена; липсата на expectedPriceCents е позволена', () => {
  clock.set('2027-04-01T10:00:00.000Z')
  const id = startCampaign('април', { globalPercent: 30 })
  enabled = false
  service.invalidate()
  const coin = coinPurchases.createPendingPurchase('buyer-3', COIN.packageId)
  t.assert(coin.ok && coin.purchase.priceCents === 1000 && coin.purchase.promotionId === null, JSON.stringify(coin))
  const forgedDiscount = coinPurchases.createPendingPurchase('buyer-3', COIN.packageId, null, { expectedPriceCents: 700 })
  t.assert(!forgedDiscount.ok && 'code' in forgedDiscount && forgedDiscount.currentPriceCents === 1000, 'клиент с „намалена“ цена при изключена система → 409')
  enabled = true
  service.invalidate()
  stopCampaign(id)
})

await t.check('[16] исключване/неучастие: продукт извън кампанията остава на редовна цена', () => {
  clock.set('2027-05-01T10:00:00.000Z')
  const id = startCampaign('без монетите', { globalPercent: 20, products: [{ category: 'coins', productId: COIN.packageId, excluded: true }] })
  const coin = coinPurchases.createPendingPurchase('buyer-1', COIN.packageId, null, { expectedPriceCents: 1000 })
  t.assert(coin.ok && coin.purchase.priceCents === 1000 && coin.purchase.promotionId === null, JSON.stringify(coin))
  const bundle = bundlePurchases.createPendingPurchase('buyer-1', BUNDLE.packageId, null, { expectedPriceCents: 1600 })
  t.assert(bundle.ok && bundle.purchase.promotionId === id, JSON.stringify(bundle))
  stopCampaign(id)
})

await t.check('[17] снимката не се променя от по-късна промяна на каталога (immutable): цената остава договорената', () => {
  clock.set('2027-06-01T10:00:00.000Z')
  const id = startCampaign('юни', { globalPercent: 20 })
  const coin = coinPurchases.createPendingPurchase('buyer-1', COIN.packageId, null, { expectedPriceCents: 800 })
  t.assert(coin.ok, JSON.stringify(coin))
  if (!coin.ok) return
  stopCampaign(id)
  // Промяна на редовната цена вече е позволена (кампанията е спряна) — старият ред пази своята снимка.
  const changed = coinPackageStore.upsertPackage({
    packageId: COIN.packageId, packageKey: '', title: COIN.title, description: 'd', yellowCoinsAmount: COIN.yellowCoinsAmount,
    priceCents: 1200, currency: COIN.currency, status: 'active', sortOrder: 5, showInLobby: false, isTopOffer: false,
  })
  t.assert(changed.ok, 'каталогът е сменен')
  const row = ledgerRow('coin_purchase_ledger', coin.purchase.purchaseId)
  t.assertEqual([row.price_cents, row.regular_price_cents, row.promotion_id], [800, 1000, id], 'снимката е непроменена')
})

await t.check('[18] ценова история: началото и краят на кампанията са записани от сървъра (без измисляне)', () => {
  const history = promoStore.listPriceHistory('coins', COIN.packageId)
  t.assert(history.length > 0, 'има история')
  t.assert(history.some((row) => row.eventKind === 'promotion_start') && history.some((row) => row.eventKind === 'promotion_end'), 'start + end')
})

t.finish()
raw.close()
for (const store of [coinPurchases, vipPurchases, bundlePurchases, coinPackageStore, bundlePackageStore, settingsStore]) store.close()
promoStore.close()
service.dispose()
await cleanup()

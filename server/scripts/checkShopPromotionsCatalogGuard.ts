/**
 * checkShopPromotionsCatalogGuard.ts
 *
 * „Празнични оферти“ — корекции на Етап 1:
 *  • блокада на цена/съдържание/наличност на продукти в активна промоция
 *    (през РЕАЛНИТЕ store-ове: жълтици, пакети, настройки на VIP);
 *  • няма състезание между активиране на кампания и промяна на каталога;
 *  • повторна проверка на насрочена кампания при действителното ѝ начало;
 *  • край на промоцията от историята (не от текущия каталог);
 *  • „най-ниска цена за 30 дни“ се представя като потвърдена само при пълно покритие;
 *  • ограничена обработка на изображения.
 */
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { createAdminSettingsStore } from '../src/db/adminSettingsStore.js'
import { createCoinPackageStore } from '../src/db/coinPackageStore.js'
import { createShopBundlePackageStore } from '../src/db/shopBundlePackageStore.js'
import { VIP_PACKAGE_CATALOG, type VipPackageId } from '../src/db/vipPurchaseStore.js'
import {
  getPromotionImageProcessingLoad,
  processPromotionImageDataUrl,
} from '../src/shopPromotions/shopPromotionImages.js'
import { createShopPromotionStore, type PromotionActor, type StoreResult } from '../src/shopPromotions/shopPromotionStore.js'
import type { ShopCatalogProduct } from '../src/shopPromotions/shopPricing.js'
import { createClock, createTempDatabase, createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsCatalogGuard')
const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-1', displayName: 'Админ' }

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
raw.exec('PRAGMA foreign_keys = ON;')
raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('admin-1', 'Админ', 'админ');`)

const coinStore = await createCoinPackageStore(databaseFilePath)
const bundleStore = await createShopBundlePackageStore(databaseFilePath)
const settingsStore = await createAdminSettingsStore(databaseFilePath)

// Същият каталог, който ползва production (виж readShopPromotionCatalog в index.ts).
function readCatalog(): ShopCatalogProduct[] {
  const products: ShopCatalogProduct[] = []
  for (const p of coinStore.listAdminPackages()) {
    if (p.status !== 'active') continue
    products.push({ category: 'coins', productId: p.packageId, title: p.title, regularPriceCents: p.priceCents, currency: p.currency.toUpperCase(), coinsAmount: p.yellowCoinsAmount, vipDays: 0 })
  }
  const settings = settingsStore.getSettings()
  const vipPrice: Record<VipPackageId, number> = { vip_30: settings.vipPrice30DaysCents, vip_180: settings.vipPrice180DaysCents, vip_365: settings.vipPrice365DaysCents }
  for (const id of Object.keys(VIP_PACKAGE_CATALOG) as VipPackageId[]) {
    products.push({ category: 'vip', productId: id, title: VIP_PACKAGE_CATALOG[id].title, regularPriceCents: vipPrice[id], currency: 'EUR', coinsAmount: 0, vipDays: VIP_PACKAGE_CATALOG[id].days })
  }
  for (const p of bundleStore.listPublicPackages()) {
    products.push({ category: 'bundle', productId: p.packageId, title: p.title, regularPriceCents: p.priceCents, currency: p.currency.toUpperCase(), coinsAmount: p.yellowCoinsAmount, vipDays: p.vipDays })
  }
  return products
}

let catalogOverride: (() => ShopCatalogProduct[]) | null = null
const clock = createClock('2027-01-10T10:00:00.000Z')
const promo = await createShopPromotionStore(databaseFilePath, {
  getCatalog: () => (catalogOverride ?? readCatalog)(),
  now: clock.now,
})

function ok<T>(result: StoreResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: отказ ${result.reason}: ${result.message} ${(result.details ?? []).join('; ')}`)
  return result.value
}
const IMAGE = { content: Buffer.from('RIFF0000WEBPx'), width: 100, height: 100 }

// Seed: пакети, с които да работим.
const seededCoin = coinStore.upsertPackage({
  packageKey: '', title: 'Тест жълтици', description: 'd', yellowCoinsAmount: 1_000_000, priceCents: 1000,
  currency: 'EUR', status: 'active', sortOrder: 5, showInLobby: false, isTopOffer: false,
})
const seededBundle = bundleStore.upsertPackage({
  packageKey: '', title: 'Тест пакет', description: 'd', yellowCoinsAmount: 500_000, vipDays: 10, priceCents: 2000,
  currency: 'EUR', status: 'active', sortOrder: 5, visualKey: null,
})
if (!seededCoin.ok || !seededBundle.ok) throw new Error('seed failed')
const COIN = seededCoin.package
const BUNDLE = seededBundle.package

function coinInput(over: Partial<{ title: string; yellowCoinsAmount: number; priceCents: number; currency: string; status: 'active' | 'inactive'; packageId: string | null }> = {}) {
  return {
    packageId: COIN.packageId, packageKey: '', title: COIN.title, description: 'd',
    yellowCoinsAmount: COIN.yellowCoinsAmount, priceCents: COIN.priceCents, currency: COIN.currency,
    status: 'active' as const, sortOrder: 5, showInLobby: false, isTopOffer: false, ...over,
  }
}
function bundleInput(over: Partial<{ title: string; yellowCoinsAmount: number; vipDays: number; priceCents: number; status: 'active' | 'inactive' }> = {}) {
  return {
    packageId: BUNDLE.packageId, packageKey: '', title: BUNDLE.title, description: 'd',
    yellowCoinsAmount: BUNDLE.yellowCoinsAmount, vipDays: BUNDLE.vipDays, priceCents: BUNDLE.priceCents,
    currency: BUNDLE.currency, status: 'active' as const, sortOrder: 5, visualKey: null, ...over,
  }
}
const isLocked = (r: { ok: boolean } & Record<string, unknown>) => !r.ok && (r as { code?: string }).code === 'catalog_locked'

function startCampaign(name: string, rules: Record<string, unknown>): string {
  const created = ok(promo.createDiscountCampaign({ name, rules }, ADMIN), `create ${name}`)
  ok(promo.setDiscountCampaignImage(created.campaignId, IMAGE, ADMIN), 'image')
  ok(promo.activateDiscountCampaign(created.campaignId, ADMIN), `activate ${name}`)
  return created.campaignId
}
const stop = (id: string) => ok(promo.stopDiscountCampaign(id, ADMIN), 'stop')

// ═══ 1. Блокада през реалните store-ове ═══

await t.check('без активна кампания всички промени на каталога са свободни (поведението е непроменено)', () => {
  t.assert(coinStore.upsertPackage(coinInput({ priceCents: 1100 })).ok, 'промяна на цена')
  t.assert(coinStore.upsertPackage(coinInput({ priceCents: 1000 })).ok, 'връщане на цената')
  t.assert(bundleStore.upsertPackage(bundleInput({ priceCents: 2100 })).ok, 'пакет: цена')
  t.assert(bundleStore.upsertPackage(bundleInput({ priceCents: 2000 })).ok, 'пакет: връщане')
  t.assert(settingsStore.updateSettings({ vipPrice30DaysCents: 800 }).ok, 'VIP цена')
  t.assert(settingsStore.updateSettings({ vipPrice30DaysCents: 789 }).ok, 'VIP връщане')
})

await t.check('глобална кампания: цена, съдържание, валута и наличност на жълтици са заключени; заглавие и подредба — не', () => {
  const campaignId = startCampaign('глобална', { globalPercent: 20 })
  const guarded = [
    ['цена', coinStore.upsertPackage(coinInput({ priceCents: 1200 }))],
    ['количество жълтици', coinStore.upsertPackage(coinInput({ yellowCoinsAmount: 2_000_000 }))],
    ['валута', coinStore.upsertPackage(coinInput({ currency: 'USD' }))],
  ] as const
  for (const [label, result] of guarded) t.assert(isLocked(result), `${label} трябва да е заключена`)
  t.assert(!guarded[0][1].ok && /активна промоция/.test((guarded[0][1] as { message: string }).message), 'разбираемо съобщение')
  t.assertEqual(coinStore.listAdminPackages().find((p) => p.packageId === COIN.packageId)?.priceCents, 1000, 'цената не е променена')

  t.assert(coinStore.upsertPackage(coinInput({ title: 'Ново заглавие' })).ok, 'заглавие е позволено')
  t.assert(coinStore.upsertPackage(coinInput({ title: COIN.title })).ok, 'и обратно')
  t.assert(coinStore.setPackageStatus(COIN.packageId, 'inactive').ok, 'деактивиране е позволено')
  t.assert(isLocked(coinStore.setPackageStatus(COIN.packageId, 'active')), 'повторно активиране е заключено')
  t.assert(coinStore.setPackageTopOffer(COIN.packageId, true).ok, 'топ оферта е позволена')
  stop(campaignId)
  t.assert(coinStore.setPackageStatus(COIN.packageId, 'active').ok, 'след края — свободно')
  t.assert(coinStore.setPackageTopOffer(COIN.packageId, false).ok, 'чистене на топ оферта')
})

await t.check('създаване на НОВ продукт, който би се обхванал от активната кампания, е заключено', () => {
  const campaignId = startCampaign('нов продукт', { globalPercent: 10 })
  const created = coinStore.upsertPackage({ ...coinInput({ packageId: null }), packageKey: '', title: 'Нов пакет', priceCents: 777 })
  t.assert(isLocked(created), 'нов пакет жълтици е заключен')
  const createdBundle = bundleStore.upsertPackage({ ...bundleInput(), packageId: null, title: 'Нов бъндъл' })
  t.assert(isLocked(createdBundle), 'нов пакет (bundle) е заключен')
  stop(campaignId)
  t.assert(coinStore.upsertPackage({ ...coinInput({ packageId: null }), title: 'Нов пакет', priceCents: 777 }).ok, 'след края — свободно')
  const added = coinStore.listAdminPackages().find((p) => p.title === 'Нов пакет')
  if (added) coinStore.deletePackage(added.packageId)
})

await t.check('пакети (bundle): цена, жълтици, VIP дни и наличност са заключени при активна кампания', () => {
  const campaignId = startCampaign('пакети', { categoryPercent: { bundle: 15 } })
  t.assert(isLocked(bundleStore.upsertPackage(bundleInput({ priceCents: 2500 }))), 'цена')
  t.assert(isLocked(bundleStore.upsertPackage(bundleInput({ yellowCoinsAmount: 900_000 }))), 'жълтици')
  t.assert(isLocked(bundleStore.upsertPackage(bundleInput({ vipDays: 30 }))), 'VIP дни')
  t.assert(bundleStore.upsertPackage(bundleInput({ title: 'Преименуван' })).ok, 'заглавие е свободно')
  t.assert(bundleStore.setPackageStatus(BUNDLE.packageId, 'inactive').ok, 'деактивиране е свободно')
  t.assert(isLocked(bundleStore.setPackageStatus(BUNDLE.packageId, 'active')), 'активиране е заключено')
  // Кампания само за пакетите НЕ заключва жълтиците и VIP.
  t.assert(coinStore.upsertPackage(coinInput({ priceCents: 1050 })).ok, 'жълтиците не са обхванати')
  t.assert(coinStore.upsertPackage(coinInput({ priceCents: 1000 })).ok, 'жълтиците: връщане')
  t.assert(settingsStore.updateSettings({ vipPrice30DaysCents: 800 }).ok, 'VIP не е обхванат')
  t.assert(settingsStore.updateSettings({ vipPrice30DaysCents: 789 }).ok, 'VIP връщане')
  stop(campaignId)
  t.assert(bundleStore.setPackageStatus(BUNDLE.packageId, 'active').ok, 'след края — свободно')
  t.assert(bundleStore.upsertPackage(bundleInput({ title: BUNDLE.title })).ok, 'чистене')
})

await t.check('VIP цени (admin_settings): заключени при обхващаща кампания; целият PATCH се връща; същата стойност е позволена', () => {
  const before = settingsStore.getSettings()
  const campaignId = startCampaign('vip', { categoryPercent: { vip: 20 } })
  const locked = settingsStore.updateSettings({ vipPrice180DaysCents: before.vipPrice180DaysCents + 100, signupBonusYellowCoins: before.signupBonusYellowCoins + 7 })
  t.assert(isLocked(locked), 'промяна на VIP цена е заключена')
  const afterLocked = settingsStore.getSettings()
  t.assertEqual(afterLocked.vipPrice180DaysCents, before.vipPrice180DaysCents, 'цената не е променена')
  t.assertEqual(afterLocked.signupBonusYellowCoins, before.signupBonusYellowCoins, 'целият PATCH е върнат (няма частичен запис)')
  // Админ формата изпраща всички настройки наведнъж — непроменени стойности са ОК.
  t.assert(settingsStore.updateSettings({
    vipPrice30DaysCents: before.vipPrice30DaysCents, vipPrice180DaysCents: before.vipPrice180DaysCents,
    vipPrice365DaysCents: before.vipPrice365DaysCents, signupBonusYellowCoins: before.signupBonusYellowCoins + 1,
  }).ok, 'непроменени VIP цени + друга настройка')
  t.assert(settingsStore.updateSettings({ signupBonusYellowCoins: before.signupBonusYellowCoins }).ok, 'чистене')
  stop(campaignId)
  t.assert(settingsStore.updateSettings({ vipPrice180DaysCents: before.vipPrice180DaysCents + 100 }).ok, 'след края — свободно')
  t.assert(settingsStore.updateSettings({ vipPrice180DaysCents: before.vipPrice180DaysCents }).ok, 'връщане')
})

await t.check('липсващ ред за VIP цена (стойност по подразбиране): нова explicit цена също е заключена', () => {
  raw.prepare(`DELETE FROM admin_settings WHERE setting_key = 'vip_price_365_days_cents'`).run()
  const campaignId = startCampaign('vip липсващ ред', { categoryPercent: { vip: 10 } })
  t.assert(isLocked(settingsStore.updateSettings({ vipPrice365DaysCents: 7500 })), 'INSERT на различна цена е заключен')
  t.assert(settingsStore.updateSettings({ vipPrice365DaysCents: 6989 }).ok, 'INSERT на същата (default) стойност е позволен')
  stop(campaignId)
})

await t.check('обхват: изключен продукт, продуктово правило, чернова и насрочена кампания', () => {
  // Изключен продукт не участва → редактира се свободно.
  let campaignId = startCampaign('изключен', { globalPercent: 20, products: [{ category: 'coins', productId: COIN.packageId, excluded: true }] })
  t.assert(coinStore.upsertPackage(coinInput({ priceCents: 1100 })).ok, 'изрично изключен продукт е свободен')
  t.assert(coinStore.upsertPackage(coinInput({ priceCents: 1000 })).ok, 'връщане')
  t.assert(isLocked(bundleStore.upsertPackage(bundleInput({ priceCents: 2300 }))), 'другите са заключени')
  stop(campaignId)

  // Правило само за конкретен продукт.
  campaignId = startCampaign('само жълтиците', { products: [{ category: 'coins', productId: COIN.packageId, percent: 10 }] })
  t.assert(isLocked(coinStore.upsertPackage(coinInput({ priceCents: 1200 }))), 'обхванатият е заключен')
  t.assert(bundleStore.upsertPackage(bundleInput({ priceCents: 2050 })).ok, 'необхванатият е свободен')
  t.assert(bundleStore.upsertPackage(bundleInput({ priceCents: 2000 })).ok, 'връщане')
  stop(campaignId)

  // Чернова и насрочена НЕ заключват.
  const draft = ok(promo.createDiscountCampaign({ name: 'чернова', rules: { globalPercent: 30 } }, ADMIN), 'draft')
  t.assert(coinStore.upsertPackage(coinInput({ priceCents: 1010 })).ok, 'чернова не заключва')
  const future = ok(promo.createDiscountCampaign({ name: 'бъдеща', startsAt: '2027-01-20T00:00:00Z', endsAt: '2027-01-21T00:00:00Z', rules: { globalPercent: 30 } }, ADMIN), 'future')
  ok(promo.activateDiscountCampaign(future.campaignId, ADMIN), 'schedule')
  t.assertEqual(promo.getDiscountCampaign(future.campaignId)?.status, 'scheduled', 'насрочена')
  t.assert(coinStore.upsertPackage(coinInput({ priceCents: 1000 })).ok, 'насрочена не заключва (проверява се отново при старта)')
  ok(promo.unscheduleDiscountCampaign(future.campaignId, ADMIN), 'unschedule')
  ok(promo.deleteDiscountCampaign(future.campaignId, ADMIN), 'delete')
  ok(promo.deleteDiscountCampaign(draft.campaignId, ADMIN), 'delete draft')
})

// ═══ 2. Няма състезание между активиране и промяна на каталога ═══

await t.check('по време на активиране писател на каталога не може да се вмъкне (общ write lock)', () => {
  const campaign = ok(promo.createDiscountCampaign({ name: 'състезание', rules: { globalPercent: 20 } }, ADMIN), 'create')
  ok(promo.setDiscountCampaignImage(campaign.campaignId, IMAGE, ADMIN), 'image')

  const intruder = new DatabaseSync(databaseFilePath)
  intruder.exec('PRAGMA busy_timeout = 0;') // без изчакване: или получава lock, или „locked“
  let intrusion: 'locked' | 'wrote' | 'not-attempted' = 'not-attempted'
  catalogOverride = () => {
    // Изпълнява се ВЪТРЕ в транзакцията на активирането (каталогът се чете под lock).
    try {
      intruder.prepare(`UPDATE coin_packages SET price_cents = price_cents + 1 WHERE package_id = ?`).run(COIN.packageId)
      intrusion = 'wrote'
    } catch (error) {
      intrusion = /locked|busy/i.test(error instanceof Error ? error.message : String(error)) ? 'locked' : 'wrote'
    }
    return readCatalog()
  }
  try {
    ok(promo.activateDiscountCampaign(campaign.campaignId, ADMIN), 'activate')
  } finally {
    catalogOverride = null
  }
  t.assertEqual(intrusion, 'locked', 'писателят на каталога е блокиран, докато активирането държи lock-а')
  // След commit-а същата промяна вече се отказва от тригера (кампанията е активна).
  let afterCommit = 'wrote'
  try {
    intruder.prepare(`UPDATE coin_packages SET price_cents = price_cents + 1 WHERE package_id = ?`).run(COIN.packageId)
  } catch (error) {
    afterCommit = /shop_promotion_catalog_locked/.test(error instanceof Error ? error.message : '') ? 'trigger' : 'other'
  }
  t.assertEqual(afterCommit, 'trigger', 'след активирането промяната се отказва от тригера')
  intruder.close()
  t.assertEqual(coinStore.listAdminPackages().find((p) => p.packageId === COIN.packageId)?.priceCents, 1000, 'цената е непроменена')
  stop(campaign.campaignId)
})

await t.check('промяна на каталога ПРЕДИ активиране → активирането валидира вече променения каталог', () => {
  // Фиксирана цена 900 за продукт, който междувременно е поскъпнал/поевтинял под нея.
  const campaign = ok(promo.createDiscountCampaign({
    name: 'фиксирана цена',
    rules: { products: [{ category: 'coins', productId: COIN.packageId, fixedPriceCents: 900 }] },
  }, ADMIN), 'create')
  ok(promo.setDiscountCampaignImage(campaign.campaignId, IMAGE, ADMIN), 'image')
  t.assert(coinStore.upsertPackage(coinInput({ priceCents: 800 })).ok, 'каталогът е променен (няма активна кампания)')
  const result = promo.activateDiscountCampaign(campaign.campaignId, ADMIN)
  t.assert(!result.ok && result.reason === 'validation_failed', 'ръчната цена 900 не е под новата редовна 800 → отказ')
  t.assertEqual(promo.getDiscountCampaign(campaign.campaignId)?.status, 'draft', 'остава чернова')
  t.assert(coinStore.upsertPackage(coinInput({ priceCents: 1000 })).ok, 'връщане')
  ok(promo.deleteDiscountCampaign(campaign.campaignId, ADMIN), 'delete')
})

// ═══ 3. Повторна проверка при действителното начало ═══

await t.check('насрочена кампания с вече невалидна конфигурация НЕ става публична; причините са в журнала', () => {
  clock.set('2027-02-01T10:00:00.000Z')
  const campaign = ok(promo.createDiscountCampaign({
    name: 'ще се счупи', startsAt: '2027-02-01T12:00:00Z', endsAt: '2027-02-01T14:00:00Z',
    rules: { products: [{ category: 'coins', productId: COIN.packageId, percent: 25 }] },
  }, ADMIN), 'create')
  ok(promo.setDiscountCampaignImage(campaign.campaignId, IMAGE, ADMIN), 'image')
  t.assertEqual(ok(promo.activateDiscountCampaign(campaign.campaignId, ADMIN), 'schedule').campaign.status, 'scheduled', 'насрочена')

  // Продуктът изчезва от каталога преди началото (деактивиран — сега е позволено, кампанията е само насрочена).
  t.assert(coinStore.setPackageStatus(COIN.packageId, 'inactive').ok, 'деактивиране на продукта')
  clock.set('2027-02-01T12:00:00.000Z')
  const state = promo.loadPublicState()
  t.assertEqual(state.discount, null, 'не е публична')
  const row = promo.getDiscountCampaign(campaign.campaignId)
  t.assertEqual([row?.status, row?.startedAt], ['draft', null], 'върната в чернова, никога не е била публична')
  const event = promo.listEvents({ subjectId: campaign.campaignId }).find((e) => e.eventType === 'auto_start_rejected')
  t.assert(event !== undefined, 'събитие auto_start_rejected')
  t.assert(JSON.stringify(event?.payload ?? '').includes(COIN.packageId), 'причината посочва продукта')
  t.assertEqual(promo.getNextBoundaryIso(), null, 'няма висящи граници')
  t.assertEqual((raw.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE promotion_id = ?`).get(campaign.campaignId) as { c: number }).c, 0, 'няма история на промоция, която не е била публична')
  t.assert(coinStore.setPackageStatus(COIN.packageId, 'active').ok, 'възстановяване')
  ok(promo.deleteDiscountCampaign(campaign.campaignId, ADMIN), 'delete')
})

await t.check('насрочена, чиято конфигурация остава валидна, стартира нормално', () => {
  clock.set('2027-03-01T10:00:00.000Z')
  const campaign = ok(promo.createDiscountCampaign({ name: 'ок', startsAt: '2027-03-01T12:00:00Z', endsAt: '2027-03-01T13:00:00Z', rules: { globalPercent: 10 } }, ADMIN), 'create')
  ok(promo.activateDiscountCampaign(campaign.campaignId, ADMIN), 'schedule')
  clock.set('2027-03-01T12:00:00.000Z')
  t.assertEqual(promo.loadPublicState().discount?.campaignId, campaign.campaignId, 'стартирала')
  clock.set('2027-03-01T13:00:00.000Z')
  t.assertEqual(promo.loadPublicState().discount, null, 'приключила')
})

// ═══ 4. Край на промоцията от историята ═══

await t.check('край на промоция: ред за всеки продукт с отворено начало — дори продуктът вече да не е в каталога', () => {
  clock.set('2027-04-01T10:00:00.000Z')
  const campaignId = startCampaign('край от историята', { categoryPercent: { coins: 20 } })
  const started = raw.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE promotion_id = ? AND event_kind = 'promotion_start'`).get(campaignId) as { c: number }
  t.assert(started.c > 0, 'има начални записи')
  // Продуктът е деактивиран по време на кампанията (позволено) → вече го няма в каталога.
  t.assert(coinStore.setPackageStatus(COIN.packageId, 'inactive').ok, 'деактивиране по време на кампанията')
  clock.advanceMs(3_600_000)
  stop(campaignId)
  const ends = raw.prepare(`SELECT product_id FROM shop_price_history WHERE promotion_id = ? AND event_kind = 'promotion_end'`).all(campaignId) as Array<{ product_id: string }>
  t.assertEqual(ends.length, started.c, 'краят е записан за всеки начален запис')
  t.assert(ends.some((row) => row.product_id === COIN.packageId), 'и за продукта, който вече не е в каталога')
  t.assert(coinStore.setPackageStatus(COIN.packageId, 'active').ok, 'възстановяване')
})

// ═══ 5. „Най-ниска цена“: потвърдена само при пълно покритие ═══

await t.check('най-ниска цена за 30 дни: confirmed само при пълно покритие и без аномалии', () => {
  const insert = (id: string, kind: string, regular: number, sale: number | null, at: string) =>
    raw.prepare(`INSERT INTO shop_price_history (category, product_id, event_kind, regular_price_cents, sale_price_cents, currency, content_json, is_available, recorded_at)
                 VALUES ('coins', ?, ?, ?, ?, 'EUR', '{"title":"t","coins":1,"vipDays":0}', 1, ?)`).run(id, kind, regular, sale, at)
  clock.set('2027-06-30T00:00:00.000Z')
  insert('conf-full', 'baseline', 1000, null, '2027-05-01T00:00:00.000Z')
  insert('conf-full', 'promotion_start', 1000, 800, '2027-06-10T00:00:00.000Z')
  insert('conf-full', 'promotion_end', 1000, null, '2027-06-12T00:00:00.000Z')
  const full = promo.getLowestPriceInWindow('coins', 'conf-full', 30)
  t.assertEqual([full.lowestPriceCents, full.coverage, full.confirmed], [800, 'full', true], 'пълно покритие → потвърдена')

  insert('conf-partial', 'baseline', 900, null, '2027-06-20T00:00:00.000Z')
  const partial = promo.getLowestPriceInWindow('coins', 'conf-partial', 30)
  t.assertEqual([partial.coverage, partial.confirmed], ['partial', false], 'историята започва по-късно → НЕ е потвърдена')

  insert('conf-anomaly', 'baseline', 1000, null, '2027-05-01T00:00:00.000Z')
  insert('conf-anomaly', 'promotion_start', 1000, 700, '2027-06-10T00:00:00.000Z')
  insert('conf-anomaly', 'regular_change', 1500, null, '2027-06-15T00:00:00.000Z') // редовна цена сменена по време на промоция
  insert('conf-anomaly', 'promotion_end', 1500, null, '2027-06-20T00:00:00.000Z')
  const anomaly = promo.getLowestPriceInWindow('coins', 'conf-anomaly', 30)
  t.assertEqual([anomaly.coverage, anomaly.confirmed], ['full', false], 'смяна на редовна цена по време на промоция → НЕ е потвърдена')

  const none = promo.getLowestPriceInWindow('coins', 'няма-такъв', 30)
  t.assertEqual([none.lowestPriceCents, none.coverage, none.confirmed], [null, 'none', false], 'няма данни → нищо не се измисля')
})

// ═══ 6. Ограничена обработка на изображения ═══

await t.check('обработката на изображения е ограничена: 1 активна, най-много 3 чакащи, останалите получават „зает“', async () => {
  const buffer = await sharp({ create: { width: 600, height: 600, channels: 4, background: { r: 200, g: 40, b: 40, alpha: 0.5 } } }).png().toBuffer()
  const dataUrl = `data:image/png;base64,${buffer.toString('base64')}`
  const jobs = Array.from({ length: 7 }, () => processPromotionImageDataUrl(dataUrl, 'banner'))
  // Всичко е асинхронно: след синхронното стартиране вече има 1 активна + 3 чакащи.
  await Promise.resolve()
  t.assertEqual(getPromotionImageProcessingLoad(), { active: 1, queued: 3 }, 'натоварване веднага след стартирането')
  const results = await Promise.all(jobs)
  const done = results.filter((r) => r.ok).length
  const busy = results.filter((r) => !r.ok && r.busy === true).length
  t.assertEqual([done, busy], [4, 3], '4 обработени (1 + 3 в опашката), 3 отказани като „зает“')
  t.assertEqual(getPromotionImageProcessingLoad(), { active: 0, queued: 0 }, 'слотовете са освободени')
  const after = await processPromotionImageDataUrl(dataUrl, 'discount')
  t.assert(after.ok, 'след освобождаването обработката пак работи')
})

await t.check('обработката не блокира event loop-а: таймер се изпълнява по време на кодиране на голямо изображение', async () => {
  const buffer = await sharp({ create: { width: 3500, height: 3500, channels: 4, background: { r: 30, g: 140, b: 200, alpha: 0.6 } } }).png({ compressionLevel: 9 }).toBuffer()
  t.assert(buffer.length < 5_000_000, 'тестовият вход е в лимита')
  const dataUrl = `data:image/png;base64,${buffer.toString('base64')}`
  let maxGapMs = 0
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    maxGapMs = Math.max(maxGapMs, now - last)
    last = now
  }, 5)
  const started = performance.now()
  const result = await processPromotionImageDataUrl(dataUrl, 'banner')
  const elapsedMs = performance.now() - started
  clearInterval(timer)
  t.assert(result.ok, 'обработено')
  console.log(`        (обработка ${elapsedMs.toFixed(0)} ms; най-голям интервал между тиковете на event loop-а: ${maxGapMs.toFixed(1)} ms)`)
  // Не изискваме нула — GC и декодирането на data URL са синхронни, но кодирането (най-тежката част) е в thread pool-а.
  t.assert(maxGapMs < 250, `event loop-ът не е блокиран продължително (${maxGapMs.toFixed(1)} ms)`)
})

await t.check('BLOB-ове не участват в общите заявки: списъците на кампании и оферти не четат изображенията', () => {
  const big = Buffer.alloc(1_500_000, 7)
  const campaign = ok(promo.createDiscountCampaign({ name: 'голямо изображение', rules: { globalPercent: 10 } }, ADMIN), 'create')
  ok(promo.setDiscountCampaignImage(campaign.campaignId, { content: big, width: 512, height: 512 }, ADMIN), 'image')
  const serialized = JSON.stringify(promo.listDiscountCampaigns({ includeArchived: true }))
  t.assert(serialized.length < 200_000, `списъкът е малък (${serialized.length} байта), без съдържание на изображения`)
  t.assert(!serialized.includes('content'), 'няма поле content')
  const state = JSON.stringify(promo.loadPublicState())
  t.assert(state.length < 50_000, 'публичното състояние (кешът) не съдържа изображения')
  ok(promo.deleteDiscountCampaign(campaign.campaignId, ADMIN), 'delete')
})

promo.close()
coinStore.close?.()
bundleStore.close?.()
settingsStore.close?.()
raw.close()
await cleanup()
t.finish()

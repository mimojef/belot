/**
 * checkShopPromotionsStore.ts
 *
 * „Празнични оферти“, Етап 1 — миграции и DB ограничения, жизнен цикъл на
 * кампаниите и банер офертите, времеви граници, припокриване, заключване,
 * журнал, история на цените, честота на показване и кеш/таймер/„Преглед“ в
 * service-а. Изолирана temp SQLite база през реалния ensureServerDatabaseReady().
 */
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  createShopPromotionStore,
  type PromotionActor,
  type ShopPromotionStore,
  type StoreResult,
} from '../src/shopPromotions/shopPromotionStore.js'
import { createShopPromotionService } from '../src/shopPromotions/shopPromotionService.js'
import { isShopPromotionsEnabled } from '../src/shopPromotions/shopPromotionsFeatureFlag.js'
import { createClock, createTempDatabase, createTestRunner, TEST_CATALOG } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsStore')

const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-profile-1', displayName: 'Админ Тест' }
const FAKE_IMAGE = { content: Buffer.from('RIFF0000WEBPfake-image-bytes'), width: 100, height: 100 }

function ok<T>(result: StoreResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: неочакван отказ ${result.reason}: ${result.message} ${(result.details ?? []).join('; ')}`)
  return result.value
}

function refused<T>(result: StoreResult<T>, reason: string, label: string): void {
  if (result.ok) throw new Error(`${label}: очакваше се отказ "${reason}", но успя`)
  if (result.reason !== reason) throw new Error(`${label}: очакваше се "${reason}", получено "${result.reason}" (${result.message})`)
}

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
raw.exec('PRAGMA foreign_keys = ON;')
raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('p-1', 'Играч 1', 'играч 1'), ('p-2', 'Играч 2', 'играч 2'), ('admin-profile-1', 'Админ Тест', 'админ тест');`)

const clock = createClock('2026-12-20T10:00:00.000Z')
const store: ShopPromotionStore = await createShopPromotionStore(databaseFilePath, {
  getCatalog: () => TEST_CATALOG,
  now: clock.now,
})

function throws(sql: string, fragment: string, params: Array<string | number | null> = []): void {
  try {
    raw.prepare(sql).run(...params)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!message.includes(fragment)) throw new Error(`грешка без "${fragment}": ${message}`)
    return
  }
  throw new Error(`очакваше се грешка "${fragment}" за: ${sql.slice(0, 80)}`)
}

const GLOBAL_20 = { globalPercent: 20 }

function newDiscount(name: string, extra: Record<string, unknown> = {}) {
  return ok(store.createDiscountCampaign({ name, rules: GLOBAL_20, ...extra }, ADMIN), `create ${name}`)
}

function newOffer(name: string, extra: Record<string, unknown> = {}) {
  return ok(store.createBannerOffer({ name, coinsAmount: 1_000_000, vipDays: 0, priceCents: 499, ...extra }, ADMIN), `create offer ${name}`)
}

function offerWithImage(name: string, extra: Record<string, unknown> = {}) {
  const offer = newOffer(name, extra)
  ok(store.setBannerOfferImage(offer.offerId, FAKE_IMAGE, ADMIN), 'image')
  return offer
}

function countRows(table: string): number {
  return (raw.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c
}

// ═══ Миграции ═══

await t.check('feature flag: изключен по подразбиране; включва се само със SHOP_PROMOTIONS_ENABLED=1', () => {
  t.assertEqual(isShopPromotionsEnabled({}), false, 'липсва → изключен')
  for (const value of ['', '0', 'false', 'true', 'yes', 'on', '2', ' 1', '1 ']) {
    t.assertEqual(isShopPromotionsEnabled({ SHOP_PROMOTIONS_ENABLED: value }), false, `"${value}" → изключен`)
  }
  t.assertEqual(isShopPromotionsEnabled({ SHOP_PROMOTIONS_ENABLED: '1' }), true, '"1" → включен')
})

await t.check('миграциите създават схемата; baseline на историята; няма FK нарушения', () => {
  for (const table of [
    'shop_promotion_images', 'shop_discount_campaigns', 'shop_discount_rules', 'shop_banner_offers',
    'shop_banner_offer_frequency', 'shop_promotion_events', 'shop_price_history', 'shop_offer_purchase_ledger',
  ]) {
    t.assert((raw.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(table) as unknown) !== undefined, `липсва ${table}`)
  }
  const expected =
    countRows('coin_packages') + countRows('shop_bundle_packages') + 3
  const baseline = (raw.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE event_kind='baseline'`).get() as { c: number }).c
  t.assertEqual(baseline, expected, 'baseline = пакети жълтици + пакети + 3 VIP')
  t.assertEqual(raw.prepare('PRAGMA foreign_key_check').all().length, 0, 'foreign_key_check')
  for (const ledger of ['coin_purchase_ledger', 'vip_purchase_ledger', 'bundle_purchase_ledger']) {
    const columns = (raw.prepare(`PRAGMA table_info(${ledger})`).all() as Array<{ name: string }>).map((c) => c.name)
    t.assert(columns.includes('promotion_id') && columns.includes('regular_price_cents'), `${ledger}: promotion_id/regular_price_cents`)
  }
  const grantColumns = (raw.prepare('PRAGMA table_info(vip_grants)').all() as Array<{ name: string }>).map((c) => c.name)
  t.assert(grantColumns.includes('offer_purchase_id'), 'vip_grants.offer_purchase_id')
})

await t.check('payment_review_issues приема purchase_type=offer и пази старите стойности', () => {
  const insert = (type: string) => raw.prepare(`
    INSERT INTO payment_review_issues (issue_id, checkout_session_id, purchase_type, issue_kind, detail)
    VALUES (?, ?, ?, 'amount_mismatch', 'test')`).run(randomUUID(), `cs_${randomUUID()}`, type)
  insert('offer')
  insert('coin')
  insert('profile_customization')
  throws(`INSERT INTO payment_review_issues (issue_id, checkout_session_id, purchase_type, issue_kind, detail)
          VALUES ('x', 'cs_x', 'junk', 'amount_mismatch', 'd')`, 'CHECK')
})

// ═══ История на цените (тригери) ═══

await t.check('история: промяна на цена, промяна само на количество, несвързана промяна, VIP', () => {
  const pkg = raw.prepare(`SELECT package_id, price_cents, yellow_coins_amount FROM coin_packages ORDER BY package_id LIMIT 1`).get() as {
    package_id: string; price_cents: number; yellow_coins_amount: number
  }
  const rowsFor = (id: string) => raw.prepare(`SELECT * FROM shop_price_history WHERE category='coins' AND product_id=? ORDER BY history_id`).all(id) as Array<Record<string, unknown>>
  const before = rowsFor(pkg.package_id).length

  raw.prepare('UPDATE coin_packages SET sort_order = sort_order + 1 WHERE package_id = ?').run(pkg.package_id)
  t.assertEqual(rowsFor(pkg.package_id).length, before, 'несвързана колона не пише история')

  // „Черен петък“: повече жълтици на СЪЩАТА цена — записва се с новото съдържание.
  raw.prepare('UPDATE coin_packages SET yellow_coins_amount = ? WHERE package_id = ?').run(pkg.yellow_coins_amount + 500_000, pkg.package_id)
  const afterContent = rowsFor(pkg.package_id)
  t.assertEqual(afterContent.length, before + 1, 'промяна на количество пише история')
  const last = afterContent[afterContent.length - 1] as { regular_price_cents: number; content_json: string; event_kind: string }
  t.assertEqual(last.regular_price_cents, pkg.price_cents, 'цената е същата')
  t.assertEqual(JSON.parse(last.content_json).coins, pkg.yellow_coins_amount + 500_000, 'съдържанието е записано')
  t.assertEqual(last.event_kind, 'regular_change', 'вид')

  raw.prepare('UPDATE coin_packages SET price_cents = ? WHERE package_id = ?').run(pkg.price_cents + 100, pkg.package_id)
  t.assertEqual(rowsFor(pkg.package_id).length, before + 2, 'промяна на цена пише история')

  const vipRows = () => raw.prepare(`SELECT * FROM shop_price_history WHERE product_id='vip_30' ORDER BY history_id`).all() as Array<{ regular_price_cents: number }>
  const vipBefore = vipRows().length
  const upsert = (value: string) => raw.prepare(`
    INSERT INTO admin_settings (setting_key, setting_value) VALUES ('vip_price_30_days_cents', ?)
    ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = CURRENT_TIMESTAMP`).run(value)
  upsert('899')
  t.assertEqual(vipRows().length, vipBefore + 1, 'VIP промяна пише история')
  t.assertEqual(vipRows()[vipRows().length - 1]?.regular_price_cents, 899, 'VIP цена')
  upsert('899')
  t.assertEqual(vipRows().length, vipBefore + 1, 'същата стойност не пише история')
  raw.prepare(`INSERT INTO admin_settings (setting_key, setting_value) VALUES ('some_other_setting', '1')`).run()
  t.assertEqual(vipRows().length, vipBefore + 1, 'други настройки не пишат')
})

// ═══ DB ограничения ═══

await t.check('DB: правила — граници на процента/цената, форма на обхвата, уникалност', () => {
  const campaign = newDiscount('db-rules')
  const insert = (scope: string, category: string | null, productId: string | null, percent: number | null, fixed: number | null, excluded = 0) =>
    raw.prepare(`INSERT INTO shop_discount_rules (rule_id, campaign_id, scope, category, product_id, percent, fixed_price_cents, excluded)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), campaign.campaignId, scope, category, productId, percent, fixed, excluded)
  throws(`INSERT INTO shop_discount_rules (rule_id, campaign_id, scope, percent, excluded) VALUES ('r0', '${campaign.campaignId}', 'category', 0, 0)`, 'CHECK')
  for (const percent of [0, 91, -5]) {
    let rejected = false
    try { insert('global', null, null, percent, null) } catch { rejected = true }
    t.assert(rejected, `процент ${percent} трябва да се отхвърли`)
  }
  let rejectedFixed = false
  try { insert('product', 'coins', 'coin-a', null, 49) } catch { rejectedFixed = true }
  t.assert(rejectedFixed, 'ръчна цена 49 се отхвърля')
  let rejectedShape = false
  try { insert('global', 'coins', null, 10, null) } catch { rejectedShape = true }
  t.assert(rejectedShape, 'глобално правило с категория се отхвърля')
  let rejectedExcluded = false
  try { insert('product', 'coins', 'coin-a', 10, null, 1) } catch { rejectedExcluded = true }
  t.assert(rejectedExcluded, 'изключен продукт с процент се отхвърля')
  // Валидни + уникалност. (Кампанията е чернова с едно правило от създаването — изчистваме го.)
  raw.prepare('DELETE FROM shop_discount_rules WHERE campaign_id = ?').run(campaign.campaignId)
  insert('global', null, null, 10, null)
  insert('category', 'coins', null, 15, null)
  insert('product', 'coins', 'coin-a', null, 300)
  let duplicate = false
  try { insert('category', 'coins', null, 20, null) } catch { duplicate = true }
  t.assert(duplicate, 'второ правило за същата категория се отхвърля')
  duplicate = false
  try { insert('global', null, null, 20, null) } catch { duplicate = true }
  t.assert(duplicate, 'второ глобално правило се отхвърля')
})

await t.check('DB: банер оферти — цена, съдържание, приоритет, честота, изображение за не-чернова', () => {
  const base = (over: Record<string, string | number | null>) => {
    const row = { offer_id: randomUUID(), name: 'x', status: 'draft', coins_amount: 1000, vip_days: 0, price_cents: 100, priority: 100, frequency: 'daily', image_id: null, ...over }
    return () => raw.prepare(`INSERT INTO shop_banner_offers
      (offer_id, name, status, coins_amount, vip_days, price_cents, priority, frequency, image_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`)
      .run(row.offer_id, row.name, row.status, row.coins_amount, row.vip_days, row.price_cents, row.priority, row.frequency, row.image_id)
  }
  base({})()
  for (const [label, over] of Object.entries({
    'цена 49': { price_cents: 49 },
    'без съдържание': { coins_amount: 0, vip_days: 0 },
    'приоритет 0': { priority: 0 },
    'приоритет 1001': { priority: 1001 },
    'честота': { frequency: 'hourly' },
    'статус': { status: 'live' },
    'активна без изображение': { status: 'active' },
  } as Record<string, Record<string, string | number | null>>)) {
    let rejected = false
    try { base(over)() } catch { rejected = true }
    t.assert(rejected, `${label} трябва да се отхвърли`)
  }
  // само жълтици / само VIP / комбинирано са валидни
  base({ coins_amount: 0, vip_days: 30 })()
  base({ coins_amount: 5000, vip_days: 0 })()
  base({ coins_amount: 5000, vip_days: 7 })()
})

await t.check('DB: единствена активна кампания за намаления (уникален индекс)', () => {
  const insertActive = (id: string) => raw.prepare(`INSERT INTO shop_discount_campaigns (campaign_id, name, status, started_at, created_at, updated_at)
    VALUES (?, 'a', 'active', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`).run(id)
  insertActive('single-active-1')
  throws(`INSERT INTO shop_discount_campaigns (campaign_id, name, status, started_at, created_at, updated_at)
          VALUES ('single-active-2', 'b', 'active', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`, 'UNIQUE')
  // Почистване: няма правила/покупки → сваляме реда, за да не пречи на следващите проверки.
  raw.prepare(`UPDATE shop_discount_campaigns SET status = 'stopped' WHERE campaign_id = 'single-active-1'`).run()
})

await t.check('DB: тригери заключват конфигурацията на активни/приключили и триенето им', () => {
  const campaign = newDiscount('lock-trigger')
  ok(store.setDiscountCampaignImage(campaign.campaignId, FAKE_IMAGE, ADMIN), 'image')
  ok(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'activate')

  throws(`UPDATE shop_discount_campaigns SET name = 'hack' WHERE campaign_id = ?`, 'shop_promotion_locked', [campaign.campaignId])
  throws(`UPDATE shop_discount_campaigns SET starts_at = '2030-01-01T00:00:00.000Z' WHERE campaign_id = ?`, 'shop_promotion_locked', [campaign.campaignId])
  throws(`UPDATE shop_discount_campaigns SET image_id = NULL WHERE campaign_id = ?`, 'shop_promotion_locked', [campaign.campaignId])
  throws(`INSERT INTO shop_discount_rules (rule_id, campaign_id, scope, percent, excluded) VALUES ('r-lock', ?, 'global', 50, 0)`, 'shop_promotion_locked', [campaign.campaignId])
  throws(`UPDATE shop_discount_rules SET percent = 80 WHERE campaign_id = ?`, 'shop_promotion_locked', [campaign.campaignId])
  throws(`DELETE FROM shop_discount_rules WHERE campaign_id = ?`, 'shop_promotion_locked', [campaign.campaignId])
  throws(`DELETE FROM shop_discount_campaigns WHERE campaign_id = ?`, 'shop_promotion_delete_draft_only', [campaign.campaignId])
  // Жизненият цикъл остава свободен.
  raw.prepare(`UPDATE shop_discount_campaigns SET status = 'stopped', finished_at = '2026-12-20T11:00:00.000Z' WHERE campaign_id = ?`).run(campaign.campaignId)
  throws(`UPDATE shop_discount_campaigns SET name = 'hack' WHERE campaign_id = ?`, 'shop_promotion_locked', [campaign.campaignId])

  const offer = offerWithImage('lock-offer')
  ok(store.activateBannerOffer(offer.offerId, ADMIN), 'activate offer')
  // Честотата (frequency/repeat_minutes) вече НЕ е в този списък: активна/насрочена оферта може да я сменя (миграция
  // 20261224_001); приключена/прекратена — не (проверява се по-долу и в checkShopBannerOfferFrequencyEdit).
  for (const column of ['name', 'coins_amount', 'vip_days', 'price_cents', 'priority', 'image_id']) {
    const value = column === 'name' ? "'daily'" : column === 'image_id' ? 'NULL' : '7777'
    throws(`UPDATE shop_banner_offers SET ${column} = ${value} WHERE offer_id = ?`, 'shop_promotion_locked', [offer.offerId])
  }
  throws(`DELETE FROM shop_banner_offers WHERE offer_id = ?`, 'shop_promotion_delete_draft_only', [offer.offerId])
  ok(store.stopBannerOffer(offer.offerId, ADMIN), 'stop offer')
  throws(`UPDATE shop_banner_offers SET frequency = 'daily' WHERE offer_id = ?`, 'shop_promotion_locked', [offer.offerId])
  throws(`UPDATE shop_banner_offers SET repeat_minutes = NULL WHERE offer_id = ?`, 'shop_promotion_locked', [offer.offerId])
})

await t.check('DB: изображенията са неизменяеми', () => {
  const campaign = newDiscount('img-immutable')
  const withImage = ok(store.setDiscountCampaignImage(campaign.campaignId, FAKE_IMAGE, ADMIN), 'image')
  throws(`UPDATE shop_promotion_images SET content = x'00' WHERE image_id = ?`, 'shop_promotion_image_immutable', [withImage.imageId as string])
})

await t.check('DB: ledger на офертите — ограничения и уникален pending', () => {
  const offer = offerWithImage('ledger-offer')
  const insert = (over: Record<string, string | number | null>) => {
    const row = { purchase_id: randomUUID(), profile_id: 'p-1', offer_id: offer.offerId, coins: 1000, vip: 0, price: 499, currency: 'EUR', status: 'pending', ...over }
    raw.prepare(`INSERT INTO shop_offer_purchase_ledger
      (purchase_id, profile_id, offer_id, offer_name_snapshot, yellow_coins_amount, vip_days_snapshot, price_cents, currency, status)
      VALUES (?, ?, ?, 'снимка', ?, ?, ?, ?, ?)`).run(row.purchase_id, row.profile_id, row.offer_id, row.coins, row.vip, row.price, row.currency, row.status)
  }
  insert({})
  for (const [label, over] of Object.entries({
    'втори pending за същия профил+оферта': {},
    'цена 49': { price: 49, profile_id: 'p-2' },
    'без съдържание': { coins: 0, vip: 0, profile_id: 'p-2' },
    'невалиден статус': { status: 'refunded', profile_id: 'p-2' },
    'липсваща оферта': { offer_id: 'няма', profile_id: 'p-2' },
  } as Record<string, Record<string, string | number | null>>)) {
    let rejected = false
    try { insert(over) } catch { rejected = true }
    t.assert(rejected, `${label} трябва да се отхвърли`)
  }
  insert({ profile_id: 'p-2' })                          // друг профил → ок
  insert({ status: 'paid' })                             // платени без лимит: много за същия профил
  insert({ status: 'paid' })
  insert({ status: 'paid', coins: 0, vip: 14 })          // само VIP
  const paid = (raw.prepare(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE profile_id='p-1' AND status='paid'`).get() as { c: number }).c
  t.assertEqual(paid, 3, 'няма лимит на покупките на профил')
  // Оферта с покупки не може да се изтрие (FK без действие), дори да е чернова.
  throws(`DELETE FROM shop_banner_offers WHERE offer_id = ?`, 'FOREIGN KEY', [offer.offerId])
})

// ═══ Жизнен цикъл: намаления ═══

await t.check('създаване: валидация на входа', () => {
  refused(store.createDiscountCampaign({ name: '', rules: GLOBAL_20 }, ADMIN), 'invalid_input', 'празно име')
  refused(store.createDiscountCampaign({ name: 'x'.repeat(121), rules: GLOBAL_20 }, ADMIN), 'invalid_input', 'дълго име')
  refused(store.createDiscountCampaign({ name: 'ok', startsAt: '2026-12-25 10:00', rules: GLOBAL_20 }, ADMIN), 'invalid_input', 'дата без зона')
  refused(store.createDiscountCampaign({ name: 'ok', startsAt: 'вчера', rules: GLOBAL_20 }, ADMIN), 'invalid_input', 'невалидна дата')
  refused(store.createDiscountCampaign({ name: 'ok', startsAt: '2026-12-25T10:00:00Z', endsAt: '2026-12-25T10:00:00Z', rules: GLOBAL_20 }, ADMIN), 'invalid_input', 'край = начало')
  refused(store.createDiscountCampaign({ name: 'ok', startsAt: '2026-12-26T10:00:00Z', endsAt: '2026-12-25T10:00:00Z', rules: GLOBAL_20 }, ADMIN), 'invalid_input', 'край преди начало')
  refused(store.createDiscountCampaign({ name: 'ok', rules: { globalPercent: 95 } }, ADMIN), 'invalid_input', 'процент 95')
  const created = newDiscount('валидна', { startsAt: '2026-12-25T12:00:00+02:00' })
  t.assertEqual(created.startsAt, '2026-12-25T10:00:00.000Z', 'датата се нормализира към UTC')
  t.assertEqual(created.status, 'draft', 'чернова')
})

await t.check('редактиране: само чернови; активна/приключила → locked и без промяна', () => {
  const campaign = newDiscount('edit-lock')
  const edited = ok(store.updateDiscountCampaign(campaign.campaignId, { name: 'ново име', rules: { globalPercent: 30 } }, ADMIN), 'update draft')
  t.assertEqual([edited.name, edited.rules.globalPercent], ['ново име', 30], 'чернова се редактира')
  ok(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'activate')
  refused(store.updateDiscountCampaign(campaign.campaignId, { name: 'хак', rules: { globalPercent: 90 } }, ADMIN), 'locked', 'активна')
  refused(store.setDiscountCampaignImage(campaign.campaignId, FAKE_IMAGE, ADMIN), 'locked', 'изображение на активна')
  refused(store.setDiscountCampaignImage(campaign.campaignId, null, ADMIN), 'locked', 'премахване на изображение на активна')
  const after = store.getDiscountCampaign(campaign.campaignId)
  t.assertEqual([after?.name, after?.rules.globalPercent], ['ново име', 30], 'нищо не е променено')
  ok(store.stopDiscountCampaign(campaign.campaignId, ADMIN), 'stop')
  refused(store.updateDiscountCampaign(campaign.campaignId, { name: 'хак', rules: GLOBAL_20 }, ADMIN), 'locked', 'прекратена')
  refused(store.updateDiscountCampaign('няма-такава', { name: 'x', rules: GLOBAL_20 }, ADMIN), 'not_found', 'липсва')
})

await t.check('активиране: валидация на правилата (грешки блокират, предупреждения не)', () => {
  const empty = ok(store.createDiscountCampaign({ name: 'без правила' }, ADMIN), 'create')
  const emptyResult = store.activateDiscountCampaign(empty.campaignId, ADMIN)
  refused(emptyResult, 'validation_failed', 'без правила')
  t.assert(!emptyResult.ok && (emptyResult.details?.length ?? 0) > 0, 'подробности за грешката')
  const unknown = ok(store.createDiscountCampaign({ name: 'непознат', rules: { products: [{ category: 'coins', productId: 'няма', percent: 10 }] } }, ADMIN), 'create')
  refused(store.activateDiscountCampaign(unknown.campaignId, ADMIN), 'validation_failed', 'непознат продукт')
  t.assertEqual(store.getDiscountCampaign(empty.campaignId)?.status, 'draft', 'остава чернова')
  const withWarning = ok(store.createDiscountCampaign({ name: 'с предупреждение', rules: { globalPercent: 50 } }, ADMIN), 'create')
  const activated = ok(store.activateDiscountCampaign(withWarning.campaignId, ADMIN), 'activate')
  t.assert(activated.warnings.length > 0, 'предупреждение за малкия продукт')
  ok(store.stopDiscountCampaign(withWarning.campaignId, ADMIN), 'stop')
})

await t.check('активиране без начало → веднага активна; пише история promotion_start и журнал', () => {
  const campaign = newDiscount('веднага')
  const { campaign: active } = ok(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'activate')
  t.assertEqual(active.status, 'active', 'active')
  t.assertEqual(active.startedAt, clock.iso(), 'started_at = сега')
  const starts = raw.prepare(`SELECT product_id, regular_price_cents, sale_price_cents FROM shop_price_history WHERE promotion_id = ? AND event_kind='promotion_start' ORDER BY product_id`).all(campaign.campaignId) as Array<{ product_id: string; regular_price_cents: number; sale_price_cents: number }>
  t.assertEqual(starts.length, TEST_CATALOG.length - 1, 'ред за всеки намален продукт (без миниатюрния)')
  const coinA = starts.find((r) => r.product_id === 'coin-a')
  t.assertEqual([coinA?.regular_price_cents, coinA?.sale_price_cents], [499, 399], 'coin-a 499 → 399 (−20%)')
  const events = store.listEvents({ subjectType: 'discount_campaign', subjectId: campaign.campaignId }).map((e) => e.eventType)
  t.assertEqual(events.reverse(), ['created', 'activated'], 'журнал')
  const stopped = ok(store.stopDiscountCampaign(campaign.campaignId, ADMIN), 'stop')
  t.assertEqual(stopped.status, 'stopped', 'stopped')
  t.assert((raw.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE promotion_id = ? AND event_kind='promotion_end'`).get(campaign.campaignId) as { c: number }).c > 0, 'promotion_end в историята')
})

await t.check('приключила/прекратена: не се активира повторно, не се изтрива, дублира се', () => {
  const campaign = newDiscount('приключена')
  ok(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'activate')
  ok(store.stopDiscountCampaign(campaign.campaignId, ADMIN), 'stop')
  refused(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'invalid_state', 'повторно активиране')
  refused(store.stopDiscountCampaign(campaign.campaignId, ADMIN), 'invalid_state', 'повторно прекратяване')
  refused(store.unscheduleDiscountCampaign(campaign.campaignId, ADMIN), 'invalid_state', 'връщане в чернова')
  refused(store.deleteDiscountCampaign(campaign.campaignId, ADMIN), 'locked', 'триене')
  t.assert(store.getDiscountCampaign(campaign.campaignId) !== null, 'остава в историята')
  const copy = ok(store.duplicateDiscountCampaign(campaign.campaignId, ADMIN), 'duplicate')
  t.assertEqual([copy.status, copy.startsAt, copy.endsAt], ['draft', null, null], 'копието е чернова без дати')
  t.assertEqual(copy.duplicatedFromId, campaign.campaignId, 'duplicated_from_id')
  t.assert(copy.name.endsWith('(копие)'), 'име с (копие)')
  t.assertEqual(copy.rules, store.getDiscountCampaign(campaign.campaignId)?.rules, 'правилата са копирани')
  ok(store.activateDiscountCampaign(copy.campaignId, ADMIN), 'копието се активира')
  ok(store.stopDiscountCampaign(copy.campaignId, ADMIN), 'stop копие')
})

await t.check('насрочена: връща се в чернова, редактира се, не се изтрива докато е насрочена', () => {
  const campaign = newDiscount('насрочена', { startsAt: '2026-12-22T10:00:00Z', endsAt: '2026-12-23T10:00:00Z' })
  const { campaign: scheduled } = ok(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'activate')
  t.assertEqual([scheduled.status, scheduled.startedAt], ['scheduled', null], 'scheduled без started_at')
  refused(store.updateDiscountCampaign(campaign.campaignId, { name: 'x', rules: GLOBAL_20 }, ADMIN), 'locked', 'насрочената не се редактира')
  refused(store.deleteDiscountCampaign(campaign.campaignId, ADMIN), 'locked', 'насрочената не се изтрива')
  refused(store.stopDiscountCampaign(campaign.campaignId, ADMIN), 'invalid_state', 'насрочената не се „прекратява“')
  const back = ok(store.unscheduleDiscountCampaign(campaign.campaignId, ADMIN), 'unschedule')
  t.assertEqual(back.status, 'draft', 'върната в чернова')
  ok(store.updateDiscountCampaign(campaign.campaignId, { name: 'коригирана', startsAt: '2026-12-22T10:00:00Z', endsAt: '2026-12-23T10:00:00Z', rules: GLOBAL_20 }, ADMIN), 'редакция')
  ok(store.deleteDiscountCampaign(campaign.campaignId, ADMIN), 'триене на чернова')
  t.assertEqual(store.getDiscountCampaign(campaign.campaignId), null, 'изтрита')
  t.assert(store.listEvents({ subjectId: campaign.campaignId }).some((e) => e.eventType === 'deleted'), 'журналът пази изтриването')
})

await t.check('изтриване на чернова изтрива и изображението му', () => {
  const campaign = newDiscount('с изображение')
  const withImage = ok(store.setDiscountCampaignImage(campaign.campaignId, FAKE_IMAGE, ADMIN), 'image')
  t.assert(store.getImage(withImage.imageId as string) !== null, 'изображението е записано')
  const replaced = ok(store.setDiscountCampaignImage(campaign.campaignId, { ...FAKE_IMAGE, content: Buffer.from('RIFF0000WEBPsecond') }, ADMIN), 'replace')
  t.assertEqual(store.getImage(withImage.imageId as string), null, 'старото изображение е изтрито при замяна')
  ok(store.deleteDiscountCampaign(campaign.campaignId, ADMIN), 'delete')
  t.assertEqual(store.getImage(replaced.imageId as string), null, 'изображението е изтрито с чернова')
})

await t.check('крайна дата в миналото при активиране → отказ', () => {
  const campaign = newDiscount('минала', { startsAt: '2026-12-01T00:00:00Z', endsAt: '2026-12-10T00:00:00Z' })
  refused(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'invalid_input', 'край в миналото')
})

await t.check('припокриване: една активна; допирането е позволено; безсрочната блокира следващите', () => {
  const base = '2026-12-20'
  const open = newDiscount('безсрочна')
  ok(store.activateDiscountCampaign(open.campaignId, ADMIN), 'безсрочна активна')
  const second = newDiscount('втора')
  refused(store.activateDiscountCampaign(second.campaignId, ADMIN), 'overlap', 'втора при активна безсрочна')
  const future = newDiscount('бъдеща', { startsAt: `${base}T15:00:00Z`, endsAt: `${base}T16:00:00Z` })
  refused(store.activateDiscountCampaign(future.campaignId, ADMIN), 'overlap', 'бъдеща при безсрочна')
  ok(store.stopDiscountCampaign(open.campaignId, ADMIN), 'прекратяване освобождава слота')

  const a = newDiscount('A', { startsAt: `${base}T12:00:00Z`, endsAt: `${base}T13:00:00Z` })
  const b = newDiscount('B', { startsAt: `${base}T13:00:00Z`, endsAt: `${base}T14:00:00Z` })
  const c = newDiscount('C', { startsAt: `${base}T12:30:00Z`, endsAt: `${base}T13:30:00Z` })
  ok(store.activateDiscountCampaign(a.campaignId, ADMIN), 'A')
  ok(store.activateDiscountCampaign(b.campaignId, ADMIN), 'B докосва A — позволено')
  refused(store.activateDiscountCampaign(c.campaignId, ADMIN), 'overlap', 'C пресича A и B')
  // Безсрочна кампания, започваща след края на B, не се припокрива с нея…
  const open2 = newDiscount('безсрочна след B', { startsAt: `${base}T14:00:00Z` })
  ok(store.activateDiscountCampaign(open2.campaignId, ADMIN), 'безсрочна след B')
  // …но блокира всяка следваща.
  const after = newDiscount('след безсрочната', { startsAt: `${base}T20:00:00Z`, endsAt: `${base}T21:00:00Z` })
  refused(store.activateDiscountCampaign(after.campaignId, ADMIN), 'overlap', 'след безсрочна')
  ok(store.unscheduleDiscountCampaign(open2.campaignId, ADMIN), 'освобождава слота')
  ok(store.deleteDiscountCampaign(open2.campaignId, ADMIN), 'чисти')
})

await t.check('автоматични преходи: начало и край точно на границата; история и журнал', () => {
  // A: [12:00, 13:00) B: [13:00, 14:00) от предишната проверка са насрочени.
  clock.set('2026-12-20T11:59:59.999Z')
  t.assertEqual(store.advanceDueTransitions(), false, 'преди границата няма промяна')
  t.assertEqual(store.loadPublicState().discount, null, 'нищо не е активно')
  t.assertEqual(store.getNextBoundaryIso(), '2026-12-20T12:00:00.000Z', 'следващата граница')

  clock.set('2026-12-20T12:00:00.000Z')
  const atStart = store.loadPublicState()
  t.assertEqual(atStart.discount?.name, 'A', 'на точната начална граница A е активна')
  t.assertEqual(store.getNextBoundaryIso(), '2026-12-20T13:00:00.000Z', 'следва края на A')

  clock.set('2026-12-20T12:59:59.999Z')
  t.assertEqual(store.loadPublicState().discount?.name, 'A', 'още активна в последната милисекунда')

  clock.set('2026-12-20T13:00:00.000Z')
  const atHandover = store.loadPublicState()
  t.assertEqual(atHandover.discount?.name, 'B', 'на 13:00 A приключва, B стартира')
  t.assertEqual(
    (raw.prepare(`SELECT status FROM shop_discount_campaigns WHERE name = 'A'`).get() as { status: string }).status,
    'finished', 'A е finished',
  )
  const auto = store.listEvents({ limit: 50 }).filter((e) => e.actorType === 'system').map((e) => e.eventType)
  t.assert(auto.includes('auto_started') && auto.includes('auto_finished'), 'системни събития в журнала')
  t.assert((raw.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE event_kind='promotion_end' AND recorded_at = '2026-12-20T13:00:00.000Z'`).get() as { c: number }).c > 0, 'promotion_end с номиналния край')

  clock.set('2026-12-20T14:00:00.000Z')
  t.assertEqual(store.loadPublicState().discount, null, 'след 14:00 няма активна')
  t.assertEqual(store.getNextBoundaryIso(), null, 'няма повече граници')
})

await t.check('пропуснат прозорец (напр. рестарт): насрочена с минал край → finished без публично активиране', () => {
  const campaign = newDiscount('пропусната', { startsAt: '2026-12-20T15:00:00Z', endsAt: '2026-12-20T16:00:00Z' })
  ok(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'schedule')
  clock.set('2026-12-20T17:00:00.000Z')
  store.advanceDueTransitions()
  const row = store.getDiscountCampaign(campaign.campaignId)
  t.assertEqual([row?.status, row?.startedAt], ['finished', null], 'finished, никога публична')
  t.assert(store.listEvents({ subjectId: campaign.campaignId }).some((e) => e.eventType === 'auto_expired_unstarted'), 'журнал')
  refused(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'invalid_state', 'не се активира повторно')
  refused(store.unscheduleDiscountCampaign(campaign.campaignId, ADMIN), 'invalid_state', 'не се връща в чернова')
})

await t.check('архивиране: само приключили/прекратени; скрити от основния списък', () => {
  const campaign = newDiscount('архив')
  refused(store.archiveDiscountCampaign(campaign.campaignId, true, ADMIN), 'invalid_state', 'чернова')
  ok(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'activate')
  refused(store.archiveDiscountCampaign(campaign.campaignId, true, ADMIN), 'invalid_state', 'активна')
  ok(store.stopDiscountCampaign(campaign.campaignId, ADMIN), 'stop')
  ok(store.archiveDiscountCampaign(campaign.campaignId, true, ADMIN), 'archive')
  t.assert(!store.listDiscountCampaigns().some((c) => c.campaignId === campaign.campaignId), 'скрита по подразбиране')
  t.assert(store.listDiscountCampaigns({ includeArchived: true }).some((c) => c.campaignId === campaign.campaignId), 'видима с includeArchived')
  ok(store.archiveDiscountCampaign(campaign.campaignId, false, ADMIN), 'unarchive')
})

// ═══ Жизнен цикъл: банер оферти ═══

await t.check('оферти: валидация (жълтици/VIP/комбинирани, цена, приоритет, честота)', () => {
  const base = { name: 'оферта', coinsAmount: 100, vipDays: 0, priceCents: 499 }
  refused(store.createBannerOffer({ ...base, coinsAmount: 0, vipDays: 0 }, ADMIN), 'invalid_input', 'без съдържание')
  refused(store.createBannerOffer({ ...base, priceCents: 49 }, ADMIN), 'invalid_input', 'цена 49')
  refused(store.createBannerOffer({ ...base, priceCents: 4.99 }, ADMIN), 'invalid_input', 'дробна цена')
  refused(store.createBannerOffer({ ...base, priceCents: 10_000_001 }, ADMIN), 'invalid_input', 'огромна цена')
  refused(store.createBannerOffer({ ...base, coinsAmount: -1 }, ADMIN), 'invalid_input', 'отрицателни жълтици')
  refused(store.createBannerOffer({ ...base, vipDays: 4000 }, ADMIN), 'invalid_input', 'VIP над лимита')
  refused(store.createBannerOffer({ ...base, priority: 0 }, ADMIN), 'invalid_input', 'приоритет 0')
  refused(store.createBannerOffer({ ...base, frequency: 'weekly' }, ADMIN), 'invalid_input', 'честота')
  refused(store.createBannerOffer({ ...base, startsAt: '2026-12-25', endsAt: undefined }, ADMIN), 'invalid_input', 'дата без час')
  const coinsOnly = ok(store.createBannerOffer({ ...base }, ADMIN), 'само жълтици')
  const vipOnly = ok(store.createBannerOffer({ ...base, coinsAmount: 0, vipDays: 30 }, ADMIN), 'само VIP')
  const both = ok(store.createBannerOffer({ ...base, vipDays: 7 }, ADMIN), 'комбинирана')
  t.assertEqual([coinsOnly.frequency, coinsOnly.priority, coinsOnly.currency], ['daily', 100, 'EUR'], 'по подразбиране — веднъж дневно')
  t.assertEqual([vipOnly.coinsAmount, vipOnly.vipDays, both.coinsAmount, both.vipDays], [0, 30, 100, 7], 'съдържание')
})

await t.check('оферти: активиране изисква изображение; чернова се редактира, активна не', () => {
  const offer = newOffer('без картинка')
  refused(store.activateBannerOffer(offer.offerId, ADMIN), 'image_required', 'без изображение')
  ok(store.setBannerOfferImage(offer.offerId, FAKE_IMAGE, ADMIN), 'image')
  ok(store.updateBannerOffer(offer.offerId, { name: 'без картинка', coinsAmount: 2_000_000, vipDays: 3, priceCents: 899 }, ADMIN), 'редакция на чернова')
  const active = ok(store.activateBannerOffer(offer.offerId, ADMIN), 'activate')
  t.assertEqual([active.status, active.coinsAmount, active.vipDays, active.priceCents], ['active', 2_000_000, 3, 899], 'активна')
  refused(store.updateBannerOffer(offer.offerId, { name: 'хак', coinsAmount: 9, vipDays: 0, priceCents: 50 }, ADMIN), 'locked', 'активна')
  refused(store.setBannerOfferImage(offer.offerId, null, ADMIN), 'locked', 'изображение на активна')
  const stopped = ok(store.stopBannerOffer(offer.offerId, ADMIN), 'stop')
  refused(store.activateBannerOffer(offer.offerId, ADMIN), 'invalid_state', 'повторно активиране')
  refused(store.deleteBannerOffer(offer.offerId, ADMIN), 'locked', 'триене')
  const copy = ok(store.duplicateBannerOffer(offer.offerId, ADMIN), 'duplicate')
  t.assertEqual([stopped.status, copy.status, copy.priceCents, copy.coinsAmount], ['stopped', 'draft', 899, 2_000_000], 'копие запазва параметрите')
  t.assert(copy.imageId !== null && copy.imageId !== stopped.imageId, 'изображението е копирано с ново id')
  t.assert(store.getImage(copy.imageId as string) !== null, 'копираното изображение съществува')
  ok(store.deleteBannerOffer(copy.offerId, ADMIN), 'копието се изтрива като чернова')
  t.assert(store.getImage(stopped.imageId as string) !== null, 'изображението на оригинала остава')
})

await t.check('оферти: график и приоритетен ред; няколко активни едновременно', () => {
  clock.set('2026-12-21T09:00:00.000Z')
  const late = offerWithImage('ниска', { priority: 500 })
  const early = offerWithImage('висока', { priority: 10 })
  const scheduled = offerWithImage('насрочена', { priority: 5, startsAt: '2026-12-21T12:00:00Z', endsAt: '2026-12-21T13:00:00Z' })
  ok(store.activateBannerOffer(late.offerId, ADMIN), 'late')
  ok(store.activateBannerOffer(early.offerId, ADMIN), 'early')
  t.assertEqual(ok(store.activateBannerOffer(scheduled.offerId, ADMIN), 'scheduled').status, 'scheduled', 'насрочена')
  t.assertEqual(store.loadPublicState().offers.map((o) => o.name), ['висока', 'ниска'], 'по приоритет, няколко активни')
  clock.set('2026-12-21T12:00:00.000Z')
  t.assertEqual(store.loadPublicState().offers.map((o) => o.name), ['насрочена', 'висока', 'ниска'], 'насрочената стартира')
  clock.set('2026-12-21T13:00:00.000Z')
  t.assertEqual(store.loadPublicState().offers.map((o) => o.name), ['висока', 'ниска'], 'насрочената приключва')
  ok(store.stopBannerOffer(late.offerId, ADMIN), 'stop late')
  ok(store.stopBannerOffer(early.offerId, ADMIN), 'stop early')
})

// ═══ Честота (store) и история на цените ═══

await t.check('честота: запис по профил и оферта (upsert, без броячи)', () => {
  const offer = offerWithImage('честота')
  store.recordShown('p-1', offer.offerId)
  const first = store.getLastShownAt('p-1', [offer.offerId]).get(offer.offerId)
  clock.advanceMs(3_600_000)
  store.recordShown('p-1', offer.offerId)
  const second = store.getLastShownAt('p-1', [offer.offerId]).get(offer.offerId)
  t.assert(first !== undefined && second !== undefined && second > first, 'обновява се последното показване')
  t.assertEqual(store.getLastShownAt('p-2', [offer.offerId]).size, 0, 'друг профил няма запис')
  t.assertEqual((raw.prepare(`SELECT COUNT(*) AS c FROM shop_banner_offer_frequency WHERE offer_id = ?`).get(offer.offerId) as { c: number }).c, 1, 'един ред на профил+оферта')
  const columns = (raw.prepare('PRAGMA table_info(shop_banner_offer_frequency)').all() as Array<{ name: string }>).map((c) => c.name)
  t.assertEqual(columns.sort(), ['last_shown_at', 'offer_id', 'profile_id'], 'няма колони за статистика')
})

await t.check('история: най-ниска цена за 30 дни (покритие, промоции)', () => {
  const insert = (id: string, kind: string, regular: number, sale: number | null, at: string) =>
    raw.prepare(`INSERT INTO shop_price_history (category, product_id, event_kind, regular_price_cents, sale_price_cents, currency, content_json, is_available, recorded_at)
                 VALUES ('coins', ?, ?, ?, ?, 'EUR', '{"title":"t","coins":1,"vipDays":0}', 1, ?)`).run(id, kind, regular, sale, at)
  clock.set('2026-12-30T00:00:00.000Z')
  // прозорец: от 2026-11-30
  insert('hist-full', 'baseline', 1000, null, '2026-11-20T00:00:00.000Z')
  insert('hist-full', 'promotion_start', 1000, 700, '2026-12-10T00:00:00.000Z')
  insert('hist-full', 'promotion_end', 1000, null, '2026-12-20T00:00:00.000Z')
  insert('hist-full', 'regular_change', 1200, null, '2026-12-25T00:00:00.000Z')
  const full = store.getLowestPriceInWindow('coins', 'hist-full', 30)
  t.assertEqual([full.lowestPriceCents, full.coverage], [700, 'full'], 'най-ниска = промоцията, пълно покритие')

  insert('hist-partial', 'baseline', 900, null, '2026-12-20T00:00:00.000Z')
  const partial = store.getLowestPriceInWindow('coins', 'hist-partial', 30)
  t.assertEqual([partial.lowestPriceCents, partial.coverage], [900, 'partial'], 'историята започва по-късно от прозореца')

  insert('hist-open', 'baseline', 1000, null, '2026-11-01T00:00:00.000Z')
  insert('hist-open', 'promotion_start', 1000, 600, '2026-11-25T00:00:00.000Z')
  insert('hist-open', 'promotion_end', 1000, null, '2026-12-05T00:00:00.000Z')
  t.assertEqual(store.getLowestPriceInWindow('coins', 'hist-open', 30).lowestPriceCents, 600, 'промоция, започнала преди прозореца, но тече в него')

  t.assertEqual(store.getLowestPriceInWindow('coins', 'няма-такъв', 30), {
    lowestPriceCents: null, coverage: 'none', confirmed: false, historyStartedAt: store.getPriceHistoryStartedAt(),
  }, 'няма данни — не се измисля история')
  t.assertEqual([full.confirmed, partial.confirmed], [true, false], 'потвърдена е само стойност с пълно покритие')
  t.assert(store.getPriceHistoryStartedAt() !== null, 'началото на историята е известно')
})

await t.check('статистика: само брой успешни покупки и оборот (платени редове с promotion_id / offer_id)', () => {
  const campaign = newDiscount('статистика')
  const insertCoin = (status: string, price: number, promotion: string | null) =>
    raw.prepare(`INSERT INTO coin_purchase_ledger (purchase_id, profile_id, package_key_snapshot, title_snapshot, yellow_coins_amount, price_cents, currency, status, promotion_id, regular_price_cents)
                 VALUES (?, 'p-1', 'k', 't', 1000, ?, 'EUR', ?, ?, ?)`).run(randomUUID(), price, status, promotion, promotion === null ? null : price * 2)
  insertCoin('paid', 399, campaign.campaignId)
  insertCoin('paid', 601, campaign.campaignId)
  insertCoin('pending', 999, campaign.campaignId)
  insertCoin('canceled', 999, campaign.campaignId)
  insertCoin('paid', 999, null)
  const stats = store.getDiscountStats().get(campaign.campaignId)
  t.assertEqual(stats, { purchasesCount: 2, revenueCents: 1000 }, 'само платените по тази кампания')
  const offer = offerWithImage('оферта статистика')
  const insertOffer = (status: string, price: number) =>
    raw.prepare(`INSERT INTO shop_offer_purchase_ledger (purchase_id, profile_id, offer_id, offer_name_snapshot, yellow_coins_amount, vip_days_snapshot, price_cents, currency, status, hidden_at)
                 VALUES (?, ?, ?, 'x', 100, 0, ?, 'EUR', ?, ?)`).run(randomUUID(), 'p-2', offer.offerId, price, status, status === 'pending' ? '2026-12-01T00:00:00.000Z' : null)
  insertOffer('paid', 499)
  insertOffer('paid', 499)
  insertOffer('pending', 499)
  t.assertEqual(store.getOfferStats().get(offer.offerId), { purchasesCount: 2, revenueCents: 998 }, 'оборот на офертата')
})

// ═══ Service: кеш, таймер, флаг, „Преглед“, банер изгледи ═══

type TimerEntry = { fn: () => void; ms: number; cleared: boolean }
const timers: TimerEntry[] = []
let enabled = false
let inGame = new Set<string>()
let loadPublicStateCalls = 0
const countingStore: ShopPromotionStore = new Proxy(store, {
  get(target, property, receiver) {
    if (property === 'loadPublicState') {
      return () => {
        loadPublicStateCalls += 1
        return target.loadPublicState()
      }
    }
    return Reflect.get(target, property, receiver)
  },
})
const service = createShopPromotionService({
  store: countingStore,
  getCatalog: () => TEST_CATALOG,
  isEnabled: () => enabled,
  now: clock.now,
  hasActiveGameCommitment: (profileId) => inGame.has(profileId),
  setTimer: (fn, ms) => {
    const entry: TimerEntry = { fn, ms, cleared: false }
    timers.push(entry)
    return entry
  },
  clearTimer: (handle) => {
    ;(handle as TimerEntry).cleared = true
  },
})
const pendingTimers = () => timers.filter((entry) => !entry.cleared)

const ADMIN_VIEWER = { profileId: 'admin-profile-1', isAdmin: true }
const PLAYER_VIEWER = { profileId: 'p-1', isAdmin: false }
const ANON_VIEWER = { profileId: null, isAdmin: false }

await t.check('service: изключен флаг → празно, без DB заявки, без таймер, цената е редовната', () => {
  enabled = false
  clock.set('2027-01-10T10:00:00.000Z')
  const before = loadPublicStateCalls
  t.assertEqual(service.getPublicState(), { discount: null, discountReferences: [], offers: [] }, 'празно състояние')
  t.assertEqual(service.getDiscountView(ADMIN_VIEWER), null, 'няма изглед на намаления')
  t.assertEqual(service.getBannerOffersView({ profileId: 'p-1', isAdmin: false }), [], 'няма банери')
  t.assertEqual(service.recordOfferShown({ profileId: 'p-1', isAdmin: false }, 'x'), { ok: false }, 'няма отчитане')
  t.assertEqual(service.assertOfferPurchasable('x'), { ok: false, reason: 'disabled' }, 'не се купува')
  t.assertEqual(loadPublicStateCalls, before, 'нула DB заявки при изключен флаг')
  t.assertEqual(pendingTimers().length, 0, 'нула таймери')
  const coin = TEST_CATALOG[0]!
  t.assertEqual(service.resolvePurchasePrice(coin).salePriceCents, coin.regularPriceCents, 'редовна цена')
})

await t.check('service: кеш — една заявка на много достъпи; един таймер до най-близката граница', () => {
  enabled = true
  clock.set('2027-01-10T10:00:00.000Z')
  const campaign = newDiscount('кеш', { endsAt: '2027-01-10T12:00:00Z' })
  ok(store.setDiscountCampaignImage(campaign.campaignId, FAKE_IMAGE, ADMIN), 'image')
  ok(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'activate')
  const offer = offerWithImage('кеш оферта', { endsAt: '2027-01-10T11:00:00Z' })
  ok(store.activateBannerOffer(offer.offerId, ADMIN), 'activate offer')

  service.invalidate()
  const callsAfterInvalidate = loadPublicStateCalls
  for (let i = 0; i < 100; i += 1) service.getDiscountView(PLAYER_VIEWER)
  t.assertEqual(loadPublicStateCalls, callsAfterInvalidate, '100 достъпа без нова DB заявка')
  t.assertEqual(pendingTimers().length, 1, 'точно един таймер')
  t.assertEqual(pendingTimers()[0]?.ms, 3_600_000 + 25, 'до най-близката граница (оферта в 11:00)')

  const view = service.getDiscountView(PLAYER_VIEWER)
  t.assert(view !== null && !view.isPreview, 'публичен изглед')
  const coinA = view?.items.find((i) => i.productId === 'coin-a')
  t.assertEqual([coinA?.regularPriceCents, coinA?.salePriceCents], [499, 399], 'цени от ценовото ядро')
  t.assert(view?.imageUrl?.startsWith('/api/shop/promotions/images/discount/') === true, 'URL на изображението е през удостоверен маршрут')
  t.assert(!JSON.stringify(view).includes('/uploads/'), 'няма публичен файлов път')
  t.assertEqual(service.resolvePurchasePrice(TEST_CATALOG[0]!).salePriceCents, 399, 'цена за покупка е намалената')
  t.assertEqual(service.resolvePurchasePrice(TEST_CATALOG[7]!).salePriceCents, 60, 'миниатюрният остава на редовна')
})

await t.check('service: валидността следва действителното време, дори таймерът да не е стрелял', () => {
  clock.set('2027-01-10T10:59:59.999Z')
  t.assert(service.assertOfferPurchasable(store.listBannerOffers().find((o) => o.name === 'кеш оферта')!.offerId).ok, 'преди края се купува')
  const before = loadPublicStateCalls
  clock.set('2027-01-10T11:00:00.000Z')
  const state = service.getPublicState()
  t.assertEqual(state.offers.length, 0, 'офертата е изчезнала на 11:00 без да е стрелял таймер')
  t.assert(loadPublicStateCalls === before + 1, 'презареждане по граница')
  t.assertEqual(
    service.assertOfferPurchasable(store.listBannerOffers().find((o) => o.name === 'кеш оферта')!.offerId),
    { ok: false, reason: 'not_active' },
    'приключилата оферта не се купува',
  )
  t.assert(service.getDiscountView(PLAYER_VIEWER) !== null, 'намалението още важи')
  clock.set('2027-01-10T12:00:00.000Z')
  t.assertEqual(service.getDiscountView(PLAYER_VIEWER), null, 'в 12:00 намалението изчезва')
  t.assertEqual(service.resolvePurchasePrice(TEST_CATALOG[0]!).salePriceCents, 499, 'цената за покупка е редовната')
})

await t.check('service: стрелял таймер обновява кеша и известява слушателите (без нов опашат polling)', () => {
  clock.set('2027-02-01T10:00:00.000Z')
  const campaign = newDiscount('таймер', { startsAt: '2027-02-01T10:30:00Z', endsAt: '2027-02-01T11:30:00Z' })
  ok(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'schedule')
  service.invalidate()
  let notified = 0
  const unsubscribe = service.onChange(() => { notified += 1 })
  t.assertEqual(service.getPublicState().discount, null, 'още не е стартирала')
  t.assertEqual(pendingTimers().length, 1, 'един таймер')
  t.assertEqual(pendingTimers()[0]?.ms, 1_800_000 + 25, 'до 10:30')
  clock.set('2027-02-01T10:30:00.000Z')
  const fire = pendingTimers()[0]!
  fire.cleared = true // стрелян таймер вече не е висящ
  fire.fn()
  t.assertEqual(service.getPublicState().discount?.name, 'таймер', 'таймерът е стартирал кампанията')
  t.assertEqual(notified, 1, 'слушателят е известен веднъж')
  t.assertEqual(pendingTimers().length, 1, 'пренасрочен е точно един таймер (до края)')
  t.assertEqual(pendingTimers()[0]?.ms, 3_600_000 + 25, 'до 11:30')
  unsubscribe()
  ok(store.stopDiscountCampaign(campaign.campaignId, ADMIN), 'stop')
  service.invalidate()
  t.assertEqual(pendingTimers().length, 0, 'без граници няма таймер')
})

await t.check('преглед: само за избрания администратор; не влиза в кеша; покупките са блокирани', () => {
  clock.set('2027-03-01T10:00:00.000Z')
  const draft = newDiscount('чернова за преглед', { rules: { globalPercent: 50 } })
  ok(store.setDiscountCampaignImage(draft.campaignId, FAKE_IMAGE, ADMIN), 'image')
  const offerDraft = offerWithImage('чернова оферта')

  t.assertEqual(service.getDiscountView(ADMIN_VIEWER), null, 'без избор няма преглед')
  const set = service.setPreview('admin-profile-1', { discountCampaignId: draft.campaignId, offerIds: [offerDraft.offerId] })
  t.assert(set.ok, 'преглед е зададен')

  const adminView = service.getDiscountView(ADMIN_VIEWER)
  t.assert(adminView !== null && adminView.isPreview, 'администраторът вижда прегледа')
  t.assertEqual(adminView?.items.find((i) => i.productId === 'coin-a')?.salePriceCents, 250, '−50% върху 499 = 250 (249.5 ↑)')
  // Изолация: нито друг профил, нито същият профил без admin права, нито анонимен.
  t.assertEqual(service.getDiscountView(PLAYER_VIEWER), null, 'играч не вижда')
  t.assertEqual(service.getDiscountView(ANON_VIEWER), null, 'анонимен не вижда')
  t.assertEqual(service.getDiscountView({ profileId: 'admin-profile-1', isAdmin: false }), null, 'профилът без admin права не вижда')
  t.assertEqual(service.getDiscountView({ profileId: 'p-2', isAdmin: true })?.isPreview ?? null, null, 'друг администратор не вижда чуждия преглед')
  t.assertEqual(service.getPublicState().discount, null, 'кешът на публичното не съдържа прегледа')

  // Банери в преглед.
  const adminOffers = service.getBannerOffersView({ profileId: 'admin-profile-1', isAdmin: true })
  t.assertEqual(adminOffers.map((o) => [o.offerId, o.isPreview]), [[offerDraft.offerId, true]], 'админът вижда банера')
  t.assertEqual(service.getBannerOffersView({ profileId: 'p-1', isAdmin: false }), [], 'играч не вижда банера')
  t.assertEqual(service.getBannerOffersView({ profileId: 'admin-profile-1', isAdmin: false }), [], 'без admin права не вижда')
  t.assertEqual(service.recordOfferShown({ profileId: 'admin-profile-1', isAdmin: true }, offerDraft.offerId), { ok: true }, 'прегледът се приема')
  t.assertEqual(store.getLastShownAt('admin-profile-1', [offerDraft.offerId]).size, 0, 'прегледът не пише честота')
  t.assertEqual(service.recordOfferShown({ profileId: 'p-1', isAdmin: false }, offerDraft.offerId), { ok: false }, 'играч не отчита чужда чернова')

  // Покупките виждат САМО публичното.
  t.assertEqual(service.resolvePurchasePrice(TEST_CATALOG[0]!).salePriceCents, 499, 'покупка по редовна цена, не по преглед')
  t.assertEqual(service.assertOfferPurchasable(offerDraft.offerId), { ok: false, reason: 'not_active' }, 'непубликувана оферта не се купува')
  t.assert(service.isViewerInPreview('admin-profile-1') && !service.isViewerInPreview('p-1'), 'isViewerInPreview')

  // Изображенията на непубликуваното: само admin.
  t.assertEqual(service.resolveImageRef('discount', draft.campaignId, ANON_VIEWER), null, 'анонимен: 404')
  t.assertEqual(service.resolveImageRef('discount', draft.campaignId, PLAYER_VIEWER), null, 'играч: 404')
  t.assertEqual(service.resolveImageRef('offer', offerDraft.offerId, PLAYER_VIEWER), null, 'играч: 404 (оферта)')
  t.assert(service.resolveImageRef('discount', draft.campaignId, ADMIN_VIEWER) !== null, 'admin: достъп')

  // Правила за избора.
  const active = newDiscount('вече публична')
  ok(store.activateDiscountCampaign(active.campaignId, ADMIN), 'activate')
  service.invalidate()
  t.assert(!service.setPreview('admin-profile-1', { discountCampaignId: active.campaignId, offerIds: [] }).ok, 'публична кампания не е за преглед')
  t.assert(!service.setPreview('admin-profile-1', { discountCampaignId: 'няма', offerIds: [] }).ok, 'липсваща кампания')
  // Когато има публична И преглед — админът вижда прегледа, останалите публичната.
  service.setPreview('admin-profile-1', { discountCampaignId: draft.campaignId, offerIds: [] })
  t.assertEqual(service.getDiscountView(ADMIN_VIEWER)?.isPreview, true, 'админът вижда прегледа')
  t.assertEqual(service.getDiscountView(PLAYER_VIEWER)?.campaignId, active.campaignId, 'играчът вижда публичната')
  t.assertEqual(service.getDiscountView(PLAYER_VIEWER)?.isPreview, false, 'не е преглед')
  service.clearPreview('admin-profile-1')
  t.assertEqual(service.getDiscountView(ADMIN_VIEWER)?.campaignId, active.campaignId, 'след изключване админът вижда публичната')
  ok(store.stopDiscountCampaign(active.campaignId, ADMIN), 'stop')
  service.invalidate()
})

await t.check('преглед: елемент, станал публичен или изтрит, отпада; изключва се с рестарт (нов service)', () => {
  const draft = newDiscount('отпада', { rules: { globalPercent: 10 } })
  service.setPreview('admin-profile-1', { discountCampaignId: draft.campaignId, offerIds: [] })
  t.assert(service.getPreview('admin-profile-1').discountCampaignId === draft.campaignId, 'избран')
  ok(store.activateDiscountCampaign(draft.campaignId, ADMIN), 'activate')
  service.invalidate()
  t.assertEqual(service.getPreview('admin-profile-1').discountCampaignId, null, 'станалата публична отпада от прегледа')
  ok(store.stopDiscountCampaign(draft.campaignId, ADMIN), 'stop')
  service.invalidate()

  const other = newDiscount('чернова 2')
  service.setPreview('admin-profile-1', { discountCampaignId: other.campaignId, offerIds: [] })
  const restarted = createShopPromotionService({
    store, getCatalog: () => TEST_CATALOG, isEnabled: () => true, now: clock.now, hasActiveGameCommitment: () => false,
    setTimer: () => null, clearTimer: () => undefined,
  })
  t.assertEqual(restarted.getPreview('admin-profile-1'), { discountCampaignId: null, offerIds: [] }, 'нов процес = без преглед')
  ok(store.deleteDiscountCampaign(other.campaignId, ADMIN), 'delete')
  t.assertEqual(service.getPreview('admin-profile-1').discountCampaignId, null, 'изтритата отпада')
})

await t.check('банер изглед: честота (веднъж за профил / дневно по София / всяка сесия), приоритет, без игра', () => {
  clock.set('2027-04-10T10:00:00.000Z') // 13:00 в София (EEST, UTC+3)
  const once = offerWithImage('веднъж', { priority: 30, frequency: 'once_per_profile' })
  const daily = offerWithImage('дневно', { priority: 20, frequency: 'daily' })
  const session = offerWithImage('сесия', { priority: 10, frequency: 'every_session' })
  for (const o of [once, daily, session]) ok(store.activateBannerOffer(o.offerId, ADMIN), 'activate')
  service.invalidate()

  const p1 = { profileId: 'p-1', isAdmin: false }
  t.assertEqual(service.getBannerOffersView(p1).map((o) => o.offerId), [session.offerId, daily.offerId, once.offerId], 'ред по приоритет')
  const view = service.getBannerOffersView(p1)[0]!
  t.assert(!('name' in view) && view.imageUrl.startsWith('/api/shop/promotions/images/offer/'), 'без вътрешно име; изображение през удостоверен маршрут')

  for (const o of [once, daily, session]) t.assert(service.recordOfferShown(p1, o.offerId).ok, 'отчетено показване')
  // От 2026-12-22 последното показване се пази и за „всяка сесия“ (за автоматичното редуване); допустимостта ѝ не зависи от него.
  t.assertEqual(store.getLastShownAt('p-1', [session.offerId]).size, 1, '„всяка сесия“ пази само последното показване (за редуването)')
  t.assertEqual(service.getBannerOffersView(p1).map((o) => o.offerId), [session.offerId], 'веднъж и дневно вече са показани днес')
  t.assertEqual(service.getBannerOffersView({ profileId: 'p-2', isAdmin: false }).length, 3, 'друг профил ги вижда всички')

  clock.set('2027-04-10T20:59:59.000Z') // 23:59:59 София — още същият ден
  t.assertEqual(service.getBannerOffersView(p1).map((o) => o.offerId), [session.offerId], 'същият ден по София')
  clock.set('2027-04-10T21:00:00.000Z') // 00:00:00 следващ ден София
  t.assertEqual(service.getBannerOffersView(p1).map((o) => o.offerId), [session.offerId, daily.offerId], 'новият ден: дневният се връща, „веднъж“ — не')
  clock.set('2027-04-20T10:00:00.000Z')
  t.assert(!service.getBannerOffersView(p1).some((o) => o.offerId === once.offerId), '„веднъж за профил“ не се връща никога')

  inGame = new Set(['p-1'])
  t.assertEqual(service.getBannerOffersView(p1), [], 'по време на игра няма банери (сървърна защита)')
  t.assertEqual(service.recordOfferShown(p1, daily.offerId), { ok: false }, 'по време на игра не се отчита')
  inGame = new Set()
  for (const o of [once, daily, session]) ok(store.stopBannerOffer(o.offerId, ADMIN), 'stop')
  service.invalidate()
})

await t.check('покупка на оферта: неограничено; assertOfferPurchasable само за публично активна', () => {
  clock.set('2027-05-01T10:00:00.000Z')
  const offer = offerWithImage('покупка', { startsAt: '2027-05-01T12:00:00Z' })
  t.assertEqual(service.assertOfferPurchasable(offer.offerId), { ok: false, reason: 'not_active' }, 'чернова')
  ok(store.activateBannerOffer(offer.offerId, ADMIN), 'schedule')
  service.invalidate()
  t.assertEqual(service.assertOfferPurchasable(offer.offerId), { ok: false, reason: 'not_active' }, 'насрочена още не е активна')
  clock.set('2027-05-01T12:00:00.000Z')
  t.assert(service.assertOfferPurchasable(offer.offerId).ok, 'активна на началната граница')
  t.assertEqual(service.assertOfferPurchasable('00000000-0000-0000-0000-000000000000'), { ok: false, reason: 'not_found' }, 'непозната')
  ok(store.stopBannerOffer(offer.offerId, ADMIN), 'stop')
  service.invalidate()
  t.assertEqual(service.assertOfferPurchasable(offer.offerId), { ok: false, reason: 'not_active' }, 'прекратена → вече не се купува')
})

await t.check('изображения: публичното е достъпно за всеки само докато е активно', () => {
  clock.set('2027-06-01T10:00:00.000Z')
  const campaign = newDiscount('публично изображение')
  ok(store.setDiscountCampaignImage(campaign.campaignId, FAKE_IMAGE, ADMIN), 'image')
  t.assertEqual(service.resolveImageRef('discount', campaign.campaignId, ANON_VIEWER), null, 'чернова: недостъпна')
  ok(store.activateDiscountCampaign(campaign.campaignId, ADMIN), 'activate')
  service.invalidate()
  t.assert(service.resolveImageRef('discount', campaign.campaignId, ANON_VIEWER) !== null, 'активна: достъпна')
  ok(store.stopDiscountCampaign(campaign.campaignId, ADMIN), 'stop')
  service.invalidate()
  t.assertEqual(service.resolveImageRef('discount', campaign.campaignId, ANON_VIEWER), null, 'прекратена: изчезва')
  t.assertEqual(service.resolveImageRef('discount', campaign.campaignId, PLAYER_VIEWER), null, 'прекратена: и за играч')
  t.assert(service.resolveImageRef('discount', campaign.campaignId, ADMIN_VIEWER) !== null, 'admin вижда архива')
  enabled = false
  t.assertEqual(service.resolveImageRef('discount', campaign.campaignId, ADMIN_VIEWER), null, 'изключен флаг: недостъпна за всички')
  enabled = true
})

await t.check('флагът: изключването не засяга ledger-а — записаните покупки остават непроменени', () => {
  const before = countRows('shop_offer_purchase_ledger')
  const paidBefore = (raw.prepare(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE status='paid'`).get() as { c: number }).c
  enabled = false
  service.invalidate()
  t.assertEqual(countRows('shop_offer_purchase_ledger'), before, 'редовете са същите')
  t.assertEqual((raw.prepare(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE status='paid'`).get() as { c: number }).c, paidBefore, 'платените остават платени')
  t.assertEqual(service.resolvePurchasePrice(TEST_CATALOG[0]!).discounted, false, 'нови намалени цени не се прилагат')
  enabled = true
})

service.dispose()
store.close()
raw.close()
await cleanup()
t.finish()

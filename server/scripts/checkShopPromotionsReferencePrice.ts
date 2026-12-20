/**
 * checkShopPromotionsReferencePrice.ts
 *
 * „Празнични оферти“ — корекция H1 от финансовия одит: сравнителна цена
 * (зачертана цена + процент) САМО от доказана история.
 *
 *   * най-ниска доказана цена за 30-те дни ПРЕДИ началото, без самото намаление;
 *     предишните промоции участват;
 *   * фиксира се при действителния старт и не се променя (тригер);
 *   * непълна история, промяна на редовна цена по време на промоция, промяна на
 *     съдържанието → НЕ е потвърдена → публично няма сравнение;
 *   * без реално намаление спрямо сравнителната цена → няма сравнение;
 *   * L-A: изтекла кампания не се показва, дори автоматичното приключване да не е успяло.
 *
 * Изолирана temp SQLite база през реалния ensureServerDatabaseReady(); историята
 * се попълва ТЕСТОВО с изрични дати (на production такава не се измисля).
 */
import { DatabaseSync } from 'node:sqlite'
import {
  createShopPromotionStore,
  type PromotionActor,
  type ShopPromotionStore,
  type StoreResult,
} from '../src/shopPromotions/shopPromotionStore.js'
import {
  buildDiscountComparison,
  computeComparisonPercent,
  createShopPromotionService,
} from '../src/shopPromotions/shopPromotionService.js'
import { createClock, createTempDatabase, createTestRunner, TEST_CATALOG } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsReferencePrice')

const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-profile-1', displayName: 'Админ Тест' }
const FAKE_IMAGE = { content: Buffer.from('RIFF0000WEBPfake-image-bytes'), width: 100, height: 100 }

function ok<T>(result: StoreResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: неочакван отказ ${result.reason}: ${result.message} ${(result.details ?? []).join('; ')}`)
  return result.value
}

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
raw.exec('PRAGMA foreign_keys = ON;')
raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('admin-profile-1', 'Админ Тест', 'админ тест');`)
// Миграцията записва начална история с реалното време; тук историята е изцяло
// тестова и с изрични дати (чист лист).
raw.exec('DELETE FROM shop_price_history')

const clock = createClock('2026-12-20T10:00:00.000Z')
const store: ShopPromotionStore = await createShopPromotionStore(databaseFilePath, {
  getCatalog: () => TEST_CATALOG,
  now: clock.now,
})

type Content = { coins: number; vipDays: number }

function contentOf(productId: string): Content {
  const product = TEST_CATALOG.find((item) => item.productId === productId)!
  return { coins: product.coinsAmount, vipDays: product.vipDays }
}

function history(
  productId: string,
  kind: 'baseline' | 'regular_change' | 'promotion_start' | 'promotion_end',
  regular: number,
  sale: number | null,
  at: string,
  content: Content = contentOf(productId),
): void {
  const product = TEST_CATALOG.find((item) => item.productId === productId)!
  raw.prepare(`INSERT INTO shop_price_history (category, product_id, event_kind, regular_price_cents, sale_price_cents, currency, content_json, is_available, recorded_at)
               VALUES (?, ?, ?, ?, ?, 'EUR', ?, 1, ?)`).run(
    product.category, productId, kind, regular, sale, JSON.stringify({ title: product.title, ...content }), at,
  )
}

// ─── Тестова история (старт на кампанията: 2026-12-20T10:00Z → прозорец от 2026-11-20T10:00Z) ───

// coin-a: непроменена цена 499 от 01.10 → пълно покритие.
history('coin-a', 'baseline', 499, null, '2026-10-01T00:00:00.000Z')
// coin-b: 999; предишна промоция 700 (01–10.12) участва в изчислението.
history('coin-b', 'baseline', 999, null, '2026-10-01T00:00:00.000Z')
history('coin-b', 'promotion_start', 999, 700, '2026-12-01T00:00:00.000Z')
history('coin-b', 'promotion_end', 999, null, '2026-12-10T00:00:00.000Z')
// coin-c: историята започва едва на 15.12 → непълна.
history('coin-c', 'baseline', 5999, null, '2026-12-15T00:00:00.000Z')
// vip_30: преди 15 дни цената е вдигната от 689 на 789 → най-ниската в прозореца е 689.
history('vip_30', 'baseline', 689, null, '2026-10-01T00:00:00.000Z')
history('vip_30', 'regular_change', 789, null, '2026-12-05T00:00:00.000Z')
// vip_180: промяна на съдържанието в прозореца (дни VIP) → цената не е за същия продукт.
history('vip_180', 'baseline', 3989, null, '2026-10-01T00:00:00.000Z', { coins: 0, vipDays: 90 })
history('vip_180', 'regular_change', 3989, null, '2026-12-01T00:00:00.000Z')
// vip_365: редовна цена сменена докато продуктът е на промоция → аномалия.
history('vip_365', 'baseline', 6989, null, '2026-10-01T00:00:00.000Z')
history('vip_365', 'promotion_start', 6989, 5000, '2026-11-25T00:00:00.000Z')
history('vip_365', 'regular_change', 6989, null, '2026-12-01T00:00:00.000Z')
// bundle-a: записът е точно в началото на прозореца (граница) → пълно покритие.
history('bundle-a', 'baseline', 1999, null, '2026-11-20T10:00:00.000Z')

function createCampaign(name: string, extra: Record<string, unknown> = {}) {
  const campaign = ok(store.createDiscountCampaign({ name, rules: { globalPercent: 20 }, ...extra }, ADMIN), `create ${name}`)
  ok(store.setDiscountCampaignImage(campaign.campaignId, FAKE_IMAGE, ADMIN), 'image')
  return campaign
}

function referenceOf(campaignId: string, productId: string) {
  return store.listReferencePrices(campaignId).find((item) => item.productId === productId)
}

// ═══ Чисти функции ═══

await t.check('процент: закръглен НАДОЛУ (никога не завишава); под 1% → без процент; без намаление → null', () => {
  t.assertEqual(computeComparisonPercent(499, 399), 20, '20,04% → 20')
  t.assertEqual(computeComparisonPercent(1999, 1599), 20, '20,01% → 20')
  t.assertEqual(computeComparisonPercent(689, 631), 8, '8,4% → 8')
  t.assertEqual(computeComparisonPercent(1000, 999), null, '0,1% → без процент')
  t.assertEqual(computeComparisonPercent(500, 500), null, 'равна цена → null')
  t.assertEqual(computeComparisonPercent(500, 600), null, 'по-ниска сравнителна → null')
  t.assertEqual(buildDiscountComparison(undefined, 100), null, 'няма запис → няма сравнение')
  t.assertEqual(
    buildDiscountComparison({ category: 'coins', productId: 'x', referencePriceCents: 500, confirmed: false, coverage: 'partial', reason: 'partial_history', windowStart: '', windowEnd: '', computedAt: '' }, 300),
    null,
    'непотвърдена → няма сравнение',
  )
})

// ═══ Фиксиране при старта ═══

const first = createCampaign('Коледа')
await t.check('старт: сравнителната цена е най-ниската за 30 дни ПРЕДИ старта, без самото намаление', () => {
  ok(store.activateDiscountCampaign(first.campaignId, ADMIN), 'activate')
  const byProduct = (id: string) => referenceOf(first.campaignId, id)!

  const a = byProduct('coin-a')
  t.assertEqual([a.referencePriceCents, a.confirmed, a.coverage, a.reason], [499, true, 'full', null], 'coin-a: 499, потвърдена (не 399 — без текущото намаление)')
  t.assertEqual([a.windowStart, a.windowEnd], ['2026-11-20T10:00:00.000Z', '2026-12-20T10:00:00.000Z'], 'прозорец = 30 дни до старта')

  const b = byProduct('coin-b')
  t.assertEqual([b.referencePriceCents, b.confirmed], [700, true], 'coin-b: предишната промоция (700) участва')

  const c = byProduct('coin-c')
  t.assertEqual([c.confirmed, c.coverage, c.reason], [false, 'partial', 'partial_history'], 'coin-c: непълна история → НЕ е потвърдена')

  const v30 = byProduct('vip_30')
  t.assertEqual([v30.referencePriceCents, v30.confirmed], [689, true], 'vip_30: най-ниската в прозореца е 689 (преди вдигането)')

  const v180 = byProduct('vip_180')
  t.assertEqual([v180.confirmed, v180.reason], [false, 'content_changed'], 'vip_180: съдържанието е сменено в прозореца')

  const v365 = byProduct('vip_365')
  t.assertEqual([v365.confirmed, v365.reason], [false, 'price_change_during_promotion'], 'vip_365: редовна цена сменена по време на промоция')

  const bundle = byProduct('bundle-a')
  t.assertEqual([bundle.referencePriceCents, bundle.confirmed, bundle.coverage], [1999, true, 'full'], 'bundle-a: запис точно в началото на прозореца')

  t.assertEqual(referenceOf(first.campaignId, 'bundle-tiny'), undefined, 'ненамален продукт няма сравнителна цена')
  t.assertEqual(store.listReferencePrices(first.campaignId).length, 7, 'само за намалените продукти')
  t.assertEqual(store.loadPublicState().discountReferences.length, 7, 'публичното състояние ги носи (една заявка при зареждане)')
})

await t.check('сравнителната цена е фиксирана за кампанията: тригер забранява промяна; нови записи в историята не я мърдат', () => {
  const before = JSON.stringify(store.listReferencePrices(first.campaignId))
  try {
    raw.prepare(`UPDATE shop_discount_reference_prices SET reference_price_cents = 1 WHERE campaign_id = ?`).run(first.campaignId)
    throw new Error('очакваше се отказ')
  } catch (error) {
    t.assert(String(error instanceof Error ? error.message : error).includes('immutable'), 'UPDATE е забранен')
  }
  clock.set('2026-12-22T10:00:00.000Z')
  history('coin-a', 'regular_change', 100, null, '2026-12-21T10:00:00.000Z')
  t.assertEqual(JSON.stringify(store.listReferencePrices(first.campaignId)), before, 'непроменена')
  raw.exec(`DELETE FROM shop_price_history WHERE product_id = 'coin-a' AND recorded_at = '2026-12-21T10:00:00.000Z'`)
  clock.set('2026-12-20T10:00:00.000Z')
})

// ═══ Публичен изглед (service) ═══

const service = createShopPromotionService({
  store,
  getCatalog: () => TEST_CATALOG,
  isEnabled: () => true,
  now: clock.now,
  hasActiveGameCommitment: () => false,
  setTimer: () => null,
  clearTimer: () => {},
})
const PLAYER = { profileId: null, isAdmin: false }

await t.check('публичен изглед: сравнение САМО при потвърдена история И реално намаление; иначе само таксуваната цена', () => {
  const view = service.getDiscountView(PLAYER)!
  const item = (id: string) => view.items.find((entry) => entry.productId === id)!

  // −20% върху редовната цена; сравнението е спрямо сравнителната цена.
  t.assertEqual(item('coin-a').salePriceCents, 399, 'coin-a: таксува се 399')
  t.assertEqual(item('coin-a').comparison, { referencePriceCents: 499, percent: 20 }, 'coin-a: зачертана 499, −20%')
  // 799 (−20% от 999) не е под предишната промоция 700 → няма реално намаление.
  t.assertEqual(item('coin-b').salePriceCents, 799, 'coin-b: таксува се 799')
  t.assertEqual(item('coin-b').comparison, null, 'coin-b: потвърдена, но 799 > 700 → без сравнение')
  t.assertEqual(item('coin-c').comparison, null, 'coin-c: непълна история → без сравнение')
  // 631 < 689 → сравнение спрямо 689 (а не спрямо редовните 789!).
  t.assertEqual(item('vip_30').comparison, { referencePriceCents: 689, percent: 8 }, 'vip_30: 689 → 631, −8% (не −20% от 789)')
  t.assertEqual(item('vip_180').comparison, null, 'vip_180: смяна на съдържанието → без сравнение')
  t.assertEqual(item('vip_365').comparison, null, 'vip_365: аномалия → без сравнение')
  t.assertEqual(item('bundle-a').comparison, { referencePriceCents: 1999, percent: 20 }, 'bundle-a: 1999 → 1599')
  t.assertEqual(view.items.find((entry) => entry.productId === 'bundle-tiny'), undefined, 'ненамален продукт не е в изгледа')

  // Нищо вътрешно и никакъв „процент на правило“ — само сравнение.
  const text = JSON.stringify(view)
  t.assert(!text.includes('"percent":20,"currency"') && !('percent' in item('coin-a')), 'без процент на правилото')
  for (const leaked of ['reason', 'partial_history', 'windowStart', 'confirmed', 'coverage']) t.assert(!text.includes(leaked), `не изтича ${leaked}`)
  // Цените за покупка не зависят от сравнението (платежната архитектура е непроменена).
  t.assertEqual(service.resolvePurchasePricing(TEST_CATALOG[2]!).priceCents, 4799, 'coin-c се таксува намалено, въпреки липсата на сравнение')
})

// ═══ Предишните промоции участват; нова кампания има собствена фиксирана цена ═══

await t.check('следваща кампания: предишната промоция участва в прозореца; собствена сравнителна цена', () => {
  clock.set('2026-12-21T10:00:00.000Z')
  ok(store.stopDiscountCampaign(first.campaignId, ADMIN), 'stop')
  const second = createCampaign('Нова година')
  ok(store.activateDiscountCampaign(second.campaignId, ADMIN), 'activate')
  service.invalidate() // както HTTP слоят след всяка успешна мутация
  const a = referenceOf(second.campaignId, 'coin-a')!
  const view = service.getDiscountView(PLAYER)!
  const comparisonOf = (id: string) => view.items.find((entry) => entry.productId === id)!.comparison
  const firstCoinA = referenceOf(first.campaignId, 'coin-a')!.referencePriceCents
  ok(store.stopDiscountCampaign(second.campaignId, ADMIN), 'stop second')
  service.invalidate()
  // Първата кампания е била на 399 (20.12 10:00 → 21.12 10:00) → най-ниската за 30 дни е 399.
  t.assertEqual([a.referencePriceCents, a.confirmed], [399, true], 'coin-a: най-ниската включва предишната кампания (399)')
  t.assertEqual(comparisonOf('coin-a'), null, '399 не е под 399 → без сравнение (няма реално намаление)')
  t.assertEqual(comparisonOf('bundle-a'), null, 'bundle-a: предишната промоция (1599) = новата цена → без сравнение')
  t.assertEqual(firstCoinA, 499, 'първата кампания остава със своята фиксирана 499')
})

// ═══ Насрочена кампания: фиксира се при ДЕЙСТВИТЕЛНИЯ старт ═══

await t.check('насрочена кампания: сравнителната цена се фиксира към момента на началото (starts_at)', () => {
  clock.set('2026-12-21T12:00:00.000Z')
  const scheduled = createCampaign('Насрочена', { startsAt: '2026-12-24T08:00:00Z' })
  ok(store.activateDiscountCampaign(scheduled.campaignId, ADMIN), 'schedule')
  t.assertEqual(store.listReferencePrices(scheduled.campaignId).length, 0, 'преди старта няма фиксирани цени')
  clock.set('2026-12-24T08:00:30.000Z')
  store.advanceDueTransitions()
  const a = referenceOf(scheduled.campaignId, 'coin-a')
  t.assert(a !== undefined, 'фиксирана при старта')
  t.assertEqual(a!.windowEnd, '2026-12-24T08:00:00.000Z', 'прозорецът свършва в началото (starts_at)')
  ok(store.stopDiscountCampaign(scheduled.campaignId, ADMIN), 'stop')
})

// ═══ Преглед (админ) и admin /prices ═══

await t.check('преглед за администратор: изчислява се „към сега“; не се записва нищо', () => {
  clock.set('2026-12-25T10:00:00.000Z')
  const draft = createCampaign('Чернова за преглед')
  t.assert(service.setPreview('admin-profile-1', { discountCampaignId: draft.campaignId, offerIds: [] }).ok, 'избира преглед')
  const view = service.getDiscountView({ profileId: 'admin-profile-1', isAdmin: true })!
  t.assertEqual(view.isPreview, true, 'преглед')
  t.assertEqual(store.listReferencePrices(draft.campaignId).length, 0, 'прегледът не фиксира нищо')
  t.assertEqual(service.getDiscountView(PLAYER), null, 'играчът не вижда чернова')
  service.clearPreview('admin-profile-1')
})

await t.check('история без данни: не се измисля — няма сравнителна цена', () => {
  const none = store.computeReferencePrice('coins', 'няма-такъв', '2026-12-25T10:00:00.000Z')
  t.assertEqual([none.referencePriceCents, none.confirmed, none.coverage, none.reason], [null, false, 'none', 'no_history'], 'няма история')
})

// ═══ L-A: изтекла кампания не се показва, дори автоматичното приключване да не е успяло ═══

await t.check('L-A: изглед на изтекла кампания е null, когато приключването не е успяло (съгласувано с цената за покупка)', () => {
  clock.set('2026-12-26T10:00:00.000Z')
  const live = createCampaign('Кратка', { endsAt: '2026-12-26T12:00:00Z' })
  ok(store.activateDiscountCampaign(live.campaignId, ADMIN), 'activate')
  const activeState = store.loadPublicState()
  // „Заседнало“ приключване: store-ът продължава да връща активната кампания.
  const stuckStore: ShopPromotionStore = new Proxy(store, {
    get(target, property, receiver) {
      if (property === 'loadPublicState') return () => activeState
      if (property === 'getNextBoundaryIso') return () => null
      return Reflect.get(target, property, receiver)
    },
  })
  const stuckService = createShopPromotionService({
    store: stuckStore,
    getCatalog: () => TEST_CATALOG,
    isEnabled: () => true,
    now: clock.now,
    hasActiveGameCommitment: () => false,
    setTimer: () => null,
    clearTimer: () => {},
  })
  t.assert(stuckService.getDiscountView(PLAYER) !== null, 'преди края се показва')
  t.assertEqual(stuckService.resolvePurchasePricing(TEST_CATALOG[0]!).priceCents, 399, 'преди края се таксува намалено')
  clock.set('2026-12-26T12:00:00.000Z')
  t.assertEqual(stuckService.getDiscountView(PLAYER), null, 'в края изгледът е null дори при заседнало приключване')
  t.assertEqual(stuckService.resolvePurchasePricing(TEST_CATALOG[0]!).priceCents, 499, 'и цената за покупка е редовната (без разминаване → без цикъл от 409)')
})

store.close()
raw.close()
await cleanup()
t.finish()

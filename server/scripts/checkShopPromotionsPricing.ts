/**
 * checkShopPromotionsPricing.ts
 *
 * „Празнични оферти“, Етап 1 — ценово ядро (чисти функции): приоритети,
 * закръгляне в цели евроцентове, минимална цена, изключени продукти, липса на
 * натрупване, валидация на входа и проверката преди активиране.
 */
import {
  applyPercentToCents,
  isValidSalePrice,
  normalizeRuleSetInput,
  resolveCatalogPrices,
  resolveEffectivePrice,
  validateRuleSetAgainstCatalog,
  SHOP_MIN_SALE_PRICE_CENTS,
  type DiscountRuleSet,
  type ShopCatalogProduct,
} from '../src/shopPromotions/shopPricing.js'
import { createTestRunner, TEST_CATALOG } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsPricing')

function product(id: string): ShopCatalogProduct {
  const found = TEST_CATALOG.find((p) => p.productId === id)
  if (!found) throw new Error(`липсва тестов продукт ${id}`)
  return found
}

function rules(partial: Partial<DiscountRuleSet>): DiscountRuleSet {
  return { globalPercent: null, categoryPercent: {}, products: [], ...partial }
}

await t.check('закръгляне: половинката нагоре, цели центове', () => {
  t.assertEqual(applyPercentToCents(499, 10), 449, '499 -10%')   // 449.1
  t.assertEqual(applyPercentToCents(505, 10), 455, '505 -10% (454.5 → 455)')
  t.assertEqual(applyPercentToCents(999, 15), 849, '999 -15%')   // 849.15
  t.assertEqual(applyPercentToCents(1000, 90), 100, '1000 -90%')
  t.assertEqual(applyPercentToCents(789, 33), 529, '789 -33% (528.63 → 529)')
})

await t.check('свойства: резултатът е цяло, ≤ редовната и не расте с процента', () => {
  for (let regular = 50; regular <= 2500; regular += 7) {
    let previous = Number.POSITIVE_INFINITY
    for (let percent = 1; percent <= 90; percent += 1) {
      const result = applyPercentToCents(regular, percent)
      if (!Number.isInteger(result)) throw new Error(`не е цяло: ${regular}/${percent}`)
      if (result > regular) throw new Error(`над редовната: ${regular}/${percent}`)
      if (result > previous) throw new Error(`расте с процента: ${regular}/${percent}`)
      previous = result
    }
  }
})

await t.check('минимална цена: 50 цента; строго по-ниска от редовната', () => {
  t.assert(isValidSalePrice(50, 60), '50 < 60 е валидно')
  t.assert(!isValidSalePrice(49, 60), '49 е под минимума')
  t.assert(!isValidSalePrice(60, 60), 'равна на редовната не е намаление')
  t.assert(!isValidSalePrice(61, 60), 'над редовната')
  t.assert(!isValidSalePrice(50.5, 60), 'не-цяло')
  t.assertEqual(SHOP_MIN_SALE_PRICE_CENTS, 50, 'константата е 50')
})

await t.check('приоритет: ръчна цена > процент на продукт > категория > общ', () => {
  const ruleSet = rules({
    globalPercent: 10,
    categoryPercent: { coins: 20 },
    products: [
      { category: 'coins', productId: 'coin-a', percent: 30, fixedPriceCents: 300, excluded: false },
      { category: 'coins', productId: 'coin-b', percent: 40, fixedPriceCents: null, excluded: false },
    ],
  })
  const a = resolveEffectivePrice(product('coin-a'), ruleSet)
  t.assertEqual([a.source, a.salePriceCents], ['fixed', 300], 'ръчната цена печели над процента на продукта')
  const b = resolveEffectivePrice(product('coin-b'), ruleSet)
  t.assertEqual([b.source, b.salePriceCents, b.percent], ['product_percent', 599, 40], 'процентът на продукта печели над категорията')
  const c = resolveEffectivePrice(product('coin-c'), ruleSet)
  t.assertEqual([c.source, c.percent], ['category_percent', 20], 'категорията печели над общия')
  const v = resolveEffectivePrice(product('vip_30'), ruleSet)
  t.assertEqual([v.source, v.percent], ['global_percent', 10], 'общият се прилага за останалите категории')
})

await t.check('без натрупване: само едно правило се прилага', () => {
  const ruleSet = rules({ globalPercent: 50, categoryPercent: { coins: 50 }, products: [
    { category: 'coins', productId: 'coin-c', percent: 10, fixedPriceCents: null, excluded: false },
  ] })
  const price = resolveEffectivePrice(product('coin-c'), ruleSet)
  t.assertEqual(price.salePriceCents, applyPercentToCents(5999, 10), 'само -10%, не 10%+50%+50%')
})

await t.check('изрично изключен продукт не получава намаление (и от общо/категорийно)', () => {
  const ruleSet = rules({ globalPercent: 50, categoryPercent: { coins: 50 }, products: [
    { category: 'coins', productId: 'coin-a', percent: null, fixedPriceCents: null, excluded: true },
  ] })
  const a = resolveEffectivePrice(product('coin-a'), ruleSet)
  t.assertEqual([a.discounted, a.source, a.salePriceCents], [false, 'excluded', 499], 'изключен')
  t.assert(resolveEffectivePrice(product('coin-b'), ruleSet).discounted, 'другите се намаляват')
})

await t.check('невалидно избрано правило не пада към по-нископриоритетно', () => {
  // 90% върху 60 цента = 6 → под минимума; категорията (10%) НЕ се прилага.
  const ruleSet = rules({ categoryPercent: { bundle: 10 }, products: [
    { category: 'bundle', productId: 'bundle-tiny', percent: 90, fixedPriceCents: null, excluded: false },
  ] })
  const price = resolveEffectivePrice(product('bundle-tiny'), ruleSet)
  t.assertEqual([price.discounted, price.source, price.salePriceCents], [false, 'invalid_rule', 60], 'остава редовна цена')
})

await t.check('ръчна цена ≥ редовната или под минимума → без намаление', () => {
  const high = resolveEffectivePrice(product('coin-a'), rules({ products: [
    { category: 'coins', productId: 'coin-a', percent: null, fixedPriceCents: 499, excluded: false },
  ] }))
  t.assertEqual([high.discounted, high.source], [false, 'invalid_rule'], 'равна на редовната')
  const low = resolveEffectivePrice(product('coin-a'), rules({ products: [
    { category: 'coins', productId: 'coin-a', percent: null, fixedPriceCents: 49, excluded: false },
  ] }))
  t.assertEqual([low.discounted, low.source], [false, 'invalid_rule'], 'под 50 цента')
})

await t.check('общ процент върху малка цена: 60 ц. −10% = 54 (валидно), −20% = 48 (невалидно)', () => {
  t.assertEqual(resolveEffectivePrice(product('bundle-tiny'), rules({ globalPercent: 10 })).salePriceCents, 54, '−10%')
  t.assertEqual(resolveEffectivePrice(product('bundle-tiny'), rules({ globalPercent: 20 })).discounted, false, '−20%')
})

await t.check('без правила / null → редовната цена, редовните цени не се променят', () => {
  const frozen = TEST_CATALOG.map((p) => Object.freeze({ ...p }))
  const before = JSON.stringify(frozen)
  const none = resolveCatalogPrices(frozen, null)
  t.assert(none.every((p) => !p.discounted && p.salePriceCents === p.regularPriceCents), 'null правила')
  resolveCatalogPrices(frozen, rules({ globalPercent: 30 }))
  t.assertEqual(JSON.stringify(frozen), before, 'каталогът не е мутиран')
})

await t.check('детерминизъм: еднакъв вход → еднакъв изход', () => {
  const ruleSet = rules({ globalPercent: 17, categoryPercent: { vip: 25 } })
  t.assertEqual(
    JSON.stringify(resolveCatalogPrices(TEST_CATALOG, ruleSet)),
    JSON.stringify(resolveCatalogPrices(TEST_CATALOG, ruleSet)),
    'два изчисления',
  )
})

await t.check('normalizeRuleSetInput: приема валидни правила', () => {
  const result = normalizeRuleSetInput({
    globalPercent: 10,
    categoryPercent: { coins: 15, vip: null },
    products: [
      { category: 'coins', productId: ' coin-a ', fixedPriceCents: 300 },
      { category: 'bundle', productId: 'bundle-a', excluded: true },
      { category: 'vip', productId: 'vip_30', percent: 20 },
    ],
  })
  t.assert(result.ok, 'валидни')
  if (result.ok) {
    t.assertEqual(result.value.categoryPercent, { coins: 15 }, 'null категория се пропуска')
    t.assertEqual(result.value.products[0]?.productId, 'coin-a', 'productId е trim-нат')
  }
})

await t.check('normalizeRuleSetInput: отхвърля невалиден вход', () => {
  const invalid: unknown[] = [
    { globalPercent: 0 },
    { globalPercent: 91 },
    { globalPercent: 10.5 },
    { globalPercent: '10' },
    { categoryPercent: { games: 10 } },
    { categoryPercent: { coins: 100 } },
    { products: 'x' },
    { products: [{ category: 'coins', productId: '', percent: 10 }] },
    { products: [{ category: 'nope', productId: 'a', percent: 10 }] },
    { products: [{ category: 'coins', productId: 'a' }] },
    { products: [{ category: 'coins', productId: 'a', excluded: true, percent: 10 }] },
    { products: [{ category: 'coins', productId: 'a', fixedPriceCents: 49 }] },
    { products: [{ category: 'coins', productId: 'a', fixedPriceCents: 99.5 }] },
    { products: [
      { category: 'coins', productId: 'a', percent: 10 },
      { category: 'coins', productId: 'a', percent: 20 },
    ] },
    'текст',
    [],
  ]
  for (const input of invalid) {
    t.assert(!normalizeRuleSetInput(input).ok, `трябва да се отхвърли: ${JSON.stringify(input)}`)
  }
  t.assert(normalizeRuleSetInput(undefined).ok, 'липсващи правила = празен набор')
})

await t.check('валидация преди активиране: празна конфигурация и непознат продукт', () => {
  const empty = validateRuleSetAgainstCatalog(rules({}), TEST_CATALOG)
  t.assert(empty.errors.length > 0, 'няма правила → грешка')
  const unknown = validateRuleSetAgainstCatalog(rules({ products: [
    { category: 'coins', productId: 'липсва', percent: 10, fixedPriceCents: null, excluded: false },
  ] }), TEST_CATALOG)
  t.assert(unknown.errors.some((e) => e.includes('непознат')), 'непознат продукт е грешка')
})

await t.check('валидация: продуктово правило с невалидна цена е грешка; общо — предупреждение', () => {
  const productLevel = validateRuleSetAgainstCatalog(rules({ products: [
    { category: 'bundle', productId: 'bundle-tiny', percent: 90, fixedPriceCents: null, excluded: false },
    { category: 'coins', productId: 'coin-a', percent: 10, fixedPriceCents: null, excluded: false },
  ] }), TEST_CATALOG)
  t.assert(productLevel.errors.some((e) => e.includes('Миниатюрен')), 'продуктово правило → грешка')

  const global = validateRuleSetAgainstCatalog(rules({ globalPercent: 50 }), TEST_CATALOG)
  t.assertEqual(global.errors.length, 0, 'общият процент не блокира')
  t.assert(global.warnings.some((w) => w.includes('Миниатюрен')), 'предупреждение за малкия продукт')
  t.assertEqual(global.discountedCount, TEST_CATALOG.length - 1, 'всички без малкия са намалени')
})

await t.check('валидация: ако нищо не се намалява — грешка', () => {
  const nothing = validateRuleSetAgainstCatalog(rules({ categoryPercent: { coins: 10 } }), [product('bundle-tiny')])
  t.assert(nothing.errors.some((e) => e.includes('Нито един')), 'нито един продукт')
})

await t.check('валидна конфигурация без грешки', () => {
  const ok = validateRuleSetAgainstCatalog(rules({ globalPercent: 20, products: [
    { category: 'bundle', productId: 'bundle-tiny', percent: null, fixedPriceCents: null, excluded: true },
  ] }), TEST_CATALOG)
  t.assertEqual(ok.errors, [], 'без грешки')
  t.assertEqual(ok.warnings, [], 'без предупреждения (малкият е изключен изрично)')
})

t.finish()

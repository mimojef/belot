// Единно ценово ядро на „Празнични оферти“ — ЧИСТИ функции, без DB/време/IO.
// Единственото място, което изчислява намалена цена; и показването, и (в
// Етап 2) checkout-ът трябва да минават през него.
//
// Правила:
//   * Парите са цели евроцентове; никакви float стойности не се пазят.
//   * Приоритет: ръчна крайна цена > процент на продукт > процент на
//     категория > общ процент. Намаленията НЕ се натрупват.
//   * Изрично изключен продукт не получава никакво намаление.
//   * Процентът е цяло число 1..90; минималната продажна цена е 50 цента;
//     продажната цена трябва да е СТРОГО по-ниска от редовната.
//   * Закръгляне: половинката нагоре, детерминистично в цели числа:
//       floor((regular × (100 − percent) + 50) / 100)
//   * Избраното по приоритет правило не „пада“ към по-нископриоритетно, ако
//     резултатът му е невалиден — продуктът просто не се намалява (иначе
//     клиентът би получил намаление, което никой не е настроил за него).
//   * Редовните цени никога не се променят — функциите само връщат нова стойност.

export const SHOP_CATEGORIES = ['coins', 'vip', 'bundle'] as const
export type ShopCategory = (typeof SHOP_CATEGORIES)[number]

export const SHOP_MIN_SALE_PRICE_CENTS = 50
export const SHOP_MIN_DISCOUNT_PERCENT = 1
export const SHOP_MAX_DISCOUNT_PERCENT = 90
export const SHOP_MAX_PRICE_CENTS = 10_000_000
export const SHOP_MAX_RULE_PRODUCTS = 200
export const SHOP_PRODUCT_ID_MAX_LENGTH = 96

export function isShopCategory(value: unknown): value is ShopCategory {
  return typeof value === 'string' && (SHOP_CATEGORIES as readonly string[]).includes(value)
}

export type ShopCatalogProduct = {
  category: ShopCategory
  productId: string
  title: string
  regularPriceCents: number
  currency: string
  /** Съдържание на продукта (за историята на цените): 0, когато не важи. */
  coinsAmount: number
  vipDays: number
}

export type ProductDiscountRule = {
  category: ShopCategory
  productId: string
  /** Индивидуален процент (1..90) или null. */
  percent: number | null
  /** Ръчно зададена крайна цена в евроцентове или null. */
  fixedPriceCents: number | null
  /** Изрично изключване — не получава никакво намаление. */
  excluded: boolean
}

export type DiscountRuleSet = {
  globalPercent: number | null
  categoryPercent: Partial<Record<ShopCategory, number>>
  products: ProductDiscountRule[]
}

export type DiscountSource =
  | 'none'
  | 'excluded'
  | 'fixed'
  | 'product_percent'
  | 'category_percent'
  | 'global_percent'
  /** Избраното правило дава невалидна цена (под минимума / не е по-ниска) — без намаление. */
  | 'invalid_rule'

export type ResolvedShopPrice = {
  category: ShopCategory
  productId: string
  currency: string
  regularPriceCents: number
  /** Цената, която плаща клиентът. Равна на редовната, когато няма намаление. */
  salePriceCents: number
  discounted: boolean
  source: DiscountSource
  /** Само за процентните правила. */
  percent: number | null
}

export function isValidDiscountPercent(value: unknown): value is number {
  return (
    typeof value === 'number'
    && Number.isInteger(value)
    && value >= SHOP_MIN_DISCOUNT_PERCENT
    && value <= SHOP_MAX_DISCOUNT_PERCENT
  )
}

export function isValidFixedPriceCents(value: unknown): value is number {
  return (
    typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= SHOP_MIN_SALE_PRICE_CENTS
    && value <= SHOP_MAX_PRICE_CENTS
  )
}

/** Цена след процентно намаление: цели центове, половинката нагоре. */
export function applyPercentToCents(regularPriceCents: number, percent: number): number {
  return Math.floor((regularPriceCents * (100 - percent) + 50) / 100)
}

/** Валидна продажна цена: цяло число, ≥ минимума и строго под редовната. */
export function isValidSalePrice(salePriceCents: number, regularPriceCents: number): boolean {
  return (
    Number.isSafeInteger(salePriceCents)
    && Number.isSafeInteger(regularPriceCents)
    && salePriceCents >= SHOP_MIN_SALE_PRICE_CENTS
    && salePriceCents < regularPriceCents
  )
}

export function productRuleKey(category: ShopCategory, productId: string): string {
  return `${category}\u0000${productId}`
}

function indexProductRules(rules: DiscountRuleSet): Map<string, ProductDiscountRule> {
  const index = new Map<string, ProductDiscountRule>()
  for (const rule of rules.products) {
    index.set(productRuleKey(rule.category, rule.productId), rule)
  }
  return index
}

type Candidate = { source: DiscountSource; priceCents: number; percent: number | null }

function resolveWithIndex(
  product: ShopCatalogProduct,
  rules: DiscountRuleSet | null,
  productIndex: Map<string, ProductDiscountRule>,
): ResolvedShopPrice {
  const base: ResolvedShopPrice = {
    category: product.category,
    productId: product.productId,
    currency: product.currency,
    regularPriceCents: product.regularPriceCents,
    salePriceCents: product.regularPriceCents,
    discounted: false,
    source: 'none',
    percent: null,
  }

  if (rules === null) return base

  const productRule = productIndex.get(productRuleKey(product.category, product.productId)) ?? null

  if (productRule !== null && productRule.excluded) {
    return { ...base, source: 'excluded' }
  }

  let candidate: Candidate | null = null

  if (productRule !== null && productRule.fixedPriceCents !== null) {
    candidate = { source: 'fixed', priceCents: productRule.fixedPriceCents, percent: null }
  } else if (productRule !== null && productRule.percent !== null) {
    candidate = {
      source: 'product_percent',
      priceCents: applyPercentToCents(product.regularPriceCents, productRule.percent),
      percent: productRule.percent,
    }
  } else if (rules.categoryPercent[product.category] !== undefined) {
    const percent = rules.categoryPercent[product.category] as number
    candidate = {
      source: 'category_percent',
      priceCents: applyPercentToCents(product.regularPriceCents, percent),
      percent,
    }
  } else if (rules.globalPercent !== null) {
    candidate = {
      source: 'global_percent',
      priceCents: applyPercentToCents(product.regularPriceCents, rules.globalPercent),
      percent: rules.globalPercent,
    }
  }

  if (candidate === null) return base

  if (!isValidSalePrice(candidate.priceCents, product.regularPriceCents)) {
    return { ...base, source: 'invalid_rule' }
  }

  return {
    ...base,
    salePriceCents: candidate.priceCents,
    discounted: true,
    source: candidate.source,
    percent: candidate.percent,
  }
}

export function resolveEffectivePrice(
  product: ShopCatalogProduct,
  rules: DiscountRuleSet | null,
): ResolvedShopPrice {
  return resolveWithIndex(product, rules, rules === null ? new Map() : indexProductRules(rules))
}

/** Цени на целия каталог с един индекс на правилата. */
export function resolveCatalogPrices(
  catalog: readonly ShopCatalogProduct[],
  rules: DiscountRuleSet | null,
): ResolvedShopPrice[] {
  const productIndex = rules === null ? new Map<string, ProductDiscountRule>() : indexProductRules(rules)
  return catalog.map((product) => resolveWithIndex(product, rules, productIndex))
}

// ─── Нормализиране на входа от администратора ───────────────────────────────

export type RuleInputResult =
  | { ok: true; value: DiscountRuleSet }
  | { ok: false; message: string }

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOptionalPercent(raw: unknown, label: string): { ok: true; value: number | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (!isValidDiscountPercent(raw)) {
    return {
      ok: false,
      message: `${label}: процентът трябва да е цяло число от ${SHOP_MIN_DISCOUNT_PERCENT} до ${SHOP_MAX_DISCOUNT_PERCENT}.`,
    }
  }
  return { ok: true, value: raw }
}

/**
 * Строга нормализация на правилата от API/формата. Не пази нищо „на половина“:
 * първата грешка връща съобщение, а валидният резултат е канонична форма.
 */
export function normalizeRuleSetInput(raw: unknown): RuleInputResult {
  if (raw === undefined || raw === null) {
    return { ok: true, value: { globalPercent: null, categoryPercent: {}, products: [] } }
  }
  if (!isPlainRecord(raw)) {
    return { ok: false, message: 'Невалидни правила за намаление.' }
  }

  const globalResult = readOptionalPercent(raw.globalPercent, 'Общ процент')
  if (!globalResult.ok) return globalResult

  const categoryPercent: Partial<Record<ShopCategory, number>> = {}
  if (raw.categoryPercent !== undefined && raw.categoryPercent !== null) {
    if (!isPlainRecord(raw.categoryPercent)) {
      return { ok: false, message: 'Невалидни проценти по категория.' }
    }
    for (const key of Object.keys(raw.categoryPercent)) {
      if (!isShopCategory(key)) {
        return { ok: false, message: `Непозната категория "${key}".` }
      }
      const result = readOptionalPercent(raw.categoryPercent[key], `Категория ${key}`)
      if (!result.ok) return result
      if (result.value !== null) categoryPercent[key] = result.value
    }
  }

  const products: ProductDiscountRule[] = []
  if (raw.products !== undefined && raw.products !== null) {
    if (!Array.isArray(raw.products)) {
      return { ok: false, message: 'Невалиден списък с продукти.' }
    }
    if (raw.products.length > SHOP_MAX_RULE_PRODUCTS) {
      return { ok: false, message: `Най-много ${SHOP_MAX_RULE_PRODUCTS} продукта с правила.` }
    }
    const seen = new Set<string>()
    for (const item of raw.products) {
      if (!isPlainRecord(item)) return { ok: false, message: 'Невалидно правило за продукт.' }
      if (!isShopCategory(item.category)) return { ok: false, message: 'Непозната категория на продукт.' }
      const productId = typeof item.productId === 'string' ? item.productId.trim() : ''
      if (productId.length === 0 || productId.length > SHOP_PRODUCT_ID_MAX_LENGTH) {
        return { ok: false, message: 'Невалиден идентификатор на продукт.' }
      }
      const key = productRuleKey(item.category, productId)
      if (seen.has(key)) {
        return { ok: false, message: `Продуктът "${productId}" има повече от едно правило.` }
      }
      seen.add(key)

      const percentResult = readOptionalPercent(item.percent, `Продукт ${productId}`)
      if (!percentResult.ok) return percentResult

      let fixedPriceCents: number | null = null
      if (item.fixedPriceCents !== undefined && item.fixedPriceCents !== null) {
        if (!isValidFixedPriceCents(item.fixedPriceCents)) {
          return {
            ok: false,
            message: `Продукт ${productId}: ръчната цена трябва да е цяло число евроцента, най-малко ${SHOP_MIN_SALE_PRICE_CENTS}.`,
          }
        }
        fixedPriceCents = item.fixedPriceCents
      }

      const excluded = item.excluded === true
      if (item.excluded !== undefined && typeof item.excluded !== 'boolean') {
        return { ok: false, message: `Продукт ${productId}: невалидна стойност за изключване.` }
      }
      if (excluded && (percentResult.value !== null || fixedPriceCents !== null)) {
        return { ok: false, message: `Продукт ${productId}: изключен продукт не може да има процент или цена.` }
      }
      if (!excluded && percentResult.value === null && fixedPriceCents === null) {
        return { ok: false, message: `Продукт ${productId}: липсва процент, цена или изключване.` }
      }

      products.push({
        category: item.category,
        productId,
        percent: percentResult.value,
        fixedPriceCents,
        excluded,
      })
    }
  }

  return { ok: true, value: { globalPercent: globalResult.value, categoryPercent, products } }
}

// ─── Проверка на конфигурацията преди активиране ────────────────────────────

export type RuleSetValidation = {
  errors: string[]
  warnings: string[]
  /** Колко продукта от каталога реално получават намаление. */
  discountedCount: number
  prices: ResolvedShopPrice[]
}

/**
 * Проверява правилата срещу ТЕКУЩИЯ каталог. Грешки блокират активирането;
 * предупрежденията не. Правила на ниво продукт (процент/ръчна цена), които
 * дават невалидна цена, са грешки; невалидният резултат на общо/категорийно
 * правило за отделен продукт (напр. вече ниска цена) е предупреждение —
 * продуктът просто остава на редовна цена (препоръка: да се изключи изрично).
 */
export function validateRuleSetAgainstCatalog(
  rules: DiscountRuleSet,
  catalog: readonly ShopCatalogProduct[],
): RuleSetValidation {
  const errors: string[] = []
  const warnings: string[] = []

  const hasAnyRule =
    rules.globalPercent !== null
    || Object.keys(rules.categoryPercent).length > 0
    || rules.products.length > 0
  if (!hasAnyRule) {
    errors.push('Кампанията няма нито едно правило за намаление.')
  }

  const catalogIndex = new Map<string, ShopCatalogProduct>()
  for (const product of catalog) {
    catalogIndex.set(productRuleKey(product.category, product.productId), product)
  }

  for (const rule of rules.products) {
    if (!catalogIndex.has(productRuleKey(rule.category, rule.productId))) {
      errors.push(`Правило за непознат или неактивен продукт: ${rule.category}/${rule.productId}.`)
    }
  }

  const prices = resolveCatalogPrices(catalog, rules)
  const productRuleKeys = new Set(rules.products.map((rule) => productRuleKey(rule.category, rule.productId)))
  let discountedCount = 0

  for (let index = 0; index < catalog.length; index += 1) {
    const product = catalog[index] as ShopCatalogProduct
    const price = prices[index] as ResolvedShopPrice
    if (price.discounted) {
      discountedCount += 1
      continue
    }
    if (price.source !== 'invalid_rule') continue

    const label = `${product.title} (${product.category}/${product.productId}, ${product.regularPriceCents} ц.)`
    const isProductLevel = productRuleKeys.has(productRuleKey(product.category, product.productId))
    const message = `${label}: избраното правило не дава валидна цена (под ${SHOP_MIN_SALE_PRICE_CENTS} цента или не е по-ниска от редовната).`
    if (isProductLevel) errors.push(message)
    else warnings.push(`${message} Продуктът остава на редовна цена.`)
  }

  if (errors.length === 0 && discountedCount === 0) {
    errors.push('Нито един продукт от магазина не получава намаление.')
  }

  return { errors, warnings, discountedCount, prices }
}

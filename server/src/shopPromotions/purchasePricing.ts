import type { ShopCatalogProduct } from './shopPricing.js'

// Единна точка, през която покупките (монети, VIP, пакети) получават КРАЙНАТА
// цена. Цената и съдържанието се определят САМО на сървъра; клиентската
// стойност `expectedPriceCents` служи единствено за потвърждение, че клиентът
// е видял и приел тази цена — никога не я определя.
//
// „Момент на приемане на покупката“ = синхронният интервал, в който store-ът:
//   1. определя цената (resolver върху кеша на кампаниите),
//   2. сверява я с `expectedPriceCents`,
//   3. записва immutable snapshot в ledger реда (COMMIT).
// Между 1 и 3 няма `await`, а процесът е един, така че никой таймер/заявка не
// може да смени кампанията по средата. След COMMIT цената е „договорена“ и се
// променя само чрез нов pending ред (виж isPendingSnapshotCurrent в store-овете).

export type PurchasePricing = {
  /** Крайната цена в евроцентове, която ще бъде таксувана. */
  priceCents: number
  /** Редовната цена към момента (преди намаление). */
  regularPriceCents: number
  /** Кампанията, която е определила цената; null = редовна цена. */
  promotionId: string | null
}

export type PurchasePricingResolver = (product: ShopCatalogProduct) => PurchasePricing

/** По подразбиране (без модул за оферти): редовната цена, без кампания. */
export const REGULAR_PURCHASE_PRICING_RESOLVER: PurchasePricingResolver = (product) => ({
  priceCents: product.regularPriceCents,
  regularPriceCents: product.regularPriceCents,
  promotionId: null,
})

export type PriceChangedReason =
  /** Клиентът е потвърдил друга сума от тази, която сървърът определя сега. */
  | 'mismatch'
  /** Цената е намалена от кампания, а клиентът не е подал потвърдена сума. */
  | 'expected_price_missing'

export type PriceChangedFailure = {
  ok: false
  code: 'price_changed'
  reason: PriceChangedReason
  message: string
  /** Сумата, която сървърът ще таксува сега. */
  currentPriceCents: number
  regularPriceCents: number
  promotionId: string | null
}

export type CreatePendingPurchaseOptions = {
  /**
   * Сумата (в евроцентове), която клиентът е показал на потребителя и той е
   * потвърдил. undefined/null = стар клиент, който не я подава.
   */
  expectedPriceCents?: number | null
}

/**
 * Сверка на потвърдената от клиента сума със сървърната цена.
 *
 * - Подадена и различна → price_changed (никаква Stripe сесия).
 * - Липсва, а цената е резултат от кампания → price_changed: стар клиент не
 *   бива да започне плащане с неразпозната (нито потвърдена) сума. Когато
 *   системата е изключена или продуктът няма намаление, липсата е позволена
 *   (съвместимост с текущия клиент).
 */
export function evaluateExpectedPrice(
  pricing: PurchasePricing,
  expectedPriceCents: number | null | undefined,
): PriceChangedFailure | null {
  const provided = expectedPriceCents !== undefined && expectedPriceCents !== null

  if (provided && expectedPriceCents === pricing.priceCents) return null

  if (!provided) {
    if (pricing.promotionId === null) return null
    return {
      ok: false,
      code: 'price_changed',
      reason: 'expected_price_missing',
      message: 'Цената на продукта е променена. Обнови магазина и потвърди новата цена.',
      currentPriceCents: pricing.priceCents,
      regularPriceCents: pricing.regularPriceCents,
      promotionId: pricing.promotionId,
    }
  }

  return {
    ok: false,
    code: 'price_changed',
    reason: 'mismatch',
    message: 'Цената на продукта е променена. Обнови магазина и потвърди новата цена.',
    currentPriceCents: pricing.priceCents,
    regularPriceCents: pricing.regularPriceCents,
    promotionId: pricing.promotionId,
  }
}

export type ExpectedPriceParseResult =
  | { ok: true; value: number | null }
  | { ok: false; message: string }

/**
 * Разчита `expectedPriceCents` от JSON тяло. Липсва/null → null (стар клиент).
 * Подадена, но невалидна (низ, дробно, отрицателно, над лимита) → грешка: така
 * подправена стойност никога не се третира тихо като „липсваща“.
 */
export function parseExpectedPriceCents(body: Record<string, unknown>): ExpectedPriceParseResult {
  const raw = body.expectedPriceCents
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > 100_000_000) {
    return { ok: false, message: 'Невалидна потвърдена цена.' }
  }
  return { ok: true, value: raw }
}

/**
 * Pending ред е „актуален“ спрямо текущата оферта, когато снимката му съвпада
 * с ефективната цена и кампанията. Редовете от преди Етап 2 нямат
 * regular_price_cents (NULL) — тогава редовната цена е била равна на таксуваната.
 */
export function isPendingPricingCurrent(
  row: { price_cents: number; promotion_id: string | null; regular_price_cents: number | null },
  pricing: PurchasePricing,
): boolean {
  return (
    row.price_cents === pricing.priceCents
    && (row.promotion_id ?? null) === pricing.promotionId
    && (row.regular_price_cents ?? row.price_cents) === pricing.regularPriceCents
  )
}

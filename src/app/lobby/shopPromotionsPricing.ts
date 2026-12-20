// „Празнични оферти“ (Етап 4) — чиста логика на клиента за ПОКАЗВАНЕ на цени и
// за потвърдената сума. Без DOM и без мрежа.
//
// Принцип: цената, която се таксува, се определя САМО на сървъра. Клиентът
//   1. показва промоционалната цена, която сървърът му е дал (GET /api/shop/promotions);
//   2. праща `expectedPriceCents` = ТОЧНО показаната цена като потвърждение;
//   3. при несъответствие (409 price_changed) обновява данните и иска ново потвърждение.
// Така потребителят никога не плаща сума, която не е видял.

import type {
  ShopBannerOffer,
  ShopPromoCategory,
  ShopPromoDiscountItem,
  ShopPromotionsSnapshot,
  ShopPurchaseFailureCode,
} from '../network/createGameServerClient'

export type DisplayedShopPriceComparison = {
  /** Сравнителната (зачертаваната) цена — най-ниската доказана за 30 дни преди старта. */
  referencePriceCents: number
  /** Процент спрямо сравнителната цена (null, ако е под 1%). */
  percent: number | null
}

export type DisplayedShopPrice = {
  /** Редовната цена (от каталога на пакета). */
  regularPriceCents: number
  /** Цената, която се показва и се потвърждава (промоционалната, ако има). */
  effectivePriceCents: number
  /** true = сървърът таксува промоционална цена (само за потвърждението expectedPriceCents). */
  discounted: boolean
  /**
   * Сравнение (зачертана цена + процент) САМО при потвърдена история и реално
   * намаление спрямо нея. null = показва се само таксуваната цена, без каквото
   * и да е твърдение за намаление.
   */
  comparison: DisplayedShopPriceComparison | null
  currency: string
}

export function findDiscountItem(
  promotions: ShopPromotionsSnapshot | null,
  category: ShopPromoCategory,
  productId: string,
): ShopPromoDiscountItem | null {
  if (promotions === null || !promotions.enabled || promotions.discount === null) return null
  return promotions.discount.items.find((item) => item.category === category && item.productId === productId) ?? null
}

/**
 * Цената за показване на даден продукт. Намалението се показва САМО когато е
 * съгласувано с каталога на клиента (редовна цена и валута съвпадат); иначе
 * (един от двата списъка е остарял) се показва редовната цена и покупката ще
 * бъде потвърдена с нея — сървърът ще върне price_changed и данните се
 * обновяват. Така никога не се показва „намаление“ от различна базова цена.
 */
export function resolveDisplayedShopPrice(
  promotions: ShopPromotionsSnapshot | null,
  category: ShopPromoCategory,
  productId: string,
  regularPriceCents: number,
  currency: string,
): DisplayedShopPrice {
  const item = findDiscountItem(promotions, category, productId)
  if (
    item !== null
    && item.regularPriceCents === regularPriceCents
    && item.currency.toUpperCase() === currency.toUpperCase()
    && item.salePriceCents < regularPriceCents
    && item.salePriceCents > 0
  ) {
    return { regularPriceCents, effectivePriceCents: item.salePriceCents, discounted: true, comparison: readComparison(item), currency }
  }
  return { regularPriceCents, effectivePriceCents: regularPriceCents, discounted: false, comparison: null, currency }
}

/**
 * Сравнението се приема само ако е вътрешно съгласувано: сравнителната цена е
 * цяло положително число СТРОГО над таксуваната. Иначе — без сравнение (клиентът
 * никога не измисля сравнителна цена или процент сам).
 */
function readComparison(item: ShopPromoDiscountItem): DisplayedShopPriceComparison | null {
  const comparison = item.comparison
  if (comparison === null || comparison === undefined) return null
  const reference = comparison.referencePriceCents
  if (!Number.isSafeInteger(reference) || reference <= item.salePriceCents) return null
  // Процентът се приема само ако съвпада с изчислението от двете цени (закръглен надолу).
  const derived = Math.floor(((reference - item.salePriceCents) * 100) / reference)
  const percent = comparison.percent === derived && derived >= 1 ? derived : null
  return { referencePriceCents: reference, percent }
}

/** true = поне един продукт в кампанията показва сравнение с предишна цена (затова заглавието може да говори за намаления). */
export function hasConfirmedComparison(promotions: ShopPromotionsSnapshot | null): boolean {
  if (promotions === null || !promotions.enabled || promotions.discount === null) return false
  return promotions.discount.items.some((item) => readComparison(item) !== null)
}

/** Режимът „Преглед“ е активен за този профил (само администратор получава непубликувано). */
export function isShopPreviewActive(
  promotions: ShopPromotionsSnapshot | null,
  bannerOffers: readonly ShopBannerOffer[],
): boolean {
  return promotions?.discount?.isPreview === true || bannerOffers.some((offer) => offer.isPreview)
}

export type PurchaseFailureHandling = {
  message: string
  /** true = данните за магазина са остарели — презареди промоциите и пакетите. */
  refreshShop: boolean
}

/** Български текст и действие за отказ от платежен маршрут. */
export function describePurchaseFailure(
  code: ShopPurchaseFailureCode | undefined,
  serverMessage: string,
): PurchaseFailureHandling {
  switch (code) {
    case 'price_changed':
      return {
        message: 'Цената е променена. Магазинът е обновен — провери новата цена и потвърди покупката отново.',
        refreshShop: true,
      }
    case 'offer_unavailable':
      return { message: 'Тази оферта вече не е налична.', refreshShop: true }
    case 'preview_mode':
      // Обновяваме промоциите: ако прегледът вече е изчистен, бележката изчезва и покупката е възможна.
      return { message: serverMessage || 'Не можеш да купуваш, докато си в режим „Преглед“.', refreshShop: true }
    case 'checkout_session_not_recorded':
      return { message: 'Плащането не беше стартирано. Моля, опитай отново.', refreshShop: false }
    default:
      return { message: serverMessage, refreshShop: false }
  }
}

const KNOWN_CODES: readonly ShopPurchaseFailureCode[] = ['price_changed', 'preview_mode', 'offer_unavailable', 'checkout_session_not_recorded']

export function parsePurchaseFailureCode(value: unknown): ShopPurchaseFailureCode | undefined {
  return typeof value === 'string' && (KNOWN_CODES as readonly string[]).includes(value) ? (value as ShopPurchaseFailureCode) : undefined
}

/** Описание на съдържанието на банер оферта („500 000 жълтици + 7 дни VIP“). */
export function describeOfferContent(coinsAmount: number, vipDays: number): string {
  const parts: string[] = []
  if (coinsAmount > 0) parts.push(`${coinsAmount.toLocaleString('bg-BG')} жълтици`)
  if (vipDays > 0) parts.push(`${vipDays} ${vipDays === 1 ? 'ден' : 'дни'} VIP`)
  return parts.join(' + ')
}

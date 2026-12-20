// „Празнични оферти“ (Етап 4) — визуални блокове за магазина:
//   * цена с намаление: старата цена избледняла и зачеркната с червена линия,
//     новата — ясно видима и по-едра;
//   * общо тематично квадратно изображение на кампанията (заглавен блок);
//   * режим „Преглед“ — само за администрацията (сървърът праща непубликувано
//     само на админ; тук само се показва ясно, че покупки не са възможни).
// Само разметка: цените и ограниченията идват от сървъра.

import type { ShopPromotionsSnapshot } from '../network/createGameServerClient'
import { hasConfirmedComparison, type DisplayedShopPrice } from './shopPromotionsPricing'

/** dark — тъмен фон; light — светъл фон; brush — върху златната „четка“ на картите (тъмен текст). */
export type ShopPromoTone = 'dark' | 'light' | 'brush'

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function formatShopMoney(priceCents: number, currency: string): string {
  return new Intl.NumberFormat('bg-BG', { style: 'currency', currency }).format(priceCents / 100)
}

const OLD_PRICE_LINE_COLOR = '#e5383b'

/**
 * Вътрешността на ценовия елемент. БЕЗ намаление връща точно същия текст като
 * преди (магазинът изглежда и работи както досега); С намаление — два реда:
 * стара цена (избледняла, червена зачертаваща линия) и нова цена (ярка).
 */
export function renderShopPriceInner(price: DisplayedShopPrice, tone: ShopPromoTone = 'dark'): string {
  if (!price.discounted) return esc(formatShopMoney(price.regularPriceCents, price.currency))

  // Промоционална цена БЕЗ потвърдена сравнителна цена (непълна 30-дневна история,
  // аномалия или не е по-ниска от най-ниската предишна): показва се само
  // таксуваната сума — без зачертаване, процент или друго твърдение за намаление.
  if (price.comparison === null) {
    return `<span data-shop-price-current="1">${esc(formatShopMoney(price.effectivePriceCents, price.currency))}</span>`
  }

  // Зачертава се сравнителната цена (най-ниската за 30 дни преди старта), не редовната.
  const oldMoney = esc(formatShopMoney(price.comparison.referencePriceCents, price.currency))
  const newMoney = esc(formatShopMoney(price.effectivePriceCents, price.currency))
  const oldAttrs = `data-shop-price-old="1" aria-label="Стара цена ${oldMoney}" style="font-size:${tone === 'brush' ? '0.72em' : '0.82em'};font-weight:700;opacity:0.55;text-decoration-line:line-through;text-decoration-color:${OLD_PRICE_LINE_COLOR};text-decoration-thickness:2px;white-space:nowrap;"`
  if (tone === 'brush') {
    // Върху златната четка: на един ред, тъмно-червена нова цена (без значка — тясно е).
    return `<span data-shop-price-discounted="1" style="display:inline-flex;align-items:baseline;gap:8px;line-height:1;white-space:nowrap;"><s ${oldAttrs}>${oldMoney}</s><span data-shop-price-new="1" aria-label="Нова цена ${newMoney}" style="font-weight:900;color:#7f1d1d;">${newMoney}</span></span>`
  }

  const newColor = tone === 'dark' ? '#ffe066' : '#d92d20'
  const percentPill = price.comparison.percent === null
    ? ''
    : `<span data-shop-price-percent="1" style="display:inline-block;margin-left:6px;padding:2px 6px;border-radius:999px;background:#d92d20;color:#ffffff;font-size:11px;font-weight:900;line-height:1.2;vertical-align:middle;white-space:nowrap;">−${price.comparison.percent}%</span>`
  return `<span data-shop-price-discounted="1" style="display:inline-flex;flex-direction:column;align-items:inherit;gap:2px;line-height:1.1;">`
    + `<span style="display:inline-flex;align-items:center;">`
    + `<s ${oldAttrs}>${oldMoney}</s>`
    + percentPill
    + `</span>`
    + `<span data-shop-price-new="1" aria-label="Нова цена ${esc(formatShopMoney(price.effectivePriceCents, price.currency))}" style="font-weight:900;color:${newColor};white-space:nowrap;text-shadow:${tone === 'dark' ? '0 0 12px rgba(255,224,102,0.35)' : 'none'};">${esc(formatShopMoney(price.effectivePriceCents, price.currency))}</span>`
    + `</span>`
}

function formatUntil(endsAt: string | null): string | null {
  if (endsAt === null) return null
  const ms = Date.parse(endsAt)
  if (!Number.isFinite(ms)) return null
  return new Intl.DateTimeFormat('bg-BG', { timeZone: 'Europe/Sofia', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(ms))
}

/**
 * Заглавен блок на магазина: общо тематично КВАДРАТНО изображение + текст.
 * Показва се само когато има активна (или за администратор — преглеждана)
 * кампания с поне един намален продукт. Без кампания — празен низ.
 */
export function renderShopPromoHeader(promotions: ShopPromotionsSnapshot | null, tone: ShopPromoTone = 'dark'): string {
  if (promotions === null || !promotions.enabled || promotions.discount === null || promotions.discount.items.length === 0) return ''
  const discount = promotions.discount
  const until = formatUntil(discount.endsAt)
  // Твърдение за „намаления“ само когато има потвърдена сравнителна цена за поне
  // един продукт; иначе заглавието е неутрално (цени, без твърдение за намаление).
  const claimsDiscounts = hasConfirmedComparison(promotions)
  const headline = claimsDiscounts ? 'Специални цени в магазина' : 'Празнични цени в магазина'
  const subline = claimsDiscounts
    ? (until === null ? 'Намаления на избрани продукти.' : `Намаления на избрани продукти до ${esc(until)}.`)
    : (until === null ? 'Празнични цени на избрани продукти.' : `Празнични цени на избрани продукти до ${esc(until)}.`)
  const dark = tone === 'dark'
  const border = dark ? 'rgba(244,201,91,0.55)' : 'rgba(121,80,232,0.35)'
  const background = dark ? 'linear-gradient(180deg,rgba(40,28,4,0.85) 0%,rgba(12,9,2,0.95) 100%)' : '#ffffff'
  const titleColor = dark ? '#ffe066' : '#17233C'
  const textColor = dark ? 'rgba(255,255,255,0.82)' : '#475467'
  const image = discount.imageUrl === null
    ? ''
    : `<img data-shop-promo-image="1" src="${esc(discount.imageUrl)}" alt="" width="96" height="96" style="flex:0 0 auto;width:96px;height:96px;aspect-ratio:1/1;object-fit:cover;border-radius:12px;display:block;background:rgba(255,255,255,0.06);">`
  const preview = discount.isPreview
    ? `<div data-shop-promo-preview="1" style="margin-top:8px;display:inline-block;padding:4px 10px;border-radius:999px;border:1px solid #7dd3fc;background:rgba(125,211,252,0.12);color:${dark ? '#bae6fd' : '#0369a1'};font-size:12px;font-weight:900;">ПРЕГЛЕД — виждат го само администраторите. Покупки не са възможни.</div>`
    : ''
  return `
    <section data-shop-promo-header="1" data-shop-promo-claims-discount="${claimsDiscounts ? '1' : '0'}" aria-label="${headline}" style="display:flex;align-items:center;gap:14px;box-sizing:border-box;width:100%;padding:12px 14px;border-radius:12px;border:1px solid ${border};background:${background};">
      ${image}
      <div style="min-width:0;">
        <div style="font-size:18px;line-height:1.25;font-weight:900;color:${titleColor};">${headline}</div>
        <div style="margin-top:4px;font-size:13px;line-height:1.45;font-weight:700;color:${textColor};">${subline}</div>
        ${preview}
      </div>
    </section>`
}

/** Банер за режима „Преглед“ в магазина (когато няма кампания в преглед, но има оферти). */
export function renderShopPreviewNotice(active: boolean, tone: ShopPromoTone = 'dark'): string {
  if (!active) return ''
  const dark = tone === 'dark'
  return `<div data-shop-preview-notice="1" role="status" style="box-sizing:border-box;width:100%;padding:10px 14px;border-radius:10px;border:1px solid #7dd3fc;background:${dark ? 'rgba(125,211,252,0.1)' : '#e0f2fe'};color:${dark ? '#bae6fd' : '#075985'};font-size:13px;font-weight:800;line-height:1.45;">Режим „Преглед“ е активен (само за администрацията). В този режим не можеш да купуваш.</div>`
}

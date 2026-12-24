// „Празнични оферти“ (Етап 4) — самостоятелен статичен кликаем банер за
// банер оферта (жълтици и/или VIP за фиксирана цена).
//
//   фаза 'banner'  — само изображението на банера (статично, без карусели);
//                    целият банер е бутон → отваря потвърждението; затваря се САМО с ✕
//                    (клик извън банера не прави нищо и не стига до лобито отдолу);
//   фаза 'confirm' — какво се получава, цена, „само с карта“, [Купи] / [Назад].
//
// Покупка на непубликувана оферта (режим „Преглед“, само за администрацията) е
// НЕВЪЗМОЖНА: бутонът „Купи“ е изключен и сървърът отказва със 409 preview_mode.
// Цената и съдържанието са тези, които сървърът е дал; клиентът праща
// `expectedPriceCents` = показаната цена като потвърждение.

import type { ShopBannerOffer } from '../network/createGameServerClient'
import { describeOfferContent } from './shopPromotionsPricing'
import { formatShopMoney } from './renderShopPromotions'

export type ShopBannerOfferPopupState = {
  /** null = затворен. */
  offerId: string | null
  phase: 'banner' | 'confirm'
  busy: boolean
  message: string | null
  /** true = офертата вече не е налична (сървърът я отказа) — покупката е невъзможна. */
  blocked: boolean
}

export const CLOSED_SHOP_BANNER_OFFER_POPUP: ShopBannerOfferPopupState = {
  offerId: null,
  phase: 'banner',
  busy: false,
  message: null,
  blocked: false,
}

export type ShopBannerOfferPopupHandlers = {
  onOpen: (offerId: string) => void
  onBuy: (offerId: string) => void
  onBack: () => void
  onClose: () => void
}

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const FREQUENCY_NOTE = ''

export function renderShopBannerOfferPopup(
  popup: ShopBannerOfferPopupState,
  offers: readonly ShopBannerOffer[],
  light = false,
): string {
  if (popup.offerId === null) return ''
  const offer = offers.find((candidate) => candidate.offerId === popup.offerId)
  if (offer === undefined) return ''

  const content = describeOfferContent(offer.coinsAmount, offer.vipDays)
  const price = formatShopMoney(offer.priceCents, offer.currency)
  const backdrop = light ? 'rgba(16,24,40,0.55)' : 'rgba(0,0,0,0.72)'
  // right: банерът е широк до 92vw, т.е. отстои най-малко 4vw от ръба на екрана. На десктоп бутонът стърчи
  // 14 px извън ъгъла; на тесен екран отместването навън се свива, за да остане ≥10 px от десния ръб.
  const closeButton = `<button type="button" data-banner-offer-close="1" aria-label="Затвори" style="position:absolute;top:-14px;right:max(-14px,calc(10px - 4vw));width:36px;height:36px;border-radius:999px;border:2px solid rgba(255,255,255,0.85);background:#111111;color:#ffffff;font-size:18px;font-weight:900;line-height:1;cursor:pointer;z-index:2;">✕</button>`
  const previewRibbon = offer.isPreview
    ? `<div data-banner-offer-preview="1" style="position:absolute;left:10px;top:10px;z-index:2;padding:4px 10px;border-radius:999px;background:#0284c7;color:#ffffff;font-size:12px;font-weight:900;">ПРЕГЛЕД · само за администрацията</div>`
    : ''

  if (popup.phase === 'banner') {
    return `
      <div data-banner-offer-root="1" style="position:fixed;inset:0;z-index:12500;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;touch-action:none;overscroll-behavior:contain;">
        <div data-banner-offer-backdrop="1" style="position:absolute;inset:0;background:${backdrop};"></div>
        <div role="dialog" aria-modal="true" aria-label="Специална оферта" style="position:relative;max-width:min(92vw,720px);">
          ${closeButton}
          ${previewRibbon}
          <button type="button" data-banner-offer-open="${esc(offer.offerId)}" aria-label="Оферта: ${esc(content)} за ${esc(price)}. Натисни за подробности и покупка." style="display:block;padding:0;border:0;background:transparent;cursor:pointer;border-radius:14px;overflow:hidden;box-shadow:0 18px 60px rgba(0,0,0,0.55);">
            <img data-banner-offer-image="1" src="${esc(offer.imageUrl)}" alt="${esc(content)} за ${esc(price)}" style="display:block;max-width:min(92vw,720px);max-height:72vh;width:auto;height:auto;object-fit:contain;">
          </button>
        </div>
      </div>`
  }

  const dark = !light
  const panelBg = dark ? 'linear-gradient(180deg,rgba(32,30,22,0.98) 0%,rgba(8,8,8,0.99) 100%)' : '#ffffff'
  const panelBorder = dark ? '2px solid rgba(212,165,32,0.72)' : '1px solid #E4E7EC'
  const titleColor = dark ? '#f8fafc' : '#17233C'
  const textColor = dark ? 'rgba(255,255,255,0.85)' : '#344054'
  const mutedColor = dark ? 'rgba(255,255,255,0.6)' : '#667085'
  const priceColor = dark ? '#ffe066' : '#7950E8'
  const buyDisabled = popup.busy || offer.isPreview || popup.blocked === true
  const buyLabel = popup.busy ? 'Пренасочване…' : offer.isPreview ? 'Преглед — без покупка' : `Купи за ${price}`
  return `
    <div data-banner-offer-root="1" style="position:fixed;inset:0;z-index:12500;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;touch-action:none;overscroll-behavior:contain;">
      <div data-banner-offer-backdrop="1" style="position:absolute;inset:0;background:${backdrop};"></div>
      <div role="dialog" aria-modal="true" aria-labelledby="banner-offer-confirm-title" style="position:relative;width:min(100%,420px);box-sizing:border-box;border-radius:12px;border:${panelBorder};background:${panelBg};padding:20px;text-align:center;display:grid;gap:12px;">
        ${previewRibbon}
        <div id="banner-offer-confirm-title" style="font-size:20px;line-height:1.25;font-weight:900;color:${titleColor};">Потвърди покупката</div>
        <div data-banner-offer-content="1" style="font-size:17px;line-height:1.4;font-weight:800;color:${textColor};">${esc(content)}</div>
        <div data-banner-offer-price="1" style="font-size:30px;line-height:1.1;font-weight:900;color:${priceColor};">${esc(price)}</div>
        <div style="font-size:12px;line-height:1.5;font-weight:700;color:${mutedColor};">Плащане само с банкова карта (вкл. Apple Pay / Google Pay) през Stripe. Наградата е за твоя профил.${FREQUENCY_NOTE}</div>
        ${offer.isPreview ? `<div style="font-size:13px;font-weight:800;color:${dark ? '#bae6fd' : '#075985'};">Това е преглед на непубликувана оферта — не може да се купи.</div>` : ''}
        ${popup.message === null ? '' : `<div data-banner-offer-message="1" role="alert" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(248,113,113,0.55);background:rgba(248,113,113,0.1);color:${dark ? '#fecaca' : '#b42318'};font-size:13px;font-weight:800;line-height:1.45;">${esc(popup.message)}</div>`}
        <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:4px;">
          <button type="button" data-banner-offer-back="1" style="height:44px;min-width:100px;padding:0 16px;border-radius:9px;border:1px solid ${dark ? 'rgba(255,255,255,0.3)' : '#D0D5DD'};background:transparent;color:${titleColor};font-size:14px;font-weight:800;cursor:pointer;">Назад</button>
          <button type="button" data-banner-offer-buy="${esc(offer.offerId)}" ${buyDisabled ? 'disabled' : ''} style="height:44px;min-width:150px;padding:0 18px;border:0;border-radius:9px;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;font-size:14px;font-weight:900;cursor:${buyDisabled ? 'not-allowed' : 'pointer'};opacity:${buyDisabled ? '0.5' : '1'};">${esc(buyLabel)}</button>
        </div>
      </div>
    </div>`
}

export function attachShopBannerOfferPopupEventListeners(root: ParentNode, handlers: ShopBannerOfferPopupHandlers): void {
  root.querySelectorAll<HTMLElement>('[data-banner-offer-open]').forEach((element) => {
    element.addEventListener('click', () => handlers.onOpen(element.dataset.bannerOfferOpen ?? ''))
  })
  root.querySelectorAll<HTMLElement>('[data-banner-offer-buy]').forEach((element) => {
    element.addEventListener('click', () => {
      if ((element as HTMLButtonElement).disabled) return
      handlers.onBuy(element.dataset.bannerOfferBuy ?? '')
    })
  })
  root.querySelectorAll<HTMLElement>('[data-banner-offer-back]').forEach((element) => {
    element.addEventListener('click', () => handlers.onBack())
  })
  root.querySelectorAll<HTMLElement>('[data-banner-offer-close]').forEach((element) => {
    element.addEventListener('click', () => handlers.onClose())
  })
  // Клик/докосване ИЗВЪН банера не прави нищо: ръчно затваряне е само с бутона ✕ (в потвърждението — „Назад“).
  // Кликът се спира тук, за да не стига до делегираните обработчици на лобито отдолу.
  root.querySelectorAll<HTMLElement>('[data-banner-offer-root]').forEach((element) => {
    element.addEventListener('click', (event) => event.stopPropagation())
  })
}

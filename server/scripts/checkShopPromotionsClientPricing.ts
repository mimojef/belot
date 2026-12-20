/**
 * checkShopPromotionsClientPricing.ts
 *
 * „Празнични оферти“, Етап 4 — чиста клиентска логика и разметка (без DOM и
 * без мрежа):
 *   * кога се показва намаление (съгласуваност с каталога), потвърдената сума;
 *   * цена с намаление: стара цена избледняла + зачеркната с ЧЕРВЕНА линия,
 *     нова цена ясно видима; без намаление — идентичен текст като преди;
 *   * общо квадратно изображение на кампанията, бележка за „Преглед“;
 *   * банер popup: статичен кликаем банер; непубликувана оферта не се купува;
 *   * resume на поръчка по промоционална цена; текстове при отказ (409).
 */
import {
  describeOfferContent,
  describePurchaseFailure,
  findDiscountItem,
  isShopPreviewActive,
  parsePurchaseFailureCode,
  resolveDisplayedShopPrice,
} from '../../src/app/lobby/shopPromotionsPricing.js'
import { renderShopPreviewNotice, renderShopPriceInner, renderShopPromoHeader } from '../../src/app/lobby/renderShopPromotions.js'
import { CLOSED_SHOP_BANNER_OFFER_POPUP, renderShopBannerOfferPopup } from '../../src/app/lobby/renderShopBannerOfferPopup.js'
import { computeShopResumeConfirmOpen } from '../../src/app/lobby/shopResumeConfirmState.js'
import type { CoinPackageSnapshot, CoinPurchaseSnapshot, ShopBannerOffer, ShopPromotionsSnapshot } from '../../src/app/network/createGameServerClient.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsClientPricing')

const promotions = (overrides: Partial<ShopPromotionsSnapshot['discount'] & object> = {}, enabled = true): ShopPromotionsSnapshot => ({
  enabled,
  discount: {
    campaignId: 'c1',
    isPreview: false,
    imageUrl: 'http://localhost:3001/api/shop/promotions/images/discount/c1?v=i1',
    startsAt: null,
    endsAt: '2027-01-02T21:59:00.000Z',
    items: [
      { category: 'coins', productId: 'coin-a', regularPriceCents: 499, salePriceCents: 399, currency: 'EUR', comparison: { referencePriceCents: 499, percent: 20 } },
      // сравнителната цена (най-ниската за 30 дни преди старта) е 6,89 — НЕ редовната 7,89
      { category: 'vip', productId: 'vip_30', regularPriceCents: 789, salePriceCents: 631, currency: 'EUR', comparison: { referencePriceCents: 689, percent: 8 } },
      // историята не е потвърдена → сървърът не праща сравнение: само таксуваната цена
      { category: 'vip', productId: 'vip_180', regularPriceCents: 3989, salePriceCents: 3191, currency: 'EUR', comparison: null },
    ],
    ...overrides,
  },
})

const offer = (overrides: Partial<ShopBannerOffer> = {}): ShopBannerOffer => ({
  offerId: 'o1', isPreview: false, imageUrl: 'http://localhost:3001/api/shop/promotions/images/offer/o1?v=i2',
  coinsAmount: 500_000, vipDays: 7, priceCents: 499, currency: 'EUR', frequency: 'daily', priority: 10, ...overrides,
})

await t.check('[1] показваме намаление само за съгласувани данни; иначе — редовна цена', () => {
  const p = promotions()
  const hit = resolveDisplayedShopPrice(p, 'coins', 'coin-a', 499, 'EUR')
  t.assertEqual([hit.discounted, hit.effectivePriceCents, hit.regularPriceCents, hit.comparison], [true, 399, 499, { referencePriceCents: 499, percent: 20 }], 'намален продукт с потвърдено сравнение')
  const cheaper = resolveDisplayedShopPrice(p, 'vip', 'vip_30', 789, 'EUR')
  t.assertEqual([cheaper.discounted, cheaper.effectivePriceCents, cheaper.comparison], [true, 631, { referencePriceCents: 689, percent: 8 }], 'сравнението е спрямо най-ниската за 30 дни (689), не спрямо редовната (789)')
  const unconfirmed = resolveDisplayedShopPrice(p, 'vip', 'vip_180', 3989, 'EUR')
  t.assertEqual([unconfirmed.discounted, unconfirmed.effectivePriceCents, unconfirmed.comparison], [true, 3191, null], 'непотвърдена история → таксува се 31,91, но БЕЗ сравнение')
  const plain = resolveDisplayedShopPrice(p, 'coins', 'coin-b', 999, 'EUR')
  t.assertEqual([plain.discounted, plain.effectivePriceCents], [false, 999], 'продукт без намаление')
  t.assertEqual(resolveDisplayedShopPrice(p, 'vip', 'coin-a', 499, 'EUR').discounted, false, 'категорията е част от ключа')
  t.assertEqual(resolveDisplayedShopPrice(p, 'coins', 'coin-a', 599, 'EUR').effectivePriceCents, 599, 'остарял каталог на клиента (редовна цена различна) → редовната, без измислено намаление')
  t.assertEqual(resolveDisplayedShopPrice(p, 'coins', 'coin-a', 499, 'BGN').discounted, false, 'друга валута → без намаление')
  t.assertEqual(resolveDisplayedShopPrice(promotions({}, false), 'coins', 'coin-a', 499, 'EUR').discounted, false, 'флаг изключен → редовна цена')
  t.assertEqual(resolveDisplayedShopPrice(null, 'coins', 'coin-a', 499, 'EUR').effectivePriceCents, 499, 'няма данни (грешка/без мрежа) → магазинът работи както досега')
  t.assertEqual(resolveDisplayedShopPrice({ enabled: true, discount: null }, 'coins', 'coin-a', 499, 'EUR').discounted, false, 'без кампания')
  const bad = promotions()
  bad.discount!.items = [{ category: 'coins', productId: 'coin-a', regularPriceCents: 499, salePriceCents: 499, currency: 'EUR', comparison: null }]
  t.assertEqual(resolveDisplayedShopPrice(bad, 'coins', 'coin-a', 499, 'EUR').discounted, false, 'продажна цена не по-ниска от редовната → не се показва като намаление')
  bad.discount!.items = [{ category: 'coins', productId: 'coin-a', regularPriceCents: 499, salePriceCents: 0, currency: 'EUR', comparison: null }]
  t.assertEqual(resolveDisplayedShopPrice(bad, 'coins', 'coin-a', 499, 'EUR').discounted, false, 'нулева цена никога не се показва')
  const item = (comparison: { referencePriceCents: number; percent: number | null } | null) => {
    const copy = promotions()
    copy.discount!.items = [{ category: 'coins', productId: 'coin-a', regularPriceCents: 499, salePriceCents: 399, currency: 'EUR', comparison }]
    return resolveDisplayedShopPrice(copy, 'coins', 'coin-a', 499, 'EUR')
  }
  t.assertEqual(item({ referencePriceCents: 399, percent: 20 }).comparison, null, 'сравнителна цена, равна на таксуваната → без сравнение')
  t.assertEqual(item({ referencePriceCents: 300, percent: 20 }).comparison, null, 'сравнителна цена под таксуваната → без сравнение')
  t.assertEqual(item({ referencePriceCents: 499.5, percent: 20 }).comparison, null, 'нецяла сравнителна цена → без сравнение')
  t.assertEqual(item({ referencePriceCents: 499, percent: 50 }).comparison, { referencePriceCents: 499, percent: null }, 'процент, който не съвпада с двете цени → без процент (не се измисля)')
  t.assertEqual(item({ referencePriceCents: 400, percent: 0 }).comparison, { referencePriceCents: 400, percent: null }, 'под 1% → зачертана цена без процент')
  t.assertEqual(item({ referencePriceCents: 499, percent: 20 }).discounted, true, 'таксуваната цена остава за потвърждението (expectedPriceCents)')
  t.assert(findDiscountItem(p, 'coins', 'coin-a') !== null && findDiscountItem(p, 'coins', 'x') === null, 'findDiscountItem')
})

await t.check('[2] цена БЕЗ намаление: текстът е идентичен с досегашния (магазинът работи както досега)', () => {
  const plain = resolveDisplayedShopPrice(null, 'coins', 'coin-a', 499, 'EUR')
  const expected = new Intl.NumberFormat('bg-BG', { style: 'currency', currency: 'EUR' }).format(4.99)
  for (const tone of ['dark', 'light', 'brush'] as const) {
    t.assertEqual(renderShopPriceInner(plain, tone), expected.replace(/&/g, '&amp;'), `${tone}: същият текст, без обвивки`)
  }
})

await t.check('[3] цена С намаление: стара — избледняла и зачеркната с червена линия; нова — ясно видима и по-едра', () => {
  const price = resolveDisplayedShopPrice(promotions(), 'coins', 'coin-a', 499, 'EUR')
  for (const tone of ['dark', 'light', 'brush'] as const) {
    const html = renderShopPriceInner(price, tone)
    t.assert(html.includes('data-shop-price-discounted="1"'), `${tone}: маркер`)
    t.assert(!html.includes('data-shop-price-current'), `${tone}: със сравнение няма „обикновена“ цена`)
    const oldPart = /<s data-shop-price-old="1"[^>]*>([^<]*)<\/s>/.exec(html)
    t.assert(oldPart !== null, `${tone}: старата цена е в <s> (зачеркната)`)
    const oldTag = /<s data-shop-price-old="1"[^>]*style="([^"]*)"/.exec(html)![1]!
    t.assert(/text-decoration-line:line-through/.test(oldTag), `${tone}: линия през цената`)
    t.assert(/text-decoration-color:#e5383b/.test(oldTag), `${tone}: линията е ЧЕРВЕНА`)
    t.assert(/opacity:0\.5/.test(oldTag), `${tone}: избледняла`)
    t.assert(/font-size:0\.(72|82)em/.test(oldTag), `${tone}: по-дребна от новата, но четлива`)
    t.assert(/text-decoration-thickness:2px/.test(oldTag), `${tone}: видима линия`)
    const newTag = /<span data-shop-price-new="1"[^>]*style="([^"]*)"/.exec(html)![1]!
    t.assert(/font-weight:900/.test(newTag) && !/opacity/.test(newTag) && !/line-through/.test(newTag), `${tone}: новата е плътна, без зачертаване и избледняване`)
    t.assert(/color:#/.test(newTag), `${tone}: новата има собствен контрастен цвят`)
    t.assert(html.includes(new Intl.NumberFormat('bg-BG', { style: 'currency', currency: 'EUR' }).format(3.99)), `${tone}: показва новата цена 3,99`)
    t.assert(html.includes(new Intl.NumberFormat('bg-BG', { style: 'currency', currency: 'EUR' }).format(4.99)), `${tone}: показва старата цена 4,99`)
  }
  const dark = renderShopPriceInner(price, 'dark')
  t.assert(dark.includes('data-shop-price-percent="1"') && dark.includes('−20%'), 'значка с процента (когато има процент)')
  // зачертава се СРАВНИТЕЛНАТА цена (6,89), не редовната (7,89)
  const cheaper = renderShopPriceInner(resolveDisplayedShopPrice(promotions(), 'vip', 'vip_30', 789, 'EUR'), 'dark')
  const oldOf = (html: string) => /<s data-shop-price-old="1"[^>]*>([^<]*)<\/s>/.exec(html)![1]!
  const eur = (value: number) => new Intl.NumberFormat('bg-BG', { style: 'currency', currency: 'EUR' }).format(value)
  t.assertEqual(oldOf(cheaper), eur(6.89), 'зачертана е най-ниската предишна цена')
  t.assert(!cheaper.includes(eur(7.89)) && cheaper.includes('−8%'), 'не се показва редовната 7,89; процентът е от сравнителната цена')
  // непотвърдена история → само таксуваната цена: без зачертаване, без процент, без твърдение за намаление
  for (const tone of ['dark', 'light', 'brush'] as const) {
    const plainSale = renderShopPriceInner(resolveDisplayedShopPrice(promotions(), 'vip', 'vip_180', 3989, 'EUR'), tone)
    t.assert(plainSale.includes('data-shop-price-current="1"') && plainSale.includes(eur(31.91)), `${tone}: показва се само 31,91`)
    t.assert(!/<s[ >]|line-through|data-shop-price-old|data-shop-price-percent|−|opacity/.test(plainSale), `${tone}: без зачертаване, процент и избледняване`)
    t.assert(!plainSale.includes(eur(39.89)), `${tone}: редовната цена не се показва като „предишна“`)
  }
  t.assert(!renderShopPriceInner(price, 'brush').includes('data-shop-price-percent'), 'върху четката — без значка (тясно)')
  t.assert(/color:#ffe066/.test(renderShopPriceInner(price, 'dark')), 'тъмен фон: ярка жълта нова цена')
  t.assert(/color:#7f1d1d/.test(renderShopPriceInner(price, 'brush')), 'върху златна четка: тъмна нова цена (контраст)')
})

await t.check('[4] общо тематично КВАДРАТНО изображение на кампанията; без кампания — нищо', () => {
  const html = renderShopPromoHeader(promotions())
  t.assert(html.includes('data-shop-promo-image="1"'), 'има изображение')
  const img = /<img data-shop-promo-image="1"[^>]*>/.exec(html)![0]
  t.assert(/width="96"/.test(img) && /height="96"/.test(img), 'квадрат 96×96')
  t.assert(/aspect-ratio:1\/1/.test(img) && /object-fit:cover/.test(img), 'квадрат, без деформация')
  t.assert(html.includes('Специални цени') && html.includes('data-shop-promo-claims-discount="1"'), 'заглавие (има потвърдено сравнение → може да говори за намаления)')
  t.assert(html.includes('до '), 'крайна дата')
  // нито един продукт с потвърдено сравнение → неутрален текст, без твърдение за намаление
  const unconfirmedOnly = renderShopPromoHeader(promotions({
    items: [{ category: 'vip', productId: 'vip_180', regularPriceCents: 3989, salePriceCents: 3191, currency: 'EUR', comparison: null }],
  }))
  t.assert(unconfirmedOnly.includes('data-shop-promo-claims-discount="0"') && unconfirmedOnly.includes('Празнични цени'), 'неутрално заглавие')
  t.assert(!/Намален|Специални цени|отстъпк/i.test(unconfirmedOnly), 'без твърдение за намаление, когато няма потвърдено сравнение')
  t.assert(unconfirmedOnly.includes('data-shop-promo-image="1"'), 'общото изображение остава')
  t.assert(!html.includes('ПРЕГЛЕД'), 'публична кампания: без бележка за преглед')
  t.assertEqual(renderShopPromoHeader(null), '', 'няма данни')
  t.assertEqual(renderShopPromoHeader({ enabled: true, discount: null }), '', 'няма кампания')
  t.assertEqual(renderShopPromoHeader(promotions({}, false)), '', 'флагът е изключен')
  t.assertEqual(renderShopPromoHeader(promotions({ items: [] })), '', 'кампания без намалени продукти')
  t.assert(!renderShopPromoHeader(promotions({ imageUrl: null })).includes('<img'), 'без изображение — без img')
  const evil = renderShopPromoHeader(promotions({ imageUrl: 'x" onerror="alert(1)' }))
  t.assert(!/onerror="alert/.test(evil), 'URL-ът е екраниран')
})

await t.check('[5] режим „Преглед“: само бележка; покупки не са възможни', () => {
  const preview = promotions({ isPreview: true })
  const header = renderShopPromoHeader(preview)
  t.assert(header.includes('data-shop-promo-preview="1"') && header.includes('Покупки не са възможни'), 'бележка в заглавния блок')
  t.assertEqual(isShopPreviewActive(preview, []), true, 'преглед по кампания')
  t.assertEqual(isShopPreviewActive(promotions(), [offer({ isPreview: true })]), true, 'преглед по оферта')
  t.assertEqual(isShopPreviewActive(promotions(), [offer()]), false, 'публично — без преглед')
  t.assertEqual(isShopPreviewActive(null, []), false, 'няма данни')
  t.assert(renderShopPreviewNotice(true).includes('не можеш да купуваш'), 'бележка (само оферти в преглед)')
  t.assertEqual(renderShopPreviewNotice(false), '', 'без преглед — празно')
})

await t.check('[6] банер popup: статичен кликаем банер (само изображение), потвърждение, без достъп до покупка на непубликувана', () => {
  const offers = [offer()]
  const banner = renderShopBannerOfferPopup({ ...CLOSED_SHOP_BANNER_OFFER_POPUP, offerId: 'o1' }, offers)
  t.assert(banner.includes('data-banner-offer-open="o1"'), 'целият банер е бутон')
  t.assert(/<button[^>]*data-banner-offer-open[^>]*>\s*<img data-banner-offer-image="1"/.test(banner), 'бутонът съдържа изображението')
  t.assert(!banner.includes('data-banner-offer-buy'), 'фаза „банер“ — без бутон за покупка')
  t.assert(banner.includes('aria-label="Оферта:'), 'достъпно име')
  t.assert(!/@keyframes|animation:|<video|carousel|slider/i.test(banner), 'статичен — без анимации/карусели')
  t.assert(banner.includes('data-banner-offer-close'), 'може да се затвори')
  const confirm = renderShopBannerOfferPopup({ ...CLOSED_SHOP_BANNER_OFFER_POPUP, offerId: 'o1', phase: 'confirm' }, offers)
  t.assert(confirm.includes('500&nbsp;000') || confirm.includes('500 000') || /500.000 жълтици/.test(confirm), 'съдържание: жълтици')
  t.assert(confirm.includes('7 дни VIP'), 'съдържание: VIP')
  t.assert(confirm.includes('data-banner-offer-price="1"') && confirm.includes('Плащане само с банкова карта'), 'цена и „само с карта“')
  t.assert(!/<s[ >]|line-through|data-shop-price-old|data-shop-price-percent|Стара цена|−d+%/.test(banner + confirm), 'банер оферта с крайна цена: БЕЗ сравнителна цена, зачертаване и процент')
  t.assert(/data-banner-offer-buy="o1"\s+style/.test(confirm) && !/data-banner-offer-buy="o1"\s+disabled/.test(confirm), 'купи е активен за публична оферта')
  const preview = renderShopBannerOfferPopup({ ...CLOSED_SHOP_BANNER_OFFER_POPUP, offerId: 'o1', phase: 'confirm' }, [offer({ isPreview: true })])
  t.assert(/data-banner-offer-buy="o1"\s+disabled/.test(preview), 'непубликувана оферта: „Купи“ е изключен')
  t.assert(preview.includes('не може да се купи') && preview.includes('Преглед — без покупка'), 'ясно обяснение')
  const bannerPreview = renderShopBannerOfferPopup({ ...CLOSED_SHOP_BANNER_OFFER_POPUP, offerId: 'o1' }, [offer({ isPreview: true })])
  t.assert(bannerPreview.includes('data-banner-offer-preview="1"'), 'лента „ПРЕГЛЕД“ върху банера')
  const blocked = renderShopBannerOfferPopup({ ...CLOSED_SHOP_BANNER_OFFER_POPUP, offerId: 'o1', phase: 'confirm', blocked: true, message: 'Тази оферта вече не е налична.' }, offers)
  t.assert(/data-banner-offer-buy="o1"\s+disabled/.test(blocked) && blocked.includes('вече не е налична'), 'недостъпна оферта: покупката е изключена, съобщение')
  const busy = renderShopBannerOfferPopup({ ...CLOSED_SHOP_BANNER_OFFER_POPUP, offerId: 'o1', phase: 'confirm', busy: true }, offers)
  t.assert(/data-banner-offer-buy="o1"\s+disabled/.test(busy), 'зает: без двойно натискане')
  t.assertEqual(renderShopBannerOfferPopup(CLOSED_SHOP_BANNER_OFFER_POPUP, offers), '', 'затворен')
  t.assertEqual(renderShopBannerOfferPopup({ ...CLOSED_SHOP_BANNER_OFFER_POPUP, offerId: 'липсва' }, offers), '', 'непозната оферта → нищо')
  const evil = renderShopBannerOfferPopup({ ...CLOSED_SHOP_BANNER_OFFER_POPUP, offerId: 'o1' }, [offer({ imageUrl: 'x" onerror="alert(1)' })])
  t.assert(!/onerror="alert/.test(evil), 'URL-ът на банера е екраниран')
  t.assertEqual(describeOfferContent(0, 1), '1 ден VIP', 'само VIP (ед.ч.)')
  t.assertEqual(describeOfferContent(1000, 0), (1000).toLocaleString('bg-BG') + ' жълтици', 'само жълтици')
})

await t.check('[7] отказ от сървъра (409): код, текст и дали се обновява магазинът', () => {
  const price = describePurchaseFailure('price_changed', 'x')
  t.assert(price.refreshShop && price.message.includes('Цената е променена'), 'price_changed → обновяване и ново потвърждение')
  t.assert(describePurchaseFailure('preview_mode', 'Не можеш да купуваш, докато си в режим „Преглед“.').message.includes('Преглед'), 'preview_mode → текст от сървъра')
  t.assertEqual(describePurchaseFailure('preview_mode', '').refreshShop, true, 'preview_mode → обновяване (прегледът може да е изчистен)')
  t.assertEqual(describePurchaseFailure('offer_unavailable', 'x').message, 'Тази оферта вече не е налична.', 'offer_unavailable')
  t.assert(describePurchaseFailure('checkout_session_not_recorded', 'x').message.includes('не беше стартирано'), 'checkout_session_not_recorded → без URL, повторен опит')
  t.assertEqual(describePurchaseFailure(undefined, 'сървърно съобщение').message, 'сървърно съобщение', 'друго → съобщението на сървъра')
  t.assertEqual(parsePurchaseFailureCode('price_changed'), 'price_changed', 'парсване на код')
  t.assertEqual(parsePurchaseFailureCode('нещо'), undefined, 'непознат код → без код')
  t.assertEqual(parsePurchaseFailureCode(42), undefined, 'не-низ → без код')
})

const coinPackage: CoinPackageSnapshot = {
  packageId: 'coin-a', packageKey: 'a', title: 'Малък', description: '', yellowCoinsAmount: 500_000, priceCents: 499, currency: 'EUR',
  status: 'active', sortOrder: 1, showInLobby: true, isTopOffer: false,
}
const pendingAt = (priceCents: number): CoinPurchaseSnapshot => ({
  purchaseId: 'p1', packageId: 'coin-a', status: 'pending', yellowCoinsAmount: 500_000, priceCents, currency: 'EUR',
} as unknown as CoinPurchaseSnapshot)

await t.check('[8] продължаване на плащане: поръчка по промоционална цена е „актуална“ само докато кампанията тече', () => {
  const effective = (pkg: CoinPackageSnapshot) => resolveDisplayedShopPrice(promotions(), 'coins', pkg.packageId, pkg.priceCents, pkg.currency).effectivePriceCents
  const base = { shopPackages: [coinPackage], lobbyPackages: [] as CoinPackageSnapshot[] }
  // създадена по 3,99, кампанията тече → може да се продължи (без новата проверка би дала „offer-changed“)
  t.assertEqual(computeShopResumeConfirmOpen('p1', { ...base, purchases: [pendingAt(399)], getEffectivePriceCents: effective }).ok, true, 'промо цена, кампания тече → ok')
  t.assertEqual(computeShopResumeConfirmOpen('p1', { ...base, purchases: [pendingAt(399)] }).ok, false, 'без промоциите (старо поведение) → offer-changed')
  // кампанията е спряла: показваната цена е 4,99, поръчката е на 3,99 → стара оферта
  const afterStop = (pkg: CoinPackageSnapshot) => resolveDisplayedShopPrice({ enabled: true, discount: null }, 'coins', pkg.packageId, pkg.priceCents, pkg.currency).effectivePriceCents
  const stale = computeShopResumeConfirmOpen('p1', { ...base, purchases: [pendingAt(399)], getEffectivePriceCents: afterStop })
  t.assert(!stale.ok && stale.reason === 'offer-changed', 'кампанията е спряла → offer-changed')
  // редовна цена без кампания — както досега
  t.assertEqual(computeShopResumeConfirmOpen('p1', { ...base, purchases: [pendingAt(499)], getEffectivePriceCents: afterStop }).ok, true, 'редовна цена → ok (непроменено)')
  t.assertEqual(computeShopResumeConfirmOpen('p1', { ...base, purchases: [pendingAt(499)] }).ok, true, 'без функция → както досега')
})

t.finish()

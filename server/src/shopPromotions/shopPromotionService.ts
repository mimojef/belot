import { getSofiaDayBoundsUtc } from '../db/sofiaDayBounds.js'
import type { PurchasePricing } from './purchasePricing.js'
import { isShopPromotionsEnabled } from './shopPromotionsFeatureFlag.js'
import {
  resolveCatalogPrices,
  resolveEffectivePrice,
  type ResolvedShopPrice,
  type ShopCatalogProduct,
  type ShopCategory,
} from './shopPricing.js'
import type {
  BannerFrequency,
  BannerOfferSnapshot,
  DiscountCampaignSnapshot,
  PromotionImageRecord,
  PublicPromotionState,
  ReferencePrice,
  ShopPromotionStore,
} from './shopPromotionStore.js'
import { HOURLY_BANNER_INTERVAL_MINUTES, isHourlyWindowFrequency } from './shopPromotionStore.js'

// Кеш + публични изгледи + режим „Преглед“ на „Празнични оферти“.
//
// Производителност:
//   * Игровите ходове не пипат този модул изобщо.
//   * Активното състояние живее в паметта; зарежда се от DB само при старт на
//     първия достъп, при административна промяна и при достигане на следващата
//     времева граница. Няма периодично сканиране и няма polling.
//   * ЕДИН setTimeout до най-близката граница (начало/край). Таймерът е само
//     оптимизация за известяване — валидността се проверява спрямо ДЕЙСТВИТЕЛНОТО
//     време при всеки достъп (now >= nextBoundary → презареждане), така че
//     закъснял/изгубен таймер никога не дава остаряла цена или оферта.
//   * При изключен флаг: нито DB заявка, нито таймер.
//
// Режим „Преглед“ (само admin): изолиран по profileId на администратора, само
// в паметта (изчиства се при рестарт). Показва НЕПУБЛИКУВАНИ (чернова /
// насрочени) елементи САМО на този администратор; никога не влиза в кеша,
// никога не се връща на друг профил, а покупките са блокирани (виж
// resolvePurchasePrice / assertOfferPurchasable — те виждат само публично
// активните).

const MAX_TIMER_DELAY_MS = 2_000_000_000
const TIMER_SLACK_MS = 25
const MAX_PREVIEW_OFFERS = 20
const RETRY_STALE_BOUNDARY_MS = 60_000

/**
 * Сравнение за показване (зачертана цена + процент). Присъства САМО при
 * потвърдена история (30 дни преди старта, без самото намаление) и реално
 * намаление спрямо тази цена. Иначе `comparison` е null и клиентът показва
 * само таксуваната цена — без сравнителна цена, процент или твърдение за намаление.
 */
export type ShopDiscountComparisonView = {
  referencePriceCents: number
  /** Цял процент, закръглен НАДОЛУ (никога не завишава намалението); null, ако е под 1%. */
  percent: number | null
}

export type ShopDiscountItemView = {
  category: ShopCategory
  productId: string
  /** Текущата редовна цена на каталога (за съгласуваност с клиента; НЕ е сравнителна цена). */
  regularPriceCents: number
  /** Таксуваната цена. */
  salePriceCents: number
  currency: string
  comparison: ShopDiscountComparisonView | null
}

/** Закръглен надолу процент на намалението спрямо сравнителната цена. */
export function computeComparisonPercent(referencePriceCents: number, salePriceCents: number): number | null {
  if (!(referencePriceCents > 0) || !(salePriceCents < referencePriceCents)) return null
  const percent = Math.floor(((referencePriceCents - salePriceCents) * 100) / referencePriceCents)
  return percent >= 1 ? percent : null
}

export function buildDiscountComparison(
  reference: ReferencePrice | undefined,
  salePriceCents: number,
): ShopDiscountComparisonView | null {
  if (
    reference === undefined
    || !reference.confirmed
    || reference.referencePriceCents === null
    || reference.referencePriceCents <= salePriceCents
  ) {
    return null
  }
  return {
    referencePriceCents: reference.referencePriceCents,
    percent: computeComparisonPercent(reference.referencePriceCents, salePriceCents),
  }
}

export type ShopDiscountView = {
  campaignId: string
  isPreview: boolean
  imageUrl: string | null
  startsAt: string | null
  endsAt: string | null
  items: ShopDiscountItemView[]
}

export type BannerOfferView = {
  offerId: string
  isPreview: boolean
  imageUrl: string
  coinsAmount: number
  vipDays: number
  priceCents: number
  currency: 'EUR'
  frequency: BannerFrequency
  priority: number
  /**
   * Само „При всяка сесия и на всеки час“ (session_hourly): общият часов интервал още тече. Офертата е допустима САМО при ново
   * зареждане на страницата (клиентът го знае; reconnect не е ново зареждане); без презареждане — едва когато интервалът изтече.
   */
  intervalBlocked?: boolean
}

/**
 * Банер оферти за WebSocket push към профил в реално време (без HTTP). `offers` е същото, което връща
 * GET /banner-offers (честота и приоритет вече приложени, празно при игра); `liveOfferIds` са ВСИЧКИ
 * публично активни, неизтекли оферти (без честота) — клиентът затваря показан банер, чиято оферта вече
 * не е сред тях (прекратена/изтекла); `deferred` = има активни оферти, но профилът е в игра и ги
 * получава едва при връщане в лобито.
 */
export type BannerOffersPush = {
  offers: BannerOfferView[]
  liveOfferIds: string[]
  deferred: boolean
  /** Виж ShopBannerOffersMessage.recheckInMs („На всеки час“). */
  recheckInMs: number | null
}

export type PreviewSelection = {
  discountCampaignId: string | null
  offerIds: string[]
}

export type ViewerContext = { profileId: string | null; isAdmin: boolean }

export type OfferPurchasabilityResult =
  | { ok: true; offer: BannerOfferSnapshot }
  | { ok: false; reason: 'disabled' | 'not_found' | 'not_active' | 'ended' }

export type ImageAccessRef = { imageId: string }

export type ShopPromotionServiceDeps = {
  store: ShopPromotionStore
  getCatalog: () => ShopCatalogProduct[]
  /** По подразбиране SHOP_PROMOTIONS_ENABLED. */
  isEnabled?: () => boolean
  now?: () => Date
  /** Сървърна проверка „профилът е в игра / има ангажимент“ (в паметта на процеса). */
  hasActiveGameCommitment: (profileId: string) => boolean
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  logError?: (message: string, error: unknown) => void
}

export type ShopPromotionService = {
  isEnabled(): boolean
  /** Публично активното (кеш). Празно при изключен флаг. */
  getPublicState(): PublicPromotionState
  invalidate(): void
  /**
   * Само при ИЗКЛЮЧЕН флаг: приключва изтеклите активни промоции (освобождава
   * каталога) и, ако има активна с краен час, насрочва един таймер до него. Не
   * стартира насрочени и не създава публично състояние. Без промоции — нито
   * заявка след първата проверка, нито таймер.
   */
  settleWhileDisabled(): void
  onChange(listener: () => void): () => void
  // ─── Изгледи за клиента ───
  getDiscountView(viewer: ViewerContext): ShopDiscountView | null
  getBannerOffersView(viewer: { profileId: string; isAdmin: boolean }): BannerOfferView[]
  recordOfferShown(viewer: { profileId: string; isAdmin: boolean }, offerId: string): { ok: boolean }
  /** Съдържанието на WS съобщението `shop_banner_offers` за профил (публично; без администраторски прегледи). */
  getBannerOffersPush(profileId: string, isAdmin?: boolean): BannerOffersPush
  // ─── Гаранции за покупки (Етап 2) ───
  /** Цена за ПОКУПКА: само публично активна кампания, никога „Преглед“. */
  resolvePurchasePrice(product: ShopCatalogProduct): ResolvedShopPrice
  /**
   * Крайна цена за покупка + коя кампания я определя (promotionId). Единствен
   * вход за store-овете на монети / VIP / пакети; чист, синхронен, без DB заявки
   * освен презареждането на кеша при достигната граница.
   */
  resolvePurchasePricing(product: ShopCatalogProduct): PurchasePricing
  /** Банер офертата може ли да се купи в момента (само публично активна). */
  assertOfferPurchasable(offerId: string): OfferPurchasabilityResult
  /** true = администраторът има избран непубликуван елемент за преглед. */
  isViewerInPreview(profileId: string): boolean
  // ─── Преглед ───
  getPreview(adminProfileId: string): PreviewSelection
  setPreview(adminProfileId: string, selection: PreviewSelection): { ok: true; value: PreviewSelection } | { ok: false; message: string }
  clearPreview(adminProfileId: string): void
  // ─── Изображения ───
  resolveImageRef(kind: 'discount' | 'offer', id: string, viewer: ViewerContext): ImageAccessRef | null
  loadImage(imageId: string): PromotionImageRecord | null
  /** URL на изображението за администратора (всякакъв статус; достъпът е само за admin). */
  buildImageUrl(kind: 'discount' | 'offer', id: string, imageId: string | null): string | null
  dispose(): void
}

export const SHOP_PROMOTION_IMAGE_ROUTE_PREFIX = '/api/shop/promotions/images'

function isUnpublished(status: string): boolean {
  return status === 'draft' || status === 'scheduled'
}

/** Началото на текущия ден по София като UTC ISO низ. */
export function getSofiaDayStartIso(now: Date): string {
  return `${getSofiaDayBoundsUtc(now).todayStart.replace(' ', 'T')}.000Z`
}

export function createShopPromotionService(deps: ShopPromotionServiceDeps): ShopPromotionService {
  const { store } = deps
  const nowFn = deps.now ?? (() => new Date())
  const isEnabled = deps.isEnabled ?? (() => isShopPromotionsEnabled())
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => {
    const handle = setTimeout(fn, ms)
    handle.unref()
    return handle
  })
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout))
  const logError = deps.logError ?? ((message: string, error: unknown) => console.error(message, error))

  const EMPTY_STATE: PublicPromotionState = { discount: null, discountReferences: [], offers: [] }

  let cache: { state: PublicPromotionState; nextBoundaryMs: number | null } | null = null
  let timerHandle: unknown = null
  let disabledTimerHandle: unknown = null
  const listeners = new Set<() => void>()
  const previews = new Map<string, PreviewSelection>()

  function notify(): void {
    for (const listener of listeners) {
      try {
        listener()
      } catch (error) {
        logError('[shop-promotions] change listener failed', error)
      }
    }
  }

  function disarmTimer(): void {
    if (timerHandle !== null) {
      clearTimer(timerHandle)
      timerHandle = null
    }
  }

  function disarmDisabledTimer(): void {
    if (disabledTimerHandle !== null) {
      clearTimer(disabledTimerHandle)
      disabledTimerHandle = null
    }
  }

  function settleWhileDisabled(): void {
    disarmDisabledTimer()
    if (isEnabled()) return
    try {
      store.finishExpiredActive()
      const endIso = store.getNextActiveEndIso()
      if (endIso === null) return
      const endMs = Date.parse(endIso)
      if (!Number.isFinite(endMs)) return
      // Край в миналото след приключването = неуспешен опит: повторение след 1 мин, не в плътен цикъл.
      const untilEndMs = endMs - nowFn().getTime()
      const delay = untilEndMs <= 0
        ? RETRY_STALE_BOUNDARY_MS
        : Math.min(untilEndMs + TIMER_SLACK_MS, MAX_TIMER_DELAY_MS)
      disabledTimerHandle = setTimer(() => {
        disabledTimerHandle = null
        settleWhileDisabled()
      }, delay)
    } catch (error) {
      logError('[shop-promotions] settle while disabled failed', error)
    }
  }

  function armTimer(nextBoundaryMs: number | null): void {
    disarmTimer()
    if (nextBoundaryMs === null) return
    const delay = Math.min(Math.max(nextBoundaryMs - nowFn().getTime() + TIMER_SLACK_MS, 1), MAX_TIMER_DELAY_MS)
    timerHandle = setTimer(() => {
      timerHandle = null
      try {
        refresh()
        notify()
      } catch (error) {
        logError('[shop-promotions] boundary refresh failed', error)
      }
    }, delay)
  }

  function refresh(): PublicPromotionState {
    disarmDisabledTimer()
    const state = store.loadPublicState()
    const boundaryIso = store.getNextBoundaryIso()
    let nextBoundaryMs: number | null = boundaryIso === null ? null : Date.parse(boundaryIso)
    if (nextBoundaryMs !== null && !Number.isFinite(nextBoundaryMs)) nextBoundaryMs = null
    // Граница в миналото след презареждане = преход, който не успя да се приложи
    // (напр. блокиран старт). Повторен опит най-рано след 1 минута, а не при
    // всяка заявка.
    const nowMs = nowFn().getTime()
    if (nextBoundaryMs !== null && nextBoundaryMs <= nowMs) nextBoundaryMs = nowMs + RETRY_STALE_BOUNDARY_MS
    cache = { state, nextBoundaryMs }
    armTimer(cache.nextBoundaryMs)
    return state
  }

  function getPublicState(): PublicPromotionState {
    if (!isEnabled()) {
      if (timerHandle !== null) disarmTimer()
      cache = null
      return EMPTY_STATE
    }
    const nowMs = nowFn().getTime()
    if (cache === null || (cache.nextBoundaryMs !== null && nowMs >= cache.nextBoundaryMs)) {
      // Достигната граница (или първо зареждане): задължително презареждане по
      // действителното време, независимо дали таймерът е стрелял.
      const changedByBoundary = cache !== null
      refresh()
      if (changedByBoundary) notify()
    }
    return (cache as { state: PublicPromotionState }).state
  }

  function invalidate(): void {
    if (!isEnabled()) {
      cache = null
      // След административна промяна (напр. прекратяване) при изключен флаг.
      settleWhileDisabled()
      return
    }
    refresh()
    notify()
  }

  function onChange(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  // ─── Изображения ───

  function buildImageUrl(kind: 'discount' | 'offer', id: string, imageId: string | null): string | null {
    if (imageId === null) return null
    return `${SHOP_PROMOTION_IMAGE_ROUTE_PREFIX}/${kind}/${id}?v=${imageId}`
  }

  // ─── Преглед ───

  function getPreview(adminProfileId: string): PreviewSelection {
    const selection = previews.get(adminProfileId)
    if (selection === undefined) return { discountCampaignId: null, offerIds: [] }
    // Чистим елементи, които вече са станали публични / изтрити.
    const discount = selection.discountCampaignId === null ? null : store.getDiscountCampaign(selection.discountCampaignId)
    const offerIds = selection.offerIds.filter((id) => {
      const offer = store.getBannerOffer(id)
      return offer !== null && isUnpublished(offer.status)
    })
    const cleaned: PreviewSelection = {
      discountCampaignId: discount !== null && isUnpublished(discount.status) ? discount.campaignId : null,
      offerIds,
    }
    if (cleaned.discountCampaignId === null && cleaned.offerIds.length === 0) previews.delete(adminProfileId)
    else previews.set(adminProfileId, cleaned)
    return cleaned
  }

  function setPreview(
    adminProfileId: string,
    selection: PreviewSelection,
  ): { ok: true; value: PreviewSelection } | { ok: false; message: string } {
    if (selection.offerIds.length > MAX_PREVIEW_OFFERS) {
      return { ok: false, message: `Най-много ${MAX_PREVIEW_OFFERS} оферти за преглед.` }
    }
    if (selection.discountCampaignId !== null) {
      const campaign = store.getDiscountCampaign(selection.discountCampaignId)
      if (campaign === null) return { ok: false, message: 'Кампанията за преглед не е намерена.' }
      if (!isUnpublished(campaign.status)) {
        return { ok: false, message: 'Прегледът е само за непубликувани кампании (чернова или насрочена).' }
      }
    }
    const uniqueOfferIds = Array.from(new Set(selection.offerIds))
    for (const offerId of uniqueOfferIds) {
      const offer = store.getBannerOffer(offerId)
      if (offer === null) return { ok: false, message: 'Офертата за преглед не е намерена.' }
      if (!isUnpublished(offer.status)) {
        return { ok: false, message: 'Прегледът е само за непубликувани оферти (чернова или насрочена).' }
      }
    }
    const value: PreviewSelection = { discountCampaignId: selection.discountCampaignId, offerIds: uniqueOfferIds }
    if (value.discountCampaignId === null && value.offerIds.length === 0) previews.delete(adminProfileId)
    else previews.set(adminProfileId, value)
    return { ok: true, value }
  }

  function clearPreview(adminProfileId: string): void {
    previews.delete(adminProfileId)
  }

  function isViewerInPreview(profileId: string): boolean {
    if (!previews.has(profileId)) return false
    const cleaned = getPreview(profileId)
    return cleaned.discountCampaignId !== null || cleaned.offerIds.length > 0
  }

  // ─── Изглед на намаленията ───

  function buildDiscountView(
    campaign: DiscountCampaignSnapshot,
    isPreview: boolean,
    fixedReferences: readonly ReferencePrice[],
  ): ShopDiscountView {
    const prices = resolveCatalogPrices(deps.getCatalog(), campaign.rules)
    const referenceByKey = new Map(fixedReferences.map((reference) => [`${reference.category}/${reference.productId}`, reference]))
    const previewAsOfIso = isPreview ? nowFn().toISOString() : null
    const items: ShopDiscountItemView[] = []
    for (const price of prices) {
      if (!price.discounted) continue
      // Публична кампания: ФИКСИРАНАТА при старта сравнителна цена (без запис —
      // няма запис = няма сравнение). Преглед (още не е стартирала): изчислена
      // „към сега“ само за показване на администратора; реалната се фиксира при старта.
      const reference = previewAsOfIso === null
        ? referenceByKey.get(`${price.category}/${price.productId}`)
        : store.computeReferencePrice(price.category, price.productId, previewAsOfIso)
      items.push({
        category: price.category,
        productId: price.productId,
        regularPriceCents: price.regularPriceCents,
        salePriceCents: price.salePriceCents,
        currency: price.currency,
        comparison: buildDiscountComparison(reference, price.salePriceCents),
      })
    }
    return {
      campaignId: campaign.campaignId,
      isPreview,
      imageUrl: buildImageUrl('discount', campaign.campaignId, campaign.imageId),
      startsAt: campaign.startsAt,
      endsAt: campaign.endsAt,
      items,
    }
  }

  function getDiscountView(viewer: ViewerContext): ShopDiscountView | null {
    if (!isEnabled()) return null

    if (viewer.isAdmin && viewer.profileId !== null) {
      const preview = getPreview(viewer.profileId)
      if (preview.discountCampaignId !== null) {
        const campaign = store.getDiscountCampaign(preview.discountCampaignId)
        if (campaign !== null && isUnpublished(campaign.status)) return buildDiscountView(campaign, true, [])
      }
    }

    const state = getPublicState()
    const active = state.discount
    if (active === null) return null
    // Същата проверка като при цената за покупка (resolvePurchasePricing): ако
    // автоматичното приключване още не е успяло (повторен опит до 60 s), изтекла
    // кампания НЕ се показва — иначе клиентът би виждал промо цена, а сървърът би
    // таксувал редовната (цикъл от 409 price_changed).
    if (active.endsAt !== null && Date.parse(active.endsAt) <= nowFn().getTime()) return null
    return buildDiscountView(active, false, state.discountReferences)
  }

  // ─── Банер оферти ───

  function toBannerView(offer: BannerOfferSnapshot, isPreview: boolean, intervalBlocked = false): BannerOfferView | null {
    const imageUrl = buildImageUrl('offer', offer.offerId, offer.imageId)
    if (imageUrl === null) return null
    return {
      offerId: offer.offerId,
      isPreview,
      imageUrl,
      coinsAmount: offer.coinsAmount,
      vipDays: offer.vipDays,
      priceCents: offer.priceCents,
      currency: offer.currency,
      frequency: offer.frequency,
      priority: offer.priority,
      ...(offer.frequency === 'session_hourly' ? { intervalBlocked } : {}),
    }
  }

  function getBannerOffersView(viewer: { profileId: string; isAdmin: boolean }): BannerOfferView[] {
    return computeBannerOffers(viewer).offers
  }

  function computeBannerOffers(viewer: { profileId: string; isAdmin: boolean }): { offers: BannerOfferView[]; recheckInMs: number | null } {
    if (!isEnabled()) return { offers: [], recheckInMs: null }
    // Никога по време на игра, reconnect или resume: сървърна защита в
    // дълбочина (клиентът също не показва).
    if (deps.hasActiveGameCommitment(viewer.profileId)) return { offers: [], recheckInMs: null }

    const now = nowFn()
    const nowMs = now.getTime()
    const publicOffers = getPublicState().offers.filter(
      (offer) => offer.endsAt === null || Date.parse(offer.endsAt) > nowMs,
    )

    // Автоматично редуване: сред допустимите (по честота) публични оферти първа е тази, която профилът не е
    // виждал или е виждал НАЙ-ОТДАВНА (shop_banner_offer_frequency.last_shown_at — съществуващата история);
    // при равенство решава приоритетът (по-малко число = по-рано), после създаването. Reconnect не променя
    // историята — „показано“ се записва само при реално показване (веднъж на страница).
    let recheckInMs: number | null = null
    const publicResult: Array<{ view: BannerOfferView; lastShownAt: string; order: number; created: string; id: string }> = []
    if (publicOffers.length > 0) {
      const lastShown = store.getLastShownAt(viewer.profileId, publicOffers.map((offer) => offer.offerId))
      const dayStartIso = getSofiaDayStartIso(now)
      // „На всеки час“ и „При всяка сесия и на всеки час“ са ОБЩ прозорец за профила: най-много един часови банер на 60 минути, независимо коя оферта е била
      // показана (иначе нова сесия би показала втората часова оферта 15 минути след първата). Допустими са всички часови
      // оферти едва след 60 мин от най-скорошното показване на КОЯТО И ДА Е часова оферта; редът е по редуване.
      let hourlyGateAtMs = 0
      let hasHourlyOffers = false
      for (const offer of publicOffers) {
        if (!isHourlyWindowFrequency(offer.frequency)) continue
        hasHourlyOffers = true
        const hourlyShownAt = lastShown.get(offer.offerId)
        if (hourlyShownAt !== undefined) {
          hourlyGateAtMs = Math.max(hourlyGateAtMs, Date.parse(hourlyShownAt) + HOURLY_BANNER_INTERVAL_MINUTES * 60_000)
        }
      }
      const hourlyGateOpen = hourlyGateAtMs <= nowMs
      if (hasHourlyOffers && !hourlyGateOpen) recheckInMs = hourlyGateAtMs - nowMs
      for (const offer of publicOffers) {
        const shownAt = lastShown.get(offer.offerId)
        let eligible = true
        if (offer.frequency === 'once_per_profile') eligible = shownAt === undefined
        else if (offer.frequency === 'daily') eligible = shownAt === undefined || shownAt < dayStartIso
        else if (offer.frequency === 'hourly') eligible = hourlyGateOpen
        // session_hourly: винаги в списъка (допустима при ново зареждане); интервалът само я маркира като „блокирана“.
        if (!eligible) continue
        const view = toBannerView(offer, false, offer.frequency === 'session_hourly' && !hourlyGateOpen)
        // Невиждана оферта = '' (по-малко от всеки ISO момент) → първа.
        if (view !== null) publicResult.push({ view, lastShownAt: shownAt ?? '', order: offer.priority, created: offer.createdAt, id: offer.offerId })
      }
    }
    publicResult.sort((a, b) =>
      (a.lastShownAt < b.lastShownAt ? -1 : a.lastShownAt > b.lastShownAt ? 1 : 0)
      || a.order - b.order
      || (a.created < b.created ? -1 : a.created > b.created ? 1 : 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

    // Администраторският преглед запазва приоритета си: прегледите (по приоритет) са преди публичните.
    const previewResult: Array<{ view: BannerOfferView; order: number; created: string }> = []
    if (viewer.isAdmin) {
      for (const offerId of getPreview(viewer.profileId).offerIds) {
        const offer = store.getBannerOffer(offerId)
        if (offer === null || !isUnpublished(offer.status)) continue
        const view = toBannerView(offer, true)
        if (view !== null) previewResult.push({ view, order: offer.priority, created: offer.createdAt })
      }
    }
    previewResult.sort((a, b) => a.order - b.order || (a.created < b.created ? -1 : a.created > b.created ? 1 : 0))
    return {
      offers: [...previewResult.map((entry) => entry.view), ...publicResult.map((entry) => entry.view)],
      recheckInMs,
    }
  }

  function getBannerOffersPush(profileId: string, isAdmin = false): BannerOffersPush {
    if (!isEnabled()) return { offers: [], liveOfferIds: [], deferred: false, recheckInMs: null }
    const nowMs = nowFn().getTime()
    const liveOfferIds = getPublicState().offers
      .filter((offer) => offer.endsAt === null || Date.parse(offer.endsAt) > nowMs)
      .map((offer) => offer.offerId)
    const computed = computeBannerOffers({ profileId, isAdmin })
    return {
      offers: computed.offers,
      liveOfferIds,
      deferred: liveOfferIds.length > 0 && deps.hasActiveGameCommitment(profileId),
      recheckInMs: computed.recheckInMs,
    }
  }

  function recordOfferShown(viewer: { profileId: string; isAdmin: boolean }, offerId: string): { ok: boolean } {
    if (!isEnabled()) return { ok: false }
    if (deps.hasActiveGameCommitment(viewer.profileId)) return { ok: false }

    const nowMs = nowFn().getTime()
    const offer = getPublicState().offers.find((candidate) => candidate.offerId === offerId)
    if (offer !== undefined && (offer.endsAt === null || Date.parse(offer.endsAt) > nowMs)) {
      // Последното показване се пази за ВСИЧКИ честоти: по него се решава честотата (веднъж/дневно) и
      // автоматичното редуване. За „при всяка сесия“ не влияе на допустимостта, само на реда.
      store.recordShown(viewer.profileId, offer.offerId)
      return { ok: true }
    }

    // Преглед на непубликувана оферта: валидно за администратора, без запис.
    if (viewer.isAdmin && getPreview(viewer.profileId).offerIds.includes(offerId)) return { ok: true }
    return { ok: false }
  }

  // ─── Гаранции за покупки ───

  function resolvePurchasePrice(product: ShopCatalogProduct): ResolvedShopPrice {
    if (!isEnabled()) return resolveEffectivePrice(product, null)
    const active = getPublicState().discount
    const nowMs = nowFn().getTime()
    if (active === null || (active.endsAt !== null && Date.parse(active.endsAt) <= nowMs)) {
      return resolveEffectivePrice(product, null)
    }
    return resolveEffectivePrice(product, active.rules)
  }

  function resolvePurchasePricing(product: ShopCatalogProduct): PurchasePricing {
    if (!isEnabled()) {
      return { priceCents: product.regularPriceCents, regularPriceCents: product.regularPriceCents, promotionId: null }
    }
    const active = getPublicState().discount
    const nowMs = nowFn().getTime()
    if (active === null || (active.endsAt !== null && Date.parse(active.endsAt) <= nowMs)) {
      return { priceCents: product.regularPriceCents, regularPriceCents: product.regularPriceCents, promotionId: null }
    }
    const price = resolveEffectivePrice(product, active.rules)
    return {
      priceCents: price.salePriceCents,
      regularPriceCents: price.regularPriceCents,
      promotionId: price.discounted ? active.campaignId : null,
    }
  }

  function assertOfferPurchasable(offerId: string): OfferPurchasabilityResult {
    if (!isEnabled()) return { ok: false, reason: 'disabled' }
    const offer = getPublicState().offers.find((candidate) => candidate.offerId === offerId)
    if (offer === undefined) {
      const known = store.getBannerOffer(offerId)
      return { ok: false, reason: known === null ? 'not_found' : 'not_active' }
    }
    if (offer.endsAt !== null && Date.parse(offer.endsAt) <= nowFn().getTime()) {
      return { ok: false, reason: 'ended' }
    }
    return { ok: true, offer }
  }

  // ─── Достъп до изображения ───

  function resolveImageRef(kind: 'discount' | 'offer', id: string, viewer: ViewerContext): ImageAccessRef | null {
    if (!isEnabled()) return null

    // Публично активно (от кеша, без DB).
    const state = getPublicState()
    const nowMs = nowFn().getTime()
    if (kind === 'discount') {
      const active = state.discount
      if (active !== null && active.campaignId === id && active.imageId !== null
        && (active.endsAt === null || Date.parse(active.endsAt) > nowMs)) {
        return { imageId: active.imageId }
      }
    } else {
      const active = state.offers.find((offer) => offer.offerId === id)
      if (active !== undefined && active.imageId !== null
        && (active.endsAt === null || Date.parse(active.endsAt) > nowMs)) {
        return { imageId: active.imageId }
      }
    }

    // Всичко останало (чернови, насрочени, приключили) — само за администратор.
    if (!viewer.isAdmin) return null
    const imageId = kind === 'discount'
      ? store.getDiscountCampaign(id)?.imageId ?? null
      : store.getBannerOffer(id)?.imageId ?? null
    return imageId === null ? null : { imageId }
  }

  function dispose(): void {
    disarmTimer()
    disarmDisabledTimer()
    listeners.clear()
    previews.clear()
    cache = null
  }

  return {
    isEnabled,
    getPublicState,
    invalidate,
    settleWhileDisabled,
    onChange,
    getDiscountView,
    getBannerOffersView,
    getBannerOffersPush,
    recordOfferShown,
    resolvePurchasePrice,
    resolvePurchasePricing,
    assertOfferPurchasable,
    isViewerInPreview,
    getPreview,
    setPreview,
    clearPreview,
    resolveImageRef,
    loadImage: (imageId: string) => store.getImage(imageId),
    buildImageUrl,
    dispose,
  }
}

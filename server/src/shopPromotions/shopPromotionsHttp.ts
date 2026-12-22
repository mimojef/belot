import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  MAX_PROMOTION_IMAGE_JSON_BYTES,
  processPromotionImageDataUrl,
  type PromotionImageKind,
  type PromotionImageResult,
} from './shopPromotionImages.js'
import type {
  BannerOfferSnapshot,
  DiscountCampaignSnapshot,
  PromotionActor,
  PromotionFailure,
  PromotionSubjectType,
  ShopPromotionStore,
} from './shopPromotionStore.js'
import { buildDiscountComparison, type ShopPromotionService } from './shopPromotionService.js'
import { isShopCategory, validateRuleSetAgainstCatalog, type ShopCatalogProduct } from './shopPricing.js'

// HTTP слой на „Празнични оферти“ (Етап 1: само backend).
//
//   Публични (по сесия, без права):
//     GET  /api/shop/promotions                          намаления за магазина
//     GET  /api/shop/promotions/banner-offers            банер оферти за профила
//     POST /api/shop/promotions/banner-offers/:id/shown  отчита показване (честота)
//     GET  /api/shop/promotions/images/(discount|offer)/:id   изображение (с проверка)
//   Административни (САМО роля admin; сървърна проверка):
//     /api/admin/shop-promotions/...
//
// Всички отговори са Cache-Control: no-store — режимът „Преглед“ е персонален
// и не бива да попада в браузърен/междинен кеш. Модулът е напълно инжектиран
// (сесия, четене на тяло, изпращане на отговор) → тества се без index.ts.

export type ShopPromotionsHttpSession = {
  profileId: string | null
  /** Само пълна роля admin (isFullAdminSession) — не subadmin/pika_team. */
  isAdmin: boolean
  displayName: string | null
}

export type ShopPromotionsHttpDeps = {
  service: ShopPromotionService
  store: ShopPromotionStore
  getSession: (req: IncomingMessage) => ShopPromotionsHttpSession | null
  readJsonBody: (req: IncomingMessage, maxBytes: number) => Promise<unknown>
  sendJson: (res: ServerResponse, status: number, payload: unknown, headers?: Record<string, string>) => void
  getCatalog: () => ShopCatalogProduct[]
  processImage?: (dataUrl: unknown, kind: PromotionImageKind) => Promise<PromotionImageResult>
}

export const SHOP_PROMOTIONS_PUBLIC_BASE = '/api/shop/promotions'
export const SHOP_PROMOTIONS_ADMIN_BASE = '/api/admin/shop-promotions'

const NO_STORE = { 'Cache-Control': 'no-store' }
const UUID_SEGMENT = '[0-9a-fA-F-]{36}'
const DEFAULT_BODY_LIMIT_BYTES = 64_000

const FAILURE_STATUS: Record<PromotionFailure['reason'], number> = {
  not_found: 404,
  invalid_input: 400,
  invalid_state: 409,
  locked: 409,
  overlap: 409,
  validation_failed: 422,
  image_required: 422,
}

type LifecycleAction = 'activate' | 'unschedule' | 'stop' | 'pause' | 'resume' | 'duplicate' | 'archive' | 'unarchive'
const LIFECYCLE_ACTIONS: readonly LifecycleAction[] = ['activate', 'unschedule', 'stop', 'pause', 'resume', 'duplicate', 'archive', 'unarchive']

const DISABLED_MODE_ACTION_PATTERN = new RegExp(`^${SHOP_PROMOTIONS_ADMIN_BASE}/(?:discounts|offers)/${UUID_SEGMENT}/(?:stop|unschedule)$`)

/** Административни заявки, разрешени при изключен SHOP_PROMOTIONS_ENABLED. */
function isAllowedWhileDisabled(method: string, pathname: string): boolean {
  if (method === 'GET') return pathname === SHOP_PROMOTIONS_ADMIN_BASE || pathname === `${SHOP_PROMOTIONS_ADMIN_BASE}/`
  return method === 'POST' && DISABLED_MODE_ACTION_PATTERN.test(pathname)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function createShopPromotionsHttpHandler(deps: ShopPromotionsHttpDeps) {
  const { service, store } = deps
  const processImage = deps.processImage ?? processPromotionImageDataUrl

  function send(res: ServerResponse, status: number, payload: unknown): void {
    deps.sendJson(res, status, payload, NO_STORE)
  }

  function sendFailure(res: ServerResponse, failure: PromotionFailure): void {
    send(res, FAILURE_STATUS[failure.reason], {
      ok: false,
      reason: failure.reason,
      message: failure.message,
      ...(failure.details === undefined ? {} : { details: failure.details }),
    })
  }

  async function readBody(req: IncomingMessage, res: ServerResponse, maxBytes = DEFAULT_BODY_LIMIT_BYTES): Promise<Record<string, unknown> | null> {
    try {
      const body = await deps.readJsonBody(req, maxBytes)
      if (!isRecord(body)) {
        send(res, 400, { ok: false, message: 'Невалидно тяло на заявката.' })
        return null
      }
      return body
    } catch {
      send(res, 400, { ok: false, message: 'Невалидно или твърде голямо тяло на заявката.' })
      return null
    }
  }

  // ─── Представяне за админ панела ───

  function toAdminDiscount(campaign: DiscountCampaignSnapshot, stats: { purchasesCount: number; revenueCents: number } | undefined) {
    return {
      ...campaign,
      imageUrl: service.buildImageUrl('discount', campaign.campaignId, campaign.imageId),
      stats: stats ?? { purchasesCount: 0, revenueCents: 0 },
    }
  }

  function toAdminOffer(offer: BannerOfferSnapshot, stats: { purchasesCount: number; revenueCents: number } | undefined) {
    return {
      ...offer,
      imageUrl: service.buildImageUrl('offer', offer.offerId, offer.imageId),
      stats: stats ?? { purchasesCount: 0, revenueCents: 0 },
    }
  }

  function buildAdminSnapshot(adminProfileId: string) {
    const discountStats = store.getDiscountStats()
    const offerStats = store.getOfferStats()
    return {
      ok: true,
      enabled: service.isEnabled(),
      now: new Date().toISOString(),
      discounts: store.listDiscountCampaigns({ includeArchived: true }).map((campaign) => toAdminDiscount(campaign, discountStats.get(campaign.campaignId))),
      offers: store.listBannerOffers({ includeArchived: true }).map((offer) => toAdminOffer(offer, offerStats.get(offer.offerId))),
      preview: service.getPreview(adminProfileId),
      catalog: deps.getCatalog(),
      priceHistoryStartedAt: store.getPriceHistoryStartedAt(),
    }
  }

  // ─── Публични маршрути ───

  async function handlePublic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    const session = deps.getSession(req)

    if (pathname === SHOP_PROMOTIONS_PUBLIC_BASE) {
      if (req.method !== 'GET') {
        send(res, 405, { ok: false, message: 'Method not allowed' })
        return true
      }
      const enabled = service.isEnabled()
      const discount = enabled
        ? service.getDiscountView({ profileId: session?.profileId ?? null, isAdmin: session?.isAdmin === true })
        : null
      send(res, 200, { ok: true, enabled, discount })
      return true
    }

    if (pathname === `${SHOP_PROMOTIONS_PUBLIC_BASE}/banner-offers`) {
      if (req.method !== 'GET') {
        send(res, 405, { ok: false, message: 'Method not allowed' })
        return true
      }
      if (session === null || session.profileId === null) {
        send(res, 401, { ok: false, message: 'Трябва да влезеш в профила си.' })
        return true
      }
      const enabled = service.isEnabled()
      const offers = enabled ? service.getBannerOffersView({ profileId: session.profileId, isAdmin: session.isAdmin }) : []
      send(res, 200, { ok: true, enabled, offers })
      return true
    }

    const shownMatch = new RegExp(`^${SHOP_PROMOTIONS_PUBLIC_BASE}/banner-offers/(${UUID_SEGMENT})/shown$`).exec(pathname)
    if (shownMatch !== null) {
      if (req.method !== 'POST') {
        send(res, 405, { ok: false, message: 'Method not allowed' })
        return true
      }
      if (session === null || session.profileId === null) {
        send(res, 401, { ok: false, message: 'Трябва да влезеш в профила си.' })
        return true
      }
      const result = service.recordOfferShown(
        { profileId: session.profileId, isAdmin: session.isAdmin },
        shownMatch[1] as string,
      )
      send(res, result.ok ? 200 : 404, { ok: result.ok })
      return true
    }

    const imageMatch = new RegExp(`^${SHOP_PROMOTIONS_PUBLIC_BASE}/images/(discount|offer)/(${UUID_SEGMENT})$`).exec(pathname)
    if (imageMatch !== null) {
      if (req.method !== 'GET') {
        send(res, 405, { ok: false, message: 'Method not allowed' })
        return true
      }
      const ref = service.resolveImageRef(
        imageMatch[1] as 'discount' | 'offer',
        imageMatch[2] as string,
        { profileId: session?.profileId ?? null, isAdmin: session?.isAdmin === true },
      )
      if (ref === null) {
        // Еднакъв 404 за „няма“ и „нямаш право“ — не разкрива съществуването.
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end('Not found')
        return true
      }
      const etag = `"${ref.imageId}"`
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, no-cache' })
        res.end()
        return true
      }
      const image = service.loadImage(ref.imageId)
      if (image === null) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end('Not found')
        return true
      }
      res.writeHead(200, {
        'Content-Type': image.contentType,
        'Content-Length': String(image.content.length),
        // private + no-cache: браузърът преизползва само след ревалидиране (ETag);
        // нищо не остава в споделен кеш.
        'Cache-Control': 'private, no-cache',
        ETag: etag,
        'X-Content-Type-Options': 'nosniff',
      })
      res.end(image.content)
      return true
    }

    return false
  }

  // ─── Административни маршрути ───

  async function handleAdmin(req: IncomingMessage, res: ServerResponse, pathname: string, requestUrl: URL): Promise<boolean> {
    const session = deps.getSession(req)
    if (session === null) {
      send(res, 401, { ok: false, message: 'Unauthorized' })
      return true
    }
    // Сървърна проверка на правата: само пълна роля admin.
    if (!session.isAdmin || session.profileId === null) {
      send(res, 403, { ok: false, message: 'Нямаш достъп до „Празнични оферти“.' })
      return true
    }
    // Изключен флаг: администраторът трябва да може да СПИРА (не да създава,
    // стартира или променя). Позволени са само четене на състоянието и
    // прекратяване/връщане в чернова — действия, които единствено свалят
    // промоция. Всичко останало остава забранено до включване на флага.
    if (!service.isEnabled() && !isAllowedWhileDisabled(req.method ?? 'GET', pathname)) {
      send(res, 403, { ok: false, code: 'feature_disabled', message: '„Празнични оферти“ са изключени (SHOP_PROMOTIONS_ENABLED). При изключен флаг е позволено само прекратяване.' })
      return true
    }

    const adminProfileId = session.profileId
    const actor: PromotionActor = { type: 'admin', profileId: adminProfileId, displayName: session.displayName }
    const relative = pathname.slice(SHOP_PROMOTIONS_ADMIN_BASE.length)

    if (relative === '' || relative === '/') {
      if (req.method !== 'GET') {
        send(res, 405, { ok: false, message: 'Method not allowed' })
        return true
      }
      send(res, 200, buildAdminSnapshot(adminProfileId))
      return true
    }

    // ─── Преглед ───
    if (relative === '/preview') {
      if (req.method === 'GET') {
        send(res, 200, { ok: true, preview: service.getPreview(adminProfileId) })
        return true
      }
      if (req.method === 'DELETE') {
        service.clearPreview(adminProfileId)
        send(res, 200, { ok: true, preview: service.getPreview(adminProfileId) })
        return true
      }
      if (req.method === 'PUT') {
        const body = await readBody(req, res)
        if (body === null) return true
        const discountCampaignId = typeof body.discountCampaignId === 'string' ? body.discountCampaignId : null
        const offerIds = Array.isArray(body.offerIds) ? body.offerIds.filter((id): id is string => typeof id === 'string') : []
        const result = service.setPreview(adminProfileId, { discountCampaignId, offerIds })
        if (!result.ok) {
          send(res, 400, { ok: false, reason: 'invalid_input', message: result.message })
          return true
        }
        send(res, 200, { ok: true, preview: result.value })
        return true
      }
      send(res, 405, { ok: false, message: 'Method not allowed' })
      return true
    }

    // ─── Журнал и история на цените ───
    if (relative === '/events') {
      if (req.method !== 'GET') {
        send(res, 405, { ok: false, message: 'Method not allowed' })
        return true
      }
      const subjectTypeRaw = requestUrl.searchParams.get('subjectType')
      const subjectType: PromotionSubjectType | undefined =
        subjectTypeRaw === 'discount_campaign' || subjectTypeRaw === 'banner_offer' ? subjectTypeRaw : undefined
      const subjectId = requestUrl.searchParams.get('subjectId') ?? undefined
      const limit = Number.parseInt(requestUrl.searchParams.get('limit') ?? '100', 10)
      send(res, 200, {
        ok: true,
        events: store.listEvents({
          ...(subjectType === undefined ? {} : { subjectType }),
          ...(subjectId === undefined || subjectId.length > 64 ? {} : { subjectId }),
          limit: Number.isFinite(limit) ? limit : 100,
        }),
      })
      return true
    }

    if (relative === '/price-history') {
      if (req.method !== 'GET') {
        send(res, 405, { ok: false, message: 'Method not allowed' })
        return true
      }
      const category = requestUrl.searchParams.get('category')
      const productId = (requestUrl.searchParams.get('productId') ?? '').trim()
      if (!isShopCategory(category) || productId.length === 0 || productId.length > 96) {
        send(res, 400, { ok: false, message: 'Невалидна категория или продукт.' })
        return true
      }
      send(res, 200, {
        ok: true,
        history: store.listPriceHistory(category, productId),
        lowestLast30Days: store.getLowestPriceInWindow(category, productId, 30),
      })
      return true
    }

    // ─── Намаления / оферти ───
    const moduleMatch = new RegExp(`^/(discounts|offers)(?:/(${UUID_SEGMENT})(?:/([a-z]+))?)?$`).exec(relative)
    if (moduleMatch === null) {
      send(res, 404, { ok: false, message: 'Not found' })
      return true
    }

    const isDiscount = moduleMatch[1] === 'discounts'
    const id = moduleMatch[2]
    const segment = moduleMatch[3]

    const respondWith = (result: { ok: true; value: unknown } | PromotionFailure): void => {
      if (!result.ok) {
        sendFailure(res, result)
        return
      }
      // Всяка успешна мутация обновява кеша на активните оферти.
      service.invalidate()
      send(res, 200, { ...buildAdminSnapshot(adminProfileId), result: result.value })
    }

    // Колекция: създаване.
    if (id === undefined) {
      if (req.method !== 'POST') {
        send(res, 405, { ok: false, message: 'Method not allowed' })
        return true
      }
      const body = await readBody(req, res)
      if (body === null) return true
      respondWith(
        isDiscount
          ? store.createDiscountCampaign({ name: body.name, startsAt: body.startsAt, endsAt: body.endsAt, rules: body.rules }, actor)
          : store.createBannerOffer({
              name: body.name,
              coinsAmount: body.coinsAmount,
              vipDays: body.vipDays,
              priceCents: body.priceCents,
              priority: body.priority,
              frequency: body.frequency,
              startsAt: body.startsAt,
              endsAt: body.endsAt,
            }, actor),
      )
      return true
    }

    // Елемент: редактиране на чернова / изтриване.
    if (segment === undefined) {
      if (req.method === 'PUT') {
        const body = await readBody(req, res)
        if (body === null) return true
        respondWith(
          isDiscount
            ? store.updateDiscountCampaign(id, { name: body.name, startsAt: body.startsAt, endsAt: body.endsAt, rules: body.rules }, actor)
            : store.updateBannerOffer(id, {
                name: body.name,
                coinsAmount: body.coinsAmount,
                vipDays: body.vipDays,
                priceCents: body.priceCents,
                priority: body.priority,
                frequency: body.frequency,
                startsAt: body.startsAt,
                endsAt: body.endsAt,
              }, actor),
        )
        return true
      }
      if (req.method === 'DELETE') {
        respondWith(isDiscount ? store.deleteDiscountCampaign(id, actor) : store.deleteBannerOffer(id, actor))
        return true
      }
      send(res, 405, { ok: false, message: 'Method not allowed' })
      return true
    }

    // Авторитетен преглед на цените на кампания (само четене): какво би получил
    // всеки продукт от ТЕКУЩИЯ каталог + грешките/предупрежденията, които биха
    // блокирали или съпроводили активирането. Не променя нищо.
    if (segment === 'prices') {
      if (!isDiscount || req.method !== 'GET') {
        send(res, isDiscount ? 405 : 404, { ok: false, message: isDiscount ? 'Method not allowed' : 'Not found' })
        return true
      }
      const campaign = store.getDiscountCampaign(id)
      if (campaign === null) {
        sendFailure(res, { ok: false, reason: 'not_found', message: 'Промоцията не е намерена.' })
        return true
      }
      const catalog = deps.getCatalog()
      const validation = validateRuleSetAgainstCatalog(campaign.rules, catalog)
      const titleByKey = new Map(catalog.map((product) => [`${product.category}/${product.productId}`, product.title]))
      // Сравнителна цена (30 дни преди старта): за стартирала кампания — фиксираната;
      // за чернова/насрочена — изчислена „към сега“ само за преглед (реалната се
      // фиксира при действителния старт). Показва се на администратора ДО активиране
      // кои продукти ще получат зачертана цена и процент и кои — не.
      const fixedByKey = new Map(store.listReferencePrices(id).map((reference) => [`${reference.category}/${reference.productId}`, reference]))
      const isUnpublishedCampaign = campaign.status === 'draft' || campaign.status === 'scheduled'
      const previewAsOfIso = new Date().toISOString()
      send(res, 200, {
        ok: true,
        errors: validation.errors,
        warnings: validation.warnings,
        discountedCount: validation.discountedCount,
        prices: validation.prices.map((price) => {
          const key = `${price.category}/${price.productId}`
          const fixed = fixedByKey.get(key)
          const reference = fixed ?? (price.discounted && isUnpublishedCampaign
            ? store.computeReferencePrice(price.category, price.productId, previewAsOfIso)
            : undefined)
          return {
            ...price,
            title: titleByKey.get(key) ?? price.productId,
            reference: reference === undefined
              ? null
              : {
                  source: fixed === undefined ? 'preview' : 'fixed',
                  referencePriceCents: reference.referencePriceCents,
                  confirmed: reference.confirmed,
                  coverage: reference.coverage,
                  reason: reference.reason,
                  comparison: price.discounted ? buildDiscountComparison(reference, price.salePriceCents) : null,
                },
          }
        }),
      })
      return true
    }

    // Изображение (само чернови; PNG/WebP).
    if (segment === 'image') {
      if (req.method !== 'PUT') {
        send(res, 405, { ok: false, message: 'Method not allowed' })
        return true
      }
      const body = await readBody(req, res, MAX_PROMOTION_IMAGE_JSON_BYTES + 1_000)
      if (body === null) return true

      let image: { content: Buffer; width: number; height: number } | null = null
      if (body.imageDataUrl !== null && body.imageDataUrl !== undefined) {
        // Ранен отказ преди скъпата обработка: само чернова приема изображение.
        const draftCheck = isDiscount ? store.getDiscountCampaign(id) : store.getBannerOffer(id)
        if (draftCheck === null) {
          sendFailure(res, { ok: false, reason: 'not_found', message: 'Промоцията не е намерена.' })
          return true
        }
        if (draftCheck.status !== 'draft') {
          sendFailure(res, { ok: false, reason: 'locked', message: 'Само чернови могат да се редактират. За промяна прекратете промоцията и създайте нова или я дублирайте.' })
          return true
        }
        const processed = await processImage(body.imageDataUrl, isDiscount ? 'discount' : 'banner')
        if (!processed.ok) {
          if (processed.busy === true) {
            send(res, 429, { ok: false, reason: 'busy', message: processed.message })
            return true
          }
          sendFailure(res, { ok: false, reason: 'invalid_input', message: processed.message })
          return true
        }
        image = processed.image
      }
      respondWith(isDiscount ? store.setDiscountCampaignImage(id, image, actor) : store.setBannerOfferImage(id, image, actor))
      return true
    }

    // Промяна САМО на честотата на показване (насрочена/активна/паузирана банер оферта). Нищо друго не се приема:
    // от тялото се чете единствено `frequency`; останалата конфигурация остава заключена (и на ниво база).
    if (segment === 'frequency') {
      if (isDiscount) {
        send(res, 404, { ok: false, message: 'Not found' })
        return true
      }
      if (req.method !== 'PUT') {
        send(res, 405, { ok: false, message: 'Method not allowed' })
        return true
      }
      const body = await readBody(req, res)
      if (body === null) return true
      respondWith(store.updateBannerOfferFrequency(id, body.frequency, actor))
      return true
    }

    // Жизнен цикъл.
    if (!(LIFECYCLE_ACTIONS as readonly string[]).includes(segment)) {
      send(res, 404, { ok: false, message: 'Not found' })
      return true
    }
    if (req.method !== 'POST') {
      send(res, 405, { ok: false, message: 'Method not allowed' })
      return true
    }
    const action = segment as LifecycleAction

    if (action === 'activate') {
      const body = await readBody(req, res)
      if (body === null) return true
      // Потвърждение при активиране: изрично, на сървъра.
      if (body.confirm !== true) {
        send(res, 400, { ok: false, reason: 'confirmation_required', message: 'Активирането изисква потвърждение.' })
        return true
      }
      respondWith(isDiscount ? store.activateDiscountCampaign(id, actor) : store.activateBannerOffer(id, actor))
      return true
    }

    if (isDiscount) {
      switch (action) {
        case 'unschedule': respondWith(store.unscheduleDiscountCampaign(id, actor)); break
        case 'stop': respondWith(store.stopDiscountCampaign(id, actor)); break
        // Пауза е само за банер оферти (кампаниите за намаление не се засягат).
        case 'pause':
        case 'resume': send(res, 404, { ok: false, message: 'Not found' }); break
        case 'duplicate': respondWith(store.duplicateDiscountCampaign(id, actor)); break
        case 'archive': respondWith(store.archiveDiscountCampaign(id, true, actor)); break
        case 'unarchive': respondWith(store.archiveDiscountCampaign(id, false, actor)); break
      }
    } else {
      switch (action) {
        case 'unschedule': respondWith(store.unscheduleBannerOffer(id, actor)); break
        case 'stop': respondWith(store.stopBannerOffer(id, actor)); break
        case 'pause': respondWith(store.pauseBannerOffer(id, actor)); break
        case 'resume': respondWith(store.resumeBannerOffer(id, actor)); break
        case 'duplicate': respondWith(store.duplicateBannerOffer(id, actor)); break
        case 'archive': respondWith(store.archiveBannerOffer(id, true, actor)); break
        case 'unarchive': respondWith(store.archiveBannerOffer(id, false, actor)); break
      }
    }
    return true
  }

  return async function handleShopPromotionsRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    requestUrl: URL,
  ): Promise<boolean> {
    if (pathname === SHOP_PROMOTIONS_PUBLIC_BASE || pathname.startsWith(`${SHOP_PROMOTIONS_PUBLIC_BASE}/`)) {
      return handlePublic(req, res, pathname)
    }
    if (pathname === SHOP_PROMOTIONS_ADMIN_BASE || pathname.startsWith(`${SHOP_PROMOTIONS_ADMIN_BASE}/`)) {
      return handleAdmin(req, res, pathname, requestUrl)
    }
    return false
  }
}

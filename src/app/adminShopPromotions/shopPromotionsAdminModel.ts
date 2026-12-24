// „Празнични оферти“ — Етап 3 (админ панел): типове, превръщане на формите в
// заявки и етикети. Чист модул (без DOM и без мрежа) — тества се отделно.
//
// ВАЖНО: тук НЯМА ценови правила. Намаленията, приоритетите и валидацията на
// конфигурацията са авторитетни на сървъра. Клиентската проверка е само за
// по-бърза обратна връзка (формат на число/цена); сървърът решава всичко и
// връща съобщение, което панелът показва без промяна.

import { sofiaLocalInputToUtcIso, utcIsoToSofiaLocalInput } from '../adminCampaigns/campaignSofiaDateTime'

// ─── Типове (огледало на отговорите на /api/admin/shop-promotions) ───────────

export type ShopCategory = 'coins' | 'vip' | 'bundle'
export const SHOP_CATEGORIES: readonly ShopCategory[] = ['coins', 'vip', 'bundle']
export type PromotionStatus = 'draft' | 'scheduled' | 'active' | 'finished' | 'stopped'
export type BannerFrequency = 'once_per_profile' | 'daily' | 'every_session' | 'hourly' | 'session_hourly'

export type ProductDiscountRule = {
  category: ShopCategory
  productId: string
  percent: number | null
  fixedPriceCents: number | null
  excluded: boolean
}

export type DiscountRuleSet = {
  globalPercent: number | null
  categoryPercent: Partial<Record<ShopCategory, number>>
  products: ProductDiscountRule[]
}

export type PromotionStats = { purchasesCount: number; revenueCents: number }

export type AdminDiscount = {
  campaignId: string
  name: string
  status: PromotionStatus
  startsAt: string | null
  endsAt: string | null
  imageId: string | null
  imageUrl: string | null
  startedAt: string | null
  finishedAt: string | null
  archivedAt: string | null
  duplicatedFromId: string | null
  createdAt: string
  updatedAt: string
  rules: DiscountRuleSet
  stats: PromotionStats
}

export type AdminOffer = {
  offerId: string
  name: string
  status: PromotionStatus
  coinsAmount: number
  vipDays: number
  priceCents: number
  currency: 'EUR'
  priority: number
  frequency: BannerFrequency
  startsAt: string | null
  endsAt: string | null
  imageId: string | null
  imageUrl: string | null
  startedAt: string | null
  finishedAt: string | null
  archivedAt: string | null
  /** ≠ null = паузирана (status остава 'active'). */
  pausedAt: string | null
  duplicatedFromId: string | null
  createdAt: string
  updatedAt: string
  stats: PromotionStats
}

export type CatalogProduct = {
  category: ShopCategory
  productId: string
  title: string
  regularPriceCents: number
  currency: string
  coinsAmount: number
  vipDays: number
}

export type PreviewSelection = { discountCampaignId: string | null; offerIds: string[] }

export type AdminSnapshot = {
  ok: true
  enabled: boolean
  now: string
  discounts: AdminDiscount[]
  offers: AdminOffer[]
  preview: PreviewSelection
  catalog: CatalogProduct[]
  priceHistoryStartedAt: string | null
}

export type PromotionEvent = {
  eventId: number
  subjectType: 'discount_campaign' | 'banner_offer'
  subjectId: string
  eventType: string
  actorType: 'admin' | 'system'
  actorProfileId: string | null
  actorDisplayName: string | null
  payload: unknown
  createdAt: string
}

export type PriceHistoryRow = {
  historyId: number
  category: ShopCategory
  productId: string
  eventKind: 'baseline' | 'regular_change' | 'promotion_start' | 'promotion_end'
  regularPriceCents: number
  salePriceCents: number | null
  currency: string
  content: { title: string; coins: number; vipDays: number }
  isAvailable: boolean
  promotionId: string | null
  recordedAt: string
}

export type LowestPriceWindow = {
  lowestPriceCents: number | null
  coverage: 'full' | 'partial' | 'none'
  confirmed: boolean
  historyStartedAt: string | null
}

/** Сравнителната цена на продукт в кампания (30 дни преди старта; от сървъра). */
export type ReferencePriceInfo = {
  /** fixed = записана при старта; preview = изчислена „сега“ за чернова/насрочена (реалната се фиксира при старта). */
  source: 'fixed' | 'preview'
  referencePriceCents: number | null
  confirmed: boolean
  coverage: 'full' | 'partial' | 'none'
  reason: string | null
  /** Какво ще види играчът: зачертана цена + процент; null = само таксуваната цена. */
  comparison: { referencePriceCents: number; percent: number | null } | null
}

export type ResolvedPriceRow = {
  category: ShopCategory
  productId: string
  title: string
  regularPriceCents: number
  salePriceCents: number
  discounted: boolean
  source: string
  percent: number | null
  reference?: ReferencePriceInfo | null
}

export const REFERENCE_REASON_LABELS: Record<string, string> = {
  partial_history: 'историята не покрива 30 дни',
  no_history: 'няма история',
  price_change_during_promotion: 'редовна цена е сменена по време на промоция',
  content_changed: 'съдържанието/валутата са сменени в прозореца',
}

/** Кратко описание на сравнителната цена за админ прегледа. */
export function describeReferenceInfo(
  reference: ReferencePriceInfo | null | undefined,
  formatMoney: (cents: number) => string,
): { text: string; shown: boolean } {
  if (reference === null || reference === undefined) return { text: '—', shown: false }
  const prefix = reference.source === 'preview' ? 'към сега: ' : ''
  if (reference.comparison !== null) {
    const percent = reference.comparison.percent === null ? '' : `, −${reference.comparison.percent}%`
    return { text: `${prefix}${formatMoney(reference.comparison.referencePriceCents)}${percent} — ще се показва`, shown: true }
  }
  if (!reference.confirmed) {
    const reason = reference.reason === null ? '' : ` (${REFERENCE_REASON_LABELS[reference.reason] ?? reference.reason})`
    return { text: `${prefix}не е потвърдена${reason} — без зачертана цена и процент`, shown: false }
  }
  return { text: `${prefix}потвърдена, но цената не е под нея — без зачертана цена и процент`, shown: false }
}

// ─── Етикети ─────────────────────────────────────────────────────────────────

/** Етикет за банер оферта: активна на пауза се показва като „Паузирана“. */
export const PAUSED_LABEL = 'Паузирана'

export const STATUS_LABELS: Record<PromotionStatus, string> = {
  draft: 'Чернова',
  scheduled: 'Насрочена',
  active: 'Активна',
  finished: 'Приключила',
  stopped: 'Прекратена',
}

export const CATEGORY_LABELS: Record<ShopCategory, string> = {
  coins: 'Жълтици',
  vip: 'VIP',
  bundle: 'Пакети',
}

export const FREQUENCY_LABELS: Record<BannerFrequency, string> = {
  once_per_profile: 'Веднъж за профил',
  daily: 'Веднъж дневно (по София)',
  every_session: 'При всяка сесия',
  hourly: 'На всеки час',
  session_hourly: 'При всяка сесия и на всеки час',
}

export const SOURCE_LABELS: Record<string, string> = {
  none: 'без намаление',
  excluded: 'изключен',
  fixed: 'ръчна цена',
  product_percent: 'процент на продукта',
  category_percent: 'процент на категорията',
  global_percent: 'общ процент',
  invalid_rule: 'невалидно правило',
}

export const EVENT_LABELS: Record<string, string> = {
  created: 'Създадена',
  updated: 'Редактирана',
  frequency_changed: 'Променена честота',
  image_set: 'Качено изображение',
  image_removed: 'Премахнато изображение',
  activated: 'Активирана',
  unscheduled: 'Върната в чернова',
  stopped: 'Прекратена',
  duplicated: 'Дублирана',
  archived: 'Архивирана',
  unarchived: 'Върната от архив',
  deleted: 'Изтрита',
  auto_started: 'Стартирала автоматично',
  auto_finished: 'Приключила автоматично',
  auto_expired_unstarted: 'Изтекла без да стартира',
  auto_start_rejected: 'Автоматичният старт е отказан',
}

export const PRICE_EVENT_LABELS: Record<PriceHistoryRow['eventKind'], string> = {
  baseline: 'Начална стойност',
  regular_change: 'Промяна на редовната цена',
  promotion_start: 'Начало на промоция',
  promotion_end: 'Край на промоция',
}

export function eventLabel(eventType: string): string {
  return EVENT_LABELS[eventType] ?? eventType
}

// ─── Форматиране ─────────────────────────────────────────────────────────────

/** Само за показване — цената е авторитетна на сървъра (в евроцентове). */
export function formatEuro(cents: number): string {
  return new Intl.NumberFormat('bg-BG', { style: 'currency', currency: 'EUR' }).format(cents / 100)
}

/** 199 → "1.99" (за полетата за цена). */
export function centsToEuroInput(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
}

/**
 * "1.99" / "1,99" / "2" → евроцентове. Само до 2 десетични знака и до 6 цели
 * цифри; нулата и отрицателните не са цена. Без плаващо смятане.
 */
export function parseEuroToCents(text: string): number | null {
  const match = /^(\d{1,6})(?:[.,](\d{1,2}))?$/.exec(text.trim())
  if (match === null) return null
  const euros = Number(match[1])
  const fraction = match[2] === undefined ? 0 : Number(match[2].padEnd(2, '0'))
  const cents = euros * 100 + fraction
  return cents > 0 ? cents : null
}

/** Цяло неотрицателно число от текст (без знак, без интервали, без десетични). */
export function parseWholeNumber(text: string): number | null {
  const trimmed = text.trim()
  if (!/^\d{1,12}$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : null
}

export function formatPeriod(startsAt: string | null, endsAt: string | null, formatDate: (iso: string) => string): string {
  if (startsAt === null && endsAt === null) return 'Без ограничение във времето'
  const from = startsAt === null ? 'веднага' : formatDate(startsAt)
  const to = endsAt === null ? 'без край' : formatDate(endsAt)
  return `${from} → ${to}`
}

// ─── Достъпни действия по статус ─────────────────────────────────────────────

export type PromotionAction = 'edit' | 'edit_frequency' | 'image' | 'activate' | 'delete' | 'unschedule' | 'stop' | 'pause' | 'resume' | 'duplicate' | 'archive' | 'unarchive' | 'preview'

export type ActionState = {
  status: PromotionStatus
  startedAt: string | null
  archivedAt: string | null
  /** Само за банер оферти: pausedAt (null = не е на пауза) и крайният срок (за „Продължи“). Липсва за кампании. */
  offerPause?: { pausedAt: string | null; endsAt: string | null; nowMs: number }
}

/**
 * Кои действия са смислени за дадено състояние. Огледало на правилата на
 * сървъра (само чернови се редактират/активират/изтриват; прекратява се
 * активна; насрочена се връща в чернова; архивират се приключили/прекратени).
 * Сървърът ги налага отново — това само скрива безсмислените бутони.
 *
 * При изключен флаг са разрешени само „прекратяване“ и „връщане в чернова“.
 */
export function availableActions(state: ActionState, enabled: boolean): PromotionAction[] {
  const actions: PromotionAction[] = []
  const unpublished = state.status === 'draft' || state.status === 'scheduled'
  if (state.status === 'active') actions.push('stop')
  if (state.status === 'scheduled' && state.startedAt === null) actions.push('unschedule')
  if (!enabled) return actions

  // Пауза/Продължи — само за банер оферти (нужни са им данните за паузата); не при изключен флаг.
  if (state.status === 'active' && state.offerPause !== undefined) {
    const pause = state.offerPause
    if (pause.pausedAt === null) actions.unshift('pause')
    else if (pause.endsAt === null || Date.parse(pause.endsAt) > pause.nowMs) actions.unshift('resume')
  }

  // „Редактирай“ на застроена банер оферта (насрочена, активна, на пауза): само честотата на показване. Останалата
  // конфигурация е заключена (и на ниво база). Чернова се редактира с пълния редактор (action 'edit'); не при изключен флаг.
  if ((state.status === 'active' || state.status === 'scheduled') && state.offerPause !== undefined) {
    const afterPause = actions[0] === 'pause' || actions[0] === 'resume' ? 1 : 0
    actions.splice(afterPause, 0, 'edit_frequency')
  }

  if (state.status === 'draft') actions.unshift('edit', 'image', 'activate')
  if (unpublished) actions.push('preview')
  actions.push('duplicate')
  if (state.status === 'draft' && state.startedAt === null) actions.push('delete')
  if (state.status === 'finished' || state.status === 'stopped') {
    actions.push(state.archivedAt === null ? 'archive' : 'unarchive')
  }
  return actions
}

// ─── Формуляр: кампания за намаления ─────────────────────────────────────────

export type ProductRuleMode = 'percent' | 'fixed' | 'excluded'

export type DiscountFormProduct = {
  category: ShopCategory
  productId: string
  mode: ProductRuleMode
  percent: string
  fixedEuro: string
}

export type DiscountForm = {
  name: string
  startsAtLocal: string
  endsAtLocal: string
  globalPercent: string
  categoryPercent: Record<ShopCategory, string>
  products: DiscountFormProduct[]
}

export function emptyDiscountForm(): DiscountForm {
  return {
    name: '',
    startsAtLocal: '',
    endsAtLocal: '',
    globalPercent: '',
    categoryPercent: { coins: '', vip: '', bundle: '' },
    products: [],
  }
}

export function discountToForm(campaign: AdminDiscount): DiscountForm {
  return {
    name: campaign.name,
    startsAtLocal: campaign.startsAt === null ? '' : utcIsoToSofiaLocalInput(campaign.startsAt),
    endsAtLocal: campaign.endsAt === null ? '' : utcIsoToSofiaLocalInput(campaign.endsAt),
    globalPercent: campaign.rules.globalPercent === null ? '' : String(campaign.rules.globalPercent),
    categoryPercent: {
      coins: campaign.rules.categoryPercent.coins === undefined ? '' : String(campaign.rules.categoryPercent.coins),
      vip: campaign.rules.categoryPercent.vip === undefined ? '' : String(campaign.rules.categoryPercent.vip),
      bundle: campaign.rules.categoryPercent.bundle === undefined ? '' : String(campaign.rules.categoryPercent.bundle),
    },
    products: campaign.rules.products.map((rule) => ({
      category: rule.category,
      productId: rule.productId,
      mode: rule.excluded ? 'excluded' : rule.fixedPriceCents !== null ? 'fixed' : 'percent',
      percent: rule.percent === null ? '' : String(rule.percent),
      fixedEuro: rule.fixedPriceCents === null ? '' : centsToEuroInput(rule.fixedPriceCents),
    })),
  }
}

export type PayloadResult<T> = { ok: true; payload: T } | { ok: false; message: string }

function parsePercentField(text: string, label: string): { ok: true; value: number | null } | { ok: false; message: string } {
  const trimmed = text.trim()
  if (trimmed === '') return { ok: true, value: null }
  if (!/^\d{1,2}$/.test(trimmed)) return { ok: false, message: `${label}: въведи цяло число от 1 до 90.` }
  const value = Number(trimmed)
  if (value < 1 || value > 90) return { ok: false, message: `${label}: процентът трябва да е от 1 до 90.` }
  return { ok: true, value }
}

type ScheduleResult = { ok: true; startsAt: string | null; endsAt: string | null } | { ok: false; message: string }

/** Полетата са Europe/Sofia (datetime-local) → UTC ISO; празно = без ограничение. */
export function buildSchedule(startsAtLocal: string, endsAtLocal: string): ScheduleResult {
  let startsAt: string | null = null
  let endsAt: string | null = null
  if (startsAtLocal.trim() !== '') {
    startsAt = sofiaLocalInputToUtcIso(startsAtLocal)
    if (startsAt === null) return { ok: false, message: 'Невалидна начална дата.' }
  }
  if (endsAtLocal.trim() !== '') {
    endsAt = sofiaLocalInputToUtcIso(endsAtLocal)
    if (endsAt === null) return { ok: false, message: 'Невалидна крайна дата.' }
  }
  if (startsAt !== null && endsAt !== null && endsAt <= startsAt) {
    return { ok: false, message: 'Краят трябва да е след началото.' }
  }
  return { ok: true, startsAt, endsAt }
}

export type DiscountPayload = {
  name: string
  startsAt: string | null
  endsAt: string | null
  rules: DiscountRuleSet
}

export function buildDiscountPayload(form: DiscountForm): PayloadResult<DiscountPayload> {
  const name = form.name.trim()
  if (name === '') return { ok: false, message: 'Въведи име на кампанията.' }
  if (name.length > 120) return { ok: false, message: 'Името е най-много 120 знака.' }

  const schedule = buildSchedule(form.startsAtLocal, form.endsAtLocal)
  if (!schedule.ok) return schedule

  const global = parsePercentField(form.globalPercent, 'Общ процент')
  if (!global.ok) return global

  const categoryPercent: Partial<Record<ShopCategory, number>> = {}
  for (const category of SHOP_CATEGORIES) {
    const parsed = parsePercentField(form.categoryPercent[category], `Процент за „${CATEGORY_LABELS[category]}“`)
    if (!parsed.ok) return parsed
    if (parsed.value !== null) categoryPercent[category] = parsed.value
  }

  const products: ProductDiscountRule[] = []
  const seen = new Set<string>()
  for (const item of form.products) {
    const key = `${item.category}/${item.productId}`
    if (seen.has(key)) return { ok: false, message: `Продуктът „${item.productId}“ има повече от едно правило.` }
    seen.add(key)
    if (item.mode === 'excluded') {
      products.push({ category: item.category, productId: item.productId, percent: null, fixedPriceCents: null, excluded: true })
    } else if (item.mode === 'fixed') {
      const cents = parseEuroToCents(item.fixedEuro)
      if (cents === null) return { ok: false, message: `Продукт „${item.productId}“: въведи ръчна цена в евро (напр. 1.99).` }
      products.push({ category: item.category, productId: item.productId, percent: null, fixedPriceCents: cents, excluded: false })
    } else {
      const percent = parsePercentField(item.percent, `Продукт „${item.productId}“`)
      if (!percent.ok) return percent
      if (percent.value === null) return { ok: false, message: `Продукт „${item.productId}“: въведи процент от 1 до 90.` }
      products.push({ category: item.category, productId: item.productId, percent: percent.value, fixedPriceCents: null, excluded: false })
    }
  }

  return {
    ok: true,
    payload: {
      name,
      startsAt: schedule.startsAt,
      endsAt: schedule.endsAt,
      rules: { globalPercent: global.value, categoryPercent, products },
    },
  }
}

// ─── Формуляр: банер оферта ──────────────────────────────────────────────────

export type OfferForm = {
  name: string
  coinsAmount: string
  vipDays: string
  priceEuro: string
  priority: string
  frequency: BannerFrequency
  startsAtLocal: string
  endsAtLocal: string
}

export function emptyOfferForm(): OfferForm {
  return {
    name: '',
    coinsAmount: '',
    vipDays: '',
    priceEuro: '',
    priority: '100',
    frequency: 'daily',
    startsAtLocal: '',
    endsAtLocal: '',
  }
}

export function offerToForm(offer: AdminOffer): OfferForm {
  return {
    name: offer.name,
    coinsAmount: String(offer.coinsAmount),
    vipDays: String(offer.vipDays),
    priceEuro: centsToEuroInput(offer.priceCents),
    priority: String(offer.priority),
    frequency: offer.frequency,
    startsAtLocal: offer.startsAt === null ? '' : utcIsoToSofiaLocalInput(offer.startsAt),
    endsAtLocal: offer.endsAt === null ? '' : utcIsoToSofiaLocalInput(offer.endsAt),
  }
}

export type OfferPayload = {
  name: string
  coinsAmount: number
  vipDays: number
  priceCents: number
  priority: number
  frequency: BannerFrequency
  startsAt: string | null
  endsAt: string | null
}

export function buildOfferPayload(form: OfferForm): PayloadResult<OfferPayload> {
  const name = form.name.trim()
  if (name === '') return { ok: false, message: 'Въведи име на офертата.' }
  if (name.length > 120) return { ok: false, message: 'Името е най-много 120 знака.' }

  const coins = form.coinsAmount.trim() === '' ? 0 : parseWholeNumber(form.coinsAmount)
  if (coins === null || coins > 1_000_000_000) return { ok: false, message: 'Жълтици: въведи цяло число.' }
  const vipDays = form.vipDays.trim() === '' ? 0 : parseWholeNumber(form.vipDays)
  if (vipDays === null || vipDays > 3650) return { ok: false, message: 'VIP дни: въведи цяло число до 3650.' }
  if (coins === 0 && vipDays === 0) return { ok: false, message: 'Офертата трябва да съдържа жълтици, VIP дни или и двете.' }

  const priceCents = parseEuroToCents(form.priceEuro)
  if (priceCents === null) return { ok: false, message: 'Цена: въведи сума в евро (напр. 4.99).' }
  if (priceCents < 50) return { ok: false, message: 'Цената е най-малко 0.50 €.' }

  const priority = parseWholeNumber(form.priority)
  if (priority === null || priority < 1 || priority > 1000) return { ok: false, message: 'Приоритет: цяло число от 1 до 1000 (по-малкото се показва първо).' }

  const schedule = buildSchedule(form.startsAtLocal, form.endsAtLocal)
  if (!schedule.ok) return schedule

  return {
    ok: true,
    payload: {
      name,
      coinsAmount: coins,
      vipDays,
      priceCents,
      priority,
      frequency: form.frequency,
      startsAt: schedule.startsAt,
      endsAt: schedule.endsAt,
    },
  }
}

// ─── Обобщения ───────────────────────────────────────────────────────────────

/** Кратко описание на правилата за картата на кампанията. */
export function summarizeRules(rules: DiscountRuleSet): string {
  const parts: string[] = []
  if (rules.globalPercent !== null) parts.push(`общо −${rules.globalPercent}%`)
  for (const category of SHOP_CATEGORIES) {
    const percent = rules.categoryPercent[category]
    if (percent !== undefined) parts.push(`${CATEGORY_LABELS[category]} −${percent}%`)
  }
  const fixed = rules.products.filter((rule) => rule.fixedPriceCents !== null).length
  const percent = rules.products.filter((rule) => rule.percent !== null).length
  const excluded = rules.products.filter((rule) => rule.excluded).length
  if (percent > 0) parts.push(`${percent} прод. с процент`)
  if (fixed > 0) parts.push(`${fixed} с ръчна цена`)
  if (excluded > 0) parts.push(`${excluded} изключени`)
  return parts.length === 0 ? 'Няма правила' : parts.join(' · ')
}

/** Кратко описание на събитие от журнала (само безопасни полета от payload). */
export function describeEventPayload(eventType: string, payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) return ''
  const record = payload as Record<string, unknown>
  if (eventType === 'activated') {
    const mode = record.mode === 'immediate' ? 'веднага' : 'насрочена'
    const count = typeof record.discountedProducts === 'number' ? `, намалени продукти: ${record.discountedProducts}` : ''
    return `${mode}${count}`
  }
  if (eventType === 'frequency_changed') {
    const label = (value: unknown): string => (typeof value === 'string' && value in FREQUENCY_LABELS ? FREQUENCY_LABELS[value as BannerFrequency] : String(value ?? '—'))
    return `${label(record.from)} → ${label(record.to)}`
  }
  if ((eventType === 'created' || eventType === 'updated' || eventType === 'deleted') && typeof record.name === 'string') {
    return `„${record.name}“`
  }
  return ''
}

/** Дали списъкът има нещо за показване при текущия филтър. */
export function filterByArchive<T extends { archivedAt: string | null }>(items: readonly T[], showArchived: boolean): T[] {
  return items.filter((item) => (item.archivedAt !== null) === showArchived)
}

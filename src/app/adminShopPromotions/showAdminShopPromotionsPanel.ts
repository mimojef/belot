// „Празнични оферти“ — Етап 3: административен панел (Admin → Празнични оферти).
// Само пълен admin; сървърът проверява ролята при ВСЯКА заявка
// (/api/admin/shop-promotions). Панелът не съдържа ценови правила: цената,
// приоритетът, припокриването и валидацията са авторитетни на сървъра, а
// панелът показва неговите съобщения без промяна.
//
// Лек самостоятелен overlay (mirror на showAdminProfileCustomizationPanel):
//   * Намаления — кампании с общ процент, процент по категория и правила по
//     продукт (процент / ръчна цена / изключване); авторитетен преглед на
//     цените; изображение; насрочване; активиране с потвърждение; спиране.
//   * Банер оферти — жълтици/VIP за фиксирана цена, приоритет, честота,
//     изображение, насрочване.
//   * Журнал — кой какво е правил (и автоматичните преходи).
//   * История на цените — по продукт, с най-ниска цена за 30 дни.
//   * Режим „Преглед“ — личен за администратора; в него не се купува.
// При изключен SHOP_PROMOTIONS_ENABLED панелът е само за четене и спиране.

import { formatSofiaDisplayDateTime } from '../adminCampaigns/campaignSofiaDateTime'
import {
  availableActions,
  PAUSED_LABEL,
  buildDiscountPayload,
  buildOfferPayload,
  CATEGORY_LABELS,
  describeEventPayload,
  describeReferenceInfo,
  discountToForm,
  emptyDiscountForm,
  emptyOfferForm,
  eventLabel,
  filterByArchive,
  formatEuro,
  formatPeriod,
  FREQUENCY_LABELS,
  offerToForm,
  PRICE_EVENT_LABELS,
  SHOP_CATEGORIES,
  SOURCE_LABELS,
  STATUS_LABELS,
  summarizeRules,
  type AdminDiscount,
  type AdminOffer,
  type AdminSnapshot,
  type BannerFrequency,
  type CatalogProduct,
  type DiscountForm,
  type LowestPriceWindow,
  type OfferForm,
  type PriceHistoryRow,
  type PromotionAction,
  type PromotionEvent,
  type PromotionStatus,
  type ResolvedPriceRow,
  type ShopCategory,
} from './shopPromotionsAdminModel'

export type AdminShopPromotionsPanelDeps = {
  getApiBaseUrl: () => string
}

type Tab = 'discounts' | 'offers' | 'events' | 'prices'

type ApiResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: number; code: string | null; message: string; details: string[] }

type Editor =
  | { kind: 'discount'; id: string | null; form: DiscountForm; prices: PricesView | null }
  | { kind: 'offer'; id: string | null; form: OfferForm }

type PricesView = { errors: string[]; warnings: string[]; discountedCount: number; rows: ResolvedPriceRow[] }

type Confirm =
  | { action: 'activate'; kind: 'discount' | 'offer'; id: string }
  | { action: 'stop' | 'delete' | 'archive' | 'unschedule'; kind: 'discount' | 'offer'; id: string }

const HOST_ID = 'admin-shop-promotions-panel'
const API_PATH = '/api/admin/shop-promotions'
const MAX_IMAGE_FILE_BYTES = 5_000_000

const BTN_PRIMARY = 'min-height:36px;padding:0 14px;border:0;border-radius:8px;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;font-size:13px;font-weight:900;cursor:pointer;font-family:inherit;'
const BTN_SECONDARY = 'min-height:36px;padding:0 14px;border:1px solid rgba(255,255,255,0.22);border-radius:8px;background:transparent;color:#f8fafc;font-size:13px;font-weight:800;cursor:pointer;font-family:inherit;'
const BTN_DANGER = 'min-height:36px;padding:0 14px;border:1px solid rgba(248,113,113,0.55);border-radius:8px;background:rgba(248,113,113,0.1);color:#fecaca;font-size:13px;font-weight:800;cursor:pointer;font-family:inherit;'
const INPUT_STYLE = 'min-height:36px;padding:0 10px;border-radius:8px;border:1px solid rgba(255,255,255,0.22);background:#1a1a1a;color:#f8fafc;font-size:14px;font-family:inherit;box-sizing:border-box;max-width:100%;'
const CARD_STYLE = 'margin:0 0 10px;padding:12px 14px;border-radius:8px;border:1px solid rgba(255,255,255,0.1);background:rgba(255,255,255,0.03);'
const LABEL_STYLE = 'display:flex;flex-direction:column;gap:4px;font-size:11px;text-transform:uppercase;letter-spacing:0.04em;color:rgba(226,232,240,0.6);'
const MUTED = 'color:rgba(226,232,240,0.6);'

const STATUS_COLORS: Record<PromotionStatus, string> = {
  draft: '#cbd5e1',
  scheduled: '#7dd3fc',
  active: '#86efac',
  finished: '#a3a3a3',
  stopped: '#fca5a5',
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatDate(iso: string | null): string {
  return iso === null ? '—' : formatSofiaDisplayDateTime(iso)
}

function isCategory(value: string): value is ShopCategory {
  return (SHOP_CATEGORIES as readonly string[]).includes(value)
}

export function showAdminShopPromotionsPanel(deps: AdminShopPromotionsPanelDeps): { close: () => void } {
  document.getElementById(HOST_ID)?.remove()
  const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null

  const host = document.createElement('div')
  host.id = HOST_ID
  host.style.cssText = 'position:fixed;inset:0;z-index:200000;overflow-y:auto;-webkit-overflow-scrolling:touch;background:rgba(0,0,0,0.82);font-family:Arial,Helvetica,sans-serif;'
  document.body.appendChild(host)

  let snapshot: AdminSnapshot | null = null
  let tab: Tab = 'discounts'
  let showArchived = false
  let editor: Editor | null = null
  // „Редактирай“ на застроена оферта: САМО честотата (останалото е заключено и на сървъра, и в базата).
  let frequencyEditor: { offerId: string; value: BannerFrequency } | null = null
  let confirm: Confirm | null = null
  let busy = false
  let loadError: string | null = null
  let events: PromotionEvent[] = []
  let eventsFilter: 'all' | 'discount_campaign' | 'banner_offer' = 'all'
  let eventsLoading = false
  let priceProductKey = ''
  let priceHistory: { rows: PriceHistoryRow[]; lowest: LowestPriceWindow } | null = null
  let priceLoading = false
  let disposed = false

  host.innerHTML = `
    <div style="min-height:100%;display:flex;justify-content:center;padding:16px;box-sizing:border-box;">
      <section role="dialog" aria-modal="true" aria-labelledby="admin-shop-promotions-title"
        style="width:min(100%,1040px);box-sizing:border-box;border-radius:8px;border:1px solid rgba(212,165,32,0.35);background:#111111;box-shadow:0 34px 80px rgba(0,0,0,0.48);padding:18px;align-self:flex-start;color:#f1f5f9;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:6px;">
          <h2 id="admin-shop-promotions-title" style="margin:0;font-size:20px;font-weight:900;color:#d4a520;letter-spacing:0.02em;">Празнични оферти</h2>
          <button type="button" data-asp-close="1" aria-label="Затвори" style="${BTN_SECONDARY}">Затвори</button>
        </div>
        <p style="margin:0 0 12px;font-size:13px;line-height:1.5;${MUTED}">Намаления в магазина и банер оферти. Цените и правилата се определят само от сървъра; активирането изисква потвърждение. Активни промоции не се редактират — прекратете и дублирайте (изключение: честотата на показване на банер оферта).</p>
        <div data-asp-banners="1"></div>
        <div data-asp-tabs="1" role="tablist" style="display:flex;gap:6px;overflow-x:auto;-webkit-overflow-scrolling:touch;margin-bottom:12px;padding-bottom:2px;"></div>
        <div data-asp-notice="1" role="status" aria-live="polite" style="display:none;margin:0 0 10px;padding:8px 10px;border-radius:8px;font-size:13px;line-height:1.45;white-space:pre-line;"></div>
        <div data-asp-body="1"></div>
      </section>
    </div>
    <div data-asp-confirm-host="1"></div>`

  const tabsEl = host.querySelector<HTMLElement>('[data-asp-tabs="1"]')!
  const bannersEl = host.querySelector<HTMLElement>('[data-asp-banners="1"]')!
  const bodyEl = host.querySelector<HTMLElement>('[data-asp-body="1"]')!
  const noticeEl = host.querySelector<HTMLElement>('[data-asp-notice="1"]')!
  const confirmHostEl = host.querySelector<HTMLElement>('[data-asp-confirm-host="1"]')!

  const showNotice = (text: string | null, tone: 'ok' | 'error' = 'ok'): void => {
    if (text === null) { noticeEl.style.display = 'none'; return }
    noticeEl.textContent = text
    noticeEl.style.display = ''
    noticeEl.style.border = tone === 'ok' ? '1px solid rgba(134,239,172,0.35)' : '1px solid rgba(248,113,113,0.45)'
    noticeEl.style.background = tone === 'ok' ? 'rgba(134,239,172,0.08)' : 'rgba(248,113,113,0.08)'
    noticeEl.style.color = tone === 'ok' ? '#dcfce7' : '#fecaca'
    noticeEl.scrollIntoView?.({ block: 'nearest' })
  }

  async function api(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: Record<string, unknown>): Promise<ApiResult> {
    try {
      const response = await fetch(`${deps.getApiBaseUrl()}${API_PATH}${path}`, {
        method,
        credentials: 'include',
        cache: 'no-store',
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const data = (await response.json().catch(() => null)) as Record<string, unknown> | null
      if (response.ok && data?.ok === true) return { ok: true, data }
      return {
        ok: false,
        status: response.status,
        code: typeof data?.code === 'string' ? data.code : typeof data?.reason === 'string' ? data.reason : null,
        message: typeof data?.message === 'string' ? data.message : 'Заявката не беше изпълнена.',
        details: Array.isArray(data?.details) ? (data!.details as unknown[]).filter((item): item is string => typeof item === 'string') : [],
      }
    } catch {
      return { ok: false, status: 0, code: null, message: 'Няма връзка със сървъра.', details: [] }
    }
  }

  const failureText = (result: Extract<ApiResult, { ok: false }>): string =>
    result.details.length > 0 ? `${result.message}\n• ${result.details.join('\n• ')}` : result.message

  const adoptSnapshot = (data: Record<string, unknown>): void => {
    if (Array.isArray(data.discounts) && Array.isArray(data.offers)) snapshot = data as unknown as AdminSnapshot
  }

  // ─── Помощни ────────────────────────────────────────────────────────────

  const imageSrc = (url: string | null, imageId: string | null): string | null => {
    if (url === null || imageId === null) return null
    return `${deps.getApiBaseUrl()}${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(imageId)}`
  }

  const findDiscount = (id: string): AdminDiscount | undefined => snapshot?.discounts.find((item) => item.campaignId === id)
  const findOffer = (id: string): AdminOffer | undefined => snapshot?.offers.find((item) => item.offerId === id)
  const subjectName = (event: PromotionEvent): string => {
    const known = event.subjectType === 'discount_campaign' ? findDiscount(event.subjectId)?.name : findOffer(event.subjectId)?.name
    if (known !== undefined) return known
    const payload = event.payload as { name?: unknown } | null
    return typeof payload?.name === 'string' ? payload.name : event.subjectId.slice(0, 8)
  }

  const statusBadge = (status: PromotionStatus, archived: boolean, paused = false): string => {
    const color = paused ? '#fcd34d' : STATUS_COLORS[status]
    const label = paused ? PAUSED_LABEL : STATUS_LABELS[status]
    return `<span ${paused ? 'data-asp-paused="1" ' : ''}style="padding:3px 8px;border-radius:999px;font-size:12px;font-weight:800;border:1px solid ${color};color:${color};white-space:nowrap;">${label}${archived ? ' · архив' : ''}</span>`
  }

  // ─── Рендиране ──────────────────────────────────────────────────────────

  const renderBanners = (): void => {
    const parts: string[] = []
    if (loadError !== null) {
      parts.push(`<div role="alert" style="margin:0 0 10px;padding:10px 12px;border-radius:8px;border:1px solid rgba(248,113,113,0.45);background:rgba(248,113,113,0.08);color:#fecaca;font-size:13px;">${escapeHtml(loadError)} <button type="button" data-asp-reload="1" style="${BTN_SECONDARY}margin-left:8px;">Опитай пак</button></div>`)
    }
    if (snapshot !== null && !snapshot.enabled) {
      parts.push(`<div data-asp-disabled-banner="1" role="status" style="margin:0 0 10px;padding:10px 12px;border-radius:8px;border:1px solid rgba(251,191,36,0.55);background:rgba(251,191,36,0.08);color:#fde68a;font-size:13px;line-height:1.5;"><b>Функцията е изключена</b> (SHOP_PROMOTIONS_ENABLED). Нищо не се показва на играчите и няма нови покупки на промоции. Панелът е само за четене и прекратяване — създаване, редакция и активиране са недостъпни, докато флагът е изключен.</div>`)
    }
    if (snapshot !== null) {
      const preview = snapshot.preview
      const active = preview.discountCampaignId !== null || preview.offerIds.length > 0
      if (active) {
        const campaign = preview.discountCampaignId === null ? null : findDiscount(preview.discountCampaignId)
        const offers = preview.offerIds.map((id) => findOffer(id)?.name ?? id.slice(0, 8))
        const bits = [
          campaign === null || campaign === undefined ? null : `кампания „${escapeHtml(campaign.name)}“`,
          offers.length > 0 ? `оферти: ${offers.map((name) => `„${escapeHtml(name)}“`).join(', ')}` : null,
        ].filter((bit): bit is string => bit !== null)
        parts.push(`<div data-asp-preview-banner="1" role="status" style="margin:0 0 10px;padding:10px 12px;border-radius:8px;border:1px solid rgba(125,211,252,0.5);background:rgba(125,211,252,0.08);color:#bae6fd;font-size:13px;line-height:1.5;display:flex;flex-wrap:wrap;align-items:center;gap:10px;"><span><b>Режим „Преглед“ е активен</b> (${bits.join(' · ')}). Виждаш непубликуваното само ти; <b>в този режим не можеш да купуваш</b>.</span><button type="button" data-asp-action="clear-preview" style="${BTN_SECONDARY}">Изчисти прегледа</button></div>`)
      }
    }
    bannersEl.innerHTML = parts.join('')
  }

  const renderTabs = (): void => {
    const tabs: Array<[Tab, string]> = [['discounts', 'Намаления'], ['offers', 'Банер оферти'], ['events', 'Журнал'], ['prices', 'История на цените']]
    tabsEl.innerHTML = tabs.map(([key, label]) => {
      const active = key === tab
      return `<button type="button" role="tab" aria-selected="${active}" data-asp-tab="${key}" style="flex:0 0 auto;min-height:36px;padding:0 14px;border-radius:999px;border:1px solid ${active ? '#d4a520' : 'rgba(255,255,255,0.18)'};background:${active ? 'rgba(212,165,32,0.16)' : 'transparent'};color:${active ? '#f4c95b' : '#e2e8f0'};font-size:13px;font-weight:800;cursor:pointer;font-family:inherit;white-space:nowrap;">${escapeHtml(label)}</button>`
    }).join('')
  }

  const actionButton = (action: PromotionAction, kind: 'discount' | 'offer', id: string, previewOn: boolean): string => {
    const base = `data-asp-action="${action}" data-asp-kind="${kind}" data-asp-id="${escapeHtml(id)}"`
    switch (action) {
      case 'edit': return `<button type="button" ${base} style="${BTN_SECONDARY}">Редактирай</button>`
      case 'edit_frequency': return `<button type="button" ${base} style="${BTN_SECONDARY}">Редактирай</button>`
      case 'image': return ''
      case 'activate': return `<button type="button" ${base} style="${BTN_PRIMARY}">Активирай…</button>`
      case 'stop': return `<button type="button" ${base} style="${BTN_DANGER}">Прекрати…</button>`
      case 'pause': return `<button type="button" ${base} style="${BTN_SECONDARY}">Пауза</button>`
      case 'resume': return `<button type="button" ${base} style="${BTN_PRIMARY}">Продължи</button>`
      case 'unschedule': return `<button type="button" ${base} style="${BTN_SECONDARY}">Върни в чернова…</button>`
      case 'duplicate': return `<button type="button" ${base} style="${BTN_SECONDARY}">Дублирай</button>`
      case 'delete': return `<button type="button" ${base} style="${BTN_DANGER}">Изтрий…</button>`
      case 'archive': return `<button type="button" ${base} style="${BTN_SECONDARY}">Архивирай</button>`
      case 'unarchive': return `<button type="button" ${base} style="${BTN_SECONDARY}">Върни от архив</button>`
      case 'preview': return `<button type="button" ${base} aria-pressed="${previewOn}" style="${BTN_SECONDARY}${previewOn ? 'border-color:#7dd3fc;color:#bae6fd;' : ''}">${previewOn ? 'Махни от преглед' : 'Покажи в преглед'}</button>`
    }
  }

  const statsLine = (stats: { purchasesCount: number; revenueCents: number }): string =>
    `Платени покупки: <b>${stats.purchasesCount}</b> · Брутен приход: <b>${escapeHtml(formatEuro(stats.revenueCents))}</b>`

  const thumb = (src: string | null, alt: string, wide: boolean): string =>
    src === null
      ? `<div style="flex:0 0 auto;width:${wide ? 120 : 64}px;height:64px;border-radius:6px;border:1px dashed rgba(255,255,255,0.25);display:flex;align-items:center;justify-content:center;font-size:11px;${MUTED}text-align:center;">без изображение</div>`
      : `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" style="flex:0 0 auto;width:${wide ? 120 : 64}px;height:64px;object-fit:contain;border-radius:6px;background:rgba(255,255,255,0.05);">`

  const renderDiscountCard = (campaign: AdminDiscount): string => {
    const enabled = snapshot!.enabled
    const previewOn = snapshot!.preview.discountCampaignId === campaign.campaignId
    const actions = availableActions({ status: campaign.status, startedAt: campaign.startedAt, archivedAt: campaign.archivedAt }, enabled)
    return `
      <div data-asp-card="discount" data-asp-id="${escapeHtml(campaign.campaignId)}" style="${CARD_STYLE}">
        <div style="display:flex;gap:12px;align-items:flex-start;">
          ${thumb(imageSrc(campaign.imageUrl, campaign.imageId), campaign.name, false)}
          <div style="flex:1 1 auto;min-width:0;">
            <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:4px;">
              <span style="font-size:15px;font-weight:800;overflow-wrap:anywhere;">${escapeHtml(campaign.name)}</span>
              ${statusBadge(campaign.status, campaign.archivedAt !== null)}
            </div>
            <div style="font-size:13px;line-height:1.5;">${escapeHtml(formatPeriod(campaign.startsAt, campaign.endsAt, formatDate))}</div>
            <div style="font-size:13px;line-height:1.5;${MUTED}">${escapeHtml(summarizeRules(campaign.rules))}</div>
            <div style="font-size:12px;margin-top:4px;${MUTED}">${statsLine(campaign.stats)}</div>
          </div>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;">${actions.map((action) => actionButton(action, 'discount', campaign.campaignId, previewOn)).join('')}</div>
      </div>`
  }

  const renderOfferCard = (offer: AdminOffer): string => {
    const enabled = snapshot!.enabled
    const previewOn = snapshot!.preview.offerIds.includes(offer.offerId)
    const actions = availableActions({ status: offer.status, startedAt: offer.startedAt, archivedAt: offer.archivedAt, offerPause: { pausedAt: offer.pausedAt, endsAt: offer.endsAt, nowMs: Date.now() } }, enabled)
    const content = [
      offer.coinsAmount > 0 ? `${offer.coinsAmount.toLocaleString('bg-BG')} жълтици` : null,
      offer.vipDays > 0 ? `${offer.vipDays} дни VIP` : null,
    ].filter((bit): bit is string => bit !== null).join(' + ')
    return `
      <div data-asp-card="offer" data-asp-id="${escapeHtml(offer.offerId)}" style="${CARD_STYLE}">
        <div style="display:flex;gap:12px;align-items:flex-start;">
          ${thumb(imageSrc(offer.imageUrl, offer.imageId), offer.name, true)}
          <div style="flex:1 1 auto;min-width:0;">
            <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:4px;">
              <span style="font-size:15px;font-weight:800;overflow-wrap:anywhere;">${escapeHtml(offer.name)}</span>
              ${statusBadge(offer.status, offer.archivedAt !== null, offer.status === 'active' && offer.pausedAt !== null)}
            </div>
            <div style="font-size:13px;line-height:1.5;"><b>${escapeHtml(content)}</b> за <b>${escapeHtml(formatEuro(offer.priceCents))}</b></div>
            <div style="font-size:13px;line-height:1.5;">${escapeHtml(formatPeriod(offer.startsAt, offer.endsAt, formatDate))}</div>
            <div style="font-size:13px;line-height:1.5;${MUTED}">Приоритет ${offer.priority} (по-малкото е по-напред) · ${escapeHtml(FREQUENCY_LABELS[offer.frequency])}</div>
            <div style="font-size:12px;margin-top:4px;${MUTED}">${statsLine(offer.stats)}</div>
          </div>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;">${actions.map((action) => actionButton(action, 'offer', offer.offerId, previewOn)).join('')}</div>
      </div>`
  }

  const renderListToolbar = (kind: 'discount' | 'offer', total: number, archivedCount: number): string => {
    const canCreate = snapshot!.enabled
    return `
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-bottom:10px;">
        <button type="button" data-asp-action="new" data-asp-kind="${kind}" ${canCreate ? '' : 'disabled'} style="${BTN_PRIMARY}${canCreate ? '' : 'opacity:0.4;cursor:not-allowed;'}">${kind === 'discount' ? 'Нова кампания' : 'Нова оферта'}</button>
        <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;"><input type="checkbox" data-asp-show-archived="1" ${showArchived ? 'checked' : ''} style="width:18px;height:18px;"> Покажи архивираните (${archivedCount})</label>
        <span style="font-size:12px;${MUTED}">${total} в списъка</span>
      </div>`
  }

  const renderDiscountsTab = (): string => {
    const items = filterByArchive(snapshot!.discounts, showArchived)
    const archivedCount = snapshot!.discounts.filter((item) => item.archivedAt !== null).length
    return renderListToolbar('discount', items.length, archivedCount)
      + (items.length === 0 ? `<div style="${CARD_STYLE}${MUTED}font-size:13px;">${showArchived ? 'Няма архивирани кампании.' : 'Още няма кампании. Само една кампания за намаления може да е активна в даден момент.'}</div>` : items.map(renderDiscountCard).join(''))
  }

  const renderOffersTab = (): string => {
    const items = filterByArchive(snapshot!.offers, showArchived)
    const archivedCount = snapshot!.offers.filter((item) => item.archivedAt !== null).length
    return renderListToolbar('offer', items.length, archivedCount)
      + (items.length === 0 ? `<div style="${CARD_STYLE}${MUTED}font-size:13px;">${showArchived ? 'Няма архивирани оферти.' : 'Още няма банер оферти. Офертите са само за жълтици и/или VIP, плащат се с карта и не могат да се подаряват.'}</div>` : items.map(renderOfferCard).join(''))
  }

  // ─── Редактор ───────────────────────────────────────────────────────────

  const field = (label: string, control: string, extra = ''): string => `<label style="${LABEL_STYLE}${extra}">${escapeHtml(label)}${control}</label>`

  const scheduleFields = (startsAtLocal: string, endsAtLocal: string): string => `
    <div style="display:flex;flex-wrap:wrap;gap:10px;">
      ${field('Начало (София)', `<input type="datetime-local" data-asp-f="startsAtLocal" value="${escapeHtml(startsAtLocal)}" style="${INPUT_STYLE}">`)}
      ${field('Край (София)', `<input type="datetime-local" data-asp-f="endsAtLocal" value="${escapeHtml(endsAtLocal)}" style="${INPUT_STYLE}">`)}
    </div>
    <div style="font-size:12px;margin-top:4px;${MUTED}">Празно начало = активира се веднага при „Активирай“. Празен край = без краен срок. Часовете са по Europe/Sofia.</div>`

  const imageBlock = (kind: 'discount' | 'offer', id: string | null, imageUrl: string | null, imageId: string | null): string => {
    if (id === null) {
      return `<div style="${CARD_STYLE}font-size:13px;${MUTED}">Изображението се качва след първото запазване на чернова.</div>`
    }
    const src = imageSrc(imageUrl, imageId)
    const hint = kind === 'discount' ? 'PNG или WebP до 5 MB; ще се смали до 512 px.' : 'PNG или WebP до 5 MB; ще се смали до 1600 px. Банерът не може да се активира без изображение.'
    return `
      <div style="${CARD_STYLE}">
        <div style="font-size:14px;font-weight:800;margin-bottom:8px;">Изображение</div>
        <div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;">
          ${thumb(src, 'Изображение', kind === 'offer')}
          <div style="display:flex;flex-direction:column;gap:6px;">
            <input type="file" accept="image/png,image/webp" data-asp-image-file="1" style="font-size:13px;color:#e2e8f0;max-width:100%;">
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" data-asp-action="upload-image" style="${BTN_SECONDARY}">Качи</button>
              ${imageId === null ? '' : `<button type="button" data-asp-action="remove-image" style="${BTN_DANGER}">Премахни</button>`}
            </div>
            <div style="font-size:12px;${MUTED}">${escapeHtml(hint)}</div>
          </div>
        </div>
      </div>`
  }

  const productOptions = (catalog: CatalogProduct[], taken: Set<string>): string =>
    SHOP_CATEGORIES.map((category) => {
      const options = catalog
        .filter((product) => product.category === category && !taken.has(`${product.category}/${product.productId}`))
        .map((product) => `<option value="${escapeHtml(`${product.category}/${product.productId}`)}">${escapeHtml(product.title)} — ${escapeHtml(formatEuro(product.regularPriceCents))}</option>`)
        .join('')
      return options === '' ? '' : `<optgroup label="${escapeHtml(CATEGORY_LABELS[category])}">${options}</optgroup>`
    }).join('')

  const renderPricesView = (prices: PricesView | null): string => {
    if (prices === null) return ''
    const errors = prices.errors.length === 0 ? '' : `<div role="alert" style="margin-bottom:8px;padding:8px 10px;border-radius:8px;border:1px solid rgba(248,113,113,0.45);background:rgba(248,113,113,0.08);color:#fecaca;font-size:13px;line-height:1.5;"><b>Не може да се активира:</b><br>${prices.errors.map((message) => `• ${escapeHtml(message)}`).join('<br>')}</div>`
    const warnings = prices.warnings.length === 0 ? '' : `<div style="margin-bottom:8px;padding:8px 10px;border-radius:8px;border:1px solid rgba(251,191,36,0.45);background:rgba(251,191,36,0.07);color:#fde68a;font-size:13px;line-height:1.5;"><b>Предупреждения:</b><br>${prices.warnings.map((message) => `• ${escapeHtml(message)}`).join('<br>')}</div>`
    const rows = prices.rows.map((row) => `
      <tr style="border-top:1px solid rgba(255,255,255,0.06);${row.discounted ? '' : 'opacity:0.65;'}">
        <td style="padding:6px 8px;">${escapeHtml(row.title)}<div style="font-size:11px;${MUTED}">${escapeHtml(CATEGORY_LABELS[row.category])}</div></td>
        <td style="padding:6px 8px;white-space:nowrap;">${escapeHtml(formatEuro(row.regularPriceCents))}</td>
        <td style="padding:6px 8px;white-space:nowrap;font-weight:800;color:${row.discounted ? '#86efac' : '#e2e8f0'};">${escapeHtml(formatEuro(row.salePriceCents))}</td>
        <td style="padding:6px 8px;font-size:12px;${MUTED}">${escapeHtml(SOURCE_LABELS[row.source] ?? row.source)}${row.percent === null ? '' : ` (−${row.percent}%)`}</td>
        <td data-asp-reference="${escapeHtml(`${row.category}/${row.productId}`)}" style="padding:6px 8px;font-size:12px;${row.discounted ? '' : MUTED}">${row.discounted ? escapeHtml(describeReferenceInfo(row.reference, formatEuro).text) : '—'}</td>
      </tr>`).join('')
    return `
      <div data-asp-prices="1" style="${CARD_STYLE}">
        <div style="font-size:14px;font-weight:800;margin-bottom:8px;">Преглед на цените (от сървъра, по текущия каталог) · намалени продукти: ${prices.discountedCount}</div>
        ${errors}${warnings}
        <div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:13px;"><thead><tr style="text-align:left;${MUTED}font-size:11px;text-transform:uppercase;"><th style="padding:4px 8px;">Продукт</th><th style="padding:4px 8px;">Редовна</th><th style="padding:4px 8px;">С намаление</th><th style="padding:4px 8px;">Правило</th><th style="padding:4px 8px;">Сравнителна цена (30 дни преди старта)</th></tr></thead><tbody>${rows}</tbody></table></div>
      </div>`
  }

  const renderDiscountEditor = (state: Extract<Editor, { kind: 'discount' }>): string => {
    const form = state.form
    const catalog = snapshot!.catalog
    const taken = new Set(form.products.map((item) => `${item.category}/${item.productId}`))
    const campaign = state.id === null ? undefined : findDiscount(state.id)
    const catalogByKey = new Map(catalog.map((product) => [`${product.category}/${product.productId}`, product]))
    const productRows = form.products.map((item, index) => {
      const product = catalogByKey.get(`${item.category}/${item.productId}`)
      const title = product === undefined ? `${item.productId} (липсва в каталога)` : product.title
      const regular = product === undefined ? '' : ` — ${formatEuro(product.regularPriceCents)}`
      const valueControl = item.mode === 'excluded'
        ? `<span style="font-size:13px;${MUTED}">без намаление</span>`
        : item.mode === 'fixed'
          ? `<input type="text" inputmode="decimal" data-asp-prod-fixed="${index}" value="${escapeHtml(item.fixedEuro)}" placeholder="напр. 1.99" aria-label="Ръчна цена в евро" style="${INPUT_STYLE}width:110px;"> <span style="font-size:13px;">€</span>`
          : `<input type="text" inputmode="numeric" data-asp-prod-percent="${index}" value="${escapeHtml(item.percent)}" placeholder="1–90" aria-label="Процент" style="${INPUT_STYLE}width:80px;"> <span style="font-size:13px;">%</span>`
      return `
        <div data-asp-prod-row="${index}" style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 0;border-top:1px solid rgba(255,255,255,0.06);">
          <span style="flex:1 1 200px;min-width:0;font-size:13px;overflow-wrap:anywhere;">${escapeHtml(title)}<span style="${MUTED}">${escapeHtml(regular)}</span></span>
          <select data-asp-prod-mode="${index}" aria-label="Вид правило" style="${INPUT_STYLE}">
            <option value="percent" ${item.mode === 'percent' ? 'selected' : ''}>Процент</option>
            <option value="fixed" ${item.mode === 'fixed' ? 'selected' : ''}>Ръчна цена</option>
            <option value="excluded" ${item.mode === 'excluded' ? 'selected' : ''}>Изключи</option>
          </select>
          ${valueControl}
          <button type="button" data-asp-action="remove-product" data-asp-index="${index}" aria-label="Премахни правилото" style="${BTN_SECONDARY}">✕</button>
        </div>`
    }).join('')
    const addOptions = productOptions(catalog, taken)
    return `
      <div data-asp-editor="discount" style="${CARD_STYLE}border-color:rgba(212,165,32,0.4);">
        <div style="font-size:16px;font-weight:900;margin-bottom:10px;">${state.id === null ? 'Нова кампания за намаления' : 'Редактиране на чернова'}</div>
        ${field('Име', `<input type="text" maxlength="120" data-asp-f="name" value="${escapeHtml(form.name)}" style="${INPUT_STYLE}width:min(100%,420px);">`)}
        <div style="height:10px;"></div>
        ${scheduleFields(form.startsAtLocal, form.endsAtLocal)}
        <div style="height:10px;"></div>
        <div style="font-size:14px;font-weight:800;margin-bottom:6px;">Правила (приоритет: ръчна цена › процент на продукт › процент на категория › общ процент; не се натрупват)</div>
        <div style="display:flex;flex-wrap:wrap;gap:10px;margin-bottom:8px;">
          ${field('Общ процент (%)', `<input type="text" inputmode="numeric" data-asp-f="globalPercent" value="${escapeHtml(form.globalPercent)}" placeholder="1–90" style="${INPUT_STYLE}width:100px;">`)}
          ${SHOP_CATEGORIES.map((category) => field(`${CATEGORY_LABELS[category]} (%)`, `<input type="text" inputmode="numeric" data-asp-f="category-${category}" value="${escapeHtml(form.categoryPercent[category])}" placeholder="1–90" style="${INPUT_STYLE}width:100px;">`)).join('')}
        </div>
        <div style="font-size:13px;font-weight:800;margin:8px 0 2px;">Правила по продукт (${form.products.length})</div>
        ${productRows === '' ? `<div style="font-size:13px;${MUTED}">Няма правила по продукт.</div>` : productRows}
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:8px;">
          <select data-asp-add-product="1" aria-label="Продукт" style="${INPUT_STYLE}max-width:100%;" ${addOptions === '' ? 'disabled' : ''}><option value="">— избери продукт —</option>${addOptions}</select>
          <button type="button" data-asp-action="add-product" style="${BTN_SECONDARY}" ${addOptions === '' ? 'disabled' : ''}>Добави правило</button>
        </div>
        <div style="font-size:12px;margin-top:6px;${MUTED}">Минималната продажна цена е 0.50 €; цената трябва да е по-ниска от редовната. Невалидна конфигурация се отказва от сървъра при активиране.</div>
        <div style="height:10px;"></div>
        ${imageBlock('discount', state.id, campaign?.imageUrl ?? null, campaign?.imageId ?? null)}
        ${renderPricesView(state.prices)}
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:6px;">
          <button type="button" data-asp-action="save-editor" style="${BTN_PRIMARY}">Запази</button>
          ${state.id === null ? '' : `<button type="button" data-asp-action="check-prices" style="${BTN_SECONDARY}">Провери цените</button>`}
          <button type="button" data-asp-action="cancel-editor" style="${BTN_SECONDARY}">Затвори редактора</button>
        </div>
      </div>`
  }

  const renderOfferEditor = (state: Extract<Editor, { kind: 'offer' }>): string => {
    const form = state.form
    const offer = state.id === null ? undefined : findOffer(state.id)
    const frequencyOptions = (Object.keys(FREQUENCY_LABELS) as BannerFrequency[])
      .map((key) => `<option value="${key}" ${form.frequency === key ? 'selected' : ''}>${escapeHtml(FREQUENCY_LABELS[key])}</option>`).join('')
    return `
      <div data-asp-editor="offer" style="${CARD_STYLE}border-color:rgba(212,165,32,0.4);">
        <div style="font-size:16px;font-weight:900;margin-bottom:10px;">${state.id === null ? 'Нова банер оферта' : 'Редактиране на чернова'}</div>
        ${field('Име', `<input type="text" maxlength="120" data-asp-f="name" value="${escapeHtml(form.name)}" style="${INPUT_STYLE}width:min(100%,420px);">`)}
        <div style="height:10px;"></div>
        <div style="display:flex;flex-wrap:wrap;gap:10px;">
          ${field('Жълтици', `<input type="text" inputmode="numeric" data-asp-f="coinsAmount" value="${escapeHtml(form.coinsAmount)}" placeholder="0" style="${INPUT_STYLE}width:130px;">`)}
          ${field('VIP дни', `<input type="text" inputmode="numeric" data-asp-f="vipDays" value="${escapeHtml(form.vipDays)}" placeholder="0" style="${INPUT_STYLE}width:100px;">`)}
          ${field('Цена (€)', `<input type="text" inputmode="decimal" data-asp-f="priceEuro" value="${escapeHtml(form.priceEuro)}" placeholder="напр. 4.99" style="${INPUT_STYLE}width:110px;">`)}
          ${field('Приоритет (1–1000)', `<input type="text" inputmode="numeric" data-asp-f="priority" value="${escapeHtml(form.priority)}" style="${INPUT_STYLE}width:110px;">`)}
          ${field('Честота на показване', `<select data-asp-f="frequency" style="${INPUT_STYLE}">${frequencyOptions}</select>`)}
        </div>
        <div style="font-size:12px;margin-top:4px;${MUTED}">Поне едно от „Жълтици“ и „VIP дни“. Покупката е само с карта (вкл. Apple/Google Pay), без подаръци, наградата е за купувача. По-малкият приоритет се показва първи.</div>
        <div style="height:10px;"></div>
        ${scheduleFields(form.startsAtLocal, form.endsAtLocal)}
        <div style="height:10px;"></div>
        ${imageBlock('offer', state.id, offer?.imageUrl ?? null, offer?.imageId ?? null)}
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:6px;">
          <button type="button" data-asp-action="save-editor" style="${BTN_PRIMARY}">Запази</button>
          <button type="button" data-asp-action="cancel-editor" style="${BTN_SECONDARY}">Затвори редактора</button>
        </div>
      </div>`
  }

  /** Редактор само за честотата на застроена оферта (насрочена, активна или паузирана). */
  const renderFrequencyEditor = (state: { offerId: string; value: BannerFrequency }): string => {
    const offer = findOffer(state.offerId)
    if (offer === undefined) return ''
    const options = (Object.keys(FREQUENCY_LABELS) as BannerFrequency[])
      .map((key) => `<option value="${key}" ${state.value === key ? 'selected' : ''}>${escapeHtml(FREQUENCY_LABELS[key])}</option>`).join('')
    const unchanged = state.value === offer.frequency
    return `
      <div data-asp-editor="offer-frequency" data-asp-id="${escapeHtml(offer.offerId)}" style="${CARD_STYLE}border-color:rgba(212,165,32,0.4);">
        <div style="font-size:16px;font-weight:900;margin-bottom:6px;">Честота на показване — „${escapeHtml(offer.name)}“</div>
        <div style="font-size:12px;line-height:1.5;margin-bottom:10px;${MUTED}">Тази оферта вече е публикувана (${offer.status === 'scheduled' ? 'насрочена' : offer.pausedAt !== null ? 'на пауза' : 'активна'}), затова може да се променя само честотата. Съдържанието, цената, приоритетът, сроковете и изображението са заключени. Промяната влиза в сила веднага за онлайн потребителите; историята на показванията, покупките и приходите се запазват.</div>
        <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;">
          ${field('Честота на показване', `<select data-asp-freq="1" style="${INPUT_STYLE}">${options}</select>`)}
          <button type="button" data-asp-action="save-frequency" ${unchanged ? 'disabled' : ''} style="${BTN_PRIMARY}${unchanged ? 'opacity:0.4;cursor:not-allowed;' : ''}">Запази</button>
          <button type="button" data-asp-action="cancel-frequency" style="${BTN_SECONDARY}">Отказ</button>
        </div>
        <div style="font-size:12px;margin-top:6px;${MUTED}">Сега: <b>${escapeHtml(FREQUENCY_LABELS[offer.frequency])}</b></div>
      </div>`
  }

  // ─── Журнал и история на цените ─────────────────────────────────────────

  const renderEventsTab = (): string => {
    const filterOptions: Array<['all' | 'discount_campaign' | 'banner_offer', string]> = [['all', 'Всички'], ['discount_campaign', 'Намаления'], ['banner_offer', 'Банер оферти']]
    const toolbar = `
      <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:10px;">
        <select data-asp-events-filter="1" aria-label="Филтър" style="${INPUT_STYLE}">${filterOptions.map(([value, label]) => `<option value="${value}" ${eventsFilter === value ? 'selected' : ''}>${label}</option>`).join('')}</select>
        <button type="button" data-asp-action="reload-events" style="${BTN_SECONDARY}">Обнови</button>
        ${eventsLoading ? `<span style="font-size:13px;${MUTED}">Зареждане…</span>` : ''}
      </div>`
    if (events.length === 0 && !eventsLoading) return `${toolbar}<div style="${CARD_STYLE}${MUTED}font-size:13px;">Още няма записи.</div>`
    const rows = events.map((event) => {
      const detail = describeEventPayload(event.eventType, event.payload)
      const actor = event.actorType === 'system' ? 'Система' : (event.actorDisplayName ?? 'Администратор')
      const subject = event.subjectType === 'discount_campaign' ? 'Намаление' : 'Оферта'
      return `
        <tr data-asp-event="${event.eventId}" style="border-top:1px solid rgba(255,255,255,0.06);">
          <td style="padding:6px 8px;white-space:nowrap;font-size:12px;">${escapeHtml(formatDate(event.createdAt))}</td>
          <td style="padding:6px 8px;font-size:13px;">${escapeHtml(subject)}: <b>${escapeHtml(subjectName(event))}</b></td>
          <td style="padding:6px 8px;font-size:13px;">${escapeHtml(eventLabel(event.eventType))}${detail === '' ? '' : `<div style="font-size:12px;${MUTED}">${escapeHtml(detail)}</div>`}</td>
          <td style="padding:6px 8px;font-size:12px;${MUTED}">${escapeHtml(actor)}</td>
        </tr>`
    }).join('')
    return `${toolbar}<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;"><thead><tr style="text-align:left;${MUTED}font-size:11px;text-transform:uppercase;"><th style="padding:4px 8px;">Кога (София)</th><th style="padding:4px 8px;">Промоция</th><th style="padding:4px 8px;">Събитие</th><th style="padding:4px 8px;">Кой</th></tr></thead><tbody>${rows}</tbody></table></div>`
  }

  const renderPricesTab = (): string => {
    const catalog = snapshot!.catalog
    const options = SHOP_CATEGORIES.map((category) => {
      const items = catalog.filter((product) => product.category === category)
        .map((product) => `<option value="${escapeHtml(`${product.category}/${product.productId}`)}" ${priceProductKey === `${product.category}/${product.productId}` ? 'selected' : ''}>${escapeHtml(product.title)} — ${escapeHtml(formatEuro(product.regularPriceCents))}</option>`).join('')
      return items === '' ? '' : `<optgroup label="${escapeHtml(CATEGORY_LABELS[category])}">${items}</optgroup>`
    }).join('')
    const started = snapshot!.priceHistoryStartedAt
    const intro = `<div style="font-size:12px;margin-bottom:8px;${MUTED}">${started === null ? 'Историята още не е започнала.' : `Историята на цените започва от ${escapeHtml(formatDate(started))}; по-ранна цена не се измисля.`}</div>`
    const picker = `
      <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:10px;">
        <select data-asp-price-product="1" aria-label="Продукт" style="${INPUT_STYLE}max-width:100%;"><option value="">— избери продукт —</option>${options}</select>
        ${priceLoading ? `<span style="font-size:13px;${MUTED}">Зареждане…</span>` : ''}
      </div>`
    if (priceHistory === null) return `${intro}${picker}`
    const lowest = priceHistory.lowest
    const lowestText = lowest.lowestPriceCents === null
      ? 'Няма данни за последните 30 дни.'
      : lowest.confirmed
        ? `Най-ниска цена за последните 30 дни (потвърдена): <b>${escapeHtml(formatEuro(lowest.lowestPriceCents))}</b>`
        : `Известна най-ниска цена: <b>${escapeHtml(formatEuro(lowest.lowestPriceCents))}</b> — историята не покрива целите 30 дни${lowest.historyStartedAt === null ? '' : ` (започва ${escapeHtml(formatDate(lowest.historyStartedAt))})`}, затова НЕ може да се показва като „най-ниска за 30 дни“.`
    const rows = priceHistory.rows.map((row) => `
      <tr style="border-top:1px solid rgba(255,255,255,0.06);">
        <td style="padding:6px 8px;white-space:nowrap;font-size:12px;">${escapeHtml(formatDate(row.recordedAt))}</td>
        <td style="padding:6px 8px;font-size:13px;">${escapeHtml(PRICE_EVENT_LABELS[row.eventKind])}</td>
        <td style="padding:6px 8px;white-space:nowrap;">${escapeHtml(formatEuro(row.regularPriceCents))}</td>
        <td style="padding:6px 8px;white-space:nowrap;">${row.salePriceCents === null ? '—' : escapeHtml(formatEuro(row.salePriceCents))}</td>
        <td style="padding:6px 8px;font-size:12px;${MUTED}">${row.isAvailable ? '' : 'недостъпен'}</td>
      </tr>`).join('')
    return `${intro}${picker}
      <div data-asp-lowest="1" style="${CARD_STYLE}font-size:13px;line-height:1.5;">${lowestText}</div>
      <div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;"><thead><tr style="text-align:left;${MUTED}font-size:11px;text-transform:uppercase;"><th style="padding:4px 8px;">Кога (София)</th><th style="padding:4px 8px;">Събитие</th><th style="padding:4px 8px;">Редовна</th><th style="padding:4px 8px;">Продажна</th><th style="padding:4px 8px;"></th></tr></thead><tbody>${rows || `<tr><td colspan="5" style="padding:8px;font-size:13px;${MUTED}">Няма записи за този продукт.</td></tr>`}</tbody></table></div>`
  }

  // ─── Потвърждения ───────────────────────────────────────────────────────

  const renderConfirm = (): void => {
    if (confirm === null || snapshot === null) { confirmHostEl.innerHTML = ''; return }
    const subject = confirm.kind === 'discount' ? findDiscount(confirm.id) : findOffer(confirm.id)
    const name = subject === undefined ? '' : subject.name
    let title = ''
    let body = ''
    let okLabel = 'Потвърди'
    let danger = false
    switch (confirm.action) {
      case 'activate': {
        title = `Активиране на „${name}“`
        const details = confirm.kind === 'discount'
          ? (subject === undefined ? '' : `${formatPeriod(subject.startsAt, subject.endsAt, formatDate)}. ${summarizeRules((subject as AdminDiscount).rules)}.`)
          : (subject === undefined ? '' : `${formatPeriod(subject.startsAt, subject.endsAt, formatDate)}. ${formatEuro((subject as AdminOffer).priceCents)}.`)
        body = `${escapeHtml(details)}<br><br>След активиране промоцията <b>не може да се редактира</b>. При начало в миналото или празно начало тя става видима на играчите <b>веднага</b>; иначе се насрочва. Спиране има, но започнали Stripe сесии остават платими до изтичането си (до 24 ч).`
        okLabel = 'Да, активирай'
        break
      }
      case 'stop':
        title = `Прекратяване на „${name}“`
        body = 'Промоцията спира веднага за нови покупки и не може да се възобнови (можеш да я дублираш; за временно спиране използвай „Пауза“). Вече започнали Stripe плащания остават платими по договорената цена до изтичането на сесията (до 24 ч).'
        okLabel = 'Да, прекрати'; danger = true
        break
      case 'unschedule':
        title = `Връщане в чернова на „${name}“`
        body = 'Насрочената промоция няма да стартира и се връща в чернова, където може да се редактира.'
        okLabel = 'Върни в чернова'
        break
      case 'delete':
        title = `Изтриване на „${name}“`
        body = 'Черновата се изтрива завинаги заедно с изображението ѝ.'
        okLabel = 'Да, изтрий'; danger = true
        break
      case 'archive':
        title = `Архивиране на „${name}“`
        body = 'Приключилата промоция се скрива от основния списък (финансовите записи и статистиката се запазват).'
        okLabel = 'Архивирай'
        break
    }
    confirmHostEl.innerHTML = `
      <div style="position:fixed;inset:0;z-index:1;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,0.6);">
        <div data-asp-confirm="${confirm.action}" role="alertdialog" aria-modal="true" aria-labelledby="asp-confirm-title" style="width:min(100%,460px);border-radius:8px;border:1px solid ${danger ? 'rgba(248,113,113,0.6)' : 'rgba(212,165,32,0.5)'};background:#181818;padding:18px;color:#f1f5f9;">
          <div id="asp-confirm-title" style="font-size:16px;font-weight:900;margin-bottom:8px;">${escapeHtml(title)}</div>
          <div style="font-size:13px;line-height:1.55;margin-bottom:14px;">${body}</div>
          <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
            <button type="button" data-asp-action="confirm-cancel" style="${BTN_SECONDARY}">Отказ</button>
            <button type="button" data-asp-action="confirm-ok" ${busy ? 'disabled' : ''} style="${danger ? BTN_DANGER : BTN_PRIMARY}">${escapeHtml(okLabel)}</button>
          </div>
        </div>
      </div>`
    confirmHostEl.querySelector<HTMLElement>('[data-asp-action="confirm-cancel"]')?.focus()
  }

  // ─── Основно рендиране ──────────────────────────────────────────────────

  const render = (): void => {
    if (disposed) return
    renderBanners()
    renderTabs()
    if (snapshot === null) {
      bodyEl.innerHTML = loadError === null ? `<div style="${CARD_STYLE}${MUTED}">Зареждане…</div>` : ''
      renderConfirm()
      return
    }
    let html = ''
    if (tab === 'discounts') {
      html = (editor?.kind === 'discount' ? renderDiscountEditor(editor) : '') + renderDiscountsTab()
    } else if (tab === 'offers') {
      html = (editor?.kind === 'offer' ? renderOfferEditor(editor) : '')
        + (frequencyEditor !== null ? renderFrequencyEditor(frequencyEditor) : '')
        + renderOffersTab()
    } else if (tab === 'events') {
      html = renderEventsTab()
    } else {
      html = renderPricesTab()
    }
    bodyEl.innerHTML = html
    renderConfirm()
  }

  // ─── Четене на формите от DOM ───────────────────────────────────────────

  const readInput = (name: string): string => host.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-asp-f="${name}"]`)?.value ?? ''

  /** Синхронизира състоянието на редактора с това, което е в полетата (преди всяко прерисуване). */
  const syncEditorFromDom = (): void => {
    if (editor === null) return
    if (editor.kind === 'discount') {
      const form = editor.form
      form.name = readInput('name')
      form.startsAtLocal = readInput('startsAtLocal')
      form.endsAtLocal = readInput('endsAtLocal')
      form.globalPercent = readInput('globalPercent')
      for (const category of SHOP_CATEGORIES) form.categoryPercent[category] = readInput(`category-${category}`)
      form.products.forEach((item, index) => {
        const mode = host.querySelector<HTMLSelectElement>(`[data-asp-prod-mode="${index}"]`)?.value
        if (mode === 'percent' || mode === 'fixed' || mode === 'excluded') item.mode = mode
        const percent = host.querySelector<HTMLInputElement>(`[data-asp-prod-percent="${index}"]`)
        if (percent !== null) item.percent = percent.value
        const fixed = host.querySelector<HTMLInputElement>(`[data-asp-prod-fixed="${index}"]`)
        if (fixed !== null) item.fixedEuro = fixed.value
      })
    } else {
      const form = editor.form
      form.name = readInput('name')
      form.coinsAmount = readInput('coinsAmount')
      form.vipDays = readInput('vipDays')
      form.priceEuro = readInput('priceEuro')
      form.priority = readInput('priority')
      const frequency = readInput('frequency')
      if (frequency === 'once_per_profile' || frequency === 'daily' || frequency === 'every_session' || frequency === 'hourly' || frequency === 'session_hourly') form.frequency = frequency
      form.startsAtLocal = readInput('startsAtLocal')
      form.endsAtLocal = readInput('endsAtLocal')
    }
  }

  // ─── Заявки ─────────────────────────────────────────────────────────────

  async function loadSnapshot(): Promise<void> {
    const result = await api('GET', '')
    if (disposed) return
    if (!result.ok) {
      loadError = result.status === 403 ? 'Нямаш достъп до „Празнични оферти“.' : result.message
      render()
      return
    }
    loadError = null
    adoptSnapshot(result.data)
    render()
  }

  async function loadEvents(): Promise<void> {
    eventsLoading = true
    render()
    const query = eventsFilter === 'all' ? '?limit=200' : `?limit=200&subjectType=${eventsFilter}`
    const result = await api('GET', `/events${query}`)
    if (disposed) return
    eventsLoading = false
    if (result.ok && Array.isArray(result.data.events)) events = result.data.events as PromotionEvent[]
    else if (!result.ok) showNotice(failureText(result), 'error')
    render()
  }

  async function loadPriceHistory(): Promise<void> {
    if (priceProductKey === '') { priceHistory = null; render(); return }
    const [category, ...rest] = priceProductKey.split('/')
    const productId = rest.join('/')
    if (category === undefined || !isCategory(category) || productId === '') return
    priceLoading = true
    render()
    const result = await api('GET', `/price-history?category=${encodeURIComponent(category)}&productId=${encodeURIComponent(productId)}`)
    if (disposed) return
    priceLoading = false
    if (result.ok && Array.isArray(result.data.history)) {
      priceHistory = { rows: result.data.history as PriceHistoryRow[], lowest: result.data.lowestLast30Days as LowestPriceWindow }
    } else if (!result.ok) {
      showNotice(failureText(result), 'error')
    }
    render()
  }

  async function loadCampaignPrices(id: string): Promise<void> {
    const result = await api('GET', `/discounts/${id}/prices`)
    if (disposed || editor?.kind !== 'discount' || editor.id !== id) return
    if (!result.ok) { showNotice(failureText(result), 'error'); return }
    editor.prices = {
      errors: (result.data.errors as string[]) ?? [],
      warnings: (result.data.warnings as string[]) ?? [],
      discountedCount: Number(result.data.discountedCount ?? 0),
      rows: (result.data.prices as ResolvedPriceRow[]) ?? [],
    }
    syncEditorFromDom()
    render()
  }

  async function mutate(
    method: 'POST' | 'PUT' | 'DELETE',
    path: string,
    body: Record<string, unknown> | undefined,
    okText: string | null,
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false }> {
    if (busy) return { ok: false }
    busy = true
    showNotice(null)
    const result = await api(method, path, body ?? {})
    busy = false
    if (disposed) return { ok: false }
    if (!result.ok) {
      showNotice(failureText(result), 'error')
      render()
      return { ok: false }
    }
    adoptSnapshot(result.data)
    if (okText !== null) showNotice(okText, 'ok')
    return { ok: true, data: result.data }
  }

  const kindPath = (kind: 'discount' | 'offer'): string => (kind === 'discount' ? 'discounts' : 'offers')

  async function saveEditor(): Promise<void> {
    if (editor === null) return
    syncEditorFromDom()
    const state = editor
    const built = state.kind === 'discount' ? buildDiscountPayload(state.form) : buildOfferPayload(state.form)
    if (!built.ok) { showNotice(built.message, 'error'); return }
    const path = `/${kindPath(state.kind)}${state.id === null ? '' : `/${state.id}`}`
    const outcome = await mutate(state.id === null ? 'POST' : 'PUT', path, built.payload as unknown as Record<string, unknown>, 'Запазено като чернова.')
    if (!outcome.ok) return
    const saved = outcome.data.result as { campaignId?: string; offerId?: string } | undefined
    const savedId = state.kind === 'discount' ? saved?.campaignId : saved?.offerId
    if (savedId !== undefined) state.id = savedId
    render()
    if (state.kind === 'discount' && state.id !== null) await loadCampaignPrices(state.id)
  }

  async function uploadImage(): Promise<void> {
    if (editor === null || editor.id === null) return
    const input = host.querySelector<HTMLInputElement>('[data-asp-image-file="1"]')
    const file = input?.files?.[0]
    if (file === undefined) { showNotice('Избери PNG или WebP файл.', 'error'); return }
    if (file.type !== 'image/png' && file.type !== 'image/webp') { showNotice('Само PNG или WebP.', 'error'); return }
    if (file.size > MAX_IMAGE_FILE_BYTES) { showNotice('Файлът е твърде голям (най-много 5 MB).', 'error'); return }
    const dataUrl = await new Promise<string | null>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(file)
    })
    if (dataUrl === null) { showNotice('Файлът не можа да се прочете.', 'error'); return }
    syncEditorFromDom()
    const outcome = await mutate('PUT', `/${kindPath(editor.kind)}/${editor.id}/image`, { imageDataUrl: dataUrl }, 'Изображението е качено.')
    if (outcome.ok) render()
  }

  async function removeImage(): Promise<void> {
    if (editor === null || editor.id === null) return
    syncEditorFromDom()
    const outcome = await mutate('PUT', `/${kindPath(editor.kind)}/${editor.id}/image`, { imageDataUrl: null }, 'Изображението е премахнато.')
    if (outcome.ok) render()
  }

  async function runConfirmed(action: Confirm): Promise<void> {
    const base = `/${kindPath(action.kind)}/${action.id}`
    let outcome: { ok: true; data: Record<string, unknown> } | { ok: false }
    switch (action.action) {
      case 'activate': {
        outcome = await mutate('POST', `${base}/activate`, { confirm: true }, null)
        if (outcome.ok) {
          const result = outcome.data.result as { warnings?: string[] } | undefined
          const warnings = Array.isArray(result?.warnings) ? result!.warnings! : []
          showNotice(warnings.length > 0 ? `Активирано (със ${warnings.length} предупреждения):\n• ${warnings.join('\n• ')}` : 'Активирано.', 'ok')
          if (editor !== null && editor.id === action.id) editor = null
        }
        break
      }
      case 'stop': outcome = await mutate('POST', `${base}/stop`, undefined, 'Промоцията е прекратена.'); break
      case 'unschedule': outcome = await mutate('POST', `${base}/unschedule`, undefined, 'Върната в чернова.'); break
      case 'archive': outcome = await mutate('POST', `${base}/archive`, undefined, 'Архивирано.'); break
      case 'delete': {
        outcome = await mutate('DELETE', base, undefined, 'Черновата е изтрита.')
        if (outcome.ok && editor !== null && editor.id === action.id) editor = null
        break
      }
    }
    confirm = null
    render()
  }

  async function handleAction(button: HTMLElement): Promise<void> {
    const action = button.dataset.aspAction ?? ''
    const kind = button.dataset.aspKind === 'offer' ? 'offer' : 'discount'
    const id = button.dataset.aspId ?? ''
    switch (action) {
      case 'new': {
        if (snapshot === null || !snapshot.enabled) return
        editor = kind === 'discount' ? { kind: 'discount', id: null, form: emptyDiscountForm(), prices: null } : { kind: 'offer', id: null, form: emptyOfferForm() }
        showNotice(null)
        render()
        host.querySelector<HTMLElement>('[data-asp-editor]')?.scrollIntoView?.({ block: 'nearest' })
        return
      }
      case 'edit': {
        if (kind === 'discount') {
          const campaign = findDiscount(id)
          if (campaign === undefined) return
          editor = { kind: 'discount', id, form: discountToForm(campaign), prices: null }
          render()
          await loadCampaignPrices(id)
        } else {
          const offer = findOffer(id)
          if (offer === undefined) return
          editor = { kind: 'offer', id, form: offerToForm(offer) }
          render()
        }
        return
      }
      case 'edit_frequency': {
        const offer = findOffer(id)
        if (offer === undefined) return
        frequencyEditor = { offerId: id, value: offer.frequency }
        showNotice(null)
        render()
        host.querySelector<HTMLElement>('[data-asp-editor="offer-frequency"]')?.scrollIntoView?.({ block: 'nearest' })
        return
      }
      case 'cancel-frequency': frequencyEditor = null; render(); return
      case 'save-frequency': {
        if (frequencyEditor === null) return
        const current = findOffer(frequencyEditor.offerId)
        const value = host.querySelector<HTMLSelectElement>('[data-asp-freq="1"]')?.value ?? frequencyEditor.value
        if (current === undefined || !(Object.keys(FREQUENCY_LABELS) as string[]).includes(value)) return
        if (value === current.frequency) return
        const outcome = await mutate('PUT', `/offers/${frequencyEditor.offerId}/frequency`, { frequency: value }, 'Честотата е променена и влиза в сила веднага.')
        if (outcome.ok) frequencyEditor = null
        render()
        return
      }
      case 'cancel-editor': editor = null; render(); return
      case 'save-editor': await saveEditor(); return
      case 'check-prices': {
        if (editor?.kind === 'discount' && editor.id !== null) { syncEditorFromDom(); await loadCampaignPrices(editor.id) }
        return
      }
      case 'add-product': {
        if (editor?.kind !== 'discount') return
        syncEditorFromDom()
        const value = host.querySelector<HTMLSelectElement>('[data-asp-add-product="1"]')?.value ?? ''
        const [category, ...rest] = value.split('/')
        const productId = rest.join('/')
        if (category === undefined || !isCategory(category) || productId === '') { showNotice('Избери продукт от списъка.', 'error'); return }
        editor.form.products.push({ category, productId, mode: 'percent', percent: '', fixedEuro: '' })
        render()
        return
      }
      case 'remove-product': {
        if (editor?.kind !== 'discount') return
        syncEditorFromDom()
        editor.form.products.splice(Number(button.dataset.aspIndex), 1)
        render()
        return
      }
      case 'upload-image': await uploadImage(); return
      case 'remove-image': await removeImage(); return
      case 'duplicate': {
        const outcome = await mutate('POST', `/${kindPath(kind)}/${id}/duplicate`, undefined, 'Дублирано като нова чернова.')
        if (outcome.ok) render()
        return
      }
      case 'unarchive': {
        const outcome = await mutate('POST', `/${kindPath(kind)}/${id}/unarchive`, undefined, 'Върнато от архив.')
        if (outcome.ok) render()
        return
      }
      case 'pause': {
        const outcome = await mutate('POST', `/${kindPath(kind)}/${id}/pause`, undefined, 'Офертата е на пауза.')
        if (outcome.ok) render()
        return
      }
      case 'resume': {
        const outcome = await mutate('POST', `/${kindPath(kind)}/${id}/resume`, undefined, 'Офертата продължава.')
        if (outcome.ok) render()
        return
      }
      case 'activate':
      case 'stop':
      case 'unschedule':
      case 'delete':
      case 'archive':
        confirm = { action, kind, id } as Confirm
        renderConfirm()
        return
      case 'confirm-cancel': confirm = null; renderConfirm(); return
      case 'confirm-ok': if (confirm !== null) await runConfirmed(confirm); return
      case 'preview': {
        if (snapshot === null) return
        const current = snapshot.preview
        let discountCampaignId = current.discountCampaignId
        let offerIds = current.offerIds.slice()
        if (kind === 'discount') discountCampaignId = discountCampaignId === id ? null : id
        else offerIds = offerIds.includes(id) ? offerIds.filter((offerId) => offerId !== id) : [...offerIds, id]
        const result = await api('PUT', '/preview', { discountCampaignId, offerIds })
        if (!result.ok) { showNotice(failureText(result), 'error'); return }
        if (snapshot !== null) snapshot.preview = result.data.preview as AdminSnapshot['preview']
        showNotice(null)
        render()
        return
      }
      case 'clear-preview': {
        const result = await api('DELETE', '/preview')
        if (!result.ok) { showNotice(failureText(result), 'error'); return }
        if (snapshot !== null) snapshot.preview = result.data.preview as AdminSnapshot['preview']
        render()
        return
      }
      case 'reload-events': await loadEvents(); return
    }
  }

  // ─── Събития ────────────────────────────────────────────────────────────

  const close = (): void => {
    if (disposed) return
    disposed = true
    document.removeEventListener('keydown', onKeyDown, true)
    host.remove()
    if (previouslyFocused !== null && document.contains(previouslyFocused)) previouslyFocused.focus()
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    if (confirm !== null) { confirm = null; renderConfirm(); return }
    if (frequencyEditor !== null) { frequencyEditor = null; render(); return }
    if (editor !== null) { editor = null; render(); return }
    close()
  }
  document.addEventListener('keydown', onKeyDown, true)

  host.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (target === null) return
    if (target.closest('[data-asp-close="1"]') !== null) { close(); return }
    if (target.closest('[data-asp-reload="1"]') !== null) { void loadSnapshot(); return }
    const tabButton = target.closest<HTMLElement>('[data-asp-tab]')
    if (tabButton !== null) {
      const next = tabButton.dataset.aspTab as Tab
      if (next === tab) return
      syncEditorFromDom()
      tab = next
      showNotice(null)
      render()
      if (tab === 'events') void loadEvents()
      return
    }
    const actionButton = target.closest<HTMLElement>('[data-asp-action]')
    if (actionButton !== null && !(actionButton instanceof HTMLButtonElement && actionButton.disabled)) {
      void handleAction(actionButton)
    }
  })

  host.addEventListener('change', (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (target === null) return
    if (target.matches('[data-asp-show-archived="1"]')) {
      syncEditorFromDom()
      showArchived = (target as HTMLInputElement).checked
      render()
      return
    }
    if (target.matches('[data-asp-events-filter="1"]')) {
      eventsFilter = (target as HTMLSelectElement).value as typeof eventsFilter
      void loadEvents()
      return
    }
    if (target.matches('[data-asp-price-product="1"]')) {
      priceProductKey = (target as HTMLSelectElement).value
      void loadPriceHistory()
      return
    }
    if (target.matches('[data-asp-freq="1"]') && frequencyEditor !== null) {
      const value = (target as HTMLSelectElement).value
      if (value === 'once_per_profile' || value === 'daily' || value === 'every_session' || value === 'hourly' || value === 'session_hourly') frequencyEditor.value = value
      render()
      return
    }
    // Смяна на вида правило за продукт променя полето за стойност.
    if (target.matches('[data-asp-prod-mode]')) {
      syncEditorFromDom()
      render()
    }
  })

  render()
  void loadSnapshot()
  return { close }
}


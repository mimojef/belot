// Публичните информационни страници (/rules, /strategy, /learn, /faq,
// /about, /fair-play) се зареждат с dynamic import() — всяка в отделен chunk,
// само при първо отваряне на съответния екран. Началната страница и лобито
// не ги изтеглят.
//
// renderLobbyScreen() остава синхронен: ако модулът още не е зареден, вместо
// страницата се рендерира кратък индикатор (или съобщение за грешка с
// "Опитай отново") и зареждането започва. При готовност контролерът
// прерисува — само ако потребителят все още е на същия екран (виж
// setPublicInfoPageLoadListener), затова закъснял модул никога не се
// показва върху друг екран. Зареденият модул се кешира — повторното
// отваряне е синхронно, без нова заявка.
//
// Правните страници (/terms, /privacy) НЕ са тук: текстовете им
// (publicLegalPages.ts) се ползват синхронно и от прегледа в прозореца за
// потвърждение на покупка.

export type PublicInfoPageKey = 'rules' | 'strategy' | 'learn' | 'faq' | 'about' | 'fair-play'

type PublicInfoPageRenderer = (isMobile?: boolean, light?: boolean) => string

const PUBLIC_INFO_PAGE_LOADERS: Record<PublicInfoPageKey, () => Promise<PublicInfoPageRenderer>> = {
  rules: () => import('./renderRulesPage').then((m) => m.renderRulesPage),
  strategy: () => import('./renderStrategyPage').then((m) => m.renderStrategyPage),
  learn: () => import('./renderLearnPage').then((m) => m.renderLearnPage),
  faq: () => import('./renderFaqPage').then((m) => m.renderFaqPage),
  about: () => import('./renderAboutPage').then((m) => m.renderAboutPage),
  'fair-play': () => import('./renderFairPlayPage').then((m) => m.renderFairPlayPage),
}

const loadedRenderers: Partial<Record<PublicInfoPageKey, PublicInfoPageRenderer>> = {}
const inFlightLoads: Partial<Record<PublicInfoPageKey, Promise<void>>> = {}
const loadStartedAt: Partial<Record<PublicInfoPageKey, number>> = {}
const LOADING_INDICATOR_DELAY_MS = 300
const failedLoads = new Set<PublicInfoPageKey>()
let loadListener: ((key: PublicInfoPageKey) => void) | null = null

/** Контролерът прерисува, когато модулът е зареден или зареждането е неуспешно. */
export function setPublicInfoPageLoadListener(listener: ((key: PublicInfoPageKey) => void) | null): void {
  loadListener = listener
}

function notifyLoadSettled(key: PublicInfoPageKey): void {
  try {
    loadListener?.(key)
  } catch (error) {
    console.error('[public-info-page] re-render failed', key, error)
  }
}

function startPublicInfoPageLoad(key: PublicInfoPageKey): void {
  if (loadedRenderers[key] !== undefined || inFlightLoads[key] !== undefined) return
  failedLoads.delete(key)
  loadStartedAt[key] = Date.now()
  inFlightLoads[key] = PUBLIC_INFO_PAGE_LOADERS[key]()
    .then((renderer) => {
      loadedRenderers[key] = renderer
    })
    .catch((error: unknown) => {
      failedLoads.add(key)
      console.error('[public-info-page] load failed', key, error)
    })
    .finally(() => {
      delete inFlightLoads[key]
      notifyLoadSettled(key)
    })
}

let retryHandlerInstalled = false
function ensureRetryHandlerInstalled(): void {
  if (retryHandlerInstalled || typeof document === 'undefined') return
  retryHandlerInstalled = true
  // Делегиран handler — бутоните живеят в root.innerHTML, който се пресъздава
  // при всеки render; renderLobbyScreen не трябва да знае за тях.
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null
    const retry = target?.closest<HTMLElement>('[data-public-info-page-retry]') ?? null
    if (retry !== null) {
      const key = retry.dataset.publicInfoPageRetry as PublicInfoPageKey | undefined
      if (key === undefined || !(key in PUBLIC_INFO_PAGE_LOADERS)) return
      event.preventDefault()
      startPublicInfoPageLoad(key)
      notifyLoadSettled(key)
      return
    }
    if (target?.closest('[data-public-info-page-reload="1"]')) {
      event.preventDefault()
      window.location.reload()
    }
  })
}

function renderPublicInfoPageStatus(key: PublicInfoPageKey, isMobile: boolean, light: boolean, failed: boolean): string {
  // Същите отстъпи/ширина като <article> на страниците; без <article>/<h1>,
  // за да не изглежда като заредено съдържание.
  const padding = isMobile ? '14px 12px 40px' : '28px 40px 60px'
  const text = light ? '#475467' : 'rgba(255,255,255,0.72)'
  const accent = light ? '#7950E8' : '#c9a84c'
  const buttonStyle = light
    ? 'background:#7950E8;color:#FFFFFF;border:0;border-radius:8px;'
    : 'background:rgba(201,168,76,0.14);color:#f4c95b;border:1px solid rgba(201,168,76,0.55);border-radius:8px;'
  const secondaryStyle = light
    ? 'background:#FFFFFF;color:#475467;border:1px solid #E4E7EC;border-radius:8px;'
    : 'background:transparent;color:rgba(255,255,255,0.72);border:1px solid rgba(255,255,255,0.22);border-radius:8px;'
  const wrapStyle = `padding:${padding};max-width:860px;box-sizing:border-box;min-height:40vh;`

  if (failed) {
    return `
<div data-public-info-page-status="error" data-public-info-page="${key}" role="alert" style="${wrapStyle}">
  <p style="margin:0 0 14px;color:${text};font-size:${isMobile ? '14px' : '15px'};line-height:1.6;font-weight:600;">Страницата не можа да се зареди. Проверете връзката и опитайте отново.</p>
  <div style="display:flex;flex-wrap:wrap;gap:10px;">
    <button type="button" data-public-info-page-retry="${key}" style="${buttonStyle}min-height:38px;padding:0 16px;font-family:inherit;font-size:14px;font-weight:700;cursor:pointer;">Опитай отново</button>
    <button type="button" data-public-info-page-reload="1" style="${secondaryStyle}min-height:38px;padding:0 16px;font-family:inherit;font-size:14px;font-weight:700;cursor:pointer;">Презареди страницата</button>
  </div>
</div>`
  }

  // Индикаторът се появява едва след ~300 ms — при бързо зареждане не мига.
  // Лобито се пререндерира често (root.innerHTML), а това рестартира CSS
  // анимацията — затова след прага индикаторът се рендерира директно видим
  // (само две състояния -> HTML-ът се сменя най-много веднъж).
  const startedAt = loadStartedAt[key]
  const visibleNow = startedAt !== undefined && Date.now() - startedAt >= LOADING_INDICATOR_DELAY_MS
  const reveal = visibleNow
    ? 'opacity:1;'
    : `opacity:0;animation:public-info-page-status-in 0.2s ease ${LOADING_INDICATOR_DELAY_MS}ms forwards;`
  return `
<div data-public-info-page-status="loading" data-public-info-page="${key}" role="status" aria-live="polite" style="${wrapStyle}">
  <style>@keyframes public-info-page-status-in{from{opacity:0}to{opacity:1}}</style>
  <div style="display:flex;align-items:center;gap:10px;color:${text};font-size:${isMobile ? '14px' : '15px'};font-weight:600;${reveal}">
    <span aria-hidden="true" style="width:8px;height:8px;border-radius:50%;background:${accent};"></span>
    Зареждане…
  </div>
</div>`
}

/**
 * Синхронно: заредената страница (ако модулът е в кеша) или индикатор/грешка
 * — в последния случай зареждането започва (веднъж, без дублиране).
 */
export function renderPublicInfoPage(key: PublicInfoPageKey, isMobile = false, light = false): string {
  const renderer = loadedRenderers[key]
  if (renderer !== undefined) return renderer(isMobile, light)
  ensureRetryHandlerInstalled()
  const failed = failedLoads.has(key) && inFlightLoads[key] === undefined
  if (!failed) startPublicInfoPageLoad(key)
  return renderPublicInfoPageStatus(key, isMobile, light, failed)
}

// Браузърните зависимости на диагностиката за лаг (виж belotLagDiagnostics.ts).
import { LAG_TAP, type BelotLagDeps } from './belotLagDiagnostics'

const BASE_PATH = '/api/belot-lag'
const LONG_TASK_MIN_MS = 250
// Прозорци върху масата (анонси, „Долу картите“, поемане от бот, модални диалози).
const TAP_DIALOG_SELECTOR = '[data-declaration-prompt-root], [data-sweep-offer-prompt-root], [data-bot-takeover-overlay], [role="dialog"], [aria-modal="true"]'
const TAP_HAND_CARD_SELECTOR = '[data-playing-bottom-hand-host] [data-card-id]'

type TapTarget = { closest?: (selector: string) => { classList?: { contains: (name: string) => boolean }; hasAttribute?: (name: string) => boolean } | null }

/**
 * Категория на докосването само по атрибутите на целта (без координати и без
 * съдържание на картите): разрешена/неразрешена карта, прозорец или друго.
 */
export function classifyBelotTapTarget(target: unknown): number {
  const el = target as TapTarget | null
  if (!el || typeof el.closest !== 'function') return LAG_TAP.other
  if (el.closest(TAP_DIALOG_SELECTOR)) return LAG_TAP.dialog
  const card = el.closest(TAP_HAND_CARD_SELECTOR)
  if (!card) return LAG_TAP.other
  return card.classList?.contains('play-hand-card--active') && !card.hasAttribute?.('disabled') ? LAG_TAP.ok : LAG_TAP.bad
}

export function createBelotLagBrowserDeps(input: {
  build: string
  apiBaseUrl: () => string
  isConnected: () => boolean
  getBufferedAmount: () => number
}): BelotLagDeps {
  /** HTTP статус; -1 — изтекъл timeout; хвърля при мрежова грешка. */
  async function request(path: string, init: RequestInit, timeoutMs: number): Promise<number> {
    const abort = new AbortController()
    const timer = window.setTimeout(() => abort.abort(), timeoutMs)
    try {
      // Без cookies: отчетът се удостоверява с proof-а на текущата WS връзка.
      const response = await fetch(`${input.apiBaseUrl()}${path}`, { ...init, cache: 'no-store', credentials: 'omit', signal: abort.signal })
      return response.status
    } catch (error) {
      if (abort.signal.aborted) return -1
      throw error
    } finally {
      window.clearTimeout(timer)
    }
  }

  return {
    now: () => performance.now(),
    build: input.build,
    isHidden: () => document.visibilityState === 'hidden',
    isConnected: input.isConnected,
    getBufferedAmount: input.getBufferedAmount,
    getInputDelayMs: () => {
      const stamp = window.event?.timeStamp
      return typeof stamp === 'number' && stamp > 0 ? Math.max(0, performance.now() - stamp) : 0
    },
    setTimeout: (callback, ms) => window.setTimeout(callback, ms),
    clearTimeout: (id) => window.clearTimeout(id),
    requestFrame: (callback) => {
      window.requestAnimationFrame(callback)
    },
    random: () => Math.random(),
    probe: async (timeoutMs) => {
      try {
        return (await request(`${BASE_PATH}/probe`, { method: 'GET' }, timeoutMs)) === -1 ? 'timeout' : true
      } catch {
        return 'failed'
      }
    },
    post: async (report, auth, timeoutMs) => {
      try {
        const status = await request(`${BASE_PATH}/report`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...auth, report }),
        }, timeoutMs)
        return Math.max(0, status)
      } catch {
        return 0
      }
    },
    attachListeners: (handlers) => {
      const onVisibility = (): void => handlers.onVisibility(document.visibilityState === 'hidden')
      const onPointerDown = (event: Event): void => handlers.onPointerDown(classifyBelotTapTarget(event.target))
      window.addEventListener('online', handlers.onOnline)
      window.addEventListener('offline', handlers.onOffline)
      document.addEventListener('visibilitychange', onVisibility)
      document.addEventListener('pointerdown', onPointerDown, { passive: true, capture: true })
      let observer: PerformanceObserver | null = null
      try {
        if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
          observer = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              if (entry.duration >= LONG_TASK_MIN_MS) handlers.onLongTask(entry.duration, entry.startTime + entry.duration)
            }
          })
          observer.observe({ type: 'longtask' })
        }
      } catch {
        observer = null
      }
      return () => {
        window.removeEventListener('online', handlers.onOnline)
        window.removeEventListener('offline', handlers.onOffline)
        document.removeEventListener('visibilitychange', onVisibility)
        document.removeEventListener('pointerdown', onPointerDown, { capture: true })
        observer?.disconnect()
      }
    },
  }
}

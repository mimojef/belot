// Браузърните зависимости на диагностиката за лаг (виж belotLagDiagnostics.ts).
import type { BelotLagDeps } from './belotLagDiagnostics'

const BASE_PATH = '/api/belot-lag'
const LONG_TASK_MIN_MS = 250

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
      window.addEventListener('online', handlers.onOnline)
      window.addEventListener('offline', handlers.onOffline)
      document.addEventListener('visibilitychange', onVisibility)
      document.addEventListener('pointerdown', handlers.onPointerDown, { passive: true, capture: true })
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
        document.removeEventListener('pointerdown', handlers.onPointerDown, { capture: true })
        observer?.disconnect()
      }
    },
  }
}

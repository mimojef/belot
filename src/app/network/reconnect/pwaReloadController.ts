// PWA безопасност (net-recovery S2В; флаг `pwaSafe`, клас B — моментален, по подразбиране ИЗКЛЮЧЕН).
//
// Две причини за презареждане на ТЕКУЩАТА страница минават през ReloadGate (виж reloadPolicy.ts за правилата):
//   • `pwa_update`   — новият Service Worker пое контрола (`controlling` на vite-plugin-pwa → `onNeedReload`);
//   • `chunk_failure` — недостъпен JS chunk (`vite:preloadError`): страницата е на остарял build.
//
// Този модул е чист (без DOM, без таймери, без импорти от игри): решава КОГА да се поиска reload и помни, че е нужен,
// докато страницата не бъде презаредена. Самото решение („сега“ / „по-късно“ / „не“) е на политиката на ReloadGate.
//
//   Флагът ИЗКЛЮЧЕН → `onControllerChanged()` вика `legacyReload()` (досегашното `window.location.reload()`), а
//   `onChunkFailure()` не прави нищо (досега няма такъв handler) — поведението е точно сегашното.
//
// Защо „помни, че е нужен“: ReloadGate държи САМО ЕДНО отложено решение (последното печели). Ако между `controlling` и чистия
// момент друго решение (напр. reload заради прекъсване на лобито) измести отложеното, `onSafeMomentHint()` го подава наново при
// следващо събитие (скрита/показана страница, край на игра, възстановена връзка) — без таймер и без постоянно запитване.

import type { OfflineReloadVia } from '../socketReconnectPolicy'
import type { ReloadOutcome } from './reloadGate'

export type PwaReloadVia = Extract<OfflineReloadVia, 'pwa_update' | 'chunk_failure'>

/** Не повече от едно искане за `chunk_failure` на толкова ms — рояк грешки от един неуспешен chunk не е нов повод. */
export const PWA_CHUNK_REQUEST_COOLDOWN_MS = 30_000
/** След `suppressed` (loop guard) подсказките не търсят наново толкова ms — политиката ще каже същото. */
export const PWA_SUPPRESSED_RETRY_MS = 60_000

export type PwaReloadControllerDeps = {
  /** Флагът `pwaSafe` (клас B — чете се при всяко събитие). */
  isEnabled: () => boolean
  /** Досегашното поведение при изключен флаг (`window.location.reload()`). */
  legacyReload: () => void
  /** Заявка към ReloadGate (main.ts: отчита и вдигането на „насрочен reload“). */
  request: (via: PwaReloadVia) => ReloadOutcome
  /** Има ли вече отложено или насрочено решение на гейта (не се подава второ). */
  isGateBusy: () => boolean
  /** `navigator.onLine !== false`. Офлайн неуспехът на chunk не доказва остарял build и reload води до /offline.html. */
  isOnline: () => boolean
  isPageUnloading: () => boolean
  now: () => number
  /** Новият Service Worker вече контролира: чакащият `updateSW` е безсмислен (спира watchdog/повторните опити). */
  onUpdateApplied?: () => void
  /** Диагностика (без лични данни). */
  log?: (event: string, via: PwaReloadVia | null) => void
}

export type PwaReloadController = {
  /** vite-plugin-pwa `onNeedReload`: контролиращият Service Worker се смени (собствено или от друг таб). */
  onControllerChanged: () => void
  /** `vite:preloadError`. */
  onChunkFailure: () => void
  /** Безопасен момент би могъл да е настъпил (скрита/показана страница, край на игра, възстановена връзка). */
  onSafeMomentHint: () => void
  /** За `isReasonCurrent` на гейта: още ли е нужен reload по тази причина. */
  isReasonCurrent: (via: PwaReloadVia) => boolean
  /** Нужен ли е reload (поне една от двете причини е настъпила и страницата още не е презаредена). */
  isReloadNeeded: () => boolean
}

export function createPwaReloadController(deps: PwaReloadControllerDeps): PwaReloadController {
  let updateReloadNeeded = false
  let chunkReloadNeeded = false
  let lastChunkRequestAt: number | null = null
  let suppressedAt: number | null = null

  function log(event: string, via: PwaReloadVia | null): void {
    try {
      deps.log?.(event, via)
    } catch {
      // Диагностиката никога не пречи.
    }
  }

  function enabled(): boolean {
    try {
      return deps.isEnabled()
    } catch {
      return false
    }
  }

  /** Една причина е достатъчна: при двете заедно reload-ът на `pwa_update` (без отделния лимит на chunk) решава и двете. */
  function pickVia(): PwaReloadVia | null {
    if (updateReloadNeeded) return 'pwa_update'
    if (chunkReloadNeeded) return 'chunk_failure'
    return null
  }

  function ask(via: PwaReloadVia): void {
    if (deps.isPageUnloading()) return
    const outcome = deps.request(via)
    log(outcome, via)
    suppressedAt = outcome === 'suppressed' ? deps.now() : null
  }

  return {
    onControllerChanged() {
      if (!enabled()) {
        deps.legacyReload()
        return
      }
      updateReloadNeeded = true
      try {
        deps.onUpdateApplied?.()
      } catch {
        // без значение
      }
      // Вече има отложено/насрочено решение: НЕ се подава второ (двойните reload-и идват оттук — `controlling` слушателите
      // на vite-plugin-pwa се трупат при всяко `waiting`), нито се измества отложеното на гейта.
      if (deps.isGateBusy()) {
        log('already_pending', 'pwa_update')
        return
      }
      ask('pwa_update')
    },

    onChunkFailure() {
      if (!enabled()) return
      if (!deps.isOnline()) {
        log('offline_ignored', 'chunk_failure')
        return
      }
      const current = deps.now()
      if (lastChunkRequestAt !== null && current - lastChunkRequestAt < PWA_CHUNK_REQUEST_COOLDOWN_MS) return
      lastChunkRequestAt = current
      chunkReloadNeeded = true
      if (deps.isGateBusy()) {
        log('already_pending', 'chunk_failure')
        return
      }
      const via = pickVia()
      if (via !== null) ask(via)
    },

    onSafeMomentHint() {
      if (!enabled()) return
      const via = pickVia()
      if (via === null) return
      if (deps.isGateBusy() || deps.isPageUnloading()) return
      if (suppressedAt !== null && deps.now() - suppressedAt < PWA_SUPPRESSED_RETRY_MS) return
      ask(via)
    },

    isReasonCurrent(via) {
      if (deps.isPageUnloading()) return false
      if (via === 'pwa_update') return updateReloadNeeded
      return chunkReloadNeeded && deps.isOnline()
    },

    isReloadNeeded: () => updateReloadNeeded || chunkReloadNeeded,
  }
}

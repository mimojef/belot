import { registerSW } from 'virtual:pwa-register'
import { CURRENT_BUILD_ID } from './buildId'
import { IS_NATIVE_APP } from './platform/runtimeConfig'

export { CURRENT_BUILD_ID }

export type PwaUpdateCallback = () => void | Promise<void>

let swRegistration: ServiceWorkerRegistration | null = null
let lastRegistrationUpdateCheckAt = 0

const REGISTRATION_UPDATE_CHECK_THROTTLE_MS = 45_000

export type PwaInitOptions = {
  /**
   * S2В: новият Service Worker пое контрола над страницата (`controlling` на vite-plugin-pwa) — собствено прилагане ИЛИ друг таб
   * е приложил update-а. Подава се на `onNeedReload`; обработващият решава дали и кога да презареди (main.ts → ReloadGate).
   * Без този обратен извик библиотеката сама вика `window.location.reload()` във ВСЕКИ таб, получил `waiting` (D10).
   * Вика се и по-често от веднъж за една смяна: библиотеката добавя нов слушател при всяко `waiting` — обработващият е идемпотентен.
   */
  onControllerChanged?: () => void
}

export function initPwa(onUpdateAvailable: (applyFn: PwaUpdateCallback) => void, options: PwaInitOptions = {}): void {
  // Native (Capacitor) билд: ресурсите са пакетирани в приложението — няма Service Worker, precache, нито PWA update
  // поток (обновяването минава през магазина). swRegistration остава null → requestPwaUpdateCheck() е no-op.
  if (IS_NATIVE_APP) return

  const onControllerChanged = options.onControllerChanged
  const updateSW = registerSW({
    ...(onControllerChanged === undefined ? {} : { onNeedReload: onControllerChanged }),
    onRegisteredSW(_swScriptUrl, registration) {
      swRegistration = registration ?? null
    },
    onNeedRefresh() {
      onUpdateAvailable(async () => {
        await clearRuntimeNavigationCache()
        // await-ваме, за да могат евентуални rejection-и да стигнат до
        // coordinator-a try/catch, вместо да станат unhandled rejection.
        // updateSW(true) само изпраща SKIP_WAITING и НЕ чака
        // controllerchange/reload — виж pwaUpdateCoordinator.ts за пълния
        // watchdog/retry lifecycle.
        await updateSW(true)
      })
    },
    onOfflineReady() {
      // service worker кеширал всичко — не показваме нищо
    },
  })
}

async function clearRuntimeNavigationCache(): Promise<void> {
  if (!('caches' in window)) {
    return
  }

  await caches.delete('navigation-cache')
}

/**
 * Explicit проверка за нова версия (визуален update check, без apply/reload).
 * Throttled — многократни бързи извиквания (напр. visibilitychange +
 * pageshow в бърза последователност) не пращат повече от една мрежова
 * заявка на REGISTRATION_UPDATE_CHECK_THROTTLE_MS.
 */
export function requestPwaUpdateCheck(): void {
  if (swRegistration === null) return

  const now = Date.now()
  if (now - lastRegistrationUpdateCheckAt < REGISTRATION_UPDATE_CHECK_THROTTLE_MS) return
  lastRegistrationUpdateCheckAt = now

  swRegistration.update().catch((error: unknown) => {
    console.warn('[pwa] registration.update() failed', error)
  })
}

export function isRunningAsStandalone(): boolean {
  // Инсталираното native приложение е по дефиниция „standalone“ — без уеб лендинг прегледа при стартиране.
  if (IS_NATIVE_APP) return true
  return window.matchMedia('(display-mode: standalone)').matches
    || ('standalone' in window.navigator && (window.navigator as { standalone?: boolean }).standalone === true)
}

let deferredInstallPrompt: Event | null = null

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault()
  deferredInstallPrompt = e
})

export function canInstallPwa(): boolean {
  return deferredInstallPrompt !== null
}

export async function triggerPwaInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (!deferredInstallPrompt) return 'unavailable'

  const prompt = deferredInstallPrompt as Event & {
    prompt: () => Promise<void>
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
  }

  deferredInstallPrompt = null
  await prompt.prompt()
  const { outcome } = await prompt.userChoice
  return outcome
}

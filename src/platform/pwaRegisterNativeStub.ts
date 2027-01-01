// Заместител на `virtual:pwa-register` за native билда (Етап 1А).
//
// vite-plugin-pwa не участва в `--mode native` (няма Service Worker в
// Capacitor WebView — ресурсите са пакетирани локално), затова виртуалният
// модул не съществува. pwa.ts така или иначе не вика registerSW в native
// (виж initPwa), но статичният import трябва да се разреши при build.

export type RegisterSWOptions = Record<string, unknown>

export function registerSW(_options?: RegisterSWOptions): (reloadPage?: boolean) => Promise<void> {
  return async () => {}
}

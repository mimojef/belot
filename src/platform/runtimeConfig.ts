// Платформен конфигурационен слой (Етап 1А — Capacitor прототип).
//
// ЕДИНСТВЕНОТО място, което знае дали клиентът работи като native приложение
// (Capacitor WebView) и към кой сървър трябва да говори. Решението е на
// BUILD време (Vite `define`, виж vite.config.ts), не на runtime:
//   * уеб билдът получава `__PIKA_NATIVE__ = false` → всички native клонове
//     се изрязват от минификатора и поведението е точно досегашното;
//   * `vite build --mode native` получава `true` + абсолютния адрес на
//     сървъра (PIKA_NATIVE_SERVER_ORIGIN), защото в WebView страницата се
//     сервира от `https://<hostname>` на самото приложение и относителните
//     /api, /ws, /uploads пътища НЕ сочат към game сървъра.
//
// Константите се четат през `typeof`, както в buildId.ts — безопасно е и извън
// Vite (tsx проверките), където глобалите не са дефинирани.

declare const __PIKA_NATIVE__: boolean | undefined
declare const __PIKA_NATIVE_SERVER_ORIGIN__: string | undefined

export const IS_NATIVE_APP: boolean = typeof __PIKA_NATIVE__ === 'boolean' ? __PIKA_NATIVE__ : false

const NATIVE_SERVER_ORIGIN: string | null =
  IS_NATIVE_APP && typeof __PIKA_NATIVE_SERVER_ORIGIN__ === 'string' && __PIKA_NATIVE_SERVER_ORIGIN__.length > 0
    ? __PIKA_NATIVE_SERVER_ORIGIN__
    : null

/**
 * Абсолютният HTTP(S) origin на game сървъра за native билд (без път, без
 * завършващ "/"), иначе null → уеб логиката остава непроменена.
 */
export function getNativeServerOrigin(): string | null {
  return NATIVE_SERVER_ORIGIN
}

/** WebSocket адресът на game сървъра за native билд (wss://host/ws), иначе null. */
export function getNativeServerWebSocketUrl(): string | null {
  return NATIVE_SERVER_ORIGIN === null ? null : deriveWebSocketUrl(NATIVE_SERVER_ORIGIN)
}

/** Чисто преобразуване origin → WS адрес (https → wss, http → ws); експортирано за проверките. */
export function deriveWebSocketUrl(serverOrigin: string): string {
  const url = new URL(serverOrigin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = '/ws'
  url.search = ''
  url.hash = ''
  return url.toString()
}

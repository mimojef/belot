// Защита „без реални плащания“ за тестовия native билд (Етап 1А).
//
// Магазините не допускат Stripe за дигитални стоки, а в прототипа не бива да
// се създава нито една реална платежна сесия. Всички пътища, които започват
// плащане (монети, VIP, оферти, пакети, „продължи покупка“, персонализация),
// са POST към маршрут, чийто последен сегмент завършва на `checkout`
// (/api/shop/checkout, /api/vip/checkout, /api/shop/offer-checkout,
// /api/shop/bundle-checkout, /api/shop/purchases/:id/resume-checkout,
// /api/profile-customization/checkout).
//
// Вместо да се пипат 6 места в UI кода, native билдът поставя един обвивен
// `fetch`, който отказва такива заявки ЛОКАЛНО (заявката не напуска
// устройството → на сървъра не се създава pending покупка). Отговорът има
// формата, който извикващите вече обработват (`{ ok:false, message }`), така
// че потребителят вижда нормално съобщение. В уеб билда този модул не се
// използва (IS_NATIVE_APP е константа false → кодът се изрязва).

export const NATIVE_PAYMENTS_DISABLED_CODE = 'native_payments_disabled'
export const NATIVE_PAYMENTS_DISABLED_MESSAGE = 'Плащанията не са налични в тестовата мобилна версия.'

/** Последният сегмент на пътя е `checkout` или завършва на `-checkout`. */
export function isPaymentInitiationPath(pathname: string): boolean {
  const segments = pathname.split('/').filter((segment) => segment.length > 0)
  const last = segments.length > 0 ? segments[segments.length - 1]!.toLowerCase() : ''
  return last === 'checkout' || last.endsWith('-checkout')
}

function resolvePathname(input: RequestInfo | URL, baseHref: string): string | null {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return new URL(raw, baseHref).pathname
  } catch {
    return null
  }
}

function resolveMethod(input: RequestInfo | URL, init: RequestInit | undefined): string {
  const fromInit = init?.method
  if (typeof fromInit === 'string') return fromInit.toUpperCase()
  if (typeof Request !== 'undefined' && input instanceof Request) return input.method.toUpperCase()
  return 'GET'
}

/** Чист помощник за проверките: true, ако заявката трябва да бъде отказана. */
export function shouldBlockPaymentRequest(input: RequestInfo | URL, init: RequestInit | undefined, baseHref: string): boolean {
  if (resolveMethod(input, init) !== 'POST') return false
  const pathname = resolvePathname(input, baseHref)
  return pathname !== null && isPaymentInitiationPath(pathname)
}

export function createNativePaymentsGuardedFetch(baseFetch: typeof fetch, baseHref: string): typeof fetch {
  return function guardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (shouldBlockPaymentRequest(input, init, baseHref)) {
      console.warn('[native] payment request blocked (test build)')
      return Promise.resolve(new Response(
        JSON.stringify({ ok: false, code: NATIVE_PAYMENTS_DISABLED_CODE, message: NATIVE_PAYMENTS_DISABLED_MESSAGE }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ))
    }
    return baseFetch(input, init)
  }
}

export function installNativePaymentsGuard(target: { fetch: typeof fetch; location: { href: string } }): void {
  target.fetch = createNativePaymentsGuardedFetch(target.fetch.bind(target), target.location.href)
}

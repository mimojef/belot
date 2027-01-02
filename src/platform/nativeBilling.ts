// Native Google Play Billing (Етап 2) — клиентски facade + ОБЩА ТОЧКА за native checkout.
//
// • Уеб билдът не ползва този модул за плащания (Stripe checkout е непроменен): стартерите в main.ts го викат само при
//   IS_NATIVE_APP, а константата се изрязва от минификатора в уеб билда.
// • Capacitor НЕ се импортира (проверка в checkNativePlatform C5): мостът е глобалният `window.Capacitor.nativePromise`,
//   инжектиран от native-bridge.js. Плъгинът `PikaBilling` е локален Java код (mobile/android/.../PikaBillingPlugin.java).
// • Клиентът НЕ е авторитетен: нищо не се начислява от него. Потокът е prepare (сървърът създава „pending“ запис) →
//   native покупка → verify (сървърът пита Google Play Developer API и начислява) — виж server/src/playBilling/.
// • purchase token никога не се логва и не се пази на клиента; при прекъсване покупката се довършва от recover().

const PLUGIN = 'PikaBilling'

export type NativeBridge = {
  nativePromise: (pluginName: string, methodName: string, options?: Record<string, unknown>) => Promise<unknown>
}

export type NativePurchaseKind = 'coin' | 'vip' | 'bundle'

export type PlayProductDetails = {
  productId: string
  title: string
  formattedPrice: string | null
  priceAmountMicros: number | null
  priceCurrencyCode: string | null
}

export type NativePurchase = {
  productIds: string[]
  purchaseToken: string
  orderId: string | null
  purchaseState: 'purchased' | 'pending'
}

export type LaunchPurchaseResult =
  | { status: 'purchased' | 'pending'; purchase: NativePurchase }
  | { status: 'canceled' | 'already_owned' | 'error'; code: string }

export type NativeCheckoutInput = { kind: NativePurchaseKind; packageId: string }

export type NativeCheckoutOutcome =
  | {
      ok: true
      status: 'credited' | 'already_credited' | 'pending'
      kind: NativePurchaseKind
      playPurchaseId: string
      productId: string
      yellowCoinsAmount: number
      vipDays: number
      message: string
    }
  | { ok: false; code: string; message: string; canceled: boolean }

export type NativeRecoverSummary = { credited: number; alreadyCredited: number; pending: number; failed: number }

export type NativeBillingDeps = {
  bridge: NativeBridge | null
  fetchImpl: typeof fetch
  /** Абсолютният адрес на game сървъра (getApiBaseUrl()). */
  apiBase: string
}

const MESSAGES = {
  unavailable: 'Google Play Billing не е наличен на това устройство.',
  network: 'Няма връзка със сървъра. Опитай отново.',
  canceled: 'Покупката е отказана.',
  itemUnavailable: 'Този продукт не е наличен в Google Play в момента.',
  launchError: 'Плащането не можа да бъде стартирано. Опитай отново.',
  verifyRetry: 'Плащането е прието, но още не е потвърдено. Ще опитаме автоматично.',
  pending: 'Плащането очаква потвърждение от Google Play. Ще бъде начислено автоматично.',
  credited: 'Покупката е начислена.',
  processing: 'Предишна покупка още се обработва. Опитай след малко.',
  gift: 'Подаряването не е налично в мобилната версия.',
} as const

export const NATIVE_GIFT_UNAVAILABLE_MESSAGE = MESSAGES.gift

/** Глобалният Capacitor мост, ако е наличен (само в native WebView). */
export function getNativeBridge(win: unknown = typeof window === 'undefined' ? undefined : window): NativeBridge | null {
  const cap = (win as { Capacitor?: { nativePromise?: unknown } } | undefined)?.Capacitor
  return cap !== undefined && typeof cap.nativePromise === 'function' ? (cap as NativeBridge) : null
}

type BridgeError = { code: string; message: string }

function toBridgeError(error: unknown): BridgeError {
  const record = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {}
  return {
    code: typeof record.code === 'string' && record.code !== '' ? record.code : 'error',
    message: typeof record.message === 'string' ? record.message : 'native error',
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePurchase(raw: unknown): NativePurchase | null {
  if (!isRecord(raw) || typeof raw.purchaseToken !== 'string' || raw.purchaseToken === '') return null
  const productIds = Array.isArray(raw.productIds) ? raw.productIds.filter((id): id is string => typeof id === 'string') : []
  if (productIds.length === 0) return null
  return {
    productIds,
    purchaseToken: raw.purchaseToken,
    orderId: typeof raw.orderId === 'string' ? raw.orderId : null,
    purchaseState: raw.purchaseState === 'pending' ? 'pending' : 'purchased',
  }
}

export function createNativeBilling(deps: NativeBillingDeps) {
  async function callNative(method: string, options: Record<string, unknown> = {}): Promise<{ ok: true; value: unknown } | ({ ok: false } & BridgeError)> {
    if (deps.bridge === null) return { ok: false, code: 'bridge_unavailable', message: MESSAGES.unavailable }
    try {
      return { ok: true, value: await deps.bridge.nativePromise(PLUGIN, method, options) }
    } catch (error) {
      return { ok: false, ...toBridgeError(error) }
    }
  }

  async function postJson(path: string, body: Record<string, unknown>): Promise<{ status: number; data: Record<string, unknown> }> {
    try {
      const response = await deps.fetchImpl(`${deps.apiBase}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(body),
      })
      const data: unknown = await response.json().catch(() => ({}))
      return { status: response.status, data: isRecord(data) ? data : {} }
    } catch {
      return { status: 0, data: {} }
    }
  }

  // ── четирите минимални native метода ──

  async function isReady(): Promise<boolean> {
    const result = await callNative('isReady')
    return result.ok && isRecord(result.value) && result.value.ready === true
  }

  async function queryProductDetails(productIds: string[]): Promise<{ products: PlayProductDetails[]; unfetched: string[] } | null> {
    const result = await callNative('queryProductDetails', { productIds })
    if (!result.ok || !isRecord(result.value)) return null
    const products = (Array.isArray(result.value.products) ? result.value.products : [])
      .filter(isRecord)
      .map((p): PlayProductDetails => ({
        productId: String(p.productId ?? ''),
        title: String(p.title ?? ''),
        formattedPrice: typeof p.formattedPrice === 'string' ? p.formattedPrice : null,
        priceAmountMicros: typeof p.priceAmountMicros === 'number' ? p.priceAmountMicros : null,
        priceCurrencyCode: typeof p.priceCurrencyCode === 'string' ? p.priceCurrencyCode : null,
      }))
    const unfetched = (Array.isArray(result.value.unfetched) ? result.value.unfetched : []).filter((id): id is string => typeof id === 'string')
    return { products, unfetched }
  }

  async function launchPurchase(input: { productId: string; obfuscatedAccountId: string; obfuscatedProfileId: string }): Promise<LaunchPurchaseResult> {
    const result = await callNative('launchPurchase', input)
    if (!result.ok) return { status: result.code === 'user_canceled' ? 'canceled' : 'error', code: result.code }
    const value = isRecord(result.value) ? result.value : {}
    const status = value.status
    if (status === 'purchased' || status === 'pending') {
      const purchase = parsePurchase(value.purchase)
      return purchase === null ? { status: 'error', code: 'invalid_purchase' } : { status, purchase }
    }
    if (status === 'canceled' || status === 'already_owned') return { status, code: String(value.code ?? status) }
    return { status: 'error', code: String(value.code ?? 'error') }
  }

  async function queryUnconsumed(): Promise<NativePurchase[]> {
    const result = await callNative('queryUnconsumed')
    if (!result.ok || !isRecord(result.value) || !Array.isArray(result.value.purchases)) return []
    return result.value.purchases.map(parsePurchase).filter((p): p is NativePurchase => p !== null)
  }

  // ── покупка ──

  function outcomeFromVerify(kind: NativePurchaseKind, data: Record<string, unknown>): NativeCheckoutOutcome {
    const status = data.status === 'pending' || data.status === 'already_credited' ? data.status : 'credited'
    return {
      ok: true,
      status,
      kind,
      playPurchaseId: String(data.playPurchaseId ?? ''),
      productId: String(data.productId ?? ''),
      yellowCoinsAmount: typeof data.yellowCoinsAmount === 'number' ? data.yellowCoinsAmount : 0,
      vipDays: typeof data.vipDays === 'number' ? data.vipDays : 0,
      message: status === 'pending' ? MESSAGES.pending : MESSAGES.credited,
    }
  }

  async function verify(kind: NativePurchaseKind, productId: string, purchase: NativePurchase, playPurchaseId: string | null): Promise<NativeCheckoutOutcome> {
    const response = await postJson('/api/play/verify', {
      productId,
      purchaseToken: purchase.purchaseToken,
      ...(playPurchaseId === null ? {} : { playPurchaseId }),
    })
    if (response.status === 200 && response.data.ok === true) return outcomeFromVerify(kind, response.data)
    const retryable = response.status === 0 || response.data.retryable === true
    return {
      ok: false,
      code: retryable ? 'verify_retry' : String(response.data.code ?? 'verify_failed'),
      message: retryable ? MESSAGES.verifyRetry : typeof response.data.message === 'string' ? response.data.message : MESSAGES.launchError,
      canceled: false,
    }
  }

  /** Общата точка за native checkout: prepare → детайли → native покупка → verify. */
  async function checkout(input: NativeCheckoutInput): Promise<NativeCheckoutOutcome> {
    if (!(await isReady())) return { ok: false, code: 'billing_unavailable', message: MESSAGES.unavailable, canceled: false }

    const prepared = await postJson('/api/play/prepare', { kind: input.kind, packageId: input.packageId })
    if (prepared.status === 0) return { ok: false, code: 'network', message: MESSAGES.network, canceled: false }
    if (prepared.status !== 200 || prepared.data.ok !== true) {
      return {
        ok: false,
        code: String(prepared.data.code ?? 'prepare_failed'),
        message: typeof prepared.data.message === 'string' ? prepared.data.message : MESSAGES.launchError,
        canceled: false,
      }
    }
    const productId = String(prepared.data.productId ?? '')
    const playPurchaseId = String(prepared.data.playPurchaseId ?? '')
    const obfuscatedAccountId = String(prepared.data.obfuscatedAccountId ?? '')
    const obfuscatedProfileId = String(prepared.data.obfuscatedProfileId ?? '')
    if (productId === '' || obfuscatedAccountId === '' || obfuscatedProfileId === '') {
      return { ok: false, code: 'prepare_invalid', message: MESSAGES.launchError, canceled: false }
    }

    const details = await queryProductDetails([productId])
    if (details === null || !details.products.some((p) => p.productId === productId)) {
      return { ok: false, code: 'item_unavailable', message: MESSAGES.itemUnavailable, canceled: false }
    }

    const launched = await launchPurchase({ productId, obfuscatedAccountId, obfuscatedProfileId })
    if (launched.status === 'canceled') return { ok: false, code: 'canceled', message: MESSAGES.canceled, canceled: true }
    if (launched.status === 'already_owned') {
      // Предишна покупка на същия продукт още не е консумирана → довършваме я, вместо да започваме нова.
      await recover()
      return { ok: false, code: 'already_owned', message: MESSAGES.processing, canceled: false }
    }
    if (!('purchase' in launched)) return { ok: false, code: launched.code, message: MESSAGES.launchError, canceled: false }
    return verify(input.kind, productId, launched.purchase, playPurchaseId)
  }

  /** Довършва прекъснати покупки: всичко непотребено в Google Play се праща за потвърждение (сървърът решава). */
  async function recover(): Promise<NativeRecoverSummary> {
    const summary: NativeRecoverSummary = { credited: 0, alreadyCredited: 0, pending: 0, failed: 0 }
    const purchases = await queryUnconsumed()
    for (let index = 0; index < purchases.length; index += 20) {
      const batch = purchases.slice(index, index + 20).map((purchase) => ({ productId: purchase.productIds[0] ?? '', purchaseToken: purchase.purchaseToken }))
      const response = await postJson('/api/play/recover', { purchases: batch })
      const results = response.status === 200 && Array.isArray(response.data.results) ? response.data.results.filter(isRecord) : []
      if (results.length === 0) { summary.failed += batch.length; continue }
      for (const result of results) {
        if (result.ok !== true) summary.failed++
        else if (result.status === 'pending') summary.pending++
        else if (result.status === 'already_credited') summary.alreadyCredited++
        else summary.credited++
      }
    }
    return summary
  }

  return { isReady, queryProductDetails, launchPurchase, queryUnconsumed, checkout, recover }
}

export type NativeBilling = ReturnType<typeof createNativeBilling>

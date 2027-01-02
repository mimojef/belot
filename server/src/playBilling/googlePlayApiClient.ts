// Клиент към Google Play Developer API (androidpublisher v3) — само необходимото за Play Billing v1:
//   • purchases.productsv2.getproductpurchasev2  — проверка на покупка по purchase token;
//   • purchases.products.consume                — консумиране (включва acknowledge) след начисляване;
//   • purchases.voidedpurchases.list            — върнати/анулирани покупки (refund, chargeback).
//
// Без външни зависимости: OAuth2 JWT bearer (RS256) с node:crypto. Service-account файлът се чете ЛЕНИВО от външен път
// (GOOGLE_PLAY_SERVICE_ACCOUNT_FILE) и съдържанието му никога не се логва. `fetch` и четенето на файл са инжектируеми за тестове.
//
// REST пътищата и полетата на отговорите следват официалната справка (purchases.productsv2, purchases.products,
// purchases.voidedpurchases). Тук няма нищо, изпълнено срещу реалния Google — това изисква Play Console акаунт.

import { createSign } from 'node:crypto'
import { readFile } from 'node:fs/promises'

const API_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications'
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher'
const REQUEST_TIMEOUT_MS = 15_000
const MAX_VOIDED_PAGES = 20

export type PlayPurchaseState = 'PURCHASED' | 'PENDING' | 'CANCELLED' | 'UNKNOWN'

/** Нормализиран поглед към ProductPurchaseV2 (само полетата, които ползваме). */
export type PlayProductPurchase = {
  purchaseState: PlayPurchaseState
  productIds: string[]
  /** Количество на ПЪРВИЯ ред (очакваме 1). */
  quantity: number
  orderId: string | null
  obfuscatedAccountId: string | null
  obfuscatedProfileId: string | null
  testPurchase: boolean
  regionCode: string | null
  acknowledged: boolean
  consumed: boolean
}

export type PlayVoidedPurchase = {
  purchaseToken: string
  orderId: string | null
  voidedTimeMillis: number
  voidedSource: number | null
  voidedReason: number | null
}

/**
 * kind:
 *   invalid_token — Google не познава/отхвърля токена (400/404/410): детерминистична грешка;
 *   auth          — 401/403: грешка в конфигурацията/правата на service account-а (не е вина на потребителя);
 *   transient     — мрежа, 429, 5xx, таймаут: повторението може да успее.
 */
export type PlayApiFailure = { ok: false; kind: 'invalid_token' | 'auth' | 'transient'; status: number; message: string }
export type PlayApiResult<T> = { ok: true; value: T } | PlayApiFailure

export interface PlayApi {
  getProductPurchase(purchaseToken: string): Promise<PlayApiResult<PlayProductPurchase>>
  consumeProduct(productId: string, purchaseToken: string): Promise<PlayApiResult<null>>
  listVoidedPurchases(startTimeMillis: number, endTimeMillis: number): Promise<PlayApiResult<PlayVoidedPurchase[]>>
}

export type CreateGooglePlayApiOptions = {
  packageName: string
  serviceAccountFile: string
  fetchImpl?: typeof fetch
  readFileImpl?: (path: string) => Promise<string>
  nowMs?: () => number
}

type ServiceAccount = { client_email: string; private_key: string; token_uri: string }

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function failureForStatus(status: number, message: string): PlayApiFailure {
  if (status === 400 || status === 404 || status === 410) return { ok: false, kind: 'invalid_token', status, message }
  if (status === 401 || status === 403) return { ok: false, kind: 'auth', status, message }
  return { ok: false, kind: 'transient', status, message }
}

/** Чисто преобразуване на отговора на productsv2.get (експортирано за тестове). */
export function normalizeProductPurchaseV2(raw: unknown): PlayProductPurchase | null {
  if (!isRecord(raw)) return null
  const stateRaw = isRecord(raw.purchaseStateContext) ? asString(raw.purchaseStateContext.purchaseState) : null
  const purchaseState: PlayPurchaseState = stateRaw === 'PURCHASED' || stateRaw === 'PENDING' || stateRaw === 'CANCELLED' ? stateRaw : 'UNKNOWN'
  const items = Array.isArray(raw.productLineItem) ? raw.productLineItem.filter(isRecord) : []
  const first = items[0]
  const offer = first !== undefined && isRecord(first.productOfferDetails) ? first.productOfferDetails : null
  const quantityRaw = offer !== null ? offer.quantity : undefined
  return {
    purchaseState,
    productIds: items.map((item) => asString(item.productId) ?? ''),
    quantity: typeof quantityRaw === 'number' && Number.isInteger(quantityRaw) ? quantityRaw : 1,
    orderId: asString(raw.orderId),
    obfuscatedAccountId: asString(raw.obfuscatedExternalAccountId),
    obfuscatedProfileId: asString(raw.obfuscatedExternalProfileId),
    testPurchase: isRecord(raw.testPurchaseContext),
    regionCode: asString(raw.regionCode),
    acknowledged: raw.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    consumed: offer !== null && offer.consumptionState === 'CONSUMPTION_STATE_CONSUMED',
  }
}

/** Чисто преобразуване на voidedpurchases.list (експортирано за тестове). */
export function normalizeVoidedPurchases(raw: unknown): PlayVoidedPurchase[] {
  if (!isRecord(raw) || !Array.isArray(raw.voidedPurchases)) return []
  const out: PlayVoidedPurchase[] = []
  for (const item of raw.voidedPurchases) {
    if (!isRecord(item)) continue
    const purchaseToken = asString(item.purchaseToken)
    const voidedTime = Number(item.voidedTimeMillis)
    if (purchaseToken === null || !Number.isFinite(voidedTime)) continue
    const source = Number(item.voidedSource)
    const reason = Number(item.voidedReason)
    out.push({
      purchaseToken,
      orderId: asString(item.orderId),
      voidedTimeMillis: voidedTime,
      voidedSource: Number.isFinite(source) ? source : null,
      voidedReason: Number.isFinite(reason) ? reason : null,
    })
  }
  return out
}

export function createGooglePlayApi(options: CreateGooglePlayApiOptions): PlayApi {
  const fetchImpl = options.fetchImpl ?? fetch
  const readFileImpl = options.readFileImpl ?? ((path: string) => readFile(path, 'utf8'))
  const nowMs = options.nowMs ?? Date.now
  const packageName = encodeURIComponent(options.packageName)

  let serviceAccount: ServiceAccount | null = null
  let cachedToken: { value: string; expiresAtMs: number } | null = null

  async function loadServiceAccount(): Promise<ServiceAccount> {
    if (serviceAccount !== null) return serviceAccount
    // Липсващ/повреден service account файл е грешка в КОНФИГУРАЦИЯТА (не временна): маркира се и се третира като 'auth'.
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFileImpl(options.serviceAccountFile))
    } catch {
      throw Object.assign(new Error('service account файлът не може да бъде прочетен'), { configError: true })
    }
    if (!isRecord(parsed) || typeof parsed.client_email !== 'string' || typeof parsed.private_key !== 'string') {
      throw Object.assign(new Error('service account файлът няма client_email/private_key'), { configError: true })
    }
    serviceAccount = {
      client_email: parsed.client_email,
      private_key: parsed.private_key,
      token_uri: typeof parsed.token_uri === 'string' && parsed.token_uri !== '' ? parsed.token_uri : DEFAULT_TOKEN_URI,
    }
    return serviceAccount
  }

  async function timedFetch(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  async function getAccessToken(): Promise<string> {
    if (cachedToken !== null && cachedToken.expiresAtMs - 60_000 > nowMs()) return cachedToken.value
    const account = await loadServiceAccount()
    const iat = Math.floor(nowMs() / 1000)
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
    const claims = base64Url(JSON.stringify({ iss: account.client_email, scope: SCOPE, aud: account.token_uri, iat, exp: iat + 3600 }))
    const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(account.private_key).toString('base64url')
    const response = await timedFetch(account.token_uri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${signature}` }).toString(),
    })
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok || !isRecord(body) || typeof body.access_token !== 'string') {
      throw Object.assign(new Error(`OAuth токен не е получен (HTTP ${response.status})`), { httpStatus: response.status })
    }
    const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 3000
    cachedToken = { value: body.access_token, expiresAtMs: nowMs() + expiresIn * 1000 }
    return cachedToken.value
  }

  /** Общ вход: токен + заявка; всяка грешка става PlayApiFailure (никога не хвърля към викащия). */
  async function request(method: 'GET' | 'POST', path: string): Promise<PlayApiResult<unknown>> {
    let accessToken: string
    try {
      accessToken = await getAccessToken()
    } catch (error) {
      if ((error as { configError?: unknown }).configError === true) {
        return { ok: false, kind: 'auth', status: 0, message: 'Service account файлът липсва или е невалиден.' }
      }
      const status = typeof (error as { httpStatus?: unknown }).httpStatus === 'number' ? (error as { httpStatus: number }).httpStatus : 0
      // Проблем при получаване на токен = конфигурация/права (400/401/403) или временна недостъпност.
      return status >= 400 && status < 500 && status !== 429
        ? { ok: false, kind: 'auth', status, message: 'Google OAuth отказа service account-а.' }
        : { ok: false, kind: 'transient', status, message: 'Google OAuth не е достъпен.' }
    }
    try {
      const response = await timedFetch(`${API_BASE}/${packageName}/${path}`, {
        method,
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        ...(method === 'POST' ? { body: '' } : {}),
      })
      if (!response.ok) return failureForStatus(response.status, `Google Play API върна HTTP ${response.status}.`)
      const text = await response.text()
      return { ok: true, value: text === '' ? null : (JSON.parse(text) as unknown) }
    } catch {
      return { ok: false, kind: 'transient', status: 0, message: 'Google Play API не е достъпен (мрежа/таймаут).' }
    }
  }

  return {
    async getProductPurchase(purchaseToken) {
      const result = await request('GET', `purchases/productsv2/tokens/${encodeURIComponent(purchaseToken)}`)
      if (!result.ok) return result
      const normalized = normalizeProductPurchaseV2(result.value)
      return normalized === null
        ? { ok: false, kind: 'transient', status: 200, message: 'Неочакван отговор от Google Play API.' }
        : { ok: true, value: normalized }
    },

    async consumeProduct(productId, purchaseToken) {
      const result = await request('POST', `purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:consume`)
      return result.ok ? { ok: true, value: null } : result
    },

    async listVoidedPurchases(startTimeMillis, endTimeMillis) {
      const all: PlayVoidedPurchase[] = []
      let pageToken: string | null = null
      for (let page = 0; page < MAX_VOIDED_PAGES; page++) {
        const query = new URLSearchParams({ startTime: String(startTimeMillis), endTime: String(endTimeMillis), maxResults: '1000', type: '0' })
        if (pageToken !== null) query.set('token', pageToken)
        const result = await request('GET', `purchases/voidedpurchases?${query.toString()}`)
        if (!result.ok) return result
        all.push(...normalizeVoidedPurchases(result.value))
        const pagination = isRecord(result.value) && isRecord(result.value.tokenPagination) ? result.value.tokenPagination : null
        pageToken = pagination !== null ? asString(pagination.nextPageToken) : null
        if (pageToken === null) break
      }
      return { ok: true, value: all }
    },
  }
}

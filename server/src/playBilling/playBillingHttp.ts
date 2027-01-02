// HTTP слой на Google Play Billing v1: /api/play/{products,prepare,verify,recover}.
//
// Всички помощни функции (сесия, JSON, preview режим) се подават отвън от index.ts — модулът не зависи от неговите вътрешности.
// Когато услугата е изключена (service === null), handler-ът връща false и поведението на сървъра остава непроменено.
// Отговорите НИКОГА не съдържат purchase token и не разкриват данни за други профили.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PlayBillingService, PlayProduct, VerifyFailureCode, VerifyResult } from './playBillingService.js'

export type PlayBillingHttpDeps = {
  service: PlayBillingService | null
  /** profileId на влезлия потребител или null (без сесия). */
  getProfileId: (req: IncomingMessage) => string | null
  /** true → отговорът вече е изпратен (режим за преглед не позволява покупки). */
  rejectInPreviewMode: (res: ServerResponse, profileId: string) => boolean
  readJsonBody: (req: IncomingMessage) => Promise<unknown>
  sendJson: (res: ServerResponse, status: number, body: unknown) => void
}

const FAILURE_STATUS: Record<VerifyFailureCode, number> = {
  invalid_request: 400,
  invalid_token: 400,
  token_owned_by_other: 403,
  account_mismatch: 403,
  product_mismatch: 409,
  unknown_prepared: 409,
  prepared_already_used: 409,
  test_purchase_not_allowed: 409,
  purchase_not_completed: 409,
  rejected: 409,
  voided: 409,
  play_unavailable: 503,
  play_misconfigured: 503,
  credit_failed: 500,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value : ''
}

function publicProduct(product: PlayProduct): Record<string, unknown> {
  return {
    productId: product.productId,
    kind: product.kind,
    title: product.title,
    yellowCoinsAmount: product.yellowCoinsAmount,
    vipDays: product.vipDays,
    referencePriceCents: product.referencePriceCents,
    currency: product.currency,
  }
}

function verifyBody(result: VerifyResult): { status: number; body: Record<string, unknown> } {
  if (result.ok) {
    return {
      status: 200,
      body: {
        ok: true,
        status: result.status,
        playPurchaseId: result.playPurchaseId,
        productId: result.productId,
        kind: result.kind,
        yellowCoinsAmount: result.yellowCoinsAmount,
        vipDays: result.vipDays,
        consumePending: result.consumePending,
      },
    }
  }
  const status = result.code === 'credit_failed' && result.retryable ? 503 : FAILURE_STATUS[result.code]
  return { status, body: { ok: false, code: result.code, message: result.message, retryable: result.retryable } }
}

export function createPlayBillingHttpHandler(deps: PlayBillingHttpDeps): (req: IncomingMessage, res: ServerResponse, pathname: string) => Promise<boolean> {
  return async function handlePlayBillingRequest(req, res, pathname): Promise<boolean> {
    const service = deps.service
    if (service === null || !pathname.startsWith('/api/play/')) return false

    const isProducts = pathname === '/api/play/products' && req.method === 'GET'
    const isPost = req.method === 'POST' && (pathname === '/api/play/prepare' || pathname === '/api/play/verify' || pathname === '/api/play/recover')
    if (!isProducts && !isPost) return false

    const profileId = deps.getProfileId(req)
    if (profileId === null) {
      deps.sendJson(res, 401, { ok: false, message: 'Трябва да влезеш в профила си, за да купуваш.' })
      return true
    }

    if (isProducts) {
      deps.sendJson(res, 200, { ok: true, products: service.listProducts().map(publicProduct) })
      return true
    }

    if (deps.rejectInPreviewMode(res, profileId)) return true

    const body = await deps.readJsonBody(req)
    if (!isRecord(body)) {
      deps.sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'Invalid request body.' })
      return true
    }

    if (pathname === '/api/play/prepare') {
      const result = service.prepare(profileId, { productId: str(body, 'productId'), kind: str(body, 'kind'), packageId: str(body, 'packageId') })
      if (!result.ok) {
        deps.sendJson(res, result.code === 'too_many_open' ? 429 : result.code === 'invalid_request' ? 400 : 404, { ok: false, code: result.code, message: result.message })
        return true
      }
      deps.sendJson(res, 200, {
        ok: true,
        playPurchaseId: result.playPurchaseId,
        productId: result.productId,
        kind: result.kind,
        obfuscatedAccountId: result.obfuscatedAccountId,
        obfuscatedProfileId: result.obfuscatedProfileId,
      })
      return true
    }

    if (pathname === '/api/play/verify') {
      const result = await service.verify(profileId, {
        productId: str(body, 'productId'),
        purchaseToken: str(body, 'purchaseToken'),
        playPurchaseId: str(body, 'playPurchaseId') || null,
      })
      const mapped = verifyBody(result)
      deps.sendJson(res, mapped.status, mapped.body)
      return true
    }

    // /api/play/recover
    const rawItems = Array.isArray(body.purchases) ? body.purchases : null
    if (rawItems === null || rawItems.length === 0 || rawItems.length > 20) {
      deps.sendJson(res, 400, { ok: false, code: 'invalid_request', message: 'Очаква се списък от 1 до 20 покупки.' })
      return true
    }
    const items = rawItems.filter(isRecord).map((item) => ({ productId: str(item, 'productId'), purchaseToken: str(item, 'purchaseToken') }))
    const results = await service.recover(profileId, items)
    deps.sendJson(res, 200, {
      ok: true,
      results: results.map((result) => ({ productId: result.productId, ...verifyBody(result).body })),
    })
    return true
  }
}

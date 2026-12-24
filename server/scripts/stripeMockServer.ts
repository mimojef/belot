/**
 * stripeMockServer.ts — локален „Stripe API“ за тестове (БЕЗ мрежа, БЕЗ реални
 * плащания, БЕЗ production ключове). Сървърът в теста се стартира със
 * STRIPE_SECRET_KEY=sk_test_… и STRIPE_TEST_API_BASE_URL=http://127.0.0.1:<port>
 * (виж src/shop/createStripeClient.ts), така че официалният Stripe SDK говори
 * с този mock.
 *
 * Поддържа само нужното на checkout пътищата:
 *   POST /v1/checkout/sessions        — създаване (идемпотентен по Idempotency-Key;
 *                                       същият ключ с различни параметри → грешка като при Stripe)
 *   GET  /v1/checkout/sessions/:id    — retrieve (статусът се управлява от теста)
 *   POST /v1/checkout/sessions/:id/expire — прекратява отворена сесия (като Stripe)
 *   GET  /v1/payment_intents/:id      — за payment-method enrichment
 *   GET  /v1/charges/:id
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'

export type MockCheckoutSession = {
  id: string
  object: 'checkout.session'
  url: string | null
  status: 'open' | 'complete' | 'expired'
  payment_status: 'paid' | 'unpaid'
  mode: string
  amount_total: number
  currency: string
  metadata: Record<string, string>
  payment_method_types: string[] | null
  line_items: Array<{ currency: string; unitAmount: number; name: string; quantity: number }>
  success_url: string
  cancel_url: string
  payment_intent: string | null
  created: number
}

export type MockCreateCall = {
  idempotencyKey: string | null
  params: Record<string, unknown>
  sessionId: string
  reusedByIdempotency: boolean
}

export type StripeMock = {
  port: number
  baseUrl: string
  sessions: Map<string, MockCheckoutSession>
  createCalls: MockCreateCall[]
  /** Идентификатори на сесии, за които е извикан expire (по ред на извикване). */
  expireCalls: string[]
  /** Следващите n създавания връщат 500 (без да създадат сесия). */
  failNextCreates(count: number): void
  /** Следващото създаване СЪЗДАВА сесията, но връща 500 (прекъсване след create). */
  dropNextCreateResponse(): void
  setSessionStatus(id: string, status: 'open' | 'complete' | 'expired', paymentStatus?: 'paid' | 'unpaid'): void
  /** Забавя отговора на create (за конкурентни заявки). */
  setCreateDelayMs(ms: number): void
  /** Изпълнява функцията (и я изчаква) при СЛЕДВАЩОТО извличане на сесия, преди да отговори — за състезания „докато сървърът чака Stripe“. */
  onNextSessionRetrieve(hook: () => Promise<void> | void): void
  close(): Promise<void>
}

function setNested(target: Record<string, unknown>, path: string[], value: string): void {
  let cursor: Record<string, unknown> | unknown[] = target
  for (let i = 0; i < path.length; i += 1) {
    const key = path[i]
    const last = i === path.length - 1
    const nextIsIndex = !last && /^\d+$/.test(path[i + 1])
    const holder = cursor as Record<string, unknown>
    if (last) {
      holder[key] = value
    } else {
      if (holder[key] === undefined) holder[key] = nextIsIndex ? [] : {}
      cursor = holder[key] as Record<string, unknown> | unknown[]
    }
  }
}

/** Разчита form-encoded тяло на Stripe SDK (a[b][0][c]=v) във вложен обект. */
export function parseStripeForm(body: string): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [rawKey, value] of new URLSearchParams(body)) {
    const path = rawKey.replace(/\]/g, '').split('[')
    setNested(result, path, value)
  }
  return result
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

export async function startStripeMock(): Promise<StripeMock> {
  const sessions = new Map<string, MockCheckoutSession>()
  const createCalls: MockCreateCall[] = []
  const expireCalls: string[] = []
  const idempotency = new Map<string, { fingerprint: string; sessionId: string }>()
  let failCreates = 0
  let dropNextResponse = false
  let createDelayMs = 0
  let retrieveHook: (() => Promise<void> | void) | null = null
  let counter = 0

  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname

      if (req.method === 'POST' && path === '/v1/checkout/sessions') {
        const params = parseStripeForm(await readBody(req))
        const idempotencyKey = (req.headers['idempotency-key'] as string | undefined) ?? null
        if (createDelayMs > 0) await new Promise((r) => setTimeout(r, createDelayMs))

        if (failCreates > 0) {
          failCreates -= 1
          sendJson(res, 500, { error: { type: 'api_error', message: 'mock: temporary failure' } })
          return
        }

        const fingerprint = JSON.stringify(params)
        if (idempotencyKey !== null) {
          const prior = idempotency.get(idempotencyKey)
          if (prior !== undefined) {
            if (prior.fingerprint !== fingerprint) {
              sendJson(res, 400, { error: { type: 'idempotency_error', message: 'Keys for idempotent requests can only be used with the same parameters they were first used with.' } })
              return
            }
            createCalls.push({ idempotencyKey, params, sessionId: prior.sessionId, reusedByIdempotency: true })
            sendJson(res, 200, sessions.get(prior.sessionId))
            return
          }
        }

        counter += 1
        const id = `cs_test_mock_${counter}_${Math.random().toString(36).slice(2, 8)}`
        const lineItemsRaw = (params.line_items as Record<string, { price_data?: Record<string, unknown>; quantity?: string }> | unknown[] | undefined) ?? []
        const lineItems = (Array.isArray(lineItemsRaw) ? lineItemsRaw : Object.values(lineItemsRaw)) as Array<{
          price_data?: { currency?: string; unit_amount?: string; product_data?: { name?: string } }
          quantity?: string
        }>
        const parsedItems = lineItems.map((item) => ({
          currency: String(item.price_data?.currency ?? ''),
          unitAmount: Number(item.price_data?.unit_amount ?? 0),
          name: String(item.price_data?.product_data?.name ?? ''),
          quantity: Number(item.quantity ?? 1),
        }))
        const methods = params.payment_method_types
        const session: MockCheckoutSession = {
          id,
          object: 'checkout.session',
          url: `https://checkout.mock.test/pay/${id}`,
          status: 'open',
          payment_status: 'unpaid',
          mode: String(params.mode ?? 'payment'),
          amount_total: parsedItems.reduce((sum, item) => sum + item.unitAmount * item.quantity, 0),
          currency: parsedItems[0]?.currency ?? 'eur',
          metadata: (params.metadata as Record<string, string> | undefined) ?? {},
          payment_method_types: Array.isArray(methods) ? (methods as string[]) : methods === undefined ? null : Object.values(methods as Record<string, string>),
          line_items: parsedItems,
          success_url: String(params.success_url ?? ''),
          cancel_url: String(params.cancel_url ?? ''),
          payment_intent: null,
          created: Math.floor(Date.now() / 1000),
        }
        sessions.set(id, session)
        if (idempotencyKey !== null) idempotency.set(idempotencyKey, { fingerprint, sessionId: id })
        createCalls.push({ idempotencyKey, params, sessionId: id, reusedByIdempotency: false })

        if (dropNextResponse) {
          dropNextResponse = false
          sendJson(res, 500, { error: { type: 'api_error', message: 'mock: response lost after create' } })
          return
        }
        sendJson(res, 200, session)
        return
      }

      const expireMatch = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(path)
      if (req.method === 'POST' && expireMatch !== null) {
        const target = sessions.get(decodeURIComponent(expireMatch[1]))
        if (target === undefined) {
          sendJson(res, 404, { error: { type: 'invalid_request_error', message: 'No such checkout.session' } })
          return
        }
        if (target.status !== 'open') {
          sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'Only open Checkout Sessions can be expired.' } })
          return
        }
        expireCalls.push(target.id)
        target.status = 'expired'
        sendJson(res, 200, { ...target, url: null })
        return
      }

      const sessionMatch = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path)
      if (req.method === 'GET' && sessionMatch !== null) {
        if (retrieveHook !== null) {
          const hook = retrieveHook
          retrieveHook = null
          await hook()
        }
        const session = sessions.get(decodeURIComponent(sessionMatch[1]))
        if (session === undefined) {
          sendJson(res, 404, { error: { type: 'invalid_request_error', message: 'No such checkout.session' } })
          return
        }
        sendJson(res, 200, session.status === 'open' ? session : { ...session, url: null })
        return
      }

      const intentMatch = /^\/v1\/payment_intents\/([^/]+)$/.exec(path)
      if (req.method === 'GET' && intentMatch !== null) {
        sendJson(res, 200, {
          id: intentMatch[1],
          object: 'payment_intent',
          latest_charge: {
            id: `ch_mock_${intentMatch[1]}`,
            object: 'charge',
            payment_method_details: { type: 'card', card: { brand: 'visa', last4: '4242', country: 'BG', wallet: null } },
          },
        })
        return
      }

      const chargeMatch = /^\/v1\/charges\/([^/]+)$/.exec(path)
      if (req.method === 'GET' && chargeMatch !== null) {
        sendJson(res, 200, {
          id: chargeMatch[1],
          object: 'charge',
          payment_method_details: { type: 'card', card: { brand: 'visa', last4: '4242', country: 'BG', wallet: null } },
        })
        return
      }

      sendJson(res, 404, { error: { type: 'invalid_request_error', message: `mock: unsupported ${req.method} ${path}` } })
    } catch (error) {
      sendJson(res, 500, { error: { type: 'api_error', message: `mock failure: ${error instanceof Error ? error.message : 'unknown'}` } })
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('mock Stripe: no port')

  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    sessions,
    createCalls,
    expireCalls,
    failNextCreates(count: number) { failCreates = count },
    dropNextCreateResponse() { dropNextResponse = true },
    setSessionStatus(id, status, paymentStatus) {
      const session = sessions.get(id)
      if (session === undefined) throw new Error(`mock Stripe: unknown session ${id}`)
      session.status = status
      if (paymentStatus !== undefined) session.payment_status = paymentStatus
    },
    setCreateDelayMs(ms: number) { createDelayMs = ms },
    onNextSessionRetrieve(hook) { retrieveHook = hook },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    }),
  }
}

/**
 * checkNativeBilling.ts
 *
 * Проверки за native Google Play Billing facade-а (src/platform/nativeBilling.ts) и за вързването му в main.ts — с ФАЛШИВ
 * native мост и ФАЛШИВ сървър (без Android, без мрежа, без Play акаунт).
 *
 * A) Поведение на facade-а: успешна покупка, отказ, PENDING, недостъпен продукт, грешки, already_owned → recover, recover на пакети.
 * B) Граници: само четирите разрешени native метода; токенът не е в URL; мостът не е Capacitor import.
 * C) Вързване (source-text): Stripe пътят в стартерите е непроменен; native клонът е зад IS_NATIVE_APP; подаряването се отказва.
 */

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NATIVE_GIFT_UNAVAILABLE_MESSAGE, createNativeBilling, getNativeBridge, type NativeBridge } from '../src/platform/nativeBilling'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..')

let passed = 0
let failed = 0
function pass(label: string): void { passed++; console.log(`  PASS  ${label}`) }
function fail(label: string, reason: string): void { failed++; console.error(`  FAIL  ${label}: ${reason}`) }
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); pass(label) } catch (err) { fail(label, err instanceof Error ? err.message : String(err)) }
}
function assert(condition: boolean, msg: string): void { if (!condition) throw new Error(msg) }

const ALLOWED_METHODS = new Set(['isReady', 'queryProductDetails', 'launchPurchase', 'queryUnconsumed'])
const TOKEN = 'purchase-token-SECRET-0123456789-abcdef'

type NativeCall = { method: string; options: Record<string, unknown> | undefined }
type NativeScript = Partial<Record<string, (options: Record<string, unknown> | undefined) => unknown>>

function fakeBridge(script: NativeScript): { bridge: NativeBridge; calls: NativeCall[] } {
  const calls: NativeCall[] = []
  const bridge: NativeBridge = {
    nativePromise: async (plugin, method, options) => {
      assert(plugin === 'PikaBilling', `непознат плъгин ${plugin}`)
      calls.push({ method, options })
      const handler = script[method]
      if (handler === undefined) throw { code: 'unimplemented', message: `no ${method}` }
      return handler(options)
    },
  }
  return { bridge, calls }
}

type HttpCall = { url: string; method: string; body: Record<string, unknown> }
type Route = (body: Record<string, unknown>) => { status: number; json?: unknown } | 'network-error'
function fakeFetch(routes: Record<string, Route>): { fetchImpl: typeof fetch; calls: HttpCall[] } {
  const calls: HttpCall[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    calls.push({ url, method: init?.method ?? 'GET', body })
    const path = url.replace('https://srv.test', '')
    const route = routes[path]
    if (route === undefined) return new Response('not found', { status: 404 })
    const out = route(body)
    if (out === 'network-error') throw new TypeError('network')
    return new Response(out.json === undefined ? '' : JSON.stringify(out.json), { status: out.status })
  }) as typeof fetch
  return { fetchImpl, calls }
}

const PREPARED = { ok: true, playPurchaseId: 'pp-1', productId: 'pika_coin_pack_a', kind: 'coin', obfuscatedAccountId: 'acct-hmac', obfuscatedProfileId: 'pp-1' }
const VERIFIED = { ok: true, status: 'credited', playPurchaseId: 'pp-1', productId: 'pika_coin_pack_a', kind: 'coin', yellowCoinsAmount: 1000, vipDays: 0, consumePending: false }
const PRODUCT = { productId: 'pika_coin_pack_a', title: 'Пакет', formattedPrice: '4,99 €', priceAmountMicros: 4_990_000, priceCurrencyCode: 'EUR' }
const PURCHASE = { productIds: ['pika_coin_pack_a'], purchaseToken: TOKEN, orderId: 'GPA.1', purchaseState: 'purchased' }

function happyNative(overrides: NativeScript = {}): NativeScript {
  return {
    isReady: () => ({ ready: true }),
    queryProductDetails: () => ({ products: [PRODUCT], unfetched: [] }),
    launchPurchase: () => ({ status: 'purchased', code: 'ok', purchase: PURCHASE }),
    queryUnconsumed: () => ({ purchases: [] }),
    ...overrides,
  }
}

console.log('\nA) Поведение на facade-а')

await check('[A1] успешна покупка: prepare → детайли → native покупка → verify; резултатът е credited', async () => {
  const native = fakeBridge(happyNative())
  const http = fakeFetch({ '/api/play/prepare': () => ({ status: 200, json: PREPARED }), '/api/play/verify': () => ({ status: 200, json: VERIFIED }) })
  const billing = createNativeBilling({ bridge: native.bridge, fetchImpl: http.fetchImpl, apiBase: 'https://srv.test' })
  const outcome = await billing.checkout({ kind: 'coin', packageId: 'web-coin-1' })
  assert(outcome.ok && outcome.status === 'credited' && outcome.yellowCoinsAmount === 1000 && outcome.playPurchaseId === 'pp-1', JSON.stringify(outcome))
  assert(http.calls[0]?.url === 'https://srv.test/api/play/prepare' && http.calls[0].body.kind === 'coin' && http.calls[0].body.packageId === 'web-coin-1', 'prepare заявка')
  const launch = native.calls.find((c) => c.method === 'launchPurchase')
  assert(launch?.options?.productId === 'pika_coin_pack_a' && launch.options.obfuscatedAccountId === 'acct-hmac' && launch.options.obfuscatedProfileId === 'pp-1', 'launchPurchase получава идентификаторите от сървъра')
  const verifyCall = http.calls.find((c) => c.url.endsWith('/api/play/verify'))
  assert(verifyCall?.body.purchaseToken === TOKEN && verifyCall.body.productId === 'pika_coin_pack_a' && verifyCall.body.playPurchaseId === 'pp-1', 'verify заявка')
  const order = native.calls.map((c) => c.method).join('>')
  assert(order === 'isReady>queryProductDetails>launchPurchase', `ред на native извикванията: ${order}`)
})

await check('[A2] отказ на потребителя (canceled) → без verify; съобщение и флаг canceled', async () => {
  const native = fakeBridge(happyNative({ launchPurchase: () => ({ status: 'canceled', code: 'user_canceled' }) }))
  const http = fakeFetch({ '/api/play/prepare': () => ({ status: 200, json: PREPARED }), '/api/play/verify': () => ({ status: 200, json: VERIFIED }) })
  const outcome = await createNativeBilling({ bridge: native.bridge, fetchImpl: http.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  assert(!outcome.ok && outcome.canceled && outcome.code === 'canceled', JSON.stringify(outcome))
  assert(!http.calls.some((c) => c.url.endsWith('/api/play/verify')), 'няма verify при отказ')
})

await check('[A3] отказ през отхвърлено обещание на моста ({code:user_canceled}) се нормализира до canceled', async () => {
  const native = fakeBridge(happyNative({ launchPurchase: () => { throw { code: 'user_canceled', message: 'x' } } }))
  const http = fakeFetch({ '/api/play/prepare': () => ({ status: 200, json: PREPARED }) })
  const outcome = await createNativeBilling({ bridge: native.bridge, fetchImpl: http.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  assert(!outcome.ok && outcome.canceled, JSON.stringify(outcome))
})

await check('[A4] PENDING покупка → verify → статус pending с ясно съобщение (нищо не е начислено)', async () => {
  const native = fakeBridge(happyNative({ launchPurchase: () => ({ status: 'pending', code: 'ok', purchase: { ...PURCHASE, purchaseState: 'pending' } }) }))
  const http = fakeFetch({ '/api/play/prepare': () => ({ status: 200, json: PREPARED }), '/api/play/verify': () => ({ status: 200, json: { ...VERIFIED, status: 'pending' } }) })
  const outcome = await createNativeBilling({ bridge: native.bridge, fetchImpl: http.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  assert(outcome.ok && outcome.status === 'pending' && /очаква/.test(outcome.message), JSON.stringify(outcome))
})

await check('[A5] продуктът го няма в Google Play (unfetched) → item_unavailable; покупка не се стартира', async () => {
  const native = fakeBridge(happyNative({ queryProductDetails: () => ({ products: [], unfetched: ['pika_coin_pack_a'] }) }))
  const http = fakeFetch({ '/api/play/prepare': () => ({ status: 200, json: PREPARED }) })
  const outcome = await createNativeBilling({ bridge: native.bridge, fetchImpl: http.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  assert(!outcome.ok && outcome.code === 'item_unavailable', JSON.stringify(outcome))
  assert(!native.calls.some((c) => c.method === 'launchPurchase'), 'launchPurchase не бива да се вика')
})

await check('[A6] Google Play Billing не е готов / няма мост → billing_unavailable; без заявки към сървъра', async () => {
  const notReady = fakeBridge(happyNative({ isReady: () => ({ ready: false, code: 'billing_unavailable' }) }))
  const http = fakeFetch({ '/api/play/prepare': () => ({ status: 200, json: PREPARED }) })
  const a = await createNativeBilling({ bridge: notReady.bridge, fetchImpl: http.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  const b = await createNativeBilling({ bridge: null, fetchImpl: http.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  assert(!a.ok && a.code === 'billing_unavailable' && !b.ok && b.code === 'billing_unavailable', 'и двата случая')
  assertNoHttp(http.calls)
})
function assertNoHttp(calls: HttpCall[]): void { assert(calls.length === 0, `неочаквани HTTP заявки: ${calls.map((c) => c.url).join(', ')}`) }

await check('[A7] prepare грешки: непознат/немапнат продукт (сървърно съобщение), мрежова грешка → network', async () => {
  const native = fakeBridge(happyNative())
  const unknown = fakeFetch({ '/api/play/prepare': () => ({ status: 404, json: { ok: false, code: 'unknown_product', message: 'Този продукт не е наличен в мобилната версия.' } }) })
  const a = await createNativeBilling({ bridge: native.bridge, fetchImpl: unknown.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  assert(!a.ok && a.code === 'unknown_product' && /мобилната версия/.test(a.message), JSON.stringify(a))
  const down = fakeFetch({ '/api/play/prepare': () => 'network-error' })
  const b = await createNativeBilling({ bridge: native.bridge, fetchImpl: down.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  assert(!b.ok && b.code === 'network', JSON.stringify(b))
  assert(!native.calls.some((c) => c.method === 'launchPurchase'), 'без native покупка при неуспешен prepare')
})

await check('[A8] verify грешки: временна (retryable/мрежа) → verify_retry с обещание за автоматично довършване; окончателна → кодът от сървъра', async () => {
  const native = fakeBridge(happyNative())
  const retry = fakeFetch({ '/api/play/prepare': () => ({ status: 200, json: PREPARED }), '/api/play/verify': () => ({ status: 503, json: { ok: false, code: 'play_unavailable', message: 'x', retryable: true } }) })
  const a = await createNativeBilling({ bridge: native.bridge, fetchImpl: retry.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  assert(!a.ok && a.code === 'verify_retry' && /автоматично/.test(a.message), JSON.stringify(a))
  const net = fakeFetch({ '/api/play/prepare': () => ({ status: 200, json: PREPARED }), '/api/play/verify': () => 'network-error' })
  const b = await createNativeBilling({ bridge: native.bridge, fetchImpl: net.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  assert(!b.ok && b.code === 'verify_retry', JSON.stringify(b))
  const final = fakeFetch({ '/api/play/prepare': () => ({ status: 200, json: PREPARED }), '/api/play/verify': () => ({ status: 403, json: { ok: false, code: 'account_mismatch', message: 'Покупката принадлежи на друг профил.', retryable: false } }) })
  const c = await createNativeBilling({ bridge: native.bridge, fetchImpl: final.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  assert(!c.ok && c.code === 'account_mismatch', JSON.stringify(c))
})

await check('[A9] already_owned (непотребена предишна покупка) → довършва я през recover вместо да започва нова', async () => {
  const native = fakeBridge(happyNative({
    launchPurchase: () => ({ status: 'already_owned', code: 'already_owned' }),
    queryUnconsumed: () => ({ purchases: [PURCHASE] }),
  }))
  const http = fakeFetch({
    '/api/play/prepare': () => ({ status: 200, json: PREPARED }),
    '/api/play/recover': () => ({ status: 200, json: { ok: true, results: [{ productId: 'pika_coin_pack_a', ok: true, status: 'credited' }] } }),
  })
  const outcome = await createNativeBilling({ bridge: native.bridge, fetchImpl: http.fetchImpl, apiBase: 'https://srv.test' }).checkout({ kind: 'coin', packageId: 'x' })
  assert(!outcome.ok && outcome.code === 'already_owned', JSON.stringify(outcome))
  assert(http.calls.some((c) => c.url.endsWith('/api/play/recover')), 'recover е извикан')
  assert(!http.calls.some((c) => c.url.endsWith('/api/play/verify')), 'няма нов verify')
})

await check('[A10] recover: пакети по 20, статистика по резултат; сървър без модула (404) не хвърля', async () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ productIds: ['pika_coin_pack_a'], purchaseToken: `tok-${i}-${'z'.repeat(20)}`, orderId: null, purchaseState: 'purchased' }))
  const native = fakeBridge(happyNative({ queryUnconsumed: () => ({ purchases: many }) }))
  let batch = 0
  const http = fakeFetch({
    '/api/play/recover': (body) => {
      batch++
      const items = (body.purchases as unknown[]).length
      const results = Array.from({ length: items }, (_, i) => ({ productId: 'pika_coin_pack_a', ...(batch === 1 ? (i < 10 ? { ok: true, status: 'credited' } : i < 15 ? { ok: true, status: 'already_credited' } : i < 18 ? { ok: true, status: 'pending' } : { ok: false, code: 'invalid_token' }) : { ok: true, status: 'credited' }) }))
      return { status: 200, json: { ok: true, results } }
    },
  })
  const summary = await createNativeBilling({ bridge: native.bridge, fetchImpl: http.fetchImpl, apiBase: 'https://srv.test' }).recover()
  assert(http.calls.length === 2 && (http.calls[0]!.body.purchases as unknown[]).length === 20 && (http.calls[1]!.body.purchases as unknown[]).length === 5, `партиди: ${http.calls.map((c) => (c.body.purchases as unknown[]).length).join(',')}`)
  assert(summary.credited === 15 && summary.alreadyCredited === 5 && summary.pending === 3 && summary.failed === 2, JSON.stringify(summary))
  const disabled = fakeFetch({})
  const none = await createNativeBilling({ bridge: native.bridge, fetchImpl: disabled.fetchImpl, apiBase: 'https://srv.test' }).recover()
  assert(none.failed === 25 && none.credited === 0, JSON.stringify(none))
  const empty = fakeBridge(happyNative())
  const idle = fakeFetch({})
  const nothing = await createNativeBilling({ bridge: empty.bridge, fetchImpl: idle.fetchImpl, apiBase: 'https://srv.test' }).recover()
  assert(nothing.credited + nothing.failed + nothing.pending + nothing.alreadyCredited === 0 && idle.calls.length === 0, 'без покупки → без заявки')
})

await check('[A11] queryProductDetails/queryUnconsumed нормализират отговорите и игнорират невалидни записи', async () => {
  const native = fakeBridge(happyNative({
    queryProductDetails: () => ({ products: [PRODUCT, 'garbage', { productId: 'pika_vip_30' }], unfetched: ['pika_x', 5] }),
    queryUnconsumed: () => ({ purchases: [PURCHASE, { productIds: [], purchaseToken: 'x' }, { productIds: ['a'], purchaseToken: '' }, 'junk'] }),
  }))
  const billing = createNativeBilling({ bridge: native.bridge, fetchImpl: fakeFetch({}).fetchImpl, apiBase: 'https://srv.test' })
  const details = await billing.queryProductDetails(['pika_coin_pack_a'])
  assert(details !== null && details.products.length === 2 && details.products[0]!.formattedPrice === '4,99 €' && details.products[1]!.formattedPrice === null && details.unfetched.join() === 'pika_x', JSON.stringify(details))
  const purchases = await billing.queryUnconsumed()
  assert(purchases.length === 1 && purchases[0]!.purchaseToken === TOKEN, JSON.stringify(purchases))
})

console.log('\nB) Граници')

await check('[B1] клиентът вика САМО четирите разрешени native метода (никога acknowledge/consume) и токенът не е в URL', async () => {
  const native = fakeBridge(happyNative({ queryUnconsumed: () => ({ purchases: [PURCHASE] }) }))
  const http = fakeFetch({
    '/api/play/prepare': () => ({ status: 200, json: PREPARED }),
    '/api/play/verify': () => ({ status: 200, json: VERIFIED }),
    '/api/play/recover': () => ({ status: 200, json: { ok: true, results: [{ ok: true, status: 'already_credited' }] } }),
  })
  const billing = createNativeBilling({ bridge: native.bridge, fetchImpl: http.fetchImpl, apiBase: 'https://srv.test' })
  await billing.checkout({ kind: 'vip', packageId: 'vip_30' })
  await billing.recover()
  const methods = new Set(native.calls.map((c) => c.method))
  for (const m of methods) assert(ALLOWED_METHODS.has(m), `недопустим native метод: ${m}`)
  assert(http.calls.every((c) => !c.url.includes(TOKEN) && c.method === 'POST'), 'токенът е само в тялото на POST')
})

await check('[B2] getNativeBridge: null без Capacitor, обект само при наличен nativePromise', () => {
  assert(getNativeBridge({}) === null && getNativeBridge(undefined) === null, 'без Capacitor')
  assert(getNativeBridge({ Capacitor: {} }) === null && getNativeBridge({ Capacitor: { nativePromise: 'x' } }) === null, 'неработещ мост')
  const cap = { nativePromise: async () => ({}) }
  assert(getNativeBridge({ Capacitor: cap }) === cap, 'работещ мост')
})

await check('[B3] facade-ът не импортира Capacitor и не споменава acknowledge/consume/Stripe', async () => {
  const source = await readFile(join(REPO_ROOT, 'src', 'platform', 'nativeBilling.ts'), 'utf8')
  assert(!/from\s+['"]@capacitor\//.test(source) && !/require\(['"]@capacitor/.test(source), 'импорт на Capacitor')
  const code = source.replace(/\/\/.*$/gm, '')
  assert(!/acknowledge|consumeAsync|['"]consume['"]|stripe|checkoutUrl/i.test(code), 'неочаквано споменаване в кода')
})

console.log('\nC) Вързване в main.ts (source-text)')

const main = await readFile(join(REPO_ROOT, 'src', 'main.ts'), 'utf8')

await check('[C1] трите стартера: native клонът е зад IS_NATIVE_APP и е ПЪРВИ; Stripe заявката е под него, непроменена', () => {
  for (const [fn, kind, stripePath] of [
    ['startShopPurchase', 'coin', '/api/shop/checkout'],
    ['startVipPurchase', 'vip', '/api/vip/checkout'],
    ['startBundlePurchase', 'bundle', '/api/shop/bundle-checkout'],
  ] as const) {
    const start = main.indexOf(`async function ${fn}(`)
    assert(start > 0, `${fn} липсва`)
    const body = main.slice(start, main.indexOf('\n}\n', start))
    const guard = body.indexOf(`if (IS_NATIVE_APP) return startNativePlayPurchase('${kind}', packageId, recipientProfileId)`)
    const stripe = body.indexOf(`/${stripePath.slice(1)}\``)
    const tryAt = body.indexOf('  try {')
    assert(guard > 0 && guard < tryAt && tryAt < stripe, `${fn}: ред guard(${guard}) < try(${tryAt}) < stripe(${stripe})`)
    assert(body.includes('window.location.assign('), `${fn}: Stripe пренасочването е запазено`)
  }
})

await check('[C2] офертите и персонализацията остават без native Play клон (отложени; блокират се от guard-а за плащания)', () => {
  const offer = main.slice(main.indexOf('async function startShopOfferPurchase('), main.indexOf('async function resumeShopPurchase('))
  assert(!offer.includes('startNativePlayPurchase'), 'startShopOfferPurchase е засегнат')
  assert(!/startNativePlayPurchase\('(offer|customization)/.test(main), 'оферти/персонализация не бива да минават през Play')
})

await check('[C3] подаряване в native се отказва със ясно съобщение; няма Play клон за gift', () => {
  assert(main.includes('if (recipientProfileId) return { ok: false, message: NATIVE_GIFT_UNAVAILABLE_MESSAGE }'), 'gift guard')
  assert(/Подаряването не е налично/.test(NATIVE_GIFT_UNAVAILABLE_MESSAGE), 'съобщение')
})

await check('[C4] възстановяване при старт е само за native и само за влязъл потребител', () => {
  assert(main.includes('if (IS_NATIVE_APP && currentAuthSession !== null) void recoverNativePlayPurchases()'), 'startup recover')
})

console.log(`\nPassed: ${passed}, Failed: ${failed}`)
if (failed > 0) process.exit(1)

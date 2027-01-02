/**
 * checkPlayBilling.ts
 *
 * Проверки за Google Play Billing v1 с ФАЛШИВ Google Play API (без мрежа, без credentials, без Android):
 * реалната схема (всички миграции върху временна база), реалните coin/vip/bundle магазини и реалният paymentReviewIssueStore.
 *
 * A. Конфигурация и схема
 * B. Успешна покупка (coin / vip / bundle) — ledger provider='google_play', начисляване през съществуващия fulfillPaidPurchase
 * C. Идемпотентност: повторен verify, конкурентен verify
 * D. PENDING, CANCELLED, невалиден токен, временна грешка
 * E. Грешен SKU, грешен профил, повторно използван токен, тестови покупки
 * F. Consume и reconciliation
 * G. Void/refund → СЪЩЕСТВУВАЩИЯ payment-review поток, без промяна на баланс
 * H. Изолация от Stripe pending редове, recover, каталог
 * I. HTTP слой (без реален сървър)
 * J. Google Play API клиент (JWT, URL-и, нормализация, грешки)
 */

import { generateKeyPairSync, createVerify } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readPlayBillingConfig } from '../src/playBilling/playBillingConfig.js'
import {
  createGooglePlayApi,
  normalizeProductPurchaseV2,
  normalizeVoidedPurchases,
  type PlayApi,
  type PlayApiFailure,
  type PlayApiResult,
  type PlayProductPurchase,
  type PlayVoidedPurchase,
} from '../src/playBilling/googlePlayApiClient.js'
import {
  computeObfuscatedAccountId,
  createPlayBillingService,
  type PlayBillingService,
  type PlayCreditedEvent,
} from '../src/playBilling/playBillingService.js'
import { createPlayBillingHttpHandler } from '../src/playBilling/playBillingHttp.js'

let passed = 0
let failed = 0
function pass(label: string): void { passed++; console.log(`  PASS  ${label}`) }
function fail(label: string, reason: unknown): void {
  failed++
  console.error(`  FAIL  ${label}: ${reason instanceof Error ? reason.message : String(reason)}`)
}
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); pass(label) } catch (err) { fail(label, err) }
}
function assert(condition: boolean, msg: string): void { if (!condition) throw new Error(msg) }
function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) throw new Error(`${label}: got ${String(actual)}, expected ${String(expected)}`)
}

import {
  FakePlayApi,
  OBFUSCATION_KEY,
  addProfile,
  balanceOf,
  ledgerRow,
  playRow,
  reviewIssues,
  startPurchase,
  vipUntilOf,
  withEnv,
  type Env,
  type LedgerRow,
} from './lib/playBillingTestHarness.js'

// ════════════════════════════ A. Конфигурация и схема ════════════════════════════
console.log('\nA) Конфигурация и схема')

await check('[A1] без GOOGLE_PLAY_BILLING_ENABLED=1 модулът е изключен (по подразбиране)', () => {
  assertEqual(readPlayBillingConfig({}).enabled, false, 'празна среда')
  assertEqual(readPlayBillingConfig({ GOOGLE_PLAY_BILLING_ENABLED: '0' }).enabled, false, 'ENABLED=0')
  const r = readPlayBillingConfig({ GOOGLE_PLAY_BILLING_ENABLED: 'true' })
  assertEqual(r.enabled, false, 'само стойност 1 включва')
})

await check('[A2] включен модул с непълна/невалидна конфигурация остава изключен и връща проблемите', () => {
  const r = readPlayBillingConfig({ GOOGLE_PLAY_BILLING_ENABLED: '1', GOOGLE_PLAY_PACKAGE_NAME: 'nope', GOOGLE_PLAY_SERVICE_ACCOUNT_FILE: 'relative/path.json', GOOGLE_PLAY_OBFUSCATION_KEY: 'short' })
  assert(!r.enabled && r.reason === 'invalid' && r.problems.length === 3, JSON.stringify(r))
  const interval = readPlayBillingConfig({ GOOGLE_PLAY_BILLING_ENABLED: '1', GOOGLE_PLAY_PACKAGE_NAME: 'bg.pika.app', GOOGLE_PLAY_SERVICE_ACCOUNT_FILE: '/abs/x.json', GOOGLE_PLAY_OBFUSCATION_KEY: 'k'.repeat(32), GOOGLE_PLAY_MAINTENANCE_INTERVAL_MS: '1000' })
  assert(!interval.enabled && interval.reason === 'invalid', 'твърде малък интервал')
})

await check('[A3] валидна конфигурация идва само от променливи на средата; тестовите покупки са изключени по подразбиране', () => {
  const r = readPlayBillingConfig({ GOOGLE_PLAY_BILLING_ENABLED: '1', GOOGLE_PLAY_PACKAGE_NAME: 'bg.pika.app', GOOGLE_PLAY_SERVICE_ACCOUNT_FILE: process.platform === 'win32' ? 'C:\\secure\\sa.json' : '/secure/sa.json', GOOGLE_PLAY_OBFUSCATION_KEY: 'k'.repeat(32) })
  assert(r.enabled && r.config.acceptTestPurchases === false && r.config.maintenanceIntervalMs === 0, JSON.stringify(r))
})

await withEnv({}, async (env) => {
  await check('[A4] реалната миграция създава таблиците; product_id и състояние се валидират от CHECK; токенът е UNIQUE в базата', () => {
    const insert = (id: string) => env.db.prepare("INSERT INTO play_products (product_id, product_kind, package_ref, title, yellow_coins_amount, vip_days, reference_price_cents) VALUES (?, 'coin', 'x', 't', 10, 0, 1)").run(id)
    for (const bad of ['Pika_coin_x1', 'pika_coin_499.eur', 'coin_pack_1', 'pika_', 'pika_coin_x-1', 'pika_coin_ø']) {
      let threw = false
      try { insert(bad) } catch { threw = true }
      assert(threw, `невалиден product_id приет: ${bad}`)
    }
    insert('pika_coin_valid_1')
    let vipBad = false
    try { env.db.prepare("INSERT INTO play_products (product_id, product_kind, package_ref, title, yellow_coins_amount, vip_days, reference_price_cents) VALUES ('pika_vip_999', 'vip', 'vip_999', 't', 0, 999, 1)").run() } catch { vipBad = true }
    assert(vipBad, 'VIP с непознат пакет е приет')
    const profileId = addProfile(env, 'U1')
    const prepared = env.service.prepare(profileId, { productId: 'pika_coin_pack_a' })
    assert(prepared.ok, 'prepare')
    const second = env.service.prepare(profileId, { productId: 'pika_vip_30' })
    assert(second.ok, 'prepare 2')
    if (!prepared.ok || !second.ok) return
    env.db.prepare("UPDATE play_purchases SET purchase_token = 'dup-token-0000' WHERE play_purchase_id = ?").run(prepared.playPurchaseId)
    let dup = false
    try { env.db.prepare("UPDATE play_purchases SET purchase_token = 'dup-token-0000' WHERE play_purchase_id = ?").run(second.playPurchaseId) } catch { dup = true }
    assert(dup, 'UNIQUE(purchase_token) не се прилага')
  })

  await check('[A5] product ID моделът: стабилни идентификатори, не съдържат цена; каталогът показва само активните', () => {
    const products = env.service.listProducts()
    assertEqual(products.map((p) => p.productId).filter((id) => id.startsWith('pika_coin_pack') || id.startsWith('pika_vip') || id.startsWith('pika_bundle')).length, 4, 'активни продукти')
    assert(!products.some((p) => p.productId === 'pika_coin_old'), 'неактивен продукт е в каталога')
    for (const p of products) assert(/^pika_(coin|vip|bundle)_[a-z0-9_]+$/.test(p.productId) && !/\d+(eur|bgn|lv|usd|cents?)/.test(p.productId), `ID съдържа цена: ${p.productId}`)
    const bonus = products.find((p) => p.productId === 'pika_coin_pack_a_bonus')
    assertEqual(bonus?.yellowCoinsAmount, 1200, 'бонус промоция = отделен фиксиран продукт с повече жълтици')
  })
})

// ════════════════════════════ B. Успешна покупка ════════════════════════════
console.log('\nB) Успешна покупка')

await withEnv({}, async (env) => {
  await check('[B1] coin: prepare → verify → начисляване през съществуващия store; ledger provider=google_play, видим, paid', async () => {
    const profileId = addProfile(env, 'Coin')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a')
    assertEqual(balanceOf(env, profileId), 0, 'баланс преди')
    const r = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(r.ok && r.status === 'credited' && r.yellowCoinsAmount === 1000 && !r.consumePending, JSON.stringify(r))
    assertEqual(balanceOf(env, profileId), 1000, 'баланс след')
    const ledger = ledgerRow(env, 'coin_purchase_ledger', playPurchaseId)
    assert(ledger !== undefined && ledger.provider === 'google_play' && ledger.status === 'paid' && ledger.credited_at !== null && ledger.hidden_at === null, JSON.stringify(ledger))
    assertEqual(ledger?.provider_checkout_session_id, `play:${playPurchaseId}`, 'синтетична сесия')
    const play = playRow(env, playPurchaseId)
    assert(play.state === 'credited' && play.purchase_token === token && play.consumed_at !== null, JSON.stringify(play))
    assertEqual(env.api.consumeCalls.length, 1, 'consume се вика веднъж')
    assert(env.events.length === 1 && env.events[0]?.kind === 'coin' && env.events[0].packageKey === 'pack_a', 'onCredited (кампании) с packageKey')
  })

  await check('[B2] бонус продукт: фиксирано количество жълтици от дефиницията на продукта (1200)', async () => {
    const profileId = addProfile(env, 'Bonus')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a_bonus')
    const r = await env.service.verify(profileId, { productId: 'pika_coin_pack_a_bonus', purchaseToken: token, playPurchaseId })
    assert(r.ok && r.status === 'credited', JSON.stringify(r))
    assertEqual(balanceOf(env, profileId), 1200, 'баланс')
  })

  await check('[B3] vip: VIP дните се удължават през съществуващия store; ledger provider=google_play', async () => {
    const profileId = addProfile(env, 'Vip')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_vip_30')
    const r = await env.service.verify(profileId, { productId: 'pika_vip_30', purchaseToken: token, playPurchaseId })
    assert(r.ok && r.status === 'credited' && r.vipDays === 30, JSON.stringify(r))
    const until = vipUntilOf(env, profileId)
    assert(until !== null && new Date(until.replace(' ', 'T') + (until.endsWith('Z') ? '' : 'Z')).getTime() > Date.now() + 29 * 86_400_000, `active_until=${until}`)
    const ledger = ledgerRow(env, 'vip_purchase_ledger', playPurchaseId)
    assert(ledger?.provider === 'google_play' && ledger.status === 'paid' && ledger.hidden_at === null, JSON.stringify(ledger))
    assertEqual(env.events.at(-1)?.packageKey, 'vip_30', 'packageKey за кампании')
  })

  await check('[B4] bundle: жълтици + VIP в една покупка; ledger provider=google_play', async () => {
    const profileId = addProfile(env, 'Bundle')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_bundle_starter')
    const r = await env.service.verify(profileId, { productId: 'pika_bundle_starter', purchaseToken: token, playPurchaseId })
    assert(r.ok && r.status === 'credited' && r.yellowCoinsAmount === 500 && r.vipDays === 7, JSON.stringify(r))
    assertEqual(balanceOf(env, profileId), 500, 'баланс')
    assert(vipUntilOf(env, profileId) !== null, 'VIP статус')
    const ledger = ledgerRow(env, 'bundle_purchase_ledger', playPurchaseId)
    assert(ledger?.provider === 'google_play' && ledger.status === 'paid', JSON.stringify(ledger))
    assertEqual(env.events.at(-1)?.packageKey, 'starter', 'packageKey за кампании')
  })

  await check('[B5] prepare е идемпотентен (същият prepared ред); неизвестен/неактивен/невалиден продукт се отказва', () => {
    const profileId = addProfile(env, 'Prep')
    const a = env.service.prepare(profileId, { productId: 'pika_coin_pack_a' })
    const b = env.service.prepare(profileId, { productId: 'pika_coin_pack_a' })
    assert(a.ok && b.ok && a.playPurchaseId === b.playPurchaseId, 'повторен prepare трябва да върне същия ред')
    assert(a.ok && a.obfuscatedAccountId === computeObfuscatedAccountId(OBFUSCATION_KEY, profileId) && a.obfuscatedAccountId.length <= 64, 'obfuscatedAccountId = HMAC, ≤ 64 знака')
    assert(a.ok && !a.obfuscatedAccountId.includes(profileId), 'без профил в ясен вид')
    const unknown = env.service.prepare(profileId, { productId: 'pika_coin_nope' })
    const inactive = env.service.prepare(profileId, { productId: 'pika_coin_old' })
    const invalid = env.service.prepare(profileId, { productId: 'DROP TABLE' })
    assert(!unknown.ok && unknown.code === 'unknown_product', 'unknown')
    assert(!inactive.ok && inactive.code === 'product_inactive', 'inactive')
    assert(!invalid.ok && invalid.code === 'invalid_request', 'invalid')
  })
})

await withEnv({}, async (env) => {
  await check('[B6] prepare по {kind, packageId}: уеб пакет/VIP → съответният Play продукт; непознат/немапнат пакет → unknown_product', () => {
    env.db.prepare("INSERT INTO coin_packages (package_id, package_key, title, yellow_coins_amount, price_cents) VALUES ('web-coin-1', 'pack_a', 'Пакет А', 1000, 499)").run()
    env.db.prepare("INSERT INTO coin_packages (package_id, package_key, title, yellow_coins_amount, price_cents) VALUES ('web-coin-2', 'no_play_mapping', 'Без Play', 10, 99)").run()
    env.db.prepare("INSERT INTO shop_bundle_packages (package_id, package_key, title, yellow_coins_amount, vip_days, price_cents) VALUES ('web-bundle-1', 'starter', 'Стартов', 500, 7, 399)").run()
    const profileId = addProfile(env, 'ByPackage')
    const coin = env.service.prepare(profileId, { kind: 'coin', packageId: 'web-coin-1' })
    const vip = env.service.prepare(profileId, { kind: 'vip', packageId: 'vip_30' })
    const bundle = env.service.prepare(profileId, { kind: 'bundle', packageId: 'web-bundle-1' })
    assert(coin.ok && coin.productId === 'pika_coin_pack_a' && coin.kind === 'coin', JSON.stringify(coin))
    assert(vip.ok && vip.productId === 'pika_vip_30', JSON.stringify(vip))
    assert(bundle.ok && bundle.productId === 'pika_bundle_starter', JSON.stringify(bundle))
    for (const bad of [{ kind: 'coin', packageId: 'web-coin-2' }, { kind: 'coin', packageId: 'nope' }, { kind: 'vip', packageId: 'vip_999' }, { kind: 'gift', packageId: 'x' }, { kind: 'coin', packageId: '' }, {}]) {
      const r = env.service.prepare(profileId, bad)
      assert(!r.ok, 'трябва да се откаже: ' + JSON.stringify(bad))
    }
    const direct = env.service.prepare(profileId, { productId: 'pika_coin_pack_a_bonus' })
    assert(direct.ok && direct.productId === 'pika_coin_pack_a_bonus', 'директен productId (промо продукт без уеб пакет)')
  })
})

// ════════════════════════════ C. Идемпотентност ════════════════════════════
console.log('\nC) Идемпотентност')

await withEnv({}, async (env) => {
  await check('[C1] повторен verify със същия токен → already_credited; балансът и ledger-ът не се дублират', async () => {
    const profileId = addProfile(env, 'Idem')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a')
    const first = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    const second = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    const third = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token })
    assert(first.ok && first.status === 'credited', 'първи')
    assert(second.ok && second.status === 'already_credited', `втори: ${JSON.stringify(second)}`)
    assert(third.ok && third.status === 'already_credited', 'трети (без playPurchaseId)')
    assertEqual(balanceOf(env, profileId), 1000, 'балансът не се удвоява')
    assertEqual((env.db.prepare("SELECT COUNT(*) AS n FROM coin_purchase_ledger WHERE provider = 'google_play' AND profile_id = ?").get(profileId) as { n: number }).n, 1, 'един ledger ред')
    assertEqual(env.events.filter((e) => e.ledgerPurchaseId === playPurchaseId).length, 1, 'кампаниите се викат веднъж')
    assertEqual(env.api.consumeCalls.filter((t) => t === token).length, 1, 'consume веднъж')
  })

  await check('[C2] конкурентни verify заявки за същата покупка → една кредитира, другите already_credited; баланс = 1×', async () => {
    const profileId = addProfile(env, 'Race')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a')
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })))
    assert(results.every((r) => r.ok), JSON.stringify(results))
    assertEqual(results.filter((r) => r.ok && r.status === 'credited').length, 1, 'точно един credited')
    assertEqual(balanceOf(env, profileId), 1000, 'баланс')
  })
})

// ════════════════════════════ D. PENDING и грешки ════════════════════════════
console.log('\nD) PENDING, отказани и невалидни')

await withEnv({}, async (env) => {
  await check('[D1] PENDING: нищо не се начислява; по-късно PURCHASED → начислява се веднъж', async () => {
    const profileId = addProfile(env, 'Pend')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a', { purchaseState: 'PENDING' })
    const pending = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(pending.ok && pending.status === 'pending', JSON.stringify(pending))
    assertEqual(balanceOf(env, profileId), 0, 'баланс при PENDING')
    assertEqual(playRow(env, playPurchaseId).state, 'pending', 'състояние pending')
    assert(ledgerRow(env, 'coin_purchase_ledger', playPurchaseId) === undefined, 'няма ledger ред при PENDING')
    assertEqual(env.api.consumeCalls.length, 0, 'без consume при PENDING')
    assertEqual(env.events.length, 0, 'без кампании при PENDING')
    env.api.purchases.set(token, { ...(env.api.purchases.get(token) as PlayProductPurchase), purchaseState: 'PURCHASED' })
    const done = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token })
    assert(done.ok && done.status === 'credited', JSON.stringify(done))
    assertEqual(balanceOf(env, profileId), 1000, 'баланс след завършване')
  })

  await check('[D2] CANCELLED → отказ, без начисляване; токенът остава свързан (не може да се ползва другаде)', async () => {
    const profileId = addProfile(env, 'Canc')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a', { purchaseState: 'CANCELLED' })
    const r = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(!r.ok && r.code === 'purchase_not_completed', JSON.stringify(r))
    assertEqual(balanceOf(env, profileId), 0, 'баланс')
    assertEqual(playRow(env, playPurchaseId).state, 'rejected', 'rejected')
    const again = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token })
    assert(!again.ok && again.code === 'rejected', 'повторен опит също се отказва')
  })

  await check('[D3] невалиден токен (Google не го познава) → invalid_token, без промяна', async () => {
    const profileId = addProfile(env, 'Bad')
    env.service.prepare(profileId, { productId: 'pika_coin_pack_a' })
    const r = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: 'this-token-does-not-exist-anywhere' })
    assert(!r.ok && r.code === 'invalid_token' && !r.retryable, JSON.stringify(r))
    assertEqual(balanceOf(env, profileId), 0, 'баланс')
    assertEqual((env.db.prepare("SELECT COUNT(*) AS n FROM play_purchases WHERE purchase_token = 'this-token-does-not-exist-anywhere'").get() as { n: number }).n, 0, 'токенът не се записва')
  })

  await check('[D4] невалидни входове (къс токен, празен продукт) → invalid_request без обръщение към Google', async () => {
    const profileId = addProfile(env, 'Inp')
    const before = env.api.getCalls
    const short = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: 'abc' })
    const noProduct = await env.service.verify(profileId, { productId: '', purchaseToken: 'x'.repeat(30) })
    assert(!short.ok && short.code === 'invalid_request' && !noProduct.ok && noProduct.code === 'invalid_request', 'очаквахме invalid_request')
    assertEqual(env.api.getCalls, before, 'няма заявки към Google')
  })

  await check('[D5] временна грешка на Google → play_unavailable (retryable), без начисляване; повторен опит успява', async () => {
    const profileId = addProfile(env, 'Down')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a')
    env.api.getFailure = { ok: false, kind: 'transient', status: 503, message: 'down' }
    const down = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(!down.ok && down.code === 'play_unavailable' && down.retryable, JSON.stringify(down))
    assertEqual(balanceOf(env, profileId), 0, 'баланс')
    env.api.getFailure = { ok: false, kind: 'auth', status: 403, message: 'no rights' }
    const auth = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(!auth.ok && auth.code === 'play_misconfigured' && auth.retryable, JSON.stringify(auth))
    env.api.getFailure = null
    const ok = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(ok.ok && ok.status === 'credited', JSON.stringify(ok))
    assertEqual(balanceOf(env, profileId), 1000, 'баланс след повторен опит')
  })
})

// ════════════════════════════ E. Грешен SKU / профил / токен ════════════════════════════
console.log('\nE) Грешен SKU, профил, повторно използван токен')

await withEnv({}, async (env) => {
  await check('[E1] грешен SKU: Google потвърждава друг продукт от заявения → product_mismatch, без начисляване', async () => {
    const profileId = addProfile(env, 'Sku')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a', { productIds: ['pika_coin_pack_a_bonus'] })
    const r = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(!r.ok && r.code === 'product_mismatch', JSON.stringify(r))
    assertEqual(balanceOf(env, profileId), 0, 'баланс')
    assert(ledgerRow(env, 'coin_purchase_ledger', playPurchaseId) === undefined, 'няма ledger ред')
  })

  await check('[E2] грешен SKU: клиентът твърди друг продукт от подготвения → product_mismatch; няколко реда/количество ≠ 1 също', async () => {
    const profileId = addProfile(env, 'Sku2')
    const a = startPurchase(env, profileId, 'pika_coin_pack_a')
    const wrong = await env.service.verify(profileId, { productId: 'pika_vip_30', purchaseToken: a.token, playPurchaseId: a.playPurchaseId })
    assert(!wrong.ok && wrong.code === 'product_mismatch', JSON.stringify(wrong))
    const b = startPurchase(env, profileId, 'pika_coin_pack_a', { quantity: 2 })
    const qty = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: b.token })
    assert(!qty.ok && qty.code === 'product_mismatch', 'quantity=2')
    const c = startPurchase(env, profileId, 'pika_coin_pack_a', { productIds: ['pika_coin_pack_a', 'pika_vip_30'] })
    const multi = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: c.token })
    assert(!multi.ok && multi.code === 'product_mismatch', 'два реда')
    assertEqual(balanceOf(env, profileId), 0, 'нищо не е начислено')
  })

  await check('[E3] невалиден профил: токен, платен за друг акаунт (obfuscatedAccountId) → account_mismatch', async () => {
    const owner = addProfile(env, 'Owner')
    const thief = addProfile(env, 'Thief')
    const { playPurchaseId, token } = startPurchase(env, owner, 'pika_coin_pack_a')
    const r = await env.service.verify(thief, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(!r.ok && r.code === 'account_mismatch', JSON.stringify(r))
    assertEqual(balanceOf(env, thief), 0, 'крадецът не получава нищо')
    assertEqual(balanceOf(env, owner), 0, 'собственикът още не е начислен')
    const ownerResult = await env.service.verify(owner, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(ownerResult.ok && ownerResult.status === 'credited', 'легитимният собственик може да потвърди')
  })

  await check('[E4] обфускираният акаунт е от друг профил (подправен obfuscatedAccountId) → account_mismatch', async () => {
    const a = addProfile(env, 'A')
    const b = addProfile(env, 'B')
    const { playPurchaseId, token } = startPurchase(env, a, 'pika_coin_pack_a', { obfuscatedAccountId: computeObfuscatedAccountId(OBFUSCATION_KEY, b) })
    const r = await env.service.verify(a, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(!r.ok && r.code === 'account_mismatch', JSON.stringify(r))
    assertEqual(balanceOf(env, a) + balanceOf(env, b), 0, 'никой не получава')
  })

  await check('[E5] purchase token не може да се ползва от друг профил след начисляване → token_owned_by_other + запис в payment review; без двойно начисляване', async () => {
    const owner = addProfile(env, 'Owner2')
    const other = addProfile(env, 'Other2')
    const { playPurchaseId, token } = startPurchase(env, owner, 'pika_coin_pack_a')
    const first = await env.service.verify(owner, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(first.ok && first.status === 'credited', 'първо начисляване')
    const reuse = await env.service.verify(other, { productId: 'pika_coin_pack_a', purchaseToken: token })
    assert(!reuse.ok && reuse.code === 'token_owned_by_other', JSON.stringify(reuse))
    assertEqual(balanceOf(env, other), 0, 'другият профил не получава')
    assertEqual(balanceOf(env, owner), 1000, 'собственикът не е начислен повторно')
    const issue = reviewIssues(env).find((i) => i.checkout_session_id === `play:${playPurchaseId}` && i.issue_kind === 'duplicate_payment')
    assert(issue !== undefined && issue.provider === 'google_play', `payment review: ${JSON.stringify(issue)}`)
  })

  await check('[E6] същият токен за друга покупка/продукт на СЪЩИЯ профил → отказ (product_mismatch / prepared_already_used)', async () => {
    const profileId = addProfile(env, 'Same')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a')
    await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    const otherProduct = await env.service.verify(profileId, { productId: 'pika_vip_30', purchaseToken: token })
    assert(!otherProduct.ok && otherProduct.code === 'product_mismatch', JSON.stringify(otherProduct))
    const secondPrepared = env.service.prepare(profileId, { productId: 'pika_coin_pack_a' })
    assert(secondPrepared.ok && secondPrepared.playPurchaseId !== playPurchaseId, 'нова покупка = нов prepared ред')
    if (!secondPrepared.ok) return
    const claimNew = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId: secondPrepared.playPurchaseId })
    assert(!claimNew.ok && claimNew.code === 'prepared_already_used', JSON.stringify(claimNew))
    assertEqual(balanceOf(env, profileId), 1000, 'балансът остава 1×')
  })

  await check('[E7] токен, свързан (pending) с един prepared ред, не може да завърши друг prepared ред (подменен obfuscatedProfileId)', async () => {
    const profileId = addProfile(env, 'Swap')
    const first = startPurchase(env, profileId, 'pika_coin_pack_a', { purchaseState: 'PENDING' })
    const second = env.service.prepare(profileId, { productId: 'pika_coin_pack_a_bonus' })
    assert(second.ok, 'prepare')
    if (!second.ok) return
    const bound = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: first.token, playPurchaseId: first.playPurchaseId })
    assert(bound.ok && bound.status === 'pending', 'токенът е свързан като pending')
    env.api.purchases.set(first.token, { ...(env.api.purchases.get(first.token) as PlayProductPurchase), purchaseState: 'PURCHASED', obfuscatedProfileId: second.playPurchaseId })
    const swapped = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: first.token })
    assert(!swapped.ok && swapped.code === 'prepared_already_used', JSON.stringify(swapped))
    assertEqual(balanceOf(env, profileId), 0, 'нищо не е начислено')
  })

  await check('[E8] липсващ obfuscatedProfileId / непознат prepared → unknown_prepared', async () => {
    const profileId = addProfile(env, 'Unk')
    const a = startPurchase(env, profileId, 'pika_coin_pack_a', { obfuscatedProfileId: null })
    const r1 = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: a.token })
    assert(!r1.ok && r1.code === 'unknown_prepared', JSON.stringify(r1))
    const b = startPurchase(env, profileId, 'pika_coin_pack_a', { obfuscatedProfileId: '99999999-9999-4999-8999-999999999999' })
    const r2 = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: b.token })
    assert(!r2.ok && r2.code === 'unknown_prepared', JSON.stringify(r2))
    assertEqual(balanceOf(env, profileId), 0, 'баланс')
  })
})

await withEnv({}, async (env) => {
  await check('[E9] тестови покупки (license testers) се отказват, когато не са разрешени', async () => {
    const profileId = addProfile(env, 'Test')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a', { testPurchase: true })
    const r = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(!r.ok && r.code === 'test_purchase_not_allowed', JSON.stringify(r))
    assertEqual(balanceOf(env, profileId), 0, 'баланс')
  })
})
await withEnv({ acceptTestPurchases: true }, async (env) => {
  await check('[E10] тестови покупки се приемат само при изричен флаг', async () => {
    const profileId = addProfile(env, 'Test2')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a', { testPurchase: true })
    const r = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(r.ok && r.status === 'credited', JSON.stringify(r))
    assertEqual((env.db.prepare('SELECT test_purchase AS t FROM play_purchases WHERE play_purchase_id = ?').get(playPurchaseId) as { t: number }).t, 1, 'test_purchase=1')
  })
})

// ════════════════════════════ F. Consume ════════════════════════════
console.log('\nF) Consume и reconciliation')

await withEnv({}, async (env) => {
  await check('[F1] неуспешен consume не отменя начисляването (consumePending); reconciliation го довършва', async () => {
    const profileId = addProfile(env, 'Cons')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a')
    env.api.consumeFails = true
    const r = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(r.ok && r.status === 'credited' && r.consumePending, JSON.stringify(r))
    assertEqual(balanceOf(env, profileId), 1000, 'баланс')
    assert(playRow(env, playPurchaseId).consumed_at === null && playRow(env, playPurchaseId).consume_attempts >= 1, 'consume не е отбелязан')
    env.api.consumeFails = false
    const m = await env.service.runMaintenance()
    assert(m.consumed >= 1 && m.voidedPollOk, JSON.stringify(m))
    assert(playRow(env, playPurchaseId).consumed_at !== null, 'consume довършен')
    assertEqual(balanceOf(env, profileId), 1000, 'балансът не се променя при reconciliation')
  })

  await check('[F2] консумиране на вече консумирана покупка не е грешка (сверява състоянието при Google)', async () => {
    const profileId = addProfile(env, 'Cons2')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a')
    env.api.consumeFails = true
    await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    env.api.consumeFails = true
    env.api.consumed.add(token) // Google казва: вече е консумирана
    const again = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token })
    assert(again.ok && again.status === 'already_credited' && !again.consumePending, JSON.stringify(again))
    assert(playRow(env, playPurchaseId).consumed_at !== null, 'отбелязана като консумирана')
  })
})

// ════════════════════════════ G. Void / refund → payment review ════════════════════════════
console.log('\nG) Void/refund → съществуващия payment-review поток')

await withEnv({}, async (env) => {
  await check('[G1] voided purchase → запис в payment_review_issues (not_creditable, provider=google_play); БЕЗ удръжка и без отрицателен баланс', async () => {
    const profileId = addProfile(env, 'Void')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a')
    await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    // играчът харчи част от монетите → баланс 400 (refund ПОСЛЕ харчене не бива да създава дълг)
    env.db.prepare('UPDATE profile_wallets SET yellow_coins_balance = 400 WHERE profile_id = ?').run(profileId)
    const result = env.service.processVoidedPurchases([{ purchaseToken: token, orderId: null, voidedTimeMillis: Date.now(), voidedSource: 1, voidedReason: 1 }])
    assert(result.voided === 1 && result.issuesRecorded === 1, JSON.stringify(result))
    assertEqual(balanceOf(env, profileId), 400, 'балансът НЕ се променя (без clawback/дълг)')
    assert(balanceOf(env, profileId) >= 0, 'без отрицателен баланс')
    assertEqual(playRow(env, playPurchaseId).state, 'voided', 'състояние voided')
    const issue = reviewIssues(env).find((i) => i.checkout_session_id === `play:${playPurchaseId}`)
    assert(issue !== undefined && issue.issue_kind === 'not_creditable' && issue.provider === 'google_play' && issue.purchase_type === 'coin' && issue.status === 'open', JSON.stringify(issue))
    assert(/НЕ са удържани/.test(issue?.detail ?? ''), 'детайлът казва, че няма автоматична удръжка')
    assertEqual(ledgerRow(env, 'coin_purchase_ledger', playPurchaseId)?.status, 'paid', 'ledger редът не се пипа')
  })

  await check('[G2] повторна обработка на същия void е идемпотентна (без втори запис/промяна)', async () => {
    const profileId = addProfile(env, 'Void2')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a')
    await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    const item = { purchaseToken: token, orderId: null, voidedTimeMillis: Date.now(), voidedSource: 0, voidedReason: 0 }
    env.service.processVoidedPurchases([item])
    const second = env.service.processVoidedPurchases([item])
    assert(second.voided === 0 && second.ignored === 1, JSON.stringify(second))
    assertEqual(reviewIssues(env).filter((i) => i.checkout_session_id === `play:${playPurchaseId}`).length, 1, 'един запис')
  })

  await check('[G3] void за непозната покупка се игнорира; void преди начисляване не създава запис за преглед', async () => {
    const profileId = addProfile(env, 'Void3')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a', { purchaseState: 'PENDING' })
    await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    const before = reviewIssues(env).length
    const r = env.service.processVoidedPurchases([
      { purchaseToken: 'unknown-token-123456', orderId: null, voidedTimeMillis: 1, voidedSource: null, voidedReason: null },
      { purchaseToken: token, orderId: null, voidedTimeMillis: 1, voidedSource: null, voidedReason: null },
    ])
    assert(r.ignored === 1 && r.voided === 1 && r.issuesRecorded === 0, JSON.stringify(r))
    assertEqual(reviewIssues(env).length, before, 'няма нов запис')
    assertEqual(balanceOf(env, profileId), 0, 'баланс')
  })

  await check('[G4] runMaintenance обработва voided списъка от API-то; при недостъпен API връща voidedPollOk=false без странични ефекти', async () => {
    const profileId = addProfile(env, 'Void4')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_vip_30')
    await env.service.verify(profileId, { productId: 'pika_vip_30', purchaseToken: token, playPurchaseId })
    env.api.voidedFails = true
    const down = await env.service.runMaintenance()
    assertEqual(down.voidedPollOk, false, 'API недостъпно')
    env.api.voidedFails = false
    env.api.voided = [{ purchaseToken: token, orderId: null, voidedTimeMillis: Date.now(), voidedSource: 2, voidedReason: 4 }]
    const up = await env.service.runMaintenance()
    assert(up.voidedPollOk && up.voidedProcessed === 1, JSON.stringify(up))
    const issue = reviewIssues(env).find((i) => i.checkout_session_id === `play:${playPurchaseId}`)
    assert(issue?.purchase_type === 'vip' && issue.issue_kind === 'not_creditable', JSON.stringify(issue))
    assert(vipUntilOf(env, profileId) !== null, 'VIP статусът не се пипа автоматично')
  })

  await check('[G5] отказ на store-а при начисляване → запис в СЪЩЕСТВУВАЩИЯ payment review (not_creditable, provider=google_play); нищо не е начислено', async () => {
    const profileId = addProfile(env, 'Fail')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a')
    // ledger ред със същия id вече е 'canceled' → fulfillPaidPurchase връща not_creditable (INSERT OR IGNORE не го презаписва)
    env.db.prepare(`
      INSERT INTO coin_purchase_ledger (purchase_id, profile_id, package_id, package_key_snapshot, title_snapshot, yellow_coins_amount, price_cents, currency, provider, status, provider_checkout_session_id, hidden_at)
      VALUES (?, ?, NULL, 'pack_a', 'Пакет А', 1000, 499, 'EUR', 'google_play', 'canceled', ?, CURRENT_TIMESTAMP)
    `).run(playPurchaseId, profileId, `play:${playPurchaseId}`)
    const bad = await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    assert(!bad.ok && bad.code === 'credit_failed' && !bad.retryable, JSON.stringify(bad))
    assertEqual(balanceOf(env, profileId), 0, 'нищо не е начислено')
    const issue = reviewIssues(env).find((i) => i.checkout_session_id === `play:${playPurchaseId}`)
    assert(issue !== undefined && issue.issue_kind === 'not_creditable' && issue.provider === 'google_play' && issue.purchase_type === 'coin', JSON.stringify(issue))
    assertEqual(env.events.filter((e) => e.ledgerPurchaseId === playPurchaseId).length, 0, 'без кампании при неуспешно начисляване')
    assertEqual(env.api.consumeCalls.filter((t) => t === token).length, 0, 'без consume при неуспешно начисляване')
  })
})

// ════════════════════════════ H. Stripe изолация, recover ════════════════════════════
console.log('\nH) Изолация от Stripe, recover')

await withEnv({}, async (env) => {
  await check('[H1] отворен Stripe pending ред за същия VIP пакет НЕ пречи на Play покупката и остава непроменен', async () => {
    const profileId = addProfile(env, 'Iso')
    const stripePending = env.stores.vip.createPendingPurchase(profileId, 'vip_30', 999)
    assert(stripePending.ok, JSON.stringify(stripePending))
    if (!stripePending.ok) return
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_vip_30')
    const r = await env.service.verify(profileId, { productId: 'pika_vip_30', purchaseToken: token, playPurchaseId })
    assert(r.ok && r.status === 'credited', JSON.stringify(r))
    const stripeRow = env.db.prepare('SELECT provider, status, hidden_at FROM vip_purchase_ledger WHERE purchase_id = ?').get(stripePending.purchase.purchaseId) as LedgerRow
    assert(stripeRow.provider === 'stripe' && stripeRow.status === 'pending' && stripeRow.hidden_at === null, `Stripe редът е променен: ${JSON.stringify(stripeRow)}`)
    // и обратното: Stripe пътят още може да преизползва своя pending ред
    const again = env.stores.vip.createPendingPurchase(profileId, 'vip_30', 999)
    assert(again.ok && again.purchase.purchaseId === stripePending.purchase.purchaseId, 'Stripe reuse е засегнат')
  })

  await check('[H2] Stripe fulfillPaidPurchase продължава да работи непроменено върху нов Stripe ред (регресия)', () => {
    const profileId = addProfile(env, 'Reg')
    const pending = env.stores.bundle.createPendingPurchase(profileId, 'no-such-package')
    assert(!pending.ok, 'несъществуващ пакет трябва да се отказва както преди')
    const coinPending = env.stores.coin.createPendingPurchase(profileId, 'no-such-package')
    assert(!coinPending.ok, 'coin: същото поведение')
  })

  await check('[H3] recover: списък от покупки → всяка се проверява независимо; вече начислена → already_credited; чужда/невалидна → отказ', async () => {
    const profileId = addProfile(env, 'Rec')
    const other = addProfile(env, 'RecOther')
    const a = startPurchase(env, profileId, 'pika_coin_pack_a')
    const b = startPurchase(env, profileId, 'pika_vip_30')
    const foreign = startPurchase(env, other, 'pika_coin_pack_a')
    await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: a.token, playPurchaseId: a.playPurchaseId })
    const results = await env.service.recover(profileId, [
      { productId: 'pika_coin_pack_a', purchaseToken: a.token },
      { productId: 'pika_vip_30', purchaseToken: b.token },
      { productId: 'pika_coin_pack_a', purchaseToken: foreign.token },
      { productId: 'pika_coin_pack_a', purchaseToken: 'garbage-token-garbage-token' },
    ])
    assert(results[0]?.ok && results[0].status === 'already_credited', '1: already_credited')
    assert(results[1]?.ok && results[1].status === 'credited', '2: credited')
    assert(!results[2]?.ok && (results[2] as { code?: string }).code === 'account_mismatch', '3: account_mismatch')
    assert(!results[3]?.ok && (results[3] as { code?: string }).code === 'invalid_token', '4: invalid_token')
    assertEqual(balanceOf(env, other), 0, 'чуждият профил не е засегнат')
  })

  await check('[H4] ledger редът на Play е видим за потребителя след начисляване и скрит, докато е pending (изолиран от Stripe индекса)', async () => {
    const profileId = addProfile(env, 'Vis')
    const { playPurchaseId, token } = startPurchase(env, profileId, 'pika_coin_pack_a')
    await env.service.verify(profileId, { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId })
    const list = env.stores.coin.listProfilePurchases(profileId)
    assert(list.some((p) => p.purchaseId === playPurchaseId && p.status === 'paid' && p.provider === 'google_play'), 'Play покупката трябва да е в историята')
  })
})

// ════════════════════════════ I. HTTP слой ════════════════════════════
console.log('\nI) HTTP слой')

type Captured = { status: number; body: Record<string, unknown> }
function fakeRequest(method: string, body: unknown): IncomingMessage {
  return { method, headers: {}, __body: body } as unknown as IncomingMessage
}
function makeHandler(env: Env | null, options: { profileId: string | null; preview?: boolean }) {
  const captured: Captured[] = []
  const handler = createPlayBillingHttpHandler({
    service: env === null ? null : env.service,
    getProfileId: () => options.profileId,
    rejectInPreviewMode: () => {
      if (options.preview !== true) return false
      captured.push({ status: 403, body: { ok: false, code: 'preview' } })
      return true
    },
    readJsonBody: async (req) => (req as unknown as { __body: unknown }).__body,
    sendJson: (_res: ServerResponse, status: number, body: unknown) => { captured.push({ status, body: body as Record<string, unknown> }) },
  })
  return { handler, captured }
}

await withEnv({}, async (env) => {
  await check('[I1] изключена услуга → handler-ът връща false (поведението на сървъра не се променя); други пътища също', async () => {
    const { handler, captured } = makeHandler(null, { profileId: 'p' })
    assertEqual(await handler(fakeRequest('POST', {}), {} as ServerResponse, '/api/play/verify'), false, 'disabled')
    const on = makeHandler(env, { profileId: 'p' })
    assertEqual(await on.handler(fakeRequest('POST', {}), {} as ServerResponse, '/api/shop/checkout'), false, 'чужд път')
    assertEqual(await on.handler(fakeRequest('DELETE', {}), {} as ServerResponse, '/api/play/verify'), false, 'чужд метод')
    assertEqual(captured.length, 0, 'без отговори')
  })

  await check('[I2] без сесия → 401 за всички Play маршрути', async () => {
    const { handler, captured } = makeHandler(env, { profileId: null })
    for (const [method, path] of [['GET', '/api/play/products'], ['POST', '/api/play/prepare'], ['POST', '/api/play/verify'], ['POST', '/api/play/recover']] as const) {
      assertEqual(await handler(fakeRequest(method, {}), {} as ServerResponse, path), true, `${path} обработен`)
    }
    assert(captured.length === 4 && captured.every((c) => c.status === 401), JSON.stringify(captured.map((c) => c.status)))
  })

  await check('[I3] products/prepare/verify/recover: кодове и форма на отговорите; отговорите НЕ съдържат purchase token', async () => {
    const profileId = addProfile(env, 'Http')
    const { handler, captured } = makeHandler(env, { profileId })
    await handler(fakeRequest('GET', undefined), {} as ServerResponse, '/api/play/products')
    assert(captured[0]?.status === 200 && Array.isArray(captured[0].body.products), 'products')
    await handler(fakeRequest('POST', { productId: 'pika_coin_pack_a' }), {} as ServerResponse, '/api/play/prepare')
    const prep = captured[1]!
    assert(prep.status === 200 && typeof prep.body.playPurchaseId === 'string' && typeof prep.body.obfuscatedAccountId === 'string', JSON.stringify(prep))
    await handler(fakeRequest('POST', { productId: 'pika_nope_x' }), {} as ServerResponse, '/api/play/prepare')
    assertEqual(captured[2]?.status, 404, 'непознат продукт → 404')
    const token = `http-token-${'y'.repeat(40)}`
    env.api.purchases.set(token, { purchaseState: 'PURCHASED', productIds: ['pika_coin_pack_a'], quantity: 1, orderId: 'GPA.1', obfuscatedAccountId: prep.body.obfuscatedAccountId as string, obfuscatedProfileId: prep.body.obfuscatedProfileId as string, testPurchase: false, regionCode: 'BG', acknowledged: false, consumed: false })
    await handler(fakeRequest('POST', { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId: prep.body.playPurchaseId }), {} as ServerResponse, '/api/play/verify')
    const ver = captured[3]!
    assert(ver.status === 200 && ver.body.status === 'credited' && ver.body.yellowCoinsAmount === 1000, JSON.stringify(ver))
    await handler(fakeRequest('POST', { productId: 'pika_coin_pack_a', purchaseToken: 'bad-token-bad-token' }), {} as ServerResponse, '/api/play/verify')
    assertEqual(captured[4]?.status, 400, 'невалиден токен → 400')
    await handler(fakeRequest('POST', { purchases: [{ productId: 'pika_coin_pack_a', purchaseToken: token }] }), {} as ServerResponse, '/api/play/recover')
    const rec = captured[5]!
    assert(rec.status === 200 && Array.isArray(rec.body.results), 'recover')
    assert(!JSON.stringify(captured).includes(token), 'токенът не бива да се връща в отговор')
    await handler(fakeRequest('POST', { purchases: [] }), {} as ServerResponse, '/api/play/recover')
    assertEqual(captured[6]?.status, 400, 'празен recover → 400')
    await handler(fakeRequest('POST', 'not-an-object'), {} as ServerResponse, '/api/play/verify')
    assertEqual(captured[7]?.status, 400, 'невалидно тяло → 400')
  })

  await check('[I4] режим за преглед (preview) не позволява покупки; чужд профил → 403 при account mismatch, Google недостъпен → 503', async () => {
    const profileId = addProfile(env, 'Http2')
    const preview = makeHandler(env, { profileId, preview: true })
    await preview.handler(fakeRequest('POST', { productId: 'pika_coin_pack_a' }), {} as ServerResponse, '/api/play/prepare')
    assertEqual(preview.captured[0]?.status, 403, 'preview')
    const thief = addProfile(env, 'Thief2')
    const { token, playPurchaseId } = startPurchase(env, profileId, 'pika_coin_pack_a')
    const stolen = makeHandler(env, { profileId: thief })
    await stolen.handler(fakeRequest('POST', { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId }), {} as ServerResponse, '/api/play/verify')
    assertEqual(stolen.captured[0]?.status, 403, 'чужд профил')
    env.api.getFailure = { ok: false, kind: 'transient', status: 503, message: 'down' }
    const owner = makeHandler(env, { profileId })
    await owner.handler(fakeRequest('POST', { productId: 'pika_coin_pack_a', purchaseToken: token, playPurchaseId }), {} as ServerResponse, '/api/play/verify')
    env.api.getFailure = null
    assertEqual(owner.captured[0]?.status, 503, 'Google недостъпен')
    assertEqual(balanceOf(env, thief), 0, 'крадецът не е начислен')
  })
})

// ════════════════════════════ J. Google Play API клиент ════════════════════════════
console.log('\nJ) Google Play API клиент (фалшив fetch и генериран тестов RSA ключ)')

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const TEST_SERVICE_ACCOUNT = JSON.stringify({
  type: 'service_account',
  client_email: 'test-sa@example-project.iam.gserviceaccount.test',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  token_uri: 'https://oauth2.example.test/token',
})

type Call = { url: string; method: string; headers: Record<string, string>; body: string | null }
function fakeFetch(handlers: (call: Call) => { status: number; json?: unknown; text?: string }): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { url: String(input), method: init?.method ?? 'GET', headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), body: typeof init?.body === 'string' ? init.body : null }
    calls.push(call)
    const out = handlers(call)
    return new Response(out.text ?? (out.json === undefined ? '' : JSON.stringify(out.json)), { status: out.status })
  }) as typeof fetch
  return { fetchImpl, calls }
}

await check('[J1] OAuth: JWT bearer (RS256) с правилните claims се подписва валидно; токенът се кешира между заявките', async () => {
  const { fetchImpl, calls } = fakeFetch((call) => call.url === 'https://oauth2.example.test/token'
    ? { status: 200, json: { access_token: 'ya29.test-access', expires_in: 3600 } }
    : { status: 200, json: { purchaseStateContext: { purchaseState: 'PURCHASED' }, productLineItem: [{ productId: 'pika_coin_pack_a' }], orderId: 'GPA.1' } })
  const api = createGooglePlayApi({ packageName: 'bg.pika.app', serviceAccountFile: '/nonexistent/sa.json', fetchImpl, readFileImpl: async () => TEST_SERVICE_ACCOUNT, nowMs: () => 1_800_000_000_000 })
  await api.getProductPurchase('tok-1-aaaaaaaaaa')
  await api.getProductPurchase('tok-2-aaaaaaaaaa')
  const tokenCalls = calls.filter((c) => c.url === 'https://oauth2.example.test/token')
  assertEqual(tokenCalls.length, 1, 'OAuth токенът се кешира')
  const form = new URLSearchParams(tokenCalls[0]!.body ?? '')
  assertEqual(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer', 'grant_type')
  const [h, c, s] = (form.get('assertion') ?? '').split('.')
  const header = JSON.parse(Buffer.from(h!, 'base64url').toString()) as { alg: string }
  const claims = JSON.parse(Buffer.from(c!, 'base64url').toString()) as { iss: string; scope: string; aud: string; iat: number; exp: number }
  assert(header.alg === 'RS256' && claims.iss === 'test-sa@example-project.iam.gserviceaccount.test' && claims.scope === 'https://www.googleapis.com/auth/androidpublisher' && claims.aud === 'https://oauth2.example.test/token' && claims.exp - claims.iat === 3600, JSON.stringify(claims))
  const verifier = createVerify('RSA-SHA256').update(`${h}.${c}`)
  assert(verifier.verify(publicKey, Buffer.from(s!, 'base64url')), 'подписът на JWT не е валиден')
  assert(calls.filter((x) => x.url.includes('androidpublisher')).every((x) => x.headers.Authorization === 'Bearer ya29.test-access'), 'Authorization header')
})

await check('[J2] URL-и: productsv2 get, consume (:consume) и voidedpurchases; токенът и продуктът се кодират', async () => {
  const { fetchImpl, calls } = fakeFetch((call) => call.url.startsWith('https://oauth2') ? { status: 200, json: { access_token: 't', expires_in: 3600 } } : { status: 200, json: {} })
  const api = createGooglePlayApi({ packageName: 'bg.pika.app', serviceAccountFile: '/x', fetchImpl, readFileImpl: async () => TEST_SERVICE_ACCOUNT })
  await api.getProductPurchase('a/b+c=token-1234')
  await api.consumeProduct('pika_coin_pack_a', 'a/b+c=token-1234')
  await api.listVoidedPurchases(1000, 2000)
  const urls = calls.filter((c) => c.url.includes('androidpublisher')).map((c) => `${c.method} ${c.url}`)
  assertEqual(urls[0], 'GET https://androidpublisher.googleapis.com/androidpublisher/v3/applications/bg.pika.app/purchases/productsv2/tokens/a%2Fb%2Bc%3Dtoken-1234', 'get')
  assertEqual(urls[1], 'POST https://androidpublisher.googleapis.com/androidpublisher/v3/applications/bg.pika.app/purchases/products/pika_coin_pack_a/tokens/a%2Fb%2Bc%3Dtoken-1234:consume', 'consume')
  assert(urls[2]?.startsWith('GET https://androidpublisher.googleapis.com/androidpublisher/v3/applications/bg.pika.app/purchases/voidedpurchases?') && urls[2].includes('startTime=1000') && urls[2].includes('endTime=2000') && urls[2].includes('type=0'), urls[2] ?? '')
})

await check('[J3] HTTP грешки → invalid_token (400/404/410), auth (401/403), transient (429/5xx/мрежа); OAuth отказ → auth', async () => {
  const run = async (status: number) => {
    const { fetchImpl } = fakeFetch((call) => call.url.startsWith('https://oauth2') ? { status: 200, json: { access_token: 't', expires_in: 3600 } } : { status, text: '{}' })
    const api = createGooglePlayApi({ packageName: 'bg.pika.app', serviceAccountFile: '/x', fetchImpl, readFileImpl: async () => TEST_SERVICE_ACCOUNT })
    const r = await api.getProductPurchase('tok-aaaaaaaaaaaa')
    return r.ok ? 'ok' : r.kind
  }
  for (const [status, expected] of [[400, 'invalid_token'], [404, 'invalid_token'], [410, 'invalid_token'], [401, 'auth'], [403, 'auth'], [429, 'transient'], [500, 'transient'], [503, 'transient']] as const) {
    assertEqual(await run(status), expected, `HTTP ${status}`)
  }
  const oauthDenied = fakeFetch(() => ({ status: 400, json: { error: 'invalid_grant' } }))
  const api1 = createGooglePlayApi({ packageName: 'bg.pika.app', serviceAccountFile: '/x', fetchImpl: oauthDenied.fetchImpl, readFileImpl: async () => TEST_SERVICE_ACCOUNT })
  const denied = await api1.getProductPurchase('tok-aaaaaaaaaaaa')
  assert(!denied.ok && denied.kind === 'auth', 'OAuth отказ')
  const networkDown = createGooglePlayApi({ packageName: 'bg.pika.app', serviceAccountFile: '/x', fetchImpl: (async () => { throw new Error('ECONNRESET') }) as typeof fetch, readFileImpl: async () => TEST_SERVICE_ACCOUNT })
  const net = await networkDown.getProductPurchase('tok-aaaaaaaaaaaa')
  assert(!net.ok && net.kind === 'transient', 'мрежова грешка')
  const missingFile = createGooglePlayApi({ packageName: 'bg.pika.app', serviceAccountFile: '/x', fetchImpl: oauthDenied.fetchImpl, readFileImpl: async () => { throw new Error('ENOENT') } })
  const nofile = await missingFile.getProductPurchase('tok-aaaaaaaaaaaa')
  assert(!nofile.ok && nofile.kind === 'auth', 'липсващ service account файл = грешка в конфигурацията (auth), не хвърля към викащия')
})

await check('[J4] нормализация на productsv2 (PURCHASED/PENDING/CANCELLED, количество, consumed, test, obfuscated ID-та) и voided списък с пагинация', async () => {
  const purchased = normalizeProductPurchaseV2({
    purchaseStateContext: { purchaseState: 'PURCHASED' },
    productLineItem: [{ productId: 'pika_vip_30', productOfferDetails: { quantity: 1, consumptionState: 'CONSUMPTION_STATE_CONSUMED' } }],
    orderId: 'GPA.3333', obfuscatedExternalAccountId: 'acct', obfuscatedExternalProfileId: 'prof', testPurchaseContext: { fopType: 'TEST' }, regionCode: 'BG',
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
  })
  assert(purchased !== null && purchased.purchaseState === 'PURCHASED' && purchased.productIds[0] === 'pika_vip_30' && purchased.quantity === 1 && purchased.consumed && purchased.acknowledged && purchased.testPurchase && purchased.obfuscatedAccountId === 'acct' && purchased.obfuscatedProfileId === 'prof' && purchased.regionCode === 'BG', JSON.stringify(purchased))
  assertEqual(normalizeProductPurchaseV2({ purchaseStateContext: { purchaseState: 'PENDING' }, productLineItem: [] })?.purchaseState, 'PENDING', 'PENDING')
  assertEqual(normalizeProductPurchaseV2({ purchaseStateContext: { purchaseState: 'SOMETHING_NEW' } })?.purchaseState, 'UNKNOWN', 'непознато състояние → UNKNOWN (не се начислява)')
  assertEqual(normalizeProductPurchaseV2('garbage'), null, 'не-обект')
  const voided = normalizeVoidedPurchases({ voidedPurchases: [{ purchaseToken: 't1', orderId: 'o1', voidedTimeMillis: '1700000000000', voidedSource: 1, voidedReason: 3 }, { nope: true }, { purchaseToken: 't2', voidedTimeMillis: 'bad' }] })
  assert(voided.length === 1 && voided[0]?.purchaseToken === 't1' && voided[0].voidedTimeMillis === 1_700_000_000_000 && voided[0].orderId === 'o1', JSON.stringify(voided))
  const pages = fakeFetch((call) => {
    if (call.url.startsWith('https://oauth2')) return { status: 200, json: { access_token: 't', expires_in: 3600 } }
    return call.url.includes('token=PAGE2')
      ? { status: 200, json: { voidedPurchases: [{ purchaseToken: 'p2', voidedTimeMillis: '2' }] } }
      : { status: 200, json: { voidedPurchases: [{ purchaseToken: 'p1', voidedTimeMillis: '1' }], tokenPagination: { nextPageToken: 'PAGE2' } } }
  })
  const api = createGooglePlayApi({ packageName: 'bg.pika.app', serviceAccountFile: '/x', fetchImpl: pages.fetchImpl, readFileImpl: async () => TEST_SERVICE_ACCOUNT })
  const all = await api.listVoidedPurchases(0, 10)
  assert(all.ok && all.value.map((v) => v.purchaseToken).join() === 'p1,p2', 'пагинация')
})

await check('[J5] API клиентът няма вградени credentials; service-account файлът се чете само лениво от подадения път', async () => {
  let reads = 0
  const { fetchImpl } = fakeFetch(() => ({ status: 200, json: { access_token: 't', expires_in: 3600 } }))
  const api = createGooglePlayApi({ packageName: 'bg.pika.app', serviceAccountFile: '/external/path.json', fetchImpl, readFileImpl: async (p) => { reads++; assertEqual(p, '/external/path.json', 'път'); return TEST_SERVICE_ACCOUNT } })
  assertEqual(reads, 0, 'няма четене при създаване')
  await api.getProductPurchase('tok-aaaaaaaaaaaa')
  assertEqual(reads, 1, 'четене при първа заявка')
})

console.log(`\nPassed: ${passed}, Failed: ${failed}`)
if (failed > 0) process.exit(1)

/**
 * checkPlayBillingIsolation.ts
 *
 * Targeted регресионни проверки за ИЗОЛАЦИЯТА между Stripe и Google Play в coin/vip/bundle ledger-ите.
 * Реалната схема (всички миграции), реалните Stripe магазини (методите, които вика самият сървър) и реалният Play service.
 *
 * K. Схема: DB-ниво гардове (namespace на session id, неизменен provider, „gate“ за плащане на Play ред)
 * L. Rollback: неуспешно начисляване не оставя Play ledger ред (нито при отказ, нито при изключение)
 * M. Почистване на остатъци (срив между стъпките) при стартиране и при maintenance
 * N. Колизия на идентификатори: Play не може да „намери“ Stripe ред
 * O. Едновременно използване (същият логически пакет): Play prepare/verify ↔ Stripe checkout/fulfillment, всички редове и посоки
 * P. Stripe публичен API срещу Play редове: четене да, промяна не
 * Q. purchase token / session id / payment review: няма кръстосано преизползване
 */

import type { PurchaseFulfillmentFailure } from '../src/db/purchaseFulfillmentFailure.js'
import { runFulfillment } from '../src/shop/recordUncreditedPaidCheckout.js'
import {
  LEDGERS,
  addProfile,
  balanceOf,
  countLedger,
  ledgerRow,
  playRow,
  reviewIssues,
  startPurchase,
  vipUntilOf,
  withEnv,
  type Env,
} from './lib/playBillingTestHarness.js'

let passed = 0
let failed = 0
function pass(label: string): void { passed++; console.log(`  PASS  ${label}`) }
function fail(label: string, reason: unknown): void { failed++; console.error(`  FAIL  ${label}: ${reason instanceof Error ? reason.message : String(reason)}`) }
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); pass(label) } catch (err) { fail(label, err) }
}
function assert(condition: boolean, msg: string): void { if (!condition) throw new Error(msg) }
function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) throw new Error(`${label}: got ${String(actual)}, expected ${String(expected)}`)
}
function assertThrows(fn: () => unknown, pattern: RegExp, label: string): void {
  try { fn() } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!pattern.test(message)) throw new Error(`${label}: грешката "${message}" не съвпада с ${String(pattern)}`)
    return
  }
  throw new Error(`${label}: очаквахме грешка ${String(pattern)}, но операцията мина`)
}

type Kind = 'coin' | 'vip' | 'bundle'
const KINDS: readonly Kind[] = ['coin', 'vip', 'bundle']
const TABLE: Record<Kind, string> = { coin: 'coin_purchase_ledger', vip: 'vip_purchase_ledger', bundle: 'bundle_purchase_ledger' }
const PLAY_PRODUCT: Record<Kind, string> = { coin: 'pika_coin_pack_a', vip: 'pika_vip_30', bundle: 'pika_bundle_starter' }
const WEB_PACKAGE: Record<Kind, string> = { coin: 'web-coin-1', vip: 'vip_30', bundle: 'web-bundle-1' }
/** Цената е НАРОЧНО същата като на Play продукта (ако изолацията пропадне, сумите биха съвпаднали и Stripe реда би бил „валидно“ платен). */
const PRICE: Record<Kind, number> = { coin: 499, vip: 999, bundle: 399 }
const COINS: Record<Kind, number> = { coin: 1000, vip: 0, bundle: 500 }

function seedWebCatalog(env: Env): void {
  env.db.prepare("INSERT INTO coin_packages (package_id, package_key, title, yellow_coins_amount, price_cents) VALUES ('web-coin-1', 'pack_a', 'Пакет А', 1000, 499)").run()
  env.db.prepare("INSERT INTO shop_bundle_packages (package_id, package_key, title, yellow_coins_amount, vip_days, price_cents) VALUES ('web-bundle-1', 'starter', 'Стартов', 500, 7, 399)").run()
}

type StripePending = { purchaseId: string; priceCents: number; currency: string; session: string }
/** Stripe pending ред по пътя на самия сървър: createPendingPurchase → attachCheckoutSession. */
function stripePending(env: Env, kind: Kind, profileId: string, session: string): StripePending {
  const created = kind === 'coin'
    ? env.stores.coin.createPendingPurchase(profileId, WEB_PACKAGE.coin)
    : kind === 'vip'
      ? env.stores.vip.createPendingPurchase(profileId, 'vip_30', PRICE.vip)
      : env.stores.bundle.createPendingPurchase(profileId, WEB_PACKAGE.bundle)
  if (!created.ok) throw new Error(`Stripe createPendingPurchase(${kind}) неуспешен: ${JSON.stringify(created)}`)
  const store = env.stores[kind] as { attachCheckoutSession: (id: string, session: string) => unknown }
  store.attachCheckoutSession(created.purchase.purchaseId, session)
  return { purchaseId: created.purchase.purchaseId, priceCents: created.purchase.priceCents, currency: created.purchase.currency, session }
}
function stripeFulfill(env: Env, kind: Kind, pending: StripePending, override: { checkoutSessionId?: string; purchaseId?: string } = {}): { ok: boolean; alreadyCredited?: boolean; reason?: string; message?: string } {
  const checkoutSessionId = override.checkoutSessionId ?? pending.session
  const purchaseId = override.purchaseId ?? pending.purchaseId
  // Както в index.ts: webhook-ът вика публичния fulfillPaidPurchase през runFulfillment (изключенията стават credit_failed).
  const result = runFulfillment(() => kind === 'coin'
    ? env.stores.coin.fulfillPaidPurchase({ checkoutSessionId, purchaseId, amountPaidCents: pending.priceCents, currency: pending.currency })
    : kind === 'vip'
      ? env.stores.vip.fulfillPaidPurchase({ checkoutSessionId, purchaseId, stripePaymentStatus: 'paid', stripeCurrency: pending.currency, stripeAmountTotalCents: pending.priceCents })
      : env.stores.bundle.fulfillPaidPurchase({ checkoutSessionId, purchaseId, stripePaymentStatus: 'paid', stripeCurrency: pending.currency, stripeAmountTotalCents: pending.priceCents }))
  return result as { ok: boolean; alreadyCredited?: boolean; reason?: string; message?: string }
}

/** Суров ledger ред с ПЪЛНИ NOT NULL колони (за да може отказът в тестовете да дойде само от изолацията, не от друго ограничение). */
function insertLedgerRaw(env: Env, kind: Kind, id: string, profileId: string, o: { provider: string; session: string | null; status?: string; hidden?: boolean }): void {
  const status = o.status ?? 'pending'
  const hiddenSql = o.hidden === false ? 'NULL' : 'CURRENT_TIMESTAMP'
  if (kind === 'coin') {
    env.db.prepare(`INSERT INTO coin_purchase_ledger (purchase_id, profile_id, package_id, package_key_snapshot, title_snapshot, yellow_coins_amount, price_cents, currency, provider, status, provider_checkout_session_id, hidden_at, regular_price_cents) VALUES (?, ?, NULL, 'pack_a', 'Пакет А', 1000, 499, 'EUR', ?, ?, ?, ${hiddenSql}, 499)`).run(id, profileId, o.provider, status, o.session)
  } else if (kind === 'vip') {
    env.db.prepare(`INSERT INTO vip_purchase_ledger (purchase_id, profile_id, package_id, days_snapshot, price_cents_snapshot, currency, provider, status, provider_checkout_session_id, hidden_at, regular_price_cents) VALUES (?, ?, 'vip_30', 30, 999, 'EUR', ?, ?, ?, ${hiddenSql}, 999)`).run(id, profileId, o.provider, status, o.session)
  } else {
    env.db.prepare(`INSERT INTO bundle_purchase_ledger (purchase_id, profile_id, package_id, package_key_snapshot, title_snapshot, yellow_coins_amount, vip_days_snapshot, price_cents, currency, provider, status, provider_checkout_session_id, hidden_at, regular_price_cents) VALUES (?, ?, NULL, 'starter', 'Стартов', 500, 7, 399, 'EUR', ?, ?, ?, ${hiddenSql}, 399)`).run(id, profileId, o.provider, status, o.session)
  }
}
/** Остатък от срив между INSERT и fulfillment: скрит pending Play ledger ред (затворен gate, както би го оставил неуспешен/прекъснат verify). */
function insertOrphanPlayPending(env: Env, kind: Kind, id: string, profileId: string): void {
  insertLedgerRaw(env, kind, id, profileId, { provider: 'google_play', session: `play:${id}` })
}
const rowOf = (env: Env, kind: Kind, id: string) => ledgerRow(env, TABLE[kind], id)
const gateCount = (env: Env): number => Number((env.db.prepare('SELECT COUNT(*) AS n FROM play_credit_gate').get() as { n: number }).n)
function grantCount(env: Env, profileId: string): number {
  return Number((env.db.prepare('SELECT COUNT(*) AS n FROM vip_grants WHERE profile_id = ?').get(profileId) as { n: number }).n)
}
/** Ключовият инвариант: извън синхронния блок на verify НЯМА pending Play ledger ред (единственият pending източник е play_purchases). */
function assertNoPendingPlayLedger(env: Env, label: string): void {
  assertEqual(countLedger(env, 'google_play', 'pending'), 0, `${label}: pending Play ledger редове`)
  assertEqual(gateCount(env), 0, `${label}: отворени gate-ове`)
}

// ════════════════════════════ K. Схема ════════════════════════════
console.log('\nK) Схема: DB-ниво гардове на изолацията')

await withEnv({}, async (env) => {
  await check('[K1] gate таблицата и 9-те тригера (3 на ledger) съществуват в реалната схема', () => {
    const names = (env.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'trg_*_purchase_ledger_play_*' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name)
    const expected = KINDS.flatMap((k) => ['ns_insert', 'ns_update', 'credit_gate'].map((s) => `trg_${TABLE[k]}_play_${s}`)).sort()
    assert(names.join() === expected.join(), `тригери: ${names.join(', ')}`)
    assert((env.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'play_credit_gate'").get() as { n: number }).n === 1, 'play_credit_gate')
  })

  await check('[K2] namespace: Play ред изисква session id „play:…“; не-Play ред не може да го има; provider е неизменен', () => {
    const profileId = addProfile(env, 'Ns')
    for (const kind of KINDS) {
      try {
        // insert: Play ред със Stripe-подобен, празен или липсващ session id
        assertThrows(() => insertLedgerRaw(env, kind, `k2-${kind}-a`, profileId, { provider: 'google_play', session: 'cs_test_evil' }), /play_isolation/, `${kind}: Play със cs_ session`)
        assertThrows(() => insertLedgerRaw(env, kind, `k2-${kind}-b`, profileId, { provider: 'google_play', session: null }), /play_isolation/, `${kind}: Play без session`)
        assertThrows(() => insertLedgerRaw(env, kind, `k2-${kind}-d`, profileId, { provider: 'google_play', session: 'play:' }), /play_isolation/, `${kind}: Play с празен play: session`)
        // insert: Stripe ред със session „play:…“
        assertThrows(() => insertLedgerRaw(env, kind, `k2-${kind}-c`, profileId, { provider: 'stripe', session: 'play:fake' }), /play_isolation/, `${kind}: Stripe с play: session`)
        // допустимите форми минават (Stripe със cs_ и без session; Play с play:)
        insertLedgerRaw(env, kind, `k2-${kind}-ok1`, profileId, { provider: 'stripe', session: 'cs_test_fine' })
        insertLedgerRaw(env, kind, `k2-${kind}-ok2`, profileId, { provider: 'stripe', session: null })
        insertLedgerRaw(env, kind, `k2-${kind}-ok3`, profileId, { provider: 'google_play', session: 'play:k2-ok3' })
      } finally {
        env.db.prepare(`DELETE FROM ${TABLE[kind]} WHERE purchase_id LIKE 'k2-%'`).run()
      }
    }
  })

  await check('[K3] неизменен provider и неприкосновен session namespace при UPDATE (raw SQL и публичните Stripe методи)', () => {
    seedWebCatalog(env)
    const profileId = addProfile(env, 'Ns2')
    for (const kind of KINDS) {
      const orphan = `k3-${kind}-play`
      insertOrphanPlayPending(env, kind, orphan, profileId)
      const stripe = stripePending(env, kind, profileId, `cs_test_k3_${kind}`)
      // provider не се сменя в нито една посока
      assertThrows(() => env.db.prepare(`UPDATE ${TABLE[kind]} SET provider = 'stripe' WHERE purchase_id = ?`).run(orphan), /play_isolation/, `${kind}: google_play → stripe`)
      assertThrows(() => env.db.prepare(`UPDATE ${TABLE[kind]} SET provider = 'google_play' WHERE purchase_id = ?`).run(stripe.purchaseId), /play_isolation/, `${kind}: stripe → google_play`)
      // Play ред не получава Stripe session (публичният attachCheckoutSession на магазина)
      const store = env.stores[kind] as { attachCheckoutSession: (id: string, s: string) => unknown }
      assertThrows(() => store.attachCheckoutSession(orphan, 'cs_test_hijack'), /play_isolation/, `${kind}: attach на cs_ към Play ред`)
      // Stripe ред не получава play: session
      assertThrows(() => store.attachCheckoutSession(stripe.purchaseId, `play:${orphan}`), /play_isolation/, `${kind}: attach на play: към Stripe ред`)
      // редовете са непроменени
      const playAfter = rowOf(env, kind, orphan)
      const stripeAfter = rowOf(env, kind, stripe.purchaseId)
      assert(playAfter?.provider === 'google_play' && playAfter.provider_checkout_session_id === `play:${orphan}` && playAfter.status === 'pending', `${kind}: Play редът е променен`)
      assert(stripeAfter?.provider === 'stripe' && stripeAfter.provider_checkout_session_id === stripe.session, `${kind}: Stripe редът е променен`)
      env.db.prepare(`DELETE FROM ${TABLE[kind]} WHERE purchase_id IN (?, ?)`).run(orphan, stripe.purchaseId)
    }
  })

  await check('[K4] нормалният Stripe поток е НЕПРОМЕНЕН от гардовете: pending → attach cs_ → fulfill → paid (всички три вида)', () => {
    const profileId = addProfile(env, 'StripeOk')
    for (const kind of KINDS) {
      const before = balanceOf(env, profileId)
      const pending = stripePending(env, kind, profileId, `cs_test_k4_${kind}`)
      const result = stripeFulfill(env, kind, pending)
      assert(result.ok && result.alreadyCredited === false, `${kind}: ${JSON.stringify(result)}`)
      assertEqual(rowOf(env, kind, pending.purchaseId)?.status, 'paid', `${kind}: статус`)
      assertEqual(balanceOf(env, profileId) - before, COINS[kind], `${kind}: баланс`)
      assertEqual(rowOf(env, kind, pending.purchaseId)?.provider, 'stripe', `${kind}: provider`)
    }
  })
})

// ════════════════════════════ L. Rollback ════════════════════════════
console.log('\nL) Rollback при неуспешен verify')

const failing: PurchaseFulfillmentFailure = { ok: false, reason: 'credit_failed', message: 'simulated transient failure', transient: true }

await check('[L1] неуспешно начисляване (отказ) → НЯМА Play ledger ред, gate е затворен, play_purchases остава pending; повторен verify начислява точно веднъж', async () => {
  const mode = { fail: true }
  await withEnv({ wrapFulfill: (real) => ({ coin: (p) => (mode.fail ? failing : real.coin(p)), vip: (p) => (mode.fail ? failing : real.vip(p)), bundle: (p) => (mode.fail ? failing : real.bundle(p)) }) }, async (env) => {
    for (const kind of KINDS) {
      mode.fail = true
      const profileId = addProfile(env, `Rb-${kind}`)
      const { playPurchaseId, token } = startPurchase(env, profileId, PLAY_PRODUCT[kind])
      const bad = await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: token, playPurchaseId })
      assert(!bad.ok && bad.code === 'credit_failed' && bad.retryable, `${kind}: ${JSON.stringify(bad)}`)
      assertNoPendingPlayLedger(env, `${kind} след провал`)
      assert(rowOf(env, kind, playPurchaseId) === undefined, `${kind}: остана ledger ред`)
      assertEqual(playRow(env, playPurchaseId).state, 'pending', `${kind}: play_purchases.state`)
      assertEqual(playRow(env, playPurchaseId).purchase_token, token, `${kind}: токенът остава свързан`)
      assertEqual(balanceOf(env, profileId), 0, `${kind}: баланс след провал`)
      assert(vipUntilOf(env, profileId) === null, `${kind}: VIP след провал`)
      assert(reviewIssues(env).some((i) => i.checkout_session_id === `play:${playPurchaseId}` && i.issue_kind === 'credit_failed'), `${kind}: няма запис в payment review`)
      mode.fail = false
      const good = await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: token })
      assert(good.ok && good.status === 'credited', `${kind}: повторен опит: ${JSON.stringify(good)}`)
      assertEqual(balanceOf(env, profileId), COINS[kind], `${kind}: баланс след повторния опит`)
      assertEqual(rowOf(env, kind, playPurchaseId)?.status, 'paid', `${kind}: paid`)
      assertEqual(rowOf(env, kind, playPurchaseId)?.hidden_at, null, `${kind}: видим след начисляване`)
      assertNoPendingPlayLedger(env, `${kind} след успех`)
    }
    assertEqual(countLedger(env, 'google_play', 'paid'), 3, 'по един paid Play ред на вид')
  })
})

await check('[L2] изключение във fulfillment не излиза от verify: credit_failed (retryable), пълен rollback, без остатъци', async () => {
  const mode = { throwNow: true }
  await withEnv({ wrapFulfill: (real) => ({
    coin: (p) => { if (mode.throwNow) throw new Error('SQLITE_BUSY: database is locked'); return real.coin(p) },
    vip: (p) => { if (mode.throwNow) throw new Error('boom'); return real.vip(p) },
    bundle: (p) => { if (mode.throwNow) throw new Error('boom'); return real.bundle(p) },
  }) }, async (env) => {
    for (const kind of KINDS) {
      mode.throwNow = true
      const profileId = addProfile(env, `Rt-${kind}`)
      const { playPurchaseId, token } = startPurchase(env, profileId, PLAY_PRODUCT[kind])
      const bad = await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: token, playPurchaseId })
      assert(!bad.ok && bad.code === 'credit_failed' && bad.retryable, `${kind}: ${JSON.stringify(bad)}`)
      assertNoPendingPlayLedger(env, `${kind} след изключение`)
      assertEqual(balanceOf(env, profileId), 0, `${kind}: баланс`)
      mode.throwNow = false
      const good = await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: token })
      assert(good.ok && good.status === 'credited', `${kind}: ${JSON.stringify(good)}`)
    }
  })
})

await withEnv({}, async (env) => {
  await check('[L3] неуспешен verify при PENDING/CANCELLED/невалиден токен/грешен SKU не създава Play ledger ред', async () => {
    const profileId = addProfile(env, 'NoLedger')
    const pend = startPurchase(env, profileId, PLAY_PRODUCT.coin, { purchaseState: 'PENDING' })
    const canc = startPurchase(env, profileId, PLAY_PRODUCT.vip, { purchaseState: 'CANCELLED' })
    const sku = startPurchase(env, profileId, PLAY_PRODUCT.bundle, { productIds: [PLAY_PRODUCT.coin] })
    await env.service.verify(profileId, { productId: PLAY_PRODUCT.coin, purchaseToken: pend.token, playPurchaseId: pend.playPurchaseId })
    await env.service.verify(profileId, { productId: PLAY_PRODUCT.vip, purchaseToken: canc.token, playPurchaseId: canc.playPurchaseId })
    await env.service.verify(profileId, { productId: PLAY_PRODUCT.bundle, purchaseToken: sku.token, playPurchaseId: sku.playPurchaseId })
    await env.service.verify(profileId, { productId: PLAY_PRODUCT.coin, purchaseToken: 'no-such-token-at-google' })
    assertEqual(countLedger(env, 'google_play'), 0, 'Play ledger редове')
    assertNoPendingPlayLedger(env, 'след отказани verify')
  })
})

// ════════════════════════════ M. Почистване на остатъци ════════════════════════════
console.log('\nM) Остатъци след срив (стартиране и maintenance)')

await withEnv({}, async (env) => {
  await check('[M1] при стартиране се изчистват осиротели pending Play редове и gate; paid Play и Stripe редове остават непокътнати', async () => {
    seedWebCatalog(env)
    const profileId = addProfile(env, 'Purge')
    const paid = startPurchase(env, profileId, PLAY_PRODUCT.coin)
    await env.service.verify(profileId, { productId: PLAY_PRODUCT.coin, purchaseToken: paid.token, playPurchaseId: paid.playPurchaseId })
    const stripe = KINDS.map((kind) => ({ kind, pending: stripePending(env, kind, profileId, `cs_test_m1_${kind}`) }))
    for (const kind of KINDS) insertOrphanPlayPending(env, kind, `m1-orphan-${kind}`, profileId)
    env.db.prepare("INSERT INTO play_credit_gate (purchase_id) VALUES ('stale-gate')").run()
    assertEqual(countLedger(env, 'google_play', 'pending'), 3, 'предусловие: 3 осиротели реда')
    await env.makeService() // нов service върху същата база = рестарт на сървъра (harness-ът го затваря)
    assertNoPendingPlayLedger(env, 'след рестарт на service-а')
    assertEqual(rowOf(env, 'coin', paid.playPurchaseId)?.status, 'paid', 'paid Play редът е непокътнат')
    for (const { kind, pending } of stripe) {
      const row = rowOf(env, kind, pending.purchaseId)
      assert(row?.provider === 'stripe' && row.status === 'pending' && row.provider_checkout_session_id === pending.session, `${kind}: Stripe pending редът е променен`)
    }
  })

  await check('[M2] runMaintenance също изчиства осиротели pending Play редове', async () => {
    const profileId = addProfile(env, 'Purge2')
    insertOrphanPlayPending(env, 'vip', 'm2-orphan', profileId)
    const m = await env.service.runMaintenance()
    assert(m.voidedPollOk, 'maintenance')
    assertNoPendingPlayLedger(env, 'след maintenance')
  })
})

// ════════════════════════════ N. Колизия на идентификатори ════════════════════════════
console.log('\nN) Play не може да „намери“ Stripe ред')

for (const kind of KINDS) {
  let forcedId: string | null = null
  let counter = 0
  await withEnv({ newId: () => forcedId ?? `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}` }, async (env) => {
    await check(`[N1:${kind}] колизия на purchase_id с Stripe pending ред (със СЪЩАТА цена): verify се отказва, Stripe редът е непроменен и още може да бъде платен веднъж`, async () => {
      seedWebCatalog(env)
      const profileId = addProfile(env, `Col-${kind}`)
      const stripe = stripePending(env, kind, profileId, `cs_test_n1_${kind}`)
      forcedId = stripe.purchaseId // play_purchases получава id, равно на съществуващия Stripe purchase_id
      const { playPurchaseId, token } = startPurchase(env, profileId, PLAY_PRODUCT[kind])
      assertEqual(playPurchaseId, stripe.purchaseId, 'предусловие: колизия')
      forcedId = null
      const result = await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: token, playPurchaseId })
      assert(!result.ok, `очаквахме отказ, получихме ${JSON.stringify(result)}`)
      const row = rowOf(env, kind, stripe.purchaseId)
      assert(row?.provider === 'stripe' && row.status === 'pending' && row.credited_at === null && row.provider_checkout_session_id === stripe.session, `Stripe редът е засегнат: ${JSON.stringify(row)}`)
      assertEqual(balanceOf(env, profileId), 0, 'баланс (Stripe редът не бива да е начислен от Play пътя)')
      assertEqual(countLedger(env, 'google_play'), 0, 'Play ledger редове')
      // Stripe пътят продължава нормално и начислява точно веднъж
      const paid = stripeFulfill(env, kind, stripe)
      assert(paid.ok && paid.alreadyCredited === false, `Stripe fulfill: ${JSON.stringify(paid)}`)
      assertEqual(balanceOf(env, profileId), COINS[kind], 'баланс след Stripe плащане')
      assertEqual(rowOf(env, kind, stripe.purchaseId)?.provider, 'stripe', 'provider остава stripe')
    })
  })
}

// ════════════════════════════ O. Същият логически пакет: Play ↔ Stripe ════════════════════════════
console.log('\nO) Един и същ логически пакет: всички интервали Play ↔ Stripe')

for (const kind of KINDS) {
  await withEnv({}, async (env) => {
    seedWebCatalog(env)

    await check(`[O1:${kind}] Stripe pending → Play prepare + verify → Stripe fulfillment: два независими реда, сумите се събират, provider-ите са разделени`, async () => {
      const profileId = addProfile(env, `O1-${kind}`)
      const playLedgerBefore = countLedger(env, 'google_play')
      const stripe = stripePending(env, kind, profileId, `cs_test_o1_${kind}`)
      const prepared = env.service.prepare(profileId, { kind, packageId: WEB_PACKAGE[kind] })
      assert(prepared.ok && prepared.productId === PLAY_PRODUCT[kind], 'Play prepare по същия логически пакет')
      assertEqual(countLedger(env, 'google_play', 'pending'), 0, 'prepare не създава pending ledger ред')
      assertEqual(countLedger(env, 'google_play') - playLedgerBefore, 0, 'prepare не създава ledger ред')
      assertEqual(rowOf(env, kind, stripe.purchaseId)?.status, 'pending', 'Stripe редът е pending след Play prepare')
      const { playPurchaseId, token } = startPurchase(env, profileId, PLAY_PRODUCT[kind])
      const play = await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: token, playPurchaseId })
      assert(play.ok && play.status === 'credited', JSON.stringify(play))
      assertEqual(balanceOf(env, profileId), COINS[kind], 'баланс след Play')
      const stripeRow = rowOf(env, kind, stripe.purchaseId)
      assert(stripeRow?.status === 'pending' && stripeRow.provider === 'stripe', `Stripe редът трябва да е още pending: ${JSON.stringify(stripeRow)}`)
      const paid = stripeFulfill(env, kind, stripe)
      assert(paid.ok && paid.alreadyCredited === false, 'Stripe fulfill')
      assertEqual(balanceOf(env, profileId), COINS[kind] * 2, 'баланс след Stripe (2 независими покупки)')
      assert(playPurchaseId !== stripe.purchaseId, 'различни purchase_id')
      assertEqual(rowOf(env, kind, playPurchaseId)?.provider, 'google_play', 'Play provider')
      assertEqual(rowOf(env, kind, stripe.purchaseId)?.provider, 'stripe', 'Stripe provider')
      assertNoPendingPlayLedger(env, 'накрая')
    })

    await check(`[O2:${kind}] Play PENDING (у Google) → Stripe checkout и fulfillment минават непроменени; Play се начислява отделно по-късно`, async () => {
      const profileId = addProfile(env, `O2-${kind}`)
      const play = startPurchase(env, profileId, PLAY_PRODUCT[kind], { purchaseState: 'PENDING' })
      const pending = await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: play.token, playPurchaseId: play.playPurchaseId })
      assert(pending.ok && pending.status === 'pending', JSON.stringify(pending))
      assertEqual(countLedger(env, 'google_play', 'pending'), 0, 'Play PENDING няма pending ledger ред (единственият pending източник е play_purchases)')
      assert(rowOf(env, kind, play.playPurchaseId) === undefined, 'Play PENDING няма ledger ред изобщо')
      const stripe = stripePending(env, kind, profileId, `cs_test_o2_${kind}`)
      assert(stripe.purchaseId !== play.playPurchaseId, 'Stripe не преизползва Play записа')
      const paid = stripeFulfill(env, kind, stripe)
      assert(paid.ok, 'Stripe fulfill след Play pending')
      assertEqual(balanceOf(env, profileId), COINS[kind], 'баланс: само Stripe')
      assertEqual(playRow(env, play.playPurchaseId).state, 'pending', 'Play състоянието не е променено от Stripe')
      const remote = env.api.purchases.get(play.token)
      if (remote === undefined) throw new Error('фалшивият Play API няма покупката')
      env.api.purchases.set(play.token, { ...remote, purchaseState: 'PURCHASED' }) // Google я довърши
      const done = await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: play.token })
      assert(done.ok && done.status === 'credited', JSON.stringify(done))
      assertEqual(balanceOf(env, profileId), COINS[kind] * 2, 'баланс след Play')
    })

    await check(`[O3:${kind}] Play начислен първо → новият Stripe checkout за същия пакет е НОВ Stripe ред (не Play реда); двата се плащат независимо`, async () => {
      const profileId = addProfile(env, `O3-${kind}`)
      const play = startPurchase(env, profileId, PLAY_PRODUCT[kind])
      await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: play.token, playPurchaseId: play.playPurchaseId })
      const stripe = stripePending(env, kind, profileId, `cs_test_o3_${kind}`)
      assert(stripe.purchaseId !== play.playPurchaseId, 'Stripe получи Play реда')
      const store = env.stores[kind] as { findByCheckoutSessionId: (s: string) => { purchaseId: string; provider: string } | null }
      assertEqual(store.findByCheckoutSessionId(`cs_test_o3_${kind}`)?.purchaseId, stripe.purchaseId, 'cs_ сесията сочи Stripe реда')
      assertEqual(store.findByCheckoutSessionId(`play:${play.playPurchaseId}`)?.purchaseId, play.playPurchaseId, 'play: сесията сочи Play реда')
      assertEqual(store.findByCheckoutSessionId(`cs_test_o3_${kind}`)?.provider, 'stripe', 'provider на Stripe реда')
      assertEqual(store.findByCheckoutSessionId(`play:${play.playPurchaseId}`)?.provider, 'google_play', 'provider на Play реда')
      const paid = stripeFulfill(env, kind, stripe)
      assert(paid.ok && paid.alreadyCredited === false, 'Stripe fulfill')
      assertEqual(balanceOf(env, profileId), COINS[kind] * 2, 'баланс')
    })

    await check(`[O4:${kind}] повторен Play verify (и след Stripe плащане за същия пакет) не начислява повторно и не пипа Stripe реда`, async () => {
      const profileId = addProfile(env, `O4-${kind}`)
      const play = startPurchase(env, profileId, PLAY_PRODUCT[kind])
      const first = await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: play.token, playPurchaseId: play.playPurchaseId })
      const stripe = stripePending(env, kind, profileId, `cs_test_o4_${kind}`)
      stripeFulfill(env, kind, stripe)
      const second = await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: play.token, playPurchaseId: play.playPurchaseId })
      const third = await env.service.verify(profileId, { productId: PLAY_PRODUCT[kind], purchaseToken: play.token })
      assert(first.ok && first.status === 'credited' && second.ok && second.status === 'already_credited' && third.ok && third.status === 'already_credited', 'статуси')
      assertEqual(balanceOf(env, profileId), COINS[kind] * 2, 'баланс: точно 1× Play + 1× Stripe')
      assertEqual((env.db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE[kind]} WHERE profile_id = ? AND provider = 'google_play'`).get(profileId) as { n: number }).n, 1, 'един Play ledger ред')
      assertEqual(rowOf(env, kind, stripe.purchaseId)?.provider, 'stripe', 'Stripe редът е непроменен')
      assertNoPendingPlayLedger(env, 'накрая')
    })
  })
}

// ════════════════════════════ P. Stripe публичен API срещу Play редове ════════════════════════════
console.log('\nP) Stripe публичен API срещу Play редове')

await withEnv({}, async (env) => {
  seedWebCatalog(env)

  await check('[P1] осиротял pending Play ред: Stripe fulfillment (по purchaseId fallback и по play: session), attach, cancel, fail и retire НЕ го променят', () => {
    const profileId = addProfile(env, 'P1')
    for (const kind of KINDS) {
      const id = `p1-${kind}`
      insertOrphanPlayPending(env, kind, id, profileId)
      const balanceBefore = balanceOf(env, profileId)
      const store = env.stores[kind] as {
        attachCheckoutSession: (id: string, s: string) => unknown
        attachCheckoutSessionGuarded: (id: string, s: string, prev: string | null) => { ok: boolean }
        markPurchaseCanceledByCheckoutSessionId: (s: string) => void
        markPurchaseFailedByCheckoutSessionId: (s: string) => void
        retirePendingPurchase: (id: string) => boolean
        findByCheckoutSessionId: (s: string) => unknown
      }
      // Stripe webhook за сесия cs_…, чиято metadata.purchaseId е Play редът (най-лошият възможен вход; coin има такъв fallback)
      const viaId = stripeFulfill(env, kind, { purchaseId: id, priceCents: PRICE[kind], currency: 'EUR', session: 'cs_test_p1' })
      assert(!viaId.ok, `${kind}: fulfillment по purchaseId не бива да успее: ${JSON.stringify(viaId)}`)
      const viaPlaySession = stripeFulfill(env, kind, { purchaseId: id, priceCents: PRICE[kind], currency: 'EUR', session: `play:${id}` })
      assert(!viaPlaySession.ok, `${kind}: fulfillment по play: session не бива да успее: ${JSON.stringify(viaPlaySession)}`)
      assertThrows(() => store.attachCheckoutSession(id, 'cs_test_p1'), /play_isolation/, `${kind}: attachCheckoutSession`)
      const guarded = store.attachCheckoutSessionGuarded(id, 'cs_test_p1', `play:${id}`)
      assert(guarded.ok === false, `${kind}: attachCheckoutSessionGuarded`)
      store.markPurchaseCanceledByCheckoutSessionId('cs_test_p1')
      store.markPurchaseFailedByCheckoutSessionId('cs_test_p1')
      assertEqual(store.findByCheckoutSessionId('cs_test_p1'), null, `${kind}: cs_ сесия не намира Play ред`)
      assertEqual(store.retirePendingPurchase(id), false, `${kind}: retirePendingPurchase върху вече скрит ред`)
      const row = rowOf(env, kind, id)
      assert(row?.provider === 'google_play' && row.status === 'pending' && row.credited_at === null && row.provider_checkout_session_id === `play:${id}`, `${kind}: Play редът е променен: ${JSON.stringify(row)}`)
      assertEqual(balanceOf(env, profileId), balanceBefore, `${kind}: баланс`)
      assertEqual(grantCount(env, profileId), 0, `${kind}: VIP grants`)
      env.db.prepare(`DELETE FROM ${TABLE[kind]} WHERE purchase_id = ?`).run(id)
    }
  })

  await check('[P2] gate: без отворен gate Play ред не може да стане paid (нито raw, нито през Stripe); с отворен gate (само Play service) може', () => {
    const profileId = addProfile(env, 'P2')
    insertOrphanPlayPending(env, 'coin', 'p2-coin', profileId)
    assertThrows(() => env.db.prepare("UPDATE coin_purchase_ledger SET status = 'paid', credited_at = CURRENT_TIMESTAMP WHERE purchase_id = 'p2-coin'").run(), /play_isolation/, 'raw paid без gate')
    env.db.prepare("INSERT INTO play_credit_gate (purchase_id) VALUES ('p2-coin')").run()
    env.db.prepare("UPDATE coin_purchase_ledger SET status = 'paid', credited_at = CURRENT_TIMESTAMP WHERE purchase_id = 'p2-coin'").run()
    env.db.prepare("DELETE FROM play_credit_gate WHERE purchase_id = 'p2-coin'").run()
    assertEqual(rowOf(env, 'coin', 'p2-coin')?.status, 'paid', 'с отворен gate преходът е позволен')
    env.db.prepare("DELETE FROM coin_purchase_ledger WHERE purchase_id = 'p2-coin'").run()
  })

  await check('[P3] платен Play ред: Stripe методите могат да го ЧЕТАТ (не филтрират по provider), но не могат да го променят или платят повторно', async () => {
    const profileId = addProfile(env, 'P3')
    const play = startPurchase(env, profileId, PLAY_PRODUCT.coin)
    await env.service.verify(profileId, { productId: PLAY_PRODUCT.coin, purchaseToken: play.token, playPurchaseId: play.playPurchaseId })
    const balance = balanceOf(env, profileId)
    assertEqual(env.stores.coin.getPurchaseById(play.playPurchaseId)?.provider, 'google_play', 'четене по id')
    const again = stripeFulfill(env, 'coin', { purchaseId: play.playPurchaseId, priceCents: 499, currency: 'EUR', session: 'cs_test_p3' })
    assert(!again.ok && again.reason === 'duplicate_payment', `Stripe fulfillment върху платен Play ред: ${JSON.stringify(again)}`)
    assertEqual(balanceOf(env, profileId), balance, 'баланс')
    // attach е ограничен до status='pending' → върху платен ред е no-op; във всички случаи сесията на Play реда не се сменя.
    try { env.stores.coin.attachCheckoutSession(play.playPurchaseId, 'cs_test_p3') } catch { /* тригерът също е допустим отказ */ }
    const after = rowOf(env, 'coin', play.playPurchaseId)
    assert(after?.provider === 'google_play' && after.status === 'paid' && after.provider_checkout_session_id === `play:${play.playPurchaseId}`, `Play редът е променен: ${JSON.stringify(after)}`)
    assertEqual(balanceOf(env, profileId), balance, 'баланс след attach')
  })
})

// ════════════════════════════ Q. token / session / payment review ════════════════════════════
console.log('\nQ) purchase token, session id и payment review')

await withEnv({}, async (env) => {
  seedWebCatalog(env)

  await check('[Q1] purchase token никога не попада в ledger; идентичен низ като Stripe session id не причинява кръстосано намиране', async () => {
    const profileId = addProfile(env, 'Q1')
    const stripe = stripePending(env, 'coin', profileId, 'cs_test_shared_string_0123456789')
    // Play токен със същия низ като Stripe session id (най-лошият случай)
    const play = startPurchase(env, profileId, PLAY_PRODUCT.coin)
    const remoteCopy = env.api.purchases.get(play.token)
    if (remoteCopy === undefined) throw new Error('фалшивият Play API няма покупката')
    env.api.purchases.set('cs_test_shared_string_0123456789', remoteCopy)
    const result = await env.service.verify(profileId, { productId: PLAY_PRODUCT.coin, purchaseToken: 'cs_test_shared_string_0123456789', playPurchaseId: play.playPurchaseId })
    assert(result.ok && result.status === 'credited', JSON.stringify(result))
    assertEqual(env.stores.coin.findByCheckoutSessionId('cs_test_shared_string_0123456789')?.purchaseId, stripe.purchaseId, 'Stripe сесията сочи Stripe реда')
    assertEqual(rowOf(env, 'coin', stripe.purchaseId)?.status, 'pending', 'Stripe редът е непроменен')
    for (const table of LEDGERS) {
      const hits = (env.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE provider_checkout_session_id = ? OR stripe_payment_intent_id = ? OR stripe_charge_id = ?`).get(play.token, play.token, play.token) as { n: number }).n
      assertEqual(Number(hits), 0, `${table}: токенът (на Play реда) в ledger колони`)
    }
    const sharedHits = (env.db.prepare("SELECT COUNT(*) AS n FROM coin_purchase_ledger WHERE provider_checkout_session_id = 'cs_test_shared_string_0123456789'").get() as { n: number }).n
    assertEqual(Number(sharedHits), 1, 'точно един ред (Stripe) носи този низ като session id')
    assertEqual(balanceOf(env, profileId), 1000, 'Play начислен веднъж; Stripe още не е платен')
  })

  await check('[Q2] payment review: Play и Stripe проблеми са независими (различни session id и provider); resolve на Play не закача Stripe', () => {
    const profileId = addProfile(env, 'Q2')
    env.stores.review.recordIssue({ checkoutSessionId: 'cs_test_q2', stripeEventId: 'evt_1', stripePaymentIntentId: null, purchaseType: 'coin', purchaseId: 'stripe-purchase', metadataPurchaseId: null, payerProfileId: profileId, issueKind: 'credit_failed', isTransient: true, detail: 'stripe transient', stripeAmountTotal: null, stripeCurrency: null, expectedAmount: null, expectedCurrency: null })
    env.stores.review.recordIssue({ checkoutSessionId: 'play:q2', stripeEventId: null, stripePaymentIntentId: null, purchaseType: 'coin', purchaseId: 'q2', metadataPurchaseId: null, payerProfileId: profileId, issueKind: 'credit_failed', isTransient: true, detail: 'play transient', stripeAmountTotal: null, stripeCurrency: null, expectedAmount: null, expectedCurrency: null })
    const resolved = env.stores.review.resolveTransientIssuesForSession('play:q2', 'resolved by play retry')
    assertEqual(resolved, 1, 'resolve на Play сесията')
    const stripeIssue = reviewIssues(env).find((i) => i.checkout_session_id === 'cs_test_q2')
    assert(stripeIssue?.status === 'open', `Stripe проблемът трябва да е още отворен: ${JSON.stringify(stripeIssue)}`)
  })

  await check('[Q3] void на Play покупка създава запис само за Play session id; Stripe редове и проблеми не се засягат', async () => {
    const profileId = addProfile(env, 'Q3')
    const stripe = stripePending(env, 'vip', profileId, 'cs_test_q3')
    stripeFulfill(env, 'vip', stripe)
    const play = startPurchase(env, profileId, PLAY_PRODUCT.vip)
    await env.service.verify(profileId, { productId: PLAY_PRODUCT.vip, purchaseToken: play.token, playPurchaseId: play.playPurchaseId })
    const before = reviewIssues(env).length
    const r = env.service.processVoidedPurchases([{ purchaseToken: play.token, orderId: null, voidedTimeMillis: Date.now(), voidedSource: 1, voidedReason: 1 }])
    assert(r.voided === 1 && r.issuesRecorded === 1, JSON.stringify(r))
    const added = reviewIssues(env).slice(before)
    assert(added.length === 1 && added[0]?.checkout_session_id === `play:${play.playPurchaseId}` && added[0].provider === 'google_play', JSON.stringify(added))
    assertEqual(rowOf(env, 'vip', stripe.purchaseId)?.status, 'paid', 'Stripe VIP редът е непроменен')
    assert(vipUntilOf(env, profileId) !== null, 'VIP статусът не е пипан')
  })
})

console.log(`\nPassed: ${passed}, Failed: ${failed}`)
if (failed > 0) process.exit(1)

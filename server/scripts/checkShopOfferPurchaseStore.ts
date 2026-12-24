/**
 * checkShopOfferPurchaseStore.ts
 *
 * „Празнични оферти“, Етап 2 — покупки на банер оферти (store ниво, реалният
 * shopOfferPurchaseStore върху мигрирана временна база):
 *   • само жълтици / само VIP / комбинирана оферта; immutable snapshot;
 *   • двойно натискане и повторна покупка на същата оферта;
 *   • кредитиране в ЕДНА транзакция; VIP от max(сега, active_until);
 *   • повторен, конкурентен (няколко процеса) webhook → кредит само веднъж;
 *   • грешна сума / валута / статус / purchaseId / непозната сесия;
 *   • прекъсване между Stripe сесията и записа на id-то (adoption);
 *   • грешка в кредитната транзакция (rollback, без частичен кредит);
 *   • изтрит профил; финансова история и статистика.
 */
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import {
  createShopOfferPurchaseStore,
  type ShopOfferPurchaseStore,
  type ShopOfferTerms,
} from '../src/shopPromotions/shopOfferPurchaseStore.js'
import { createShopPromotionService } from '../src/shopPromotions/shopPromotionService.js'
import { createShopPromotionStore, type PromotionActor, type StoreResult } from '../src/shopPromotions/shopPromotionStore.js'
import { createClock, createTempDatabase, createTestRunner, TEST_CATALOG } from './shopPromotionsTestSupport.js'

// ─── Режим „работник“: фиксира кредитирането от отделен процес (реална конкурентност) ───
const workerIndex = process.argv.indexOf('--fulfill-worker')
if (workerIndex !== -1) {
  const [dbPath, purchaseId, sessionId, amount, startAt] = process.argv.slice(workerIndex + 1)
  const store = await createShopOfferPurchaseStore(dbPath as string)
  while (Date.now() < Number(startAt)) {
    // активно изчакване до общия старт, за да се застъпят процесите
  }
  const result = store.fulfillPaidPurchase({
    checkoutSessionId: sessionId as string,
    purchaseId: purchaseId as string,
    stripePaymentStatus: 'paid',
    stripeCurrency: 'eur',
    stripeAmountTotalCents: Number(amount),
  })
  console.log(`RESULT ${JSON.stringify(result.ok ? { ok: true, alreadyCredited: result.alreadyCredited } : { ok: false, reason: result.reason, transient: result.transient ?? false })}`)
  store.close()
  process.exit(0)
}

const t = createTestRunner('checkShopOfferPurchaseStore')
const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-1', displayName: 'Админ' }
const FAKE_IMAGE = { content: Buffer.from('RIFF0000WEBPfake-image-bytes'), width: 100, height: 100 }

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
raw.exec('PRAGMA foreign_keys = ON;')
for (const id of ['admin-1', 'buyer-a', 'buyer-b', 'buyer-c', 'buyer-d', 'buyer-e', 'buyer-f', 'buyer-g', 'buyer-h']) {
  raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('${id}', '${id}', '${id}');`)
}

const clock = createClock('2027-03-01T10:00:00.000Z')
let enabled = true
const promoStore = await createShopPromotionStore(databaseFilePath, { getCatalog: () => TEST_CATALOG, now: clock.now })
const service = createShopPromotionService({
  store: promoStore, getCatalog: () => TEST_CATALOG, isEnabled: () => enabled, now: clock.now,
  hasActiveGameCommitment: () => false, setTimer: () => ({}), clearTimer: () => undefined,
})
const store: ShopOfferPurchaseStore = await createShopOfferPurchaseStore(databaseFilePath)

function ok<T>(result: StoreResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: отказ ${result.reason}: ${result.message}`)
  return result.value
}
function newOffer(name: string, coins: number, vipDays: number, priceCents: number): ShopOfferTerms {
  const created = ok(promoStore.createBannerOffer({ name, coinsAmount: coins, vipDays, priceCents }, ADMIN), `offer ${name}`)
  ok(promoStore.setBannerOfferImage(created.offerId, FAKE_IMAGE, ADMIN), 'image')
  ok(promoStore.activateBannerOffer(created.offerId, ADMIN), 'activate')
  service.invalidate()
  return termsOf(created.offerId)
}
function termsOf(offerId: string): ShopOfferTerms {
  const purchasable = service.assertOfferPurchasable(offerId)
  if (!purchasable.ok) throw new Error(`офертата не е за покупка: ${purchasable.reason}`)
  const o = purchasable.offer
  return { offerId: o.offerId, name: o.name, coinsAmount: o.coinsAmount, vipDays: o.vipDays, priceCents: o.priceCents, currency: o.currency }
}
function pending(profileId: string, offer: ShopOfferTerms, expected: number | null | undefined = offer.priceCents) {
  const result = store.createPendingPurchase(profileId, offer, expected)
  if (!result.ok) throw new Error(`createPending: ${JSON.stringify(result)}`)
  return result.purchase
}
let sessionSeq = 0
function withSession(purchaseId: string): string {
  sessionSeq += 1
  const id = `cs_test_offer_${sessionSeq}`
  store.attachCheckoutSession(purchaseId, id)
  return id
}
// profile = metadata.profileId от подписаното събитие (задължително при присъединяване на осиротяла сесия).
function fulfill(sessionId: string, purchaseId: string, amount: number, extra: Partial<{ paymentStatus: string; currency: string; profile: string }> = {}) {
  return store.fulfillPaidPurchase({
    checkoutSessionId: sessionId,
    purchaseId,
    stripePaymentStatus: extra.paymentStatus ?? 'paid',
    stripeCurrency: extra.currency ?? 'eur',
    stripeAmountTotalCents: amount,
    ...(extra.profile === undefined ? {} : { metadataProfileId: extra.profile }),
  })
}
const wallet = (profileId: string): number =>
  ((raw.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(profileId) as { b: number } | undefined)?.b) ?? 0
const vipUntil = (profileId: string): string | null =>
  ((raw.prepare('SELECT active_until AS a FROM vip_status WHERE profile_id = ?').get(profileId) as { a: string } | undefined)?.a) ?? null
const countWhere = (sql: string, ...params: Array<string | number>): number =>
  (raw.prepare(sql).get(...params) as { c: number }).c
const ledger = (purchaseId: string) =>
  raw.prepare('SELECT * FROM shop_offer_purchase_ledger WHERE purchase_id = ?').get(purchaseId) as Record<string, unknown>
const DAY = 86_400_000

const COINS_ONLY = newOffer('Само жълтици', 1_000_000, 0, 499)
const VIP_ONLY = newOffer('Само VIP', 0, 30, 799)
const COMBINED = newOffer('Комбинирана', 2_000_000, 30, 1299)

// ═══ A. Създаване, snapshot, дублиране ═══

await t.check('[1] създаване: само жълтици / само VIP / комбинирана — snapshot със сумата и съдържанието от сървъра', () => {
  const coins = pending('buyer-a', COINS_ONLY)
  t.assertEqual([coins.yellowCoinsAmount, coins.vipDays, coins.priceCents, coins.currency, coins.status, coins.offerId], [1_000_000, 0, 499, 'EUR', 'pending', COINS_ONLY.offerId], 'само жълтици')
  const vip = pending('buyer-a', VIP_ONLY)
  t.assertEqual([vip.yellowCoinsAmount, vip.vipDays, vip.priceCents], [0, 30, 799], 'само VIP')
  const both = pending('buyer-a', COMBINED)
  t.assertEqual([both.yellowCoinsAmount, both.vipDays, both.priceCents], [2_000_000, 30, 1299], 'комбинирана')
})

await t.check('[2] липсваща / различна expectedPriceCents → price_changed, БЕЗ нов ред', () => {
  const before = countWhere('SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger')
  for (const expected of [undefined, null, 1, 498, 500, 0]) {
    const result = store.createPendingPurchase('buyer-b', COINS_ONLY, expected)
    t.assert(!result.ok && 'code' in result && result.code === 'price_changed' && result.currentPriceCents === 499, `expected=${String(expected)}: ${JSON.stringify(result)}`)
    if (!result.ok && 'reason' in result) {
      t.assertEqual(result.reason, expected === undefined || expected === null ? 'expected_price_missing' : 'mismatch', `reason за ${String(expected)}`)
    }
  }
  t.assertEqual(countWhere('SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger'), before, 'без нови редове')
})

await t.check('[3] двойно натискане: втората заявка връща СЪЩИЯ pending ред (един ред)', () => {
  const first = pending('buyer-b', COMBINED)
  const second = pending('buyer-b', COMBINED)
  t.assertEqual(second.purchaseId, first.purchaseId, 'същият purchaseId')
  t.assertEqual(countWhere(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE profile_id = 'buyer-b' AND status = 'pending'`), 1, 'един ред')
})

await t.check('[4] DB защита: втори неприключен видим ред за (профил, оферта) е невъзможен; скрит е позволен', () => {
  const visible = pending('buyer-c', VIP_ONLY)
  let blocked = false
  try {
    raw.prepare(`INSERT INTO shop_offer_purchase_ledger (purchase_id, profile_id, offer_id, offer_name_snapshot, yellow_coins_amount, vip_days_snapshot, price_cents, currency, provider, status)
                 VALUES ('dup-1', 'buyer-c', ?, 'x', 0, 30, 799, 'EUR', 'stripe', 'pending')`).run(VIP_ONLY.offerId)
  } catch (error) {
    blocked = String(error).includes('UNIQUE')
  }
  t.assert(blocked, 'уникалният индекс блокира дубликата')
  t.assert(store.retirePendingPurchase(visible.purchaseId), 'retire')
  const replacement = pending('buyer-c', VIP_ONLY)
  t.assert(replacement.purchaseId !== visible.purchaseId, 'след скриване има нов ред')
})

await t.check('[5] isPurchaseOfferCurrent: актуален; неактуален при промяна на цена/съдържание или null (спряна оферта)', () => {
  const purchase = pending('buyer-d', COINS_ONLY)
  t.assert(store.isPurchaseOfferCurrent(purchase.purchaseId, COINS_ONLY), 'същите условия')
  t.assert(!store.isPurchaseOfferCurrent(purchase.purchaseId, { ...COINS_ONLY, priceCents: 399 }), 'друга цена')
  t.assert(!store.isPurchaseOfferCurrent(purchase.purchaseId, { ...COINS_ONLY, coinsAmount: 2_000_000 }), 'друго съдържание')
  t.assert(!store.isPurchaseOfferCurrent(purchase.purchaseId, { ...COINS_ONLY, vipDays: 7 }), 'друг VIP')
  t.assert(!store.isPurchaseOfferCurrent(purchase.purchaseId, null), 'офертата не се продава')
  t.assert(!store.isPurchaseOfferCurrent('няма-такава', COINS_ONLY), 'непозната покупка')
})

await t.check('[6] променена оферта: старият pending се скрива (не се cancel-ва), нов ред по новите условия; старият остава платим по СТАРАТА снимка', () => {
  const offer = newOffer('Ще се промени', 500_000, 0, 399)
  const old = pending('buyer-e', offer)
  const oldSession = withSession(old.purchaseId)
  const changed: ShopOfferTerms = { ...offer, priceCents: 599, coinsAmount: 700_000 }
  const fresh = store.createPendingPurchase('buyer-e', changed, 599)
  t.assert(fresh.ok && fresh.purchase.purchaseId !== old.purchaseId && fresh.purchase.priceCents === 599, JSON.stringify(fresh))
  const oldRow = ledger(old.purchaseId)
  t.assert(oldRow.status === 'pending' && oldRow.hidden_at !== null, 'старият е скрит, не отказан')
  // Старата Stripe сесия (стартирана по стари условия) се плаща → кредит по снимката на реда, не по новата оферта.
  const paid = fulfill(oldSession, old.purchaseId, 399)
  t.assert(paid.ok && !paid.alreadyCredited, JSON.stringify(paid))
  t.assertEqual(wallet('buyer-e'), 500_000, 'кредит по старата снимка (500 000), не по новата (700 000)')
  const wrong = fresh.ok ? fulfill(withSession(fresh.purchase.purchaseId), fresh.purchase.purchaseId, 399) : null
  t.assert(wrong !== null && !wrong.ok && wrong.reason === 'amount_mismatch', 'сума на старата оферта срещу новия ред → amount_mismatch')
})

await t.check('[7] повторна покупка на същата оферта след приключила е позволена (неограничен брой)', () => {
  const offer = newOffer('Повтаряема', 100_000, 0, 199)
  for (let i = 1; i <= 3; i += 1) {
    const purchase = pending('buyer-f', offer)
    const result = fulfill(withSession(purchase.purchaseId), purchase.purchaseId, 199)
    t.assert(result.ok && !result.alreadyCredited, `покупка ${i}: ${JSON.stringify(result)}`)
  }
  t.assertEqual(wallet('buyer-f'), 300_000, 'три отделни кредита')
  t.assertEqual(countWhere(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE profile_id = 'buyer-f' AND status = 'paid'`), 3, 'три платени реда')
})

await t.check('[8] различни профили могат да имат неприключена покупка на същата оферта', () => {
  const a = pending('buyer-g', COINS_ONLY)
  const b = pending('buyer-h', COINS_ONLY)
  t.assert(a.purchaseId !== b.purchaseId, 'отделни редове')
})

// ═══ B. Кредитиране ═══

await t.check('[9] само жълтици: портфейлът +, без VIP grant', () => {
  const purchase = pending('buyer-a', COINS_ONLY)
  const session = withSession(purchase.purchaseId)
  const before = wallet('buyer-a')
  const result = fulfill(session, purchase.purchaseId, 499)
  t.assert(result.ok && !result.alreadyCredited && result.newActiveUntil === '', JSON.stringify(result))
  t.assertEqual(wallet('buyer-a') - before, 1_000_000, 'жълтици')
  t.assertEqual(countWhere('SELECT COUNT(*) AS c FROM vip_grants WHERE offer_purchase_id = ?', purchase.purchaseId), 0, 'без VIP grant')
  const row = ledger(purchase.purchaseId)
  t.assert(row.status === 'paid' && row.credited_at !== null && row.vip_grant_id === null, 'ledger')
})

await t.check('[10] само VIP: нов VIP от сега; grant е свързан с покупката със сумата и валутата', () => {
  const purchase = pending('buyer-b', VIP_ONLY)
  const session = withSession(purchase.purchaseId)
  const startedAt = Date.now()
  const result = fulfill(session, purchase.purchaseId, 799)
  t.assert(result.ok && !result.alreadyCredited, JSON.stringify(result))
  const until = Date.parse(`${vipUntil('buyer-b')!.replace(' ', 'T')}Z`)
  t.assert(Math.abs(until - (startedAt + 30 * DAY)) < 5000, 'нов VIP = сега + 30 дни')
  const grant = raw.prepare('SELECT * FROM vip_grants WHERE offer_purchase_id = ?').get(purchase.purchaseId) as Record<string, unknown>
  t.assertEqual([grant.reason, grant.interval_unit, grant.interval_amount, grant.amount_paid_cents, grant.currency], ['purchase', 'days', 30, 799, 'EUR'], 'grant')
  t.assertEqual(ledger(purchase.purchaseId).vip_grant_id, grant.grant_id, 'ledger → grant')
  t.assertEqual(wallet('buyer-b'), 0, 'без жълтици')
})

await t.check('[11] комбинирана: жълтици + VIP в една транзакция', () => {
  const purchase = pending('buyer-c', COMBINED)
  const session = withSession(purchase.purchaseId)
  const result = fulfill(session, purchase.purchaseId, 1299)
  t.assert(result.ok && !result.alreadyCredited && result.newActiveUntil !== '', JSON.stringify(result))
  t.assertEqual(wallet('buyer-c'), 2_000_000, 'жълтици')
  t.assert(vipUntil('buyer-c') !== null, 'VIP статус')
})

await t.check('[12] активен VIP се удължава от active_until (27 + 30 = 57 дни), не от „сега“', () => {
  const future = new Date(Date.now() + 27 * DAY).toISOString().slice(0, 19).replace('T', ' ')
  raw.prepare(`INSERT INTO vip_status (profile_id, active_until) VALUES ('buyer-d', ?)`).run(future)
  const purchase = pending('buyer-d', VIP_ONLY)
  const result = fulfill(withSession(purchase.purchaseId), purchase.purchaseId, 799)
  t.assert(result.ok, JSON.stringify(result))
  const until = Date.parse(`${vipUntil('buyer-d')!.replace(' ', 'T')}Z`)
  t.assert(Math.abs(until - (Date.parse(`${future.replace(' ', 'T')}Z`) + 30 * DAY)) < 1000, 'active_until + 30 дни')
})

await t.check('[13] изтекъл VIP се удължава от „сега“', () => {
  raw.prepare(`UPDATE vip_status SET active_until = '2020-01-01 00:00:00' WHERE profile_id = 'buyer-d'`).run()
  const purchase = pending('buyer-d', VIP_ONLY)
  const startedAt = Date.now()
  t.assert(fulfill(withSession(purchase.purchaseId), purchase.purchaseId, 799).ok, 'кредит')
  const until = Date.parse(`${vipUntil('buyer-d')!.replace(' ', 'T')}Z`)
  t.assert(Math.abs(until - (startedAt + 30 * DAY)) < 5000, 'сега + 30 дни')
})

await t.check('[14] повторен webhook (същата сесия): alreadyCredited, без втори кредит и втори grant', () => {
  const purchase = pending('buyer-e', COMBINED)
  const session = withSession(purchase.purchaseId)
  const first = fulfill(session, purchase.purchaseId, 1299)
  const balance = wallet('buyer-e')
  const until = vipUntil('buyer-e')
  t.assert(first.ok && !first.alreadyCredited, 'първият кредитира')
  for (let i = 0; i < 4; i += 1) {
    const again = fulfill(session, purchase.purchaseId, 1299)
    t.assert(again.ok && again.alreadyCredited, `повторение ${i}`)
  }
  t.assertEqual(wallet('buyer-e'), balance, 'портфейл непроменен')
  t.assertEqual(vipUntil('buyer-e'), until, 'VIP непроменен')
  t.assertEqual(countWhere('SELECT COUNT(*) AS c FROM vip_grants WHERE offer_purchase_id = ?', purchase.purchaseId), 1, 'един grant')
})

await t.check('[15] грешна сума / валута / статус / purchaseId / непозната сесия → отказ, без кредит, редът остава pending', () => {
  const purchase = pending('buyer-g', COMBINED)
  const session = withSession(purchase.purchaseId)
  const base = wallet('buyer-g')
  const cases: Array<[string, ReturnType<typeof fulfill>, string]> = [
    ['по-ниска сума', fulfill(session, purchase.purchaseId, 1298), 'amount_mismatch'],
    ['по-висока сума', fulfill(session, purchase.purchaseId, 1300), 'amount_mismatch'],
    ['нулева сума', fulfill(session, purchase.purchaseId, 0), 'amount_mismatch'],
    ['друга валута', fulfill(session, purchase.purchaseId, 1299, { currency: 'usd' }), 'currency_mismatch'],
    ['payment_status unpaid', fulfill(session, purchase.purchaseId, 1299, { paymentStatus: 'unpaid' }), 'not_paid'],
    ['чужд purchaseId', fulfill(session, 'друг-purchase', 1299), 'purchase_id_mismatch'],
    ['непозната сесия', fulfill('cs_test_unknown', 'друг-purchase', 1299), 'purchase_not_found'],
    ['празна сесия', fulfill('', purchase.purchaseId, 1299), 'purchase_not_found'],
  ]
  for (const [label, result, reason] of cases) {
    t.assert(!result.ok && result.reason === reason, `${label}: ${JSON.stringify(result)}`)
  }
  t.assertEqual(wallet('buyer-g'), base, 'портфейл непроменен')
  t.assertEqual(vipUntil('buyer-g'), null, 'без VIP')
  const row = ledger(purchase.purchaseId)
  t.assert(row.status === 'pending' && row.credited_at === null, 'остава pending')
  // валутата е без значение за регистъра на малки/големи букви
  t.assert(fulfill(session, purchase.purchaseId, 1299, { currency: 'EUR' }).ok, 'EUR (главни) е валидно')
})

await t.check('[16] canceled/failed ред не се кредитира (not_creditable); късно плащане → преглед', () => {
  const canceled = pending('buyer-h', COINS_ONLY)
  const sessionCanceled = withSession(canceled.purchaseId)
  store.markPurchaseCanceledByCheckoutSessionId(sessionCanceled)
  const resultCanceled = fulfill(sessionCanceled, canceled.purchaseId, 499)
  t.assert(!resultCanceled.ok && resultCanceled.reason === 'not_creditable', JSON.stringify(resultCanceled))
  const failed = pending('buyer-h', VIP_ONLY)
  const sessionFailed = withSession(failed.purchaseId)
  store.markPurchaseFailedByCheckoutSessionId(sessionFailed)
  const resultFailed = fulfill(sessionFailed, failed.purchaseId, 799)
  t.assert(!resultFailed.ok && resultFailed.reason === 'not_creditable', JSON.stringify(resultFailed))
  t.assertEqual(wallet('buyer-h'), 0, 'без кредит')
  t.assertEqual(vipUntil('buyer-h'), null, 'без VIP')
})

await t.check('[17] прекъсване след създаване на Stripe сесията: pending без сесия + подписан webhook → сесията се присъединява и кредитира', () => {
  const offer = newOffer('Прекъсната', 250_000, 0, 299)
  const purchase = pending('buyer-a', offer) // сесия НЕ е записана (симулира срив)
  t.assertEqual(ledger(purchase.purchaseId).provider_checkout_session_id, null, 'без сесия')
  const before = wallet('buyer-a')
  const result = fulfill('cs_test_orphan_1', purchase.purchaseId, 299, { profile: 'buyer-a' })
  t.assert(result.ok && !result.alreadyCredited, JSON.stringify(result))
  t.assertEqual(wallet('buyer-a') - before, 250_000, 'кредит')
  t.assertEqual(ledger(purchase.purchaseId).provider_checkout_session_id, 'cs_test_orphan_1', 'сесията е присъединена')
})

await t.check('[18] adoption със грешна сума → отказ, без кредит; адoption НИКОГА не презаписва вече закачена друга сесия', () => {
  const offer = newOffer('Прекъсната 2', 250_000, 0, 299)
  const orphan = pending('buyer-b', offer)
  const before = wallet('buyer-b')
  const wrongAmount = fulfill('cs_test_orphan_2', orphan.purchaseId, 100, { profile: 'buyer-b' })
  t.assert(!wrongAmount.ok && wrongAmount.reason === 'amount_mismatch', JSON.stringify(wrongAmount))
  t.assertEqual(wallet('buyer-b'), before, 'без кредит')

  const attached = pending('buyer-c', offer)
  const realSession = withSession(attached.purchaseId)
  const rogue = fulfill('cs_test_rogue', attached.purchaseId, 299)
  t.assert(!rogue.ok && rogue.reason === 'purchase_not_found', `чужда сесия към реда с вече закачена сесия: ${JSON.stringify(rogue)}`)
  t.assertEqual(ledger(attached.purchaseId).provider_checkout_session_id, realSession, 'истинската сесия не е презаписана')
})

await t.check('[19] грешка в кредитната транзакция → пълен rollback (без частичен кредит, без „кредитиран“ ред); повторение успява веднъж', () => {
  const purchase = pending('buyer-f', COMBINED)
  const session = withSession(purchase.purchaseId)
  const walletBefore = wallet('buyer-f')
  const vipBefore = vipUntil('buyer-f')
  raw.exec(`CREATE TRIGGER fail_offer_grant BEFORE INSERT ON vip_grants WHEN NEW.offer_purchase_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'симулирана грешка'); END;`)
  const failed = fulfill(session, purchase.purchaseId, 1299)
  t.assert(!failed.ok && failed.reason === 'credit_failed', JSON.stringify(failed))
  const row = ledger(purchase.purchaseId)
  t.assert(row.status === 'pending' && row.credited_at === null && row.vip_grant_id === null, `ledger непроменен: ${JSON.stringify(row)}`)
  t.assertEqual(wallet('buyer-f'), walletBefore, 'жълтиците НЕ са кредитирани (rollback)')
  t.assertEqual(vipUntil('buyer-f'), vipBefore, 'VIP непроменен')
  raw.exec('DROP TRIGGER fail_offer_grant;')
  const retried = fulfill(session, purchase.purchaseId, 1299)
  t.assert(retried.ok && !retried.alreadyCredited, JSON.stringify(retried))
  t.assertEqual(wallet('buyer-f') - walletBefore, 2_000_000, 'кредит точно веднъж')
  t.assertEqual(countWhere('SELECT COUNT(*) AS c FROM vip_grants WHERE offer_purchase_id = ?', purchase.purchaseId), 1, 'един grant')
})

await t.check('[20] конкурентни webhook-ове от 4 ОТДЕЛНИ процеса: кредит точно веднъж', async () => {
  const offer = newOffer('Състезание', 777_000, 30, 999)
  const purchase = pending('buyer-g', offer)
  const session = withSession(purchase.purchaseId)
  const baseWallet = wallet('buyer-g')
  const startAt = Date.now() + 4000
  const script = fileURLToPath(import.meta.url)
  const outputs = await Promise.all(Array.from({ length: 4 }, () => new Promise<string>((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, '--fulfill-worker', databaseFilePath, purchase.purchaseId, session, '999', String(startAt)], { cwd: process.cwd() })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => { out += String(chunk) })
    child.stderr.on('data', (chunk) => { err += String(chunk) })
    child.on('error', rejectChild)
    child.on('close', (code) => (code === 0 ? resolveChild(out) : rejectChild(new Error(`работник код ${code}: ${err}`))))
  })))
  const results = outputs.map((out) => JSON.parse(out.split('\n').find((line) => line.startsWith('RESULT '))!.slice(7)) as { ok: boolean; alreadyCredited?: boolean; transient?: boolean; reason?: string })
  const credited = results.filter((r) => r.ok && r.alreadyCredited === false).length
  const transientLoss = results.filter((r) => !r.ok && r.transient === true).length
  t.assertEqual(credited, 1, `точно един кредитира: ${JSON.stringify(results)}`)
  t.assertEqual(results.filter((r) => r.ok).length + transientLoss, 4, `останалите са alreadyCredited или транзиентен отказ за повторение: ${JSON.stringify(results)}`)
  t.assertEqual(wallet('buyer-g') - baseWallet, 777_000, 'портфейл точно веднъж')
  t.assertEqual(countWhere('SELECT COUNT(*) AS c FROM vip_grants WHERE offer_purchase_id = ?', purchase.purchaseId), 1, 'един VIP grant')
})

// ═══ C. История, статистика, изтрит профил ═══

await t.check('[21] история на профила: платени и текущи, без скритите; поглед по сесия', () => {
  const list = store.listProfilePurchases('buyer-f')
  t.assert(list.length > 0 && list.every((p) => p.hiddenAt === null), 'без скрити')
  const sample = list.find((p) => p.status === 'paid' && p.providerCheckoutSessionId !== null)!
  t.assertEqual(store.findProfilePurchaseByCheckoutSessionId('buyer-f', sample.providerCheckoutSessionId!)?.purchaseId, sample.purchaseId, 'по сесия')
  t.assertEqual(store.findProfilePurchaseByCheckoutSessionId('buyer-a', sample.providerCheckoutSessionId!), null, 'чужд профил не вижда')
})

await t.check('[22] статистика на плащанията: само платени (брой + брутна сума); списък и детайл със snapshot данните', () => {
  const paidCount = countWhere(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE status = 'paid'`)
  const paidSum = countWhere(`SELECT COALESCE(SUM(price_cents), 0) AS c FROM shop_offer_purchase_ledger WHERE status = 'paid'`)
  const stats = store.getAdminPaymentStats(new Date('2099-01-01T00:00:00Z'))
  t.assertEqual([stats.allTime.count, stats.allTime.totalCents], [paidCount, paidSum], 'allTime = платените')
  const rows = store.getAdminPaymentListByPeriod({ period: 'allTime', now: new Date('2099-01-01T00:00:00Z') })
  t.assert(rows.length >= paidCount && rows.every((r) => r.source === 'offer'), 'всички са от тип offer')
  const paidRow = rows.find((r) => r.status === 'paid')!
  const detail = store.getAdminPaymentDetail(paidRow.purchaseId)
  t.assert(detail !== null && detail.source === 'offer' && detail.priceCents === paidRow.priceCents && detail.packageTitle === paidRow.packageTitle, 'детайл съвпада със снимката')
})

await t.check('[23] статистика на оферта: платени покупки + брутен приход; pending/canceled/failed не се броят; повторните покупки се броят', () => {
  const stats = promoStore.getOfferStats()
  t.assertEqual(stats.get(COINS_ONLY.offerId), { purchasesCount: countWhere(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE offer_id = '${COINS_ONLY.offerId}' AND status = 'paid'`), revenueCents: countWhere(`SELECT COALESCE(SUM(price_cents),0) AS c FROM shop_offer_purchase_ledger WHERE offer_id = '${COINS_ONLY.offerId}' AND status = 'paid'`) }, 'COINS_ONLY')
  const repeatable = raw.prepare(`SELECT offer_id FROM shop_banner_offers WHERE name = 'Повтаряема'`).get() as { offer_id: string }
  t.assertEqual(stats.get(repeatable.offer_id), { purchasesCount: 3, revenueCents: 597 }, 'три платени × 199')
  const neverPaid = raw.prepare(`SELECT offer_id FROM shop_banner_offers WHERE name = 'Прекъсната 2'`).get() as { offer_id: string }
  t.assert(!stats.has(neverPaid.offer_id), 'само pending → не е в статистиката')
})

await t.check('[24] изтрит профил: платеният ред остава (profile_id NULL), статистиката е непроменена; неплатен ред без купувач НЕ се кредитира', () => {
  const offer = newOffer('За изтрит профил', 300_000, 0, 349)
  raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('doomed-1', 'doomed-1', 'doomed-1'), ('doomed-2', 'doomed-2', 'doomed-2');`)
  const paidPurchase = pending('doomed-1', offer)
  t.assert(fulfill(withSession(paidPurchase.purchaseId), paidPurchase.purchaseId, 349).ok, 'платена')
  const unpaidPurchase = pending('doomed-2', offer)
  const unpaidSession = withSession(unpaidPurchase.purchaseId)
  const statsBefore = JSON.stringify(store.getAdminPaymentStats(new Date('2099-01-01T00:00:00Z')).allTime)
  raw.prepare(`UPDATE shop_offer_purchase_ledger SET deleted_profile_id_snapshot = profile_id WHERE profile_id IN ('doomed-1', 'doomed-2')`).run()
  raw.exec(`DELETE FROM profiles WHERE profile_id IN ('doomed-1', 'doomed-2');`)
  const paidRow = ledger(paidPurchase.purchaseId)
  t.assert(paidRow.profile_id === null && paidRow.status === 'paid' && paidRow.price_cents === 349 && paidRow.deleted_profile_id_snapshot === 'doomed-1', `платеният ред е запазен: ${JSON.stringify(paidRow)}`)
  t.assertEqual(JSON.stringify(store.getAdminPaymentStats(new Date('2099-01-01T00:00:00Z')).allTime), statsBefore, 'статистиката е непроменена')
  const late = fulfill(unpaidSession, unpaidPurchase.purchaseId, 349)
  t.assert(!late.ok && late.reason === 'not_creditable', `късен webhook за изтрит купувач: ${JSON.stringify(late)}`)
  t.assertEqual(ledger(unpaidPurchase.purchaseId).status, 'pending', 'остава pending за ръчен преглед')
  t.assertEqual(countWhere(`SELECT COUNT(*) AS c FROM profile_wallets WHERE profile_id IN ('doomed-1','doomed-2')`), 0, 'нищо не е кредитирано „в нищото“')
})

await t.check('[25] флагът изключен: оферта не се продава (service), но вече платена/стартирана покупка се кредитира (store е независим от флага)', () => {
  const offer = newOffer('Флаг тест', 150_000, 0, 249)
  const purchase = pending('buyer-h', offer)
  const session = withSession(purchase.purchaseId)
  enabled = false
  service.invalidate()
  const gate = service.assertOfferPurchasable(offer.offerId)
  t.assert(!gate.ok && gate.reason === 'disabled', 'нови покупки са блокирани')
  const before = wallet('buyer-h')
  const result = fulfill(session, purchase.purchaseId, 249)
  t.assert(result.ok && !result.alreadyCredited, 'стартираната покупка се кредитира')
  t.assertEqual(wallet('buyer-h') - before, 150_000, 'кредит')
  enabled = true
  service.invalidate()
})

t.finish()
store.close()
promoStore.close()
service.dispose()
raw.close()
await cleanup()

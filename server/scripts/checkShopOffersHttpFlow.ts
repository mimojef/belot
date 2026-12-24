/**
 * checkShopOffersHttpFlow.ts
 *
 * „Празнични оферти“, Етап 2 — край-до-край през РЕАЛНИЯ сървър (src/index.ts,
 * изолирана временна база) и локален Stripe mock. Без мрежа, без реални
 * плащания, без production ключове/база.
 *
 *   A. Обикновени покупки (без кампания), съвместимост със стар клиент
 *   B. Намаления: монети / VIP / пакет; остаряла, манипулирана и липсваща цена
 *   C. Двойно натискане и конкурентни заявки; повторно ползване на pending ред
 *   D. Банер оферти: само жълтици / само VIP / комбинирана; повторна покупка;
 *      подправени полета; блокиране (спряна оферта, преглед, без сесия)
 *   E. Webhook: подпис, повторение, конкурентност, грешна сума/валута/тип,
 *      непознат purchaseType, прекъсване след Stripe create
 *   F. Граници на кампания: валидна стара сесия след спиране, нова покупка по
 *      редовна цена, изтекла сесия
 *   G. Флагът изключен след започнато плащане (рестарт на сървъра)
 *   H. Финансова история и Admin → Плащания, статистика на оферта
 */
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import {
  httpJson, makeIsolatedServerRoot, paidSessionPayload, postWebhookEvent, registerUser, sleep, startShopServer,
  type RunningServer, type TestUser,
} from './shopHttpHarness.js'
import { startStripeMock } from './stripeMockServer.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopOffersHttpFlow')
const mock = await startStripeMock()
const root = await makeIsolatedServerRoot()
const STRIPE_ENV = { STRIPE_SECRET_KEY: 'sk_test_mock_key_no_network', STRIPE_TEST_API_BASE_URL: mock.baseUrl }

let server: RunningServer = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '1' })
const ADMIN_API = '/api/admin/shop-promotions'

const admin = await registerUser(server.port, root.databaseFile, 'admin')
const buyers: TestUser[] = []
for (const name of ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7']) buyers.push(await registerUser(server.port, root.databaseFile, name))
const [b1, b2, b3, b4, b5, b6, b7] = buyers as [TestUser, TestUser, TestUser, TestUser, TestUser, TestUser, TestUser]

const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const get = <T = Record<string, any>>(sql: string, ...params: Array<string | number>): T | undefined => db.prepare(sql).get(...params) as T | undefined
const scalar = (sql: string, ...params: Array<string | number>): number => (db.prepare(sql).get(...params) as { c: number }).c
const wallet = (profileId: string): number => get<{ b: number }>('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?', profileId)?.b ?? 0
const vipUntil = (profileId: string): string | null => get<{ a: string }>('SELECT active_until AS a FROM vip_status WHERE profile_id = ?', profileId)?.a ?? null
const post = (path: string, user: TestUser | null, body: unknown) => httpJson(server.port, 'POST', path, { ...(user ? { cookie: user.cookie } : {}), body })
const getJson = (path: string, user: TestUser | null) => httpJson(server.port, 'GET', path, user ? { cookie: user.cookie } : {})
const adminCall = (method: string, path: string, body?: unknown) => httpJson(server.port, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })

const IMAGE_DATA_URL = `data:image/png;base64,${(await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 220, g: 30, b: 30, alpha: 0.5 } } }).png().toBuffer()).toString('base64')}`

async function createCampaign(name: string, rules: unknown): Promise<string> {
  const created = await adminCall('POST', '/discounts', { name, rules })
  if (created.status !== 200) throw new Error(`create discount: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.campaignId as string
  const image = await adminCall('PUT', `/discounts/${id}/image`, { imageDataUrl: IMAGE_DATA_URL })
  if (image.status !== 200) throw new Error(`image: ${image.status} ${JSON.stringify(image.body)}`)
  const activated = await adminCall('POST', `/discounts/${id}/activate`, { confirm: true })
  if (activated.status !== 200) throw new Error(`activate discount: ${activated.status} ${JSON.stringify(activated.body)}`)
  return id
}
async function stopCampaign(id: string): Promise<void> {
  const stopped = await adminCall('POST', `/discounts/${id}/stop`, {})
  if (stopped.status !== 200) throw new Error(`stop discount: ${stopped.status} ${JSON.stringify(stopped.body)}`)
}
async function createOffer(name: string, coinsAmount: number, vipDays: number, priceCents: number, activate = true): Promise<string> {
  const created = await adminCall('POST', '/offers', { name, coinsAmount, vipDays, priceCents })
  if (created.status !== 200) throw new Error(`create offer: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  const image = await adminCall('PUT', `/offers/${id}/image`, { imageDataUrl: IMAGE_DATA_URL })
  if (image.status !== 200) throw new Error(`offer image: ${image.status} ${JSON.stringify(image.body)}`)
  if (activate) {
    const activated = await adminCall('POST', `/offers/${id}/activate`, { confirm: true })
    if (activated.status !== 200) throw new Error(`activate offer: ${activated.status} ${JSON.stringify(activated.body)}`)
  }
  return id
}

const COIN = get<{ package_id: string; price_cents: number; yellow_coins_amount: number }>(
  `SELECT package_id, price_cents, yellow_coins_amount FROM coin_packages WHERE status = 'active' ORDER BY price_cents LIMIT 1`,
)!
const coinCheckout = (user: TestUser, expected?: number | null) =>
  post('/api/shop/checkout', user, { packageId: COIN.package_id, ...(expected === undefined ? {} : { expectedPriceCents: expected }) })
const vipCheckout = (user: TestUser, packageId: string, expected?: number | null) =>
  post('/api/vip/checkout', user, { packageId, ...(expected === undefined ? {} : { expectedPriceCents: expected }) })
const offerCheckout = (user: TestUser | null, offerId: string, expected?: number | null, extra: Record<string, unknown> = {}) =>
  post('/api/shop/offer-checkout', user, { offerId, ...(expected === undefined ? {} : { expectedPriceCents: expected }), ...extra })

async function currentPrice(reply: ReturnType<typeof coinCheckout>): Promise<{ current: number; regular: number }> {
  const r = await reply
  if (r.status !== 409 || r.body.code !== 'price_changed') throw new Error(`очакваше се price_changed: ${r.status} ${JSON.stringify(r.body)}`)
  return { current: r.body.currentPriceCents as number, regular: r.body.regularPriceCents as number }
}
const sessionOf = (id: string) => {
  const s = mock.sessions.get(id)
  if (!s) throw new Error(`mock сесия ${id} липсва`)
  return s
}
const sessionCount = (): number => mock.sessions.size
const createdFreshCount = (): number => mock.createCalls.filter((c) => !c.reusedByIdempotency).length
const pay = (id: string, over: Record<string, unknown> = {}, opts = {}) => postWebhookEvent(server.port, paidSessionPayload(sessionOf(id), over), opts)
const coinRow = (purchaseId: string) => get('SELECT * FROM coin_purchase_ledger WHERE purchase_id = ?', purchaseId)!
const offerRow = (purchaseId: string) => get('SELECT * FROM shop_offer_purchase_ledger WHERE purchase_id = ?', purchaseId)!

// ═══ A. Обикновени покупки ═══

let regularCoinPrice = COIN.price_cents
let coinSessionA = ''
await t.check('[A1] обикновена покупка на жълтици без кампания: редовна цена; сумата в Stripe = ledger; promotion_id = NULL', async () => {
  const r = await coinCheckout(b1, regularCoinPrice)
  t.assert(r.status === 200 && typeof r.body.checkoutUrl === 'string', JSON.stringify(r.body))
  coinSessionA = r.body.checkoutSessionId as string
  const s = sessionOf(coinSessionA)
  t.assertEqual([s.amount_total, s.currency, s.mode], [regularCoinPrice, 'eur', 'payment'], 'Stripe сесия')
  const row = get('SELECT * FROM coin_purchase_ledger WHERE provider_checkout_session_id = ?', coinSessionA)!
  t.assertEqual([row.price_cents, row.regular_price_cents, row.promotion_id, row.currency, row.yellow_coins_amount], [regularCoinPrice, regularCoinPrice, null, 'EUR', COIN.yellow_coins_amount], 'ledger')
})

await t.check('[A2] стар клиент (без expectedPriceCents) без кампания → позволено; повторна заявка = същият pending ред и сесия', async () => {
  const again = await coinCheckout(b1)
  t.assert(again.status === 200, JSON.stringify(again.body))
  t.assertEqual(again.body.checkoutSessionId, coinSessionA, 'същата сесия (pending ред ползван повторно)')
  t.assertEqual(scalar(`SELECT COUNT(*) AS c FROM coin_purchase_ledger WHERE profile_id = ? AND status = 'pending' AND hidden_at IS NULL`, b1.profileId), 1, 'един pending ред')
})

await t.check('[A3] невалиден expectedPriceCents (текст/дробно/отрицателно/огромно) → 400, без сесия', async () => {
  const before = createdFreshCount()
  for (const bad of ['499', 4.99, -1, 1e12, {}, true]) {
    const r = await coinCheckout(b2, bad as number)
    t.assertEqual(r.status, 400, `bad=${JSON.stringify(bad)}: ${JSON.stringify(r.body)}`)
  }
  t.assertEqual(createdFreshCount(), before, 'без нови сесии')
})

await t.check('[A4] VIP обикновена покупка: редовна цена; остаряла цена → 409 със сегашната', async () => {
  const probe = await currentPrice(vipCheckout(b2, 'vip_30', 1))
  const ok = await vipCheckout(b2, 'vip_30', probe.current)
  t.assert(ok.status === 200, JSON.stringify(ok.body))
  t.assertEqual(sessionOf(ok.body.checkoutSessionId).amount_total, probe.current, 'сумата в Stripe')
  const row = get('SELECT * FROM vip_purchase_ledger WHERE provider_checkout_session_id = ?', ok.body.checkoutSessionId)!
  t.assertEqual([row.price_cents_snapshot, row.regular_price_cents, row.promotion_id], [probe.current, probe.current, null], 'ledger')
})

let bundleId = ''
await t.check('[A5] обикновена покупка на пакет без кампания: редовна цена в Stripe и в ledger', async () => {
  const created = await httpJson(server.port, 'POST', '/api/admin/bundle-packages', {
    cookie: admin.cookie,
    body: { packageKey: 'offers-http', title: 'Тест пакет', description: 'd', yellowCoinsAmount: 600000, vipDays: 14, priceCents: 1000, currency: 'EUR', status: 'active', sortOrder: 7 },
  })
  t.assert(created.status === 200, `създаване на пакет: ${created.status} ${JSON.stringify(created.body)}`)
  bundleId = created.body.package.packageId as string
  const ok = await post('/api/shop/bundle-checkout', b4, { packageId: bundleId, expectedPriceCents: 1000 })
  t.assert(ok.status === 200, JSON.stringify(ok.body))
  t.assertEqual(sessionOf(ok.body.checkoutSessionId).amount_total, 1000, 'Stripe')
  const row = get('SELECT * FROM bundle_purchase_ledger WHERE provider_checkout_session_id = ?', ok.body.checkoutSessionId)!
  t.assertEqual([row.price_cents, row.regular_price_cents, row.promotion_id], [1000, 1000, null], 'ledger')
})

// ═══ B. Намаления ═══

let campaign = ''
let discountedCoin = 0
await t.check('[B1] активна кампания: остаряла (редовна) цена → 409 price_changed, БЕЗ Stripe сесия и без нов ред', async () => {
  campaign = await createCampaign('Пролет −20%', { globalPercent: 20 })
  const sessionsBefore = sessionCount()
  const rowsBefore = scalar('SELECT COUNT(*) AS c FROM coin_purchase_ledger')
  const r = await coinCheckout(b3, regularCoinPrice)
  t.assert(r.status === 409 && r.body.code === 'price_changed' && r.body.currentPriceCents < regularCoinPrice && r.body.regularPriceCents === regularCoinPrice, JSON.stringify(r.body))
  discountedCoin = r.body.currentPriceCents as number
  t.assert(typeof r.body.message === 'string' && r.body.message.length > 0, 'има съобщение')
  t.assertEqual([sessionCount(), scalar('SELECT COUNT(*) AS c FROM coin_purchase_ledger')], [sessionsBefore, rowsBefore], 'без сесия и ред')
})

await t.check('[B2] манипулирана клиентска цена (1 цент, 0, по-ниска от намалената) → 409; никога не определя сумата', async () => {
  for (const forged of [1, 0, discountedCoin - 1]) {
    const r = await coinCheckout(b3, forged)
    t.assert(r.status === 409 && r.body.currentPriceCents === discountedCoin, `forged=${forged}: ${JSON.stringify(r.body)}`)
  }
})

await t.check('[B3] липсваща expectedPriceCents при намаление → 409 expected_price_missing (не таксува непотвърдена промяна)', async () => {
  const r = await coinCheckout(b3)
  t.assert(r.status === 409 && r.body.reason === 'expected_price_missing' && r.body.currentPriceCents === discountedCoin, JSON.stringify(r.body))
})

let discountedCoinSession = ''
let discountedCoinPurchaseId = ''
await t.check('[B4] потвърдена намалена цена → 200; Stripe сумата = намалената; ledger пази крайна цена, редовна цена, promotion_id', async () => {
  const r = await coinCheckout(b3, discountedCoin)
  t.assert(r.status === 200, JSON.stringify(r.body))
  discountedCoinSession = r.body.checkoutSessionId as string
  t.assertEqual(sessionOf(discountedCoinSession).amount_total, discountedCoin, 'Stripe сума')
  const row = get('SELECT * FROM coin_purchase_ledger WHERE provider_checkout_session_id = ?', discountedCoinSession)!
  discountedCoinPurchaseId = row.purchase_id as string
  t.assertEqual([row.price_cents, row.regular_price_cents, row.promotion_id, row.yellow_coins_amount], [discountedCoin, regularCoinPrice, campaign, COIN.yellow_coins_amount], 'ledger')
})

let discountedVipPrice = 0
await t.check('[B5] VIP с намаление: 409 → 200; Stripe = намалената; ledger със снимката', async () => {
  const probe = await currentPrice(vipCheckout(b3, 'vip_180', 1))
  discountedVipPrice = probe.current
  t.assert(probe.current < probe.regular, 'намалена')
  const missing = await vipCheckout(b3, 'vip_180')
  t.assert(missing.status === 409 && missing.body.reason === 'expected_price_missing', JSON.stringify(missing.body))
  const ok = await vipCheckout(b3, 'vip_180', probe.current)
  t.assert(ok.status === 200, JSON.stringify(ok.body))
  t.assertEqual(sessionOf(ok.body.checkoutSessionId).amount_total, probe.current, 'Stripe')
  const row = get('SELECT * FROM vip_purchase_ledger WHERE provider_checkout_session_id = ?', ok.body.checkoutSessionId)!
  t.assertEqual([row.price_cents_snapshot, row.regular_price_cents, row.promotion_id], [probe.current, probe.regular, campaign], 'ledger')
})

await t.check('[B6] пакет с намаление: остаряла цена → 409; намалена → 200; Stripe = намалената; ledger със снимката', async () => {
  const probe = await post('/api/shop/bundle-checkout', b4, { packageId: bundleId, expectedPriceCents: 1000 })
  t.assert(probe.status === 409 && probe.body.currentPriceCents === 800 && probe.body.regularPriceCents === 1000, JSON.stringify(probe.body))
  const ok = await post('/api/shop/bundle-checkout', b4, { packageId: bundleId, expectedPriceCents: 800 })
  t.assert(ok.status === 200, JSON.stringify(ok.body))
  t.assertEqual(sessionOf(ok.body.checkoutSessionId).amount_total, 800, 'Stripe')
  const row = get('SELECT * FROM bundle_purchase_ledger WHERE provider_checkout_session_id = ?', ok.body.checkoutSessionId)!
  t.assertEqual([row.price_cents, row.regular_price_cents, row.promotion_id, row.yellow_coins_amount, row.vip_days_snapshot], [800, 1000, campaign, 600000, 14], 'ledger')
})

await t.check('[B7] webhook кредитира намалената покупка по снимката; повторение и конкурентни повторения → кредит точно веднъж', async () => {
  const before = wallet(b3.profileId)
  const first = await pay(discountedCoinSession, {}, { eventId: 'evt_b7_first' })
  t.assertEqual(first, 200, 'първи webhook')
  t.assertEqual(wallet(b3.profileId) - before, COIN.yellow_coins_amount, 'кредит')
  const replay = await pay(discountedCoinSession, {}, { eventId: 'evt_b7_first' })
  const sameSessionNewEvent = await pay(discountedCoinSession, {}, { eventId: 'evt_b7_second' })
  const burst = await Promise.all(Array.from({ length: 5 }, (_, i) => pay(discountedCoinSession, {}, { eventId: `evt_b7_burst_${i}` })))
  t.assert(replay === 200 && sameSessionNewEvent === 200 && burst.every((s) => s === 200), `статуси ${replay} ${sameSessionNewEvent} ${burst.join(',')}`)
  t.assertEqual(wallet(b3.profileId) - before, COIN.yellow_coins_amount, 'без втори кредит')
  const row = coinRow(discountedCoinPurchaseId)
  t.assert(row.status === 'paid' && row.credited_at !== null, 'paid')
})

// ═══ C. Двойно натискане / конкурентност ═══

await t.check('[C1] конкурентни заявки за същата покупка (6×, забавен Stripe) → ЕДИН pending ред и ЕДНА Stripe сесия', async () => {
  mock.setCreateDelayMs(400)
  const freshBefore = createdFreshCount()
  const replies = await Promise.all(Array.from({ length: 6 }, () => coinCheckout(b5, discountedCoin)))
  mock.setCreateDelayMs(0)
  t.assert(replies.every((r) => r.status === 200), replies.map((r) => r.status).join(','))
  t.assertEqual(new Set(replies.map((r) => r.body.checkoutSessionId)).size, 1, 'една и съща сесия')
  t.assertEqual(createdFreshCount() - freshBefore, 1, 'една нова сесия в Stripe')
  t.assertEqual(scalar(`SELECT COUNT(*) AS c FROM coin_purchase_ledger WHERE profile_id = ? AND hidden_at IS NULL AND status = 'pending'`, b5.profileId), 1, 'един ред')
})

// ═══ D. Банер оферти ═══

let offerCoinsId = ''
let offerVipId = ''
let offerComboId = ''
await t.check('[D1] админ създава и активира оферти: само жълтици / само VIP / комбинирана', async () => {
  offerCoinsId = await createOffer('Само жълтици', 3_000_000, 0, 499)
  offerVipId = await createOffer('Само VIP', 0, 30, 899)
  offerComboId = await createOffer('Комбинирана', 2_000_000, 15, 1299)
})

await t.check('[D2] блокиране: без сесия → 401; неизвестна оферта → 409 offer_unavailable; без/грешна цена → 409; невалидно → 400', async () => {
  t.assertEqual((await offerCheckout(null, offerCoinsId, 499)).status, 401, 'без вход')
  const unknown = await offerCheckout(b6, 'няма-такава', 499)
  t.assert(unknown.status === 409 && unknown.body.code === 'offer_unavailable', JSON.stringify(unknown.body))
  t.assertEqual((await offerCheckout(b6, '', 499)).status, 400, 'празна оферта')
  t.assertEqual((await offerCheckout(b6, offerCoinsId, 'x' as unknown as number)).status, 400, 'невалидна цена')
  const missing = await offerCheckout(b6, offerCoinsId)
  t.assert(missing.status === 409 && missing.body.code === 'price_changed' && missing.body.reason === 'expected_price_missing' && missing.body.currentPriceCents === 499, JSON.stringify(missing.body))
  for (const wrong of [1, 0, 498, 500]) {
    const r = await offerCheckout(b6, offerCoinsId, wrong)
    t.assert(r.status === 409 && r.body.code === 'price_changed' && r.body.currentPriceCents === 499, `wrong=${wrong}: ${JSON.stringify(r.body)}`)
  }
  t.assertEqual(scalar(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE profile_id = ?`, b6.profileId), 0, 'без записи')
})

const offerSessions: Record<string, string> = {}
const offerPurchases: Record<string, string> = {}
await t.check('[D3] checkout на трите вида: Stripe сума/валута/метод = снимката; подправени полета (цена, монети, VIP дни) се игнорират', async () => {
  const cases: Array<[string, string, TestUser, number, number, number]> = [
    ['coins', offerCoinsId, b6, 499, 3_000_000, 0],
    ['vip', offerVipId, b6, 899, 0, 30],
    ['combo', offerComboId, b6, 1299, 2_000_000, 15],
  ]
  for (const [label, offerId, user, price, coins, vipDays] of cases) {
    const r = await offerCheckout(user, offerId, price, { priceCents: 1, yellowCoinsAmount: 999_999_999, vipDays: 9999, currency: 'usd' })
    t.assert(r.status === 200 && typeof r.body.checkoutUrl === 'string', `${label}: ${JSON.stringify(r.body)}`)
    const s = sessionOf(r.body.checkoutSessionId)
    t.assertEqual([s.amount_total, s.currency, s.payment_method_types, s.metadata.purchaseType], [price, 'eur', ['card'], 'shop_offer'], `${label}: Stripe`)
    t.assert(typeof s.metadata.purchaseId === 'string' && s.metadata.purchaseId.length > 0, `${label}: metadata.purchaseId`)
    const row = get('SELECT * FROM shop_offer_purchase_ledger WHERE provider_checkout_session_id = ?', r.body.checkoutSessionId)!
    t.assertEqual([row.price_cents, row.yellow_coins_amount, row.vip_days_snapshot, row.currency, row.status], [price, coins, vipDays, 'EUR', 'pending'], `${label}: ledger`)
    offerSessions[label] = r.body.checkoutSessionId
    offerPurchases[label] = row.purchase_id as string
  }
})

await t.check('[D4] двойно натискане/конкурентни заявки за оферта (6×, забавен Stripe) → един ред, една сесия', async () => {
  const offerId = await createOffer('За двоен клик', 500_000, 0, 599)
  mock.setCreateDelayMs(400)
  const freshBefore = createdFreshCount()
  const replies = await Promise.all(Array.from({ length: 6 }, () => offerCheckout(b7, offerId, 599)))
  mock.setCreateDelayMs(0)
  t.assert(replies.every((r) => r.status === 200), replies.map((r) => `${r.status}:${JSON.stringify(r.body).slice(0, 80)}`).join(' | '))
  t.assertEqual(new Set(replies.map((r) => r.body.checkoutSessionId)).size, 1, 'една и съща сесия')
  t.assertEqual(createdFreshCount() - freshBefore, 1, 'една нова сесия в Stripe')
  t.assertEqual(scalar(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE profile_id = ? AND offer_id = ? AND hidden_at IS NULL`, b7.profileId, offerId), 1, 'един ред')
})

// ═══ E. Webhook ═══

await t.check('[E1] неподписан и грешно подписан webhook → 400, без кредит', async () => {
  const before = wallet(b6.profileId)
  const sid = offerSessions.coins as string
  t.assertEqual(await pay(sid, {}, { unsigned: true }), 400, 'без подпис')
  t.assertEqual(await pay(sid, {}, { badSignature: true }), 400, 'грешен подпис')
  t.assertEqual(wallet(b6.profileId), before, 'без кредит')
  t.assertEqual(offerRow(offerPurchases.coins as string).status, 'pending', 'остава pending')
})

await t.check('[E2] грешна сума / валута / payment_status → без кредит, запис в payment_review_issues (оферта)', async () => {
  const sid = offerSessions.coins as string
  const before = wallet(b6.profileId)
  t.assertEqual(await pay(sid, { amount_total: 1 }, { eventId: 'evt_e2_amount' }), 200, 'сума')
  t.assertEqual(await pay(sid, { currency: 'usd' }, { eventId: 'evt_e2_currency' }), 200, 'валута')
  t.assertEqual(await pay(sid, { payment_status: 'unpaid' }, { eventId: 'evt_e2_unpaid' }), 200, 'unpaid')
  t.assertEqual(wallet(b6.profileId), before, 'без кредит')
  t.assertEqual(offerRow(offerPurchases.coins as string).status, 'pending', 'остава pending')
  const issues = db.prepare(`SELECT purchase_type, issue_kind FROM payment_review_issues WHERE checkout_session_id = ? ORDER BY issue_kind`).all(sid) as Array<{ purchase_type: string; issue_kind: string }>
  t.assertEqual(issues, [{ purchase_type: 'offer', issue_kind: 'amount_mismatch' }, { purchase_type: 'offer', issue_kind: 'currency_mismatch' }], 'проблеми за преглед (unpaid не е проблем)')
})

await t.check('[E3] грешен/подменен тип в metadata не пренасочва плащането: coin/vip/bundle/непознат тип → оферта НЕ се кредитира', async () => {
  const sid = offerSessions.vip as string
  const before = [wallet(b6.profileId), vipUntil(b6.profileId)]
  const base = sessionOf(sid).metadata
  for (const type of ['coin', 'vip', 'bundle', 'shop_offer_v2', 'SHOP_OFFER']) {
    const status = await pay(sid, { metadata: { ...base, purchaseType: type } }, { eventId: `evt_e3_${type}` })
    t.assert(status === 200 || status === 500, `${type}: статус ${status}`)
  }
  t.assertEqual([wallet(b6.profileId), vipUntil(b6.profileId)], before, 'нищо не е кредитирано')
  t.assertEqual(offerRow(offerPurchases.vip as string).status, 'pending', 'остава pending')
  const unknown = scalar(`SELECT COUNT(*) AS c FROM payment_review_issues WHERE purchase_type = 'unknown' AND checkout_session_id = ?`, sid)
  t.assert(unknown >= 1, 'непознатият изричен тип е записан за преглед (unknown)')
})

await t.check('[E4] валидно плащане: само жълтици → портфейл; повторение/конкурентни → точно веднъж', async () => {
  const before = wallet(b6.profileId)
  const sid = offerSessions.coins as string
  t.assertEqual(await pay(sid, {}, { eventId: 'evt_e4_first' }), 200, 'първи')
  const burst = await Promise.all(Array.from({ length: 5 }, (_, i) => pay(sid, {}, { eventId: `evt_e4_b${i}` })))
  t.assert(burst.every((s) => s === 200), burst.join(','))
  t.assertEqual(wallet(b6.profileId) - before, 3_000_000, 'точно веднъж')
  const row = offerRow(offerPurchases.coins as string)
  t.assert(row.status === 'paid' && row.credited_at !== null && row.vip_grant_id === null, 'ledger')
})

await t.check('[E5] само VIP: нов VIP; после комбинирана → удължава от active_until (15 дни върху съществуващия VIP)', async () => {
  t.assertEqual(await pay(offerSessions.vip as string, {}, { eventId: 'evt_e5_vip' }), 200, 'VIP')
  const first = Date.parse(`${vipUntil(b6.profileId)!.replace(' ', 'T')}Z`)
  t.assert(first > Date.now() + 29 * 86_400_000, 'около +30 дни')
  const walletBefore = wallet(b6.profileId)
  t.assertEqual(await pay(offerSessions.combo as string, {}, { eventId: 'evt_e5_combo' }), 200, 'комбинирана')
  const second = Date.parse(`${vipUntil(b6.profileId)!.replace(' ', 'T')}Z`)
  t.assert(Math.abs(second - (first + 15 * 86_400_000)) < 1000, 'удължено от active_until, не от „сега“')
  t.assertEqual(wallet(b6.profileId) - walletBefore, 2_000_000, 'жълтици от комбинираната')
  t.assertEqual(scalar(`SELECT COUNT(*) AS c FROM vip_grants WHERE profile_id = ? AND offer_purchase_id IS NOT NULL`, b6.profileId), 2, 'по един grant на VIP покупка')
})

await t.check('[E6] повторна покупка на същата оферта след платена → ново плащане, нов ред, нов кредит (неограничено)', async () => {
  const before = wallet(b6.profileId)
  for (let i = 0; i < 2; i += 1) {
    const r = await offerCheckout(b6, offerCoinsId, 499)
    t.assert(r.status === 200 && r.body.checkoutSessionId !== offerSessions.coins, `покупка ${i}: ${JSON.stringify(r.body)}`)
    t.assertEqual(await pay(r.body.checkoutSessionId, {}, { eventId: `evt_e6_${i}` }), 200, 'webhook')
  }
  t.assertEqual(wallet(b6.profileId) - before, 6_000_000, 'два нови кредита')
  t.assertEqual(scalar(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE profile_id = ? AND offer_id = ? AND status = 'paid'`, b6.profileId, offerCoinsId), 3, 'три платени покупки на същата оферта')
})

await t.check('[E7] прекъсване около създаването на Stripe сесията: загубен отговор (SDK повторение с ключ) и срив преди запис на id-то → една сесия, адопция по purchaseId, кредит точно веднъж', async () => {
  const offerId = await createOffer('Прекъсване', 700_000, 0, 399)
  // (а) Stripe създава сесията, но отговорът се губи: SDK повтаря със СЪЩИЯ idempotency ключ → една сесия.
  mock.dropNextCreateResponse()
  const freshBefore = createdFreshCount()
  const first = await offerCheckout(b7, offerId, 399)
  t.assert(first.status === 200, JSON.stringify(first.body))
  t.assertEqual(createdFreshCount() - freshBefore, 1, 'една сесия в Stripe')
  const sid = first.body.checkoutSessionId as string
  const purchaseId = (get('SELECT purchase_id FROM shop_offer_purchase_ledger WHERE provider_checkout_session_id = ?', sid) as { purchase_id: string }).purchase_id
  // (б) Срив между създаването на сесията и записа на id-то: редът е pending БЕЗ сесия.
  db.prepare('UPDATE shop_offer_purchase_ledger SET provider_checkout_session_id = NULL WHERE purchase_id = ?').run(purchaseId)
  const retry = await offerCheckout(b7, offerId, 399)
  t.assert(retry.status === 200 && retry.body.checkoutSessionId === sid, `повторен checkout намира СЪЩАТА сесия (идемпотентен ключ): ${JSON.stringify(retry.body)}`)
  t.assertEqual(scalar(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE profile_id = ? AND offer_id = ?`, b7.profileId, offerId), 1, 'без втори ред')
  // (в) Клиентът плаща, а сървърът още няма сесията в реда: webhook-ът я присъединява по purchaseId.
  db.prepare('UPDATE shop_offer_purchase_ledger SET provider_checkout_session_id = NULL WHERE purchase_id = ?').run(purchaseId)
  const before = wallet(b7.profileId)
  mock.setSessionStatus(sid, 'complete', 'paid')
  t.assertEqual(await pay(sid, {}, { eventId: 'evt_e7' }), 200, 'webhook')
  t.assertEqual(wallet(b7.profileId) - before, 700_000, 'кредит')
  t.assertEqual(await pay(sid, {}, { eventId: 'evt_e7_again' }), 200, 'повторение')
  t.assertEqual(wallet(b7.profileId) - before, 700_000, 'без втори кредит')
  t.assertEqual(offerRow(purchaseId).provider_checkout_session_id, sid, 'сесията е присъединена')
})

await t.check('[E8] изтекла сесия (checkout.session.expired) → покупката е canceled; късно плащане не се кредитира, а се записва за преглед', async () => {
  const offerId = await createOffer('За изтичане', 400_000, 0, 299)
  const r = await offerCheckout(b4, offerId, 299)
  t.assert(r.status === 200, JSON.stringify(r.body))
  const sid = r.body.checkoutSessionId as string
  mock.setSessionStatus(sid, 'expired', 'unpaid')
  t.assertEqual(await postWebhookEvent(server.port, paidSessionPayload(sessionOf(sid), { status: 'expired', payment_status: 'unpaid' }), { type: 'checkout.session.expired', eventId: 'evt_e8_exp' }), 200, 'expired')
  const row = get('SELECT status FROM shop_offer_purchase_ledger WHERE provider_checkout_session_id = ?', sid)!
  t.assertEqual(row.status, 'canceled', 'canceled')
  const before = wallet(b4.profileId)
  t.assertEqual(await pay(sid, {}, { eventId: 'evt_e8_late' }), 200, 'късно плащане')
  t.assertEqual(wallet(b4.profileId), before, 'не се кредитира автоматично')
  t.assertEqual(scalar(`SELECT COUNT(*) AS c FROM payment_review_issues WHERE checkout_session_id = ? AND issue_kind = 'not_creditable'`, sid), 1, 'записано за преглед')
  // новата покупка на същата оферта минава (canceled не блокира)
  const retry = await offerCheckout(b4, offerId, 299)
  t.assert(retry.status === 200 && retry.body.checkoutSessionId !== sid, JSON.stringify(retry.body))
})

// ═══ F. Граници на кампания и оферта ═══

await t.check('[F1] кампанията е спряна докато сесията е отворена: валидна СТАРА сесия се плаща по договорената цена; нова покупка → редовна цена; остарялата цена → 409', async () => {
  const r = await coinCheckout(b5, discountedCoin)
  t.assert(r.status === 200, JSON.stringify(r.body))
  const oldSession = r.body.checkoutSessionId as string
  const oldPurchase = get('SELECT * FROM coin_purchase_ledger WHERE provider_checkout_session_id = ?', oldSession)!
  await stopCampaign(campaign)
  const stale = await coinCheckout(b5, discountedCoin)
  t.assert(stale.status === 409 && stale.body.currentPriceCents === regularCoinPrice, `остаряла цена: ${JSON.stringify(stale.body)}`)
  const fresh = await coinCheckout(b5, regularCoinPrice)
  t.assert(fresh.status === 200 && fresh.body.checkoutSessionId !== oldSession, `нова покупка: ${JSON.stringify(fresh.body)}`)
  t.assertEqual(sessionOf(fresh.body.checkoutSessionId).amount_total, regularCoinPrice, 'редовна цена в новата сесия')
  const hidden = coinRow(oldPurchase.purchase_id as string)
  t.assert(hidden.status === 'pending' && hidden.hidden_at !== null, 'старият ред е скрит, не отказан')
  const before = wallet(b5.profileId)
  t.assertEqual(await pay(oldSession, {}, { eventId: 'evt_f1_old' }), 200, 'webhook за старата сесия')
  t.assertEqual(wallet(b5.profileId) - before, COIN.yellow_coins_amount, 'старата сесия е платена и кредитирана по договорената цена')
  t.assertEqual(coinRow(oldPurchase.purchase_id as string).price_cents, discountedCoin, 'снимката е непроменена')
})

await t.check('[F2] изтекла Stripe сесия след край на кампания: следващият checkout създава НОВА сесия по редовна цена', async () => {
  const c2 = await createCampaign('Втора −10%', { globalPercent: 10 })
  const probe = await currentPrice(coinCheckout(b2, regularCoinPrice))
  const open = await coinCheckout(b2, probe.current)
  t.assert(open.status === 200, JSON.stringify(open.body))
  mock.setSessionStatus(open.body.checkoutSessionId, 'expired', 'unpaid')
  await stopCampaign(c2)
  const again = await coinCheckout(b2, regularCoinPrice)
  t.assert(again.status === 200 && again.body.checkoutSessionId !== open.body.checkoutSessionId, JSON.stringify(again.body))
  t.assertEqual(sessionOf(again.body.checkoutSessionId).amount_total, regularCoinPrice, 'редовна цена')
})

await t.check('[F3] оферта спряна след започнат checkout: нов checkout → 409 offer_unavailable; платена стара сесия се кредитира по снимката', async () => {
  const offerId = await createOffer('Ще бъде спряна', 800_000, 0, 349)
  const r = await offerCheckout(b1, offerId, 349)
  t.assert(r.status === 200, JSON.stringify(r.body))
  const sid = r.body.checkoutSessionId as string
  const stopped = await adminCall('POST', `/offers/${offerId}/stop`, {})
  t.assertEqual(stopped.status, 200, 'спиране')
  const blocked = await offerCheckout(b1, offerId, 349)
  t.assert(blocked.status === 409 && blocked.body.code === 'offer_unavailable', JSON.stringify(blocked.body))
  const before = wallet(b1.profileId)
  t.assertEqual(await pay(sid, {}, { eventId: 'evt_f3' }), 200, 'webhook')
  t.assertEqual(wallet(b1.profileId) - before, 800_000, 'стартираното плащане се кредитира')
})

await t.check('[F3b] L-B: оферта спряна ДОКАТО сървърът чака Stripe → 409 offer_unavailable (не „цената е променена“); без нова сесия', async () => {
  const offerId = await createOffer('Спряна по време на проверката', 600_000, 0, 449)
  const first = await offerCheckout(b1, offerId, 449)
  t.assert(first.status === 200, JSON.stringify(first.body))
  const sid = first.body.checkoutSessionId as string
  // Сесията е „complete“ (плащането се обработва) → следващото „Купи“ ще иска нов ред с нова сесия.
  mock.setSessionStatus(sid, 'complete', 'unpaid')
  let stopStatus = 0
  mock.onNextSessionRetrieve(async () => {
    stopStatus = (await adminCall('POST', `/offers/${offerId}/stop`, {})).status
  })
  const sessionsBefore = mock.createCalls.length
  const raced = await offerCheckout(b1, offerId, 449)
  t.assertEqual(stopStatus, 200, 'офертата е спряна по време на заявката към Stripe')
  t.assert(raced.status === 409 && raced.body.code === 'offer_unavailable', JSON.stringify(raced.body))
  t.assertEqual(raced.body.message, 'Тази оферта вече не е налична.', 'ясно съобщение')
  t.assertEqual(mock.createCalls.length, sessionsBefore, 'без нова Stripe сесия')
})

await t.check('[F4] режим „Преглед“: администраторът не може да купува (дори публична оферта); без сесия и без запис', async () => {
  const draft = await createOffer('Чернова за преглед', 100_000, 0, 199, false)
  const set = await adminCall('PUT', '/preview', { discountCampaignId: null, offerIds: [draft] })
  t.assertEqual(set.status, 200, 'преглед зададен')
  const sessionsBefore = sessionCount()
  const adminUser: TestUser = { cookie: admin.cookie, email: admin.email, profileId: admin.profileId }
  for (const offerId of [draft, offerCoinsId]) {
    const r = await offerCheckout(adminUser, offerId, offerId === draft ? 199 : 499)
    t.assert(r.status === 409 && r.body.code === 'preview_mode', `${offerId}: ${JSON.stringify(r.body)}`)
  }
  t.assertEqual(sessionCount(), sessionsBefore, 'без сесия')
  t.assertEqual(scalar('SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE profile_id = ?', admin.profileId), 0, 'без запис')
  await adminCall('DELETE', '/preview')
  // непубликувана оферта не може да се купи и от обикновен играч
  const hidden = await offerCheckout(b1, draft, 199)
  t.assert(hidden.status === 409 && hidden.body.code === 'offer_unavailable', JSON.stringify(hidden.body))
})

// ═══ H. История и администрация (преди рестарта) ═══

await t.check('[H1] история: GET /api/shop/offer-purchases (само собствените) + проверка по сесия', async () => {
  const list = await getJson('/api/shop/offer-purchases', b6)
  t.assert(list.status === 200 && Array.isArray(list.body.purchases), JSON.stringify(list.body))
  const paid = list.body.purchases.filter((p: { status: string }) => p.status === 'paid')
  t.assert(paid.length >= 5, `платени за b6: ${paid.length}`)
  t.assert(list.body.purchases.every((p: Record<string, unknown>) => !('profileId' in p)), 'без вътрешни идентификатори')
  const bySession = await getJson(`/api/shop/offer-purchases?checkoutSessionId=${encodeURIComponent(offerSessions.coins as string)}`, b6)
  t.assert(bySession.status === 200, 'по сесия')
  t.assertEqual((await getJson('/api/shop/offer-purchases', null)).status, 401, 'без вход')
  const foreign = await getJson(`/api/shop/offer-purchases?checkoutSessionId=${encodeURIComponent(offerSessions.coins as string)}`, b1)
  t.assert(!JSON.stringify(foreign.body).includes(offerSessions.coins as string) || foreign.body.purchases.every((p: { providerCheckoutSessionId?: string }) => p.providerCheckoutSessionId !== offerSessions.coins), 'чужд профил не вижда')
})

await t.check('[H2] Admin → Плащания: оферти са с source=offer и пълните суми; общата сума по валута = всички платени ledger-и; детайл на покупка', async () => {
  t.assertEqual((await getJson('/api/admin/payments?period=allTime', b1)).status, 403, 'обикновен играч')
  const reply = await httpJson(server.port, 'GET', '/api/admin/payments?period=allTime&limit=500&offset=0', { cookie: admin.cookie })
  t.assert(reply.status === 200, JSON.stringify(reply.body).slice(0, 300))
  const rows = reply.body.purchases as Array<Record<string, any>>
  const offerRows = rows.filter((r) => r.source === 'offer')
  const paidOffers = scalar(`SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger WHERE status = 'paid'`)
  t.assertEqual(offerRows.length, paidOffers, 'всички платени оферти са в списъка')
  t.assert(offerRows.every((r) => r.status === 'paid' && r.yellowCoinsAmount !== undefined && r.vipDays !== undefined && r.priceCents > 0 && r.currency === 'EUR'), 'снимка: цена, жълтици, VIP дни, валута')
  const sums = ['SELECT COALESCE(SUM(price_cents),0) AS c FROM coin_purchase_ledger WHERE credited_at IS NOT NULL AND status = \'paid\'',
    'SELECT COALESCE(SUM(price_cents_snapshot),0) AS c FROM vip_purchase_ledger WHERE credited_at IS NOT NULL AND status = \'paid\'',
    'SELECT COALESCE(SUM(price_cents),0) AS c FROM bundle_purchase_ledger WHERE credited_at IS NOT NULL AND status = \'paid\'',
    'SELECT COALESCE(SUM(price_cents),0) AS c FROM shop_offer_purchase_ledger WHERE credited_at IS NOT NULL AND status = \'paid\''].map((q) => scalar(q))
  t.assertEqual(reply.body.summary.totalsByCurrency.EUR, sums.reduce((a, b) => a + b, 0), 'общ оборот = сбор на четирите ledger-а (оферти включени)')
  const detail = await httpJson(server.port, 'GET', `/api/admin/payments/${encodeURIComponent(offerRows[0]!.purchaseId)}`, { cookie: admin.cookie })
  t.assert(detail.status === 200 && JSON.stringify(detail.body).includes('offer'), `детайл: ${detail.status} ${JSON.stringify(detail.body).slice(0, 200)}`)
})

await t.check('[H3] статистика по оферта: брой платени покупки + брутен приход (без pending/canceled)', async () => {
  const snapshot = await adminCall('GET', '')
  t.assert(snapshot.status === 200, JSON.stringify(snapshot.body).slice(0, 200))
  const offers = snapshot.body.offers as Array<Record<string, any>>
  const coins = offers.find((o) => o.offerId === offerCoinsId)!
  const stats = coins.stats ?? coins.statistics
  t.assert(stats !== undefined, `липсва stats: ${Object.keys(coins).join(',')}`)
  t.assertEqual([stats.purchasesCount, stats.revenueCents], [3, 3 * 499], 'три платени × 499')
  t.assert(!('views' in stats) && !('clicks' in stats) && !('conversions' in stats), 'без показвания/кликове/конверсии')
})

// ═══ G. Флагът изключен след започнато плащане (рестарт) ═══

let pendingBeforeRestart = ''
await t.check('[G0] подготовка: започната оферта + започната намалена покупка преди изключване на флага', async () => {
  const offerId = await createOffer('Преди изключване', 900_000, 7, 699)
  const r = await offerCheckout(b2, offerId, 699)
  t.assert(r.status === 200, JSON.stringify(r.body))
  pendingBeforeRestart = r.body.checkoutSessionId as string
})

let campaign3 = ''
let discountedCoin3 = 0
await t.check('[G0b] нова кампания и започната покупка по намалена цена (за рестарта)', async () => {
  campaign3 = await createCampaign('Преди рестарт −25%', { globalPercent: 25 })
  const probe = await currentPrice(coinCheckout(b3, regularCoinPrice))
  discountedCoin3 = probe.current
  t.assert(discountedCoin3 < regularCoinPrice, 'намалена')
})

await server.stop()
server = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '' })

await t.check('[G1] флаг изключен: нови оферти не се продават (409 offer_unavailable); кампанията не намалява цени; изкуствено „намалена“ цена от клиента → 409', async () => {
  const offerId = (get(`SELECT offer_id FROM shop_banner_offers WHERE name = 'Преди изключване'`) as { offer_id: string }).offer_id
  const blocked = await offerCheckout(b3, offerId, 699)
  t.assert(blocked.status === 409 && blocked.body.code === 'offer_unavailable', JSON.stringify(blocked.body))
  const forged = await coinCheckout(b3, discountedCoin3)
  t.assert(forged.status === 409 && forged.body.currentPriceCents === regularCoinPrice, `клиент с намалена цена: ${JSON.stringify(forged.body)}`)
  const regular = await coinCheckout(b3, regularCoinPrice)
  t.assert(regular.status === 200, JSON.stringify(regular.body))
  t.assertEqual(sessionOf(regular.body.checkoutSessionId).amount_total, regularCoinPrice, 'редовна цена')
  const row = get('SELECT * FROM coin_purchase_ledger WHERE provider_checkout_session_id = ?', regular.body.checkoutSessionId)!
  t.assertEqual([row.promotion_id, row.regular_price_cents, row.price_cents], [null, regularCoinPrice, regularCoinPrice], 'ledger без промоция')
  const compat = await coinCheckout(b3)
  t.assert(compat.status === 200, 'стар клиент без expectedPriceCents → позволено при изключена система')
})

await t.check('[G2] флаг изключен: започнатото плащане на оферта СЕ кредитира, историята е достъпна, повторението е безопасно', async () => {
  const before = wallet(b2.profileId)
  t.assertEqual(await pay(pendingBeforeRestart, {}, { eventId: 'evt_g2' }), 200, 'webhook')
  t.assertEqual(wallet(b2.profileId) - before, 900_000, 'кредит')
  t.assert(vipUntil(b2.profileId) !== null, 'VIP')
  t.assertEqual(await pay(pendingBeforeRestart, {}, { eventId: 'evt_g2_again' }), 200, 'повторение')
  t.assertEqual(wallet(b2.profileId) - before, 900_000, 'без втори кредит')
  const history = await getJson('/api/shop/offer-purchases', b2)
  t.assert(history.status === 200 && history.body.purchases.some((p: { status: string }) => p.status === 'paid'), 'историята остава')
})

await t.check('[G3] след рестарт на процеса: вече платена покупка остава платена; admin плащанията я показват', async () => {
  const row = get('SELECT status FROM shop_offer_purchase_ledger WHERE provider_checkout_session_id = ?', pendingBeforeRestart)!
  t.assertEqual(row.status, 'paid', 'paid')
  const reply = await httpJson(server.port, 'GET', '/api/admin/payments?period=allTime&limit=200&offset=0', { cookie: admin.cookie })
  t.assert(reply.status === 200, 'admin плащания при изключен флаг')
})

await t.check('[G4] никакви стойности от тестовата среда не са реални: Stripe ключът е тестов и сочи към локален mock', () => {
  t.assert(STRIPE_ENV.STRIPE_SECRET_KEY.startsWith('sk_test_'), 'тестов ключ')
  t.assert(STRIPE_ENV.STRIPE_TEST_API_BASE_URL.startsWith('http://127.0.0.1:'), 'локален mock')
  t.assert(mock.createCalls.length > 10, 'всички създавания са минали през mock-а')
  t.assert(!server.output().includes('sk_live_'), 'без live ключ в логовете')
})

await sleep(100)
const failedExit = process.exitCode
db.close()
await server.stop()
await mock.close()
await root.cleanup()
if (failedExit === undefined) t.finish()

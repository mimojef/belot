/**
 * checkShopBannerOfferPauseHttp.ts
 *
 * „Празнични оферти“ — Пауза / Продължи на банер оферта край-до-край през РЕАЛНИЯ сървър (src/index.ts,
 * изолирана временна база) и локален Stripe mock. Без мрежа, без реални плащания.
 *
 *   H1. права и маршрути: само администратор; кампания за намаление няма пауза (404); невалидни преходи → 409
 *   H2. на пауза: офертата не е в списъка на играча и НЕ се купува (409 offer_unavailable, без Stripe сесия, без ledger ред)
 *   H3. вече започнато Stripe плащане преди паузата → webhook го кредитира по договорената цена (както при прекратяване)
 *   H4. „Продължи“: пак се купува; ID/цена/съдържание/срокове/изображение/статистика непроменени; журналът има paused/resumed
 *   H5. изтекъл краен срок: не може да се продължи (409); паузирана оферта изтича и се приключва
 *   H6. rollback чрез изключване на флага при паузирани оферти (документираната процедура): паузираната остава паузирана и
 *       невидима/некупуваема; пауза/продължи са недостъпни (403), прекратяване работи; включване отново → пак паузирана
 */
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import {
  httpJson, makeIsolatedServerRoot, paidSessionPayload, postWebhookEvent, registerUser, startShopServer,
  type TestUser,
} from './shopHttpHarness.js'
import { startStripeMock } from './stripeMockServer.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOfferPauseHttp')
const mock = await startStripeMock()
const root = await makeIsolatedServerRoot()
const STRIPE_ENV = { STRIPE_SECRET_KEY: 'sk_test_mock_key_no_network', STRIPE_TEST_API_BASE_URL: mock.baseUrl }
let server = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '1' })
const ADMIN_API = '/api/admin/shop-promotions'

const admin = await registerUser(server.port, root.databaseFile, 'admin')
const buyer = await registerUser(server.port, root.databaseFile, 'buyer')
const other = await registerUser(server.port, root.databaseFile, 'other')
const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

const get = <T = Record<string, any>>(sql: string, ...params: Array<string | number>): T | undefined => db.prepare(sql).get(...params) as T | undefined
const scalar = (sql: string, ...params: Array<string | number>): number => (db.prepare(sql).get(...params) as { c: number }).c
const wallet = (profileId: string): number => get<{ b: number }>('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?', profileId)?.b ?? 0
const adminCall = (method: string, path: string, body?: unknown) => httpJson(server.port, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const userCall = (user: TestUser, method: string, path: string, body?: unknown) => httpJson(server.port, method, `${ADMIN_API}${path}`, { cookie: user.cookie, body })
const offerCheckout = (user: TestUser, offerId: string, expected: number) =>
  httpJson(server.port, 'POST', '/api/shop/offer-checkout', { cookie: user.cookie, body: { offerId, expectedPriceCents: expected } })
const bannerList = async (user: TestUser): Promise<string[]> => {
  const r = await httpJson(server.port, 'GET', '/api/shop/promotions/banner-offers', { cookie: user.cookie })
  return (r.body.offers as Array<{ offerId: string }>).map((o) => o.offerId)
}
const IMAGE_DATA_URL = `data:image/png;base64,${(await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 220, g: 30, b: 30, alpha: 0.5 } } }).png().toBuffer()).toString('base64')}`

async function createOffer(name: string, coins: number, vipDays: number, priceCents: number, extra: Record<string, unknown> = {}): Promise<string> {
  const created = await adminCall('POST', '/offers', { name, coinsAmount: coins, vipDays, priceCents, ...extra })
  if (created.status !== 200) throw new Error(`create offer: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  const image = await adminCall('PUT', `/offers/${id}/image`, { imageDataUrl: IMAGE_DATA_URL })
  if (image.status !== 200) throw new Error(`offer image: ${image.status}`)
  const activated = await adminCall('POST', `/offers/${id}/activate`, { confirm: true })
  if (activated.status !== 200) throw new Error(`activate offer: ${activated.status} ${JSON.stringify(activated.body)}`)
  return id
}
const offerRow = (id: string) => get('SELECT * FROM shop_banner_offers WHERE offer_id = ?', id)!
const FIELDS = ['offer_id', 'name', 'coins_amount', 'vip_days', 'price_cents', 'currency', 'priority', 'frequency', 'starts_at', 'ends_at', 'image_id', 'started_at', 'created_at']

let offerId = ''
let discountId = ''

await t.check('[H1] права и маршрути: само администратор; кампания няма пауза; невалидни преходи → 409', async () => {
  offerId = await createOffer('Пауза Х', 1_000_000, 7, 599)
  const noRights = await userCall(buyer, 'POST', `/offers/${offerId}/pause`, {})
  t.assert(noRights.status === 401 || noRights.status === 403, `играч не може: ${noRights.status}`)
  t.assertEqual(offerRow(offerId).paused_at, null, 'нищо не е променено')
  // кампания за намаление: пауза не съществува
  const created = await adminCall('POST', '/discounts', { name: 'Кампания', rules: { categoryPercent: { coins: 10 } } })
  discountId = created.body.result.campaignId as string
  t.assertEqual((await adminCall('POST', `/discounts/${discountId}/pause`, {})).status, 404, 'кампания: няма пауза')
  t.assertEqual((await adminCall('POST', `/discounts/${discountId}/resume`, {})).status, 404, 'кампания: няма „продължи“')
  const resumeFirst = await adminCall('POST', `/offers/${offerId}/resume`, {})
  t.assertEqual(resumeFirst.status, 409, 'продължаване на непаузирана → 409')
})

let pendingSession = ''
await t.check('[H2] на пауза: не е в списъка и не се купува (409 offer_unavailable), без Stripe сесия и без ledger ред', async () => {
  t.assert((await bannerList(buyer)).includes(offerId), 'преди паузата е в списъка')
  // започнато плащане ПРЕДИ паузата (за H3)
  const started = await offerCheckout(buyer, offerId, 599)
  t.assertEqual(started.status, 200, `старт на плащане: ${JSON.stringify(started.body)}`)
  pendingSession = started.body.checkoutSessionId as string

  const paused = await adminCall('POST', `/offers/${offerId}/pause`, {})
  t.assertEqual(paused.status, 200, 'пауза')
  t.assertEqual((paused.body.result as { pausedAt: string | null }).pausedAt !== null, true, 'отговорът показва паузата')
  t.assertEqual((await bannerList(buyer)).includes(offerId), false, 'на пауза не е в списъка на играча')
  const sessionsBefore = mock.sessions.size
  const ledgerBefore = scalar('SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger')
  const blocked = await offerCheckout(other, offerId, 599)
  t.assert(blocked.status === 409 && blocked.body.code === 'offer_unavailable', JSON.stringify(blocked.body))
  t.assertEqual(mock.sessions.size, sessionsBefore, 'без нова Stripe сесия')
  t.assertEqual(scalar('SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger'), ledgerBefore, 'без нов ledger ред')
  const again = await offerCheckout(buyer, offerId, 599) // същият купувач с pending ред: пак не получава сесия
  t.assert(again.status === 409 && again.body.code === 'offer_unavailable', `повторен опит: ${JSON.stringify(again.body)}`)
})

await t.check('[H3] започнато плащане преди паузата → webhook го кредитира по договорената цена; статистиката се пази', async () => {
  const before = wallet(buyer.profileId)
  const session = mock.sessions.get(pendingSession)!
  t.assertEqual(await postWebhookEvent(server.port, paidSessionPayload(session)), 200, 'webhook приет')
  t.assertEqual(wallet(buyer.profileId) - before, 1_000_000, 'жълтиците са кредитирани')
  const row = get('SELECT status, price_cents FROM shop_offer_purchase_ledger WHERE provider_checkout_session_id = ?', pendingSession)!
  t.assertEqual([row.status, row.price_cents], ['paid', 599], 'ledger: платено на договорената цена')
  const list = await adminCall('GET', '')
  const stats = (list.body.offers as Array<{ offerId: string; stats: { purchasesCount: number; revenueCents: number } }>).find((o) => o.offerId === offerId)!.stats
  t.assertEqual([stats.purchasesCount, stats.revenueCents], [1, 599], 'статистиката е запазена при пауза')
  // повторен webhook → без втори кредит
  await postWebhookEvent(server.port, paidSessionPayload(session))
  t.assertEqual(wallet(buyer.profileId) - before, 1_000_000, 'без двоен кредит')
})

await t.check('[H4] „Продължи“: пак се купува; всички данни непроменени; журналът има paused/resumed', async () => {
  const before = offerRow(offerId)
  const resumed = await adminCall('POST', `/offers/${offerId}/resume`, {})
  t.assertEqual(resumed.status, 200, 'продължаване')
  const after = offerRow(offerId)
  t.assertEqual(after.paused_at, null, 'paused_at изчистено')
  for (const key of FIELDS) t.assertEqual(after[key], before[key], `${key} непроменено`)
  t.assert((await bannerList(other)).includes(offerId), 'пак е в списъка')
  const ok = await offerCheckout(other, offerId, 599)
  t.assertEqual(ok.status, 200, `нова покупка след „Продължи“: ${JSON.stringify(ok.body)}`)
  const events = (await adminCall('GET', '/events?subjectType=banner_offer&limit=100')).body.events as Array<{ subjectId: string; eventType: string }> | undefined
  const types = (events ?? []).filter((e) => e.subjectId === offerId).map((e) => e.eventType)
  t.assert(types.includes('paused') && types.includes('resumed'), `журнал: ${types.join(',')}`)
  const snapshot = (await adminCall('GET', '')).body.offers as Array<{ offerId: string; pausedAt: string | null; status: string }>
  const mine = snapshot.find((o) => o.offerId === offerId)!
  t.assertEqual([mine.status, mine.pausedAt], ['active', null], 'админ списъкът: активна, без пауза')
})

await t.check('[H5] изтекъл краен срок: не може да се продължи; паузираната изтича и се приключва', async () => {
  const soon = await createOffer('Кратка', 100_000, 0, 499, { endsAt: new Date(Date.now() + 4000).toISOString() })
  t.assertEqual((await adminCall('POST', `/offers/${soon}/pause`, {})).status, 200, 'пауза')
  await new Promise((resolve) => setTimeout(resolve, 5000))
  const late = await adminCall('POST', `/offers/${soon}/resume`, {})
  t.assertEqual(late.status, 409, `след срока: ${JSON.stringify(late.body)}`)
  t.assert(/изтекъл/.test(String(late.body.message)), 'ясно съобщение')
  t.assertEqual(offerRow(soon).status, 'finished', 'приключена')
  t.assertEqual((await bannerList(buyer)).includes(soon), false, 'не е в списъка')
  const blocked = await offerCheckout(other, soon, 499)
  t.assert(blocked.status === 409 && blocked.body.code === 'offer_unavailable', 'не се купува')
})

await t.check('[H6] флагът изключен при паузирана оферта: невидима, некупуваема, пауза/продължи 403, прекратяване работи; пак включен → пак паузирана', async () => {
  const paused = await createOffer('За rollback', 700_000, 0, 699)
  const live = await createOffer('Остава активна', 300_000, 0, 399)
  t.assertEqual((await adminCall('POST', `/offers/${paused}/pause`, {})).status, 200, 'пауза')
  // предварителната проверка от процедурата: паузираните са status='active' с paused_at — стар код без паузата би ги показал
  const hazard = db.prepare("SELECT offer_id FROM shop_banner_offers WHERE status = 'active' AND paused_at IS NOT NULL").all() as Array<{ offer_id: string }>
  t.assert(hazard.some((r) => r.offer_id === paused), 'паузираната е разпозната от SQL проверката на процедурата')

  await server.stop()
  server = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '0' })
  const before = offerRow(paused)
  t.assert(before.paused_at !== null && before.status === 'active', 'в базата остава паузирана')
  t.assertEqual((await bannerList(buyer)).length, 0, 'флагът изключен: няма банери за никого')
  const blocked = await offerCheckout(other, paused, 699)
  t.assert(blocked.status === 409 && blocked.body.code === 'offer_unavailable', `не се купува: ${JSON.stringify(blocked.body)}`)
  t.assertEqual((await adminCall('POST', `/offers/${paused}/resume`, {})).status, 403, '„Продължи“ е недостъпно при изключен флаг')
  t.assertEqual((await adminCall('POST', `/offers/${live}/pause`, {})).status, 403, '„Пауза“ е недостъпна при изключен флаг')
  t.assertEqual(offerRow(paused).paused_at, before.paused_at, 'паузата не е променена')

  // повторно включване: паузираната остава паузирана и невидима; другата активна се връща
  await server.stop()
  server = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '1' })
  const list = await bannerList(buyer)
  t.assertEqual(list.includes(paused), false, 'паузираната остава невидима')
  t.assertEqual(list.includes(live), true, 'непаузираната оферта се връща')
  t.assertEqual(offerRow(paused).paused_at, before.paused_at, 'паузата е непроменена след рестартите')

  // изключен флаг: прекратяването на паузирана оферта е разрешено (единствената безопасна стъпка преди връщане на стар код)
  await server.stop()
  server = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '0' })
  t.assertEqual((await adminCall('POST', `/offers/${paused}/stop`, {})).status, 200, 'прекратяване при изключен флаг')
  t.assertEqual(offerRow(paused).status, 'stopped', 'прекратена')
  const left = db.prepare("SELECT offer_id FROM shop_banner_offers WHERE status = 'active' AND paused_at IS NOT NULL").all() as Array<{ offer_id: string }>
  t.assertEqual(left.some((r) => r.offer_id === paused), false, 'SQL проверката вече не я открива')
})

await server.stop()
db.close()
await mock.close()
await root.cleanup()
t.finish()

/**
 * checkShopBannerOfferFrequencyEditHttp.ts
 *
 * „Празнични оферти“ — „Редактирай“ (само честота) на активна / паузирана / насрочена банер оферта край-до-край през РЕАЛНИЯ
 * сървър (src/index.ts, изолирана временна база), реален WebSocket и локален Stripe mock. Без мрежа, без реални плащания.
 *
 *   E1. права и маршрути: само администратор; кампания няма такъв маршрут (404); метод ≠ PUT → 405; невалидни/същи/чужди стойности → 400/404
 *   E2. активна оферта: сменя се САМО честотата — ID, статус, цена, съдържание, приоритет, срокове, изображение остават (вкл. при опит да се
 *       подадат други полета в тялото); журналът пази стара/нова стойност и администратора; GET админ списъкът я показва
 *   E3. паузирана и насрочена: същото; паузата/насрочването се запазват; чернова → 409, прекратена → 409
 *   E4. РЕАЛНО ВРЕМЕ през WebSocket: смяна на честотата при НЕПРОМЕНЕН набор от оферти → всеки онлайн профил получава нов `shop_banner_offers`
 *       с новата честота; отказана смяна и смяна на паузирана оферта → без push
 *   E5. история и покупки: last_shown_at не се пипа; започнато плащане преди смяната се кредитира по договорената цена; нова покупка след смяната — нормално
 *   E6. флагът изключен: смяната е недостъпна (403), нищо не се променя
 */
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import WebSocket from 'ws'
import {
  httpJson, makeIsolatedServerRoot, paidSessionPayload, postWebhookEvent, registerUser, sleep, startShopServer,
  type TestUser,
} from './shopHttpHarness.js'
import { startStripeMock } from './stripeMockServer.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOfferFrequencyEditHttp')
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
const all = <T = Record<string, any>>(sql: string, ...params: Array<string | number>): T[] => db.prepare(sql).all(...params) as T[]
const wallet = (profileId: string): number => get<{ b: number }>('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?', profileId)?.b ?? 0
const adminCall = (method: string, path: string, body?: unknown) => httpJson(server.port, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const userCall = (user: TestUser, method: string, path: string, body?: unknown) => httpJson(server.port, method, `${ADMIN_API}${path}`, { cookie: user.cookie, body })
const offerCheckout = (user: TestUser, offerId: string, expected: number) =>
  httpJson(server.port, 'POST', '/api/shop/offer-checkout', { cookie: user.cookie, body: { offerId, expectedPriceCents: expected } })
const IMAGE_DATA_URL = `data:image/png;base64,${(await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 30, g: 120, b: 220, alpha: 0.5 } } }).png().toBuffer()).toString('base64')}`
const NIL_UUID = '00000000-0000-4000-8000-000000000000'

async function createOffer(name: string, priceCents: number, frequency: string, mode: 'active' | 'scheduled' | 'draft' = 'active', extra: Record<string, unknown> = {}): Promise<string> {
  const created = await adminCall('POST', '/offers', {
    name, coinsAmount: 1_000_000, vipDays: 7, priceCents, frequency, priority: 50,
    ...(mode === 'scheduled' ? { startsAt: new Date(Date.now() + 6 * 3_600_000).toISOString() } : {}), ...extra,
  })
  if (created.status !== 200) throw new Error(`create offer: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  const image = await adminCall('PUT', `/offers/${id}/image`, { imageDataUrl: IMAGE_DATA_URL })
  if (image.status !== 200) throw new Error(`offer image: ${image.status}`)
  if (mode !== 'draft') {
    const activated = await adminCall('POST', `/offers/${id}/activate`, { confirm: true })
    if (activated.status !== 200) throw new Error(`activate offer: ${activated.status} ${JSON.stringify(activated.body)}`)
  }
  return id
}
const offerRow = (id: string) => get('SELECT * FROM shop_banner_offers WHERE offer_id = ?', id)!
const FIXED = ['offer_id', 'name', 'status', 'coins_amount', 'vip_days', 'price_cents', 'currency', 'priority', 'starts_at', 'ends_at', 'image_id', 'started_at', 'paused_at', 'created_at']
const pickFixed = (id: string) => Object.fromEntries(FIXED.map((k) => [k, offerRow(id)[k]]))
const freqEvents = (id: string) => all<{ payload_json: string; actor_profile_id: string; actor_display_name: string; actor_type: string }>(
  `SELECT payload_json, actor_profile_id, actor_display_name, actor_type FROM shop_promotion_events WHERE subject_id = ? AND event_type = 'frequency_changed' ORDER BY event_id`, id)
const put = (id: string, body: unknown) => adminCall('PUT', `/offers/${id}/frequency`, body)

// ─── WebSocket клиент (като браузъра: сесийна бисквитка) ───
type Live = { messages: Array<{ type?: string; offers?: Array<{ offerId: string; frequency: string }>; liveOfferIds?: string[] }>; close: () => void }
async function connectLive(user: TestUser): Promise<Live> {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { headers: { Cookie: user.cookie } })
  const messages: Live['messages'] = []
  socket.on('message', (data) => { try { messages.push(JSON.parse(String(data))) } catch { /* не е JSON */ } })
  await new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject) })
  return { messages, close: () => socket.close() }
}
const pushes = (live: Live) => live.messages.filter((m) => m.type === 'shop_banner_offers')
async function waitFor(label: string, probe: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { if (probe()) return; await sleep(80) }
  throw new Error(`Изтече времето: ${label}`)
}

let activeId = ''
let pausedId = ''
let scheduledId = ''

await t.check('[E1] права и маршрути: само администратор; кампания няма такъв маршрут; метод ≠ PUT → 405; невалидни → 400; чужд/непознат → 404', async () => {
  activeId = await createOffer('Активна', 599, 'every_session')
  const before = pickFixed(activeId)
  const noRights = await userCall(buyer, 'PUT', `/offers/${activeId}/frequency`, { frequency: 'hourly' })
  t.assert(noRights.status === 401 || noRights.status === 403, `играч не може: ${noRights.status}`)
  const anon = await httpJson(server.port, 'PUT', `${ADMIN_API}/offers/${activeId}/frequency`, { body: { frequency: 'hourly' } })
  t.assert(anon.status === 401 || anon.status === 403, `без сесия: ${anon.status}`)
  t.assertEqual(offerRow(activeId).frequency, 'every_session', 'нищо не е променено от неоторизирани')
  const campaign = await adminCall('POST', '/discounts', { name: 'Кампания', rules: { categoryPercent: { coins: 10 } } })
  const campaignId = campaign.body.result.campaignId as string
  t.assertEqual((await put(campaignId, { frequency: 'hourly' })).status, 404, 'за кампания няма маршрут')
  t.assertEqual((await adminCall('PUT', `/discounts/${campaignId}/frequency`, { frequency: 'hourly' })).status, 404, 'discounts/…/frequency → 404')
  t.assertEqual((await adminCall('POST', `/offers/${activeId}/frequency`, { frequency: 'hourly' })).status, 405, 'POST → 405')
  t.assertEqual((await adminCall('GET', `/offers/${activeId}/frequency`)).status, 405, 'GET → 405')
  t.assertEqual((await adminCall('DELETE', `/offers/${activeId}/frequency`)).status, 405, 'DELETE → 405')
  for (const bad of ['weekly', '', 'HOURLY', null, 5, {}, ['hourly']]) {
    const r = await put(activeId, { frequency: bad })
    t.assertEqual(r.status, 400, `невалидна стойност ${JSON.stringify(bad)} → 400`)
  }
  t.assertEqual((await put(activeId, {})).status, 400, 'липсваща честота → 400')
  t.assertEqual((await put(activeId, { frequency: 'every_session' })).status, 400, 'същата честота → 400')
  t.assertEqual((await put(NIL_UUID, { frequency: 'hourly' })).status, 404, 'непозната оферта → 404')
  t.assertEqual(pickFixed(activeId), before, 'всичко непроменено след отказите')
  t.assertEqual(freqEvents(activeId).length, 0, 'отказите не пишат в журнала')
})

await t.check('[E2] активна: сменя се само честотата (други полета в тялото се игнорират); журнал стара/нова + администратор; админ списък', async () => {
  const before = pickFixed(activeId)
  const r = await put(activeId, { frequency: 'hourly', name: 'ХАКНАТО', priceCents: 1, coinsAmount: 1, priority: 1, startsAt: '2030-01-01T00:00:00.000Z', endsAt: '2031-01-01T00:00:00.000Z', status: 'stopped' })
  t.assertEqual(r.status, 200, `смяна: ${JSON.stringify(r.body)}`)
  t.assertEqual((r.body.result as { frequency: string }).frequency, 'hourly', 'отговорът връща новата честота')
  t.assertEqual(pickFixed(activeId), before, 'ID/име/цена/съдържание/приоритет/срокове/статус/изображение — непроменени')
  const raw = offerRow(activeId)
  t.assertEqual([raw.frequency, raw.repeat_minutes], ['every_session', 60], 'в базата: hourly = every_session + 60')
  const events = freqEvents(activeId)
  t.assertEqual(events.length, 1, 'един запис в журнала')
  const payload = JSON.parse(events[0]!.payload_json) as Record<string, unknown>
  t.assertEqual([payload.from, payload.to, payload.status, payload.paused], ['every_session', 'hourly', 'active', false], 'стара → нова, статус, пауза')
  t.assertEqual([events[0]!.actor_type, events[0]!.actor_profile_id], ['admin', admin.profileId], 'кой е променил')
  t.assert(typeof events[0]!.actor_display_name === 'string' && events[0]!.actor_display_name.length > 0, 'името на администратора е в журнала')
  const list = (await adminCall('GET', '')).body.offers as Array<{ offerId: string; frequency: string; status: string }>
  const mine = list.find((o) => o.offerId === activeId)!
  t.assertEqual([mine.frequency, mine.status], ['hourly', 'active'], 'админ списъкът: часова, активна')
  const eventsApi = (await adminCall('GET', `/events?subjectType=banner_offer&subjectId=${activeId}&limit=50`)).body.events as Array<{ eventType: string; payload: { from: string; to: string } }>
  const apiEvent = eventsApi.find((e) => e.eventType === 'frequency_changed')
  t.assertEqual([apiEvent?.payload.from, apiEvent?.payload.to], ['every_session', 'hourly'], 'GET /events връща стара и нова стойност')
  // обратно + през всички честоти
  for (const next of ['daily', 'once_per_profile', 'every_session', 'hourly']) {
    t.assertEqual((await put(activeId, { frequency: next })).status, 200, `→ ${next}`)
    t.assertEqual((offerRow(activeId).frequency === 'every_session' && offerRow(activeId).repeat_minutes === 60) ? 'hourly' : offerRow(activeId).frequency, next, `в базата: ${next}`)
  }
  t.assertEqual(freqEvents(activeId).length, 5, 'всяка смяна е отделен запис')
  t.assertEqual(pickFixed(activeId), before, 'и след всички смени — само честота')
})

await t.check('[E3] паузирана и насрочена: същото; паузата/насрочването се запазват; чернова → 409; прекратена → 409', async () => {
  pausedId = await createOffer('Паузирана', 499, 'daily')
  t.assertEqual((await adminCall('POST', `/offers/${pausedId}/pause`, {})).status, 200, 'пауза')
  const pausedBefore = pickFixed(pausedId)
  const pr = await put(pausedId, { frequency: 'hourly' })
  t.assertEqual(pr.status, 200, `паузирана: ${JSON.stringify(pr.body)}`)
  t.assertEqual(pickFixed(pausedId), pausedBefore, 'паузирана: паузата и данните непроменени')
  t.assert(pausedBefore.paused_at !== null, 'паузата е запазена')
  const pp = JSON.parse(freqEvents(pausedId)[0]!.payload_json) as Record<string, unknown>
  t.assertEqual([pp.from, pp.to, pp.paused], ['daily', 'hourly', true], 'журналът отбелязва паузата')

  scheduledId = await createOffer('Насрочена', 499, 'once_per_profile', 'scheduled')
  const scheduledBefore = pickFixed(scheduledId)
  t.assertEqual(scheduledBefore.status, 'scheduled', 'насрочена')
  t.assertEqual((await put(scheduledId, { frequency: 'every_session' })).status, 200, 'насрочена: смяна')
  t.assertEqual(pickFixed(scheduledId), scheduledBefore, 'насрочена: данните и графикът непроменени')
  t.assertEqual(offerRow(scheduledId).frequency, 'every_session', 'насрочена: нова честота')

  const draftId = await createOffer('Чернова', 499, 'daily', 'draft')
  const draft = await put(draftId, { frequency: 'hourly' })
  t.assertEqual(draft.status, 409, 'чернова → 409 (има пълен редактор)')
  t.assertEqual(offerRow(draftId).frequency, 'daily', 'чернова непроменена')
  const stoppedId = await createOffer('Прекратена', 499, 'daily')
  t.assertEqual((await adminCall('POST', `/offers/${stoppedId}/stop`, {})).status, 200, 'стоп')
  const stopped = await put(stoppedId, { frequency: 'hourly' })
  t.assertEqual(stopped.status, 409, `прекратена → 409: ${JSON.stringify(stopped.body)}`)
  t.assertEqual(offerRow(stoppedId).frequency, 'daily', 'прекратена непроменена')
})

await t.check('[E4] реално време по WebSocket: смяна при непроменен набор → push с новата честота; отказана смяна и паузирана оферта → без push', async () => {
  const liveA = await connectLive(buyer)
  const liveB = await connectLive(other)
  try {
    await waitFor('bootstrap push (двамата)', () => pushes(liveA).length >= 1 && pushes(liveB).length >= 1)
    const idsOf = (live: Live) => (pushes(live).at(-1)!.liveOfferIds ?? []).slice().sort()
    const setBefore = idsOf(liveA)
    t.assert(setBefore.includes(activeId) && !setBefore.includes(pausedId), 'активната е публична, паузираната — не')
    const countA = pushes(liveA).length
    const countB = pushes(liveB).length
    // текущата честота на activeId е hourly (последна от E2) → сменяме към daily
    const r = await put(activeId, { frequency: 'daily' })
    t.assertEqual(r.status, 200, 'смяна')
    await waitFor('push към двамата', () => pushes(liveA).length > countA && pushes(liveB).length > countB)
    for (const live of [liveA, liveB]) {
      const last = pushes(live).at(-1)!
      t.assertEqual((last.liveOfferIds ?? []).slice().sort(), setBefore, 'наборът от оферти е НЕПРОМЕНЕН')
      const mine = last.offers?.find((o) => o.offerId === activeId)
      t.assertEqual(mine?.frequency, 'daily', 'push-ът носи новата честота')
    }
    // отказана смяна (същата) → без push
    const quietA = pushes(liveA).length
    t.assertEqual((await put(activeId, { frequency: 'daily' })).status, 400, 'същата честота → 400')
    // смяна на паузирана оферта → без push (не е публична)
    t.assertEqual((await put(pausedId, { frequency: 'every_session' })).status, 200, 'паузирана: смяна')
    await sleep(1500)
    t.assertEqual(pushes(liveA).length, quietA, 'нито отказ, нито паузирана оферта пращат push')
    // „Продължи“ на паузираната → влиза с НОВАТА честота (every_session)
    t.assertEqual((await adminCall('POST', `/offers/${pausedId}/resume`, {})).status, 200, 'продължи')
    await waitFor('push след „Продължи“', () => pushes(liveA).length > quietA)
    const resumed = pushes(liveA).at(-1)!.offers?.find((o) => o.offerId === pausedId)
    t.assertEqual(resumed?.frequency, 'every_session', 'продължената паузирана оферта идва с новата честота')
  } finally {
    liveA.close(); liveB.close()
  }
})

await t.check('[E5] история и покупки: last_shown_at не се пипа; започнато плащане преди смяната се кредитира по договорената цена; нова покупка след смяната — нормално', async () => {
  const offerId = await createOffer('За покупка', 599, 'daily')
  const shownRes = await httpJson(server.port, 'POST', `/api/shop/promotions/banner-offers/${offerId}/shown`, { cookie: buyer.cookie, body: {} })
  t.assertEqual(shownRes.status, 200, `показано отчетено: ${JSON.stringify(shownRes.body)}`)
  const historyBefore = all('SELECT * FROM shop_banner_offer_frequency WHERE offer_id = ? ORDER BY profile_id', offerId)
  t.assertEqual(historyBefore.length, 1, 'има история')
  const started = await offerCheckout(buyer, offerId, 599)
  t.assertEqual(started.status, 200, `старт на плащане: ${JSON.stringify(started.body)}`)
  const session = mock.sessions.get(started.body.checkoutSessionId as string)!
  for (const next of ['hourly', 'every_session', 'once_per_profile']) t.assertEqual((await put(offerId, { frequency: next })).status, 200, `смяна → ${next}`)
  t.assertEqual(all('SELECT * FROM shop_banner_offer_frequency WHERE offer_id = ? ORDER BY profile_id', offerId), historyBefore, 'last_shown_at и редовете са същите')
  const walletBefore = wallet(buyer.profileId)
  t.assertEqual(await postWebhookEvent(server.port, paidSessionPayload(session)), 200, 'webhook приет')
  t.assertEqual(wallet(buyer.profileId) - walletBefore, 1_000_000, 'кредитирано по договореното')
  const ledger = get('SELECT status, price_cents FROM shop_offer_purchase_ledger WHERE provider_checkout_session_id = ?', session.id as string)!
  t.assertEqual([ledger.status, ledger.price_cents], ['paid', 599], 'ledger: платено на договорената цена')
  const stats = ((await adminCall('GET', '')).body.offers as Array<{ offerId: string; stats: { purchasesCount: number; revenueCents: number } }>).find((o) => o.offerId === offerId)!.stats
  t.assertEqual([stats.purchasesCount, stats.revenueCents], [1, 599], 'покупки и приход — запазени')
  const again = await offerCheckout(other, offerId, 599)
  t.assertEqual(again.status, 200, `нова покупка след смяната: ${JSON.stringify(again.body)}`)
  t.assertEqual(offerRow(offerId).price_cents, 599, 'цената е непроменена')
})

await t.check('[E6] флагът изключен: смяната е недостъпна (403) и нищо не се променя; пак включен → работи', async () => {
  const id = await createOffer('За флаг', 399, 'daily')
  await server.stop()
  server = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '0' })
  const before = offerRow(id)
  const blocked = await put(id, { frequency: 'hourly' })
  t.assertEqual(blocked.status, 403, `изключен флаг: ${JSON.stringify(blocked.body)}`)
  t.assertEqual(offerRow(id), before, 'редът е непроменен')
  await server.stop()
  server = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '1' })
  t.assertEqual((await put(id, { frequency: 'hourly' })).status, 200, 'включен: работи')
})

await server.stop()
db.close()
await mock.close()
await root.cleanup()
t.finish()

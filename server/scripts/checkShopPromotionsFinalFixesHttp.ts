/**
 * checkShopPromotionsFinalFixesHttp.ts
 *
 * „Празнични оферти“, Етап 2 — финални корекции след независимия финансов одит,
 * край-до-край през РЕАЛНИЯ сървър (src/index.ts, изолирана временна база) и
 * локален Stripe mock. Без мрежа, без реални плащания, без production ключове/база.
 *
 *   L6  подарък с намаление (монети, VIP, пакет): приятелство, промоционална цена,
 *       правилен получател, начисляване, липса на двойно начисляване
 *   L3  режим „Преглед“ блокира покупките в трите checkout handler-а (вкл. подаръци,
 *       legacy POST /api/shop/purchases и resume-checkout); започнато плащане и неговият
 *       webhook остават незасегнати; други профили не се влияят
 *   L2  състезание между Stripe create и записа на сесията (coin / VIP / bundle /
 *       shop_offer): 409 без URL, новата неизползвана сесия се прекратява, а валидна
 *       конкурентно присъединена сесия не се докосва
 *   M2  изключен флаг: администраторът може да СПРЕ (но не да създава/стартира/променя),
 *       публично няма промоции и нови покупки, изтеклите се приключват и каталогът се
 *       освобождава без повторно включване на флага
 */
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import {
  httpJson, makeIsolatedServerRoot, paidSessionPayload, postWebhookEvent, registerUser, sleep, startShopServer,
  type RunningServer, type TestUser,
} from './shopHttpHarness.js'
import { startStripeMock } from './stripeMockServer.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsFinalFixesHttp')
const mock = await startStripeMock()
const root = await makeIsolatedServerRoot()
const STRIPE_ENV = { STRIPE_SECRET_KEY: 'sk_test_mock_key_no_network', STRIPE_TEST_API_BASE_URL: mock.baseUrl }
const ADMIN_API = '/api/admin/shop-promotions'

let server: RunningServer = await startShopServer(root, { ...STRIPE_ENV, SHOP_PROMOTIONS_ENABLED: '1' })
// Диагностика: при необработена грешка (напр. прекъсната връзка) показва края на изхода на сървъра.
process.on('uncaughtException', (error) => {
  console.error(`СЪРВЪРЪТ (край на изхода):\n${server.output().slice(-3500)}`)
  throw error
})

const admin = await registerUser(server.port, root.databaseFile, 'admin')
const names = ['payer', 'friend', 'other', 'rc', 'rv', 'rb', 'ro', 'rx', 'plain']
const users: Record<string, TestUser> = {}
for (const name of names) users[name] = await registerUser(server.port, root.databaseFile, name)
const { payer, friend, other, rc, rv, rb, ro, rx, plain } = users as Record<string, TestUser> & {
  payer: TestUser; friend: TestUser; other: TestUser; rc: TestUser; rv: TestUser; rb: TestUser; ro: TestUser; rx: TestUser; plain: TestUser
}

const db = new DatabaseSync(root.databaseFile)
db.exec('PRAGMA busy_timeout = 5000;')
db.prepare(`UPDATE accounts SET role='admin' WHERE email=?`).run(admin.email)

type Row = Record<string, any>
const get = (sql: string, ...params: Array<string | number>): Row | undefined => db.prepare(sql).get(...params) as Row | undefined
const scalar = (sql: string, ...params: Array<string | number>): number => (db.prepare(sql).get(...params) as { c: number }).c
const wallet = (profileId: string): number => (get('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?', profileId)?.b as number | undefined) ?? 0
const vipUntil = (profileId: string): string | null => (get('SELECT active_until AS a FROM vip_status WHERE profile_id = ?', profileId)?.a as string | undefined) ?? null
const post = (path: string, user: TestUser | null, body: unknown) => httpJson(server.port, 'POST', path, { ...(user ? { cookie: user.cookie } : {}), body })
const getJson = (path: string, user: TestUser | null) => httpJson(server.port, 'GET', path, user ? { cookie: user.cookie } : {})
const adminCall = (method: string, path: string, body?: unknown) => httpJson(server.port, method, `${ADMIN_API}${path}`, { cookie: admin.cookie, body })
const userAdminCall = (user: TestUser | null, method: string, path: string, body?: unknown) =>
  httpJson(server.port, method, `${ADMIN_API}${path}`, { ...(user ? { cookie: user.cookie } : {}), body })

const IMAGE_DATA_URL = `data:image/png;base64,${(await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 30, g: 120, b: 220, alpha: 0.5 } } }).png().toBuffer()).toString('base64')}`

async function createCampaign(name: string, rules: unknown, endsAt?: string, activate = true): Promise<string> {
  const created = await adminCall('POST', '/discounts', { name, rules, ...(endsAt ? { endsAt } : {}) })
  if (created.status !== 200) throw new Error(`create discount: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.campaignId as string
  if (!activate) return id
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
async function createOffer(name: string, coinsAmount: number, vipDays: number, priceCents: number, endsAt?: string): Promise<string> {
  const created = await adminCall('POST', '/offers', { name, coinsAmount, vipDays, priceCents, ...(endsAt ? { endsAt } : {}) })
  if (created.status !== 200) throw new Error(`create offer: ${created.status} ${JSON.stringify(created.body)}`)
  const id = created.body.result.offerId as string
  const image = await adminCall('PUT', `/offers/${id}/image`, { imageDataUrl: IMAGE_DATA_URL })
  if (image.status !== 200) throw new Error(`offer image: ${image.status} ${JSON.stringify(image.body)}`)
  const activated = await adminCall('POST', `/offers/${id}/activate`, { confirm: true })
  if (activated.status !== 200) throw new Error(`activate offer: ${activated.status} ${JSON.stringify(activated.body)}`)
  return id
}

const COIN = get(`SELECT package_id, price_cents, yellow_coins_amount FROM coin_packages WHERE status = 'active' ORDER BY price_cents LIMIT 1`)!
const REGULAR_COIN = COIN.price_cents as number
const sessionOf = (id: string) => {
  const s = mock.sessions.get(id)
  if (!s) throw new Error(`mock сесия ${id} липсва`)
  return s
}
const pay = (id: string, over: Record<string, unknown> = {}, opts = {}) => postWebhookEvent(server.port, paidSessionPayload(sessionOf(id), over), opts)
const coinCheckout = (user: TestUser, extra: Record<string, unknown> = {}) => post('/api/shop/checkout', user, { packageId: COIN.package_id, ...extra })
const vipCheckout = (user: TestUser, extra: Record<string, unknown> = {}) => post('/api/vip/checkout', user, { packageId: 'vip_30', ...extra })

let bundleId = ''
{
  const created = await httpJson(server.port, 'POST', '/api/admin/bundle-packages', {
    cookie: admin.cookie,
    body: { packageKey: 'final-fixes', title: 'Пакет корекции', description: 'd', yellowCoinsAmount: 700_000, vipDays: 20, priceCents: 1500, currency: 'EUR', status: 'active', sortOrder: 9 },
  })
  if (created.status !== 200) throw new Error(`bundle: ${created.status} ${JSON.stringify(created.body)}`)
  bundleId = created.body.package.packageId as string
}
const bundleCheckout = (user: TestUser, extra: Record<string, unknown> = {}) => post('/api/shop/bundle-checkout', user, { packageId: bundleId, ...extra })

function makeFriends(a: TestUser, b: TestUser): void {
  const [lower, higher] = [a.profileId, b.profileId].sort() as [string, string]
  db.prepare(`INSERT INTO profile_friendships (friendship_id, requester_profile_id, addressee_profile_id, lower_profile_id, higher_profile_id, status, kind)
              VALUES (?, ?, ?, ?, ?, 'accepted', 'friend')`).run(randomUUID(), a.profileId, b.profileId, lower, higher)
}

// ═══ L6. Подарък с намаление ═══

await t.check('[L6] подарък с намаление (монети): приятелство, промо цена в Stripe и ledger, получател, начисляване веднъж, без двойно начисляване', async () => {
  makeFriends(payer, friend)
  const campaign = await createCampaign('Подаръци −20%', { globalPercent: 20 })
  try {
    // Остаряла (редовна) цена за подарък → 409 със сегашната, без сесия и без ред
    const sessionsBefore = mock.sessions.size
    const stale = await coinCheckout(payer, { recipientProfileId: friend.profileId, expectedPriceCents: REGULAR_COIN })
    t.assert(stale.status === 409 && stale.body.code === 'price_changed' && stale.body.currentPriceCents < REGULAR_COIN, JSON.stringify(stale.body))
    t.assertEqual(mock.sessions.size, sessionsBefore, 'без Stripe сесия при остаряла цена')
    const discounted = stale.body.currentPriceCents as number

    const gift = await coinCheckout(payer, { recipientProfileId: friend.profileId, expectedPriceCents: discounted })
    t.assert(gift.status === 200, JSON.stringify(gift.body))
    const sid = gift.body.checkoutSessionId as string
    const s = sessionOf(sid)
    t.assertEqual([s.amount_total, s.metadata.profileId, s.metadata.recipientProfileId], [discounted, payer.profileId, friend.profileId], 'Stripe: промо сума, платец, получател')
    const row = get('SELECT * FROM coin_purchase_ledger WHERE provider_checkout_session_id = ?', sid)!
    t.assertEqual(
      [row.profile_id, row.recipient_profile_id, row.price_cents, row.regular_price_cents, row.promotion_id, row.yellow_coins_amount],
      [payer.profileId, friend.profileId, discounted, REGULAR_COIN, campaign, COIN.yellow_coins_amount],
      'ledger: платец, получател, промо цена, редовна цена, кампания, жълтици',
    )

    const payerBefore = wallet(payer.profileId)
    const friendBefore = wallet(friend.profileId)
    t.assertEqual(await pay(sid, {}, { eventId: 'evt_gift_1' }), 200, 'webhook')
    t.assertEqual([wallet(friend.profileId) - friendBefore, wallet(payer.profileId) - payerBefore], [COIN.yellow_coins_amount, 0], 'получателят получава, платецът не')
    t.assertEqual(get('SELECT status FROM coin_purchase_ledger WHERE provider_checkout_session_id = ?', sid)!.status, 'paid', 'редът е paid')

    // Повторно и конкурентно доставяне — без двойно начисляване
    const repeats = await Promise.all([
      pay(sid, {}, { eventId: 'evt_gift_2' }), pay(sid, {}, { eventId: 'evt_gift_3' }), pay(sid, {}, { eventId: 'evt_gift_4' }),
    ])
    t.assertEqual(repeats, [200, 200, 200], 'повторни webhook-ове')
    t.assertEqual([wallet(friend.profileId) - friendBefore, wallet(payer.profileId) - payerBefore], [COIN.yellow_coins_amount, 0], 'без двойно начисляване')

    // Грешна сума за подаръка → не се начислява
    const wrong = await coinCheckout(payer, { recipientProfileId: friend.profileId, expectedPriceCents: discounted })
    t.assert(wrong.status === 200, JSON.stringify(wrong.body))
    const wrongSession = wrong.body.checkoutSessionId as string
    t.assertEqual(await pay(wrongSession, { amount_total: discounted - 1 }, { eventId: 'evt_gift_wrong' }), 200, 'webhook с грешна сума се записва за преглед')
    t.assertEqual(wallet(friend.profileId) - friendBefore, COIN.yellow_coins_amount, 'грешна сума не начислява')
  } finally {
    await stopCampaign(campaign)
  }
})

await t.check('[L6b] подарък с намаление (VIP и пакет): промо цена, получател получава, платецът не', async () => {
  const campaign = await createCampaign('Подаръци VIP/пакет −20%', { globalPercent: 20 })
  try {
    const vipProbe = await vipCheckout(payer, { recipientProfileId: friend.profileId, expectedPriceCents: 1 })
    t.assert(vipProbe.status === 409 && vipProbe.body.code === 'price_changed', JSON.stringify(vipProbe.body))
    const vipPrice = vipProbe.body.currentPriceCents as number
    t.assert(vipPrice < (vipProbe.body.regularPriceCents as number), 'VIP е с намаление')
    const vipGift = await vipCheckout(payer, { recipientProfileId: friend.profileId, expectedPriceCents: vipPrice })
    t.assert(vipGift.status === 200, JSON.stringify(vipGift.body))
    const vipSid = vipGift.body.checkoutSessionId as string
    t.assertEqual(sessionOf(vipSid).amount_total, vipPrice, 'Stripe сума = промо')
    const vipRow = get('SELECT * FROM vip_purchase_ledger WHERE provider_checkout_session_id = ?', vipSid)!
    t.assertEqual([vipRow.profile_id, vipRow.recipient_profile_id, vipRow.price_cents_snapshot, vipRow.promotion_id], [payer.profileId, friend.profileId, vipPrice, campaign], 'VIP ledger')
    const payerVipBefore = vipUntil(payer.profileId)
    t.assertEqual(await pay(vipSid, {}, { eventId: 'evt_vipgift_1' }), 200, 'webhook VIP')
    t.assert(vipUntil(friend.profileId) !== null, 'получателят има VIP')
    t.assertEqual(vipUntil(payer.profileId), payerVipBefore, 'платецът не получава VIP')
    const friendVip = vipUntil(friend.profileId)
    t.assertEqual(await pay(vipSid, {}, { eventId: 'evt_vipgift_2' }), 200, 'повторение')
    t.assertEqual(vipUntil(friend.profileId), friendVip, 'VIP не е удължен втори път')

    const bundleProbe = await bundleCheckout(payer, { recipientProfileId: friend.profileId, expectedPriceCents: 1 })
    t.assert(bundleProbe.status === 409 && bundleProbe.body.code === 'price_changed', JSON.stringify(bundleProbe.body))
    const bundlePrice = bundleProbe.body.currentPriceCents as number
    t.assertEqual(bundlePrice, 1200, 'пакетът е с −20% от 1500')
    const bundleGift = await bundleCheckout(payer, { recipientProfileId: friend.profileId, expectedPriceCents: bundlePrice })
    t.assert(bundleGift.status === 200, JSON.stringify(bundleGift.body))
    const bundleSid = bundleGift.body.checkoutSessionId as string
    t.assertEqual(sessionOf(bundleSid).amount_total, bundlePrice, 'Stripe сума = промо')
    const friendCoinsBefore = wallet(friend.profileId)
    const payerCoinsBefore = wallet(payer.profileId)
    t.assertEqual(await pay(bundleSid, {}, { eventId: 'evt_bundlegift_1' }), 200, 'webhook пакет')
    t.assertEqual([wallet(friend.profileId) - friendCoinsBefore, wallet(payer.profileId) - payerCoinsBefore], [700_000, 0], 'жълтиците отиват при получателя')
    t.assertEqual(await pay(bundleSid, {}, { eventId: 'evt_bundlegift_2' }), 200, 'повторение')
    t.assertEqual(wallet(friend.profileId) - friendCoinsBefore, 700_000, 'без двойно начисляване')
  } finally {
    await stopCampaign(campaign)
  }
})

// ═══ L3. Режим „Преглед“ ═══

await t.check('[L3] режим „Преглед“: покупките са блокирани в coin/VIP/bundle (вкл. подаръци, legacy, resume); започнато плащане и други профили не се засягат', async () => {
  // Администраторът започва плащане ПРЕДИ прегледа (извън режима).
  const started = await coinCheckout(admin, { expectedPriceCents: REGULAR_COIN })
  t.assert(started.status === 200, JSON.stringify(started.body))
  const startedSession = started.body.checkoutSessionId as string
  const startedPurchaseId = started.body.purchase.purchaseId as string

  const draftId = await createCampaign('Чернова за преглед', { globalPercent: 30 }, undefined, false)
  const preview = await adminCall('PUT', '/preview', { discountCampaignId: draftId })
  t.assert(preview.status === 200, JSON.stringify(preview.body))

  const ledgerCounts = () => [scalar('SELECT COUNT(*) AS c FROM coin_purchase_ledger'), scalar('SELECT COUNT(*) AS c FROM vip_purchase_ledger'), scalar('SELECT COUNT(*) AS c FROM bundle_purchase_ledger')]
  const before = ledgerCounts()
  const sessionsBefore = mock.sessions.size
  const blocked: Array<[string, Awaited<ReturnType<typeof coinCheckout>>]> = [
    ['coin', await coinCheckout(admin, { expectedPriceCents: REGULAR_COIN })],
    ['coin подарък', await coinCheckout(admin, { recipientProfileId: friend.profileId, expectedPriceCents: REGULAR_COIN })],
    ['legacy /purchases', await post('/api/shop/purchases', admin, { packageId: COIN.package_id })],
    ['vip', await vipCheckout(admin)],
    ['vip подарък', await vipCheckout(admin, { recipientProfileId: friend.profileId })],
    ['bundle', await bundleCheckout(admin)],
    ['bundle подарък', await bundleCheckout(admin, { recipientProfileId: friend.profileId })],
    ['resume', await post(`/api/shop/purchases/${startedPurchaseId}/resume-checkout`, admin, {})],
  ]
  for (const [label, reply] of blocked) {
    t.assert(reply.status === 409 && reply.body.code === 'preview_mode', `${label}: ${reply.status} ${JSON.stringify(reply.body)}`)
  }
  t.assertEqual(ledgerCounts(), before, 'никакви нови редове в ledger-ите')
  t.assertEqual(mock.sessions.size, sessionsBefore, 'никакви нови Stripe сесии')

  // Изолация: друг профил купува нормално по същото време.
  const normal = await coinCheckout(other, { expectedPriceCents: REGULAR_COIN })
  t.assert(normal.status === 200 && sessionOf(normal.body.checkoutSessionId).amount_total === REGULAR_COIN, JSON.stringify(normal.body))

  // Вече започнатото плащане (webhook) не е засегнато от прегледа.
  const walletBefore = wallet(admin.profileId)
  t.assertEqual(await pay(startedSession, {}, { eventId: 'evt_preview_started' }), 200, 'webhook за започнатото плащане')
  t.assertEqual(wallet(admin.profileId) - walletBefore, COIN.yellow_coins_amount, 'започнатото плащане се кредитира и в режим „Преглед“')

  // Излизане от прегледа → покупката отново е възможна.
  const cleared = await adminCall('DELETE', '/preview')
  t.assert(cleared.status === 200, JSON.stringify(cleared.body))
  const after = await coinCheckout(admin, { expectedPriceCents: REGULAR_COIN })
  t.assert(after.status === 200, `след изход от прегледа: ${JSON.stringify(after.body)}`)
})

// ═══ L2. Състезание create → attach ═══

const ledgerOf = { coin: 'coin_purchase_ledger', vip: 'vip_purchase_ledger', bundle: 'bundle_purchase_ledger', offer: 'shop_offer_purchase_ledger' } as const
type Kind = keyof typeof ledgerOf

function latestRow(kind: Kind, profileId: string): Row {
  return get(`SELECT * FROM ${ledgerOf[kind]} WHERE profile_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`, profileId)!
}
async function raceOnce(
  kind: Kind,
  user: TestUser,
  request: () => ReturnType<typeof coinCheckout>,
  mutate: (purchaseId: string) => void,
): Promise<{ reply: Awaited<ReturnType<typeof coinCheckout>>; purchaseId: string }> {
  const sessionsBefore = new Set(mock.sessions.keys())
  mock.setCreateDelayMs(700)
  const pending = request()
  let purchaseId = ''
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    await sleep(60)
    const row = get(`SELECT purchase_id FROM ${ledgerOf[kind]} WHERE profile_id = ? AND status = 'pending' AND hidden_at IS NULL`, user.profileId)
    if (row !== undefined) { purchaseId = row.purchase_id as string; break }
  }
  if (purchaseId === '') throw new Error(`${kind}: pending ред не се появи`)
  await sleep(150)
  mutate(purchaseId)
  const reply = await pending
  mock.setCreateDelayMs(0)
  const created = [...mock.sessions.values()].filter((s) => !sessionsBefore.has(s.id))
  t.assertEqual(created.length, 1, `${kind}: точно една нова Stripe сесия е създадена в състезанието`)
  const session = created[0]!
  t.assertEqual(session.metadata.purchaseId, purchaseId, `${kind}: сесията е за същата покупка`)
  return { reply, purchaseId }
}
const cancelRow = (kind: Kind) => (purchaseId: string): void => {
  db.prepare(`UPDATE ${ledgerOf[kind]} SET status = 'canceled' WHERE purchase_id = ?`).run(purchaseId)
}
const attachOther = (kind: Kind) => (purchaseId: string): void => {
  db.prepare(`UPDATE ${ledgerOf[kind]} SET provider_checkout_session_id = 'cs_test_concurrent_other' WHERE purchase_id = ?`).run(purchaseId)
}

let raceOfferId = ''
const raceRequests: Record<Kind, (user: TestUser) => ReturnType<typeof coinCheckout>> = {
  coin: (user) => coinCheckout(user, { expectedPriceCents: REGULAR_COIN }),
  vip: (user) => vipCheckout(user),
  bundle: (user) => bundleCheckout(user, { expectedPriceCents: 1500 }),
  offer: (user) => post('/api/shop/offer-checkout', user, { offerId: raceOfferId, expectedPriceCents: 299 }),
}
raceOfferId = await createOffer('Състезание', 90_000, 0, 299)

const raceUsers: Record<Kind, TestUser> = { coin: rc, vip: rv, bundle: rb, offer: ro }
for (const kind of ['coin', 'vip', 'bundle', 'offer'] as Kind[]) {
  await t.check(`[L2-${kind}] ред прекратен докато Stripe създава сесията → 409 без URL; новата неизползвана сесия е прекратена; редът не получава непотвърдена сесия; нова покупка след това работи`, async () => {
    const user = raceUsers[kind]
    const expiredBefore = mock.expireCalls.length
    const { reply, purchaseId } = await raceOnce(kind, user, () => raceRequests[kind](user), cancelRow(kind))
    t.assert(reply.status === 409 && reply.body.code === 'checkout_session_not_recorded', `${reply.status} ${JSON.stringify(reply.body)}`)
    t.assert(reply.body.checkoutUrl === undefined && reply.body.checkoutSessionId === undefined, 'без URL и без session id в отговора')
    const row = get(`SELECT * FROM ${ledgerOf[kind]} WHERE purchase_id = ?`, purchaseId)!
    t.assertEqual([row.status, row.provider_checkout_session_id], ['canceled', null], 'редът е непроменен — без непотвърдена сесия')
    const newlyExpired = mock.expireCalls.slice(expiredBefore)
    t.assertEqual(newlyExpired.length, 1, 'точно една сесия е прекратена в Stripe')
    t.assertEqual(sessionOf(newlyExpired[0]!).metadata.purchaseId, purchaseId, 'прекратена е именно неприетата сесия')
    t.assertEqual(sessionOf(newlyExpired[0]!).status, 'expired', 'статус expired в Stripe')

    const retry = await raceRequests[kind](user)
    t.assert(retry.status === 200 && typeof retry.body.checkoutUrl === 'string', `нова покупка след състезанието: ${JSON.stringify(retry.body)}`)
    t.assertEqual(sessionOf(retry.body.checkoutSessionId).status, 'open', 'новата сесия е отворена')
  })
}

await t.check('[L2-conflict] друга валидна сесия е присъединена конкурентно → 409; нашата нова сесия е прекратена; присъединената не се докосва', async () => {
  const user = rx
  const expiredBefore = mock.expireCalls.length
  const { reply, purchaseId } = await raceOnce('coin', user, () => raceRequests.coin(user), attachOther('coin'))
  t.assert(reply.status === 409 && reply.body.code === 'checkout_session_not_recorded', `${reply.status} ${JSON.stringify(reply.body)}`)
  t.assert(reply.body.checkoutUrl === undefined, 'без URL')
  const row = get('SELECT status, provider_checkout_session_id AS session FROM coin_purchase_ledger WHERE purchase_id = ?', purchaseId)!
  t.assertEqual([row.status, row.session], ['pending', 'cs_test_concurrent_other'], 'конкурентно присъединената сесия е непроменена')
  const newlyExpired = mock.expireCalls.slice(expiredBefore)
  t.assertEqual(newlyExpired.length, 1, 'прекратена е само нашата сесия')
  t.assert(!newlyExpired.includes('cs_test_concurrent_other'), 'присъединената сесия не е прекратявана')
})

// ═══ M2. Изключен флаг ═══

const campaignRow = (id: string) => get('SELECT status, started_at, finished_at, ends_at FROM shop_discount_campaigns WHERE campaign_id = ?', id)!
const offerRowOf = (id: string) => get('SELECT status FROM shop_banner_offers WHERE offer_id = ?', id)!
function catalogEdit(): { allowed: boolean; error: string } {
  try {
    db.prepare('UPDATE coin_packages SET price_cents = price_cents WHERE package_id = ?').run(COIN.package_id)
    // „Празна“ промяна не задейства тригера — реална промяна на цената и връщане:
    db.prepare('UPDATE coin_packages SET price_cents = price_cents + 1 WHERE package_id = ?').run(COIN.package_id)
    db.prepare('UPDATE coin_packages SET price_cents = price_cents - 1 WHERE package_id = ?').run(COIN.package_id)
    return { allowed: true, error: '' }
  } catch (error) {
    return { allowed: false, error: error instanceof Error ? error.message : String(error) }
  }
}
async function restart(flag: '0' | '1'): Promise<void> {
  await server.stop()
  server = await startShopServer(root, { ...STRIPE_ENV, ...(flag === '1' ? { SHOP_PROMOTIONS_ENABLED: '1' } : {}) })
}
async function waitFor(label: string, predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(250)
  }
  throw new Error(`Таймаут: ${label}`)
}

// Подготовка при ВКЛЮЧЕН флаг: активна кампания (без край), активна оферта (без край)
// и оферта, която изтича след няколко секунди.
const campaignStop = await createCampaign('Спиране при изключен флаг', { globalPercent: 10 })
const offerStop = await createOffer('Спиране на оферта', 120_000, 0, 349)
const offerExpiring = await createOffer('Изтичаща оферта', 130_000, 0, 399, new Date(Date.now() + 6_000).toISOString())

await restart('0')

await t.check('[M2-1] изключен флаг: администраторът вижда състоянието; създаване/активиране/редакция/преглед са забранени; не-админ и без сесия нямат достъп', async () => {
  const snapshot = await adminCall('GET', '')
  t.assert(snapshot.status === 200 && snapshot.body.enabled === false, `GET при изключен флаг: ${snapshot.status} ${JSON.stringify(snapshot.body).slice(0, 200)}`)
  t.assert(Array.isArray(snapshot.body.discounts) && snapshot.body.discounts.some((d: Row) => d.campaignId === campaignStop && d.status === 'active'), 'кампанията се вижда като активна')

  const forbidden: Array<[string, Awaited<ReturnType<typeof adminCall>>]> = [
    ['create discount', await adminCall('POST', '/discounts', { name: 'X', rules: { globalPercent: 10 } })],
    ['create offer', await adminCall('POST', '/offers', { name: 'X', coinsAmount: 1, vipDays: 0, priceCents: 100 })],
    ['activate', await adminCall('POST', `/offers/${offerStop}/activate`, { confirm: true })],
    ['edit', await adminCall('PUT', `/discounts/${campaignStop}`, { name: 'Y', rules: { globalPercent: 11 } })],
    ['duplicate', await adminCall('POST', `/discounts/${campaignStop}/duplicate`, {})],
    ['archive', await adminCall('POST', `/discounts/${campaignStop}/archive`, {})],
    ['preview', await adminCall('PUT', '/preview', { discountCampaignId: campaignStop })],
    ['events', await adminCall('GET', '/events')],
  ]
  for (const [label, reply] of forbidden) {
    t.assert(reply.status === 403 && reply.body.code === 'feature_disabled', `${label}: ${reply.status} ${JSON.stringify(reply.body)}`)
  }
  t.assertEqual((await userAdminCall(plain, 'GET', '')).status, 403, 'не-админ (GET)')
  t.assertEqual((await userAdminCall(plain, 'POST', `/discounts/${campaignStop}/stop`, {})).status, 403, 'не-админ не може да спира')
  t.assertEqual((await userAdminCall(null, 'POST', `/discounts/${campaignStop}/stop`, {})).status, 401, 'без сесия')
  t.assertEqual(campaignRow(campaignStop).status, 'active', 'кампанията още е активна след отказаните опити')
})

await t.check('[M2-2] изключен флаг: публично няма промоции; няма нови покупки на оферти; обикновените покупки са по редовна цена', async () => {
  const publicState = await getJson('/api/shop/promotions', plain)
  t.assert(publicState.status === 200 && publicState.body.enabled === false && publicState.body.discount === null, JSON.stringify(publicState.body))
  const offers = await getJson('/api/shop/promotions/banner-offers', plain)
  t.assert(offers.status === 200 && offers.body.enabled === false && offers.body.offers.length === 0, JSON.stringify(offers.body))
  const offerTry = await post('/api/shop/offer-checkout', plain, { offerId: offerStop, expectedPriceCents: 349 })
  t.assert(offerTry.status === 409 && offerTry.body.code === 'offer_unavailable', JSON.stringify(offerTry.body))
  const coin = await coinCheckout(plain, { expectedPriceCents: REGULAR_COIN })
  t.assert(coin.status === 200 && sessionOf(coin.body.checkoutSessionId).amount_total === REGULAR_COIN, JSON.stringify(coin.body))
  const row = get('SELECT promotion_id, price_cents FROM coin_purchase_ledger WHERE provider_checkout_session_id = ?', coin.body.checkoutSessionId)!
  t.assertEqual([row.promotion_id, row.price_cents], [null, REGULAR_COIN], 'без промо в ledger')
})

await t.check('[M2-3] изтичаща оферта се приключва при изключен флаг (без админ действие и без включване на флага)', async () => {
  await waitFor('офертата да се приключи', () => offerRowOf(offerExpiring).status === 'finished')
  t.assertEqual(offerRowOf(offerExpiring).status, 'finished', 'приключена')
})

await t.check('[M2-4] изключен флаг: администраторът прекратява активната кампания и оферта; каталогът се освобождава; ценовата история е запазена; активираното остава забранено', async () => {
  const locked = catalogEdit()
  t.assert(!locked.allowed && locked.error.includes('shop_promotion_catalog_locked'), `каталогът е заключен от активната кампания: ${JSON.stringify(locked)}`)

  const stopped = await adminCall('POST', `/discounts/${campaignStop}/stop`, {})
  t.assert(stopped.status === 200 && stopped.body.result.status === 'stopped', JSON.stringify(stopped.body).slice(0, 300))
  t.assertEqual(campaignRow(campaignStop).status, 'stopped', 'кампанията е прекратена')
  const stoppedOffer = await adminCall('POST', `/offers/${offerStop}/stop`, {})
  t.assert(stoppedOffer.status === 200 && stoppedOffer.body.result.status === 'stopped', JSON.stringify(stoppedOffer.body).slice(0, 300))
  t.assertEqual(offerRowOf(offerStop).status, 'stopped', 'офертата е прекратена')

  const released = catalogEdit()
  t.assert(released.allowed, `каталогът е освободен след прекратяване: ${released.error}`)
  t.assert(scalar(`SELECT COUNT(*) AS c FROM shop_price_history WHERE promotion_id = ? AND event_kind = 'promotion_end'`, campaignStop) > 0, 'ценовата история има promotion_end')
  t.assert(scalar(`SELECT COUNT(*) AS c FROM shop_promotion_events WHERE subject_id = ? AND event_type = 'stopped'`, campaignStop) === 1, 'журналът има събитие „stopped“')

  const again = await adminCall('POST', `/discounts/${campaignStop}/stop`, {})
  t.assertEqual(again.status, 409, 'повторно прекратяване е отказ (не е активна)')
  const unknown = await adminCall('POST', `/discounts/${randomUUID()}/stop`, {})
  t.assertEqual(unknown.status, 404, 'непозната кампания')
  const activate = await adminCall('POST', `/discounts/${campaignStop}/activate`, { confirm: true })
  t.assertEqual(activate.status, 403, 'активирането остава забранено при изключен флаг')
})

// Изтичане на КАМПАНИЯ: активирана при включен флаг, изтича докато сървърът е рестартиран с изключен флаг.
await restart('1')
const campaignExpiring = await createCampaign('Изтичаща кампания', { globalPercent: 10 }, new Date(Date.now() + 5_000).toISOString())
t.assertEqual(campaignRow(campaignExpiring).status, 'active', 'изтичащата кампания е активна преди рестарта')
t.assert(!catalogEdit().allowed, 'каталогът е заключен докато кампанията е активна')
await restart('0')

await t.check('[M2-5] изтекла кампания при изключен флаг се приключва автоматично и освобождава каталога (без админ действие)', async () => {
  await waitFor('кампанията да се приключи', () => campaignRow(campaignExpiring).status === 'finished')
  const row = campaignRow(campaignExpiring)
  t.assertEqual(row.status, 'finished', 'приключена')
  t.assertEqual(row.finished_at, row.ends_at, 'finished_at = ends_at (не часът на рестарта)')
  const released = catalogEdit()
  t.assert(released.allowed, `каталогът е освободен: ${released.error}`)
  t.assert(scalar(`SELECT COUNT(*) AS c FROM shop_price_history WHERE promotion_id = ? AND event_kind = 'promotion_end'`, campaignExpiring) > 0, 'ценовата история има promotion_end')
  const publicState = await getJson('/api/shop/promotions', plain)
  t.assert(publicState.body.discount === null, 'нищо публично')
})

await t.check('[M2-6] без реални стойности: Stripe ключът е тестов и сочи към mock-а', () => {
  t.assert(STRIPE_ENV.STRIPE_SECRET_KEY.startsWith('sk_test_'), 'тестов ключ')
  t.assert(STRIPE_ENV.STRIPE_TEST_API_BASE_URL.startsWith('http://127.0.0.1:'), 'локален mock')
})

db.close()
await server.stop()
await mock.close()
await root.cleanup()
t.finish()

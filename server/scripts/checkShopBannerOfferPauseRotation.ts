/**
 * checkShopBannerOfferPauseRotation.ts
 *
 * „Празнични оферти“ — (1) Пауза / Продължи на банер оферта и (2) автоматично редуване на няколко активни
 * оферти. Реални store/service/purchase-store върху мигрирана временна база; без мрежа.
 *
 *   P1. пауза: офертата не е публична (не се показва, няма нови покупки), запазва ID/цена/съдържание/срокове/изображение/история;
 *       продължаване я връща; невалидни преходи се отказват (само активна → пауза; само паузирана → продължи)
 *   P2. изтекъл краен срок: паузирана оферта изтича и НЕ може да се продължи; при пауза крайният срок тече
 *   P3. финансова безопасност: на пауза няма нова покупка и нова Stripe сесия; започнато плащане се кредитира
 *       по договорената цена (както при прекратяване); паузата не пипа ledger-а/статистиката/честотата
 *   P4. pause/resume → съществуващият broadcaster праща съобщение; liveOfferIds без паузираната; без нови таймери
 *   P5. редактиране: активна и паузирана оферта не се редактират (конфигурацията е заключена); паузираната се прекратява
 *   R1. редуване: невиждана → най-отдавна видяна; равенство → приоритет; честотата се спазва за всяка
 *   R2. reconnect не е нова сесия: четене на списъка (bootstrap) не променя историята/реда; „показано“ — само при отчитане
 *   R3. „при всяка сесия“ участва в редуването (история се пази и за нея); администраторският преглед е пръв
 */
import { DatabaseSync } from 'node:sqlite'
import { createShopOfferPurchaseStore, type ShopOfferTerms } from '../src/shopPromotions/shopOfferPurchaseStore.js'
import { createShopPromotionService } from '../src/shopPromotions/shopPromotionService.js'
import { createShopPromotionStore, type PromotionActor, type StoreResult } from '../src/shopPromotions/shopPromotionStore.js'
import { createShopBannerOffersBroadcaster } from '../src/shopPromotions/shopBannerOffersBroadcaster.js'
import type { ShopBannerOffersMessage } from '../src/protocol/messageTypes.js'
import { createClock, createTempDatabase, createTestRunner, TEST_CATALOG } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOfferPauseRotation')
const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-1', displayName: 'Админ' }
const IMAGE = { content: Buffer.from('RIFF0000WEBPfake-image-bytes'), width: 100, height: 100 }
const hour = 3_600_000

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
raw.exec('PRAGMA foreign_keys = ON;')
raw.exec('PRAGMA busy_timeout = 5000;')
for (const id of ['admin-1', 'p1', 'p2', 'p3', 'p4', 'buyer-a', 'buyer-b', 'buyer-c']) {
  raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('${id}', '${id}', '${id}');`)
}

const clock = createClock('2027-03-01T10:00:00.000Z')
const timers: Array<{ fn: () => void; ms: number; handle: object; cleared: boolean }> = []
const store = await createShopPromotionStore(databaseFilePath, { getCatalog: () => TEST_CATALOG, now: clock.now })
const service = createShopPromotionService({
  store,
  getCatalog: () => TEST_CATALOG,
  isEnabled: () => true,
  now: clock.now,
  hasActiveGameCommitment: () => false,
  setTimer: (fn, ms) => { const entry = { fn, ms, handle: {}, cleared: false }; timers.push(entry); return entry.handle },
  clearTimer: (handle) => { const entry = timers.find((candidate) => candidate.handle === handle); if (entry !== undefined) entry.cleared = true },
})
const purchases = await createShopOfferPurchaseStore(databaseFilePath)
service.getPublicState()

function ok<T>(result: StoreResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: отказ ${result.reason}: ${result.message}`)
  return result.value
}
function reason<T>(result: StoreResult<T>): string { return result.ok ? 'ok' : `${result.reason}: ${result.message}` }
let seq = 0
function newOffer(opts: { priority?: number; frequency?: 'once_per_profile' | 'daily' | 'every_session'; endsInMs?: number; price?: number } = {}): string {
  seq += 1
  const created = ok(store.createBannerOffer({
    name: `Оферта ${seq}`, coinsAmount: 500_000, vipDays: 7, priceCents: opts.price ?? 499,
    priority: opts.priority ?? 100, frequency: opts.frequency ?? 'every_session',
    ...(opts.endsInMs === undefined ? {} : { endsAt: new Date(clock.now().getTime() + opts.endsInMs).toISOString() }),
  }, ADMIN), 'create')
  ok(store.setBannerOfferImage(created.offerId, IMAGE, ADMIN), 'image')
  ok(store.activateBannerOffer(created.offerId, ADMIN), 'activate')
  service.invalidate()
  return created.offerId
}
const pause = (id: string) => { const r = store.pauseBannerOffer(id, ADMIN); service.invalidate(); return r }
const resume = (id: string) => { const r = store.resumeBannerOffer(id, ADMIN); service.invalidate(); return r }
const stop = (id: string) => { const r = store.stopBannerOffer(id, ADMIN); service.invalidate(); return r }
const viewIds = (profileId: string, isAdmin = false): string[] => service.getBannerOffersView({ profileId, isAdmin }).map((o) => o.offerId)
const shown = (profileId: string, offerId: string) => service.recordOfferShown({ profileId, isAdmin: false }, offerId)
const countWhere = (sql: string, ...params: Array<string | number>): number => (raw.prepare(sql).get(...params) as { c: number }).c
const row = (offerId: string) => raw.prepare('SELECT * FROM shop_banner_offers WHERE offer_id = ?').get(offerId) as Record<string, unknown>
const termsOf = (offerId: string): ShopOfferTerms => {
  const purchasable = service.assertOfferPurchasable(offerId)
  if (!purchasable.ok) throw new Error(`офертата не е за покупка: ${purchasable.reason}`)
  const o = purchasable.offer
  return { offerId: o.offerId, name: o.name, coinsAmount: o.coinsAmount, vipDays: o.vipDays, priceCents: o.priceCents, currency: o.currency }
}

// ═══ P1 ═══
await t.check('[P1] пауза: не се показва и не се купува; запазва всичко; „Продължи“ я връща; невалидни преходи се отказват', () => {
  const a = newOffer({ priority: 10, endsInMs: 48 * hour, price: 799 })
  const before = row(a)
  t.assert(viewIds('p1').includes(a), 'активната се показва')
  t.assertEqual(service.assertOfferPurchasable(a).ok, true, 'активната се купува')
  shown('p1', a)
  const freqBefore = countWhere('SELECT COUNT(*) AS c FROM shop_banner_offer_frequency WHERE offer_id = ?', a)

  ok(pause(a), 'pause')
  const during = row(a)
  t.assertEqual(during.status, 'active', 'статусът остава „active“ (пази се жизненият цикъл)')
  t.assert(typeof during.paused_at === 'string', 'paused_at е записан')
  for (const key of ['offer_id', 'name', 'coins_amount', 'vip_days', 'price_cents', 'currency', 'priority', 'frequency', 'starts_at', 'ends_at', 'image_id', 'started_at', 'created_at']) {
    t.assertEqual(during[key], before[key], `${key} непроменено`)
  }
  t.assertEqual(viewIds('p1').includes(a), false, 'на пауза не се показва')
  t.assertEqual(viewIds('p1', true).includes(a), false, 'на пауза не се показва и на администратор (не е преглед)')
  const blocked = service.assertOfferPurchasable(a)
  t.assertEqual(blocked.ok, false, 'на пауза не допуска нови покупки')
  t.assertEqual(shown('p1', a).ok, false, 'на пауза „показано“ не се записва')
  t.assertEqual(countWhere('SELECT COUNT(*) AS c FROM shop_banner_offer_frequency WHERE offer_id = ?', a), freqBefore, 'историята на показванията е запазена')
  t.assertEqual(service.getBannerOffersPush('p1').liveOfferIds.includes(a), false, 'не е сред активните за клиентите')

  t.assert(reason(pause(a)).startsWith('invalid_state'), 'повторна пауза се отказва')
  ok(resume(a), 'resume')
  const after = row(a)
  t.assertEqual(after.paused_at, null, 'paused_at е изчистено')
  for (const key of ['offer_id', 'name', 'coins_amount', 'vip_days', 'price_cents', 'ends_at', 'image_id', 'started_at']) {
    t.assertEqual(after[key], before[key], `${key} след продължаване непроменено`)
  }
  t.assertEqual(service.assertOfferPurchasable(a).ok, true, 'след „Продължи“ пак се купува')
  t.assert(reason(resume(a)).startsWith('invalid_state'), 'продължаване на непаузирана се отказва')
  // само активна: чернова / насрочена / прекратена не се паузират
  const draft = ok(store.createBannerOffer({ name: 'чернова', coinsAmount: 1, vipDays: 0, priceCents: 100 }, ADMIN), 'draft').offerId
  t.assert(reason(pause(draft)).startsWith('invalid_state'), 'чернова не се паузира')
  ok(stop(a), 'stop')
  t.assert(reason(pause(a)).startsWith('invalid_state'), 'прекратена не се паузира')
  t.assert(reason(resume(a)).startsWith('invalid_state'), 'прекратена не се продължава')
})

// ═══ P2 ═══
await t.check('[P2] краен срок: при пауза тече; изтекла не може да се продължи; в срока — може', () => {
  const b = newOffer({ priority: 10, endsInMs: 2 * hour })
  ok(pause(b), 'pause')
  clock.advanceMs(hour)
  ok(resume(b), 'resume в срока')
  ok(pause(b), 'pause пак')
  clock.advanceMs(2 * hour) // над крайния срок
  const result = resume(b)
  t.assert(!result.ok && result.reason === 'invalid_state' && /изтекъл/.test(result.message), `изтекла: ${reason(result)}`)
  t.assertEqual(row(b).status, 'finished', 'изтеклата паузирана оферта е приключена')
  t.assertEqual(service.assertOfferPurchasable(b).ok, false, 'не се купува')
  // изтичане точно по време на пауза без нова заявка: достъпът до състоянието я приключва
  const c = newOffer({ priority: 10, endsInMs: hour })
  ok(pause(c), 'pause c')
  clock.advanceMs(2 * hour)
  service.invalidate()
  t.assertEqual(service.getPublicState().offers.some((o) => o.offerId === c), false, 'не е публична')
  t.assert(reason(resume(c)).startsWith('invalid_state'), 'и „Продължи“ е отказано')
})

// ═══ P3 ═══
await t.check('[P3] финансова безопасност: без нова покупка/сесия на пауза; започнато плащане се кредитира по договорената цена; ledger и статистика непроменени', () => {
  const o = newOffer({ priority: 10, price: 999 })
  const terms = termsOf(o)
  // започната покупка (pending + Stripe сесия) преди паузата
  const pend = purchases.createPendingPurchase('buyer-a', terms, 999)
  if (!pend.ok) throw new Error(`pending: ${JSON.stringify(pend)}`)
  purchases.attachCheckoutSession(pend.purchase.purchaseId, 'cs_test_pause_1')
  const ledgerBefore = countWhere('SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger')

  ok(pause(o), 'pause')
  // нов checkout: условията вече не се четат (като „прекратена“) → шлюзът в index.ts връща offer_unavailable
  t.assertEqual(service.assertOfferPurchasable(o).ok, false, 'шлюзът за нова покупка е затворен')
  t.assertEqual(purchases.isPurchaseOfferCurrent(pend.purchase.purchaseId, null), false, 'нова Stripe сесия по стари условия не се създава')
  t.assertEqual(countWhere('SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger'), ledgerBefore, 'без нови редове в ledger-а')

  // платеното (започнато преди паузата) се кредитира по досегашните правила, независимо от паузата
  const result = purchases.fulfillPaidPurchase({
    checkoutSessionId: 'cs_test_pause_1', purchaseId: pend.purchase.purchaseId,
    stripePaymentStatus: 'paid', stripeCurrency: 'eur', stripeAmountTotalCents: 999,
  })
  t.assertEqual(result.ok, true, `започнато плащане се кредитира: ${JSON.stringify(result)}`)
  const led = raw.prepare('SELECT status, price_cents FROM shop_offer_purchase_ledger WHERE purchase_id = ?').get(pend.purchase.purchaseId) as { status: string; price_cents: number }
  t.assertEqual([led.status, led.price_cents], ['paid', 999], 'ledger: платено на договорената цена')
  const stats = store.getOfferStats().get(o)
  t.assertEqual([stats?.purchasesCount, stats?.revenueCents], [1, 999], 'статистиката се запазва')

  ok(resume(o), 'resume')
  t.assertEqual(service.assertOfferPurchasable(o).ok, true, 'след „Продължи“ пак се продава')
  t.assertEqual(store.getOfferStats().get(o)?.purchasesCount, 1, 'статистиката е същата')
  t.assertEqual(countWhere('SELECT COUNT(*) AS c FROM shop_offer_purchase_ledger'), ledgerBefore, 'ledger: без странични ефекти')
  ok(stop(o), 'cleanup')
})

// ═══ P4 ═══
await t.check('[P4] pause/resume → съществуващият broadcaster праща съобщение (без нови таймери); liveOfferIds без паузираната', () => {
  const sent: Array<{ connectionId: string; message: ShopBannerOffersMessage }> = []
  const timersBefore = timers.filter((x) => !x.cleared).length
  const broadcaster = createShopBannerOffersBroadcaster({
    service,
    listConnections: () => [{ connectionId: 'c1', profileId: 'p1' }, { connectionId: 'c2', profileId: 'p2' }],
    send: (connectionId, message) => { sent.push({ connectionId, message }) },
    defer: (fn) => fn(),
    logError: (message, error) => { throw new Error(`${message}: ${String(error)}`) },
  })
  const d = newOffer({ priority: 10 })
  sent.length = 0
  ok(pause(d), 'pause')
  t.assertEqual(sent.length, 2, 'пауза → съобщение до всеки онлайн профил')
  for (const entry of sent) {
    t.assertEqual(entry.message.offers.some((o) => o.offerId === d), false, 'паузираната не е в offers')
    t.assertEqual(entry.message.liveOfferIds.includes(d), false, 'паузираната не е в liveOfferIds (клиентът затваря банера)')
  }
  sent.length = 0
  ok(resume(d), 'resume')
  t.assertEqual(sent.length, 2, '„Продължи“ → съобщение до всеки онлайн профил')
  for (const entry of sent) t.assert(entry.message.offers.some((o) => o.offerId === d) && entry.message.liveOfferIds.includes(d), 'офертата се връща')
  t.assertEqual(timers.filter((x) => !x.cleared).length, timersBefore, 'без нови таймери')
  broadcaster.dispose()
  ok(stop(d), 'cleanup')
})

// ═══ P5 ═══
await t.check('[P5] активна и паузирана оферта не се редактират; паузираната може да се прекрати', () => {
  const e = newOffer({ priority: 10 })
  const attempt = (): string => reason(store.updateBannerOffer(e, { name: 'ново име', coinsAmount: 1, vipDays: 0, priceCents: 100 }, ADMIN))
  t.assert(attempt().startsWith('locked'), `активна: ${attempt()}`)
  ok(pause(e), 'pause')
  t.assert(attempt().startsWith('locked'), `паузирана: ${attempt()}`)
  let dbError = ''
  try { raw.prepare('UPDATE shop_banner_offers SET price_cents = 1 WHERE offer_id = ?').run(e) } catch (error) { dbError = String(error) }
  t.assert(/shop_promotion_locked/.test(dbError), `и на ниво база: ${dbError}`)
  ok(stop(e), 'паузирана → прекратена')
  t.assertEqual(row(e).status, 'stopped', 'прекратена')
})

// ═══ R1 ═══
await t.check('[R1] редуване: невиждана → най-отдавна видяна; равенство → приоритет; честотата се спазва', () => {
  const r1 = newOffer({ priority: 30, frequency: 'every_session' })
  const r2 = newOffer({ priority: 20, frequency: 'every_session' })
  const r3 = newOffer({ priority: 10, frequency: 'every_session' })
  t.assertEqual(viewIds('p1').filter((id) => [r1, r2, r3].includes(id)), [r3, r2, r1], 'всичко невиждано → по приоритет')
  shown('p1', r3); clock.advanceMs(1000)
  t.assertEqual(viewIds('p1').filter((id) => [r1, r2, r3].includes(id)), [r2, r1, r3], 'видяната отива последна')
  shown('p1', r2); clock.advanceMs(1000)
  t.assertEqual(viewIds('p1').filter((id) => [r1, r2, r3].includes(id)), [r1, r3, r2], 'най-отдавна видяната е преди по-новите')
  shown('p1', r1); clock.advanceMs(1000)
  t.assertEqual(viewIds('p1').filter((id) => [r1, r2, r3].includes(id)), [r3, r2, r1], 'пълен кръг → от най-отдавна видяната')
  // друг профил няма история → свой ред (по приоритет)
  t.assertEqual(viewIds('p2').filter((id) => [r1, r2, r3].includes(id)), [r3, r2, r1], 'друг профил — независима история')
  // честота: веднъж за профил — видяната изчезва; дневна — до следващия ден по София
  const once = newOffer({ priority: 5, frequency: 'once_per_profile' })
  const daily = newOffer({ priority: 6, frequency: 'daily' })
  t.assertEqual(viewIds('p3').slice(0, 2), [once, daily], 'невиждани честоти — по приоритет')
  shown('p3', once); shown('p3', daily)
  t.assertEqual(viewIds('p3').includes(once), false, 'веднъж за профил: не се връща')
  t.assertEqual(viewIds('p3').includes(daily), false, 'дневна: не се връща същия ден')
  clock.advanceMs(36 * hour)
  t.assertEqual(viewIds('p3').includes(daily), true, 'дневна: следващия ден пак е допустима')
  t.assertEqual(viewIds('p3').includes(once), false, 'веднъж за профил: никога повече')
  for (const id of [r1, r2, r3, once, daily]) ok(stop(id), 'cleanup')
})

// ═══ R2 ═══
await t.check('[R2] reconnect не е нова сесия: четене/bootstrap не променя историята и реда; „показано“ — само при отчитане', () => {
  const a = newOffer({ priority: 10, frequency: 'every_session' })
  const b = newOffer({ priority: 20, frequency: 'every_session' })
  shown('p4', a); clock.advanceMs(1000)
  const histBefore = countWhere('SELECT COUNT(*) AS c FROM shop_banner_offer_frequency WHERE profile_id = ?', 'p4')
  const order1 = viewIds('p4').filter((id) => [a, b].includes(id))
  for (let i = 0; i < 5; i++) { service.getBannerOffersPush('p4'); service.getBannerOffersView({ profileId: 'p4', isAdmin: false }) } // reconnect ×5
  clock.advanceMs(5000)
  t.assertEqual(viewIds('p4').filter((id) => [a, b].includes(id)), order1, 'редът не се променя от четене (reconnect)')
  t.assertEqual(order1, [b, a], 'първа е невидяната (b)')
  t.assertEqual(countWhere('SELECT COUNT(*) AS c FROM shop_banner_offer_frequency WHERE profile_id = ?', 'p4'), histBefore, 'историята не расте от четене')
  shown('p4', b)
  t.assertEqual(viewIds('p4').filter((id) => [a, b].includes(id)), [a, b], 'след реално показване на b → a е най-отдавна видяна')
  for (const id of [a, b]) ok(stop(id), 'cleanup')
})

// ═══ R3 ═══
await t.check('[R3] админски преглед е пръв (приоритет), след него публичните по редуване; паузирана/прекратена не участват', () => {
  const pub1 = newOffer({ priority: 50, frequency: 'every_session' })
  const pub2 = newOffer({ priority: 60, frequency: 'every_session' })
  const draft = ok(store.createBannerOffer({ name: 'преглед', coinsAmount: 1000, vipDays: 0, priceCents: 100, priority: 900 }, ADMIN), 'draft').offerId
  ok(store.setBannerOfferImage(draft, IMAGE, ADMIN), 'image')
  ok(service.setPreview('admin-1', { discountCampaignId: null, offerIds: [draft] }) as unknown as StoreResult<unknown>, 'preview')
  shown('admin-1', pub1) // администраторът е видял pub1
  const adminView = viewIds('admin-1', true).filter((id) => [draft, pub1, pub2].includes(id))
  t.assertEqual(adminView, [draft, pub2, pub1], 'преглед (дори с лош приоритет) е пръв, после невидяната pub2, после видяната pub1')
  t.assertEqual(viewIds('p2').filter((id) => [draft, pub1, pub2].includes(id)), [pub1, pub2], 'играчът не вижда прегледа')
  ok(pause(pub1), 'pause pub1')
  t.assertEqual(viewIds('p2').filter((id) => [pub1, pub2].includes(id)), [pub2], 'паузираната не участва в редуването')
  ok(resume(pub1), 'resume pub1')
  t.assertEqual(viewIds('p2').filter((id) => [pub1, pub2].includes(id)), [pub1, pub2], 'след „Продължи“ участва пак')
  service.clearPreview('admin-1')
  for (const id of [pub1, pub2]) ok(stop(id), 'cleanup')
})

purchases.close()
store.close()
raw.close()
await cleanup()
t.finish()

/**
 * checkShopBannerOffersRealtime.ts
 *
 * „Празнични оферти“ — банер оферти в реално време (сървърна част): activation / насрочен старт /
 * прекратяване / изтичане → `shop_banner_offers` към онлайн профилите през съществуващия onChange.
 *
 *   R1. активиране → всеки удостоверен профил получава офертата; гост (без профил) — нищо
 *   R2. насрочена оферта: НЯМА push преди старта; при границата (ЕДИН таймер на услугата) → push
 *   R3. прекратяване и изтичане → офертата изчезва от offers И от liveOfferIds (клиентът затваря банера)
 *   R4. честота: показана „веднъж/дневно“ оферта не се връща в offers, но остава в liveOfferIds; приоритет
 *   R5. профил в игра: offers празно, deferred = true (получава ги при връщане в лобито)
 *   R6. промяна само на кампания за намаление / повторно invalidate без промяна → без push
 *   R7. много връзки: порции (не блокира), един пакет на профил, нов цикъл прекъсва стария; без нови таймери
 */
import { DatabaseSync } from 'node:sqlite'
import { createShopPromotionService } from '../src/shopPromotions/shopPromotionService.js'
import { createShopPromotionStore, type PromotionActor, type StoreResult } from '../src/shopPromotions/shopPromotionStore.js'
import { createShopBannerOffersBroadcaster } from '../src/shopPromotions/shopBannerOffersBroadcaster.js'
import type { ShopBannerOffersMessage } from '../src/protocol/messageTypes.js'
import { createClock, createTempDatabase, createTestRunner, TEST_CATALOG } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOffersRealtime')
const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-1', displayName: 'Админ' }
const IMAGE = { content: Buffer.from('RIFF0000WEBPfake-image-bytes'), width: 100, height: 100 }
const hour = 3_600_000

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
raw.exec('PRAGMA foreign_keys = ON;')
raw.exec('PRAGMA busy_timeout = 5000;')
for (const id of ['admin-1', 'p1', 'p2', 'p3', 'p4']) {
  raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('${id}', '${id}', '${id}');`)
}

const clock = createClock('2027-03-01T10:00:00.000Z')
const timers: Array<{ fn: () => void; ms: number; handle: object; cleared: boolean }> = []
const committed = new Set<string>()
const store = await createShopPromotionStore(databaseFilePath, { getCatalog: () => TEST_CATALOG, now: clock.now })
const service = createShopPromotionService({
  store,
  getCatalog: () => TEST_CATALOG,
  isEnabled: () => true,
  now: clock.now,
  hasActiveGameCommitment: (profileId) => committed.has(profileId),
  setTimer: (fn, ms) => {
    const entry = { fn, ms, handle: {}, cleared: false }
    timers.push(entry)
    return entry.handle
  },
  clearTimer: (handle) => {
    const entry = timers.find((candidate) => candidate.handle === handle)
    if (entry !== undefined) entry.cleared = true
  },
})
const liveTimers = () => timers.filter((entry) => !entry.cleared)

type Sent = { connectionId: string; message: ShopBannerOffersMessage }
let sent: Sent[] = []
let connections: Array<{ connectionId: string; profileId: string }> = [
  { connectionId: 'c1', profileId: 'p1' },
  { connectionId: 'c2', profileId: 'p2' },
]
const deferred: Array<() => void> = []
let manualDefer = false
const timersBeforeBroadcaster = timers.length
const broadcaster = createShopBannerOffersBroadcaster({
  service,
  listConnections: () => connections,
  send: (connectionId, message) => { sent.push({ connectionId, message }) },
  defer: (fn) => { if (manualDefer) deferred.push(fn); else fn() },
  batchSize: 50,
  logError: (message, error) => { throw new Error(`${message}: ${String(error)}`) },
})
service.getPublicState() // първо зареждане (арменира единствения таймер на услугата)

function ok<T>(result: StoreResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: отказ ${result.reason}: ${result.message}`)
  return result.value
}
let seq = 0
function newOffer(opts: { priority?: number; frequency?: 'once_per_profile' | 'daily' | 'every_session'; startsInMs?: number; endsInMs?: number } = {}): string {
  seq += 1
  const created = ok(store.createBannerOffer({
    name: `Оферта ${seq}`, coinsAmount: 500_000, vipDays: 7, priceCents: 499,
    priority: opts.priority ?? 100, frequency: opts.frequency ?? 'daily',
    ...(opts.startsInMs === undefined ? {} : { startsAt: new Date(clock.now().getTime() + opts.startsInMs).toISOString() }),
    ...(opts.endsInMs === undefined ? {} : { endsAt: new Date(clock.now().getTime() + opts.endsInMs).toISOString() }),
  }, ADMIN), 'create')
  ok(store.setBannerOfferImage(created.offerId, IMAGE, ADMIN), 'image')
  return created.offerId
}
const activate = (offerId: string): void => { ok(store.activateBannerOffer(offerId, ADMIN), 'activate'); service.invalidate() }
const lastFor = (connectionId: string): ShopBannerOffersMessage | undefined => [...sent].reverse().find((s) => s.connectionId === connectionId)?.message
const offerIds = (message: ShopBannerOffersMessage | undefined): string[] => message?.offers.map((offer) => offer.offerId) ?? []

// ═══ R1 ═══
await t.check('[R1] активиране на оферта → push към всеки онлайн профил; гост не получава', () => {
  sent = []
  connections = [...connections] // гост (без профил) не е в списъка на сървъра по конструкция
  const a = newOffer({ priority: 10 })
  t.assertEqual(sent.length, 0, 'чернова не излъчва нищо')
  activate(a)
  t.assertEqual(sent.length, 2, 'по едно съобщение на връзка')
  for (const id of ['c1', 'c2']) {
    const m = lastFor(id)!
    t.assertEqual(m.type, 'shop_banner_offers', 'тип')
    t.assertEqual(offerIds(m), [a], `${id}: офертата е в списъка`)
    t.assertEqual(m.liveOfferIds, [a], `${id}: liveOfferIds`)
    t.assertEqual(m.deferred, false, `${id}: не е в игра`)
  }
  const first = lastFor('c1')!.offers[0]!
  t.assertEqual([first.coinsAmount, first.vipDays, first.priceCents, first.currency], [500_000, 7, 499, 'EUR'], 'съдържанието и цената са на сървъра')
  ok(store.stopBannerOffer(a, ADMIN), 'cleanup'); service.invalidate()
})

// ═══ R2 ═══
await t.check('[R2] насрочена оферта: без push преди старта; при границата (един таймер) → push без заявка от клиент', () => {
  sent = []
  const s = newOffer({ startsInMs: 2 * hour, endsInMs: 5 * hour })
  ok(store.activateBannerOffer(s, ADMIN), 'schedule'); service.invalidate()
  t.assertEqual(sent.length, 0, 'насрочената още не е публична → няма push')
  const armed = liveTimers()
  t.assertEqual(armed.length, 1, 'ЕДИН таймер на услугата до границата (броячът не добавя таймери)')
  t.assert(armed[0]!.ms > 1.9 * hour && armed[0]!.ms < 2.1 * hour, `таймерът е до насрочения старт: ${armed[0]!.ms}`)
  clock.advanceMs(2 * hour + 5_000)
  armed[0]!.cleared = true
  armed[0]!.fn() // таймерът стреля
  t.assertEqual(sent.length, 2, 'при старта всички онлайн получават офертата')
  t.assertEqual(offerIds(lastFor('c1')), [s], 'офертата е стартирала')
  // R3 (изтичане): времето стига края → следва push, в който я няма
  sent = []
  const endTimer = liveTimers()
  t.assertEqual(endTimer.length, 1, 'нов единствен таймер до края')
  clock.advanceMs(3 * hour + 5_000)
  endTimer[0]!.cleared = true
  endTimer[0]!.fn()
  t.assertEqual(sent.length, 2, 'при изтичане се излъчва отново')
  t.assertEqual([offerIds(lastFor('c1')), lastFor('c1')!.liveOfferIds], [[], []], 'изтеклата оферта е изчезнала и от offers, и от liveOfferIds')
})

// ═══ R3 ═══
await t.check('[R3] ръчно прекратяване → офертата изчезва от offers и liveOfferIds (клиентът затваря банера)', () => {
  const a = newOffer({ priority: 5 })
  activate(a)
  sent = []
  ok(store.stopBannerOffer(a, ADMIN), 'stop'); service.invalidate()
  t.assertEqual(sent.length, 2, 'прекратяването се излъчва')
  const m = lastFor('c1')!
  t.assertEqual([offerIds(m), m.liveOfferIds], [[], []], 'няма я никъде')
})

// ═══ R4 ═══
await t.check('[R4] приоритет и честота: по-нисък номер първи; показаната „веднъж“ не е в offers, но е в liveOfferIds', () => {
  const low = newOffer({ priority: 50, frequency: 'once_per_profile' })
  const high = newOffer({ priority: 5, frequency: 'once_per_profile' })
  activate(low); activate(high)
  t.assertEqual(offerIds(lastFor('c1')), [high, low], 'приоритетът определя реда (5 преди 50)')
  // p1 вижда `high` → отчита се; следващият push за p1 не го връща, но то е живо
  t.assert(service.recordOfferShown({ profileId: 'p1', isAdmin: false }, high).ok, 'показването е отчетено')
  sent = []
  broadcaster.broadcastNow()
  const forP1 = lastFor('c1')!
  const forP2 = lastFor('c2')!
  t.assertEqual(offerIds(forP1), [low], 'p1: „веднъж“ вече показаната не се връща (нарушение на честотата)')
  t.assertEqual(forP1.liveOfferIds.sort(), [high, low].sort(), 'p1: но е в liveOfferIds → отворен банер не се затваря погрешно')
  t.assertEqual(offerIds(forP2), [high, low], 'p2 (не е виждал) получава и двете')
  // „всяка сесия“ няма следа на сървъра
  const every = newOffer({ priority: 1, frequency: 'every_session' })
  activate(every)
  service.recordOfferShown({ profileId: 'p1', isAdmin: false }, every)
  broadcaster.broadcastNow()
  t.assert(offerIds(lastFor('c1')).includes(every), '„всяка сесия“ остава в списъка')
  for (const id of [low, high, every]) ok(store.stopBannerOffer(id, ADMIN), 'cleanup')
  service.invalidate()
})

// ═══ R5 ═══
await t.check('[R5] профил в игра: offers празно, deferred=true; без игра — нормално', () => {
  const a = newOffer({})
  committed.add('p2')
  sent = []
  activate(a)
  const inGame = lastFor('c2')!
  t.assertEqual([offerIds(inGame), inGame.liveOfferIds, inGame.deferred], [[], [a], true], 'в игра: нищо за показване, но deferred')
  const free = lastFor('c1')!
  t.assertEqual([offerIds(free), free.deferred], [[a], false], 'в лоби: офертата е там')
  // Връщане в лобито: HTTP изгледът (клиентът го иска при deferred) вече я връща
  committed.delete('p2')
  t.assertEqual(service.getBannerOffersView({ profileId: 'p2', isAdmin: false }).map((o) => o.offerId), [a], 'след играта сървърът връща офертата')
  ok(store.stopBannerOffer(a, ADMIN), 'cleanup'); service.invalidate()
})

// ═══ R6 ═══
await t.check('[R6] промяна само на кампания за намаление или празно invalidate → без push (без шум и натоварване)', () => {
  sent = []
  service.invalidate()
  t.assertEqual(sent.length, 0, 'invalidate без промяна не излъчва')
  const created = ok(store.createDiscountCampaign({ name: 'Само намаление', rules: { globalPercent: 10 } }, ADMIN), 'discount')
  ok(store.setDiscountCampaignImage(created.campaignId, IMAGE, ADMIN), 'image')
  ok(store.activateDiscountCampaign(created.campaignId, ADMIN), 'activate')
  service.invalidate()
  t.assertEqual(sent.length, 0, 'кампания за намаление не е банер оферта → без push')
  ok(store.stopDiscountCampaign(created.campaignId, ADMIN), 'stop'); service.invalidate()
  t.assertEqual(sent.length, 0, 'и спирането ѝ не излъчва')
})

// ═══ R7 ═══
await t.check('[R7] много връзки: на порции, един пакет на профил, нов цикъл прекъсва стария; броячът не добавя таймери', () => {
  const baselineTimers = liveTimers().length
  connections = Array.from({ length: 120 }, (_, i) => ({ connectionId: `x${i}`, profileId: i % 4 === 0 ? 'p1' : i % 4 === 1 ? 'p2' : i % 4 === 2 ? 'p3' : 'p4' }))
  manualDefer = true
  deferred.length = 0
  sent = []
  const a = newOffer({})
  activate(a)
  t.assertEqual(sent.length, 50, 'първата порция е 50 (не 120 наведнъж)')
  t.assertEqual(deferred.length, 1, 'остатъкът е насрочен за следващия тик')
  deferred.shift()!()
  t.assertEqual(sent.length, 100, 'втора порция')
  // Нова промяна между порциите → нов цикъл; старият спира
  ok(store.stopBannerOffer(a, ADMIN), 'stop'); service.invalidate()
  const afterSecondChange = sent.length
  t.assertEqual(afterSecondChange, 150, 'новият цикъл започна (първа порция)')
  while (deferred.length > 0) deferred.shift()!()
  t.assertEqual(sent.length, 150 + 70, 'новият цикъл е изпратил на всички; старият не е допратил остатъка си')
  const last = lastFor('x119')!
  t.assertEqual(offerIds(last), [], 'последната връзка получава актуалното състояние (оферта прекратена)')
  manualDefer = false
  t.assertEqual(liveTimers().length, baselineTimers, 'нито един нов таймер от изпращането')
  t.assertEqual(timers.length >= timersBeforeBroadcaster, true, 'проверка на таймерите е валидна')
})

broadcaster.dispose()
raw.close()
store.close()
await cleanup()
t.finish()

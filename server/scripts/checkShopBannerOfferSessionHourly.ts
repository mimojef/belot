/**
 * checkShopBannerOfferSessionHourly.ts
 *
 * „Празнични оферти“ — пета честота „При всяка сесия и на всеки час“ (session_hourly), сървърна част: store / service / broadcaster
 * върху мигрирана временна база (вкл. 20261225_001). Без мрежа.
 *
 *   C1. кодиране: every_session + 60 + repeat_on_session 1; чете се като session_hourly; създаване/чернова/дублиране; hourly остава hourly;
 *       rollback: код без флага вижда every_session + 60 (= „На всеки час“), по-стар — every_session; невалидна комбинация се отказва
 *   C2. правило 1: винаги е в списъка (допустима при ново зареждане) — интервалът я маркира intervalBlocked; без интервал → не е блокирана
 *   C3. правила 2–3: показването (вкл. при „нова сесия“) започва нов ОБЩ 60-мин интервал; recheckInMs = оставащото време до края му
 *   C4. сценарий 18:00 / 18:15 нова сесия / 19:00 / 19:15: интервалът се мести при всяко показване (и при ново зареждане)
 *   C5. общ интервал с „На всеки час“: показването на коя да е от двете блокира часовата; комбинираната остава в списъка (блокирана)
 *   C6. смесени комбинации с другите четири режима: при всяка сесия (редуване A→B→A), дневна, веднъж, часова; две комбинирани
 *   C7. в игра: празно + deferred; след излизане — пак списък; reconnect/четене не пише история
 *   C8. пауза/продължи: паузираната не е в списъка; историята и интервалът се запазват
 *   C9. смяна на честотата към/от session_hourly: историята не се пипа, ефектът е веднага; push през broadcaster включва новия режим
 *   C10. непроменени режими: веднъж / дневно / при всяка сесия / часова се държат както преди и нямат intervalBlocked
 */
import { DatabaseSync } from 'node:sqlite'
import { createShopBannerOffersBroadcaster } from '../src/shopPromotions/shopBannerOffersBroadcaster.js'
import { createShopPromotionService } from '../src/shopPromotions/shopPromotionService.js'
import { createShopPromotionStore, type PromotionActor, type StoreResult } from '../src/shopPromotions/shopPromotionStore.js'
import type { ShopBannerOffersMessage } from '../src/protocol/messageTypes.js'
import { createClock, createTempDatabase, createTestRunner, TEST_CATALOG } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOfferSessionHourly')
const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-1', displayName: 'Админ' }
const IMAGE = { content: Buffer.from('RIFF0000WEBPfake-image-bytes'), width: 100, height: 100 }
const MIN = 60_000
type Freq = 'once_per_profile' | 'daily' | 'every_session' | 'hourly' | 'session_hourly'

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
raw.exec('PRAGMA foreign_keys = ON;')
raw.exec('PRAGMA busy_timeout = 5000;')
const PROFILES = ['admin-1', ...Array.from({ length: 24 }, (_, i) => `q${i + 1}`)]
for (const id of PROFILES) raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('${id}', '${id}', '${id}');`)
const clock = createClock('2027-03-01T10:00:00.000Z')
const committed = new Set<string>()
const store = await createShopPromotionStore(databaseFilePath, { getCatalog: () => TEST_CATALOG, now: clock.now })
const service = createShopPromotionService({
  store, getCatalog: () => TEST_CATALOG, isEnabled: () => true, now: clock.now,
  hasActiveGameCommitment: (profileId) => committed.has(profileId),
  setTimer: () => ({}), clearTimer: () => undefined,
})
service.getPublicState()

function ok<T>(result: StoreResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: отказ ${result.reason}: ${result.message}`)
  return result.value
}
let seq = 0
function newOffer(frequency: Freq, priority = 100, mode: 'active' | 'draft' = 'active'): string {
  seq += 1
  const created = ok(store.createBannerOffer({ name: `Оферта ${seq}`, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority, frequency }, ADMIN), 'create')
  ok(store.setBannerOfferImage(created.offerId, IMAGE, ADMIN), 'image')
  if (mode === 'active') { ok(store.activateBannerOffer(created.offerId, ADMIN), 'activate'); service.invalidate() }
  return created.offerId
}
const stop = (id: string) => { ok(store.stopBannerOffer(id, ADMIN), 'stop'); service.invalidate() }
const view = (profileId: string) => service.getBannerOffersView({ profileId, isAdmin: false })
const ids = (profileId: string): string[] => view(profileId).map((o) => o.offerId)
const find = (profileId: string, offerId: string) => view(profileId).find((o) => o.offerId === offerId)
const push = (profileId: string) => service.getBannerOffersPush(profileId)
const shown = (profileId: string, offerId: string) => service.recordOfferShown({ profileId, isAdmin: false }, offerId)
const history = (offerId: string) => raw.prepare('SELECT profile_id, offer_id, last_shown_at FROM shop_banner_offer_frequency WHERE offer_id = ? ORDER BY profile_id').all(offerId)
let profileSeq = 0
const freshProfile = (): string => { profileSeq += 1; return `q${profileSeq}` }

/** Всяка проверка започва с чисто състояние (неуспешна проверка не оставя активни оферти за следващата). */
async function scenario(label: string, fn: () => void): Promise<void> {
  await t.check(label, () => {
    try { fn() } finally {
      for (const row of raw.prepare("SELECT offer_id FROM shop_banner_offers WHERE status = 'active'").all() as Array<{ offer_id: string }>) {
        try { store.stopBannerOffer(row.offer_id, ADMIN) } catch { /* вече спряна */ }
      }
      service.invalidate()
      committed.clear()
    }
  })
}

await scenario('[C1] кодиране: every_session + 60 + 1; чете се като session_hourly; създаване/чернова/дублиране; rollback четене; невалидна комбинация', () => {
  const cols = (raw.prepare('PRAGMA table_info(shop_banner_offers)').all() as Array<{ name: string }>).map((c) => c.name)
  t.assert(cols.includes('repeat_on_session'), 'колоната repeat_on_session съществува (миграция 20261225_001)')
  const c = newOffer('session_hourly', 10, 'draft')
  const row = raw.prepare('SELECT frequency, repeat_minutes, repeat_on_session FROM shop_banner_offers WHERE offer_id = ?').get(c) as Record<string, unknown>
  t.assertEqual(row, { frequency: 'every_session', repeat_minutes: 60, repeat_on_session: 1 }, 'в базата')
  t.assertEqual(store.getBannerOffer(c)?.frequency, 'session_hourly', 'навън: session_hourly')
  const h = newOffer('hourly', 10, 'draft')
  t.assertEqual(raw.prepare('SELECT frequency, repeat_minutes, repeat_on_session FROM shop_banner_offers WHERE offer_id = ?').get(h), { frequency: 'every_session', repeat_minutes: 60, repeat_on_session: null }, 'hourly: без флаг')
  t.assertEqual(store.getBannerOffer(h)?.frequency, 'hourly', 'hourly остава hourly')
  for (const f of ['once_per_profile', 'daily', 'every_session'] as const) {
    const o = newOffer(f, 10, 'draft')
    t.assertEqual(raw.prepare('SELECT frequency, repeat_minutes, repeat_on_session FROM shop_banner_offers WHERE offer_id = ?').get(o), { frequency: f, repeat_minutes: null, repeat_on_session: null }, `${f}: непроменено`)
  }
  // пълният редактор на чернова: към/от session_hourly
  ok(store.updateBannerOffer(c, { name: 'х', coinsAmount: 1, vipDays: 0, priceCents: 100, frequency: 'daily' }, ADMIN), 'чернова → daily')
  t.assertEqual(raw.prepare('SELECT frequency, repeat_minutes, repeat_on_session FROM shop_banner_offers WHERE offer_id = ?').get(c), { frequency: 'daily', repeat_minutes: null, repeat_on_session: null }, 'флагът и интервалът са изчистени')
  ok(store.updateBannerOffer(c, { name: 'х', coinsAmount: 1, vipDays: 0, priceCents: 100, frequency: 'session_hourly' }, ADMIN), 'чернова → session_hourly')
  t.assertEqual(store.getBannerOffer(c)?.frequency, 'session_hourly', 'пак session_hourly')
  t.assertEqual(ok(store.duplicateBannerOffer(c, ADMIN), 'duplicate').frequency, 'session_hourly', 'дублирането запазва режима')
  // rollback четене: код без флага (20261223_001) вижда hourly; по-стар — every_session
  const stored = raw.prepare('SELECT frequency, repeat_minutes FROM shop_banner_offers WHERE offer_id = ?').get(c) as { frequency: string; repeat_minutes: number | null }
  t.assertEqual([stored.frequency, stored.repeat_minutes], ['every_session', 60], 'код без флага: every_session + 60 → „На всеки час“; още по-стар код: every_session')
  // невалидни стойности
  const bad = store.createBannerOffer({ name: 'лоша', coinsAmount: 1, vipDays: 0, priceCents: 100, frequency: 'session' }, ADMIN)
  t.assert(!bad.ok && bad.reason === 'invalid_input', 'невалидна честота се отказва')
  // само в публичния изглед: intervalBlocked е само за session_hourly
  ok(store.setBannerOfferImage(c, IMAGE, ADMIN), 'image')
})

await scenario('[C2] правило 1: винаги е в списъка; интервалът само я маркира intervalBlocked; без интервал → не е блокирана', () => {
  const p = freshProfile()
  const c = newOffer('session_hourly', 10)
  t.assertEqual(find(p, c)?.intervalBlocked, false, 'невиждана → в списъка, не е блокирана')
  shown(p, c)
  t.assertEqual(find(p, c)?.intervalBlocked, true, 'веднага след показване — още е в списъка (ново зареждане), но блокирана')
  t.assertEqual(find(p, c)?.frequency, 'session_hourly', 'честотата е в изгледа')
  clock.advanceMs(59 * MIN + 59_000)
  t.assertEqual(find(p, c)?.intervalBlocked, true, '59:59 — блокирана')
  clock.advanceMs(1000)
  t.assertEqual(find(p, c)?.intervalBlocked, false, '60:00 — не е блокирана (без презареждане вече може)')
  t.assertEqual(find(freshProfile(), c)?.intervalBlocked, false, 'друг профил — независимо')
  stop(c)
})

await scenario('[C3] правила 2–3: всяко показване (и при ново зареждане) започва нов общ 60-мин интервал; recheckInMs = оставащото', () => {
  const p = freshProfile()
  const c = newOffer('session_hourly', 10)
  t.assertEqual(push(p).recheckInMs, null, 'невиждана → няма интервал')
  shown(p, c)
  t.assertEqual(push(p).recheckInMs, 60 * MIN, 'след показване — 60 минути')
  clock.advanceMs(25 * MIN)
  t.assertEqual(push(p).recheckInMs, 35 * MIN, 'след 25 мин — 35')
  // ново зареждане на 25-ата минута: комбинираната е допустима (в списъка) → показва се → интервалът започва отначало
  t.assert(ids(p).includes(c), 'ново зареждане: допустима въпреки интервала')
  shown(p, c)
  t.assertEqual(push(p).recheckInMs, 60 * MIN, 'ново показване при нова сесия → нов пълен интервал')
  t.assertEqual(history(c).length, 1, 'един ред история на профил/оферта (обновен)')
  stop(c)
})

await scenario('[C4] сценарий 18:00 / 18:15 нова сесия / 19:00 / 19:15: интервалът се мести при всяко показване', () => {
  const p = freshProfile()
  const c = newOffer('session_hourly', 10)
  shown(p, c) // 18:00 — показване при зареждане
  clock.advanceMs(15 * MIN) // 18:15 — нова сесия
  t.assertEqual(find(p, c)?.intervalBlocked, true, '18:15: допустима при ново зареждане (в списъка), но интервалът тече')
  shown(p, c) // показва се при новата сесия → нов интервал от 18:15
  clock.advanceMs(45 * MIN) // 19:00 — без презареждане
  t.assertEqual(find(p, c)?.intervalBlocked, true, '19:00 без презареждане: още не (интервалът е от 18:15 → 19:15)')
  t.assertEqual(push(p).recheckInMs, 15 * MIN, 'recheckInMs = 15 мин')
  clock.advanceMs(15 * MIN) // 19:15
  t.assertEqual(find(p, c)?.intervalBlocked, false, '19:15 без презареждане: може')
  stop(c)
})

await scenario('[C5] общ интервал с „На всеки час“: показването на коя да е от двете блокира часовата; комбинираната остава в списъка (блокирана)', () => {
  const c = newOffer('session_hourly', 20)
  const h = newOffer('hourly', 10)
  // A: показана е комбинираната → часовата е блокирана, комбинираната е в списъка (за ново зареждане)
  const a = freshProfile()
  shown(a, c)
  t.assertEqual(ids(a).includes(h), false, 'след комбинирана: часовата е недопустима')
  t.assertEqual(find(a, c)?.intervalBlocked, true, 'комбинираната: в списъка, блокирана')
  t.assertEqual(push(a).recheckInMs, 60 * MIN, 'recheckInMs от комбинираната')
  // B: показана е часовата → комбинираната остава в списъка (блокирана)
  const b = freshProfile()
  shown(b, h)
  t.assertEqual(ids(b).includes(h), false, 'часовата: недопустима')
  t.assertEqual(find(b, c)?.intervalBlocked, true, 'след часова: комбинираната е в списъка, блокирана')
  t.assertEqual(push(b).recheckInMs, 60 * MIN, 'recheckInMs от часовата')
  // след часа: двете са допустими; невиждана/най-отдавна видяна първа
  clock.advanceMs(60 * MIN)
  t.assertEqual(ids(a).length, 2, 'и двете допустими след часа')
  t.assertEqual(ids(a)[0], h, 'A: часовата (невиждана) е първа')
  t.assertEqual(ids(b)[0], c, 'B: комбинираната (невиждана) е първа')
  t.assertEqual([find(a, c)?.intervalBlocked, find(b, c)?.intervalBlocked], [false, false], 'интервалът е изтекъл')
  stop(c); stop(h)
})

await scenario('[C6] смесени комбинации: с „При всяка сесия“ (редуване), „Веднъж дневно“, „Само веднъж“, „На всеки час“ и две комбинирани', () => {
  // 1) комбинирана + при всяка сесия: редуване A→B→A по нови зареждания; „при всяка сесия“ не се влияе от интервала
  {
    const p = freshProfile()
    const e = newOffer('every_session', 10)
    const c = newOffer('session_hourly', 11)
    const order: string[] = []
    for (let i = 0; i < 4; i += 1) {
      const first = view(p)[0]!
      order.push(first.offerId === e ? 'E' : 'C')
      shown(p, first.offerId)
      clock.advanceMs(5 * MIN) // нови зареждания в рамките на часа
    }
    t.assertEqual(order, ['E', 'C', 'E', 'C'], 'редуване E→C→E→C при нови зареждания в рамките на интервала')
    t.assert(find(p, e)?.intervalBlocked === undefined, '„при всяка сесия“ няма intervalBlocked')
    t.assertEqual(ids(p).sort(), [e, c].sort(), 'и двете винаги в списъка')
    stop(e); stop(c)
  }
  // 2) комбинирана + дневна: дневната видяна днес отпада, комбинираната остава; на следващия ден — и двете
  {
    const p = freshProfile()
    const d = newOffer('daily', 10)
    const c = newOffer('session_hourly', 20)
    shown(p, d)
    t.assertEqual(ids(p), [c], 'дневна видяна → само комбинираната')
    clock.advanceMs(24 * 60 * MIN)
    t.assertEqual(ids(p).sort(), [d, c].sort(), 'на следващия ден — и двете')
    stop(d); stop(c)
  }
  // 3) комбинирана + веднъж за профил: „веднъж“ отпада завинаги
  {
    const p = freshProfile()
    const o = newOffer('once_per_profile', 10)
    const c = newOffer('session_hourly', 20)
    shown(p, o)
    clock.advanceMs(48 * 60 * MIN)
    t.assertEqual(ids(p), [c], 'веднъж видяна → само комбинираната')
    stop(o); stop(c)
  }
  // 4) комбинирана + часова: общ интервал (виж C5); часовата не се влияе от „всяка сесия“ показвания
  {
    const p = freshProfile()
    const h = newOffer('hourly', 10)
    const c = newOffer('session_hourly', 20)
    const e = newOffer('every_session', 30)
    shown(p, e)
    t.assert(ids(p).includes(h), 'показване на „при всяка сесия“ не блокира часовата')
    shown(p, c)
    t.assertEqual(ids(p).includes(h), false, 'показване на комбинирана блокира часовата')
    t.assertEqual(ids(p).includes(e), true, '…но не „при всяка сесия“')
    stop(h); stop(c); stop(e)
  }
  // 5) две комбинирани: общ интервал; и двете в списъка; редуване по последно показване
  {
    const p = freshProfile()
    const c1 = newOffer('session_hourly', 10)
    const c2 = newOffer('session_hourly', 20)
    t.assertEqual(ids(p), [c1, c2], 'невиждани: по приоритет')
    shown(p, c1)
    t.assertEqual([find(p, c1)?.intervalBlocked, find(p, c2)?.intervalBlocked], [true, true], 'общият интервал блокира и двете за презареждане')
    t.assertEqual(ids(p), [c2, c1], 'редуване: невидяната c2 е първа при ново зареждане')
    shown(p, c2)
    clock.advanceMs(5 * MIN)
    t.assertEqual(ids(p), [c1, c2], 'после пак c1 (най-отдавна видяна)')
    clock.advanceMs(56 * MIN)
    t.assertEqual([find(p, c1)?.intervalBlocked, find(p, c2)?.intervalBlocked], [false, false], 'интервалът (от последното показване на c2) е изтекъл')
    stop(c1); stop(c2)
  }
})

await scenario('[C7] в игра: празно + deferred; след излизане — пак списък; reconnect/четене не пише история', () => {
  const p = freshProfile()
  const c = newOffer('session_hourly', 10)
  committed.add(p)
  t.assertEqual(ids(p), [], 'в игра — няма оферти')
  const inGame = push(p)
  t.assertEqual([inGame.offers.length, inGame.deferred, inGame.recheckInMs], [0, true, null], 'deferred, без интервал')
  committed.delete(p)
  t.assertEqual(ids(p), [c], 'след излизане — в списъка')
  const before = history(c).length
  for (let i = 0; i < 5; i += 1) { push(p); view(p) } // reconnect/bootstrap/четене
  t.assertEqual(history(c).length, before, 'четенето/reconnect не пише история')
  shown(p, c)
  committed.add(p)
  t.assertEqual(shown(p, c).ok, false, 'в игра „показано“ не се отчита')
  committed.delete(p)
  stop(c)
})

await scenario('[C8] пауза/продължи: паузираната не е в списъка; историята и интервалът се запазват', () => {
  const p = freshProfile()
  const c = newOffer('session_hourly', 10)
  shown(p, c)
  const hist = history(c)
  ok(store.pauseBannerOffer(c, ADMIN), 'pause'); service.invalidate()
  t.assertEqual(ids(p), [], 'паузирана → няма')
  clock.advanceMs(20 * MIN)
  ok(store.resumeBannerOffer(c, ADMIN), 'resume'); service.invalidate()
  t.assertEqual(history(c), hist, 'историята е запазена')
  t.assertEqual(find(p, c)?.intervalBlocked, true, 'след „Продължи“: интервалът продължава от показването (още тече)')
  t.assertEqual(push(p).recheckInMs, 40 * MIN, '40 мин остават')
  stop(c)
})

await scenario('[C9] смяна към/от session_hourly: историята не се пипа; ефект веднага; push през broadcaster включва новия режим', () => {
  const p = freshProfile()
  const h = newOffer('hourly', 10)
  shown(p, h)
  clock.advanceMs(10 * MIN)
  t.assertEqual(ids(p).includes(h), false, 'часова: видяна преди 10 мин → не')
  const hist = history(h)
  ok(store.updateBannerOfferFrequency(h, 'session_hourly', ADMIN), 'hourly → session_hourly'); service.invalidate()
  t.assertEqual(find(p, h)?.intervalBlocked, true, 'вече е в списъка (при ново зареждане), интервалът тече')
  t.assertEqual(push(p).recheckInMs, 50 * MIN, 'recheckInMs от РЕАЛНОТО показване')
  t.assertEqual(history(h), hist, 'историята непроменена')
  ok(store.updateBannerOfferFrequency(h, 'hourly', ADMIN), 'session_hourly → hourly'); service.invalidate()
  t.assertEqual(ids(p).includes(h), false, 'обратно часова: пак не')
  t.assertEqual(history(h), hist, 'историята непроменена и обратно')
  // broadcaster: непроменен набор, но нов режим → push с frequency и intervalBlocked
  const sent: ShopBannerOffersMessage[] = []
  const broadcaster = createShopBannerOffersBroadcaster({
    service,
    listConnections: () => [{ connectionId: 'c1', profileId: p }],
    send: (_id, message) => { sent.push(message) },
    defer: (fn) => fn(),
  })
  try {
    sent.length = 0
    ok(store.updateBannerOfferFrequency(h, 'session_hourly', ADMIN), 'hourly → session_hourly'); service.invalidate()
    t.assertEqual(sent.length, 1, 'един push')
    const offer = sent[0]!.offers.find((o) => o.offerId === h)
    t.assertEqual([offer?.frequency, offer?.intervalBlocked], ['session_hourly', true], 'push: нов режим + блокиран интервал')
    t.assertEqual(typeof sent[0]!.recheckInMs, 'number', 'push носи recheckInMs')
  } finally {
    broadcaster.dispose()
  }
  stop(h)
})

await scenario('[C10] непроменени режими: веднъж / дневно / при всяка сесия / часова се държат както преди и нямат intervalBlocked', () => {
  const p = freshProfile()
  const once = newOffer('once_per_profile', 10)
  const daily = newOffer('daily', 20)
  const session = newOffer('every_session', 30)
  const hourly = newOffer('hourly', 40)
  for (const id of [once, daily, session, hourly]) t.assert(find(p, id)?.intervalBlocked === undefined, 'няма intervalBlocked')
  for (const id of [once, daily, session, hourly]) shown(p, id)
  t.assertEqual(ids(p), [session], 'след показване: само „при всяка сесия“ остава (веднъж/дневно/часова са блокирани)')
  clock.advanceMs(60 * MIN)
  t.assertEqual(ids(p).sort(), [session, hourly].sort(), 'след часа: и часовата')
  clock.advanceMs(24 * 60 * MIN)
  t.assertEqual(ids(p).sort(), [session, hourly, daily].sort(), 'на следващия ден: и дневната; „веднъж“ — никога')
  for (const id of [once, daily, session, hourly]) stop(id)
})

raw.close()
store.close()
await cleanup()
t.finish()

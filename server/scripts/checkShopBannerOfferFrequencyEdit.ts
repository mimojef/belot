/**
 * checkShopBannerOfferFrequencyEdit.ts
 *
 * „Празнични оферти“ — „Редактирай“ на активна / паузирана / насрочена банер оферта: сменя се САМО честотата.
 * Сървърна част: миграция 20261224_001 (тригери), store, service и broadcaster върху мигрирана временна база. Без мрежа.
 *
 *   F1. тригери: честотата се сменя при active/scheduled (и чернова); name/цена/съдържание/приоритет/срокове/изображение остават
 *       заключени; при finished/stopped честотата е заключена; несъгласувана комбинация (daily + 60) се отказва; стари тригери ги няма
 *   F2. всички преходи между 5-те честоти (активна, паузирана, насрочена): ID, статус, пауза, срокове, цена, история last_shown_at,
 *       покупки/приходи непроменени; журналът пази стара и нова стойност + администратора
 *   F3. отказите (чернова, приключена, прекратена, изтекла, непозната, същата честота, невалидна) — без промяна и без запис в журнала
 *   F4. реално време: смяна на честотата при НЕПРОМЕНЕН набор от оферти → нов push към онлайн профилите; паузирана/насрочена → без push
 *   F5. ефект върху допустимостта без нулиране на last_shown_at: веднъж→при всяка сесия; дневна→часова (recheckInMs от историята);
 *       при всяка сесия→часова; часова→при всяка сесия; часова→дневна
 */
import { DatabaseSync } from 'node:sqlite'
import { createShopBannerOffersBroadcaster } from '../src/shopPromotions/shopBannerOffersBroadcaster.js'
import { createShopPromotionService } from '../src/shopPromotions/shopPromotionService.js'
import { createShopPromotionStore, type PromotionActor, type StoreResult } from '../src/shopPromotions/shopPromotionStore.js'
import type { ShopBannerOffersMessage } from '../src/protocol/messageTypes.js'
import { createClock, createTempDatabase, createTestRunner, TEST_CATALOG } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOfferFrequencyEdit')
const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-1', displayName: 'Админ Тест' }
const IMAGE = { content: Buffer.from('RIFF0000WEBPfake-image-bytes'), width: 100, height: 100 }
const MIN = 60_000
type Freq = 'once_per_profile' | 'daily' | 'every_session' | 'hourly' | 'session_hourly'
const ALL: Freq[] = ['once_per_profile', 'daily', 'every_session', 'hourly', 'session_hourly']

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
raw.exec('PRAGMA foreign_keys = ON;')
raw.exec('PRAGMA busy_timeout = 5000;')
for (const id of ['admin-1', 'p1', 'p2', 'p3', 'p4']) {
  raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('${id}', '${id}', '${id}');`)
}
const clock = createClock('2027-03-01T10:00:00.000Z')
const store = await createShopPromotionStore(databaseFilePath, { getCatalog: () => TEST_CATALOG, now: clock.now })
const service = createShopPromotionService({
  store, getCatalog: () => TEST_CATALOG, isEnabled: () => true, now: clock.now,
  hasActiveGameCommitment: () => false,
  setTimer: () => ({}), clearTimer: () => undefined,
})
service.getPublicState()

function ok<T>(result: StoreResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: отказ ${result.reason}: ${result.message}`)
  return result.value
}
let seq = 0
type Draft = { frequency?: Freq; priority?: number; startsAt?: string | null; endsAt?: string | null }
function newOffer(frequency: Freq, mode: 'draft' | 'active' | 'scheduled' | 'paused' = 'active', over: Draft = {}): string {
  seq += 1
  const created = ok(store.createBannerOffer({
    name: `Оферта ${seq}`, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority: over.priority ?? 100, frequency,
    startsAt: over.startsAt ?? (mode === 'scheduled' ? new Date(clock.now().getTime() + 3 * 60 * MIN).toISOString() : null),
    endsAt: over.endsAt ?? null,
  }, ADMIN), 'create')
  ok(store.setBannerOfferImage(created.offerId, IMAGE, ADMIN), 'image')
  if (mode !== 'draft') ok(store.activateBannerOffer(created.offerId, ADMIN), 'activate')
  if (mode === 'paused') ok(store.pauseBannerOffer(created.offerId, ADMIN), 'pause')
  service.invalidate()
  return created.offerId
}
const stop = (id: string) => { ok(store.stopBannerOffer(id, ADMIN), 'stop'); service.invalidate() }
const change = (id: string, frequency: unknown) => { const r = store.updateBannerOfferFrequency(id, frequency, ADMIN); service.invalidate(); return r }
const ids = (profileId: string): string[] => service.getBannerOffersView({ profileId, isAdmin: false }).map((o) => o.offerId)
const push = (profileId: string) => service.getBannerOffersPush(profileId)
const shown = (profileId: string, offerId: string) => service.recordOfferShown({ profileId, isAdmin: false }, offerId)
const row = (id: string) => raw.prepare('SELECT * FROM shop_banner_offers WHERE offer_id = ?').get(id) as Record<string, unknown>
const history = (id: string) => raw.prepare('SELECT profile_id, offer_id, last_shown_at FROM shop_banner_offer_frequency WHERE offer_id = ? ORDER BY profile_id').all(id)
const eventsOf = (id: string, type = 'frequency_changed') => raw.prepare('SELECT * FROM shop_promotion_events WHERE subject_id = ? AND event_type = ? ORDER BY event_id').all(id, type) as Array<Record<string, any>>
const dbError = (sql: string, ...params: Array<string | number>): string => {
  try { raw.prepare(sql).run(...params); return '' } catch (error) { return String(error) }
}
const LOCKED_FIELDS = ['offer_id', 'name', 'status', 'coins_amount', 'vip_days', 'price_cents', 'currency', 'priority', 'starts_at', 'ends_at', 'image_id', 'started_at', 'finished_at', 'paused_at', 'archived_at', 'created_at', 'created_by_profile_id']
const pick = (r: Record<string, unknown>, fields: string[]) => Object.fromEntries(fields.map((f) => [f, r[f]]))

await t.check('[F1] тригери: честотата се сменя при active/scheduled; останалото е заключено; finished/stopped заключени; несъгласувана комбинация се отказва', () => {
  const triggers = (raw.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'shop_banner_offers'`).all() as Array<{ name: string; sql: string }>)
  const names = triggers.map((x) => x.name)
  t.assert(!names.includes('trg_shop_banner_offers_repeat_locked'), 'старият trg_shop_banner_offers_repeat_locked е премахнат')
  t.assert(names.includes('trg_shop_banner_offers_frequency_status_guard') && names.includes('trg_shop_banner_offers_frequency_coherent'), 'новите тригери съществуват')
  const locked = triggers.find((x) => x.name === 'trg_shop_banner_offers_locked')
  t.assert(locked !== undefined && !/frequency/.test(locked.sql.split('ON shop_banner_offers')[0] ?? ''), 'заключващият тригер вече не покрива frequency')
  t.assert(locked !== undefined && /price_cents/.test(locked.sql) && /priority/.test(locked.sql) && /image_id/.test(locked.sql), 'но пази цената, приоритета и изображението')

  const active = newOffer('daily', 'active')
  // други полета: заключени и при активна
  for (const [column, value] of [['name', "'х'"], ['coins_amount', '7777'], ['vip_days', '9'], ['price_cents', '7777'], ['priority', '7'], ['image_id', 'NULL'], ['starts_at', "'2030-01-01T00:00:00.000Z'"], ['ends_at', "'2030-01-01T00:00:00.000Z'"]] as const) {
    t.assert(/shop_promotion_locked/.test(dbError(`UPDATE shop_banner_offers SET ${column} = ${value} WHERE offer_id = ?`, active)), `${column}: заключено при активна`)
  }
  // честотата: свободна при активна (директно на ниво база)
  t.assertEqual(dbError(`UPDATE shop_banner_offers SET frequency = 'once_per_profile', repeat_minutes = NULL WHERE offer_id = ?`, active), '', 'frequency се сменя при активна')
  t.assertEqual(dbError(`UPDATE shop_banner_offers SET frequency = 'every_session', repeat_minutes = 60 WHERE offer_id = ?`, active), '', 'hourly (every_session + 60) при активна')
  t.assertEqual(dbError(`UPDATE shop_banner_offers SET frequency = 'every_session', repeat_minutes = 60, repeat_on_session = 1 WHERE offer_id = ?`, active), '', 'session_hourly (every_session + 60 + 1) при активна')
  t.assert(/shop_promotion_invalid_frequency/.test(dbError(`UPDATE shop_banner_offers SET frequency = 'daily', repeat_minutes = NULL WHERE offer_id = ?`, active)), 'daily при останал флаг repeat_on_session = 1 се отказва')
  t.assertEqual(dbError(`UPDATE shop_banner_offers SET frequency = 'every_session', repeat_minutes = 60, repeat_on_session = NULL WHERE offer_id = ?`, active), '', 'обратно към hourly (флагът се изчиства)')
  // несъгласувана комбинация
  t.assert(/shop_promotion_invalid_frequency/.test(dbError(`UPDATE shop_banner_offers SET frequency = 'daily', repeat_minutes = 60 WHERE offer_id = ?`, active)), 'daily + 60 се отказва')
  t.assert(/shop_promotion_invalid_frequency/.test(dbError(`UPDATE shop_banner_offers SET frequency = 'daily' WHERE offer_id = ?`, active)), 'смяна само на frequency към daily при repeat_minutes = 60 се отказва (трябва и repeat_minutes = NULL)')
  t.assert(/CHECK/.test(dbError(`UPDATE shop_banner_offers SET repeat_minutes = 30 WHERE offer_id = ?`, active)), 'repeat_minutes е само NULL или 60 (CHECK)')
  // насрочена
  const scheduled = newOffer('daily', 'scheduled')
  t.assertEqual(dbError(`UPDATE shop_banner_offers SET frequency = 'every_session' WHERE offer_id = ?`, scheduled), '', 'frequency се сменя при насрочена')
  t.assert(/shop_promotion_locked/.test(dbError(`UPDATE shop_banner_offers SET price_cents = 800 WHERE offer_id = ?`, scheduled)), 'цената на насрочена е заключена')
  // прекратена
  stop(active)
  t.assert(/shop_promotion_locked/.test(dbError(`UPDATE shop_banner_offers SET frequency = 'daily', repeat_minutes = NULL WHERE offer_id = ?`, active)), 'frequency е заключена при прекратена')
  t.assert(/shop_promotion_locked/.test(dbError(`UPDATE shop_banner_offers SET repeat_minutes = NULL WHERE offer_id = ?`, active)), 'repeat_minutes е заключен при прекратена')
  // чернова: пълният редактор продължава да работи
  const draft = newOffer('daily', 'draft')
  ok(store.updateBannerOffer(draft, { name: 'нова', coinsAmount: 1, vipDays: 0, priceCents: 100, frequency: 'hourly' }, ADMIN), 'чернова → hourly')
  t.assertEqual(store.getBannerOffer(draft)?.frequency, 'hourly', 'чернова: пълно редактиране непроменено')
  ok(store.unscheduleBannerOffer(scheduled, ADMIN), 'unschedule'); service.invalidate()
})

await t.check('[F2] всички преходи (активна/паузирана/насрочена): само честотата се променя; история, покупки и журнал (стара → нова)', () => {
  const kinds: Array<'active' | 'paused' | 'scheduled'> = ['active', 'paused', 'scheduled']
  let transitions = 0
  for (const kind of kinds) {
    for (const from of ALL) {
      for (const to of ALL) {
        if (from === to) continue
        // История на показване (last_shown_at) се записва, докато офертата е публична; после тя може да е паузирана.
        const id = newOffer(from, kind === 'paused' ? 'active' : kind)
        if (kind !== 'scheduled') shown('p1', id)
        if (kind === 'paused') { ok(store.pauseBannerOffer(id, ADMIN), 'pause'); service.invalidate() }
        if (kind !== 'scheduled') t.assertEqual(history(id).length, 1, `${kind} ${from}→${to}: има история преди смяната`)
        const beforeRow = row(id)
        const beforeHistory = history(id)
        clock.advanceMs(2 * MIN)
        const eventsBefore = eventsOf(id).length
        const result = ok(change(id, to), `${kind} ${from}→${to}`)
        const afterRow = row(id)
        t.assertEqual(result.frequency, to, `${kind} ${from}→${to}: връща новата честота`)
        t.assertEqual(store.getBannerOffer(id)?.frequency, to, `${kind} ${from}→${to}: четене`)
        t.assertEqual(pick(afterRow, LOCKED_FIELDS), pick(beforeRow, LOCKED_FIELDS), `${kind} ${from}→${to}: ID/статус/пауза/цена/срокове/изображение непроменени`)
        t.assertEqual(history(id), beforeHistory, `${kind} ${from}→${to}: last_shown_at непроменена`)
        const evs = eventsOf(id)
        t.assertEqual(evs.length, eventsBefore + 1, `${kind} ${from}→${to}: точно едно събитие`)
        const last = evs[evs.length - 1]!
        const payload = JSON.parse(last.payload_json as string) as Record<string, unknown>
        t.assertEqual([payload.from, payload.to], [from, to], `${kind} ${from}→${to}: журналът пази стара и нова стойност`)
        t.assertEqual([last.actor_type, last.actor_profile_id, last.actor_display_name], ['admin', 'admin-1', 'Админ Тест'], 'журналът пази администратора')
        t.assertEqual(payload.status, kind === 'scheduled' ? 'scheduled' : 'active', 'журналът пази статуса')
        t.assertEqual(payload.paused, kind === 'paused', 'журналът пази паузата')
        transitions += 1
        if (kind === 'scheduled') { ok(store.unscheduleBannerOffer(id, ADMIN), 'unschedule'); service.invalidate() } else stop(id)
      }
    }
  }
  t.assertEqual(transitions, 60, '3 вида × 20 преходи (5 честоти)')
})

await t.check('[F2б] покупки и приходи (ledger) не се докосват от смяната на честотата', () => {
  const id = newOffer('every_session', 'active')
  raw.prepare(`INSERT INTO shop_offer_purchase_ledger
    (purchase_id, profile_id, offer_id, offer_name_snapshot, yellow_coins_amount, vip_days_snapshot, price_cents, currency, status)
    VALUES ('buy-1', 'p2', ?, 'снимка', 500000, 7, 499, 'EUR', 'paid')`).run(id)
  const statsBefore = store.getOfferStats().get(id)
  const ledgerBefore = raw.prepare('SELECT * FROM shop_offer_purchase_ledger WHERE offer_id = ?').all(id)
  ok(change(id, 'hourly'), 'every_session → hourly')
  ok(change(id, 'daily'), 'hourly → daily')
  t.assertEqual(store.getOfferStats().get(id), statsBefore, 'статистиката (покупки/приход) е същата')
  t.assertEqual(statsBefore?.purchasesCount, 1, 'има платена покупка')
  t.assertEqual(raw.prepare('SELECT * FROM shop_offer_purchase_ledger WHERE offer_id = ?').all(id), ledgerBefore, 'ledger редовете са същите')
  stop(id)
})

await t.check('[F3] откази: чернова, приключена, прекратена, изтекла, непозната, същата, невалидна — без промяна и без запис в журнала', () => {
  const draft = newOffer('daily', 'draft')
  const finishedLike = newOffer('daily', 'active')
  stop(finishedLike)
  const expiring = newOffer('daily', 'active', { endsAt: new Date(clock.now().getTime() + 30 * MIN).toISOString() })
  const live = newOffer('daily', 'active')
  const snap = (id: string) => ({ row: row(id), events: raw.prepare('SELECT COUNT(*) AS c FROM shop_promotion_events WHERE subject_id = ?').get(id) })
  const expectFail = (id: string, value: unknown, reason: string, label: string) => {
    const before = snap(id)
    const r = store.updateBannerOfferFrequency(id, value, ADMIN)
    t.assert(!r.ok && r.reason === reason, `${label}: ${r.ok ? 'приета' : r.reason}`)
    t.assertEqual(snap(id), before, `${label}: нищо не е променено`)
  }
  expectFail(draft, 'hourly', 'invalid_state', 'чернова (има пълен редактор)')
  expectFail(finishedLike, 'hourly', 'locked', 'прекратена')
  expectFail('00000000-0000-4000-8000-000000000000', 'hourly', 'not_found', 'непозната оферта')
  expectFail(live, 'daily', 'invalid_input', 'същата честота')
  for (const bad of ['weekly', '', 'HOURLY', null, undefined, 5, {}, ['hourly']]) expectFail(live, bad, 'invalid_input', `невалидна стойност ${JSON.stringify(bad)}`)
  // изтекла (краен срок в миналото, още „активна“ в базата, никой не я е приключил) → приключва се в самата операция и е заключена
  clock.advanceMs(31 * MIN)
  t.assertEqual(row(expiring).status, 'active', 'преди опита: още „активна“ в базата')
  const expired = store.updateBannerOfferFrequency(expiring, 'hourly', ADMIN)
  t.assert(!expired.ok && expired.reason === 'locked', `изтекла оферта: ${expired.ok ? 'приета' : expired.reason}`)
  // Отказът връща транзакцията назад (вкл. автоматичното приключване) — приключва я обичайният граничен механизъм; тук важи само, че честотата не е сменена.
  t.assertEqual(row(expiring).frequency, 'daily', 'изтеклата остава с честотата си')
  t.assertEqual(eventsOf(expiring).length, 0, 'изтекла: без запис frequency_changed')
  t.assertEqual(eventsOf(live).length, 0, 'за отказите няма frequency_changed')
  stop(live)
})

// ─── F4: реално време ───
await t.check('[F4] смяна на честотата при непроменен набор → push към онлайн профилите; паузирана/насрочена → без push; без промяна → без push', () => {
  const a = newOffer('every_session', 'active', { priority: 10 })
  const b = newOffer('daily', 'active', { priority: 20 })
  const paused = newOffer('daily', 'paused')
  const scheduled = newOffer('daily', 'scheduled')
  const sent: Array<{ connectionId: string; message: ShopBannerOffersMessage }> = []
  const broadcaster = createShopBannerOffersBroadcaster({
    service,
    listConnections: () => [{ connectionId: 'c1', profileId: 'p3' }, { connectionId: 'c2', profileId: 'p3' }, { connectionId: 'c3', profileId: 'p4' }],
    send: (connectionId, message) => { sent.push({ connectionId, message }) },
    defer: (fn) => fn(),
  })
  try {
    const idsBefore = service.getPublicState().offers.map((o) => o.offerId).sort()
    sent.length = 0
    ok(change(a, 'hourly'), 'a → hourly')
    t.assertEqual(service.getPublicState().offers.map((o) => o.offerId).sort(), idsBefore, 'наборът от публични оферти е НЕПРОМЕНЕН')
    t.assertEqual(sent.length, 3, 'push към всяка онлайн връзка (3)')
    t.assert(sent.every((x) => x.message.type === 'shop_banner_offers'), 'тип shop_banner_offers')
    const forP3 = sent.find((x) => x.connectionId === 'c1')!.message
    const offerA = forP3.offers.find((o) => o.offerId === a)
    t.assertEqual(offerA?.frequency, 'hourly', 'push носи новата честота')
    t.assert(forP3.liveOfferIds.includes(a) && forP3.liveOfferIds.includes(b), 'оферта А остава активна (liveOfferIds)')

    sent.length = 0
    ok(change(paused, 'hourly'), 'паузирана → hourly')
    ok(change(scheduled, 'hourly'), 'насрочена → hourly')
    t.assertEqual(sent.length, 0, 'паузирана/насрочена не са публични → без push')

    sent.length = 0
    const same = store.updateBannerOfferFrequency(a, 'hourly', ADMIN); service.invalidate()
    t.assert(!same.ok, 'същата честота се отказва')
    t.assertEqual(sent.length, 0, 'отказана смяна → без push')

    sent.length = 0
    ok(change(b, 'once_per_profile'), 'b → once_per_profile')
    t.assertEqual(sent.length, 3, 'нова смяна → нов push')
    ok(change(b, 'daily'), 'b → daily')
    t.assertEqual(sent.length, 6, 'всяка реална смяна → един push на връзка')
    // паузирана оферта, продължена: влиза с НОВАТА честота
    sent.length = 0
    ok(store.resumeBannerOffer(paused, ADMIN), 'resume'); service.invalidate()
    const resumed = sent.find((x) => x.connectionId === 'c3')!.message.offers.find((o) => o.offerId === paused)
    t.assertEqual(resumed?.frequency, 'hourly', 'продължена паузирана оферта се появява с новата честота')
  } finally {
    broadcaster.dispose()
  }
  for (const id of [a, b, paused]) stop(id)
  ok(store.unscheduleBannerOffer(scheduled, ADMIN), 'unschedule'); service.invalidate()
})

// ─── F5: допустимост без нулиране на историята ───
await t.check('[F5] ефект върху допустимостта: веднъж→всяка сесия; дневна→часова; всяка сесия→часова; часова→всяка сесия; часова→дневна (last_shown_at не се пипа)', () => {
  // веднъж за профил, вече видяна → при всяка сесия: допустима веднага, без запис в историята
  const once = newOffer('once_per_profile', 'active')
  shown('p1', once)
  t.assertEqual(ids('p1').includes(once), false, 'веднъж: видяна → не')
  const onceHist = history(once)
  ok(change(once, 'every_session'), 'once → every_session')
  t.assertEqual(ids('p1').includes(once), true, 'при всяка сесия: допустима веднага')
  t.assertEqual(history(once), onceHist, 'историята не е докосната')
  stop(once)

  // дневна, видяна преди 10 мин → часова: чака до 60 мин от РЕАЛНОТО показване
  const daily = newOffer('daily', 'active')
  shown('p1', daily)
  clock.advanceMs(10 * MIN)
  t.assertEqual(ids('p1').includes(daily), false, 'дневна: видяна днес → не')
  const dailyHist = history(daily)
  ok(change(daily, 'hourly'), 'daily → hourly')
  t.assertEqual(ids('p1').includes(daily), false, 'часова: още е в интервала')
  t.assertEqual(push('p1').recheckInMs, 50 * MIN, 'recheckInMs = оставащите 50 мин от last_shown_at (не 60 от промяната)')
  t.assertEqual(history(daily), dailyHist, 'историята не е докосната')
  clock.advanceMs(50 * MIN)
  t.assertEqual(ids('p1').includes(daily), true, 'след 60 мин от показването → допустима')
  t.assertEqual(ids('p2').includes(daily), true, 'профил, който не я е виждал → допустима веднага')

  // часова → при всяка сесия: допустима веднага; историята непокътната
  shown('p1', daily)
  t.assertEqual(ids('p1').includes(daily), false, 'часова: видяна току-що → не')
  const hourlyHist = history(daily)
  ok(change(daily, 'every_session'), 'hourly → every_session')
  t.assertEqual(ids('p1').includes(daily), true, 'при всяка сесия: допустима веднага')
  t.assertEqual(push('p1').recheckInMs, null, 'няма часови интервал за чакане')
  t.assertEqual(history(daily), hourlyHist, 'историята не е докосната')

  // при всяка сесия → часова (видяна току-що) → недопустима до часа
  ok(change(daily, 'hourly'), 'every_session → hourly')
  t.assertEqual(ids('p1').includes(daily), false, 'часова след показване току-що → не')
  t.assertEqual(push('p1').recheckInMs, 60 * MIN, 'recheckInMs = 60 мин от показването')

  // часова → дневна: същият ден — не; следващия ден — да
  ok(change(daily, 'daily'), 'hourly → daily')
  t.assertEqual(ids('p1').includes(daily), false, 'дневна: видяна днес → не')
  clock.advanceMs(24 * 60 * MIN)
  t.assertEqual(ids('p1').includes(daily), true, 'дневна: на следващия ден → да')
  t.assertEqual(history(daily).length, 1, 'един ред история на профил/оферта (p1) — смените не добавят редове')
  stop(daily)
})

await t.check('[F5б] общият часови прозорец остава: смяната към часова не позволява две часови оферти наведнъж', () => {
  const a = newOffer('hourly', 'active', { priority: 10 })
  const b = newOffer('daily', 'active', { priority: 20 })
  shown('p4', a)
  t.assertEqual(ids('p4').includes(b), true, 'дневната b още е допустима')
  ok(change(b, 'hourly'), 'b → hourly')
  t.assertEqual(ids('p4').includes(a) || ids('p4').includes(b), false, 'a е показана току-що → общият часови прозорец блокира и двете')
  clock.advanceMs(60 * MIN)
  t.assertEqual(ids('p4').map((id) => store.getBannerOffer(id)?.name + ':' + store.getBannerOffer(id)?.frequency + ':' + store.getBannerOffer(id)?.status).sort(), [a, b].map((id) => store.getBannerOffer(id)?.name + ':' + store.getBannerOffer(id)?.frequency + ':' + store.getBannerOffer(id)?.status).sort(), 'след часа са допустими и двете (редът — по редуване)')
  stop(a); stop(b)
})

raw.close()
store.close()
await cleanup()
t.finish()

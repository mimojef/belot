/**
 * checkShopBannerOfferHourly.ts
 *
 * „Празнични оферти“ — честота „На всеки час“ (hourly), сървърна част: store / service / broadcaster върху мигрирана
 * временна база. Без мрежа.
 *
 *   T1. миграция/кодиране: нова колона repeat_minutes; „hourly“ се пази като every_session + 60 и се чете като hourly; съществуващите
 *       честоти не се променят; конфигурацията е заключена (и тригер за repeat_minutes); дублиране; невалидна стойност се отказва
 *   T2. допустимост: никога не показвана → допустима; 59:59 след последното показване → недопустима; 60:00 → допустима;
 *       използва съществуващата last_shown_at (един ред на профил/оферта, обновява се)
 *   T3. recheckInMs: точно оставащото време до допустимост (null, ако няма недопустими часови); без такива за другите честоти
 *   T4. най-много един ЧАСОВ банер на интервал (общ прозорец за профила): A, после B след часа, после A…; пропуснатите часове не се натрупват
 *   T9. сценарий 18:00 A / 18:15 нова сесия — нищо / 19:00 B / 20:00 A
 *   T10. две „При всяка сесия“: A → B → A непроменено, независимо от часовия режим
 *   T5. в игра (Белот/Свара/Ludo — общото сървърно commitment): offers празно, deferred, recheckInMs null; след излизане — допустима
 *   T6. пауза/продължи: паузирана часова не се предлага; „Продължи“ запазва историята (интервалът продължава от last_shown_at)
 *   T7. reconnect/четене (bootstrap) не пише история и не измества интервала; „показано“ го мести
 *   T8. съществуващите режими непроменени: веднъж за профил / дневно / при всяка сесия се държат както преди
 */
import { DatabaseSync } from 'node:sqlite'
import { createShopPromotionService } from '../src/shopPromotions/shopPromotionService.js'
import { createShopPromotionStore, type PromotionActor, type StoreResult } from '../src/shopPromotions/shopPromotionStore.js'
import { createClock, createTempDatabase, createTestRunner, TEST_CATALOG } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOfferHourly')
const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-1', displayName: 'Админ' }
const IMAGE = { content: Buffer.from('RIFF0000WEBPfake-image-bytes'), width: 100, height: 100 }
const MIN = 60_000

const { databaseFilePath, cleanup } = await createTempDatabase()
const raw = new DatabaseSync(databaseFilePath)
raw.exec('PRAGMA foreign_keys = ON;')
raw.exec('PRAGMA busy_timeout = 5000;')
for (const id of ['admin-1', 'p1', 'p2', 'p3', 'p4', 'p5']) {
  raw.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('${id}', '${id}', '${id}');`)
}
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
function newOffer(frequency: 'once_per_profile' | 'daily' | 'every_session' | 'hourly', priority = 100, activate = true): string {
  seq += 1
  const created = ok(store.createBannerOffer({ name: `Оферта ${seq}`, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority, frequency }, ADMIN), 'create')
  ok(store.setBannerOfferImage(created.offerId, IMAGE, ADMIN), 'image')
  if (activate) { ok(store.activateBannerOffer(created.offerId, ADMIN), 'activate'); service.invalidate() }
  return created.offerId
}
const stop = (id: string) => { ok(store.stopBannerOffer(id, ADMIN), 'stop'); service.invalidate() }
const ids = (profileId: string): string[] => service.getBannerOffersView({ profileId, isAdmin: false }).map((o) => o.offerId)
const push = (profileId: string) => service.getBannerOffersPush(profileId)
const shown = (profileId: string, offerId: string) => service.recordOfferShown({ profileId, isAdmin: false }, offerId)
const countWhere = (sql: string, ...p: Array<string | number>): number => (raw.prepare(sql).get(...p) as { c: number }).c

await t.check('[T1] миграция/кодиране: repeat_minutes; hourly = every_session + 60; другите честоти непроменени; заключване; дублиране; невалидна стойност', () => {
  const cols = (raw.prepare('PRAGMA table_info(shop_banner_offers)').all() as Array<{ name: string }>).map((c) => c.name)
  t.assert(cols.includes('repeat_minutes'), 'колоната repeat_minutes съществува (миграция 20261223_001)')
  const h = newOffer('hourly', 10, false)
  const row = raw.prepare('SELECT frequency, repeat_minutes FROM shop_banner_offers WHERE offer_id = ?').get(h) as { frequency: string; repeat_minutes: number | null }
  t.assertEqual([row.frequency, row.repeat_minutes], ['every_session', 60], 'в базата: every_session + 60')
  t.assertEqual(store.getBannerOffer(h)?.frequency, 'hourly', 'навън: hourly')
  for (const f of ['once_per_profile', 'daily', 'every_session'] as const) {
    const o = newOffer(f, 10, false)
    const r = raw.prepare('SELECT frequency, repeat_minutes FROM shop_banner_offers WHERE offer_id = ?').get(o) as { frequency: string; repeat_minutes: number | null }
    t.assertEqual([r.frequency, r.repeat_minutes], [f, null], `${f}: непроменено, без интервал`)
    t.assertEqual(store.getBannerOffer(o)?.frequency, f, `${f}: чете се същото`)
  }
  // редактиране на чернова: hourly ↔ дневна
  ok(store.updateBannerOffer(h, { name: 'х', coinsAmount: 1, vipDays: 0, priceCents: 100, frequency: 'daily' }, ADMIN), 'update → daily')
  t.assertEqual(store.getBannerOffer(h)?.frequency, 'daily', 'станала дневна')
  t.assertEqual((raw.prepare('SELECT repeat_minutes AS r FROM shop_banner_offers WHERE offer_id = ?').get(h) as { r: number | null }).r, null, 'интервалът е изчистен')
  ok(store.updateBannerOffer(h, { name: 'х', coinsAmount: 1, vipDays: 0, priceCents: 100, frequency: 'hourly' }, ADMIN), 'update → hourly')
  t.assertEqual(store.getBannerOffer(h)?.frequency, 'hourly', 'пак часова')
  const copy = ok(store.duplicateBannerOffer(h, ADMIN), 'duplicate')
  t.assertEqual(copy.frequency, 'hourly', 'дублирането запазва „На всеки час“')
  const bad = store.createBannerOffer({ name: 'лоша', coinsAmount: 1, vipDays: 0, priceCents: 100, frequency: 'every_30_min' }, ADMIN)
  t.assert(!bad.ok && bad.reason === 'invalid_input', 'невалидна честота се отказва')
  // заключване след прекратяване: и на ниво база (за активна/насрочена честотата вече се сменя — виж checkShopBannerOfferFrequencyEdit)
  ok(store.setBannerOfferImage(h, IMAGE, ADMIN), 'image')
  ok(store.activateBannerOffer(h, ADMIN), 'activate'); service.invalidate()
  stop(h)
  let dbError = ''
  try { raw.prepare('UPDATE shop_banner_offers SET repeat_minutes = NULL WHERE offer_id = ?').run(h) } catch (error) { dbError = String(error) }
  t.assert(/shop_promotion_locked/.test(dbError), `repeat_minutes е заключен при прекратена оферта: ${dbError}`)
})

await t.check('[T2] допустимост: 59:59 → не; 60:00 → да; история = last_shown_at (един ред, обновява се)', () => {
  const h = newOffer('hourly', 10)
  t.assert(ids('p1').includes(h), 'никога показвана → допустима')
  shown('p1', h)
  t.assertEqual(ids('p1').includes(h), false, 'веднага след показване — не')
  clock.advanceMs(59 * MIN + 59_000)
  t.assertEqual(ids('p1').includes(h), false, '59:59 — още не')
  clock.advanceMs(1_000)
  t.assertEqual(ids('p1').includes(h), true, '60:00 — допустима')
  t.assertEqual(ids('p2').includes(h), true, 'друг профил — независимо')
  shown('p1', h)
  t.assertEqual(countWhere('SELECT COUNT(*) AS c FROM shop_banner_offer_frequency WHERE profile_id = ? AND offer_id = ?', 'p1', h), 1, 'един ред в историята (обновен)')
  t.assertEqual(ids('p1').includes(h), false, 'след второто показване — пак интервал')
  stop(h)
})

await t.check('[T3] recheckInMs: точно оставащото време; null без недопустими часови; другите честоти не го задават', () => {
  const h = newOffer('hourly', 10)
  t.assertEqual(push('p3').recheckInMs, null, 'невиждана → допустима → няма какво да се чака')
  shown('p3', h)
  t.assertEqual(push('p3').recheckInMs, 60 * MIN, 'веднага след показване — 60 минути')
  clock.advanceMs(25 * MIN)
  t.assertEqual(push('p3').recheckInMs, 35 * MIN, 'след 25 минути — 35 минути')
  clock.advanceMs(35 * MIN)
  t.assertEqual(push('p3').recheckInMs, null, 'допустима → null')
  const daily = newOffer('daily', 20)
  shown('p3', daily)
  t.assertEqual(push('p3').recheckInMs, null, 'дневна/другите не дават подсказка')
  stop(h); stop(daily)
})

await t.check('[T4] най-много един часови банер на интервал (общ прозорец): A, после B след часа, после A; пропуснатите часове не се натрупват', () => {
  const a = newOffer('hourly', 10)
  const b = newOffer('hourly', 20)
  t.assertEqual(ids('p4').slice(0, 2), [a, b], 'и двете допустими, първа е по приоритет')
  shown('p4', a) // един банер за този интервал
  t.assertEqual(ids('p4').filter((id) => [a, b].includes(id)), [], 'и B е недопустима в същия интервал (общ прозорец, не по оферта)')
  t.assertEqual(push('p4').recheckInMs, 60 * MIN, 'до следващия часов банер — 60 минути')
  clock.advanceMs(15 * MIN)
  t.assertEqual(ids('p4').filter((id) => [a, b].includes(id)), [], 'след 15 минути (нова сесия) — пак нищо')
  clock.advanceMs(45 * MIN)
  t.assertEqual(ids('p4').filter((id) => [a, b].includes(id)), [b, a], 'след часа: B (невиждана) преди A')
  shown('p4', b)
  clock.advanceMs(60 * MIN)
  t.assertEqual(ids('p4').filter((id) => [a, b].includes(id)), [a, b], 'след още час: A (по-отдавна) преди B')
  // потребител отсъства 5 часа: няма „натрупани“ показвания — един списък, редуване от най-отдавна видяната
  clock.advanceMs(5 * 60 * MIN)
  t.assertEqual(ids('p4').filter((id) => [a, b].includes(id)), [a, b], 'след 5 часа отсъствие — пак същият ред; клиентът показва само първата')
  shown('p4', a)
  t.assertEqual(ids('p4').filter((id) => [a, b].includes(id)), [], 'след едно показване — нищо до следващия час; пропуснатите часове не се „връщат“')
  stop(a); stop(b)
})

await t.check('[T5] в игра (общото сървърно commitment за Белот/Свара/Ludo): без оферти, deferred, recheckInMs null; след излизане — допустима', () => {
  const h = newOffer('hourly', 10)
  committed.add('p5')
  const inGame = push('p5')
  t.assertEqual([inGame.offers.length, inGame.deferred, inGame.recheckInMs], [0, true, null], 'в игра: нищо, deferred')
  t.assertEqual(shown('p5', h).ok, false, 'в игра „показано“ не се записва')
  committed.delete('p5')
  const out = push('p5')
  t.assertEqual([out.offers.map((o) => o.offerId), out.deferred], [[h], false], 'след излизане е допустима')
  stop(h)
})

await t.check('[T6] пауза/продължи: паузирана часова не се предлага; „Продължи“ запазва историята (интервалът върви от last_shown_at)', () => {
  const h = newOffer('hourly', 10)
  shown('p1', h)
  ok(store.pauseBannerOffer(h, ADMIN), 'pause'); service.invalidate()
  t.assertEqual(ids('p1').includes(h) || ids('p2').includes(h), false, 'паузирана — не се предлага никому')
  clock.advanceMs(30 * MIN)
  ok(store.resumeBannerOffer(h, ADMIN), 'resume'); service.invalidate()
  t.assertEqual(ids('p1').includes(h), false, 'след „Продължи“ за p1 интервалът още тече (30 от 60)')
  t.assertEqual(push('p1').recheckInMs, 30 * MIN, 'остават 30 минути')
  t.assertEqual(ids('p2').includes(h), true, 'за невиждал профил е допустима веднага')
  stop(h)
})

await t.check('[T7] четене/reconnect (bootstrap) не пише история и не мести интервала; „показано“ го мести', () => {
  const h = newOffer('hourly', 10)
  shown('p2', h)
  clock.advanceMs(40 * MIN)
  const before = JSON.stringify(raw.prepare('SELECT * FROM shop_banner_offer_frequency WHERE profile_id = ?').all('p2'))
  for (let i = 0; i < 6; i++) { push('p2'); ids('p2') } // 6 reconnect-а
  t.assertEqual(JSON.stringify(raw.prepare('SELECT * FROM shop_banner_offer_frequency WHERE profile_id = ?').all('p2')), before, 'историята е непроменена')
  t.assertEqual(push('p2').recheckInMs, 20 * MIN, 'интервалът пак е 20 минути до допустимост')
  clock.advanceMs(20 * MIN)
  t.assertEqual(ids('p2').includes(h), true, 'допустима след общите 60 минути')
  stop(h)
})

await t.check('[T8] съществуващите режими непроменени: веднъж за профил / дневно / при всяка сесия', () => {
  const once = newOffer('once_per_profile', 10)
  const daily = newOffer('daily', 20)
  const every = newOffer('every_session', 30)
  t.assertEqual(ids('p3').slice(0, 3), [once, daily, every], 'невиждани — по приоритет')
  for (const o of [once, daily, every]) shown('p3', o)
  t.assertEqual(ids('p3').filter((id) => [once, daily, every].includes(id)), [every], 'веднъж и дневна се скриват; всяка сесия остава допустима')
  clock.advanceMs(36 * 60 * MIN)
  t.assertEqual(ids('p3').filter((id) => [once, daily, every].includes(id)).sort(), [daily, every].sort(), 'следващ ден: дневната се връща; веднъж — никога')
  t.assertEqual(push('p3').recheckInMs, null, 'без часови — няма подсказка')
  for (const o of [once, daily, every]) stop(o)
})

await t.check('[T9] сценарий 18:00 / 18:15 / 19:00 / 20:00 с две часови оферти A и B', () => {
  clock.advanceMs(24 * 60 * MIN) // чист ден
  const a = newOffer('hourly', 10)
  const b = newOffer('hourly', 20)
  const hourlyIds = (profile: string): string[] => ids(profile).filter((id) => [a, b].includes(id))
  // 18:00 — нова сесия: показва A (първа по приоритет)
  t.assertEqual(hourlyIds('p1')[0], a, '18:00: първа е A')
  shown('p1', a)
  // 18:15 — нова сесия: не показва B
  clock.advanceMs(15 * MIN)
  t.assertEqual(hourlyIds('p1'), [], '18:15: нова сесия — нищо (B не се показва)')
  // 19:00 — показва B
  clock.advanceMs(45 * MIN)
  t.assertEqual(hourlyIds('p1')[0], b, '19:00: първа е B')
  shown('p1', b)
  // 19:30 нова сесия — нищо
  clock.advanceMs(30 * MIN)
  t.assertEqual(hourlyIds('p1'), [], '19:30: нищо')
  // 20:00 — показва A
  clock.advanceMs(30 * MIN)
  t.assertEqual(hourlyIds('p1')[0], a, '20:00: първа е A')
  stop(a); stop(b)
})

await t.check('[T10] две оферти „При всяка сесия“: редуването A → B → A е непроменено и не зависи от часовия режим', () => {
  const a = newOffer('every_session', 10)
  const b = newOffer('every_session', 20)
  const h = newOffer('hourly', 5) // активна часова оферта в системата — не бива да променя реда на двете
  shown('p2', h) // часовият прозорец е затворен за p2
  const order = (): string[] => ids('p2').filter((id) => [a, b].includes(id))
  t.assertEqual(order(), [a, b], 'нова сесия 1: A (по приоритет)')
  shown('p2', a); clock.advanceMs(1000)
  t.assertEqual(order(), [b, a], 'нова сесия 2: B')
  shown('p2', b); clock.advanceMs(1000)
  t.assertEqual(order(), [a, b], 'нова сесия 3: пак A')
  // и без часова оферта в системата — същото
  stop(h)
  shown('p2', a); clock.advanceMs(1000)
  t.assertEqual(order(), [b, a], 'без часова оферта: следващата е B')
  // часовият прозорец не влияе на допустимостта им: допустими са и вътре в него
  const h2 = newOffer('hourly', 5)
  shown('p5', h2)
  t.assertEqual(ids('p5').filter((id) => [a, b].includes(id)), [a, b], 'вътре в часовия прозорец „всяка сесия“ остават допустими')
  stop(h2); stop(a); stop(b)
})

raw.close()
store.close()
await cleanup()
t.finish()

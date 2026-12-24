/**
 * checkShopPromotionsAdminModel.ts
 *
 * „Празнични оферти“, Етап 3 — чистият модел на админ панела
 * (src/app/adminShopPromotions/shopPromotionsAdminModel.ts): превръщане на
 * формите в заявки, Europe/Sofia дати, парсване на евро, достъпни действия
 * по статус и обобщения. Без DOM и без мрежа.
 *
 * Най-важното: заявките, които панелът изпраща, трябва да са приемливи за
 * АВТОРИТЕТНАТА сървърна нормализация (normalizeRuleSetInput) и да се
 * връщат непроменени (кръгов обход форма → заявка → сървър → форма).
 */
import { normalizeRuleSetInput } from '../src/shopPromotions/shopPricing.js'
import {
  availableActions,
  buildDiscountPayload,
  buildOfferPayload,
  buildSchedule,
  centsToEuroInput,
  describeEventPayload,
  discountToForm,
  emptyDiscountForm,
  emptyOfferForm,
  eventLabel,
  filterByArchive,
  formatPeriod,
  offerToForm,
  parseEuroToCents,
  parseWholeNumber,
  summarizeRules,
  type AdminDiscount,
  type AdminOffer,
  type DiscountForm,
  type DiscountRuleSet,
  type OfferForm,
} from '../../src/app/adminShopPromotions/shopPromotionsAdminModel.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsAdminModel')

function validDiscountForm(): DiscountForm {
  const form = emptyDiscountForm()
  form.name = '  Коледа  '
  form.globalPercent = '10'
  form.categoryPercent.vip = '20'
  form.products = [
    { category: 'coins', productId: 'coins_small', mode: 'percent', percent: '30', fixedEuro: '' },
    { category: 'bundle', productId: 'b1', mode: 'fixed', percent: '', fixedEuro: '1,99' },
    { category: 'vip', productId: 'vip_30', mode: 'excluded', percent: '', fixedEuro: '' },
  ]
  return form
}

function validOfferForm(): OfferForm {
  const form = emptyOfferForm()
  form.name = 'Новогодишна'
  form.coinsAmount = '500000'
  form.vipDays = '7'
  form.priceEuro = '4.99'
  return form
}

await t.check('[1] парсване на евро: точно в центове, без плаващо смятане, строг формат', () => {
  t.assertEqual(parseEuroToCents('1.99'), 199, '1.99')
  t.assertEqual(parseEuroToCents('1,99'), 199, 'запетая')
  t.assertEqual(parseEuroToCents('2'), 200, 'цяло')
  t.assertEqual(parseEuroToCents('0.5'), 50, '0.5 → 50')
  t.assertEqual(parseEuroToCents('0.10'), 10, '0.10')
  t.assertEqual(parseEuroToCents('1.10'), 110, '1.10 (класика за плаващо смятане)')
  t.assertEqual(parseEuroToCents(' 4.99 '), 499, 'интервали по краищата')
  for (const bad of ['', '0', '0.00', '-1', '1.999', '1.', '.5', '1e3', 'abc', '1 99', '1234567', '1.2.3']) {
    t.assertEqual(parseEuroToCents(bad), null, `невалидно: "${bad}"`)
  }
  t.assertEqual(centsToEuroInput(199), '1.99', 'обратно 199')
  t.assertEqual(centsToEuroInput(5), '0.05', 'обратно 5')
  t.assertEqual(parseEuroToCents(centsToEuroInput(123456)), 123456, 'кръгов обход')
})

await t.check('[2] цели числа: само цифри, без знак и десетични', () => {
  t.assertEqual(parseWholeNumber('42'), 42, '42')
  t.assertEqual(parseWholeNumber(' 7 '), 7, 'интервали')
  for (const bad of ['', '-1', '1.5', '1e3', 'x', '1 000', '99999999999999999']) {
    t.assertEqual(parseWholeNumber(bad), null, `невалидно: "${bad}"`)
  }
})

await t.check('[3] график: Europe/Sofia → UTC (зима +2, лято +3), празно = без ограничение, край след начало', () => {
  const winter = buildSchedule('2026-12-24T10:00', '2027-01-02T23:59')
  t.assert(winter.ok, 'зима валидна')
  if (winter.ok) {
    t.assertEqual(winter.startsAt, '2026-12-24T08:00:00.000Z', 'зима: 10:00 София = 08:00Z')
    t.assertEqual(winter.endsAt, '2027-01-02T21:59:00.000Z', 'зима край')
  }
  const summer = buildSchedule('2027-07-01T10:00', '')
  t.assert(summer.ok, 'лято валидна')
  if (summer.ok) {
    t.assertEqual(summer.startsAt, '2027-07-01T07:00:00.000Z', 'лято: 10:00 София = 07:00Z')
    t.assertEqual(summer.endsAt, null, 'празен край')
  }
  const none = buildSchedule('', '')
  t.assertEqual(none.ok && [none.startsAt, none.endsAt], [null, null], 'без ограничение')
  t.assert(!buildSchedule('2026-12-24T10:00', '2026-12-24T10:00').ok, 'край = начало е отказ')
  t.assert(!buildSchedule('2026-12-24T10:00', '2026-12-23T10:00').ok, 'край преди начало е отказ')
  t.assert(!buildSchedule('невалидно', '').ok, 'невалидно начало')
})

await t.check('[4] кампания: валидна форма → заявка; сървърната нормализация я приема и я връща непроменена', () => {
  const built = buildDiscountPayload(validDiscountForm())
  t.assert(built.ok, 'форма валидна')
  if (!built.ok) return
  t.assertEqual(built.payload.name, 'Коледа', 'името е подрязано')
  t.assertEqual(built.payload.rules.globalPercent, 10, 'общ процент')
  t.assertEqual(built.payload.rules.categoryPercent, { vip: 20 }, 'само попълнените категории')
  t.assertEqual(built.payload.rules.products.length, 3, 'три правила')
  const server = normalizeRuleSetInput(JSON.parse(JSON.stringify(built.payload.rules)))
  t.assert(server.ok, 'сървърът приема правилата')
  if (server.ok) t.assertEqual(server.value, built.payload.rules, 'сървърът връща същите правила (канонична форма)')
})

await t.check('[5] кампания: кръгов обход форма → заявка → форма запазва всичко', () => {
  const built = buildDiscountPayload(validDiscountForm())
  if (!built.ok) throw new Error('очаквах валидна форма')
  const snapshot = {
    campaignId: 'c1', name: built.payload.name, status: 'draft', startsAt: built.payload.startsAt, endsAt: built.payload.endsAt,
    imageId: null, imageUrl: null, startedAt: null, finishedAt: null, archivedAt: null, duplicatedFromId: null,
    createdAt: '', updatedAt: '', rules: built.payload.rules, stats: { purchasesCount: 0, revenueCents: 0 },
  } as AdminDiscount
  const again = buildDiscountPayload(discountToForm(snapshot))
  t.assert(again.ok, 'обратната форма е валидна')
  if (again.ok) t.assertEqual(again.payload, built.payload, 'идентична заявка след кръговия обход')
})

await t.check('[6] кампания: невалиден вход се отказва с ясно съобщение (без изпращане)', () => {
  const cases: Array<[string, (f: DiscountForm) => void]> = [
    ['празно име', (f) => { f.name = '   ' }],
    ['твърде дълго име', (f) => { f.name = 'x'.repeat(121) }],
    ['процент 0', (f) => { f.globalPercent = '0' }],
    ['процент 91', (f) => { f.globalPercent = '91' }],
    ['процент 5.5', (f) => { f.globalPercent = '5.5' }],
    ['процент abc', (f) => { f.categoryPercent.coins = 'abc' }],
    ['процент -5', (f) => { f.categoryPercent.bundle = '-5' }],
    ['продукт без процент', (f) => { f.products[0]!.percent = '' }],
    ['продукт с лоша ръчна цена', (f) => { f.products[1]!.fixedEuro = '1.999' }],
    ['продукт без ръчна цена', (f) => { f.products[1]!.fixedEuro = '' }],
    ['дублирано правило', (f) => { f.products.push({ ...f.products[0]! }) }],
    ['край преди начало', (f) => { f.startsAtLocal = '2026-12-24T10:00'; f.endsAtLocal = '2026-12-23T10:00' }],
  ]
  for (const [label, mutate] of cases) {
    const form = validDiscountForm()
    mutate(form)
    const built = buildDiscountPayload(form)
    t.assert(!built.ok && built.message.length > 0, `${label} → отказ със съобщение`)
  }
})

await t.check('[7] режимът „изключи“ не носи процент/цена и сървърът го приема', () => {
  const form = emptyDiscountForm()
  form.name = 'X'
  form.products = [{ category: 'vip', productId: 'vip_30', mode: 'excluded', percent: '99', fixedEuro: 'боклук' }]
  form.globalPercent = '10'
  const built = buildDiscountPayload(form)
  t.assert(built.ok, 'валидна — стойностите при „изключен“ се игнорират')
  if (!built.ok) return
  t.assertEqual(built.payload.rules.products[0], { category: 'vip', productId: 'vip_30', percent: null, fixedPriceCents: null, excluded: true }, 'изключен без процент/цена')
  t.assert(normalizeRuleSetInput(built.payload.rules).ok, 'сървърът го приема')
})

await t.check('[8] оферта: валидна форма → заявка (центове, числа, график)', () => {
  const form = validOfferForm()
  form.startsAtLocal = '2026-12-24T10:00'
  const built = buildOfferPayload(form)
  t.assert(built.ok, 'валидна')
  if (!built.ok) return
  t.assertEqual(built.payload, {
    name: 'Новогодишна', coinsAmount: 500000, vipDays: 7, priceCents: 499, priority: 100, frequency: 'daily',
    startsAt: '2026-12-24T08:00:00.000Z', endsAt: null,
  }, 'точна заявка')
  const only = validOfferForm(); only.vipDays = ''
  const onlyCoins = buildOfferPayload(only)
  t.assertEqual(onlyCoins.ok && [onlyCoins.payload.coinsAmount, onlyCoins.payload.vipDays], [500000, 0], 'празни VIP дни = 0')
})

await t.check('[9] оферта: невалиден вход се отказва', () => {
  const cases: Array<[string, (f: OfferForm) => void]> = [
    ['празно име', (f) => { f.name = '' }],
    ['без съдържание', (f) => { f.coinsAmount = ''; f.vipDays = '0' }],
    ['отрицателни жълтици', (f) => { f.coinsAmount = '-5' }],
    ['десетични жълтици', (f) => { f.coinsAmount = '10.5' }],
    ['VIP дни над 3650', (f) => { f.vipDays = '3651' }],
    ['липсва цена', (f) => { f.priceEuro = '' }],
    ['цена 0', (f) => { f.priceEuro = '0' }],
    ['цена под 0.50', (f) => { f.priceEuro = '0.49' }],
    ['цена с 3 знака', (f) => { f.priceEuro = '1.234' }],
    ['приоритет 0', (f) => { f.priority = '0' }],
    ['приоритет 1001', (f) => { f.priority = '1001' }],
    ['приоритет текст', (f) => { f.priority = 'първи' }],
    ['край преди начало', (f) => { f.startsAtLocal = '2026-12-24T10:00'; f.endsAtLocal = '2026-12-24T09:00' }],
  ]
  for (const [label, mutate] of cases) {
    const form = validOfferForm()
    mutate(form)
    const built = buildOfferPayload(form)
    t.assert(!built.ok && built.message.length > 0, `${label} → отказ със съобщение`)
  }
  const boundary = validOfferForm(); boundary.priceEuro = '0.50'
  t.assert(buildOfferPayload(boundary).ok, 'цена 0.50 е допустима')
})

await t.check('[10] оферта: кръгов обход форма → снимка → форма', () => {
  const built = buildOfferPayload(validOfferForm())
  if (!built.ok) throw new Error('очаквах валидна форма')
  const offer = {
    offerId: 'o1', ...built.payload, status: 'draft', currency: 'EUR', imageId: null, imageUrl: null, startedAt: null,
    finishedAt: null, archivedAt: null, duplicatedFromId: null, createdAt: '', updatedAt: '', stats: { purchasesCount: 0, revenueCents: 0 },
  } as AdminOffer
  const again = buildOfferPayload(offerToForm(offer))
  t.assert(again.ok, 'обратната форма е валидна')
  if (again.ok) t.assertEqual(again.payload, built.payload, 'идентична заявка')
})

await t.check('[11] достъпни действия по статус (флагът включен)', () => {
  const act = (status: Parameters<typeof availableActions>[0]['status'], startedAt: string | null = null, archivedAt: string | null = null) =>
    availableActions({ status, startedAt, archivedAt }, true)
  t.assertEqual(act('draft'), ['edit', 'image', 'activate', 'preview', 'duplicate', 'delete'], 'чернова')
  t.assertEqual(act('scheduled'), ['unschedule', 'preview', 'duplicate'], 'насрочена')
  t.assertEqual(act('active', '2027-01-01T00:00:00.000Z'), ['stop', 'duplicate'], 'активна: само спиране и дублиране')
  t.assertEqual(act('finished', '2027-01-01T00:00:00.000Z'), ['duplicate', 'archive'], 'приключила')
  t.assertEqual(act('stopped', '2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z'), ['duplicate', 'unarchive'], 'прекратена, архивирана')
  t.assert(!act('active').includes('edit') && !act('active').includes('delete') && !act('active').includes('activate'), 'активната не се редактира/изтрива/активира')
  t.assert(!act('finished').includes('stop') && !act('stopped').includes('activate'), 'приключилата не се прекратява/активира')
})

await t.check('[12] изключен флаг: само спиране и връщане в чернова (нищо друго)', () => {
  const act = (status: Parameters<typeof availableActions>[0]['status'], startedAt: string | null = null) =>
    availableActions({ status, startedAt, archivedAt: null }, false)
  t.assertEqual(act('active', '2027-01-01T00:00:00.000Z'), ['stop'], 'активна → само спиране')
  t.assertEqual(act('scheduled'), ['unschedule'], 'насрочена → само връщане')
  t.assertEqual(act('draft'), [], 'чернова → нищо')
  t.assertEqual(act('finished', '2027-01-01T00:00:00.000Z'), [], 'приключила → нищо')
})

await t.check('[13] насрочена, която вече е била активна, не се връща в чернова (огледало на сървъра)', () => {
  t.assert(!availableActions({ status: 'scheduled', startedAt: '2027-01-01T00:00:00.000Z', archivedAt: null }, true).includes('unschedule'), 'без unschedule при startedAt')
})

await t.check('[14] обобщения: правила, период, събития, архив', () => {
  const rules: DiscountRuleSet = {
    globalPercent: 10, categoryPercent: { vip: 20 },
    products: [
      { category: 'coins', productId: 'a', percent: 30, fixedPriceCents: null, excluded: false },
      { category: 'coins', productId: 'b', percent: null, fixedPriceCents: 199, excluded: false },
      { category: 'vip', productId: 'c', percent: null, fixedPriceCents: null, excluded: true },
    ],
  }
  t.assertEqual(summarizeRules(rules), 'общо −10% · VIP −20% · 1 прод. с процент · 1 с ръчна цена · 1 изключени', 'обобщение')
  t.assertEqual(summarizeRules({ globalPercent: null, categoryPercent: {}, products: [] }), 'Няма правила', 'без правила')
  const fmt = (iso: string) => `[${iso}]`
  t.assertEqual(formatPeriod(null, null, fmt), 'Без ограничение във времето', 'без ограничение')
  t.assertEqual(formatPeriod('A', null, fmt), '[A] → без край', 'без край')
  t.assertEqual(formatPeriod(null, 'B', fmt), 'веднага → [B]', 'без начало')
  t.assertEqual(eventLabel('auto_started'), 'Стартирала автоматично', 'етикет')
  t.assertEqual(eventLabel('нещо_ново'), 'нещо_ново', 'непознато събитие се показва както е')
  t.assertEqual(describeEventPayload('activated', { mode: 'immediate', discountedProducts: 3 }), 'веднага, намалени продукти: 3', 'активиране')
  t.assertEqual(describeEventPayload('created', { name: 'X' }), '„X“', 'име')
  t.assertEqual(describeEventPayload('stopped', null), '', 'без payload')
  const items = [{ archivedAt: null, n: 1 }, { archivedAt: 'x', n: 2 }]
  t.assertEqual(filterByArchive(items, false).map((i) => i.n), [1], 'без архив')
  t.assertEqual(filterByArchive(items, true).map((i) => i.n), [2], 'само архив')
})

await t.check('[15] „Редактирай“ (само честота): активна/паузирана/насрочена банер оферта; не за прекратена/чернова/кампания/изключен флаг', () => {
  const offer = (status: Parameters<typeof availableActions>[0]['status'], pausedAt: string | null = null, startedAt: string | null = '2027-01-01T00:00:00.000Z') =>
    availableActions({ status, startedAt, archivedAt: null, offerPause: { pausedAt, endsAt: null, nowMs: Date.parse('2027-02-01T00:00:00.000Z') } }, true)
  t.assertEqual(offer('active'), ['pause', 'edit_frequency', 'stop', 'duplicate'], 'активна: Пауза, Редактирай, Прекрати')
  t.assertEqual(offer('active', '2027-01-15T00:00:00.000Z'), ['resume', 'edit_frequency', 'stop', 'duplicate'], 'паузирана: Продължи, Редактирай')
  t.assertEqual(offer('scheduled', null, null), ['edit_frequency', 'unschedule', 'preview', 'duplicate'], 'насрочена: Редактирай, Върни в чернова')
  t.assert(!offer('stopped').includes('edit_frequency') && !offer('finished').includes('edit_frequency'), 'прекратена/приключила: няма')
  t.assert(!offer('draft', null, null).includes('edit_frequency') && offer('draft', null, null).includes('edit'), 'чернова: само пълният редактор')
  t.assert(!availableActions({ status: 'active', startedAt: '2027-01-01T00:00:00.000Z', archivedAt: null }, true).includes('edit_frequency'), 'кампания (без offerPause): няма')
  t.assert(!availableActions({ status: 'active', startedAt: '2027-01-01T00:00:00.000Z', archivedAt: null, offerPause: { pausedAt: null, endsAt: null, nowMs: 0 } }, false).includes('edit_frequency'), 'изключен флаг: няма')
  t.assertEqual(eventLabel('frequency_changed'), 'Променена честота', 'етикет в журнала')
  t.assertEqual(describeEventPayload('frequency_changed', { from: 'every_session', to: 'hourly' }), 'При всяка сесия → На всеки час', 'стара → нова')
  t.assertEqual(describeEventPayload('frequency_changed', { from: 'x', to: 'daily' }), 'x → Веднъж дневно (по София)', 'непозната стара стойност не чупи')
})

await t.finish()

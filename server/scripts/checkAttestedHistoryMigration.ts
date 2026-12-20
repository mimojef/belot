/**
 * checkAttestedHistoryMigration.ts
 *
 * Миграция 20261221_002 + корекцията на двигателя (Черен петък като временен бонус; атестация):
 *   * 001 е непроменена (SHA-256); 002 е възпроизводима от генератора и е последна по име;
 *   * вмъква 10 реда за бонуса на жълтиците (реални дати) и 3 атестации за VIP (в отделна
 *     таблица, НЕ в историята; без ред с дата 20.06); защита по текущо състояние; идемпотентна;
 *     атестациите са неизменяеми;
 *   * изключението за бонуса е СТРОГО ограничено до историческото доказателство, а атестацията — до
 *     съвпадение с първия записан ред; бъдещи промени на цена/съдържание остават блокиращи;
 *   * РЕАЛНА кампания с 30% намаление за всичките 21 продукта: потвърдена сравнителна цена,
 *     зачертана номинална цена и процент.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createShopPromotionService } from '../src/shopPromotions/shopPromotionService.js'
import { createShopPromotionStore } from '../src/shopPromotions/shopPromotionStore.js'
import type { ShopCatalogProduct } from '../src/shopPromotions/shopPricing.js'
import { createClock, createTempDatabase, createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkAttestedHistoryMigration')

const serverRoot = process.cwd()
const repoRoot = resolve(serverRoot, '..')
const M1 = '20261221_001_seed_proven_price_history.sql'
const M2 = '20261221_002_seed_attested_price_history.sql'
const M1_SHA256 = '1119820af3766e67b78fecac03fbf83fa05c84ff8309d7af18ec8a9a00a7a113' // файлът, приложен в production
const EVIDENCE = join(repoRoot, 'docs', 'shop-price-history-evidence', 'proven-history-2026-12-20.json')
const GENERATOR = join(repoRoot, 'scripts', 'shop-price-evidence', 'generate-attested-history-migration.mjs')
const sql1 = readFileSync(join(serverRoot, 'database', 'migrations', M1), 'utf8')
const sql2 = readFileSync(join(serverRoot, 'database', 'migrations', M2), 'utf8')

type P = { key: string; level: string; title: string; current: { priceCents: number; coins: number; vipDays: number; currency: string; updatedAt: string }; segments: Array<{ writtenAt: string; coins: number; priceCents: number }> }
const evidence = JSON.parse(readFileSync(EVIDENCE, 'utf8')) as { products: P[] }
const all = evidence.products
const coins = all.filter((p) => p.key.startsWith('coins/'))
const bundles = all.filter((p) => p.key.startsWith('bundle/'))
const vips = all.filter((p) => p.key.startsWith('vip/'))
const idOf = (p: P): string => p.key.slice(p.key.indexOf('/') + 1)
const ts = (iso: string): string => iso.slice(0, 19).replace('T', ' ')

await t.check('001 е БАЙТ ЗА БАЙТ непроменена (приложена в production); 002 е последна и възпроизводима от генератора', () => {
  t.assertEqual(createHash('sha256').update(readFileSync(join(serverRoot, 'database', 'migrations', M1))).digest('hex'), M1_SHA256, 'SHA-256 на 001')
  const names = readdirSync(join(serverRoot, 'database', 'migrations')).filter((n) => n.endsWith('.sql')).sort((a, b) => a.localeCompare(b, 'en'))
  t.assertEqual(names.at(-1), M2, '002 е последна по име')
  t.assert(names.indexOf(M1) === names.length - 2, '001 е непосредствено преди нея')
  const dir = mkdtempSync(join(tmpdir(), 'attested-gen-'))
  try {
    const out = join(dir, 'm.sql')
    execFileSync(process.execPath, [GENERATOR, `--evidence=${EVIDENCE}`, `--out=${out}`], { stdio: 'ignore' })
    t.assert(readFileSync(out, 'utf8') === sql2, 'генерираният файл се различава от миграцията в репото')
  } finally { rmSync(dir, { recursive: true, force: true }) }
  const executable = sql2.replace(/^--.*$/gm, '').replace(/'(?:[^']|'')*'/g, "''")
  t.assert(!/\bUPDATE\s+(coin_packages|shop_bundle_packages|admin_settings|shop_price_history)\b|\bDELETE\s+FROM\s+(coin_packages|shop_bundle_packages|admin_settings|shop_price_history)\b|\bDROP\b|\bALTER\b/i.test(executable), 'не пипа каталога, цените и вече записаната история')
  t.assertEqual((sql2.match(/^INSERT INTO shop_price_history/gm) ?? []).length, 10, '10 реда за бонуса')
  t.assertEqual((sql2.match(/^INSERT INTO shop_price_attestations/gm) ?? []).length, 3, '3 атестации (VIP)')
})

await t.check('чиста/чужда база: 002 се приема от реалния runner без редове и без грешки', async () => {
  const { databaseFilePath, cleanup } = await createTempDatabase()
  try {
    const db = new DatabaseSync(databaseFilePath)
    t.assert(db.prepare('SELECT 1 FROM server_migrations WHERE filename = ?').get(M2) !== undefined, 'приложена')
    t.assertEqual((db.prepare('SELECT COUNT(*) AS c FROM shop_price_attestations').get() as { c: number }).c, 0, 'без атестации на чужда база')
    t.assertEqual(db.prepare('PRAGMA foreign_key_check').all().length, 0, 'foreign_key_check')
    db.close()
  } finally { await cleanup() }
})

// ─── База, пресъздаваща production след 001 ───────────────────────────────────────────────────
const { databaseFilePath, cleanup } = await createTempDatabase()
const db = new DatabaseSync(databaseFilePath)
db.exec('PRAGMA foreign_keys = ON;')
const T0 = '2026-12-20T18:00:00.000Z'
const clock = createClock('2026-12-21T12:00:00.000Z')
const store = await createShopPromotionStore(databaseFilePath, { getCatalog: () => catalog(), now: clock.now })

function catalog(): ShopCatalogProduct[] {
  const out: ShopCatalogProduct[] = []
  for (const r of db.prepare(`SELECT package_id, title, price_cents, currency, yellow_coins_amount FROM coin_packages WHERE status = 'active'`).all() as any[]) out.push({ category: 'coins', productId: r.package_id, title: r.title, regularPriceCents: r.price_cents, currency: r.currency, coinsAmount: r.yellow_coins_amount, vipDays: 0 })
  for (const r of db.prepare(`SELECT package_id, title, price_cents, currency, yellow_coins_amount, vip_days FROM shop_bundle_packages WHERE status = 'active'`).all() as any[]) out.push({ category: 'bundle', productId: r.package_id, title: r.title, regularPriceCents: r.price_cents, currency: r.currency, coinsAmount: r.yellow_coins_amount, vipDays: r.vip_days })
  for (const v of vips) out.push({ category: 'vip', productId: idOf(v), title: v.title, regularPriceCents: v.current.priceCents, currency: 'EUR', coinsAmount: 0, vipDays: v.current.vipDays })
  return out
}

function freshProductionState(): void {
  db.exec('DELETE FROM shop_price_history; DELETE FROM coin_packages; DELETE FROM shop_bundle_packages; DROP TRIGGER IF EXISTS trg_shop_price_attestations_immutable_delete;')
  db.exec('DELETE FROM shop_price_attestations')
  let order = 0
  for (const p of [...coins, ...bundles]) {
    order += 1
    if (p.key.startsWith('coins/')) db.prepare(`INSERT INTO coin_packages (package_id, package_key, title, yellow_coins_amount, price_cents, currency, status, sort_order, updated_at) VALUES (?,?,?,?,?,?, 'active', ?, ?)`).run(idOf(p), idOf(p), p.title, p.current.coins, p.current.priceCents, p.current.currency, order, ts(p.current.updatedAt))
    else db.prepare(`INSERT INTO shop_bundle_packages (package_id, package_key, title, yellow_coins_amount, vip_days, price_cents, currency, status, sort_order, updated_at) VALUES (?,?,?,?,?,?,?, 'active', ?, ?)`).run(idOf(p), idOf(p), p.title, p.current.coins, p.current.vipDays, p.current.priceCents, p.current.currency, order, ts(p.current.updatedAt))
  }
  for (const v of vips) db.prepare(`UPDATE admin_settings SET setting_value = ?, updated_at = ? WHERE setting_key = ?`).run(String(v.current.priceCents), ts(v.current.updatedAt), `vip_price_${idOf(v).slice(4)}_days_cents`)
  db.exec('DELETE FROM shop_price_history')
  for (const p of all) {
    db.prepare(`INSERT INTO shop_price_history (category, product_id, event_kind, regular_price_cents, sale_price_cents, currency, content_json, is_available, promotion_id, recorded_at) VALUES (?, ?, 'baseline', ?, NULL, ?, ?, 1, NULL, ?)`)
      .run(p.key.split('/')[0], idOf(p), p.current.priceCents, p.current.currency, JSON.stringify({ title: p.title, coins: p.current.coins, vipDays: p.current.vipDays }), T0)
  }
  db.exec(sql1)
}
// Тригерът за неизменяемост се създава от 002; при „чисто състояние“ го връщаме чрез повторно изпълнение на 002.
function applyProductionPath(): void { freshProductionState(); db.exec(sql2) }

const confirmedCount = (asOf: string) => {
  const result = { coins: 0, bundle: 0, vip: 0 }
  const reasons = new Set<string>()
  for (const p of all) {
    const category = p.key.split('/')[0] as 'coins' | 'bundle' | 'vip'
    const r = store.computeReferencePrice(category, idOf(p), asOf)
    if (r.confirmed) result[category] += 1
    else reasons.add(`${category}:${r.reason}`)
  }
  return { ...result, reasons: [...reasons].sort() }
}

await t.check('преди 002 (само 001): за старт днес жълтиците и VIP НЕ са потвърдени — комбинираните са', () => {
  freshProductionState()
  const r = confirmedCount('2026-12-21T12:00:00.000Z')
  t.assertEqual([r.coins, r.bundle, r.vip], [0, 8, 0], 'жълтици 0/10, комбинирани 8/8, VIP 0/3')
})

await t.check('002 върху production-подобно състояние: 10 реда за бонуса с РЕАЛНИ дати + 3 атестации; идемпотентна', () => {
  applyProductionPath()
  const bonus = db.prepare(`SELECT product_id, regular_price_cents, content_json, recorded_at FROM shop_price_history WHERE content_json LIKE '%owner-attested-black-friday-2026%' ORDER BY product_id`).all() as any[]
  t.assertEqual(bonus.length, 10, '10 реда')
  for (const p of coins) {
    const row = bonus.find((r) => r.product_id === idOf(p))!
    t.assertEqual([row.regular_price_cents, row.recorded_at], [p.segments[0]!.priceCents, p.segments[0]!.writtenAt.replace(/\.\d+Z$/, '.000Z')], `${p.key}: реална цена и момент на бонуса`)
    t.assertEqual(JSON.parse(row.content_json).coins, p.segments[0]!.coins, `${p.key}: бонус количество`)
  }
  const attestations = db.prepare('SELECT product_id, attested_since, attested_at, regular_price_cents, vip_days FROM shop_price_attestations ORDER BY product_id').all() as any[]
  t.assertEqual(attestations.length, 3, '3 атестации')
  t.assertEqual(attestations.map((a) => a.product_id), ['vip_180', 'vip_30', 'vip_365'], 'само VIP')
  t.assertEqual((db.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE recorded_at LIKE '2026-06-%'`).get() as { c: number }).c, 0, 'в историята НЯМА ред с дата 20.06 (атестацията не е запис)')
  t.assertEqual((db.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE category = 'vip' AND event_kind = 'regular_change'`).get() as { c: number }).c, 0, 'няма измислени записи за промяна на VIP цена')
  const before = (db.prepare('SELECT (SELECT COUNT(*) FROM shop_price_history) + (SELECT COUNT(*) FROM shop_price_attestations) AS c').get() as { c: number }).c
  db.exec(sql2)
  t.assertEqual((db.prepare('SELECT (SELECT COUNT(*) FROM shop_price_history) + (SELECT COUNT(*) FROM shop_price_attestations) AS c').get() as { c: number }).c, before, 'повторно изпълнение — без нови редове')
})

await t.check('атестациите са неизменяеми (UPDATE и DELETE се отхвърлят)', () => {
  for (const sql of [`UPDATE shop_price_attestations SET regular_price_cents = 1`, `DELETE FROM shop_price_attestations`]) {
    try { db.exec(sql); throw new Error('очакваше се отказ') } catch (error) { t.assert(String(error instanceof Error ? error.message : error).includes('immutable'), `${sql} е отхвърлен`) }
  }
})

await t.check('ЗАЩИТА по текущо състояние: променена цена / updated_at / съдържание → нищо за този продукт', () => {
  freshProductionState()
  db.prepare(`UPDATE coin_packages SET price_cents = price_cents + 1 WHERE package_id = ?`).run(idOf(coins[0]!))
  db.prepare(`UPDATE coin_packages SET updated_at = '2026-12-21 08:00:00' WHERE package_id = ?`).run(idOf(coins[1]!))
  db.prepare(`UPDATE admin_settings SET updated_at = '2026-12-21 08:00:00' WHERE setting_key = 'vip_price_30_days_cents'`).run()
  db.prepare(`UPDATE admin_settings SET setting_value = '700' WHERE setting_key = 'vip_price_180_days_cents'`).run()
  db.exec(`DELETE FROM shop_price_history WHERE event_kind = 'regular_change' AND content_json NOT LIKE '%pikabg-db-archive-proof%'`)
  db.exec(sql2)
  const bonusIds = new Set((db.prepare(`SELECT product_id FROM shop_price_history WHERE content_json LIKE '%owner-attested-black-friday-2026%'`).all() as any[]).map((r) => r.product_id))
  t.assert(!bonusIds.has(idOf(coins[0]!)) && !bonusIds.has(idOf(coins[1]!)), 'пропуснати: променена цена и пипнат updated_at')
  t.assertEqual(bonusIds.size, 8, 'останалите 8 са въведени')
  const att = (db.prepare(`SELECT product_id FROM shop_price_attestations ORDER BY product_id`).all() as any[]).map((r) => r.product_id)
  t.assertEqual(att, ['vip_365'], 'VIP: само непроменената (пропуснати: пипнат updated_at и променена цена)')
})

// ─── Двигател: СТРОГИ граници на изключението и атестацията ─────────────────────────────────────
function rowFor(id: string, at: string, coinsAmount: number, price: number, marker?: unknown, kind = 'regular_change'): void {
  db.prepare(`INSERT INTO shop_price_history (category, product_id, event_kind, regular_price_cents, sale_price_cents, currency, content_json, is_available, promotion_id, recorded_at) VALUES ('coins', ?, ?, ?, NULL, 'EUR', ?, 1, NULL, ?)`)
    .run(id, kind, price, JSON.stringify({ title: id, coins: coinsAmount, vipDays: 0, ...(marker === undefined ? {} : { temporaryBonus: marker }) }), at)
}
const ASOF = '2026-12-21T12:00:00.000Z' // прозорец от 2026-11-21T12:00Z
const BONUS = { id: 'owner-attested-black-friday-2026' }
const check1 = (id: string) => store.computeReferencePrice('coins', id, ASOF)

await t.check('изключението за бонуса: само за точния идентификатор, период, цена и посока — всичко друго остава блокиращо', () => {
  // положителен: маркиран бонус 20.11 → край 23.11 със същата цена, жълтиците само намаляват
  rowFor('x-ok', '2026-11-20T08:00:00.000Z', 1500, 100, BONUS); rowFor('x-ok', '2026-11-23T10:00:00.000Z', 1000, 100)
  t.assertEqual([check1('x-ok').confirmed, check1('x-ok').reason], [true, null], 'историческият бонус → потвърдена')
  // без маркер
  rowFor('x-nomark', '2026-11-20T08:00:00.000Z', 1500, 100); rowFor('x-nomark', '2026-11-23T10:00:00.000Z', 1000, 100)
  t.assertEqual(check1('x-nomark').reason, 'content_changed', 'без маркер → блокира')
  // друг идентификатор
  rowFor('x-otherid', '2026-11-20T08:00:00.000Z', 1500, 100, { id: 'some-other-bonus' }); rowFor('x-otherid', '2026-11-23T10:00:00.000Z', 1000, 100)
  t.assertEqual(check1('x-otherid').reason, 'content_changed', 'друг бонус → блокира (нов бонус изисква промяна на кода)')
  // маркер като булева стойност
  rowFor('x-bool', '2026-11-20T08:00:00.000Z', 1500, 100, true); rowFor('x-bool', '2026-11-23T10:00:00.000Z', 1000, 100)
  t.assertEqual(check1('x-bool').reason, 'content_changed', 'общ маркер true → блокира')
  // цената се е сменила при края на бонуса
  rowFor('x-price', '2026-11-20T08:00:00.000Z', 1500, 100, BONUS); rowFor('x-price', '2026-11-23T10:00:00.000Z', 1000, 120)
  t.assertEqual(check1('x-price').reason, 'content_changed', 'промяна на цената заедно с бонуса → блокира')
  // увеличение на количеството (старт на бонус / „край“ с повече жълтици)
  rowFor('x-up', '2026-11-20T08:00:00.000Z', 1000, 100, BONUS); rowFor('x-up', '2026-11-23T10:00:00.000Z', 1500, 100)
  t.assertEqual(check1('x-up').reason, 'content_changed', 'увеличение на количеството → блокира')
  // старт на бонус вътре в прозореца (нормално → маркиран бонус)
  rowFor('x-start', '2026-11-10T08:00:00.000Z', 1000, 100); rowFor('x-start', '2026-11-25T08:00:00.000Z', 1500, 100, BONUS)
  t.assertEqual(check1('x-start').reason, 'content_changed', 'началото на бонус вътре в прозореца → блокира')
  // извън историческия период
  rowFor('x-late', '2026-11-10T08:00:00.000Z', 1500, 100); rowFor('x-late', '2026-12-02T08:00:00.000Z', 1500, 100, BONUS); rowFor('x-late', '2026-12-05T08:00:00.000Z', 1000, 100)
  t.assertEqual(check1('x-late').reason, 'content_changed', 'бонус извън 11.2026 → блокира')
  // бъдеща обикновена редакция след бонуса
  rowFor('x-future', '2026-11-20T08:00:00.000Z', 1500, 100, BONUS); rowFor('x-future', '2026-11-23T10:00:00.000Z', 1000, 100); rowFor('x-future', '2026-12-10T10:00:00.000Z', 900, 100)
  t.assertEqual(check1('x-future').reason, 'content_changed', 'бъдеща редакция на количество → блокира')
  // бъдеща промяна на цената остава в изчислението (най-ниска за 30 дни)
  rowFor('x-lower', '2026-11-20T08:00:00.000Z', 1500, 100, BONUS); rowFor('x-lower', '2026-11-23T10:00:00.000Z', 1000, 100); rowFor('x-lower', '2026-12-10T10:00:00.000Z', 1000, 80)
  t.assertEqual([check1('x-lower').confirmed, check1('x-lower').referencePriceCents], [true, 80], 'по-ниска бъдеща цена → сравнителната е 80 (правилото за най-ниска цена е запазено)')
})

await t.check('атестацията: само начално състояние при липса на запис ≤ прозореца, съвпадаща с първия ред; не е запис', () => {
  applyProductionPath()
  const vip30 = () => store.computeReferencePrice('vip', 'vip_30', ASOF)
  t.assertEqual([vip30().confirmed, vip30().referencePriceCents, vip30().coverage], [true, 769, 'full'], 'VIP е потвърдена с атестацията')
  t.assertEqual(store.computeReferencePrice('vip', 'vip_30', '2026-07-10T00:00:00.000Z').confirmed, false, 'атестираната дата е СЛЕД началото на прозореца → не се ползва')
  const baselinePrice = (db.prepare(`SELECT regular_price_cents FROM shop_price_history WHERE category = 'vip' AND product_id = 'vip_30' AND event_kind = 'baseline'`).get() as { regular_price_cents: number }).regular_price_cents
  db.prepare(`UPDATE shop_price_history SET regular_price_cents = ? WHERE category = 'vip' AND product_id = 'vip_30' AND event_kind = 'baseline'`).run(baselinePrice + 100)
  t.assertEqual([vip30().confirmed, vip30().reason], [false, 'partial_history'], 'първият запис се различава от атестираното → не се ползва')
  db.prepare(`UPDATE shop_price_history SET regular_price_cents = ? WHERE category = 'vip' AND product_id = 'vip_30' AND event_kind = 'baseline'`).run(baselinePrice)
  db.prepare(`UPDATE shop_price_history SET content_json = ? WHERE category = 'vip' AND product_id = 'vip_30' AND event_kind = 'baseline'`).run(JSON.stringify({ title: 'x', coins: 0, vipDays: 31 }))
  t.assertEqual(vip30().confirmed, false, 'различно съдържание на първия ред → не се ползва')
  // продукт без атестация не получава нищо от нея
  t.assertEqual(store.computeReferencePrice('coins', 'няма-такъв', ASOF).confirmed, false, 'без история и без атестация → няма')
})

// ─── Реалната кампания: 30% намаление за всичките 21 продукта ──────────────────────────────────────
for (const startIso of ['2026-12-20T20:00:00.000Z', '2026-12-21T12:00:00.000Z', '2026-12-23T22:00:00.000Z']) {
  await t.check(`РЕАЛНА кампания −30% (старт ${startIso}): и 21-те продукта със зачертана номинална цена и процент`, () => {
    applyProductionPath()
    clock.set(startIso)
    const campaign = store.createDiscountCampaign({ name: 'Коледна кампания −30%', rules: { globalPercent: 30 } }, { type: 'system' })
    if (!campaign.ok) throw new Error(`create: ${campaign.message}`)
    const activated = store.activateDiscountCampaign(campaign.value.campaignId, { type: 'system' })
    if (!activated.ok) throw new Error(`activate: ${activated.reason} ${activated.message}`)
    const service = createShopPromotionService({ store, getCatalog: catalog, isEnabled: () => true, now: clock.now, hasActiveGameCommitment: () => false, setTimer: () => null, clearTimer: () => {} })
    const view = service.getDiscountView({ profileId: null, isAdmin: false })!
    t.assertEqual(view.items.length, 21, '21 продукта в кампанията')
    const percents = new Set<number | null>()
    for (const item of view.items) {
      const sale = Math.floor((item.regularPriceCents * 70 + 50) / 100)
      t.assertEqual(item.salePriceCents, sale, `${item.category}/${item.productId}: таксува се −30% (${sale})`)
      t.assert(item.comparison !== null, `${item.category}/${item.productId}: ЛИПСВА сравнителна цена`)
      t.assertEqual(item.comparison!.referencePriceCents, item.regularPriceCents, `${item.category}/${item.productId}: зачертава се номиналната цена`)
      percents.add(item.comparison!.percent)
    }
    t.assert([...percents].every((p) => p === 29 || p === 30), `процентите са 29–30: ${[...percents].join(',')}`)
    console.log(`        ${startIso}: 21/21 със сравнение; проценти: ${[...percents].sort().join(', ')}; цени: Мини ${view.items.find((i) => i.productId === 'coin-package-mini')!.salePriceCents / 100} €, VIP 30 ${view.items.find((i) => i.productId === 'vip_30')!.salePriceCents / 100} €`)
    store.stopDiscountCampaign(campaign.value.campaignId, { type: 'system' })
  })
}

await t.check('след старта: нов бонус (бъдеща редакция на количество) се записва от тригерите и НЕ се покрива от изключението', () => {
  applyProductionPath()
  clock.set('2026-12-22T12:00:00.000Z')
  const mini = idOf(coins[0]!)
  db.prepare(`UPDATE coin_packages SET yellow_coins_amount = yellow_coins_amount * 2 WHERE package_id = ?`).run(mini)
  t.assertEqual(store.computeReferencePrice('coins', mini, '2026-12-22T12:00:00.000Z').reason, 'content_changed', 'нов бонус (двойно количество) → блокира')
})

store.close()
db.close()
await cleanup()
t.finish()

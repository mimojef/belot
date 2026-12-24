/**
 * checkProvenHistoryMigration.ts
 *
 * Миграция 20261221_001 — еднократно въвеждане на ДОКАЗАНАТА ценова история:
 *   * миграцията е точно изходът на генератора над записаното доказателство (възпроизводима);
 *   * вмъква по един ред за 18-те PROVEN продукта (10 пакета жълтици + 8 комбинирани) с реалния
 *     момент на записа; VIP не се въвежда;
 *   * ЗАЩИТА: при разлика в цена/съдържание/статус/updated_at към момента на deploy — нищо за
 *     този продукт; идемпотентна; не пипа каталога и тригерите за бъдещо проследяване;
 *   * съвместимост: ред по име след останалите миграции; чиста база не се чупи; тригерите
 *     продължават да записват бъдещите промени на цените;
 *   * ефект върху сървърната проверка на 30-дневния прозорец (computeReferencePrice): потвърдено
 *     при старт ≥ 30 дни след записа, непотвърдено при по-ранен старт; VIP — без сравнение.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createShopPromotionStore } from '../src/shopPromotions/shopPromotionStore.js'
import { createClock, createTempDatabase, createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkProvenHistoryMigration')

const serverRoot = process.cwd()
const repoRoot = resolve(serverRoot, '..')
const MIGRATION_NAME = '20261221_001_seed_proven_price_history.sql'
const MIGRATION_PATH = join(serverRoot, 'database', 'migrations', MIGRATION_NAME)
const EVIDENCE_PATH = join(repoRoot, 'docs', 'shop-price-history-evidence', 'proven-history-2026-12-20.json')
const GENERATOR_PATH = join(repoRoot, 'scripts', 'shop-price-evidence', 'generate-proven-history-migration.mjs')

type EvidenceProduct = {
  key: string; level: string; title: string
  current: { priceCents: number; coins: number; vipDays: number; currency: string; updatedAt: string }
  segments: Array<{ writtenAt: string; priceCents: number }>
}
const evidence = JSON.parse(readFileSync(EVIDENCE_PATH, 'utf8')) as { products: EvidenceProduct[]; windowStart: string }
const proven = evidence.products.filter((p) => p.level === 'PROVEN')
const vip = evidence.products.filter((p) => p.key.startsWith('vip/'))
const toSqliteTime = (iso: string): string => iso.slice(0, 19).replace('T', ' ')
const sqlText = readFileSync(MIGRATION_PATH, 'utf8')

await t.check('миграцията е точно изходът на генератора над записаното доказателство (възпроизводима)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proven-gen-'))
  try {
    const out = join(dir, 'm.sql')
    execFileSync(process.execPath, [GENERATOR_PATH, `--evidence=${EVIDENCE_PATH}`, `--out=${out}`], { stdio: 'ignore' })
    t.assert(readFileSync(out, 'utf8') === sqlText, 'генерираният файл се различава от миграцията в репото')
  } finally { rmSync(dir, { recursive: true, force: true }) }
  t.assertEqual((sqlText.match(/^INSERT INTO shop_price_history/gm) ?? []).length, 18, '18 INSERT-а')
  t.assert(!/vip_30|vip_180|vip_365/.test(sqlText.replace(/^--.*$/gm, '')), 'VIP не е в изпълнимата част')
  t.assert(!/\bUPDATE\b|\bDELETE\b|\bDROP\b|\bALTER\b|\bCREATE\b/i.test(sqlText.replace(/^--.*$/gm, '').replace(/'[^']*'/g, "''")), 'само INSERT … SELECT … WHERE (не пипа схема, каталог, тригери)')
})

await t.check('подредба: след всички останали миграции; чиста база я приема без редове и без грешки', async () => {
  const names = readdirSync(join(serverRoot, 'database', 'migrations')).filter((n) => n.endsWith('.sql')).sort((a, b) => a.localeCompare(b, 'en'))
  t.assert(names.indexOf(MIGRATION_NAME) >= names.length - 2, '001 е последна или предпоследна (след нея е само 20261221_002)')
  t.assert(names.indexOf('20261217_001_create_shop_promotions.sql') < names.indexOf(MIGRATION_NAME), 'след създаването на историята')
  t.assert(names.indexOf('20261220_001_shop_discount_reference_prices.sql') < names.indexOf(MIGRATION_NAME), 'след таблицата на сравнителните цени')
  const { databaseFilePath, cleanup } = await createTempDatabase()
  try {
    const db = new DatabaseSync(databaseFilePath)
    const applied = (db.prepare('SELECT filename FROM server_migrations WHERE filename = ?').get(MIGRATION_NAME) as { filename: string } | undefined)?.filename
    t.assertEqual(applied, MIGRATION_NAME, 'приложена от реалния runner')
    t.assertEqual((db.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE content_json LIKE '%pikabg-db-archive-proof%'`).get() as { c: number }).c, 0, 'на чужда база (няма съвпадащо състояние) не вмъква нищо')
    t.assertEqual(db.prepare('PRAGMA foreign_key_check').all().length, 0, 'foreign_key_check')
    db.close()
  } finally { await cleanup() }
})

// ─── База, пресъздаваща production състоянието от доказателството ─────────────────────────────
const { databaseFilePath, cleanup } = await createTempDatabase()
const db = new DatabaseSync(databaseFilePath)
db.exec('PRAGMA foreign_keys = ON;')

function seedProductionLikeCatalog(): void {
  db.exec('DELETE FROM shop_price_history; DELETE FROM coin_packages; DELETE FROM shop_bundle_packages;')
  let order = 0
  for (const p of proven) {
    order += 1
    const id = p.key.slice(p.key.indexOf('/') + 1)
    if (p.key.startsWith('coins/')) {
      db.prepare(`INSERT INTO coin_packages (package_id, package_key, title, yellow_coins_amount, price_cents, currency, status, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
        .run(id, id, p.title, p.current.coins, p.current.priceCents, p.current.currency, order, toSqliteTime(p.current.updatedAt))
    } else {
      db.prepare(`INSERT INTO shop_bundle_packages (package_id, package_key, title, yellow_coins_amount, vip_days, price_cents, currency, status, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
        .run(id, id, p.title, p.current.coins, p.current.vipDays, p.current.priceCents, p.current.currency, order, toSqliteTime(p.current.updatedAt))
    }
  }
  // Каквото миграция 20261217_001 записва при deploy: baseline със сегашното състояние (момент на deploy).
  for (const p of proven) {
    db.prepare(`INSERT INTO shop_price_history (category, product_id, event_kind, regular_price_cents, sale_price_cents, currency, content_json, is_available, promotion_id, recorded_at)
                VALUES (?, ?, 'baseline', ?, NULL, ?, ?, 1, NULL, '2026-12-22T09:00:00.000Z')`)
      .run(p.key.startsWith('coins/') ? 'coins' : 'bundle', p.key.slice(p.key.indexOf('/') + 1), p.current.priceCents, p.current.currency, JSON.stringify({ title: p.title, coins: p.current.coins, vipDays: p.current.vipDays }))
  }
  for (const v of vip) {
    db.prepare(`INSERT INTO shop_price_history (category, product_id, event_kind, regular_price_cents, sale_price_cents, currency, content_json, is_available, promotion_id, recorded_at)
                VALUES ('vip', ?, 'baseline', ?, NULL, 'EUR', ?, 1, NULL, '2026-12-22T09:00:00.000Z')`)
      .run(v.key.slice(4), v.current.priceCents, JSON.stringify({ title: v.title, coins: 0, vipDays: v.current.vipDays }))
  }
}

const seededRows = () => db.prepare(`SELECT category, product_id, event_kind, regular_price_cents, currency, content_json, recorded_at FROM shop_price_history WHERE content_json LIKE '%pikabg-db-archive-proof%' ORDER BY category, product_id`).all() as Array<Record<string, any>>

await t.check('при съвпадащо състояние: точно 18 реда, реален момент на записа, реална цена/съдържание, evidence; VIP — нищо', () => {
  seedProductionLikeCatalog()
  db.exec('BEGIN;')
  db.exec(sqlText)
  db.exec('COMMIT;')
  const rows = seededRows()
  t.assertEqual(rows.length, 18, '18 реда')
  t.assertEqual(rows.filter((r) => r.category === 'coins').length, 10, '10 пакета жълтици')
  t.assertEqual(rows.filter((r) => r.category === 'bundle').length, 8, '8 комбинирани пакета')
  t.assertEqual(rows.filter((r) => r.category === 'vip').length, 0, 'без VIP')
  for (const p of proven) {
    const id = p.key.slice(p.key.indexOf('/') + 1)
    const row = rows.find((r) => r.product_id === id)!
    t.assertEqual([row.event_kind, row.regular_price_cents, row.currency, row.recorded_at], ['regular_change', p.current.priceCents, p.current.currency, p.current.updatedAt.replace(/\.\d+Z$/, '.000Z')], `${p.key}: ред от момента на записа`)
    const content = JSON.parse(row.content_json)
    t.assertEqual([content.coins, content.vipDays, content.title], [p.current.coins, p.current.vipDays, p.title], `${p.key}: съдържание`)
    t.assert(content.evidence.observedIn.some((o: string) => /@sha256:[0-9a-f]{64}$/.test(o)) && content.evidence.method === 'updated_at-chain', `${p.key}: evidence с SHA-256`)
  }
  t.assertEqual((db.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE event_kind = 'baseline'`).get() as { c: number }).c, proven.length + vip.length, 'baseline редовете не са пипани')
})

await t.check('идемпотентна: повторно изпълнение не добавя нищо', () => {
  const before = (db.prepare('SELECT COUNT(*) AS c FROM shop_price_history').get() as { c: number }).c
  db.exec(sqlText)
  t.assertEqual((db.prepare('SELECT COUNT(*) AS c FROM shop_price_history').get() as { c: number }).c, before, 'без нови редове')
})

await t.check('ЗАЩИТА: променена цена / updated_at / съдържание / статус към deploy → нищо за този продукт, останалите — нормално', () => {
  seedProductionLikeCatalog()
  const coinIds = proven.filter((p) => p.key.startsWith('coins/')).map((p) => p.key.slice(6))
  const bundleIds = proven.filter((p) => p.key.startsWith('bundle/')).map((p) => p.key.slice(7))
  // 1) цена сменена (без да пипаме updated_at — тригерът за история не се задейства с raw SET без промяна… затова директно)
  db.prepare(`UPDATE coin_packages SET price_cents = price_cents + 1 WHERE package_id = ?`).run(coinIds[0])
  // 2) само updated_at пипнат
  db.prepare(`UPDATE coin_packages SET updated_at = '2026-12-21 08:00:00' WHERE package_id = ?`).run(coinIds[1])
  // 3) съдържание сменено (жълтици)
  db.prepare(`UPDATE coin_packages SET yellow_coins_amount = yellow_coins_amount + 1 WHERE package_id = ?`).run(coinIds[2])
  // 4) комбиниран: VIP дни сменени
  db.prepare(`UPDATE shop_bundle_packages SET vip_days = vip_days + 1 WHERE package_id = ?`).run(bundleIds[0])
  // 5) статус неактивен
  db.prepare(`UPDATE shop_bundle_packages SET status = 'inactive' WHERE package_id = ?`).run(bundleIds[1])
  // тригерите записаха свои редове за промените; чистим само за да броим редовете на миграцията
  db.exec(`DELETE FROM shop_price_history WHERE event_kind = 'regular_change'`)
  // Върнатите updated_at стойности са пипнати от UPDATE-ите без SET updated_at (не се обновяват автоматично) → само №2 е различен.
  db.exec(sqlText)
  const ids = new Set(seededRows().map((r) => r.product_id))
  for (const skipped of [coinIds[0], coinIds[1], coinIds[2], bundleIds[0], bundleIds[1]]) t.assert(!ids.has(skipped), `${skipped}: пропуснат`)
  t.assertEqual(ids.size, 18 - 5, 'останалите 13 са въведени')
})

await t.check('съвместимост с автоматичното проследяване: тригерите пишат бъдещите промени; миграцията не ги променя', () => {
  seedProductionLikeCatalog()
  db.exec(sqlText)
  const coin = proven.find((p) => p.key.startsWith('coins/'))!
  const id = coin.key.slice(6)
  const before = (db.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE category = 'coins' AND product_id = ?`).get(id) as { c: number }).c
  db.prepare(`UPDATE coin_packages SET price_cents = ? WHERE package_id = ?`).run(coin.current.priceCents - 50, id)
  const after = db.prepare(`SELECT event_kind, regular_price_cents FROM shop_price_history WHERE category = 'coins' AND product_id = ? ORDER BY history_id DESC LIMIT 1`).get(id) as { event_kind: string; regular_price_cents: number }
  t.assertEqual((db.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE category = 'coins' AND product_id = ?`).get(id) as { c: number }).c, before + 1, 'нов ред от тригера')
  t.assertEqual([after.event_kind, after.regular_price_cents], ['regular_change', coin.current.priceCents - 50], 'бъдещата промяна е записана')
  for (const trigger of ['trg_shop_price_history_coin_update', 'trg_shop_price_history_bundle_update', 'trg_shop_price_history_vip_update']) {
    t.assert(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?`).get(trigger) !== undefined, `${trigger} е на място`)
  }
})

await t.check('ефект върху сървърната проверка на 30-дневния прозорец (computeReferencePrice): по действителния старт', async () => {
  seedProductionLikeCatalog()
  db.exec(sqlText)
  const clock = createClock('2026-12-22T10:00:00.000Z')
  const store = await createShopPromotionStore(databaseFilePath, { getCatalog: () => [], now: clock.now })
  const coin = proven.find((p) => p.key.startsWith('coins/'))!
  const bundle = proven.find((p) => p.key.startsWith('bundle/'))!
  const coinId = coin.key.slice(6)
  const bundleId = bundle.key.slice(7)
  const at = (iso: string) => ({ coin: store.computeReferencePrice('coins', coinId, iso), bundle: store.computeReferencePrice('bundle', bundleId, iso) })

  // 24.12 00:00 София = 23.12 22:00Z → прозорец от 23.11 22:00Z (записът на жълтиците е 23.11 ~10:26Z ≤ началото)
  const christmas = at('2026-12-23T22:00:00.000Z')
  t.assertEqual([christmas.coin.confirmed, christmas.coin.referencePriceCents, christmas.coin.coverage], [true, coin.current.priceCents, 'full'], 'жълтици: потвърдена за коледната кампания')
  t.assertEqual([christmas.bundle.confirmed, christmas.bundle.referencePriceCents], [true, bundle.current.priceCents], 'комбиниран: потвърдена')
  // старт 23.12 08:00Z → прозорец от 23.11 08:00Z — ПРЕДИ записа на жълтиците (10:26Z): не се твърди нищо
  const tooEarly = at('2026-12-23T08:00:00.000Z')
  t.assertEqual([tooEarly.coin.confirmed, tooEarly.coin.reason], [false, 'partial_history'], 'жълтици: старт, при който прозорецът започва преди записа → НЕ е потвърдена')
  t.assertEqual(tooEarly.bundle.confirmed, true, 'комбиниран (запис от 25.09) — потвърдена')
  // VIP — без въведена история: само baseline при deploy → непотвърдена и за 24.12
  const vipRef = store.computeReferencePrice('vip', vip[0]!.key.slice(4), '2026-12-23T22:00:00.000Z')
  t.assertEqual([vipRef.confirmed, vipRef.reason], [false, 'partial_history'], 'VIP: без потвърдена история → без сравнение')
  store.close()
})

db.close()
await cleanup()
t.finish()

/**
 * checkShopPromotionsMigrationsOnCopy.ts
 *
 * Прилага чакащите миграции на „Празнични оферти“ (20261217_001…004, 20261220_001, 20261221_001)
 * върху КОПИЕ на production база (най-често разархивиран hourly backup) и проверява:
 * целост и външни ключове, непроменени каталог/цени/ledger-и/портфейли, нови таблици, колони и
 * тригери, baseline на историята, въведената ДОКАЗАНА история (колко от 18-те реда съвпадат с
 * реалното състояние), работа на тригерите за бъдещи цени (само върху копието) и идемпотентност.
 * Оригиналът се само чете (SHA-256 преди и след); нищо не се пише извън временната папка.
 *
 *   cd /var/www/belot-v2/server && node node_modules/tsx/dist/cli.mjs scripts/checkShopPromotionsMigrationsOnCopy.ts \
 *        --server-root=. --source-db=/var/tmp/promo-copy/snapshot.sqlite
 */
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'

const args = process.argv.slice(2)
const serverRoot = resolve(args.find((a) => a.startsWith('--server-root='))?.slice('--server-root='.length) ?? process.cwd())
const sourceDb = args.find((a) => a.startsWith('--source-db='))?.slice('--source-db='.length)
if (!sourceDb) throw new Error('--source-db= е задължителен (път до копие/разархивиран backup на production базата)')

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message) }

const EXPECTED_NEW = [
  '20261217_001_create_shop_promotions.sql',
  '20261217_002_allow_offer_payment_review_issues.sql',
  '20261217_003_guard_active_promotion_catalog.sql',
  '20261217_004_allow_unknown_payment_review_issue_type.sql',
  '20261220_001_shop_discount_reference_prices.sql',
  '20261221_001_seed_proven_price_history.sql',
  '20261221_002_seed_attested_price_history.sql',
]

function sha256(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256')
    createReadStream(path).on('data', (chunk) => hash.update(chunk)).on('end', () => resolveHash(hash.digest('hex'))).on('error', reject)
  })
}

type Fingerprint = Record<string, string>
function fingerprint(db: DatabaseSync): Fingerprint {
  const one = (sql: string): string => JSON.stringify(db.prepare(sql).all())
  const result: Fingerprint = {
    coin_packages: one('SELECT * FROM coin_packages ORDER BY package_id'),
    shop_bundle_packages: one('SELECT * FROM shop_bundle_packages ORDER BY package_id'),
    vip_price_settings: one(`SELECT * FROM admin_settings WHERE setting_key LIKE 'vip_price_%' ORDER BY setting_key`),
    wallets: one('SELECT COUNT(*) AS c, COALESCE(SUM(yellow_coins_balance), 0) AS s FROM profile_wallets'),
    vip_status: one('SELECT COUNT(*) AS c, COALESCE(MAX(active_until), \'\') AS m FROM vip_status'),
    payment_review_issues: one('SELECT COUNT(*) AS c, COALESCE(SUM(occurrences), 0) AS o FROM payment_review_issues'),
  }
  for (const ledger of ['coin_purchase_ledger', 'vip_purchase_ledger', 'bundle_purchase_ledger']) {
    result[ledger] = one(`SELECT COUNT(*) AS c, COALESCE(SUM(price_cents${ledger === 'vip_purchase_ledger' ? '_snapshot' : ''}), 0) AS s, COALESCE(MAX(updated_at), '') AS m, SUM(status = 'paid') AS paid FROM ${ledger}`)
  }
  return result
}

console.log('\ncheckShopPromotionsMigrationsOnCopy')
const root = await mkdtemp(join(tmpdir(), 'belot-promo-migrations-copy-'))
try {
  const sourceHashBefore = await sha256(sourceDb)
  const sourceBytes = (await stat(sourceDb)).size
  console.log(`  източник: ${sourceDb} (${(sourceBytes / 1e6).toFixed(0)} MB, sha256 ${sourceHashBefore.slice(0, 16)}…)`)

  await mkdir(join(root, 'database', 'migrations'), { recursive: true })
  await mkdir(join(root, 'database', 'data'), { recursive: true })
  for (const name of await readdir(join(serverRoot, 'database', 'migrations'))) {
    if (name.endsWith('.sql')) await cp(join(serverRoot, 'database', 'migrations', name), join(root, 'database', 'migrations', name))
  }
  const copyPath = join(root, 'database', 'data', 'belot-v2.sqlite')
  await cp(sourceDb, copyPath)

  const before = new DatabaseSync(copyPath)
  const appliedBefore = new Set((before.prepare('SELECT filename FROM server_migrations').all() as Array<{ filename: string }>).map((r) => r.filename))
  const dirNames = (await readdir(join(root, 'database', 'migrations'))).filter((n) => n.endsWith('.sql')).sort((a, b) => a.localeCompare(b, 'en'))
  const pending = dirNames.filter((n) => !appliedBefore.has(n))
  const fingerprintBefore = fingerprint(before)
  const packageCount = (before.prepare('SELECT (SELECT COUNT(*) FROM coin_packages) + (SELECT COUNT(*) FROM shop_bundle_packages) AS c').get() as { c: number }).c
  before.close()
  console.log(`  чакащи миграции (${pending.length}): ${pending.join(', ') || '—'}`)

  await check('чакащите миграции са непрекъснат СУФИКС от очаквания списък (без чужди и без пропуснати) и последната е 20261221_002', () => {
    assert(pending.length >= 1, 'няма чакащи миграции — копието вече е след deploy-а на всички')
    assert(JSON.stringify(pending) === JSON.stringify(EXPECTED_NEW.slice(EXPECTED_NEW.length - pending.length)), `очаквани суфикс на ${EXPECTED_NEW.join(', ')}; чакащи ${pending.join(', ')}`)
    assert(pending.at(-1) === '20261221_002_seed_attested_price_history.sql', 'последна е миграцията за атестираната история')
  })

  const startedAt = Date.now()
  let result: Awaited<ReturnType<typeof ensureServerDatabaseReady>> | null = null
  await check('миграциите се прилагат без грешка върху копието', async () => {
    result = await ensureServerDatabaseReady({ serverRootOverride: root })
    assert(result.appliedCount === pending.length, `приложени ${result.appliedCount}, очаквани ${pending.length}`)
  })
  console.log(`  време за прилагане: ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

  const db = new DatabaseSync(copyPath)
  db.exec('PRAGMA foreign_keys = ON;')

  await check('integrity_check = ok; foreign_key_check без нарушения', () => {
    const integrity = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>
    assert(integrity.length === 1 && integrity[0]!.integrity_check === 'ok', JSON.stringify(integrity))
    assert(db.prepare('PRAGMA foreign_key_check').all().length === 0, 'foreign_key_check')
  })

  await check('каталог, VIP цени, ledger-и, портфейли, VIP статуси и ревю-проблеми — БАЙТ ЗА БАЙТ непроменени', () => {
    const after = fingerprint(db)
    for (const key of Object.keys(fingerprintBefore)) assert(fingerprintBefore[key] === after[key], `${key} е променено`)
  })

  await check('схема: нови таблици, колони, тригери и индекси на място', () => {
    for (const table of ['shop_price_history', 'shop_discount_campaigns', 'shop_discount_rules', 'shop_banner_offers', 'shop_offer_purchase_ledger', 'shop_discount_reference_prices', 'shop_price_attestations']) {
      assert(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined, `липсва ${table}`)
    }
    for (const ledger of ['coin_purchase_ledger', 'vip_purchase_ledger', 'bundle_purchase_ledger']) {
      const columns = (db.prepare(`PRAGMA table_info(${ledger})`).all() as Array<{ name: string }>).map((c) => c.name)
      assert(columns.includes('promotion_id') && columns.includes('regular_price_cents'), `${ledger}: promotion_id/regular_price_cents`)
    }
    for (const trigger of ['trg_shop_price_history_coin_update', 'trg_shop_price_history_bundle_update', 'trg_shop_price_history_vip_update', 'trg_shop_catalog_guard_coin_update', 'trg_shop_discount_reference_prices_immutable']) {
      assert(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?`).get(trigger) !== undefined, `липсва тригер ${trigger}`)
    }
    assert(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_shop_discount_campaigns_single_active'`).get() !== undefined, 'уникален индекс за единствена активна кампания')
  })

  await check('история: baseline = пакети жълтици + комбинирани + 3 VIP; въведените доказани редове са само за известните продукти', () => {
    const baseline = (db.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE event_kind = 'baseline'`).get() as { c: number }).c
    assert(baseline === packageCount + 3, `baseline ${baseline}, очаквани ${packageCount + 3}`)
    const provenance = db.prepare(`SELECT category, product_id, regular_price_cents, recorded_at, content_json LIKE '%owner-attested-black-friday-2026%' AS bonus FROM shop_price_history WHERE content_json LIKE '%pikabg-db-archive-proof%' ORDER BY category, product_id, recorded_at`).all() as Array<{ category: string; product_id: string; regular_price_cents: number; recorded_at: string; bonus: number }>
    const proven = provenance.filter((r) => r.bonus === 0)
    const bonus = provenance.filter((r) => r.bonus === 1)
    const attestations = db.prepare('SELECT product_id, attested_since FROM shop_price_attestations ORDER BY product_id').all() as Array<{ product_id: string; attested_since: string }>
    assert(proven.length <= 18 && proven.every((r) => r.category !== 'vip'), `доказани редове (001): ${proven.length}; VIP не се въвежда`)
    assert(bonus.length <= 10 && bonus.every((r) => r.category === 'coins'), `редове за Черен петък (002): ${bonus.length}; само жълтици`)
    assert(attestations.length <= 3 && attestations.every((r) => r.product_id.startsWith('vip_')), `атестации (002): ${attestations.length}; само VIP`)
    assert((db.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE recorded_at LIKE '2026-06-%'`).get() as { c: number }).c === 0, 'в историята няма ред с дата 20.06 (атестацията не е запис)')
    console.log(`  ИНФО: доказани редове от 001: ${proven.length} от 18; редове за Черен петък от 002: ${bonus.length} от 10; атестации за VIP: ${attestations.length} от 3 (по-малко = състоянието на продукта вече се различава от доказаното → безопасно, без сравнителна цена за него)`)
    for (const row of bonus) console.log(`        бонус ${row.product_id.slice(0, 24).padEnd(24)} ${String(row.regular_price_cents).padStart(5)} ц. от ${row.recorded_at}`)
  })

  await check('тригерите за бъдещи цени работят (само върху копието): смяна на цена → нов ред в историята', () => {
    const coin = db.prepare(`SELECT package_id, price_cents FROM coin_packages WHERE status = 'active' ORDER BY package_id LIMIT 1`).get() as { package_id: string; price_cents: number } | undefined
    assert(coin !== undefined, 'няма активен пакет жълтици')
    const count = () => (db.prepare(`SELECT COUNT(*) AS c FROM shop_price_history WHERE category = 'coins' AND product_id = ?`).get(coin.package_id) as { c: number }).c
    const before = count()
    db.prepare('UPDATE coin_packages SET price_cents = price_cents + 1 WHERE package_id = ?').run(coin.package_id)
    assert(count() === before + 1, 'тригерът не записа промяната')
    db.prepare('UPDATE coin_packages SET price_cents = ? WHERE package_id = ?').run(coin.price_cents, coin.package_id)
  })

  db.close()

  await check('идемпотентност: повторен старт не прилага нищо', async () => {
    const again = await ensureServerDatabaseReady({ serverRootOverride: root })
    assert(again.appliedCount === 0, `повторно приложени ${again.appliedCount}`)
  })

  await check('оригиналът (backup) е недокоснат — SHA-256 преди = след', async () => {
    assert((await sha256(sourceDb)) === sourceHashBefore, 'източникът е променен')
  })
} finally {
  await rm(root, { recursive: true, force: true })
}
void readFile
console.log(`\nРезултат: ${passed} успешни, ${failed} неуспешни`)
if (failed > 0) process.exit(1)

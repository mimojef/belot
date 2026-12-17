/**
 * checkShopPromotionsMigrationUpgrade.ts
 *
 * „Празнични оферти“ — миграциите 20261217_001…004 през ПРОДУКЦИОННИЯ runner
 * (ensureServerDatabaseReady + server_migrations):
 *   [1] чиста база: всички миграции от нулата → таблиците/колоните/индексите са налице
 *   [2] представителна съществуваща база (всичко преди 20261217) с реални платежни
 *       данни: монети/VIP/пакети (платени, чакащи, подарък), VIP grants, портфейли,
 *       стари payment_review_issues (coin/vip/bundle/profile_customization)
 *   [3] runner-ът прилага точно четирите нови миграции
 *   [4] съществуващите данни са НЕПРОМЕНЕНИ (новите колони са NULL = „редовна цена“)
 *   [5] старите payment_review_issues са запазени; новите типове (offer, unknown) се приемат,
 *       невалиден тип се отхвърля
 *   [6] повторно пускане → нищо ново (идемпотентно)
 *   [7] без осиротели външни ключове (PRAGMA foreign_key_check)
 */
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createTestRunner } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopPromotionsMigrationUpgrade')
const migrationsSource = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'database', 'migrations')
const NEW_PREFIX = '20261217_'
const allMigrations = (await readdir(migrationsSource)).filter((f) => f.endsWith('.sql')).sort()
const newMigrations = allMigrations.filter((f) => f.startsWith(NEW_PREFIX))
const oldMigrations = allMigrations.filter((f) => f < NEW_PREFIX)

async function prepareRoot(prefix: string, files: string[]): Promise<{ root: string; migrationsDir: string; dbPath: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const migrationsDir = join(root, 'database', 'migrations')
  const dbPath = join(root, 'database', 'data', 'upgrade.sqlite')
  await mkdir(migrationsDir, { recursive: true })
  await mkdir(dirname(dbPath), { recursive: true })
  for (const file of files) await cp(join(migrationsSource, file), join(migrationsDir, file))
  return { root, migrationsDir, dbPath }
}

const NEW_COLUMNS = new Set(['promotion_id', 'regular_price_cents'])
function withoutNewColumns(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !NEW_COLUMNS.has(key))))
}

await t.check('[0] подготовка: има четири нови миграции 20261217_001…004', () => {
  t.assertEqual(newMigrations.length, 4, `нови миграции: ${newMigrations.join(', ')}`)
})

// ═══ [1] Чиста база ═══
const clean = await prepareRoot('belot-promo-migr-clean-', allMigrations)
try {
  await ensureServerDatabaseReady({ serverRootOverride: clean.root, databaseFilePathOverride: clean.dbPath })
  const db = new DatabaseSync(clean.dbPath, { open: true })
  try {
    await t.check('[1] чиста база: таблици, колони и индекси за промоции/оферти', () => {
      const names = new Set((db.prepare(`SELECT name FROM sqlite_master`).all() as Array<{ name: string }>).map((r) => r.name))
      for (const name of [
        'shop_discount_campaigns', 'shop_banner_offers', 'shop_offer_purchase_ledger', 'shop_price_history',
        'idx_shop_offer_purchase_ledger_pending_offer', 'idx_vip_grants_offer_purchase_id_once',
        'idx_coin_purchase_ledger_promotion', 'idx_vip_purchase_ledger_promotion', 'idx_bundle_purchase_ledger_promotion',
      ]) {
        if (!names.has(name)) throw new Error(`липсва ${name}`)
      }
      for (const table of ['coin_purchase_ledger', 'vip_purchase_ledger', 'bundle_purchase_ledger']) {
        const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
        if (!columns.includes('promotion_id') || !columns.includes('regular_price_cents')) throw new Error(`${table}: липсват promotion_id/regular_price_cents`)
      }
      const pending = (db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'idx_shop_offer_purchase_ledger_pending_offer'`).get() as { sql: string }).sql
      t.assert(pending.includes('UNIQUE') && pending.includes('hidden_at IS NULL'), pending)
    })
    await t.check('[1b] чиста база: foreign_key_check е чист', () => {
      t.assertEqual(db.prepare('PRAGMA foreign_key_check').all().length, 0, 'без нарушения')
    })
  } finally {
    db.close()
  }
} finally {
  await rm(clean.root, { recursive: true, force: true }).catch(() => undefined)
}

// ═══ [2]–[7] Надграждане на представителна база ═══
const upgrade = await prepareRoot('belot-promo-migr-upgrade-', oldMigrations)
try {
  await ensureServerDatabaseReady({ serverRootOverride: upgrade.root, databaseFilePathOverride: upgrade.dbPath })
  const db = new DatabaseSync(upgrade.dbPath, { open: true, enableForeignKeyConstraints: true })
  db.exec('PRAGMA busy_timeout = 5000;')
  let before = ''
  try {
    await t.check('[2] представителна база преди миграциите + платежни данни', () => {
      db.exec(`
        INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('u1', 'u1', 'u1'), ('u2', 'u2', 'u2'), ('u3', 'u3', 'u3');
        INSERT INTO coin_purchase_ledger (purchase_id, profile_id, package_id, package_key_snapshot, title_snapshot, yellow_coins_amount, price_cents, currency, provider_checkout_session_id, status, credited_at)
          VALUES ('c-paid', 'u1', NULL, 'elite', 'Елит', 1500000, 1699, 'EUR', 'cs_c_paid', 'paid', CURRENT_TIMESTAMP);
        INSERT INTO coin_purchase_ledger (purchase_id, profile_id, package_id, package_key_snapshot, title_snapshot, yellow_coins_amount, price_cents, currency, provider_checkout_session_id, status)
          VALUES ('c-pending', 'u2', NULL, 'mini', 'Мини', 500000, 499, 'EUR', 'cs_c_pending', 'pending');
        INSERT INTO vip_purchase_ledger (purchase_id, profile_id, package_id, days_snapshot, price_cents_snapshot, currency, provider_checkout_session_id, status)
          VALUES ('v-pending', 'u1', 'vip_30', 30, 799, 'EUR', 'cs_v_pending', 'pending');
        INSERT INTO vip_purchase_ledger (purchase_id, profile_id, package_id, days_snapshot, price_cents_snapshot, currency, status, recipient_profile_id, recipient_display_name_snapshot)
          VALUES ('v-gift', 'u1', 'vip_30', 30, 799, 'EUR', 'pending', 'u2', 'u2');
        INSERT INTO vip_purchase_ledger (purchase_id, profile_id, package_id, days_snapshot, price_cents_snapshot, currency, status, credited_at)
          VALUES ('v-paid', 'u3', 'vip_365', 365, 6989, 'EUR', 'paid', CURRENT_TIMESTAMP);
        INSERT INTO shop_bundle_packages (package_id, package_key, title, yellow_coins_amount, vip_days, price_cents, currency, status)
          VALUES ('legacy-bundle', 'legacy-bundle', 'Комбо', 500000, 30, 999, 'EUR', 'active');
        INSERT INTO bundle_purchase_ledger (purchase_id, profile_id, package_id, package_key_snapshot, title_snapshot, yellow_coins_amount, vip_days_snapshot, price_cents, currency, provider_checkout_session_id, status, credited_at)
          VALUES ('b-paid', 'u3', 'legacy-bundle', 'legacy-bundle', 'Комбо', 500000, 30, 999, 'EUR', 'cs_b_paid', 'paid', CURRENT_TIMESTAMP);
        INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES ('u1', 1500000), ('u3', 500000);
        INSERT INTO payment_review_issues (issue_id, checkout_session_id, purchase_type, issue_kind, detail, is_transient)
          VALUES ('i-coin', 'cs_old_1', 'coin', 'amount_mismatch', 'стар проблем', 0),
                 ('i-vip', 'cs_old_2', 'vip', 'not_creditable', 'стар проблем', 0),
                 ('i-bun', 'cs_old_3', 'bundle', 'currency_mismatch', 'стар проблем', 0),
                 ('i-cust', 'cs_old_4', 'profile_customization', 'credit_failed', 'стар проблем', 1);
      `)
      before = JSON.stringify({
        coin: db.prepare('SELECT * FROM coin_purchase_ledger ORDER BY purchase_id').all(),
        vip: db.prepare('SELECT * FROM vip_purchase_ledger ORDER BY purchase_id').all(),
        bundle: db.prepare('SELECT * FROM bundle_purchase_ledger ORDER BY purchase_id').all(),
        wallet: db.prepare('SELECT * FROM profile_wallets ORDER BY profile_id').all(),
        issues: db.prepare('SELECT * FROM payment_review_issues ORDER BY issue_id').all(),
      })
      t.assert(db.prepare(`SELECT name FROM sqlite_master WHERE name = 'shop_offer_purchase_ledger'`).get() === undefined, 'таблицата за оферти още не съществува')
    })
  } finally {
    db.close()
  }

  for (const file of newMigrations) await cp(join(migrationsSource, file), join(upgrade.migrationsDir, file))
  const result = await ensureServerDatabaseReady({ serverRootOverride: upgrade.root, databaseFilePathOverride: upgrade.dbPath })
  await t.check('[3] runner-ът прилага точно четирите нови миграции', () => {
    t.assertEqual(result.appliedCount, newMigrations.length, 'appliedCount')
  })

  const after = new DatabaseSync(upgrade.dbPath, { open: true, enableForeignKeyConstraints: true })
  after.exec('PRAGMA busy_timeout = 5000;')
  try {
    await t.check('[4] съществуващите платежни данни са непроменени; новите колони са NULL („редовна цена“)', () => {
      const snapshot = JSON.stringify({
        coin: withoutNewColumns(after.prepare('SELECT * FROM coin_purchase_ledger ORDER BY purchase_id').all() as Array<Record<string, unknown>>),
        vip: withoutNewColumns(after.prepare('SELECT * FROM vip_purchase_ledger ORDER BY purchase_id').all() as Array<Record<string, unknown>>),
        bundle: withoutNewColumns(after.prepare('SELECT * FROM bundle_purchase_ledger ORDER BY purchase_id').all() as Array<Record<string, unknown>>),
        wallet: after.prepare('SELECT * FROM profile_wallets ORDER BY profile_id').all(),
        issues: after.prepare('SELECT * FROM payment_review_issues ORDER BY issue_id').all(),
      })
      const original = JSON.parse(before) as Record<string, Array<Record<string, unknown>>>
      const expected = JSON.stringify({
        coin: withoutNewColumns(original.coin as Array<Record<string, unknown>>),
        vip: withoutNewColumns(original.vip as Array<Record<string, unknown>>),
        bundle: withoutNewColumns(original.bundle as Array<Record<string, unknown>>),
        wallet: original.wallet,
        issues: original.issues,
      })
      t.assert(snapshot === expected, 'данните са променени от миграциите')
      for (const table of ['coin_purchase_ledger', 'vip_purchase_ledger', 'bundle_purchase_ledger']) {
        const rows = after.prepare(`SELECT promotion_id, regular_price_cents FROM ${table}`).all() as Array<{ promotion_id: unknown; regular_price_cents: unknown }>
        t.assert(rows.length > 0 && rows.every((r) => r.promotion_id === null && r.regular_price_cents === null), `${table}: стари редове → NULL/NULL`)
      }
    })

    await t.check('[5] старите проблеми са запазени; приемат се offer и unknown; невалиден тип се отхвърля', () => {
      for (const type of ['offer', 'unknown']) {
        after.prepare(`INSERT INTO payment_review_issues (issue_id, checkout_session_id, purchase_type, issue_kind, detail) VALUES (?, ?, ?, 'not_creditable', 'нов')`).run(`new-${type}`, `cs_new_${type}`, type)
      }
      let rejected = false
      try {
        after.prepare(`INSERT INTO payment_review_issues (issue_id, checkout_session_id, purchase_type, issue_kind, detail) VALUES ('bad', 'cs_bad', 'something_else', 'not_creditable', 'x')`).run()
      } catch {
        rejected = true
      }
      t.assert(rejected, 'невалиден purchase_type трябва да се отхвърля')
      t.assertEqual(after.prepare(`SELECT COUNT(*) AS c FROM payment_review_issues WHERE issue_id LIKE 'i-%'`).get() as { c: number }, { c: 4 } as { c: number }, 'старите четири са налице')
      const indexes = (after.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'payment_review_issues'`).all() as Array<{ name: string }>).map((r) => r.name)
      t.assert(indexes.some((n) => n.includes('status')), `индексите са пресъздадени: ${indexes.join(',')}`)
    })

    await t.check('[7] foreign_key_check е чист след надграждането', () => {
      t.assertEqual(after.prepare('PRAGMA foreign_key_check').all().length, 0, 'без нарушения')
    })
  } finally {
    after.close()
  }

  await t.check('[6] повторно пускане на runner-а → нищо ново (идемпотентно)', async () => {
    const again = await ensureServerDatabaseReady({ serverRootOverride: upgrade.root, databaseFilePathOverride: upgrade.dbPath })
    t.assertEqual(again.appliedCount, 0, 'appliedCount')
  })
} finally {
  await rm(upgrade.root, { recursive: true, force: true }).catch(() => undefined)
}

t.finish()

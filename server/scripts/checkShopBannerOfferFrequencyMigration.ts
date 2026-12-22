/**
 * checkShopBannerOfferFrequencyMigration.ts
 *
 * „Празнични оферти“ — миграции 20261224_001 (смяна на честотата на публикувана оферта) и 20261225_001 (пета честота „При всяка
 * сесия и на всеки час“) през ПРОДУКЦИОННИЯ runner върху база в състоянието преди тях (всички миграции до 20261223_001) с реални данни:
 *   M1. състояние преди: старият тригер заключва честотата на активна оферта; има repeat_minutes-тригер
 *   M2. runner-ът прилага точно ЕДНА нова миграция (20261224_001); повторно пускане → нищо ново
 *   M3. данните са НЕПРОМЕНЕНИ (оферти, история last_shown_at, покупки/ledger, журнал, изображения); foreign_key_check и integrity_check чисти
 *   M4. новите тригери: честотата е свободна при active/scheduled, заключена при finished/stopped; останалата конфигурация остава заключена
 *   M5. върху надградената база store-ът сменя честотата (вкл. на паузирана и на „На всеки час“) без да пипа историята/покупките
 *   M6–M9 (втора стъпка, 20261225_001 върху вече надградената база): точно една нова миграция; данните са непроменени (с нова колона NULL);
 *       тригерите покриват repeat_on_session; store кодира/чете „При всяка сесия и на всеки час“; стар ред „На всеки час“ не се променя
 */
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createShopPromotionStore, type PromotionActor, type StoreResult } from '../src/shopPromotions/shopPromotionStore.js'
import { createClock, createTestRunner, TEST_CATALOG } from './shopPromotionsTestSupport.js'

const t = createTestRunner('checkShopBannerOfferFrequencyMigration')
const migrationsSource = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'database', 'migrations')
const NEW_MIGRATION = '20261224_001_shop_banner_offer_frequency_editable.sql'
const SESSION_MIGRATION = '20261225_001_shop_banner_offer_session_hourly_frequency.sql'
const allMigrations = (await readdir(migrationsSource)).filter((f) => f.endsWith('.sql')).sort()
const priorMigrations = allMigrations.filter((f) => f < NEW_MIGRATION)
// По-късни миграции от тези две (напр. следващи функции) не са част от този тест.
const afterMigrations = allMigrations.filter((f) => f > SESSION_MIGRATION)
const ADMIN: PromotionActor = { type: 'admin', profileId: 'admin-1', displayName: 'Админ' }
const IMAGE = { content: Buffer.from('RIFF0000WEBPfake-image-bytes'), width: 100, height: 100 }
const MIN = 60_000

function ok<T>(result: StoreResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: отказ ${result.reason}: ${result.message}`)
  return result.value
}

await t.check('[0] подготовка: двете нови миграции следват 20261223_001, в този ред', () => {
  t.assert(allMigrations.includes(NEW_MIGRATION) && allMigrations.includes(SESSION_MIGRATION), 'файловете на миграциите съществуват')
  t.assert(NEW_MIGRATION < SESSION_MIGRATION && afterMigrations.length === 0, 'реда: 20261224 → 20261225 (последни)')
  t.assert(priorMigrations.includes('20261223_001_shop_banner_offer_hourly_frequency.sql'), 'предходната (часова честота) е налице')
})

const root = await mkdtemp(join(tmpdir(), 'belot-frequency-migr-'))
const migrationsDir = join(root, 'database', 'migrations')
const dbPath = join(root, 'database', 'data', 'upgrade.sqlite')
await mkdir(migrationsDir, { recursive: true })
await mkdir(dirname(dbPath), { recursive: true })
for (const file of priorMigrations) await cp(join(migrationsSource, file), join(migrationsDir, file))

try {
  await ensureServerDatabaseReady({ serverRootOverride: root, databaseFilePathOverride: dbPath })
  const clock = createClock('2027-03-01T10:00:00.000Z')
  const ids: Record<string, string> = {}
  const TABLES = ['shop_banner_offers', 'shop_banner_offer_frequency', 'shop_offer_purchase_ledger', 'shop_promotion_events', 'shop_promotion_images']
  const dump = (database: DatabaseSync) => JSON.stringify(Object.fromEntries(TABLES.map((table) => [table, database.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()])))
  let before = ''

  {
    // ── Състояние „като в продукция“: оферти във всички етапи, история, покупка, журнал ──
    const seed = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
    seed.exec('PRAGMA busy_timeout = 5000;')
    for (const id of ['admin-1', 'u1', 'u2']) seed.exec(`INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES ('${id}', '${id}', '${id}');`)
    seed.close()
    const store = await createShopPromotionStore(dbPath, { getCatalog: () => TEST_CATALOG, now: clock.now })
    const create = (key: string, frequency: string, mode: 'draft' | 'active' | 'paused' | 'scheduled' | 'stopped') => {
      const created = ok(store.createBannerOffer({
        name: `Оферта ${key}`, coinsAmount: 500_000, vipDays: 7, priceCents: 499, priority: 100, frequency,
        startsAt: mode === 'scheduled' ? new Date(clock.now().getTime() + 5 * 60 * MIN).toISOString() : null,
      }, ADMIN), `create ${key}`)
      ids[key] = created.offerId
      ok(store.setBannerOfferImage(created.offerId, IMAGE, ADMIN), `image ${key}`)
      if (mode !== 'draft') ok(store.activateBannerOffer(created.offerId, ADMIN), `activate ${key}`)
      if (mode === 'paused') ok(store.pauseBannerOffer(created.offerId, ADMIN), `pause ${key}`)
      if (mode === 'stopped') ok(store.stopBannerOffer(created.offerId, ADMIN), `stop ${key}`)
    }
    create('draft', 'daily', 'draft')
    create('active-hourly', 'hourly', 'active')
    create('active-daily', 'daily', 'active')
    create('paused-session', 'every_session', 'paused')
    create('scheduled-once', 'once_per_profile', 'scheduled')
    create('stopped-hourly', 'hourly', 'stopped')
    store.recordShown('u1', ids['active-hourly']!)
    store.recordShown('u2', ids['active-hourly']!)
    store.recordShown('u1', ids['active-daily']!)
    // Нов код + още НЕприложена миграция (ред на разгръщане): смяната се отказва безопасно от старите тригери, без промяна и без журнал.
    const early = store.updateBannerOfferFrequency(ids['active-daily']!, 'hourly', ADMIN)
    store.close()
    await t.check('[M0] нов код върху база без миграцията: смяната се отказва (locked); нищо не е променено и няма запис в журнала', () => {
      t.assert(!early.ok && early.reason === 'locked', `отказ: ${early.ok ? 'приета' : early.reason}`)
      const check = new DatabaseSync(dbPath, { open: true })
      try {
        t.assertEqual((check.prepare('SELECT frequency, repeat_minutes FROM shop_banner_offers WHERE offer_id = ?').get(ids['active-daily']!) as { frequency: string; repeat_minutes: number | null }), { frequency: 'daily', repeat_minutes: null }, 'честотата е непроменена')
        t.assertEqual((check.prepare(`SELECT COUNT(*) AS c FROM shop_promotion_events WHERE event_type = 'frequency_changed'`).get() as { c: number }).c, 0, 'без запис в журнала (транзакцията е върната)')
      } finally { check.close() }
    })
    const raw = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
    raw.exec('PRAGMA busy_timeout = 5000;')
    raw.prepare(`INSERT INTO shop_offer_purchase_ledger
      (purchase_id, profile_id, offer_id, offer_name_snapshot, yellow_coins_amount, vip_days_snapshot, price_cents, currency, status)
      VALUES ('buy-1', 'u1', ?, 'снимка', 500000, 7, 499, 'EUR', 'paid')`).run(ids['active-hourly']!)

    await t.check('[M1] преди миграцията: честотата на активна оферта е заключена (старият тригер); има repeat_minutes-тригер', () => {
      let error = ''
      try { raw.prepare(`UPDATE shop_banner_offers SET frequency = 'daily', repeat_minutes = NULL WHERE offer_id = ?`).run(ids['active-hourly']!) } catch (e) { error = String(e) }
      t.assert(/shop_promotion_locked/.test(error), `старият тригер заключва: ${error}`)
      const names = (raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'shop_banner_offers'`).all() as Array<{ name: string }>).map((x) => x.name)
      t.assert(names.includes('trg_shop_banner_offers_repeat_locked'), 'старият repeat тригер е налице')
      t.assert(!names.includes('trg_shop_banner_offers_frequency_status_guard'), 'новите още не са')
      t.assertEqual(raw.prepare('SELECT COUNT(*) AS c FROM shop_banner_offers').get(), { c: 6 }, 'шест оферти')
    })
    before = dump(raw)
    raw.close()
  }

  await cp(join(migrationsSource, NEW_MIGRATION), join(migrationsDir, NEW_MIGRATION))
  const applied = await ensureServerDatabaseReady({ serverRootOverride: root, databaseFilePathOverride: dbPath })
  await t.check('[M2] runner-ът прилага точно ЕДНА нова миграция; повторно пускане → нищо', async () => {
    t.assertEqual(applied.appliedCount, 1, 'appliedCount')
    const again = await ensureServerDatabaseReady({ serverRootOverride: root, databaseFilePathOverride: dbPath })
    t.assertEqual(again.appliedCount, 0, 'идемпотентно')
  })

  const db = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
  db.exec('PRAGMA busy_timeout = 5000;')
  const dbError = (sql: string, ...params: Array<string | number>): string => { try { db.prepare(sql).run(...params); return '' } catch (e) { return String(e) } }
  try {
    await t.check('[M3] данните са непроменени (оферти, история, ledger, журнал, изображения); FK и integrity чисти', () => {
      t.assert(dump(db) === before, 'таблиците са идентични преди и след миграцията')
      t.assertEqual(db.prepare('PRAGMA foreign_key_check').all().length, 0, 'foreign_key_check')
      t.assertEqual(db.prepare('PRAGMA integrity_check').all(), [{ integrity_check: 'ok' }], 'integrity_check')
      t.assertEqual(db.prepare(`SELECT COUNT(*) AS c FROM shop_banner_offer_frequency`).get(), { c: 3 }, 'историята: 3 реда')
    })

    await t.check('[M4] новите тригери: честота свободна при active/scheduled/draft, заключена при stopped; останалото заключено', () => {
      const names = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'shop_banner_offers'`).all() as Array<{ name: string }>).map((x) => x.name).sort()
      t.assert(!names.includes('trg_shop_banner_offers_repeat_locked'), 'старият repeat тригер е премахнат')
      for (const name of ['trg_shop_banner_offers_locked', 'trg_shop_banner_offers_frequency_status_guard', 'trg_shop_banner_offers_frequency_coherent', 'trg_shop_banner_offers_delete_draft_only']) {
        t.assert(names.includes(name), `${name} съществува`)
      }
      t.assertEqual(dbError(`UPDATE shop_banner_offers SET frequency = 'daily', repeat_minutes = NULL WHERE offer_id = ?`, ids['active-hourly']!), '', 'активна: честотата се сменя')
      t.assertEqual(dbError(`UPDATE shop_banner_offers SET frequency = 'every_session' WHERE offer_id = ?`, ids['paused-session']!), '', 'паузирана (active): честотата се сменя')
      t.assertEqual(dbError(`UPDATE shop_banner_offers SET frequency = 'daily' WHERE offer_id = ?`, ids['scheduled-once']!), '', 'насрочена: честотата се сменя')
      t.assertEqual(dbError(`UPDATE shop_banner_offers SET frequency = 'daily' WHERE offer_id = ?`, ids.draft!), '', 'чернова: честотата се сменя')
      t.assert(/shop_promotion_locked/.test(dbError(`UPDATE shop_banner_offers SET frequency = 'daily', repeat_minutes = NULL WHERE offer_id = ?`, ids['stopped-hourly']!)), 'прекратена: честотата е заключена')
      for (const column of ['name', 'coins_amount', 'vip_days', 'price_cents', 'priority', 'image_id', 'starts_at', 'ends_at']) {
        const value = column === 'name' ? "'х'" : column === 'image_id' || column === 'starts_at' || column === 'ends_at' ? 'NULL' : '7777'
        t.assert(/shop_promotion_locked/.test(dbError(`UPDATE shop_banner_offers SET ${column} = ${value} WHERE offer_id = ?`, ids['active-daily']!)), `${column}: остава заключено при активна`)
      }
      t.assert(/shop_promotion_invalid_frequency/.test(dbError(`UPDATE shop_banner_offers SET frequency = 'once_per_profile', repeat_minutes = 60 WHERE offer_id = ?`, ids['active-daily']!)), 'несъгласувана комбинация се отказва')
      // върнато към изходното (за M5)
      db.prepare(`UPDATE shop_banner_offers SET frequency = 'every_session', repeat_minutes = 60 WHERE offer_id = ?`).run(ids['active-hourly']!)
      db.prepare(`UPDATE shop_banner_offers SET frequency = 'every_session' WHERE offer_id = ?`).run(ids['paused-session']!)
      db.prepare(`UPDATE shop_banner_offers SET frequency = 'once_per_profile' WHERE offer_id = ?`).run(ids['scheduled-once']!)
      db.prepare(`UPDATE shop_banner_offers SET frequency = 'daily' WHERE offer_id = ?`).run(ids.draft!)
    })
    const baseline = dump(db)

    await t.check('[M5] върху надградената база store-ът сменя честотата на паузирана и на часова оферта; история/покупки/статус непроменени; журнал', async () => {
      db.close()
      const store = await createShopPromotionStore(dbPath, { getCatalog: () => TEST_CATALOG, now: clock.now })
      try {
        t.assertEqual(store.getBannerOffer(ids['active-hourly']!)?.frequency, 'hourly', 'часовата оферта се чете като hourly (every_session + 60)')
        ok(store.updateBannerOfferFrequency(ids['paused-session']!, 'hourly', ADMIN), 'паузирана → hourly')
        ok(store.updateBannerOfferFrequency(ids['active-hourly']!, 'once_per_profile', ADMIN), 'часова → веднъж')
        ok(store.updateBannerOfferFrequency(ids['scheduled-once']!, 'every_session', ADMIN), 'насрочена → всяка сесия')
        t.assertEqual(store.getBannerOffer(ids['paused-session']!)?.pausedAt !== null, true, 'паузата е запазена')
        t.assertEqual(store.getBannerOffer(ids['paused-session']!)?.frequency, 'hourly', 'паузираната е часова')
        const stats = store.getOfferStats().get(ids['active-hourly']!)
        t.assertEqual([stats?.purchasesCount, stats?.revenueCents], [1, 499], 'покупките/приходът са същите')
        const refused = store.updateBannerOfferFrequency(ids['stopped-hourly']!, 'daily', ADMIN)
        t.assert(!refused.ok && refused.reason === 'locked', 'прекратена: отказ')
      } finally {
        store.close()
      }
      const check = new DatabaseSync(dbPath, { open: true })
      try {
        const noChange = (table: string) => JSON.stringify(check.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all())
        const parsed = JSON.parse(baseline) as Record<string, unknown[]>
        for (const table of ['shop_banner_offer_frequency', 'shop_offer_purchase_ledger', 'shop_promotion_images']) {
          t.assert(noChange(table) === JSON.stringify(parsed[table]), `${table}: непроменена`)
        }
        const events = check.prepare(`SELECT subject_id, payload_json FROM shop_promotion_events WHERE event_type = 'frequency_changed' ORDER BY event_id`).all() as Array<{ subject_id: string; payload_json: string }>
        t.assertEqual(events.length, 3, 'три записа в журнала')
        t.assertEqual(events.map((e) => { const p = JSON.parse(e.payload_json) as { from: string; to: string }; return `${p.from}>${p.to}` }), ['every_session>hourly', 'hourly>once_per_profile', 'once_per_profile>every_session'], 'стара > нова')
      } finally {
        check.close()
      }
    })
    // ═══ Втора стъпка: 20261225_001 върху вече надградената база ═══
    {
      const probe = new DatabaseSync(dbPath, { open: true })
      const withoutNewColumn = (database: DatabaseSync) => JSON.stringify(Object.fromEntries(TABLES.map((table) => [table, (database.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all() as Array<Record<string, unknown>>).map((row) => { const { repeat_on_session: _ignored, ...rest } = row; return rest })])))
      const beforeStep2 = withoutNewColumn(probe)
      const colsBefore = (probe.prepare('PRAGMA table_info(shop_banner_offers)').all() as Array<{ name: string }>).map((c) => c.name)
      probe.close()
      t.assert(!colsBefore.includes('repeat_on_session'), 'колоната още не съществува')
      await cp(join(migrationsSource, SESSION_MIGRATION), join(migrationsDir, SESSION_MIGRATION))
      const applied2 = await ensureServerDatabaseReady({ serverRootOverride: root, databaseFilePathOverride: dbPath })
      await t.check('[M6] runner-ът прилага точно ЕДНА нова миграция (20261225_001); повторно пускане → нищо', async () => {
        t.assertEqual(applied2.appliedCount, 1, 'appliedCount')
        t.assertEqual((await ensureServerDatabaseReady({ serverRootOverride: root, databaseFilePathOverride: dbPath })).appliedCount, 0, 'идемпотентно')
      })
      const after2 = new DatabaseSync(dbPath, { open: true, enableForeignKeyConstraints: true })
      after2.exec('PRAGMA busy_timeout = 5000;')
      const err2 = (sql: string, ...params: Array<string | number>): string => { try { after2.prepare(sql).run(...params); return '' } catch (e) { return String(e) } }
      try {
        await t.check('[M7] данните са непроменени; новата колона е NULL за всички стари редове; FK и integrity чисти', () => {
          t.assert(withoutNewColumn(after2) === beforeStep2, 'таблиците са идентични (без новата колона)')
          t.assertEqual(after2.prepare('SELECT COUNT(*) AS c FROM shop_banner_offers WHERE repeat_on_session IS NOT NULL').get(), { c: 0 }, 'repeat_on_session = NULL навсякъде')
          t.assertEqual(after2.prepare('PRAGMA foreign_key_check').all().length, 0, 'foreign_key_check')
          t.assertEqual(after2.prepare('PRAGMA integrity_check').all(), [{ integrity_check: 'ok' }], 'integrity_check')
        })
        await t.check('[M8] тригерите покриват repeat_on_session: съгласуваност, статус; честотата остава свободна при активна/насрочена', () => {
          const names = (after2.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'shop_banner_offers'`).all() as Array<{ name: string }>).map((x) => x.name)
          for (const name of ['trg_shop_banner_offers_locked', 'trg_shop_banner_offers_frequency_status_guard', 'trg_shop_banner_offers_frequency_coherent', 'trg_shop_banner_offers_delete_draft_only']) t.assert(names.includes(name), `${name} съществува`)
          t.assertEqual(err2(`UPDATE shop_banner_offers SET frequency = 'every_session', repeat_minutes = 60, repeat_on_session = 1 WHERE offer_id = ?`, ids['active-daily']!), '', 'активна: → session_hourly (every_session + 60 + 1)')
          t.assertEqual(err2(`UPDATE shop_banner_offers SET frequency = 'every_session', repeat_minutes = 60, repeat_on_session = 1 WHERE offer_id = ?`, ids['scheduled-once']!), '', 'насрочена: → session_hourly')
          t.assertEqual(err2(`UPDATE shop_banner_offers SET frequency = 'every_session', repeat_minutes = 60, repeat_on_session = 1 WHERE offer_id = ?`, ids.draft!), '', 'чернова: → session_hourly')
          t.assert(/shop_promotion_invalid_frequency/.test(err2(`UPDATE shop_banner_offers SET frequency = 'daily' WHERE offer_id = ?`, ids['active-daily']!)), 'само frequency → daily при repeat_on_session = 1 се отказва')
          t.assert(/shop_promotion_invalid_frequency/.test(err2(`UPDATE shop_banner_offers SET repeat_minutes = NULL WHERE offer_id = ?`, ids['active-daily']!)), 'repeat_minutes = NULL при repeat_on_session = 1 се отказва')
          t.assert(/shop_promotion_invalid_frequency/.test(err2(`UPDATE shop_banner_offers SET frequency = 'daily', repeat_minutes = NULL, repeat_on_session = 1 WHERE offer_id = ?`, ids['paused-session']!)), 'daily + repeat_on_session = 1 се отказва')
          t.assert(/CHECK/.test(err2(`UPDATE shop_banner_offers SET repeat_on_session = 2 WHERE offer_id = ?`, ids['paused-session']!)), 'repeat_on_session е само NULL или 1 (CHECK)')
          t.assertEqual(err2(`UPDATE shop_banner_offers SET frequency = 'daily', repeat_minutes = NULL, repeat_on_session = NULL WHERE offer_id = ?`, ids['active-daily']!), '', 'обратно към daily — валидно')
          t.assert(/shop_promotion_invalid_frequency/.test(err2(`UPDATE shop_banner_offers SET repeat_on_session = 1 WHERE offer_id = ?`, ids['active-daily']!)), 'repeat_on_session = 1 без repeat_minutes = 60 се отказва')
          t.assert(/shop_promotion_locked/.test(err2(`UPDATE shop_banner_offers SET repeat_on_session = NULL WHERE offer_id = ?`, ids['stopped-hourly']!)), 'прекратена: repeat_on_session е заключена')
          t.assert(/shop_promotion_locked/.test(err2(`UPDATE shop_banner_offers SET frequency = 'every_session', repeat_minutes = 60, repeat_on_session = 1 WHERE offer_id = ?`, ids['stopped-hourly']!)), 'прекратена: не става session_hourly')
          t.assert(/shop_promotion_locked/.test(err2(`UPDATE shop_banner_offers SET price_cents = 7777 WHERE offer_id = ?`, ids['active-daily']!)), 'цената остава заключена')
          after2.prepare(`UPDATE shop_banner_offers SET frequency = 'every_session', repeat_minutes = NULL, repeat_on_session = NULL WHERE offer_id = ?`).run(ids['scheduled-once']!)
          after2.prepare(`UPDATE shop_banner_offers SET frequency = 'daily', repeat_minutes = NULL, repeat_on_session = NULL WHERE offer_id = ?`).run(ids.draft!)
        })
      } finally {
        after2.close()
      }
      await t.check('[M9] store върху надградената база: „При всяка сесия и на всеки час“ се кодира/чете; стар „На всеки час“ остава hourly; история/покупки непроменени', async () => {
        const before9 = new DatabaseSync(dbPath, { open: true })
        const historyBefore = JSON.stringify(before9.prepare('SELECT * FROM shop_banner_offer_frequency ORDER BY 1, 2').all())
        const ledgerBefore = JSON.stringify(before9.prepare('SELECT * FROM shop_offer_purchase_ledger ORDER BY 1').all())
        before9.close()
        const store = await createShopPromotionStore(dbPath, { getCatalog: () => TEST_CATALOG, now: clock.now })
        try {
          t.assertEqual(store.getBannerOffer(ids['paused-session']!)?.frequency, 'hourly', 'стар „На всеки час“ (every_session + 60, без флаг) остава hourly')
          ok(store.updateBannerOfferFrequency(ids['active-daily']!, 'session_hourly', ADMIN), 'активна → session_hourly')
          t.assertEqual(store.getBannerOffer(ids['active-daily']!)?.frequency, 'session_hourly', 'чете се като session_hourly')
          ok(store.updateBannerOfferFrequency(ids['active-daily']!, 'hourly', ADMIN), 'session_hourly → hourly')
          t.assertEqual(store.getBannerOffer(ids['active-daily']!)?.frequency, 'hourly', 'hourly (флагът е изчистен)')
          ok(store.updateBannerOfferFrequency(ids['active-daily']!, 'session_hourly', ADMIN), 'hourly → session_hourly')
          const copy = ok(store.duplicateBannerOffer(ids['active-daily']!, ADMIN), 'дублиране')
          t.assertEqual(copy.frequency, 'session_hourly', 'дублирането запазва честотата')
          const draft = ok(store.createBannerOffer({ name: 'нова', coinsAmount: 1, vipDays: 0, priceCents: 100, frequency: 'session_hourly' }, ADMIN), 'създаване със session_hourly')
          t.assertEqual(draft.frequency, 'session_hourly', 'създаване със 5-ата честота')
          ok(store.updateBannerOffer(draft.offerId, { name: 'нова', coinsAmount: 1, vipDays: 0, priceCents: 100, frequency: 'daily' }, ADMIN), 'чернова → daily')
          t.assertEqual(store.getBannerOffer(draft.offerId)?.frequency, 'daily', 'пълният редактор изчиства флага')
          const stats = store.getOfferStats().get(ids['active-hourly']!)
          t.assertEqual([stats?.purchasesCount, stats?.revenueCents], [1, 499], 'покупките/приходът са същите')
        } finally {
          store.close()
        }
        const after9 = new DatabaseSync(dbPath, { open: true })
        try {
          t.assertEqual(JSON.stringify(after9.prepare('SELECT * FROM shop_banner_offer_frequency ORDER BY 1, 2').all()), historyBefore, 'историята last_shown_at е непроменена')
          t.assertEqual(JSON.stringify(after9.prepare('SELECT * FROM shop_offer_purchase_ledger ORDER BY 1').all()), ledgerBefore, 'ledger е непроменен')
          const row = after9.prepare('SELECT frequency, repeat_minutes, repeat_on_session FROM shop_banner_offers WHERE offer_id = ?').get(ids['active-daily']!) as Record<string, unknown>
          t.assertEqual(row, { frequency: 'every_session', repeat_minutes: 60, repeat_on_session: 1 }, 'в базата: every_session + 60 + 1')
        } finally {
          after9.close()
        }
      })
    }
  } finally {
    try { db.close() } catch { /* вече затворена */ }
  }
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
}

t.finish()

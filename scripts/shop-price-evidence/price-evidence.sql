-- Само за ЧЕТЕНЕ. Доказателства за цените в магазина (жълтици, VIP, пакети) преди
-- активиране на „Празнични оферти“. Работи върху ТЕКУЩАТА production схема
-- (5b3c2b43): не ползва нито една колона/таблица от промоциите.
--
-- Ползване: виж README.md (sqlite3 -readonly ИЛИ run-readonly-sql.mjs).
-- Секциите са маркирани с "-- @@ име" — runner-ът ги изпълнява една по една.
-- Всички часове са UTC ('YYYY-MM-DD HH:MM:SS', както CURRENT_TIMESTAMP в SQLite).
--
-- ВАЖНО за четене на резултата:
--   * updated_at е моментът на ПОСЛЕДНИЯ запис на реда (не история).
--   * Липсата на покупки НЕ доказва непроменена цена; покупките са само точки
--     „цената P е била в сила към T“.

PRAGMA query_only = ON;

-- @@ 0_sanity: версия, режим „само четене“, дали промоциите още не са внедрени
SELECT sqlite_version() AS sqlite_version,
       datetime('now') AS now_utc,
       (SELECT COUNT(*) FROM server_migrations WHERE filename LIKE '20261217_%' OR filename LIKE '20261220_%') AS shop_promotion_migrations_applied,
       (SELECT COUNT(*) FROM sqlite_master WHERE name = 'shop_price_history') AS has_price_history_table;

-- @@ 1_current: текуща цена, съдържание и updated_at за всички продукти
-- (VIP цените са в admin_settings; липсващ ред = важи кодовата стойност 789/3989/6989)
WITH vip(product_id, setting_key, days, code_default_cents) AS (
  VALUES ('vip_30',  'vip_price_30_days_cents',  30,  789),
         ('vip_180', 'vip_price_180_days_cents', 180, 3989),
         ('vip_365', 'vip_price_365_days_cents', 365, 6989)
)
SELECT category, product_id, package_key, title, price_cents, currency, coins, vip_days, status,
       updated_at,
       CAST(julianday('now') - julianday(updated_at) AS INTEGER) AS days_since_update,
       CASE WHEN updated_at IS NOT NULL AND updated_at <= datetime('now', '-30 days') THEN 'yes' ELSE 'NO' END
         AS not_written_for_30d_indication_only
FROM (
  SELECT 'coins' AS category, package_id AS product_id, package_key, title, price_cents, currency,
         yellow_coins_amount AS coins, 0 AS vip_days, status, updated_at
    FROM coin_packages
  UNION ALL
  SELECT 'bundle', package_id, package_key, title, price_cents, currency,
         yellow_coins_amount, vip_days, status, updated_at
    FROM shop_bundle_packages
  UNION ALL
  SELECT 'vip', v.product_id, v.setting_key, 'VIP ' || v.days || ' дни',
         COALESCE(CAST(s.setting_value AS INTEGER), v.code_default_cents), 'EUR', 0, v.days,
         CASE WHEN s.setting_key IS NULL THEN 'default-in-code' ELSE 'active' END, s.updated_at
    FROM vip v LEFT JOIN admin_settings s ON s.setting_key = v.setting_key
)
ORDER BY category, price_cents, product_id;

-- @@ 2_paid_prices_30d: всички различни цени, по които е ПЛАТЕНО през последните 30 дни
SELECT category, product_id, package_key, price_cents, currency, coins, vip_days,
       COUNT(*) AS paid_purchases, MIN(created_at) AS first_created_at, MAX(created_at) AS last_created_at
FROM (
  SELECT 'coins' AS category,
         COALESCE(package_id, '(изтрит) ' || package_key_snapshot) AS product_id,
         package_key_snapshot AS package_key, price_cents, currency,
         yellow_coins_amount AS coins, 0 AS vip_days, created_at
    FROM coin_purchase_ledger
   WHERE status = 'paid' AND created_at >= datetime('now', '-30 days')
  UNION ALL
  SELECT 'vip', package_id, package_id, price_cents_snapshot, currency, 0, days_snapshot, created_at
    FROM vip_purchase_ledger
   WHERE status = 'paid' AND created_at >= datetime('now', '-30 days')
  UNION ALL
  SELECT 'bundle', COALESCE(package_id, '(изтрит) ' || package_key_snapshot),
         package_key_snapshot, price_cents, currency, yellow_coins_amount, vip_days_snapshot, created_at
    FROM bundle_purchase_ledger
   WHERE status = 'paid' AND created_at >= datetime('now', '-30 days')
)
GROUP BY category, product_id, package_key, price_cents, currency, coins, vip_days
ORDER BY category, product_id, price_cents;

-- @@ 3_per_product_summary: по продукт — текуща цена + updated_at срещу платените цени за 30 дни
-- evidence_of_change = 'YES' → в прозореца има покупка по цена, различна от текущата
-- (ДОКАЗАТЕЛСТВО за смяна; обратното НЕ е доказателство за липса на смяна).
WITH vip(product_id, setting_key, days, code_default_cents) AS (
  VALUES ('vip_30',  'vip_price_30_days_cents',  30,  789),
         ('vip_180', 'vip_price_180_days_cents', 180, 3989),
         ('vip_365', 'vip_price_365_days_cents', 365, 6989)
),
cur AS (
  SELECT 'coins' AS category, package_id AS product_id, price_cents, yellow_coins_amount AS coins, 0 AS vip_days, updated_at
    FROM coin_packages
  UNION ALL
  SELECT 'bundle', package_id, price_cents, yellow_coins_amount, vip_days, updated_at FROM shop_bundle_packages
  UNION ALL
  SELECT 'vip', v.product_id, COALESCE(CAST(s.setting_value AS INTEGER), v.code_default_cents), 0, v.days, s.updated_at
    FROM vip v LEFT JOIN admin_settings s ON s.setting_key = v.setting_key
),
bought AS (
  SELECT 'coins' AS category, package_id AS product_id, price_cents, yellow_coins_amount AS coins, 0 AS vip_days
    FROM coin_purchase_ledger WHERE status = 'paid' AND created_at >= datetime('now', '-30 days') AND package_id IS NOT NULL
  UNION ALL
  SELECT 'vip', package_id, price_cents_snapshot, 0, days_snapshot
    FROM vip_purchase_ledger WHERE status = 'paid' AND created_at >= datetime('now', '-30 days')
  UNION ALL
  SELECT 'bundle', package_id, price_cents, yellow_coins_amount, vip_days_snapshot
    FROM bundle_purchase_ledger WHERE status = 'paid' AND created_at >= datetime('now', '-30 days') AND package_id IS NOT NULL
)
SELECT c.category, c.product_id, c.price_cents AS current_price_cents, c.coins AS current_coins, c.vip_days AS current_vip_days,
       c.updated_at,
       COUNT(b.price_cents) AS paid_purchases_30d,
       COUNT(DISTINCT b.price_cents) AS distinct_paid_prices_30d,
       MIN(b.price_cents) AS min_paid_price, MAX(b.price_cents) AS max_paid_price,
       GROUP_CONCAT(DISTINCT b.price_cents) AS paid_prices,
       CASE WHEN SUM(CASE WHEN b.price_cents <> c.price_cents OR b.coins <> c.coins OR b.vip_days <> c.vip_days THEN 1 ELSE 0 END) > 0
            THEN 'YES' ELSE 'no' END AS evidence_of_change
FROM cur c LEFT JOIN bought b ON b.category = c.category AND b.product_id = c.product_id
GROUP BY c.category, c.product_id, c.price_cents, c.coins, c.vip_days, c.updated_at
ORDER BY c.category, c.product_id;

-- @@ 4_offered_prices_30d: цените, на които са СТАРТИРАНИ покупки (всички статуси) — какво е виждал купувачът
SELECT category, product_id, price_cents, currency, status, COUNT(*) AS purchases,
       MIN(created_at) AS first_created_at, MAX(created_at) AS last_created_at
FROM (
  SELECT 'coins' AS category, COALESCE(package_id, '(изтрит) ' || package_key_snapshot) AS product_id, price_cents, currency, status, created_at
    FROM coin_purchase_ledger WHERE created_at >= datetime('now', '-30 days')
  UNION ALL
  SELECT 'vip', package_id, price_cents_snapshot, currency, status, created_at
    FROM vip_purchase_ledger WHERE created_at >= datetime('now', '-30 days')
  UNION ALL
  SELECT 'bundle', COALESCE(package_id, '(изтрит) ' || package_key_snapshot), price_cents, currency, status, created_at
    FROM bundle_purchase_ledger WHERE created_at >= datetime('now', '-30 days')
)
GROUP BY category, product_id, price_cents, currency, status
ORDER BY category, product_id, price_cents, status;

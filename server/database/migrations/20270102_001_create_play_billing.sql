-- Google Play Billing v1 (Android) — адитивна миграция: каталог на Play продуктите + идемпотентност по purchase token.
--
-- НЕ променя съществуващи таблици: coin/vip/bundle ledger-ите вече имат колона `provider`; Play покупките ги ползват с
-- provider='google_play' и синтетичен provider_checkout_session_id = 'play:<play_purchase_id>'. Тук няма seed данни —
-- продуктите (ID, съдържание, бонуси) се въвеждат оперативно; никакви цени не се измислят в кода.

CREATE TABLE IF NOT EXISTS play_products (
  -- Стабилен идентификатор на Play продукта: НЕ съдържа цена (pika_vip_30, pika_coin_<съдържание>, pika_bundle_<съдържание>).
  product_id TEXT PRIMARY KEY CHECK (
    length(product_id) BETWEEN 8 AND 64
    AND product_id GLOB 'pika_[a-z0-9_]*'
    AND product_id NOT GLOB '*[^a-z0-9_]*'
  ),
  product_kind TEXT NOT NULL CHECK (product_kind IN ('coin', 'vip', 'bundle')),
  -- coin/bundle: ключът на пакета (снимка в ledger-а: package_key_snapshot); vip: vip_30 | vip_180 | vip_365.
  package_ref TEXT NOT NULL CHECK (trim(package_ref) <> ''),
  title TEXT NOT NULL CHECK (trim(title) <> ''),
  yellow_coins_amount INTEGER NOT NULL DEFAULT 0 CHECK (yellow_coins_amount >= 0),
  vip_days INTEGER NOT NULL DEFAULT 0 CHECK (vip_days >= 0),
  -- Каталожна EUR цена за отчети/снимка в ledger-а. Реално таксуваното се определя от Play (локална валута).
  reference_price_cents INTEGER NOT NULL CHECK (reference_price_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'EUR',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (
    (product_kind = 'coin' AND yellow_coins_amount > 0 AND vip_days = 0)
    OR (product_kind = 'vip' AND vip_days > 0 AND yellow_coins_amount = 0 AND package_ref IN ('vip_30', 'vip_180', 'vip_365'))
    OR (product_kind = 'bundle' AND yellow_coins_amount > 0 AND vip_days > 0)
  )
);

CREATE TABLE IF NOT EXISTS play_purchases (
  -- UUID. Същата стойност е: obfuscatedProfileId в Play, purchase_id на ledger реда и суфикс на 'play:<id>'.
  play_purchase_id TEXT PRIMARY KEY,
  profile_id TEXT NULL REFERENCES profiles(profile_id) ON DELETE SET NULL,
  -- Непроменима снимка на собственика: проверката „чий е токенът“ остава вярна и ако профилът бъде изтрит.
  profile_id_snapshot TEXT NOT NULL,
  product_id TEXT NOT NULL REFERENCES play_products(product_id),
  product_kind TEXT NOT NULL CHECK (product_kind IN ('coin', 'vip', 'bundle')),
  -- HMAC на профила (без лични данни); подава се към Play като obfuscatedAccountId и се сверява при verify.
  obfuscated_account_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'prepared' CHECK (state IN ('prepared', 'pending', 'credited', 'rejected', 'voided')),
  -- Идемпотентност: един токен/поръчка принадлежи на най-много един ред.
  purchase_token TEXT UNIQUE,
  order_id TEXT UNIQUE,
  test_purchase INTEGER NOT NULL DEFAULT 0 CHECK (test_purchase IN (0, 1)),
  region_code TEXT,
  credited_at TEXT,
  consumed_at TEXT,
  voided_at TEXT,
  consume_attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_play_purchases_profile_state
  ON play_purchases(profile_id_snapshot, state);

-- Кредитирани, но още неконсумирани покупки (reconciliation в рамките на срока на Play).
CREATE INDEX IF NOT EXISTS idx_play_purchases_unconsumed
  ON play_purchases(state, consumed_at)
  WHERE state = 'credited' AND consumed_at IS NULL;

PRAGMA foreign_keys = ON;

-- „Празнични оферти“, Етап 1 — DB основа.
--
-- Два независими модула:
--   A. Намаления в магазина (shop_discount_campaigns + shop_discount_rules);
--   B. Специални банер оферти (shop_banner_offers).
-- Плюс: изображения (BLOB в базата — резервно копие заедно с нея и НИКАКЪВ
-- публичен файлов път), административен журнал, история на цените,
-- честота на показване на банерите и финансов регистър за покупките на
-- банер оферти (използва се от Етап 2; в Етап 1 никой не пише в него).
--
-- Всички времена са UTC ISO низове (YYYY-MM-DDTHH:MM:SS.sssZ) — сравнението на
-- низове е хронологично. Europe/Sofia се прилага само при представяне.
-- Парите са цели евроцентове. Минималната продажна цена е 50 цента (Stripe
-- минимум за EUR); процентът е цяло число 1..90.
--
-- Обикновените цени (coin_packages, admin_settings, shop_bundle_packages) НЕ
-- се презаписват от тази система.

-- ─── Изображения ───────────────────────────────────────────────────────────
-- Съхранени като обработен WebP (прозрачността е запазена). Достъпът е САМО
-- през удостоверен Node маршрут; в публична директория няма копие (nginx
-- сервира /uploads/ директно от диска, затова файловата система не е
-- подходящо място за непубликувани изображения).
CREATE TABLE IF NOT EXISTS shop_promotion_images (
  image_id TEXT PRIMARY KEY,
  content BLOB NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'image/webp' CHECK (content_type = 'image/webp'),
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  created_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_shop_promotion_images_immutable
BEFORE UPDATE ON shop_promotion_images
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_image_immutable');
END;

-- ─── A. Намаления в магазина ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS shop_discount_campaigns (
  campaign_id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (
    status IN ('draft', 'scheduled', 'active', 'finished', 'stopped')
  ),
  -- NULL начало = стартира веднага при активиране; NULL край = безсрочна.
  starts_at TEXT NULL,
  ends_at TEXT NULL,
  image_id TEXT NULL REFERENCES shop_promotion_images(image_id),
  -- Моментът, в който стана публично активна. NULL = никога не е била
  -- публична (само такава може да се върне в чернова / изтрие).
  started_at TEXT NULL,
  finished_at TEXT NULL,
  archived_at TEXT NULL,
  duplicated_from_id TEXT NULL,
  created_by_profile_id TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at),
  CHECK (archived_at IS NULL OR status IN ('finished', 'stopped'))
);

CREATE INDEX IF NOT EXISTS idx_shop_discount_campaigns_status
  ON shop_discount_campaigns(status, starts_at);

-- Най-много една активна кампания за намаления (DB ниво, race-proof).
CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_discount_campaigns_single_active
  ON shop_discount_campaigns(status)
  WHERE status = 'active';

-- Правила: общ процент (global), процент по категория (category), процент /
-- ръчна крайна цена / изключване за конкретен продукт (product). Един ред на
-- обхват; приоритетът се прилага при изчислението (ръчна цена > процент на
-- продукт > процент на категория > общ процент; изключеният не получава
-- намаление).
CREATE TABLE IF NOT EXISTS shop_discount_rules (
  rule_id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES shop_discount_campaigns(campaign_id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('global', 'category', 'product')),
  category TEXT NULL CHECK (category IS NULL OR category IN ('coins', 'vip', 'bundle')),
  product_id TEXT NULL CHECK (product_id IS NULL OR length(product_id) BETWEEN 1 AND 96),
  percent INTEGER NULL CHECK (percent IS NULL OR percent BETWEEN 1 AND 90),
  fixed_price_cents INTEGER NULL CHECK (fixed_price_cents IS NULL OR fixed_price_cents >= 50),
  excluded INTEGER NOT NULL DEFAULT 0 CHECK (excluded IN (0, 1)),
  CHECK (
    (scope = 'global'
      AND category IS NULL AND product_id IS NULL
      AND percent IS NOT NULL AND fixed_price_cents IS NULL AND excluded = 0)
    OR (scope = 'category'
      AND category IS NOT NULL AND product_id IS NULL
      AND percent IS NOT NULL AND fixed_price_cents IS NULL AND excluded = 0)
    OR (scope = 'product'
      AND category IS NOT NULL AND product_id IS NOT NULL
      AND (
        (excluded = 1 AND percent IS NULL AND fixed_price_cents IS NULL)
        OR (excluded = 0 AND (percent IS NOT NULL OR fixed_price_cents IS NOT NULL))
      ))
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_discount_rules_scope_unique
  ON shop_discount_rules(campaign_id, scope, ifnull(category, ''), ifnull(product_id, ''));

-- ─── B. Банер оферти ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS shop_banner_offers (
  offer_id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (
    status IN ('draft', 'scheduled', 'active', 'finished', 'stopped')
  ),
  coins_amount INTEGER NOT NULL DEFAULT 0 CHECK (coins_amount >= 0 AND coins_amount <= 1000000000),
  vip_days INTEGER NOT NULL DEFAULT 0 CHECK (vip_days >= 0 AND vip_days <= 3650),
  price_cents INTEGER NOT NULL CHECK (price_cents >= 50 AND price_cents <= 10000000),
  currency TEXT NOT NULL DEFAULT 'EUR' CHECK (currency = 'EUR'),
  -- По-малко число = показва се по-рано.
  priority INTEGER NOT NULL DEFAULT 100 CHECK (priority BETWEEN 1 AND 1000),
  frequency TEXT NOT NULL DEFAULT 'daily' CHECK (
    frequency IN ('once_per_profile', 'daily', 'every_session')
  ),
  starts_at TEXT NULL,
  ends_at TEXT NULL,
  image_id TEXT NULL REFERENCES shop_promotion_images(image_id),
  started_at TEXT NULL,
  finished_at TEXT NULL,
  archived_at TEXT NULL,
  duplicated_from_id TEXT NULL,
  created_by_profile_id TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (coins_amount > 0 OR vip_days > 0),
  CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at),
  CHECK (archived_at IS NULL OR status IN ('finished', 'stopped')),
  -- Банерът е само готово изображение: без него оферта не може да напусне
  -- чернова.
  CHECK (status = 'draft' OR image_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_shop_banner_offers_status
  ON shop_banner_offers(status, priority, created_at);

-- Честота на показване: по профил и оферта. Пази се само последният момент
-- на показване — НЕ е статистика (няма броячи, няма клик/конверсия).
-- „При всяка нова сесия“ не пише тук изобщо.
CREATE TABLE IF NOT EXISTS shop_banner_offer_frequency (
  profile_id TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
  offer_id TEXT NOT NULL REFERENCES shop_banner_offers(offer_id) ON DELETE CASCADE,
  last_shown_at TEXT NOT NULL,
  PRIMARY KEY (profile_id, offer_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_shop_banner_offer_frequency_offer
  ON shop_banner_offer_frequency(offer_id);

-- ─── Заключване на конфигурацията (защита в дълбочина) ─────────────────────
-- Само чернови се редактират; само чернови се изтриват. Жизненият цикъл
-- (status, started_at, finished_at, archived_at, updated_at) остава свободен.
CREATE TRIGGER IF NOT EXISTS trg_shop_discount_campaigns_locked
BEFORE UPDATE OF name, starts_at, ends_at, image_id, duplicated_from_id, created_by_profile_id, created_at
ON shop_discount_campaigns
WHEN OLD.status <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_locked');
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_discount_campaigns_delete_draft_only
BEFORE DELETE ON shop_discount_campaigns
WHEN OLD.status <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_delete_draft_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_discount_rules_locked_insert
BEFORE INSERT ON shop_discount_rules
WHEN (SELECT status FROM shop_discount_campaigns WHERE campaign_id = NEW.campaign_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_locked');
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_discount_rules_locked_update
BEFORE UPDATE ON shop_discount_rules
WHEN (SELECT status FROM shop_discount_campaigns WHERE campaign_id = OLD.campaign_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_locked');
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_discount_rules_locked_delete
BEFORE DELETE ON shop_discount_rules
WHEN (SELECT status FROM shop_discount_campaigns WHERE campaign_id = OLD.campaign_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_locked');
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_banner_offers_locked
BEFORE UPDATE OF name, coins_amount, vip_days, price_cents, currency, priority, frequency, starts_at, ends_at, image_id, duplicated_from_id, created_by_profile_id, created_at
ON shop_banner_offers
WHEN OLD.status <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_locked');
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_banner_offers_delete_draft_only
BEFORE DELETE ON shop_banner_offers
WHEN OLD.status <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_delete_draft_only');
END;

-- ─── Административен журнал ────────────────────────────────────────────────
-- Модел: campaign_events. Няма FK към профилите — журналът пази и името на
-- администратора (snapshot), и преживява изтриването на профила.
CREATE TABLE IF NOT EXISTS shop_promotion_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('discount_campaign', 'banner_offer')),
  subject_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('admin', 'system')),
  actor_profile_id TEXT NULL,
  actor_display_name TEXT NULL,
  payload_json TEXT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shop_promotion_events_subject
  ON shop_promotion_events(subject_type, subject_id, event_id);

CREATE INDEX IF NOT EXISTS idx_shop_promotion_events_created
  ON shop_promotion_events(created_at);

-- ─── История на цените ─────────────────────────────────────────────────────
-- Започва от момента на тази миграция (редове 'baseline') — НЕ се измисля
-- ретроактивна история. Всяка следваща промяна на редовна цена / количество /
-- заглавие / наличност се записва автоматично от тригерите по-долу, без
-- значение през кой код е направена. Промоционалните периоди добавят
-- 'promotion_start' (с продажната цена) и 'promotion_end' от приложението.
-- content_json пази съдържанието на продукта към момента на цената
-- ({title, coins, vipDays}) — нужно, когато количеството се променя без
-- промяна на цената (напр. кампания с повече жълтици на същата цена).
CREATE TABLE IF NOT EXISTS shop_price_history (
  history_id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL CHECK (category IN ('coins', 'vip', 'bundle')),
  product_id TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (
    event_kind IN ('baseline', 'regular_change', 'promotion_start', 'promotion_end')
  ),
  regular_price_cents INTEGER NOT NULL CHECK (regular_price_cents >= 0),
  sale_price_cents INTEGER NULL CHECK (sale_price_cents IS NULL OR sale_price_cents >= 0),
  currency TEXT NOT NULL,
  content_json TEXT NOT NULL,
  is_available INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
  promotion_id TEXT NULL,
  recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shop_price_history_product
  ON shop_price_history(category, product_id, history_id);

CREATE INDEX IF NOT EXISTS idx_shop_price_history_recorded
  ON shop_price_history(recorded_at);

-- Начално състояние (honest start of history).
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT
  'coins', package_id, 'baseline', price_cents, NULL, currency,
  json_object('title', title, 'coins', yellow_coins_amount, 'vipDays', 0),
  CASE WHEN status = 'active' THEN 1 ELSE 0 END, NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM coin_packages;

INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT
  'bundle', package_id, 'baseline', price_cents, NULL, currency,
  json_object('title', title, 'coins', yellow_coins_amount, 'vipDays', vip_days),
  CASE WHEN status = 'active' THEN 1 ELSE 0 END, NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM shop_bundle_packages;

-- VIP цените живеят в admin_settings; при липсващ ред — стойностите по
-- подразбиране от adminSettingsStore (789 / 3989 / 6989).
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT
  'vip', 'vip_30', 'baseline',
  COALESCE((SELECT CAST(setting_value AS INTEGER) FROM admin_settings WHERE setting_key = 'vip_price_30_days_cents'), 789),
  NULL, 'EUR', json_object('title', 'VIP 30 дни', 'coins', 0, 'vipDays', 30), 1, NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now');

INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT
  'vip', 'vip_180', 'baseline',
  COALESCE((SELECT CAST(setting_value AS INTEGER) FROM admin_settings WHERE setting_key = 'vip_price_180_days_cents'), 3989),
  NULL, 'EUR', json_object('title', 'VIP 180 дни', 'coins', 0, 'vipDays', 180), 1, NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now');

INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT
  'vip', 'vip_365', 'baseline',
  COALESCE((SELECT CAST(setting_value AS INTEGER) FROM admin_settings WHERE setting_key = 'vip_price_365_days_cents'), 6989),
  NULL, 'EUR', json_object('title', 'VIP 365 дни', 'coins', 0, 'vipDays', 365), 1, NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now');

-- Автоматично записване на промените на редовните цени.
CREATE TRIGGER IF NOT EXISTS trg_shop_price_history_coin_insert
AFTER INSERT ON coin_packages
BEGIN
  INSERT INTO shop_price_history (
    category, product_id, event_kind, regular_price_cents, sale_price_cents,
    currency, content_json, is_available, promotion_id, recorded_at
  ) VALUES (
    'coins', NEW.package_id, 'regular_change', NEW.price_cents, NULL, NEW.currency,
    json_object('title', NEW.title, 'coins', NEW.yellow_coins_amount, 'vipDays', 0),
    CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END, NULL,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_price_history_coin_update
AFTER UPDATE ON coin_packages
WHEN OLD.price_cents <> NEW.price_cents
  OR OLD.yellow_coins_amount <> NEW.yellow_coins_amount
  OR OLD.title <> NEW.title
  OR OLD.currency <> NEW.currency
  OR OLD.status <> NEW.status
BEGIN
  INSERT INTO shop_price_history (
    category, product_id, event_kind, regular_price_cents, sale_price_cents,
    currency, content_json, is_available, promotion_id, recorded_at
  ) VALUES (
    'coins', NEW.package_id, 'regular_change', NEW.price_cents, NULL, NEW.currency,
    json_object('title', NEW.title, 'coins', NEW.yellow_coins_amount, 'vipDays', 0),
    CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END, NULL,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_price_history_bundle_insert
AFTER INSERT ON shop_bundle_packages
BEGIN
  INSERT INTO shop_price_history (
    category, product_id, event_kind, regular_price_cents, sale_price_cents,
    currency, content_json, is_available, promotion_id, recorded_at
  ) VALUES (
    'bundle', NEW.package_id, 'regular_change', NEW.price_cents, NULL, NEW.currency,
    json_object('title', NEW.title, 'coins', NEW.yellow_coins_amount, 'vipDays', NEW.vip_days),
    CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END, NULL,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_price_history_bundle_update
AFTER UPDATE ON shop_bundle_packages
WHEN OLD.price_cents <> NEW.price_cents
  OR OLD.yellow_coins_amount <> NEW.yellow_coins_amount
  OR OLD.vip_days <> NEW.vip_days
  OR OLD.title <> NEW.title
  OR OLD.currency <> NEW.currency
  OR OLD.status <> NEW.status
BEGIN
  INSERT INTO shop_price_history (
    category, product_id, event_kind, regular_price_cents, sale_price_cents,
    currency, content_json, is_available, promotion_id, recorded_at
  ) VALUES (
    'bundle', NEW.package_id, 'regular_change', NEW.price_cents, NULL, NEW.currency,
    json_object('title', NEW.title, 'coins', NEW.yellow_coins_amount, 'vipDays', NEW.vip_days),
    CASE WHEN NEW.status = 'active' THEN 1 ELSE 0 END, NULL,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_price_history_vip_insert
AFTER INSERT ON admin_settings
WHEN NEW.setting_key IN ('vip_price_30_days_cents', 'vip_price_180_days_cents', 'vip_price_365_days_cents')
BEGIN
  INSERT INTO shop_price_history (
    category, product_id, event_kind, regular_price_cents, sale_price_cents,
    currency, content_json, is_available, promotion_id, recorded_at
  ) VALUES (
    'vip',
    CASE NEW.setting_key
      WHEN 'vip_price_30_days_cents' THEN 'vip_30'
      WHEN 'vip_price_180_days_cents' THEN 'vip_180'
      ELSE 'vip_365' END,
    'regular_change', CAST(NEW.setting_value AS INTEGER), NULL, 'EUR',
    json_object(
      'title', CASE NEW.setting_key
        WHEN 'vip_price_30_days_cents' THEN 'VIP 30 дни'
        WHEN 'vip_price_180_days_cents' THEN 'VIP 180 дни'
        ELSE 'VIP 365 дни' END,
      'coins', 0,
      'vipDays', CASE NEW.setting_key
        WHEN 'vip_price_30_days_cents' THEN 30
        WHEN 'vip_price_180_days_cents' THEN 180
        ELSE 365 END
    ),
    1, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_price_history_vip_update
AFTER UPDATE ON admin_settings
WHEN NEW.setting_key IN ('vip_price_30_days_cents', 'vip_price_180_days_cents', 'vip_price_365_days_cents')
  AND OLD.setting_value <> NEW.setting_value
BEGIN
  INSERT INTO shop_price_history (
    category, product_id, event_kind, regular_price_cents, sale_price_cents,
    currency, content_json, is_available, promotion_id, recorded_at
  ) VALUES (
    'vip',
    CASE NEW.setting_key
      WHEN 'vip_price_30_days_cents' THEN 'vip_30'
      WHEN 'vip_price_180_days_cents' THEN 'vip_180'
      ELSE 'vip_365' END,
    'regular_change', CAST(NEW.setting_value AS INTEGER), NULL, 'EUR',
    json_object(
      'title', CASE NEW.setting_key
        WHEN 'vip_price_30_days_cents' THEN 'VIP 30 дни'
        WHEN 'vip_price_180_days_cents' THEN 'VIP 180 дни'
        ELSE 'VIP 365 дни' END,
      'coins', 0,
      'vipDays', CASE NEW.setting_key
        WHEN 'vip_price_30_days_cents' THEN 30
        WHEN 'vip_price_180_days_cents' THEN 180
        ELSE 365 END
    ),
    1, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  );
END;

-- ─── Финансов регистър на банер офертите (за Етап 2) ───────────────────────
-- Огледало на bundle_purchase_ledger: моментна снимка на цената и
-- съдържанието; кредитирането е в една транзакция с CAS pending → paid.
-- Историята оцелява при изтриване на профила (profile_id → NULL +
-- deleted_profile_id_snapshot). Оферта с покупки не може да се изтрие
-- (offer_id без ON DELETE действие + само чернови се изтриват).
CREATE TABLE IF NOT EXISTS shop_offer_purchase_ledger (
  purchase_id TEXT PRIMARY KEY,
  profile_id TEXT NULL REFERENCES profiles(profile_id) ON DELETE SET NULL,
  deleted_profile_id_snapshot TEXT NULL,
  offer_id TEXT NOT NULL REFERENCES shop_banner_offers(offer_id),
  offer_name_snapshot TEXT NOT NULL,
  yellow_coins_amount INTEGER NOT NULL CHECK (yellow_coins_amount >= 0),
  vip_days_snapshot INTEGER NOT NULL CHECK (vip_days_snapshot >= 0),
  price_cents INTEGER NOT NULL CHECK (price_cents >= 50),
  currency TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'stripe',
  provider_checkout_session_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'paid', 'canceled', 'failed')
  ),
  credited_at TEXT NULL,
  vip_grant_id TEXT NULL REFERENCES vip_grants(grant_id) ON DELETE SET NULL,
  stripe_payment_intent_id TEXT NULL,
  stripe_charge_id TEXT NULL,
  payment_method_type TEXT NULL,
  wallet_type TEXT NULL,
  card_brand TEXT NULL,
  card_last4 TEXT NULL,
  card_country TEXT NULL,
  hidden_at TEXT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (yellow_coins_amount > 0 OR vip_days_snapshot > 0)
);

CREATE INDEX IF NOT EXISTS idx_shop_offer_purchase_ledger_profile
  ON shop_offer_purchase_ledger(profile_id, created_at);

CREATE INDEX IF NOT EXISTS idx_shop_offer_purchase_ledger_offer
  ON shop_offer_purchase_ledger(offer_id, status);

CREATE INDEX IF NOT EXISTS idx_shop_offer_purchase_ledger_status
  ON shop_offer_purchase_ledger(status, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_offer_purchase_ledger_pending_offer
  ON shop_offer_purchase_ledger(profile_id, offer_id)
  WHERE status = 'pending' AND hidden_at IS NULL;

-- Свързване на платения VIP grant с покупката на оферта (огледало на
-- vip_grants.bundle_purchase_id; най-много един grant на покупка).
ALTER TABLE vip_grants ADD COLUMN offer_purchase_id TEXT NULL
  REFERENCES shop_offer_purchase_ledger(purchase_id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_vip_grants_offer_purchase_id_once
  ON vip_grants(offer_purchase_id)
  WHERE reason = 'purchase' AND offer_purchase_id IS NOT NULL;

-- ─── Следа на намалението в съществуващите регистри ────────────────────────
-- Само нови NULL-able колони: стойностите се попълват в Етап 2, когато
-- checkout започне да използва ценовото ядро. promotion_id = коя кампания е
-- определила цената; regular_price_cents = редовната цена към момента.
-- Непопълнен (NULL) = покупка по редовна цена (всички досегашни).
ALTER TABLE coin_purchase_ledger ADD COLUMN promotion_id TEXT NULL
  REFERENCES shop_discount_campaigns(campaign_id);
ALTER TABLE coin_purchase_ledger ADD COLUMN regular_price_cents INTEGER NULL;

ALTER TABLE vip_purchase_ledger ADD COLUMN promotion_id TEXT NULL
  REFERENCES shop_discount_campaigns(campaign_id);
ALTER TABLE vip_purchase_ledger ADD COLUMN regular_price_cents INTEGER NULL;

ALTER TABLE bundle_purchase_ledger ADD COLUMN promotion_id TEXT NULL
  REFERENCES shop_discount_campaigns(campaign_id);
ALTER TABLE bundle_purchase_ledger ADD COLUMN regular_price_cents INTEGER NULL;

CREATE INDEX IF NOT EXISTS idx_coin_purchase_ledger_promotion
  ON coin_purchase_ledger(promotion_id)
  WHERE promotion_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_vip_purchase_ledger_promotion
  ON vip_purchase_ledger(promotion_id)
  WHERE promotion_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bundle_purchase_ledger_promotion
  ON bundle_purchase_ledger(promotion_id)
  WHERE promotion_id IS NOT NULL;

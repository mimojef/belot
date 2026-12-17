-- 20261217_003: Сървърна блокада на каталога за продукти в активна промоция
-- ("Празнични оферти", Етап 1 — корекция).
--
-- Правило: докато активна кампания обхваща продукт (общо правило, правило за
-- категорията му или правило за самия продукт, и той НЕ е изрично изключен),
-- не могат да се променят редовната му цена, валутата, съдържанието (жълтици /
-- VIP дни) и наличността (неактивен → активен). Нов продукт, който би бил
-- обхванат от активната кампания, също не може да се създаде.
--
-- Защо в базата, а не само в приложението: проверката и промяната са в ЕДНА
-- SQLite транзакция. Активирането на кампания и промяната на каталога са
-- писатели с общ write lock — или активирането се записва първо (тогава
-- тригерът отказва промяната), или промяната се записва първо (тогава
-- активирането валидира вече променения каталог под същия lock). Няма
-- състезание между двете, независимо от пътя на промяната (админ API,
-- скриптове, бъдещи пътища).
--
-- Не засяга: заглавие, описание, подредба, "топ оферта", видимост в лобито,
-- прехода активен → неактивен и изтриването на пакет.
--
-- Съобщението 'shop_promotion_catalog_locked' се превежда в разбираем отказ от
-- store-овете (coinPackageStore, shopBundlePackageStore, adminSettingsStore).

CREATE TRIGGER IF NOT EXISTS trg_shop_catalog_guard_coin_update
BEFORE UPDATE ON coin_packages
WHEN (
    OLD.price_cents <> NEW.price_cents
    OR OLD.yellow_coins_amount <> NEW.yellow_coins_amount
    OR OLD.currency <> NEW.currency
    OR (OLD.status <> 'active' AND NEW.status = 'active')
  )
  AND EXISTS (
    SELECT 1 FROM shop_discount_campaigns c
     WHERE c.status = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM shop_discount_rules x
          WHERE x.campaign_id = c.campaign_id AND x.scope = 'product'
            AND x.category = 'coins' AND x.product_id = OLD.package_id AND x.excluded = 1)
       AND EXISTS (
         SELECT 1 FROM shop_discount_rules r
          WHERE r.campaign_id = c.campaign_id AND r.excluded = 0
            AND (r.scope = 'global'
                 OR (r.scope = 'category' AND r.category = 'coins')
                 OR (r.scope = 'product' AND r.category = 'coins' AND r.product_id = OLD.package_id)))
  )
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_catalog_locked');
END;

-- INSERT ... ON CONFLICT(package_key) DO UPDATE минава през BEFORE INSERT и
-- при обновяване на съществуващ пакет: блокираме само ИСТИНСКО създаване.
CREATE TRIGGER IF NOT EXISTS trg_shop_catalog_guard_coin_insert
BEFORE INSERT ON coin_packages
WHEN NOT EXISTS (SELECT 1 FROM coin_packages WHERE package_key = NEW.package_key)
  AND NOT EXISTS (SELECT 1 FROM coin_packages WHERE package_id = NEW.package_id)
  AND EXISTS (
    SELECT 1 FROM shop_discount_campaigns c
     WHERE c.status = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM shop_discount_rules x
          WHERE x.campaign_id = c.campaign_id AND x.scope = 'product'
            AND x.category = 'coins' AND x.product_id = NEW.package_id AND x.excluded = 1)
       AND EXISTS (
         SELECT 1 FROM shop_discount_rules r
          WHERE r.campaign_id = c.campaign_id AND r.excluded = 0
            AND (r.scope = 'global'
                 OR (r.scope = 'category' AND r.category = 'coins')
                 OR (r.scope = 'product' AND r.category = 'coins' AND r.product_id = NEW.package_id)))
  )
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_catalog_locked');
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_catalog_guard_bundle_update
BEFORE UPDATE ON shop_bundle_packages
WHEN (
    OLD.price_cents <> NEW.price_cents
    OR OLD.yellow_coins_amount <> NEW.yellow_coins_amount
    OR OLD.vip_days <> NEW.vip_days
    OR OLD.currency <> NEW.currency
    OR (OLD.status <> 'active' AND NEW.status = 'active')
  )
  AND EXISTS (
    SELECT 1 FROM shop_discount_campaigns c
     WHERE c.status = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM shop_discount_rules x
          WHERE x.campaign_id = c.campaign_id AND x.scope = 'product'
            AND x.category = 'bundle' AND x.product_id = OLD.package_id AND x.excluded = 1)
       AND EXISTS (
         SELECT 1 FROM shop_discount_rules r
          WHERE r.campaign_id = c.campaign_id AND r.excluded = 0
            AND (r.scope = 'global'
                 OR (r.scope = 'category' AND r.category = 'bundle')
                 OR (r.scope = 'product' AND r.category = 'bundle' AND r.product_id = OLD.package_id)))
  )
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_catalog_locked');
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_catalog_guard_bundle_insert
BEFORE INSERT ON shop_bundle_packages
WHEN NOT EXISTS (SELECT 1 FROM shop_bundle_packages WHERE package_key = NEW.package_key)
  AND NOT EXISTS (SELECT 1 FROM shop_bundle_packages WHERE package_id = NEW.package_id)
  AND EXISTS (
    SELECT 1 FROM shop_discount_campaigns c
     WHERE c.status = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM shop_discount_rules x
          WHERE x.campaign_id = c.campaign_id AND x.scope = 'product'
            AND x.category = 'bundle' AND x.product_id = NEW.package_id AND x.excluded = 1)
       AND EXISTS (
         SELECT 1 FROM shop_discount_rules r
          WHERE r.campaign_id = c.campaign_id AND r.excluded = 0
            AND (r.scope = 'global'
                 OR (r.scope = 'category' AND r.category = 'bundle')
                 OR (r.scope = 'product' AND r.category = 'bundle' AND r.product_id = NEW.package_id)))
  )
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_catalog_locked');
END;

-- VIP цените живеят в admin_settings (3 ключа). Сравнението е по цяло число:
-- записване на същата стойност (PATCH на всички настройки наведнъж) е позволено.
CREATE TRIGGER IF NOT EXISTS trg_shop_catalog_guard_vip_update
BEFORE UPDATE ON admin_settings
WHEN NEW.setting_key IN ('vip_price_30_days_cents', 'vip_price_180_days_cents', 'vip_price_365_days_cents')
  AND CAST(OLD.setting_value AS INTEGER) <> CAST(NEW.setting_value AS INTEGER)
  AND EXISTS (
    SELECT 1 FROM shop_discount_campaigns c
     WHERE c.status = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM shop_discount_rules x
          WHERE x.campaign_id = c.campaign_id AND x.scope = 'product'
            AND x.category = 'vip' AND x.product_id = CASE NEW.setting_key
        WHEN 'vip_price_30_days_cents' THEN 'vip_30'
        WHEN 'vip_price_180_days_cents' THEN 'vip_180'
        ELSE 'vip_365' END AND x.excluded = 1)
       AND EXISTS (
         SELECT 1 FROM shop_discount_rules r
          WHERE r.campaign_id = c.campaign_id AND r.excluded = 0
            AND (r.scope = 'global'
                 OR (r.scope = 'category' AND r.category = 'vip')
                 OR (r.scope = 'product' AND r.category = 'vip' AND r.product_id = CASE NEW.setting_key
        WHEN 'vip_price_30_days_cents' THEN 'vip_30'
        WHEN 'vip_price_180_days_cents' THEN 'vip_180'
        ELSE 'vip_365' END)))
  )
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_catalog_locked');
END;

-- Липсващ ред = цена по подразбиране; INSERT ... ON CONFLICT DO UPDATE също
-- минава оттук, затова сравняваме с текущата ефективна стойност.
CREATE TRIGGER IF NOT EXISTS trg_shop_catalog_guard_vip_insert
BEFORE INSERT ON admin_settings
WHEN NEW.setting_key IN ('vip_price_30_days_cents', 'vip_price_180_days_cents', 'vip_price_365_days_cents')
  AND CAST(NEW.setting_value AS INTEGER) <> COALESCE(
    (SELECT CAST(setting_value AS INTEGER) FROM admin_settings WHERE setting_key = NEW.setting_key),
    CASE NEW.setting_key
        WHEN 'vip_price_30_days_cents' THEN 789
        WHEN 'vip_price_180_days_cents' THEN 3989
        ELSE 6989 END
  )
  AND EXISTS (
    SELECT 1 FROM shop_discount_campaigns c
     WHERE c.status = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM shop_discount_rules x
          WHERE x.campaign_id = c.campaign_id AND x.scope = 'product'
            AND x.category = 'vip' AND x.product_id = CASE NEW.setting_key
        WHEN 'vip_price_30_days_cents' THEN 'vip_30'
        WHEN 'vip_price_180_days_cents' THEN 'vip_180'
        ELSE 'vip_365' END AND x.excluded = 1)
       AND EXISTS (
         SELECT 1 FROM shop_discount_rules r
          WHERE r.campaign_id = c.campaign_id AND r.excluded = 0
            AND (r.scope = 'global'
                 OR (r.scope = 'category' AND r.category = 'vip')
                 OR (r.scope = 'product' AND r.category = 'vip' AND r.product_id = CASE NEW.setting_key
        WHEN 'vip_price_30_days_cents' THEN 'vip_30'
        WHEN 'vip_price_180_days_cents' THEN 'vip_180'
        ELSE 'vip_365' END)))
  )
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_catalog_locked');
END;

-- 20261221_002: Атестирана история за коледната кампания — Черен петък 2026 (жълтици) и VIP.
--
-- Следва 20261221_001 (доказана история, вече приложена; не се променя). Тук:
--   (1) ЖЪЛТИЦИ: реален ред `regular_change` в момента, в който архивната снимка показва бонуса (20.11.2026),
--       със съдържанието на бонуса и маркер temporaryBonus.id='owner-attested-black-friday-2026'. Историческо изключение
--       САМО за края на този бонус (виж shopPromotionStore.isHistoricalBonusEnd): цената е същата, жълтиците
--       само се връщат назад. Всяка друга промяна на цена или съдържание си остава блокираща.
--   (2) VIP: АТЕСТАЦИЯ в нова таблица shop_price_attestations — твърдение на собственика „това състояние е
--       държано поне от 2026-06-20“. Това НЕ е запис на промяна на цена и не е ред в shop_price_history;
--       датата не е дата на реален запис. Ползва се само като начално състояние, когато историята няма запис
--       на/преди началото на прозореца и атестираното състояние съвпада с първия записан ред.
--
-- Атестация: Собственикът потвърждава (20.12.2026), че номиналните цени на продуктите не са променяни повече от 6 месеца и че на Черния петък количеството жълтици е временно увеличено (+50%, 20–23.11.2026), а цените не са намалявани.
-- Доказателство: proven-history-2026-12-20.json; архиви (SHA-256, проверен при теглене):
--     belot-v2-20261122T234100Z.sqlite.zst  stamp=2026-11-22T23:41:00.000Z  sha256=a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c
--     belot-v2-20261211T174100Z.sqlite.zst  stamp=2026-12-11T17:41:00.000Z  sha256=7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795
--     belot-v2-20261213T054100Z.sqlite.zst  stamp=2026-12-13T05:41:00.000Z  sha256=d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471
-- VIP: една и съща цена в архивните наблюдения (22.11, 11.12, 13.12) и в текущата база; четирите записа на настройката
-- (22.11, 11.12 ×2, 13.12) са повторно записване на същата стойност, не промяна на цената.
--
-- ЗАЩИТА: всеки ред се вмъква само ако продуктът е в доказаното ТЕКУЩО състояние (цена, съдържание, статус и
-- updated_at). Идемпотентна; не променя каталога, цените, тригерите за бъдещо проследяване и плащанията.

CREATE TABLE IF NOT EXISTS shop_price_attestations (
  attestation_id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('coins', 'vip', 'bundle')),
  product_id TEXT NOT NULL CHECK (length(product_id) BETWEEN 1 AND 96),
  -- „Състоянието е държано поне от“ — твърдение на собственика, НЕ дата на запис на промяна.
  attested_since TEXT NOT NULL,
  attested_at TEXT NOT NULL,
  attested_by TEXT NOT NULL,
  regular_price_cents INTEGER NOT NULL CHECK (regular_price_cents > 0),
  currency TEXT NOT NULL,
  coins INTEGER NOT NULL CHECK (coins >= 0),
  vip_days INTEGER NOT NULL CHECK (vip_days >= 0),
  statement TEXT NOT NULL,
  corroboration TEXT NOT NULL,
  UNIQUE (category, product_id, attested_since)
);

CREATE TRIGGER IF NOT EXISTS trg_shop_price_attestations_immutable_update
BEFORE UPDATE ON shop_price_attestations
BEGIN
  SELECT RAISE(ABORT, 'shop_price_attestations_immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_shop_price_attestations_immutable_delete
BEFORE DELETE ON shop_price_attestations
BEGIN
  SELECT RAISE(ABORT, 'shop_price_attestations_immutable');
END;

-- coins/coin-package-comfort — Комфорт: Черен петък, 450000 жълтици за 999 ц. от 2026-11-20T07:46:46.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-comfort', 'regular_change', 999, NULL,
  'EUR', '{"title":"Комфорт","coins":450000,"vipDays":0,"temporaryBonus":{"id":"owner-attested-black-friday-2026"},"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-20T07:46:46.000Z","provenUntil":"2026-11-22T23:41:00.000Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c"],"attestation":{"by":"owner","at":"2026-12-20","covers":"цената е непроменена между последната снимка и края на бонуса (23.11.2026)"}}}', 1, NULL, '2026-11-20T07:46:46.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-comfort' AND price_cents = 999 AND currency = 'EUR' AND yellow_coins_amount = 300000 AND status = 'active' AND updated_at = '2026-11-23 10:29:23')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-comfort' AND recorded_at = '2026-11-20T07:46:46.000Z');

-- coins/coin-package-djob — Джоб: Черен петък, 120000 жълтици за 349 ц. от 2026-11-20T07:44:50.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-djob', 'regular_change', 349, NULL,
  'EUR', '{"title":"Джоб","coins":120000,"vipDays":0,"temporaryBonus":{"id":"owner-attested-black-friday-2026"},"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-20T07:44:50.000Z","provenUntil":"2026-11-22T23:41:00.000Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c"],"attestation":{"by":"owner","at":"2026-12-20","covers":"цената е непроменена между последната снимка и края на бонуса (23.11.2026)"}}}', 1, NULL, '2026-11-20T07:44:50.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-djob' AND price_cents = 349 AND currency = 'EUR' AND yellow_coins_amount = 80000 AND status = 'active' AND updated_at = '2026-11-23 10:26:56')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-djob' AND recorded_at = '2026-11-20T07:44:50.000Z');

-- coins/coin-package-elite — Елит: Черен петък, 2250000 жълтици за 1699 ц. от 2026-11-20T07:48:01.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-elite', 'regular_change', 1699, NULL,
  'EUR', '{"title":"Елит","coins":2250000,"vipDays":0,"temporaryBonus":{"id":"owner-attested-black-friday-2026"},"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-20T07:48:01.000Z","provenUntil":"2026-11-22T23:41:00.000Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c"],"attestation":{"by":"owner","at":"2026-12-20","covers":"цената е непроменена между последната снимка и края на бонуса (23.11.2026)"}}}', 1, NULL, '2026-11-20T07:48:01.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-elite' AND price_cents = 1699 AND currency = 'EUR' AND yellow_coins_amount = 1500000 AND status = 'active' AND updated_at = '2026-11-23 10:30:32')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-elite' AND recorded_at = '2026-11-20T07:48:01.000Z');

-- coins/coin-package-golyam — Голям: Черен петък, 900000 жълтици за 1499 ц. от 2026-11-20T07:47:06.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-golyam', 'regular_change', 1499, NULL,
  'EUR', '{"title":"Голям","coins":900000,"vipDays":0,"temporaryBonus":{"id":"owner-attested-black-friday-2026"},"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-20T07:47:06.000Z","provenUntil":"2026-11-22T23:41:00.000Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c"],"attestation":{"by":"owner","at":"2026-12-20","covers":"цената е непроменена между последната снимка и края на бонуса (23.11.2026)"}}}', 1, NULL, '2026-11-20T07:47:06.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-golyam' AND price_cents = 1499 AND currency = 'EUR' AND yellow_coins_amount = 600000 AND status = 'active' AND updated_at = '2026-11-23 10:30:06')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-golyam' AND recorded_at = '2026-11-20T07:47:06.000Z');

-- coins/coin-package-mini — Мини: Черен петък, 60000 жълтици за 199 ц. от 2026-11-20T07:44:16.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-mini', 'regular_change', 199, NULL,
  'EUR', '{"title":"Мини","coins":60000,"vipDays":0,"temporaryBonus":{"id":"owner-attested-black-friday-2026"},"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-20T07:44:16.000Z","provenUntil":"2026-11-22T23:41:00.000Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c"],"attestation":{"by":"owner","at":"2026-12-20","covers":"цената е непроменена между последната снимка и края на бонуса (23.11.2026)"}}}', 1, NULL, '2026-11-20T07:44:16.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-mini' AND price_cents = 199 AND currency = 'EUR' AND yellow_coins_amount = 40000 AND status = 'active' AND updated_at = '2026-11-23 10:26:13')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-mini' AND recorded_at = '2026-11-20T07:44:16.000Z');

-- coins/coin-package-plus — Плюс: Черен петък, 300000 жълтици за 749 ц. от 2026-11-20T07:46:31.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-plus', 'regular_change', 749, NULL,
  'EUR', '{"title":"Плюс","coins":300000,"vipDays":0,"temporaryBonus":{"id":"owner-attested-black-friday-2026"},"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-20T07:46:31.000Z","provenUntil":"2026-11-22T23:41:00.000Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c"],"attestation":{"by":"owner","at":"2026-12-20","covers":"цената е непроменена между последната снимка и края на бонуса (23.11.2026)"}}}', 1, NULL, '2026-11-20T07:46:31.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-plus' AND price_cents = 749 AND currency = 'EUR' AND yellow_coins_amount = 200000 AND status = 'active' AND updated_at = '2026-11-23 10:28:32')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-plus' AND recorded_at = '2026-11-20T07:46:31.000Z');

-- coins/coin-package-premium — Премиум: Черен петък, 4800000 жълтици за 3499 ц. от 2026-11-20T07:49:25.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-premium', 'regular_change', 3499, NULL,
  'EUR', '{"title":"Премиум","coins":4800000,"vipDays":0,"temporaryBonus":{"id":"owner-attested-black-friday-2026"},"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-20T07:49:25.000Z","provenUntil":"2026-11-22T23:41:00.000Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c"],"attestation":{"by":"owner","at":"2026-12-20","covers":"цената е непроменена между последната снимка и края на бонуса (23.11.2026)"}}}', 1, NULL, '2026-11-20T07:49:25.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-premium' AND price_cents = 3499 AND currency = 'EUR' AND yellow_coins_amount = 3200000 AND status = 'active' AND updated_at = '2026-11-23 10:31:56')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-premium' AND recorded_at = '2026-11-20T07:49:25.000Z');

-- coins/coin-package-pro — Про: Черен петък, 3300000 жълтици за 2749 ц. от 2026-11-20T07:48:44.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-pro', 'regular_change', 2749, NULL,
  'EUR', '{"title":"Про","coins":3300000,"vipDays":0,"temporaryBonus":{"id":"owner-attested-black-friday-2026"},"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-20T07:48:44.000Z","provenUntil":"2026-11-22T23:41:00.000Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c"],"attestation":{"by":"owner","at":"2026-12-20","covers":"цената е непроменена между последната снимка и края на бонуса (23.11.2026)"}}}', 1, NULL, '2026-11-20T07:48:44.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-pro' AND price_cents = 2749 AND currency = 'EUR' AND yellow_coins_amount = 2200000 AND status = 'active' AND updated_at = '2026-11-23 10:31:14')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-pro' AND recorded_at = '2026-11-20T07:48:44.000Z');

-- coins/coin-package-standard — Стандарт: Черен петък, 180000 жълтици за 499 ц. от 2026-11-20T07:45:32.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-standard', 'regular_change', 499, NULL,
  'EUR', '{"title":"Стандарт","coins":180000,"vipDays":0,"temporaryBonus":{"id":"owner-attested-black-friday-2026"},"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-20T07:45:32.000Z","provenUntil":"2026-11-22T23:41:00.000Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c"],"attestation":{"by":"owner","at":"2026-12-20","covers":"цената е непроменена между последната снимка и края на бонуса (23.11.2026)"}}}', 1, NULL, '2026-11-20T07:45:32.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-standard' AND price_cents = 499 AND currency = 'EUR' AND yellow_coins_amount = 120000 AND status = 'active' AND updated_at = '2026-11-23 10:27:33')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-standard' AND recorded_at = '2026-11-20T07:45:32.000Z');

-- coins/coin-package-ultra — Ултра: Черен петък, 6750000 жълтици за 4499 ц. от 2026-11-20T07:50:21.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-ultra', 'regular_change', 4499, NULL,
  'EUR', '{"title":"Ултра","coins":6750000,"vipDays":0,"temporaryBonus":{"id":"owner-attested-black-friday-2026"},"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-20T07:50:21.000Z","provenUntil":"2026-11-22T23:41:00.000Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c"],"attestation":{"by":"owner","at":"2026-12-20","covers":"цената е непроменена между последната снимка и края на бонуса (23.11.2026)"}}}', 1, NULL, '2026-11-20T07:50:21.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-ultra' AND price_cents = 4499 AND currency = 'EUR' AND yellow_coins_amount = 4500000 AND status = 'active' AND updated_at = '2026-11-23 10:32:54')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-ultra' AND recorded_at = '2026-11-20T07:50:21.000Z');

-- vip/vip_180 — VIP 180 дни: атестирано състояние 2499 ц. / 180 дни, държано поне от 2026-06-20
INSERT INTO shop_price_attestations (
  attestation_id, category, product_id, attested_since, attested_at, attested_by,
  regular_price_cents, currency, coins, vip_days, statement, corroboration
)
SELECT 'owner-2026-12-20/vip/vip_180', 'vip', 'vip_180', '2026-06-20T00:00:00.000Z', '2026-12-20', 'owner',
  2499, 'EUR', 0, 180,
  'Собственикът потвърждава (20.12.2026), че номиналните цени на продуктите не са променяни повече от 6 месеца и че на Черния петък количеството жълтици е временно увеличено (+50%, 20–23.11.2026), а цените не са намалявани.',
  'Същата цена 2499 ц. в 4 наблюдавани състояния (архивни снимки 2026-11-22, 2026-12-11, 2026-12-13 и текущата база); записите на настройката на 2026-11-22T13:52, 2026-12-11T17:09, 2026-12-11T22:09, 2026-12-13T11:18 не променят цената.'
WHERE EXISTS (SELECT 1 FROM admin_settings WHERE setting_key = 'vip_price_180_days_cents' AND setting_value = '2499' AND updated_at = '2026-12-13 11:18:09')
  AND NOT EXISTS (SELECT 1 FROM shop_price_attestations WHERE category = 'vip' AND product_id = 'vip_180' AND attested_since = '2026-06-20T00:00:00.000Z');

-- vip/vip_30 — VIP 30 дни: атестирано състояние 769 ц. / 30 дни, държано поне от 2026-06-20
INSERT INTO shop_price_attestations (
  attestation_id, category, product_id, attested_since, attested_at, attested_by,
  regular_price_cents, currency, coins, vip_days, statement, corroboration
)
SELECT 'owner-2026-12-20/vip/vip_30', 'vip', 'vip_30', '2026-06-20T00:00:00.000Z', '2026-12-20', 'owner',
  769, 'EUR', 0, 30,
  'Собственикът потвърждава (20.12.2026), че номиналните цени на продуктите не са променяни повече от 6 месеца и че на Черния петък количеството жълтици е временно увеличено (+50%, 20–23.11.2026), а цените не са намалявани.',
  'Същата цена 769 ц. в 4 наблюдавани състояния (архивни снимки 2026-11-22, 2026-12-11, 2026-12-13 и текущата база); записите на настройката на 2026-11-22T13:52, 2026-12-11T17:09, 2026-12-11T22:09, 2026-12-13T11:18 не променят цената.'
WHERE EXISTS (SELECT 1 FROM admin_settings WHERE setting_key = 'vip_price_30_days_cents' AND setting_value = '769' AND updated_at = '2026-12-13 11:18:09')
  AND NOT EXISTS (SELECT 1 FROM shop_price_attestations WHERE category = 'vip' AND product_id = 'vip_30' AND attested_since = '2026-06-20T00:00:00.000Z');

-- vip/vip_365 — VIP 365 дни: атестирано състояние 3899 ц. / 365 дни, държано поне от 2026-06-20
INSERT INTO shop_price_attestations (
  attestation_id, category, product_id, attested_since, attested_at, attested_by,
  regular_price_cents, currency, coins, vip_days, statement, corroboration
)
SELECT 'owner-2026-12-20/vip/vip_365', 'vip', 'vip_365', '2026-06-20T00:00:00.000Z', '2026-12-20', 'owner',
  3899, 'EUR', 0, 365,
  'Собственикът потвърждава (20.12.2026), че номиналните цени на продуктите не са променяни повече от 6 месеца и че на Черния петък количеството жълтици е временно увеличено (+50%, 20–23.11.2026), а цените не са намалявани.',
  'Същата цена 3899 ц. в 4 наблюдавани състояния (архивни снимки 2026-11-22, 2026-12-11, 2026-12-13 и текущата база); записите на настройката на 2026-11-22T13:52, 2026-12-11T17:09, 2026-12-11T22:09, 2026-12-13T11:18 не променят цената.'
WHERE EXISTS (SELECT 1 FROM admin_settings WHERE setting_key = 'vip_price_365_days_cents' AND setting_value = '3899' AND updated_at = '2026-12-13 11:18:09')
  AND NOT EXISTS (SELECT 1 FROM shop_price_attestations WHERE category = 'vip' AND product_id = 'vip_365' AND attested_since = '2026-06-20T00:00:00.000Z');

-- 20261221_001: Еднократно въвеждане на ДОКАЗАНАТА ценова история („Празнични оферти“).
--
-- Защо: сравнителна цена (зачертана цена и процент) се показва само при потвърдена 30-дневна
-- история на продукта. Историята на цените започва от миграция 20261217_001, затова без това
-- въвеждане първите 30 дни след deploy нямат потвърдена история. Тук се записват САМО факти,
-- доказани от реални архивни снимки на production базата (виж docs/shop-price-history-evidence/
-- и scripts/shop-price-evidence/ARCHIVE-PROOF.md); нищо не е изведено от липса на покупки,
-- интерполирано или попълнено с предположения.
--
-- Доказателство: proven-history-2026-12-20.json
--   текущо състояние прочетено на 2026-12-20T12:32:49.184Z; прозорец на проверката от 2026-11-23T22:00:00.000Z
--   (кампания 2026-12-23T22:00:00.000Z); допускане: всеки запис в реда на продукта вдига updated_at.
--   Ползвани архиви (SHA-256 на архива, проверен при теглене):
--     belot-v2-20261122T234100Z.sqlite.zst  stamp=2026-11-22T23:41:00.000Z  sha256=a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c
--     belot-v2-20261211T174100Z.sqlite.zst  stamp=2026-12-11T17:41:00.000Z  sha256=7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795
--     belot-v2-20261213T054100Z.sqlite.zst  stamp=2026-12-13T05:41:00.000Z  sha256=d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471
--
-- Въвеждат се: 18 реда за 18 продукта (по един ред `regular_change` с реалния момент на записа).
-- НЕ се въвеждат (недоказано / извън решението): vip/vip_30 [категория vip не е включена]; vip/vip_180 [категория vip не е включена]; vip/vip_365 [категория vip не е включена].
--
-- ЗАЩИТА: ред се вмъква само ако към момента на deploy продуктът е точно в доказаното ТЕКУЩО
-- състояние (цена, съдържание, валута, статус и updated_at). Иначе — нищо (безопасно: няма
-- сравнителна цена за този продукт). Идемпотентна е (NOT EXISTS) и не пипа каталога, цените,
-- тригерите за бъдещо проследяване, нито плащанията. Сървърната проверка на 30-дневния
-- прозорец остава непроменена: сравнение има само ако записът е на/преди началото на прозореца
-- на конкретната кампания и няма смяна на съдържание в него.

-- bundle/2f7ec133-1f8c-4eec-af9f-29362febc4bd — Премиум: 6399 ц. от 2026-09-25T07:34:16.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'bundle', '2f7ec133-1f8c-4eec-af9f-29362febc4bd', 'regular_change', 6399, NULL,
  'EUR', '{"title":"Премиум","coins":3200000,"vipDays":365,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-09-25T07:34:16.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c","belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-09-25T07:34:16.000Z'
WHERE EXISTS (SELECT 1 FROM shop_bundle_packages WHERE package_id = '2f7ec133-1f8c-4eec-af9f-29362febc4bd' AND price_cents = 6399 AND currency = 'EUR' AND yellow_coins_amount = 3200000 AND vip_days = 365 AND status = 'active' AND updated_at = '2026-09-25 07:34:16')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'bundle' AND product_id = '2f7ec133-1f8c-4eec-af9f-29362febc4bd' AND recorded_at = '2026-09-25T07:34:16.000Z');

-- bundle/5338e43a-5c49-4c27-a268-c3fcd62c5caf — Плюс: 1249 ц. от 2026-09-25T07:32:51.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'bundle', '5338e43a-5c49-4c27-a268-c3fcd62c5caf', 'regular_change', 1249, NULL,
  'EUR', '{"title":"Плюс","coins":200000,"vipDays":30,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-09-25T07:32:51.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c","belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-09-25T07:32:51.000Z'
WHERE EXISTS (SELECT 1 FROM shop_bundle_packages WHERE package_id = '5338e43a-5c49-4c27-a268-c3fcd62c5caf' AND price_cents = 1249 AND currency = 'EUR' AND yellow_coins_amount = 200000 AND vip_days = 30 AND status = 'active' AND updated_at = '2026-09-25 07:32:51')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'bundle' AND product_id = '5338e43a-5c49-4c27-a268-c3fcd62c5caf' AND recorded_at = '2026-09-25T07:32:51.000Z');

-- bundle/57515b88-33c5-44ca-8e53-e57c5c8e7b0c — Ултра: 7299 ц. от 2026-09-25T07:34:29.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'bundle', '57515b88-33c5-44ca-8e53-e57c5c8e7b0c', 'regular_change', 7299, NULL,
  'EUR', '{"title":"Ултра","coins":4500000,"vipDays":365,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-09-25T07:34:29.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c","belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-09-25T07:34:29.000Z'
WHERE EXISTS (SELECT 1 FROM shop_bundle_packages WHERE package_id = '57515b88-33c5-44ca-8e53-e57c5c8e7b0c' AND price_cents = 7299 AND currency = 'EUR' AND yellow_coins_amount = 4500000 AND vip_days = 365 AND status = 'active' AND updated_at = '2026-09-25 07:34:29')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'bundle' AND product_id = '57515b88-33c5-44ca-8e53-e57c5c8e7b0c' AND recorded_at = '2026-09-25T07:34:29.000Z');

-- bundle/7186c8da-74a7-475c-bc5c-5493a14ce322 — Елит: 3499 ц. от 2026-09-25T07:33:35.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'bundle', '7186c8da-74a7-475c-bc5c-5493a14ce322', 'regular_change', 3499, NULL,
  'EUR', '{"title":"Елит","coins":1500000,"vipDays":180,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-09-25T07:33:35.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c","belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-09-25T07:33:35.000Z'
WHERE EXISTS (SELECT 1 FROM shop_bundle_packages WHERE package_id = '7186c8da-74a7-475c-bc5c-5493a14ce322' AND price_cents = 3499 AND currency = 'EUR' AND yellow_coins_amount = 1500000 AND vip_days = 180 AND status = 'active' AND updated_at = '2026-09-25 07:33:35')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'bundle' AND product_id = '7186c8da-74a7-475c-bc5c-5493a14ce322' AND recorded_at = '2026-09-25T07:33:35.000Z');

-- bundle/7c175e6b-1282-4a16-aa08-c4ff439eb4c1 — Про: 5849 ц. от 2026-09-25T07:34:03.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'bundle', '7c175e6b-1282-4a16-aa08-c4ff439eb4c1', 'regular_change', 5849, NULL,
  'EUR', '{"title":"Про","coins":2200000,"vipDays":365,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-09-25T07:34:03.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c","belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-09-25T07:34:03.000Z'
WHERE EXISTS (SELECT 1 FROM shop_bundle_packages WHERE package_id = '7c175e6b-1282-4a16-aa08-c4ff439eb4c1' AND price_cents = 5849 AND currency = 'EUR' AND yellow_coins_amount = 2200000 AND vip_days = 365 AND status = 'active' AND updated_at = '2026-09-25 07:34:03')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'bundle' AND product_id = '7c175e6b-1282-4a16-aa08-c4ff439eb4c1' AND recorded_at = '2026-09-25T07:34:03.000Z');

-- bundle/7ec02500-b2bb-4df5-87ab-ea22513ce590 — Мини: 499 ц. от 2026-09-25T07:32:01.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'bundle', '7ec02500-b2bb-4df5-87ab-ea22513ce590', 'regular_change', 499, NULL,
  'EUR', '{"title":"Мини","coins":40000,"vipDays":10,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-09-25T07:32:01.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c","belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-09-25T07:32:01.000Z'
WHERE EXISTS (SELECT 1 FROM shop_bundle_packages WHERE package_id = '7ec02500-b2bb-4df5-87ab-ea22513ce590' AND price_cents = 499 AND currency = 'EUR' AND yellow_coins_amount = 40000 AND vip_days = 10 AND status = 'active' AND updated_at = '2026-09-25 07:32:01')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'bundle' AND product_id = '7ec02500-b2bb-4df5-87ab-ea22513ce590' AND recorded_at = '2026-09-25T07:32:01.000Z');

-- bundle/82bfaa26-4765-46d9-9ac4-59e79b791a1a — Голям: 3299 ц. от 2026-09-25T07:33:12.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'bundle', '82bfaa26-4765-46d9-9ac4-59e79b791a1a', 'regular_change', 3299, NULL,
  'EUR', '{"title":"Голям","coins":600000,"vipDays":180,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-09-25T07:33:12.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c","belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-09-25T07:33:12.000Z'
WHERE EXISTS (SELECT 1 FROM shop_bundle_packages WHERE package_id = '82bfaa26-4765-46d9-9ac4-59e79b791a1a' AND price_cents = 3299 AND currency = 'EUR' AND yellow_coins_amount = 600000 AND vip_days = 180 AND status = 'active' AND updated_at = '2026-09-25 07:33:12')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'bundle' AND product_id = '82bfaa26-4765-46d9-9ac4-59e79b791a1a' AND recorded_at = '2026-09-25T07:33:12.000Z');

-- bundle/d1619338-42e4-4202-a1ea-6269bd6ea6b6 — Стандарт: 999 ц. от 2026-09-25T07:32:23.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'bundle', 'd1619338-42e4-4202-a1ea-6269bd6ea6b6', 'regular_change', 999, NULL,
  'EUR', '{"title":"Стандарт","coins":120000,"vipDays":30,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-09-25T07:32:23.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261122T234100Z.sqlite.zst@sha256:a2461ea4c97a4473a45957503f000720d70f4bee5f8b2cf1632fa4cda19a0e5c","belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-09-25T07:32:23.000Z'
WHERE EXISTS (SELECT 1 FROM shop_bundle_packages WHERE package_id = 'd1619338-42e4-4202-a1ea-6269bd6ea6b6' AND price_cents = 999 AND currency = 'EUR' AND yellow_coins_amount = 120000 AND vip_days = 30 AND status = 'active' AND updated_at = '2026-09-25 07:32:23')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'bundle' AND product_id = 'd1619338-42e4-4202-a1ea-6269bd6ea6b6' AND recorded_at = '2026-09-25T07:32:23.000Z');

-- coins/coin-package-comfort — Комфорт: 999 ц. от 2026-11-23T10:29:23.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-comfort', 'regular_change', 999, NULL,
  'EUR', '{"title":"Комфорт","coins":300000,"vipDays":0,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-23T10:29:23.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-11-23T10:29:23.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-comfort' AND price_cents = 999 AND currency = 'EUR' AND yellow_coins_amount = 300000 AND status = 'active' AND updated_at = '2026-11-23 10:29:23')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-comfort' AND recorded_at = '2026-11-23T10:29:23.000Z');

-- coins/coin-package-djob — Джоб: 349 ц. от 2026-11-23T10:26:56.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-djob', 'regular_change', 349, NULL,
  'EUR', '{"title":"Джоб","coins":80000,"vipDays":0,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-23T10:26:56.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-11-23T10:26:56.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-djob' AND price_cents = 349 AND currency = 'EUR' AND yellow_coins_amount = 80000 AND status = 'active' AND updated_at = '2026-11-23 10:26:56')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-djob' AND recorded_at = '2026-11-23T10:26:56.000Z');

-- coins/coin-package-elite — Елит: 1699 ц. от 2026-11-23T10:30:32.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-elite', 'regular_change', 1699, NULL,
  'EUR', '{"title":"Елит","coins":1500000,"vipDays":0,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-23T10:30:32.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-11-23T10:30:32.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-elite' AND price_cents = 1699 AND currency = 'EUR' AND yellow_coins_amount = 1500000 AND status = 'active' AND updated_at = '2026-11-23 10:30:32')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-elite' AND recorded_at = '2026-11-23T10:30:32.000Z');

-- coins/coin-package-golyam — Голям: 1499 ц. от 2026-11-23T10:30:06.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-golyam', 'regular_change', 1499, NULL,
  'EUR', '{"title":"Голям","coins":600000,"vipDays":0,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-23T10:30:06.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-11-23T10:30:06.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-golyam' AND price_cents = 1499 AND currency = 'EUR' AND yellow_coins_amount = 600000 AND status = 'active' AND updated_at = '2026-11-23 10:30:06')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-golyam' AND recorded_at = '2026-11-23T10:30:06.000Z');

-- coins/coin-package-mini — Мини: 199 ц. от 2026-11-23T10:26:13.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-mini', 'regular_change', 199, NULL,
  'EUR', '{"title":"Мини","coins":40000,"vipDays":0,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-23T10:26:13.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-11-23T10:26:13.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-mini' AND price_cents = 199 AND currency = 'EUR' AND yellow_coins_amount = 40000 AND status = 'active' AND updated_at = '2026-11-23 10:26:13')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-mini' AND recorded_at = '2026-11-23T10:26:13.000Z');

-- coins/coin-package-plus — Плюс: 749 ц. от 2026-11-23T10:28:32.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-plus', 'regular_change', 749, NULL,
  'EUR', '{"title":"Плюс","coins":200000,"vipDays":0,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-23T10:28:32.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-11-23T10:28:32.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-plus' AND price_cents = 749 AND currency = 'EUR' AND yellow_coins_amount = 200000 AND status = 'active' AND updated_at = '2026-11-23 10:28:32')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-plus' AND recorded_at = '2026-11-23T10:28:32.000Z');

-- coins/coin-package-premium — Премиум: 3499 ц. от 2026-11-23T10:31:56.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-premium', 'regular_change', 3499, NULL,
  'EUR', '{"title":"Премиум","coins":3200000,"vipDays":0,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-23T10:31:56.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-11-23T10:31:56.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-premium' AND price_cents = 3499 AND currency = 'EUR' AND yellow_coins_amount = 3200000 AND status = 'active' AND updated_at = '2026-11-23 10:31:56')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-premium' AND recorded_at = '2026-11-23T10:31:56.000Z');

-- coins/coin-package-pro — Про: 2749 ц. от 2026-11-23T10:31:14.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-pro', 'regular_change', 2749, NULL,
  'EUR', '{"title":"Про","coins":2200000,"vipDays":0,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-23T10:31:14.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-11-23T10:31:14.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-pro' AND price_cents = 2749 AND currency = 'EUR' AND yellow_coins_amount = 2200000 AND status = 'active' AND updated_at = '2026-11-23 10:31:14')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-pro' AND recorded_at = '2026-11-23T10:31:14.000Z');

-- coins/coin-package-standard — Стандарт: 499 ц. от 2026-11-23T10:27:33.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-standard', 'regular_change', 499, NULL,
  'EUR', '{"title":"Стандарт","coins":120000,"vipDays":0,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-23T10:27:33.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-11-23T10:27:33.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-standard' AND price_cents = 499 AND currency = 'EUR' AND yellow_coins_amount = 120000 AND status = 'active' AND updated_at = '2026-11-23 10:27:33')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-standard' AND recorded_at = '2026-11-23T10:27:33.000Z');

-- coins/coin-package-ultra — Ултра: 4499 ц. от 2026-11-23T10:32:54.000Z
INSERT INTO shop_price_history (
  category, product_id, event_kind, regular_price_cents, sale_price_cents,
  currency, content_json, is_available, promotion_id, recorded_at
)
SELECT 'coins', 'coin-package-ultra', 'regular_change', 4499, NULL,
  'EUR', '{"title":"Ултра","coins":4500000,"vipDays":0,"evidence":{"source":"pikabg-db-archive-proof","method":"updated_at-chain","provenFrom":"2026-11-23T10:32:54.000Z","provenUntil":"2026-12-20T12:32:49.184Z","observedIn":["belot-v2-20261211T174100Z.sqlite.zst@sha256:7471aab5e1bd05be6afc2dacbdd4a28ee469746287a2fb54a2192e3645040795","belot-v2-20261213T054100Z.sqlite.zst@sha256:d9099aa7afb72c9ab513dce4a43b66794dfa649aa6d54f20626fc61b5b0c0471","current"]}}', 1, NULL, '2026-11-23T10:32:54.000Z'
WHERE EXISTS (SELECT 1 FROM coin_packages WHERE package_id = 'coin-package-ultra' AND price_cents = 4499 AND currency = 'EUR' AND yellow_coins_amount = 4500000 AND status = 'active' AND updated_at = '2026-11-23 10:32:54')
  AND NOT EXISTS (SELECT 1 FROM shop_price_history WHERE category = 'coins' AND product_id = 'coin-package-ultra' AND recorded_at = '2026-11-23T10:32:54.000Z');

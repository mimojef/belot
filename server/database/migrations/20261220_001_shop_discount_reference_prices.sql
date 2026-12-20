-- 20261220_001: Фиксирана сравнителна цена на кампания за намаления
-- („Празнични оферти“, корекция H1 от финансовия одит).
--
-- Какво пази: за всеки намален продукт — НАЙ-НИСКАТА доказана цена за 30-те дни
-- ПРЕДИ началото на кампанията (без самото намаление; предишните промоции
-- участват). Изчислява се еднократно в момента на действителния старт и после
-- НЕ се променя (тригерът по-долу забранява UPDATE) — така зачертаната цена и
-- процентът са стабилни за цялата кампания.
--
-- confirmed = 1 САМО когато историята на цените (shop_price_history) покрива
-- целия 30-дневен прозорец и в него няма аномалия (промяна на редовна цена
-- по време на промоция, промяна на съдържанието/валутата). Иначе confirmed = 0
-- и клиентът НЕ показва сравнителна цена, процент или твърдение за намаление.
-- Историята не се измисля и не се възстановява със заключения от липса на покупки.
--
-- Само добавя нова таблица: нищо от плащанията, ledger-ите и каталога не се пипа.

CREATE TABLE IF NOT EXISTS shop_discount_reference_prices (
  campaign_id TEXT NOT NULL REFERENCES shop_discount_campaigns(campaign_id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('coins', 'vip', 'bundle')),
  product_id TEXT NOT NULL CHECK (length(product_id) BETWEEN 1 AND 96),
  -- Най-ниската известна цена в прозореца (NULL = няма данни). При confirmed = 0
  -- е само за информация на администратора; клиентът я не получава.
  reference_price_cents INTEGER NULL CHECK (reference_price_cents IS NULL OR reference_price_cents > 0),
  confirmed INTEGER NOT NULL DEFAULT 0 CHECK (confirmed IN (0, 1)),
  coverage TEXT NOT NULL CHECK (coverage IN ('full', 'partial', 'none')),
  -- Причина, когато не е потвърдена: partial_history | no_history |
  -- price_change_during_promotion | content_changed (NULL при confirmed = 1).
  reason TEXT NULL,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  PRIMARY KEY (campaign_id, category, product_id),
  CHECK (confirmed = 0 OR (reference_price_cents IS NOT NULL AND coverage = 'full'))
);

CREATE TRIGGER IF NOT EXISTS trg_shop_discount_reference_prices_immutable
BEFORE UPDATE ON shop_discount_reference_prices
BEGIN
  SELECT RAISE(ABORT, 'shop_discount_reference_prices_immutable');
END;

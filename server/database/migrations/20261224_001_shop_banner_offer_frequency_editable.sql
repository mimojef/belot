-- 20261224_001: Промяна НА ЧЕСТОТАТА на вече публикувана банер оферта („Празнични оферти“).
--
-- Досега конфигурацията на банер оферта се заключваше напълно извън чернова: `trg_shop_banner_offers_locked`
-- (20261217_001) покрива и `frequency`, а `trg_shop_banner_offers_repeat_locked` (20261223_001) — `repeat_minutes`.
-- Сега администраторът може да сменя САМО честотата на ЗАСТРОЕНА оферта (насрочена, активна или на пауза —
-- паузата е status = 'active' + paused_at). Всичко останало остава заключено.
--
-- SQLite не променя тригер на място — старите се премахват и се създават наново (приложените миграции не се редактират):
--
--   1) `trg_shop_banner_offers_locked` — същият списък колони БЕЗ `frequency` (име, жълтици, VIP дни, цена, валута,
--      приоритет, начало, край, изображение, произход, автор и създаване остават заключени извън чернова).
--   2) `trg_shop_banner_offers_repeat_locked` — отпада; заменя се от двата тригера по-долу.
--   3) `trg_shop_banner_offers_frequency_status_guard` — честотата (`frequency` и `repeat_minutes`, които заедно кодират
--      „На всеки час“) може да се променя само при status IN ('draft', 'scheduled', 'active'); приключена (`finished`)
--      и прекратена (`stopped`) оферта остава с честотата, с която е приключила (история/одит).
--   4) `trg_shop_banner_offers_frequency_coherent` — защита в дълбочина: `repeat_minutes` е различно от NULL само
--      заедно с frequency = 'every_session' (така „На всеки час“ не може да се запише в несъгласувана комбинация).
--
-- Нищо друго не се пипа: `shop_banner_offer_frequency.last_shown_at` (историята на показванията), покупките, ledger-ите,
-- приходите и статусът на офертата не са свързани с тези тригери и не се променят от смяната на честотата.
-- Допълнителни колони и данни няма — миграцията е САМО тригери (безопасна и върху база със стари оферти).

DROP TRIGGER IF EXISTS trg_shop_banner_offers_locked;
DROP TRIGGER IF EXISTS trg_shop_banner_offers_repeat_locked;

CREATE TRIGGER trg_shop_banner_offers_locked
BEFORE UPDATE OF name, coins_amount, vip_days, price_cents, currency, priority, starts_at, ends_at, image_id, duplicated_from_id, created_by_profile_id, created_at
ON shop_banner_offers
WHEN OLD.status <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_locked');
END;

CREATE TRIGGER trg_shop_banner_offers_frequency_status_guard
BEFORE UPDATE OF frequency, repeat_minutes ON shop_banner_offers
WHEN OLD.status NOT IN ('draft', 'scheduled', 'active')
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_locked');
END;

CREATE TRIGGER trg_shop_banner_offers_frequency_coherent
BEFORE UPDATE OF frequency, repeat_minutes ON shop_banner_offers
WHEN NEW.repeat_minutes IS NOT NULL AND NEW.frequency <> 'every_session'
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_invalid_frequency');
END;

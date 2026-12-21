-- 20261223_001: Честота „На всеки час“ за банер оферта („Празнични оферти“).
--
-- Защо колона, а не нова стойност на `frequency`: CHECK-ът върху `shop_banner_offers.frequency` допуска само
-- ('once_per_profile', 'daily', 'every_session'). SQLite не променя CHECK без прекройване на таблицата, а то е
-- опасно тук — таблицата е цел на външни ключове (`shop_banner_offer_frequency` е ON DELETE CASCADE и би загубила
-- историята на показванията; ledger-ът на покупките сочи към нея). Затова миграцията е САМО добавяща:
--
--   repeat_minutes INTEGER NULL   — NULL (всички съществуващи редове) = без интервал;
--                                   60 + frequency = 'every_session' ⇒ „На всеки час“.
--
-- „На всеки час“ се кодира като frequency = 'every_session' + repeat_minutes = 60 САМО в слоя на store-а; навън
-- (API, админ панел, клиент) честотата е 'hourly'. Стар код (rollback) вижда такава оферта като „при всяка
-- сесия“ — безобидно влошаване (никога повече показвания от допустимото за „всяка сесия“ няма, нито загуба на данни).
-- Съществуващите режими (веднъж за профил / дневно / при всяка сесия) не се променят.
--
-- Историята на показванията е същата таблица `shop_banner_offer_frequency.last_shown_at` — нищо ново не се пише.
-- Конфигурацията остава заключена: тригерът по-долу забранява промяна на repeat_minutes извън чернова.

ALTER TABLE shop_banner_offers ADD COLUMN repeat_minutes INTEGER NULL CHECK (repeat_minutes IS NULL OR repeat_minutes = 60);

CREATE TRIGGER IF NOT EXISTS trg_shop_banner_offers_repeat_locked
BEFORE UPDATE OF repeat_minutes ON shop_banner_offers
WHEN OLD.status <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_locked');
END;

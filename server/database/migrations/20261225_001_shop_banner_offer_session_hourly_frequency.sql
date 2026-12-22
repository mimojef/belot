-- 20261225_001: Честота „При всяка сесия и на всеки час“ за банер оферта („Празнични оферти“).
--
-- Пета честота. Не може да е нова стойност на `frequency` (CHECK-ът допуска само once_per_profile | daily | every_session, а
-- прекройването на таблицата е опасно — виж 20261223_001: ON DELETE CASCADE от историята на показванията, ledger-ът на покупките).
-- Затова миграцията е САМО добавяща:
--
--   repeat_on_session INTEGER NULL   — NULL (всички съществуващи редове) или 1.
--
-- Кодиране (само в слоя на store-а; навън честотата е 'session_hourly'):
--   once_per_profile / daily / every_session         frequency = същото,         repeat_minutes NULL, repeat_on_session NULL
--   „На всеки час“            (hourly)               frequency = every_session,  repeat_minutes 60,   repeat_on_session NULL
--   „При всяка сесия и на всеки час“ (session_hourly) frequency = every_session, repeat_minutes 60,   repeat_on_session 1
--
-- Rollback съвместимост: код без тази колона чете комбинираната оферта като „На всеки час“ (код с 20261223_001) или като „При всяка сесия“
-- (по-стар код) — и в двата случая безобидно влошаване (никога повече показвания от замисленото; без загуба на данни).
-- Историята на показванията е същата `shop_banner_offer_frequency.last_shown_at` — нищо ново не се пише; смяната на честотата не я пипа.
--
-- Защитните тригери за честотата (20261224_001) се създават наново, като покриват и новата колона. Приложените миграции не се редактират.

ALTER TABLE shop_banner_offers ADD COLUMN repeat_on_session INTEGER NULL CHECK (repeat_on_session IS NULL OR repeat_on_session = 1);

DROP TRIGGER IF EXISTS trg_shop_banner_offers_frequency_status_guard;
DROP TRIGGER IF EXISTS trg_shop_banner_offers_frequency_coherent;

-- Честотата (frequency, repeat_minutes, repeat_on_session заедно кодират режима) се сменя само при draft | scheduled | active
-- (паузираната е active + paused_at); finished/stopped остават с честотата, с която са приключили.
CREATE TRIGGER trg_shop_banner_offers_frequency_status_guard
BEFORE UPDATE OF frequency, repeat_minutes, repeat_on_session ON shop_banner_offers
WHEN OLD.status NOT IN ('draft', 'scheduled', 'active')
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_locked');
END;

-- Защита в дълбочина: repeat_minutes ≠ NULL само при every_session; repeat_on_session ≠ NULL само при every_session + 60.
CREATE TRIGGER trg_shop_banner_offers_frequency_coherent
BEFORE UPDATE OF frequency, repeat_minutes, repeat_on_session ON shop_banner_offers
WHEN (NEW.repeat_minutes IS NOT NULL AND NEW.frequency <> 'every_session')
  OR (NEW.repeat_on_session IS NOT NULL AND (NEW.frequency <> 'every_session' OR NEW.repeat_minutes IS NOT 60))
BEGIN
  SELECT RAISE(ABORT, 'shop_promotion_invalid_frequency');
END;

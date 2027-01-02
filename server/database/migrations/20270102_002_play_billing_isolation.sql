-- Google Play Billing v1 — ИЗОЛАЦИЯ между Stripe и Google Play в coin/vip/bundle ledger-ите (адитивна, на DB ниво).
--
-- Контекст: Stripe SQL заявките в coin/vip/bundle магазините НЕ филтрират по `provider` (и не бива да се пипат — Stripe
-- поведението е непроменено). Затова изолацията се гарантира от две страни:
--   1) play_purchases е ЕДИНСТВЕНИЯТ pending източник за Play. Play ledger ред съществува само в синхронния блок на verify
--      (insert → начисляване → paid) и при неуспех се изтрива (rollback); остатъци (срив) се чистят при boot и в maintenance.
--   2) Тригерите по-долу правят кръстосаното използване НЕВЪЗМОЖНО на ниво база, независимо от кода, който я пише:
--        • namespace   : provider='google_play' ⇔ provider_checkout_session_id започва с 'play:' (Stripe сесиите са 'cs_…');
--        • неизменност : provider на съществуващ ред не се сменя;
--        • credit gate : Play ред може да стане 'paid' САМО докато Play service-ът е отворил „gate“ за този purchase_id
--                        (ред в play_credit_gate). Stripe fulfillment (вкл. coin fallback по metadata.purchaseId) не може да
--                        „плати“ Play ред.
--      Всички WHEN условия са НЕВЕРНИ за легитимен Stripe ред (provider='stripe', session 'cs_…' или NULL) → нулев ефект върху
--      Stripe. RAISE(ABORT) не се заглушава от INSERT OR IGNORE.
--
-- Бележка за бъдещи миграции: ако някоя миграция прекрои (table rebuild) coin/vip/bundle_purchase_ledger, тригерите ѝ се губят
-- и трябва да се създадат отново. checkPlayBillingIsolation.ts [K1] проверява, че и трите групи съществуват.

CREATE TABLE IF NOT EXISTS play_credit_gate (
  purchase_id TEXT PRIMARY KEY,
  opened_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ─────────────── coin_purchase_ledger ───────────────
CREATE TRIGGER IF NOT EXISTS trg_coin_purchase_ledger_play_ns_insert
BEFORE INSERT ON coin_purchase_ledger
WHEN (NEW.provider = 'google_play' AND (NEW.provider_checkout_session_id IS NULL OR NEW.provider_checkout_session_id NOT GLOB 'play:?*'))
  OR (NEW.provider <> 'google_play' AND NEW.provider_checkout_session_id GLOB 'play:*')
BEGIN
  SELECT RAISE(ABORT, 'play_isolation: provider и provider_checkout_session_id (play:) са несъвместими');
END;

CREATE TRIGGER IF NOT EXISTS trg_coin_purchase_ledger_play_ns_update
BEFORE UPDATE OF provider, provider_checkout_session_id ON coin_purchase_ledger
WHEN NEW.provider IS NOT OLD.provider
  OR (NEW.provider = 'google_play' AND (NEW.provider_checkout_session_id IS NULL OR NEW.provider_checkout_session_id NOT GLOB 'play:?*'))
  OR (NEW.provider <> 'google_play' AND NEW.provider_checkout_session_id GLOB 'play:*')
BEGIN
  SELECT RAISE(ABORT, 'play_isolation: provider е неизменен и session id трябва да е в namespace-а на доставчика');
END;

CREATE TRIGGER IF NOT EXISTS trg_coin_purchase_ledger_play_credit_gate
BEFORE UPDATE OF status ON coin_purchase_ledger
WHEN NEW.provider = 'google_play' AND NEW.status = 'paid' AND OLD.status IS NOT 'paid'
  AND NOT EXISTS (SELECT 1 FROM play_credit_gate WHERE purchase_id = NEW.purchase_id)
BEGIN
  SELECT RAISE(ABORT, 'play_isolation: Play ред се начислява само през Play service (gate)');
END;

-- ─────────────── vip_purchase_ledger ───────────────
CREATE TRIGGER IF NOT EXISTS trg_vip_purchase_ledger_play_ns_insert
BEFORE INSERT ON vip_purchase_ledger
WHEN (NEW.provider = 'google_play' AND (NEW.provider_checkout_session_id IS NULL OR NEW.provider_checkout_session_id NOT GLOB 'play:?*'))
  OR (NEW.provider <> 'google_play' AND NEW.provider_checkout_session_id GLOB 'play:*')
BEGIN
  SELECT RAISE(ABORT, 'play_isolation: provider и provider_checkout_session_id (play:) са несъвместими');
END;

CREATE TRIGGER IF NOT EXISTS trg_vip_purchase_ledger_play_ns_update
BEFORE UPDATE OF provider, provider_checkout_session_id ON vip_purchase_ledger
WHEN NEW.provider IS NOT OLD.provider
  OR (NEW.provider = 'google_play' AND (NEW.provider_checkout_session_id IS NULL OR NEW.provider_checkout_session_id NOT GLOB 'play:?*'))
  OR (NEW.provider <> 'google_play' AND NEW.provider_checkout_session_id GLOB 'play:*')
BEGIN
  SELECT RAISE(ABORT, 'play_isolation: provider е неизменен и session id трябва да е в namespace-а на доставчика');
END;

CREATE TRIGGER IF NOT EXISTS trg_vip_purchase_ledger_play_credit_gate
BEFORE UPDATE OF status ON vip_purchase_ledger
WHEN NEW.provider = 'google_play' AND NEW.status = 'paid' AND OLD.status IS NOT 'paid'
  AND NOT EXISTS (SELECT 1 FROM play_credit_gate WHERE purchase_id = NEW.purchase_id)
BEGIN
  SELECT RAISE(ABORT, 'play_isolation: Play ред се начислява само през Play service (gate)');
END;

-- ─────────────── bundle_purchase_ledger ───────────────
CREATE TRIGGER IF NOT EXISTS trg_bundle_purchase_ledger_play_ns_insert
BEFORE INSERT ON bundle_purchase_ledger
WHEN (NEW.provider = 'google_play' AND (NEW.provider_checkout_session_id IS NULL OR NEW.provider_checkout_session_id NOT GLOB 'play:?*'))
  OR (NEW.provider <> 'google_play' AND NEW.provider_checkout_session_id GLOB 'play:*')
BEGIN
  SELECT RAISE(ABORT, 'play_isolation: provider и provider_checkout_session_id (play:) са несъвместими');
END;

CREATE TRIGGER IF NOT EXISTS trg_bundle_purchase_ledger_play_ns_update
BEFORE UPDATE OF provider, provider_checkout_session_id ON bundle_purchase_ledger
WHEN NEW.provider IS NOT OLD.provider
  OR (NEW.provider = 'google_play' AND (NEW.provider_checkout_session_id IS NULL OR NEW.provider_checkout_session_id NOT GLOB 'play:?*'))
  OR (NEW.provider <> 'google_play' AND NEW.provider_checkout_session_id GLOB 'play:*')
BEGIN
  SELECT RAISE(ABORT, 'play_isolation: provider е неизменен и session id трябва да е в namespace-а на доставчика');
END;

CREATE TRIGGER IF NOT EXISTS trg_bundle_purchase_ledger_play_credit_gate
BEFORE UPDATE OF status ON bundle_purchase_ledger
WHEN NEW.provider = 'google_play' AND NEW.status = 'paid' AND OLD.status IS NOT 'paid'
  AND NOT EXISTS (SELECT 1 FROM play_credit_gate WHERE purchase_id = NEW.purchase_id)
BEGIN
  SELECT RAISE(ABORT, 'play_isolation: Play ред се начислява само през Play service (gate)');
END;

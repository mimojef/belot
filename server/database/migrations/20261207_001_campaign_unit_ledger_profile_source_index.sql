-- Campaign credit reconciliation — индекс за проверката „вече начислено“.
-- Страниците на сверката (campaignGameHooks.ts: Белот основна, Човече, Свара;
-- campaignPurchaseHooks.ts: покупки) проверяват за всеки ред
--   NOT EXISTS (SELECT 1 FROM campaign_unit_ledger cul
--               WHERE cul.source_type = ? AND cul.profile_id = ? AND cul.source_id = ?)
-- без campaign_id, затова PRIMARY KEY (campaign_id, profile_id, source_type,
-- source_id) е неизползваем и SQLite обхожда ВСИЧКИ редове на профила през
-- idx_campaign_unit_ledger_profile (profile_id, campaign_id). Production
-- диагностика 06.12.2026: една страница 128–207 ms синхронно (етикет
-- all.select.campaign_unit_ledger). Тоя индекс дава точково търсене по трите
-- колони; заявките, логиката и уникалността не се променят. Съществуващите
-- индекси остават. Без ANALYZE.
CREATE INDEX IF NOT EXISTS idx_campaign_unit_ledger_profile_source
  ON campaign_unit_ledger(profile_id, source_type, source_id);

-- Admin → Информация (GET /api/admin/stats) — „нови посетители днес/вчера“
-- броят site_visitors по first_seen_at в половин-отворен интервал:
--   SELECT COUNT(*) FROM site_visitors WHERE first_seen_at >= ? AND first_seen_at < ?
-- Без индекс по first_seen_at SQLite обхождаше ЦЯЛАТА таблица (SCAN
-- site_visitors; посетителите се пазят до 365 дни) — два пъти на заявка.
-- Тоя индекс дава покриващ range seek. first_seen_at се записва само при
-- INSERT на нов посетител и не се обновява при връщане (UPDATE-ите на
-- last_* колоните не пипат индекса). Заявките, логиката и данните не се
-- променят; съществуващите индекси остават. Без ANALYZE.
CREATE INDEX IF NOT EXISTS idx_site_visitors_first_seen_at
  ON site_visitors(first_seen_at);

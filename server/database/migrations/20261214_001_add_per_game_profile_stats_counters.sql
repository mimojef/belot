-- Етап 1 (статистика по игри): отделни броячи за изиграни и спечелени игри по игра.
--
-- Общите profile_progress.completed_games_count / won_games_count НЕ се пипат (от тях зависят
-- нивата, класациите и мисиите). Новите шест колони са разбивка на същите стойности по игра:
--   Белот  <- profile_match_results   (единственият досегашен писач на Белот статистиката)
--   Свара  <- profile_completed_game_ledger, source = 'svara_match'
--   Ludo   <- profile_completed_game_ledger, source = 'ludo_match'
-- Инициализацията е САМО копие на вече отчетеното (без начисляване със задна дата, без
-- измислени стойности): три групирани UPDATE ... FROM, всеки със един проход по източника и
-- търсене по PRIMARY KEY на profile_progress — без корелирани подзаявки за всеки профил.
--
-- Cutover граница (profile_stats_v2_cutover_ms): моментът на прилагане на тази миграция.
--   * Белот мач с matchEnded.endedAt < cutover е завършил по старите правила -> пази се старият
--     портал profile_match_results (room_id, profile_id), така че вече отчетен финал никога не
--     увеличава броячите втори път, а недовършен (маркер след рестарт) се отчита точно веднъж.
--   * Белот мач с endedAt >= cutover се отчита през profile_completed_game_ledger с
--     scope = matchScope на конкретния мач (`<room>:v<версия>`), source = 'belot_match'.
--   * recorded_at редовете преди cutover са единствените, които reconcileLudoMatchWins вижда.
-- Стойността е милисекунди от Unix epoch (като Date.now()); julianday е достъпна във всяка
-- версия на SQLite. ON CONFLICT DO NOTHING: повторно прилагане не мести границата.

ALTER TABLE profile_progress ADD COLUMN belot_completed_games_count INTEGER NOT NULL DEFAULT 0
  CHECK (belot_completed_games_count >= 0);
ALTER TABLE profile_progress ADD COLUMN belot_won_games_count INTEGER NOT NULL DEFAULT 0
  CHECK (belot_won_games_count >= 0);
ALTER TABLE profile_progress ADD COLUMN svara_completed_games_count INTEGER NOT NULL DEFAULT 0
  CHECK (svara_completed_games_count >= 0);
ALTER TABLE profile_progress ADD COLUMN svara_won_games_count INTEGER NOT NULL DEFAULT 0
  CHECK (svara_won_games_count >= 0);
ALTER TABLE profile_progress ADD COLUMN ludo_completed_games_count INTEGER NOT NULL DEFAULT 0
  CHECK (ludo_completed_games_count >= 0);
ALTER TABLE profile_progress ADD COLUMN ludo_won_games_count INTEGER NOT NULL DEFAULT 0
  CHECK (ludo_won_games_count >= 0);

UPDATE profile_progress AS pp
SET belot_completed_games_count = m.games,
    belot_won_games_count = m.wins
FROM (
  SELECT profile_id, COUNT(*) AS games, COALESCE(SUM(did_win), 0) AS wins
  FROM profile_match_results
  WHERE profile_id IS NOT NULL
  GROUP BY profile_id
) AS m
WHERE pp.profile_id = m.profile_id;

UPDATE profile_progress AS pp
SET svara_completed_games_count = m.games,
    svara_won_games_count = m.wins
FROM (
  SELECT profile_id, COUNT(*) AS games, COALESCE(SUM(did_win), 0) AS wins
  FROM profile_completed_game_ledger
  WHERE source = 'svara_match'
  GROUP BY profile_id
) AS m
WHERE pp.profile_id = m.profile_id;

UPDATE profile_progress AS pp
SET ludo_completed_games_count = m.games,
    ludo_won_games_count = m.wins
FROM (
  SELECT profile_id, COUNT(*) AS games, COALESCE(SUM(did_win), 0) AS wins
  FROM profile_completed_game_ledger
  WHERE source = 'ludo_match'
  GROUP BY profile_id
) AS m
WHERE pp.profile_id = m.profile_id;

-- Профили, на които общият брояч не е равен на сбора по игри (непредвидени данни; временните ботове
-- temp-bot-* имат само показни стойности и никога не се отчитат — изключени). Стойности не
-- се коригират и не се измислят: само се отчита броят (и се логва при boot, виж
-- ensureServerDatabaseReady.ts -> reportProfileStatsV2InitMismatches).
INSERT INTO admin_settings (setting_key, setting_value)
SELECT 'profile_stats_v2_init_mismatch_profiles', CAST(COUNT(*) AS TEXT)
FROM profile_progress
WHERE profile_id NOT LIKE 'temp-bot-%'
  AND (completed_games_count <> belot_completed_games_count + svara_completed_games_count + ludo_completed_games_count
    OR won_games_count <> belot_won_games_count + svara_won_games_count + ludo_won_games_count)
ON CONFLICT(setting_key) DO NOTHING;

INSERT INTO admin_settings (setting_key, setting_value)
VALUES (
  'profile_stats_v2_cutover_ms',
  CAST(CAST(ROUND((julianday('now') - 2440587.5) * 86400000.0) AS INTEGER) AS TEXT)
)
ON CONFLICT(setting_key) DO NOTHING;

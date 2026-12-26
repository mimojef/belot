-- „Домино“ (Етап 9Б): отделни броячи за изиграни и спечелени мачове в статистиката на профила.
--
-- Общите profile_progress.completed_games_count / won_games_count НЕ се пипат от тази миграция (от тях зависят нивата, класациите
-- и дневните мисии) — новите две колони са разбивка по игра като тези на Белот/Свара/Човече (миграция 20261214_001). Домино няма
-- минала история (играта още не е пускана), затова няма какво да се инициализира: всички профили започват от 0 и броячите растат
-- САМО през единствения идемпотентен писач (playerProgressStore.recordCompletedGameForProfile, source = 'domino_match').
--
-- Само добавяне на колони (без индекси, тригери и пренаписване на редове) — безопасно върху голяма таблица.

ALTER TABLE profile_progress ADD COLUMN domino_completed_games_count INTEGER NOT NULL DEFAULT 0
  CHECK (domino_completed_games_count >= 0);
ALTER TABLE profile_progress ADD COLUMN domino_won_games_count INTEGER NOT NULL DEFAULT 0
  CHECK (domino_won_games_count >= 0);

-- Етап 2 (нова система за нивата): profile_progress.rank_games_offset.
--
-- Нива 1–50 са непроменени (0..1800 игри). Над 50 стъпката става 100 / 125 / 150 / 175 / 200 игри за
-- ниво (50–60 / 60–70 / 70–80 / 80–90 / 90–99), максимално ниво 99 (общ праг 9100 игри за нов профил).
-- Старата скала над 50 беше 90 игри за ниво без таван.
--
-- Ефективни игри = completed_games_count + rank_games_offset; нивото и прогресът се смятат от тях
-- (server/src/progression/rankProgression.ts). Реалните броячи (completed/won/по игри) НЕ се пипат.
-- Профили под 1800 игри получават offset = 0 (прагове и стъпки 1–50 са идентични) — те остават с
-- DEFAULT 0 и не се докосват от UPDATE-а по-долу.
--
-- За профили с поне 1800 игри (старо ниво >= 50, включително ботовете):
--   k          = (completed - 1800) / 90   (цяла част)  -> старо ниво = 50 + k
--   into_games = (completed - 1800) % 90               -> игри вътре в старото ниво
--   новият праг на нивото thr(k) и стъпка span(k) са по лентите по-горе;
--   прогресът се запазва като процент и се закръгля НАГОРЕ до цяло число игри:
--       progress = (into_games * span + 89) / 90     (= ceil(into_games * span / 90))
--   понеже into_games <= 89 и span >= 100 => progress <= span - 1: миграцията никога не премества
--   профила на следващо ниво, а нивото се запазва точно.
--   offset = thr + progress - completed   (>= 0, защото всяка нова стъпка >= старата 90).
-- Старо ниво >= 99 (completed >= 6210) -> нивото става 99 (таван): offset = MAX(0, 9100 - completed),
-- прогресът е 100%. Единственото изключение от „без понижаване“ е профил над старо ниво 99 (няма такива в
-- Етап 0.5): записаното му ниво се ограничава до 99 в края на миграцията, понеже по-високо ниво вече
-- не съществува.
--
-- Пример: 3618 игри = старо ниво 70, 20% -> k=20, into=18 -> thr=4050, span=150, progress=30,
-- offset = 4050 + 30 - 3618 = 462; ефективни 4080 = ниво 70, 30/150, остават 120 до ниво 71.
--
-- Един групиран UPDATE ... FROM по PRIMARY KEY на profile_progress; без индекси, тригери и таймери.

ALTER TABLE profile_progress ADD COLUMN rank_games_offset INTEGER NOT NULL DEFAULT 0
  CHECK (rank_games_offset >= 0);

UPDATE profile_progress AS pp
SET rank_games_offset = m.new_offset
FROM (
  SELECT profile_id,
         CASE
           WHEN completed_games_count >= 6210 THEN MAX(0, 9100 - completed_games_count)
           ELSE thr + (into_games * span + 89) / 90 - completed_games_count
         END AS new_offset
  FROM (
    SELECT profile_id, completed_games_count, into_games,
           CASE
             WHEN k < 10 THEN 1800 + k * 100
             WHEN k < 20 THEN 2800 + (k - 10) * 125
             WHEN k < 30 THEN 4050 + (k - 20) * 150
             WHEN k < 40 THEN 5550 + (k - 30) * 175
             ELSE 7300 + (k - 40) * 200
           END AS thr,
           CASE
             WHEN k < 10 THEN 100
             WHEN k < 20 THEN 125
             WHEN k < 30 THEN 150
             WHEN k < 40 THEN 175
             ELSE 200
           END AS span
    FROM (
      SELECT profile_id, completed_games_count,
             (completed_games_count - 1800) / 90 AS k,
             (completed_games_count - 1800) % 90 AS into_games
      FROM profile_progress
      WHERE completed_games_count >= 1800
    )
  )
) AS m
WHERE pp.profile_id = m.profile_id;

-- Ниво над 99 не съществува: ограничава записаното ниво (no-op, ако няма такива профили).
UPDATE profile_progress SET rank_level = 99 WHERE rank_level > 99;
UPDATE profiles SET level = 99 WHERE level > 99;

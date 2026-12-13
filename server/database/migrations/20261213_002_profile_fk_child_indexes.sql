-- Административно/собствено окончателно изтриване на профил (Етап 5).
-- `DELETE FROM profiles` проверява всички външни ключове към profiles; когато
-- колоната в дъщерната таблица няма индекс, SQLite обхожда ЦЯЛАТА таблица
-- (веднъж на изтриване) — за ON DELETE CASCADE / SET NULL / NO ACTION. В
-- production диагностиката показа `run.delete.profiles` до 448 ms и
-- `run.update.belot_match_completion_ledger` до 142 ms в главната нишка.
-- Тук се индексират САМО големите/растящи дъщерни таблици, чиито FK колони
-- нямат индекс с водеща тази колона. Заявките, правилата, данните и
-- поведението не се променят; съществуващите индекси остават. Без ANALYZE.
CREATE INDEX IF NOT EXISTS idx_belot_match_completion_ledger_profile_id
  ON belot_match_completion_ledger(profile_id);
CREATE INDEX IF NOT EXISTS idx_site_visitors_first_profile_id
  ON site_visitors(first_profile_id);
CREATE INDEX IF NOT EXISTS idx_round_capot_mission_ledger_profile_id
  ON round_capot_mission_ledger(profile_id);
CREATE INDEX IF NOT EXISTS idx_round_contra_mission_ledger_profile_id
  ON round_contra_mission_ledger(profile_id);
CREATE INDEX IF NOT EXISTS idx_profile_friendships_higher_profile_id
  ON profile_friendships(higher_profile_id);
CREATE INDEX IF NOT EXISTS idx_topic_message_likes_liker_profile_id
  ON topic_message_likes(liker_profile_id);
CREATE INDEX IF NOT EXISTS idx_lobby_chat_messages_sender_profile_id
  ON lobby_chat_messages(sender_profile_id);
CREATE INDEX IF NOT EXISTS idx_tournament_events_actor_profile_id
  ON tournament_events(actor_profile_id);

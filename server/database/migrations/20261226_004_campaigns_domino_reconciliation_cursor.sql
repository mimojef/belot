-- Кампании: курсор на периодичната повторна обработка за „Домино“ (Етап 9Б, допълнение).
--
-- Периодичната повторна обработка на кампаниите пази по един трайно записан курсор на вид източник в campaign_credit_reconciliation_state.
-- Колоната source_type има CHECK ограничение, затова за курсора на „Домино“ ('domino_win') таблицата се пренаписва по образеца на
-- 20261015_001 и 20261201_001: CREATE TABLE ..._new (ТОЧНО копие на live схемата, с единствената промяна в CHECK), копиране на ВСИЧКИ редове
-- без промяна (курсорите на Белот, Белот-наследен, Човече, Свара и трите покупни източника), DROP, RENAME.
-- Към таблицата няма входящи или изходящи FOREIGN KEY и няма отделни индекси (само PRIMARY KEY), затова пренаписването е просто — без
-- PRAGMA foreign_keys и без MANUAL_TRANSACTION маркер.
--
-- Нов курсор за 'domino_win' не се вмъква: създава се при първото сканиране (INSERT OR IGNORE), започвайки от началото на историята —
-- така кампания със задна дата начислява и вече приключилите мачове на „Домино“ в периода ѝ.
--
-- Без други промени: нищо не се изтрива, не се преименува и не се пренася извън описаното.

CREATE TABLE campaign_credit_reconciliation_state_new (
  source_type TEXT PRIMARY KEY CHECK (source_type IN (
    'belot_win', 'belot_win_legacy', 'ludo_win', 'svara_win', 'domino_win', 'package_purchase_coin', 'package_purchase_bundle', 'package_purchase_vip'
  )),
  cursor_event_at TEXT NOT NULL DEFAULT '',
  cursor_source_id TEXT NOT NULL DEFAULT '',
  cursor_profile_id TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO campaign_credit_reconciliation_state_new (
  source_type, cursor_event_at, cursor_source_id, cursor_profile_id, updated_at
)
SELECT source_type, cursor_event_at, cursor_source_id, cursor_profile_id, updated_at
FROM campaign_credit_reconciliation_state;

DROP TABLE campaign_credit_reconciliation_state;

ALTER TABLE campaign_credit_reconciliation_state_new RENAME TO campaign_credit_reconciliation_state;

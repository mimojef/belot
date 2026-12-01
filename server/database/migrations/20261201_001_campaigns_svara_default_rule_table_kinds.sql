-- MANUAL_TRANSACTION_MIGRATION
-- Кампании: „Свара“, общо правило по подразбиране и видове маси (Етап 1).
--
-- 1. „Свара“ в CHECK ограниченията (SQLite няма ALTER за CHECK — FK-safe
--    rebuild, mirror на 20261012_001): campaign_earn_rules.game_kind +'svara',
--    campaign_unit_ledger.source_type +'svara_win',
--    campaign_credit_reconciliation_state.source_type +'svara_win'.
--    CREATE TABLE ..._new са ТОЧНИ копия на live схемата (извлечени от
--    sqlite_master на напълно мигрирана база), с единствената промяна в
--    съответния CHECK. Към тези таблици няма входящи FOREIGN KEY. Всички
--    редове (правила, начисления, курсори) се копират без промяна.
--
-- 2. campaigns — общо правило по подразбиране (default_rule_*) и видове маси
--    (include_private_tables / include_random_tables). Само ADD COLUMN.
--    СЪВМЕСТИМОСТ: всички съществуващи кампании получават
--      • default_rule_enabled = 0 (общото правило е изключено — начисляват
--        точно както досега, само по индивидуалните правила);
--      • include_*_tables = NULL („без филтър“ — досегашната допустимост,
--        включително мачове с неизвестен вид маса).
--    Новите кампании получават стойностите си от приложението (общо правило
--    включено; частни — да, случайни — не).
--
-- 3. campaign_archive_summary.units_from_svara (0 за досегашните архиви —
--    точно: „Свара“ не е можела да начислява).
--
-- 4. belot_match_completion_ledger.table_kind — трайният вид на масата в
--    Белот ('private' | 'random'); NULL = неизвестен (всички досегашни редове,
--    турнир, гост, стари пътища). Историческите редове НЕ се класифицират.
--
-- 5. Индекс за повторната обработка на „Свара“: приключилите мачове по
--    finished_at без четене на тежкия snapshot_json (частичен, покриващ).

PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

-- ── 1a. campaign_earn_rules ────────────────────────────────────────────────
CREATE TABLE campaign_earn_rules_new (
  campaign_id TEXT NOT NULL,
  game_kind TEXT NOT NULL CHECK (game_kind IN ('belot', 'ludo', 'svara')),
  stake_amount INTEGER NOT NULL CHECK (stake_amount >= 0),
  units_per_win INTEGER NOT NULL CHECK (units_per_win >= 0), credit_mode TEXT NOT NULL DEFAULT 'winner_only'
  CHECK (credit_mode IN ('winner_only', 'all_participants')),
  PRIMARY KEY (campaign_id, game_kind, stake_amount),
  FOREIGN KEY (campaign_id) REFERENCES campaigns(campaign_id) ON DELETE RESTRICT
);

INSERT INTO campaign_earn_rules_new (campaign_id, game_kind, stake_amount, units_per_win, credit_mode)
SELECT campaign_id, game_kind, stake_amount, units_per_win, credit_mode
FROM campaign_earn_rules;

DROP TABLE campaign_earn_rules;

ALTER TABLE campaign_earn_rules_new RENAME TO campaign_earn_rules;

-- ── 1b. campaign_unit_ledger ───────────────────────────────────────────────
CREATE TABLE campaign_unit_ledger_new (
  campaign_id TEXT NOT NULL,
  profile_id TEXT NULL,
  source_type TEXT NOT NULL CHECK (
    source_type IN ('belot_win', 'ludo_win', 'svara_win', 'package_purchase', 'admin_adjustment')
  ),
  source_id TEXT NOT NULL CHECK (trim(source_id) <> ''),
  units_amount INTEGER NOT NULL,
  -- Authoritative момент на самото събитие (match-ended / purchase fulfillment),
  -- ОТДЕЛНО от created_at (момент на INSERT, може да е по-късен при
  -- reconciliation backfill).
  event_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, deleted_profile_id_snapshot TEXT NULL,
  PRIMARY KEY (campaign_id, profile_id, source_type, source_id),
  FOREIGN KEY (campaign_id) REFERENCES campaigns(campaign_id) ON DELETE RESTRICT,
  FOREIGN KEY (profile_id) REFERENCES profiles(profile_id) ON DELETE SET NULL
);

INSERT INTO campaign_unit_ledger_new (
  campaign_id, profile_id, source_type, source_id, units_amount, event_at, created_at, deleted_profile_id_snapshot
)
SELECT campaign_id, profile_id, source_type, source_id, units_amount, event_at, created_at, deleted_profile_id_snapshot
FROM campaign_unit_ledger;

DROP TABLE campaign_unit_ledger;

ALTER TABLE campaign_unit_ledger_new RENAME TO campaign_unit_ledger;

CREATE INDEX idx_campaign_unit_ledger_profile
  ON campaign_unit_ledger(profile_id, campaign_id);

CREATE INDEX idx_campaign_unit_ledger_event_at
  ON campaign_unit_ledger(campaign_id, event_at);

-- ── 1c. campaign_credit_reconciliation_state ───────────────────────────────
CREATE TABLE campaign_credit_reconciliation_state_new (
  source_type TEXT PRIMARY KEY CHECK (source_type IN (
    'belot_win', 'belot_win_legacy', 'ludo_win', 'svara_win', 'package_purchase_coin', 'package_purchase_bundle', 'package_purchase_vip'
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

-- ── 2. campaigns: общо правило и видове маси ───────────────────────────────
ALTER TABLE campaigns ADD COLUMN default_rule_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (default_rule_enabled IN (0, 1));
ALTER TABLE campaigns ADD COLUMN default_rule_belot INTEGER NOT NULL DEFAULT 0
  CHECK (default_rule_belot IN (0, 1));
ALTER TABLE campaigns ADD COLUMN default_rule_ludo INTEGER NOT NULL DEFAULT 0
  CHECK (default_rule_ludo IN (0, 1));
ALTER TABLE campaigns ADD COLUMN default_rule_svara INTEGER NOT NULL DEFAULT 0
  CHECK (default_rule_svara IN (0, 1));
ALTER TABLE campaigns ADD COLUMN default_rule_units_per_win INTEGER NOT NULL DEFAULT 1
  CHECK (default_rule_units_per_win >= 1);
ALTER TABLE campaigns ADD COLUMN default_rule_credit_mode TEXT NOT NULL DEFAULT 'winner_only'
  CHECK (default_rule_credit_mode IN ('winner_only', 'all_participants'));
-- NULL и в двете = досегашната допустимост (без филтър). Двете са или NULL,
-- или зададени заедно — гарантира се от приложението (campaignAdminStore).
ALTER TABLE campaigns ADD COLUMN include_private_tables INTEGER NULL
  CHECK (include_private_tables IS NULL OR include_private_tables IN (0, 1));
ALTER TABLE campaigns ADD COLUMN include_random_tables INTEGER NULL
  CHECK (include_random_tables IS NULL OR include_random_tables IN (0, 1));

-- ── 3. Архивно обобщение ───────────────────────────────────────────────────
ALTER TABLE campaign_archive_summary ADD COLUMN units_from_svara INTEGER NOT NULL DEFAULT 0;

-- ── 4. Белот: трайният вид на масата ───────────────────────────────────────
ALTER TABLE belot_match_completion_ledger ADD COLUMN table_kind TEXT NULL
  CHECK (table_kind IS NULL OR table_kind IN ('private', 'random'));

-- ── 5. „Свара“: приключилите мачове по момента на приключване ──────────────
CREATE INDEX IF NOT EXISTS idx_svara_match_snapshots_finished_at
  ON svara_match_snapshots(finished_at, match_id)
  WHERE match_status = 'finished';

CREATE TABLE IF NOT EXISTS server_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO server_migrations (filename)
  VALUES ('20261201_001_campaigns_svara_default_rule_table_kinds.sql');

COMMIT;

PRAGMA foreign_keys = ON;

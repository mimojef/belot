-- MANUAL_TRANSACTION_MIGRATION
-- Кампании: „Домино“ (Етап 9Б) — единици за победа в приключил мач на Домино.
--
-- 1. „Домино“ в CHECK ограниченията (SQLite няма ALTER за CHECK — FK-safe rebuild, по образеца на 20261201_001):
--      campaign_earn_rules.game_kind      +'domino'
--      campaign_unit_ledger.source_type   +'domino_win'
--    CREATE TABLE ..._new са ТОЧНИ копия на live схемата (извлечени от sqlite_master на напълно мигрирана база), с единствената промяна
--    в съответния CHECK. Към двете таблици няма входящи FOREIGN KEY; всички редове се копират без промяна; индексите се създават наново
--    (вкл. idx_campaign_unit_ledger_profile_source от 20261207_001).
--    campaign_credit_reconciliation_state НЕ се пипа тук: курсорът на „Домино“ ('domino_win') за периодичната повторна обработка (кампания със задна дата) е в
--    следващата миграция 20261226_004. Незабавното начисляване върви от трайния outbox на Домино (повтаря се до успех, вкл. след рестарт).
--
-- 2. campaigns.default_rule_domino — общото правило важи и за „Домино“. СЪВМЕСТИМОСТ: всички досегашни кампании получават 0 (изключено) —
--    начисляват точно както досега; новите кампании получават стойността си от приложението (включено).
--
-- 3. campaign_archive_summary.units_from_domino (0 за досегашните архиви — точно: „Домино“ не е можело да начислява).
--
-- Без други промени: нищо не се изтрива, не се преименува и не се пренася извън описаното.

PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

-- ── 1a. campaign_earn_rules ────────────────────────────────────────────────
CREATE TABLE campaign_earn_rules_new (
  campaign_id TEXT NOT NULL,
  game_kind TEXT NOT NULL CHECK (game_kind IN ('belot', 'ludo', 'svara', 'domino')),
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
    source_type IN ('belot_win', 'ludo_win', 'svara_win', 'domino_win', 'package_purchase', 'admin_adjustment')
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

CREATE INDEX idx_campaign_unit_ledger_profile_source
  ON campaign_unit_ledger(profile_id, source_type, source_id);

-- ── 2. campaigns: общото правило и за „Домино“ ─────────────────────────────
ALTER TABLE campaigns ADD COLUMN default_rule_domino INTEGER NOT NULL DEFAULT 0
  CHECK (default_rule_domino IN (0, 1));

-- ── 3. Архивно обобщение ───────────────────────────────────────────────────
ALTER TABLE campaign_archive_summary ADD COLUMN units_from_domino INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS server_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO server_migrations (filename)
  VALUES ('20261226_003_campaigns_domino.sql');

COMMIT;

PRAGMA foreign_keys = ON;

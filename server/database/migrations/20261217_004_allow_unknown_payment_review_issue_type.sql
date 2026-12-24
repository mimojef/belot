PRAGMA foreign_keys = ON;

-- „Празнични оферти“, Етап 2 — плащане с изрично зададен, но НЕПОЗНАТ
-- metadata.purchaseType (напр. сесия, създадена от по-нова версия на сървъра)
-- не бива да се третира като жълтици и не бива да се губи тихо: записва се в
-- payment_review_issues с purchase_type='unknown' и никога не се кредитира
-- автоматично. CHECK-ът на purchase_type (последно 20261217_002) не го
-- допуска, а SQLite не може да промени CHECK, затова таблицата се преизгражда
-- (няма FK към нея и от нея; всички редове и колони се запазват).

CREATE TABLE payment_review_issues_new (
  issue_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'stripe',
  checkout_session_id TEXT NOT NULL,
  stripe_event_id TEXT,
  stripe_payment_intent_id TEXT,
  purchase_type TEXT NOT NULL CHECK (
    purchase_type IN ('coin', 'vip', 'bundle', 'profile_customization', 'offer', 'unknown')
  ),
  purchase_id TEXT,
  metadata_purchase_id TEXT,
  payer_profile_id TEXT,
  issue_kind TEXT NOT NULL CHECK (
    issue_kind IN (
      'purchase_not_found',
      'purchase_id_mismatch',
      'currency_mismatch',
      'amount_mismatch',
      'duplicate_payment',
      'not_creditable',
      'credit_failed'
    )
  ),
  detail TEXT NOT NULL,
  stripe_amount_total INTEGER,
  stripe_currency TEXT,
  expected_amount INTEGER,
  expected_currency TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (
    status IN ('open', 'resolved')
  ),
  occurrences INTEGER NOT NULL DEFAULT 1,
  first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at TEXT,
  resolution_note TEXT,
  is_transient INTEGER NOT NULL DEFAULT 0 CHECK (is_transient IN (0, 1)),
  UNIQUE (checkout_session_id, issue_kind)
);

INSERT INTO payment_review_issues_new (
  issue_id, provider, checkout_session_id, stripe_event_id, stripe_payment_intent_id,
  purchase_type, purchase_id, metadata_purchase_id, payer_profile_id, issue_kind,
  detail, stripe_amount_total, stripe_currency, expected_amount, expected_currency,
  status, occurrences, first_seen_at, last_seen_at, resolved_at, resolution_note, is_transient
)
SELECT
  issue_id, provider, checkout_session_id, stripe_event_id, stripe_payment_intent_id,
  purchase_type, purchase_id, metadata_purchase_id, payer_profile_id, issue_kind,
  detail, stripe_amount_total, stripe_currency, expected_amount, expected_currency,
  status, occurrences, first_seen_at, last_seen_at, resolved_at, resolution_note, is_transient
FROM payment_review_issues;

DROP TABLE payment_review_issues;

ALTER TABLE payment_review_issues_new RENAME TO payment_review_issues;

CREATE INDEX IF NOT EXISTS idx_payment_review_issues_status
  ON payment_review_issues(status, first_seen_at);

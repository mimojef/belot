// Домино — схемата на устойчивото съхранение (Етап 4Б). САМО за изолирана тестова база: това НЕ е production миграция и не се намира в
// `server/database/migrations` (решение на собственика — раздел 27.1/27.10 от docs/domino-architecture.md). В кода на сървъра няма функция,
// която да прилага схемата: тестовете я прилагат през `scripts/dominoTestDb.ts`; store-ът само ПРОВЕРЯВА, че всички обекти съществуват
// (`schema-missing` иначе). Production миграция се прави едва по изрично нареждане — тогава този текст се пренася като миграция.
//
// Принципи на схемата:
//   • Един собственик на транзакцията: всички таблици са на ЕДНА връзка и се променят в една `BEGIN IMMEDIATE` транзакция.
//   • Контролна сума: `snapshot_sha256` = SHA-256 (hex) на ТОЧНИЯ записан текст `snapshot_json`.
//   • Участниците са отделна таблица с индексирано търсене по профил и ЧАСТИЧЕН UNIQUE индекс: профил с активно участие не може да има второ.
//   • Крайният резултат и данните за масата са ИЗВЪН игровия snapshot (четими и при повреден snapshot).
//   • Outbox с два вида краен ефект (`match-finished`, `match-cancelled`) и най-много един краен ефект на мач (частичен UNIQUE индекс).
//   • Доказателствата не се изтриват и крайните редове не се променят — тригери на ниво база (втора защита след кода).

export const DOMINO_STORE_SCHEMA_VERSION = 1

/** Таблиците на Домино. */
export const DOMINO_STORE_TABLES = [
  'domino_match_snapshots',
  'domino_match_tables',
  'domino_match_players',
  'domino_match_results',
  'domino_outbox',
] as const

export type DominoStoreRequiredObject = { type: 'table' | 'index' | 'trigger'; name: string }

/** Обектите, които store-ът изисква при отваряне (липсващ → `schema-missing`). */
export const DOMINO_STORE_REQUIRED_OBJECTS: readonly DominoStoreRequiredObject[] = Object.freeze([
  ...DOMINO_STORE_TABLES.map((name): DominoStoreRequiredObject => ({ type: 'table', name })),
  { type: 'index', name: 'idx_domino_match_snapshots_active' },
  { type: 'index', name: 'ux_domino_players_active_profile' },
  { type: 'index', name: 'idx_domino_players_unseen' },
  { type: 'index', name: 'idx_domino_outbox_pending' },
  { type: 'index', name: 'ux_domino_outbox_terminal_per_match' },
  { type: 'trigger', name: 'trg_domino_snapshots_terminal_immutable' },
  { type: 'trigger', name: 'trg_domino_snapshots_revision_monotonic' },
  { type: 'trigger', name: 'trg_domino_results_immutable' },
  { type: 'trigger', name: 'trg_domino_tables_immutable' },
  { type: 'trigger', name: 'trg_domino_players_identity_immutable' },
  { type: 'trigger', name: 'trg_domino_outbox_payload_immutable' },
  { type: 'trigger', name: 'trg_domino_snapshots_no_delete' },
  { type: 'trigger', name: 'trg_domino_tables_no_delete' },
  { type: 'trigger', name: 'trg_domino_players_no_delete' },
  { type: 'trigger', name: 'trg_domino_results_no_delete' },
  { type: 'trigger', name: 'trg_domino_outbox_no_delete' },
])

export const DOMINO_STORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS domino_match_snapshots (
  match_id TEXT PRIMARY KEY CHECK (length(match_id) BETWEEN 1 AND 128),
  format_version INTEGER NOT NULL CHECK (format_version >= 1),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  match_status TEXT NOT NULL CHECK (match_status IN ('in-progress', 'finished', 'cancelled')),
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  snapshot_sha256 TEXT NOT NULL CHECK (length(snapshot_sha256) = 64),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
  finished_at_ms INTEGER NULL,
  cancelled_at_ms INTEGER NULL,
  CHECK ((match_status = 'finished') = (finished_at_ms IS NOT NULL)),
  CHECK ((match_status = 'cancelled') = (cancelled_at_ms IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_domino_match_snapshots_active
  ON domino_match_snapshots(match_id) WHERE match_status = 'in-progress';

CREATE TABLE IF NOT EXISTS domino_match_tables (
  match_id TEXT PRIMARY KEY REFERENCES domino_match_snapshots(match_id),
  table_id TEXT NOT NULL UNIQUE CHECK (length(table_id) BETWEEN 1 AND 128),
  creator_profile_id TEXT NOT NULL CHECK (length(creator_profile_id) BETWEEN 1 AND 128),
  entry_fee INTEGER NOT NULL CHECK (entry_fee >= 0),
  capacity INTEGER NOT NULL CHECK (capacity IN (2, 4)),
  turn_seconds INTEGER NOT NULL CHECK (turn_seconds IN (5, 10, 15, 20, 30)),
  target_score INTEGER NOT NULL CHECK (target_score >= 1),
  settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
  started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0)
);

CREATE TABLE IF NOT EXISTS domino_match_players (
  match_id TEXT NOT NULL REFERENCES domino_match_snapshots(match_id),
  profile_id TEXT NOT NULL CHECK (length(profile_id) BETWEEN 1 AND 128),
  seat INTEGER NOT NULL CHECK (seat >= 0 AND seat <= 3),
  status TEXT NOT NULL CHECK (status IN ('active', 'leaving', 'eliminated')),
  commitment INTEGER NOT NULL CHECK (commitment IN (0, 1)),
  final_score INTEGER NULL,
  result_due INTEGER NOT NULL DEFAULT 0 CHECK (result_due IN (0, 1)),
  result_seen_at_ms INTEGER NULL,
  PRIMARY KEY (match_id, profile_id),
  CHECK (commitment = 0 OR status = 'active'),
  CHECK (result_seen_at_ms IS NULL OR result_due = 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_domino_players_active_profile
  ON domino_match_players(profile_id) WHERE commitment = 1;

CREATE INDEX IF NOT EXISTS idx_domino_players_unseen
  ON domino_match_players(profile_id) WHERE result_due = 1 AND result_seen_at_ms IS NULL;

CREATE TABLE IF NOT EXISTS domino_match_results (
  match_id TEXT PRIMARY KEY REFERENCES domino_match_snapshots(match_id),
  winner_profile_id TEXT NOT NULL CHECK (length(winner_profile_id) BETWEEN 1 AND 128),
  reason TEXT NOT NULL CHECK (reason IN ('target', 'last-remaining')),
  winner_controlled_by_bot INTEGER NOT NULL CHECK (winner_controlled_by_bot IN (0, 1)),
  initial_player_count INTEGER NOT NULL CHECK (initial_player_count IN (2, 4)),
  final_revision INTEGER NOT NULL CHECK (final_revision >= 1),
  finished_at_ms INTEGER NOT NULL CHECK (finished_at_ms >= 0)
);

CREATE TABLE IF NOT EXISTS domino_outbox (
  outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES domino_match_snapshots(match_id),
  event_type TEXT NOT NULL CHECK (event_type IN ('match-finished', 'match-cancelled')),
  idempotency_key TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  delivered_at_ms INTEGER NULL,
  delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0)
);

CREATE INDEX IF NOT EXISTS idx_domino_outbox_pending
  ON domino_outbox(outbox_id) WHERE delivered_at_ms IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_domino_outbox_terminal_per_match
  ON domino_outbox(match_id) WHERE event_type IN ('match-finished', 'match-cancelled');

CREATE TRIGGER IF NOT EXISTS trg_domino_snapshots_terminal_immutable
BEFORE UPDATE ON domino_match_snapshots
WHEN OLD.match_status <> 'in-progress'
BEGIN
  SELECT RAISE(ABORT, 'domino: a finished or cancelled match is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_snapshots_revision_monotonic
BEFORE UPDATE ON domino_match_snapshots
WHEN NEW.revision < OLD.revision OR NEW.match_id <> OLD.match_id
BEGIN
  SELECT RAISE(ABORT, 'domino: the revision never decreases and the identity never changes');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_results_immutable
BEFORE UPDATE ON domino_match_results
BEGIN
  SELECT RAISE(ABORT, 'domino: a fixed result is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_tables_immutable
BEFORE UPDATE ON domino_match_tables
BEGIN
  SELECT RAISE(ABORT, 'domino: the table record of a started match is immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_players_identity_immutable
BEFORE UPDATE OF match_id, profile_id, seat ON domino_match_players
BEGIN
  SELECT RAISE(ABORT, 'domino: the participants of a match are immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_outbox_payload_immutable
BEFORE UPDATE OF match_id, event_type, idempotency_key, payload_json, created_at_ms ON domino_outbox
BEGIN
  SELECT RAISE(ABORT, 'domino: an outbox event is immutable (only the delivery columns change)');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_snapshots_no_delete
BEFORE DELETE ON domino_match_snapshots
BEGIN
  SELECT RAISE(ABORT, 'domino: financial evidence is never deleted');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_tables_no_delete
BEFORE DELETE ON domino_match_tables
BEGIN
  SELECT RAISE(ABORT, 'domino: financial evidence is never deleted');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_players_no_delete
BEFORE DELETE ON domino_match_players
BEGIN
  SELECT RAISE(ABORT, 'domino: financial evidence is never deleted');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_results_no_delete
BEFORE DELETE ON domino_match_results
BEGIN
  SELECT RAISE(ABORT, 'domino: financial evidence is never deleted');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_outbox_no_delete
BEFORE DELETE ON domino_outbox
BEGIN
  SELECT RAISE(ABORT, 'domino: financial evidence is never deleted');
END;
`

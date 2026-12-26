// Домино — схемата на устойчивото съхранение (Етап 4Б). Това е ИЗТОЧНИКЪТ на схемата: тестовете я прилагат през `scripts/dominoTestDb.ts`, а в кода на сървъра няма функция, която да я прилага — store-ът само ПРОВЕРЯВА,
// че всички обекти съществуват (`schema-missing` иначе). По нареждане на собственика (Етап 9А, 26.12.2026) текстът е пренесен като ПОДГОТВЕНА production миграция `server/database/migrations/20261226_001_create_domino_store.sql`
// (точно `DOMINO_STORE_SCHEMA_SQL`; проверката `check:domino-cancel-notice-stage9a` пази двата текста еднакви). Изпълнението ѝ върху production е отделно решение; миграцията се прилага от общия runner при старт на сървъра.
//
// Принципи на схемата:
//   • Един собственик на транзакцията: всички таблици са на ЕДНА връзка и се променят в една `BEGIN IMMEDIATE` транзакция.
//   • Контролна сума: `snapshot_sha256` = SHA-256 (hex) на ТОЧНИЯ записан текст `snapshot_json`.
//   • Участниците са отделна таблица с индексирано търсене по профил и ЧАСТИЧЕН UNIQUE индекс: профил с активно участие не може да има второ.
//   • Крайният резултат и данните за масата са ИЗВЪН игровия snapshot (четими и при повреден snapshot).
//   • Outbox с два вида краен ефект (`match-finished`, `match-cancelled`) и най-много един краен ефект на мач (частичен UNIQUE индекс).
//   • Доказателствата не се изтриват и крайните редове не се променят — тригери на ниво база (втора защита след кода).
//   • Известие за анулиран мач (Етап 9А, раздел 53): `domino_match_players.cancel_due` / `cancel_seen_at_ms` — същата жизнена линия като `result_due` / `result_seen_at_ms`: записва се в СЪЩАТА транзакция, която анулира мача
//     (`cancelMatch`), не се губи при рестарт и се потвърждава изрично от играча. Сумата НЕ се копира в известието — чете се от финансовия ledger (`domino_stake_refund`) в момента на показването.
//   • Изтриване на профил (Етап 5Ж, R4): единственото разрешено изменение на приключен мач е АНОНИМИЗАЦИЯ — профилът се заменя с несвързан заместител `deleted-` + 32 hex (нов за всеки мач, като
//     `ludo_room_matches`), а оригиналният идентификатор остава само в `domino_match_players.deleted_profile_id_snapshot` (атрибуция на доказателствата, като `deleted_profile_id_snapshot` на
//     финансовите регистри). Тригерите допускат точно тази форма (приключен мач, непразна снимка, заместител в точния формат, същият заместител във всички редове на мача) и нищо друго.

export const DOMINO_STORE_SCHEMA_VERSION = 1

/** Форматът на несвързания заместител на изтрит профил (както `ludo_room_matches`: `deleted-` + 32 hex). */
export const DOMINO_DELETED_ALIAS_PREFIX = 'deleted-'
export const DOMINO_DELETED_ALIAS_GLOB = `deleted-${'[0-9a-f]'.repeat(32)}`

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
  { type: 'index', name: 'idx_domino_players_profile' },
  { type: 'index', name: 'idx_domino_players_cancel_unseen' },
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

/** Условие „в мача има анонимизиран участник“ — вратата на останалите тригери (анонимизацията започва от таблицата на участниците). */
const MATCH_HAS_ANONYMIZED_PLAYER = (matchIdExpr: string): string =>
  `EXISTS (SELECT 1 FROM domino_match_players ap WHERE ap.match_id = ${matchIdExpr} AND ap.deleted_profile_id_snapshot IS NOT NULL)`

/**
 * Петте тригера, които допускат САМО анонимизация (Етап 5Ж, R4). Генерират се от един източник — и за свежата схема (`CREATE TRIGGER IF NOT EXISTS`), и за надграждането на стара изолирана база
 * (`DROP TRIGGER IF EXISTS` + `CREATE TRIGGER`) — за да са идентични. Всяко друго изменение на тези редове е `RAISE(ABORT)`, както преди.
 */
export function buildAnonymizationAwareTriggersSql(ifNotExists: boolean, only?: readonly string[]): string {
  const create = (name: string): string => (ifNotExists ? `CREATE TRIGGER IF NOT EXISTS ${name}` : `DROP TRIGGER IF EXISTS ${name};\nCREATE TRIGGER ${name}`)
  const wanted = (name: string): boolean => only === undefined || only.includes(name)
  const parts: string[] = []
  // Приключен/анулиран мач: само `snapshot_json` + `snapshot_sha256`, и само когато мачът има анонимизиран участник (редът на анонимизацията — участниците първи).
  if (wanted('trg_domino_snapshots_terminal_immutable')) parts.push(`${create('trg_domino_snapshots_terminal_immutable')}
BEFORE UPDATE ON domino_match_snapshots
WHEN OLD.match_status <> 'in-progress' AND NOT (
  NEW.match_id IS OLD.match_id AND NEW.format_version IS OLD.format_version AND NEW.revision IS OLD.revision AND NEW.match_status IS OLD.match_status
  AND NEW.created_at_ms IS OLD.created_at_ms AND NEW.updated_at_ms IS OLD.updated_at_ms AND NEW.finished_at_ms IS OLD.finished_at_ms AND NEW.cancelled_at_ms IS OLD.cancelled_at_ms
  AND ${MATCH_HAS_ANONYMIZED_PLAYER('OLD.match_id')}
)
BEGIN
  SELECT RAISE(ABORT, 'domino: a finished or cancelled match is immutable (only anonymization of a deleted profile may rewrite the snapshot text)');
END;`)
  // Краен резултат: само `winner_profile_id`, и само в заместителя на същия участник (редът на участниците е с `deleted_profile_id_snapshot` = старата стойност).
  if (wanted('trg_domino_results_immutable')) parts.push(`${create('trg_domino_results_immutable')}
BEFORE UPDATE ON domino_match_results
WHEN NEW.match_id IS NOT OLD.match_id OR NEW.reason IS NOT OLD.reason OR NEW.winner_controlled_by_bot IS NOT OLD.winner_controlled_by_bot
  OR NEW.initial_player_count IS NOT OLD.initial_player_count OR NEW.final_revision IS NOT OLD.final_revision OR NEW.finished_at_ms IS NOT OLD.finished_at_ms
  OR (NEW.winner_profile_id IS NOT OLD.winner_profile_id AND NOT (
    OLD.winner_profile_id NOT GLOB 'deleted-*' AND NEW.winner_profile_id GLOB '${DOMINO_DELETED_ALIAS_GLOB}'
    AND EXISTS (SELECT 1 FROM domino_match_players wp WHERE wp.match_id = OLD.match_id AND wp.deleted_profile_id_snapshot = OLD.winner_profile_id AND wp.profile_id = NEW.winner_profile_id)
  ))
BEGIN
  SELECT RAISE(ABORT, 'domino: a fixed result is immutable (only the winner of a deleted profile may be replaced by its anonymous alias)');
END;`)
  // Масата на мача: само `creator_profile_id`, по същото правило.
  if (wanted('trg_domino_tables_immutable')) parts.push(`${create('trg_domino_tables_immutable')}
BEFORE UPDATE ON domino_match_tables
WHEN NEW.match_id IS NOT OLD.match_id OR NEW.table_id IS NOT OLD.table_id OR NEW.entry_fee IS NOT OLD.entry_fee OR NEW.capacity IS NOT OLD.capacity
  OR NEW.turn_seconds IS NOT OLD.turn_seconds OR NEW.target_score IS NOT OLD.target_score OR NEW.settings_json IS NOT OLD.settings_json OR NEW.started_at_ms IS NOT OLD.started_at_ms
  OR (NEW.creator_profile_id IS NOT OLD.creator_profile_id AND NOT (
    OLD.creator_profile_id NOT GLOB 'deleted-*' AND NEW.creator_profile_id GLOB '${DOMINO_DELETED_ALIAS_GLOB}'
    AND EXISTS (SELECT 1 FROM domino_match_players cp WHERE cp.match_id = OLD.match_id AND cp.deleted_profile_id_snapshot = OLD.creator_profile_id AND cp.profile_id = NEW.creator_profile_id)
  ))
BEGIN
  SELECT RAISE(ABORT, 'domino: the table record of a started match is immutable (only the creator of a deleted profile may be replaced by its anonymous alias)');
END;`)
  // Участниците: самоличността (match_id, seat) е неизменна; `profile_id` → заместител САМО при приключен мач без активно участие, и СЪЩАТА заявка записва старата стойност в снимката.
  if (wanted('trg_domino_players_identity_immutable')) parts.push(`${create('trg_domino_players_identity_immutable')}
BEFORE UPDATE OF match_id, profile_id, seat, deleted_profile_id_snapshot ON domino_match_players
WHEN NEW.match_id IS NOT OLD.match_id OR NEW.seat IS NOT OLD.seat
  OR ((NEW.profile_id IS NOT OLD.profile_id OR NEW.deleted_profile_id_snapshot IS NOT OLD.deleted_profile_id_snapshot) AND NOT (
    OLD.commitment = 0 AND OLD.deleted_profile_id_snapshot IS NULL AND OLD.profile_id NOT GLOB 'deleted-*'
    AND NEW.deleted_profile_id_snapshot IS OLD.profile_id AND NEW.profile_id GLOB '${DOMINO_DELETED_ALIAS_GLOB}'
    AND EXISTS (SELECT 1 FROM domino_match_snapshots ms WHERE ms.match_id = OLD.match_id AND ms.match_status <> 'in-progress')
  ))
BEGIN
  SELECT RAISE(ABORT, 'domino: the participants of a match are immutable (only anonymization of a deleted profile in a finished match)');
END;`)
  // Outbox: полезният товар се пренаписва само за ДОСТАВЕНО събитие на мач с анонимизиран участник; ключовете и редът са неизменни.
  if (wanted('trg_domino_outbox_payload_immutable')) parts.push(`${create('trg_domino_outbox_payload_immutable')}
BEFORE UPDATE OF match_id, event_type, idempotency_key, payload_json, created_at_ms ON domino_outbox
WHEN NEW.match_id IS NOT OLD.match_id OR NEW.event_type IS NOT OLD.event_type OR NEW.idempotency_key IS NOT OLD.idempotency_key OR NEW.created_at_ms IS NOT OLD.created_at_ms
  OR (NEW.payload_json IS NOT OLD.payload_json AND NOT (OLD.delivered_at_ms IS NOT NULL AND ${MATCH_HAS_ANONYMIZED_PLAYER('OLD.match_id')}))
BEGIN
  SELECT RAISE(ABORT, 'domino: an outbox event is immutable (only the delivery columns change; a delivered payload may be anonymized)');
END;`)
  return parts.join('\n\n')
}

/**
 * Надграждане на стара ИЗОЛИРАНА база (Етап 4Б–5Е) до схемата на Етап 5Ж: колоната-снимка, индексът по профил и новите тригери. Подготвено и тествано върху изолирано копие с данни
 * (`check:domino-deletion-stage5j`); **не е миграция и не се прилага никъде** — в production Домино още няма схема, а първата миграция пренася `DOMINO_STORE_SCHEMA_SQL` (вече с всичко това).
 * НЕ е идемпотентно: `ALTER TABLE ADD COLUMN` се изпълнява веднъж — извикващият проверява `pragma_table_info`.
 */
export const DOMINO_STORE_UPGRADE_5J_SQL = `
ALTER TABLE domino_match_players ADD COLUMN deleted_profile_id_snapshot TEXT NULL CHECK (deleted_profile_id_snapshot IS NULL OR length(deleted_profile_id_snapshot) BETWEEN 1 AND 128);
CREATE INDEX IF NOT EXISTS idx_domino_players_profile ON domino_match_players(profile_id);
${buildAnonymizationAwareTriggersSql(false)}
`

/**
 * Етап 9А: известието за анулиран мач — две колони върху участниците (по участник, както `result_due`/`result_seen_at_ms`) и частичен индекс само за непотвърдените. Една и съща дефиниция на колоните е
 * и в свежата схема, и в надграждането (ALTER TABLE ADD COLUMN допуска колонен CHECK, включително към другата колона), за да са двете схеми идентични.
 */
const DOMINO_CANCEL_NOTICE_COLUMNS_SQL = {
  cancelDue: 'cancel_due INTEGER NOT NULL DEFAULT 0 CHECK (cancel_due IN (0, 1))',
  cancelSeen: 'cancel_seen_at_ms INTEGER NULL CHECK (cancel_seen_at_ms IS NULL OR cancel_due = 1)',
} as const

const DOMINO_CANCEL_NOTICE_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_domino_players_cancel_unseen
  ON domino_match_players(profile_id) WHERE cancel_due = 1 AND cancel_seen_at_ms IS NULL;`

/**
 * Надграждане на стара ИЗОЛИРАНА база (Етап 4Б–8) до схемата на Етап 9А: две колони върху участниците и индексът за непотвърдените известия. Подготвено и тествано върху изолирано копие с данни
 * (`check:domino-cancel-notice-stage9a`); **не се прилага от сървъра** — production миграцията е `server/database/migrations/20261226_001_create_domino_store.sql` (свежата схема, вече с всичко това).
 * НЕ е идемпотентно: `ALTER TABLE ADD COLUMN` се изпълнява веднъж — извикващият проверява `pragma_table_info`. Съществуващите редове получават `cancel_due = 0` (за вече анулирани мачове известие няма — те не са виждани от клиент).
 */
export const DOMINO_STORE_UPGRADE_9_SQL = `
ALTER TABLE domino_match_players ADD COLUMN ${DOMINO_CANCEL_NOTICE_COLUMNS_SQL.cancelDue};
ALTER TABLE domino_match_players ADD COLUMN ${DOMINO_CANCEL_NOTICE_COLUMNS_SQL.cancelSeen};
${DOMINO_CANCEL_NOTICE_INDEX_SQL}
`

/**
 * Надграждане на стара ИЗОЛИРАНА база до схемата на Етап 9Б: покриващият частичен индекс за админ отчета „Изиграни игри“ (идемпотентно; не е в задължителните обекти на store-а). Не е миграция —
 * production миграцията е `20261226_001_create_domino_store.sql` (свежата схема, вече с индекса).
 */
export const DOMINO_STORE_UPGRADE_9B_SQL = `
CREATE INDEX IF NOT EXISTS idx_domino_match_snapshots_finished_at
  ON domino_match_snapshots(finished_at_ms, match_id) WHERE match_status = 'finished';
`

/**
 * Финансовите регистри на Домино (Етап 6) — в СЪЩИЯ файл и в СЪЩАТА транзакция на store-а (ефектите пишат в тях заедно със snapshot-а).
 * Основа на всяка сума е ledger-ът (R3): удръжка, награда и връщане се четат от неговите редове, не от участниците, snapshot-а или входа на масата.
 *   • domino_match_financial_terms — фиксираните при старта условия (вход, брой платени входове, комисиона, фонд, награда) и състоянието
 *     collected → paid | refunded (еднопосочно; тригер). Ред има само за платен мач.
 *   • domino_match_economy_ledger — по ред за удръжка / награда / връщане; UNIQUE(мач, профил, вид) прави всяка операция еднократна;
 *     най-много една награда на мач; награда и връщане се изключват взаимно; сумите се пазят от тригери (връщане = удръжка, награда = фиксираната награда).
 *   • Собствената колона deleted_profile_id_snapshot (R4/R3): при изтриване на профил редът се анонимизира (само профилът), оригиналът остава тук.
 * Доказателствата не се изтриват; редовете не се променят освен анонимизацията и прехода на състоянието. Без външни ключове към таблици извън Домино
 * (profile_wallets и match_rooms се пипат само от ефектите). Не е production миграция — виж заглавието на файла.
 */
export const DOMINO_FINANCE_TABLES = ['domino_match_financial_terms', 'domino_match_economy_ledger'] as const

export const DOMINO_FINANCE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS domino_match_financial_terms (
  match_id TEXT PRIMARY KEY REFERENCES domino_match_snapshots(match_id),
  rules_version TEXT NOT NULL CHECK (length(rules_version) BETWEEN 1 AND 64),
  entry_fee INTEGER NOT NULL CHECK (entry_fee > 0),
  paid_entries INTEGER NOT NULL CHECK (paid_entries IN (2, 4)),
  site_commission_bps INTEGER NOT NULL CHECK (site_commission_bps >= 0 AND site_commission_bps < 10000),
  pot INTEGER NOT NULL CHECK (pot > 0),
  prize_amount INTEGER NOT NULL CHECK (prize_amount > 0),
  site_commission INTEGER NOT NULL CHECK (site_commission >= 0),
  state TEXT NOT NULL CHECK (state IN ('collected', 'paid', 'refunded')),
  collected_at_ms INTEGER NOT NULL CHECK (collected_at_ms >= 0),
  settled_at_ms INTEGER NULL CHECK (settled_at_ms IS NULL OR settled_at_ms >= 0),
  CHECK ((state = 'collected') = (settled_at_ms IS NULL)),
  CHECK (pot = entry_fee * paid_entries AND prize_amount + site_commission = pot)
);

CREATE TABLE IF NOT EXISTS domino_match_economy_ledger (
  ledger_id TEXT PRIMARY KEY CHECK (length(ledger_id) BETWEEN 1 AND 128),
  match_id TEXT NOT NULL REFERENCES domino_match_financial_terms(match_id),
  profile_id TEXT NOT NULL CHECK (length(profile_id) BETWEEN 1 AND 128),
  entry_type TEXT NOT NULL CHECK (entry_type IN ('domino_stake_debit', 'domino_winner_payout', 'domino_stake_refund')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  deleted_profile_id_snapshot TEXT NULL CHECK (deleted_profile_id_snapshot IS NULL OR length(deleted_profile_id_snapshot) BETWEEN 1 AND 128),
  UNIQUE (match_id, profile_id, entry_type)
);

CREATE INDEX IF NOT EXISTS idx_domino_ledger_profile ON domino_match_economy_ledger(profile_id);

CREATE UNIQUE INDEX IF NOT EXISTS ux_domino_ledger_one_payout
  ON domino_match_economy_ledger(match_id) WHERE entry_type = 'domino_winner_payout';

CREATE TRIGGER IF NOT EXISTS trg_domino_terms_state_machine
BEFORE UPDATE ON domino_match_financial_terms
WHEN NEW.match_id IS NOT OLD.match_id OR NEW.rules_version IS NOT OLD.rules_version OR NEW.entry_fee IS NOT OLD.entry_fee OR NEW.paid_entries IS NOT OLD.paid_entries
  OR NEW.site_commission_bps IS NOT OLD.site_commission_bps OR NEW.pot IS NOT OLD.pot OR NEW.prize_amount IS NOT OLD.prize_amount OR NEW.site_commission IS NOT OLD.site_commission
  OR NEW.collected_at_ms IS NOT OLD.collected_at_ms OR OLD.state <> 'collected' OR NEW.state NOT IN ('paid', 'refunded') OR NEW.settled_at_ms IS NULL
BEGIN
  SELECT RAISE(ABORT, 'domino: the financial terms are fixed at the start; only collected -> paid | refunded is allowed, once');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_terms_no_delete
BEFORE DELETE ON domino_match_financial_terms
BEGIN
  SELECT RAISE(ABORT, 'domino: financial evidence is never deleted');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_ledger_no_delete
BEFORE DELETE ON domino_match_economy_ledger
BEGIN
  SELECT RAISE(ABORT, 'domino: financial evidence is never deleted');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_ledger_insert_rules
BEFORE INSERT ON domino_match_economy_ledger
WHEN NEW.deleted_profile_id_snapshot IS NOT NULL
  OR (SELECT state FROM domino_match_financial_terms WHERE match_id = NEW.match_id) IS NOT 'collected'
  OR (NEW.entry_type = 'domino_stake_debit' AND (
        NEW.amount IS NOT (SELECT entry_fee FROM domino_match_financial_terms WHERE match_id = NEW.match_id)
        OR (SELECT COUNT(*) FROM domino_match_economy_ledger WHERE match_id = NEW.match_id AND entry_type = 'domino_stake_debit') >= (SELECT paid_entries FROM domino_match_financial_terms WHERE match_id = NEW.match_id)
        OR EXISTS (SELECT 1 FROM domino_match_economy_ledger WHERE match_id = NEW.match_id AND entry_type <> 'domino_stake_debit')))
  OR (NEW.entry_type = 'domino_winner_payout' AND (
        NEW.amount IS NOT (SELECT prize_amount FROM domino_match_financial_terms WHERE match_id = NEW.match_id)
        OR NOT EXISTS (SELECT 1 FROM domino_match_economy_ledger WHERE match_id = NEW.match_id AND profile_id = NEW.profile_id AND entry_type = 'domino_stake_debit')
        OR EXISTS (SELECT 1 FROM domino_match_economy_ledger WHERE match_id = NEW.match_id AND entry_type = 'domino_stake_refund')))
  OR (NEW.entry_type = 'domino_stake_refund' AND (
        NEW.amount IS NOT (SELECT amount FROM domino_match_economy_ledger WHERE match_id = NEW.match_id AND profile_id = NEW.profile_id AND entry_type = 'domino_stake_debit')
        OR EXISTS (SELECT 1 FROM domino_match_economy_ledger WHERE match_id = NEW.match_id AND entry_type = 'domino_winner_payout')))
BEGIN
  SELECT RAISE(ABORT, 'domino: a ledger row violates the financial rules of the match (state, amount, duplicate, payout/refund exclusion)');
END;

CREATE TRIGGER IF NOT EXISTS trg_domino_ledger_immutable
BEFORE UPDATE ON domino_match_economy_ledger
WHEN NEW.ledger_id IS NOT OLD.ledger_id OR NEW.match_id IS NOT OLD.match_id OR NEW.entry_type IS NOT OLD.entry_type OR NEW.amount IS NOT OLD.amount
  OR NEW.balance_after IS NOT OLD.balance_after OR NEW.created_at_ms IS NOT OLD.created_at_ms
  OR ((NEW.profile_id IS NOT OLD.profile_id OR NEW.deleted_profile_id_snapshot IS NOT OLD.deleted_profile_id_snapshot) AND NOT (
    OLD.deleted_profile_id_snapshot IS NULL AND OLD.profile_id NOT GLOB 'deleted-*'
    AND NEW.deleted_profile_id_snapshot IS OLD.profile_id AND NEW.profile_id GLOB '${DOMINO_DELETED_ALIAS_GLOB}'
    AND EXISTS (SELECT 1 FROM domino_match_players ap WHERE ap.match_id = OLD.match_id AND ap.deleted_profile_id_snapshot = OLD.profile_id AND ap.profile_id = NEW.profile_id)
  ))
BEGIN
  SELECT RAISE(ABORT, 'domino: a ledger row is immutable (only anonymization of a deleted profile)');
END;
`

/** Надграждане на изолирана база от Етап 5 до финансовата схема на Етап 6: само нови обекти (идемпотентно); не е миграция и не се прилага никъде в production. */
export const DOMINO_STORE_UPGRADE_6_SQL = DOMINO_FINANCE_SCHEMA_SQL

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

-- Етап 9Б: административният отчет „Изиграни игри“ брои приключилите мачове по момента на приключване. Частичният покриващ индекс (като на другите игри) не чете snapshot_json — иначе всяко отваряне на отчета би
-- обхождало таблицата заедно с голямите записи. Не е в задължителните обекти на store-а: стара изолирана база без него работи (отчетът е само по-бавен).
CREATE INDEX IF NOT EXISTS idx_domino_match_snapshots_finished_at
  ON domino_match_snapshots(finished_at_ms, match_id) WHERE match_status = 'finished';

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
  deleted_profile_id_snapshot TEXT NULL CHECK (deleted_profile_id_snapshot IS NULL OR length(deleted_profile_id_snapshot) BETWEEN 1 AND 128),
  ${DOMINO_CANCEL_NOTICE_COLUMNS_SQL.cancelDue},
  ${DOMINO_CANCEL_NOTICE_COLUMNS_SQL.cancelSeen},
  PRIMARY KEY (match_id, profile_id),
  CHECK (commitment = 0 OR status = 'active'),
  CHECK (result_seen_at_ms IS NULL OR result_due = 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_domino_players_active_profile
  ON domino_match_players(profile_id) WHERE commitment = 1;

CREATE INDEX IF NOT EXISTS idx_domino_players_unseen
  ON domino_match_players(profile_id) WHERE result_due = 1 AND result_seen_at_ms IS NULL;

CREATE INDEX IF NOT EXISTS idx_domino_players_profile
  ON domino_match_players(profile_id);

${DOMINO_CANCEL_NOTICE_INDEX_SQL}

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

${buildAnonymizationAwareTriggersSql(true, ["trg_domino_snapshots_terminal_immutable"])}

CREATE TRIGGER IF NOT EXISTS trg_domino_snapshots_revision_monotonic
BEFORE UPDATE ON domino_match_snapshots
WHEN NEW.revision < OLD.revision OR NEW.match_id <> OLD.match_id
BEGIN
  SELECT RAISE(ABORT, 'domino: the revision never decreases and the identity never changes');
END;

${buildAnonymizationAwareTriggersSql(true, ["trg_domino_results_immutable", "trg_domino_tables_immutable", "trg_domino_players_identity_immutable", "trg_domino_outbox_payload_immutable"])}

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
${DOMINO_FINANCE_SCHEMA_SQL}`

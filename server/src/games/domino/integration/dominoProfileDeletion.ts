// Домино — изтриване на профил (Етап 5Ж, R4). Чисти функции над подадена връзка към СПОДЕЛЕНАТА база: оценка на участието (за проверките при подаване/изпълнение на изтриването) и анонимизация на
// историята на приключилите мачове (вътре в транзакцията на изпълнителя на изтриването). Без състояние, без часовник, без случайност (заместителят се подава), без собствена връзка към базата.
//
// Правила (раздел 45 от docs/domino-architecture.md):
//   • Домино още няма production схема: липсващи таблици = „няма как профилът да е в Домино“ (`absent`); непълна/нечетима схема или грешка при четене = `unknown` (fail-closed: заявката се отказва/блокира и
//     се опитва отново, никога не се изтрива на сляпо);
//   • `present` — профилът има активно участие (`commitment = 1`) или участва в мач, който още не е приключил/анулиран (вкл. отпаднал/напуснал от незавършен мач: snapshot-ът на незавършен мач е на runtime
//     и не се пренаписва). Системата за изтриване отменя заявката само при `present`;
//   • `unknown` и за недоставено събитие в outbox на мач на профила: полезният товар на недоставено събитие не се пренаписва; изтриването изчаква доставянето (Етап 6) и се опитва отново;
//   • анонимизация: за всеки приключил мач на профила — несвързан заместител `deleted-` + 32 hex (НОВ за всеки мач), с оригинала САМО в `domino_match_players.deleted_profile_id_snapshot` (доказателство за
//     атрибуция, както `deleted_profile_id_snapshot` на финансовите регистри); същият заместител в резултата, масата, snapshot-а (стойности И ключове) и доставените събития на outbox; контролната сума на
//     snapshot-а се преизчислява. Исторически резултати, ходове и другите участници остават непроменени. Остатъчен точен идентификатор = грешка (ROLLBACK), не „успешно“ изтриване.

import { createHash } from 'node:crypto'

type Param = string | number | null
type Statement = {
  all: (...params: Param[]) => unknown[]
  get: (...params: Param[]) => unknown
  run: (...params: Param[]) => { changes: number | bigint }
}
/** Структурен вид на връзката (node:sqlite `DatabaseSync` го удовлетворява); без собствена връзка и без прилагане на схема. */
export type DominoDeletionDatabase = { prepare: (sql: string) => Statement }

export type DominoDeletionEvidence = 'present' | 'absent' | 'unknown'

/** Форматът на заместителя (както в тригерите на схемата): `deleted-` + 32 hex. */
export const DOMINO_DELETION_ALIAS_PATTERN = /^deleted-[0-9a-f]{32}$/

const REQUIRED_TABLES = ['domino_match_snapshots', 'domino_match_tables', 'domino_match_players', 'domino_match_results', 'domino_outbox'] as const

type SchemaState = 'absent' | 'complete' | 'unreadable'

/** `absent` — нито една таблица на Домино (production преди първата миграция); `complete` — всичко нужно е налице; всичко друго (частична схема, стара схема без колоната-снимка, грешка) — `unreadable`. */
function probeSchema(database: DominoDeletionDatabase): SchemaState {
  try {
    const rows = database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${REQUIRED_TABLES.map(() => '?').join(', ')})`).all(...REQUIRED_TABLES) as Array<{ name: string }>
    if (rows.length === 0) return 'absent'
    if (rows.length !== REQUIRED_TABLES.length) return 'unreadable'
    const column = database.prepare("SELECT 1 AS x FROM pragma_table_info('domino_match_players') WHERE name = 'deleted_profile_id_snapshot'").get()
    return column === undefined ? 'unreadable' : 'complete'
  } catch {
    return 'unreadable'
  }
}

const ACTIVE_PARTICIPATION_SQL = `
  SELECT 1 AS x FROM domino_match_players p JOIN domino_match_snapshots s ON s.match_id = p.match_id
  WHERE p.profile_id = ?1 AND (p.commitment = 1 OR s.match_status = 'in-progress') LIMIT 1;`
const PENDING_OUTBOX_SQL = `
  SELECT 1 AS x FROM domino_match_players p JOIN domino_outbox o ON o.match_id = p.match_id
  WHERE p.profile_id = ?1 AND o.delivered_at_ms IS NULL LIMIT 1;`

/** Оценка за ЕДИН профил (синхронна, само от споделената база). */
export function assessDominoProfileParticipation(database: DominoDeletionDatabase, profileId: string): DominoDeletionEvidence {
  const schema = probeSchema(database)
  if (schema === 'absent') return 'absent'
  if (schema === 'unreadable') return 'unknown'
  try {
    if (database.prepare(ACTIVE_PARTICIPATION_SQL).get(profileId) !== undefined) return 'present'
    if (database.prepare(PENDING_OUTBOX_SQL).get(profileId) !== undefined) return 'unknown'
    return 'absent'
  } catch {
    return 'unknown'
  }
}

/**
 * Пакетна оценка (един цикъл на сверката): всяка заявка се чете най-много веднъж; оценката на профил е същата като на `assessDominoProfileParticipation`
 * (диференциален тест). Нищо не се пази между цикловете.
 */
export function createDominoParticipationBatch(database: DominoDeletionDatabase): { assess: (profileId: string) => DominoDeletionEvidence } {
  type Loaded = { state: 'absent' } | { state: 'unknown' } | { state: 'ready'; active: Set<string>; pendingOutbox: Set<string> }
  let loaded: Loaded | null = null
  function load(): Loaded {
    const schema = probeSchema(database)
    if (schema === 'absent') return { state: 'absent' }
    if (schema === 'unreadable') return { state: 'unknown' }
    try {
      const active = new Set((database.prepare("SELECT DISTINCT p.profile_id AS id FROM domino_match_players p JOIN domino_match_snapshots s ON s.match_id = p.match_id WHERE p.commitment = 1 OR s.match_status = 'in-progress'").all() as Array<{ id: string }>).map((row) => row.id))
      const pendingOutbox = new Set((database.prepare('SELECT DISTINCT p.profile_id AS id FROM domino_match_players p JOIN domino_outbox o ON o.match_id = p.match_id WHERE o.delivered_at_ms IS NULL').all() as Array<{ id: string }>).map((row) => row.id))
      return { state: 'ready', active, pendingOutbox }
    } catch {
      return { state: 'unknown' }
    }
  }
  return {
    assess(profileId) {
      loaded ??= load()
      if (loaded.state === 'absent') return 'absent'
      if (loaded.state === 'unknown') return 'unknown'
      if (loaded.active.has(profileId)) return 'present'
      return loaded.pendingOutbox.has(profileId) ? 'unknown' : 'absent'
    },
  }
}

/** Рекурсивно заменя ТОЧНИТЕ стойности и ключове, равни на `from`; редът на ключовете се пази. */
export function replaceExactIdentity(value: unknown, from: string, to: string): unknown {
  if (value === from) return to
  if (Array.isArray(value)) return value.map((item) => replaceExactIdentity(item, from, to))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key === from ? to : key] = replaceExactIdentity(item, from, to)
    return out
  }
  return value
}

/** true — някоя стойност или ключ (рекурсивно) е ТОЧНО `needle`. */
export function containsExactIdentity(value: unknown, needle: string): boolean {
  if (value === needle) return true
  if (Array.isArray(value)) return value.some((item) => containsExactIdentity(item, needle))
  if (value !== null && typeof value === 'object') return Object.entries(value as Record<string, unknown>).some(([key, item]) => key === needle || containsExactIdentity(item, needle))
  return false
}

/**
 * Активният мач по профил от СПОДЕЛЕНАТА база, през независима връзка (Етап 5Ж): вторият, независим от хранилището на Домино източник на ангажимента. Когато собствената връзка на Домино е недостъпна
 * (fail-stop, повредено отваряне), ангажиментът пак се доказва от трайните редове — повредата на Домино не превръща „има мач“ в „няма данни“ и не блокира профили без мач. `unavailable` — само ако и
 * независимото четене е невъзможно (тогава ангажиментът не се доказва и се отказва, fail-closed).
 */
export function findDominoActiveMatchInSharedDatabase(database: DominoDeletionDatabase, profileId: string): { status: 'ok'; matchId: string | null } | { status: 'unavailable' } {
  const schema = probeSchema(database)
  if (schema === 'absent') return { status: 'ok', matchId: null }
  if (schema === 'unreadable') return { status: 'unavailable' }
  try {
    const row = database.prepare('SELECT match_id FROM domino_match_players WHERE profile_id = ?1 AND commitment = 1 LIMIT 1').get(profileId) as { match_id: string } | undefined
    return { status: 'ok', matchId: row === undefined ? null : row.match_id }
  } catch {
    return { status: 'unavailable' }
  }
}

/**
 * Има ли схема на Домино в споделената база (Етап 5З). `absent` — production преди първата миграция; `present` — всичко нужно е налице; `unreadable` — частична/стара схема или грешка при четене.
 * Използва се при старт на сървъра: модулът на мачовете работи, ако флагът е включен ИЛИ схемата съществува (започнатите мачове се възстановяват независимо от флага); при изключен флаг и липсваща схема — не се пипа нищо.
 */
export function probeDominoSchema(database: DominoDeletionDatabase): 'absent' | 'present' | 'unreadable' {
  const schema = probeSchema(database)
  return schema === 'complete' ? 'present' : schema
}

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

export type DominoAnonymizationResult = { matches: number; outboxEvents: number }

/**
 * Анонимизира историята на профила; вика се ВЪТРЕ в отворена `BEGIN IMMEDIATE` транзакция на изпълнителя на изтриването (всичко или нищо). Хвърля (→ ROLLBACK, `failed` със повторен опит) при
 * активно участие, недоставено събитие, повредена контролна сума, остатъчен точен идентификатор или нечетима схема. `createAlias` връща НОВ заместител при всяко извикване.
 */
export function anonymizeDominoProfileHistory(database: DominoDeletionDatabase, profileId: string, createAlias: () => string): DominoAnonymizationResult {
  const schema = probeSchema(database)
  if (schema === 'absent') return { matches: 0, outboxEvents: 0 }
  if (schema === 'unreadable') throw new Error('profile_deletion_domino_schema_unreadable')
  const participations = database.prepare('SELECT match_id, commitment FROM domino_match_players WHERE profile_id = ?1').all(profileId) as Array<{ match_id: string; commitment: number }>
  if (participations.length === 0) return { matches: 0, outboxEvents: 0 }
  const selectSnapshot = database.prepare('SELECT match_status, snapshot_json, snapshot_sha256 FROM domino_match_snapshots WHERE match_id = ?1')
  const updatePlayer = database.prepare('UPDATE domino_match_players SET profile_id = ?1, deleted_profile_id_snapshot = ?2 WHERE match_id = ?3 AND profile_id = ?2')
  const updateResult = database.prepare('UPDATE domino_match_results SET winner_profile_id = ?1 WHERE match_id = ?2 AND winner_profile_id = ?3')
  const updateTable = database.prepare('UPDATE domino_match_tables SET creator_profile_id = ?1 WHERE match_id = ?2 AND creator_profile_id = ?3')
  const updateSnapshot = database.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?1, snapshot_sha256 = ?2 WHERE match_id = ?3')
  const selectOutbox = database.prepare("SELECT outbox_id, payload_json, delivered_at_ms FROM domino_outbox WHERE match_id = ?1 AND event_type IN ('match-finished', 'match-cancelled')")
  const updateOutbox = database.prepare('UPDATE domino_outbox SET payload_json = ?1 WHERE outbox_id = ?2')
  const selectResidualResult = database.prepare('SELECT 1 AS x FROM domino_match_results WHERE match_id = ?1 AND winner_profile_id = ?2')
  const selectResidualTable = database.prepare('SELECT 1 AS x FROM domino_match_tables WHERE match_id = ?1 AND creator_profile_id = ?2')
  // Етап 6: финансовият ledger на Домино (ако схемата го има) носи собствена колона-снимка; редът му се анонимизира със същия заместител (сумите и редът остават).
  const hasLedger = (database.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'domino_match_economy_ledger'").get() as { n: number }).n === 1
  const updateLedger = hasLedger ? database.prepare('UPDATE domino_match_economy_ledger SET profile_id = ?1, deleted_profile_id_snapshot = ?2 WHERE match_id = ?3 AND profile_id = ?2') : null

  // Фаза 1 — само проверка на ВСИЧКИ мачове (нищо не се пише, докато някой мач не позволява анонимизация): активното участие има предимство пред недоставеното събитие.
  const plans: Array<{ matchId: string; snapshotJson: string; outbox: Array<{ outbox_id: number; payload_json: string; delivered_at_ms: number | null }> }> = []
  let pendingOutbox = false
  for (const { match_id: matchId, commitment } of participations) {
    const snapshot = selectSnapshot.get(matchId) as { match_status: string; snapshot_json: string; snapshot_sha256: string } | undefined
    if (snapshot === undefined) throw new Error('profile_deletion_domino_snapshot_missing')
    if (commitment === 1 || snapshot.match_status === 'in-progress') throw new Error('profile_deletion_domino_active_match')
    if (sha256Hex(snapshot.snapshot_json) !== snapshot.snapshot_sha256) throw new Error('profile_deletion_domino_snapshot_corrupt')
    const outbox = selectOutbox.all(matchId) as Array<{ outbox_id: number; payload_json: string; delivered_at_ms: number | null }>
    if (outbox.some((event) => event.delivered_at_ms === null)) pendingOutbox = true
    plans.push({ matchId, snapshotJson: snapshot.snapshot_json, outbox })
  }
  if (pendingOutbox) throw new Error('profile_deletion_domino_outbox_pending')

  // Фаза 2 — запис.
  let outboxEvents = 0
  for (const { matchId, snapshotJson, outbox } of plans) {
    const alias = createAlias()
    if (!DOMINO_DELETION_ALIAS_PATTERN.test(alias)) throw new Error('profile_deletion_domino_invalid_alias')
    // 1. участниците първи (тригерите на останалите редове изискват анонимизиран участник на мача);
    if (Number(updatePlayer.run(alias, profileId, matchId).changes) !== 1) throw new Error('profile_deletion_domino_player_update_failed')
    // 2. резултат и маса (само ако са на профила — точно заместителят на същия участник);
    updateResult.run(alias, matchId, profileId)
    updateTable.run(alias, matchId, profileId)
    updateLedger?.run(alias, profileId, matchId)
    // 3. snapshot: стойности и ключове; контролната сума се преизчислява върху новия точен текст;
    const parsed = JSON.parse(snapshotJson) as unknown
    if (containsExactIdentity(parsed, profileId)) {
      const rewritten = replaceExactIdentity(parsed, profileId, alias)
      if (containsExactIdentity(rewritten, profileId)) throw new Error('profile_deletion_domino_residual_id')
      const text = JSON.stringify(rewritten)
      updateSnapshot.run(text, sha256Hex(text), matchId)
    }
    // 4. доставените събития на outbox (недоставените вече са отказани по-горе).
    for (const event of outbox) {
      const payload = JSON.parse(event.payload_json) as unknown
      if (!containsExactIdentity(payload, profileId)) continue
      const rewritten = replaceExactIdentity(payload, profileId, alias)
      if (containsExactIdentity(rewritten, profileId)) throw new Error('profile_deletion_domino_residual_id')
      updateOutbox.run(JSON.stringify(rewritten), event.outbox_id)
      outboxEvents += 1
    }
    if (selectResidualResult.get(matchId, profileId) !== undefined || selectResidualTable.get(matchId, profileId) !== undefined) throw new Error('profile_deletion_domino_residual_id')
  }
  // Последна защита: нито един ред на участниците не сочи към оригинала (индексирано четене).
  if ((database.prepare('SELECT COUNT(*) AS n FROM domino_match_players WHERE profile_id = ?1').get(profileId) as { n: number }).n !== 0) throw new Error('profile_deletion_domino_residual_id')
  if (hasLedger && (database.prepare('SELECT COUNT(*) AS n FROM domino_match_economy_ledger WHERE profile_id = ?1').get(profileId) as { n: number }).n !== 0) throw new Error('profile_deletion_domino_residual_id')
  return { matches: participations.length, outboxEvents }
}

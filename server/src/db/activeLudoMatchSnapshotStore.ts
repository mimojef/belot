import type { LudoMatchSnapshot, LudoSettlementHold } from '../game/ludoMatchRuntime.js'

// Mirrors db/activeRoomSnapshotStore.ts for Ludo (виж task spec §1) —
// durable authoritative snapshot на всеки STARTED Ludo match (stake вече
// debit-нат), за да преживее backend process restart. Waiting rooms (без
// debit) НЕ минават оттук — виж task spec §9, scope-ът е ограничен само до
// started match recovery, защото само там вече има реален паричен риск.

export const ACTIVE_LUDO_MATCH_SNAPSHOT_VERSION = 1

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

export type ActiveLudoMatchSnapshotStore = {
  loadActiveMatches: () => LudoMatchSnapshot[]
  upsertMatch: (snapshot: LudoMatchSnapshot) => 'written' | 'unchanged'
  markMatchRemoved: (matchId: string) => void
  // Фаза 3 (кампании) — durable "оригинален момент на приключване" за
  // crash-recovery/campaign-attribution (виж campaignGameHooks.ts): редът се
  // пише ЕДИНСТВЕНО от UPSERT_LUDO_MATCH_SNAPSHOT_SQL по-долу чрез
  // COALESCE(...,CURRENT_TIMESTAMP) — записан точно ВЕДНЪЖ, оцелява boot
  // restart непроменен, за разлика от "now" по време на recovery-то.
  getFinishedAt: (matchId: string) => string | null
  /** Етап 9Д.3В: трайният ред на мача (проверка след неясен запис). */
  readMatchRow: (matchId: string) => { matchStatus: string; revision: number; snapshotJson: string } | null
  /**
   * Етап 9Д.3Г: ограничен пакет приключили, още неуредени мачове (без трайно
   * задържаните) — най-старите първи. Таблицата пази само активни/неуредени
   * редове (уредените се премахват), затова не е сканиране на историята.
   */
  listUnsettledFinished: (limit: number, after?: LudoSettlementCursor | null) => LudoUnsettledFinished[]
  /** Етап 9Д.3Г: трайно задържане на изплащането (само ако още не е задържано). */
  markSettlementHold: (matchId: string, hold: LudoSettlementHold) => boolean
  close: () => void
}

type ActiveLudoMatchSnapshotRow = {
  snapshot_version: number
  snapshot_json: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// `events` е чисто presentation-only (dice_accepted/piece_moved и т.н. — виж
// createLudoFlowController.ts::presentAuthoritativeMove) — не се използва
// за reconstruct-ване на runtime state, затова НЕ се персистира.
// `serverNow` е момента, в който snapshot() е бил извикан — безполезен след
// restart (нов процес, нов "now"), пресмята се наново при всяко зареждане.
// players е ВЕЧЕ Omit<LudoMatchPlayer,'connectionId'> в LudoMatchSnapshot-а
// (виж ludoMatchRuntime.ts) — никога не носи stale WebSocket connection id.
export type PersistableLudoMatchSnapshot = Omit<LudoMatchSnapshot, 'events' | 'serverNow'>

export type LudoMatchSnapshotRow = {
  matchId: string
  snapshotVersion: number
  ludoRoomId: string
  matchStatus: 'in_progress' | 'finished'
  revision: number
  snapshotJson: string
}

// Споделен row-builder — reuse-нат и от ludoEconomyStore.ts's atomic-start
// transaction (виж task spec §3), за да остане ЕДНО canonical място за
// serialization shape-а на snapshot_json, дори при две различни DB
// connections, пишещи в СЪЩАТА таблица (SQLite транзакциите са per-connection,
// затова atomic-start-ът неизбежно ползва собствената си connection — виж
// коментара в ludoEconomyStore.ts за пълния rationale).
export function buildLudoMatchSnapshotRow(snapshot: LudoMatchSnapshot): LudoMatchSnapshotRow {
  const { events: _events, serverNow: _serverNow, ...persistable } = snapshot
  return {
    matchId: snapshot.matchId,
    snapshotVersion: ACTIVE_LUDO_MATCH_SNAPSHOT_VERSION,
    ludoRoomId: snapshot.ludoRoomId,
    matchStatus: snapshot.state.status,
    revision: snapshot.revision,
    snapshotJson: JSON.stringify(persistable),
  }
}

function parseMatchSnapshot(row: ActiveLudoMatchSnapshotRow): PersistableLudoMatchSnapshot | null {
  if (row.snapshot_version !== ACTIVE_LUDO_MATCH_SNAPSHOT_VERSION) {
    console.warn(`[ludo-match-snapshot] skipped unsupported version=${row.snapshot_version}`)
    return null
  }

  try {
    const parsed = JSON.parse(row.snapshot_json) as unknown

    if (!isPlainObject(parsed) || typeof parsed.matchId !== 'string') {
      console.warn('[ludo-match-snapshot] skipped malformed match snapshot')
      return null
    }

    return parsed as PersistableLudoMatchSnapshot
  } catch (error) {
    console.warn('[ludo-match-snapshot] skipped invalid JSON snapshot', error)
    return null
  }
}

// Canonical INSERT..ON CONFLICT SQL текст — reuse-нат ТЕКСТУАЛНО (не през
// runtime import, различни DB connections) от ludoEconomyStore.ts's
// atomic-start transaction. Промяна тук изисква огледална промяна там —
// коментарът на другия call site реферира точно към този файл.
// Етап 9Д.3Б — монотонен запис (без миграция, същият формат на snapshot-а):
//  - нов ред НЕ се създава за мач, който вече е уреден (има изплащане) или
//    приключил в историята — остарял запис след почистването не може да
//    възкреси мача;
//  - приключил (finished) ред никога не се връща към in_progress и не сменя
//    победителя; допуска се само следващ finished запис (по-висока revision,
//    същият победител — напр. връщане на контрола след финала); finished_at се
//    запазва (COALESCE); след изплащане — никакъв запис (виж NOT EXISTS по-горе,
//    важи и за обновяването, защото INSERT ... SELECT не дава ред);
//  - in_progress се обновява само с ПО-ВИСОКА revision или със СЪЩАТА
//    revision, ако разликата е само в метаданните на срока (deadlineAt /
//    deadlineTurn — повторният запис на revision 0 при създаването на мача в
//    runtime-а след стартовата транзакция). Противоречив запис със същата
//    revision или по-стара revision → 0 промени (отказ).
// Параметри: 7 стойности (+ статус за finished_at) и matchId два пъти за проверките.
export const UPSERT_LUDO_MATCH_SNAPSHOT_SQL = `
  INSERT INTO active_ludo_match_snapshots (
    match_id, snapshot_version, ludo_room_id, match_status, revision,
    snapshot_json, is_active, finished_at, removed_at
  )
  SELECT
    ?, ?, ?, ?, ?, ?,
    1,
    CASE WHEN ? = 'finished' THEN CURRENT_TIMESTAMP ELSE NULL END,
    NULL
  WHERE NOT EXISTS (
      SELECT 1 FROM ludo_match_economy_ledger
      WHERE match_id = ? AND entry_type = 'ludo_winner_payout'
    )
    AND NOT EXISTS (
      SELECT 1 FROM ludo_room_matches
      WHERE match_id = ? AND finished_at IS NOT NULL
    )
  ON CONFLICT(match_id) DO UPDATE SET
    snapshot_version = excluded.snapshot_version,
    ludo_room_id = excluded.ludo_room_id,
    match_status = excluded.match_status,
    revision = excluded.revision,
    snapshot_json = excluded.snapshot_json,
    is_active = 1,
    updated_at = CURRENT_TIMESTAMP,
    finished_at = CASE
      WHEN excluded.match_status = 'finished' THEN COALESCE(active_ludo_match_snapshots.finished_at, CURRENT_TIMESTAMP)
      ELSE NULL
    END,
    removed_at = NULL
  WHERE (
      active_ludo_match_snapshots.match_status = 'in_progress'
      AND (
        excluded.revision > active_ludo_match_snapshots.revision
        OR (
          excluded.revision = active_ludo_match_snapshots.revision
          AND excluded.match_status = 'in_progress'
          AND json_remove(excluded.snapshot_json, '$.deadlineAt', '$.deadlineTurn')
            = json_remove(active_ludo_match_snapshots.snapshot_json, '$.deadlineAt', '$.deadlineTurn')
        )
      )
    )
    -- Приключил мач: само следващ finished запис със СЪЩИЯ победител (напр.
    -- връщане на контрола след финала) — никога обратно към in_progress.
    OR (
      active_ludo_match_snapshots.match_status = 'finished'
      AND excluded.match_status = 'finished'
      AND excluded.revision > active_ludo_match_snapshots.revision
      AND json_extract(excluded.snapshot_json, '$.state.winnerColor')
        IS json_extract(active_ludo_match_snapshots.snapshot_json, '$.state.winnerColor')
    );
`

/** Етап 9Д.3Г: позиция в списъка на неуредените финали (updated_at, match_id). */
export type LudoSettlementCursor = { updatedAt: string; matchId: string }
/** snapshot: null — неразчетим ред (курсорът пак минава през него). */
export type LudoUnsettledFinished = { snapshot: LudoMatchSnapshot | null; updatedAt: string; matchId: string }

/** Етап 9Д.3Б: защитеният UPSERT отказа записа (0 промени) — НЕ е успешен запис. */
export class LudoSnapshotWriteRejectedError extends Error {
  constructor(matchId: string, public readonly reason: 'stale_revision' | 'conflicting_same_revision' | 'finished' | 'settled_or_finished_history') {
    super(`ludo match snapshot write rejected match=${matchId} reason=${reason}`)
    this.name = 'LudoSnapshotWriteRejectedError'
  }
}

export async function createActiveLudoMatchSnapshotStore(
  databaseFilePath: string,
): Promise<ActiveLudoMatchSnapshotStore> {
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })

  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')

  // ВАЖНО разлика спрямо activeRoomSnapshotStore.loadActiveRooms(): тук НЕ
  // филтрираме room_status != 'finished' — boot recovery трябва да вижда и
  // finished-но-още-не-cleanup-нати редове, за да довърши прекъснат payout
  // (виж task spec §7, crash window "finished snapshot persisted, restart
  // ПРЕДИ payout"). is_active=1 е достатъчен филтър — markMatchRemoved()
  // изтрива реда (не просто маркира is_active=0), затова "все още в
  // таблицата" вече значи "все още се нуждае от internal recovery внимание".
  const loadActiveMatchesStatement = database.prepare(`
    SELECT snapshot_version, snapshot_json
    FROM active_ludo_match_snapshots
    WHERE is_active = 1
    ORDER BY updated_at ASC;
  `)

  const upsertMatchStatement = database.prepare(UPSERT_LUDO_MATCH_SNAPSHOT_SQL)
  // Курсор (updated_at, match_id): продължава СЛЕД последния разгледан ред —
  // заседнали редове в началото не могат да скрият останалите (без starvation).
  const listUnsettledFinishedStatement = database.prepare(`
    SELECT snapshot_version, snapshot_json, updated_at, match_id FROM active_ludo_match_snapshots
    WHERE match_status = 'finished' AND is_active = 1
      AND json_extract(snapshot_json, '$.settlementHold') IS NULL
      AND (? IS NULL OR updated_at > ? OR (updated_at = ? AND match_id > ?))
    ORDER BY updated_at ASC, match_id ASC
    LIMIT ?;
  `)
  const markSettlementHoldStatement = database.prepare(`
    UPDATE active_ludo_match_snapshots
    SET snapshot_json = json_set(snapshot_json, '$.settlementHold', json(?)), updated_at = CURRENT_TIMESTAMP
    WHERE match_id = ? AND match_status = 'finished'
      AND json_extract(snapshot_json, '$.settlementHold') IS NULL;
  `)
  const selectExistingStatement = database.prepare(`
    SELECT match_status, revision, snapshot_json FROM active_ludo_match_snapshots WHERE match_id = ?;
  `)

  const markMatchRemovedStatement = database.prepare(`
    DELETE FROM active_ludo_match_snapshots WHERE match_id = ?;
  `)

  const selectFinishedAtStatement = database.prepare(`
    SELECT finished_at FROM active_ludo_match_snapshots WHERE match_id = ? LIMIT 1;
  `)

  function loadActiveMatches(): LudoMatchSnapshot[] {
    const rows = loadActiveMatchesStatement.all() as ActiveLudoMatchSnapshotRow[]
    const now = Date.now()
    return rows.flatMap((row) => {
      const parsed = parseMatchSnapshot(row)
      return parsed === null ? [] : [{ ...parsed, events: [], serverNow: now }]
    })
  }

  // Етап 9Д.3Б: 'written' — записан; 'unchanged' — идентичен повторен запис на
  // вече приключил мач; отказ → LudoSnapshotWriteRejectedError (никога не се
  // представя като успешен запис).
  function upsertMatch(snapshot: LudoMatchSnapshot): 'written' | 'unchanged' {
    const row = buildLudoMatchSnapshotRow(snapshot)
    const result = upsertMatchStatement.run(
      row.matchId, row.snapshotVersion, row.ludoRoomId, row.matchStatus,
      row.revision, row.snapshotJson, row.matchStatus,
      row.matchId, row.matchId,
    ) as { changes?: number }
    if ((result.changes ?? 0) === 1) return 'written'
    const existing = selectExistingStatement.get(row.matchId) as { match_status: string; revision: number; snapshot_json: string } | undefined
    if (existing === undefined) throw new LudoSnapshotWriteRejectedError(row.matchId, 'settled_or_finished_history')
    if (existing.match_status === 'finished') {
      if (existing.revision === row.revision && existing.snapshot_json === row.snapshotJson) return 'unchanged'
      throw new LudoSnapshotWriteRejectedError(row.matchId, 'finished')
    }
    throw new LudoSnapshotWriteRejectedError(row.matchId, row.revision < existing.revision ? 'stale_revision' : 'conflicting_same_revision')
  }

  function markMatchRemoved(matchId: string): void {
    markMatchRemovedStatement.run(matchId)
  }

  function getFinishedAt(matchId: string): string | null {
    const row = selectFinishedAtStatement.get(matchId) as { finished_at: string | null } | undefined
    return row?.finished_at ?? null
  }

  function close(): void {
    database.close()
  }

  return {
    loadActiveMatches,
    upsertMatch,
    markMatchRemoved,
    getFinishedAt,
    listUnsettledFinished: (limit: number, after: LudoSettlementCursor | null = null) => {
      const now = Date.now()
      const key = after === null ? null : after.updatedAt
      const rows = listUnsettledFinishedStatement.all(key, key, key, after?.matchId ?? null, limit) as Array<ActiveLudoMatchSnapshotRow & { updated_at: string; match_id: string }>
      return rows.map((row) => {
        const parsed = parseMatchSnapshot(row)
        return { snapshot: parsed === null ? null : { ...parsed, events: [], serverNow: now }, updatedAt: row.updated_at, matchId: row.match_id }
      })
    },
    markSettlementHold: (matchId: string, hold: LudoSettlementHold) =>
      ((markSettlementHoldStatement.run(JSON.stringify(hold), matchId) as { changes?: number }).changes ?? 0) === 1,
    readMatchRow: (matchId: string) => {
      const row = selectExistingStatement.get(matchId) as { match_status: string; revision: number; snapshot_json: string } | undefined
      return row ? { matchStatus: row.match_status, revision: row.revision, snapshotJson: row.snapshot_json } : null
    },
    close,
  }
}

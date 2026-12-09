import type { ServerRoom } from '../core/serverTypes.js'
import { normalizeRestoredAuthoritativeState } from '../game/normalizeRestoredAuthoritativeState.js'

export const ACTIVE_ROOM_SNAPSHOT_VERSION = 1

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

/**
 * Етап 9Д.4Б: монотонният запис отказа кандидата — НЕ е записан. Причини:
 * `stale_version` — в базата има по-нова state_version; `conflicting_same_version`
 * — същата state_version с различно игрово състояние (извън служебните
 * phaseEnteredAt/timer, които възстановяването след рестарт пренасочва).
 */
export class RoomSnapshotWriteRejectedError extends Error {
  readonly reason: 'stale_version' | 'conflicting_same_version'
  readonly roomId: string
  readonly storedStateVersion: number | null

  constructor(roomId: string, reason: 'stale_version' | 'conflicting_same_version', storedStateVersion: number | null) {
    super(`Room snapshot write rejected (${reason}) room=${roomId} stored_state_version=${storedStateVersion ?? 'none'}`)
    this.name = 'RoomSnapshotWriteRejectedError'
    this.reason = reason
    this.roomId = roomId
    this.storedStateVersion = storedStateVersion
  }
}

/**
 * Етап 9Д.4Б/9Д.4В: монотонният UPSERT на стаята. Споделен, за да може
 * финансовите store-ове да го изпълнят в СЪЩАТА транзакция като удържането
 * (атомарен старт) или санкцията (изход). Приключил мач (room_status =
 * 'finished') е траен маркер за финала и НЕ се презаписва оттук.
 */
export const ROOM_SNAPSHOT_UPSERT_SQL = `
    INSERT INTO active_room_snapshots (
      room_id,
      snapshot_version,
      room_status,
      game_phase,
      state_version,
      snapshot_json,
      is_active,
      finished_at,
      removed_at
    ) VALUES (
      ?,
      ?,
      ?,
      ?,
      ?,
      ?,
      CASE WHEN ? = 'finished' THEN 0 ELSE 1 END,
      CASE WHEN ? = 'finished' THEN CURRENT_TIMESTAMP ELSE NULL END,
      NULL
    )
    ON CONFLICT(room_id) DO UPDATE SET
      snapshot_version = excluded.snapshot_version,
      room_status = excluded.room_status,
      game_phase = excluded.game_phase,
      state_version = excluded.state_version,
      snapshot_json = excluded.snapshot_json,
      is_active = CASE
        WHEN excluded.room_status = 'finished' THEN 0
        ELSE 1
      END,
      updated_at = CURRENT_TIMESTAMP,
      finished_at = CASE
        WHEN excluded.room_status = 'finished' THEN COALESCE(active_room_snapshots.finished_at, CURRENT_TIMESTAMP)
        ELSE NULL
      END,
      removed_at = NULL
    WHERE active_room_snapshots.room_status != 'finished'
      AND (
        excluded.state_version > active_room_snapshots.state_version
        OR active_room_snapshots.is_active = 0
        OR active_room_snapshots.snapshot_version != excluded.snapshot_version
        OR (
          excluded.state_version = active_room_snapshots.state_version
          AND json_remove(json_extract(active_room_snapshots.snapshot_json, '$.game.authoritativeState'), '$.phaseEnteredAt', '$.timer')
            IS json_remove(json_extract(excluded.snapshot_json, '$.game.authoritativeState'), '$.phaseEnteredAt', '$.timer')
        )
      );
  `

/** Параметрите на ROOM_SNAPSHOT_UPSERT_SQL за дадената стая (JSON — подаден). */
export function buildRoomSnapshotUpsertParams(room: ServerRoom, snapshotJson: string): [string, number, string, string | null, number, string, string, string] {
  return [room.id, ACTIVE_ROOM_SNAPSHOT_VERSION, room.status, room.game.phase ?? null, room.game.stateVersion, snapshotJson, room.status, room.status]
}

/** Неуреден финал на мач (траен маркер room_status='finished'). */
export type PendingRoomFinal = {
  roomId: string
  stateVersion: number
  updatedAt: string
  room: ServerRoom | null
}

export type PendingRoomFinalCursor = { updatedAt: string; roomId: string }

export type ActiveRoomSnapshotRowRead = {
  stateVersion: number
  snapshotJson: string
  roomStatus: string
}

export type ActiveRoomSnapshotStore = {
  loadActiveRooms: () => ServerRoom[]
  /**
   * Етап 9Д.4Б: монотонен запис по state_version. Обновяване само при по-нова
   * state_version или при същата state_version с непроменено игрово
   * състояние (присъствие, гласове, аватар, възстановяване след рестарт).
   * Иначе хвърля RoomSnapshotWriteRejectedError (нищо не е записано).
   */
  upsertRoom: (room: ServerRoom) => void
  /** Етап 9Д.4Б: само четене на трайния ред (проверка при неясен запис). */
  readRoomRow: (roomId: string) => ActiveRoomSnapshotRowRead | null
  /**
   * Етап 9Д.4В: траен маркер за финала на мача (match-ended → status=finished):
   * условно UPDATE на реда до приключилото състояние (room_status='finished',
   * is_active=0) САМО ако редът още носи очакваната стая, предишната
   * state_version и същия мач (game.startedAt). 1 = потвърден финал; 0 = няма
   * доказателство. Маркерът остава до уреждането (completion ledger +
   * изплащане/задържане) и се маха само от removeSettledFinal.
   */
  finalizeMatch: (candidate: ServerRoom, candidateJson: string, expectedStateVersion: number, expectedMatchStartedAt: number | null) => number
  /** Етап 9Д.4В: маха маркера на УРЕДЕН финал (точната версия). Връща броя редове. */
  removeSettledFinal: (roomId: string, stateVersion: number) => number
  /** Етап 9Д.4В: неуредени финали — keyset по (updated_at, room_id), ограничено. */
  listPendingFinals: (limit: number, after: PendingRoomFinalCursor | null) => PendingRoomFinal[]
  /** Изтрива активния ред; трайният маркер на неуреден финал НЕ се трие оттук. */
  markRoomRemoved: (roomId: string) => void
  // Restart-safety recovery (виж production инцидента: completed турнирен
  // walkover/normal мач, чиято runtime стая никога не получи status='finished'
  // преди server restart) — деактивира (изтрива) всеки active_room_snapshots
  // ред, чийто room_id вече принадлежи на completed tournament_matches, ПРЕДИ
  // loadActiveRooms() да го рестартира в runtime-а. Idempotent (DELETE...WHERE),
  // не пипа tournament_matches/settlement/economy, връща броя изтрити редове.
  deactivateStaleCompletedTournamentRoomSnapshots: () => number
  close: () => void
}

type ActiveRoomSnapshotRow = {
  snapshot_version: number
  snapshot_json: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRoomSnapshot(row: ActiveRoomSnapshotRow): ServerRoom | null {
  if (row.snapshot_version !== ACTIVE_ROOM_SNAPSHOT_VERSION) {
    console.warn(
      `[room-snapshot] skipped unsupported version=${row.snapshot_version}`,
    )
    return null
  }

  try {
    const parsed = JSON.parse(row.snapshot_json) as unknown

    if (!isPlainObject(parsed) || typeof parsed.id !== 'string') {
      console.warn('[room-snapshot] skipped malformed room snapshot')
      return null
    }

    const room = parsed as ServerRoom
    const authoritativeState = room.game?.authoritativeState
    if (
      authoritativeState !== null &&
      typeof authoritativeState === 'object' &&
      !('kind' in authoritativeState) &&
      'phase' in authoritativeState
    ) {
      return {
        ...room,
        game: {
          ...room.game,
          authoritativeState: normalizeRestoredAuthoritativeState(authoritativeState),
        },
      }
    }

    return room
  } catch (error) {
    console.warn('[room-snapshot] skipped invalid JSON snapshot', error)
    return null
  }
}

export type ActiveRoomSnapshotStoreOptions = {
  // Monitoring-only, best-effort — продължителност на JSON.stringify и на
  // самия SQLite UPSERT за всеки upsertRoom. Никога не влияе на записа.
  onUpsertTiming?: (timing: { stringifyMs: number; writeMs: number }) => void
}

export async function createActiveRoomSnapshotStore(
  databaseFilePath: string,
  options: ActiveRoomSnapshotStoreOptions = {},
): Promise<ActiveRoomSnapshotStore> {
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })

  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')

  const loadActiveRoomsStatement = database.prepare(`
    SELECT snapshot_version, snapshot_json
    FROM active_room_snapshots
    WHERE is_active = 1
      AND room_status != 'finished'
    ORDER BY updated_at ASC;
  `)

  const upsertRoomStatement = database.prepare(ROOM_SNAPSHOT_UPSERT_SQL)

  // Етап 9Д.4Б: монотонният UPSERT по-горе. Правила (без миграция, по
  // съществуващата колона state_version):
  //  - по-нова state_version → запис (ход, обява, таймер, нов мач при реванш —
  //    реваншът увеличава state_version, затова е винаги „по-нов“);
  //  - същата state_version → запис САМО ако authoritativeState е същото, без
  //    служебните phaseEnteredAt/timer (присъствие, reconnect/disconnect,
  //    изместване на връзки, гласове за реванш, аватар, rebase при рестарт);
  //  - по-стара state_version или противоречиво състояние → 0 промени → отказ;
  //  - неактивен (is_active=0) или неподдържан snapshot_version ред не се пази
  //    (той и без това не се зарежда при рестарт);
  //  - Етап 9Д.4В: ред на приключил мач (room_status='finished') е траен маркер
  //    за финала и НЕ се презаписва (реванш/нов мач — едва след уреждането).
  const readRoomRowStatement = database.prepare(`
    SELECT state_version, snapshot_json, room_status
    FROM active_room_snapshots
    WHERE room_id = ?;
  `)

  const finalizeMatchStatement = database.prepare(`
    UPDATE active_room_snapshots
    SET snapshot_version = ?,
        room_status = 'finished',
        game_phase = ?,
        state_version = ?,
        snapshot_json = ?,
        is_active = 0,
        finished_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP,
        removed_at = NULL
    WHERE room_id = ?
      AND room_status != 'finished'
      AND state_version = ?
      AND json_extract(snapshot_json, '$.game.startedAt') IS ?;
  `)

  const removeSettledFinalStatement = database.prepare(`
    DELETE FROM active_room_snapshots
    WHERE room_id = ?
      AND room_status = 'finished'
      AND state_version = ?;
  `)

  const listPendingFinalsStatement = database.prepare(`
    SELECT room_id, state_version, updated_at, snapshot_version, snapshot_json
    FROM active_room_snapshots
    WHERE room_status = 'finished'
      AND (updated_at > ? OR (updated_at = ? AND room_id > ?))
    ORDER BY updated_at ASC, room_id ASC
    LIMIT ?;
  `)

  const markRoomRemovedStatement = database.prepare(`
    DELETE FROM active_room_snapshots
    WHERE room_id = ?
      AND room_status != 'finished';
  `)

  const deactivateStaleCompletedTournamentRoomSnapshotsStatement = database.prepare(`
    DELETE FROM active_room_snapshots
    WHERE is_active = 1
      AND room_id IN (
        SELECT room_id FROM tournament_matches
        WHERE status = 'completed' AND room_id IS NOT NULL
      );
  `)

  function loadActiveRooms(): ServerRoom[] {
    const rows = loadActiveRoomsStatement.all() as ActiveRoomSnapshotRow[]

    return rows.flatMap((row) => {
      const room = parseRoomSnapshot(row)
      return room === null ? [] : [room]
    })
  }

  function upsertRoom(room: ServerRoom): void {
    if (room.status === 'finished') {
      markRoomRemoved(room.id)
      return
    }

    const stringifyStartedAt = performance.now()
    const snapshotJson = JSON.stringify(room)
    const writeStartedAt = performance.now()
    const result = upsertRoomStatement.run(...buildRoomSnapshotUpsertParams(room, snapshotJson)) as { changes?: number | bigint }
    if (Number(result.changes ?? 0) === 0) {
      const stored = readRoomRow(room.id)
      throw new RoomSnapshotWriteRejectedError(
        room.id,
        stored !== null && stored.stateVersion > room.game.stateVersion ? 'stale_version' : 'conflicting_same_version',
        stored?.stateVersion ?? null,
      )
    }
    if (options.onUpsertTiming !== undefined) {
      const writeFinishedAt = performance.now()
      try {
        options.onUpsertTiming({
          stringifyMs: writeStartedAt - stringifyStartedAt,
          writeMs: writeFinishedAt - writeStartedAt,
        })
      } catch {
        // monitoring hook — никога не влияе на persistence-а
      }
    }
  }

  function readRoomRow(roomId: string): ActiveRoomSnapshotRowRead | null {
    const row = readRoomRowStatement.get(roomId) as { state_version: number; snapshot_json: string; room_status: string } | undefined
    return row === undefined ? null : { stateVersion: Number(row.state_version), snapshotJson: row.snapshot_json, roomStatus: row.room_status }
  }

  function finalizeMatch(candidate: ServerRoom, candidateJson: string, expectedStateVersion: number, expectedMatchStartedAt: number | null): number {
    const result = finalizeMatchStatement.run(
      ACTIVE_ROOM_SNAPSHOT_VERSION,
      candidate.game.phase ?? null,
      candidate.game.stateVersion,
      candidateJson,
      candidate.id,
      expectedStateVersion,
      expectedMatchStartedAt,
    ) as { changes?: number | bigint }
    return Number(result.changes ?? 0)
  }

  function removeSettledFinal(roomId: string, stateVersion: number): number {
    const result = removeSettledFinalStatement.run(roomId, stateVersion) as { changes?: number | bigint }
    return Number(result.changes ?? 0)
  }

  function listPendingFinals(limit: number, after: PendingRoomFinalCursor | null): PendingRoomFinal[] {
    const rows = listPendingFinalsStatement.all(after?.updatedAt ?? '', after?.updatedAt ?? '', after?.roomId ?? '', limit) as Array<{
      room_id: string; state_version: number; updated_at: string; snapshot_version: number; snapshot_json: string
    }>
    return rows.map((row) => ({
      roomId: row.room_id,
      stateVersion: Number(row.state_version),
      updatedAt: row.updated_at,
      room: parseRoomSnapshot({ snapshot_version: row.snapshot_version, snapshot_json: row.snapshot_json }),
    }))
  }

  function markRoomRemoved(roomId: string): void {
    markRoomRemovedStatement.run(roomId)
  }

  function deactivateStaleCompletedTournamentRoomSnapshots(): number {
    const result = deactivateStaleCompletedTournamentRoomSnapshotsStatement.run()
    return typeof result === 'object' && result !== null && 'changes' in result
      ? Number((result as { changes?: unknown }).changes ?? 0)
      : 0
  }

  function close(): void {
    database.close()
  }

  return {
    loadActiveRooms,
    upsertRoom,
    readRoomRow,
    finalizeMatch,
    removeSettledFinal,
    listPendingFinals,
    markRoomRemoved,
    deactivateStaleCompletedTournamentRoomSnapshots,
    close,
  }
}

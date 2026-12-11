import { performance } from 'node:perf_hooks'
import { repairResolvedSvaraPotReferences, validateSvaraStoredMatch } from '../games/svara/runtime/svaraStoredMatchValidation.js'
import { SvaraPersistenceError, type SvaraFinishedMatchSummary, type SvaraMatchPersistence, type SvaraStoredMatch } from '../games/svara/runtime/svaraPersistence.js'
import { withBusyTimeout } from './sqliteBusyTimeout.js'
import { commitTransaction, failStopProcess, rollbackAfterFailure } from './sqliteTransactionGuard.js'
import { createSvaraActiveCommitmentScan, detectSvaraCommitmentProjectionSupport, type SvaraCommitmentScanMode } from './svaraActiveCommitmentScan.js'

type Database = InstanceType<typeof import('node:sqlite').DatabaseSync>
/** Обичайният busy_timeout на връзката (непроменен). 9Д.6 го понижава до 0 САМО за системни записи (scoped, възстановява се). */
const SVARA_BUSY_TIMEOUT_MS = 5000
export type SvaraMatchSnapshotStore = SvaraMatchPersistence & {
  close(): void
  getWriteMetricsForServer(): { writes: number; serializeMs: number; sqliteMs: number; lastBytes: number }
  /** Етап 6Б7Б: как се проверява ангажиментът ('projection' — SQL проекцията; 'legacy' — пълен JSON.parse). */
  getCommitmentScanModeForServer(): SvaraCommitmentScanMode
}

/** Reject lossy JSON values instead of silently dropping hidden game data. */
export function serializeSvaraStoredMatch(snapshot: SvaraStoredMatch): string {
  try {
    const json = JSON.stringify(snapshot, function (key, value: unknown) {
      const original: unknown = (this as Record<string, unknown>)[key]
      if (original !== value) throw new Error() // includes custom toJSON transformations
      if (original === undefined || typeof original === 'function' || typeof original === 'symbol' || typeof original === 'bigint') throw new Error()
      if (typeof original === 'number' && !Number.isSafeInteger(original)) throw new Error()
      if (original && typeof original === 'object' && !Array.isArray(original) &&
        Object.getPrototypeOf(original) !== Object.prototype && Object.getPrototypeOf(original) !== null) throw new Error()
      return value
    })
    validateSvaraStoredMatch(snapshot, false)
    return json
  } catch { throw new SvaraPersistenceError('invalid-snapshot') }
}

/** The existing project database, independent synchronous connection, WAL + FULL durability.
 * No upsert: insertion is unique, updates compare revision inside one transaction.
 * Every error is sanitized here; SQL/corrupt JSON can contain private cards. */
export async function createSvaraMatchSnapshotStore(databaseFilePath: string, options: {
  /**
   * Етап 6Б7Б: 'auto' (по подразбиране) — SQL проекцията, ако самопроверката на
   * вградения SQLite мине, иначе стария алгоритъм; 'legacy' — винаги стария
   * (само за тестове/сравнение). Резултатите са еднакви.
   */
  commitmentScan?: 'auto' | 'legacy'
} = {}): Promise<SvaraMatchSnapshotStore> {
  const { DatabaseSync } = await import('node:sqlite')
  const database: Database = new DatabaseSync(databaseFilePath, { enableForeignKeyConstraints: true })
  try {
    database.exec(`PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = ${SVARA_BUSY_TIMEOUT_MS};`)
    if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'svara_match_snapshots'").get()) throw new SvaraPersistenceError('schema-missing')
    const insert = database.prepare(`INSERT OR IGNORE INTO svara_match_snapshots
      (match_id, format_version, revision, match_status, snapshot_json, finished_at)
      VALUES (?, ?, ?, ?, ?, CASE WHEN ? IN ('finished', 'closed') THEN CURRENT_TIMESTAMP ELSE NULL END)`)
    const update = database.prepare(`UPDATE svara_match_snapshots SET format_version = ?, revision = ?, match_status = ?, snapshot_json = ?,
      updated_at = CURRENT_TIMESTAMP, finished_at = CASE WHEN ? IN ('finished', 'closed') THEN COALESCE(finished_at, CURRENT_TIMESTAMP) ELSE NULL END
      WHERE match_id = ? AND revision = ? AND format_version = 1 AND match_status NOT IN ('finished', 'closed')`)
    // Етап 3А: правото за сядане на чакаща заключена маса — на място, същата revision.
    const updateAccess = database.prepare(`UPDATE svara_match_snapshots SET snapshot_json = ?, updated_at = CURRENT_TIMESTAMP
      WHERE match_id = ? AND revision = ? AND format_version = 1 AND match_status = 'lobby'`)
    const read = database.prepare('SELECT format_version, revision, match_status, snapshot_json FROM svara_match_snapshots WHERE match_id = ?')
    // Етап 6Б1: IN (а не NOT IN) — същото множество (CHECK допуска само 4
    // статуса, NOT NULL), но планировчикът ползва частичния индекс
    // idx_svara_match_snapshots_active вместо SCAN на цялата история.
    const active = database.prepare("SELECT match_id FROM svara_match_snapshots WHERE match_status IN ('lobby', 'in-progress') ORDER BY match_id")
    // Етап 6Б7Б: проверката за ангажимент — обща за findActiveMatchId и
    // listActiveMatchCommitments (виж svaraActiveCommitmentScan.ts). Режимът се
    // избира веднъж, от самопроверката на SQLite; не се сменя при грешки.
    const commitmentScanMode: SvaraCommitmentScanMode = options.commitmentScan !== 'legacy' && detectSvaraCommitmentProjectionSupport(database) ? 'projection' : 'legacy'
    const forEachActiveMembership = createSvaraActiveCommitmentScan(database, commitmentScanMode)
    const recentFinished = database.prepare(`SELECT match_id, snapshot_json, finished_at FROM svara_match_snapshots
      WHERE match_status = 'finished' AND finished_at >= ? ORDER BY finished_at DESC, match_id DESC`)
    // Етап 6Б2: публичният списък „Приключили“ — същите редове/ред/прозорец като
    // recentFinished, но SQLite връща само 6-те нужни полета (без processedCommands,
    // ledger, history...). Проекцията е еквивалентна на JSON.parse само при валиден
    // RFC JSON (json_valid; вкл. лимита за дълбочина) и без дублирани ключове в
    // нивата $, $.state и $.state.config (SQLite взема първия, JSON.parse — последния).
    // Иначе (само при външна намеса) редът минава по стария път — пълен JSON.parse.
    // Текстът се парсва веднъж на ред (jsonb в подзаявката; OFFSET я пази от
    // flattening); проверката за дубликати брои само ключовете по 6-те пътя.
    const recentFinishedPublic = database.prepare(`SELECT match_id, finished_at,
        json_extract(b, '$.matchId', '$.state.phase', '$.state.seats', '$.state.config.capacity', '$.state.config.entryFee', '$.state.winnerId') AS projection,
        (SELECT COUNT(*) - COUNT(DISTINCT key) FROM json_each(b) WHERE key IN ('matchId', 'state'))
          + (SELECT COUNT(*) - COUNT(DISTINCT key) FROM json_each(b, '$.state') WHERE key IN ('phase', 'seats', 'config', 'winnerId'))
          + (SELECT COUNT(*) - COUNT(DISTINCT key) FROM json_each(json_extract(b, '$.state.config')) WHERE key IN ('capacity', 'entryFee')) AS duplicate_keys
      FROM (SELECT match_id, finished_at, CASE WHEN json_valid(snapshot_json) THEN jsonb(snapshot_json) END AS b
        FROM svara_match_snapshots
        WHERE match_status = 'finished' AND finished_at >= ? ORDER BY finished_at DESC, match_id DESC LIMIT -1 OFFSET 0)
      ORDER BY finished_at DESC, match_id DESC`)
    const metrics ={ writes: 0, serializeMs: 0, sqliteMs: 0, lastBytes: 0 }
    const store: SvaraMatchSnapshotStore = {
      save(snapshot, expectedRevision, saveOptions) {
        const started = performance.now()
        const json = serializeSvaraStoredMatch(snapshot) // before BEGIN: serialization failure cannot write anything
        const serialized = performance.now()
        if (snapshot.revision !== (expectedRevision === null ? 0 : expectedRevision + 1)) throw new SvaraPersistenceError('revision-conflict')
        // Етап 9Д.6: nonBlocking → busy_timeout 0 САМО за този синхронен запис (връща се
        // на 5000 във finally); настройката на връзката не се променя.
        const write = (): void => {
          try {
            database.exec('BEGIN IMMEDIATE')
            const status = snapshot.state.phase
            const result = expectedRevision === null
              ? insert.run(snapshot.matchId, snapshot.formatVersion, snapshot.revision, status, json, status)
              : update.run(snapshot.formatVersion, snapshot.revision, status, json, status, snapshot.matchId, expectedRevision)
            if (result.changes !== 1) throw new SvaraPersistenceError(expectedRevision === null ? 'match-exists' : 'revision-conflict')
          } catch (cause) {
            // ROLLBACK само при отворена транзакция; незатворена след това → fail-stop (9Д.3Б).
            rollbackAfterFailure(database, 'svara.save', failStopProcess)
            throw cause instanceof SvaraPersistenceError ? cause : new SvaraPersistenceError('write-failed', 'not-written')
          }
          const commit = commitTransaction(database, 'svara.save', failStopProcess)
          // not_committed: транзакцията е била жива и е върната → сигурно не е записано.
          // unknown: COMMIT е изпълнен, транзакцията е затворена → може да е записано.
          if (commit.status !== 'committed') throw new SvaraPersistenceError('write-failed', commit.status === 'unknown' ? 'unknown' : 'not-written')
        }
        if (saveOptions?.nonBlocking === true) withBusyTimeout(database, 0, SVARA_BUSY_TIMEOUT_MS, 'svara.save', failStopProcess, write)
        else write()
        metrics.writes++
        metrics.serializeMs += serialized - started
        metrics.sqliteMs += performance.now() - serialized
        metrics.lastBytes = Buffer.byteLength(json, 'utf8')
      },
      verifyWrite(snapshot, expectedRevision) {
        try {
          const row = read.get(snapshot.matchId) as { revision: number; snapshot_json: string } | undefined
          if (!row) return 'unknown'
          if (row.revision === snapshot.revision && row.snapshot_json === serializeSvaraStoredMatch(snapshot)) return 'written'
          if (row.revision === expectedRevision) return 'not-written'
          return 'unknown'
        } catch { return 'unknown' }
      },
      saveTableAccess(snapshot) {
        const started = performance.now()
        const json = serializeSvaraStoredMatch(snapshot) // валидира, преди да започне транзакцията
        if (snapshot.state.phase !== 'lobby' || snapshot.access === undefined) throw new SvaraPersistenceError('invalid-snapshot')
        const serialized = performance.now()
        try {
          database.exec('BEGIN IMMEDIATE')
          const result = updateAccess.run(json, snapshot.matchId, snapshot.revision)
          if (result.changes !== 1) throw new SvaraPersistenceError('revision-conflict')
          database.exec('COMMIT')
          metrics.writes++
          metrics.serializeMs += serialized - started
          metrics.sqliteMs += performance.now() - serialized
          metrics.lastBytes = Buffer.byteLength(json, 'utf8')
        } catch (cause) {
          try { database.exec('ROLLBACK') } catch { /* failed BEGIN has no transaction */ }
          throw cause instanceof SvaraPersistenceError ? cause : new SvaraPersistenceError('write-failed')
        }
      },
      load(matchId) {
        try {
          const row = read.get(matchId) as { format_version: number; revision: number; match_status: string; snapshot_json: string } | undefined
          if (!row) return null
          const snapshot = JSON.parse(row.snapshot_json) as SvaraStoredMatch
          const repaired = repairResolvedSvaraPotReferences(snapshot)
          validateSvaraStoredMatch(snapshot)
          if (repaired) console.warn(`[svara] repaired a resolved locked pot reference match=${matchId}`)
          if (snapshot.matchId !== matchId || snapshot.formatVersion !== row.format_version || snapshot.revision !== row.revision || snapshot.state.phase !== row.match_status) throw new Error()
          return snapshot
        } catch { throw new SvaraPersistenceError('invalid-snapshot') }
      },
      listRecentFinished(withinHours) {
        // finished_at е CURRENT_TIMESTAMP (UTC, 'YYYY-MM-DD HH:MM:SS').
        const cutoff = new Date(Date.now() - withinHours * 3_600_000).toISOString().replace('T', ' ').slice(0, 19)
        const out: SvaraFinishedMatchSummary[] = []
        for (const row of recentFinished.all(cutoff) as Array<{ match_id: string; snapshot_json: string; finished_at: string }>) {
          try {
            const snapshot = JSON.parse(row.snapshot_json) as SvaraStoredMatch, state = snapshot.state
            const seats = state?.seats, capacity = state?.config?.capacity, entryFee = state?.config?.entryFee
            const finishedAt = Date.parse(`${row.finished_at.replace(' ', 'T')}Z`)
            if (snapshot.matchId !== row.match_id || state.phase !== 'finished' || !Array.isArray(seats) || seats.length < 1 || seats.length > 4 ||
              seats.some((id) => typeof id !== 'string' || !id.trim()) || ![2, 3, 4].includes(capacity) ||
              !Number.isSafeInteger(entryFee) || !Number.isFinite(finishedAt)) continue
            const winnerId = typeof state.winnerId === 'string' && seats.includes(state.winnerId) ? state.winnerId : null
            out.push({ matchId: row.match_id, capacity, entryFee, playerIds: [...seats], winnerId, finishedAt })
          } catch { /* повреден запис — не се показва */ }
        }
        return out
      },
      listRecentFinishedPublic(withinHours) {
        // Същите граница и проверки като listRecentFinished (който остава
        // непроменен — ползва го и възстановяването на прогреса при старт).
        const cutoff = new Date(Date.now() - withinHours * 3_600_000).toISOString().replace('T', ' ').slice(0, 19)
        const out: SvaraFinishedMatchSummary[] = []
        type Row = { match_id: string; finished_at: string; projection: string | null; duplicate_keys: number | null }
        for (const row of recentFinishedPublic.all(cutoff) as Row[]) {
          try {
            let matchId: unknown, phase: unknown, seats: unknown, capacity: unknown, entryFee: unknown, winnerRaw: unknown
            if (row.projection !== null && row.duplicate_keys === 0) {
              [matchId, phase, seats, capacity, entryFee, winnerRaw] = JSON.parse(row.projection) as unknown[]
            } else {
              // Старият път (нечетим/дублиран/прекалено дълбок запис) — идентични изключения.
              const full = read.get(row.match_id) as { snapshot_json: string } | undefined
              if (!full) continue
              const snapshot = JSON.parse(full.snapshot_json) as SvaraStoredMatch, state = snapshot.state
              matchId = snapshot.matchId
              phase = state.phase
              seats = state?.seats; capacity = state?.config?.capacity; entryFee = state?.config?.entryFee
              winnerRaw = state.winnerId
            }
            const finishedAt = Date.parse(`${row.finished_at.replace(' ', 'T')}Z`)
            if (matchId !== row.match_id || phase !== 'finished' || !Array.isArray(seats) || seats.length < 1 || seats.length > 4 ||
              seats.some((id) => typeof id !== 'string' || !id.trim()) || ![2, 3, 4].includes(capacity as number) ||
              !Number.isSafeInteger(entryFee) || !Number.isFinite(finishedAt)) continue
            const playerIds = seats as string[]
            const winnerId = typeof winnerRaw === 'string' && playerIds.includes(winnerRaw) ? winnerRaw : null
            out.push({ matchId: row.match_id, capacity: capacity as 2 | 3 | 4, entryFee: entryFee as number, playerIds: [...playerIds], winnerId, finishedAt })
          } catch { /* повреден запис — не се показва */ }
        }
        return out
      },
      findActiveMatchId(playerId) {
        try {
          let found: string | null = null
          // A malformed membership must never silently look like "no seat".
          // Validate this small projection separately so bad cards/balances can
          // quarantine Svara without blocking unrelated profiles' other games.
          // Every active row is checked (no early exit); the first match by match_id wins.
          forEachActiveMembership((matchId, seats, status) => {
            if (seats.includes(playerId) && ['active', 'absent'].includes(status[playerId]!)) found ??= matchId
          })
          return found
        }
        catch { throw new SvaraPersistenceError('invalid-snapshot') }
      },
      listActiveMatchCommitments() {
        // Етап 6Б3: findActiveMatchId за ВСИЧКИ играчи с едно четене — същите
        // редове, ред, проверки и fail-closed (хвърля при всеки невалиден ред,
        // независимо от играча); първият мач по match_id печели (както found ??=).
        try {
          const byPlayer = new Map<string, string>()
          forEachActiveMembership((matchId, seats, status) => {
            for (const playerId of seats) {
              if (['active', 'absent'].includes(status[playerId]!) && !byPlayer.has(playerId)) byPlayer.set(playerId, matchId)
            }
          })
          return byPlayer
        }
        catch { throw new SvaraPersistenceError('invalid-snapshot') }
      },
      loadActiveMatches() {
        try {
          database.exec('BEGIN')
          const snapshots = (active.all() as Array<{ match_id: string }>).map((row) => {
            const snapshot = this.load(row.match_id)
            if (!snapshot || !['lobby', 'in-progress'].includes(snapshot.state.phase)) throw new Error()
            return snapshot
          })
          database.exec('COMMIT')
          return snapshots
        } catch {
          try { database.exec('ROLLBACK') } catch { /* failed BEGIN */ }
          throw new SvaraPersistenceError('invalid-snapshot')
        }
      },
      close: () => database.close(),
      getWriteMetricsForServer: () => ({ ...metrics }),
      getCommitmentScanModeForServer: () => commitmentScanMode,
    }
    return store
  } catch (cause) {
    database.close()
    throw cause instanceof SvaraPersistenceError ? cause : new SvaraPersistenceError('write-failed')
  }
}

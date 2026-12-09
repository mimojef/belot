// Етап 9Д.2 — лека диагностика на SQLite грешките по операция и локална
// обработка САМО там, където безопасното продължаване е доказано.
//
// Правила:
//  - операциите са ФИКСИРАН списък (SqliteGuardedOperation) → броячите са с
//    ограничен размер; няма динамични ключове;
//  - в лога влизат само: операция, вид, SQLite код, предприето действие,
//    броячи и времена. Никога payload-и, snapshot-и, профили или суми;
//    текстът на SQLite грешката (errstr) е фиксиран текст от SQLite;
//  - log storm: един ред в началото на серия от грешки, после най-много един
//    обобщаващ ред на summaryIntervalMs за операция и един ред при
//    възстановяване; отгоре — общ лимит на редовете за прозорец;
//  - диагностиката е само в паметта и в console — не зависи от SQLite;
//  - classify разпознава само грешки на node:sqlite (code ERR_SQLITE_ERROR и
//    числов errcode — node:sqlite подава РАЗШИРЕНИЯ код, напр. 2067, 517).
//  - толериране: САМО изричен allowlist от разширени кодове (виж по-долу) И
//    само ако видът е разрешен за конкретната операция
//    (SQLITE_OPERATION_TOLERANCE). Всичко друго — SQLITE_ERROR, CONSTRAINT,
//    READONLY, MISUSE, липсващ errcode, непознати кодове/подтипове, повредена
//    база и не-SQLite грешки — продължава нагоре (досегашното поведение).

export type SqliteErrorKind = 'busy' | 'locked' | 'full' | 'ioerr' | 'corrupt' | 'other'

export type SqliteErrorClassification = {
  kind: SqliteErrorKind
  /** Разширеният SQLite код (напр. 5, 261, 1546) или null. */
  errcode: number | null
  /** Име на основния код (SQLITE_BUSY …) или null. */
  codeName: string | null
  /** Разширеният код е в изричния allowlist на преходните грешки. */
  allowlisted: boolean
}

// Изричен allowlist на РАЗШИРЕНИТЕ кодове (SQLite 3.51).
//  BUSY: 5, BUSY_RECOVERY 261, BUSY_SNAPSHOT 517, BUSY_TIMEOUT 773.
//  LOCKED: 6, LOCKED_SHAREDCACHE 262 (LOCKED_VTAB не се ползва → не).
//  FULL: 13 (няма подтипове).
//  IOERR: 10 (без подтип), READ 266, WRITE 778, FSYNC 1034, DIR_FSYNC 1290,
//    TRUNCATE 1546, FSTAT 1802, RDLOCK 2314, ACCESS 3338,
//    CHECKRESERVEDLOCK 3594, LOCK 3850, SHMLOCK 5130, SEEK 5642 — преходни
//    грешки при четене/запис/синхронизация/заключване.
//  НЕ: IOERR_SHORT_READ 522 (съкратен файл), UNLOCK 2058 (неизвестно състояние
//    на заключването), DELETE 2570, BLOCKED 2826, NOMEM 3082, CLOSE 4106,
//    DIR_CLOSE 4362, SHMOPEN 4618, SHMSIZE 4874, SHMMAP 5386, DELETE_NOENT 5898,
//    MMAP 6154, GETTEMPPATH 6410, CONVPATH 6666, VNODE 6922, AUTH 7178,
//    BEGIN/COMMIT/ROLLBACK_ATOMIC 7434/7690/7946, DATA 8202 (контролна сума на
//    страница), CORRUPTFS 8458 (повредена файлова система), IN_PAGE 8714
//    (грешка при mmap четене) и всеки непознат подтип.
const ALLOWLISTED_EXTENDED_CODES: ReadonlyMap<number, 'busy' | 'locked' | 'full' | 'ioerr'> = new Map([
  [5, 'busy'], [261, 'busy'], [517, 'busy'], [773, 'busy'],
  [6, 'locked'], [262, 'locked'],
  [13, 'full'],
  [10, 'ioerr'], [266, 'ioerr'], [778, 'ioerr'], [1034, 'ioerr'], [1290, 'ioerr'], [1546, 'ioerr'], [1802, 'ioerr'],
  [2314, 'ioerr'], [3338, 'ioerr'], [3594, 'ioerr'], [3850, 'ioerr'], [5130, 'ioerr'], [5642, 'ioerr'],
])
// IOERR подтипове, които означават повреда — броят се като 'corrupt'.
const CORRUPTION_IOERR_CODES: ReadonlySet<number> = new Set([8202 /* IOERR_DATA */, 8458 /* IOERR_CORRUPTFS */])

// Основни SQLite кодове (младшият байт на разширения код).
const PRIMARY_CODE_NAMES: Record<number, string> = {
  1: 'SQLITE_ERROR', 2: 'SQLITE_INTERNAL', 3: 'SQLITE_PERM', 4: 'SQLITE_ABORT', 5: 'SQLITE_BUSY',
  6: 'SQLITE_LOCKED', 7: 'SQLITE_NOMEM', 8: 'SQLITE_READONLY', 9: 'SQLITE_INTERRUPT', 10: 'SQLITE_IOERR',
  11: 'SQLITE_CORRUPT', 12: 'SQLITE_NOTFOUND', 13: 'SQLITE_FULL', 14: 'SQLITE_CANTOPEN', 15: 'SQLITE_PROTOCOL',
  17: 'SQLITE_SCHEMA', 18: 'SQLITE_TOOBIG', 19: 'SQLITE_CONSTRAINT', 20: 'SQLITE_MISMATCH', 21: 'SQLITE_MISUSE',
  22: 'SQLITE_NOLFS', 23: 'SQLITE_AUTH', 25: 'SQLITE_RANGE', 26: 'SQLITE_NOTADB',
}

export function classifySqliteError(error: unknown): SqliteErrorClassification | null {
  if (error === null || typeof error !== 'object') return null
  const candidate = error as { code?: unknown; errcode?: unknown }
  if (candidate.code !== 'ERR_SQLITE_ERROR') return null
  const errcode = typeof candidate.errcode === 'number' && Number.isInteger(candidate.errcode) ? candidate.errcode : null
  const primary = errcode === null ? null : errcode & 0xff
  const codeName = primary === null ? null : PRIMARY_CODE_NAMES[primary] ?? `SQLITE_${primary}`
  let kind: SqliteErrorKind = 'other'
  if (primary === 5) kind = 'busy'
  else if (primary === 6) kind = 'locked'
  else if (primary === 13) kind = 'full'
  else if (primary === 11 || primary === 26 || (errcode !== null && CORRUPTION_IOERR_CODES.has(errcode))) kind = 'corrupt'
  else if (primary === 10) kind = 'ioerr'
  const allowlistedKind = errcode === null ? undefined : ALLOWLISTED_EXTENDED_CODES.get(errcode)
  return { kind, errcode, codeName, allowlisted: allowlistedKind !== undefined && allowlistedKind === kind }
}

export type SqliteGuardedOperation =
  | 'wsConnect.auth'
  | 'wsConnect.expirePartnerInvites'
  | 'wsConnect.markPartnerLeftNoticeDelivered'
  | 'wsConnect.markTournamentEconomyNoticeDelivered'
  | 'wsConnect.bootstrap'
  | 'monitoringHistory.record'
  | 'monitoringHistory.purge'
  | 'cpuIncident.purge'
  | 'playerProgress.refillCatalogBotWallets'
  | 'missions.midnightRotation'
  | 'support.cleanupInactiveConversations'
  | 'ludo.persistMatchSnapshot'
  | 'ludo.settlementCompletion'
  | 'belot.persistRoomSnapshot'
  | 'belot.settlementCompletion'
  | 'topics.muteExpirySweep'
  | 'profileDeletionHistory.revokeSessions'

export const SQLITE_GUARDED_OPERATIONS: readonly SqliteGuardedOperation[] = [
  'wsConnect.auth',
  'wsConnect.expirePartnerInvites',
  'wsConnect.markPartnerLeftNoticeDelivered',
  'wsConnect.markTournamentEconomyNoticeDelivered',
  'wsConnect.bootstrap',
  'monitoringHistory.record',
  'monitoringHistory.purge',
  'cpuIncident.purge',
  'playerProgress.refillCatalogBotWallets',
  'missions.midnightRotation',
  'support.cleanupInactiveConversations',
  'ludo.persistMatchSnapshot',
  'ludo.settlementCompletion',
  'belot.persistRoomSnapshot',
  'belot.settlementCompletion',
  'topics.muteExpirySweep',
  'profileDeletionHistory.revokeSessions',
]

type TolerableKind = 'busy' | 'locked' | 'full' | 'ioerr'
const TRANSIENT_LOCK: readonly TolerableKind[] = ['busy', 'locked']
const LOCK_FULL_IO: readonly TolerableKind[] = ['busy', 'locked', 'full', 'ioerr']

/**
 * Кои видове (от allowlist-а) се допускат за всяка операция.
 *  - Отказ на WS връзка (auth, bootstrap): само BUSY/LOCKED — bootstrap-ът
 *    съдържа и непроверени пътища (напр. лениво обновяване на legacy сесия),
 *    затова FULL/IOERR там продължават нагоре, както досега.
 *  - Останалите: доказано без отворена транзакция след грешка (autocommit
 *    заявка или проверка на isTransaction в store-а) и идемпотентни.
 */
export const SQLITE_OPERATION_TOLERANCE: Readonly<Record<SqliteGuardedOperation, readonly TolerableKind[]>> = {
  'wsConnect.auth': TRANSIENT_LOCK,
  'wsConnect.bootstrap': TRANSIENT_LOCK,
  'wsConnect.expirePartnerInvites': LOCK_FULL_IO,
  'wsConnect.markPartnerLeftNoticeDelivered': LOCK_FULL_IO,
  'wsConnect.markTournamentEconomyNoticeDelivered': LOCK_FULL_IO,
  'monitoringHistory.record': LOCK_FULL_IO,
  'monitoringHistory.purge': LOCK_FULL_IO,
  'cpuIncident.purge': LOCK_FULL_IO,
  'playerProgress.refillCatalogBotWallets': LOCK_FULL_IO,
  'missions.midnightRotation': LOCK_FULL_IO,
  'support.cleanupInactiveConversations': LOCK_FULL_IO,
  // Етап 9Д.3В: само за броячи/логове — запис на „Човече“ не се „толерира“,
  // а се класифицира (виж persistLudoMatchCandidate в index.ts).
  'ludo.persistMatchSnapshot': TRANSIENT_LOCK,
  // Етап 9Д.3Г: само четене на неуредените финали — пропуск до следващия цикъл.
  'ludo.settlementCompletion': LOCK_FULL_IO,
  // Етап 9Д.4Б: само за броячи/логове — строгият запис на стаята при Белот се
  // класифицира (виж persistRoomCandidateStrict в index.ts), не се „толерира“.
  'belot.persistRoomSnapshot': TRANSIENT_LOCK,
  // Етап 9Д.4В: довършване на неуредените финали — пропуск до следващия цикъл.
  'belot.settlementCompletion': LOCK_FULL_IO,
  // Етап 9Д.5: sweep на изтеклите мютове — идемпотентен (UNIQUE end_key, точен
  // DELETE), транзакцията се затваря от sqliteTransactionGuard, неясен COMMIT се
  // проверява; при допустима грешка се пропуска с неблокиращ backoff.
  'topics.muteExpirySweep': LOCK_FULL_IO,
  // Етап 9Д.8: отнемане на сесиите на блокиран профил — един идемпотентен UPDATE
  // (autocommit). Достъпът е блокиран в паметта ВЕДНАГА, а отнемането се
  // повтаря всеки цикъл, докато успее.
  'profileDeletionHistory.revokeSessions': LOCK_FULL_IO,
}

/** Допустима ли е грешката за ТАЗИ операция (allowlist + видовете на операцията). */
export function isTolerableSqliteErrorFor(operation: SqliteGuardedOperation, error: unknown): boolean {
  const classification = classifySqliteError(error)
  if (classification === null || !classification.allowlisted) return false
  const allowed = SQLITE_OPERATION_TOLERANCE[operation]
  return allowed !== undefined && (allowed as readonly string[]).includes(classification.kind)
}

/** Какво направи сървърът след грешката (фиксиран списък). */
export type SqliteFailureAction =
  | 'skipped_until_next_cycle'
  | 'degraded_read_only'
  | 'delivery_retried_on_next_connect'
  | 'connection_refused'
  | 'action_rejected'
  | 'match_frozen'
  | 'room_frozen'

type KindCounters = Record<SqliteErrorKind, number>

type OperationState = {
  failures: number
  byKind: KindCounters
  recoveries: number
  lastAction: SqliteFailureAction | null
  lastCodeName: string | null
  lastFailureAtMs: number | null
  lastRecoveredAtMs: number | null
  /** Текуща серия (null = последното изпълнение е успешно или няма данни). */
  streak: { count: number; startedAtMs: number; lastLoggedAtMs: number; suppressed: number } | null
  lastStreak: { count: number; durationMs: number } | null
}

export type SqliteErrorDiagnosticsSnapshot = {
  totalFailures: number
  operations: Partial<Record<SqliteGuardedOperation, {
    failures: number
    byKind: KindCounters
    recoveries: number
    lastAction: SqliteFailureAction | null
    lastCodeName: string | null
    lastFailureAt: string | null
    lastRecoveredAt: string | null
    activeStreak: { count: number; since: string } | null
    lastStreak: { count: number; durationMs: number } | null
  }>>
}

export type SqliteErrorDiagnostics = {
  /** Записва грешката (без проверка дали е допустима). */
  recordFailure(operation: SqliteGuardedOperation, error: unknown, action: SqliteFailureAction): void
  /** Успешно изпълнение — затваря активна серия (един ред „recovered“). O(1). */
  recordSuccess(operation: SqliteGuardedOperation): void
  /**
   * true → грешката е допустима SQLite грешка: записана е и операцията може
   * да бъде пропусната с даденото действие. false → не е записана; викащият
   * трябва да я хвърли отново (досегашното поведение).
   */
  tolerate(operation: SqliteGuardedOperation, error: unknown, action: SqliteFailureAction): boolean
  snapshot(): SqliteErrorDiagnosticsSnapshot
}

const zeroKinds = (): KindCounters => ({ busy: 0, locked: 0, full: 0, ioerr: 0, corrupt: 0, other: 0 })

function sanitizeErrstr(error: unknown): string {
  const errstr = (error as { errstr?: unknown } | null)?.errstr
  const raw = typeof errstr === 'string' ? errstr : ''
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80)
}

export function createSqliteErrorDiagnostics(options: {
  write: (line: string) => void
  now?: () => number
  /** Най-много един обобщаващ ред на операция за този интервал по време на серия. */
  summaryIntervalMs?: number
  /** Общ лимит на редовете за прозорец (защита от log storm при много операции). */
  maxLinesPerWindow?: number
  windowMs?: number
}): SqliteErrorDiagnostics {
  const now = options.now ?? Date.now
  const summaryIntervalMs = options.summaryIntervalMs ?? 60_000
  const maxLinesPerWindow = options.maxLinesPerWindow ?? 30
  const windowMs = options.windowMs ?? 60_000
  const states = new Map<SqliteGuardedOperation, OperationState>()
  let totalFailures = 0
  let windowStartedAt = now()
  let linesInWindow = 0
  let droppedInWindow = 0

  function emit(fields: Record<string, unknown>): void {
    const current = now()
    if (current - windowStartedAt >= windowMs) {
      if (droppedInWindow > 0) {
        options.write(`[sqlite-error] ${JSON.stringify({ at: new Date(current).toISOString(), event: 'lines_dropped', dropped: droppedInWindow, windowMs })}`)
      }
      windowStartedAt = current
      linesInWindow = 0
      droppedInWindow = 0
    }
    if (linesInWindow >= maxLinesPerWindow) {
      droppedInWindow += 1
      return
    }
    linesInWindow += 1
    options.write(`[sqlite-error] ${JSON.stringify({ at: new Date(current).toISOString(), ...fields })}`)
  }

  function stateOf(operation: SqliteGuardedOperation): OperationState {
    let state = states.get(operation)
    if (state === undefined) {
      if (!SQLITE_GUARDED_OPERATIONS.includes(operation)) throw new Error('unknown sqlite guarded operation')
      state = {
        failures: 0, byKind: zeroKinds(), recoveries: 0, lastAction: null, lastCodeName: null,
        lastFailureAtMs: null, lastRecoveredAtMs: null, streak: null, lastStreak: null,
      }
      states.set(operation, state)
    }
    return state
  }

  function recordFailure(operation: SqliteGuardedOperation, error: unknown, action: SqliteFailureAction): void {
    try {
      const classification = classifySqliteError(error)
      const kind = classification?.kind ?? 'other'
      const current = now()
      const state = stateOf(operation)
      state.failures += 1
      state.byKind[kind] += 1
      state.lastAction = action
      state.lastCodeName = classification?.codeName ?? null
      state.lastFailureAtMs = current
      totalFailures += 1
      if (state.streak === null) {
        state.streak = { count: 1, startedAtMs: current, lastLoggedAtMs: current, suppressed: 0 }
        emit({ event: 'failure', operation, kind, code: classification?.codeName ?? null, errcode: classification?.errcode ?? null, message: sanitizeErrstr(error), action, streak: 1 })
        return
      }
      state.streak.count += 1
      if (current - state.streak.lastLoggedAtMs >= summaryIntervalMs) {
        emit({ event: 'ongoing', operation, kind, code: classification?.codeName ?? null, action, streak: state.streak.count, sinceMs: current - state.streak.startedAtMs, suppressed: state.streak.suppressed })
        state.streak.lastLoggedAtMs = current
        state.streak.suppressed = 0
      } else {
        state.streak.suppressed += 1
      }
    } catch {
      // диагностиката никога не влияе на обработката
    }
  }

  function recordSuccess(operation: SqliteGuardedOperation): void {
    const state = states.get(operation)
    if (state === undefined || state.streak === null) return
    try {
      const current = now()
      const durationMs = current - state.streak.startedAtMs
      state.recoveries += 1
      state.lastRecoveredAtMs = current
      state.lastStreak = { count: state.streak.count, durationMs }
      emit({ event: 'recovered', operation, failures: state.streak.count, durationMs })
      state.streak = null
    } catch {
      state.streak = null
    }
  }

  return {
    recordFailure,
    recordSuccess,
    tolerate(operation, error, action) {
      if (!isTolerableSqliteErrorFor(operation, error)) return false
      recordFailure(operation, error, action)
      return true
    },
    snapshot() {
      const operations: SqliteErrorDiagnosticsSnapshot['operations'] = {}
      for (const [operation, state] of states) {
        operations[operation] = {
          failures: state.failures,
          byKind: { ...state.byKind },
          recoveries: state.recoveries,
          lastAction: state.lastAction,
          lastCodeName: state.lastCodeName,
          lastFailureAt: state.lastFailureAtMs === null ? null : new Date(state.lastFailureAtMs).toISOString(),
          lastRecoveredAt: state.lastRecoveredAtMs === null ? null : new Date(state.lastRecoveredAtMs).toISOString(),
          activeStreak: state.streak === null ? null : { count: state.streak.count, since: new Date(state.streak.startedAtMs).toISOString() },
          lastStreak: state.lastStreak,
        }
      }
      return { totalFailures, operations }
    },
  }
}

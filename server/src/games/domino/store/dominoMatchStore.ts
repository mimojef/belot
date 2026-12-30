// Домино — SQLite store на мача (Етап 4Б). Един собственик на транзакцията: snapshot, участници, данни на масата, краен резултат и outbox се записват
// атомарно в ЕДНА `BEGIN IMMEDIATE` транзакция на ЕДНА връзка; бъдещите финансови операции (Етап 6) се закачат като „ефекти“ в същата транзакция.
//
// ГАРАНЦИИ (решения на собственика, docs/domino-architecture.md раздел 27.10 и 28):
//   • Запис преди приемане: store-ът НЕ знае за runtime — приемането на новото състояние в паметта е след `committed` (Етап 4В).
//   • Контролна сума: `snapshot_sha256` е SHA-256 на ТОЧНИЯ записан текст; проверява се при всяко зареждане и при проверка след неясен COMMIT.
//   • Compare-and-set по ревизия (`UPDATE … WHERE revision = очакваната`) в транзакция с write lock; ревизията расте точно с 1.
//   • Неясен COMMIT (изпълнен, но резултатът е неясен): кандидатът се ЗАПАЗВА в store-а и ВЕДНАГА се проверява (ревизия + контролна сума):
//     записан → `committed` (записът НЕ се повтаря); незаписан → `not-written`; непроверим → `unknown` и замръзване на мача (всеки следващ запис е
//     `unconfirmed-pending`) до `resolveUnconfirmed`.
//   • Без блокиране на event loop: `busy_timeout` е 0 (най-много `DOMINO_STORE_MAX_WAIT_MS` = 50 ms по изричен параметър, през `withBusyTimeout`);
//     BUSY/LOCKED се връщат веднага като `retryable` — повторението е неблокиращо и е задача на runtime (Етап 4В; график — `dominoStoreRetryDelayMs`).
//   • Трайността не се намалява: WAL + `synchronous = FULL`, външни ключове включени; транзакциите — през общите защити на платформата
//     (`commitTransaction`, `rollbackAfterFailure`, `failStopProcess`).
//   • Участниците са отделна таблица с индексирано търсене по профил и частичен UNIQUE индекс (едно активно участие на профил).
//   • Краен резултат и данни на масата са ИЗВЪН игровия snapshot: четими и при повреден snapshot. `result_seen_at` е независим от outbox.
//   • Анулиране: само на незавършен мач; вече фиксиран краен резултат никога не се превръща в анулиран мач (код + тригер на ниво база).
//   • Четенето е по мач: повреда на един мач не блокира останалите; категориите на отказа са за бъдещия recovery слой (решението за анулиране
//     е негово — виж `isDominoLoadProvenUnrecoverable`).
//
// Store-ът НЕ е свързан с runtime, WebSocket, финанси и клиент (Етапи 4В, 5, 6). Схемата се прилага САМО в тестове (виж dominoStoreSchema.ts).
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { DatabaseSync } from 'node:sqlite'
import { types as utilTypes } from 'node:util'
import { commitTransaction, failStopProcess, rollbackAfterFailure, type FailStop } from '../../../db/sqliteTransactionGuard.js'
import { withBusyTimeout } from '../../../db/sqliteBusyTimeout.js'
import { classifySqliteError, type SqliteErrorKind } from '../../../diagnostics/sqliteErrorDiagnostics.js'
import { DOMINO_MAX_PLAYER_ID_LENGTH, type DominoMatchState } from '../engine/index.js'
import {
  DOMINO_SNAPSHOT_MAX_CHARS,
  DOMINO_SNAPSHOT_VERSION,
  DominoSnapshotError,
  checkDominoSnapshotVersion,
  parseDominoMatchSnapshot,
  serializeDominoMatchSnapshot,
  type DominoSnapshotInput,
} from '../persistence/index.js'
import { DOMINO_STORE_REQUIRED_OBJECTS } from './dominoStoreSchema.js'
import type {
  DominoCancelInput,
  DominoCancelResult,
  DominoFinalizeInput,
  DominoFinalizeResult,
  DominoMarkStoppedEntry,
  DominoCreateMatchInput,
  DominoLoadActiveResult,
  DominoLoadResult,
  DominoMarkOutboxDelivered,
  DominoMarkCancellationSeen,
  DominoMarkResultSeen,
  DominoMarkStoppedResult,
  DominoOutboxEvent,
  DominoOutboxEventType,
  DominoReleaseResult,
  DominoStoreAudit,
  DominoStoreCommitted,
  DominoStoreEffect,
  DominoStoreEffectContext,
  DominoStoreFailed,
  DominoStoreFailureReason,
  DominoStoreMatchStatus,
  DominoStoreRead,
  DominoStoreRow,
  DominoStoreSqlParam,
  DominoStoreStats,
  DominoLobbyMatchQuery,
  DominoLobbyMatchSummary,
  DominoStoreTransaction,
  DominoStoreUnavailable,
  DominoStoreWriteResult,
  DominoStoppedEntryStatus,
  DominoStoredParticipant,
  DominoStoredResult,
  DominoTableRecord,
  DominoTableSettingValue,
  DominoTransitionInput,
  DominoUnconfirmedResolution,
  DominoUnseenCancellation,
  DominoUnseenResult,
} from './dominoStoreTypes.js'

/** Най-дългото допустимо СИНХРОННО изчакване за чужд lock (по изричен параметър). Решение: без блокиране на event loop за секунди. */
export const DOMINO_STORE_MAX_WAIT_MS = 50

/** Най-много маркери `stoppedAt` в една транзакция на `markStopped` (по-големият пакет се подава на порции — оркестраторът на спирането, Етап 4Ж). */
export const DOMINO_STORE_MAX_MARK_BATCH = 5000

export class DominoStoreError extends Error {
  constructor(readonly code: 'invalid-argument' | 'invalid-candidate' | 'store-closed' | 'reentrant-call' | 'schema-missing' | 'configuration' | 'transaction-violation') {
    super(`domino store: ${code}`) // без SQL, snapshot, плочки или идентификатори
    this.name = 'DominoStoreError'
  }
}

/**
 * Нарушена транзакция (Етап 4Ж, D4): след ефект или преди COMMIT управляваната от store-а транзакция вече не е отворена — ефект я е приключил (напр. с
 * COMMIT/ROLLBACK, скрит в коментар или съставна команда). Резултатът на записа НЕ може да се претендира като „не е записано“: частта до приключването може
 * да е трайна. Затова store-ът проверява трайното състояние (`durable`), спира да приема записи и изпълнява fail-stop. Никога не носи SQL, snapshot или идентификатори.
 */
export class DominoStoreTransactionViolation extends Error {
  constructor(readonly context: string, readonly durable: 'written' | 'not-written' | 'unknown') {
    super(`domino store: the managed transaction was closed or broken by an effect (${context}; durable state: ${durable})`)
    this.name = 'DominoStoreTransactionViolation'
  }
}

/** Вътрешен сигнал от `runEffects`/`executeUnscoped`: транзакцията не е отворена, когато трябва. */
class TxViolation extends Error {
  constructor(readonly context: string) {
    super('domino store: transaction violation')
  }
}

// ── Защита на ефектите от управление на транзакцията (Етап 4Ж, D4) ─────────

/** Единствените допустими първи думи на SQL от ефект: само операции върху данни. Всичко друго (BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT, RELEASE, ATTACH, DETACH, PRAGMA, CREATE, DROP …) се отказва. */
const EFFECT_SQL_VERBS: ReadonlySet<string> = new Set(['select', 'insert', 'update', 'delete', 'replace', 'with'])
const MAX_EFFECT_SQL_CHARS = 65_536

export type DominoEffectSqlVerdict = { ok: true } | { ok: false; reason: 'invalid' | 'empty' | 'multiple-statements' | 'not-data-statement' | 'unterminated' }

/**
 * Проверка на SQL от ефект: ТОЧНО един оператор, чиято първа дума (след празни места и КОМЕНТАРИ — редови и блокови) е SELECT/INSERT/UPDATE/DELETE/REPLACE/WITH.
 * Коментарите, низовете и цитираните идентификатори се прескачат; `;` извън тях разделя оператори — повече от един се отказва. Така коментар пред COMMIT,
 * съставна команда с COMMIT и всяка команда за управление на транзакцията са отказани преди изпълнение.
 */
export function inspectDominoEffectSql(sql: unknown): DominoEffectSqlVerdict {
  if (typeof sql !== 'string' || sql.length > MAX_EFFECT_SQL_CHARS || sql.includes('\u0000')) return { ok: false, reason: 'invalid' }
  const length = sql.length
  const verbs: string[] = []
  let verb = ''
  let verbDone = false
  let hasContent = false
  const finish = (): void => {
    if (hasContent) verbs.push(verb)
    verb = ''
    verbDone = false
    hasContent = false
  }
  let index = 0
  while (index < length) {
    const char = sql[index]!
    const next = index + 1 < length ? sql[index + 1] : ''
    if (char === '-' && next === '-') {
      const end = sql.indexOf('\n', index + 2)
      index = end === -1 ? length : end + 1
      verbDone = verbDone || verb !== ''
      continue
    }
    if (char === '/' && next === '*') {
      const end = sql.indexOf('*/', index + 2)
      if (end === -1) return { ok: false, reason: 'unterminated' }
      index = end + 2
      verbDone = verbDone || verb !== ''
      continue
    }
    if (char === "'" || char === '"' || char === '`' || char === '[') {
      const closing = char === '[' ? ']' : char
      let cursor = index + 1
      for (;;) {
        const end = sql.indexOf(closing, cursor)
        if (end === -1) return { ok: false, reason: 'unterminated' }
        if (closing !== ']' && sql[end + 1] === closing) { cursor = end + 2; continue } // удвоен ограждащ знак = екраниран
        index = end + 1
        break
      }
      hasContent = true
      verbDone = true
      continue
    }
    if (char === ';') {
      finish()
      index += 1
      continue
    }
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f' || char === '\v') {
      verbDone = verbDone || verb !== ''
      index += 1
      continue
    }
    hasContent = true
    if (!verbDone && /[A-Za-z_]/.test(char)) verb += char.toLowerCase()
    else verbDone = true
    index += 1
  }
  finish()
  if (verbs.length === 0) return { ok: false, reason: 'empty' }
  if (verbs.length > 1) return { ok: false, reason: 'multiple-statements' }
  return EFFECT_SQL_VERBS.has(verbs[0]!) ? { ok: true } : { ok: false, reason: 'not-data-statement' }
}

/** Минималният интерфейс на връзката — на него отговаря `DatabaseSync`; тестовете подават обвивка за инжектиране на грешки. */
export type DominoStoreStatement = {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}
export type DominoStoreDatabase = {
  exec(sql: string): void
  prepare(sql: string): DominoStoreStatement
  readonly isTransaction: boolean
  close(): void
}

export type DominoMatchStoreOptions = {
  /** Доверен часовник за колоните `created_at` / `updated_at` (по подразбиране Date.now). */
  now?: () => number
  /** Fail-stop при непоправима транзакция (по подразбиране: хвърля и пуска грешката извън стека). Тестовете подават безопасна версия. */
  failStop?: FailStop
  /** Изчакване на връзката за чужд lock, 0 … 50 ms (по подразбиране 0 — без блокиране). */
  busyTimeoutMs?: number
}

export type DominoWriteOptions = {
  /** Най-много толкова ms СИНХРОННО изчакване за чужд lock САМО за този запис (0 … 50; по подразбиране 0). */
  maxWaitMs?: number
}

export type DominoMatchStore = {
  /** Нов мач: snapshot ревизия 1, участници, данни на масата и ефекти — атомарно. */
  createMatch(input: DominoCreateMatchInput, options?: DominoWriteOptions): DominoStoreWriteResult
  /** Приет преход (вкл. край на мача и възстановяване при старт): compare-and-set по ревизията, ревизия +1. */
  saveTransition(input: DominoTransitionInput, options?: DominoWriteOptions): DominoStoreWriteResult
  /** Анулиране на доказано невъзстановим незавършен мач (+ намерение за връщане на входовете в outbox). Не чете игровия snapshot. */
  cancelMatch(input: DominoCancelInput, options?: DominoWriteOptions): DominoCancelResult
  /** Проверка на запазен кандидат след неясен COMMIT (ревизия + контролна сума). */
  resolveUnconfirmed(matchId: string): DominoUnconfirmedResolution
  hasUnconfirmed(matchId: string): boolean
  /** Маркер `stoppedAt` на контролирано спиране — без промяна на ревизията и `savedAt`; контролната сума се обновява атомарно. Идемпотентно. */
  markStopped(entries: readonly DominoMarkStoppedEntry[], stoppedAt: number): DominoMarkStoppedResult
  /** Затваря мач с вече фиксиран краен резултат (резултатът и уреждането се запазват; без анулиране и без връщане на входове). */
  finalizeFixedResult(input: DominoFinalizeInput, options?: DominoWriteOptions): DominoFinalizeResult
  /** Етап 4Ж, D2: идемпотентно освобождаване на осиротели активни участия на приключил/анулиран мач (само `commitment`; не пипа резултата, outbox и финансите). */
  releaseClosedParticipations(matchId: string, options?: DominoWriteOptions): DominoReleaseResult

  loadMatch(matchId: string): DominoLoadResult
  /** Всички незавършени мачове — по мач (повреда на един не пречи на останалите). */
  loadActiveMatches(): DominoLoadActiveResult
  /** Само идентификаторите на незавършените мачове по ред (евтина заявка): възстановяването при старт чете мач по мач с ограничена работа на цикъл (Етап 4Г). */
  listActiveMatchIds(): DominoStoreRead<readonly string[]>
  getTableRecord(matchId: string): DominoStoreRead<DominoTableRecord | null>
  getMatchResult(matchId: string): DominoStoreRead<DominoStoredResult | null>
  listParticipants(matchId: string): DominoStoreRead<readonly DominoStoredParticipant[]>
  /**
   * „Играещи“ / „Приключили“ за лобито: най-новите `limit` мача (играещите — по начало, приключилите — по край, най-новите първи) с участниците по места, в ЕДНА заявка.
   * Само публични данни; не чете и не парсва snapshot; не пише. Анулираните мачове не се връщат.
   */
  listLobbyMatches(query: DominoLobbyMatchQuery, limit: number): DominoStoreRead<readonly DominoLobbyMatchSummary[]>
  /** Активното участие на профила (индексирано търсене) — `unavailable` НЕ е „няма участие“. */
  findActiveMatchForProfile(profileId: string): DominoStoreRead<string | null>
  listActiveCommitments(): DominoStoreRead<ReadonlyMap<string, string>>
  /** Непотвърдените крайни резултати на профила (независимо от браузър, устройство и продължителност на прекъсването). */
  findUnseenResults(profileId: string): DominoStoreRead<readonly DominoUnseenResult[]>
  /** Реално изплатената награда на профила за мача (реда `domino_winner_payout` от финансовия леджър, след комисионата) или `null` (не е победител/безплатен мач/няма финансови редове). Само четене. */
  findPrizeAmount(matchId: string, profileId: string): DominoStoreRead<number | null>
  /** Изрично затваряне на резултата от играча (НЕ зависи от outbox). Идемпотентно. */
  markResultSeen(matchId: string, profileId: string, seenAt: number): DominoStoreActionResult<DominoMarkResultSeen>
  /**
   * Етап 9А: непотвърдените известия за анулиран мач на профила (по ред на анулирането). Записани атомарно с анулирането, не се губят при рестарт; сумата е от ledger-а (`domino_stake_refund`) в момента на четенето.
   */
  findUnseenCancellations(profileId: string): DominoStoreRead<readonly DominoUnseenCancellation[]>
  /** Изрично потвърждение на известието за анулиран мач от играча. Идемпотентно (повторение → 'already-seen'). */
  markCancellationSeen(matchId: string, profileId: string, seenAt: number): DominoStoreActionResult<DominoMarkCancellationSeen>

  listPendingOutbox(limit: number): DominoStoreRead<readonly DominoOutboxEvent[]>
  getOutboxForMatch(matchId: string): DominoStoreRead<readonly DominoOutboxEvent[]>
  /** Техническо потвърждение на outbox (идемпотентно; независимо от `result_seen_at`). */
  markOutboxDelivered(outboxId: number, deliveredAt: number): DominoStoreActionResult<DominoMarkOutboxDelivered>

  /** Само за четене: цялост на базата и инварианти на store-а (тестове, 4Е, диагностика). */
  auditStore(): DominoStoreRead<DominoStoreAudit>
  getStatsForServer(): DominoStoreStats
  close(): void
}

export type DominoStoreActionResult<T> = { status: 'done'; value: T } | DominoStoreFailed

// ── Помощни ─────────────────────────────────────────────────────────────────

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
/** SHA-256 (hex) на текста, както се записва в `snapshot_sha256`. */
export const computeDominoSnapshotSha256 = sha256Hex

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const validId = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= DOMINO_MAX_PLAYER_ID_LENGTH

/** Вътрешен отказ на транзакцията (ROLLBACK, без изключение към викащия). */
class TxRefusal extends Error {
  constructor(readonly failed: DominoStoreFailed) {
    super('domino store refusal')
  }
}

const refusal = (reason: DominoStoreFailureReason, extra: { profileIds?: readonly string[] } = {}): TxRefusal =>
  new TxRefusal({ status: 'failed', reason, outcome: 'not-written', retryable: false, ...(extra.profileIds === undefined ? {} : { profileIds: extra.profileIds }) })

const INFRA_KINDS: ReadonlySet<SqliteErrorKind> = new Set<SqliteErrorKind>(['busy', 'locked', 'full', 'ioerr', 'corrupt'])

/** Класификация на грешка на SQLite → причина; null — не е грешка на SQLite. */
function infraReason(error: unknown): { reason: DominoStoreFailureReason; retryable: boolean } | null {
  const classified = classifySqliteError(error)
  if (classified === null) return null
  switch (classified.kind) {
    case 'busy': return { reason: 'busy', retryable: true }
    case 'locked': return { reason: 'locked', retryable: true }
    case 'full': return { reason: 'disk-full', retryable: true }
    case 'ioerr': return { reason: 'io-error', retryable: true }
    case 'corrupt': return { reason: 'database-corrupt', retryable: false }
    default: return { reason: 'database-error', retryable: false }
  }
}

function failedFromError(error: unknown, outcome: 'not-written' | 'unknown'): DominoStoreFailed {
  const info = infraReason(error)
  return { status: 'failed', reason: info?.reason ?? 'database-error', outcome, retryable: info?.retryable ?? false }
}


// ── Валидация на данните на масата ─────────────────────────────────────────

// Върната стойност на ефект (Етап 4Ж3, N2a): `Promise.prototype.then` на средата, взет при зареждане — обработката на отказа на вградено обещание никога не минава
// през `then` на чужд обект; най-дълга обхождана верига от прототипи (по-дълга е отказана като подозрителна).
const NATIVE_PROMISE_THEN = Promise.prototype.then
const NOOP = (): void => { /* продължението е отказано от манипулатора */ }
const EFFECT_RESULT_MAX_CHAIN = 64

const SETTING_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/
const MAX_SETTINGS = 16
const MAX_SETTINGS_JSON_CHARS = 2048
const MAX_SETTING_STRING = 128
const TURN_SECONDS = new Set([5, 10, 15, 20, 30])

function readTableRecord(input: unknown, state: DominoMatchState): { record: DominoTableRecord; settingsJson: string } {
  if (!isRecord(input)) throw new DominoStoreError('invalid-argument')
  const allowed = ['matchId', 'tableId', 'creatorProfileId', 'entryFee', 'capacity', 'turnSeconds', 'targetScore', 'settings', 'startedAt']
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new DominoStoreError('invalid-argument')
  const { matchId, tableId, creatorProfileId, entryFee, capacity, turnSeconds, targetScore, startedAt } = input
  if (!validId(matchId) || matchId !== state.matchId || !validId(tableId) || !validId(creatorProfileId) || !state.playerOrder.includes(creatorProfileId)) throw new DominoStoreError('invalid-argument')
  if (typeof entryFee !== 'number' || !Number.isSafeInteger(entryFee) || entryFee < 0) throw new DominoStoreError('invalid-argument')
  if (capacity !== state.initialPlayerCount || turnSeconds !== state.config.turnSeconds || !TURN_SECONDS.has(turnSeconds as number)) throw new DominoStoreError('invalid-argument')
  if (typeof targetScore !== 'number' || targetScore !== state.config.targetScore) throw new DominoStoreError('invalid-argument')
  if (typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt < 0) throw new DominoStoreError('invalid-argument')
  const settings: Record<string, DominoTableSettingValue> = {}
  const rawSettings = input.settings === undefined ? {} : input.settings
  if (!isRecord(rawSettings)) throw new DominoStoreError('invalid-argument')
  const keys = Object.keys(rawSettings)
  if (keys.length > MAX_SETTINGS) throw new DominoStoreError('invalid-argument')
  for (const key of keys.sort()) {
    const value = rawSettings[key]
    const valid = value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= MAX_SETTING_STRING)
    if (!SETTING_KEY.test(key) || !valid) throw new DominoStoreError('invalid-argument')
    settings[key] = value as DominoTableSettingValue
  }
  const settingsJson = JSON.stringify(settings)
  if (settingsJson.length > MAX_SETTINGS_JSON_CHARS) throw new DominoStoreError('invalid-argument')
  return {
    record: { matchId, tableId, creatorProfileId, entryFee, capacity: capacity as 2 | 4, turnSeconds: turnSeconds as DominoTableRecord['turnSeconds'], targetScore, settings, startedAt },
    settingsJson,
  }
}

// ── Запазен кандидат след неясен COMMIT ────────────────────────────────────

type PendingWrite =
  | { kind: 'create' | 'transition'; matchId: string; expectedRevision: number; revision: number; sha256: string; text: string; finished: boolean }
  | { kind: 'cancel'; matchId: string }

type StoredSnapshotRow = {
  match_id: string
  format_version: number
  revision: number
  match_status: DominoStoreMatchStatus
  snapshot_json: string
  snapshot_sha256: string
}

const SELECT_SNAPSHOT = 'SELECT match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256 FROM domino_match_snapshots WHERE match_id = ?'

/**
 * Етап 4Ж2, N3: текстът, чиято контролна сума НЕ съвпада, сам заявява познатия формат и поддържаната версия (`format` = 'domino-match', `version` = 1)? Само това
 * доказва, че повредата не е от запис на по-нов код. Нечетим текст, друг формат или по-нова версия НЕ доказват нищо (запис, чиято повреда не е доказана, се пази).
 * Ограничена дължина преди разбора; не хвърля.
 */
function declaresSupportedSnapshotFormat(text: string): boolean {
  if (text.length > DOMINO_SNAPSHOT_MAX_CHARS) return false
  try {
    return checkDominoSnapshotVersion(JSON.parse(text) as unknown).status === 'supported'
  } catch {
    return false
  }
}

// ── Фабрики ─────────────────────────────────────────────────────────────────

/** Отваря собствена връзка към файла на базата (схемата трябва да е приложена — иначе `schema-missing`). */
export async function createDominoMatchStore(databaseFilePath: string, options: DominoMatchStoreOptions = {}): Promise<DominoMatchStore> {
  const { DatabaseSync: Database } = await import('node:sqlite')
  const database: DatabaseSync = new Database(databaseFilePath, { enableForeignKeyConstraints: true })
  try {
    return createDominoMatchStoreForDatabase(database as unknown as DominoStoreDatabase, options)
  } catch (error) {
    database.close()
    throw error
  }
}

/** Вътрешен вход за тестове: готова връзка (или обвивка с инжектирани грешки). Не се реекспортира от index.ts. */
export function createDominoMatchStoreForDatabase(database: DominoStoreDatabase, options: DominoMatchStoreOptions = {}): DominoMatchStore {
  const busyTimeoutMs = options.busyTimeoutMs ?? 0
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > DOMINO_STORE_MAX_WAIT_MS) throw new DominoStoreError('configuration')
  const failStop: FailStop = options.failStop ?? failStopProcess
  const clock = options.now ?? Date.now

  database.exec(`PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = ${busyTimeoutMs};`)
  const present = new Set(
    (database.prepare("SELECT type || ':' || name AS id FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')").all() as Array<{ id: string }>).map((row) => row.id),
  )
  if (DOMINO_STORE_REQUIRED_OBJECTS.some((item) => !present.has(`${item.type}:${item.name}`))) throw new DominoStoreError('schema-missing')
  // Етап 5Ж (R4): колоната-снимка на анонимизацията е част от схемата (стара изолирана база без нея → `schema-missing`; в production Домино още няма схема).
  if (database.prepare("SELECT 1 AS x FROM pragma_table_info('domino_match_players') WHERE name = 'deleted_profile_id_snapshot'").get() === undefined) throw new DominoStoreError('schema-missing')

  let closed = false
  let inside = false
  /** След нарушена транзакция (Етап 4Ж, D4) store-ът не приема нови записи: състоянието на базата се установява при рестарт. */
  let violated = false
  const pending = new Map<string, PendingWrite>()
  const stats: DominoStoreStats = {
    writes: 0, committed: 0, failed: 0, unknownCommits: 0, verifiedWritten: 0, verifiedNotWritten: 0, verifiedUnknown: 0,
    serializeMs: 0, sqliteMs: 0, maxSqliteMs: 0, lastBytes: 0, pending: 0,
  }
  const cache = new Map<string, DominoStoreStatement>()
  const statement = (sql: string): DominoStoreStatement => {
    let prepared = cache.get(sql)
    if (prepared === undefined) {
      prepared = database.prepare(sql)
      cache.set(sql, prepared)
    }
    return prepared
  }
  const row = <T>(sql: string, ...params: unknown[]): T | undefined => statement(sql).get(...params) as T | undefined
  const rows = <T>(sql: string, ...params: unknown[]): T[] => statement(sql).all(...params) as T[]
  const run = (sql: string, ...params: unknown[]): number => Number(statement(sql).run(...params).changes)

  const assertOpen = (): void => {
    if (closed) throw new DominoStoreError('store-closed')
  }

  // ── Изпълнител на транзакции ──────────────────────────────────────────────

  type Exec<T> =
    | { status: 'committed'; value: T }
    | { status: 'refused'; failed: DominoStoreFailed }
    | { status: 'failed'; failed: DominoStoreFailed }
    | { status: 'unknown'; error: unknown }
    | { status: 'violation'; context: string }
  type ExecResult<T> = Exclude<Exec<T>, { status: 'violation' }>

  /**
   * `intact` (Етап 4Ж2, N2): проверка ВЪТРЕ в още отворената транзакция непосредствено преди COMMIT, че записът на store-а е още там (кандидат с очакваната ревизия и
   * контролна сума). Ефект, който е подменил транзакцията (ROLLBACK + BEGIN през суровата връзка), оставя `isTransaction` истина, но записът е изчезнал — такъв
   * COMMIT би върнал невярно „записано“. Проверката не пише; нарушението се връща като `violation` (транзакцията се връща назад, трайното състояние се проверява).
   */
  function executeUnscoped<T>(context: string, body: () => T, intact: (() => boolean) | null): Exec<T> {
    try {
      database.exec('BEGIN IMMEDIATE;')
    } catch (error) {
      rollbackAfterFailure(database, context, failStop) // няма отворена транзакция → без ефект
      if (infraReason(error) === null) throw error
      return { status: 'failed', failed: failedFromError(error, 'not-written') }
    }
    let value: T
    try {
      value = body()
    } catch (error) {
      rollbackAfterFailure(database, context, failStop)
      if (error instanceof TxViolation) return { status: 'violation', context }
      if (error instanceof TxRefusal) return { status: 'refused', failed: error.failed }
      if (infraReason(error) === null) throw error // дефект на кода: не се маскира като отказ
      return { status: 'failed', failed: failedFromError(error, 'not-written') }
    }
    // Преди COMMIT транзакцията ТРЯБВА още да е отворена (Етап 4Ж, D4): иначе COMMIT би хвърлил „няма активна транзакция“, а викащият би взел това за „не е записано“.
    if (!database.isTransaction) return { status: 'violation', context }
    if (intact !== null) {
      let present: boolean
      try {
        present = intact()
      } catch (error) {
        rollbackAfterFailure(database, context, failStop)
        if (infraReason(error) === null) throw error
        return { status: 'failed', failed: failedFromError(error, 'not-written') }
      }
      if (!present) {
        rollbackAfterFailure(database, context, failStop) // отворената (подменена) транзакция се връща назад; нищо не се претендира преди проверката на трайното състояние
        return { status: 'violation', context }
      }
    }
    const commit = commitTransaction(database, context, failStop)
    if (commit.status === 'committed') return { status: 'committed', value }
    if (commit.status === 'not_committed') return { status: 'failed', failed: failedFromError(commit.error, 'not-written') }
    return { status: 'unknown', error: commit.error }
  }

  function execute<T>(
    context: string, options: DominoWriteOptions | undefined, body: () => T, candidate: PendingWrite | null = null,
    intact: (() => boolean) | null = candidate === null ? null : () => candidateIntact(candidate),
  ): ExecResult<T> {
    assertOpen()
    if (violated) throw new DominoStoreError('transaction-violation')
    if (inside) throw new DominoStoreError('reentrant-call')
    const waitMs = options?.maxWaitMs ?? 0
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > DOMINO_STORE_MAX_WAIT_MS) throw new DominoStoreError('invalid-argument')
    inside = true
    const started = performance.now()
    let result: Exec<T>
    try {
      result = waitMs > 0 ? withBusyTimeout(database, waitMs, busyTimeoutMs, context, failStop, () => executeUnscoped(context, body, intact)) : executeUnscoped(context, body, intact)
    } finally {
      inside = false
      const elapsed = performance.now() - started
      stats.sqliteMs += elapsed
      stats.maxSqliteMs = Math.max(stats.maxSqliteMs, elapsed)
    }
    if (result.status === 'violation') return violation(result.context, candidate)
    return result
  }

  /**
   * Нарушена транзакция (D4): никога „не е записано“. Трайното състояние се проверява (за кандидат — ревизия + контролна сума, както след неясен COMMIT;
   * кандидатът остава в store-а, докато проверката не е категорична), store-ът спира да приема записи и се изпълнява fail-stop (по подразбиране — спира процеса;
   * при рестарт възстановяването чете трайното състояние от базата). Не връща.
   */
  function violation(context: string, candidate: PendingWrite | null): never {
    violated = true
    stats.failed += 1
    let durable: 'written' | 'not-written' | 'unknown' = 'unknown'
    if (candidate !== null) {
      pending.set(candidate.matchId, candidate)
      durable = verifyPending(candidate)
      if (durable !== 'unknown') pending.delete(candidate.matchId)
    }
    const error = new DominoStoreTransactionViolation(context, durable)
    failStop(error)
    throw error
  }

  // Достъп на ефектите до текущата транзакция.
  // Само един оператор за данни (SELECT/INSERT/UPDATE/DELETE/REPLACE/WITH) — коментари, съставни команди и управление на транзакцията са отказани (Етап 4Ж, D4).
  const assertEffectSql = (sql: string): void => {
    if (!inspectDominoEffectSql(sql).ok) throw new Error('an effect may run only one data statement; transaction control is owned by the domino store')
  }
  /**
   * Манипулатор на ЕДИН ефект (Етап 4Ж2, N2): валиден само докато ефектът действително се изпълнява. Запазен и ползван по-късно (след края на ефекта, след COMMIT,
   * в следващ запис или след `await`) хвърля, вместо да пише извън управляваната транзакция.
   */
  function createEffectHandle(): { handle: DominoStoreTransaction; close(): void } {
    let open = true
    const guard = (): void => {
      if (!open) throw new Error('the transaction handle of an effect is valid only while that effect runs')
    }
    const handle: DominoStoreTransaction = Object.freeze({
      run: (sql: string, ...params: DominoStoreSqlParam[]) => {
        guard()
        assertEffectSql(sql)
        const result = database.prepare(sql).run(...params)
        return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) }
      },
      get: (sql: string, ...params: DominoStoreSqlParam[]) => {
        guard()
        assertEffectSql(sql)
        return database.prepare(sql).get(...params) as DominoStoreRow | undefined
      },
      all: (sql: string, ...params: DominoStoreSqlParam[]) => {
        guard()
        assertEffectSql(sql)
        return database.prepare(sql).all(...params) as DominoStoreRow[]
      },
    })
    return { handle, close: () => { open = false } }
  }

  /**
   * Асинхронен ефект: върната стойност, която е (или може да бъде) обещание или `thenable` — продължението му би писало след края на транзакцията.
   *
   * Етап 4Ж3, N2a (уточнение 24.12.2026): инспекцията НИКОГА не изпълнява чужд код. Не се вика чужд `then`, не се чете геттер `then`, не се задействат капани на `Proxy`,
   * не се вика чужд конструктор (species). Решава се само по вътрешни слотове и описатели на свойствата (`util.types`, `Object.getOwnPropertyDescriptor`,
   * `Object.getPrototypeOf` върху обекти, които не са `Proxy`):
   *   - примитив, `null` → синхронен;
   *   - `Proxy` (и отменен) → отказан: не може да бъде доказан безопасен без капан;
   *   - собствено `then` като данни: функция → отказан, друго → синхронен; като аксесор с геттер → отказан (геттерът не се вика); аксесор само със сетер → синхронен;
   *   - търсене по веригата на прототипите със същите правила; прекалено дълга верига → отказан.
   * Единствено ВГРАДЕНО (native) обещание без собствени свойства и с прототип точно `Promise.prototype` получава обработка на отказа (`Promise.prototype.then`
   * на средата, не `then` на обекта) — за да не излезе необработен отказ от обикновена `async` функция. Екзотично вградено обещание (подклас, собствени свойства) се
   * отказва без да бъде докосвано: ефектите са синхронни (договорът на `DominoStoreEffect`), а техният отказ не се обработва от store-а.
   */
  function isAsynchronousEffectResult(value: unknown): boolean {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false
    if (utilTypes.isProxy(value)) return true
    if (utilTypes.isPromise(value)) {
      if (Object.getPrototypeOf(value) === Promise.prototype && Reflect.ownKeys(value).length === 0) {
        try { NATIVE_PROMISE_THEN.call(value, undefined, NOOP) } catch { /* вграденото обещание не може да хвърли тук */ }
      }
      return true
    }
    let current: object | null = value
    for (let depth = 0; current !== null; depth += 1) {
      if (depth >= EFFECT_RESULT_MAX_CHAIN || utilTypes.isProxy(current)) return true
      const descriptor = Object.getOwnPropertyDescriptor(current, 'then')
      if (descriptor !== undefined) return 'value' in descriptor ? typeof descriptor.value === 'function' : descriptor.get !== undefined
      current = Object.getPrototypeOf(current) as object | null
    }
    return false
  }

  /**
   * Преграда около ефектите: SAVEPOINT в управляваната транзакция. Ефект, който я е приключил и открил наново (COMMIT + BEGIN, ROLLBACK + BEGIN през суровата връзка),
   * е унищожил и преградата — `isTransaction` е пак истина, но RELEASE вече не може да я намери. Освобождаването не е разрушително (за разлика от ROLLBACK TO).
   */
  const EFFECT_FENCE = 'domino_effects_fence'
  function fenceHolds(reopen: boolean): boolean {
    try {
      database.exec(`RELEASE ${EFFECT_FENCE};`)
      if (reopen) database.exec(`SAVEPOINT ${EFFECT_FENCE};`)
      return true
    } catch {
      return false
    }
  }

  function runEffects(effects: readonly DominoStoreEffect[] | undefined, context: DominoStoreEffectContext): void {
    if (effects === undefined || effects.length === 0) return
    database.exec(`SAVEPOINT ${EFFECT_FENCE};`)
    for (let index = 0; index < effects.length; index += 1) {
      const effect = effects[index]!
      const scoped = createEffectHandle()
      let returned: unknown
      try {
        returned = effect(scoped.handle, context)
      } catch (error) {
        scoped.close()
        // Ефект, който е приключил или подменил транзакцията и после е хвърлил, НЕ е „отказан ефект с пълно връщане“: състоянието е неясно (D4, N2).
        if (!database.isTransaction || !fenceHolds(false)) throw new TxViolation('effect')
        const classified = classifySqliteError(error)
        if (classified !== null && INFRA_KINDS.has(classified.kind)) throw error
        throw refusal('effect-failed')
      }
      scoped.close()
      // N2a: инспекцията на върнатата стойност не изпълнява чужд код (виж isAsynchronousEffectResult); `then` на чужд обект никога не се вика.
      const asynchronous = isAsynchronousEffectResult(returned)
      if (!database.isTransaction || !fenceHolds(index + 1 < effects.length)) throw new TxViolation('effect')
      // Асинхронен ефект е отказан (пълно връщане): синхронната му част е във валидна транзакция, а продължението му няма как да е в нея.
      if (asynchronous) throw refusal('effect-failed')
    }
  }

  /**
   * Записът на store-а още е в текущата (отворена) транзакция: кандидатът с очакваната ревизия и контролна сума (или анулирането със събитието си). Четене без запис;
   * НЕ гълта грешки (грешка на четене се класифицира от викащия като инфраструктурна).
   */
  function candidateIntact(candidate: PendingWrite): boolean {
    if (candidate.kind === 'cancel') {
      const current = row<{ match_status: string }>('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', candidate.matchId)
      return current?.match_status === 'cancelled' && row('SELECT 1 AS x FROM domino_outbox WHERE idempotency_key = ?', `domino:match-cancelled:${candidate.matchId}`) !== undefined
    }
    // Без текста на snapshot-а (само ревизия, статус и контролна сума): евтина индексирана проверка, различна от пълното четене на проверката след неясен COMMIT.
    const current = row<{ revision: number; match_status: string; snapshot_sha256: string }>('SELECT revision, match_status, snapshot_sha256 FROM domino_match_snapshots WHERE match_id = ?', candidate.matchId)
    if (current === undefined || current.revision !== candidate.revision || current.snapshot_sha256 !== candidate.sha256) return false
    if (candidate.finished && (current.match_status !== 'finished' || row('SELECT 1 AS x FROM domino_match_results WHERE match_id = ?', candidate.matchId) === undefined)) return false
    return true
  }

  // ── Кандидати ─────────────────────────────────────────────────────────────

  function prepareCandidate(input: DominoSnapshotInput): { text: string; sha256: string } {
    const started = performance.now()
    let text: string
    try {
      text = serializeDominoMatchSnapshot(input)
    } catch (error) {
      if (error instanceof DominoSnapshotError) throw new DominoStoreError('invalid-candidate')
      throw error
    }
    const sha256 = sha256Hex(text)
    stats.serializeMs += performance.now() - started
    stats.lastBytes = Buffer.byteLength(text, 'utf8')
    return { text, sha256 }
  }

  const playersOf = (state: DominoMatchState): Array<{ profileId: string; seat: number; status: string }> =>
    state.playerOrder.map((profileId, seat) => ({ profileId, seat, status: state.statuses[profileId]! }))

  function finishedPayload(state: DominoMatchState, revision: number): string {
    const result = state.result!
    return JSON.stringify({
      v: 1, event: 'match-finished', matchId: state.matchId, revision, finishedAt: state.updatedAt,
      winnerId: result.winnerId, reason: result.reason, winnerControlledByBot: result.winnerControlledByBot, initialPlayerCount: state.initialPlayerCount,
      participants: state.playerOrder.map((profileId, seat) => ({ profileId, seat, status: state.statuses[profileId], score: state.scores[profileId] })),
    })
  }

  /** Съхранява резултата на приключилия мач, участниците и outbox (всичко в текущата транзакция). */
  function recordFinish(state: DominoMatchState, revision: number, at: number): void {
    const result = state.result!
    run(
      `INSERT INTO domino_match_results (match_id, winner_profile_id, reason, winner_controlled_by_bot, initial_player_count, final_revision, finished_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      state.matchId, result.winnerId, result.reason, result.winnerControlledByBot ? 1 : 0, state.initialPlayerCount, revision, state.updatedAt,
    )
    for (const player of playersOf(state)) {
      run(
        'UPDATE domino_match_players SET status = ?, commitment = 0, final_score = ?, result_due = ? WHERE match_id = ? AND profile_id = ?',
        player.status, state.scores[player.profileId]!, player.status === 'active' ? 1 : 0, state.matchId, player.profileId,
      )
    }
    run(
      `INSERT INTO domino_outbox (match_id, event_type, idempotency_key, payload_json, created_at_ms) VALUES (?, 'match-finished', ?, ?, ?)`,
      state.matchId, `domino:match-finished:${state.matchId}`, finishedPayload(state, revision), at,
    )
  }

  function committed(matchId: string, revision: number, sha256: string, verifiedAfterUnknown: boolean): DominoStoreCommitted {
    stats.committed += 1
    return { status: 'committed', matchId, revision, sha256, verifiedAfterUnknown }
  }

  function failedResult(failed: DominoStoreFailed): DominoStoreFailed {
    stats.failed += 1
    return failed
  }

  // ── Проверка след неясен COMMIT ───────────────────────────────────────────

  function verifyPending(entry: PendingWrite): 'written' | 'not-written' | 'unknown' {
    try {
      if (entry.kind === 'cancel') {
        const current = row<{ match_status: string }>('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', entry.matchId)
        if (current === undefined) return 'unknown'
        if (current.match_status === 'in-progress') return 'not-written'
        if (current.match_status !== 'cancelled') return 'unknown'
        return row('SELECT 1 AS x FROM domino_outbox WHERE idempotency_key = ?', `domino:match-cancelled:${entry.matchId}`) === undefined ? 'unknown' : 'written'
      }
      const current = row<StoredSnapshotRow>(SELECT_SNAPSHOT, entry.matchId)
      if (current === undefined) return entry.kind === 'create' ? 'not-written' : 'unknown'
      const intact = sha256Hex(current.snapshot_json) === current.snapshot_sha256
      if (!intact) return 'unknown'
      if (current.revision === entry.revision && current.snapshot_sha256 === entry.sha256) {
        if (entry.finished && (current.match_status !== 'finished' || row('SELECT 1 AS x FROM domino_match_results WHERE match_id = ?', entry.matchId) === undefined)) return 'unknown'
        return 'written'
      }
      if (entry.kind === 'transition' && current.revision === entry.expectedRevision && current.match_status === 'in-progress') return 'not-written'
      return 'unknown'
    } catch {
      return 'unknown'
    }
  }

  function settleUnknown(entry: PendingWrite, error: unknown): { verdict: 'written' | 'not-written' | 'unknown'; failed: DominoStoreFailed } {
    pending.set(entry.matchId, entry)
    stats.unknownCommits += 1
    const verdict = verifyPending(entry)
    if (verdict === 'written') {
      pending.delete(entry.matchId)
      stats.verifiedWritten += 1
    } else if (verdict === 'not-written') {
      pending.delete(entry.matchId)
      stats.verifiedNotWritten += 1
    } else stats.verifiedUnknown += 1
    return { verdict, failed: failedFromError(error, verdict === 'not-written' ? 'not-written' : 'unknown') }
  }

  // ── Запис ─────────────────────────────────────────────────────────────────

  function createMatch(input: DominoCreateMatchInput, options?: DominoWriteOptions): DominoStoreWriteResult {
    assertOpen()
    if (!isRecord(input) || !isRecord(input.snapshot)) throw new DominoStoreError('invalid-argument')
    const state = input.snapshot.state
    if (input.snapshot.revision !== 1 || !isRecord(state) || state.phase === 'finished' || typeof state.matchId !== 'string') throw new DominoStoreError('invalid-argument')
    const table = readTableRecord(input.table, state)
    const { text, sha256 } = prepareCandidate(input.snapshot)
    stats.writes += 1
    const matchId = state.matchId
    if (pending.has(matchId)) return failedResult({ status: 'failed', reason: 'unconfirmed-pending', outcome: 'not-written', retryable: true })
    const at = clock()
    const players = playersOf(state)
    const context: DominoStoreEffectContext = { kind: 'create', matchId, revision: 1, participants: state.playerOrder, result: null, at: state.updatedAt }
    const candidate: PendingWrite = { kind: 'create', matchId, expectedRevision: 0, revision: 1, sha256, text, finished: false }
    const exec = execute('domino.create', options, () => {
      if (row('SELECT 1 AS x FROM domino_match_snapshots WHERE match_id = ?', matchId) !== undefined) throw refusal('match-exists')
      if (row('SELECT 1 AS x FROM domino_match_tables WHERE table_id = ?', table.record.tableId) !== undefined) throw refusal('table-already-started')
      // Активно участие в друг мач блокира старта. Осиротяло участие на ПРИКЛЮЧИЛ или АНУЛИРАН мач (терминалният статус е непроменяем — тригер) не е активно:
      // освобождава се в същата транзакция (идемпотентно; не пипа резултата, outbox и финансите) — Етап 4Ж, D2.
      const conflicts: string[] = []
      for (const player of players) {
        const held = rows<{ match_id: string; match_status: string }>(
          'SELECT p.match_id AS match_id, s.match_status AS match_status FROM domino_match_players p JOIN domino_match_snapshots s ON s.match_id = p.match_id WHERE p.profile_id = ? AND p.commitment = 1',
          player.profileId,
        )
        for (const item of held) {
          if (item.match_status === 'in-progress') conflicts.push(player.profileId)
          else run('UPDATE domino_match_players SET commitment = 0 WHERE match_id = ? AND profile_id = ? AND commitment = 1', item.match_id, player.profileId)
        }
      }
      if (conflicts.length > 0) throw refusal('participant-active-elsewhere', { profileIds: [...new Set(conflicts)] })
      run(
        `INSERT INTO domino_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, created_at_ms, updated_at_ms)
         VALUES (?, ?, 1, 'in-progress', ?, ?, ?, ?)`,
        matchId, DOMINO_SNAPSHOT_VERSION, text, sha256, at, at,
      )
      run(
        `INSERT INTO domino_match_tables (match_id, table_id, creator_profile_id, entry_fee, capacity, turn_seconds, target_score, settings_json, started_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        matchId, table.record.tableId, table.record.creatorProfileId, table.record.entryFee, table.record.capacity, table.record.turnSeconds, table.record.targetScore,
        table.settingsJson, table.record.startedAt,
      )
      for (const player of players) {
        run(
          'INSERT INTO domino_match_players (match_id, profile_id, seat, status, commitment) VALUES (?, ?, ?, ?, ?)',
          matchId, player.profileId, player.seat, player.status, player.status === 'active' ? 1 : 0,
        )
      }
      runEffects(input.effects, context)
    }, candidate)
    switch (exec.status) {
      case 'committed': return committed(matchId, 1, sha256, false)
      case 'refused':
      case 'failed': return failedResult(exec.failed)
      case 'unknown': {
        const settled = settleUnknown(candidate, exec.error)
        return settled.verdict === 'written' ? committed(matchId, 1, sha256, true) : failedResult(settled.failed)
      }
    }
  }

  function saveTransition(input: DominoTransitionInput, options?: DominoWriteOptions): DominoStoreWriteResult {
    assertOpen()
    if (!isRecord(input) || !isRecord(input.snapshot)) throw new DominoStoreError('invalid-argument')
    const state = input.snapshot.state
    const { expectedRevision } = input
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || input.snapshot.revision !== expectedRevision + 1 || !isRecord(state) || typeof state.matchId !== 'string') {
      throw new DominoStoreError('invalid-argument')
    }
    const { text, sha256 } = prepareCandidate(input.snapshot)
    stats.writes += 1
    const matchId = state.matchId
    const revision = expectedRevision + 1
    if (pending.has(matchId)) return failedResult({ status: 'failed', reason: 'unconfirmed-pending', outcome: 'not-written', retryable: true })
    const at = clock()
    const finished = state.phase === 'finished'
    const players = playersOf(state)
    const context: DominoStoreEffectContext = {
      kind: finished ? 'finish' : 'transition', matchId, revision, participants: state.playerOrder, result: finished ? state.result : null, at: state.updatedAt,
    }
    const candidate: PendingWrite = { kind: 'transition', matchId, expectedRevision, revision, sha256, text, finished }
    const exec = execute('domino.transition', options, () => {
      const current = row<{ revision: number; match_status: DominoStoreMatchStatus }>('SELECT revision, match_status FROM domino_match_snapshots WHERE match_id = ?', matchId)
      if (current === undefined) throw refusal('match-not-found')
      if (current.match_status !== 'in-progress') throw refusal('match-closed')
      if (current.revision !== expectedRevision) throw refusal('revision-conflict')
      const stored = rows<{ profile_id: string; status: string; commitment: number }>('SELECT profile_id, status, commitment FROM domino_match_players WHERE match_id = ?', matchId)
      const byId = new Map(stored.map((item) => [item.profile_id, item]))
      if (stored.length !== players.length || players.some((player) => !byId.has(player.profileId))) throw refusal('participants-mismatch')
      const changes = run(
        `UPDATE domino_match_snapshots SET format_version = ?, revision = ?, match_status = ?, snapshot_json = ?, snapshot_sha256 = ?, updated_at_ms = ?, finished_at_ms = ?
         WHERE match_id = ? AND revision = ? AND match_status = 'in-progress'`,
        DOMINO_SNAPSHOT_VERSION, revision, finished ? 'finished' : 'in-progress', text, sha256, at, finished ? state.updatedAt : null, matchId, expectedRevision,
      )
      if (changes !== 1) throw refusal('revision-conflict')
      if (finished) recordFinish(state, revision, at)
      else {
        for (const player of players) {
          const commitment = player.status === 'active' ? 1 : 0
          const previous = byId.get(player.profileId)!
          if (previous.status !== player.status || previous.commitment !== commitment) {
            run('UPDATE domino_match_players SET status = ?, commitment = ? WHERE match_id = ? AND profile_id = ?', player.status, commitment, matchId, player.profileId)
          }
        }
      }
      runEffects(input.effects, context)
    }, candidate)
    switch (exec.status) {
      case 'committed': return committed(matchId, revision, sha256, false)
      case 'refused':
      case 'failed': return failedResult(exec.failed)
      case 'unknown': {
        const settled = settleUnknown(candidate, exec.error)
        return settled.verdict === 'written' ? committed(matchId, revision, sha256, true) : failedResult(settled.failed)
      }
    }
  }

  function cancelMatch(input: DominoCancelInput, options?: DominoWriteOptions): DominoCancelResult {
    assertOpen()
    if (!isRecord(input) || !validId(input.matchId) || input.reason !== 'unrecoverable' || typeof input.at !== 'number' || !Number.isSafeInteger(input.at) || input.at < 0) throw new DominoStoreError('invalid-argument')
    if (input.detail !== undefined && (typeof input.detail !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(input.detail))) throw new DominoStoreError('invalid-argument')
    const override = input.participants
    if (override !== undefined) {
      const valid = Array.isArray(override) && override.length >= 2 && override.length <= 4 && override.every((item) => isRecord(item) && validId(item.profileId) && Number.isSafeInteger(item.seat) && (item.seat as number) >= 0 && typeof item.status === 'string' && /^[a-z][a-z-]{0,31}$/.test(item.status))
      if (!valid || new Set(override.map((item) => item.profileId)).size !== override.length) throw new DominoStoreError('invalid-argument')
    }
    const { matchId, at } = input
    stats.writes += 1
    if (pending.has(matchId)) return failedResult({ status: 'failed', reason: 'unconfirmed-pending', outcome: 'not-written', retryable: true })
    const clockAt = clock()
    let alreadyCancelled = false
    const cancelCandidate: PendingWrite = { kind: 'cancel', matchId }
    const exec = execute('domino.cancel', options, () => {
      const current = row<StoredSnapshotRow>(SELECT_SNAPSHOT, matchId)
      if (current === undefined) throw refusal('match-not-found')
      if (current.match_status === 'finished') throw refusal('result-fixed')
      if (current.match_status === 'cancelled') {
        alreadyCancelled = true
        return { participants: [] as string[], outboxId: 0 }
      }
      // Вече фиксиран краен резултат никога не става анулиран мач — независимо от четимостта на snapshot-а.
      if (row('SELECT 1 AS x FROM domino_match_results WHERE match_id = ?', matchId) !== undefined) throw refusal('result-fixed')
      const readable = parseDominoMatchSnapshot(current.snapshot_json, { matchId, revision: current.revision })
      if (readable.status === 'valid' && readable.snapshot.state.phase === 'finished') throw refusal('result-fixed')
      const participants = override !== undefined
        ? override.map((item) => ({ profile_id: item.profileId, seat: item.seat, status: item.status }))
        : rows<{ profile_id: string; seat: number; status: string }>('SELECT profile_id, seat, status FROM domino_match_players WHERE match_id = ? ORDER BY seat', matchId)
      const initial = row<{ capacity: number }>('SELECT capacity FROM domino_match_tables WHERE match_id = ?', matchId)
      if (participants.length === 0) throw refusal('participants-mismatch')
      const changes = run("UPDATE domino_match_snapshots SET match_status = 'cancelled', cancelled_at_ms = ?, updated_at_ms = ? WHERE match_id = ? AND match_status = 'in-progress'", at, clockAt, matchId)
      if (changes !== 1) throw refusal('revision-conflict')
      // Етап 9А: известието за анулиране (`cancel_due`) се записва в СЪЩАТА транзакция — по участник, без значение дали още е на линия.
      run('UPDATE domino_match_players SET commitment = 0, result_due = 0, cancel_due = 1 WHERE match_id = ?', matchId)
      const payload = JSON.stringify({
        v: 1, event: 'match-cancelled', matchId, reason: input.reason, ...(input.detail === undefined ? {} : { detail: input.detail }), cancelledAt: at,
        initialPlayerCount: initial?.capacity ?? participants.length,
        participants: participants.map((item) => ({ profileId: item.profile_id, seat: item.seat, status: item.status })),
      })
      const outboxId = Number(statement(`INSERT INTO domino_outbox (match_id, event_type, idempotency_key, payload_json, created_at_ms) VALUES (?, 'match-cancelled', ?, ?, ?)`)
        .run(matchId, `domino:match-cancelled:${matchId}`, payload, clockAt).lastInsertRowid)
      const ids = participants.map((item) => item.profile_id)
      runEffects(input.effects, { kind: 'cancel', matchId, revision: current.revision, participants: ids, result: null, at })
      return { participants: ids, outboxId }
    }, cancelCandidate, () => alreadyCancelled || candidateIntact(cancelCandidate)) // вече анулиран мач не е пипан в тази транзакция
    switch (exec.status) {
      case 'committed':
        if (alreadyCancelled) return { status: 'already-cancelled', matchId }
        stats.committed += 1
        return { status: 'cancelled', matchId, participants: exec.value.participants, outboxId: exec.value.outboxId, verifiedAfterUnknown: false }
      case 'refused':
      case 'failed': return failedResult(exec.failed)
      case 'unknown': {
        const settled = settleUnknown(cancelCandidate, exec.error)
        if (settled.verdict !== 'written') return failedResult(settled.failed)
        stats.committed += 1
        const written = rows<{ profile_id: string }>('SELECT profile_id FROM domino_match_players WHERE match_id = ? ORDER BY seat', matchId).map((item) => item.profile_id)
        const event = row<{ outbox_id: number }>('SELECT outbox_id FROM domino_outbox WHERE idempotency_key = ?', `domino:match-cancelled:${matchId}`)
        return { status: 'cancelled', matchId, participants: written, outboxId: Number(event?.outbox_id ?? 0), verifiedAfterUnknown: true }
      }
    }
  }

  /**
   * Затваряне на мач с вече фиксиран краен резултат (Етап 4Г, корекция). Идемпотентно (повторението дава `already-finished`) — затова при неясен COMMIT
   * не се пази кандидат: проверката е по състоянието на реда. Резултатът, outbox и уреждането НИКОГА не се премахват; входове не се връщат.
   */
  function finalizeFixedResult(input: DominoFinalizeInput, options?: DominoWriteOptions): DominoFinalizeResult {
    assertOpen()
    if (!isRecord(input) || !validId(input.matchId) || typeof input.at !== 'number' || !Number.isSafeInteger(input.at) || input.at < 0) throw new DominoStoreError('invalid-argument')
    const { matchId, at } = input
    stats.writes += 1
    if (pending.has(matchId)) return failedResult({ status: 'failed', reason: 'unconfirmed-pending', outcome: 'not-written', retryable: true })
    const clockAt = clock()
    let source: 'result-row' | 'snapshot' = 'result-row'
    let already = false
    const exec = execute('domino.finalizeFixedResult', options, () => {
      const current = row<StoredSnapshotRow>(SELECT_SNAPSHOT, matchId)
      if (current === undefined) throw refusal('match-not-found')
      if (current.match_status === 'cancelled') throw refusal('match-closed')
      if (current.match_status === 'finished') {
        already = true
        return
      }
      const fixed = row<Record<string, unknown>>(`SELECT ${RESULT_COLUMNS} FROM domino_match_results WHERE match_id = ?`, matchId)
      if (fixed !== undefined) {
        // А) Редът за резултат вече е фиксиран (неизменим): само статусът и участията се довършват; събитието за уреждане се запазва (или се записва, ако липсва).
        source = 'result-row'
        const changes = run("UPDATE domino_match_snapshots SET match_status = 'finished', finished_at_ms = COALESCE(finished_at_ms, ?), updated_at_ms = ? WHERE match_id = ? AND match_status = 'in-progress'", Number(fixed.finished_at_ms), clockAt, matchId)
        if (changes !== 1) throw refusal('revision-conflict')
        run('UPDATE domino_match_players SET commitment = 0 WHERE match_id = ?', matchId)
        if (row('SELECT 1 AS x FROM domino_outbox WHERE idempotency_key = ?', `domino:match-finished:${matchId}`) === undefined) {
          const players = rows<Record<string, unknown>>(`SELECT ${PLAYER_COLUMNS} FROM domino_match_players WHERE match_id = ? ORDER BY seat`, matchId)
          const payload = JSON.stringify({
            v: 1, event: 'match-finished', matchId, revision: Number(fixed.final_revision), finishedAt: Number(fixed.finished_at_ms), winnerId: String(fixed.winner_profile_id), reason: fixed.reason,
            winnerControlledByBot: Number(fixed.winner_controlled_by_bot) === 1, initialPlayerCount: Number(fixed.initial_player_count),
            participants: players.map((item) => ({ profileId: String(item.profile_id), seat: Number(item.seat), status: item.status, score: item.final_score === null ? null : Number(item.final_score) })),
          })
          run("INSERT INTO domino_outbox (match_id, event_type, idempotency_key, payload_json, created_at_ms) VALUES (?, 'match-finished', ?, ?, ?)", matchId, `domino:match-finished:${matchId}`, payload, at)
        }
        return
      }
      // Б) Няма ред за резултат, но читавият snapshot е приключен: довършване на приключването със същия път като при обикновен край (резултат, участници, outbox, ефекти).
      source = 'snapshot'
      const parsed = sha256Hex(current.snapshot_json) === current.snapshot_sha256 ? parseDominoMatchSnapshot(current.snapshot_json, { matchId, revision: current.revision }) : null
      if (parsed === null || parsed.status !== 'valid' || parsed.snapshot.state.phase !== 'finished' || parsed.snapshot.state.result === null) throw refusal('no-fixed-result')
      const state = parsed.snapshot.state
      const stored = rows<{ profile_id: string }>('SELECT profile_id FROM domino_match_players WHERE match_id = ?', matchId)
      const players = playersOf(state)
      if (stored.length !== players.length || players.some((player) => !stored.some((item) => item.profile_id === player.profileId))) throw refusal('participants-mismatch')
      const changes = run("UPDATE domino_match_snapshots SET match_status = 'finished', finished_at_ms = ?, updated_at_ms = ? WHERE match_id = ? AND match_status = 'in-progress'", state.updatedAt, clockAt, matchId)
      if (changes !== 1) throw refusal('revision-conflict')
      recordFinish(state, current.revision, at)
      runEffects(input.effects, { kind: 'finish', matchId, revision: current.revision, participants: state.playerOrder, result: state.result, at: state.updatedAt })
    }, null, () => {
      // Етап 4Ж2, N2: преди COMMIT приключването още е в транзакцията (вече приключен мач не е пипан).
      if (already) return true
      return row<{ match_status: string }>('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', matchId)?.match_status === 'finished'
        && row('SELECT 1 AS x FROM domino_match_results WHERE match_id = ?', matchId) !== undefined
    })
    switch (exec.status) {
      case 'committed':
        stats.committed += 1
        return already ? { status: 'already-finished', matchId } : { status: 'finalized', matchId, source, verifiedAfterUnknown: false }
      case 'refused':
      case 'failed': return failedResult(exec.failed)
      case 'unknown': {
        // Идемпотентна операция: проверка по състоянието на реда (приключен със запис за резултат) — иначе повторение.
        stats.unknownCommits += 1
        try {
          const current = row<{ match_status: string }>('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', matchId)
          if (current?.match_status === 'finished' && row('SELECT 1 AS x FROM domino_match_results WHERE match_id = ?', matchId) !== undefined) {
            stats.verifiedWritten += 1
            stats.committed += 1
            return { status: 'finalized', matchId, source, verifiedAfterUnknown: true }
          }
          if (current?.match_status === 'in-progress') {
            stats.verifiedNotWritten += 1
            return failedResult(failedFromError(exec.error, 'not-written'))
          }
        } catch { /* непроверимо */ }
        stats.verifiedUnknown += 1
        return failedResult(failedFromError(exec.error, 'unknown'))
      }
    }
  }

  /**
   * Етап 4Ж, D2: освобождава осиротелите активни участия (`commitment = 1`) на ПРИКЛЮЧИЛ или АНУЛИРАН мач (терминалният статус е непроменяем — тригер). Идемпотентно;
   * засяга само редовете на ТОЗИ мач и само колоната `commitment` — не пипа крайния резултат, `result_due`/`result_seen_at`, outbox и финансите; мач в ход се отказва.
   * Неясен COMMIT: повторението е безвредно.
   */
  function releaseClosedParticipations(matchId: string, options?: DominoWriteOptions): DominoReleaseResult {
    assertOpen()
    if (!validId(matchId)) throw new DominoStoreError('invalid-argument')
    stats.writes += 1
    const exec = execute('domino.releaseClosed', options, (): DominoReleaseResult => {
      const current = row<{ match_status: DominoStoreMatchStatus }>('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', matchId)
      if (current === undefined) return { status: 'not-found', matchId }
      if (current.match_status === 'in-progress') return { status: 'in-progress', matchId }
      const released = run('UPDATE domino_match_players SET commitment = 0 WHERE match_id = ? AND commitment = 1', matchId)
      return released > 0 ? { status: 'released', matchId, released } : { status: 'nothing', matchId }
    })
    switch (exec.status) {
      case 'committed': stats.committed += 1; return exec.value
      case 'refused':
      case 'failed': return failedResult(exec.failed)
      case 'unknown': stats.unknownCommits += 1; return failedResult(failedFromError(exec.error, 'unknown')) // идемпотентно: повторението дава 'nothing'
    }
  }

  function resolveUnconfirmed(matchId: string): DominoUnconfirmedResolution {
    assertOpen()
    const entry = pending.get(matchId)
    if (entry === undefined) return { status: 'none' }
    const verdict = verifyPending(entry)
    if (verdict === 'unknown') {
      stats.verifiedUnknown += 1
      return { status: 'unknown', kind: entry.kind, matchId }
    }
    pending.delete(matchId)
    if (verdict === 'not-written') {
      stats.verifiedNotWritten += 1
      return { status: 'not-written', kind: entry.kind, matchId, expectedRevision: entry.kind === 'cancel' ? 0 : entry.expectedRevision }
    }
    stats.verifiedWritten += 1
    if (entry.kind === 'cancel') return { status: 'written', kind: 'cancel', matchId, revision: 0, sha256: null, snapshot: null }
    const parsed = parseDominoMatchSnapshot(entry.text, { matchId, revision: entry.revision })
    return { status: 'written', kind: entry.kind, matchId, revision: entry.revision, sha256: entry.sha256, snapshot: parsed.status === 'valid' ? parsed.snapshot : null }
  }

  function markStopped(entries: readonly { matchId: string; expectedRevision: number }[], stoppedAt: number): DominoMarkStoppedResult {
    assertOpen()
    if (!Array.isArray(entries) || entries.length > DOMINO_STORE_MAX_MARK_BATCH || typeof stoppedAt !== 'number' || !Number.isSafeInteger(stoppedAt) || stoppedAt < 0) throw new DominoStoreError('invalid-argument')
    for (const entry of entries) {
      const revision: unknown = isRecord(entry) ? entry.expectedRevision : undefined
      if (!isRecord(entry) || !validId(entry.matchId) || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) throw new DominoStoreError('invalid-argument')
      if (entry.stoppedAt !== undefined && (typeof entry.stoppedAt !== 'number' || !Number.isSafeInteger(entry.stoppedAt) || entry.stoppedAt < 0)) throw new DominoStoreError('invalid-argument')
    }
    const atOf = (entry: DominoMarkStoppedEntry): number => entry.stoppedAt ?? stoppedAt
    stats.writes += 1
    const clockAt = clock()
    type Entry = { matchId: string; status: DominoStoppedEntryStatus; revision: number | null; sha256: string | null }
    const exec = execute('domino.markStopped', undefined, (): Entry[] => {
      const out: Entry[] = []
      for (const entry of entries) {
        const base = { matchId: entry.matchId, revision: null, sha256: null }
        if (pending.has(entry.matchId)) { out.push({ ...base, status: 'unconfirmed-pending' }); continue }
        const current = row<StoredSnapshotRow>(SELECT_SNAPSHOT, entry.matchId)
        if (current === undefined) { out.push({ ...base, status: 'not-found' }); continue }
        if (current.match_status !== 'in-progress') { out.push({ ...base, status: 'closed' }); continue }
        if (current.revision !== entry.expectedRevision) { out.push({ ...base, status: 'revision-conflict' }); continue }
        const parsed = sha256Hex(current.snapshot_json) === current.snapshot_sha256 ? parseDominoMatchSnapshot(current.snapshot_json, { matchId: entry.matchId, revision: current.revision }) : null
        if (parsed === null || parsed.status !== 'valid') { out.push({ ...base, status: 'unreadable' }); continue }
        const snapshot = parsed.snapshot
        // Идемпотентност: вече записан по-късен (или същият) маркер не се понижава и не е грешка.
        const markAt = atOf(entry)
        if (snapshot.stoppedAt !== null && snapshot.stoppedAt >= markAt) { out.push({ ...base, status: 'already-marked', revision: current.revision, sha256: current.snapshot_sha256 }); continue }
        if (markAt < snapshot.savedAt) { out.push({ ...base, status: 'invalid-time' }); continue }
        const text = serializeDominoMatchSnapshot({ revision: snapshot.revision, savedAt: snapshot.savedAt, stoppedAt: markAt, state: snapshot.state })
        const sha256 = sha256Hex(text)
        const changes = run(
          `UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, updated_at_ms = ?
           WHERE match_id = ? AND revision = ? AND match_status = 'in-progress' AND snapshot_sha256 = ?`,
          text, sha256, clockAt, entry.matchId, current.revision, current.snapshot_sha256,
        )
        out.push(changes === 1 ? { ...base, status: 'marked', revision: current.revision, sha256 } : { ...base, status: 'revision-conflict' })
      }
      return out
    })
    switch (exec.status) {
      case 'committed': stats.committed += 1; return { status: 'done', entries: exec.value, verifiedAfterUnknown: false }
      case 'refused':
      case 'failed': return failedResult(exec.failed)
      case 'unknown': {
        // Операцията е идемпотентна (повторението дава 'already-marked'), затова не се пази кандидат: само една проверка на контролните суми.
        stats.unknownCommits += 1
        let verdict: 'written' | 'not-written' | 'unknown' = 'unknown'
        try {
          const expectedEntries: Entry[] = []
          let marked = 0
          let missing = 0
          for (const entry of entries) {
            const current = row<StoredSnapshotRow>(SELECT_SNAPSHOT, entry.matchId)
            if (current === undefined || current.match_status !== 'in-progress' || current.revision !== entry.expectedRevision) continue
            const parsed = sha256Hex(current.snapshot_json) === current.snapshot_sha256 ? parseDominoMatchSnapshot(current.snapshot_json, { matchId: entry.matchId, revision: current.revision }) : null
            if (parsed === null || parsed.status !== 'valid') continue
            if (parsed.snapshot.stoppedAt === atOf(entry)) { marked += 1; expectedEntries.push({ matchId: entry.matchId, status: 'marked', revision: current.revision, sha256: current.snapshot_sha256 }) }
            else missing += 1
          }
          verdict = marked > 0 && missing === 0 ? 'written' : marked === 0 ? 'not-written' : 'unknown'
          if (verdict === 'written') {
            stats.verifiedWritten += 1
            stats.committed += 1
            return { status: 'done', entries: expectedEntries, verifiedAfterUnknown: true }
          }
        } catch { verdict = 'unknown' }
        if (verdict === 'not-written') stats.verifiedNotWritten += 1
        else stats.verifiedUnknown += 1
        return failedResult(failedFromError(exec.error, verdict === 'not-written' ? 'not-written' : 'unknown'))
      }
    }
  }

  // ── Четене ────────────────────────────────────────────────────────────────

  function unavailable(error: unknown): DominoStoreUnavailable {
    const info = infraReason(error)
    if (info === null) throw error
    return { status: 'unavailable', reason: info.reason, retryable: info.retryable }
  }

  function read<T>(fn: () => T): DominoStoreRead<T> {
    assertOpen()
    try {
      return { status: 'ok', value: fn() }
    } catch (error) {
      return unavailable(error)
    }
  }

  function loadMatch(matchId: string): DominoLoadResult {
    assertOpen()
    let stored: StoredSnapshotRow | undefined
    try {
      stored = row<StoredSnapshotRow>(SELECT_SNAPSHOT, matchId)
    } catch (error) {
      return { matchId, ...unavailable(error) }
    }
    if (stored === undefined) return { status: 'not-found', matchId }
    // Етап 4Ж, D3: колоната `format_version` е ИЗВЪН контролната сума и не е доверена, докато целостта на текста не е доказана. Валидна сума → версията е тази
    // от самия запис (колоната се поправя при следващия запис; `versionColumnMismatch`). Невалидна сума при колона > 1 е неразличима от запис на по-нов код →
    // по-нова версия (не се анулира) — освен ако САМИЯТ текст доказва, че е в познатия формат и версия (Етап 4Ж2, N3): запис на по-нов код пише по-нова версия
    // в текста си, така че повредена сума + повредена колона върху текст от версия 1 е доказана повреда, а не вечно чакащ мач. Невалидна сума иначе → повреда.
    const sha256 = sha256Hex(stored.snapshot_json)
    if (sha256 !== stored.snapshot_sha256) {
      if (stored.format_version > DOMINO_SNAPSHOT_VERSION && !declaresSupportedSnapshotFormat(stored.snapshot_json)) {
        return { status: 'rejected', matchId, category: 'newer-version', reason: 'unsupported-version', rejection: null }
      }
      return { status: 'rejected', matchId, category: 'corrupted', reason: 'checksum-mismatch', rejection: null }
    }
    const parsed = parseDominoMatchSnapshot(stored.snapshot_json, { matchId, revision: stored.revision })
    if (parsed.status === 'rejected') return { status: 'rejected', matchId, category: parsed.category, reason: parsed.reason, rejection: parsed }
    const phaseFinished = parsed.snapshot.state.phase === 'finished'
    if ((stored.match_status === 'finished') !== phaseFinished || (stored.match_status === 'cancelled' && phaseFinished)) {
      return { status: 'rejected', matchId, category: 'corrupted', reason: 'status-mismatch', rejection: null }
    }
    return {
      status: 'loaded', matchId, matchStatus: stored.match_status, revision: stored.revision, sha256, text: stored.snapshot_json, snapshot: parsed.snapshot,
      versionColumnMismatch: stored.format_version !== parsed.snapshot.version,
    }
  }

  function loadActiveMatches(): DominoLoadActiveResult {
    assertOpen()
    let ids: string[]
    try {
      ids = rows<{ match_id: string }>("SELECT match_id FROM domino_match_snapshots WHERE match_status = 'in-progress' ORDER BY match_id").map((item) => item.match_id)
    } catch (error) {
      return unavailable(error)
    }
    return { status: 'ok', results: ids.map((id) => loadMatch(id)) }
  }

  const participantOf = (item: Record<string, unknown>): DominoStoredParticipant => ({
    matchId: String(item.match_id), profileId: String(item.profile_id), seat: Number(item.seat), status: item.status as DominoStoredParticipant['status'],
    committed: Number(item.commitment) === 1, finalScore: item.final_score === null ? null : Number(item.final_score), resultDue: Number(item.result_due) === 1,
    resultSeenAt: item.result_seen_at_ms === null ? null : Number(item.result_seen_at_ms),
  })
  const resultOf = (item: Record<string, unknown>): DominoStoredResult => ({
    matchId: String(item.match_id), winnerProfileId: String(item.winner_profile_id), reason: item.reason as DominoStoredResult['reason'],
    winnerControlledByBot: Number(item.winner_controlled_by_bot) === 1, initialPlayerCount: Number(item.initial_player_count) as 2 | 4,
    finalRevision: Number(item.final_revision), finishedAt: Number(item.finished_at_ms),
  })
  const outboxOf = (item: Record<string, unknown>): DominoOutboxEvent => ({
    outboxId: Number(item.outbox_id), matchId: String(item.match_id), eventType: item.event_type as DominoOutboxEventType, idempotencyKey: String(item.idempotency_key),
    payload: JSON.parse(String(item.payload_json)) as unknown, createdAt: Number(item.created_at_ms), deliveredAt: item.delivered_at_ms === null ? null : Number(item.delivered_at_ms),
    deliveryAttempts: Number(item.delivery_attempts),
  })
  const PLAYER_COLUMNS = 'match_id, profile_id, seat, status, commitment, final_score, result_due, result_seen_at_ms'
  const RESULT_COLUMNS = 'match_id, winner_profile_id, reason, winner_controlled_by_bot, initial_player_count, final_revision, finished_at_ms'
  const OUTBOX_COLUMNS = 'outbox_id, match_id, event_type, idempotency_key, payload_json, created_at_ms, delivered_at_ms, delivery_attempts'

  function getTableRecord(matchId: string): DominoStoreRead<DominoTableRecord | null> {
    return read(() => {
      const item = row<Record<string, unknown>>('SELECT * FROM domino_match_tables WHERE match_id = ?', matchId)
      if (item === undefined) return null
      return {
        matchId: String(item.match_id), tableId: String(item.table_id), creatorProfileId: String(item.creator_profile_id), entryFee: Number(item.entry_fee),
        capacity: Number(item.capacity) as 2 | 4, turnSeconds: Number(item.turn_seconds) as DominoTableRecord['turnSeconds'], targetScore: Number(item.target_score),
        settings: JSON.parse(String(item.settings_json)) as Record<string, DominoTableSettingValue>, startedAt: Number(item.started_at_ms),
      }
    })
  }

  /**
   * Играещи/приключили за лобито — ЕДНА заявка (най-новите `limit` мача + участниците им по места). Без парсване на snapshot: само таблиците на масата, участниците и резултата.
   * Играещите: `in-progress`; приключилите: `finished` с край ≥ `finishedSince` (покрит от частичния индекс `idx_domino_match_snapshots_finished_at`; на стара база без индекса — само по-бавно).
   * Реда на мачовете пази външният ORDER BY; настройките с повредена стойност се четат като празни (мач без глас), без да се къса списъкът.
   */
  const LOBBY_PLAYING_SQL = `WITH m AS (
      SELECT t.match_id AS match_id, t.entry_fee AS entry_fee, t.capacity AS capacity, t.started_at_ms AS started_at_ms, t.settings_json AS settings_json,
             NULL AS finished_at_ms, NULL AS winner_profile_id, t.started_at_ms AS sort_ms
        FROM domino_match_snapshots s JOIN domino_match_tables t ON t.match_id = s.match_id
       WHERE s.match_status = 'in-progress'
       ORDER BY t.started_at_ms DESC, t.match_id LIMIT ?)
    SELECT m.match_id, m.entry_fee, m.capacity, m.started_at_ms, m.settings_json, m.finished_at_ms, m.winner_profile_id, p.profile_id AS profile_id, p.seat AS seat
      FROM m JOIN domino_match_players p ON p.match_id = m.match_id ORDER BY m.sort_ms DESC, m.match_id, p.seat`
  const LOBBY_FINISHED_SQL = `WITH m AS (
      SELECT t.match_id AS match_id, t.entry_fee AS entry_fee, t.capacity AS capacity, t.started_at_ms AS started_at_ms, t.settings_json AS settings_json,
             s.finished_at_ms AS finished_at_ms, r.winner_profile_id AS winner_profile_id, s.finished_at_ms AS sort_ms
        FROM domino_match_snapshots s JOIN domino_match_tables t ON t.match_id = s.match_id JOIN domino_match_results r ON r.match_id = s.match_id
       WHERE s.match_status = 'finished' AND s.finished_at_ms >= ?
       ORDER BY s.finished_at_ms DESC, s.match_id LIMIT ?)
    SELECT m.match_id, m.entry_fee, m.capacity, m.started_at_ms, m.settings_json, m.finished_at_ms, m.winner_profile_id, p.profile_id AS profile_id, p.seat AS seat
      FROM m JOIN domino_match_players p ON p.match_id = m.match_id ORDER BY m.sort_ms DESC, m.match_id, p.seat`

  function listLobbyMatches(query: DominoLobbyMatchQuery, limit: number): DominoStoreRead<readonly DominoLobbyMatchSummary[]> {
    return read(() => {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new DominoStoreError('invalid-argument')
      if (query.status === 'finished' && (!Number.isSafeInteger(query.finishedSince) || query.finishedSince < 0)) throw new DominoStoreError('invalid-argument')
      const found = query.status === 'in-progress'
        ? rows<Record<string, unknown>>(LOBBY_PLAYING_SQL, limit)
        : rows<Record<string, unknown>>(LOBBY_FINISHED_SQL, query.finishedSince, limit)
      const matches: Array<Omit<DominoLobbyMatchSummary, 'players'> & { players: Array<{ profileId: string; seat: number }> }> = []
      let current: (typeof matches)[number] | null = null
      for (const item of found) {
        const matchId = String(item.match_id)
        if (current === null || current.matchId !== matchId) {
          let settings: Record<string, DominoTableSettingValue> = {}
          try {
            const parsed: unknown = JSON.parse(String(item.settings_json))
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) settings = parsed as Record<string, DominoTableSettingValue>
          } catch { settings = {} }
          current = {
            matchId, entryFee: Number(item.entry_fee), capacity: Number(item.capacity) as 2 | 4, startedAt: Number(item.started_at_ms),
            finishedAt: item.finished_at_ms === null || item.finished_at_ms === undefined ? null : Number(item.finished_at_ms),
            winnerProfileId: item.winner_profile_id === null || item.winner_profile_id === undefined ? null : String(item.winner_profile_id),
            settings, players: [],
          }
          matches.push(current)
        }
        current.players.push({ profileId: String(item.profile_id), seat: Number(item.seat) })
      }
      return matches
    })
  }

  function markResultSeen(matchId: string, profileId: string, seenAt: number): DominoStoreActionResult<DominoMarkResultSeen> {
    assertOpen()
    if (!validId(matchId) || !validId(profileId) || typeof seenAt !== 'number' || !Number.isSafeInteger(seenAt) || seenAt < 0) throw new DominoStoreError('invalid-argument')
    stats.writes += 1
    const exec = execute('domino.markResultSeen', undefined, (): DominoMarkResultSeen => {
      const item = row<{ result_due: number; result_seen_at_ms: number | null }>('SELECT result_due, result_seen_at_ms FROM domino_match_players WHERE match_id = ? AND profile_id = ?', matchId, profileId)
      if (item === undefined) return 'not-found'
      if (Number(item.result_due) !== 1) return 'not-due'
      if (item.result_seen_at_ms !== null) return 'already-seen'
      run('UPDATE domino_match_players SET result_seen_at_ms = ? WHERE match_id = ? AND profile_id = ? AND result_due = 1 AND result_seen_at_ms IS NULL', seenAt, matchId, profileId)
      return 'marked'
    })
    switch (exec.status) {
      case 'committed': stats.committed += 1; return { status: 'done', value: exec.value }
      case 'refused':
      case 'failed': return failedResult(exec.failed)
      case 'unknown': stats.unknownCommits += 1; return failedResult(failedFromError(exec.error, 'unknown')) // идемпотентно: повторението дава 'already-seen'
    }
  }

  const ledgerPresent = present.has('table:domino_match_economy_ledger')
  /** Сумата е от ledger-а: реалният ред `domino_stake_refund` на профила в мача (стара изолирана база без финансови таблици → безплатен мач, без сума). */
  const UNSEEN_CANCELLATIONS_SQL = ledgerPresent
    ? `SELECT p.match_id AS match_id, s.cancelled_at_ms AS cancelled_at_ms, l.amount AS refund_amount
         FROM domino_match_players p
         JOIN domino_match_snapshots s ON s.match_id = p.match_id AND s.match_status = 'cancelled'
         LEFT JOIN domino_match_economy_ledger l ON l.match_id = p.match_id AND l.profile_id = p.profile_id AND l.entry_type = 'domino_stake_refund'
        WHERE p.profile_id = ? AND p.cancel_due = 1 AND p.cancel_seen_at_ms IS NULL ORDER BY s.cancelled_at_ms, p.match_id`
    : `SELECT p.match_id AS match_id, s.cancelled_at_ms AS cancelled_at_ms, NULL AS refund_amount
         FROM domino_match_players p
         JOIN domino_match_snapshots s ON s.match_id = p.match_id AND s.match_status = 'cancelled'
        WHERE p.profile_id = ? AND p.cancel_due = 1 AND p.cancel_seen_at_ms IS NULL ORDER BY s.cancelled_at_ms, p.match_id`

  /** Непоказаните резултати с реално изплатената награда на профила (от финансовия леджър; без финансови таблици/без ред → NULL). */
  const UNSEEN_RESULTS_SQL = ledgerPresent
    ? `SELECT p.match_id, p.profile_id, p.seat, p.status, p.commitment, p.final_score, p.result_due, p.result_seen_at_ms,
              r.winner_profile_id, r.reason, r.winner_controlled_by_bot, r.initial_player_count, r.final_revision, r.finished_at_ms, l.amount AS payout_amount
         FROM domino_match_players p JOIN domino_match_results r ON r.match_id = p.match_id
         LEFT JOIN domino_match_economy_ledger l ON l.match_id = p.match_id AND l.profile_id = p.profile_id AND l.entry_type = 'domino_winner_payout'
        WHERE p.profile_id = ? AND p.result_due = 1 AND p.result_seen_at_ms IS NULL ORDER BY r.finished_at_ms, p.match_id`
    : `SELECT p.match_id, p.profile_id, p.seat, p.status, p.commitment, p.final_score, p.result_due, p.result_seen_at_ms,
              r.winner_profile_id, r.reason, r.winner_controlled_by_bot, r.initial_player_count, r.final_revision, r.finished_at_ms, NULL AS payout_amount
         FROM domino_match_players p JOIN domino_match_results r ON r.match_id = p.match_id
        WHERE p.profile_id = ? AND p.result_due = 1 AND p.result_seen_at_ms IS NULL ORDER BY r.finished_at_ms, p.match_id`

  function markCancellationSeen(matchId: string, profileId: string, seenAt: number): DominoStoreActionResult<DominoMarkCancellationSeen> {
    assertOpen()
    if (!validId(matchId) || !validId(profileId) || typeof seenAt !== 'number' || !Number.isSafeInteger(seenAt) || seenAt < 0) throw new DominoStoreError('invalid-argument')
    stats.writes += 1
    const exec = execute('domino.markCancellationSeen', undefined, (): DominoMarkCancellationSeen => {
      const item = row<{ cancel_due: number; cancel_seen_at_ms: number | null }>('SELECT cancel_due, cancel_seen_at_ms FROM domino_match_players WHERE match_id = ? AND profile_id = ?', matchId, profileId)
      if (item === undefined) return 'not-found'
      if (Number(item.cancel_due) !== 1) return 'not-due'
      if (item.cancel_seen_at_ms !== null) return 'already-seen'
      run('UPDATE domino_match_players SET cancel_seen_at_ms = ? WHERE match_id = ? AND profile_id = ? AND cancel_due = 1 AND cancel_seen_at_ms IS NULL', seenAt, matchId, profileId)
      return 'marked'
    })
    switch (exec.status) {
      case 'committed': stats.committed += 1; return { status: 'done', value: exec.value }
      case 'refused':
      case 'failed': return failedResult(exec.failed)
      case 'unknown': stats.unknownCommits += 1; return failedResult(failedFromError(exec.error, 'unknown')) // идемпотентно: повторението дава 'already-seen'
    }
  }

  function markOutboxDelivered(outboxId: number, deliveredAt: number): DominoStoreActionResult<DominoMarkOutboxDelivered> {
    assertOpen()
    if (!Number.isSafeInteger(outboxId) || outboxId < 1 || typeof deliveredAt !== 'number' || !Number.isSafeInteger(deliveredAt) || deliveredAt < 0) throw new DominoStoreError('invalid-argument')
    stats.writes += 1
    const exec = execute('domino.markOutboxDelivered', undefined, (): DominoMarkOutboxDelivered => {
      const item = row<{ delivered_at_ms: number | null }>('SELECT delivered_at_ms FROM domino_outbox WHERE outbox_id = ?', outboxId)
      if (item === undefined) return 'not-found'
      if (item.delivered_at_ms !== null) return 'already-delivered'
      run('UPDATE domino_outbox SET delivered_at_ms = ?, delivery_attempts = delivery_attempts + 1 WHERE outbox_id = ? AND delivered_at_ms IS NULL', deliveredAt, outboxId)
      return 'delivered'
    })
    switch (exec.status) {
      case 'committed': stats.committed += 1; return { status: 'done', value: exec.value }
      case 'refused':
      case 'failed': return failedResult(exec.failed)
      case 'unknown': stats.unknownCommits += 1; return failedResult(failedFromError(exec.error, 'unknown'))
    }
  }

  function auditStore(): DominoStoreRead<DominoStoreAudit> {
    return read(() => {
      const problems: string[] = []
      const integrity = rows<Record<string, unknown>>('PRAGMA integrity_check')
      if (integrity.length !== 1 || Object.values(integrity[0]!)[0] !== 'ok') problems.push('integrity_check')
      if (rows('PRAGMA foreign_key_check').length > 0) problems.push('foreign_key_check')
      const matches = rows<StoredSnapshotRow & { finished_at_ms: number | null }>('SELECT match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, finished_at_ms FROM domino_match_snapshots ORDER BY match_id')
      let inProgress = 0
      let finished = 0
      let cancelled = 0
      for (const match of matches) {
        const id = match.match_id
        if (match.match_status === 'in-progress') inProgress += 1
        else if (match.match_status === 'finished') finished += 1
        else cancelled += 1
        if (sha256Hex(match.snapshot_json) !== match.snapshot_sha256) problems.push(`checksum:${id}`)
        const parsed = parseDominoMatchSnapshot(match.snapshot_json, { matchId: id, revision: match.revision })
        if (parsed.status !== 'valid') problems.push(`snapshot:${id}`)
        else if ((match.match_status === 'finished') !== (parsed.snapshot.state.phase === 'finished')) problems.push(`status:${id}`)
        else if (match.format_version !== parsed.snapshot.version) problems.push(`format-version-column:${id}`)
        const players = rows<{ status: string; commitment: number; result_due: number; cancel_due: number }>('SELECT status, commitment, result_due, cancel_due FROM domino_match_players WHERE match_id = ?', id)
        const table = row<{ capacity: number }>('SELECT capacity FROM domino_match_tables WHERE match_id = ?', id)
        if (table === undefined || players.length !== table.capacity) problems.push(`participants:${id}`)
        const committedCount = players.filter((item) => Number(item.commitment) === 1).length
        if (match.match_status !== 'in-progress' && committedCount > 0) problems.push(`commitment-after-end:${id}`)
        if (parsed.status === 'valid' && match.match_status === 'in-progress') {
          const expected = parsed.snapshot.state.playerOrder.filter((player) => parsed.snapshot.state.statuses[player] === 'active').length
          if (committedCount !== expected) problems.push(`commitment-mismatch:${id}`)
        }
        const events = rows<{ event_type: string }>('SELECT event_type FROM domino_outbox WHERE match_id = ?', id)
        const hasResult = row('SELECT 1 AS x FROM domino_match_results WHERE match_id = ?', id) !== undefined
        if (match.match_status === 'in-progress' && (events.length > 0 || hasResult)) problems.push(`terminal-artifacts:${id}`)
        if (match.match_status === 'finished' && (!hasResult || events.length !== 1 || events[0]!.event_type !== 'match-finished')) problems.push(`finish-artifacts:${id}`)
        if (match.match_status === 'cancelled' && (hasResult || events.length !== 1 || events[0]!.event_type !== 'match-cancelled')) problems.push(`cancel-artifacts:${id}`)
        // Етап 9А: анулиран мач ⇒ известие за всеки участник (записано с анулирането); неанулиран мач никога няма известие за анулиране.
        if (match.match_status === 'cancelled' ? !players.every((item) => Number(item.cancel_due) === 1) : players.some((item) => Number(item.cancel_due) === 1)) problems.push(`cancel-notices:${id}`)
      }
      return { ok: problems.length === 0, problems, matches: matches.length, inProgress, finished, cancelled }
    })
  }

  return {
    createMatch,
    saveTransition,
    cancelMatch,
    resolveUnconfirmed,
    hasUnconfirmed: (matchId) => pending.has(matchId),
    markStopped,
    finalizeFixedResult,
    releaseClosedParticipations,
    loadMatch,
    loadActiveMatches,
    listActiveMatchIds: () => read(() => rows<{ match_id: string }>("SELECT match_id FROM domino_match_snapshots WHERE match_status = 'in-progress' ORDER BY match_id").map((item) => item.match_id)),
    getTableRecord,
    getMatchResult: (matchId) => read(() => {
      const item = row<Record<string, unknown>>(`SELECT ${RESULT_COLUMNS} FROM domino_match_results WHERE match_id = ?`, matchId)
      return item === undefined ? null : resultOf(item)
    }),
    listParticipants: (matchId) => read(() => rows<Record<string, unknown>>(`SELECT ${PLAYER_COLUMNS} FROM domino_match_players WHERE match_id = ? ORDER BY seat`, matchId).map(participantOf)),
    listLobbyMatches,
    findActiveMatchForProfile: (profileId) => read(() => row<{ match_id: string }>('SELECT match_id FROM domino_match_players WHERE profile_id = ? AND commitment = 1', profileId)?.match_id ?? null),
    listActiveCommitments: () => read(() => new Map(rows<{ profile_id: string; match_id: string }>('SELECT profile_id, match_id FROM domino_match_players WHERE commitment = 1').map((item) => [item.profile_id, item.match_id]))),
    findUnseenResults: (profileId) => read(() => rows<Record<string, unknown>>(UNSEEN_RESULTS_SQL, profileId)
      .map((item) => ({ matchId: String(item.match_id), result: resultOf(item), participant: participantOf(item), prizeAmount: item.payout_amount === null || item.payout_amount === undefined ? null : Number(item.payout_amount) }))),
    findPrizeAmount: (matchId, profileId) => read(() => {
      if (!ledgerPresent) return null
      const item = row<{ amount: number }>("SELECT amount FROM domino_match_economy_ledger WHERE match_id = ? AND profile_id = ? AND entry_type = 'domino_winner_payout'", matchId, profileId)
      return item === undefined ? null : Number(item.amount)
    }),
    markResultSeen,
    findUnseenCancellations: (profileId) => read(() => rows<{ match_id: string; cancelled_at_ms: number; refund_amount: number | null }>(UNSEEN_CANCELLATIONS_SQL, profileId).map((item): DominoUnseenCancellation => ({
      matchId: String(item.match_id),
      cancelledAt: Number(item.cancelled_at_ms),
      refunded: item.refund_amount !== null,
      amount: item.refund_amount === null ? 0 : Number(item.refund_amount),
    }))),
    markCancellationSeen,
    listPendingOutbox: (limit) => read(() => {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new DominoStoreError('invalid-argument')
      return rows<Record<string, unknown>>(`SELECT ${OUTBOX_COLUMNS} FROM domino_outbox WHERE delivered_at_ms IS NULL ORDER BY outbox_id LIMIT ?`, limit).map(outboxOf)
    }),
    getOutboxForMatch: (matchId) => read(() => rows<Record<string, unknown>>(`SELECT ${OUTBOX_COLUMNS} FROM domino_outbox WHERE match_id = ? ORDER BY outbox_id`, matchId).map(outboxOf)),
    markOutboxDelivered,
    auditStore,
    getStatsForServer: () => ({ ...stats, pending: pending.size }),
    close: () => {
      if (closed) return
      closed = true
      pending.clear()
      cache.clear()
      database.close()
    },
  }
}


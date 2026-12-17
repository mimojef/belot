// Домино — УСТОЙЧИВО СЪХРАНЕНОТО СЪСТОЯНИЕ НА МАЧА: формат на snapshot-а, сериализация, десериализация и строго валидиране (чиста логика; Етап 4А).
//
// ФОРМАТ (версия 1). Snapshot-ът е тънка обвивка около АВТОРИТЕТНОТО състояние на двигателя (`DominoMatchState`, формат 1) — то вече съдържа
// всичко, което е нужно за продължаване на мача: участниците и местата, статусите, управлението и поколенията му, текущия рунд (ръце, скрита
// купчина с непрозрачните позиции, верига и краища, ход и стъпка, последната приета команда), точките, всички срокове (раздаване, ход, бот,
// пауза, отложено връщане), скритото семе за реакцията на бота, обобщението и начисляването на последния рунд и крайния резултат
// (вкл. `winnerControlledByBot`). Обвивката добавя само това, което двигателят не знае:
//
//   { format: 'domino-match', version: 1, revision, savedAt, stoppedAt, state }
//
//   • `revision`  — ревизията на runtime (1 при старта, +1 за всеки приет преход); пази се, за да продължи броенето след възстановяване;
//   • `savedAt`   — довереното сървърно време на записа (≥ `state.updatedAt`); при внезапен срив — котвата на компенсацията на престоя;
//   • `stoppedAt` — маркерът на контролирано спиране (Етап 4Д; ≥ `savedAt`) или null; при наличие — котвата на компенсацията.
//
// НЕ се съхраняват: таймери, callback-и, Promise обекти, кешове, изгледи, събития, номерът `instance` на runtime, броячи, история на
// състоянията или командите, копия на едни и същи данни. Идентичността на мача е `state.matchId` (без копие в обвивката): съпоставянето с
// ключа на записа в базата (Етап 4Б) е изричният параметър `expected`.
//
// ВАЛИДИРАНЕ. Обвивката се проверява тук (точни полета, типове, версия, ревизия, времена). Състоянието — САМО с валидатора на двигателя
// (`findDominoMatchViolations`): игровите правила не се дублират. Връзките между обвивката и състоянието: `savedAt ≥ state.updatedAt`,
// `stoppedAt ≥ savedAt`, ревизията не е по-малка от най-малкия брой преходи, нужен за състоянието (`minimumDominoSnapshotRevision`).
// Отказът е структуриран: причина, категория, полето (постоянно име от формата) и кодовете на нарушенията на двигателя — НИКОГА стойности
// или съобщенията на двигателя (те могат да съдържат скрити плочки). Невалиден snapshot не се зарежда частично: резултатът е или целият
// проверен snapshot, или отказ.
//
// КАТЕГОРИЯ НА ОТКАЗА (информация за бъдещия recovery слой — решението за анулиране НЕ е тук):
//   • 'corrupted'     — записът не е валиден snapshot (повреден JSON, поле, тип, състояние, несъответствие с ключа на записа и т.н.);
//   • 'newer-version' — записът е от ПО-НОВА версия на формата (напр. след връщане на по-стар код): това не е повреда на мача.
//
// Сериализацията записва САМО проверен snapshot: изгражда текста и го прочита обратно със същата проверка; невалиден вход е грешка на
// сървъра (`DominoSnapshotError`), а не тих запис. Модулът е чист: без часовник, таймери, база, мрежа, случайност и логове.

import {
  DOMINO_MAX_PLAYER_ID_LENGTH,
  findDominoMatchViolations,
  isDominoTime,
  type DominoMatchState,
  type DominoMatchViolationCode,
} from '../engine/index.js'

/** Видът на записа: snapshot на мач на Домино. */
export const DOMINO_SNAPSHOT_FORMAT = 'domino-match'
/** Текущата (и единствена) версия на формата. Версия 1 изисква и `state.formatVersion === 1`. */
export const DOMINO_SNAPSHOT_VERSION = 1
/**
 * Най-голямата допустима дължина на текста на snapshot (UTF-16 знаци, проверява се ПРЕДИ JSON.parse). Реалните snapshot-и са 1–3 KB;
 * най-лошият допустим случай (4 участници с идентификатори от 128 знака, които JSON екранира по 6 знака) е под 40 000.
 */
export const DOMINO_SNAPSHOT_MAX_CHARS = 65_536

/** Проверен snapshot (обикновени данни). */
export type DominoMatchSnapshot = {
  format: typeof DOMINO_SNAPSHOT_FORMAT
  version: typeof DOMINO_SNAPSHOT_VERSION
  revision: number
  savedAt: number
  stoppedAt: number | null
  state: DominoMatchState
}

/** Входът на сериализацията: форматът и версията се поставят от сериализацията (винаги текущите). */
export type DominoSnapshotInput = {
  revision: number
  savedAt: number
  /** По избор; по подразбиране null (маркерът се записва само при контролирано спиране — Етап 4Д). */
  stoppedAt?: number | null
  state: DominoMatchState
}

/** Очакваната идентичност от ключа на записа (Етап 4Б): мачът и ревизията, под които е намерен snapshot-ът. */
export type DominoSnapshotExpectation = { matchId?: string; revision?: number }

export type DominoSnapshotRejectionReason =
  | 'invalid-input'
  | 'too-large'
  | 'invalid-json'
  | 'not-an-object'
  | 'unknown-format'
  | 'unsupported-version'
  | 'missing-field'
  | 'unexpected-field'
  | 'invalid-type'
  | 'invalid-revision'
  | 'invalid-time'
  | 'corrupted-state'
  | 'invalid-timing'
  | 'invalid-result'
  | 'identity-mismatch'
  | 'revision-mismatch'

export type DominoSnapshotRejectionCategory = 'corrupted' | 'newer-version'

/** Полето на отказа — постоянно име от формата (никога име или стойност от недоверения вход). */
export type DominoSnapshotField = 'format' | 'version' | 'revision' | 'savedAt' | 'stoppedAt' | 'state' | 'state.matchId'

export type DominoSnapshotRejection = {
  status: 'rejected'
  reason: DominoSnapshotRejectionReason
  category: DominoSnapshotRejectionCategory
  field: DominoSnapshotField | null
  /** Кодовете на нарушенията на двигателя (без съобщенията — те могат да съдържат скрити плочки). */
  violations: readonly DominoMatchViolationCode[]
}

export type DominoSnapshotValidation = { status: 'valid'; snapshot: DominoMatchSnapshot } | DominoSnapshotRejection

/** Грешка на сървъра (не отказ на запис): опит за сериализация на невалиден snapshot или невалиден аргумент. */
export class DominoSnapshotError extends Error {
  constructor(
    readonly code: 'invalid-snapshot' | 'invalid-argument' | 'time-out-of-range' | 'internal-error',
    readonly rejection: DominoSnapshotRejection | null = null,
  ) {
    super(rejection === null ? `domino snapshot: ${code}` : `domino snapshot: ${code} (${rejection.reason}${rejection.field === null ? '' : ` at ${rejection.field}`})`)
    this.name = 'DominoSnapshotError'
  }
}

const ENVELOPE_KEYS = ['format', 'version', 'revision', 'savedAt', 'stoppedAt', 'state'] as const

// ── Версия ──────────────────────────────────────────────────────────────────

/**
 * Проверка на вида и версията на записа (преди всичко останало: друга версия може да има други полета). Поддържана — само версия 1;
 * цяло число над 1 — по-нова версия (категория 'newer-version'); всичко друго — повреда.
 */
export function checkDominoSnapshotVersion(value: unknown): { status: 'supported'; version: typeof DOMINO_SNAPSHOT_VERSION } | DominoSnapshotRejection {
  try {
    if (!isPlainRecord(value)) return reject('not-an-object')
    if (!hasOwn(value, 'format') || value.format !== DOMINO_SNAPSHOT_FORMAT) return reject('unknown-format', 'format')
    if (!hasOwn(value, 'version')) return reject('missing-field', 'version')
    const version: unknown = value.version
    if (typeof version !== 'number') return reject('invalid-type', 'version')
    if (version === DOMINO_SNAPSHOT_VERSION) return { status: 'supported', version: DOMINO_SNAPSHOT_VERSION }
    if (Number.isSafeInteger(version) && version > DOMINO_SNAPSHOT_VERSION) return reject('unsupported-version', 'version', [], 'newer-version')
    return reject('unsupported-version', 'version')
  } catch {
    return reject('invalid-input')
  }
}

// ── Валидиране ──────────────────────────────────────────────────────────────

/**
 * Строга проверка на прочетен snapshot (обикновени данни, напр. резултатът на JSON.parse). Не хвърля и не променя входа; при успех връща
 * СЪЩИЯ обект (без копие). `expected` — очакваната идентичност от ключа на записа; невалиден `expected` е грешка на сървъра.
 */
export function validateDominoMatchSnapshot(value: unknown, expected?: DominoSnapshotExpectation): DominoSnapshotValidation {
  const expectation = readExpectation(expected)
  try {
    return inspectSnapshot(value, expectation)
  } catch {
    return reject('invalid-input')
  }
}

function inspectSnapshot(value: unknown, expected: DominoSnapshotExpectation): DominoSnapshotValidation {
  const version = checkDominoSnapshotVersion(value)
  if (version.status === 'rejected') return version
  const record = value as Record<string, unknown>
  for (const key of ENVELOPE_KEYS) if (!hasOwn(record, key)) return reject('missing-field', key)
  if (Object.keys(record).length !== ENVELOPE_KEYS.length) return reject('unexpected-field')
  // Всяко поле се чете веднъж.
  const revision: unknown = record.revision
  const savedAt: unknown = record.savedAt
  const stoppedAt: unknown = record.stoppedAt
  const state: unknown = record.state

  if (typeof revision !== 'number') return reject('invalid-type', 'revision')
  if (!Number.isSafeInteger(revision) || revision < 1) return reject('invalid-revision', 'revision')
  if (typeof savedAt !== 'number') return reject('invalid-type', 'savedAt')
  if (!isDominoTime(savedAt)) return reject('invalid-time', 'savedAt')
  if (stoppedAt !== null && typeof stoppedAt !== 'number') return reject('invalid-type', 'stoppedAt')
  if (stoppedAt !== null && (!isDominoTime(stoppedAt) || stoppedAt < savedAt)) return reject('invalid-time', 'stoppedAt')
  if (!isPlainRecord(state)) return reject('invalid-type', 'state')

  // Състоянието — само с валидатора на двигателя (игровите правила не се дублират).
  const violations = findDominoMatchViolations(state)
  if (violations.length > 0) {
    const codes = [...new Set(violations.map((violation) => violation.code))]
    const reason: DominoSnapshotRejectionReason = codes.some((code) => code !== 'match-timing' && code !== 'match-result') ? 'corrupted-state' : codes.includes('match-result') ? 'invalid-result' : 'invalid-timing'
    return reject(reason, 'state', codes)
  }
  const match = state as DominoMatchState
  // Връзките между обвивката и състоянието.
  if (savedAt < match.updatedAt) return reject('invalid-time', 'savedAt')
  if (revision < minimumDominoSnapshotRevision(match)) return reject('invalid-revision', 'revision')
  if (expected.matchId !== undefined && match.matchId !== expected.matchId) return reject('identity-mismatch', 'state.matchId')
  if (expected.revision !== undefined && revision !== expected.revision) return reject('revision-mismatch', 'revision')
  return { status: 'valid', snapshot: record as DominoMatchSnapshot }
}

/**
 * Най-малката ревизия, при която състоянието е достижимо (долна граница на броя приети преходи + 1). Всеки приключил рунд изисква поне три
 * прехода (`deal-end`, ход, който приключва рунда, `start-next-round`); в текущия рунд — `deal-end`, ако ходовете са започнали, и поне един
 * ход, ако има поставена плочка; всяко напускане е отделен преход. Границата е консервативна (никога не надхвърля реалната ревизия) и
 * улавя ревизия, която не може да принадлежи на състоянието (напр. 1 за мач в средата на трети рунд). Предполага валидно състояние.
 */
export function minimumDominoSnapshotRevision(state: DominoMatchState): number {
  const round = state.round
  const placed = round.chain.tiles.length > 0
  const dealEnded = placed || round.lastAccepted !== null || (state.timing !== null && state.timing.kind === 'turn')
  let leaves = 0
  for (const playerId of state.playerOrder) if (state.statuses[playerId] !== 'active') leaves += 1
  return 1 + 3 * (state.roundNo - 1) + (dealEnded ? 1 : 0) + (placed ? 1 : 0) + leaves
}

// ── Десериализация ──────────────────────────────────────────────────────────

/**
 * Десериализация и строга проверка на текста на snapshot. Не хвърля. Размерът се проверява ПРЕДИ разбора; невалиден JSON, вид, версия,
 * полета, типове, ревизия, времена, състояние, краен резултат или несъответствие с `expected` → структуриран отказ.
 */
export function parseDominoMatchSnapshot(text: unknown, expected?: DominoSnapshotExpectation): DominoSnapshotValidation {
  const expectation = readExpectation(expected)
  if (typeof text !== 'string') return reject('invalid-input')
  if (text.length > DOMINO_SNAPSHOT_MAX_CHARS) return reject('too-large')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return reject('invalid-json')
  }
  return validateDominoMatchSnapshot(value, expectation)
}

// ── Сериализация ────────────────────────────────────────────────────────────

/**
 * Сериализация: текущият вид и версия + ревизията, времената и състоянието (в този ред). Записва се САМО проверен snapshot: текстът се прочита
 * обратно със същата проверка, която ще го зареди. Невалиден вход (вкл. твърде голям) → `DominoSnapshotError('invalid-snapshot')` — нищо не се
 * връща за запис. Входът трябва да е обикновени данни (състоянието на двигателя); не се променя.
 */
export function serializeDominoMatchSnapshot(input: DominoSnapshotInput): string {
  if (!isPlainRecord(input)) throw new DominoSnapshotError('invalid-argument')
  const allowed = ['revision', 'savedAt', 'stoppedAt', 'state']
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new DominoSnapshotError('invalid-argument')
  const stoppedAt = input.stoppedAt === undefined ? null : input.stoppedAt
  let text: string | undefined
  try {
    text = JSON.stringify({ format: DOMINO_SNAPSHOT_FORMAT, version: DOMINO_SNAPSHOT_VERSION, revision: input.revision, savedAt: input.savedAt, stoppedAt, state: input.state })
  } catch {
    throw new DominoSnapshotError('invalid-snapshot', reject('invalid-type', 'state'))
  }
  const check = parseDominoMatchSnapshot(text)
  if (check.status === 'rejected') throw new DominoSnapshotError('invalid-snapshot', check)
  return text!
}

// ── Помощни ─────────────────────────────────────────────────────────────────

function reject(reason: DominoSnapshotRejectionReason, field: DominoSnapshotField | null = null, violations: readonly DominoMatchViolationCode[] = [], category: DominoSnapshotRejectionCategory = 'corrupted'): DominoSnapshotRejection {
  return { status: 'rejected', reason, category, field, violations }
}

function readExpectation(expected: unknown): DominoSnapshotExpectation {
  if (expected === undefined) return {}
  if (!isPlainRecord(expected) || Object.keys(expected).some((key) => key !== 'matchId' && key !== 'revision')) throw new DominoSnapshotError('invalid-argument')
  const matchId: unknown = expected.matchId
  const revision: unknown = expected.revision
  if (matchId !== undefined && (typeof matchId !== 'string' || matchId.trim() === '' || matchId.length > DOMINO_MAX_PLAYER_ID_LENGTH)) throw new DominoSnapshotError('invalid-argument')
  if (revision !== undefined && (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1)) throw new DominoSnapshotError('invalid-argument')
  return { ...(matchId === undefined ? {} : { matchId }), ...(revision === undefined ? {} : { revision }) }
}

/** Обикновен обект (литерал или от JSON.parse): не масив, не null, прототип Object.prototype или null. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

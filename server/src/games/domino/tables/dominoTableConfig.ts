// Конфигурация на маса за „Домино“ (Етап 5А) — чиста валидация на недоверена заявка за създаване. Без състояние, без база, без WebSocket.
//
// Правила (решения на собственика, раздели 1, 5 и 38):
//   - начален брой играчи САМО 2 или 4 (3 играчи се получават единствено след елиминиране в мач от 4 — не са избор при създаване);
//   - без отбори и без „случайни“ маси: няма полета за отбори, режим или подбор; всяко непознато поле се отказва;
//   - време за ход 5/10/15/20/30 s, по подразбиране 15 s (собствен списък на Домино; общият tableTurnTime.ts на Свара и Човече не се променя);
//   - срок за изчакване — общият tableWaitTimeout.ts (5/10/15/30 min) и ЗАДЪЛЖИТЕЛЕН: решение на собственика от 25.12.2026 — Домино няма маси без краен срок
//     (мястото при прекъсната връзка се пази до този срок; отделен таймер за отсъствие няма). Липса, null или друга стойност → отказ (не се подава мълчаливо по подразбиране);
//   - старт ръчен или автоматичен — задължителен избор (без мълчаливо по подразбиране);
//   - заключване и гласов чат — само булеви (липса → false); правото за глас (VIP/режим/лимит/„VIP ограничения за общуване“) решава общата гласова услуга, не тук;
//   - вход — цяло число, структурно валидно по общия каталог; дали е АКТИВЕН вход от match_rooms, нивото и балансът се решават в dominoEntryCatalog.ts.
//
// Никога не се коригира тихо: невалидна стойност → отказ с кода и името на полето. Входът не се променя. Резултатът е замразен нов обект.

import { types as utilTypes } from 'node:util'
import { validateEntryLevelInput } from '../../../economy/entryLevelCatalog.js'
import { isTableWaitMinutes, type TableWaitMinutes } from '../../../tables/tableWaitTimeout.js'
import { DOMINO_DEFAULT_TURN_SECONDS, DOMINO_TURN_SECONDS_OPTIONS, type DominoTurnSeconds } from '../engine/index.js'

/** Идентификатор на играта в общите регистри (gameTableRegistry, покани, известия, глас): малки латински букви. */
export const DOMINO_GAME_ID = 'domino'

export const DOMINO_TABLE_CAPACITIES = [2, 4] as const
export type DominoTableCapacity = (typeof DOMINO_TABLE_CAPACITIES)[number]

export const DOMINO_START_MODES = ['manual', 'auto'] as const
export type DominoStartMode = (typeof DOMINO_START_MODES)[number]

/** Допустимите полета на заявката. Всяко друго (напр. teams, teamMode, random, matchmaking, players, botCount, prizeAmount) се отказва. */
export const DOMINO_TABLE_REQUEST_FIELDS = ['capacity', 'entryFee', 'startMode', 'turnSeconds', 'waitMinutes', 'locked', 'voiceEnabled'] as const

/** Структурна граница: заявка с повече собствени ключове е отказана преди да бъдат разглеждани. */
export const DOMINO_TABLE_REQUEST_MAX_KEYS = 16
const FIELD_ECHO_MAX_LENGTH = 64

export { DOMINO_DEFAULT_TURN_SECONDS, DOMINO_TURN_SECONDS_OPTIONS }
export type { DominoTurnSeconds }

/** Валидираната заявка. Всички полета са налице; срокът е задължителен (няма маси без краен срок). */
export type DominoTableRequest = Readonly<{
  capacity: DominoTableCapacity
  entryFee: number
  startMode: DominoStartMode
  turnSeconds: DominoTurnSeconds
  waitMinutes: TableWaitMinutes
  locked: boolean
  voiceEnabled: boolean
}>

export type DominoTableRequestErrorCode =
  | 'invalid_request'
  | 'unknown_field'
  | 'invalid_capacity'
  | 'invalid_entry_fee'
  | 'invalid_start_mode'
  | 'invalid_turn_seconds'
  | 'invalid_wait_minutes'
  | 'invalid_locked'
  | 'invalid_voice_enabled'

export type DominoTableRequestResult =
  | { ok: true; request: DominoTableRequest }
  | { ok: false; code: DominoTableRequestErrorCode; field: string | null }

const fail = (code: DominoTableRequestErrorCode, field: string | null): DominoTableRequestResult => ({ ok: false, code, field })

export function isDominoTableCapacity(value: unknown): value is DominoTableCapacity {
  return value === 2 || value === 4
}

export function isDominoStartMode(value: unknown): value is DominoStartMode {
  return value === 'manual' || value === 'auto'
}

export function isDominoTurnSeconds(value: unknown): value is DominoTurnSeconds {
  return typeof value === 'number' && (DOMINO_TURN_SECONDS_OPTIONS as readonly number[]).includes(value)
}

/**
 * Само обикновен обект с данни (от JSON): без Proxy, без аксесори (геттер би изпълнил чужд код), прототип Object.prototype или null.
 * Връща собствените ключове или null, ако структурата е недопустима.
 */
function readPlainKeys(raw: unknown): { object: Record<string, unknown>; keys: Array<string | symbol> } | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || utilTypes.isProxy(raw)) return null
  const prototype = Object.getPrototypeOf(raw)
  if (prototype !== Object.prototype && prototype !== null) return null
  const keys = Reflect.ownKeys(raw)
  if (keys.length > DOMINO_TABLE_REQUEST_MAX_KEYS) return null
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)
    if (descriptor === undefined || !('value' in descriptor)) return null
  }
  return { object: raw as Record<string, unknown>, keys }
}

/**
 * Валидира заявка за създаване на маса. Редът на проверките е твърд (определя кой отказ се връща при няколко грешки):
 * структура → непознати полета → capacity → entryFee → startMode → turnSeconds → waitMinutes → locked → voiceEnabled.
 */
export function parseDominoTableRequest(raw: unknown): DominoTableRequestResult {
  const plain = readPlainKeys(raw)
  if (plain === null) return fail('invalid_request', null)
  const allowed: readonly string[] = DOMINO_TABLE_REQUEST_FIELDS
  for (const key of plain.keys) {
    if (typeof key !== 'string') return fail('unknown_field', null)
    if (!allowed.includes(key)) return fail('unknown_field', key.slice(0, FIELD_ECHO_MAX_LENGTH))
  }
  const input = plain.object

  const capacity = input.capacity
  if (!isDominoTableCapacity(capacity)) return fail('invalid_capacity', 'capacity')

  const entryFee = input.entryFee
  if (typeof entryFee !== 'number' || validateEntryLevelInput({ entryFee, minLevel: 1 }).some((error) => error.field === 'entryFee')) return fail('invalid_entry_fee', 'entryFee')

  const startMode = input.startMode
  if (!isDominoStartMode(startMode)) return fail('invalid_start_mode', 'startMode')

  // turnSeconds: липса → 15 s; изрично подадена стойност (вкл. null) трябва да е от списъка.
  const turnSecondsRaw = input.turnSeconds
  if (turnSecondsRaw !== undefined && !isDominoTurnSeconds(turnSecondsRaw)) return fail('invalid_turn_seconds', 'turnSeconds')
  const turnSeconds: DominoTurnSeconds = turnSecondsRaw === undefined ? DOMINO_DEFAULT_TURN_SECONDS : turnSecondsRaw

  // waitMinutes: ЗАДЪЛЖИТЕЛЕН, само 5/10/15/30 (същите опции като при останалите игри); липса, null или друга стойност → отказ.
  const waitMinutes = input.waitMinutes
  if (!isTableWaitMinutes(waitMinutes)) return fail('invalid_wait_minutes', 'waitMinutes')

  if (input.locked !== undefined && typeof input.locked !== 'boolean') return fail('invalid_locked', 'locked')
  if (input.voiceEnabled !== undefined && typeof input.voiceEnabled !== 'boolean') return fail('invalid_voice_enabled', 'voiceEnabled')

  return {
    ok: true,
    request: Object.freeze({
      capacity,
      entryFee,
      startMode,
      turnSeconds,
      waitMinutes,
      locked: input.locked === true,
      voiceEnabled: input.voiceEnabled === true,
    }),
  }
}

// Домино — HTTP вход за клиентския екран (Етап 7А): проверка за достъп и опции за формата „Нова маса“. По образеца на `games/svara/handleSvaraHttpRequest.ts`.
//
// Защита: SPA-то се сервира статично, затова клиентският екран рендира съдържание САМО след 200 от GET /api/games/domino/access. Решението е на `evaluateDominoAccess`
// (флагът е първи, после сесия, после роля) — единственият източник на истина; клиентският сигнал `session.dominoTestAccess` е само UX. При изключен флаг отговорът е 404 —
// идентичен на непознат маршрут, без да издава съществуването на функцията (като Свара).
//
// Опциите са САМО информация за формата: входовете идват от общия каталог `match_rooms` (`describeDominoEntryLevels`), наградите са примерни по общата формула и собствените
// формати на Домино (2 и 4 платени входа, един победител). Реалното решение (вход, ниво, баланс, преграда за платени мачове) се взема при създаване/сядане/старт — никога тук.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { EntryLevelCatalogReader } from '../../../economy/entryLevelCatalogReader.js'
import { evaluateDominoAccess, type DominoAccessSession } from '../tables/dominoAccess.js'
import { describeDominoEntryLevels } from '../tables/dominoEntryCatalog.js'
import { DOMINO_DEFAULT_TURN_SECONDS, DOMINO_TURN_SECONDS_OPTIONS } from '../tables/dominoTableConfig.js'

export const DOMINO_ACCESS_PATH = '/api/games/domino/access'

export type DominoCreationEntryOption = {
  entryFee: number
  minLevel: number
  /** Наградата за победителя по брой играчи (null — недостъпна за този брой). */
  prizeByCapacity: { 2: number | null; 4: number | null }
}

export type DominoCreationOptions = {
  entries: DominoCreationEntryOption[]
  /** Допустимото време за реакция (s) и стойността по подразбиране — собствен списък на Домино (5–30 s). */
  turnSeconds: { options: number[]; default: number }
}

/** Чиста функция: опциите на формата от общия каталог (само активните нива; невалидно ниво на каталога не влиза — решава каталогът). */
export function buildDominoCreationOptions(reader: Pick<EntryLevelCatalogReader, 'getCatalog'>): DominoCreationOptions {
  const entries = describeDominoEntryLevels(reader).map((level): DominoCreationEntryOption => {
    const prize = (capacity: 2 | 4): number | null => {
      const preview = level.previews.find((candidate) => candidate.capacity === capacity)
      return preview !== undefined && preview.status === 'ok' ? preview.totalPrize : null
    }
    return { entryFee: level.entryFee, minLevel: level.minLevel, prizeByCapacity: { 2: prize(2), 4: prize(4) } }
  })
  return { entries, turnSeconds: { options: [...DOMINO_TURN_SECONDS_OPTIONS], default: DOMINO_DEFAULT_TURN_SECONDS } }
}

export type DominoHttpDeps = {
  getSessionFromRequest: (req: IncomingMessage) => DominoAccessSession
  sendJsonResponse: (res: ServerResponse, statusCode: number, payload: unknown, headers?: Record<string, string>) => void
  catalog: Pick<EntryLevelCatalogReader, 'getCatalog'>
  /** Флагът; по подразбиране — общият `DOMINO_TEST_ENABLED` (тестовете подават своя). */
  isFeatureEnabled?: () => boolean
}

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }

/** true — маршрутът е обработен. Не хвърля към извикващия: грешка при четене на каталога → 503 без детайли. */
export function handleDominoHttpRequest(req: IncomingMessage, res: ServerResponse, pathname: string, deps: DominoHttpDeps): boolean {
  if (pathname !== DOMINO_ACCESS_PATH) return false

  if (req.method !== 'GET') {
    deps.sendJsonResponse(res, 405, { ok: false, message: 'Method not allowed.' }, { ...NO_STORE_HEADERS, Allow: 'GET' })
    return true
  }

  const session = deps.getSessionFromRequest(req)
  const decision = deps.isFeatureEnabled === undefined ? evaluateDominoAccess(session) : evaluateDominoAccess(session, deps.isFeatureEnabled)
  if (decision.allowed) {
    let creationOptions: DominoCreationOptions
    try {
      creationOptions = buildDominoCreationOptions(deps.catalog)
    } catch {
      deps.sendJsonResponse(res, 503, { ok: false, reason: 'unavailable', message: 'Каталогът на входовете не е достъпен.' }, NO_STORE_HEADERS)
      return true
    }
    deps.sendJsonResponse(res, 200, { ok: true, access: 'granted', creationOptions }, NO_STORE_HEADERS)
    return true
  }

  switch (decision.reason) {
    case 'feature_disabled':
      deps.sendJsonResponse(res, 404, { ok: false, message: 'Not found.' }, NO_STORE_HEADERS)
      return true
    case 'unauthenticated':
      deps.sendJsonResponse(res, 401, { ok: false, reason: 'unauthenticated', message: 'Трябва да влезеш в профила си.' }, NO_STORE_HEADERS)
      return true
    case 'forbidden_role':
      deps.sendJsonResponse(res, 403, { ok: false, reason: 'forbidden', message: 'Нямаш достъп.' }, NO_STORE_HEADERS)
      return true
  }
}

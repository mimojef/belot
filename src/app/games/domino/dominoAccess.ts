// Клиентска страна на достъпа до Домино (Етап 7А) — САМО UX.
//
// Видимостта на картата в „Игри“ следва server-derived сигнала `session.dominoTestAccess` (флаг DOMINO_TEST_ENABLED + роля, изчислени от сървъра в
// server/src/games/domino/tables/dominoAccess.ts). Екранът на лобито рендира съдържание САМО след 200 от GET /api/games/domino/access (fetchDominoAccess); същото решение
// се взема и от всяко съобщение на лобито на сървъра. Затворен тестов достъп: публичен достъп няма (гостите никога не виждат картата).

export type DominoEntrySession = {
  dominoTestAccess?: boolean
} | null

/** Само сървърният сигнал: той вече включва флага и ролята. Клиентска проверка по роля би могла само да показва повече от позволеното. */
export function canShowDominoEntry(session: DominoEntrySession): boolean {
  return session !== null && session.dominoTestAccess === true
}

export type DominoTurnSecondsOption = 5 | 10 | 15 | 20 | 30
const TURN_SECONDS_VALUES: readonly number[] = [5, 10, 15, 20, 30]

export type DominoCreationEntry = {
  entryFee: number
  minLevel: number
  /** Наградата за победителя по брой играчи (null — недостъпна). */
  prizeByCapacity: { 2: number | null; 4: number | null }
}

export type DominoCreationOptions = {
  entries: DominoCreationEntry[]
  turnSeconds: { options: DominoTurnSecondsOption[]; default: DominoTurnSecondsOption }
}

export type DominoAccessResult =
  | { status: 'granted'; creationOptions: DominoCreationOptions }
  | { status: 'unauthenticated' | 'forbidden' | 'unavailable' | 'denied' }

function isPrize(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
}

/** Проверява формата на опциите от сървъра; непълно/невалидно → null (формата не се показва — никога не се налучкват входове или награди). */
export function parseDominoCreationOptions(raw: unknown): DominoCreationOptions | null {
  if (typeof raw !== 'object' || raw === null) return null
  const candidate = raw as { entries?: unknown; turnSeconds?: unknown }
  if (!Array.isArray(candidate.entries)) return null
  const seen = new Set<number>()
  const entries: DominoCreationEntry[] = []
  for (const item of candidate.entries as unknown[]) {
    if (typeof item !== 'object' || item === null) return null
    const entry = item as { entryFee?: unknown; minLevel?: unknown; prizeByCapacity?: unknown }
    const prizes = entry.prizeByCapacity as { 2?: unknown; 4?: unknown } | null | undefined
    if (typeof entry.entryFee !== 'number' || !Number.isSafeInteger(entry.entryFee) || entry.entryFee <= 0 || seen.has(entry.entryFee)) return null
    if (typeof entry.minLevel !== 'number' || !Number.isSafeInteger(entry.minLevel) || entry.minLevel < 1) return null
    if (typeof prizes !== 'object' || prizes === null || !isPrize(prizes[2]) || !isPrize(prizes[4])) return null
    seen.add(entry.entryFee)
    entries.push({ entryFee: entry.entryFee, minLevel: entry.minLevel, prizeByCapacity: { 2: prizes[2] as number | null, 4: prizes[4] as number | null } })
  }
  const turn = candidate.turnSeconds as { options?: unknown; default?: unknown } | null | undefined
  if (typeof turn !== 'object' || turn === null || !Array.isArray(turn.options) || turn.options.length === 0) return null
  if (!turn.options.every((value) => typeof value === 'number' && TURN_SECONDS_VALUES.includes(value))) return null
  if (typeof turn.default !== 'number' || !turn.options.includes(turn.default)) return null
  return { entries, turnSeconds: { options: turn.options as DominoTurnSecondsOption[], default: turn.default as DominoTurnSecondsOption } }
}

export async function fetchDominoAccess(apiBaseUrl: string, fetchImpl: typeof fetch = fetch): Promise<DominoAccessResult> {
  try {
    const response = await fetchImpl(`${apiBaseUrl}/api/games/domino/access`, { method: 'GET', credentials: 'include', cache: 'no-store' })
    if (response.status === 401) return { status: 'unauthenticated' }
    if (response.status === 403) return { status: 'forbidden' }
    if (response.status === 404) return { status: 'unavailable' }
    if (response.status !== 200) return { status: 'denied' }
    const body = (await response.json()) as { ok?: unknown; access?: unknown; creationOptions?: unknown }
    if (body.ok !== true || body.access !== 'granted') return { status: 'denied' }
    const creationOptions = parseDominoCreationOptions(body.creationOptions)
    return creationOptions === null ? { status: 'denied' } : { status: 'granted', creationOptions }
  } catch {
    // Мрежова грешка → fail closed.
    return { status: 'denied' }
  }
}

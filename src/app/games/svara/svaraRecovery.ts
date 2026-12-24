// Свара — възстановяване на конкретния мач след прекъсване (клиент).
//
// Два малки, чисти и тестваеми помощника; никакви игрови правила, срокове, ботове или финанси.
//
//  1) Маркер „този браузър е имал започнат мач“ (localStorage, ключ pika.svaraRecovery.v1).
//     Сървърът праща snapshot на приключилия мач на участника при ВСЯКА нова връзка до изричното му затваряне
//     („Към лобито“) или до края на задържането (10 мин). Клиентът обаче не бива да отваря резултат при обикновен
//     вход: отваря го само ако ТОЗИ браузър е виждал същия мач като започнат (маркерът е за същия профил и същия
//     matchId). Маркерът се трие при изрично напускане и след срока; чужд профил или друг мач никога не съвпада.
//
//  2) Диагностика `[svara-recovery]`: ограничен (честота) запис на прекъсването и възстановяването — причина за
//     прекъсване, опит, резултат и причина при неуспех. Само в конзолата; без профил, имена, URL и токени.

export const SVARA_RECOVERY_MARKER_KEY = 'pika.svaraRecovery.v1'
/**
 * Колко дълго маркерът е годен след последното виждане на мача като започнат. Мачът може да продължи дълго, докато
 * играчът е извън връзка (бот), а сървърът пази резултата още 10 мин след края — затова срокът не е вързан за дължината
 * на мача, а е предпазен таван (24 ч). Маркерът е за конкретен matchId: сам по себе си никога не отваря нищо — трябва
 * сървърът да е изпратил приключилия мач на същия участник (т.е. да е в задържането и да не е затворен изрично).
 */
export const SVARA_RECOVERY_MARKER_TTL_MS = 24 * 3_600_000
/** Подновяването на непроменен маркер не е по-често от това: хранилището не се чете и пише на всеки ход. */
export const SVARA_RECOVERY_MARKER_REFRESH_MS = 10 * 60_000

export type SvaraRecoveryStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

type StoredMarker = { matchId: string; profileId: string; at: number }

export type SvaraRecoveryMarker = {
  /** Този браузър вижда мача като започнат (участник): запомня го или подновява срока. */
  remember: (matchId: string, profileId: string) => void
  /** true — маркерът е за ТОЗИ профил и ТОЗИ мач и не е изтекъл. Изтекъл/чужд профил се изхвърля. */
  matches: (matchId: string, profileId: string) => boolean
  /** Изрично напускане/отказ: трие маркера (само ако е за този мач, ако е даден matchId). */
  clear: (matchId?: string) => void
}

function defaultStorage(): SvaraRecoveryStorage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null }
}

function parse(raw: string | null): StoredMarker | null {
  if (raw === null) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) return null
    const { matchId, profileId, at } = value as Record<string, unknown>
    if (typeof matchId !== 'string' || matchId === '' || matchId.length > 80) return null
    if (typeof profileId !== 'string' || profileId === '' || profileId.length > 80) return null
    if (typeof at !== 'number' || !Number.isFinite(at)) return null
    return { matchId, profileId, at }
  } catch { return null }
}

export function createSvaraRecoveryMarker(deps: { now?: () => number; getStorage?: () => SvaraRecoveryStorage | null } = {}): SvaraRecoveryMarker {
  const now = deps.now ?? (() => Date.now())
  const getStorage = deps.getStorage ?? defaultStorage
  // Без достъпно хранилище маркерът живее само в паметта на страницата (презареждане → няма маркер → обикновен вход).
  let memory: StoredMarker | null = null

  function read(): StoredMarker | null {
    const storage = getStorage()
    if (storage === null) return memory
    try { return parse(storage.getItem(SVARA_RECOVERY_MARKER_KEY)) } catch { return memory }
  }
  function write(marker: StoredMarker): void {
    memory = marker
    const storage = getStorage()
    if (storage === null) return
    try { storage.setItem(SVARA_RECOVERY_MARKER_KEY, JSON.stringify(marker)) } catch { /* без памет — само за тази страница */ }
  }
  function erase(): void {
    memory = null
    const storage = getStorage()
    if (storage === null) return
    try { storage.removeItem(SVARA_RECOVERY_MARKER_KEY) } catch { /* без значение */ }
  }

  return {
    remember(matchId, profileId) {
      if (matchId === '' || profileId === '') return
      const at = now()
      // Горещият път (всеки ход): свеж запис за същия мач в паметта → без четене и без запис на хранилището.
      if (memory !== null && memory.matchId === matchId && memory.profileId === profileId
        && at >= memory.at && at - memory.at < SVARA_RECOVERY_MARKER_REFRESH_MS) return
      const current = read()
      if (current !== null && current.matchId === matchId && current.profileId === profileId
        && at >= current.at && at - current.at < SVARA_RECOVERY_MARKER_REFRESH_MS) return
      write({ matchId, profileId, at })
    },
    matches(matchId, profileId) {
      const current = read()
      if (current === null) return false
      if (now() - current.at > SVARA_RECOVERY_MARKER_TTL_MS || current.at > now() + 60_000) { erase(); return false }
      if (current.profileId !== profileId) { erase(); return false }
      return current.matchId === matchId
    },
    clear(matchId) {
      if (matchId !== undefined) {
        const current = read()
        if (current !== null && current.matchId !== matchId) return
      }
      erase()
    },
  }
}

/**
 * Решение при snapshot на приключил мач за участника (чисто; вика се само при phase === 'finished').
 *  - 'open'    — отвори резултата на този мач (навигация към Свара);
 *  - 'handled' — вече е на екрана „Свара“ → само се отбелязва, че не е нужно отваряне;
 *  - 'skip'    — нищо (обикновен вход без маркер, друг профил/мач, изрично затворен, друга активна игра/мач).
 */
export function decideRecoveredFinishedOpen(input: {
  /** Маркерът е за същия профил и същия мач и не е изтекъл. */
  marked: boolean
  /** Мачът е изрично напуснат/затворен или вече отворен/обработен от тази страница. */
  dismissedOrHandled: boolean
  onSvaraScreen: boolean
  /** Участникът е в друга игра (Белот/Ludo/зрител) или друга активна/чакаща маса на Свара — старият резултат не я прекъсва. */
  otherActivity: boolean
}): 'open' | 'handled' | 'skip' {
  if (!input.marked || input.dismissedOrHandled) return 'skip'
  if (input.onSvaraScreen) return 'handled'
  if (input.otherActivity) return 'skip'
  return 'open'
}

// ─── Диагностика ────────────────────────────────────────────────────────────

export type SvaraRecoveryEvent =
  | 'outage_begin'      // връзката е затворена/изоставена докато играем (cause: close|abandon:<причина>)
  | 'socket_open'       // нов socket е отворен в контекст на Свара
  | 'resync_begin'      // започнато е потвърждаване на мача (по новата връзка)
  | 'resolved'          // мачът е потвърден от сървъра (outageMs, attempts)
  | 'dismissed'         // сървърът отказа/затвори мача (code) — изгледът е изчистен
  | 'result_opened'     // приключилият мач е отворен по маркера (при връзка в лобито)
  | 'unresolved'        // потвърждаването още не е приключило след срока (stage)

export type SvaraRecoveryDiagnostics = {
  record: (event: SvaraRecoveryEvent, detail?: Record<string, string | number | boolean | null>) => void
}

const SVARA_RECOVERY_LOG_LINES_PER_MINUTE = 40

export function createSvaraRecoveryDiagnostics(deps: { now?: () => number; write?: (line: string) => void } = {}): SvaraRecoveryDiagnostics {
  const now = deps.now ?? (() => Date.now())
  const write = deps.write ?? ((line: string) => console.info(line))
  let windowStartedAt = now()
  let written = 0
  let suppressed = 0
  return {
    record(event, detail) {
      try {
        const current = now()
        if (current - windowStartedAt >= 60_000) {
          if (suppressed > 0) write(`[svara-recovery] ${JSON.stringify({ suppressed })}`)
          windowStartedAt = current
          written = 0
          suppressed = 0
        }
        if (written >= SVARA_RECOVERY_LOG_LINES_PER_MINUTE) { suppressed += 1; return }
        written += 1
        // Само ограничени скаларни стойности (без вложени обекти/дълги низове).
        const safe: Record<string, string | number | boolean | null> = {}
        for (const [key, value] of Object.entries(detail ?? {})) {
          safe[key] = typeof value === 'string' ? value.slice(0, 60) : value
        }
        write(`[svara-recovery] ${JSON.stringify({ evt: event, ...safe })}`)
      } catch { /* диагностиката никога не пречи на играта */ }
    },
  }
}

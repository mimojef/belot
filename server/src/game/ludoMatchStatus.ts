// B3 — авторитетна проверка на мач на „Човече“ по matchId (net-recovery S1Б; ARCHITECTURE A§8.2).
//
// Само ЧЕТЕНЕ. Модулът няма достъп до runtime-а за запис: получава готови, прочетени от извикващия
// стойности (map lookup в ludoMatchRuntime.getMatch + най-много една заявка по първичен ключ в
// ludo_room_matches) и връща отговор. Не вика reconnect()/disconnect()/leave(), не пипа profileToMatch,
// таймери, ledger или статистика и никога не присъжда победа.
//
// Правомощия: изисква удостоверена връзка (profileId) и заявителят да е в ОФИЦИАЛНИЯ ростер на мача
// (players_json в ludo_room_matches — не match.players, от който напусналите отпадат). Липсващ мач, липса
// на профил, не-участник, превишен лимит и грешка в БД дават ЕДНАКЪВ отговор `unknown` (без оракул за
// изброяване). Отговорът не съдържа ростер, цветове, ходове, залози или чужди идентификатори.

export type LudoMatchStatusState = 'active' | 'left' | 'ended' | 'pending' | 'unknown'

export type LudoMatchStatusResult = {
  state: LudoMatchStatusState
  /** Само при `ended` и само към участник (заявителят е участник по конструкция). */
  winnerProfileId?: string | null
  /** Само при `ended` с записано приключване (ms от епохата). */
  finishedAt?: number | null
}

/** Прочетеното от runtime-а (map lookup). Липсва → null. */
export type LudoMatchStatusRuntimeView = {
  status: 'in_progress' | 'finished'
  leftColors: readonly string[]
  winnerColor: string | null
}

/** Прочетеното от ludo_room_matches (една заявка по първичен ключ). */
export type LudoMatchStatusRecordView = {
  status: 'playing' | 'finished'
  players: ReadonlyArray<{ profileId: string; color: string }>
  winnerProfileId: string | null
  /** ms от епохата; null — няма запис за приключване. */
  finishedAtMs: number | null
}

export type LudoMatchStatusInput = {
  /** Профилът на удостоверената връзка; null → не е удостоверена. */
  profileId: string | null
  runtime: LudoMatchStatusRuntimeView | null
  /** null — няма запис; 'error' — грешка при четене. */
  record: LudoMatchStatusRecordView | null | 'error'
}

export const LUDO_MATCH_STATUS_UNKNOWN: LudoMatchStatusResult = Object.freeze({ state: 'unknown' }) as LudoMatchStatusResult

export function resolveLudoMatchStatus(input: LudoMatchStatusInput): LudoMatchStatusResult {
  if (input.profileId === null || input.profileId === '') return LUDO_MATCH_STATUS_UNKNOWN
  if (input.record === null || input.record === 'error') return LUDO_MATCH_STATUS_UNKNOWN
  const record = input.record
  const me = record.players.find((player) => player.profileId === input.profileId)
  if (me === undefined) return LUDO_MATCH_STATUS_UNKNOWN

  const runtime = input.runtime
  if (runtime !== null) {
    if (runtime.status === 'finished') {
      const winner = runtime.winnerColor === null
        ? record.winnerProfileId
        : record.players.find((player) => player.color === runtime.winnerColor)?.profileId ?? record.winnerProfileId
      return { state: 'ended', winnerProfileId: winner ?? null, finishedAt: record.finishedAtMs }
    }
    return runtime.leftColors.includes(me.color) ? { state: 'left' } : { state: 'active' }
  }

  if (record.status === 'finished') return { state: 'ended', winnerProfileId: record.winnerProfileId, finishedAt: record.finishedAtMs }
  // Runtime-ът няма мача, а базата казва „играе се“ (финал в уреждане/задържане) — не е „приключил“.
  return { state: 'pending' }
}

// ─── Лимит по връзка ────────────────────────────────────────────────────────────

export const LUDO_MATCH_STATUS_BURST = 3
export const LUDO_MATCH_STATUS_PER_MINUTE = 6
/** Горна граница на записите (връзки) — при преливане най-старите се изхвърлят. */
export const LUDO_MATCH_STATUS_LIMITER_MAX_ENTRIES = 4_096

export type LudoMatchStatusRateLimiter = {
  /** true → има жетон (заявката се обработва); false → отговор `unknown` без работа. */
  tryTake: (connectionId: string) => boolean
  /** Освобождава записа при затваряне на връзката. */
  forget: (connectionId: string) => void
  size: () => number
}

export function createLudoMatchStatusRateLimiter(options: {
  now?: () => number
  burst?: number
  perMinute?: number
  maxEntries?: number
} = {}): LudoMatchStatusRateLimiter {
  const now = options.now ?? Date.now
  const burst = options.burst ?? LUDO_MATCH_STATUS_BURST
  const perMs = (options.perMinute ?? LUDO_MATCH_STATUS_PER_MINUTE) / 60_000
  const maxEntries = options.maxEntries ?? LUDO_MATCH_STATUS_LIMITER_MAX_ENTRIES
  const buckets = new Map<string, { tokens: number; at: number }>()

  return {
    tryTake(connectionId) {
      const current = now()
      const existing = buckets.get(connectionId)
      let tokens = burst
      if (existing !== undefined) {
        tokens = Math.min(burst, existing.tokens + Math.max(0, current - existing.at) * perMs)
        buckets.delete(connectionId) // подновява реда (Map пази реда на вмъкване → най-старите са първи)
      }
      const allowed = tokens >= 1
      buckets.set(connectionId, { tokens: allowed ? tokens - 1 : tokens, at: current })
      while (buckets.size > maxEntries) {
        const oldest = buckets.keys().next().value
        if (oldest === undefined) break
        buckets.delete(oldest)
      }
      return allowed
    },
    forget(connectionId) {
      buckets.delete(connectionId)
    },
    size: () => buckets.size,
  }
}

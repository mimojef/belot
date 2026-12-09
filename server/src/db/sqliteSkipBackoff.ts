// Етап 9Д.5 — неблокиращ backoff за периодична задача, пропусната при SQLite
// lock. Никога не чака: само казва дали тикът трябва да се пропусне.
// Закъснение между опитите след N поредни неуспеха: base·2^(N-1), най-много max
// (5 s → 10 s → 20 s → 30 s). Успехът нулира серията. Само в паметта.
export type SkipBackoff = {
  /** true → пропусни този тик (не докосвай базата). */
  shouldSkip(): boolean
  onFailure(): void
  onSuccess(): void
  state(): { consecutiveFailures: number; retryInMs: number }
}

export function createSkipBackoff(options: { baseMs: number; maxMs: number; now?: () => number; toleranceMs?: number }): SkipBackoff {
  const now = options.now ?? Date.now
  // толеранс за неточността на таймера (тик на ~base ms не бива да се пропуска)
  const toleranceMs = options.toleranceMs ?? 250
  let consecutiveFailures = 0
  let nextAttemptAtMs = 0
  return {
    shouldSkip() {
      return consecutiveFailures > 0 && now() + toleranceMs < nextAttemptAtMs
    },
    onFailure() {
      consecutiveFailures += 1
      const delay = Math.min(options.maxMs, options.baseMs * 2 ** (consecutiveFailures - 1))
      nextAttemptAtMs = now() + delay
    },
    onSuccess() {
      consecutiveFailures = 0
      nextAttemptAtMs = 0
    },
    state() {
      return { consecutiveFailures, retryInMs: consecutiveFailures === 0 ? 0 : Math.max(0, nextAttemptAtMs - now()) }
    },
  }
}

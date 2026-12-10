import { randomUUID } from 'node:crypto'
import { svaraEpochNow, type SvaraDeadline, type SvaraDeadlineKind } from './svaraDeadlines.js'
export { SVARA_TURN_MS, SVARA_JOIN_MS, SVARA_PRESENCE_WAIT_MS, SVARA_DEAL_ENTRY_ANIMATION_MS, SVARA_DEAL_CARD_ANIMATION_MS,
  SVARA_DEAL_CARDS_PER_PLAYER, svaraDealingAnimationMs, type SvaraDeadline, type SvaraDeadlineKind } from './svaraDeadlines.js'
import type { SvaraPublicTable } from '../protocol/svaraSnapshotProtocol.js'
import type { SvaraMatchRuntime, SvaraSystemCommand } from './svaraMatchRuntime.js'
import { SvaraPersistenceError } from './svaraPersistence.js'
import { safeInvokeTimingHook, type MainThreadTimingHook } from '../../../monitoring/mainThreadTimingMetrics.js'

export interface SvaraClock {
  /** Monotonic epoch milliseconds, also suitable for client deadline display. */
  now(): number
  schedule(callback: () => void, delayMs: number): () => void
  defer(callback: () => void): () => void
}

type Entry = SvaraDeadline & { cancel: () => void }

/**
 * Етап 9Д.6: повторен опит за системна команда, чийто запис е пропаднал
 * (SvaraPersistenceError 'write-failed'): ЕДИН чакащ retry на мач, backoff
 * 0,5 → 1 → 2 → 4 → 8 → 15 s (таван), без блокиращо чакане (системните записи
 * са с busy_timeout 0 за самия запис). Само по тези константи — без други таймери.
 */
export const SVARA_SYSTEM_RETRY_BASE_MS = 500
export const SVARA_SYSTEM_RETRY_MAX_MS = 15_000
/** Ограничено логване: първата грешка и после на всеки 20-и неуспешен опит. */
const SVARA_SYSTEM_RETRY_LOG_EVERY = 20
export function svaraSystemRetryDelayMs(attempt: number): number {
  return Math.min(SVARA_SYSTEM_RETRY_MAX_MS, SVARA_SYSTEM_RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1))
}

function realClock(): SvaraClock {
  return createSvaraRealClock()
}

// Реалният часовник; по избор с Phase 0B timing hook за sync callback-ите на
// таймерите ('svaraDeadline' за schedule, 'svaraContinuation' за defer).
// Без hook поведението е идентично с досегашния realClock().
export function createSvaraRealClock(onTiming?: MainThreadTimingHook): SvaraClock {
  const timed = (label: string, callback: () => void): (() => void) => {
    if (!onTiming) return callback
    return () => {
      const startedAt = performance.now()
      try {
        callback()
      } finally {
        safeInvokeTimingHook(onTiming, label, performance.now() - startedAt)
      }
    }
  }
  return {
    now: svaraEpochNow,
    schedule(callback, delay) {
      const handle = setTimeout(timed('svaraDeadline', callback), delay)
      handle.unref()
      return () => clearTimeout(handle)
    },
    defer(callback) {
      const handle = setImmediate(timed('svaraContinuation', callback))
      handle.unref()
      return () => clearImmediate(handle)
    },
  }
}

/** The single server owner of deadlines and deterministic progression.
 * All mutations go through the existing runtime/engine, synchronously.
 * At the deadline, expiry wins: sync() runs before a newly received command,
 * independent of whether Node has dispatched its timer callback yet. */
export function createSvaraLifecycle(runtime: SvaraMatchRuntime, deps: {
  clock?: SvaraClock
  onChange: (matchId: string, before: SvaraPublicTable) => void
  onError?: (cause: unknown) => void
  /** Етап 9Д.6: мачът е продължил след серия неуспешни системни записи (един ред при възстановяване). */
  onSystemRetryRecovered?: (info: { matchId: string; failures: number; durationMs: number }) => void
}) {
  const clock = deps.clock ?? realClock()
  const namespace = randomUUID()
  const schedules = new Map<string, Map<SvaraDeadlineKind, Entry>>()
  const continuations = new Map<string, () => void>()
  const running = new Set<string>()
  // Етап 9Д.6: най-много ЕДИН чакащ retry на мач; серията неуспехи се нулира при успех.
  const retries = new Map<string, () => void>()
  const failureStreaks = new Map<string, { failures: number; sinceMs: number }>()
  let stopped = false

  function cancelRetry(matchId: string): void {
    retries.get(matchId)?.()
    retries.delete(matchId)
  }
  /** true → записът е пропаднал и е уместен повторен опит (сигурно или неясно неуспешен запис). */
  function isRetriable(cause: unknown): boolean {
    return cause instanceof SvaraPersistenceError && cause.code === 'write-failed'
  }
  function scheduleRetry(matchId: string, cause: unknown): void {
    if (stopped || !isRetriable(cause) || retries.has(matchId) || !runtime.hasMatch(matchId)) return
    const streak = failureStreaks.get(matchId) ?? { failures: 0, sinceMs: clock.now() }
    streak.failures += 1
    failureStreaks.set(matchId, streak)
    const delay = svaraSystemRetryDelayMs(streak.failures)
    const cancel = clock.schedule(() => {
      // Остарял retry (отменен/заменен) не прави нищо; актуалността се определя
      // от ТЕКУЩОТО състояние в sync() — няма запомнени команди.
      if (retries.get(matchId) !== cancel) return
      retries.delete(matchId)
      if (stopped || !runtime.hasMatch(matchId)) { failureStreaks.delete(matchId); return }
      try { sync(matchId) } catch (retryCause) {
        const current = failureStreaks.get(matchId)
        if (current && current.failures % SVARA_SYSTEM_RETRY_LOG_EVERY === 0) deps.onError?.(retryCause)
        if (!isRetriable(retryCause)) failureStreaks.delete(matchId) // друга грешка → без безкраен цикъл
      }
    }, delay)
    retries.set(matchId, cancel)
  }
  function noteSuccess(matchId: string): void {
    cancelRetry(matchId)
    const streak = failureStreaks.get(matchId)
    if (!streak) return
    failureStreaks.delete(matchId)
    try { deps.onSystemRetryRecovered?.({ matchId, failures: streak.failures, durationMs: clock.now() - streak.sinceMs }) } catch { /* диагностика */ }
  }

  function clear(matchId: string) {
    for (const entry of schedules.get(matchId)?.values() ?? []) entry.cancel()
    schedules.delete(matchId)
    cancelRetry(matchId)
    failureStreaks.delete(matchId)
  }

  function refresh(matchId: string): void {
    if (stopped || !runtime.hasMatch(matchId)) { clear(matchId); return }
    if (runtime.isMatchFinished(matchId)) {
      clear(matchId)
      continuations.get(matchId)?.()
      continuations.delete(matchId)
      return
    }
    const wanted = new Map(runtime.getDeadlinesForServer(matchId).map((deadline) => [deadline.kind, deadline]))
    const entries = schedules.get(matchId) ?? new Map<SvaraDeadlineKind, Entry>()
    for (const [kind, entry] of entries) {
      if (wanted.get(kind)?.generation !== entry.generation) { entry.cancel(); entries.delete(kind) }
    }
    for (const [kind, target] of wanted) {
      if (entries.has(kind)) continue // look, retry, reconnect and other viewers never reset a deadline
      const entry: Entry = { ...target, cancel: () => {} }
      entries.set(kind, entry)
      const fire = () => {
        if (stopped || schedules.get(matchId)?.get(kind) !== entry) return
        if (clock.now() < entry.deadlineAt) { entry.cancel = clock.schedule(fire, entry.deadlineAt - clock.now()); return }
        try { sync(matchId) } catch (cause) { deps.onError?.(cause) }
      }
      entry.cancel = clock.schedule(fire, Math.max(0, entry.deadlineAt - clock.now()))
    }
    if (entries.size) schedules.set(matchId, entries)
    else schedules.delete(matchId)
  }

  function due(matchId: string): Entry | undefined {
    return [...schedules.get(matchId)?.values() ?? []].filter((entry) => clock.now() >= entry.deadlineAt)
      .sort((a, b) => a.deadlineAt - b.deadlineAt || a.generation - b.generation)[0]
  }

  function system(matchId: string, command: SvaraSystemCommand, commandId: string): void {
    const before = runtime.getPublicTable(matchId)
    // 9Д.6: системните записи не чакат синхронно за чужд lock (грешката → retry с backoff).
    runtime.executeSystemCommand(matchId, commandId, command, { nonBlocking: true })
    refresh(matchId)
    // Етап 13.3: командата вече е записана — грешка в публикуването не спира
    // веригата (останалите стъпки и continuation). Записът по-горе не е в този
    // try, а fail-stop на SQLite (9Д) излиза извън стека и не може да се хване.
    try { deps.onChange(matchId, before) } catch (cause) { deps.onError?.(cause) }
  }

  function sync(matchId: string): void {
    if (stopped || running.has(matchId) || !runtime.hasMatch(matchId)) return
    // An incoming packet may flush overdue work before a scheduled yield.
    continuations.get(matchId)?.()
    continuations.delete(matchId)
    running.add(matchId)
    try {
      runSteps(matchId)
      noteSuccess(matchId)
    } catch (cause) {
      scheduleRetry(matchId, cause)
      throw cause
    } finally { running.delete(matchId) }
  }

  function runSteps(matchId: string): void {
    for (let step = 0; step < 16; step++) {
      refresh(matchId) // semantic fence: discard callbacks from an old actor/phase/wait owner
      const expired = due(matchId)
      if (expired) {
        let command: SvaraSystemCommand
        if (expired.kind === 'turn') command = { type: 'turn-timeout', playerId: expired.playerId!, roundId: expired.roundId!, actionVersion: expired.actionVersion }
        else if (expired.kind === 'dealing') command = { type: 'finish-dealing', roundId: expired.roundId! }
        else if (expired.kind === 'svara-joining') command = { type: 'close-svara-joining', roundId: expired.roundId! }
        else if (expired.kind === 'reveal-choice') command = { type: 'expire-reveal-choice', roundId: expired.roundId! }
        else if (expired.kind === 'reveal-display') command = { type: 'close-reveal-display', roundId: expired.roundId! }
        else if (expired.kind === 'showdown-display') command = { type: 'advance-showdown-display', roundId: expired.roundId! }
        else if (expired.kind === 'payout-display') command = { type: 'close-payout-display', roundId: expired.roundId! }
        else if (expired.kind === 'absence-limit') command = { type: 'absence-limit-expired', playerId: expired.playerId! }
        else command = { type: 'finish-presence-wait', winnerId: expired.playerId }
        // IDs have their own system namespace. Failed transitions retain the
        // expired record: a retry cannot silently grant another 15s/5min.
        system(matchId, command, `${namespace}:timer:${expired.generation}`)
        continue
      }
      const command = runtime.getAutomaticCommand(matchId)
      if (!command) return
      system(matchId, command, `${namespace}:progress:${runtime.getMatchRevision(matchId)}`)
    }
    refresh(matchId)
    if (due(matchId) || runtime.getAutomaticCommand(matchId)) {
      continuations.set(matchId, clock.defer(() => {
        continuations.delete(matchId)
        try { sync(matchId) } catch (cause) { deps.onError?.(cause) }
      }))
    }
  }

  return {
    sync, refresh,
    timing(matchId: string) {
      const serverNow = clock.now()
      return { type: 'svara_match_timing' as const, matchId, revision: runtime.getMatchRevision(matchId), serverNow,
        // Бюджетът за отсъствие се показва по местата от snapshot-а (absenceDeadlineAt), не тук.
        deadlines: [...schedules.get(matchId)?.values() ?? []].filter((entry) => entry.kind !== 'absence-limit').map((entry) => ({ kind: entry.kind,
          deadlineAt: entry.deadlineAt, remainingMs: Math.max(0, entry.deadlineAt - serverNow), playerId: entry.playerId })) }
    },
    exportDeadlines(matchId: string): SvaraDeadline[] {
      return [...schedules.get(matchId)?.values() ?? []].map(({ cancel: _cancel, ...data }) => ({ ...data }))
    },
    shutdown() {
      stopped = true
      for (const matchId of schedules.keys()) clear(matchId)
      for (const cancel of continuations.values()) cancel()
      continuations.clear()
      for (const cancel of retries.values()) cancel()
      retries.clear()
      failureStreaks.clear()
    },
  }
}

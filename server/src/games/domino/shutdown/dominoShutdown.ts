// Домино — КОНТРОЛИРАНО СПИРАНЕ (Етап 4Д): затваря приема, безопасно довършва започнатите операции по трайно записване, отменя таймерите и
// повторенията и записва маркера `stoppedAt` за активните мачове — без промяна на ревизията и на `savedAt`. Само изолирана тестова среда:
// не е свързано със SIGTERM и общото спиране на Pika.bg (това е задача на интеграцията — Етап 5).
//
// РЕД (раздел 31 на docs/domino-architecture.md):
//  1. `beginStop` на runtime: приемът на нови мачове и команди е затворен, всички игрови таймери и планирани повторения са отменени, времето е
//     замразено в момента `stoppedAt` — от този миг runtime не може да запише нищо по свое решение;
//  2. `settleForStop`: неясните записи (COMMIT) се проверяват (ревизия + контролна сума) — записан кандидат се приема, незаписан отпада; повторения
//     и компенсации НЕ се планират;
//  3. маркерите: ЕДНА транзакция на store-а за всички мачове (`markStopped`: snapshot и контролната сума се обновяват в един оператор, ревизията и
//     `savedAt` не се променят). Игровото време се запазва точно: за чист мач `stoppedAt` е моментът на затварянето на приема; за блокиран запис или
//     неясен COMMIT — по-ранният момент на замразяване (`blockedSince`), за да не се изразходва оставащото време през периода на блокирането;
//  4. маркер НЕ се слага върху непотвърдена или остаряла ревизия (`expectedRevision` = ревизията в паметта СЛЕД проверката; store-ът отказва при
//     различна ревизия и при чакащ неясен кандидат). Недоказан неясен COMMIT → мачът остава без маркер (следващият старт го възстановява по `savedAt`);
//  5. неуспешен запис на маркер → автоматично възстановяване по `savedAt` при следващия старт; НИКОГА анулиране;
//  6. ограничено време (`maxStopMs`): повторенията са неблокиращи (таймер на scheduler-а), с кратък backoff; след изтичането спирането приключва с
//     `partial` — без безкрайно чакане за недостъпна база;
//  7. идемпотентност: повторен stop/SIGTERM връща същия Promise; след края няма нито таймери, нито записи.
// Непредадените крайни резултати и outbox събитията не се пипат (не се маркират като доставени, не се изтриват).
import { performance } from 'node:perf_hooks'
import type { DominoRuntimeStopEntry } from '../runtime/index.js'
import {
  DOMINO_SHUTDOWN_DEFAULT_LIMITS,
  DOMINO_SHUTDOWN_LIMIT_BOUNDS,
  DOMINO_SHUTDOWN_RETRY_DELAYS_MS,
  type DominoShutdown,
  type DominoShutdownDependencies,
  type DominoShutdownLimits,
  type DominoShutdownMatchOutcome,
  type DominoShutdownMatchReport,
  type DominoShutdownOptions,
  type DominoShutdownRecovery,
  type DominoShutdownReport,
  type DominoShutdownRuntime,
  type DominoShutdownScheduler,
  type DominoShutdownState,
  type DominoShutdownStore,
} from './dominoShutdownTypes.js'

export class DominoShutdownError extends Error {
  constructor(readonly code: 'invalid-config', message: string) {
    super(message)
    this.name = 'DominoShutdownError'
  }
}

const OPTION_KEYS: readonly string[] = ['limits', 'stopFirst']
const DEPENDENCY_KEYS: readonly string[] = ['runtime', 'store', 'recovery', 'scheduler', 'now']
const RUNTIME_METHODS = ['beginStop', 'settleForStop', 'getStopManifest', 'stop', 'listUndeliveredResults'] as const
/** Колко пъти ревизията в хранилището може да се окаже различна от тази в паметта (напр. неясен кандидат, записан междувременно), преди мачът да остане без маркер. */
const MAX_CONFLICTS = 3

class DominoShutdownController implements DominoShutdown {
  readonly #runtime: DominoShutdownRuntime
  readonly #store: DominoShutdownStore
  readonly #scheduler: DominoShutdownScheduler
  readonly #recovery: DominoShutdownRecovery
  readonly #now: () => number
  readonly #limits: DominoShutdownLimits
  readonly #stopFirst: ReadonlyArray<{ stop(): void }>
  #state: DominoShutdownState = 'running'
  #promise: Promise<DominoShutdownReport> | null = null
  #resolve: ((report: DominoShutdownReport) => void) | null = null
  #report: DominoShutdownReport | null = null
  #startedMs = 0
  #stoppedAt = 0
  #began = false
  #wake: { handle: unknown; viaTimer: boolean } | null = null
  #attempts = 0
  #retryIndex = 0
  #conflicts = new Map<string, number>()
  #final = new Map<string, DominoShutdownMatchReport>()
  #settled = { written: 0, notWritten: 0, unknown: 0, faulted: 0 }
  #lastManifest: readonly DominoRuntimeStopEntry[] = []
  /** Манифестът се обновява само докато има неясни кандидати (само те могат да се променят след затварянето на приема) — без O(n) работа на всяка порция. */
  #needsRefresh = true
  /** Мачовете, опитани в текущия проход по порции: незавършил мач (конфликт, неясен кандидат) не блокира останалите — минава в края на реда (R6). */
  #tried = new Set<string>()
  #error: string | null = null

  constructor(dependencies: DominoShutdownDependencies, options: DominoShutdownOptions) {
    if (typeof dependencies !== 'object' || dependencies === null) throw new DominoShutdownError('invalid-config', 'dependencies: expected an object')
    if (Object.keys(dependencies).some((key) => !DEPENDENCY_KEYS.includes(key))) throw new DominoShutdownError('invalid-config', 'dependencies: unexpected field')
    const runtime = dependencies.runtime as unknown as Record<string, unknown> | undefined
    if (typeof runtime !== 'object' || runtime === null || RUNTIME_METHODS.some((name) => typeof runtime[name] !== 'function')) throw new DominoShutdownError('invalid-config', 'dependencies.runtime: missing runtime methods')
    const store = dependencies.store as unknown as Record<string, unknown> | undefined
    if (typeof store !== 'object' || store === null || typeof store.markStopped !== 'function') throw new DominoShutdownError('invalid-config', 'dependencies.store: missing markStopped')
    const recovery = dependencies.recovery as unknown as Record<string, unknown> | undefined
    if (typeof recovery !== 'object' || recovery === null || typeof recovery.stop !== 'function') throw new DominoShutdownError('invalid-config', 'dependencies.recovery: the recovery module (with stop()) is mandatory')
    const scheduler = dependencies.scheduler as unknown as Record<string, unknown> | undefined
    if (typeof scheduler !== 'object' || scheduler === null || ['setTimer', 'clearTimer', 'setImmediate', 'clearImmediate'].some((name) => typeof scheduler[name] !== 'function')) throw new DominoShutdownError('invalid-config', 'dependencies.scheduler: missing scheduler methods')
    if (dependencies.now !== undefined && typeof dependencies.now !== 'function') throw new DominoShutdownError('invalid-config', 'dependencies.now: expected a function')
    if (typeof options !== 'object' || options === null || Object.keys(options).some((key) => !OPTION_KEYS.includes(key))) throw new DominoShutdownError('invalid-config', 'options: unexpected field')
    if (options.stopFirst !== undefined && (!Array.isArray(options.stopFirst) || options.stopFirst.some((item) => typeof item?.stop !== 'function'))) throw new DominoShutdownError('invalid-config', 'options.stopFirst: expected modules with stop()')
    this.#runtime = dependencies.runtime
    this.#store = dependencies.store
    this.#scheduler = dependencies.scheduler
    this.#recovery = dependencies.recovery
    this.#now = dependencies.now ?? ((): number => performance.now())
    this.#limits = readLimits(options.limits)
    this.#stopFirst = options.stopFirst ?? []
  }

  getState(): DominoShutdownState {
    return this.#state
  }

  getReport(): DominoShutdownReport | null {
    return this.#report
  }

  stop(): Promise<DominoShutdownReport> {
    if (this.#promise !== null) return this.#promise // повторен SIGTERM/stop: същият Promise, никакви допълнителни ефекти
    this.#state = 'stopping'
    this.#startedMs = this.#clock()
    this.#promise = new Promise<DominoShutdownReport>((resolve) => {
      this.#resolve = resolve
    })
    this.#step() // първата стъпка е синхронна: приемът се затваря веднага, без да се чака цикъл на event loop-а
    return this.#promise
  }

  // ── Стъпки ──

  #clock(): number {
    try {
      const value = this.#now()
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    } catch {
      return 0
    }
  }

  #elapsed(): number {
    return Math.max(0, this.#clock() - this.#startedMs)
  }

  #cancelWake(): void {
    const wake = this.#wake
    if (wake === null) return
    this.#wake = null
    try {
      if (wake.viaTimer) this.#scheduler.clearTimer(wake.handle)
      else this.#scheduler.clearImmediate(wake.handle)
    } catch {
      /* безвредно */
    }
  }

  /** Следваща стъпка: веднага (runtime е зает) или след кратка пауза; никога след изтичането на ограниченото време. Грешка на scheduler-а → край. */
  #schedule(immediate: boolean): void {
    this.#cancelWake()
    const remaining = this.#limits.maxStopMs - this.#elapsed()
    try {
      if (immediate) this.#wake = { handle: this.#scheduler.setImmediate(() => this.#step()), viaTimer: false }
      else {
        const delay = Math.max(0, Math.min(DOMINO_SHUTDOWN_RETRY_DELAYS_MS[Math.min(this.#retryIndex, DOMINO_SHUTDOWN_RETRY_DELAYS_MS.length - 1)]!, remaining))
        this.#retryIndex += 1
        this.#wake = { handle: this.#scheduler.setTimer(() => this.#step(), delay), viaTimer: true }
      }
    } catch {
      this.#finish('scheduler-failure')
    }
  }

  #step(): void {
    this.#wake = null
    if (this.#state !== 'stopping') return
    try {
      if (!this.#began && !this.#begin()) return
      const expired = this.#elapsed() >= this.#limits.maxStopMs
      const outcome = this.#writeMarkers()
      if (this.#pending().length === 0) return this.#finish(null)
      if (expired) return this.#finish(null, true)
      this.#schedule(outcome === 'more') // още неопитани порции → веднага (следващия цикъл); иначе кратка пауза (недостъпна база, неясен кандидат, конфликт)
    } catch (error) {
      // Спирането никога не хвърля: каквото не е записано, се възстановява по `savedAt` при следващия старт (без анулиране).
      this.#finish(error instanceof Error ? error.name : 'unexpected-error')
    }
  }

  /** Затваря приема и замразява времето. false — runtime е зает (вика се от критична секция): нова стъпка в следващия цикъл. */
  #begin(): boolean {
    this.#stopRecovery() // R5: ЗАДЪЛЖИТЕЛНО и първо — след затварянето на приема и финалния маркер възстановяването не може да записва
    for (const module of this.#stopFirst) {
      try {
        module.stop()
      } catch {
        /* спирането на помощен модул не пречи на основното */
      }
    }
    const begin = this.#runtime.beginStop()
    if (begin.status === 'busy') {
      if (this.#elapsed() >= this.#limits.maxStopMs) this.#finish('runtime-busy', true)
      else this.#schedule(true)
      return false
    }
    this.#began = true
    this.#stoppedAt = begin.stoppedAt
    return true
  }

  #stopRecovery(): void {
    try {
      this.#recovery.stop()
    } catch {
      /* възстановяването не може да попречи на спирането */
    }
  }

  #pending(): DominoRuntimeStopEntry[] {
    return this.#lastManifest.filter((entry) => !this.#final.has(entry.matchId))
  }

  /** Довършва неясните записи и записва маркерите на всички мачове, които още нямат окончателен изход, в ЕДНА транзакция на store-а. */
  #writeMarkers(): 'more' | 'wait' {
    if (this.#needsRefresh) {
      const settle = this.#runtime.settleForStop()
      this.#settled.written += settle.written
      this.#settled.notWritten += settle.notWritten
      this.#settled.unknown += settle.unknown
      this.#settled.faulted += settle.faulted
      this.#lastManifest = this.#runtime.getStopManifest()
      this.#needsRefresh = this.#lastManifest.some((entry) => entry.persistence === 'unconfirmed')
    }
    const markable = this.#pending().filter((entry) => entry.persistence !== 'unconfirmed')
    if (markable.length === 0) return 'wait'
    // Порция (R6): най-много `maxMarkersPerTransaction` мача в една транзакция; всеки мач се опитва веднъж на проход, незавършилите минават в края на реда.
    let fresh = markable.filter((entry) => !this.#tried.has(entry.matchId))
    if (fresh.length === 0) {
      this.#tried.clear()
      fresh = markable
    }
    const batch = fresh.slice(0, this.#limits.maxMarkersPerTransaction)
    for (const entry of batch) this.#tried.add(entry.matchId)
    const more = fresh.length > batch.length
    this.#attempts += 1
    const result = this.#store.markStopped(
      batch.map((entry) => ({ matchId: entry.matchId, expectedRevision: entry.revision, stoppedAt: entry.freezeAt ?? this.#stoppedAt })),
      this.#stoppedAt,
    )
    if (result.status === 'failed') {
      for (const entry of batch) this.#tried.delete(entry.matchId) // недостъпна база / неясен COMMIT на маркера: порцията се повтаря (операцията е идемпотентна) в ограниченото време
      return 'wait'
    }
    for (const item of result.entries) {
      const entry = batch.find((candidate) => candidate.matchId === item.matchId)
      if (entry === undefined) continue
      const frozenEarlier = entry.freezeAt !== null && entry.freezeAt < this.#stoppedAt
      const at = entry.freezeAt ?? this.#stoppedAt
      switch (item.status) {
        case 'marked': this.#settleMatch(entry, 'marked', at, item.revision, frozenEarlier); break
        case 'already-marked': this.#settleMatch(entry, 'already-marked', at, item.revision, frozenEarlier); break
        case 'closed': this.#settleMatch(entry, 'skipped-closed', null, null, frozenEarlier); break
        case 'not-found': this.#settleMatch(entry, 'skipped-missing', null, null, frozenEarlier); break
        case 'unreadable': this.#settleMatch(entry, 'skipped-unreadable', null, null, frozenEarlier); break
        case 'invalid-time': this.#settleMatch(entry, 'skipped-invalid-time', null, null, frozenEarlier); break
        case 'revision-conflict': {
          // Ревизията в хранилището е различна от тази в паметта (напр. неясен кандидат, записан междувременно): нова проверка; маркер върху остаряла ревизия НЕ се слага.
          const count = (this.#conflicts.get(entry.matchId) ?? 0) + 1
          this.#conflicts.set(entry.matchId, count)
          if (count >= MAX_CONFLICTS) this.#settleMatch(entry, 'skipped-conflict', null, entry.revision, frozenEarlier)
          break
        }
        case 'unconfirmed-pending': break // store-ът още пази неясен кандидат: нова проверка в следващата стъпка
      }
    }
    return more ? 'more' : 'wait'
  }

  #settleMatch(entry: DominoRuntimeStopEntry, outcome: DominoShutdownMatchOutcome, stoppedAt: number | null, revision: number | null, frozenEarlier: boolean): void {
    this.#final.set(entry.matchId, { matchId: entry.matchId, outcome, stoppedAt, revision: revision ?? entry.revision, frozenEarlier })
  }

  #finish(error: string | null, timedOut = false): void {
    if (this.#state === 'stopped') return
    this.#cancelWake()
    this.#stopRecovery() // идемпотентно: дори спирането да е приключило преди `beginStop` (напр. грешка на scheduler-а), възстановяването е спряно
    try {
      this.#runtime.stop() // идемпотентно: окончателно — нищо не може да пише след финалния маркер
    } catch {
      /* вече спрян */
    }
    const matches: DominoShutdownMatchReport[] = []
    const timeout = timedOut || this.#elapsed() >= this.#limits.maxStopMs
    for (const entry of this.#lastManifest) {
      const done = this.#final.get(entry.matchId)
      if (done !== undefined) matches.push(done)
      else {
        // Без маркер: неясен COMMIT, който не се доказа, или недостъпна база до края на времето → възстановяване по `savedAt`.
        const outcome: DominoShutdownMatchOutcome = entry.persistence === 'unconfirmed' ? 'skipped-unconfirmed' : 'skipped-unavailable'
        matches.push({ matchId: entry.matchId, outcome, stoppedAt: null, revision: entry.revision, frozenEarlier: entry.freezeAt !== null && entry.freezeAt < this.#stoppedAt })
      }
    }
    const skipped = matches.filter((item) => item.outcome !== 'marked' && item.outcome !== 'already-marked').length
    const undelivered = this.#safeUndelivered()
    const report: DominoShutdownReport = Object.freeze({
      status: skipped === 0 && error === null ? 'complete' as const : 'partial' as const,
      stoppedAt: this.#stoppedAt, timedOut: timeout && skipped > 0, elapsedMs: this.#elapsed(), attempts: this.#attempts, settled: Object.freeze({ ...this.#settled }),
      marked: matches.length - skipped, skipped, active: matches.length, undeliveredResults: undelivered, error: error ?? this.#error, matches: Object.freeze(matches),
    })
    this.#report = report
    this.#state = 'stopped'
    this.#resolve?.(report)
    this.#resolve = null
  }

  #safeUndelivered(): number {
    try {
      return this.#runtime.listUndeliveredResults().length
    } catch {
      return 0
    }
  }
}

function readLimits(input: Partial<DominoShutdownLimits> | undefined): DominoShutdownLimits {
  const limits: DominoShutdownLimits = { ...DOMINO_SHUTDOWN_DEFAULT_LIMITS }
  if (input === undefined) return limits
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new DominoShutdownError('invalid-config', 'options.limits: expected an object')
  for (const [key, value] of Object.entries(input)) {
    const bounds = (DOMINO_SHUTDOWN_LIMIT_BOUNDS as Record<string, readonly [number, number]>)[key]
    if (bounds === undefined) throw new DominoShutdownError('invalid-config', `options.limits.${key}: unknown limit`)
    if (typeof value !== 'number' || !Number.isFinite(value) || value < bounds[0] || value > bounds[1]) throw new DominoShutdownError('invalid-config', `options.limits.${key}: out of range`)
    if (key === 'maxMarkersPerTransaction' && !Number.isInteger(value)) throw new DominoShutdownError('invalid-config', `options.limits.${key}: expected an integer`)
    ;(limits as Record<string, number>)[key] = value
  }
  return limits
}

/** Вътрешният вход с подменими таймери и часовник (за тестовете и сървърния код, който го създава изрично). */
export function createDominoShutdownWithDependencies(dependencies: DominoShutdownDependencies, options: DominoShutdownOptions = {}): DominoShutdown {
  return new DominoShutdownController(dependencies, options)
}

/** Продукционният вход: реални таймери на Node.js. Не е свързан със SIGTERM и общото спиране на сървъра (Етап 4Д е изолиран). */
export function createDominoShutdown(dependencies: { runtime: DominoShutdownRuntime; store: DominoShutdownStore; recovery: DominoShutdownRecovery }, options: DominoShutdownOptions = {}): DominoShutdown {
  if (typeof dependencies !== 'object' || dependencies === null || Object.keys(dependencies).some((key) => key !== 'runtime' && key !== 'store' && key !== 'recovery')) throw new DominoShutdownError('invalid-config', 'dependencies: only runtime, store and recovery are accepted')
  const scheduler: DominoShutdownScheduler = {
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setImmediate: (callback) => setImmediate(callback),
    clearImmediate: (handle) => clearImmediate(handle as ReturnType<typeof setImmediate>),
  }
  return new DominoShutdownController({ runtime: dependencies.runtime, store: dependencies.store, recovery: dependencies.recovery, scheduler }, options)
}

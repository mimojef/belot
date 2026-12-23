// Домино — ВЪЗСТАНОВЯВАНЕ ПРИ СТАРТ (Етап 4Г): зарежда активните мачове от трайното хранилище, компенсира престоя, записва изместеното
// състояние (ревизия +1) и ЧАК СЛЕД ТОВА регистрира мача в runtime. Само изолирана тестова среда: не е включено в общия production старт.
//
// ПРАВИЛА (раздели 27.10 и 30 на docs/domino-architecture.md). НЯМА процедура, която изисква администратор да решава съдбата на мач:
//  • по мач: всеки мач е независим; повреден, по-нов или недостъпен мач не блокира останалите;
//  • без ново разбъркване и раздаване: състоянието, плочките, точките, редът, управлението, семето на бота и сроковете идват от snapshot-а;
//  • времето: котва `stoppedAt` (контролирано спиране) или `savedAt` (срив); изместеното състояние се записва с ревизия +1 и `savedAt` = момента на
//    възстановяването ПРЕДИ регистрацията — повторен срив има за котва новия `savedAt`, затова компенсацията никога не се прилага два пъти;
//  • временна недостъпност, по-нова версия (`newer-version`), неясен COMMIT, вътрешна грешка и неуспешен ефект НЕ са основание за анулиране: повтарят
//    се автоматично (backoff; фонови повторения за мач, който не може да се възстанови сега и не блокира готовността);
//  • несъответствие между snapshot, участници и маса: надеждният запис е snapshot-ът — мачът се възстановява от него (виж dominoRecoveryReconcile.ts);
//    само когато участниците не могат да бъдат записвани (друг профил), мачът е доказано невъзстановим;
//  • автоматично анулиране САМО при доказано невъзстановим незавършен мач (повреден snapshot или непоправимо несъответствие на участниците);
//  • вече фиксиран краен резултат се запазва с предвиденото уреждане: мачът се приключва, НЕ се анулира и входове НЕ се връщат;
//  • ограничена обработка: мек бюджет на синхронната работа на цикъл (по подразбиране 10 ms), поне един мач на цикъл; нищо не чака синхронно.
import { performance } from 'node:perf_hooks'
import {
  DOMINO_STORE_RETRY_DELAYS_MS,
  isDominoLoadProvenUnrecoverable,
  prepareDominoRecoveryCandidate,
  type DominoCancelParticipant,
  type DominoCancelResult,
  type DominoFinalizeResult,
  type DominoRecoveryCandidate,
  type DominoTableRecord,
} from '../store/index.js'
import type { DominoMatchState } from '../engine/index.js'
import { reconcileDominoRecords, snapshotParticipants } from './dominoRecoveryReconcile.js'
import {
  DOMINO_RECOVERY_DEFAULT_LIMITS,
  DOMINO_RECOVERY_LIMIT_BOUNDS,
  type DominoReadiness,
  type DominoRecovery,
  type DominoRecoveryDependencies,
  type DominoRecoveryLimits,
  type DominoRecoveryMatchReport,
  type DominoRecoveryMatchStatus,
  type DominoRecoveryOptions,
  type DominoRecoveryReport,
  type DominoRecoveryRuntime,
  type DominoRecoveryScheduler,
  type DominoRecoveryStore,
  type DominoRecoveryWaitReason,
} from './dominoRecoveryTypes.js'

export class DominoRecoveryError extends Error {
  constructor(readonly code: 'invalid-config', message: string) {
    super(message)
    this.name = 'DominoRecoveryError'
  }
}

/** Най-малкият интервал между две събуждания на повтарящи се мачове след първия успех (защита от буря при нестабилна база). */
const WAKE_MIN_INTERVAL_MS = 250
/** График на фоновите повторения на мач, който не може да се възстанови СЕГА (`waiting`): 1 → 5 → 15 → 30 → 60 s (таван). Не блокира готовността. */
export const DOMINO_RECOVERY_WAIT_DELAYS_MS: readonly number[] = Object.freeze([1000, 5000, 15_000, 30_000, 60_000])
/** Колко време след възстановяване мачът се смята за стабилен: при нова повреда по-рано нарастващата пауза (1 → 5 → 15 → 30 → 60 s) пази от плътен цикъл повреда → възстановяване. */
const STABLE_AFTER_MS = 300_000
const OPTION_KEYS: readonly string[] = ['limits', 'enabled', 'effectsForCancel', 'effectsForFinish', 'onReadinessChange']
const DEPENDENCY_KEYS: readonly string[] = ['store', 'runtime', 'scheduler', 'workClock']
const STORE_METHODS = [
  'listActiveMatchIds', 'listActiveCommitments', 'loadMatch', 'getTableRecord', 'getMatchResult', 'listParticipants', 'saveTransition', 'resolveUnconfirmed', 'cancelMatch', 'finalizeFixedResult',
  'releaseClosedParticipations',
] as const
const RUNTIME_METHODS = ['closeAdmission', 'openAdmission', 'restoreMatch', 'trustedNow', 'getMatchInfo', 'releaseMatch', 'setFaultHandler', 'listFaultedMatches'] as const

type Candidate = Extract<DominoRecoveryCandidate, { status: 'ready' }>

type Rec = {
  readonly matchId: string
  /** 'runtime' — мач, повреден в работещия процес (Етап 4Ж, D1): преди възстановяването се разрешава евентуален неясен COMMIT; замества повредения екземпляр в runtime. */
  source: 'startup' | 'runtime'
  /** Екземплярът на повредения мач в runtime (за атомарната подмяна), кодът на повредата и броят повреди. */
  instance: number | null
  faultCode: string | null
  faults: number
  /** Поредни повреди без стабилен период между тях (определя паузата преди следващото възстановяване) и моментът на последното успешно възстановяване. */
  faultStreak: number
  lastRecoveredAt: number | null
  /** Неясен кандидат на store-а за този мач, който runtime е изгубил с повредата: проверява се ПРЕДИ всяко четене или запис. */
  resolvePending: boolean
  status: DominoRecoveryMatchStatus
  reason: string | null
  attempts: number
  waits: number
  /** Следващият опит не по-рано от този момент (довереното време на runtime). */
  nextAt: number
  /** Неясен COMMIT на записа за възстановяване: точният кандидат се проверява (ревизия + сума), НЕ се преизчислява. */
  candidate: Candidate | null
  /** Неясен COMMIT на анулирането: проверка в store-а, после (при „не е записано“) нов опит от състоянието на хранилището. */
  cancelDetail: string | null
  conflicts: number
  revision: number | null
  anchor: 'stopped-at' | 'saved-at' | null
  downtimeMs: number | null
  shiftMs: number | null
  clockRegressionMs: number | null
  reconciled: readonly string[]
  participants: readonly string[]
  table: DominoTableRecord | null
  workMs: number
}

type Unavailable = { reason: string; retryable: boolean }

/** Състоянията, които БЛОКИРАТ готовността (временна недостъпност / неясен COMMIT / още необработен мач). */
const isBlocking = (rec: Rec): boolean => rec.status === 'queued' || rec.status === 'recovering'

function newRec(matchId: string, source: Rec['source']): Rec {
  return {
    matchId, source, instance: null, faultCode: null, faults: 0, faultStreak: 0, lastRecoveredAt: null, resolvePending: false,
    status: 'queued', reason: null, attempts: 0, waits: 0, nextAt: 0, candidate: null, cancelDetail: null, conflicts: 0, revision: null, anchor: null, downtimeMs: null,
    shiftMs: null, clockRegressionMs: null, reconciled: [], participants: [], table: null, workMs: 0,
  }
}

class DominoRecoveryController implements DominoRecovery {
  readonly #store: DominoRecoveryStore
  readonly #runtime: DominoRecoveryRuntime
  readonly #scheduler: DominoRecoveryScheduler
  readonly #workClock: () => number
  readonly #limits: DominoRecoveryLimits
  readonly #enabled: boolean
  readonly #effectsForCancel: DominoRecoveryOptions['effectsForCancel']
  readonly #effectsForFinish: DominoRecoveryOptions['effectsForFinish']
  readonly #listener: DominoRecoveryOptions['onReadinessChange']
  readonly #order: Rec[] = []
  readonly #byId = new Map<string, Rec>()
  #runtimeFaults = 0
  #readiness: DominoReadiness = 'initialization'
  #failureCode: string | null = null
  #stopped = false
  #enumerated = false
  #enumAttempts = 0
  #enumNextAt = 0
  #wake: { handle: unknown; viaTimer: boolean } | null = null
  #lastWakeAt = -Infinity
  #startedAt: number | null = null
  #readyAt: number | null = null
  #turns = 0
  #maxTurnWorkMs = 0
  #totalWorkMs = 0
  #retries = 0
  #backgroundRetries = 0
  #wakeups = 0
  #unclearCommits = 0

  constructor(dependencies: DominoRecoveryDependencies, options: DominoRecoveryOptions) {
    if (typeof dependencies !== 'object' || dependencies === null) throw new DominoRecoveryError('invalid-config', 'dependencies: expected an object')
    if (Object.keys(dependencies).some((key) => !DEPENDENCY_KEYS.includes(key))) throw new DominoRecoveryError('invalid-config', 'dependencies: unexpected field')
    const store = dependencies.store as unknown as Record<string, unknown> | undefined
    if (typeof store !== 'object' || store === null || STORE_METHODS.some((name) => typeof store[name] !== 'function')) throw new DominoRecoveryError('invalid-config', 'dependencies.store: missing store methods')
    const runtime = dependencies.runtime as unknown as Record<string, unknown> | undefined
    if (typeof runtime !== 'object' || runtime === null || RUNTIME_METHODS.some((name) => typeof runtime[name] !== 'function')) throw new DominoRecoveryError('invalid-config', 'dependencies.runtime: missing runtime methods')
    const scheduler = dependencies.scheduler as unknown as Record<string, unknown> | undefined
    if (typeof scheduler !== 'object' || scheduler === null || ['setTimer', 'clearTimer', 'setImmediate', 'clearImmediate'].some((name) => typeof scheduler[name] !== 'function')) throw new DominoRecoveryError('invalid-config', 'dependencies.scheduler: missing scheduler methods')
    if (dependencies.workClock !== undefined && typeof dependencies.workClock !== 'function') throw new DominoRecoveryError('invalid-config', 'dependencies.workClock: expected a function')
    if (typeof options !== 'object' || options === null || Object.keys(options).some((key) => !OPTION_KEYS.includes(key))) throw new DominoRecoveryError('invalid-config', 'options: unexpected field')
    if (options.enabled !== undefined && typeof options.enabled !== 'boolean') throw new DominoRecoveryError('invalid-config', 'options.enabled: expected a boolean')
    for (const name of ['effectsForCancel', 'effectsForFinish', 'onReadinessChange'] as const) {
      if (options[name] !== undefined && typeof options[name] !== 'function') throw new DominoRecoveryError('invalid-config', `options.${name}: expected a function`)
    }
    this.#store = dependencies.store
    this.#runtime = dependencies.runtime
    this.#scheduler = dependencies.scheduler
    this.#workClock = dependencies.workClock ?? ((): number => performance.now())
    this.#limits = readLimits(options.limits)
    this.#enabled = options.enabled ?? true
    this.#effectsForCancel = options.effectsForCancel
    this.#effectsForFinish = options.effectsForFinish
    this.#listener = options.onReadinessChange
  }

  // ── Публичен вход ──

  start(): void {
    if (this.#readiness !== 'initialization' || this.#stopped) return
    try {
      this.#runtime.closeAdmission() // бариерата е затворена ПРЕДИ всичко останало (и при изключен модул)
      if (!this.#enabled) {
        this.#setReadiness('disabled')
        return
      }
      this.#startedAt = this.#runtime.trustedNow()
      this.#setReadiness('recovering')
      // Етап 4Ж (D1): повреда в работещия процес се предава на възстановяването САМО от runtime — интеграторът не трябва да свързва нищо ръчно.
      this.#runtime.setFaultHandler((fault) => this.#onRuntimeFault(fault.matchId, fault.instance, fault.faultCode))
      for (const fault of this.#runtime.listFaultedMatches()) this.#onRuntimeFault(fault.matchId, fault.instance, fault.faultCode)
      this.#plan()
    } catch {
      this.#fail('start-failed')
    }
  }

  getReadiness(): DominoReadiness {
    return this.#readiness
  }

  stop(): void {
    this.#stopped = true
    this.#cancelWake()
    try {
      this.#runtime.setFaultHandler(null) // след края няма нови предавания (R5: нищо не се записва след финалния маркер)
    } catch {
      /* runtime е спрян/затворен */
    }
  }

  getReport(): DominoRecoveryReport {
    const counts: Record<DominoRecoveryMatchStatus, number> = { queued: 0, recovering: 0, recovered: 0, cancelled: 0, waiting: 0, missing: 0, closed: 0 }
    const matches: DominoRecoveryMatchReport[] = []
    for (const rec of this.#order) {
      counts[rec.status] += 1
      matches.push(Object.freeze({
        matchId: rec.matchId, source: rec.source, faultCode: rec.faultCode, faults: rec.faults, status: rec.status, reason: rec.reason, attempts: rec.attempts, waits: rec.waits, revision: rec.revision, anchor: rec.anchor, downtimeMs: rec.downtimeMs,
        shiftMs: rec.shiftMs, clockRegressionMs: rec.clockRegressionMs, reconciled: rec.reconciled, participants: rec.participants, table: rec.table, workMs: rec.workMs,
      }))
    }
    return Object.freeze({
      readiness: this.#readiness, failureCode: this.#failureCode, startedAt: this.#startedAt, readyAt: this.#readyAt, total: this.#order.length, ...counts,
      turns: this.#turns, maxTurnWorkMs: this.#maxTurnWorkMs, totalWorkMs: this.#totalWorkMs, retries: this.#retries, backgroundRetries: this.#backgroundRetries, wakeups: this.#wakeups,
      unclearCommits: this.#unclearCommits, runtimeFaults: this.#runtimeFaults, matches: Object.freeze(matches),
    })
  }

  // ── Планиране ──

  #now(): number {
    return this.#runtime.trustedNow()
  }

  #workNow(): number {
    try {
      const value = this.#workClock()
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    } catch {
      return 0
    }
  }

  #cancelWake(): void {
    const wake = this.#wake
    if (wake === null) return
    this.#wake = null
    try {
      if (wake.viaTimer) this.#scheduler.clearTimer(wake.handle)
      else this.#scheduler.clearImmediate(wake.handle)
    } catch {
      /* безвредно: остарял callback не прави нищо (проверката е в #tick) */
    }
  }

  /** Работата продължава и СЛЕД готовността — за фоновите повторения на мачове в състояние `waiting`. */
  #active(): boolean {
    return !this.#stopped && (this.#readiness === 'recovering' || this.#readiness === 'ready')
  }

  /** Един планиран цикъл: веднага (има дължим мач) или таймер до най-близкия опит. Грешка на scheduler-а → fail-closed (преди готовността). */
  #plan(): void {
    if (!this.#active()) return
    this.#cancelWake()
    const now = this.#now()
    let at: number | null = null
    if (!this.#enumerated) at = this.#enumNextAt
    else {
      for (const rec of this.#order) {
        if (rec.status === 'recovered' || rec.status === 'cancelled' || rec.status === 'missing' || rec.status === 'closed') continue
        if (at === null || rec.nextAt < at) at = rec.nextAt
      }
    }
    if (at === null) return
    try {
      if (at <= now) this.#wake = { handle: this.#scheduler.setImmediate(() => this.#tick()), viaTimer: false }
      else this.#wake = { handle: this.#scheduler.setTimer(() => this.#tick(), at - now), viaTimer: true }
    } catch {
      if (this.#readiness === 'recovering') this.#fail('scheduler-failure')
    }
  }

  #tick(): void {
    this.#wake = null
    if (!this.#active()) return
    if (this.#runtimeIsStopped()) return this.stop() // Етап 4Ж (R5): спрян runtime (контролирано спиране) — нито запис, нито регистрация
    const turnStart = this.#workNow()
    this.#turns += 1
    try {
      if (!this.#enumerated) this.#enumerate()
      if (this.#enumerated) {
        // Защита: най-много няколко обработки на мач в един цикъл (конфликти и повторни проходи) — не безкраен цикъл при неочаквано състояние.
        for (let processed = 0; processed < this.#order.length * 4 + 16; processed += 1) {
          const rec = this.#nextDue()
          if (rec === null) break
          this.#recoverOne(rec)
          if (!this.#active()) break
          if (this.#workNow() - turnStart >= this.#limits.maxWorkMsPerTurn) break // мек бюджет: поне един мач на цикъл
        }
      }
    } catch (error) {
      if (this.#readiness === 'recovering') this.#fail(isStoreClosed(error) ? 'store-closed' : 'internal-error')
      else {
        // След готовността (фонови повторения): затворен store (напр. при спиране) или неочаквана грешка спира само фоновата работа.
        this.#cancelWake()
        return
      }
    }
    const spent = Math.max(0, this.#workNow() - turnStart)
    this.#totalWorkMs += spent
    if (spent > this.#maxTurnWorkMs) this.#maxTurnWorkMs = spent
    if (!this.#active()) return
    if (this.#readiness === 'recovering' && this.#enumerated && !this.#order.some(isBlocking)) this.#becomeReady()
    this.#plan()
  }

  /** Спрян runtime: след началото на контролираното спиране възстановяването не бива да записва нищо (защита в дълбочина — спирането го спира и изрично). */
  #runtimeIsStopped(): boolean {
    try {
      return this.#runtime.stopped === true
    } catch {
      return false
    }
  }

  #nextDue(): Rec | null {
    const now = this.#now()
    for (const rec of this.#order) {
      if ((isBlocking(rec) || rec.status === 'waiting') && rec.nextAt <= now) return rec
    }
    return null
  }

  #becomeReady(): void {
    try {
      this.#runtime.openAdmission()
    } catch {
      this.#fail('open-failed')
      return
    }
    this.#readyAt = this.#now()
    this.#setReadiness('ready')
  }

  #fail(code: string): void {
    if (this.#readiness === 'failed') return
    this.#failureCode = code
    this.#cancelWake()
    this.#setReadiness('failed') // бариерата остава затворена (fail-closed)
  }

  #setReadiness(next: DominoReadiness): void {
    this.#readiness = next
    if (this.#listener === undefined) return
    try {
      this.#listener(next, this.getReport())
    } catch {
      /* получателят не може да наруши възстановяването */
    }
  }

  // ── Списъкът на активните мачове ──

  /**
   * Активните мачове по реда на идентификатора + мачове, споменати от активни участия, но без ред за четене (проверява се при обработката:
   * липсва → `missing`, различен от недостъпен). Временна недостъпност → повторение с backoff; неповторяема (повредена база) → `failed`.
   */
  #enumerate(): void {
    const ids = this.#store.listActiveMatchIds()
    if (ids.status === 'unavailable') return this.#enumerationUnavailable(ids)
    const commitments = this.#store.listActiveCommitments()
    if (commitments.status === 'unavailable') return this.#enumerationUnavailable(commitments)
    const known = new Set(ids.value)
    const order = [...ids.value]
    for (const matchId of [...new Set(commitments.value.values())].sort()) {
      if (!known.has(matchId)) order.push(matchId)
    }
    for (const matchId of order) {
      if (this.#byId.has(matchId)) continue // вече предаден от runtime като повреден
      const rec = newRec(matchId, 'startup')
      this.#order.push(rec)
      this.#byId.set(matchId, rec)
    }
    this.#enumerated = true
  }

  // ── Повреда в работещия процес (Етап 4Ж, D1) ──

  /**
   * Повреден мач в работещия процес: автоматично възстановяване от ТРАЙНОТО състояние по мач, с неблокиращ backoff. Нищо не се записва и нищо не се освобождава тук:
   * участието остава (`commitment`), докато не се докаже невъзстановимост. Поредни повреди без стабилен период (5 min) удължават паузата преди следващия опит
   * (1 → 5 → 15 → 30 → 60 s) — детерминирана повреда не води до плътен цикъл, но и никога не анулира мача (броят на повторенията не е доказателство за невъзстановимост).
   * Вика се синхронно от runtime: само планира работа.
   */
  #onRuntimeFault(matchId: string, instance: number, faultCode: string): void {
    if (!this.#active() || this.#runtimeIsStopped()) return
    this.#runtimeFaults += 1
    const now = this.#now()
    let rec = this.#byId.get(matchId)
    if (rec === undefined) {
      rec = newRec(matchId, 'runtime')
      this.#order.push(rec)
      this.#byId.set(matchId, rec)
    } else {
      const recentlyRecovered = rec.lastRecoveredAt !== null && now - rec.lastRecoveredAt < STABLE_AFTER_MS
      const fresh = newRec(matchId, 'runtime')
      Object.assign(rec, fresh, { faults: rec.faults, faultStreak: recentlyRecovered ? rec.faultStreak + 1 : 0, lastRecoveredAt: rec.lastRecoveredAt, workMs: rec.workMs })
    }
    rec.source = 'runtime'
    rec.instance = instance
    rec.faultCode = faultCode
    rec.faults += 1
    rec.resolvePending = true
    rec.reason = 'runtime-fault'
    rec.nextAt = rec.faultStreak === 0 ? now : now + waitDelayMs(rec.faultStreak - 1)
    this.#plan()
  }

  #enumerationUnavailable(result: Unavailable): void {
    if (!result.retryable) {
      this.#fail(`store-${result.reason}`)
      return
    }
    this.#enumNextAt = this.#now() + dominoRecoveryRetryDelayMs(this.#enumAttempts)
    this.#enumAttempts += 1
    this.#retries += 1
  }

  // ── Един мач ──

  #recoverOne(rec: Rec): void {
    if (this.#runtimeIsStopped()) return this.stop() // R5: нищо не се записва след началото на спирането
    const started = this.#workNow()
    try {
      if (rec.status === 'waiting') this.#backgroundRetries += 1
      rec.status = 'recovering'
      this.#recoverMatch(rec)
    } catch (error) {
      if (isStoreClosed(error)) throw error
      // Неочаквана грешка при ЕДИН мач: чака и се повтаря автоматично (не се анулира); останалите продължават.
      this.#wait(rec, 'internal-error')
    } finally {
      rec.workMs += Math.max(0, this.#workNow() - started)
    }
  }

  #recoverMatch(rec: Rec): void {
    if (rec.cancelDetail !== null) return this.#continueCancel(rec)
    if (rec.source === 'runtime' && rec.candidate === null) {
      // Етап 4Ж (D1): никога два екземпляра. Ако мачът в runtime вече не е повреден (друг път го е върнал), нищо не се записва.
      const info = this.#runtime.getMatchInfo(rec.matchId)
      if (info !== null && info.lifecycle !== 'faulted') {
        rec.resolvePending = false
        return this.#settle(rec, 'recovered', 'already-active')
      }
      // Runtime е изгубил (с повредата) кандидата след неясен COMMIT, но store-ът още го пази: проверява се ПРЕДИ четене и запис — иначе всеки запис би получавал
      // `unconfirmed-pending`, а записан кандидат би бил пропуснат. Записан → истината е в базата (точно веднъж); незаписан → отпада.
      if (rec.resolvePending) {
        const resolution = this.#store.resolveUnconfirmed(rec.matchId)
        if (resolution.status === 'unknown') return this.#transient(rec, 'unclear-commit')
        rec.resolvePending = false
      }
    }
    if (rec.candidate !== null) {
      const candidate = rec.candidate
      const resolution = this.#store.resolveUnconfirmed(rec.matchId)
      if (resolution.status === 'unknown') return this.#transient(rec, 'unclear-commit')
      if (resolution.status === 'written' && resolution.kind === 'transition') {
        // Точният кандидат е записан (ревизия +1): приема се като истината в хранилището, без ново изчисление над стария snapshot.
        rec.candidate = null
        this.#success(rec)
        this.#account(rec, candidate)
        // Периодът от записа на кандидата до проверката му мачът не е бил регистриран (никой не е могъл да играе): ако е минало време, мачът
        // минава ново възстановяване от записаното състояние (котва = неговият savedAt) — иначе този период би бил загубено игрово време.
        if (this.#now() > candidate.input.snapshot.savedAt) {
          rec.nextAt = 0
          return
        }
        return this.#register(rec, resolution.revision, resolution.snapshot !== null ? resolution.snapshot.state : candidate.restore.state)
      }
      // „Не е записан“ (или загубен кандидат): истината е в хранилището — свежо четене и ново изместване от НЕПРОМЕНЕНАТА котва.
      rec.candidate = null
    }
    const loaded = this.#store.loadMatch(rec.matchId)
    if (loaded.status === 'unavailable') return this.#unavailable(rec, loaded)
    if (loaded.status === 'not-found') return this.#settle(rec, 'missing', 'not-found')
    this.#success(rec)
    if (loaded.status === 'rejected') {
      // Доказано невъзстановим (повреден запис) → автоматично анулиране; вече фиксиран резултат (отказ `result-fixed`) → запазване и приключване.
      // Мач „в ход“, чийто snapshot е приключен (status-mismatch): резултатът е фиксиран в надеждния запис — довършва се приключването, не се анулира.
      if (loaded.reason === 'status-mismatch') return this.#finalizeFixed(rec)
      if (isDominoLoadProvenUnrecoverable(loaded)) return this.#cancel(rec, `snapshot-${loaded.reason}`)
      // По-нова версия на формата или друга причина да не се чете сега: НЕ е основание за анулиране — автоматични повторения.
      return this.#wait(rec, loaded.category === 'newer-version' ? 'newer-version' : 'store-refused')
    }
    if (loaded.matchStatus !== 'in-progress') return this.#closeWithRelease(rec, 'closed', loaded.matchStatus) // Етап 4Ж, D2: осиротелите участия се освобождават
    if (loaded.snapshot.state.phase === 'finished') return this.#settle(rec, 'closed', 'finished')
    // Фиксиран краен резултат при мач, записан като „в ход“: резултатът и уреждането се запазват; мачът не се стартира и не се анулира.
    const fixed = this.#store.getMatchResult(rec.matchId)
    if (fixed.status === 'unavailable') return this.#unavailable(rec, fixed)
    if (fixed.value !== null) return this.#finalizeFixed(rec)
    // Данните на масата и участниците са отделно от snapshot-а (раздел 27.10): сверяват се със състоянието ПРЕДИ записа; надеждният запис е snapshot-ът.
    const table = this.#store.getTableRecord(rec.matchId)
    if (table.status === 'unavailable') return this.#unavailable(rec, table)
    const participants = this.#store.listParticipants(rec.matchId)
    if (participants.status === 'unavailable') return this.#unavailable(rec, participants)
    const state = loaded.snapshot.state
    const verdict = reconcileDominoRecords(state, table.value, participants.value)
    if (verdict.verdict === 'unrecoverable') {
      // Профилите в хранилището не съвпадат с надеждния snapshot: store-ът не може да записва за мача → доказано невъзстановим → анулиране
      // с участниците от snapshot-а (връщането на входовете е по ledger).
      return this.#cancel(rec, 'participants-mismatch', snapshotParticipants(state))
    }
    // D3: колоната `format_version` не съвпада с версията в самия (целия) запис — записът е валиден; колоната се поправя от записа за възстановяване.
    rec.reconciled = [...(verdict.verdict === 'recoverable' ? verdict.notes : []), ...(loaded.versionColumnMismatch === true ? ['format-version-column-differs'] : [])]
    rec.table = table.value
    rec.participants = Object.freeze([...state.playerOrder])
    const candidate = prepareDominoRecoveryCandidate(loaded, this.#now())
    if (candidate.status === 'rejected') return this.#wait(rec, candidate.reason === 'time-out-of-range' ? 'time-out-of-range' : 'store-refused')
    const write = this.#store.saveTransition(candidate.input)
    if (write.status === 'committed') {
      this.#success(rec)
      this.#account(rec, candidate)
      return this.#register(rec, write.revision, candidate.restore.state)
    }
    if (write.outcome === 'unknown') {
      // Неясен COMMIT: точният кандидат се пази и се проверява автоматично; не се записва втори път и не се изчислява наново.
      this.#unclearCommits += 1
      rec.candidate = candidate
      return this.#transient(rec, 'unclear-commit')
    }
    switch (write.reason) {
      case 'revision-conflict':
      case 'match-not-found':
      case 'match-closed':
        // Състоянието се е променило под нас: свежо четене; при повторение — изчакване и автоматичен нов опит (без анулиране).
        rec.conflicts += 1
        if (rec.conflicts >= 3) {
          rec.conflicts = 0
          return this.#wait(rec, 'revision-conflict')
        }
        rec.nextAt = 0
        return
      case 'participants-mismatch': return this.#cancel(rec, 'participants-mismatch', snapshotParticipants(state))
      default:
        if (write.retryable) return this.#transient(rec, write.reason)
        return this.#wait(rec, write.reason === 'database-corrupt' ? 'database-corrupt' : 'store-refused', write.reason === 'database-corrupt' ? undefined : write.reason)
    }
  }

  /** Отчетът на компенсацията: сумата на изместванията от всички записи за този мач (един запис; повече — само при късно проверен неясен COMMIT). */
  #account(rec: Rec, candidate: Candidate): void {
    if (rec.anchor === null) rec.anchor = candidate.restore.anchor
    rec.downtimeMs = (rec.downtimeMs ?? 0) + candidate.restore.downtimeMs
    rec.shiftMs = (rec.shiftMs ?? 0) + candidate.restore.shiftMs
    rec.clockRegressionMs = (rec.clockRegressionMs ?? 0) + candidate.restore.clockRegressionMs
  }

  /** Регистрация в runtime СЛЕД трайния запис (ревизия +1). */
  #register(rec: Rec, revision: number, state: DominoMatchState): void {
    const result = this.#runtime.restoreMatch({ matchId: rec.matchId, revision, state, ...(rec.source === 'runtime' && rec.instance !== null ? { replacesInstance: rec.instance } : {}) })
    if (result.status === 'restored') {
      rec.revision = revision
      rec.instance = result.instance
      rec.lastRecoveredAt = this.#now()
      this.#settle(rec, 'recovered', null)
      return
    }
    if (result.reason === 'runtime-busy') {
      rec.nextAt = this.#now() // не е грешка на мача: следващият цикъл
      return
    }
    if (result.reason === 'runtime-stopped') {
      this.#fail('runtime-stopped')
      return
    }
    // Записаното състояние е валидно (ревизия +1): следващият автоматичен опит го взема със своята котва `savedAt`.
    this.#wait(rec, 'runtime-refused', result.reason)
  }

  // ── Автоматично анулиране (САМО доказано невъзстановим мач) ──

  #cancel(rec: Rec, detail: string, participants?: DominoCancelParticipant[]): void {
    // Вече фиксиран краен резултат никога не се анулира: проверката е ПРЕДИ ефектите и записа (store-ът също отказва — втора защита).
    const fixed = this.#store.getMatchResult(rec.matchId)
    if (fixed.status === 'unavailable') return this.#unavailable(rec, fixed)
    if (fixed.value !== null) return this.#finalizeFixed(rec)
    let effects: ReturnType<NonNullable<DominoRecoveryOptions['effectsForCancel']>>
    try {
      effects = this.#effectsForCancel?.({ matchId: rec.matchId, detail })
    } catch {
      return this.#wait(rec, 'effects-failed') // ефект, който не може да се подготви, не води до анулиране без него (повтаря се автоматично)
    }
    const result = this.#store.cancelMatch({
      matchId: rec.matchId, reason: 'unrecoverable', at: this.#now(), detail: toDetail(detail),
      ...(participants === undefined ? {} : { participants }), ...(effects === undefined ? {} : { effects }),
    })
    this.#cancelOutcome(rec, detail, result)
  }

  #cancelOutcome(rec: Rec, detail: string, result: DominoCancelResult): void {
    if (result.status === 'cancelled') {
      this.#success(rec)
      return this.#settle(rec, 'cancelled', detail)
    }
    if (result.status === 'already-cancelled') return this.#closeWithRelease(rec, 'cancelled', detail) // D2: анулиран по-рано; осиротели участия се освобождават
    if (result.outcome === 'unknown' || result.reason === 'unconfirmed-pending') {
      rec.cancelDetail = detail
      return this.#transient(rec, 'unclear-cancel')
    }
    switch (result.reason) {
      case 'result-fixed': return this.#finalizeFixed(rec) // вече фиксиран резултат: запазва се, не се анулира, входове не се връщат
      case 'match-not-found': return this.#settle(rec, 'missing', 'not-found')
      case 'participants-mismatch': return this.#wait(rec, 'cancel-refused')
      default:
        if (result.retryable) return this.#transient(rec, result.reason)
        return this.#wait(rec, result.reason === 'database-corrupt' ? 'database-corrupt' : 'cancel-refused')
    }
  }

  /** Проверка на неясното анулиране: записано → край; „не е записано“ → свеж опит от състоянието на хранилището (при нужда анулира наново). */
  #continueCancel(rec: Rec): void {
    const detail = rec.cancelDetail!
    const resolution = this.#store.resolveUnconfirmed(rec.matchId)
    if (resolution.status === 'unknown') return this.#transient(rec, 'unclear-cancel')
    rec.cancelDetail = null
    if (resolution.status === 'written') {
      this.#success(rec)
      return this.#settle(rec, 'cancelled', detail)
    }
    this.#success(rec)
    rec.nextAt = 0
  }

  // ── Вече фиксиран краен резултат ──

  /**
   * Резултатът е вече фиксиран: мачът се ПРИКЛЮЧВА (не се стартира, не се анулира, входове не се връщат); резултатът, outbox и предвиденото уреждане се
   * запазват. Операцията на store-а е идемпотентна, затова неясен COMMIT се решава с повторение.
   */
  #finalizeFixed(rec: Rec): void {
    // Ефектите на приключването се искат САМО когато резултатът още не е фиксиран (довършване от читавия snapshot); иначе уреждането вече е записано.
    const fixed = this.#store.getMatchResult(rec.matchId)
    if (fixed.status === 'unavailable') return this.#unavailable(rec, fixed)
    let effects: ReturnType<NonNullable<DominoRecoveryOptions['effectsForFinish']>>
    if (fixed.value === null) {
      try {
        effects = this.#effectsForFinish?.({ matchId: rec.matchId })
      } catch {
        return this.#wait(rec, 'effects-failed')
      }
    }
    const result: DominoFinalizeResult = this.#store.finalizeFixedResult({ matchId: rec.matchId, at: this.#now(), ...(effects === undefined ? {} : { effects }) })
    if (result.status === 'finalized') {
      this.#success(rec)
      return this.#settle(rec, 'closed', 'result-fixed')
    }
    if (result.status === 'already-finished') return this.#closeWithRelease(rec, 'closed', 'result-fixed')
    if (result.outcome === 'unknown' || result.retryable) return this.#transient(rec, result.reason)
    switch (result.reason) {
      case 'match-closed': return this.#closeWithRelease(rec, 'closed', 'closed')
      case 'match-not-found': return this.#settle(rec, 'missing', 'not-found')
      default: return this.#wait(rec, result.reason === 'database-corrupt' ? 'database-corrupt' : 'store-refused', result.reason === 'database-corrupt' ? undefined : result.reason)
    }
  }

  /**
   * Етап 4Ж, D2: приключен или анулиран мач — идемпотентно освобождаване на останали активни участия на ТОЗИ мач (само `commitment`; резултатът, outbox и финансите не се
   * пипат). Временна грешка → автоматично повторение; мачът не се обявява за затворен, докато участията не са освободени.
   */
  #closeWithRelease(rec: Rec, status: 'closed' | 'cancelled', reason: string): void {
    const released = this.#store.releaseClosedParticipations(rec.matchId)
    if (released.status === 'failed') {
      if (released.retryable) return this.#transient(rec, released.reason)
      return this.#wait(rec, released.reason === 'database-corrupt' ? 'database-corrupt' : 'store-refused', released.reason === 'database-corrupt' ? undefined : released.reason)
    }
    if (released.status === 'in-progress') return this.#wait(rec, 'store-refused', 'in-progress') // не е терминален (противоречие със статуса, който току-що е прочетен): не се пипа
    this.#success(rec)
    if (released.status === 'released') rec.reconciled = [...rec.reconciled, 'orphaned-participations-released']
    this.#settle(rec, status, reason)
  }

  // ── Резултати на мача ──

  #unavailable(rec: Rec, result: Unavailable): void {
    if (result.retryable) return this.#transient(rec, result.reason)
    // Повредена база: не доказва, че ТОЗИ мач е повреден → не се анулира; фонови повторения.
    if (result.reason === 'database-corrupt') this.#wait(rec, 'database-corrupt')
    else this.#wait(rec, 'store-refused', result.reason)
  }

  /** Временна недостъпност или неясен COMMIT: нов опит със backoff (0,5 → 15 s); мачът остава в `recovering`, бариерата — затворена. */
  #transient(rec: Rec, reason: string): void {
    rec.status = 'recovering'
    rec.reason = reason
    rec.nextAt = this.#now() + dominoRecoveryRetryDelayMs(rec.attempts)
    rec.attempts += 1
    this.#retries += 1
  }

  /**
   * Мачът не може да бъде възстановен СЕГА, но това не е основание за анулиране и не изисква човешко решение: автоматични фонови повторения
   * (1 → 5 → 15 → 30 → 60 s). Не блокира готовността на модула; участието на профилите остава.
   */
  #wait(rec: Rec, reason: DominoRecoveryWaitReason, detail?: string): void {
    rec.status = 'waiting'
    rec.reason = detail === undefined ? reason : `${reason}:${detail}`
    rec.candidate = null
    rec.nextAt = this.#now() + waitDelayMs(rec.waits)
    rec.waits += 1
  }

  /** Успешна операция на мача: backoff-ът се нулира, а другите повтарящи се мачове се събуждат (базата работи). */
  #success(rec: Rec): void {
    rec.attempts = 0
    const now = this.#now()
    if (now - this.#lastWakeAt < WAKE_MIN_INTERVAL_MS) return
    let woke = false
    for (const other of this.#order) {
      if (other === rec || other.status !== 'recovering' || other.nextAt <= now) continue
      other.nextAt = now
      other.attempts = 0
      this.#wakeups += 1
      woke = true
    }
    if (woke) this.#lastWakeAt = now
  }

  #settle(rec: Rec, status: DominoRecoveryMatchStatus, reason: string | null): void {
    rec.status = status
    rec.reason = reason
    rec.candidate = null
    rec.cancelDetail = null
    if (rec.source === 'runtime' && (status === 'closed' || status === 'cancelled' || status === 'missing')) {
      // Мачът вече не е в ход (приключен/анулиран/без запис): повреденият екземпляр не се връща — освобождава се от паметта (резултатът и outbox са в базата).
      try {
        this.#runtime.releaseMatch(rec.matchId)
      } catch {
        /* runtime е спрян */
      }
    }
  }
}

// ── Помощници ───────────────────────────────────────────────────────────────

function readLimits(input: Partial<DominoRecoveryLimits> | undefined): DominoRecoveryLimits {
  const limits: DominoRecoveryLimits = { ...DOMINO_RECOVERY_DEFAULT_LIMITS }
  if (input === undefined) return limits
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new DominoRecoveryError('invalid-config', 'options.limits: expected an object')
  for (const [key, value] of Object.entries(input)) {
    const bounds = (DOMINO_RECOVERY_LIMIT_BOUNDS as Record<string, readonly [number, number]>)[key]
    if (bounds === undefined) throw new DominoRecoveryError('invalid-config', `options.limits.${key}: unknown limit`)
    if (typeof value !== 'number' || !Number.isFinite(value) || value < bounds[0] || value > bounds[1]) throw new DominoRecoveryError('invalid-config', `options.limits.${key}: out of range`)
    ;(limits as Record<string, number>)[key] = value
  }
  return limits
}

/** Пауза преди опит номер `attempt` (0 е първото повторение): същият график като на store-а и runtime (0,5 → 15 s). */
export function dominoRecoveryRetryDelayMs(attempt: number): number {
  const index = Number.isSafeInteger(attempt) && attempt > 0 ? Math.min(attempt, DOMINO_STORE_RETRY_DELAYS_MS.length - 1) : 0
  return DOMINO_STORE_RETRY_DELAYS_MS[index]!
}

/** Пауза преди фоновото повторение номер `attempt` на мач в състояние `waiting` (1 → 5 → 15 → 30 → 60 s, таван 60 s). */
function waitDelayMs(attempt: number): number {
  const index = Number.isSafeInteger(attempt) && attempt > 0 ? Math.min(attempt, DOMINO_RECOVERY_WAIT_DELAYS_MS.length - 1) : 0
  return DOMINO_RECOVERY_WAIT_DELAYS_MS[index]!
}

function isStoreClosed(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'store-closed'
}

/** Кратък код на причината за диагностика в outbox (малки букви, цифри, тире; до 64 знака). */
function toDetail(detail: string): string {
  const cleaned = detail.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
  return /^[a-z]/.test(cleaned) ? cleaned : `d-${cleaned}`
}

/** Вътрешният вход с подменими зависимости (за тестовете и сървърния код, който го създава изрично). */
export function createDominoRecoveryWithDependencies(dependencies: DominoRecoveryDependencies, options: DominoRecoveryOptions = {}): DominoRecovery {
  return new DominoRecoveryController(dependencies, options)
}

/** Продукционният вход: реални таймери на Node.js. Не е свързан с общия старт на сървъра (Етап 4Г е изолиран). */
export function createDominoRecovery(dependencies: { store: DominoRecoveryStore; runtime: DominoRecoveryRuntime }, options: DominoRecoveryOptions = {}): DominoRecovery {
  if (typeof dependencies !== 'object' || dependencies === null || Object.keys(dependencies).some((key) => key !== 'store' && key !== 'runtime')) throw new DominoRecoveryError('invalid-config', 'dependencies: only store and runtime are accepted')
  const scheduler: DominoRecoveryScheduler = {
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setImmediate: (callback) => setImmediate(callback),
    clearImmediate: (handle) => clearImmediate(handle as ReturnType<typeof setImmediate>),
  }
  return new DominoRecoveryController({ store: dependencies.store, runtime: dependencies.runtime, scheduler }, options)
}

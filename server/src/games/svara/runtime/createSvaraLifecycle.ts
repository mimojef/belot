import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { svaraEpochNow, type SvaraDeadline, type SvaraDeadlineKind } from './svaraDeadlines.js'
export { SVARA_TURN_MS, SVARA_JOIN_MS, SVARA_PRESENCE_WAIT_MS, SVARA_DEAL_ENTRY_ANIMATION_MS, SVARA_DEAL_CARD_ANIMATION_MS,
  SVARA_DEAL_CARDS_PER_PLAYER, svaraDealingAnimationMs, type SvaraDeadline, type SvaraDeadlineKind } from './svaraDeadlines.js'
import type { SvaraPublicTable } from '../protocol/svaraSnapshotProtocol.js'
import { SvaraRuntimeError, type SvaraMatchRuntime, type SvaraSystemCommand } from './svaraMatchRuntime.js'
import { SvaraMatchError, type SvaraBotDecision } from '../engine/svaraMatch.js'
import { chooseMinimalSvaraBotDecision, type SvaraBotDecisionProvider } from './svaraBotMinimalDecision.js'
import { decideSvaraBot } from '../bots/svaraBotStrategies.js'
import { svaraProgressCommandId, svaraTimerCommandId } from './svaraSystemCommandIds.js'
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
 * Етап 3Б: грешка на самия lifecycle (не на правилата и не на записа). Непознат вид срок, несъгласувано състояние
 * или бот без позволено действие НИКОГА не се превръщат мълчаливо в друга команда (преди: непознат срок →
 * `finish-presence-wait`). Не е „write-failed“, затова не води до безкраен retry.
 */
export class SvaraLifecycleError extends Error {
  /** Срокът, чието изпълнение е пропаднало (попълва се от цикъла); по него се блокира само този срок до следващия опит. */
  generation: number | null = null
  deadlineKind: SvaraDeadlineKind | null = null
  /** Възможността, която не успя да се обслужи (попълва се от цикъла; идентификатори, без карти). */
  playerId: string | null = null
  roundId: string | null = null
  actionVersion: number | null = null
  constructor(readonly code: 'unexpected-deadline' | 'inconsistent-deadline' | 'bot-decision-failed', message: string) {
    super(message)
    this.name = 'SvaraLifecycleError'
  }
}

/** Грешка на правилата (двигателят или runtime-ът отказва командата) — различава се от грешка при запис. */
const isRuleRejection = (cause: unknown): boolean => cause instanceof SvaraMatchError || cause instanceof SvaraRuntimeError

/**
 * Етап 9Д.6: повторен опит за системна команда, чийто запис е пропаднал
 * (SvaraPersistenceError 'write-failed'): ЕДИН чакащ retry на мач, backoff
 * 0,5 → 1 → 2 → 4 → 8 → 15 s (таван), без блокиращо чакане (системните записи
 * са с busy_timeout 0 за самия запис). Само по тези константи — без други таймери.
 */
/**
 * Етап 3Г: бюджет на работата на таймерите на lifecycle-а — най-много SVARA_LIFECYCLE_TICK_BUDGET_MS ms работа в
 * прозорец от SVARA_LIFECYCLE_TICK_WINDOW_MS ms реално време. Когато много мачове имат съвпадащи срокове, Node изпълнява
 * таймерите им един след друг без да върне управлението; всеки callback е отделен запис (до десетки ms), а сборът
 * блокира цикъла (при 50 мача — стотици ms). След изразходване на бюджета останалите callback-и се отлагат до края на
 * прозореца (обикновен таймер, не активно чакане), така че цикълът да обслужва вход/изход между тях. Закъснението на
 * срок е най-много един прозорец (под 50 ms при срокове от секунди). Редът на командите в мача не се променя (всеки
 * callback пак преглежда състоянието и изпълнява само изтеклото). Докато бюджетът не е надхвърлен, не се създава нищо
 * допълнително (поведението е същото като преди). 0 изключва бюджета (за сравнение при измерване).
 */
export const SVARA_LIFECYCLE_TICK_BUDGET_MS = 20
export const SVARA_LIFECYCLE_TICK_WINDOW_MS = 50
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

/**
 * Етап 7Б: траен технически отказ на системно действие (напр. ботът няма позволен ход). Само идентификатори и броячи —
 * никакви карти, чипове на играчи, семе или решения на стратегията. Не променя играта и не взема решение вместо нея.
 */
export type SvaraStuckInfo = {
  matchId: string
  code: 'unexpected-deadline' | 'inconsistent-deadline' | 'bot-decision-failed'
  deadlineKind: SvaraDeadlineKind | null
  playerId: string | null
  roundId: string | null
  actionVersion: number | null
  /** Брой неуспешни опити в серията. */
  failures: number
  /** Първият неуспех / последният неуспех (по часовника на lifecycle-а, ms). */
  sinceAt: number
  lastAt: number
  /** Съобщението на последната грешка — без карти и без семе (виж runBotAction). */
  detail: string
}
export type SvaraStuckEvent = { kind: 'stuck' | 'resolved'; info: SvaraStuckInfo; /** Колко реда са пропуснати от защитата срещу спам от последния записан. */ suppressed: number }
/** Кога се записва ред за серия: на 1-ия, 5-ия и на всеки 20-и неуспех (най-много ~12 реда за час на мач при таван на backoff 15 s). */
export const svaraStuckShouldReport = (failures: number): boolean => failures === 1 || failures === 5 || (failures > 0 && failures % 20 === 0)
/** Обща защита от спам: най-много толкова реда за прозорец (при много заседнали мачове едновременно). */
export const SVARA_STUCK_REPORT_WINDOW_MS = 60_000
export const SVARA_STUCK_REPORT_MAX_PER_WINDOW = 10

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
  /** Етап 7Б: диагностика на траен технически отказ (ред `[svara-stuck]`): с ограничение на честотата; никога не хвърля. */
  onStuck?: (event: SvaraStuckEvent) => void
  /**
   * Решението на заместващия бот за една възможност. Без него се ползват окончателните стратегии (Етап 3В,
   * `decideSvaraBot`, по записаната стратегия на мача). Хвърляне или непозволено решение → безопасният минимален
   * резервен ход от текущото състояние (Р4). Договорът за чистота е в раздел 18.9.
   */
  botDecision?: SvaraBotDecisionProvider
  /** Етап 3Г: бюджет на тик в ms (подразбиране SVARA_LIFECYCLE_TICK_BUDGET_MS; 0 — без бюджет). */
  tickBudgetMs?: number
}) {
  const tickBudgetMs = deps.tickBudgetMs ?? SVARA_LIFECYCLE_TICK_BUDGET_MS
  // Прозорецът се мери по часовника на lifecycle-а (реален в production, управляем в тестовете — иначе виртуалното време
  // би течало без реално и отложеният срок би се отлагал безкрай), а работата — в реално процесорно време (performance.now).
  let windowStartedAt = Number.NEGATIVE_INFINITY
  let windowUsedMs = 0
  let deferredFires = 0
  /** Изразходваното от бюджета в текущия прозорец; при изтекъл прозорец — нов (тук се решава и колко остава до края му). */
  function budgetWindow(): { exhausted: boolean; untilEndMs: number } {
    const now = clock.now()
    if (now - windowStartedAt >= SVARA_LIFECYCLE_TICK_WINDOW_MS) { windowStartedAt = now; windowUsedMs = 0 }
    return { exhausted: tickBudgetMs > 0 && windowUsedMs >= tickBudgetMs, untilEndMs: Math.max(1, Math.ceil(windowStartedAt + SVARA_LIFECYCLE_TICK_WINDOW_MS - now)) }
  }
  const decide = deps.botDecision ?? decideSvaraBot
  const clock = deps.clock ?? realClock()
  const namespace = randomUUID()
  const schedules = new Map<string, Map<SvaraDeadlineKind, Entry>>()
  const continuations = new Map<string, () => void>()
  // Решението на бота за командата, която е в изпълнение (най-много една на мач): повторен опит след пропаднал запис
  // изпраща СЪЩОТО решение (същия отпечатък за същия идентификатор), дори стратегията да не е чиста функция.
  const botDecisions = new Map<string, { commandId: string; decision: SvaraBotDecision }>()
  // Изпълнение на срок, което пропадна по причина от lifecycle-а (напр. и стратегията, и резервният ход са отказани):
  // срокът се блокира до момента на следващия опит (същият backoff като при отказан запис). Докато е блокиран, мачът
  // не напредва автоматично и не се правят нови опити при всяка входяща команда — без hot loop и без спам в журнала.
  const blocks = new Map<string, { kind: SvaraDeadlineKind; generation: number; until: number }>()
  const running = new Set<string>()
  // Етап 9Д.6: най-много ЕДИН чакащ retry на мач; серията неуспехи се нулира при успех.
  const retries = new Map<string, () => void>()
  const failureStreaks = new Map<string, { failures: number; sinceMs: number }>()
  // Етап 7Б: текущо заседналите (трайно отказали) мачове — само за диагностика/админ изглед, не влияе на играта.
  const stuck = new Map<string, SvaraStuckInfo>()
  let stuckWindowStartedAt = Number.NEGATIVE_INFINITY
  let stuckWindowReports = 0
  let stuckSuppressed = 0
  let stopped = false

  /** Записва/обновява серията и, ако е уместно (и не е спам), я докладва. Диагностика: никога не хвърля и не променя състоянието. */
  function noteStuck(matchId: string, cause: SvaraLifecycleError, failures: number): void {
    try {
      const now = clock.now()
      const previous = stuck.get(matchId)
      const info: SvaraStuckInfo = {
        matchId, code: cause.code, deadlineKind: cause.deadlineKind, playerId: cause.playerId, roundId: cause.roundId, actionVersion: cause.actionVersion,
        failures, sinceAt: previous?.sinceAt ?? now, lastAt: now, detail: String(cause.message).slice(0, 600),
      }
      stuck.set(matchId, info)
      if (!svaraStuckShouldReport(failures)) return
      if (now - stuckWindowStartedAt >= SVARA_STUCK_REPORT_WINDOW_MS) { stuckWindowStartedAt = now; stuckWindowReports = 0 }
      if (stuckWindowReports >= SVARA_STUCK_REPORT_MAX_PER_WINDOW) { stuckSuppressed++; return }
      stuckWindowReports++
      const suppressed = stuckSuppressed
      stuckSuppressed = 0
      deps.onStuck?.({ kind: 'stuck', info: { ...info }, suppressed })
    } catch { /* диагностика */ }
  }
  function noteStuckResolved(matchId: string): void {
    const info = stuck.get(matchId)
    if (!info) return
    stuck.delete(matchId)
    try { deps.onStuck?.({ kind: 'resolved', info: { ...info }, suppressed: 0 }) } catch { /* диагностика */ }
  }

  function cancelRetry(matchId: string): void {
    retries.get(matchId)?.()
    retries.delete(matchId)
  }
  /** true → записът е пропаднал и е уместен повторен опит (сигурно или неясно неуспешен запис). */
  function isRetriable(cause: unknown): boolean {
    return (cause instanceof SvaraPersistenceError && cause.code === 'write-failed') || cause instanceof SvaraLifecycleError
  }
  /** Блокът е „жив“, докато блокираният срок още е текущият (смяна на възможността/ход/връщане на човека го прекратява). */
  function activeBlock(matchId: string): { kind: SvaraDeadlineKind; generation: number; until: number } | null {
    const block = blocks.get(matchId)
    if (!block) return null
    if (runtime.hasMatch(matchId) && runtime.getDeadlineGeneration(matchId, block.kind) === block.generation) return block
    blocks.delete(matchId)
    return null
  }
  const blockedNow = (matchId: string): boolean => { const block = activeBlock(matchId); return !!block && clock.now() < block.until }
  function scheduleRetry(matchId: string, cause: unknown): void {
    if (stopped || !isRetriable(cause) || !runtime.hasMatch(matchId)) return
    if (retries.has(matchId)) {
      // Вече има чакащ retry: новата грешка от lifecycle-а само блокира срока до него (без нов таймер).
      if (cause instanceof SvaraLifecycleError && cause.generation !== null && cause.deadlineKind !== null) {
        blocks.set(matchId, { kind: cause.deadlineKind, generation: cause.generation, until: clock.now() + svaraSystemRetryDelayMs(failureStreaks.get(matchId)?.failures ?? 1) })
      }
      return
    }
    const streak = failureStreaks.get(matchId) ?? { failures: 0, sinceMs: clock.now() }
    streak.failures += 1
    failureStreaks.set(matchId, streak)
    const delay = svaraSystemRetryDelayMs(streak.failures)
    if (cause instanceof SvaraLifecycleError && cause.generation !== null && cause.deadlineKind !== null) {
      blocks.set(matchId, { kind: cause.deadlineKind, generation: cause.generation, until: clock.now() + delay })
    }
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
    blocks.delete(matchId)
    cancelRetry(matchId)
    const streak = failureStreaks.get(matchId)
    if (!streak) return
    failureStreaks.delete(matchId)
    noteStuckResolved(matchId)
    try { deps.onSystemRetryRecovered?.({ matchId, failures: streak.failures, durationMs: clock.now() - streak.sinceMs }) } catch { /* диагностика */ }
  }

  function clear(matchId: string) {
    for (const entry of schedules.get(matchId)?.values() ?? []) entry.cancel()
    schedules.delete(matchId)
    botDecisions.delete(matchId)
    blocks.delete(matchId)
    cancelRetry(matchId)
    failureStreaks.delete(matchId)
    stuck.delete(matchId)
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
        // Условие А (18.8): callback, вече чакащ на опашката на отменен/изместен срок, не прави нищо. Записът трябва да е
        // същият обект И поколението му да е още текущото записано (паузата и смяната на ход дават ново поколение).
        if (stopped || schedules.get(matchId)?.get(kind) !== entry) return
        if (!runtime.hasMatch(matchId)) { clear(matchId); return }
        if (runtime.getDeadlineGeneration(matchId, kind) !== entry.generation) { refresh(matchId); return }
        if (clock.now() < entry.deadlineAt) { entry.cancel = clock.schedule(fire, entry.deadlineAt - clock.now()); return }
        // Бюджетът е изчерпан от други мачове → до края на прозореца (редът в мача не се променя: fire пак проверява състоянието).
        const window = budgetWindow()
        if (window.exhausted) { deferredFires++; entry.cancel = clock.schedule(fire, window.untilEndMs); return }
        const started = performance.now()
        try { sync(matchId) } catch (cause) { deps.onError?.(cause) } finally { if (tickBudgetMs > 0) windowUsedMs += performance.now() - started }
      }
      entry.cancel = clock.schedule(fire, Math.max(0, entry.deadlineAt - clock.now()))
    }
    if (entries.size) schedules.set(matchId, entries)
    else schedules.delete(matchId)
  }

  /**
   * Изтеклият срок, който трябва да се изпълни първи: по (deadlineAt, generation). По време на паузата след
   * напускане само нейният собствен срок е допустим — всички игрови срокове са замразени (записът им вече е изместен
   * от планировчика; това е втора защита и срещу срок, изтекъл преди паузата и още непреработен).
   */
  function due(matchId: string, paused = false): Entry | undefined {
    return [...schedules.get(matchId)?.values() ?? []].filter((entry) => clock.now() >= entry.deadlineAt && (!paused || entry.kind === 'exit-pause'))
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

  /** Изрично съпоставяне на вид срок → команда. Непознат или чужд за версията на правилата вид е грешка, не друга команда. */
  function commandForDeadline(matchId: string, expired: Entry, botRules: boolean): SvaraSystemCommand {
    const foreign = (): never => { throw new SvaraLifecycleError('unexpected-deadline', `deadline ${String(expired.kind)} does not belong to this match's rules`) }
    switch (expired.kind) {
      case 'turn': return { type: 'turn-timeout', playerId: expired.playerId!, roundId: expired.roundId!, actionVersion: expired.actionVersion }
      case 'dealing': return { type: 'finish-dealing', roundId: expired.roundId! }
      case 'svara-joining': return { type: 'close-svara-joining', roundId: expired.roundId! }
      case 'reveal-choice': return { type: 'expire-reveal-choice', roundId: expired.roundId! }
      case 'reveal-display': return { type: 'close-reveal-display', roundId: expired.roundId! }
      case 'showdown-display': return { type: 'advance-showdown-display', roundId: expired.roundId! }
      case 'payout-display': return { type: 'close-payout-display', roundId: expired.roundId! }
      case 'absence-limit': return botRules ? foreign() : { type: 'absence-limit-expired', playerId: expired.playerId! }
      case 'presence-wait': return botRules ? foreign() : { type: 'finish-presence-wait', winnerId: expired.playerId }
      case 'exit-pause': {
        if (!botRules) return foreign()
        const pause = runtime.getLifecycleView(matchId).pause
        if (!pause || JSON.stringify(['exit-pause', pause.id]) !== expired.key) throw new SvaraLifecycleError('inconsistent-deadline', 'exit-pause deadline does not match the state')
        return { type: 'finish-exit-pause', pauseId: pause.id }
      }
      default:
        throw new SvaraLifecycleError('unexpected-deadline', `unknown deadline kind ${String((expired as { kind?: unknown }).kind)}`)
    }
  }

  /**
   * Срокът `bot-action` → `bot-act`. Възможността се чете от СЪСТОЯНИЕТО при изпълнение (Р4), решението е на
   * стратегията, а при непозволено решение или грешка в нея — безопасният минимален ход от същото състояние. Отказът на
   * правилата не променя нищо (не е записан); отказът на записа (SQLite) се връща нагоре към retry-ното с backoff, а
   * същото решение (стратегията е детерминистична по записаното семе) дава същата команда → «дубликат» при неясен COMMIT.
   */
  function runBotAction(matchId: string, expired: Entry, commandId: string, botRules: boolean): void {
    if (!botRules) throw new SvaraLifecycleError('unexpected-deadline', 'bot-action deadline in a match under the old rules')
    const view = runtime.getLifecycleView(matchId)
    let request: { kind: 'turn' | 'join'; playerId: string; roundId: string; actionVersion: number; botMoves: number }
    if (view.botTurn && view.botTurn.playerId === expired.playerId && view.botTurn.roundId === expired.roundId && view.botTurn.actionVersion === expired.actionVersion) {
      request = { kind: 'turn', playerId: view.botTurn.playerId, roundId: view.botTurn.roundId, actionVersion: view.botTurn.actionVersion, botMoves: view.botTurn.botMoves }
    } else if (!view.botTurn && expired.playerId && view.roundId === expired.roundId && view.botJoinPlayerIds?.[0] === expired.playerId) {
      request = { kind: 'join', playerId: expired.playerId, roundId: view.roundId!, actionVersion: 0, botMoves: 0 }
    } else throw new SvaraLifecycleError('inconsistent-deadline', 'bot-action deadline does not match the open bot opportunity')
    const choices = runtime.getBotChoices(matchId, request)
    const rejections: string[] = []
    const act = (decision: SvaraBotDecision) => {
      botDecisions.set(matchId, { commandId, decision })
      try { system(matchId, { type: 'bot-act', ...request, decision }, commandId) } catch (cause) {
        // Отказ на правилата: решението не е записано и не се пази. Отказ на записа: решението остава за повторния опит.
        if (isRuleRejection(cause)) { botDecisions.delete(matchId); rejections.push(`${JSON.stringify(decision)}: ${(cause as Error).message}`) }
        throw cause
      }
      botDecisions.delete(matchId)
    }
    const pending = botDecisions.get(matchId)
    let decision: SvaraBotDecision | null = pending?.commandId === commandId ? pending.decision : null
    if (!decision) { try { decision = decide(choices) } catch { decision = null } }
    if (decision) {
      try { return act(decision) } catch (cause) { if (!isRuleRejection(cause)) throw cause }
    }
    const fallback = chooseMinimalSvaraBotDecision(choices)
    if (!decision || JSON.stringify(fallback) !== JSON.stringify(decision)) {
      try { return act(fallback) } catch (cause) { if (!isRuleRejection(cause)) throw cause }
    }
    // Само позволеното (суми/видове действия) — БЕЗ изгледа на бота (карти), семето и чужди данни: съобщението стига до журнала на сървъра.
    const allowed = { kind: choices.kind, botMoves: choices.botMoves, looked: choices.looked, canLook: choices.canLook, strategy: choices.strategy, options: choices.options }
    throw new SvaraLifecycleError('bot-decision-failed', `no allowed bot action for ${request.kind} of ${request.playerId}: ${rejections.join('; ')} | allowed ${JSON.stringify(allowed)}`)
  }

  function sync(matchId: string): void {
    if (stopped || running.has(matchId) || !runtime.hasMatch(matchId)) return
    // An incoming packet may flush overdue work before a scheduled yield.
    continuations.get(matchId)?.()
    continuations.delete(matchId)
    running.add(matchId)
    try {
      runSteps(matchId)
      // Докато има жив блок (срокът още чака следващия опит), чакащият retry и серията неуспехи се запазват.
      if (!activeBlock(matchId)) noteSuccess(matchId)
    } catch (cause) {
      scheduleRetry(matchId, cause)
      if (cause instanceof SvaraLifecycleError) noteStuck(matchId, cause, failureStreaks.get(matchId)?.failures ?? 1)
      // Грешките от lifecycle-а се докладват първия път и после на всеки 20-и опит (без спам); retry-ят е активен и мълчи.
      if (cause instanceof SvaraLifecycleError) {
        const failures = failureStreaks.get(matchId)?.failures ?? 1
        if (failures !== 1 && failures % SVARA_SYSTEM_RETRY_LOG_EVERY !== 0) return
      }
      throw cause
    } finally { running.delete(matchId) }
  }

  function runSteps(matchId: string): void {
    for (let step = 0; step < 16; step++) {
      refresh(matchId) // semantic fence: discard callbacks from an old actor/phase/wait owner
      if (blockedNow(matchId)) return // пропаднало изпълнение на срок: чака своя backoff, нищо друго не напредва
      const facts = runtime.getRulesFacts(matchId)
      const expired = due(matchId, facts.paused)
      if (expired) {
        // Новите правила: идентификаторът е функция на трайни данни (18.8) — същият след повторен опит и рестарт.
        // Старите правила пазят точно предишния формат (пространство на инстанцията).
        const commandId = facts.botRules ? svaraTimerCommandId(matchId, expired) : `${namespace}:timer:${expired.generation}`
        // IDs have their own system namespace. Failed transitions retain the
        // expired record: a retry cannot silently grant another 15s/5min.
        try {
          if (expired.kind === 'bot-action') runBotAction(matchId, expired, commandId, facts.botRules)
          else system(matchId, commandForDeadline(matchId, expired, facts.botRules), commandId)
        } catch (cause) {
          if (cause instanceof SvaraLifecycleError) { cause.generation = expired.generation; cause.deadlineKind = expired.kind; cause.playerId = expired.playerId; cause.roundId = expired.roundId; cause.actionVersion = expired.actionVersion }
          throw cause
        }
        continue
      }
      const command = runtime.getAutomaticCommand(matchId)
      if (!command) return
      const revision = runtime.getMatchRevision(matchId)
      system(matchId, command, facts.botRules ? svaraProgressCommandId(matchId, revision, command.type) : `${namespace}:progress:${revision}`)
    }
    refresh(matchId)
    if (due(matchId, runtime.getRulesFacts(matchId).paused) || runtime.getAutomaticCommand(matchId)) {
      const handle: () => void = clock.defer(() => {
        if (continuations.get(matchId) !== handle) return // остарял continuation (вече отменен или заменен)
        continuations.delete(matchId)
        try { sync(matchId) } catch (cause) { deps.onError?.(cause) }
      })
      continuations.set(matchId, handle)
    }
  }

  return {
    sync, refresh,
    timing(matchId: string) {
      const serverNow = clock.now()
      return { type: 'svara_match_timing' as const, matchId, revision: runtime.getMatchRevision(matchId), serverNow,
        // Бюджетът за отсъствие се показва по местата от snapshot-а (absenceDeadlineAt), не тук.
        deadlines: [...schedules.get(matchId)?.values() ?? []].filter((entry) => entry.kind !== 'absence-limit' && entry.kind !== 'bot-action').map((entry) => ({ kind: entry.kind,
          deadlineAt: entry.deadlineAt, remainingMs: Math.max(0, entry.deadlineAt - serverNow), playerId: entry.playerId })) }
    },
    /** Размери на вътрешните структури — за тестове и диагностика (без данни от мачовете). */
    diagnostics() {
      let timers = 0
      for (const entries of schedules.values()) timers += entries.size
      return { matches: schedules.size, deadlineTimers: timers, continuations: continuations.size, retries: retries.size, failureStreaks: failureStreaks.size,
        botDecisions: botDecisions.size, blocks: blocks.size, deferredFires }
    },
    /** Етап 7Б: текущо заседналите мачове (копия; само идентификатори и броячи). */
    stuckMatches(): SvaraStuckInfo[] { return [...stuck.values()].map((info) => ({ ...info })) },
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
      stuck.clear()
      botDecisions.clear()
      blocks.clear()
    },
  }
}

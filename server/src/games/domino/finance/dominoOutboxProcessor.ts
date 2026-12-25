// Домино — потребителят на outbox (Етап 6): изпълнява последващите ефекти на терминалните събития и маркира като доставено САМО изпълненото.
//
// Договор (заданието на собственика, т. 10; раздели 27 и 45.7 на docs/domino-architecture.md):
//   • Събитието (`match-finished` / `match-cancelled`) се записва в същата транзакция като края на мача. Потребителят го чете от трайния ред
//     (не от паметта), пуска ВСИЧКИ обработчици по ред и само ако всеки върне `done` вика `markOutboxDelivered`. Обработчик, който върне `retry` или хвърли,
//     оставя събитието НЕДОСТАВЕНО (със закъснение по график; след рестарт се чете наново). Нищо неизпълнено не се маркира като доставено.
//   • Обработчиците са идемпотентни: срив между обработчика и маркирането повтаря събитието; `idempotencyKey` е ключът на повторението.
//   • Недоставеното събитие блокира изтриването на профила на участник (5Ж) — затова събитие, чийто ефект не е изпълнен/сверен, остава видимо.
//   • Без обработчици потребителят не се създава (празен списък би маркирал всичко като доставено без изпълнен ефект).
//   • Времето и таймерите са през подадените зависимости (без реален часовник тук); грешката на един обработчик не спира останалите събития.
//   • Първият вграден обработчик — `createDominoFinanceSettlementHandler`: финансовият край на мача е доказан от ledger-а (виж `verifyDominoMatchSettlement`).

import type { DominoMatchStore } from '../store/dominoMatchStore.js'
import type { DominoOutboxEvent } from '../store/dominoStoreTypes.js'
import { verifyDominoMatchSettlement, type DominoFinanceReadDatabase } from './dominoFinanceReconcile.js'

export type DominoOutboxHandlerResult = 'done' | 'retry'
export type DominoOutboxHandler = { name: string; handle: (event: DominoOutboxEvent) => DominoOutboxHandlerResult }
export type DominoOutboxStorePort = Pick<DominoMatchStore, 'listPendingOutbox' | 'markOutboxDelivered'>

export interface DominoOutboxScheduler {
  setTimer(callback: () => void, delayMs: number): unknown
  clearTimer(handle: unknown): void
}

export type DominoOutboxProcessorDeps = {
  store: () => DominoOutboxStorePort | null
  handlers: readonly DominoOutboxHandler[]
  scheduler: DominoOutboxScheduler
  now: () => number
  onError: (cause: unknown) => void
  /** Събития на обработка (по подразбиране 20). */
  batchSize?: number
  /** Интервал на опреса (ms; по подразбиране 5000). */
  pollMs?: number
  /** Закъснение след неуспех по брой неуспешни опити (ms). */
  retryDelaysMs?: readonly number[]
}

export const DOMINO_OUTBOX_POLL_MS = 5000
export const DOMINO_OUTBOX_RETRY_DELAYS_MS: readonly number[] = Object.freeze([1000, 2000, 5000, 10_000, 30_000, 60_000])
const MAX_TRACKED_EVENTS = 1000

export type DominoOutboxPassResult = { examined: number; delivered: number; retried: number; skipped: number; storeUnavailable: boolean }

export function createDominoOutboxProcessor(deps: DominoOutboxProcessorDeps) {
  if (deps.handlers.length === 0) throw new Error('domino outbox: at least one handler is required (an empty list would mark unexecuted effects as delivered)')
  const batchSize = deps.batchSize ?? 20
  const pollMs = deps.pollMs ?? DOMINO_OUTBOX_POLL_MS
  const delays = deps.retryDelaysMs ?? DOMINO_OUTBOX_RETRY_DELAYS_MS
  const failures = new Map<number, { attempts: number; notBefore: number }>()
  let timer: unknown = null
  let kickTimer: unknown = null
  let started = false
  let stopped = false
  const counters = { passes: 0, delivered: 0, retried: 0, handlerErrors: 0, markFailures: 0, listFailures: 0 }

  function report(cause: unknown): void {
    try { deps.onError(cause) } catch { /* грешката на самия отчет не се разпространява */ }
  }
  function remember(outboxId: number, now: number): void {
    const previous = failures.get(outboxId)
    const attempts = (previous?.attempts ?? 0) + 1
    if (!failures.has(outboxId) && failures.size >= MAX_TRACKED_EVENTS) {
      const oldest = failures.keys().next()
      if (!oldest.done) failures.delete(oldest.value)
    }
    failures.set(outboxId, { attempts, notBefore: now + (delays[Math.min(attempts - 1, delays.length - 1)] ?? 1000) })
  }

  /** Един проход: чете недоставените събития и пуска обработчиците. Не хвърля. */
  function processOnce(): DominoOutboxPassResult {
    const result: DominoOutboxPassResult = { examined: 0, delivered: 0, retried: 0, skipped: 0, storeUnavailable: false }
    counters.passes += 1
    let store: DominoOutboxStorePort | null = null
    try { store = deps.store() } catch (cause) { report(cause) }
    if (store === null) { result.storeUnavailable = true; return result }
    let events: readonly DominoOutboxEvent[]
    try {
      const listed = store.listPendingOutbox(batchSize)
      if (listed.status !== 'ok') { counters.listFailures += 1; result.storeUnavailable = true; return result }
      events = listed.value
    } catch (cause) {
      counters.listFailures += 1
      result.storeUnavailable = true
      report(cause)
      return result
    }
    const now = deps.now()
    for (const event of events) {
      result.examined += 1
      const gate = failures.get(event.outboxId)
      if (gate !== undefined && now < gate.notBefore) { result.skipped += 1; continue }
      let allDone = true
      for (const handler of deps.handlers) {
        let verdict: DominoOutboxHandlerResult
        try {
          verdict = handler.handle(event)
        } catch (cause) {
          counters.handlerErrors += 1
          report(cause)
          verdict = 'retry'
        }
        if (verdict !== 'done') { allDone = false; break }
      }
      if (!allDone) {
        remember(event.outboxId, now)
        counters.retried += 1
        result.retried += 1
        continue
      }
      try {
        const marked = store.markOutboxDelivered(event.outboxId, deps.now())
        if (marked.status === 'done') {
          failures.delete(event.outboxId)
          counters.delivered += 1
          result.delivered += 1
        } else {
          counters.markFailures += 1
          remember(event.outboxId, now) // маркирането не е записано → събитието остава недоставено и се повтаря
          result.retried += 1
        }
      } catch (cause) {
        counters.markFailures += 1
        report(cause)
        remember(event.outboxId, now)
        result.retried += 1
      }
    }
    return result
  }

  function arm(delayMs: number): void {
    if (stopped || !started) return
    try {
      timer = deps.scheduler.setTimer(() => {
        timer = null
        try { processOnce() } catch (cause) { report(cause) }
        arm(pollMs)
      }, delayMs)
    } catch (cause) {
      report(cause)
      timer = null
    }
  }

  return {
    processOnce,
    /** Започва периодичния опрес (първото обръщение — след един интервал; `kick` го ускорява). */
    start(): void {
      if (started || stopped) return
      started = true
      arm(pollMs)
    },
    /** Скорошно събитие: проход при следващия цикъл (без чакане на интервала). Безопасно за много извиквания. */
    kick(): void {
      if (!started || stopped || kickTimer !== null) return
      try {
        kickTimer = deps.scheduler.setTimer(() => {
          kickTimer = null
          try { processOnce() } catch (cause) { report(cause) }
        }, 0)
      } catch (cause) {
        report(cause)
        kickTimer = null
      }
    },
    stop(): void {
      stopped = true
      for (const handle of [timer, kickTimer]) {
        if (handle === null) continue
        try { deps.scheduler.clearTimer(handle) } catch (cause) { report(cause) }
      }
      timer = null
      kickTimer = null
    },
    stats: () => ({ ...counters, tracked: failures.size, armed: timer !== null, started, stopped }),
  }
}

export type DominoOutboxProcessor = ReturnType<typeof createDominoOutboxProcessor>

/**
 * Вграденият обработчик на финансите: събитие се приема за изпълнено само когато ledger-ът доказва финансовия край на мача (награда за `match-finished`,
 * връщане за `match-cancelled`; безплатен мач — без финансов ред). Четецът липсва/недостъпен → `retry`; неусетено разминаване → `retry` и еднократен
 * (по събитие) сигнал през `onUnsettled`.
 */
export function createDominoFinanceSettlementHandler(options: {
  openReader: () => DominoFinanceReadDatabase | null
  onUnsettled?: (event: DominoOutboxEvent, codes: readonly string[]) => void
}): DominoOutboxHandler {
  const reported = new Set<number>()
  return {
    name: 'finance-settlement',
    handle(event) {
      const reader = options.openReader()
      if (reader === null) return 'retry'
      const verdict = verifyDominoMatchSettlement(reader, event.matchId, event.eventType)
      if (verdict.status === 'settled') { reported.delete(event.outboxId); return 'done' }
      if (!reported.has(event.outboxId) && reported.size < MAX_TRACKED_EVENTS) {
        reported.add(event.outboxId)
        try { options.onUnsettled?.(event, verdict.codes) } catch { /* сигналът не променя решението */ }
      }
      return 'retry'
    },
  }
}

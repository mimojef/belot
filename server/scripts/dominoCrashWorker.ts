/**
 * dominoCrashWorker — ОТДЕЛЕН СЪРВЪРЕН ПРОЦЕС за реалните тестове за надеждност на Домино (Етап 4Е). ТЕСТОВ код — извън `src`.
 *
 * Роли (аргумент `--role=`):
 *   • server     — продукционните входове (createDominoRuntime, createDominoRecovery, createDominoShutdown) върху РЕАЛНА изолирана SQLite база;
 *                  управлява се от процеса-родител през IPC (JSON съобщения); може да бъде прекратен принудително;
 *   • lockholder — друг процес, който държи РЕАЛЕН SQLite write lock (BEGIN IMMEDIATE) върху същата база, докато не получи „release“ или не бъде убит.
 *   • external   — (Етап 5Ж, R2) модел на ВЪНШЕН писател/четец на платформата върху същата база: кратки или дълги записи, периодичен checkpoint, дълъг читател (като резервното копие).
 *                  Връзката е с `busy_timeout = 5000` (като платформата); измерва изчакването за lock, BUSY и размера на WAL; управлява се с `run` и връща статистика.
 *
 * ПЛАН ЗА ПРЕКРАТЯВАНЕ (`arm`): процесът се самоубива с `process.kill(process.pid, 'SIGKILL')` в ТОЧНО определен момент:
 *   • before-commit        — в транзакцията на операцията, непосредствено ПРЕДИ `COMMIT`;
 *   • after-commit         — веднага СЛЕД успешен `COMMIT`, преди store-ът да върне резултат (потвърждението не е стигнало до никого);
 *   • after-store-return   — store-ът е върнал `committed`, но runtime още не е сменил паметта (RAM е стара, базата е нова);
 *   • in-notification      — паметта вече е сменена, но клиентът още няма отговор (уведомлението е първото действие след подмяната).
 * ВАЖНО (честно): прекратяването е РЕАЛНО (на Windows — TerminateProcess; на POSIX — SIGKILL; обработчици, finally и flush не се изпълняват), но
 * МОМЕНТЪТ се избира от инструментация в същия процес. Това НЕ е срив на ОС или токов удар: кешът на ОС остава, затова трайността при загуба на
 * захранването се осигурява само от fsync (synchronous = FULL) и не се доказва тук.
 */
import { performance, monitorEventLoopDelay } from 'node:perf_hooks'
import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { chooseDominoFallbackBotDecision, type DominoRoundView } from '../src/games/domino/engine/index.js'
import { createDominoRuntime } from '../src/games/domino/runtime/dominoRuntime.js'
import type { DominoRuntime, DominoRuntimeNotification } from '../src/games/domino/runtime/index.js'
import { createDominoMatchStoreForDatabase, type DominoMatchStore, type DominoStoreDatabase } from '../src/games/domino/store/dominoMatchStore.js'
import { createDominoRecovery } from '../src/games/domino/recovery/dominoRecovery.js'
import type { DominoRecovery } from '../src/games/domino/recovery/dominoRecoveryTypes.js'
import { createDominoShutdown } from '../src/games/domino/shutdown/dominoShutdown.js'
import type { DominoStoreEffect } from '../src/games/domino/store/index.js'
import { commandOfDecision } from './dominoTestBot.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

export type CrashPoint = 'before-commit' | 'after-commit' | 'after-store-return' | 'in-notification'
export type CrashPlan = {
  point: CrashPoint
  /** Операцията на store-а (за before/after-commit и after-store-return): createMatch | saveTransition | cancelMatch | finalizeFixedResult | markStopped. */
  op?: string
  matchId?: string
  /** Само преходът, който приключва мача (за saveTransition). */
  finishing?: boolean
  /** За in-notification: вид на уведомлението (напр. 'match-updated', 'match-recovered') и по избор задействане ('client' | 'system'). */
  notification?: string
  trigger?: 'client' | 'system'
  /** Кое по ред съвпадение (по подразбиране 1). */
  nth?: number
}

const args = Object.fromEntries(process.argv.slice(2).map((item) => { const [key, ...rest] = item.replace(/^--/, '').split('='); return [key!, rest.join('=')] }))
const role = args.role ?? 'server'
const dbFile = args.db
if (typeof dbFile !== 'string' || dbFile === '') throw new Error('--db=<file> is required')

const send = (message: unknown, done?: () => void): void => { process.send?.(message, undefined, undefined, done === undefined ? undefined : () => done()) }

/** Самоубийство: реално прекратяване на процеса без обработчици. Не се връща. */
function die(): never {
  process.kill(process.pid, 'SIGKILL')
  for (;;) { /* изчаква операционната система да прекрати процеса */ }
}

// ── Роля: държач на реален SQLite lock ─────────────────────────────────────

if (role === 'lockholder') {
  const database = new DatabaseSync(dbFile, { enableForeignKeyConstraints: true })
  process.on('message', (message: Loose) => {
    try {
      if (message.cmd === 'lock') {
        database.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;')
        send({ id: message.id, ok: true, result: { locked: true, pid: process.pid } })
      } else if (message.cmd === 'release') {
        database.exec(message.commit === true ? 'COMMIT;' : 'ROLLBACK;')
        send({ id: message.id, ok: true, result: { released: true } })
      } else if (message.cmd === 'exit') {
        database.close()
        send({ id: message.id, ok: true, result: {} }, () => process.exit(0))
      }
    } catch (error) {
      send({ id: message.id, ok: false, error: String(error) })
    }
  })
  send({ ready: true, role, pid: process.pid })
} else if (role === 'external') {
  const database = new DatabaseSync(dbFile, { enableForeignKeyConstraints: true })
  database.exec('PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS ext_load (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, payload TEXT NOT NULL);')
  const holdFor = (ms: number): void => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } // държи реалния lock; блокира САМО този процес
  const quantile = (values: number[], p: number): number => { if (values.length === 0) return 0; const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]! }
  const walSize = (): number => { try { return statSync(`${dbFile}-wal`).size } catch { return 0 } }
  type Pattern = { kind: 'writes' | 'checkpoint' | 'reader'; periodMs: number; holdMs?: number; durationMs: number; mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' }
  const runPattern = async (pattern: Pattern): Promise<Loose> => {
    const waits: number[] = []
    const totals: number[] = []
    let busy = 0
    let maxWal = walSize()
    let checkpointBusy = 0
    const payload = 'x'.repeat(3000)
    const insert = database.prepare('INSERT INTO ext_load (at, payload) VALUES (?, ?)')
    const stopAt = performance.now() + pattern.durationMs
    while (performance.now() < stopAt) {
      const began = performance.now()
      try {
        if (pattern.kind === 'writes') {
          database.exec('BEGIN IMMEDIATE;')
          const got = performance.now()
          waits.push(got - began)
          insert.run(Date.now(), payload)
          holdFor(pattern.holdMs ?? 0)
          database.exec('COMMIT;')
        } else if (pattern.kind === 'checkpoint') {
          const row = database.prepare(`PRAGMA wal_checkpoint(${pattern.mode ?? 'PASSIVE'})`).get() as { busy: number }
          if (Number(row.busy) !== 0) checkpointBusy += 1
          waits.push(performance.now() - began)
        } else {
          database.exec('BEGIN;')
          database.prepare('SELECT COUNT(*) AS n FROM domino_match_snapshots').get()
          waits.push(performance.now() - began)
          holdFor(pattern.holdMs ?? 0)
          database.exec('COMMIT;')
        }
      } catch (error) {
        busy += 1
        try { database.exec('ROLLBACK;') } catch { /* няма транзакция */ }
        void error
      }
      totals.push(performance.now() - began)
      maxWal = Math.max(maxWal, walSize())
      const rest = pattern.periodMs - (performance.now() - began)
      if (rest > 0) await new Promise((done) => setTimeout(done, rest))
    }
    return { n: totals.length, busyErrors: busy, checkpointBusy, waitP50: quantile(waits, 50), waitP95: quantile(waits, 95), waitP99: quantile(waits, 99), waitMax: waits.length === 0 ? 0 : Math.max(...waits), totalP95: quantile(totals, 95), totalMax: totals.length === 0 ? 0 : Math.max(...totals), maxWalBytes: maxWal, finalWalBytes: walSize() }
  }
  process.on('message', (message: Loose) => {
    if (message.cmd === 'run') {
      void runPattern(message.pattern as Pattern).then(
        (result) => send({ id: message.id, ok: true, result }),
        (error) => send({ id: message.id, ok: false, error: String(error) }),
      )
    } else if (message.cmd === 'exit') {
      try { database.close() } catch { /* затворена */ }
      send({ id: message.id, ok: true, result: {} }, () => process.exit(0))
    }
  })
  send({ ready: true, role, pid: process.pid })
} else {
  serverMain()
}

// ── Роля: сървър ────────────────────────────────────────────────────────────

function serverMain(): void {
  // План за прекратяване.
  const crasher = {
    plan: null as CrashPlan | null,
    hits: 0,
    op: null as { op: string; matchId: string | null; finishing: boolean } | null,
    matchesOp(plan: CrashPlan): boolean {
      const op = this.op
      if (op === null) return false
      if (plan.op !== undefined && plan.op !== op.op) return false
      if (plan.matchId !== undefined && plan.matchId !== op.matchId) return false
      if (plan.finishing === true && !op.finishing) return false
      return true
    },
    point(point: CrashPoint): void {
      const plan = this.plan
      if (plan === null || plan.point !== point || !this.matchesOp(plan)) return
      this.hits += 1
      if (this.hits >= (plan.nth ?? 1)) die()
    },
    notification(note: DominoRuntimeNotification): void {
      const plan = this.plan
      if (plan === null || plan.point !== 'in-notification' || plan.notification !== note.kind) return
      if (plan.matchId !== undefined && (note as Loose).matchId !== plan.matchId) return
      if (plan.trigger !== undefined && (note as Loose).trigger !== plan.trigger) return
      if (plan.finishing === true && (note as Loose).phase !== 'finished') return
      this.hits += 1
      if (this.hits >= (plan.nth ?? 1)) die()
    },
  }

  // Реалната връзка към базата; COMMIT се обгръща със „ПРЕДИ“ и „СЛЕД“ точките на прекратяване.
  const real = new DatabaseSync(dbFile, { enableForeignKeyConstraints: true })
  const crashDb: DominoStoreDatabase = {
    exec(sql: string): void {
      if (/^\s*COMMIT/i.test(sql)) {
        crasher.point('before-commit')
        real.exec(sql)
        crasher.point('after-commit')
        return
      }
      real.exec(sql)
    },
    prepare: (sql: string) => real.prepare(sql) as never,
    get isTransaction() { return real.isTransaction },
    close(): void { if (real.isOpen) real.close() },
  }
  const store: DominoMatchStore = createDominoMatchStoreForDatabase(crashDb)

  // Обвивка на store-а: контекст на операцията, време на записите и точката „след връщането на store-а“.
  const writeMs: number[] = []
  const wrapped: Record<string, unknown> = { ...store }
  const OPS = ['createMatch', 'saveTransition', 'cancelMatch', 'finalizeFixedResult', 'markStopped', 'resolveUnconfirmed'] as const
  for (const name of OPS) {
    const method = (store as unknown as Record<string, (...a: unknown[]) => Loose>)[name]!
    wrapped[name] = (...callArgs: unknown[]): unknown => {
      const first = callArgs[0] as Loose
      const matchId = name === 'saveTransition' || name === 'createMatch' ? (first?.snapshot?.state?.matchId ?? null) : name === 'cancelMatch' || name === 'finalizeFixedResult' ? (first?.matchId ?? null) : name === 'resolveUnconfirmed' ? first : null
      const finishing = name === 'saveTransition' && first?.snapshot?.state?.phase === 'finished'
      crasher.op = { op: name, matchId, finishing }
      const started = performance.now()
      let result: Loose
      try {
        result = method(...callArgs)
      } finally {
        crasher.op = null
      }
      if (name === 'saveTransition' || name === 'createMatch' || name === 'markStopped') writeMs.push(performance.now() - started)
      const committed = result?.status === 'committed' || result?.status === 'cancelled' || result?.status === 'finalized' || result?.status === 'done'
      if (committed) {
        crasher.op = { op: name, matchId, finishing }
        try { crasher.point('after-store-return') } finally { crasher.op = null }
      }
      return result
    }
  }

  // Модел на икономиката в САМАТА база: удръжка при старт, изплащане при край, връщане при анулиране (ledger с UNIQUE).
  let ledger = false
  const debitEffect: DominoStoreEffect = (tx, context) => {
    for (const profile of context.participants) tx.run("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'entry_debit', 500)", context.matchId, profile)
  }
  const payoutEffect: DominoStoreEffect = (tx, context) => {
    const total = Number((tx.get("SELECT COALESCE(SUM(amount), 0) AS n FROM test_ledger WHERE match_id = ? AND entry_type = 'entry_debit'", context.matchId) as Loose).n)
    tx.run("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'winner_payout', ?)", context.matchId, String(context.result!.winnerId), total)
  }
  const refundEffect: DominoStoreEffect = (tx, context) => {
    for (const debit of tx.all("SELECT profile_id, amount FROM test_ledger WHERE match_id = ? AND entry_type = 'entry_debit'", context.matchId)) {
      tx.run("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'entry_refund', ?)", context.matchId, String(debit.profile_id), Number(debit.amount))
    }
  }
  const persistence = Object.assign(wrapped, { effectsForFinish: (): unknown[] | undefined => (ledger ? [payoutEffect] : undefined) })

  // Runtime с продукционния вход; уведомленията се записват и могат да задействат прекратяване.
  const notes: Array<{ kind: string; matchId: string | null; revision: number | null; action: string | null; outcome: string | null }> = []
  /** Измерване при натоварване: закъснение на системните действия спрямо срока им (dueAt, записан след предишния преход на мача). */
  const measure = { active: false, dueAt: new Map<string, number>(), lateness: [] as number[], transitions: 0, system: 0, rejected: 0 }
  const loopHistogram = monitorEventLoopDelay({ resolution: 1 })
  loopHistogram.enable()
  const runtime: DominoRuntime = createDominoRuntime({
    onNotification: (note) => {
      const item = note as Loose
      notes.push({ kind: note.kind, matchId: item.matchId ?? null, revision: item.revision ?? null, action: item.action ?? null, outcome: item.outcome ?? null })
      crasher.notification(note)
      if (measure.active && (note.kind === 'match-updated' || note.kind === 'match-started') && typeof item.matchId === 'string') {
        measure.transitions += 1
        if (note.kind === 'match-updated' && item.trigger === 'system' && item.action !== 'infrastructure-pause') {
          measure.system += 1
          const due = measure.dueAt.get(item.matchId)
          if (due !== undefined) measure.lateness.push(Math.max(0, runtime.trustedNow() - due))
        }
        const timer = runtime.getMatchInfo(item.matchId)?.timer
        if (timer !== undefined && timer !== null) measure.dueAt.set(item.matchId, timer.dueAt)
      }
    },
    persistence: persistence as never,
    admission: args.admission === 'closed' ? 'closed' : 'open',
    // САМО за измерването (Етап 5Ж, N5): продукционната граница е 2000 едновременни мача; по-голям брой се измерва с изрично вдигнат лимит.
    ...(args.maxMatches === undefined || args.maxMatches === '' ? {} : { limits: { maxMatches: Number(args.maxMatches) } }),
  })
  let recovery: DominoRecovery | null = null

  const stateJson = (matchId: string): Loose => {
    const state = runtime.getMatchStateCopy(matchId)
    const info = runtime.getMatchInfo(matchId)
    return state === null ? null : { state, info }
  }

  const humanMove = (matchId: string): { actor: string; command: Record<string, unknown> } | null => {
    const state = runtime.getMatchStateCopy(matchId)
    if (state === null || state.phase === 'finished' || state.round.currentPlayerId === null) return null
    const mover = state.round.currentPlayerId
    const delivery = runtime.getDelivery(matchId, mover)
    if (delivery === null) return null
    const view = delivery.view.round as unknown as DominoRoundView
    return { actor: mover, command: commandOfDecision(view, chooseDominoFallbackBotDecision(view), matchId) }
  }

  /**
   * Старт с повторение при мекия бюджет на цикъла: масов старт в един синхронен цикъл получава „overloaded“ (проектно поведение, 4В) —
   * реалният извикващ изчаква следващия цикъл и повтаря. Всеки опит е напълно траен запис; отказът не променя нищо.
   */
  const startWithBackoff = async (input: Record<string, unknown>): Promise<void> => {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const started = runtime.startMatch(input as never) as Loose
      if (started.status === 'started') return
      if (!(started.status === 'rejected' && started.reason === 'overloaded')) throw new Error(`start ${String(input.matchId)}: ${JSON.stringify(started)}`)
      await new Promise((done) => setImmediate(done))
    }
    throw new Error(`start ${String(input.matchId)}: still overloaded after 500 cycles`)
  }

  const handlers: Record<string, (message: Loose) => Promise<unknown> | unknown> = {
    ping: () => ({ pid: process.pid, role }),
    arm: (message) => { crasher.plan = message.plan as CrashPlan; crasher.hits = 0; return { armed: true } },
    disarm: () => { crasher.plan = null; return { armed: false } },
    ledger: () => {
      const connection = new DatabaseSync(dbFile)
      try {
        connection.exec('CREATE TABLE IF NOT EXISTS test_ledger (match_id TEXT NOT NULL, profile_id TEXT NOT NULL, entry_type TEXT NOT NULL, amount INTEGER NOT NULL, UNIQUE (match_id, profile_id, entry_type));')
      } finally {
        connection.close()
      }
      ledger = true
      return { ledger: true }
    },
    start: (message) => runtime.startMatch({
      matchId: message.matchId, playerIds: message.players, table: { tableId: `t-${message.matchId}`, creatorProfileId: message.players[0], entryFee: 500 },
      ...(message.targetScore === undefined ? {} : { targetScore: message.targetScore }), ...(message.turnSeconds === undefined ? {} : { turnSeconds: message.turnSeconds }),
      ...(ledger ? { effects: [debitEffect] } : {}),
    }),
    move: (message) => {
      const move = humanMove(message.matchId)
      if (move === null) return { result: { status: 'rejected', reason: 'no-move' }, actor: null, command: null }
      return { result: runtime.submitClientCommand(message.matchId, move.actor, move.command), actor: move.actor, command: move.command }
    },
    peekMove: (message) => humanMove(message.matchId),
    submit: (message) => runtime.submitClientCommand(message.matchId, message.actor, message.command),
    leave: (message) => runtime.submitClientCommand(message.matchId, message.player, { type: 'leave', matchId: message.matchId, playerId: message.player }),
    resume: (message) => {
      const state = runtime.getMatchStateCopy(message.matchId)!
      return runtime.submitClientCommand(message.matchId, message.player, { type: 'resume', matchId: message.matchId, playerId: message.player, controlEpoch: state.controlEpoch[message.player] })
    },
    /** Отложено връщане: в ЕДИН синхронен цикъл изчаква човешкия срок да мине (ботът още не е действал) и иска връщане. */
    lateResume: (message) => {
      if (message.plan !== undefined) { crasher.plan = message.plan as CrashPlan; crasher.hits = 0 } // планът се въоръжава в СЪЩИЯ синхронен цикъл, преди заявката за връщане
      const before = runtime.getMatchStateCopy(message.matchId)!
      const timing = before.timing as Loose
      if (timing?.kind !== 'turn') return { result: { status: 'rejected', reason: 'not-a-turn' } }
      const deadline = timing.deadlineAt as number
      while (runtime.trustedNow() < deadline + 1) { /* закъснял runtime: човешкият срок минава, а таймерите не могат да се изпълнят (един синхронен цикъл) */ }
      const result = runtime.submitClientCommand(message.matchId, message.player, { type: 'resume', matchId: message.matchId, playerId: message.player, controlEpoch: before.controlEpoch[message.player] })
      return { result, stateAfter: stateJson(message.matchId) }
    },
    blockLoop: (message) => { const end = performance.now() + message.ms; while (performance.now() < end) { /* синхронно натоварване */ } return { blocked: message.ms } },
    state: (message) => stateJson(message.matchId),
    view: (message) => runtime.getDelivery(message.matchId, message.viewer),
    stats: () => ({ stats: runtime.getStats(), admission: runtime.admission }),
    notes: (message) => (message?.clear === true ? notes.splice(0) : [...notes]),
    writeLatency: (message) => { const out = [...writeMs]; if (message?.clear === true) writeMs.length = 0; return out },
    loopDelay: () => ({ p50: loopHistogram.percentile(50) / 1e6, p99: loopHistogram.percentile(99) / 1e6, max: loopHistogram.max / 1e6 }),
    storeStats: () => store.getStatsForServer(),
    recoverStart: (message) => {
      recovery = createDominoRecovery({ store: wrapped as never, runtime }, {
        ...(message.maxWorkMsPerTurn === undefined ? {} : { limits: { maxWorkMsPerTurn: message.maxWorkMsPerTurn } }),
        ...(ledger ? { effectsForCancel: () => [refundEffect], effectsForFinish: () => [payoutEffect] } : {}),
      })
      recovery.start()
      return { started: true }
    },
    recoveryReport: () => (recovery === null ? null : { readiness: recovery.getReadiness(), report: recovery.getReport() }),
    recover: async (message) => {
      recovery = createDominoRecovery({ store: wrapped as never, runtime }, {
        ...(message.maxWorkMsPerTurn === undefined ? {} : { limits: { maxWorkMsPerTurn: message.maxWorkMsPerTurn } }),
        ...(ledger ? { effectsForCancel: () => [refundEffect], effectsForFinish: () => [payoutEffect] } : {}),
      })
      const began = performance.now()
      recovery.start()
      const limit = began + (message.timeoutMs ?? 20_000)
      while (recovery.getReadiness() === 'recovering' && performance.now() < limit) await new Promise((done) => setTimeout(done, 2))
      return { readiness: recovery.getReadiness(), report: recovery.getReport(), recoverMs: performance.now() - began, clockNow: runtime.trustedNow() }
    },
    shutdown: async (message) => {
      const shutdown = createDominoShutdown({ runtime, store: wrapped as never, recovery: recovery ?? { stop(): void { /* възстановяване не е стартирано */ } } }, { ...(message?.maxStopMs === undefined && message?.maxMarkersPerTransaction === undefined ? {} : { limits: { ...(message?.maxStopMs === undefined ? {} : { maxStopMs: message.maxStopMs }), ...(message?.maxMarkersPerTransaction === undefined ? {} : { maxMarkersPerTransaction: message.maxMarkersPerTransaction }) } }) })
      const began = performance.now()
      const report = await shutdown.stop()
      return { report, stopMs: performance.now() - began }
    },
    /** Бързо създаване на много мача (за измерване на възстановяването): по реда на идентификатора; всеки трети мач получава един ход. */
    populate: async (message) => {
      const count = message.matches as number
      for (let index = 0; index < count; index += 1) {
        const id = `${message.prefix ?? 'p'}-${String(index).padStart(4, '0')}`
        const players = index % 4 === 0 ? [`${id}-a`, `${id}-b`, `${id}-c`, `${id}-d`] : [`${id}-a`, `${id}-b`]
        await startWithBackoff({ matchId: id, playerIds: players, table: { tableId: `t-${id}`, creatorProfileId: players[0], entryFee: 500 }, targetScore: 1000, turnSeconds: message.turnSeconds ?? 30 })
      }
      if (message.moves === true) {
        await new Promise((done) => setTimeout(done, 1100)) // краят на раздаването
        for (let index = 0; index < count; index += 3) {
          const id = `${message.prefix ?? 'p'}-${String(index).padStart(4, '0')}`
          const move = humanMove(id)
          if (move !== null) runtime.submitClientCommand(id, move.actor, move.command)
        }
      }
      return { started: count }
    },
    /** Натоварване: `matches` мача с хора, които мислят случайно време и играят (25 % от ходовете се пропускат → изтичане на срока и бот). Връща метриките. */
    load: async (message) => {
      let seedValue = (message.seed ?? 1) >>> 0
      const rand = (): number => { seedValue = (Math.imul(seedValue, 1664525) + 1013904223) >>> 0; return seedValue / 4294967296 }
      const count = message.matches as number
      const ids: string[] = []
      for (let index = 0; index < count; index += 1) {
        const id = `${message.prefix ?? 'ld'}-${String(index).padStart(4, '0')}`
        ids.push(id)
        const players = index % 4 === 0 ? [`${id}-a`, `${id}-b`, `${id}-c`, `${id}-d`] : [`${id}-a`, `${id}-b`]
        await startWithBackoff({ matchId: id, playerIds: players, table: { tableId: `t-${id}`, creatorProfileId: players[0], entryFee: 500 }, targetScore: 1000, turnSeconds: message.turnSeconds ?? 5 })
      }
      writeMs.length = 0
      loopHistogram.reset()
      measure.active = true
      measure.dueAt.clear()
      measure.lateness.length = 0
      measure.transitions = 0
      measure.system = 0
      measure.rejected = 0
      const utilizationBefore = performance.eventLoopUtilization()
      const began = performance.now()
      const until = began + (message.seconds as number) * 1000
      const thinkMin = (message.thinkMin ?? 300) as number
      const thinkMax = (message.thinkMax ?? 4000) as number
      const skip = (message.skip ?? 0.25) as number
      await new Promise<void>((finish) => {
        let open = 0
        const schedule = (id: string, delay: number): void => {
          open += 1
          setTimeout(() => {
            open -= 1
            if (performance.now() >= until || runtime.stopped) { if (open === 0) finish(); return }
            const state = runtime.getMatchStateCopy(id)
            let next = 150 + rand() * 250
            if (state !== null && state.phase !== 'finished' && state.timing?.kind === 'turn' && state.round.currentPlayerId !== null && state.control[state.round.currentPlayerId] === 'human') {
              if (rand() < skip) next = (state.config.turnSeconds * 1000) + 400
              else {
                const move = humanMove(id)
                if (move !== null) {
                  const answer = runtime.submitClientCommand(id, move.actor, move.command)
                  if ((answer as Loose).status !== 'accepted') measure.rejected += 1
                }
                next = thinkMin + rand() * (thinkMax - thinkMin)
              }
            }
            schedule(id, next)
          }, delay)
        }
        for (const id of ids) schedule(id, 1100 + rand() * 600)
      })
      measure.active = false
      const utilization = performance.eventLoopUtilization(utilizationBefore)
      const latencies = [...writeMs].sort((a, b) => a - b)
      const pick = (values: number[], p: number): number => (values.length === 0 ? 0 : values[Math.min(values.length - 1, Math.max(0, Math.ceil((p / 100) * values.length) - 1))]!)
      const lateness = [...measure.lateness].sort((a, b) => a - b)
      return {
        matches: count, seconds: (performance.now() - began) / 1000, transitions: measure.transitions, system: measure.system, rejected: measure.rejected,
        writes: { n: latencies.length, p50: pick(latencies, 50), p95: pick(latencies, 95), p99: pick(latencies, 99), p999: pick(latencies, 99.9), max: latencies.at(-1) ?? 0, over20: latencies.filter((value) => value > 20).length },
        loop: { p50: loopHistogram.percentile(50) / 1e6, p95: loopHistogram.percentile(95) / 1e6, p99: loopHistogram.percentile(99) / 1e6, max: loopHistogram.max / 1e6 },
        lateness: { n: lateness.length, p50: pick(lateness, 50), p95: pick(lateness, 95), p99: pick(lateness, 99), max: lateness.at(-1) ?? 0 },
        elu: utilization.utilization, stats: runtime.getStats(),
      }
    },
    exit: () => { setTimeout(() => process.exit(0), 20); return { exiting: true } },
  }

  process.on('message', async (message: Loose) => {
    try {
      const handler = handlers[message.cmd]
      if (handler === undefined) throw new Error(`unknown command ${String(message.cmd)}`)
      const result = await handler(message)
      send({ id: message.id, ok: true, result })
    } catch (error) {
      send({ id: message.id, ok: false, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) })
    }
  })
  // Само при изрична заявка (Linux/VPS): истинският SIGTERM пуска същия оркестратор, както би направил SIGTERM handler на интеграцията.
  if (args.sigterm === '1') {
    process.on('SIGTERM', () => {
      void Promise.resolve(handlers.shutdown!({})).then((outcome: unknown) => { send({ sigterm: true, outcome }, () => process.exit(0)) })
    })
  }
  send({ ready: true, role, pid: process.pid })
}


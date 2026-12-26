/**
 * checkDominoShutdownStage4D — Етап 4Д на Домино: контролирано спиране (SQLite store от 4Б върху ИЗОЛИРАНА тестова база; runtime от 4В; възстановяване от 4Г).
 *
 *   [1]  Ред на спирането: приемът е затворен първо; таймерите и повторенията са отменени; един маркер на мач; ревизията и savedAt не се променят; контролната сума е цяла
 *   [2]  Точно оставащо игрово време след спиране → възстановяване: чист ход, бот, отложено връщане, пауза, раздаване, просрочен срок
 *   [3]  Блокиран запис, чакаща компенсация и infrastructure-pause: времето е замразено от първия неуспешен опит (маркерът е по-ранен от спирането)
 *   [4]  Неясен COMMIT: записан кандидат се приема; незаписан отпада; недоказан — без маркер върху непотвърдена или остаряла ревизия; без анулиране
 *   [5]  Конкурентни случаи: спиране срещу клиентски ход, timeout, bot-act, приключване и неясен COMMIT
 *   [6]  Недостъпна база: ограничено време, повторения с backoff, без безкрайно чакане; неуспешен маркер → възстановяване по savedAt без анулиране
 *   [7]  Неясен COMMIT на самия маркер; атомарно обновяване на контролните суми
 *   [8]  Идемпотентност: повторен SIGTERM/stop; нищо не пише след финалния маркер
 *   [9]  Непредадени крайни резултати, outbox и непоказани резултати се запазват
 *   [10] Пълен цикъл спиране → старт → възстановяване на много мачове (котва stoppedAt за маркираните, savedAt за останалите)
 *   [11] API на runtime: beginStop, settleForStop, getStopManifest; конфигурация на спирането
 *   [12] Реални таймери на Node.js: продукционни входове, време за спиране на 20/100/200 мача
 *   [13] Изолация и документация
 *
 * Пускане: npm run check:domino-shutdown-stage4d (от папка server). Всяка проверка ползва собствена временна база.
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  chooseDominoFallbackBotDecision,
  getDominoPlayerStatus,
  type DominoMatchState,
  type DominoRoundView,
} from '../src/games/domino/engine/index.js'
import { createDominoRuntime } from '../src/games/domino/runtime/dominoRuntime.js'
import { createDominoRuntimeWithDependencies, type DominoRuntime, type DominoRuntimeLimits, type DominoRuntimeNotification } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { createDominoMatchStore, createDominoMatchStoreForDatabase, computeDominoSnapshotSha256, type DominoMatchStore } from '../src/games/domino/store/dominoMatchStore.js'
import { createDominoRecovery, createDominoRecoveryWithDependencies } from '../src/games/domino/recovery/dominoRecovery.js'
import type { DominoRecovery } from '../src/games/domino/recovery/dominoRecoveryTypes.js'
import { createDominoShutdown, createDominoShutdownWithDependencies, DominoShutdownError } from '../src/games/domino/shutdown/dominoShutdown.js'
import { DOMINO_SHUTDOWN_RETRY_DELAYS_MS, type DominoShutdown, type DominoShutdownOptions, type DominoShutdownReport } from '../src/games/domino/shutdown/dominoShutdownTypes.js'
import { createIsolatedDominoTestDb, type DominoTestDb } from './dominoTestDb.js'
import { E_BUSY, E_IOERR_FSYNC, E_IOERR_WRITE, FaultDb, SNAPSHOT_SELECT, isSql, sqliteError } from './dominoTestFaultDb.js'
import { commandOfDecision } from './dominoTestBot.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'
import { T0, seeded } from './dominoTestTable.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()

// ── Рамка на тестовете ──────────────────────────────────────────────────────

let passedChecks = 0
let failedChecks = 0
let assertions = 0

async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const checkStartedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - checkStartedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

function ok(condition: unknown, message = 'assertion'): void {
  assertions += 1
  assert.ok(condition, message)
}

function eq<T>(actual: T, expected: T, message?: string): void {
  assertions += 1
  assert.deepStrictEqual(actual, expected, message)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
const canon = (value: unknown): string => JSON.stringify(value)
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

// ── Стенд: „процес“ = собствена връзка към базата, store, runtime, часовник и scheduler ──

type ProcOptions = { seed?: number; admission?: 'open' | 'closed'; limits?: Partial<DominoRuntimeLimits> }

type Proc = {
  file: string
  raw: DatabaseSync
  fault: FaultDb
  store: DominoMatchStore
  /** Същият store през обвивка, която брои извикванията (runtime, възстановяване и спиране го ползват). */
  counted: Record<string, unknown>
  clock: FakeClock
  scheduler: FakeScheduler
  runtime: DominoRuntime
  notes: DominoRuntimeNotification[]
  calls: Record<string, number>
  /** Подробности на извикванията на markStopped (записи и очаквани ревизии) — за проверка „няма маркер върху остаряла ревизия“. */
  stopCalls: Array<Array<{ matchId: string; expectedRevision: number; stoppedAt: number | undefined }>>
  recovery: DominoRecovery | null
  shutdown: DominoShutdown | null
  close(): void
}

let storeTick = 1_800_000_000_000
const COUNTED = ['createMatch', 'saveTransition', 'resolveUnconfirmed', 'loadMatch', 'getTableRecord', 'getMatchResult', 'listParticipants', 'cancelMatch', 'finalizeFixedResult', 'listActiveMatchIds', 'listActiveCommitments', 'markStopped'] as const

function openProc(file: string, clock: FakeClock, options: ProcOptions = {}): Proc {
  const raw = new DatabaseSync(file, { enableForeignKeyConstraints: true })
  const fault = new FaultDb(new DatabaseSync(file, { enableForeignKeyConstraints: true }))
  const store = createDominoMatchStoreForDatabase(fault, { now: () => (storeTick += 1), failStop: (error) => { throw error } })
  const scheduler = new FakeScheduler(clock)
  const counted: Record<string, unknown> = { ...store }
  const calls: Record<string, number> = {}
  const stopCalls: Proc['stopCalls'] = []
  for (const name of COUNTED) {
    const method = (store as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!
    counted[name] = (...args: unknown[]): unknown => {
      calls[name] = (calls[name] ?? 0) + 1
      if (name === 'markStopped') stopCalls.push((args[0] as Array<{ matchId: string; expectedRevision: number; stoppedAt?: number }>).map((entry) => ({ matchId: entry.matchId, expectedRevision: entry.expectedRevision, stoppedAt: entry.stoppedAt })))
      return method(...args)
    }
  }
  const notes: DominoRuntimeNotification[] = []
  const seed = options.seed ?? 1
  const runtime = createDominoRuntimeWithDependencies(
    { clock, scheduler, random: seeded(seed), seedSource: seeded(seed + 1), seatRandom: seeded(seed + 2), workClock: () => 0 },
    { onNotification: (note) => { notes.push(note) }, persistence: counted as never, ...(options.admission === undefined ? {} : { admission: options.admission }), ...(options.limits === undefined ? {} : { limits: options.limits }) },
  )
  let closed = false
  return {
    file, raw, fault, store, counted, clock, scheduler, runtime, notes, calls, stopCalls, recovery: null, shutdown: null,
    close() {
      if (closed) return
      closed = true
      try { runtime.stop() } catch { /* спрян */ }
      try { store.close() } catch { /* затворен */ }
      try { if (raw.isOpen) raw.close() } catch { /* затворена */ }
    },
  }
}

const NO_RECOVERY = { stop(): void { /* няма възстановяване в този сценарий */ } }

function attachShutdown(proc: Proc, options: DominoShutdownOptions = {}): DominoShutdown {
  proc.shutdown = createDominoShutdownWithDependencies({ runtime: proc.runtime, store: proc.counted as never, recovery: proc.recovery ?? NO_RECOVERY, scheduler: proc.scheduler, now: () => proc.clock.value }, options)
  return proc.shutdown
}

/** Стартира спирането и движи цикли (immediate + малки стъпки на времето), докато не приключи. Връща отчета. */
function runShutdown(proc: Proc, shutdown: DominoShutdown = proc.shutdown!, stepMs = 25, limit = 5000): DominoShutdownReport {
  void shutdown.stop()
  for (let step = 0; step < limit && shutdown.getState() !== 'stopped'; step += 1) {
    proc.scheduler.runImmediates()
    if (shutdown.getState() === 'stopped') break
    proc.scheduler.advanceBy(stepMs)
  }
  const report = shutdown.getReport()
  if (report === null) throw new Error('the shutdown did not finish')
  return report
}

/** Старт на възстановяването върху файла (нов „процес“) — както в Етап 4Г. */
function recoverFile(file: string, clockAt: number): Proc {
  const proc = openProc(file, new FakeClock(clockAt), { admission: 'closed' })
  proc.recovery = createDominoRecoveryWithDependencies({ store: proc.counted as never, runtime: proc.runtime, scheduler: proc.scheduler, workClock: () => 0 })
  proc.recovery.start()
  for (let step = 0; step < 2000 && proc.recovery.getReadiness() === 'recovering'; step += 1) {
    proc.scheduler.runImmediates()
    if (proc.recovery.getReadiness() !== 'recovering') break
    proc.scheduler.advanceBy(100)
  }
  return proc
}

const PLAYERS2 = ['ann', 'bob']
const PLAYERS4 = ['ann', 'bob', 'cid', 'dan']

function startMatch(proc: Proc, id: string, players: string[] = PLAYERS2, extra: Record<string, unknown> = {}): void {
  const result = proc.runtime.startMatch({ matchId: id, playerIds: players, table: { tableId: `t-${id}`, creatorProfileId: players[0]!, entryFee: 500 }, ...extra })
  if (result.status !== 'started') throw new Error(`start ${id}: ${JSON.stringify(result)}`)
  assertions += 1
  proc.scheduler.runImmediates()
}

const stateOf = (proc: Proc, id: string): DominoMatchState => proc.runtime.getMatchStateCopy(id)!
const infoOf = (proc: Proc, id: string): Loose => proc.runtime.getMatchInfo(id)!
const rowCount = (raw: DatabaseSync, sql: string, ...params: unknown[]): number => Number((raw.prepare(sql).get(...(params as never[])) as { n: number }).n)
const dbRow = (raw: DatabaseSync, id: string): Loose => raw.prepare('SELECT revision, match_status, snapshot_json, snapshot_sha256 FROM domino_match_snapshots WHERE match_id = ?').get(id)
const snapshotOf = (raw: DatabaseSync, id: string): Loose => JSON.parse(dbRow(raw, id).snapshot_json)

function humanMove(proc: Proc, id: string): { actor: string; command: Record<string, unknown> } {
  const state = stateOf(proc, id)
  const mover = state.round.currentPlayerId!
  const view = proc.runtime.getDelivery(id, mover)!.view.round as unknown as DominoRoundView
  return { actor: mover, command: commandOfDecision(view, chooseDominoFallbackBotDecision(view), id) }
}

function submitHuman(proc: Proc, id: string): ReturnType<DominoRuntime['submitClientCommand']> {
  const move = humanMove(proc, id)
  return proc.runtime.submitClientCommand(id, move.actor, move.command)
}

/** Политика на тестовите играчи (както в проверката на 4Г): изтичане → бот; отложено връщане при закъснял runtime. */
type Policy = { idleEvery: number; resumeEvery: number; lateResume?: boolean }
const POLICY: Policy = { idleEvery: 3, resumeEvery: 1, lateResume: true }

function stepMatch(proc: Proc, id: string, policy: Policy = POLICY): 'moved' | 'advanced' | 'finished' {
  const state = stateOf(proc, id)
  if (state.phase === 'finished') return 'finished'
  const timing = state.timing
  if (timing?.kind === 'turn') {
    const current = state.round.currentPlayerId!
    if (state.control[current] === 'human' && timing.turnSeq % policy.idleEvery !== policy.idleEvery - 1) {
      if (submitHuman(proc, id).status === 'accepted') return 'moved'
    }
    if (policy.resumeEvery > 0 && timing.resumeRequestedAt === null && timing.turnSeq % policy.resumeEvery === 0 && state.control[current] === 'bot' && getDominoPlayerStatus(state.statuses, current) === 'active') {
      if (policy.lateResume === true) proc.clock.value = Math.max(proc.clock.value, timing.deadlineAt)
      const resumed = proc.runtime.submitClientCommand(id, current, { type: 'resume', matchId: id, playerId: current, controlEpoch: state.controlEpoch[current] })
      if (resumed.status === 'accepted') return 'moved'
    }
  }
  const dueAt = infoOf(proc, id).timer?.dueAt ?? proc.clock.value + 250
  proc.scheduler.advanceTo(Math.max(proc.clock.value, dueAt))
  proc.scheduler.runImmediates()
  return 'advanced'
}

/** Играе мача по политиката, докато `until` не е вярно (или до лимита). */
function playUntil(proc: Proc, id: string, until: (state: DominoMatchState) => boolean, maxSteps = 400, policy: Policy = POLICY): boolean {
  for (let step = 0; step < maxSteps; step += 1) {
    if (until(stateOf(proc, id))) return true
    if (stepMatch(proc, id, policy) === 'finished') return until(stateOf(proc, id))
  }
  return until(stateOf(proc, id))
}

/** Игровите срокове на състоянието спрямо дадена база (оставащо време): срок/край, срок на бота, заявка за връщане. */
function relativeTimes(state: DominoMatchState, base: number): Array<number | null> {
  const timing = state.timing as Loose
  if (timing === null) return []
  return [(timing.kind === 'turn' ? timing.deadlineAt : timing.endsAt) - base, timing.kind === 'turn' && timing.botActionAt !== null ? timing.botActionAt - base : null, timing.kind === 'turn' && timing.resumeRequestedAt !== null ? timing.resumeRequestedAt - base : null, timing.startedAt - base]
}

const failBegin = (proc: Proc, times = 1_000_000): ReturnType<FaultDb['inject']> => proc.fault.inject(isSql(/^BEGIN IMMEDIATE/, 'exec'), sqliteError(E_BUSY), { times })

const withDb = async (fn: (db: DominoTestDb, dir: string) => void | Promise<void>): Promise<void> => {
  const db = createIsolatedDominoTestDb()
  try {
    await fn(db, db.dir)
  } finally {
    try { db.dispose() } catch { /* дръжка, останала отворена от неуспешна проверка: не маскира първата грешка */ }
  }
}

/** „Рестарт“ след спирането: старият процес е затворен, новият възстановява от базата; връща и очакваните оставащи срокове за сравнение. */
function restartAndCompare(file: string, before: DominoMatchState, marker: number, id: string, downtimeMs = 17_000): { proc: Proc; recoveryAt: number } {
  const recoveryAt = marker + downtimeMs
  const proc = recoverFile(file, recoveryAt)
  eq(proc.recovery!.getReadiness(), 'ready')
  eq(proc.recovery!.getReport().matches.find((item) => item.matchId === id)?.status, 'recovered')
  eq(relativeTimes(stateOf(proc, id), recoveryAt), relativeTimes(before, marker), 'the remaining game time is exactly the one at the freeze point')
  return { proc, recoveryAt }
}

// ── [1] Ред на спирането ────────────────────────────────────────────────────

await check('[1] ред на спирането: приемът е затворен първо; таймерите и повторенията отменени; един маркер на мач; ревизията и savedAt не се менят; контролната сума е цяла', async () => {
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const proc = openProc(db.file, clock, { seed: 3 })
    try {
      const ids = ['s-1', 's-2', 's-3']
      for (const id of ids) startMatch(proc, id, [`${id}-a`, `${id}-b`])
      proc.scheduler.advanceTo(T0 + 1000)
      for (const id of ids) submitHuman(proc, id)
      proc.scheduler.advanceBy(2500)
      const before = Object.fromEntries(ids.map((id) => [id, { row: dbRow(proc.raw, id), snapshot: snapshotOf(proc.raw, id), state: stateOf(proc, id), revision: infoOf(proc, id).revision }]))
      ok(proc.scheduler.pending().length >= 3, 'timers exist before the stop')
      const notesBefore = proc.notes.length
      attachShutdown(proc)
      const stopTime = proc.clock.value
      const lateMove = humanMove(proc, 's-1') // ходът се подготвя преди спирането (след него runtime не дава изгледи)
      const report = runShutdown(proc)
      // Приемът е затворен първо; нищо не е прието след това.
      eq(proc.runtime.startMatch({ matchId: 'late', playerIds: PLAYERS2, table: { tableId: 't-late', creatorProfileId: 'ann', entryFee: 0 } }), { status: 'rejected', reason: 'runtime-stopped' })
      eq(proc.runtime.submitClientCommand('s-1', lateMove.actor, lateMove.command), { status: 'rejected', reason: 'runtime-stopped' })
      // Таймерите и повторенията са отменени.
      eq(proc.scheduler.pending().length, 0, 'no timer survives the stop')
      eq(proc.scheduler.pendingImmediates(), 0)
      // Един маркер на мач, върху точната ревизия, в ЕДНА транзакция.
      eq([report.status, report.marked, report.skipped, report.active, report.timedOut, report.error], ['complete', 3, 0, 3, false, null])
      eq(report.stoppedAt, stopTime)
      eq(proc.stopCalls.length, 1, 'one transaction for all matches')
      eq(proc.stopCalls[0]!.map((entry) => [entry.matchId, entry.expectedRevision]), ids.map((id) => [id, before[id]!.revision]))
      for (const id of ids) {
        const after = { row: dbRow(proc.raw, id), snapshot: snapshotOf(proc.raw, id) }
        eq(after.row.revision, before[id]!.revision, `${id}: the revision is unchanged`)
        eq(after.snapshot.savedAt, before[id]!.snapshot.savedAt, `${id}: savedAt is unchanged`)
        eq(after.snapshot.stoppedAt, stopTime, `${id}: stoppedAt = the time the intake was closed`)
        eq(canon(after.snapshot.state), canon(before[id]!.snapshot.state), `${id}: the game state is untouched`)
        eq(computeDominoSnapshotSha256(after.row.snapshot_json), after.row.snapshot_sha256, `${id}: the checksum is updated together with the text`)
        eq(after.row.match_status, 'in-progress')
      }
      eq(proc.notes.length, notesBefore, 'the stop publishes nothing by itself')
      eq(report.matches.map((item) => [item.matchId, item.outcome, item.stoppedAt, item.frozenEarlier]), ids.map((id) => [id, 'marked', stopTime, false]))
      // Последователни спирания по реда: затварянето на приема и замразяването на времето са ПРЕДИ записа на маркерите.
      eq(proc.calls['markStopped'], 1)
      proc.close()
    } finally {
      proc.close()
    }
  })
})

// ── [2] Точно оставащо време ────────────────────────────────────────────────

await check('[2] точно оставащо игрово време след спиране → възстановяване: чист ход, бот, отложено връщане, пауза, раздаване, просрочен срок', async () => {
  const scenarios: Array<{ name: string; build: (proc: Proc, id: string) => void; expectKind: (state: DominoMatchState) => boolean }> = [
    { name: 'clean human turn', build: (proc) => { proc.scheduler.advanceTo(T0 + 1000); proc.scheduler.advanceBy(4000) }, expectKind: (s) => s.timing?.kind === 'turn' && s.control[s.round.currentPlayerId!] === 'human' },
    { name: 'deal', build: (proc) => { proc.scheduler.advanceBy(300) }, expectKind: (s) => s.timing?.kind === 'deal' },
    {
      name: 'bot-controlled turn (the bot action is still ahead)',
      build: (proc, id) => {
        ok(playUntil(proc, id, (s) => s.timing?.kind === 'turn' && s.control[s.round.currentPlayerId!] === 'bot' && (s.timing as Loose).botActionAt !== null && (s.timing as Loose).botActionAt > proc.clock.value + 300), 'a bot-controlled turn was reached')
        proc.scheduler.advanceBy(150)
      },
      expectKind: (s) => s.timing?.kind === 'turn' && s.control[s.round.currentPlayerId!] === 'bot',
    },
    {
      name: 'deferred return pending',
      build: (proc, id) => { ok(playUntil(proc, id, (s) => s.timing?.kind === 'turn' && (s.timing as Loose).resumeRequestedAt !== null), 'a deferred return was reached') },
      expectKind: (s) => s.timing?.kind === 'turn' && (s.timing as Loose).resumeRequestedAt !== null,
    },
    { name: 'round pause', build: (proc, id) => { ok(playUntil(proc, id, (s) => s.timing?.kind === 'pause', 600, { idleEvery: 99, resumeEvery: 0 }), 'a round pause was reached'); proc.scheduler.advanceBy(900) }, expectKind: (s) => s.timing?.kind === 'pause' },
    {
      name: 'overdue deadline (the runtime is late)',
      build: (proc, id) => {
        proc.scheduler.advanceTo(T0 + 1000)
        const deadline = ((stateOf(proc, id).timing as Loose).deadlineAt) as number
        proc.clock.value = deadline + 3000 // сроковете още не са обработени
      },
      expectKind: (s) => s.timing?.kind === 'turn',
    },
  ]
  for (const scenario of scenarios) {
    await withDb(async (db) => {
      const clock = new FakeClock(T0)
      const proc = openProc(db.file, clock, { seed: 21 })
      try {
        const id = 'exact'
        startMatch(proc, id, PLAYERS4, { targetScore: 1000 })
        scenario.build(proc, id)
        ok(scenario.expectKind(stateOf(proc, id)), `${scenario.name}: the scenario state was reached`)
        attachShutdown(proc)
        const report = runShutdown(proc)
        eq(report.status, 'complete', scenario.name)
        const marker = report.matches[0]!.stoppedAt!
        const before = stateOf(proc, id) // състоянието в паметта = трайното (чист мач)
        const revisionBefore = infoOf(proc, id).revision
        proc.close()
        const { proc: next, recoveryAt } = restartAndCompare(db.file, before, marker, id)
        try {
          eq(next.recovery!.getReport().matches[0]!.anchor, 'stopped-at', `${scenario.name}: the anchor is the stop marker`)
          eq(next.recovery!.getReport().matches[0]!.downtimeMs, recoveryAt - marker)
          eq(infoOf(next, id).revision, revisionBefore + 1, `${scenario.name}: the stop did not change the revision; the recovery adds one`)
          if (scenario.name.startsWith('overdue')) {
            // Просрочен срок: изпълнява се веднага и точно веднъж след възстановяването.
            const turnsBefore = next.notes.filter((note) => note.kind === 'match-updated').length
            next.scheduler.advanceBy(1)
            next.scheduler.runImmediates()
            eq(next.notes.filter((note) => note.kind === 'match-updated' && (note as Loose).action === 'turn-timeout').length, 1, 'the overdue timeout runs exactly once')
            ok(next.notes.filter((note) => note.kind === 'match-updated').length >= turnsBefore + 1)
          }
        } finally {
          next.close()
        }
      } finally {
        proc.close()
      }
    })
  }
})

// ── [3] Блокиран запис, компенсация, infrastructure-pause ───────────────────

await check('[3] блокиран запис, чакаща компенсация и infrastructure-pause: времето е замразено от първия неуспешен опит (маркерът е по-ранен от спирането)', async () => {
  // (а) Блокиран запис (сигурно не е записан): маркерът е blockedSince, не моментът на спирането; оставащото време е това към първия неуспешен опит.
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const proc = openProc(db.file, clock, { seed: 5 })
    try {
      const id = 'blocked'
      startMatch(proc, id)
      proc.scheduler.advanceTo(T0 + 1000)
      proc.scheduler.advanceBy(3000)
      const deadline = (stateOf(proc, id).timing as Loose).deadlineAt as number
      const move = humanMove(proc, id)
      const blockedAt = proc.clock.value
      const fault = failBegin(proc)
      eq(proc.runtime.submitClientCommand(id, move.actor, move.command), { status: 'rejected', reason: 'server-unavailable' })
      proc.scheduler.advanceBy(6000) // блокирането продължава; повторенията със backoff не успяват
      eq(infoOf(proc, id).persistence.state, 'blocked')
      const stored = snapshotOf(proc.raw, id)
      fault.remaining = 0 // базата е достъпна за маркера; блокираното състояние на runtime остава (компенсацията още не е записана)
      attachShutdown(proc)
      const stopTime = proc.clock.value
      const report = runShutdown(proc)
      ok(stopTime > blockedAt + 5000)
      eq(report.matches[0]!.outcome, 'marked')
      eq(report.matches[0]!.stoppedAt, blockedAt, 'the marker is the first failed attempt, not the later stop')
      eq(report.matches[0]!.frozenEarlier, true)
      eq(proc.stopCalls[0]![0]!.stoppedAt, blockedAt)
      eq(snapshotOf(proc.raw, id).stoppedAt, blockedAt)
      eq(snapshotOf(proc.raw, id).savedAt, stored.savedAt)
      const before = stateOf(proc, id)
      proc.close()
      const { proc: next, recoveryAt } = restartAndCompare(db.file, before, blockedAt, id, 40_000)
      eq(relativeTimes(stateOf(next, id), recoveryAt)[0], deadline - blockedAt, 'the remaining time is the one at the first failed attempt: neither the blockage nor the stop consumed it')
      next.close()
    } finally {
      proc.close()
    }
  })
  // (б) Компенсацията (infrastructure-pause) е записана, после спиране: маркерът е моментът на спирането върху новата ревизия.
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const proc = openProc(db.file, clock, { seed: 6 })
    try {
      const id = 'paused'
      startMatch(proc, id)
      proc.scheduler.advanceTo(T0 + 1000)
      proc.scheduler.advanceBy(3000)
      const move = humanMove(proc, id)
      const fault = failBegin(proc)
      proc.runtime.submitClientCommand(id, move.actor, move.command)
      proc.scheduler.advanceBy(2500)
      fault.remaining = 0
      for (let step = 0; step < 80 && infoOf(proc, id).persistence.state !== 'ok'; step += 1) proc.scheduler.advanceBy(250)
      eq(infoOf(proc, id).persistence.state, 'ok')
      ok(proc.notes.some((note) => note.kind === 'match-updated' && (note as Loose).action === 'infrastructure-pause'), 'the infrastructure-pause was written')
      const revisionBefore = infoOf(proc, id).revision
      proc.scheduler.advanceBy(1200)
      attachShutdown(proc)
      const report = runShutdown(proc)
      eq(report.matches[0]!.frozenEarlier, false)
      const before = stateOf(proc, id)
      eq(infoOf(proc, id).revision, revisionBefore, 'the stop did not change the revision')
      proc.close()
      const { proc: next } = restartAndCompare(db.file, before, report.stoppedAt, id)
      next.close()
    } finally {
      proc.close()
    }
  })
  // (в) Блокиран мач и здрав мач в една транзакция: всеки със своя маркер.
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const proc = openProc(db.file, clock, { seed: 7 })
    try {
      startMatch(proc, 'a-bad', ['a1', 'a2'])
      startMatch(proc, 'b-ok', ['b1', 'b2'])
      proc.scheduler.advanceTo(T0 + 1000)
      proc.scheduler.advanceBy(2000)
      const blockedAt = proc.clock.value
      const fault = failBegin(proc)
      const move = humanMove(proc, 'a-bad')
      proc.runtime.submitClientCommand('a-bad', move.actor, move.command)
      proc.scheduler.advanceBy(4000)
      fault.remaining = 0
      attachShutdown(proc)
      const report = runShutdown(proc)
      eq(report.matches.map((item) => [item.matchId, item.stoppedAt === blockedAt ? 'frozen' : 'stop']), [['a-bad', 'frozen'], ['b-ok', 'stop']])
      eq(proc.stopCalls.length, 1, 'one transaction')
      proc.close()
    } finally {
      proc.close()
    }
  })
})

// ── [4] Неясен COMMIT ───────────────────────────────────────────────────────

await check('[4] неясен COMMIT: записан кандидат се приема; незаписан отпада; недоказан — без маркер върху непотвърдена или остаряла ревизия; без анулиране', async () => {
  const unclear = (proc: Proc, written: boolean): { commit: ReturnType<FaultDb['inject']>; read: ReturnType<FaultDb['inject']> } => {
    const commit = proc.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: written ? 'run-then-throw' : 'rollback-then-throw' })
    const read = proc.fault.inject((call) => commit.hits > 0 && call.kind === 'get' && SNAPSHOT_SELECT.test(call.sql), sqliteError(E_IOERR_WRITE), { times: 1_000_000 })
    return { commit, read }
  }
  for (const written of [true, false]) {
    await withDb(async (db) => {
      const clock = new FakeClock(T0)
      const proc = openProc(db.file, clock, { seed: 8 })
      try {
        const id = 'unc'
        startMatch(proc, id)
        proc.scheduler.advanceTo(T0 + 1000)
        proc.scheduler.advanceBy(2000)
        const revisionBefore = infoOf(proc, id).revision
        const move = humanMove(proc, id)
        const moveAt = proc.clock.value
        const { read } = unclear(proc, written)
        eq(proc.runtime.submitClientCommand(id, move.actor, move.command), { status: 'pending', matchId: id })
        proc.scheduler.advanceBy(5000)
        eq(infoOf(proc, id).persistence.state, 'unconfirmed')
        read.remaining = 0 // проверката вече е възможна — по време на спирането
        attachShutdown(proc)
        const report = runShutdown(proc)
        const resolved = proc.notes.filter((note) => note.kind === 'command-resolved')
        eq(resolved.length, 1, 'the pending client command gets its final answer during the stop')
        eq((resolved[0] as Loose).outcome, written ? 'accepted' : 'rejected')
        eq(report.settled.written + report.settled.notWritten, 1)
        eq(report.status, 'complete')
        eq(report.matches[0]!.stoppedAt, moveAt, 'the marker is the time the game time froze (the unclear attempt)')
        // Маркер НИКОГА върху остаряла ревизия: очакваната ревизия е истинската след проверката.
        eq(proc.stopCalls.flat().map((entry) => entry.expectedRevision), [written ? revisionBefore + 1 : revisionBefore])
        eq(dbRow(proc.raw, id).revision, written ? revisionBefore + 1 : revisionBefore)
        eq(snapshotOf(proc.raw, id).stoppedAt, moveAt)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_status = 'cancelled'"), 0, 'never cancelled')
        const before = stateOf(proc, id)
        proc.close()
        const { proc: next } = restartAndCompare(db.file, before, moveAt, id, 30_000)
        next.close()
      } finally {
        proc.close()
      }
    })
  }
  // Старт с неясен COMMIT при спирането: записан → мачът е активен и получава маркер; незаписан → отпада (match-start-failed), в базата няма нищо.
  for (const written of [true, false]) {
    await withDb(async (db) => {
      const proc = openProc(db.file, new FakeClock(T0), { seed: 31 })
      try {
        const { read } = unclear(proc, written)
        const started = proc.runtime.startMatch({ matchId: 'boot', playerIds: PLAYERS2, table: { tableId: 't-boot', creatorProfileId: 'ann', entryFee: 500 } })
        eq(started.status, 'unconfirmed')
        proc.scheduler.advanceBy(2000)
        read.remaining = 0
        attachShutdown(proc)
        const report = runShutdown(proc)
        eq(report.status, 'complete')
        if (written) {
          eq(report.matches.map((item) => [item.matchId, item.outcome, item.stoppedAt]), [['boot', 'marked', T0]], 'the started match is marked with the time its game time froze (its start)')
          eq(dbRow(proc.raw, 'boot').revision, 1)
          ok(proc.notes.some((note) => note.kind === 'match-started'), 'the start was confirmed by the proof')
        } else {
          eq(report.active, 0)
          ok(proc.notes.some((note) => note.kind === 'match-start-failed'))
          eq(rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_match_snapshots'), 0, 'nothing was written')
        }
      } finally {
        proc.close()
      }
    })
  }
  // Системно действие (изтичане на срока) с неясен COMMIT при спирането: записан → приет без компенсация; незаписан → отпада; маркерът е моментът на неясния опит.
  for (const written of [true, false]) {
    await withDb(async (db) => {
      const proc = openProc(db.file, new FakeClock(T0), { seed: 10 })
      try {
        const id = 'sys'
        startMatch(proc, id)
        proc.scheduler.advanceTo(T0 + 1000)
        const deadline = (stateOf(proc, id).timing as Loose).deadlineAt as number
        const revisionBefore = infoOf(proc, id).revision
        const { read } = unclear(proc, written)
        proc.scheduler.advanceTo(deadline) // изтичането на срока: системно действие с неясен COMMIT
        eq(infoOf(proc, id).persistence.state, 'unconfirmed')
        eq(proc.notes.filter((note) => note.kind === 'command-resolved').length, 0, 'a system action has no client answer')
        read.remaining = 0
        attachShutdown(proc)
        const report = runShutdown(proc)
        eq(report.status, 'complete')
        eq(report.matches[0]!.stoppedAt, deadline, 'the marker is the time of the unclear attempt')
        eq(dbRow(proc.raw, id).revision, written ? revisionBefore + 1 : revisionBefore)
        eq(proc.notes.filter((note) => note.kind === 'command-resolved').length, 0)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_status = 'cancelled'"), 0)
        const before = stateOf(proc, id)
        proc.close()
        const { proc: next } = restartAndCompare(db.file, before, deadline, id, 22_000)
        // След рестарта изтичането на срока е изпълнено точно веднъж общо (записаното преди спирането или просроченото след него).
        next.scheduler.advanceBy(1)
        next.scheduler.runImmediates()
        const after = stateOf(next, id)
        eq(Object.values(after.control).filter((control) => control === 'bot').length, 1, 'the timeout took effect exactly once: exactly one player was replaced by the bot')
        eq((after.timing as Loose).turnSeq, 2, 'one turn was completed by the timeout (not two)')
        next.close()
      } finally {
        proc.close()
      }
    })
  }
  // Недоказан неясен COMMIT до края на времето: без маркер върху непотвърдената ревизия; другите мачове се маркират; възстановяване по savedAt.
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const proc = openProc(db.file, clock, { seed: 9 })
    try {
      startMatch(proc, 'a-unclear', ['u1', 'u2'])
      startMatch(proc, 'b-clean', ['c1', 'c2'])
      proc.scheduler.advanceTo(T0 + 1000)
      proc.scheduler.advanceBy(2000)
      const move = humanMove(proc, 'a-unclear')
      const savedBefore = snapshotOf(proc.raw, 'a-unclear').savedAt
      // Проверката е невъзможна само докато се записва/проверява кандидатът на a-unclear (четенето на другия мач работи).
      let scoped = false
      const scope = (name: 'saveTransition' | 'resolveUnconfirmed'): void => {
        const original = proc.counted[name] as (...args: unknown[]) => unknown
        proc.counted[name] = (...args: unknown[]): unknown => {
          const target = name === 'saveTransition' ? (args[0] as Loose).snapshot.state.matchId : args[0]
          scoped = target === 'a-unclear'
          try { return original(...args) } finally { scoped = false }
        }
      }
      scope('saveTransition')
      scope('resolveUnconfirmed')
      const commit = proc.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
      const read = proc.fault.inject((call) => commit.hits > 0 && scoped && call.kind === 'get' && SNAPSHOT_SELECT.test(call.sql), sqliteError(E_IOERR_WRITE), { times: 1_000_000 })
      eq(proc.runtime.submitClientCommand('a-unclear', move.actor, move.command).status, 'pending')
      proc.scheduler.advanceBy(3000)
      attachShutdown(proc, { limits: { maxStopMs: 600 } })
      const report = runShutdown(proc)
      eq(report.matches.map((item) => [item.matchId, item.outcome]), [['a-unclear', 'skipped-unconfirmed'], ['b-clean', 'marked']])
      eq(report.status, 'partial')
      eq(report.timedOut, true, 'the bounded time ran out')
      ok(report.elapsedMs <= 600 + 50, `bounded: ${report.elapsedMs} ms`)
      eq(proc.stopCalls.flat().filter((entry) => entry.matchId === 'a-unclear').length, 0, 'no marker was even attempted over an unconfirmed revision')
      eq(snapshotOf(proc.raw, 'a-unclear').stoppedAt, null)
      // Следващият старт: кандидатът е записан (ревизия +1, savedAt на хода) → възстановяване по savedAt; нищо не е анулирано.
      read.remaining = 0
      proc.close()
      const next = recoverFile(db.file, clock.value + 25_000)
      const found = next.recovery!.getReport().matches
      eq(found.map((item) => [item.matchId, item.status, item.anchor]), [['a-unclear', 'recovered', 'saved-at'], ['b-clean', 'recovered', 'stopped-at']])
      ok(snapshotOf(next.raw, 'a-unclear').savedAt >= savedBefore)
      eq(rowCount(next.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_status = 'cancelled'"), 0)
      next.close()
    } finally {
      proc.close()
    }
  })
})

// ── [5] Конкурентни случаи ──────────────────────────────────────────────────

await check('[5] конкурентни случаи: спиране срещу клиентски ход, timeout, bot-act, приключване и неясен COMMIT', async () => {
  // Клиентски ход: приет преди спирането → трайно записан и маркиран; след спирането → отказан.
  await withDb(async (db) => {
    const proc = openProc(db.file, new FakeClock(T0), { seed: 11 })
    try {
      startMatch(proc, 'mv')
      proc.scheduler.advanceTo(T0 + 1000)
      const move = humanMove(proc, 'mv')
      eq(proc.runtime.submitClientCommand('mv', move.actor, move.command).status, 'accepted')
      const revision = infoOf(proc, 'mv').revision
      attachShutdown(proc)
      const late = humanMove(proc, 'mv')
      const report = runShutdown(proc)
      eq(dbRow(proc.raw, 'mv').revision, revision)
      eq(report.matches[0]!.revision, revision)
      eq(proc.runtime.submitClientCommand('mv', late.actor, late.command), { status: 'rejected', reason: 'runtime-stopped' })
      eq(dbRow(proc.raw, 'mv').revision, revision, 'a move after the stop is not applied')
    } finally {
      proc.close()
    }
  })
  // Timeout и bot-act, чийто таймер е вече „поставен за изпълнение“, но спирането е първо: остарял callback не пише; след рестарта просроченото се изпълнява веднъж.
  for (const kind of ['turn-timeout', 'bot-act'] as const) {
    await withDb(async (db) => {
      const proc = openProc(db.file, new FakeClock(T0), { seed: 12 })
      try {
        startMatch(proc, 'tm', PLAYERS4, { targetScore: 1000 })
        if (kind === 'turn-timeout') proc.scheduler.advanceTo(T0 + 1000)
        else ok(playUntil(proc, 'tm', (s) => s.timing?.kind === 'turn' && s.control[s.round.currentPlayerId!] === 'bot' && (s.timing as Loose).botActionAt !== null), 'a bot turn')
        const dueAt = infoOf(proc, 'tm').timer!.dueAt as number
        const queued = proc.scheduler.pending().find((timer) => timer.at === dueAt)
        ok(queued !== undefined, `the ${kind} timer exists`)
        const revision = infoOf(proc, 'tm').revision
        proc.clock.value = dueAt // срокът е настъпил, но таймерът още не е изпълнен
        attachShutdown(proc)
        const writesBefore = proc.calls['saveTransition'] ?? 0
        const report = runShutdown(proc)
        proc.scheduler.fire(queued!) // таймерът все пак се задейства след спирането (остарял callback)
        proc.scheduler.runImmediates()
        eq(proc.calls['saveTransition'] ?? 0, writesBefore, `a stale ${kind} callback never writes`)
        eq(infoOf(proc, 'tm').revision, revision)
        eq(report.status, 'complete')
        const before = stateOf(proc, 'tm')
        const marker = report.matches[0]!.stoppedAt!
        proc.close()
        const { proc: next } = restartAndCompare(db.file, before, marker, 'tm')
        // Просроченият срок: след възстановяването се изпълнява веднага и точно веднъж.
        next.scheduler.advanceBy(1)
        next.scheduler.runImmediates()
        eq(next.notes.filter((note) => note.kind === 'match-updated' && (note as Loose).action === kind).length, 1, `the overdue ${kind} runs exactly once after the restart`)
        next.close()
      } finally {
        proc.close()
      }
    })
  }
  // Приключване: ходът, който приключва мача, е приет преди спирането → краен резултат, outbox; без маркер за приключилия; непредаденият резултат се запазва.
  await withDb(async (db) => {
    const proc = openProc(db.file, new FakeClock(T0), { seed: 13 })
    try {
      startMatch(proc, 'fin', ['f1', 'f2'], { targetScore: 1 })
      startMatch(proc, 'run', ['r1', 'r2'], { targetScore: 1000 })
      proc.scheduler.advanceTo(T0 + 1000)
      ok(playUntil(proc, 'fin', (s) => s.phase === 'finished', 400, { idleEvery: 99, resumeEvery: 0 }), 'the match finished')
      attachShutdown(proc)
      const report = runShutdown(proc)
      eq(report.matches.map((item) => [item.matchId, item.outcome]), [['run', 'marked']], 'a finished match gets no marker')
      eq(report.undeliveredResults, 1, 'the unconfirmed final result is counted, not touched')
      eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = 'fin'"), 1)
      eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = 'fin' AND event_type = 'match-finished' AND delivered_at_ms IS NULL"), 1, 'the outbox event stays pending')
      eq((dbRow(proc.raw, 'fin') as Loose).match_status, 'finished')
      eq(proc.runtime.listUndeliveredResults().length, 1)
    } finally {
      proc.close()
    }
  })
  // Приключване с неясен COMMIT на самия краен преход: записан → приключен (без маркер); незаписан → отпада и мачът се маркира.
  for (const written of [true, false]) {
    await withDb(async (db) => {
      const proc = openProc(db.file, new FakeClock(T0), { seed: 14 })
      try {
        startMatch(proc, 'last', ['l1', 'l2'], { targetScore: 1 })
        proc.scheduler.advanceTo(T0 + 1000)
        // Играе до последния ход: армира неясния COMMIT за всеки ход; само приключващият създава резултат.
        let pendingAt: number | null = null
        for (let guard = 0; guard < 400 && pendingAt === null; guard += 1) {
          const state = stateOf(proc, 'last')
          if (state.phase === 'finished') break
          if (state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') {
            const commit = proc.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: written ? 'run-then-throw' : 'rollback-then-throw' })
            const read = proc.fault.inject((call) => commit.hits > 0 && call.kind === 'get' && SNAPSHOT_SELECT.test(call.sql), sqliteError(E_IOERR_WRITE), { times: 1_000_000 })
            const result = submitHuman(proc, 'last')
            if (result.status === 'pending') {
              pendingAt = proc.clock.value
              read.remaining = 0
              break
            }
            proc.fault.clear()
          } else stepMatch(proc, 'last', { idleEvery: 99, resumeEvery: 0 })
        }
        ok(pendingAt !== null, 'a command with an unclear COMMIT was produced')
        attachShutdown(proc)
        const report = runShutdown(proc)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_status = 'cancelled'"), 0)
        eq(report.status, 'complete')
        const finished = (dbRow(proc.raw, 'last') as Loose).match_status === 'finished'
        if (finished) {
          eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = 'last'"), 1, 'exactly one final result')
          eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = 'last' AND event_type = 'match-finished'"), 1)
          eq(report.matches.length, 0)
        } else eq(report.matches.map((item) => item.outcome), ['marked'])
      } finally {
        proc.close()
      }
    })
  }
})

// ── [6] Недостъпна база ─────────────────────────────────────────────────────

await check('[6] недостъпна база: ограничено време, повторения с backoff, без безкрайно чакане; неуспешен маркер → възстановяване по savedAt без анулиране', async () => {
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const proc = openProc(db.file, clock, { seed: 15 })
    try {
      const ids = ['d-1', 'd-2']
      for (const id of ids) startMatch(proc, id, [`${id}-a`, `${id}-b`])
      proc.scheduler.advanceTo(T0 + 1000)
      proc.scheduler.advanceBy(2500)
      const saved = Object.fromEntries(ids.map((id) => [id, snapshotOf(proc.raw, id)]))
      const fault = failBegin(proc)
      attachShutdown(proc, { limits: { maxStopMs: 1500 } })
      const began = proc.clock.value
      const attemptTimes: number[] = []
      const original = proc.counted['markStopped'] as (...args: unknown[]) => unknown
      proc.counted['markStopped'] = (...args: unknown[]): unknown => { attemptTimes.push(proc.clock.value - began); return original(...args) }
      const report = runShutdown(proc, proc.shutdown!, 10)
      eq(report.status, 'partial')
      eq(report.timedOut, true)
      ok(report.elapsedMs >= 1500 && report.elapsedMs <= 1500 + 60, `bounded by maxStopMs: ${report.elapsedMs} ms`)
      eq(report.matches.map((item) => item.outcome), ['skipped-unavailable', 'skipped-unavailable'])
      ok(report.attempts >= 4 && report.attempts <= 12, `a few attempts with backoff, not a busy loop: ${report.attempts}`)
      eq(attemptTimes.slice(0, 5), [0, 50, 150, 400, 900], 'the retries back off 50 → 100 → 250 → 500 ms')
      eq([...DOMINO_SHUTDOWN_RETRY_DELAYS_MS], [50, 100, 250, 500, 1000, 2000])
      eq(proc.scheduler.pending().length, 0, 'no timer survives')
      fault.remaining = 0
      for (const id of ids) {
        eq(snapshotOf(proc.raw, id).stoppedAt, null, `${id}: no marker`)
        eq(canon(snapshotOf(proc.raw, id)), canon(saved[id]), `${id}: the stored match is untouched`)
      }
      proc.close()
      // Следващият старт: котва savedAt; мачовете се възстановяват (без анулиране).
      const next = recoverFile(db.file, clock.value + 20_000)
      eq(next.recovery!.getReport().matches.map((item) => [item.status, item.anchor]), [['recovered', 'saved-at'], ['recovered', 'saved-at']])
      eq(rowCount(next.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_status = 'cancelled'"), 0)
      next.close()
    } finally {
      proc.close()
    }
  })
  // Базата се връща по време на спирането: маркерът се записва при следващия опит (в ограниченото време).
  await withDb(async (db) => {
    const proc = openProc(db.file, new FakeClock(T0), { seed: 16 })
    try {
      startMatch(proc, 'back')
      proc.scheduler.advanceTo(T0 + 1000)
      const fault = failBegin(proc, 2)
      attachShutdown(proc, { limits: { maxStopMs: 5000 } })
      const report = runShutdown(proc)
      eq(fault.hits, 2)
      eq(report.status, 'complete')
      eq(report.attempts, 3)
      eq(report.timedOut, false)
      ok(report.elapsedMs < 400, `the stop took ${report.elapsedMs} ms`)
      ok(snapshotOf(proc.raw, 'back').stoppedAt !== null)
    } finally {
      proc.close()
    }
  })
})

// ── [7] Неясен COMMIT на маркера и контролни суми ───────────────────────────

await check('[7] неясен COMMIT на самия маркер: проверка/повторение (идемпотентно); атомарно обновяване на контролните суми', async () => {
  for (const written of [true, false]) {
    await withDb(async (db) => {
      const proc = openProc(db.file, new FakeClock(T0), { seed: 17 })
      try {
        startMatch(proc, 'mk')
        proc.scheduler.advanceTo(T0 + 1000)
        const revision = infoOf(proc, 'mk').revision
        const saved = snapshotOf(proc.raw, 'mk')
        proc.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: written ? 'run-then-throw' : 'rollback-then-throw' })
        attachShutdown(proc)
        const report = runShutdown(proc)
        eq(report.status, 'complete')
        eq(report.matches[0]!.outcome === 'marked' || report.matches[0]!.outcome === 'already-marked', true)
        const row = dbRow(proc.raw, 'mk')
        eq(row.revision, revision)
        eq(computeDominoSnapshotSha256(row.snapshot_json), row.snapshot_sha256, 'the checksum matches the text')
        const after = JSON.parse(row.snapshot_json)
        eq(after.savedAt, saved.savedAt)
        eq(after.stoppedAt, report.stoppedAt)
        eq(canon(after.state), canon(saved.state))
        eq(proc.store.loadMatch('mk').status, 'loaded', 'the match loads and validates')
      } finally {
        proc.close()
      }
    })
  }
  // Всички редове след спиране: текстът и сумата са цели; без частично обновяване.
  await withDb(async (db) => {
    const proc = openProc(db.file, new FakeClock(T0), { seed: 18 })
    try {
      for (let index = 0; index < 20; index += 1) startMatch(proc, `m-${String(index).padStart(2, '0')}`, [`p${index}a`, `p${index}b`])
      proc.scheduler.advanceTo(T0 + 1500)
      attachShutdown(proc)
      const report = runShutdown(proc)
      eq(report.marked, 20)
      for (const row of proc.raw.prepare('SELECT match_id, snapshot_json, snapshot_sha256 FROM domino_match_snapshots').all() as Loose[]) {
        eq(computeDominoSnapshotSha256(row.snapshot_json), row.snapshot_sha256, `${row.match_id}: checksum`)
        eq(JSON.parse(row.snapshot_json).stoppedAt, report.stoppedAt)
      }
    } finally {
      proc.close()
    }
  })
})

// ── [8] Идемпотентност и нищо след финалния маркер ──────────────────────────

await check('[8] повторен SIGTERM/stop: същият Promise, без допълнителни ефекти; след финалния маркер нищо не пише', async () => {
  await withDb(async (db) => {
    const proc = openProc(db.file, new FakeClock(T0), { seed: 19 })
    try {
      startMatch(proc, 'one', ['o1', 'o2'])
      startMatch(proc, 'two', ['t1', 't2'])
      proc.scheduler.advanceTo(T0 + 1000)
      submitHuman(proc, 'one')
      let helperStops = 0
      const shutdown = attachShutdown(proc, { stopFirst: [{ stop: () => { helperStops += 1 } }] })
      const first = shutdown.stop()
      const second = shutdown.stop()
      eq(first === second, true, 'a repeated stop returns the very same Promise')
      eq(shutdown.getState(), 'stopped', 'the first step is synchronous')
      const report = await first
      const callsAfter = { ...proc.calls }
      const notesAfter = proc.notes.length
      const rowsAfter = canon(proc.raw.prepare('SELECT match_id, revision, snapshot_json, snapshot_sha256 FROM domino_match_snapshots ORDER BY match_id').all())
      for (let again = 0; again < 5; again += 1) eq((await shutdown.stop()) === report, true)
      eq(helperStops, 1, 'the helper modules are stopped once, first')
      eq(proc.calls, callsAfter, 'a repeated SIGTERM makes no store call')
      eq(proc.notes.length, notesAfter)
      eq(proc.stopCalls.length, 1)
      // Нищо не може да пише след финалния маркер: часове по-късно, с всякакви извиквания.
      proc.scheduler.advanceBy(7_200_000)
      proc.scheduler.runImmediates()
      eq(proc.scheduler.pending().length, 0)
      eq(proc.runtime.startMatch({ matchId: 'x', playerIds: PLAYERS2, table: { tableId: 'tx', creatorProfileId: 'ann', entryFee: 0 } }), { status: 'rejected', reason: 'runtime-stopped' })
      eq(proc.runtime.beginStop().status, 'already-stopping')
      eq(proc.runtime.settleForStop().written, 0)
      proc.runtime.stop()
      eq(proc.calls, callsAfter, 'no store call after the final marker')
      eq(canon(proc.raw.prepare('SELECT match_id, revision, snapshot_json, snapshot_sha256 FROM domino_match_snapshots ORDER BY match_id').all()), rowsAfter, 'the stored matches did not change')
      eq(shutdown.getState(), 'stopped')
    } finally {
      proc.close()
    }
  })
  // Директно runtime.stop() (без оркестратор) не губи нищо и не пише; последващото спиране маркира с последния наблюдаван момент.
  await withDb(async (db) => {
    const proc = openProc(db.file, new FakeClock(T0), { seed: 20 })
    try {
      startMatch(proc, 'direct')
      proc.scheduler.advanceTo(T0 + 1000)
      proc.runtime.stop()
      proc.clock.value += 9000
      attachShutdown(proc)
      const report = runShutdown(proc)
      ok(report.stoppedAt <= T0 + 1000, 'the time of a direct stop() is the last observed moment — never later')
      eq(report.matches[0]!.outcome, 'marked')
    } finally {
      proc.close()
    }
  })
})

// ── [9] Непредадени резултати и outbox ──────────────────────────────────────

await check('[9] непредадените крайни резултати, outbox събитията и информацията за непоказани резултати се запазват', async () => {
  await withDb(async (db) => {
    const proc = openProc(db.file, new FakeClock(T0), { seed: 22 })
    try {
      startMatch(proc, 'done', ['w1', 'w2'], { targetScore: 1 })
      startMatch(proc, 'live', ['v1', 'v2'], { targetScore: 1000 })
      proc.scheduler.advanceTo(T0 + 1000)
      ok(playUntil(proc, 'done', (s) => s.phase === 'finished', 400, { idleEvery: 99, resumeEvery: 0 }))
      const winner = ((proc.store.getMatchResult('done') as Loose).value.winnerProfileId) as string
      const snapshot = (raw: DatabaseSync): string => canon({
        results: raw.prepare('SELECT * FROM domino_match_results').all(), outbox: raw.prepare('SELECT * FROM domino_outbox ORDER BY outbox_id').all(),
        players: raw.prepare('SELECT match_id, profile_id, commitment, result_due, result_seen_at_ms, final_score FROM domino_match_players WHERE match_id = ? ORDER BY seat').all('done'),
        row: raw.prepare('SELECT revision, match_status, snapshot_sha256 FROM domino_match_snapshots WHERE match_id = ?').get('done'),
      })
      const before = snapshot(proc.raw)
      const unseen = canon(proc.store.findUnseenResults(winner))
      const pendingOutbox = canon(proc.store.listPendingOutbox(100))
      attachShutdown(proc)
      const report = runShutdown(proc)
      eq(report.undeliveredResults, 1)
      eq(snapshot(proc.raw), before, 'the final result, the outbox and the unseen-result flags are byte-identical')
      eq(canon(proc.store.findUnseenResults(winner)), unseen)
      eq(canon(proc.store.listPendingOutbox(100)), pendingOutbox, 'the outbox is still pending — the stop never marks it delivered')
      eq(rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_outbox WHERE delivered_at_ms IS NOT NULL'), 0)
      proc.close()
      // След рестарта резултатът още е непоказан и непредаден; живият мач се възстановява.
      const next = recoverFile(db.file, T0 + 600_000)
      eq(next.recovery!.getReport().matches.map((item) => [item.matchId, item.status]), [['live', 'recovered']])
      eq(snapshot(next.raw), before)
      eq(canon(next.store.findUnseenResults(winner)), unseen)
      next.close()
    } finally {
      proc.close()
    }
  })
})

// ── [10] Пълен цикъл ────────────────────────────────────────────────────────

await check('[10] пълен цикъл спиране → старт → възстановяване на много мачове: котва stoppedAt за маркираните, savedAt за останалите; състоянието е непроменено', async () => {
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const proc = openProc(db.file, clock, { seed: 23 })
    try {
      const ids = Array.from({ length: 30 }, (_, index) => `c-${String(index).padStart(2, '0')}`)
      for (const id of ids) startMatch(proc, id, [`${id}-a`, `${id}-b`])
      proc.scheduler.advanceTo(T0 + 1000)
      for (const [index, id] of ids.entries()) {
        if (index % 3 === 0) submitHuman(proc, id)
        if (index % 5 === 0) proc.scheduler.advanceBy(200)
      }
      proc.scheduler.advanceBy(3000)
      const before = Object.fromEntries(ids.map((id) => [id, stateOf(proc, id)]))
      attachShutdown(proc)
      const report = runShutdown(proc)
      eq([report.marked, report.skipped], [30, 0])
      proc.close()
      const next = recoverFile(db.file, report.stoppedAt + 45_000)
      const recovered = next.recovery!.getReport()
      eq([recovered.recovered, recovered.cancelled, recovered.waiting], [30, 0, 0])
      for (const item of recovered.matches) {
        eq(item.anchor, 'stopped-at')
        eq(item.downtimeMs, 45_000)
        eq(relativeTimes(stateOf(next, item.matchId), report.stoppedAt + 45_000), relativeTimes(before[item.matchId]!, report.stoppedAt), `${item.matchId}: exact remaining time`)
      }
      next.close()
    } finally {
      proc.close()
    }
  })
})

// ── [11] API на runtime и конфигурация ──────────────────────────────────────

await check('[11] runtime: beginStop, settleForStop, getStopManifest; конфигурация на спирането', async () => {
  const clock = new FakeClock(T0)
  const scheduler = new FakeScheduler(clock)
  const notes: DominoRuntimeNotification[] = []
  // Без store: манифестът е празен; спирането е безопасно.
  const plain = createDominoRuntimeWithDependencies({ clock, scheduler, random: seeded(1), seedSource: seeded(2), seatRandom: seeded(3) }, { onNotification: (note) => { notes.push(note) } })
  plain.startMatch({ matchId: 'p', playerIds: PLAYERS2 })
  eq(plain.getStopManifest(), [])
  eq(plain.settleForStop(), { written: 0, notWritten: 0, unknown: 0, faulted: 0, busy: false }, 'settle before the stop does nothing')
  const begin = plain.beginStop()
  eq([begin.status, (begin as Loose).stoppedAt], ['stopping', T0])
  eq(plain.beginStop(), { status: 'already-stopping', stoppedAt: T0 })
  eq(scheduler.pending().length, 0)
  eq(plain.getStopManifest(), [])
  // Отказани входове.
  assert.throws(() => createDominoShutdown({ runtime: {} as never, store: {} as never, recovery: NO_RECOVERY }), (error) => error instanceof DominoShutdownError)
  assert.throws(() => createDominoShutdown({ runtime: plain, store: { markStopped: () => undefined } as never, recovery: NO_RECOVERY, extra: 1 } as never), (error) => error instanceof DominoShutdownError)
  for (const limits of [{ maxStopMs: 10 }, { maxStopMs: 500_000 }, { maxStopMs: Number.NaN }, { unknown: 1 }] as unknown[]) {
    assert.throws(() => createDominoShutdown({ runtime: plain, store: { markStopped: () => undefined } as never, recovery: NO_RECOVERY }, { limits } as never), (error) => error instanceof DominoShutdownError, JSON.stringify(limits))
  }
  assert.throws(() => createDominoShutdown({ runtime: plain, store: { markStopped: () => undefined } as never, recovery: NO_RECOVERY }, { stopFirst: [{}] } as never), (error) => error instanceof DominoShutdownError)
  assertions += 6
  ok(createDominoShutdown({ runtime: plain, store: { markStopped: () => undefined } as never, recovery: NO_RECOVERY }, { limits: { maxStopMs: 1000 } }).getState() === 'running')
  // „Зает“ runtime: beginStop се повтаря в следващия цикъл (вика се от получател на уведомление).
  await withDb(async (db) => {
    const proc = openProc(db.file, new FakeClock(T0), { seed: 24 })
    try {
      startMatch(proc, 'busy')
      proc.scheduler.advanceTo(T0 + 1000)
      let busyAnswer: string | null = null
      const rebuilt = createDominoRuntimeWithDependencies({ clock: proc.clock, scheduler: proc.scheduler, random: seeded(1), seedSource: seeded(2), seatRandom: seeded(3), workClock: () => 0 }, {
        persistence: proc.counted as never,
        onNotification: (note) => { if (note.kind === 'match-started') busyAnswer = rebuiltRef.current!.beginStop().status },
      })
      const rebuiltRef: { current: DominoRuntime | null } = { current: rebuilt }
      rebuilt.startMatch({ matchId: 'inside', playerIds: ['i1', 'i2'], table: { tableId: 't-inside', creatorProfileId: 'i1', entryFee: 0 } })
      eq(busyAnswer, 'busy', 'beginStop from inside a notification is refused (retry in the next turn)')
      rebuilt.stop()
    } finally {
      proc.close()
    }
  })
})

// ── [12] Реални таймери ─────────────────────────────────────────────────────

await check('[12] реални таймери на Node.js с продукционните входове: време за спиране на 20 / 100 / 200 мача, event loop, пълен цикъл', async () => {
  for (const count of [20, 100, 200]) {
    await withDb(async (db) => {
      const clock = new FakeClock(T0)
      const origin = openProc(db.file, clock, { seed: 30 })
      try {
        for (let index = 0; index < count; index += 1) {
          const id = `rt-${String(index).padStart(4, '0')}`
          startMatch(origin, id, [`${id}-a`, `${id}-b`])
          if (index % 10 === 9) origin.scheduler.advanceBy(100)
        }
        origin.close()
      } finally {
        origin.close()
      }
      // Продукционни входове: реален часовник, реални таймери; стартовите състояния са „стари“ → възстановяването ги връща в днешното време.
      const store = await createDominoMatchStore(db.file, { failStop: (error) => { throw error } })
      const runtime = createDominoRuntime({ onNotification: () => undefined, persistence: store as never, admission: 'closed' })
      const recovery = createDominoRecovery({ store: store as never, runtime })
      recovery.start()
      for (let wait = 0; wait < 600 && recovery.getReadiness() === 'recovering'; wait += 1) await sleep(5)
      eq(recovery.getReadiness(), 'ready')
      eq(runtime.getStats().restored, count)
      const shutdown = createDominoShutdown({ runtime, store: store as never, recovery })
      const histogram = monitorEventLoopDelay({ resolution: 1 })
      histogram.enable()
      const began = performance.now()
      const report = await shutdown.stop()
      const elapsed = performance.now() - began
      histogram.disable()
      try {
        eq([report.status, report.marked, report.skipped, report.timedOut], ['complete', count, 0, false])
        ok(elapsed < 2000, `the stop of ${count} matches took ${elapsed.toFixed(0)} ms`)
        eq(report.attempts, 1, 'one transaction')
        console.log(`        ${count} мача: спиране ${elapsed.toFixed(1)} ms синхронна работа (една транзакция за всички маркери; event loop max ${(histogram.max / 1e6).toFixed(1)} ms); таймери след спирането: ${runtime.getStats().activeGameTimers}`)
        eq(runtime.getStats().activeGameTimers, 0)
        eq(rowCount(db.connect(), "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE instr(snapshot_json, '\"stoppedAt\":null') > 0"), 0, 'every match has the marker')
      } finally {
        try { store.close() } catch { /* затворен */ }
      }
    })
  }
})

// ── [13] Изолация и документация ────────────────────────────────────────────

const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

await check('[13] изолация: спирането ползва store и runtime само през структурни типове; без SIGTERM, миграции и връзка с общия старт; документацията описва Етап 4Д', () => {
  const shutdownDir = resolve(__dirname, '../src/games/domino/shutdown')
  eq(readdirSync(shutdownDir).sort(), ['dominoShutdown.ts', 'dominoShutdownTypes.ts', 'index.ts'])
  for (const file of readdirSync(shutdownDir)) {
    const source = readFileSync(join(shutdownDir, file), 'utf8')
    const code = stripComments(source)
    const imports = [...source.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => ['../store/index.js', '../runtime/index.js', 'node:perf_hooks'].includes(specifier) || (specifier.startsWith('./') && specifier.endsWith('.js'))), `${file}: allowed imports only (${imports.join(', ')})`)
    ok(!/(node:sqlite|DatabaseSync|BEGIN IMMEDIATE|PRAGMA|Svara|Ludo|Belot|process\.env|Math\.random|console\.|WebSocket|require\()/.test(code), `${file}: no database, other game, environment, randomness, logging or socket`)
    ok(!/process\.(on|once|exit|kill)|SIGTERM|SIGINT|Date\.now|Atomics\.wait|setInterval|busy_timeout/.test(code), `${file}: no signal handler, process exit, wall clock, synchronous waiting or interval`)
  }
  // Нищо извън shutdown/ не импортира спирането (не е свързано с общото спиране на сървъра).
  const srcRoot = resolve(__dirname, '../src')
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]))
  for (const file of walk(srcRoot)) {
    if (!file.endsWith('.ts') || file.includes(join('games', 'domino', 'shutdown'))) continue
    // Етап 5Д: модулът на мачовете (integration/dominoMatchModule.ts) е ЕДИНСТВЕНИЯТ потребител извън Етап 4, който включва възстановяването/спирането в общия старт и общото спиране.
    if (file.endsWith(join('games', 'domino', 'integration', 'dominoMatchModule.ts'))) continue
    ok(!/games\/domino\/shutdown|domino\/shutdown|\.\.\/shutdown\//.test(readFileSync(file, 'utf8')), `${file}: does not import the shutdown`)
  }
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-shutdown-stage4d'], 'tsx scripts/checkDominoShutdownStage4D.ts')
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns) (proven in check:domino-cancel-notice-stage9a [9])')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    '## 31. Етап 4Д', 'check:domino-shutdown-stage4d', 'beginStop', 'settleForStop', 'getStopManifest', 'maxStopMs', 'stoppedAt', 'savedAt', 'неясен COMMIT', 'blockedSince', 'infrastructure-pause',
    'без 4Е', 'не е окончателен капацитет', 'markStopped', 'idempotent', 'повторен SIGTERM', 'контролн', 'не се прилага два пъти', 'остаряла ревизия',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino shutdown Stage 4D (check:domino-shutdown-stage4d): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1

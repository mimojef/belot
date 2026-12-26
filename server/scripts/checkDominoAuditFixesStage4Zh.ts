/**
 * checkDominoAuditFixesStage4Zh — Етап 4Ж на Домино: корекции след независимия технически одит на Етап 4 (HEAD 158151e3).
 * Всяка група е регресионен тест за ЕДИН установен дефект или риск и ПАДА върху кода преди корекцията (доказано в docs/domino-architecture.md, раздел 33).
 *
 *   [1] D1  Автоматично възстановяване на мач, повреден в РАБОТЕЩ процес: без рестарт, с неблокиращ backoff; първо се разрешава неясният COMMIT;
 *           един екземпляр и един таймер; участието се пази; доказана повреда → автоматично анулиране; повторенията не анулират и не въртят плътен цикъл
 *   [2] D2  Осиротели активни участия на приключил/анулиран мач: идемпотентно освобождаване (старт на възстановяване и старт на мач), без засягане на други мачове и финанси
 *   [3] D3  Целостта на snapshot-а (контролната сума) ПРЕДИ колоната format_version; истински запис от по-нова версия не се анулира
 *   [4] D4  Защита на транзакцията от ефекти: един оператор за данни, коментари/съставни команди, проверка на isTransaction, безопасен fail-stop и проверка на трайното състояние
 *   [5] R1  Валидна команда, получена навреме, не води до бот заради изчерпан бюджет: ограничено отлагане, ред на получаване, сървърен момент, без повторение
 *   [6] R5  Спирането на възстановяването е задължителна част от спирането; след началото на спирането няма запис от възстановяването
 *   [7] R6  Маркерите на спирането на порции в рамките на общия срок (без горна граница на мачовете)
 *   [8] Изолация и документация (R2, R3, R4 са записани като изисквания)
 *
 * Пускане: npm run check:domino-audit-fixes-stage4zh (от папка server). Всяка група ползва собствена временна база.
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import { chooseDominoFallbackBotDecision, startDominoMatch, type DominoRoundView } from '../src/games/domino/engine/index.js'
import { createDominoRuntimeWithDependencies, type DominoRuntime, type DominoRuntimeLimits, type DominoRuntimeNotification } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import {
  DOMINO_STORE_MAX_MARK_BATCH,
  DominoStoreError,
  DominoStoreTransactionViolation,
  computeDominoSnapshotSha256,
  createDominoMatchStoreForDatabase,
  inspectDominoEffectSql,
  type DominoMatchStore,
} from '../src/games/domino/store/dominoMatchStore.js'
import type { DominoStoreEffect } from '../src/games/domino/store/index.js'
import { DOMINO_RECOVERY_WAIT_DELAYS_MS, createDominoRecoveryWithDependencies } from '../src/games/domino/recovery/dominoRecovery.js'
import type { DominoRecovery } from '../src/games/domino/recovery/dominoRecoveryTypes.js'
import { createDominoShutdown, createDominoShutdownWithDependencies, DominoShutdownError } from '../src/games/domino/shutdown/dominoShutdown.js'
import { DOMINO_SHUTDOWN_DEFAULT_LIMITS, DOMINO_SHUTDOWN_LIMIT_BOUNDS, type DominoShutdownReport } from '../src/games/domino/shutdown/dominoShutdownTypes.js'
import { createIsolatedDominoTestDb, type DominoTestDb } from './dominoTestDb.js'
import { E_BUSY, FaultDb, SNAPSHOT_SELECT, UPDATE_SNAPSHOT, isSql, sqliteError } from './dominoTestFaultDb.js'
import { commandOfDecision } from './dominoTestBot.js'
import { FakeClock, FakeScheduler } from './dominoTestRuntime.js'
import { T0, seeded } from './dominoTestTable.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()

// ── Рамка ───────────────────────────────────────────────────────────────────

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

// ── Стенд: „процес“ = връзки към изолирана база, store, runtime, изкуствени часовник и scheduler ──

type ProcOptions = { seed?: number; admission?: 'open' | 'closed'; limits?: Partial<DominoRuntimeLimits>; effectsForCancel?: () => DominoStoreEffect[] }

type Proc = {
  db: DominoTestDb
  raw: DatabaseSync
  fault: FaultDb
  store: DominoMatchStore
  /** Същият store през обвивка, която брои писащите извиквания (ползват я възстановяването и спирането). */
  counted: Record<string, unknown>
  calls: Record<string, number>
  clock: FakeClock
  scheduler: FakeScheduler
  work: { value: number; cost: number }
  gate: { throwOnSave: boolean }
  runtime: DominoRuntime
  notes: DominoRuntimeNotification[]
  recovery: DominoRecovery | null
  options: ProcOptions
  close(): void
}

let storeTick = 1_800_000_000_000
const WRITES = ['createMatch', 'saveTransition', 'cancelMatch', 'finalizeFixedResult', 'releaseClosedParticipations', 'markStopped'] as const

function openProc(db: DominoTestDb, clock: FakeClock, options: ProcOptions = {}): Proc {
  const raw = db.connect()
  const fault = new FaultDb(db.connect())
  const store = createDominoMatchStoreForDatabase(fault, { now: () => (storeTick += 1), failStop: (error) => { throw error } })
  const scheduler = new FakeScheduler(clock)
  const work = { value: 0, cost: 0 }
  const gate = { throwOnSave: false }
  const calls: Record<string, number> = {}
  const counted: Record<string, unknown> = { ...store }
  for (const name of WRITES) {
    const method = (store as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!
    counted[name] = (...args: unknown[]): unknown => {
      calls[name] = (calls[name] ?? 0) + 1
      return method(...args)
    }
  }
  const notes: DominoRuntimeNotification[] = []
  const seed = options.seed ?? 1
  const persistence = {
    createMatch: (input: unknown): unknown => { const result = store.createMatch(input as never); work.value += work.cost; return result },
    saveTransition: (input: unknown): unknown => {
      if (gate.throwOnSave) throw new Error('injected store defect')
      const result = store.saveTransition(input as never)
      work.value += work.cost
      return result
    },
    resolveUnconfirmed: (matchId: string): unknown => store.resolveUnconfirmed(matchId),
  }
  const runtime = createDominoRuntimeWithDependencies(
    { clock, scheduler, random: seeded(seed), seedSource: seeded(seed + 1), seatRandom: seeded(seed + 2), workClock: () => work.value },
    { onNotification: (note) => { notes.push(note) }, persistence: persistence as never, ...(options.admission === undefined ? {} : { admission: options.admission }), ...(options.limits === undefined ? {} : { limits: options.limits }) },
  )
  let closed = false
  return {
    db, raw, fault, store, counted, calls, clock, scheduler, work, gate, runtime, notes, recovery: null, options,
    close() {
      if (closed) return
      closed = true
      try { runtime.stop() } catch { /* спрян */ }
      try { store.close() } catch { /* затворен */ }
      try { if (raw.isOpen) raw.close() } catch { /* затворена */ }
    },
  }
}

/** Стартира възстановяването (както продукцията: бариерата е затворена до готовността) и движи цикли, докато не е готово. */
function startRecovery(proc: Proc): DominoRecovery {
  const recovery = createDominoRecoveryWithDependencies(
    { store: proc.counted as never, runtime: proc.runtime, scheduler: proc.scheduler, workClock: () => 0 },
    proc.options.effectsForCancel === undefined ? {} : { effectsForCancel: proc.options.effectsForCancel },
  )
  proc.recovery = recovery
  recovery.start()
  for (let step = 0; step < 4000 && recovery.getReadiness() === 'recovering'; step += 1) proc.scheduler.advanceBy(10)
  return recovery
}

function drive(proc: Proc, totalMs: number, stepMs = 50): void {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) proc.scheduler.advanceBy(stepMs)
}

function start(proc: Proc, id: string, players: string[] = ['ann', 'bob'], extra: Record<string, unknown> = {}): void {
  const result = proc.runtime.startMatch({ matchId: id, playerIds: players, table: { tableId: `t-${id}`, creatorProfileId: players[0]!, entryFee: 500 }, ...extra })
  if (result.status !== 'started') throw new Error(`start ${id}: ${JSON.stringify(result)}`)
  proc.scheduler.runImmediates()
}

function humanMove(proc: Proc, id: string): { actor: string; command: Record<string, unknown> } {
  const state = proc.runtime.getMatchStateCopy(id)!
  const mover = state.round.currentPlayerId!
  const view = proc.runtime.getDelivery(id, mover)!.view.round as unknown as DominoRoundView
  return { actor: mover, command: commandOfDecision(view, chooseDominoFallbackBotDecision(view), id) }
}

const snapshotOf = (raw: DatabaseSync, id: string): Loose => JSON.parse((raw.prepare('SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = ?').get(id) as { snapshot_json: string }).snapshot_json)
const rowRevision = (raw: DatabaseSync, id: string): number => Number((raw.prepare('SELECT revision FROM domino_match_snapshots WHERE match_id = ?').get(id) as { revision: number }).revision)
const count = (raw: DatabaseSync, sql: string, ...params: unknown[]): number => Number((raw.prepare(sql).get(...(params as never[])) as { n: number }).n)
const commitments = (raw: DatabaseSync, matchId: string): number => count(raw, 'SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ? AND commitment = 1', matchId)
const statusOf = (raw: DatabaseSync, id: string): string => String((raw.prepare('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?').get(id) as { match_status: string }).match_status)
const kinds = (proc: Proc): string[] => proc.notes.map((note) => note.kind)
const remainingAt = (raw: DatabaseSync, id: string): number => { const snap = snapshotOf(raw, id); return snap.state.timing.deadlineAt - snap.savedAt }
const LEDGER = 'CREATE TABLE IF NOT EXISTS test_ledger (match_id TEXT NOT NULL, profile_id TEXT NOT NULL, entry_type TEXT NOT NULL, amount INTEGER NOT NULL, UNIQUE (match_id, profile_id, entry_type));'
const debit: DominoStoreEffect = (tx, context) => { for (const profile of context.participants) tx.run("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'entry_debit', 500)", context.matchId, profile) }
const refund = (): DominoStoreEffect[] => [(tx, context) => {
  for (const row of tx.all("SELECT profile_id, amount FROM test_ledger WHERE match_id = ? AND entry_type = 'entry_debit'", context.matchId)) {
    tx.run("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'entry_refund', ?)", context.matchId, String(row.profile_id), Number(row.amount))
  }
}]

async function withDb(fn: (db: DominoTestDb) => void | Promise<void>): Promise<void> {
  const db = createIsolatedDominoTestDb()
  try {
    await fn(db)
  } finally {
    db.dispose()
  }
}

/** Работещ процес с вече готово възстановяване и един мач `m1` в ход на човек. */
function liveProc(db: DominoTestDb, options: ProcOptions = {}): { proc: Proc; mover: string; command: Record<string, unknown> } {
  const proc = openProc(db, new FakeClock(T0), { ...options, admission: 'closed' })
  const recovery = startRecovery(proc)
  eq(recovery.getReadiness(), 'ready')
  start(proc, 'm1', ['ann', 'bob'])
  proc.scheduler.advanceBy(1500)
  const move = humanMove(proc, 'm1')
  return { proc, mover: move.actor, command: move.command }
}

// ── [1] D1 ──────────────────────────────────────────────────────────────────

await check('[1] D1: мач, повреден в работещ процес, се възстановява сам — без рестарт; един екземпляр, един таймер, участието се пази', async () => {
  await withDb(async (db) => {
    const { proc, mover, command } = liveProc(db)
    try {
      const before = remainingAt(proc.raw, 'm1')
      const revisionBefore = rowRevision(proc.raw, 'm1')
      const instanceBefore = proc.runtime.getMatchInfo('m1')!.instance
      // Неповторяема грешка на базата при ход (READONLY): мачът става `faulted` (по класификацията на store-а).
      proc.fault.inject(isSql(UPDATE_SNAPSHOT, 'run'), sqliteError(8, 'attempt to write a readonly database'), { times: 1 })
      const answer = proc.runtime.submitClientCommand('m1', mover, command)
      eq(answer, { status: 'rejected', reason: 'match-unavailable' })
      const info = proc.runtime.getMatchInfo('m1')!
      eq([info.lifecycle, info.faultCode], ['faulted', 'persistence-database-error'])
      // Докато чака възстановяването, участието остава (нищо не е освободено) и нов мач за същия профил е отказан.
      eq(commitments(proc.raw, 'm1'), 2)
      eq(proc.store.findActiveMatchForProfile('ann'), { status: 'ok', value: 'm1' })
      const busy = proc.runtime.startMatch({ matchId: 'm2', playerIds: ['ann', 'carl'], table: { tableId: 't-m2', creatorProfileId: 'ann', entryFee: 0 } })
      eq([busy.status, (busy as Loose).reason], ['rejected', 'participant-busy'])
      // Без рестарт и без чужда намеса: след няколко цикъла мачът е отново активен.
      drive(proc, 300)
      const after = proc.runtime.getMatchInfo('m1')!
      eq(after.lifecycle, 'active', 'recovered automatically, no restart')
      ok(after.instance > instanceBefore, 'a new instance replaced the damaged one')
      eq(rowRevision(proc.raw, 'm1'), revisionBefore + 1, 'one recovery write (revision + 1)')
      eq(after.revision, revisionBefore + 1)
      eq(remainingAt(proc.raw, 'm1'), before, 'the remaining game time is exactly what it was at the last durable write')
      eq(commitments(proc.raw, 'm1'), 2, 'the participation was never released')
      // Никога два екземпляра и никакви дублирани таймери.
      const stats = proc.runtime.getStats()
      eq([stats.matches, stats.activeMatches, stats.faultedMatches, stats.activeGameTimers, stats.retryTimers], [1, 1, 0, 1, 0])
      ok(kinds(proc).indexOf('match-faulted') < kinds(proc).indexOf('match-recovered'), 'match-faulted, then match-recovered')
      eq(proc.recovery!.getReport().matches.map((match) => [match.matchId, match.source, match.status, match.faults]), [['m1', 'runtime', 'recovered', 1]])
      // Отказаният преди ход не е изпълнен: подава се отново точно веднъж.
      eq(proc.runtime.submitClientCommand('m1', mover, command).status, 'accepted')
      eq(proc.runtime.submitClientCommand('m1', mover, command).status, 'rejected', 'and only once')
      eq(snapshotOf(proc.raw, 'm1').state.round.chain.tiles.length, 1)
    } finally {
      proc.close()
    }
  })
})

await check('[1б] D1: неясен COMMIT на клиентска команда + повреда → първо се разрешава в store-а; записан → точно веднъж; незаписан → отпада', async () => {
  for (const variant of ['written', 'not-written'] as const) {
    await withDb(async (db) => {
      const { proc, mover, command } = liveProc(db)
      try {
        const revisionBefore = rowRevision(proc.raw, 'm1')
        // COMMIT: записан (или върнат), но резултатът е неясен; проверката на store-а също е недостъпна → runtime получава неясен резултат.
        proc.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(1034, 'injected fsync error'), { effect: variant === 'written' ? 'run-then-throw' : 'rollback-then-throw', times: 1 })
        proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(778, 'injected read error'), { times: 1 })
        // Планиране на повторението е невъзможно → мачът става `faulted` със запазен кандидат в store-а (runtime го е загубил).
        const original = proc.scheduler.setTimer.bind(proc.scheduler)
        let refuse = true
        proc.scheduler.setTimer = (callback, delay) => { if (refuse) { refuse = false; throw new Error('scheduler refused') } return original(callback, delay) }
        const answer = proc.runtime.submitClientCommand('m1', mover, command)
        eq(answer.status, 'pending', 'the COMMIT is unclear: not a final refusal')
        eq(proc.runtime.getMatchInfo('m1')!.lifecycle, 'faulted')
        ok(proc.store.hasUnconfirmed('m1'), 'the store still holds the unconfirmed candidate that the runtime lost')
        drive(proc, 300)
        eq(proc.runtime.getMatchInfo('m1')!.lifecycle, 'active', `${variant}: recovered automatically`)
        ok(!proc.store.hasUnconfirmed('m1'), 'the candidate was resolved before the recovery')
        const state = proc.runtime.getMatchStateCopy('m1')!
        if (variant === 'written') {
          eq(rowRevision(proc.raw, 'm1'), revisionBefore + 2, 'the written move + one recovery write')
          eq(state.round.chain.tiles.length, 1, 'the move was applied exactly once')
          eq(proc.runtime.submitClientCommand('m1', mover, command).status, 'rejected', 'not applied a second time')
        } else {
          eq(rowRevision(proc.raw, 'm1'), revisionBefore + 1, 'only the recovery write: the unwritten candidate was dropped')
          eq(state.round.chain.tiles.length, 0)
          eq(proc.runtime.submitClientCommand('m1', mover, command).status, 'accepted', 'a new action of the player is applied exactly once')
        }
        eq(commitments(proc.raw, 'm1'), 2)
      } finally {
        proc.close()
      }
    })
  }
})

await check('[1в] D1: доказана невъзстановимост → автоматично анулиране; временна грешка не анулира; детерминирана повреда не въртя плътен цикъл и никога не анулира', async () => {
  // (а) повреда и после доказано повреден запис → анулиране (връщане точно веднъж, без held).
  await withDb(async (db) => {
    const proc = openProc(db, new FakeClock(T0), { admission: 'closed', effectsForCancel: refund })
    try {
      proc.raw.exec(LEDGER)
      startRecovery(proc)
      start(proc, 'm1', ['ann', 'bob'], { effects: [debit] })
      proc.scheduler.advanceBy(1500)
      const { actor, command } = humanMove(proc, 'm1')
      proc.fault.inject(isSql(UPDATE_SNAPSHOT, 'run'), sqliteError(8), { times: 1 })
      eq(proc.runtime.submitClientCommand('m1', actor, command), { status: 'rejected', reason: 'match-unavailable' })
      const row = proc.raw.prepare('SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = ?').get('m1') as { snapshot_json: string }
      proc.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run(row.snapshot_json.replace('"revision":', '"revision" :'), 'm1') // контролната сума не съвпада
      drive(proc, 300)
      eq(statusOf(proc.raw, 'm1'), 'cancelled')
      eq(count(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = 'm1' AND event_type = 'match-cancelled'"), 1)
      eq(count(proc.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE entry_type = 'entry_refund'"), 2, 'the withheld entry fees were returned exactly once')
      eq(commitments(proc.raw, 'm1'), 0)
      eq(proc.runtime.getMatchInfo('m1'), null, 'the damaged instance was released from memory')
      eq(proc.runtime.getStats().faultedMatches, 0)
      drive(proc, 600_000, 1000)
      eq(count(proc.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE entry_type = 'entry_refund'"), 2, 'never a second refund')
    } finally {
      proc.close()
    }
  })
  // (б) временна грешка при възстановяването: backoff и успех — без анулиране.
  await withDb(async (db) => {
    const { proc, mover, command } = liveProc(db)
    try {
      proc.fault.inject(isSql(UPDATE_SNAPSHOT, 'run'), sqliteError(8), { times: 1 })
      proc.runtime.submitClientCommand('m1', mover, command)
      proc.fault.inject(isSql(UPDATE_SNAPSHOT, 'run'), sqliteError(E_BUSY), { times: 3 }) // трите записа на възстановяването получават BUSY
      drive(proc, 400)
      eq(proc.runtime.getMatchInfo('m1')!.lifecycle, 'faulted', 'still waiting: the retries use a non-blocking backoff')
      drive(proc, 6000)
      eq(proc.runtime.getMatchInfo('m1')!.lifecycle, 'active', 'recovered by itself after the temporary failure')
      eq(statusOf(proc.raw, 'm1'), 'in-progress')
    } finally {
      proc.close()
    }
  })
  // (в) детерминирана вътрешна повреда: всеки опит на runtime да пише се проваля. Пауза 1 → 5 → 15 → 30 → 60 s между възстановяванията; никога анулиране.
  await withDb(async (db) => {
    const { proc } = liveProc(db, { limits: { maxMatches: 10 } })
    try {
      proc.gate.throwOnSave = true
      const stamps: number[] = []
      for (let elapsed = 0; elapsed < 600_000; elapsed += 100) {
        proc.scheduler.advanceBy(100)
        const recovered = proc.notes.filter((note) => note.kind === 'match-recovered').length
        if (recovered > stamps.length) stamps.push(elapsed)
      }
      const report = proc.recovery!.getReport().matches[0]!
      ok(report.faults >= 4, `the defect repeated (${report.faults} faults)`)
      ok(report.faults <= 25, `a deterministic defect does not spin: ${report.faults} recoveries in 10 minutes (without the growing pause it is ~120)`)
      const gaps = stamps.slice(1).map((value, index) => value - stamps[index]!)
      ok(gaps.at(-1)! >= DOMINO_RECOVERY_WAIT_DELAYS_MS[DOMINO_RECOVERY_WAIT_DELAYS_MS.length - 1]!, `the pause reached the cap: ${gaps.join(',')}`)
      eq(statusOf(proc.raw, 'm1'), 'in-progress', 'repetition is not proof of unrecoverability')
      eq(commitments(proc.raw, 'm1'), 2)
      eq(count(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox"), 0, 'no cancellation event')
      eq(proc.runtime.getStats().matches, 1, 'never two instances')
    } finally {
      proc.close()
    }
  })
})

// ── [2] D2 ──────────────────────────────────────────────────────────────────

await check('[2] D2: осиротяло активно участие на приключил/анулиран мач се освобождава идемпотентно — другите мачове, резултатът и финансите не се пипат', async () => {
  await withDb(async (db) => {
    const first = openProc(db, new FakeClock(T0))
    start(first, 'fin', ['ann', 'bob'])
    start(first, 'can', ['eve', 'fay'])
    start(first, 'live', ['cid', 'dan'])
    first.scheduler.advanceBy(1500)
    eq(first.runtime.submitClientCommand('fin', 'bob', { type: 'leave', matchId: 'fin', playerId: 'bob' }).status, 'accepted') // последният останал печели
    eq(first.store.cancelMatch({ matchId: 'can', reason: 'unrecoverable', at: T0 + 2000, detail: 'test' }).status, 'cancelled')
    first.close()
    const raw = db.connect()
    raw.exec(LEDGER)
    raw.exec("INSERT INTO test_ledger VALUES ('fin', 'ann', 'entry_debit', 500), ('fin', 'bob', 'entry_debit', 500), ('fin', 'ann', 'winner_payout', 1000)")
    // Осиротели участия (бъг или ръчна намеса): активно участие на приключил и на анулиран мач.
    raw.prepare("UPDATE domino_match_players SET commitment = 1 WHERE (match_id = 'fin' AND profile_id = 'ann') OR (match_id = 'can' AND profile_id = 'eve')").run()
    const evidence = (): string => JSON.stringify([
      raw.prepare('SELECT * FROM domino_match_results ORDER BY match_id').all(), raw.prepare('SELECT * FROM domino_outbox ORDER BY outbox_id').all(),
      raw.prepare('SELECT * FROM test_ledger ORDER BY rowid').all(), raw.prepare('SELECT match_id, profile_id, seat, status, final_score, result_due, result_seen_at_ms FROM domino_match_players ORDER BY match_id, profile_id').all(),
    ])
    const evidenceBefore = evidence()
    const liveBefore = JSON.stringify(raw.prepare("SELECT * FROM domino_match_players WHERE match_id = 'live' ORDER BY profile_id").all())
    eq(commitments(raw, 'fin') + commitments(raw, 'can'), 2)
    // Рестарт: възстановяването освобождава осиротелите участия.
    const second = openProc(db, new FakeClock(T0 + 60_000), { admission: 'closed' })
    try {
      const recovery = startRecovery(second)
      eq(recovery.getReadiness(), 'ready')
      const byId = Object.fromEntries(recovery.getReport().matches.map((match) => [match.matchId, match]))
      eq([byId['fin']!.status, byId['can']!.status, byId['live']!.status], ['closed', 'closed', 'recovered'])
      ok(byId['fin']!.reconciled.includes('orphaned-participations-released'))
      eq([commitments(raw, 'fin'), commitments(raw, 'can')], [0, 0], 'the orphaned participations were released')
      eq(evidence(), evidenceBefore, 'the final result, the outbox, the ledger and every other column of the participants are unchanged')
      eq(JSON.stringify(raw.prepare("SELECT * FROM domino_match_players WHERE match_id = 'live' ORDER BY profile_id").all()).replace(/"commitment":1/g, ''), liveBefore.replace(/"commitment":1/g, ''), 'the live match is untouched')
      eq(commitments(raw, 'live'), 2)
      // Идемпотентно и безопасно: мач в ход не се пипа.
      eq(second.store.releaseClosedParticipations('fin').status, 'nothing')
      eq(second.store.releaseClosedParticipations('live').status, 'in-progress')
      eq(second.store.releaseClosedParticipations('ghost').status, 'not-found')
      eq(commitments(raw, 'live'), 2)
      // Нов осиротял ангажимент без рестарт: стартът на мач го освобождава в същата транзакция (но не пипа мач в ход).
      raw.prepare("UPDATE domino_match_players SET commitment = 1 WHERE match_id = 'fin' AND profile_id = 'ann'").run()
      const next = second.runtime.startMatch({ matchId: 'next', playerIds: ['ann', 'zed'], table: { tableId: 't-next', creatorProfileId: 'ann', entryFee: 0 } })
      eq(next.status, 'started', 'an orphaned participation does not block a new match')
      eq(commitments(raw, 'fin'), 0)
      const busy = second.runtime.startMatch({ matchId: 'again', playerIds: ['cid', 'zed2'], table: { tableId: 't-again', creatorProfileId: 'cid', entryFee: 0 } })
      eq([busy.status, (busy as Loose).reason, (busy as Loose).profileIds], ['rejected', 'participant-busy', ['cid']], 'a real participation in a match in progress still blocks')
      eq(commitments(raw, 'live'), 2)
    } finally {
      second.close()
      raw.close()
    }
  })
})

// ── [3] D3 ──────────────────────────────────────────────────────────────────

await check('[3] D3: контролната сума преди колоната format_version; валидна сума → версията от записа; истински запис от по-нова версия не се анулира', async () => {
  await withDb(async (db) => {
    const first = openProc(db, new FakeClock(T0))
    for (const id of ['col', 'newer', 'cs2', 'cs1']) start(first, id, [`${id}-a`, `${id}-b`])
    first.scheduler.advanceBy(1500)
    first.close()
    const raw = db.connect()
    const textOf = (id: string): string => (raw.prepare('SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = ?').get(id) as { snapshot_json: string }).snapshot_json
    const column = (id: string): number => Number((raw.prepare('SELECT format_version FROM domino_match_snapshots WHERE match_id = ?').get(id) as { format_version: number }).format_version)
    // col: колоната е 2, записът (и сумата) са валидни версия 1.
    raw.prepare("UPDATE domino_match_snapshots SET format_version = 2 WHERE match_id = 'col'").run()
    // newer: истински запис от по-нова версия (текст версия 2 със съвпадаща сума).
    const newerText = textOf('newer').replace('"version":1', '"version":2')
    raw.prepare("UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, format_version = 2 WHERE match_id = 'newer'").run(newerText, computeDominoSnapshotSha256(newerText))
    // cs2: подправен текст (сумата не съвпада) при колона 2, но самият текст заявява версия 1 — от Етап 4Ж2 (N3) това е ДОКАЗАНА повреда (запис на по-нов код пише по-нова версия в текста си).
    raw.prepare("UPDATE domino_match_snapshots SET snapshot_json = ?, format_version = 2 WHERE match_id = 'cs2'").run(textOf('cs2').replace('"revision":', '"revision" :'))
    // cs1: подправен текст при колона 1 — доказана повреда.
    raw.prepare("UPDATE domino_match_snapshots SET snapshot_json = ? WHERE match_id = 'cs1'").run(textOf('cs1').replace('"revision":', '"revision" :'))
    const second = openProc(db, new FakeClock(T0 + 60_000), { admission: 'closed' })
    try {
      const loadedCol = second.store.loadMatch('col') as Loose
      eq([loadedCol.status, loadedCol.versionColumnMismatch], ['loaded', true], 'a valid checksum: the version of the record itself')
      eq([(second.store.loadMatch('newer') as Loose).category, (second.store.loadMatch('cs2') as Loose).category, (second.store.loadMatch('cs1') as Loose).category], ['newer-version', 'corrupted', 'corrupted'])
      const audit = second.store.auditStore()
      eq(audit.status === 'ok' && audit.value.problems.includes('format-version-column:col'), true, 'the audit sees the mismatch')
      const recovery = startRecovery(second)
      eq(recovery.getReadiness(), 'ready')
      const byId = Object.fromEntries(recovery.getReport().matches.map((match) => [match.matchId, match]))
      eq(byId['col']!.status, 'recovered', 'a healthy match is no longer held back by a wrong column')
      ok(byId['col']!.reconciled.includes('format-version-column-differs'))
      eq(column('col'), 1, 'the mismatch was removed by the recovery write')
      eq([byId['newer']!.status, byId['newer']!.reason], ['waiting', 'newer-version'])
      eq([byId['cs2']!.status, byId['cs2']!.reason], ['cancelled', 'snapshot-checksum-mismatch'], 'N3: a damaged checksum and column over a version-1 text is no longer an eternally waiting match')
      eq([byId['cs1']!.status, byId['cs1']!.reason], ['cancelled', 'snapshot-checksum-mismatch'])
      eq([statusOf(raw, 'newer'), statusOf(raw, 'cs2')], ['in-progress', 'cancelled'], 'a real newer version is never cancelled')
      eq(textOf('newer'), newerText, 'untouched')
      eq([commitments(raw, 'newer'), commitments(raw, 'cs2')], [2, 0], 'the participants of a newer version stay protected; the proven-corrupted match is released')
    } finally {
      second.close()
      raw.close()
    }
  })
})

// ── [4] D4 ──────────────────────────────────────────────────────────────────

function createInput(matchId: string, tableId: string, effects: DominoStoreEffect[]): Loose {
  const state = startDominoMatch({ matchId, playerIds: ['ann', 'bob'], now: T0, random: seeded(1), seedSource: seeded(2) })
  return {
    snapshot: { revision: 1, savedAt: T0, state },
    table: { matchId, tableId, creatorProfileId: 'ann', entryFee: 500, capacity: 2, turnSeconds: state.config.turnSeconds, targetScore: state.config.targetScore, startedAt: T0 },
    effects,
  }
}

await check('[4] D4: ефектите не могат да приключват транзакцията — един оператор за данни, коментари и съставни команди, isTransaction след ефект, безопасен fail-stop', async () => {
  // (а) разузнавателят на SQL: единствено един оператор за данни.
  for (const sql of [
    'COMMIT', 'commit;', '  \n\tCOMMIT', '/* x */ COMMIT', '/**/COMMIT', '-- x\nCOMMIT', '/* a */ /* b */ rollback', 'END', 'BEGIN IMMEDIATE', 'SAVEPOINT a', 'RELEASE a', 'ATTACH DATABASE \'x\' AS y',
    'DETACH y', 'PRAGMA foreign_keys = OFF', 'VACUUM', 'DROP TRIGGER trg_domino_snapshots_no_delete', 'CREATE TABLE x (a)', "INSERT INTO t VALUES (1); COMMIT", 'SELECT 1; SELECT 2',
    "INSERT INTO t VALUES ('a'); /* c */ ROLLBACK", '; COMMIT', 'INSERT INTO t VALUES (1) /* open', "INSERT INTO t VALUES ('open)", '', '   ', '/* only a comment */', 'EXPLAIN SELECT 1', '(SELECT 1)', 'SELECT 1\u0000; COMMIT',
  ]) eq(inspectDominoEffectSql(sql).ok, false, `refused: ${JSON.stringify(sql)}`)
  for (const sql of [
    'INSERT INTO t (a) VALUES (1)', 'insert into t values (1);', "INSERT INTO t VALUES ('a;b', \"c;d\", `e;f`, [g;h])", "INSERT INTO t VALUES ('it''s; COMMIT')", '/* note */ UPDATE t SET a = 1', '-- note\nDELETE FROM t',
    'WITH x AS (SELECT 1 AS a) SELECT a FROM x', 'SELECT a FROM t WHERE b = ?', 'REPLACE INTO t VALUES (1)', "UPDATE t SET a = 'x -- not a comment', b = 2",
  ]) eq(inspectDominoEffectSql(sql).ok, true, `allowed: ${JSON.stringify(sql)}`)
  eq(inspectDominoEffectSql(42 as never).ok, false)
  // (б) през store-а: скрит в коментар COMMIT и съставна команда се отказват ПРЕДИ изпълнение — нищо не е записано и нищо не е приключено.
  for (const sneaky of ['/* x */ COMMIT', "INSERT INTO test_ledger VALUES ('g1', 'x', 500); COMMIT"]) {
    await withDb(async (db) => {
      const conn = db.connect()
      conn.exec('CREATE TABLE test_ledger (match_id TEXT, profile_id TEXT, amount INTEGER)')
      const store = createDominoMatchStoreForDatabase(conn, { failStop: (error) => { throw error } })
      try {
        const result = store.createMatch(createInput('g1', 't-g1', [
          (tx, context) => { for (const profile of context.participants) tx.run('INSERT INTO test_ledger VALUES (?, ?, 500)', context.matchId, profile); tx.run(sneaky) },
          () => { throw new Error('a later effect refuses') },
        ]))
        eq([result.status, (result as Loose).reason, (result as Loose).outcome], ['failed', 'effect-failed', 'not-written'])
        eq([count(conn, 'SELECT COUNT(*) AS n FROM domino_match_snapshots'), count(conn, 'SELECT COUNT(*) AS n FROM domino_match_players'), count(conn, 'SELECT COUNT(*) AS n FROM test_ledger')], [0, 0, 0], `really nothing was written (${sneaky})`)
        eq(store.createMatch(createInput('g2', 't-g2', [])).status, 'committed', 'the store is healthy after a refused effect')
      } finally {
        store.close()
      }
    })
  }
  // (в) ефект, който заобикаля манипулатора и приключва транзакцията ДИРЕКТНО върху връзката: никога „не е записано“; fail-stop + проверка на трайното състояние.
  for (const [how, durable] of [['COMMIT', 'written'], ['ROLLBACK', 'not-written']] as const) {
    await withDb(async (db) => {
      const fault = new FaultDb(db.connect())
      const conn = db.connect()
      const stops: Error[] = []
      const store = createDominoMatchStoreForDatabase(fault, { failStop: (error) => { stops.push(error); throw error } })
      let secondEffectRan = false
      try {
        let thrown: unknown
        try {
          store.createMatch(createInput('g1', 't-g1', [
            () => { fault.real.exec(`${how};`) },
            () => { secondEffectRan = true; throw new Error('refuses after the transaction was closed') },
          ]))
        } catch (error) { thrown = error }
        ok(thrown instanceof DominoStoreTransactionViolation, `the violation is a fail-stop, not a refusal (${how})`)
        eq((thrown as DominoStoreTransactionViolation).durable, durable, 'the durable state was checked')
        eq(stops.length, 1, 'failStop was called once')
        eq(secondEffectRan, false, 'no effect runs after the transaction was broken')
        eq(count(conn, 'SELECT COUNT(*) AS n FROM domino_match_snapshots'), durable === 'written' ? 1 : 0, 'the database holds what the durable state says')
        let after: unknown
        try { store.createMatch(createInput('g3', 't-g3', [])) } catch (error) { after = error }
        ok(after instanceof DominoStoreError && after.code === 'transaction-violation', 'the store accepts no further writes after a violation')
      } finally {
        store.close()
        conn.close()
      }
    })
  }
  // (г) ефект, който след себе си оставя транзакцията затворена и връща нормално, също е нарушение (преди COMMIT).
  await withDb(async (db) => {
    const fault = new FaultDb(db.connect())
    const store = createDominoMatchStoreForDatabase(fault, { failStop: (error) => { throw error } })
    try {
      let thrown: unknown
      try { store.createMatch(createInput('g1', 't-g1', [() => { fault.real.exec('COMMIT;') }])) } catch (error) { thrown = error }
      ok(thrown instanceof DominoStoreTransactionViolation && thrown.durable === 'written')
    } finally {
      store.close()
    }
  })
})

// ── [5] R1 ──────────────────────────────────────────────────────────────────

/** Два мача с разминаване на сроковете 5 ms; системен запис на `m2` изчерпва мекия бюджет точно преди срока на `m1`. */
function budgetRig(db: DominoTestDb, options: ProcOptions = {}): { proc: Proc; deadline1: number; deadline2: number } {
  const proc = openProc(db, new FakeClock(T0), { ...options })
  start(proc, 'm2', ['cid', 'dan'], { turnSeconds: 5 })
  proc.clock.value += 5
  start(proc, 'm1', ['ann', 'bob'], { turnSeconds: 5 })
  proc.scheduler.advanceBy(1500)
  const deadline = (id: string): number => proc.runtime.getMatchStateCopy(id)!.timing!.kind === 'turn' ? (proc.runtime.getMatchStateCopy(id)!.timing as Loose).deadlineAt : -1
  return { proc, deadline1: deadline('m1'), deadline2: deadline('m2') }
}

await check('[5] R1: валиден ход, получен навреме, не води до бот заради изчерпан бюджет — ограничено отлагане със сървърния момент на получаване, ред, без повторение', async () => {
  // (а) основният сценарий: ход 5 ms преди срока, бюджетът е изчерпан от системен запис на друг мач в същия цикъл.
  await withDb(async (db) => {
    const { proc, deadline1, deadline2 } = budgetRig(db)
    try {
      const move = humanMove(proc, 'm1')
      proc.work.cost = 21
      proc.clock.value = deadline2
      let answer: Loose = null
      proc.scheduler.setTimer(() => { answer = proc.runtime.submitClientCommand('m1', move.actor, move.command) }, 0)
      proc.scheduler.turn() // таймерът на m2 (системен запис, 21 ms) → бюджетът е изчерпан → командата на m1 пристига в същия цикъл
      eq(answer, { status: 'pending', matchId: 'm1' }, 'deferred, not refused')
      eq(proc.runtime.getStats().deferredQueue, 1)
      eq(proc.runtime.getMatchStateCopy('m1')!.control[move.actor], 'human')
      proc.clock.value = deadline2 + 6 // вече СЛЕД срока на m1
      proc.scheduler.turn()
      proc.scheduler.turn()
      const state = proc.runtime.getMatchStateCopy('m1')!
      eq(state.control[move.actor], 'human', 'no bot takeover: the move was received in time')
      eq(state.round.chain.tiles.length, 1, 'the move was applied exactly once')
      eq(state.updatedAt, deadline2, 'the transition carries the server-determined receipt time, not the execution time')
      eq(snapshotOf(proc.raw, 'm1').savedAt, deadline2, 'and so does the durable record')
      ok(deadline2 < deadline1)
      const resolved = proc.notes.filter((note) => note.kind === 'command-resolved')
      eq(resolved.map((note) => [(note as Loose).matchId, (note as Loose).outcome]), [['m1', 'accepted']])
      ok(kinds(proc).lastIndexOf('match-updated') < kinds(proc).indexOf('command-resolved'), 'match-updated precedes command-resolved')
      eq(proc.runtime.submitClientCommand('m1', move.actor, move.command).status, 'rejected', 'a second submission is not applied again')
      const stats = proc.runtime.getStats()
      eq([stats.persistClientDeferred, stats.persistDeferredExecuted, stats.persistDeferredRejected, stats.deferredQueue], [1, 1, 0, 0])
    } finally {
      proc.close()
    }
  })
  // (б) срокът на самия мач настъпва преди отложената команда да е изпълнена: командата, получена по-рано, е първа (без бот).
  await withDb(async (db) => {
    const { proc, deadline1, deadline2 } = budgetRig(db)
    try {
      const move = humanMove(proc, 'm1')
      proc.work.cost = 21
      proc.clock.value = deadline2
      let answer: Loose = null
      proc.scheduler.setTimer(() => { answer = proc.runtime.submitClientCommand('m1', move.actor, move.command) }, 0)
      proc.scheduler.turn()
      eq(answer.status, 'pending')
      proc.scheduler.runImmediates() // нов цикъл: бюджетът е подновен
      proc.clock.value = deadline1 + 1
      const gameTimer = proc.scheduler.pending().find((timer) => timer.at === deadline1)!
      ok(gameTimer !== undefined, 'the game timer of m1 is armed')
      proc.scheduler.fire(gameTimer) // срокът на m1 настъпва ПРЕДИ да е изпълнена отложената команда
      const state = proc.runtime.getMatchStateCopy('m1')!
      eq(state.control[move.actor], 'human', 'the command received before the deadline wins over the deadline')
      eq(state.round.chain.tiles.length, 1)
      eq(proc.runtime.getStats().deferredQueue, 0)
    } finally {
      proc.close()
    }
  })
  // (в) невалидна команда не се отлага; под таван и по мач отказът е 'overloaded'; нищо не се повтаря автоматично.
  await withDb(async (db) => {
    const proc = openProc(db, new FakeClock(T0), { limits: { maxDeferredClientCommands: 2 } })
    try {
      for (const id of ['a', 'b', 'c', 'x']) start(proc, id, [`${id}-1`, `${id}-2`])
      proc.scheduler.advanceBy(1500)
      const moves = Object.fromEntries(['a', 'b', 'c', 'x'].map((id) => [id, humanMove(proc, id)]))
      proc.work.cost = 30
      eq(proc.runtime.submitClientCommand('x', moves['x']!.actor, moves['x']!.command).status, 'accepted') // изчерпва бюджета на цикъла
      const wrong = moves['a']!.actor === 'a-1' ? 'a-2' : 'a-1'
      eq(proc.runtime.submitClientCommand('a', wrong, moves['a']!.command), { status: 'rejected', reason: 'actor-mismatch' }, 'an invalid command is refused at once with the engine reason')
      eq(proc.runtime.getStats().deferredQueue, 0, 'and never takes a place in the queue')
      eq(proc.runtime.submitClientCommand('a', moves['a']!.actor, moves['a']!.command).status, 'pending')
      eq(proc.runtime.submitClientCommand('a', moves['a']!.actor, moves['a']!.command), { status: 'rejected', reason: 'overloaded' }, 'at most one waiting command per match')
      eq(proc.runtime.submitClientCommand('b', moves['b']!.actor, moves['b']!.command).status, 'pending')
      eq(proc.runtime.submitClientCommand('c', moves['c']!.actor, moves['c']!.command), { status: 'rejected', reason: 'overloaded' }, 'the global queue is bounded')
      eq(proc.runtime.getStats().deferredQueue, 2)
      eq(proc.runtime.getStats().maxDeferredQueue, 2)
      proc.work.cost = 0
      drive(proc, 100, 5)
      const stats = proc.runtime.getStats()
      eq([stats.deferredQueue, stats.persistDeferredExecuted, stats.persistClientDeferred], [0, 2, 2], 'exactly the two accepted commands were executed once')
      eq(proc.runtime.getMatchStateCopy('c')!.round.chain.tiles.length, 0, 'the refused command is not retried by the runtime')
    } finally {
      proc.close()
    }
  })
  // (г) ред на получаване (FIFO) и справедливост: системните срокове запазват резерв; всеки цикъл изпълнява само клиентския дял.
  await withDb(async (db) => {
    const proc = openProc(db, new FakeClock(T0))
    try {
      const ids = ['a', 'b', 'c', 'd', 'x']
      for (const id of ids) start(proc, id, [`${id}-1`, `${id}-2`])
      proc.scheduler.advanceBy(1500)
      const moves = Object.fromEntries(ids.map((id) => [id, humanMove(proc, id)]))
      proc.work.cost = 30
      eq(proc.runtime.submitClientCommand('x', moves['x']!.actor, moves['x']!.command).status, 'accepted')
      for (const id of ['a', 'b', 'c', 'd']) eq(proc.runtime.submitClientCommand(id, moves[id]!.actor, moves[id]!.command).status, 'pending')
      proc.work.cost = 8
      const order: string[] = []
      const perTurn: number[] = []
      for (let turn = 0; turn < 8; turn += 1) {
        const before = proc.notes.length
        proc.scheduler.turn()
        const updated = proc.notes.slice(before).filter((note) => note.kind === 'match-updated').map((note) => (note as Loose).matchId as string)
        perTurn.push(updated.length)
        order.push(...updated)
      }
      eq(order, ['a', 'b', 'c', 'd'], 'first received, first executed')
      ok(perTurn.every((value) => value <= 2), `at most the client share (12 ms = two 8 ms writes) per cycle: ${perTurn.join(',')}`)
    } finally {
      proc.close()
    }
  })
  // (д) спиране и повреда: чакащата команда не се изпълнява след спиране; при повреда на мача се отхвърля окончателно.
  await withDb(async (db) => {
    const { proc, deadline2 } = budgetRig(db)
    try {
      const move = humanMove(proc, 'm1')
      proc.work.cost = 21
      proc.clock.value = deadline2
      let answer: Loose = null
      proc.scheduler.setTimer(() => { answer = proc.runtime.submitClientCommand('m1', move.actor, move.command) }, 0)
      proc.scheduler.turn()
      eq(answer.status, 'pending')
      const revision = rowRevision(proc.raw, 'm1')
      proc.runtime.stop()
      drive(proc, 1000, 10)
      eq([rowRevision(proc.raw, 'm1'), proc.runtime.getStats().deferredQueue], [revision, 0], 'a waiting command is dropped by the stop and never executed afterwards')
    } finally {
      proc.close()
    }
  })
  await withDb(async (db) => {
    const { proc, deadline2 } = budgetRig(db)
    try {
      const move = humanMove(proc, 'm1')
      proc.work.cost = 21
      proc.clock.value = deadline2
      proc.scheduler.setTimer(() => { proc.runtime.submitClientCommand('m1', move.actor, move.command) }, 0)
      proc.scheduler.turn()
      eq(proc.runtime.getStats().deferredQueue, 1)
      proc.gate.throwOnSave = true // повреда при записа на отложената команда
      proc.work.cost = 0
      drive(proc, 100, 5)
      const resolved = proc.notes.filter((note) => note.kind === 'command-resolved').map((note) => [(note as Loose).outcome, (note as Loose).reason])
      eq(resolved, [['rejected', 'match-unavailable']], 'the outcome is final and never retried')
      eq(proc.runtime.getStats().deferredQueue, 0)
    } finally {
      proc.close()
    }
  })
})

// ── [6] R5 ──────────────────────────────────────────────────────────────────

await check('[6] R5: спирането на възстановяването е задължителна част от спирането; след началото на спирането възстановяването не записва', async () => {
  const noop = { stop(): void { /* няма */ } }
  await withDb(async (db) => {
    const probe = openProc(db, new FakeClock(T0))
    try {
      const fakeStore = { markStopped: () => undefined } as never
      for (const dependencies of [{ runtime: probe.runtime, store: fakeStore }, { runtime: probe.runtime, store: fakeStore, recovery: {} }, { runtime: probe.runtime, store: fakeStore, recovery: null }] as Loose[]) {
        let thrown: unknown
        try { createDominoShutdown(dependencies) } catch (error) { thrown = error }
        ok(thrown instanceof DominoShutdownError, 'the recovery is a mandatory dependency of the shutdown')
        thrown = undefined
        try { createDominoShutdownWithDependencies({ ...dependencies, scheduler: probe.scheduler }) } catch (error) { thrown = error }
        ok(thrown instanceof DominoShutdownError)
      }
      ok(createDominoShutdown({ runtime: probe.runtime, store: fakeStore, recovery: noop }).getState() === 'running')
    } finally {
      probe.close()
    }
  })
  // (а) редът: възстановяването се спира ПЪРВО — преди затварянето на приема.
  await withDb(async (db) => {
    const proc = openProc(db, new FakeClock(T0), { admission: 'closed' })
    try {
      const recovery = startRecovery(proc)
      start(proc, 'm1')
      proc.scheduler.advanceBy(1500)
      const order: string[] = []
      const spy = { stop: () => { order.push(`recovery.stop (admission ${proc.runtime.stopped ? 'stopped' : 'running'})`); recovery.stop() } }
      const original = proc.runtime.beginStop.bind(proc.runtime)
      proc.runtime.beginStop = () => { order.push('runtime.beginStop'); return original() }
      const shutdown = createDominoShutdownWithDependencies({ runtime: proc.runtime, store: proc.counted as never, recovery: spy, scheduler: proc.scheduler, now: () => proc.clock.value })
      let report: DominoShutdownReport | null = null
      void shutdown.stop().then((value) => { report = value })
      for (let step = 0; step < 200 && shutdown.getState() !== 'stopped'; step += 1) { proc.scheduler.runImmediates(); proc.scheduler.advanceBy(25) }
      eq(order[0], 'recovery.stop (admission running)', 'the recovery is stopped before anything else')
      eq(order[1], 'runtime.beginStop')
      eq(shutdown.getReport()!.status, 'complete')
      void report
    } finally {
      proc.close()
    }
  })
  // (б) след края на спирането (минути по-късно) възстановяването не е записало нищо.
  await withDb(async (db) => {
    const first = openProc(db, new FakeClock(T0))
    start(first, 'm1')
    start(first, 'm2', ['cid', 'dan'])
    first.scheduler.advanceBy(1500)
    first.close()
    const proc = openProc(db, new FakeClock(T0 + 60_000), { admission: 'closed' })
    try {
      proc.fault.inject(isSql(UPDATE_SNAPSHOT, 'run'), sqliteError(E_BUSY), { times: 100_000 }) // възстановяването е в повторение (записът му е недостъпен)
      const recovery = createDominoRecoveryWithDependencies({ store: proc.counted as never, runtime: proc.runtime, scheduler: proc.scheduler, workClock: () => 0 })
      proc.recovery = recovery
      recovery.start()
      drive(proc, 3000, 10)
      eq(recovery.getReadiness(), 'recovering', 'the recovery keeps retrying')
      const revisionBefore = rowRevision(proc.raw, 'm1')
      const shutdown = createDominoShutdownWithDependencies({ runtime: proc.runtime, store: proc.counted as never, recovery, scheduler: proc.scheduler, now: () => proc.clock.value })
      void shutdown.stop()
      for (let step = 0; step < 400 && shutdown.getState() !== 'stopped'; step += 1) { proc.scheduler.runImmediates(); proc.scheduler.advanceBy(25) }
      eq(shutdown.getState(), 'stopped')
      proc.fault.clear() // базата е здрава: ако възстановяването още работеше, сега щеше да запише
      const writesAtEnd = { ...proc.calls }
      drive(proc, 600_000, 500)
      eq(proc.calls, writesAtEnd, 'no store call at all after the final marker: neither the runtime nor the recovery writes')
      eq(rowRevision(proc.raw, 'm1'), revisionBefore, 'the match was not touched by the recovery after the stop')
    } finally {
      proc.close()
    }
  })
  // (в) защита в дълбочина: ДОРИ БЕЗ оркестратора, спрян runtime спира възстановяването — то не записва нищо.
  await withDb(async (db) => {
    const first = openProc(db, new FakeClock(T0))
    start(first, 'm1')
    first.scheduler.advanceBy(1500)
    first.close()
    const proc = openProc(db, new FakeClock(T0 + 60_000), { admission: 'closed' })
    try {
      proc.fault.inject(isSql(UPDATE_SNAPSHOT, 'run'), sqliteError(E_BUSY), { times: 3 })
      const recovery = createDominoRecoveryWithDependencies({ store: proc.counted as never, runtime: proc.runtime, scheduler: proc.scheduler, workClock: () => 0 })
      recovery.start()
      drive(proc, 600, 10)
      const before = { ...proc.calls }
      eq(proc.runtime.beginStop().status, 'stopping')
      drive(proc, 120_000, 100)
      eq(proc.calls, before, 'a stopped runtime stops the recovery: no write, no registration')
      eq(proc.runtime.getStats().restored, 0)
    } finally {
      proc.close()
    }
  })
})

// ── [7] R6 ──────────────────────────────────────────────────────────────────

type FakeEntry = { matchId: string; instance: number; revision: number; persistence: 'clean'; freezeAt: null; lifecycle: 'active' }

function fakeRuntime(size: number): { runtime: Loose; entries: FakeEntry[] } {
  const entries: FakeEntry[] = Array.from({ length: size }, (_, index) => ({ matchId: `f-${String(index).padStart(5, '0')}`, instance: index + 1, revision: 3, persistence: 'clean' as const, freezeAt: null, lifecycle: 'active' as const }))
  const runtime = {
    beginStop: () => ({ status: 'stopping' as const, stoppedAt: 1_000_000 }),
    settleForStop: () => ({ written: 0, notWritten: 0, unknown: 0, faulted: 0, busy: false }),
    getStopManifest: () => entries,
    stop: () => undefined,
    listUndeliveredResults: () => [],
  }
  return { runtime, entries }
}

function runFakeShutdown(runtime: Loose, store: Loose, limits: Loose = {}): { report: DominoShutdownReport; clock: FakeClock } {
  const clock = new FakeClock(T0)
  const scheduler = new FakeScheduler(clock)
  const shutdown = createDominoShutdownWithDependencies({ runtime, store, recovery: { stop: () => undefined }, scheduler, now: () => clock.value }, { limits })
  void shutdown.stop()
  for (let step = 0; step < 100_000 && shutdown.getState() !== 'stopped'; step += 1) {
    scheduler.runImmediates()
    if (shutdown.getState() === 'stopped') break
    scheduler.advanceBy(25)
  }
  return { report: shutdown.getReport()!, clock }
}

await check('[7] R6: маркерите се записват на порции в общия срок — без горна граница на едновременните мачове; незавършил мач не блокира останалите', async () => {
  // (а) 6000 активни мача (над максималния пакет на store-а от 5000): всички получават маркер; никой пакет не надхвърля порцията.
  {
    const { runtime } = fakeRuntime(6000)
    const batches: number[] = []
    const store = {
      markStopped: (entries: Array<{ matchId: string; expectedRevision: number }>) => {
        if (entries.length > DOMINO_STORE_MAX_MARK_BATCH) throw new DominoStoreError('invalid-argument') // както реалният store
        batches.push(entries.length)
        return { status: 'done', entries: entries.map((entry) => ({ matchId: entry.matchId, status: 'marked', revision: entry.expectedRevision, sha256: null })), verifiedAfterUnknown: false }
      },
    }
    const { report } = runFakeShutdown(runtime, store)
    eq([report.status, report.marked, report.skipped, report.timedOut, report.error], ['complete', 6000, 0, false, null], 'every one of 6000 matches got a marker')
    ok(batches.every((size) => size <= DOMINO_SHUTDOWN_DEFAULT_LIMITS.maxMarkersPerTransaction), `bounded batches: ${Math.max(...batches)}`)
    eq([batches.length, batches.reduce((sum, size) => sum + size, 0), report.attempts], [24, 6000, 24])
  }
  // (б) малка порция върху реален store и runtime: всеки мач е маркиран, транзакциите са по порции, възстановяването ползва маркерите.
  await withDb(async (db) => {
    const proc = openProc(db, new FakeClock(T0), { admission: 'closed' })
    try {
      const recovery = startRecovery(proc)
      for (let index = 0; index < 20; index += 1) start(proc, `r-${String(index).padStart(2, '0')}`, [`r${index}a`, `r${index}b`])
      proc.scheduler.advanceBy(1500)
      const revisions = JSON.stringify(proc.raw.prepare('SELECT match_id, revision FROM domino_match_snapshots ORDER BY match_id').all())
      const shutdown = createDominoShutdownWithDependencies({ runtime: proc.runtime, store: proc.counted as never, recovery, scheduler: proc.scheduler, now: () => proc.clock.value }, { limits: { maxMarkersPerTransaction: 7 } })
      void shutdown.stop()
      for (let step = 0; step < 400 && shutdown.getState() !== 'stopped'; step += 1) { proc.scheduler.runImmediates(); proc.scheduler.advanceBy(25) }
      const report = shutdown.getReport()!
      eq([report.status, report.marked, report.skipped, report.attempts], ['complete', 20, 0, 3], 'three transactions of 7, 7 and 6')
      eq(proc.calls['markStopped'], 3)
      eq(count(proc.raw, 'SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE snapshot_json LIKE \'%"stoppedAt":%\' AND snapshot_json NOT LIKE \'%"stoppedAt":null%\''), 20, 'every snapshot carries its marker')
      eq(JSON.stringify(proc.raw.prepare('SELECT match_id, revision FROM domino_match_snapshots ORDER BY match_id').all()), revisions, 'the revision is unchanged by the markers')
    } finally {
      proc.close()
    }
  })
  // (в) мач, който остава неразрешен (неясен кандидат в store-а), не блокира останалите (без „head-of-line blocking“).
  {
    const { runtime } = fakeRuntime(10)
    const marked = new Set<string>()
    const store = {
      markStopped: (entries: Array<{ matchId: string; expectedRevision: number }>) => ({
        status: 'done',
        entries: entries.map((entry) => {
          if (entry.matchId === 'f-00000') return { matchId: entry.matchId, status: 'unconfirmed-pending', revision: null, sha256: null }
          marked.add(entry.matchId)
          return { matchId: entry.matchId, status: 'marked', revision: entry.expectedRevision, sha256: null }
        }),
        verifiedAfterUnknown: false,
      }),
    }
    const { report } = runFakeShutdown(runtime, store, { maxMarkersPerTransaction: 1, maxStopMs: 500 })
    eq(marked.size, 9, 'the nine healthy matches were marked even though the first one is stuck')
    eq([report.status, report.marked, report.skipped, report.timedOut], ['partial', 9, 1, true])
    ok(report.elapsedMs <= 600, `bounded by the total time: ${report.elapsedMs} ms`)
  }
  // (г) недостъпна база: общият срок е граница; опции и граници.
  {
    const { runtime } = fakeRuntime(3)
    const { report } = runFakeShutdown(runtime, { markStopped: () => ({ status: 'failed', reason: 'busy', outcome: 'not-written', retryable: true }) }, { maxStopMs: 300 })
    eq([report.status, report.timedOut, report.marked, report.skipped], ['partial', true, 0, 3])
    eq(DOMINO_SHUTDOWN_LIMIT_BOUNDS.maxMarkersPerTransaction, [1, DOMINO_STORE_MAX_MARK_BATCH], 'the option is bounded by the maximum batch of the store')
    for (const value of [0, 5001, 1.5, Number.NaN]) {
      let thrown: unknown
      try { createDominoShutdown({ runtime: runtime as never, store: { markStopped: () => undefined } as never, recovery: { stop: () => undefined } }, { limits: { maxMarkersPerTransaction: value } }) } catch (error) { thrown = error }
      ok(thrown instanceof DominoShutdownError, `maxMarkersPerTransaction ${value} is refused`)
    }
  }
})

// ── [8] Изолация и документация ─────────────────────────────────────────────

await check('[8] изолация и документация: без нови файлове и миграции; R2, R3 и R4 са записани като изисквания; поправките са описани', () => {
  const domino = resolve(__dirname, '../src/games/domino')
  eq(readdirSync(domino).sort(), ['engine', 'finance', 'integration', 'persistence', 'protocol', 'recovery', 'runtime', 'shutdown', 'store', 'tables'])
  eq(readdirSync(join(domino, 'store')).sort(), ['dominoMatchStore.ts', 'dominoStoreRecovery.ts', 'dominoStoreSchema.ts', 'dominoStoreTypes.ts', 'index.ts'])
  eq(readdirSync(join(domino, 'recovery')).sort(), ['dominoRecovery.ts', 'dominoRecoveryReconcile.ts', 'dominoRecoveryTypes.ts', 'index.ts'])
  eq(readdirSync(join(domino, 'shutdown')).sort(), ['dominoShutdown.ts', 'dominoShutdownTypes.ts', 'index.ts'])
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns) (proven in check:domino-cancel-notice-stage9a [9])')
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-audit-fixes-stage4zh'], 'tsx scripts/checkDominoAuditFixesStage4Zh.ts')
  const strip = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  for (const file of ['store/dominoMatchStore.ts', 'recovery/dominoRecovery.ts', 'shutdown/dominoShutdown.ts', 'runtime/dominoRuntimeCore.ts']) {
    const code = strip(readFileSync(join(domino, file), 'utf8'))
    ok(!/process\.env|console\.|Math\.random|Atomics\.wait|setInterval|busy_timeout\s*=\s*[1-9]/.test(code), `${file}: no environment, logging, randomness, interval or synchronous waiting`)
  }
  ok(!/'held'/.test(strip(readFileSync(join(domino, 'recovery/dominoRecovery.ts'), 'utf8'))), 'no state that waits for an administrator')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    '## 33. Етап 4Ж', 'check:domino-audit-fixes-stage4zh', 'D1', 'D2', 'D3', 'D4', 'R1', 'R5', 'R6', 'setFaultHandler', 'replacesInstance', 'releaseClosedParticipations', 'versionColumnMismatch', 'inspectDominoEffectSql',
    'DominoStoreTransactionViolation', 'maxDeferredClientCommands', 'maxMarkersPerTransaction', 'receivedAt', 'command-resolved', 'не доказва невъзстановимост',
    'R2', 'R3', 'R4', 'ledger', 'entry_fee', 'deleted_profile_id_snapshot', 'trg_domino_results_immutable', 'без блокиращо изчакване', 'maxWaitMs',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino audit fixes Stage 4Zh (check:domino-audit-fixes-stage4zh): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1

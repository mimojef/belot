/**
 * checkDominoAuditFixesStage4Zh2 — Етап 4Ж2 на Домино: остатъчните находки N1–N4 на повторния независим одит на commit 9133b1b4.
 * Всяка група е регресионен тест за ЕДНА находка и ПАДА върху кода преди корекцията (доказано в docs/domino-architecture.md, раздел 34).
 *
 *   [1] N1  След отложена навременна клиентска команда, чийто запис е блокиран (BUSY) или с неясен COMMIT, #runDue не изпълнява системно действие (1а контрола, 1б BUSY, 1в неясен COMMIT):
 *           без бот вместо човека, без запис върху старо състояние, без runtime-inconsistency, без загубено command-resolved
 *   [2] N2  Транзакционни ефекти: манипулатор само докато ефектът върви, без асинхронни ефекти, подменена транзакция (ROLLBACK/COMMIT + BEGIN) се открива преди COMMIT,
 *           без невярно committed или not-written; 2з (N2a) — чужд thenable: `then` (метод, геттер, наследен, Proxy) НЕ се изпълнява никога
 *   [3] N3  Повредена контролна сума + повредена колона `format_version`: доказана повреда в познатия формат не е вечно чакащ мач; истински по-нова версия и недоказана повреда се пазят
 *   [4] N4  Неприложените отложени команди при спиране получават окончателен отказ `command-resolved`; команда с неразрешен COMMIT не получава отказ
 *   [5] Изолация и документация
 *
 * Пускане: npm run check:domino-audit-fixes-stage4zh2 (от папка server). Всяка група ползва собствена временна база.
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import { chooseDominoFallbackBotDecision, startDominoMatch, type DominoRoundView } from '../src/games/domino/engine/index.js'
import { createDominoRuntimeWithDependencies, type DominoRuntime, type DominoRuntimeNotification } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { DominoStoreError, DominoStoreTransactionViolation, computeDominoSnapshotSha256, createDominoMatchStoreForDatabase, type DominoMatchStore } from '../src/games/domino/store/dominoMatchStore.js'
import type { DominoStoreEffect } from '../src/games/domino/store/index.js'
import { createDominoRecoveryWithDependencies } from '../src/games/domino/recovery/dominoRecovery.js'
import type { DominoRecovery } from '../src/games/domino/recovery/dominoRecoveryTypes.js'
import { createIsolatedDominoTestDb, type DominoTestDb } from './dominoTestDb.js'
import { E_BUSY, FaultDb, SNAPSHOT_SELECT, isSql, sqliteError } from './dominoTestFaultDb.js'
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

type Proc = {
  db: DominoTestDb
  raw: DatabaseSync
  fault: FaultDb
  store: DominoMatchStore
  clock: FakeClock
  scheduler: FakeScheduler
  work: { value: number; cost: number }
  runtime: DominoRuntime
  notes: DominoRuntimeNotification[]
  close(): void
}

let storeTick = 1_800_000_000_000

function openProc(db: DominoTestDb, clock: FakeClock, options: { admission?: 'open' | 'closed' } = {}): Proc {
  const raw = db.connect()
  const fault = new FaultDb(db.connect())
  const store = createDominoMatchStoreForDatabase(fault, { now: () => (storeTick += 1), failStop: (error) => { throw error } })
  const scheduler = new FakeScheduler(clock)
  const work = { value: 0, cost: 0 }
  const notes: DominoRuntimeNotification[] = []
  const persistence = {
    createMatch: (input: unknown): unknown => { const result = store.createMatch(input as never); work.value += work.cost; return result },
    saveTransition: (input: unknown): unknown => { const result = store.saveTransition(input as never); work.value += work.cost; return result },
    resolveUnconfirmed: (matchId: string): unknown => store.resolveUnconfirmed(matchId),
  }
  const runtime = createDominoRuntimeWithDependencies(
    { clock, scheduler, random: seeded(1), seedSource: seeded(2), seatRandom: seeded(3), workClock: () => work.value },
    { onNotification: (note) => { notes.push(note) }, persistence: persistence as never, ...(options.admission === undefined ? {} : { admission: options.admission }) },
  )
  let closed = false
  return {
    db, raw, fault, store, clock, scheduler, work, runtime, notes,
    close() {
      if (closed) return
      closed = true
      try { runtime.stop() } catch { /* спрян */ }
      try { store.close() } catch { /* затворен */ }
      try { if (raw.isOpen) raw.close() } catch { /* затворена */ }
    },
  }
}

function startRecovery(proc: Proc): DominoRecovery {
  const recovery = createDominoRecoveryWithDependencies({ store: proc.store, runtime: proc.runtime, scheduler: proc.scheduler, workClock: () => 0 }, {})
  recovery.start()
  for (let step = 0; step < 4000 && recovery.getReadiness() === 'recovering'; step += 1) proc.scheduler.advanceBy(10)
  return recovery
}

function drive(proc: Proc, totalMs: number, stepMs = 50): void {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) proc.scheduler.advanceBy(stepMs)
}

function start(proc: Proc, id: string, players: string[] = ['ann', 'bob']): void {
  const result = proc.runtime.startMatch({ matchId: id, playerIds: players, table: { tableId: `t-${id}`, creatorProfileId: players[0]!, entryFee: 500 } })
  if (result.status !== 'started') throw new Error(`start ${id}: ${JSON.stringify(result)}`)
  proc.scheduler.runImmediates()
}

function humanMove(proc: Proc, id: string): { actor: string; command: Record<string, unknown> } {
  const state = proc.runtime.getMatchStateCopy(id)!
  const mover = state.round.currentPlayerId!
  const view = proc.runtime.getDelivery(id, mover)!.view.round as unknown as DominoRoundView
  return { actor: mover, command: commandOfDecision(view, chooseDominoFallbackBotDecision(view), id) }
}

const row = (raw: DatabaseSync, sql: string, ...params: unknown[]): Loose => raw.prepare(sql).get(...(params as never[]))
const count = (raw: DatabaseSync, sql: string, ...params: unknown[]): number => Number(row(raw, sql, ...params).n)
const rowRevision = (raw: DatabaseSync, id: string): number => Number(row(raw, 'SELECT revision FROM domino_match_snapshots WHERE match_id = ?', id).revision)
const statusOf = (raw: DatabaseSync, id: string): string => String(row(raw, 'SELECT match_status FROM domino_match_snapshots WHERE match_id = ?', id).match_status)
const commitments = (raw: DatabaseSync, matchId: string): number => count(raw, 'SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ? AND commitment = 1', matchId)

async function withDb(fn: (db: DominoTestDb) => void | Promise<void>): Promise<void> {
  const db = createIsolatedDominoTestDb()
  try {
    await fn(db)
  } finally {
    db.dispose()
  }
}

/** Кратък отпечатък на уведомленията на един мач (вид, изход, причина, действие, код на повредата). */
function noteKinds(notes: readonly DominoRuntimeNotification[], matchId: string, from = 0): string[] {
  return notes.slice(from).filter((note) => (note as Loose).matchId === matchId).map((note) => {
    const n = note as Loose
    return n.kind + (n.outcome === undefined ? '' : `:${n.outcome}`) + (n.reason === undefined ? '' : `:${n.reason}`) + (n.kind === 'match-updated' ? `:${n.action}` : '') + (n.faultCode === undefined ? '' : `:${n.faultCode}`)
  })
}

// ── [1] N1 ──────────────────────────────────────────────────────────────────

/**
 * Два мача; ход на `target` 1 ms ПРЕД срока му, изпратен след като записът на другия мач е изчерпал клиентския дял на мекия бюджет → командата е ОТЛОЖЕНА.
 * Срокът настъпва в следващия цикъл: #runDue първо изпълнява отложената команда.
 */
function n1Rig(db: DominoTestDb, variant: 'control' | 'busy' | 'unclear'): { proc: Proc; target: string; actor: string; before: number; recovery: DominoRecovery } {
  const proc = openProc(db, new FakeClock(T0), { admission: 'closed' })
  const recovery = startRecovery(proc)
  start(proc, 'a', ['a1', 'a2'])
  start(proc, 'b', ['b1', 'b2'])
  proc.scheduler.advanceBy(1500)
  const deadlineOf = (id: string): number => (proc.runtime.getMatchStateCopy(id)!.timing as Loose).deadlineAt
  const [target, other] = deadlineOf('a') <= deadlineOf('b') ? ['a', 'b'] : ['b', 'a']
  const dl = deadlineOf(target!)
  const tMove = humanMove(proc, target!)
  const oMove = humanMove(proc, other!)
  proc.clock.value = dl - 1
  proc.work.cost = 13 // един клиентски запис изчерпва клиентския дял (12 ms); общият (20 ms) остава за системните срокове
  eq(proc.runtime.submitClientCommand(other, oMove.actor, oMove.command).status, 'accepted')
  eq(proc.runtime.submitClientCommand(target, tMove.actor, tMove.command), { status: 'pending', matchId: target }, 'the on-time move is deferred, not refused')
  const before = rowRevision(proc.raw, target!)
  if (variant === 'busy') proc.fault.inject(isSql(/^UPDATE domino_match_snapshots SET format_version/, 'run'), sqliteError(E_BUSY, 'injected busy'), { times: 1 })
  if (variant === 'unclear') {
    proc.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(1034, 'injected fsync'), { effect: 'run-then-throw', times: 1 })
    proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY, 'injected busy on verify'), { times: 1 })
  }
  proc.clock.value = dl // срокът настъпва; отложената команда е с момент на получаване dl - 1
  return { proc, target: target!, actor: tMove.actor, before, recovery }
}

await check('[1а] N1 (контрола): отложената навременна команда се изпълнява преди срока — без бот', async () => {
  // (а) контрола: отложената команда се изпълнява преди срока; ботът не поема.
  await withDb(async (db) => {
    const { proc, target, actor, before } = n1Rig(db, 'control')
    try {
      const from = proc.notes.length
      proc.scheduler.turn()
      proc.work.cost = 0
      const state = proc.runtime.getMatchStateCopy(target)!
      eq(state.control[actor], 'human')
      eq(state.round.chain.tiles.length, 1)
      eq(rowRevision(proc.raw, target), before + 1)
      eq(noteKinds(proc.notes, target, from), ['match-updated:client-command', 'command-resolved:accepted'])
    } finally {
      proc.close()
    }
  })
})

await check('[1б] N1: BUSY при записа на отложената навременна команда — #runDue не изпълнява системно действие (без бот, без запис върху старо състояние, без повреда, точно един command-resolved)', async () => {
  // (б) BUSY при записа на отложената команда: нищо не е записано → блокиран мач; командата получава окончателен отказ; няма системно действие в същия цикъл.
  await withDb(async (db) => {
    const { proc, target, actor, before } = n1Rig(db, 'busy')
    try {
      const from = proc.notes.length
      proc.scheduler.turn()
      proc.work.cost = 0
      const info = proc.runtime.getMatchInfo(target)!
      eq(info.lifecycle, 'active')
      eq(info.persistence.state, 'blocked', 'the match is blocked, time is frozen')
      eq(rowRevision(proc.raw, target), before, 'no write on the old state: neither the command nor a timeout/bot action was written')
      eq(proc.runtime.getMatchStateCopy(target)!.control[actor], 'human', 'no bot takeover while the match is blocked')
      eq(noteKinds(proc.notes, target, from), ['command-resolved:rejected:server-unavailable'], 'exactly one final outcome; no match-updated, no fault')
      // Повторението и компенсацията на замразеното време: без повреда, без runtime-inconsistency.
      drive(proc, 5000)
      const after = noteKinds(proc.notes, target, from)
      ok(!after.some((kind) => kind.startsWith('match-faulted')), `never faulted: ${after.join(',')}`)
      const updates = after.filter((kind) => kind.startsWith('match-updated'))
      eq(updates[0], 'match-updated:infrastructure-pause', 'the first transition after the block is the compensation of the frozen time, not a timeout/bot action')
      eq(after.filter((kind) => kind.startsWith('command-resolved')).length, 1, 'the final outcome is delivered exactly once')
      const stats = proc.runtime.getStats()
      eq([stats.faults, stats.faultHandoffs, stats.compensations], [0, 0, 1])
      eq(proc.runtime.getMatchInfo(target)!.revision, rowRevision(proc.raw, target), 'memory and the durable state agree')
    } finally {
      proc.close()
    }
  })
})

await check('[1в] N1: неясен COMMIT на отложената навременна команда — мачът чака проверката (без бот, без повреда persistence-unconfirmed-pending, изходът от проверката)', async () => {
  // (в) неясен COMMIT на отложената команда (записана, но резултатът е неясен и проверката е временно недостъпна): мачът чака проверката — без системно действие, без повреда.
  await withDb(async (db) => {
    const { proc, target, actor, before } = n1Rig(db, 'unclear')
    try {
      const from = proc.notes.length
      proc.scheduler.turn()
      proc.work.cost = 0
      const info = proc.runtime.getMatchInfo(target)!
      eq([info.lifecycle, info.persistence.state], ['active', 'unconfirmed'])
      eq(rowRevision(proc.raw, target), before + 1, 'the command itself was durably written; nothing was written on top of it')
      eq(noteKinds(proc.notes, target, from), [], 'no final outcome before the check, no fault, no timeout/bot action')
      drive(proc, 5000)
      const after = noteKinds(proc.notes, target, from)
      ok(!after.some((kind) => kind.startsWith('match-faulted')), `never faulted (no persistence-unconfirmed-pending): ${after.join(',')}`)
      eq(after.filter((kind) => kind.startsWith('command-resolved')), ['command-resolved:accepted'], 'the real outcome comes from the check, exactly once')
      const state = proc.runtime.getMatchStateCopy(target)!
      eq([state.control[actor], state.round.chain.tiles.length], ['human', 1], 'the move was applied exactly once; no bot')
      const stats = proc.runtime.getStats()
      eq([stats.faults, stats.faultHandoffs], [0, 0])
      eq(proc.runtime.getMatchInfo(target)!.revision, rowRevision(proc.raw, target))
    } finally {
      proc.close()
    }
  })
})

// ── [2] N2 ──────────────────────────────────────────────────────────────────

function createInput(matchId: string, tableId: string, effects: DominoStoreEffect[], players: string[] = ['ann', 'bob']): Loose {
  const state = startDominoMatch({ matchId, playerIds: players, now: T0, random: seeded(1), seedSource: seeded(2) })
  return {
    snapshot: { revision: 1, savedAt: T0, state },
    table: { matchId, tableId, creatorProfileId: players[0]!, entryFee: 500, capacity: 2, turnSeconds: state.config.turnSeconds, targetScore: state.config.targetScore, startedAt: T0 },
    effects,
  }
}

type StoreRig = { fault: FaultDb; conn: DatabaseSync; store: DominoMatchStore; stops: Error[]; close(): void }

function storeRig(db: DominoTestDb): StoreRig {
  const fault = new FaultDb(db.connect())
  const conn = db.connect()
  conn.exec('CREATE TABLE IF NOT EXISTS test_ledger (match_id TEXT NOT NULL, profile_id TEXT NOT NULL, amount INTEGER NOT NULL)')
  const stops: Error[] = []
  const store = createDominoMatchStoreForDatabase(fault, { failStop: (error) => { stops.push(error); throw error } })
  return { fault, conn, store, stops, close() { try { store.close() } catch { /* затворен */ } conn.close() } }
}

const ledgerRows = (conn: DatabaseSync): number => count(conn, 'SELECT COUNT(*) AS n FROM test_ledger')
const snapshotRows = (conn: DatabaseSync, id: string): number => count(conn, 'SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_id = ?', id)
const debit: DominoStoreEffect = (tx, context) => { for (const profile of context.participants) tx.run('INSERT INTO test_ledger (match_id, profile_id, amount) VALUES (?, ?, 500)', context.matchId, profile) }

function violationOf(fn: () => unknown): DominoStoreTransactionViolation {
  try { fn() } catch (error) {
    ok(error instanceof DominoStoreTransactionViolation, `a transaction violation (a fail-stop), not a refusal or a result: ${String(error)}`)
    return error as DominoStoreTransactionViolation
  }
  throw new Error('the write returned instead of failing: a false result')
}

await check('[2а] N2: ROLLBACK + BEGIN в ефект — открива се преди COMMIT; никога committed; fail-stop с проверено трайно състояние', async () => {
  // (а) ROLLBACK + BEGIN през суровата връзка: isTransaction е истина, но записът на store-а е изчезнал. Никога „committed“.
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      const violation = violationOf(() => rig.store.createMatch(createInput('g1', 't-g1', [
        debit,
        () => { rig.fault.real.exec('ROLLBACK;'); rig.fault.real.exec('BEGIN IMMEDIATE;') },
      ])))
      eq(violation.durable, 'not-written', 'the durable state was checked and nothing is there')
      eq([snapshotRows(rig.conn, 'g1'), ledgerRows(rig.conn)], [0, 0])
      eq(rig.stops.length, 1, 'failStop was called once')
      eq(rig.fault.real.isTransaction, false, 'the replaced transaction was rolled back, not left open')
      let after: unknown
      try { rig.store.createMatch(createInput('g2', 't-g2', [])) } catch (error) { after = error }
      ok(after instanceof DominoStoreError && after.code === 'transaction-violation', 'the store accepts no further writes after a violation')
    } finally {
      rig.close()
    }
  })
})

await check('[2б] N2: COMMIT + BEGIN в ефект — частта до приключването е трайна и се докладва като written (проверено)', async () => {
  // (б) COMMIT + BEGIN: частта до приключването е трайна → „written“ (проверено), а не „not-written“; следващият ефект не се изпълнява.
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      let laterRan = false
      const violation = violationOf(() => rig.store.createMatch(createInput('g1', 't-g1', [
        debit,
        () => { rig.fault.real.exec('COMMIT;'); rig.fault.real.exec('BEGIN IMMEDIATE;') },
        () => { laterRan = true },
      ])))
      eq(violation.durable, 'written')
      eq([snapshotRows(rig.conn, 'g1'), ledgerRows(rig.conn)], [1, 2], 'the database holds exactly what the violation reports')
      eq(laterRan, false)
      eq(rig.fault.real.isTransaction, false)
    } finally {
      rig.close()
    }
  })
})

await check('[2в] N2: подменена транзакция при saveTransition и cancelMatch — никога невярно committed или not-written', async () => {
  // (в) същото при преход (saveTransition) и анулиране (cancelMatch): подменената транзакция не води до „committed“.
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      eq(rig.store.createMatch(createInput('g1', 't-g1', [])).status, 'committed')
      const base = createInput('g1', 't-g1', [])
      const violation = violationOf(() => rig.store.saveTransition({
        snapshot: { revision: 2, savedAt: T0 + 1, state: base.snapshot.state }, expectedRevision: 1,
        effects: [() => { rig.fault.real.exec('ROLLBACK;'); rig.fault.real.exec('BEGIN IMMEDIATE;') }],
      }))
      eq(violation.durable, 'not-written')
      eq(rowRevision(rig.conn, 'g1'), 1, 'the durable revision is unchanged')
    } finally {
      rig.close()
    }
  })
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      eq(rig.store.createMatch(createInput('g1', 't-g1', [])).status, 'committed')
      const violation = violationOf(() => rig.store.cancelMatch({
        matchId: 'g1', reason: 'unrecoverable', at: T0 + 5,
        effects: [() => { rig.fault.real.exec('ROLLBACK;'); rig.fault.real.exec('BEGIN IMMEDIATE;') }],
      }))
      eq(violation.durable, 'not-written', 'verified in the database (the match is still in progress), not assumed')
      eq([statusOf(rig.conn, 'g1'), count(rig.conn, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = 'g1'")], ['in-progress', 0])
    } finally {
      rig.close()
    }
  })
})

await check('[2г] N2: записът на store-а изчезнал по друг начин — откриване на кандидата (ревизия + контролна сума) преди COMMIT', async () => {
  // (г) запис на store-а, изчезнал по друг начин (ефект го променя през суровата връзка, без да затваря транзакцията): откриване преди COMMIT.
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      const violation = violationOf(() => rig.store.createMatch(createInput('g1', 't-g1', [
        () => { rig.fault.real.prepare("UPDATE domino_match_snapshots SET snapshot_sha256 = '0000000000000000000000000000000000000000000000000000000000000000' WHERE match_id = 'g1'").run() },
      ])))
      eq(violation.durable, 'not-written')
      eq(snapshotRows(rig.conn, 'g1'), 0)
      eq(rig.fault.real.isTransaction, false)
    } finally {
      rig.close()
    }
  })
})

await check('[2д] N2: запазен манипулатор — валиден само докато ефектът върви', async () => {
  // (д) запазен манипулатор: валиден само докато ефектът върви; след COMMIT, в следващ запис и в по-късен ефект на същия запис хвърля и не пише.
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      let stash: Loose = null
      eq(rig.store.createMatch(createInput('g1', 't-g1', [(tx) => { stash = tx }, debit])).status, 'committed')
      eq(ledgerRows(rig.conn), 2)
      let late: unknown
      try { stash.run("INSERT INTO test_ledger (match_id, profile_id, amount) VALUES ('g1', 'late', 1)") } catch (error) { late = error }
      ok(late instanceof Error && /valid only while/.test(late.message), 'a stashed handle refuses to run after the effect')
      for (const method of ['get', 'all'] as const) {
        let refused = false
        try { stash[method]('SELECT 1') } catch { refused = true }
        ok(refused, `a stashed handle refuses ${method}`)
      }
      eq(ledgerRows(rig.conn), 2, 'nothing was written outside the managed transaction')
      // в ЕФЕКТ на следващ запис (транзакция е отворена, но манипулаторът е на предишния ефект)
      const second = rig.store.createMatch(createInput('g2', 't-g2', [() => { stash.run("INSERT INTO test_ledger (match_id, profile_id, amount) VALUES ('g2', 'x', 1)") }], ['c', 'd'])) as Loose
      eq([second.status, second.reason, second.outcome], ['failed', 'effect-failed', 'not-written'])
      eq([snapshotRows(rig.conn, 'g2'), ledgerRows(rig.conn)], [0, 2])
      // в по-късен ефект на СЪЩИЯ запис
      const third = rig.store.createMatch(createInput('g3', 't-g3', [(tx) => { stash = tx }, () => { stash.run("INSERT INTO test_ledger (match_id, profile_id, amount) VALUES ('g3', 'x', 1)") }], ['e', 'f'])) as Loose
      eq([third.status, third.reason, third.outcome], ['failed', 'effect-failed', 'not-written'])
      eq([snapshotRows(rig.conn, 'g3'), ledgerRows(rig.conn)], [0, 2])
    } finally {
      rig.close()
    }
  })
})

await check('[2е] N2: асинхронен ефект — отказан; продължението не пише и не излиза като необработен отказ', async () => {
  // (е) асинхронен ефект: отказан (пълно връщане); продължението му не пише след COMMIT и не излиза като необработен отказ на обещание.
  await withDb(async (db) => {
    const rig = storeRig(db)
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const asyncEffect = (async (tx: Loose, context: Loose): Promise<void> => {
        tx.run('INSERT INTO test_ledger (match_id, profile_id, amount) VALUES (?, ?, 500)', context.matchId, 'sync-part')
        await Promise.resolve()
        tx.run('INSERT INTO test_ledger (match_id, profile_id, amount) VALUES (?, ?, 500)', context.matchId, 'after-await')
      }) as unknown as DominoStoreEffect
      const result = rig.store.createMatch(createInput('g1', 't-g1', [asyncEffect])) as Loose
      eq([result.status, result.reason, result.outcome], ['failed', 'effect-failed', 'not-written'])
      await new Promise((resolveTick) => setImmediate(resolveTick))
      await new Promise((resolveTick) => setImmediate(resolveTick))
      eq([snapshotRows(rig.conn, 'g1'), ledgerRows(rig.conn)], [0, 0], 'neither the synchronous part nor the continuation was written')
      eq(unhandled, [], 'no unhandled rejection')
      const thenable = rig.store.createMatch(createInput('g2', 't-g2', [(() => ({ then() { /* никога не приключва */ } })) as unknown as DominoStoreEffect])) as Loose
      eq([thenable.status, thenable.reason], ['failed', 'effect-failed'], 'any thenable is refused')
      eq(rig.store.createMatch(createInput('g3', 't-g3', [debit])).status, 'committed', 'the store stays healthy after a refused effect')
      eq([snapshotRows(rig.conn, 'g3'), ledgerRows(rig.conn)], [1, 2])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      rig.close()
    }
  })
})

await check('[2ж] N2: обикновените ефекти работят както преди', async () => {
  // (ж) обикновените ефекти работят както преди: няколко ефекта, един запис, ефект с отказ → пълно връщане.
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      eq(rig.store.createMatch(createInput('g1', 't-g1', [debit, (tx, context) => { eq(tx.get('SELECT COUNT(*) AS n FROM test_ledger WHERE match_id = ?', context.matchId)?.n, 2) }])).status, 'committed')
      const refused = rig.store.createMatch(createInput('g2', 't-g2', [debit, () => { throw new Error('refuses') }], ['c', 'd'])) as Loose
      eq([refused.status, refused.reason, refused.outcome], ['failed', 'effect-failed', 'not-written'])
      eq([snapshotRows(rig.conn, 'g2'), ledgerRows(rig.conn), rig.stops.length], [0, 2, 0])
    } finally {
      rig.close()
    }
  })
})

await check('[2з] N2a: чужд thenable — `then` НЕ се изпълнява (метод, геттер, наследен, Proxy); ефектът е отказан с пълно връщане, без нарушение и без невярно написано', async () => {
  // N2a (одит, 24.12.2026; уточнение преди 5А): инспекцията на върнатата стойност не бива да изпълнява чужд код. На стария код `then` се викаше СЛЕД проверките на транзакцията
  // (чужд `then`, приключил транзакцията, даваше „effect-failed / not-written“ при записан мач); на междинния код се викаше преди проверките (нарушение). Сега изобщо не се вика.
  const effectReturning = (make: () => unknown): DominoStoreEffect => (() => make()) as unknown as DominoStoreEffect
  const commitAndReopen = (rig: StoreRig) => (): void => { rig.fault.real.exec('COMMIT;'); rig.fault.real.exec('BEGIN IMMEDIATE;') }

  /** Отказан ефект: пълно връщане, нищо ново в базата, никакво нарушение, store-ът е здрав (всяко викане ползва нови идентификатори). */
  let probe = 0
  async function expectRefused(rig: StoreRig, effects: DominoStoreEffect[], label: string): Promise<void> {
    probe += 1
    const id = `r${probe}`
    const ledgerBefore = ledgerRows(rig.conn)
    const refused = rig.store.createMatch(createInput(id, `t-${id}`, effects, [`a${probe}`, `b${probe}`])) as Loose
    eq([refused.status, refused.reason, refused.outcome], ['failed', 'effect-failed', 'not-written'], `${label}: the effect is refused`)
    eq([snapshotRows(rig.conn, id), ledgerRows(rig.conn) - ledgerBefore, rig.stops.length, rig.fault.real.isTransaction], [0, 0, 0, false], `${label}: nothing written, no violation, no open transaction`)
    const healthy = `h${probe}`
    eq(rig.store.createMatch(createInput(healthy, `t-${healthy}`, [debit], [`p${probe}`, `q${probe}`])).status, 'committed', `${label}: the store stays healthy`)
  }

  // (а) метод `then`, който би приключил транзакцията (COMMIT + BEGIN): никога не се вика; ефектите след него не тръгват
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      let calls = 0
      let laterRan = false
      const reopen = commitAndReopen(rig)
      await expectRefused(rig, [debit, effectReturning(() => ({ then() { calls += 1; reopen() } })), () => { laterRan = true }], 'method')
      eq([calls, laterRan], [0, false], 'the foreign then() was never called and later effects did not run')
    } finally {
      rig.close()
    }
  })

  // (б) геттерът `then` (аксесор), който би приключил транзакцията: никога не се чете
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      let reads = 0
      const reopen = commitAndReopen(rig)
      const accessor = (): unknown => {
        const result = {}
        Object.defineProperty(result, 'then', { get() { reads += 1; reopen(); return () => { /* никога */ } } })
        return result
      }
      await expectRefused(rig, [debit, effectReturning(accessor)], 'accessor')
      eq(reads, 0, 'the foreign getter was never invoked')
    } finally {
      rig.close()
    }
  })

  // (в) `then` в прототипа (клас, Object.create, аксесор в прототипа): никога не се вика и не се чете
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      let touched = 0
      const reopen = commitAndReopen(rig)
      class Delayed { then(): void { touched += 1; reopen() } }
      const viaPrototype = Object.create({ then() { touched += 1; reopen() } })
      const viaPrototypeAccessor = Object.create(Object.defineProperty({}, 'then', { get() { touched += 1; reopen(); return () => { /* никога */ } } }))
      const deep = Object.create(Object.create(Object.create(new Delayed())))
      for (const [label, value] of [['class', new Delayed()], ['Object.create', viaPrototype], ['prototype accessor', viaPrototypeAccessor], ['deep chain', deep]] as const) {
        await expectRefused(rig, [effectReturning(() => value)], label)
      }
      eq(touched, 0, 'no inherited then was called or read')
    } finally {
      rig.close()
    }
  })

  // (г) Proxy: нито един капан не се задейства (get, has, getPrototypeOf, getOwnPropertyDescriptor, ownKeys, …); отменен Proxy също се отказва
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      let traps = 0
      const reopen = commitAndReopen(rig)
      const trap = (): never => { traps += 1; reopen(); throw new Error('trap') }
      const handler = new Proxy({}, { get: () => trap })
      await expectRefused(rig, [effectReturning(() => new Proxy({}, handler))], 'proxy (all traps)')
      await expectRefused(rig, [effectReturning(() => new Proxy(function () { /* функция */ }, handler))], 'proxy of a function')
      const revocable = Proxy.revocable({}, {})
      revocable.revoke()
      await expectRefused(rig, [effectReturning(() => revocable.proxy)], 'revoked proxy')
      eq(traps, 0, 'no proxy trap was triggered')
    } finally {
      rig.close()
    }
  })

  // (д) вградено обещание: `async` ефект е отказан и необработен отказ не излиза; екзотично обещание (собствен `then`, подклас) — без докосване на кода му
  await withDb(async (db) => {
    const rig = storeRig(db)
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      let touched = 0
      const rejecting = (async (): Promise<void> => { throw new Error('async effect failed') }) as unknown as DominoStoreEffect
      await expectRefused(rig, [rejecting], 'native async')
      const withOwnThen = Promise.resolve()
      Object.defineProperty(withOwnThen, 'then', { value() { touched += 1 }, configurable: true })
      class Derived<T> extends Promise<T> { constructor(executor: (resolve: (value: T | PromiseLike<T>) => void, reject: (reason?: unknown) => void) => void) { touched += 1; super(executor) } }
      const derived = Derived.resolve()
      touched = 0 // създаването на самото обещание викa конструктора — броим само докосванията от store-а
      await expectRefused(rig, [effectReturning(() => withOwnThen)], 'native promise with an own then')
      await expectRefused(rig, [effectReturning(() => derived)], 'promise subclass')
      await new Promise((resolveTick) => setImmediate(resolveTick))
      await new Promise((resolveTick) => setImmediate(resolveTick))
      eq([touched, unhandled], [0, []], 'neither the own then nor the subclass constructor ran; no unhandled rejection from the plain async effect')
    } finally {
      process.off('unhandledRejection', onUnhandled)
      rig.close()
    }
  })

  // (е) контроли: върната стойност без `then` функция е обикновен синхронен ефект — приема се и нищо не се вика
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      let touched = 0
      const setterOnly = {}
      Object.defineProperty(setterOnly, 'then', { set() { touched += 1 } })
      const values: unknown[] = [undefined, null, 7, 'text', { ok: true }, { then: 5 }, { then: undefined }, { then: null }, Object.create({ then: 'not a function' }), setterOnly]
      for (const [index, value] of values.entries()) {
        const result = rig.store.createMatch(createInput(`c${index}`, `t-c${index}`, [effectReturning(() => value)], [`x${index}`, `y${index}`])) as Loose
        eq(result.status, 'committed', `a non-thenable result (#${index}) is a plain synchronous effect`)
      }
      eq(touched, 0, 'the setter was never called')
      eq([snapshotRows(rig.conn, 'c0'), snapshotRows(rig.conn, 'c9'), rig.stops.length], [1, 1, 0])
    } finally {
      rig.close()
    }
  })

  // (ж) контрола: ефект, който сам подменя транзакцията (не чрез върнатата стойност), остава открит като нарушение — защитата от 2а–2в е непроменена
  await withDb(async (db) => {
    const rig = storeRig(db)
    try {
      const violation = violationOf(() => rig.store.createMatch(createInput('g1', 't-g1', [debit, () => { commitAndReopen(rig)() }])))
      eq(violation.durable, 'written')
      eq([snapshotRows(rig.conn, 'g1'), ledgerRows(rig.conn), rig.stops.length], [1, 2, 1])
    } finally {
      rig.close()
    }
  })
})

// ── [3] N3 ──────────────────────────────────────────────────────────────────

await check('[3] N3: повредена контролна сума + повредена колона format_version — доказана повреда в познатия формат се анулира; истински по-нова версия и недоказана повреда се пазят', async () => {
  await withDb(async (db) => {
    const first = openProc(db, new FakeClock(T0))
    const ids = ['known', 'known999', 'newer', 'foreign', 'garbage', 'otherformat', 'column']
    for (const id of ids) start(first, id, [`${id}-a`, `${id}-b`])
    first.scheduler.advanceBy(1500)
    first.close()
    const raw = db.connect()
    const textOf = (id: string): string => String(row(raw, 'SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = ?', id).snapshot_json)
    const set = (id: string, text: string, sum: string | null, column: number): void => {
      raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, format_version = ? WHERE match_id = ?').run(text, sum ?? computeDominoSnapshotSha256(text), column, id)
    }
    const damagedSum = 'f'.repeat(64)
    // known: текстът заявява формат и версия 1 (цял), сумата и колоната са повредени → ДОКАЗАНА повреда (запис на по-нов код пише по-нова версия в текста си).
    set('known', textOf('known'), damagedSum, 2)
    set('known999', textOf('known999'), damagedSum, 999_999)
    // newer: истински запис от по-нова версия (текст версия 2 със съвпадаща сума).
    set('newer', textOf('newer').replace('"version":1', '"version":2'), null, 2)
    // foreign: по-нова версия в текста с чужда контролна сума → не се доказва нищо.
    set('foreign', textOf('foreign').replace('"version":1', '"version":2'), damagedSum, 2)
    // garbage: валиден JSON, който не заявява познат формат (напр. непрозрачно кодиране на по-нов код), със повредена сума и колона → повредата не е доказана (пази се).
    set('garbage', '{"packed":"opaque-newer-encoding"}', damagedSum, 2)
    // otherformat: друг формат/версия в текста.
    set('otherformat', textOf('otherformat').replace('"format":"domino-match"', '"format":"domino-match-v2"'), damagedSum, 2)
    // column: САМО колоната е повредена (сумата е валидна) → записът се зарежда (D3).
    raw.prepare("UPDATE domino_match_snapshots SET format_version = 2 WHERE match_id = 'column'").run()
    const second = openProc(db, new FakeClock(T0 + 60_000), { admission: 'closed' })
    try {
      const category = (id: string): unknown => { const loaded = second.store.loadMatch(id) as Loose; return loaded.status === 'loaded' ? 'loaded' : `${loaded.category}:${loaded.reason}` }
      eq(category('known'), 'corrupted:checksum-mismatch', 'proven damage in the known format')
      eq(category('known999'), 'corrupted:checksum-mismatch')
      eq(category('newer'), 'newer-version:unsupported-version')
      eq(category('foreign'), 'newer-version:unsupported-version')
      eq(category('garbage'), 'newer-version:unsupported-version', 'an unreadable text proves nothing: it is kept')
      eq(category('otherformat'), 'newer-version:unsupported-version', 'another format is not proven damage')
      eq(category('column'), 'loaded')
      const recovery = startRecovery(second)
      eq(recovery.getReadiness(), 'ready')
      const byId = Object.fromEntries(recovery.getReport().matches.map((match) => [match.matchId, match]))
      for (const id of ['known', 'known999']) {
        eq([byId[id]!.status, byId[id]!.reason], ['cancelled', 'snapshot-checksum-mismatch'], `${id}: no longer an eternally waiting match`)
        eq([statusOf(raw, id), commitments(raw, id)], ['cancelled', 0], `${id}: cancelled, participants released`)
        eq(count(raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = ? AND event_type = 'match-cancelled'", id), 1, `${id}: the refund intent is in the outbox`)
      }
      for (const id of ['newer', 'foreign', 'garbage', 'otherformat']) {
        eq([byId[id]!.status, byId[id]!.reason], ['waiting', 'newer-version'], `${id}: kept, waiting`)
        eq([statusOf(raw, id), commitments(raw, id)], ['in-progress', 2], `${id}: never cancelled, participants stay protected`)
      }
      eq(byId['column']!.status, 'recovered', 'a healthy match is not held back by a wrong column')
    } finally {
      second.close()
      raw.close()
    }
  })
})

// ── [4] N4 ──────────────────────────────────────────────────────────────────

/** Четири мача; запис на `x` изчерпва клиентския дял, ходовете на `a` и `b` (в този ред) се ОТЛАГАТ. */
function n4Rig(db: DominoTestDb): { proc: Proc; fromNote: number; revisions: Record<string, number> } {
  const proc = openProc(db, new FakeClock(T0))
  for (const id of ['a', 'b', 'x']) start(proc, id, [`${id}-1`, `${id}-2`])
  proc.scheduler.advanceBy(1500)
  const moves = Object.fromEntries(['a', 'b', 'x'].map((id) => [id, humanMove(proc, id)]))
  proc.work.cost = 30
  eq(proc.runtime.submitClientCommand('x', moves['x']!.actor, moves['x']!.command).status, 'accepted')
  eq(proc.runtime.submitClientCommand('a', moves['a']!.actor, moves['a']!.command).status, 'pending')
  eq(proc.runtime.submitClientCommand('b', moves['b']!.actor, moves['b']!.command).status, 'pending')
  eq(proc.runtime.getStats().deferredQueue, 2)
  return { proc, fromNote: proc.notes.length, revisions: { a: rowRevision(proc.raw, 'a'), b: rowRevision(proc.raw, 'b') } }
}

await check('[4а] N4: отложените команди при спиране (stop и beginStop) получават окончателен отказ command-resolved — в реда на получаване, точно веднъж, без изпълнение', async () => {
  for (const how of ['stop', 'beginStop'] as const) {
    await withDb(async (db) => {
      const { proc, fromNote, revisions } = n4Rig(db)
      try {
        if (how === 'stop') proc.runtime.stop()
        else eq(proc.runtime.beginStop().status, 'stopping')
        const resolved = proc.notes.slice(fromNote).filter((note) => note.kind === 'command-resolved') as Loose[]
        eq(resolved.map((note) => [note.matchId, note.outcome, note.reason]), [['a', 'rejected', 'runtime-stopped'], ['b', 'rejected', 'runtime-stopped']], `${how}: a final refusal for each, in the order of receipt`)
        eq(proc.runtime.getStats().deferredQueue, 0)
        proc.runtime.stop() // идемпотентно: без повторни уведомления
        proc.work.cost = 0
        drive(proc, 1000, 10)
        eq(proc.notes.slice(fromNote).filter((note) => note.kind === 'command-resolved').length, 2, 'no repeated notification')
        eq([rowRevision(proc.raw, 'a'), rowRevision(proc.raw, 'b')], [revisions['a'], revisions['b']], 'the refused commands were never executed')
      } finally {
        proc.close()
      }
    })
  }
})

await check('[4б] N4: команда с неразрешен COMMIT не получава окончателен отказ при спиране (изходът идва от проверката или от възстановяването)', async () => {
  // Команда, чийто запис е започнал и е с неразрешен COMMIT, НЕ е в опашката на отложените: спирането не ѝ дава отказ — изходът идва от проверката или от възстановяването.
  for (const verifiable of [false, true]) {
    await withDb(async (db) => {
      const { proc, target, before } = n1Rig(db, 'unclear')
      try {
        if (!verifiable) proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY, 'still busy on the check at stop'), { times: 1 })
        const from = proc.notes.length
        proc.scheduler.turn()
        proc.work.cost = 0
        eq(proc.runtime.getMatchInfo(target)!.persistence.state, 'unconfirmed')
        eq(noteKinds(proc.notes, target, from), [], 'unresolved: no outcome yet')
        eq(proc.runtime.beginStop().status, 'stopping')
        const settle = proc.runtime.settleForStop()
        const outcomes = noteKinds(proc.notes, target, from).filter((kind) => kind.startsWith('command-resolved'))
        if (verifiable) {
          eq([settle.written, settle.unknown], [1, 0])
          eq(outcomes, ['command-resolved:accepted'], 'the real outcome of the written command')
        } else {
          eq([settle.written, settle.unknown], [0, 1])
          eq(outcomes, [], 'no final refusal for an unresolved COMMIT: the real outcome is established at recovery')
        }
        eq(rowRevision(proc.raw, target), before + 1, 'the command is durably written either way')
      } finally {
        proc.close()
      }
    })
  }
})

// ── [5] Изолация и документация ─────────────────────────────────────────────

await check('[5] изолация и документация: без нови файлове в src и без миграции; N1–N4 са описани; R2, R3 и R4 остават записани', () => {
  const domino = resolve(__dirname, '../src/games/domino')
  eq(readdirSync(domino).sort(), ['engine', 'finance', 'integration', 'persistence', 'protocol', 'recovery', 'runtime', 'shutdown', 'store', 'tables'])
  eq(readdirSync(join(domino, 'store')).sort(), ['dominoMatchStore.ts', 'dominoStoreRecovery.ts', 'dominoStoreSchema.ts', 'dominoStoreTypes.ts', 'index.ts'])
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns) (proven in check:domino-cancel-notice-stage9a [9])')
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-audit-fixes-stage4zh2'], 'tsx scripts/checkDominoAuditFixesStage4Zh2.ts')
  const strip = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  for (const file of ['store/dominoMatchStore.ts', 'runtime/dominoRuntimeCore.ts']) {
    const code = strip(readFileSync(join(domino, file), 'utf8'))
    ok(!/process\.env|console\.|Math\.random|Atomics\.wait|setInterval|busy_timeout\s*=\s*[1-9]/.test(code), `${file}: no environment, logging, randomness, interval or synchronous waiting`)
  }
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    '## 34. Етап 4Ж2', 'check:domino-audit-fixes-stage4zh2', 'N1', 'N2', 'N3', 'N4', 'N5', 'declaresSupportedSnapshotFormat', 'candidateIntact', 'domino_effects_fence', 'runtime-stopped',
    'R2', 'R3', 'R4', 'без блокиращо изчакване', 'maxWaitMs',
    '## 36. Етап 4Ж3', 'N2a', 'isAsynchronousEffectResult', 'не изпълнява чужд код',
    '## 37. Подновяване на разработката', '## 38. План за Етап 5', 'D1', 'D5', '5А', '5Ж', 'Етап 5 НЕ е започнат',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino audit fixes Stage 4Zh2 (check:domino-audit-fixes-stage4zh2): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1

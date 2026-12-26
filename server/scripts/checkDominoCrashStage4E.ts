/**
 * checkDominoCrashStage4E — Етап 4Е на Домино: РЕАЛНИ тестове за надеждност на трайното съхранение и възстановяването.
 *
 * Всеки сценарий ползва ОТДЕЛНИ сървърни процеси (dominoCrashWorker.ts, продукционните входове на runtime, възстановяването и спирането) върху РЕАЛНА
 * изолирана SQLite база във временна папка. Прекратяването е реално (процесът е убит от ОС — без обработчици, finally и flush), но на Windows
 * МОМЕНТЪТ се избира от инструментация в самия процес („самоубийство“ в точно определена точка). Това НЕ е срив на ОС или токов удар: кешът на ОС остава,
 * затова трайността при загуба на захранване (fsync, synchronous = FULL) не се доказва тук. SIGTERM на Windows не може да бъде доставен като
 * прихващаем сигнал (виж [12]) — контролираното спиране се проверява през IPC команда към същия оркестратор; истинският SIGTERM се проверява на Linux/VPS.
 *
 *   [1]  Клиентски ход: прекратяване преди COMMIT, след COMMIT (преди ACK), преди промяната на RAM и след нея — без загубени и без повторени ходове
 *   [2]  Приключване на мач: същите точки; един краен резултат, един outbox, едно изплащане; победителят не се променя
 *   [3]  Старт на мач (създаване) и неговият ledger
 *   [4]  Анулиране при възстановяване: прекратяване преди/след COMMIT; едно анулиране, един outbox, едно връщане
 *   [5]  Прекратяване по време на самото възстановяване и многократни последователни рестарти; игровото време не се компенсира два пъти
 *   [6]  infrastructure-pause: реален lock от друг процес, продължително блокиране, прекратяване около компенсацията
 *   [7]  Запис на stoppedAt: прекратяване преди/след COMMIT на маркера; контролирано спиране → рестарт (IPC)
 *   [8]  Реален SQLite lock от отделен процес: недостъпност, автоматично възстановяване без рестарт; lock при старт; убит държач; lock при спиране
 *   [9]  Човек, бот, отложено връщане, напускане и край на мач — прекратяване при системни действия и при напускане
 *   [10] Несъответствия snapshot / участници / маса: без погрешна идентификация, без чужда ръка, връщане само по ledger
 *   [11] Хаос: случайно външно прекратяване многократно; нито един потвърден ход не се губи
 *   [12] Сигнали: SIGTERM към процес (Windows: ограничение; Linux: истински обработчик)
 *   [13] Няма „задържан“ мач, който чака администратор
 *   [14] Изолация и документация
 *
 * Пускане: npm run check:domino-crash-stage4e (от папка server; ~3–5 мин). Всяка проверка ползва собствена временна база.
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { findDominoMatchViolations, type DominoMatchState } from '../src/games/domino/engine/index.js'
import { shiftDominoMatchTime } from '../src/games/domino/persistence/index.js'
import { DOMINO_STORE_SCHEMA_SQL } from '../src/games/domino/store/index.js'
import { createIsolatedDominoTestDb, type DominoTestDb } from './dominoTestDb.js'
import { WorkerCrashed, WorkerProcess, inspectDb, ledgerProblems, outboxProblems, relativeTimes, runLimited, sleepMs, tilesConserved, totalScore, type DbDump, type MatchDump } from './dominoCrashHarness.js'
import type { CrashPlan } from './dominoCrashWorker.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startedAt = Date.now()

// ── Рамка на тестовете ──────────────────────────────────────────────────────

let passedChecks = 0
let failedChecks = 0
let assertions = 0
const notes: string[] = []

const only = process.env.DOMINO_CRASH_ONLY?.split(',').map((item) => item.trim()).filter((item) => item !== '')
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  if (only !== undefined && !only.includes(label.slice(1, label.indexOf(']')))) return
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

// ── Помощници за сценариите ─────────────────────────────────────────────────

/** Всеки сценарий има собствена база; процесите, останали живи при грешка, се убиват (не оставят дръжки). */
async function scenario(fn: (db: DominoTestDb, workers: WorkerProcess[]) => Promise<void>): Promise<void> {
  const db = createIsolatedDominoTestDb()
  const workers: WorkerProcess[] = []
  try {
    await fn(db, workers)
  } finally {
    for (const worker of workers) worker.kill()
    await Promise.all(workers.map((worker) => worker.waitExit(5000).catch(() => undefined)))
    await sleepMs(30)
    try { db.dispose() } catch { /* дръжка, останала отворена от неуспешна проверка: не маскира първата грешка */ }
  }
}

type BootOptions = { admission?: 'open' | 'closed'; ledger?: boolean; extra?: string[] }

async function boot(file: string, workers: WorkerProcess[], options: BootOptions = {}): Promise<WorkerProcess> {
  const worker = await WorkerProcess.spawn('server', file, [`--admission=${options.admission ?? 'open'}`, ...(options.extra ?? [])])
  workers.push(worker)
  if (options.ledger !== false) await worker.call('ledger')
  return worker
}

/** Нов процес след прекратяването: бариерата е затворена, възстановяването се стартира и се изчаква. */
async function restart(file: string, workers: WorkerProcess[], options: { ledger?: boolean; maxWorkMsPerTurn?: number } = {}): Promise<{ worker: WorkerProcess; recovered: Loose }> {
  const worker = await boot(file, workers, { admission: 'closed', ...(options.ledger === undefined ? {} : { ledger: options.ledger }) })
  const recovered = await worker.call('recover', { timeoutMs: 30_000, ...(options.maxWorkMsPerTurn === undefined ? {} : { maxWorkMsPerTurn: options.maxWorkMsPerTurn }) })
  return { worker, recovered }
}

async function waitTurn(worker: WorkerProcess, matchId: string): Promise<Loose> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const current = await worker.call('state', { matchId })
    if (current !== null && current.state.timing?.kind === 'turn') return current
    await sleepMs(25)
  }
  throw new Error(`${matchId}: no turn started`)
}

const startOf = async (worker: WorkerProcess, matchId: string, players: string[] = [`${matchId}-a`, `${matchId}-b`], extra: Record<string, unknown> = {}): Promise<Loose> => {
  const result = await worker.call('start', { matchId, players, targetScore: 1000, turnSeconds: 30, ...extra })
  eq(result.status, 'started', `${matchId}: started`)
  return result
}

/** Допустимите състояния на мач във възстановяването — няма „задържан“ мач, който чака администратор. */
const ALLOWED_STATUSES = new Set(['queued', 'recovering', 'recovered', 'cancelled', 'waiting', 'missing', 'closed'])

function reportOf(recovered: Loose, matchId: string): Loose {
  const item = recovered.report.matches.find((entry: Loose) => entry.matchId === matchId)
  if (item === undefined) throw new Error(`${matchId} is not in the recovery report`)
  return item
}

/** Общите инварианти на трайната база: контролни суми, outbox (по един краен събитие), ledger (никога изплащане и връщане заедно). */
function assertDurableInvariants(dump: DbDump, label: string, tolerate: readonly string[] = []): void {
  // `tolerate` — мачове, чийто запис е ПОВРЕДЕН нарочно от теста (контролната сума е грешна по построение).
  eq(outboxProblems(dump).filter((problem) => !tolerate.some((id) => problem.startsWith(`${id}: checksum mismatch`))), [], `${label}: outbox`)
  eq(ledgerProblems(dump), [], `${label}: ledger`)
  for (const match of Object.values(dump.matches)) {
    if (tolerate.includes(match.matchId)) continue
    ok(match.snapshot !== null, `${label}/${match.matchId}: the snapshot parses`)
    if (match.snapshot !== null && match.status === 'in-progress') {
      eq(findDominoMatchViolations(match.snapshot.state as DominoMatchState).length, 0, `${label}/${match.matchId}: the stored state is valid`)
      ok(tilesConserved(match.snapshot.state), `${label}/${match.matchId}: 28 tiles, none lost, none duplicated`)
    }
  }
}

/**
 * Възстановеното състояние е ТОЧНО трайното (ревизия и състояние), само с изместени игрови времена: без загубени и повторени ходове, без ново раздаване,
 * без изгубени или дублирани плочки, без двойно начислени точки.
 */
function assertRecoveredEqualsDurable(before: MatchDump, state: Loose, report: Loose, label: string): void {
  eq(canon(shiftDominoMatchTime(state.state as DominoMatchState, -report.shiftMs)), canon(before.snapshot.state), `${label}: the recovered state is exactly the durable one (only the game times are shifted)`)
  ok(tilesConserved(state.state), `${label}: tiles conserved after the restart`)
  eq(totalScore(state.state), totalScore(before.snapshot.state), `${label}: scores unchanged`)
  eq(state.info.revision, before.revision + 1, `${label}: revision + 1`)
}

/**
 * Когато след възстановяването има ПРОСРОЧЕНО системно действие (напр. чакащо действие на бот), то се изпълнява веднага — още преди първото четене.
 * Тогава състоянието не е равно на трайното, а е негово ПРОДЪЛЖЕНИЕ с най-много `maxExtra` прехода: веригата на трайното е в продължението,
 * купчината само намалява, точките не намаляват, всяка плочка е точно веднъж.
 */
function assertContinuation(durable: MatchDump, state: Loose, report: Loose, label: string, maxExtra = 1): void {
  const before = durable.snapshot.state
  const after = state.state
  eq(after.roundNo, before.roundNo, `${label}: the same round`)
  ok(after.turnSeq >= before.turnSeq && after.turnSeq <= before.turnSeq + maxExtra, `${label}: at most ${maxExtra} further transition (turnSeq ${before.turnSeq} → ${after.turnSeq})`)
  const chain = new Set((after.round.chain.tiles as Loose[]).map((entry) => entry.tile))
  for (const entry of before.round.chain.tiles as Loose[]) ok(chain.has(entry.tile), `${label}: tile ${entry.tile} stays on the chain`)
  ok(after.round.boneyard.length <= before.round.boneyard.length, `${label}: the boneyard only shrinks`)
  for (const player of before.playerOrder as string[]) ok(after.scores[player] >= before.scores[player], `${label}: the score of ${player} never decreases`)
  ok(tilesConserved(after), `${label}: tiles conserved`)
  ok(state.info.revision >= durable.revision + 1 && state.info.revision <= durable.revision + 1 + maxExtra, `${label}: the revision is the recovery + at most ${maxExtra} further`)
  eq(findDominoMatchViolations(after as DominoMatchState).length, 0, `${label}: valid`)
  void report
}

async function expectRejected(worker: WorkerProcess, matchId: string, peek: Loose, label: string): Promise<void> {
  const again = await worker.call('submit', { matchId, actor: peek.actor, command: peek.command })
  eq(again.status, 'rejected', `${label}: the command is not executed twice`)
}

// ── [1] Клиентски ход ───────────────────────────────────────────────────────

const POINTS: ReadonlyArray<{ name: string; plan: Omit<CrashPlan, 'op' | 'matchId'>; applied: boolean }> = [
  { name: 'before COMMIT', plan: { point: 'before-commit' }, applied: false },
  { name: 'after COMMIT, before the ACK (the store has not returned)', plan: { point: 'after-commit' }, applied: true },
  { name: 'after the store returned, before the RAM change', plan: { point: 'after-store-return' }, applied: true },
  { name: 'after the RAM change, before the answer to the client', plan: { point: 'in-notification', notification: 'match-updated', trigger: 'client' }, applied: true },
]

await check('[1] клиентски ход: прекратяване преди COMMIT, след COMMIT (преди ACK), преди и след промяната на RAM — без загубени и без повторени ходове', async () => {
  await runLimited(4, POINTS.map((point) => () => scenario(async (db, workers) => {
    const id = 'mv'
    const first = await boot(db.file, workers)
    await startOf(first, id)
    await waitTurn(first, id)
    const acked: number[] = []
    for (let move = 0; move < 3; move += 1) {
      const answer = await first.call('move', { matchId: id })
      eq(answer.result.status, 'accepted')
      acked.push(answer.result.revision)
    }
    const peek = await first.call('peekMove', { matchId: id })
    const pre = await first.call('state', { matchId: id })
    await first.arm({ ...point.plan, op: point.plan.point === 'in-notification' ? undefined : 'saveTransition', matchId: id })
    const exit = await first.expectCrash('submit', { matchId: id, actor: peek.actor, command: peek.command })
    ok(exit.code !== 0 || exit.signal !== null, `${point.name}: the process was terminated abnormally`)
    const crashed = inspectDb(db.file)
    assertDurableInvariants(crashed, point.name)
    const durable = crashed.matches[id]!
    eq(durable.revision, pre.info.revision + (point.applied ? 1 : 0), `${point.name}: the move is ${point.applied ? 'durable' : 'not durable'}`)
    ok(durable.revision >= Math.max(...acked), `${point.name}: no acknowledged move was lost`)
    // Рестарт и възстановяване.
    const { worker: second, recovered } = await restart(db.file, workers)
    eq(recovered.readiness, 'ready')
    const report = reportOf(recovered, id)
    eq(report.status, 'recovered')
    const state = await second.call('state', { matchId: id })
    assertRecoveredEqualsDurable(durable, state, report, point.name)
    // Повторната команда след изгубено потвърждение: приложена → отказана (не се изпълнява втори път); неприложена → приета точно веднъж.
    const again = await second.call('submit', { matchId: id, actor: peek.actor, command: peek.command })
    if (point.applied) eq(again.status, 'rejected', `${point.name}: the repeated command is not applied twice`)
    else {
      eq(again.status, 'accepted', `${point.name}: the repeated command is applied exactly once`)
      await expectRejected(second, id, peek, `${point.name}: a second repeat`)
    }
    const final = await second.call('state', { matchId: id })
    eq(final.info.revision, state.info.revision + (point.applied ? 0 : 1))
    const more = await second.call('move', { matchId: id })
    eq(more.result.status, 'accepted', `${point.name}: the match continues`)
    assertDurableInvariants(inspectDb(db.file), `${point.name} (after)`)
  })))
})

// ── [2] Приключване на мач ──────────────────────────────────────────────────

await check('[2] приключване на мач: прекратяване около крайния преход — един краен резултат, един outbox, едно изплащане; победителят не се променя', async () => {
  await runLimited(4, POINTS.map((point) => () => scenario(async (db, workers) => {
    const id = 'fin'
    const first = await boot(db.file, workers)
    await startOf(first, id, ['f1', 'f2'], { targetScore: 1 })
    await waitTurn(first, id)
    await first.arm({ ...point.plan, op: point.plan.point === 'in-notification' ? undefined : 'saveTransition', matchId: id, finishing: true, ...(point.plan.point === 'in-notification' ? { notification: 'match-updated' } : {}) } as CrashPlan)
    let last: Loose = null
    let crashed = false
    for (let guard = 0; guard < 400 && !crashed; guard += 1) {
      const peek = await first.call('peekMove', { matchId: id })
      if (peek === null) break
      last = peek
      try {
        const answer = await first.call('submit', { matchId: id, actor: peek.actor, command: peek.command })
        if (answer.status !== 'accepted') break
      } catch (error) {
        if (error instanceof WorkerCrashed) crashed = true
        else throw error
      }
    }
    ok(crashed, `${point.name}: the finishing transition was reached and the process was terminated`)
    const dump = inspectDb(db.file)
    assertDurableInvariants(dump, point.name)
    const durable = dump.matches[id]!
    const { worker: second, recovered } = await restart(db.file, workers)
    eq(recovered.readiness, 'ready')
    for (const item of recovered.report.matches) ok(ALLOWED_STATUSES.has(item.status), `status ${item.status}`)
    if (point.applied) {
      // Краят е трайно записан: един резултат, един outbox, едно изплащане; мачът не се стартира отново; победителят е непроменен.
      eq(durable.status, 'finished')
      eq(durable.results.length, 1)
      eq(durable.outbox.filter((event: Loose) => event.event_type === 'match-finished').length, 1)
      eq(dump.ledger.filter((row) => row.entry_type === 'winner_payout').length, 1, 'one payout')
      eq(recovered.report.matches.length, 0, 'a finished match is not listed and not restarted')
      const gone = await second.call('submit', { matchId: id, actor: last.actor, command: last.command })
      eq(gone.status, 'rejected', 'the finishing command is not executed again')
      const after = inspectDb(db.file)
      eq(canon(after.matches[id]!.results), canon(durable.results), 'the fixed winner and result are unchanged by the restart')
      eq(after.ledger.length, dump.ledger.length, 'no second settlement')
      eq(after.outboxAll.length, dump.outboxAll.length, 'no new outbox event')
    } else {
      // Крайният ход не е записан: мачът е непроменен; повторената команда го приключва точно веднъж.
      eq(durable.status, 'in-progress')
      eq(durable.results.length, 0)
      const state = await second.call('state', { matchId: id })
      assertRecoveredEqualsDurable(durable, state, reportOf(recovered, id), point.name)
      const again = await second.call('submit', { matchId: id, actor: last.actor, command: last.command })
      eq(again.status, 'accepted', 'the repeated finishing command is accepted exactly once')
      await sleepMs(50)
      const after = inspectDb(db.file)
      eq(after.matches[id]!.status, 'finished')
      eq(after.matches[id]!.results.length, 1)
      eq(after.matches[id]!.outbox.filter((event: Loose) => event.event_type === 'match-finished').length, 1)
      eq(after.ledger.filter((row) => row.entry_type === 'winner_payout').length, 1)
      const twice = await second.call('submit', { matchId: id, actor: last.actor, command: last.command })
      eq(twice.status, 'rejected')
    }
    assertDurableInvariants(inspectDb(db.file), `${point.name} (after)`)
  })))
})

// ── [3] Старт на мач ────────────────────────────────────────────────────────

await check('[3] старт на мач (създаване): прекратяване преди/след COMMIT — без двойно раздаване и без двойна удръжка', async () => {
  const startPoints = POINTS.filter((point) => point.plan.point !== 'in-notification')
  await runLimited(3, startPoints.map((point) => () => scenario(async (db, workers) => {
    const id = 'boot'
    const first = await boot(db.file, workers)
    await first.arm({ ...point.plan, op: 'createMatch', matchId: id })
    await first.expectCrash('start', { matchId: id, players: ['b1', 'b2'], targetScore: 1000, turnSeconds: 30 })
    const dump = inspectDb(db.file)
    assertDurableInvariants(dump, point.name)
    const { worker: second, recovered } = await restart(db.file, workers)
    eq(recovered.readiness, 'ready')
    if (point.applied) {
      eq(dump.matches[id]?.revision, 1, `${point.name}: the match is durable`)
      eq(dump.ledger.filter((row) => row.entry_type === 'entry_debit').length, 2, 'both entry fees were withheld in the same transaction')
      eq(reportOf(recovered, id).status, 'recovered')
      const again = await second.call('start', { matchId: id, players: ['b1', 'b2'], targetScore: 1000, turnSeconds: 30 })
      eq([again.status, again.reason], ['rejected', 'duplicate-match'], 'a repeated start is refused (no second deal, no second debit)')
    } else {
      eq(dump.matches[id], undefined, `${point.name}: nothing was written`)
      eq(dump.ledger.length, 0, 'no entry fee was withheld')
      const again = await second.call('start', { matchId: id, players: ['b1', 'b2'], targetScore: 1000, turnSeconds: 30 })
      eq(again.status, 'started', 'the repeated start succeeds exactly once')
    }
    const after = inspectDb(db.file)
    eq(after.ledger.filter((row) => row.entry_type === 'entry_debit').length, 2, 'exactly two debits in total')
    assertDurableInvariants(after, `${point.name} (after)`)
  })))
})

// ── [4] Анулиране при възстановяване ────────────────────────────────────────

await check('[4] автоматично анулиране при възстановяване: прекратяване преди/след COMMIT — едно анулиране, един outbox, едно връщане на реално удържаното', async () => {
  const cancelPoints = POINTS.filter((point) => point.plan.point !== 'in-notification')
  await runLimited(3, cancelPoints.map((point) => () => scenario(async (db, workers) => {
    const first = await boot(db.file, workers)
    for (const id of ['a-bad', 'b-ok']) {
      await startOf(first, id)
      await waitTurn(first, id)
      await first.call('move', { matchId: id })
    }
    await first.call('exit')
    await first.waitExit()
    // Повреда: грешна контролна сума на един мач (доказано невъзстановим).
    const raw = new DatabaseSync(db.file)
    const row = raw.prepare('SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = ?').get('a-bad') as { snapshot_json: string }
    raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run(row.snapshot_json.replace('"revision":', '"revision" :'), 'a-bad')
    raw.close()
    const second = await boot(db.file, workers, { admission: 'closed' })
    await second.arm({ ...point.plan, op: 'cancelMatch', matchId: 'a-bad' })
    await second.expectCrash('recover', { timeoutMs: 20_000 })
    const dump = inspectDb(db.file)
    assertDurableInvariants(dump, point.name, ['a-bad'])
    eq(dump.matches['a-bad']!.status, point.applied ? 'cancelled' : 'in-progress', `${point.name}: the cancellation is ${point.applied ? 'durable' : 'not durable'}`)
    eq(dump.ledger.filter((row) => row.match_id === 'a-bad' && row.entry_type === 'entry_refund').length, point.applied ? 2 : 0)
    const { recovered } = await restart(db.file, workers)
    eq(recovered.readiness, 'ready')
    const after = inspectDb(db.file)
    eq(after.matches['a-bad']!.status, 'cancelled')
    eq(after.matches['a-bad']!.outbox.filter((event: Loose) => event.event_type === 'match-cancelled').length, 1, 'exactly one match-cancelled event')
    eq(after.ledger.filter((row) => row.match_id === 'a-bad' && row.entry_type === 'entry_refund').length, 2, 'the withheld entry fees were refunded exactly once')
    eq(after.matches['a-bad']!.results.length, 0, 'no winner')
    eq(after.matches['a-bad']!.players.filter((player: Loose) => player.commitment === 1).length, 0, 'the participants are free')
    eq(reportOf(recovered, 'b-ok').status, 'recovered', 'the healthy match was recovered')
    assertDurableInvariants(after, point.name, ['a-bad'])
    // Още един рестарт: нищо повече не се анулира и не се връща.
    const third = await restart(db.file, workers)
    eq(third.recovered.report.matches.map((item: Loose) => item.matchId), ['b-ok'])
    eq(inspectDb(db.file).ledger.length, after.ledger.length + 0, 'no further ledger rows')
  })))
})

// ── [5] Прекратяване по време на възстановяването и многократни рестарти ────

await check('[5] прекратяване по време на самото възстановяване и многократни рестарти: игровото време не се компенсира два пъти; нищо не се губи', async () => {
  await scenario(async (db, workers) => {
    const first = await boot(db.file, workers)
    const ids = ['r-1', 'r-2', 'r-3']
    for (const id of ids) {
      await startOf(first, id, [`${id}-a`, `${id}-b`])
      await waitTurn(first, id)
      await first.call('move', { matchId: id })
    }
    const original = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await first.call('state', { matchId: id })])))
    first.kill()
    await first.waitExit()
    const originals = inspectDb(db.file)
    const anchors = Object.fromEntries(ids.map((id) => [id, originals.matches[id]!.snapshot.savedAt as number]))
    // Последователни срувове: на различни точки на възстановяването (запис преди/след COMMIT, преди регистрацията, след нея).
    const plans: CrashPlan[] = [
      { point: 'before-commit', op: 'saveTransition', nth: 1 },
      { point: 'after-commit', op: 'saveTransition', nth: 1 },
      { point: 'after-store-return', op: 'saveTransition', nth: 2 },
      { point: 'in-notification', notification: 'match-recovered', nth: 1 },
      { point: 'after-commit', op: 'saveTransition', nth: 3 },
      { point: 'in-notification', notification: 'match-recovered', nth: 3 },
    ]
    let revisions = Object.fromEntries(ids.map((id) => [id, originals.matches[id]!.revision]))
    for (const [index, plan] of plans.entries()) {
      const worker = await boot(db.file, workers, { admission: 'closed' })
      await worker.arm(plan)
      await worker.expectCrash('recover', { timeoutMs: 20_000 })
      const dump = inspectDb(db.file)
      assertDurableInvariants(dump, `crash ${index + 1}`)
      for (const id of ids) {
        ok(dump.matches[id]!.revision >= revisions[id]!, `crash ${index + 1}/${id}: the revision never goes back`)
        ok(dump.matches[id]!.revision <= revisions[id]! + 1, `crash ${index + 1}/${id}: at most one revision per recovery attempt`)
      }
      revisions = Object.fromEntries(ids.map((id) => [id, dump.matches[id]!.revision]))
    }
    // Финално чисто възстановяване: оставащото време е ТОЧНО първоначалното (спрямо първата котва), без двойна компенсация.
    const { worker, recovered } = await restart(db.file, workers)
    eq(recovered.readiness, 'ready')
    const final = inspectDb(db.file)
    for (const id of ids) {
      const state = await worker.call('state', { matchId: id })
      const savedAt = final.matches[id]!.snapshot.savedAt as number
      eq(relativeTimes(state.state, savedAt), relativeTimes(original[id].state, anchors[id]!), `${id}: the remaining game time is exactly the original (compensated once, never twice, never lost)`)
      ok(tilesConserved(state.state))
      eq(canon(shiftDominoMatchTime(state.state as DominoMatchState, -(savedAt - anchors[id]!))), canon(original[id].state), `${id}: the game state is the original — no re-deal, no repeated move`)
      eq(totalScore(state.state), totalScore(original[id].state))
    }
    assertDurableInvariants(final, 'multi-restart')
    notes.push(`многократни рестарти: ${plans.length} прекратявания по време на възстановяването, последните ревизии ${canon(revisions)}`)
  })
})

// ── [6] infrastructure-pause около реален lock ──────────────────────────────

await check('[6] infrastructure-pause: реален lock от друг процес, блокиране над срока, прекратяване преди/след COMMIT на компенсацията — точно оставащо време, без бот', async () => {
  const pausePoints = POINTS.filter((point) => point.plan.point !== 'in-notification')
  await runLimited(2, pausePoints.map((point) => () => scenario(async (db, workers) => {
    const id = 'pause'
    const server = await boot(db.file, workers)
    await startOf(server, id, ['pz-a', 'pz-b'], { turnSeconds: 5 })
    await waitTurn(server, id)
    const original = await server.call('state', { matchId: id })
    const originalRow = inspectDb(db.file).matches[id]!
    const holder = await WorkerProcess.spawn('lockholder', db.file)
    workers.push(holder)
    await holder.call('lock')
    // Реалният lock: ходът е сигурно НЕзаписан → окончателен отказ; мачът е блокиран и игровото време е замразено.
    const move = await server.call('move', { matchId: id })
    eq([move.result.status, move.result.reason], ['rejected', 'server-unavailable'])
    const blocked = await server.call('state', { matchId: id })
    eq(blocked.info.persistence.state, 'blocked')
    const blockedSince = blocked.info.persistence.blockedSince as number
    await sleepMs(6500) // над срока на хода (5 s): ботът НЕ бива да поеме заради инфраструктурна грешка
    const still = await server.call('state', { matchId: id })
    eq(still.state.control[original.state.round.currentPlayerId], 'human', 'no unjustified bot takeover during the blockage')
    eq(still.info.revision, original.info.revision)
    await server.arm({ ...point.plan, op: 'saveTransition', matchId: id })
    await holder.call('release')
    const exit = await server.waitExit(25_000)
    ok(exit.code !== 0 || exit.signal !== null, `${point.name}: the process was terminated around the infrastructure-pause`)
    const dump = inspectDb(db.file)
    assertDurableInvariants(dump, point.name)
    const durable = dump.matches[id]!
    eq(durable.revision, original.info.revision + (point.applied ? 1 : 0), `${point.name}: the infrastructure-pause is ${point.applied ? 'durable' : 'not durable'}`)
    const { worker, recovered } = await restart(db.file, workers)
    eq(recovered.readiness, 'ready')
    const after = inspectDb(db.file)
    const state = await worker.call('state', { matchId: id })
    const savedAt = after.matches[id]!.snapshot.savedAt as number
    // before-commit: котва savedAt на оригинала; after: компенсацията вече е замразила времето от първия неуспешен опит.
    const expectedBase = point.applied ? blockedSince : (originalRow.snapshot.savedAt as number)
    eq(relativeTimes(state.state, savedAt), relativeTimes(original.state, expectedBase), `${point.name}: the remaining time is exact — compensated once`)
    eq(state.state.control[original.state.round.currentPlayerId], 'human', `${point.name}: still human after the restart`)
    ok(tilesConserved(state.state))
  })))
})

// ── [7] stoppedAt ───────────────────────────────────────────────────────────

await check('[7] запис на stoppedAt: прекратяване преди/след COMMIT на маркера; контролирано спиране → рестарт (IPC) с точно оставащо време', async () => {
  const markerPoints = POINTS.filter((point) => point.plan.point !== 'in-notification')
  await runLimited(3, markerPoints.map((point) => () => scenario(async (db, workers) => {
    const server = await boot(db.file, workers)
    const ids = ['k-1', 'k-2']
    for (const id of ids) {
      await startOf(server, id, [`${id}-a`, `${id}-b`])
      await waitTurn(server, id)
      await server.call('move', { matchId: id })
    }
    const original = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await server.call('state', { matchId: id })])))
    const originalDump = inspectDb(db.file)
    await server.arm({ ...point.plan, op: 'markStopped' })
    await server.expectCrash('shutdown')
    const dump = inspectDb(db.file)
    assertDurableInvariants(dump, point.name)
    for (const id of ids) {
      eq(dump.matches[id]!.revision, originalDump.matches[id]!.revision, 'the stop never changes the revision')
      eq(dump.matches[id]!.snapshot.savedAt, originalDump.matches[id]!.snapshot.savedAt, 'the stop never changes savedAt')
      if (point.applied) ok(dump.matches[id]!.snapshot.stoppedAt !== null, `${point.name}: the marker is durable (atomically with its checksum)`)
      else eq(dump.matches[id]!.snapshot.stoppedAt, null, `${point.name}: no partial marker`)
    }
    const { worker, recovered } = await restart(db.file, workers)
    eq(recovered.readiness, 'ready')
    const after = inspectDb(db.file)
    for (const id of ids) {
      const item = reportOf(recovered, id)
      eq(item.anchor, point.applied ? 'stopped-at' : 'saved-at', `${point.name}: the anchor`)
      const state = await worker.call('state', { matchId: id })
      const base = (point.applied ? dump.matches[id]!.snapshot.stoppedAt : dump.matches[id]!.snapshot.savedAt) as number
      eq(relativeTimes(state.state, after.matches[id]!.snapshot.savedAt as number), relativeTimes(original[id].state, base), `${id}: the exact remaining game time`)
      eq(item.status, 'recovered', 'never cancelled')
    }
  })))
  // Контролирано спиране през IPC (не е сигнал) и рестарт: маркер за всички, точно оставащо време.
  await scenario(async (db, workers) => {
    const server = await boot(db.file, workers)
    const ids = ['c-1', 'c-2', 'c-3']
    for (const id of ids) {
      await startOf(server, id, [`${id}-a`, `${id}-b`])
      await waitTurn(server, id)
      await server.call('move', { matchId: id })
    }
    await sleepMs(300)
    const original = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await server.call('state', { matchId: id })])))
    const stopped = await server.call('shutdown')
    eq([stopped.report.status, stopped.report.marked, stopped.report.skipped], ['complete', 3, 0])
    await server.call('exit')
    await server.waitExit()
    const dump = inspectDb(db.file)
    for (const id of ids) eq(dump.matches[id]!.snapshot.stoppedAt, stopped.report.stoppedAt)
    await sleepMs(250)
    const { worker, recovered } = await restart(db.file, workers)
    const after = inspectDb(db.file)
    for (const id of ids) {
      eq(reportOf(recovered, id).anchor, 'stopped-at')
      const state = await worker.call('state', { matchId: id })
      eq(relativeTimes(state.state, after.matches[id]!.snapshot.savedAt as number), relativeTimes(original[id].state, stopped.report.stoppedAt), `${id}: the time before the stop is spent, the rest is exactly preserved`)
    }
    assertDurableInvariants(after, 'controlled stop')
  })
})

// ── [8] Реален SQLite lock от отделен процес ────────────────────────────────

await check('[8] реален lock: недостъпност и автоматично възстановяване без рестарт; lock при старт; убит държач; lock при спиране', async () => {
  await runLimited(4, [
    // (а) Продължителна недостъпност по време на работа: без бот, без анулиране; автоматично възстановяване след освобождаване (infrastructure-pause).
    () => scenario(async (db, workers) => {
      const server = await boot(db.file, workers)
      const ids = ['l-1', 'l-2']
      for (const id of ids) {
        await startOf(server, id, [`${id}-a`, `${id}-b`], { turnSeconds: 5 })
        await waitTurn(server, id)
      }
      const original = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await server.call('state', { matchId: id })])))
      const holder = await WorkerProcess.spawn('lockholder', db.file)
      workers.push(holder)
      await holder.call('lock')
      const answers = await Promise.all(ids.map((id) => server.call('move', { matchId: id })))
      for (const answer of answers) eq([answer.result.status, answer.result.reason], ['rejected', 'server-unavailable'])
      const blockedSince = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, (await server.call('state', { matchId: id })).info.persistence.blockedSince as number])))
      await sleepMs(7000)
      for (const id of ids) {
        const state = await server.call('state', { matchId: id })
        eq(state.info.persistence.state, 'blocked')
        eq(state.state.control[original[id].state.round.currentPlayerId], 'human', 'no unjustified bot takeover')
      }
      await holder.call('release')
      // Автоматично възстановяване без рестарт (повторение със събуждане → infrastructure-pause).
      let healthy = false
      for (let attempt = 0; attempt < 120 && !healthy; attempt += 1) {
        await sleepMs(250)
        healthy = (await Promise.all(ids.map((id) => server.call('state', { matchId: id })))).every((state) => state.info.persistence.state === 'ok')
      }
      ok(healthy, 'the matches recovered automatically after the lock was released')
      const dump = inspectDb(db.file)
      for (const id of ids) {
        const state = await server.call('state', { matchId: id })
        const savedAt = dump.matches[id]!.snapshot.savedAt as number
        eq(state.state.control[original[id].state.round.currentPlayerId], 'human')
        const saved = dump.matches[id]!.snapshot
        eq(relativeTimes(saved.state, saved.savedAt), relativeTimes(original[id].state, blockedSince[id]!), `${id}: the remaining time after the infrastructure-pause is exactly the one at the first failed attempt`)
        ok(savedAt >= blockedSince[id]!)
        const next = await server.call('move', { matchId: id })
        eq(next.result.status, 'accepted', `${id}: accepts moves again`)
      }
      const noted = await server.call('notes')
      ok(noted.some((item: Loose) => item.action === 'infrastructure-pause'), 'the infrastructure-pause transition was written')
      eq(inspectDb(db.file).matches['l-1']!.status, 'in-progress')
      assertDurableInvariants(inspectDb(db.file), 'lock during work')
    }),
    // (б) Lock при старт на възстановяването: бариерата е затворена, повторения, нищо не се анулира; готовност след освобождаване.
    () => scenario(async (db, workers) => {
      const first = await boot(db.file, workers)
      const ids = ['s-1', 's-2', 's-3']
      for (const id of ids) {
        await startOf(first, id, [`${id}-a`, `${id}-b`])
        await waitTurn(first, id)
      }
      first.kill()
      await first.waitExit()
      const holder = await WorkerProcess.spawn('lockholder', db.file)
      workers.push(holder)
      await holder.call('lock')
      const second = await boot(db.file, workers, { admission: 'closed' })
      await second.call('recoverStart', {})
      await sleepMs(2500)
      const during = await second.call('recoveryReport')
      eq(during.readiness, 'recovering', 'recovering while the lock is held')
      eq((await second.call('stats')).admission, 'closed', 'the startup barrier stays closed')
      const refused = await second.call('start', { matchId: 'new', players: ['x', 'y'] })
      eq([refused.status, refused.reason], ['rejected', 'module-not-ready'])
      eq(inspectDb(db.file).matches['s-1']!.status, 'in-progress', 'nothing is cancelled because of a lock')
      await holder.call('release')
      let report: Loose = null
      for (let attempt = 0; attempt < 160; attempt += 1) {
        await sleepMs(250)
        report = await second.call('recoveryReport')
        if (report.readiness !== 'recovering') break
      }
      eq(report.readiness, 'ready', 'ready automatically after the lock was released')
      eq(report.report.matches.map((item: Loose) => item.status), ['recovered', 'recovered', 'recovered'])
      eq((await second.call('stats')).admission, 'open')
    }),
    // (в) Държачът на lock е убит (срив на другия процес): ОС освобождава lock; сървърът се възстановява сам.
    () => scenario(async (db, workers) => {
      const server = await boot(db.file, workers)
      await startOf(server, 'k-1', ['k1a', 'k1b'], { turnSeconds: 15 })
      await waitTurn(server, 'k-1')
      const holder = await WorkerProcess.spawn('lockholder', db.file)
      workers.push(holder)
      await holder.call('lock')
      const blocked = await server.call('move', { matchId: 'k-1' })
      eq(blocked.result.reason, 'server-unavailable')
      holder.kill() // реален срив на държача: lock-ът се освобождава от операционната система
      await holder.waitExit()
      let healthy = false
      for (let attempt = 0; attempt < 80 && !healthy; attempt += 1) {
        await sleepMs(250)
        healthy = (await server.call('state', { matchId: 'k-1' })).info.persistence.state === 'ok'
      }
      ok(healthy, 'the server recovered automatically after the lock holder died')
      eq((await server.call('move', { matchId: 'k-1' })).result.status, 'accepted')
      assertDurableInvariants(inspectDb(db.file), 'dead lock holder')
    }),
    // (г) Lock при контролирано спиране: ограничено време (partial), без анулиране; рестартът възстановява по savedAt.
    () => scenario(async (db, workers) => {
      const server = await boot(db.file, workers)
      for (const id of ['h-1', 'h-2']) {
        await startOf(server, id, [`${id}-a`, `${id}-b`])
        await waitTurn(server, id)
      }
      const originals = inspectDb(db.file)
      const holder = await WorkerProcess.spawn('lockholder', db.file)
      workers.push(holder)
      await holder.call('lock')
      const began = Date.now()
      const stopped = await server.call('shutdown', { maxStopMs: 1500 })
      const took = Date.now() - began
      eq(stopped.report.status, 'partial')
      eq(stopped.report.timedOut, true)
      ok(took >= 1400 && took < 4000, `the stop was bounded (took ${took} ms)`)
      eq(stopped.report.matches.map((item: Loose) => item.outcome), ['skipped-unavailable', 'skipped-unavailable'])
      await server.call('exit')
      await server.waitExit()
      await holder.call('release')
      const dump = inspectDb(db.file)
      for (const id of ['h-1', 'h-2']) eq(dump.matches[id]!.snapshot.stoppedAt, null, 'no marker could be written')
      const { recovered } = await restart(db.file, workers)
      eq(recovered.report.matches.map((item: Loose) => [item.status, item.anchor]), [['recovered', 'saved-at'], ['recovered', 'saved-at']], 'recovered by savedAt, never cancelled')
      void originals
    }),
  ])
})

// ── [9] Човек, бот, отложено връщане, напускане, край ───────────────────────

await check('[9] човек, бот, отложено връщане, напускане и край на мач: прекратяване при системни действия и при напускане', async () => {
  await runLimited(4, [
    // Изтичане на срока (човек → бот): прекратяване след COMMIT на системното действие; после bot-act.
    () => scenario(async (db, workers) => {
      const server = await boot(db.file, workers)
      await startOf(server, 'to', ['t1', 't2'], { turnSeconds: 5 })
      await waitTurn(server, 'to')
      const original = await server.call('state', { matchId: 'to' })
      await server.arm({ point: 'after-commit', op: 'saveTransition', matchId: 'to' })
      await server.waitExit(20_000) // изтичане на срока (5 s) → системно действие → прекратяване след COMMIT
      const dump = inspectDb(db.file)
      eq(dump.matches['to']!.revision, original.info.revision + 1, 'the timeout is durable')
      const { worker, recovered } = await restart(db.file, workers)
      const state = await worker.call('state', { matchId: 'to' })
      assertRecoveredEqualsDurable(dump.matches['to']!, state, reportOf(recovered, 'to'), 'timeout crash')
      eq(Object.values(state.state.control).filter((control) => control === 'bot').length, 1, 'exactly one player was replaced — the timeout was not repeated')
      // Другият човек играе; ходът се връща при заместения → действие на бота (след ~1 s): прекратяване след COMMIT, после рестарт — всяка плочка е изиграна точно веднъж.
      eq((await worker.call('move', { matchId: 'to' })).result.status, 'accepted')
      await worker.arm({ point: 'after-commit', op: 'saveTransition', matchId: 'to' })
      const exit = await worker.waitExit(20_000)
      ok(exit.code !== 0 || exit.signal !== null)
      const dump2 = inspectDb(db.file)
      assertDurableInvariants(dump2, 'bot crash')
      const second = await restart(db.file, workers)
      const state2 = await second.worker.call('state', { matchId: 'to' })
      assertRecoveredEqualsDurable(dump2.matches['to']!, state2, reportOf(second.recovered, 'to'), 'bot-act crash')
      ok(tilesConserved(state2.state))
    }),
    // Отложено връщане (закъснял runtime): заявка СЛЕД човешкия срок. (а) прекратяване веднага след COMMIT на самата заявка (чакащото връщане е трайно);
    // (б) прекратяване след COMMIT на действието на бота, което довършва хода и връща управлението. И в двата случая връщането е точно веднъж.
    ...([1, 2] as const).map((nth) => () => scenario(async (db, workers) => {
      const server = await boot(db.file, workers)
      await startOf(server, 'df', ['d1', 'd2'], { turnSeconds: 5 })
      await waitTurn(server, 'df')
      // Човекът пропуска срока → ботът поема; другият играч играе; ходът е при заместения с чакащо действие на бота.
      let botPlayer: string | null = null
      const trace: string[] = []
      for (let attempt = 0; attempt < 80 && botPlayer === null; attempt += 1) {
        const current = await server.call('state', { matchId: 'df' })
        const mover = current.state.round.currentPlayerId as string
        const replaced = (current.state.playerOrder as string[]).find((player) => current.state.control[player] === 'bot')
        trace.push(`${attempt}:${mover}/${JSON.stringify(current.state.control)}/bot=${current.state.timing.botActionAt ?? '-'}`)
        if (replaced !== undefined && mover !== replaced && current.state.timing.kind === 'turn') {
          await server.call('move', { matchId: 'df' })
          continue
        }
        if (replaced !== undefined && mover === replaced && current.state.timing.kind === 'turn' && current.state.timing.botActionAt !== null && current.state.timing.resumeRequestedAt === null) botPlayer = replaced
        else await sleepMs(200)
      }
      ok(botPlayer !== null, `a bot-controlled turn with a pending bot action was reached; trace: ${trace.slice(-4).join(' | ')}`)
      const before = await server.call('state', { matchId: 'df' })
      // Планът се въоръжава в същия синхронен цикъл: nth 1 = COMMIT на заявката за връщане; nth 2 = COMMIT на действието на бота след нея.
      let answer: Loose = null
      try {
        answer = await server.call('lateResume', { matchId: 'df', player: botPlayer, plan: { point: 'after-commit', op: 'saveTransition', matchId: 'df', nth } })
      } catch (error) {
        if (!(error instanceof WorkerCrashed)) throw error
      }
      if (answer !== null) ok(answer.stateAfter.state.timing.resumeRequestedAt !== null, 'the return was deferred (the bot finishes the turn first)')
      await server.waitExit(20_000)
      const dump = inspectDb(db.file)
      assertDurableInvariants(dump, `deferred return #${nth}`)
      const durable = dump.matches['df']!
      if (nth === 1) {
        eq(durable.revision, before.info.revision + 1)
        ok(durable.snapshot.state.timing.resumeRequestedAt !== null, 'the pending deferred return is durable')
        eq(durable.snapshot.state.control[botPlayer!], 'bot')
      } else {
        eq(durable.revision, before.info.revision + 2, 'the request and the bot action are both durable')
        eq(durable.snapshot.state.control[botPlayer!], 'human', 'the control already returned')
      }
      const { worker, recovered } = await restart(db.file, workers)
      const state = await worker.call('state', { matchId: 'df' })
      assertContinuation(durable, state, reportOf(recovered, 'df'), `deferred return #${nth}`)
      // Връщането се изпълнява точно веднъж: ботът довършва хода (просрочен срок) и управлението става човешко; нито плочка се повтаря.
      let settled: Loose = state
      for (let attempt = 0; attempt < 40 && settled.state.control[botPlayer!] !== 'human'; attempt += 1) {
        await sleepMs(100)
        settled = await worker.call('state', { matchId: 'df' })
      }
      eq(settled.state.control[botPlayer!], 'human', 'the deferred return took effect')
      eq(settled.state.timing.resumeRequestedAt ?? null, null, 'the request is cleared')
      ok(tilesConserved(settled.state))
      eq(settled.state.controlEpoch[botPlayer!] - durable.snapshot.state.controlEpoch[botPlayer!], nth === 1 ? 1 : 0, 'the control returned exactly once in total (never twice)')
      assertDurableInvariants(inspectDb(db.file), `deferred return #${nth} (after)`)
    })),
    // Напускане (с край на мача): прекратяване преди/след COMMIT; победителят е останалият; един резултат.
    ...POINTS.filter((point) => point.plan.point === 'before-commit' || point.plan.point === 'after-commit').map((point) => () => scenario(async (db, workers) => {
      const server = await boot(db.file, workers)
      await startOf(server, 'lv', ['v1', 'v2'])
      await waitTurn(server, 'lv')
      await server.call('move', { matchId: 'lv' })
      const pre = await server.call('state', { matchId: 'lv' })
      await server.arm({ ...point.plan, op: 'saveTransition', matchId: 'lv' })
      await server.expectCrash('leave', { matchId: 'lv', player: 'v2' })
      const dump = inspectDb(db.file)
      assertDurableInvariants(dump, `leave ${point.name}`)
      const { worker, recovered } = await restart(db.file, workers)
      eq(recovered.readiness, 'ready')
      if (point.applied) {
        eq(dump.matches['lv']!.status, 'finished', 'the leave ended the match (the last remaining wins)')
        eq(dump.matches['lv']!.results.length, 1)
        eq(dump.matches['lv']!.results[0].winner_profile_id, 'v1')
        eq(dump.ledger.filter((row) => row.entry_type === 'winner_payout').length, 1)
        const again = await worker.call('leave', { matchId: 'lv', player: 'v2' })
        eq(again.status, 'rejected', 'the leave is not executed twice')
      } else {
        eq(dump.matches['lv']!.revision, pre.info.revision)
        const again = await worker.call('leave', { matchId: 'lv', player: 'v2' })
        eq(again.status, 'accepted', 'the repeated leave is executed exactly once')
        await sleepMs(50)
        const after = inspectDb(db.file)
        eq(after.matches['lv']!.results.length, 1)
        eq(after.matches['lv']!.results[0].winner_profile_id, 'v1')
      }
      eq(inspectDb(db.file).matches['lv']!.results.length, 1)
    })),
  ])
})

// ── [10] Несъответствия snapshot / участници / маса ─────────────────────────

await check('[10] несъответствия snapshot / участници / маса: без погрешна идентификация, без чужда ръка, връщане само по ledger', async () => {
  await scenario(async (db, workers) => {
    const server = await boot(db.file, workers)
    const ids = ['m-seats', 'm-status', 'm-table', 'm-identity']
    for (const id of ids) {
      await startOf(server, id, [`${id}-a`, `${id}-b`])
      await waitTurn(server, id)
      await server.call('move', { matchId: id })
    }
    const original = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await server.call('state', { matchId: id })])))
    server.kill()
    await server.waitExit()
    const before = inspectDb(db.file)
    const raw = new DatabaseSync(db.file)
    for (const trigger of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>) raw.exec(`DROP TRIGGER ${trigger.name};`)
    // Места: двама участници със сменени места; статус/участие: изгубена защита; маса: друго време за ход; идентичност: чужд профил на мястото на участник.
    raw.prepare('UPDATE domino_match_players SET seat = CASE seat WHEN 0 THEN 1 ELSE 0 END WHERE match_id = ?').run('m-seats')
    raw.prepare('UPDATE domino_match_players SET commitment = 0 WHERE match_id = ?').run('m-status')
    raw.prepare('UPDATE domino_match_tables SET turn_seconds = 5, target_score = 7 WHERE match_id = ?').run('m-table')
    raw.prepare("UPDATE domino_match_players SET profile_id = 'intruder' WHERE match_id = ? AND seat = 1").run('m-identity')
    raw.exec(DOMINO_STORE_SCHEMA_SQL)
    raw.close()
    const { worker, recovered } = await restart(db.file, workers)
    eq(recovered.readiness, 'ready')
    const byId = Object.fromEntries(recovered.report.matches.map((item: Loose) => [item.matchId, item]))
    for (const id of ['m-seats', 'm-status', 'm-table']) {
      eq(byId[id].status, 'recovered', `${id}: recovered from the reliable snapshot`)
      const state = await worker.call('state', { matchId: id })
      eq(canon(shiftDominoMatchTime(state.state as DominoMatchState, -byId[id].shiftMs)), canon(before.matches[id]!.snapshot.state), `${id}: exactly the stored state`)
      // Погрешна идентификация и чужда ръка: всеки участник вижда САМО своята ръка (по профил от snapshot-а), чужд профил — само публичното.
      const [a, b] = state.state.playerOrder as string[]
      for (const [viewer, other] of [[a!, b!], [b!, a!]] as const) {
        const delivery = await worker.call('view', { matchId: id, viewer })
        const round = delivery.view.round
        eq(round.viewer.playerId, viewer, `${id}: the view belongs to ${viewer} (no misidentification)`)
        eq(round.own.hand, state.state.round.hands[viewer], `${id}: ${viewer} sees exactly his own hand`)
        ok(JSON.stringify(round.own.hand) !== JSON.stringify(state.state.round.hands[other]), `${id}: ${viewer} does not see the hand of ${other}`)
        eq(round.players.map((player: Loose) => Object.keys(player).sort().join(',')), ['handCount,playerId', 'handCount,playerId'], `${id}: the opponent is exposed only as a tile count`)
      }
      const stranger = (await worker.call('view', { matchId: id, viewer: 'someone-else' })).view.round
      eq([stranger.own, stranger.viewer.role], [null, 'spectator'], `${id}: a stranger sees no hand`)
    }
    eq(byId['m-seats'].reconciled, ['participant-seats-differ'])
    eq(byId['m-status'].reconciled, ['participant-status-differs'])
    eq(byId['m-table'].reconciled, ['table-config-differs'])
    eq(((await worker.call('state', { matchId: 'm-table' })).state.config as Loose).turnSeconds, 30, 'the rules come from the snapshot, not from the damaged table row')
    // Различни профили: доказано невъзстановим → анулиране; връщане САМО по ledger (реално удържаните), не по повредените редове.
    eq(byId['m-identity'].status, 'cancelled')
    const after = inspectDb(db.file)
    eq(after.ledger.filter((row) => row.match_id === 'm-identity' && row.entry_type === 'entry_refund').map((row) => row.profile_id).sort(), ['m-identity-a', 'm-identity-b'], 'the refund goes to the profiles that really paid (ledger), never to the damaged participant row')
    ok(!after.ledger.some((row) => row.profile_id === 'intruder'), 'nothing is refunded to the intruder profile')
    const cancelled = JSON.parse(readEvent(db.file, 'm-identity'))
    eq(cancelled.participants.map((item: Loose) => item.profileId), original['m-identity'].state.playerOrder, 'the event lists the participants of the reliable snapshot')
    assertDurableInvariants(after, 'mismatches')
  })
})

function readEvent(file: string, matchId: string): string {
  const db = new DatabaseSync(file)
  try {
    return (db.prepare("SELECT payload_json FROM domino_outbox WHERE match_id = ? AND event_type = 'match-cancelled'").get(matchId) as { payload_json: string }).payload_json
  } finally {
    db.close()
  }
}

// ── [11] Хаос: случайно външно прекратяване ─────────────────────────────────

await check('[11] хаос: многократно случайно външно прекратяване на процеса — нито един потвърден ход не се губи; състоянието е винаги валидно', async () => {
  await scenario(async (db, workers) => {
    const ids = ['x-1', 'x-2', 'x-3', 'x-4', 'x-5', 'x-6']
    let server = await boot(db.file, workers)
    for (const id of ids) await startOf(server, id, id === 'x-3' || id === 'x-6' ? [`${id}-a`, `${id}-b`, `${id}-c`, `${id}-d`] : [`${id}-a`, `${id}-b`])
    // Раздаването (1 s игрово време) приключва ПРЕДИ хаоса: при срив играта се възстановява по `savedAt` — игровото време между два трайни записа не се брои,
    // затова срив по-бърз от най-дългия интервал между записите (тук раздаването) би връщал оставащото време без край. Това е приетото приблизително възстановяване.
    for (const id of ids) await waitTurn(server, id)
    const acked: Record<string, number> = Object.fromEntries(ids.map((id) => [id, 1]))
    // Генератор с фиксирано семе: възпроизводим хаос.
    let seed = 20261224
    const random = (): number => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296 }
    const cycles = 18
    let totalAcked = 0
    const reasons: Record<string, number> = {}
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      if (cycle > 0) {
        const restarted = await restart(db.file, workers)
        server = restarted.worker
        eq(restarted.recovered.readiness, 'ready', `cycle ${cycle}: ready`)
        for (const item of restarted.recovered.report.matches) ok(ALLOWED_STATUSES.has(item.status))
      }
      const killAfter = 120 + Math.floor(random() * 700)
      const timer = setTimeout(() => server.kill(), killAfter)
      try {
        for (let guard = 0; guard < 5000; guard += 1) {
          const id = ids[Math.floor(random() * ids.length)]!
          const answer = await server.call('move', { matchId: id })
          if (answer.result.status === 'accepted') {
            acked[id] = Math.max(acked[id]!, answer.result.revision)
            totalAcked += 1
          } else reasons[String(answer.result.reason)] = (reasons[String(answer.result.reason)] ?? 0) + 1
        }
      } catch (error) {
        if (!(error instanceof WorkerCrashed)) throw error
      } finally {
        clearTimeout(timer)
        server.kill() // ако цикълът свърши преди таймера — прекратяването е в този момент (външно, реално)
      }
      await server.waitExit()
      const dump = inspectDb(db.file)
      assertDurableInvariants(dump, `chaos cycle ${cycle}`)
      for (const id of ids) {
        const match = dump.matches[id]
        ok(match !== undefined && match.revision >= acked[id]!, `cycle ${cycle}/${id}: durable revision ${match?.revision} ≥ acknowledged ${acked[id]} — no confirmed move was lost`)
        if (match!.status === 'in-progress') ok(tilesConserved(match!.snapshot.state), `cycle ${cycle}/${id}: tiles conserved`)
      }
    }
    const { worker, recovered } = await restart(db.file, workers)
    eq(recovered.readiness, 'ready')
    for (const id of ids) {
      const state = await worker.call('state', { matchId: id })
      if (state !== null) ok(tilesConserved(state.state))
    }
    notes.push(`хаос: ${cycles} външни прекратявания, ${totalAcked} потвърдени хода, нито един загубен; отказани: ${canon(reasons)}`)
  })
})

// ── [12] Сигнали ────────────────────────────────────────────────────────────

await check('[12] SIGTERM към процес: Windows — обработчикът НЕ се изпълнява (ограничение на платформата); Linux — истинско контролирано спиране', async () => {
  await scenario(async (db, workers) => {
    const server = await boot(db.file, workers, { extra: ['--sigterm=1'] })
    await startOf(server, 'sg', ['s1', 's2'])
    await waitTurn(server, 'sg')
    await server.call('move', { matchId: 'sg' })
    const before = inspectDb(db.file)
    server.child.kill('SIGTERM')
    const exit = await server.waitExit(15_000)
    const handlerRan = server.unsolicited.some((message) => message.sigterm === true)
    const after = inspectDb(db.file)
    if (process.platform === 'win32') {
      // ОГРАНИЧЕНИЕ: на Windows Node.js не доставя SIGTERM като прихващаем сигнал — kill() е безусловно прекратяване (TerminateProcess).
      eq(handlerRan, false, 'on Windows the SIGTERM handler cannot run')
      eq(after.matches['sg']!.snapshot.stoppedAt, null, 'no marker (the forced termination left it to the savedAt recovery)')
      notes.push('SIGTERM: пропуснат като реален тест на Windows (платформено ограничение) — доказано, че обработчикът не се изпълнява; истинският тест е за Linux/VPS (раздел 32.9)')
      const { recovered } = await restart(db.file, workers)
      eq(recovered.report.matches.map((item: Loose) => [item.status, item.anchor]), [['recovered', 'saved-at']])
    } else {
      eq(handlerRan, true, 'the SIGTERM handler ran')
      eq(exit.code, 0)
      ok(after.matches['sg']!.snapshot.stoppedAt !== null, 'the marker was written by the real graceful shutdown')
      eq(after.matches['sg']!.revision, before.matches['sg']!.revision)
      const { recovered } = await restart(db.file, workers)
      eq(recovered.report.matches.map((item: Loose) => item.anchor), ['stopped-at'])
    }
  })
})

// ── [13] Няма „задържан“ мач ────────────────────────────────────────────────

await check('[13] няма „задържан“ мач, който чака администратор: по-нова версия → автоматично повторение и самовъзстановяване; всички изходи са автоматични', async () => {
  await scenario(async (db, workers) => {
    const first = await boot(db.file, workers)
    await startOf(first, 'w-newer', ['w1', 'w2'])
    await startOf(first, 'w-ok', ['o1', 'o2'])
    await waitTurn(first, 'w-newer')
    first.kill()
    await first.waitExit()
    const raw = new DatabaseSync(db.file)
    // истински запис от по-нова версия (Етап 4Ж, D3): текстът е версия 2 със съвпадаща сума; колоната е 2
    const newerOriginal = (raw.prepare('SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = ?').get('w-newer') as { snapshot_json: string }).snapshot_json
    const newerText = newerOriginal.replace('"version":1', '"version":2')
    const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
    raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, format_version = 2 WHERE match_id = ?').run(newerText, sha(newerText), 'w-newer')
    raw.close()
    const second = await boot(db.file, workers, { admission: 'closed' })
    const recovered = await second.call('recover', { timeoutMs: 20_000 })
    eq(recovered.readiness, 'ready', 'a match this version cannot read does not block the module')
    eq(recovered.report.matches.map((item: Loose) => [item.matchId, item.status, item.reason]), [['w-newer', 'waiting', 'newer-version'], ['w-ok', 'recovered', null]])
    for (const item of recovered.report.matches) ok(ALLOWED_STATUSES.has(item.status))
    ok(!JSON.stringify(recovered).includes('"held"'), 'the report has no held state')
    eq(inspectDb(db.file).matches['w-newer']!.status, 'in-progress', 'not cancelled')
    // Данните стават четими: следващото автоматично фоново повторение (1 s) го възстановява — без администратор и без рестарт.
    const fix = new DatabaseSync(db.file)
    fix.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, format_version = 1 WHERE match_id = ?').run(newerOriginal, sha(newerOriginal), 'w-newer')
    fix.close()
    let report: Loose = null
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await sleepMs(250)
      report = await second.call('recoveryReport')
      if (report.report.matches.every((item: Loose) => item.status === 'recovered')) break
    }
    eq(report.report.matches.map((item: Loose) => item.status), ['recovered', 'recovered'], 'recovered by an automatic retry')
  })
})

// ── [14] Изолация и документация ────────────────────────────────────────────

await check('[14] изолация: само изолирана база във временна папка; продукционният код е непроменен от тестовия инструментариум; документацията описва Етап 4Е', () => {
  const worker = readFileSync(resolve(__dirname, 'dominoCrashWorker.ts'), 'utf8')
  ok(/createIsolatedDominoTestDb|--db=/.test(worker) && !/process\.env|\.env\b|DATABASE_URL|pikabg|belot\.sqlite/.test(worker), 'the worker takes the database from the argument and never from the environment')
  const harness = readFileSync(resolve(__dirname, 'dominoCrashHarness.ts'), 'utf8')
  ok(!/process\.env/.test(harness))
  const src = resolve(__dirname, '../src')
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]))
  for (const file of walk(src)) {
    if (!file.endsWith('.ts')) continue
    ok(!/dominoCrashWorker|dominoCrashHarness/.test(readFileSync(file, 'utf8')), `${file}: production code does not know the crash tooling`)
  }
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-crash-stage4e'], 'tsx scripts/checkDominoCrashStage4E.ts')
  eq(packageJson.scripts['bench:domino-reliability'], 'tsx scripts/benchDominoReliability.ts')
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns) (proven in check:domino-cancel-notice-stage9a [9])')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    '## 32. Етап 4Е', 'check:domino-crash-stage4e', 'bench:domino-reliability', 'отделни процеси', 'SIGKILL', 'преди COMMIT', 'след COMMIT', 'преди ACK', 'преди промяната на RAM',
    'infrastructure-pause', 'stoppedAt', 'реален SQLite lock', 'не е срив на ОС', 'токов удар', 'ограничение', 'SIGTERM', 'Windows', 'ledger', 'fsync', 'p99', 'VPS',
    'без отделно разрешение', 'не е окончателен капацитет', 'мек бюджет', '50 ms', 'без held', 'процедура',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
})

// ── Резултат ────────────────────────────────────────────────────────────────

for (const line of notes) console.log(`        ${line}`)
const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino crash Stage 4E (check:domino-crash-stage4e): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1

/**
 * checkDominoRecoveryStage4G — Етап 4Г на Домино: възстановяване при старт от трайното хранилище (SQLite store от 4Б върху ИЗОЛИРАНА тестова база).
 *
 *   [1]  Възстановяване на всяка ревизия на мач (образ на базата след всеки преход): състояние, време, един таймер, без събития
 *   [2]  Изтекъл и неизтекъл срок; контролирано спиране (stoppedAt) срещу срив (savedAt)
 *   [3]  Управление от бот, семе на бота и отложено връщане: същото продължение като при мач без прекъсване
 *   [4]  Часовник, върнат назад: оставащото време се запазва
 *   [5]  Повреден snapshot → автоматично анулиране; по-нова версия → задържане; един повреден сред множество здрави
 *   [5б] Неясен COMMIT на автоматичното анулиране: записан/незаписан — едно анулиране, един outbox, едно връщане
 *   [6]  Приключили мачове с непредаден резултат: не се стартират; резултат, outbox и „непоказани“ се запазват
 *   [7]  Startup barrier и състояния на готовност: нови мачове и команди към невъзстановени мачове
 *   [8]  Временна недостъпност: повторения с backoff, без анулиране; липсващ срещу недостъпен мач; повредена база
 *   [9]  Неясен COMMIT при възстановяване; повторен рестарт — компенсацията не се прилага два пъти
 *   [10] Срив между успешен COMMIT и infrastructure-pause (и след него) — без загубено и без двойно компенсирано време
 *   [11] Ограничена обработка: мек бюджет на цикъл, справедливост, един таймер на мач
 *   [12] API на runtime: restoreMatch, admission, trustedNow
 *   [13] Реални таймери на Node.js: продукционни входове, event loop при много мачове
 *   [14] Изолация и документация
 *
 * Пускане: npm run check:domino-recovery-stage4g (от папка server). Всяка проверка ползва собствена временна база.
 */
import { strict as assert } from 'node:assert'
import { copyFileSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  chooseDominoFallbackBotDecision,
  computeDominoTurnOptions,
  getDominoPlayerStatus,
  type DominoMatchState,
  type DominoRoundView,
} from '../src/games/domino/engine/index.js'
import { shiftDominoMatchTime } from '../src/games/domino/persistence/index.js'
import { createDominoRuntime } from '../src/games/domino/runtime/dominoRuntime.js'
import { createDominoRuntimeWithDependencies, type DominoRuntime, type DominoRuntimeLimits, type DominoRuntimeNotification } from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { computeDominoSnapshotSha256, createDominoMatchStore, createDominoMatchStoreForDatabase, type DominoMatchStore } from '../src/games/domino/store/dominoMatchStore.js'
import { DOMINO_STORE_RETRY_DELAYS_MS, DOMINO_STORE_SCHEMA_SQL } from '../src/games/domino/store/index.js'
import { createDominoRecovery, createDominoRecoveryWithDependencies, dominoRecoveryRetryDelayMs, DominoRecoveryError } from '../src/games/domino/recovery/dominoRecovery.js'
import type { DominoReadiness, DominoRecovery, DominoRecoveryOptions, DominoRecoveryReport } from '../src/games/domino/recovery/dominoRecoveryTypes.js'
import { createIsolatedDominoTestDb, type DominoTestDb } from './dominoTestDb.js'
import { E_BUSY, E_CORRUPT, E_IOERR_FSYNC, E_IOERR_WRITE, FaultDb, SNAPSHOT_SELECT, isSql, sqliteError } from './dominoTestFaultDb.js'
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

type ProcOptions = { seed?: number; admission?: 'open' | 'closed'; cost?: number; limits?: Partial<DominoRuntimeLimits> }

type Proc = {
  file: string
  raw: DatabaseSync
  fault: FaultDb
  store: DominoMatchStore
  /** Същият store, но с изкуствена цена на работата (за бюджета на цикъл): подава се на runtime и на възстановяването. */
  costed: Record<string, unknown>
  clock: FakeClock
  scheduler: FakeScheduler
  runtime: DominoRuntime
  notes: DominoRuntimeNotification[]
  work: { value: number; cost: number }
  recovery: DominoRecovery | null
  /** Брой извиквания на всеки метод на store-а през runtime/възстановяването. */
  calls: Record<string, number>
  close(): void
}

let storeTick = 1_800_000_000_000
const COSTED = ['createMatch', 'saveTransition', 'resolveUnconfirmed', 'loadMatch', 'getTableRecord', 'listParticipants', 'cancelMatch', 'listActiveMatchIds', 'listActiveCommitments'] as const

function openProc(file: string, clock: FakeClock, options: ProcOptions = {}): Proc {
  const raw = new DatabaseSync(file, { enableForeignKeyConstraints: true })
  const fault = new FaultDb(new DatabaseSync(file, { enableForeignKeyConstraints: true }))
  const store = createDominoMatchStoreForDatabase(fault, { now: () => (storeTick += 1), failStop: (error) => { throw error } })
  const scheduler = new FakeScheduler(clock)
  const work = { value: 0, cost: options.cost ?? 0 }
  const costed: Record<string, unknown> = { ...store }
  const calls: Record<string, number> = {}
  for (const name of COSTED) {
    const method = (store as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!
    costed[name] = (...args: unknown[]): unknown => {
      calls[name] = (calls[name] ?? 0) + 1
      const result = method(...args)
      work.value += work.cost
      return result
    }
  }
  const notes: DominoRuntimeNotification[] = []
  const seed = options.seed ?? 1
  const runtime = createDominoRuntimeWithDependencies(
    { clock, scheduler, random: seeded(seed), seedSource: seeded(seed + 1), seatRandom: seeded(seed + 2), workClock: () => work.value },
    { onNotification: (note) => { notes.push(note) }, persistence: costed as never, ...(options.admission === undefined ? {} : { admission: options.admission }), ...(options.limits === undefined ? {} : { limits: options.limits }) },
  )
  let closed = false
  return {
    file, raw, fault, store, costed, clock, scheduler, runtime, notes, work, recovery: null, calls,
    close() {
      if (closed) return
      closed = true
      try { runtime.stop() } catch { /* спрян */ }
      try { store.close() } catch { /* затворен */ }
      try { if (raw.isOpen) raw.close() } catch { /* затворена */ }
    },
  }
}

/** Възстановяването върху „процеса“: бариерата е затворена от самото възстановяване. */
function attachRecovery(proc: Proc, options: DominoRecoveryOptions = {}): DominoRecovery {
  proc.recovery = createDominoRecoveryWithDependencies({ store: proc.costed as never, runtime: proc.runtime, scheduler: proc.scheduler, workClock: () => proc.work.value }, options)
  return proc.recovery
}

/** Движи цикли (immediate + кратки стъпки на времето), докато готовността не излезе от `recovering` (или до лимита). */
function runRecovery(proc: Proc, stepMs = 100, limit = 2000): DominoReadiness {
  for (let step = 0; step < limit; step += 1) {
    const readiness = proc.recovery!.getReadiness()
    if (readiness !== 'recovering' && readiness !== 'initialization') return readiness
    proc.scheduler.runImmediates()
    if (proc.recovery!.getReadiness() !== 'recovering') break
    proc.scheduler.advanceBy(stepMs)
  }
  return proc.recovery!.getReadiness()
}

function recoverFile(file: string, clockAt: number, options: ProcOptions & { recovery?: DominoRecoveryOptions } = {}): Proc {
  const proc = openProc(file, new FakeClock(clockAt), { admission: 'closed', ...options })
  attachRecovery(proc, options.recovery ?? {})
  proc.recovery!.start()
  runRecovery(proc)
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

/** Политика на тестовите играчи: всеки `idleEvery`-ти ход човекът мълчи (изтичане → бот); бот-управляван играч иска връщане на всеки `resumeEvery`-ти ход. */
type Policy = { idleEvery: number; resumeEvery: number; lateResume?: boolean; leaveAfter?: { revision: number; player: string } }
const POLICY: Policy = { idleEvery: 4, resumeEvery: 3, lateResume: true }
/** Често изтичане и всяка бот-управлявана смяна иска връщане: много състояния с бот и с отложено връщане. */
const POLICY_DEFERRED: Policy = { idleEvery: 3, resumeEvery: 1, lateResume: true }

function stepMatch(proc: Proc, id: string, policy: Policy): 'moved' | 'advanced' | 'finished' {
  const state = stateOf(proc, id)
  if (state.phase === 'finished') return 'finished'
  const timing = state.timing
  if (policy.leaveAfter !== undefined && infoOf(proc, id).revision >= policy.leaveAfter.revision && getDominoPlayerStatus(state.statuses, policy.leaveAfter.player) === 'active') {
    const left = proc.runtime.submitClientCommand(id, policy.leaveAfter.player, { type: 'leave', matchId: id, playerId: policy.leaveAfter.player })
    if (left.status === 'accepted') return 'moved'
  }
  if (timing?.kind === 'turn') {
    const current = state.round.currentPlayerId!
    if (state.control[current] === 'human' && timing.turnSeq % policy.idleEvery !== policy.idleEvery - 1) {
      if (submitHuman(proc, id).status === 'accepted') return 'moved'
    }
    // Отложено връщане (само при закъснял runtime — след човешкия срок, преди действието на бота): бот-управляваният играч на ход иска управлението.
    if (policy.resumeEvery > 0 && timing.resumeRequestedAt === null && timing.turnSeq % policy.resumeEvery === 0 && state.control[current] === 'bot' && getDominoPlayerStatus(state.statuses, current) === 'active') {
      if (policy.lateResume === true) proc.clock.value = Math.max(proc.clock.value, timing.deadlineAt) // runtime е закъснял: човешкият срок е минал, ботът още не е действал
      const resumed = proc.runtime.submitClientCommand(id, current, { type: 'resume', matchId: id, playerId: current, controlEpoch: state.controlEpoch[current] })
      if (resumed.status === 'accepted') return 'moved'
    }
  }
  const dueAt = infoOf(proc, id).timer?.dueAt ?? proc.clock.value + 250
  proc.scheduler.advanceTo(Math.max(proc.clock.value, dueAt))
  proc.scheduler.runImmediates()
  return 'advanced'
}

/** Играе мача по политиката; след всяка нова ревизия вика `onRevision` (образ на базата, запис на състоянието). */
function playMatch(proc: Proc, id: string, policy: Policy, maxSteps: number, onRevision?: (revision: number, state: DominoMatchState) => void, stopAt?: (state: DominoMatchState) => boolean): void {
  let last = infoOf(proc, id).revision
  for (let step = 0; step < maxSteps; step += 1) {
    const outcome = stepMatch(proc, id, policy)
    const revision = infoOf(proc, id).revision
    if (revision !== last) {
      last = revision
      onRevision?.(revision, stateOf(proc, id))
    }
    if (outcome === 'finished') return
    if (stopAt !== undefined && stopAt(stateOf(proc, id))) return
  }
}

type Image = { revision: number; file: string; at: number; state: DominoMatchState }
let imageSequence = 0

/** Консистентно копие на базата (образ на „срива“) след прехода: VACUUM INTO през независима връзка. */
function takeImage(proc: Proc, dir: string, id: string): Image {
  imageSequence += 1
  const file = join(dir, `image-${imageSequence}.sqlite`)
  proc.raw.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`)
  return { revision: infoOf(proc, id).revision, file, at: proc.clock.value, state: stateOf(proc, id) }
}

function remainingOf(state: DominoMatchState, base: number): number | null {
  const timing = state.timing as Loose
  if (timing === null) return null
  return (timing.kind === 'turn' ? timing.deadlineAt : timing.endsAt) - base
}

const kinds = (proc: Proc): string[] => proc.notes.map((note) => note.kind)
const withDb = async (fn: (db: DominoTestDb, dir: string) => void | Promise<void>): Promise<void> => {
  const db = createIsolatedDominoTestDb()
  try {
    await fn(db, db.dir)
  } finally {
    try { db.dispose() } catch { /* дръжка, останала отворена от неуспешна проверка: не маскира първата грешка */ }
  }
}

let copySequence = 0
/** Свежо копие на образа: всяко възстановяване пише в базата си, затова образът никога не се използва директно повече от веднъж. */
function freshCopy(image: Image): string {
  copySequence += 1
  const file = `${image.file}.run-${copySequence}.sqlite`
  copyFileSync(image.file, file)
  return file
}

/**
 * Прочита образа ПРЕДИ възстановяването (за очакваното състояние), после го възстановява след `downtimeMs` от котвата (stoppedAt, иначе savedAt).
 * `source` — вече подготвено копие (напр. с маркер за спиране); иначе се прави свежо копие.
 */
function recoverImage(image: Image, id: string, downtimeMs: number, options: ProcOptions & { recovery?: DominoRecoveryOptions } = {}, source?: string): { proc: Proc; loaded: Loose; recoveryAt: number; file: string } {
  const file = source ?? freshCopy(image)
  const peek = new DatabaseSync(file, { enableForeignKeyConstraints: true })
  const peekStore = createDominoMatchStoreForDatabase(new FaultDb(peek), { now: () => (storeTick += 1), failStop: (error) => { throw error } })
  const loaded = peekStore.loadMatch(id) as Loose
  peekStore.close()
  const recoveryAt = (loaded.snapshot.stoppedAt ?? loaded.snapshot.savedAt) + downtimeMs
  const proc = recoverFile(file, recoveryAt, options)
  return { proc, loaded, recoveryAt, file }
}

/** Проверките на ЕДНО възстановяване: състояние, време, ревизия, един таймер, без нови събития, изглед с resync. */
function verifyRecovered(proc: Proc, id: string, loaded: Loose, recoveryAt: number): void {
  const report = proc.recovery!.getReport()
  eq(report.readiness, 'ready')
  eq(report.matches.map((item) => [item.matchId, item.status]), [[id, 'recovered']])
  const anchorAt = loaded.snapshot.stoppedAt ?? loaded.snapshot.savedAt
  const expected = shiftDominoMatchTime(loaded.snapshot.state, recoveryAt - anchorAt)
  eq(canon(stateOf(proc, id)), canon(expected), 'the restored state is exactly the stored one with the game times shifted')
  eq(infoOf(proc, id).revision, loaded.revision + 1, 'revision + 1')
  eq(infoOf(proc, id).lifecycle, 'active')
  const stored = proc.store.loadMatch(id) as Loose
  eq(stored.status, 'loaded')
  eq(stored.revision, loaded.revision + 1, 'the shifted state is durable with revision + 1')
  eq([stored.snapshot.savedAt, stored.snapshot.stoppedAt], [recoveryAt, null], 'savedAt = the recovery time; the stop marker is cleared')
  eq(canon(stored.snapshot.state), canon(stateOf(proc, id)), 'memory = durable')
  eq(remainingOf(stateOf(proc, id), recoveryAt), remainingOf(loaded.snapshot.state, anchorAt), 'the remaining time is preserved exactly')
  eq(proc.scheduler.pending().length, 1, 'exactly one game timer for the recovered match')
  eq(kinds(proc), ['match-recovered'], 'nothing else was published')
  const view = proc.runtime.getDelivery(id, proc.runtime.getMatchStateCopy(id)!.playerOrder[0]!)!
  eq([view.revision, view.resync], [loaded.revision + 1, true], 'the first view is a full resync view')
  const stats = proc.runtime.getStats()
  eq([stats.restored, stats.timersArmed], [1, 1])
}

// ── [1] Всяка ревизия ───────────────────────────────────────────────────────

const coverage = { phases: new Set<string>(), timings: new Set<string>(), bot: 0, botAction: 0, resumeRequested: 0, left: 0, pause: 0, deal: 0, human: 0, recovered: 0, continued: 0 }

await check('[1] възстановяване на всяка ревизия на мач (образ след всеки преход): състояние, време, един таймер, нищо повторно изпълнено', async () => {
  for (const [label, players, policy, target, maxSteps, finishAll] of [
    ['2p', PLAYERS2, POLICY, 1000, 140, false],
    ['4p', PLAYERS4, { ...POLICY, leaveAfter: { revision: 12, player: 'dan' } }, 1000, 110, false],
    ['short', PLAYERS4, POLICY, 1, 90, true],
  ] as Array<[string, string[], Policy, number, number, boolean]>) {
    await withDb(async (db, dir) => {
      const clock = new FakeClock(T0)
      const origin = openProc(db.file, clock, { seed: 11 })
      try {
        const id = `all-${label}`
        startMatch(origin, id, players, { targetScore: target })
        const images: Image[] = []
        images.push(takeImage(origin, dir, id))
        playMatch(origin, id, policy, maxSteps, () => { images.push(takeImage(origin, dir, id)) })
        ok(images.length >= (finishAll ? 12 : 25), `enough revisions (${images.length})`)
        eq(stateOf(origin, id).roundNo >= 1, true)
        const continueEvery = finishAll ? 1 : Math.max(1, Math.floor(images.length / 8))
        for (const [index, image] of images.entries()) {
          if (image.state.phase === 'finished') continue
          const { proc, loaded, recoveryAt } = recoverImage(image, id, 5000 + (index % 7) * 1111)
          try {
            verifyRecovered(proc, id, loaded, recoveryAt)
            const state = stateOf(proc, id)
            coverage.phases.add(state.phase)
            coverage.timings.add(String((state.timing as Loose)?.kind))
            coverage.recovered += 1
            if (Object.values(state.control).includes('bot')) coverage.bot += 1
            if ((state.timing as Loose)?.botActionAt != null) coverage.botAction += 1
            if ((state.timing as Loose)?.resumeRequestedAt != null) coverage.resumeRequested += 1
            if (state.timing?.kind === 'pause') coverage.pause += 1
            if (state.timing?.kind === 'deal') coverage.deal += 1
            if (state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') coverage.human += 1
            if (Object.values(state.statuses).some((status) => status !== 'active')) coverage.left += 1
            // Част от възстановените мачове се доиграват до края: точно един краен резултат и един outbox.
            if (index % continueEvery === 0) {
              playMatch(proc, id, policy, finishAll ? 400 : 60, undefined, (s) => s.phase === 'finished')
              eq(infoOf(proc, id).revision, (proc.store.loadMatch(id) as Loose).revision, 'memory = durable after the continuation')
              if (finishAll) eq(stateOf(proc, id).phase, 'finished', 'a recovered short match is played to the end')
              if (stateOf(proc, id).phase === 'finished') {
                eq(proc.notes.filter((note) => note.kind === 'match-finished').length, 1, 'match-finished exactly once')
                eq(rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = ?', id), 1)
                eq(rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = ?', id), 1)
                eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_id = ? AND match_status = 'finished'", id), 1)
                coverage.continued += 1
              }
            }
          } finally {
            proc.close()
          }
        }
      } finally {
        origin.close()
      }
    })
  }
  const shown = JSON.stringify({ ...coverage, phases: [...coverage.phases], timings: [...coverage.timings] })
  ok(coverage.phases.has('round-active') && coverage.phases.has('round-pause'), `phases ${shown}`)
  ok(coverage.deal > 0 && coverage.human > 0 && coverage.pause > 0 && coverage.bot > 0 && coverage.botAction > 0 && coverage.resumeRequested > 0 && coverage.left > 0 && coverage.continued > 0, `coverage ${shown}`)
  console.log(`        покритие: ${shown}`)
})

// ── [2] Срок и спиране ──────────────────────────────────────────────────────

await check('[2] изтекъл и неизтекъл срок; контролирано спиране (stoppedAt) срещу срив (savedAt)', async () => {
  await withDb(async (db, dir) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 5 })
    try {
      const id = 'deadline'
      startMatch(origin, id)
      origin.scheduler.advanceTo(T0 + 1000)
      origin.scheduler.runImmediates()
      const turn = stateOf(origin, id)
      ok(turn.timing?.kind === 'turn')
      const deadline = (turn.timing as Loose).deadlineAt as number
      const image = takeImage(origin, dir, id)
      eq(image.at, T0 + 1000)
      // Срив (savedAt): оставащото към последния запис се запазва, независимо колко е продължил престоят.
      for (const downtime of [0, 1, 2500, 60_000, 3_600_000]) {
        const { proc, loaded, recoveryAt } = recoverImage(image, id, downtime)
        try {
          verifyRecovered(proc, id, loaded, recoveryAt)
          eq(loaded.snapshot.stoppedAt, null)
          const report = proc.recovery!.getReport().matches[0]!
          eq([report.anchor, report.downtimeMs, report.shiftMs, report.clockRegressionMs], ['saved-at', downtime, downtime, 0])
          // Срокът НЕ е изтекъл: ходът на човека още е възможен точно в оставащото време, без да се прилага таймаут.
          eq(((stateOf(proc, id).timing as Loose).deadlineAt as number) - recoveryAt, deadline - image.at)
          proc.scheduler.advanceBy(deadline - image.at - 1)
          eq(stateOf(proc, id).control[turn.round.currentPlayerId!], 'human', 'no takeover before the preserved remaining time ends')
          eq(proc.notes.filter((note) => note.kind === 'match-updated').length, 0)
        } finally {
          proc.close()
        }
      }
      // Контролирано спиране: котвата е stoppedAt; изразходваното до спирането остава изразходвано.
      const stopAt = image.at + 9000
      const stopFile = freshCopy(image)
      const stopper = openProc(stopFile, new FakeClock(stopAt))
      const marked = stopper.store.markStopped([{ matchId: id, expectedRevision: image.revision }], stopAt) as Loose
      eq(marked.entries[0].status, 'marked')
      stopper.close()
      const stopped = recoverImage(image, id, 20_000, {}, stopFile)
      try {
        eq(stopped.loaded.snapshot.stoppedAt, stopAt)
        const report = stopped.proc.recovery!.getReport().matches[0]!
        eq([report.anchor, report.downtimeMs], ['stopped-at', stopped.recoveryAt - stopAt])
        eq(remainingOf(stateOf(stopped.proc, id), stopped.recoveryAt), deadline - stopAt, 'the time before the stop is spent; the remaining time is preserved from the stop')
        eq((stopped.proc.store.loadMatch(id) as Loose).snapshot.stoppedAt, null)
      } finally {
        stopped.proc.close()
      }
      // Срокът е изтекъл ПРЕДИ спирането: след възстановяването е просрочен и действието се изпълнява веднага — точно веднъж.
      const lateImage = takeImage(origin, dir, id)
      const lateStop = deadline + 4000
      const lateFile = freshCopy(lateImage)
      const late = openProc(lateFile, new FakeClock(lateStop))
      eq((late.store.markStopped([{ matchId: id, expectedRevision: lateImage.revision }], lateStop) as Loose).entries[0].status, 'marked')
      late.close()
      const expired = recoverImage(lateImage, id, 30_000, {}, lateFile)
      try {
        eq(remainingOf(stateOf(expired.proc, id), expired.recoveryAt), deadline - lateStop, 'the expired deadline stays expired by the same amount')
        eq(expired.proc.scheduler.pending().length, 1, 'one timer, due at once')
        const before = infoOf(expired.proc, id).revision
        expired.proc.scheduler.advanceBy(1)
        expired.proc.scheduler.runImmediates()
        eq(expired.proc.notes.filter((note) => note.kind === 'match-updated' && (note as Loose).action === 'turn-timeout').length, 1, 'the overdue timeout is executed exactly once')
        eq(infoOf(expired.proc, id).revision, before + 1)
        eq(stateOf(expired.proc, id).control[turn.round.currentPlayerId!], 'bot')
        expired.proc.scheduler.advanceBy(600_000)
        eq(expired.proc.notes.filter((note) => note.kind === 'match-updated' && (note as Loose).action === 'turn-timeout').length >= 1, true)
      } finally {
        expired.proc.close()
      }
    } finally {
      origin.close()
    }
  })
})

// ── [3] Бот, семе и отложено връщане ────────────────────────────────────────

await check('[3] управление от бот, семе на бота и отложено връщане: същото продължение като при мач без прекъсване', async () => {
  let compared = 0
  let botSteps = 0
  let resumeSteps = 0
  await withDb(async (db, dir) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 21 })
    try {
      const id = 'det'
      startMatch(origin, id, PLAYERS4, { targetScore: 1000 })
      const states: DominoMatchState[] = [stateOf(origin, id)]
      const images: Image[] = [takeImage(origin, dir, id)]
      const times: number[] = [origin.clock.value]
      const revisions: number[] = [infoOf(origin, id).revision]
      playMatch(origin, id, POLICY_DEFERRED, 320, (revision, state) => {
        states.push(state)
        images.push(takeImage(origin, dir, id))
        times.push(origin.clock.value)
        revisions.push(revision)
      }, (state) => state.phase === 'finished' || state.roundNo > 3)
      ok(images.length > 40, `revisions of the first rounds ${images.length}`)
      for (const [index, image] of images.entries()) {
        const state = states[index]!
        if (state.phase === 'finished' || index + 6 >= states.length) continue
        const downtime = 7777
        const { proc, loaded, recoveryAt } = recoverImage(image, id, downtime)
        try {
          verifyRecovered(proc, id, loaded, recoveryAt)
          const delta = recoveryAt - image.at
          if (Object.values(state.control).includes('bot')) botSteps += 1
          if ((state.timing as Loose)?.resumeRequestedAt != null) resumeSteps += 1
          // Продължението: същата политика → същите състояния (с изместени времена), включително решенията на бота (семето е в състоянието).
          for (let next = index + 1; next <= Math.min(index + 5, states.length - 1); next += 1) {
            if (states[next]!.roundNo !== state.roundNo) break
            const before = infoOf(proc, id).revision
            let guard = 0
            while (infoOf(proc, id).revision === before && guard < 12) { stepMatch(proc, id, POLICY_DEFERRED); guard += 1 }
            eq(canon(shiftDominoMatchTime(stateOf(proc, id), -delta)), canon(states[next]), `the continuation after revision ${revisions[index]} step ${next - index} equals the uninterrupted run`)
            compared += 1
          }
        } finally {
          proc.close()
        }
      }
    } finally {
      origin.close()
    }
  })
  ok(compared >= 300, `compared transitions: ${compared}`)
  ok(botSteps >= 20 && resumeSteps >= 3, `bot ${botSteps}, deferred return ${resumeSteps}`)
  console.log(`        сравнени преходи: ${compared}; образи с бот: ${botSteps}; с отложено връщане: ${resumeSteps}`)
})

// ── [4] Часовник назад ──────────────────────────────────────────────────────

await check('[4] часовник, върнат назад: оставащото време се запазва точно; играта продължава от момента на спирането', async () => {
  await withDb(async (db, dir) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 3 })
    try {
      const id = 'back'
      startMatch(origin, id)
      origin.scheduler.advanceTo(T0 + 1000)
      origin.scheduler.runImmediates()
      const image = takeImage(origin, dir, id)
      for (const back of [1, 4000, 600_000]) {
        const { proc, loaded, recoveryAt } = recoverImage(image, id, -back)
        try {
          verifyRecovered(proc, id, loaded, recoveryAt)
          const report = proc.recovery!.getReport().matches[0]!
          eq([report.downtimeMs, report.shiftMs, report.clockRegressionMs], [0, -back, back])
          ok(stateOf(proc, id).updatedAt <= recoveryAt, 'the restored state is not in the future')
          // Играта продължава точно като след обичайно спиране: човекът има оставащото време.
          const remaining = remainingOf(stateOf(proc, id), recoveryAt)!
          proc.scheduler.advanceBy(remaining - 1)
          eq(stateOf(proc, id).control[stateOf(proc, id).round.currentPlayerId!], 'human')
          proc.scheduler.advanceBy(2)
          proc.scheduler.runImmediates()
          eq(proc.notes.filter((note) => note.kind === 'match-updated' && (note as Loose).action === 'turn-timeout').length, 1)
        } finally {
          proc.close()
        }
      }
      // Повторен рестарт с върнат назад часовник: никакво натрупване.
      const first = recoverImage(image, id, -3000)
      first.proc.close()
      const next = new FakeClock(first.recoveryAt + 500)
      const second = openProc(first.file, next, { admission: 'closed' })
      attachRecovery(second).start()
      runRecovery(second)
      try {
        eq(remainingOf(stateOf(second, id), next.value), remainingOf(image.state, image.at))
      } finally {
        second.close()
      }
    } finally {
      origin.close()
    }
  })
})

// ── [5] Повреден, по-нов и много здрави ─────────────────────────────────────

await check('[5] повреден snapshot → автоматично анулиране (outbox, без победител); по-нова версия → задържане; един повреден сред множество здрави', async () => {
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 8 })
    const healthy: string[] = []
    try {
      for (let index = 0; index < 12; index += 1) {
        const id = `ok-${String(index).padStart(2, '0')}`
        healthy.push(id)
        startMatch(origin, id, [`h${index}a`, `h${index}b`])
        origin.scheduler.advanceTo(origin.clock.value + 1000 + index * 700)
        origin.scheduler.runImmediates()
        if (index % 3 === 0) submitHuman(origin, id)
      }
      for (const id of ['bad-sum', 'bad-state', 'newer']) startMatch(origin, id, [`${id}-a`, `${id}-b`])
      startMatch(origin, 'effects', ['eff-a', 'eff-b'])
      origin.scheduler.advanceTo(origin.clock.value + 1500)
      origin.scheduler.runImmediates()
      const images = Object.fromEntries(healthy.map((id) => [id, origin.store.loadMatch(id) as Loose]))
      // Подправяне на редове (независима връзка): грешна контролна сума; валидна сума, но невалидно състояние; по-нова версия на формата.
      const sumRow = origin.raw.prepare('SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = ?').get('bad-sum') as { snapshot_json: string }
      origin.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run(sumRow.snapshot_json.replace('"revision":', '"revision" :'), 'bad-sum')
      const nonsense = '{"format":"domino-match","version":1,"revision":1,"savedAt":1,"stoppedAt":null,"state":{"matchId":"bad-state"}}'
      origin.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ? WHERE match_id = ?').run(nonsense, computeDominoSnapshotSha256(nonsense), 'bad-state')
      { // истински запис от по-нова версия (Етап 4Ж, D3: само колоната извън контролната сума вече не е доказателство)
        const newerRow = origin.raw.prepare('SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = ?').get('newer') as { snapshot_json: string }
        const newerText = newerRow.snapshot_json.replace('"version":1', '"version":2')
        origin.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, format_version = 2 WHERE match_id = ?').run(newerText, computeDominoSnapshotSha256(newerText), 'newer')
      }
      origin.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run('{"corrupted":true}', 'effects')
      const outboxBefore = rowCount(origin.raw, 'SELECT COUNT(*) AS n FROM domino_outbox')
      // Модел на икономиката (Етап 6): удържаните входове са в същата база; в мача „effects“ единият участник реално НЕ е платил.
      origin.raw.exec('CREATE TABLE test_ledger (match_id TEXT NOT NULL, profile_id TEXT NOT NULL, entry_type TEXT NOT NULL, amount INTEGER NOT NULL, UNIQUE (match_id, profile_id, entry_type));')
      for (const [matchId, profile] of [['bad-sum', 'bad-sum-a'], ['bad-sum', 'bad-sum-b'], ['bad-state', 'bad-state-a'], ['bad-state', 'bad-state-b'], ['effects', 'eff-a'], ['newer', 'newer-a'], ['newer', 'newer-b']] as const) {
        origin.raw.prepare("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'entry_debit', 500)").run(matchId, profile)
      }
      origin.close()

      const refunds: string[] = []
      const proc = openProc(db.file, new FakeClock(clock.value + 40_000), { admission: 'closed' })
      attachRecovery(proc, {
        effectsForCancel: ({ matchId }) => [(transaction) => {
          // Връщане на РЕАЛНО удържаните входове — в САМАТА транзакция на анулирането (идемпотентно по UNIQUE).
          for (const debit of transaction.all("SELECT profile_id, amount FROM test_ledger WHERE match_id = ? AND entry_type = 'entry_debit'", matchId)) {
            transaction.run("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'entry_refund', ?)", matchId, String(debit.profile_id), Number(debit.amount))
          }
          refunds.push(matchId)
        }],
      }).start()
      eq(runRecovery(proc), 'ready')
      const report = proc.recovery!.getReport()
      const byId = Object.fromEntries(report.matches.map((item) => [item.matchId, item]))
      eq(report.recovered, 12, 'all healthy matches were recovered')
      eq([byId['bad-sum']!.status, byId['bad-state']!.status, byId['effects']!.status], ['cancelled', 'cancelled', 'cancelled'])
      eq([byId['newer']!.status, byId['newer']!.reason], ['waiting', 'newer-version'])
      eq(report.cancelled, 3)
      eq(report.waiting, 1)
      // Анулираните: статус, outbox, участниците са свободни, без победител/резултат/ефект от край на мач.
      for (const id of ['bad-sum', 'bad-state', 'effects']) {
        const row = proc.raw.prepare('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?').get(id) as Loose
        eq(row.match_status, 'cancelled')
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = ? AND event_type = 'match-cancelled' AND idempotency_key = ?", id, `domino:match-cancelled:${id}`), 1, `${id}: match-cancelled in the outbox`)
        eq(rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = ?', id), 0, 'no winner and no result')
        eq(rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ? AND commitment = 1', id), 0, 'the participants are released')
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = ? AND event_type = 'match-finished'", id), 0)
        eq(proc.runtime.getMatchInfo(id), null, 'a cancelled match is not in the runtime')
      }
      eq(rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_outbox') - outboxBefore, 3, 'exactly three match-cancelled events')
      eq([...refunds].sort(), ['bad-state', 'bad-sum', 'effects'], 'the refund effect ran once per cancelled match, inside the cancellation')
      eq(canon(proc.raw.prepare("SELECT match_id, profile_id, amount FROM test_ledger WHERE entry_type = 'entry_refund' ORDER BY match_id, profile_id").all()), canon([
        { match_id: 'bad-state', profile_id: 'bad-state-a', amount: 500 }, { match_id: 'bad-state', profile_id: 'bad-state-b', amount: 500 },
        { match_id: 'bad-sum', profile_id: 'bad-sum-a', amount: 500 }, { match_id: 'bad-sum', profile_id: 'bad-sum-b', amount: 500 },
        { match_id: 'effects', profile_id: 'eff-a', amount: 500 },
      ]), 'only the really withheld entry fees are refunded; the unpaid one and the waiting match get nothing')
      // По-новата версия: не се пипа, не е анулирана; участието остава (защита срещу участие в друга игра).
      eq((proc.raw.prepare('SELECT match_status, format_version, revision FROM domino_match_snapshots WHERE match_id = ?').get('newer') as Loose).match_status, 'in-progress')
      eq(rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ? AND commitment = 1', 'newer'), 2)
      eq(proc.runtime.getMatchInfo('newer'), null)
      const blocked = proc.runtime.startMatch({ matchId: 'again', playerIds: ['newer-a', 'zed'], table: { tableId: 't-again', creatorProfileId: 'zed', entryFee: 0 } })
      eq([blocked.status, (blocked as Loose).reason, (blocked as Loose).profileIds], ['rejected', 'participant-busy', ['newer-a']])
      const freed = proc.runtime.startMatch({ matchId: 'freed', playerIds: ['bad-sum-a', 'zed'], table: { tableId: 't-freed', creatorProfileId: 'zed', entryFee: 0 } })
      eq(freed.status, 'started', 'a participant of a cancelled match can play again')
      // Здравите: точно изместеното състояние.
      for (const id of healthy) {
        const image = images[id]!
        const recoveredState = stateOf(proc, id)
        eq(canon(recoveredState), canon(shiftDominoMatchTime(image.snapshot.state, byId[id]!.shiftMs!)), `${id}: the state is the stored one, shifted`)
        eq(infoOf(proc, id).revision, image.revision + 1)
      }
      eq(proc.scheduler.pending().length, 12 + 1 + 1, 'one game timer per recovered match, the timer of the new match and the background retry of the waiting match')
      const ledgerAfter = canon(proc.raw.prepare('SELECT * FROM test_ledger ORDER BY match_id, profile_id, entry_type').all())
      const outboxAfter = rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_outbox')
      proc.close()
      // Повторен рестарт: анулираните не се пипат (нито ново връщане, нито нов outbox), задържаният остава задържан.
      const again = openProc(db.file, new FakeClock(clock.value + 90_000), { admission: 'closed' })
      attachRecovery(again, { effectsForCancel: () => { throw new Error('must not be asked again') } }).start()
      eq(runRecovery(again), 'ready')
      const second = again.recovery!.getReport()
      eq([second.cancelled, second.waiting, second.recovered], [0, 1, 12 + 1], 'only the waiting match and the live matches are listed; cancelled matches are closed for good')
      eq(canon(again.raw.prepare('SELECT * FROM test_ledger ORDER BY match_id, profile_id, entry_type').all()), ledgerAfter, 'no second refund')
      eq(rowCount(again.raw, 'SELECT COUNT(*) AS n FROM domino_outbox'), outboxAfter)
      again.close()
    } finally {
      origin.close()
    }
  })
})

// ── [5б] Неясен COMMIT на анулирането ───────────────────────────────────────

await check('[5б] неясен COMMIT на автоматичното анулиране: записан → точно едно анулиране и един outbox; незаписан → ново анулиране от състоянието на хранилището', async () => {
  for (const written of [true, false]) {
    await withDb(async (db) => {
      const clock = new FakeClock(T0)
      const origin = openProc(db.file, clock, { seed: 40 })
      try {
        startMatch(origin, 'a-bad', ['bad-1', 'bad-2'])
        startMatch(origin, 'b-ok', ['ok-1', 'ok-2'])
        origin.scheduler.advanceTo(origin.clock.value + 1500)
        const row = origin.raw.prepare('SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = ?').get('a-bad') as { snapshot_json: string }
        origin.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run(row.snapshot_json.replace('"revision":', '"revision" :'), 'a-bad')
        origin.raw.exec('CREATE TABLE test_ledger (match_id TEXT NOT NULL, profile_id TEXT NOT NULL, entry_type TEXT NOT NULL, amount INTEGER NOT NULL, UNIQUE (match_id, profile_id, entry_type));')
        for (const profile of ['bad-1', 'bad-2']) origin.raw.prepare("INSERT INTO test_ledger VALUES ('a-bad', ?, 'entry_debit', 500)").run(profile)
        origin.close()
        const proc = openProc(db.file, new FakeClock(clock.value + 30_000), { admission: 'closed' })
        const commit = proc.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: written ? 'run-then-throw' : 'rollback-then-throw' })
        // Проверката на неясното анулиране е невъзможна известно време (след като COMMIT е бил неясен).
        const read = proc.fault.inject((call) => commit.hits > 0 && call.kind === 'get' && /^SELECT match_status FROM domino_match_snapshots WHERE match_id = \?$/.test(call.sql), sqliteError(E_IOERR_WRITE), { times: 1_000_000 })
        let effectRuns = 0
        attachRecovery(proc, {
          effectsForCancel: ({ matchId }) => [(transaction) => {
            effectRuns += 1
            for (const debit of transaction.all("SELECT profile_id, amount FROM test_ledger WHERE match_id = ? AND entry_type = 'entry_debit'", matchId)) {
              transaction.run("INSERT INTO test_ledger VALUES (?, ?, 'entry_refund', ?)", matchId, String(debit.profile_id), Number(debit.amount))
            }
          }],
        }).start()
        proc.scheduler.runImmediates()
        const early = proc.recovery!.getReport()
        eq(early.matches.find((item) => item.matchId === 'a-bad')!.status, 'recovering', 'the unclear cancellation is not final')
        eq(early.matches.find((item) => item.matchId === 'a-bad')!.reason, 'unclear-cancel')
        eq(early.matches.find((item) => item.matchId === 'b-ok')!.status, 'recovered', 'the healthy match is not blocked by it')
        eq(proc.recovery!.getReadiness(), 'recovering')
        eq(proc.runtime.admission, 'closed')
        read.remaining = 0
        eq(runRecovery(proc), 'ready')
        const report = proc.recovery!.getReport()
        eq(report.matches.find((item) => item.matchId === 'a-bad')!.status, 'cancelled')
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_id = 'a-bad' AND match_status = 'cancelled'"), 1)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = 'a-bad' AND event_type = 'match-cancelled'"), 1, 'exactly one match-cancelled event')
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE entry_type = 'entry_refund'"), 2, 'the withheld fees are refunded exactly once')
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = 'a-bad' AND commitment = 1"), 0)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = 'a-bad'"), 0, 'no winner')
        eq(effectRuns, written ? 1 : 2, written ? 'the effect ran in the committed transaction only' : 'the rolled-back attempt and the repeated cancellation')
        proc.close()
      } finally {
        origin.close()
      }
    })
  }
})

// ── [6] Приключили мачове ───────────────────────────────────────────────────

await check('[6] приключили мачове с непредаден резултат: не се стартират; резултат, outbox и „непоказани“ се запазват', async () => {
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 4 })
    try {
      startMatch(origin, 'done', ['fin-a', 'fin-b'], { targetScore: 1 })
      startMatch(origin, 'live', ['liv-a', 'liv-b'], { targetScore: 1000 })
      origin.scheduler.advanceTo(origin.clock.value + 1000)
      playMatch(origin, 'done', POLICY, 300, undefined, (state) => state.phase === 'finished')
      eq(stateOf(origin, 'done').phase, 'finished')
      eq(rowCount(origin.raw, 'SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = ?', 'done'), 1)
      const snapshotOf = (): string => canon({
        results: origin.raw.prepare('SELECT * FROM domino_match_results ORDER BY match_id').all(),
        outbox: origin.raw.prepare('SELECT * FROM domino_outbox ORDER BY outbox_id').all(),
        players: origin.raw.prepare('SELECT match_id, profile_id, commitment, result_due, result_seen_at_ms FROM domino_match_players WHERE match_id = ? ORDER BY seat').all('done'),
        row: origin.raw.prepare('SELECT revision, match_status, snapshot_sha256 FROM domino_match_snapshots WHERE match_id = ?').get('done'),
      })
      const before = snapshotOf()
      const winner = (origin.store.getMatchResult('done') as Loose).value.winnerProfileId as string
      const unseenBefore = canon(origin.store.findUnseenResults(winner))
      ok((origin.store.findUnseenResults(winner) as Loose).value.length === 1, 'the result is not yet shown')
      const pendingBefore = canon(origin.store.listPendingOutbox(100))
      origin.close()
      const proc = openProc(db.file, new FakeClock(clock.value + 90_000), { admission: 'closed' })
      attachRecovery(proc).start()
      eq(runRecovery(proc), 'ready')
      const report = proc.recovery!.getReport()
      eq(report.matches.map((item) => [item.matchId, item.status]), [['live', 'recovered']], 'only the live match is in the report; the finished one is not even listed')
      eq(proc.runtime.getMatchInfo('done'), null, 'a finished match is not started again')
      eq(proc.runtime.getMatchResult('done'), null)
      eq(kinds(proc), ['match-recovered'], 'no match-finished is published for the old result')
      eq(canon({
        results: proc.raw.prepare('SELECT * FROM domino_match_results ORDER BY match_id').all(),
        outbox: proc.raw.prepare('SELECT * FROM domino_outbox ORDER BY outbox_id').all(),
        players: proc.raw.prepare('SELECT match_id, profile_id, commitment, result_due, result_seen_at_ms FROM domino_match_players WHERE match_id = ? ORDER BY seat').all('done'),
        row: proc.raw.prepare('SELECT revision, match_status, snapshot_sha256 FROM domino_match_snapshots WHERE match_id = ?').get('done'),
      }), before.replace(/"match_id":"done","revision"/, '"match_id":"done","revision"'), 'the final result, the outbox and the unseen-result information are byte-identical')
      eq(canon(proc.store.findUnseenResults(winner)), unseenBefore, 'the unseen result is still offered to the player')
      eq(canon(proc.store.listPendingOutbox(100)), pendingBefore, 'the outbox events are still pending (the future consumer confirms them)')
      eq(((proc.store.markResultSeen('done', winner, proc.clock.value) as Loose).value), 'marked')
      eq(rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_match_results'), 1)
      proc.close()
    } finally {
      origin.close()
    }
  })
})

// ── [7] Startup barrier ─────────────────────────────────────────────────────

await check('[7] startup barrier и състояния на готовност: нови мачове и команди към невъзстановени мачове; изключен и повреден модул', async () => {
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 6 })
    try {
      for (const id of ['b-1', 'b-2', 'b-3']) startMatch(origin, id, [`${id}-a`, `${id}-b`])
      origin.scheduler.advanceTo(origin.clock.value + 1000)
      origin.close()
      // Една мярка на мач (цена 3 ms при бюджет 1 ms): всеки цикъл възстановява точно един мач — моментите между тях са наблюдаеми.
      const proc = openProc(db.file, new FakeClock(clock.value + 20_000), { admission: 'closed', cost: 3 })
      const changes: string[] = []
      attachRecovery(proc, { limits: { maxWorkMsPerTurn: 1 }, onReadinessChange: (readiness) => { changes.push(readiness) } })
      eq(proc.recovery!.getReadiness(), 'initialization')
      eq(proc.runtime.admission, 'closed', 'a runtime created closed stays closed until the recovery opens it')
      eq(proc.runtime.startMatch({ matchId: 'n', playerIds: ['x', 'y'], table: { tableId: 't-n', creatorProfileId: 'x', entryFee: 0 } }), { status: 'rejected', reason: 'module-not-ready' })
      eq(proc.runtime.submitClientCommand('b-1', 'b-1-a', { type: 'leave', matchId: 'b-1', playerId: 'b-1-a' }), { status: 'rejected', reason: 'module-not-ready' }, 'a command before the recovery of the match')
      proc.recovery!.start()
      eq(proc.recovery!.getReadiness(), 'recovering')
      proc.scheduler.runImmediates() // първият цикъл: списъкът + един мач
      eq(proc.recovery!.getReport().recovered, 1)
      eq(proc.recovery!.getReadiness(), 'recovering', 'not ready while matches are still queued')
      eq(proc.runtime.startMatch({ matchId: 'n', playerIds: ['x', 'y'], table: { tableId: 't-n', creatorProfileId: 'x', entryFee: 0 } }), { status: 'rejected', reason: 'module-not-ready' }, 'new matches wait for the barrier')
      eq(proc.runtime.submitClientCommand('b-3', 'b-3-a', { type: 'leave', matchId: 'b-3', playerId: 'b-3-a' }), { status: 'rejected', reason: 'module-not-ready' }, 'a command to a not yet recovered match')
      const restored = proc.recovery!.getReport().matches.find((item) => item.status === 'recovered')!
      const move = (() => { const state = stateOf(proc, restored.matchId); const mover = state.round.currentPlayerId!; const view = proc.runtime.getDelivery(restored.matchId, mover)!.view.round as unknown as DominoRoundView; return { mover, command: commandOfDecision(view, chooseDominoFallbackBotDecision(view), restored.matchId) } })()
      ok(['accepted', 'rejected'].includes(proc.runtime.submitClientCommand(restored.matchId, move.mover, move.command).status), 'a recovered match answers (per match, with no time lost to the barrier)')
      eq(runRecovery(proc), 'ready')
      eq(changes, ['recovering', 'ready'])
      eq(proc.runtime.admission, 'open')
      eq(proc.runtime.startMatch({ matchId: 'n', playerIds: ['x', 'y'], table: { tableId: 't-n', creatorProfileId: 'x', entryFee: 0 } }).status, 'started', 'after ready new matches are accepted')
      eq(proc.recovery!.getReport().recovered, 3)
      proc.close()

      // Изключен модул: бариерата е затворена, нищо не се чете и не се променя.
      const disabled = openProc(db.file, new FakeClock(clock.value + 50_000), { admission: 'open' })
      attachRecovery(disabled, { enabled: false }).start()
      eq(disabled.recovery!.getReadiness(), 'disabled')
      eq(disabled.runtime.admission, 'closed', 'a disabled module closes the barrier')
      eq(disabled.calls, {}, 'nothing was read or written')
      eq(disabled.runtime.startMatch({ matchId: 'n2', playerIds: ['x', 'y'], table: { tableId: 't-n2', creatorProfileId: 'x', entryFee: 0 } }), { status: 'rejected', reason: 'module-not-ready' })
      disabled.close()

      // Повреден модул (дефект: затворен store): fail-closed — бариерата остава затворена.
      const broken = openProc(db.file, new FakeClock(clock.value + 60_000), { admission: 'closed' })
      attachRecovery(broken)
      broken.store.close()
      broken.recovery!.start()
      runRecovery(broken)
      eq(broken.recovery!.getReadiness(), 'failed')
      eq(broken.recovery!.getReport().failureCode, 'store-closed')
      eq(broken.runtime.admission, 'closed')
      broken.close()
    } finally {
      origin.close()
    }
  })
  const configError = (fn: () => unknown, label: string): void => { assertions += 1; assert.throws(fn, (error) => error instanceof DominoRecoveryError && error.code === 'invalid-config', label) }
  configError(() => createDominoRecovery({ store: {} as never, runtime: {} as never }), 'invalid dependencies are refused')
  configError(() => createDominoRecoveryWithDependencies({ store: {} as never, runtime: {} as never, scheduler: {} as never }), 'invalid scheduler')
  configError(() => createDominoRecovery({ store: {} as never, runtime: {} as never, extra: 1 } as never), 'unknown dependency')
  const stubs = {
    store: Object.fromEntries(['listActiveMatchIds', 'listActiveCommitments', 'loadMatch', 'getTableRecord', 'getMatchResult', 'listParticipants', 'saveTransition', 'resolveUnconfirmed', 'cancelMatch', 'finalizeFixedResult', 'releaseClosedParticipations'].map((name) => [name, () => undefined])),
    runtime: Object.fromEntries(['closeAdmission', 'openAdmission', 'restoreMatch', 'trustedNow', 'getMatchInfo', 'releaseMatch', 'setFaultHandler', 'listFaultedMatches'].map((name) => [name, () => undefined])),
  }
  ok(createDominoRecovery(stubs as never, { limits: { maxWorkMsPerTurn: 25 } }).getReadiness() === 'initialization', 'valid configuration is accepted')
  const refusal = (limits: unknown): void => configError(() => createDominoRecovery(stubs as never, { limits } as never), 'invalid limits')
  refusal({ maxWorkMsPerTurn: 0 })
  refusal({ maxWorkMsPerTurn: 5000 })
  refusal({ unknown: 1 })
})

// ── [8] Временна недостъпност ───────────────────────────────────────────────

await check('[8] временна недостъпност: повторения с backoff, без анулиране; липсващ срещу недостъпен мач; повредена база', async () => {
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 9 })
    const ids = ['t-1', 't-2', 't-3', 't-4', 't-5']
    try {
      for (const id of ids) startMatch(origin, id, [`${id}-a`, `${id}-b`])
      origin.scheduler.advanceTo(origin.clock.value + 1000)
      origin.close()
      const LIST = /FROM domino_match_snapshots WHERE match_status = 'in-progress'/
      // (а) Списъкът е недостъпен: бариерата е затворена, нищо не се анулира, backoff 0,5 → 1 → 2 s …; после всичко се възстановява.
      {
        const proc = openProc(db.file, new FakeClock(clock.value + 30_000), { admission: 'closed' })
        const fault = proc.fault.inject(isSql(LIST, 'all'), sqliteError(E_BUSY), { times: 1_000_000 })
        attachRecovery(proc).start()
        const delays: number[] = []
        for (let round = 0; round < 6; round += 1) {
          proc.scheduler.runImmediates()
          const timer = proc.scheduler.pending().sort((a, b) => a.at - b.at)[0]
          if (timer === undefined) break
          delays.push(timer.delay)
          proc.scheduler.advanceTo(timer.at)
        }
        eq(delays, [500, 1000, 2000, 4000, 8000, 15_000], 'the retries back off like the store and the runtime')
        eq(proc.recovery!.getReadiness(), 'recovering')
        eq(proc.runtime.admission, 'closed')
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_status = 'cancelled'"), 0, 'a temporary failure never cancels')
        eq(proc.runtime.getStats().restored, 0)
        eq([...DOMINO_STORE_RETRY_DELAYS_MS], delays)
        eq(dominoRecoveryRetryDelayMs(99), 15_000)
        fault.remaining = 0
        eq(runRecovery(proc), 'ready')
        eq(proc.recovery!.getReport().recovered, 5)
        proc.close()
      }
      // (б) Четенето на отделни мачове е недостъпно: те се повтарят, останалите се възстановяват; първият успех събужда повтарящите се.
      {
        const proc = openProc(db.file, new FakeClock(clock.value + 31_000), { admission: 'closed' })
        proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 3 })
        attachRecovery(proc).start()
        const clockBefore = proc.clock.value
        proc.scheduler.runImmediates()
        const report = proc.recovery!.getReport()
        eq([report.recovered, report.cancelled, report.waiting, report.missing], [5, 0, 0, 0])
        ok(report.retries >= 3, 'three reads failed and were scheduled for a retry')
        ok(report.wakeups >= 3, 'the first success woke the retrying matches')
        eq(proc.clock.value, clockBefore, 'no backoff was waited: the whole recovery needed no time to pass')
        eq(proc.recovery!.getReadiness(), 'ready')
        ok(report.matches.every((item) => item.status === 'recovered'))
        proc.close()
      }
      // (в) Липсващ мач ≠ недостъпен мач: списъкът споменава несъществуващ мач → `missing` и не блокира; недостъпният се повтаря.
      {
        const proc = openProc(db.file, new FakeClock(clock.value + 32_000), { admission: 'closed' })
        const ghost = { ...proc.costed, listActiveMatchIds: () => ({ status: 'ok', value: ['aaa-ghost', ...(proc.store.listActiveMatchIds() as Loose).value] }), listActiveCommitments: () => ({ status: 'ok', value: new Map([['nobody', 'zzz-ghost']]) }) }
        proc.recovery = createDominoRecoveryWithDependencies({ store: ghost as never, runtime: proc.runtime, scheduler: proc.scheduler, workClock: () => proc.work.value })
        proc.recovery.start()
        eq(runRecovery(proc), 'ready')
        const report = proc.recovery.getReport()
        eq(report.matches.filter((item) => item.status === 'missing').map((item) => item.matchId), ['aaa-ghost', 'zzz-ghost'])
        eq(report.recovered, 5)
        eq(report.cancelled, 0, 'a missing match is not cancelled (nothing to base it on)')
        proc.close()
      }
      // (г) Повредена база: списъкът → fail-closed (failed); четенето на мач → задържане, без анулиране.
      {
        const proc = openProc(db.file, new FakeClock(clock.value + 33_000), { admission: 'closed' })
        proc.fault.inject(isSql(LIST, 'all'), sqliteError(E_CORRUPT), { times: 1 })
        attachRecovery(proc).start()
        eq(runRecovery(proc), 'failed')
        eq(proc.recovery!.getReport().failureCode, 'store-database-corrupt')
        eq(proc.runtime.admission, 'closed')
        proc.close()
        const second = openProc(db.file, new FakeClock(clock.value + 34_000), { admission: 'closed' })
        second.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_CORRUPT), { times: 1 })
        attachRecovery(second).start()
        eq(runRecovery(second), 'ready')
        const report = second.recovery!.getReport()
        eq([report.waiting, report.cancelled, report.recovered], [1, 0, 4])
        eq(report.matches.find((item) => item.status === 'waiting')!.reason, 'database-corrupt')
        eq(rowCount(second.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_status = 'cancelled'"), 0)
        second.close()
      }
    } finally {
      origin.close()
    }
  })
})

// ── [9] Неясен COMMIT и повторен рестарт ────────────────────────────────────

await check('[9] неясен COMMIT при възстановяване; повторен рестарт — компенсацията на времето не се прилага два пъти', async () => {
  await withDb(async (db, dir) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 12 })
    try {
      const id = 'unclear'
      startMatch(origin, id)
      origin.scheduler.advanceTo(origin.clock.value + 1000)
      const image = takeImage(origin, dir, id)
      const original = remainingOf(image.state, image.at)!
      const injectUnclear = (proc: Proc, written: boolean): { stop(): void } => {
        const commit = proc.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: written ? 'run-then-throw' : 'rollback-then-throw' })
        // Проверката е невъзможна, но САМО след като COMMIT е бил неясен (преди това четенето на мача работи).
        const read = proc.fault.inject((call) => commit.hits > 0 && call.kind === 'get' && SNAPSHOT_SELECT.test(call.sql), sqliteError(E_IOERR_WRITE), { times: 1_000_000 })
        return { stop: () => { read.remaining = 0 } }
      }
      // (а) Записан, но неясен: точният кандидат се приема веднъж (ревизия +1, без втора компенсация).
      for (const written of [true, false]) {
        const proc = openProc(freshCopy(image), new FakeClock(image.at + 10_000), { admission: 'closed' })
        const guard = injectUnclear(proc, written)
        attachRecovery(proc).start()
        proc.scheduler.runImmediates()
        eq(proc.recovery!.getReadiness(), 'recovering')
        eq(proc.recovery!.getReport().unclearCommits, 1)
        eq(proc.runtime.getMatchInfo(id), null, 'not registered before the proof')
        eq(proc.runtime.admission, 'closed')
        proc.clock.value += 7000 // проверката е невъзможна известно време
        proc.scheduler.advanceBy(7000)
        eq(proc.recovery!.getReadiness(), 'recovering')
        guard.stop()
        eq(runRecovery(proc), 'ready')
        const report = proc.recovery!.getReport().matches[0]!
        const stored = proc.store.loadMatch(id) as Loose
        // „Записан“: кандидатът (+1) е истината в хранилището; изминалият до проверката период се компенсира с ново възстановяване от него (+1),
        // иначе би бил загубено игрово време. „Незаписан“: един запис от непроменената котва.
        eq(stored.revision, image.revision + (written ? 2 : 1), `the revisions of the recovery (${written ? 'written, then the period until the proof is compensated' : 'not written'})`)
        eq(infoOf(proc, id).revision, stored.revision)
        // Оставащото време е запазено спрямо ОРИГИНАЛНАТА котва независимо кой опит е записан.
        eq(remainingOf(stateOf(proc, id), stored.snapshot.savedAt), original, 'the remaining time is preserved')
        eq(report.shiftMs, stored.snapshot.savedAt - image.at, 'one compensation: from the original anchor')
        eq(canon(stored.snapshot.state), canon(stateOf(proc, id)))
        ok(stored.snapshot.savedAt >= image.at + 10_000 + 7000, 'the final write is at the time of the proof')
        proc.close()
      }
      // (б) Повторен срив: персистирано, но не регистрирано (или регистрирано, после нов срив) — пет рестарта подред.
      let at = image.at
      let file = freshCopy(image)
      let revision = image.revision
      for (let restart = 1; restart <= 5; restart += 1) {
        at += 4000 + restart * 100
        const proc = openProc(file, new FakeClock(at), { admission: 'closed' })
        attachRecovery(proc).start()
        eq(runRecovery(proc), 'ready')
        revision += 1
        const stored = proc.store.loadMatch(id) as Loose
        eq(stored.revision, revision, `each restart adds exactly one revision (${restart})`)
        eq(stored.snapshot.savedAt, at)
        eq(remainingOf(stored.snapshot.state, at), original, `restart ${restart}: the remaining time is still exactly the original`)
        proc.close() // срив веднага след възстановяването
      }
      // (в) Срив точно СЛЕД записа, но ПРЕДИ регистрацията в runtime: следващото възстановяване не удвоява компенсацията.
      {
        const crashAt = at + 3000
        const crashing = openProc(file, new FakeClock(crashAt), { admission: 'closed' })
        const real = crashing.runtime
        const wrapped = { ...real, closeAdmission: () => real.closeAdmission(), openAdmission: () => real.openAdmission(), trustedNow: () => real.trustedNow(), getMatchInfo: (id: unknown) => real.getMatchInfo(id), releaseMatch: (id: unknown) => real.releaseMatch(id), setFaultHandler: (handler: never) => real.setFaultHandler(handler), listFaultedMatches: () => real.listFaultedMatches(), stopped: false, restoreMatch: () => { throw new Error('crash before the registration') } }
        crashing.recovery = createDominoRecoveryWithDependencies({ store: crashing.costed as never, runtime: wrapped as never, scheduler: crashing.scheduler, workClock: () => crashing.work.value })
        crashing.recovery.start()
        runRecovery(crashing)
        const report = crashing.recovery.getReport()
        eq(report.matches[0]!.status, 'waiting', 'the unexpected failure of one match makes only that match wait (automatic retries)')
        eq(report.matches[0]!.reason, 'internal-error')
        const persisted = crashing.store.loadMatch(id) as Loose
        eq(persisted.revision, revision + 1, 'the shifted state was written before the registration')
        crashing.close()
        const next = openProc(file, new FakeClock(crashAt + 25_000), { admission: 'closed' })
        attachRecovery(next).start()
        eq(runRecovery(next), 'ready')
        const final = next.store.loadMatch(id) as Loose
        eq(final.revision, revision + 2)
        eq(remainingOf(final.snapshot.state, crashAt + 25_000), original, 'no loss and no double compensation across the crash between the write and the registration')
        next.close()
      }
    } finally {
      origin.close()
    }
  })
})

// ── [10] Срив около infrastructure-pause ────────────────────────────────────

await check('[10] срив между успешен COMMIT и infrastructure-pause (и след него): без загубено и без двойно компенсирано игрово време', async () => {
  await withDb(async (db) => {
    // (а) Ходът е записан с неясен COMMIT; компенсацията още не е записана; срив → възстановяването покрива целия престой от savedAt на хода.
    {
      const clock = new FakeClock(T0)
      const origin = openProc(db.file, clock, { seed: 14 })
      const id = 'pause-a'
      startMatch(origin, id)
      origin.scheduler.advanceTo(origin.clock.value + 1000)
      const revisionBeforeMove = infoOf(origin, id).revision
      const move = humanMove(origin, id)
      const moveAt = origin.clock.value + 3000
      origin.scheduler.advanceTo(moveAt)
      origin.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
      origin.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 1_000_000 })
      const answer = origin.runtime.submitClientCommand(id, move.actor, move.command)
      eq(answer.status, 'pending', 'unclear COMMIT of the human move')
      origin.scheduler.advanceBy(20_000) // блокиран; компенсацията не е записана
      eq(infoOf(origin, id).persistence.state, 'unconfirmed')
      const durable = origin.store.loadMatch(id) // чете се през разрешената заявка? (проверката е невъзможна) → недостъпно
      eq((durable as Loose).status, 'unavailable')
      const crashAt = origin.clock.value
      origin.close() // срив
      const proc = openProc(db.file, new FakeClock(crashAt + 35_000), { admission: 'closed' })
      attachRecovery(proc).start()
      eq(runRecovery(proc), 'ready')
      const stored = proc.store.loadMatch(id) as Loose
      eq(stored.revision, revisionBeforeMove + 2, 'the written move (+1) and the recovery (+1): the move is applied exactly once')
      eq(stateOf(proc, id).roundNo, 1)
      const turn = stateOf(proc, id).timing as Loose
      ok(turn.kind === 'turn')
      // Пълното време на новия ход: общите 30 s, ако следващият играч трябва да тегли (отделен срок за задължително теглене), иначе — времето за ход на масата (15 s).
      const fullTime = computeDominoTurnOptions(stateOf(proc, id).round).kind === 'draw' ? 30_000 : 15_000
      eq(turn.deadlineAt - stored.snapshot.savedAt, fullTime, 'the next player has the FULL remaining time of the new turn: neither lost nor compensated twice')
      eq(canon(stateOf(proc, id).round.chain), canon((durableBoard(proc, id))), 'the move is on the board once')
      proc.close()
    }
    // (б) Блокиране → компенсацията е записана (infrastructure-pause) → срив: възстановяването добавя само престоя СЛЕД нея.
    {
      const clock = new FakeClock(T0 + 1_000_000)
      const origin = openProc(db.file, clock, { seed: 15 })
      const id = 'pause-b'
      startMatch(origin, id, ['cid', 'dan'])
      origin.scheduler.advanceTo(origin.clock.value + 1000)
      const first = stateOf(origin, id)
      const deadline0 = (first.timing as Loose).deadlineAt as number
      origin.scheduler.advanceTo(deadline0 - 9000) // остават 9 s
      const blockedAt = origin.clock.value
      const failing = origin.fault.inject(isSql(/^COMMIT|^BEGIN/, 'exec'), sqliteError(E_BUSY), { times: 1_000_000 })
      const move = humanMove(origin, id)
      eq(origin.runtime.submitClientCommand(id, move.actor, move.command), { status: 'rejected', reason: 'server-unavailable' })
      origin.scheduler.advanceBy(12_000) // блокирането продължава след срока
      failing.remaining = 0
      for (let step = 0; step < 60 && infoOf(origin, id).persistence.state !== 'ok'; step += 1) origin.scheduler.advanceBy(250)
      eq(infoOf(origin, id).persistence.state, 'ok')
      const compensated = origin.store.loadMatch(id) as Loose
      ok(compensated.revision >= 3, 'the infrastructure-pause is durable')
      eq(remainingOf(compensated.snapshot.state, compensated.snapshot.savedAt), deadline0 - blockedAt, 'after the compensation the remaining time is exactly the one at the first failure')
      const crashAt = origin.clock.value + 500
      origin.close() // срив след компенсацията
      const proc = openProc(db.file, new FakeClock(crashAt + 44_000), { admission: 'closed' })
      attachRecovery(proc).start()
      eq(runRecovery(proc), 'ready')
      const after = proc.store.loadMatch(id) as Loose
      eq(after.revision, compensated.revision + 1)
      eq(remainingOf(after.snapshot.state, after.snapshot.savedAt), deadline0 - blockedAt, 'the time lost to the outage and to the crash is compensated exactly once')
      proc.close()
    }
  })
})

/** Дъската на мач от трайното състояние (за сравнение с паметта). */
function durableBoard(proc: Proc, id: string): unknown {
  return ((proc.store.loadMatch(id) as Loose).snapshot.state as DominoMatchState).round.chain
}

// ── [11] Ограничена обработка ───────────────────────────────────────────────

await check('[11] ограничена обработка: мек бюджет на цикъл, поне един мач, справедлив ред, един таймер на мач', async () => {
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 17 })
    const ids = Array.from({ length: 40 }, (_, index) => `m-${String(index).padStart(2, '0')}`)
    try {
      for (const id of ids) startMatch(origin, id, [`${id}-a`, `${id}-b`])
      origin.scheduler.advanceTo(origin.clock.value + 500)
      origin.close()
      const turnsFor = (budget: number): { turns: number; max: number; ready: DominoReadiness; report: DominoRecoveryReport } => {
        const proc = openProc(db.file, new FakeClock(clock.value + 10_000_000 + budget * 1000), { admission: 'closed', cost: 3 })
        attachRecovery(proc, { limits: { maxWorkMsPerTurn: budget } }).start()
        const ready = runRecovery(proc)
        const report = proc.recovery!.getReport()
        eq(proc.scheduler.pending().length, 40, 'one game timer per recovered match and nothing else')
        proc.close()
        return { turns: report.turns, max: report.maxTurnWorkMs, ready, report }
      }
      // Цена на мач: loadMatch + getTableRecord + listParticipants + saveTransition = 12 ms (изкуствен часовник), списъкът — още 6 в първия цикъл.
      const tight = turnsFor(1)
      eq(tight.ready, 'ready')
      ok(tight.turns >= 40, `a tight budget spreads the work over many turns (${tight.turns})`)
      ok(tight.max <= 12 + 6, `a turn exceeds the soft budget by one match at most (${tight.max})`)
      // Таванът на справедливост: всеки мач е обработен по веднъж и по реда на идентификатора.
      eq(tight.report.matches.map((item) => item.matchId), ids)
      ok(tight.report.matches.every((item) => item.status === 'recovered' && item.attempts === 0))
      const wide = turnsFor(1000)
      eq(wide.ready, 'ready')
      ok(wide.turns < tight.turns / 4, `a wide budget needs far fewer turns (${wide.turns} vs ${tight.turns})`)
      const medium = turnsFor(36)
      ok(medium.turns > wide.turns && medium.turns < tight.turns, `a medium budget is in between (${medium.turns})`)
      ok(medium.max <= 36 + 12 + 6, `max ${medium.max}`)
      console.log(`        цикли за 40 мача: бюджет 1 ms → ${tight.turns}; 36 ms → ${medium.turns}; 1000 ms → ${wide.turns}; най-дълъг цикъл ${tight.max.toFixed(0)} / ${medium.max.toFixed(0)} / ${wide.max.toFixed(0)} (изкуствена цена 3 ms на операция)`)
    } finally {
      origin.close()
    }
  })
})

// ── [12] API на runtime ─────────────────────────────────────────────────────

await check('[12] runtime: restoreMatch (проверки на входа), admission, trustedNow; без store поведението е непроменено', async () => {
  await withDb(async (db, dir) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 2 })
    try {
      startMatch(origin, 'r', PLAYERS2, { targetScore: 1 })
      origin.scheduler.advanceTo(origin.clock.value + 1000)
      const live = stateOf(origin, 'r')
      playMatch(origin, 'r', POLICY, 300, undefined, (state) => state.phase === 'finished')
      const finished = stateOf(origin, 'r')
      ok(finished.phase === 'finished')
      const runtime = (extra: Parameters<typeof createDominoRuntimeWithDependencies>[1] = {}): { runtime: DominoRuntime; scheduler: FakeScheduler; clock: FakeClock; notes: DominoRuntimeNotification[] } => {
        const fresh = new FakeClock(live.updatedAt + 10)
        const scheduler = new FakeScheduler(fresh)
        const notes: DominoRuntimeNotification[] = []
        return { runtime: createDominoRuntimeWithDependencies({ clock: fresh, scheduler, random: seeded(1), seedSource: seeded(2), seatRandom: seeded(3) }, { onNotification: (note) => { notes.push(note) }, ...extra }), scheduler, clock: fresh, notes }
      }
      // Валидно възстановяване (без store: чиста регистрация).
      const a = runtime()
      eq(a.runtime.admission, 'open', 'open by default')
      eq(a.runtime.restoreMatch({ matchId: 'r', revision: 7, state: live }), { status: 'restored', matchId: 'r', instance: 1, revision: 7 })
      eq(a.notes.map((note) => note.kind), ['match-recovered'])
      eq((a.runtime.getMatchInfo('r') as Loose).revision, 7)
      eq(a.runtime.getDelivery('r', 'ann')!.resync, true)
      eq(a.scheduler.pending().length, 1)
      eq(a.runtime.restoreMatch({ matchId: 'r', revision: 7, state: live }), { status: 'rejected', reason: 'duplicate-match' })
      eq(a.runtime.getStats().restored, 1)
      const t1 = a.runtime.trustedNow()
      a.clock.value -= 5
      ok(a.runtime.trustedNow() >= t1, 'trustedNow is monotonic')
      // Откази.
      const b = runtime()
      for (const bad of [null, 7, {}, { matchId: 'x' }, { matchId: 'r', revision: 0, state: live }, { matchId: 'r', revision: 1.5, state: live }, { matchId: 'other', revision: 1, state: live }, { matchId: 'r', revision: 1, state: { ...live, round: null } }, { matchId: 'r', revision: 1, state: live, extra: true }]) {
        eq((b.runtime.restoreMatch(bad) as Loose).reason, 'invalid-request', `invalid ${JSON.stringify(bad)?.slice(0, 40)}`)
      }
      eq(b.runtime.restoreMatch({ matchId: 'r', revision: 9, state: finished }), { status: 'rejected', reason: 'not-in-progress' }, 'a finished match is never restored')
      eq(b.runtime.getMatchInfo('r'), null)
      eq(b.scheduler.pending().length, 0, 'a refused restore leaves no timer')
      // Бариера в самия runtime.
      const c = runtime({ admission: 'closed' })
      eq(c.runtime.admission, 'closed')
      eq(c.runtime.startMatch({ matchId: 'q', playerIds: PLAYERS2 }), { status: 'rejected', reason: 'module-not-ready' })
      eq(c.runtime.submitClientCommand('nobody', 'ann', {}), { status: 'rejected', reason: 'module-not-ready' })
      eq(c.runtime.restoreMatch({ matchId: 'r', revision: 2, state: live }).status, 'restored', 'restoring is allowed behind the barrier')
      c.runtime.openAdmission()
      eq(c.runtime.admission, 'open')
      eq(c.runtime.submitClientCommand('nobody', 'ann', {}), { status: 'rejected', reason: 'unknown-match' })
      c.runtime.closeAdmission()
      eq(c.runtime.startMatch({ matchId: 'q', playerIds: PLAYERS2 }), { status: 'rejected', reason: 'module-not-ready' })
      assert.throws(() => runtime({ admission: 'maybe' } as never), /admission/)
      // Спрян runtime и отказ на scheduler-а: нищо не остава в паметта.
      const d = runtime()
      d.runtime.stop()
      eq(d.runtime.restoreMatch({ matchId: 'r', revision: 2, state: live }), { status: 'rejected', reason: 'runtime-stopped' })
      const e = runtime()
      const failing = { ...e.scheduler, setTimer: () => { throw new Error('no timers') }, clearTimer: () => undefined, setImmediate: (callback: () => void) => e.scheduler.setImmediate(callback), clearImmediate: () => undefined }
      const f = createDominoRuntimeWithDependencies({ clock: new FakeClock(live.updatedAt + 10), scheduler: failing as never, random: seeded(1), seedSource: seeded(2), seatRandom: seeded(3) }, { onNotification: () => undefined })
      eq(f.restoreMatch({ matchId: 'r', revision: 2, state: live }), { status: 'rejected', reason: 'runtime-error' })
      eq(f.getMatchInfo('r'), null, 'nothing is registered without a game timer')
      void dir
    } finally {
      origin.close()
    }
  })
})

// ── [13] Реални таймери ─────────────────────────────────────────────────────

await check('[13] реални таймери на Node.js с продукционните входове: много мача, event loop, готовност', async () => {
  await withDb(async (db) => {
    const count = 60
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 33 })
    try {
      for (let index = 0; index < count; index += 1) {
        const id = `rt-${String(index).padStart(3, '0')}`
        startMatch(origin, id, [`${id}-a`, `${id}-b`])
        origin.scheduler.advanceTo(origin.clock.value + 200)
        if (index % 2 === 0) submitHuman(origin, id)
      }
      origin.close()
    } finally {
      origin.close()
    }
    const store = await createDominoMatchStore(db.file, { failStop: (error) => { throw error } })
    const notes: DominoRuntimeNotification[] = []
    const runtime = createDominoRuntime({ onNotification: (note) => { notes.push(note) }, persistence: store as never, admission: 'closed' })
    const recovery = createDominoRecovery({ store: store as never, runtime })
    const histogram = monitorEventLoopDelay({ resolution: 1 })
    histogram.enable()
    const began = performance.now()
    recovery.start()
    for (let wait = 0; wait < 400 && recovery.getReadiness() === 'recovering'; wait += 1) await sleep(10)
    const elapsed = performance.now() - began
    histogram.disable()
    try {
      eq(recovery.getReadiness(), 'ready')
      const report = recovery.getReport()
      eq([report.recovered, report.cancelled, report.waiting], [count, 0, 0])
      eq(runtime.getStats().restored, count)
      eq(runtime.admission, 'open')
      ok(elapsed < 5000, `recovery of ${count} matches took ${elapsed.toFixed(0)} ms`)
      ok(report.maxTurnWorkMs < 60, `the longest synchronous turn ${report.maxTurnWorkMs.toFixed(1)} ms`)
      console.log(`        ${count} мача: ${elapsed.toFixed(0)} ms; цикли ${report.turns}; най-дълъг цикъл ${report.maxTurnWorkMs.toFixed(1)} ms; event loop p99 ${(histogram.percentile(99) / 1e6).toFixed(1)} / max ${(histogram.max / 1e6).toFixed(1)} ms`)
    } finally {
      recovery.stop()
      runtime.stop()
      try { store.close() } catch { /* затворен */ }
    }
  })
})

// ── [5в]–[5ж] Корекция: без решения на администратор ───────────────────────

/** Приключен мач (целеви резултат 1): образът ПРЕДИ последния преход и образът СЛЕД него (за сценарии с вече фиксиран краен резултат). */
function finishWithImages(origin: Proc, dir: string, id: string): { before: Image; final: Image } {
  let before = takeImage(origin, dir, id)
  playMatch(origin, id, POLICY, 400, () => {
    if (stateOf(origin, id).phase !== 'finished') before = takeImage(origin, dir, id)
  }, (state) => state.phase === 'finished')
  eq(stateOf(origin, id).phase, 'finished', 'the reference match finished')
  return { before, final: takeImage(origin, dir, id) }
}

/** Подправяне на копие на образа (независима връзка; симулира повреда): вика `fn` с отворена връзка и я затваря. */
function tamper(file: string, fn: (raw: DatabaseSync) => void): void {
  const raw = new DatabaseSync(file, { enableForeignKeyConstraints: true })
  try {
    // Защитите на схемата (тригерите) се махат САМО за симулацията на повреда; store-ът отказва схема без тях, затова после се прилагат наново.
    for (const trigger of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>) raw.exec(`DROP TRIGGER ${trigger.name};`)
    fn(raw)
    raw.exec(DOMINO_STORE_SCHEMA_SQL)
  } finally {
    raw.close()
  }
}

const LEDGER = 'CREATE TABLE IF NOT EXISTS test_ledger (match_id TEXT NOT NULL, profile_id TEXT NOT NULL, entry_type TEXT NOT NULL, amount INTEGER NOT NULL, UNIQUE (match_id, profile_id, entry_type));'
const ledgerOf = (raw: DatabaseSync): string => canon(raw.prepare('SELECT match_id, profile_id, entry_type, amount FROM test_ledger ORDER BY match_id, profile_id, entry_type').all())
const mustNotBeAsked = (what: string) => (): never => { throw new Error(`${what} must not be asked`) }

await check('[5в] по-нова версия, временна недостъпност и неясен COMMIT не анулират: автоматични фонови повторения; готовността не се блокира; мачът се възстановява сам', async () => {
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 60 })
    try {
      startMatch(origin, 'a-newer', ['nw-1', 'nw-2'])
      startMatch(origin, 'b-ok', ['ok-1', 'ok-2'])
      origin.scheduler.advanceTo(origin.clock.value + 1500)
      const newerOriginal = (origin.raw.prepare('SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = ?').get('a-newer') as { snapshot_json: string }).snapshot_json
      const newerText = newerOriginal.replace('"version":1', '"version":2')
      origin.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, format_version = 2 WHERE match_id = ?').run(newerText, computeDominoSnapshotSha256(newerText), 'a-newer')
      origin.close()
      const proc = openProc(db.file, new FakeClock(clock.value + 40_000), { admission: 'closed' })
      const asked: string[] = []
      attachRecovery(proc, { effectsForCancel: ({ matchId }) => { asked.push(matchId); return undefined } }).start()
      eq(runRecovery(proc), 'ready', 'a match this version cannot read does not block the module')
      let report = proc.recovery!.getReport()
      eq(report.matches.map((item) => [item.matchId, item.status, item.reason]), [['a-newer', 'waiting', 'newer-version'], ['b-ok', 'recovered', null]])
      eq(proc.runtime.admission, 'open')
      eq(asked, [], 'never cancelled')
      // Автоматични повторения във фонов режим (1 → 5 → 15 → 30 → 60 s), без човешко решение; мачът остава защитен.
      // Моментите на фоновите повторения: 1 → 5 → 15 → 30 → 60 → 60 s (таван).
      const attempts: number[] = []
      let seen = proc.recovery!.getReport().backgroundRetries
      for (let step = 0; step < 520 && attempts.length < 6; step += 1) {
        proc.scheduler.advanceBy(500)
        const now = proc.recovery!.getReport().backgroundRetries
        if (now > seen) { attempts.push(proc.clock.value); seen = now }
      }
      eq(attempts.length, 6, 'six background retries were made without any human decision')
      const gaps = attempts.map((at, index) => (index === 0 ? at - (proc.recovery!.getReport().readyAt ?? 0) : at - attempts[index - 1]!))
      eq(gaps.slice(1).map((gap) => Math.round(gap / 500) * 500), [5000, 15_000, 30_000, 60_000, 60_000], 'the background retries back off to the 60 s ceiling')
      report = proc.recovery!.getReport()
      eq(report.matches[0]!.status, 'waiting')
      eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_status = 'cancelled'"), 0)
      eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = 'a-newer' AND commitment = 1"), 2, 'the participants stay protected')
      const busy = proc.runtime.startMatch({ matchId: 'again', playerIds: ['nw-1', 'zed'], table: { tableId: 't-again', creatorProfileId: 'zed', entryFee: 0 } })
      eq([busy.status, (busy as Loose).reason], ['rejected', 'participant-busy'])
      eq(proc.runtime.getMatchInfo('a-newer'), null)
      // Данните стават четими (напр. друга версия на кода): следващото автоматично повторение възстановява мача — точно веднъж и без администратор.
      proc.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ?, snapshot_sha256 = ?, format_version = 1 WHERE match_id = ?').run(newerOriginal, computeDominoSnapshotSha256(newerOriginal), 'a-newer')
      for (let step = 0; step < 130 && proc.recovery!.getReport().matches[0]!.status !== 'recovered'; step += 1) proc.scheduler.advanceBy(500)
      report = proc.recovery!.getReport()
      eq(report.matches[0]!.status, 'recovered', 'recovered by an automatic retry')
      eq(infoOf(proc, 'a-newer').lifecycle, 'active')
      eq(proc.runtime.getStats().restored, 2)
      eq(proc.runtime.getDelivery('a-newer', 'nw-1')!.resync, true)
      eq(asked, [])
      proc.close()
    } finally {
      origin.close()
    }
  })
})

await check('[5г] несъответствие между snapshot, участници и маса: сверка от надеждния snapshot; анулиране само когато участниците не могат да се записват', async () => {
  await withDb(async (db, dir) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 61 })
    try {
      for (const id of ['d1-table', 'd2-missing', 'd3-status', 'd4-seats', 'd5-identity']) startMatch(origin, id, [`${id}-a`, `${id}-b`])
      origin.scheduler.advanceTo(origin.clock.value + 1500)
      const stored = Object.fromEntries(['d1-table', 'd2-missing', 'd3-status', 'd4-seats', 'd5-identity'].map((id) => [id, origin.store.loadMatch(id) as Loose]))
      const source = takeImage(origin, dir, 'd1-table')
      origin.close()
      const copy = freshCopy(source)
      tamper(copy, (raw) => {
        raw.exec(LEDGER)
        for (const id of ['d5-identity']) for (const profile of [`${id}-a`, `${id}-b`]) raw.prepare("INSERT INTO test_ledger VALUES (?, ?, 'entry_debit', 500)").run(id, profile)
        // Данните на масата са неизменими по нормалния път — подправянето е симулация на повреда.
        raw.prepare('UPDATE domino_match_tables SET turn_seconds = 30, target_score = 99 WHERE match_id = ?').run('d1-table')
        raw.prepare('DELETE FROM domino_match_tables WHERE match_id = ?').run('d2-missing')
        raw.prepare('UPDATE domino_match_players SET commitment = 0 WHERE match_id = ?').run('d3-status')
        raw.prepare('UPDATE domino_match_players SET seat = CASE seat WHEN 0 THEN 1 ELSE 0 END WHERE match_id = ?').run('d4-seats')
        raw.prepare("UPDATE domino_match_players SET profile_id = 'intruder' WHERE match_id = ? AND seat = 1").run('d5-identity')
      })
      const refunds: string[] = []
      const proc = openProc(copy, new FakeClock(clock.value + 20_000), { admission: 'closed' })
      attachRecovery(proc, {
        effectsForCancel: ({ matchId }) => [(transaction) => {
          for (const debit of transaction.all("SELECT profile_id, amount FROM test_ledger WHERE match_id = ? AND entry_type = 'entry_debit'", matchId)) {
            transaction.run("INSERT INTO test_ledger VALUES (?, ?, 'entry_refund', ?)", matchId, String(debit.profile_id), Number(debit.amount))
          }
          refunds.push(matchId)
        }],
      }).start()
      eq(runRecovery(proc), 'ready')
      const report = proc.recovery!.getReport()
      const byId = Object.fromEntries(report.matches.map((item) => [item.matchId, item]))
      // Различия в масата и в изведените полета на участниците: мачът се възстановява от надеждния snapshot.
      for (const id of ['d1-table', 'd2-missing', 'd3-status', 'd4-seats']) {
        eq(byId[id]!.status, 'recovered', `${id}: recovered from the reliable snapshot`)
        const expected = shiftDominoMatchTime(stored[id].snapshot.state, byId[id]!.shiftMs!)
        eq(canon(stateOf(proc, id)), canon(expected), `${id}: the state is exactly the snapshot's`)
      }
      eq(byId['d1-table']!.reconciled, ['table-config-differs'])
      eq(byId['d2-missing']!.reconciled, ['table-missing'])
      eq(byId['d2-missing']!.table, null)
      eq(byId['d3-status']!.reconciled, ['participant-status-differs'])
      eq(byId['d4-seats']!.reconciled, ['participant-seats-differ'])
      eq((stateOf(proc, 'd1-table').config as Loose).turnSeconds, 15, 'the rules come from the snapshot, not from the damaged table row')
      eq(rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ? AND commitment = 1', 'd3-status'), 2, 'the recovery write repaired the derived participation flags')
      // Различни профили: store-ът не може да записва за мача → доказано невъзстановим → анулиране с участниците от snapshot-а (без администратор).
      eq([byId['d5-identity']!.status, byId['d5-identity']!.reason], ['cancelled', 'participants-mismatch'])
      eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_id = 'd5-identity' AND match_status = 'cancelled'"), 1)
      const outbox = proc.raw.prepare("SELECT payload_json FROM domino_outbox WHERE match_id = 'd5-identity' AND event_type = 'match-cancelled'").all() as Array<{ payload_json: string }>
      eq(outbox.length, 1, 'exactly one match-cancelled event')
      eq(JSON.parse(outbox[0]!.payload_json).participants.map((item: Loose) => item.profileId), stored['d5-identity'].snapshot.state.playerOrder, 'the event lists the participants of the reliable snapshot, not the damaged rows')
      eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = 'd5-identity' AND commitment = 1"), 0)
      eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = 'd5-identity'"), 0, 'no winner')
      eq(refunds, ['d5-identity'], 'the refund intention is recorded once, by the ledger of the really withheld entry fees')
      eq(canon(proc.raw.prepare("SELECT profile_id FROM test_ledger WHERE entry_type = 'entry_refund' ORDER BY profile_id").all()), canon([{ profile_id: 'd5-identity-a' }, { profile_id: 'd5-identity-b' }]))
      proc.close()
      // Повторен рестарт: нищо повече не се анулира и не се връща.
      const again = openProc(copy, new FakeClock(clock.value + 90_000), { admission: 'closed' })
      attachRecovery(again, { effectsForCancel: mustNotBeAsked('the refund') }).start()
      eq(runRecovery(again), 'ready')
      eq(again.recovery!.getReport().cancelled, 0)
      eq(rowCount(again.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE entry_type = 'entry_refund'"), 2)
      again.close()
    } finally {
      origin.close()
    }
  })
})

await check('[5д] вече фиксиран краен резултат: резултатът и уреждането се запазват; мачът не се анулира и не се стартира; входове не се връщат', async () => {
  await withDb(async (db, dir) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 62 })
    try {
      startMatch(origin, 'fx', ['fx-a', 'fx-b'], { targetScore: 1 })
      origin.scheduler.advanceTo(origin.clock.value + 1000)
      const { before, final } = finishWithImages(origin, dir, 'fx')
      const winner = ((origin.store.getMatchResult('fx') as Loose).value.winnerProfileId) as string
      const finalRow = origin.raw.prepare('SELECT revision, snapshot_json, snapshot_sha256 FROM domino_match_snapshots WHERE match_id = ?').get('fx') as Loose
      origin.close()
      const economy = (raw: DatabaseSync): void => {
        raw.exec(LEDGER)
        for (const profile of ['fx-a', 'fx-b']) raw.prepare("INSERT INTO test_ledger VALUES ('fx', ?, 'entry_debit', 500)").run(profile)
        raw.prepare("INSERT INTO test_ledger VALUES ('fx', ?, 'winner_payout', 1000)").run(winner)
      }
      const state = (raw: DatabaseSync): string => canon({
        results: raw.prepare('SELECT * FROM domino_match_results').all(), outbox: raw.prepare('SELECT * FROM domino_outbox ORDER BY outbox_id').all(), ledger: ledgerOf(raw),
      })
      const closedOk = (proc: Proc, label: string): void => {
        const report = proc.recovery!.getReport()
        eq(report.matches.map((item) => [item.matchId, item.status, item.reason]), [['fx', 'closed', 'result-fixed']], `${label}: closed, not started, not cancelled`)
        eq(proc.runtime.getMatchInfo('fx'), null)
        eq((proc.raw.prepare('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?').get('fx') as Loose).match_status, 'finished')
        eq(rowCount(proc.raw, 'SELECT COUNT(*) AS n FROM domino_match_players WHERE match_id = ? AND commitment = 1', 'fx'), 0, `${label}: the participants are released`)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = 'fx' AND event_type = 'match-cancelled'"), 0, `${label}: never a cancellation`)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = 'fx' AND event_type = 'match-finished'"), 1)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE entry_type = 'entry_refund'"), 0, `${label}: no entry fee is refunded`)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = 'fx'"), 1)
      }
      // А) Редът за резултат е фиксиран, но статусът е останал „в ход“ (счупена контролна сума или несъответствие на състоянието).
      for (const variant of ['status-only', 'broken-checksum'] as const) {
        const copy = freshCopy(final)
        tamper(copy, (raw) => {
          economy(raw)
          raw.prepare("UPDATE domino_match_snapshots SET match_status = 'in-progress', finished_at_ms = NULL WHERE match_id = ?").run('fx')
          if (variant === 'broken-checksum') raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run(finalRow.snapshot_json.replace('"revision":', '"revision" :'), 'fx')
          raw.prepare('UPDATE domino_match_players SET commitment = 1 WHERE match_id = ?').run('fx')
        })
        const preserved = (() => { const raw = new DatabaseSync(copy); try { return state(raw) } finally { raw.close() } })()
        const proc = openProc(copy, new FakeClock(clock.value + 50_000), { admission: 'closed' })
        attachRecovery(proc, { effectsForCancel: mustNotBeAsked('a cancellation'), effectsForFinish: mustNotBeAsked('the finish effects (the result is already fixed)') }).start()
        eq(runRecovery(proc), 'ready')
        closedOk(proc, `A/${variant}`)
        eq(state(proc.raw), preserved, `A/${variant}: the fixed result, the outbox and the settlement are byte-identical`)
        proc.close()
        const again = openProc(copy, new FakeClock(clock.value + 99_000), { admission: 'closed' })
        attachRecovery(again).start()
        eq(runRecovery(again), 'ready')
        eq(again.recovery!.getReport().total, 0, 'a closed match is not even listed again')
        again.close()
      }
      // В) Читав „в ход“ snapshot, но резултатът е вече фиксиран: не се стартира.
      {
        const copy = freshCopy(before)
        tamper(copy, (raw) => {
          economy(raw)
          const from = new DatabaseSync(final.file)
          try {
            for (const row of from.prepare('SELECT * FROM domino_match_results').all() as Loose[]) raw.prepare('INSERT INTO domino_match_results VALUES (?, ?, ?, ?, ?, ?, ?)').run(...Object.values(row) as never[])
            for (const row of from.prepare('SELECT * FROM domino_outbox').all() as Loose[]) raw.prepare(`INSERT INTO domino_outbox (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row) as never[])
          } finally {
            from.close()
          }
        })
        const proc = openProc(copy, new FakeClock(clock.value + 50_000), { admission: 'closed' })
        attachRecovery(proc, { effectsForCancel: mustNotBeAsked('a cancellation'), effectsForFinish: mustNotBeAsked('the finish effects') }).start()
        eq(runRecovery(proc), 'ready')
        closedOk(proc, 'C')
        proc.close()
      }
      // Б) Няма ред за резултат, но читавият snapshot е приключен: приключването се довършва от надеждния запис (с предвиденото уреждане, точно веднъж).
      {
        const copy = freshCopy(before)
        tamper(copy, (raw) => {
          raw.exec(LEDGER)
          for (const profile of ['fx-a', 'fx-b']) raw.prepare("INSERT INTO test_ledger VALUES ('fx', ?, 'entry_debit', 500)").run(profile)
          raw.prepare('UPDATE domino_match_snapshots SET revision = ?, snapshot_json = ?, snapshot_sha256 = ? WHERE match_id = ?').run(finalRow.revision, finalRow.snapshot_json, finalRow.snapshot_sha256, 'fx')
        })
        let finishEffects = 0
        const proc = openProc(copy, new FakeClock(clock.value + 50_000), { admission: 'closed' })
        attachRecovery(proc, {
          effectsForCancel: mustNotBeAsked('a cancellation'),
          effectsForFinish: ({ matchId }) => [(transaction) => {
            finishEffects += 1
            transaction.run("INSERT INTO test_ledger VALUES (?, ?, 'winner_payout', 1000)", matchId, winner)
          }],
        }).start()
        eq(runRecovery(proc), 'ready')
        eq(proc.recovery!.getReport().matches.map((item) => [item.status, item.reason]), [['closed', 'result-fixed']])
        eq(finishEffects, 1, 'the intended settlement was written exactly once')
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE entry_type = 'winner_payout'"), 1)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE entry_type = 'entry_refund'"), 0)
        eq((proc.raw.prepare('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?').get('fx') as Loose).match_status, 'finished')
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = 'fx' AND winner_profile_id = ?", winner), 1)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = 'fx' AND event_type = 'match-finished'"), 1)
        eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = 'fx' AND event_type = 'match-cancelled'"), 0)
        eq(proc.runtime.getMatchInfo('fx'), null)
        proc.close()
      }
    } finally {
      origin.close()
    }
  })
})

await check('[5е] ефект, който не успява, не анулира и не оставя мача без решение: автоматични повторения до успешно анулиране — точно веднъж', async () => {
  await withDb(async (db) => {
    const clock = new FakeClock(T0)
    const origin = openProc(db.file, clock, { seed: 63 })
    try {
      startMatch(origin, 'bad', ['bd-1', 'bd-2'])
      startMatch(origin, 'ok', ['ok-1', 'ok-2'])
      origin.scheduler.advanceTo(origin.clock.value + 1500)
      const row = origin.raw.prepare('SELECT snapshot_json FROM domino_match_snapshots WHERE match_id = ?').get('bad') as { snapshot_json: string }
      origin.raw.prepare('UPDATE domino_match_snapshots SET snapshot_json = ? WHERE match_id = ?').run(row.snapshot_json.replace('"revision":', '"revision" :'), 'bad')
      origin.raw.exec(LEDGER)
      for (const profile of ['bd-1', 'bd-2']) origin.raw.prepare("INSERT INTO test_ledger VALUES ('bad', ?, 'entry_debit', 500)").run(profile)
      origin.close()
      let calls = 0
      const proc = openProc(db.file, new FakeClock(clock.value + 30_000), { admission: 'closed' })
      attachRecovery(proc, {
        effectsForCancel: ({ matchId }) => {
          calls += 1
          if (calls <= 2) throw new Error('the finance module is not ready')
          return [(transaction) => {
            for (const debit of transaction.all("SELECT profile_id, amount FROM test_ledger WHERE match_id = ? AND entry_type = 'entry_debit'", matchId)) {
              transaction.run("INSERT INTO test_ledger VALUES (?, ?, 'entry_refund', ?)", matchId, String(debit.profile_id), Number(debit.amount))
            }
          }]
        },
      }).start()
      eq(runRecovery(proc), 'ready', 'the module is ready; the failing match waits on its own')
      let report = proc.recovery!.getReport()
      eq(report.matches.find((item) => item.matchId === 'bad')!.status, 'waiting')
      eq(report.matches.find((item) => item.matchId === 'bad')!.reason, 'effects-failed')
      eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_match_snapshots WHERE match_id = 'bad' AND match_status = 'cancelled'"), 0, 'not cancelled without its refund effect')
      for (let round = 0; round < 6 && proc.recovery!.getReport().matches.find((item) => item.matchId === 'bad')!.status !== 'cancelled'; round += 1) {
        const timer = proc.scheduler.pending().filter((item) => item.delay >= 1000).sort((a, b) => a.at - b.at)[0]!
        proc.scheduler.advanceTo(timer.at)
        proc.scheduler.runImmediates()
      }
      report = proc.recovery!.getReport()
      eq(report.matches.find((item) => item.matchId === 'bad')!.status, 'cancelled', 'cancelled automatically as soon as the refund intention can be recorded')
      eq(calls, 3)
      eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = 'bad' AND event_type = 'match-cancelled'"), 1)
      eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE entry_type = 'entry_refund'"), 2, 'the withheld entry fees: exactly once')
      proc.scheduler.advanceBy(300_000)
      eq(rowCount(proc.raw, "SELECT COUNT(*) AS n FROM test_ledger WHERE entry_type = 'entry_refund'"), 2, 'no further attempts after success')
      proc.close()
    } finally {
      origin.close()
    }
  })
})

// ── [14] Изолация и документация ────────────────────────────────────────────

const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

await check('[14] изолация: възстановяването ползва store и runtime само през структурни типове; без миграции и без връзка с общия старт; документацията описва Етап 4Г', () => {
  const recoveryDir = resolve(__dirname, '../src/games/domino/recovery')
  eq(readdirSync(recoveryDir).sort(), ['dominoRecovery.ts', 'dominoRecoveryReconcile.ts', 'dominoRecoveryTypes.ts', 'index.ts'])
  for (const file of readdirSync(recoveryDir)) {
    const source = readFileSync(join(recoveryDir, file), 'utf8')
    const code = stripComments(source)
    const imports = [...source.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => ['../store/index.js', '../runtime/index.js', '../engine/index.js', '../persistence/index.js', 'node:perf_hooks'].includes(specifier) || (specifier.startsWith('./') && specifier.endsWith('.js'))), `${file}: allowed imports only (${imports.join(', ')})`)
    ok(!/(node:sqlite|DatabaseSync|BEGIN IMMEDIATE|PRAGMA|Svara|Ludo|Belot|process\.env|Math\.random|console\.|WebSocket|require\()/.test(code), `${file}: no database, other game, environment, randomness, logging or socket`)
    ok(!/Date\.now|Atomics\.wait|setInterval|busy_timeout/.test(code), `${file}: no wall clock, no synchronous waiting, no interval`)
  }
  const source = stripComments(readFileSync(join(recoveryDir, 'dominoRecovery.ts'), 'utf8'))
  ok(/prepareDominoRecoveryCandidate/.test(source) && /isDominoLoadProvenUnrecoverable/.test(source), 'the pure rules of 4B are used')
  ok(!/'held'|"held"/.test(source) && !/'held'/.test(stripComments(readFileSync(join(recoveryDir, 'dominoRecoveryTypes.ts'), 'utf8'))), 'no state that waits for an administrator exists')
  // Нищо извън recovery/ не импортира възстановяването (не е свързано с общия старт на сървъра).
  const srcRoot = resolve(__dirname, '../src')
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]))
  for (const file of walk(srcRoot)) {
    if (!file.endsWith('.ts') || file.includes(`${join('games', 'domino', 'recovery')}`)) continue
    // Етап 5Д: модулът на мачовете (integration/dominoMatchModule.ts) е ЕДИНСТВЕНИЯТ потребител извън Етап 4, който включва възстановяването/спирането в общия старт и общото спиране.
    if (file.endsWith(join('games', 'domino', 'integration', 'dominoMatchModule.ts'))) continue
    ok(!/domino\/recovery|games\/domino\/recovery|\.\.\/recovery\//.test(readFileSync(file, 'utf8')), `${file}: does not import the recovery`)
  }
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-recovery-stage4g'], 'tsx scripts/checkDominoRecoveryStage4G.ts')
  eq(packageJson.scripts['bench:domino-recovery'], 'tsx scripts/benchDominoRecovery.ts')
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns) (proven in check:domino-cancel-notice-stage9a [9])')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    '## 30. Етап 4Г', 'check:domino-recovery-stage4g', 'bench:domino-recovery', 'module-not-ready', 'match-recovered', 'restoreMatch', 'startup barrier', 'initialization', 'recovering', 'stoppedAt', 'savedAt',
    'ревизия +1', 'доказано невъзстановим', 'newer-version', 'липсващ мач', 'недостъпен мач', 'match-cancelled', 'effectsForCancel', 'maxWorkMsPerTurn', 'не е окончателен капацитет', 'без 4Д',
    'command-resolved', 'не се прилага два пъти', 'waiting', 'reconcileDominoRecords', 'finalizeFixedResult', 'effectsForFinish', 'игровото време НЕ бива да тече', 'няма решение за администратор',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino recovery Stage 4G (check:domino-recovery-stage4g): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1

/**
 * checkDominoRuntimePersistenceStage4V — Етап 4В на Домино: устойчив запис в runtime (SQLite store от 4Б върху ИЗОЛИРАНА тестова база).
 *
 *   [1]  Редът: трайният запис е ПРЕДИ подмяната в паметта, потвърждението, уведомленията и следващия таймер — при всички видове преход
 *   [2]  Неуспешен запис (не е записан): кандидатът не става активен; 'server-unavailable'; неблокиращи повторения с backoff; безопасно повторение
 *   [3]  Неясен COMMIT: точният кандидат, блокиране само на мача, автоматична проверка; записан → точно веднъж; незаписан → без нови случайни решения
 *   [4]  Реален чужд lock (BUSY): без синхронно чакане, повторения, възстановяване
 *   [5]  Игровото време при блокиран запис: замразяване и компенсация (ревизия +1) — без неправомерен бот и без нов пълен срок
 *   [6]  Последователност, монотонно време, остарели таймери
 *   [7]  Мек бюджет на трайните записи: 20 ms на цикъл, клиентски дял, справедливост, дълга отделна операция
 *   [8]  Конкурентни случаи: ход срещу timeout, връщане срещу бот, напускане срещу край, повторна команда, изолация, двойно финализиране
 *   [9]  Краен резултат: потвърждение на runtime след COMMIT, отделно от outbox
 *   [10] Откази и fail-closed: конфликт на ревизия, грешка на базата, дефект на store-а, откази при старт, мач „starting“
 *   [11] Ефекти в същата транзакция (модел на финансите) през runtime
 *   [12] Без store: поведението на Етап 3Ж е непроменено; конфигурация
 *   [13] Симулации: 60 мача със случайни инжектирани грешки — паметта е равна на базата, точно едно финализиране
 *   [14] Реални таймери на Node.js с продукционния вход и реален store
 *   [15] Изолация и документация
 *
 * Пускане: npm run check:domino-runtime-persistence-stage4v (от папка server). Всяка проверка ползва собствена временна база.
 */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import {
  chooseDominoFallbackBotDecision,
  getDominoNextDueAction,
  type DominoMatchState,
  type DominoRoundView,
} from '../src/games/domino/engine/index.js'
import { shiftDominoMatchTime } from '../src/games/domino/persistence/index.js'
import { createDominoRuntime } from '../src/games/domino/runtime/dominoRuntime.js'
import {
  DOMINO_RUNTIME_DEFAULT_LIMITS,
  DOMINO_RUNTIME_PERSIST_RETRY_DELAYS_MS,
  DominoRuntimeError,
  createDominoRuntimeWithDependencies,
  type DominoRuntime,
  type DominoRuntimeLimits,
  type DominoRuntimeNotification,
  type DominoRuntimePersistence,
  type DominoRuntimeStats,
} from '../src/games/domino/runtime/dominoRuntimeCore.js'
import { DOMINO_STORE_RETRY_DELAYS_MS, type DominoMatchStore, type DominoStoreEffect } from '../src/games/domino/store/index.js'
import { createDominoMatchStore, createDominoMatchStoreForDatabase } from '../src/games/domino/store/dominoMatchStore.js'
import { createIsolatedDominoTestDb, type DominoTestDb } from './dominoTestDb.js'
import { E_BUSY, E_GENERIC, E_IOERR_FSYNC, E_IOERR_WRITE, FaultDb, INSERT_SNAPSHOT, SNAPSHOT_SELECT, UPDATE_SNAPSHOT, isSql, sqliteError } from './dominoTestFaultDb.js'
import { commandOfDecision } from './dominoTestBot.js'
import { FakeClock, FakeScheduler, countingSource, type CountingSource } from './dominoTestRuntime.js'
import { T0, makeRng, seeded } from './dominoTestTable.js'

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
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const canon = (value: unknown): string => JSON.stringify(value)
const count = (raw: DatabaseSync, name: string): number => Number((raw.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n)

// ── Стенд: реален store върху изолирана база, runtime с изкуствен часовник и scheduler ──

type NoteLog = { note: DominoRuntimeNotification; at: number; durableRevision: number | null; state: DominoMatchState | null; resync: boolean | null; deliveryRevision: number | null }
type SpyCall = { kind: 'create' | 'save' | 'resolve'; matchId: string; expectedRevision: number | null; revision: number | null }

type Rig = {
  db: DominoTestDb
  raw: DatabaseSync
  fault: FaultDb
  store: DominoMatchStore
  clock: FakeClock
  scheduler: FakeScheduler
  work: { value: number; cost: number }
  notes: NoteLog[]
  calls: SpyCall[]
  random: CountingSource
  botCalls: { count: number }
  runtime: DominoRuntime
  hooks: { onCall: ((call: SpyCall) => void) | null }
  captureStates: boolean
  stop(): void
}

type RigOptions = { limits?: Partial<DominoRuntimeLimits>; cost?: number; effectsForFinish?: DominoRuntimePersistence['effectsForFinish']; captureStates?: boolean; seed?: number; botStrategyCounter?: boolean }

function openRig(options: RigOptions = {}): Rig {
  const db = createIsolatedDominoTestDb()
  const raw = db.connect()
  const fault = new FaultDb(db.connect())
  const clock = new FakeClock(T0)
  const scheduler = new FakeScheduler(clock)
  const work = { value: 0, cost: options.cost ?? 0 }
  let storeClock = 1_800_000_000_000
  const store = createDominoMatchStoreForDatabase(fault, { now: () => (storeClock += 1), failStop: (error) => { throw error } })
  const seed = options.seed ?? 1
  const random = countingSource(seeded(seed))
  const botCalls = { count: 0 }
  const notes: NoteLog[] = []
  const calls: SpyCall[] = []
  const hooks: Rig['hooks'] = { onCall: null }
  const rig = { db, raw, fault, store, clock, scheduler, work, notes, calls, random, botCalls, hooks, captureStates: options.captureStates ?? true } as Rig
  const persistence: DominoRuntimePersistence = {
    createMatch: (input) => {
      const call: SpyCall = { kind: 'create', matchId: input.snapshot.state.matchId, expectedRevision: null, revision: input.snapshot.revision }
      calls.push(call)
      hooks.onCall?.(call)
      const result = store.createMatch(input as never)
      work.value += work.cost
      return result as never
    },
    saveTransition: (input) => {
      const call: SpyCall = { kind: 'save', matchId: input.snapshot.state.matchId, expectedRevision: input.expectedRevision, revision: input.snapshot.revision }
      calls.push(call)
      hooks.onCall?.(call)
      const result = store.saveTransition(input as never)
      work.value += work.cost
      return result as never
    },
    resolveUnconfirmed: (matchId) => {
      const call: SpyCall = { kind: 'resolve', matchId, expectedRevision: null, revision: null }
      calls.push(call)
      hooks.onCall?.(call)
      const result = store.resolveUnconfirmed(matchId)
      work.value += work.cost
      return result as never
    },
    ...(options.effectsForFinish === undefined ? {} : { effectsForFinish: options.effectsForFinish }),
  }
  const onNotification = (note: DominoRuntimeNotification): void => {
    let durableRevision: number | null = null
    if (note.kind === 'match-updated' || note.kind === 'match-finished' || note.kind === 'match-started' || note.kind === 'command-resolved') {
      const row = raw.prepare('SELECT revision FROM domino_match_snapshots WHERE match_id = ?').get(note.matchId) as { revision: number } | undefined
      durableRevision = row === undefined ? null : Number(row.revision)
    }
    const state = rig.captureStates && note.kind === 'match-updated' ? rig.runtime.getMatchStateCopy(note.matchId) : null
    // Изгледът, който интеграцията ще вземе в момента на уведомлението (публичният): ревизията и флагът `resync`.
    const delivery = (note.kind === 'match-updated' || note.kind === 'command-resolved') && rig.captureStates ? rig.runtime.getDelivery(note.matchId, null) : null
    notes.push({ note, at: clock.value, durableRevision, state, resync: delivery === null ? null : delivery.resync === true, deliveryRevision: delivery === null ? null : delivery.revision })
  }
  const dependencies = {
    clock, scheduler, random, seedSource: seeded(seed + 1), seatRandom: seeded(seed + 2), workClock: () => work.value,
    ...(options.botStrategyCounter === true ? { botStrategy: (view: DominoRoundView) => { botCalls.count += 1; return chooseDominoFallbackBotDecision(view) } } : {}),
  }
  rig.runtime = createDominoRuntimeWithDependencies(dependencies, { onNotification, persistence, ...(options.limits === undefined ? {} : { limits: options.limits }) })
  rig.stop = () => {
    rig.runtime.stop()
    try { store.close() } catch { /* затворен */ }
    db.dispose()
  }
  return rig
}

async function withRig(options: RigOptions, fn: (rig: Rig) => void | Promise<void>): Promise<void> {
  const rig = openRig(options)
  try {
    await fn(rig)
  } finally {
    rig.stop()
  }
}

const PLAYERS2 = ['ann', 'bob']
const PLAYERS4 = ['ann', 'bob', 'cid', 'dan']

function startMatch(rig: Rig, id: string, players: string[] = PLAYERS2, extra: Record<string, unknown> = {}): Extract<ReturnType<DominoRuntime['startMatch']>, { status: 'started' }> {
  const result = rig.runtime.startMatch({ matchId: id, playerIds: players, table: { tableId: `t-${id}`, creatorProfileId: players[0]!, entryFee: 500 }, ...extra })
  if (result.status !== 'started') throw new Error(`start ${id}: ${JSON.stringify(result)}`)
  assertions += 1
  rig.scheduler.runImmediates() // всеки старт е в собствен цикъл на event loop-а (мекият бюджет се подновява)
  return result
}

const stateOf = (rig: Rig, id: string): DominoMatchState => rig.runtime.getMatchStateCopy(id)!
const infoOf = (rig: Rig, id: string): Loose => rig.runtime.getMatchInfo(id)!
const dbRevision = (rig: Rig, id: string): number => Number((rig.raw.prepare('SELECT revision FROM domino_match_snapshots WHERE match_id = ?').get(id) as { revision: number }).revision)
const timingOf = (state: DominoMatchState): Loose => state.timing
const notesOf = (rig: Rig, id: string): NoteLog[] => rig.notes.filter((entry) => 'matchId' in entry.note && entry.note.matchId === id)
const updatesOf = (rig: Rig, id: string): NoteLog[] => notesOf(rig, id).filter((entry) => entry.note.kind === 'match-updated')
const retryDelays = (rig: Rig): number[] => rig.scheduler.pending().map((timer) => timer.delay).sort((a, b) => a - b)

/** Ход на човека на ход (резервното решение на двигателя): [действащ, команда]. */
function humanMove(rig: Rig, id: string): { actor: string; command: Record<string, unknown> } {
  const state = stateOf(rig, id)
  const mover = state.round.currentPlayerId!
  const view = rig.runtime.getDelivery(id, mover)!.view.round as unknown as DominoRoundView
  return { actor: mover, command: commandOfDecision(view, chooseDominoFallbackBotDecision(view), id) }
}

function submitHuman(rig: Rig, id: string): ReturnType<DominoRuntime['submitClientCommand']> {
  const move = humanMove(rig, id)
  return rig.runtime.submitClientCommand(id, move.actor, move.command)
}

/** Напред до първия ход на човек (краят на раздаването). */
function toFirstTurn(rig: Rig, id: string): DominoMatchState {
  rig.scheduler.advanceTo(T0 + 1000)
  rig.scheduler.runImmediates()
  const state = stateOf(rig, id)
  ok(state.timing?.kind === 'turn', 'the first turn has started')
  return state
}

const failAllWrites = (rig: Rig, error: Error = sqliteError(E_IOERR_WRITE)): void => {
  rig.fault.inject(isSql(UPDATE_SNAPSHOT, 'run'), error, { times: 1_000_000 })
}

/** Неясен COMMIT със записан (written) или незаписан (rollback) резултат; по избор — непроверим веднага (четенето на реда е недостъпно). */
function injectUnknownCommit(rig: Rig, written: boolean, unreadable: boolean): { unreadable: ReturnType<FaultDb['inject']> | null } {
  rig.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: written ? 'run-then-throw' : 'rollback-then-throw' })
  const readFault = unreadable ? rig.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 1_000_000 }) : null
  return { unreadable: readFault }
}

/** Придвижва времето на малки стъпки, докато мачът е в зададеното състояние на записа (или до лимита). */
function advanceUntilPersistence(rig: Rig, id: string, wanted: string, stepMs = 250, limit = 400): void {
  for (let step = 0; step < limit; step += 1) {
    if (infoOf(rig, id).persistence.state === wanted) return
    rig.scheduler.advanceBy(stepMs)
    rig.scheduler.runImmediates()
  }
  throw new Error(`${id}: persistence did not reach ${wanted}; now ${JSON.stringify(infoOf(rig, id).persistence)}`)
}

const accepted = (result: { status: string }, message: string): void => { assertions += 1; assert.equal(result.status, 'accepted', `${message}: ${JSON.stringify(result)}`) }
const rejectedWith = (result: { status: string; reason?: string }, reason: string, message: string): void => {
  assertions += 1
  assert.ok(result.status === 'rejected' && result.reason === reason, `${message}: expected rejected/${reason}, got ${JSON.stringify(result)}`)
}
/** Неясен COMMIT на клиентска команда: НЕ е окончателен отказ — `pending` (изходът идва с `command-resolved`). */
const pendingFor = (result: { status: string; matchId?: string }, matchId: string, message: string): void => {
  assertions += 1
  assert.ok(result.status === 'pending' && result.matchId === matchId, `${message}: expected pending, got ${JSON.stringify(result)}`)
}
const resolvedOf = (rig: Rig, id: string): NoteLog[] => notesOf(rig, id).filter((entry) => entry.note.kind === 'command-resolved')

// ── [1] Редът ───────────────────────────────────────────────────────────────

await check('[1] редът: трайният запис е ПРЕДИ подмяната в паметта, потвърждението, уведомленията и следващия таймер — при всички видове преход', async () => {
  const coverage = { clientActions: new Set<string>(), systemActions: new Set<string>(), eventTypes: new Set<string>(), leaves: 0, resumes: 0, finishes: 0, creates: 0, saves: 0 }
  for (const [index, players] of [PLAYERS4, PLAYERS4, PLAYERS2, PLAYERS4, PLAYERS2].entries()) {
    await withRig({ seed: 100 + index, captureStates: false }, (rig) => {
      const id = `ord-${index}`
      const lastJson = new Map<string, string>()
      let clientTimerBefore: unknown = undefined
      let clientTimersCreated = -1
      rig.hooks.onCall = (call) => {
        if (call.kind === 'create') {
          // Старт: мачът още не е регистриран, няма уведомление и няма таймер.
          eq(rig.runtime.getMatchInfo(call.matchId), null, 'create: not registered before the write')
          eq(rig.notes.filter((entry) => 'matchId' in entry.note && entry.note.matchId === call.matchId).length, 0, 'create: no notification before the write')
          eq(rig.scheduler.pending().length, 0, 'create: no timer before the write')
          coverage.creates += 1
          return
        }
        if (call.kind !== 'save') return
        coverage.saves += 1
        const info = infoOf(rig, call.matchId)
        eq(info.revision, call.expectedRevision, 'the active revision is still the old one')
        eq(dbRevision(rig, call.matchId), call.expectedRevision, 'the durable revision is still the old one')
        eq(canon(stateOf(rig, call.matchId)), lastJson.get(call.matchId), 'the candidate is not the active state')
        const published = notesOf(rig, call.matchId).filter((entry) => entry.note.kind === 'match-updated').map((entry) => (entry.note as Loose).revision as number)
        ok(published.every((revision) => revision <= info.revision), 'no notification is ahead of the active revision')
        if (clientTimersCreated >= 0) {
          eq(rig.scheduler.timers.length, clientTimersCreated, 'client: no timer was armed for the candidate')
          eq(info.timer, clientTimerBefore, 'client: the game timer is still the old one')
        } else eq(info.timer, null, 'system: the due timer was consumed and no new one is armed yet')
      }
      const track = (): void => { lastJson.set(id, canon(stateOf(rig, id))) }
      startMatch(rig, id, players, { targetScore: 30 })
      track()
      const rng = makeRng(index + 7)
      for (let guard = 0; guard < 6000 && stateOf(rig, id).phase !== 'finished'; guard += 1) {
        const state = stateOf(rig, id)
        const actives = state.playerOrder.filter((player) => state.statuses[player] === 'active')
        const replacedIdle = actives.filter((player) => state.control[player] === 'bot' && player !== state.round.currentPlayerId)
        const roll = rng()
        const before = notesOf(rig, id).length
        const humanTurn = state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human'
        clientTimersCreated = -1
        if (roll < 0.01 && actives.length > 1) {
          const who = actives[Math.floor(rng() * actives.length)]!
          clientTimerBefore = infoOf(rig, id).timer
          clientTimersCreated = rig.scheduler.timers.length
          accepted(rig.runtime.submitClientCommand(id, who, { type: 'leave', matchId: id, playerId: who }), 'leave')
          coverage.leaves += 1
        } else if (roll < 0.07 && replacedIdle.length > 0) {
          const who = replacedIdle[0]!
          clientTimerBefore = infoOf(rig, id).timer
          clientTimersCreated = rig.scheduler.timers.length
          accepted(rig.runtime.submitClientCommand(id, who, { type: 'resume', matchId: id, playerId: who, controlEpoch: state.controlEpoch[who] }), 'resume')
          coverage.resumes += 1
        } else if (humanTurn && rng() > 0.1 && timingOf(state).deadlineAt - rig.clock.value > 3) {
          rig.scheduler.advanceBy(1 + Math.floor(rng() * Math.min(timingOf(state).deadlineAt - rig.clock.value - 2, 3000)))
          clientTimerBefore = infoOf(rig, id).timer
          clientTimersCreated = rig.scheduler.timers.length
          accepted(submitHuman(rig, id), 'human move')
        } else {
          const timer = infoOf(rig, id).timer
          rig.scheduler.advanceTo(Math.max(rig.clock.value, timer!.dueAt))
        }
        clientTimersCreated = -1
        rig.scheduler.runImmediates()
        track()
        for (const entry of notesOf(rig, id).slice(before)) {
          if (entry.note.kind === 'match-updated') (entry.note.trigger === 'client' ? coverage.clientActions : coverage.systemActions).add(entry.note.action)
          if (entry.note.kind === 'match-finished') coverage.finishes += 1
          // Уведомлението е СЛЕД записа: базата вече е на тази ревизия (за край — резултатът и outbox също).
          if (entry.note.kind === 'match-updated') eq(entry.durableRevision, entry.note.revision, 'the notification follows the commit')
        }
        const delivery = rig.runtime.getDelivery(id, null)
        for (const event of delivery?.events ?? []) coverage.eventTypes.add((event as Loose).type)
      }
      eq(stateOf(rig, id).phase, 'finished')
      const finishNote = notesOf(rig, id).find((entry) => entry.note.kind === 'match-finished')!
      eq(finishNote.durableRevision, infoOf(rig, id).revision)
      eq((rig.raw.prepare('SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = ?').get(id) as Loose).n, 1, 'the result is durable before match-finished')
      eq((rig.raw.prepare('SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = ?').get(id) as Loose).n, 1)
      const audit = rig.store.auditStore()
      ok(audit.status === 'ok' && audit.value.ok, `audit ${JSON.stringify(audit)}`)
    })
  }
  console.log(`        покритие: клиентски ${[...coverage.clientActions].join(',')}; системни ${[...coverage.systemActions].join(',')}; напускания ${coverage.leaves}, връщания ${coverage.resumes}, краища ${coverage.finishes}, записи ${coverage.saves}; събития ${[...coverage.eventTypes].join(',')}`)
  for (const action of ['deal-end', 'turn-timeout', 'bot-act', 'start-next-round']) ok(coverage.systemActions.has(action), `system ${action}`)
  ok(coverage.clientActions.has('client-command'), 'client commands')
  ok(coverage.leaves > 0 && coverage.resumes > 0 && coverage.finishes === 5 && coverage.creates === 5, `coverage ${JSON.stringify({ ...coverage, clientActions: 0, systemActions: 0, eventTypes: 0 })}`)
  ok(coverage.eventTypes.has('turn-passed'), 'an automatic pass was persisted')
  ok(coverage.eventTypes.has('tile-drawn'), 'a draw was persisted')
})

// ── [2] Неуспешен запис ─────────────────────────────────────────────────────

await check('[2] неуспешен запис: кандидатът не става активен; server-unavailable; неблокиращи повторения с backoff; безопасно повторение', async () => {
  // Клиентска команда.
  await withRig({}, (rig) => {
    const id = 'f-client'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    const revision = infoOf(rig, id).revision
    const notesBefore = rig.notes.length
    const timerBefore = infoOf(rig, id).timer
    failAllWrites(rig, sqliteError(E_BUSY))
    const move = humanMove(rig, id)
    rejectedWith(rig.runtime.submitClientCommand(id, move.actor, move.command), 'server-unavailable', 'BUSY')
    eq(infoOf(rig, id).revision, revision)
    eq(canon(stateOf(rig, id)), canon(first), 'the candidate did not become the active state')
    eq(rig.notes.length, notesBefore, 'no notification')
    eq(dbRevision(rig, id), revision)
    ok(timerBefore !== null && infoOf(rig, id).timer === null, 'the game timer is replaced by the retry timer')
    eq(infoOf(rig, id).persistence.state, 'blocked')
    eq(infoOf(rig, id).persistence.retryScheduled, true)
    eq(retryDelays(rig), [500])
    const delivery = rig.runtime.getDelivery(id, move.actor)!
    eq(delivery.revision, revision, 'the clients still see the last durable state')
    // Повторение на командата, докато базата е недостъпна → пак server-unavailable; нищо не се променя.
    rejectedWith(rig.runtime.submitClientCommand(id, move.actor, move.command), 'server-unavailable', 'still unavailable')
    eq(infoOf(rig, id).revision, revision)
    // След възстановяване същата команда минава ТОЧНО веднъж.
    rig.fault.clear()
    accepted(rig.runtime.submitClientCommand(id, move.actor, move.command), 'the retry after recovery')
    eq(infoOf(rig, id).revision, revision + 1, 'no outage time to compensate (same instant) — one transition')
    eq(infoOf(rig, id).persistence.state, 'ok')
    eq(dbRevision(rig, id), revision + 1)
    rejectedWith(rig.runtime.submitClientCommand(id, move.actor, move.command), move.command.type === 'place' ? 'duplicate-command' : 'duplicate-command', 'a repeated command after a lost confirmation is not applied again')
    eq(infoOf(rig, id).revision, revision + 1)
  })
  // Системно действие (изтичане на хода): повторения с backoff, после изпълнение веднъж.
  await withRig({}, (rig) => {
    const id = 'f-system'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    const revision = infoOf(rig, id).revision
    const deadline = timingOf(first).deadlineAt as number
    failAllWrites(rig)
    rig.scheduler.advanceTo(deadline)
    eq(infoOf(rig, id).revision, revision, 'the timeout was not accepted without a durable write')
    eq(stateOf(rig, id).control[first.round.currentPlayerId!], 'human', 'no bot takeover without a durable write')
    eq(infoOf(rig, id).persistence.state, 'blocked')
    // График на повторенията: 0,5 → 1 → 2 → 4 → 8 → 15 → 15 (всеки опит е неблокиращ и неуспешен).
    const observed: number[] = [...retryDelays(rig)]
    for (let step = 0; step < 6; step += 1) {
      const timer = rig.scheduler.pending()[0]!
      rig.scheduler.advanceTo(timer.at)
      rig.scheduler.runImmediates()
      observed.push(...retryDelays(rig))
    }
    eq(observed, [500, 1000, 2000, 4000, 8000, 15000, 15000])
    eq(infoOf(rig, id).persistence.attempts, 7)
    eq(infoOf(rig, id).revision, revision)
    ok(rig.runtime.getStats().persistNotWritten >= 7)
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 1000, 60)
    // Времето е компенсирано; ходът на човека е продължен със същия оставащ срок, ботът още не е заместил.
    eq(updatesOf(rig, id).filter((entry) => (entry.note as Loose).action === 'infrastructure-pause').length, 1, 'one compensation transition')
    ok(infoOf(rig, id).revision >= revision + 1)
    eq(rig.runtime.getStats().retryTimers, infoOf(rig, id).persistence.retryScheduled ? 1 : 0)
  })
  // Резервният график е същият като на store-а.
  eq([...DOMINO_RUNTIME_PERSIST_RETRY_DELAYS_MS], [...DOMINO_STORE_RETRY_DELAYS_MS], 'the runtime and the store use the same backoff schedule')
})

// ── [3] Неясен COMMIT ───────────────────────────────────────────────────────

await check('[3] неясен COMMIT: точният кандидат; блокира само мача; автоматична проверка; записан → точно веднъж; незаписан → без нови случайни решения', async () => {
  // Клиентска команда: записан → приема се точно веднъж.
  await withRig({}, (rig) => {
    const id = 'u-client-written'
    startMatch(rig, id)
    toFirstTurn(rig, id)
    const revision = infoOf(rig, id).revision
    const move = humanMove(rig, id)
    injectUnknownCommit(rig, true, true)
    pendingFor(rig.runtime.submitClientCommand(id, move.actor, move.command), id, 'unclear COMMIT is NOT a final refusal')
    eq(resolvedOf(rig, id).length, 0, 'no final answer before the proof')
    eq(infoOf(rig, id).persistence.state, 'unconfirmed')
    eq(rig.store.hasUnconfirmed(id), true, 'the store keeps the exact candidate')
    eq(infoOf(rig, id).revision, revision, 'the candidate is not active before the proof')
    eq(dbRevision(rig, id), revision + 1, 'the row IS written (the proof is what is missing)')
    // Други преходи на този мач са блокирани (команда от друг играч, повторение на същата).
    rejectedWith(rig.runtime.submitClientCommand(id, move.actor, move.command), 'server-unavailable', 'the same command while unconfirmed')
    const other = stateOf(rig, id).playerOrder.find((player) => player !== move.actor)!
    rejectedWith(rig.runtime.submitClientCommand(id, other, { type: 'leave', matchId: id, playerId: other }), 'server-unavailable', 'another command while unconfirmed')
    eq(infoOf(rig, id).revision, revision)
    eq(rig.notes.filter((entry) => entry.note.kind === 'match-updated' && (entry.note as Loose).revision === revision + 1).length, 0, 'nothing published yet')
    // Проверката е автоматична: след разрешаване на четенето и първото повторение кандидатът се приема.
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 80)
    const clientNotes = updatesOf(rig, id).filter((entry) => (entry.note as Loose).trigger === 'client')
    eq(clientNotes.length, 1, 'the candidate was applied exactly once')
    eq((clientNotes[0]!.note as Loose).revision, revision + 1)
    eq(resolvedOf(rig, id).length, 1, 'the final answer arrives exactly once')
    eq(dbRevision(rig, id), infoOf(rig, id).revision, 'memory = durable')
    eq(rig.store.hasUnconfirmed(id), false)
    const stats = rig.runtime.getStats()
    eq([stats.persistUnknown, stats.persistResolvedWritten], [1, 1])
  })
  // Клиентска команда: НЕзаписан → отхвърля се; клиентът повтаря.
  await withRig({}, (rig) => {
    const id = 'u-client-not-written'
    startMatch(rig, id)
    toFirstTurn(rig, id)
    const revision = infoOf(rig, id).revision
    const move = humanMove(rig, id)
    injectUnknownCommit(rig, false, true)
    pendingFor(rig.runtime.submitClientCommand(id, move.actor, move.command), id, 'unclear COMMIT, not written (yet unproven)')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 80)
    ok(updatesOf(rig, id).every((entry) => (entry.note as Loose).trigger !== 'client'), 'the client candidate was NOT applied')
    eq(resolvedOf(rig, id).map((entry) => (entry.note as Loose).outcome), ['rejected'], 'the final refusal arrives only after the proof')
    eq(rig.runtime.getStats().persistResolvedNotWritten, 1)
    accepted(rig.runtime.submitClientCommand(id, move.actor, move.command), 'the client repeats the command')
    ok(infoOf(rig, id).revision > revision)
  })
  // Системно действие с неясен COMMIT: стратегията на бота се вика точно веднъж.
  await withRig({ botStrategyCounter: true }, (rig) => {
    const id = 'u-bot'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    rig.scheduler.advanceTo(timingOf(first).deadlineAt) // изтичане: ботът поема и довършва хода
    eq(rig.botCalls.count >= 1, true)
    const botAfterTimeout = rig.botCalls.count
    eq(stateOf(rig, id).control[first.round.currentPlayerId!], 'bot')
    // Следващият ход е на човека; ходът му предава реда на бота (бот-ход със срок на бота).
    accepted(submitHuman(rig, id), 'the other player moves')
    const botTurn = stateOf(rig, id)
    const due = getDominoNextDueAction(botTurn)!
    eq(due.kind, 'bot-act')
    const revision = infoOf(rig, id).revision
    injectUnknownCommit(rig, true, true)
    rig.scheduler.advanceTo(due.dueAt)
    eq(infoOf(rig, id).persistence.state, 'unconfirmed')
    eq(infoOf(rig, id).revision, revision, 'the bot action is not active yet')
    const callsAfterAttempt = rig.botCalls.count
    ok(callsAfterAttempt > botAfterTimeout, 'the strategy ran once for the candidate')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 80)
    eq(rig.botCalls.count, callsAfterAttempt, 'the written candidate is adopted WITHOUT running the strategy again')
    eq(updatesOf(rig, id).filter((entry) => (entry.note as Loose).action === 'bot-act' && (entry.note as Loose).revision === revision + 1).length, 1)
    eq(dbRevision(rig, id), infoOf(rig, id).revision)
  })
  // Нов рунд с неясен COMMIT, който не е записан: същите случайни решения (повторение на тегленията).
  const reference = openRig({ seed: 7 })
  let referenceHands: string
  try {
    startMatch(reference, 'nr', PLAYERS2, { targetScore: 1000 })
    for (let guard = 0; guard < 6000 && stateOf(reference, 'nr').roundNo === 1; guard += 1) {
      const state = stateOf(reference, 'nr')
      if (state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') accepted(submitHuman(reference, 'nr'), 'human')
      else reference.scheduler.advanceTo(Math.max(reference.clock.value, infoOf(reference, 'nr').timer!.dueAt))
      reference.scheduler.runImmediates()
    }
    reference.scheduler.advanceTo(reference.clock.value + 5000) // след паузата
    eq(stateOf(reference, 'nr').roundNo, 2)
    referenceHands = canon(updatesOf(reference, 'nr').find((entry) => (entry.note as Loose).action === 'start-next-round')!.state!.round.hands)
  } finally { reference.stop() }
  await withRig({ seed: 7 }, (rig) => {
    const id = 'nr'
    startMatch(rig, id, PLAYERS2, { targetScore: 1000 })
    let injected = false
    for (let guard = 0; guard < 6000 && stateOf(rig, id).roundNo === 1; guard += 1) {
      const state = stateOf(rig, id)
      if (state.phase === 'round-pause' && !injected) {
        injected = true
        // Първият опит за нов рунд: неясен COMMIT без запис и непроверим веднага.
        injectUnknownCommit(rig, false, true)
      }
      if (state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') accepted(submitHuman(rig, id), 'human')
      else rig.scheduler.advanceTo(Math.max(rig.clock.value, infoOf(rig, id).timer?.dueAt ?? rig.clock.value + 250))
      rig.scheduler.runImmediates()
      if (injected) break
    }
    rig.scheduler.advanceBy(6000)
    ok(infoOf(rig, id).persistence.state === 'unconfirmed' || stateOf(rig, id).roundNo === 1, 'the first attempt of the new round was unclear')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 500, 80)
    rig.scheduler.advanceBy(8000)
    rig.scheduler.runImmediates()
    eq(stateOf(rig, id).roundNo, 2)
    eq(canon(updatesOf(rig, id).find((entry) => (entry.note as Loose).action === 'start-next-round')!.state!.round.hands), referenceHands, 'the new deal equals the one of the run without failures — the random decisions were NOT regenerated')
    eq(rig.random.calls, reference.random.calls, 'the same number of random draws as the run without failures')
  })
  // Край на мача с неясен COMMIT: точно един краен резултат, outbox и match-finished.
  await withRig({}, (rig) => {
    const id = 'u-finish'
    startMatch(rig, id, PLAYERS2, { targetScore: 1 })
    let armed = false
    for (let guard = 0; guard < 6000; guard += 1) {
      const state = stateOf(rig, id)
      if (state.phase === 'finished' || infoOf(rig, id).persistence.state === 'unconfirmed') break
      const human = state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human'
      if (human) {
        // Последният ход на мача е този, който го приключва: армираме неясния COMMIT за всеки ход — само приключващият създава резултат.
        if (!armed) { injectUnknownCommit(rig, true, true); armed = true }
        const result = submitHuman(rig, id)
        if (result.status === 'rejected') break
        if (infoOf(rig, id).persistence.state === 'unconfirmed') break
        rig.fault.clear(); armed = false
      } else rig.scheduler.advanceTo(Math.max(rig.clock.value, infoOf(rig, id).timer?.dueAt ?? rig.clock.value + 250))
      rig.scheduler.runImmediates()
    }
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 80)
    for (let guard = 0; guard < 6000 && stateOf(rig, id).phase !== 'finished'; guard += 1) {
      const state = stateOf(rig, id)
      if (state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') submitHuman(rig, id)
      else rig.scheduler.advanceTo(Math.max(rig.clock.value, infoOf(rig, id).timer?.dueAt ?? rig.clock.value + 250))
      rig.scheduler.runImmediates()
    }
    eq(stateOf(rig, id).phase, 'finished')
    eq(notesOf(rig, id).filter((entry) => entry.note.kind === 'match-finished').length, 1, 'match-finished exactly once')
    eq((rig.raw.prepare('SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = ?').get(id) as Loose).n, 1)
    eq((rig.raw.prepare('SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = ?').get(id) as Loose).n, 1)
  })
  // Продължително неясен резултат: мачът е блокиран, другите мачове — не; няма анулиране.
  await withRig({}, (rig) => {
    startMatch(rig, 'iso-a')
    startMatch(rig, 'iso-b', ['cid', 'dan'])
    toFirstTurn(rig, 'iso-a')
    const move = humanMove(rig, 'iso-a')
    injectUnknownCommit(rig, true, true)
    pendingFor(rig.runtime.submitClientCommand('iso-a', move.actor, move.command), 'iso-a', 'a is unconfirmed')
    // Мач b продължава (повторните опити на a са отделно); четенето на ред остава недостъпно само докато е вкарано.
    rig.fault.clear()
    const readFault = rig.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 1_000_000 })
    accepted(submitHuman(rig, 'iso-b'), 'b is not blocked by a')
    for (let round = 0; round < 5; round += 1) { rig.scheduler.advanceBy(16_000); rig.scheduler.runImmediates() }
    eq(infoOf(rig, 'iso-a').persistence.state, 'unconfirmed', 'a stays unconfirmed while the proof is impossible')
    ok(infoOf(rig, 'iso-a').persistence.attempts >= 4, 'the retries back off')
    eq(stateOf(rig, 'iso-a').phase, 'round-active', 'a was not cancelled or finished because of a temporary failure')
    eq((rig.raw.prepare("SELECT match_status FROM domino_match_snapshots WHERE match_id = 'iso-a'").get() as Loose).match_status, 'in-progress')
    readFault.remaining = 0
    advanceUntilPersistence(rig, 'iso-a', 'ok', 1000, 60)
    eq(rig.runtime.getStats().unconfirmedMatches, 0)
  })
})

// ── [3в] Семантика на клиентската команда при неясен COMMIT ─────────────────

await check('[3в] неясен COMMIT на клиентска команда: без окончателен отказ преди доказателството; записан → точно веднъж и resync; незаписан → без по-късно изпълнение; системно → безопасно автоматично повторение', async () => {
  // (а) Записан: `pending`, после точно един `command-resolved: accepted`; изгледът е `resync` и актуален; повторната команда не се изпълнява втори път.
  await withRig({}, (rig) => {
    const id = 'p-written'
    startMatch(rig, id)
    toFirstTurn(rig, id)
    const revision = infoOf(rig, id).revision
    const move = humanMove(rig, id)
    injectUnknownCommit(rig, true, true)
    const first = rig.runtime.submitClientCommand(id, move.actor, move.command)
    pendingFor(first, id, 'the first answer is pending, not a refusal')
    eq(Object.keys(first).sort(), ['matchId', 'status'], 'pending carries no reason and no revision')
    eq(resolvedOf(rig, id).length, 0, 'no final answer before the proof')
    eq(infoOf(rig, id).revision, revision, 'the candidate is not active before the proof')
    // Докато проверката е невъзможна, повторената команда не е опитана → окончателен отказ САМО за нея; кандидатът остава един.
    rejectedWith(rig.runtime.submitClientCommand(id, move.actor, move.command), 'server-unavailable', 'a repeat while unproven was never attempted')
    eq(resolvedOf(rig, id).length, 0, 'the refusal of the repeat does not resolve the pending command')
    eq(rig.store.hasUnconfirmed(id), true)
    // Проверката вече е възможна; повторението пристига в същия момент (без изтичане на време → без компенсация).
    rig.fault.clear()
    const repeat = rig.runtime.submitClientCommand(id, move.actor, move.command)
    ok(repeat.status === 'rejected', `the repeat after the proof is evaluated against the NEW state and is not applied twice: ${JSON.stringify(repeat)}`)
    const clientUpdates = updatesOf(rig, id).filter((entry) => (entry.note as Loose).trigger === 'client')
    eq(clientUpdates.length, 1, 'the candidate was applied exactly once')
    const update = clientUpdates[0]!
    eq((update.note as Loose).revision, revision + 1)
    eq(update.resync, true, 'the written candidate is delivered as a resync view')
    eq(update.deliveryRevision, revision + 1, 'the delivered view is the current one')
    eq(update.durableRevision, revision + 1, 'durable before it was published')
    const resolved = resolvedOf(rig, id)
    eq(resolved.length, 1, 'the final answer arrives exactly once')
    eq(resolved.map((entry) => entry.note), [{ kind: 'command-resolved', matchId: id, instance: (resolved[0]!.note as Loose).instance, actorId: move.actor, revision: revision + 1, outcome: 'accepted' }])
    ok(rig.notes.indexOf(update) < rig.notes.indexOf(resolved[0]!), 'the state update precedes the final answer')
    const view = rig.runtime.getDelivery(id, move.actor)!
    eq([view.revision, view.resync], [revision + 1, true], 'the actor can fetch the actual state')
    // Периодът до проверката се компенсира веднъж; повече никакви клиентски преходи.
    advanceUntilPersistence(rig, id, 'ok', 250, 80)
    rig.scheduler.advanceBy(1000)
    eq(updatesOf(rig, id).filter((entry) => (entry.note as Loose).trigger === 'client').length, 1)
    eq(resolvedOf(rig, id).length, 1)
    eq(dbRevision(rig, id), infoOf(rig, id).revision, 'memory = durable')
  })
  // (б) Доказано незаписан: `pending`, после точно един `rejected`; командата НИКОГА не се изпълнява по-късно; нов опит изисква ново действие.
  await withRig({}, (rig) => {
    const id = 'p-not-written'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    const revision = infoOf(rig, id).revision
    const move = humanMove(rig, id)
    injectUnknownCommit(rig, false, true)
    pendingFor(rig.runtime.submitClientCommand(id, move.actor, move.command), id, 'not written, still unproven')
    // Дълго неясно: нито отказ, нито изпълнение; игровият срок е замразен.
    rig.scheduler.advanceBy(90_000)
    eq(resolvedOf(rig, id).length, 0, 'still no final answer while the proof is impossible')
    eq(canon(stateOf(rig, id)), canon(first), 'nothing changed')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 80)
    eq(resolvedOf(rig, id).map((entry) => (entry.note as Loose).outcome), ['rejected'], 'exactly one final refusal, after the proof')
    eq((resolvedOf(rig, id)[0]!.note as Loose).reason, 'server-unavailable')
    eq((resolvedOf(rig, id)[0]!.note as Loose).actorId, move.actor)
    // Не се изпълнява по-късно: нито при компенсацията, нито с времето.
    rig.scheduler.advanceBy(5000)
    rig.scheduler.runImmediates()
    ok(updatesOf(rig, id).every((entry) => (entry.note as Loose).trigger !== 'client'), 'the refused command was NOT executed later')
    eq(rig.runtime.getStats().clientAccepted, 0)
    // Ново действие на играча → приема се (и само тогава).
    const afterRevision = infoOf(rig, id).revision
    ok(afterRevision >= revision)
    accepted(rig.runtime.submitClientCommand(id, move.actor, move.command), 'the player acts anew')
    eq(updatesOf(rig, id).filter((entry) => (entry.note as Loose).trigger === 'client').length, 1)
    eq(resolvedOf(rig, id).length, 1, 'a normal accepted command has no separate final answer')
  })
  // (в) Сигурно незаписан (BUSY/IO преди COMMIT): окончателен отказ веднага; без `command-resolved`.
  await withRig({}, (rig) => {
    const id = 'p-certain'
    startMatch(rig, id)
    toFirstTurn(rig, id)
    const move = humanMove(rig, id)
    failAllWrites(rig)
    rejectedWith(rig.runtime.submitClientCommand(id, move.actor, move.command), 'server-unavailable', 'certainly not written → final refusal at once')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 80)
    eq(resolvedOf(rig, id).length, 0, 'no separate final answer for a final refusal')
    ok(updatesOf(rig, id).every((entry) => (entry.note as Loose).trigger !== 'client'))
  })
  // (г) Системно действие с неясен COMMIT: безопасно автоматично повторение, без `command-resolved`.
  await withRig({ botStrategyCounter: true }, (rig) => {
    const id = 'p-system'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    injectUnknownCommit(rig, false, true)
    rig.scheduler.advanceTo(timingOf(first).deadlineAt) // изтичане на срока → системно действие с неясен COMMIT (не е записано)
    eq(infoOf(rig, id).persistence.state, 'unconfirmed')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 80)
    rig.scheduler.advanceBy(2000)
    rig.scheduler.runImmediates()
    eq(updatesOf(rig, id).filter((entry) => (entry.note as Loose).action === 'turn-timeout').length, 1, 'the system action was re-derived and applied exactly once')
    eq(resolvedOf(rig, id).length, 0, 'system actions have no client answer')
    eq(dbRevision(rig, id), infoOf(rig, id).revision)
  })
})

// ── [4] Реален BUSY ─────────────────────────────────────────────────────────

await check('[4] реален чужд lock: без синхронно чакане, повторения, възстановяване', async () => {
  await withRig({}, (rig) => {
    const id = 'busy'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    const revision = infoOf(rig, id).revision
    const holder = rig.db.connect()
    holder.exec('BEGIN IMMEDIATE')
    try {
      const move = humanMove(rig, id)
      const started = performance.now()
      rejectedWith(rig.runtime.submitClientCommand(id, move.actor, move.command), 'server-unavailable', 'a foreign write lock')
      const elapsed = performance.now() - started
      ok(elapsed < 100, `no synchronous waiting: ${elapsed.toFixed(1)} ms`)
      eq(Number(((rig.fault).real.prepare('PRAGMA busy_timeout').get() as Loose).timeout), 0, 'busy_timeout is 0')
      eq(infoOf(rig, id).revision, revision)
      eq(canon(stateOf(rig, id)), canon(first))
      // Системното действие също не чака.
      const dueAt = timingOf(first).deadlineAt as number
      const timed = performance.now()
      rig.scheduler.advanceTo(dueAt)
      ok(performance.now() - timed < 200, 'the due action did not wait for the lock')
      eq(infoOf(rig, id).persistence.state, 'blocked')
      eq(stateOf(rig, id).control[first.round.currentPlayerId!], 'human', 'no takeover while the lock is held')
    } finally { holder.exec('ROLLBACK') }
    advanceUntilPersistence(rig, id, 'ok', 500, 80)
    // След освобождаването: компенсирано време; изтеклият човешки срок (замразен от първия опит) се изпълнява веднага след компенсацията.
    rig.scheduler.advanceBy(3000)
    rig.scheduler.runImmediates()
    eq(infoOf(rig, id).persistence.state, 'ok')
    eq(dbRevision(rig, id), infoOf(rig, id).revision)
    ok(rig.runtime.getStats().compensations >= 1)
  })
})

await check('[4б] събуждане: първият доказан успешен запис събужда останалите блокирани мачове — те не чакат до 15 s backoff', async () => {
  await withRig({}, (rig) => {
    startMatch(rig, 'wa', ['w1', 'w2'])
    startMatch(rig, 'wb', ['w3', 'w4'])
    toFirstTurn(rig, 'wa')
    failAllWrites(rig)
    const moveA = humanMove(rig, 'wa')
    const moveB = humanMove(rig, 'wb')
    rejectedWith(rig.runtime.submitClientCommand('wa', moveA.actor, moveA.command), 'server-unavailable', 'a is blocked')
    rejectedWith(rig.runtime.submitClientCommand('wb', moveB.actor, moveB.command), 'server-unavailable', 'b is blocked')
    rig.scheduler.advanceBy(9000) // backoff-ът расте: 0,5 → 1 → 2 → 4 s
    ok(infoOf(rig, 'wb').persistence.attempts >= 4, 'the backoff has grown')
    ok(retryDelays(rig).at(-1)! >= 4000, 'the next retry of b is seconds away')
    rig.fault.clear()
    accepted(rig.runtime.submitClientCommand('wa', moveA.actor, moveA.command), 'a recovers through its own command')
    eq(infoOf(rig, 'wa').persistence.state, 'ok')
    rig.scheduler.advanceBy(1)
    rig.scheduler.runImmediates()
    eq(infoOf(rig, 'wb').persistence.state, 'ok', 'b was woken by the first proven write and does not wait for the 4 s backoff')
    ok(rig.runtime.getStats().persistWakeups >= 1)
    eq(rig.runtime.getStats().retryTimers, 0)
    // Без нужда от събуждане (няма блокирани мачове) бройчикът не расте.
    const wakeups = rig.runtime.getStats().persistWakeups
    accepted(rig.runtime.submitClientCommand('wb', moveB.actor, moveB.command), 'b continues')
    eq(rig.runtime.getStats().persistWakeups, wakeups)
  })
})

// ── [5] Игровото време ──────────────────────────────────────────────────────

/** Компенсацията е точно изместване на всички игрови времена с продължителността на блокирането: оракул върху състоянието преди и след. */
function compensationOracle(rig: Rig, id: string, before: DominoMatchState, blockedSince: number): { at: number; shift: number; after: DominoMatchState } {
  const comp = updatesOf(rig, id).filter((entry) => (entry.note as Loose).action === 'infrastructure-pause').at(-1)
  ok(comp !== undefined && comp.state !== null, 'a compensation transition exists')
  const shift = comp!.at - blockedSince
  eq(canon(comp!.state), canon(shiftDominoMatchTime(before, shift)), 'the compensation is exactly the shift of all game times by the blocked duration')
  const delivery = rig.runtime.getDelivery(id, null)!
  ok(delivery.resync === true || (delivery.revision > (comp!.note as Loose).revision), 'the compensation revision is delivered as a full view (resync)')
  return { at: comp!.at, shift, after: comp!.state! }
}

await check('[5] игровото време при блокиран запис: замразяване и компенсация — без неправомерен бот и без нов пълен срок', async () => {
  // S1: човекът опитва навреме, блокирането продължава и след срока → срокът се измества, оставащото време се запазва.
  await withRig({}, (rig) => {
    const id = 's1'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    const mover = first.round.currentPlayerId!
    const deadline = timingOf(first).deadlineAt as number
    rig.scheduler.advanceTo(deadline - 5000)
    const blockedAt = rig.clock.value
    failAllWrites(rig)
    const move = humanMove(rig, id)
    rejectedWith(rig.runtime.submitClientCommand(id, move.actor, move.command), 'server-unavailable', 'the human tries in time')
    eq(infoOf(rig, id).persistence.blockedSince, blockedAt)
    rig.scheduler.advanceTo(deadline + 3000)
    eq(stateOf(rig, id).control[mover], 'human', 'no bot takeover although the original deadline has passed')
    eq(canon(stateOf(rig, id)), canon(first), 'nothing changed during the outage')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 400)
    const oracle = compensationOracle(rig, id, first, blockedAt)
    const after = stateOf(rig, id)
    eq(timingOf(after).deadlineAt, deadline + oracle.shift)
    eq(timingOf(after).deadlineAt - oracle.at, 5000, 'the remaining time (5000 ms) is preserved — neither lost nor renewed to 15000')
    eq(after.control[mover], 'human')
    // Човекът още може да играе в оставащото време; без компенсация ходът би бил закъснял.
    rig.scheduler.advanceTo(oracle.at + 4000)
    accepted(rig.runtime.submitClientCommand(id, move.actor, move.command), 'the human acts in the remaining time')
    eq(rig.runtime.getStats().compensations, 1)
  })
  // S2: срокът изтича по време на блокирането (първият неуспешен опит е самото изтичане) → ботът поема СЛЕД компенсацията.
  await withRig({}, (rig) => {
    const id = 's2'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    const mover = first.round.currentPlayerId!
    const deadline = timingOf(first).deadlineAt as number
    failAllWrites(rig)
    rig.scheduler.advanceTo(deadline + 7000)
    eq(infoOf(rig, id).persistence.blockedSince, deadline, 'the freeze starts at the first failed attempt (the expiry itself)')
    eq(stateOf(rig, id).control[mover], 'human', 'no takeover without a durable write')
    // Човек, който пише в блокирания мач: server-unavailable, не turn-expired.
    const move = humanMove(rig, id)
    rejectedWith(rig.runtime.submitClientCommand(id, move.actor, move.command), 'server-unavailable', 'a command during the outage')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 400)
    const oracle = compensationOracle(rig, id, first, deadline)
    ok(oracle.shift >= 7000)
    rig.scheduler.advanceBy(10)
    rig.scheduler.runImmediates()
    // Срокът е изтекъл ПРЕДИ блокирането → заместването е оправдано, но е след компенсацията (отделен преход).
    eq(stateOf(rig, id).control[mover], 'bot', 'the takeover happens right after the compensation')
    const actions = updatesOf(rig, id).map((entry) => (entry.note as Loose).action)
    ok(actions.indexOf('infrastructure-pause') >= 0 && actions.indexOf('turn-timeout') > actions.indexOf('infrastructure-pause'), `order of transitions: ${actions.join(',')}`)
  })
  // S3: бот срок (botActionAt) се измества заедно с останалите времена.
  await withRig({ botStrategyCounter: true }, (rig) => {
    const id = 's3'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    rig.scheduler.advanceTo(timingOf(first).deadlineAt)
    accepted(submitHuman(rig, id), 'the other human moves; the next turn is the bot')
    const botTurn = stateOf(rig, id)
    const due = getDominoNextDueAction(botTurn)!
    eq(due.kind, 'bot-act')
    const blockedAt = due.dueAt
    failAllWrites(rig)
    rig.scheduler.advanceTo(blockedAt + 4000)
    eq(canon(stateOf(rig, id)), canon(botTurn), 'the bot did not act during the outage')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 400)
    const oracle = compensationOracle(rig, id, botTurn, blockedAt)
    eq(getDominoNextDueAction(oracle.after)!.dueAt, due.dueAt + oracle.shift)
  })
  // S4: блокиране по време на раздаването (напускане по пътя): оставащото време за раздаване се запазва.
  await withRig({}, (rig) => {
    const id = 's4'
    startMatch(rig, id)
    rig.scheduler.advanceTo(T0 + 400)
    const before = stateOf(rig, id)
    const blockedAt = rig.clock.value
    failAllWrites(rig)
    rejectedWith(rig.runtime.submitClientCommand(id, 'ann', { type: 'leave', matchId: id, playerId: 'ann' }), 'server-unavailable', 'leave during the deal')
    rig.scheduler.advanceTo(T0 + 5000)
    eq(canon(stateOf(rig, id)), canon(before), 'the deal did not end during the outage')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 400)
    const oracle = compensationOracle(rig, id, before, blockedAt)
    eq(timingOf(oracle.after).endsAt - oracle.at, 600, 'the remaining deal time (600 ms) is preserved')
  })
  // S5: компенсацията се проваля веднъж, после успява — изместването е от ПЪРВИЯ момент (не се удвоява).
  await withRig({}, (rig) => {
    const id = 's5'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    rig.scheduler.advanceTo(timingOf(first).deadlineAt - 6000)
    const blockedAt = rig.clock.value
    failAllWrites(rig)
    const move = humanMove(rig, id)
    rejectedWith(rig.runtime.submitClientCommand(id, move.actor, move.command), 'server-unavailable', 'blocked')
    rig.scheduler.advanceBy(9000)
    rig.fault.clear()
    rig.fault.inject(isSql(UPDATE_SNAPSHOT, 'run'), sqliteError(E_IOERR_WRITE), { times: 2 }) // двата следващи опита за компенсация пропадат
    advanceUntilPersistence(rig, id, 'ok', 250, 400)
    const oracle = compensationOracle(rig, id, first, blockedAt)
    eq(timingOf(oracle.after).deadlineAt - oracle.at, 6000, 'the remaining time is preserved after failed compensation attempts')
    eq(rig.runtime.getStats().compensations, 1, 'exactly one compensation')
  })
  // S6: неясен COMMIT на самата компенсация — приема се точно веднъж, остатъкът се компенсира отделно; общо оставащото време е запазено.
  await withRig({}, (rig) => {
    const id = 's6'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    rig.scheduler.advanceTo(timingOf(first).deadlineAt - 8000)
    const blockedAt = rig.clock.value
    failAllWrites(rig)
    rejectedWith(rig.runtime.submitClientCommand(id, 'ann', humanMove(rig, id).command), 'server-unavailable', 'blocked')
    rig.scheduler.advanceBy(3000)
    rig.fault.clear()
    injectUnknownCommit(rig, true, true) // първата успешна компенсация е с неясен COMMIT
    rig.scheduler.advanceBy(20_000)
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 400)
    rig.scheduler.runImmediates()
    const comps = updatesOf(rig, id).filter((entry) => (entry.note as Loose).action === 'infrastructure-pause')
    ok(comps.length >= 1)
    const finalAt = comps.at(-1)!.at
    const deadlineNow = timingOf(stateOf(rig, id)).deadlineAt as number
    eq(deadlineNow - finalAt, 8000, 'the remaining time is preserved across an unclear compensation')
    eq(dbRevision(rig, id), infoOf(rig, id).revision)
    ok(blockedAt > 0)
  })
  // S7: приключил мач не се измества; приемане на приключващ кандидат с неясен COMMIT изчиства блокирането.
  await withRig({}, (rig) => {
    const id = 's7'
    startMatch(rig, id, PLAYERS2, { targetScore: 1 })
    for (let guard = 0; guard < 6000; guard += 1) {
      const state = stateOf(rig, id)
      if (state.phase === 'finished') break
      const human = state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human'
      const lastMove = human && state.round.hands[state.round.currentPlayerId!]!.length === 1
      if (lastMove) { injectUnknownCommit(rig, true, true); submitHuman(rig, id); break }
      if (human) submitHuman(rig, id)
      else rig.scheduler.advanceTo(Math.max(rig.clock.value, infoOf(rig, id).timer?.dueAt ?? rig.clock.value + 250))
      rig.scheduler.runImmediates()
    }
    rig.fault.clear()
    rig.scheduler.advanceBy(20_000)
    rig.scheduler.runImmediates()
    for (let guard = 0; guard < 6000 && stateOf(rig, id).phase !== 'finished'; guard += 1) {
      const state = stateOf(rig, id)
      if (state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') submitHuman(rig, id)
      else rig.scheduler.advanceTo(Math.max(rig.clock.value, infoOf(rig, id).timer?.dueAt ?? rig.clock.value + 250))
      rig.scheduler.runImmediates()
    }
    eq(stateOf(rig, id).phase, 'finished')
    eq(infoOf(rig, id).persistence.state, 'ok')
    eq(infoOf(rig, id).persistence.blockedSince, null)
    eq(notesOf(rig, id).filter((entry) => entry.note.kind === 'match-finished').length, 1)
  })
})

// ── [6] Последователност, монотонно време, остарели таймери ────────────────

await check('[6] последователност, монотонно време, остарели таймери', async () => {
  await withRig({}, (rig) => {
    const id = 'seq'
    startMatch(rig, id)
    const first = toFirstTurn(rig, id)
    const blockedAt = rig.clock.value
    failAllWrites(rig)
    rejectedWith(rig.runtime.submitClientCommand(id, 'ann', humanMove(rig, id).command), 'server-unavailable', 'blocked')
    // Остарял callback на отменен таймер за повторение (поколението) не прави нищо.
    const stale = rig.scheduler.pending()[0]!
    const retriesBefore = rig.runtime.getStats().persistRetries
    rig.scheduler.advanceTo(stale.at)
    const staleBefore = rig.runtime.getStats().staleRetryCallbacks
    rig.scheduler.fire(stale)
    eq(rig.runtime.getStats().staleRetryCallbacks, staleBefore + 1, 'a stale retry callback is ignored')
    eq(rig.runtime.getStats().persistRetries, retriesBefore + 1, 'and does not start another attempt')
    eq(rig.runtime.getStats().retryTimers, 1, 'exactly one retry timer per blocked match')
    // Часовникът върнат назад по време на блокирането: времето за runtime остава монотонно (без отрицателно изместване).
    rig.clock.value -= 5000
    const blockedMove = humanMove(rig, id)
    rejectedWith(rig.runtime.submitClientCommand(id, blockedMove.actor, blockedMove.command), 'server-unavailable', 'a command while the clock went back')
    ok(rig.runtime.getStats().clockRegressions >= 1, 'the regression was counted')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 500, 80)
    ok(stateOf(rig, id).updatedAt >= first.updatedAt, 'game time never goes backwards')
    for (const entry of updatesOf(rig, id)) ok(entry.state === null || entry.state.updatedAt >= first.updatedAt)
    ok(blockedAt > 0)
    // Команди в ред: ревизиите са строго +1 без пропуски.
    accepted(submitHuman(rig, id), 'move')
    const revisions = updatesOf(rig, id).map((entry) => (entry.note as Loose).revision as number)
    eq(revisions, revisions.map((_, index) => revisions[0]! + index), 'consecutive revisions')
  })
})

// ── [7] Мек бюджет ──────────────────────────────────────────────────────────

await check('[7] мек бюджет на трайните записи: 20 ms на цикъл, клиентски дял, справедливост, дълга отделна операция', async () => {
  // Много едновременно изтекли срокове; всеки запис струва 2 ms → най-много 10 записа на цикъл.
  await withRig({}, (rig) => {
    for (let index = 0; index < 30; index += 1) startMatch(rig, `b${String(index).padStart(2, '0')}`, [`a${index}`, `b${index}`])
    rig.work.cost = 2
    rig.work.value = 0
    rig.calls.length = 0
    rig.clock.value = T0 + 1000 // всички раздавания изтичат едновременно
    const perTurn: number[] = []
    for (let turn = 0; turn < 8; turn += 1) {
      const before = rig.calls.filter((call) => call.kind === 'save').length
      rig.scheduler.turn()
      perTurn.push(rig.calls.filter((call) => call.kind === 'save').length - before)
      if (perTurn.at(-1) === 0 && rig.runtime.getStats().overdueQueue === 0) break
    }
    ok(perTurn.every((count) => count <= 10), `at most 10 durable writes per turn with a 2 ms cost: ${perTurn.join(',')}`)
    ok(perTurn[0]! >= 1, 'at least one write in the first turn')
    ok(perTurn.reduce((sum, value) => sum + value, 0) >= 30, `every deadline ran exactly once: ${perTurn.join(',')}`)
    const stats = rig.runtime.getStats()
    ok(stats.persistSystemBudgetDeferrals > 0, 'deadlines were deferred by the soft budget')
    ok(stats.persistMaxTurnMs <= 22, `the budget is not exceeded by more than one write: ${stats.persistMaxTurnMs}`)
    eq(stats.overdueQueue, 0)
    // Редът е по реда на изтичане: всички раздавания са изпълнени точно веднъж.
    const dealEnds = rig.notes.filter((entry) => entry.note.kind === 'match-updated' && (entry.note as Loose).action === 'deal-end')
    eq(dealEnds.length, 30)
    eq(new Set(dealEnds.map((entry) => (entry.note as Loose).matchId)).size, 30)
  })
  // Клиентският дял (12 ms): след него клиентски команди са 'overloaded', системните още имат резерв.
  await withRig({ limits: { maxClientCommandsPerActorPerTurn: 8, maxClientCommandsPerMatchPerTurn: 8 } }, (rig) => {
    for (let index = 0; index < 10; index += 1) startMatch(rig, `c${index}`, [`x${index}`, `y${index}`])
    rig.work.cost = 2
    rig.clock.value = T0 + 1000
    rig.scheduler.advanceTo(T0 + 1000)
    for (let guard = 0; guard < 40; guard += 1) { rig.scheduler.turn(); if (rig.runtime.getStats().overdueQueue === 0) break }
    rig.scheduler.runImmediates()
    rig.work.value = 0
    const results: string[] = []
    for (let index = 0; index < 10; index += 1) {
      const move = humanMove(rig, `c${index}`)
      results.push(rig.runtime.submitClientCommand(`c${index}`, move.actor, move.command).status === 'accepted' ? 'ok' : 'x')
    }
    eq(results.filter((value) => value === 'ok').length, 6, `12 ms client share at 2 ms per write = 6 writes: ${results.join('')}`)
    eq(rig.runtime.getStats().persistClientBudgetRejections, 4)
    // Системно действие в същия цикъл още е позволено (20 ms общо).
    eq(rig.work.value, 12, 'six durable writes of 2 ms were done in the turn')
    rig.scheduler.runImmediates()
  })
  // Дълга отделна синхронна операция: първият запис е позволен и надхвърля бюджета; следващ не започва; отчита се отделно.
  await withRig({}, (rig) => {
    for (let index = 0; index < 4; index += 1) startMatch(rig, `l${index}`, [`p${index}`, `q${index}`])
    rig.work.cost = 50
    rig.work.value = 0
    rig.runtime.getStats()
    rig.calls.length = 0
    rig.clock.value = T0 + 1000
    rig.scheduler.turn()
    const writesFirstTurn = rig.calls.filter((call) => call.kind === 'save').length
    eq(writesFirstTurn, 1, 'one 50 ms write exhausts the 20 ms budget: no new durable write starts in the same turn')
    const stats = rig.runtime.getStats()
    ok(stats.persistWritesOverBudget >= 1, 'a single long synchronous write is reported separately from the soft budget')
    ok(stats.persistMaxWriteMs >= 50 && stats.persistTurnOverruns >= 1)
    for (let turn = 0; turn < 10; turn += 1) rig.scheduler.turn()
    eq(rig.runtime.getStats().overdueQueue, 0, 'the deferred deadlines ran in later turns — none is lost')
  })
  // Съществуващите защити остават: на подател и на мач.
  await withRig({ limits: { maxClientCommandsPerActorPerTurn: 2 } }, (rig) => {
    startMatch(rig, 'lim')
    toFirstTurn(rig, 'lim')
    const move = humanMove(rig, 'lim')
    const outcomes = [1, 2, 3].map(() => rig.runtime.submitClientCommand('lim', move.actor, move.command).status)
    eq(outcomes, ['accepted', 'rejected', 'rejected'])
    eq(rig.runtime.getStats().actorOverloadRejections >= 1, true)
    eq(Object.keys(DOMINO_RUNTIME_DEFAULT_LIMITS).includes('maxPersistedWorkMsPerTurn'), true)
    throwsConfig(() => createDominoRuntimeWithDependencies({ clock: rig.clock, scheduler: rig.scheduler }, { limits: { maxPersistedWorkMsPerTurn: 5, maxPersistedClientWorkMsPerTurn: 6 } }), 'client share above the total')
    throwsConfig(() => createDominoRuntimeWithDependencies({ clock: rig.clock, scheduler: rig.scheduler }, { limits: { maxPersistedWorkMsPerTurn: 0 } }), 'a zero budget')
  })
})

function throwsConfig(fn: () => unknown, message: string): void {
  assertions += 1
  let thrown: unknown
  try { fn() } catch (error) { thrown = error }
  assert.ok(thrown instanceof DominoRuntimeError, `${message}: expected DominoRuntimeError`)
}

// ── [8] Конкурентни случаи ──────────────────────────────────────────────────

await check('[8] конкурентни случаи: ход срещу timeout, връщане срещу бот, напускане срещу край, повторна команда, изолация, двойно финализиране', async () => {
  // Ход срещу timeout (1): човекът играе точно преди срока → старият срок е отменен, не се изпълнява.
  await withRig({}, (rig) => {
    startMatch(rig, 'm1')
    const first = toFirstTurn(rig, 'm1')
    rig.scheduler.advanceTo(timingOf(first).deadlineAt - 1)
    accepted(submitHuman(rig, 'm1'), 'a move one millisecond before the deadline')
    rig.scheduler.advanceTo(timingOf(first).deadlineAt)
    eq(stateOf(rig, 'm1').control[first.round.currentPlayerId!], 'human', 'no stale timeout')
  })
  // (2): timeout първи → човекът получава bot-controlled.
  await withRig({}, (rig) => {
    startMatch(rig, 'm2')
    const first = toFirstTurn(rig, 'm2')
    const move = humanMove(rig, 'm2')
    rig.scheduler.advanceTo(timingOf(first).deadlineAt)
    eq(stateOf(rig, 'm2').control[move.actor], 'bot')
    rejectedWith(rig.runtime.submitClientCommand('m2', move.actor, move.command), 'bot-controlled', 'a human move after the takeover')
  })
  // (3): ход, чийто запис е блокиран, срещу срок: срокът не изтича по време на блокирането (замразено); след възстановяване човекът играе.
  await withRig({}, (rig) => {
    startMatch(rig, 'm3')
    const first = toFirstTurn(rig, 'm3')
    rig.scheduler.advanceTo(timingOf(first).deadlineAt - 100)
    failAllWrites(rig)
    const move = humanMove(rig, 'm3')
    rejectedWith(rig.runtime.submitClientCommand('m3', move.actor, move.command), 'server-unavailable', 'blocked 100 ms before the deadline')
    rig.scheduler.advanceBy(3000)
    rig.fault.clear()
    advanceUntilPersistence(rig, 'm3', 'ok', 250, 200)
    accepted(rig.runtime.submitClientCommand('m3', move.actor, move.command), 'the move is accepted after recovery')
    eq(stateOf(rig, 'm3').control[move.actor], 'human', 'the human was never replaced')
  })
  // Връщане срещу действие на бота: неясно действие на бота, после връщане → точно един резултат.
  await withRig({ botStrategyCounter: true }, (rig) => {
    startMatch(rig, 'm4')
    const first = toFirstTurn(rig, 'm4')
    const replaced = first.round.currentPlayerId!
    rig.scheduler.advanceTo(timingOf(first).deadlineAt)
    accepted(submitHuman(rig, 'm4'), 'other player moves')
    const due = getDominoNextDueAction(stateOf(rig, 'm4'))!
    eq(due.kind, 'bot-act')
    injectUnknownCommit(rig, true, true)
    rig.scheduler.advanceTo(due.dueAt)
    eq(infoOf(rig, 'm4').persistence.state, 'unconfirmed')
    const epoch = stateOf(rig, 'm4').controlEpoch[replaced]!
    rejectedWith(rig.runtime.submitClientCommand('m4', replaced, { type: 'resume', matchId: 'm4', playerId: replaced, controlEpoch: epoch }), 'server-unavailable', 'resume while the bot action is unclear')
    rig.fault.clear()
    rig.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 0 })
    advanceUntilPersistence(rig, 'm4', 'ok', 250, 80)
    const current = stateOf(rig, 'm4')
    const epochNow = current.controlEpoch[replaced]!
    const outcome = rig.runtime.submitClientCommand('m4', replaced, { type: 'resume', matchId: 'm4', playerId: replaced, controlEpoch: epochNow })
    ok(outcome.status === 'accepted' || outcome.status === 'rejected', 'the resume gets a definite answer')
    eq(updatesOf(rig, 'm4').filter((entry) => (entry.note as Loose).action === 'bot-act').length >= 1, true)
    eq(dbRevision(rig, 'm4'), infoOf(rig, 'm4').revision)
  })
  // Напускане срещу край: 2 играчи; напускането (последен останал) с неясен COMMIT → един край, един резултат, един outbox.
  await withRig({}, (rig) => {
    startMatch(rig, 'm5')
    toFirstTurn(rig, 'm5')
    injectUnknownCommit(rig, true, true)
    pendingFor(rig.runtime.submitClientCommand('m5', 'bob', { type: 'leave', matchId: 'm5', playerId: 'bob' }), 'm5', 'the leaving command with an unclear COMMIT')
    eq(stateOf(rig, 'm5').phase, 'round-active', 'the match is not finished before the proof')
    // Докато е неясно, изтичането на срока и втора команда не могат да финализират по друг път.
    rig.scheduler.advanceBy(20_000)
    rejectedWith(rig.runtime.submitClientCommand('m5', 'ann', humanMove(rig, 'm5').command), 'server-unavailable', 'no other transition while unclear')
    rig.fault.clear()
    advanceUntilPersistence(rig, 'm5', 'ok', 500, 80)
    eq(stateOf(rig, 'm5').phase, 'finished')
    eq(stateOf(rig, 'm5').result!.reason, 'last-remaining')
    eq(notesOf(rig, 'm5').filter((entry) => entry.note.kind === 'match-finished').length, 1)
    eq((rig.raw.prepare("SELECT COUNT(*) AS n FROM domino_match_results WHERE match_id = 'm5'").get() as Loose).n, 1)
    eq((rig.raw.prepare("SELECT COUNT(*) AS n FROM domino_outbox WHERE match_id = 'm5'").get() as Loose).n, 1)
    rejectedWith(rig.runtime.submitClientCommand('m5', 'ann', { type: 'leave', matchId: 'm5', playerId: 'ann' }), 'match-finished', 'a command after the end')
    rig.scheduler.advanceBy(60_000)
    eq(notesOf(rig, 'm5').filter((entry) => entry.note.kind === 'match-finished').length, 1, 'no second finalization')
  })
  // Повторна команда след изгубено потвърждение: приета, клиентът не получи отговор → повтаря → отказ без двойно прилагане.
  await withRig({}, (rig) => {
    startMatch(rig, 'm6')
    toFirstTurn(rig, 'm6')
    const move = humanMove(rig, 'm6')
    accepted(rig.runtime.submitClientCommand('m6', move.actor, move.command), 'the first delivery')
    const revision = infoOf(rig, 'm6').revision
    const repeated = rig.runtime.submitClientCommand('m6', move.actor, move.command)
    ok(repeated.status === 'rejected', 'the repeated command is not applied twice')
    eq(infoOf(rig, 'm6').revision, revision)
    eq(dbRevision(rig, 'm6'), revision)
  })
  // Временна недостъпност на базата за много мачове едновременно; изолиране на проблемния.
  await withRig({}, (rig) => {
    startMatch(rig, 'iA', ['a1', 'a2'])
    startMatch(rig, 'iB', ['b1', 'b2'])
    toFirstTurn(rig, 'iA')
    toFirstTurn(rig, 'iB')
    // Само записите на iA пропадат (по идентификатор в параметрите не можем — затова през втори писач, който повишава ревизията на iA).
    const rival = createDominoMatchStoreForDatabase(new FaultDb(rig.db.connect()), { failStop: (error) => { throw error } })
    const loaded = rival.loadMatch('iA')
    ok(loaded.status === 'loaded')
    const snapshot = (loaded as Loose).snapshot
    const bumped = rival.saveTransition({ snapshot: { revision: snapshot.revision + 1, savedAt: snapshot.savedAt + 1, state: snapshot.state }, expectedRevision: snapshot.revision })
    eq(bumped.status, 'committed')
    rival.close()
    const moveA = humanMove(rig, 'iA')
    rejectedWith(rig.runtime.submitClientCommand('iA', moveA.actor, moveA.command), 'match-unavailable', 'iA is faulted by the conflicting revision')
    eq(infoOf(rig, 'iA').lifecycle, 'faulted')
    eq(infoOf(rig, 'iA').faultCode, 'persistence-revision-conflict')
    accepted(submitHuman(rig, 'iB'), 'iB is isolated from the faulted match')
    eq(infoOf(rig, 'iB').lifecycle, 'active')
    eq(rig.notes.filter((entry) => entry.note.kind === 'match-faulted').length, 1)
  })
})

// ── [9] Краен резултат ──────────────────────────────────────────────────────

await check('[9] краен резултат: потвърждение на runtime само след COMMIT, отделно от потвърждението на outbox', async () => {
  await withRig({}, (rig) => {
    const id = 'ack'
    startMatch(rig, id, PLAYERS2, { targetScore: 1 })
    // Приключващ кандидат с неясен COMMIT: резултатът още не е приет от runtime.
    let unclear = false
    for (let guard = 0; guard < 6000 && !unclear; guard += 1) {
      const state = stateOf(rig, id)
      const human = state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human'
      if (human && state.round.hands[state.round.currentPlayerId!]!.length === 1) {
        injectUnknownCommit(rig, true, true)
        submitHuman(rig, id)
        unclear = infoOf(rig, id).persistence.state === 'unconfirmed'
        if (!unclear) { rig.fault.clear(); break }
      } else if (human) submitHuman(rig, id)
      else rig.scheduler.advanceTo(Math.max(rig.clock.value, infoOf(rig, id).timer?.dueAt ?? rig.clock.value + 250))
      rig.scheduler.runImmediates()
    }
    ok(unclear, 'the finishing transition had an unclear COMMIT')
    const instance = infoOf(rig, id).instance
    eq(rig.runtime.acknowledgeMatchResult(id, instance, infoOf(rig, id).revision + 1), { status: 'rejected', reason: 'not-finished' }, 'no acknowledgement before the proven COMMIT')
    eq(notesOf(rig, id).filter((entry) => entry.note.kind === 'match-finished').length, 0, 'match-finished is not published before the proof')
    eq(rig.runtime.listUndeliveredResults(), [], 'nothing to deliver yet')
    rig.fault.clear()
    advanceUntilPersistence(rig, id, 'ok', 250, 80)
    for (let guard = 0; guard < 6000 && stateOf(rig, id).phase !== 'finished'; guard += 1) {
      const state = stateOf(rig, id)
      if (state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') submitHuman(rig, id)
      else rig.scheduler.advanceTo(Math.max(rig.clock.value, infoOf(rig, id).timer?.dueAt ?? rig.clock.value + 250))
      rig.scheduler.runImmediates()
    }
    eq(stateOf(rig, id).phase, 'finished')
    const finished = notesOf(rig, id).find((entry) => entry.note.kind === 'match-finished')!
    eq(finished.durableRevision, infoOf(rig, id).revision, 'the result was durable before match-finished')
    const revision = infoOf(rig, id).revision
    // Две отделни потвърждения: runtime (acknowledgeMatchResult) и outbox (markOutboxDelivered).
    const pendingBefore = rig.store.listPendingOutbox(10)
    ok(pendingBefore.status === 'ok' && pendingBefore.value.length === 1)
    eq(rig.runtime.acknowledgeMatchResult(id, instance, revision), { status: 'confirmed' })
    eq(rig.runtime.acknowledgeMatchResult(id, instance, revision), { status: 'already-confirmed' })
    const pendingAfter = rig.store.listPendingOutbox(10)
    ok(pendingAfter.status === 'ok' && pendingAfter.value.length === 1, 'the runtime acknowledgement does NOT confirm the outbox event')
    eq(rig.store.findUnseenResults('ann').status === 'ok' && (rig.store.findUnseenResults('ann') as Loose).value.length, 1, 'nor does it close the result for the player')
    const outboxId = pendingAfter.status === 'ok' ? pendingAfter.value[0]!.outboxId : 0
    eq(rig.store.markOutboxDelivered(outboxId, 5), { status: 'done', value: 'delivered' })
    eq(rig.runtime.releaseMatch(id), true, 'a confirmed result can be released from memory')
    eq(rig.runtime.getMatchInfo(id), null)
    // Трайният резултат остава след освобождаването от паметта.
    eq((rig.store.getMatchResult(id) as Loose).value.matchId, id)
    eq((rig.store.listPendingOutbox(10) as Loose).value.length, 0)
  })
})

// ── [10] Откази и fail-closed ───────────────────────────────────────────────

await check('[10] откази и fail-closed: конфликт на ревизия, грешка на базата, дефект на store-а, откази при старт, мач „starting“', async () => {
  // Грешка на базата, която не е временна → fail-closed (без анулиране).
  await withRig({}, (rig) => {
    startMatch(rig, 'e1')
    toFirstTurn(rig, 'e1')
    rig.fault.inject(isSql(UPDATE_SNAPSHOT, 'run'), sqliteError(E_GENERIC))
    rejectedWith(rig.runtime.submitClientCommand('e1', humanMove(rig, 'e1').actor, humanMove(rig, 'e1').command), 'match-unavailable', 'a non-transient database error')
    eq(infoOf(rig, 'e1').faultCode, 'persistence-database-error')
    eq((rig.raw.prepare("SELECT match_status FROM domino_match_snapshots WHERE match_id = 'e1'").get() as Loose).match_status, 'in-progress', 'the match is not cancelled')
  })
  // Дефект на store-а (не-SQLite изключение).
  await withRig({}, (rig) => {
    startMatch(rig, 'e2')
    toFirstTurn(rig, 'e2')
    rig.fault.inject(isSql(UPDATE_SNAPSHOT, 'run'), new TypeError('a bug in the store'))
    rejectedWith(rig.runtime.submitClientCommand('e2', humanMove(rig, 'e2').actor, humanMove(rig, 'e2').command), 'match-unavailable', 'a store defect')
    eq(infoOf(rig, 'e2').faultCode, 'persistence-error')
    eq(rig.runtime.getDelivery('e2', 'ann'), null)
  })
  // Откази при старт.
  await withRig({}, (rig) => {
    startMatch(rig, 'st-a', ['ann', 'bob'])
    const start = (extra: Record<string, unknown>): ReturnType<DominoRuntime['startMatch']> => rig.runtime.startMatch({ playerIds: ['p', 'q'], matchId: 'st-x', table: { tableId: 'tt', creatorProfileId: 'p', entryFee: 0 }, ...extra })
    eq(rig.runtime.startMatch({ matchId: 'st-a', playerIds: ['ann', 'bob'], table: { tableId: 'x', creatorProfileId: 'ann', entryFee: 0 } }), { status: 'rejected', reason: 'duplicate-match' })
    const busy = rig.runtime.startMatch({ matchId: 'st-b', playerIds: ['ann', 'zed'], table: { tableId: 'tb', creatorProfileId: 'zed', entryFee: 0 } }) as Loose
    eq([busy.status, busy.reason, busy.profileIds], ['rejected', 'participant-busy', ['ann']])
    eq(rig.runtime.getMatchInfo('st-b'), null, 'nothing registered')
    eq(start({ table: { tableId: 't-st-a', creatorProfileId: 'p', entryFee: 0 } }), { status: 'rejected', reason: 'table-already-started' })
    eq(start({ table: undefined }), { status: 'rejected', reason: 'invalid-request' }, 'the table record is required with a store')
    eq(start({ table: { tableId: 'tt', creatorProfileId: 'nobody', entryFee: 0 } }), { status: 'rejected', reason: 'invalid-request' })
    eq(start({ table: { tableId: 'tt', creatorProfileId: 'p', entryFee: -1 } }), { status: 'rejected', reason: 'invalid-request' })
    eq(start({ effects: [() => { throw new Error('refused') }] }), { status: 'rejected', reason: 'start-refused' }, 'a refused effect rejects the start')
    rig.fault.inject(isSql(INSERT_SNAPSHOT, 'run'), sqliteError(E_BUSY))
    eq(start({}), { status: 'rejected', reason: 'server-unavailable' })
    eq(rig.runtime.getMatchInfo('st-x'), null)
    eq(start({}).status, 'started', 'a retry after the transient failure starts the match')
    eq(count(rig.raw, 'domino_match_snapshots'), 2)
  })
  // Мач „starting“: неясен COMMIT на старта.
  await withRig({}, (rig) => {
    rig.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    rig.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 1_000_000 })
    const result = rig.runtime.startMatch({ matchId: 'su', playerIds: ['ann', 'bob'], table: { tableId: 'tu', creatorProfileId: 'ann', entryFee: 0 } }) as Loose
    eq([result.status, result.matchId], ['unconfirmed', 'su'])
    eq(infoOf(rig, 'su').lifecycle, 'starting')
    eq(rig.runtime.getDelivery('su', 'ann'), null, 'no view of a match that is not confirmed')
    rejectedWith(rig.runtime.submitClientCommand('su', 'ann', { type: 'leave', matchId: 'su', playerId: 'ann' }), 'server-unavailable', 'no commands')
    eq(rig.runtime.releaseMatch('su'), false)
    eq(rig.runtime.startMatch({ matchId: 'su', playerIds: ['ann', 'bob'], table: { tableId: 'tu2', creatorProfileId: 'ann', entryFee: 0 } }), { status: 'rejected', reason: 'duplicate-match' })
    eq(rig.scheduler.pending().length, 1, 'only the retry timer — no game timer')
    eq(rig.runtime.getStats().unconfirmedMatches, 1)
    rig.fault.clear()
    advanceUntilPersistence(rig, 'su', 'ok', 250, 80)
    eq(infoOf(rig, 'su').lifecycle, 'active')
    eq(rig.notes.filter((entry) => entry.note.kind === 'match-started').length, 1, 'match-started exactly once, after the proof')
    ok(rig.runtime.getDelivery('su', 'ann') !== null)
    rig.scheduler.advanceBy(3000)
    ok(infoOf(rig, 'su').revision >= 2, 'the deal ended after the compensation')
    eq(count(rig.raw, 'domino_match_snapshots'), 1)
  })
  // Старт с неясен COMMIT, който не е записан → match-start-failed, нищо в паметта.
  await withRig({}, (rig) => {
    rig.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'rollback-then-throw' })
    rig.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_IOERR_WRITE), { times: 1_000_000 })
    const result = rig.runtime.startMatch({ matchId: 'sf', playerIds: ['ann', 'bob'], table: { tableId: 'tf', creatorProfileId: 'ann', entryFee: 0 } }) as Loose
    eq(result.status, 'unconfirmed')
    rig.fault.clear()
    rig.scheduler.advanceBy(2000)
    eq(rig.runtime.getMatchInfo('sf'), null, 'the unstarted match is removed')
    eq(rig.notes.filter((entry) => entry.note.kind === 'match-start-failed').length, 1)
    eq(count(rig.raw, 'domino_match_snapshots'), 0)
    eq(rig.runtime.getStats().activeMatches, 0)
    eq(rig.runtime.startMatch({ matchId: 'sf', playerIds: ['ann', 'bob'], table: { tableId: 'tf', creatorProfileId: 'ann', entryFee: 0 } }).status, 'started', 'the start can be repeated')
  })
})

// ── [11] Ефекти (модел на финансите) ───────────────────────────────────────

await check('[11] ефекти в същата транзакция: удръжка при старт, изплащане при край — атомарно и точно веднъж през runtime', async () => {
  const payout: DominoStoreEffect = (tx, context) => {
    const winner = context.result!.winnerId
    tx.run('UPDATE test_wallet SET coins = coins + ? WHERE profile_id = ?', 1000, winner)
    tx.run("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'winner_payout', 1000)", context.matchId, winner)
  }
  const debit: DominoStoreEffect = (tx, context) => {
    for (const profile of context.participants) {
      if (tx.run('UPDATE test_wallet SET coins = coins - 500 WHERE profile_id = ? AND coins >= 500', profile).changes !== 1) throw new Error('insufficient')
      tx.run("INSERT INTO test_ledger (match_id, profile_id, entry_type, amount) VALUES (?, ?, 'entry_debit', 500)", context.matchId, profile)
    }
  }
  await withRig({ effectsForFinish: (context) => (context.matchId.startsWith('fx') ? [payout] : undefined) }, (rig) => {
    rig.raw.exec(`CREATE TABLE test_wallet (profile_id TEXT PRIMARY KEY, coins INTEGER NOT NULL CHECK (coins >= 0));
                  CREATE TABLE test_ledger (match_id TEXT NOT NULL, profile_id TEXT NOT NULL, entry_type TEXT NOT NULL, amount INTEGER NOT NULL, UNIQUE (match_id, profile_id, entry_type));
                  INSERT INTO test_wallet VALUES ('ann', 1000), ('bob', 1000), ('poor', 100);`)
    const coins = (profile: string): number => Number((rig.raw.prepare('SELECT coins FROM test_wallet WHERE profile_id = ?').get(profile) as { coins: number }).coins)
    // Недостатъчен баланс → старт отказан, нищо не е удържано.
    eq(rig.runtime.startMatch({ matchId: 'fx-poor', playerIds: ['ann', 'poor'], table: { tableId: 'tpoor', creatorProfileId: 'ann', entryFee: 500 }, effects: [debit] }), { status: 'rejected', reason: 'start-refused' })
    eq([coins('ann'), coins('poor')], [1000, 100])
    // Удръжката е част от старта; неясен COMMIT не я удвоява.
    rig.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: 'run-then-throw' })
    const result = rig.runtime.startMatch({ matchId: 'fx-1', playerIds: ['ann', 'bob'], table: { tableId: 't1', creatorProfileId: 'ann', entryFee: 500 }, targetScore: 1, effects: [debit] })
    eq(result.status, 'started', 'the unclear COMMIT of the start was proven written at once')
    eq([coins('ann'), coins('bob')], [500, 500], 'the entries were debited exactly once')
    // Край: изплащането е в същата транзакция; грешка при изплащането → резултатът не е фиксиран.
    let guard = 0
    for (; guard < 6000 && stateOf(rig, 'fx-1').phase !== 'finished'; guard += 1) {
      const state = stateOf(rig, 'fx-1')
      if (state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') submitHuman(rig, 'fx-1')
      else rig.scheduler.advanceTo(Math.max(rig.clock.value, infoOf(rig, 'fx-1').timer?.dueAt ?? rig.clock.value + 250))
      rig.scheduler.runImmediates()
    }
    eq(stateOf(rig, 'fx-1').phase, 'finished')
    const winner = stateOf(rig, 'fx-1').result!.winnerId
    eq(coins(winner), 500 + 1000, 'paid exactly once, atomically with the final result')
    eq((rig.raw.prepare("SELECT COUNT(*) AS n FROM test_ledger WHERE match_id = 'fx-1' AND entry_type = 'winner_payout'").get() as Loose).n, 1)
    eq(notesOf(rig, 'fx-1').filter((entry) => entry.note.kind === 'match-finished').length, 1)
  })
  // Отказан ефект при край → fail-closed (резултатът не е фиксиран, няма изплащане).
  await withRig({ effectsForFinish: () => [() => { throw new Error('payout refused') }] }, (rig) => {
    startMatch(rig, 'fx-bad', PLAYERS2, { targetScore: 1 })
    for (let guard = 0; guard < 6000 && infoOf(rig, 'fx-bad').lifecycle === 'active'; guard += 1) {
      const state = stateOf(rig, 'fx-bad')
      if (state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') submitHuman(rig, 'fx-bad')
      else rig.scheduler.advanceTo(Math.max(rig.clock.value, infoOf(rig, 'fx-bad').timer?.dueAt ?? rig.clock.value + 250))
      rig.scheduler.runImmediates()
    }
    eq(infoOf(rig, 'fx-bad').lifecycle, 'faulted')
    eq(infoOf(rig, 'fx-bad').faultCode, 'persistence-effect-failed')
    eq(count(rig.raw, 'domino_match_results'), 0, 'no result was fixed without the payout')
    eq(count(rig.raw, 'domino_outbox'), 0)
  })
})

// ── [12] Без store ──────────────────────────────────────────────────────────

await check('[12] без store: поведението на Етап 3Ж е непроменено; конфигурация на продукционния вход', async () => {
  const clock = new FakeClock(T0)
  const scheduler = new FakeScheduler(clock)
  const notes: DominoRuntimeNotification[] = []
  const runtime = createDominoRuntimeWithDependencies({ clock, scheduler, random: seeded(3), seedSource: seeded(4), seatRandom: seeded(5) }, { onNotification: (note) => { notes.push(note) } })
  const started = runtime.startMatch({ matchId: 'mem', playerIds: PLAYERS2, table: { tableId: 'ignored', creatorProfileId: 'ann', entryFee: 1 } }) as Loose
  eq(started.status, 'started', 'the table record is ignored without a store')
  scheduler.advanceTo(T0 + 1000)
  eq((runtime.getMatchInfo('mem') as Loose).persistence, { state: 'off', blockedSince: null, attempts: 0, retryScheduled: false })
  const mover = runtime.getMatchStateCopy('mem')!.round.currentPlayerId!
  const view = runtime.getDelivery('mem', mover)!.view.round as unknown as DominoRoundView
  const command = commandOfDecision(view, chooseDominoFallbackBotDecision(view), 'mem')
  eq(runtime.submitClientCommand('mem', mover, command).status, 'accepted')
  const stats: DominoRuntimeStats = runtime.getStats()
  eq([stats.persistWrites, stats.persistCommitted, stats.blockedMatches, stats.unconfirmedMatches, stats.retryTimers], [0, 0, 0, 0, 0])
  runtime.stop()
  // Конфигурация.
  throwsConfig(() => createDominoRuntimeWithDependencies({ clock, scheduler }, { persistence: {} as never }), 'an invalid persistence object')
  throwsConfig(() => createDominoRuntimeWithDependencies({ clock, scheduler }, { persistence: { createMatch: () => ({}), saveTransition: () => ({}), resolveUnconfirmed: () => ({}), effectsForFinish: 1 } as never }), 'a non-function effectsForFinish')
  throwsConfig(() => createDominoRuntimeWithDependencies({ clock, scheduler, workClock: 1 as never }, {}), 'an invalid work clock')
  throwsConfig(() => createDominoRuntime({ onNotification: () => undefined, persistence: {} as never }), 'the product entry validates the store')
  const db = createIsolatedDominoTestDb()
  try {
    const store = await createDominoMatchStore(db.file, { failStop: (error) => { throw error } })
    const product = createDominoRuntime({ onNotification: () => undefined, persistence: store })
    eq(product.startMatch({ matchId: 'prod', playerIds: PLAYERS2, table: { tableId: 'tp', creatorProfileId: 'ann', entryFee: 0 } }).status, 'started', 'the product entry accepts the real store')
    product.stop()
    store.close()
  } finally { db.dispose() }
  throwsConfig(() => createDominoRuntime({ onNotification: () => undefined, clock: 1 } as never), 'the product entry still rejects test settings')
})

// ── [13] Симулации с инжектирани грешки ────────────────────────────────────

await check('[13] симулации: 60 мача със случайни инжектирани грешки — паметта е равна на базата, точно едно финализиране', async () => {
  const tally = { matches: 0, faultsInjected: 0, unknown: 0, blocked: 0, compensations: 0, finished: 0, transitions: 0 }
  for (let seed = 1; seed <= 60; seed += 1) {
    await withRig({ seed: 500 + seed, captureStates: false }, (rig) => {
      const players = seed % 2 === 0 ? PLAYERS4 : PLAYERS2
      const id = `sim-${seed}`
      startMatch(rig, id, players, { targetScore: seed % 2 === 0 ? 40 : 20 })
      const rng = makeRng(seed * 13)
      const armedFaults: Array<ReturnType<FaultDb['inject']>> = []
      for (let guard = 0; guard < 20_000 && infoOf(rig, id).lifecycle === 'active'; guard += 1) {
        // Случайна инфраструктурна грешка преди стъпката (кратка или дълга).
        if (rng() < 0.12 && armedFaults.every((fault) => fault.remaining <= 0)) {
          const kind = rng()
          tally.faultsInjected += 1
          if (kind < 0.3) armedFaults.push(rig.fault.inject(isSql(UPDATE_SNAPSHOT, 'run'), sqliteError(E_BUSY), { times: 1 + Math.floor(rng() * 6) }))
          else if (kind < 0.55) armedFaults.push(rig.fault.inject(isSql(/^COMMIT/, 'exec'), sqliteError(E_IOERR_FSYNC), { times: 1 + Math.floor(rng() * 3) }))
          else if (kind < 0.8) { const { unreadable } = injectUnknownCommit(rig, true, rng() < 0.5); if (unreadable !== null) { unreadable.remaining = 1 + Math.floor(rng() * 4) } tally.unknown += 1 }
          else { const { unreadable } = injectUnknownCommit(rig, false, rng() < 0.5); if (unreadable !== null) { unreadable.remaining = 1 + Math.floor(rng() * 4) } tally.unknown += 1 }
        }
        const state = stateOf(rig, id)
        const actives = state.playerOrder.filter((player) => state.statuses[player] === 'active')
        const replacedIdle = actives.filter((player) => state.control[player] === 'bot' && player !== state.round.currentPlayerId)
        const roll = rng()
        const humanTurn = state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human'
        if (roll < 0.008 && actives.length > 1) {
          const who = actives[Math.floor(rng() * actives.length)]!
          rig.runtime.submitClientCommand(id, who, { type: 'leave', matchId: id, playerId: who })
        } else if (roll < 0.05 && replacedIdle.length > 0) {
          const who = replacedIdle[0]!
          rig.runtime.submitClientCommand(id, who, { type: 'resume', matchId: id, playerId: who, controlEpoch: state.controlEpoch[who] })
        } else if (humanTurn && rng() > 0.1 && timingOf(state).deadlineAt - rig.clock.value > 3) {
          rig.scheduler.advanceBy(1 + Math.floor(rng() * Math.min(timingOf(state).deadlineAt - rig.clock.value - 2, 3000)))
          const now = stateOf(rig, id)
          if (infoOf(rig, id).lifecycle === 'active' && now.phase === 'round-active' && now.timing?.kind === 'turn' && now.control[now.round.currentPlayerId!] === 'human') {
            const move = humanMove(rig, id)
            rig.runtime.submitClientCommand(id, move.actor, move.command)
          }
        } else {
          const info = infoOf(rig, id)
          const next = info.timer?.dueAt ?? (rig.scheduler.pending()[0]?.at ?? rig.clock.value + 250)
          rig.scheduler.advanceTo(Math.max(rig.clock.value, next))
        }
        rig.scheduler.runImmediates()
      }
      // Тишина: всички грешки изчезват, мачът довършва.
      rig.fault.clear()
      for (let guard = 0; guard < 20_000 && infoOf(rig, id).lifecycle === 'active'; guard += 1) {
        const state = stateOf(rig, id)
        if (infoOf(rig, id).persistence.state !== 'ok') rig.scheduler.advanceBy(500)
        else if (state.timing?.kind === 'turn' && state.control[state.round.currentPlayerId!] === 'human') submitHuman(rig, id)
        else rig.scheduler.advanceTo(Math.max(rig.clock.value, infoOf(rig, id).timer?.dueAt ?? rig.clock.value + 250))
        rig.scheduler.runImmediates()
      }
      const info = infoOf(rig, id)
      eq(info.lifecycle, 'finished', `${id}: finished`)
      eq(info.persistence.state, 'ok')
      // Паметта е равна на базата.
      const durable = rig.store.loadMatch(id) as Loose
      eq(durable.status, 'loaded')
      eq(canon(durable.snapshot.state), canon(stateOf(rig, id)), `${id}: memory = durable`)
      eq(durable.revision, info.revision)
      // Точно едно финализиране; всяко уведомление е след COMMIT; ревизиите са подред без пропуски.
      eq(notesOf(rig, id).filter((entry) => entry.note.kind === 'match-finished').length, 1, `${id}: match-finished once`)
      eq(count(rig.raw, 'domino_match_results'), 1)
      eq(count(rig.raw, 'domino_outbox'), 1)
      const revisions = updatesOf(rig, id).map((entry) => (entry.note as Loose).revision as number)
      eq(revisions, revisions.map((_, index) => 2 + index), `${id}: consecutive revisions from 2`)
      eq(revisions.at(-1), info.revision)
      for (const entry of updatesOf(rig, id)) ok(entry.durableRevision !== null && entry.durableRevision >= (entry.note as Loose).revision, `${id}: durable before published`)
      eq(rig.store.hasUnconfirmed(id), false)
      const audit = rig.store.auditStore()
      ok(audit.status === 'ok' && audit.value.ok, `${id}: audit ${JSON.stringify(audit)}`)
      eq(rig.runtime.getStats().retryTimers, 0)
      eq(rig.runtime.getStats().blockedMatches + rig.runtime.getStats().unconfirmedMatches, 0)
      tally.matches += 1
      tally.finished += 1
      tally.transitions += revisions.length + 1
      const stats = rig.runtime.getStats()
      tally.compensations += stats.compensations
      tally.blocked += stats.persistNotWritten
    })
  }
  console.log(`        ${tally.matches} мача; ${tally.transitions} прехода; инжектирани грешки ${tally.faultsInjected} (неясен COMMIT ${tally.unknown}); неуспешни опити ${tally.blocked}; компенсации ${tally.compensations}`)
  ok(tally.faultsInjected > 100 && tally.compensations > 10 && tally.unknown > 20, `coverage ${JSON.stringify(tally)}`)
})

// ── [14] Реални таймери ─────────────────────────────────────────────────────

await check('[14] реални таймери на Node.js с продукционния вход и реален store върху изолирана база', async () => {
  const db = createIsolatedDominoTestDb()
  let opened: DominoMatchStore | null = null
  let started: DominoRuntime | null = null
  try {
    const store = await createDominoMatchStore(db.file, { failStop: (error) => { throw error } })
    opened = store
    const notes: DominoRuntimeNotification[] = []
    const runtime = createDominoRuntime({ onNotification: (note) => { notes.push(note) }, persistence: store })
    started = runtime
    const ids: string[] = []
    let deferredStarts = 0
    for (let index = 0; index < 12; index += 1) {
      const players = index % 2 === 0 ? [`r${index}a`, `r${index}b`] : [`r${index}a`, `r${index}b`, `r${index}c`, `r${index}d`]
      let result = runtime.startMatch({ matchId: `rt-${index}`, playerIds: players, turnSeconds: 5, targetScore: 30, table: { tableId: `rtt-${index}`, creatorProfileId: players[0]!, entryFee: 0 } })
      for (let attempt = 0; attempt < 50 && result.status === 'rejected' && result.reason === 'overloaded'; attempt += 1) {
        deferredStarts += 1
        await new Promise<void>((done) => setImmediate(done)) // следващият цикъл на event loop-а: бюджетът е подновен
        result = runtime.startMatch({ matchId: `rt-${index}`, playerIds: players, turnSeconds: 5, targetScore: 30, table: { tableId: `rtt-${index}`, creatorProfileId: players[0]!, entryFee: 0 } })
      }
      eq(result.status, 'started')
      ids.push(`rt-${index}`)
    }
    const histogram = monitorEventLoopDelay({ resolution: 1 })
    histogram.enable()
    const window = performance.now()
    const interval = setInterval(() => {
      for (const id of ids) {
        const state = runtime.getMatchStateCopy(id)
        if (state === null || state.phase !== 'round-active' || state.timing?.kind !== 'turn') continue
        const mover = state.round.currentPlayerId!
        if (state.control[mover] !== 'human') continue
        const view = runtime.getDelivery(id, mover)!.view.round as unknown as DominoRoundView
        runtime.submitClientCommand(id, mover, commandOfDecision(view, chooseDominoFallbackBotDecision(view), id))
      }
    }, 15)
    await sleep(4500)
    clearInterval(interval)
    histogram.disable()
    const elapsed = performance.now() - window
    const stats = runtime.getStats()
    console.log(`        ${ids.length} мача, ${(elapsed / 1000).toFixed(1)} s реално време: ${stats.transitions} прехода, ${stats.persistWrites} записа (p-max ${stats.persistMaxWriteMs.toFixed(2)} ms, общо ${stats.persistWriteMs.toFixed(0)} ms), event loop p99 ${(histogram.percentile(99) / 1e6).toFixed(1)} ms, max ${(histogram.max / 1e6).toFixed(1)} ms; отложени срокове ${stats.persistSystemBudgetDeferrals}, отложени стартове ${deferredStarts}`)
    ok(stats.transitions > 100, `real progress: ${stats.transitions}`)
    eq([stats.persistFaults, stats.faults, stats.persistNotWritten, stats.persistUnknown], [0, 0, 0, 0], 'no failures on a healthy database')
    // Паметта е равна на базата за всеки мач (тишина: прекъсваме клиента и сравняваме веднага, без изчакване между двете четения).
    for (const id of ids) {
      const info = runtime.getMatchInfo(id)!
      const durable = store.loadMatch(id) as Loose
      eq(durable.status, 'loaded')
      eq(durable.revision, info.revision, `${id}: durable revision`)
      eq(canon(durable.snapshot.state), canon(runtime.getMatchStateCopy(id)), `${id}: memory = durable`)
    }
    runtime.stop()
    const after = runtime.getStats()
    eq([after.activeGameTimers, after.releaseTimers, after.retryTimers], [0, 0, 0], 'no timer of the runtime is left')
    const audit = store.auditStore()
    ok(audit.status === 'ok' && audit.value.ok, `audit ${JSON.stringify(audit)}`)
  } finally {
    started?.stop()
    opened?.close()
    db.dispose()
  }
})

// ── [15] Изолация и документация ───────────────────────────────────────────

const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

await check('[15] изолация: runtime ползва store-а само през структурен интерфейс; без SQLite; без миграции; документацията описва Етап 4В', () => {
  const runtimeDir = resolve(__dirname, '../src/games/domino/runtime')
  eq(readdirSync(runtimeDir).sort(), ['dominoRuntime.ts', 'dominoRuntimeCore.ts', 'dominoRuntimeTime.ts', 'index.ts'])
  for (const file of readdirSync(runtimeDir)) {
    const source = readFileSync(join(runtimeDir, file), 'utf8')
    const code = stripComments(source)
    const imports = [...source.matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
    ok(imports.every((specifier) => specifier === '../engine/index.js' || specifier === '../persistence/index.js' || specifier === 'node:perf_hooks' || (specifier.startsWith('./') && specifier.endsWith('.js'))), `${file}: allowed imports only (${imports.join(', ')})`)
    ok(!/(store\/|node:sqlite|DatabaseSync|BEGIN IMMEDIATE|PRAGMA|Svara|Ludo|Belot)/.test(code), `${file}: no database and no other game`)
    ok(!/\b(setInterval|Math\.random|process\.env|console\.|WebSocket|require\()/.test(code), `${file}: no interval, randomness, environment, logging or socket`)
  }
  const core = stripComments(readFileSync(join(runtimeDir, 'dominoRuntimeCore.ts'), 'utf8'))
  ok(!/Atomics\.wait|setTimeout\([^)]*\)\s*;?\s*\n?\s*while|busy_timeout/.test(core), 'no synchronous waiting in the runtime')
  ok(/shiftDominoMatchTime/.test(core) && /DOMINO_RUNTIME_PERSIST_RETRY_DELAYS_MS/.test(core), 'the compensation and the backoff schedule are in the core')
  const packageJson = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> }
  eq(packageJson.scripts['check:domino-runtime-persistence-stage4v'], 'tsx scripts/checkDominoRuntimePersistenceStage4V.ts')
  eq(packageJson.scripts['bench:domino-runtime-persistence'], 'tsx scripts/benchDominoRuntimePersistence.ts')
  eq(readdirSync(resolve(__dirname, '../database/migrations')).filter((name) => /domino/i.test(name)), ['20261226_001_create_domino_store.sql', '20261226_002_add_domino_profile_stats_counters.sql', '20261226_003_campaigns_domino.sql', '20261226_004_campaigns_domino_reconciliation_cursor.sql'], 'only the prepared Domino migrations exist (9A store; 9B statistics counters and campaigns) (proven in check:domino-cancel-notice-stage9a [9])')
  const doc = readFileSync(resolve(__dirname, '../../docs/domino-architecture.md'), 'utf8')
  for (const phrase of [
    '## 29. Етап 4В', 'check:domino-runtime-persistence-stage4v', 'bench:domino-runtime-persistence', 'server-unavailable', 'infrastructure-pause', 'компенсация', 'неясен COMMIT',
    'match-start-failed', 'maxPersistedWorkMsPerTurn', 'maxPersistedClientWorkMsPerTurn', 'мек бюджет', 'acknowledgeMatchResult', 'markOutboxDelivered', 'persistence-revision-conflict',
    'DominoRuntimePersistence', 'ReplayRandom', 'persistWakeups', 'effectsForFinish', 'не е окончателен капацитет', 'без 4Г',
  ]) ok(doc.includes(phrase), `docs/domino-architecture.md: missing "${phrase}"`)
})

// ── Резултат ────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nDomino runtime persistence Stage 4V (check:domino-runtime-persistence-stage4v): ${passedChecks} passed, ${failedChecks} failed (${passedChecks + failedChecks} checks, ${assertions} assertions, ${seconds} s)`)
if (failedChecks > 0) process.exitCode = 1

/**
 * Общ хардуер за тестовете на Етап 3Б: истински SQLite, истински runtime и lifecycle, управляем часовник,
 * инжектиране на неуспешни записи (сигурно неуспешен / неясен COMMIT) и „рестарт на процеса“ (нови инстанции върху
 * същата база). Нищо не е част от production кода.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureServerDatabaseReady } from '../../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLifecycle, type SvaraClock } from '../../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime, type SvaraLateHumanContext, type SvaraMatchRuntime } from '../../src/games/svara/runtime/svaraMatchRuntime.js'
import { SvaraPersistenceError, type SvaraMatchPersistence, type SvaraStoredMatch } from '../../src/games/svara/runtime/svaraPersistence.js'
import { chooseMinimalSvaraBotDecision, type SvaraBotDecisionProvider } from '../../src/games/svara/runtime/svaraBotMinimalDecision.js'
import { SvaraMatchError, type SvaraMatchState } from '../../src/games/svara/engine/svaraMatch.js'
import { svaraProgressCommandId, svaraTimerCommandId } from '../../src/games/svara/runtime/svaraSystemCommandIds.js'

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export class FakeClock implements SvaraClock {
  time = 1_800_000_000_000
  jobs: Array<{ at: number; callback: () => void; active: boolean }> = []
  /** Всички някога насрочени callback-и (и отменените) — за тестове на „вече чакащ callback“. */
  everScheduled: Array<{ at: number; callback: () => void; job: { active: boolean } }> = []
  now = () => this.time
  schedule = (callback: () => void, delay: number) => {
    const job = { at: this.time + delay, callback, active: true }
    this.jobs.push(job)
    this.everScheduled.push({ at: job.at, callback, job })
    return () => { job.active = false }
  }
  defer = (callback: () => void) => this.schedule(callback, 0)
  /** Часовникът върви до момента `target`, като изпълнява активните таймери по ред. */
  advanceTo(target: number): void {
    for (;;) {
      const job = this.jobs.filter((j) => j.active && j.at <= target).sort((a, b) => a.at - b.at)[0]
      if (!job) break
      this.time = Math.max(this.time, job.at)
      job.active = false
      job.callback()
      this.jobs = this.jobs.filter((j) => j.active)
    }
    this.time = Math.max(this.time, target)
  }
  advanceBy(ms: number): void { this.advanceTo(this.time + ms) }
}

export type FaultMode = 'not-written' | 'unknown'
export type Fault = { match: (candidate: SvaraStoredMatch) => boolean; mode: FaultMode; times: number }
export type SystemCall = {
  id: string; type: string; outcome: 'applied' | 'duplicate' | 'error'; code?: string; command: Record<string, unknown>; at: number; revision: number
  /** Идентификаторите, които единствената функция за формиране на id дава за срока/автоматичната команда в този миг. */
  expectedIds: string[]
}

export type HarnessOptions = {
  seed?: number
  turnSeconds?: 15 | 20 | 30
  /** false → мач по старите правила (без тестовия режим). */
  botRules?: boolean
  botDecision?: SvaraBotDecisionProvider
  /** true → без подаден provider се ползват окончателните стратегии (3В); иначе тестовете на 3Б ползват минималната стратегия. */
  useStrategies?: boolean
  strategy?: 'cautious' | 'normal' | 'aggressive'
  clock?: SvaraClock & { time?: number }
  /** Извиква се при всеки опит за запис (след евентуалния инжектиран отказ). */
  onSaveAttempt?: (candidate: SvaraStoredMatch) => void
}

export class Harness {
  readonly matchId = 'm1'
  readonly clock: FakeClock | SvaraClock
  readonly faults: Fault[] = []
  readonly systemCalls: SystemCall[] = []
  readonly errors: unknown[] = []
  /** Видове системни команди, които се „задържат“ (хвърлят се преди изпълнение) — за достигане на гранични състояния. */
  readonly hold = new Set<string>()
  /** Видове системни команди, на които двигателят „отказва“ (инжектиран отказ на правилата, преди изпълнение). */
  readonly rejectSystem = new Set<string>()
  saveAttempts = 0
  successfulSaves = 0
  verifyCalls = 0
  runtime!: SvaraMatchRuntime
  lifecycle!: ReturnType<typeof createSvaraLifecycle>
  private rawRuntime!: SvaraMatchRuntime
  private serial = 0
  private constructor(readonly dir: string, readonly dbPath: string, readonly store: Awaited<ReturnType<typeof createSvaraMatchSnapshotStore>>, readonly options: HarnessOptions, clock: FakeClock | SvaraClock) {
    this.clock = clock
  }

  static async open(options: HarnessOptions = {}, clock?: FakeClock | SvaraClock): Promise<Harness> {
    process.env.SVARA_TEST_ENABLED = '1'
    process.env.SVARA_BOT_RULES_TEST = '1'
    const dir = mkdtempSync(join(tmpdir(), 'svara-3b-'))
    const dbPath = join(dir, 'isolated.sqlite')
    await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
    const store = await createSvaraMatchSnapshotStore(dbPath)
    const harness = new Harness(dir, dbPath, store, options, clock ?? new FakeClock())
    harness.boot()
    return harness
  }

  private persistence(): SvaraMatchPersistence {
    const harness = this
    return { ...this.store,
      save(candidate, expected, writeOptions) {
        harness.saveAttempts++
        harness.options.onSaveAttempt?.(candidate)
        const fault = harness.faults.find((f) => f.times > 0 && f.match(candidate))
        if (fault) {
          fault.times--
          if (fault.mode === 'not-written') throw new SvaraPersistenceError('write-failed', 'not-written')
          harness.store.save(candidate, expected, writeOptions)
          harness.successfulSaves++
          throw new SvaraPersistenceError('write-failed', 'unknown')
        }
        harness.store.save(candidate, expected, writeOptions)
        harness.successfulSaves++
      },
      verifyWrite(candidate, expected) { harness.verifyCalls++; return harness.store.verifyWrite!(candidate, expected) },
    }
  }

  /** Нови инстанции на runtime и lifecycle върху същата база (като нов процес). */
  private boot(restore = false): void {
    const seed = this.options.seed ?? 1
    const deal = mulberry32(seed), order = mulberry32(seed + 77)
    const raw = createSvaraMatchRuntime({ persistence: this.persistence(), now: this.clock.now,
      random: { nextInt: (max: number) => Math.floor(deal() * max) }, seatOrder: { nextInt: (max: number) => Math.floor(order() * max) },
      ...(this.options.botRules === false ? {} : { botRulesForTests: this.options.strategy ? { strategy: this.options.strategy } : {} }) })
    if (restore) raw.restoreMatchesForServer(this.store.loadActiveMatches())
    this.rawRuntime = raw
    // Прозрачна обвивка: записва всяка системна команда (id, вид, резултат), без да променя поведението.
    const calls = this.systemCalls
    this.runtime = { ...raw, executeSystemCommand: (matchId, id, command, writeOptions) => {
      if (this.hold.has(command.type)) throw new Error(`held:${command.type}`)
      const revision = raw.getMatchRevision(matchId)
      const expectedIds = raw.getRulesFacts(matchId).botRules
        ? [...raw.getDeadlinesForServer(matchId).map((d) => svaraTimerCommandId(matchId, d)), svaraProgressCommandId(matchId, revision, command.type)] : []
      const base = { id, type: command.type, command: command as unknown as Record<string, unknown>, at: this.clock.now(), revision, expectedIds }
      try {
        if (this.rejectSystem.has(command.type)) throw new SvaraMatchError('not-allowed', 'injected rejection')
        const result = raw.executeSystemCommand(matchId, id, command, writeOptions)
        calls.push({ ...base, outcome: result.status })
        return result
      } catch (error) { calls.push({ ...base, outcome: 'error', code: (error as { code?: string }).code }); throw error }
    } }
    this.lifecycle = createSvaraLifecycle(this.runtime, { clock: this.clock, onChange: () => {}, onError: (cause) => { this.errors.push(cause) },
      ...(this.options.botDecision ? { botDecision: this.options.botDecision } : this.options.useStrategies ? {} : { botDecision: chooseMinimalSvaraBotDecision }) })
  }

  /** „Рестарт на процеса“: старият lifecycle се спира, всичко се възстановява от базата. */
  restart(): void {
    this.lifecycle.shutdown()
    this.boot(true)
    this.safeSync()
  }

  state(): SvaraMatchState { return this.runtime.exportInternalStateForServer(this.matchId) }
  stored(): SvaraStoredMatch { return this.runtime.exportStoredMatchForServer(this.matchId) }
  fromDb(): SvaraStoredMatch { return this.store.load(this.matchId)! }

  /** Регистрира мача, сяда играчите, стартира и оставя lifecycle-а да пусне първото раздаване. */
  startMatch(ids: string[]): void {
    const [creator, ...others] = ids
    this.runtime.registerMatch({ matchId: this.matchId, creator: { playerId: creator! }, capacity: ids.length as 2 | 3 | 4, entryFee: 5000, startMode: 'manual', turnSeconds: this.options.turnSeconds ?? 15 })
    for (const id of others) this.runtime.executeParticipantCommand(this.matchId, { playerId: id }, `join-${id}`, { type: 'join-seat' })
    this.runtime.executeParticipantCommand(this.matchId, { playerId: creator! }, 'start', { type: 'start-match' })
    this.lifecycle.refresh(this.matchId)
    this.lifecycle.sync(this.matchId)
  }

  /** Човешка команда както я обработва lobby-то: първо изтеклите срокове, после командата, после преглед на таймерите. */
  user(playerId: string, command: Record<string, unknown>, opts: { revision?: number | 'current' | 'none'; context?: SvaraLateHumanContext; id?: string } = {}): { ok: true; status: 'applied' | 'duplicate' } | { ok: false; code: string } {
    this.safeSync()
    const revision = opts.revision === 'none' ? undefined : opts.revision === undefined || opts.revision === 'current' ? this.runtime.getMatchRevision(this.matchId) : opts.revision
    try {
      const result = this.runtime.executeParticipantCommand(this.matchId, { playerId }, opts.id ?? `u${++this.serial}`, command, revision, undefined, opts.context)
      this.lifecycle.refresh(this.matchId)
      this.safeSync()
      return { ok: true, status: result.status }
    } catch (error) {
      return { ok: false, code: (error as { code?: string }).code ?? String(error) }
    }
  }

  safeSync(): void { try { this.lifecycle.sync(this.matchId) } catch (cause) { this.errors.push(cause) } }

  /** Позволено действие на играча според текущите му опции (за човешки ходове в тестовете). */
  allowedAction(playerId: string): Record<string, unknown> | null {
    const options = this.runtime.getPlayerView(this.matchId, { playerId }).options
    if (!options || !options.canAct) return null
    if (options.fold) return { kind: 'fold' }
    if (options.noBet) return { kind: 'no-bet' }
    if (options.call !== null) return { kind: 'call' }
    return { kind: 'all-in' }
  }
  /** Контекстът на текущата възможност за закъсняла команда (решение 6). */
  lateContext(): SvaraLateHumanContext {
    const view = this.runtime.getLifecycleView(this.matchId)
    return { roundId: view.roundId!, actionVersion: view.actionVersion }
  }

  advance(ms: number): void { (this.clock as FakeClock).advanceBy(ms) }
  advanceTo(ms: number): void { (this.clock as FakeClock).advanceTo(ms) }
  now(): number { return this.clock.now() }

  deadline(kind: string) { return this.runtime.getDeadlinesForServer(this.matchId).find((d) => d.kind === kind) ?? null }
  actor(): string | null { return this.runtime.getLifecycleView(this.matchId).actorId }

  /** Часовникът върви до изтичането на хода на текущия играч (поемането от бота е веднага след него). */
  advanceToTurnDeadline(): void {
    const d = this.deadline('turn')
    if (!d) throw new Error('няма срок за ход')
    this.advanceTo(d.deadlineAt)
  }

  /** Часовникът върви, докато ходът е на играч (приключило е раздаването). */
  advanceToFirstTurn(): void {
    for (let i = 0; i < 40 && !this.deadline('turn'); i++) this.advance(500)
    if (!this.deadline('turn')) throw new Error('не се стигна до ход')
  }

  close(): void {
    try { this.lifecycle.shutdown() } catch { /* вече спрян */ }
    try { this.store.close() } catch { /* вече затворена */ }
    try { rmSync(this.dir, { recursive: true, force: true }) } catch { /* временна папка */ }
  }
}

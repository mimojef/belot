/**
 * dominoCrashHarness — страна на родителя за реалните тестове за надеждност на Домино (Етап 4Е). ТЕСТОВ код — извън `src`.
 * Стартира ОТДЕЛНИ процеси (dominoCrashWorker.ts), говори с тях по IPC, засича принудително прекратяване и разглежда базата с независима връзка.
 */
import { fork, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import type { CrashPlan } from './dominoCrashWorker.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any
const here = dirname(fileURLToPath(import.meta.url))
const serverDir = resolve(here, '..')
const workerFile = join(here, 'dominoCrashWorker.ts')

export class WorkerCrashed extends Error {
  constructor(readonly command: string, readonly exit: { code: number | null; signal: string | null }) {
    super(`worker exited during "${command}" (code ${exit.code}, signal ${exit.signal})`)
    this.name = 'WorkerCrashed'
  }
}

export type WorkerExit = { code: number | null; signal: string | null }

export class WorkerProcess {
  readonly child: ChildProcess
  readonly pid: number
  exited: WorkerExit | null = null
  #nextId = 1
  readonly #pending = new Map<number, { command: string; resolve: (value: Loose) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  readonly #exitWaiters: Array<(exit: WorkerExit) => void> = []
  readonly unsolicited: Loose[] = []

  private constructor(child: ChildProcess) {
    this.child = child
    this.pid = child.pid ?? -1
    child.on('message', (message: Loose) => {
      if (typeof message?.id === 'number') {
        const waiter = this.#pending.get(message.id)
        if (waiter === undefined) return
        this.#pending.delete(message.id)
        clearTimeout(waiter.timer)
        if (message.ok === true) waiter.resolve(message.result)
        else waiter.reject(new Error(`worker error in "${waiter.command}": ${String(message.error)}`))
      } else this.unsolicited.push(message)
    })
    child.on('exit', (code, signal) => {
      this.exited = { code, signal }
      for (const [id, waiter] of this.#pending) {
        clearTimeout(waiter.timer)
        waiter.reject(new WorkerCrashed(waiter.command, this.exited))
        this.#pending.delete(id)
      }
      for (const waiter of this.#exitWaiters.splice(0)) waiter(this.exited)
    })
  }

  /** Стартира нов процес на работника; връща, когато е готов да приема команди. */
  static async spawn(role: 'server' | 'lockholder' | 'external', file: string, extra: string[] = []): Promise<WorkerProcess> {
    const child = fork(workerFile, [`--role=${role}`, `--db=${file}`, ...extra], { cwd: serverDir, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    const worker = new WorkerProcess(child)
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error('the worker did not become ready')), 30_000)
      const check = setInterval(() => {
        if (worker.unsolicited.some((message) => message.ready === true)) { clearInterval(check); clearTimeout(timer); done() }
        else if (worker.exited !== null) { clearInterval(check); clearTimeout(timer); fail(new Error(`the worker exited at start: ${JSON.stringify(worker.exited)}`)) }
      }, 5)
    })
    return worker
  }

  get alive(): boolean {
    return this.exited === null
  }

  call(command: string, payload: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<Loose> {
    if (this.exited !== null) return Promise.reject(new WorkerCrashed(command, this.exited))
    const id = this.#nextId
    this.#nextId += 1
    return new Promise<Loose>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        rejectCall(new Error(`worker timeout in "${command}" after ${timeoutMs} ms`))
      }, timeoutMs)
      this.#pending.set(id, { command, resolve: resolveCall, reject: rejectCall, timer })
      this.child.send({ id, cmd: command, ...payload }, (error) => {
        if (error !== null) {
          const waiter = this.#pending.get(id)
          if (waiter !== undefined) { this.#pending.delete(id); clearTimeout(timer); rejectCall(error) }
        }
      })
    })
  }

  /** Изчаква процесът да завърши (по всякакъв начин). */
  waitExit(timeoutMs = 30_000): Promise<WorkerExit> {
    if (this.exited !== null) return Promise.resolve(this.exited)
    return new Promise<WorkerExit>((done, fail) => {
      const timer = setTimeout(() => fail(new Error('the worker did not exit in time')), timeoutMs)
      this.#exitWaiters.push((exit) => { clearTimeout(timer); done(exit) })
    })
  }

  /** Външно принудително прекратяване от родителя (в произволен момент) — реален kill на процеса. */
  kill(): void {
    if (this.exited === null) this.child.kill('SIGKILL')
  }

  /** Командата трябва да доведе до принудително прекратяване: отговор не идва; връща как е завършил процесът. */
  async expectCrash(command: string, payload: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<WorkerExit> {
    try {
      const answer = await this.call(command, payload, timeoutMs)
      throw new Error(`the worker answered "${command}" instead of crashing: ${JSON.stringify(answer).slice(0, 200)}`)
    } catch (error) {
      if (error instanceof WorkerCrashed) return error.exit
      throw error
    }
  }

  async arm(plan: CrashPlan): Promise<void> {
    await this.call('arm', { plan })
  }

  /** Грациозно спиране на работника след теста (без принудително прекратяване). */
  async close(): Promise<void> {
    if (this.exited !== null) return
    try { await this.call('exit', {}, 5000) } catch { /* вече приключва */ }
    try { await this.waitExit(5000) } catch { this.kill(); await this.waitExit(5000).catch(() => undefined) }
  }
}

// ── Преглед на базата (независима връзка; чете трайната истина, WAL се възстановява при отварянето) ──

export type MatchDump = {
  matchId: string
  revision: number
  status: string
  checksumOk: boolean
  snapshot: Loose | null
  results: Loose[]
  outbox: Loose[]
  players: Loose[]
}

export type DbDump = { matches: Record<string, MatchDump>; ledger: Loose[]; outboxAll: Loose[] }

export function inspectDb(file: string): DbDump {
  const db = new DatabaseSync(file)
  try {
    const matches: Record<string, MatchDump> = {}
    for (const row of db.prepare('SELECT match_id, revision, match_status, snapshot_json, snapshot_sha256 FROM domino_match_snapshots ORDER BY match_id').all() as Loose[]) {
      let snapshot: Loose | null = null
      try { snapshot = JSON.parse(row.snapshot_json) } catch { snapshot = null }
      matches[row.match_id] = {
        matchId: row.match_id,
        revision: Number(row.revision),
        status: row.match_status,
        checksumOk: createHash('sha256').update(row.snapshot_json, 'utf8').digest('hex') === row.snapshot_sha256,
        snapshot,
        results: db.prepare('SELECT * FROM domino_match_results WHERE match_id = ?').all(row.match_id) as Loose[],
        outbox: db.prepare('SELECT outbox_id, event_type, idempotency_key, delivered_at_ms FROM domino_outbox WHERE match_id = ? ORDER BY outbox_id').all(row.match_id) as Loose[],
        players: db.prepare('SELECT profile_id, seat, status, commitment, result_due, result_seen_at_ms, final_score FROM domino_match_players WHERE match_id = ? ORDER BY seat').all(row.match_id) as Loose[],
      }
    }
    let ledger: Loose[] = []
    try { ledger = db.prepare('SELECT match_id, profile_id, entry_type, amount FROM test_ledger ORDER BY match_id, entry_type, profile_id').all() as Loose[] } catch { ledger = [] }
    const outboxAll = db.prepare('SELECT outbox_id, match_id, event_type, idempotency_key, delivered_at_ms FROM domino_outbox ORDER BY outbox_id').all() as Loose[]
    return { matches, ledger, outboxAll }
  } finally {
    db.close()
  }
}

// ── Инварианти върху състоянието на мача (чиста логика) ─────────────────────

/** Всички плочки на рунда (ръце + купчина + верига): точно 28 различни идентификатора — без изгубени и дублирани плочки. */
export function tileIdsOf(state: Loose): number[] {
  const ids: number[] = []
  for (const hand of Object.values(state.round.hands as Record<string, number[]>)) ids.push(...hand)
  for (const slot of state.round.boneyard as Array<{ tile: number }>) ids.push(slot.tile)
  for (const entry of state.round.chain.tiles as Array<{ tile: number }>) ids.push(entry.tile)
  return ids
}

export function tilesConserved(state: Loose): boolean {
  const ids = tileIdsOf(state)
  return ids.length === 28 && new Set(ids).size === 28 && ids.every((id) => Number.isInteger(id) && id >= 0 && id < 28)
}

/** Сума на точките на всички участници (за проверка „няма двойно начисляване“). */
export function totalScore(state: Loose): number {
  return Object.values(state.scores as Record<string, number>).reduce((sum, value) => sum + value, 0)
}

/** Играчът на ход и оставащите срокове, спрямо дадена база (за „точно оставащо игрово време“). */
export function relativeTimes(state: Loose, base: number): Array<number | null> {
  const timing = state.timing
  if (timing === null || timing === undefined) return []
  return [
    (timing.kind === 'turn' ? timing.deadlineAt : timing.endsAt) - base,
    timing.kind === 'turn' && timing.botActionAt !== null ? timing.botActionAt - base : null,
    timing.kind === 'turn' && timing.resumeRequestedAt !== null ? timing.resumeRequestedAt - base : null,
    timing.startedAt - base,
  ]
}

/** Ledger: най-много една удръжка на участник, най-много едно изплащане, връщане само за удържаното; никога изплащане и връщане заедно. */
export function ledgerProblems(dump: DbDump): string[] {
  const problems: string[] = []
  const byMatch = new Map<string, Loose[]>()
  for (const row of dump.ledger) byMatch.set(row.match_id, [...(byMatch.get(row.match_id) ?? []), row])
  for (const [matchId, rows] of byMatch) {
    const of = (type: string): Loose[] => rows.filter((row) => row.entry_type === type)
    const debits = of('entry_debit')
    const payouts = of('winner_payout')
    const refunds = of('entry_refund')
    if (payouts.length > 1) problems.push(`${matchId}: ${payouts.length} payouts`)
    if (payouts.length > 0 && refunds.length > 0) problems.push(`${matchId}: both a payout and refunds`)
    if (refunds.length > 0 && refunds.length !== debits.length) problems.push(`${matchId}: refunds ${refunds.length} ≠ debits ${debits.length}`)
    for (const refund of refunds) if (!debits.some((debit) => debit.profile_id === refund.profile_id && debit.amount === refund.amount)) problems.push(`${matchId}: a refund to a profile that paid nothing (${refund.profile_id})`)
    const match = dump.matches[matchId]
    if (match !== undefined && match.status === 'finished' && payouts.length !== 1) problems.push(`${matchId}: finished with ${payouts.length} payouts`)
    if (match !== undefined && match.status === 'cancelled' && refunds.length !== debits.length) problems.push(`${matchId}: cancelled with ${refunds.length} of ${debits.length} refunds`)
    if (match !== undefined && match.status === 'in-progress' && (payouts.length > 0 || refunds.length > 0)) problems.push(`${matchId}: settlement of an unfinished match`)
  }
  return problems
}

/** outbox: най-много едно терминално събитие на мач и то е в съответствие със статуса; нищо не е „доставено“ от самите процеси. */
export function outboxProblems(dump: DbDump): string[] {
  const problems: string[] = []
  for (const match of Object.values(dump.matches)) {
    const terminal = match.outbox.filter((event) => event.event_type === 'match-finished' || event.event_type === 'match-cancelled')
    if (terminal.length > 1) problems.push(`${match.matchId}: ${terminal.length} terminal events`)
    if (match.status === 'finished' && !(terminal.length === 1 && terminal[0].event_type === 'match-finished')) problems.push(`${match.matchId}: finished without exactly one match-finished`)
    if (match.status === 'cancelled' && !(terminal.length === 1 && terminal[0].event_type === 'match-cancelled')) problems.push(`${match.matchId}: cancelled without exactly one match-cancelled`)
    if (match.status === 'in-progress' && terminal.length > 0) problems.push(`${match.matchId}: an in-progress match has a terminal event`)
    if (match.status === 'finished' && match.results.length !== 1) problems.push(`${match.matchId}: finished with ${match.results.length} result rows`)
    if (match.status !== 'finished' && match.results.length > 0) problems.push(`${match.matchId}: ${match.status} with a result row`)
    if (terminal.some((event) => event.delivered_at_ms !== null)) problems.push(`${match.matchId}: a terminal event was marked delivered by the process under test`)
    if (!match.checksumOk) problems.push(`${match.matchId}: checksum mismatch`)
  }
  return problems
}

/** Паралелно изпълнение с ограничение (сценариите са независими: собствена база и собствени процеси). */
export async function runLimited<T>(limit: number, tasks: ReadonlyArray<() => Promise<T>>): Promise<T[]> {
  const results: T[] = new Array(tasks.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= tasks.length) return
      results[index] = await tasks[index]!()
    }
  })
  await Promise.all(workers)
  return results
}

export const sleepMs = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

// Домино — връзка-обвивка с инжектиране на грешки на SQLite (Етап 4В). ТЕСТОВ код — извън `src`. Моделът е като в check:domino-store-stage4b
// (там остава непроменен): обвивката пренасочва към истинската връзка и по предикат хвърля грешка преди/след/вместо оператор.
import type { DatabaseSync } from 'node:sqlite'
import type { DominoStoreDatabase, DominoStoreStatement } from '../src/games/domino/store/dominoMatchStore.js'

export const sqliteError = (errcode: number, message = 'injected sqlite error'): Error => Object.assign(new Error(message), { code: 'ERR_SQLITE_ERROR', errcode })
export const E_BUSY = 5
export const E_LOCKED = 6
export const E_IOERR_WRITE = 778
export const E_IOERR_FSYNC = 1034
export const E_FULL = 13
export const E_CORRUPT = 11
export const E_GENERIC = 1

export type CallKind = 'exec' | 'run' | 'get' | 'all'
export type FaultEffect = 'throw-before' | 'run-then-throw' | 'rollback-then-throw'
export type Fault = { when: (call: { kind: CallKind; sql: string }) => boolean; effect: FaultEffect; error: unknown; remaining: number; hits: number }

export class FaultDb implements DominoStoreDatabase {
  readonly execLog: string[] = []
  readonly faults: Fault[] = []
  constructor(readonly real: DatabaseSync) {}
  inject(when: Fault['when'], error: unknown, options: { effect?: FaultEffect; times?: number } = {}): Fault {
    const fault: Fault = { when, effect: options.effect ?? 'throw-before', error, remaining: options.times ?? 1, hits: 0 }
    this.faults.push(fault)
    return fault
  }
  clear(): void { this.faults.length = 0 }
  private take(kind: CallKind, sql: string): Fault | undefined {
    const fault = this.faults.find((candidate) => candidate.remaining > 0 && candidate.when({ kind, sql }))
    if (fault !== undefined) { fault.remaining -= 1; fault.hits += 1 }
    return fault
  }
  exec(sql: string): void {
    this.execLog.push(sql)
    const fault = this.take('exec', sql)
    if (fault !== undefined) {
      if (fault.effect === 'run-then-throw') { this.real.exec(sql); throw fault.error }
      if (fault.effect === 'rollback-then-throw') { this.real.exec('ROLLBACK;'); throw fault.error }
      throw fault.error
    }
    this.real.exec(sql)
  }
  prepare(sql: string): DominoStoreStatement {
    const statement = this.real.prepare(sql)
    const guard = (kind: CallKind): void => {
      const fault = this.take(kind, sql)
      if (fault !== undefined) throw fault.error
    }
    return {
      run: (...params: unknown[]) => { guard('run'); return statement.run(...(params as never[])) },
      get: (...params: unknown[]) => { guard('get'); return statement.get(...(params as never[])) },
      all: (...params: unknown[]) => { guard('all'); return statement.all(...(params as never[])) },
    }
  }
  get isTransaction(): boolean { return this.real.isTransaction }
  close(): void { if (this.real.isOpen) this.real.close() }
}

/** Пълното четене на ред на snapshot (loadMatch, проверка след неясен COMMIT) — без другите заявки по match_id. */
export const SNAPSHOT_SELECT = /^SELECT match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256 FROM domino_match_snapshots WHERE match_id = \?$/
export const isSql = (pattern: RegExp, kind?: CallKind): Fault['when'] => (call) => (kind === undefined || call.kind === kind) && pattern.test(call.sql)
export const UPDATE_SNAPSHOT = /^UPDATE domino_match_snapshots SET format_version/
export const INSERT_SNAPSHOT = /^INSERT INTO domino_match_snapshots/

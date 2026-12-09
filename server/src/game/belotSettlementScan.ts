import type { PendingRoomFinal, PendingRoomFinalCursor } from '../db/activeRoomSnapshotStore.js'

/**
 * Етап 9Д.4В — довършване на неуредените финали на Белот мачове (траен маркер
 * room_status='finished' в active_room_snapshots) без рестарт.
 *
 * Ограничено: ≤ readLimit прочетени и ≤ processLimit обработени на цикъл.
 * Без starvation: keyset курсор (updated_at, room_id), който обикаля всички
 * редове и започва отначало след края. Backoff по мач (30 s → 15 min);
 * логът е само при първия неуспех и при достигане на тавана (без log storm).
 */
export type BelotSettlementState = 'settled' | 'pending'

export type BelotSettlementScanDeps = {
  list: (limit: number, after: PendingRoomFinalCursor | null) => PendingRoomFinal[]
  complete: (final: PendingRoomFinal) => BelotSettlementState
  now?: () => number
  log?: (line: string) => void
  readLimit?: number
  processLimit?: number
  backoffMs?: readonly number[]
}

export type BelotSettlementCycleReport = { read: number; processed: number; settled: number; wrapped: boolean }

export const BELOT_SETTLEMENT_READ_LIMIT = 100
export const BELOT_SETTLEMENT_PROCESS_LIMIT = 10
export const BELOT_SETTLEMENT_BACKOFF_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000, 600_000, 900_000]
const MAX_TRACKED_BACKOFFS = 2_000

export function createBelotSettlementScanner(deps: BelotSettlementScanDeps) {
  const now = deps.now ?? (() => Date.now())
  const log = deps.log ?? ((line: string) => console.error(line))
  const readLimit = deps.readLimit ?? BELOT_SETTLEMENT_READ_LIMIT
  const processLimit = deps.processLimit ?? BELOT_SETTLEMENT_PROCESS_LIMIT
  const delays = deps.backoffMs ?? BELOT_SETTLEMENT_BACKOFF_MS
  let cursor: PendingRoomFinalCursor | null = null
  const backoff = new Map<string, { attempts: number; nextAt: number }>()

  function runCycle(): BelotSettlementCycleReport {
    const report: BelotSettlementCycleReport = { read: 0, processed: 0, settled: 0, wrapped: false }
    let rows = deps.list(readLimit, cursor)
    report.read += rows.length
    if (rows.length === 0 && cursor !== null) {
      cursor = null
      report.wrapped = true
      rows = deps.list(readLimit, null)
      report.read += rows.length
    }
    const at = now()
    for (const row of rows) {
      const key = `${row.roomId}:v${row.stateVersion}`
      const wait = backoff.get(key)
      if (wait !== undefined && wait.nextAt > at) {
        cursor = { updatedAt: row.updatedAt, roomId: row.roomId }
        continue
      }
      if (report.processed >= processLimit) break
      cursor = { updatedAt: row.updatedAt, roomId: row.roomId }
      report.processed += 1
      let state: BelotSettlementState = 'pending'
      try {
        state = deps.complete(row)
      } catch (error) {
        state = 'pending'
        if (wait === undefined) log(`[belot-settlement] completion threw scope=${key}: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (state === 'settled') {
        backoff.delete(key)
        report.settled += 1
        continue
      }
      const attempts = (wait?.attempts ?? 0) + 1
      backoff.set(key, { attempts, nextAt: at + delays[Math.min(attempts - 1, delays.length - 1)]! })
      if (attempts === 1 || attempts === delays.length) {
        log(`[belot-settlement] final still unsettled scope=${key} attempts=${attempts} — retrying with backoff`)
      }
    }
    if (backoff.size > MAX_TRACKED_BACKOFFS) {
      for (const key of [...backoff.keys()].slice(0, backoff.size - MAX_TRACKED_BACKOFFS)) backoff.delete(key)
    }
    return report
  }

  return { runCycle, backoffSize: () => backoff.size }
}

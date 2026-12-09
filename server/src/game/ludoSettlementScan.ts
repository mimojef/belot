// Етап 9Д.3Г — изборът на приключили, още неуредени мачове на „Човече“ за
// периодичното довършване (без starvation).
//
//  - до readLimit прочетени реда на цикъл (курсор updated_at + match_id);
//  - до processLimit обработени мача на цикъл;
//  - курсорът сочи ПОСЛЕДНИЯ РАЗГЛЕДАН ред: при достигнат processLimit
//    неразгледаните редове остават след курсора и се взимат в следващия цикъл;
//  - при край на списъка (върнати < readLimit и всички разгледани) курсорът се
//    връща в началото; празен резултат при ненулев курсор → едно четене от
//    началото в същия цикъл (общо ≤ readLimit прочетени реда);
//  - заседнали (замразени / жив неприключил / backoff) редове се прескачат и
//    не могат да скрият останалите — всеки неуреден ред се разглежда поне веднъж
//    на всеки ceil(N / readLimit) цикъла;
//  - задържаните са изключени още в заявката; без собствени таймери.
import type { LudoMatchSnapshot } from './ludoMatchRuntime.js'
import type { LudoSettlementCursor, LudoUnsettledFinished } from '../db/activeLudoMatchSnapshotStore.js'

export type LudoCompletionState = 'done' | 'held' | 'pending'

export type LudoSettlementScanDeps = {
  list: (limit: number, after: LudoSettlementCursor | null) => LudoUnsettledFinished[]
  /** Замразен мач или още неприключил в паметта — не се урежда сега. */
  isBlocked: (matchId: string) => boolean
  complete: (snapshot: LudoMatchSnapshot) => LudoCompletionState
  now?: () => number
  log?: (line: string) => void
  readLimit?: number
  processLimit?: number
  backoffMs?: readonly number[]
}

export type LudoSettlementCycleReport = { read: number; examined: number; processed: number; wrapped: boolean }

export const LUDO_SETTLEMENT_READ_LIMIT = 100
export const LUDO_SETTLEMENT_PROCESS_LIMIT = 10
export const LUDO_SETTLEMENT_BACKOFF_MS: readonly number[] = [60_000, 120_000, 300_000, 600_000, 1_800_000]

export function createLudoSettlementScanner(deps: LudoSettlementScanDeps) {
  const now = deps.now ?? Date.now
  const log = deps.log ?? ((line: string) => console.error(line))
  const readLimit = deps.readLimit ?? LUDO_SETTLEMENT_READ_LIMIT
  const processLimit = deps.processLimit ?? LUDO_SETTLEMENT_PROCESS_LIMIT
  const backoffMs = deps.backoffMs ?? LUDO_SETTLEMENT_BACKOFF_MS
  const backoff = new Map<string, { attempts: number; nextAt: number }>()
  let cursor: LudoSettlementCursor | null = null
  let passSeen = new Set<string>()

  /** Край на обиколката: backoff записи за мачове, които вече не са неуредени, отпадат. */
  function endPass(): void {
    for (const matchId of backoff.keys()) if (!passSeen.has(matchId)) backoff.delete(matchId)
    passSeen = new Set()
    cursor = null
  }

  function runCycle(): LudoSettlementCycleReport {
    let rows = deps.list(readLimit, cursor)
    let wrapped = false
    if (rows.length === 0 && cursor !== null) {
      endPass()
      wrapped = true
      rows = deps.list(readLimit, null)
    }
    const at = now()
    let examined = 0
    let processed = 0
    for (const row of rows) {
      if (processed >= processLimit) break
      examined += 1
      cursor = { updatedAt: row.updatedAt, matchId: row.matchId }
      passSeen.add(row.matchId)
      if (row.snapshot === null || deps.isBlocked(row.matchId)) continue
      const state = backoff.get(row.matchId)
      if (state && at < state.nextAt) continue
      processed += 1
      const result = deps.complete(row.snapshot)
      if (result === 'pending') {
        const attempts = (state?.attempts ?? 0) + 1
        const delay = backoffMs[Math.min(attempts - 1, backoffMs.length - 1)]!
        backoff.set(row.matchId, { attempts, nextAt: at + delay })
        if (attempts === 1) log(`[ludo-settlement] completion pending match=${row.matchId} — next attempt in ${Math.round(delay / 1000)}s`)
      } else {
        if (state) log(`[ludo-settlement] completion ${result} match=${row.matchId} after ${state.attempts} pending attempt(s)`)
        backoff.delete(row.matchId)
      }
    }
    // Край на списъка: всичко върнато е разгледано и е по-малко от прозореца.
    if (examined === rows.length && rows.length < readLimit) {
      if (!wrapped || rows.length > 0) endPass()
    }
    return { read: rows.length, examined, processed, wrapped }
  }

  return {
    runCycle,
    /** За наблюдение/тестове. */
    getCursor: () => cursor,
    getBackoffSize: () => backoff.size,
  }
}

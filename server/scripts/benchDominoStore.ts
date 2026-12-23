/**
 * benchDominoStore — измерване на цената на ТРАЙНИЯ запис на Домино (Етап 4Б). НЕ е проверка и НЕ е доказателство за VPS.
 *
 * Условия: временна SQLite база във файл (WAL, synchronous = FULL, външни ключове, busy_timeout 0) — същите настройки като store-а; нищо не се
 * занижава заради скоростта. Всички измервания са на ЕДНА нишка (синхронен запис блокира event loop-а за времето на записа).
 *
 *   [A] сериализация с обратна проверка + SHA-256 (без база)
 *   [B] запис на преход: обикновен, край на мача (резултат + участници + outbox), създаване на мач
 *   [C] стъпаловиден модел на системните действия: K последователни трайни действия (двигател + запис) — общо синхронно време
 *   [D] пакетно маркиране на stoppedAt (SIGTERM): N мача в една транзакция
 *   [E] възстановяване при старт: четене на всички активни мачове + запис на ревизия +1 по мач
 *   [F] търсене на активно участие по профил
 *
 * Пускане: npm run bench:domino-store (от папка server). По избор: `-- --dir=D:\tmp` (папка за временната база — друг диск), `-- --quick`.
 */
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { serializeDominoMatchSnapshot } from '../src/games/domino/persistence/index.js'
import { createDominoMatchStore, prepareDominoRecoveryCandidate, type DominoMatchStore, type DominoTableRecordInput } from '../src/games/domino/store/index.js'
import type { DominoMatchState } from '../src/games/domino/engine/index.js'
import { createIsolatedDominoTestDb } from './dominoTestDb.js'
import { Table, calm } from './dominoTestTable.js'

const dirArg = process.argv.find((arg) => arg.startsWith('--dir='))?.slice('--dir='.length)
const QUICK = process.argv.includes('--quick')

const pct = (values: readonly number[], p: number): number => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]!
const stats = (values: readonly number[], digits = 2): string =>
  `p50 ${pct(values, 0.5).toFixed(digits)} / p95 ${pct(values, 0.95).toFixed(digits)} / p99 ${pct(values, 0.99).toFixed(digits)} / max ${Math.max(...values).toFixed(digits)} (n=${values.length})`

const tableRecord = (state: DominoMatchState): DominoTableRecordInput => ({
  matchId: state.matchId, tableId: `tbl-${state.matchId}`, creatorProfileId: state.playerOrder[0]!, entryFee: 500, capacity: state.initialPlayerCount,
  turnSeconds: state.config.turnSeconds, targetScore: state.config.targetScore, startedAt: state.updatedAt, settings: {},
})

type Step = { revision: number; savedAt: number; state: DominoMatchState }
/** Предварително построен мач (двигателят не се измерва тук): началното състояние и всички преходи. */
function buildMatch(index: number, players: 2 | 4, prefix: string): { initial: Step; steps: Step[]; table: Table } {
  const ids = Array.from({ length: players }, (_, seat) => `${prefix}${index}p${seat}`)
  const table = new Table(players, 900_000 + index, { matchId: `${prefix}${index}`, playerIds: ids, targetScore: players === 2 ? 60 : 120 })
  const initial: Step = { revision: 1, savedAt: table.state.updatedAt, state: table.state }
  const steps: Step[] = []
  while (table.state.phase !== 'finished') {
    table.apply(calm(table.state, table.rng()))
    steps.push({ revision: table.revision, savedAt: table.state.updatedAt, state: table.state })
  }
  return { initial, steps, table }
}

function createOnStore(store: DominoMatchStore, step: Step): void {
  const result = store.createMatch({ snapshot: { revision: step.revision, savedAt: step.savedAt, state: step.state }, table: tableRecord(step.state) })
  if (result.status !== 'committed') throw new Error(`create failed: ${JSON.stringify(result)}`)
}

const db = createIsolatedDominoTestDb(dirArg === undefined ? {} : { baseDir: dirArg })
console.log(`Domino store benchmark (local, NOT a VPS proof). Temporary database: ${db.dir} (${dirArg === undefined ? `system temp ${tmpdir()}` : 'given directory'}); WAL + synchronous=FULL; node ${process.version}`)
try {
  const store = await createDominoMatchStore(db.file, { failStop: (error) => { throw error } })
  const matchCount = QUICK ? 12 : 40

  // ── [A] Сериализация и контролна сума ─────────────────────────────────────
  const built = Array.from({ length: matchCount }, (_, index) => buildMatch(index, index % 2 === 0 ? 4 : 2, 'b'))
  const samples: Step[] = built.flatMap((item) => item.steps)
  const serializeTimes: number[] = []
  const hashTimes: number[] = []
  const sizes: number[] = []
  for (const step of samples.slice(0, 3000)) {
    let started = performance.now()
    const text = serializeDominoMatchSnapshot({ revision: step.revision, savedAt: step.savedAt, state: step.state })
    serializeTimes.push((performance.now() - started) * 1000)
    started = performance.now()
    createHash('sha256').update(text, 'utf8').digest('hex')
    hashTimes.push((performance.now() - started) * 1000)
    sizes.push(text.length)
  }
  console.log(`[A] сериализация с обратна проверка, µs:  ${stats(serializeTimes, 1)}`)
  console.log(`    SHA-256 на текста, µs:                 ${stats(hashTimes, 1)}; размер на snapshot ≤ ${Math.max(...sizes)} знака`)

  // ── [B] Запис на преход ───────────────────────────────────────────────────
  const createTimes: number[] = []
  const transitionTimes: number[] = []
  const finishTimes: number[] = []
  // Мачовете се редуват (кръгово), както при много едновременни маси.
  for (const item of built) {
    const started = performance.now()
    createOnStore(store, item.initial)
    createTimes.push(performance.now() - started)
  }
  const cursors = built.map(() => 0)
  let remaining = built.length
  while (remaining > 0) {
    for (const [index, item] of built.entries()) {
      const cursor = cursors[index]!
      if (cursor >= item.steps.length) continue
      const step = item.steps[cursor]!
      const started = performance.now()
      const result = store.saveTransition({ snapshot: { revision: step.revision, savedAt: step.savedAt, state: step.state }, expectedRevision: step.revision - 1 })
      const elapsed = performance.now() - started
      if (result.status !== 'committed') throw new Error(`save failed: ${JSON.stringify(result)}`)
      if (step.state.phase === 'finished') finishTimes.push(elapsed)
      else transitionTimes.push(elapsed)
      cursors[index] = cursor + 1
      if (cursor + 1 >= item.steps.length) remaining -= 1
    }
  }
  console.log(`[B] създаване на мач (4 таблици), ms:     ${stats(createTimes)}`)
  console.log(`    запис на преход, ms:                   ${stats(transitionTimes)}`)
  console.log(`    край на мача (резултат+участници+outbox), ms: ${stats(finishTimes)}`)
  const sequentialRate = 1000 / pct(transitionTimes, 0.5)
  console.log(`    последователна пропускателна способност при p50: ≈ ${sequentialRate.toFixed(0)} прехода/s на ЕДНА нишка (само записът; без двигател, мрежа и другите игри)`)

  // ── [C] Стъпаловиден модел на системните действия ─────────────────────────
  // K последователни трайни действия върху K различни мача (както при K едновременно изтекли срока в един цикъл на event loop-а).
  const active = Array.from({ length: 64 }, (_, index) => {
    const players: 2 | 4 = index % 2 === 0 ? 4 : 2
    const ids = Array.from({ length: players }, (_, seat) => `c${index}p${seat}`)
    const table = new Table(players, 700_000 + index, { matchId: `c${index}`, playerIds: ids, targetScore: 10_000 })
    createOnStore(store, { revision: 1, savedAt: table.state.updatedAt, state: table.state })
    return table
  })
  const budgetRows: Array<{ k: number; total: number[]; perAction: number[] }> = []
  for (const k of [1, 2, 4, 8, 16, 32, 64]) {
    const totals: number[] = []
    const rounds = QUICK ? 6 : 20
    for (let round = 0; round < rounds; round += 1) {
      const started = performance.now()
      for (let index = 0; index < k; index += 1) {
        const table = active[index]!
        table.apply(calm(table.state, table.rng()))
        const result = store.saveTransition({ snapshot: { revision: table.revision, savedAt: table.state.updatedAt, state: table.state }, expectedRevision: table.revision - 1 })
        if (result.status !== 'committed') throw new Error(`burst save failed: ${JSON.stringify(result)}`)
      }
      totals.push(performance.now() - started)
    }
    budgetRows.push({ k, total: totals, perAction: totals.map((value) => value / k) })
    console.log(`[C] ${String(k).padStart(2)} трайни действия подред — общо синхронно време, ms: ${stats(totals)}; на действие p95 ${(pct(totals, 0.95) / k).toFixed(2)}`)
  }
  const perActionP95 = pct(budgetRows.flatMap((row) => row.perAction), 0.95)
  const perActionP99 = pct(budgetRows.flatMap((row) => row.perAction), 0.99)
  console.log(`    на действие (двигател + запис), ms: p50 ${pct(budgetRows.flatMap((row) => row.perAction), 0.5).toFixed(2)} / p95 ${perActionP95.toFixed(2)} / p99 ${perActionP99.toFixed(2)}`)
  for (const budgetMs of [10, 20, 30]) console.log(`    бюджет ${budgetMs} ms на цикъл → най-много ${Math.max(1, Math.floor(budgetMs / perActionP95))} действия по p95 (${Math.max(1, Math.floor(budgetMs / perActionP99))} по p99)`)

  // ── [D] Пакетно маркиране на stoppedAt ────────────────────────────────────
  for (const n of QUICK ? [10, 50] : [10, 50, 100, 250]) {
    const batchTables = Array.from({ length: n }, (_, index) => {
      const players: 2 | 4 = index % 2 === 0 ? 4 : 2
      const ids = Array.from({ length: players }, (_, seat) => `d${n}x${index}p${seat}`)
      const table = new Table(players, 500_000 + n * 1000 + index, { matchId: `d${n}x${index}`, playerIds: ids })
      createOnStore(store, { revision: 1, savedAt: table.state.updatedAt, state: table.state })
      return table
    })
    const entries = batchTables.map((table) => ({ matchId: table.state.matchId, expectedRevision: 1 }))
    const started = performance.now()
    const result = store.markStopped(entries, batchTables[0]!.state.updatedAt + 10)
    const elapsed = performance.now() - started
    if (result.status !== 'done' || result.entries.some((entry) => entry.status !== 'marked')) throw new Error('markStopped failed')
    console.log(`[D] markStopped за ${String(n).padStart(3)} мача в една транзакция: ${elapsed.toFixed(1)} ms (${(elapsed / n).toFixed(2)} ms на мач)`)
  }

  // ── [E] Възстановяване при старт ──────────────────────────────────────────
  const activeCount = (store.listActiveCommitments() as { status: 'ok'; value: ReadonlyMap<string, string> }).value.size
  const loadStarted = performance.now()
  const loadedAll = store.loadActiveMatches()
  const loadMs = performance.now() - loadStarted
  if (loadedAll.status !== 'ok') throw new Error('load failed')
  const loadedCount = loadedAll.results.filter((item) => item.status === 'loaded').length
  console.log(`[E] четене и проверка на ${loadedCount} активни мача (${activeCount} участия): ${loadMs.toFixed(1)} ms (${(loadMs / loadedCount).toFixed(2)} ms на мач)`)
  const recoveryTimes: number[] = []
  const recoveryStarted = performance.now()
  for (const item of loadedAll.results) {
    if (item.status !== 'loaded') continue
    const prepared = prepareDominoRecoveryCandidate(item, item.snapshot.savedAt + 30_000)
    if (prepared.status !== 'ready') throw new Error('prepare failed')
    const started = performance.now()
    const result = store.saveTransition(prepared.input)
    recoveryTimes.push(performance.now() - started)
    if (result.status !== 'committed') throw new Error('recovery save failed')
  }
  console.log(`    запис на ревизия +1 по мач (по една транзакция): общо ${(performance.now() - recoveryStarted).toFixed(1)} ms; на мач, ms: ${stats(recoveryTimes)}`)

  // ── [F] Търсене по профил ─────────────────────────────────────────────────
  const profiles = [...(store.listActiveCommitments() as { status: 'ok'; value: ReadonlyMap<string, string> }).value.keys()]
  const lookupTimes: number[] = []
  for (let index = 0; index < 5000; index += 1) {
    const started = performance.now()
    store.findActiveMatchForProfile(profiles[index % profiles.length]!)
    lookupTimes.push((performance.now() - started) * 1000)
  }
  console.log(`[F] findActiveMatchForProfile при ${profiles.length} активни участия, µs: ${stats(lookupTimes, 1)}`)

  const audit = store.auditStore()
  console.log(`    цялост на базата след измерванията: ${audit.status === 'ok' && audit.value.ok ? 'ok' : JSON.stringify(audit)}`)
  console.log('\nПредложение за времеви бюджет (ПО ТОЗИ резултат; окончателната стойност — след измерване на VPS):')
  console.log(`  трайно системно действие ≈ p95 ${perActionP95.toFixed(2)} ms (p99 ${perActionP99.toFixed(2)} ms) локално; бюджет на цикъл на event loop-а 20 ms → ${Math.max(1, Math.floor(20 / perActionP95))} действия по p95; най-много едно действие се изпълнява винаги, дори над бюджета.`)
  store.close()
} finally {
  db.dispose()
}

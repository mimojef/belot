/**
 * profileSvaraSave3G.ts — Етап 3Г: профил на цената на един запис на мач (не е част от регресията).
 * Довежда реален мач само с ботове до зададена ревизия и мери поотделно: двигател (apply), планиране на срокове,
 * сериализация (строга и проста), лека проверка при запис, пълна проверка при зареждане, SQLite запис (INSERT/UPDATE),
 * и възстановяване. Медиана и p95 от повторения върху същия запис.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore, serializeSvaraStoredMatch } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLifecycle } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { validateSvaraStoredMatch } from '../src/games/svara/runtime/svaraStoredMatchValidation.js'
import { planSvaraDeadlines } from '../src/games/svara/runtime/svaraDeadlines.js'
import { assertSvaraMatchInvariants, applySvaraMatchCommand, copyRestoredSvaraMatchForServer } from '../src/games/svara/engine/svaraMatch.js'
import { FakeClock, mulberry32 } from './lib/svaraLifecycleHarness.js'

process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'
const targets = (process.argv.slice(2).map(Number).filter((n) => n > 0))
const revisions = targets.length ? targets : [100, 400, 1200]
const strategy = (process.env.PROFILE_STRATEGY ?? 'cautious') as 'cautious' | 'normal' | 'aggressive'

function measure(fn: () => void, runs: number): { p50: number; p95: number } {
  for (let i = 0; i < 3; i++) fn()
  const times: number[] = []
  for (let i = 0; i < runs; i++) { const t = performance.now(); fn(); times.push(performance.now() - t) }
  times.sort((a, b) => a - b)
  return { p50: times[Math.floor(times.length * 0.5)]!, p95: times[Math.floor(times.length * 0.95)]! }
}
const fmt = (m: { p50: number; p95: number }) => `${m.p50.toFixed(2)} / ${m.p95.toFixed(2)} ms`

const directory = mkdtempSync(join(tmpdir(), 'svara-profile-'))
const dbPath = join(directory, 'isolated.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
const store = await createSvaraMatchSnapshotStore(dbPath)
const clock = new FakeClock()
const deal = mulberry32(5), order = mulberry32(82)
const runtime = createSvaraMatchRuntime({ persistence: store, now: clock.now, random: { nextInt: (m: number) => Math.floor(deal() * m) }, seatOrder: { nextInt: (m: number) => Math.floor(order() * m) }, botRulesForTests: { strategy } })
const lifecycle = createSvaraLifecycle(runtime, { clock, onChange: () => {}, onError: () => {} })
runtime.registerMatch({ matchId: 'prof', creator: { playerId: 'p1' }, capacity: 4, entryFee: 5000, startMode: 'manual', anteIncreaseIntervalMs: 30 * 60_000, turnSeconds: 15 })
for (const id of ['p2', 'p3', 'p4']) runtime.executeParticipantCommand('prof', { playerId: id }, `join-${id}`, { type: 'join-seat' })
runtime.executeParticipantCommand('prof', { playerId: 'p1' }, 'start', { type: 'start-match' })
lifecycle.refresh('prof'); lifecycle.sync('prof')
console.log(`стратегия ${strategy}; 4 играча; цена на запис (p50 / p95) при растяща ревизия\n`)
let lastMetrics = store.getWriteMetricsForServer()
for (const target of revisions) {
  for (let i = 0; i < 400_000 && runtime.getMatchRevision('prof') < target && !runtime.isMatchFinished('prof'); i++) clock.advanceBy(500)
  if (runtime.isMatchFinished('prof')) { console.log(`мачът приключи при ревизия ${runtime.getMatchRevision('prof')}`); break }
  const snap = runtime.exportStoredMatchForServer('prof')
  const state = snap.state
  const json = JSON.stringify(snap)
  const sizes = { total: json.length, ledger: JSON.stringify(state.ledger).length, history: JSON.stringify(state.history).length, processed: JSON.stringify(state.processedCommands).length }
  const live = json.length - sizes.ledger - sizes.history - sizes.processed
  const lastCommand = Object.keys(state.processedCommands).length
  console.log(`ревизия ${snap.revision}: запис ${(sizes.total / 1024).toFixed(0)} kB (дневник ${(sizes.ledger / 1024).toFixed(0)}, история ${(sizes.history / 1024).toFixed(0)}, обработени команди ${(sizes.processed / 1024).toFixed(0)} [${lastCommand}], живо състояние ${(live / 1024).toFixed(0)} kB)`)
  console.log(`  JSON.stringify (прост)                      ${fmt(measure(() => { JSON.stringify(snap) }, 60))}`)
  console.log(`  сериализация със строга проверка + лека проверка  ${fmt(measure(() => { serializeSvaraStoredMatch(snap) }, 60))}`)
  console.log(`    от това: само строгият JSON.stringify с replacer  ${fmt(measure(() => { JSON.stringify(snap, function (this: Record<string, unknown>, key, value) { if (this[key] !== value) throw new Error(); return value }) }, 60))}`)
  console.log(`    от това: лека проверка (validate, без структура)  ${fmt(measure(() => { validateSvaraStoredMatch(snap, false) }, 60))}`)
  console.log(`      в нея: assertSvaraMatchInvariants               ${fmt(measure(() => { assertSvaraMatchInvariants(state) }, 60))}`)
  console.log(`      в нея: planSvaraDeadlines (сверка на плана)     ${fmt(measure(() => { planSvaraDeadlines(state, snap.revision, snap.deadlines, snap.deadlineSequence, 0) }, 60))}`)
  console.log(`  пълна проверка при зареждане (validate, пълна)   ${fmt(measure(() => { validateSvaraStoredMatch(JSON.parse(json)) }, 20))}`)
  console.log(`  JSON.parse                                      ${fmt(measure(() => { JSON.parse(json) }, 40))}`)
  console.log(`  copyRestoredSvaraMatchForServer                 ${fmt(measure(() => { copyRestoredSvaraMatchForServer(JSON.parse(json).state) }, 20))}`)
  // двигател: една безобидна команда върху това състояние (дубликат на обработена команда → без прилагане) и реален следващ ход
  const id = Object.keys(state.processedCommands)[0]!
  const sample = JSON.parse(state.processedCommands[id]!.fingerprint) as Record<string, unknown>
  console.log(`  двигател: applySvaraMatchCommand (дубликат)      ${fmt(measure(() => { try { applySvaraMatchCommand(state, sample as never, { now: clock.now() }) } catch { /* очаквано */ } }, 60))}`)
  const m1 = store.getWriteMetricsForServer()
  const writes = m1.writes - lastMetrics.writes
  if (writes > 0) console.log(`  реални записи в интервала (${writes}): сериализация+лека проверка ${((m1.serializeMs - lastMetrics.serializeMs) / writes).toFixed(2)} ms/запис, SQLite (BEGIN..COMMIT, fsync) ${((m1.sqliteMs - lastMetrics.sqliteMs) / writes).toFixed(2)} ms/запис, последен запис ${(m1.lastBytes / 1024).toFixed(0)} kB`)
  lastMetrics = m1
}
store.close()
try { rmSync(directory, { recursive: true, force: true }) } catch { /* временна папка */ }
lifecycle.shutdown()

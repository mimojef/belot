/**
 * stressRealTimersSvara3G.ts — Етап 3Г: закъснение на цикъла на събитията при ИСТИНСКИ таймери и едновременно изтичане
 * на срокове на много мачове (не е част от регресията).
 *
 *   npx tsx scripts/stressRealTimersSvara3G.ts <мачове> [секунди=30] [бюджет на тик в ms; 0 = без бюджет]
 *
 * N мача по новите правила стартират един след друг; никой човек не действа. В реално време настъпват две вълни от
 * съвпадащи срокове: край на раздаването (~4–5 s) и изтичане на първия ход (~20 s) — после ботовете действат на 1–2 s.
 * (Часът на runtime-а е замразен по време на стартирането, затова сроковете на всички мачове съвпадат.)
 * Закъснението се мери с monitorEventLoopDelay (резолюция 1 ms) след края на стартирането; отделно се засича и
 * най-дългата непрекъсната синхронна операция на таймерите на lifecycle-а. Локални резултати, не от VPS.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLifecycle, createSvaraRealClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'

process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'
const matches = Number(process.argv[2] ?? 25)
const seconds = Number(process.argv[3] ?? 30)
const budget = process.argv[4] === undefined ? undefined : Number(process.argv[4])

const directory = mkdtempSync(join(tmpdir(), 'svara-realtimers-'))
const dbPath = join(directory, 'isolated.sqlite')
await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
const store = await createSvaraMatchSnapshotStore(dbPath)
// Реален часовник; засичаме всеки callback на таймер на lifecycle-а.
const callbacks: number[] = []
const real = createSvaraRealClock((label, ms) => { if (label === 'svaraDeadline' || label === 'svaraContinuation') callbacks.push(ms) })
// Всички мачове се създават „в един и същ миг“ (часът на runtime-а е замразен по време на стартирането), затова техните
// срокове са на един и същ абсолютен момент — като при масово изтичане (напр. след пауза или едновременно създадени маси).
let frozenNow: number | null = Date.now()
const runtime = createSvaraMatchRuntime({ persistence: store, now: () => frozenNow ?? Date.now(), botRulesForTests: {} })
const lifecycle = createSvaraLifecycle(runtime, { clock: real, onChange: () => {}, onError: () => {}, ...(budget !== undefined ? { tickBudgetMs: budget } : {}) } as never)
for (let i = 0; i < matches; i++) {
  const id = `t${i}`, players = 2 + (i % 3)
  runtime.registerMatch({ matchId: id, creator: { playerId: `a${i}` }, capacity: players as 2 | 3 | 4, entryFee: 5000, startMode: 'manual', turnSeconds: 15 })
  for (let p = 1; p < players; p++) runtime.executeParticipantCommand(id, { playerId: `${'bcd'[p - 1]}${i}` }, `j${p}`, { type: 'join-seat' })
  runtime.executeParticipantCommand(id, { playerId: `a${i}` }, 'start', { type: 'start-match' })
  lifecycle.refresh(id); lifecycle.sync(id)
}
frozenNow = null
callbacks.length = 0
const histogram = monitorEventLoopDelay({ resolution: 1 })
histogram.enable()
const probeStart = performance.now()
await new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000))
histogram.disable()
const ms = (ns: number) => (ns / 1e6).toFixed(1)
const sorted = [...callbacks].sort((a, b) => a - b)
const q = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!.toFixed(1) : '0'
console.log(`${matches} мача, ${seconds} s истинско време, бюджет на тик: ${budget === undefined ? 'подразбиращ се' : budget === 0 ? 'няма' : budget + ' ms'}`)
console.log(`  закъснение на цикъла: p50 ${ms(histogram.percentile(50))} ms; p99 ${ms(histogram.percentile(99))} ms; макс ${ms(histogram.max)} ms (измерено ${((performance.now() - probeStart) / 1000).toFixed(0)} s)`)
console.log(`  callback-и на lifecycle-а: ${callbacks.length}; p50 ${q(0.5)} ms; p95 ${q(0.95)} ms; макс ${q(1)} ms`)
const done = runtime.listMatchIds().filter((id) => runtime.getMatchRevision(id) > 8).length
console.log(`  мачове, в които ботовете вече действат: ${done}/${matches}; записи ${store.getWriteMetricsForServer().writes}`)
lifecycle.shutdown()
store.close()
try { rmSync(directory, { recursive: true, force: true }) } catch { /* временна папка */ }

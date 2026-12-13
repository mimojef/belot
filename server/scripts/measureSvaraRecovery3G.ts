/**
 * measureSvaraRecovery3G.ts — Етап 3Г: измерване на масовото възстановяване след рестарт (не е част от регресията).
 *
 *   prepare <база> <мачове> <ревизия> [стратегия]  — създава активни мачове само с ботове, всеки до зададената ревизия, в истинска SQLite база
 *   recover <база>                                 — НОВ процес: зарежда и възстановява всички активни мачове като при старт на сървъра
 *
 * Измерва се: четене и проверка на записите (loadActiveMatches), инсталиране в runtime-а (restoreMatchesForServer),
 * първоначалното преглеждане на сроковете на всеки мач (lifecycle.sync) — общо и „кога е готов“ всеки мач от началото
 * на възстановяването (първи / последен). Резултатите са от локален компютър, не от VPS.
 */

import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLifecycle } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { FakeClock, mulberry32 } from './lib/svaraLifecycleHarness.js'

process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'
const [mode, dbPath, a3, a4, a5] = process.argv.slice(2)

if (mode === 'prepare') {
  const matches = Number(a3), target = Number(a4), strategy = (a5 ?? 'cautious') as 'cautious' | 'normal' | 'aggressive'
  await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath! })
  const store = await createSvaraMatchSnapshotStore(dbPath!)
  const clock = new FakeClock()
  clock.time = Date.now() + 600_000 // срокове в близко бъдеще (реална епоха): без просрочени команди при възстановяването
  const deal = mulberry32(11), order = mulberry32(88)
  const runtime = createSvaraMatchRuntime({ persistence: store, now: clock.now, random: { nextInt: (m: number) => Math.floor(deal() * m) }, seatOrder: { nextInt: (m: number) => Math.floor(order() * m) }, botRulesForTests: { strategy } })
  const lifecycle = createSvaraLifecycle(runtime, { clock, onChange: () => {}, onError: () => {} })
  for (let i = 0; i < matches; i++) {
    const id = `r${i}`, players = 2 + (i % 3)
    runtime.registerMatch({ matchId: id, creator: { playerId: `a${i}` }, capacity: players as 2 | 3 | 4, entryFee: 5000, startMode: 'manual', anteIncreaseIntervalMs: 30 * 60_000, turnSeconds: 15 })
    for (let p = 1; p < players; p++) runtime.executeParticipantCommand(id, { playerId: `${'bcd'[p - 1]}${i}` }, `j${p}`, { type: 'join-seat' })
    runtime.executeParticipantCommand(id, { playerId: `a${i}` }, 'start', { type: 'start-match' })
    lifecycle.refresh(id); lifecycle.sync(id)
  }
  const behind = () => runtime.listMatchIds().filter((id) => !runtime.isMatchFinished(id) && runtime.getMatchRevision(id) < target)
  for (let i = 0; i < 2_000_000 && behind().length > 0; i++) clock.advanceBy(500)
  const active = runtime.listMatchIds().filter((id) => !runtime.isMatchFinished(id))
  console.log(`подготвени ${active.length} активни мача (от ${matches}), ревизия ${Math.min(...active.map((id) => runtime.getMatchRevision(id)))}–${Math.max(...active.map((id) => runtime.getMatchRevision(id)))}`)
  lifecycle.shutdown()
  store.close()
} else if (mode === 'recover') {
  const started = performance.now()
  const store = await createSvaraMatchSnapshotStore(dbPath!)
  const t0 = performance.now()
  const snapshots = store.loadActiveMatches()
  const t1 = performance.now()
  const runtime = createSvaraMatchRuntime({ persistence: store })
  runtime.restoreMatchesForServer(snapshots)
  const t2 = performance.now()
  const lifecycle = createSvaraLifecycle(runtime, { onChange: () => {}, onError: () => {} })
  const ready: number[] = []
  for (const matchId of runtime.listMatchIds()) { lifecycle.sync(matchId); ready.push(performance.now() - t0) }
  const t3 = performance.now()
  const bytes = snapshots.reduce((sum, s) => sum + JSON.stringify(s).length, 0)
  const sizes = snapshots.map((s) => JSON.stringify(s).length).sort((x, y) => x - y)
  console.log(`възстановени ${snapshots.length} мача; записи общо ${(bytes / 1048576).toFixed(1)} MB (медиана ${(sizes[Math.floor(sizes.length / 2)]! / 1024).toFixed(0)} kB, макс ${(sizes[sizes.length - 1]! / 1024).toFixed(0)} kB); файл ${(statSync(dbPath!).size / 1048576).toFixed(1)} MB`)
  console.log(`  четене + проверка на записите (loadActiveMatches): ${(t1 - t0).toFixed(0)} ms`)
  console.log(`  инсталиране в runtime-а (restoreMatchesForServer):  ${(t2 - t1).toFixed(0)} ms`)
  console.log(`  първо преглеждане на сроковете (lifecycle.sync ×${snapshots.length}):  ${(t3 - t2).toFixed(0)} ms`)
  console.log(`  ОБЩО (синхронен блок на главната нишка): ${(t3 - t0).toFixed(0)} ms; първи мач готов след ${ready[0]!.toFixed(0)} ms; последен след ${ready[ready.length - 1]!.toFixed(0)} ms`)
  void started
  lifecycle.shutdown()
  store.close()
} else {
  console.log('употреба: prepare <база> <мачове> <ревизия> [стратегия] | recover <база>')
  process.exit(1)
}
void mkdtempSync; void tmpdir; void join; void rmSync

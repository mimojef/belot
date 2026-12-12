/**
 * Дете-процес за теста на Етап 3Б (С4): истински процес с истински таймери и SQLite. Умира нарочно по средата на
 * записа на командата на бота (преди COMMIT или веднага след него), а следващият процес възстановява от базата.
 *
 *   npx tsx scripts/lib/svaraLifecycleChild.ts prepare <база> <изход.json> <before-commit|after-commit>
 *   npx tsx scripts/lib/svaraLifecycleChild.ts resume  <база> <изход.json> <милисекунди>
 */

import { writeFileSync } from 'node:fs'
import { createSvaraMatchSnapshotStore } from '../../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLifecycle } from '../../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime } from '../../src/games/svara/runtime/svaraMatchRuntime.js'
import type { SvaraMatchPersistence, SvaraStoredMatch } from '../../src/games/svara/runtime/svaraPersistence.js'
import { chooseMinimalSvaraBotDecision } from '../../src/games/svara/runtime/svaraBotMinimalDecision.js'
import { describeSvaraLifecycle } from '../../src/games/svara/engine/svaraMatch.js'

process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'
const [mode, dbPath, outFile, arg] = process.argv.slice(2) as [string, string, string, string | undefined]
const store = await createSvaraMatchSnapshotStore(dbPath)
const lastType = (c: SvaraStoredMatch): string => { const values = Object.values(c.state.processedCommands); return values.length ? (JSON.parse(values[values.length - 1]!.fingerprint) as { type: string }).type : '' }
const calls: Array<{ id: string; type: string; outcome: string; at: number; command: unknown }> = []
let inFlight: { id: string; command: unknown } | null = null
const wrap = (runtime: ReturnType<typeof createSvaraMatchRuntime>) => ({ ...runtime, executeSystemCommand: (matchId: string, id: string, command: any, writeOptions?: any) => {
  inFlight = { id, command }
  try { const result = runtime.executeSystemCommand(matchId, id, command, writeOptions); calls.push({ id, type: command.type, outcome: result.status, at: Date.now(), command }); return result }
  catch (error) { calls.push({ id, type: command.type, outcome: 'error', at: Date.now(), command }); throw error }
} })

if (mode === 'prepare') {
  const kill = arg as 'before-commit' | 'after-commit'
  let armed = false
  const persistence: SvaraMatchPersistence = { ...store, save(candidate, expected, options) {
    if (armed && lastType(candidate) === 'bot-act') {
      const record = { id: (inFlight as { id: string } | null)?.id ?? null, command: (inFlight as { command: unknown } | null)?.command ?? null, candidate, dbRevisionBefore: expected, committed: kill === 'after-commit' }
      if (kill === 'before-commit') { writeFileSync(outFile, JSON.stringify(record)); process.exit(77) }
      store.save(candidate, expected, options)
      writeFileSync(outFile, JSON.stringify(record))
      process.exit(78)
    }
    store.save(candidate, expected, options)
  } }
  const runtime = createSvaraMatchRuntime({ persistence, botRulesForTests: {} })
  const players = ['p1', 'p2', 'p3']
  runtime.registerMatch({ matchId: 'm1', creator: { playerId: 'p1' }, capacity: 3, entryFee: 5000, startMode: 'manual' })
  for (const id of players.slice(1)) runtime.executeParticipantCommand('m1', { playerId: id }, `join-${id}`, { type: 'join-seat' })
  runtime.executeParticipantCommand('m1', { playerId: 'p1' }, 'start', { type: 'start-match' })
  runtime.executeSystemCommand('m1', 'setup-1', { type: 'start-next-round' })
  const roundId = describeSvaraLifecycle(runtime.exportInternalStateForServer('m1')).roundId!
  runtime.executeSystemCommand('m1', 'setup-2', { type: 'finish-dealing', roundId })
  const view = describeSvaraLifecycle(runtime.exportInternalStateForServer('m1'))
  runtime.executeSystemCommand('m1', 'setup-3', { type: 'turn-timeout', playerId: view.actorId!, roundId, actionVersion: view.actionVersion })
  armed = true
  const lifecycle = createSvaraLifecycle(wrap(runtime) as never, { onChange: () => {}, onError: () => {}, botDecision: chooseMinimalSvaraBotDecision })
  lifecycle.sync('m1')
  lifecycle.refresh('m1')
  // Срокът на бота е след 1–2 s; процесът умира в записа на командата.
  setTimeout(() => { writeFileSync(outFile, JSON.stringify({ error: 'не стигна до записа' })); process.exit(2) }, 6000)
} else if (mode === 'resume') {
  const runtime = createSvaraMatchRuntime({ persistence: store }) // без тестовия флаг: версията е в състоянието
  runtime.restoreMatchesForServer(store.loadActiveMatches())
  const lifecycle = createSvaraLifecycle(wrap(runtime) as never, { onChange: () => {}, onError: () => {}, botDecision: chooseMinimalSvaraBotDecision })
  const startedAt = Date.now()
  const before = runtime.exportStoredMatchForServer('m1')
  lifecycle.sync('m1')
  lifecycle.refresh('m1')
  setTimeout(() => {
    const after = runtime.exportStoredMatchForServer('m1')
    writeFileSync(outFile, JSON.stringify({ startedAt, calls, before, after }))
    lifecycle.shutdown()
    store.close()
    process.exit(0)
  }, 3600)
}

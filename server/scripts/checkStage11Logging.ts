// Етап 11 (логване) — целеви проверки: пропуснати room_snapshot-и (11.1),
// повтарящи се грешки (11.2) и свързването им в index.ts. Накрая се измерва
// намалението на редовете при детерминиран сценарий (брой редове, не време).
// Старият брой = по един ред на пропуск/грешка (поведението преди Етап 11).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { WebSocket } from 'ws'
import {
  broadcastRoomSnapshots,
  drainRoomSnapshotSkipCounts,
  forgetRoomSnapshotSkipState,
} from '../src/core/broadcastRoomSnapshots.js'
import { createRoomSnapshotSkipDiagnostics } from '../src/diagnostics/roomSnapshotSkipDiagnostics.js'
import { createRepeatingErrorLog } from '../src/diagnostics/repeatingErrorLog.js'
import { createHumanParticipant } from '../src/core/createHumanParticipant.js'
import type { ConnectionId, ServerRoom } from '../src/core/serverTypes.js'

let passed = 0
let failed = 0
const report = console.log.bind(console)

function assert(condition: boolean, label: string): void {
  if (condition) {
    report(`  ✓ ${label}`)
    passed++
  } else {
    report(`  ✗ FAIL: ${label}`)
    failed++
  }
}

type Line = { level: 'log' | 'warn' | 'error'; text: string }

function capture(run: () => void): Line[] {
  const original = { log: console.log, warn: console.warn, error: console.error }
  const lines: Line[] = []
  for (const level of ['log', 'warn', 'error'] as const) {
    console[level] = (...args: unknown[]) => { lines.push({ level, text: args.map(String).join(' ') }) }
  }
  try {
    run()
  } finally {
    Object.assign(console, original)
  }
  return lines
}

// Участник без изпращане: всички тестове тук са по пътищата на пропуск (и един
// неуспешен build), затова стаята няма нужда от игрово състояние.
function room(id: string, participant: unknown): ServerRoom {
  const empty = { participant: null }
  return {
    id,
    config: {},
    seats: { bottom: { participant }, right: empty, top: empty, left: empty },
  } as unknown as ServerRoom
}

const offline = () => createHumanParticipant({ playerId: 'p1' })
const connected = () => createHumanParticipant({ playerId: 'p1', connectionId: 'c1' as ConnectionId })
const noSockets = new Map<ConnectionId, WebSocket>()
const socket = (readyState: number) => new Map([['c1' as ConnectionId, { readyState } as unknown as WebSocket]])

report('\n[S1] нормално несвързан играч: един ред на stdout, не грешка')
{
  drainRoomSnapshotSkipCounts()
  const lines = capture(() => { for (let i = 0; i < 500; i++) broadcastRoomSnapshots(room('r1', offline()), noSockets) })
  assert(lines.length === 1 && lines[0]!.level === 'log', `500 изпращания → 1 ред (got ${lines.length} ${lines[0]?.level})`)
  assert(lines[0]!.text === '[room-snapshot] skip room=r1 seat=bottom: participant not marked connected (isConnected=false, hasConnectionId=false)', 'текстът на реда е запазен')
  assert(drainRoomSnapshotSkipCounts().offline === 500, 'всички 500 пропуска са преброени')
}

report('\n[S2] доброволно напуснал: само брояч, никакъв ред')
{
  const left = { ...offline(), permanentlyLeftAt: 1 }
  const lines = capture(() => { for (let i = 0; i < 100; i++) broadcastRoomSnapshots(room('r2', left), noSockets) })
  const counts = drainRoomSnapshotSkipCounts()
  assert(lines.length === 0 && counts.left === 100, `0 реда, left=100 (got ${lines.length}, ${counts.left})`)
}

report('\n[S3] проблем със сокета остава warn; ред при всяка смяна на състоянието')
{
  const lines = capture(() => {
    for (let i = 0; i < 50; i++) broadcastRoomSnapshots(room('r3', connected()), noSockets)
    for (let i = 0; i < 50; i++) broadcastRoomSnapshots(room('r3', connected()), socket(WebSocket.CLOSING))
    for (let i = 0; i < 50; i++) broadcastRoomSnapshots(room('r3', connected()), socket(WebSocket.CLOSED))
  })
  assert(lines.length === 3 && lines.every((l) => l.level === 'warn'), `липсващ → CLOSING → CLOSED = 3 warn (got ${lines.length})`)
  assert(drainRoomSnapshotSkipCounts().socket === 150, 'socket=150')
}

report('\n[S4] противоречиви флагове са warn')
{
  const broken = { ...offline(), isConnected: true }
  const lines = capture(() => { for (let i = 0; i < 10; i++) broadcastRoomSnapshots(room('r4', broken), noSockets) })
  assert(lines.length === 1 && lines[0]!.level === 'warn', '1 warn')
  assert(drainRoomSnapshotSkipCounts().mismatch === 10, 'mismatch=10')
}

report('\n[S5] неуспешно изпращане: console.error всеки път (непроменено) + брояч')
{
  // Стая без игрово състояние → createRoomSnapshotMessage хвърля.
  const lines = capture(() => { for (let i = 0; i < 3; i++) broadcastRoomSnapshots(room('r5', connected()), socket(WebSocket.OPEN)) })
  assert(lines.length === 3 && lines.every((l) => l.level === 'error' && l.text.includes('broadcast failed room=r5')), `3 error реда (got ${lines.length})`)
  assert(drainRoomSnapshotSkipCounts().sendFailed === 3, 'sendFailed=3')
}

report('\n[S6] освобождаване на стаята чисти състоянието')
{
  const again = capture(() => broadcastRoomSnapshots(room('r1', offline()), noSockets))
  assert(again.length === 0, 'преди освобождаването същото състояние не се логва пак')
  const after = capture(() => { forgetRoomSnapshotSkipState('r1'); broadcastRoomSnapshots(room('r1', offline()), noSockets) })
  assert(after.length === 1, 'след forget → нов ред')
}

report('\n[S7] успешно изпращане нулира мястото; таван на стаите')
{
  const diagnostics = createRoomSnapshotSkipDiagnostics(3)
  assert(diagnostics.observeSkip('a', 'bottom', 'offline', 'x') === true, 'първи пропуск → ред')
  assert(diagnostics.observeSkip('a', 'bottom', 'offline', 'x') === false, 'повторен → без ред')
  diagnostics.observeSent('a', 'bottom')
  assert(diagnostics.trackedRoomCount() === 0, 'успешно изпращане освобождава записа')
  assert(diagnostics.observeSkip('a', 'bottom', 'offline', 'x') === true, 'ново прекъсване → пак ред')
  for (let i = 0; i < 100; i++) diagnostics.observeSkip(`room${i}`, 'top', 'socket', 's')
  assert(diagnostics.trackedRoomCount() === 3, `таван 3 стаи (got ${diagnostics.trackedRoomCount()})`)
  diagnostics.observeSkip('b', 'top', 'left', 's')
  assert(diagnostics.trackedRoomCount() === 3, "'left' не заема памет")
}

function createClockedLog(maxKeys?: number) {
  let nowMs = 0
  const written: unknown[][] = []
  const log = createRepeatingErrorLog({ maxKeys, now: () => nowMs, write: (...args) => written.push(args) })
  return { log, written, at: (ms: number) => { nowMs = ms }, text: (i: number) => String(written[i]?.[0]) }
}

report('\n[R1] първата грешка веднага със stack; еднаквите — обобщение на 60 s с точен брой')
{
  const { log, written, at, text } = createClockedLog()
  const error = new Error('SQLITE_BUSY')
  for (let ms = 0; ms < 60_000; ms += 250) { at(ms); log.error('[x] failed:', error); log.flush() }
  assert(written.length === 1 && written[0]![1] === error, 'веднага: prefix + самият error обект (stack)')
  at(60_000); log.flush()
  assert(written.length === 2 && text(1) === '[x] failed: [repeated 239x in 60s] Error: SQLITE_BUSY', `точен брой (got ${text(1)})`)
  at(120_000); log.flush()
  assert(written.length === 2 && log.size() === 0, 'тих прозорец → без ред, ключът изтича')
  at(121_000); log.error('[x] failed:', error)
  assert(written.length === 3 && written[2]![1] === error, 'след затишие пак се пише изцяло')
}

report('\n[R2] всяка различна грешка се пише веднага')
{
  const { log, written } = createClockedLog()
  const sqlite = (errcode: number) => Object.assign(new Error('boom'), { code: 'ERR_SQLITE_ERROR', errcode })
  const fixed = sqlite(5)
  log.error('[a]', fixed)
  log.error('[a]', fixed)
  log.error('[a]', Object.assign(new Error('boom'), { stack: fixed.stack, code: 'ERR_SQLITE_ERROR', errcode: 13 }))
  log.error('[a]', Object.assign(new Error('other'), { stack: fixed.stack }))
  log.error('[b]', fixed)
  log.error('[a]', fixed, 'room-2')
  const sameMessageOtherPath = new Error('boom')
  log.error('[a]', sameMessageOtherPath)
  assert(written.length === 6, `различен errcode/message/prefix/key/stack → 6 пълни реда, 1 повторение (got ${written.length})`)
  log.error('[a]', new Error('c', { cause: new Error('x') }))
  log.error('[a]', { code: 1 })
  log.error('[a]', { code: 2 })
  assert(written.length === 9, 'причини и не-Error стойности също се различават')
}

report('\n[R3] паметта е ограничена; бройките не се губят при изхвърляне и спиране')
{
  const { log, written, text } = createClockedLog(3)
  log.error('[a]', 'first'); log.error('[a]', 'first'); log.error('[a]', 'first')
  for (let i = 0; i < 1_000; i++) log.error('[a]', `different ${i}`)
  assert(log.size() === 3, `не повече от 3 ключа (got ${log.size()})`)
  assert(written.some((args) => String(args[0]) === '[a] [repeated 2x in 1s] first'), 'изхвърленият ключ е обобщен')
  log.error('[a]', 'different 999')
  log.flushAll()
  assert(text(written.length - 1) === '[a] [repeated 1x in 1s] different 999' && log.size() === 0, 'flushAll пише остатъка и чисти')
}

report('\n[W1] свързване в index.ts')
{
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8')
  const removal = source.slice(source.indexOf('function removeCommittedServerRoom'), source.indexOf('detachConnectionsBoundToRoom(nextState, roomId)'))
  assert(removal.includes('forgetRoomSnapshotSkipState(roomId)'), 'освобождаването на стая чисти диагностиката')
  assert((source.match(/repeatingErrorLog\.error\(/g) ?? []).length === 11, '11 места от бързите цикли')
  assert(/clearInterval\(repeatingErrorLogFlushInterval\)\s+repeatingErrorLog\.flushAll\(\)/.test(source), 'остатъкът се записва при спиране')
  const limited = source.split('\n').filter((line) => line.includes('repeatingErrorLog.error(')).join('\n')
  assert(!/match-economy|moderation|profile-deletion|auth|payout|tournament|shutdown/.test(limited), 'финансови/защитни/административни не са ограничени')
  for (const protectedText of ['match final NOT confirmed', 'write rejected (', "console.error('[profile-deletion] visibility poll failed:'"]) {
    assert(source.includes(protectedText), `непроменен ред: ${protectedText}`)
  }
}

report('\n[M] брой редове: преди (по един на събитие) → след')
{
  // 11.1: 20 игри × 500 версии, по едно отсъстващо място на всяка.
  const scenarios: [string, number, () => unknown][] = [
    ['несвързан играч', 20, offline],
    ['доброволно напуснал', 20, () => ({ ...offline(), permanentlyLeftAt: 1 })],
  ]
  for (const [name, games, participant] of scenarios) {
    const lines = capture(() => {
      for (let g = 0; g < games; g++) {
        const current = room(`m-${name}-${g}`, participant())
        for (let version = 0; version < 500; version++) broadcastRoomSnapshots(current, noSockets)
        forgetRoomSnapshotSkipState(current.id)
      }
    })
    report(`    11.1 ${name} (${games} игри × 500): ${games * 500} → ${lines.length} реда`)
  }
  // 11.2: една постоянна грешка в 250 ms цикъл за 10 минути.
  const { log, written, at } = createClockedLog()
  const error = new Error('database is locked')
  let before = 0
  for (let ms = 0; ms < 600_000; ms += 250) {
    at(ms); log.error('[matchmaking] processing error', error); before += 1
    if (ms % 5_000 === 0) log.flush()
  }
  log.flushAll()
  const summed = written.slice(1).reduce((total, args) => total + Number(/repeated (\d+)x/.exec(String(args[0]))?.[1] ?? 0), 1)
  report(`    11.2 постоянна грешка, 250 ms, 10 мин: ${before} → ${written.length} записа`)
  assert(summed === before, `сборът от бройките е точен (${summed}/${before})`)
}

report(`\nРезултат: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

/**
 * Етап 13 — „Свара“: отказани/повторени игрови команди и грешка при публикуване
 * (изолирана мигрирана база за всеки тест, контролиран часовник, без production данни).
 *
 *  [S1] остаряла revision → отказ + актуален snapshot САМО до подателя; състоянието не се променя
 *  [S2] „не е твоят ред“ → също snapshot до подателя
 *  [S3] чужд профил и напуснал играч не получават snapshot
 *  [S4] без двойно удържане: същият commandId → duplicate; нов commandId със стара revision → отказ
 *  [D1] диагностика: точно петте полета, без карти/токени; [D2] ограничена честота и памет
 *  [P1] грешка при един получател → останалите получават; автоматичният преход продължава
 *  [P2] грешка при ВСИЧКИ получатели → веригата от таймери и continuation продължава
 *  [P3] хвърлящ onChange не спира lifecycle-а
 *  [P4] грешка при публикуване на приключил мач → освобождаването от паметта пак се случва
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import { createSvaraLifecycle, type SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import {
  createSvaraRejectedCommandLog, SVARA_REJECT_LOG_PER_MATCH, SVARA_REJECT_LOG_TOTAL, SVARA_REJECT_LOG_WINDOW_MS,
} from '../src/games/svara/svaraRejectedCommandLog.js'

class Clock implements SvaraClock {
  time = 1_800_000_000_000
  jobs: Array<{ at: number; callback: () => void; active: boolean }> = []
  now = () => this.time
  schedule = (callback: () => void, delay: number) => {
    const job = { at: this.time + delay, callback, active: true }; this.jobs.push(job)
    return () => { job.active = false }
  }
  defer = (callback: () => void) => this.schedule(callback, 0)
  advance(ms: number) {
    const end = this.time + ms
    for (let count = 0; ; count++) {
      assert(count < 20_000, 'unbounded timer loop')
      const job = this.jobs.filter((j) => j.active && j.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!job) break
      this.time = job.at; job.active = false; job.callback()
    }
    this.time = end
  }
}

process.env.SVARA_TEST_ENABLED = '1'
let passed = 0, failed = 0, serial = 0
const cleanups: Array<() => void> = []
async function check(label: string, run: () => unknown | Promise<unknown>) {
  try { await run(); passed++; console.log(`  PASS ${label}`) } catch (cause) { failed++; console.error(`  FAIL ${label}`, cause instanceof Error ? cause.message : cause) }
}

async function database() {
  const directory = mkdtempSync(join(tmpdir(), 'svara-13-'))
  const file = join(directory, 'isolated.sqlite')
  await ensureServerDatabaseReady({ databaseFilePathOverride: file })
  cleanups.push(() => { try { rmSync(directory, { recursive: true, force: true }) } catch { /* Windows */ } })
  return createSvaraMatchSnapshotStore(file)
}

/** Маса за двама (a, b), раздадена и на ход; c е свързан, но не участва. */
async function table() {
  const store = await database()
  const clock = new Clock(), errors: string[] = [], lines: string[] = [], frames: any[] = []
  const lobby = createSvaraLobby({ persistence: store, clock, hasOtherGameCommitment: () => false,
    onError: (cause) => errors.push((cause as Error).message), writeCommandDiagnostics: (line) => lines.push(line) })
  lobby.initializeRecovery()
  cleanups.unshift(() => lobby.shutdown())
  /** Връзки, чието четене на сесията хвърля (напр. неуспешно четене от базата). */
  const broken = { players: new Set<string>(), when: () => true, thrown: 0 }
  for (const id of ['a', 'b', 'c']) lobby.attachConnection(id, { profileId: id,
    getSession: () => {
      if (broken.players.has(id) && broken.when()) { broken.thrown++; throw new Error('session store read failed') }
      return { account: { role: 'admin' }, profile: { profileId: id } }
    },
    send: (raw: unknown) => { frames.push({ to: id, ...(typeof raw === 'string' ? JSON.parse(raw) : raw as object) }) } })
  lobby.handle('a', { type: 'create_svara_table', requestId: 'r1', capacity: 2, entryFee: 5000, entryPercent: 1, startMode: 'auto' } as never)
  const matchId = frames.find((f) => f.type === 'svara_table_updated')?.table.matchId as string
  assert(matchId, `no table: ${JSON.stringify(frames)} ${errors}`)
  lobby.handle('b', { type: 'join_svara_table', requestId: 'r2', matchId } as never)
  clock.advance(10_000) // раздаването
  const stored = () => store.load(matchId)!
  const actor = () => stored().deadlines.find((d) => d.kind === 'turn')!.playerId!
  const other = () => (actor() === 'a' ? 'b' : 'a')
  function submit(playerId: string, command: object, expectedRevision = stored().revision, commandId = `cmd-${++serial}`) {
    const from = frames.length
    lobby.handle(playerId, { type: 'submit_svara_command', matchId, commandId, expectedRevision, command } as never)
    const replies = frames.slice(from)
    return { commandId, replies, to: (id: string) => replies.filter((f) => f.to === id).map((f) => f.type as string) }
  }
  return { store, clock, lobby, matchId, frames, errors, lines, broken, stored, actor, other, submit }
}

const isNextRound = (round: unknown, previous: string) => {
  const value = round as { kind?: string; roundId?: string } | null
  return value?.kind === 'ordinary' && value.roundId !== previous
}
const allIn = { type: 'act', action: { kind: 'all-in' } }
const fold = { type: 'act', action: { kind: 'fold' } }

try {
  await check('[S1] остаряла revision → отказ + актуален snapshot само до подателя; състоянието не се променя', async () => {
    const t = await table()
    const before = t.stored(), actor = t.actor()
    const sent = t.submit(actor, fold, before.revision - 1)
    assert.deepEqual(sent.to(actor), ['svara_command_error', 'svara_match_snapshot', 'svara_match_timing'])
    assert.equal(sent.replies[0].code, 'stale_action')
    assert.equal(sent.replies[0].commandId, sent.commandId)
    assert.equal(sent.replies[0].message, 'Играта вече е обновена. Опитай отново.')
    assert.equal(sent.replies[1].revision, before.revision)
    assert.equal(sent.replies.length, 3, 'nothing is sent to anyone else')
    assert.deepEqual(t.stored(), before)
  })

  await check('[S2] „не е твоят ред“ → отказ + snapshot само до подателя', async () => {
    const t = await table()
    const before = t.stored(), waiting = t.other()
    const sent = t.submit(waiting, fold)
    assert.deepEqual(sent.to(waiting), ['svara_command_error', 'svara_match_snapshot', 'svara_match_timing'])
    assert.equal(sent.replies[0].code, 'not_your_turn')
    assert.equal(sent.replies.length, 3)
    assert.deepEqual(t.stored(), before)
  })

  await check('[S3] чужд профил и напуснал играч не получават snapshot при отказ', async () => {
    const t = await table()
    const stranger = t.submit('c', fold)
    assert.deepEqual(stranger.to('c'), ['svara_command_error'])
    assert.equal(stranger.replies[0].code, 'not_a_participant')
    const quitter = t.actor()
    t.submit(quitter, { type: 'exit' })
    const after = t.submit(quitter, fold, 0)
    assert.deepEqual(after.to(quitter), ['svara_command_error'], JSON.stringify(after.replies))
    assert.equal(after.replies.length, 1)
  })

  await check('[S4] без двойно удържане: същият commandId → duplicate; нов commandId със стара revision → отказ', async () => {
    const t = await table()
    const actor = t.actor(), revision = t.stored().revision
    const stackBefore = t.stored().state.stacks[actor]!
    const first = t.submit(actor, allIn, revision)
    assert.equal(first.replies.find((f) => f.type === 'svara_command_result')?.status, 'applied')
    const applied = t.stored()
    assert(applied.state.stacks[actor]! < stackBefore, 'the bet debited chips once')
    const again = t.submit(actor, allIn, revision, first.commandId)
    assert.equal(again.replies.find((f) => f.type === 'svara_command_result')?.status, 'duplicate')
    assert(again.to(actor).includes('svara_match_snapshot'))
    assert.deepEqual(t.stored(), applied, 'same commandId changes nothing')
    const retried = t.submit(actor, allIn, revision)
    assert.equal(retried.replies[0].code, 'stale_action')
    assert(retried.to(actor).includes('svara_match_snapshot'))
    assert.deepEqual(t.stored(), applied, 'new commandId with the old revision changes nothing')
  })

  await check('[D1] диагностичният ред съдържа точно matchId, commandId, expectedRevision, actualRevision, reason', async () => {
    const t = await table()
    const revision = t.stored().revision
    const sent = t.submit(t.actor(), fold, revision - 1)
    assert.equal(t.lines.length, 1)
    assert(t.lines[0]!.startsWith('[svara-cmd-rejected] '))
    assert.deepEqual(JSON.parse(t.lines[0]!.slice('[svara-cmd-rejected] '.length)),
      { matchId: t.matchId, commandId: sent.commandId, expectedRevision: revision - 1, actualRevision: revision, reason: 'stale_action' })
  })

  await check('[D2] ограничена честота и памет (на маса и общо), пропуснатите само се броят', () => {
    let time = 0
    const lines: string[] = []
    const log = createSvaraRejectedCommandLog({ now: () => time, write: (line) => lines.push(line) })
    const entry = (matchId: string) => ({ matchId, commandId: 'x', expectedRevision: 1, actualRevision: 2, reason: 'stale_action' })
    for (let i = 0; i < 20; i++) log.record(entry('one'))
    assert.equal(lines.length, SVARA_REJECT_LOG_PER_MATCH)
    for (let i = 0; i < 1000; i++) log.record(entry(`m${i}`))
    assert.equal(lines.length, SVARA_REJECT_LOG_TOTAL)
    assert(log.trackedMatches() <= SVARA_REJECT_LOG_TOTAL)
    time = SVARA_REJECT_LOG_WINDOW_MS
    log.record(entry('one'))
    assert.equal(lines[SVARA_REJECT_LOG_TOTAL], `[svara-cmd-rejected] suppressed=${20 + 1000 - SVARA_REJECT_LOG_TOTAL}`)
    assert.equal(lines.length, SVARA_REJECT_LOG_TOTAL + 2)
    assert.equal(log.trackedMatches(), 1)
  })

  /** Сгъване → печели другият → показване → следващото раздаване се стартира само (continuation). */
  async function nextRoundDespite(brokenPlayers: string[]) {
    const t = await table()
    const roundId = (t.stored().state.round as { roundId: string }).roundId
    t.submit(t.actor(), fold)
    // Прекъсването засяга само автоматичните преходи след хода.
    t.broken.players = new Set(brokenPlayers)
    const from = t.frames.length
    // Без нито едно входящо съобщение до края.
    for (let spent = 0; spent < 60_000; spent += 500) {
      t.clock.advance(500)
      if (isNextRound(t.stored().state.round, roundId)) break
    }
    assert(isNextRound(t.stored().state.round, roundId), `the next round did not start: ${JSON.stringify(t.stored().state.round)}`)
    return { t, frames: t.frames.slice(from) }
  }

  await check('[P1] грешка при един получател → другият получава всичко; следващото раздаване тръгва само', async () => {
    const { t, frames } = await nextRoundDespite(['a'])
    assert(t.broken.thrown > 0 && t.errors.includes('session store read failed'), 'the fault is reported, not hidden')
    assert.equal(frames.filter((f) => f.to === 'a' && f.type === 'svara_match_snapshot').length, 0, 'fail closed: no data without a session')
    const last = frames.filter((f) => f.to === 'b' && f.type === 'svara_match_snapshot').at(-1)
    assert(last, 'the healthy recipient received no snapshot')
    assert.equal(last.revision, t.stored().revision)
  })

  await check('[P2] грешка при всички получатели → таймерите и continuation продължават', async () => {
    const { t } = await nextRoundDespite(['a', 'b', 'c'])
    assert(t.broken.thrown > 0)
  })

  await check('[P3] хвърлящ onChange не спира lifecycle-а (раздаване → ход → следващо раздаване)', async () => {
    const store = await database()
    const clock = new Clock(), errors: string[] = []
    const runtime = createSvaraMatchRuntime({ persistence: store, now: clock.now })
    runtime.registerMatch({ matchId: 'p3', creator: { playerId: 'a' }, capacity: 2, entryFee: 1000, startMode: 'manual' })
    runtime.executeParticipantCommand('p3', { playerId: 'b' }, 'join', { type: 'join-seat' })
    runtime.executeParticipantCommand('p3', { playerId: 'a' }, 'start', { type: 'start-match' })
    const lifecycle = createSvaraLifecycle(runtime, { clock, onChange: () => { throw new Error('publish failed') }, onError: (cause) => errors.push((cause as Error).message) })
    cleanups.unshift(() => lifecycle.shutdown())
    lifecycle.sync('p3') // стартът на раздаването е автоматична команда и минава през onChange
    clock.advance(10_000)
    const stored = () => store.load('p3')!
    const turn = stored().deadlines.find((d) => d.kind === 'turn')!
    assert(turn, 'dealing finished and the turn deadline exists')
    const roundId = (stored().state.round as { roundId: string }).roundId
    runtime.executeParticipantCommand('p3', { playerId: turn.playerId! }, 'fold', { type: 'act', action: { kind: 'fold' } })
    lifecycle.sync('p3')
    for (let spent = 0; spent < 60_000; spent += 500) {
      clock.advance(500)
      if (isNextRound(stored().state.round, roundId)) break
    }
    assert(isNextRound(stored().state.round, roundId), 'the next round did not start')
    assert(errors.includes('publish failed'))
  })

  await check('[P4] грешка при публикуване на приключил мач → освобождаването от паметта пак се случва', async () => {
    const t = await table()
    t.broken.players = new Set(['a'])
    t.broken.when = () => t.stored().state.phase === 'finished'
    t.clock.advance(30 * 60_000) // никой не играе — мачът приключва само по таймери
    assert.equal(t.stored().state.phase, 'finished')
    assert(t.broken.thrown > 0, 'the fault was injected')
    t.broken.players = new Set()
    t.clock.advance(60 * 60_000)
    assert.equal(t.lobby.getInviteTable(t.matchId), null, 'the finished match is still held in memory')
  })
} finally {
  for (const cleanup of cleanups) { try { cleanup() } catch { /* краят на теста */ } }
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

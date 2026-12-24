/**
 * checkLudoLifecycleDiagnostics.ts — net-recovery, Етап 1А-1 (T-LD1…T-LD8).
 *
 * Структурирана диагностика на Ludo lifecycle: [ludo-leave], [ludo-finish],
 * [ludo-link]. Две части:
 *
 *  A) in-process срещу РЕАЛНИЯ ludoMatchRuntime (без сървър): формат и
 *     whitelist, нормализация на `source`, парсер (стар клиент → непроменен
 *     резултат), класификация на leave резултата, причина за край по
 *     терминалния преход (а не по leftColors), събития за контрол,
 *     ограничения на обема (прозорец, cooldown, ограничени карти),
 *     поверителност, диагностика която никога не хвърля.
 *
 *  B) реален spawn-нат сървър + реални WebSocket клиенти (изолирана база):
 *     leave с различни `source`, already_left / not_participant / absent,
 *     естествен край след ранно напускане (leftCount > 0, но natural_win),
 *     forfeit_last_standing, disconnect → takeover → reconnect → reclaim,
 *     лог спам, непроменено поведение (ack-ове), без лични данни.
 *
 * Тестът никога не пише в проследяван файл: изолираното копие на index.ts
 * получава test-only initialStateFactory (по модела на checkLudoEconomy).
 */

import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import WebSocket from 'ws'
import {
  classifyLudoFinishReason,
  classifyLudoLeaveResult,
  createLudoLifecycleDiagnostics,
  decideLudoDisconnectLink,
  decideLudoReconnectLink,
  describeLudoControlEvents,
  formatLudoFinishLogLine,
  formatLudoLeaveLogLine,
  formatLudoLinkLogLine,
  LUDO_FINISH_LINES_PER_MINUTE,
  LUDO_LEAVE_LINES_PER_MINUTE,
  LUDO_LINK_KEY_COOLDOWN_MS,
  LUDO_LINK_LINES_PER_MINUTE,
  normalizeLudoLeaveSource,
  readLudoLeavePreState,
  readLudoPlayerLinkState,
} from '../src/diagnostics/ludoLifecycleDiagnostics.js'
import { parseClientMessage } from '../src/protocol/parseClientMessage.js'
import { createLudoMatchRuntime, type LudoMatchSnapshot } from '../src/game/ludoMatchRuntime.js'
import type { LudoRoom } from '../src/game/ludoRoomsStore.js'
import {
  createLudoE2eTestRegistrationHeaders,
  createLudoE2eTestVisitorId,
  enableDirectRegistrationInIsolatedDb,
  withLudoE2eRegistrationEnv,
} from './ludoE2eTestRegistration.js'

let passed = 0
let failed = 0
function pass(label: string): void { passed++; console.log(`  PASS  ${label}`) }
function fail(label: string, reason: unknown): void {
  failed++
  console.error(`  FAIL  ${label}: ${reason instanceof Error ? reason.message : String(reason)}`)
}
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); pass(label) } catch (error) { fail(label, error) }
}
function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)) }

console.log('\ncheckLudoLifecycleDiagnostics\n')

// ═══════════════════════════════════════════════════════════════════════════
// A) in-process
// ═══════════════════════════════════════════════════════════════════════════

let roomSerial = 0
let matchSerial = 0
function room(size: 2 | 4): LudoRoom {
  roomSerial += 1
  return {
    id: `room-${roomSerial}`, stake: 100, playerCount: size, manualStart: false,
    hostProfileId: 'p1', createdAt: 1,
    players: Array.from({ length: size }, (_, index) => ({
      connectionId: `c${index + 1}`, profileId: `p${index + 1}`,
      displayName: `Player ${index + 1}`, avatarUrl: null,
    })),
  }
}

/** 4 играча: червеният е на един точен ход от победата (3 пионки на finish 5, 1 на finish 4). */
function nearWinFourPlayerState(turnOrder: readonly string[]): any {
  const winnerColor = turnOrder[0]
  const pieces = turnOrder.flatMap((color) => ([0, 1, 2, 3] as const).map((slot) => {
    if (color !== winnerColor) return { color, slot, position: { kind: 'home', slot } }
    return { color, slot, position: { kind: 'finish', finishIndex: slot === 3 ? 4 : 5 } }
  }))
  return {
    turnOrder: [...turnOrder], activeColor: winnerColor, turnPhase: 'waiting_for_roll', diceValue: null, legalMoves: [],
    pieces, status: 'in_progress', winnerColor: null, turnVersion: 0, pendingExtraRoll: false, leftColors: [],
  }
}

function harness(options: { nearWin?: boolean; now?: () => number } = {}) {
  const lines: string[] = []
  const snapshots: LudoMatchSnapshot[] = []
  const diagnostics = createLudoLifecycleDiagnostics({ write: (line) => lines.push(line), ...(options.now ? { now: options.now } : {}) })
  const runtime = createLudoMatchRuntime({
    randomDie: () => 1,
    randomTwoPlayerCreatorColor: () => 'red',
    ...(options.nearWin ? { initialStateFactory: (turnOrder: readonly string[]) => nearWinFourPlayerState(turnOrder) } : {}),
    onSnapshot: (snapshot) => { snapshots.push(snapshot); diagnostics.recordSnapshot(snapshot) },
  })
  return { lines, snapshots, diagnostics, runtime }
}
const parseLine = (line: string): { tag: string; body: Record<string, any> } => {
  const space = line.indexOf(' ')
  return { tag: line.slice(0, space), body: JSON.parse(line.slice(space + 1)) }
}
const linesOf = (lines: readonly string[], tag: string) => lines.filter((line) => line.startsWith(`${tag} `)).map(parseLine).filter((entry) => entry.body.suppressed === undefined)

await check('[LD1a] normalizeLudoLeaveSource: липсва → unknown_legacy; известни → същите; всичко друго → invalid', () => {
  assert.equal(normalizeLudoLeaveSource(undefined), 'unknown_legacy')
  for (const known of ['back_confirm', 'exit_confirm', 'end_ack']) assert.equal(normalizeLudoLeaveSource(known), known)
  for (const bad of [null, '', 'BACK_CONFIRM', 'x', 0, 1, true, {}, [], 'unknown_legacy', 'invalid']) assert.equal(normalizeLudoLeaveSource(bad), 'invalid', `bad=${JSON.stringify(bad)}`)
})

await check('[LD1b] парсер: стар клиент → точно {type, matchId} (без ключ source); известен/непознат source не отхвърля съобщението', () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'leave_ludo_match', matchId: 'm1' })), { type: 'leave_ludo_match', matchId: 'm1' })
  assert.equal('source' in (parseClientMessage(JSON.stringify({ type: 'leave_ludo_match', matchId: 'm1' })) as object), false)
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'leave_ludo_match', matchId: 'm1', source: 'back_confirm' })), { type: 'leave_ludo_match', matchId: 'm1', source: 'back_confirm' })
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'leave_ludo_match', matchId: 'm1', source: 'hack' })), { type: 'leave_ludo_match', matchId: 'm1', source: 'invalid' })
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'leave_ludo_match', matchId: 'm1', source: null })), { type: 'leave_ludo_match', matchId: 'm1', source: 'invalid' })
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'leave_ludo_match', matchId: 'm1', source: 42 })), { type: 'leave_ludo_match', matchId: 'm1', source: 'invalid' })
  assert.equal(parseClientMessage(JSON.stringify({ type: 'leave_ludo_match', source: 'back_confirm' })), null, 'без matchId съобщението пак се отхвърля')
})

await check('[LD2] natural_win: ранно напускане (leftCount>0) НЕ прави мача forfeit — причината следва терминалния преход', () => {
  const h = harness({ nearWin: true })
  const start = h.runtime.createMatch(room(4), `m-${++matchSerial}`)
  assert.equal(start.state.activeColor, 'red')
  assert.equal(h.runtime.leave(start.matchId, 'p4').ok, true, 'p4 (yellow) напуска рано')
  assert.deepEqual(h.runtime.requestState('p1')!.state.leftColors, ['yellow'])
  const rev = h.runtime.requestState('p1')!.revision
  assert.equal(h.runtime.roll(start.matchId, 'p1', rev).ok, true)
  assert.equal(h.runtime.move(start.matchId, 'p1', rev + 1, 3).ok, true)
  const final = h.snapshots.at(-1)!
  assert.equal(final.state.status, 'finished')
  assert.equal(final.state.winnerColor, 'red')
  assert.equal(final.events.some((event) => event.type === 'player_forfeited'), false, 'терминалният преход не е forfeit')
  const finish = linesOf(h.lines, '[ludo-finish]')
  assert.equal(finish.length, 1)
  assert.equal(finish[0]!.body.reason, 'natural_win')
  assert.equal(finish[0]!.body.leftCount, 1, 'leftCount е само контекст')
  assert.equal(finish[0]!.body.winnerColor, 'red')
  assert.equal(finish[0]!.body.botControlledWinner, false)
  h.runtime.destroy()
})

await check('[LD3a] forfeit_last_standing: 2 играча, единият напуска', () => {
  const h = harness()
  const start = h.runtime.createMatch(room(2), `m-${++matchSerial}`)
  assert.equal(h.runtime.leave(start.matchId, 'p2').ok, true)
  const finish = linesOf(h.lines, '[ludo-finish]')
  assert.equal(finish.length, 1)
  assert.equal(finish[0]!.body.reason, 'forfeit_last_standing')
  assert.equal(finish[0]!.body.leftCount, 1)
  assert.equal(finish[0]!.body.winnerColor, h.snapshots.at(-1)!.state.winnerColor)
  h.runtime.destroy()
})

await check('[LD3b] forfeit_last_standing: 4→3→2→1 (leftCount=3); междинните напускания не пишат [ludo-finish]', () => {
  const h = harness()
  const start = h.runtime.createMatch(room(4), `m-${++matchSerial}`)
  for (const profileId of ['p2', 'p3']) {
    assert.equal(h.runtime.leave(start.matchId, profileId).ok, true)
    assert.equal(linesOf(h.lines, '[ludo-finish]').length, 0, 'още тече')
  }
  assert.equal(h.runtime.leave(start.matchId, 'p4').ok, true)
  const finish = linesOf(h.lines, '[ludo-finish]')
  assert.equal(finish.length, 1)
  assert.equal(finish[0]!.body.reason, 'forfeit_last_standing')
  assert.equal(finish[0]!.body.leftCount, 3)
  h.runtime.destroy()
})

await check('[LD3c] recovered_unknown: boot recovery на финален snapshot (без терминалните събития); еднократно на мач', () => {
  const h = harness()
  const start = h.runtime.createMatch(room(2), `m-${++matchSerial}`)
  h.runtime.leave(start.matchId, 'p2')
  h.lines.length = 0
  const finished = h.snapshots.at(-1)!
  const fresh = createLudoLifecycleDiagnostics({ write: (line) => h.lines.push(line) })
  fresh.recordRecoveredFinish(finished)
  fresh.recordRecoveredFinish(finished)
  fresh.recordSnapshot(finished)
  const finish = linesOf(h.lines, '[ludo-finish]')
  assert.equal(finish.length, 1, 'един ред на мач, колкото пъти и да се извика')
  assert.equal(finish[0]!.body.reason, 'recovered_unknown')
  assert.equal(classifyLudoFinishReason(null), 'recovered_unknown')
  assert.equal(classifyLudoFinishReason([]), 'natural_win')
  assert.equal(classifyLudoFinishReason([{ type: 'piece_moved' }, { type: 'player_forfeited' }]), 'forfeit_last_standing')
  h.runtime.destroy()
})

await check('[LD3d] двойно извикване на recordSnapshot за един финален snapshot → един ред', () => {
  const h = harness()
  const start = h.runtime.createMatch(room(2), `m-${++matchSerial}`)
  h.runtime.leave(start.matchId, 'p2')
  h.diagnostics.recordSnapshot(h.snapshots.at(-1)!)
  assert.equal(linesOf(h.lines, '[ludo-finish]').length, 1)
  h.runtime.destroy()
})

await check('[LD3e] botControlledWinner: победител под управление на бот в миг на финала', () => {
  const lines: string[] = []
  const diagnostics = createLudoLifecycleDiagnostics({ write: (line) => lines.push(line) })
  diagnostics.recordSnapshot({
    matchId: 'm-bot', state: { status: 'finished', winnerColor: 'red', leftColors: [] },
    players: [{ profileId: 'p1', color: 'red' }, { profileId: 'p2', color: 'blue' }], botControlledColors: ['red'], events: [{ type: 'piece_moved' }],
  })
  const finish = linesOf(lines, '[ludo-finish]')
  assert.equal(finish[0]!.body.botControlledWinner, true)
  assert.equal(finish[0]!.body.reason, 'natural_win')
})

await check('[LD4] leave: сървърно състояние преди leave() и класификация на резултата (ok / already_left / not_found / not_participant / unavailable)', () => {
  const h = harness()
  const start = h.runtime.createMatch(room(4), `m-${++matchSerial}`)
  const classify = (matchId: string, profileId: string) => {
    const pre = readLudoLeavePreState(h.runtime.getMatch(matchId), profileId)
    const outcome = h.runtime.leave(matchId, profileId)
    return { pre, result: classifyLudoLeaveResult(outcome, pre) }
  }
  const first = classify(start.matchId, 'p4')
  assert.deepEqual(first, { pre: { matchStatus: 'in_progress', alreadyLeft: false }, result: 'ok' })
  const again = classify(start.matchId, 'p4')
  assert.deepEqual(again, { pre: { matchStatus: 'in_progress', alreadyLeft: true }, result: 'already_left' })
  const outsider = classify(start.matchId, 'nobody')
  assert.deepEqual(outsider, { pre: { matchStatus: 'in_progress', alreadyLeft: false }, result: 'not_participant' })
  const missing = classify('no-such-match', 'p1')
  assert.deepEqual(missing, { pre: { matchStatus: 'absent', alreadyLeft: false }, result: 'not_found' })
  assert.equal(classifyLudoLeaveResult({ ok: false, code: 'ludo_match_unavailable' }, first.pre), 'unavailable')
  assert.equal(classifyLudoLeaveResult({ ok: false, code: 'ludo_match_action_rejected' }, first.pre), 'unavailable')
  // пост-финален ack
  const two = h.runtime.createMatch(room(2), `m-${++matchSerial}`)
  h.runtime.leave(two.matchId, 'p2')
  const ack = classify(two.matchId, 'p1')
  assert.deepEqual(ack, { pre: { matchStatus: 'finished', alreadyLeft: false }, result: 'ok' })
  const ackLeaver = classify(two.matchId, 'p2')
  assert.equal(ackLeaver.pre.matchStatus, 'finished')
  assert.equal(ackLeaver.result, 'ok', 'пост-финален ack има предимство пред „вече напуснал“')
  h.runtime.destroy()
})

await check('[LD5] source и диагностиката не влияят на leave(): същото състояние независимо от записания source', () => {
  const run = (source: string | undefined) => {
    const h = harness()
    const start = h.runtime.createMatch(room(4), `m-${++matchSerial}`)
    const pre = readLudoLeavePreState(h.runtime.getMatch(start.matchId), 'p3')
    const outcome = h.runtime.leave(start.matchId, 'p3')
    h.diagnostics.leave({ matchId: start.matchId, profileId: 'p3', source: normalizeLudoLeaveSource(source), pre, result: classifyLudoLeaveResult(outcome, pre) })
    const state = h.runtime.requestState('p1')!
    h.runtime.destroy()
    return JSON.stringify({ outcome, leftColors: state.state.leftColors, revision: state.revision, active: state.state.activeColor })
  }
  const baseline = run(undefined)
  for (const source of ['back_confirm', 'exit_confirm', 'end_ack', 'hack']) assert.equal(run(source), baseline, `source=${source}`)
})

await check('[LD6a] disconnect → takeover(origin=disconnect): решението огледално следва runtime-а (текуща връзка действа, стара се игнорира)', () => {
  const h = harness()
  const start = h.runtime.createMatch(room(2), `m-${++matchSerial}`)
  const colorOf = (profileId: string) => start.players.find((player) => player.profileId === profileId)!.color
  // стара връзка → runtime-ът не прави нищо; логът казва ignored_stale
  const staleState = readLudoPlayerLinkState(h.runtime, 'p2')
  const revisionBefore = h.runtime.requestState('p1')!.revision
  const stale = decideLudoDisconnectLink(staleState, 'c-old', 'p2')
  h.runtime.disconnect('p2', 'c-old')
  assert.equal(stale?.evt, 'ignored_stale')
  assert.equal(h.runtime.requestState('p1')!.revision, revisionBefore, 'runtime: без промяна')
  // текуща връзка → runtime-ът поема; логът казва disconnect
  const current = decideLudoDisconnectLink(readLudoPlayerLinkState(h.runtime, 'p2'), 'c2', 'p2')
  h.runtime.disconnect('p2', 'c2')
  assert.equal(current?.evt, 'disconnect')
  assert.equal(current?.bot, false)
  assert.equal(h.runtime.requestState('p1')!.revision, revisionBefore + 1, 'runtime: поемане от бот')
  h.diagnostics.link(stale)
  h.diagnostics.link(current)
  const links = linesOf(h.lines, '[ludo-link]')
  assert.deepEqual(links.map((entry) => entry.body.evt), ['takeover', 'ignored_stale', 'disconnect'])
  const takeover = links[0]!.body
  assert.equal(takeover.origin, 'disconnect', 'само събития за контрол в прехода → поемане след прекъсната връзка')
  assert.equal(takeover.profileId, 'p2')
  assert.equal(takeover.color, colorOf('p2'))
  assert.equal(takeover.connId, null)
  // втори disconnect при вече бот → bot:true (runtime-ът няма да направи нищо ново)
  const again = decideLudoDisconnectLink(readLudoPlayerLinkState(h.runtime, 'p2'), 'c2', 'p2')
  assert.equal(again?.bot, true)
  h.runtime.destroy()
})

await check('[LD6b] reconnect: логва се само смяна на връзката (идемпотентна заявка от същата връзка → нищо); reclaim е изричен', () => {
  const h = harness()
  const start = h.runtime.createMatch(room(2), `m-${++matchSerial}`)
  h.runtime.disconnect('p2', 'c2') // бот поема
  h.lines.length = 0
  // нова връзка
  const before = readLudoPlayerLinkState(h.runtime, 'p2')
  const entry = decideLudoReconnectLink(before, 'c2-new', 'p2')
  assert.ok(h.runtime.reconnect('p2', 'c2-new'))
  assert.equal(entry?.evt, 'reconnect')
  assert.equal(entry?.prevConnId, 'c2')
  assert.equal(entry?.bot, true)
  h.diagnostics.link(entry)
  // повторна заявка от същата връзка
  assert.equal(decideLudoReconnectLink(readLudoPlayerLinkState(h.runtime, 'p2'), 'c2-new', 'p2'), null)
  // след рестарт на сървъра connectionId е '' → prevConnId null
  assert.equal(decideLudoReconnectLink({ matchId: start.matchId, connectionId: '', color: 'red', matchStatus: 'in_progress', botControlled: false }, 'c9', 'p1')?.prevConnId, null)
  // reclaim (само явно искане) → human_control_resumed в snapshot-а
  assert.equal(h.runtime.reclaim(start.matchId, 'p2', 0).ok, true)
  const links = linesOf(h.lines, '[ludo-link]')
  assert.deepEqual(links.map((link) => link.body.evt), ['reconnect', 'reclaim'])
  assert.equal(links[1]!.body.profileId, 'p2')
  h.runtime.destroy()
})

await check('[LD6c] origin=deadline: поемане в преход с ход на бота; няма логика на runtime в модула (само събития)', () => {
  assert.deepEqual(describeLudoControlEvents([{ type: 'bot_takeover_started', color: 'red' }, { type: 'piece_moved' }]), [{ evt: 'takeover', color: 'red', origin: 'deadline' }])
  assert.deepEqual(describeLudoControlEvents([{ type: 'bot_takeover_started', color: 'blue' }]), [{ evt: 'takeover', color: 'blue', origin: 'disconnect' }])
  assert.deepEqual(describeLudoControlEvents([{ type: 'human_control_resumed', color: 'blue' }]), [{ evt: 'reclaim', color: 'blue' }])
  assert.deepEqual(describeLudoControlEvents([{ type: 'dice_accepted' }, { type: 'turn_advanced' }]), [])
  assert.equal(readLudoPlayerLinkState({ requestState: () => null, getMatch: () => undefined }, 'x'), null)
  assert.equal(readLudoPlayerLinkState({ requestState: () => { throw new Error('boom') }, getMatch: () => undefined }, 'x'), null, 'грешка → null, не хвърля')
  assert.equal(decideLudoDisconnectLink({ matchId: 'm', connectionId: 'c', color: 'red', matchStatus: 'finished', botControlled: false }, 'c', 'p'), null, 'приключил мач → runtime-ът не действа')
  assert.equal(decideLudoDisconnectLink(null, 'c', 'p'), null)
})

await check('[LD7] формат: един ред = един запис, whitelist на полета, без лични данни и без нови редове', () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0)
  const leave = formatLudoLeaveLogLine({ matchId: 'm\n1', profileId: 'p\u0000x', source: 'back_confirm', pre: { matchStatus: 'in_progress', alreadyLeft: false }, result: 'ok' }, now)
  const finish = formatLudoFinishLogLine({ matchId: 'm1', reason: 'natural_win', winnerColor: 'red', botControlledWinner: false, leftCount: 2 }, now)
  const link = formatLudoLinkLogLine({ evt: 'disconnect', matchId: 'm1', profileId: 'p1', connId: 'c1', bot: false, color: 'red', prevConnId: 'c0' }, 3, now)
  for (const line of [leave, finish, link]) {
    assert.equal(line.includes('\n'), false)
    assert.equal(line.includes('\u0000'), false)
    JSON.parse(line.slice(line.indexOf(' ') + 1))
  }
  assert.deepEqual(Object.keys(parseLine(leave).body), ['at', 'matchId', 'profileId', 'src', 'matchStatus', 'result'])
  assert.deepEqual(Object.keys(parseLine(finish).body), ['at', 'matchId', 'reason', 'winnerColor', 'botControlledWinner', 'leftCount'])
  assert.deepEqual(Object.keys(parseLine(link).body), ['at', 'evt', 'matchId', 'profileId', 'connId', 'color', 'bot', 'prevConnId', 'collapsed'])
  assert.equal(parseLine(leave).body.at, '2026-12-18T12:00:00.000Z')
  assert.equal(parseLine(leave).tag, '[ludo-leave]')
  const long = formatLudoLeaveLogLine({ matchId: 'x'.repeat(500), profileId: 'p', source: 'invalid', pre: { matchStatus: 'absent', alreadyLeft: false }, result: 'not_found' }, now)
  assert.ok(long.length < 400, `дълъг matchId се съкращава (${long.length})`)
  // входящ обект със странични полета никога не се сериализира като цяло
  const noisy = formatLudoLeaveLogLine({ matchId: 'm', profileId: 'p', source: 'end_ack', pre: { matchStatus: 'finished', alreadyLeft: true }, result: 'ok', email: 'a@b.c', cookie: 'secret', displayName: 'Ivan' } as any, now)
  for (const forbidden of ['a@b.c', 'secret', 'Ivan', 'email', 'cookie', 'displayName']) assert.equal(noisy.includes(forbidden), false, forbidden)
})

await check('[LD8a] обем: лимит на прозорец (60/мин за leave) с един обобщаващ ред за пропуснатите; всеки таг има собствен бюджет', () => {
  let clock = 1_000_000
  const lines: string[] = []
  const diagnostics = createLudoLifecycleDiagnostics({ write: (line) => lines.push(line), now: () => clock })
  const pre = { matchStatus: 'in_progress', alreadyLeft: false } as const
  for (let index = 0; index < 200; index++) diagnostics.leave({ matchId: `m${index}`, profileId: 'p', source: 'unknown_legacy', pre, result: 'ok' })
  assert.equal(lines.filter((line) => line.startsWith('[ludo-leave] ')).length, LUDO_LEAVE_LINES_PER_MINUTE)
  // наводняването на leave не изяжда бюджета на finish и link
  diagnostics.recordRecoveredFinish({ matchId: 'mf', state: { status: 'finished', winnerColor: 'red', leftColors: [] }, players: [], botControlledColors: [] })
  diagnostics.link({ evt: 'disconnect', matchId: 'ml', profileId: 'p', connId: 'c' })
  assert.equal(linesOf(lines, '[ludo-finish]').length, 1)
  assert.equal(linesOf(lines, '[ludo-link]').length, 1)
  clock += 61_000
  diagnostics.leave({ matchId: 'next', profileId: 'p', source: 'unknown_legacy', pre, result: 'ok' })
  const summary = lines.map((line) => line).filter((line) => line.startsWith('[ludo-leave] ') && line.includes('"suppressed"'))
  assert.equal(summary.length, 1)
  assert.equal(parseLine(summary[0]!).body.suppressed, 200 - LUDO_LEAVE_LINES_PER_MINUTE)
  assert.equal(lines.filter((line) => line.startsWith('[ludo-leave] ') && !line.includes('"suppressed"')).length, LUDO_LEAVE_LINES_PER_MINUTE + 1, 'новият прозорец пише отново')
  assert.equal(LUDO_FINISH_LINES_PER_MINUTE, 60)
})

await check('[LD8b] обем: [ludo-link] cooldown по ключ сгъва повторенията (collapsed), друг ключ не се засяга; лимит 120/мин', () => {
  let clock = 5_000_000
  const lines: string[] = []
  const diagnostics = createLudoLifecycleDiagnostics({ write: (line) => lines.push(line), now: () => clock })
  const entry = { evt: 'disconnect', matchId: 'm1', profileId: 'p1', connId: 'c1' } as const
  for (let index = 0; index < 10; index++) { diagnostics.link(entry); clock += 100 }
  diagnostics.link({ ...entry, profileId: 'p2' })
  assert.equal(linesOf(lines, '[ludo-link]').length, 2, '10 повторения на един ключ → 1 ред + 1 за другия профил')
  clock += LUDO_LINK_KEY_COOLDOWN_MS
  diagnostics.link(entry)
  const last = linesOf(lines, '[ludo-link]').at(-1)!
  assert.equal(last.body.collapsed, 9, 'сгънатите повторения се отчитат при следващия ред')
  // буря от различни ключове: картата е ограничена, редовете — лимитирани
  lines.length = 0
  clock += 120_000
  for (let index = 0; index < 5_000; index++) diagnostics.link({ evt: 'ignored_stale', matchId: `m${index}`, profileId: `p${index}`, connId: `c${index}` })
  assert.equal(lines.filter((line) => !line.includes('"suppressed"')).length, LUDO_LINK_LINES_PER_MINUTE)
})

await check('[LD8c] обем: картата за дедупликация на финали е ограничена (2000) и не расте безкрайно', () => {
  let clock = 9_000_000
  const lines: string[] = []
  const diagnostics = createLudoLifecycleDiagnostics({ write: (line) => lines.push(line), now: () => clock })
  const snapshot = (matchId: string) => ({ matchId, state: { status: 'finished', winnerColor: 'red', leftColors: [] }, players: [], botControlledColors: [] })
  for (let index = 0; index < 2_500; index++) {
    diagnostics.recordRecoveredFinish(snapshot(`m${index}`))
    if (index % 50 === 49) clock += 61_000 // нов прозорец, за да не режем по rate limit
  }
  lines.length = 0
  clock += 61_000
  diagnostics.recordRecoveredFinish(snapshot('m0')) // изместен от картата → вече не е „известен“
  diagnostics.recordRecoveredFinish(snapshot('m2499')) // още в картата → без втори ред
  assert.equal(linesOf(lines, '[ludo-finish]').length, 1)
})

await check('[LD9] диагностиката никога не хвърля: чупещ се писач и невалидни входове', () => {
  const diagnostics = createLudoLifecycleDiagnostics({ write: () => { throw new Error('disk full') } })
  diagnostics.leave({ matchId: 'm', profileId: 'p', source: 'invalid', pre: { matchStatus: 'absent', alreadyLeft: false }, result: 'not_found' })
  diagnostics.link({ evt: 'disconnect', matchId: 'm', profileId: 'p', connId: 'c' })
  diagnostics.link(null)
  diagnostics.recordSnapshot({ matchId: 'm', state: { status: 'finished', winnerColor: null, leftColors: [] }, players: [], botControlledColors: [], events: [] })
  diagnostics.recordSnapshot({} as any)
  diagnostics.recordRecoveredFinish({} as any)
})

// ═══════════════════════════════════════════════════════════════════════════
// B) реален сървър
// ═══════════════════════════════════════════════════════════════════════════

const sourceServerRoot = resolve(process.argv.slice(2).find((a) => a.startsWith('--server-root='))?.slice('--server-root='.length) ?? process.cwd())

async function findFreePort(): Promise<number> {
  return new Promise((resolveFree, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (addr === null || typeof addr === 'string') { reject(new Error('no port')); return }
      const p = addr.port
      srv.close(() => resolveFree(p))
    })
  })
}
async function retryRm(path: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try { await rm(path, { recursive: true, force: true }); return } catch { /* retry */ }
    await sleep(250)
  }
}
async function createIsolatedServerRoot() {
  const root = await mkdtemp(join(tmpdir(), 'belot-ludo-lifecycle-diag-'))
  const serverDir = join(root, 'server')
  await mkdir(serverDir, { recursive: true })
  await cp(join(sourceServerRoot, 'src'), join(serverDir, 'src'), { recursive: true, preserveTimestamps: true })
  await cp(join(sourceServerRoot, 'dist'), join(serverDir, 'dist'), { recursive: true, preserveTimestamps: true })
  await mkdir(join(serverDir, 'database', 'data'), { recursive: true })
  await cp(join(sourceServerRoot, 'database', 'migrations'), join(serverDir, 'database', 'migrations'), { recursive: true, preserveTimestamps: true })
  await cp(join(sourceServerRoot, 'package.json'), join(serverDir, 'package.json'), { preserveTimestamps: true })
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(join(sourceServerRoot, 'node_modules'), join(serverDir, 'node_modules'), linkType)
  await symlink(join(sourceServerRoot, '..', 'node_modules'), join(root, 'node_modules'), linkType)
  return { serverDir, dbFile: join(serverDir, 'database', 'data', 'belot-v2.sqlite'), cleanup: () => retryRm(root) }
}

// Test-only: инжектира се САМО в изолираното копие на index.ts (виж checkLudoEconomy.ts) —
// проследяваният server/src/index.ts никога не се отваря за писане. Само 4-играчни мачове.
async function patchIsolatedIndexForNearWin(serverDir: string): Promise<void> {
  const indexPath = join(serverDir, 'src', 'index.ts')
  const original = await readFile(indexPath, 'utf8')
  const needle = /const ludoMatchRuntime = createLudoMatchRuntime\(\{\r?\n  onSnapshot: \(snapshot\) => \{/
  if (!needle.test(original)) throw new Error('patch anchor not found in index.ts — update the test patch')
  const injected = `const ludoMatchRuntime = createLudoMatchRuntime({
  initialStateFactory: (turnOrder: readonly string[]) => {
    if (turnOrder.length !== 4) return undefined as any
    const winnerColor = turnOrder[0]
    const pieces = turnOrder.flatMap((color) => ([0, 1, 2, 3] as const).map((slot) => {
      if (color !== winnerColor) return { color, slot, position: { kind: 'home', slot } }
      return { color, slot, position: { kind: 'finish', finishIndex: slot === 3 ? 4 : 5 } }
    }))
    return { turnOrder: [...turnOrder], activeColor: winnerColor, turnPhase: 'waiting_for_roll', diceValue: null, legalMoves: [], pieces, status: 'in_progress', winnerColor: null, turnVersion: 0, pendingExtraRoll: false, leftColors: [] } as any
  },
  randomDie: () => 1 as any,
  onSnapshot: (snapshot) => {`
  await writeFile(indexPath, original.replace(needle, injected), 'utf8')
}

type RunningServer = { child: ChildProcessWithoutNullStreams; output(): string }
function startServer(serverDir: string, port: number): RunningServer {
  const chunks: string[] = []
  const child = spawn(process.execPath, [join('node_modules', 'tsx', 'dist', 'cli.mjs'), join('src', 'index.ts')], {
    cwd: serverDir, env: withLudoE2eRegistrationEnv({ ...process.env, PORT: String(port) }), stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c) => chunks.push(c)); child.stderr.on('data', (c) => chunks.push(c))
  return { child, output: () => chunks.join('') }
}
async function waitForHealth(port: number, timeoutMs = 40_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`)
      const body = await response.json()
      if (response.status === 200 && body.ok === true && body.gameWorkerLifecycle?.state === 'ready') return true
    } catch { /* retry */ }
    await sleep(200)
  }
  return false
}
async function killServer(server: RunningServer | null): Promise<void> {
  if (!server || server.child.exitCode !== null) return
  server.child.kill('SIGKILL')
  await new Promise<void>((r) => {
    const t = setTimeout(() => { server.child.kill('SIGKILL'); r() }, 8_000)
    server.child.once('exit', () => { clearTimeout(t); r() })
  })
}

type TestClient = { profileId: string; cookie: string; ws: WebSocket; frames: any[]; displayName: string }
const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
async function registerAndLogin(port: number, tag: string) {
  const email = `ludo-lifediag-${tag}-${runId}@example.test`
  const displayName = `LD${tag}${runId.slice(-5)}`
  const response = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...createLudoE2eTestRegistrationHeaders(runId, tag) },
    body: JSON.stringify({ email, password: 'LudoLifeDiag1!', displayName, gender: 'male', visitorId: createLudoE2eTestVisitorId(runId, tag) }),
  })
  const body = await response.json()
  if (response.status !== 200) throw new Error(`register ${tag} failed: ${JSON.stringify(body)}`)
  const cookie = (response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie'))?.split(';')[0] ?? null
  if (!cookie) throw new Error('no cookie returned')
  return { cookie, profileId: body.session.profile.profileId as string, displayName, email }
}
async function connectWs(port: number, cookie: string, profileId: string, displayName: string): Promise<TestClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } })
  const frames: any[] = []
  ws.on('message', (data) => { try { frames.push(JSON.parse(data.toString())) } catch { /* ignore */ } })
  await new Promise<void>((resolveOpen, reject) => { ws.once('open', () => resolveOpen()); ws.once('error', reject) })
  return { profileId, cookie, ws, frames, displayName }
}
const send = (c: TestClient, m: Record<string, unknown>): void => c.ws.send(JSON.stringify(m))
async function waitForFrame(c: TestClient, pred: (f: any) => boolean, timeoutMs = 10_000, label = 'frame'): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = c.frames.find(pred)
    if (found) return found
    await sleep(60)
  }
  throw new Error(`Timeout waiting for ${label} (frames: ${JSON.stringify(c.frames.map((f) => f.type))})`)
}
const latestSnapshotFrame = (c: TestClient): any => c.frames.filter((f) => f.type === 'ludo_game_started' || f.type === 'ludo_game_state').pop()

let dbFile = ''
function setWalletBalance(profileId: string, amount: number): void {
  const db = new DatabaseSync(dbFile, { open: true, enableForeignKeyConstraints: true, timeout: 5000 })
  try {
    db.prepare(`INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)
      ON CONFLICT(profile_id) DO UPDATE SET yellow_coins_balance = excluded.yellow_coins_balance`).run(profileId, amount)
  } finally { db.close() }
}
function walletBalance(profileId: string): number {
  const db = new DatabaseSync(dbFile, { open: true, enableForeignKeyConstraints: true })
  try {
    return ((db.prepare(`SELECT yellow_coins_balance FROM profile_wallets WHERE profile_id = ?`).get(profileId) as { yellow_coins_balance: number } | undefined)?.yellow_coins_balance) ?? 0
  } finally { db.close() }
}

const STAKE = 10_000
async function newPlayer(port: number, tag: string): Promise<TestClient & { email: string }> {
  const account = await registerAndLogin(port, tag)
  setWalletBalance(account.profileId, 50_000)
  const client = await connectWs(port, account.cookie, account.profileId, account.displayName)
  return Object.assign(client, { email: account.email })
}
async function startMatch(port: number, tag: string, size: 2 | 4): Promise<{ clients: Array<TestClient & { email: string }>; matchId: string }> {
  const clients: Array<TestClient & { email: string }> = []
  for (let index = 0; index < size; index++) clients.push(await newPlayer(port, `${tag}${index}`))
  send(clients[0]!, { type: 'create_ludo_room', stake: STAKE, playerCount: size, manualStart: false })
  const created = await waitForFrame(clients[0]!, (f) => f.type === 'ludo_room_updated', 10_000, `${tag} room`)
  for (let index = 1; index < size; index++) {
    send(clients[index]!, { type: 'join_ludo_room', ludoRoomId: created.room.id })
    if (index < size - 1) await waitForFrame(clients[0]!, (f) => f.type === 'ludo_room_updated' && f.room.players.length === index + 1, 5_000, `${tag} ${index + 1}/${size}`)
  }
  const started = await waitForFrame(clients[0]!, (f) => f.type === 'ludo_game_started', 10_000, `${tag} started`)
  for (const client of clients) await waitForFrame(client, (f) => f.type === 'ludo_game_started', 10_000, `${tag} started (each)`)
  return { clients, matchId: started.snapshot.matchId }
}

const isolated = await createIsolatedServerRoot()
dbFile = isolated.dbFile
await patchIsolatedIndexForNearWin(isolated.serverDir)
let server: RunningServer | null = null

type ParsedLine = { tag: string; body: Record<string, any> }
function serverLines(tag: string): ParsedLine[] {
  return (server?.output() ?? '').split(/\r?\n/).filter((line) => line.startsWith(`${tag} `)).map(parseLine).filter((entry) => entry.body.suppressed === undefined)
}
async function waitForServerLine(tag: string, predicate: (body: Record<string, any>) => boolean, label: string, timeoutMs = 8_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = serverLines(tag).find((entry) => predicate(entry.body))
    if (found) return found.body
    await sleep(80)
  }
  throw new Error(`Timeout waiting for ${tag} line: ${label} (have: ${JSON.stringify(serverLines(tag).map((e) => e.body))})`)
}

try {
  const port = await findFreePort()
  server = startServer(isolated.serverDir, port)
  console.log(`\nWaiting for server on port ${port}...`)
  if (!(await waitForHealth(port))) { console.error(server.output()); throw new Error('server did not become ready') }
  console.log('Server ready.\n')
  await enableDirectRegistrationInIsolatedDb(isolated.dbFile)

  // ── Мач 4P: ранни напускания с различни source → естествен край ───────────
  console.log('=== 4P: ранно напускане → естествена победа ===')
  const four = await startMatch(port, 'f', 4)
  const [F1, , F3, F4] = four.clients as [TestClient, TestClient, TestClient, TestClient]
  const outsider = await newPlayer(port, 'out')
  const everyone = [...four.clients, outsider]

  send(F4, { type: 'leave_ludo_match', matchId: four.matchId, source: 'back_confirm' })
  await waitForFrame(F4, (f) => f.type === 'ludo_match_left', 6_000, 'F4 ack (back_confirm)')
  send(F4, { type: 'leave_ludo_match', matchId: four.matchId, source: 'exit_confirm' })
  await waitForFrame(F4, (f) => f.type === 'ludo_match_left' && F4.frames.filter((x) => x.type === 'ludo_match_left').length >= 2, 6_000, 'F4 ack (повторно)')
  send(F3, { type: 'leave_ludo_match', matchId: four.matchId, source: 'hack' })
  await waitForFrame(F3, (f) => f.type === 'ludo_match_left', 6_000, 'F3 ack (invalid source)')
  send(outsider, { type: 'leave_ludo_match', matchId: four.matchId, source: 'end_ack' })
  await waitForFrame(outsider, (f) => f.type === 'ludo_match_left' || f.type === 'error', 6_000, 'outsider answer')
  await waitForFrame(F1, (f) => f.type === 'ludo_game_state' && f.snapshot.state.leftColors.length === 2, 6_000, 'F1 sees both leaves')

  await check('[B1] back_confirm: matchStatus=in_progress, result=ok', async () => {
    const line = await waitForServerLine('[ludo-leave]', (b) => b.matchId === four.matchId && b.profileId === F4.profileId && b.src === 'back_confirm', 'F4 back_confirm')
    assert.equal(line.matchStatus, 'in_progress'); assert.equal(line.result, 'ok')
  })
  await check('[B2] повторно напускане → result=already_left, src=exit_confirm (сървърът не се подвежда от клиента)', async () => {
    const line = await waitForServerLine('[ludo-leave]', (b) => b.matchId === four.matchId && b.profileId === F4.profileId && b.src === 'exit_confirm', 'F4 exit_confirm')
    assert.equal(line.result, 'already_left'); assert.equal(line.matchStatus, 'in_progress')
  })
  await check('[B3] непознат source → invalid; ефектът върху мача е същият (F3 в leftColors)', async () => {
    const line = await waitForServerLine('[ludo-leave]', (b) => b.profileId === F3.profileId && b.matchId === four.matchId, 'F3 invalid')
    assert.equal(line.src, 'invalid'); assert.equal(line.result, 'ok')
    const state = latestSnapshotFrame(F1).snapshot.state
    assert.equal(state.leftColors.length, 2)
  })
  await check('[B4] не-участник → result=not_participant (мачът тече; логът не разкрива повече от клиентския отговор)', async () => {
    const line = await waitForServerLine('[ludo-leave]', (b) => b.profileId === outsider.profileId && b.matchId === four.matchId, 'outsider')
    assert.equal(line.result, 'not_participant'); assert.equal(line.matchStatus, 'in_progress'); assert.equal(line.src, 'end_ack')
  })

  const revision = latestSnapshotFrame(F1).snapshot.revision
  F1.frames.length = 0
  send(F1, { type: 'ludo_roll_request', matchId: four.matchId, expectedRevision: revision })
  await waitForFrame(F1, (f) => f.type === 'ludo_game_state' && f.snapshot.revision === revision + 1, 6_000, 'roll resolved')
  send(F1, { type: 'ludo_move_request', matchId: four.matchId, expectedRevision: revision + 1, slot: 3 })
  const finishedFrame = await waitForFrame(F1, (f) => f.type === 'ludo_game_state' && f.snapshot.state.status === 'finished', 6_000, 'natural finish')

  await check('[B5] естествен край след 2 напускания → [ludo-finish] natural_win, leftCount=2 (leftColors не доказва forfeit)', async () => {
    assert.equal(finishedFrame.snapshot.state.winnerColor, 'red')
    const line = await waitForServerLine('[ludo-finish]', (b) => b.matchId === four.matchId, 'natural_win')
    assert.equal(line.reason, 'natural_win'); assert.equal(line.leftCount, 2); assert.equal(line.winnerColor, 'red'); assert.equal(line.botControlledWinner, false)
    assert.equal(serverLines('[ludo-finish]').filter((e) => e.body.matchId === four.matchId).length, 1, 'един ред на мач')
  })
  await check('[B6] игровият резултат е непроменен: победителят получава 80% от стария пот, ledger-ът е от една изплатена печалба', async () => {
    await sleep(400)
    assert.equal(walletBalance(F1.profileId), 40_000 + 32_000)
    assert.equal(walletBalance(F4.profileId), 40_000, 'напусналият не получава връщане на залога')
  })

  send(F1, { type: 'leave_ludo_match', matchId: four.matchId, source: 'end_ack' })
  await waitForFrame(F1, (f) => f.type === 'ludo_match_left', 6_000, 'F1 end_ack ack')
  send(F1, { type: 'leave_ludo_match', matchId: 'no-such-match-id' })
  await waitForFrame(F1, (f) => f.type === 'ludo_match_left' && f.matchId === 'no-such-match-id', 6_000, 'unknown match ack')
  await check('[B7] пост-финален end_ack → matchStatus=finished, result=ok', async () => {
    const line = await waitForServerLine('[ludo-leave]', (b) => b.profileId === F1.profileId && b.matchId === four.matchId, 'F1 end_ack')
    assert.equal(line.src, 'end_ack'); assert.equal(line.matchStatus, 'finished'); assert.equal(line.result, 'ok')
  })
  await check('[B8] непознат мач без source → matchStatus=absent, result=not_found, src=unknown_legacy; клиентският отговор е непроменен', async () => {
    const line = await waitForServerLine('[ludo-leave]', (b) => b.matchId === 'no-such-match-id', 'unknown match')
    assert.equal(line.matchStatus, 'absent'); assert.equal(line.result, 'not_found'); assert.equal(line.src, 'unknown_legacy')
  })

  // ── Мач 2P: forfeit_last_standing ────────────────────────────────────────
  console.log('\n=== 2P: напускане → последен останал ===')
  const two = await startMatch(port, 't', 2)
  const [T1, T2] = two.clients as [TestClient, TestClient]
  send(T2, { type: 'leave_ludo_match', matchId: two.matchId, source: 'exit_confirm' })
  await waitForFrame(T2, (f) => f.type === 'ludo_match_left', 6_000, 'T2 ack')
  await check('[B9] 2P: [ludo-finish] forfeit_last_standing, leftCount=1; [ludo-leave] exit_confirm/ok', async () => {
    const finish = await waitForServerLine('[ludo-finish]', (b) => b.matchId === two.matchId, 'forfeit finish')
    assert.equal(finish.reason, 'forfeit_last_standing'); assert.equal(finish.leftCount, 1)
    const leave = await waitForServerLine('[ludo-leave]', (b) => b.matchId === two.matchId && b.profileId === T2.profileId, 'T2 leave')
    assert.equal(leave.src, 'exit_confirm'); assert.equal(leave.result, 'ok'); assert.equal(leave.matchStatus, 'in_progress')
    assert.equal(latestSnapshotFrame(T1).snapshot.state.status, 'finished')
  })

  // ── Мач 2P: прекъсване → поемане → връщане → изрично връщане на контрол ───
  console.log('\n=== 2P: disconnect → takeover → reconnect → reclaim ===')
  const link = await startMatch(port, 'l', 2)
  const [L1, L2] = link.clients as [TestClient, TestClient]
  L2.ws.close()
  const disconnect = await waitForServerLine('[ludo-link]', (b) => b.evt === 'disconnect' && b.matchId === link.matchId, 'disconnect')
  await check('[B10] disconnect: профил на L2, текущата връзка, bot=false', () => {
    assert.equal(disconnect.profileId, L2.profileId); assert.equal(disconnect.bot, false); assert.equal(typeof disconnect.connId, 'string')
  })
  await check('[B11] takeover origin=disconnect — от събитието в snapshot-а; L1 вижда поемането', async () => {
    const takeover = await waitForServerLine('[ludo-link]', (b) => b.evt === 'takeover' && b.matchId === link.matchId, 'takeover')
    assert.equal(takeover.origin, 'disconnect'); assert.equal(takeover.profileId, L2.profileId)
    await waitForFrame(L1, (f) => f.type === 'ludo_game_state' && f.snapshot.botControlledColors.length === 1, 6_000, 'L1 sees takeover')
  })
  const rejoined = await connectWs(port, L2.cookie, L2.profileId, L2.displayName)
  send(rejoined, { type: 'ludo_game_state_request' })
  await waitForFrame(rejoined, (f) => f.type === 'ludo_game_state', 6_000, 'L2 state after reconnect')
  send(rejoined, { type: 'ludo_game_state_request' }) // идемпотентна повторна заявка от същата връзка
  await waitForFrame(rejoined, (f) => f.type === 'ludo_game_state', 6_000, 'L2 state (повторно)')
  await check('[B12] reconnect: prevConnId = connId на затворената връзка; bot=true; повторна заявка от същата връзка не пише втори ред', async () => {
    const reconnect = await waitForServerLine('[ludo-link]', (b) => b.evt === 'reconnect' && b.matchId === link.matchId, 'reconnect')
    assert.equal(reconnect.prevConnId, disconnect.connId); assert.notEqual(reconnect.connId, disconnect.connId); assert.equal(reconnect.bot, true)
    await sleep(300)
    assert.equal(serverLines('[ludo-link]').filter((e) => e.body.evt === 'reconnect' && e.body.matchId === link.matchId).length, 1)
  })
  await check('[B13] автоматично reclaim няма: докато играчът не поиска изрично, контролът остава на бота', async () => {
    assert.equal(serverLines('[ludo-link]').filter((e) => e.body.evt === 'reclaim').length, 0)
    assert.equal(latestSnapshotFrame(rejoined).snapshot.botControlledColors.length, 1)
  })
  const snapshotBeforeReclaim = latestSnapshotFrame(rejoined).snapshot
  send(rejoined, { type: 'ludo_reclaim_request', matchId: link.matchId, expectedRevision: snapshotBeforeReclaim.revision })
  await check('[B14] изрично ludo_reclaim_request → [ludo-link] reclaim за L2', async () => {
    const reclaim = await waitForServerLine('[ludo-link]', (b) => b.evt === 'reclaim' && b.matchId === link.matchId, 'reclaim')
    assert.equal(reclaim.profileId, L2.profileId)
  })

  // ── Обем и поверителност ─────────────────────────────────────────────────
  console.log('\n=== обем и поверителност ===')
  const leaveBefore = serverLines('[ludo-leave]').length
  const SPAM = 300
  for (let index = 0; index < SPAM; index++) send(outsider, { type: 'leave_ludo_match', matchId: `spam-${index}` })
  await sleep(1_500)
  await check('[B15] 300 заявки за напускане → логът е ограничен (≤ 2 прозореца), сървърът е жив', async () => {
    const written = serverLines('[ludo-leave]').length - leaveBefore
    assert.ok(written < SPAM, `написани ${written} от ${SPAM}`)
    assert.ok(written <= LUDO_LEAVE_LINES_PER_MINUTE * 2, `написани ${written}`)
    const health = await fetch(`http://127.0.0.1:${port}/health`)
    assert.equal(health.status, 200)
  })
  await check('[B16] поверителност: всички [ludo-*] редове са JSON с whitelist ключове, без имейл/име/cookie', () => {
    const allowed: Record<string, readonly string[]> = {
      '[ludo-leave]': ['at', 'matchId', 'profileId', 'src', 'matchStatus', 'result'],
      '[ludo-finish]': ['at', 'matchId', 'reason', 'winnerColor', 'botControlledWinner', 'leftCount'],
      '[ludo-link]': ['at', 'evt', 'matchId', 'profileId', 'connId', 'color', 'bot', 'origin', 'prevConnId', 'collapsed'],
    }
    const output = server!.output()
    for (const [tag, keys] of Object.entries(allowed)) {
      for (const entry of serverLines(tag)) for (const key of Object.keys(entry.body)) assert.ok(keys.includes(key), `${tag}: неочакван ключ ${key}`)
    }
    const diagnosticText = output.split(/\r?\n/).filter((line) => /^\[ludo-(leave|finish|link)\] /.test(line)).join('\n')
    assert.ok(diagnosticText.length > 0)
    for (const player of [...everyone, ...two.clients, ...link.clients]) {
      assert.equal(diagnosticText.includes(player.displayName), false, 'име')
      assert.equal(diagnosticText.includes((player as any).email ?? '@@never@@'), false, 'имейл')
      assert.equal(diagnosticText.includes(player.cookie.slice(0, 24)), false, 'cookie')
    }
    assert.equal(/@example\.test|session|token|cookie/i.test(diagnosticText), false)
  })
  await check('[B17] диагностиката не пише в базата: няма нови таблици/колони с lifecycle данни', () => {
    const db = new DatabaseSync(dbFile, { open: true })
    try {
      const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>).map((row) => row.name)
      assert.equal(tables.some((name) => /lifecycle|net_diag|ludo_(leave|finish|link)/i.test(name)), false, tables.filter((n) => /ludo/i.test(n)).join(','))
    } finally { db.close() }
  })

  for (const client of [...everyone, ...two.clients, L1, rejoined]) { try { client.ws.close() } catch { /* ignore */ } }
} catch (error) {
  fail('server scenarios', error)
  if (server) console.error(server.output().split(/\r?\n/).slice(-60).join('\n'))
} finally {
  await killServer(server)
  await isolated.cleanup()
}

console.log(`\ncheckLudoLifecycleDiagnostics: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

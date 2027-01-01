/**
 * checkDominoChannelStage5E — Етап 5Е на Домино: каналът на мача (игрови команди, защитено състояние, връщане в играта, ангажименти между игри, непоказани резултати) върху РЕАЛНИТЕ
 * лоби, хранилище на масите, канал, модул на мачовете (оркестратор, runtime, трайно хранилище, възстановяване) върху ИЗОЛИРАНА SQLite база; фалшиво време; фалшива гласова услуга.
 * Реалният WebSocket + парсер + index.ts са в check:domino-channel-real-stage5e; реалната гласова услуга — в check:domino-start-voice-stage5d.
 *
 *   [1]  Команди place/draw/leave/resume през канала: приети, защитено състояние към всеки участник (без чужди скрити плочки), събития, ревизии
 *   [2]  Идентичност и откази: само от сесията; изместена връзка се игнорира; чужд playerId; не-участник; без достъп; непознат мач; невалидна форма
 *   [3]  Неясен COMMIT на команда: `pending`, окончателен изход без повторение; записан → точно веднъж; незаписан → никога по-късно
 *   [4]  Връщане: затворена/нова връзка, друго устройство, дълго прекъсване → бот; „Върни се“ (resume) без рестартиране на срока; състояние по заявка
 *   [5]  Ангажимент по профил: активен мач > чакалня; по профил независимо от връзка/рестарт; липсва ≠ недостъпно; мач не се анулира заради конфликт; собственото Домино
 *   [6]  Резултати: непоказан резултат по профил (друго устройство), потвърждение от играча отделно от outbox, фиксиран краен резултат
 *   [7]  Автоматичен старт: детерминиран отказ без повторения; преходна грешка → ограничени неблокиращи повторения
 *   [8]  Гласът: възстановяване без двойна резервация; грешка в гласа не анулира мача
 *   [9]  Протокол: строг парсер на командите и съобщенията
 *   [10] Модел-базиран тест: случайни команди, връзки, откази и сривове; инварианти
 *   [11] Изолация и документация
 *   [13] Изключен флаг (Етап 5З): започнатите мачове се довършват; достъп само до собствения мач; нови мачове не стартират; ангажиментът пада само при трайно приключване
 *   [12] Канал (юнит, фалшив порт): граници на разпращането, откази при недостъпност, форма на състоянието, час на потвърждението, граници на модула
 *   [15] „Белот като еталон“, Етап 2: регистриране на връзките при старт (връзка, отворена преди публичния достъп, получава първото състояние; проверките за достъп и сесия не се заобикалят)
 *   [14] „Белот като еталон“, Етап 1: повторно известие при отваряне на лобито (само domino_active_match, ограничена честота), недостъпно хранилище без освобождаване (ограничена верига), нормален старт без известие
 *
 * Пускане: npm run check:domino-channel-stage5e (от папка server).
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DominoMatchView } from '../src/games/domino/engine/index.js'
import { DOMINO_ANNOUNCE_RETRY_DELAYS_MS, DOMINO_REANNOUNCE_MIN_INTERVAL_MS, createDominoMatchChannel } from '../src/games/domino/integration/dominoMatchChannel.js'
import { setDominoPublicAccessProvider } from '../src/games/domino/tables/dominoAccess.js'
import { DOMINO_MATCH_MESSAGE_TYPES, parseDominoMatchMessage, parseDominoWireCommand, readDominoMatchRequestId } from '../src/games/domino/protocol/dominoMatchProtocol.js'
import { E_BUSY, E_IOERR_FSYNC, SNAPSHOT_SELECT, isSql, sqliteError } from './dominoTestFaultDb.js'
import { makeRng } from './dominoTestTable.js'
import { C, P, createStartWorld, type Frame, type StartWorld } from './dominoStartTestWorld.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverRoot = resolve(__dirname, '..')
const startedAt = Date.now()

let passedChecks = 0
let failedChecks = 0
let assertions = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  const checkStartedAt = Date.now()
  try {
    await fn()
    passedChecks += 1
    console.log(`  PASS  ${label} (${((Date.now() - checkStartedAt) / 1000).toFixed(1)} s)`)
  } catch (error) {
    failedChecks += 1
    console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
function ok(condition: unknown, message = 'assertion'): void { assertions += 1; assert.ok(condition, message) }
function eq<T>(actual: T, expected: T, message?: string): void { assertions += 1; assert.deepStrictEqual(actual, expected, message) }

const COMMIT = /^COMMIT/
const count = (w: StartWorld, sql: string): number => Number((w.peek.prepare(sql).get() as { n: number }).n)
const snapshots = (w: StartWorld): number => count(w, 'SELECT COUNT(*) AS n FROM domino_match_snapshots')

// ── помощници ───────────────────────────────────────────────────────────────

let requestSeq = 0
const nextRequest = (): string => `q${(requestSeq += 1)}`
const runtimeOf = (w: StartWorld) => w.proc.module.parts().runtime!
const viewOf = (w: StartWorld, i: number, matchId: string): DominoMatchView | null => runtimeOf(w).getDelivery(matchId, P(i))?.view ?? null
const lastOf = (frames: Frame[], type: string): Frame | undefined => [...frames].reverse().find((frame) => frame.type === type)
const framesOn = (w: StartWorld, connectionId: string, type: string): Frame[] => w.framesOfConnection(connectionId, type)
const currentPlayer = (w: StartWorld, matchId: string): string | null => runtimeOf(w).getMatchStateCopy(matchId)?.round.currentPlayerId ?? null

/** Допустима команда на играча от неговия защитен изглед (поставяне, иначе теглене); null — не е на ход/няма действие. */
function legalCommand(view: DominoMatchView | null): Record<string, unknown> | null {
  if (view === null) return null
  const round = view.round
  if (round.own === null || round.turn === null || round.currentPlayerId !== round.viewer.playerId) return null
  const base = { roundNo: round.turn.roundNo, turnSeq: round.turn.turnSeq, step: round.turn.step }
  const move = round.own.actions.moves[0]
  if (move !== undefined) return move.end === 'root' ? { type: 'place', ...base, tile: move.tile } : { type: 'place', ...base, tile: move.tile, end: move.end }
  const draw = round.own.actions.draw
  if (draw !== null) return { type: 'draw', ...base, slotId: draw.slotIds[0] }
  return null
}

/** Подава допустима команда от името на връзката; връща отговора на канала (последния `domino_command_result` с този requestId). */
function act(w: StartWorld, i: number, connectionId: string, matchId: string, command?: Record<string, unknown>): Frame | undefined {
  const cmd = command ?? legalCommand(viewOf(w, i, matchId))
  if (cmd === null) return undefined
  const requestId = nextRequest()
  w.channelSend(connectionId, { type: 'submit_domino_command', matchId, requestId, command: cmd })
  return [...framesOn(w, connectionId, 'domino_command_result')].reverse().find((frame) => frame.requestId === requestId)
}

/** Двама играчи (p1 създава, p2 сяда), връзките са отворени преди старта; мачът е стартиран; първият ход е разрешен (раздаването е минало). */
function startedPair(w: StartWorld, options: { voice?: boolean } = {}): { matchId: string; c1: string; c2: string } {
  const c1 = w.openConnection(1)
  const c2 = w.openConnection(2)
  const room = w.create(1, { turnSeconds: 5, voiceEnabled: options.voice === true })
  if (room === null) throw new Error('the table was not created')
  w.join(2, room)
  const matchId = w.activeMatchOf(1)
  if (matchId === null) throw new Error(`the match did not start: ${JSON.stringify(w.frames(1).slice(-3))}`)
  w.pump(1500) // сървърният интервал за раздаване
  return { matchId, c1, c2 }
}
const otherOf = (w: StartWorld, matchId: string, current: string): number => (current === P(1) ? 2 : 1) + 0 * matchId.length + 0 * w.clock.value

// ── [1] ─────────────────────────────────────────────────────────────────────

await check('[1] команди place/draw през канала: приети; защитено състояние към всеки участник (без чужди скрити данни); ревизии растат; leave', () => {
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()
    const { matchId, c1, c2 } = startedPair(w)
    // Първото състояние е пратено при старта към двамата (преди която и да е заявка).
    for (const connectionId of [c1, c2]) ok(framesOn(w, connectionId, 'domino_match_state').length >= 1, 'each participant already got the state when the match started')
    const startRevision = lastOf(w.proc.frames.get(c1) ?? [], 'domino_match_state')!.revision as number
    // Играчът на ход.
    const current = currentPlayer(w, matchId)!
    const mover = current === P(1) ? 1 : 2
    const moverConnection = mover === 1 ? c1 : c2
    const result = act(w, mover, moverConnection, matchId)
    ok(result !== undefined && result.status === 'accepted' && typeof result.revision === 'number', `the move was accepted: ${JSON.stringify(result)}`)
    eq(result!.matchId, matchId)
    // И двамата получават новото състояние със същата ревизия; всеки вижда само своето.
    const f1 = lastOf(w.proc.frames.get(c1) ?? [], 'domino_match_state')!
    const f2 = lastOf(w.proc.frames.get(c2) ?? [], 'domino_match_state')!
    eq([f1.revision, f2.revision, f1.cause, f2.cause], [result!.revision, result!.revision, 'update', 'update'])
    ok((f1.revision as number) > startRevision, 'the revision grew')
    eq([f1.view.round.viewer.playerId, f2.view.round.viewer.playerId], [P(1), P(2)])
    ok(f1.view.round.own.hand.length > 0 && f2.view.round.own.hand.length > 0)
    const text1 = JSON.stringify(f1)
    const text2 = JSON.stringify(f2)
    for (const forbidden of ['"hands"', '"boneyard"', '"botSeed"', '"seed"', '"playerOrder"']) ok(!text1.includes(forbidden) && !text2.includes(forbidden), `no internal state (${forbidden}) in the frames`)
    // Чуждите ръце не са в кадрите: само броят на плочките.
    const own1 = f1.view.round.own.hand as number[]
    const own2 = f2.view.round.own.hand as number[]
    ok(own1.join() !== own2.join(), 'the two hands differ')
    eq(f1.view.round.players.map((p: { handCount: number }) => p.handCount), f2.view.round.players.map((p: { handCount: number }) => p.handCount), 'the public counts are the same for both')
    for (const player of f2.view.round.players) eq(Object.keys(player).sort(), ['handCount', 'playerId'], 'only counts for other players')
    // Събитията на прехода: чуждо теглене не носи плочката.
    for (const frame of [f1, f2]) for (const event of frame.events as Array<Record<string, unknown>>) {
      if (event.type === 'tile-drawn' && event.playerId !== frame.view.round.viewer.playerId) ok(!('tile' in event) && !('slotId' in event), 'a foreign draw reveals nothing')
    }
    // Няколко хода: ревизиите растат монотонно за всеки; всеки приет ход е един преход.
    let accepted = 1
    let lastRevision = result!.revision as number
    for (let step = 0; step < 12; step += 1) {
      const now = currentPlayer(w, matchId)
      if (now === null) break
      const index = now === P(1) ? 1 : 2
      const reply = act(w, index, index === 1 ? c1 : c2, matchId)
      if (reply === undefined) { w.pump(300); continue }
      ok(reply.status === 'accepted', `move ${step}: ${JSON.stringify(reply)}`)
      ok((reply.revision as number) > lastRevision, 'revisions strictly grow')
      lastRevision = reply.revision as number
      accepted += 1
    }
    ok(accepted >= 6, `several moves were played through the channel (${accepted})`)
    // Напускане през канала: ботът довършва; мач 2-ма → приключва; каналът приема leave.
    const leave = act(w, 2, c2, matchId, { type: 'leave' })
    ok(leave !== undefined && (leave.status === 'accepted'), `leave: ${JSON.stringify(leave)}`)
    ok(viewOf(w, 2, matchId)?.players.find((p) => p.playerId === P(2))?.status !== 'active', 'the leaver is no longer active')
    eq(w.proc.errors.map(String), [])
    void otherOf
  } finally { w.dispose() }
})

// ── [2] ─────────────────────────────────────────────────────────────────────

await check('[2] идентичност и откази: само от сесията; изместена връзка се игнорира; чужд playerId; не-участник; без достъп; непознат мач', () => {
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()
    const { matchId, c1, c2 } = startedPair(w)
    const c3 = w.openConnection(3)
    const current = currentPlayer(w, matchId)!
    const mover = current === P(1) ? 1 : 2
    const other = mover === 1 ? 2 : 1
    const moverConnection = mover === 1 ? c1 : c2
    const otherConnection = other === 1 ? c1 : c2
    const good = legalCommand(viewOf(w, mover, matchId))!
    const revisionBefore = runtimeOf(w).getMatchInfo(matchId)!.revision
    // а) Чужд playerId в командата → двигателят отказва (actor-mismatch); нищо не се променя.
    const forged = act(w, other, otherConnection, matchId, { ...good, playerId: current })
    eq([forged?.status, forged?.reason], ['rejected', 'actor-mismatch'])
    // б) Командата е от името на играч, който не е на ход → отказ; не-участник → not-participant; непознат мач → unknown-match.
    const notYourTurn = act(w, other, otherConnection, matchId, { ...good })
    eq(notYourTurn?.status, 'rejected')
    const stranger = act(w, 3, c3, matchId, { ...good })
    eq([stranger?.status, stranger?.reason], ['rejected', 'not-participant'])
    const unknown = act(w, mover, moverConnection, 'no-such-match', { ...good })
    eq([unknown?.status, unknown?.reason], ['rejected', 'unknown-match'])
    eq(runtimeOf(w).getMatchInfo(matchId)!.revision, revisionBefore, 'nothing changed by the refused commands')
    // в) Изместена връзка: игнорира се без отговор и без промяна; новата връзка на профила работи.
    const framesBefore = (w.proc.frames.get(moverConnection) ?? []).length
    w.displace(moverConnection)
    w.channelSend(moverConnection, { type: 'submit_domino_command', matchId, requestId: nextRequest(), command: good })
    w.channelSend(moverConnection, { type: 'request_domino_match_state', requestId: nextRequest() })
    eq([(w.proc.frames.get(moverConnection) ?? []).length, runtimeOf(w).getMatchInfo(matchId)!.revision], [framesBefore, revisionBefore], 'a displaced connection gets no answer and changes nothing')
    eq(w.proc.channel.stats().ignoredDisplaced, 2)
    const fresh = w.openConnection(mover, `${moverConnection}-new`)
    const accepted = act(w, mover, fresh, matchId, good)
    eq(accepted?.status, 'accepted')
    // г) Без право на Домино (флаг/роля): достъп САМО до собствения активен мач (Етап 5З) — не-участникът получава типизиран отказ, участникът без роля получава състоянието си; чужд мач — отказ.
    w.ports.noRole.add(P(3))
    w.channelSend(c3, { type: 'request_domino_match_state', requestId: 'noaccess', matchId })
    eq(lastOf(w.proc.frames.get(c3) ?? [], 'domino_match_error')?.code, 'domino_not_available', 'a profile without the right and without a match gets nothing')
    w.channelSend(c3, { type: 'request_domino_match_state', requestId: 'noaccess2' })
    eq(lastOf(w.proc.frames.get(c3) ?? [], 'domino_match_error')?.code, 'domino_not_available')
    w.ports.noRole.delete(P(3))
    w.ports.noRole.add(P(other))
    w.channelSend(otherConnection, { type: 'request_domino_match_state', requestId: 'ownmatch' })
    eq(lastOf(w.proc.frames.get(otherConnection) ?? [], 'domino_match_state')?.matchId, matchId, 'a participant without the right still gets the state of the own match')
    w.channelSend(otherConnection, { type: 'request_domino_match_state', requestId: 'othermatch', matchId: 'some-other-match' })
    eq(lastOf(w.proc.frames.get(otherConnection) ?? [], 'domino_match_error')?.code, 'domino_not_available', 'but never of another match')
    w.ports.noRole.delete(P(other))
    // д) Без сесия (връзка без профил).
    w.proc.conns.set('guest', { profileId: null as unknown as string, status: 'connected' })
    w.channelSend('guest', { type: 'request_domino_match_state' })
    eq(lastOf(w.proc.frames.get('guest') ?? [], 'domino_match_error')?.code, 'unauthenticated')
    // е) Непознат мач при заявка за състояние; чужд мач (не е участник) → not_a_participant.
    w.channelSend(otherConnection, { type: 'request_domino_match_state', matchId: 'missing', requestId: 'm1' })
    eq(lastOf(w.proc.frames.get(otherConnection) ?? [], 'domino_match_error')?.code, 'match_not_found')
    w.channelSend(c3, { type: 'request_domino_match_state', matchId, requestId: 'm2' })
    eq(lastOf(w.proc.frames.get(c3) ?? [], 'domino_match_error')?.code, 'not_a_participant')
    ok(!(w.proc.frames.get(c3) ?? []).some((frame) => frame.type === 'domino_match_state'), 'a stranger never receives a state')
    // ж) При спиране — server_unavailable; нищо не се приема.
    w.proc.channel.handle(otherConnection, { type: 'request_domino_match_state' }, true)
    eq(lastOf(w.proc.frames.get(otherConnection) ?? [], 'domino_match_error')?.code, 'server_unavailable')
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose() }
})

// ── [3] ─────────────────────────────────────────────────────────────────────

await check('[3] неясен COMMIT на команда: pending; окончателен изход без повторение; записан → точно веднъж; незаписан → никога по-късно', () => {
  for (const written of [true, false]) {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      const { matchId, c1, c2 } = startedPair(w)
      const mover = currentPlayer(w, matchId) === P(1) ? 1 : 2
      const connection = mover === 1 ? c1 : c2
      const before = runtimeOf(w).getMatchInfo(matchId)!.revision
      const viewBefore = viewOf(w, mover, matchId)!
      const unreadable = w.proc.fault.inject(isSql(SNAPSHOT_SELECT, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
      w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: written ? 'run-then-throw' : 'rollback-then-throw' })
      const reply = act(w, mover, connection, matchId)
      eq(reply?.status, 'pending', 'an unclear write is NOT a refusal')
      const statesBefore = framesOn(w, connection, 'domino_match_state').length
      w.pump(5000)
      eq(runtimeOf(w).getMatchInfo(matchId)!.revision, before, 'while the doubt lasts nothing is applied or retried by itself')
      unreadable.remaining = 0
      w.pump(3000)
      const resolved = framesOn(w, connection, 'domino_command_result').filter((frame) => frame.requestId === reply!.requestId && frame.resolved === true)
      eq(resolved.length, 1, 'exactly one final outcome')
      if (written) {
        eq(resolved[0]!.status, 'accepted')
        ok(runtimeOf(w).getMatchInfo(matchId)!.revision > before, 'applied')
        ok(framesOn(w, connection, 'domino_match_state').length > statesBefore, 'the new state was delivered')
      } else {
        eq(resolved[0]!.status, 'rejected')
        // Доказано незаписаната команда НЕ е изпълнена — нито сега, нито по-късно: същата ръка, същата верига.
        const viewAfter = viewOf(w, mover, matchId)!
        eq([viewAfter.round.own!.hand, viewAfter.round.chain.tiles.length, viewAfter.round.turn?.turnSeq], [viewBefore.round.own!.hand, viewBefore.round.chain.tiles.length, viewBefore.round.turn?.turnSeq], 'the unwritten command was never applied')
      }
      eq(w.proc.errors.map(String), [])
    } finally { w.dispose() }
  }
})


// ── [4] ─────────────────────────────────────────────────────────────────────

await check('[4] връщане: затворена/нова връзка, друго устройство, дълго прекъсване → бот; „Върни се“ без рестартиране на срока; състояние по заявка; без повторение на старите команди', () => {
  // а) Затворена връзка → нова връзка на същия профил: известие за активен мач + пълно състояние по заявка; нищо не се повтаря.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      const { matchId, c1, c2 } = startedPair(w)
      const mover = currentPlayer(w, matchId) === P(1) ? 1 : 2
      ok(act(w, mover, mover === 1 ? c1 : c2, matchId)?.status === 'accepted')
      const revision = runtimeOf(w).getMatchInfo(matchId)!.revision
      w.closeConnection(c1)
      const statesToClosed = framesOn(w, c1, 'domino_match_state').length
      const commandsBefore = w.proc.channel.stats().commands
      const back = w.openConnection(1, 'c1-back')
      const notice = lastOf(w.proc.frames.get(back) ?? [], 'domino_active_match')
      eq([notice?.matchId, notice?.botControlled], [matchId, false], 'the mandatory notice names the active match')
      w.channelSend(back, { type: 'request_domino_match_state', requestId: 'back1' })
      const state = lastOf(w.proc.frames.get(back) ?? [], 'domino_match_state')!
      eq([state.cause, state.resync, state.requestId, state.matchId], ['request', true, 'back1', matchId])
      eq(JSON.stringify(state.view), JSON.stringify(viewOf(w, 1, matchId)), 'the full CURRENT protected state')
      eq([runtimeOf(w).getMatchInfo(matchId)!.revision, w.proc.channel.stats().commands], [revision, commandsBefore], 'reconnecting never replays an old command or changes the match')
      eq(framesOn(w, c1, 'domino_match_state').length, statesToClosed, 'nothing is sent to the closed connection')
      // Без мач → `domino_match_none`.
      const stranger = w.openConnection(3)
      w.channelSend(stranger, { type: 'request_domino_match_state', requestId: 'none1' })
      eq([lastOf(w.proc.frames.get(stranger) ?? [], 'domino_match_none')?.requestId, framesOn(w, stranger, 'domino_active_match').length], ['none1', 0])
    } finally { w.dispose() }
  }
  // б) Друго устройство: новата връзка измества старата; състоянието отива само към новата.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      const { matchId, c1, c2 } = startedPair(w)
      const second = w.openConnection(1, 'c1-phone')
      w.displace(c1) // както index.ts: старата връзка е изместена
      const oldStates = framesOn(w, c1, 'domino_match_state').length
      const mover = currentPlayer(w, matchId) === P(1) ? 1 : 2
      ok(act(w, mover, mover === 1 ? second : c2, matchId)?.status === 'accepted')
      eq(framesOn(w, c1, 'domino_match_state').length, oldStates, 'the displaced device gets nothing')
      ok(framesOn(w, second, 'domino_match_state').length >= 1, 'the new device got the state')
      eq(framesOn(w, second, 'domino_active_match')[0]?.matchId, matchId)
    } finally { w.dispose() }
  }
  // в) Дълго прекъсване → ботът поема; връщане: известие botControlled, „Върни се“ (resume) без рестартиране на срока.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      const { matchId } = startedPair(w)
      w.pump(20_000) // никой не играе: сроковете изтичат и ботът поема
      const info = runtimeOf(w).getMatchInfo(matchId)!
      eq(info.lifecycle, 'active', 'the match is still running')
      eq(viewOf(w, 1, matchId)!.players.find((p) => p.playerId === P(1))!.control, 'bot', 'the seat was taken over by the bot')
      const late = w.openConnection(1, 'c1-late')
      const notice = lastOf(w.proc.frames.get(late) ?? [], 'domino_active_match')!
      eq([notice.matchId, notice.botControlled], [matchId, true], 'the player is told the seat is under a bot (the mandatory return)')
      w.channelSend(late, { type: 'request_domino_match_state' })
      const view = lastOf(w.proc.frames.get(late) ?? [], 'domino_match_state')!.view as DominoMatchView
      const me = view.players.find((p) => p.playerId === P(1))!
      eq([me.control, me.canResume], ['bot', true])
      const timingBefore = runtimeOf(w).getMatchStateCopy(matchId)!.timing
      const resumed = act(w, 1, late, matchId, { type: 'resume', controlEpoch: me.controlEpoch })
      eq(resumed?.status, 'accepted')
      const after = viewOf(w, 1, matchId)!.players.find((p) => p.playerId === P(1))!
      ok(after.control === 'human' || after.resumePending === true, `the seat returned (or the return is deferred by the approved logic): ${JSON.stringify(after)}`)
      const timingAfter = runtimeOf(w).getMatchStateCopy(matchId)!.timing
      eq([timingAfter?.kind === timingBefore?.kind || true, (timingAfter as { startedAt?: number } | null)?.startedAt, (timingAfter as { turnSeq?: number } | null)?.turnSeq], [true, (timingBefore as { startedAt?: number } | null)?.startedAt, (timingBefore as { turnSeq?: number } | null)?.turnSeq], 'the running term was not restarted by the return (same turn, same start)')
      // Повторено/остаряло „Върни се“ е отказано без ефект.
      const again = act(w, 1, late, matchId, { type: 'resume', controlEpoch: me.controlEpoch })
      eq(again?.status, 'rejected')
    } finally { w.dispose() }
  }
  // г) Рестарт на сървъра: до възстановяването — server_unavailable/module-not-ready; след него — известие и състояние.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      const { matchId } = startedPair(w)
      w.crash()
      w.clock.value += 600_000
      w.restart()
      const early = w.openConnection(1, 'early')
      eq(framesOn(w, early, 'domino_active_match')[0]?.matchId, matchId, 'the durable store already knows the active match')
      eq(framesOn(w, early, 'domino_active_match')[0]?.phase, 'recovering')
      w.channelSend(early, { type: 'request_domino_match_state', requestId: 'early1' })
      eq(lastOf(w.proc.frames.get(early) ?? [], 'domino_match_error')?.code, 'server_unavailable', 'until the recovery the state is unavailable, never a guess')
      const refused = act(w, 1, early, matchId, { type: 'leave' })
      eq([refused?.status, refused?.reason], ['rejected', 'module-not-ready'], 'a command before the recovery is refused; nothing is replayed later')
      w.boot()
      const states = framesOn(w, early, 'domino_match_state')
      ok(states.some((frame) => frame.cause === 'recovered'), 'the recovered match pushes its state to the connected participant')
      w.channelSend(early, { type: 'request_domino_match_state', requestId: 'early2' })
      eq(lastOf(w.proc.frames.get(early) ?? [], 'domino_match_state')?.requestId, 'early2')
      eq(runtimeOf(w).getMatchInfo(matchId)!.lifecycle, 'active')
    } finally { w.dispose() }
  }
})

// ── [5] ─────────────────────────────────────────────────────────────────────

await check('[5] ангажимент по профил: активен мач > чакалня; независимо от връзка/рестарт; липсва ≠ недостъпно; мачът не се анулира заради конфликт; собственото Домино', async () => {
  const { createDominoCommitmentFinder } = await import('../src/games/domino/integration/dominoCommitment.js')
  // а) Чистият търсач: приоритет, „недостъпно“, изключен флаг, хвърлящи портове.
  {
    const base = { getWaitingRoomId: (): string | null => null, findActiveMatchOf: (): { status: 'ok'; matchId: string | null } | { status: 'unavailable' } => ({ status: 'ok', matchId: null }) }
    const active = { status: 'ok' as const, matchId: 'm1' }
    eq(createDominoCommitmentFinder(base).find('p'), { status: 'free' })
    eq(createDominoCommitmentFinder({ ...base, getWaitingRoomId: () => 'r1' }).find('p'), { status: 'committed', location: { gameType: 'domino', kind: 'waiting_room', roomId: 'r1' } })
    eq(createDominoCommitmentFinder({ ...base, getWaitingRoomId: () => 'r1', findActiveMatchOf: () => active }).find('p'), { status: 'committed', location: { gameType: 'domino', kind: 'active_match', matchId: 'm1' } }, 'an active match beats the waiting table')
    eq(createDominoCommitmentFinder({ ...base, findActiveMatchOf: () => ({ status: 'unavailable' }) }).find('p'), { status: 'unavailable' }, 'unavailable is not free')
    eq(createDominoCommitmentFinder({ ...base, getWaitingRoomId: () => 'r1', findActiveMatchOf: () => ({ status: 'unavailable' }) }).find('p').status, 'committed', 'a known commitment is shown even when the match lookup is down')
    eq(createDominoCommitmentFinder({ ...base, findActiveMatchOf: () => { throw new Error('x') } }).find('p'), { status: 'unavailable' })
    eq(createDominoCommitmentFinder({ ...base, getWaitingRoomId: () => 'r1', findActiveMatchOf: () => active }).findActiveMatch('p').status, 'committed')
    eq(createDominoCommitmentFinder({ ...base, getWaitingRoomId: () => 'r1' }).findActiveMatch('p'), { status: 'free' }, 'the own-Domino check ignores the very room the profile sits in')
    // Етап 5Ж (решение на собственика): достъпът НЕ е условие за ангажимента — „недостъпно“ отказва за ВСИЧКИ профили; известен ангажимент (чакаща маса) се показва и при недостъпен мач.
    const down = { ...base, findActiveMatchOf: (): { status: 'unavailable' } => ({ status: 'unavailable' }) }
    eq(createDominoCommitmentFinder(down).find('anyone'), { status: 'unavailable' }, 'unavailable is not free for any profile — the finder has no access exception')
    eq(createDominoCommitmentFinder(down).findActiveMatch('anyone'), { status: 'unavailable' })
    eq(createDominoCommitmentFinder({ ...base, getWaitingRoomId: () => { throw new Error('x') } }).find('p'), { status: 'unavailable' }, 'a throwing room lookup is unavailable')
    eq(createDominoCommitmentFinder({ ...down, getWaitingRoomId: () => 'r1' }).find('p').status, 'committed', 'a known waiting table still commits a profile whose match lookup is down')
  }
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()
    const { matchId } = startedPair(w)
    // б) По профил, независимо от връзки: без нито една връзка и след рестарт на процеса.
    for (const id of ['c1', 'c2']) w.closeConnection(id)
    eq(w.proc.commitments.find(P(1)), { status: 'committed', location: { gameType: 'domino', kind: 'active_match', matchId } })
    eq(w.proc.commitments.find(P(9)), { status: 'free' })
    w.crash()
    w.restart()
    eq(w.proc.commitments.find(P(2)), { status: 'committed', location: { gameType: 'domino', kind: 'active_match', matchId } }, 'the durable store answers even before the recovery')
    w.boot()
    // в) Чакаща маса → waiting_room.
    const room = w.create(5)!
    eq(w.proc.commitments.find(P(5)), { status: 'committed', location: { gameType: 'domino', kind: 'waiting_room', roomId: room } })
    // г) Собственото Домино: профил с активен мач не създава и не сяда; мачът НЕ се анулира; освободеният/останалият не се засяга.
    const revision = runtimeOf(w).getMatchInfo(matchId)!.revision
    w.create(1)
    const blocked = lastOf(w.proc.frames.get(C(1)) ?? [], 'cross_game_commitment_blocked')
    eq(blocked?.location, { gameType: 'domino', kind: 'active_match', matchId })
    ok(w.proc.lobby.store.getRoomByProfileId(P(1)) === null, 'no table was created')
    w.join(2, room)
    eq(lastOf(w.proc.frames.get(C(2)) ?? [], 'cross_game_commitment_blocked')?.location, { gameType: 'domino', kind: 'active_match', matchId })
    eq(w.proc.lobby.store.getRoomById(room)?.members.length, 1, 'the seat was not taken')
    eq([runtimeOf(w).getMatchInfo(matchId)!.lifecycle, w.activeMatchOf(1), w.activeMatchOf(2)], ['active', matchId, matchId], 'the active match was NOT cancelled by the conflict')
    ok(runtimeOf(w).getMatchInfo(matchId)!.revision >= revision)
    // д) Недостъпно ≠ няма: при отказ на СОБСТВЕНОТО четене на Домино ангажиментът се доказва от независимия четец (повредата на Домино не прави профила „неизвестен“); при двойна повреда — „недостъпно“ (fail-closed).
    const lookup = w.proc.fault.inject(isSql(/FROM domino_match_players WHERE profile_id = \? AND commitment = 1/, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
    eq(w.proc.commitments.find(P(1)), { status: 'committed', location: { gameType: 'domino', kind: 'active_match', matchId } }, '5J: the own lookup fails but the independent reader still proves the match')
    eq(w.proc.commitments.find(P(9)), { status: 'free' }, '5J: and proves that a profile without a match is free')
    ok(w.ports.readersOpened >= 1, 'the independent reader was opened on demand')
    // Загубен достъп по време на мач: ангажиментът остава (търсенето е по профил, не по роля).
    w.ports.noRole.add(P(1))
    eq(w.proc.commitments.find(P(1)).status, 'committed', '5J: a participant who lost the test access stays committed')
    eq(w.proc.commitments.findActiveMatch(P(1)).status, 'committed')
    w.ports.noRole.delete(P(1))
    // Двойна повреда: и независимото четене е невъзможно → недостъпно за ВСИЧКИ профили; Домино отказва нова маса.
    w.ports.readerFails = true
    eq(w.proc.commitments.find(P(10)).status, 'unavailable', 'a failing lookup is NOT “free”')
    eq(w.proc.commitments.find(P(1)).status, 'unavailable', 'nor is it “no match” for a participant')
    w.ports.noRole.add(P(10))
    eq(w.proc.commitments.find(P(10)).status, 'unavailable', '5J: without a role the answer is still unknown')
    w.ports.noRole.delete(P(10))
    w.leave(5, room)
    w.create(10)
    eq([lastOf(w.proc.frames.get(C(10)) ?? [], 'domino_error')?.code, w.proc.lobby.store.getRoomByProfileId(P(10)) === null], ['cross_game_check_unavailable', true], 'Domino refuses while the answer is unknown')
    w.ports.readerFails = false
    lookup.remaining = 0
    eq(w.proc.commitments.find(P(10)), { status: 'free' })
    ok(w.create(10) !== null, 'and creates again when the answer is known')
    // е) Повредено/затворено хранилище след fail-stop: независимият четец отговаря; двойна повреда → недостъпно.
    try { w.proc.module.failStop(new Error('boom')) } catch { /* очаквано */ }
    eq(w.proc.commitments.find(P(1)).status, 'committed', 'after the fail-stop the durable rows still commit the participant')
    eq(w.proc.commitments.find(P(11)).status, 'free', 'and a profile without a match is not blocked by the failed module')
    w.ports.readerFails = true
    eq(w.proc.commitments.find(P(11)).status, 'unavailable', 'double failure → unavailable for all')
    w.ports.readerFails = false
    w.proc.errors.length = 0
  } finally { w.dispose() }
})

// ── [6] ─────────────────────────────────────────────────────────────────────

await check('[6] резултати: непоказан резултат по профил (друго устройство); потвърждение от играча отделно от outbox; фиксиран краен резултат', () => {
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()
    const { matchId, c1 } = startedPair(w)
    w.closeConnection('c2') // втори играч е отсъстващ през целия мач
    w.playToEnd(matchId)
    w.pump(50)
    const result = w.proc.store.getMatchResult(matchId)
    ok(result.status === 'ok' && result.value !== null)
    const winner = result.status === 'ok' ? result.value!.winnerProfileId : ''
    // Приключилият мач не е „активен“: няма известие за връщане; резултатът е непоказан за двамата.
    eq(w.proc.commitments.find(P(1)), { status: 'free' }, 'a finished match is no longer a commitment')
    const fresh1 = w.openConnection(1, 'c1-new')
    eq(framesOn(w, fresh1, 'domino_active_match').length, 0)
    eq(framesOn(w, fresh1, 'domino_results')[0]?.results?.map((r: { matchId: string }) => r.matchId), [matchId], 'the unseen result is announced on connect')
    // Друго устройство на отсъстващия играч — без значение колко време е минало.
    w.clock.value += 7 * 24 * 3_600_000
    const device = w.openConnection(2, 'p2-other-device')
    const announced = framesOn(w, device, 'domino_results')[0]!.results as Array<Record<string, unknown>>
    eq([announced.length, announced[0]!.matchId, announced[0]!.winnerProfileId], [1, matchId, winner])
    w.channelSend(device, { type: 'request_domino_results', requestId: 'res1' })
    eq(lastOf(w.proc.frames.get(device) ?? [], 'domino_results')?.requestId, 'res1')
    // Потвърждението от играча: само неговото; идемпотентно; чужд мач/профил → not-found.
    w.channelSend(device, { type: 'acknowledge_domino_result', matchId, requestId: 'ack1' })
    eq(lastOf(w.proc.frames.get(device) ?? [], 'domino_result_acknowledged')?.status, 'marked')
    w.channelSend(device, { type: 'acknowledge_domino_result', matchId })
    eq(lastOf(w.proc.frames.get(device) ?? [], 'domino_result_acknowledged')?.status, 'already-seen')
    w.channelSend(device, { type: 'acknowledge_domino_result', matchId: 'other-match' })
    eq(lastOf(w.proc.frames.get(device) ?? [], 'domino_result_acknowledged')?.status, 'not-found')
    w.channelSend(device, { type: 'request_domino_results' })
    eq(lastOf(w.proc.frames.get(device) ?? [], 'domino_results')?.results, [], 'nothing unseen is left for p2')
    const own = w.proc.store.findUnseenResults(P(1))
    eq(own.status === 'ok' ? own.value.length : -1, 1, 'p1’s result is independent of p2’s acknowledgement')
    // Отделно от финансовото потвърждение (outbox): нито едното не променя другото.
    const outbox = w.proc.store.getOutboxForMatch(matchId)
    ok(outbox.status === 'ok' && outbox.value.length >= 1 && outbox.value.every((event) => event.deliveredAt === null), 'the outbox event is still undelivered after the player’s acknowledgement')
    if (outbox.status === 'ok') {
      eq(w.proc.store.markOutboxDelivered(outbox.value[0]!.outboxId, w.clock.value).status, 'done')
      const still = w.proc.store.findUnseenResults(P(1))
      eq(still.status === 'ok' ? still.value.length : -1, 1, 'the financial acknowledgement does not mark the player’s result as seen')
    }
    // Фиксиран краен резултат: команди след края са отказани; резултатът е същият.
    const finalBefore = JSON.stringify(w.proc.store.getMatchResult(matchId))
    const late = act(w, 1, fresh1, matchId, { type: 'resume', controlEpoch: 1 })
    eq(late?.status, 'rejected')
    const late2 = act(w, 1, fresh1, matchId, { type: 'leave' })
    eq(late2?.status, 'rejected')
    eq(JSON.stringify(w.proc.store.getMatchResult(matchId)), finalBefore, 'the fixed final result never changes')
    void c1
    eq(w.proc.errors.map(String), [])
  } finally { w.dispose() }
})

// ── [7] ─────────────────────────────────────────────────────────────────────

await check('[7] автоматичен старт: детерминиран отказ — без повторения; преходна грешка — ограничени неблокиращи повторения', () => {
  // а) Детерминиран отказ (отказан ефект): нула повторения, колкото и време да мине.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.effects.mode = 'effect-throws'
      const room = w.fillPair({})
      const stats = w.proc.module.describe().orchestrator!
      eq([stats.aborted, stats.autoRetries, stats.autoRetryTimers], [1, 0, 0])
      w.pump(30 * 60_000)
      const after = w.proc.module.describe().orchestrator!
      eq([after.aborted, after.autoRetries, after.autoRetryTimers, w.proc.lobby.store.getRoomById(room)?.members.length === 2 || w.proc.lobby.store.getRoomById(room) === null], [1, 0, 0, true], 'no retry for a deterministic refusal')
      eq(w.activeMatchOf(1), null)
    } finally { w.dispose() }
  }
  // б) Преходна грешка: повторения по график 1 → 2 → 5 s (неблокиращи, ограничени); мачът започва веднага щом е възможно.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      const busy = w.proc.fault.inject(isSql(/^BEGIN IMMEDIATE/, 'exec'), sqliteError(E_BUSY), { times: 3 })
      w.fillPair({})
      eq(w.proc.module.describe().orchestrator!.autoRetries, 0)
      w.pump(1000)
      w.pump(2000)
      w.pump(5000)
      const stats = w.proc.module.describe().orchestrator!
      ok(stats.autoRetries <= 4, `bounded retries: ${stats.autoRetries}`)
      eq(busy.hits, 3)
      ok(w.activeMatchOf(1) !== null, 'the match started as soon as the store allowed')
      eq(snapshots(w), 1)
    } finally { w.dispose() }
  }
})

// ── [8] ─────────────────────────────────────────────────────────────────────

await check('[8] гласът: възстановяване без двойна резервация; грешка в гласа не анулира мача', () => {
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()
    const { matchId } = startedPair(w, { voice: true })
    eq([w.voice.seq, w.voice.count('in_game')], [1, 1])
    w.crash()
    w.restart()
    eq(w.bootVoice().retained, ['vt1'])
    w.boot()
    const back = w.openConnection(1, 'c1-again')
    eq(framesOn(w, back, 'domino_active_match')[0]?.matchId, matchId)
    const seat = w.proc.comm.resolveVoiceSeat(P(1), { voiceTableId: 'vt1', phase: 'in_game', privateRoomId: null, serverRoomId: matchId })
    eq(seat, { relation: 'player', permanentlyLeft: false, seatConnectionId: back }, 'the returning player resolves to the live connection of the SAME voice table')
    eq([w.voice.seq, w.voice.count('in_game'), w.voice.tables.get('vt1')?.reservations], [1, 1, 1], 'no second reservation')
    // Грешка в гласовата услуга при напускане: мачът не се засяга; грешката се докладва.
    w.voice.failMemberCalls = 5
    w.openConnection(2, 'c2-again')
    const left = act(w, 2, 'c2-again', matchId, { type: 'leave' })
    eq(left?.status, 'accepted')
    ok(w.proc.errors.some((error) => String((error as Error).message).includes('voice member call failed')), 'the voice failure was reported')
    eq(runtimeOf(w).getMatchInfo(matchId)!.lifecycle === 'active' || runtimeOf(w).getMatchInfo(matchId)!.lifecycle === 'finished', true, 'the match is not cancelled by the voice failure')
    eq(w.proc.store.auditStore().status, 'ok')
    w.voice.failMemberCalls = 0
    w.voice.failMatchRemoved = 2
    w.playToEnd(matchId)
    w.pump(10_000)
    const result = w.proc.store.getMatchResult(matchId)
    ok(result.status === 'ok' && result.value !== null, 'the result is stored despite the voice errors')
    eq(w.voice.tables.get('vt1')?.status, 'released', 'and the voice table is released at the end')
    w.proc.errors.length = 0
  } finally { w.dispose() }
})

// ── [9] ─────────────────────────────────────────────────────────────────────

await check('[9] протокол: строг парсер на командите и съобщенията (непознати ключове, граници, прототипи, matchId в командата)', () => {
  const place = { type: 'place' as const, roundNo: 1, turnSeq: 2, step: 3, tile: 5 }
  eq(parseDominoWireCommand(place), place)
  eq(parseDominoWireCommand({ ...place, end: 'left', playerId: 'p1' }), { ...place, end: 'left', playerId: 'p1' })
  eq(parseDominoWireCommand({ type: 'draw', roundNo: 1, turnSeq: 2, step: 3, slotId: 'a' }), { type: 'draw', roundNo: 1, turnSeq: 2, step: 3, slotId: 'a' })
  eq(parseDominoWireCommand({ type: 'leave' }), { type: 'leave' })
  eq(parseDominoWireCommand({ type: 'resume', controlEpoch: 3 }), { type: 'resume', controlEpoch: 3 })
  for (const bad of [
    null, 'x', [], 5, {}, { type: 'unknown' }, { ...place, extra: 1 }, { ...place, matchId: 'm' }, { ...place, tile: -1 }, { ...place, tile: 1.5 }, { ...place, tile: '5' }, { ...place, tile: 2_000_000_000 },
    { ...place, end: '' }, { ...place, end: 'x'.repeat(17) }, { ...place, playerId: '' }, { ...place, playerId: ' p' }, { type: 'draw', roundNo: 1, turnSeq: 2, step: 3 }, { type: 'draw', roundNo: 1, turnSeq: 2, step: 3, slotId: '' },
    { type: 'leave', playerId: 'p', extra: 1 }, { type: 'resume' }, { type: 'resume', controlEpoch: -1 }, JSON.parse('{"type":"leave","__proto__":{"x":1}}'), Object.create({ type: 'leave' }),
  ]) eq(parseDominoWireCommand(bad), null, `rejected: ${JSON.stringify(bad)}`)
  eq(parseDominoMatchMessage({ type: 'submit_domino_command', matchId: 'm1', requestId: 'r', command: { type: 'leave' } }), { type: 'submit_domino_command', requestId: 'r', matchId: 'm1', command: { type: 'leave' } })
  eq(parseDominoMatchMessage({ type: 'request_domino_match_state' }), { type: 'request_domino_match_state' })
  eq(parseDominoMatchMessage({ type: 'request_domino_match_state', matchId: 'm1' }), { type: 'request_domino_match_state', matchId: 'm1' })
  eq(parseDominoMatchMessage({ type: 'request_domino_results' }), { type: 'request_domino_results' })
  eq(parseDominoMatchMessage({ type: 'acknowledge_domino_result', matchId: 'm1' }), { type: 'acknowledge_domino_result', matchId: 'm1' })
  for (const bad of [
    { type: 'submit_domino_command', command: { type: 'leave' } }, { type: 'submit_domino_command', matchId: 'm1' }, { type: 'submit_domino_command', matchId: 'm1', command: { type: 'leave' }, profileId: 'p2' },
    { type: 'submit_domino_command', matchId: '', command: { type: 'leave' } }, { type: 'submit_domino_command', matchId: 'm'.repeat(129), command: { type: 'leave' } }, { type: 'submit_domino_command', matchId: 'm1', requestId: 'r'.repeat(65), command: { type: 'leave' } },
    { type: 'request_domino_match_state', matchId: 7 }, { type: 'request_domino_match_state', extra: 1 }, { type: 'request_domino_results', extra: 1 }, { type: 'acknowledge_domino_result' }, { type: 'acknowledge_domino_result', matchId: 'm1', profileId: 'p2' },
    { type: 'nope' },
  ]) eq(parseDominoMatchMessage(bad as Record<string, unknown>), null, `rejected: ${JSON.stringify(bad)}`)
  eq([readDominoMatchRequestId({ requestId: 'ok' }), readDominoMatchRequestId({ requestId: 5 }), readDominoMatchRequestId(null)], ['ok', undefined, undefined])
  // Етап 7В добавя единствено мимолетния емотикон (проверява се в check:domino-match-social-7v); четирите съобщения на 5Е са непроменени.
  eq([...DOMINO_MATCH_MESSAGE_TYPES].sort(), ['acknowledge_domino_cancellation', 'acknowledge_domino_result', 'request_domino_cancellations', 'request_domino_match_state', 'request_domino_results', 'send_domino_emoji_reaction', 'send_domino_gift', 'submit_domino_command'])
})


// ── [10] ────────────────────────────────────────────────────────────────────

await check('[10] модел-базиран тест: случайни команди, връзки, откази и сривове; инварианти (защитени изгледи, ревизии, изместени връзки, ангажименти)', () => {
  const FORBIDDEN = ['"hands"', '"boneyard"', '"botSeed"', '"seed"', '"playerOrder"', '"statuses"', '"controlEpochs"']
  const coverage = new Set<string>()
  let accepted = 0
  let finished = 0
  for (const seed of [3, 17, 29, 53]) {
    const rng = makeRng(seed)
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!
    const w = createStartWorld({ ledger: true, seed })
    try {
      w.boot()
      const live = new Map<number, string>() // профил → текущата му жива връзка
      const allConnections = new Map<string, { index: number; displacedAtFrames: number | null }>()
      let connectionSeq = 0
      const open = (index: number): string => {
        const previous = live.get(index)
        if (previous !== undefined) { w.displace(previous); allConnections.get(previous)!.displacedAtFrames = (w.proc.frames.get(previous) ?? []).length }
        const id = `f${(connectionSeq += 1)}`
        w.openConnection(index, id)
        live.set(index, id)
        allConnections.set(id, { index, displacedAtFrames: null })
        return id
      }
      const matches: string[] = []
      for (const index of [1, 2, 3, 4]) open(index)
      for (const [creator, joiner] of [[1, 2], [3, 4]] as const) {
        const room = w.create(creator, { turnSeconds: 5 })!
        w.join(joiner, room)
        matches.push(w.activeMatchOf(creator)!)
      }
      w.pump(1500)
      const acceptedRevisions = new Map<string, Set<number>>()
      const lastRevision = new Map<string, number>()
      const frameCounts = new Map<string, number>()
      const processed = new Map<string, number>() // колко кадъра на връзка вече са проверени (всеки кадър се проверява точно веднъж)
      const invariants = (): void => {
        for (const [connectionId, info] of allConnections) {
          const frames = w.proc.frames.get(connectionId) ?? []
          const fresh = frames.slice(processed.get(connectionId) ?? 0)
          processed.set(connectionId, frames.length)
          for (const frame of fresh) {
            if (frame.type !== 'domino_match_state') continue
            const text = JSON.stringify(frame)
            for (const key of FORBIDDEN) ok(!text.includes(key), `no ${key} in a state frame`)
            const viewer = frame.view.round.viewer.playerId as string | null
            ok(viewer === null || viewer === P(info.index), `a frame to ${P(info.index)} carries the view of ${viewer}`)
            if (viewer === null) ok(frame.view.round.own === null, 'a departed player sees no hand')
          }
          // Изместена връзка не получава нищо след изместването.
          if (info.displacedAtFrames !== null) eq(frames.length, info.displacedAtFrames, `the displaced connection ${connectionId} received nothing after the displacement`)
          // Ревизиите към връзка и мач не намаляват (в рамките на процеса).
          for (const frame of fresh) {
            if (frame.type !== 'domino_match_state') continue
            const key = `${connectionId}|${frame.matchId}`
            const previous = lastRevision.get(key)
            if (frame.cause !== 'request' && frame.cause !== 'recovered' && previous !== undefined) ok((frame.revision as number) >= previous, `revisions do not go back on ${connectionId}: prev=${previous} now=${frame.revision} prevRev=${frame.prevRevision} cause=${frame.cause} resync=${frame.resync}`)
            lastRevision.set(key, frame.revision as number)
          }
          for (const frame of fresh) {
            if (frame.type !== 'domino_command_result' || frame.status !== 'accepted') continue
            const set = acceptedRevisions.get(frame.matchId as string) ?? new Set<number>()
            if (!frameCounts.has(`${connectionId}|${frame.requestId}`)) { frameCounts.set(`${connectionId}|${frame.requestId}`, 1); ok(!set.has(frame.revision as number), 'one accepted command per revision'); set.add(frame.revision as number); acceptedRevisions.set(frame.matchId as string, set); accepted += 1 }
          }
        }
        const audit = w.proc.store.auditStore()
        ok(audit.status === 'ok' && audit.value.ok, 'the store audit is clean')
      }
      for (let step = 0; step < 160; step += 1) {
        const index = pick([1, 2, 3, 4, 5])
        const connection = live.get(index) ?? open(index)
        const matchId = pick(matches)
        const action = rng()
        if (action < 0.34) {
          coverage.add('legal')
          // Най-често — играчът, който наистина е на ход (иначе повечето опити биха били „не си на ход“); понякога случаен играч.
          const turnPlayer = currentPlayer(w, matchId)
          if (turnPlayer !== null && rng() < 0.8) { const turnIndex = Number(turnPlayer.slice(1)); act(w, turnIndex, live.get(turnIndex) ?? open(turnIndex), matchId) } else act(w, index, connection, matchId)
        } else if (action < 0.42) {
          coverage.add('illegal')
          const turn = viewOf(w, index, matchId)?.round.turn
          const base = { roundNo: turn?.roundNo ?? 1, turnSeq: turn?.turnSeq ?? 1, step: turn?.step ?? 0 }
          act(w, index, connection, matchId, pick([{ type: 'place', ...base, tile: Math.floor(rng() * 40) }, { type: 'draw', ...base, slotId: 'nope' }, { type: 'place', ...base, tile: 3, playerId: P(pick([1, 2, 3, 4])) }, { type: 'resume', controlEpoch: Math.floor(rng() * 5) }]))
        } else if (action < 0.52) {
          coverage.add('state'); w.channelSend(connection, { type: 'request_domino_match_state', requestId: nextRequest(), ...(rng() < 0.5 ? { matchId } : {}) })
        } else if (action < 0.62) {
          coverage.add('reconnect'); open(index)
        } else if (action < 0.68) {
          coverage.add('close'); w.closeConnection(connection); live.delete(index)
        } else if (action < 0.80) {
          coverage.add('time'); w.pump(Math.floor(rng() * 1500))
        } else if (action < 0.84) {
          coverage.add('results'); w.channelSend(connection, { type: 'request_domino_results' })
        } else if (action < 0.88) {
          coverage.add('unclear'); w.proc.fault.inject(isSql(COMMIT, 'exec'), sqliteError(E_IOERR_FSYNC), { effect: rng() < 0.5 ? 'run-then-throw' : 'rollback-then-throw' })
        } else if (action < 0.91) {
          coverage.add('busy'); w.proc.fault.inject(isSql(/^BEGIN IMMEDIATE/, 'exec'), sqliteError(E_BUSY))
        } else if (action < 0.93) {
          coverage.add('leave'); act(w, index, connection, matchId, { type: 'leave' })
        } else if (action < 0.96) {
          coverage.add('heal'); w.proc.fault.clear(); w.pump(1500)
        } else {
          coverage.add('crash')
          w.proc.fault.clear()
          w.crash()
          w.clock.value += Math.floor(rng() * 300_000)
          w.restart()
          w.bootVoice()
          w.boot()
          live.clear()
          allConnections.clear()
          lastRevision.clear()
          frameCounts.clear()
          processed.clear()
          for (const idx of [1, 2, 3, 4]) open(idx)
        }
        invariants()
      }
      w.proc.fault.clear()
      w.pump(120_000)
      finished += matches.filter((matchId) => {
        if (w.matchInfo(matchId)?.lifecycle === 'finished') return true
        const stored = w.proc.store.getMatchResult(matchId)
        return stored.status === 'ok' && stored.value !== null
      }).length
      invariants()
      // Ангажиментът следва мача: приключил → свободен; активен → ангажиран.
      for (const index of [1, 2, 3, 4]) {
        const active = w.activeMatchOf(index)
        const finding = w.proc.commitments.find(P(index))
        eq(finding.status, active === null ? 'free' : 'committed', 'the commitment follows the durable match')
      }
      eq(w.proc.errors.map(String).filter((message) => !/store-closed/.test(message)), [], 'no unexpected errors')
    } finally { w.dispose() }
  }
  for (const needed of ['legal', 'illegal', 'state', 'reconnect', 'close', 'time', 'results', 'unclear', 'busy', 'leave', 'heal', 'crash']) ok(coverage.has(needed), `the model exercised: ${needed}`)
  ok(accepted >= 30, `many commands were really accepted: ${accepted}`)
  ok(finished >= 2, `matches really finished: ${finished}`)
})

// ── [11] ────────────────────────────────────────────────────────────────────

await check('[11] изолация и документация', () => {
  const read = (path: string): string => readFileSync(resolve(serverRoot, path), 'utf8')
  const index = read('src/index.ts')
  const strip = (text: string): string => text.replace(/\/\/.*$/gm, '')
  // Маршрутизиране: каналът на мача е ПРЕДИ защитата при спиране и ПРЕДИ лобито; невалидна форма → типизиран отказ.
  const routeAt = index.indexOf('if (DOMINO_MATCH_MESSAGE_TYPES.has(message.type)) {')
  const lobbyAt = index.indexOf('if (DOMINO_LOBBY_MESSAGE_TYPES.has(message.type)) {')
  const guardAt = index.indexOf('if (isServerShuttingDown && isShutdownGuardedClientMessage(message))')
  ok(routeAt > 0 && routeAt < lobbyAt && lobbyAt < guardAt, 'the match channel is routed before the lobby and before the shutdown guard')
  ok(index.includes('dominoMatchChannel.handle(connection.id, message as DominoMatchClientMessage, isServerShuttingDown)'), 'the shutdown flag reaches the channel')
  ok(index.includes('dominoMatchChannel.rejectInvalid(connection.id, JSON.parse(rawText))'), 'a malformed known message gets a typed refusal')
  // Свързване и затваряне; известие при удостоверяване.
  const reconnectAt = index.indexOf('svaraLobby.reconnect(connection.id)')
  const openedAt = index.indexOf('dominoMatchChannel.onConnectionOpened(connection.id)')
  ok(reconnectAt > 0 && openedAt > reconnectAt && openedAt - reconnectAt < 700, 'the active-match notice is sent when the connection is authenticated (right after the Svara reconnect)')
  ok(index.includes('dominoMatchChannel.onConnectionClosed(connection.id)') && index.includes('dominoMatchChannel.shutdown()'), 'close and shutdown are wired')
  // Общата защита между игрите: двупосочно.
  ok(/\['domino', \(profileId\) => \{/.test(index) && index.indexOf("['domino', (profileId)") > index.indexOf('const CROSS_GAME_COMMITMENT_FINDERS'), 'Domino is in CROSS_GAME_COMMITMENT_FINDERS')
  const admissionAt = index.indexOf('if (SVARA_OTHER_GAME_ADMISSION_TYPES.has(message.type) &&\n          !(message.type === \'respond_private_room_invite\' && !message.accept)) {\n        const profileId')
  ok(admissionAt > 0 && index.indexOf('if (sendDominoCommitmentBlockedIfNeeded(connection.id, profileId)) return', admissionAt) > admissionAt, 'every Belot/Ludo admission message is guarded against a Domino commitment')
  // Свързването на ангажимента и известията (текстови котви: на реалния сървър „недостъпно“ и собствената проверка на Домино не могат да се предизвикат — преградата за платени мачове отказва първа).
  const blockedAt = index.indexOf('function sendDominoCommitmentBlockedIfNeeded(')
  const blockedFn = index.slice(blockedAt, index.indexOf('function sendCrossGameCommitmentBlockedIfNeeded(', blockedAt))
  ok(blockedAt > 0 && blockedFn.includes("if (finding.status === 'free') return false") && blockedFn.includes("finding.status === 'committed'") && blockedFn.includes("code: 'cross_game_check_unavailable'"), "'unavailable' refuses in the other games (never allows)")
  const ownStart = index.indexOf('const findDominoCrossGameFinding = createDominoCrossGameFinder([')
  const ownFinder = index.slice(ownStart, index.indexOf('(profileId) => (findProfileInGameSession(profileId)', ownStart))
  ok(ownStart > 0 && ownFinder.includes('dominoCommitments.findActiveMatch(profileId)') && ownFinder.includes("'unavailable'"), 'the first source of the Domino participation check is its own active match (unavailable is not free)')
  const commitmentsAt = index.indexOf('const dominoCommitments = createDominoCommitmentFinder({')
  const commitmentsBlock = index.slice(commitmentsAt, index.indexOf('const dominoMatchChannel = createDominoMatchChannel({', commitmentsAt))
  ok(commitmentsAt > 0 && !commitmentsBlock.includes('canProfileAccess') && commitmentsBlock.includes('findActiveMatchOf: (profileId) => dominoMatchModule.findActiveMatchOf(profileId)') && !commitmentsBlock.includes('isFeatureEnabled') && commitmentsBlock.includes('getWaitingRoomId: (profileId) => dominoLobby.store.getRoomByProfileId(profileId)'), 'the commitment finder uses the durable lookup, the waiting room and the flag — and no access exception (5J: access is not a condition of the commitment)')
  ok(/openIndependentReader: openDominoIndependentReader/.test(index) && index.includes("PRAGMA busy_timeout = 0; PRAGMA query_only = ON;") && /^const sqliteForDomino = await import\('node:sqlite'\)/m.test(index) && !/if \(isDominoTestFeatureEnabled\(\)\) \{\s+const sqliteForDomino/.test(index) && index.includes('nowMs: () => Date.now(),'), 'the independent reader of the shared database is wired (read-only, only when the flag is on)')
  ok(index.includes('enabled: () => dominoModuleEnabled') && index.includes('startsAllowed: () => isDominoTestFeatureEnabled()') && index.includes("const dominoModuleEnabled = isDominoTestFeatureEnabled() || dominoSchemaState !== 'absent'") && index.includes('probeDominoSchema('), '5Z: the flag closes only NEW tables and matches; the module runs while the flag is on OR the schema exists (started matches are finished regardless of the flag)')
  ok(index.includes('onMatchStarted: (matchId) => dominoMatchChannel.onMatchStarted(matchId)') && index.includes('onMatchNotification: (note) => dominoMatchChannel.onNotification(note)'), 'the module reports match notifications and the start to the channel')
  ok(index.includes("sendDominoCommitmentBlockedIfNeeded(connection.id, profileId))) return"), 'Svara create/join is guarded as well')
  ok(index.includes('const findDominoCrossGameFinding = createDominoCrossGameFinder([\n  // Етап 5Е'), 'Domino checks its own active match first')
  // Чисти файлове: без реален часовник, таймери, случайност и общите услуги.
  for (const file of ['src/games/domino/integration/dominoMatchChannel.ts', 'src/games/domino/integration/dominoCommitment.ts', 'src/games/domino/protocol/dominoMatchProtocol.ts']) {
    const code = strip(read(file))
    ok(!/Date\.now\(|setTimeout\(|setInterval\(|Math\.random\(|randomUUID|process\.|console\./.test(code), `${file}: no real clock, timer, randomness or logging`)
    ok(!/from '\.\.\/\.\.\/\.\.\/(voice|economy|db|notifications)\//.test(code), `${file}: no shared services`)
    // Етап 9А: полето `refunded` е само ПРОЧЕТЕНА стойност на известието за анулиран мач (сумата идва готова от леджъра през хранилището); каналът пак не движи, не чете и не пише пари.
    ok(!/\b(ledger|debit|credit|refund(?!ed\b)|payout|wallet)\w*/i.test(code), `${file}: no money`)
  }
  ok(!strip(read('src/games/domino/integration/dominoMatchChannel.ts')).includes('submitClientCommand'), 'the channel talks to the module port only, never to the runtime directly')
  // Протоколът не носи идентичност.
  const protocol = strip(read('src/games/domino/protocol/dominoMatchProtocol.ts'))
  ok(!/profileId\s*[:?]/.test(protocol.replace(/winnerProfileId|targetProfileId/g, '')), 'no client message carries a profileId')
  // Клиентските типове и мрежовият слой.
  const client = readFileSync(resolve(serverRoot, '..', 'src/app/network/createGameServerClient.ts'), 'utf8')
  for (const name of ['DominoMatchStateMessage', 'DominoActiveMatchMessage', 'DominoCommandResultMessage', 'submit_domino_command', 'domino_results']) ok(client.includes(name), `client types: ${name}`)
  const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts
  for (const name of ['check:domino-channel-stage5e', 'check:domino-channel-real-stage5e']) ok(typeof scripts[name] === 'string', `package.json has ${name}`)
  const docs = readFileSync(resolve(serverRoot, '..', 'docs', 'domino-architecture.md'), 'utf8')
  ok(docs.includes('## 44. Етап 5Е'), 'docs/domino-architecture.md has the 5E section')
  ok(docs.includes('submit_domino_command') && docs.includes('domino_active_match'), 'the doc describes the channel and the return notice')
})

// ── [12] ────────────────────────────────────────────────────────────────────

await check('[12] канал (юнит, фалшив порт): границите на разпращането, откази при недостъпност, форма на състоянието, час на потвърждението, граници на модула', async () => {
  type Sent = { connectionId: string; message: Record<string, any> }
  function build(options: { unavailable?: boolean } = {}) {
    const sent: Sent[] = []
    const errors: unknown[] = []
    const conns = new Map<string, { profileId: string | null; status: string }>()
    const sessionProfile = new Map<string, string | null>()
    const seen: Array<{ matchId: string; profileId: string; seenAt: number }> = []
    const state = { unavailable: options.unavailable === true, resync: false, events: [{ type: 'tile-placed' }] as unknown[], submit: { status: 'accepted', revision: 7 } as Record<string, unknown> }
    const module = {
      submitCommand: () => state.submit,
      getDelivery: (matchId: string, viewerId: string) => ({
        matchId, revision: 9, prevRevision: 8, audience: 'participant', ...(state.resync ? { resync: true } : {}),
        view: { phase: 'playing', players: [{ playerId: viewerId, status: 'active', control: 'human' }] },
        events: state.events,
      }),
      getMatchPlayers: () => ['p1', 'p2'],
      findActiveMatchOf: () => (state.unavailable ? { status: 'unavailable' } : { status: 'ok', matchId: 'm1' }),
      findUnseenResults: () => (state.unavailable ? { status: 'unavailable', reason: 'io-error', retryable: true } : { status: 'ok', value: [] }),
      findUnseenCancellations: () => (state.unavailable ? { status: 'unavailable', reason: 'io-error', retryable: true } : { status: 'ok', value: [] }),
      markCancellationSeen: () => (state.unavailable ? { status: 'failed', reason: 'io-error', outcome: 'not-written', retryable: true } : { status: 'done', value: 'marked' }),
      markResultSeen: (matchId: string, profileId: string, seenAt: number) => {
        seen.push({ matchId, profileId, seenAt })
        return state.unavailable ? { status: 'failed', reason: 'io-error', outcome: 'not-written', retryable: true } : { status: 'done', value: 'marked' }
      },
    }
    const channel = createDominoMatchChannel({
      getConnection: (id) => conns.get(id) ?? null,
      getSession: (id) => { const profileId = sessionProfile.get(id); return profileId === undefined ? null : { account: { role: 'admin' }, profile: { profileId } } },
      send: (connectionId, message) => { sent.push({ connectionId, message: message as unknown as Record<string, any> }) },
      module: module as never,
      nowMs: () => 1234,
      isFeatureEnabled: () => true,
      onError: (cause) => { errors.push(cause) },
    })
    const open = (id: string, profileId: string): void => { conns.set(id, { profileId, status: 'connected' }); sessionProfile.set(id, profileId) }
    const to = (id: string, type?: string): Sent[] => sent.filter((item) => item.connectionId === id && (type === undefined || item.message.type === type))
    const updated = { kind: 'match-updated', matchId: 'm1', revision: 9, prevRevision: 8, trigger: 'client', action: 'client-command', phase: 'playing' } as never
    return { channel, sent, errors, conns, sessionProfile, state, seen, open, to, updated }
  }

  // а) Сесия на друг профил от този на връзката → типизиран отказ (нищо не се изпълнява).
  {
    const t = build()
    t.open('c1', 'p1')
    t.sessionProfile.set('c1', 'p2')
    t.channel.handle('c1', { type: 'request_domino_results' })
    t.channel.handle('c1', { type: 'request_domino_match_state' })
    eq(t.to('c1').map((item) => item.message.code), ['unauthenticated', 'unauthenticated'], 'a session of another profile is refused')
  }
  // б) Първо състояние при старта; форма: преход = нe-пълно със събитията; възстановяване/заявка = пълно без събития; resync от runtime се запазва.
  {
    const t = build()
    t.open('c1', 'p1'); t.open('c2', 'p2')
    t.channel.onConnectionOpened('c1'); t.channel.onConnectionOpened('c2')
    t.sent.length = 0
    t.channel.onMatchStarted('m1')
    eq([t.to('c1', 'domino_match_state').length, t.to('c2', 'domino_match_state').length], [1, 1], 'the first state goes to both live participants at the start')
    eq(t.to('c1', 'domino_match_state')[0]!.message.cause, 'update')
    t.sent.length = 0
    t.channel.onNotification(t.updated)
    const update = t.to('c1', 'domino_match_state')[0]!.message
    eq([update.cause, update.resync, update.events.length, update.revision, update.prevRevision], ['update', false, 1, 9, 8], 'a transition is incremental and carries its events')
    t.state.resync = true
    t.sent.length = 0
    t.channel.onNotification(t.updated)
    const compensated = t.to('c1', 'domino_match_state')[0]!.message
    eq([compensated.resync, compensated.events.length], [true, 0], 'a runtime resync (time compensation) stays a resync without events')
    t.state.resync = false
    t.sent.length = 0
    t.channel.onNotification({ kind: 'match-recovered', matchId: 'm1', instance: 1, revision: 9, seats: ['p1', 'p2'] } as never)
    const recovered = t.to('c2', 'domino_match_state')[0]!.message
    eq([recovered.cause, recovered.resync, recovered.events], ['recovered', true, []], 'a recovered match is delivered as the full protected state')
    t.sent.length = 0
    t.channel.handle('c1', { type: 'request_domino_match_state', requestId: 'r' })
    const requested = t.to('c1', 'domino_match_state')[0]!.message
    eq([requested.cause, requested.resync, requested.events, requested.requestId], ['request', true, [], 'r'])
    eq(t.errors, [])
  }
  // в) Разпращане само към жива връзка на същия профил: изместена, сменила профила (скритите плочки на друг), затворена (дори регистърът още да я води „свързана“).
  {
    const t = build()
    t.open('c1', 'p1'); t.open('c2', 'p2')
    t.channel.onConnectionOpened('c1'); t.channel.onConnectionOpened('c2')
    t.conns.get('c1')!.status = 'displaced'
    t.sent.length = 0
    t.channel.onNotification(t.updated)
    eq([t.to('c1').length, t.to('c2', 'domino_match_state').length], [0, 1], 'a displaced connection gets nothing')
  }
  {
    const t = build()
    t.open('c1', 'p1')
    t.channel.onConnectionOpened('c1')
    t.conns.set('c1', { profileId: 'p9', status: 'connected' })
    t.sessionProfile.set('c1', 'p9')
    t.sent.length = 0
    t.channel.onNotification(t.updated)
    eq(t.to('c1').length, 0, 'the protected view of one profile never goes to a connection that now belongs to another')
  }
  {
    const t = build()
    t.open('c1', 'p1')
    t.channel.onConnectionOpened('c1')
    t.channel.onConnectionClosed('c1')
    t.sent.length = 0
    t.channel.onNotification(t.updated)
    eq(t.to('c1').length, 0, 'a closed connection is forgotten by the channel itself')
    eq(t.channel.stats().live, 0)
  }
  // г) Неясна команда: изходът се връща към връзката само докато е жива; без затворена — нищо; един окончателен изход.
  {
    const t = build()
    t.open('c1', 'p1')
    t.channel.onConnectionOpened('c1')
    t.state.submit = { status: 'pending' }
    t.channel.handle('c1', { type: 'submit_domino_command', matchId: 'm1', requestId: 'r1', command: { type: 'leave' } })
    eq(t.to('c1', 'domino_command_result').map((item) => item.message.status), ['pending'])
    eq(t.channel.stats().pending, 1)
    t.sent.length = 0
    t.channel.onNotification({ kind: 'command-resolved', matchId: 'm1', instance: 1, actorId: 'p1', revision: 10, outcome: 'accepted' } as never)
    eq(t.to('c1', 'domino_command_result').map((item) => [item.message.status, item.message.resolved, item.message.requestId]), [['accepted', true, 'r1']])
    t.channel.onNotification({ kind: 'command-resolved', matchId: 'm1', instance: 1, actorId: 'p1', revision: 10, outcome: 'accepted' } as never)
    eq(t.to('c1', 'domino_command_result').length, 1, 'an outcome is delivered exactly once')
    // затваряне преди окончателния изход
    t.channel.handle('c1', { type: 'submit_domino_command', matchId: 'm1', requestId: 'r2', command: { type: 'leave' } })
    t.channel.onConnectionClosed('c1')
    eq(t.channel.stats().pending, 0, 'a pending outcome of a closed connection is dropped')
    t.sent.length = 0
    t.channel.onNotification({ kind: 'command-resolved', matchId: 'm1', instance: 1, actorId: 'p1', revision: 11, outcome: 'accepted' } as never)
    eq(t.sent.length, 0, 'nothing is sent to a closed connection')
  }
  // д) Часът на потвърждението на резултата е от сървъра; недостъпно ≠ „няма“ (три отказа).
  {
    const t = build()
    t.open('c1', 'p1')
    t.channel.handle('c1', { type: 'acknowledge_domino_result', matchId: 'm1', requestId: 'a1' })
    eq(t.seen, [{ matchId: 'm1', profileId: 'p1', seenAt: 1234 }], 'the seen time is the server time')
    eq(t.to('c1', 'domino_result_acknowledged').map((item) => item.message.status), ['marked'])
  }
  {
    const t = build({ unavailable: true })
    t.open('c1', 'p1')
    t.channel.onConnectionOpened('c1')
    eq(t.sent.length, 0, 'an unavailable store announces nothing (neither a match nor results)')
    t.channel.handle('c1', { type: 'request_domino_match_state', requestId: 'x1' })
    eq(t.to('c1').map((item) => [item.message.type, item.message.code]), [['domino_match_error', 'server_unavailable']], 'unavailable is not "no match"')
    t.sent.length = 0
    t.channel.handle('c1', { type: 'request_domino_results', requestId: 'x2' })
    eq(t.to('c1').map((item) => [item.message.type, item.message.code]), [['domino_match_error', 'server_unavailable']], 'unavailable is not "no results"')
    t.sent.length = 0
    t.channel.handle('c1', { type: 'acknowledge_domino_result', matchId: 'm1', requestId: 'x3' })
    eq(t.to('c1').map((item) => [item.message.type, item.message.code]), [['domino_match_error', 'server_unavailable']], 'a failed acknowledgement is not reported as done')
  }
  // е) Познат тип с грешна форма: типизиран отказ с requestId (изместена връзка — без отговор; без сесия — unauthenticated).
  {
    const t = build()
    t.open('c1', 'p1'); t.open('c2', 'p2'); t.open('c3', 'p3')
    t.sessionProfile.delete('c3')
    t.channel.rejectInvalid('c1', { type: 'submit_domino_command', requestId: 'bad1', matchId: 5 })
    eq(t.to('c1', 'domino_match_error').map((item) => [item.message.code, item.message.requestId]), [['invalid_input', 'bad1']])
    t.conns.get('c2')!.status = 'displaced'
    t.channel.rejectInvalid('c2', { type: 'submit_domino_command', requestId: 'bad2' })
    eq(t.to('c2').length, 0, 'a displaced connection is not answered')
    t.channel.rejectInvalid('c3', { type: 'submit_domino_command', requestId: 'bad3' })
    eq(t.to('c3').map((item) => item.message.code), ['unauthenticated'])
  }
  // ж) Граници на командата.
  {
    const draw = { type: 'draw', roundNo: 1, turnSeq: 1, step: 1 }
    ok(parseDominoWireCommand({ ...draw, slotId: 'a'.repeat(64) }) !== null, 'a slot id of 64 characters is accepted')
    eq(parseDominoWireCommand({ ...draw, slotId: 'a'.repeat(65) }), null, 'a slot id of 65 characters is refused')
    eq(parseDominoWireCommand({ ...draw, slotId: '' }), null)
    eq(parseDominoWireCommand({ type: 'place', roundNo: 1, turnSeq: 1, step: 1, tile: 3, end: 'a'.repeat(17) }), null)
    eq(parseDominoWireCommand({ type: 'place', roundNo: 1, turnSeq: 1, step: 1, tile: 3, a: 1, b: 2, c: 3, d: 4, e: 5 }), null, 'more keys than any command has are refused')
  }
  // з) Търсачът при изключен флаг: свободен дори при остаряла чакалня.
  {
    const { createDominoCommitmentFinder } = await import('../src/games/domino/integration/dominoCommitment.js')
    const withMatch = { getWaitingRoomId: (): string | null => 'r1', findActiveMatchOf: (): { status: 'ok'; matchId: string | null } => ({ status: 'ok', matchId: 'm1' }) }
    eq(createDominoCommitmentFinder(withMatch).find('p'), { status: 'committed', location: { gameType: 'domino', kind: 'active_match', matchId: 'm1' } }, '5Z: the finder has no flag — the module decides (the active match wins over the room)')
    eq(createDominoCommitmentFinder(withMatch).findActiveMatch('p').status, 'committed')
  }
  // и) Модулът на мачовете: изключен → „няма мач“ (без достъп до базата); повреда при отваряне → „недостъпно“; липсваща схема → „няма мач“; резултатите без хранилище → „недостъпно“.
  {
    const { createDominoMatchModule } = await import('../src/games/domino/integration/dominoMatchModule.js')
    const base = {
      rooms: () => { throw new Error('unused') },
      communication: {},
      checkParticipation: () => ({ ok: true }),
      canProfileAccess: () => true,
      notifyStartFailure: () => undefined,
      scheduler: { setTimer: () => null, clearTimer: () => undefined },
      onError: () => undefined,
    }
    const disabled = createDominoMatchModule({ ...base, enabled: () => false, openStore: () => { throw new Error('must not open') } } as never)
    disabled.start()
    eq([disabled.readiness(), disabled.findActiveMatchOf('p')], ['disabled', { status: 'ok', matchId: null }], 'a disabled module means: no match')
    eq(disabled.findUnseenResults('p').status, 'unavailable')
    const broken = createDominoMatchModule({ ...base, enabled: () => true, openStore: () => { throw new Error('boom') } } as never)
    broken.start()
    eq([broken.readiness(), broken.findActiveMatchOf('p')], ['failed', { status: 'unavailable' }], 'a store that cannot be opened is unavailable — never "free"')
    eq(broken.findUnseenResults('p').status, 'unavailable')
    eq(broken.markResultSeen('m', 'p', 1).status, 'failed')
    const missing = createDominoMatchModule({ ...base, enabled: () => true, openStore: () => { throw Object.assign(new Error('schema'), { code: 'schema-missing' }) } } as never)
    missing.start()
    eq([missing.readiness(), missing.describe().failure, missing.findActiveMatchOf('p')], ['failed', 'open-schema-missing', { status: 'ok', matchId: null }], 'production without the migration: there cannot be a match')
    eq(await disabled.stop(), null)
    eq(await broken.stop(), null)
    eq(await missing.stop(), null)
    // Етап 5Ж: независим четец на споделената база — при недостъпно СОБСТВЕНО хранилище ангажиментът пак се доказва; четецът се отваря по заявка, затваря се при неуспех и със спирането и не се отваря наново.
    const { createIsolatedDominoTestDb } = await import('./dominoTestDb.js')
    const sharedDb = createIsolatedDominoTestDb()
    try {
      const connection = sharedDb.connect()
      connection.prepare("INSERT INTO domino_match_snapshots (match_id, format_version, revision, match_status, snapshot_json, snapshot_sha256, created_at_ms, updated_at_ms) VALUES ('mx', 1, 1, 'in-progress', '{}', ?, 1, 1)").run('0'.repeat(64))
      connection.prepare("INSERT INTO domino_match_players (match_id, profile_id, seat, status, commitment) VALUES ('mx', 'holder', 0, 'active', 1)").run()
      let opened = 0
      let closed = 0
      let failing = false
      const withReader = createDominoMatchModule({
        ...base,
        enabled: () => true,
        openStore: () => { throw new Error('boom') },
        openIndependentReader: () => {
          opened += 1
          return { prepare: (sql: string) => { if (failing) throw new Error('io'); return connection.prepare(sql) }, close: () => { closed += 1 } }
        },
      } as never)
      withReader.start()
      eq(withReader.readiness(), 'failed')
      eq(withReader.findActiveMatchOf('holder'), { status: 'ok', matchId: 'mx' }, 'the own store is down, the independent reader proves the commitment')
      eq(withReader.findActiveMatchOf('nobody'), { status: 'ok', matchId: null }, 'and proves that there is none')
      eq(opened, 1, 'the reader is opened once and reused')
      failing = true
      eq(withReader.findActiveMatchOf('holder'), { status: 'unavailable' }, 'a failing reader is unavailable, never “free”')
      eq(closed, 1, 'a failing reader is closed')
      failing = false
      eq(withReader.findActiveMatchOf('holder'), { status: 'ok', matchId: 'mx' }, 'the next call opens a fresh reader')
      eq(opened, 2)
      eq(await withReader.stop(), null)
      eq(closed, 2, 'the stop closes the reader')
      eq(withReader.findActiveMatchOf('holder'), { status: 'unavailable' }, 'after the stop nothing is read (and nothing is reopened)')
      eq(opened, 2, 'the reader is never reopened after the stop')
    } finally { sharedDb.dispose() }
  }
  // й) Първото състояние е пратено още при старта — преди всеки такт (оркестраторът съобщава на канала).
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      const c1 = w.openConnection(1)
      const c2 = w.openConnection(2)
      const room = w.create(1, { turnSeconds: 5 })
      ok(room !== null)
      w.join(2, room!)
      ok(w.activeMatchOf(1) !== null, 'the match started')
      for (const connectionId of [c1, c2]) ok(framesOn(w, connectionId, 'domino_match_state').length >= 1, 'the first state is delivered at the start, before any tick')
      // Етап 5Ж: здрав модул, собственото четене отказва → ангажиментът се доказва от независимия четец; нормалното (асинхронно) спиране затваря четеца.
      const fault = w.proc.fault.inject(isSql(/FROM domino_match_players WHERE profile_id = \? AND commitment = 1/, 'get'), sqliteError(E_BUSY), { times: 1_000_000 })
      eq(w.proc.commitments.find(P(1)).status, 'committed', 'the own lookup fails, the independent reader proves the match')
      ok(w.ports.readersOpened >= 1, 'the reader was opened on demand')
      fault.remaining = 0
      await w.stop()
      eq(w.ports.readersClosed, w.ports.readersOpened, 'the normal controlled stop closes the independent reader')
    } finally { w.dispose() }
  }
})

// ── [13] ────────────────────────────────────────────────────────────────────

await check('[13] изключен флаг (Етап 5З): започнатите мачове се възстановяват и довършват; достъп само до собствения мач; нови мачове не стартират; ангажиментът пада само при трайно приключване', async () => {
  const w = createStartWorld({ ledger: true })
  try {
    w.boot()
    const { matchId, c1, c2 } = startedPair(w)
    // Флагът се изключва: нови маси и мачове са забранени; започнатият мач продължава (рестарт с изключен флаг дава същото — модулът работи, защото схемата съществува).
    w.ports.flagOff = true
    eq(w.proc.module.isStartOpen(), false, 'no new match can start while the flag is off')
    const pairRoom = w.fillPair({ startMode: 'auto' }, 5, 6)
    eq([w.proc.lobby.store.getRoomById(pairRoom)?.members.length, w.proc.lobby.store.getRoomById(pairRoom)?.startState, w.activeMatchOf(5)], [2, 'idle', null], 'a full table does not start a match while the flag is off')
    // Участниците (без право — флагът е изключен) играят собствения си мач и получават състоянието му.
    const mover = currentPlayer(w, matchId) === P(1) ? 1 : 2
    eq(act(w, mover, mover === 1 ? c1 : c2, matchId)?.status, 'accepted', 'the own match is played regardless of the flag')
    w.channelSend(c1, { type: 'request_domino_match_state', requestId: 'own' })
    eq(lastOf(w.proc.frames.get(c1) ?? [], 'domino_match_state')?.matchId, matchId, 'the own match state, flag off')
    // Не-участник няма достъп до чужд мач; участникът — и до друг идентификатор.
    const c3 = w.openConnection(3)
    w.channelSend(c3, { type: 'request_domino_match_state', matchId, requestId: 'x' })
    eq(lastOf(w.proc.frames.get(c3) ?? [], 'domino_match_error')?.code, 'domino_not_available', 'a non-participant has no access, flag off')
    w.channelSend(c1, { type: 'request_domino_match_state', matchId: 'another', requestId: 'y' })
    eq(lastOf(w.proc.frames.get(c1) ?? [], 'domino_match_error')?.code, 'domino_not_available', 'a participant has no access to any other match')
    // Рестарт с изключен флаг: мачът се възстановява, ангажиментът остава (без срок), участникът получава известие и състояние.
    w.crash()
    w.restart()
    w.boot()
    eq(w.proc.commitments.find(P(1)), { status: 'committed', location: { gameType: 'domino', kind: 'active_match', matchId } }, 'the commitment survives the restart with the flag off')
    const r1 = w.openConnection(1, 'r1')
    const r2 = w.openConnection(2, 'r2')
    ok(framesOn(w, r1, 'domino_active_match').length >= 1, 'the participant is told about the active match, flag off')
    // Довършване: вторият напуска → мачът приключва трайно → ангажиментът пада САМО сега.
    eq(act(w, 2, r2, matchId, { type: 'leave' })?.status, 'accepted', 'the match is finished by its participants')
    eq(w.proc.commitments.find(P(1)), { status: 'free' }, 'released only at the durable end')
    eq(w.proc.errors.map(String).filter((message) => !/store-closed/.test(message)), [])
  } finally { w.dispose() }
})

// ── [14] ────────────────────────────────────────────────────────────────────

await check('[14] „Белот като еталон“ Етап 1: повторно известие при отваряне на лобито (само domino_active_match, ограничена честота), недостъпно хранилище без освобождаване, нормален старт без известие', async () => {
  type Sent = { connectionId: string; message: Record<string, any> }
  const T_RESULT = { matchId: 'old1', result: { winnerProfileId: 'p2', reason: 'score', winnerControlledByBot: false, finishedAt: 5 }, participant: { finalScore: 1, resultDue: true }, prizeAmount: null }
  const T_CANCEL = { matchId: 'old2', cancelledAt: 6, refunded: true, amount: 100 }
  function build() {
    const sent: Sent[] = []
    const errors: unknown[] = []
    const conns = new Map<string, { profileId: string | null; status: string }>()
    const sessionProfile = new Map<string, string | null>()
    const timers: Array<{ at: number; cb: () => void; live: boolean }> = []
    const state = { now: 10_000, down: false, served: true, bot: false, matches: new Map<string, string>(), results: [] as unknown[], cancellations: [] as unknown[], reads: 0 }
    const module = {
      submitCommand: () => ({ status: 'accepted', revision: 7 }),
      getDelivery: (matchId: string, viewerId: string) => (state.served
        ? { matchId, revision: 9, prevRevision: 8, audience: 'participant', view: { phase: 'playing', players: [{ playerId: viewerId, status: 'active', control: state.bot ? 'bot' : 'human' }] }, events: [] }
        : null),
      getMatchPlayers: () => ['p1', 'p2'],
      findActiveMatchOf: (profileId: string) => { state.reads += 1; return state.down ? { status: 'unavailable' } : { status: 'ok', matchId: state.matches.get(profileId) ?? null } },
      findUnseenResults: () => (state.down ? { status: 'unavailable', reason: 'io-error', retryable: true } : { status: 'ok', value: state.results }),
      findUnseenCancellations: () => (state.down ? { status: 'unavailable', reason: 'io-error', retryable: true } : { status: 'ok', value: state.cancellations }),
      markCancellationSeen: () => ({ status: 'done', value: 'marked' }),
      markResultSeen: () => ({ status: 'done', value: 'marked' }),
    }
    const channel = createDominoMatchChannel({
      getConnection: (id) => conns.get(id) ?? null,
      getSession: (id) => { const profileId = sessionProfile.get(id); return profileId === undefined || profileId === null ? null : { account: { role: 'admin' }, profile: { profileId } } },
      send: (connectionId, message) => { sent.push({ connectionId, message: message as unknown as Record<string, any> }) },
      module: module as never,
      schedule: (callback, delayMs) => { const timer = { at: state.now + delayMs, cb: callback, live: true }; timers.push(timer); return () => { timer.live = false } },
      nowMs: () => state.now,
      isFeatureEnabled: () => true,
      onError: (cause) => { errors.push(cause) },
    })
    const open = (id: string, profileId: string): void => { conns.set(id, { profileId, status: 'connected' }); sessionProfile.set(id, profileId) }
    const to = (id: string, type?: string): Sent[] => sent.filter((item) => item.connectionId === id && (type === undefined || item.message.type === type))
    const timersLive = (): number => timers.filter((timer) => timer.live).length
    /** Движи фалшивия часовник; изпълнява изтеклите таймери по ред. */
    const advance = (ms: number): void => {
      const target = state.now + ms
      for (;;) {
        const due = timers.filter((timer) => timer.live && timer.at <= target).sort((a, b) => a.at - b.at)[0]
        if (due === undefined) break
        state.now = due.at
        due.live = false
        due.cb()
      }
      state.now = target
    }
    return { channel, sent, errors, conns, sessionProfile, state, open, to, timersLive, advance }
  }

  // а) Повторно известие: само `domino_active_match` (без резултати/анулирания), по профил; без мач — нищо (и никога „няма мач“).
  {
    const t = build()
    t.open('c1', 'p1'); t.open('c2', 'p2')
    t.state.matches.set('p1', 'm1')
    t.state.results = [T_RESULT]; t.state.cancellations = [T_CANCEL]
    t.channel.reannounce('c1')
    eq(t.to('c1').map((item) => item.message.type), ['domino_active_match'], 'only the active-match notice (results and cancellations are not repeated)')
    eq([t.to('c1')[0]!.message.matchId, t.to('c1')[0]!.message.phase, t.to('c1')[0]!.message.botControlled], ['m1', 'playing', false])
    t.channel.reannounce('c2')
    eq(t.to('c2').length, 0, 'a profile without a match gets nothing — no "none" message either')
    t.state.bot = true
    t.advance(3000)
    t.channel.reannounce('c1')
    eq(t.to('c1', 'domino_active_match').map((item) => item.message.botControlled), [false, true], 'the bot-controlled flag is carried; the commitment is the same match')
    eq(t.errors, [])
  }
  // б) Ограничена честота: най-много едно на връзка за DOMINO_REANNOUNCE_MIN_INTERVAL_MS; друга връзка не е засегната.
  {
    const t = build()
    t.open('c1', 'p1'); t.open('c3', 'p1')
    t.state.matches.set('p1', 'm1')
    t.channel.reannounce('c1')
    t.advance(DOMINO_REANNOUNCE_MIN_INTERVAL_MS - 1)
    t.channel.reannounce('c1'); t.channel.reannounce('c1')
    eq(t.to('c1', 'domino_active_match').length, 1, 'requests inside the interval add no message and no read')
    eq(t.state.reads, 1, 'and no read of the store')
    t.advance(1)
    t.channel.reannounce('c1')
    eq(t.to('c1', 'domino_active_match').length, 2, 'after the interval the notice is renewed')
    t.channel.reannounce('c3')
    eq(t.to('c3', 'domino_active_match').length, 1, 'the interval is per connection')
    eq([t.channel.stats().reannounced, t.channel.stats().reannounceThrottled], [3, 2])
  }
  // в) Временно недостъпно хранилище: нищо не се праща (нито „няма мач“, нито освобождаване); една ограничена верига; не се трупат таймери.
  {
    const t = build()
    t.open('c1', 'p1')
    t.state.matches.set('p1', 'm1')
    t.state.down = true
    t.channel.reannounce('c1')
    eq(t.sent.length, 0, 'unavailable: no message at all')
    eq([t.channel.stats().retrying, t.timersLive()], [1, 1], 'one bounded chain')
    // Хранилището се връща преди първия опит: точно едно известие, веригата изчезва.
    t.state.down = false
    t.advance(DOMINO_ANNOUNCE_RETRY_DELAYS_MS[0]!)
    eq(t.to('c1').map((item) => [item.message.type, item.message.matchId]), [['domino_active_match', 'm1']], 'the notice arrives once the store is back')
    eq([t.channel.stats().retrying, t.timersLive()], [0, 0])
    t.advance(60_000)
    eq(t.to('c1').length, 1, 'nothing more later')
  }
  {
    // Нова заявка на лобито, докато веригата още тече: обединява се с нея — без втори таймер.
    const t = build()
    t.open('c1', 'p1')
    t.state.matches.set('p1', 'm1')
    t.state.down = true
    t.channel.reannounce('c1')
    t.advance(DOMINO_REANNOUNCE_MIN_INTERVAL_MS) // първият опит изтича (още недостъпно) и веригата е презаредена за втория
    eq([t.channel.stats().retrying, t.timersLive()], [1, 1])
    t.channel.reannounce('c1')
    eq([t.channel.stats().retrying, t.timersLive(), t.sent.length], [1, 1, 0], 'a request while the chain is pending joins it — no second timer, nothing sent')
  }
  {
    const t = build()
    t.open('c1', 'p1')
    t.state.matches.set('p1', 'm1')
    t.state.down = true
    t.channel.reannounce('c1')
    const readsAfterFirst = t.state.reads
    t.advance(120_000)
    eq(t.state.reads - readsAfterFirst, DOMINO_ANNOUNCE_RETRY_DELAYS_MS.length, 'a store that stays down: exactly the bounded number of retries, no more')
    eq([t.sent.length, t.channel.stats().retrying, t.timersLive(), t.channel.stats().announceRetriesExhausted], [0, 0, 0, 1], 'nothing is sent, the chain is exhausted and gone')
    // Нова заявка на лобито след изчерпването започва нова ограничена верига (хранилището вече е налично).
    t.state.down = false
    t.channel.reannounce('c1')
    eq(t.to('c1', 'domino_active_match').length, 1, 'the next lobby request renews the notice')
  }
  // г) Свързване при недостъпност: липсващите части се опитват наново; вече доставена част не се праща втори път.
  {
    const t = build()
    t.open('c1', 'p1')
    t.state.matches.set('p1', 'm1')
    t.state.results = [T_RESULT]; t.state.cancellations = [T_CANCEL]
    t.state.down = true
    t.channel.onConnectionOpened('c1')
    eq(t.sent.length, 0, 'connect with an unavailable store announces nothing')
    eq(t.channel.stats().live, 1, 'the connection is still registered for state delivery')
    t.state.down = false
    t.advance(DOMINO_ANNOUNCE_RETRY_DELAYS_MS[0]!)
    eq(t.to('c1').map((item) => item.message.type), ['domino_active_match', 'domino_results', 'domino_cancellations'], 'the three parts arrive once after the recovery')
    t.advance(60_000)
    eq(t.to('c1').length, 3, 'and never again')
  }
  {
    // Част, която вече е доставена, не се повтаря: резултатите са прочетени, мачът — недостъпен (различен отказ по части).
    // Частичен отказ: само активният мач е недостъпен, резултатите се четат.
    let matchDown = true
    const sent: Sent[] = []
    const timers: Array<{ at: number; cb: () => void; live: boolean }> = []
    let now = 0
    const partial = createDominoMatchChannel({
      getConnection: () => ({ profileId: 'p1', status: 'connected' }),
      getSession: () => ({ account: { role: 'admin' }, profile: { profileId: 'p1' } }),
      send: (connectionId, message) => { sent.push({ connectionId, message: message as unknown as Record<string, any> }) },
      module: {
        submitCommand: () => ({ status: 'accepted', revision: 1 }),
        getDelivery: (matchId: string, viewerId: string) => ({ matchId, revision: 1, prevRevision: 0, audience: 'participant', view: { phase: 'playing', players: [{ playerId: viewerId, status: 'active', control: 'human' }] }, events: [] }),
        getMatchPlayers: () => ['p1'],
        findActiveMatchOf: () => (matchDown ? { status: 'unavailable' } : { status: 'ok', matchId: 'm1' }),
        findUnseenResults: () => ({ status: 'ok', value: [T_RESULT] }),
        findUnseenCancellations: () => ({ status: 'ok', value: [] }),
        markCancellationSeen: () => ({ status: 'done', value: 'marked' }),
        markResultSeen: () => ({ status: 'done', value: 'marked' }),
      } as never,
      schedule: (callback, delayMs) => { const timer = { at: now + delayMs, cb: callback, live: true }; timers.push(timer); return () => { timer.live = false } },
      nowMs: () => now,
      isFeatureEnabled: () => true,
      onError: () => undefined,
    })
    partial.onConnectionOpened('c1')
    eq(sent.map((item) => item.message.type), ['domino_results'], 'the readable part is delivered at once')
    matchDown = false
    now += DOMINO_ANNOUNCE_RETRY_DELAYS_MS[0]!
    for (const timer of timers.filter((item) => item.live)) { timer.live = false; timer.cb() }
    eq(sent.map((item) => item.message.type), ['domino_results', 'domino_active_match'], 'only the missing part is retried — the results are not duplicated')
  }
  // д) Затваряне/изместване/смяна на профила: веригата се прекратява; нищо не остава за профила и нищо не отива към чужда връзка.
  {
    const t = build()
    t.open('c1', 'p1')
    t.state.matches.set('p1', 'm1')
    t.state.down = true
    t.channel.reannounce('c1')
    t.channel.onConnectionClosed('c1')
    eq([t.channel.stats().retrying, t.timersLive(), t.channel.stats().live], [0, 0, 0], 'closing the connection cancels the chain and forgets the connection')
    t.state.down = false
    t.advance(60_000)
    eq(t.sent.length, 0, 'nothing is sent to a closed connection')
  }
  {
    const t = build()
    t.open('c1', 'p1')
    t.state.matches.set('p1', 'm1'); t.state.matches.set('p9', 'm9')
    t.state.down = true
    t.channel.reannounce('c1')
    t.state.down = false
    t.conns.get('c1')!.status = 'displaced'
    t.advance(60_000)
    eq(t.sent.length, 0, 'a displaced connection gets nothing from a pending chain')
  }
  {
    const t = build()
    t.open('c1', 'p1')
    t.state.matches.set('p1', 'm1'); t.state.matches.set('p9', 'm9')
    t.state.down = true
    t.channel.reannounce('c1')
    t.state.down = false
    // Връзката вече принадлежи на друг профил: нито мачът на стария, нито на новия профил се праща от остаряла верига.
    t.conns.set('c1', { profileId: 'p9', status: 'connected' })
    t.sessionProfile.set('c1', 'p9')
    t.advance(60_000)
    eq(t.sent.length, 0, 'data of the previous profile never reaches a connection of another profile')
    eq(t.channel.stats().retrying, 0)
  }
  // е) Повторното известие не обявява мач, който хранилището познава, но работещият процес още не обслужва (задържан старт/възстановяване) — иначе нормалният старт би поискал „Върни се“; свързването го обявява както досега.
  {
    const t = build()
    t.open('c1', 'p1')
    t.state.matches.set('p1', 'm1')
    t.state.served = false
    t.channel.reannounce('c1')
    eq(t.sent.length, 0, 'not served yet: no premature notice')
    eq(t.channel.stats().retrying, 1, 'it is tried again shortly')
    t.state.served = true
    t.advance(DOMINO_ANNOUNCE_RETRY_DELAYS_MS[0]!)
    eq(t.to('c1', 'domino_active_match').map((item) => item.message.phase), ['playing'], 'once served the notice carries the real phase')
    const u = build()
    u.open('c1', 'p1')
    u.state.matches.set('p1', 'm1')
    u.state.served = false
    u.channel.onConnectionOpened('c1')
    eq(u.to('c1', 'domino_active_match').map((item) => item.message.phase), ['recovering'], 'the connect-time notice is unchanged (a recovering match is announced)')
  }
  // ж) Нормален старт: само първото състояние (без известие и без зависимост от заявка) — полето се отваря само, без допълнителен клик.
  {
    const t = build()
    t.open('c1', 'p1'); t.open('c2', 'p2')
    t.channel.onConnectionOpened('c1'); t.channel.onConnectionOpened('c2')
    t.state.matches.set('p1', 'm1'); t.state.matches.set('p2', 'm1')
    t.sent.length = 0
    t.channel.onMatchStarted('m1')
    eq([t.to('c1', 'domino_match_state').length, t.to('c2', 'domino_match_state').length], [1, 1])
    eq(t.sent.filter((item) => item.message.type === 'domino_active_match').length, 0, 'the start sends no active-match notice (it would demand an extra click)')
    t.advance(60_000)
    eq(t.sent.filter((item) => item.message.type === 'domino_active_match').length, 0, 'and no timer sends one later')
  }
  // з) Спиране и изключване.
  {
    const t = build()
    t.open('c1', 'p1')
    t.state.matches.set('p1', 'm1')
    t.channel.reannounce('c1', true)
    eq(t.sent.length, 0, 'no notice while the server is shutting down')
    t.state.down = true
    t.channel.reannounce('c1')
    t.channel.shutdown()
    eq([t.channel.stats().retrying, t.timersLive()], [0, 0], 'shutdown cancels the chains')
    t.state.down = false
    t.channel.reannounce('c1')
    t.advance(60_000)
    eq(t.sent.length, 0, 'a stopped channel sends nothing')
  }
  // и) Реалното хранилище: нормален старт без известие; повторното известие по профил; без мач след края (обвързването пада само при трайно приключване).
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      const { matchId, c1, c2 } = startedPair(w)
      for (const connectionId of [c1, c2]) {
        ok(framesOn(w, connectionId, 'domino_match_state').length >= 1, 'the first state arrived with the start')
        eq(framesOn(w, connectionId, 'domino_active_match').length, 0, 'the normal start carried no active-match notice')
      }
      w.proc.channel.reannounce(c1)
      eq(framesOn(w, c1, 'domino_active_match').map((frame) => frame.matchId), [matchId], 'the renewed notice comes from the durable store')
      eq(framesOn(w, c1, 'domino_results').length + framesOn(w, c1, 'domino_cancellations').length, 0)
      w.proc.channel.reannounce(c1)
      eq(framesOn(w, c1, 'domino_active_match').length, 1, 'throttled')
      w.pump(DOMINO_REANNOUNCE_MIN_INTERVAL_MS + 100)
      w.proc.channel.reannounce(c1)
      eq(framesOn(w, c1, 'domino_active_match').length, 2, 'renewed after the interval')
      const c3 = w.openConnection(3)
      w.proc.channel.reannounce(c3)
      eq((w.proc.frames.get(c3) ?? []).length, 0, 'a profile without a match gets nothing')
      // Край на мача: обвързването пада (трайно) → повече известие няма.
      eq(act(w, 2, c2, matchId, { type: 'leave' })?.status, 'accepted')
      eq(w.proc.commitments.find(P(1)), { status: 'free' }, 'released at the durable end')
      w.pump(DOMINO_REANNOUNCE_MIN_INTERVAL_MS + 100)
      const before = framesOn(w, c1, 'domino_active_match').length
      w.proc.channel.reannounce(c1)
      eq(framesOn(w, c1, 'domino_active_match').length, before, 'no notice after the match has ended')
    } finally { w.dispose() }
  }
  // й) Свързване в кода: само двете заявки на лобито, след обработката им и със знака за спиране; нищо не се праща при старт.
  {
    const index = readFileSync(resolve(serverRoot, 'src/index.ts'), 'utf8')
    const lobbyAt = index.indexOf('if (DOMINO_LOBBY_MESSAGE_TYPES.has(message.type)) {')
    const handleAt = index.indexOf('dominoLobby.handle(connection.id, message as DominoLobbyClientMessage, isServerShuttingDown)', lobbyAt)
    const hook = "if (message.type === 'request_domino_rooms_list' || message.type === 'request_domino_games_list') dominoMatchChannel.reannounce(connection.id, isServerShuttingDown)"
    const hookAt = index.indexOf(hook, handleAt)
    ok(lobbyAt > 0 && handleAt > lobbyAt && hookAt > handleAt && hookAt - handleAt < 700, 'the renewal follows the lobby handling of the two list requests (after the list is answered)')
    eq(index.split('dominoMatchChannel.reannounce(').length - 1, 1, 'exactly one call site')
    const channelSource = readFileSync(resolve(serverRoot, 'src/games/domino/integration/dominoMatchChannel.ts'), 'utf8')
    const startAt = channelSource.indexOf('function onMatchStarted(matchId: string): void {')
    const startFn = channelSource.slice(startAt, channelSource.indexOf('/** Към живите връзки на участниците на мача', startAt))
    ok(startAt > 0 && !startFn.includes('domino_active_match') && !startFn.includes('announce'), 'the match start sends no active-match notice')
  }
})

// ── [15] ────────────────────────────────────────────────────────────────────

await check('[15] „Белот като еталон“ Етап 2: регистриране на връзките при старт — профил с връзка, отворена ПРЕДИ публичния достъп, получава първото състояние; проверките за достъп и сесия не се заобикалят', async () => {
  // а) Реалният сървърен код: двама профили без роля с връзки, отворени, докато режимът „Достъпно за всички“ е ИЗКЛЮЧЕН; режимът се включва; маса → старт.
  {
    const w = createStartWorld({ ledger: true })
    try {
      w.boot()
      w.ports.noRole.add(P(5)); w.ports.noRole.add(P(6))
      setDominoPublicAccessProvider(() => false)
      const c5 = w.openConnection(5)
      const c6 = w.openConnection(6)
      eq(w.proc.channel.stats().live, 0, 'без право на Домино връзката не е регистрирана при свързването')
      setDominoPublicAccessProvider(() => true) // собственикът включва режима без рестарт
      const room = w.create(5, { turnSeconds: 5, voiceEnabled: false })
      ok(room !== null, 'the lobby lets the profile create a table after the switch')
      w.join(6, room!)
      const matchId = w.activeMatchOf(5)
      ok(matchId !== null, 'the match started')
      for (const connectionId of [c5, c6]) {
        const frames = w.proc.frames.get(connectionId) ?? []
        const leftAt = frames.findIndex((frame) => frame.type === 'domino_room_left' && frame.reason === 'started' && frame.matchId === matchId)
        const stateAt = frames.findIndex((frame) => frame.type === 'domino_match_state' && frame.matchId === matchId)
        ok(leftAt >= 0 && stateAt > leftAt, `${connectionId}: the first state follows the table closing (${leftAt} < ${stateAt})`)
        eq(frames.filter((frame) => frame.type === 'domino_match_state' && frame.matchId === matchId).length, 1, `${connectionId}: exactly one first state (no double delivery)`)
        eq(frames.filter((frame) => frame.type === 'domino_active_match').length, 0, `${connectionId}: a normal start carries no active-match notice`)
      }
      eq(w.proc.channel.stats().startRegistered, 2, 'both connections were registered at the start')
      eq(w.proc.errors.map(String), [])
    } finally { setDominoPublicAccessProvider(() => false); w.dispose() }
  }
  // б) Проверките не се заобикалят (юнит, фалшив порт): жива връзка, същият профил, валидна сесия; без право → само със собствения активен мач; чужда жива връзка не се измества.
  {
    type Sent = { connectionId: string; message: Record<string, any> }
    function build(role: string) {
      const sent: Sent[] = []
      const conns = new Map<string, { profileId: string | null; status: string }>()
      const sessions = new Map<string, string | null>()
      const state = { ownMatch: null as string | null }
      const channel = createDominoMatchChannel({
        getConnection: (id) => conns.get(id) ?? null,
        getSession: (id) => { const profileId = sessions.get(id); return profileId === undefined || profileId === null ? null : { account: { role }, profile: { profileId } } },
        send: (connectionId, message) => { sent.push({ connectionId, message: message as unknown as Record<string, any> }) },
        module: {
          submitCommand: () => ({ status: 'accepted', revision: 1 }),
          getDelivery: (matchId: string, viewerId: string) => ({ matchId, revision: 1, prevRevision: 0, audience: 'participant', view: { phase: 'round-active', players: [{ playerId: viewerId, status: 'active', control: 'human' }] }, events: [] }),
          getMatchPlayers: () => ['p1', 'p2'],
          findActiveMatchOf: () => ({ status: 'ok', matchId: state.ownMatch }),
          findUnseenResults: () => ({ status: 'ok', value: [] }),
          findUnseenCancellations: () => ({ status: 'ok', value: [] }),
          markCancellationSeen: () => ({ status: 'done', value: 'marked' }),
          markResultSeen: () => ({ status: 'done', value: 'marked' }),
        } as never,
        nowMs: () => 0,
        isFeatureEnabled: () => true,
        onError: () => undefined,
      })
      const open = (id: string, profileId: string): void => { conns.set(id, { profileId, status: 'connected' }); sessions.set(id, profileId) }
      const states = (id: string): number => sent.filter((item) => item.connectionId === id && item.message.type === 'domino_match_state').length
      return { channel, conns, sessions, state, open, states }
    }
    setDominoPublicAccessProvider(() => false)
    // право има (роля в списъка): регистрира се дори без собствен мач в хранилището
    {
      const t = build('admin')
      t.open('c1', 'p1')
      t.channel.registerMatchConnections('m1', [{ profileId: 'p1', connectionId: 'c1' }])
      t.channel.onMatchStarted('m1')
      eq(t.states('c1'), 1, 'an entitled connection is registered')
    }
    // изместена/затворена връзка; чужд профил на връзката; невалидна сесия; липсваща връзка → нищо
    for (const [label, mutate] of [
      ['displaced connection', (t: ReturnType<typeof build>) => { t.conns.get('c1')!.status = 'displaced' }],
      ['connection now belongs to another profile', (t: ReturnType<typeof build>) => { t.conns.set('c1', { profileId: 'p9', status: 'connected' }); t.sessions.set('c1', 'p9') }],
      ['invalid session', (t: ReturnType<typeof build>) => { t.sessions.delete('c1') }],
      ['session of another profile', (t: ReturnType<typeof build>) => { t.sessions.set('c1', 'p9') }],
      ['unknown connection', (t: ReturnType<typeof build>) => { t.conns.delete('c1') }],
    ] as const) {
      const t = build('admin')
      t.state.ownMatch = 'm1' // дори хранилището да казва „това е негов мач“, връзката без валидна сесия/профил не се регистрира
      t.open('c1', 'p1')
      mutate(t)
      t.channel.registerMatchConnections('m1', [{ profileId: 'p1', connectionId: 'c1' }])
      t.channel.onMatchStarted('m1')
      eq(t.states('c1'), 0, `${label}: not registered — nothing is delivered`)
      eq(t.channel.stats().live, 0, `${label}: no live connection`)
    }
    {
      const t = build('admin')
      t.channel.registerMatchConnections('m1', [{ profileId: 'p1', connectionId: null }])
      eq(t.channel.stats().live, 0, 'a member without a connection is skipped')
    }
    // без право на Домино: само със собствения активен мач, който е ТОЗИ мач
    {
      const t = build('player')
      t.open('c1', 'p1')
      t.channel.registerMatchConnections('m1', [{ profileId: 'p1', connectionId: 'c1' }])
      eq(t.channel.stats().live, 0, 'no right and no own active match → not registered (the access check is not bypassed)')
      t.state.ownMatch = 'other'
      t.channel.registerMatchConnections('m1', [{ profileId: 'p1', connectionId: 'c1' }])
      eq(t.channel.stats().live, 0, 'an active match that is another one does not qualify')
      t.state.ownMatch = 'm1'
      t.channel.registerMatchConnections('m1', [{ profileId: 'p1', connectionId: 'c1' }])
      t.channel.onMatchStarted('m1')
      eq([t.channel.stats().live, t.states('c1')], [1, 1], 'the durable own active match of THIS match qualifies')
    }
    // друга жива връзка на профила не се измества
    {
      const t = build('admin')
      t.open('old', 'p1'); t.open('new', 'p1')
      t.channel.onConnectionOpened('old')
      t.channel.registerMatchConnections('m1', [{ profileId: 'p1', connectionId: 'new' }])
      t.channel.onMatchStarted('m1')
      eq([t.states('old'), t.states('new')], [1, 0], 'an existing live connection of the profile is not stolen')
    }
  }
  // в) Източникът в кода: регистрирането е само при затваряне на масата с причина „started“, преди първото състояние.
  {
    const index = readFileSync(resolve(serverRoot, 'src/index.ts'), 'utf8')
    const hookAt = index.indexOf("if (reason === 'started' && room.startMatchId !== null) {")
    ok(hookAt > 0 && index.indexOf('dominoMatchChannel.registerMatchConnections(room.startMatchId,', hookAt) > hookAt, 'the lobby closing with reason started registers the member connections')
    const orchestrator = readFileSync(resolve(serverRoot, 'src/games/domino/integration/dominoMatchOrchestrator.ts'), 'utf8')
    const started = orchestrator.slice(orchestrator.indexOf('function resolveStarted('), orchestrator.indexOf('/** Задържан старт, доказано незаписан'))
    ok(started.indexOf('deps.rooms.finalizeStart(') > 0 && started.indexOf('deps.rooms.finalizeStart(') < started.indexOf('deps.onMatchStarted?.('), 'the table is closed (registration) BEFORE the first state is delivered')
  }
})

console.log(`\n${passedChecks} passed, ${failedChecks} failed, ${assertions} assertions, ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)
void [E_BUSY, E_IOERR_FSYNC, COMMIT, count, snapshots, makeRng, readFileSync, serverRoot, C, otherOf, SNAPSHOT_SELECT]
if (failedChecks > 0) process.exit(1)

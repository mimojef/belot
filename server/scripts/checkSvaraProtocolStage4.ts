/**
 * checkSvaraProtocolStage4.ts — Етап 4 (протокол, грешки, диагностика): раздели 5, 12 и „Диагностика“ на
 * docs/svara-bot-takeover-architecture.md. Реално лоби (мачове по новите правила, тестов флаг, изолирано), реален
 * runtime и lifecycle с управляем часовник; последният сценарий — рестарт върху реална SQLite база.
 *
 *  [1] старите правила: нито едно ново име в snapshot-а (протоколът е непроменен)
 *  [2] новите правила: seats[].botControlled, you.botControlled, exitForfeitsReward, commandContext, pause = null
 *  [3] заместване от бот: публично за всички, кодът player_bot_controlled, „Върни се“
 *  [4] закъсняла команда: контекстът от snapshot-а, без него → stale_action; разбор на съобщението
 *  [5] пауза след напускане: разпределенията в snapshot-а, кодът match_paused, край на паузата
 *  [6] двама: напускане → победа на другия, result.leftPlayerId; зрителят вижда публичните полета
 *  [7] защита от изтичане: вътрешните имена и суровото състояние остават забранени
 *  [8] диагностика: [svara-exit] веднъж на напускане, [svara-bots] веднъж при край, без повторение след рестарт
 *
 * Пускане: npx tsx scripts/checkSvaraProtocolStage4.ts
 */

import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import { describeSvaraLifecycle } from '../src/games/svara/engine/svaraMatch.js'
import { createSvaraMatchRuntime, type SvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import type { SvaraAccessSession } from '../src/games/svara/svaraAccess.js'
import { parseSvaraLobbyMessage } from '../src/games/svara/protocol/svaraLobbyProtocol.js'
import { SVARA_SNAPSHOT_FORBIDDEN_KEYS, findSvaraForbiddenKey } from '../src/games/svara/protocol/svaraSnapshotProtocol.js'
import { formatSvaraBotSummaryLine, formatSvaraExitLine, summarizeSvaraBotActivity } from '../src/games/svara/svaraTakeoverDiagnostics.js'

process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'
let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 900)}`}`) }
}
async function scenario(label: string, run: () => void | Promise<void>): Promise<void> {
  console.log(`\n${label}`)
  try { await run() } catch (error) { check(`${label}: сценарият приключи без изключение`, false, String((error as Error)?.stack ?? error)) }
}

class Clock implements SvaraClock {
  constructor(public time = 1_800_000_000_000) {}
  jobs: Array<{ at: number; active: boolean; callback: () => void }> = []
  now = () => this.time
  schedule = (callback: () => void, delay: number) => { const job = { at: this.time + delay, active: true, callback }; this.jobs.push(job); return () => { job.active = false } }
  defer = (callback: () => void) => this.schedule(callback, 0)
  advance(ms: number) {
    const end = this.time + ms
    for (let count = 0; count < 50_000; count++) {
      const job = this.jobs.filter((j) => j.active && j.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!job) break
      this.time = Math.max(this.time, job.at); job.active = false; job.callback()
    }
    this.time = end
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Frame = any

type Rig = ReturnType<typeof buildRig>
function buildRig(options: { newRules: boolean; persistence?: Awaited<ReturnType<typeof createSvaraMatchSnapshotStore>>; clock?: Clock; runtimeless?: boolean }) {
  const clock = options.clock ?? new Clock()
  const runtime: SvaraMatchRuntime | undefined = options.runtimeless ? undefined
    : createSvaraMatchRuntime({ now: clock.now, ...(options.persistence ? { persistence: options.persistence } : {}), ...(options.newRules ? { botRulesForTests: {} } : {}) })
  const errors: unknown[] = []
  const lines: string[] = []
  const lobby = createSvaraLobby({
    ...(runtime && !options.persistence ? { runtime } : {}), ...(options.persistence && options.runtimeless ? { persistence: options.persistence } : {}),
    ...(runtime && options.persistence ? { runtime } : {}),
    clock, hasOtherGameCommitment: () => false, onError: (e: unknown) => { errors.push(e) },
    writeCommandDiagnostics: () => {}, writeTakeoverDiagnostics: (line: string) => { lines.push(line) },
  } as never)
  const frames = new Map<string, Frame[]>()
  const attach = (id: string) => {
    const session = { account: { role: 'admin' }, profile: { profileId: id } } as SvaraAccessSession
    frames.set(id, [])
    lobby.attachConnection(id, { profileId: id, getSession: () => session, send: (frame: unknown) => frames.get(id)!.push(typeof frame === 'string' ? JSON.parse(frame) : frame) } as never)
  }
  const send = (id: string, message: Record<string, unknown>) => lobby.handle(id, { requestId: randomUUID(), ...message } as never)
  const last = (id: string, type: string): Frame | undefined => frames.get(id)!.filter((f) => f.type === type).pop()
  const snapshot = (id: string): Frame => last(id, 'svara_match_snapshot')
  const errorsOf = (id: string) => frames.get(id)!.filter((f) => f.type === 'svara_command_error').map((f) => f.code)
  return { clock, runtime: runtime!, lobby, frames, attach, send, last, snapshot, errorsOf, errors, lines }
}

/** Маса с капацитет `ids.length`, в която всички са седнали и мачът (auto) е започнал. */
function startTable(rig: Rig, ids: string[]): string {
  for (const id of ids) rig.attach(id)
  rig.send(ids[0]!, { type: 'create_svara_table', capacity: ids.length, entryFee: 5000, entryPercent: 1, startMode: 'auto' })
  const matchId = rig.last(ids[0]!, 'svara_table_updated').table.matchId as string
  for (const id of ids.slice(1)) rig.send(id, { type: 'join_svara_table', matchId })
  return matchId
}
const command = (rig: Rig, id: string, matchId: string, body: Record<string, unknown>, expectedRevision?: number, context?: unknown) =>
  rig.send(id, { type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: expectedRevision ?? rig.runtime.getMatchRevision(matchId), ...(context ? { context } : {}), command: body })
/** Игрови ключове по дълбочина (за проверка на имена). */
function keysDeep(value: unknown, into = new Set<string>()): Set<string> {
  if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { into.add(k); keysDeep(v, into) }
  return into
}
const NEW_NAMES = ['botControlled', 'exitForfeitsReward', 'commandContext', 'pause', 'leftPlayerId', 'distributions']

const IDS3 = ['p1', 'p2', 'p3']

await scenario('1. Старите правила: протоколът е непроменен (нито едно ново име)', () => {
  const rig = buildRig({ newRules: false })
  const matchId = startTable(rig, IDS3)
  check('мачът е започнал по старите правила', rig.runtime.exportInternalStateForServer(matchId).rulesVersion === undefined && rig.snapshot('p1')?.phase === 'in-progress')
  const names = keysDeep(rig.snapshot('p1'))
  check('snapshot без нови имена', NEW_NAMES.every((name) => !names.has(name)), NEW_NAMES.filter((name) => names.has(name)))
  const spectator = keysDeep(rig.runtime.getSpectatorSnapshot(matchId))
  check('зрителският snapshot също без нови имена', NEW_NAMES.every((name) => !spectator.has(name)))
  rig.lobby.shutdown()
})

await scenario('2. Новите правила: публичните и личните полета в snapshot-а', () => {
  const rig = buildRig({ newRules: true })
  const matchId = startTable(rig, IDS3)
  const state = rig.runtime.exportInternalStateForServer(matchId)
  check('мачът е по новите правила', state.rulesVersion === 2)
  for (const id of IDS3) {
    const s = rig.snapshot(id)
    check(`[${id}] seats[].botControlled е булево и false за всички; you.botControlled false`, s.seats.every((seat: Frame) => seat.botControlled === false) && s.you.botControlled === false, s.seats.map((x: Frame) => x.botControlled))
    check(`[${id}] exitForfeitsReward е булево; pause = null`, typeof s.you.exitForfeitsReward === 'boolean' && s.pause === null)
  }
  const view = describeSvaraLifecycle(state)
  check('commandContext = идентичността на текущата възможност (рунд и поредна възможност)', JSON.stringify(rig.snapshot('p1').you.commandContext) === JSON.stringify({ roundId: view.roundId, actionVersion: view.actionVersion }) && view.roundId !== null, rig.snapshot('p1').you.commandContext)
  const names = keysDeep(rig.snapshot('p1'))
  check('вътрешните имена не излизат (botSeed, botStrategy, botTurn, departures, decidedWinner)', ['botSeed', 'botStrategy', 'botTurn', 'departures', 'decidedWinner'].every((k) => !names.has(k)))
  check('няма грешки в лобито', rig.errors.length === 0, rig.errors.map(String))
  rig.lobby.shutdown()
})

await scenario('3. Заместване от бот: публично за всички; player_bot_controlled; „Върни се“', () => {
  const rig = buildRig({ newRules: true })
  const matchId = startTable(rig, IDS3)
  rig.clock.advance(25_000) // първият на ход не действа → поема ботът
  const controlled = rig.runtime.exportInternalStateForServer(matchId).botControlled!
  check('един играч е заместен', controlled.length === 1, controlled)
  const botId = controlled[0]!
  const other = IDS3.find((id) => id !== botId)!
  const own = rig.snapshot(botId), seen = rig.snapshot(other)
  check('заместеният: you.botControlled и seats[] true', own.you.botControlled === true && own.seats.find((s: Frame) => s.playerId === botId).botControlled === true)
  check('останалите виждат публично кой е заместен; собствените им флагове са false', seen.seats.find((s: Frame) => s.playerId === botId).botControlled === true && seen.you.botControlled === false && seen.seats.filter((s: Frame) => s.botControlled).length === 1)
  command(rig, botId, matchId, { type: 'look' })
  check('игрова команда на заместения → player_bot_controlled', rig.errorsOf(botId).includes('player_bot_controlled'), rig.errorsOf(botId))
  const text = rig.frames.get(botId)!.find((f) => f.code === 'player_bot_controlled')?.message
  check('има съобщение за потребителя на български', typeof text === 'string' && text.length > 5)
  command(rig, botId, matchId, { type: 'request-return' })
  check('„Върни се“ (request-return) връща играча веднага', rig.snapshot(botId).you.botControlled === false && rig.snapshot(other).seats.every((s: Frame) => s.botControlled === false))
  check('няма грешки в лобито', rig.errors.length === 0, rig.errors.map(String))
  rig.lobby.shutdown()
})

await scenario('4. Закъсняла команда: контекстът от snapshot-а; разбор на съобщението', () => {
  const m = (extra: Record<string, unknown>) => parseSvaraLobbyMessage({ type: 'submit_svara_command', matchId: 'm', commandId: 'c', expectedRevision: 3, command: { type: 'look' }, ...extra })
  const ok = m({ context: { roundId: 'deal-1', actionVersion: 2 } }) as { context?: unknown } | null
  check('валиден контекст се копира по белия списък', JSON.stringify(ok?.context) === JSON.stringify({ roundId: 'deal-1', actionVersion: 2 }))
  check('без контекст — съобщението е като досега (без поле)', !!m({}) && !('context' in (m({}) as object)))
  check('невалиден контекст → отказ на съобщението', m({ context: { roundId: 'deal-1' } }) === null && m({ context: { roundId: '', actionVersion: 1 } }) === null && m({ context: { roundId: 'x', actionVersion: -1 } }) === null && m({ context: { roundId: 'x', actionVersion: 1.5 } }) === null && m({ context: 'x' }) === null && m({ context: [] }) === null)
  check('допълнителни полета в контекста не се копират', (() => { const r = m({ context: { roundId: 'a', actionVersion: 1, extra: 1 } }) as { context?: object } | null; return !!r && Object.keys(r.context!).sort().join() === 'actionVersion,roundId' })())

  const rig = buildRig({ newRules: true })
  const matchId = startTable(rig, IDS3)
  rig.clock.advance(8_000) // край на раздаването (до тогава няма играч на ход)
  const actor = rig.snapshot('p1').toActId as string
  const other = IDS3.find((id) => id !== actor)!
  const ctx = rig.snapshot(actor).you.commandContext
  const R0 = rig.runtime.getMatchRevision(matchId)
  command(rig, other, matchId, { type: 'request-return' }) // променя ревизията, без да променя възможността на действащия
  const R1 = rig.runtime.getMatchRevision(matchId)
  check('ревизията се е променила, възможността на действащия — не', R1 > R0 && (rig.snapshot(actor).toActId as string) === actor)
  const options = rig.snapshot(actor).you.betting
  const action = options.call ? { kind: 'call' } : options.noBet ? { kind: 'no-bet' } : { kind: 'fold' }
  command(rig, actor, matchId, { type: 'act', action }, R0)
  check('стара ревизия без контекст → stale_action; състоянието не е променено', rig.errorsOf(actor).includes('stale_action') && rig.runtime.getMatchRevision(matchId) === R1, rig.errorsOf(actor))
  const before = rig.runtime.getMatchRevision(matchId)
  command(rig, actor, matchId, { type: 'act', action }, R0, { roundId: ctx.roundId, actionVersion: ctx.actionVersion + 5 })
  check('контекст с друга възможност → stale_action; състоянието не е променено', rig.errorsOf(actor).filter((c) => c === 'stale_action').length === 2 && rig.runtime.getMatchRevision(matchId) === before)
  command(rig, actor, matchId, { type: 'act', action }, R0, ctx)
  const result = rig.last(actor, 'svara_command_result')
  check('стара ревизия + верният контекст от snapshot-а → приета', result?.status === 'applied' && rig.runtime.getMatchRevision(matchId) > before, { result, errors: rig.errorsOf(actor) })
  check('няма грешки в лобито', rig.errors.length === 0, rig.errors.map(String))
  rig.lobby.shutdown()
})

await scenario('5. Пауза след напускане: разпределенията, match_paused, край на паузата, един ред [svara-exit]', () => {
  const rig = buildRig({ newRules: true })
  const matchId = startTable(rig, IDS3)
  rig.clock.advance(8_000) // край на раздаването (до тогава няма играч на ход)
  const actor = rig.snapshot('p1').toActId as string
  const leaver = IDS3.find((id) => id !== actor)!
  const stayer = IDS3.find((id) => id !== actor && id !== leaver)!
  command(rig, leaver, matchId, { type: 'exit' })
  const state = rig.runtime.exportInternalStateForServer(matchId)
  const departure = state.departures!.at(-1)!
  const s = rig.snapshot(actor)
  check('snapshot-ът носи паузата с публичните суми на напускането', !!s.pause && s.pause.distributions.length === 1 && s.pause.distributions[0].leaverId === leaver
    && s.pause.distributions[0].free === departure.free && JSON.stringify(s.pause.distributions[0].transfers) === JSON.stringify(departure.transfers)
    && s.pause.distributions[0].remainder === departure.remainder && s.pause.distributions[0].remainderTo === departure.remainderTo, s.pause)
  check('паузата е еднаква за всички останали; вътрешното име departures не излиза', JSON.stringify(rig.snapshot(stayer).pause) === JSON.stringify(s.pause) && !keysDeep(s).has('departures') && !keysDeep(s).has('departureIndexes'))
  check('сумите (вкл. остатъка при получателя му) са точно свободните чипове на напусналия', departure.free > 0 && departure.transfers.reduce((n, t) => n + t.amount, 0) === departure.free, departure)
  command(rig, actor, matchId, { type: 'look' })
  check('игрова команда по време на паузата → match_paused', rig.errorsOf(actor).includes('match_paused'), rig.errorsOf(actor))
  check('[svara-exit]: точно един ред с верните данни', rig.lines.filter((l) => l.startsWith('[svara-exit]')).length === 1 && rig.lines[0] === formatSvaraExitLine(matchId, departure) && rig.lines[0]!.includes(`leaver=${leaver}`), rig.lines)
  rig.clock.advance(2_500)
  check('след паузата pause = null и играта продължава', rig.snapshot(actor).pause === null && rig.runtime.exportInternalStateForServer(matchId).pause === null)
  command(rig, actor, matchId, { type: 'look' })
  check('след паузата командата вече не е отказана с match_paused', rig.errorsOf(actor).filter((c) => c === 'match_paused').length === 1)
  check('повторни публикации не дублират реда', rig.lines.filter((l) => l.startsWith('[svara-exit]')).length === 1)
  check('няма грешки в лобито', rig.errors.length === 0, rig.errors.map(String))
  rig.lobby.shutdown()
})

await scenario('6. Двама: напускането дава победа на другия; result.leftPlayerId; зрителят вижда публичното', () => {
  const rig = buildRig({ newRules: true })
  const matchId = startTable(rig, ['q1', 'q2'])
  const spectatorBefore = rig.runtime.getSpectatorSnapshot(matchId)
  check('зрителският snapshot носи seats[].botControlled и pause, без you', spectatorBefore.seats.every((x) => (x as { botControlled?: boolean }).botControlled === false) && 'pause' in spectatorBefore && !('you' in spectatorBefore))
  command(rig, 'q2', matchId, { type: 'exit' })
  const s = rig.snapshot('q1')
  check('мачът е приключил с победа на оставащия', s.phase === 'finished' && s.result.finished === true && s.result.winnerId === 'q1' && s.result.reason === 'opponent-left', s.result)
  check('result.leftPlayerId = напусналият', s.result.leftPlayerId === 'q2', s.result)
  const spectator = rig.runtime.getSpectatorSnapshot(matchId)
  check('зрителят вижда същия резултат с напусналия', spectator.result.leftPlayerId === 'q2')
  check('[svara-exit] за напусналия и един [svara-bots] при края', rig.lines.filter((l) => l.startsWith('[svara-exit]')).length === 1 && rig.lines.filter((l) => l.startsWith('[svara-bots]')).length === 1, rig.lines)
  check('няма грешки в лобито', rig.errors.length === 0, rig.errors.map(String))
  rig.lobby.shutdown()
})

await scenario('7. Защита от изтичане: вътрешните имена остават забранени; botControlled е публично само като булево', () => {
  check('списъкът със забранени ключове е непроменен (botControlled остава в него)', ['botSeed', 'botStrategy', 'botControlled', 'botTurn', 'departures', 'decidedWinner'].every((k) => SVARA_SNAPSHOT_FORBIDDEN_KEYS.includes(k)))
  check('булев botControlled (публичният вид) се допуска', findSvaraForbiddenKey({ seats: [{ botControlled: true }], you: { botControlled: false } }, 'x') === null)
  check('списък botControlled (вътрешният вид на състоянието) се отказва', findSvaraForbiddenKey({ x: { botControlled: ['a'] } }, 'x') === 'x.x.botControlled')
  check('departures, decidedWinner, botTurn, botSeed — отказват се навсякъде', ['departures', 'decidedWinner', 'botTurn', 'botSeed', 'botStrategy'].every((k) => findSvaraForbiddenKey({ a: { b: { [k]: 1 } } }, 'x') === `x.a.b.${k}`))
  check('botControlled с друга не-булева стойност (null/низ/обект) се отказва', [null, 'a', {}, 1].every((v) => findSvaraForbiddenKey({ botControlled: v }, 'x') === 'x.botControlled'))
  const rig = buildRig({ newRules: true })
  const matchId = startTable(rig, IDS3)
  rig.clock.advance(25_000)
  const out = JSON.stringify(rig.frames.get('p1')) + JSON.stringify(rig.frames.get('p2')) + JSON.stringify(rig.frames.get('p3'))
  check('в нито едно съобщение към клиентите няма вътрешно име', ['botSeed', 'botStrategy', 'botTurn', 'departures', 'decidedWinner', 'departureIndexes'].every((k) => !out.includes(`"${k}"`)))
  void matchId
  rig.lobby.shutdown()
})

await scenario('8. Диагностика: обобщен ред за ботовете; без повторение след рестарт', async () => {
  // Чисти функции върху известно състояние.
  const rig = buildRig({ newRules: true })
  const matchId = startTable(rig, IDS3)
  rig.clock.advance(60_000) // ботове действат
  const state = rig.runtime.exportInternalStateForServer(matchId)
  const summary = summarizeSvaraBotActivity(state)!
  const sum = Object.values(summary.byDecision).reduce((a, b) => a + b, 0)
  check('обобщението брои действията на ботовете (сумата по видове = общо) и ги привързва към играчи', summary.actions > 0 && sum === summary.actions && summary.botPlayers.length >= 1, summary)
  const line = formatSvaraBotSummaryLine(matchId, state)!
  check('форматът на реда за ботовете', line.startsWith(`[svara-bots] match=${matchId} strategy=`) && line.includes(`botActions=${summary.actions}`) && line.includes('winnerByBot=false'), line)
  check('стар мач — без обобщение', summarizeSvaraBotActivity({ ...state, rulesVersion: undefined } as never) === null && formatSvaraBotSummaryLine(matchId, { ...state, rulesVersion: undefined } as never) === null)
  rig.lobby.shutdown()

  // Рестарт върху реална база: напускането, записано преди рестарта, не се повтаря.
  const dir = mkdtempSync(join(tmpdir(), 'svara-stage4-proto-'))
  const dbPath = join(dir, 'svara.sqlite')
  try {
    await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
    const store1 = await createSvaraMatchSnapshotStore(dbPath)
    const first = buildRig({ newRules: true, persistence: store1 })
    const id = startTable(first, IDS3)
    first.clock.advance(8_000)
    const actor = first.snapshot('p1').toActId as string
    const leaver = IDS3.find((p) => p !== actor)!
    command(first, leaver, id, { type: 'exit' })
    check('преди рестарта: един ред [svara-exit]', first.lines.filter((l) => l.startsWith('[svara-exit]')).length === 1, first.lines)
    first.lobby.shutdown(); store1.close()

    const store2 = await createSvaraMatchSnapshotStore(dbPath)
    const second = buildRig({ newRules: true, persistence: store2, runtimeless: true, clock: new Clock(first.clock.time) })
    check('рестартът възстановява лобито', second.lobby.initializeRecovery() === 'ready', second.errors.map(String))
    second.clock.advance(5_000) // изтича паузата (системен преход → публикуване)
    const afterRestart = store2.load(id)!.state
    check('след рестарта паузата е приключила (системен преход → публикуване), а нов ред за същото напускане няма', afterRestart.pause === null && afterRestart.departures?.length === 1 && second.lines.filter((l) => l.startsWith('[svara-exit]')).length === 0, second.lines)
    second.lobby.shutdown(); store2.close()
  } finally { try { rmSync(dir, { recursive: true, force: true }) } catch { /* временна папка */ } }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

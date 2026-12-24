/**
 * checkSvaraBotLifecycleStage3B.ts — Етап 3Б: lifecycle, таймери и атомарност на заместващия бот (раздел 18.8 на
 * docs/svara-bot-takeover-architecture.md). Само мачове по новите правила (rulesVersion 2) в изолирани тестове; старите
 * правила се пазят от златната проба (`check:svara-golden-runs-stage3a`) и от сценарий 14 тук.
 *
 * Покрива: обслужване на bot-action и exit-pause, изрично разпознаване на срокове, подредба на изтеклите срокове,
 * замразяване при пауза, стабилна идентичност на системните команди (С1–С9), защита от остарели callback-и (А1–А5),
 * разделеното пространство на идентификаторите (Б1–Б4), атомарност на човешкия/бот контрол, закъснели човешки команди,
 * надеждност на записите и рестартите.
 *
 * Пускане: npx tsx scripts/checkSvaraBotLifecycleStage3B.ts   (SVARA_STAGE3B_FUZZ=<брой мачове>, по подразбиране 40)
 */

import { createSvaraLifecycle } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { svaraProgressCommandId, svaraTimerCommandId } from '../src/games/svara/runtime/svaraSystemCommandIds.js'
import type { SvaraDeadline } from '../src/games/svara/runtime/svaraDeadlines.js'
import { Harness } from './lib/svaraLifecycleHarness.js'
import { chooseMinimalSvaraBotDecision } from '../src/games/svara/runtime/svaraBotMinimalDecision.js'
import { applySvaraMatchCommand } from '../src/games/svara/engine/svaraMatch.js'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { SvaraPersistenceError } from '../src/games/svara/runtime/svaraPersistence.js'
import { assertSvaraMatchInvariants, type SvaraBotDecision } from '../src/games/svara/engine/svaraMatch.js'
import type { SvaraBotChoices } from '../src/games/svara/runtime/svaraBotMinimalDecision.js'
import { mulberry32 } from './lib/svaraLifecycleHarness.js'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { SvaraLifecycleError, createSvaraRealClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { SvaraMatchError } from '../src/games/svara/engine/svaraMatch.js'
import type { SvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import type { SvaraStoredMatch } from '../src/games/svara/runtime/svaraPersistence.js'
import { parseSvaraLobbyMessage } from '../src/games/svara/protocol/svaraLobbyProtocol.js'
import { chipTotal } from './lib/svaraBotSimDriver.js'
import { svaraAffordableBetTotals, svaraBetSizeLadder } from '../src/games/svara/engine/svaraBetSizes.js'
import { FakeClock } from './lib/svaraLifecycleHarness.js'

let passed = 0
let failed = 0
export function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 900)}`}`) }
}
async function scenario(label: string, run: () => void | Promise<void>): Promise<void> {
  console.log(`\n${label}`)
  try { await run() } catch (error) { check(`${label}: сценарият приключи без изключение`, false, String((error as Error)?.stack ?? error)) }
}
const IDS3 = ['p1', 'p2', 'p3']
const STABLE_ID = /^s2:m1:[a-z-]+:\d+:[0-9a-f]{12}$|^s2:m1:progress:\d+:[a-z-]+$/
const botCalls = (h: Harness) => h.systemCalls.filter((c) => c.type === 'bot-act' && c.outcome !== 'error')

await scenario('1. bot-action се обслужва: поемане → поглеждане → действие като ОТДЕЛНИ операции с отделни интервали 1–2 s', async () => {
  const h = await Harness.open({ seed: 5 })
  try {
    h.startMatch(IDS3)
    h.advanceToFirstTurn()
    const actor = h.actor()!
    const turn = h.deadline('turn')!
    h.advanceTo(turn.deadlineAt)
    const afterTimeout = h.state()
    check('при изтичане на хода ботът поема без фолд; планиран е ходът му', afterTimeout.botControlled!.includes(actor) && afterTimeout.botTurn?.playerId === actor)
    const first = h.deadline('bot-action')!
    const takeoverAt = h.now()
    check('срок bot-action е 1000–2000 ms след поемането и няма срок „turn“ за този ход', first.deadlineAt - takeoverAt >= 1000 && first.deadlineAt - takeoverAt <= 2000 && !h.deadline('turn'), { d: first.deadlineAt - takeoverAt })
    const pendingTiming = (h.lifecycle.timing(h.matchId) as { deadlines: Array<{ kind: string }> }).deadlines.map((d) => d.kind)
    check('„timing“ към клиента не показва bot-action, докато той е планиран (има записан срок)', !!h.deadline('bot-action') && !pendingTiming.includes('bot-action'), pendingTiming)
    h.advanceTo(first.deadlineAt)
    const afterLook = h.state()
    check('първа операция: само поглеждане (botMoves=1, ходът не е приключил)', botCalls(h).length === 1 && afterLook.botTurn?.botMoves === 1 && h.actor() === actor, { calls: botCalls(h).length, moves: afterLook.botTurn?.botMoves })
    const second = h.deadline('bot-action')!
    check('следващото действие има СВОЙ срок 1–2 s след поглеждането (нов срок, не същият)', second.generation !== first.generation && second.deadlineAt - first.deadlineAt >= 1000 && second.deadlineAt - first.deadlineAt <= 2000, { gap: second.deadlineAt - first.deadlineAt })
    h.advanceTo(second.deadlineAt)
    check('втора операция: действие — ходът минава нататък', botCalls(h).length === 2 && h.actor() !== actor)
    const ids = botCalls(h).map((c) => c.id)
    check('двете команди имат различни стабилни идентификатори', new Set(ids).size === 2 && ids.every((id) => STABLE_ID.test(id)), ids)
    check('нито една грешка в lifecycle-а; нито една неуспешна системна команда', h.errors.length === 0 && h.systemCalls.every((c) => c.outcome !== 'error'), h.errors.map(String))
    check('„timing“ към клиента не показва bot-action', (h.lifecycle.timing(h.matchId) as { deadlines: Array<{ kind: string }> }).deadlines.every((d) => d.kind !== 'bot-action'))
  } finally { h.close() }
})

/** Каноничен JSON (подредени ключове): записаният отпечатък на командата подрежда ключовете. */
const canon = (value: unknown): string => JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v))
const chipsConserved = (h: Harness) => { const s = h.state(); return chipTotal(s) === s.totalChips }
/** Човешки ход с позволено действие; ако се изисква поглеждане — първо поглежда. */
function humanMove(h: Harness, playerId: string): void {
  let result = h.user(playerId, { type: 'act', action: h.allowedAction(playerId) ?? { kind: 'fold' } })
  if (!result.ok) { h.user(playerId, { type: 'look' }); result = h.user(playerId, { type: 'act', action: h.allowedAction(playerId) ?? { kind: 'fold' } }) }
}

await scenario('2. „Върни се“ не нулира срока; при повторно изтичане ботът отново поема; човекът може да действа преди това', async () => {
  const h = await Harness.open({ seed: 5 })
  try {
    h.startMatch(IDS3); h.advanceToFirstTurn()
    const A = h.actor()!
    h.advanceTo(h.deadline('turn')!.deadlineAt)
    const planned = h.deadline('bot-action')!
    h.advance(300)
    const r = h.user(A, { type: 'request-return' }, { revision: h.runtime.getMatchRevision(h.matchId) - 1 })
    const after = h.deadline('bot-action')!
    check('„Върни се“ със СТАРА ревизия се приема (Р6а)', r.ok, r)
    check('връщането не мести срока: същото поколение и същият момент', after.generation === planned.generation && after.deadlineAt === planned.deadlineAt)
    check('играчът е върнат, ходът му остава планиран (resumed), без ново време', !h.state().botControlled!.includes(A) && h.state().botTurn?.playerId === A && !h.deadline('turn'))
    const before = botCalls(h).length
    h.advanceTo(planned.deadlineAt)
    check('не е действал навреме → ботът довършва само този ход, без да поема управлението отново', botCalls(h).length === before + 1 && !h.state().botControlled!.includes(A))
    check('чиповете са запазени; няма грешки', chipsConserved(h) && h.errors.length === 0, h.errors.map(String))
  } finally { h.close() }
  const g = await Harness.open({ seed: 5 })
  try {
    g.startMatch(IDS3); g.advanceToFirstTurn()
    const A = g.actor()!
    g.advanceTo(g.deadline('turn')!.deadlineAt)
    const planned = g.deadline('bot-action')!
    g.advance(200)
    g.user(A, { type: 'request-return' })
    humanMove(g, A)
    check('върнатият човек действа в оставащото време: планираният ход на бота отпада', g.state().botTurn === null && !g.deadline('bot-action') && g.actor() !== A)
    const calls = botCalls(g).length
    g.advanceTo(planned.deadlineAt + 100)
    check('след стария срок ботът не действа повторно за вече приключената възможност', botCalls(g).length === calls && chipsConserved(g))
  } finally { g.close() }
})

await scenario('3. Атомарност човек/бот: изтеклият срок печели; една приета команда за възможност; без двойно плащане', async () => {
  const h = await Harness.open({ seed: 7 })
  try {
    h.startMatch(IDS3); h.advanceToFirstTurn()
    const A = h.actor()!
    h.advanceTo(h.deadline('turn')!.deadlineAt)
    const d = h.deadline('bot-action')!
    ;(h.clock as FakeClock).time = d.deadlineAt // срокът е изтекъл, но таймерът още не е сработил
    const stackBefore = h.state().stacks[A]
    const res = h.user(A, { type: 'act', action: { kind: 'fold' } })
    check('човешка команда в мига на изтичане: lifecycle-ът първо изпълнява срока, командата получава „заместен“', !res.ok && res.code === 'player-bot-controlled', res)
    check('точно една операция на бота за възможността (поглеждане); без залог от човека', botCalls(h).length === 1 && h.state().stacks[A] === stackBefore && h.state().botTurn?.botMoves === 1)
  } finally { h.close() }
  const g = await Harness.open({ seed: 7 })
  try {
    g.startMatch(IDS3); g.advanceToFirstTurn()
    const A = g.actor()!
    g.user(A, { type: 'look' })
    const option = g.runtime.getPlayerView(g.matchId, { playerId: A }).options!
    const action = option.call !== null ? { kind: 'call' } : option.noBet ? { kind: 'no-bet' } : { kind: 'fold' }
    const stack = g.state().stacks[A]!
    const one = g.user(A, { type: 'act', action }, { id: 'pay-1' })
    const stackAfter = g.state().stacks[A]!
    const dup = g.user(A, { type: 'act', action }, { id: 'pay-1' })
    const again = g.user(A, { type: 'act', action }, { id: 'pay-2' })
    check('приета е една команда; повторение със същото id е „дубликат“; нова със същото действие е отказана', one.ok && one.status === 'applied' && dup.ok && dup.status === 'duplicate' && !again.ok, { one, dup, again })
    check('залогът е платен само веднъж; чиповете са запазени', g.state().stacks[A] === stackAfter && stackAfter <= stack && chipsConserved(g))
  } finally { g.close() }
})

await scenario('4. Закъсняла човешка команда (решение 6): приема се само при всички условия; ревизията не се заобикаля глобално', async () => {
  const h = await Harness.open({ seed: 9 })
  try {
    h.startMatch(IDS3); h.advanceToFirstTurn()
    const A = h.actor()!
    const B = IDS3.find((id) => id !== A)!
    const R0 = h.runtime.getMatchRevision(h.matchId)
    h.user(B, { type: 'request-return' }) // променя ревизията, без да променя възможността на A
    const R1 = h.runtime.getMatchRevision(h.matchId)
    const ctx = h.lateContext()
    const act = { type: 'act', action: h.allowedAction(A) ?? { kind: 'fold' } }
    check('ревизията се е променила, възможността на A — не', R1 > R0 && h.actor() === A)
    const code = (r: ReturnType<Harness['user']>) => (r.ok ? 'ok:' + r.status : r.code)
    check('без контекст → stale-action', code(h.user(A, act, { revision: R0 })) === 'stale-action')
    check('друг рунд → stale-action', code(h.user(A, act, { revision: R0, context: { ...ctx, roundId: 'deal-999' } })) === 'stale-action')
    check('друга възможност (actionVersion) → stale-action', code(h.user(A, act, { revision: R0, context: { ...ctx, actionVersion: ctx.actionVersion + 1 } })) === 'stale-action')
    check('бъдеща ревизия → stale-action', code(h.user(A, act, { revision: R1 + 3, context: ctx })) === 'stale-action')
    check('чужд играч, който не е на ход → stale-action', code(h.user(B, act, { revision: R0, context: ctx })) === 'stale-action')
    check('команда извън позволените за закъснение („exit“) → stale-action', code(h.user(A, { type: 'exit' }, { revision: R0, context: ctx })) === 'stale-action')
    // Изтекъл срок: без sync, часовникът е минал срока.
    const turn = h.deadline('turn')!
    const clock = h.clock as FakeClock
    const saved = clock.time
    clock.time = turn.deadlineAt + 1
    let expired = ''
    try { h.runtime.executeParticipantCommand(h.matchId, { playerId: A }, 'late-expired', act, R0, undefined, ctx) } catch (error) { expired = (error as { code?: string }).code ?? String(error) }
    clock.time = saved
    check('изтекъл срок → stale-action', expired === 'stale-action', expired)
    const stack = h.state().stacks[A]!
    const accepted = h.user(A, act, { revision: R0, context: ctx, id: 'late-1' })
    check('всички условия изпълнени → приета', accepted.ok && accepted.status === 'applied' && h.actor() !== A, accepted)
    const duplicate = h.user(A, act, { revision: R0, context: ctx, id: 'late-1' })
    const second = h.user(A, act, { revision: R0, context: ctx, id: 'late-2' })
    check('повторение със същото id → „дубликат“; втора команда за същата възможност → отказ (без двойно действие)', duplicate.ok && duplicate.status === 'duplicate' && !second.ok, { duplicate, second })
    check('залогът е платен веднъж; чиповете са запазени', h.state().stacks[A]! <= stack && chipsConserved(h))
  } finally { h.close() }
  // Период на човешко управление: след поемане и връщане за същата възможност закъснялата команда не се приема.
  const g = await Harness.open({ seed: 9 })
  try {
    g.startMatch(IDS3); g.advanceToFirstTurn()
    const A = g.actor()!
    const B = IDS3.find((id) => id !== A)!
    g.advanceTo(g.deadline('turn')!.deadlineAt)
    g.user(A, { type: 'request-return' })
    const ctx = g.lateContext()
    const stale = g.runtime.getMatchRevision(g.matchId)
    g.user(B, { type: 'request-return' })
    const act = { type: 'act', action: g.allowedAction(A) ?? { kind: 'fold' } }
    const late = g.user(A, act, { revision: stale, context: ctx })
    check('периодът на човешко управление е прекъснат (поемане и връщане): закъсняла команда → stale-action', !late.ok && late.code === 'stale-action', late)
    const fresh = g.user(A, act, { revision: 'current' })
    check('със свежа ревизия същият върнат играч може да действа', fresh.ok, fresh)
  } finally { g.close() }
  // Старите правила: никакво изключение.
  const o = await Harness.open({ seed: 9, botRules: false })
  try {
    o.startMatch(IDS3); o.advanceToFirstTurn()
    const A = o.actor()!
    const r = o.user(A, { type: 'request-return' }, { revision: o.runtime.getMatchRevision(o.matchId) - 1 })
    const l = o.user(A, { type: 'act', action: { kind: 'fold' } }, { revision: o.runtime.getMatchRevision(o.matchId) - 1, context: o.lateContext() })
    check('старите правила: „Върни се“ и закъсняла команда със стара ревизия остават stale-action', !r.ok && r.code === 'stale-action' && !l.ok && l.code === 'stale-action', { r, l })
  } finally { o.close() }
})

await scenario('5. Пауза при напускане: срокове замразени без загуба на време; без повторно разпределяне; удължаване; рестарт; край при двама', async () => {
  const IDS4 = ['p1', 'p2', 'p3', 'p4']
  const h = await Harness.open({ seed: 11 })
  try {
    h.startMatch(IDS4); h.advanceToFirstTurn()
    const A = h.actor()!
    const X = IDS4.filter((id) => id !== A)[0]!
    const turn0 = h.deadline('turn')!
    const remaining = turn0.deadlineAt - h.now()
    const ledger0 = h.state().ledger.length
    check('напускане: разпределение + пауза от 2 s', h.user(X, { type: 'exit' }).ok && !!h.state().pause && h.state().departures!.length === 1)
    const pauseDeadline = h.deadline('exit-pause')!
    const ledger1 = h.state().ledger.length
    check('срокът на паузата е 2 s; остава на хода на A същото оставащо време (изместен срок)', pauseDeadline.deadlineAt - h.now() === 2000 && h.deadline('turn')!.deadlineAt - pauseDeadline.deadlineAt === remaining, { r: h.deadline('turn')!.deadlineAt - pauseDeadline.deadlineAt, remaining })
    const revision = h.runtime.getMatchRevision(h.matchId), saves = h.saveAttempts, calls = h.systemCalls.length
    h.advance(1900)
    check('по време на паузата нищо не се върти и нищо не се записва', h.runtime.getMatchRevision(h.matchId) === revision && h.saveAttempts === saves && h.systemCalls.length === calls && h.runtime.getAutomaticCommand(h.matchId) === null)
    h.advanceTo(pauseDeadline.deadlineAt)
    const finish = h.systemCalls.filter((c) => c.type === 'finish-exit-pause')
    check('краят на паузата се изпълнява точно веднъж със стабилен идентификатор', finish.length === 1 && finish[0]!.outcome === 'applied' && STABLE_ID.test(finish[0]!.id) && !h.state().pause, finish)
    check('чиповете и дневникът: разпределението е записано веднъж (без повторно след паузата)', h.state().ledger.length === ledger1 && ledger1 > ledger0 && chipsConserved(h))
    check('оставащото време на хода е запазено след паузата', h.deadline('turn')!.deadlineAt - h.now() === remaining)
    h.advanceTo(h.deadline('turn')!.deadlineAt)
    check('след паузата срокът изтича по запазеното оставащо време → поемане от бота', h.state().botControlled!.includes(A))
  } finally { h.close() }
  const g = await Harness.open({ seed: 11 })
  try {
    g.startMatch(IDS4); g.advanceToFirstTurn()
    const A = g.actor()!
    const [X, Y] = IDS4.filter((id) => id !== A)
    const remaining = g.deadline('turn')!.deadlineAt - g.now()
    g.user(X!, { type: 'exit' })
    const firstId = g.state().pause!.id, firstEnd = g.deadline('exit-pause')!.deadlineAt
    g.advance(600)
    g.user(Y!, { type: 'exit' })
    const second = g.deadline('exit-pause')!
    check('ново напускане с действително разпределение удължава паузата (нов идентификатор, 2 s от него)', g.state().pause!.id !== firstId && g.state().pause!.departureIndexes.length === 2 && second.deadlineAt === g.now() + 2000 && second.deadlineAt > firstEnd)
    check('оставащото време на хода е запазено и след удължаването', g.deadline('turn')!.deadlineAt - second.deadlineAt === remaining)
    g.advanceTo(second.deadlineAt)
    check('една пауза се приключва само веднъж (не по старото поколение)', g.systemCalls.filter((c) => c.type === 'finish-exit-pause' && c.outcome === 'applied').length === 1 && !g.state().pause && chipsConserved(g))
  } finally { g.close() }
  const r = await Harness.open({ seed: 11 })
  try {
    r.startMatch(IDS4); r.advanceToFirstTurn()
    const X = IDS4.filter((id) => id !== r.actor())[0]!
    r.user(X, { type: 'exit' })
    r.advance(700)
    const end = r.deadline('exit-pause')!.deadlineAt
    const snapshot = JSON.stringify(r.stored()), ledger = r.state().ledger.length, stacks = JSON.stringify(r.state().stacks)
    r.restart()
    check('рестарт по време на паузата: записът е същият (състояние, срокове, поредица)', JSON.stringify(r.stored()) === snapshot && JSON.stringify(r.stored()) === JSON.stringify(r.fromDb()))
    check('нищо не е разпределено повторно; чиповете са същите', r.state().ledger.length === ledger && JSON.stringify(r.state().stacks) === stacks && chipsConserved(r))
    r.advanceTo(end - 1)
    check('абсолютният срок е запазен: паузата не е удължена и не е скъсена след рестарта', !!r.state().pause)
    r.advanceTo(end)
    check('паузата приключва точно в записания момент', !r.state().pause && r.state().ledger.length === ledger)
  } finally { r.close() }
  const two = await Harness.open({ seed: 11 })
  try {
    two.startMatch(['p1', 'p2']); two.advanceToFirstTurn()
    const exit = two.user('p1', { type: 'exit' })
    const s = two.state()
    check('при двама: напускането приключва мача веднага (победа за другия), без пауза и без оставащи срокове', exit.ok && s.phase === 'finished' && s.winnerId === 'p2' && s.finishReason === 'opponent-left' && !s.pause && two.runtime.getDeadlinesForServer(two.matchId).length === 0)
  } finally { two.close() }
  // Автоматичен прогрес на границата между рундовете: замразен по време на пауза (Р8).
  const b = await Harness.open({ seed: 13 })
  try {
    b.startMatch(IDS4)
    b.hold.add('start-next-round')
    for (let i = 0; i < 400 && !(b.state().round === null && b.state().phase === 'in-progress' && b.errors.length > 0); i++) {
      const actor = b.actor()
      if (actor && !b.state().botControlled!.includes(actor)) humanMove(b, actor); else b.advance(400)
    }
    const atBoundary = b.state().round === null && b.state().phase === 'in-progress'
    check('достигната е границата между рундовете (автоматичният преход е задържан)', atBoundary && b.runtime.getAutomaticCommand(b.matchId)?.type === 'start-next-round', { round: b.state().round?.kind })
    b.hold.clear()
    const X = IDS4.find((id) => b.state().status[id] === 'active')!
    b.runtime.executeParticipantCommand(b.matchId, { playerId: X }, 'exit-at-boundary', { type: 'exit' }, b.runtime.getMatchRevision(b.matchId))
    b.lifecycle.refresh(b.matchId); b.safeSync()
    const startsBefore = b.systemCalls.filter((c) => c.type === 'start-next-round').length
    check('по време на паузата getAutomaticCommand е null и нищо не стартира автоматично', !!b.state().pause && b.runtime.getAutomaticCommand(b.matchId) === null)
    b.advance(1900)
    check('и по-късно, преди края на паузата, няма автоматичен преход', b.systemCalls.filter((c) => c.type === 'start-next-round').length === startsBefore && !!b.state().pause)
    b.advanceTo(b.deadline('exit-pause')!.deadlineAt)
    const tail = b.systemCalls.slice(-2).map((c) => c.type)
    check('след паузата: първо края ѝ, после автоматичният преход', tail[0] === 'finish-exit-pause' && tail[1] === 'start-next-round' && !b.state().pause, tail)
  } finally { b.close() }
})

// ── Подмяна на runtime-а за тестове на самия lifecycle (подредба, непознати срокове, отказ на бота) ─────────────

type StubOptions = { botRules: boolean; deadlines: SvaraDeadline[]; paused?: boolean; botTurn?: { playerId: string; roundId: string; actionVersion: number; botMoves: number }
  reject?: (command: Record<string, unknown>) => boolean }
const KIND_OF_COMMAND: Record<string, string> = { 'turn-timeout': 'turn', 'finish-dealing': 'dealing', 'close-svara-joining': 'svara-joining', 'expire-reveal-choice': 'reveal-choice',
  'close-reveal-display': 'reveal-display', 'advance-showdown-display': 'showdown-display', 'close-payout-display': 'payout-display', 'finish-exit-pause': 'exit-pause',
  'finish-presence-wait': 'presence-wait', 'absence-limit-expired': 'absence-limit', 'bot-act': 'bot-action' }
function makeStub(options: StubOptions) {
  const state = { deadlines: structuredClone(options.deadlines), paused: options.paused ?? false, revision: 1 }
  const calls: Array<{ id: string; type: string; outcome: 'applied' | 'rejected' }> = []
  const runtime = {
    hasMatch: () => true, isMatchFinished: () => false, getMatchRevision: () => state.revision, getPublicTable: () => ({ players: [] }),
    getDeadlinesForServer: () => structuredClone(state.deadlines),
    getDeadlineGeneration: (_m: string, kind: string) => state.deadlines.find((d) => d.kind === kind)?.generation ?? null,
    getRulesFacts: () => ({ botRules: options.botRules, paused: state.paused }),
    getAutomaticCommand: () => null,
    getLifecycleView: () => ({ pause: state.paused ? { id: 'pause-1' } : null, botTurn: options.botTurn ? { ...options.botTurn, resumed: false } : null, botJoinPlayerIds: [], roundId: 'r1', revision: state.revision }),
    getBotChoices: (_m: string, request: Record<string, unknown>) => ({ ...request, matchId: 'm1', revision: state.revision, strategy: 'aggressive', seed: '0'.repeat(16), looked: true, canLook: false,
      options: { canAct: true, fold: true, noBet: false, call: 10, bet: null, blindBet: null, allIn: null, lookRequired: false, stayBlind: false } }),
    executeSystemCommand: (_m: string, id: string, command: Record<string, unknown> & { type: string }) => {
      if (options.reject?.(command)) { calls.push({ id, type: command.type, outcome: 'rejected', ...{ command } } as never); throw new SvaraMatchError('not-allowed', 'rejected by the stub') }
      calls.push({ id, type: command.type, outcome: 'applied', ...{ command } } as never)
      const kind = KIND_OF_COMMAND[command.type]
      state.deadlines = state.deadlines.filter((d) => d.kind !== kind)
      if (command.type === 'finish-exit-pause') state.paused = false
      state.revision++
      return { status: 'applied', type: command.type, completedRounds: [], phase: 'in-progress' }
    },
  } as unknown as SvaraMatchRuntime
  return { runtime, state, calls }
}
const dl = (kind: SvaraDeadline['kind'], generation: number, deadlineAt: number, extra: Partial<SvaraDeadline> = {}): SvaraDeadline =>
  ({ kind, key: kind === 'exit-pause' ? JSON.stringify(['exit-pause', 'pause-1']) : JSON.stringify([kind, generation]), generation, phase: 'in-progress', baseRevision: 0, deadlineAt, playerId: 'p1', roundId: 'r1', actionVersion: 0, ...extra })
function stubLifecycle(options: StubOptions, botDecision?: Parameters<typeof createSvaraLifecycle>[1]['botDecision']) {
  const clock = new FakeClock()
  const stub = makeStub(options)
  const errors: unknown[] = []
  const lifecycle = createSvaraLifecycle(stub.runtime, { clock, onChange: () => {}, onError: (cause) => errors.push(cause), ...(botDecision ? { botDecision } : {}) })
  return { clock, lifecycle, errors, ...stub }
}
const syncError = (lc: { lifecycle: { sync(id: string): void } }): unknown => { try { lc.lifecycle.sync('m1'); return null } catch (error) { return error } }

await scenario('6. Изрично разпознаване на срокове: без fallback към finish-presence-wait; подредба по (deadlineAt, generation); замразяване при пауза', () => {
  const T = 1_800_000_000_000
  for (const [label, botRules, kind] of [['непознат вид срок', true, 'mystery'], ['presence-wait при новите правила', true, 'presence-wait'], ['absence-limit при новите правила', true, 'absence-limit'],
    ['bot-action при старите правила', false, 'bot-action'], ['exit-pause при старите правила', false, 'exit-pause'], ['непознат вид при старите правила', false, 'mystery']] as const) {
    const t = stubLifecycle({ botRules, deadlines: [dl(kind as SvaraDeadline['kind'], 1, T)] })
    const error = syncError(t)
    check(`${label}: грешка „unexpected-deadline“, нито една команда (не се превръща в друга)`, error instanceof SvaraLifecycleError && (error.code === 'unexpected-deadline' || error.code === 'inconsistent-deadline') && t.calls.length === 0, { error: String(error), calls: t.calls.length })
  }
  const old = stubLifecycle({ botRules: false, deadlines: [dl('presence-wait', 1, T)] })
  syncError(old)
  check('старите правила: presence-wait продължава да води до finish-presence-wait (със старото пространство на id)', old.calls.length === 1 && old.calls[0]!.type === 'finish-presence-wait' && !old.calls[0]!.id.startsWith('s2:'), old.calls)
  // Едновременно изтекли срокове: по (deadlineAt, generation).
  const order = stubLifecycle({ botRules: true, deadlines: [dl('turn', 5, T), dl('dealing', 3, T), dl('svara-joining', 4, T), dl('reveal-choice', 9, T - 10)] })
  order.clock.time = T + 1000
  syncError(order)
  check('едновременно изтекли срокове: най-ранният първо, при равенство — по поколение', JSON.stringify(order.calls.map((c) => c.type)) === JSON.stringify(['expire-reveal-choice', 'finish-dealing', 'close-svara-joining', 'turn-timeout']), order.calls.map((c) => c.type))
  // Пауза: само exit-pause е допустим; игровите срокове чакат, дори изтекли преди нея.
  const paused = stubLifecycle({ botRules: true, paused: true, deadlines: [dl('exit-pause', 1, T + 2000), dl('turn', 2, T - 1000)] })
  paused.clock.time = T + 1000
  syncError(paused)
  check('по време на паузата изтекъл игрови срок не се изпълнява, а паузата още не е свършила', paused.calls.length === 0)
  paused.clock.time = T + 2000
  syncError(paused)
  check('при края на паузата: първо finish-exit-pause (със pauseId от състоянието), после изтеклият игрови срок', JSON.stringify(paused.calls.map((c) => c.type)) === JSON.stringify(['finish-exit-pause', 'turn-timeout']) && (paused.calls[0] as unknown as { command: { pauseId: string } }).command.pauseId === 'pause-1', paused.calls.map((c) => c.type))
  const mismatch = stubLifecycle({ botRules: true, paused: true, deadlines: [{ ...dl('exit-pause', 1, T), key: JSON.stringify(['exit-pause', 'other']) }] })
  check('срок на паузата, несъгласуван със състоянието → грешка, не команда', syncError(mismatch) instanceof SvaraLifecycleError && mismatch.calls.length === 0)
  // Бот: отказ на решението → безопасен резервен ход; без безкраен цикъл.
  const turn = { playerId: 'p1', roundId: 'r1', actionVersion: 0, botMoves: 0 }
  const fallback = stubLifecycle({ botRules: true, botTurn: turn, deadlines: [dl('bot-action', 1, T, { key: JSON.stringify(['bot-turn', 'r1', 'p1', 0, 0]) })], reject: (c) => (c as { decision?: { kind: string } }).decision?.kind === 'look' }, () => ({ kind: 'look' }))
  fallback.clock.time = T + 5
  const fallbackError = syncError(fallback)
  check('непозволено решение на стратегията → резервен минимален ход със същия идентификатор', fallbackError === null && JSON.stringify(fallback.calls.map((c) => c.outcome)) === JSON.stringify(['rejected', 'applied']) && fallback.calls[0]!.id === fallback.calls[1]!.id, fallback.calls)
  const throwing = stubLifecycle({ botRules: true, botTurn: turn, deadlines: [dl('bot-action', 1, T, { key: JSON.stringify(['bot-turn', 'r1', 'p1', 0, 0]) })] }, () => { throw new Error('strategy bug') })
  throwing.clock.time = T + 5
  check('стратегия, която хвърля → резервен ход', syncError(throwing) === null && throwing.calls.length === 1 && throwing.calls[0]!.outcome === 'applied')
  const hopeless = stubLifecycle({ botRules: true, botTurn: turn, deadlines: [dl('bot-action', 1, T, { key: JSON.stringify(['bot-turn', 'r1', 'p1', 0, 0]) })], reject: () => true }, () => ({ kind: 'look' }))
  hopeless.clock.time = T + 5
  hopeless.lifecycle.refresh('m1')
  const jobsBefore = hopeless.clock.jobs.filter((j) => j.active).length
  const failure = syncError(hopeless)
  check('и резервният ход е отказан → „bot-decision-failed“ след точно два опита; активен е един retry с backoff (виж сценарий 16), не безкраен цикъл', failure instanceof SvaraLifecycleError && failure.code === 'bot-decision-failed' && hopeless.calls.length === 2 && hopeless.clock.jobs.filter((j) => j.active).length === jobsBefore + 1, { calls: hopeless.calls.length })
  const sameDecision = stubLifecycle({ botRules: true, botTurn: turn, deadlines: [dl('bot-action', 1, T, { key: JSON.stringify(['bot-turn', 'r1', 'p1', 0, 0]) })], reject: () => true })
  sameDecision.clock.time = T + 5
  syncError(sameDecision)
  check('когато стратегията и резервният ход са едно и също решение, не се повтаря същият отказан опит', sameDecision.calls.length === 1)
  const stale = stubLifecycle({ botRules: true, botTurn: { ...turn, actionVersion: 7 }, deadlines: [dl('bot-action', 1, T, { key: JSON.stringify(['bot-turn', 'r1', 'p1', 0, 0]) })] })
  stale.clock.time = T + 5
  check('срок bot-action, несъгласуван със състоянието → грешка, не команда', syncError(stale) instanceof SvaraLifecycleError && stale.calls.length === 0)
})

await scenario('7. Стабилна идентичност на системните команди (С1, С2, С3, С6, С7)', async () => {
  // С1 — чистата функция.
  const deadline = { kind: 'turn' as const, generation: 12, key: JSON.stringify(['turn', 'deal-3', 'p2', 4]) }
  const a = svaraTimerCommandId('m1', deadline)
  check('С1: еднакви входове → еднакво id; формат s2:<мач>:<вид>:<поколение>:<хеш на ключа>', a === svaraTimerCommandId('m1', { ...deadline }) && /^s2:m1:turn:12:[0-9a-f]{12}$/.test(a), a)
  const variants = [svaraTimerCommandId('m2', deadline), svaraTimerCommandId('m1', { ...deadline, kind: 'dealing' as const }), svaraTimerCommandId('m1', { ...deadline, generation: 13 }),
    svaraTimerCommandId('m1', { ...deadline, key: JSON.stringify(['turn', 'deal-3', 'p2', 5]) }), svaraProgressCommandId('m1', 12, 'start-next-round'), svaraProgressCommandId('m1', 13, 'start-next-round'), svaraProgressCommandId('m1', 12, 'svara-start'), svaraProgressCommandId('m2', 12, 'start-next-round')]
  check('С1: различен мач / вид / поколение / ключ / ревизия / вид команда → различно id', new Set([a, ...variants]).size === variants.length + 1)
  const longest = 'x'.repeat(64)
  const kinds: SvaraDeadline['kind'][] = ['dealing', 'turn', 'svara-joining', 'reveal-choice', 'reveal-display', 'showdown-display', 'payout-display', 'bot-action', 'exit-pause']
  check('С1: най-дългите допустими id (мач 64 знака, всички видове срок и автоматични команди) са ≤ 128', kinds.every((kind) => svaraTimerCommandId(longest, { kind, generation: 2_000_000_000, key: 'k' }).length <= 128)
    && ['start-next-round', 'svara-start', 'advance-allin-svara', 'activate-returns'].every((type) => svaraProgressCommandId(longest, 2_000_000_000, type).length <= 128))
  check('С1: не съвпада със стария формат (<namespace>:timer:<n>, <namespace>:progress:<n>)', !/^[0-9a-f-]{36}:(timer|progress):\d+$/.test(a) && a.startsWith('s2:'))
  // С1 — срещу истинския изход: всяка системна команда на мач по новите правила носи точно id-то на функцията.
  const real = await Harness.open({ seed: 17 })
  try {
    real.startMatch(['p1', 'p2', 'p3', 'p4']); real.advanceToFirstTurn()
    real.advanceTo(real.deadline('turn')!.deadlineAt)
    real.advance(4500)
    real.user(real.actor() ?? 'p1', { type: 'exit' })
    real.advance(2500)
    for (let i = 0; i < 60 && real.state().phase === 'in-progress' && real.systemCalls.filter((c) => c.type === 'start-next-round').length < 2; i++) {
      const actor = real.actor()
      if (actor && !real.state().botControlled!.includes(actor)) humanMove(real, actor); else real.advance(500)
    }
    const calls = real.systemCalls.filter((c) => c.outcome !== 'error')
    const kinds = new Set(calls.map((c) => c.type))
    check('С1: реалният изход — всеки идентификатор е точно този от функцията (срок и автоматична команда), във формата s2:…', calls.length >= 8 && calls.every((c) => c.expectedIds.includes(c.id) && STABLE_ID.test(c.id)), calls.filter((c) => !c.expectedIds.includes(c.id)).slice(0, 3))
    check('С1: покрити са срок, автоматична команда, бот и пауза', ['turn-timeout', 'bot-act', 'finish-exit-pause', 'start-next-round', 'finish-dealing'].every((type) => kinds.has(type)), [...kinds])
    check('С1: идентификаторите на различните действия са различни', new Set(calls.map((c) => c.id)).size === calls.length)
  } finally { real.close() }
  // С2 — повторен опит след действителен рестарт (сигурно непрочетен запис).
  const captured: SvaraStoredMatch[] = []
  const lastType = (c: SvaraStoredMatch) => { const values = Object.values(c.state.processedCommands); return values.length ? (JSON.parse(values[values.length - 1]!.fingerprint) as { type: string }).type : '' }
  const h = await Harness.open({ seed: 21, onSaveAttempt: (c) => { if (lastType(c) === 'bot-act') captured.push(structuredClone(c)) } })
  try {
    h.startMatch(IDS3); h.advanceToFirstTurn()
    const A = h.actor()!
    h.advanceTo(h.deadline('turn')!.deadlineAt)
    const d = h.deadline('bot-action')!
    const dbBefore = h.fromDb()
    h.faults.push({ match: (c) => lastType(c) === 'bot-act', mode: 'not-written', times: 1 })
    h.advanceTo(d.deadlineAt)
    const failed = h.systemCalls.filter((c) => c.type === 'bot-act' && c.outcome === 'error')
    check('С2: първият опит пропада (сигурно непрочетен запис); базата е непроменена', failed.length === 1 && JSON.stringify(h.fromDb()) === JSON.stringify(dbBefore))
    check('С2: пропадналият запис не удължава и не мести срок', JSON.stringify(h.stored().deadlines) === JSON.stringify(dbBefore.deadlines) && h.stored().revision === dbBefore.revision)
    h.restart() // нов процес: нови runtime и lifecycle, същата база
    const succeeded = h.systemCalls.filter((c) => c.type === 'bot-act' && c.outcome === 'applied')
    check('С2: след рестарта командата е със СЪЩИЯ идентификатор и е приложена веднъж', succeeded.length === 1 && succeeded[0]!.id === failed[0]!.id, { a: failed[0]?.id, b: succeeded[0]?.id })
    check('С2: същото решение и същото планиране на следващия срок (кандидатът след рестарта = загубения)', captured.length === 2 && JSON.stringify(captured[0]!.deadlines) === JSON.stringify(captured[1]!.deadlines) && captured[0]!.revision === captured[1]!.revision)
    check('С2: останалите срокове (извън bot-action) са непроменени', JSON.stringify(dbBefore.deadlines.filter((x) => x.kind !== 'bot-action')) === JSON.stringify(h.fromDb().deadlines.filter((x) => x.kind !== 'bot-action')))
    check('С2: поемането на играча е непокътнато и чиповете са запазени', h.state().botControlled!.includes(A) && chipsConserved(h))
  } finally { h.close() }
  // С3 — записът е УСПЯЛ, резултатът неизвестен; рестарт.
  const u = await Harness.open({ seed: 21 })
  try {
    u.startMatch(IDS3); u.advanceToFirstTurn()
    u.advanceTo(u.deadline('turn')!.deadlineAt)
    const d = u.deadline('bot-action')!
    u.faults.push({ match: (c) => lastType(c) === 'bot-act', mode: 'unknown', times: 1 })
    u.advanceTo(d.deadlineAt)
    const first = u.systemCalls.filter((c) => c.type === 'bot-act')[0]!
    const writtenRevision = u.fromDb().revision
    check('С3: COMMIT е изпълнен, резултатът е неизвестен (записът е в базата)', first.outcome === 'error' && writtenRevision === first.revision + 1)
    u.restart()
    const nextBot = u.deadline('bot-action')
    check('С3: след рестарта срокът е изразходван — никаква нова команда; следващата операция е с нов срок', u.systemCalls.filter((c) => c.type === 'bot-act').length === 1 && !!nextBot && nextBot.generation > d.generation && u.runtime.getMatchRevision(u.matchId) === writtenRevision)
    const replay = u.runtime.executeSystemCommand(u.matchId, first.id, first.command as never)
    check('С3: принудително повторение със същото id → „дубликат“; ревизията и поемането не се променят', replay.status === 'duplicate' && u.runtime.getMatchRevision(u.matchId) === writtenRevision && u.state().botTurn?.botMoves === 1)
  } finally { u.close() }
  const w = await Harness.open({ seed: 21 })
  try {
    w.startMatch(IDS3); w.advanceToFirstTurn()
    w.advanceTo(w.deadline('turn')!.deadlineAt)
    const d = w.deadline('bot-action')!
    w.faults.push({ match: (c) => lastType(c) === 'bot-act', mode: 'unknown', times: 1 })
    w.advanceTo(d.deadlineAt)
    const verifyBefore = w.verifyCalls
    w.advance(600) // първият retry с backoff е след 500 ms
    const calls = w.systemCalls.filter((c) => c.type === 'bot-act')
    check('С3 (същия процес): при повторния опит първо се установява дали записът вече е направен (verifyWrite), после командата е „дубликат“', w.verifyCalls > verifyBefore && calls.length === 2 && calls[1]!.id === calls[0]!.id && calls[1]!.outcome === 'duplicate', calls.map((c) => c.outcome))
    check('С3 (същия процес): точно една операция на бота; без втори запис за същата команда', w.state().botTurn?.botMoves === 1 && w.fromDb().revision === calls[0]!.revision + 1)
  } finally { w.close() }
  // С6 — независимите защити: правилният идентификатор не е достатъчен.
  const g = await Harness.open({ seed: 23 })
  try {
    g.startMatch(IDS3); g.advanceToFirstTurn()
    const A = g.actor()!
    g.advanceTo(g.deadline('turn')!.deadlineAt)
    const bot = g.deadline('bot-action')!
    const turn = g.state().botTurn!
    const id = svaraTimerCommandId(g.matchId, bot)
    const revision = g.runtime.getMatchRevision(g.matchId)
    const attempt = (patch: Record<string, unknown>, suffix: string): string => {
      try { g.runtime.executeSystemCommand(g.matchId, `${id}${suffix}`, { type: 'bot-act', playerId: A, roundId: turn.roundId, actionVersion: turn.actionVersion, botMoves: turn.botMoves, decision: { kind: 'look' }, ...patch } as never); return 'приета' } catch (error) { return (error as { code?: string }).code ?? String(error) }
    }
    check('С6: правилното id, но остарял botMoves/рунд/actionVersion/друг играч → отказ на двигателя; нищо не се променя',
      ['not-allowed', 'not-allowed', 'not-allowed', 'not-allowed'].join() === [attempt({ botMoves: 9 }, 'a'), attempt({ roundId: 'deal-99' }, 'b'), attempt({ actionVersion: 99 }, 'c'), attempt({ playerId: IDS3.find((x) => x !== A) }, 'd')].join()
      && g.runtime.getMatchRevision(g.matchId) === revision)
    g.advanceTo(bot.deadlineAt - 1)
    check('С6: lifecycle-ът не изпълнява неизтекъл срок', g.systemCalls.filter((c) => c.type === 'bot-act' && c.outcome !== 'error').length === 0)
  } finally { g.close() }
  // С7 — старите правила пазят стария формат.
  const o = await Harness.open({ seed: 23, botRules: false })
  try {
    o.startMatch(IDS3); o.advanceToFirstTurn()
    o.advanceTo(o.deadline('turn')!.deadlineAt)
    const calls = o.systemCalls.filter((c) => c.outcome !== 'error')
    check('С7: мач по старите правила — идентификаторите са в стария формат (<namespace>:timer|progress:<n>), без s2:', calls.length >= 3 && calls.every((c) => /^[0-9a-f-]{36}:(timer|progress):\d+$/.test(c.id) && c.expectedIds.length === 0), calls.map((c) => c.id).slice(0, 3))
  } finally { o.close() }
})

await scenario('8. Защита от остарели callback-и (А1–А4): отменени таймери, пауза, смяна на ход, връщане, остарели retry-та', async () => {
  // А1 — срокът е почти изтекъл, когато започва паузата: старият callback (вече на опашката) не прави нищо.
  const h = await Harness.open({ seed: 31 })
  try {
    h.startMatch(['p1', 'p2', 'p3', 'p4']); h.advanceToFirstTurn()
    const A = h.actor()!
    const turn = h.deadline('turn')!
    h.advanceTo(turn.deadlineAt - 500)
    const clock = h.clock as FakeClock
    const old = clock.everScheduled.filter((s) => s.at === turn.deadlineAt && s.job.active)
    check('А1: има чакащ callback на хода (в момента на изтичане)', old.length >= 1)
    const X = ['p1', 'p2', 'p3', 'p4'].find((id) => id !== A)!
    h.user(X, { type: 'exit' })
    check('А1: напускане 500 ms преди изтичане → пауза; старият таймер е отменен, срокът е изместен', !!h.state().pause && h.deadline('turn')!.generation !== turn.generation && h.deadline('turn')!.deadlineAt === turn.deadlineAt + 2000)
    const revision = h.runtime.getMatchRevision(h.matchId), calls = h.systemCalls.length
    clock.time = turn.deadlineAt
    for (const s of old) s.callback()
    check('А1: запазеният стар callback, извикан по време на паузата, не води до команда, запис или промяна на ревизията', h.systemCalls.length === calls && h.runtime.getMatchRevision(h.matchId) === revision && !!h.state().pause && !h.state().botControlled!.includes(A))
    h.advanceTo(turn.deadlineAt + 2000)
    check('А1: хода изтича точно по изместения срок (оставащото време не е загубено)', h.state().botControlled!.includes(A) && h.systemCalls.some((c) => c.type === 'finish-exit-pause'))
  } finally { h.close() }
  // А3 — смяна на ход преди изтичане; връщане и действие на човека срещу bot-action.
  const g = await Harness.open({ seed: 33 })
  try {
    g.startMatch(IDS3); g.advanceToFirstTurn()
    const A = g.actor()!
    const turn = g.deadline('turn')!
    const clock = g.clock as FakeClock
    g.advanceTo(turn.deadlineAt - 1)
    const oldTurn = clock.everScheduled.filter((s) => s.at === turn.deadlineAt && s.job.active)
    humanMove(g, A)
    clock.time = turn.deadlineAt
    const callsBefore = g.systemCalls.length
    for (const s of oldTurn) s.callback()
    check('А3: ход, сменен преди изтичане → остарелият callback на срока не поема играча', g.systemCalls.length === callsBefore && !g.state().botControlled!.includes(A))
    // bot-action на следващия играч: връщане + действие, после остарелият callback
    const B = g.actor()!
    g.advanceTo(g.deadline('turn')!.deadlineAt)
    const bot = g.deadline('bot-action')!
    const oldBot = clock.everScheduled.filter((s) => s.at === bot.deadlineAt && s.job.active)
    g.advance(100)
    g.user(B, { type: 'request-return' })
    humanMove(g, B)
    clock.time = bot.deadlineAt
    const before = g.systemCalls.length, rev = g.runtime.getMatchRevision(g.matchId)
    for (const s of oldBot) s.callback()
    check('А3: връщане и действие на човека → остарелият callback на bot-action не прави нищо', oldBot.length >= 1 && g.systemCalls.length === before && g.runtime.getMatchRevision(g.matchId) === rev)
  } finally { g.close() }
  // А4 — остарял retry.
  const r = await Harness.open({ seed: 35 })
  try {
    const lastType = (c: SvaraStoredMatch) => { const values = Object.values(c.state.processedCommands); return values.length ? (JSON.parse(values[values.length - 1]!.fingerprint) as { type: string }).type : '' }
    r.startMatch(IDS3); r.advanceToFirstTurn()
    const A = r.actor()!
    const B = IDS3.find((id) => id !== A)!
    r.advanceTo(r.deadline('turn')!.deadlineAt)
    const bot = r.deadline('bot-action')!
    const clock = r.clock as FakeClock
    r.faults.push({ match: (c) => lastType(c) === 'bot-act', mode: 'not-written', times: 1 })
    r.advanceTo(bot.deadlineAt)
    const retry = clock.jobs.filter((j) => j.active && j.at === clock.time + 500)
    check('А4: неуспешният запис насрочва точно един retry (+500 ms)', retry.length === 1 && r.systemCalls.filter((c) => c.type === 'bot-act' && c.outcome === 'error').length === 1)
    const staleRetry = retry[0]!.callback
    r.user(B, { type: 'request-return' }) // входяща команда: sync изпълнява срока успешно
    const calls = r.systemCalls.length
    check('А4: входяща команда изпълнява срока (успех) и отменя чакащия retry', r.systemCalls.filter((c) => c.type === 'bot-act' && c.outcome === 'applied').length === 1 && !retry[0]!.active)
    staleRetry()
    check('А4: остарелият retry, извикан след успеха, не прави нищо', r.systemCalls.length === calls)
  } finally { r.close() }
  // А2 — реални таймери: ново напускане подменя паузата точно преди старият ѝ таймер да сработи.
  const real = await Harness.open({ seed: 37 }, createSvaraRealClock())
  try {
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
    real.startMatch(['p1', 'p2', 'p3', 'p4'])
    real.user('p2', { type: 'exit' })
    const first = real.state().pause!.id
    await sleep(1500)
    real.user('p3', { type: 'exit' })
    const second = real.state().pause!.id
    check('А2 (реални таймери): второто напускане подменя паузата (нов идентификатор)', second !== first)
    await sleep(800) // вече е минал старият срок на първата пауза (~2000 ms)
    check('А2: когато старият таймер сработи, паузата продължава и не е приключена по старото поколение', real.state().pause?.id === second && real.systemCalls.filter((c) => c.type === 'finish-exit-pause').length === 0)
    await sleep(1800)
    const finishes = real.systemCalls.filter((c) => c.type === 'finish-exit-pause')
    check('А2: паузата приключва точно веднъж и то със своя идентификатор', finishes.length === 1 && (finishes[0]!.command as { pauseId: string }).pauseId === second && !real.state().pause && real.errors.length === 0, { finishes: finishes.length, errors: real.errors.map(String) })
  } finally { real.close() }
})

await scenario('9. Разделени пространства на идентификаторите (Б1–Б4)', async () => {
  const h = await Harness.open({ seed: 41 })
  try {
    h.startMatch(IDS3); h.advanceToFirstTurn()
    const A = h.actor()!
    h.advanceTo(h.deadline('turn')!.deadlineAt)
    h.advanceTo(h.deadline('bot-action')!.deadlineAt)
    const sysCall = h.systemCalls.filter((c) => c.type === 'bot-act' && c.outcome === 'applied')[0]!
    const B = IDS3.find((id) => id !== A)!
    // Б1/Б2 — участнически commandId, равен на записано системно id.
    const revision = h.runtime.getMatchRevision(h.matchId)
    const before = Object.keys(h.state().processedCommands)
    const same = h.user(B, { type: 'request-return' }, { id: sysCall.id.slice(0, 64) })
    const long = sysCall.id.length > 64
    const forged = h.user(B, { type: 'request-return' }, { id: `x"],["s","${sysCall.id}`.slice(0, 64) })
    const keys = Object.keys(h.state().processedCommands).filter((k) => !before.includes(k))
    check('Б1: участнически commandId, равен на системно id (или имитиращ ["s",…]), остава в пространството „p“ и се обработва независимо', (long || same.ok) && forged.ok && keys.every((k) => (JSON.parse(k) as string[])[0] === 'p'), { keys })
    check('Б2: записаното системно id не се „консумира“ и не блокира: повторение като системна команда е „дубликат“ на СОБСТВЕНАТА си команда, а не конфликт', (() => { const r = h.runtime.executeSystemCommand(h.matchId, sysCall.id, sysCall.command as never); return r.status === 'duplicate' })())
    check('Б2: системен ключ ["s",id] и участнически ["p",играч,id] са различни ключове на едно и също id', Object.keys(h.state().processedCommands).some((k) => k === JSON.stringify(['s', sysCall.id])) && !Object.keys(h.state().processedCommands).some((k) => (JSON.parse(k) as string[])[0] === 's' && k.includes('"p"')))
    void revision
  } finally { h.close() }
  // Б3 — изходният код: кой вика executeSystemCommand.
  const walk = (directory: URL, out: string[] = []): string[] => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), directory)
      if (entry.isDirectory()) walk(child, out); else if (entry.name.endsWith('.ts')) out.push(fileURLToPath(child))
    }
    return out
  }
  const callers = walk(new URL('../src/', import.meta.url)).filter((file) => readFileSync(file, 'utf8').includes('executeSystemCommand(')).map((file) => file.replace(/\\/g, '/').split('/src/')[1]).sort()
  check('Б3: executeSystemCommand се вика само от lifecycle-а и от прекъсването на тестовите ботове (само стари правила); клиентски път няма', JSON.stringify(callers) === JSON.stringify(['games/svara/runtime/createSvaraLifecycle.ts', 'games/svara/runtime/svaraMatchRuntime.ts', 'games/svara/testBots/abortSvaraTestBotMatch.ts']), callers)
  const lobbyText = readFileSync(new URL('../src/games/svara/createSvaraLobby.ts', import.meta.url), 'utf8') + readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  check('Б3: нито лобито, нито index.ts споменават executeSystemCommand', !lobbyText.includes('executeSystemCommand'))
  // Б4 — парсерът и префиксът s2:.
  const parsed = parseSvaraLobbyMessage({ type: 'submit_svara_command', matchId: 'm1', commandId: 's2:m1:turn:3:abcdef012345', expectedRevision: 1, command: { type: 'look' } }) as { commandId?: string } | null
  const system = parseSvaraLobbyMessage({ type: 'submit_svara_command', matchId: 'm1', commandId: 'c', expectedRevision: 1, command: { type: 'bot-act', playerId: 'p1' } })
  check('Б4: клиентски commandId с префикс s2: е безобиден (Б1/Б2); команда bot-act от клиент се отхвърля от парсера', parsed?.commandId === 's2:m1:turn:3:abcdef012345' && system === null)
})

await scenario('10. Надеждност на записите: без излишни записи; един запис на приета команда', async () => {
  const h = await Harness.open({ seed: 43 })
  try {
    h.startMatch(IDS3); h.advanceToFirstTurn()
    const A = h.actor()!
    h.advanceTo(h.deadline('turn')!.deadlineAt)
    h.advanceTo(h.deadline('bot-action')!.deadlineAt)
    h.user(A, { type: 'request-return' }, { id: 'ret-1' })
    h.user(A, { type: 'request-return' }, { id: 'ret-1' }) // дубликат
    h.advance(300)
    check('един успешен запис на приета команда; дубликатите не пишат; всичко е със записания номер на ревизията', h.successfulSaves === h.runtime.getMatchRevision(h.matchId) + 1 && h.saveAttempts === h.successfulSaves, { saves: h.successfulSaves, revision: h.runtime.getMatchRevision(h.matchId), attempts: h.saveAttempts })
    check('базата съвпада с паметта (същият запис)', JSON.stringify(h.fromDb()) === JSON.stringify(h.stored()))
  } finally { h.close() }
})

await scenario('11. С4 — реален рестарт на процес: смърт преди COMMIT и веднага след COMMIT; следващият процес продължава без двойно действие', async () => {
  const tsx = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
  const childPath = fileURLToPath(new URL('./lib/svaraLifecycleChild.ts', import.meta.url))
  const run = (args: string[]) => spawnSync(process.execPath, [tsx, childPath, ...args], { encoding: 'utf8', timeout: 90_000, env: { ...process.env, SVARA_TEST_ENABLED: '1', SVARA_BOT_RULES_TEST: '1' } })
  const lastTypeOf = (c: SvaraStoredMatch) => { const values = Object.values(c.state.processedCommands); return values.length ? (JSON.parse(values[values.length - 1]!.fingerprint) as { type: string }).type : '' }
  for (const kill of ['before-commit', 'after-commit'] as const) {
    const directory = mkdtempSync(join(tmpdir(), `svara-3b-${kill}-`))
    const dbPath = join(directory, 'isolated.sqlite')
    process.env.SVARA_TEST_ENABLED = '1'
    try {
      await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
      const prepare = run(['prepare', dbPath, join(directory, 'prepare.json'), kill])
      check(`${kill}: първият процес умира нарочно в записа на командата на бота`, prepare.status === (kill === 'before-commit' ? 77 : 78), { status: prepare.status, stderr: (prepare.stderr ?? '').slice(0, 300) })
      const record = JSON.parse(readFileSync(join(directory, 'prepare.json'), 'utf8')) as { id: string; command: Record<string, unknown>; candidate: SvaraStoredMatch; dbRevisionBefore: number }
      const crashStore = await createSvaraMatchSnapshotStore(dbPath)
      const afterCrash = crashStore.load('m1')!
      crashStore.close()
      if (kill === 'before-commit') check('before-commit: в базата няма записана команда на бота (ревизията е непроменена)', afterCrash.revision === record.dbRevisionBefore && lastTypeOf(afterCrash) !== 'bot-act' && !!record.id && STABLE_ID.test(record.id), { revision: afterCrash.revision })
      else check('after-commit: командата е записана в базата (ревизия +1; ключ ["s", id])', afterCrash.revision === record.dbRevisionBefore + 1 && lastTypeOf(afterCrash) === 'bot-act' && Object.keys(afterCrash.state.processedCommands).includes(JSON.stringify(['s', record.id])))
      const resume = run(['resume', dbPath, join(directory, 'resume.json')])
      check(`${kill}: вторият процес възстановява и приключва без изключение`, resume.status === 0, { status: resume.status, stderr: (resume.stderr ?? '').slice(0, 300) })
      const resumed = JSON.parse(readFileSync(join(directory, 'resume.json'), 'utf8')) as { startedAt: number; calls: Array<{ id: string; type: string; outcome: string; at: number }>; before: SvaraStoredMatch; after: SvaraStoredMatch }
      const botCommands = (snapshot: SvaraStoredMatch) => Object.values(snapshot.state.processedCommands).map((c) => JSON.parse(c.fingerprint) as { type: string; decision?: { kind: string } }).filter((c) => c.type === 'bot-act')
      const applied = resumed.calls.filter((c) => c.type === 'bot-act' && c.outcome === 'applied')
      check(`${kill}: без грешки при системните команди на втория процес`, resumed.calls.every((c) => c.outcome !== 'error'), resumed.calls.filter((c) => c.outcome === 'error'))
      check(`${kill}: чиповете са запазени`, chipTotal(resumed.after.state) === resumed.after.state.totalChips)
      if (kill === 'before-commit') {
        check('before-commit: вторият процес изпълнява командата със СЪЩИЯ идентификатор (точно веднъж) и веднага — срокът вече е изтекъл, не е удължен', applied.length >= 1 && applied[0]!.id === record.id && applied[0]!.at - resumed.startedAt < 1500, { a: applied[0]?.id, b: record.id, wait: applied[0] ? applied[0]!.at - resumed.startedAt : null })
        check('before-commit: останалите срокове са непроменени от рестарта', JSON.stringify(afterCrash.deadlines) === JSON.stringify(resumed.before.deadlines))
        check('before-commit: точно едно поглеждане от бота (без двойно действие)', botCommands(resumed.after).filter((c) => c.decision?.kind === 'look').length === 1)
      } else {
        check('after-commit: записаната команда не се изпълнява втори път от втория процес', !resumed.calls.some((c) => c.id === record.id) && JSON.stringify(resumed.before) === JSON.stringify(afterCrash))
        check('after-commit: точно едно поглеждане в записа; следващата операция на бота е с друго id и е приложена', botCommands(resumed.after).filter((c) => c.decision?.kind === 'look').length === 1 && applied.every((c) => c.id !== record.id))
        const verify = await createSvaraMatchSnapshotStore(dbPath)
        const runtime = createSvaraMatchRuntime({ persistence: verify })
        runtime.restoreMatchesForServer(verify.loadActiveMatches())
        const revision = runtime.getMatchRevision('m1')
        const replay = runtime.executeSystemCommand('m1', record.id, record.command as never)
        verify.close()
        check('after-commit: принудително повторение със същото id в нов процес → „дубликат“ без нов запис', replay.status === 'duplicate' && runtime.getMatchRevision('m1') === revision)
      }
      const finalStore = await createSvaraMatchSnapshotStore(dbPath)
      check(`${kill}: записът в базата е точно този, който вторият процес вижда`, JSON.stringify(finalStore.load('m1')) === JSON.stringify(resumed.after))
      finalStore.close()
    } finally { try { rmSync(directory, { recursive: true, force: true }) } catch { /* временна папка */ } }
  }
})

await scenario('12. С9 — реални таймери: серия неуспешни записи при край на паузата; същото id и същият срок през целия retry с backoff', async () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  const lastType = (c: SvaraStoredMatch) => { const values = Object.values(c.state.processedCommands); return values.length ? (JSON.parse(values[values.length - 1]!.fingerprint) as { type: string }).type : '' }
  const h = await Harness.open({ seed: 51 }, createSvaraRealClock())
  try {
    h.startMatch(['p1', 'p2', 'p3', 'p4'])
    h.user('p2', { type: 'exit' })
    const deadlines = JSON.stringify(h.stored().deadlines)
    const pause = h.deadline('exit-pause')!
    h.faults.push({ match: (c) => lastType(c) === 'finish-exit-pause', mode: 'not-written', times: 3 })
    await sleep(pause.deadlineAt - h.now() + 300)
    const early = h.systemCalls.filter((c) => c.type === 'finish-exit-pause')
    check('С9: първият опит е при изтичане на паузата и пропада; срокът не се удължава', early.length >= 1 && early[0]!.outcome === 'error' && JSON.stringify(h.stored().deadlines) === deadlines, { n: early.length })
    await sleep(4500) // backoff: 0,5 + 1 + 2 s
    const all = h.systemCalls.filter((c) => c.type === 'finish-exit-pause')
    check('С9: четири опита (3 неуспешни + успешен) с ЕДНО И СЪЩО id; backoff без безкраен цикъл', all.length === 4 && new Set(all.map((c) => c.id)).size === 1 && all.slice(0, 3).every((c) => c.outcome === 'error') && all[3]!.outcome === 'applied', all.map((c) => `${c.outcome}@${c.at - all[0]!.at}`))
    check('С9: паузата е приключена веднъж; състоянието съвпада с базата; нищо не е разпределено повторно', !h.state().pause && JSON.stringify(h.fromDb()) === JSON.stringify(h.stored()) && h.state().departures!.length === 1 && chipTotal(h.state()) === h.state().totalChips)
  } finally { h.close() }
})

await scenario('13. С5 — фъз с истински lifecycle и SQLite: ботове, пауза, закъснели команди, неуспешни записи и рестарти', async () => {
  const MATCHES = Number(process.env.SVARA_STAGE3B_FUZZ ?? 40)
  const problems: string[] = []
  const totals = { probes: 0, probeRejected: 0, matches: 0, finished: 0, botActs: 0, looks: 0, pauses: 0, secondPauses: 0, restarts: 0, faults: 0, lateAccepted: 0, lateRejected: 0, returns: 0, exits: 0, duplicates: 0 }
  const lastType = (c: SvaraStoredMatch) => { const values = Object.values(c.state.processedCommands); return values.length ? (JSON.parse(values[values.length - 1]!.fingerprint) as { type: string }).type : '' }
  for (let seed = 1; seed <= MATCHES; seed++) {
    const rnd = mulberry32(seed * 7919)
    const players = 2 + (seed % 3)
    const ids = Array.from({ length: players }, (_, i) => `p${i + 1}`)
    // Стратегията е ЧИСТА функция на избора (семе на мача, ревизия, играч, брой действия): така повторен опит и рестарт
    // дават същото решение — изискването към окончателните стратегии на 3В.
    const provider = (choices: SvaraBotChoices): SvaraBotDecision => {
      let hash = 2166136261
      for (const ch of `${choices.seed}|${choices.revision}|${choices.playerId}|${choices.botMoves}|${choices.kind}`) { hash ^= ch.charCodeAt(0); hash = Math.imul(hash, 16777619) }
      const rnd = mulberry32(hash >>> 0)
      if (choices.kind === 'join') return rnd() < 0.6 ? { kind: 'svara-join' } : { kind: 'svara-decline' }
      if (choices.canLook && !choices.looked && rnd() < 0.5) return { kind: 'look' }
      const o = choices.options
      if (!o || !o.canAct) return { kind: 'act', action: { kind: 'fold' } }
      const list: Array<{ kind: string; total?: number }> = []
      if (o.noBet) list.push({ kind: 'no-bet' })
      if (o.stayBlind) list.push({ kind: 'stay-blind' })
      if (o.call !== null) list.push({ kind: 'call' }, { kind: 'call' })
      // Само допустимите размери (строгият режим на сървъра): най-малкият от единната стълба.
      const ladder = svaraBetSizeLadder(o)
      const smallest = ladder ? svaraAffordableBetTotals(ladder)[0] : undefined
      if (o.bet && smallest !== undefined) list.push({ kind: 'bet', total: smallest })
      if (o.blindBet && smallest !== undefined) list.push({ kind: 'blind-bet', total: smallest })
      if (o.allIn !== null && rnd() < 0.3) list.push({ kind: 'all-in' })
      if (o.fold && rnd() < 0.5) list.push({ kind: 'fold' })
      return { kind: 'act', action: (list.length ? list[Math.floor(rnd() * list.length)]! : { kind: 'fold' }) as never }
    }
    const h = await Harness.open({ seed, turnSeconds: ([15, 20, 30] as const)[seed % 3], botDecision: provider, strategy: (['cautious', 'normal', 'aggressive'] as const)[seed % 3] })
    totals.matches++
    try {
      h.startMatch(ids)
      let maxPauses = 0
      const note = (message: string) => { if (problems.length < 10) problems.push(`seed ${seed}: ${message}`) }
      for (let step = 0; step < 900 && h.runtime.hasMatch(h.matchId) && !h.runtime.isMatchFinished(h.matchId); step++) {
        const state = h.state()
        const roll = rnd()
        const pausedBefore = h.runtime.getRulesFacts(h.matchId).paused
        if (roll < 0.62) {
          // Времето тече; по време на пауза нищо не бива да се променя преди края ѝ.
          const target = h.now() + 1 + Math.floor(rnd() * 3500)
          const pauseEnd = pausedBefore ? h.deadline('exit-pause')!.deadlineAt : 0
          const revision = h.runtime.getMatchRevision(h.matchId)
          h.advanceTo(pausedBefore ? Math.min(target, pauseEnd - 1) : target)
          if (pausedBefore && h.runtime.getMatchRevision(h.matchId) !== revision) note('промяна на мача по време на пауза без команда')
        } else if (roll < 0.78) {
          const actor = h.actor()
          if (actor && !state.botControlled!.includes(actor)) {
            if (rnd() < 0.5) h.user(actor, { type: 'look' })
            const r = h.user(actor, { type: 'act', action: h.allowedAction(actor) ?? { kind: 'fold' } })
            if (r.ok && r.status === 'duplicate') totals.duplicates++
          }
        } else if (roll < 0.83) {
          const id = ids[Math.floor(rnd() * ids.length)]!
          const r = h.user(id, { type: 'request-return' }, { revision: Math.max(0, h.runtime.getMatchRevision(h.matchId) - Math.floor(rnd() * 3)) })
          if (r.ok) totals.returns++
        } else if (roll < 0.88) {
          // закъсняла команда на действащия играч със стара ревизия
          const actor = h.actor()
          if (actor) {
            const context = h.lateContext()
            const r = h.user(actor, { type: 'act', action: h.allowedAction(actor) ?? { kind: 'fold' } }, { revision: Math.max(0, h.runtime.getMatchRevision(h.matchId) - 1 - Math.floor(rnd() * 3)), context })
            if (r.ok) totals.lateAccepted++; else totals.lateRejected++
          }
        } else if (roll < 0.90) {
          const id = ids[Math.floor(rnd() * ids.length)]!
          if (h.user(id, { type: 'exit' }).ok) totals.exits++
        } else if (roll < 0.95) {
          h.faults.push({ match: (c) => ['bot-act', 'turn-timeout', 'finish-exit-pause', 'finish-dealing', 'start-next-round'].includes(lastType(c)), mode: rnd() < 0.5 ? 'not-written' : 'unknown', times: 1 })
          totals.faults++
        } else if (roll < 0.97) {
          h.restart(); totals.restarts++
        } else {
          h.advance(15_000 + Math.floor(rnd() * 20_000))
        }
        // Инварианти след всяка стъпка.
        const now = h.state()
        try { assertSvaraMatchInvariants(now) } catch (error) { note(`нарушен инвариант: ${String((error as Error).message)}`); break }
        if (chipTotal(now) !== now.totalChips) { note('чиповете не се събират'); break }
        // Минималният резервен ход е позволен във ВСЯКО състояние с отворена възможност за бота (суха проверка върху копие).
        const open = h.runtime.getLifecycleView(h.matchId)
        const opportunity = open.botTurn ? { kind: 'turn' as const, playerId: open.botTurn.playerId, roundId: open.botTurn.roundId, actionVersion: open.botTurn.actionVersion, botMoves: open.botTurn.botMoves }
          : open.botJoinPlayerIds?.length ? { kind: 'join' as const, playerId: open.botJoinPlayerIds[0]!, roundId: open.roundId!, actionVersion: 0, botMoves: 0 } : null
        if (opportunity && !h.runtime.getRulesFacts(h.matchId).paused) {
          totals.probes++
          const decision = chooseMinimalSvaraBotDecision(h.runtime.getBotChoices(h.matchId, opportunity))
          try { applySvaraMatchCommand(now, { type: 'bot-act', commandId: 'probe', playerId: opportunity.playerId, roundId: opportunity.roundId, actionVersion: opportunity.actionVersion, botMoves: opportunity.botMoves, decision }, { now: h.now() }) }
          catch (error) { totals.probeRejected++; note(`минималният ход е отказан: ${JSON.stringify(decision)} — ${String((error as Error).message)}`) }
        }
        const diag = h.lifecycle.diagnostics()
        if (diag.retries > 1 || diag.blocks > 1 || diag.botDecisions > 1 || diag.deadlineTimers > h.runtime.getDeadlinesForServer(h.matchId).length + 1) note(`натрупване на ресурси: ${JSON.stringify(diag)}`)
        const pauses = now.departures?.length ?? 0
        maxPauses = Math.max(maxPauses, pauses)
        if (h.runtime.getMatchRevision(h.matchId) === h.fromDb().revision && JSON.stringify(h.stored()) !== JSON.stringify(h.fromDb())) { note('паметта и базата се разминават при една и съща ревизия'); break }
      }
      // Глобални проверки за мача.
      const applied = h.systemCalls.filter((c) => c.outcome === 'applied')
      const ids2 = applied.map((c) => c.id)
      if (new Set(ids2).size !== ids2.length) note('повтарящо се id при „приложена“ системна команда')
      if (h.systemCalls.some((c) => c.code === 'command-id-conflict')) note('command-id-conflict')
      if (applied.some((c) => !STABLE_ID.test(c.id) || !c.expectedIds.includes(c.id))) note('идентификатор извън формата/функцията')
      const unexpected = h.errors.filter((e) => !(e instanceof SvaraPersistenceError))
      if (unexpected.length) note(`неочаквана грешка: ${String(unexpected[0])}`)
      // Неизпълнени системни команди с код различен от очакваните отказ от правилата.
      const rejected = h.systemCalls.filter((c) => c.outcome === 'error' && c.code && (!['write-failed', 'not-allowed', 'stale-action'].includes(c.code) || (c.type === 'bot-act' && c.code !== 'write-failed')))
      if (rejected.length) note(`отказ на системна команда: ${rejected[0]!.type}/${rejected[0]!.code}`)
      totals.botActs += applied.filter((c) => c.type === 'bot-act').length
      totals.looks += applied.filter((c) => c.type === 'bot-act' && (c.command as { decision?: { kind: string } }).decision?.kind === 'look').length
      totals.pauses += applied.filter((c) => c.type === 'finish-exit-pause').length
      if (maxPauses >= 2) totals.secondPauses++
      if (h.runtime.isMatchFinished(h.matchId)) {
        totals.finished++
        if (h.runtime.getDeadlinesForServer(h.matchId).length > 0) note('приключил мач със срокове')
        const end = h.lifecycle.diagnostics()
        if (end.matches + end.deadlineTimers + end.continuations + end.retries + end.failureStreaks + end.botDecisions + end.blocks !== 0 || (h.clock as FakeClock).jobs.some((j) => j.active)) note(`ресурси след край на мач: ${JSON.stringify(end)}`)
      }
    } finally { h.close() }
  }
  check(`С5: ${totals.matches} мача, ${totals.botActs} действия на бота, ${totals.pauses} паузи, ${totals.restarts} рестарта, ${totals.faults} инжектирани неуспеха — без нарушение`, problems.length === 0 && totals.botActs > 100, problems)
  console.log(`  (покритие: ${JSON.stringify(totals)})`)
  check('С5: покрити са пауза, закъснели команди (приети и отказани), връщане, рестарт и повторение на команди', totals.pauses > 0 && totals.lateRejected > 0 && totals.returns > 0 && totals.restarts > 0 && totals.finished > 0 && totals.looks > 0, totals)
})

await scenario('14. Повторен опит с нестабилна стратегия: решението се пази за командата в изпълнение (без command-id-conflict)', async () => {
  const lastType = (c: SvaraStoredMatch) => { const values = Object.values(c.state.processedCommands); return values.length ? (JSON.parse(values[values.length - 1]!.fingerprint) as { type: string }).type : '' }
  let calls = 0
  // Всяко извикване дава друго решение за първата операция: поглеждане, после (при повторение) друго; за повторение е нужно същото.
  const unstable = (choices: SvaraBotChoices): SvaraBotDecision => { calls++; return choices.canLook && !choices.looked ? (calls % 2 === 1 ? { kind: 'look' } : { kind: 'act', action: { kind: 'fold' } }) : { kind: 'act', action: { kind: 'fold' } } }
  const h = await Harness.open({ seed: 21, botDecision: unstable })
  try {
    h.startMatch(IDS3); h.advanceToFirstTurn()
    h.advanceTo(h.deadline('turn')!.deadlineAt)
    const d = h.deadline('bot-action')!
    h.faults.push({ match: (c) => lastType(c) === 'bot-act', mode: 'unknown', times: 1 })
    h.advanceTo(d.deadlineAt)
    const callsAfterFirst = calls
    h.advance(600)
    const bot = h.systemCalls.filter((c) => c.type === 'bot-act')
    check('повторният опит след неясен COMMIT изпраща СЪЩОТО решение: „дубликат“, не конфликт на идентификатора', bot.length === 2 && bot[1]!.outcome === 'duplicate' && bot[1]!.id === bot[0]!.id && !h.systemCalls.some((c) => c.code === 'command-id-conflict'), bot.map((c) => `${c.outcome}/${c.code ?? ''}`))
    check('стратегията е извикана само веднъж за тази команда (решението е запазено до успеха)', calls === callsAfterFirst && h.state().botTurn?.botMoves === 1)
  } finally { h.close() }
})

await scenario('15. Многократно поемане и връщане в една възможност: стара команда никога не се изпълнява; върнатият действа с актуална ревизия', async () => {
  const h = await Harness.open({ seed: 9 })
  try {
    h.startMatch(IDS3); h.advanceToFirstTurn()
    const A = h.actor()!
    const R0 = h.runtime.getMatchRevision(h.matchId)
    const ctx0 = h.lateContext()
    const act = { type: 'act', action: h.allowedAction(A) ?? { kind: 'fold' } }
    const freshAct = () => ({ type: 'act', action: h.allowedAction(A) ?? { kind: 'fold' } })
    const old = (id: string) => { const r = h.user(A, act, { revision: R0, context: ctx0, id }); return r.ok ? `ok:${r.status}` : r.code }
    const noTurnTimer = () => h.deadline('turn') === null
    check('преди поемането: възможността е на A и има таймер за ход (изходно състояние)', h.runtime.getLifecycleView(h.matchId).actorId === A && h.deadline('turn') !== null)
    // Цикъл 1: поемане → връщане.
    h.advanceTo(h.deadline('turn')!.deadlineAt)
    const planned = h.deadline('bot-action')!
    check('поемане 1: планиран е ход на бота (1–2 s), няма нов таймер за човека', h.state().botControlled!.includes(A) && planned.deadlineAt - h.now() >= 1000 && planned.deadlineAt - h.now() <= 2000 && noTurnTimer())
    check('поемане 1: старата команда (преди поемането) → stale-action', old('old-1') === 'stale-action')
    check('връщане 1 със СТАРА ревизия се приема', h.user(A, { type: 'request-return' }, { revision: R0, id: 'ret-1' }).ok)
    check('след връщане 1: срокът на бота е непокътнат (същото поколение и момент); няма нов таймер', JSON.stringify(h.deadline('bot-action')) === JSON.stringify(planned) && noTurnTimer())
    check('след връщане 1: старата команда пак → stale-action (периодът на управление е прекъсван)', old('old-2') === 'stale-action')
    check('многократно връщане е неограничено и идемпотентно (още 3 пъти)', [1, 2, 3].every((n) => h.user(A, { type: 'request-return' }, { revision: R0, id: `ret-x${n}` }).ok) && JSON.stringify(h.deadline('bot-action')) === JSON.stringify(planned))
    // Цикъл 2: срокът на бота изтича → ботът довършва само този ход (поглежда), но НЕ поема отново.
    h.advanceTo(planned.deadlineAt)
    const second = h.deadline('bot-action')!
    check('довършване: ботът поглежда в планирания момент БЕЗ да поема отново; следващото действие е 1–2 s след поглеждането, не след връщането', !h.state().botControlled!.includes(A) && h.state().botTurn?.botMoves === 1 && second.deadlineAt - planned.deadlineAt >= 1000 && second.deadlineAt - planned.deadlineAt <= 2000 && noTurnTimer())
    check('довършване: старата команда → stale-action', old('old-3') === 'stale-action')
    check('връщане 2 (стара ревизия) се приема; срокът на бота е същият', h.user(A, { type: 'request-return' }, { revision: R0, id: 'ret-2' }).ok && JSON.stringify(h.deadline('bot-action')) === JSON.stringify(second))
    const ctx1 = h.lateContext()
    const staleNow = h.runtime.getMatchRevision(h.matchId) - 1
    check('след връщане 2: нова закъсняла команда със свеж контекст, но стара ревизия, пак се отказва (поемане е имало в тази възможност)', (() => { const r = h.user(A, act, { revision: staleNow, context: ctx1, id: 'late-after' }); return !r.ok && r.code === 'stale-action' })())
    const fresh = h.user(A, freshAct(), { revision: 'current', id: 'fresh-act' })
    check('върнатият играч действа с АКТУАЛНА ревизия → приета; планираният ход на бота отпада', fresh.ok && fresh.status === 'applied' && h.state().botTurn === null && !h.deadline('bot-action') && h.actor() !== A)
    check('старата команда след действието → отказ (без двойно действие); чиповете са запазени', old('old-4') !== 'ok:applied' && chipsConserved(h) && h.errors.length === 0, h.errors.map(String))
  } finally { h.close() }
})

await scenario('16. Отказ и на стратегията, и на резервния ход: активно възстановяване без hot loop, без спам, без странични ефекти', async () => {
  // а) Подмяна на runtime-а: поведение във времето и граници.
  const T = 1_800_000_000_000
  const turn = { playerId: 'p1', roundId: 'r1', actionVersion: 0, botMoves: 0 }
  const botDeadline = dl('bot-action', 1, T, { key: JSON.stringify(['bot-turn', 'r1', 'p1', 0, 0]) })
  let rejecting = true
  const t = stubLifecycle({ botRules: true, botTurn: turn, deadlines: [botDeadline], reject: () => rejecting }, () => ({ kind: 'look' }))
  t.clock.time = T + 5
  const firstError = syncError(t)
  check('първият отказ: „bot-decision-failed“ след два опита; точно един retry таймер и блок', firstError instanceof SvaraLifecycleError && firstError.code === 'bot-decision-failed' && t.calls.length === 2 && t.lifecycle.diagnostics().retries === 1 && t.lifecycle.diagnostics().blocks === 1, t.lifecycle.diagnostics())
  for (let i = 0; i < 25; i++) t.lifecycle.sync('m1')
  check('входящи sync операции в рамките на backoff не правят нови опити, не хвърлят и не пишат в журнала', t.calls.length === 2 && t.errors.length === 0)
  const jobsAtStart = t.clock.jobs.filter((j) => j.active).length
  t.clock.advanceBy(120_000)
  const attempts = t.calls.length / 2
  check('във времето: опити по backoff 0,5→15 s (между 10 и 20 за 120 s), не hot loop', attempts >= 10 && attempts <= 20, { attempts })
  check('журналът е ограничен: първата грешка + не повече от една на 20 неуспеха', t.errors.length <= 1 + Math.ceil(attempts / 20), { errors: t.errors.length, attempts })
  check('таймерите не се трупат: един retry таймер + срокът; никакво натрупване', t.clock.jobs.filter((j) => j.active).length <= jobsAtStart + 1 && t.lifecycle.diagnostics().retries === 1, { jobs: t.clock.jobs.filter((j) => j.active).length, was: jobsAtStart })
  check('мачът не е променян: нито ревизия, нито команда са приети', t.state.revision === 1 && t.calls.every((c) => c.outcome === 'rejected'))
  rejecting = false
  t.clock.advanceBy(16_000)
  check('щом отказът изчезне, следващият retry успява сам (без външен sync); retry и блок са освободени', t.calls[t.calls.length - 1]!.outcome === 'applied' && t.lifecycle.diagnostics().retries === 0 && t.lifecycle.diagnostics().blocks === 0 && t.lifecycle.diagnostics().failureStreaks === 0)
  // б) Истински SQLite и двигател: инжектиран отказ на правилата за всички команди на бота.
  const h = await Harness.open({ seed: 61 })
  try {
    h.startMatch(IDS3); h.advanceToFirstTurn()
    const A = h.actor()!
    const B = IDS3.find((id) => id !== A)!
    h.advanceTo(h.deadline('turn')!.deadlineAt)
    h.rejectSystem.add('bot-act')
    const before = { revision: h.runtime.getMatchRevision(h.matchId), ledger: h.state().ledger.length, stacks: JSON.stringify(h.state().stacks), status: JSON.stringify(h.state().status), winner: h.state().decidedWinner }
    const saves = h.successfulSaves
    h.advanceTo(h.deadline('bot-action')!.deadlineAt)
    h.advance(300_000) // 5 минути виртуално време
    const failures = h.systemCalls.filter((c) => c.type === 'bot-act' && c.outcome === 'error').length
    check('5 минути отказ: мачът не е променян (ревизия, дневник, чипове, статуси), без нов запис, без победител', h.runtime.getMatchRevision(h.matchId) === before.revision && h.state().ledger.length === before.ledger && JSON.stringify(h.state().stacks) === before.stacks && JSON.stringify(h.state().status) === before.status && h.state().decidedWinner === before.winner && h.successfulSaves === saves)
    check('опитите са ограничени (backoff до 15 s) и грешките в журнала — малко', failures >= 10 && failures <= 60 && h.errors.length <= 1 + Math.ceil(failures / 2 / 20) + 1, { failures, errors: h.errors.length })
    check('таймерите не се трупат (един retry, един срок)', h.lifecycle.diagnostics().retries === 1 && (h.clock as FakeClock).jobs.filter((j) => j.active).length <= 3, { diag: h.lifecycle.diagnostics(), jobs: (h.clock as FakeClock).jobs.filter((j) => j.active).length })
    // Другите играчи и човекът запазват пътя си: връщане и собствено действие.
    check('останалите човешки команди работят нормално по време на отказа', h.user(B, { type: 'request-return' }).ok)
    const returned = h.user(A, { type: 'request-return' })
    humanMove(h, A)
    check('заместеният човек се връща и действа сам → ходът минава; блокът и retry-ят са освободени', returned.ok && h.actor() !== A && h.lifecycle.diagnostics().blocks === 0 && h.lifecycle.diagnostics().retries === 0 && h.state().status[A] === 'active' && chipsConserved(h), h.lifecycle.diagnostics())
    h.rejectSystem.clear()
  } finally { h.close() }
  // в) Отказът изчезва сам (без външно действие): ботът продължава от retry.
  const g = await Harness.open({ seed: 61 })
  try {
    g.startMatch(IDS3); g.advanceToFirstTurn()
    g.advanceTo(g.deadline('turn')!.deadlineAt)
    g.rejectSystem.add('bot-act')
    g.advanceTo(g.deadline('bot-action')!.deadlineAt)
    g.advance(40_000)
    const stuckAt = g.runtime.getMatchRevision(g.matchId)
    g.rejectSystem.clear()
    g.advance(16_000)
    check('след отпадане на отказа ботът продължава сам (без входяща команда), най-късно до 15,5 s', g.runtime.getMatchRevision(g.matchId) > stuckAt && g.systemCalls.some((c) => c.type === 'bot-act' && c.outcome === 'applied') && g.lifecycle.diagnostics().retries === 0)
  } finally { g.close() }
})

await scenario('17. Детерминизъм и неясен COMMIT: същото решение и същият payload при всеки път; записаната команда се разпознава без ново решение', async () => {
  const lastType = (c: SvaraStoredMatch) => { const values = Object.values(c.state.processedCommands); return values.length ? (JSON.parse(values[values.length - 1]!.fingerprint) as { type: string }).type : '' }
  const pure = (counter: { n: number }) => (choices: SvaraBotChoices): SvaraBotDecision => {
    counter.n++
    let hash = 2166136261
    for (const ch of `${choices.seed}|${choices.revision}|${choices.playerId}|${choices.botMoves}|${choices.kind}`) { hash ^= ch.charCodeAt(0); hash = Math.imul(hash, 16777619) }
    const rnd = mulberry32(hash >>> 0)
    if (choices.canLook && !choices.looked && rnd() < 0.5) return { kind: 'look' }
    const o = choices.options
    if (!o || !o.canAct) return { kind: 'act', action: { kind: 'fold' } }
    const list: Array<{ kind: string; total?: number }> = []
    if (o.noBet) list.push({ kind: 'no-bet' })
    if (o.call !== null) list.push({ kind: 'call' })
    const ladder = svaraBetSizeLadder(o)
    const smallest = ladder ? svaraAffordableBetTotals(ladder)[0] : undefined
    if (o.bet && smallest !== undefined) list.push({ kind: 'bet', total: smallest })
    if (o.fold) list.push({ kind: 'fold' })
    return { kind: 'act', action: (list.length ? list[Math.floor(rnd() * list.length)]! : { kind: 'fold' }) as never }
  }
  for (const [label, makeProvider] of [['минималната стратегия', () => undefined], ['чиста стратегия със семе', (counter: { n: number }) => pure(counter)]] as const) {
    const counter = { n: 0 }
    const prepare = async (mode: 'not-written' | 'unknown') => {
      const h = await Harness.open({ seed: 71, ...(makeProvider(counter) ? { botDecision: makeProvider(counter)! } : {}) })
      h.startMatch(IDS3); h.advanceToFirstTurn()
      h.advanceTo(h.deadline('turn')!.deadlineAt)
      h.faults.push({ match: (c) => lastType(c) === 'bot-act', mode, times: 1 })
      h.advanceTo(h.deadline('bot-action')!.deadlineAt)
      return h
    }
    const payload = (c: { command: Record<string, unknown> }) => JSON.stringify(c.command)
    // 1) retry в същия процес (сигурно непрочетен запис)
    const a = await prepare('not-written')
    try {
      a.advance(600)
      const calls = a.systemCalls.filter((c) => c.type === 'bot-act')
      check(`${label}: retry в същия процес — същото id и същият payload; без command-id-conflict`, calls.length === 2 && calls[0]!.id === calls[1]!.id && payload(calls[0]!) === payload(calls[1]!) && calls[1]!.outcome === 'applied' && !a.systemCalls.some((c) => c.code === 'command-id-conflict'))
    } finally { a.close() }
    // 2) рестарт ПРЕДИ COMMIT
    const b = await prepare('not-written')
    try {
      b.restart()
      const calls = b.systemCalls.filter((c) => c.type === 'bot-act')
      check(`${label}: рестарт преди COMMIT — същото id и същият payload в новия процес`, calls.length === 2 && calls[0]!.id === calls[1]!.id && payload(calls[0]!) === payload(calls[1]!) && calls[1]!.outcome === 'applied')
    } finally { b.close() }
    // 3) неясен COMMIT в същия процес
    const c = await prepare('unknown')
    try {
      c.advance(600)
      const calls = c.systemCalls.filter((x) => x.type === 'bot-act')
      check(`${label}: неясен COMMIT — повторението е „дубликат“ със същото id и същия payload`, calls.length === 2 && calls[1]!.outcome === 'duplicate' && calls[0]!.id === calls[1]!.id && payload(calls[0]!) === payload(calls[1]!) && !c.systemCalls.some((x) => x.code === 'command-id-conflict'))
    } finally { c.close() }
    // 4) рестарт СЛЕД COMMIT: записаната команда не поражда ново решение; записаният отпечатък съвпада
    const d = await prepare('unknown')
    try {
      const written = d.fromDb()
      const key = JSON.stringify(['s', d.systemCalls.filter((x) => x.type === 'bot-act')[0]!.id])
      const recorded = JSON.parse(written.state.processedCommands[key]!.fingerprint) as { decision: unknown }
      const before = counter.n
      d.restart()
      const firstCall = d.systemCalls.filter((x) => x.type === 'bot-act')[0]!
      check(`${label}: рестарт след COMMIT — записаната команда се разпознава (записаният отпечатък = payload); решение за нея не се генерира наново (стратегията не е викана)`, canon(recorded.decision) === canon((firstCall.command as { decision: unknown }).decision) && (counter.n === before || label === 'минималната стратегия') && d.systemCalls.filter((x) => x.type === 'bot-act').length === 1, { recorded: recorded.decision, call: (firstCall.command as { decision: unknown }).decision, before, n: counter.n, calls: d.systemCalls.filter((x) => x.type === 'bot-act').length })
      const first = d.systemCalls.filter((x) => x.type === 'bot-act')[0]!
      const replay = d.runtime.executeSystemCommand(d.matchId, first.id, first.command as never)
      check(`${label}: повторно изпълнение на вече записаната команда → „дубликат“, без нов запис`, replay.status === 'duplicate' && d.fromDb().revision === written.revision)
    } finally { d.close() }
  }
})

await scenario('18. Изчистване на ресурси: таймери, кеш на решения, retry-та; без натрупване след край на мач', async () => {
  // Стратегия, която довежда мача до край: ол-ин, когато е позволен, иначе най-спокойното.
  const toTheEnd = (choices: SvaraBotChoices): SvaraBotDecision => {
    if (choices.canLook && !choices.looked) return { kind: 'look' }
    if (choices.options && choices.options.canAct && choices.options.allIn !== null) return { kind: 'act', action: { kind: 'all-in' } }
    return chooseMinimalSvaraBotDecision(choices)
  }
  const h = await Harness.open({ seed: 81, botDecision: toTheEnd })
  try {
    h.startMatch(['p1', 'p2', 'p3', 'p4']); h.advanceToFirstTurn()
    const diag = () => h.lifecycle.diagnostics()
    check('по време на мача: по един таймер на записан срок (без дублиране при подмяна)', diag().deadlineTimers === h.runtime.getDeadlinesForServer(h.matchId).length && diag().retries === 0 && diag().botDecisions === 0)
    h.advanceTo(h.deadline('turn')!.deadlineAt)
    h.user(['p1', 'p2', 'p3', 'p4'].find((id) => id !== h.actor())!, { type: 'exit' })
    check('при подмяна на срока (пауза) старите таймери са отменени: активни = записани срокове', diag().deadlineTimers === h.runtime.getDeadlinesForServer(h.matchId).length && (h.clock as FakeClock).jobs.filter((j) => j.active).length === diag().deadlineTimers + diag().continuations + diag().retries)
    for (let i = 0; i < 4000 && !h.runtime.isMatchFinished(h.matchId); i++) {
      const actor = h.actor()
      if (actor && !h.state().botControlled!.includes(actor) && i % 3 === 0) humanMove(h, actor); else h.advance(700)
      if (diag().deadlineTimers > h.runtime.getDeadlinesForServer(h.matchId).length || diag().retries > 1 || diag().botDecisions > 1) { check('натрупване на таймери/кеш по време на мача', false, diag()); break }
    }
    check('мачът е приключил', h.runtime.isMatchFinished(h.matchId))
    const d = diag()
    check('след края: нито таймер, нито continuation, retry, серия неуспехи, кеш на решение или блок', d.matches === 0 && d.deadlineTimers === 0 && d.continuations === 0 && d.retries === 0 && d.failureStreaks === 0 && d.botDecisions === 0 && d.blocks === 0, d)
    check('след края: в часовника няма нито една активна задача', (h.clock as FakeClock).jobs.filter((j) => j.active).length === 0)
    h.runtime.releaseMatch(h.matchId)
    h.lifecycle.refresh(h.matchId)
    check('след освобождаване на мача runtime-ът не го държи и lifecycle-ът няма нищо за него', !h.runtime.hasMatch(h.matchId) && diag().matches === 0)
  } finally { h.close() }
  // Отказани записи, които приключват: нищо не остава.
  const g = await Harness.open({ seed: 82 })
  try {
    const lastType = (c: SvaraStoredMatch) => { const values = Object.values(c.state.processedCommands); return values.length ? (JSON.parse(values[values.length - 1]!.fingerprint) as { type: string }).type : '' }
    g.startMatch(IDS3); g.advanceToFirstTurn()
    g.advanceTo(g.deadline('turn')!.deadlineAt)
    g.faults.push({ match: (c) => lastType(c) === 'bot-act', mode: 'not-written', times: 4 })
    g.advanceTo(g.deadline('bot-action')!.deadlineAt)
    check('по време на серия неуспешни записи: най-много един retry и една запазена серия', g.lifecycle.diagnostics().retries === 1 && g.lifecycle.diagnostics().failureStreaks === 1 && g.lifecycle.diagnostics().botDecisions === 1)
    g.advance(20_000)
    check('след успеха: retry, серия и кеш на решението са освободени', g.lifecycle.diagnostics().retries === 0 && g.lifecycle.diagnostics().failureStreaks === 0 && g.lifecycle.diagnostics().botDecisions === 0)
  } finally { g.close() }
})

await scenario('19. „Покажи/Скрий“: закъсняла команда на заместен/върнат победител — граници на решение 6', async () => {
  /**
   * Довежда мач до прозорец „Покажи/Скрий“, в който победителят е заместен от бот: всички играчи изтичат веднъж (стават
   * заместени), после ботовете на останалите се отказват, а p1 печели; никой човек не действа.
   */
  const toRevealWindow = async (seed: number) => {
    let winner = ''
    const designated = (choices: SvaraBotChoices): SvaraBotDecision => {
      if (choices.canLook && !choices.looked) return { kind: 'look' }
      if (winner && choices.playerId !== winner && choices.options?.canAct && choices.options.fold) return { kind: 'act', action: { kind: 'fold' } }
      return chooseMinimalSvaraBotDecision(choices)
    }
    const h = await Harness.open({ seed, botDecision: designated })
    h.startMatch(IDS3); h.advanceToFirstTurn()
    // Първо всички изтичат веднъж (стават заместени, ботовете са спокойни); после останалите се отказват и първият печели.
    for (let i = 0; i < 400 && h.state().botControlled!.length < 3; i++) h.advance(500)
    winner = IDS3[0]!
    for (let i = 0; i < 1200 && h.state().round?.kind !== 'reveal-choice' && !h.runtime.isMatchFinished(h.matchId); i++) h.advance(500)
    return { h, X: (h.state().round as { winnerId?: string } | null)?.winnerId ?? 'p1' }
  }
  const a = await toRevealWindow(91)
  try {
    const { h, X } = a
    const round = h.state().round as { kind: string; winnerId?: string } | null
    check('достигнат е прозорец „Покажи/Скрий“ с победител, заместен от бот', round?.kind === 'reveal-choice' && round.winnerId === X && h.state().botControlled!.includes(X), { kind: round?.kind, winner: round?.winnerId, X })
    const ctx = h.lateContext()
    const R = h.runtime.getMatchRevision(h.matchId)
    const other = IDS3.find((id) => id !== X)!
    check('прозорецът няма решение на бота (няма срок bot-action; прозорецът изтича, ако човекът не е върнат)', !h.deadline('bot-action') && !!h.deadline('reveal-choice'))
    const code = (r: ReturnType<Harness['user']>) => (r.ok ? 'ok:' + r.status : r.code)
    check('докато е заместен: „Покажи“ със стара ревизия и верен контекст → stale-action; със свежа → player-bot-controlled', code(h.user(X, { type: 'reveal-cards' }, { revision: R - 1, context: ctx })) === 'stale-action' && code(h.user(X, { type: 'reveal-cards' }, { revision: 'current' })) === 'player-bot-controlled')
    h.user(other, { type: 'request-return' }) // променя ревизията, без да променя прозореца
    check('„Върни се“ със стара ревизия се приема', h.user(X, { type: 'request-return' }, { revision: R }).ok)
    check('върнат победител: „Покажи“ със стара ревизия и верен контекст, в оставащото време → приета (решение 2: може да избере в оставащото време)', code(h.user(X, { type: 'reveal-cards' }, { revision: R, context: ctx })) === 'ok:applied' && (h.state().round as { decision?: string }).decision === 'revealed')
    check('повторение със същото действие → отказано (без двойно действие)', code(h.user(X, { type: 'hide-cards' }, { revision: R, context: ctx })) !== 'ok:applied')
  } finally { a.h.close() }
  const b = await toRevealWindow(91)
  try {
    const { h, X } = b
    const ctx = h.lateContext()
    const R = h.runtime.getMatchRevision(h.matchId)
    h.advanceTo(h.deadline('reveal-choice')!.deadlineAt)
    check('заместен победител: прозорецът изтича, картите остават скрити', (h.state().round as { decision?: string } | null)?.decision !== 'revealed' && h.systemCalls.some((c) => c.type === 'expire-reveal-choice' && c.outcome === 'applied'))
    h.user(X, { type: 'request-return' })
    const late = h.user(X, { type: 'reveal-cards' }, { revision: R, context: ctx })
    check('след изтичането: закъсняла команда на върнатия победител → отказана (срокът е изтекъл)', !late.ok, late)
    check('чиповете са запазени', chipsConserved(h))
  } finally { b.h.close() }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

/**
 * checkLudoDeadlineRearm.ts — инцидент 19.12.2026 (match 01e109ba): таймерът на срока се задейства 1 ms ПРЕДИ Date.now() да е стигнал срока;
 * `runSystemTurn` изпускаше срока без нов таймер и мачът оставаше забит. Корекция: същият валиден срок се насрочва наново за остатъка.
 *
 * Истинският ludoMatchRuntime със СОБСТВЕН фалшив часовник и таймери (в процеса; без мрежа и без база). Таймерите могат да се задействат
 * по-рано от срока си (`early`) и могат да не се отменят при `clear` (`noCancel` — остарял таймер, който още се задейства).
 *
 *  [R1] таймер 1 ms рано: срокът не се изпуска и не се променя, един таймер, действието е в срока; резултатът е ИДЕНТИЧЕН с точния таймер
 *  [R2] последователни преждевременни задействания (3 → 2 → 1 ms): все същият срок, един таймер всеки път, действие точно веднъж
 *  [R3] остарял таймер при сменен срок (човешки ход, `clear` не отменя): не действа и не пипа текущия таймер; новият действа точно веднъж
 *  [R3б] остарял таймер от преждевременно задействане, после човешки ход: не действа, не отменя актуалния
 *  [R4] рестарт и възстановяване: (а) зар, (б) избор на ход (остатъкът от записания срок, поемане от бот), (в) мач с ботове — все с таймер 1 ms рано
 *  [R5] неясен запис (замразен мач) + таймер рано: срокът не се губи след проверката
 *  [R6] дълга верига (4 бота, всеки таймер 1 ms рано, 120 s): ревизиите растат една по една, всяка точно веднъж, ≤1 таймер, състоянието е като при точни таймери
 *  [R7] без нови таймери в покой: след края на мач няма останал таймер на срок
 */
import assert from 'node:assert/strict'
import { createLudoMatchRuntime, LUDO_SERVER_ROLL_TIMEOUT_MS, LUDO_SERVER_MOVE_TIMEOUT_MS, type LudoMatchSnapshot, type LudoPersistOutcome, type LudoVerifyOutcome } from '../src/game/ludoMatchRuntime.js'
import type { LudoRoom } from '../src/game/ludoRoomsStore.js'
import type { LudoDiceValue } from '../src/game/ludoEngine/ludoEngineTypes.js'

let passed = 0
let failed = 0
function check(label: string, fn: () => void): void {
  try { fn(); passed += 1; console.log(`  PASS ${label}`) } catch (error) {
    failed += 1; console.error(`  FAIL ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
console.log('\nLudo: повторно насрочване на преждевременно задействан срок\n')

const START = 1_000_000
type TimerEntry = { id: number; delay: number; at: number; fireAt: number; fn: () => void; live: boolean }
type HarnessOptions = {
  start?: number
  playerCount?: 2 | 4
  dice?: (draw: number) => LudoDiceValue
  /** По-рано с колко ms се задейства всеки таймер (по закъснението му и поредния номер). */
  early?: (timer: { id: number; delay: number }) => number
  /** `clear` не отменя таймера (модел на остарял таймер, който още се задейства). */
  noCancel?: boolean
  restore?: LudoMatchSnapshot
  retryDelaysMs?: readonly number[]
}

function harness(options: HarnessOptions = {}) {
  let clock = options.start ?? START
  const timers: TimerEntry[] = []
  const delays: number[] = []
  let seq = 0
  const persisted: LudoMatchSnapshot[] = []
  const published: LudoMatchSnapshot[] = []
  const persistQueue: LudoPersistOutcome[] = []
  const verifyQueue: LudoVerifyOutcome[] = []
  let draw = 0
  const runtime = createLudoMatchRuntime({
    now: () => clock,
    randomDie: () => { const value = options.dice ? options.dice(draw) : 3; draw += 1; return value },
    randomTwoPlayerCreatorColor: () => 'red',
    onSnapshot: (snapshot) => { published.push(snapshot) },
    persist: (snapshot) => { const outcome = persistQueue.length > 0 ? persistQueue.shift()! : 'written'; if (outcome === 'written') persisted.push(snapshot); return outcome },
    verify: () => (verifyQueue.length > 0 ? verifyQueue.shift()! : 'unknown'),
    ...(options.retryDelaysMs ? { retryDelaysMs: options.retryDelaysMs } : {}),
    timers: {
      set: (fn, delayMs) => {
        const id = ++seq
        const at = clock + delayMs
        // Най-много delay − 1 ms рано: реален таймер не се задейства в същия миг, в който е насрочен (иначе моделът би зациклил на 0 ms).
        const early = options.early ? Math.max(0, Math.min(delayMs - 1, options.early({ id, delay: delayMs }))) : 0
        const entry: TimerEntry = { id, delay: delayMs, at, fireAt: at - early, fn, live: true }
        timers.push(entry); delays.push(delayMs)
        return entry
      },
      clear: (handle) => { if (options.noCancel !== true) (handle as TimerEntry).live = false },
    },
  })
  const playerCount = options.playerCount ?? 2
  const room: LudoRoom = {
    id: 'room-1', stake: 100 as never, playerCount, manualStart: true, hostProfileId: 'p1', createdAt: 1,
    players: Array.from({ length: playerCount }, (_, i) => ({ connectionId: `c${i + 1}`, profileId: `p${i + 1}`, displayName: `P${i + 1}`, avatarUrl: null })),
  }
  if (options.restore) runtime.restoreMatch(options.restore)
  else runtime.createMatch(room, 'm1')
  function advance(ms: number): void {
    const target = clock + ms
    for (let guard = 0; ; guard++) {
      if (guard > 200_000) throw new Error('advance: твърде много задействания (цикъл?)')
      const next = timers.filter((t) => t.live && t.fireAt <= target).sort((a, b) => a.fireAt - b.fireAt || a.id - b.id)[0]
      if (!next) break
      clock = Math.max(clock, next.fireAt)
      next.live = false
      next.fn()
    }
    clock = Math.max(clock, target)
  }
  const liveTimers = () => timers.filter((t) => t.live)
  const snap = () => runtime.snapshotForMatch('m1')!
  const norm = (s: LudoMatchSnapshot) => JSON.stringify({ revision: s.revision, state: s.state, deadlineAt: s.deadlineAt, bots: s.botControlledColors, luck: s.diceLuckByColor })
  return { runtime, room, timers, delays, persisted, published, persistQueue, verifyQueue, advance, liveTimers, snap, norm, now: () => clock, setClock: (value: number) => { clock = value } }
}
const revisions = (h: ReturnType<typeof harness>) => h.published.map((s) => s.revision)
const DICE_MIX: LudoDiceValue[] = [6, 3, 6, 5, 1, 6, 2, 4, 6, 6, 3, 5]
const mixed = (draw: number): LudoDiceValue => DICE_MIX[draw % DICE_MIX.length]!

check('[R1] timer 1 ms early: the deadline is NOT dropped or changed, exactly one timer remains, the action is applied at the deadline; result identical to an exact timer', () => {
  const deadline = START + LUDO_SERVER_ROLL_TIMEOUT_MS
  const h = harness({ early: () => 1 })
  assert.equal(h.snap().deadlineAt, deadline)
  h.advance(LUDO_SERVER_ROLL_TIMEOUT_MS - 1) // таймерът се задейства в deadline − 1 ms
  assert.equal(h.now(), deadline - 1)
  assert.equal(h.snap().revision, 0, 'nothing applied before the deadline')
  assert.equal(h.snap().deadlineAt, deadline, 'original deadline unchanged')
  assert.equal(h.liveTimers().length, 1, 'exactly one timer')
  assert.equal(h.liveTimers()[0]!.at, deadline, 're-armed for the SAME deadline (remaining time)')
  assert.deepEqual(h.delays, [LUDO_SERVER_ROLL_TIMEOUT_MS, 1], 'one re-arm for the 1 ms remainder')
  h.advance(1)
  assert.equal(h.snap().revision, 1, 'applied at the deadline')
  assert.deepEqual(revisions(h), [0, 1], 'published once')
  assert.equal(h.liveTimers().length, 1, 'the next deadline is armed, no leftovers')
  const exact = harness()
  exact.advance(LUDO_SERVER_ROLL_TIMEOUT_MS)
  assert.equal(h.norm(h.snap()), exact.norm(exact.snap()), 'identical to the exact-timer run')
})

check('[R2] sequential premature firings (3 → 2 → 1 ms): the same deadline each time, one timer each time, the action exactly once', () => {
  const deadline = START + LUDO_SERVER_ROLL_TIMEOUT_MS
  const h = harness({ early: ({ delay }) => (delay > 3 ? 3 : delay === 3 ? 2 : delay === 2 ? 1 : 0) })
  const seen: number[] = []
  let guard = 0
  while (h.now() < deadline && guard++ < 10) {
    const next = h.liveTimers()[0]!
    h.advance(next.fireAt - h.now())
    if (h.now() < deadline) {
      assert.equal(h.snap().revision, 0)
      assert.equal(h.snap().deadlineAt, deadline)
      assert.equal(h.liveTimers().length, 1)
      assert.equal(h.liveTimers()[0]!.at, deadline)
      seen.push(h.now())
    }
  }
  assert.deepEqual(h.delays.slice(0, 4), [LUDO_SERVER_ROLL_TIMEOUT_MS, 3, 2, 1], 'four timers: the original and three re-arms')
  assert.deepEqual(seen, [deadline - 3, deadline - 2, deadline - 1])
  assert.equal(h.snap().revision, 1); assert.deepEqual(revisions(h), [0, 1], 'one action only')
})

check('[R3] stale timer after a changed deadline (clear does not cancel): it does nothing and does NOT clear the current timer; the new one acts exactly once', () => {
  const run = (noCancel: boolean) => {
    const h = harness({ noCancel })
    const original = h.liveTimers()[0]!
    h.advance(1000)
    assert.equal(h.runtime.roll('m1', 'p1', 0).ok, true) // човешки ход → нов срок
    const current = h.runtime.getMatch('m1')!.deadlineTimer as TimerEntry
    assert.notEqual(current, original)
    h.advance(original.at - h.now()) // момент: изтича старият срок → остарелият таймер се задейства
    assert.equal(h.snap().revision, 1, 'the stale timer did not act')
    assert.equal(h.runtime.getMatch('m1')!.deadlineTimer, current, 'the stale timer did not clear the current timer handle')
    assert.equal(current.live, true)
    h.advance(current.at - h.now())
    assert.equal(h.snap().revision, 2, 'the current timer acted')
    assert.deepEqual(revisions(h), [0, 1, 2], 'exactly once')
    return h
  }
  const stale = run(true), cancelled = run(false)
  assert.equal(stale.norm(stale.snap()), cancelled.norm(cancelled.snap()), 'same result with and without real cancellation')
})

check('[R3б] stale timer from a premature firing, then a human move: the stale re-armed timer does not act and does not cancel the current one', () => {
  const h = harness({ noCancel: true, early: ({ id }) => (id === 1 ? 2 : 0) })
  h.advance(LUDO_SERVER_ROLL_TIMEOUT_MS - 2) // първият таймер рано → насрочен наново (остатък 2 ms)
  const rearmed = h.liveTimers().find((t) => t.delay === 2)!
  assert.ok(rearmed)
  h.advance(1) // още преди срока — човекът играе
  assert.equal(h.runtime.roll('m1', 'p1', 0).ok, true)
  const current = h.runtime.getMatch('m1')!.deadlineTimer as TimerEntry
  assert.notEqual(current, rearmed)
  h.advance(rearmed.at - h.now()) // остарелият (вече подменен) таймер се задейства в стария срок
  assert.equal(h.snap().revision, 1, 'the stale re-armed timer did not act')
  assert.equal(h.runtime.getMatch('m1')!.deadlineTimer, current); assert.equal(current.live, true)
  h.advance(current.at - h.now())
  assert.equal(h.snap().revision, 2); assert.deepEqual(revisions(h), [0, 1, 2])
})

check('[R4] restart and restore: (а) roll deadline, (б) move selection with the remaining persisted deadline + bot takeover, (в) bot seats — all with timers 1 ms early', () => {
  // (а) зар
  {
    const first = harness()
    first.advance(1000)
    const snapshot = first.persisted.at(-1)!
    const restoreAt = START + 3_000
    const early = harness({ restore: snapshot, start: restoreAt, early: () => 1 })
    const exact = harness({ restore: snapshot, start: restoreAt })
    const deadline = restoreAt + LUDO_SERVER_ROLL_TIMEOUT_MS
    assert.equal(early.snap().deadlineAt, deadline)
    early.advance(LUDO_SERVER_ROLL_TIMEOUT_MS - 1)
    assert.equal(early.snap().revision, snapshot.revision); assert.equal(early.liveTimers().length, 1); assert.equal(early.liveTimers()[0]!.at, deadline)
    early.advance(1); exact.advance(LUDO_SERVER_ROLL_TIMEOUT_MS)
    assert.equal(early.snap().revision, snapshot.revision + 1); assert.equal(early.norm(early.snap()), exact.norm(exact.snap()))
  }
  // (б) избор на ход: записаният срок е абсолютен; след рестарта остава оставащото време, при срока поема ботът
  {
    const first = harness({ dice: () => 6 })
    assert.equal(first.runtime.roll('m1', 'p1', 0).ok, true)
    const snapshot = first.persisted.at(-1)!
    assert.equal(snapshot.state.turnPhase, 'awaiting_move_selection')
    const persistedDeadline = snapshot.deadlineAt!
    assert.equal(persistedDeadline, START + LUDO_SERVER_MOVE_TIMEOUT_MS)
    const restoreAt = START + 4_000
    const early = harness({ restore: snapshot, start: restoreAt, early: () => 1 })
    const exact = harness({ restore: snapshot, start: restoreAt })
    assert.equal(early.snap().deadlineAt, persistedDeadline, 'the remaining time of the SAME deadline')
    early.advance(persistedDeadline - 1 - restoreAt)
    assert.equal(early.snap().revision, snapshot.revision); assert.equal(early.liveTimers().length, 1); assert.equal(early.liveTimers()[0]!.at, persistedDeadline)
    early.advance(1); exact.advance(persistedDeadline - restoreAt)
    assert.equal(early.snap().revision, snapshot.revision + 1)
    assert.ok(early.snap().botControlledColors.includes('red'), 'bot takeover at the deadline')
    assert.equal(early.norm(early.snap()), exact.norm(exact.snap()))
    assert.equal(early.published.filter((s) => s.revision === snapshot.revision + 1).length, 1, 'once')
  }
  // (в) мач с ботове: след рестарт всички са без връзка (connectionId '') и вече управлявани от бот
  {
    const first = harness({ playerCount: 4, dice: mixed })
    for (let n = 1; n <= 4; n++) first.runtime.disconnect(`p${n}`, `c${n}`)
    first.advance(4_000)
    const snapshot = first.persisted.at(-1)!
    assert.equal(snapshot.botControlledColors.length, 4)
    const restoreAt = START + 10_000
    const early = harness({ playerCount: 4, restore: snapshot, start: restoreAt, early: ({ delay }) => (delay >= 2 ? 1 : 0), dice: (draw) => mixed(draw + 100) })
    const exact = harness({ playerCount: 4, restore: snapshot, start: restoreAt, dice: (draw) => mixed(draw + 100) })
    early.advance(60_000); exact.advance(60_000)
    assert.ok(early.snap().revision > snapshot.revision + 20, `the match keeps going (${early.snap().revision})`)
    assert.equal(early.norm(early.snap()), exact.norm(exact.snap()), 'identical to the exact-timer run')
    assert.ok(early.liveTimers().length <= 1)
  }
})

check('[R5] uncertain write (frozen match) + timer early: the deadline is not lost after the verification', () => {
  const deadline = START + LUDO_SERVER_ROLL_TIMEOUT_MS
  const h = harness({ early: ({ id }) => (id === 1 ? 1 : 0), retryDelaysMs: [deadline - 1 - START] })
  h.persistQueue.push('unknown')
  assert.equal(h.runtime.roll('m1', 'p1', 0).ok, false) // неясен запис → замразен
  assert.equal(h.runtime.getPersistenceState('m1')!.frozen, true)
  h.verifyQueue.push('absent') // при проверката: доказано незаписан
  h.advance(deadline - 1 - START) // и срокът (рано), и първият опит са в deadline − 1 ms; срокът е първи
  assert.equal(h.runtime.getPersistenceState('m1')!.frozen, false)
  assert.equal(h.snap().revision, 0, 'not applied before the deadline')
  assert.equal(h.snap().deadlineAt, deadline)
  assert.equal(h.liveTimers().length, 1, 'one timer for the same deadline')
  assert.equal(h.liveTimers()[0]!.at, deadline)
  h.advance(1)
  assert.equal(h.snap().revision, 1); assert.deepEqual(revisions(h), [0, 1])
})

check('[R6] long chain: 4 bots, every timer 1 ms early for 120 s: revisions advance one by one, each exactly once, at most one timer, the same state as with exact timers', () => {
  const early = harness({ playerCount: 4, dice: mixed, early: ({ delay }) => (delay >= 2 ? 1 : 0) })
  const exact = harness({ playerCount: 4, dice: mixed })
  for (const h of [early, exact]) for (let n = 1; n <= 4; n++) h.runtime.disconnect(`p${n}`, `c${n}`)
  let maxTimers = 0
  for (let step = 0; step < 120_000; step += 25) {
    early.advance(25); exact.advance(25)
    maxTimers = Math.max(maxTimers, early.liveTimers().length)
  }
  assert.ok(maxTimers <= 1, `timers accumulated: ${maxTimers}`)
  assert.ok(early.snap().revision > 40, `progress ${early.snap().revision}`)
  const list = revisions(early)
  assert.deepEqual(list, list.map((_, i) => list[0]! + i), 'strictly consecutive revisions: none skipped, none duplicated')
  assert.equal(early.norm(early.snap()), exact.norm(exact.snap()), 'the same state as the exact-timer run')
  assert.equal(early.snap().revision, exact.snap().revision)
})

check('[R7] no deadline timer is left after the match finishes (forfeit)', () => {
  const h = harness({ early: () => 1 })
  assert.equal(h.runtime.leave('m1', 'p2').ok, true)
  assert.equal(h.snap().state.status, 'finished')
  h.advance(60_000)
  assert.equal(h.runtime.getMatch('m1') === undefined || h.runtime.getMatch('m1')!.deadlineTimer === null, true)
  assert.equal(h.liveTimers().filter((t) => t.delay <= LUDO_SERVER_MOVE_TIMEOUT_MS).length, 0, 'no live deadline timers')
})

console.log(`\nLudo deadline rearm: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

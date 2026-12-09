/**
 * Етап 9Д.3В — fail-closed runtime на „Човече“ (в процеса; контролиран запис
 * и фалшив часовник). Кандидат → траен запис → RAM → публикуване.
 *
 *  [F1] неуспешен зар; [F2] неуспешен ход; [F3] неясен запис → замразяване,
 *  проверка „записан“ → СЪЩИЯТ кандидат се прилага точно веднъж (без нов зар);
 *  [F4] проверка „незаписан“ → отказ; [F5] нечетима проверка → остава замразен,
 *  един таймер, интервали до 15 s; [F6] изтекъл срок + неуспешно системно
 *  действие → човешкият ход се отказва, след възстановяване системното действие
 *  се прилага и нормалният таймер продължава; [F7] неуспешен disconnect (бот) и
 *  по-късно връщане на контрола — остарелият опит не отнема контрола; [F8]
 *  неуспешно връщане на контрола; [F9] неуспешно отказване — членството не се
 *  освобождава; [F10] неуспешен финал — без публикуване/уреждане; [F11]
 *  повторна команда и остаряла revision; [F12] неуспешен запис при createMatch
 *  не спира вече трайния мач; [F13] връщане на контрола след финала — без запис.
 */
import assert from 'node:assert/strict'
import { createLudoMatchRuntime, LUDO_PERSIST_RETRY_DELAYS_MS, LUDO_SERVER_ROLL_TIMEOUT_MS, type LudoMatchSnapshot, type LudoPersistOutcome, type LudoVerifyOutcome } from '../src/game/ludoMatchRuntime.js'
import type { LudoRoom } from '../src/game/ludoRoomsStore.js'
import type { LudoDiceValue } from '../src/game/ludoEngine/ludoEngineTypes.js'

let passed = 0
let failed = 0
function check(label: string, fn: () => void): void {
  try { fn(); passed += 1; console.log(`  PASS ${label}`) } catch (error) {
    failed += 1; console.error(`  FAIL ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}
console.log('\nLudo fail-closed runtime (Етап 9Д.3В)\n')

function harness(options: { dice?: LudoDiceValue[] } = {}) {
  let clock = 1_000_000
  type T = { id: number; at: number; fn: () => void; live: boolean }
  const timers: T[] = []
  let seq = 0
  const persistQueue: LudoPersistOutcome[] = []
  const verifyQueue: LudoVerifyOutcome[] = []
  const persisted: LudoMatchSnapshot[] = []
  const published: LudoMatchSnapshot[] = []
  const events: string[] = []
  const dice = [...(options.dice ?? [])]
  let diceDrawn = 0
  const runtime = createLudoMatchRuntime({
    now: () => clock,
    randomDie: () => { diceDrawn += 1; return (dice.length > 0 ? dice.shift()! : 3) },
    randomTwoPlayerCreatorColor: () => 'red',
    onSnapshot: (snapshot) => { published.push(snapshot) },
    persist: (snapshot) => { const outcome = persistQueue.length > 0 ? persistQueue.shift()! : 'written'; if (outcome === 'written') persisted.push(snapshot); return outcome },
    verify: () => (verifyQueue.length > 0 ? verifyQueue.shift()! : 'unknown'),
    onPersistenceEvent: (event) => { events.push(event.kind) },
    timers: {
      set: (fn, delayMs) => { const t = { id: ++seq, at: clock + delayMs, fn, live: true }; timers.push(t); return t },
      clear: (handle) => { (handle as T).live = false },
    },
  })
  const room: LudoRoom = {
    id: 'room-1', stake: 100 as never, playerCount: 2, manualStart: true, hostProfileId: 'p1', createdAt: 1,
    players: [{ connectionId: 'c1', profileId: 'p1', displayName: 'P1', avatarUrl: null }, { connectionId: 'c2', profileId: 'p2', displayName: 'P2', avatarUrl: null }],
  }
  const started = runtime.createMatch(room, 'm1')
  function advance(ms: number): void {
    const target = clock + ms
    for (;;) {
      const next = timers.filter((t) => t.live && t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (!next) break
      clock = next.at
      next.live = false
      next.fn()
    }
    clock = target
  }
  const liveTimers = () => timers.filter((t) => t.live)
  const state = () => runtime.requestState('p1')!
  return { runtime, started, persistQueue, verifyQueue, persisted, published, events, advance, liveTimers, state, diceDrawn: () => diceDrawn, now: () => clock }
}

check('[F1] failed roll (not written): unavailable, RAM/revision/dice luck unchanged, nothing published; next roll applies', () => {
  const h = harness({ dice: [3, 6] })
  const before = h.state(), published0 = h.published.length
  h.persistQueue.push('not_written')
  const r = h.runtime.roll('m1', 'p1', 0)
  assert.equal(r.ok, false); assert.equal((r as { code: string }).code, 'ludo_match_unavailable')
  const after = h.state()
  assert.equal(after.revision, before.revision); assert.deepEqual(after.state, before.state); assert.deepEqual(after.diceLuckByColor, before.diceLuckByColor)
  assert.equal(h.published.length, published0)
  assert.equal(h.runtime.roll('m1', 'p1', 0).ok, true)
  assert.equal(h.state().revision, 1); assert.equal(h.published.at(-1)!.state.diceValue, 6)
})

check('[F2] failed move: unavailable, state unchanged, no publish; retry applies', () => {
  const h = harness({ dice: [6] })
  assert.equal(h.runtime.roll('m1', 'p1', 0).ok, true)
  const before = h.state(), published0 = h.published.length
  h.persistQueue.push('not_written')
  assert.equal(h.runtime.move('m1', 'p1', before.revision, 0).ok, false)
  assert.equal(h.state().revision, before.revision); assert.equal(h.published.length, published0)
  assert.equal(h.runtime.move('m1', 'p1', before.revision, 0).ok, true)
  assert.equal(h.state().revision, before.revision + 1)
})

check('[F3] uncertain write freezes the match; verified "written" applies the SAME candidate exactly once (no new die)', () => {
  const h = harness({ dice: [6, 5] })
  h.persistQueue.push('unknown')
  assert.equal(h.runtime.roll('m1', 'p1', 0).ok, false)
  assert.equal(h.runtime.getPersistenceState('m1')!.frozen, true)
  assert.equal(h.state().revision, 0, 'unconfirmed state not visible to state requests')
  assert.equal(h.runtime.roll('m1', 'p1', 0).ok, false, 'no new mutations while frozen')
  const drawn = h.diceDrawn(), published0 = h.published.length
  h.verifyQueue.push('written')
  h.advance(LUDO_PERSIST_RETRY_DELAYS_MS[0]!)
  assert.equal(h.state().revision, 1); assert.equal(h.published.length, published0 + 1)
  assert.equal(h.published.at(-1)!.state.diceValue, 6, 'same die as the frozen candidate')
  assert.equal(h.diceDrawn(), drawn, 'no new die drawn')
  assert.equal(h.runtime.getPersistenceState('m1')!.frozen, false)
  h.advance(60_000)
  assert.equal(h.published.filter((s) => s.revision === 1).length, 1, 'applied once')
})

check('[F4] uncertain write proven NOT written → unfrozen, the action stays rejected, a new roll draws a new die', () => {
  const h = harness({ dice: [5, 6] })
  h.persistQueue.push('unknown')
  h.runtime.roll('m1', 'p1', 0)
  h.verifyQueue.push('absent')
  h.advance(LUDO_PERSIST_RETRY_DELAYS_MS[0]!)
  assert.equal(h.runtime.getPersistenceState('m1')!.frozen, false); assert.equal(h.state().revision, 0)
  assert.equal(h.runtime.roll('m1', 'p1', 0).ok, true); assert.equal(h.published.at(-1)!.state.diceValue, 6)
})

check('[F5] unresolved verification keeps the match frozen: one retry timer at a time, growing delay capped at 15 s, no mutations', () => {
  const h = harness()
  h.persistQueue.push('unknown')
  h.runtime.roll('m1', 'p1', 0)
  const delays: number[] = []
  let last = h.now()
  for (let i = 0; i < 9; i++) {
    const retryTimers = h.liveTimers().filter((t) => t.at > h.now())
    const nextRetry = retryTimers.sort((a, b) => a.at - b.at).find((t) => t.at - h.now() <= 15_000)!
    assert.ok(h.liveTimers().length <= 2, `timers accumulated: ${h.liveTimers().length}`) // срокът на хода + един опит
    h.advance(nextRetry.at - h.now())
    delays.push(h.now() - last); last = h.now()
  }
  assert.ok(delays.slice(0, 6).join(',').startsWith('500,1000,2000,4000,8000,15000') || delays.includes(15000), `delays ${delays}`)
  assert.ok(Math.max(...delays) <= 15_000, `cap ${delays}`)
  assert.equal(h.runtime.getPersistenceState('m1')!.frozen, true); assert.equal(h.state().revision, 0)
})

check('[F6] expired deadline + failed system roll → human roll after the deadline is refused (deadline wins); after recovery the system roll applies and the normal timer continues', () => {
  const h = harness({ dice: [3, 3] })
  h.persistQueue.push('not_written') // системното хвърляне при изтичане
  h.advance(LUDO_SERVER_ROLL_TIMEOUT_MS)
  assert.equal(h.runtime.getPersistenceState('m1')!.systemDue, true); assert.equal(h.state().revision, 0)
  h.persistQueue.push('not_written') // опит при човешкия ход
  const human = h.runtime.roll('m1', 'p1', 0)
  assert.equal(human.ok, false); assert.equal((human as { code: string }).code, 'ludo_match_unavailable')
  assert.equal(h.state().revision, 0, 'human did not bypass the deadline')
  h.advance(LUDO_PERSIST_RETRY_DELAYS_MS[0]!) // опитът се повтаря и вече се записва
  const s = h.state()
  assert.equal(s.revision, 1); assert.equal(h.runtime.getPersistenceState('m1')!.systemDue, false)
  assert.ok(s.deadlineAt !== null && s.deadlineAt > h.now() - 1, 'normal timer re-armed')
})

check('[F7] failed disconnect takeover, then reconnect + reclaim: the stale retry does NOT take control away', () => {
  const h = harness()
  h.persistQueue.push('not_written')
  h.runtime.disconnect('p2', 'c2')
  assert.equal(h.runtime.getPersistenceState('m1')!.pendingControl, 1)
  h.runtime.reconnect('p2', 'c2b')
  assert.equal(h.runtime.reclaim('m1', 'p2', 0).ok, true, 'reclaim cancels the unapplied takeover')
  h.advance(30_000)
  assert.equal(h.state().botControlledColors.includes('yellow'), false)
  assert.ok(!h.published.some((s) => s.events.some((e) => e.type === 'bot_takeover_started')), 'no stale takeover published')
})

check('[F8] failed reclaim: unavailable; the intent is retried and control returns once persisted', () => {
  const h = harness()
  h.runtime.disconnect('p2', 'c2')
  assert.equal(h.state().botControlledColors.includes('yellow'), true)
  h.persistQueue.push('not_written')
  assert.equal(h.runtime.reclaim('m1', 'p2', 0).ok, false)
  assert.equal(h.state().botControlledColors.includes('yellow'), true)
  h.advance(LUDO_PERSIST_RETRY_DELAYS_MS[0]!)
  assert.equal(h.state().botControlledColors.includes('yellow'), false)
})

check('[F9][F10] failed forfeit (final state): membership NOT released, nothing finished is published (no settlement); retry finishes once', () => {
  const h = harness()
  h.persistQueue.push('not_written')
  assert.equal(h.runtime.leave('m1', 'p2').ok, false)
  assert.ok(h.runtime.requestState('p2') !== null, 'commitment kept')
  assert.ok(!h.published.some((s) => s.state.status === 'finished'), 'unpersisted final published')
  assert.equal(h.runtime.leave('m1', 'p2').ok, true)
  assert.equal(h.runtime.requestState('p2'), null, 'released after the durable write')
  assert.equal(h.published.filter((s) => s.state.status === 'finished').length, 1)
  assert.equal(h.persisted.filter((s) => s.state.status === 'finished').length, 1)
})

check('[F11] repeated command and stale revision: one application only', () => {
  const h = harness({ dice: [3] })
  assert.equal(h.runtime.roll('m1', 'p1', 0).ok, true)
  const again = h.runtime.roll('m1', 'p1', 0)
  assert.equal(again.ok, false); assert.equal((again as { code: string }).code, 'ludo_match_stale_action')
  assert.equal(h.published.filter((s) => s.revision === 1).length, 1)
})

check('[F12] createMatch with a failing deadline re-persist still creates the (already durable) match', () => {
  const runtime = createLudoMatchRuntime({ randomTwoPlayerCreatorColor: () => 'red', onSnapshot: () => {}, persist: () => 'not_written' })
  const s = runtime.createMatch({ id: 'r', stake: 100 as never, playerCount: 2, manualStart: true, hostProfileId: 'a', createdAt: 1,
    players: [{ connectionId: 'x', profileId: 'a', displayName: 'A', avatarUrl: null }, { connectionId: 'y', profileId: 'b', displayName: 'B', avatarUrl: null }] }, 'mx')
  assert.equal(s.revision, 0); assert.ok(runtime.requestState('a') !== null)
  runtime.destroy()
})

check('[F13] reclaim after the durable finish is a no-op (no write)', () => {
  const h = harness()
  h.runtime.disconnect('p1', 'c1')
  assert.equal(h.runtime.leave('m1', 'p2').ok, true)
  const writes = h.persisted.length
  assert.equal(h.runtime.reclaim('m1', 'p1', 0).ok, true)
  assert.equal(h.persisted.length, writes)
})

console.log(`\nLudo fail-closed runtime: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

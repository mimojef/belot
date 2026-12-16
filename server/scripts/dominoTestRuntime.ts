/**
 * Тестови помощници за runtime на Домино (Етап 3Ж). ТЕСТОВ код — извън server/src; никога не се импортира от продуктовия код.
 *
 *   • FakeClock — изкуствен часовник (може да се движи и назад — за проверката на монотонността);
 *   • FakeScheduler — контролиран scheduler, който моделира цикъла на Node.js: в един „ход“ изпълнява всички изтекли таймери, съществуващи в
 *     началото му (по срок, после по реда на създаване; отменен в същия ход не се изпълнява), а после отложените setImmediate. Пази и отменените
 *     таймери, за да могат тестовете да симулират callback, който вече е бил поставен за изпълнение, въпреки отмяната;
 *   • countingSource — източник на случайност, който брои тегленията (доказва, че остарял callback не консумира случайност).
 */
import type { DominoRandomSource } from '../src/games/domino/engine/index.js'
import type { DominoRuntimeClock, DominoRuntimeScheduler, DominoTimerHandle } from '../src/games/domino/runtime/dominoRuntimeTime.js'

export class FakeClock implements DominoRuntimeClock {
  value: number
  reads = 0
  constructor(start: number) {
    this.value = start
  }
  now(): number {
    this.reads += 1
    return this.value
  }
}

export type FakeTimer = { id: number; at: number; delay: number; callback: () => void; cancelled: boolean; fired: boolean }
type FakeImmediate = { id: number; callback: () => void; cancelled: boolean }

export class FakeScheduler implements DominoRuntimeScheduler {
  readonly timers: FakeTimer[] = []
  private immediates: FakeImmediate[] = []
  private sequence = 0
  turns = 0
  constructor(readonly clock: FakeClock) {}

  setTimer(callback: () => void, delayMs: number): DominoTimerHandle {
    if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) throw new Error(`FakeScheduler: invalid delay ${delayMs}`)
    this.sequence += 1
    const timer: FakeTimer = { id: this.sequence, at: this.clock.value + delayMs, delay: delayMs, callback, cancelled: false, fired: false }
    this.timers.push(timer)
    return timer
  }
  clearTimer(handle: DominoTimerHandle): void {
    ;(handle as FakeTimer).cancelled = true
  }
  setImmediate(callback: () => void): DominoTimerHandle {
    this.sequence += 1
    const immediate: FakeImmediate = { id: this.sequence, callback, cancelled: false }
    this.immediates.push(immediate)
    return immediate
  }
  clearImmediate(handle: DominoTimerHandle): void {
    ;(handle as FakeImmediate).cancelled = true
  }

  /** Активните (неотменени и неизпълнени) таймери. */
  pending(): FakeTimer[] {
    return this.timers.filter((timer) => !timer.cancelled && !timer.fired)
  }
  pendingImmediates(): number {
    return this.immediates.filter((immediate) => !immediate.cancelled).length
  }
  /** Изпълнява отложените setImmediate (тези, създадени по време на изпълнението, остават за следващия път). */
  runImmediates(): number {
    const batch = this.immediates
    this.immediates = []
    let ran = 0
    for (const immediate of batch) {
      if (immediate.cancelled) continue
      immediate.cancelled = true
      ran += 1
      immediate.callback()
    }
    return ran
  }
  /** Един цикъл: всички изтекли таймери, съществуващи в началото (отменен по пътя не се изпълнява), после setImmediate. */
  turn(): number {
    this.turns += 1
    const due = this.pending().filter((timer) => timer.at <= this.clock.value).sort((a, b) => a.at - b.at || a.id - b.id)
    let ran = 0
    for (const timer of due) {
      if (timer.cancelled || timer.fired) continue
      timer.fired = true
      ran += 1
      timer.callback()
    }
    this.runImmediates()
    return ran
  }
  /** Придвижва часовника до `target` (никога назад), като изпълнява цикли за всеки изтекъл срок по пътя. Ограничен брой цикли. */
  advanceTo(target: number, maxTurns = 100_000): number {
    let turns = 0
    for (;;) {
      const next = this.pending().filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (next === undefined) break
      if (next.at > this.clock.value) this.clock.value = next.at
      this.turn()
      turns += 1
      if (turns > maxTurns) throw new Error('FakeScheduler: too many turns (busy loop?)')
    }
    if (target > this.clock.value) this.clock.value = target
    this.runImmediates()
    return turns
  }
  advanceBy(ms: number): number {
    return this.advanceTo(this.clock.value + ms)
  }
  /** Директно извикване на callback на таймер (симулира callback, който е бил поставен за изпълнение въпреки отмяната или по-рано от срока). */
  fire(timer: FakeTimer): void {
    timer.fired = true
    timer.callback()
  }
}

/** Брояч на тегленията от източник на случайност. */
export type CountingSource = DominoRandomSource & { calls: number; failNext: boolean }

export function countingSource(inner: DominoRandomSource): CountingSource {
  const source: CountingSource = {
    calls: 0,
    failNext: false,
    nextInt(maxExclusive: number): number {
      source.calls += 1
      if (source.failNext) {
        source.failNext = false
        return -1
      }
      return inner.nextInt(maxExclusive)
    },
  }
  return source
}

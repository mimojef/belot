// Собственици на цикъла на netFlags (net-recovery S1В-2; ARCHITECTURE A§10.3).
//
// `NetFlagsStore.beginCycle()/endCycle()` е ЕДИН глобален латч (не се брои по референции): повторен `beginCycle()` е
// no-op, а първият `endCycle()` го затваря. Ludo и лоби адаптерите имат собствени цикли, които могат да се застъпят
// (напр. Ludo → лоби при излизане от мач по време на прекъсване): без собственици първият, който приключи, би затворил
// латча под ногите на другия (флаговете биха станали „живи“ по средата на цикъла → аварийното изключване би прекъснало
// цикъл в ход). Тук латчът се държи, докато поне един собственик го ползва: begin при първия, end при последния.
//
// Идемпотентно по собственик: двойно `beginCycle()`/`endCycle()` на един и същ собственик не променя състоянието.

import type { NetFlagsStore } from '../netFlags'

export type CycleFlags = Pick<NetFlagsStore, 'isEnabled' | 'beginCycle' | 'endCycle'>

export type CycleOwners = {
  /** Фасада за един адаптер със същия интерфейс като `NetFlagsStore` (за зависимостите на адаптерите). */
  forOwner: (owner: string) => CycleFlags
  /** Собствениците с активен цикъл (диагностика/тестове). */
  getActiveOwners: () => string[]
}

export function createCycleOwners(flags: CycleFlags): CycleOwners {
  const active = new Set<string>()
  return {
    forOwner(owner) {
      return {
        isEnabled: (name) => flags.isEnabled(name),
        beginCycle() {
          if (active.has(owner)) return
          active.add(owner)
          flags.beginCycle() // no-op, ако латчът вече е вдигнат от друг собственик (запазва се неговата латчната стойност)
        },
        endCycle() {
          if (!active.delete(owner)) return
          if (active.size === 0) flags.endCycle()
        },
      }
    },
    getActiveOwners: () => [...active],
  }
}

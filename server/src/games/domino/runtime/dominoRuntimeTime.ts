// Домино — доверено време и сървърни таймери на runtime (Етап 3Ж).
//
// ЧАСОВНИК. Двигателят няма часовник: runtime подава доверено `now` (цели ms). Продукционният часовник е МОНОТОНЕН и в АБСОЛЮТНИ ms
// (съвместими с бъдещото persistence): при създаването се взема една котва от стенния часовник (Date.now), а след това времето тече само по
// монотонния брояч на процеса (performance.now). Корекция на системния часовник (NTP, ръчна промяна, лятно часово време) след старта НЕ
// мести игровото време — нито напред, нито назад; затова изтекъл срок не може да стане отново валиден. Отклонението спрямо стенния часовник
// при дълга работа е без значение за правилата (сроковете са относителни към приетите преходи); котвата се подновява при рестарт (Етап 4).
// Runtime допълнително НЕ приема по-ранно време от вече подаденото (вкл. при отказани команди) — виж dominoRuntimeCore.ts.
//
// SCHEDULER. Тънка обвивка над setTimeout/clearTimeout и setImmediate/clearImmediate на Node.js. Таймерите на Node.js се базират на
// монотонния часовник на libuv. Runtime държи най-много ЕДИН игрови таймер на мач; няма setInterval и няма периодично обхождане.
// Тестовете подават изкуствен часовник и контролиран scheduler (server/scripts/dominoTestRuntime.ts) — само през вътрешния вход на ядрото.

import { performance } from 'node:perf_hooks'

/** Доверен сървърен часовник: абсолютни цели ms. Runtime прави стойностите монотонни (не приема по-ранно време от вече подаденото). */
export interface DominoRuntimeClock {
  now(): number
}

/** Непрозрачен идентификатор на таймер или отложено извикване. */
export type DominoTimerHandle = unknown

/** Минималният интерфейс към таймерите на сървъра. */
export interface DominoRuntimeScheduler {
  /** Еднократен таймер след `delayMs` (≥ 0). */
  setTimer(callback: () => void, delayMs: number): DominoTimerHandle
  clearTimer(handle: DominoTimerHandle): void
  /** Извикване след текущия цикъл на event loop (след фазата за вход/изход) — за подновяване на бюджета на цикъла. */
  setImmediate(callback: () => void): DominoTimerHandle
  clearImmediate(handle: DominoTimerHandle): void
}

/** Източниците на продукционния часовник (подменят се само в теста за корекция на системния часовник). */
export type DominoClockSources = {
  /** Стенният часовник (ms от епохата) — чете се САМО веднъж, за котвата. */
  wallNow?: () => number
  /** Монотонният брояч на процеса (ms, с дробна част). */
  monotonicNow?: () => number
}

/**
 * Продукционният часовник: котва от стенния часовник + изминалото монотонно време. Стойностите са цели ms, никога не намаляват (монотонният
 * брояч не намалява) и не зависят от корекции на системния часовник след създаването.
 */
export function createDominoMonotonicClock(sources: DominoClockSources = {}): DominoRuntimeClock {
  const wallNow = sources.wallNow ?? Date.now
  const monotonicNow = sources.monotonicNow ?? (() => performance.now())
  const anchorWall = Math.floor(wallNow())
  const anchorMonotonic = monotonicNow()
  if (!Number.isSafeInteger(anchorWall) || anchorWall < 0 || !Number.isFinite(anchorMonotonic)) throw new Error('domino runtime clock: invalid clock sources')
  return {
    now(): number {
      const elapsed = monotonicNow() - anchorMonotonic
      return anchorWall + Math.floor(Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0)
    },
  }
}

/** Scheduler върху таймерите на Node.js. */
export function createNodeDominoScheduler(): DominoRuntimeScheduler {
  return {
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setImmediate: (callback) => setImmediate(callback),
    clearImmediate: (handle) => clearImmediate(handle as ReturnType<typeof setImmediate>),
  }
}

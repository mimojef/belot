// Периодичните job-ове да не стартират всички в един и същи миг. setInterval
// от стартирането на процеса дава една обща фаза (всички 5-минутни таймери
// удрят заедно, а част от тях — и в :41, когато започва почасовият backup).
// Тук първото изпълнение се подравнява към стенния часовник: слотове
// t = offsetMs + k·intervalMs от UTC епохата (за интервали, които делят часа,
// това е фиксирана минута от часа; часовите зони са с цял час отместване).
//
// Не е нов scheduler: един setTimeout до следващия слот, после обикновен
// setInterval със същия период.

/** Под тази стойност (тестове/бърз режим) подравняване няма — обикновен setInterval. */
export const ALIGNED_INTERVAL_MIN_MS = 60_000

/** Милисекунди до следващия слот (винаги в (0, intervalMs]). */
export function msUntilNextSlot(nowMs: number, intervalMs: number, offsetMs: number): number {
  const phase = (((nowMs - offsetMs) % intervalMs) + intervalMs) % intervalMs
  return intervalMs - phase
}

export type AlignedIntervalTimers = {
  now: () => number
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>
  clearInterval: (id: ReturnType<typeof setInterval>) => void
}

const SYSTEM_TIMERS: AlignedIntervalTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id),
}

export type AlignedInterval = {
  stop: () => void
  unref: () => void
}

/**
 * Изпълнява `callback` в слотовете offsetMs + k·intervalMs. Първото
 * изпълнение е в следващия слот (не веднага). `stop()` отменя и чакането, и
 * интервала.
 */
export function startAlignedInterval(
  callback: () => void,
  intervalMs: number,
  offsetMs: number,
  timers: AlignedIntervalTimers = SYSTEM_TIMERS,
): AlignedInterval {
  let timeoutId: ReturnType<typeof setTimeout> | null = null
  let intervalId: ReturnType<typeof setInterval> | null = null
  let unref = false
  const apply = (id: unknown): void => {
    if (unref && typeof id === 'object' && id !== null && 'unref' in id) (id as { unref: () => void }).unref()
  }

  if (intervalMs < ALIGNED_INTERVAL_MIN_MS) {
    intervalId = timers.setInterval(callback, intervalMs)
  } else {
    timeoutId = timers.setTimeout(() => {
      timeoutId = null
      intervalId = timers.setInterval(callback, intervalMs)
      apply(intervalId)
      callback()
    }, msUntilNextSlot(timers.now(), intervalMs, offsetMs))
  }

  return {
    stop: () => {
      if (timeoutId !== null) timers.clearTimeout(timeoutId)
      if (intervalId !== null) timers.clearInterval(intervalId)
      timeoutId = null
      intervalId = null
    },
    unref: () => {
      unref = true
      apply(timeoutId)
      apply(intervalId)
    },
  }
}

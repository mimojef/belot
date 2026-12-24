// Loop guard на автоматичните reload-и (net-recovery S2А; ARCHITECTURE A§3):
// най-много 3 ДЕЙСТВИТЕЛНО задействани автоматични reload-а за 10 минути в един таб.
//
// • Брои се само това, което реално е тръгнало към навигация (`record()` се вика от ReloadGate
//   непосредствено преди `location.replace`) — НЕ заявките, отложените, спрените или отказаните.
// • Хранилище: `sessionStorage` — оцелява при reload на същия таб (точно това е целта), не се споделя
//   между табовете (междутабовата защита е lease, виж reloadLease.ts).
// • Записва се само списък от времеви печати (числа). Невалидни/бъдещи (>60 s) записи се игнорират.
// • Недостъпно/повредено хранилище → защитата не действа (fail-open): иначе грешка в браузъра би
//   блокирала завинаги единствения път за възстановяване. Без таймери.

export const RELOAD_LOOP_MAX = 3
export const RELOAD_LOOP_WINDOW_MS = 10 * 60_000
export const RELOAD_LOOP_STORAGE_KEY = 'pika.net.reload.log'
/** Допуска се малко изпреварване на часовника (смяна на часа) преди запис да се счита за невалиден. */
const FUTURE_SKEW_MS = 60_000
/** Не пази повече от това (достатъчно, за да е ограничен записът). */
const MAX_STORED = 8

export type LoopGuardStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

export type ReloadLoopGuardDeps = {
  getStorage: () => LoopGuardStorage | null
  now: () => number
  /** S2В: отделен брояч (напр. `chunk_failure`); по подразбиране — общият журнал на автоматичните reload-и. */
  storageKey?: string
  /** S2В: праг за този брояч; по подразбиране RELOAD_LOOP_MAX. */
  max?: number
  /**
   * S2В: недостъпно/неработещо хранилище → защитата счита прага за достигнат (fail-closed), вместо да мълчи. За reload, който
   * може да се повтаря безкрайно, без да е бил поискан от потребителя (`chunk_failure`): без запис няма как да се докаже, че не е цикъл.
   */
  failClosed?: boolean
}

export type ReloadLoopGuard = {
  /** true, когато в прозореца вече има RELOAD_LOOP_MAX задействани автоматични reload-а. */
  isTripped: () => boolean
  /** Отчита реално задействан автоматичен reload. */
  record: () => void
  /** Брой валидни записи в прозореца (диагностика/тестове). */
  count: () => number
}

export function createReloadLoopGuard(deps: ReloadLoopGuardDeps): ReloadLoopGuard {
  const storageKey = deps.storageKey ?? RELOAD_LOOP_STORAGE_KEY
  const max = deps.max ?? RELOAD_LOOP_MAX
  function storage(): LoopGuardStorage | null {
    try {
      return deps.getStorage()
    } catch {
      return null
    }
  }

  function storageReadable(): boolean {
    try {
      const target = storage()
      if (target === null) return false
      target.getItem(storageKey)
      return true
    } catch {
      return false
    }
  }

  function read(current: number): number[] {
    try {
      const raw = storage()?.getItem(storageKey)
      if (raw === null || raw === undefined) return []
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      return parsed
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
        .filter((at) => at > current - RELOAD_LOOP_WINDOW_MS && at <= current + FUTURE_SKEW_MS)
    } catch {
      return []
    }
  }

  return {
    isTripped() {
      if (deps.failClosed === true && !storageReadable()) return true
      return read(deps.now()).length >= max
    },
    record() {
      const current = deps.now()
      try {
        const next = [...read(current), current].slice(-MAX_STORED)
        storage()?.setItem(storageKey, JSON.stringify(next))
      } catch {
        // Недостъпно хранилище — защитата деградира (fail-open).
      }
    },
    count: () => read(deps.now()).length,
  }
}

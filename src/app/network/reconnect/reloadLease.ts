// Междутабов lease на автоматичния reload (net-recovery S2А; ARCHITECTURE A§3):
// най-много 1 автоматичен reload в минута за origin.
//
// ВАЖНО: обикновено четене/писане на localStorage НЕ е заключване — два таба могат да прочетат
// „свободно“ преди някой да е записал. Затова протоколът е на две стъпки + сериализация:
//   1) tryClaim() — вземане на претенция: прочита състоянието; ако друг таб държи пресен „done“
//      (<60 s) или пресен „claim“ (<5 s) → отказ; иначе записва {id, at, st:'claim'} със собствения
//      си идентификатор и ГО ПРОЧИТА ОТНОВО — ако записът не е нашият, друг таб е пишел по-късно → отказ.
//      Едно единствено място за запис означава, че от две едновременни претенции остава най-много една.
//   2) commit() — окончателно потвърждение непосредствено преди навигацията (≥300 ms по-късно, след
//      изчистване на кеша, т.е. записите вече са се разпространили): в критична секция, сериализирана между
//      табовете чрез Web Locks (`navigator.locks`, exclusive, с опашка — секцията е синхронна и кратка, така че
//      чакането е ограничено; ReloadGate допълнително ограничава потвърждението по време), прочита записа и
//      успява само ако той е нашата претенция (или е свободен/изтекъл); тогава записва {id, at, st:'done'}.
//      Без Web Locks критичната секция се изпълнява без заключване — претенцията + повторното четене остават
//      единствената защита (най-добро усилие; проверено в тестовете с „забавено разпространение“ на записите).
// След отказ при commit този таб не прави нови претенции RELOAD_CLAIM_TTL_MS (иначе би въртял цикъл).
// Недостъпно/повредено хранилище → не може да се координира → разрешава се (fail-open, както досега).
// Без таймери и без постоянно четене: хранилището се докосва само при решение за reload.

export const RELOAD_LEASE_KEY = 'pika.net.reload.lease'
export const RELOAD_LEASE_LOCK_NAME = 'pika.net.reload.lease'
export const RELOAD_LEASE_MS = 60_000
export const RELOAD_CLAIM_TTL_MS = 5_000
/** Малък добавък към срока за преглед — да не се преглежда ТОЧНО в края на lease (часовникът не е перфектен). */
export const RELOAD_LEASE_RECHECK_PAD_MS = 250
/** Допуска се малко изпреварване на часовника преди записът да се счита за невалиден. */
const FUTURE_SKEW_MS = 60_000

export type LeaseStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

/** Минималната част от `navigator.locks`, която ползваме. */
export type LeaseLocks = {
  request: (name: string, options: { mode: 'exclusive'; ifAvailable?: boolean }, callback: (lock: unknown) => unknown) => Promise<unknown>
}

/** Най-дълго чакане на заключването при потвърждение; след него reload се отказва (и този таб прави пауза). */
export const RELOAD_LEASE_LOCK_TIMEOUT_MS = 2_000

export type ReloadLeaseDeps = {
  getStorage: () => LeaseStorage | null
  now: () => number
  /** Уникален за страницата идентификатор (не е идентификатор на потребител). */
  instanceId: string
  getLocks?: () => LeaseLocks | null
  /** Еднократен таймер за ограничаване на чакането на заключването (само по време на потвърждение). Липсва → без ограничение. */
  setTimeout?: (callback: () => void, delayMs: number) => unknown
}

export type LeaseClaim = { granted: true } | { granted: false; retryInMs: number }

export type ReloadLease = {
  tryClaim: () => LeaseClaim
  /** Окончателно потвърждение преди навигацията. true → този таб презарежда (записва „done“). */
  commit: () => boolean | Promise<boolean>
}

type LeaseRecord = { id: string; at: number; st: 'claim' | 'done' }

function parseRecord(raw: string | null | undefined): LeaseRecord | null {
  if (raw === null || raw === undefined) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) return null
    const record = value as Record<string, unknown>
    if (typeof record.id !== 'string' || record.id.length === 0 || record.id.length > 40) return null
    if (typeof record.at !== 'number' || !Number.isFinite(record.at)) return null
    if (record.st !== 'claim' && record.st !== 'done') return null
    return { id: record.id, at: record.at, st: record.st }
  } catch {
    return null
  }
}

export function createReloadLease(deps: ReloadLeaseDeps): ReloadLease {
  let lostUntil = 0

  function storage(): LeaseStorage | null {
    try {
      return deps.getStorage()
    } catch {
      return null
    }
  }

  function read(): LeaseRecord | null {
    try {
      return parseRecord(storage()?.getItem(RELOAD_LEASE_KEY))
    } catch {
      return null
    }
  }

  function write(record: LeaseRecord): boolean {
    try {
      const target = storage()
      if (target === null) return false
      target.setItem(RELOAD_LEASE_KEY, JSON.stringify(record))
      return true
    } catch {
      return false
    }
  }

  /** Колко още ms важи чужд запис (0 — не важи). */
  function remainingMs(record: LeaseRecord, now: number): number {
    if (record.at > now + FUTURE_SKEW_MS) return 0 // невалиден запис от бъдещето
    const ttl = record.st === 'done' ? RELOAD_LEASE_MS : RELOAD_CLAIM_TTL_MS
    return Math.max(0, ttl - (now - record.at))
  }

  function foreignRemainingMs(now: number): number {
    const record = read()
    if (record === null || record.id === deps.instanceId) return 0
    return remainingMs(record, now)
  }

  function section(): boolean {
    const now = deps.now()
    if (foreignRemainingMs(now) > 0) return false // друг таб е презаредил или държи по-нова претенция
    write({ id: deps.instanceId, at: now, st: 'done' })
    return true
  }

  return {
    tryClaim() {
      const now = deps.now()
      if (now < lostUntil) return { granted: false, retryInMs: lostUntil - now + RELOAD_LEASE_RECHECK_PAD_MS }
      const foreign = foreignRemainingMs(now)
      if (foreign > 0) return { granted: false, retryInMs: foreign + RELOAD_LEASE_RECHECK_PAD_MS }
      if (!write({ id: deps.instanceId, at: now, st: 'claim' })) return { granted: true } // няма хранилище → не може да се координира
      const after = read()
      if (after === null) return { granted: true } // записът не е останал (хранилището го гълта) → не може да се координира
      if (after.id !== deps.instanceId) return { granted: false, retryInMs: RELOAD_CLAIM_TTL_MS + RELOAD_LEASE_RECHECK_PAD_MS }
      return { granted: true }
    },

    commit() {
      const fail = (): boolean => {
        lostUntil = deps.now() + RELOAD_CLAIM_TTL_MS
        return false
      }
      let locks: LeaseLocks | null = null
      try {
        locks = deps.getLocks?.() ?? null
      } catch {
        locks = null
      }
      if (locks === null) return section() ? true : fail()
      const attempt = locks
        .request(RELOAD_LEASE_LOCK_NAME, { mode: 'exclusive' }, (lock) => (lock === null ? false : section()))
        .then(
          (granted) => (granted === true ? true : fail()),
          () => (section() ? true : fail()), // Web Locks недостъпен (напр. изолиран контекст) → критична секция без заключване
        )
      const startTimer = deps.setTimeout
      if (startTimer === undefined) return attempt
      // Заключване, което не се освобождава, не бива да държи reload завинаги: след срока → отказ и пауза (без цикъл).
      return new Promise<boolean>((resolve) => {
        let settled = false
        const finish = (ok: boolean): void => {
          if (settled) return
          settled = true
          resolve(ok)
        }
        attempt.then(finish, () => { if (!settled) finish(fail()) })
        startTimer(() => { if (!settled) finish(fail()) }, RELOAD_LEASE_LOCK_TIMEOUT_MS)
      })
    },
  }
}

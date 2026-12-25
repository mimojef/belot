// netFlags — клиентско хранилище (net-recovery S1Φ; ARCHITECTURE A§10.2–A§10.3).
//
// Сървърът праща { rev, flags } в `connected` (авторитетно състояние на връзката) и в
// `net_flags` (live, при реална промяна). Хранилището НИКОГА не отваря и не затваря
// сокети: флаговете променят само решения при СЛЕДВАЩО събитие (I-4).
//
//   • Липсващо/невалидно състояние = всичко изключено (fail-closed).
//   • Live съобщение се приема само ако rev е по-голям от текущия; `connected` е
//     авторитетно за новата връзка (липсата му значи „всичко изключено“).
//   • Непознати имена се игнорират (напред-съвместимост).
//   • ефективен(флаг) = процент > 0 И (override ?? bucket < процента). bucket (0..99) е случайно
//     число в localStorage (`pika.net.bucket`); не е идентификатор на потребител/устройство.
//     Локалният override НИКОГА не заобикаля сървъра: при процент 0 (аварийно изключване, липсващо
//     състояние, рестарт без файл, стар сървър) флагът е изключен, каквото и да е записано в
//     `pika.net.override`; override=0 винаги изключва, override=1 включва само в рамките на
//     флаг, който сървърът изрично държи на > 0.
//   • Клас A (латчван по цикъл): стойността се фиксира при beginCycle() и важи до
//     endCycle(); промяна по време на цикъл е „pending“ и се прилага при следващия.
//     Латчът е с горна граница във времето (NET_FLAGS_MAX_CYCLE_MS): „забравен“ цикъл
//     (грешка на извикващия) не може завинаги да държи аварийно изключен флаг включен.
//     Клас B (моментален): важи веднага.
//
// Модулът няма импорти от игри и от reconnect механизмите; браузърните зависимости се
// подават отвън (за тестове).

export type NetFlagClass = 'A' | 'B'

/** Каталог (A§10.4): име → клас. Само новите поведенчески механизми са зад флагове. */
export const NET_FLAG_CATALOG = {
  telemetry: 'B',
  ludoCtx: 'A',
  ludoLiveness: 'A',
  ludoEndResolve: 'A',
  svaraCtx: 'A',
  dominoCtx: 'A',
  lobbyReconcile: 'A',
  lobbySoftRetry: 'A',
  firstConnectNoReload: 'A',
  reloadPolicy: 'B',
  supervisor: 'A',
  wakeObserve: 'B',
  wakeAct: 'A',
  pwaSafe: 'B',
} as const satisfies Record<string, NetFlagClass>

export type NetFlagName = keyof typeof NET_FLAG_CATALOG

export const NET_FLAG_NAMES = Object.keys(NET_FLAG_CATALOG) as NetFlagName[]
export const NET_BUCKET_STORAGE_KEY = 'pika.net.bucket'
export const NET_OVERRIDE_STORAGE_KEY = 'pika.net.override'
export const NET_BUCKET_COUNT = 100
/** Най-дългият живот на латч на клас A: след него цикълът се счита за приключил (без таймер — по време). */
export const NET_FLAGS_MAX_CYCLE_MS = 10 * 60_000

// S1В-3: „последно известно“ състояние на флагове, нужни ПРЕДИ първото `connected` на страницата.
// Сървърът праща флаговете само в `connected`; страница, чието първо свързване пропада, никога не получава такова
// съобщение — без запомнено състояние `firstConnectNoReload` би бил завинаги изключен точно в случая, за който е.
// Затова от последното авторитетно състояние се пази само името на тези флагове (с процента им) и се ползва само
// докато страницата още няма авторитетно състояние. Срок — извън него (или при липса/повреда) → изключено (fail-closed).
// Първото `connected`/`net_flags` го замества веднага и завинаги за тази страница: запомненото НИКОГА не отменя
// авторитетно получено състояние (в т.ч. нулевите флагове) — и при неуспешен запис на нулата старият запис се премахва.
// Срокът е кратък (30 мин): запомненото е само мост за страница, заредена скоро след последно успешно свързване.
export const NET_FLAGS_LAST_KNOWN_KEY = 'pika.net.flags.last'
export const NET_FLAGS_LAST_KNOWN_TTL_MS = 30 * 60_000
/** Непроменена стойност се подновява най-много толкова често (по-малко от срока — иначе стабилен флаг би изтичал между записите). */
export const NET_FLAGS_LAST_KNOWN_REFRESH_MS = 5 * 60_000
// S2Б: + `supervisor` — watchdog за висящо първоначално свързване (CONNECTING без `close`) трябва да знае флага ПРЕДИ първото
// `connected`; действа само заедно с `firstConnectNoReload` (без него висящото свързване се оставя както досега).
export const NET_FLAGS_PRE_CONNECT: readonly NetFlagName[] = ['firstConnectNoReload', 'supervisor']

export type NetFlagsSnapshot = {
  rev: number
  /** Процент cohort (0..100) само за познатите флагове със стойност > 0. */
  flags: Partial<Record<NetFlagName, number>>
}

export type NetFlagsChange = { rev: number; changed: NetFlagName[] }

export type NetFlagsStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  /** По избор: аварийно премахване на запомненото състояние, когато нулата не може да се запише. */
  removeItem?: (key: string) => void
}

export type NetFlagsStoreDeps = {
  /** localStorage (или негова подмяна); хвърля/липсва → bucket важи само за тази страница. */
  getStorage?: () => NetFlagsStorage | null
  /** Случайно цяло число в [0, max). По подразбиране crypto.getRandomValues. */
  random?: (max: number) => number
  /** Часовник (за горната граница на латча). */
  now?: () => number
}

export type NetFlagsStore = {
  /** Авторитетно състояние от `connected` (липсва/невалидно → всичко изключено). */
  applyConnected: (raw: unknown) => void
  /** Live `net_flags`: true, ако е приложено (rev > текущия и валидно). */
  applyLive: (message: unknown) => boolean
  /** Ефективна стойност: процент > 0 И (override ?? bucket < процента). За клас A — латчнатата, докато трае цикъл. */
  isEnabled: (name: NetFlagName) => boolean
  /** Сървърният процент за флага (0, ако е изключен/непознат). Без override и без латч. */
  getPercent: (name: NetFlagName) => number
  /** Имената на включените (ефективно) флагове — за телеметрията. */
  getEnabledNames: () => NetFlagName[]
  /** Клас A: фиксира стойностите за новия цикъл (идемпотентно при активен цикъл). */
  beginCycle: () => void
  /** Клас A: краят на цикъла; от следващия beginCycle() важат актуалните стойности. */
  endCycle: () => void
  /** Клас A: има ли промяна по време на цикъла, която още не е приложена. */
  hasPending: () => boolean
  getSnapshot: () => NetFlagsSnapshot
  getBucket: () => number
  subscribe: (listener: (change: NetFlagsChange) => void) => () => void
}

function defaultStorage(): NetFlagsStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function defaultRandom(max: number): number {
  try {
    const bytes = new Uint32Array(1)
    crypto.getRandomValues(bytes)
    return bytes[0]! % max
  } catch {
    return Math.floor(Math.random() * max)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Валидира `{ rev, flags }`; непознати имена и невалидни стойности се отхвърлят (→ 0). */
export function normalizeNetFlags(raw: unknown): NetFlagsSnapshot | null {
  if (!isRecord(raw)) return null
  const rev = raw.rev
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 0) return null
  const flags: Partial<Record<NetFlagName, number>> = {}
  if (isRecord(raw.flags)) {
    for (const name of NET_FLAG_NAMES) {
      if (!Object.hasOwn(raw.flags, name)) continue
      const value = raw.flags[name]
      if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 100) flags[name] = value
    }
  }
  return { rev, flags }
}

export function parseNetFlagsOverride(raw: string | null): Partial<Record<NetFlagName, boolean>> {
  if (raw === null) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!isRecord(parsed)) return {}
  const result: Partial<Record<NetFlagName, boolean>> = {}
  for (const name of NET_FLAG_NAMES) {
    if (!Object.hasOwn(parsed, name)) continue
    const value = parsed[name]
    if (value === 1 || value === true) result[name] = true
    else if (value === 0 || value === false) result[name] = false
  }
  return result
}

export function createNetFlagsStore(deps: NetFlagsStoreDeps = {}): NetFlagsStore {
  const getStorage = deps.getStorage ?? defaultStorage
  const random = deps.random ?? defaultRandom
  const now = deps.now ?? Date.now

  let bucket: number | null = null
  let lastKnownJson: string | null = null
  let lastKnownWrittenAt = 0

  /** Само флаговете от `NET_FLAGS_PRE_CONNECT`, само в срок и само валидни; всичко друго → празно (fail-closed). */
  function readLastKnown(): Partial<Record<NetFlagName, number>> {
    const storage = getStorage()
    if (storage === null) return {}
    try {
      const raw = storage.getItem(NET_FLAGS_LAST_KNOWN_KEY)
      if (raw === null) return {}
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed) || typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) return {}
      const age = now() - parsed.at
      if (age < 0 || age > NET_FLAGS_LAST_KNOWN_TTL_MS) return {}
      if (!isRecord(parsed.flags)) return {}
      const flags: Partial<Record<NetFlagName, number>> = {}
      for (const name of NET_FLAGS_PRE_CONNECT) {
        const percent = parsed.flags[name]
        if (typeof percent === 'number' && Number.isInteger(percent) && percent > 0 && percent <= 100) flags[name] = percent
      }
      lastKnownJson = JSON.stringify(flags)
      lastKnownWrittenAt = parsed.at
      return flags
    } catch {
      return {}
    }
  }

  /** Записва последното авторитетно състояние (само запомнените флагове); при непроменена стойност — не по-често от обновяването. */
  function persistLastKnown(next: NetFlagsSnapshot): void {
    const storage = getStorage()
    if (storage === null) return
    const flags: Partial<Record<NetFlagName, number>> = {}
    for (const name of NET_FLAGS_PRE_CONNECT) {
      const percent = next.flags[name]
      if (typeof percent === 'number' && percent > 0) flags[name] = percent
    }
    const json = JSON.stringify(flags)
    const current = now()
    if (json === lastKnownJson && current - lastKnownWrittenAt < NET_FLAGS_LAST_KNOWN_REFRESH_MS) return
    try {
      storage.setItem(NET_FLAGS_LAST_KNOWN_KEY, JSON.stringify({ at: current, flags }))
      lastKnownJson = json
      lastKnownWrittenAt = current
    } catch {
      // Записът пропадна (квота/частен режим). Ако новото авторитетно състояние е „няма включени“, старият запис с по-висок
      // процент не бива да оцелее — опитва се премахване; иначе е без значение (без запис няма запомнено състояние).
      if (json === '{}') {
        try { storage.removeItem?.(NET_FLAGS_LAST_KNOWN_KEY) } catch { /* няма какво повече */ }
      }
    }
  }

  // До първото авторитетно състояние (rev 0) важи само запомненото; всеки валиден `connected`/`net_flags` го замества.
  let snapshot: NetFlagsSnapshot = { rev: 0, flags: readLastKnown() }
  let cycleActive = false
  let latched: Partial<Record<NetFlagName, boolean>> | null = null
  let latchedAt = 0
  const listeners = new Set<(change: NetFlagsChange) => void>()

  function readBucket(): number {
    if (bucket !== null) return bucket
    const storage = getStorage()
    if (storage !== null) {
      try {
        const stored = storage.getItem(NET_BUCKET_STORAGE_KEY)
        if (stored !== null && /^\d{1,2}$/.test(stored)) {
          const parsed = Number(stored)
          if (parsed >= 0 && parsed < NET_BUCKET_COUNT) {
            bucket = parsed
            return parsed
          }
        }
      } catch { /* недостъпно хранилище — bucket само за тази страница */ }
    }
    const generated = random(NET_BUCKET_COUNT)
    bucket = generated
    if (storage !== null) {
      try { storage.setItem(NET_BUCKET_STORAGE_KEY, String(generated)) } catch { /* без значение */ }
    }
    return generated
  }

  function readOverride(): Partial<Record<NetFlagName, boolean>> {
    const storage = getStorage()
    if (storage === null) return {}
    try {
      return parseNetFlagsOverride(storage.getItem(NET_OVERRIDE_STORAGE_KEY))
    } catch {
      return {}
    }
  }

  function liveEffective(name: NetFlagName): boolean {
    const percent = snapshot.flags[name] ?? 0
    // Сървърът има последната дума: процент 0 (аварийно изключване и т.н.) → изключено, независимо от override.
    if (percent <= 0) return false
    const override = readOverride()[name]
    if (override !== undefined) return override
    return readBucket() < percent
  }

  /** Латч, по-стар от горната граница, се отхвърля (цикълът е „забравен“). */
  function dropStaleLatch(): void {
    if (cycleActive && now() - latchedAt > NET_FLAGS_MAX_CYCLE_MS) {
      cycleActive = false
      latched = null
    }
  }

  function isEnabled(name: NetFlagName): boolean {
    if (NET_FLAG_CATALOG[name] === 'A') {
      dropStaleLatch()
      if (cycleActive && latched !== null) return latched[name] === true
    }
    return liveEffective(name)
  }

  function replace(next: NetFlagsSnapshot): void {
    const changed: NetFlagName[] = []
    for (const name of NET_FLAG_NAMES) {
      if ((snapshot.flags[name] ?? 0) !== (next.flags[name] ?? 0)) changed.push(name)
    }
    const revChanged = next.rev !== snapshot.rev
    snapshot = next
    persistLastKnown(next)
    if (!revChanged && changed.length === 0) return
    for (const listener of [...listeners]) {
      try { listener({ rev: next.rev, changed }) } catch { /* слушателят не нарушава хранилището */ }
    }
  }

  return {
    applyConnected(raw) {
      replace(normalizeNetFlags(raw) ?? { rev: 0, flags: {} })
    },
    applyLive(message) {
      if (!isRecord(message)) return false
      const next = normalizeNetFlags(message)
      if (next === null || next.rev <= snapshot.rev) return false
      replace(next)
      return true
    },
    isEnabled,
    getPercent: (name) => snapshot.flags[name] ?? 0,
    getEnabledNames: () => NET_FLAG_NAMES.filter((name) => isEnabled(name)),
    beginCycle() {
      dropStaleLatch()
      if (cycleActive) return
      const values: Partial<Record<NetFlagName, boolean>> = {}
      for (const name of NET_FLAG_NAMES) {
        if (NET_FLAG_CATALOG[name] === 'A') values[name] = liveEffective(name)
      }
      latched = values
      latchedAt = now()
      cycleActive = true
    },
    endCycle() {
      cycleActive = false
      latched = null
    },
    hasPending() {
      dropStaleLatch()
      if (!cycleActive || latched === null) return false
      return NET_FLAG_NAMES.some((name) => NET_FLAG_CATALOG[name] === 'A' && liveEffective(name) !== (latched![name] === true))
    },
    getSnapshot: () => ({ rev: snapshot.rev, flags: { ...snapshot.flags } }),
    getBucket: readBucket,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

// S1В-1 (net-recovery, D8) — запазване на недовършения текст в личния и лоби чата
// при презареждане на страницата. Виж docs/net-recovery/ARCHITECTURE.md A§9.3.
//
// Независима функционалност: без feature flag, без `netFlags`, без импорти от reconnect
// механизмите (T-DR12). Модулът е чист — достъпът до браузъра е през инжектирана среда
// (`DraftStoreEnv`), за да се тества с виртуален часовник и фалшиво хранилище.
//
// Правила:
//  • Ключ `pika.draft.v1:{profileId}:{kind}:{id}` — профилът е част от ключа (изолация);
//    `kind` ∈ personal | lobby; `id` = friendshipId (за лобито — константа).
//  • Стойност `{ t: текст, at: време }` — само текст. ≤4 KB, ≤20 записа на профил, TTL 24 ч.
//  • Запис с debounce; принудителен flush при pagehide / visibilitychange→hidden.
//  • Профилът се чете от текущата сесия при ВСЯКО обръщане; смяна/изход → нов `generation`,
//    отменени чакащи записи, изтрити записи на стария профил (при boot — на всички чужди).
//  • Изпращане: `beginSend` → `completeSend`. Успехът изчиства САМО изпратената версия;
//    по-нов текст (по-голяма `version`) остава; закъснял callback на друг профил/поколение
//    се игнорира изцяло. Неуспех → черновата остава.
//  • Всеки достъп до хранилището е в try/catch (недостъпно, повредено, квота) → деградира
//    безшумно; чатът продължава с чернова само в паметта.
//  • НИКОГА не изпраща нищо — възстановеният текст само се слага в полето.

export type DraftKind = 'personal' | 'lobby'

export const DRAFT_KEY_PREFIX = 'pika.draft.v1:'
/** Лоби чатът е един за всички → константен идентификатор. */
export const LOBBY_DRAFT_ID = 'lobby'
export const DRAFT_DEBOUNCE_MS = 400
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000
/** Максимален размер на един записан запис (UTF-8 байтове на сериализираната стойност). */
export const DRAFT_MAX_ENTRY_BYTES = 4096
export const DRAFT_MAX_ENTRIES_PER_PROFILE = 20

/** Минималната част от `Storage`, нужна на модула (подменя се в тестове). */
export interface DraftStorage {
  readonly length: number
  key(index: number): string | null
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface DraftTimers {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface DraftStoreEnv {
  /** Профилът на ТЕКУЩАТА удостоверена сесия; `null` — няма (гост, изход, още непотвърдена сесия). */
  getProfileId(): string | null
  /** `sessionStorage` или `null`, ако е недостъпно (частен режим, политика). Може да хвърля. */
  getStorage(): DraftStorage | null
  now(): number
  timers: DraftTimers
}

export interface DraftSessionChange {
  changed: boolean
  /** Профилът, който е бил до промяната (`null` — нямало е). */
  previousProfileId: string | null
  profileId: string | null
  generation: number
}

export interface DraftSendTicket {
  readonly profileId: string
  readonly generation: number
  readonly slotKey: string
  /** Версията на черновата в момента на изпращането. */
  readonly versionAtSend: number
}

/**
 * cleared — изпратената версия е още текущата: изчисти полето (и хранилището е изчистено);
 * newer   — между това потребителят е променил текста: НЕ пипай полето, по-новият текст остава;
 * kept    — изпращането е неуспешно: черновата остава;
 * stale   — профилът/поколението е сменено: игнорирай изцяло (нито поле, нито хранилище).
 */
export type DraftSendOutcome = 'cleared' | 'newer' | 'kept' | 'stale'

interface Slot {
  kind: DraftKind
  id: string
  version: number
  text: string
  timer: unknown | null
}

interface StoredEntry {
  key: string
  at: number
}

const encode = (value: string): string => encodeURIComponent(value)

function utf8Length(value: string): number {
  try {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(value).length
  } catch { /* резервен вариант по-долу */ }
  return value.length * 3
}

export function createDraftStore(env: DraftStoreEnv) {
  let profileId: string | null = null
  let generation = 0
  const slots = new Map<string, Slot>()

  const slotKeyOf = (kind: DraftKind, id: string): string => `${kind}:${encode(id)}`
  const storageKeyOf = (profile: string, kind: DraftKind, id: string): string =>
    `${DRAFT_KEY_PREFIX}${encode(profile)}:${kind}:${encode(id)}`
  const profilePrefixOf = (profile: string): string => `${DRAFT_KEY_PREFIX}${encode(profile)}:`

  function storage(): DraftStorage | null {
    try { return env.getStorage() } catch { return null }
  }

  /** Всички наши ключове в хранилището (събрани предварително — безопасно за изтриване). */
  function ownKeys(target: DraftStorage): string[] {
    const keys: string[] = []
    try {
      for (let index = 0; index < target.length; index += 1) {
        const key = target.key(index)
        if (key !== null && key.startsWith(DRAFT_KEY_PREFIX)) keys.push(key)
      }
    } catch { /* недостъпно хранилище */ }
    return keys
  }

  function removeKey(target: DraftStorage, key: string): void {
    try { target.removeItem(key) } catch { /* без значение */ }
  }

  /** Валиден непрострочен запис или `null` (повредените/простроченните се изтриват). */
  function readEntry(target: DraftStorage, key: string): { t: string; at: number } | null {
    let raw: string | null
    try { raw = target.getItem(key) } catch { return null }
    if (raw === null) return null
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) {
        const record = parsed as Record<string, unknown>
        if (typeof record.t === 'string' && typeof record.at === 'number' && Number.isFinite(record.at)) {
          if (env.now() - record.at <= DRAFT_TTL_MS && record.at <= env.now() + 60_000) return { t: record.t, at: record.at }
        }
      }
    } catch { /* повредена стойност → изтрива се по-долу */ }
    removeKey(target, key)
    return null
  }

  function cancelTimer(slot: Slot): void {
    if (slot.timer !== null) {
      try { env.timers.clearTimeout(slot.timer) } catch { /* без значение */ }
      slot.timer = null
    }
  }

  function removeProfileEntries(target: DraftStorage, profile: string): void {
    const prefix = profilePrefixOf(profile)
    for (const key of ownKeys(target)) if (key.startsWith(prefix)) removeKey(target, key)
  }

  function purgeOtherProfiles(target: DraftStorage, current: string): void {
    const prefix = profilePrefixOf(current)
    for (const key of ownKeys(target)) {
      if (!key.startsWith(prefix)) { removeKey(target, key); continue }
      readEntry(target, key) // простроченните/повредените на текущия профил също се махат
    }
  }

  /** Записите на профила (валидни) — за лимита. */
  function profileEntries(target: DraftStorage, profile: string): StoredEntry[] {
    const prefix = profilePrefixOf(profile)
    const entries: StoredEntry[] = []
    for (const key of ownKeys(target)) {
      if (!key.startsWith(prefix)) continue
      const entry = readEntry(target, key)
      if (entry !== null) entries.push({ key, at: entry.at })
    }
    return entries
  }

  /** Освобождава място за нов запис: най-старите излизат при ≥ лимита. */
  function makeRoom(target: DraftStorage, profile: string, keyToWrite: string, extra = 0): void {
    const entries = profileEntries(target, profile).filter((entry) => entry.key !== keyToWrite).sort((a, b) => a.at - b.at)
    const keep = Math.max(0, DRAFT_MAX_ENTRIES_PER_PROFILE - 1 - extra)
    while (entries.length > keep) removeKey(target, entries.shift()!.key)
  }

  function removeEntry(kind: DraftKind, id: string): void {
    const target = storage()
    if (target === null || profileId === null) return
    removeKey(target, storageKeyOf(profileId, kind, id))
  }

  function writeSlot(slot: Slot): void {
    const target = storage()
    if (target === null || profileId === null) return
    const key = storageKeyOf(profileId, slot.kind, slot.id)
    if (slot.text.trim() === '') { removeKey(target, key); return }
    const value = JSON.stringify({ t: slot.text, at: env.now() })
    // Над лимита: старият запис би върнал ОСТАРЯЛ текст при възстановяване → изтрива се.
    if (utf8Length(value) > DRAFT_MAX_ENTRY_BYTES) { removeKey(target, key); return }
    try {
      makeRoom(target, profileId, key)
      try {
        target.setItem(key, value)
      } catch {
        // Квота: опит с освобождаване на най-старите записи на профила, веднъж; иначе — безшумно.
        makeRoom(target, profileId, key, 5)
        try { target.setItem(key, value) } catch { removeKey(target, key) }
      }
    } catch { /* недостъпно хранилище */ }
  }

  /**
   * Сверява профила със средата. При смяна/изход: ново поколение, отменени чакащи записи,
   * изтрити записи на стария профил; когато има нов профил — изтрити записите на ВСИЧКИ чужди
   * профили (boot/смяна) и на просрочените.
   */
  function syncSession(): DraftSessionChange {
    let next: string | null
    try { next = env.getProfileId() } catch { next = null }
    if (next === '') next = null
    if (next === profileId) return { changed: false, previousProfileId: profileId, profileId, generation }
    const previous = profileId
    generation += 1
    for (const slot of slots.values()) cancelTimer(slot)
    slots.clear()
    const target = storage()
    if (target !== null) {
      if (previous !== null) removeProfileEntries(target, previous)
      if (next !== null) purgeOtherProfiles(target, next)
    }
    profileId = next
    return { changed: true, previousProfileId: previous, profileId: next, generation }
  }

  function ensureSlot(kind: DraftKind, id: string): Slot {
    const key = slotKeyOf(kind, id)
    let slot = slots.get(key)
    if (slot === undefined) {
      slot = { kind, id, version: 0, text: '', timer: null }
      slots.set(key, slot)
    }
    return slot
  }

  function onDebounce(slotKey: string, scheduledVersion: number, scheduledGeneration: number): void {
    syncSession()
    if (scheduledGeneration !== generation) return
    const slot = slots.get(slotKey)
    if (slot === undefined || slot.version !== scheduledVersion) return
    slot.timer = null
    writeSlot(slot)
  }

  /** Потребителят промени текста. Записът е с debounce; празен текст изтрива записа веднага. */
  function setText(kind: DraftKind, id: string, text: string): void {
    syncSession()
    if (profileId === null) return
    const slot = ensureSlot(kind, id)
    slot.version += 1
    slot.text = text
    cancelTimer(slot)
    if (text.trim() === '') {
      removeEntry(kind, id)
      return
    }
    const scheduledVersion = slot.version
    const scheduledGeneration = generation
    const slotKey = slotKeyOf(kind, id)
    slot.timer = env.timers.setTimeout(() => onDebounce(slotKey, scheduledVersion, scheduledGeneration), DRAFT_DEBOUNCE_MS)
  }

  /** Принудителен запис на всички чакащи (pagehide / visibilitychange→hidden). */
  function flush(): void {
    syncSession()
    if (profileId === null) return
    for (const slot of slots.values()) {
      if (slot.timer === null) continue
      cancelTimer(slot)
      writeSlot(slot)
    }
  }

  /**
   * Възстановява записания текст за разговор на ТЕКУЩИЯ профил или `null`.
   * Извиква се лениво при отваряне на разговора; не променя версията и не изпраща нищо.
   */
  function restore(kind: DraftKind, id: string): string | null {
    syncSession()
    if (profileId === null) return null
    const target = storage()
    if (target === null) return null
    const entry = readEntry(target, storageKeyOf(profileId, kind, id))
    if (entry === null || entry.t.trim() === '') return null
    const slot = ensureSlot(kind, id)
    if (slot.timer === null && slot.version === 0) slot.text = entry.t
    return entry.t
  }

  /**
   * S2А: РЕАЛНО потвърден запис — текстът се чете обратно от хранилището и трябва да съвпада точно.
   * false при липса на профил/хранилище, отказан запис (квота, частен режим, над лимита) или различен текст.
   * Не променя нищо; не пише.
   */
  function isPersisted(kind: DraftKind, id: string, text: string): boolean {
    syncSession()
    if (profileId === null) return false
    const target = storage()
    if (target === null) return false
    const entry = readEntry(target, storageKeyOf(profileId, kind, id))
    return entry !== null && entry.t === text
  }

  /** Изчиства черновата изрично (закъснял debounce не я „възкресява“). */
  function clear(kind: DraftKind, id: string): void {
    syncSession()
    if (profileId === null) return
    const slot = ensureSlot(kind, id)
    slot.version += 1
    slot.text = ''
    cancelTimer(slot)
    removeEntry(kind, id)
  }

  function beginSend(kind: DraftKind, id: string): DraftSendTicket | null {
    syncSession()
    if (profileId === null) return null
    const slot = ensureSlot(kind, id)
    return { profileId, generation, slotKey: slotKeyOf(kind, id), versionAtSend: slot.version }
  }

  function completeSend(ticket: DraftSendTicket, result: 'ok' | 'failed'): DraftSendOutcome {
    syncSession()
    if (ticket.generation !== generation || ticket.profileId !== profileId) return 'stale'
    if (result === 'failed') return 'kept'
    const slot = slots.get(ticket.slotKey)
    if (slot === undefined) return 'stale'
    if (slot.version !== ticket.versionAtSend) return 'newer'
    cancelTimer(slot)
    slot.text = ''
    removeEntry(slot.kind, slot.id)
    return 'cleared'
  }

  return {
    syncSession,
    setText,
    flush,
    restore,
    isPersisted,
    clear,
    beginSend,
    completeSend,
    get generation(): number { return generation },
    get profileId(): string | null { return profileId },
  }
}

export type DraftStore = ReturnType<typeof createDraftStore>

/** Срещу pagehide / скриване на страницата: принудителен запис. Връща функция за махане на слушателите. */
export function attachDraftLifecycle(
  store: Pick<DraftStore, 'flush'>,
  win: Pick<Window, 'addEventListener' | 'removeEventListener'>,
  doc: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>,
): () => void {
  const onPageHide = (): void => store.flush()
  const onVisibility = (): void => { if (doc.visibilityState === 'hidden') store.flush() }
  win.addEventListener('pagehide', onPageHide)
  doc.addEventListener('visibilitychange', onVisibility)
  return () => {
    win.removeEventListener('pagehide', onPageHide)
    doc.removeEventListener('visibilitychange', onVisibility)
  }
}

/** Реалната браузърна среда: `sessionStorage` по таб; недостъпното хранилище → `null`. */
export function createBrowserDraftEnv(getProfileId: () => string | null): DraftStoreEnv {
  return {
    getProfileId,
    getStorage: () => {
      try { return typeof window === 'undefined' ? null : window.sessionStorage } catch { return null }
    },
    now: () => Date.now(),
    timers: {
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    },
  }
}

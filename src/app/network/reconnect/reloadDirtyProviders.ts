// Доставчици на „dirty“ за ReloadGate P1 (net-recovery S2А; ARCHITECTURE A§3).
//
// Dirty = потребителски данни или активна дейност, които автоматичен reload би прекъснал:
//   chat_draft            — неизпратена чат чернова на текущия профил (лоби/личен чат)
//   composer_focus        — фокусирано текстово поле (потребителят пише точно сега)
//   ludo_match            — активен мач на „Не се сърди човече“
//   private_room_waiting  — членство/чакалня на частна маса (вкл. „Изчакай в лоби“)
//   voice_active          — активна или възстановяваща се гласова връзка
//
// Регистърът е чист: без импорти от игри, без таймери, без DOM освен подадения `document`.
// Изключение в доставчик → той не е „dirty“ (политиката никога не блокира заради счупена проверка).
// Белот и Свара не регистрират нищо тук — политиката ги пропуска по контекст (виж reloadPolicy.ts).

export const RELOAD_DIRTY_PROVIDER_IDS = ['chat_draft', 'composer_focus', 'ludo_match', 'private_room_waiting', 'voice_active'] as const
export type ReloadDirtyProviderId = (typeof RELOAD_DIRTY_PROVIDER_IDS)[number]

export type ReloadDirtyProvider = { id: ReloadDirtyProviderId; isDirty: () => boolean }

export type ReloadDirtyRegistry = {
  /** Регистрира доставчик (същото id → замяна). Връща функция за отписване (само ако още е същият обект). */
  register: (provider: ReloadDirtyProvider) => () => void
  /** Идентификаторите на доставчиците, които в момента са „dirty“ (по реда на регистрация). */
  getDirtyIds: () => ReloadDirtyProviderId[]
  isDirty: () => boolean
  list: () => ReloadDirtyProviderId[]
}

export function createReloadDirtyRegistry(): ReloadDirtyRegistry {
  const providers = new Map<ReloadDirtyProviderId, ReloadDirtyProvider>()

  function dirtyIds(): ReloadDirtyProviderId[] {
    const ids: ReloadDirtyProviderId[] = []
    for (const provider of providers.values()) {
      let dirty = false
      try {
        dirty = provider.isDirty() === true
      } catch {
        dirty = false
      }
      if (dirty) ids.push(provider.id)
    }
    return ids
  }

  return {
    register(provider) {
      providers.set(provider.id, provider)
      return () => {
        if (providers.get(provider.id) === provider) providers.delete(provider.id)
      }
    },
    getDirtyIds: dirtyIds,
    isDirty: () => dirtyIds().length > 0,
    list: () => [...providers.keys()],
  }
}

// ─── Фокусиран composer ───────────────────────────────────────────────────────

/** Видове `<input>`, в които се пише текст (бутони, отметки, избор на файл, цвят, диапазон и пр. не са composer). */
const TEXT_INPUT_TYPES: ReadonlySet<string> = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number'])

export type ActiveElementLike = {
  tagName?: string
  type?: string
  disabled?: boolean
  readOnly?: boolean
  isContentEditable?: boolean
}

export type DocumentLike = {
  activeElement?: ActiveElementLike | null
  visibilityState?: string
}

/**
 * Пише ли се в текстово поле в момента: видима страница и фокус върху `<textarea>`, текстов `<input>`
 * или `contenteditable` елемент, който не е `disabled`/`readonly`. Скрита страница → false (фокусът на
 * елемент в скрит таб не е писане) — така „скрита страница“ е чист момент за отложен reload.
 */
export function isEditableTextFocused(doc: DocumentLike): boolean {
  try {
    if (doc.visibilityState !== undefined && doc.visibilityState !== 'visible') return false
    const element = doc.activeElement
    if (element === null || element === undefined) return false
    if (element.disabled === true || element.readOnly === true) return false
    if (element.isContentEditable === true) return true
    const tag = (element.tagName ?? '').toLowerCase()
    if (tag === 'textarea') return true
    if (tag === 'input') return TEXT_INPUT_TYPES.has((element.type ?? '').toLowerCase())
    return false
  } catch {
    return false
  }
}

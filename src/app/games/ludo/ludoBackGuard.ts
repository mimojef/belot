// S1А-2 (net-recovery, D1) — history guard за активен Ludo мач на играч.
//
// Проблем (D1): системното „Назад“ (popstate) по време на мач викаше
// requestExit() директно → leave_ludo_match → forfeit, без потвърждение.
//
// Решение (по модела на Свара, createLobbyFlowController::ensureSvaraBackGuard):
//  • при монтиране на мача се добавя ЕДИН предпазен запис в историята със
//    СЪЩИЯ адрес → първото „Назад“ винаги е popstate в документа (а не напускане
//    на приложението) и може да се прихване;
//  • маркерът е в history.state и оцелява презареждане → втори запис не се
//    добавя (историята не расте);
//  • popstate изразходва записа → той се възстановява веднага (един запис срещу
//    изразходвания — историята не расте), независимо дали потребителят ще откаже
//    или ще потвърди;
//  • след мача предпазният запис се ИЗПОЛЗВА като целеви (replaceState вместо
//    pushState), за да не остане излишен запис.
//
// Постоянна поправка на доказан дефект: НЕ чете netFlags, локален override или
// друг флаг и няма изключвател (PLAN §1, T-BG9). Модулът няма импорти.

export const LUDO_BACK_GUARD_STATE_KEY = 'ludoMatchGuard'

/** Минималната част от браузърната среда, нужна на guard-а (подменя се в тестове). */
export interface LudoBackGuardHost {
  getState(): unknown
  /** pathname + search на текущия адрес. */
  getUrl(): string
  getPathname(): string
  pushState(state: unknown, url: string): void
  replaceState(state: unknown, url: string): void
}

export function createBrowserLudoBackGuardHost(): LudoBackGuardHost {
  return {
    getState: () => window.history.state,
    getUrl: () => `${window.location.pathname}${window.location.search}`,
    getPathname: () => window.location.pathname,
    pushState: (state, url) => window.history.pushState(state, '', url),
    replaceState: (state, url) => window.history.replaceState(state, '', url),
  }
}

function asStateObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

export function createLudoBackGuard(host: LudoBackGuardHost = createBrowserLudoBackGuardHost()) {
  // Адресът на предпазния запис — нужен, за да се върне СЪЩИЯТ адрес след popstate
  // (предишният запис в историята може да е друг адрес).
  let guardUrl: string | null = null

  function isGuardEntry(): boolean {
    return asStateObject(host.getState())[LUDO_BACK_GUARD_STATE_KEY] === true
  }

  /**
   * Извиква се при монтиране на мач на ИГРАЧ (не на зрител). Идемпотентно:
   * ако текущият запис вече е предпазен (повторно монтиране, reload), нищо не се добавя.
   */
  function ensure(): void {
    if (isGuardEntry()) {
      guardUrl = host.getUrl()
      return
    }
    guardUrl = host.getUrl()
    host.pushState({ ...asStateObject(host.getState()), [LUDO_BACK_GUARD_STATE_KEY]: true }, guardUrl)
  }

  /**
   * Извиква се от popstate, когато потребителят е натиснал „Назад“ по време на мач:
   * предпазният запис е изразходван → връща се един запис със същия адрес
   * (броят на записите остава същият). Без предварително ensure() — няма какво да върне.
   */
  function restoreAfterBack(): void {
    if (guardUrl === null) return
    host.pushState({ ...asStateObject(host.getState()), [LUDO_BACK_GUARD_STATE_KEY]: true }, guardUrl)
  }

  /**
   * Навигация след мача (напр. към /games): ако текущият запис е предпазният,
   * той се замества (историята не расте); иначе — обикновен нов запис, както преди.
   * Ако вече сме на целевия адрес — нищо (непроменено поведение).
   */
  function navigateAfterMatch(path: string): void {
    if (host.getPathname() === path) return
    if (isGuardEntry()) host.replaceState({}, path)
    else host.pushState({}, path)
  }

  return { ensure, restoreAfterBack, navigateAfterMatch, isGuardEntry }
}

export type LudoBackGuard = ReturnType<typeof createLudoBackGuard>

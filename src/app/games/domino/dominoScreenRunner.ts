// Домино — ред и зареждане на ЛЕНИВО зареждания екран на мача (Етап 2 на „Белот като еталон“). Чист модул (без DOM): main.ts подава как се зарежда екранът.
//
// Защо отделен модул: съобщенията на мача (състояние, известие за активен мач, команди) се подават на екрана ПО РЕД, а самото зареждане на екрана е асинхронно (динамичен внос). Затова:
//   • неуспешен внос НЕ се кешира (следващият опит е нов), а всяко действие връща дали е изпълнено — извикващият решава какво да покаже (прозорецът „Върни се“ с повторен опит);
//   • ЗАВИСНАЛ внос е ограничен със срок (`DOMINO_SCREEN_LOAD_TIMEOUT_MS`): опашката никога не чака вечно — всички чакащи споделят срока на ТЕКУЩИЯ опит и след него се провалят заедно;
//   • автоматичните повторения са ограничени (`DOMINO_SCREEN_AUTO_LOAD_ATTEMPTS` неуспешни опита подред, задействани от съобщения) — после нов опит има само при ИЗРИЧНО действие на играча („Върни се“);
//   • закъсняло зареждане (след срока) само прави екрана наличен за следващото ползване — никога не изпълнява отдавна изтекли действия: отворен стар мач или мач на предишен профил е изключено;
//   • `invalidate()` (смяна/излизане от профила) обезсилва всички още неизпълнени действия.

/** Срок на един опит за зареждане на екрана (зависнал внос → неуспех). */
export const DOMINO_SCREEN_LOAD_TIMEOUT_MS = 10_000
/** Най-много неуспешни опита подред, след които съобщенията вече не пробват наново (остава само изричното „Върни се“). */
export const DOMINO_SCREEN_AUTO_LOAD_ATTEMPTS = 2

export type DominoScreenRunnerOptions<TScreen> = {
  /** Зарежда и създава екрана (веднъж при успех). Хвърля/отхвърля при неуспех — не се кешира. Трябва да е идемпотентно при закъсняло завършване (един екран). */
  load: () => Promise<TScreen>
  onError?: (error: unknown) => void
  /** Срок на един опит (по подразбиране `DOMINO_SCREEN_LOAD_TIMEOUT_MS`). */
  loadTimeoutMs?: number
  /** Автоматични опита подред без успех (по подразбиране `DOMINO_SCREEN_AUTO_LOAD_ATTEMPTS`). */
  maxAutomaticAttempts?: number
  setTimeout?: (callback: () => void, delayMs: number) => unknown
  clearTimeout?: (id: unknown) => void
}

export type DominoScreenRunner<TScreen> = {
  /**
   * Изпълнява действието върху екрана. Неизричните (съобщения на сървъра) вървят по ред, един по един; изричното (натиснато „Върни се“) не чака опашката и винаги има право на нов опит за зареждане.
   * `true` — изпълнено или остаряло (обезсилено от смяна на профила: няма какво да се поправя); `false` — екранът не се зареди в срока/пропадна или действието хвърли. Никога не хвърля.
   */
  run: (action: (screen: TScreen) => void, options?: { explicit?: boolean }) => Promise<boolean>
  /** Зареденият екран (или null). */
  current: () => TScreen | null
  /** Зарежда екрана предварително (без действие). Неуспехът се поглъща и не се кешира; брои се като автоматичен опит. */
  preload: () => Promise<boolean>
  /** Смяна/излизане от профила: всички още неизпълнени действия се обезсилват (не се изпълняват, дори вносът да завърши по-късно). */
  invalidate: () => void
}

type Attempt<TScreen> = { settled: boolean; timer: unknown; promise: Promise<TScreen> }

export function createDominoScreenRunner<TScreen>(options: DominoScreenRunnerOptions<TScreen>): DominoScreenRunner<TScreen> {
  const timeoutMs = options.loadTimeoutMs ?? DOMINO_SCREEN_LOAD_TIMEOUT_MS
  const maxAutomatic = options.maxAutomaticAttempts ?? DOMINO_SCREEN_AUTO_LOAD_ATTEMPTS
  const setTimer = options.setTimeout ?? ((callback: () => void, delayMs: number): unknown => globalThis.setTimeout(callback, delayMs))
  const clearTimer = options.clearTimeout ?? ((id: unknown): void => globalThis.clearTimeout(id as number))
  let screen: TScreen | null = null
  /** Опитът в полет (още не е завършил и не е изтекъл). */
  let current: Attempt<TScreen> | null = null
  /** Неуспешни опита подред (неуспех или изтекъл срок) от последния успех. */
  let failures = 0
  /** Брой на всички неуспешни опити досега: действие, което е чакало неуспешен опит (или е подадено преди него), е от ТЯХНАТА вълна и не започва нов опит. */
  let failureSeq = 0
  let epoch = 0
  let queue: Promise<void> = Promise.resolve()

  function report(error: unknown): void {
    try { options.onError?.(error) } catch { /* отчетът никога не спира опашката */ }
  }

  function startAttempt(): Attempt<TScreen> {
    const attempt: Attempt<TScreen> = { settled: false, timer: null, promise: undefined as unknown as Promise<TScreen> }
    attempt.promise = new Promise<TScreen>((resolve, reject) => {
      const finish = (): void => {
        attempt.settled = true
        if (attempt.timer !== null) { try { clearTimer(attempt.timer) } catch { /* вече изтекъл */ } attempt.timer = null }
        if (current === attempt) current = null
      }
      try {
        attempt.timer = setTimer(() => {
          if (attempt.settled) return
          finish()
          failures += 1
          failureSeq += 1
          reject(new Error(`the Domino board did not load within ${timeoutMs} ms`))
        }, timeoutMs)
      } catch (error) { report(error) }
      let loading: Promise<TScreen>
      try { loading = options.load() } catch (error) { loading = Promise.reject(error) }
      loading.then(
        (loaded) => {
          // Закъсняло завършване (след срока) само прави екрана наличен за следващото ползване; отдавна изтекли действия НЕ се изпълняват.
          if (screen === null) screen = loaded
          failures = 0
          if (attempt.settled) return
          finish()
          resolve(screen ?? loaded)
        },
        (error: unknown) => {
          if (attempt.settled) return // закъсняла грешка на вече изоставен опит
          finish()
          failures += 1
          failureSeq += 1
          reject(error)
        },
      )
    })
    attempt.promise.catch(() => undefined) // неизчакан опит не вдига „unhandled rejection“
    current = attempt
    return attempt
  }

  /** Екранът: наличният; споделеният срок на опита в полет; нов опит — само ако автоматичните опити не са изчерпани (или е изрично). */
  function acquire(explicit: boolean, seenFailures: number): Promise<TScreen> {
    if (screen !== null) return Promise.resolve(screen)
    if (current !== null) return current.promise
    if (!explicit) {
      // Подадено преди последния неуспех (чакало е неуспешния опит): от неговата вълна е — не започва нов опит, а се проваля заедно с него.
      if (seenFailures !== failureSeq) return Promise.reject(new Error('the Domino board failed to load for this message'))
      if (failures >= maxAutomatic) return Promise.reject(new Error('the automatic attempts to load the Domino board are exhausted'))
    }
    return startAttempt().promise
  }

  async function execute(action: (screen: TScreen) => void, explicit: boolean, runEpoch: number, seenFailures: number): Promise<boolean> {
    try {
      const loaded = await acquire(explicit, seenFailures)
      // Смяна на профила, докато се е чакало: нито едно остаряло действие не се изпълнява.
      if (runEpoch !== epoch) return true
      action(loaded)
      return true
    } catch (error) {
      if (runEpoch !== epoch) return true
      report(error)
      return false
    }
  }

  function run(action: (screen: TScreen) => void, runOptions: { explicit?: boolean } = {}): Promise<boolean> {
    const runEpoch = epoch
    const seenFailures = failureSeq
    if (runOptions.explicit === true) return execute(action, true, runEpoch, seenFailures)
    const result = queue.then(() => execute(action, false, runEpoch, seenFailures))
    queue = result.then(() => undefined)
    return result
  }

  return {
    run,
    current: () => screen,
    preload: async () => {
      try { await acquire(false, failureSeq); return true } catch (error) { report(error); return false }
    },
    invalidate: () => { epoch += 1 },
  }
}

/** Какво да се покаже, когато съобщението на мача не можа да се приложи (екранът не се зареди). */
export type DominoMatchBridgeOptions<TScreen, TState, TActive> = {
  runner: Pick<DominoScreenRunner<TScreen>, 'run'>
  /**
   * Прозорецът „Върни се“: `expect` записва авторитетния факт ВЕДНАГА (преди зареждането на екрана) и показва прозореца само ако полето не се отвори в срок; `note` го показва веднага (екранът не се зареди);
   * `clear` маха факта, когато мачът не е жив (край/анулиране).
   */
  mandatory: { expect: (matchId: string) => void; note: (matchId: string) => void; clear: (matchId: string) => void }
  applyState: (screen: TScreen, message: TState) => void
  applyActiveMatch: (screen: TScreen, message: TActive) => void
  /** Състояние на НЕприключил мач (за него полето трябва да се отвори). */
  isLiveState: (message: TState) => boolean
  matchIdOfState: (message: TState) => string
  /** Известие за активен мач, което още не е приключило. */
  isLiveActive: (message: TActive) => boolean
  matchIdOfActive: (message: TActive) => string
  /** Мачът още е следеният (авторитетният) за профила. Закъсняло съобщение за вече приключил/напуснат/сменен мач или на предишен профил не се прилага и не вдига прозорец. */
  isCurrent: (matchId: string) => boolean
}

/**
 * Подава състоянията и известията на екрана ПО РЕД през опашката (известието след първото състояние на мача намира вече отворено поле — няма прозорец „Върни се“ при нормален старт). Фактът за активния
 * мач се записва веднага, ПРЕДИ зареждането на екрана (`expect`): ако вносът зависне, прозорецът „Върни се“ се показва независимо от опашката. Ако екранът не може да се зареди (пропадне/изтече срокът),
 * а мачът още тече — прозорецът се показва веднага. Остаряло (вече не следено) съобщение не се прилага.
 */
export function createDominoMatchBridge<TScreen, TState, TActive>(options: DominoMatchBridgeOptions<TScreen, TState, TActive>): {
  onState: (message: TState) => Promise<boolean>
  onActiveMatch: (message: TActive) => Promise<boolean>
} {
  return {
    onState: async (message) => {
      const id = options.matchIdOfState(message)
      const live = options.isLiveState(message)
      if (live) options.mandatory.expect(id)
      else options.mandatory.clear(id)
      const ok = await options.runner.run((screen) => {
        if (live && !options.isCurrent(id)) return
        options.applyState(screen, message)
      })
      if (!ok && live && options.isCurrent(id)) options.mandatory.note(id)
      return ok
    },
    onActiveMatch: async (message) => {
      const id = options.matchIdOfActive(message)
      const live = options.isLiveActive(message)
      if (live) options.mandatory.expect(id)
      else options.mandatory.clear(id)
      const ok = await options.runner.run((screen) => {
        if (live && !options.isCurrent(id)) return
        options.applyActiveMatch(screen, message)
      })
      if (!ok && live && options.isCurrent(id)) options.mandatory.note(id)
      return ok
    },
  }
}

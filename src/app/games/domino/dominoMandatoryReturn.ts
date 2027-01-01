// Домино — задължително връщане в активен мач (Етап 7Г), по модела на „Свара“ (общият прозорец `ui/notifications/mandatoryReturnOverlay.ts`).
//
// Сървърът е авторитетен: `domino_active_match` (при удостоверяване на връзката и при заявка) казва, че профилът има започнал мач. Докато играчът не е на игровото поле на този мач, се показва
// общ прозорец за връщане с единствено действие „Върни се в играта“; досегашното автоматично отваряне на полето не се случва без това действие. Модулът пази само
// сървърния факт (кой мач) и решава кога да го показва — полето, командите и състоянието остават на екрана на мача. Прозорецът отпада при приключване/напускане/анулиране на мача, при
// изричен отказ на сървъра и когато полето се отвори; никога заради преходна грешка.

import { isMandatoryReturnShown, removeMandatoryReturn, showMandatoryReturn } from '../../../ui/notifications/mandatoryReturnOverlay'

export const DOMINO_MANDATORY_RETURN_OVERLAY_ID = 'domino-active-match-overlay'
/** След „Върни се“ прозорецът не се показва веднага наново (състоянието е поискано); ако полето не се е отворило до този срок (нямало връзка), се връща. */
export const DOMINO_RETURN_SETTLE_MS = 6000
/** Показва се, когато полето не успя да се зареди след „Върни се“ (прозорецът се връща веднага, без да чака срока). */
export const DOMINO_RETURN_FAILED_TEXT = 'Неуспешно зареждане на играта. Опитай отново.'
/**
 * Срок, в който полето трябва да се отвори само след авторитетно съобщение за активен мач (вж. `expect`). Ако до този срок не се е отворило (динамичният внос зависна или се провали), се показва прозорецът „Върни се“
 * — независимо от опашката за зареждане. При нормален старт полето се отваря за милисекунди и прозорецът не се показва. По-дълъг от обичайното зареждане; по-къс от срока за един опит за зареждане.
 */
export const DOMINO_BOARD_OPEN_GRACE_MS = 5000

export type DominoMandatoryReturnDeps = {
  /**
   * Профилът е влязъл. Излизане (след като вече е имало влязъл профил) изчиства сървърния факт — той е за предишния профил и не се пренася към следващия. Студен старт, при който сесията още не е
   * заредена, НЕ е излизане: фактът се пази, прозорецът е скрит и се показва със зареждането на сесията (`sync`).
   */
  isSignedIn: () => boolean
  /** Лендинг страницата е показана — не е място за прозореца; фактът се пази и се показва след затварянето ѝ. */
  isLandingShown: () => boolean
  /** Игровото поле на този мач вече е отворено — няма какво да се налага. */
  isBoardOpen: (matchId: string) => boolean
  /**
   * Натиснато „Върни се в играта“: отваря полето (иска ново състояние). Връща ли обещание, което се изпълнява с `false` (или се отхвърля) — полето не можа да се зареди: прозорецът се връща веднага с
   * пояснение (следващото натискане е нов опит), без да чака изчаквателния срок.
   */
  onReturn: (matchId: string) => void | Promise<boolean | void>
  /** Срок на `expect` (по подразбиране `DOMINO_BOARD_OPEN_GRACE_MS`); за проверки. */
  boardOpenGraceMs?: number
  setTimeout?: (callback: () => void, delayMs: number) => unknown
  clearTimeout?: (id: unknown) => void
}

export type DominoMandatoryReturn = {
  /**
   * Авторитетен факт: профилът има активен мач, а полето се очаква да се отвори САМО (живо състояние, известие след него) — записва се ВЕДНАГА, преди зареждането на полето, но прозорецът НЕ се показва.
   * Ако до `DOMINO_BOARD_OPEN_GRACE_MS` полето не се е отворило (динамичният внос зависна/пропадна), фактът става `note` и прозорецът се показва — независимо от опашката за зареждане. Не пречи на автоматичното
   * отваряне (`isPending` остава false). Отваряне на полето, `note`, `clear` и смяна на профила прекратяват срока; повторно съобщение за същия мач не го удължава.
   */
  expect: (matchId: string) => void
  /** Сървърът потвърди активен мач на профила. */
  note: (matchId: string) => void
  /** Мачът е приключил/напуснат/анулиран за този профил или сървърът отказа достъп (без аргумент — всичко). */
  clear: (matchId?: string) => void
  /** Изрично връщане към мача (отваря полето): ползва се и от бутона на прозореца, и от „към мача“ в прозореца за ангажимент между игри. */
  beginReturn: (matchId: string) => void
  /** Мачът чака изричното „Върни се“ — полето не се отваря само (и по време на кратката изчакваща фаза след натискане — не). */
  isPending: (matchId: string) => boolean
  /** Показва или маха прозореца според текущото състояние (вика се при промяна на сесията, лендинга, полето). */
  sync: () => void
  getMatchId: () => string | null
  /** Авторитетният факт е записан (`expect`), но полето още не се е отворило и прозорецът още не е показан (срокът тече). */
  getExpectedMatchId: () => string | null
}

export function createDominoMandatoryReturn(deps: DominoMandatoryReturnDeps): DominoMandatoryReturn {
  const setTimer = deps.setTimeout ?? ((callback: () => void, delayMs: number): unknown => window.setTimeout(callback, delayMs))
  const clearTimer = deps.clearTimeout ?? ((id: unknown): void => window.clearTimeout(id as number))
  let matchId: string | null = null
  /** След натискане: полето се отваря (състоянието е поискано); дотогава прозорецът не се връща. */
  let returning = false
  let returningTimer: unknown = null
  /** Последният опит за връщане не успя да зареди полето: прозорецът се връща с пояснение. */
  let returnFailed = false
  /** Очакваният (още неотворен) активен мач и срокът му. */
  let expectedId: string | null = null
  let expectedTimer: unknown = null
  const graceMs = deps.boardOpenGraceMs ?? DOMINO_BOARD_OPEN_GRACE_MS

  function cancelExpectation(): void {
    expectedId = null
    if (expectedTimer !== null) { try { clearTimer(expectedTimer) } catch { /* вече изтекъл */ } expectedTimer = null }
  }

  function expect(id: string): void {
    if (matchId === id) return // изрично връщане вече се иска (прозорецът е или ще бъде показан)
    if (deps.isBoardOpen(id)) { cancelExpectation(); return }
    if (expectedId === id) return // срокът тече от ПЪРВОТО съобщение — обновяванията не го отлагат
    cancelExpectation()
    expectedId = id
    expectedTimer = setTimer(() => {
      expectedTimer = null
      const due = expectedId
      expectedId = null
      // Полето не се е отворило в срока: фактът става изричен и прозорецът се показва (зависнал/пропаднал внос). Вече отворено/сменено/изчистено — нищо.
      if (due !== null && matchId !== due && !deps.isBoardOpen(due)) note(due)
    }, graceMs)
  }

  /** Поне веднъж е имало влязъл профил: следващото „не е влязъл“ е излизане (фактът за предишния профил отпада), а не студен старт. */
  let wasSignedIn = false

  function stopReturning(): void {
    returning = false
    if (returningTimer !== null) { try { clearTimer(returningTimer) } catch { /* вече изтекъл */ } returningTimer = null }
  }

  /** Играчът се връща (бутонът или друг изричен път, напр. „към мача“ от прозореца за ангажимент между игри): прозорецът се маха, състоянието се иска, състоянията на мача вече отварят полето. */
  function beginReturn(id: string): void {
    matchId = id
    returning = true
    returnFailed = false
    if (returningTimer !== null) { try { clearTimer(returningTimer) } catch { /* вече изтекъл */ } }
    returningTimer = setTimer(() => { returningTimer = null; returning = false; sync() }, DOMINO_RETURN_SETTLE_MS)
    removeMandatoryReturn(DOMINO_MANDATORY_RETURN_OVERLAY_ID)
    let outcome: void | Promise<boolean | void> = undefined
    try { outcome = deps.onReturn(id) } catch { outcome = Promise.resolve(false) /* изгледът никога не спира останалото */ }
    if (outcome !== undefined && typeof (outcome as Promise<unknown>).then === 'function') {
      // Неуспешно зареждане на полето: прозорецът се връща веднага (с пояснение), следващото натискане е нов опит. Закъсняло неуспешно обещание на вече сменен/затворен мач не прави нищо.
      void (outcome as Promise<boolean | void>).then(
        (ok) => { if (ok === false) failReturn(id) },
        () => failReturn(id),
      )
    }
  }

  function failReturn(id: string): void {
    if (matchId !== id || !returning) return
    stopReturning()
    returnFailed = true
    sync()
  }

  function returnToMatch(): void {
    const id = matchId
    if (id !== null) beginReturn(id)
  }

  function note(id: string): void {
    cancelExpectation()
    if (matchId !== id) { stopReturning(); returnFailed = false; matchId = id }
    sync()
  }

  function sync(): void {
    if (expectedId !== null && deps.isBoardOpen(expectedId)) cancelExpectation()
    if (!deps.isSignedIn()) {
      if (wasSignedIn) { clear(); return }
      // Студен старт: сесията още не е заредена — фактът се пази, прозорецът е скрит до влизането.
      removeMandatoryReturn(DOMINO_MANDATORY_RETURN_OVERLAY_ID)
      return
    }
    wasSignedIn = true
    const id = matchId
    if (id === null) { removeMandatoryReturn(DOMINO_MANDATORY_RETURN_OVERLAY_ID); return }
    // Полето е отворено → мачът е „върнат“: сървърният факт остава само докато мачът тече, а екранът го следи сам.
    if (deps.isBoardOpen(id)) { stopReturning(); returnFailed = false; matchId = null; removeMandatoryReturn(DOMINO_MANDATORY_RETURN_OVERLAY_ID); return }
    if (deps.isLandingShown() || returning) { removeMandatoryReturn(DOMINO_MANDATORY_RETURN_OVERLAY_ID); return }
    showMandatoryReturn({
      id: DOMINO_MANDATORY_RETURN_OVERLAY_ID,
      returnAttribute: 'data-domino-active-match-return',
      onReturn: returnToMatch,
      ...(returnFailed ? { noticeText: DOMINO_RETURN_FAILED_TEXT } : {}),
    })
  }

  function clear(id?: string): void {
    if (id === undefined || expectedId === id) cancelExpectation()
    if (id !== undefined && matchId !== id) return
    matchId = null
    returnFailed = false
    stopReturning()
    removeMandatoryReturn(DOMINO_MANDATORY_RETURN_OVERLAY_ID)
  }

  return {
    expect,
    note,
    clear,
    beginReturn,
    isPending: (id) => matchId === id && !returning && !deps.isBoardOpen(id),
    sync,
    getMatchId: () => matchId,
    getExpectedMatchId: () => expectedId,
  }
}

/** Само за проверки. */
export function isDominoMandatoryReturnShown(): boolean {
  return isMandatoryReturnShown(DOMINO_MANDATORY_RETURN_OVERLAY_ID)
}

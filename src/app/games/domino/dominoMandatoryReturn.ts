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

export type DominoMandatoryReturnDeps = {
  /** Профилът е влязъл: сървърният факт е за друг профил и не се пренася към следващия влязъл. */
  isSignedIn: () => boolean
  /** Лендинг страницата е показана — не е място за прозореца; фактът се пази и се показва след затварянето ѝ. */
  isLandingShown: () => boolean
  /** Игровото поле на този мач вече е отворено — няма какво да се налага. */
  isBoardOpen: (matchId: string) => boolean
  /** Натиснато „Върни се в играта“: отваря полето (иска ново състояние). */
  onReturn: (matchId: string) => void
  setTimeout?: (callback: () => void, delayMs: number) => unknown
  clearTimeout?: (id: unknown) => void
}

export type DominoMandatoryReturn = {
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
}

export function createDominoMandatoryReturn(deps: DominoMandatoryReturnDeps): DominoMandatoryReturn {
  const setTimer = deps.setTimeout ?? ((callback: () => void, delayMs: number): unknown => window.setTimeout(callback, delayMs))
  const clearTimer = deps.clearTimeout ?? ((id: unknown): void => window.clearTimeout(id as number))
  let matchId: string | null = null
  /** След натискане: полето се отваря (състоянието е поискано); дотогава прозорецът не се връща. */
  let returning = false
  let returningTimer: unknown = null

  function stopReturning(): void {
    returning = false
    if (returningTimer !== null) { try { clearTimer(returningTimer) } catch { /* вече изтекъл */ } returningTimer = null }
  }

  /** Играчът се връща (бутонът или друг изричен път, напр. „към мача“ от прозореца за ангажимент между игри): прозорецът се маха, състоянието се иска, състоянията на мача вече отварят полето. */
  function beginReturn(id: string): void {
    matchId = id
    returning = true
    if (returningTimer !== null) { try { clearTimer(returningTimer) } catch { /* вече изтекъл */ } }
    returningTimer = setTimer(() => { returningTimer = null; returning = false; sync() }, DOMINO_RETURN_SETTLE_MS)
    removeMandatoryReturn(DOMINO_MANDATORY_RETURN_OVERLAY_ID)
    try { deps.onReturn(id) } catch { /* изгледът никога не спира останалото */ }
  }

  function returnToMatch(): void {
    const id = matchId
    if (id !== null) beginReturn(id)
  }

  function sync(): void {
    if (!deps.isSignedIn()) { clear(); return }
    const id = matchId
    if (id === null) { removeMandatoryReturn(DOMINO_MANDATORY_RETURN_OVERLAY_ID); return }
    // Полето е отворено → мачът е „върнат“: сървърният факт остава само докато мачът тече, а екранът го следи сам.
    if (deps.isBoardOpen(id)) { stopReturning(); matchId = null; removeMandatoryReturn(DOMINO_MANDATORY_RETURN_OVERLAY_ID); return }
    if (deps.isLandingShown() || returning) { removeMandatoryReturn(DOMINO_MANDATORY_RETURN_OVERLAY_ID); return }
    showMandatoryReturn({ id: DOMINO_MANDATORY_RETURN_OVERLAY_ID, returnAttribute: 'data-domino-active-match-return', onReturn: returnToMatch })
  }

  function clear(id?: string): void {
    if (id !== undefined && matchId !== id) return
    matchId = null
    stopReturning()
    removeMandatoryReturn(DOMINO_MANDATORY_RETURN_OVERLAY_ID)
  }

  return {
    note(id) {
      if (matchId !== id) { stopReturning(); matchId = id }
      sync()
    },
    clear,
    beginReturn,
    isPending: (id) => matchId === id && !returning && !deps.isBoardOpen(id),
    sync,
    getMatchId: () => matchId,
  }
}

/** Само за проверки. */
export function isDominoMandatoryReturnShown(): boolean {
  return isMandatoryReturnShown(DOMINO_MANDATORY_RETURN_OVERLAY_ID)
}

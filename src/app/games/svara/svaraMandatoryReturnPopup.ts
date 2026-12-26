/**
 * Задължително връщане в активна игра на „Свара“ — общият прозорец (`ui/notifications/mandatoryReturnOverlay.ts`, същият като `showSessionInGameOverlay` в Белот). Само изглед:
 * решението кога да се показва е на лоби контролера (според сървърно потвърденото участие), а не на този файл.
 */

import { isMandatoryReturnShown, removeMandatoryReturn, showMandatoryReturn } from '../../../ui/notifications/mandatoryReturnOverlay'

export const SVARA_MANDATORY_RETURN_OVERLAY_ID = 'svara-active-match-overlay'

export function isSvaraMandatoryReturnShown(): boolean {
  return isMandatoryReturnShown(SVARA_MANDATORY_RETURN_OVERLAY_ID)
}

export function removeSvaraMandatoryReturn(): void {
  removeMandatoryReturn(SVARA_MANDATORY_RETURN_OVERLAY_ID)
}

/** Показва прозореца (идемпотентно — втори път не прави нищо). `onReturn` се вика при натискане на бутона. */
export function showSvaraMandatoryReturn(onReturn: () => void): void {
  showMandatoryReturn({ id: SVARA_MANDATORY_RETURN_OVERLAY_ID, returnAttribute: 'data-svara-active-match-return', onReturn })
}

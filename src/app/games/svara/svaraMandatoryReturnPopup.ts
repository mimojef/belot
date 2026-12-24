/**
 * Задължително връщане в активна игра на „Свара“ — същият прозорец като `showSessionInGameOverlay` в Белот
 * (main.ts): докато сървърът потвърждава, че профилът има започнал мач, останалата част от сайта е недостъпна
 * и единственото действие е „Върни се в играта“. Само изглед: решението кога да се показва е на лоби контролера
 * (според сървърно потвърденото участие), а не на този файл.
 */

export const SVARA_MANDATORY_RETURN_OVERLAY_ID = 'svara-active-match-overlay'

export function isSvaraMandatoryReturnShown(): boolean {
  return document.getElementById(SVARA_MANDATORY_RETURN_OVERLAY_ID) !== null
}

export function removeSvaraMandatoryReturn(): void {
  document.getElementById(SVARA_MANDATORY_RETURN_OVERLAY_ID)?.remove()
}

/** Показва прозореца (идемпотентно — втори път не прави нищо). `onReturn` се вика при натискане на бутона. */
export function showSvaraMandatoryReturn(onReturn: () => void): void {
  if (isSvaraMandatoryReturnShown()) return
  const overlay = document.createElement('div')
  overlay.id = SVARA_MANDATORY_RETURN_OVERLAY_ID
  overlay.style.cssText =
    'position:fixed;inset:0;z-index:200000;background:rgba(0,0,0,0.92);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;font-family:Arial,Helvetica,sans-serif;'
  // data-mobile-notice-part — светла карта в светлата мобилна рамка (ui/notifications/mobileNoticeLayout.ts).
  overlay.setAttribute('data-mobile-notice-part', 'overlay')
  overlay.innerHTML = `
    <div data-mobile-notice-part="card" style="display:flex;flex-direction:column;align-items:center;gap:16px;box-sizing:border-box;">
      <div style="font-size:48px;">🎮</div>
      <div data-mobile-notice-part="title" style="font-size:20px;font-weight:900;color:#ffffff;text-align:center;max-width:420px;line-height:1.4;">
        В момента се играе игра с този профил.
      </div>
      <button data-svara-active-match-return="1" data-mobile-notice-part="primary" style="margin-top:8px;padding:14px 32px;border:0;border-radius:8px;background:#d4a520;color:#000000;font-size:16px;font-weight:900;cursor:pointer;letter-spacing:0.04em;">
        Върни се в играта
      </button>
    </div>
  `
  document.body.appendChild(overlay)
  overlay.querySelector('[data-svara-active-match-return="1"]')?.addEventListener('click', () => {
    overlay.remove()
    onReturn()
  })
}

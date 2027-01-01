/**
 * Общ прозорец „Задължително връщане в активна игра“ — същият изглед като `showSessionInGameOverlay` в Белот (main.ts): докато сървърът потвърждава, че профилът има започнал мач,
 * останалата част от сайта е недостъпна и единственото действие е „Върни се в играта“. Само изглед: решението кога да се показва е на контролера на играта (според сървърно потвърденото участие).
 * Ползват го „Свара“ и „Домино“ (всяка със свой `id`, за да не се засичат); разметката е една и съща.
 */

export type MandatoryReturnOverlayOptions = {
  /** Идентификатор на възела (по един за игра). */
  id: string
  /** Име на атрибута на бутона (стойност „1“) — за проверки и стилове по игра. */
  returnAttribute: string
  /** Вика се при натискане на бутона (прозорецът вече е премахнат). */
  onReturn: () => void
  /** Кратко пояснение под заглавието (напр. предишният опит за връщане е неуспешен). Без него — изгледът е непроменен. */
  noticeText?: string
}

export function isMandatoryReturnShown(id: string): boolean {
  return document.getElementById(id) !== null
}

export function removeMandatoryReturn(id: string): void {
  document.getElementById(id)?.remove()
}

/** Показва прозореца (идемпотентно — втори път със същия `id` не прави нищо). */
export function showMandatoryReturn(options: MandatoryReturnOverlayOptions): void {
  if (isMandatoryReturnShown(options.id)) return
  const overlay = document.createElement('div')
  overlay.id = options.id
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
      ${options.noticeText === undefined ? '' : `<div data-mandatory-return-notice="1" role="alert" style="font-size:14px;color:#fbbf24;text-align:center;max-width:380px;line-height:1.4;">${options.noticeText.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch] ?? ch)}</div>`}
      <button ${options.returnAttribute}="1" data-mobile-notice-part="primary" style="margin-top:8px;padding:14px 32px;border:0;border-radius:8px;background:#d4a520;color:#000000;font-size:16px;font-weight:900;cursor:pointer;letter-spacing:0.04em;">
        Върни се в играта
      </button>
    </div>
  `
  document.body.appendChild(overlay)
  overlay.querySelector(`[${options.returnAttribute}="1"]`)?.addEventListener('click', () => {
    overlay.remove()
    options.onReturn()
  })
}

// „Свара“ — известие към играч, отстранен от създателя на чакаща маса.
// Сървърът е единственият източник на истината (съобщението svara_table_removed
// идва само към отстранения): прозорецът само показва известието.
//
//   „Разбрах“ — единственият начин за затваряне (без автоматично затваряне,
//   без затваряне с Escape или клик извън картата).
//
// Темата е по шаблона на svaraInsufficientBalanceNotice: светлата мобилна
// рамка → светла карта с виолетовия 3D бутон; иначе тъмно-златният desktop вид.
// Едно копие наведнъж — ново известие замества предишното.

import { isPhoneLayoutViewport } from '../../../ui/layout/viewportStage'
import { getMobileLightUiContext, MOBILE_LIGHT_FONT_FAMILY } from '../../../ui/layout/mobileLightUi'
import { ensureViolet3dButtonStyles, VIOLET_3D_BUTTON_CLASS } from '../../../ui/layout/violet3dButton'

export const SVARA_REMOVED_NOTICE_TITLE = 'Отстранен от масата'
export const SVARA_REMOVED_NOTICE_TEXT = 'Създателят на масата Ви отстрани. Не можете да се присъедините повторно към тази маса.'

const HOST_ATTRIBUTE = 'data-svara-removed-notice'

function resolveTheme(): 'desktop' | 'mobile' {
  if (getMobileLightUiContext() !== null) return 'mobile'
  if (isPhoneLayoutViewport() && document.querySelector('[data-lobby-member-mobile-light="1"], [data-mobile-layout="1"]') !== null) return 'mobile'
  return 'desktop'
}

function renderDesktopCard(): string {
  return `
    <div style="position:absolute;inset:0;background:rgba(0,0,0,0.72);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);"></div>
    <div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:16px;pointer-events:none;overflow-y:auto;">
      <div data-svara-removed-notice-card="1" style="position:relative;pointer-events:auto;width:min(100%,440px);box-sizing:border-box;border-radius:8px;background:linear-gradient(180deg,rgba(32,32,32,0.98) 0%,rgba(8,8,8,0.99) 100%);border:2px solid rgba(212,165,32,0.72);box-shadow:0 34px 80px rgba(0,0,0,0.42);padding:24px 22px 22px;text-align:center;">
        <div aria-hidden="true" style="width:46px;height:46px;margin:0 auto 12px;border-radius:999px;background:#d92d20;color:#fff;display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:900;line-height:1;">−</div>
        <div id="svara-removed-notice-title" style="font-size:19px;font-weight:900;color:#f4c95b;line-height:1.3;margin-bottom:12px;">${SVARA_REMOVED_NOTICE_TITLE}</div>
        <div data-svara-removed-notice-text="1" style="font-size:15px;font-weight:700;color:#f8fafc;line-height:1.55;margin-bottom:22px;">${SVARA_REMOVED_NOTICE_TEXT}</div>
        <button type="button" data-svara-removed-notice-ok="1" style="min-height:44px;min-width:160px;padding:0 26px;border:0;border-radius:8px;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;font-size:15px;font-weight:900;cursor:pointer;font-family:inherit;">Разбрах</button>
      </div>
    </div>
  `
}

function renderMobileCard(): string {
  return `
    <div style="position:absolute;inset:0;background:rgba(16,24,40,0.45);-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px);"></div>
    <div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;pointer-events:none;overflow-y:auto;">
      <div data-svara-removed-notice-card="1" style="position:relative;pointer-events:auto;width:min(100%,400px);box-sizing:border-box;max-height:calc(100dvh - 32px);overflow-y:auto;overscroll-behavior:contain;border-radius:16px;border:1px solid #E4E7EC;background:#FFFFFF;box-shadow:0 20px 48px rgba(16,24,40,0.18);padding:24px 20px 20px;text-align:center;">
        <div aria-hidden="true" style="width:56px;height:56px;margin:0 auto 14px;border-radius:999px;background:#FEF3F2;border:1px solid #FECDCA;color:#B42318;display:flex;align-items:center;justify-content:center;font-size:32px;font-weight:900;line-height:1;">−</div>
        <div id="svara-removed-notice-title" style="font-size:20px;font-weight:800;color:#17233C;line-height:1.3;margin-bottom:10px;">${SVARA_REMOVED_NOTICE_TITLE}</div>
        <div data-svara-removed-notice-text="1" style="font-size:15px;font-weight:600;color:#475467;line-height:1.5;margin-bottom:20px;overflow-wrap:anywhere;">${SVARA_REMOVED_NOTICE_TEXT}</div>
        <button type="button" class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" data-svara-removed-notice-ok="1" style="width:100%;height:46px;padding:0 12px;border:0;border-radius:8px;color:#FFFFFF;font-family:inherit;font-size:15px;font-weight:900;cursor:pointer;">Разбрах</button>
      </div>
    </div>
  `
}

export function closeSvaraRemovedNotice(): void {
  document.querySelectorAll(`[${HOST_ATTRIBUTE}="1"]`).forEach((element) => element.remove())
}

export function showSvaraRemovedNotice(): void {
  closeSvaraRemovedNotice()
  const theme = resolveTheme()
  if (theme === 'mobile') ensureViolet3dButtonStyles()

  const host = document.createElement('div')
  host.setAttribute(HOST_ATTRIBUTE, '1')
  host.setAttribute('data-svara-removed-notice-theme', theme)
  host.setAttribute('role', 'alertdialog')
  host.setAttribute('aria-modal', 'true')
  host.setAttribute('aria-labelledby', 'svara-removed-notice-title')
  host.style.cssText = `position:fixed;inset:0;z-index:100001;pointer-events:auto;font-family:${theme === 'mobile' ? MOBILE_LIGHT_FONT_FAMILY : 'Arial,Helvetica,sans-serif'};`
  host.innerHTML = theme === 'mobile' ? renderMobileCard() : renderDesktopCard()

  host.querySelector('[data-svara-removed-notice-ok="1"]')?.addEventListener('click', (event) => {
    event.stopPropagation()
    host.remove()
  })
  // Кликовете вътре не стигат до document-level „click outside“ handler-ите отдолу.
  host.addEventListener('click', (event) => event.stopPropagation())

  document.body.appendChild(host)
  host.querySelector<HTMLButtonElement>('[data-svara-removed-notice-ok="1"]')?.focus()
}

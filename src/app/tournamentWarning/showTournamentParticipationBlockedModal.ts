// Етап 4 „приоритет на турнирите“: нова обикновена игра е отказана, защото
// профилът участва в започнал турнир. Същият тъмен вид като другите попъпи в
// document.body; светъл вариант за телефон в светлия интерфейс.

import { escapeHtml } from '../activeRoom/activeRoomShared'
import { MOBILE_LIGHT_FONT_FAMILY, getMobileLightUiContext } from '../../ui/layout/mobileLightUi'
import { VIOLET_3D_BUTTON_CLASS } from '../../ui/layout/violet3dButton'

const MODAL_ID = 'tournament-participation-blocked-modal'

export function showTournamentParticipationBlockedModal(input: {
  message: string
  onOpenTournament: () => void
}): void {
  document.getElementById(MODAL_ID)?.remove()

  const overlay = document.createElement('div')
  overlay.id = MODAL_ID
  const text = escapeHtml(input.message)

  if (getMobileLightUiContext() !== null) {
    overlay.style.cssText =
      `position:fixed;inset:0;z-index:200001;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;font-family:${MOBILE_LIGHT_FONT_FAMILY};`
    overlay.innerHTML = `
    <div style="position:absolute;inset:0;background:rgba(16,24,40,0.45);"></div>
    <div role="dialog" aria-modal="true" aria-label="Участвате в турнир" style="position:relative;box-sizing:border-box;width:min(100%,400px);border-radius:12px;border:1px solid #E4E7EC;background:#FFFFFF;box-shadow:0 20px 48px rgba(16,24,40,0.18);padding:22px 20px 20px;">
      <div style="display:grid;gap:12px;text-align:center;">
        <div style="font-size:20px;line-height:1.3;font-weight:800;color:#17233C;">Участвате в турнир</div>
        <div style="font-size:15px;line-height:1.5;color:#111827;font-weight:500;overflow-wrap:anywhere;">${text}</div>
        <div style="display:flex;justify-content:center;gap:12px;flex-wrap:wrap;margin-top:6px;">
          <button type="button" data-tournament-blocked-close="1" style="height:46px;min-width:120px;border:1px solid #D0D5DD;border-radius:10px;background:#FFFFFF;color:#17233C;font-family:inherit;font-size:15px;font-weight:800;cursor:pointer;">Затвори</button>
          <button type="button" data-tournament-blocked-open="1" class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" style="height:46px;min-width:120px;border:0;border-radius:10px;color:#FFFFFF;font-family:inherit;font-size:15px;font-weight:800;cursor:pointer;">Към турнира</button>
        </div>
      </div>
    </div>
  `
  } else {
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:200001;display:flex;align-items:center;justify-content:center;padding:24px;font-family:Arial,Helvetica,sans-serif;'
    overlay.innerHTML = `
    <div style="position:absolute;inset:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);"></div>
    <div role="dialog" aria-modal="true" aria-label="Участвате в турнир" style="position:relative;width:min(92vw,440px);border-radius:8px;border:2px solid rgba(212,165,32,0.72);background:linear-gradient(180deg,rgba(32,32,32,0.98) 0%,rgba(8,8,8,0.99) 100%);box-shadow:0 34px 80px rgba(0,0,0,0.55);padding:24px;">
      <div style="display:grid;gap:16px;text-align:center;">
        <div style="font-size:20px;line-height:1.35;font-weight:900;color:#f8fafc;">Участвате в турнир</div>
        <div style="font-size:15px;line-height:1.5;color:rgba(255,255,255,0.72);font-weight:700;overflow-wrap:anywhere;">${text}</div>
        <div style="display:flex;justify-content:center;gap:12px;flex-wrap:wrap;margin-top:6px;">
          <button type="button" data-tournament-blocked-close="1" style="height:46px;min-width:130px;border:1px solid rgba(212,165,32,0.62);border-radius:8px;background:#080808;color:#f8fafc;font-size:15px;font-weight:900;cursor:pointer;">Затвори</button>
          <button type="button" data-tournament-blocked-open="1" style="height:46px;min-width:130px;border:0;border-radius:8px;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;font-size:15px;font-weight:900;cursor:pointer;">Към турнира</button>
        </div>
      </div>
    </div>
  `
  }
  document.body.appendChild(overlay)

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') close()
  }
  function close(): void {
    document.removeEventListener('keydown', onKeydown)
    overlay.remove()
  }
  document.addEventListener('keydown', onKeydown)
  overlay.querySelector('[data-tournament-blocked-close="1"]')?.addEventListener('click', close)
  overlay.querySelector('[data-tournament-blocked-open="1"]')?.addEventListener('click', () => {
    close()
    input.onOpenTournament()
  })
}

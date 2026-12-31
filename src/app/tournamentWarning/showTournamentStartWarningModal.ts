// Етап 2 „приоритет на турнирите“: предупреждение преди нова игра, когато
// скоро започва турнир, в който профилът е записан. Тъмният вид е като
// showCrossGameCommitmentModal; на телефон в светлия интерфейс — светъл вид
// като останалите попъпи в document.body.

import { escapeHtml } from '../activeRoom/activeRoomShared'
import { MOBILE_LIGHT_FONT_FAMILY, getMobileLightUiContext } from '../../ui/layout/mobileLightUi'
import { VIOLET_3D_BUTTON_CLASS } from '../../ui/layout/violet3dButton'

const MODAL_ID = 'tournament-start-warning-modal'

export const TOURNAMENT_START_WARNING_CONSEQUENCES_TEXT =
  'Ако започнете нова игра, при старта на турнира ще бъдете автоматично изведени от нея. ' +
  'Ще бъдат приложени обичайните последствия от доброволното напускане, включително съответните санкции.'

export type TournamentStartWarningModalInput = {
  tournamentName: string
  startMode: 'fill' | 'scheduled'
  // ISO момент на насрочения старт (сървърно време); null при турнир, който
  // стартира при запълване на местата — тогава няма таймер.
  startsAt: string | null
}

export type TournamentStartWarningModalHandlers = {
  getServerNow: () => number
  onContinue: () => void
  onCancel: () => void
}

export function formatTournamentStartCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

// Освобождава таймера и слушателя на отвореното предупреждение (ако има).
let disposeActiveModal: (() => void) | null = null

export function closeTournamentStartWarningModal(): void {
  disposeActiveModal?.()
  document.getElementById(MODAL_ID)?.remove()
}

export function showTournamentStartWarningModal(
  input: TournamentStartWarningModalInput,
  handlers: TournamentStartWarningModalHandlers,
): void {
  closeTournamentStartWarningModal()

  const startsAtMs = input.startMode === 'scheduled' && input.startsAt !== null ? Date.parse(input.startsAt) : NaN
  const hasTimer = Number.isFinite(startsAtMs)
  const name = escapeHtml(input.tournamentName)
  const mobileLight = getMobileLightUiContext() !== null

  const introHtml = hasTimer
    ? `Турнирът „${name}“, в който сте записани, започва след <strong data-tournament-warning-countdown="1" style="font-variant-numeric:tabular-nums;"></strong>.`
    : `Турнирът „${name}“, в който сте записани, започва при запълване на местата и може да стартира всеки момент.`

  const overlay = document.createElement('div')
  overlay.id = MODAL_ID

  if (mobileLight) {
    overlay.style.cssText =
      `position:fixed;inset:0;z-index:200001;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;font-family:${MOBILE_LIGHT_FONT_FAMILY};`
    overlay.innerHTML = `
    <div style="position:absolute;inset:0;background:rgba(16,24,40,0.45);"></div>
    <div role="dialog" aria-modal="true" aria-label="Скоро започва турнир" style="position:relative;box-sizing:border-box;width:min(100%,400px);border-radius:12px;border:1px solid #E4E7EC;background:#FFFFFF;box-shadow:0 20px 48px rgba(16,24,40,0.18);padding:22px 20px 20px;">
      <div style="display:grid;gap:12px;text-align:center;">
        <div style="font-size:20px;line-height:1.3;font-weight:800;color:#17233C;">Скоро започва турнир</div>
        <div style="font-size:15px;line-height:1.5;color:#111827;font-weight:500;overflow-wrap:anywhere;">${introHtml}</div>
        <div style="font-size:14px;line-height:1.5;color:#475467;font-weight:500;">${TOURNAMENT_START_WARNING_CONSEQUENCES_TEXT}</div>
        <div style="font-size:14px;line-height:1.5;color:#475467;font-weight:700;">С „Продължи“ потвърждавате, че сте съгласни с тези последствия.</div>
        <div style="display:flex;justify-content:center;gap:12px;flex-wrap:wrap;margin-top:6px;">
          <button type="button" data-tournament-warning-cancel="1" style="height:46px;min-width:120px;border:1px solid #D0D5DD;border-radius:10px;background:#FFFFFF;color:#17233C;font-family:inherit;font-size:15px;font-weight:800;cursor:pointer;">Отказ</button>
          <button type="button" data-tournament-warning-continue="1" class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" style="height:46px;min-width:120px;border:0;border-radius:10px;color:#FFFFFF;font-family:inherit;font-size:15px;font-weight:800;cursor:pointer;">Продължи</button>
        </div>
      </div>
    </div>
  `
  } else {
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:200001;display:flex;align-items:center;justify-content:center;padding:24px;font-family:Arial,Helvetica,sans-serif;'
    overlay.innerHTML = `
    <div style="position:absolute;inset:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);"></div>
    <div role="dialog" aria-modal="true" aria-label="Скоро започва турнир" style="position:relative;width:min(92vw,460px);border-radius:8px;border:2px solid rgba(212,165,32,0.72);background:linear-gradient(180deg,rgba(32,32,32,0.98) 0%,rgba(8,8,8,0.99) 100%);box-shadow:0 34px 80px rgba(0,0,0,0.55);padding:24px;">
      <div style="display:grid;gap:14px;text-align:center;">
        <div style="font-size:20px;line-height:1.35;font-weight:900;color:#f8fafc;">Скоро започва турнир</div>
        <div style="font-size:15px;line-height:1.5;color:#f8fafc;font-weight:700;overflow-wrap:anywhere;">${introHtml}</div>
        <div style="font-size:14px;line-height:1.5;color:rgba(255,255,255,0.72);font-weight:700;">${TOURNAMENT_START_WARNING_CONSEQUENCES_TEXT}</div>
        <div style="font-size:14px;line-height:1.5;color:rgba(255,255,255,0.72);font-weight:700;">С „Продължи“ потвърждавате, че сте съгласни с тези последствия.</div>
        <div style="display:flex;justify-content:center;gap:12px;flex-wrap:wrap;margin-top:6px;">
          <button type="button" data-tournament-warning-cancel="1" style="height:46px;min-width:130px;border:1px solid rgba(212,165,32,0.62);border-radius:8px;background:#080808;color:#f8fafc;font-size:15px;font-weight:900;cursor:pointer;">Отказ</button>
          <button type="button" data-tournament-warning-continue="1" style="height:46px;min-width:130px;border:0;border-radius:8px;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;font-size:15px;font-weight:900;cursor:pointer;">Продължи</button>
        </div>
      </div>
    </div>
  `
  }
  document.body.appendChild(overlay)

  let countdownTimerId: number | null = null
  const countdownElement = overlay.querySelector<HTMLElement>('[data-tournament-warning-countdown="1"]')

  function renderCountdown(): void {
    if (countdownElement === null) return
    const remainingMs = startsAtMs - handlers.getServerNow()
    countdownElement.textContent = remainingMs > 0 ? formatTournamentStartCountdown(remainingMs) : '00:00'
  }

  if (hasTimer && countdownElement !== null) {
    renderCountdown()
    countdownTimerId = window.setInterval(renderCountdown, 1000)
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') cancel()
  }

  function dispose(): void {
    if (countdownTimerId !== null) window.clearInterval(countdownTimerId)
    document.removeEventListener('keydown', onKeydown)
    overlay.remove()
    if (disposeActiveModal === dispose) disposeActiveModal = null
  }
  disposeActiveModal = dispose

  function cancel(): void {
    dispose()
    handlers.onCancel()
  }

  document.addEventListener('keydown', onKeydown)
  overlay.querySelector('[data-tournament-warning-cancel="1"]')?.addEventListener('click', cancel)
  overlay.querySelector('[data-tournament-warning-continue="1"]')?.addEventListener('click', () => {
    dispose()
    handlers.onContinue()
  })
}

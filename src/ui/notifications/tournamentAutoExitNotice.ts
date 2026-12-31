// Етап 5 „приоритет на турнирите“: кратко известие след УСПЕШНО автоматично
// извеждане от текуща игра при старта на турнира. Същият вид като другите
// турнирни известия (tournamentEconomyNotification): data-mobile-notice атрибутите
// позволяват на installMobileNoticeLayout да го подреди/оцвети на телефон.

export const TOURNAMENT_AUTO_EXIT_NOTICE_TEXT =
  'Турнирът започна! Бяхте изведени от текущата игра и прехвърлени в турнира.'

type TournamentAutoExitNoticeController = {
  show: (notice: { tournamentId: string; matchId: string }) => void
  destroy: () => void
}

const AUTO_DISMISS_MS = 8_000
const ACCENT = '#facc15'

export function createTournamentAutoExitNotice(options: {
  container: HTMLElement
}): TournamentAutoExitNoticeController {
  let dismissTimer: ReturnType<typeof setTimeout> | null = null
  let lastShownMatchId: string | null = null

  function clearDismissTimer(): void {
    if (dismissTimer !== null) {
      clearTimeout(dismissTimer)
      dismissTimer = null
    }
  }

  function dismiss(): void {
    clearDismissTimer()
    options.container.innerHTML = ''
  }

  function render(): void {
    options.container.innerHTML = `
      <style>
        @keyframes tournamentAutoExitNoticeSlideIn {
          from { opacity:0; transform:translateX(-50%) translateY(-20px); }
          to   { opacity:1; transform:translateX(-50%) translateY(0); }
        }
        #tournament-auto-exit-notice-progress {
          animation: tournamentAutoExitNoticeProgress ${AUTO_DISMISS_MS}ms linear forwards;
        }
        @keyframes tournamentAutoExitNoticeProgress {
          from { width:100%; }
          to   { width:0%; }
        }
        #tournament-auto-exit-notice-close:hover { filter:brightness(1.3); }
        #tournament-auto-exit-notice-close:focus-visible { outline:2px solid #ffffff;outline-offset:2px; }
      </style>
      <div
        id="tournament-auto-exit-notice"
        data-mobile-notice="top"
        role="status"
        aria-live="polite"
        style="
          position:fixed;top:calc(12px + env(safe-area-inset-top, 0px));left:50%;transform:translateX(-50%);
          z-index:99999;
          box-sizing:border-box;
          max-width:min(420px, calc(100vw - 24px));
          background:linear-gradient(135deg,rgba(16,16,18,0.98),rgba(8,8,9,0.98));
          border:1px solid rgba(250,204,21,0.45);
          border-radius:14px;
          padding:11px 12px 13px 12px;
          display:flex;align-items:flex-start;gap:10px;
          box-shadow:0 8px 34px rgba(0,0,0,0.8),0 0 20px rgba(250,204,21,0.10);
          animation:tournamentAutoExitNoticeSlideIn 0.25s ease;
          overflow:hidden;
        "
      >
        <span aria-hidden="true" style="font-size:18px;line-height:1;flex-shrink:0;margin-top:1px;">🏆</span>
        <div data-mobile-notice-part="title" style="flex:1;min-width:0;font-size:13.5px;line-height:1.45;font-weight:700;color:rgba(255,255,255,0.88);overflow-wrap:anywhere;">${TOURNAMENT_AUTO_EXIT_NOTICE_TEXT}</div>
        <button id="tournament-auto-exit-notice-close" data-mobile-notice-part="icon-button" type="button" aria-label="Затвори известието" style="
          width:32px;height:32px;min-width:32px;border-radius:50%;border:1px solid rgba(255,255,255,0.15);
          background:rgba(255,255,255,0.07);color:#fff;
          font-size:14px;font-weight:700;line-height:1;cursor:pointer;
          display:flex;align-items:center;justify-content:center;
          padding:0;flex-shrink:0;margin-top:-1px;
          transition:filter 0.15s;
        ">✕</button>
        <div id="tournament-auto-exit-notice-progress" data-mobile-notice-part="progress" style="
          position:absolute;bottom:0;left:0;height:3px;
          background:${ACCENT};
          border-radius:0 0 0 14px;
        "></div>
      </div>
    `
    options.container.querySelector('#tournament-auto-exit-notice-close')?.addEventListener('click', dismiss)
  }

  function show(notice: { tournamentId: string; matchId: string }): void {
    // Същият мач, докато известието още се вижда — дубликат (повторна доставка): без ново показване.
    if (lastShownMatchId === notice.matchId && dismissTimer !== null) return
    lastShownMatchId = notice.matchId
    clearDismissTimer()
    render()
    dismissTimer = setTimeout(dismiss, AUTO_DISMISS_MS)
  }

  function destroy(): void {
    dismiss()
  }

  return { show, destroy }
}

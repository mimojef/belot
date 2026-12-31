// Етап 2 „приоритет на турнирите“: показва се ПРЕДИ потвърждаване на записване
// в турнир (самостоятелно записване, избор на партньор, приемане на партньорска
// покана) — в самите съществуващи попъпи/карти, без допълнителен прозорец.
export const TOURNAMENT_REGISTRATION_AUTO_LEAVE_NOTICE_TEXT =
  'При започване на турнира ще бъдете автоматично изведени от всяка друга текуща игра. ' +
  'Ще бъдат приложени обичайните последствия от доброволното напускане, включително съответните санкции.'

export function renderTournamentRegistrationNotice(light: boolean, marginBottomPx: number): string {
  if (light) {
    return `<div role="note" data-tournament-registration-notice="1" style="margin:0 0 ${marginBottomPx}px;padding:9px 12px;box-sizing:border-box;border:1px solid #FEDF89;background:#FFFAEB;border-radius:8px;color:#93370D;font-size:13px;font-weight:600;line-height:1.45;">${TOURNAMENT_REGISTRATION_AUTO_LEAVE_NOTICE_TEXT}</div>`
  }
  return `<div role="note" data-tournament-registration-notice="1" style="margin:0 0 ${marginBottomPx}px;padding:8px 10px;box-sizing:border-box;border:1px solid rgba(212,165,32,0.36);background:rgba(212,165,32,0.08);border-radius:8px;color:rgba(255,255,255,0.78);font-size:12px;font-weight:700;line-height:1.45;">${TOURNAMENT_REGISTRATION_AUTO_LEAVE_NOTICE_TEXT}</div>`
}

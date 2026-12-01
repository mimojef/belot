// Гласов чат — обозначение „гласова маса“ в списъците с маси (Белот, „Свара“,
// „Не се сърди човече“). Изнесено БЕЗ промяна от renderLobbyScreen.ts
// (renderPrivateRoomListVoiceBadge на Белот): плътен виолетов pill с бял
// микрофон (Lucide „mic“), със същата височина като „Ръчен старт“.
//
// Обозначава ВЪЗМОЖНОСТТА за глас (сървърната настройка на масата), не дали
// някой в момента говори.

/**
 * dataAttribute — атрибутът, по който играта/тестовете намират знака
 * (Белот: data-private-room-voice-badge, „Свара“: data-svara-voice-badge,
 * „Човече“: data-ludo-voice-badge).
 */
export function renderTableListVoiceBadge(light: boolean, dataAttribute = 'data-private-room-voice-badge'): string {
  const icon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false" style="display:block;"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>'
  // Височината = тази на „Ръчен старт“ във всеки вариант (редът не се разтяга).
  const surface = light
    ? 'width:30px;height:20px;border-radius:999px;background:#7950E8;border:1px solid #6941C6;color:#FFFFFF;box-shadow:0 1px 2px rgba(105,65,198,0.25);'
    : 'width:30px;height:19px;border-radius:5px;background:#8B5CF6;border:1px solid #A78BFA;color:#FFFFFF;box-shadow:0 0 0 1px rgba(0,0,0,0.25);'
  return `<span ${dataAttribute}="1" role="img" aria-label="Гласов чат" title="Гласов чат" style="flex:0 0 auto;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;${surface}">${icon}</span>`
}

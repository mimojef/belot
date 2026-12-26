import type { Seat, ServerRoom } from '../core/serverTypes.js'

/**
 * Белот — ЕДИНСТВЕНОТО решение „мястото е под управление на заместващ бот в мига на приключването“ (оценката е ИНДИВИДУАЛНА по профил/място, не по отбор).
 *
 * Ползва се и от профилната статистика/мисиите (playerProgressStore), и от кампаниите (campaignGameHooks) — така „победа“ означава едно и също навсякъде:
 *   победа на отбора И мястото НЕ е под управление на бот при приключването. Човешкият партньор на заместения играч получава победата си (решението е по място, не „всичко или нищо“ за отбора);
 *   заместеният получава изигран мач, прогрес на нивото и мисии/кампании за УЧАСТИЕ, но не победа, мисия за победа и кампания за победа.
 *
 * Само човешки участник (`kind === 'human'`) може да бъде „заместен“: каталожните ботове не са заместващи и запазват досегашното третиране. Върнал се участник под собствен контрол има
 * `controlledByBot === false` и получава победа. Липсващо състояние/играч → „не е под бот“ (fail-open към досегашното поведение, без да се измислят факти).
 */
export function isHumanSeatBotControlledAtMatchEnd(room: ServerRoom, seat: Seat): boolean {
  const participant = room.seats[seat].participant
  if (participant === null || participant.kind !== 'human') return false
  const finalState = room.game.authoritativeState
  const finalPlayers = finalState !== null && 'players' in finalState ? finalState.players : null
  return finalPlayers?.[seat]?.controlledByBot === true
}

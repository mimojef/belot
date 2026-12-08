// Етап 6Б4Б — проверката за ангажимент в „Свара“ в общия WS guard се прави
// ВЕДНЪЖ на съобщение; resume_room я ползва повторно само за същия профил.
//
// Резултатът живее в една локална променлива на синхронния WS message
// callback (index.ts) — не се пази между съобщения, заявки или процеси.
// null = проверката НЕ е извършена (гост, неприложим тип) → пълна проверка.
// Извършена проверка без ангажимент = { profileId, commitment: null }.

import type { CrossGameCommitmentLocation } from '../protocol/messageTypes.js'

/** Резултатът на svaraLobby.findCommitment; { matchId: '' } = недостъпно хранилище (fail-closed маркер). */
export type SvaraCommitmentResult = { matchId?: unknown; phase?: unknown } | null

/** Дословно досегашното преобразуване от findActiveSvaraCommitment (index.ts): маркерът няма местоположение. */
export function toSvaraCommitmentLocation(commitment: SvaraCommitmentResult): CrossGameCommitmentLocation | null {
  if (commitment === null || typeof commitment.matchId !== 'string' || commitment.matchId === '') return null
  return { gameType: 'svara', kind: commitment.phase === 'lobby' ? 'waiting_room' : 'active_match', matchId: commitment.matchId }
}

/** Извършена проверка в рамките на ЕДНО WS съобщение. */
export type SvaraAdmissionCheck = Readonly<{ profileId: string; commitment: SvaraCommitmentResult }>

export function recordSvaraAdmissionCheck(profileId: string, commitment: SvaraCommitmentResult): SvaraAdmissionCheck {
  return Object.freeze({ profileId, commitment })
}

/**
 * Резултатът за profileId в това съобщение: повторно от вече извършената
 * проверка само за СЪЩИЯ профил; иначе (неизвършена / друг профил) — пълна проверка.
 */
export function findSvaraCommitmentInMessage(
  performed: SvaraAdmissionCheck | null,
  profileId: string,
  find: (profileId: string) => SvaraCommitmentResult,
): SvaraCommitmentResult {
  if (performed !== null && performed.profileId === profileId) return performed.commitment
  return find(profileId)
}

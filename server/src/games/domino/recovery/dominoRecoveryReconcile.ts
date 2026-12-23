// Домино — сверка на записите при възстановяване (Етап 4Г, корекция): snapshot, участници и данни на масата.
//
// ПРАВИЛО: НАДЕЖНИЯТ запис е snapshot-ът (контролна сума SHA-256 + строго валидиране на двигателя) — от него идват играчите по места, правилата на мача
// (капацитет, време за ход, цел) и състоянието. Редовете на участниците и на масата са ИЗВЕДЕНИ от него (записани в същата транзакция при създаването):
//   • различия в производните/изменяемите полета (статус и участие на участник) се поправят от самия запис за възстановяване (store-ът ги пренаписва
//     от състоянието при всеки запис);
//   • различия в данните на масата (липсва ред, друг капацитет, време за ход или цел) не променят играта — тя е изцяло по snapshot-а; масата е
//     неизменима, записва се само бележка;
//   • различие в САМИТЕ участници (друг профил, липсващ или излишен ред) не може да бъде поправено (идентичността е неизменима, а store-ът отказва запис,
//     когато профилите не съвпадат със състоянието) — мачът не може да бъде записван → доказано невъзстановим по правилата на store-а → автоматично
//     анулиране с участниците от snapshot-а (връщането на входовете е по ledger, не по редовете на участниците).
// Администратор не решава нищо: всеки изход е автоматичен.
import type { DominoMatchState } from '../engine/index.js'
import type { DominoStoredParticipant, DominoTableRecord } from '../store/index.js'

export type DominoRecordsVerdict =
  | { verdict: 'consistent' }
  /** Мачът се възстановява от snapshot-а; `notes` описват какво е различно (и ще бъде поправено или игнорирано). */
  | { verdict: 'recoverable'; notes: readonly string[] }
  /** Профилите на участниците в хранилището не съвпадат със snapshot-а: store-ът не може да записва за този мач. */
  | { verdict: 'unrecoverable'; reason: 'participants-identity' }

export function reconcileDominoRecords(state: DominoMatchState, table: DominoTableRecord | null, participants: readonly DominoStoredParticipant[]): DominoRecordsVerdict {
  const expected = new Set(state.playerOrder)
  const stored = new Set(participants.map((item) => item.profileId))
  if (participants.length !== state.playerOrder.length || stored.size !== participants.length || stored.size !== expected.size || [...expected].some((profileId) => !stored.has(profileId))) {
    return { verdict: 'unrecoverable', reason: 'participants-identity' }
  }
  const notes: string[] = []
  if (participants.some((item) => state.playerOrder[item.seat] !== item.profileId)) notes.push('participant-seats-differ')
  if (participants.some((item) => {
    const status = state.statuses[item.profileId]
    return item.status !== status || item.committed !== (status === 'active')
  })) notes.push('participant-status-differs')
  if (table === null) notes.push('table-missing')
  else if (table.capacity !== state.initialPlayerCount || table.turnSeconds !== state.config.turnSeconds || table.targetScore !== state.config.targetScore) notes.push('table-config-differs')
  return notes.length === 0 ? { verdict: 'consistent' } : { verdict: 'recoverable', notes }
}

/** Участниците по места от НАДЕЖНИЯ snapshot (за анулиране, когато редовете на участниците не са надеждни). */
export function snapshotParticipants(state: DominoMatchState): Array<{ profileId: string; seat: number; status: string }> {
  return state.playerOrder.map((profileId, seat) => ({ profileId, seat, status: String(state.statuses[profileId]) }))
}

// Домино — СТАТУСИ НА УЧАСТНИЦИТЕ В МАЧА и избор на започващ след елиминиране (чиста логика; Етап 2В).
//
// Три статуса, различни по право и по присъствие в рунда:
//   • 'active'     — има право да продължи мача и да получи наградата; играе човекът;
//   • 'leaving'    — доброволно напуснал в ТЕКУЩ рунд: губи правото да спечели; ръката му остава в рунда и рундът се довършва от доверен бот;
//   • 'eliminated' — окончателно извън мача: не участва в следващи рундове (след края на рунда, на който е бил 'leaving',
//                    при напускане между рундовете, а при победа на последния останал — всички останали).
// Първоначалният списък и редът на участниците се пазят за целия мач (`playerOrder`); точките на напусналите остават като история.
//
// УПРАВЛЕНИЕ (Етап 3В) — отделно от статуса: кой управлява мястото в момента.
//   • 'human' — реалният играч;
//   • 'bot'   — ботът: временно заместен участник ('active' + 'bot', запазва правото на връщане, победа и награда) или доброволно
//               напуснал ('leaving' / 'eliminated' — винаги 'bot', без право на връщане).
// Всички започват мача като 'active' + 'human'. `controlEpoch` е ПОКОЛЕНИЕТО на управлението на мястото: расте с 1 при всяка смяна
// (поемане от бот при изтекло време, връщане на човека, напускане на човек). Затова нечетно поколение ⇔ 'bot', четно ⇔ 'human'.
//
// Този модул съдържа само данни и чисти помощни функции; преходите са в dominoMatchCommands.ts, а проверката на съгласуваността — в dominoMatch.ts.

import { DominoEngineError } from './dominoTiles.js'

export type DominoPlayerStatus = 'active' | 'leaving' | 'eliminated'

/** Кой управлява мястото (Етап 3В): реалният играч или ботът. Отделно от статуса. */
export type DominoPlayerControl = 'human' | 'bot'

export const DOMINO_PLAYER_CONTROLS: readonly DominoPlayerControl[] = ['human', 'bot']

/** Управлението по участник (всички първоначални участници). */
export type DominoPlayerControls = Record<string, DominoPlayerControl>

/** Поколението на управлението по участник: цяло число ≥ 0, расте с 1 при всяка смяна; нечетно ⇔ 'bot'. */
export type DominoControlEpochs = Record<string, number>

export function isDominoPlayerControl(value: unknown): value is DominoPlayerControl {
  return value === 'human' || value === 'bot'
}

/** Управлението, което съответства на поколението: всеки започва като човек (0), всяка смяна обръща управлението. */
export function dominoControlOfEpoch(epoch: number): DominoPlayerControl {
  return epoch % 2 === 1 ? 'bot' : 'human'
}

export const DOMINO_PLAYER_STATUSES: readonly DominoPlayerStatus[] = ['active', 'leaving', 'eliminated']

/** Статусите по участник (всички първоначални участници, по един статус). */
export type DominoPlayerStatuses = Record<string, DominoPlayerStatus>

/**
 * Как е приключило начисляването на точки за последния приключил рунд (отделно от математическото обобщение):
 *   • 'winner'          — точките на победителя са добавени към неговия резултат;
 *   • 'tie'             — равенство при блокиране: никой не получава точки;
 *   • 'departed-winner' — математически победител е бот на доброволно напуснал: НИКОЙ не получава точки и точките не се прехвърлят.
 * `points` е реално начисленото (0 при 'tie' и 'departed-winner'); `playerId` е получателят или null.
 */
export type DominoRoundAward = { playerId: string | null; points: number; reason: 'winner' | 'tie' | 'departed-winner' }

export type DominoStatusCounts = { active: number; leaving: number; eliminated: number }

/** Управлението на участник; `null`, ако идентификаторът не е участник (безопасно и за име като „__proto__“). */
export function getDominoPlayerControl(controls: DominoPlayerControls, playerId: unknown): DominoPlayerControl | null {
  if (typeof playerId !== 'string' || !Object.prototype.hasOwnProperty.call(controls, playerId)) return null
  return controls[playerId]!
}

export function isDominoPlayerStatus(value: unknown): value is DominoPlayerStatus {
  return value === 'active' || value === 'leaving' || value === 'eliminated'
}

/** Статусът на участник; `null`, ако идентификаторът не е участник в мача (безопасно и за име като „__proto__“). */
export function getDominoPlayerStatus(statuses: DominoPlayerStatuses, playerId: unknown): DominoPlayerStatus | null {
  if (typeof playerId !== 'string' || !Object.prototype.hasOwnProperty.call(statuses, playerId)) return null
  return statuses[playerId]!
}

export function countDominoStatuses(order: readonly string[], statuses: DominoPlayerStatuses): DominoStatusCounts {
  const counts: DominoStatusCounts = { active: 0, leaving: 0, eliminated: 0 }
  for (const playerId of order) counts[statuses[playerId]!] += 1
  return counts
}

/** Участниците на следващ рунд: само `active`, в първоначалния им относителен ред по часовниковата стрелка. */
export function listDominoActivePlayerIds(order: readonly string[], statuses: DominoPlayerStatuses): string[] {
  return order.filter((playerId) => statuses[playerId] === 'active')
}

/**
 * Кой започва рунда. Предвиденият започващ (победителят; при равенство — предишният започващ) започва, ако още има право.
 * Иначе започва следващият участник с право по часовниковата стрелка, считано от ПЪРВОНАЧАЛНОТО място на предвидения
 * (прескачат се всички подред елиминирани места). Не е произволен избор.
 */
export function resolveDominoNextStarter(order: readonly string[], intendedId: string, isEligible: (playerId: string) => boolean): string {
  const start = order.indexOf(intendedId)
  if (start < 0) throw new DominoEngineError('invariant-violation', 'the intended starter is not a player of the match')
  for (let offset = 0; offset < order.length; offset += 1) {
    const candidate = order[(start + offset) % order.length]!
    if (isEligible(candidate)) return candidate
  }
  throw new DominoEngineError('invariant-violation', 'no player is left to start the round')
}

/** Дали `inner` е подредица на `outer` със същия относителен ред (участниците на рунда спрямо участниците на мача). */
export function isDominoSubsequence(inner: readonly string[], outer: readonly string[]): boolean {
  let cursor = 0
  for (const id of inner) {
    while (cursor < outer.length && outer[cursor] !== id) cursor += 1
    if (cursor >= outer.length) return false
    cursor += 1
  }
  return true
}

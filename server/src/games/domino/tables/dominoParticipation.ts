// Домино — допустимост за участие в маса (Етап 5Б): общата защита срещу ЕДНОВРЕМЕННО участие в различни игри + допустимост на входа. Чист модул.
//
// Решение D1 на собственика: активният мач има приоритет пред чакалнята; двупосочна защита; „недостъпно“ се различава от „няма участие“ и отказва (fail-closed).
//   - Тази посока (Домино → другите игри): преди създаване и сядане се пита търсачът на ангажименти в ДРУГИТЕ игри. Търсачът е порт — модулът не знае кои са другите игри;
//     свързването с реалните търсачи (чакаща маса или активен мач в другите игри) е Етап 5В/5Е.
//   - Обратната посока (другите игри → Домино): `findDominoWaitingCommitment` (dominoWaitingRoomViews.ts) е готов търсач за общия списък на ангажиментите; регистрацията му е Етап 5Е.
//
// Ред на проверките (твърд): (1) преграда за платени мачове (до Етап 6) → (2) участие в друга игра → (3) допустимост на входа (общата проверка активен вход → ниво → баланс + строг каталог).
// Чисто четене: нищо не се удържа и не се записва. Всяка грешка на порт → отказ „недостъпно“, никога мълчаливо разрешение.

import { evaluateDominoTableAdmission, type DominoTableAdmissionDeps } from './dominoEntryCatalog.js'
import { evaluateDominoPaidMatchGate } from './dominoPaidMatchGate.js'

/** Резултатът на търсача на ангажименти в ДРУГИТЕ игри: свободен, ангажиран (с местоположение за бутона „Виж“) или недостъпен (проверката не е възможна). */
export type DominoCrossGameFinding =
  | { status: 'free' }
  | { status: 'committed'; location: Readonly<Record<string, unknown>> }
  | { status: 'unavailable' }

export type DominoCrossGameFinder = (profileId: string) => DominoCrossGameFinding

export const DOMINO_CROSS_GAME_BLOCKED_CODE = 'cross_game_commitment_blocked'
/** Същият текст като общия отказ „Вече участвате в друга игра“ на другите игри. */
export const DOMINO_CROSS_GAME_BLOCKED_MESSAGE = 'Вече участвате в друга игра. Напуснете я, преди да започнете нова.'
export const DOMINO_CROSS_GAME_UNAVAILABLE_CODE = 'cross_game_check_unavailable'
export const DOMINO_CROSS_GAME_UNAVAILABLE_MESSAGE = 'Проверката за участие в друга игра не е възможна в момента. Опитай отново.'
export const DOMINO_PROFILE_NOT_FOUND_CODE = 'profile_not_found'
export const DOMINO_PROFILE_NOT_FOUND_MESSAGE = 'Профилът не беше намерен.'

export type DominoParticipationInput = { profileId: string; entryFee: number }

export type DominoParticipationRefusal = {
  ok: false
  code: string
  message: string
  /** Само при отказ поради участие в друга игра: къде е ангажиментът (за „Виж“). */
  location?: Readonly<Record<string, unknown>>
}

export type DominoParticipationVerdict = { ok: true } | DominoParticipationRefusal

/** Порт на хранилището на чакалните: решава дали профилът може да създаде/заеме маса с този вход. Синхронен; хвърлено изключение се третира като отказ. */
export type DominoParticipationCheck = (input: DominoParticipationInput) => DominoParticipationVerdict

/** Проверка на участието в друга игра. Търсач, който хвърли или върне непознат резултат → „недостъпно“ (fail-closed). */
export function checkDominoCrossGame(find: DominoCrossGameFinder, profileId: string): DominoParticipationVerdict {
  let finding: DominoCrossGameFinding
  try {
    finding = find(profileId)
  } catch {
    return { ok: false, code: DOMINO_CROSS_GAME_UNAVAILABLE_CODE, message: DOMINO_CROSS_GAME_UNAVAILABLE_MESSAGE }
  }
  if (typeof finding === 'object' && finding !== null && finding.status === 'free') return { ok: true }
  if (typeof finding === 'object' && finding !== null && finding.status === 'committed') {
    return { ok: false, code: DOMINO_CROSS_GAME_BLOCKED_CODE, message: DOMINO_CROSS_GAME_BLOCKED_MESSAGE, location: finding.location }
  }
  return { ok: false, code: DOMINO_CROSS_GAME_UNAVAILABLE_CODE, message: DOMINO_CROSS_GAME_UNAVAILABLE_MESSAGE }
}

export type DominoParticipationDeps = {
  /** Търсачът на ангажименти в ДРУГИТЕ игри (не в Домино). */
  crossGame: DominoCrossGameFinder
  /** Нивото на играча (null — непознат профил). */
  getPlayerLevel: (profileId: string) => number | null
  /** Общият четец на каталога и общата проверка на входа (същите като в `evaluateDominoTableAdmission`). */
  admission: Omit<DominoTableAdmissionDeps, 'paidMatchesAvailable'>
  /** Само за изолирани тестове на следващите подетапи. Продукционното свързване НЕ го подава → преградата на Етап 5А (затворена до Етап 6). */
  paidMatchesAvailable?: boolean
}

/** Съставя порта за хранилището: преграда → участие в друга игра → допустимост на входа. */
export function createDominoParticipationCheck(deps: DominoParticipationDeps): DominoParticipationCheck {
  return (input) => {
    try {
      const gate = evaluateDominoPaidMatchGate(input.entryFee, deps.paidMatchesAvailable)
      if (!gate.ok) return gate
      const crossGame = checkDominoCrossGame(deps.crossGame, input.profileId)
      if (!crossGame.ok) return crossGame
      const playerLevel = deps.getPlayerLevel(input.profileId)
      if (playerLevel === null || playerLevel === undefined) return { ok: false, code: DOMINO_PROFILE_NOT_FOUND_CODE, message: DOMINO_PROFILE_NOT_FOUND_MESSAGE }
      const admission = evaluateDominoTableAdmission(
        { ...deps.admission, ...(deps.paidMatchesAvailable === undefined ? {} : { paidMatchesAvailable: deps.paidMatchesAvailable }) },
        { profileId: input.profileId, playerLevel, entryFee: input.entryFee },
      )
      if (!admission.ok) return { ok: false, code: admission.code, message: admission.message }
      return { ok: true }
    } catch {
      return { ok: false, code: DOMINO_CROSS_GAME_UNAVAILABLE_CODE, message: DOMINO_CROSS_GAME_UNAVAILABLE_MESSAGE }
    }
  }
}

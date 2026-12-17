// Домино — ВЪЗСТАНОВЯВАНЕ НА ИГРОВОТО ВРЕМЕ след престой на сървъра (чиста логика; Етап 4А).
//
// РЕШЕНИЕ НА СОБСТВЕНИКА: при спиране игровото време се ЗАМРАЗЯВА. При възстановяване в момент R (довереното време на новия процес):
//   • при контролирано спиране (валиден `stoppedAt`): престой = R − stoppedAt — точна компенсация, изразходваното до спирането остава изразходвано;
//   • при внезапен срив (без `stoppedAt`):           престой = R − savedAt   — одобреното приблизително възстановяване (виж ограниченията).
// Всички ИГРОВИ времена се изместват с една и съща стойност `shiftMs = R − котвата`: моментът на спирането (котвата) съответства на R, затова
// всеки срок запазва точно оставащото си време към котвата — без нов пълен таймер, без ново закъснение на бота, без ново разбъркване.
//
// ИГРОВИ времена (изместват се): `updatedAt` и полетата на текущия срок `timing` — `startedAt`, `endsAt` (раздаване и пауза), `deadlineAt`,
// `botActionAt`, `resumeRequestedAt`. Други времена в състоянието на двигателя НЯМА (проверява се от check:domino-persistence-stage4a чрез
// независим инвентар). ИСТОРИЧЕСКИ/ОТЧЕТНИ времена (НЕ се изместват): `savedAt` и `stoppedAt` на прочетения snapshot (описват записа на
// предишния процес) и бъдещите колони на базата (създаване, край на мача и т.н.). Приключил мач няма текущ срок: не се измества изобщо
// (`updatedAt` е моментът на края — исторически).
//
// ГАРАНЦИИ (при `shiftMs` = R − котвата):
//   • всички разлики между игровите времена са непроменени (срок − начало, срок на бота − начало, заявка − срок, endsAt − startedAt);
//   • срок, изтекъл към котвата, остава изтекъл към R (`срок ≤ котвата ⇒ срок' ≤ R`), а неизтекъл запазва точно оставащото си време;
//   • `updatedAt' ≤ R` (защото `updatedAt ≤ savedAt ≤ котвата`) — новият процес може да продължи с монотонно време от R;
//   • невидимите данни, точките, управлението, ревизията и крайният резултат не се пипат.
// ПРЕСТОЯТ никога не е отрицателен: `downtimeMs = max(0, R − котвата)`. R < котвата означава корекция на системния часовник назад (стенният
// часовник е по-рано от времето на записа): тогава `shiftMs` е отрицателен, `clockRegressionMs = котвата − R`, и играта продължава точно от
// момента на спирането — без добавено и без отнето време (вместо мачът да чака, докато часовникът догони записаните срокове).
// Резултат извън [0, DOMINO_MAX_TIME_MS] → отказ 'time-out-of-range'.

import { DOMINO_MAX_TIME_MS, cloneDominoMatchState, findDominoMatchViolations, isDominoTime, type DominoMatchState } from '../engine/index.js'
import { DominoSnapshotError, validateDominoMatchSnapshot, type DominoMatchSnapshot, type DominoSnapshotRejection } from './dominoSnapshot.js'

/** Игровите времеви полета на състоянието на двигателя (формат 1) — единствените, които се изместват. */
export const DOMINO_GAME_TIME_FIELDS: readonly string[] = Object.freeze([
  'updatedAt',
  'timing.startedAt',
  'timing.endsAt',
  'timing.deadlineAt',
  'timing.botActionAt',
  'timing.resumeRequestedAt',
])

export type DominoTimeAnchor = 'stopped-at' | 'saved-at'

export type DominoSnapshotTimeRestore =
  | {
      status: 'restored'
      /** Новото състояние (копие) с изместените игрови времена. */
      state: DominoMatchState
      /** Котвата: маркерът на контролираното спиране или времето на последния устойчив запис. */
      anchor: DominoTimeAnchor
      anchorAt: number
      recoveryAt: number
      /** Изместването на игровите времена (R − котвата; отрицателно само при корекция на часовника назад; 0 за приключил мач). */
      shiftMs: number
      /** Компенсираният престой: max(0, R − котвата). */
      downtimeMs: number
      /** Колко по-рано от котвата е R (корекция на системния часовник назад); иначе 0. */
      clockRegressionMs: number
      /** false — приключил мач: времената не се изместват. */
      shifted: boolean
    }
  | { status: 'rejected'; reason: 'invalid-recovery-time' | 'invalid-snapshot' | 'time-out-of-range'; snapshotRejection: DominoSnapshotRejection | null }

/**
 * Компенсиране на престоя за snapshot, прочетен при възстановяване в момент `recoveryAt` (доверено време на новия процес). Чиста функция:
 * входът не се променя; snapshot-ът се проверява строго; резултатът се проверява с валидатора на двигателя. Не хвърля при невалиден вход.
 */
export function restoreDominoSnapshotTime(snapshot: unknown, recoveryAt: unknown): DominoSnapshotTimeRestore {
  if (!isDominoTime(recoveryAt)) return { status: 'rejected', reason: 'invalid-recovery-time', snapshotRejection: null }
  const validation = validateDominoMatchSnapshot(snapshot)
  if (validation.status === 'rejected') return { status: 'rejected', reason: 'invalid-snapshot', snapshotRejection: validation }
  const valid: DominoMatchSnapshot = validation.snapshot
  const anchor: DominoTimeAnchor = valid.stoppedAt === null ? 'saved-at' : 'stopped-at'
  const anchorAt = valid.stoppedAt ?? valid.savedAt
  const difference = recoveryAt - anchorAt
  const downtimeMs = Math.max(0, difference)
  const clockRegressionMs = Math.max(0, -difference)
  if (valid.state.phase === 'finished') {
    // Приключил мач: няма текущ срок; моментът на края е исторически.
    return { status: 'restored', state: cloneDominoMatchState(valid.state), anchor, anchorAt, recoveryAt, shiftMs: 0, downtimeMs, clockRegressionMs, shifted: false }
  }
  let state: DominoMatchState
  try {
    state = shiftDominoMatchTime(valid.state, difference)
  } catch (error) {
    if (error instanceof DominoSnapshotError && error.code === 'time-out-of-range') return { status: 'rejected', reason: 'time-out-of-range', snapshotRejection: null }
    throw error
  }
  // Защитна проверка на резултата (по построение е валиден). Нарушение тук е дефект на кода, НЕ повреда на snapshot-а.
  if (findDominoMatchViolations(state).length > 0 || state.updatedAt > recoveryAt) throw new DominoSnapshotError('internal-error')
  return { status: 'restored', state, anchor, anchorAt, recoveryAt, shiftMs: difference, downtimeMs, clockRegressionMs, shifted: true }
}

/**
 * Изместване на ИГРОВИТЕ времена на валидно състояние с `shiftMs` (цяло число, може да е отрицателно). Връща ново състояние (копие);
 * входът не се променя. Време извън [0, DOMINO_MAX_TIME_MS] → `DominoSnapshotError('time-out-of-range')`. Не проверява правилата: за
 * възстановяване се ползва `restoreDominoSnapshotTime`.
 */
export function shiftDominoMatchTime(state: DominoMatchState, shiftMs: number): DominoMatchState {
  if (typeof shiftMs !== 'number' || !Number.isSafeInteger(shiftMs) || Math.abs(shiftMs) > DOMINO_MAX_TIME_MS) throw new DominoSnapshotError('time-out-of-range')
  const next = cloneDominoMatchState(state)
  const move = (value: number): number => {
    const shifted = value + shiftMs
    if (!isDominoTime(shifted)) throw new DominoSnapshotError('time-out-of-range')
    return shifted
  }
  next.updatedAt = move(next.updatedAt)
  const timing = next.timing
  if (timing !== null) {
    timing.startedAt = move(timing.startedAt)
    if (timing.kind === 'turn') {
      timing.deadlineAt = move(timing.deadlineAt)
      if (timing.botActionAt !== null) timing.botActionAt = move(timing.botActionAt)
      if (timing.resumeRequestedAt !== null) timing.resumeRequestedAt = move(timing.resumeRequestedAt)
    } else {
      timing.endsAt = move(timing.endsAt)
    }
  }
  return next
}

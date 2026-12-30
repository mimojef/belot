/**
 * dominoFinishedWindow — „Приключили“ в лобито на Домино са само за последните 2 часа; тук е чистата логика (без DOM и таймери), с която отворено лоби само изважда мач, щом прозорецът му изтече.
 *
 * Сървърът изпраща списъка само при заявка/промяна, затова без това един приключил мач би стоял в отворено лоби (и в брояча) до следващия push или презареждане.
 * Срокът НЕ зависи от часовника на клиента: при получаване на списъка се взема разликата между сървърното „сега“ (`serverNow`) и края на мача, и тя се прибавя към
 * местния час на получаването. Грешката е най-много мрежовата латентност.
 */
import type { DominoGameListView } from '../../network/createGameServerClient'

/** Същото като `DOMINO_FINISHED_VISIBILITY_HOURS` (2 часа) на сървъра — проверява се от check:domino-lobby-tabs. */
export const DOMINO_FINISHED_VISIBILITY_MS = 2 * 60 * 60 * 1000
/** Най-голямото безопасно закъснение на `setTimeout` (по-дълго се сработва веднага); по-далечен срок се насрочва на части. */
export const DOMINO_MAX_TIMER_MS = 2_000_000_000

/** Местният час (`localNow` при получаване), до който всеки приключил мач е в прозореца (включително — като `finished_at ≥ сега − 2 ч` на сървъра). Мач без край няма срок. */
export function computeFinishedDeadlines(finished: readonly DominoGameListView[], serverNow: number, localNow: number): Map<string, number> {
  const deadlines = new Map<string, number>()
  for (const game of finished) {
    if (game.finishedAt === null) continue
    deadlines.set(game.matchId, localNow + (game.finishedAt + DOMINO_FINISHED_VISIBILITY_MS - serverNow))
  }
  return deadlines
}

/** Приключилите, които още са в прозореца към `localNow`. */
export function filterVisibleFinished(finished: readonly DominoGameListView[], deadlines: ReadonlyMap<string, number>, localNow: number): DominoGameListView[] {
  return finished.filter((game) => {
    const deadline = deadlines.get(game.matchId)
    return deadline === undefined || localNow <= deadline
  })
}

/** След колко ms най-близкият още видим мач излиза от прозореца (с 1 ms запас, за да е вече извън него), най-много `DOMINO_MAX_TIMER_MS`; `null` — няма какво да изтича. */
export function nextFinishedExpiryDelayMs(deadlines: ReadonlyMap<string, number>, localNow: number): number | null {
  let next: number | null = null
  for (const deadline of deadlines.values()) {
    if (deadline < localNow) continue
    if (next === null || deadline < next) next = deadline
  }
  return next === null ? null : Math.min(DOMINO_MAX_TIMER_MS, Math.max(1, next - localNow + 1))
}

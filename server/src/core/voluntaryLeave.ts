// Общ резултатен тип за „доброволно напускане за профил“ във всички игри.
//
// Етап 1 на docs/tournament-priority.md: всяка игра предоставя функция, която
// изпълнява СЪЩИЯ път като бутона „Изход“ и може да се вика по profileId, без
// клиентска връзка. Тук няма игрова логика и няма финансови операции — само
// типовете и комбинаторът на резултатите. Ползват се от leaveAllOrdinaryGamesForProfile
// (server/src/index.ts), който от Етап 3 се вика от координатора на турнирите при
// автоматичното извеждане на участник при реален старт на турнира.

/** Откъде идва напускането. Само за диагностика — не променя последствията. */
export type VoluntaryLeaveSource = 'user' | 'tournament_priority'

/**
 * Резултат от опит за напускане на всички игри на една игра за даден профил.
 *
 * - left: участието е прекратено (или вече беше прекратено — идемпотентно).
 * - pending: прекратяването е прието, но още не е трайно потвърдено
 *   (напр. замразен запис); профилът НЕ е свободен, докато не се потвърди.
 * - not_participating: профилът няма участие в тази игра.
 * - retry_later: временна пречка (стартираща се маса, непотвърден запис,
 *   модулът не е готов); безопасно е повторно извикване.
 * - refused: напускането е отказано по правило (напр. липсва съгласие за
 *   санкция); повторението няма да помогне без промяна на входа.
 */
export type VoluntaryLeaveOutcome =
  | { readonly status: 'left' }
  | { readonly status: 'pending' }
  | { readonly status: 'not_participating' }
  | { readonly status: 'retry_later'; readonly reason: string }
  | { readonly status: 'refused'; readonly reason: string }

export const VOLUNTARY_LEAVE_LEFT: VoluntaryLeaveOutcome = Object.freeze({ status: 'left' })
export const VOLUNTARY_LEAVE_PENDING: VoluntaryLeaveOutcome = Object.freeze({ status: 'pending' })
export const VOLUNTARY_LEAVE_NOT_PARTICIPATING: VoluntaryLeaveOutcome = Object.freeze({ status: 'not_participating' })

export function voluntaryLeaveRetryLater(reason: string): VoluntaryLeaveOutcome {
  return { status: 'retry_later', reason }
}

export function voluntaryLeaveRefused(reason: string): VoluntaryLeaveOutcome {
  return { status: 'refused', reason }
}

/** Профилът е освободен от тази игра (нищо повече не го държи там). */
export function isVoluntaryLeaveReleased(outcome: VoluntaryLeaveOutcome): boolean {
  return outcome.status === 'left' || outcome.status === 'not_participating'
}

const OUTCOME_SEVERITY: Record<VoluntaryLeaveOutcome['status'], number> = {
  not_participating: 0,
  left: 1,
  pending: 2,
  retry_later: 3,
  refused: 4,
}

/**
 * Обединява резултатите от няколко цели в една игра (напр. няколко Белот стаи)
 * или от няколко игри. Най-лошият печели: профилът е свободен само ако всички
 * части са свободни. „left“ побеждава „not_participating“, за да се вижда, че
 * реално е имало напускане. Празен списък = нямаше участие.
 */
export function combineVoluntaryLeaveOutcomes(outcomes: readonly VoluntaryLeaveOutcome[]): VoluntaryLeaveOutcome {
  let worst: VoluntaryLeaveOutcome = VOLUNTARY_LEAVE_NOT_PARTICIPATING
  for (const outcome of outcomes) {
    if (OUTCOME_SEVERITY[outcome.status] > OUTCOME_SEVERITY[worst.status]) worst = outcome
  }
  return worst
}

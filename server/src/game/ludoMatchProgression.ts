import type { LudoMatchSnapshot } from './ludoMatchRuntime.js'

/**
 * Отчитане на завършен „Не се сърди човече“ мач в профилната статистика (общи + per-game броячи,
 * ниво) — единствената реализация; index.ts я вика, а проверките я импортират директно (без
 * огледално копие на логиката).
 *
 * Правила (Етап 1, статистика по игри):
 *  - +1 изиграна игра за ВСЕКИ реален участник от snapshot.players (вкл. напуснал/заменен —
 *    forfeit-нал играч остава в списъка до собствения си пост-финален „leave“, затова НЕ се
 *    филтрира по leftColors).
 *  - +1 победа само за winnerColor, ако цветът НЕ е бил под управление на заместващ бот в мига
 *    на приключването (snapshot.botControlledColors е състоянието при финала). Върнал се играч
 *    под собствен контрол няма цвета в списъка и получава победа.
 *  - Всеки участник е отделна атомарна транзакция на store-а (ledger ред + броячи); повторно
 *    извикване (рестарт/повторна обработка) е no-op благодарение на PRIMARY KEY (scope_id,
 *    profile_id).
 * Връща false, ако записът за поне един участник е fail-нал (DB грешка) — caller-ът тогава НЕ
 * маха finished snapshot-а, за да може следващият boot recovery да довърши записа. Всички
 * участници се опитват независимо от предишен fail.
 */
export type LudoProgressionStore = {
  recordCompletedGameForProfile: (
    scopeId: string,
    profileId: string,
    source: string,
    didWin: boolean,
  ) => { ok: boolean; recorded: boolean; winRecorded: boolean }
}

export const LUDO_PROGRESSION_SOURCE = 'ludo_match'

export function didLudoPlayerWinForStats(
  snapshot: Pick<LudoMatchSnapshot, 'state' | 'botControlledColors'>,
  color: LudoMatchSnapshot['players'][number]['color'],
): boolean {
  // Array.isArray: finished snapshot, прочетен суров от active_ludo_match_snapshots при boot
  // recovery, може да няма полето (по-стар формат) — липсата означава „без бот-контрол“.
  const botControlled = Array.isArray(snapshot.botControlledColors) && snapshot.botControlledColors.includes(color)
  return color === snapshot.state.winnerColor && !botControlled
}

export function recordLudoMatchProgression(
  store: LudoProgressionStore,
  snapshot: LudoMatchSnapshot,
): boolean {
  if (snapshot.state.status !== 'finished') return true
  let allRecorded = true
  for (const player of snapshot.players) {
    const result = store.recordCompletedGameForProfile(
      snapshot.matchId,
      player.profileId,
      LUDO_PROGRESSION_SOURCE,
      didLudoPlayerWinForStats(snapshot, player.color),
    )
    if (!result.ok) allRecorded = false
  }
  return allRecorded
}

export type RankProgressSnapshot = {
  rankLevel: number
  /** Реално изиграните игри (profile_progress.completed_games_count) — никога не се променят от нивата. */
  completedGamesCount: number
  /**
   * Реално-еквивалентни граници на текущото ниво: completedGamesCount − игрите вътре в нивото и
   * completedGamesCount + остават до следващото. При rank_games_offset = 0 са точните прагове
   * на нивото; при ненулев offset НЕ са „ефективни“ игри (никога не показваме ефективните като
   * изиграни) — клиентът показва прогреса като (completed − current) / (next − current).
   */
  currentRankGames: number
  nextRankGames: number
  /** 0 само на максималното ниво (няма следващо). */
  gamesUntilNextRank: number
  /** [0..1); на максималното ниво е 1. */
  progressRatio: number
}

export const RANK_MAX_LEVEL = 99

// [rankLevel, totalGamesRequired] — интерполира се линейно между котвите (нива 1–50, непроменени).
const RANK_ANCHORS: [number, number][] = [
  [1,   0],
  [5,   15],
  [10,  40],
  [20,  150],
  [30,  400],
  [40,  900],
  [50,  1800],
]

// Нива 50–99 (Етап 2): [отНиво, доНиво, игриЗаНиво]. Общият праг на ниво 99 за нов профил е
// 1800 + 10·100 + 10·125 + 10·150 + 10·175 + 9·200 = 9100 игри.
const RANK_EXTENDED_BANDS: readonly (readonly [number, number, number])[] = [
  [50, 60, 100],
  [60, 70, 125],
  [70, 80, 150],
  [80, 90, 175],
  [90, RANK_MAX_LEVEL, 200],
]

/**
 * Ефективни игри, нужни за достигане на нивото (за нов профил = реални игри). Нивата над 99 не
 * съществуват — подаденото ниво се ограничава до 99.
 */
export function getCompletedGamesRequiredForRank(rankLevel: number): number {
  const safeRank = Math.min(RANK_MAX_LEVEL, Math.max(1, Math.trunc(rankLevel)))

  for (let i = 0; i < RANK_ANCHORS.length - 1; i++) {
    const [r1, g1] = RANK_ANCHORS[i]!
    const [r2, g2] = RANK_ANCHORS[i + 1]!

    if (safeRank >= r1 && safeRank <= r2) {
      const t = (safeRank - r1) / (r2 - r1)
      return Math.round(g1 + t * (g2 - g1))
    }
  }

  let games = RANK_ANCHORS[RANK_ANCHORS.length - 1]![1]
  for (const [fromLevel, toLevel, gamesPerLevel] of RANK_EXTENDED_BANDS) {
    if (safeRank <= toLevel) return games + (safeRank - fromLevel) * gamesPerLevel
    games += (toLevel - fromLevel) * gamesPerLevel
  }

  return games
}

export function getRankLevelForCompletedGames(completedGamesCount: number): number {
  const safeCount = Math.max(0, Math.trunc(completedGamesCount))
  let rankLevel = 1

  while (rankLevel < RANK_MAX_LEVEL && safeCount >= getCompletedGamesRequiredForRank(rankLevel + 1)) {
    rankLevel += 1
  }

  return rankLevel
}

const ELO_K = 32

export function computeEloChange(
  myRating: number,
  opponentRating: number,
  didWin: boolean,
): number {
  const expected = 1 / (1 + Math.pow(10, (opponentRating - myRating) / 400))
  const score = didWin ? 1 : 0
  return Math.round(ELO_K * (score - expected))
}

const RANK_TIERS: [number, string][] = [
  [50, 'Легенда'],
  [40, 'Гросмайстор'],
  [30, 'Майстор'],
  [20, 'Напреднал'],
  [10, 'Любител'],
  [5,  'Новак'],
  [1,  'Начинаещ'],
]

export function getRankTitleForLevel(rankLevel: number): string {
  for (const [minLevel, title] of RANK_TIERS) {
    if (rankLevel >= minLevel) return title
  }
  return 'Начинаещ'
}

/**
 * Ниво и прогрес от реалните игри + profile_progress.rank_games_offset.
 *
 * Нивото се изчислява от ефективните игри (реални + offset). Offset пази нивото и процента на
 * прогрес на профилите, достигнали ниво 50+ при старата скала (90 игри за ниво); за всички
 * останали е 0. Реалните броячи не се променят.
 */
export function createRankProgressSnapshot(
  completedGamesCount: number,
  rankGamesOffset = 0,
): RankProgressSnapshot {
  const safeCount = Math.max(0, Math.trunc(completedGamesCount))
  const safeOffset = Number.isFinite(rankGamesOffset) ? Math.max(0, Math.trunc(rankGamesOffset)) : 0
  const effectiveGames = safeCount + safeOffset
  const rankLevel = getRankLevelForCompletedGames(effectiveGames)
  const levelStartGames = getCompletedGamesRequiredForRank(rankLevel)
  const gamesIntoRank = Math.max(0, effectiveGames - levelStartGames)

  if (rankLevel >= RANK_MAX_LEVEL) {
    // Максимално ниво: прогресът е 100%, игрите и победите продължават да се натрупват.
    return {
      rankLevel,
      completedGamesCount: safeCount,
      currentRankGames: safeCount - gamesIntoRank,
      nextRankGames: safeCount,
      gamesUntilNextRank: 0,
      progressRatio: 1,
    }
  }

  const nextLevelStartGames = getCompletedGamesRequiredForRank(rankLevel + 1)
  const rankSpan = Math.max(1, nextLevelStartGames - levelStartGames)
  const gamesUntilNextRank = Math.max(1, nextLevelStartGames - effectiveGames)

  return {
    rankLevel,
    completedGamesCount: safeCount,
    currentRankGames: safeCount - gamesIntoRank,
    nextRankGames: safeCount + gamesUntilNextRank,
    gamesUntilNextRank,
    progressRatio: Math.min(1, gamesIntoRank / rankSpan),
  }
}

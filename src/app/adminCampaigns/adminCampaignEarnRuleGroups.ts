// Кампании (админ) — индивидуалните правила като редове „вход + игри“.
// САМО визуално групиране: в базата остават отделни правила (игра, вход).
// Редове с еднакъв вход, единици и „Само при победа“ се показват като един ред
// с отметнати игри; при запис всеки ред се разгръща обратно в правила.

import {
  ADMIN_CAMPAIGN_GAME_KINDS,
  type AdminCampaignDefaultRule,
  type AdminCampaignEarnRule,
  type AdminCampaignEarnRuleGroup,
  type AdminCampaignGameKind,
  type AdminCampaignReferenceData,
} from './adminCampaignTypes'

/** Общото правило на нова кампания: Белот, Човече и Свара, 1 единица, само при победа. „Домино“ се избира изрично (не е включено по подразбиране, докато е в затворен тест — Етап 10); огледало на сървъра. */
export const NEW_CAMPAIGN_DEFAULT_RULE: AdminCampaignDefaultRule = {
  enabled: true, belot: true, ludo: true, svara: true, domino: false, unitsPerWin: 1, creditMode: 'winner_only',
}

/** Нова кампания: единици от частни маси — да; от случайни — не. */
export const NEW_CAMPAIGN_TABLE_KINDS = { private: true, random: false } as const

const noGames = (): Record<AdminCampaignGameKind, boolean> => ({ belot: false, ludo: false, svara: false, domino: false })

export function groupEarnRules(rules: readonly AdminCampaignEarnRule[]): AdminCampaignEarnRuleGroup[] {
  const groups = new Map<string, AdminCampaignEarnRuleGroup>()
  for (const rule of rules) {
    const key = `${rule.stakeAmount}|${rule.unitsPerWin}|${rule.creditMode}`
    let group = groups.get(key)
    if (!group) {
      group = { stakeAmount: rule.stakeAmount, games: noGames(), unitsPerWin: rule.unitsPerWin, creditMode: rule.creditMode }
      groups.set(key, group)
    }
    group.games[rule.gameKind] = true
  }
  return [...groups.values()].sort((a, b) => a.stakeAmount - b.stakeAmount || b.unitsPerWin - a.unitsPerWin)
}

/** Разгръщане за записа; ред без избрана игра не дава правило. */
export function expandEarnRuleGroups(groups: readonly AdminCampaignEarnRuleGroup[]): AdminCampaignEarnRule[] {
  return groups.flatMap((group) => ADMIN_CAMPAIGN_GAME_KINDS
    .filter((gameKind) => group.games[gameKind])
    .map((gameKind) => ({ gameKind, stakeAmount: group.stakeAmount, unitsPerWin: group.unitsPerWin, creditMode: group.creditMode })))
}

/** Комбинациите (игра, вход), повторени в повече от един ред — „Игра · вход“. */
export function findDuplicateEarnRuleKeys(groups: readonly AdminCampaignEarnRuleGroup[]): string[] {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const rule of expandEarnRuleGroups(groups)) {
    const key = `${rule.gameKind}:${rule.stakeAmount}`
    if (seen.has(key)) duplicates.add(key)
    seen.add(key)
  }
  return [...duplicates]
}

/** Всички входове от каталога (обединение за трите игри), възходящо. */
export function allCatalogStakes(referenceData: AdminCampaignReferenceData): number[] {
  const { belot, ludo, svara, domino } = referenceData.allowedStakes
  return [...new Set([...belot, ...ludo, ...(svara ?? []), ...(domino ?? [])])].sort((a, b) => a - b)
}

export function isStakeSupported(referenceData: AdminCampaignReferenceData, gameKind: AdminCampaignGameKind, stakeAmount: number): boolean {
  return (referenceData.allowedStakes[gameKind] ?? []).includes(stakeAmount)
}

/** Нов ред: всички поддържани за входа игри, 1 единица, само при победа. */
export function newEarnRuleGroup(referenceData: AdminCampaignReferenceData, stakeAmount: number): AdminCampaignEarnRuleGroup {
  const games = noGames()
  for (const gameKind of ADMIN_CAMPAIGN_GAME_KINDS) games[gameKind] = isStakeSupported(referenceData, gameKind, stakeAmount)
  return { stakeAmount, games, unitsPerWin: 1, creditMode: 'winner_only' }
}

/** Първият вход без ред (иначе първият вход изобщо). */
export function nextFreeStake(referenceData: AdminCampaignReferenceData, groups: readonly AdminCampaignEarnRuleGroup[]): number | null {
  const stakes = allCatalogStakes(referenceData)
  const used = new Set(groups.map((group) => group.stakeAmount))
  return stakes.find((stake) => !used.has(stake)) ?? stakes[0] ?? null
}

/**
 * „Добави всички входове“: по един нов ред за всеки вход от каталога, който
 * още няма ред. Съществуващите редове НЕ се пипат (без дублиране/презаписване).
 */
export function addAllCatalogStakes(referenceData: AdminCampaignReferenceData, groups: readonly AdminCampaignEarnRuleGroup[]): AdminCampaignEarnRuleGroup[] {
  const used = new Set(groups.map((group) => group.stakeAmount))
  const added = allCatalogStakes(referenceData).filter((stake) => !used.has(stake)).map((stake) => newEarnRuleGroup(referenceData, stake))
  return [...groups, ...added]
}

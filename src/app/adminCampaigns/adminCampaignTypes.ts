export type AdminCampaignStatus = 'draft' | 'scheduled' | 'active' | 'finished' | 'stopped'
export type AdminCampaignGameKind = 'belot' | 'ludo' | 'svara' | 'domino'

export const ADMIN_CAMPAIGN_GAME_KINDS: readonly AdminCampaignGameKind[] = ['belot', 'ludo', 'svara', 'domino']

/** Видимите имена на игрите в админ панела. */
export const ADMIN_CAMPAIGN_GAME_LABELS: Record<AdminCampaignGameKind, string> = {
  belot: 'Белот',
  ludo: 'Не се сърди човече',
  svara: 'Свара',
  domino: 'Домино',
}
export type AdminCampaignRewardType = 'yellow_coins' | 'vip_days' | 'gift_item'
export type AdminCampaignThemeAssetKind = 'unit_icon' | 'table_bg_desktop' | 'table_bg_mobile' | 'card_back'

// ─── Фаза 11 — "Приключили кампании" архив ───

export type AdminCampaignArchiveListRow = {
  campaignId: string
  name: string
  status: 'finished' | 'stopped'
  startsAt: string
  endsAt: string
  unitNameSingular: string
  unitNamePlural: string
  archivedAt: string | null
  totalUnits: number | null
  participantsCount: number | null
}

export type AdminCampaignArchivalReadiness = {
  pendingBelotWin: number
  pendingBelotLegacy: number
  pendingLudoWin: number
  pendingSvaraWin: number
  /** Етап 9Б: недоставени събития „мачът е приключил“ на Домино в периода (по-стар сървър без полето → 0). */
  pendingDominoWin?: number
  pendingPurchaseCoin: number
  pendingPurchaseBundle: number
  pendingPurchaseVip: number
  pendingGiftRewardGaps: number
}

export type AdminCampaignArchiveSummary = {
  campaignId: string
  endedReason: 'expired' | 'stopped'
  participantsCount: number
  totalUnits: number
  unitsFromBelot: number
  unitsFromLudo: number
  unitsFromSvara: number
  /** Етап 9Б: единици от „Домино“ (по-стар сървър без полето → 0). */
  unitsFromDomino?: number
  unitsFromPurchases: number
  unitsFromAdminAdjustments: number
  rewardsGrantedCount: number
  unitIconUrlAtArchive: string | null
  archivedAt: string
}

export type AdminCampaignArchiveTop10Entry = {
  rank: number
  profileId: string | null
  displayNameAtArchive: string
  rankTitleAtArchive: string | null
  unitsTotal: number
}

export type AdminCampaignArchiveDetail = {
  campaignId: string
  name: string
  startsAt: string
  endsAt: string
  unitNameSingular: string
  unitNamePlural: string
  summary: AdminCampaignArchiveSummary
  top10: AdminCampaignArchiveTop10Entry[]
}

export type AdminCampaignArchiveDetailResponse =
  | { ok: true; archived: true; detail: AdminCampaignArchiveDetail }
  | { ok: true; archived: false; readiness: AdminCampaignArchivalReadiness; ready: boolean }
  | { ok: false; message?: string; reason?: string }

export type AdminCampaignEarnRuleCreditMode = 'winner_only' | 'all_participants'

export type AdminCampaignEarnRule = {
  gameKind: AdminCampaignGameKind
  stakeAmount: number
  unitsPerWin: number
  creditMode: AdminCampaignEarnRuleCreditMode
}

/**
 * Общото правило (резервно): важи за всеки платен вход на избраните игри, за
 * който няма индивидуално правило — включително входове, добавени по-късно.
 */
export type AdminCampaignDefaultRule = {
  enabled: boolean
  belot: boolean
  ludo: boolean
  svara: boolean
  /** Етап 9Б: „Домино“ (по-стар сървър без полето → изключено). */
  domino?: boolean
  unitsPerWin: number
  creditMode: AdminCampaignEarnRuleCreditMode
}

/**
 * „Начисляване на кампанийни единици от:“ — САМО начисляването на единици;
 * достъпът до масите и игрите не се променя. null — досегашна кампания без
 * филтър (единици от всички маси).
 */
export type AdminCampaignTableKinds = { private: boolean; random: boolean } | null

/**
 * Индивидуален ред в админ панела: един вход + няколко игри. Само визуално
 * групиране — записва се като отделни правила (игра, вход) в базата.
 */
export type AdminCampaignEarnRuleGroup = {
  stakeAmount: number
  games: Record<AdminCampaignGameKind, boolean>
  unitsPerWin: number
  creditMode: AdminCampaignEarnRuleCreditMode
}

export type AdminCampaignPackageEarnRule = {
  packageKey: string
  unitsPerPurchase: number
}

export type AdminCampaignTierReward =
  | { rewardType: 'yellow_coins'; amount: number }
  | { rewardType: 'vip_days'; days: number }
  | { rewardType: 'gift_item'; giftItemId: string }

export type AdminCampaignRewardTier = {
  tierId: string | null
  thresholdUnits: number
  rewards: AdminCampaignTierReward[]
}

export type AdminCampaignRow = {
  campaignId: string
  name: string
  status: AdminCampaignStatus
  startsAt: string
  endsAt: string
  unitNameSingular: string
  unitNamePlural: string
  unitIconUrl: string | null
  tableBgDesktopUrl: string | null
  tableBgMobileUrl: string | null
  cardBackUrl: string | null
  giftSenderProfileId: string | null
  archivedAt: string | null
  deletedAt: string | null
  createdAt: string
  updatedAt: string
  earnRules: AdminCampaignEarnRule[]
  packageEarnRules: AdminCampaignPackageEarnRule[]
  rewardTiers: AdminCampaignRewardTier[]
  defaultRule: AdminCampaignDefaultRule
  tableKinds: AdminCampaignTableKinds
}

export type AdminCampaignMarketingProfile = {
  profileId: string
  displayName: string
}

export type AdminCampaignPurchasePackage = {
  packageKey: string
  title: string
  kind: 'coins' | 'bundle' | 'vip'
  yellowCoinsAmount: number
  vipDays: number | null
  status: 'active' | 'inactive'
}

export type AdminCampaignGiftItem = {
  giftItemId: string
  name: string
  imageUrl: string
  price: number
  isActive: boolean
}

export type AdminCampaignReferenceData = {
  allowedStakes: {
    belot: number[]
    ludo: number[]
    svara: number[]
    /** Етап 9Б: „Домино“ — целият общ каталог (по-стар сървър без полето → празно). */
    domino?: number[]
  }
  purchasePackages: AdminCampaignPurchasePackage[]
  giftItems: AdminCampaignGiftItem[]
  marketingProfiles: AdminCampaignMarketingProfile[]
}

export type AdminCampaignEditorDraft = {
  campaignId: string | null
  name: string
  startsAt: string
  endsAt: string
  unitNameSingular: string
  unitNamePlural: string
  giftSenderProfileId: string | null
  /** Индивидуалните правила, групирани за показване (виж adminCampaignEarnRuleGroups.ts). */
  earnRuleGroups: AdminCampaignEarnRuleGroup[]
  packageEarnRules: AdminCampaignPackageEarnRule[]
  rewardTiers: AdminCampaignRewardTier[]
  defaultRule: AdminCampaignDefaultRule
  tableKinds: AdminCampaignTableKinds
}

export type AdminCampaignSnapshotResponse = {
  ok: true
  campaigns: AdminCampaignRow[]
  referenceData: AdminCampaignReferenceData
  campaign?: AdminCampaignRow | null
}

export type AdminCampaignMutationInput = AdminCampaignEditorDraft

// Текущо (не замразено) класиране на активна кампания — "Топ 10" бутон,
// без да се чака архивиране. Mirror на AdminCampaignArchiveTop10Entry, но
// без rank-at-archive/displayName-at-archive snapshot полета (тук е live).
export type AdminCampaignLiveTop10Entry = {
  rank: number
  profileId: string
  displayName: string
  unitsTotal: number
}

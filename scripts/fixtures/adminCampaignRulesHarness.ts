// Изолиран browser fixture за правилата на кампаниите в админ панела
// (общо правило, „Начисляване на кампанийни единици от:“, индивидуални
// редове „вход + игри“). Реалният production render/handlers код, synthetic
// state; onDraftChange пререндерира като истинския контролер.
import {
  renderAdminCampaignsPanel,
  attachAdminCampaignsHandlers,
  type AdminCampaignsPanelState,
} from '/src/app/adminCampaigns/renderAdminCampaignsPanel.ts'
import { expandEarnRuleGroups, groupEarnRules, NEW_CAMPAIGN_DEFAULT_RULE, NEW_CAMPAIGN_TABLE_KINDS } from '/src/app/adminCampaigns/adminCampaignEarnRuleGroups.ts'
import type { AdminCampaignEarnRule, AdminCampaignEditorDraft, AdminCampaignReferenceData, AdminCampaignRow } from '/src/app/adminCampaigns/adminCampaignTypes.ts'

const root = document.createElement('div')
document.body.appendChild(root)

const saved: AdminCampaignEditorDraft[] = []
let state: AdminCampaignsPanelState

const referenceData: AdminCampaignReferenceData = {
  // 5050 — общ вход, който „Свара“ не поддържа.
  allowedStakes: { belot: [100, 500, 5050], ludo: [100, 500, 5050], svara: [100, 500] },
  purchasePackages: [],
  giftItems: [],
  marketingProfiles: [],
}

function row(status: AdminCampaignRow['status'], earnRules: AdminCampaignEarnRule[], extra: Partial<AdminCampaignRow> = {}): AdminCampaignRow {
  return {
    campaignId: 'camp-1', name: 'Кампания', status, startsAt: '2026-12-01T10:00:00.000Z', endsAt: '2026-12-20T10:00:00.000Z',
    unitNameSingular: 'тиква', unitNamePlural: 'тикви', unitIconUrl: null, tableBgDesktopUrl: null, tableBgMobileUrl: null, cardBackUrl: null,
    giftSenderProfileId: null, archivedAt: null, deletedAt: null, createdAt: '', updatedAt: '',
    earnRules, packageEarnRules: [], rewardTiers: [],
    defaultRule: { ...NEW_CAMPAIGN_DEFAULT_RULE }, tableKinds: { ...NEW_CAMPAIGN_TABLE_KINDS },
    ...extra,
  }
}

/** Както createLobbyFlowController: нова кампания / редакция на запис. */
function draftFor(source: AdminCampaignRow | null): AdminCampaignEditorDraft {
  if (source === null) {
    return {
      campaignId: null, name: 'Нова', startsAt: '2026-12-01T10:00:00.000Z', endsAt: '2026-12-20T10:00:00.000Z',
      unitNameSingular: 'тиква', unitNamePlural: 'тикви', giftSenderProfileId: null,
      earnRuleGroups: [], packageEarnRules: [], rewardTiers: [],
      defaultRule: { ...NEW_CAMPAIGN_DEFAULT_RULE }, tableKinds: { ...NEW_CAMPAIGN_TABLE_KINDS },
    }
  }
  return {
    campaignId: source.campaignId, name: source.name, startsAt: source.startsAt, endsAt: source.endsAt,
    unitNameSingular: source.unitNameSingular, unitNamePlural: source.unitNamePlural, giftSenderProfileId: source.giftSenderProfileId,
    earnRuleGroups: groupEarnRules(source.earnRules), packageEarnRules: source.packageEarnRules, rewardTiers: source.rewardTiers,
    defaultRule: { ...source.defaultRule }, tableKinds: source.tableKinds === null ? null : { ...source.tableKinds },
  }
}

function paint(): void {
  root.innerHTML = renderAdminCampaignsPanel(state, false)
  attachAdminCampaignsHandlers(root, state, {
    onBack: () => {}, onCreate: () => {}, onEdit: () => {}, onFilter: () => {},
    onDraftChange: (draft) => { state = { ...state, adminCampaignEditorDraft: draft }; paint() },
    onSave: (draft) => { saved.push(draft) },
    onAction: () => {}, onMarketingSenderSave: () => {}, onThemeAssetUpload: () => {}, onThemeAssetRemove: () => {},
    onViewArchive: () => {}, onViewLiveTop10: () => {},
  })
}

function mount(input: { status: AdminCampaignRow['status'] | null; earnRules?: AdminCampaignEarnRule[]; extra?: Partial<AdminCampaignRow> }): void {
  const source = input.status === null ? null : row(input.status, input.earnRules ?? [], input.extra)
  saved.length = 0
  state = {
    adminCampaigns: source === null ? [] : [source],
    adminCampaignsReferenceData: referenceData,
    adminCampaignsLoading: false,
    adminCampaignsErrorText: null,
    adminCampaignsSuccessText: null,
    adminCampaignsFilter: 'all',
    adminCampaignEditorDraft: draftFor(source),
    adminCampaignLiveTop10: null,
  }
  paint()
}

function submit(): void {
  const form = root.querySelector('[data-admin-campaign-form="1"]') as HTMLFormElement | null
  form?.requestSubmit()
}

;(window as any).__adminCampaignRulesHarness = {
  mount,
  submit,
  draft: () => state.adminCampaignEditorDraft,
  saved: () => saved,
  expandLastSaved: () => (saved.length === 0 ? null : expandEarnRuleGroups(saved[saved.length - 1]!.earnRuleGroups)),
}

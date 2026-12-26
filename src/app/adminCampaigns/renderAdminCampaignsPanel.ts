import {
  ADMIN_CAMPAIGN_GAME_KINDS,
  ADMIN_CAMPAIGN_GAME_LABELS,
  type AdminCampaignEarnRuleGroup,
  type AdminCampaignGameKind,
} from './adminCampaignTypes'
import {
  addAllCatalogStakes,
  allCatalogStakes,
  findDuplicateEarnRuleKeys,
  isStakeSupported,
  NEW_CAMPAIGN_TABLE_KINDS,
  newEarnRuleGroup,
  nextFreeStake,
} from './adminCampaignEarnRuleGroups'
import type {
  AdminCampaignEditorDraft,
  AdminCampaignLiveTop10Entry,
  AdminCampaignReferenceData,
  AdminCampaignRewardType,
  AdminCampaignRow,
  AdminCampaignStatus,
  AdminCampaignThemeAssetKind,
  AdminCampaignTierReward,
} from './adminCampaignTypes'
import { sofiaLocalInputToUtcIso, utcIsoToSofiaLocalInput, formatSofiaDisplayDateTime } from './campaignSofiaDateTime'
import { renderThemeAssetWidget as renderSharedThemeAssetWidget } from './renderThemeAssetWidget'

export type AdminCampaignFilter = AdminCampaignStatus | 'all' | 'deleted'
export type AdminCampaignAction = 'schedule' | 'activate' | 'stop' | 'clone' | 'delete'

export type AdminCampaignsPanelState = {
  adminCampaigns: AdminCampaignRow[]
  adminCampaignsReferenceData: AdminCampaignReferenceData | null
  adminCampaignsLoading: boolean
  adminCampaignsErrorText: string | null
  adminCampaignsSuccessText: string | null
  adminCampaignsFilter: AdminCampaignFilter
  adminCampaignEditorDraft: AdminCampaignEditorDraft | null
  /** "Топ 10" бутон — живо класиране (активна) или архивно (isArchive); само последният заявен campaignId/резултат се пази. */
  adminCampaignLiveTop10: { campaignId: string; isArchive: boolean; entries: AdminCampaignLiveTop10Entry[] } | null
}

export type AdminCampaignsPanelHandlers = {
  onBack: () => void
  onCreate: () => void
  onEdit: (campaignId: string) => void
  onFilter: (filter: AdminCampaignFilter) => void
  onDraftChange: (draft: AdminCampaignEditorDraft) => void
  onSave: (draft: AdminCampaignEditorDraft) => void
  onAction: (campaignId: string, action: AdminCampaignAction) => void
  onMarketingSenderSave: (campaignId: string, giftSenderProfileId: string | null) => void
  onThemeAssetUpload: (campaignId: string, kind: AdminCampaignThemeAssetKind, imageDataUrl: string) => void
  onThemeAssetRemove: (campaignId: string, kind: AdminCampaignThemeAssetKind) => void
  onViewArchive: () => void
  onViewLiveTop10: (campaignId: string) => void
}

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const CONTROL_STYLE = 'height:36px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 8px;font-size:12px;font-weight:800;'
const CHECK_LABEL_STYLE = 'display:flex;align-items:center;gap:6px;color:rgba(255,255,255,0.78);font-size:12px;font-weight:800;'
const SECTION_BOX_STYLE = 'display:flex;flex-direction:column;gap:8px;border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:10px 12px;background:rgba(255,255,255,0.03);'
const NOTE_STYLE = 'color:rgba(255,255,255,0.48);font-size:11px;font-weight:700;line-height:1.5;'

function formatNumber(value: number): string {
  return value.toLocaleString('bg-BG')
}

// Europe/Sofia местно време — explicit, НЕ browser/OS timezone на
// оператора (виж campaignSofiaDateTime.ts doc коментара за пълния
// production defect, който тая функция поправя).
function datetimeLocalValue(value: string): string {
  return utcIsoToSofiaLocalInput(value)
}

function statusLabel(status: AdminCampaignStatus): string {
  switch (status) {
    case 'draft': return 'Чернова'
    case 'scheduled': return 'Планирана'
    case 'active': return 'Активна'
    case 'finished': return 'Приключила'
    case 'stopped': return 'Спряна'
  }
}

function rewardLabel(reward: AdminCampaignTierReward, referenceData: AdminCampaignReferenceData): string {
  if (reward.rewardType === 'yellow_coins') return `${formatNumber(reward.amount)} жълтици`
  if (reward.rewardType === 'vip_days') return `${formatNumber(reward.days)} VIP дни`
  const item = referenceData.giftItems.find((gift) => gift.giftItemId === reward.giftItemId)
  return item ? `Подарък: ${item.name}` : `Подарък: ${reward.giftItemId}`
}

function renderStatusBadge(row: AdminCampaignRow): string {
  const color =
    row.deletedAt !== null ? '#94a3b8' :
    row.status === 'active' ? '#34d399' :
    row.status === 'scheduled' ? '#fbbf24' :
    row.status === 'draft' ? '#93c5fd' :
    '#c4b5fd'
  const label = row.deletedAt !== null ? 'Изтрита' : statusLabel(row.status)
  return `<span style="display:inline-flex;align-items:center;height:24px;padding:0 8px;border-radius:6px;border:1px solid ${color}55;color:${color};font-size:11px;font-weight:900;">${label}</span>`
}

function renderPackageOption(pack: AdminCampaignReferenceData['purchasePackages'][number]): string {
  const kindLabel = pack.kind === 'bundle' ? 'Bundle' : pack.kind === 'vip' ? 'VIP' : 'Coins'
  const amountLabel = pack.kind === 'vip' ? `${formatNumber(pack.vipDays ?? 0)} дни` : formatNumber(pack.yellowCoinsAmount)
  const label = `${kindLabel} · ${pack.title} · ${amountLabel}`
  return `<option value="${esc(pack.packageKey)}">${esc(label)} (${esc(pack.packageKey)})</option>`
}

function renderMarketingOptions(referenceData: AdminCampaignReferenceData, selectedId: string | null): string {
  return [
    `<option value="">Без подател</option>`,
    ...referenceData.marketingProfiles.map((profile) =>
      `<option value="${esc(profile.profileId)}" ${profile.profileId === selectedId ? 'selected' : ''}>${esc(profile.displayName)}</option>`,
    ),
  ].join('')
}

function renderGiftOptions(referenceData: AdminCampaignReferenceData, selectedId: string): string {
  return referenceData.giftItems
    .filter((item) => item.isActive || item.giftItemId === selectedId)
    .map((item) => `<option value="${esc(item.giftItemId)}" ${item.giftItemId === selectedId ? 'selected' : ''}>${esc(item.name)} · ${formatNumber(item.price)}</option>`)
    .join('')
}

function renderRewardEditor(
  reward: AdminCampaignTierReward,
  tierIndex: number,
  rewardIndex: number,
  referenceData: AdminCampaignReferenceData,
  disabled: boolean,
): string {
  const rewardType = reward.rewardType
  const valueControl =
    rewardType === 'yellow_coins'
      ? `<input data-admin-campaign-reward-value="1" type="number" min="1" value="${reward.amount}" ${disabled ? 'disabled' : ''} style="width:120px;height:34px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 8px;font-size:12px;font-weight:800;">`
      : rewardType === 'vip_days'
        ? `<input data-admin-campaign-reward-value="1" type="number" min="1" value="${reward.days}" ${disabled ? 'disabled' : ''} style="width:120px;height:34px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 8px;font-size:12px;font-weight:800;">`
        : `<select data-admin-campaign-reward-value="1" ${disabled ? 'disabled' : ''} style="min-width:210px;height:34px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 8px;font-size:12px;font-weight:800;">${renderGiftOptions(referenceData, reward.giftItemId)}</select>`

  return `
    <div data-admin-campaign-reward-row="1" data-tier-index="${tierIndex}" data-reward-index="${rewardIndex}" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
      <select data-admin-campaign-reward-type="1" ${disabled ? 'disabled' : ''} style="height:34px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 8px;font-size:12px;font-weight:800;">
        <option value="yellow_coins" ${rewardType === 'yellow_coins' ? 'selected' : ''}>Жълтици</option>
        <option value="vip_days" ${rewardType === 'vip_days' ? 'selected' : ''}>VIP дни</option>
        <option value="gift_item" ${rewardType === 'gift_item' ? 'selected' : ''}>Подарък</option>
      </select>
      ${valueControl}
      ${disabled ? '' : `<button type="button" data-admin-campaign-remove-reward="${tierIndex}:${rewardIndex}" style="height:34px;border:1px solid rgba(248,113,113,0.35);border-radius:6px;background:rgba(127,29,29,0.32);color:#fecaca;font-size:11px;font-weight:900;cursor:pointer;">Премахни</button>`}
    </div>
  `
}

const THEME_ASSET_ACCEPT: Record<AdminCampaignThemeAssetKind, string> = {
  unit_icon: 'image/png,image/jpeg,image/webp,image/gif',
  table_bg_desktop: 'image/png,image/jpeg,image/webp',
  table_bg_mobile: 'image/png,image/jpeg,image/webp',
  card_back: 'image/png,image/jpeg,image/webp',
}

function renderThemeAssetWidget(kind: AdminCampaignThemeAssetKind, label: string, url: string | null): string {
  return renderSharedThemeAssetWidget({ dataPrefix: 'admin-campaign-theme', kind, label, url, accept: THEME_ASSET_ACCEPT[kind] })
}

function renderThemeAssetsSection(campaignId: string, row: AdminCampaignRow): string {
  return `
    <section data-admin-campaign-theme-section="1" data-campaign-id="${esc(campaignId)}" style="border:1px solid rgba(255,255,255,0.12);border-radius:8px;background:rgba(0,0,0,0.34);padding:14px;display:flex;flex-direction:column;gap:12px;">
      <div style="font-size:14px;font-weight:950;color:#fff;">Тематична визия</div>
      <div style="color:rgba(255,255,255,0.45);font-size:11px;font-weight:700;line-height:1.5;">
        Автоматично се прилага върху масата на Белот докато кампанията е активна и изчезва автоматично при край/спиране. Редактируема е независимо от статуса на кампанията. Всеки от 4-те ресурса е по избор — липсващ ресурс пада обратно на стандартната визия.
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:16px;">
        ${renderThemeAssetWidget('unit_icon', 'Иконка (поддържа GIF)', row.unitIconUrl)}
        ${renderThemeAssetWidget('table_bg_desktop', 'Маса — Desktop', row.tableBgDesktopUrl)}
        ${renderThemeAssetWidget('table_bg_mobile', 'Маса — Mobile', row.tableBgMobileUrl)}
        ${renderThemeAssetWidget('card_back', 'Гръб на картите', row.cardBackUrl)}
      </div>
    </section>
  `
}

function renderEditor(
  draft: AdminCampaignEditorDraft,
  referenceData: AdminCampaignReferenceData,
  isLocked: boolean,
  themeRow: AdminCampaignRow | null,
): string {
  const selectedCampaignId = draft.campaignId ?? ''
  // Активна кампания вече е частично редактируема (isLocked=false за нея,
  // виж editorLocked по-долу) — но начална дата и наградни прагове остават
  // заключени и за active, не само за finished/stopped (campaignAdminStore.ts
  // doc коментара на saveCampaignConfiguration за пълния "защо": startsAt
  // вече е отминал момент, а tier/tier_rewards delete+reinsert би хвърлил
  // FOREIGN KEY constraint failed, ако праг вече е claim-нат от играч).
  const tiersAndStartLocked = isLocked || themeRow?.status === 'active'

  const isActiveCampaign = themeRow?.status === 'active'
  // „Само при победа“ (общо и индивидуални правила) и видовете маси са
  // заключени след активиране (сървърът ги пази — виж campaignAdminStore.ts).
  const creditModeLocked = tiersAndStartLocked
  const tableKindsLocked = isLocked || isActiveCampaign
  const catalogStakes = allCatalogStakes(referenceData)

  const earnRows = draft.earnRuleGroups.map((group, index) => {
    const stakeOptions = [...new Set([...catalogStakes, group.stakeAmount])].sort((a, b) => a - b)
    const isWinnerOnly = group.creditMode !== 'all_participants'
    const hasGame = ADMIN_CAMPAIGN_GAME_KINDS.some((gameKind) => group.games[gameKind])
    const gameBoxes = ADMIN_CAMPAIGN_GAME_KINDS.map((gameKind) => {
      const supported = isStakeSupported(referenceData, gameKind, group.stakeAmount)
      const checked = group.games[gameKind]
      // Неподдържан вход — отметката е изключена (освен вече записано правило, за да може да се махне).
      const disabled = isLocked || (!supported && !checked)
      const title = supported ? '' : `${ADMIN_CAMPAIGN_GAME_LABELS[gameKind]} не поддържа този вход.`
      return `<label style="${CHECK_LABEL_STYLE}${disabled && !isLocked ? 'opacity:0.45;' : ''}" title="${esc(title)}"><input data-admin-campaign-earn-game="${gameKind}" type="checkbox" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}>${ADMIN_CAMPAIGN_GAME_LABELS[gameKind]}</label>`
    }).join('')
    // Активна кампания: сървърът пази режима на записаните правила, а новите
    // комбинации записва „Само при победа“ — показва се, ако редът казва друго.
    const serverMode = (gameKind: AdminCampaignGameKind) => themeRow?.earnRules.find((rule) => rule.gameKind === gameKind && rule.stakeAmount === group.stakeAmount)?.creditMode ?? 'winner_only'
    const modeMismatch = isActiveCampaign ? ADMIN_CAMPAIGN_GAME_KINDS.filter((gameKind) => group.games[gameKind] && serverMode(gameKind) !== group.creditMode) : []
    const hints = [
      ...modeMismatch.map((gameKind) => `${ADMIN_CAMPAIGN_GAME_LABELS[gameKind]}: ще се запише ${serverMode(gameKind) === 'winner_only' ? '„Само при победа“' : 'за всички участници'} (режимът е заключен след активиране).`),
      hasGame ? '' : 'Без избрана игра — редът няма да бъде записан.',
      hasGame && group.unitsPerWin === 0 ? '0 единици: избраните игри за този вход не носят единици (общото правило не се прилага).' : '',
    ].filter(Boolean)
    return `
      <div data-admin-campaign-earn-group="1" data-index="${index}" style="display:flex;flex-direction:column;gap:5px;border:1px solid rgba(255,255,255,0.1);border-radius:8px;padding:8px;background:rgba(255,255,255,0.03);">
        <div style="display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;">
          <select data-admin-campaign-earn-stake="1" ${isLocked ? 'disabled' : ''} style="${CONTROL_STYLE}flex:0 0 130px;">${stakeOptions.map((stake) => `<option value="${stake}" ${stake === group.stakeAmount ? 'selected' : ''}>${formatNumber(stake)}${catalogStakes.includes(stake) ? '' : ' (извън каталога)'}</option>`).join('')}</select>
          <div style="display:flex;flex-wrap:wrap;gap:12px;flex:1 1 240px;">${gameBoxes}</div>
          <input data-admin-campaign-earn-units="1" type="number" min="0" value="${group.unitsPerWin}" ${isLocked ? 'disabled' : ''} title="Единици (0 — изключване)" style="${CONTROL_STYLE}flex:0 0 90px;width:90px;box-sizing:border-box;">
          <label style="${CHECK_LABEL_STYLE}" title="${creditModeLocked ? 'Заключено след активиране на кампанията.' : ''}">
            <input data-admin-campaign-earn-winner-only="1" type="checkbox" ${isWinnerOnly ? 'checked' : ''} ${creditModeLocked ? 'disabled' : ''}>
            Само при победа
          </label>
          ${isLocked ? '' : `<button type="button" data-admin-campaign-remove-earn="${index}" style="height:36px;border:1px solid rgba(248,113,113,0.35);border-radius:6px;background:rgba(127,29,29,0.32);color:#fecaca;font-size:11px;font-weight:900;cursor:pointer;">Премахни</button>`}
        </div>
        ${hints.map((hint) => `<div style="color:#fcd34d;font-size:11px;font-weight:800;">${esc(hint)}</div>`).join('')}
      </div>
    `
  }).join('')

  const duplicateKeys = findDuplicateEarnRuleKeys(draft.earnRuleGroups)
  const duplicatesHtml = duplicateKeys.length === 0 ? '' : `<div data-admin-campaign-earn-duplicates="1" style="border:1px solid rgba(248,113,113,0.35);border-radius:6px;background:rgba(127,29,29,0.3);color:#fecaca;padding:8px 10px;font-size:12px;font-weight:850;">Повторена комбинация игра + вход: ${duplicateKeys.map((key) => {
    const [gameKind, stake] = key.split(':')
    return `${esc(ADMIN_CAMPAIGN_GAME_LABELS[gameKind as AdminCampaignGameKind])} · ${formatNumber(Number(stake))}`
  }).join(', ')}. Всяка комбинация може да е само в един ред.</div>`

  const defaultRule = draft.defaultRule
  const defaultRuleSection = `
    <section data-admin-campaign-default-rule="1" style="${SECTION_BOX_STYLE}">
      <div style="font-size:13px;font-weight:950;color:#fff;">Общо правило</div>
      <div style="${NOTE_STYLE}">Важи за всички платени входове на избраните игри (включително входове, добавени по-късно), за които няма индивидуално правило.</div>
      <div style="display:flex;flex-wrap:wrap;gap:14px;align-items:center;">
        <label style="${CHECK_LABEL_STYLE}"><input data-admin-campaign-default-enabled="1" type="checkbox" ${defaultRule.enabled ? 'checked' : ''} ${isLocked ? 'disabled' : ''}>Включено</label>
        ${ADMIN_CAMPAIGN_GAME_KINDS.map((gameKind) => `<label style="${CHECK_LABEL_STYLE}"><input data-admin-campaign-default-game="${gameKind}" type="checkbox" ${defaultRule[gameKind] ? 'checked' : ''} ${isLocked ? 'disabled' : ''}>${ADMIN_CAMPAIGN_GAME_LABELS[gameKind]}</label>`).join('')}
        <label style="${CHECK_LABEL_STYLE}">Единици<input data-admin-campaign-default-units="1" type="number" min="1" value="${defaultRule.unitsPerWin}" ${isLocked ? 'disabled' : ''} style="${CONTROL_STYLE}width:90px;"></label>
        <label style="${CHECK_LABEL_STYLE}" title="${creditModeLocked ? 'Заключено след активиране на кампанията.' : ''}"><input data-admin-campaign-default-winner-only="1" type="checkbox" ${defaultRule.creditMode !== 'all_participants' ? 'checked' : ''} ${creditModeLocked ? 'disabled' : ''}>Само при победа</label>
      </div>
    </section>
  `

  const tableKinds = draft.tableKinds
  const tableKindsSection = `
    <section data-admin-campaign-table-kinds="1" style="${SECTION_BOX_STYLE}">
      <div style="font-size:13px;font-weight:950;color:#fff;">Начисляване на кампанийни единици от:</div>
      ${tableKinds === null
        ? `<div style="color:rgba(255,255,255,0.72);font-size:12px;font-weight:800;">Досегашна кампания — единици от всички маси (без разграничаване по вид маса).</div>
           ${tableKindsLocked ? '' : `<div><button type="button" data-admin-campaign-set-table-kinds="1" style="height:32px;border:1px solid rgba(147,197,253,0.35);border-radius:6px;background:rgba(30,64,175,0.22);color:#bfdbfe;font-size:11px;font-weight:900;cursor:pointer;">Избери видове маси</button></div>`}`
        : `<div style="display:flex;flex-wrap:wrap;gap:16px;">
            <label style="${CHECK_LABEL_STYLE}"><input data-admin-campaign-table-private="1" type="checkbox" ${tableKinds.private ? 'checked' : ''} ${tableKindsLocked ? 'disabled' : ''}>Частни маси</label>
            <label style="${CHECK_LABEL_STYLE}"><input data-admin-campaign-table-random="1" type="checkbox" ${tableKinds.random ? 'checked' : ''} ${tableKindsLocked ? 'disabled' : ''}>Случайни маси</label>
          </div>`}
      <div style="${NOTE_STYLE}">Настройката управлява единствено начисляването на кампанийни единици. Частните и случайните маси остават достъпни и работят както досега — входове, изплащания, опит и прогрес не се променят.${isActiveCampaign ? ' Заключено след активиране на кампанията.' : ''}</div>
    </section>
  `

  const activeNotice = isActiveCampaign ? `
    <div data-admin-campaign-active-notice="1" style="border:1px solid rgba(251,191,36,0.32);border-radius:8px;background:rgba(120,53,15,0.28);color:#fde68a;padding:10px 12px;font-size:12px;font-weight:800;line-height:1.5;">
      Активна кампания: единиците, игрите, общото правило и индивидуалните правила могат да се променят — промяната важи за мачове, приключили след записа. Началото, наградните прагове, „Само при победа“ и видовете маси са заключени.
    </div>
  ` : ''

  const packageRows = draft.packageEarnRules.map((rule, index) => `
    <div data-admin-campaign-package-rule="1" style="display:grid;grid-template-columns:minmax(180px,1fr) minmax(120px,0.45fr) auto;gap:8px;align-items:center;">
      <select data-admin-campaign-package-key="1" ${isLocked ? 'disabled' : ''} style="height:36px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 8px;font-size:12px;font-weight:800;">
        ${referenceData.purchasePackages.map((pack) => renderPackageOption(pack).replace(`value="${esc(pack.packageKey)}"`, `value="${esc(pack.packageKey)}" ${pack.packageKey === rule.packageKey ? 'selected' : ''}`)).join('')}
      </select>
      <input data-admin-campaign-package-units="1" type="number" min="1" value="${rule.unitsPerPurchase}" ${isLocked ? 'disabled' : ''} style="height:36px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 8px;font-size:12px;font-weight:800;">
      ${isLocked ? '' : `<button type="button" data-admin-campaign-remove-package="${index}" style="height:36px;border:1px solid rgba(248,113,113,0.35);border-radius:6px;background:rgba(127,29,29,0.32);color:#fecaca;font-size:11px;font-weight:900;cursor:pointer;">Премахни</button>`}
    </div>
  `).join('')

  const tierRows = draft.rewardTiers.map((tier, tierIndex) => `
    <div data-admin-campaign-tier="1" style="border:1px solid rgba(255,255,255,0.12);border-radius:8px;padding:12px;background:rgba(255,255,255,0.035);display:flex;flex-direction:column;gap:10px;">
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;">
        <label style="display:flex;align-items:center;gap:8px;color:rgba(255,255,255,0.72);font-size:12px;font-weight:900;">Праг
          <input data-admin-campaign-tier-threshold="1" type="number" min="1" value="${tier.thresholdUnits}" ${tiersAndStartLocked ? 'disabled' : ''} style="width:130px;height:34px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 8px;font-size:12px;font-weight:800;">
        </label>
        <div style="display:flex;gap:8px;">
          ${tiersAndStartLocked ? '' : `<button type="button" data-admin-campaign-add-reward="${tierIndex}" style="height:34px;border:1px solid rgba(52,211,153,0.35);border-radius:6px;background:rgba(6,78,59,0.28);color:#bbf7d0;font-size:11px;font-weight:900;cursor:pointer;">+ Награда</button>`}
          ${tiersAndStartLocked ? '' : `<button type="button" data-admin-campaign-remove-tier="${tierIndex}" style="height:34px;border:1px solid rgba(248,113,113,0.35);border-radius:6px;background:rgba(127,29,29,0.32);color:#fecaca;font-size:11px;font-weight:900;cursor:pointer;">Премахни праг</button>`}
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;">${tier.rewards.map((reward, rewardIndex) => renderRewardEditor(reward, tierIndex, rewardIndex, referenceData, tiersAndStartLocked)).join('')}</div>
    </div>
  `).join('')

  return `
    <div style="display:flex;flex-direction:column;gap:14px;">
    <form data-admin-campaign-form="1" data-campaign-id="${esc(selectedCampaignId)}" style="border:1px solid rgba(255,255,255,0.12);border-radius:8px;background:rgba(0,0,0,0.34);padding:14px;display:flex;flex-direction:column;gap:14px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
        <div style="font-size:16px;font-weight:950;color:#fff;">${draft.campaignId ? 'Редакция на кампания' : 'Нова кампания'}</div>
        <div style="display:flex;gap:8px;">
          ${draft.campaignId && isLocked ? `<button type="button" data-admin-campaign-save-marketing="${esc(draft.campaignId)}" style="height:36px;border:1px solid rgba(147,197,253,0.35);border-radius:6px;background:rgba(30,64,175,0.28);color:#bfdbfe;font-size:12px;font-weight:900;cursor:pointer;">Запази подател</button>` : ''}
          ${isLocked ? '' : `<button type="submit" style="height:36px;border:1px solid rgba(52,211,153,0.45);border-radius:6px;background:rgba(6,78,59,0.36);color:#bbf7d0;font-size:12px;font-weight:950;cursor:pointer;">Запази</button>`}
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;">
        <label style="display:flex;flex-direction:column;gap:5px;font-size:11px;font-weight:900;color:rgba(255,255,255,0.56);">Име<input data-admin-campaign-name="1" value="${esc(draft.name)}" ${isLocked ? 'disabled' : ''} style="height:38px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 10px;font-size:13px;font-weight:800;"></label>
        <label style="display:flex;flex-direction:column;gap:5px;font-size:11px;font-weight:900;color:rgba(255,255,255,0.56);">Старт<input data-admin-campaign-starts="1" type="datetime-local" value="${datetimeLocalValue(draft.startsAt)}" ${tiersAndStartLocked ? 'disabled' : ''} style="height:38px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 10px;font-size:13px;font-weight:800;"></label>
        <label style="display:flex;flex-direction:column;gap:5px;font-size:11px;font-weight:900;color:rgba(255,255,255,0.56);">Край<input data-admin-campaign-ends="1" type="datetime-local" value="${datetimeLocalValue(draft.endsAt)}" ${isLocked ? 'disabled' : ''} style="height:38px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 10px;font-size:13px;font-weight:800;"></label>
        <label style="display:flex;flex-direction:column;gap:5px;font-size:11px;font-weight:900;color:rgba(255,255,255,0.56);">Единица<input data-admin-campaign-unit-singular="1" value="${esc(draft.unitNameSingular)}" ${isLocked ? 'disabled' : ''} style="height:38px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 10px;font-size:13px;font-weight:800;"></label>
        <label style="display:flex;flex-direction:column;gap:5px;font-size:11px;font-weight:900;color:rgba(255,255,255,0.56);">Единици<input data-admin-campaign-unit-plural="1" value="${esc(draft.unitNamePlural)}" ${isLocked ? 'disabled' : ''} style="height:38px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 10px;font-size:13px;font-weight:800;"></label>
        <label style="display:flex;flex-direction:column;gap:5px;font-size:11px;font-weight:900;color:rgba(255,255,255,0.56);">Marketing подател<select data-admin-campaign-sender="1" style="height:38px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:#050505;color:#fff;padding:0 10px;font-size:13px;font-weight:800;">${renderMarketingOptions(referenceData, draft.giftSenderProfileId)}</select></label>
      </div>
      ${activeNotice}
      ${tableKindsSection}
      ${defaultRuleSection}
      <section data-admin-campaign-individual-rules="1" style="display:flex;flex-direction:column;gap:8px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <div>
            <div style="font-size:13px;font-weight:950;color:#fff;">Индивидуални правила (по избор)</div>
            <div style="${NOTE_STYLE}">Заместват изцяло общото правило за избраните игри и вход (вкл. „Само при победа“). Не се сумират.</div>
          </div>
          ${isLocked ? '' : `<div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" data-admin-campaign-add-all-stakes="1" style="height:32px;border:1px solid rgba(147,197,253,0.35);border-radius:6px;background:rgba(30,64,175,0.22);color:#bfdbfe;font-size:11px;font-weight:900;cursor:pointer;">Добави всички входове</button>
            <button type="button" data-admin-campaign-add-earn="1" style="height:32px;border:1px solid rgba(52,211,153,0.35);border-radius:6px;background:rgba(6,78,59,0.28);color:#bbf7d0;font-size:11px;font-weight:900;cursor:pointer;">+ Правило</button>
          </div>`}
        </div>
        ${duplicatesHtml}
        <div style="display:flex;flex-direction:column;gap:8px;">${earnRows || '<div style="color:rgba(255,255,255,0.45);font-size:12px;font-weight:800;">Няма индивидуални правила — важи общото правило.</div>'}</div>
      </section>
      <section style="display:flex;flex-direction:column;gap:8px;">
        <div style="display:flex;align-items:center;justify-content:space-between;"><div style="font-size:13px;font-weight:950;color:#fff;">Правила за покупки</div>${isLocked ? '' : `<button type="button" data-admin-campaign-add-package="1" style="height:32px;border:1px solid rgba(52,211,153,0.35);border-radius:6px;background:rgba(6,78,59,0.28);color:#bbf7d0;font-size:11px;font-weight:900;cursor:pointer;">+ Пакет</button>`}</div>
        <div style="display:flex;flex-direction:column;gap:8px;">${packageRows || '<div style="color:rgba(255,255,255,0.45);font-size:12px;font-weight:800;">Няма правила за покупки.</div>'}</div>
      </section>
      <section style="display:flex;flex-direction:column;gap:8px;">
        <div style="display:flex;align-items:center;justify-content:space-between;"><div style="font-size:13px;font-weight:950;color:#fff;">Наградни прагове${themeRow?.status === 'active' ? ' (заключени за активна кампания)' : ''}</div>${tiersAndStartLocked ? '' : `<button type="button" data-admin-campaign-add-tier="1" style="height:32px;border:1px solid rgba(52,211,153,0.35);border-radius:6px;background:rgba(6,78,59,0.28);color:#bbf7d0;font-size:11px;font-weight:900;cursor:pointer;">+ Праг</button>`}</div>
        <div style="display:flex;flex-direction:column;gap:10px;">${tierRows || '<div style="color:rgba(255,255,255,0.45);font-size:12px;font-weight:800;">Няма наградни прагове.</div>'}</div>
      </section>
    </form>
    ${themeRow ? renderThemeAssetsSection(selectedCampaignId, themeRow) : ''}
    </div>
  `
}

export function renderAdminCampaignsPanel(state: AdminCampaignsPanelState, isMobile = false): string {
  const referenceData = state.adminCampaignsReferenceData
  const filter = state.adminCampaignsFilter
  const campaigns = state.adminCampaigns.filter((campaign) => {
    if (filter === 'deleted') return campaign.deletedAt !== null
    if (campaign.deletedAt !== null) return false
    return filter === 'all' || campaign.status === filter
  })

  const rowsHtml = campaigns.length === 0
    ? `<div style="padding:18px;border:1px dashed rgba(255,255,255,0.14);border-radius:8px;color:rgba(255,255,255,0.48);font-size:13px;font-weight:800;">Няма кампании за избрания филтър.</div>`
    : campaigns.map((campaign) => {
      const canSchedule = campaign.status === 'draft' && campaign.deletedAt === null
      const canActivate = (campaign.status === 'draft' || campaign.status === 'scheduled') && campaign.deletedAt === null
      const canStop = campaign.status === 'active' && campaign.deletedAt === null
      const canDelete = campaign.status !== 'active' && campaign.deletedAt === null
      return `
        <article data-admin-campaign-row="${esc(campaign.campaignId)}" style="border:1px solid rgba(255,255,255,0.12);border-radius:8px;background:rgba(0,0,0,0.28);padding:12px;display:grid;grid-template-columns:${isMobile ? '1fr' : 'minmax(220px,1.2fr) minmax(180px,0.8fr) minmax(260px,1fr)'};gap:10px;align-items:center;">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">${renderStatusBadge(campaign)}<strong style="color:#fff;font-size:14px;">${esc(campaign.name)}</strong></div>
            <div style="margin-top:5px;color:rgba(255,255,255,0.48);font-size:11px;font-weight:800;">${esc(campaign.unitNameSingular)} / ${esc(campaign.unitNamePlural)}</div>
            ${referenceData && campaign.rewardTiers.length > 0 ? `<div style="margin-top:5px;color:rgba(255,255,255,0.4);font-size:11px;font-weight:700;">${campaign.rewardTiers.map((tier) => `${formatNumber(tier.thresholdUnits)}: ${tier.rewards.map((reward) => rewardLabel(reward, referenceData)).join(', ')}`).join(' · ')}</div>` : ''}
          </div>
          <div style="color:rgba(255,255,255,0.68);font-size:12px;font-weight:800;line-height:1.45;">
            <div>${formatSofiaDisplayDateTime(campaign.startsAt)}</div>
            <div>${formatSofiaDisplayDateTime(campaign.endsAt)}</div>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;justify-content:${isMobile ? 'flex-start' : 'flex-end'};">
            <button type="button" data-admin-campaign-edit="${esc(campaign.campaignId)}" style="height:32px;border:1px solid rgba(147,197,253,0.35);border-radius:6px;background:rgba(30,64,175,0.22);color:#bfdbfe;font-size:11px;font-weight:900;cursor:pointer;">Преглед</button>
            ${campaign.status === 'active' || campaign.archivedAt !== null ? `<button type="button" data-admin-campaign-top10="${esc(campaign.campaignId)}" style="height:32px;border:1px solid rgba(212,165,32,0.4);border-radius:6px;background:rgba(120,90,10,0.26);color:#fde68a;font-size:11px;font-weight:900;cursor:pointer;">Топ 10</button>` : ''}
            ${canSchedule ? `<button type="button" data-admin-campaign-action="schedule" data-campaign-id="${esc(campaign.campaignId)}" style="height:32px;border:1px solid rgba(251,191,36,0.35);border-radius:6px;background:rgba(120,53,15,0.28);color:#fde68a;font-size:11px;font-weight:900;cursor:pointer;">Планирай</button>` : ''}
            ${canActivate ? `<button type="button" data-admin-campaign-action="activate" data-campaign-id="${esc(campaign.campaignId)}" style="height:32px;border:1px solid rgba(52,211,153,0.35);border-radius:6px;background:rgba(6,78,59,0.28);color:#bbf7d0;font-size:11px;font-weight:900;cursor:pointer;">Активирай</button>` : ''}
            ${canStop ? `<button type="button" data-admin-campaign-action="stop" data-campaign-id="${esc(campaign.campaignId)}" style="height:32px;border:1px solid rgba(248,113,113,0.35);border-radius:6px;background:rgba(127,29,29,0.30);color:#fecaca;font-size:11px;font-weight:900;cursor:pointer;">Спри</button>` : ''}
            <button type="button" data-admin-campaign-action="clone" data-campaign-id="${esc(campaign.campaignId)}" style="height:32px;border:1px solid rgba(196,181,253,0.35);border-radius:6px;background:rgba(76,29,149,0.24);color:#ddd6fe;font-size:11px;font-weight:900;cursor:pointer;">Клонирай</button>
            ${canDelete ? `<button type="button" data-admin-campaign-action="delete" data-campaign-id="${esc(campaign.campaignId)}" style="height:32px;border:1px solid rgba(248,113,113,0.35);border-radius:6px;background:rgba(127,29,29,0.30);color:#fecaca;font-size:11px;font-weight:900;cursor:pointer;">Изтрий</button>` : ''}
          </div>
        </article>
        ${state.adminCampaignLiveTop10?.campaignId === campaign.campaignId ? `
          <div data-admin-campaign-top10-panel="${esc(campaign.campaignId)}" style="border:1px solid rgba(212,165,32,0.3);border-radius:8px;background:rgba(0,0,0,0.3);padding:12px;">
            <div style="color:#fde68a;font-size:12px;font-weight:950;margin-bottom:8px;">${state.adminCampaignLiveTop10.isArchive ? 'Топ 10 (окончателно, архивно класиране)' : 'Топ 10 (текущо, живо класиране)'}</div>
            ${state.adminCampaignLiveTop10.entries.length === 0
              ? `<div style="color:rgba(255,255,255,0.45);font-size:12px;font-weight:800;">${state.adminCampaignLiveTop10.isArchive ? 'Архивът няма класирани участници.' : 'Все още няма записани единици.'}</div>`
              : `<div style="display:flex;flex-direction:column;gap:4px;">${state.adminCampaignLiveTop10.entries.map((entry) => `
                  <div style="display:flex;justify-content:space-between;color:rgba(255,255,255,0.78);font-size:12px;font-weight:800;">
                    <span>${entry.rank}. ${esc(entry.displayName)}</span>
                    <span>${formatNumber(entry.unitsTotal)}</span>
                  </div>
                `).join('')}</div>`
            }
          </div>
        ` : ''}
      `
    }).join('')

  const editorRow = state.adminCampaignEditorDraft && referenceData
    ? state.adminCampaigns.find((row) => row.campaignId === state.adminCampaignEditorDraft?.campaignId) ?? null
    : null
  // "active" вече НЕ е напълно заключен (виж tiersAndStartLocked в
  // renderEditor за частичното заключване start/прагове) — само
  // finished/stopped остават изцяло read-only.
  const editorLocked = editorRow !== null && editorRow.status !== 'draft' && editorRow.status !== 'scheduled' && editorRow.status !== 'active'

  return `
    <div data-admin-campaigns-panel="1" style="width:100%;max-width:1180px;margin:0 auto;padding:${isMobile ? '12px' : '22px'};box-sizing:border-box;display:flex;flex-direction:column;gap:14px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
        <div>
          <div style="font-size:22px;font-weight:950;color:#fff;">Кампании</div>
          <div style="margin-top:3px;color:rgba(255,255,255,0.48);font-size:12px;font-weight:800;">Периоди, правила за трупане и наградни прагове</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" data-admin-campaigns-back="1" style="height:36px;border:1px solid rgba(255,255,255,0.14);border-radius:6px;background:rgba(255,255,255,0.06);color:#fff;font-size:12px;font-weight:900;cursor:pointer;">Назад</button>
          <button type="button" data-admin-campaigns-view-archive="1" style="height:36px;border:1px solid rgba(196,181,253,0.4);border-radius:6px;background:rgba(76,29,149,0.26);color:#ddd6fe;font-size:12px;font-weight:900;cursor:pointer;">Приключили кампании</button>
          <button type="button" data-admin-campaign-create="1" style="height:36px;border:1px solid rgba(52,211,153,0.42);border-radius:6px;background:rgba(6,78,59,0.34);color:#bbf7d0;font-size:12px;font-weight:950;cursor:pointer;">Нова кампания</button>
        </div>
      </div>
      ${state.adminCampaignsErrorText ? `<div style="border:1px solid rgba(248,113,113,0.28);border-radius:8px;background:rgba(127,29,29,0.36);color:#fecaca;padding:10px 12px;font-size:13px;font-weight:850;">${esc(state.adminCampaignsErrorText)}</div>` : ''}
      ${state.adminCampaignsSuccessText ? `<div style="border:1px solid rgba(52,211,153,0.28);border-radius:8px;background:rgba(6,78,59,0.28);color:#bbf7d0;padding:10px 12px;font-size:13px;font-weight:850;">${esc(state.adminCampaignsSuccessText)}</div>` : ''}
      <div data-admin-campaigns-filters="1" style="display:flex;gap:6px;flex-wrap:wrap;">
        ${(['all', 'draft', 'scheduled', 'active', 'finished', 'stopped', 'deleted'] as AdminCampaignFilter[]).map((item) => `<button type="button" data-admin-campaign-filter="${item}" style="height:30px;border:1px solid ${filter === item ? 'rgba(212,165,32,0.55)' : 'rgba(255,255,255,0.12)'};border-radius:6px;background:${filter === item ? 'rgba(212,165,32,0.16)' : 'rgba(255,255,255,0.045)'};color:${filter === item ? '#fde68a' : 'rgba(255,255,255,0.72)'};font-size:11px;font-weight:900;cursor:pointer;">${item === 'all' ? 'Всички' : item === 'deleted' ? 'Изтрити' : statusLabel(item)}</button>`).join('')}
      </div>
      ${state.adminCampaignsLoading ? '<div style="padding:20px;color:#d4a520;font-size:13px;font-weight:900;text-align:center;">Зареждане…</div>' : ''}
      <div style="display:flex;flex-direction:column;gap:10px;">${rowsHtml}</div>
      ${state.adminCampaignEditorDraft && referenceData ? renderEditor(state.adminCampaignEditorDraft, referenceData, editorLocked, editorRow) : ''}
      ${referenceData && state.adminCampaignEditorDraft ? `
        <div style="display:flex;flex-wrap:wrap;gap:8px;color:rgba(255,255,255,0.44);font-size:11px;font-weight:800;">
          <span>Входове: ${referenceData.allowedStakes.belot.map(formatNumber).join(', ') || 'няма'}</span>
          <span>Свара: ${(referenceData.allowedStakes.svara ?? []).map(formatNumber).join(', ') || 'няма'}</span>
          <span>Домино: ${(referenceData.allowedStakes.domino ?? []).map(formatNumber).join(', ') || 'няма'}</span>
          <span>Пакети: ${referenceData.purchasePackages.length}</span>
          <span>Подаръци: ${referenceData.giftItems.filter((gift) => gift.isActive).length}</span>
          <span>Marketing профили: ${referenceData.marketingProfiles.length}</span>
        </div>
      ` : ''}
    </div>
  `
}

function selectedValue(root: ParentNode, selector: string, fallback = ''): string {
  return root.querySelector<HTMLSelectElement | HTMLInputElement>(selector)?.value ?? fallback
}

function selectedNumber(root: ParentNode, selector: string, fallback = 0): number {
  const value = Number(selectedValue(root, selector, String(fallback)))
  return Number.isFinite(value) ? value : fallback
}

function isChecked(root: ParentNode, selector: string, fallback: boolean): boolean {
  return root.querySelector<HTMLInputElement>(selector)?.checked ?? fallback
}

function collectDraftFromForm(form: HTMLFormElement, previous: AdminCampaignEditorDraft, referenceData: AdminCampaignReferenceData): AdminCampaignEditorDraft {
  const earnRuleGroups: AdminCampaignEarnRuleGroup[] = [...form.querySelectorAll<HTMLElement>('[data-admin-campaign-earn-group="1"]')].map((row) => {
    const before = previous.earnRuleGroups[Number(row.dataset.index)]
    const stakeAmount = selectedNumber(row, '[data-admin-campaign-earn-stake="1"]', before?.stakeAmount ?? 0)
    const stakeChanged = before === undefined || before.stakeAmount !== stakeAmount
    const games = { belot: false, ludo: false, svara: false, domino: false } as Record<AdminCampaignGameKind, boolean>
    for (const gameKind of ADMIN_CAMPAIGN_GAME_KINDS) {
      const checked = isChecked(row, `[data-admin-campaign-earn-game="${gameKind}"]`, false)
      // Сменен вход → остават само игрите, които го поддържат.
      games[gameKind] = checked && (!stakeChanged || isStakeSupported(referenceData, gameKind, stakeAmount))
    }
    const units = selectedNumber(row, '[data-admin-campaign-earn-units="1"]', before?.unitsPerWin ?? 1)
    return {
      stakeAmount,
      games,
      unitsPerWin: Number.isInteger(units) && units >= 0 ? units : (before?.unitsPerWin ?? 1),
      creditMode: isChecked(row, '[data-admin-campaign-earn-winner-only="1"]', true) ? 'winner_only' : 'all_participants',
    }
  })

  const defaultUnits = selectedNumber(form, '[data-admin-campaign-default-units="1"]', previous.defaultRule.unitsPerWin)
  const defaultRule = {
    enabled: isChecked(form, '[data-admin-campaign-default-enabled="1"]', previous.defaultRule.enabled),
    belot: isChecked(form, '[data-admin-campaign-default-game="belot"]', previous.defaultRule.belot),
    ludo: isChecked(form, '[data-admin-campaign-default-game="ludo"]', previous.defaultRule.ludo),
    svara: isChecked(form, '[data-admin-campaign-default-game="svara"]', previous.defaultRule.svara),
    domino: isChecked(form, '[data-admin-campaign-default-game="domino"]', previous.defaultRule.domino === true),
    unitsPerWin: Number.isInteger(defaultUnits) && defaultUnits >= 1 ? defaultUnits : previous.defaultRule.unitsPerWin,
    creditMode: isChecked(form, '[data-admin-campaign-default-winner-only="1"]', previous.defaultRule.creditMode !== 'all_participants') ? 'winner_only' as const : 'all_participants' as const,
  }
  // null (досегашна кампания без филтър) остава null, докато админът не избере видове маси.
  const tableKinds = previous.tableKinds === null
    ? null
    : {
        private: isChecked(form, '[data-admin-campaign-table-private="1"]', previous.tableKinds.private),
        random: isChecked(form, '[data-admin-campaign-table-random="1"]', previous.tableKinds.random),
      }

  const packageEarnRules = [...form.querySelectorAll<HTMLElement>('[data-admin-campaign-package-rule="1"]')].map((row) => ({
    packageKey: selectedValue(row, '[data-admin-campaign-package-key="1"]'),
    unitsPerPurchase: selectedNumber(row, '[data-admin-campaign-package-units="1"]', 1),
  }))

  const rewardTiers = [...form.querySelectorAll<HTMLElement>('[data-admin-campaign-tier="1"]')].map((tierRow) => {
    const rewards = [...tierRow.querySelectorAll<HTMLElement>('[data-admin-campaign-reward-row="1"]')].map((rewardRow) => {
      const rewardType = selectedValue(rewardRow, '[data-admin-campaign-reward-type="1"]') as AdminCampaignRewardType
      if (rewardType === 'vip_days') return { rewardType, days: selectedNumber(rewardRow, '[data-admin-campaign-reward-value="1"]', 1) }
      if (rewardType === 'gift_item') return { rewardType, giftItemId: selectedValue(rewardRow, '[data-admin-campaign-reward-value="1"]') }
      return { rewardType: 'yellow_coins' as const, amount: selectedNumber(rewardRow, '[data-admin-campaign-reward-value="1"]', 1) }
    })
    return {
      tierId: null,
      thresholdUnits: selectedNumber(tierRow, '[data-admin-campaign-tier-threshold="1"]', 1),
      rewards,
    }
  })

  // datetime-local полетата носят "wall clock" низ БЕЗ timezone (напр.
  // "2026-10-20T10:00") — трябва явно да се тълкуват като Europe/Sofia
  // местно време и да се конвертират в коректен UTC ISO string ТУК, преди
  // да влязат в draft-а/да стигнат до backend-а. Иначе Date.parse на
  // backend-а би ги тълкувал спрямо системния TZ на Node процеса (виж
  // campaignSofiaDateTime.ts doc коментара за пълния production defect).
  const startsAtInput = selectedValue(form, '[data-admin-campaign-starts="1"]')
  const endsAtInput = selectedValue(form, '[data-admin-campaign-ends="1"]')

  return {
    ...previous,
    name: selectedValue(form, '[data-admin-campaign-name="1"]', previous.name),
    startsAt: sofiaLocalInputToUtcIso(startsAtInput) ?? previous.startsAt,
    endsAt: sofiaLocalInputToUtcIso(endsAtInput) ?? previous.endsAt,
    unitNameSingular: selectedValue(form, '[data-admin-campaign-unit-singular="1"]', previous.unitNameSingular),
    unitNamePlural: selectedValue(form, '[data-admin-campaign-unit-plural="1"]', previous.unitNamePlural),
    giftSenderProfileId: selectedValue(form, '[data-admin-campaign-sender="1"]') || null,
    earnRuleGroups,
    defaultRule,
    tableKinds,
    packageEarnRules,
    rewardTiers,
  }
}

function currentDraft(root: HTMLElement, state: AdminCampaignsPanelState): AdminCampaignEditorDraft | null {
  const form = root.querySelector<HTMLFormElement>('[data-admin-campaign-form="1"]')
  if (!form || !state.adminCampaignEditorDraft || !state.adminCampaignsReferenceData) return state.adminCampaignEditorDraft
  return collectDraftFromForm(form, state.adminCampaignEditorDraft, state.adminCampaignsReferenceData)
}

export function attachAdminCampaignsHandlers(
  root: HTMLElement,
  state: AdminCampaignsPanelState,
  handlers: AdminCampaignsPanelHandlers,
): void {
  root.querySelector<HTMLElement>('[data-admin-campaigns-back="1"]')?.addEventListener('click', handlers.onBack)
  root.querySelector<HTMLElement>('[data-admin-campaign-create="1"]')?.addEventListener('click', handlers.onCreate)
  root.querySelector<HTMLElement>('[data-admin-campaigns-view-archive="1"]')?.addEventListener('click', handlers.onViewArchive)

  root.querySelectorAll<HTMLElement>('[data-admin-campaign-top10]').forEach((button) => {
    button.addEventListener('click', () => {
      const campaignId = button.dataset.adminCampaignTop10?.trim() ?? ''
      if (campaignId) handlers.onViewLiveTop10(campaignId)
    })
  })

  root.querySelectorAll<HTMLElement>('[data-admin-campaign-filter]').forEach((button) => {
    button.addEventListener('click', () => handlers.onFilter((button.dataset.adminCampaignFilter ?? 'all') as AdminCampaignFilter))
  })

  root.querySelectorAll<HTMLElement>('[data-admin-campaign-edit]').forEach((button) => {
    button.addEventListener('click', () => {
      const campaignId = button.dataset.adminCampaignEdit?.trim() ?? ''
      if (campaignId) handlers.onEdit(campaignId)
    })
  })

  root.querySelectorAll<HTMLElement>('[data-admin-campaign-action]').forEach((button) => {
    button.addEventListener('click', () => {
      const campaignId = button.dataset.campaignId?.trim() ?? ''
      const action = button.dataset.adminCampaignAction as AdminCampaignAction | undefined
      if (!campaignId || !action) return
      if ((action === 'delete' || action === 'stop' || action === 'activate') && !confirm('Сигурен ли си?')) return
      handlers.onAction(campaignId, action)
    })
  })

  const form = root.querySelector<HTMLFormElement>('[data-admin-campaign-form="1"]')
  if (!form || !state.adminCampaignEditorDraft || !state.adminCampaignsReferenceData) return
  const referenceData = state.adminCampaignsReferenceData

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    handlers.onSave(collectDraftFromForm(form, state.adminCampaignEditorDraft!, referenceData))
  })

  form.addEventListener('change', () => {
    handlers.onDraftChange(collectDraftFromForm(form, state.adminCampaignEditorDraft!, referenceData))
  })

  root.querySelector<HTMLElement>('[data-admin-campaign-add-earn="1"]')?.addEventListener('click', () => {
    const draft = currentDraft(root, state)
    const stake = draft ? nextFreeStake(referenceData, draft.earnRuleGroups) : null
    if (draft && stake !== null) handlers.onDraftChange({ ...draft, earnRuleGroups: [...draft.earnRuleGroups, newEarnRuleGroup(referenceData, stake)] })
  })

  // „Добави всички входове“ — само входовете без ред; съществуващите не се пипат.
  root.querySelector<HTMLElement>('[data-admin-campaign-add-all-stakes="1"]')?.addEventListener('click', () => {
    const draft = currentDraft(root, state)
    if (draft) handlers.onDraftChange({ ...draft, earnRuleGroups: addAllCatalogStakes(referenceData, draft.earnRuleGroups) })
  })

  root.querySelector<HTMLElement>('[data-admin-campaign-set-table-kinds="1"]')?.addEventListener('click', () => {
    const draft = currentDraft(root, state)
    if (draft) handlers.onDraftChange({ ...draft, tableKinds: { ...NEW_CAMPAIGN_TABLE_KINDS } })
  })

  root.querySelectorAll<HTMLElement>('[data-admin-campaign-remove-earn]').forEach((button) => {
    button.addEventListener('click', () => {
      const draft = currentDraft(root, state)
      const index = Number(button.dataset.adminCampaignRemoveEarn)
      if (draft && Number.isInteger(index)) handlers.onDraftChange({ ...draft, earnRuleGroups: draft.earnRuleGroups.filter((_, i) => i !== index) })
    })
  })

  root.querySelector<HTMLElement>('[data-admin-campaign-add-package="1"]')?.addEventListener('click', () => {
    const draft = currentDraft(root, state)
    const packageKey = state.adminCampaignsReferenceData?.purchasePackages[0]?.packageKey ?? ''
    if (draft && packageKey) handlers.onDraftChange({ ...draft, packageEarnRules: [...draft.packageEarnRules, { packageKey, unitsPerPurchase: 1 }] })
  })

  root.querySelectorAll<HTMLElement>('[data-admin-campaign-remove-package]').forEach((button) => {
    button.addEventListener('click', () => {
      const draft = currentDraft(root, state)
      const index = Number(button.dataset.adminCampaignRemovePackage)
      if (draft && Number.isInteger(index)) handlers.onDraftChange({ ...draft, packageEarnRules: draft.packageEarnRules.filter((_, i) => i !== index) })
    })
  })

  root.querySelector<HTMLElement>('[data-admin-campaign-add-tier="1"]')?.addEventListener('click', () => {
    const draft = currentDraft(root, state)
    if (draft) handlers.onDraftChange({ ...draft, rewardTiers: [...draft.rewardTiers, { tierId: null, thresholdUnits: 1, rewards: [{ rewardType: 'yellow_coins', amount: 1000 }] }] })
  })

  root.querySelectorAll<HTMLElement>('[data-admin-campaign-remove-tier]').forEach((button) => {
    button.addEventListener('click', () => {
      const draft = currentDraft(root, state)
      const index = Number(button.dataset.adminCampaignRemoveTier)
      if (draft && Number.isInteger(index)) handlers.onDraftChange({ ...draft, rewardTiers: draft.rewardTiers.filter((_, i) => i !== index) })
    })
  })

  root.querySelectorAll<HTMLElement>('[data-admin-campaign-add-reward]').forEach((button) => {
    button.addEventListener('click', () => {
      const draft = currentDraft(root, state)
      const index = Number(button.dataset.adminCampaignAddReward)
      if (!draft || !Number.isInteger(index)) return
      handlers.onDraftChange({
        ...draft,
        rewardTiers: draft.rewardTiers.map((tier, i) => i === index ? { ...tier, rewards: [...tier.rewards, { rewardType: 'yellow_coins', amount: 1000 }] } : tier),
      })
    })
  })

  root.querySelectorAll<HTMLElement>('[data-admin-campaign-remove-reward]').forEach((button) => {
    button.addEventListener('click', () => {
      const draft = currentDraft(root, state)
      const [tierRaw, rewardRaw] = (button.dataset.adminCampaignRemoveReward ?? '').split(':')
      const tierIndex = Number(tierRaw)
      const rewardIndex = Number(rewardRaw)
      if (!draft || !Number.isInteger(tierIndex) || !Number.isInteger(rewardIndex)) return
      handlers.onDraftChange({
        ...draft,
        rewardTiers: draft.rewardTiers.map((tier, i) => i === tierIndex ? { ...tier, rewards: tier.rewards.filter((_, ri) => ri !== rewardIndex) } : tier),
      })
    })
  })

  root.querySelectorAll<HTMLElement>('[data-admin-campaign-save-marketing]').forEach((button) => {
    button.addEventListener('click', () => {
      const draft = currentDraft(root, state)
      const campaignId = button.dataset.adminCampaignSaveMarketing?.trim() ?? ''
      if (draft && campaignId) handlers.onMarketingSenderSave(campaignId, draft.giftSenderProfileId)
    })
  })

  const themeSectionCampaignId = root.querySelector<HTMLElement>('[data-admin-campaign-theme-section="1"]')?.dataset.campaignId?.trim() ?? ''

  root.querySelectorAll<HTMLInputElement>('[data-admin-campaign-theme-upload]').forEach((input) => {
    input.addEventListener('change', () => {
      const kind = input.dataset.adminCampaignThemeUpload as AdminCampaignThemeAssetKind | undefined
      const file = input.files?.[0] ?? null
      if (!kind || !file || !themeSectionCampaignId) return
      const reader = new FileReader()
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : ''
        if (dataUrl) handlers.onThemeAssetUpload(themeSectionCampaignId, kind, dataUrl)
      }
      reader.readAsDataURL(file)
    })
  })

  root.querySelectorAll<HTMLElement>('[data-admin-campaign-theme-remove]').forEach((button) => {
    button.addEventListener('click', () => {
      const kind = button.dataset.adminCampaignThemeRemove as AdminCampaignThemeAssetKind | undefined
      if (!kind || !themeSectionCampaignId) return
      if (!confirm('Премахване на тематичния ресурс?')) return
      handlers.onThemeAssetRemove(themeSectionCampaignId, kind)
    })
  })
}

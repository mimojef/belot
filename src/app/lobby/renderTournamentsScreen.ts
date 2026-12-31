import type {
  TournamentCreateInput,
  TournamentDetailSnapshot,
  TournamentPartnerCandidateSnapshot,
  TournamentPartnerInviteSnapshot,
  TournamentSummarySnapshot,
  TournamentVisibility,
  TournamentStartMode,
} from '../network/createGameServerClient'
import type { LobbyScreenState } from './renderLobbyScreen'
import { getNextTournamentRoundLabel, getPreviousTournamentRoundType, getTournamentRoundLabel } from '../tournaments/tournamentRoundLabels'
import { TOURNAMENT_TEAM_SLOT_LETTERS } from '../tournaments/tournamentTeamLabels'
import {
  renderTournamentGamesButton,
  renderTournamentMatchesView,
  shouldShowTournamentGamesButton,
} from '../tournaments/renderTournamentMatchesView'
import { renderVipRequiredPopup } from '../../ui/overlays/renderVipRequiredPopup'
import { VIOLET_3D_BUTTON_CLASS } from '../../ui/layout/violet3dButton'
import { renderTournamentRegistrationNotice } from '../tournaments/tournamentRegistrationNotice'

// Временен публичен maintenance guard (виж fix(tournaments): show development
// notice) — НЕ трие/променя реалната turnament UI логика по-долу в този файл,
// само я прескача с ранен return. Admin tournament панелът
// (src/app/adminTournaments/) е напълно отделен renderer/route и не се
// засяга от този флаг.
//
// Заменен от tournament beta password gate-а (виж
// createLobbyFlowController.ts's ensureTournamentBetaAccessOrPromptModal) —
// той вече е authoritative production access control за секцията, затова
// този по-стар unconditional PROD placeholder е hardcoded false тук (не
// изтрит — guard/notice кодът остава за лесно ръчно връщане, ако някога
// потрябва отделен public maintenance notice независимо от beta gate-а).
const TOURNAMENTS_PUBLIC_MAINTENANCE_MODE = false

function renderTournamentsMaintenanceNotice(): string {
  return `
    <section style="padding:0 4px;">
      <div style="min-height:360px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:14px;padding:32px 16px;">
        <h2 style="font-size:22px;font-weight:900;color:#ffffff;margin:0;">Турнирите са в разработка</h2>
        <p style="font-size:14px;line-height:1.5;color:rgba(248,250,252,0.72);max-width:420px;margin:0;">
          В момента извършваме финални тестове. Очаквайте скоро.
        </p>
        <a href="/lobby" data-lobby-nav-lobby="1" style="
          margin-top:10px;display:inline-flex;align-items:center;justify-content:center;
          height:44px;padding:0 22px;border-radius:10px;text-decoration:none;
          background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;
          font-size:14px;font-weight:900;
        ">Към лобито</a>
      </div>
    </section>
  `
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function formatAmount(value: number): string {
  return new Intl.NumberFormat('bg-BG').format(value)
}

function fmtLocalDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('bg-BG', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return iso
  }
}

function formatInviteCountdown(expiresAt: string): string {
  const remainingMs = new Date(expiresAt).getTime() - Date.now()
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 'изтича'
  const minutes = Math.floor(remainingMs / 60000)
  if (minutes < 60) return `${minutes} мин.`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return `${hours} ч. ${rest} мин.`
}

// Текст за срока на партньорска покана — от реалното състояние, което
// клиентът получава: status ('expired', след като сървърът я е маркирал) и
// expiresAt. Изтекъл срок при все още 'pending' означава, че сървърът
// тепърва ще я маркира/премахне (tournament_partner_invite_resolved).
// formatInviteCountdown завършва с точката на съкращението ("мин.").
function formatInviteExpiryText(invite: Pick<TournamentPartnerInviteSnapshot, 'status' | 'expiresAt'>): string {
  if (invite.status === 'expired') return 'Поканата е изтекла.'
  const remainingMs = new Date(invite.expiresAt).getTime() - Date.now()
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 'Поканата изтича.'
  return `Остава ${formatInviteCountdown(invite.expiresAt)}`
}

// ── Позволени входни стойности (огледално на server ALLOWED_TOURNAMENT_ENTRY_FEES) ──
export const TOURNAMENT_ENTRY_FEE_OPTIONS = [5000, 10000, 20000, 50000, 100000, 200000, 500000, 800000, 1000000] as const

// ── Позволен брой отбори (огледално на server ALLOWED_TOURNAMENT_TEAM_CAPACITIES) ──
export const TOURNAMENT_TEAM_CAPACITY_OPTIONS = [4, 8, 16] as const

// UTC ISO → стойност за <input type="datetime-local"> (local timezone, без 'Z').
// Exported за reuse от "Редактирай старт" popup-а (createLobbyFlowController.ts)
// — split-ва се на 'T' за отделните date/time draft-ове, вместо да се
// дублира local-date формат логиката.
export function isoToDatetimeLocalValue(iso: string): string {
  const d = new Date(iso)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function computePrizePreview(entryFee: number, playerCapacity = 8): {
  totalEntryFees: number
  systemFee: number
  prizePool: number
  firstTeamPrize: number
  secondTeamPrize: number
  firstPlayerPrize: number
  secondPlayerPrize: number
} {
  const totalEntryFees = entryFee * playerCapacity
  const systemFee = Math.trunc(totalEntryFees * 0.2)
  const prizePool = totalEntryFees - systemFee
  const firstTeamPrize = Math.trunc(prizePool * 0.65)
  const secondTeamPrize = prizePool - firstTeamPrize
  const firstPlayerPrize = Math.trunc(firstTeamPrize / 2)
  const secondPlayerPrize = Math.trunc(secondTeamPrize / 2)
  return { totalEntryFees, systemFee, prizePool, firstTeamPrize, secondTeamPrize, firstPlayerPrize, secondPlayerPrize }
}

function startModeLabel(t: TournamentSummarySnapshot): string {
  if (t.startMode === 'fill') return 'При запълване'
  if (t.scheduledStartAt) return fmtLocalDateTime(t.scheduledStartAt)
  return 'Насрочен'
}

// Динамични "Формат" chips по playerCapacity — огледало на server round
// ladder-а (getTournamentRoundLadder в tournamentTypes.ts): 4 отбора → 2
// полуфинала + 1 финал; 8 → 4 четвъртфинала + 2 полуфинала + 1 финал; 16 →
// 8 осминафинала + 4 четвъртфинала + 2 полуфинала + 1 финал.
function computeTournamentFormatStages(playerCapacity: number): string[] {
  const teamCapacity = playerCapacity / 2
  const stages = [`${playerCapacity} играчи`, `${teamCapacity} отбора`]
  if (teamCapacity >= 16) stages.push('8 осминафинала')
  if (teamCapacity >= 8) stages.push('4 четвъртфинала')
  stages.push('2 полуфинала', '1 финал')
  return stages
}

// Форматира ms остатък като "Остават X ч. Y мин. Z сек." (пропуска нулеви по-едри единици).
export function formatTournamentStartCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(remainingMs / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `Остават ${hours} ч. ${minutes} мин. ${seconds} сек.`
  if (minutes > 0) return `Остават ${minutes} мин. ${seconds} сек.`
  return `Остават ${seconds} сек.`
}

// Компактен MM:SS (или H:MM:SS при >= 1 час) брояч за fill-mode 1-часовия
// прозорец — "Изтича след 42:18". Никога не показва отрицателни стойности.
export function formatTournamentFillExpiryCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(remainingMs / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  if (hours > 0) return `Изтича след ${hours}:${mm}:${ss}`
  return `Изтича след ${mm}:${ss}`
}

const START_ACTIVE_STATUSES: ReadonlySet<TournamentSummarySnapshot['status']> = new Set([
  'starting',
  'semifinal_in_progress',
  'final_in_progress',
])

const START_CANCELLED_STATUSES: ReadonlySet<TournamentSummarySnapshot['status']> = new Set([
  'cancelled',
  'admin_cancelled',
  'auto_cancelled',
  'failed',
])

// Покрива всички non-open терминални/активни статуси — нито един от тях не
// трябва да показва countdown (scheduled или fill), само current-state текст.
function tournamentStartStateLabel(t: TournamentDetailSnapshot): string | null {
  if (t.status === 'finished') return 'Турнирът приключи'
  if (START_ACTIVE_STATUSES.has(t.status)) return 'Турнирът е в ход'
  if (START_CANCELLED_STATUSES.has(t.status)) return 'Турнирът е отменен'
  return null
}

// "Редактирай старт" бутонът (§ "EDIT SCHEDULED START" в task spec-а) е
// видим само за creator-а, само докато турнирът е 'open' (единственият
// pre-start статус, виж TOURNAMENT_STATUSES) И е 'scheduled' режим —
// fill-mode турнирите нямат scheduled_start_at изобщо (виж CHECK constraint
// в migration 20260730_001). Server-ът е authoritative пак — виж
// updateScheduledStartAt в tournamentStore.ts — това е само UI convenience.
function canEditTournamentSchedule(t: TournamentDetailSnapshot): boolean {
  return t.isMine && t.status === 'open' && t.startMode === 'scheduled'
}

// Изчислява primary/secondary/tertiary текст за "Старт" картата. secondary/
// tertiary са null, ако не носят допълнителна информация отделно от primary
// (напр. started/finished — само primary). tertiary се ползва само за
// fill-mode expiry countdown-а (виж §4 в task spec-а), рендериран като трети,
// отделен ред под readiness текста.
function computeTournamentStartInfo(
  t: TournamentDetailSnapshot,
): { primary: string; secondary: string | null; tertiary: string | null } {
  const activeStateLabel = tournamentStartStateLabel(t)
  if (activeStateLabel !== null) {
    return { primary: activeStateLabel, secondary: null, tertiary: null }
  }

  if (t.startMode === 'scheduled' && t.scheduledStartAt) {
    const remainingMs = new Date(t.scheduledStartAt).getTime() - Date.now()
    const secondary = Number.isFinite(remainingMs) && remainingMs > 0
      ? formatTournamentStartCountdown(remainingMs)
      : 'Очаква се започване...'
    return { primary: fmtLocalDateTime(t.scheduledStartAt), secondary, tertiary: null }
  }

  // Fill режим (или scheduled без валиден timestamp — defensive fallback).
  const remainingPlayers = Math.max(0, t.playerCapacity - t.confirmedEntriesCount)
  const readinessText = remainingPlayers === 0
    ? 'Турнирът е готов за старт'
    : remainingPlayers === 1
      ? 'Остава още 1 участник до старт'
      : `Остават още ${remainingPlayers} участници до старт`

  if (t.fillExpiresAt === null) {
    return { primary: 'При запълване', secondary: readinessText, tertiary: null }
  }
  const remainingMs = new Date(t.fillExpiresAt).getTime() - Date.now()
  const expiryText = Number.isFinite(remainingMs) && remainingMs > 0
    ? formatTournamentFillExpiryCountdown(remainingMs)
    : 'Срокът изтече. Изчаква се автоматична отмяна...'
  return { primary: 'При запълване', secondary: readinessText, tertiary: expiryText }
}

function statusBadgeColor(status: TournamentSummarySnapshot['status']): string {
  if (status === 'open') return '#22c55e'
  if (status === 'starting' || status === 'semifinal_in_progress' || status === 'final_in_progress') return '#d4a520'
  if (status === 'finished') return 'rgba(255,255,255,0.5)'
  return '#f87171'
}

function prizePoolPercentLabel(t: TournamentSummarySnapshot): string {
  return `${100 - t.prizePreview.systemFeePercent}%`
}

function tournamentCardCtaLabel(status: TournamentSummarySnapshot['status']): string {
  if (status === 'open') return 'Разгледай турнира'
  if (status === 'starting' || status === 'semifinal_in_progress' || status === 'final_in_progress') return 'Проследи турнира'
  if (status === 'finished') return 'Виж резултатите'
  return 'Разгледай турнира'
}

// ─── Списък с турнири ────────────────────────────────────────────────────

// Countdown badge за fill-mode списъчна карта (§13 в task spec-а). Само за
// status='open' fill турнири с валиден fillExpiresAt — data-атрибутите
// таргетират единичен, споделен interval в контролера (виж
// startTournamentCardFillExpiryCountdownLoop), не отделен timer на карта.
function renderTournamentCardFillExpiryBadge(t: TournamentSummarySnapshot): string {
  if (t.status !== 'open' || t.startMode !== 'fill' || t.fillExpiresAt === null) return ''
  return `
    <div
      data-tournament-card-fill-expiry="1"
      data-tournament-id="${escapeHtml(t.tournamentId)}"
      data-fill-expires-at="${escapeHtml(t.fillExpiresAt)}"
      style="font-size:11px;font-weight:800;color:#f87171;"
    ></div>
  `
}

function renderTournamentCard(t: TournamentSummarySnapshot): string {
  const avatarLetter = t.creator.displayName.slice(0, 1).toUpperCase()
  const ctaLabel = tournamentCardCtaLabel(t.status)
  return `
    <article style="
      border:1px solid rgba(212,165,32,0.32);border-radius:8px;
      background:linear-gradient(180deg,#141414 0%,#050505 100%);
      padding:14px;display:flex;flex-direction:column;gap:10px;min-width:0;
    ">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <button
          type="button"
          data-tournament-card="${escapeHtml(t.tournamentId)}"
          aria-label="${escapeHtml(`${ctaLabel}: ${t.name}`)}"
          title="${escapeHtml(ctaLabel)}"
          style="min-width:0;border:0;background:transparent;padding:0;color:#ffffff;font-size:15px;font-weight:900;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;"
        >${escapeHtml(t.name)}</button>
        <span style="flex-shrink:0;font-size:10px;font-weight:900;text-transform:uppercase;letter-spacing:0.04em;color:${statusBadgeColor(t.status)};border:1px solid ${statusBadgeColor(t.status)}55;border-radius:999px;padding:3px 9px;">${escapeHtml(t.statusLabel)}</span>
      </div>
      <div style="display:flex;align-items:center;gap:8px;">
        <div style="width:26px;height:26px;border-radius:999px;background:#101010;border:1px solid rgba(212,165,32,0.4);overflow:hidden;display:flex;align-items:center;justify-content:center;color:#d4a520;font-size:12px;font-weight:900;flex-shrink:0;">
          ${t.creator.avatarUrl ? `<img src="${escapeHtml(t.creator.avatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;">` : avatarLetter}
        </div>
        <span style="font-size:12px;color:rgba(255,255,255,0.6);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(t.creator.displayName)}${t.isMine ? ' (ти)' : ''}</span>
        ${t.requiresPassword ? '<span title="С парола" style="margin-left:auto;flex-shrink:0;font-size:14px;">🔒</span>' : ''}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;font-size:11px;">
        <span style="background:rgba(212,165,32,0.1);border:1px solid rgba(212,165,32,0.3);border-radius:6px;padding:3px 8px;color:#d4a520;font-weight:800;">${formatAmount(t.entryFee)} вход</span>
        <span style="background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);border-radius:6px;padding:3px 8px;color:rgba(255,255,255,0.7);font-weight:800;">${t.confirmedEntriesCount} / ${t.playerCapacity} играчи</span>
        <span style="background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);border-radius:6px;padding:3px 8px;color:rgba(255,255,255,0.7);font-weight:800;">${t.completedTeamsCount} / ${t.playerCapacity / 2} отбора</span>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;color:rgba(255,255,255,0.45);">
        <span>${escapeHtml(startModeLabel(t))}</span>
        <span style="color:#d4a520;font-weight:800;">Награден фонд: ${formatAmount(t.prizePreview.prizePool)}</span>
      </div>
      ${renderTournamentCardFillExpiryBadge(t)}
      <button
        type="button"
        data-tournament-card="${escapeHtml(t.tournamentId)}"
        aria-label="${escapeHtml(`${ctaLabel}: ${t.name}`)}"
        style="
          margin-top:auto;min-height:44px;width:100%;border-radius:6px;border:1px solid rgba(212,165,32,0.48);
          background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;
          font-size:12px;font-weight:900;cursor:pointer;padding:0 12px;white-space:normal;line-height:1.2;
        "
      >${escapeHtml(ctaLabel)}</button>
    </article>
  `
}

function renderIncomingInviteCard(invite: TournamentPartnerInviteSnapshot): string {
  return `
    <article style="border:1px solid rgba(34,197,94,0.32);border-radius:8px;background:#0d0d0d;padding:12px;display:grid;gap:8px;">
      <div style="display:flex;align-items:center;gap:8px;min-width:0;">
        <div style="width:30px;height:30px;border-radius:999px;background:#141414;border:1px solid rgba(255,255,255,0.14);overflow:hidden;display:flex;align-items:center;justify-content:center;color:#d4a520;font-size:12px;font-weight:900;flex-shrink:0;">
          ${invite.inviter.avatarUrl ? `<img src="${escapeHtml(invite.inviter.avatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;">` : escapeHtml(invite.inviter.displayName.slice(0, 1).toUpperCase())}
        </div>
        <div style="min-width:0;">
          <div style="font-size:13px;font-weight:900;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(invite.inviter.displayName)} те кани</div>
          <div style="font-size:12px;color:rgba(255,255,255,0.55);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(invite.tournamentName ?? 'Турнир')}</div>
        </div>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;font-size:11px;color:rgba(255,255,255,0.65);">
        ${invite.entryFee !== undefined ? `<span>${formatAmount(invite.entryFee)} вход</span>` : ''}
        <span>${escapeHtml(formatInviteExpiryText(invite))}</span>
        ${invite.scheduledStartAt ? `<span>${escapeHtml(fmtLocalDateTime(invite.scheduledStartAt))}</span>` : ''}
      </div>
      <button type="button" data-tournament-card="${escapeHtml(invite.tournamentId)}" style="height:34px;border-radius:6px;border:1px solid rgba(212,165,32,0.36);background:rgba(212,165,32,0.10);color:#d4a520;font-size:12px;font-weight:900;cursor:pointer;">Виж турнира</button>
    </article>
  `
}

function renderIncomingInvitesSection(state: LobbyScreenState): string {
  if (state.profile.profileId === null || state.tournamentPartnerInvites.length === 0) return ''
  return `
    <section style="margin-bottom:16px;">
      <div style="font-size:13px;font-weight:900;color:#22c55e;margin-bottom:8px;">Покани към теб</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px;">
        ${state.tournamentPartnerInvites.map(renderIncomingInviteCard).join('')}
      </div>
    </section>
  `
}

export function renderTournamentsScreen(state: LobbyScreenState, light = false): string {
  if (TOURNAMENTS_PUBLIC_MAINTENANCE_MODE) {
    return renderTournamentsMaintenanceNotice()
  }

  if (light) return renderLightTournamentsScreen(state)

  const isMineFilter = state.tournamentsFilter === 'mine'

  const howItWorksBar = `
    <div style="margin-bottom:14px;">
      <button type="button" data-tournament-how-it-works-open="1" style="
        display:inline-flex;align-items:center;gap:8px;max-width:100%;height:36px;padding:0 14px;
        border-radius:999px;border:1px solid rgba(212,165,32,0.32);
        background:rgba(212,165,32,0.06);color:#d4a520;font-size:13px;font-weight:800;
        cursor:pointer;
      ">
        <span aria-hidden="true" style="font-size:15px;line-height:1;">❓</span>
        <span>Как работят турнирите?</span>
      </button>
    </div>
  `

  const header = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px;">
      <h2 style="font-size:22px;font-weight:900;color:#ffffff;margin:0;">Турнири</h2>
      <button type="button" data-tournament-create-open="1" style="
        height:40px;padding:0 18px;border:0;border-radius:8px;
        background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;
        font-size:13px;font-weight:900;cursor:pointer;
      ">+ Създай турнир</button>
    </div>
  `

  const filters = state.profile.profileId !== null ? `
    <div style="display:flex;gap:8px;margin-bottom:16px;">
      <button type="button" data-tournament-filter="all" style="
        height:32px;padding:0 14px;border-radius:999px;cursor:pointer;font-size:12px;font-weight:800;
        border:1px solid ${!isMineFilter ? '#d4a520' : 'rgba(255,255,255,0.16)'};
        background:${!isMineFilter ? 'rgba(212,165,32,0.12)' : 'transparent'};
        color:${!isMineFilter ? '#d4a520' : 'rgba(255,255,255,0.6)'};
      ">Всички</button>
      <button type="button" data-tournament-filter="mine" style="
        height:32px;padding:0 14px;border-radius:999px;cursor:pointer;font-size:12px;font-weight:800;
        border:1px solid ${isMineFilter ? '#d4a520' : 'rgba(255,255,255,0.16)'};
        background:${isMineFilter ? 'rgba(212,165,32,0.12)' : 'transparent'};
        color:${isMineFilter ? '#d4a520' : 'rgba(255,255,255,0.6)'};
      ">Моите</button>
    </div>
  ` : ''

  let body: string
  if (state.tournamentsLoading) {
    body = `<div style="min-height:320px;display:flex;align-items:center;justify-content:center;color:#d4a520;font-size:16px;font-weight:800;">Зареждане...</div>`
  } else if (state.tournamentsErrorText) {
    body = `<div style="min-height:320px;display:flex;align-items:center;justify-content:center;color:#fecaca;font-size:14px;font-weight:800;text-align:center;padding:20px;">${escapeHtml(state.tournamentsErrorText)}</div>`
  } else if (state.tournaments.length === 0) {
    body = `
      <div style="min-height:320px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;text-align:center;padding:20px;">
        <div style="font-size:17px;font-weight:900;color:#ffffff;">Все още няма активни турнири.</div>
        <div style="font-size:13px;color:rgba(255,255,255,0.55);max-width:360px;">Създай турнир, покани приятели и се състезавайте за наградния фонд.</div>
        <button type="button" data-tournament-create-open="1" style="
          margin-top:6px;height:40px;padding:0 20px;border:0;border-radius:8px;
          background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;
          font-size:13px;font-weight:900;cursor:pointer;
        ">Създай турнир</button>
      </div>
    `
  } else {
    body = `
      <div class="tournaments-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px;">
        ${state.tournaments.map(renderTournamentCard).join('')}
      </div>
    `
  }

  return `
    <section style="padding:0 4px;">
      ${howItWorksBar}
      ${header}
      ${filters}
      ${renderIncomingInvitesSection(state)}
      ${body}
      ${state.tournamentCreatePopupOpen ? renderTournamentCreatePopup(state) : ''}
    </section>
  `
}

// ─── Светъл мобилен списък (телефон, регистриран) ────────────────────────
// Същите данни, атрибути и действия като тъмния списък по-горе — различна е
// само визията (обща светла мобилна рамка). Desktop/таблет ползват тъмния.

const LIGHT_TOURNAMENTS_TITLE_ICON_URL = '/assets/lobby-mobile/icon-tournaments.webp'
const LIGHT_TOURNAMENTS_ICON_DIR = '/assets/lobby-mobile/icons'
const LIGHT_CARD_STYLE = 'box-sizing:border-box;min-width:0;background:#FFFFFF;border:1px solid #E4E7EC;border-radius:12px;box-shadow:0 1px 2px rgba(16,24,40,0.05);'
const LIGHT_SECONDARY_BUTTON_STYLE = 'border:1px solid #D0D5DD;border-radius:8px;background:#FFFFFF;color:#6941C6;font-family:inherit;font-weight:800;cursor:pointer;'
const LIGHT_DANGER_SECONDARY_BUTTON_STYLE = 'border:1px solid #FECDCA;border-radius:8px;background:#FFFFFF;color:#B42318;font-family:inherit;font-weight:800;cursor:pointer;'
const LIGHT_ERROR_BOX_STYLE = 'padding:9px 12px;border:1px solid #FECDCA;background:#FEF3F2;border-radius:8px;color:#B42318;font-size:13px;font-weight:700;line-height:1.4;overflow-wrap:anywhere;'
// Светлите попъпи: backdrop със скрол, картата се побира в екрана
// (100dvh) с вътрешно скролване — и при отворена клавиатура.
const LIGHT_POPUP_BACKDROP_STYLE = 'position:fixed;inset:0;z-index:9500;background:rgba(16,24,40,0.45);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;overflow-y:auto;font-family:inherit;'
const LIGHT_POPUP_CARD_STYLE = 'background:#FFFFFF;border:1px solid #E4E7EC;border-radius:16px;box-shadow:0 20px 48px rgba(16,24,40,0.18);max-width:100%;max-height:92vh;max-height:calc(100dvh - 32px);overflow-y:auto;overscroll-behavior:contain;box-sizing:border-box;padding:20px;margin:auto;'
const LIGHT_POPUP_CLOSE_STYLE = 'width:36px;height:36px;flex:0 0 auto;border:0;border-radius:8px;background:#F2F4F7;color:#667085;font-family:inherit;font-size:20px;font-weight:700;line-height:1;cursor:pointer;'
const LIGHT_FIELD_LABEL_STYLE = 'font-size:13px;font-weight:700;color:#17233C;margin-bottom:6px;'
const LIGHT_INPUT_STYLE = 'width:100%;height:44px;box-sizing:border-box;padding:0 12px;background:#FFFFFF;border:1px solid #D0D5DD;border-radius:8px;color:#111827;font-family:inherit;font-size:16px;color-scheme:light;'
const LIGHT_CHOICE_LABEL_STYLE = 'flex:1;min-width:0;display:flex;align-items:center;justify-content:center;gap:6px;min-height:44px;padding:0 8px;box-sizing:border-box;border-radius:8px;border:1px solid #D0D5DD;background:#FFFFFF;cursor:pointer;font-size:14px;font-weight:700;color:#111827;text-align:center;'
const LIGHT_HINT_STYLE = 'margin-top:6px;font-size:12px;font-weight:600;line-height:1.45;color:#667085;'

function renderLightPopupButtons(cancelHtml: string, confirmHtml: string): string {
  return `<div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px;">${cancelHtml}${confirmHtml}</div>`
}

function renderLightTournamentsTitle(title: string): string {
  return `
    <div style="display:flex;align-items:center;gap:10px;min-width:0;">
      <img src="${LIGHT_TOURNAMENTS_TITLE_ICON_URL}" alt="" width="36" height="36" decoding="async" style="width:36px;height:36px;flex:0 0 auto;display:block;object-fit:contain;">
      <h1 style="margin:0;min-width:0;color:#17233C;font-size:22px;font-weight:800;line-height:1.15;">${escapeHtml(title)}</h1>
    </div>
  `
}

// Записване — зелен; В ход — виолетов (с точка); Завършен — сив;
// Отменен/технически проблем — червен. Текстът е t.statusLabel от сървъра.
function renderLightTournamentStatusChip(t: TournamentSummarySnapshot): string {
  const isActive = START_ACTIVE_STATUSES.has(t.status)
  const colors = t.status === 'open'
    ? { bg: '#ECFDF3', border: '#ABEFC6', color: '#067647' }
    : isActive
      ? { bg: '#F4F0FF', border: '#D9CCFF', color: '#6941C6' }
      : t.status === 'finished'
        ? { bg: '#F2F4F7', border: '#E4E7EC', color: '#475467' }
        : { bg: '#FEF3F2', border: '#FECDCA', color: '#B42318' }
  return `<span style="flex:0 0 auto;display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;box-sizing:border-box;border-radius:999px;border:1px solid ${colors.border};background:${colors.bg};color:${colors.color};font-size:12px;font-weight:800;white-space:nowrap;">${isActive ? '<span aria-hidden="true" style="width:6px;height:6px;border-radius:50%;background:#7950E8;"></span>' : ''}${escapeHtml(t.statusLabel)}</span>`
}

// 3D бутоните на светлия списък "Турнири" (само в data-tournaments-light).
// Основните: .lobby-violet-btn + общия по-изразен релеф (violet3dButton.ts,
// същият като в началното лоби) — глобалният клас остава непроменен. Фонът
// идва от класовете, затова inline стилът е без background. Вторичните:
// светла повърхност с лек долен ръб; активният филтър остава в светлолилаво
// (aria-pressed).
const LIGHT_PRIMARY_3D_BUTTON_STYLE = 'border:0;border-radius:8px;color:#FFFFFF;font-family:inherit;font-weight:800;cursor:pointer;'
const LIGHT_PRIMARY_3D_BUTTON_CLASS = `lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}`
const LIGHT_TOURNAMENTS_3D_CSS = `
  [data-tournaments-light="1"] .tournaments-3d-secondary {
    background:linear-gradient(180deg,#FFFFFF 0%,#F6F7FB 100%);
    box-shadow:inset 0 1px 0 #FFFFFF,0 2px 0 #D5D9E2,0 4px 10px rgba(16,24,40,0.08);
    transition:translate 0.1s ease,box-shadow 0.1s ease;
  }
  [data-tournaments-light="1"] .tournaments-3d-secondary[aria-pressed="true"] {
    background:linear-gradient(180deg,#F8F5FF 0%,#ECE5FF 100%);
    box-shadow:inset 0 1px 0 #FFFFFF,0 2px 0 #B9A6F3,0 4px 10px rgba(121,80,232,0.18);
  }
  [data-tournaments-light="1"] .tournaments-3d-secondary:active {
    translate:0 1px;
    box-shadow:inset 0 1px 2px rgba(16,24,40,0.1),0 1px 0 #D5D9E2,0 2px 4px rgba(16,24,40,0.06);
  }
  [data-tournaments-light="1"] .tournaments-3d-secondary[aria-pressed="true"]:active {
    box-shadow:inset 0 1px 2px rgba(121,80,232,0.18),0 1px 0 #B9A6F3,0 2px 4px rgba(121,80,232,0.12);
  }
`

function renderLightTournamentAvatar(displayName: string, avatarUrl: string | null, size: number): string {
  return `<span style="width:${size}px;height:${size}px;flex:0 0 auto;box-sizing:border-box;border-radius:8px;border:1px solid #E4E7EC;background:#F4F0FF;overflow:hidden;display:flex;align-items:center;justify-content:center;color:#7950E8;font-size:${Math.round(size * 0.45)}px;font-weight:800;">${avatarUrl ? `<img src="${escapeHtml(avatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;">` : escapeHtml(displayName.slice(0, 1).toUpperCase())}</span>`
}

function renderLightCoinAmount(amount: number): string {
  return `${formatAmount(amount)}<img src="${LIGHT_TOURNAMENTS_ICON_DIR}/icon-balance-coin.webp" alt="" width="14" height="14" style="width:14px;height:14px;display:block;object-fit:contain;">`
}

function renderLightTournamentStat(label: string, valueHtml: string, iconName: string | null = null): string {
  return `
    <div style="min-width:0;background:#F5F7FC;border-radius:8px;padding:8px 10px;display:grid;gap:3px;">
      <dt style="margin:0;min-width:0;display:flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:#667085;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${iconName ? `<img src="${LIGHT_TOURNAMENTS_ICON_DIR}/${iconName}.webp" alt="" width="16" height="16" style="width:16px;height:16px;display:block;object-fit:contain;flex:0 0 auto;">` : ''}${escapeHtml(label)}</dt>
      <dd style="margin:0;min-width:0;display:flex;align-items:center;gap:4px;font-size:14px;font-weight:800;color:#111827;white-space:nowrap;">${valueHtml}</dd>
    </div>
  `
}

const LIGHT_LOCK_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>'

function renderLightTournamentCard(t: TournamentSummarySnapshot): string {
  const ctaLabel = tournamentCardCtaLabel(t.status)
  // Отворен/течащ — основен бутон; приключил/отменен — вторичен.
  const isPrimaryCta = t.status === 'open' || START_ACTIVE_STATUSES.has(t.status)
  const fillExpiryBadge = t.status === 'open' && t.startMode === 'fill' && t.fillExpiresAt !== null
    ? `<div
        data-tournament-card-fill-expiry="1"
        data-tournament-id="${escapeHtml(t.tournamentId)}"
        data-fill-expires-at="${escapeHtml(t.fillExpiresAt)}"
        style="margin-left:auto;font-size:12px;font-weight:800;color:#B42318;white-space:nowrap;"
      ></div>`
    : ''
  return `
    <article style="${LIGHT_CARD_STYLE}padding:14px;display:grid;grid-template-columns:minmax(0,1fr);gap:12px;">
      <div style="display:flex;align-items:center;gap:10px;min-width:0;">
        <button
          type="button"
          data-tournament-card="${escapeHtml(t.tournamentId)}"
          aria-label="${escapeHtml(`${ctaLabel}: ${t.name}`)}"
          title="${escapeHtml(t.name)}"
          style="flex:1 1 auto;min-width:0;border:0;background:transparent;padding:0;font-family:inherit;color:#17233C;font-size:16px;font-weight:800;line-height:1.3;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;"
        >${escapeHtml(t.name)}</button>
        ${renderLightTournamentStatusChip(t)}
      </div>
      <div style="display:flex;align-items:center;gap:8px;min-width:0;margin-top:-4px;">
        ${renderLightTournamentAvatar(t.creator.displayName, t.creator.avatarUrl, 24)}
        <span style="min-width:0;font-size:13px;font-weight:600;color:#667085;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(t.creator.displayName)}${t.isMine ? ' (ти)' : ''}</span>
        ${t.requiresPassword ? `<span title="С парола" aria-label="С парола" style="margin-left:auto;flex:0 0 auto;display:flex;color:#667085;">${LIGHT_LOCK_ICON}</span>` : ''}
      </div>
      <dl style="margin:0;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:8px;">
        ${renderLightTournamentStat('Вход', renderLightCoinAmount(t.entryFee), 'icon-card-entry')}
        ${renderLightTournamentStat('Награден фонд', renderLightCoinAmount(t.prizePreview.prizePool), 'icon-tournaments')}
        ${renderLightTournamentStat('Играчи', `${t.confirmedEntriesCount} / ${t.playerCapacity}`)}
        ${renderLightTournamentStat('Отбори', `${t.completedTeamsCount} / ${t.playerCapacity / 2}`)}
      </dl>
      <div style="display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;min-width:0;font-size:13px;line-height:1.35;">
        <span style="min-width:0;color:#667085;font-weight:600;">Начало: <strong style="color:#111827;font-weight:800;">${escapeHtml(startModeLabel(t))}</strong></span>
        ${fillExpiryBadge}
      </div>
      <button
        type="button"
        data-tournament-card="${escapeHtml(t.tournamentId)}"
        aria-label="${escapeHtml(`${ctaLabel}: ${t.name}`)}"
        ${isPrimaryCta ? `class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}" ` : ''}style="${isPrimaryCta ? LIGHT_PRIMARY_3D_BUTTON_STYLE : LIGHT_SECONDARY_BUTTON_STYLE}width:100%;min-height:44px;font-size:14px;padding:0 12px;line-height:1.2;"
      >${escapeHtml(ctaLabel)}</button>
    </article>
  `
}

function renderLightIncomingInviteCard(invite: TournamentPartnerInviteSnapshot): string {
  const meta = [
    invite.entryFee !== undefined ? `${formatAmount(invite.entryFee)} вход` : null,
    formatInviteExpiryText(invite),
    invite.scheduledStartAt ? fmtLocalDateTime(invite.scheduledStartAt) : null,
  ].filter((value): value is string => value !== null)
  return `
    <article style="${LIGHT_CARD_STYLE}padding:12px;display:grid;grid-template-columns:minmax(0,1fr);gap:10px;">
      <div style="display:flex;align-items:center;gap:10px;min-width:0;">
        ${renderLightTournamentAvatar(invite.inviter.displayName, invite.inviter.avatarUrl, 36)}
        <div style="min-width:0;">
          <div style="font-size:14px;font-weight:800;color:#17233C;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(invite.inviter.displayName)} те кани</div>
          <div style="margin-top:2px;font-size:13px;font-weight:600;color:#667085;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(invite.tournamentName ?? 'Турнир')}</div>
        </div>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;">
        ${meta.map((text) => `<span style="height:24px;padding:0 8px;box-sizing:border-box;border-radius:999px;background:#F5F7FC;color:#667085;font-size:12px;font-weight:700;display:inline-flex;align-items:center;white-space:nowrap;">${escapeHtml(text)}</span>`).join('')}
      </div>
      <button type="button" data-tournament-card="${escapeHtml(invite.tournamentId)}" style="${LIGHT_SECONDARY_BUTTON_STYLE}width:100%;height:40px;font-size:14px;">Виж турнира</button>
    </article>
  `
}

function renderLightIncomingInvitesSection(state: LobbyScreenState): string {
  if (state.profile.profileId === null || state.tournamentPartnerInvites.length === 0) return ''
  return `
    <section style="display:grid;grid-template-columns:minmax(0,1fr);gap:10px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 2px;">
        <h2 style="margin:0;font-size:17px;font-weight:800;color:#17233C;">Покани към теб</h2>
        <span style="min-width:28px;height:24px;padding:0 9px;box-sizing:border-box;border-radius:999px;background:#ECFDF3;color:#067647;font-size:13px;font-weight:800;display:inline-flex;align-items:center;justify-content:center;">${formatAmount(state.tournamentPartnerInvites.length)}</span>
      </div>
      ${state.tournamentPartnerInvites.map(renderLightIncomingInviteCard).join('')}
    </section>
  `
}

function renderLightTournamentsFilterButton(filter: 'all' | 'mine', label: string, isActive: boolean): string {
  return `<button type="button" data-tournament-filter="${filter}" aria-pressed="${isActive ? 'true' : 'false'}" class="tournaments-3d-secondary" style="height:36px;padding:0 16px;box-sizing:border-box;border-radius:999px;border:1px solid ${isActive ? '#7950E8' : '#D0D5DD'};color:${isActive ? '#6941C6' : '#667085'};font-family:inherit;font-size:13px;font-weight:800;cursor:pointer;">${label}</button>`
}

function renderLightTournamentsStateBox(text: string, tone: 'normal' | 'error'): string {
  return `<div style="border:1px ${tone === 'error' ? 'solid #FECDCA' : 'dashed #D0D5DD'};border-radius:12px;background:${tone === 'error' ? '#FEF3F2' : '#FFFFFF'};color:${tone === 'error' ? '#B42318' : '#667085'};min-height:160px;display:flex;align-items:center;justify-content:center;text-align:center;padding:18px;font-size:14px;font-weight:700;line-height:1.45;">${escapeHtml(text)}</div>`
}

function renderLightTournamentsScreen(state: LobbyScreenState): string {
  const isMineFilter = state.tournamentsFilter === 'mine'

  let body: string
  if (state.tournamentsLoading) {
    body = renderLightTournamentsStateBox('Зареждане...', 'normal')
  } else if (state.tournamentsErrorText) {
    body = renderLightTournamentsStateBox(state.tournamentsErrorText, 'error')
  } else if (state.tournaments.length === 0) {
    body = `
      <div style="${LIGHT_CARD_STYLE}border-style:dashed;border-color:#D0D5DD;box-shadow:none;padding:24px 18px;display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center;">
        <img src="${LIGHT_TOURNAMENTS_TITLE_ICON_URL}" alt="" width="56" height="56" decoding="async" style="width:56px;height:56px;display:block;object-fit:contain;">
        <div style="font-size:17px;font-weight:800;color:#17233C;">${isMineFilter ? 'Все още не участваш в турнири.' : 'Все още няма активни турнири.'}</div>
        <div style="font-size:14px;font-weight:600;line-height:1.45;color:#667085;max-width:300px;">Създай турнир, покани приятели и се състезавайте за наградния фонд.</div>
        <button type="button" data-tournament-create-open="1" class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_3D_BUTTON_STYLE}margin-top:4px;height:44px;padding:0 20px;font-size:14px;">Създай турнир</button>
      </div>
    `
  } else {
    body = `
      <div style="display:grid;grid-template-columns:minmax(0,1fr);gap:12px;">
        ${state.tournaments.map(renderLightTournamentCard).join('')}
      </div>
    `
  }

  return `
    <section data-tournaments-light="1" style="display:grid;grid-template-columns:minmax(0,1fr);gap:14px;padding:6px 2px 8px;">
      <style>${LIGHT_TOURNAMENTS_3D_CSS}</style>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0;">
        ${renderLightTournamentsTitle('Турнири')}
        <button type="button" data-tournament-create-open="1" class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_3D_BUTTON_STYLE}flex:0 0 auto;height:40px;padding:0 14px;font-size:14px;white-space:nowrap;">+ Създай турнир</button>
      </div>
      <button type="button" data-tournament-how-it-works-open="1" class="tournaments-3d-secondary" style="width:100%;height:44px;box-sizing:border-box;display:flex;align-items:center;gap:10px;padding:0 12px;border:1px solid #E4E7EC;border-radius:8px;color:#17233C;font-family:inherit;font-size:14px;font-weight:700;text-align:left;cursor:pointer;">
        <span aria-hidden="true" style="width:22px;height:22px;flex:0 0 auto;border-radius:50%;background:#F4F0FF;color:#7950E8;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:800;">?</span>
        <span style="flex:1 1 auto;min-width:0;">Как работят турнирите?</span>
        <span aria-hidden="true" style="flex:0 0 auto;color:#98A2B3;font-size:20px;line-height:1;">›</span>
      </button>
      ${state.profile.profileId !== null ? `
        <div style="display:flex;gap:8px;">
          ${renderLightTournamentsFilterButton('all', 'Всички', !isMineFilter)}
          ${renderLightTournamentsFilterButton('mine', 'Моите', isMineFilter)}
        </div>
      ` : ''}
      ${renderLightIncomingInvitesSection(state)}
      ${body}
      ${state.tournamentCreatePopupOpen ? renderTournamentCreatePopup(state, true) : ''}
    </section>
  `
}

// ─── Popup "Създай турнир" ───────────────────────────────────────────────

function renderTournamentCreatePopup(state: LobbyScreenState, light = false): string {
  const defaultEntryFee = TOURNAMENT_ENTRY_FEE_OPTIONS[0]
  const defaultTeamCapacity = TOURNAMENT_TEAM_CAPACITY_OPTIONS[0]
  const preview = computePrizePreview(defaultEntryFee, defaultTeamCapacity * 2)
  const nowPlus30Min = new Date(Date.now() + 30 * 60 * 1000).toISOString()
  const defaultScheduled = isoToDatetimeLocalValue(nowPlus30Min)
  const defaultName = `Турнирът на ${state.profile.displayName || state.displayName || 'Играч'}`

  if (light) return renderLightTournamentCreatePopup(state, { defaultTeamCapacity, preview, defaultScheduled, defaultName })

  return `
    <div data-tournament-create-backdrop="1" style="position:fixed;inset:0;z-index:9500;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;padding:16px;overflow-y:auto;">
      <div style="background:#111118;border:1px solid rgba(212,165,32,0.4);border-radius:16px;width:440px;max-width:100%;padding:24px;box-shadow:0 8px 40px rgba(0,0,0,0.7);max-height:92vh;overflow-y:auto;box-sizing:border-box;">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:18px;">
          <div style="font-size:17px;font-weight:900;color:#d4a520;">Създай турнир</div>
          <button type="button" data-tournament-create-close="1" style="width:32px;height:32px;border:none;background:rgba(255,255,255,0.08);border-radius:7px;color:rgba(255,255,255,0.6);font-size:18px;font-weight:700;cursor:pointer;">×</button>
        </div>

        ${state.tournamentCreateErrorText ? `
          <div style="margin-bottom:14px;padding:10px 12px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:13px;font-weight:700;">${escapeHtml(state.tournamentCreateErrorText)}</div>
        ` : ''}

        <form data-tournament-create-form="1" style="display:flex;flex-direction:column;gap:14px;">
          <div>
            <div style="font-size:12px;color:rgba(255,255,255,0.5);margin-bottom:6px;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;">Име на турнира</div>
            <input type="text" name="name" value="${escapeHtml(defaultName)}" maxlength="40" style="width:100%;box-sizing:border-box;padding:10px 12px;background:#1a1a24;border:1px solid rgba(255,255,255,0.18);border-radius:8px;color:#fff;font-size:14px;">
          </div>

          <div>
            <div style="font-size:12px;color:rgba(255,255,255,0.5);margin-bottom:6px;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;">Брой отбори</div>
            <select name="teamCapacity" data-tournament-create-teamcapacity="1" style="width:100%;box-sizing:border-box;padding:10px 12px;background:#1a1a24;border:1px solid rgba(255,255,255,0.18);border-radius:8px;color:#fff;font-size:14px;color-scheme:dark;">
              ${TOURNAMENT_TEAM_CAPACITY_OPTIONS.map((teams) => `<option value="${teams}">${teams} отбора</option>`).join('')}
            </select>
          </div>

          <div>
            <div style="font-size:12px;color:rgba(255,255,255,0.5);margin-bottom:6px;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;">Вход на играч</div>
            <select name="entryFee" data-tournament-create-entryfee="1" style="width:100%;box-sizing:border-box;padding:10px 12px;background:#1a1a24;border:1px solid rgba(255,255,255,0.18);border-radius:8px;color:#fff;font-size:14px;color-scheme:dark;">
              ${TOURNAMENT_ENTRY_FEE_OPTIONS.map((fee) => `<option value="${fee}">${formatAmount(fee)} жълтици</option>`).join('')}
            </select>
          </div>

          <div data-tournament-create-preview="1" style="background:rgba(212,165,32,0.06);border:1px solid rgba(212,165,32,0.24);border-radius:8px;padding:12px;font-size:12px;color:rgba(255,255,255,0.75);display:grid;gap:4px;">
            <div style="display:flex;justify-content:space-between;" data-preview-participants><span>Участници</span><span style="font-weight:800;">${defaultTeamCapacity * 2}</span></div>
            <div style="display:flex;justify-content:space-between;" data-preview-total><span>Общо входове</span><span style="font-weight:800;">${formatAmount(preview.totalEntryFees)}</span></div>
            <div style="display:flex;justify-content:space-between;" data-preview-fee><span>Системна такса (20%)</span><span style="font-weight:800;">${formatAmount(preview.systemFee)}</span></div>
            <div style="display:flex;justify-content:space-between;color:#d4a520;" data-preview-pool><span>Награден фонд</span><span style="font-weight:900;">${formatAmount(preview.prizePool)}</span></div>
            <div style="display:flex;justify-content:space-between;" data-preview-first><span>Първи отбор (65%)</span><span style="font-weight:800;">${formatAmount(preview.firstTeamPrize)}</span></div>
            <div style="display:flex;justify-content:space-between;" data-preview-second><span>Втори отбор (35%)</span><span style="font-weight:800;">${formatAmount(preview.secondTeamPrize)}</span></div>
          </div>

          <div>
            <div style="font-size:12px;color:rgba(255,255,255,0.5);margin-bottom:6px;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;">Видимост</div>
            <div style="display:flex;gap:8px;">
              <label style="flex:1;display:flex;align-items:center;justify-content:center;gap:6px;height:38px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);cursor:pointer;font-size:13px;color:rgba(255,255,255,0.8);">
                <input type="radio" name="visibility" value="public" checked style="accent-color:#d4a520;">
                Публичен
              </label>
              <label style="flex:1;display:flex;align-items:center;justify-content:center;gap:6px;height:38px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);cursor:pointer;font-size:13px;color:rgba(255,255,255,0.8);">
                <input type="radio" name="visibility" value="password" style="accent-color:#d4a520;">
                С парола
              </label>
            </div>
          </div>

          <div data-tournament-create-password-field="1" style="display:none;">
            <div style="font-size:12px;color:rgba(255,255,255,0.5);margin-bottom:6px;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;">Парола (4-32 знака)</div>
            <input type="password" name="password" minlength="4" maxlength="32" style="width:100%;box-sizing:border-box;padding:10px 12px;background:#1a1a24;border:1px solid rgba(255,255,255,0.18);border-radius:8px;color:#fff;font-size:14px;">
          </div>

          <div>
            <div style="font-size:12px;color:rgba(255,255,255,0.5);margin-bottom:6px;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;">Начало</div>
            <div style="display:flex;gap:8px;">
              <label style="flex:1;display:flex;align-items:center;justify-content:center;gap:6px;height:38px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);cursor:pointer;font-size:13px;color:rgba(255,255,255,0.8);">
                <input type="radio" name="startMode" value="fill" checked style="accent-color:#d4a520;">
                При запълване
              </label>
              <label style="flex:1;display:flex;align-items:center;justify-content:center;gap:6px;height:38px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);cursor:pointer;font-size:13px;color:rgba(255,255,255,0.8);">
                <input type="radio" name="startMode" value="scheduled" style="accent-color:#d4a520;">
                Насрочен старт
              </label>
            </div>
          </div>

          <div data-tournament-create-fill-field="1" style="display:block;background:rgba(212,165,32,0.06);border:1px solid rgba(212,165,32,0.22);border-radius:8px;padding:10px 12px;font-size:12px;line-height:1.5;color:rgba(255,255,255,0.7);">
            Турнирът ще бъде активен до 1 час. Ако не се запълни, всички входни такси ще бъдат възстановени.
          </div>

          <div data-tournament-create-scheduled-field="1" style="display:none;">
            <div style="font-size:12px;color:rgba(255,255,255,0.5);margin-bottom:6px;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;">Дата и час (местно време)</div>
            <input type="datetime-local" name="scheduledStartAt" value="${defaultScheduled}" style="width:100%;box-sizing:border-box;padding:10px 12px;background:#1a1a24;border:1px solid rgba(255,255,255,0.18);border-radius:8px;color:#fff;font-size:14px;color-scheme:dark;">
            <div style="margin-top:4px;font-size:11px;color:rgba(255,255,255,0.4);">Между 30 минути и 7 дни от сега.</div>
          </div>

          <div>
            <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:rgba(255,255,255,0.8);cursor:pointer;">
              <input type="checkbox" name="shuffleEnabled" value="1" style="accent-color:#d4a520;width:16px;height:16px;">
              С разбъркване
            </label>
            <div style="margin-top:4px;font-size:11px;color:rgba(255,255,255,0.4);">Участниците се записват поотделно и се разпределят на случаен принцип в отбори точно преди старта.</div>
          </div>

          <button type="submit" ${state.tournamentCreateBusy ? 'disabled' : ''} style="
            margin-top:4px;height:42px;border:0;border-radius:8px;
            background:${state.tournamentCreateBusy ? 'rgba(212,165,32,0.35)' : 'linear-gradient(180deg,#f4c95b 0%,#c98f13 100%)'};
            color:#080808;font-size:14px;font-weight:900;cursor:${state.tournamentCreateBusy ? 'default' : 'pointer'};
          ">${state.tournamentCreateBusy ? 'Създаване...' : 'Създай турнир'}</button>
        </form>
      </div>
    </div>
  `
}

// Светъл вариант (телефон, регистриран) — същата форма: имена на полетата,
// data-* атрибути, опции, стойности по подразбиране и редовете
// data-preview-* (span:last-child се обновява от renderLobbyScreen).
function renderLightTournamentCreatePopup(
  state: LobbyScreenState,
  defaults: { defaultTeamCapacity: number; preview: ReturnType<typeof computePrizePreview>; defaultScheduled: string; defaultName: string },
): string {
  const { defaultTeamCapacity, preview, defaultScheduled, defaultName } = defaults
  const label = (text: string): string => `<div style="${LIGHT_FIELD_LABEL_STYLE}">${text}</div>`
  const previewRow = (attr: string, text: string, value: string, accent = false): string =>
    `<div style="display:flex;justify-content:space-between;gap:10px;${accent ? 'color:#6941C6;' : ''}" ${attr}><span>${text}</span><span style="font-weight:800;color:${accent ? '#6941C6' : '#111827'};">${value}</span></div>`
  return `
    <div data-tournament-create-backdrop="1" style="${LIGHT_POPUP_BACKDROP_STYLE}">
      <div data-tournament-create-light="1" style="${LIGHT_POPUP_CARD_STYLE}width:440px;">
        <style>
          [data-tournament-create-light="1"] label:has(input[type="radio"]:checked){border-color:#7950E8 !important;background:#F4F0FF !important;color:#6941C6 !important;}
          [data-tournament-create-light="1"] input:not([type="radio"]):not([type="checkbox"]):focus,[data-tournament-create-light="1"] select:focus{outline:none;border-color:#7950E8 !important;box-shadow:0 0 0 3px rgba(121,80,232,0.16);}
        </style>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:16px;">
          <div style="font-size:18px;font-weight:800;color:#17233C;">Създай турнир</div>
          <button type="button" data-tournament-create-close="1" aria-label="Затвори" style="${LIGHT_POPUP_CLOSE_STYLE}">×</button>
        </div>

        ${state.tournamentCreateErrorText ? `
          <div role="alert" style="${LIGHT_ERROR_BOX_STYLE}margin-bottom:14px;">${escapeHtml(state.tournamentCreateErrorText)}</div>
        ` : ''}

        <form data-tournament-create-form="1" style="display:flex;flex-direction:column;gap:14px;">
          <div>
            ${label('Име на турнира')}
            <input type="text" name="name" value="${escapeHtml(defaultName)}" maxlength="40" style="${LIGHT_INPUT_STYLE}">
          </div>

          <div>
            ${label('Брой отбори')}
            <select name="teamCapacity" data-tournament-create-teamcapacity="1" style="${LIGHT_INPUT_STYLE}">
              ${TOURNAMENT_TEAM_CAPACITY_OPTIONS.map((teams) => `<option value="${teams}">${teams} отбора</option>`).join('')}
            </select>
          </div>

          <div>
            ${label('Вход на играч')}
            <select name="entryFee" data-tournament-create-entryfee="1" style="${LIGHT_INPUT_STYLE}">
              ${TOURNAMENT_ENTRY_FEE_OPTIONS.map((fee) => `<option value="${fee}">${formatAmount(fee)} жълтици</option>`).join('')}
            </select>
          </div>

          <div data-tournament-create-preview="1" style="background:#F5F7FC;border:1px solid #E4E7EC;border-radius:8px;padding:12px;font-size:13px;font-weight:600;color:#667085;display:grid;gap:6px;">
            ${previewRow('data-preview-participants', 'Участници', String(defaultTeamCapacity * 2))}
            ${previewRow('data-preview-total', 'Общо входове', formatAmount(preview.totalEntryFees))}
            ${previewRow('data-preview-fee', 'Системна такса (20%)', formatAmount(preview.systemFee))}
            ${previewRow('data-preview-pool', 'Награден фонд', formatAmount(preview.prizePool), true)}
            ${previewRow('data-preview-first', 'Първи отбор (65%)', formatAmount(preview.firstTeamPrize))}
            ${previewRow('data-preview-second', 'Втори отбор (35%)', formatAmount(preview.secondTeamPrize))}
          </div>

          <div>
            ${label('Видимост')}
            <div style="display:flex;gap:8px;">
              <label style="${LIGHT_CHOICE_LABEL_STYLE}">
                <input type="radio" name="visibility" value="public" checked style="accent-color:#7950E8;">
                Публичен
              </label>
              <label style="${LIGHT_CHOICE_LABEL_STYLE}">
                <input type="radio" name="visibility" value="password" style="accent-color:#7950E8;">
                С парола
              </label>
            </div>
          </div>

          <div data-tournament-create-password-field="1" style="display:none;">
            ${label('Парола (4-32 знака)')}
            <input type="password" name="password" minlength="4" maxlength="32" style="${LIGHT_INPUT_STYLE}">
          </div>

          <div>
            ${label('Начало')}
            <div style="display:flex;gap:8px;">
              <label style="${LIGHT_CHOICE_LABEL_STYLE}">
                <input type="radio" name="startMode" value="fill" checked style="accent-color:#7950E8;">
                При запълване
              </label>
              <label style="${LIGHT_CHOICE_LABEL_STYLE}">
                <input type="radio" name="startMode" value="scheduled" style="accent-color:#7950E8;">
                Насрочен старт
              </label>
            </div>
          </div>

          <div data-tournament-create-fill-field="1" style="display:block;background:#F4F0FF;border:1px solid #E9E2FF;border-radius:8px;padding:10px 12px;font-size:13px;font-weight:600;line-height:1.5;color:#111827;">
            Турнирът ще бъде активен до 1 час. Ако не се запълни, всички входни такси ще бъдат възстановени.
          </div>

          <div data-tournament-create-scheduled-field="1" style="display:none;">
            ${label('Дата и час (местно време)')}
            <input type="datetime-local" name="scheduledStartAt" value="${defaultScheduled}" style="${LIGHT_INPUT_STYLE}">
            <div style="${LIGHT_HINT_STYLE}">Между 30 минути и 7 дни от сега.</div>
          </div>

          <div>
            <label style="display:flex;align-items:center;gap:10px;font-size:14px;font-weight:700;color:#111827;cursor:pointer;">
              <input type="checkbox" name="shuffleEnabled" value="1" style="accent-color:#7950E8;width:18px;height:18px;margin:0;">
              С разбъркване
            </label>
            <div style="${LIGHT_HINT_STYLE}">Участниците се записват поотделно и се разпределят на случаен принцип в отбори точно преди старта.</div>
          </div>

          <button type="submit" ${state.tournamentCreateBusy ? 'disabled' : ''} class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_3D_BUTTON_STYLE}margin-top:4px;height:46px;font-size:15px;${state.tournamentCreateBusy ? 'background:#B9A6F3;cursor:default;' : ''}">${state.tournamentCreateBusy ? 'Създаване...' : 'Създай турнир'}</button>
        </form>
      </div>
    </div>
  `
}

// ─── Детайли на турнир ────────────────────────────────────────────────────

// Огледало на server round ladder-а (round_of_16/quarterfinal/semifinal/final).
function tournamentRoundTypeLabel(roundType: string): string {
  if (roundType === 'round_of_16') return 'Осминафинал'
  if (roundType === 'quarterfinal') return 'Четвъртфинал'
  if (roundType === 'final') return 'Финал'
  return 'Полуфинал'
}

function renderTournamentMatchAssignmentCallout(t: TournamentDetailSnapshot, light = false): string {
  const assignment = t.myActiveMatch
  if (assignment === null) return ''
  const heading = assignment.roundType === 'final'
    ? 'Финалната ти маса е готова.'
    : `${tournamentRoundTypeLabel(assignment.roundType)}ната ти маса е готова.`
  const token = assignment.reconnectToken ?? ''
  if (light) {
    return `
      <div style="border:1px solid #ABEFC6;background:#ECFDF3;border-radius:12px;padding:12px 14px;display:grid;grid-template-columns:minmax(0,1fr);gap:10px;">
        <div style="min-width:0;">
          <div style="font-size:15px;font-weight:800;color:#067647;">${heading}</div>
          <div style="font-size:13px;font-weight:600;color:#667085;margin-top:3px;overflow-wrap:anywhere;">${escapeHtml(t.name)}</div>
        </div>
        <button type="button" data-tournament-enter-active-match="1" data-room-id="${escapeHtml(assignment.roomId)}" data-reconnect-token="${escapeHtml(token)}" ${token ? `class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}"` : 'disabled'} style="${token ? LIGHT_PRIMARY_3D_BUTTON_STYLE : 'border:0;border-radius:8px;background:#F2F4F7;color:#667085;font-family:inherit;font-weight:800;cursor:default;'}width:100%;height:44px;font-size:14px;">Продължи играта</button>
      </div>
    `
  }
  return `
    <div style="border:1px solid rgba(34,197,94,0.45);background:rgba(20,83,45,0.28);border-radius:10px;padding:12px 14px;margin-bottom:16px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
      <div>
        <div style="font-size:14px;font-weight:900;color:#dcfce7;">${heading}</div>
        <div style="font-size:12px;font-weight:700;color:rgba(220,252,231,0.72);margin-top:3px;">${escapeHtml(t.name)}</div>
      </div>
      <button type="button" data-tournament-enter-active-match="1" data-room-id="${escapeHtml(assignment.roomId)}" data-reconnect-token="${escapeHtml(token)}" ${token ? '' : 'disabled'} style="height:38px;border:0;border-radius:8px;padding:0 14px;background:${token ? 'linear-gradient(180deg,#f4c95b 0%,#c98f13 100%)' : 'rgba(255,255,255,0.12)'};color:${token ? '#080808' : 'rgba(255,255,255,0.45)'};font-size:13px;font-weight:900;cursor:${token ? 'pointer' : 'default'};">Продължи играта</button>
    </div>
  `
}

// Намира match записа за даден кръг (напр. финала) в t.rounds — server-
// authoritative данните вече идват с DTO-то (rounds полето не е премахнато,
// само публичната "Турнирна схема" визуализация, виж
// fix(tournaments): remove public bracket section), затова е безопасно да се
// ползва вътрешно тук, без да се връща премахнатата bracket секция.
function findRoundMatch(
  t: TournamentDetailSnapshot,
  roundType: string,
): TournamentDetailSnapshot['rounds'][number]['matches'][number] | null {
  const round = t.rounds.find((r) => r.roundType === roundType)
  return round?.matches[0] ?? null
}

// Намира completed мача, в който отборът на viewer-а е загубил (за
// "Отпаднахте на <кръг> със служебна загуба" callout-а, §3/§7 в task
// spec-а) — t.myTeam остава resolve-нат дори след elimination (виж
// selectEntriesForTeamStatement коментара в tournamentCoordinator.ts).
function findMyEliminationMatch(
  t: TournamentDetailSnapshot,
): { match: TournamentDetailSnapshot['rounds'][number]['matches'][number]; roundType: string } | null {
  if (t.myTeam === null) return null
  const myTeamId = t.myTeam.teamId
  for (const round of t.rounds) {
    for (const match of round.matches) {
      if (match.status !== 'completed') continue
      if (match.teamAId !== myTeamId && match.teamBId !== myTeamId) continue
      if (match.winnerTeamId === myTeamId) continue
      return { match, roundType: round.roundType }
    }
  }
  return null
}

// Личен callout за служебно отпаднал отбор (§3.6 в task spec-а) — за разлика
// от renderTournamentFinalSummary (показва се само след като целият турнир
// приключи), този се показва веднага щом viewer.myPlacement стане
// 'eliminated', докато турнирът е още в ход (другите мачове продължават).
function renderTournamentWalkoverEliminationCallout(t: TournamentDetailSnapshot, light = false): string {
  if (t.viewer.myPlacement !== 'eliminated' || t.status === 'finished') return ''
  const elimination = findMyEliminationMatch(t)
  if (elimination === null || elimination.match.resultKind !== 'walkover' || elimination.roundType === 'final') {
    return ''
  }
  const roundLabel = tournamentRoundTypeLabel(elimination.roundType).toLowerCase()
  if (light) {
    return `
      <div style="border:1px solid #FECDCA;background:#FEF3F2;border-radius:12px;padding:14px;">
        <div style="font-size:14px;font-weight:800;line-height:1.45;color:#B42318;">Отпаднахте на ${escapeHtml(roundLabel)} със служебна загуба.</div>
      </div>
    `
  }
  return `
    <div style="background:#0d0d0d;border:1px solid rgba(248,113,113,0.32);border-radius:10px;padding:16px;margin-bottom:20px;">
      <div style="font-size:13px;font-weight:800;color:#fca5a5;">Отпаднахте на ${escapeHtml(roundLabel)} със служебна загуба.</div>
    </div>
  `
}

function renderTournamentFinalSummary(t: TournamentDetailSnapshot, light = false): string {
  const hasFinalWinner = t.championTeamId !== null || t.runnerUpTeamId !== null
  if (!hasFinalWinner && t.status !== 'finished') return ''
  const championTeam = t.championTeamId !== null
    ? t.teams.find((team) => team.teamId === t.championTeamId) ?? null
    : null
  const runnerUpTeam = t.runnerUpTeamId !== null
    ? t.teams.find((team) => team.teamId === t.runnerUpTeamId) ?? null
    : null
  // "Победител: Отбор <X> — <Играч 1> и <Играч 2>" (§10 в "scheduled shuffle
  // timing" task spec-а) — reuse-ва СЪЩИЯ label map, ползван за ОТБОРИ
  // секцията (buildTournamentTeamLabelMap, positional по t.teams[], което е
  // стабилният persisted ред, виж коментара там). Работи еднакво за normal
  // и shuffle турнири — и в двата случая championTeamId/t.teams идват от
  // persisted DB данни, никога от entrant/registration order.
  const labelMap = buildTournamentTeamLabelMap(t.teams)
  const teamNames = (team: typeof championTeam): string => {
    if (team === null || team.members.length === 0) return 'Отбор'
    const label = labelMap.get(team.teamId)
    const members = team.members.map((member) => member.displayName).join(' и ')
    return label ? `${label} — ${members}` : members
  }
  // Финалът, решен служебно (§4/§5 в task spec-а), използва различен личен
  // текст ("Шампиони! Спечелихте финала служебно." / "Финалисти. Загубихте
  // финала служебно."), но наградната сума остава изведена по същия начин.
  const finalMatch = findRoundMatch(t, 'final')
  const finalWasWalkover = finalMatch?.resultKind === 'walkover'
  const placementText =
    t.viewer.myPlacement === 'champion'
      ? finalWasWalkover
        ? `Шампиони! Спечелихте финала служебно. Награда: ${formatAmount(t.viewer.myPrizeAmount ?? 0)}.`
        : `Ти си шампион. Награда: ${formatAmount(t.viewer.myPrizeAmount ?? 0)}.`
      : t.viewer.myPlacement === 'runner_up'
        ? finalWasWalkover
          ? `Финалисти. Загубихте финала служебно. Награда: ${formatAmount(t.viewer.myPrizeAmount ?? 0)}.`
          : `Ти си на второ място. Награда: ${formatAmount(t.viewer.myPrizeAmount ?? 0)}.`
        : t.viewer.myPlacement === 'eliminated'
          ? 'Твоят отбор отпадна преди финала.'
          : ''
  if (light) {
    const row = (text: string, value: string, valueColor: string, valueWeight = 800): string =>
      `<div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px;"><span style="min-width:0;overflow-wrap:anywhere;">${text}</span><span style="flex:0 0 auto;font-weight:${valueWeight};color:${valueColor};white-space:nowrap;">${value}</span></div>`
    return `
      <div style="${LIGHT_CARD_STYLE}padding:14px;">
        <div style="font-size:12px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:#6941C6;margin-bottom:10px;">Финал</div>
        ${t.settlementState === 'settled' ? `
          <div style="display:grid;gap:8px;font-size:14px;font-weight:600;line-height:1.4;color:#111827;">
            ${row(`Победител: ${escapeHtml(teamNames(championTeam))}`, formatAmount(t.prizePreview.firstTeamPrize), '#067647', 900)}
            ${row(`Второ място: ${escapeHtml(teamNames(runnerUpTeam))}`, formatAmount(t.prizePreview.secondTeamPrize), '#B54708', 900)}
            ${row('<span style="color:#667085;">На играч в шампионския отбор</span>', formatAmount(t.prizePreview.firstPlayerPrize), '#111827')}
            ${row('<span style="color:#667085;">На играч във втория отбор</span>', formatAmount(t.prizePreview.secondPlayerPrize), '#111827')}
            ${placementText ? `<div style="margin-top:4px;padding:10px 12px;border-radius:8px;background:#F4F0FF;color:#17233C;font-weight:800;">${escapeHtml(placementText)}</div>` : ''}
          </div>
        ` : `
          <div style="font-size:14px;font-weight:600;line-height:1.45;color:#667085;">Наградите се обработват. Турнирът ще се появи в последните завършили, когато settlement-ът приключи.</div>
        `}
      </div>
    `
  }
  return `
    <div style="background:#0d0d0d;border:1px solid rgba(212,165,32,0.34);border-radius:10px;padding:16px;margin-bottom:20px;">
      <div style="font-size:12px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#d4a520;margin-bottom:10px;">Финал</div>
      ${t.settlementState === 'settled' ? `
        <div style="display:grid;gap:8px;font-size:13px;color:rgba(255,255,255,0.78);">
          <div style="display:flex;justify-content:space-between;gap:12px;"><span>Победител: ${escapeHtml(teamNames(championTeam))}</span><span style="font-weight:900;color:#86efac;">${formatAmount(t.prizePreview.firstTeamPrize)}</span></div>
          <div style="display:flex;justify-content:space-between;gap:12px;"><span>Второ място: ${escapeHtml(teamNames(runnerUpTeam))}</span><span style="font-weight:900;color:#fde68a;">${formatAmount(t.prizePreview.secondTeamPrize)}</span></div>
          <div style="display:flex;justify-content:space-between;gap:12px;"><span>На играч в шампионския отбор</span><span style="font-weight:800;">${formatAmount(t.prizePreview.firstPlayerPrize)}</span></div>
          <div style="display:flex;justify-content:space-between;gap:12px;"><span>На играч във втория отбор</span><span style="font-weight:800;">${formatAmount(t.prizePreview.secondPlayerPrize)}</span></div>
          ${placementText ? `<div style="margin-top:8px;color:#f8fafc;font-weight:900;">${escapeHtml(placementText)}</div>` : ''}
        </div>
      ` : `
        <div style="font-size:13px;line-height:1.45;color:rgba(255,255,255,0.72);">Наградите се обработват. Турнирът ще се появи в последните завършили, когато settlement-ът приключи.</div>
      `}
    </div>
  `
}

// Fill-mode timeout auto-cancel съобщение (виж §14 в task spec-а). cancelReason
// е free-form TEXT колона на сървъра (виж migration 20260730_001) — literal
// 'fill_mode_expired' е exact match на константата в tournamentScheduler.ts.
// refund confirmation-ът не изисква ново DTO поле: viewer.entryStatus вече
// съдържа 'refunded' след успешен fill-timeout cancel (виж
// updateEntryToRefundedByCancelStatement в tournamentEconomyStore.ts).
function renderTournamentFillTimeoutCancelledCallout(t: TournamentDetailSnapshot, light = false): string {
  if (t.status !== 'auto_cancelled' || t.cancelReason !== 'fill_mode_expired') return ''
  if (light) {
    return `
      <div style="border:1px solid #FECDCA;background:#FEF3F2;border-radius:12px;padding:14px;">
        <div style="font-size:14px;font-weight:800;color:#B42318;line-height:1.45;">Турнирът беше отменен, защото не се запълни в рамките на 1 час.</div>
        ${t.viewer.entryStatus === 'refunded' ? '<div style="margin-top:6px;font-size:13px;font-weight:600;color:#667085;">Входната ви такса беше възстановена.</div>' : ''}
      </div>
    `
  }
  return `
    <div style="border:1px solid rgba(248,113,113,0.36);background:rgba(127,29,29,0.16);border-radius:10px;padding:14px 16px;margin-bottom:20px;">
      <div style="font-size:13px;font-weight:800;color:#fca5a5;line-height:1.45;">Турнирът беше отменен, защото не се запълни в рамките на 1 час.</div>
      ${t.viewer.entryStatus === 'refunded' ? '<div style="margin-top:6px;font-size:12px;font-weight:700;color:rgba(255,255,255,0.68);">Входната ви такса беше възстановена.</div>' : ''}
    </div>
  `
}

// A-P буквите (TOURNAMENT_TEAM_SLOT_LETTERS) живеят в споделения
// tournaments/tournamentTeamLabels.ts — същият positional mapping се ползва и
// от изгледа "Турнирни срещи" (renderTournamentMatchesView.ts).

// Стабилна идентификация "Отбор A/B/C/D" — еднаква за двамата партньори, за
// refresh, reconnect, server restart и finished-tournament преглед. Чисто
// позиционен mapping (index в t.teams) — никакво пресортиране или seed_slot
// четене на клиента; цялата гаранция идва от сървъра.
//
// Server-side guarantee (виж selectTeamsForTournamentStatement в
// tournamentStore.ts, ползвана от buildTournamentDetailDto): за вече
// заключени/финализирани отбори (seed_slot NOT NULL) редът е ЗАДЪЛЖИТЕЛНО
// seed_slot ASC — единственият persisted, стабилен през restart/reconnect/
// refresh ordering, който реално отразява bracket позицията (seed_slot 1 ->
// Отбор A, seed_slot 2 -> Отбор Б, ...). created_at НЕ е достатъчен сам по
// себе си: SQLite CURRENT_TIMESTAMP е second-precision, а shuffle mode
// INSERT-ва всички нови locked отбори в рамките на една транзакция (често
// идентичен timestamp) — без explicit seed_slot ordering подредбата би
// паднала върху case-random team_id UUID tie-break. За все още-formirащи
// отбори (seed_slot IS NULL — normal-mode "Изчаква партньор" карти, или
// pre-shuffle individual entrants) редът остава старият created_at ASC,
// team_id ASC — непроменено, backward compatible поведение.
//
// buildTeamDtos/buildTournamentDetailDto подават t.teams[] directly, без
// собствено пресортиране — затова тази функция може безопасно да разчита
// изцяло на входния ред.

function buildTournamentTeamLabelMap(teams: TournamentDetailSnapshot['teams']): Map<string, string> {
  const map = new Map<string, string>()
  teams.forEach((team, index) => {
    const letter = TOURNAMENT_TEAM_SLOT_LETTERS[index] ?? String(index + 1)
    map.set(team.teamId, `Отбор ${letter}`)
  })
  return map
}

function renderTournamentTeamMemberChip(member: TournamentDetailSnapshot['teams'][number]['members'][number]): string {
  return `
    <div style="display:flex;align-items:center;gap:8px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.10);border-radius:8px;padding:7px 9px;min-width:0;">
      <span style="width:26px;height:26px;flex-shrink:0;border-radius:999px;overflow:hidden;background:#171717;display:flex;align-items:center;justify-content:center;color:#d4a520;font-size:11px;font-weight:900;">${member.avatarUrl ? `<img src="${escapeHtml(member.avatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;">` : escapeHtml(member.displayName.slice(0, 1).toUpperCase())}</span>
      <span style="font-size:12px;color:#fff;font-weight:800;overflow-wrap:anywhere;">${escapeHtml(member.displayName)}</span>
    </div>
  `
}

function renderLightTournamentTeamMemberRow(member: TournamentDetailSnapshot['teams'][number]['members'][number]): string {
  return `
    <div style="display:flex;align-items:center;gap:8px;min-width:0;background:#F5F7FC;border-radius:8px;padding:6px 8px;">
      ${renderLightTournamentAvatar(member.displayName, member.avatarUrl, 26)}
      <span title="${escapeHtml(member.displayName)}" style="min-width:0;font-size:14px;font-weight:700;color:#111827;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(member.displayName)}</span>
    </div>
  `
}

// Компактен moderation бутон в team card status row-а (§"UI — БУТОНИ В TEAM
// CARD" в task spec-а: "[ГОТОВ ОТБОР] [Отпиши отбор]" / "[ИЗЧАКВА ПАРТНЬОР]
// [Отпиши играч]") — render-ва се само когато t.viewer.canModerateTeams е
// true (creator/admin, docato турнирът е 'open'; frontend visibility не е
// security boundary, реалната проверка е server-side). flex-wrap + min-width:0
// пази компактността на 320px mobile width.
function renderTournamentTeamModerateButton(kind: 'team' | 'entry', targetId: string, light = false): string {
  const label = kind === 'team' ? 'Отпиши отбор' : 'Отпиши играч'
  const attr = kind === 'team' ? 'data-tournament-force-remove-team-open' : 'data-tournament-force-remove-entry-open'
  if (light) {
    return `<button type="button" ${attr}="${escapeHtml(targetId)}" style="${LIGHT_DANGER_SECONDARY_BUTTON_STYLE}flex-shrink:0;height:28px;padding:0 10px;border-radius:999px;font-size:12px;white-space:nowrap;">${label}</button>`
  }
  return `
    <button type="button" ${attr}="${escapeHtml(targetId)}" style="
      flex-shrink:0;height:22px;padding:0 8px;border-radius:999px;border:1px solid rgba(248,113,113,0.4);
      background:rgba(127,29,29,0.2);color:#fca5a5;font-size:10px;font-weight:900;cursor:pointer;
      white-space:nowrap;
    ">${label}</button>
  `
}

// Export-нат за regression теста checkTournamentSelfForceRemove.ts.
export function renderTournamentTeamCard(
  team: TournamentDetailSnapshot['teams'][number],
  label: string,
  canModerateTeams: boolean,
  viewerProfileId: string | null,
  light = false,
): string {
  const isComplete = team.status !== 'forming'
  // Moderation е само за ДРУГИ участници — за собствения отбор/запис viewer-ът
  // ползва „Откажи участие“ (сървърът връща cannot_force_remove_self).
  const viewerIsMember = viewerProfileId !== null && team.members.some((member) => member.profileId === viewerProfileId)
  const moderateButton = !canModerateTeams || viewerIsMember
    ? ''
    : isComplete
      ? renderTournamentTeamModerateButton('team', team.teamId, light)
      : team.members.length === 1
        ? renderTournamentTeamModerateButton('entry', team.members[0]!.entryId, light)
        : ''
  if (light) {
    return `
      <div style="border:1px solid ${isComplete ? '#ABEFC6' : '#E4E7EC'};border-radius:10px;background:#FFFFFF;padding:10px;display:grid;grid-template-columns:minmax(0,1fr);gap:8px;min-width:0;">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;min-width:0;">
          <span style="min-width:0;font-size:14px;font-weight:800;color:#6941C6;overflow-wrap:anywhere;">${escapeHtml(label)}</span>
          <span style="flex:0 0 auto;height:22px;padding:0 8px;box-sizing:border-box;display:inline-flex;align-items:center;border-radius:999px;font-size:11px;font-weight:800;${isComplete ? 'background:#ECFDF3;border:1px solid #ABEFC6;color:#067647;' : 'background:#F2F4F7;border:1px solid #E4E7EC;color:#475467;'}">${isComplete ? 'Готов отбор' : 'Изчаква партньор'}</span>
        </div>
        <div style="display:grid;grid-template-columns:minmax(0,1fr);gap:6px;">
          ${team.members.map((member) => renderLightTournamentTeamMemberRow(member)).join('')}
        </div>
        ${moderateButton ? `<div style="display:flex;justify-content:flex-end;">${moderateButton}</div>` : ''}
      </div>
    `
  }
  return `
    <div style="border:1px solid ${isComplete ? 'rgba(34,197,94,0.32)' : 'rgba(255,255,255,0.12)'};border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:8px;min-width:0;">
      <span style="font-size:12px;font-weight:900;color:#d4a520;overflow-wrap:anywhere;">${escapeHtml(label)}</span>
      <div style="display:flex;flex-wrap:wrap;gap:8px;">
        ${team.members.map(renderTournamentTeamMemberChip).join('')}
      </div>
      <div style="display:flex;align-items:center;flex-wrap:wrap;gap:6px;">
        <span style="font-size:10px;font-weight:900;text-transform:uppercase;letter-spacing:0.04em;color:${isComplete ? '#22c55e' : 'rgba(255,255,255,0.5)'};border:1px solid ${isComplete ? 'rgba(34,197,94,0.4)' : 'rgba(255,255,255,0.18)'};border-radius:999px;padding:2px 8px;">${isComplete ? 'Готов отбор' : 'Изчаква партньор'}</span>
        ${moderateButton}
      </div>
    </div>
  `
}

// Shuffle mode (§3/§11 в shuffle mode task spec-а): преди окончателното
// разбъркване (shuffleEnabled && !teamsShuffledAt) участниците се показват
// като индивидуални "Играч N — име" записи, не "Отбор" карти — предварителни
// двойки не съществуват сървърно (виж joinTournamentSoloAtomically
// isPendingShuffle клона), а всеки 1-member 'forming' team тук е точно един
// такъв individual entrant. Номерацията е само display-ред (t.teams[] идва
// ORDER BY created_at ASC от сървъра) — не влияе на бъдещото random pairing.
function renderTournamentPendingShuffleEntrantsList(t: TournamentDetailSnapshot, light = false): string {
  const entrants = t.teams.flatMap((team) => team.members)
  if (light) {
    if (entrants.length === 0) {
      return '<div style="font-size:14px;font-weight:600;color:#667085;">Все още няма записани участници.</div>'
    }
    return `
      <div style="display:grid;grid-template-columns:minmax(0,1fr);gap:6px;">
        ${entrants.map((member, index) => `
          <div style="display:flex;align-items:center;gap:8px;min-width:0;background:#F5F7FC;border-radius:8px;padding:8px 10px;">
            <span style="flex:0 0 auto;font-size:13px;font-weight:800;color:#6941C6;">Играч ${index + 1}</span>
            <span title="${escapeHtml(member.displayName)}" style="min-width:0;font-size:14px;font-weight:700;color:#111827;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">— ${escapeHtml(member.displayName)}</span>
          </div>
        `).join('')}
      </div>
    `
  }
  if (entrants.length === 0) {
    return '<div style="font-size:13px;color:rgba(255,255,255,0.4);font-style:italic;">Все още няма записани участници.</div>'
  }
  return `
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px;">
      ${entrants.map((member, index) => `
        <div style="border:1px solid rgba(255,255,255,0.12);border-radius:8px;padding:10px;display:flex;align-items:center;gap:8px;min-width:0;">
          <span style="font-size:12px;font-weight:900;color:#d4a520;flex-shrink:0;">Играч ${index + 1}</span>
          <span style="font-size:12px;color:#fff;font-weight:800;overflow-wrap:anywhere;">— ${escapeHtml(member.displayName)}</span>
        </div>
      `).join('')}
    </div>
  `
}

function renderTournamentTeamsList(t: TournamentDetailSnapshot, viewerProfileId: string | null, light = false): string {
  if (t.shuffleEnabled && t.teamsShuffledAt === null) {
    return renderTournamentPendingShuffleEntrantsList(t, light)
  }
  if (light) {
    if (t.teams.length === 0) {
      return '<div style="font-size:14px;font-weight:600;color:#667085;">Все още няма сформирани отбори.</div>'
    }
    const lightLabelMap = buildTournamentTeamLabelMap(t.teams)
    return `
      <div style="display:grid;grid-template-columns:minmax(0,1fr);gap:8px;">
        ${t.teams.map((team) => renderTournamentTeamCard(team, lightLabelMap.get(team.teamId) ?? '', t.viewer.canModerateTeams, viewerProfileId, true)).join('')}
      </div>
    `
  }
  if (t.teams.length === 0) {
    return '<div style="font-size:13px;color:rgba(255,255,255,0.4);font-style:italic;">Все още няма сформирани отбори.</div>'
  }
  const labelMap = buildTournamentTeamLabelMap(t.teams)
  return `
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px;">
      ${t.teams.map((team) => renderTournamentTeamCard(team, labelMap.get(team.teamId) ?? '', t.viewer.canModerateTeams, viewerProfileId)).join('')}
    </div>
  `
}

function formatTournamentInterRoundScore(scoreA: number | null, scoreB: number | null): string {
  return scoreA !== null && scoreB !== null ? `${scoreA} : ${scoreB}` : '0 : 0'
}

function formatTournamentTeamMemberNames(team: TournamentDetailSnapshot['teams'][number]): string {
  if (team.members.length === 0) return 'противника'
  return team.members.map((member) => member.displayName).join(' и ')
}

// Стилове на екраните между кръговете. Тъмните стойности са досегашните
// inline низове 1:1; светлите са за телефон (регистриран) в общата светла
// рамка. Структурата, текстовете и data-* атрибутите са общи.
type InterRoundPalette = {
  name: string
  headline: string
  headlinePlain: string
  sub: string
  subPlain: string
  noteTop: string
  note: string
  label: string
  labelLarge: string
  scoreRow: string
  pendingScoreRow: string
  status: string
  score: string
  pendingScore: string
  prepTitle: string
  countdownLabel: string
  countdown: string
  teamsGrid: string
}

const INTER_ROUND_DARK_PALETTE: InterRoundPalette = {
  name: 'font-size:13px;font-weight:900;text-transform:uppercase;color:#93c5fd;',
  headline: 'margin-top:8px;font-size:26px;font-weight:900;color:#22c55e;',
  headlinePlain: 'font-size:26px;font-weight:900;color:#22c55e;',
  sub: 'margin-top:6px;font-size:16px;font-weight:800;color:#dbeafe;',
  subPlain: 'font-size:16px;font-weight:900;color:#dbeafe;',
  noteTop: 'margin-top:6px;font-size:13px;line-height:1.45;color:rgba(255,255,255,0.6);',
  note: 'font-size:13px;line-height:1.45;color:rgba(255,255,255,0.68);',
  label: 'font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.45);',
  labelLarge: 'font-size:12px;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;color:rgba(255,255,255,0.45);',
  scoreRow: 'display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;border-top:1px solid rgba(255,255,255,0.08);padding-top:12px;',
  pendingScoreRow: 'display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;border-top:1px solid rgba(255,255,255,0.08);border-bottom:1px solid rgba(255,255,255,0.08);padding:12px 0;',
  status: 'margin-top:4px;font-size:13px;font-weight:800;color:rgba(255,255,255,0.76);',
  score: 'font-size:24px;font-weight:900;color:#ffffff;',
  pendingScore: 'font-size:28px;font-weight:900;color:#ffffff;',
  prepTitle: 'margin-top:8px;font-size:18px;font-weight:900;color:#ffffff;',
  countdownLabel: 'font-size:15px;font-weight:900;color:#ffffff;',
  countdown: 'margin-top:4px;font-size:44px;line-height:1;font-weight:900;color:#f4c95b;letter-spacing:0;',
  teamsGrid: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;',
}

const INTER_ROUND_LIGHT_PALETTE: InterRoundPalette = {
  name: 'font-size:13px;font-weight:800;text-transform:uppercase;letter-spacing:0.04em;line-height:1.35;color:#667085;overflow-wrap:anywhere;',
  headline: 'margin-top:8px;font-size:22px;font-weight:800;line-height:1.25;color:#17233C;overflow-wrap:anywhere;',
  headlinePlain: 'font-size:22px;font-weight:800;line-height:1.25;color:#17233C;overflow-wrap:anywhere;',
  sub: 'margin-top:6px;font-size:16px;font-weight:700;line-height:1.4;color:#111827;overflow-wrap:anywhere;',
  subPlain: 'font-size:16px;font-weight:700;line-height:1.4;color:#111827;overflow-wrap:anywhere;',
  noteTop: 'margin-top:6px;font-size:14px;font-weight:500;line-height:1.45;color:#667085;',
  note: 'font-size:14px;font-weight:500;line-height:1.45;color:#667085;',
  label: 'font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#667085;',
  labelLarge: 'font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#667085;',
  scoreRow: 'display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;border-top:1px solid #EAECF0;padding-top:12px;',
  pendingScoreRow: 'display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;border-top:1px solid #EAECF0;border-bottom:1px solid #EAECF0;padding:12px 0;',
  status: 'margin-top:4px;font-size:14px;font-weight:700;color:#111827;',
  score: 'font-size:24px;font-weight:800;color:#17233C;font-variant-numeric:tabular-nums;',
  pendingScore: 'font-size:28px;font-weight:800;color:#17233C;font-variant-numeric:tabular-nums;',
  prepTitle: 'margin-top:8px;font-size:18px;font-weight:800;color:#17233C;',
  countdownLabel: 'font-size:15px;font-weight:800;color:#17233C;',
  countdown: 'margin-top:4px;font-size:44px;line-height:1;font-weight:800;color:#7950E8;letter-spacing:0;font-variant-numeric:tabular-nums;',
  teamsGrid: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:8px;',
}

function renderTournamentInterRoundTeam(team: TournamentDetailSnapshot['teams'][number], label: string, light = false): string {
  if (light) {
    return `
      <div style="border:1px solid #EAECF0;border-radius:10px;padding:10px;min-width:0;background:#F5F7FC;text-align:left;">
        <div style="font-size:13px;font-weight:800;color:#6941C6;margin-bottom:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(label)}</div>
        <div style="display:grid;grid-template-columns:minmax(0,1fr);gap:6px;min-width:0;">
          ${team.members.map((member) => `
            <div style="display:flex;align-items:center;gap:8px;min-width:0;">
              ${renderLightTournamentAvatar(member.displayName, member.avatarUrl, 24)}
              <span title="${escapeHtml(member.displayName)}" style="min-width:0;font-size:14px;font-weight:700;color:#111827;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(member.displayName)}</span>
            </div>
          `).join('')}
        </div>
      </div>
    `
  }
  return `
    <div style="border:1px solid rgba(255,255,255,0.12);border-radius:8px;padding:10px;min-width:0;background:rgba(13,13,13,0.92);">
      <div style="font-size:12px;font-weight:900;color:#d4a520;margin-bottom:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(label)}</div>
      <div style="display:flex;flex-wrap:wrap;gap:7px;min-width:0;">
        ${team.members.map((member) => `
          <div style="display:flex;align-items:center;gap:6px;min-width:0;max-width:100%;">
            <span style="width:22px;height:22px;border-radius:999px;background:#151515;border:1px solid rgba(212,165,32,0.28);display:flex;align-items:center;justify-content:center;color:#d4a520;font-size:10px;font-weight:900;flex-shrink:0;overflow:hidden;">${member.avatarUrl ? `<img src="${escapeHtml(member.avatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;">` : escapeHtml(member.displayName.slice(0, 1).toUpperCase())}</span>
            <span style="font-size:12px;color:#fff;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;">${escapeHtml(member.displayName)}</span>
          </div>
        `).join('')}
      </div>
    </div>
  `
}

function renderTournamentInterRoundOverlay(content: string, marker = '', light = false): string {
  if (light) {
    // Светла рамка: височината = видимата зона между sticky хедъра (60px),
    // долната навигация (71px) и padding-а на <main> (2×12px) — картата е
    // центрирана в нея; по-високо съдържание просто удължава страницата
    // (без вътрешен скрол, за да не се скрие броячът).
    return `
      <section data-tournament-inter-round-overlay="1" ${marker} style="
        min-height:calc(100dvh - 155px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
        width:100%;
        box-sizing:border-box;
        display:flex;
        align-items:center;
        justify-content:center;
        padding:6px 2px 8px;
      ">
        <div style="
          width:100%;
          min-width:0;
          box-sizing:border-box;
          ${LIGHT_CARD_STYLE}
          padding:20px 16px;
          color:#111827;
          text-align:center;
        ">
          ${content}
        </div>
      </section>
    `
  }
  return `
    <section data-tournament-inter-round-overlay="1" ${marker} style="
      min-height:calc(100vh - 96px);
      width:100%;
      box-sizing:border-box;
      display:flex;
      align-items:center;
      justify-content:center;
      padding:16px;
      background:radial-gradient(circle at 50% 18%, rgba(34,197,94,0.16), transparent 30%), linear-gradient(180deg,#052013 0%,#07120d 54%,#050806 100%);
      font-family:Inter, system-ui, sans-serif;
    ">
      <div style="
        width:min(92vw, 620px);
        max-height:calc(100dvh - 118px);
        overflow:auto;
        box-sizing:border-box;
        border:1px solid rgba(212,165,32,0.32);
        border-radius:8px;
        padding:clamp(18px,3vw,26px);
        background:rgba(15,23,18,0.96);
        color:#f8fafc;
        box-shadow:0 24px 70px rgba(2,6,23,0.48);
        text-align:center;
      ">
        ${content}
      </div>
    </section>
  `
}

// Общ countdown блок (STATE B) — ползван и от dedicated STATE B renderer-а
// (driven by t.myActiveMatch), и от defensive completed-sibling клона тук
// долу (driven by myInterRoundWaiting, за race-а, при който myActiveMatch
// все още не е hydration-нал, виж коментара при resolveTournamentActiveMatchOpponentContext).
function renderTournamentInterRoundCountdownBlock(deadlineAt: string | null, remainingSeconds: number | null, light = false): string {
  const p = light ? INTER_ROUND_LIGHT_PALETTE : INTER_ROUND_DARK_PALETTE
  return `
    <div>
      <div style="${p.countdownLabel}">Следващият мач започва след</div>
      <div data-tournament-inter-round-countdown="1" data-attendance-deadline-at="${escapeHtml(deadlineAt ?? '')}" style="${p.countdown}">00:${String(remainingSeconds ?? 0).padStart(2, '0')}</div>
    </div>
  `
}

// STATE C: директният sibling слот все още не съществува като match row —
// dependency-based progression (§ задачата за inter-round UX): играчът вече
// е класиран, но bracket клонът, от който ще дойде бъдещият противник, все
// още не е стигнал дори до създаване на sibling мача (напр. чакаме SF2,
// докато QF4 все още не е завършил). Показва конкретния блокиращ мач
// (waiting.blockingMatch), НЕ generic "целия round още не е приключил" текст.
// Автоматично преминава към STATE A веднага щом sibling слотът се появи
// (следващият detail refetch/push вече ще върне waiting.sibling !== null).
function renderTournamentInterRoundBlockedScreen(t: TournamentDetailSnapshot, waiting: NonNullable<TournamentDetailSnapshot['myInterRoundWaiting']>, light = false): string {
  const p = light ? INTER_ROUND_LIGHT_PALETTE : INTER_ROUND_DARK_PALETTE
  const blocking = waiting.blockingMatch
  const labelMap = buildTournamentTeamLabelMap(t.teams)
  const nextRound = getTournamentRoundLabel(waiting.nextRoundType)
  if (blocking === null) {
    // Defensive: нито sibling, нито blockingMatch — теоретично само на
    // едно-tick race точно преди целевият мач да бъде създаден от
    // координатора (виж findBlockingMatchForBracketSlot коментара в
    // server/src/index.ts). Reassuring generic текст, не подвеждащото старо
    // "другият финалист разглежда резултата".
    return renderTournamentInterRoundOverlay(`
      <div data-tournament-inter-round-waiting="1" style="display:grid;gap:14px;">
        <div style="${p.name}">${escapeHtml(t.name)}</div>
        <div style="${p.headline}">Класирахте се за ${escapeHtml(nextRound.lowerDefinite)}!</div>
        <div style="${p.note}">Съперникът ви ще бъде определен съвсем скоро. Следващият ви мач ще започне автоматично.</div>
      </div>
    `, '', light)
  }
  const blockingRoundLabel = getTournamentRoundLabel(blocking.roundType)
  const currentRoundLabel = getTournamentRoundLabel(waiting.currentRoundType)
  const score = formatTournamentInterRoundScore(blocking.scoreA, blocking.scoreB)
  const statusText = blocking.status === 'awaiting_players'
    ? (blocking.progressLabel || 'Подготовка за старт')
    : (blocking.progressLabel || 'Играе се')
  return renderTournamentInterRoundOverlay(`
    <div data-tournament-inter-round-waiting="1" data-tournament-inter-round-blocked="1" style="display:grid;gap:14px;">
      <div>
        <div style="${p.name}">${escapeHtml(t.name)}</div>
        <div style="${p.headline}">Класирахте се за ${escapeHtml(nextRound.lowerDefinite)}!</div>
        <div style="${p.sub}">Другият ${escapeHtml(currentRoundLabel.lower)} още не е започнал. В момента се чака победителят от ${escapeHtml(blockingRoundLabel.lower)} ${blocking.roundIndex}.</div>
        <div style="${p.noteTop}">Може да се наложи да изчакате няколко минути. Следващият ви мач ще започне автоматично, когато съперникът ви бъде определен.</div>
      </div>
      <div>
        <div style="${p.label}margin-bottom:8px;">${escapeHtml(blockingRoundLabel.title)} ${blocking.roundIndex}</div>
        <div style="${p.teamsGrid}">
          ${renderTournamentInterRoundTeam(blocking.teamA, labelMap.get(blocking.teamA.teamId) ?? 'Отбор A', light)}
          ${renderTournamentInterRoundTeam(blocking.teamB, labelMap.get(blocking.teamB.teamId) ?? 'Отбор B', light)}
        </div>
      </div>
      <div style="${p.scoreRow}">
        <div>
          <div style="${p.label}">Статус</div>
          <div data-tournament-inter-round-status="1" data-match-id="${escapeHtml(blocking.matchId)}" style="${p.status}">${escapeHtml(statusText)}</div>
        </div>
        <div data-tournament-inter-round-score="1" data-match-id="${escapeHtml(blocking.matchId)}" style="${p.score}">${escapeHtml(score)}</div>
      </div>
    </div>
  `, '', light)
}

function renderTournamentInterRoundWaitingScreen(t: TournamentDetailSnapshot, light = false): string {
  const p = light ? INTER_ROUND_LIGHT_PALETTE : INTER_ROUND_DARK_PALETTE
  const waiting = t.myInterRoundWaiting
  if (waiting === null || waiting === undefined) return ''
  if (waiting.sibling === null) return renderTournamentInterRoundBlockedScreen(t, waiting, light)
  const labelMap = buildTournamentTeamLabelMap(t.teams)
  const sibling = waiting.sibling
  const score = formatTournamentInterRoundScore(sibling.scoreA, sibling.scoreB)
  const nextRound = getTournamentRoundLabel(waiting.nextRoundType)
  const opponentTeam = sibling.winnerTeamId !== null
    ? sibling.winnerTeamId === sibling.teamA.teamId ? sibling.teamA : sibling.teamB
    : null

  // STATE A: другата feeder маса (sibling) все още не е приключила — покажи
  // roster-а на двата отбора там (§ "roster → score" — една и съща подредба
  // на mobile и desktop) плюс live резултат, targeted DOM-patch-ван от
  // patchTournamentInterRoundSiblingDom при tournament_feeder_score_progress.
  if (sibling.status !== 'completed') {
    return renderTournamentInterRoundOverlay(`
      <div data-tournament-inter-round-waiting="1" style="display:grid;gap:14px;">
        <div>
          <div style="${p.name}">${escapeHtml(t.name)}</div>
          <div style="${p.headline}">Класирахте се за ${escapeHtml(nextRound.lowerDefinite)}!</div>
          <div style="${p.sub}">Изчаквате победителя от маса ${sibling.roundIndex}</div>
        </div>
        <div style="${p.teamsGrid}">
          ${renderTournamentInterRoundTeam(sibling.teamA, labelMap.get(sibling.teamA.teamId) ?? 'Отбор A', light)}
          ${renderTournamentInterRoundTeam(sibling.teamB, labelMap.get(sibling.teamB.teamId) ?? 'Отбор B', light)}
        </div>
        <div style="${p.scoreRow}">
          <div>
            <div style="${p.label}">Резултат</div>
            <div data-tournament-inter-round-status="1" data-match-id="${escapeHtml(sibling.matchId)}" style="${p.status}">${escapeHtml(sibling.progressLabel || 'Играе се')}</div>
          </div>
          <div data-tournament-inter-round-score="1" data-match-id="${escapeHtml(sibling.matchId)}" style="${p.score}">${escapeHtml(score)}</div>
        </div>
      </div>
    `, '', light)
  }

  // Defensive fallback: sibling вече е completed (нашият match е готов), но
  // t.myActiveMatch все още не е hydration-нал в тази конкретна detail
  // response (кратък сървърен race — виж buildMyInterRoundWaiting/
  // getAssignmentForProfile). Нормалният production път за "opponent known"
  // е renderTournamentInterRoundOpponentKnownScreen (driven by myActiveMatch,
  // виж renderTournamentDetailScreen) — тук просто ползваме генеричните
  // nextMatchStartAt/nextRoomId полета на myInterRoundWaiting самите, ако вече
  // са populate-нати, за да не увисне екранът на "pending" без нужда.
  if (waiting.nextMatchStartAt !== null) {
    const opponentLabel = opponentTeam !== null ? (labelMap.get(opponentTeam.teamId) ?? 'Противник') : 'Противник'
    const opponentNames = opponentTeam !== null ? formatTournamentTeamMemberNames(opponentTeam) : 'противника'
    const countdownOffsetMs = Date.parse(waiting.nextMatchStartAt) - Date.parse(waiting.serverNow)
    const countdownSeconds = Number.isFinite(countdownOffsetMs) ? Math.max(0, Math.ceil(countdownOffsetMs / 1000)) : null
    return renderTournamentInterRoundOverlay(`
      <div data-tournament-inter-round-waiting="1" style="display:grid;gap:14px;">
        <div>
          <div style="${p.name}">${escapeHtml(t.name)}</div>
          <div style="${p.headline}">Класирахте се за ${escapeHtml(nextRound.lowerDefinite)}!</div>
          <div style="${p.sub}">Ще играете срещу ${escapeHtml(opponentNames)} от маса ${sibling.roundIndex}</div>
        </div>
        ${opponentTeam !== null ? `<div>${renderTournamentInterRoundTeam(opponentTeam, opponentLabel, light)}</div>` : ''}
        ${renderTournamentInterRoundCountdownBlock(waiting.nextMatchStartAt, countdownSeconds, light)}
      </div>
    `, '', light)
  }

  return renderTournamentInterRoundOverlay(`
      <div data-tournament-inter-round-waiting="1" style="display:grid;gap:14px;">
        <div style="${p.name}">${escapeHtml(t.name)}</div>
        <div style="${p.prepTitle}">Подготвяме следващия ви мач</div>
        <div style="${p.note}">Победителят е определен. Може да се наложи да изчакате няколко минути — следващият ви мач ще започне автоматично.</div>
      </div>
    `, '', light)
}

// STATE B опира на t.myActiveMatch (не на myInterRoundWaiting, което вече е
// null на сървъра веднага щом myActiveMatch се появи — виж
// buildMyInterRoundWaiting-ния guard "if (... || myActiveMatch !== null)
// return null" в server/src/index.ts). Затова роster-ът/таблицата на
// противника се извличат от t.rounds+t.teams (винаги налични в detail DTO-то),
// не от sibling полето на waiting DTO-то.
function resolveTournamentActiveMatchOpponentContext(t: TournamentDetailSnapshot): {
  opponentTeam: TournamentDetailSnapshot['teams'][number] | null
  tableIndex: number | null
} {
  const assignment = t.myActiveMatch
  if (assignment === null) return { opponentTeam: null, tableIndex: null }
  const opponentTeam = t.teams.find((team) => team.teamId === assignment.opponentTeamId) ?? null
  const previousRoundType = getPreviousTournamentRoundType(assignment.roundType)
  const tableIndex = previousRoundType !== null
    ? t.rounds.find((round) => (
        round.roundType === previousRoundType &&
        round.matches.some((match) => match.teamAId === assignment.opponentTeamId || match.teamBId === assignment.opponentTeamId)
      ))?.roundIndex ?? null
    : null
  return { opponentTeam, tableIndex }
}

function renderTournamentInterRoundOpponentKnownScreen(t: TournamentDetailSnapshot, light = false): string {
  const p = light ? INTER_ROUND_LIGHT_PALETTE : INTER_ROUND_DARK_PALETTE
  const assignment = t.myActiveMatch
  if (assignment === null) return ''
  const nextRound = getTournamentRoundLabel(assignment.roundType)
  const { opponentTeam, tableIndex } = resolveTournamentActiveMatchOpponentContext(t)
  const labelMap = buildTournamentTeamLabelMap(t.teams)
  const opponentLabel = opponentTeam !== null ? (labelMap.get(opponentTeam.teamId) ?? 'Противник') : 'Противник'
  const opponentNames = opponentTeam !== null ? formatTournamentTeamMemberNames(opponentTeam) : 'противника'
  const countdownOffsetMs = assignment.attendanceDeadlineAt !== null
    ? Date.parse(assignment.attendanceDeadlineAt) - Date.now()
    : null
  const countdownSeconds = countdownOffsetMs !== null && Number.isFinite(countdownOffsetMs)
    ? Math.max(0, Math.ceil(countdownOffsetMs / 1000))
    : null
  return renderTournamentInterRoundOverlay(`
      <div data-tournament-inter-round-opponent-known="1" style="display:grid;gap:14px;">
        <div>
          <div style="${p.name}">${escapeHtml(t.name)}</div>
          <div style="${p.headline}">Класирахте се за ${escapeHtml(nextRound.lowerDefinite)}!</div>
          <div style="${p.sub}">Ще играете срещу ${escapeHtml(opponentNames)}${tableIndex !== null ? ` от маса ${tableIndex}` : ''}</div>
        </div>
        ${opponentTeam !== null ? `<div>${renderTournamentInterRoundTeam(opponentTeam, opponentLabel, light)}</div>` : ''}
        ${renderTournamentInterRoundCountdownBlock(assignment.attendanceDeadlineAt, countdownSeconds, light)}
      </div>
    `, '', light)
}

function renderTournamentInterRoundPendingScreen(state: LobbyScreenState, light = false): string {
  const p = light ? INTER_ROUND_LIGHT_PALETTE : INTER_ROUND_DARK_PALETTE
  const pending = state.tournamentInterRoundPendingResult
  if (pending == null) return ''
  const score = formatTournamentInterRoundScore(pending.semifinalScoreA, pending.semifinalScoreB)
  const currentRound = getTournamentRoundLabel(pending.currentRoundType)
  const nextRound = getNextTournamentRoundLabel(pending.currentRoundType)
  return renderTournamentInterRoundOverlay(`
      <div data-tournament-inter-round-pending="1" style="display:grid;gap:14px;">
        <div style="${p.headlinePlain}">Спечелихте ${escapeHtml(currentRound.lowerDefinite)}!</div>
        <div style="${p.subPlain}">${nextRound !== null ? `Класирахте се за ${escapeHtml(nextRound.lowerDefinite)}.` : 'Продължавате напред.'}</div>
        <div style="${p.pendingScoreRow}">
          <div style="${p.labelLarge}">Вашият ${escapeHtml(currentRound.lower)}</div>
          <div style="${p.pendingScore}">${escapeHtml(score)}</div>
        </div>
        <div style="${p.note}">Подготвяме информацията за ${nextRound !== null ? escapeHtml(nextRound.lowerDefinite) : 'следващия кръг'}...</div>
      </div>
    `, 'data-tournament-inter-round-result="1"', light)
}

// Отделено от renderTournamentDetailScreen, за да го reuse-ва
// createLobbyFlowController.ts (shouldKeepTournamentInterRoundPendingResult,
// silent-attach arming и countdown loop-а) — единен critereon за "STATE B е
// authoritative готово" навсякъде, вместо да се дублира inline проверката.
export function hasTournamentRoundTransitionAssignment(
  myActiveMatch: TournamentDetailSnapshot['myActiveMatch'],
): boolean {
  return myActiveMatch !== null && myActiveMatch.deadlineKind === 'round_transition'
}

function renderLightTournamentDetailBackButton(): string {
  return `<button type="button" data-tournament-detail-back="1" aria-label="Назад към всички турнири" style="${LIGHT_SECONDARY_BUTTON_STYLE}justify-self:start;display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 14px;color:#344054;font-size:13px;">← Назад към всички турнири</button>`
}

// light — телефон, регистриран (обща светла мобилна рамка). Редът на
// проверките е общ за двата варианта; различни са само шаблоните.
export function renderTournamentDetailScreen(state: LobbyScreenState, light = false): string {
  if (TOURNAMENTS_PUBLIC_MAINTENANCE_MODE) {
    return renderTournamentsMaintenanceNotice()
  }

  // Pending/hydration екранът отстъпва веднага щом или STATE A
  // (myInterRoundWaiting), или STATE B (authoritative round-transition
  // myActiveMatch) станат готови — иначе играч, чийто sibling вече е бил
  // completed преди неговия собствен мач (§ "INITIAL STATE — SIBLING ALREADY
  // COMPLETED"), би останал заклещен на pending-а до края на countdown-а.
  if (
    state.tournamentInterRoundPendingResult != null &&
    state.tournamentDetail?.myInterRoundWaiting == null &&
    !hasTournamentRoundTransitionAssignment(state.tournamentDetail?.myActiveMatch ?? null)
  ) {
    return renderTournamentInterRoundPendingScreen(state, light)
  }

  if (state.tournamentDetailLoading) {
    if (light) return `<section style="display:grid;padding:6px 2px 8px;">${renderLightTournamentsStateBox('Зареждане...', 'normal')}</section>`
    return `<section style="padding:0 4px;"><div style="min-height:320px;display:flex;align-items:center;justify-content:center;color:#d4a520;font-size:16px;font-weight:800;">Зареждане...</div></section>`
  }

  if (state.tournamentDetailRequiresPassword) {
    if (light) {
      return `
        <section style="display:grid;grid-template-columns:minmax(0,1fr);gap:12px;padding:6px 2px 8px;">
          ${renderLightTournamentDetailBackButton()}
          <div style="${LIGHT_CARD_STYLE}padding:22px 18px;text-align:center;display:flex;flex-direction:column;gap:14px;align-items:center;">
            <span aria-hidden="true" style="width:52px;height:52px;border-radius:50%;background:#F4F0FF;color:#7950E8;display:flex;align-items:center;justify-content:center;"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg></span>
            <div style="font-size:16px;font-weight:800;color:#17233C;">Този турнир е защитен с парола.</div>
            ${state.tournamentDetailUnlockErrorText ? `
              <div role="alert" style="${LIGHT_ERROR_BOX_STYLE}width:100%;box-sizing:border-box;">${escapeHtml(state.tournamentDetailUnlockErrorText)}</div>
            ` : ''}
            <input
              type="password"
              data-tournament-unlock-password="1"
              value="${escapeHtml(state.tournamentDetailPasswordDraft)}"
              placeholder="Парола"
              style="${LIGHT_INPUT_STYLE}"
            >
            <button type="button" data-tournament-unlock-submit="1" ${state.tournamentDetailUnlockBusy ? 'disabled' : ''} class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_3D_BUTTON_STYLE}width:100%;height:44px;font-size:15px;${state.tournamentDetailUnlockBusy ? 'background:#B9A6F3;cursor:default;' : ''}">${state.tournamentDetailUnlockBusy ? 'Проверка...' : 'Отвори турнира'}</button>
          </div>
        </section>
      `
    }
    return `
      <section style="padding:0 4px;max-width:420px;margin:0 auto;">
        <div style="border:1px solid rgba(212,165,32,0.32);border-radius:12px;background:#0d0d0d;padding:28px;text-align:center;display:flex;flex-direction:column;gap:14px;align-items:center;">
          <div style="font-size:30px;">🔒</div>
          <div style="font-size:15px;font-weight:800;color:#ffffff;">Този турнир е защитен с парола.</div>
          ${state.tournamentDetailUnlockErrorText ? `
            <div style="width:100%;padding:8px 10px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:12px;font-weight:700;box-sizing:border-box;">${escapeHtml(state.tournamentDetailUnlockErrorText)}</div>
          ` : ''}
          <input
            type="password"
            data-tournament-unlock-password="1"
            value="${escapeHtml(state.tournamentDetailPasswordDraft)}"
            placeholder="Парола"
            style="width:100%;box-sizing:border-box;padding:10px 12px;background:#1a1a24;border:1px solid rgba(255,255,255,0.18);border-radius:8px;color:#fff;font-size:14px;"
          >
          <button type="button" data-tournament-unlock-submit="1" ${state.tournamentDetailUnlockBusy ? 'disabled' : ''} style="
            width:100%;height:40px;border:0;border-radius:8px;
            background:${state.tournamentDetailUnlockBusy ? 'rgba(212,165,32,0.35)' : 'linear-gradient(180deg,#f4c95b 0%,#c98f13 100%)'};
            color:#080808;font-size:14px;font-weight:900;cursor:${state.tournamentDetailUnlockBusy ? 'default' : 'pointer'};
          ">${state.tournamentDetailUnlockBusy ? 'Проверка...' : 'Отвори турнира'}</button>
        </div>
      </section>
    `
  }

  if (state.tournamentDetailErrorText) {
    if (light) return `<section style="display:grid;grid-template-columns:minmax(0,1fr);gap:12px;padding:6px 2px 8px;">${renderLightTournamentDetailBackButton()}${renderLightTournamentsStateBox(state.tournamentDetailErrorText, 'error')}</section>`
    return `<section style="padding:0 4px;"><div style="min-height:320px;display:flex;align-items:center;justify-content:center;color:#fecaca;font-size:14px;font-weight:800;text-align:center;padding:20px;">${escapeHtml(state.tournamentDetailErrorText)}</div></section>`
  }

  const t: TournamentDetailSnapshot | null = state.tournamentDetail
  if (t === null) {
    if (light) return `<section style="display:grid;grid-template-columns:minmax(0,1fr);gap:12px;padding:6px 2px 8px;">${renderLightTournamentDetailBackButton()}${renderLightTournamentsStateBox('Турнирът не е намерен.', 'normal')}</section>`
    return `<section style="padding:0 4px;"><div style="min-height:320px;display:flex;align-items:center;justify-content:center;color:rgba(255,255,255,0.5);font-size:14px;">Турнирът не е намерен.</div></section>`
  }

  if (t.myInterRoundWaiting !== null && t.myInterRoundWaiting !== undefined) {
    return renderTournamentInterRoundWaitingScreen(t, light)
  }

  // STATE B — sibling-ът вече е completed и сървърът е създал следващия
  // round match/room (myActiveMatch, § "STATE A → STATE B"). Рендира се
  // ПРЕДИ generic bracket екрана по-долу, за да не се показва bracket/detail
  // между STATE A и gameplay-а. deadlineKind === 'round_transition' го
  // различава от нормално първо myActiveMatch assignment (deadlineKind ===
  // 'first_match'), за което renderTournamentMatchAssignmentCallout по-долу
  // си остава валиден.
  if (hasTournamentRoundTransitionAssignment(t.myActiveMatch)) {
    return renderTournamentInterRoundOpponentKnownScreen(t, light)
  }

  // "Турнирни срещи" (Виж игрите) — под-изглед на detail екрана върху СЪЩИТЕ
  // authoritative данни. Участническите inter-round екрани по-горе остават с
  // приоритет; бутонът се появява само за започнал/завършил турнир.
  if (state.tournamentMatchesViewOpen && shouldShowTournamentGamesButton(t.status)) {
    return `
      ${renderTournamentMatchesView(t, light)}
      ${renderVipRequiredPopup({
        open: state.belotSpectatorVipPopupOpen,
        namespace: 'belot-spectator',
        featureLabel: 'Гледането на игри',
        hasClaimedLaunchGift: state.belotSpectatorVipHasClaimedLaunchGift,
        launchGiftDays: state.belotSpectatorVipLaunchGiftDays,
        claimSubmitting: state.belotSpectatorVipClaimSubmitting,
        claimErrorText: state.belotSpectatorVipClaimErrorText,
        light,
        // Същият прозорец за наблюдение като в трите игри („Затвори“ / „Вземи VIP“).
        variant: 'spectator',
      })}
    `
  }

  if (light) return renderLightTournamentDetailMain(state, t)

  const avatarLetter = t.creator.displayName.slice(0, 1).toUpperCase()
  const startInfo = computeTournamentStartInfo(t)
  // Секундният брояч се изчислява от Date.now(), т.е. HTML-ът му е различен
  // при всеки render() — без маркера всеки несвързан render() (Лафче badge
  // push, lobby.render() от main.ts, ...) минава покрай skip-if-unchanged
  // guard-а в renderLobbyScreen и пресъздава целия екран, вкл. отворения
  // "Избери партньор" picker (скролът на приятелите се нулира).
  // data-lobby-live-text="1" изключва текста на node-а от това сравнение —
  // САМО за node-овете, чийто текст startTournamentStartCountdownLoop в
  // контролера обновява на живо (същите условия като там), иначе текстът
  // би останал остарял при пропуснат rebuild.
  const isLiveScheduledCountdown = t.status === 'open' && t.startMode === 'scheduled' && t.scheduledStartAt !== null
  const isLiveFillCountdown = t.status === 'open' && t.startMode === 'fill' && t.fillExpiresAt !== null

  return `
    <section style="padding:0 4px;max-width:720px;margin:0 auto;">
      <button
        type="button"
        data-tournament-detail-back="1"
        aria-label="Назад към всички турнири"
        style="
          display:inline-flex;align-items:center;gap:6px;margin-bottom:12px;height:36px;
          padding:0 14px;border-radius:8px;border:1px solid rgba(212,165,32,0.32);
          background:rgba(212,165,32,0.08);color:#d4a520;font-size:13px;font-weight:800;
          cursor:pointer;
        "
      >← Назад към всички турнири</button>

      <div style="display:flex;align-items:center;gap:10px;margin-bottom:6px;flex-wrap:wrap;">
        <h2 style="font-size:22px;font-weight:900;color:#ffffff;margin:0;">${escapeHtml(t.name)}</h2>
        <span style="font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.04em;color:${statusBadgeColor(t.status)};border:1px solid ${statusBadgeColor(t.status)}55;border-radius:999px;padding:3px 10px;">${escapeHtml(t.statusLabel)}</span>
        ${t.requiresPassword ? '<span title="С парола" style="font-size:15px;">🔒</span>' : ''}
        ${renderTournamentGamesButton(t)}
      </div>

      <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px;flex-wrap:wrap;">
        <div style="width:28px;height:28px;border-radius:999px;background:#101010;border:1px solid rgba(212,165,32,0.4);overflow:hidden;display:flex;align-items:center;justify-content:center;color:#d4a520;font-size:13px;font-weight:900;flex-shrink:0;">
          ${t.creator.avatarUrl ? `<img src="${escapeHtml(t.creator.avatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;">` : avatarLetter}
        </div>
        <span style="font-size:13px;color:rgba(255,255,255,0.65);">Създател: ${escapeHtml(t.creator.displayName)}${t.isMine ? ' (ти)' : ''}</span>
        ${canEditTournamentSchedule(t) ? `
          <button type="button" data-tournament-schedule-edit-open="1" style="
            height:26px;padding:0 10px;border-radius:6px;border:1px solid rgba(212,165,32,0.42);
            background:rgba(212,165,32,0.10);color:#d4a520;font-size:11px;font-weight:800;
            cursor:pointer;white-space:nowrap;flex-shrink:0;
          ">Редактирай старт</button>
        ` : ''}
      </div>

      ${state.tournamentScheduleEditSuccessText ? `
        <div style="margin-bottom:14px;padding:8px 10px;border-radius:8px;border:1px solid rgba(52,211,153,0.30);background:rgba(6,60,40,0.42);color:#86efac;font-size:13px;font-weight:800;">
          ${escapeHtml(state.tournamentScheduleEditSuccessText)}
        </div>
      ` : ''}

      ${renderTournamentMatchAssignmentCallout(t)}
      ${renderTournamentWalkoverEliminationCallout(t)}
      ${renderTournamentFinalSummary(t)}
      ${renderTournamentFillTimeoutCancelledCallout(t)}

      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;margin-bottom:20px;">
        <div style="background:#0d0d0d;border:1px solid rgba(212,165,32,0.28);border-radius:10px;padding:12px 14px;">
          <div style="font-size:10px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:rgba(255,255,255,0.4);margin-bottom:4px;">Вход</div>
          <div style="font-size:18px;font-weight:900;color:#ffffff;">${formatAmount(t.entryFee)}</div>
        </div>
        <div style="background:#0d0d0d;border:1px solid rgba(212,165,32,0.28);border-radius:10px;padding:12px 14px;">
          <div style="font-size:10px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:rgba(255,255,255,0.4);margin-bottom:4px;">Участници</div>
          <div style="font-size:18px;font-weight:900;color:#ffffff;">${t.confirmedEntriesCount} / ${t.playerCapacity}</div>
        </div>
        <div style="background:#0d0d0d;border:1px solid rgba(212,165,32,0.28);border-radius:10px;padding:12px 14px;">
          <div style="font-size:10px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:rgba(255,255,255,0.4);margin-bottom:4px;">Отбори</div>
          <div style="font-size:18px;font-weight:900;color:#ffffff;">${t.completedTeamsCount} / ${t.playerCapacity / 2}</div>
        </div>
        <div
          data-tournament-start-card="1"
          data-tournament-id="${escapeHtml(t.tournamentId)}"
          data-start-mode="${escapeHtml(t.startMode)}"
          data-scheduled-start-at="${t.scheduledStartAt ? escapeHtml(t.scheduledStartAt) : ''}"
          data-fill-expires-at="${t.fillExpiresAt ? escapeHtml(t.fillExpiresAt) : ''}"
          data-status="${escapeHtml(t.status)}"
          style="background:#0d0d0d;border:1px solid rgba(212,165,32,0.28);border-radius:10px;padding:12px 14px;"
        >
          <div style="font-size:10px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:rgba(255,255,255,0.4);margin-bottom:4px;">Старт</div>
          <div data-tournament-start-primary="1" style="font-size:13px;font-weight:800;color:#ffffff;">${escapeHtml(startInfo.primary)}</div>
          ${startInfo.secondary !== null ? `<div data-tournament-start-secondary="1"${isLiveScheduledCountdown ? ' data-lobby-live-text="1"' : ''} style="margin-top:3px;font-size:11px;font-weight:700;color:#d4a520;">${escapeHtml(startInfo.secondary)}</div>` : `<div data-tournament-start-secondary="1" style="display:none;"></div>`}
          ${startInfo.tertiary !== null ? `<div data-tournament-start-tertiary="1"${isLiveFillCountdown ? ' data-lobby-live-text="1"' : ''} style="margin-top:3px;font-size:11px;font-weight:700;color:#f87171;">${escapeHtml(startInfo.tertiary)}</div>` : `<div data-tournament-start-tertiary="1" style="display:none;"></div>`}
        </div>
      </div>

      <div style="background:#0d0d0d;border:1px solid rgba(212,165,32,0.28);border-radius:10px;padding:16px;margin-bottom:20px;">
        <div style="font-size:12px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:rgba(255,255,255,0.45);margin-bottom:12px;">Формат</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px;font-size:12px;">
          ${computeTournamentFormatStages(t.playerCapacity).map((stage) => `<span style="background:rgba(255,255,255,0.06);border-radius:6px;padding:4px 10px;color:rgba(255,255,255,0.75);">${escapeHtml(stage)}</span>`).join('')}
          <span style="background:rgba(255,255,255,0.06);border-radius:6px;padding:4px 10px;color:rgba(255,255,255,0.75);">Без мач за трето място</span>
          <span style="background:rgba(255,255,255,0.06);border-radius:6px;padding:4px 10px;color:rgba(255,255,255,0.75);">Игра до 151</span>
        </div>
        <div style="font-size:12px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:rgba(255,255,255,0.45);margin-bottom:10px;">Награден фонд</div>
        <div style="display:grid;gap:5px;font-size:13px;color:rgba(255,255,255,0.75);">
          <div style="display:flex;justify-content:space-between;"><span>Единичен вход за целия турнир</span><span style="font-weight:800;">${formatAmount(t.entryFee)}</span></div>
          <div style="display:flex;justify-content:space-between;"><span>Общо входове (при пълен турнир)</span><span style="font-weight:800;">${formatAmount(t.prizePreview.totalEntryFees)}</span></div>
          <div style="display:flex;justify-content:space-between;"><span>Системна такса (20%)</span><span style="font-weight:800;">${formatAmount(t.prizePreview.systemFee)}</span></div>
          <div style="display:flex;justify-content:space-between;color:#d4a520;"><span>Награден фонд (${escapeHtml(prizePoolPercentLabel(t))})</span><span style="font-weight:900;">${formatAmount(t.prizePreview.prizePool)}</span></div>
          <div style="display:flex;justify-content:space-between;"><span>Първо място (65%)</span><span style="font-weight:800;">${formatAmount(t.prizePreview.firstTeamPrize)}</span></div>
          <div style="display:flex;justify-content:space-between;"><span>Второ място (35%)</span><span style="font-weight:800;">${formatAmount(t.prizePreview.secondTeamPrize)}</span></div>
        </div>
      </div>

      <div style="background:#0d0d0d;border:1px solid rgba(255,255,255,0.1);border-radius:10px;padding:16px;margin-bottom:14px;">
        <div style="font-size:12px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:rgba(255,255,255,0.4);margin-bottom:8px;">${t.shuffleEnabled && t.teamsShuffledAt === null ? 'Участници' : 'Отбори'}</div>
        ${renderTournamentTeamsList(t, state.profile.profileId)}
      </div>

      ${renderTournamentPartnerPanel(state, t)}
      ${renderTournamentParticipationActions(state, t)}

      <div style="font-size:11px;color:rgba(255,255,255,0.35);">Създаден: ${fmtLocalDateTime(t.createdAt)}</div>
    </section>

    ${state.tournamentJoinConfirmOpen ? renderTournamentJoinConfirmPopup(state, t) : ''}
    ${state.tournamentPartnerPickerOpen ? renderTournamentPartnerPickerPopup(state, t) : ''}
    ${state.tournamentPartnerCapacityPopupOpen ? renderTournamentPartnerCapacityPopup(state) : ''}
    ${state.tournamentLeaveConfirmOpen ? renderTournamentLeaveConfirmPopup(state, t) : ''}
    ${state.tournamentCancelConfirmOpen ? renderTournamentCancelConfirmPopup(state) : ''}
    ${state.tournamentForceRemoveConfirmOpen ? renderTournamentForceRemoveConfirmPopup(state) : ''}
    ${state.tournamentParticipationBlockedPopupOpen ? renderTournamentParticipationBlockedPopup() : ''}
    ${state.tournamentRegisteredStartsSoonPopupOpen ? renderTournamentRegisteredStartsSoonPopup(state) : ''}
    ${state.tournamentScheduleEditOpen ? renderTournamentScheduleEditPopup(state) : ''}
  `
}

const LIGHT_SECTION_TITLE_STYLE = 'margin:0 0 10px;font-size:16px;font-weight:800;color:#17233C;'

// Светлият детайл (телефон, регистриран) — същите данни, текстове, условия,
// data-* атрибути и ред на действията като тъмния; различна е визията.
function renderLightTournamentDetailMain(state: LobbyScreenState, t: TournamentDetailSnapshot): string {
  const startInfo = computeTournamentStartInfo(t)
  // Същите условия като в тъмния вариант (виж коментара там) — само
  // node-овете, които startTournamentStartCountdownLoop обновява на живо.
  const isLiveScheduledCountdown = t.status === 'open' && t.startMode === 'scheduled' && t.scheduledStartAt !== null
  const isLiveFillCountdown = t.status === 'open' && t.startMode === 'fill' && t.fillExpiresAt !== null
  const statStyle = 'min-width:0;box-sizing:border-box;background:#FFFFFF;border:1px solid #E4E7EC;border-radius:12px;box-shadow:0 1px 2px rgba(16,24,40,0.05);padding:10px 12px;'
  const statLabel = (text: string): string => `<div style="font-size:12px;font-weight:700;color:#667085;margin-bottom:4px;">${text}</div>`
  const statValueStyle = 'font-size:17px;font-weight:800;color:#111827;white-space:nowrap;'
  const prizeRow = (text: string, value: number, accent = false): string =>
    `<div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px;${accent ? 'margin:2px -8px;padding:6px 8px;border-radius:8px;background:#F4F0FF;color:#6941C6;' : ''}"><span style="min-width:0;">${text}</span><span style="flex:0 0 auto;font-weight:800;color:${accent ? '#6941C6' : '#111827'};white-space:nowrap;">${formatAmount(value)}</span></div>`

  return `
    <section data-tournament-detail-light="1" style="display:grid;grid-template-columns:minmax(0,1fr);gap:12px;padding:6px 2px 8px;">
      ${renderLightTournamentDetailBackButton()}

      <div style="${LIGHT_CARD_STYLE}padding:14px;display:grid;grid-template-columns:minmax(0,1fr);gap:10px;">
        <h1 style="margin:0;min-width:0;font-size:20px;font-weight:800;line-height:1.25;color:#17233C;overflow-wrap:anywhere;">${escapeHtml(t.name)}</h1>
        <div style="display:flex;align-items:center;flex-wrap:wrap;gap:6px;">
          ${renderLightTournamentStatusChip(t)}
          <span ${t.requiresPassword ? 'title="С парола" ' : ''}style="flex:0 0 auto;display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;box-sizing:border-box;border-radius:999px;border:1px solid #E4E7EC;background:#F5F7FC;color:#475467;font-size:12px;font-weight:800;white-space:nowrap;">${t.requiresPassword ? `<span style="display:flex;width:14px;height:14px;">${LIGHT_LOCK_ICON.replace('width="16" height="16"', 'width="14" height="14"')}</span>С парола` : 'Публичен'}</span>
        </div>
        <div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0;">
          ${renderLightTournamentAvatar(t.creator.displayName, t.creator.avatarUrl, 28)}
          <span style="flex:1 1 140px;min-width:0;font-size:14px;font-weight:600;color:#667085;overflow-wrap:anywhere;">Създател: <strong style="color:#111827;font-weight:800;">${escapeHtml(t.creator.displayName)}</strong>${t.isMine ? ' (ти)' : ''}</span>
          ${canEditTournamentSchedule(t) ? `<button type="button" data-tournament-schedule-edit-open="1" style="${LIGHT_SECONDARY_BUTTON_STYLE}flex:0 0 auto;height:32px;padding:0 12px;font-size:13px;white-space:nowrap;">Редактирай старт</button>` : ''}
        </div>
        ${shouldShowTournamentGamesButton(t.status) ? `<button type="button" data-tournament-matches-open="1" style="${LIGHT_SECONDARY_BUTTON_STYLE}width:100%;height:42px;font-size:14px;">Виж игрите</button>` : ''}
      </div>

      ${state.tournamentScheduleEditSuccessText ? `
        <div style="padding:10px 12px;border-radius:8px;border:1px solid #ABEFC6;background:#ECFDF3;color:#067647;font-size:14px;font-weight:700;">
          ${escapeHtml(state.tournamentScheduleEditSuccessText)}
        </div>
      ` : ''}

      ${renderTournamentMatchAssignmentCallout(t, true)}
      ${renderTournamentWalkoverEliminationCallout(t, true)}
      ${renderTournamentFinalSummary(t, true)}
      ${renderTournamentFillTimeoutCancelledCallout(t, true)}

      <div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:8px;">
        <div style="${statStyle}">
          ${statLabel('Вход')}
          <div style="${statValueStyle}display:flex;align-items:center;gap:4px;">${renderLightCoinAmount(t.entryFee)}</div>
        </div>
        <div style="${statStyle}">
          ${statLabel('Участници')}
          <div style="${statValueStyle}">${t.confirmedEntriesCount} / ${t.playerCapacity}</div>
        </div>
        <div style="${statStyle}">
          ${statLabel('Отбори')}
          <div style="${statValueStyle}">${t.completedTeamsCount} / ${t.playerCapacity / 2}</div>
        </div>
        <div
          data-tournament-start-card="1"
          data-tournament-id="${escapeHtml(t.tournamentId)}"
          data-start-mode="${escapeHtml(t.startMode)}"
          data-scheduled-start-at="${t.scheduledStartAt ? escapeHtml(t.scheduledStartAt) : ''}"
          data-fill-expires-at="${t.fillExpiresAt ? escapeHtml(t.fillExpiresAt) : ''}"
          data-status="${escapeHtml(t.status)}"
          style="${statStyle}"
        >
          ${statLabel('Старт')}
          <div data-tournament-start-primary="1" style="font-size:14px;font-weight:800;line-height:1.3;color:#111827;overflow-wrap:anywhere;">${escapeHtml(startInfo.primary)}</div>
          ${startInfo.secondary !== null ? `<div data-tournament-start-secondary="1"${isLiveScheduledCountdown ? ' data-lobby-live-text="1"' : ''} style="margin-top:3px;font-size:12px;font-weight:700;line-height:1.35;color:#6941C6;">${escapeHtml(startInfo.secondary)}</div>` : `<div data-tournament-start-secondary="1" style="display:none;margin-top:3px;font-size:12px;font-weight:700;line-height:1.35;color:#6941C6;"></div>`}
          ${startInfo.tertiary !== null ? `<div data-tournament-start-tertiary="1"${isLiveFillCountdown ? ' data-lobby-live-text="1"' : ''} style="margin-top:3px;font-size:12px;font-weight:700;line-height:1.35;color:#B42318;">${escapeHtml(startInfo.tertiary)}</div>` : `<div data-tournament-start-tertiary="1" style="display:none;margin-top:3px;font-size:12px;font-weight:700;line-height:1.35;color:#B42318;"></div>`}
        </div>
      </div>

      <div style="${LIGHT_CARD_STYLE}padding:14px;">
        <h2 style="${LIGHT_SECTION_TITLE_STYLE}">Формат</h2>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">
          ${[...computeTournamentFormatStages(t.playerCapacity), 'Без мач за трето място', 'Игра до 151'].map((stage) => `<span style="height:28px;padding:0 10px;box-sizing:border-box;display:inline-flex;align-items:center;border-radius:8px;border:1px solid #E4E7EC;background:#F5F7FC;color:#111827;font-size:13px;font-weight:600;white-space:nowrap;">${escapeHtml(stage)}</span>`).join('')}
        </div>
      </div>

      <div style="${LIGHT_CARD_STYLE}padding:14px;">
        <h2 style="${LIGHT_SECTION_TITLE_STYLE}">Награден фонд</h2>
        <div style="display:grid;gap:7px;font-size:14px;font-weight:600;line-height:1.35;color:#667085;">
          ${prizeRow('Единичен вход за целия турнир', t.entryFee)}
          ${prizeRow('Общо входове (при пълен турнир)', t.prizePreview.totalEntryFees)}
          ${prizeRow('Системна такса (20%)', t.prizePreview.systemFee)}
          ${prizeRow(`Награден фонд (${escapeHtml(prizePoolPercentLabel(t))})`, t.prizePreview.prizePool, true)}
          ${prizeRow('Първо място (65%)', t.prizePreview.firstTeamPrize)}
          ${prizeRow('Второ място (35%)', t.prizePreview.secondTeamPrize)}
        </div>
      </div>

      <div style="${LIGHT_CARD_STYLE}padding:14px;">
        <h2 style="${LIGHT_SECTION_TITLE_STYLE}">${t.shuffleEnabled && t.teamsShuffledAt === null ? 'Участници' : 'Отбори'}</h2>
        ${renderTournamentTeamsList(t, state.profile.profileId, true)}
      </div>

      ${renderTournamentPartnerPanel(state, t, true)}
      ${renderTournamentParticipationActions(state, t, true)}

      <div style="padding:0 2px;font-size:12px;font-weight:600;color:#667085;">Създаден: ${fmtLocalDateTime(t.createdAt)}</div>
    </section>

    ${state.tournamentJoinConfirmOpen ? renderTournamentJoinConfirmPopup(state, t, true) : ''}
    ${state.tournamentPartnerPickerOpen ? renderTournamentPartnerPickerPopup(state, t, true) : ''}
    ${state.tournamentPartnerCapacityPopupOpen ? renderTournamentPartnerCapacityPopup(state, true) : ''}
    ${state.tournamentLeaveConfirmOpen ? renderTournamentLeaveConfirmPopup(state, t, true) : ''}
    ${state.tournamentCancelConfirmOpen ? renderTournamentCancelConfirmPopup(state, true) : ''}
    ${state.tournamentForceRemoveConfirmOpen ? renderTournamentForceRemoveConfirmPopup(state, true) : ''}
    ${state.tournamentParticipationBlockedPopupOpen ? renderTournamentParticipationBlockedPopup(true) : ''}
    ${state.tournamentRegisteredStartsSoonPopupOpen ? renderTournamentRegisteredStartsSoonPopup(state, true) : ''}
    ${state.tournamentScheduleEditOpen ? renderTournamentScheduleEditPopup(state, true) : ''}
  `
}

function renderTournamentPartnerPanel(state: LobbyScreenState, t: TournamentDetailSnapshot, light = false): string {
  const error = state.tournamentPartnerInviteErrorText
    ? `<div style="margin-bottom:10px;padding:8px 10px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:12px;font-weight:700;">${escapeHtml(state.tournamentPartnerInviteErrorText)}</div>`
    : ''
  const lightError = state.tournamentPartnerInviteErrorText
    ? `<div role="alert" style="${LIGHT_ERROR_BOX_STYLE}margin-bottom:10px;">${escapeHtml(state.tournamentPartnerInviteErrorText)}</div>`
    : ''
  if (t.incomingPartnerInvite) {
    const invite = t.incomingPartnerInvite
    if (light) {
      return `<div style="${LIGHT_CARD_STYLE}border-color:#ABEFC6;padding:14px;">${lightError}<div style="font-size:15px;font-weight:800;line-height:1.4;color:#067647;margin-bottom:6px;overflow-wrap:anywhere;">${escapeHtml(invite.inviter.displayName)} те кани да участвате като партньори.</div><div style="font-size:13px;font-weight:600;line-height:1.45;color:#667085;margin-bottom:12px;">При приемане ще бъдат приспаднати ${formatAmount(t.entryFee)} жълтици. ${escapeHtml(formatInviteExpiryText(invite))}</div>${renderTournamentRegistrationNotice(true, 12)}${renderLightPopupButtons(`<button type="button" data-tournament-partner-accept="${escapeHtml(invite.inviteId)}" data-tournament-id="${escapeHtml(t.tournamentId)}" ${state.tournamentPartnerInviteBusy ? 'disabled' : ''} style="border:0;border-radius:8px;background:#079455;color:#FFFFFF;font-family:inherit;font-weight:800;cursor:pointer;min-height:44px;padding:0 10px;font-size:14px;line-height:1.2;${state.tournamentPartnerInviteBusy ? 'opacity:0.6;cursor:default;' : ''}">Приеми поканата</button>`, `<button type="button" data-tournament-partner-decline="${escapeHtml(invite.inviteId)}" data-tournament-id="${escapeHtml(t.tournamentId)}" ${state.tournamentPartnerInviteBusy ? 'disabled' : ''} style="${LIGHT_DANGER_SECONDARY_BUTTON_STYLE}min-height:44px;padding:0 10px;font-size:14px;${state.tournamentPartnerInviteBusy ? 'opacity:0.6;cursor:default;' : ''}">Откажи</button>`)}</div>`
    }
    return `<div style="background:#0d0d0d;border:1px solid rgba(34,197,94,0.36);border-radius:10px;padding:16px;margin-bottom:14px;">${error}<div style="font-size:14px;font-weight:900;color:#22c55e;margin-bottom:8px;">${escapeHtml(invite.inviter.displayName)} те кани да участвате като партньори.</div><div style="font-size:12px;color:rgba(255,255,255,0.62);margin-bottom:12px;">При приемане ще бъдат приспаднати ${formatAmount(t.entryFee)} жълтици. ${escapeHtml(formatInviteExpiryText(invite))}</div>${renderTournamentRegistrationNotice(false, 12)}<div style="display:flex;gap:8px;flex-wrap:wrap;"><button type="button" data-tournament-partner-accept="${escapeHtml(invite.inviteId)}" data-tournament-id="${escapeHtml(t.tournamentId)}" ${state.tournamentPartnerInviteBusy ? 'disabled' : ''} style="height:38px;padding:0 16px;border:0;border-radius:8px;background:linear-gradient(180deg,#4ade80 0%,#16a34a 100%);color:#06120a;font-size:13px;font-weight:900;cursor:pointer;">Приеми поканата</button><button type="button" data-tournament-partner-decline="${escapeHtml(invite.inviteId)}" data-tournament-id="${escapeHtml(t.tournamentId)}" ${state.tournamentPartnerInviteBusy ? 'disabled' : ''} style="height:38px;padding:0 16px;border-radius:8px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.2);color:#fca5a5;font-size:13px;font-weight:800;cursor:pointer;">Откажи</button></div></div>`
  }
  if (t.outgoingPartnerInvite) {
    const invite = t.outgoingPartnerInvite
    if (light) {
      return `<div style="${LIGHT_CARD_STYLE}padding:14px;">${lightError}<div style="font-size:15px;font-weight:800;line-height:1.4;color:#6941C6;margin-bottom:6px;overflow-wrap:anywhere;">Чакаме отговор от ${escapeHtml(invite.invitee.displayName)}</div><div style="font-size:13px;font-weight:600;line-height:1.45;color:#667085;margin-bottom:12px;">Мястото е временно резервирано. ${escapeHtml(formatInviteExpiryText(invite))}</div><button type="button" data-tournament-partner-cancel="${escapeHtml(invite.inviteId)}" data-tournament-id="${escapeHtml(t.tournamentId)}" ${state.tournamentPartnerInviteBusy ? 'disabled' : ''} style="${LIGHT_DANGER_SECONDARY_BUTTON_STYLE}height:44px;padding:0 16px;font-size:14px;${state.tournamentPartnerInviteBusy ? 'opacity:0.6;cursor:default;' : ''}">Отмени поканата</button></div>`
    }
    return `<div style="background:#0d0d0d;border:1px solid rgba(212,165,32,0.32);border-radius:10px;padding:16px;margin-bottom:14px;">${error}<div style="font-size:14px;font-weight:900;color:#d4a520;margin-bottom:8px;">Чакаме отговор от ${escapeHtml(invite.invitee.displayName)}</div><div style="font-size:12px;color:rgba(255,255,255,0.62);margin-bottom:12px;">Мястото е временно резервирано. ${escapeHtml(formatInviteExpiryText(invite))}</div><button type="button" data-tournament-partner-cancel="${escapeHtml(invite.inviteId)}" data-tournament-id="${escapeHtml(t.tournamentId)}" ${state.tournamentPartnerInviteBusy ? 'disabled' : ''} style="height:38px;padding:0 16px;border-radius:8px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.2);color:#fca5a5;font-size:13px;font-weight:800;cursor:pointer;">Отмени поканата</button></div>`
  }
  if (t.myTeam && t.myTeam.status === 'complete') {
    // Личният статус блок (renderTournamentParticipationActions) вече показва
    // "Отборът ти е готов" + партньора по име; публичната секция "ОТБОРИ"
    // вече показва самия отбор — тук не се дублира нищо допълнително.
    return ''
  }
  if (t.status === 'open' && t.viewer.isParticipant && !t.incomingPartnerInvite && !t.outgoingPartnerInvite && t.viewer.canInvitePartner) {
    const label = t.viewer.isParticipant ? 'Покани приятел за партньор' : 'Участвай с партньор'
    if (light) {
      return `<div style="${LIGHT_CARD_STYLE}padding:14px;">${lightError}<button type="button" data-tournament-partner-picker-open="1" style="${LIGHT_SECONDARY_BUTTON_STYLE}width:100%;height:44px;font-size:14px;">${label}</button></div>`
    }
    return `<div style="background:#0d0d0d;border:1px solid rgba(212,165,32,0.28);border-radius:10px;padding:16px;margin-bottom:14px;">${error}<button type="button" data-tournament-partner-picker-open="1" style="width:100%;height:40px;border-radius:8px;border:1px solid rgba(212,165,32,0.42);background:rgba(212,165,32,0.10);color:#d4a520;font-size:14px;font-weight:900;cursor:pointer;">${label}</button></div>`
  }
  return ''
}

function renderTournamentParticipationActions(state: LobbyScreenState, t: TournamentDetailSnapshot, light = false): string {
  const errorBox = (text: string | null) =>
    text
      ? light
        ? `<div role="alert" style="${LIGHT_ERROR_BOX_STYLE}margin-bottom:10px;">${escapeHtml(text)}</div>`
        : `<div style="margin-bottom:10px;padding:8px 10px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:12px;font-weight:700;">${escapeHtml(text)}</div>`
      : ''

  if (t.status === 'open' && !t.viewer.isParticipant && !t.incomingPartnerInvite && !t.outgoingPartnerInvite && (t.viewer.canJoinSolo || t.viewer.canInvitePartner)) {
    if (light) {
      const lightEntryButtons = [
        t.viewer.canJoinSolo
          ? `<button type="button" data-tournament-join-open="1" ${state.tournamentJoinBusy ? 'disabled aria-busy="true"' : ''} class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_3D_BUTTON_STYLE}width:100%;min-width:0;min-height:44px;font-size:14px;padding:8px 10px;white-space:normal;line-height:1.2;${state.tournamentJoinBusy ? 'background:#B9A6F3;cursor:default;' : ''}">Запиши се сам</button>`
          : '',
        t.viewer.canInvitePartner
          ? `<button type="button" data-tournament-partner-picker-open="1" ${state.tournamentPartnerInviteBusy ? 'disabled aria-busy="true"' : ''} style="${LIGHT_SECONDARY_BUTTON_STYLE}width:100%;min-width:0;min-height:44px;font-size:14px;padding:8px 10px;white-space:normal;line-height:1.2;${state.tournamentPartnerInviteBusy ? 'cursor:default;opacity:0.6;' : ''}">Участвай с партньор</button>`
          : '',
      ].filter(Boolean).join('')
      return `
        <div style="${LIGHT_CARD_STYLE}padding:14px;">
          ${errorBox(state.tournamentJoinErrorText)}
          ${errorBox(state.tournamentPartnerInviteErrorText)}
          <div data-tournament-entry-actions="1" style="display:grid;grid-template-columns:${t.viewer.canJoinSolo && t.viewer.canInvitePartner ? 'minmax(0,1fr) minmax(0,1fr)' : 'minmax(0,1fr)'};gap:10px;align-items:stretch;">
            ${lightEntryButtons}
          </div>
          <div style="margin-top:10px;font-size:13px;font-weight:600;line-height:1.45;color:#667085;text-align:center;">
            Входът се плаща еднократно за целия турнир: ${formatAmount(t.entryFee)} жълтици.
          </div>
          <div style="margin-top:4px;font-size:13px;font-weight:500;line-height:1.45;color:#667085;text-align:center;font-style:italic;">
            Можеш да се запишеш сам или да поканиш приятел от списъка си.
          </div>
          ${t.viewer.canCancel ? renderCreatorCancelBlock(state, true) : ''}
        </div>
      `
    }
    const entryButtons = [
      t.viewer.canJoinSolo
        ? `<button type="button" data-tournament-join-open="1" ${state.tournamentJoinBusy ? 'disabled aria-busy="true"' : ''} style="
          width:100%;min-width:0;min-height:44px;border:0;border-radius:8px;
          background:${state.tournamentJoinBusy ? 'rgba(212,165,32,0.35)' : 'linear-gradient(180deg,#f4c95b 0%,#c98f13 100%)'};color:#080808;
          font-size:14px;font-weight:900;cursor:${state.tournamentJoinBusy ? 'default' : 'pointer'};
          padding:8px 10px;white-space:normal;line-height:1.2;
        ">Запиши се сам</button>`
        : '',
      t.viewer.canInvitePartner
        ? `<button type="button" data-tournament-partner-picker-open="1" ${state.tournamentPartnerInviteBusy ? 'disabled aria-busy="true"' : ''} style="
          width:100%;min-width:0;min-height:44px;border-radius:8px;border:1px solid rgba(212,165,32,0.42);
          background:rgba(212,165,32,0.10);color:#d4a520;font-size:14px;font-weight:900;
          cursor:${state.tournamentPartnerInviteBusy ? 'default' : 'pointer'};padding:8px 10px;white-space:normal;line-height:1.2;
        ">Участвай с партньор</button>`
        : '',
    ].filter(Boolean).join('')
    return `
      <div style="background:#0d0d0d;border:1px solid rgba(212,165,32,0.28);border-radius:10px;padding:16px;margin-bottom:14px;">
        ${errorBox(state.tournamentJoinErrorText)}
        ${errorBox(state.tournamentPartnerInviteErrorText)}
        <div data-tournament-entry-actions="1" style="display:grid;grid-template-columns:${t.viewer.canJoinSolo && t.viewer.canInvitePartner ? 'minmax(0,1fr) minmax(0,1fr)' : 'minmax(0,1fr)'};gap:10px;align-items:stretch;">
          ${entryButtons}
        </div>
        <div style="margin-top:8px;font-size:12px;color:rgba(255,255,255,0.5);text-align:center;">
          Входът се плаща еднократно за целия турнир: ${formatAmount(t.entryFee)} жълтици.
        </div>
        <div style="margin-top:6px;font-size:12px;color:rgba(255,255,255,0.4);text-align:center;font-style:italic;">
          Можеш да се запишеш сам или да поканиш приятел от списъка си.
        </div>
        ${t.viewer.canCancel ? renderCreatorCancelBlock(state) : ''}
      </div>
    `
  }

  if (t.viewer.isParticipant) {
    const hasCompleteTeam = t.myTeam !== null && t.myTeam.status !== 'forming'
    const partner = hasCompleteTeam
      ? (t.myTeam?.members.find((member) => member.profileId !== state.profile.profileId) ?? null)
      : null
    const statusText = hasCompleteTeam ? 'Отборът ти е готов' : 'Записан си самостоятелно'
    // Стабилният "Отбор A/B/C/D" label идва от същия mapping като публичната
    // секция "ОТБОРИ" (виж buildTournamentTeamLabelMap) — еднакъв за двамата
    // партньори и за refresh, само ако t.myTeam вече съществува.
    const myTeamLabel = t.myTeam !== null
      ? buildTournamentTeamLabelMap(t.teams).get(t.myTeam.teamId) ?? null
      : null
    if (light) {
      return `
        <div style="${LIGHT_CARD_STYLE}border-color:#ABEFC6;padding:14px;">
          ${errorBox(state.tournamentLeaveErrorText)}
          <div style="font-size:15px;font-weight:800;color:#067647;margin-bottom:8px;">✓ ${escapeHtml(statusText)}</div>
          ${hasCompleteTeam && myTeamLabel ? `<div style="font-size:14px;font-weight:600;color:#667085;margin-bottom:4px;">Ти участваш в ${escapeHtml(myTeamLabel)}.</div>` : ''}
          ${!hasCompleteTeam && myTeamLabel ? `<div style="font-size:14px;font-weight:600;color:#667085;margin-bottom:4px;">Сформираш ${escapeHtml(myTeamLabel)}.</div>` : ''}
          ${partner ? `<div style="font-size:14px;font-weight:600;color:#667085;margin-bottom:4px;overflow-wrap:anywhere;">Твоят партньор е ${escapeHtml(partner.displayName)}.</div>` : ''}
          ${t.viewer.canLeave ? `<button type="button" data-tournament-leave-open="1" style="${LIGHT_DANGER_SECONDARY_BUTTON_STYLE}margin-top:8px;height:44px;padding:0 18px;font-size:14px;">Откажи участие</button>` : ''}
          ${t.viewer.canCancel ? renderCreatorCancelBlock(state, true) : ''}
        </div>
      `
    }
    return `
      <div style="background:#0d0d0d;border:1px solid rgba(34,197,94,0.32);border-radius:10px;padding:16px;margin-bottom:14px;">
        ${errorBox(state.tournamentLeaveErrorText)}
        <div style="font-size:14px;font-weight:800;color:#22c55e;margin-bottom:10px;">✓ ${escapeHtml(statusText)}</div>
        ${hasCompleteTeam && myTeamLabel ? `<div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:4px;">Ти участваш в ${escapeHtml(myTeamLabel)}.</div>` : ''}
        ${!hasCompleteTeam && myTeamLabel ? `<div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:4px;">Сформираш ${escapeHtml(myTeamLabel)}.</div>` : ''}
        ${partner ? `<div style="font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:10px;">Твоят партньор е ${escapeHtml(partner.displayName)}.</div>` : ''}
        ${t.viewer.canLeave ? `<button type="button" data-tournament-leave-open="1" style="
          height:38px;padding:0 18px;border-radius:8px;border:1px solid rgba(248,113,113,0.4);
          background:rgba(127,29,29,0.2);color:#fca5a5;font-size:13px;font-weight:800;cursor:pointer;
        ">Откажи участие</button>` : ''}
        ${t.viewer.canCancel ? renderCreatorCancelBlock(state) : ''}
      </div>
    `
  }

  if (t.isFull && t.status === 'open') {
    if (light) {
      return `
        <div style="${LIGHT_CARD_STYLE}padding:14px;">
          <button type="button" disabled style="width:100%;height:44px;border:1px solid #E4E7EC;border-radius:8px;background:#F2F4F7;color:#667085;font-family:inherit;font-size:14px;font-weight:800;cursor:not-allowed;">Турнирът е запълнен</button>
          ${t.viewer.canCancel ? renderCreatorCancelBlock(state, true) : ''}
        </div>
      `
    }
    return `
      <div style="background:#0d0d0d;border:1px solid rgba(255,255,255,0.1);border-radius:10px;padding:16px;margin-bottom:14px;">
        <button type="button" disabled style="
          width:100%;height:42px;border:1px solid rgba(255,255,255,0.12);border-radius:8px;
          background:rgba(255,255,255,0.04);color:rgba(255,255,255,0.35);font-size:13px;font-weight:800;cursor:not-allowed;
        ">Турнирът е запълнен</button>
        ${t.viewer.canCancel ? renderCreatorCancelBlock(state) : ''}
      </div>
    `
  }

  // Терминален viewer статус (refunded/withdrawn) или турнирът вече не е open —
  // няма join действие, но creator cancel блок все пак може да е relevant
  // (напр. isMine, status=open, viewer никога не се е записвал).
  if (t.viewer.canCancel) {
    if (light) return `<div style="${LIGHT_CARD_STYLE}padding:14px;">${renderCreatorCancelBlock(state, true)}</div>`
    return `
      <div style="background:#0d0d0d;border:1px solid rgba(255,255,255,0.1);border-radius:10px;padding:16px;margin-bottom:14px;">
        ${renderCreatorCancelBlock(state)}
      </div>
    `
  }

  return ''
}

function renderCreatorCancelBlock(state: LobbyScreenState, light = false): string {
  if (light) {
    return `
      <div style="margin-top:14px;padding-top:14px;border-top:1px solid #E4E7EC;">
        ${state.tournamentCancelErrorText ? `
          <div role="alert" style="${LIGHT_ERROR_BOX_STYLE}margin-bottom:10px;">${escapeHtml(state.tournamentCancelErrorText)}</div>
        ` : ''}
        <button type="button" data-tournament-cancel-open="1" style="${LIGHT_DANGER_SECONDARY_BUTTON_STYLE}height:44px;padding:0 18px;font-size:14px;">Отмени турнира</button>
      </div>
    `
  }
  return `
    <div style="margin-top:14px;padding-top:14px;border-top:1px solid rgba(255,255,255,0.08);">
      ${state.tournamentCancelErrorText ? `
        <div style="margin-bottom:10px;padding:8px 10px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:12px;font-weight:700;">${escapeHtml(state.tournamentCancelErrorText)}</div>
      ` : ''}
      <button type="button" data-tournament-cancel-open="1" style="
        height:38px;padding:0 18px;border-radius:8px;border:1px solid rgba(248,113,113,0.4);
        background:rgba(127,29,29,0.2);color:#fca5a5;font-size:13px;font-weight:800;cursor:pointer;
      ">Отмени турнира</button>
    </div>
  `
}

function renderTournamentJoinConfirmPopup(state: LobbyScreenState, t: TournamentDetailSnapshot, light = false): string {
  if (light) {
    const busy = state.tournamentJoinBusy
    return `
      <div data-tournament-join-backdrop="1" style="${LIGHT_POPUP_BACKDROP_STYLE}">
        <div role="dialog" aria-modal="true" style="${LIGHT_POPUP_CARD_STYLE}width:380px;">
          <div style="font-size:18px;font-weight:800;color:#17233C;margin-bottom:10px;">Запиши се сам</div>
          <div style="font-size:14px;font-weight:500;color:#111827;line-height:1.5;margin-bottom:6px;">
            Ще платиш еднократен вход от <strong style="font-weight:800;">${formatAmount(t.entryFee)} жълтици</strong> за целия турнир.
          </div>
          <div style="font-size:13px;font-weight:500;color:#667085;line-height:1.5;margin-bottom:16px;">
            Ако се откажеш преди старта на турнира, сумата се връща изцяло.
          </div>
          ${renderTournamentRegistrationNotice(true, 16)}
          ${state.tournamentJoinErrorText ? `
            <div role="alert" style="${LIGHT_ERROR_BOX_STYLE}margin-bottom:14px;">${escapeHtml(state.tournamentJoinErrorText)}</div>
          ` : ''}
          ${renderLightPopupButtons(
            `<button type="button" data-tournament-join-close="1" ${busy ? 'disabled' : ''} style="border:1px solid #D0D5DD;border-radius:8px;background:#FFFFFF;color:#344054;font-family:inherit;font-weight:700;min-height:44px;font-size:14px;cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.6' : '1'};">Отказ</button>`,
            `<button type="button" data-tournament-join-submit="1" ${busy ? 'disabled' : ''} class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_3D_BUTTON_STYLE}min-height:44px;font-size:14px;${busy ? 'background:#B9A6F3;cursor:default;' : ''}">${busy ? 'Записване...' : 'Потвърди'}</button>`,
          )}
        </div>
      </div>
    `
  }
  return `
    <div data-tournament-join-backdrop="1" style="position:fixed;inset:0;z-index:9500;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;padding:16px;">
      <div style="background:#111118;border:1px solid rgba(212,165,32,0.4);border-radius:16px;width:100%;max-width:380px;padding:24px;box-sizing:border-box;">
        <div style="font-size:16px;font-weight:900;color:#d4a520;margin-bottom:12px;">Запиши се сам</div>
        <div style="font-size:13px;color:rgba(255,255,255,0.75);line-height:1.5;margin-bottom:6px;">
          Ще платиш еднократен вход от <strong style="color:#fff;">${formatAmount(t.entryFee)} жълтици</strong> за целия турнир.
        </div>
        <div style="font-size:12px;color:rgba(255,255,255,0.5);line-height:1.5;margin-bottom:16px;">
          Ако се откажеш преди старта на турнира, сумата се връща изцяло.
        </div>
        ${renderTournamentRegistrationNotice(false, 16)}
        ${state.tournamentJoinErrorText ? `
          <div style="margin-bottom:14px;padding:8px 10px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:12px;font-weight:700;">${escapeHtml(state.tournamentJoinErrorText)}</div>
        ` : ''}
        <div style="display:flex;gap:10px;">
          <button type="button" data-tournament-join-close="1" ${state.tournamentJoinBusy ? 'disabled' : ''} style="
            flex:1;height:40px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);
            background:transparent;color:rgba(255,255,255,0.75);font-size:13px;font-weight:800;
            cursor:${state.tournamentJoinBusy ? 'default' : 'pointer'};
          ">Отказ</button>
          <button type="button" data-tournament-join-submit="1" ${state.tournamentJoinBusy ? 'disabled' : ''} style="
            flex:1;height:40px;border:0;border-radius:8px;
            background:${state.tournamentJoinBusy ? 'rgba(212,165,32,0.35)' : 'linear-gradient(180deg,#f4c95b 0%,#c98f13 100%)'};
            color:#080808;font-size:13px;font-weight:900;cursor:${state.tournamentJoinBusy ? 'default' : 'pointer'};
          ">${state.tournamentJoinBusy ? 'Записване...' : 'Потвърди'}</button>
        </div>
      </div>
    </div>
  `
}

// Извадено от renderTournamentPartnerPickerPopup (§ "GLOBAL SEARCH AREA"),
// за да може createLobbyFlowController.ts да го reuse-ва и за targeted patch
// на САМО тази секция (виж patchTournamentPartnerSearchSection в контролера)
// — typing/async search resolution НЕ трябва да минава през пълен
// root.innerHTML rebuild (виж коментара при renderTournamentPartnerPickerPopup
// по-долу за пълния root cause анализ), затова тази функция трябва да остане
// pure/self-contained (чете само state, без DOM странични ефекти) и да
// произвежда ТОЧНО същия HTML както вътрешния render, за да не се разминава
// пълния render с targeted patch-а.
export type TournamentPartnerSearchSectionState = Pick<
  LobbyScreenState,
  'tournamentPartnerInviteQuery' | 'tournamentPartnerSearchLoading' | 'tournamentPartnerSearchResults' | 'tournamentPartnerInviteBusy'
>

// light — светлият мобилен picker; контейнерът му носи
// data-tournament-partner-search-light="1", по който targeted patch-ът в
// контролера подава същия флаг (пълен render и patch дават еднакъв HTML).
export function renderTournamentPartnerSearchSection(state: TournamentPartnerSearchSectionState, light = false): string {
  const hasQuery = state.tournamentPartnerInviteQuery.trim().length > 0
  // Скрит изцяло докато query-то е празно (§ "GLOBAL SEARCH AREA": "не
  // показвай безсмислено empty-state съобщение") — все пак container
  // node-ът (data-tournament-partner-search-results) остава в DOM-a
  // винаги, само вътрешният HTML му е празен, за да има стабилна цел за
  // targeted patch-а независимо от hasQuery.
  if (!hasQuery) return ''
  if (light) {
    return `
      <div style="margin-bottom:14px;">
        <div style="font-size:13px;font-weight:800;color:#17233C;margin-bottom:8px;">Резултати от търсенето</div>
        ${
          state.tournamentPartnerSearchLoading
            ? `<div style="padding:14px;text-align:center;color:#6941C6;font-weight:700;font-size:14px;">Търсене...</div>`
            : state.tournamentPartnerSearchResults === null
              ? ''
              : state.tournamentPartnerSearchResults.length === 0
                ? `<div style="padding:14px;border:1px dashed #D0D5DD;border-radius:8px;text-align:center;color:#667085;font-size:14px;font-weight:600;">Няма намерени играчи.</div>`
                : `<div style="display:grid;grid-template-columns:minmax(0,1fr);gap:8px;">${state.tournamentPartnerSearchResults.map((candidate) => renderPartnerCandidateRow(candidate, state, true)).join('')}</div>`
        }
      </div>
    `
  }
  return `
    <div style="margin-bottom:12px;">
      <div style="font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.04em;color:rgba(255,255,255,0.45);margin-bottom:6px;">Резултати от търсенето</div>
      ${
        state.tournamentPartnerSearchLoading
          ? `<div style="padding:14px;text-align:center;color:#d4a520;font-weight:800;font-size:13px;">Търсене...</div>`
          : state.tournamentPartnerSearchResults === null
            ? ''
            : state.tournamentPartnerSearchResults.length === 0
              ? `<div style="padding:14px;text-align:center;color:rgba(255,255,255,0.55);font-size:13px;">Няма намерени играчи.</div>`
              : `<div style="display:grid;gap:8px;">${state.tournamentPartnerSearchResults.map((candidate) => renderPartnerCandidateRow(candidate, state)).join('')}</div>`
      }
    </div>
  `
}

function renderTournamentPartnerPickerPopup(state: LobbyScreenState, t: TournamentDetailSnapshot, light = false): string {
  // Приятели (§ "FRIENDS LIST") — НЕЗАВИСИМ от search-a по-горе: винаги
  // видим, никога не се филтрира от tournamentPartnerInviteQuery, само
  // scrollable ако станат много (max-height + overflow-y:auto, popup-ът не
  // расте безкрайно).
  const friendsCandidates = state.tournamentPartnerCandidates
    .slice()
    .sort((a, b) => Number(b.online) - Number(a.online) || a.displayName.localeCompare(b.displayName, 'bg'))
  const friendsBody = state.tournamentPartnerPickerLoading
    ? `<div style="padding:26px;text-align:center;color:#d4a520;font-weight:800;">Зареждане...</div>`
    : state.tournamentPartnerPickerErrorText
      ? `<div style="padding:14px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:13px;font-weight:700;">${escapeHtml(state.tournamentPartnerPickerErrorText)}</div>`
      : friendsCandidates.length === 0
        ? `<div style="padding:20px;text-align:center;color:rgba(255,255,255,0.55);font-size:13px;">Нямате приятели за показване.</div>`
        : friendsCandidates.map((candidate) => renderPartnerCandidateRow(candidate, state)).join('')
  // Ключ на СЪДЪРЖАНИЕТО на списъка (кои хора, в какъв ред) — renderLobbyScreen
  // пренася scrollTop през root rebuild само ако ключът е същият, т.е.
  // rebuild-ът е бил несвързан със самия списък (виж
  // data-tournament-partner-friends-key там). Eligibility/busy не участват —
  // disabled ред не е причина списъкът да скочи в началото.
  const friendsListKey = state.tournamentPartnerPickerLoading
    ? 'loading'
    : state.tournamentPartnerPickerErrorText
      ? 'error'
      : `list-${hashTournamentPartnerFriendsKey(friendsCandidates.map((candidate) => candidate.profileId).join('\n'))}`

  if (light) {
    // Същите data-* атрибути и ключ (data-tournament-partner-picker-panel,
    // data-tournament-partner-friends-list, data-tournament-partner-friends-key)
    // — renderLobbyScreen пренася scrollTop на списъка и панела през rebuild.
    const lightFriendsBody = state.tournamentPartnerPickerLoading
      ? `<div style="padding:24px;text-align:center;color:#6941C6;font-weight:700;font-size:14px;">Зареждане...</div>`
      : state.tournamentPartnerPickerErrorText
        ? `<div role="alert" style="${LIGHT_ERROR_BOX_STYLE}">${escapeHtml(state.tournamentPartnerPickerErrorText)}</div>`
        : friendsCandidates.length === 0
          ? `<div style="padding:18px;border:1px dashed #D0D5DD;border-radius:8px;text-align:center;color:#667085;font-size:14px;font-weight:600;">Нямате приятели за показване.</div>`
          : friendsCandidates.map((candidate) => renderPartnerCandidateRow(candidate, state, true)).join('')
    return `
      <div data-tournament-partner-picker-backdrop="1" style="${LIGHT_POPUP_BACKDROP_STYLE}">
        <div data-tournament-partner-picker-panel="1" role="dialog" aria-modal="true" style="${LIGHT_POPUP_CARD_STYLE}border-radius:12px;width:460px;padding:18px;">
          <style>[data-tournament-partner-picker-panel="1"][role="dialog"] input[data-tournament-partner-query="1"]:focus{outline:none;border-color:#7950E8 !important;box-shadow:0 0 0 3px rgba(121,80,232,0.16);background:#FFFFFF !important;}</style>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;">
            <div style="font-size:18px;font-weight:800;color:#17233C;">Избери партньор</div>
            <button type="button" data-tournament-partner-picker-close="1" aria-label="Затвори" ${state.tournamentPartnerInviteBusy ? 'disabled' : ''} style="${LIGHT_POPUP_CLOSE_STYLE}${state.tournamentPartnerInviteBusy ? 'opacity:0.6;cursor:default;' : ''}">×</button>
          </div>
          <div style="font-size:13px;font-weight:600;color:#667085;line-height:1.45;margin-bottom:12px;">Ще платиш вход от ${formatAmount(t.entryFee)} жълтици. Поканеният потребител ще плати своя вход само ако приеме.</div>
          ${renderTournamentRegistrationNotice(true, 12)}
          ${state.tournamentPartnerInviteErrorText ? `<div role="alert" style="${LIGHT_ERROR_BOX_STYLE}margin-bottom:10px;">${escapeHtml(state.tournamentPartnerInviteErrorText)}</div>` : ''}
          <input type="search" data-tournament-partner-query="1" value="${escapeHtml(state.tournamentPartnerInviteQuery)}" placeholder="Търси във всички играчи" style="width:100%;height:44px;box-sizing:border-box;margin-bottom:12px;padding:0 12px;background:#F5F7FC;border:1px solid #E4E7EC;border-radius:8px;color:#111827;font-family:inherit;font-size:16px;color-scheme:light;">
          <div data-tournament-partner-search-results="1" data-tournament-partner-search-light="1">${renderTournamentPartnerSearchSection(state, true)}</div>
          <div style="font-size:13px;font-weight:800;color:#17233C;margin-bottom:8px;">Приятели</div>
          <div data-tournament-partner-friends-list="1" data-tournament-partner-friends-key="${friendsListKey}" style="display:grid;grid-template-columns:minmax(0,1fr);gap:8px;max-height:280px;overflow-y:auto;">${lightFriendsBody}</div>
        </div>
      </div>
    `
  }

  return `
    <div data-tournament-partner-picker-backdrop="1" style="position:fixed;inset:0;z-index:9500;background:rgba(0,0,0,0.72);display:flex;align-items:center;justify-content:center;padding:14px;">
      <div data-tournament-partner-picker-panel="1" style="background:#111118;border:1px solid rgba(212,165,32,0.4);border-radius:14px;width:100%;max-width:460px;padding:18px;box-sizing:border-box;max-height:92vh;overflow:auto;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px;">
          <div style="font-size:16px;font-weight:900;color:#d4a520;">Избери партньор</div>
          <button type="button" data-tournament-partner-picker-close="1" ${state.tournamentPartnerInviteBusy ? 'disabled' : ''} style="width:32px;height:32px;border:none;background:rgba(255,255,255,0.08);border-radius:7px;color:rgba(255,255,255,0.65);font-size:18px;font-weight:800;cursor:pointer;">x</button>
        </div>
        <div style="font-size:12px;color:rgba(255,255,255,0.62);line-height:1.45;margin-bottom:12px;">Ще платиш вход от ${formatAmount(t.entryFee)} жълтици. Поканеният потребител ще плати своя вход само ако приеме.</div>
        ${renderTournamentRegistrationNotice(false, 12)}
        ${state.tournamentPartnerInviteErrorText ? `<div style="margin-bottom:10px;padding:8px 10px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:12px;font-weight:700;">${escapeHtml(state.tournamentPartnerInviteErrorText)}</div>` : ''}
        <input type="search" data-tournament-partner-query="1" value="${escapeHtml(state.tournamentPartnerInviteQuery)}" placeholder="Търси във всички играчи" style="width:100%;height:38px;box-sizing:border-box;margin-bottom:12px;padding:0 11px;background:#1a1a24;border:1px solid rgba(255,255,255,0.16);border-radius:8px;color:#fff;font-size:13px;">
        <div data-tournament-partner-search-results="1">${renderTournamentPartnerSearchSection(state)}</div>
        <div style="font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.04em;color:rgba(255,255,255,0.45);margin-bottom:6px;">Приятели</div>
        <div data-tournament-partner-friends-list="1" data-tournament-partner-friends-key="${friendsListKey}" style="display:grid;gap:8px;max-height:280px;overflow-y:auto;">${friendsBody}</div>
      </div>
    </div>
  `
}

// FNV-1a 32-bit — кратък, детерминиран ключ вместо целия списък profileId-та
// в атрибута (приятелите могат да са стотици).
function hashTournamentPartnerFriendsKey(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

// §D/§E "auto-pair solo players + partner capacity" в task spec-а —
// server-authoritative popup (reason='partner_requires_two_slots' от
// createPartnerInviteAtomically), показва се вместо inline грешка в
// picker-a, когато explicit "Участвай с партньор" изисква 2 места, а е
// останало точно 1. "Влез сам" вика canonical solo join path (виж
// joinSoloFromPartnerCapacityPopup в контролера) — не отделна join логика.
function renderTournamentPartnerCapacityPopup(state: LobbyScreenState, light = false): string {
  if (light) {
    const busy = state.tournamentJoinBusy
    return `
      <div data-tournament-partner-capacity-backdrop="1" style="${LIGHT_POPUP_BACKDROP_STYLE}z-index:9600;">
        <div role="dialog" aria-modal="true" style="${LIGHT_POPUP_CARD_STYLE}width:380px;">
          <div style="font-size:18px;font-weight:800;color:#17233C;margin-bottom:10px;">Няма достатъчно места</div>
          <div style="font-size:14px;font-weight:500;color:#111827;line-height:1.5;margin-bottom:18px;">
            Не можете да се запишете с партньор, защото в турнира има само едно свободно място.
          </div>
          ${renderLightPopupButtons(
            `<button type="button" data-tournament-partner-capacity-close="1" style="border:1px solid #D0D5DD;border-radius:8px;background:#FFFFFF;color:#344054;font-family:inherit;font-weight:700;min-height:44px;font-size:14px;cursor:pointer;">Отказ</button>`,
            `<button type="button" data-tournament-partner-capacity-join-solo="1" ${busy ? 'disabled' : ''} class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_3D_BUTTON_STYLE}min-height:44px;font-size:14px;${busy ? 'background:#B9A6F3;cursor:default;' : ''}">${busy ? 'Записване...' : 'Влез сам'}</button>`,
          )}
        </div>
      </div>
    `
  }
  return `
    <div data-tournament-partner-capacity-backdrop="1" style="position:fixed;inset:0;z-index:9600;background:rgba(0,0,0,0.72);display:flex;align-items:center;justify-content:center;padding:16px;">
      <div style="background:#111118;border:1px solid rgba(212,165,32,0.4);border-radius:16px;width:100%;max-width:380px;padding:24px;box-sizing:border-box;">
        <div style="font-size:16px;font-weight:900;color:#d4a520;margin-bottom:12px;">Няма достатъчно места</div>
        <div style="font-size:13px;color:rgba(255,255,255,0.75);line-height:1.5;margin-bottom:18px;">
          Не можете да се запишете с партньор, защото в турнира има само едно свободно място.
        </div>
        <div style="display:flex;gap:10px;">
          <button type="button" data-tournament-partner-capacity-close="1" style="
            flex:1;height:40px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);
            background:transparent;color:rgba(255,255,255,0.75);font-size:13px;font-weight:800;cursor:pointer;
          ">Отказ</button>
          <button type="button" data-tournament-partner-capacity-join-solo="1" ${state.tournamentJoinBusy ? 'disabled' : ''} style="
            flex:1;height:40px;border:0;border-radius:8px;
            background:${state.tournamentJoinBusy ? 'rgba(212,165,32,0.35)' : 'linear-gradient(180deg,#f4c95b 0%,#c98f13 100%)'};
            color:#080808;font-size:13px;font-weight:900;cursor:${state.tournamentJoinBusy ? 'default' : 'pointer'};
          ">${state.tournamentJoinBusy ? 'Записване...' : 'Влез сам'}</button>
        </div>
      </div>
    </div>
  `
}

// Единствен централизиран mapping raw unavailableReason код (§ "BUG #2 —
// БЪЛГАРСКИ ERROR MAPPING") → кратък, user-facing български текст. Кодовете
// идват от getCandidateUnavailableReason (server/src/db/tournamentEconomyStore.ts)
// — общ chokepoint и за friends list-a, и за global search резултатите
// (виж getPartnerCandidatesForTournament/getGlobalPartnerCandidatesForTournament),
// затова един mapping тук покрива и двата source-а, без дублиране.
// НЕ покрива create-invite error reason-ите (already_participant,
// invite_window_closed и т.н.) — тези вече идват готово преведени от
// PARTNER_INVITE_FAILURE_MESSAGES на сървъра (виж result.message в
// submitTournamentPartnerInvite), не се нуждаят от втори mapping тук.
const PARTNER_CANDIDATE_UNAVAILABLE_REASON_LABELS: Record<string, string> = {
  self: 'Това си ти',
  not_registered_human: 'Не може да бъде поканен',
  temporary: 'Не може да бъде поканен',
  blocked: 'Блокиран',
  already_in_tournament: 'Вече участва в турнира',
  active_tournament: 'Участва в друг активен турнир',
}

function formatPartnerCandidateUnavailableReason(reason: string): string {
  return PARTNER_CANDIDATE_UNAVAILABLE_REASON_LABELS[reason] ?? 'Не може да бъде поканен в момента'
}

function renderPartnerCandidateRow(candidate: TournamentPartnerCandidateSnapshot, state: TournamentPartnerSearchSectionState, light = false): string {
  const status = candidate.online ? 'Онлайн' : 'Офлайн'
  const disabledReason = candidate.unavailableReason ? ` (${formatPartnerCandidateUnavailableReason(candidate.unavailableReason)})` : ''
  if (light) {
    // Целият ред е бутонът (същият атрибут/disabled като тъмния); "Покани" е
    // само визуален знак за наличния избор, не отделно действие.
    const isClickable = candidate.eligible && !state.tournamentPartnerInviteBusy
    return `
      <button type="button" data-tournament-partner-invite="${escapeHtml(candidate.profileId)}" ${!candidate.eligible || state.tournamentPartnerInviteBusy ? 'disabled' : ''} style="width:100%;min-width:0;min-height:52px;box-sizing:border-box;border-radius:8px;border:1px solid ${candidate.eligible ? '#E4E7EC' : '#EAECF0'};background:${candidate.eligible ? '#FFFFFF' : '#F9FAFB'};display:flex;align-items:center;gap:10px;padding:8px 10px;font-family:inherit;cursor:${isClickable ? 'pointer' : 'not-allowed'};text-align:left;">
        <span style="position:relative;flex:0 0 auto;display:flex;${candidate.eligible ? '' : 'opacity:0.55;'}">
          ${renderLightTournamentAvatar(candidate.displayName, candidate.avatarUrl, 34)}
          <span aria-hidden="true" style="position:absolute;left:-3px;top:-3px;width:11px;height:11px;box-sizing:border-box;border-radius:50%;border:2px solid #FFFFFF;background:${candidate.online ? '#12B76A' : '#98A2B3'};"></span>
        </span>
        <span style="flex:1 1 auto;min-width:0;display:grid;gap:2px;">
          <span title="${escapeHtml(candidate.displayName)}" style="font-size:14px;font-weight:800;color:${candidate.eligible ? '#111827' : '#667085'};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(candidate.displayName)}</span>
          <span style="font-size:12px;font-weight:600;line-height:1.35;color:${candidate.online ? '#067647' : '#667085'};overflow-wrap:anywhere;">${status}${escapeHtml(disabledReason)}</span>
        </span>
        ${candidate.eligible ? `<span aria-hidden="true" style="flex:0 0 auto;height:30px;padding:0 10px;box-sizing:border-box;border-radius:8px;background:${isClickable ? '#7950E8' : '#D0D5DD'};color:#FFFFFF;font-size:13px;font-weight:800;display:inline-flex;align-items:center;">Покани</span>` : ''}
      </button>
    `
  }
  return `
    <button type="button" data-tournament-partner-invite="${escapeHtml(candidate.profileId)}" ${!candidate.eligible || state.tournamentPartnerInviteBusy ? 'disabled' : ''} style="width:100%;min-height:48px;border-radius:8px;border:1px solid ${candidate.eligible ? 'rgba(212,165,32,0.28)' : 'rgba(255,255,255,0.10)'};background:${candidate.eligible ? 'rgba(212,165,32,0.07)' : 'rgba(255,255,255,0.03)'};display:flex;align-items:center;gap:9px;padding:8px 10px;cursor:${candidate.eligible && !state.tournamentPartnerInviteBusy ? 'pointer' : 'not-allowed'};text-align:left;">
      <span style="width:30px;height:30px;border-radius:999px;background:#171717;overflow:hidden;display:flex;align-items:center;justify-content:center;color:#d4a520;font-size:12px;font-weight:900;flex-shrink:0;">${candidate.avatarUrl ? `<img src="${escapeHtml(candidate.avatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;">` : escapeHtml(candidate.displayName.slice(0, 1).toUpperCase())}</span>
      <span style="min-width:0;display:grid;gap:2px;">
        <span style="font-size:13px;font-weight:900;color:${candidate.eligible ? '#fff' : 'rgba(255,255,255,0.42)'};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(candidate.displayName)}</span>
        <span style="font-size:11px;color:${candidate.online ? '#22c55e' : 'rgba(255,255,255,0.45)'};">${status}${escapeHtml(disabledReason)}</span>
      </span>
    </button>
  `
}

function renderTournamentLeaveConfirmPopup(state: LobbyScreenState, t: TournamentDetailSnapshot, light = false): string {
  if (light) {
    const busy = state.tournamentLeaveBusy
    return `
      <div data-tournament-leave-backdrop="1" style="${LIGHT_POPUP_BACKDROP_STYLE}">
        <div role="dialog" aria-modal="true" style="${LIGHT_POPUP_CARD_STYLE}width:380px;">
          <div style="font-size:18px;font-weight:800;color:#17233C;margin-bottom:10px;">Откажи участие</div>
          <div style="font-size:14px;font-weight:500;color:#111827;line-height:1.5;margin-bottom:16px;">
            Ще получиш обратно <strong style="font-weight:800;">${formatAmount(t.entryFee)} жълтици</strong>. Ще напуснеш турнира.
          </div>
          ${state.tournamentLeaveErrorText ? `
            <div role="alert" style="${LIGHT_ERROR_BOX_STYLE}margin-bottom:14px;">${escapeHtml(state.tournamentLeaveErrorText)}</div>
          ` : ''}
          ${renderLightPopupButtons(
            `<button type="button" data-tournament-leave-close="1" ${busy ? 'disabled' : ''} style="border:1px solid #D0D5DD;border-radius:8px;background:#FFFFFF;color:#344054;font-family:inherit;font-weight:700;min-height:44px;font-size:14px;cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.6' : '1'};">Отказ</button>`,
            `<button type="button" data-tournament-leave-submit="1" ${busy ? 'disabled' : ''} style="border:1px solid #D92D20;border-radius:8px;background:${busy ? '#F97066' : '#D92D20'};color:#FFFFFF;font-family:inherit;font-weight:800;min-height:44px;font-size:14px;cursor:${busy ? 'default' : 'pointer'};">${busy ? 'Отказване...' : 'Потвърди'}</button>`,
          )}
        </div>
      </div>
    `
  }
  return `
    <div data-tournament-leave-backdrop="1" style="position:fixed;inset:0;z-index:9500;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;padding:16px;">
      <div style="background:#111118;border:1px solid rgba(248,113,113,0.4);border-radius:16px;width:100%;max-width:380px;padding:24px;box-sizing:border-box;">
        <div style="font-size:16px;font-weight:900;color:#fca5a5;margin-bottom:12px;">Откажи участие</div>
        <div style="font-size:13px;color:rgba(255,255,255,0.75);line-height:1.5;margin-bottom:16px;">
          Ще получиш обратно <strong style="color:#fff;">${formatAmount(t.entryFee)} жълтици</strong>. Ще напуснеш турнира.
        </div>
        ${state.tournamentLeaveErrorText ? `
          <div style="margin-bottom:14px;padding:8px 10px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:12px;font-weight:700;">${escapeHtml(state.tournamentLeaveErrorText)}</div>
        ` : ''}
        <div style="display:flex;gap:10px;">
          <button type="button" data-tournament-leave-close="1" ${state.tournamentLeaveBusy ? 'disabled' : ''} style="
            flex:1;height:40px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);
            background:transparent;color:rgba(255,255,255,0.75);font-size:13px;font-weight:800;
            cursor:${state.tournamentLeaveBusy ? 'default' : 'pointer'};
          ">Отказ</button>
          <button type="button" data-tournament-leave-submit="1" ${state.tournamentLeaveBusy ? 'disabled' : ''} style="
            flex:1;height:40px;border:0;border-radius:8px;
            background:${state.tournamentLeaveBusy ? 'rgba(248,113,113,0.35)' : 'linear-gradient(180deg,#f87171 0%,#dc2626 100%)'};
            color:#080808;font-size:13px;font-weight:900;cursor:${state.tournamentLeaveBusy ? 'default' : 'pointer'};
          ">${state.tournamentLeaveBusy ? 'Отказване...' : 'Потвърди'}</button>
        </div>
      </div>
    </div>
  `
}

// Светли попъпи за опасни действия (отмяна/отписване) — същите текстове,
// data-* атрибути и busy/грешка състояния като тъмните; бутоните като
// "Откажи участие" (renderTournamentLeaveConfirmPopup).
function renderLightDangerConfirmPopup(options: {
  backdropAttr: string
  title: string
  description: string
  errorText: string | null
  busy: boolean
  closeAttr: string
  closeLabel: string
  submitAttr: string
  submitLabel: string
  busyLabel: string
}): string {
  const busy = options.busy
  return `
    <div ${options.backdropAttr}="1" style="${LIGHT_POPUP_BACKDROP_STYLE}">
      <div role="dialog" aria-modal="true" style="${LIGHT_POPUP_CARD_STYLE}width:400px;">
        <div style="font-size:18px;font-weight:800;color:#B42318;margin-bottom:10px;overflow-wrap:anywhere;">${escapeHtml(options.title)}</div>
        <div style="font-size:14px;font-weight:500;color:#111827;line-height:1.5;margin-bottom:16px;overflow-wrap:anywhere;">
          ${escapeHtml(options.description)}
        </div>
        ${options.errorText ? `
          <div role="alert" style="${LIGHT_ERROR_BOX_STYLE}margin-bottom:14px;overflow-wrap:anywhere;">${escapeHtml(options.errorText)}</div>
        ` : ''}
        ${renderLightPopupButtons(
          `<button type="button" ${options.closeAttr}="1" ${busy ? 'disabled' : ''} style="border:1px solid #D0D5DD;border-radius:8px;background:#FFFFFF;color:#344054;font-family:inherit;font-weight:700;min-height:44px;font-size:14px;cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.6' : '1'};">${escapeHtml(options.closeLabel)}</button>`,
          `<button type="button" ${options.submitAttr}="1" ${busy ? 'disabled' : ''} style="border:1px solid #D92D20;border-radius:8px;background:${busy ? '#F97066' : '#D92D20'};color:#FFFFFF;font-family:inherit;font-weight:800;min-height:44px;font-size:14px;padding:0 8px;cursor:${busy ? 'default' : 'pointer'};">${escapeHtml(busy ? options.busyLabel : options.submitLabel)}</button>`,
        )}
      </div>
    </div>
  `
}

// Светъл попъп с един бутон (без отказ) — "Създателят не желае..." и
// "Виж турнира" при конфликт по време.
function renderLightSingleActionPopup(backdropAttr: string, message: string, buttonAttr: string, buttonLabel: string): string {
  return `
    <div ${backdropAttr}="1" style="${LIGHT_POPUP_BACKDROP_STYLE}z-index:9600;">
      <div role="dialog" aria-modal="true" style="${LIGHT_POPUP_CARD_STYLE}width:380px;">
        <div style="font-size:15px;font-weight:600;color:#111827;line-height:1.5;margin-bottom:18px;overflow-wrap:anywhere;">
          ${escapeHtml(message)}
        </div>
        <button type="button" ${buttonAttr}="1" class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_3D_BUTTON_STYLE}width:100%;min-height:44px;font-size:15px;">${escapeHtml(buttonLabel)}</button>
      </div>
    </div>
  `
}

function renderTournamentCancelConfirmPopup(state: LobbyScreenState, light = false): string {
  if (light) {
    return renderLightDangerConfirmPopup({
      backdropAttr: 'data-tournament-cancel-backdrop',
      title: 'Отмени турнира',
      description: 'Всички записани участници ще получат пълния си вход обратно. Турнирът не може да бъде възстановен.',
      errorText: state.tournamentCancelErrorText,
      busy: state.tournamentCancelBusy,
      closeAttr: 'data-tournament-cancel-close',
      closeLabel: 'Назад',
      submitAttr: 'data-tournament-cancel-submit',
      submitLabel: 'Отмени турнира',
      busyLabel: 'Отменяне...',
    })
  }
  return `
    <div data-tournament-cancel-backdrop="1" style="position:fixed;inset:0;z-index:9500;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;padding:16px;">
      <div style="background:#111118;border:1px solid rgba(248,113,113,0.4);border-radius:16px;width:100%;max-width:400px;padding:24px;box-sizing:border-box;">
        <div style="font-size:16px;font-weight:900;color:#fca5a5;margin-bottom:12px;">Отмени турнира</div>
        <div style="font-size:13px;color:rgba(255,255,255,0.75);line-height:1.5;margin-bottom:16px;">
          Всички записани участници ще получат пълния си вход обратно. Турнирът не може да бъде възстановен.
        </div>
        ${state.tournamentCancelErrorText ? `
          <div style="margin-bottom:14px;padding:8px 10px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:12px;font-weight:700;">${escapeHtml(state.tournamentCancelErrorText)}</div>
        ` : ''}
        <div style="display:flex;gap:10px;">
          <button type="button" data-tournament-cancel-close="1" ${state.tournamentCancelBusy ? 'disabled' : ''} style="
            flex:1;height:40px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);
            background:transparent;color:rgba(255,255,255,0.75);font-size:13px;font-weight:800;
            cursor:${state.tournamentCancelBusy ? 'default' : 'pointer'};
          ">Назад</button>
          <button type="button" data-tournament-cancel-submit="1" ${state.tournamentCancelBusy ? 'disabled' : ''} style="
            flex:1;height:40px;border:0;border-radius:8px;
            background:${state.tournamentCancelBusy ? 'rgba(248,113,113,0.35)' : 'linear-gradient(180deg,#f87171 0%,#dc2626 100%)'};
            color:#080808;font-size:13px;font-weight:900;cursor:${state.tournamentCancelBusy ? 'default' : 'pointer'};
          ">${state.tournamentCancelBusy ? 'Отменяне...' : 'Отмени турнира'}</button>
        </div>
      </div>
    </div>
  `
}

// Creator/admin moderation confirm (§"CONFIRMATION" в task spec-а) — reuse-ва
// точно същия backdrop/card/Отказ+действие shape като
// renderTournamentCancelConfirmPopup по-горе, semantic текст различен за
// team vs entry target (state.tournamentForceRemoveTarget.kind).
function renderTournamentForceRemoveConfirmPopup(state: LobbyScreenState, light = false): string {
  const target = state.tournamentForceRemoveTarget
  if (target === null) return ''
  const isTeam = target.kind === 'team'
  const title = isTeam ? 'Отпиши отбор' : 'Отпиши играч'
  const description = isTeam
    ? 'Ще отпишете този отбор от турнира. Входът на двамата играчи ще бъде възстановен и те няма да могат да се запишат отново в този турнир.'
    : 'Ще отпишете този играч от турнира. Входът му ще бъде възстановен и той няма да може да се запише отново.'
  const submitLabel = isTeam ? 'Отпиши отбор' : 'Отпиши играч'
  const busyLabel = 'Отписване...'
  if (light) {
    return renderLightDangerConfirmPopup({
      backdropAttr: 'data-tournament-force-remove-backdrop',
      title,
      description,
      errorText: state.tournamentForceRemoveErrorText,
      busy: state.tournamentForceRemoveBusy,
      closeAttr: 'data-tournament-force-remove-close',
      closeLabel: 'Отказ',
      submitAttr: 'data-tournament-force-remove-submit',
      submitLabel,
      busyLabel,
    })
  }
  return `
    <div data-tournament-force-remove-backdrop="1" style="position:fixed;inset:0;z-index:9500;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;padding:16px;">
      <div style="background:#111118;border:1px solid rgba(248,113,113,0.4);border-radius:16px;width:100%;max-width:400px;padding:24px;box-sizing:border-box;">
        <div style="font-size:16px;font-weight:900;color:#fca5a5;margin-bottom:12px;">${escapeHtml(title)}</div>
        <div style="font-size:13px;color:rgba(255,255,255,0.75);line-height:1.5;margin-bottom:16px;">
          ${escapeHtml(description)}
        </div>
        ${state.tournamentForceRemoveErrorText ? `
          <div style="margin-bottom:14px;padding:8px 10px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:12px;font-weight:700;">${escapeHtml(state.tournamentForceRemoveErrorText)}</div>
        ` : ''}
        <div style="display:flex;gap:10px;">
          <button type="button" data-tournament-force-remove-close="1" ${state.tournamentForceRemoveBusy ? 'disabled' : ''} style="
            flex:1;height:40px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);
            background:transparent;color:rgba(255,255,255,0.75);font-size:13px;font-weight:800;
            cursor:${state.tournamentForceRemoveBusy ? 'default' : 'pointer'};
          ">Отказ</button>
          <button type="button" data-tournament-force-remove-submit="1" ${state.tournamentForceRemoveBusy ? 'disabled' : ''} style="
            flex:1;height:40px;border:0;border-radius:8px;
            background:${state.tournamentForceRemoveBusy ? 'rgba(248,113,113,0.35)' : 'linear-gradient(180deg,#f87171 0%,#dc2626 100%)'};
            color:#080808;font-size:13px;font-weight:900;cursor:${state.tournamentForceRemoveBusy ? 'default' : 'pointer'};
          ">${state.tournamentForceRemoveBusy ? busyLabel : escapeHtml(submitLabel)}</button>
        </div>
      </div>
    </div>
  `
}

// Rejoin-denial popup (§"REJOIN UX — ТОЧЕН POPUP" в task spec-а) — dedicated
// single-button ("ОК") popup, НЕ browser confirm(), НЕ inline error box в
// join/invite popup-а (тези запазват Отказ/Потвърди за нормални грешки).
// Точният текст идва directно от task spec-а — не се преформулира.
function renderTournamentParticipationBlockedPopup(light = false): string {
  if (light) {
    return renderLightSingleActionPopup('data-tournament-participation-blocked-backdrop', 'Създателят не желае вие да участвате в неговия турнир', 'data-tournament-participation-blocked-close', 'ОК')
  }
  return `
    <div data-tournament-participation-blocked-backdrop="1" style="position:fixed;inset:0;z-index:9600;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;padding:16px;">
      <div style="background:#111118;border:1px solid rgba(248,113,113,0.4);border-radius:16px;width:100%;max-width:380px;padding:24px;box-sizing:border-box;">
        <div style="font-size:13px;color:rgba(255,255,255,0.85);line-height:1.5;margin-bottom:18px;">
          Създателят не желае вие да участвате в неговия турнир
        </div>
        <button type="button" data-tournament-participation-blocked-close="1" style="
          width:100%;height:40px;border:0;border-radius:8px;
          background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);
          color:#080808;font-size:13px;font-weight:900;cursor:pointer;
        ">ОК</button>
      </div>
    </div>
  `
}

// Multi-tournament registration banner — dedicated single-button ("Виж
// турнира") popup, огледално на renderTournamentParticipationBlockedPopup
// по-горе. Споделен popup за ДВАТА blocking case-а (Case A —
// 'registered_tournament_starts_soon', Case B —
// 'scheduled_tournament_time_conflict') от ВСЕКИ реален entry path (solo
// join, partner invite create/accept) — виж §"Не дублирай ненужно popup
// framework-а" в multi-tournament registration task spec-а. Текстът идва
// directno от server-authoritative state.tournamentRegisteredStartsSoonMessage
// (същия message, който вече е в JOIN_FAILURE_MESSAGES/
// PARTNER_INVITE_FAILURE_MESSAGES на сървъра — не се дублира тук). "Виж
// турнира" отваря КОНКРЕТНО блокиращия турнир
// (onTournamentRegisteredStartsSoonView reuse-ва showTournamentDetail с
// blockingTournamentId от отговора), не generic tournaments list.
function renderTournamentRegisteredStartsSoonPopup(state: LobbyScreenState, light = false): string {
  if (light) {
    return renderLightSingleActionPopup('data-tournament-registered-starts-soon-backdrop', state.tournamentRegisteredStartsSoonMessage ?? 'Не можете да се запишете точно сега.', 'data-tournament-registered-starts-soon-view', 'Виж турнира')
  }
  return `
    <div data-tournament-registered-starts-soon-backdrop="1" style="position:fixed;inset:0;z-index:9600;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;padding:16px;">
      <div style="background:#111118;border:1px solid rgba(212,165,32,0.4);border-radius:16px;width:100%;max-width:380px;padding:24px;box-sizing:border-box;">
        <div style="font-size:13px;color:rgba(255,255,255,0.85);line-height:1.5;margin-bottom:18px;">
          ${escapeHtml(state.tournamentRegisteredStartsSoonMessage ?? 'Не можете да се запишете точно сега.')}
        </div>
        <button type="button" data-tournament-registered-starts-soon-view="1" style="
          width:100%;height:40px;border:0;border-radius:8px;
          background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);
          color:#080808;font-size:13px;font-weight:900;cursor:pointer;
        ">Виж турнира</button>
      </div>
    </div>
  `
}

// §"EDIT SCHEDULED START" в task spec-а — намерен, non-generic popup: само
// дата+час, нищо друго (не име/вход/капацитет/формат/etc.). Двете отделни
// <input type="date">/<input type="time"> полета (не combined
// datetime-local) са explicit изискване от task spec-а.
function renderTournamentScheduleEditPopup(state: LobbyScreenState, light = false): string {
  if (light) {
    const busy = state.tournamentScheduleEditBusy
    return `
      <div data-tournament-schedule-edit-backdrop="1" style="${LIGHT_POPUP_BACKDROP_STYLE}">
        <div role="dialog" aria-modal="true" style="${LIGHT_POPUP_CARD_STYLE}width:380px;">
          <div style="font-size:18px;font-weight:800;color:#17233C;margin-bottom:14px;">Редактирай старт</div>
          <div style="display:grid;grid-template-columns:minmax(0,1fr);gap:12px;margin-bottom:16px;">
            <label style="display:grid;min-width:0;">
              <span style="${LIGHT_FIELD_LABEL_STYLE}">Дата на старта</span>
              <input type="date" data-tournament-schedule-edit-date="1" value="${escapeHtml(state.tournamentScheduleEditDateDraft)}" ${busy ? 'disabled' : ''} style="${LIGHT_INPUT_STYLE}min-width:0;">
            </label>
            <label style="display:grid;min-width:0;">
              <span style="${LIGHT_FIELD_LABEL_STYLE}">Час на старта</span>
              <input type="time" data-tournament-schedule-edit-time="1" value="${escapeHtml(state.tournamentScheduleEditTimeDraft)}" ${busy ? 'disabled' : ''} style="${LIGHT_INPUT_STYLE}min-width:0;">
            </label>
          </div>
          ${state.tournamentScheduleEditErrorText ? `
            <div role="alert" style="${LIGHT_ERROR_BOX_STYLE}margin-bottom:14px;overflow-wrap:anywhere;">${escapeHtml(state.tournamentScheduleEditErrorText)}</div>
          ` : ''}
          ${renderLightPopupButtons(
            `<button type="button" data-tournament-schedule-edit-close="1" ${busy ? 'disabled' : ''} style="border:1px solid #D0D5DD;border-radius:8px;background:#FFFFFF;color:#344054;font-family:inherit;font-weight:700;min-height:44px;font-size:14px;cursor:${busy ? 'default' : 'pointer'};opacity:${busy ? '0.6' : '1'};">Отказ</button>`,
            `<button type="button" data-tournament-schedule-edit-submit="1" ${busy ? 'disabled' : ''} class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_3D_BUTTON_STYLE}min-height:44px;font-size:14px;${busy ? 'background:#B9A6F3;cursor:default;' : ''}">${busy ? 'Запазване...' : 'Запази'}</button>`,
          )}
        </div>
      </div>
    `
  }
  return `
    <div data-tournament-schedule-edit-backdrop="1" style="position:fixed;inset:0;z-index:9500;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;padding:16px;">
      <div style="background:#111118;border:1px solid rgba(212,165,32,0.4);border-radius:16px;width:100%;max-width:360px;padding:24px;box-sizing:border-box;">
        <div style="font-size:16px;font-weight:900;color:#d4a520;margin-bottom:16px;">Редактирай старт</div>
        <div style="display:grid;gap:12px;margin-bottom:16px;">
          <label style="display:grid;gap:6px;">
            <span style="font-size:12px;font-weight:800;color:rgba(255,255,255,0.6);">Дата на старта</span>
            <input type="date" data-tournament-schedule-edit-date="1" value="${escapeHtml(state.tournamentScheduleEditDateDraft)}" ${state.tournamentScheduleEditBusy ? 'disabled' : ''} style="width:100%;box-sizing:border-box;padding:10px 12px;background:#1a1a24;border:1px solid rgba(255,255,255,0.18);border-radius:8px;color:#fff;font-size:14px;color-scheme:dark;">
          </label>
          <label style="display:grid;gap:6px;">
            <span style="font-size:12px;font-weight:800;color:rgba(255,255,255,0.6);">Час на старта</span>
            <input type="time" data-tournament-schedule-edit-time="1" value="${escapeHtml(state.tournamentScheduleEditTimeDraft)}" ${state.tournamentScheduleEditBusy ? 'disabled' : ''} style="width:100%;box-sizing:border-box;padding:10px 12px;background:#1a1a24;border:1px solid rgba(255,255,255,0.18);border-radius:8px;color:#fff;font-size:14px;color-scheme:dark;">
          </label>
        </div>
        ${state.tournamentScheduleEditErrorText ? `
          <div style="margin-bottom:14px;padding:8px 10px;border:1px solid rgba(248,113,113,0.4);background:rgba(127,29,29,0.25);border-radius:8px;color:#fecaca;font-size:12px;font-weight:700;">${escapeHtml(state.tournamentScheduleEditErrorText)}</div>
        ` : ''}
        <div style="display:flex;gap:10px;">
          <button type="button" data-tournament-schedule-edit-close="1" ${state.tournamentScheduleEditBusy ? 'disabled' : ''} style="
            flex:1;height:40px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);
            background:transparent;color:rgba(255,255,255,0.75);font-size:13px;font-weight:800;
            cursor:${state.tournamentScheduleEditBusy ? 'default' : 'pointer'};
          ">Отказ</button>
          <button type="button" data-tournament-schedule-edit-submit="1" ${state.tournamentScheduleEditBusy ? 'disabled' : ''} style="
            flex:1;height:40px;border:0;border-radius:8px;
            background:${state.tournamentScheduleEditBusy ? 'rgba(212,165,32,0.35)' : 'linear-gradient(180deg,#f4c95b 0%,#c98f13 100%)'};
            color:#080808;font-size:13px;font-weight:900;cursor:${state.tournamentScheduleEditBusy ? 'default' : 'pointer'};
          ">${state.tournamentScheduleEditBusy ? 'Запазване...' : 'Запази'}</button>
        </div>
      </div>
    </div>
  `
}

// ─── "Как работят турнирите?" — статична SPA страница (route /tournaments/how-it-works) ──

// Цветовете в допълнителните html блокове — тъмната палитра е досегашната
// (desktop и тъмният mobile изход са непроменени), светлата е за телефон.
type HowItWorksPalette = {
  text: string
  calloutBg: string
  calloutBorder: string
  calloutTitle: string
  calloutText: string
  exampleBg: string
  exampleBorder: string
  exampleText: string
  highlightBg: string
  highlightBorder: string
  highlightText: string
}

const HOW_IT_WORKS_DARK_PALETTE: HowItWorksPalette = {
  text: 'rgba(255,255,255,0.78)',
  calloutBg: 'rgba(212,165,32,0.06)',
  calloutBorder: 'rgba(212,165,32,0.22)',
  calloutTitle: '#d4a520',
  calloutText: 'rgba(255,255,255,0.72)',
  exampleBg: 'rgba(255,255,255,0.04)',
  exampleBorder: 'rgba(255,255,255,0.10)',
  exampleText: 'rgba(255,255,255,0.7)',
  highlightBg: 'rgba(212,165,32,0.08)',
  highlightBorder: 'rgba(212,165,32,0.28)',
  highlightText: '#d4a520',
}

const HOW_IT_WORKS_LIGHT_PALETTE: HowItWorksPalette = {
  text: '#111827',
  calloutBg: '#F4F0FF',
  calloutBorder: '#E9E2FF',
  calloutTitle: '#6941C6',
  calloutText: '#111827',
  exampleBg: '#F5F7FC',
  exampleBorder: '#E4E7EC',
  exampleText: '#667085',
  highlightBg: '#F4F0FF',
  highlightBorder: '#D9CCFF',
  highlightText: '#6941C6',
}

type HowItWorksSection = {
  icon: string
  title: string
  paragraphs: string[]
  // Незадължителен допълнителен raw-HTML блок (напр. двата "При запълване"/
  // "Насрочен старт" callout-а, "Играч N — име" примерния списък в shuffle
  // секцията, bullet списъка с ограниченията, победния пример) — рендира се
  // СЛЕД paragraphs. Съдържанието е статично, дефинирано тук в кода (не
  // user input), затова НЕ минава през escapeHtml, за разлика от paragraphs.
  html?: (p: HowItWorksPalette) => string
}

const HOW_IT_WORKS_SECTIONS: HowItWorksSection[] = [
  {
    icon: '🏆',
    title: '1. Създаване на турнир',
    paragraphs: [
      'Турнирът може да бъде за 4, 8 или 16 отбора.',
      'Създателят избира входна такса и по желание парола.',
      'Създателят не се записва автоматично и трябва отделно да се включи.',
      'Турнирът може да бъде „При запълване“ или с „Насрочен старт“.',
    ],
    html: (p) => `
      <div style="display:grid;gap:8px;margin-top:2px;">
        <div style="background:${p.calloutBg};border:1px solid ${p.calloutBorder};border-radius:8px;padding:10px 12px;">
          <div style="font-size:12.5px;font-weight:900;color:${p.calloutTitle};margin-bottom:3px;">При запълване</div>
          <div style="font-size:13px;line-height:1.5;color:${p.calloutText};">Турнирът започва автоматично веднага щом всички места бъдат заети. Ако не се запълни до 1 час, се отменя и входните такси се връщат.</div>
        </div>
        <div style="background:${p.calloutBg};border:1px solid ${p.calloutBorder};border-radius:8px;padding:10px 12px;">
          <div style="font-size:12.5px;font-weight:900;color:${p.calloutTitle};margin-bottom:3px;">Насрочен старт</div>
          <div style="font-size:13px;line-height:1.5;color:${p.calloutText};">Турнирът започва в избрания час, ако всички места са запълнени. Ако към началния час няма достатъчно участници, турнирът се отменя и таксите се връщат.</div>
        </div>
      </div>
    `,
  },
  {
    icon: '🤝',
    title: '2. Участие',
    paragraphs: [
      'Можете да се запишете самостоятелно или да поканите партньор.',
      'Всеки играч плаща собствената си входна такса.',
      'При турнир с парола поканеният партньор приема личната покана, без да въвежда паролата.',
      'При насрочен турнир поканата за партньор трябва да бъде приета навреме преди началото.',
    ],
  },
  {
    icon: '🔀',
    title: '3. Турнир „С разбъркване“',
    paragraphs: [],
    html: (p) => `
      <p style="margin:0 0 6px;font-size:13.5px;line-height:1.55;color:${p.text};">При този режим всички участници се записват поотделно, без предварително избрани партньори.</p>
      <p style="margin:0 0 6px;font-size:13.5px;line-height:1.55;color:${p.text};">До старта се показват само:</p>
      <div style="background:${p.exampleBg};border:1px solid ${p.exampleBorder};border-radius:8px;padding:10px 12px;font-size:13px;line-height:1.7;color:${p.exampleText};margin:0 0 10px;">
        Играч 1 — име<br>Играч 2 — име<br>Играч 3 — име<br>...
      </div>
      <p style="margin:0 0 6px;font-size:13.5px;line-height:1.55;color:${p.text};">Когато турнирът е напълно запълнен и настъпи моментът за старт, сървърът разбърква играчите на случаен принцип и създава отборите.</p>
      <p style="margin:0 0 6px;font-size:13.5px;line-height:1.55;color:${p.text};">Партньорът ви се определя при старта на турнира, непосредствено преди първия мач.</p>
      <p style="margin:0;font-size:13.5px;line-height:1.55;color:${p.text};">След като отборите бъдат създадени, те остават същите до края на турнира.</p>
    `,
  },
  {
    icon: '🗓️',
    title: '4. Участие в няколко турнира',
    paragraphs: [
      'Можете да бъдете записани в повече от един бъдещ турнир с насрочен старт, но има ограничения:',
    ],
    html: (p) => `
      <ul style="margin:0 0 10px;padding-left:18px;font-size:13.5px;line-height:1.6;color:${p.text};">
        <li>ако до турнир, в който вече сте записани, остават по-малко от 60 минути, не можете да се запишете в нов;</li>
        <li>ако два насрочени турнира започват на по-малко от 60 минути един от друг, не можете да участвате и в двата;</li>
        <li>при точно 60 минути разлика записването е позволено;</li>
        <li>ако вече сте записани в турнир „При запълване“, не можете да се запишете в друг;</li>
        <li>ако вече участвате в започнал турнир, също не можете да се включите в нов.</li>
      </ul>
      <p style="margin:0;font-size:13.5px;line-height:1.55;color:${p.text};">При времеви конфликт можете да използвате „Виж турнира“, за да отворите турнира, който блокира записването.</p>
    `,
  },
  {
    icon: '↩️',
    title: '5. Отказване преди старта',
    paragraphs: [
      'Докато турнирът все още е отворен, можете да се откажете от участие. При отказ преди старта входната такса се връща.',
      'Ако турнирът бъде отменен поради недостатъчно участници, всички платени входни такси също се възстановяват.',
    ],
  },
  {
    icon: '🔔',
    title: '6. Начало на мача',
    paragraphs: [
      'Когато вашият мач е готов, ще получите известие.',
      'За първия мач имате до 3 минути да се включите.',
      'За следващите кръгове изчакването е до 20 секунди.',
    ],
  },
  {
    icon: '🤖',
    title: '7. Временно заместване от бот',
    paragraphs: [
      'Ако играч не се включи навреме, бот временно заема неговото място.',
      'Името и аватарът му се запазват, а мястото се обозначава с „БОТ“.',
      'Ако играчът се върне, може да поеме играта от бота.',
      'Ако липсва целият отбор, и двете места се поемат от ботове и мачът продължава — няма автоматична служебна победа за съперника.',
    ],
  },
  {
    icon: '⏭️',
    title: '8. Следващ кръг',
    paragraphs: [
      'Победителят продължава автоматично напред. Докато чака следващия си съперник, може да следи мача, който определя срещу кого ще играе.',
    ],
  },
  {
    icon: '🥇',
    title: '9. Награди и победител',
    paragraphs: [
      '80% от всички входни такси формират наградния фонд.',
      'Победителите получават 65% от фонда.',
      'Финалистите получават 35%.',
      'Наградата на отбора се разделя поравно между двамата играчи.',
      'Няма мач за трето място.',
    ],
    html: (p) => `
      <p style="margin:8px 0 6px;font-size:13.5px;line-height:1.55;color:${p.text};">След края на турнира в прегледа се показва и спечелилият отбор, например:</p>
      <div style="background:${p.highlightBg};border:1px solid ${p.highlightBorder};border-radius:8px;padding:9px 12px;font-size:13px;font-weight:800;color:${p.highlightText};">Победител: Отбор В — Иван и Георги</div>
    `,
  },
]

// Светлата версия (телефон, регистриран) — същото съдържание и навигация.
function renderLightTournamentHowItWorksPage(): string {
  const cardsHtml = HOW_IT_WORKS_SECTIONS.map((section) => `
    <section style="${LIGHT_CARD_STYLE}padding:14px;">
      <h3 style="display:flex;align-items:center;gap:10px;margin:0 0 8px;font-size:15px;font-weight:800;color:#17233C;">
        <span aria-hidden="true" style="font-size:18px;line-height:1;">${section.icon}</span>
        <span>${escapeHtml(section.title)}</span>
      </h3>
      ${section.paragraphs.map((p) => `<p style="margin:0 0 6px;font-size:13.5px;line-height:1.55;color:#111827;">${escapeHtml(p)}</p>`).join('')}
      ${section.html?.(HOW_IT_WORKS_LIGHT_PALETTE) ?? ''}
    </section>
  `).join('')

  return `
    <section data-tournament-how-it-works-light="1" style="display:grid;grid-template-columns:minmax(0,1fr);gap:12px;padding:6px 2px 8px;">
      <button
        type="button"
        data-tournament-how-it-works-back="1"
        aria-label="Назад към турнирите"
        style="${LIGHT_SECONDARY_BUTTON_STYLE}justify-self:start;display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 14px;color:#344054;font-size:13px;"
      >← Назад към турнирите</button>

      <div style="display:grid;gap:6px;">
        ${renderLightTournamentsTitle('Как работят турнирите?')}
        <p style="margin:0;font-size:14px;font-weight:600;line-height:1.5;color:#667085;">Запишете се самостоятелно или с партньор и играйте на директни елиминации до финала.</p>
      </div>

      ${cardsHtml}

      <button type="button" data-tournament-how-it-works-back="1" class="${LIGHT_PRIMARY_3D_BUTTON_CLASS}" style="${LIGHT_PRIMARY_3D_BUTTON_STYLE}width:100%;height:44px;margin-top:6px;font-size:14px;">Към турнирите</button>
    </section>
  `
}

export function renderTournamentHowItWorksPage(isMobile = false, light = false): string {
  if (light) return renderLightTournamentHowItWorksPage()
  const cardsHtml = HOW_IT_WORKS_SECTIONS.map((section) => `
    <section style="background:#0d0d0d;border:1px solid rgba(212,165,32,0.28);border-radius:10px;padding:${isMobile ? '14px' : '16px 18px'};margin-bottom:12px;">
      <h3 style="display:flex;align-items:center;gap:10px;margin:0 0 8px;font-size:${isMobile ? '14px' : '15px'};font-weight:900;color:#d4a520;">
        <span aria-hidden="true" style="font-size:18px;line-height:1;">${section.icon}</span>
        <span>${escapeHtml(section.title)}</span>
      </h3>
      ${section.paragraphs.map((p) => `<p style="margin:0 0 6px;font-size:${isMobile ? '13px' : '13.5px'};line-height:1.55;color:rgba(255,255,255,0.78);">${escapeHtml(p)}</p>`).join('')}
      ${section.html?.(HOW_IT_WORKS_DARK_PALETTE) ?? ''}
    </section>
  `).join('')

  return `
    <section style="padding:0 4px;max-width:720px;margin:0 auto;">
      <button
        type="button"
        data-tournament-how-it-works-back="1"
        aria-label="Назад към турнирите"
        style="
          display:inline-flex;align-items:center;gap:6px;margin-bottom:12px;height:36px;
          padding:0 14px;border-radius:8px;border:1px solid rgba(212,165,32,0.32);
          background:rgba(212,165,32,0.08);color:#d4a520;font-size:13px;font-weight:800;
          cursor:pointer;
        "
      >← Назад към турнирите</button>

      <div style="margin-bottom:18px;">
        <h2 style="font-size:${isMobile ? '20px' : '22px'};font-weight:900;color:#ffffff;margin:0 0 8px;">Как работят турнирите?</h2>
        <p style="margin:0;font-size:13px;line-height:1.5;color:rgba(255,255,255,0.6);">Запишете се самостоятелно или с партньор и играйте на директни елиминации до финала.</p>
      </div>

      ${cardsHtml}

      <div style="display:flex;justify-content:center;margin-top:20px;">
        <button type="button" data-tournament-how-it-works-back="1" style="
          width:100%;max-width:320px;height:44px;border:0;border-radius:8px;
          background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);color:#080808;
          font-size:14px;font-weight:900;cursor:pointer;
        ">Към турнирите</button>
      </div>
    </section>
  `
}

// ─── Client-side валидация преди submit (defense-in-depth, сървърът е authoritative) ──

export function extractTournamentCreateInputFromForm(form: HTMLFormElement): TournamentCreateInput | null {
  const data = new FormData(form)
  const name = String(data.get('name') ?? '').trim()
  const entryFee = Number(data.get('entryFee'))
  const teamCapacity = Number(data.get('teamCapacity') ?? TOURNAMENT_TEAM_CAPACITY_OPTIONS[0])
  const visibility = String(data.get('visibility') ?? 'public') as TournamentVisibility
  const startMode = String(data.get('startMode') ?? 'fill') as TournamentStartMode
  const password = String(data.get('password') ?? '')
  const scheduledStartAtLocal = String(data.get('scheduledStartAt') ?? '')
  const shuffleEnabled = data.get('shuffleEnabled') === '1'

  if (name.length === 0) return null
  if (!Number.isFinite(entryFee)) return null
  if (!Number.isFinite(teamCapacity)) return null

  const input: TournamentCreateInput = { name, entryFee, teamCapacity, visibility, startMode }
  if (shuffleEnabled) {
    input.shuffleEnabled = true
  }
  if (visibility === 'password') {
    input.password = password
  }
  if (startMode === 'scheduled' && scheduledStartAtLocal) {
    const parsed = new Date(scheduledStartAtLocal)
    if (!Number.isNaN(parsed.getTime())) {
      input.scheduledStartAt = parsed.toISOString()
    }
  }
  return input
}

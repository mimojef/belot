// Обща чакалня за „Свара“ и „Не се сърди човече“ (Етап 5).
//
// Само изглед: рисува каквото сървърът е изпратил (местата, участниците,
// създателя, сроковете, наградата) — контролерът на всяка игра подава данните
// и пази своите правила (избор на място в „Свара“, премахване на играч в
// „Човече“, кога може да се стартира). Няма собствено състояние за стаи, места
// или участници.
//
// Видът: тъмно-лилава/черна основа със златни акценти (десктоп) и светлият
// мобилен вариант на лобито (бели карти, лилави акценти). Белот не ползва
// този модул.

import { VIOLET_3D_BUTTON_CLASS } from '../../ui/layout/violet3dButton'
import { renderVoiceSpeakingSlot } from '../voice/ui/voiceSpeakingIndicator'

export type TableWaitingTheme = 'light' | 'dark'

export type TableWaitingOccupant = {
  profileId: string
  displayName: string
  avatarUrl: string | null
  isCreator: boolean
  isSelf: boolean
  /** Допълнителни атрибути на бутона с профила (досегашните data-* на играта). */
  profileAttributes?: string
  /** Значка до ника (напр. „БОТ“ за временните тестови ботове в „Свара“) — готов HTML от контролера. */
  badgeHtml?: string
  /** Кратко състояние под ника (напр. „отсъства“); null — без ред. */
  statusText?: string | null
  /** Действие към мястото (напр. „Премахни“ в „Човече“) — готов HTML от контролера. */
  actionHtml?: string
  /**
   * Малко действие в горния десен ъгъл на аватара (напр. червеното „−“ за отстраняване в „Свара“) —
   * готов HTML от контролера (renderTableWaitingAvatarAction). Не е вътре в бутона с профила.
   */
  avatarActionHtml?: string
  /** Атрибути на контейнера на мястото (досегашните data-* на играта). */
  attributes?: string
}

export type TableWaitingSeat = {
  index: number
  occupant: TableWaitingOccupant | null
}

export type TableWaitingInvite = {
  /** Бутонът се показва само когато поканата реално може да бъде изпратена (заключена чакаща маса със свободно място). */
  available: boolean
  /** Висящите (изпратени и неизтекли) покани от тази връзка. */
  pendingCount: number
}

export type TableWaitingRoomConfig = {
  gameName: string
  iconUrl: string
  theme: TableWaitingTheme
  /** Атрибути на корена (досегашните data-* на играта, напр. data-svara-waiting="1"). */
  rootAttributes: string
  /** Атрибути на реда със състоянието (напр. data-svara-waiting-capacity="1"). */
  summaryAttributes?: string
  entry: number
  /** Сървърната награда за победителя; null — не се показва. */
  prize: number | null
  capacity: number
  seats: readonly TableWaitingSeat[]
  startMode: 'auto' | 'manual'
  turnSeconds: number
  /** Абсолютният сървърен срок за изчакване (ms); null — стара маса без срок. */
  waitExpiresAt: number | null
  locked: boolean
  viewerIsCreator: boolean
  /** Сървърното правило за ръчен старт е изпълнено (сървърът проверява отново). */
  canStart: boolean
  startPending: boolean
  leavePending: boolean
  leaveAttributes: string
  startAttributes: string
  /** Атрибути на „Изчакай в лоби“ (излизане към списъка без напускане на масата); липсва → без бутон. */
  waitInLobbyAttributes?: string
  invite: TableWaitingInvite | null
  /** Сървърното „сега“ за първоначалния текст на отброяването. */
  serverNow: number
  /** Място за текстов/гласов чат и индикатори (Етапи 6/7); липсва — нищо не се показва. */
  communicationHtml?: string
  /**
   * Гласов чат: празни слотове за зеленото микрофонче „говори“ върху аватарите
   * (общият индикатор на Белот). Само на гласова маса, за участник с право на глас.
   */
  voiceSpeaking?: boolean
  /** Досегашните data-* куки на играта по елементи (тестове и обработчици). */
  compat?: TableWaitingCompatAttributes
}

export type TableWaitingCompatAttributes = {
  name?: string
  avatar?: string
  avatarPlaceholder?: string
  creator?: string
  status?: string
  entry?: string
  prize?: string
}

const esc = (value: unknown) => String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]!)
const amountFormatter = new Intl.NumberFormat('bg-BG', { useGrouping: 'always' })
const formatAmount = (value: number): string => amountFormatter.format(value)

const STYLE_ID = 'table-waiting-room-styles'
const CSS = `
.twr { box-sizing:border-box; min-width:0; border-radius:16px; padding:clamp(14px,2.4vw,22px); font-family:inherit; }
.twr *, .twr *::before, .twr *::after { box-sizing:border-box; }
.twr[data-twr-theme="dark"] { background:linear-gradient(160deg,#1c1030 0%,#0e0818 55%,#050308 100%); border:1px solid rgba(212,165,32,.45); color:#fff; box-shadow:0 1px 0 rgba(255,255,255,.04) inset,0 18px 40px rgba(0,0,0,.45); }
.twr[data-twr-theme="light"] { background:#FFFFFF; border:1px solid #E4E7EC; color:#111827; box-shadow:0 1px 2px rgba(16,24,40,.05); padding:14px 12px; border-radius:12px; }
.twr-head { display:flex; align-items:center; gap:12px; min-width:0; }
.twr-icon { width:48px; height:48px; flex:0 0 48px; border-radius:12px; object-fit:contain; display:block; }
.twr[data-twr-theme="dark"] .twr-icon { background:rgba(212,165,32,.08); border:1px solid rgba(212,165,32,.35); padding:4px; }
.twr[data-twr-theme="light"] .twr-icon { width:40px; height:40px; flex-basis:40px; }
.twr-title { min-width:0; flex:1; }
.twr-game { margin:0; font-size:clamp(17px,2.2vw,21px); font-weight:900; line-height:1.2; overflow-wrap:anywhere; }
.twr[data-twr-theme="dark"] .twr-game { color:#f4c95b; }
.twr[data-twr-theme="light"] .twr-game { color:#17233C; font-size:17px; }
.twr-status { margin-top:4px; font-size:13px; font-weight:700; line-height:1.4; }
.twr[data-twr-theme="dark"] .twr-status { color:rgba(255,255,255,.72); }
.twr[data-twr-theme="light"] .twr-status { color:#667085; font-size:12.5px; }
.twr-badge { display:inline-flex; align-items:center; gap:4px; height:22px; padding:0 8px; border-radius:999px; font-size:11px; font-weight:800; white-space:nowrap; vertical-align:middle; }
.twr[data-twr-theme="dark"] .twr-badge { background:rgba(139,92,246,.18); border:1px solid rgba(167,139,250,.5); color:#ddd6fe; }
.twr[data-twr-theme="light"] .twr-badge { background:#F4F0FF; border:1px solid #D9CCFF; color:#6941C6; }
.twr-chips { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; margin-top:14px; }
.twr-chip { min-width:0; border-radius:12px; padding:9px 10px; }
.twr[data-twr-theme="dark"] .twr-chip { background:rgba(255,255,255,.04); border:1px solid rgba(255,255,255,.1); }
.twr[data-twr-theme="light"] .twr-chip { background:#F9FAFB; border:1px solid #EAECF0; }
.twr-chip-label { font-size:11px; font-weight:700; letter-spacing:.02em; }
.twr[data-twr-theme="dark"] .twr-chip-label { color:rgba(255,255,255,.55); }
.twr[data-twr-theme="light"] .twr-chip-label { color:#667085; }
.twr-chip-value { display:flex; align-items:center; gap:5px; margin-top:3px; font-size:14px; font-weight:800; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.twr-chip-value img { width:16px; height:16px; flex:0 0 16px; object-fit:contain; }
.twr[data-twr-theme="dark"] .twr-chip-prize .twr-chip-value { color:#f4c95b; }
.twr[data-twr-theme="light"] .twr-chip-prize .twr-chip-value { color:#B54708; }
.twr[data-twr-theme="dark"] .twr-chip-urgent .twr-chip-value { color:#fca5a5; }
.twr[data-twr-theme="light"] .twr-chip-urgent .twr-chip-value { color:#B42318; }
.twr-seats { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; margin-top:16px; }
.twr-seat { position:relative; min-width:0; min-height:76px; border-radius:14px; padding:10px; display:flex; flex-direction:column; justify-content:center; gap:8px; }
.twr[data-twr-theme="dark"] .twr-seat-taken { background:linear-gradient(180deg,rgba(139,92,246,.14) 0%,rgba(255,255,255,.03) 100%); border:1px solid rgba(167,139,250,.35); }
.twr[data-twr-theme="dark"] .twr-seat-self { border-color:rgba(212,165,32,.65); }
.twr[data-twr-theme="light"] .twr-seat-taken { background:#F9FAFB; border:1px solid #E4E7EC; }
.twr[data-twr-theme="light"] .twr-seat-self { border-color:#B692F6; background:#FAF7FF; }
.twr-seat-free { align-items:center; justify-content:center; min-height:76px; text-align:center; }
.twr[data-twr-theme="dark"] .twr-seat-free { border:1.5px dashed rgba(255,255,255,.22); background:rgba(255,255,255,.02); color:rgba(255,255,255,.68); }
.twr[data-twr-theme="light"] .twr-seat-free { border:1.5px dashed #D0D5DD; background:#FFFFFF; color:#667085; }
.twr-seat-plus { width:30px; height:30px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-size:20px; font-weight:900; line-height:1; }
.twr[data-twr-theme="dark"] .twr-seat-plus { border:1px solid rgba(255,255,255,.2); color:rgba(255,255,255,.5); }
.twr[data-twr-theme="light"] .twr-seat-plus { border:1px solid #D0D5DD; color:#98A2B3; }
.twr-seat-free-text { font-size:12px; font-weight:800; }
.twr-seat-label { font-size:10.5px; font-weight:700; opacity:.75; }
.twr-person { display:flex; align-items:center; gap:10px; min-width:0; width:100%; border:0; padding:0; background:transparent; color:inherit; font:inherit; text-align:left; cursor:pointer; }
.twr-avatar { position:relative; width:46px; height:46px; flex:0 0 46px; border-radius:12px; overflow:visible; }
.twr-avatar-inner { width:100%; height:100%; border-radius:12px; overflow:hidden; display:flex; align-items:center; justify-content:center; font-size:19px; font-weight:900; }
.twr-avatar-inner img { width:100%; height:100%; object-fit:cover; display:block; }
.twr[data-twr-theme="dark"] .twr-avatar-inner { background:#120b1e; border:1px solid rgba(167,139,250,.45); color:#c4b5fd; }
.twr[data-twr-theme="dark"] .twr-creator .twr-avatar-inner { border:2px solid #d4a520; box-shadow:0 0 0 3px rgba(212,165,32,.18); }
.twr[data-twr-theme="light"] .twr-avatar-inner { background:#F4F0FF; border:1px solid #D9CCFF; color:#6941C6; }
.twr[data-twr-theme="light"] .twr-creator .twr-avatar-inner { border:2px solid #7950E8; }
.twr-crown { position:absolute; top:-8px; right:-8px; width:20px; height:20px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-size:11px; }
.twr[data-twr-theme="dark"] .twr-crown { background:#d4a520; color:#1a1200; border:2px solid #0e0818; }
.twr[data-twr-theme="light"] .twr-crown { background:#7950E8; color:#fff; border:2px solid #fff; }
.twr-person-text { min-width:0; flex:1; display:flex; flex-direction:column; gap:2px; }
.twr-name { font-size:13.5px; font-weight:800; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.twr-role { font-size:11px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.twr[data-twr-theme="dark"] .twr-role { color:rgba(255,255,255,.55); }
.twr[data-twr-theme="dark"] .twr-role-creator { color:#f4c95b; }
.twr[data-twr-theme="light"] .twr-role { color:#667085; }
.twr[data-twr-theme="light"] .twr-role-creator { color:#6941C6; }
.twr-avatar-action { position:absolute; left:calc(10px + 46px - 12px); top:50%; margin-top:calc(-23px - 12px); width:24px; height:24px; padding:0; border-radius:50%; border:2px solid #fff; background:#D92D20; color:#fff; display:flex; align-items:center; justify-content:center; font:inherit; font-size:18px; font-weight:900; line-height:1; cursor:pointer; z-index:4; box-shadow:0 1px 4px rgba(0,0,0,.35); }
.twr-avatar-action::after { content:''; position:absolute; inset:-10px; border-radius:50%; }
.twr-avatar-action:hover { background:#B42318; }
.twr-avatar-action[disabled] { cursor:not-allowed; opacity:.55; }
.twr[data-twr-theme="dark"] .twr-avatar-action { border-color:#0e0818; }
.twr-comm:empty { display:none; }
.twr-comm { margin-top:14px; }
.twr-actions { display:flex; flex-wrap:wrap; gap:10px; margin-top:16px; }
.twr-btn { flex:1 1 160px; min-width:0; height:46px; padding:0 16px; border-radius:12px; font:inherit; font-size:14.5px; font-weight:900; cursor:pointer; white-space:nowrap; display:inline-flex; align-items:center; justify-content:center; gap:8px; }
.twr-btn[disabled] { cursor:not-allowed; opacity:.55; }
.twr[data-twr-theme="dark"] .twr-btn-start { border:1px solid rgba(244,201,91,.55); background:linear-gradient(135deg,#f6d27a 0%,#d4a520 55%,#c98f13 100%); color:#1a1200; box-shadow:0 1px 0 rgba(255,255,255,.25) inset,0 8px 20px rgba(212,165,32,.22); }
.twr[data-twr-theme="light"] .twr-btn-start { border:0; color:#fff; }
.twr[data-twr-theme="dark"] .twr-btn-invite { border:1px solid rgba(167,139,250,.6); background:rgba(139,92,246,.16); color:#ede9fe; }
.twr[data-twr-theme="light"] .twr-btn-invite { border:1px solid #D0D5DD; background:#FFFFFF; color:#6941C6; }
.twr[data-twr-theme="dark"] .twr-btn-leave { border:1px solid rgba(248,113,113,.45); background:rgba(127,29,29,.12); color:#fecaca; }
.twr[data-twr-theme="light"] .twr-btn-leave { border:1px solid #FECDCA; background:#FFFFFF; color:#B42318; }
.twr[data-twr-theme="dark"] .twr-btn-lobby { border:1px solid rgba(255,255,255,.28); background:rgba(255,255,255,.06); color:#f8fafc; }
.twr[data-twr-theme="light"] .twr-btn-lobby { border:1px solid #D0D5DD; background:#FFFFFF; color:#344054; }
.twr-invite-count { display:inline-flex; align-items:center; justify-content:center; min-width:20px; height:20px; padding:0 6px; border-radius:999px; font-size:11px; font-weight:900; }
.twr[data-twr-theme="dark"] .twr-invite-count { background:rgba(212,165,32,.9); color:#1a1200; }
.twr[data-twr-theme="light"] .twr-invite-count { background:#7950E8; color:#fff; }
.twr-hint { margin-top:10px; font-size:12px; font-weight:700; line-height:1.45; }
.twr[data-twr-theme="dark"] .twr-hint { color:rgba(255,255,255,.55); }
.twr[data-twr-theme="light"] .twr-hint { color:#667085; }
@media (max-width: 560px) {
  .twr-chips { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .twr-seats { gap:8px; }
  .twr-avatar { width:40px; height:40px; flex-basis:40px; }
  .twr-avatar-action { left:calc(10px + 40px - 12px); margin-top:calc(-20px - 12px); }
  .twr-name { font-size:12.5px; }
}
`

export function ensureTableWaitingRoomStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.appendChild(style)
}

/** „Остават 08:42“ — от абсолютния сървърен срок; след него — сървърът закрива масата. */
export function formatTableWaitRemaining(expiresAt: number, serverNow: number): string {
  const remainingMs = expiresAt - serverNow
  if (remainingMs <= 0) return 'Изтича…'
  const totalSeconds = Math.ceil(remainingMs / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `Остават ${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

const URGENT_MS = 60_000

/**
 * Обновява само текста на отброяването всяка секунда (без прерисуване на
 * чакалнята). Срокът е абсолютен и сървърен — refresh/reconnect не го
 * изчисляват наново. Връща функция за спиране.
 */
export function bindTableWaitingCountdown(root: ParentNode, getServerNow: () => number): () => void {
  const update = (): boolean => {
    const items = Array.from(root.querySelectorAll<HTMLElement>('[data-table-waiting-countdown]'))
    const now = getServerNow()
    for (const item of items) {
      const expiresAt = Number(item.dataset.expiresAt)
      if (!Number.isFinite(expiresAt)) continue
      const text = formatTableWaitRemaining(expiresAt, now)
      if (item.textContent !== text) item.textContent = text
      item.closest('.twr-chip')?.classList.toggle('twr-chip-urgent', expiresAt - now <= URGENT_MS)
    }
    return items.length > 0
  }
  if (!update()) return () => {}
  const timer = setInterval(update, 1000)
  return () => clearInterval(timer)
}

function statusText(config: TableWaitingRoomConfig, occupied: number): string {
  const free = Math.max(0, config.capacity - occupied)
  if (free > 0) return `Чакаме още ${free} ${free === 1 ? 'играч' : 'играчи'}`
  if (config.startMode === 'auto') return 'Масата е пълна — играта започва'
  return config.viewerIsCreator ? 'Масата е пълна — можеш да стартираш' : 'Масата е пълна — чакаме създателя да стартира'
}

function seatHtml(seat: TableWaitingSeat, theme: TableWaitingTheme, compat: TableWaitingCompatAttributes, voiceSpeaking = false): string {
  const label = `Място ${seat.index + 1}`
  const occupant = seat.occupant
  if (!occupant) {
    return `<div class="twr-seat twr-seat-free" data-table-waiting-seat="${seat.index}" data-table-waiting-free="1" aria-label="${esc(label)}: свободно">
      <span class="twr-seat-plus" aria-hidden="true">+</span>
      <span class="twr-seat-free-text">Свободно място</span>
      <span class="twr-seat-label">${esc(label)}</span>
    </div>`
  }
  const name = occupant.displayName.trim() || 'Профилът не е достъпен'
  const avatar = occupant.avatarUrl
    ? `<img src="${esc(occupant.avatarUrl)}" alt="" draggable="false" data-table-waiting-avatar="1" ${compat.avatar ?? ''}>`
    : `<span aria-hidden="true" data-table-waiting-avatar-placeholder="1" ${compat.avatarPlaceholder ?? ''}>${esc(name.charAt(0).toUpperCase())}</span>`
  const role = occupant.isCreator
    ? `<span class="twr-role twr-role-creator" data-table-waiting-creator="1" ${compat.creator ?? ''}>Създател${occupant.isSelf ? ' · Ти' : ''}</span>`
    : `<span class="twr-role">${occupant.isSelf ? 'Ти' : esc(label)}</span>`
  const status = occupant.statusText ? `<span class="twr-role" data-table-waiting-status="1" ${compat.status ?? ''}>${esc(occupant.statusText)}</span>` : ''
  return `<div class="twr-seat twr-seat-taken${occupant.isSelf ? ' twr-seat-self' : ''}${occupant.isCreator ? ' twr-creator' : ''}" data-table-waiting-seat="${seat.index}" data-table-waiting-occupant="${esc(occupant.profileId)}" ${occupant.attributes ?? ''}>
      <button type="button" class="twr-person" ${occupant.profileAttributes ?? ''} aria-label="${esc(`${label}: ${name}${occupant.isCreator ? ' (създател)' : ''}`)}">
        <span class="twr-avatar"><span class="twr-avatar-inner">${avatar}</span>${voiceSpeaking ? renderVoiceSpeakingSlot(occupant.profileId, { sizePx: 18, insetPx: -6, corner: 'top-left', zIndex: 3, force: true }) : ''}${occupant.isCreator ? `<span class="twr-crown" aria-hidden="true">${theme === 'dark' ? '♛' : '★'}</span>` : ''}</span>
        <span class="twr-person-text"><span class="twr-name" title="${esc(name)}" data-table-waiting-name="1" ${compat.name ?? ''}>${esc(name)}</span>${occupant.badgeHtml ?? ''}${role}${status}</span>
      </button>
      ${occupant.avatarActionHtml ?? ''}
      ${occupant.actionHtml ?? ''}
    </div>`
}

/**
 * Малкото червено кръгло бутонче с бял знак „−“ в горния десен ъгъл на аватара (отстраняване на играч).
 * Позиционира се спрямо мястото (.twr-seat), не е вътре в бутона с профила; attributes — data-* на играта.
 */
export function renderTableWaitingAvatarAction(input: { attributes: string; label: string; disabled?: boolean }): string {
  return `<button type="button" class="twr-avatar-action" data-table-waiting-avatar-action="1" ${input.attributes} aria-label="${esc(input.label)}" title="${esc(input.label)}"${input.disabled ? ' disabled aria-busy="true"' : ''}><span aria-hidden="true">−</span></button>`
}

/** Чакалнята — HTML за mount-а на играта (стиловете — ensureTableWaitingRoomStyles). */
export function renderTableWaitingRoom(config: TableWaitingRoomConfig): string {
  const occupied = config.seats.filter((seat) => seat.occupant !== null).length
  const coin = '<img src="/assets/lobby/icon-coin.png" alt="" aria-hidden="true">'
  const countdown = config.waitExpiresAt === null
    ? '<span data-table-waiting-no-deadline="1">Без срок</span>'
    : `<span data-table-waiting-countdown="1" data-expires-at="${config.waitExpiresAt}">${esc(formatTableWaitRemaining(config.waitExpiresAt, config.serverNow))}</span>`
  const urgent = config.waitExpiresAt !== null && config.waitExpiresAt - config.serverNow <= URGENT_MS
  const chip = (label: string, value: string, extra = '', attributes = '') => `<div class="twr-chip ${extra}" ${attributes}><div class="twr-chip-label">${label}</div><div class="twr-chip-value">${value}</div></div>`
  const chips = [
    chip('Вход', `${coin}<span>${formatAmount(config.entry)}</span>`, '', `data-table-waiting-entry="1" ${config.compat?.entry ?? ''}`),
    chip('Награда', config.prize === null ? '<span>—</span>' : `${coin}<span>${formatAmount(config.prize)}</span>`, 'twr-chip-prize', `data-table-waiting-prize="1" ${config.compat?.prize ?? ''}`),
    chip('Места', `<span>${occupied}/${config.capacity} заети</span>`, '', 'data-table-waiting-occupancy="1"'),
    chip('Старт', `<span>${config.startMode === 'manual' ? 'Ръчен' : 'При запълване'}</span>`, '', 'data-table-waiting-start-mode="1"'),
    chip('Време за ход', `<span>${config.turnSeconds} секунди</span>`, '', 'data-table-waiting-turn="1"'),
    chip('Изчакване', countdown, urgent ? 'twr-chip-urgent' : '', 'data-table-waiting-wait="1"'),
  ].join('')
  const lightPrimary = config.theme === 'light' ? ` lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}` : ''
  const showStart = config.startMode === 'manual' && config.viewerIsCreator
  const startButton = showStart
    ? `<button type="button" class="twr-btn twr-btn-start${lightPrimary}" data-table-waiting-start="1" ${config.startAttributes} ${config.canStart && !config.startPending ? '' : 'disabled'}${config.startPending ? ' aria-busy="true"' : ''}>${config.startPending ? 'Стартиране…' : 'Стартирай'}</button>`
    : ''
  const inviteButton = config.invite?.available
    ? `<button type="button" class="twr-btn twr-btn-invite" data-table-waiting-invite-open="1">Покани приятели${config.invite.pendingCount > 0 ? ` <span class="twr-invite-count" data-table-waiting-invite-count="1">${config.invite.pendingCount}</span>` : ''}</button>`
    : ''
  const leaveButton = `<button type="button" class="twr-btn twr-btn-leave" data-table-waiting-leave="1" ${config.leaveAttributes} ${config.leavePending ? 'disabled aria-busy="true"' : ''}>${config.leavePending ? 'Напускане…' : 'Напусни масата'}</button>`
  const waitInLobbyButton = config.waitInLobbyAttributes === undefined
    ? ''
    : `<button type="button" class="twr-btn twr-btn-lobby" data-table-waiting-lobby="1" ${config.waitInLobbyAttributes}>Изчакай в лоби</button>`
  const hint = config.startMode === 'manual' && config.viewerIsCreator && !config.canStart
    ? '<div class="twr-hint" data-table-waiting-hint="1">„Стартирай“ става активен, когато всички места са заети.</div>'
    : ''
  return `<section class="twr" data-twr-theme="${config.theme}" data-table-waiting="1" ${config.rootAttributes}>
    <div class="twr-head">
      <img class="twr-icon" src="${esc(config.iconUrl)}" alt="" aria-hidden="true" width="48" height="48" decoding="async">
      <div class="twr-title">
        <h2 class="twr-game">${esc(config.gameName)} ${config.locked ? '<span class="twr-badge" data-table-waiting-locked="1">Заключена</span>' : ''}</h2>
        <div class="twr-status" data-table-waiting-status-line="1" ${config.summaryAttributes ?? ''}>${esc(statusText(config, occupied))}</div>
      </div>
    </div>
    <div class="twr-chips">${chips}</div>
    <div class="twr-seats" data-table-waiting-seats="${config.capacity}">${config.seats.map((seat) => seatHtml(seat, config.theme, config.compat ?? {}, config.voiceSpeaking === true)).join('')}</div>
    <div class="twr-comm" data-table-waiting-communication="1">${config.communicationHtml ?? ''}</div>
    <div class="twr-actions">${startButton}${inviteButton}${waitInLobbyButton}${leaveButton}</div>
    ${hint}
  </section>`
}

// Общи покани от чакалнята за „Свара“ и „Не се сърди човече“ (Етап 5).
//
// Само клиентски изглед върху готовия сървърен протокол от Етап 3А
// (invite_to_table / cancel_table_invite / respond_table_invite и
// table_invite_* съобщенията; сървърът — server/src/tables/tableInviteService.ts).
// Всички правила остават на сървъра: само заключени чакащи маси, само приятели,
// блокирания, достъп до играта, 60 s валидност, най-много 16 висящи покани.
// Приемането НЕ сяда — получателят избира свободно място сам (обичайното
// присъединяване на играта, където правото се проверява отново).
//
// Изборът на приятели и получената покана са в собствен слой под <body>
// (видими от всеки екран на лобито). Няма втора система за стаи или участници.

import type {
  TableInviteGameId,
  TableInviteRejectionCode,
  TableInviteServerMessage,
} from '../network/createGameServerClient'

export type TableInviteFriend = {
  profileId: string
  displayName: string
  avatarUrl: string | null
  isOnline: boolean
  isInGame: boolean
}

export type TableInviteControllerDeps = {
  loadFriends: () => Promise<TableInviteFriend[] | null>
  sendInvite: (gameId: TableInviteGameId, tableId: string, toProfileIds: string[]) => void
  cancelInvite: (gameId: TableInviteGameId, inviteId: string) => void
  respond: (gameId: TableInviteGameId, inviteId: string, accept: boolean) => void
  /** Поканата е приета (сървърът потвърди правото) — към масата, за да избере място. */
  onAccepted: (gameId: TableInviteGameId, tableId: string) => void
  /** Брой висящи покани се е променил — чакалнята обновява значката. */
  onPendingChange: (gameId: TableInviteGameId) => void
  getServerNow: () => number
  isLightTheme: () => boolean
}

type OutgoingInvite = { inviteId: string; gameId: TableInviteGameId; tableId: string; toProfileId: string; expiresAt: number }
type IncomingInvite = { inviteId: string; gameId: TableInviteGameId; tableId: string; fromDisplayName: string; fromAvatarUrl: string | null; expiresAt: number }
type PickerTable = { gameId: TableInviteGameId; tableId: string; seatedProfileIds: string[]; freeSeats: number }

const GAME_NAMES: Record<TableInviteGameId, string> = { svara: 'Свара', ludo: 'Не се сърди човече', domino: 'Домино' }

const REJECTION_TEXT: Record<TableInviteRejectionCode, string> = {
  invalid_target: 'Не може да бъде поканен',
  not_friend: 'Не сте приятели',
  blocked: 'Не може да бъде поканен',
  no_game_access: 'Няма достъп до играта',
  already_seated: 'Вече е на масата',
  already_invited: 'Вече има покана',
  table_full: 'Масата е пълна',
  invite_limit: 'Достигнат е лимитът на поканите',
}
/** Отказите, при които повторен опит няма смисъл, докато нещо не се промени. */
const FINAL_REJECTIONS = new Set<TableInviteRejectionCode>(['not_friend', 'blocked', 'no_game_access', 'already_seated', 'invalid_target', 'already_invited'])

const esc = (value: unknown) => String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]!)

const STYLE_ID = 'table-invite-styles'
const CSS = `
.tiv-backdrop { position:fixed; inset:0; z-index:9600; display:flex; align-items:center; justify-content:center; padding:16px; background:rgba(5,3,10,.62); font-family:system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif; }
.tiv-box { box-sizing:border-box; width:min(100%,420px); max-height:min(88dvh,640px); display:flex; flex-direction:column; border-radius:16px; padding:18px; position:relative; }
.tiv-box *, .tiv-box *::before, .tiv-box *::after { box-sizing:border-box; }
.tiv-box[data-tiv-theme="dark"] { background:linear-gradient(160deg,#1c1030 0%,#0e0818 60%,#050308 100%); border:1px solid rgba(212,165,32,.5); color:#fff; box-shadow:0 24px 60px rgba(0,0,0,.6); }
.tiv-box[data-tiv-theme="light"] { background:#fff; border:1px solid #E4E7EC; color:#111827; box-shadow:0 24px 60px rgba(16,24,40,.25); }
.tiv-close { position:absolute; top:10px; right:10px; width:34px; height:34px; border-radius:10px; border:0; background:transparent; color:inherit; font-size:18px; cursor:pointer; opacity:.7; }
.tiv-title { margin:0 36px 4px 0; font-size:18px; font-weight:900; }
.tiv-box[data-tiv-theme="dark"] .tiv-title { color:#f4c95b; }
.tiv-sub { font-size:12.5px; font-weight:700; line-height:1.45; opacity:.72; }
.tiv-search { width:100%; height:40px; margin-top:12px; border-radius:10px; padding:0 12px; font:inherit; font-size:14px; }
.tiv-box[data-tiv-theme="dark"] .tiv-search { background:rgba(255,255,255,.05); border:1px solid rgba(255,255,255,.16); color:#fff; }
.tiv-box[data-tiv-theme="light"] .tiv-search { background:#fff; border:1px solid #D0D5DD; color:#111827; }
.tiv-list { margin-top:12px; overflow-y:auto; display:flex; flex-direction:column; gap:8px; min-height:60px; }
.tiv-row { display:flex; align-items:center; gap:10px; border-radius:12px; padding:8px 10px; min-width:0; }
.tiv-box[data-tiv-theme="dark"] .tiv-row { background:rgba(255,255,255,.04); border:1px solid rgba(255,255,255,.08); }
.tiv-box[data-tiv-theme="light"] .tiv-row { background:#F9FAFB; border:1px solid #EAECF0; }
.tiv-avatar { width:38px; height:38px; flex:0 0 38px; border-radius:10px; overflow:hidden; display:flex; align-items:center; justify-content:center; font-weight:900; }
.tiv-avatar img { width:100%; height:100%; object-fit:cover; display:block; }
.tiv-box[data-tiv-theme="dark"] .tiv-avatar { background:#120b1e; border:1px solid rgba(167,139,250,.45); color:#c4b5fd; }
.tiv-box[data-tiv-theme="light"] .tiv-avatar { background:#F4F0FF; border:1px solid #D9CCFF; color:#6941C6; }
.tiv-info { min-width:0; flex:1; display:flex; flex-direction:column; gap:2px; }
.tiv-name { font-size:13.5px; font-weight:800; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.tiv-state { font-size:11.5px; font-weight:700; opacity:.7; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.tiv-state-online { color:#22c55e; opacity:1; }
.tiv-state-note { color:#f59e0b; opacity:1; }
.tiv-btn { flex:0 0 auto; height:36px; padding:0 14px; border-radius:10px; font:inherit; font-size:13px; font-weight:900; cursor:pointer; white-space:nowrap; }
.tiv-btn[disabled] { cursor:not-allowed; opacity:.5; }
.tiv-box[data-tiv-theme="dark"] .tiv-btn-primary { border:1px solid rgba(244,201,91,.55); background:linear-gradient(135deg,#f6d27a 0%,#d4a520 55%,#c98f13 100%); color:#1a1200; }
.tiv-box[data-tiv-theme="light"] .tiv-btn-primary { border:0; background:#7950E8; color:#fff; }
.tiv-box[data-tiv-theme="dark"] .tiv-btn-secondary { border:1px solid rgba(255,255,255,.22); background:transparent; color:#fff; }
.tiv-box[data-tiv-theme="light"] .tiv-btn-secondary { border:1px solid #D0D5DD; background:#fff; color:#344054; }
.tiv-empty { padding:18px 6px; text-align:center; font-size:13px; font-weight:700; opacity:.7; }
.tiv-notice { margin-top:10px; padding:8px 10px; border-radius:10px; font-size:12.5px; font-weight:800; line-height:1.4; }
.tiv-box[data-tiv-theme="dark"] .tiv-notice { background:rgba(248,113,113,.12); border:1px solid rgba(248,113,113,.35); color:#fecaca; }
.tiv-box[data-tiv-theme="light"] .tiv-notice { background:#FEF3F2; border:1px solid #FECDCA; color:#B42318; }
.tiv-incoming-head { display:flex; align-items:center; gap:12px; }
.tiv-incoming-head .tiv-avatar { width:52px; height:52px; flex-basis:52px; border-radius:14px; font-size:20px; }
.tiv-incoming-text { font-size:15px; font-weight:800; line-height:1.4; }
.tiv-actions { display:flex; gap:10px; margin-top:16px; }
.tiv-actions .tiv-btn { flex:1 1 0; height:44px; font-size:14.5px; }
.tiv-toast { position:fixed; left:50%; bottom:calc(84px + env(safe-area-inset-bottom,0px)); transform:translateX(-50%); z-index:9650; max-width:min(92vw,420px); padding:10px 16px; border-radius:12px; font:800 13.5px/1.4 system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif; background:#1c1030; color:#fff; border:1px solid rgba(212,165,32,.55); box-shadow:0 12px 30px rgba(0,0,0,.35); text-align:center; }
`

function ensureStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.appendChild(style)
}

function formatSeconds(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function avatarHtml(name: string, url: string | null): string {
  return url ? `<img src="${esc(url)}" alt="" draggable="false">` : `<span aria-hidden="true">${esc((name.trim() || '?').charAt(0).toUpperCase())}</span>`
}

export function createTableInviteController(deps: TableInviteControllerDeps) {
  const outgoing = new Map<string, OutgoingInvite>()
  /**
   * Масите, за които ТОЗИ профил има право за сядане (приета покана) — от
   * table_invite_accept_confirmed и от сървърното състояние (table_invite_state)
   * след refresh. Само за изгледа („+“ / „Необходима е покана“); сядането
   * проверява сървърът.
   */
  const authorized: Record<TableInviteGameId, Set<string>> = { svara: new Set(), ludo: new Set(), domino: new Set() }
  /** profileId-та със заявка в движение (до table_invite_result) — по маса. */
  const inFlight = new Set<string>()
  /** Отказите от последната заявка — по маса и профил. */
  const notes = new Map<string, { code: TableInviteRejectionCode }>()
  const incoming: IncomingInvite[] = []
  let incomingResponding: string | null = null
  let incomingError: string | null = null
  let picker: PickerTable | null = null
  let friends: TableInviteFriend[] | null = null
  let friendsRequest = 0
  let pickerNotice: string | null = null
  let query = ''
  let host: HTMLElement | null = null
  let toastElement: HTMLElement | null = null
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let tickTimer: ReturnType<typeof setInterval> | null = null

  const key = (gameId: string, tableId: string, profileId: string) => `${gameId}:${tableId}:${profileId}`

  function ensureHost(): HTMLElement {
    if (host && host.isConnected) return host
    ensureStyles()
    host = document.createElement('div')
    host.setAttribute('data-table-invite-host', '1')
    host.addEventListener('click', handleClick)
    host.addEventListener('input', handleInput)
    document.body.appendChild(host)
    return host
  }

  function outgoingFor(gameId: TableInviteGameId, tableId: string): OutgoingInvite[] {
    return [...outgoing.values()].filter((invite) => invite.gameId === gameId && invite.tableId === tableId)
  }

  function theme(): 'light' | 'dark' {
    return deps.isLightTheme() ? 'light' : 'dark'
  }

  function pickerHtml(): string {
    if (picker === null) return ''
    const table = picker
    const now = deps.getServerNow()
    const pending = outgoingFor(table.gameId, table.tableId)
    const normalized = query.trim().toLocaleLowerCase('bg')
    const candidates = friends === null
      ? null
      : friends
        .filter((friend) => !table.seatedProfileIds.includes(friend.profileId))
        .sort((a, b) => Number(b.isOnline && !b.isInGame) - Number(a.isOnline && !a.isInGame) || a.displayName.localeCompare(b.displayName, 'bg'))
    let list: string
    if (candidates === null) list = '<div class="tiv-empty">Зарежда…</div>'
    else if (candidates.length === 0) list = '<div class="tiv-empty" data-table-invite-empty="1">Нямаш приятели, които да поканиш.</div>'
    else {
      list = candidates.map((friend) => {
        const sent = pending.find((invite) => invite.toProfileId === friend.profileId)
        const busy = inFlight.has(key(table.gameId, table.tableId, friend.profileId))
        const note = notes.get(key(table.gameId, table.tableId, friend.profileId))
        const availability = friend.isInGame ? 'В игра' : friend.isOnline ? 'Онлайн' : 'Офлайн'
        const state = sent
          ? `<span class="tiv-state tiv-state-online" data-table-invite-sent="1">Изпратена · <span data-table-invite-expires="${sent.expiresAt}">${formatSeconds(sent.expiresAt, now)}</span></span>`
          : note
            ? `<span class="tiv-state tiv-state-note" data-table-invite-note="${note.code}">${esc(REJECTION_TEXT[note.code])}</span>`
            : `<span class="tiv-state${friend.isOnline && !friend.isInGame ? ' tiv-state-online' : ''}">${availability}</span>`
        const button = sent
          ? `<button type="button" class="tiv-btn tiv-btn-secondary" data-table-invite-cancel="${esc(sent.inviteId)}">Отмени</button>`
          : `<button type="button" class="tiv-btn tiv-btn-primary" data-table-invite-send="${esc(friend.profileId)}" ${busy || (note && FINAL_REJECTIONS.has(note.code)) || table.freeSeats <= 0 ? 'disabled' : ''}>${busy ? 'Изпраща…' : 'Покани'}</button>`
        const hidden = normalized !== '' && !friend.displayName.toLocaleLowerCase('bg').includes(normalized)
        return `<div class="tiv-row" data-table-invite-friend="${esc(friend.profileId)}" data-name="${esc(friend.displayName.toLocaleLowerCase('bg'))}" ${hidden ? 'hidden' : ''}>
          <span class="tiv-avatar">${avatarHtml(friend.displayName, friend.avatarUrl)}</span>
          <span class="tiv-info"><span class="tiv-name">${esc(friend.displayName)}</span>${state}</span>
          ${button}
        </div>`
      }).join('')
    }
    return `<div class="tiv-backdrop" data-table-invite-picker-backdrop="1">
      <div class="tiv-box" data-tiv-theme="${theme()}" data-table-invite-picker="${table.gameId}" role="dialog" aria-modal="true" aria-label="Покани приятели">
        <button type="button" class="tiv-close" data-table-invite-picker-close="1" aria-label="Затвори">✕</button>
        <h2 class="tiv-title">Покани приятели</h2>
        <div class="tiv-sub">Свободни места: ${table.freeSeats} · Поканата важи 60 секунди. Поканеният сам избира свободно място.</div>
        <input type="search" class="tiv-search" data-table-invite-search="1" placeholder="Търси приятел…" autocomplete="off" maxlength="64" value="${esc(query)}">
        <div class="tiv-list" data-table-invite-list="1">${list}</div>
        ${pickerNotice ? `<div class="tiv-notice" role="alert" data-table-invite-picker-notice="1">${esc(pickerNotice)}</div>` : ''}
      </div>
    </div>`
  }

  function incomingHtml(): string {
    const invite = incoming[0]
    if (!invite) return ''
    const now = deps.getServerNow()
    const responding = incomingResponding === invite.inviteId
    return `<div class="tiv-backdrop" data-table-invite-incoming-backdrop="1">
      <div class="tiv-box" data-tiv-theme="${theme()}" data-table-invite-incoming="${esc(invite.inviteId)}" role="alertdialog" aria-modal="true" aria-label="Покана за игра">
        <div class="tiv-incoming-head">
          <span class="tiv-avatar">${avatarHtml(invite.fromDisplayName, invite.fromAvatarUrl)}</span>
          <div class="tiv-incoming-text"><span data-table-invite-from="1">${esc(invite.fromDisplayName || 'Приятел')}</span> те кани на маса за „${esc(GAME_NAMES[invite.gameId])}“</div>
        </div>
        <div class="tiv-sub" style="margin-top:10px;">Валидна още <span data-table-invite-expires="${invite.expiresAt}">${formatSeconds(invite.expiresAt, now)}</span>. След приемане избери свободно място на масата.</div>
        ${incomingError ? `<div class="tiv-notice" role="alert" data-table-invite-incoming-error="1">${esc(incomingError)}</div>` : ''}
        <div class="tiv-actions">
          ${incomingError
            ? '<button type="button" class="tiv-btn tiv-btn-secondary" data-table-invite-dismiss="1">Затвори</button>'
            : `<button type="button" class="tiv-btn tiv-btn-secondary" data-table-invite-decline="1" ${responding ? 'disabled' : ''}>Откажи</button>
          <button type="button" class="tiv-btn tiv-btn-primary" data-table-invite-accept="1" ${responding ? 'disabled aria-busy="true"' : ''}>${responding ? 'Приемане…' : 'Приеми'}</button>`}
        </div>
      </div>
    </div>`
  }

  function render(): void {
    const html = `${pickerHtml()}${incomingHtml()}`
    if (html === '' && !host) { syncTick(); return }
    const root = ensureHost()
    const search = root.querySelector<HTMLInputElement>('[data-table-invite-search]')
    const hadFocus = search !== null && document.activeElement === search
    const scrollTop = root.querySelector<HTMLElement>('[data-table-invite-list]')?.scrollTop ?? 0
    root.innerHTML = html
    const list = root.querySelector<HTMLElement>('[data-table-invite-list]')
    if (list) list.scrollTop = scrollTop
    if (hadFocus) {
      const next = root.querySelector<HTMLInputElement>('[data-table-invite-search]')
      next?.focus()
      next?.setSelectionRange(next.value.length, next.value.length)
    }
    syncTick()
  }

  function syncTick(): void {
    const needed = picker !== null || incoming.length > 0
    if (needed && tickTimer === null) {
      tickTimer = setInterval(() => {
        const now = deps.getServerNow()
        host?.querySelectorAll<HTMLElement>('[data-table-invite-expires]').forEach((element) => {
          const text = formatSeconds(Number(element.dataset.tableInviteExpires), now)
          if (element.textContent !== text) element.textContent = text
        })
      }, 1000)
    } else if (!needed && tickTimer !== null) {
      clearInterval(tickTimer)
      tickTimer = null
    }
  }

  function toast(text: string): void {
    ensureStyles()
    toastElement?.remove()
    if (toastTimer !== null) clearTimeout(toastTimer)
    const element = document.createElement('div')
    element.className = 'tiv-toast'
    element.setAttribute('role', 'status')
    element.setAttribute('data-table-invite-toast', '1')
    element.textContent = text
    document.body.appendChild(element)
    toastElement = element
    toastTimer = setTimeout(() => { element.remove(); if (toastElement === element) toastElement = null; toastTimer = null }, 4000)
  }

  async function loadFriends(): Promise<void> {
    const request = ++friendsRequest
    let result: TableInviteFriend[] | null = null
    try { result = await deps.loadFriends() } catch { result = null }
    if (request !== friendsRequest || picker === null) return
    if (result === null) {
      friends = []
      pickerNotice = 'Списъкът с приятели не можа да се зареди. Опитай отново.'
    } else friends = result
    render()
  }

  function closePicker(): void {
    if (picker === null) return
    picker = null
    friendsRequest++
    pickerNotice = null
    query = ''
    render()
  }

  function dropTableState(gameId: TableInviteGameId, tableId: string): void {
    let changed = false
    for (const [inviteId, invite] of outgoing) {
      if (invite.gameId === gameId && invite.tableId === tableId) { outgoing.delete(inviteId); changed = true }
    }
    const prefix = `${gameId}:${tableId}:`
    for (const entry of [...inFlight]) if (entry.startsWith(prefix)) inFlight.delete(entry)
    for (const entry of [...notes.keys()]) if (entry.startsWith(prefix)) notes.delete(entry)
    if (changed) deps.onPendingChange(gameId)
  }

  function handleClick(event: Event): void {
    const target = event.target as HTMLElement | null
    if (!target) return
    if (target.closest('[data-table-invite-picker-close]') || target.matches('[data-table-invite-picker-backdrop]')) { closePicker(); return }
    const send = target.closest<HTMLElement>('[data-table-invite-send]')
    if (send && picker !== null && !send.hasAttribute('disabled')) {
      const profileId = send.dataset.tableInviteSend!
      const itemKey = key(picker.gameId, picker.tableId, profileId)
      if (inFlight.has(itemKey)) return
      inFlight.add(itemKey)
      notes.delete(itemKey)
      pickerNotice = null
      deps.sendInvite(picker.gameId, picker.tableId, [profileId])
      render()
      return
    }
    const cancel = target.closest<HTMLElement>('[data-table-invite-cancel]')
    if (cancel) {
      const invite = outgoing.get(cancel.dataset.tableInviteCancel!)
      if (invite) { cancel.setAttribute('disabled', ''); deps.cancelInvite(invite.gameId, invite.inviteId) }
      return
    }
    const invite = incoming[0]
    if (!invite) return
    if (target.closest('[data-table-invite-accept]') && incomingResponding === null) {
      incomingResponding = invite.inviteId
      deps.respond(invite.gameId, invite.inviteId, true)
      render()
      return
    }
    if (target.closest('[data-table-invite-decline]') && incomingResponding === null) {
      // Отказът няма потвърждение към получателя — поканата се консумира на сървъра.
      deps.respond(invite.gameId, invite.inviteId, false)
      incoming.shift()
      incomingError = null
      render()
      return
    }
    if (target.closest('[data-table-invite-dismiss]')) {
      incoming.shift()
      incomingError = null
      incomingResponding = null
      render()
    }
  }

  function handleInput(event: Event): void {
    const input = (event.target as HTMLElement | null)?.closest<HTMLInputElement>('[data-table-invite-search]')
    if (!input) return
    query = input.value
    const normalized = query.trim().toLocaleLowerCase('bg')
    host?.querySelectorAll<HTMLElement>('[data-table-invite-friend]').forEach((row) => {
      row.hidden = normalized !== '' && !(row.dataset.name ?? '').includes(normalized)
    })
  }

  function handleServerMessage(message: TableInviteServerMessage): void {
    switch (message.type) {
      case 'table_invite_state': {
        // Сървърното състояние замества локалното за играта (refresh/повторно отваряне):
        // само собствените още валидни покани и собствените права за сядане.
        for (const [inviteId, invite] of outgoing) if (invite.gameId === message.gameId) outgoing.delete(inviteId)
        if (message.tableId !== null) {
          for (const item of message.outgoing) {
            outgoing.set(item.inviteId, { inviteId: item.inviteId, gameId: message.gameId, tableId: message.tableId, toProfileId: item.toProfileId, expiresAt: item.expiresAt })
          }
        }
        authorized[message.gameId] = new Set(message.authorizedTableIds)
        // Получените покани (след refresh): сървърът е авторитетен за играта —
        // махат се изтеклите/отговорените, добавят се липсващите (без дубли).
        if (message.incoming !== undefined) {
          const live = new Set(message.incoming.map((item) => item.inviteId))
          for (let i = incoming.length - 1; i >= 0; i -= 1) {
            const item = incoming[i]!
            if (item.gameId === message.gameId && !live.has(item.inviteId) && item.inviteId !== incomingResponding) {
              incoming.splice(i, 1)
              if (i === 0) incomingError = null
            }
          }
          for (const item of message.incoming) {
            if (!incoming.some((existing) => existing.inviteId === item.inviteId)) {
              incoming.push({ inviteId: item.inviteId, gameId: message.gameId, tableId: item.tableId, fromDisplayName: item.fromDisplayName, fromAvatarUrl: item.fromAvatarUrl, expiresAt: item.expiresAt })
            }
          }
        }
        deps.onPendingChange(message.gameId)
        render()
        return
      }
      case 'table_invite_result': {
        for (const item of message.sent) {
          inFlight.delete(key(message.gameId, message.tableId, item.toProfileId))
          outgoing.set(item.inviteId, { inviteId: item.inviteId, gameId: message.gameId, tableId: message.tableId, toProfileId: item.toProfileId, expiresAt: item.expiresAt })
        }
        for (const item of message.rejected) {
          const itemKey = key(message.gameId, message.tableId, item.toProfileId)
          inFlight.delete(itemKey)
          notes.set(itemKey, { code: item.code })
        }
        if (message.sent.length > 0) deps.onPendingChange(message.gameId)
        render()
        return
      }
      case 'table_invite_error': {
        const current = incoming[0]
        if (message.inviteId !== undefined && current?.inviteId === message.inviteId) {
          incomingResponding = null
          incomingError = message.message
        } else if (message.inviteId !== undefined && outgoing.has(message.inviteId)) {
          // Отмяна на вече приключила покана — тя не е висяща.
          outgoing.delete(message.inviteId)
          deps.onPendingChange(message.gameId)
        } else {
          if (picker !== null) {
            const prefix = `${picker.gameId}:${picker.tableId}:`
            for (const entry of [...inFlight]) if (entry.startsWith(prefix)) inFlight.delete(entry)
          }
          if (picker !== null) pickerNotice = message.message
          else toast(message.message)
        }
        render()
        return
      }
      case 'table_invite_received': {
        if (!incoming.some((item) => item.inviteId === message.inviteId)) {
          incoming.push({ inviteId: message.inviteId, gameId: message.gameId, tableId: message.tableId, fromDisplayName: message.fromDisplayName, fromAvatarUrl: message.fromAvatarUrl, expiresAt: message.expiresAt })
        }
        render()
        return
      }
      case 'table_invite_cancelled':
      case 'table_invite_expired': {
        const index = incoming.findIndex((item) => item.inviteId === message.inviteId)
        if (index >= 0) {
          incoming.splice(index, 1)
          if (index === 0) { incomingResponding = null; incomingError = null }
          toast(message.type === 'table_invite_expired' ? 'Поканата изтече.' : 'Поканата беше отменена.')
        }
        if (outgoing.delete(message.inviteId)) deps.onPendingChange(message.gameId)
        render()
        return
      }
      case 'table_invite_accepted':
      case 'table_invite_declined': {
        if (outgoing.delete(message.inviteId)) deps.onPendingChange(message.gameId)
        const name = message.toDisplayName || 'Приятелят'
        toast(message.type === 'table_invite_accepted' ? `${name} прие поканата и може да седне на масата.` : `${name} отказа поканата.`)
        render()
        return
      }
      case 'table_invite_accept_confirmed': {
        const index = incoming.findIndex((item) => item.inviteId === message.inviteId)
        if (index >= 0) incoming.splice(index, 1)
        incomingResponding = null
        incomingError = null
        authorized[message.gameId].add(message.tableId)
        render()
        deps.onAccepted(message.gameId, message.tableId)
        return
      }
    }
  }

  return {
    /** Отваря избора на приятели за собствената чакаща маса (само при available от чакалнята). */
    openPicker(table: PickerTable): void {
      picker = { ...table, seatedProfileIds: [...table.seatedProfileIds] }
      friends = null
      pickerNotice = null
      query = ''
      render()
      void loadFriends()
    },
    /**
     * Актуалното състояние на собствената маса от сървърния snapshot. null или
     * недостъпни покани (започнала/закрита/пълна) → изборът се затваря, а
     * висящите покани на старата маса се забравят (сървърът ги е отменил).
     */
    syncTable(gameId: TableInviteGameId, table: { tableId: string; seatedProfileIds: string[]; freeSeats: number; available: boolean } | null): void {
      for (const invite of [...outgoing.values()]) {
        if (invite.gameId === gameId && (table === null || !table.available || invite.tableId !== table.tableId)) dropTableState(gameId, invite.tableId)
      }
      if (picker === null || picker.gameId !== gameId) return
      if (table === null || !table.available || table.tableId !== picker.tableId) { closePicker(); return }
      const changed = picker.freeSeats !== table.freeSeats || picker.seatedProfileIds.join('\n') !== table.seatedProfileIds.join('\n')
      if (!changed) return
      picker = { gameId, tableId: table.tableId, seatedProfileIds: [...table.seatedProfileIds], freeSeats: table.freeSeats }
      render()
    },
    pendingCount(gameId: TableInviteGameId, tableId: string): number {
      return outgoingFor(gameId, tableId).length
    },
    /** Има ли този профил право за сядане на заключената маса (по последните сървърни данни). */
    isAuthorized(gameId: TableInviteGameId, tableId: string): boolean {
      return authorized[gameId].has(tableId)
    },
    isTableInviteMessage(message: { type: string }): message is TableInviteServerMessage {
      return message.type.startsWith('table_invite_')
    },
    handleServerMessage,
    destroy(): void {
      if (tickTimer !== null) clearInterval(tickTimer)
      tickTimer = null
      if (toastTimer !== null) clearTimeout(toastTimer)
      toastElement?.remove()
      host?.remove()
      host = null
    },
  }
}

export type TableInviteController = ReturnType<typeof createTableInviteController>

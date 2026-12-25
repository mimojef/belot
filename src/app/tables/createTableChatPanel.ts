// Етап 6: текстовият чат в чакалнята (общият tableChatService на сървъра —
// table_chat_* съобщенията). Засега го ползва „Свара“; Белот остава със
// своя чат в чакалнята (private_room_chat_*).
//
// Правило: текстов чат има САМО в чакалнята; след старта на мача остава само
// VIP гласовият чат (сървърът отказва текстови съобщения — not_member).
// Един и същ DOM възел за чакалнята: след всяко прерисуване само се премества
// обратно в слота (appendChild) — въведеният текст, скролът и историята не се
// губят, панелите не се дублират. Членството решава сървърът.

import type { PrivateRoomChatMessageSnapshot } from '../network/createGameServerClient'

export type TableChatPanelTarget = { gameId: string; tableId: string }
export type TableChatPanelTheme = 'dark' | 'light'

export type TableChatPanelDeps = {
  subscribe: (gameId: string, tableId: string) => void
  unsubscribe: (gameId: string, tableId: string) => void
  send: (gameId: string, tableId: string, body: string, requestId: string) => void
  getSelfProfileId: () => string | null
  /** Ново съобщение от ДРУГ участник (не историята и не ехото на собственото) — напр. за значка „непрочетени“ върху бутона на чата в играта (Домино, Етап 7В). */
  onIncomingMessage?: () => void
  doc?: Document
}

export type TableChatPanel = {
  /** Масата (null — няма чат). Нова маса → нов абонамент (история от сървъра). */
  setTarget: (target: TableChatPanelTarget | null) => void
  /** table_chat_history / table_chat_message / table_chat_error; true — обработено. */
  handleServerMessage: (message: { type: string }) => boolean
  /** Чакалнята: панелът се вгражда в host (същият възел). */
  mountInline: (host: Element | null, theme: TableChatPanelTheme) => void
  /** Нова WS връзка: историята се зарежда отново (пропуснатите съобщения). */
  resync: () => void
  dispose: () => void
}

const STYLE_ID = 'pika-table-chat-panel-styles'
export const TABLE_CHAT_MAX_BODY_LENGTH = 300
const SEND_TIMEOUT_MS = 10_000

const STYLES = `
  .tcp { box-sizing:border-box; display:grid; grid-template-columns:minmax(0,1fr); grid-template-rows:auto minmax(0,1fr) auto auto; border-radius:12px; overflow:hidden; font-family:inherit; }
  .tcp *, .tcp *::before, .tcp *::after { box-sizing:border-box; }
  .tcp--inline { height:280px; width:100%; }
  .tcp-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 12px; font-size:12px; font-weight:900; letter-spacing:.05em; text-transform:uppercase; }
  .tcp-scroll { overflow-y:auto; overscroll-behavior:contain; padding:10px 12px; display:flex; flex-direction:column; gap:6px; }
  .tcp-empty { margin:auto; font-size:13px; font-weight:700; text-align:center; }
  .tcp-row { display:flex; }
  .tcp-row--own { justify-content:flex-end; }
  .tcp-bubble { max-width:82%; padding:6px 10px; border-radius:12px 12px 12px 4px; }
  .tcp-row--own .tcp-bubble { border-radius:12px 12px 4px 12px; }
  .tcp-sender { font-size:11px; font-weight:900; margin-bottom:1px; }
  .tcp-body { font-size:13px; font-weight:600; word-break:break-word; white-space:pre-wrap; }
  .tcp-time { margin-top:2px; font-size:10px; font-weight:700; }
  .tcp-error { padding:4px 12px; font-size:11px; font-weight:800; }
  .tcp-error:empty { display:none; }
  .tcp-form { display:flex; gap:8px; padding:8px; }
  .tcp-input { flex:1; min-width:0; height:38px; border-radius:8px; padding:0 10px; font-size:16px; font-weight:600; outline:none; font-family:inherit; }
  .tcp-send { flex:0 0 auto; height:38px; padding:0 14px; border-radius:8px; border:0; font-size:13px; font-weight:900; cursor:pointer; font-family:inherit; }
  .tcp-send:disabled { opacity:.55; cursor:not-allowed; }
  @media (min-width: 641px) { .tcp-input { font-size:13px; } }

  .tcp--dark { background:rgba(10,10,12,.94); border:1px solid rgba(212,165,32,.45); color:#f8fafc; box-shadow:0 10px 28px rgba(0,0,0,.55); }
  .tcp--dark.tcp--inline { background:rgba(255,255,255,.03); border-color:rgba(255,255,255,.10); box-shadow:none; }
  .tcp--dark .tcp-head { color:rgba(255,255,255,.55); border-bottom:1px solid rgba(255,255,255,.08); }
  .tcp--dark .tcp-empty { color:rgba(255,255,255,.32); }
  .tcp--dark .tcp-bubble { background:#1e1e1e; border:1px solid rgba(255,255,255,.10); }
  .tcp--dark .tcp-row--own .tcp-bubble { background:rgba(212,165,32,.16); border-color:rgba(212,165,32,.32); }
  .tcp--dark .tcp-sender { color:#d4a520; }
  .tcp--dark .tcp-time { color:rgba(255,255,255,.35); }
  .tcp--dark .tcp-error { color:#fca5a5; }
  .tcp--dark .tcp-form { border-top:1px solid rgba(255,255,255,.08); }
  .tcp--dark .tcp-input { border:1px solid rgba(255,255,255,.16); background:#141414; color:#f8fafc; }
  .tcp--dark .tcp-send { background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%); color:#101010; }

  .tcp--light { background:#FFFFFF; border:1px solid #E4E7EC; color:#111827; box-shadow:0 1px 2px rgba(16,24,40,.05); }
  .tcp--light .tcp-head { color:#667085; border-bottom:1px solid #EAECF0; }
  .tcp--light .tcp-empty { color:#98A2B3; }
  .tcp--light .tcp-bubble { background:#F2F4F7; border:1px solid #EAECF0; }
  .tcp--light .tcp-row--own .tcp-bubble { background:#F4F0FF; border-color:#D9CCFF; }
  .tcp--light .tcp-sender { color:#6941C6; }
  .tcp--light .tcp-body { color:#17233C; }
  .tcp--light .tcp-time { color:#98A2B3; }
  .tcp--light .tcp-error { color:#B42318; }
  .tcp--light .tcp-form { border-top:1px solid #EAECF0; }
  .tcp--light .tcp-input { border:1px solid #D0D5DD; background:#FFFFFF; color:#111827; }
  .tcp--light .tcp-send { background:#7950E8; color:#FFFFFF; }

`

const esc = (value: unknown) => String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]!)

function formatTime(createdAt: number): string {
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function isSnapshot(value: unknown): value is PrivateRoomChatMessageSnapshot {
  const v = value as Record<string, unknown> | null
  return typeof v === 'object' && v !== null && typeof v.messageId === 'string' && typeof v.body === 'string'
    && typeof v.senderDisplayName === 'string' && typeof v.seq === 'number' && typeof v.createdAt === 'number'
    && (v.senderProfileId === null || typeof v.senderProfileId === 'string')
}

export function createTableChatPanel(deps: TableChatPanelDeps): TableChatPanel {
  const doc = deps.doc ?? document
  if (doc.getElementById(STYLE_ID) === null) {
    const style = doc.createElement('style')
    style.id = STYLE_ID
    style.textContent = STYLES
    doc.head.appendChild(style)
  }

  let target: TableChatPanelTarget | null = null
  let messages: PrivateRoomChatMessageSnapshot[] = []
  let errorText = ''
  let pendingRequestId: string | null = null
  let pendingTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  // ── Постоянните възли ──
  const panel = doc.createElement('section')
  panel.setAttribute('data-table-chat-panel', '1')
  panel.setAttribute('aria-label', 'Чат на масата')
  panel.innerHTML = `
    <div class="tcp-head"><span>Чат на масата</span></div>
    <div class="tcp-scroll" data-table-chat-scroll="1" role="log" aria-live="polite"></div>
    <div class="tcp-error" data-table-chat-error="1" role="status"></div>
    <form class="tcp-form" data-table-chat-form="1" autocomplete="off">
      <input class="tcp-input" data-table-chat-input="1" type="text" maxlength="${TABLE_CHAT_MAX_BODY_LENGTH}" placeholder="Напиши съобщение…" aria-label="Съобщение">
      <button type="submit" class="tcp-send" data-table-chat-send="1">Изпрати</button>
    </form>`
  const scroll = panel.querySelector<HTMLElement>('[data-table-chat-scroll]')!
  const errorElement = panel.querySelector<HTMLElement>('[data-table-chat-error]')!
  const form = panel.querySelector<HTMLFormElement>('[data-table-chat-form]')!
  const input = panel.querySelector<HTMLInputElement>('[data-table-chat-input]')!
  const sendButton = panel.querySelector<HTMLButtonElement>('[data-table-chat-send]')!

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    submit()
  })
  // Клавишите в чата не стигат до игровите клавишни комбинации.
  input.addEventListener('keydown', (event) => event.stopPropagation())

  function setPending(requestId: string | null): void {
    pendingRequestId = requestId
    if (pendingTimer !== null) { clearTimeout(pendingTimer); pendingTimer = null }
    if (requestId !== null) {
      pendingTimer = setTimeout(() => {
        pendingTimer = null
        if (pendingRequestId === requestId) {
          pendingRequestId = null
          errorText = 'Няма отговор от сървъра. Опитай отново.'
          renderStatus()
        }
      }, SEND_TIMEOUT_MS)
    }
    renderStatus()
  }

  function submit(): void {
    if (target === null || pendingRequestId !== null) return
    const body = input.value.trim()
    if (body === '') return
    const requestId = `tc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    errorText = ''
    setPending(requestId)
    try { deps.send(target.gameId, target.tableId, body, requestId) } catch { setPending(null) }
  }

  function renderStatus(): void {
    if (errorElement.textContent !== errorText) errorElement.textContent = errorText
    const disabled = target === null || pendingRequestId !== null
    if (sendButton.disabled !== disabled) sendButton.disabled = disabled
    if (pendingRequestId !== null) sendButton.setAttribute('aria-busy', 'true')
    else sendButton.removeAttribute('aria-busy')
  }

  function nearBottom(): boolean {
    return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40
  }
  function scrollToBottom(): void {
    scroll.scrollTop = scroll.scrollHeight
  }

  function renderMessages(): void {
    const stick = nearBottom()
    const self = deps.getSelfProfileId()
    scroll.innerHTML = messages.length === 0
      ? '<div class="tcp-empty" data-table-chat-empty="1">Все още няма съобщения.</div>'
      : messages.map((message) => {
        const own = message.senderProfileId !== null && message.senderProfileId === self
        return `<div class="tcp-row${own ? ' tcp-row--own' : ''}" data-table-chat-message="${esc(message.messageId)}">
          <div class="tcp-bubble">
            ${own ? '' : `<div class="tcp-sender">${esc(message.senderDisplayName)}</div>`}
            <div class="tcp-body">${esc(message.body)}</div>
            <div class="tcp-time">${formatTime(message.createdAt)}</div>
          </div>
        </div>`
      }).join('')
    if (stick) scrollToBottom()
  }

  function setTheme(theme: TableChatPanelTheme): void {
    const className = `tcp tcp--${theme} tcp--inline`
    if (panel.className !== className) panel.className = className
  }

  function reset(): void {
    messages = []
    errorText = ''
    setPending(null)
    input.value = ''
    renderMessages()
  }

  function detach(): void {
    panel.remove()
  }

  renderMessages()
  renderStatus()

  return {
    setTarget(next) {
      if (disposed) return
      const same = next !== null && target !== null && next.gameId === target.gameId && next.tableId === target.tableId
      if (same) return
      if (target !== null) {
        try { deps.unsubscribe(target.gameId, target.tableId) } catch { /* без значение */ }
      }
      target = next
      reset()
      if (next === null) { detach(); return }
      try { deps.subscribe(next.gameId, next.tableId) } catch { /* следващата връзка ще опита отново */ }
    },
    handleServerMessage(message) {
      if (message.type !== 'table_chat_history' && message.type !== 'table_chat_message' && message.type !== 'table_chat_error') return false
      const m = message as Record<string, unknown>
      if (disposed || target === null || m.gameId !== target.gameId || m.tableId !== target.tableId) return true
      if (message.type === 'table_chat_history') {
        const list = Array.isArray(m.messages) ? m.messages.filter(isSnapshot) : []
        messages = [...list].sort((a, b) => a.seq - b.seq)
        renderMessages()
        return true
      }
      if (message.type === 'table_chat_message') {
        const echoRequestId = m.requestId
        if (!isSnapshot(m)) return true
        const snapshot: PrivateRoomChatMessageSnapshot = { seq: m.seq, messageId: m.messageId, senderProfileId: m.senderProfileId, senderDisplayName: m.senderDisplayName, body: m.body, createdAt: m.createdAt }
        if (!messages.some((existing) => existing.messageId === snapshot.messageId)) {
          messages = [...messages, snapshot].sort((a, b) => a.seq - b.seq).slice(-100)
          renderMessages()
          if (snapshot.senderProfileId !== null && snapshot.senderProfileId !== deps.getSelfProfileId()) {
            try { deps.onIncomingMessage?.() } catch { /* значката никога не спира чата */ }
          }
        }
        if (typeof echoRequestId === 'string' && echoRequestId === pendingRequestId) {
          input.value = ''
          errorText = ''
          setPending(null)
        }
        return true
      }
      // table_chat_error
      if (typeof m.requestId === 'string' && m.requestId === pendingRequestId) setPending(null)
      if (m.code === 'not_member' && typeof m.requestId !== 'string') return true // абонамент преди авторитетното място — без шум
      errorText = typeof m.message === 'string' ? m.message : 'Съобщението не можа да бъде изпратено.'
      renderStatus()
      return true
    },
    mountInline(host, theme) {
      if (disposed || target === null || host === null) return
      setTheme(theme)
      if (panel.parentElement !== host) {
        host.appendChild(panel)
        scrollToBottom()
      }
    },
    resync() {
      if (disposed || target === null) return
      try { deps.subscribe(target.gameId, target.tableId) } catch { /* следващата връзка */ }
    },
    dispose() {
      disposed = true
      if (pendingTimer !== null) clearTimeout(pendingTimer)
      if (target !== null) {
        try { deps.unsubscribe(target.gameId, target.tableId) } catch { /* без значение */ }
      }
      target = null
      detach()
    },
  }
}

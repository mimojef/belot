// Неблокираща лента за връзката в лоби контекст (net-recovery S1В-2; ARCHITECTURE A§7.1/A§9.1).
//
// Заменя компактния „пилюла“ и целия екран с „Опитай отново“→reload при флаг `lobbySoftRetry`: лобито остава
// монтирано (текущият екран, отвореният чат, чернови, позиция на превъртане), а лентата е отделен корен в
// document.body с `pointer-events:none` (само бутоните са активни). Без импорти от игри.

import { describeReloadHeld, RELOAD_HELD_TEXT, type ReloadHeldDraft } from './reloadHeldText'

export type LobbyBarView =
  | { kind: 'hidden' }
  /** Сокетът е загубен/не е потвърден; „Опитай отново“ се показва след кратко изчакване. */
  | { kind: 'lost'; retryVisible: boolean; retryBusy: boolean; reloadVisible: boolean }
  /** Сокетът е отворен, чака се синхронизацията (абонаменти + състояние). */
  | { kind: 'syncing'; retryVisible: boolean; retryBusy: boolean; reloadVisible: boolean }
  /** S2А: политиката спря автоматичния reload; само изричният избор „Презареди страницата“ (`user_confirmed`). `draft` — потвърден ли е записът на черновите. */
  | { kind: 'reloadHeld'; draft: ReloadHeldDraft }

export type LobbyBarHandlers = {
  onRetry: () => void
  onReload: () => void
}

export type LobbyBarOptions = {
  doc?: Document
  /** Светъл вид (телефонното лоби) — като досегашната лента. */
  isLight?: () => boolean
}

export type LobbyConnectionBar = {
  render: (view: LobbyBarView) => void
  getView: () => LobbyBarView
  destroy: () => void
}

/** Като досегашната лента за възстановяване (99990): над лобито и попъпите му, под блокиращия екран (99998). */
export const LOBBY_CONNECTION_BAR_Z_INDEX = 99_990

export const LOBBY_BAR_TEXT = {
  lost: 'Връзката е прекъсната. Свързваме се отново…',
  syncing: 'Синхронизиране…',
  retry: 'Опитай отново',
  retrying: 'Свързване…',
  reload: 'Презареди страницата',
} as const

export function createLobbyConnectionBar(handlers: LobbyBarHandlers, options: LobbyBarOptions = {}): LobbyConnectionBar {
  const doc = options.doc ?? document
  let root: HTMLElement | null = null
  let view: LobbyBarView = { kind: 'hidden' }

  function ensureRoot(light: boolean): HTMLElement {
    if (root !== null) return root
    const el = doc.createElement('div')
    el.setAttribute('data-lobby-connection-bar', '1')
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
    el.style.cssText = [
      'position:fixed;left:50%;top:calc(10px + env(safe-area-inset-top, 0px));transform:translateX(-50%);',
      `z-index:${LOBBY_CONNECTION_BAR_Z_INDEX};pointer-events:none;box-sizing:border-box;max-width:calc(100vw - 16px);`,
      'display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px;padding:8px 14px;border-radius:14px;',
      'font:700 13px/1.3 system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;text-align:center;',
      light
        ? 'background:#FFFFFF;color:#17233C;border:1px solid #E4E7EC;box-shadow:0 8px 24px rgba(16,24,40,0.14);'
        : 'background:rgba(20,20,24,0.94);color:#F8FAFC;border:1px solid rgba(212,165,32,0.55);box-shadow:0 8px 24px rgba(0,0,0,0.45);',
    ].join('')
    doc.body.appendChild(el)
    root = el
    return el
  }

  function button(label: string, action: string, disabled: boolean, light: boolean, onClick: () => void): HTMLButtonElement {
    const b = doc.createElement('button')
    b.type = 'button'
    b.setAttribute('data-lobby-bar-action', action)
    b.textContent = label
    b.disabled = disabled
    b.style.cssText = [
      'pointer-events:auto;cursor:pointer;border:0;border-radius:8px;padding:6px 12px;',
      light
        ? 'font:800 13px/1.2 inherit;color:#FFFFFF;background:#7950E8;'
        : 'font:800 13px/1.2 inherit;color:#080808;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);',
      disabled ? 'opacity:0.6;cursor:default;' : '',
    ].join('')
    b.addEventListener('click', () => { if (!b.disabled) onClick() })
    return b
  }

  function paint(next: LobbyBarView): void {
    if (next.kind === 'hidden') {
      root?.remove()
      root = null
      return
    }
    const light = options.isLight?.() === true
    const el = ensureRoot(light)
    el.setAttribute('data-lobby-bar-kind', next.kind)
    const text = doc.createElement('span')
    text.textContent = next.kind === 'reloadHeld' ? describeReloadHeld(next.draft) : LOBBY_BAR_TEXT[next.kind]
    const children: HTMLElement[] = [text]
    if (next.kind === 'reloadHeld') {
      children.push(button(RELOAD_HELD_TEXT.reload, 'reload', false, light, handlers.onReload))
      el.replaceChildren(...children)
      return
    }
    if (next.retryVisible) children.push(button(next.retryBusy ? LOBBY_BAR_TEXT.retrying : LOBBY_BAR_TEXT.retry, 'retry', next.retryBusy, light, handlers.onRetry))
    if (next.reloadVisible) children.push(button(LOBBY_BAR_TEXT.reload, 'reload', false, light, handlers.onReload))
    el.replaceChildren(...children)
  }

  return {
    render(next) {
      // Без нужно прерисуване (клик между mousedown и mouseup не бива да се губи при неизменен вид).
      if (root !== null && JSON.stringify(next) === JSON.stringify(view)) return
      view = next
      paint(next)
    },
    getView: () => view,
    destroy() {
      view = { kind: 'hidden' }
      root?.remove()
      root = null
    },
  }
}

// Неблокираща лента за връзката в мач на „Човече“ (net-recovery S1Б; ARCHITECTURE A§7.1/A§7.3/A§8.1).
//
// Отделен корен в document.body (не в Ludo overlay-я): бордът остава монтиран и виден, а лентата не пречи на
// натискане върху него (`pointer-events:none` за корена; само бутоните са активни). Без импорти от игри.

import { describeReloadHeld, RELOAD_HELD_TEXT, type ReloadHeldDraft } from './reloadHeldText'

export type LudoBarView =
  | { kind: 'hidden' }
  /** Сокетът е загубен/не е потвърден; бутонът „Опитай отново“ се показва след кратко изчакване. */
  | { kind: 'lost'; retryVisible: boolean; retryBusy: boolean; reloadVisible: boolean }
  /** Сокетът е отворен, чака се авторитетното състояние на мача (бутоните — както при `lost`). */
  | { kind: 'syncing'; retryVisible: boolean; retryBusy: boolean; reloadVisible: boolean }
  /** `ludo_match_not_found` за монтиран мач — проверка на състоянието (A§8.1). */
  | { kind: 'checking' }
  /** Опитите са изчерпани: неутрално съобщение, никога „приключила“. */
  | { kind: 'unresolved' }
  /** Заявителят вече не участва в още течащия мач. */
  | { kind: 'left' }
  /** S2А: политиката спря автоматичния reload (активен мач); само изричният избор „Презареди страницата“ (`user_confirmed`). */
  | { kind: 'reloadHeld'; draft: ReloadHeldDraft }

export type LudoBarHandlers = {
  onRetry: () => void
  onReload: () => void
  onRecheck: () => void
  onExitToList: () => void
}

export type LudoConnectionBar = {
  render: (view: LudoBarView) => void
  getView: () => LudoBarView
  destroy: () => void
}

/** Над модалния слой на Ludo (10 000), под подаръците (10 050)… лентата е винаги достъпна, но не покрива центъра. */
export const LUDO_CONNECTION_BAR_Z_INDEX = 10_200

export const LUDO_BAR_TEXT = {
  lost: 'Връзката е прекъсната. Свързваме се отново…',
  syncing: 'Синхронизиране на играта…',
  checking: 'Проверяваме състоянието на играта…',
  unresolved: 'Не успяхме да потвърдим състоянието на играта.',
  left: 'Вече не участваш в тази игра.',
  retry: 'Опитай отново',
  retrying: 'Свързване…',
  reload: 'Презареди страницата',
  recheck: 'Опитай пак',
  exitToList: 'Към списъка с игри',
} as const

export function createLudoConnectionBar(handlers: LudoBarHandlers, doc: Document = document): LudoConnectionBar {
  let root: HTMLElement | null = null
  let view: LudoBarView = { kind: 'hidden' }

  function ensureRoot(): HTMLElement {
    if (root !== null) return root
    const el = doc.createElement('div')
    el.setAttribute('data-ludo-connection-bar', '1')
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
    el.style.cssText = [
      'position:fixed;left:50%;top:calc(8px + env(safe-area-inset-top, 0px));transform:translateX(-50%);',
      `z-index:${LUDO_CONNECTION_BAR_Z_INDEX};pointer-events:none;box-sizing:border-box;max-width:calc(100vw - 16px);`,
      'display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px;padding:8px 12px;border-radius:14px;',
      'font:700 13px/1.3 system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;text-align:center;',
      'background:rgba(20,20,24,0.94);color:#F8FAFC;border:1px solid rgba(212,165,32,0.55);box-shadow:0 8px 24px rgba(0,0,0,0.45);',
    ].join('')
    doc.body.appendChild(el)
    root = el
    return el
  }

  function button(label: string, action: string, disabled: boolean, onClick: () => void): HTMLButtonElement {
    const b = doc.createElement('button')
    b.type = 'button'
    b.setAttribute('data-ludo-bar-action', action)
    b.textContent = label
    b.disabled = disabled
    b.style.cssText = [
      'pointer-events:auto;cursor:pointer;border:0;border-radius:8px;padding:6px 12px;',
      'font:800 13px/1.2 inherit;color:#080808;background:linear-gradient(180deg,#f4c95b 0%,#c98f13 100%);',
      disabled ? 'opacity:0.6;cursor:default;' : '',
    ].join('')
    b.addEventListener('click', () => { if (!b.disabled) onClick() })
    return b
  }

  function paint(next: LudoBarView): void {
    if (next.kind === 'hidden') {
      root?.remove()
      root = null
      return
    }
    const el = ensureRoot()
    el.setAttribute('data-ludo-bar-kind', next.kind)
    const text = doc.createElement('span')
    text.textContent = next.kind === 'reloadHeld' ? describeReloadHeld(next.draft) : LUDO_BAR_TEXT[next.kind]
    const children: HTMLElement[] = [text]
    if (next.kind === 'lost' || next.kind === 'syncing') {
      if (next.retryVisible) children.push(button(next.retryBusy ? LUDO_BAR_TEXT.retrying : LUDO_BAR_TEXT.retry, 'retry', next.retryBusy, handlers.onRetry))
      if (next.reloadVisible) children.push(button(LUDO_BAR_TEXT.reload, 'reload', false, handlers.onReload))
    } else if (next.kind === 'unresolved') {
      children.push(button(LUDO_BAR_TEXT.recheck, 'recheck', false, handlers.onRecheck))
      children.push(button(LUDO_BAR_TEXT.exitToList, 'exit', false, handlers.onExitToList))
    } else if (next.kind === 'left') {
      children.push(button(LUDO_BAR_TEXT.exitToList, 'exit', false, handlers.onExitToList))
    } else if (next.kind === 'reloadHeld') {
      children.push(button(RELOAD_HELD_TEXT.reload, 'reload', false, handlers.onReload))
    }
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

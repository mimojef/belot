import {
  createPrivateRoomCreatedNotificationQueue,
  type PrivateRoomCreatedNotice,
} from './privateRoomCreatedNotificationQueue'
import { MOBILE_LIGHT_FONT_FAMILY, getMobileLightUiContext } from '../layout/mobileLightUi'
import { VIOLET_3D_BUTTON_CLASS } from '../layout/violet3dButton'

/** Играта, в която получателят е в момента (започнал мач или наблюдение); null — извън игра. */
export type PrivateTableNoticeActiveGame = 'belot' | 'svara' | 'ludo' | 'domino'

type NotificationController = {
  handleIncoming: (notice: PrivateRoomCreatedNotice) => void
  syncPreferences: () => void
  /**
   * Получателят може да е влязъл в игра или излязъл от нея: видимото известие
   * се скрива (скриване по време на игра) или минава към представянето за
   * текущия екран. Без промяна -> нищо (евтино; вика се след всяко обновяване).
   */
  syncGameState: () => void
  destroy: () => void
}

const AUTO_DISMISS_MS = 8_000

// Телефон (тесен екран или нисък хоризонтален тъч екран): картата заема
// ширината на екрана, бутонът за действие („Виж“ / „Изключи в игра“) минава
// под текста, а X остава до името. Desktop изгледът не се променя.
const PHONE_MEDIA_QUERY = '(max-width: 640px), (hover: none) and (pointer: coarse) and (max-height: 500px)'

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

const FALLBACK_AVATAR_HTML = `<div style="width:80px;height:80px;border-radius:10px;background:rgba(212,175,55,0.12);border:2px solid rgba(212,175,55,0.3);display:flex;align-items:center;justify-content:center;font-size:32px;flex-shrink:0;">👤</div>`
const LIGHT_FALLBACK_AVATAR_HTML = `<div style="width:80px;height:80px;border-radius:10px;background:#F4F0FF;border:2px solid #D9CCFF;display:flex;align-items:center;justify-content:center;font-size:32px;flex-shrink:0;box-sizing:border-box;">👤</div>`
// Светлата рамка на лобито: картата застава под лепкавия хедър (8 + 44 + 8 px
// + safe-area), за да не закрива логото, камбанката и писмото.
const LIGHT_FRAME_TOP = 'calc(68px + env(safe-area-inset-top, 0px))'

// ── Представяне по време на игра (компактна лента) ─────────────────────────
// Само на свободно място — не върху аватари, обяви, действия и контроли:
//  • „Свара“ и „Човече“: най-горе (хедърът на сайта / заглавието над масата и
//    празната лента над горните играчи в „Човече“) — масата започва по-долу;
//  • Белот, desktop: горният десен ъгъл (резултатът е горе вляво, горният
//    играч — в средата, десният — чак под средата на екрана);
//  • Белот, телефон: под горния ред (резултат, горен играч, подарък) — по
//    реалния им долен ръб; над страничните играчи и взятката.
//  • Домино: най-горе по средата, в лентата със заглавието (то е само украса) —
//    между бутоните „Назад“ и „Меню“ по реалното им място; без измерване (няма
//    поле) — като „Свара“.
const IN_GAME_EDGE_MARGIN_PX = 8
const IN_GAME_DEFAULT_MAX_WIDTH = 'min(380px, calc(100vw - 16px))'
/** Най-малката ширина, под която лентата не се свива, за да остане четима (иначе — като „Свара“). */
const DOMINO_MIN_BAR_WIDTH_PX = 150
/** Колко след отваряне/преоразмеряване на полето на Домино лентата се подрежда наново по реалните места на бутоните. */
const DOMINO_RELAYOUT_DELAY_MS = 200
const IN_GAME_FALLBACK_AVATAR_HTML = `<div style="width:34px;height:34px;border-radius:8px;background:rgba(212,175,55,0.12);border:1px solid rgba(212,175,55,0.3);display:flex;align-items:center;justify-content:center;font-size:16px;box-sizing:border-box;">👤</div>`
const BELOT_PHONE_FALLBACK_TOP_PX = 112

function isPhoneViewport(): boolean {
  try {
    return window.matchMedia(PHONE_MEDIA_QUERY).matches
  } catch {
    return window.innerWidth <= 640
  }
}

/** Долният ръб на горния ред в Белот (телефон) — само елементите в горната четвърт на екрана. */
function belotPhoneTopRowBottom(): number {
  const limit = window.innerHeight * 0.25
  let bottom = 0
  for (const el of document.querySelectorAll<HTMLElement>('[data-active-room-score-hud] *, [data-active-room-seat-anchor] *, [data-active-room-gift-icon]')) {
    const rect = el.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0 || rect.top > limit) continue
    bottom = Math.max(bottom, rect.bottom)
  }
  return bottom > 0 ? Math.round(bottom) : BELOT_PHONE_FALLBACK_TOP_PX - IN_GAME_EDGE_MARGIN_PX
}

/**
 * Домино: свободният хоризонтален отрязък на горната лента между бутоните „Назад“ и „Меню“
 * (реалните им места — размерите на полето зависят от прозореца). null — полето не е измеримо.
 */
function dominoTopBarSpan(): { center: number; width: number } | null {
  try {
    const back = document.querySelector<HTMLElement>('[data-domino-match] [data-dm-back]')
    const menu = document.querySelector<HTMLElement>('[data-domino-match] [data-dm-menu]')
    if (back === null || menu === null) return null
    const backRect = back.getBoundingClientRect()
    const menuRect = menu.getBoundingClientRect()
    if (backRect.width === 0 || menuRect.width === 0) return null
    const left = backRect.right + IN_GAME_EDGE_MARGIN_PX
    const right = menuRect.left - IN_GAME_EDGE_MARGIN_PX
    const width = Math.floor(right - left)
    if (!Number.isFinite(width) || width < DOMINO_MIN_BAR_WIDTH_PX) return null
    return { center: Math.round((left + right) / 2), width }
  } catch {
    return null
  }
}

function inGamePlacementCss(game: PrivateTableNoticeActiveGame): string {
  const safeTop = (px: number) => `calc(${px}px + env(safe-area-inset-top, 0px))`
  if (game === 'belot' && !isPhoneViewport()) {
    return `top:${safeTop(16)};right:16px;left:auto;transform:none;`
  }
  if (game === 'belot') {
    return `top:${belotPhoneTopRowBottom() + IN_GAME_EDGE_MARGIN_PX}px;left:50%;transform:translateX(-50%);`
  }
  if (game === 'domino') {
    const span = dominoTopBarSpan()
    if (span !== null) return `top:${safeTop(IN_GAME_EDGE_MARGIN_PX)};left:${span.center}px;transform:translateX(-50%);`
  }
  return `top:${safeTop(IN_GAME_EDGE_MARGIN_PX)};left:50%;transform:translateX(-50%);`
}

/** Най-голямата ширина на лентата: за Домино — свободният отрязък между бутоните (по-дългите имена се съкращават с „…“). */
function inGameMaxWidthCss(game: PrivateTableNoticeActiveGame): string {
  if (game === 'domino') {
    const span = dominoTopBarSpan()
    if (span !== null) return `min(380px, ${span.width}px)`
  }
  return IN_GAME_DEFAULT_MAX_WIDTH
}

export function createPrivateRoomCreatedNotification(options: {
  container: HTMLElement
  /** Играта, в която е получателят СЕГА (започнал мач или наблюдение); null — извън игра. */
  getActiveGame: () => PrivateTableNoticeActiveGame | null
  areInGameNotificationsEnabled: () => boolean
  isSoundEnabled: () => boolean
  onDisableInGameNotifications: () => void
  /** „Виж“: списъкът с частните маси на играта от известието (навигацията е в регистъра). */
  onOpenTables: (notice: PrivateRoomCreatedNotice) => void
}): NotificationController {
  const queue = createPrivateRoomCreatedNotificationQueue()
  let current: PrivateRoomCreatedNotice | null = null
  /** Представянето на видимото известие: играта (компактната лента) или null (лоби). */
  let currentGame: PrivateTableNoticeActiveGame | null = null
  let shownAt = 0
  let dismissTimer: ReturnType<typeof setTimeout> | null = null
  // Белот на телефон: позицията следва горния ред — при смяна на размера/ориентацията.
  // Домино: бутоните „Назад“/„Меню“ се появяват и сменят мястото си чак след като полето се нареди (при отваряне и при преоразмеряване) —
  // затова лентата се подрежда наново с кратко закъснение (веднъж; нов опит замества предишния).
  let dominoRelayoutTimer: ReturnType<typeof setTimeout> | null = null
  function scheduleDominoRelayout(): void {
    if (dominoRelayoutTimer !== null) clearTimeout(dominoRelayoutTimer)
    dominoRelayoutTimer = setTimeout(() => {
      dominoRelayoutTimer = null
      if (current !== null && currentGame === 'domino') render()
    }, DOMINO_RELAYOUT_DELAY_MS)
  }
  const onResize = (): void => {
    if (current === null) return
    if (currentGame === 'belot') render()
    else if (currentGame === 'domino') scheduleDominoRelayout()
  }
  window.addEventListener('resize', onResize)

  function clearDismissTimer(): void {
    if (dismissTimer !== null) {
      clearTimeout(dismissTimer)
      dismissTimer = null
    }
  }

  function playSound(): void {
    const audio = new Audio('/audio/Notifications/notification-1.mp3')
    audio.volume = 0.6
    void audio.play().catch(() => {/* autoplay policy */})
  }

  function dismiss(): void {
    clearDismissTimer()
    current = null
    currentGame = null
    render()
    advanceQueue()
  }

  function advanceQueue(): void {
    const decision = queue.handleDismissed()
    if (decision.action === 'show') presentAndSchedule(decision.notice)
  }

  function presentAndSchedule(notice: PrivateRoomCreatedNotice): void {
    // Решението е в МОМЕНТА на показване: известие от опашката, получено преди
    // началото на играта, не се появява върху нея при скриване по време на игра.
    const game = options.getActiveGame()
    if (game !== null && !options.areInGameNotificationsEnabled()) {
      advanceQueue()
      return
    }
    current = { ...notice, recipientInActiveGame: game !== null }
    currentGame = game
    shownAt = Date.now()
    clearDismissTimer()
    render()
    if (game === 'domino') scheduleDominoRelayout()
    if (options.isSoundEnabled()) {
      playSound()
    }
    dismissTimer = setTimeout(dismiss, AUTO_DISMISS_MS)
  }

  function render(): void {
    if (current === null) {
      options.container.innerHTML = ''
      return
    }

    const notice = current
    // Лентата за оставащо време продължава от реално изминалото (смяна на представянето не я рестартира).
    const remainingMs = Math.max(0, AUTO_DISMISS_MS - (Date.now() - shownAt))
    const progressCss = `
        #private-room-created-notif-progress {
          width:${((remainingMs / AUTO_DISMISS_MS) * 100).toFixed(2)}%;
          animation: privateRoomCreatedNotifProgress ${remainingMs}ms linear forwards;
        }
        @keyframes privateRoomCreatedNotifProgress {
          to   { width:0%; }
        }`

    if (currentGame !== null) {
      options.container.innerHTML = renderInGameHtml(notice, currentGame, progressCss)
      bindHandlers(notice, IN_GAME_FALLBACK_AVATAR_HTML)
      return
    }

    // Светъл мобилен вид — само на телефон в светлия интерфейс и извън игра
    // (известието е в document.body, затова видът се определя по монтирания
    // екран при всяко показване). Текстове, бутони и таймер — без промяна.
    const lightContext = notice.recipientInActiveGame ? null : getMobileLightUiContext()
    const light = lightContext !== null
    const fallbackAvatarHtml = light ? LIGHT_FALLBACK_AVATAR_HTML : FALLBACK_AVATAR_HTML
    const avatarHtml = notice.creatorAvatarUrl
      ? `<img id="private-room-created-avatar-img" src="${escapeHtml(notice.creatorAvatarUrl)}" style="width:80px;height:80px;object-fit:cover;border-radius:10px;display:block;border:2px solid ${light ? '#D9CCFF' : 'rgba(212,175,55,0.4)'};box-sizing:border-box;">`
      : fallbackAvatarHtml

    // „[Никнейм] създаде маса за [Игра]. …“ — само името на играта е по-голямо,
    // удебелено и в цвета ѝ от регистъра (един попъп за всички игри).
    const gameNameHtml = `<span data-private-room-created-game="${escapeHtml(notice.game.id)}" style="font-size:15px;font-weight:900;color:${escapeHtml(light ? notice.game.lightColor : notice.game.color)};">${escapeHtml(notice.game.name)}</span>`
    const bodyText = notice.recipientInActiveGame
      ? `създаде маса за ${gameNameHtml}. Можеш да се присъединиш, след като завършиш играта.`
      : `създаде маса за ${gameNameHtml}. Присъедини се, ако искаш.`

    const actionButtonHtml = notice.recipientInActiveGame
      ? `<button id="private-room-created-disable-in-game-btn" type="button" style="
          padding:7px 12px;border:1px solid rgba(212,175,55,0.45);
          background:rgba(212,175,55,0.08);
          border-radius:8px;color:#f6d36b;font-size:12px;font-weight:800;cursor:pointer;
          white-space:nowrap;
          transition:filter 0.15s,transform 0.15s;
        ">Изключи в игра</button>`
      : light
        ? `<button id="private-room-created-enter-btn" type="button" class="lobby-violet-btn ${VIOLET_3D_BUTTON_CLASS}" style="
          padding:0 16px;height:36px;border:0;
          border-radius:8px;color:#FFFFFF;font-family:inherit;font-size:13px;font-weight:800;cursor:pointer;
          white-space:nowrap;
        ">Виж</button>`
        : `<button id="private-room-created-enter-btn" type="button" style="
          padding:7px 14px;border:none;
          background:linear-gradient(135deg,#b8960c,#d4af37,#f0c040);
          border-radius:8px;color:#1a1200;font-size:13px;font-weight:800;cursor:pointer;
          white-space:nowrap;
          transition:filter 0.15s,transform 0.15s;
          box-shadow:0 2px 8px rgba(212,175,55,0.3);
        ">Виж</button>`

    options.container.innerHTML = `
      <style>
        @keyframes privateRoomCreatedNotifSlideIn {
          from { opacity:0; transform:translateX(-50%) translateY(-20px); }
          to   { opacity:1; transform:translateX(-50%) translateY(0); }
        }
        ${progressCss}
        #private-room-created-enter-btn:hover,
        #private-room-created-disable-in-game-btn:hover { filter:brightness(1.15); transform:translateY(-1px); }
        ${light
          ? '#private-room-created-close-btn:hover { filter:brightness(0.95); }'
          : '#private-room-created-close-btn:hover { filter:brightness(1.3); color:rgba(255,255,255,0.9) !important; }'}
        @media ${PHONE_MEDIA_QUERY} {
          .private-room-created-card { display:grid !important; grid-template-columns:80px minmax(0,1fr) auto; align-content:center; row-gap:8px; width:calc(100vw - 24px) !important; min-width:0 !important; max-width:420px !important; }
          .private-room-created-card > #private-room-created-avatar-slot { grid-row:1 / span 2; align-self:start; }
          .private-room-created-card > .private-room-created-text { grid-column:2; grid-row:1; padding-top:4px; }
          .private-room-created-card > .private-room-created-actions { display:contents !important; }
          .private-room-created-card #private-room-created-close-btn { grid-column:3; grid-row:1; align-self:start; margin-top:4px; }
          .private-room-created-card #private-room-created-enter-btn,
          .private-room-created-card #private-room-created-disable-in-game-btn { grid-column:2 / span 2; grid-row:2; margin-bottom:3px; }
        }
      </style>
      <div class="private-room-created-card" style="
        position:fixed;top:${lightContext === 'frame' ? LIGHT_FRAME_TOP : 'calc(16px + env(safe-area-inset-top, 0px))'};left:50%;transform:translateX(-50%);
        z-index:99999;
        ${light
          ? `background:#FFFFFF;border:1px solid #E4E7EC;border-radius:12px;box-shadow:0 12px 32px rgba(16,24,40,0.16);font-family:${MOBILE_LIGHT_FONT_FAMILY};box-sizing:border-box;`
          : `background:linear-gradient(135deg,rgba(18,14,6,0.98),rgba(10,8,3,0.98));
        border:1px solid rgba(212,175,55,0.45);
        border-radius:16px;
        box-shadow:0 8px 40px rgba(0,0,0,0.85),0 0 24px rgba(212,175,55,0.08);`}
        padding:3px 10px 6px 3px;
        display:flex;align-items:center;gap:12px;
        min-width:320px;max-width:90vw;
        animation:privateRoomCreatedNotifSlideIn 0.3s ease;
        overflow:hidden;
      ">
        <div id="private-room-created-avatar-slot" style="flex-shrink:0;">${avatarHtml}</div>

        <div class="private-room-created-text" style="flex:1;min-width:0;">
          <div style="font-size:15px;font-weight:800;color:${light ? '#17233C' : '#fff'};line-height:1.25;overflow-wrap:anywhere;">
            ${escapeHtml(notice.creatorDisplayName)}
          </div>
          <div style="font-size:13px;color:${light ? '#667085;font-weight:500;line-height:1.4' : 'rgba(255,255,255,0.75)'};margin-top:2px;">${bodyText}</div>
        </div>

        <div class="private-room-created-actions" style="display:flex;flex-direction:row;align-items:center;gap:8px;flex-shrink:0;">
          ${actionButtonHtml}
          <button id="private-room-created-close-btn" type="button" aria-label="Затвори" style="
            width:34px;height:34px;border-radius:50%;border:1px solid ${light ? '#F2F4F7' : 'rgba(255,255,255,0.15)'};
            background:${light ? '#F2F4F7' : 'rgba(255,255,255,0.07)'};color:${light ? '#667085' : '#fff'};
            font-size:15px;font-weight:700;line-height:1;cursor:pointer;
            display:flex;align-items:center;justify-content:center;
            padding:0;flex-shrink:0;
            transition:filter 0.15s;
          ">✕</button>
        </div>

        <div style="
          position:absolute;bottom:0;left:0;height:3px;
          background:${light ? 'linear-gradient(90deg,#6C43DD,#8961F0)' : 'linear-gradient(90deg,#b8960c,#d4af37,#f0c040)'};
          border-radius:0 0 0 16px;
        " id="private-room-created-notif-progress"></div>
      </div>
    `

    bindHandlers(notice, fallbackAvatarHtml)
  }

  /**
   * Компактната лента по време на игра: един ред (аватар, име, „създаде маса
   * за [Игра]“, „Изключи в игра“, X) — без „Виж“. Само самата лента приема
   * кликове; всичко около нея (игровите контроли) остава достъпно.
   */
  function renderInGameHtml(notice: PrivateRoomCreatedNotice, game: PrivateTableNoticeActiveGame, progressCss: string): string {
    const avatarHtml = notice.creatorAvatarUrl
      ? `<img id="private-room-created-avatar-img" src="${escapeHtml(notice.creatorAvatarUrl)}" alt="" style="width:34px;height:34px;object-fit:cover;border-radius:8px;display:block;border:1px solid rgba(212,175,55,0.4);box-sizing:border-box;">`
      : IN_GAME_FALLBACK_AVATAR_HTML
    const gameNameHtml = `<span data-private-room-created-game="${escapeHtml(notice.game.id)}" style="font-weight:900;color:${escapeHtml(notice.game.color)};">${escapeHtml(notice.game.name)}</span>`
    const fullText = `${notice.creatorDisplayName} създаде маса за ${notice.game.name}. Можеш да се присъединиш, след като завършиш играта.`
    return `
      <style>
        ${progressCss}
        #private-room-created-disable-in-game-btn:hover { filter:brightness(1.15); }
        #private-room-created-close-btn:hover { filter:brightness(1.3); }
      </style>
      <div class="private-room-created-card" data-private-room-created-in-game="${escapeHtml(game)}" title="${escapeHtml(fullText)}" style="
        position:fixed;${inGamePlacementCss(game)}
        z-index:99999;box-sizing:border-box;
        width:max-content;max-width:${inGameMaxWidthCss(game)};
        background:linear-gradient(135deg,rgba(18,14,6,0.97),rgba(10,8,3,0.97));
        border:1px solid rgba(212,175,55,0.45);border-radius:12px;
        box-shadow:0 4px 18px rgba(0,0,0,0.6);
        padding:5px 6px 7px 5px;
        display:flex;align-items:center;gap:8px;
        overflow:hidden;
      ">
        <div id="private-room-created-avatar-slot" style="flex-shrink:0;">${avatarHtml}</div>
        <div class="private-room-created-text" style="flex:1;min-width:0;line-height:1.2;">
          <div style="font-size:12px;font-weight:800;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(notice.creatorDisplayName)}</div>
          <div style="font-size:11px;color:rgba(255,255,255,0.75);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">създаде маса за ${gameNameHtml}</div>
        </div>
        <button id="private-room-created-disable-in-game-btn" type="button" style="
          flex-shrink:0;padding:4px 8px;border:1px solid rgba(212,175,55,0.45);
          background:rgba(212,175,55,0.08);border-radius:7px;
          color:#f6d36b;font-size:11px;font-weight:800;cursor:pointer;white-space:nowrap;
        ">Изключи в игра</button>
        <button id="private-room-created-close-btn" type="button" aria-label="Затвори" style="
          flex-shrink:0;width:28px;height:28px;border-radius:50%;
          border:1px solid rgba(255,255,255,0.15);background:rgba(255,255,255,0.07);color:#fff;
          font-size:13px;font-weight:700;line-height:1;cursor:pointer;
          display:flex;align-items:center;justify-content:center;padding:0;
        ">✕</button>
        <div id="private-room-created-notif-progress" style="position:absolute;bottom:0;left:0;height:2px;background:linear-gradient(90deg,#b8960c,#d4af37,#f0c040);"></div>
      </div>
    `
  }

  function bindHandlers(notice: PrivateRoomCreatedNotice, fallbackAvatarHtml: string): void {
    options.container.querySelector('#private-room-created-close-btn')?.addEventListener('click', dismiss)

    options.container.querySelector('#private-room-created-enter-btn')?.addEventListener('click', () => {
      dismiss()
      options.onOpenTables(notice)
    })

    options.container.querySelector('#private-room-created-disable-in-game-btn')?.addEventListener('click', () => {
      options.onDisableInGameNotifications()
      dismiss()
    })

    // Ако аватар URL-ът сочи към счупено/невалидно изображение, замества се
    // със стандартния fallback вместо счупена картинка/празно място.
    options.container.querySelector('#private-room-created-avatar-img')?.addEventListener('error', () => {
      const slot = options.container.querySelector('#private-room-created-avatar-slot')
      if (slot) slot.innerHTML = fallbackAvatarHtml
    }, { once: true })
  }

  function handleIncoming(notice: PrivateRoomCreatedNotice): void {
    const normalizedNotice: PrivateRoomCreatedNotice = {
      ...notice,
      recipientInActiveGame: options.getActiveGame() !== null,
    }

    if (normalizedNotice.recipientInActiveGame && !options.areInGameNotificationsEnabled()) {
      return
    }

    const decision = queue.handleIncoming(normalizedNotice)
    if (decision.action === 'show') {
      presentAndSchedule(decision.notice)
    }
    // 'queue' и 'skip' не пипат UI — известието или чака на реда си, или е дубликат.
  }

  function syncGameState(): void {
    if (current === null) return
    const game = options.getActiveGame()
    // Влизане в игра при скриване по време на игра -> веднага скрито (и
    // чакащите от опашката се преценяват при показване — виж presentAndSchedule).
    if (game !== null && !options.areInGameNotificationsEnabled()) {
      dismiss()
      return
    }
    if (game === currentGame) return
    // Лоби <-> игра: същото известие, представянето за текущия екран; таймерът продължава.
    currentGame = game
    current = { ...current, recipientInActiveGame: game !== null }
    render()
    if (game === 'domino') scheduleDominoRelayout()
  }

  function syncPreferences(): void {
    syncGameState()
  }

  function destroy(): void {
    clearDismissTimer()
    if (dominoRelayoutTimer !== null) {
      clearTimeout(dominoRelayoutTimer)
      dominoRelayoutTimer = null
    }
    window.removeEventListener('resize', onResize)
    options.container.innerHTML = ''
  }

  return { handleIncoming, syncPreferences, syncGameState, destroy }
}

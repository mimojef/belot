// Свара — бутонът за изпращане на подарък до чуждо място.
//
// Стои ИЗВЪН профилното каре: в контейнера с баланса на мястото (`info` в
// слоя над картите — svaraSceneShell, data-svara-scene-seat-info), а не в
// аватара. Този слой е отделен от слоя с каретата (data-svara-scene-seats),
// където е делегираното отваряне на профила — кликът/докосването по бутона
// структурно не може да стигне до профила (и обратно: аватарът не е в зоната
// на бутона). Слоят е pointer-events:none; само самият бутон е кликаем, а
// цялата му видима площ е активната зона (без невидими полета над картите).
//
// Позицията е спрямо реалната значка с баланса (CSS спрямо контейнера ѝ,
// независимо от ширината на числото) и реалната геометрия на мястото от
// computeSvaraSceneLayout (докъде се подават картите — infoGap, ръбът на
// сукното, мащабът на карето и zoom-ът на страницата).
//
// Цветът е циан (не златист — да не се слива с гърба на картите и
// орнаментите); размерът е постоянен на екрана: 44 CSS px при сензорен екран
// (pointer: coarse), 40 px с мишка — освен където няма място (горното място
// на телефон: до ръба на сукното), тогава височината е най-голямата безопасна.

import type { SvaraSceneLayout } from '../scene/svaraSceneLayout'

/** Целевият размер на бутона на екрана (CSS px). */
export const SVARA_GIFT_BUTTON_TOUCH_PX = 44
export const SVARA_GIFT_BUTTON_POINTER_PX = 40
/** Под това (на екрана) бутонът не се свива — вместо това се мести под баланса. */
const SVARA_GIFT_BUTTON_MIN_PX = 30
/** Отстъп от значката с баланса и от картите/дилъра (px на сцената). */
const GAP_PX = 5
/** Отстъп от ръба на сукното (px на сцената). */
const EDGE_PX = 2
/**
 * Половината височина на значката с баланса (SEAT_TOTAL_STYLE в
 * renderSvaraActiveTable.ts: шрифт 14px × line-height 1.15 + 2×2px padding +
 * 2×2px рамка ≈ 24px). Значката е центрирана вертикално спрямо горното място.
 */
const BALANCE_HALF_HEIGHT_PX = 12
/**
 * Значката за дилър „D“ на горното място излиза вляво от карето с
 * (DEALER_BADGE_OVERHANG − вътрешното свиване на карето) × мащаба на карето
 * (svaraBelotSeatCard.ts: 14 − 186 × (1 − 0.9) / 2).
 */
const DEALER_OUTSET_UNITS = 14 - (186 * (1 - 0.9)) / 2

export type SvaraGiftButtonPlacementInput = {
  slot: 'bottom' | 'right' | 'top' | 'left'
  layout: SvaraSceneLayout
  /** Индексът на мястото в layout.seats. */
  sceneSeat: number
  /** Мащабът на профилното каре (svaraBelotCardScale). */
  cardScale: number
  /** CSS px на екрана за 1 px на сцената (zoom на лобито на desktop; 1 на телефона). */
  zoom: number
  /** Сензорен екран (pointer: coarse) → 44 px, иначе 40 px. */
  coarsePointer: boolean
  /** Хоризонталният и долният отстъп на значката с баланса от карето (svaraRealScene: BALANCE_GAP_PX). */
  balanceGap: number
}

export type SvaraGiftButtonPlacement = {
  /** Къде спрямо значката с баланса. */
  position: 'above' | 'below' | 'beside'
  /** Размерът на бутона на сцената (px). */
  width: number
  height: number
  /** CSS за позицията в контейнера с баланса (position:absolute). */
  css: string
}

const px = (value: number) => `${Math.round(value * 10) / 10}px`

/**
 * Позицията и размерът на бутона спрямо контейнера с баланса на мястото.
 * Чиста функция (без DOM): само геометрията на сцената.
 */
export function computeSvaraGiftButtonPlacement(input: SvaraGiftButtonPlacementInput): SvaraGiftButtonPlacement {
  const { layout, slot } = input
  const seat = layout.seats[input.sceneSeat]!
  const zoom = input.zoom > 0 ? input.zoom : 1
  const size = (input.coarsePointer ? SVARA_GIFT_BUTTON_TOUCH_PX : SVARA_GIFT_BUTTON_POINTER_PX) / zoom
  const minSize = SVARA_GIFT_BUTTON_MIN_PX / zoom
  const nodeLeft = seat.avatar.x - seat.box.w / 2
  const nodeBottom = seat.avatar.y + seat.box.h / 2

  if (slot === 'top') {
    // Значката е вляво от карето, вертикално центрирана. Вдясно от нея (зад
    // карето) се подават картите на мястото (infoGap − 6 вляво от карето) и
    // значката „D“ — бутонът стои вляво от тях, центриран над значката, когато
    // ширината ѝ позволява (CSS max()).
    const cardsOutset = Math.max(0, (seat.infoGap ?? 0) - 6)
    const dealerOutset = Math.max(0, DEALER_OUTSET_UNITS * input.cardScale)
    const clearRight = Math.max(cardsOutset, dealerOutset) + GAP_PX - input.balanceGap
    // Десният ръб на контейнера (= на значката) на сцената; бутонът не излиза вляво от сукното.
    const infoRight = nodeLeft - input.balanceGap
    const maxRight = Math.max(0, infoRight - size - EDGE_PX)
    const right = `min(max(calc(50% - ${px(size / 2)}), ${px(Math.max(0, clearRight))}), ${px(maxRight)})`
    const roomAbove = seat.avatar.y - BALANCE_HALF_HEIGHT_PX - GAP_PX - EDGE_PX
    // Телефон в портрет: горният ляв ъгъл над значката е на индикатора за
    // антето (svaraAnteIndicator) — бутонът е под значката.
    if (!layout.isPortrait && roomAbove >= minSize) {
      const height = Math.min(size, roomAbove)
      return { position: 'above', width: size, height, css: `bottom:calc(100% + ${px(GAP_PX)});right:${right};` }
    }
    return { position: 'below', width: size, height: size, css: `top:calc(100% + ${px(GAP_PX)});right:${right};` }
  }

  if (slot === 'left' || slot === 'right') {
    // Значката е под карето; под нея — бутонът, центриран спрямо значката и
    // под картите, които се подават под карето (infoGap − 4 под ръба му).
    const infoTop = nodeBottom + input.balanceGap
    const cardsBelow = Math.max(0, (seat.infoGap ?? 0) - 4)
    const clearTop = cardsBelow + GAP_PX - input.balanceGap
    const top = `max(calc(100% + ${px(GAP_PX)}), ${px(Math.max(0, clearTop))})`
    // До долния ръб на сукното (ако не стига — по-нисък бутон; не стига до бутоните под масата).
    const buttonTop = infoTop + Math.max(BALANCE_HALF_HEIGHT_PX * 2 + GAP_PX, clearTop)
    const height = Math.max(minSize, Math.min(size, layout.height - EDGE_PX - buttonTop))
    const horizontal = slot === 'left' ? `left:max(0px, calc(50% - ${px(size / 2)}));` : `right:max(0px, calc(50% - ${px(size / 2)}));`
    return { position: 'below', width: size, height, css: `top:${top};${horizontal}` }
  }

  // Собственото (долно) място никога няма бутон (не се подарява на себе си);
  // защитно — вдясно от значката, която е до горния ръб на карето.
  return { position: 'beside', width: size, height: size, css: `left:calc(100% + ${px(GAP_PX)});top:50%;transform:translateY(-50%);` }
}

/** Иконата „подарък“ (същият контур като в Белот — renderGiftBoxIcon). */
const GIFT_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false" style="display:block;width:62%;height:62%;pointer-events:none;"><rect x="3" y="8" width="18" height="4"/><path d="M12 8v13"/><path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7"/><path d="M7.5 8a2.5 2.5 0 0 1 0-5C11 3 12 8 12 8s1-5 4.5-5a2.5 2.5 0 0 1 0 5"/></svg>'

/**
 * Циан акцент върху тъмен фон: ясно различим върху зеленото сукно и тъмните
 * карти, без златисто (гърбът на картите и баланса са златисти/сини).
 */
const BUTTON_BASE_STYLE = [
  'position:absolute', 'box-sizing:border-box', 'margin:0', 'padding:0',
  'display:flex', 'align-items:center', 'justify-content:center',
  'border-radius:12px', 'border:2px solid #22d3ee',
  'background:radial-gradient(circle at 50% 35%,rgba(8,47,73,0.96) 0%,rgba(4,22,38,0.97) 100%)',
  'color:#67e8f9',
  'box-shadow:0 2px 6px rgba(0,0,0,0.55),0 0 10px rgba(34,211,238,0.45)',
  'cursor:pointer', 'pointer-events:auto', 'touch-action:manipulation',
  '-webkit-tap-highlight-color:transparent', 'z-index:4',
].join(';') + ';'

/**
 * Повторно натискане (двоен тап): прозорецът за избор може да се отвори под
 * пръста преди второто докосване — то не бива да избере подарък (изборът
 * изпраща веднага) или да затвори прозореца. Кратко след отварящото натискане
 * click в прозореца за подаръци близо до същата точка се поглъща (capture на
 * window — преди обработчика на прозореца). Общият прозорец не се променя.
 */
const REPEAT_TAP_WINDOW_MS = 700
const REPEAT_TAP_RADIUS_PX = 30
let repeatTapGuard: { x: number; y: number; until: number } | null = null
let repeatTapListenerInstalled = false
function installRepeatTapGuard(): void {
  if (repeatTapListenerInstalled) return
  repeatTapListenerInstalled = true
  window.addEventListener('click', (event) => {
    const guard = repeatTapGuard
    if (!guard) return
    if (performance.now() > guard.until) { repeatTapGuard = null; return }
    const target = event.target instanceof Element ? event.target : null
    if (!target?.closest('[data-svara-gift-modal-host]')) return
    if (Math.abs(event.clientX - guard.x) > REPEAT_TAP_RADIUS_PX || Math.abs(event.clientY - guard.y) > REPEAT_TAP_RADIUS_PX) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }, true)
}

/**
 * Създава бутона. `onActivate` получава профила от data-svara-gift-icon —
 * извиква се веднъж на клик/докосване; събитието не продължава нагоре.
 */
export function createSvaraGiftButton(onActivate: (playerId: string) => void): HTMLButtonElement {
  installRepeatTapGuard()
  const button = document.createElement('button')
  button.type = 'button'
  button.dataset.svaraGiftButton = '1'
  button.title = 'Изпрати подарък'
  button.setAttribute('aria-label', 'Изпрати подарък')
  button.innerHTML = GIFT_SVG
  button.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    // Клавиатура (detail 0) — без координати, без защита от повторен тап.
    repeatTapGuard = event.detail > 0 ? { x: event.clientX, y: event.clientY, until: performance.now() + REPEAT_TAP_WINDOW_MS } : null
    const playerId = button.dataset.svaraGiftIcon
    if (playerId) onActivate(playerId)
  })
  return button
}

const placementCss = new WeakMap<HTMLButtonElement, string>()

/** Прилага позицията (само при промяна — без излишни записи в стила). */
export function applySvaraGiftButtonPlacement(button: HTMLButtonElement, placement: SvaraGiftButtonPlacement): void {
  const css = `${BUTTON_BASE_STYLE}${placement.css}width:${px(placement.width)};height:${px(placement.height)};`
  if (placementCss.get(button) === css) return
  placementCss.set(button, css)
  button.dataset.svaraGiftPosition = placement.position
  button.style.cssText = css
}

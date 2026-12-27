// Домино — анимации на ходовете (визуални корекции след личното тестване): поставяне на плочка във веригата и теглене от купчината.
//
// Само визуален слой върху вече нарисуваното състояние: сървърът остава авторитетен, а правилата, командите и таймерите не се докосват. Реалният възел на плочката (в веригата или в ръката) се
// анимира от мястото, откъдето излита (плочка от ръката, скрита плочка на противник, позиция от купчината), до собственото си крайно място — така няма дубликат и няма размяна на възли накрая.
// Движат се САМО transform (преместване, завъртане, мащаб, обръщане) и opacity (гърбът, който се скрива по средата на обръщането) — без layout, без нови изчисления на екрана.
//
// Траекторията е предварително „опесъчена“ на малко ключови кадри (лека кубична крива) вместо отделни свойства `translate`/`rotate`/`scale`: един `transform` работи във всеки браузър и се изпълнява от
// композитора. Ходът във времето е около 250–350 ms.

/** Правоъгълник във viewport координати: център и размери (px). */
export type FlightRect = { cx: number; cy: number; w: number; h: number }

export type FlightPlan = {
  /** Начално отместване на центъра спрямо крайния (px). */
  dx: number
  dy: number
  /** Начален мащаб (по дългата страна) спрямо крайния размер. */
  scale: number
  /** Начално завъртане (градуси); анимацията го връща до 0. */
  rotateDeg: number
  /** Обръщане от гръб към лице (противници и купчина). */
  flip: boolean
  /** Оста на свиване при обръщането — по късата страна на плочката в нейния краен вид. */
  squeeze: 'x' | 'y'
}

/** Продължителности (ms): собствена плочка от ръката; противник (с обръщане); теглене (с обръщане). Всички са в рамките 250–350 ms. */
export const DOMINO_PLACE_OWN_MS = 280
export const DOMINO_PLACE_OPPONENT_MS = 340
export const DOMINO_DRAW_MS = 340

const FLIGHT_STEPS = 14
const MIN_SCALE = 0.25
const MAX_SCALE = 4

const orientOf = (rect: FlightRect): 'h' | 'v' => (rect.w > rect.h ? 'h' : 'v')
const finite = (value: number): boolean => Number.isFinite(value)

/** Кубично забавяне в края (бързо тръгване, меко кацане). */
export const easeOutCubic = (t: number): number => 1 - (1 - t) ** 3

/**
 * Планът на полета от `source` до `target`. `face` — лицето на плочка от ръката (вертикална, по-малката стойност горе): `first` е стойността на първата (лява/горна) половина на плочката така, както е
 * нарисувана на масата, `low` е по-малката стойност на плочката; от тях се определя завъртането до крайната ориентация. `face = null` — гръб (противник/купчина): само подравняване на оста.
 * Невалидни или непремерени правоъгълници → null (без анимация; плочката просто се появява на мястото си).
 */
export function planFlight(input: { source: FlightRect; target: FlightRect; face: { first: number; low: number } | null; flip: boolean }): FlightPlan | null {
  const { source, target, face, flip } = input
  for (const rect of [source, target]) if (!finite(rect.cx) || !finite(rect.cy) || !(rect.w >= 1) || !(rect.h >= 1)) return null
  const dx = source.cx - target.cx
  const dy = source.cy - target.cy
  const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.max(source.w, source.h) / Math.max(target.w, target.h)))
  const sourceOrient = orientOf(source)
  const targetOrient = orientOf(target)
  const sign = dx >= 0 ? 1 : -1
  let rotateDeg = 0
  if (face !== null && sourceOrient === 'v') {
    // Плочката от ръката е изправена: по-малката стойност е горе. Крайната ориентация: хоризонтална — първата половина вляво; вертикална — първата горе.
    const upright = face.first === face.low
    if (targetOrient === 'h') rotateDeg = upright ? 90 : -90
    else rotateDeg = upright ? 0 : 180 * sign
  } else if (sourceOrient !== targetOrient) rotateDeg = 90 * sign
  return { dx, dy, scale, rotateDeg, flip, squeeze: targetOrient === 'v' ? 'x' : 'y' }
}

/** Ключовите кадри на полета (чиста функция): отместване/завъртане/мащаб по забавяща крива, обръщането (ако има) е равномерно във времето — 1 → ~0 в средата → 1. */
export function buildFlightKeyframes(plan: FlightPlan, steps = FLIGHT_STEPS): Array<{ transform: string; offset: number }> {
  const frames: Array<{ transform: string; offset: number }> = []
  for (let index = 0; index <= steps; index += 1) {
    const t = index / steps
    const remaining = 1 - easeOutCubic(t)
    let transform = `translate(${(plan.dx * remaining).toFixed(2)}px, ${(plan.dy * remaining).toFixed(2)}px) rotate(${(plan.rotateDeg * remaining).toFixed(2)}deg) scale(${(1 + (plan.scale - 1) * remaining).toFixed(4)})`
    if (plan.flip) {
      const squeeze = Math.max(0.02, Math.abs(Math.cos(Math.PI * t)))
      transform += plan.squeeze === 'x' ? ` scaleX(${squeeze.toFixed(4)})` : ` scaleY(${squeeze.toFixed(4)})`
    }
    frames.push({ transform, offset: t })
  }
  return frames
}

/** Гърбът, който покрива лицето през първата половина на обръщането (същият вид като гърбовете на противниците и купчината). */
const FLIP_BACK_HTML = '<span class="dtb dmx-flip-back" aria-hidden="true"><svg class="dtb-crown" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18h18l-1.4-9.2-4.4 3.7L12 5.5 8.8 12.5 4.4 8.8z" fill="currentColor"/><rect x="3.5" y="19" width="17" height="2" rx="1" fill="currentColor"/></svg></span>'

/** Анимациите са спомагателни: не се пускат в скрит таб (rAF/композиторът са спрени) и при „намалено движение“. */
export function canAnimateMoves(): boolean {
  if (typeof document === 'undefined' || document.hidden) return false
  try { if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false } catch { /* без значение */ }
  return true
}

export function rectOfElement(element: Element | null | undefined): FlightRect | null {
  if (element === null || element === undefined) return null
  const box = element.getBoundingClientRect()
  return box.width < 1 || box.height < 1 ? null : { cx: box.left + box.width / 2, cy: box.top + box.height / 2, w: box.width, h: box.height }
}

/**
 * Пуска полета върху РЕАЛНИЯ възел (на крайното му място). По време на полета възелът е над всичко (клас `dmx-flying`); накрая (или при прекъсване — напр. нова подредба/затваряне) класът и гърбът
 * се махат, а възелът си остава на мястото. Връща false, ако браузърът не поддържа Web Animations — плочката просто се появява на мястото си.
 */
export function startFlight(node: HTMLElement, plan: FlightPlan, ms: number): boolean {
  if (typeof node.animate !== 'function') return false
  let back: HTMLElement | null = null
  if (plan.flip) {
    const holder = document.createElement('template')
    holder.innerHTML = FLIP_BACK_HTML
    back = holder.content.firstElementChild as HTMLElement
    node.appendChild(back)
    back.animate([{ opacity: 1, offset: 0 }, { opacity: 1, offset: 0.5 }, { opacity: 0, offset: 0.5001 }, { opacity: 0, offset: 1 }], { duration: ms, easing: 'linear', fill: 'both' })
  }
  node.classList.add('dmx-flying')
  const animation = node.animate(buildFlightKeyframes(plan), { duration: ms, easing: 'linear', fill: 'backwards' })
  const cleanup = (): void => { node.classList.remove('dmx-flying'); back?.remove(); back = null }
  animation.addEventListener('finish', cleanup)
  animation.addEventListener('cancel', cleanup)
  return true
}

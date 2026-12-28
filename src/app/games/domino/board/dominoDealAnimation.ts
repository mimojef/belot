// Домино — последователно раздаване (визуален слой върху сървърния интервал за раздаване).
//
// Сървърът решава КОГА тече раздаването: рундът започва с `timing.kind === 'deal'` (`startedAt` … `endsAt`), ръцете са окончателни още от първото състояние, а първият ход (и неговият таймер) започва едва със
// системната команда `deal-end` в края на интервала. Този модул само „разиграва“ интервала: плочките излитат една по една от центъра на масата към всеки играч (по кръга, като при истинско раздаване).
// Нищо не се решава тук — клиентът не знае плочките на противниците и показва само гърбове и крайния им брой (никакво разкриване).
//
// • Времевата линия (`planDealTimeline`) е ЧИСТА функция на броя плочки на място и на реалния интервал: естествените времена (старт 150 ms, полет 340 ms, обръщане 150 ms, стъпка 55/45 ms) се мащабират
//   равномерно, така че всичко да е свършило `DEAL_GUARD_MS` преди `endsAt` — анимацията никога не изпреварва таймера на първия ход, а мач, започнат с друг интервал (напр. 1000 ms), също се вижда добре.
// • Полетите се пускат върху РЕАЛНИТЕ възли на крайното им място (като при ходовете): движат се само transform и opacity. Собствените плочки летят като гърбове и се ОБРЪЩАТ при кацането; плочките на
//   противниците остават с гръб. Анимациите са „превъртени“ до текущото сървърно време (`startTime` в часовника на документа): ново рисуване, презареждане или късно пристигане продължават от точното място, без да почват отначало.
// • Звукът е свързан с кацането: един щрак на кръг (7 за ръка от 7 плочки) — екранът го дава от същата времева линия, по кадрите на анимацията.
//
// ВАЖНО: като при ходовете, анимацията НЕ зависи от `prefers-reduced-motion` (настройката „Show animations in Windows“ е изключена на много компютри) — вижте dominoMoveAnimations.ts.

import { FLIP_BACK_HTML } from './dominoMoveAnimations'

/** Естествени времена (ms) преди мащабирането към интервала. */
export const DEAL_LEAD_MS = 150
export const DEAL_FLIGHT_MS = 340
export const DEAL_FLIP_MS = 150
export const DEAL_STEP_TWO_MS = 55
export const DEAL_STEP_MANY_MS = 45
/** Анимацията свършва толкова преди `endsAt` — сървърът започва хода в `endsAt`, а часовниците на клиента и сървъра се разминават с няколко десетки ms. */
export const DEAL_GUARD_MS = 120
/** Границите на мащабирането на естествените времена към реалния интервал. */
export const DEAL_MIN_FIT = 0.3
export const DEAL_MAX_FIT = 1.3
/** Ако до края на анимацията остава по-малко, раздаване не се пуска (плочките просто са по местата си). */
export const DEAL_MIN_REMAINING_MS = 300
/** Звук, закъснял повече от това (скрит таб, заседнал кадър), се пропуска вместо да се изсипе накуп. */
export const DEAL_SOUND_LATE_MS = 220

const FLIGHT_STEPS = 12
const FLIP_STEPS = 4
const MAX_LIFT_PX = 36
const LIFT_FRACTION = 0.12
const START_SCALE = 0.78
const TILT_DEG = 16
const BADGE_PULSE_MS = 160

export type DealSeatInput = { playerId: string; count: number; self: boolean }
export type DealStep = {
  /** Индексът на мястото във входния списък (по реда на раздаването). */
  seat: number
  /** Поредният номер на плочката при това място (индексът в ръката / в редицата гърбове). */
  index: number
  /** Кръгът на раздаването (0-ви … 6-ти). */
  round: number
  /** Излитане, кацане и край (кацане + обръщане за собствена плочка), в ms от `startedAt` на интервала. */
  departMs: number
  landMs: number
  endMs: number
}
export type DealTimeline = {
  steps: DealStep[]
  seatCount: number
  /** Края на последната анимация (ms от началото на интервала). Винаги ≤ интервала − DEAL_GUARD_MS. */
  endMs: number
  /** Моментът на всеки звук (един на кръг): средата на кацанията в кръга. */
  soundMs: number[]
  /** Коефициентът на мащабиране на естествените времена. */
  factor: number
  flightMs: number
  flipMs: number
}

/**
 * Времевата линия на раздаването: кръгове по едно кацане на място (по реда на `seats` — собственото първо, после по реда на масата — на екрана обратно на часовниковата стрелка: долу → дясно → горе → ляво), стъпка между плочките 55 ms (двама) / 45 ms (трима и четирима).
 * Невалиден вход или интервал, в който не се побира смислена анимация → null (без раздаване; плочките просто са по местата си).
 */
export function planDealTimeline(input: { seats: readonly DealSeatInput[]; intervalMs: number }): DealTimeline | null {
  const { seats, intervalMs } = input
  if (seats.length === 0 || seats.length > 4 || !Number.isFinite(intervalMs)) return null
  const counts = seats.map((seat) => (Number.isInteger(seat.count) && seat.count > 0 && seat.count <= 28 ? seat.count : 0))
  const rounds = Math.max(...counts)
  if (rounds <= 0) return null
  const stepMs = seats.length <= 2 ? DEAL_STEP_TWO_MS : DEAL_STEP_MANY_MS
  const raw: DealStep[] = []
  let order = 0
  for (let round = 0; round < rounds; round += 1) {
    for (let seat = 0; seat < seats.length; seat += 1) {
      if (round >= counts[seat]!) continue
      const departMs = DEAL_LEAD_MS + order * stepMs
      const landMs = departMs + DEAL_FLIGHT_MS
      raw.push({ seat, index: round, round, departMs, landMs, endMs: landMs + (seats[seat]!.self ? DEAL_FLIP_MS : 0) })
      order += 1
    }
  }
  const natural = Math.max(...raw.map((step) => step.endMs))
  const available = intervalMs - DEAL_GUARD_MS
  if (!(available >= 200)) return null
  const factor = Math.max(DEAL_MIN_FIT, Math.min(DEAL_MAX_FIT, available / natural))
  const scale = (value: number): number => Math.round(value * factor)
  const steps = raw.map((step) => ({ ...step, departMs: scale(step.departMs), landMs: scale(step.landMs), endMs: scale(step.endMs) }))
  const soundMs: number[] = []
  for (let round = 0; round < rounds; round += 1) {
    const landings = steps.filter((step) => step.round === round).map((step) => step.landMs)
    soundMs.push(Math.round(landings.reduce((sum, value) => sum + value, 0) / landings.length))
  }
  return { steps, seatCount: seats.length, endMs: Math.max(...steps.map((step) => step.endMs)), soundMs, factor, flightMs: scale(DEAL_FLIGHT_MS), flipMs: scale(DEAL_FLIP_MS) }
}

/** Колко плочки на мястото вече са кацнали към момента `elapsedMs` (за броя при противниците). */
export function dealLandedCount(timeline: DealTimeline, seat: number, elapsedMs: number): number {
  let landed = 0
  for (const step of timeline.steps) if (step.seat === seat && step.landMs <= elapsedMs) landed += 1
  return landed
}

/** Число за CSS без „-0.00“. */
const fmt = (value: number, digits = 2): string => (Math.abs(value) < 0.5 * 10 ** -digits ? 0 : value).toFixed(digits)

/** Излитане: бързо тръгване, меко кацане. */
export const easeOutQuad = (t: number): number => 1 - (1 - t) * (1 - t)

export type DealKeyframe = { transform: string; opacity?: number; offset: number }

/**
 * Ключовите кадри на една плочка (чиста функция). `dx`/`dy` — отместването на началото спрямо крайното място (в координатите на самия възел); полетът заема `flightFraction` от продължителността,
 * а при `flip` останалото е обръщането при кацането (свиване по ширината до ~0 и връщане; гърбът се маха по средата). Преди излитането плочката е невидима; при кацането всичко е точно на мястото си
 * (transform: идентичност), така че спирането/пренарисуването на края не се забелязва.
 */
export function buildDealKeyframes(input: { dx: number; dy: number; tiltDeg: number; flightFraction: number; flip: boolean }): DealKeyframe[] {
  const { dx, dy, tiltDeg, flightFraction, flip } = input
  const distance = Math.hypot(dx, dy)
  const lift = Math.min(MAX_LIFT_PX, distance * LIFT_FRACTION)
  const tail = flip ? ' scaleX(1)' : ''
  const frames: DealKeyframe[] = []
  for (let index = 0; index <= FLIGHT_STEPS; index += 1) {
    const t = index / FLIGHT_STEPS
    const progress = easeOutQuad(t)
    const remaining = 1 - progress
    const arc = Math.sin(Math.PI * progress)
    const x = dx * remaining
    const y = dy * remaining - lift * arc
    const scale = START_SCALE + (1 - START_SCALE) * progress
    frames.push({ transform: `translate(${fmt(x)}px, ${fmt(y)}px) rotate(${fmt(tiltDeg * remaining)}deg) scale(${fmt(scale, 4)})${tail}`, offset: index === 0 ? 0 : t * flightFraction })
  }
  // Невидима до излитането: първият кадър е прозрачен, веднага след него плочката се появява на мястото на „купчината“.
  frames[0] = { ...frames[0]!, opacity: 0 }
  frames.splice(1, 0, { ...frames[0]!, opacity: 1, offset: 0.0001 })
  if (flip) {
    for (let index = 1; index <= FLIP_STEPS; index += 1) {
      const t = index / FLIP_STEPS
      const squeeze = Math.max(0.02, Math.abs(Math.cos(Math.PI * t)))
      frames.push({ transform: `translate(0px, 0px) rotate(0deg) scale(1) scaleX(${squeeze.toFixed(4)})`, offset: flightFraction + (1 - flightFraction) * t })
    }
  }
  return frames
}

export type DealSeatNodes = {
  self: boolean
  /** Възлите за плочките на мястото по реда на раздаването (собствени: плочките на ръката; на противник: гърбовете). Липсващ възел → плочката няма собствен гръб (свръхброй). */
  tiles: ReadonlyArray<HTMLElement | undefined>
  /** Значката с броя (при противниците). */
  badge: HTMLElement | null
}

export type DealFlightsHandle = { nodes: Element[]; cancel: () => void }

const rectOf = (element: Element): { cx: number; cy: number; w: number; h: number } | null => {
  const box = element.getBoundingClientRect()
  return box.width < 1 || box.height < 1 ? null : { cx: box.left + box.width / 2, cy: box.top + box.height / 2, w: box.width, h: box.height }
}

/**
 * Пуска полетите върху реалните възли. `origin` е „купчината“ (центърът на масата); `elapsedMs` — колко от интервала вече е минало (анимациите се превъртат до там). Преди това възлите НЕ бива да са под
 * друга анимация (иначе измерването включва нейния transform). Връща null, ако браузърът не поддържа Web Animations.
 * Родителят може да е смален (странични панели/горен играч): преместването се дели на видимия му мащаб, за да стигне плочката точно до мястото си.
 */
export function startDealFlights(input: { origin: HTMLElement; timeline: DealTimeline; seats: readonly DealSeatNodes[]; elapsedMs: number }): DealFlightsHandle | null {
  const { origin, timeline, seats, elapsedMs } = input
  const first = seats.flatMap((seat) => seat.tiles).find((node) => node !== undefined)
  if (first === undefined || typeof first.animate !== 'function') return null
  const from = rectOf(origin)
  if (from === null) return null
  // „Превъртане“ по реалното време: началото на всяка анимация е мигът, в който интервалът е започнал (в часовника на документа — същата основа като performance.now()). Така анимацията върви в крак
  // със сървърното време независимо кога е създадена: `currentTime` тръгва едва със СЛЕДВАЩИЯ кадър и изостава със закъснението му (след тежко рисуване — десетки ms).
  const intervalStart = performance.now() - elapsedMs
  const seek = (animation: Animation): void => { animation.startTime = intervalStart }
  const cleanups: Array<() => void> = []
  const animations: Animation[] = []
  const nodes: Element[] = []
  const held = new Set<HTMLElement>()
  for (const step of timeline.steps) {
    const seat = seats[step.seat]
    if (seat === undefined) continue
    const node = seat.tiles[step.index]
    if (node === undefined) {
      // Свръхброй (страничните панели показват най-много 6 гърба): значката с броя „пулсира“ при кацането.
      if (seat.badge !== null && typeof seat.badge.animate === 'function') {
        const pulse = seat.badge.animate([{ scale: 1 }, { scale: 1.22 }, { scale: 1 }], { duration: BADGE_PULSE_MS, delay: Math.max(0, step.landMs - Math.round(BADGE_PULSE_MS / 2)), easing: 'ease-out', fill: 'none' })
        seek(pulse)
        animations.push(pulse)
      }
      continue
    }
    const target = rectOf(node)
    if (target === null || held.has(node)) continue
    held.add(node)
    nodes.push(node)
    // Видим мащаб на родителя (изчислената ширина е в размерите на оформлението, без transform): локалното преместване = видимото / мащаба.
    const layoutWidth = parseFloat(getComputedStyle(node).width)
    const parentScale = Number.isFinite(layoutWidth) && layoutWidth >= 1 ? Math.max(0.2, Math.min(4, target.w / layoutWidth)) : 1
    const dx = (from.cx - target.cx) / parentScale
    const dy = (from.cy - target.cy) / parentScale
    const durationMs = Math.max(1, step.endMs - step.departMs)
    const flightFraction = seat.self ? Math.max(0.2, Math.min(0.95, (step.landMs - step.departMs) / durationMs)) : 1
    const tiltDeg = ((step.seat * 3 + step.index) % 3 - 1) * TILT_DEG
    const frames = buildDealKeyframes({ dx, dy, tiltDeg, flightFraction, flip: seat.self })
    let back: HTMLElement | null = null
    if (seat.self) {
      // Собствената плочка лети като гръб и се обръща при кацането: гърбът покрива лицето до средата на обръщането.
      const holder = document.createElement('template')
      holder.innerHTML = FLIP_BACK_HTML
      back = holder.content.firstElementChild as HTMLElement
      node.appendChild(back)
      const mid = flightFraction + (1 - flightFraction) / 2
      const overlay = back.animate([{ opacity: 1, offset: 0 }, { opacity: 1, offset: mid }, { opacity: 0, offset: Math.min(1, mid + 0.0001) }, { opacity: 0, offset: 1 }], { duration: durationMs, delay: step.departMs, easing: 'linear', fill: 'both' })
      seek(overlay)
      animations.push(overlay)
    }
    node.classList.add('dmx-flying')
    const animation = node.animate(frames as Keyframe[], { duration: durationMs, delay: step.departMs, easing: 'linear', fill: 'both' })
    seek(animation)
    animations.push(animation)
    const cleanup = (): void => { node.classList.remove('dmx-flying'); back?.remove(); back = null }
    cleanups.push(cleanup)
    animation.addEventListener('finish', cleanup)
    animation.addEventListener('cancel', cleanup)
  }
  return {
    nodes,
    cancel: () => {
      for (const animation of animations) { try { animation.cancel() } catch { /* без значение */ } }
      for (const cleanup of cleanups) cleanup()
    },
  }
}

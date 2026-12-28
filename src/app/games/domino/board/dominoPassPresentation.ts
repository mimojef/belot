// Домино — обозначаване на пас (чиста част, без DOM и без звук): кои събития са пас, как последователните пасове се нареждат във времето и колко стои балончето.
//
// Нареждане на собственика (28.12.2026): при всеки пас до аватара на играча се показва малко балонче „ПАС“ за 1,5 s и в същия миг звучи гласът „Пас“ (мъжки/женски по профила, и при заместване от бот);
// последователни пасове не се застъпват. Играта не чака нищо от това — сървърът и редът на ходовете са непроменени; тук се определя само КОГА да се покаже обозначението.

/** Колко време стои балончето „ПАС“ до аватара. */
export const DOMINO_PASS_BUBBLE_MS = 1500
/**
 * Минимално разстояние между началата на два последователни паса. Най-дългият файл „Пас“ (общият гласов комплект на Белот, мъжки и женски) е ≈ 0,73 s — с този интервал гласовете (и балончетата им) вървят един след друг,
 * без да се застъпват. Общият звуков контролер освен това пуска речта на опашка, така че дори по-бавно възпроизвеждане не води до застъпване.
 */
export const DOMINO_PASS_STAGGER_MS = 800

/**
 * Най-голямото закъснение на обозначение спрямо получаването на състоянието. Пасовете на ред обикновено са 1–3 (≤ 2,4 s); при необичайно натрупване (много прехода с по няколко паса за по-малко от тяхното време)
 * обозначение, което би закъсняло повече, се пропуска — късно „ПАС“ до чужд ход би подвеждало, а сам по себе си пасът се вижда по осветяването и по реда на ходовете.
 */
export const DOMINO_PASS_MAX_LAG_MS = 4000

export type DominoPassEvent = {
  /** Уникален за пас ключ (мач, рунд, номер на хода) — един пас се обозначава най-много веднъж, колкото пъти и да пристигне събитието. */
  key: string
  playerId: string
}

/** Пасовете от събитията на ЕДИН преход, по реда им (събитие `turn-passed`; на един преход може да има няколко — автоматични пасове на играчи без ход и без плочки за теглене). */
export function passEventsOf(events: readonly unknown[], matchId: string, roundNo: number): DominoPassEvent[] {
  const passes: DominoPassEvent[] = []
  for (const event of events) {
    if (typeof event !== 'object' || event === null) continue
    const { type, playerId, turnSeq } = event as { type?: unknown; playerId?: unknown; turnSeq?: unknown }
    if (type !== 'turn-passed' || typeof playerId !== 'string' || playerId === '') continue
    const seq = typeof turnSeq === 'number' && Number.isInteger(turnSeq) ? turnSeq : passes.length
    passes.push({ key: `${matchId}:${roundNo}:pass:${seq}:${playerId}`, playerId })
  }
  return passes
}

export type DominoPassPlanItem = { pass: DominoPassEvent; atMs: number }

/**
 * Кога да се покаже всеки пас (абсолютно време в ms): първият не по-рано от `nowMs + leadMs` (напр. след кацането на плочката от същия преход) и не по-рано от края на предишното обозначение
 * (`freeAtMs`); всеки следващ — `DOMINO_PASS_STAGGER_MS` след предишния. Обозначение, което би закъснявало с повече от `DOMINO_PASS_MAX_LAG_MS`, се пропуска. Връща и новия `freeAtMs` — мигът, от който може
 * да започне следващото обозначение.
 */
export function planPassPresentations(passes: readonly DominoPassEvent[], nowMs: number, leadMs: number, freeAtMs: number): { items: DominoPassPlanItem[]; freeAtMs: number } {
  const items: DominoPassPlanItem[] = []
  let at = Math.max(nowMs + Math.max(0, leadMs), freeAtMs)
  let free = freeAtMs
  for (const pass of passes) {
    if (at - nowMs > DOMINO_PASS_MAX_LAG_MS) break
    items.push({ pass, atMs: at })
    free = at + DOMINO_PASS_STAGGER_MS
    at = free
  }
  return { items, freeAtMs: free }
}

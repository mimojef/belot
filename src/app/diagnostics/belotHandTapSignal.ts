// Белот — сигнал от ръката към наблюдението (06.12.2026). Обработчикът на
// картите само съобщава, че click на карта НЕ е довел до изиграване: отпаднал
// заради retargeting или спрян от друго клиентско условие. Без данни за картата.
// Без слушател (диагностиката е изключена) — нищо. Никога не хвърля към играта.

export type BelotHandTapOutcome = 'retarget' | 'blocked'

let listener: ((outcome: BelotHandTapOutcome) => void) | null = null

export function setBelotHandTapListener(next: ((outcome: BelotHandTapOutcome) => void) | null): void {
  listener = next
}

export function reportBelotHandTapOutcome(outcome: BelotHandTapOutcome): void {
  try { listener?.(outcome) } catch { /* наблюдението не засяга играта */ }
}

// Текстът при спрян автоматичен reload (net-recovery S2А; ReloadGate P1).
//
// Твърдението „запазено“ е позволено САМО при потвърден запис: черновите са прочетени обратно от sessionStorage
// (`lobby.confirmDraftsSaved()` → 'saved'). При неуспех на записа (квота, частен режим, над лимита, непотвърдена
// сесия) текстът предупреждава, а без неизпратен текст не казва нищо за запис. Общ за неблокиращите ленти (лоби, „Човече“)
// и блокиращия екран. Без импорти.

export type ReloadHeldDraft = 'none' | 'saved' | 'unconfirmed'

export const RELOAD_HELD_TEXT = {
  base: 'Страницата трябва да се презареди.',
  saved: 'Написаното е запазено.',
  unconfirmed: 'Написаното може да не бъде запазено.',
  reload: 'Презареди страницата',
} as const

export function describeReloadHeld(draft: ReloadHeldDraft): string {
  if (draft === 'saved') return `${RELOAD_HELD_TEXT.base} ${RELOAD_HELD_TEXT.saved}`
  if (draft === 'unconfirmed') return `${RELOAD_HELD_TEXT.base} ${RELOAD_HELD_TEXT.unconfirmed}`
  return RELOAD_HELD_TEXT.base
}

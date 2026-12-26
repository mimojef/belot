// Преграда срещу реални платени мачове до финансовата интеграция (Етап 5А; решение на собственика: „Не допускай реални платени мачове преди Етап 6“).
//
// Всеки вход от каталога match_rooms е > 0 (технически минимум 100), т.е. всяка маса от каталога е платена. Докато Етап 6 (удръжка, награда, връщане — само по реалния ledger, R3)
// не е реализиран, НЯМА икономически порт и затова платена маса не може да бъде нито създадена, нито заета, нито стартирана — fail-closed, не по флаг и не по околна среда.
//
// Етап 6 е мястото, което ще замени константата с реалния порт. Единственият „шев“ е параметърът `paidMatchesAvailable`: тестовете на следващите подетапи го подават явно
// (със затворена изолирана среда); продукционното свързване в index.ts НЕ го подава и получава константата.

export const DOMINO_PAID_MATCHES_AVAILABLE = false as boolean

// Етап 10 (подготовка за затворено тестване): преградата може да бъде отворена НА ЖИВО от администратора през настройката „Домино — платени мачове“ (admin_settings.domino_paid_matches_enabled;
// ИЗКЛЮЧЕНА по подразбиране, fail-closed). Константата по-горе остава затворена — кодът сам не отваря нищо; провайдерът е единственият начин и е същият шев (само тук). Отварянето НЕ заобикаля нищо: флагът
// DOMINO_TEST_ENABLED и достъпът по роли (или публичният режим) са по-ранни бариери; „Нови мачове“ е по-горна авариена спирачка (нови маси/сядане/старт се отказват, започналите продължават).
// Затварянето важи за НОВИ маси, сядане и старт; започналите мачове се довършват и уреждат (удръжка/награда/връщане) независимо от настройката.
let paidMatchesProvider: () => boolean = () => false

/** Подава текущата стойност на „Домино — платени мачове“ (по подразбиране — изключено). */
export function setDominoPaidMatchesProvider(provider: () => boolean): void {
  paidMatchesProvider = provider
}

export type DominoPaidMatchGateDecision =
  | { ok: true }
  | { ok: false; code: 'domino_paid_matches_unavailable'; message: string }

/**
 * Дали преградата е отворена В МОМЕНТА: константата (затворена) или администраторската настройка (грешка при четене → затворена). Етап 9А: показва се и в админ прегледа (само за четене). Шевът остава вътре в tables/: извън тази папка нищо не споменава константата и нищо не я променя; отварянето на платените
 * мачове е отделно решение на собственика и се прави само тук.
 */
export function areDominoPaidMatchesOpen(): boolean {
  if (DOMINO_PAID_MATCHES_AVAILABLE === true) return true
  try { return paidMatchesProvider() === true } catch { return false }
}

export const DOMINO_PAID_MATCHES_UNAVAILABLE_MESSAGE = 'Игра на Домино с вход все още не е достъпна.'

/** Платен е всеки вход > 0; недопустима стойност (не е цяло неотрицателно число) се третира като платена — fail-closed. */
export function evaluateDominoPaidMatchGate(entryFee: unknown, paidMatchesAvailable: boolean = areDominoPaidMatchesOpen()): DominoPaidMatchGateDecision {
  const free = typeof entryFee === 'number' && Number.isSafeInteger(entryFee) && entryFee === 0
  if (free || paidMatchesAvailable === true) return { ok: true }
  return { ok: false, code: 'domino_paid_matches_unavailable', message: DOMINO_PAID_MATCHES_UNAVAILABLE_MESSAGE }
}

// Свара — единственият източник на правилото за допустимите ЦЕЛЕВИ суми на залог/повишаване.
//
// Ползват го еднакво: сървърът (проверка в applySvaraBettingAction), заместващите и тестовите ботове (избор само
// от допустимите суми) и клиентът (бутоните „Плати/Заложи“, ×2, ×3, ×5, ×10). Чист модул без зависимости —
// импортира се и от клиента.
//
// Правило: допустимите суми са кратни на МИНИМУМА на текущото залагане/повишаване (`bet.min` / `blindBet.min`,
// както го дава описанието на опциите), а не на антето: min × 1 (само когато няма „Плати“ — тогава минималният
// залог е самото „Заложи/Плати min“), min × 2, × 3, × 5, × 10 (от 30.12.2026; преди това × 5, × 10, × 20, × 50).
// Над наличните чипове (max) сумата не е достъпна;
// по-голяма сума се прави само с „Ол-ин“ (отделно действие, целта му е voluntary + свободните чипове).
//
// Това е ЦЕЛЕВИЯТ размер на залога (общият доброволен залог на играча в раздаването). Действително удържаните
// допълнителни чипове са целта минус вече внесеното — не се проверяват за кратност и не се закръгляват, затова
// възстановени мачове с некръгли наличности или залози продължават без промяна на чипове.

export const SVARA_BET_MULTIPLIERS = [2, 3, 5, 10] as const

export type SvaraBetFactor = 1 | (typeof SVARA_BET_MULTIPLIERS)[number]

export type SvaraBetSize = {
  factor: SvaraBetFactor
  /** Целевият общ доброволен залог на играча. */
  total: number
  /** false → над наличните чипове (бутонът се показва неактивен). */
  affordable: boolean
}

export type SvaraBetSizeLadder = {
  kind: 'bet' | 'blind-bet'
  sizes: SvaraBetSize[]
}

/** Минималната част от опциите на хода, от която се извежда стълбата (съвместима със сървърния и клиентския тип). */
export type SvaraBetSizeOptions = {
  call: number | null
  bet: { min: number; max: number } | null
  blindBet: { min: number; max: number } | null
}

/**
 * Стълбата на допустимите суми за хода или null, когато няма залагане/повишаване.
 * blindBet има приоритет, както в бутоните (двете никога не са налични едновременно).
 */
export function svaraBetSizeLadder(options: SvaraBetSizeOptions | null | undefined): SvaraBetSizeLadder | null {
  if (!options) return null
  const range = options.blindBet ?? options.bet
  if (!range) return null
  const sizes: SvaraBetSize[] = []
  if (options.call === null) sizes.push({ factor: 1, total: range.min, affordable: range.min <= range.max })
  for (const factor of SVARA_BET_MULTIPLIERS) {
    const total = range.min * factor
    sizes.push({ factor, total, affordable: total <= range.max })
  }
  return { kind: options.blindBet ? 'blind-bet' : 'bet', sizes }
}

/** Достъпните (в рамките на наличните чипове) допустими суми, по нарастване. */
export function svaraAffordableBetTotals(ladder: SvaraBetSizeLadder | null): number[] {
  return ladder ? ladder.sizes.filter((size) => size.affordable).map((size) => size.total) : []
}

/** Допустима ли е целевата сума за залог от този вид по тези опции (без случая „равна на целия остатък“ = Ол-ин). */
export function isSvaraBetSizeAllowed(options: SvaraBetSizeOptions | null | undefined, kind: 'bet' | 'blind-bet', total: number): boolean {
  const ladder = svaraBetSizeLadder(options)
  return !!ladder && ladder.kind === kind && ladder.sizes.some((size) => size.affordable && size.total === total)
}

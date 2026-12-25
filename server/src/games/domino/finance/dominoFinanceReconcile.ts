// Домино — сверяване на финансите с ledger-а (Етап 6В, R3): ЧИСТО ЧЕТЕНЕ върху подадена връзка (в production — независимият четец, `query_only`).
//
// Какво проверява (по мач): условията, ledger-ът, състоянието на мача и фиксираният резултат трябва да се покриват — удръжките са по една на платен вход
// (сума = вход, общо = фонд), `collected` ↔ в ход, `paid` ↔ приключил с точно една награда = фиксираната, към победителя от резултата, без връщания,
// `refunded` ↔ анулиран с по едно връщане на всяка удръжка и без награда. Платен мач (вход > 0 на масата) без ред за условия е разминаване.
// Нищо не се поправя тук: докладът е за наблюдение и за потребителя на outbox (събитие на несверен мач не се маркира като доставено).

type ReadStatement = { all: (...params: Array<string | number | null>) => unknown[]; get: (...params: Array<string | number | null>) => unknown }
export type DominoFinanceReadDatabase = { prepare: (sql: string) => ReadStatement }

export type DominoFinanceProblem = { matchId: string; code: string }

export type DominoFinanceReport = {
  ok: boolean
  problems: readonly DominoFinanceProblem[]
  matches: number
  collected: number
  paid: number
  refunded: number
  /** Платени маси (вход > 0) без ред за условия. */
  paidWithoutTerms: number
}

type TermsRow = { entry_fee: number; paid_entries: number; pot: number; prize_amount: number; state: string }
type LedgerRow = { profile_id: string; entry_type: string; amount: number }

function financeTablesPresent(db: DominoFinanceReadDatabase): boolean {
  const row = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('domino_match_financial_terms', 'domino_match_economy_ledger')").get() as { n: number }
  return Number(row.n) === 2
}

const EXPECTED_STATE: Readonly<Record<string, string>> = Object.freeze({ collected: 'in-progress', paid: 'finished', refunded: 'cancelled' })

/** Разминаванията на ЕДИН мач (празен списък = сверен). `hasFinanceTables` се подава, за да не се чете схемата за всеки мач. */
export function inspectDominoMatchFinance(db: DominoFinanceReadDatabase, matchId: string, hasFinanceTables: boolean): { problems: string[]; terms: TermsRow | null } {
  const problems: string[] = []
  const snapshot = db.prepare('SELECT match_status FROM domino_match_snapshots WHERE match_id = ?').get(matchId) as { match_status: string } | undefined
  const table = db.prepare('SELECT entry_fee FROM domino_match_tables WHERE match_id = ?').get(matchId) as { entry_fee: number } | undefined
  if (snapshot === undefined || table === undefined) return { problems: ['match_incomplete'], terms: null }
  const terms = hasFinanceTables
    ? (db.prepare('SELECT entry_fee, paid_entries, pot, prize_amount, state FROM domino_match_financial_terms WHERE match_id = ?').get(matchId) as TermsRow | undefined) ?? null
    : null
  if (terms === null) {
    if (Number(table.entry_fee) > 0) problems.push('paid_match_without_terms')
    return { problems, terms: null }
  }
  if (EXPECTED_STATE[terms.state] !== snapshot.match_status) problems.push('state_mismatch')
  if (Number(table.entry_fee) !== Number(terms.entry_fee)) problems.push('terms_entry_fee_mismatch')
  const ledger = db.prepare('SELECT profile_id, entry_type, amount FROM domino_match_economy_ledger WHERE match_id = ?').all(matchId) as LedgerRow[]
  const debits = ledger.filter((row) => row.entry_type === 'domino_stake_debit')
  const payouts = ledger.filter((row) => row.entry_type === 'domino_winner_payout')
  const refunds = ledger.filter((row) => row.entry_type === 'domino_stake_refund')
  if (debits.length !== Number(terms.paid_entries) || debits.some((row) => Number(row.amount) !== Number(terms.entry_fee))) problems.push('debit_mismatch')
  else if (debits.reduce((sum, row) => sum + Number(row.amount), 0) !== Number(terms.pot)) problems.push('pot_mismatch')
  if (terms.state === 'collected') {
    if (payouts.length > 0 || refunds.length > 0) problems.push('settlement_rows_while_collected')
  } else if (terms.state === 'paid') {
    const result = db.prepare('SELECT winner_profile_id FROM domino_match_results WHERE match_id = ?').get(matchId) as { winner_profile_id: string } | undefined
    if (refunds.length > 0) problems.push('refund_after_payout')
    if (payouts.length !== 1) problems.push('payout_count')
    else {
      const payout = payouts[0]!
      if (Number(payout.amount) !== Number(terms.prize_amount)) problems.push('payout_amount')
      if (result === undefined) problems.push('payout_without_result')
      else if (result.winner_profile_id !== payout.profile_id) problems.push('payout_winner_mismatch')
      if (!debits.some((row) => row.profile_id === payout.profile_id)) problems.push('payout_to_unpaid_winner')
    }
  } else if (terms.state === 'refunded') {
    if (payouts.length > 0) problems.push('payout_after_refund')
    const refunded = new Map(refunds.map((row) => [row.profile_id, Number(row.amount)]))
    if (refunds.length !== debits.length || debits.some((row) => refunded.get(row.profile_id) !== Number(row.amount))) problems.push('refund_mismatch')
  } else {
    problems.push('unknown_state')
  }
  return { problems, terms }
}

/** Сверка на всички мачове (или само на един). Само четене; грешка на четенето се връща като разминаване `unreadable`. */
export function reconcileDominoFinance(db: DominoFinanceReadDatabase, options: { matchId?: string } = {}): DominoFinanceReport {
  const problems: DominoFinanceProblem[] = []
  let collected = 0
  let paid = 0
  let refunded = 0
  let paidWithoutTerms = 0
  let matches = 0
  try {
    const hasFinance = financeTablesPresent(db)
    const ids = options.matchId === undefined
      ? (db.prepare('SELECT match_id FROM domino_match_snapshots ORDER BY match_id').all() as Array<{ match_id: string }>).map((row) => row.match_id)
      : [options.matchId]
    for (const matchId of ids) {
      matches += 1
      const inspected = inspectDominoMatchFinance(db, matchId, hasFinance)
      for (const code of inspected.problems) {
        problems.push({ matchId, code })
        if (code === 'paid_match_without_terms') paidWithoutTerms += 1
      }
      if (inspected.terms?.state === 'collected') collected += 1
      else if (inspected.terms?.state === 'paid') paid += 1
      else if (inspected.terms?.state === 'refunded') refunded += 1
    }
  } catch {
    problems.push({ matchId: options.matchId ?? '*', code: 'unreadable' })
  }
  return { ok: problems.length === 0, problems, matches, collected, paid, refunded, paidWithoutTerms }
}

export type DominoSettlementVerdict = { status: 'settled' } | { status: 'unsettled'; codes: readonly string[] }

/**
 * Доказателство за потребителя на outbox: терминалното събитие е „изпълнено“ само когато финансовият край на мача е записан и сверен.
 * `match-finished` изисква `paid` (или безплатен мач без условия); `match-cancelled` — `refunded` (или безплатен мач). Всичко друго → `unsettled`.
 */
export function verifyDominoMatchSettlement(db: DominoFinanceReadDatabase, matchId: string, eventType: 'match-finished' | 'match-cancelled'): DominoSettlementVerdict {
  try {
    const inspected = inspectDominoMatchFinance(db, matchId, financeTablesPresent(db))
    const codes = [...inspected.problems]
    if (inspected.terms !== null) {
      const wanted = eventType === 'match-finished' ? 'paid' : 'refunded'
      if (inspected.terms.state !== wanted && !codes.includes('state_mismatch')) codes.push('not_settled')
    }
    return codes.length === 0 ? { status: 'settled' } : { status: 'unsettled', codes }
  } catch {
    return { status: 'unsettled', codes: ['unreadable'] }
  }
}

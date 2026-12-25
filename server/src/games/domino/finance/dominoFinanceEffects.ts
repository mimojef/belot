// Домино — финансовите ефекти на мача (Етап 6): удръжка на входовете, уреждане на наградата и връщане на входовете.
//
// Всичко е ЕФЕКТ в транзакцията на store-а на Домино (същата `BEGIN IMMEDIATE`, същата връзка, СЛЕД записа на snapshot-а и ПРЕДИ COMMIT):
// парите и състоянието на мача се записват или заедно, или никое. Нищо тук не отваря транзакция, не вика друг store и не чака. Съществуващата
// финансова инфраструктура на платформата: `profile_wallets` (портфейлите), `match_rooms` (общият каталог на входовете и комисионите) и
// `prizeFormula` (наградата) — НЕ се създава втори портфейл и втора формула.
//
// Правила (раздел 7, 33.10 и 45.7 на docs/domino-architecture.md; заданието на собственика за Етап 6):
//   • СТАРТ (`create`): входът се удържа ЕДНОКРАТНО и САМО при действителното създаване на мача. Условията (вход, платени входове, комисиона от
//     каталога НА СТАРТА, фонд, награда) се фиксират в `domino_match_financial_terms` със състояние `collected`; по един ред в ledger-а на участник.
//     Баланс под входа → ефектът хвърля, ЦЯЛАТА транзакция (вкл. snapshot-ът и другите удръжки) се връща — никой не е удържан.
//   • КРАЙ (`finish`): победителят (реалният профил, дори ако при победата мястото му се управлява от бот) получава ЦЯЛАТА фиксирана награда;
//     напусналите доброволно губят входа (нищо не се връща и нищо не се променя); състоянието минава `collected → paid`.
//   • АНУЛИРАНЕ (`cancel`, само за доказано невъзстановим мач): връща се ТОЧНО реално удържаното (R3: по редовете на ledger-а, не по участниците на
//     snapshot-а, не по входа на масата); `collected → refunded`. Приключил (`paid`) мач никога не се анулира.
//   • R3: сумите и еднократността се основават САМО на ledger-а (UNIQUE мач+профил+вид + тригерите на схемата); ефектите са детерминирани и
//     идемпотентни — повторно изпълнение след срив/неясен COMMIT не променя нищо. Липсват ли редове в ledger-а, няма удържани пари → няма
//     какво да се изплаща или връща (никога „създаване“ на пари).
//   • Платен мач е възможен само през преградата `DOMINO_PAID_MATCHES_AVAILABLE` (5А, затворена); този файл не я пипа.

import { createHash } from 'node:crypto'
import { checkCommissionBpsPolicy } from '../../../economy/entryLevelPolicy.js'
import { computePrizeBreakdown, DEFAULT_SITE_COMMISSION_BPS } from '../../../economy/prizeFormula.js'
import type { DominoStoreEffect, DominoStoreEffectContext, DominoStoreRow, DominoStoreTransaction } from '../store/dominoStoreTypes.js'

export const DOMINO_FINANCE_RULES_VERSION = 'domino-entry-v1'

export const DOMINO_LEDGER_STAKE_DEBIT = 'domino_stake_debit'
export const DOMINO_LEDGER_WINNER_PAYOUT = 'domino_winner_payout'
export const DOMINO_LEDGER_STAKE_REFUND = 'domino_stake_refund'
export type DominoLedgerEntryType = typeof DOMINO_LEDGER_STAKE_DEBIT | typeof DOMINO_LEDGER_WINNER_PAYOUT | typeof DOMINO_LEDGER_STAKE_REFUND

export type DominoFinanceFailureCode =
  | 'invalid_entry'
  | 'participants_mismatch'
  | 'finance_schema_missing'
  | 'entry_level_unavailable'
  | 'invalid_commission'
  | 'invalid_prize'
  | 'insufficient_balance'
  | 'wallet_missing'
  | 'terms_conflict'
  | 'no_result'
  | 'winner_not_paid_in'
  | 'already_settled'
  | 'ledger_conflict'

/** Детерминиран отказ на финансов ефект (цялата транзакция се връща; store-ът го класифицира като `effect-failed`). */
export class DominoFinanceError extends Error {
  constructor(readonly code: DominoFinanceFailureCode, readonly matchId: string, readonly profileId: string | null = null) {
    super(`domino finance: ${code}`)
    this.name = 'DominoFinanceError'
  }
}

export type DominoFinanceTerms = {
  matchId: string
  rulesVersion: string
  entryFee: number
  paidEntries: number
  siteCommissionBps: number
  pot: number
  prizeAmount: number
  siteCommission: number
  state: 'collected' | 'paid' | 'refunded'
  collectedAtMs: number
  settledAtMs: number | null
}

export type DominoFinanceDiagnostic = { kind: DominoStoreEffectContext['kind']; code: DominoFinanceFailureCode; matchId: string; profileId: string | null }

export type DominoFinanceOptions = {
  /** Диагностика на отказан ефект (код + мач; без суми). Грешка в нея не влияе на отказа. */
  onRefused?: (diagnostic: DominoFinanceDiagnostic) => void
}

const num = (row: DominoStoreRow, key: string): number => Number(row[key])

function ledgerId(matchId: string, profileId: string, type: DominoLedgerEntryType): string {
  return createHash('sha256').update(`${matchId}\n${profileId}\n${type}`, 'utf8').digest('hex')
}

function financeTablesPresent(tx: DominoStoreTransaction): boolean {
  const row = tx.get("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('domino_match_financial_terms', 'domino_match_economy_ledger')")
  return row !== undefined && num(row, 'n') === 2
}

export function readDominoFinanceTerms(tx: DominoStoreTransaction, matchId: string): DominoFinanceTerms | null {
  const row = tx.get(
    'SELECT match_id, rules_version, entry_fee, paid_entries, site_commission_bps, pot, prize_amount, site_commission, state, collected_at_ms, settled_at_ms FROM domino_match_financial_terms WHERE match_id = ?',
    matchId,
  )
  if (row === undefined) return null
  return {
    matchId: String(row.match_id),
    rulesVersion: String(row.rules_version),
    entryFee: num(row, 'entry_fee'),
    paidEntries: num(row, 'paid_entries'),
    siteCommissionBps: num(row, 'site_commission_bps'),
    pot: num(row, 'pot'),
    prizeAmount: num(row, 'prize_amount'),
    siteCommission: num(row, 'site_commission'),
    state: String(row.state) as DominoFinanceTerms['state'],
    collectedAtMs: num(row, 'collected_at_ms'),
    settledAtMs: row.settled_at_ms === null ? null : num(row, 'settled_at_ms'),
  }
}

function ledgerRow(tx: DominoStoreTransaction, matchId: string, profileId: string, type: DominoLedgerEntryType): DominoStoreRow | undefined {
  return tx.get('SELECT amount FROM domino_match_economy_ledger WHERE match_id = ? AND profile_id = ? AND entry_type = ?', matchId, profileId, type)
}

function walletBalance(tx: DominoStoreTransaction, profileId: string): number {
  const row = tx.get('SELECT yellow_coins_balance FROM profile_wallets WHERE profile_id = ?', profileId)
  return row === undefined ? 0 : num(row, 'yellow_coins_balance')
}

function insertLedger(tx: DominoStoreTransaction, matchId: string, profileId: string, type: DominoLedgerEntryType, amount: number, balanceAfter: number, at: number): void {
  tx.run(
    'INSERT INTO domino_match_economy_ledger (ledger_id, match_id, profile_id, entry_type, amount, balance_after, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ledgerId(matchId, profileId, type), matchId, profileId, type, amount, balanceAfter, at,
  )
}

/** Удръжка с гарант на баланса в САМИЯ оператор (никога отрицателен баланс; TOCTOU след проверката не може да мине). */
function debitWallet(tx: DominoStoreTransaction, matchId: string, profileId: string, amount: number): number {
  const result = tx.run(
    'UPDATE profile_wallets SET yellow_coins_balance = yellow_coins_balance - ?, updated_at = CURRENT_TIMESTAMP WHERE profile_id = ? AND yellow_coins_balance >= ?',
    amount, profileId, amount,
  )
  if (result.changes !== 1) throw new DominoFinanceError('insufficient_balance', matchId, profileId)
  return walletBalance(tx, profileId)
}

function creditWallet(tx: DominoStoreTransaction, matchId: string, profileId: string, amount: number): number {
  tx.run('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, 0) ON CONFLICT(profile_id) DO NOTHING', profileId)
  const result = tx.run('UPDATE profile_wallets SET yellow_coins_balance = yellow_coins_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE profile_id = ?', amount, profileId)
  if (result.changes !== 1) throw new DominoFinanceError('wallet_missing', matchId, profileId)
  return walletBalance(tx, profileId)
}

/** Комисионата на входа от ОБЩИЯ каталог (`match_rooms`) в момента на старта: липсващо/изключено ниво → отказ; NULL → общата стойност по подразбиране; невалидна → отказ. */
function resolveCommissionBps(tx: DominoStoreTransaction, matchId: string, entryFee: number): number {
  const row = tx.get('SELECT is_enabled, site_commission_bps FROM match_rooms WHERE stake_amount = ?', entryFee)
  if (row === undefined || num(row, 'is_enabled') !== 1) throw new DominoFinanceError('entry_level_unavailable', matchId)
  const raw = row.site_commission_bps
  if (raw === null || raw === undefined) return DEFAULT_SITE_COMMISSION_BPS
  if (typeof raw !== 'number' || checkCommissionBpsPolicy(raw).length !== 0) throw new DominoFinanceError('invalid_commission', matchId)
  return raw
}

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && new Set(left).size === left.length && left.every((id) => right.includes(id))
}

/** Обвивка: диагностика на отказа (не го променя). */
function withDiagnostics(options: DominoFinanceOptions | undefined, body: DominoStoreEffect): DominoStoreEffect {
  return (tx, context) => {
    try {
      body(tx, context)
    } catch (error) {
      if (error instanceof DominoFinanceError && options?.onRefused !== undefined) {
        try { options.onRefused({ kind: context.kind, code: error.code, matchId: error.matchId, profileId: error.profileId }) } catch { /* диагностиката не променя отказа */ }
      }
      throw error
    }
  }
}

// ── Старт ───────────────────────────────────────────────────────────────────────────────

export type DominoFinanceStartClaim = { matchId: string; entryFee: number; profileIds: readonly string[] }

/** Ефектът на старта на ПЛАТЕН мач: фиксира условията и удържа входа от всеки участник (всичко или нищо). */
export function createDominoStartEffect(claim: DominoFinanceStartClaim, options?: DominoFinanceOptions): DominoStoreEffect {
  return withDiagnostics(options, (tx, context) => {
    const { matchId, entryFee } = claim
    if (context.kind !== 'create' || context.matchId !== matchId || !Number.isSafeInteger(entryFee) || entryFee <= 0) throw new DominoFinanceError('invalid_entry', matchId)
    if (!sameMembers(context.participants, claim.profileIds)) throw new DominoFinanceError('participants_mismatch', matchId)
    if (!financeTablesPresent(tx)) throw new DominoFinanceError('finance_schema_missing', matchId)
    const siteCommissionBps = resolveCommissionBps(tx, matchId, entryFee)
    const formula = computePrizeBreakdown({ entryFee, paidEntries: context.participants.length, winners: 1, siteCommissionBps })
    if (!formula.ok) throw new DominoFinanceError('invalid_prize', matchId)
    const breakdown = formula.breakdown
    const existing = readDominoFinanceTerms(tx, matchId)
    if (existing === null) {
      tx.run(
        "INSERT INTO domino_match_financial_terms (match_id, rules_version, entry_fee, paid_entries, site_commission_bps, pot, prize_amount, site_commission, state, collected_at_ms, settled_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'collected', ?, NULL)",
        matchId, DOMINO_FINANCE_RULES_VERSION, entryFee, context.participants.length, siteCommissionBps, breakdown.pot, breakdown.prizePerWinner, breakdown.siteCommission, context.at,
      )
    } else if (existing.entryFee !== entryFee || existing.paidEntries !== context.participants.length || existing.state !== 'collected') {
      throw new DominoFinanceError('terms_conflict', matchId)
    }
    for (const profileId of context.participants) {
      if (ledgerRow(tx, matchId, profileId, DOMINO_LEDGER_STAKE_DEBIT) !== undefined) continue // идемпотентно: вече удържан
      const balanceAfter = debitWallet(tx, matchId, profileId, entryFee)
      insertLedger(tx, matchId, profileId, DOMINO_LEDGER_STAKE_DEBIT, entryFee, balanceAfter, context.at)
    }
  })
}

// ── Край ────────────────────────────────────────────────────────────────────────────────

/** Ефектът на приключването: цялата фиксирана награда на победителя (реалния профил). Мач без удържани входове (ред за условия липсва) — нищо не се изплаща. */
export function createDominoFinishEffect(options?: DominoFinanceOptions): DominoStoreEffect {
  return withDiagnostics(options, (tx, context) => {
    const { matchId } = context
    if (context.kind !== 'finish') throw new DominoFinanceError('invalid_entry', matchId)
    if (!financeTablesPresent(tx)) return
    const terms = readDominoFinanceTerms(tx, matchId)
    if (terms === null) return // R3: нищо не е удържано → няма фонд, от който да се плаща
    if (terms.state === 'refunded') throw new DominoFinanceError('already_settled', matchId)
    if (context.result === null) throw new DominoFinanceError('no_result', matchId)
    const winner = context.result.winnerId
    if (terms.state === 'paid') {
      if (ledgerRow(tx, matchId, winner, DOMINO_LEDGER_WINNER_PAYOUT) === undefined) throw new DominoFinanceError('ledger_conflict', matchId, winner)
      return // идемпотентно: вече изплатено
    }
    // Победителят е платил входа си (по ledger-а), иначе наградата не е негова.
    if (ledgerRow(tx, matchId, winner, DOMINO_LEDGER_STAKE_DEBIT) === undefined) throw new DominoFinanceError('winner_not_paid_in', matchId, winner)
    const balanceAfter = creditWallet(tx, matchId, winner, terms.prizeAmount)
    insertLedger(tx, matchId, winner, DOMINO_LEDGER_WINNER_PAYOUT, terms.prizeAmount, balanceAfter, context.at)
    const settled = tx.run("UPDATE domino_match_financial_terms SET state = 'paid', settled_at_ms = ? WHERE match_id = ? AND state = 'collected'", context.at, matchId)
    if (settled.changes !== 1) throw new DominoFinanceError('terms_conflict', matchId)
  })
}

// ── Анулиране ───────────────────────────────────────────────────────────────────────────

/** Ефектът на автоматичното анулиране на доказано невъзстановим мач: връща реално удържаното по редовете на ledger-а (точно веднъж на профил). */
export function createDominoCancelEffect(options?: DominoFinanceOptions): DominoStoreEffect {
  return withDiagnostics(options, (tx, context) => {
    const { matchId } = context
    if (context.kind !== 'cancel') throw new DominoFinanceError('invalid_entry', matchId)
    if (!financeTablesPresent(tx)) return
    const terms = readDominoFinanceTerms(tx, matchId)
    if (terms === null) return // няма удържани входове → няма какво да се връща
    if (terms.state === 'paid') throw new DominoFinanceError('already_settled', matchId) // приключил мач никога не се анулира
    const debits = tx.all("SELECT profile_id, amount FROM domino_match_economy_ledger WHERE match_id = ? AND entry_type = 'domino_stake_debit' ORDER BY rowid", matchId)
    for (const debit of debits) {
      const profileId = String(debit.profile_id)
      if (ledgerRow(tx, matchId, profileId, DOMINO_LEDGER_STAKE_REFUND) !== undefined) continue // идемпотентно: вече върнат
      const amount = num(debit, 'amount')
      const balanceAfter = creditWallet(tx, matchId, profileId, amount)
      insertLedger(tx, matchId, profileId, DOMINO_LEDGER_STAKE_REFUND, amount, balanceAfter, context.at)
    }
    if (terms.state === 'collected') {
      const settled = tx.run("UPDATE domino_match_financial_terms SET state = 'refunded', settled_at_ms = ? WHERE match_id = ? AND state = 'collected'", context.at, matchId)
      if (settled.changes !== 1) throw new DominoFinanceError('terms_conflict', matchId)
    }
  })
}

// ── Портът към модула ───────────────────────────────────────────────────────────────────

export type DominoFinancePort = {
  /** Платен мач → ефектът на удръжката; безплатен (вход 0) → без ефекти (нищо не се удържа). */
  startEffects: (claim: DominoFinanceStartClaim) => readonly DominoStoreEffect[] | undefined
  finishEffects: () => readonly DominoStoreEffect[]
  recoveryEffectsForCancel: () => readonly DominoStoreEffect[]
  recoveryEffectsForFinish: () => readonly DominoStoreEffect[]
}

/** Свързва ефектите с портовете на модула на мачовете (`startEffects`, `finishEffects`, `recoveryEffectsForCancel`, `recoveryEffectsForFinish`). */
export function createDominoFinancePort(options?: DominoFinanceOptions): DominoFinancePort {
  return {
    startEffects: (claim) => (claim.entryFee > 0 ? [createDominoStartEffect(claim, options)] : undefined),
    finishEffects: () => [createDominoFinishEffect(options)],
    recoveryEffectsForCancel: () => [createDominoCancelEffect(options)],
    recoveryEffectsForFinish: () => [createDominoFinishEffect(options)],
  }
}

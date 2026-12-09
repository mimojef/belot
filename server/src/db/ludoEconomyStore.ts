import { randomUUID } from 'node:crypto'
import type { ProfileId } from '../core/serverTypes.js'
import { buildLudoMatchSnapshotRow, UPSERT_LUDO_MATCH_SNAPSHOT_SQL } from './activeLudoMatchSnapshotStore.js'
import type { LudoMatchSnapshot } from '../game/ludoMatchRuntime.js'
import { computePrizeBreakdown, DEFAULT_SITE_COMMISSION_BPS } from '../economy/prizeFormula.js'
import { checkCommissionBpsPolicy } from '../economy/entryLevelPolicy.js'
import { commitTransaction, failStopProcess, rollbackAfterFailure, type FailStop } from './sqliteTransactionGuard.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

// Чист economy API за Ludo — НЕ форсира Ludo обекти (LudoRoom/Match, LudoColor)
// в matchEconomyStore.ts-ите Белот-specific функции (те приемат ServerRoom/
// Team/Seat и четат room.game.authoritativeState.phase==='match-ended', което
// Ludo обекти структурно нямат). Огледало на matchEconomyStore.ts/
// tournamentEconomyStore.ts архитектурата (виж audit-а в тикета) — всеки
// domain си има собствен economy store със собствени prepared statements
// срещу СЪЩАТА canonical profile_wallets таблица + собствена ledger таблица
// (ludo_match_economy_ledger, виж 20260919_001 миграцията).
//
// matchEconomyStore.hasEnoughBalance() е вече 100% generic (само profileId +
// amount, никаква ServerRoom зависимост) — преизползва се директно от Ludo
// кода вместо да се дублира тук.

export type LudoEconomyStore = {
  getWalletBalance: (profileId: ProfileId) => number
  /**
   * Атомарен ALL-OR-NOTHING debit на stake-а от ВСЕКИ profileId в списъка.
   * Ако дори един debit не може да се извърши (недостатъчен баланс в
   * последния момент — TOCTOU race след pre-check-а на caller-а), ЦЯЛАТА
   * транзакция се rollback-ва и никой не е debit-нат. Идемпотентно per
   * (matchId, profileId, 'ludo_stake_debit') — повторен опит за същия match
   * е no-op за вече debit-натите profiles.
   */
  collectLudoMatchStakes: (
    matchId: string,
    profileIds: ProfileId[],
    stakeAmount: number,
  ) =>
    | { ok: true }
    | { ok: false; message: string; insufficientProfileId: ProfileId | null }
  /**
   * КРИТИЧНА start transaction (виж task spec §3 "ЗАТВОРИ ТОЗИ ПРОЗОРЕЦ") —
   * ЕДНА atomic DB transaction, СЪЩАТА semantics като collectLudoMatchStakes
   * (all-or-nothing debit, идемпотентно per (matchId, profileId,
   * 'ludo_stake_debit')), плюс insert-ва initialSnapshot-а (виж
   * activeLudoMatchSnapshotStore.ts) в СЪЩАТА транзакция. Инвариант: ако
   * stake debit-ът е commit-нат, initial active match snapshot ЗАДЪЛЖИТЕЛНО
   * съществува в DB — ако snapshot insert-ът fail-не, ЦЕЛИЯТ debit се
   * rollback-ва (никой не е задебитиран за match, който няма persisted
   * snapshot). Reuse-ва СЪЩАТА connection като debit-а (не отделен store) —
   * SQLite транзакциите са per-connection, затова activeLudoMatchSnapshotStore
   * (собствена connection) не може да участва в ТАЗИ transaction; вместо това
   * пише директно тук през UPSERT_LUDO_MATCH_SNAPSHOT_SQL (canonical текст,
   * споделен от activeLudoMatchSnapshotStore.ts, за да остане ЕДНО място,
   * което дефинира snapshot row shape-а).
   */
  collectLudoMatchStakesWithInitialSnapshot: (
    matchId: string,
    profileIds: ProfileId[],
    stakeAmount: number,
    initialSnapshot: LudoMatchSnapshot,
  ) => LudoStartCollectResult
  /**
   * Етап 9Д.3Б: САМО четене — дали стартовата транзакция на matchId е трайно
   * записана (вход за всеки участник, началният snapshot, финансовите условия).
   */
  verifyLudoMatchStart: (
    matchId: string,
    profileIds: ProfileId[],
    stakeAmount: number,
    initialSnapshot: LudoMatchSnapshot,
  ) => LudoStartVerification
  /**
   * Сумата от всички успешно debit-нати 'ludo_stake_debit' ledger записи за
   * този match — authoritative pot, независим от текущия in-memory
   * match.players state (forfeit премахва quitter-а от players array-я, но
   * ledger записът му остава завинаги — pot-ът не бива да "свие" заради
   * forfeit).
   */
  getLudoMatchTotalPot: (matchId: string) => number
  /**
   * Idempotent payout към winner-а, точно
   * веднъж per matchId. Ако вече е платено (duplicate finished transition,
   * reconnect replay), връща historical amount от ledger-а вместо да
   * credit-не отново.
   */
  payoutLudoMatchWinner: (
    matchId: string,
    winnerProfileId: ProfileId,
  ) => LudoPayoutResult
  close: () => void
}

/**
 * Етап 9Д.3Б — резултатът от стартовата транзакция.
 *  - insufficient_balance / invalid_input / invalid_terms: бизнес отказ
 *    (досегашното поведение — изваждане от стаята);
 *  - storage_failed: ПОТВЪРДЕНО незаписана (ROLLBACK или доказано отсъствие
 *    след неясен COMMIT) — нищо не е удържано, стаята остава;
 *  - commit_unknown: COMMIT хвърли и проверката не доказа нито записване, нито
 *    отсъствие — НЕ е нито успех, нито окончателен неуспех.
 * ok:true с recoveredFromAmbiguousCommit — COMMIT хвърли, но проверката доказа,
 * че всичко очаквано е записано и съвпада.
 */
export type LudoStartCollectResult =
  | { ok: true; recoveredFromAmbiguousCommit?: true }
  | { ok: false; reason: 'insufficient_balance'; message: string; insufficientProfileId: ProfileId }
  | { ok: false; reason: 'invalid_input' | 'invalid_terms' | 'storage_failed' | 'commit_unknown'; message: string; insufficientProfileId: null }

/** committed — всичко очаквано е налице и съвпада; absent — нищо от транзакцията; иначе противоречиво/нечетимо. */
export type LudoStartVerification = 'committed' | 'absent' | 'contradictory' | 'unreadable'

/**
 * Етап 9Д.3Б — изплащане, защитено ПО МАЧ (независимо от победителя):
 *  - alreadyPaid: true само при ИДЕНТИЧНО предишно изплащане (единствен запис,
 *    същият победител, същата сума);
 *  - payout_conflict: друг победител, различна сума или няколко изплащания —
 *    без ново изплащане, без отнемане, без поправка на ledger-а;
 *  - storage_failed: потвърдено незаписано; commit_unknown: неясен COMMIT, който
 *    проверката не разреши (без повторен опит).
 */
export type LudoPayoutConflict = 'different_winner' | 'amount_mismatch' | 'multiple_payouts'
export type LudoPayoutResult =
  | { ok: true; totalPot: number; prizeAmount: number; alreadyPaid: boolean }
  | { ok: false; reason: 'no_pot' | 'invalid_terms' | 'storage_failed' | 'commit_unknown'; message: string }
  | { ok: false; reason: 'payout_conflict'; conflict: LudoPayoutConflict; message: string }

type WalletRow = { yellow_coins_balance: number }
type LudoLedgerEntryType = 'ludo_stake_debit' | 'ludo_winner_payout'

// Integer-only arithmetic — виж task spec-а. Remainder-ът винаги остава в
// platformShare (никога не се credit-ва на никого, никакъв fiktiven platform
// profile — виж §8 в task spec-а).
/** Правилото отпреди Етап 4В — САМО за мачове без фиксирани условия (започнали преди това). */
export function computeLudoWinnerPrize(totalPot: number): number {
  return Math.floor((totalPot * 80) / 100)
}

// Етап 4В: наградата по общата формула (prizeFormula.ts) — 1 победител,
// фонд = реално платените входове, общата комисиона от каталога (match_rooms),
// фиксирана при старта в ludo_match_financial_terms.
export const LUDO_FORMULA_RULES = 'ludo-formula-v1' as const

export function computeLudoFormulaPrize(entryFee: number, paidEntries: number, siteCommissionBps: number): number | null {
  if (checkCommissionBpsPolicy(siteCommissionBps).length > 0) return null
  const result = computePrizeBreakdown({ entryFee, paidEntries, winners: 1, siteCommissionBps })
  return result.ok ? result.breakdown.prizePerWinner : null
}

export async function createLudoEconomyStore(
  databaseFilePath: string,
  // Етап 9Д.3Б: поведението при незатворена транзакция (по подразбиране —
  // fail-stop на процеса; тестовете подават собствено, за да го наблюдават).
  options: { failStop?: FailStop } = {},
): Promise<LudoEconomyStore> {
  const failStop = options.failStop ?? failStopProcess
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })

  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')

  const ensureWalletStatement = database.prepare(`
    INSERT INTO profile_wallets (profile_id, yellow_coins_balance)
    VALUES (?, 0)
    ON CONFLICT(profile_id) DO NOTHING;
  `)

  const selectWalletStatement = database.prepare(`
    SELECT yellow_coins_balance FROM profile_wallets WHERE profile_id = ? LIMIT 1;
  `)

  const debitWalletStatement = database.prepare(`
    UPDATE profile_wallets
    SET yellow_coins_balance = yellow_coins_balance - ?, updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ? AND yellow_coins_balance >= ?;
  `)

  const creditWalletStatement = database.prepare(`
    UPDATE profile_wallets
    SET yellow_coins_balance = yellow_coins_balance + ?, updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ?;
  `)

  const insertLedgerStatement = database.prepare(`
    INSERT INTO ludo_match_economy_ledger (
      ledger_id, match_id, profile_id, entry_type, amount, balance_after
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(match_id, profile_id, entry_type) DO NOTHING;
  `)

  const selectLedgerStatement = database.prepare(`
    SELECT ledger_id FROM ludo_match_economy_ledger
    WHERE match_id = ? AND profile_id = ? AND entry_type = ? LIMIT 1;
  `)

  const selectLedgerAmountStatement = database.prepare(`
    SELECT amount FROM ludo_match_economy_ledger
    WHERE match_id = ? AND profile_id = ? AND entry_type = ? LIMIT 1;
  `)

  const selectDebitCountStatement = database.prepare(`
    SELECT COUNT(*) AS n FROM ludo_match_economy_ledger
    WHERE match_id = ? AND entry_type = 'ludo_stake_debit';
  `)

  // Етап 4В: общата комисиона на входа от общия каталог; липсващ вход /
  // NULL → 20% по подразбиране. Невалидна стойност → null (стартът се отказва).
  function resolveCommonCommissionBps(stakeAmount: number): number | null {
    const columns = database.prepare('PRAGMA table_info(match_rooms)').all() as Array<{ name: string }>
    if (!columns.some((c) => c.name === 'site_commission_bps')) return DEFAULT_SITE_COMMISSION_BPS
    const row = database.prepare('SELECT site_commission_bps AS bps FROM match_rooms WHERE stake_amount = ?').get(stakeAmount) as { bps: unknown } | undefined
    const bps = row?.bps ?? null
    if (bps === null) return DEFAULT_SITE_COMMISSION_BPS
    return checkCommissionBpsPolicy(bps).length === 0 ? bps as number : null
  }

  function selectTerms(matchId: string): { entry_fee: number; site_commission_bps: number; rules_version: string } | null {
    return (database.prepare('SELECT entry_fee, site_commission_bps, rules_version FROM ludo_match_financial_terms WHERE match_id = ?').get(matchId) as { entry_fee: number; site_commission_bps: number; rules_version: string } | undefined) ?? null
  }

  const selectPotStatement = database.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total FROM ludo_match_economy_ledger
    WHERE match_id = ? AND entry_type = 'ludo_stake_debit';
  `)

  // Реализира ТОЧНО активния критичен start transaction (виж
  // collectLudoMatchStakesWithInitialSnapshot doc коментара по-горе) — СЪЩИЯТ
  // SQL текст като activeLudoMatchSnapshotStore.ts's upsertMatch, за да
  // остане редът в active_ludo_match_snapshots идентичен независимо коя от
  // двете connections го е записала.
  const insertInitialMatchSnapshotStatement = database.prepare(UPSERT_LUDO_MATCH_SNAPSHOT_SQL)

  function getWalletBalance(profileId: ProfileId): number {
    const row = selectWalletStatement.get(profileId) as WalletRow | undefined
    return row?.yellow_coins_balance ?? 0
  }

  function hasLedgerEntry(matchId: string, profileId: ProfileId, entryType: LudoLedgerEntryType): boolean {
    return Boolean(selectLedgerStatement.get(matchId, profileId, entryType))
  }

  function getLedgerAmount(matchId: string, profileId: ProfileId, entryType: LudoLedgerEntryType): number | null {
    const row = selectLedgerAmountStatement.get(matchId, profileId, entryType) as { amount: number } | undefined
    return row?.amount ?? null
  }

  function getLudoMatchTotalPot(matchId: string): number {
    const row = selectPotStatement.get(matchId) as { total: number } | undefined
    return row?.total ?? 0
  }

  function collectLudoMatchStakes(
    matchId: string,
    profileIds: ProfileId[],
    stakeAmount: number,
  ): { ok: true } | { ok: false; message: string; insufficientProfileId: ProfileId | null } {
    if (!Number.isInteger(stakeAmount) || stakeAmount <= 0) {
      return { ok: false, message: 'Невалиден залог за Ludo игра.', insufficientProfileId: null }
    }
    if (profileIds.length === 0) {
      return { ok: true }
    }

    try {
      database.exec('BEGIN;')

      for (const profileId of profileIds) {
        ensureWalletStatement.run(profileId)

        if (hasLedgerEntry(matchId, profileId, 'ludo_stake_debit')) {
          continue
        }

        const debitResult = debitWalletStatement.run(stakeAmount, profileId, stakeAmount) as { changes?: number }

        if ((debitResult.changes ?? 0) === 0) {
          database.exec('ROLLBACK;')
          return {
            ok: false,
            message: 'Недостатъчен баланс за залога.',
            insufficientProfileId: profileId,
          }
        }

        insertLedgerStatement.run(
          randomUUID(),
          matchId,
          profileId,
          'ludo_stake_debit',
          stakeAmount,
          getWalletBalance(profileId),
        )
      }

      database.exec('COMMIT;')
    } catch (error) {
      try {
        database.exec('ROLLBACK;')
      } catch {
        // surface the original failure
      }
      return {
        ok: false,
        message: error instanceof Error ? error.message : 'Залозите не бяха начислени.',
        insufficientProfileId: null,
      }
    }

    return { ok: true }
  }

  // Виж collectLudoMatchStakesWithInitialSnapshot doc коментара в
  // LudoEconomyStore типа по-горе — ИДЕНТИЧЕН debit loop като
  // collectLudoMatchStakes (нарочно дублиран тук, не reuse чрез helper,
  // защото трябва да сподели ЕДНА транзакция с snapshot insert-а долу; общ
  // helper би или разбил транзакцията на два BEGIN/COMMIT блока, или изисквал
  // caller-ите на collectLudoMatchStakes да минават през "in transaction"
  // флаг параметър навсякъде — по-рисково от контролирано дублиране на ~15
  // реда добре тестван код), плюс insert на initialSnapshot-а В СЪЩАТА
  // транзакция.
  // Етап 9Д.3Б: всички изплащания на мача (за всеки профил) — защитата е ПО МАЧ.
  const selectMatchPayoutsStatement = database.prepare(`
    SELECT profile_id, amount FROM ludo_match_economy_ledger
    WHERE match_id = ? AND entry_type = 'ludo_winner_payout'
    ORDER BY created_at, ledger_id;
  `)
  const selectMatchDebitsStatement = database.prepare(`
    SELECT profile_id, amount FROM ludo_match_economy_ledger
    WHERE match_id = ? AND entry_type = 'ludo_stake_debit';
  `)
  const selectSnapshotForVerifyStatement = database.prepare(`
    SELECT match_status, revision, snapshot_json FROM active_ludo_match_snapshots WHERE match_id = ?;
  `)
  const selectTermsCountStatement = database.prepare(`
    SELECT COUNT(*) AS n FROM ludo_match_financial_terms WHERE match_id = ?;
  `)

  // Етап 9Д.3Б: САМО четене — дали стартовата транзакция е трайно записана.
  function verifyLudoMatchStart(
    matchId: string,
    profileIds: ProfileId[],
    stakeAmount: number,
    initialSnapshot: LudoMatchSnapshot,
  ): LudoStartVerification {
    try {
      const debits = selectMatchDebitsStatement.all(matchId) as Array<{ profile_id: string; amount: number }>
      const snapshotRow = selectSnapshotForVerifyStatement.get(matchId) as { match_status: string; revision: number; snapshot_json: string } | undefined
      const terms = selectTerms(matchId)
      const termsCount = (selectTermsCountStatement.get(matchId) as { n: number }).n
      if (debits.length === 0 && snapshotRow === undefined && termsCount === 0) return 'absent'
      const expected = new Set(profileIds)
      const debitsMatch = debits.length === expected.size
        && debits.every((row) => expected.has(row.profile_id) && row.amount === stakeAmount)
        && new Set(debits.map((row) => row.profile_id)).size === debits.length
      // Началният snapshot (revision 0, in_progress, същият JSON). По-късна
      // revision в същия процес е невъзможна — мачът още не е в RAM.
      const snapshotMatches = snapshotRow !== undefined && snapshotRow.match_status === 'in_progress' && snapshotRow.revision === 0
        && snapshotRow.snapshot_json === buildLudoMatchSnapshotRow(initialSnapshot).snapshotJson
      const termsMatch = terms !== null && terms.entry_fee === stakeAmount && terms.rules_version === LUDO_FORMULA_RULES
      return debitsMatch && snapshotMatches && termsMatch ? 'committed' : 'contradictory'
    } catch {
      return 'unreadable'
    }
  }

  function collectLudoMatchStakesWithInitialSnapshot(
    matchId: string,
    profileIds: ProfileId[],
    stakeAmount: number,
    initialSnapshot: LudoMatchSnapshot,
  ): LudoStartCollectResult {
    if (!Number.isInteger(stakeAmount) || stakeAmount <= 0) {
      return { ok: false, reason: 'invalid_input', message: 'Невалиден залог за Ludo игра.', insufficientProfileId: null }
    }
    if (profileIds.length === 0) {
      return { ok: false, reason: 'invalid_input', message: 'Ludo match без играчи.', insufficientProfileId: null }
    }
    const context = `ludo start match=${matchId}`

    try {
      // Етап 9Д.3Б: write транзакция от самото начало (BEGIN IMMEDIATE).
      database.exec('BEGIN IMMEDIATE;')

      for (const profileId of profileIds) {
        ensureWalletStatement.run(profileId)

        if (hasLedgerEntry(matchId, profileId, 'ludo_stake_debit')) {
          continue
        }

        const debitResult = debitWalletStatement.run(stakeAmount, profileId, stakeAmount) as { changes?: number }

        if ((debitResult.changes ?? 0) === 0) {
          rollbackAfterFailure(database, context, failStop)
          return {
            ok: false,
            reason: 'insufficient_balance',
            message: 'Недостатъчен баланс за залога.',
            insufficientProfileId: profileId,
          }
        }

        insertLedgerStatement.run(
          randomUUID(),
          matchId,
          profileId,
          'ludo_stake_debit',
          stakeAmount,
          getWalletBalance(profileId),
        )
      }

      // Initial active match snapshot — СЪЩАТА транзакция (виж doc
      // коментара по-горе). Ако тоя insert хвърли, catch блокът по-долу
      // ROLLBACK-ва ЦЕЛИЯ debit заедно с него, не само snapshot-а.
      const row = buildLudoMatchSnapshotRow(initialSnapshot)
      const inserted = insertInitialMatchSnapshotStatement.run(
        row.matchId, row.snapshotVersion, row.ludoRoomId, row.matchStatus,
        row.revision, row.snapshotJson, row.matchStatus,
        row.matchId, row.matchId,
      ) as { changes?: number }
      // Етап 9Д.3Б: защитеният UPSERT отказва (0 промени) запис, който би
      // презаписал по-нов/приключил мач — стартът не може да продължи.
      if ((inserted.changes ?? 0) !== 1) throw new Error('Началният запис на мача беше отказан.')

      // Етап 4В: фиксираните финансови условия — в СЪЩАТА транзакция.
      const siteCommissionBps = resolveCommonCommissionBps(stakeAmount)
      if (siteCommissionBps === null || computeLudoFormulaPrize(stakeAmount, profileIds.length, siteCommissionBps) === null) {
        rollbackAfterFailure(database, context, failStop)
        return { ok: false, reason: 'invalid_terms', message: 'Невалидни финансови условия за този вход.', insufficientProfileId: null }
      }
      database.prepare(`INSERT INTO ludo_match_financial_terms (match_id, rules_version, entry_fee, site_commission_bps)
        VALUES (?, ?, ?, ?) ON CONFLICT(match_id) DO NOTHING`).run(matchId, LUDO_FORMULA_RULES, stakeAmount, siteCommissionBps)
    } catch (error) {
      // Грешка ПРЕДИ COMMIT: ROLLBACK (само при отворена транзакция) —
      // нищо не е записано. Незатворена транзакция → fail-stop.
      rollbackAfterFailure(database, context, failStop)
      return {
        ok: false,
        reason: 'storage_failed',
        message: error instanceof Error ? error.message : 'Играта не можа да стартира.',
        insufficientProfileId: null,
      }
    }

    const commit = commitTransaction(database, context, failStop)
    if (commit.status === 'committed') return { ok: true }
    const message = commit.error instanceof Error ? commit.error.message : 'Играта не можа да стартира.'
    if (commit.status === 'not_committed') return { ok: false, reason: 'storage_failed', message, insufficientProfileId: null }
    // Неясен COMMIT (транзакцията вече е затворена): проверка на трайното
    // състояние — нищо не се приема за даденост, без повторен опит.
    const verification = verifyLudoMatchStart(matchId, profileIds, stakeAmount, initialSnapshot)
    if (verification === 'committed') return { ok: true, recoveredFromAmbiguousCommit: true }
    if (verification === 'absent') return { ok: false, reason: 'storage_failed', message, insufficientProfileId: null }
    return { ok: false, reason: 'commit_unknown', message, insufficientProfileId: null }
  }

  // Етап 9Д.3Б: класификация на вече записаните изплащания за мача.
  function classifyExistingPayouts(
    rows: Array<{ profile_id: string; amount: number }>,
    winnerProfileId: ProfileId,
    prizeAmount: number,
  ): 'none' | 'identical' | LudoPayoutConflict {
    if (rows.length === 0) return 'none'
    if (rows.length > 1) return 'multiple_payouts'
    if (rows[0]!.profile_id !== winnerProfileId) return 'different_winner'
    if (rows[0]!.amount !== prizeAmount) return 'amount_mismatch'
    return 'identical'
  }

  // Ограничен диагностичен сигнал: един ред на мач и вид несъответствие за
  // живота на процеса (ограничен брой ключове), без суми и профили.
  const reportedPayoutConflicts = new Set<string>()
  function reportPayoutConflict(matchId: string, conflict: LudoPayoutConflict): void {
    const key = `${matchId}:${conflict}`
    if (reportedPayoutConflicts.has(key)) return
    if (reportedPayoutConflicts.size >= 1000) return
    reportedPayoutConflicts.add(key)
    console.error(`[ludo-economy] payout conflict match=${matchId} kind=${conflict} — no payout, ledger left unchanged`)
  }

  function payoutLudoMatchWinner(
    matchId: string,
    winnerProfileId: ProfileId,
  ): LudoPayoutResult {
    const context = `ludo payout match=${matchId}`
    let totalPot: number
    let prizeAmount: number

    try {
      // Етап 9Д.3Б: проверката и изплащането — в ЕДНА write транзакция
      // (BEGIN IMMEDIATE): никой друг писач не може да изплати между тях.
      database.exec('BEGIN IMMEDIATE;')

      totalPot = getLudoMatchTotalPot(matchId)
      if (totalPot <= 0) {
        rollbackAfterFailure(database, context, failStop)
        return { ok: false, reason: 'no_pot', message: 'Няма събран залог за този Ludo match.' }
      }

      // Етап 4В: наградата от ФИКСИРАНИТЕ при старта условия. Липсват → мач,
      // започнал преди Етап 4В → досегашното правило (80% от фонда).
      // Несъответствие (фонд ≠ вход × платени входове или невалидни условия) →
      // изплащането се задържа (без грешна сума), видимо в лога.
      const terms = selectTerms(matchId)
      if (terms !== null) {
        const paidEntries = (selectDebitCountStatement.get(matchId) as { n: number }).n
        const formulaPrize = terms.rules_version === LUDO_FORMULA_RULES && terms.entry_fee * paidEntries === totalPot
          ? computeLudoFormulaPrize(terms.entry_fee, paidEntries, terms.site_commission_bps)
          : null
        if (formulaPrize === null) {
          rollbackAfterFailure(database, context, failStop)
          return { ok: false, reason: 'invalid_terms', message: 'Фиксираните финансови условия не съответстват на събрания фонд — изплащането е задържано.' }
        }
        prizeAmount = formulaPrize
      } else {
        prizeAmount = computeLudoWinnerPrize(totalPot)
      }

      const existing = classifyExistingPayouts(
        selectMatchPayoutsStatement.all(matchId) as Array<{ profile_id: string; amount: number }>,
        winnerProfileId,
        prizeAmount,
      )
      if (existing === 'identical') {
        rollbackAfterFailure(database, context, failStop)
        return { ok: true, totalPot, prizeAmount, alreadyPaid: true }
      }
      if (existing !== 'none') {
        rollbackAfterFailure(database, context, failStop)
        reportPayoutConflict(matchId, existing)
        return { ok: false, reason: 'payout_conflict', conflict: existing, message: 'Изплащането е задържано: несъответствие с вече записано изплащане за този мач.' }
      }

      ensureWalletStatement.run(winnerProfileId)
      creditWalletStatement.run(prizeAmount, winnerProfileId)
      const inserted = insertLedgerStatement.run(
        randomUUID(),
        matchId,
        winnerProfileId,
        'ludo_winner_payout',
        prizeAmount,
        getWalletBalance(winnerProfileId),
      ) as { changes?: number }
      // ON CONFLICT DO NOTHING не бива да мълчи след кредита.
      if ((inserted.changes ?? 0) !== 1) throw new Error('Записът на изплащането беше отказан.')
    } catch (error) {
      rollbackAfterFailure(database, context, failStop)
      return {
        ok: false,
        reason: 'storage_failed',
        message: error instanceof Error ? error.message : 'Наградата не беше изплатена.',
      }
    }

    const commit = commitTransaction(database, context, failStop)
    if (commit.status === 'committed') return { ok: true, totalPot, prizeAmount, alreadyPaid: false }
    const message = commit.error instanceof Error ? commit.error.message : 'Наградата не беше изплатена.'
    if (commit.status === 'not_committed') return { ok: false, reason: 'storage_failed', message }
    // Неясен COMMIT: проверка без повторен опит. Точно този запис (единствен,
    // същият победител и сума) → изплатено сега; нищо → незаписано; иначе неясно.
    try {
      const after = classifyExistingPayouts(
        selectMatchPayoutsStatement.all(matchId) as Array<{ profile_id: string; amount: number }>,
        winnerProfileId,
        prizeAmount,
      )
      if (after === 'identical') return { ok: true, totalPot, prizeAmount, alreadyPaid: false }
      if (after === 'none') return { ok: false, reason: 'storage_failed', message }
    } catch {
      // нечетимо → неясно
    }
    return { ok: false, reason: 'commit_unknown', message }
  }

  function close(): void {
    database.close()
  }

  return {
    getWalletBalance,
    collectLudoMatchStakes,
    collectLudoMatchStakesWithInitialSnapshot,
    verifyLudoMatchStart,
    getLudoMatchTotalPot,
    payoutLudoMatchWinner,
    close,
  }
}

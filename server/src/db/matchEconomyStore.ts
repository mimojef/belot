import { randomUUID } from 'node:crypto'
import type { ProfileId, ServerRoom, Team } from '../core/serverTypes.js'
import {
  SERVER_SEAT_ORDER,
  SERVER_TEAM_A_SEATS,
} from '../core/serverTypes.js'
import { escapeSqlLikePattern } from './normalizeProfileIdentityText.js'
import { resolvePinnedBelotPrize } from '../economy/belotFinancialTerms.js'
import type { HeldPayoutJournal } from '../economy/heldPayoutJournal.js'
import { commitTransaction, failStopProcess, rollbackAfterFailure, type FailStop } from './sqliteTransactionGuard.js'
import { classifySqliteError } from '../diagnostics/sqliteErrorDiagnostics.js'
import { QUEUE_STAKE_RECONCILE_CACHE_KIB, withBoundedSqliteCache } from './startupSqliteCache.js'
import { ROOM_SNAPSHOT_UPSERT_SQL, buildRoomSnapshotUpsertParams } from './activeRoomSnapshotStore.js'

type SqliteDatabase = InstanceType<typeof import('node:sqlite').DatabaseSync>

// Transient-vs-permanent classification for technical-abort refund failures
// (root-cause audit follow-up — "refund retry exhaustion" fix, §2 of the
// brief: classify with concrete codebase types, not fragile string
// matching where it can be avoided). Mirrors the exact
// SQLITE_BUSY(5)/SQLITE_LOCKED(6) detection already proven in
// siteVisitStore.ts's isSqliteBusyError — same node:sqlite error shape
// (numeric `errcode`, extended codes folded via `& 0xff`); duplicated
// locally because every store file in this codebase already owns its own
// copy of this exact helper rather than sharing one (established
// convention here, not a new one). The string-regex fallback only covers
// the case where `errcode` is absent — it is the SAME fallback
// siteVisitStore.ts already relies on in production, not a new fragile
// heuristic.
export function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const errcode = (error as { errcode?: unknown }).errcode
  if (typeof errcode === 'number') {
    const primaryCode = errcode & 0xff
    return primaryCode === 5 || primaryCode === 6
  }
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && /database (?:table )?is locked/i.test(message)
}

// A thrown exception from the refund write transaction below is classified
// 'transient' ONLY when it is a positively-identified lock/busy condition —
// exactly the class of failure a DB outage/contention produces, and the
// class this fix's retry policy exists to ride out. Any OTHER thrown
// exception (corrupted file, disk full, unexpected constraint violation)
// is NOT assumed safe to retry forever — it is classified 'permanent' so
// it surfaces as a loud terminal admin-required state instead of silently
// retrying an error nobody has proven is recoverable. Structural data
// problems (missing debit row, unreadable amount) never reach this
// function at all — they are caught by an explicit pre-check BEFORE the
// try/catch (see refundParticipantScopedStake's amount===null branch) and
// classified 'permanent' directly, with no DB exception involved.
export function classifyRefundThrowAsRetryKind(error: unknown): 'transient' | 'permanent' {
  return isSqliteBusyError(error) ? 'transient' : 'permanent'
}

const BOT_WALLET_REFILL_THRESHOLD = 5_000
const BOT_WALLET_REFILL_AMOUNT = 50_000

export type RoomMatchStartResult =
  | { status: 'committed'; botStakesSkipped: boolean; snapshotJson: string }
  | { status: 'rejected'; reason: 'insufficient_balance' | 'snapshot_conflict' | 'storage' | 'invalid_stake'; message: string }
  | { status: 'unknown'; message: string; snapshotJson: string }

export type MatchEconomyStore = {
  /**
   * Етап 9Д.4В: атомарен финансов старт — залози (хора + ботове) и началният
   * snapshot в една транзакция; неясен COMMIT → проверка на трайното състояние.
   */
  startRoomMatchAtomically: (room: ServerRoom, stakeAmount: number, options: { collectBots: boolean }) => RoomMatchStartResult
  /** Етап 9Д.4В: само четене — записан ли е стартът (snapshot + удържания). */
  verifyRoomMatchStart: (room: ServerRoom, snapshotJson: string) => 'written' | 'absent' | 'unknown'
  hasEnoughBalance: (profileId: ProfileId, amount: number) => boolean
  topUpDepletedBotWallets: (room: ServerRoom) => void
  collectQueueStake: (
    queueEntryId: string,
    profileId: ProfileId,
    stakeAmount: number,
  ) => { ok: true } | { ok: false; message: string }
  refundQueueStake: (
    queueEntryId: string,
    profileId: ProfileId,
    stakeAmount: number,
  ) => { ok: true } | { ok: false; message: string }
  collectRoomStakes: (
    room: ServerRoom,
    stakeAmount: number,
  ) => { ok: true } | { ok: false; message: string }
  collectBotStakes: (
    room: ServerRoom,
    stakeAmount: number,
  ) => { ok: true } | { ok: false; message: string }
  payoutMatchWinners: (
    room: ServerRoom,
  ) =>
    | { ok: true; awardedPerSeat: Partial<Record<import('../core/serverTypes.js').Seat, number>> }
    | { ok: false; message: string; held?: HeldPayoutNotice; settled?: boolean }
  /**
   * Етап 3Б.2: записва (идемпотентно) задържано изплащане в
   * belot_held_payouts. Ползва се за повторен опит, когато първоначалният
   * запис в payoutMatchWinners не е успял.
   */
  recordHeldPayout: (record: HeldPayoutRecord, options?: { replay?: boolean }) => { ok: true } | { ok: false; message: string }
  /**
   * Етап 3Б.2: за възстановена при старт маса — ако мачът е приключил, а
   * изплащането би било задържано и още не е регистрирано, го регистрира.
   */
  registerHeldPayoutForRestoredRoom: (room: ServerRoom) => { status: 'not-held' | 'recorded' } | { status: 'failed'; message: string }
  /**
   * Етап 3Б.2 (диагностика при старт): завършени платени Белот мачове по
   * belot_match_completion_ledger (записан ПРЕДИ изплащането), които нямат
   * winner_payout и нямат ред в belot_held_payouts → регистрира ги като
   * 'payout-missing' за ръчна проверка. НИКОГА не начислява жълтици.
   * Изключени: турнири (залог 0), гост мачове, временни ботове.
   */
  registerMissingPayoutsFromCompletionLedger: () => MissingPayoutDiagnosticReport
  getHeldPayout: (matchScope: string) => HeldPayoutRow | null
  listHeldPayouts: (filter?: { status?: HeldPayoutStatus }) => HeldPayoutRow[]
  /**
   * Етап 3Б.2: ръчно уреждане от администратор (сървърен механизъм; без UI).
   * Една транзакция: движение на жълтици + ledger + смяна на статуса, само от
   * 'pending_review'. Никога текущото prize_amount — наградата се подава
   * изрично след проверка и се записва заедно с доказателството.
   */
  settleHeldPayout: (input: SettleHeldPayoutInput) => SettleHeldPayoutResult
  /**
   * Technical-abort refund [1/2] — ROOM-SCOPED debits (root-cause audit:
   * "zombie Belot room / session_in_game lock", economy-safety follow-up).
   * Finds every stake_debit ledger row whose scope starts with
   * `${roomId}:v` (ЛЮБОЙ stateVersion suffix — виж getRoomStakeLedgerScope
   * коментара защо текущия room.game.stateVersion не може да се ползва за
   * reconstruct-ване на оригиналния scope) that has NEITHER a matching
   * stake_refund NOR a winner_payout for the exact same (scope, profileId)
   * — т.е. пари, които са излезли и никога не са се върнали в каквато и да
   * е форма. Покрива: private-room human stakes (collectRoomStakes),
   * private-room/matchmaking bot stakes (collectBotStakes) — ВСИЧКИ от тях
   * са room-scoped по дефиниция. НЕ покрива matchmaking HUMAN stakes (виж
   * refundParticipantScopedStake за тях — queue-scoped, различен namespace).
   * Idempotent: втори опит намира нула недовършени редове и връща празен
   * масив, не хвърля, не refund-ва повторно.
   */
  refundUnsettledRoomScopedStakes: (
    roomId: string,
  ) =>
    | { ok: true; refunds: Array<{ profileId: ProfileId; amount: number; scope: string }> }
    | { ok: false; message: string; kind: 'transient' | 'permanent' }
  /**
   * Technical-abort refund [2/2] — PARTICIPANT-SCOPED debit (за matchmaking
   * human stakes, чийто ledger scope е `queue:${entryId}` — НЕ room-scoped,
   * затова не се намира от refundUnsettledRoomScopedStakes по-горе). Scope-ът
   * идва от HumanRoomParticipant.stakeLedgerScope (записан при room creation
   * от createMatchedRoomFromEntries.ts) — caller-ът (abortQuarantinedRoom)
   * никога не вика това за participant без такъв scope (виж
   * evaluateAutoAbortEligibility — legacy rooms без scope са explicitly
   * excluded от auto-abort). Idempotent: ако refund вече съществува (или
   * debit никога не е съществувал), връща refunded:false без промяна.
   */
  refundParticipantScopedStake: (
    scope: string,
    profileId: ProfileId,
  ) =>
    | { ok: true; refunded: boolean; amount: number | null }
    | { ok: false; message: string; kind: 'transient' | 'permanent' }
  /**
   * Етап 3Б.1: записва (в една транзакция) връзката „queue:<entryId> вход →
   * създадена маса“ за всички хора в новата маса. Идемпотентно (INSERT OR
   * IGNORE). При грешка нищо не се записва и извикващият НЕ създава масата.
   */
  bindQueueStakesToRoom: (
    roomId: string,
    bindings: ReadonlyArray<{ queueScope: string; profileId: ProfileId }>,
  ) => { ok: true } | { ok: false; message: string }
  /**
   * Етап 3Б.1: при старт — класифицира всеки невърнат queue:<id> вход и
   * връща САМО доказано осиротелите (виж QueueStakeReconciliationReport).
   * Трябва да се вика след възстановяването на активните маси и преди
   * сървърът да приема връзки / да тиктака опашката.
   */
  reconcileOrphanedQueueStakes: (input: {
    activeRooms: ReadonlyArray<{ roomId: string; queueStakes: ReadonlyArray<{ queueScope: string; profileId: ProfileId }> }>
    /** 'auto' (по подразбиране) = бърз път след epoch; 'full-scan' = пълният скан (еталон за тестове, fallback). */
    strategy?: QueueStakeReconcileStrategy
  }) => QueueStakeReconciliationReport
  close: () => void
}

export const MATCHMAKING_STAKE_BINDINGS_MIGRATION = '20261126_002_matchmaking_stake_bindings.sql'

// ─── Етап 3Б.2: регистър на задържаните изплащания ──────────────────────

export type HeldPayoutStatus = 'pending_review' | 'settled_payout' | 'settled_refund' | 'closed_no_action'

export type HeldPayoutReason = 'invalid' | 'stake-mismatch' | 'payout-missing'

export type MissingPayoutDiagnosticReport = {
  /** Завършени платени мачове без winner_payout и без ред в регистъра. */
  found: number
  registered: string[]
  failed: Array<{ matchScope: string; message: string }>
}

export type HeldPayoutParticipant = {
  /** null — случай, възстановен от belot_match_completion_ledger (няма място). */
  seat: (typeof SERVER_SEAT_ORDER)[number] | null
  team: Team
  /** 'unknown' — възстановен от belot_match_completion_ledger. */
  kind: 'human' | 'bot' | 'unknown'
  profileId: ProfileId | null
  stakeLedgerScope: string | null
  isWinner: boolean
}

export type HeldPayoutStakeDebit = { scope: string; profileId: ProfileId; amount: number }

export type HeldPayoutRecord = {
  matchScope: string
  roomId: string
  stakeAmount: number
  rulesVersion: string | null
  holdReason: HeldPayoutReason
  financialTermsJson: string
  winnerTeam: Team
  participants: HeldPayoutParticipant[]
  winners: Array<{ seat: (typeof SERVER_SEAT_ORDER)[number] | null; profileId: ProfileId }>
  stakeDebits: HeldPayoutStakeDebit[]
  context: Record<string, unknown>
}

/** journaled — дали записът е във файловия журнал (write-ahead) към момента на връщане. */
export type HeldPayoutNotice =
  | { matchScope: string; recorded: true; journaled: boolean }
  | { matchScope: string; recorded: false; record: HeldPayoutRecord; error: string; journaled: boolean }

export type HeldPayoutRow = Omit<HeldPayoutRecord, 'context'> & {
  context: Record<string, unknown>
  status: HeldPayoutStatus
  holdCount: number
  heldAt: string
  lastHeldAt: string
  resolvedAt: string | null
  resolvedBy: string | null
  resolutionNote: string | null
  resolutionPrizePerWinner: number | null
  resolutionEvidence: string | null
}

export type SettleHeldPayoutInput =
  | { matchScope: string; action: 'payout'; prizePerWinner: number; resolvedBy: string; note: string; evidence: string }
  | { matchScope: string; action: 'refund'; resolvedBy: string; note: string; evidence?: string }
  | { matchScope: string; action: 'close'; resolvedBy: string; note: string; evidence?: string }

export type SettleHeldPayoutErrorCode =
  | 'invalid-input'
  | 'not-found'
  | 'not-pending'
  | 'no-recipients'
  | 'prize-exceeds-pot'
  | 'already-paid'
  | 'already-refunded'
  | 'debit-mismatch'
  | 'db-error'

export type SettleHeldPayoutResult =
  | { ok: true; status: HeldPayoutStatus; movements: Array<{ profileId: ProfileId; amount: number; entryType: 'winner_payout' | 'stake_refund'; scope: string }> }
  | { ok: false; code: SettleHeldPayoutErrorCode; message: string }

/** Белот: 4 платени входа — горна граница на общата ръчна награда. */
const BELOT_PAID_ENTRIES = 4

export type QueueStakeItem = {
  queueScope: string
  profileId: ProfileId | null
  amount: number
  debitedAt: string
}

export type QueueStakeAmbiguousReason =
  /** Удържан преди проследяването на връзките — не може да се докаже, че не е използван в мач. */
  | 'pre-tracking-debit'
  /** Няма информация кога е започнало проследяването (миграцията липсва в server_migrations). */
  | 'no-tracking-epoch'
  /** Има връзка към маса, която я няма, а няма и запис за завършен мач. */
  | 'bound-room-missing-without-completion'
  /** Профилът е изтрит (profile_id = NULL) — няма къде да се върне. */
  | 'deleted-profile'

/** Точни броячи на класификацията (винаги пълни, независимо от стратегията). */
export type QueueStakeReconciliationCounts = {
  refunded: number
  inActiveRoom: number
  consumed: number
  refundFailed: number
  /** Сума на четирите причини по-долу. */
  ambiguous: number
  preTracking: number
  noEpoch: number
  boundRoomMissing: number
  deletedProfile: number
}

export type QueueStakeReconcileStrategy = 'auto' | 'full-scan'

export type QueueStakeReconciliationTimings = {
  /** Реално използваната стратегия: бърз път (след epoch) или пълен скан на всички исторически входове. */
  strategy: 'fast-path' | 'full-scan'
  /** Заявките за четене (без refund-ите). */
  queryMs: number
  /** Refund-ите (refundParticipantScopedStake). */
  refundMs: number
  totalMs: number
  /** Редове, класифицирани поотделно (бърз път: след epoch + изключенията; пълен скан: всички). */
  detailedRows: number
  /** Лимитът на временния кеш (KiB) или null, ако не е променян. */
  cacheKiB: number | null
  /** Причина за връщане към пълния скан (само при бърз път, който е отказал). */
  fallbackReason: string | null
}

export type QueueStakeReconciliationReport = {
  trackingEpoch: string | null
  refunded: QueueStakeItem[]
  inActiveRoom: QueueStakeItem[]
  consumedByCompletedMatch: QueueStakeItem[]
  /**
   * Случаите, изискващи преглед, са ВИНАГИ пълни с детайли. Исторически
   * 'pre-tracking-debit' записи (стотици хиляди в production) са само в
   * counts.preTracking — при стратегия 'full-scan' са и тук.
   */
  ambiguous: Array<QueueStakeItem & { reason: QueueStakeAmbiguousReason }>
  refundFailed: Array<QueueStakeItem & { message: string; kind: 'transient' | 'permanent' }>
  counts: QueueStakeReconciliationCounts
  timings: QueueStakeReconciliationTimings
}

type WalletRow = {
  yellow_coins_balance: number
}

let getPrizeForStake: (stakeAmount: number) => number | null = () => null

export function setMatchPrizeResolver(resolver: (stakeAmount: number) => number | null): void {
  getPrizeForStake = resolver
}

function getPrizeAmount(stakeAmount: number): number {
  return getPrizeForStake(stakeAmount) ?? stakeAmount
}

export type RoomPayoutPrizeResolution =
  | { ok: true; prize: number; source: 'financial-terms' | 'legacy-current-prize' }
  | { ok: false; reason: 'invalid' | 'stake-mismatch' }

/**
 * Етап 3Б: наградата за изплащане.
 *   - валидни room.config.financialTerms → записаната награда (винаги);
 *   - полето ЛИПСВА (историческа маса) → досегашният път (текущото prize_amount);
 *   - полето е налично, но повредено/несъответстващо → ok:false. Текущото
 *     prize_amount НЕ се ползва като резерва; payoutMatchWinners задържа
 *     изплащането без запис в базата.
 */
export function resolveRoomPayoutPrizeAmount(room: ServerRoom, stakeAmount: number): RoomPayoutPrizeResolution {
  const pinned = resolvePinnedBelotPrize(room.config)
  if (pinned.prize !== null) return { ok: true, prize: pinned.prize, source: 'financial-terms' }
  if (pinned.reason === 'missing') return { ok: true, prize: getPrizeAmount(stakeAmount), source: 'legacy-current-prize' }
  return { ok: false, reason: pinned.reason }
}

type MatchEconomyEntryType = 'stake_debit' | 'stake_refund' | 'winner_payout'

// Единствен source of truth за room-scoped ledger scope string — ВСИЧКИ
// room-scoped debit/payout пътища (collectRoomStakes/collectBotStakes/
// payoutMatchWinners) ТРЯБВА да минават през тази функция, не да inline-ват
// шаблона. Критично за technical-abort refund-а (виж
// refundUnsettledRoomScopedStakes по-долу): scope-ът вгражда
// room.game.stateVersion ВЪВ МОМЕНТА НА ДЕБИТА (ниска стойност, при room
// start), не текущата stateVersion на stuck room-а (която може да е 75+
// tick-а по-късно) — затова refund-ът НЕ reconstruct-ва scope от текущия
// room обект, а чете го директно от вече записаните ledger редове чрез LIKE
// pattern (виж долу). Тази функция остава единствен authoritative формат.
export function getRoomStakeLedgerScope(room: ServerRoom): string {
  return `${room.id}:v${room.game.stateVersion}`
}

function getTeamBySeat(seat: (typeof SERVER_SEAT_ORDER)[number]): Team {
  return SERVER_TEAM_A_SEATS.includes(seat) ? 'A' : 'B'
}

function isTemporaryBotProfileId(profileId: ProfileId): boolean {
  return profileId.startsWith('temp-bot-')
}

function getMatchWinnerTeam(room: ServerRoom): Team | null {
  const authoritativeState = room.game.authoritativeState

  if (
    authoritativeState === null ||
    !('phase' in authoritativeState) ||
    authoritativeState.phase !== 'match-ended' ||
    authoritativeState.matchEnded === null
  ) {
    return null
  }

  return authoritativeState.matchEnded.winnerTeam
}

function getHumanProfileIds(room: ServerRoom): ProfileId[] {
  const profileIds: ProfileId[] = []

  for (const seat of SERVER_SEAT_ORDER) {
    const participant = room.seats[seat].participant
    const profileId =
      participant?.identity.profileId ?? participant?.publicProfile?.profileId ?? null

    if (participant?.kind === 'human' && profileId !== null) {
      profileIds.push(profileId)
    }
  }

  return profileIds
}

function getBotProfileIds(room: ServerRoom): ProfileId[] {
  const profileIds: ProfileId[] = []

  for (const seat of SERVER_SEAT_ORDER) {
    const participant = room.seats[seat].participant
    const profileId = participant?.kind === 'bot' ? (participant.botProfileId ?? null) : null

    if (profileId !== null && !isTemporaryBotProfileId(profileId)) {
      profileIds.push(profileId)
    }
  }

  return profileIds
}

type WinningSeatEntry = { seat: (typeof SERVER_SEAT_ORDER)[number]; profileId: ProfileId }

function getWinningSeatEntries(room: ServerRoom, winnerTeam: Team): WinningSeatEntry[] {
  const entries: WinningSeatEntry[] = []

  for (const seat of SERVER_SEAT_ORDER) {
    if (getTeamBySeat(seat) !== winnerTeam) {
      continue
    }

    const participant = room.seats[seat].participant

    if (participant?.kind === 'human') {
      const profileId =
        participant.identity.profileId ?? participant.publicProfile?.profileId ?? null
      if (profileId !== null) entries.push({ seat, profileId })
    } else if (participant?.kind === 'bot') {
      const profileId = participant.botProfileId ?? null
      if (profileId !== null && !isTemporaryBotProfileId(profileId)) entries.push({ seat, profileId })
    }
  }

  return entries
}

/**
 * Невърнатите queue:<id> дебити (range по индекса на room_id вместо LIKE).
 * completed_room = има ли запис за завършен мач на свързаната маса за същия
 * профил.
 *
 * Производителност (production 13.12.2026: 86 367 реда, десетки хиляди без
 * връзка): has_completion е в SELECT списъка и се смята за ВСЕКИ ред.
 *  - CASE: за ред без връзка (binding.room_id IS NULL) условието
 *    `completion.room_id = NULL` никога не е истина → резултатът е винаги 0,
 *    затова подзаявката се пропуска (същият резултат, без работа).
 *  - INDEXED BY …_room: без статистики (без ANALYZE) SQLite избираше
 *    idx_belot_match_completion_ledger_profile_id (profile_id=?) и за всеки
 *    ред обхождаше ЦЯЛАТА история на профила (квадратично). Редовете на
 *    една маса са единици. Индексът е от миграция 20261016_001; ако липсва,
 *    prepare() хвърля „no such index“ (виж проверката в
 *    scripts/checkQueueStakeReconcileQueryPlan.ts).
 * Резултатите са идентични с предишната заявка (сверено в същия скрипт).
 */
export const QUEUE_STAKE_RECONCILE_SELECT_SQL = `
      SELECT
        debit.room_id AS queue_scope,
        debit.profile_id AS profile_id,
        debit.amount AS amount,
        debit.created_at AS created_at,
        binding.room_id AS bound_room_id,
        CASE
          WHEN binding.room_id IS NULL THEN 0
          ELSE EXISTS (
            SELECT 1 FROM belot_match_completion_ledger AS completion
              INDEXED BY idx_belot_match_completion_ledger_room
            WHERE completion.room_id = binding.room_id
              AND completion.profile_id = debit.profile_id
          )
        END AS has_completion
      FROM match_economy_ledger AS debit
      LEFT JOIN matchmaking_stake_bindings AS binding
        ON binding.queue_scope = debit.room_id
       AND binding.profile_id = debit.profile_id
      WHERE debit.room_id >= 'queue:' AND debit.room_id < 'queue;'
        AND debit.entry_type = 'stake_debit'
        AND NOT EXISTS (
          SELECT 1 FROM match_economy_ledger AS settled
          WHERE settled.room_id = debit.room_id
            AND settled.profile_id IS debit.profile_id
            AND settled.entry_type IN ('stake_refund', 'winner_payout')
        )
      ORDER BY debit.created_at ASC, debit.room_id ASC;
    `

/**
 * Бърз път (след epoch): СЪЩАТА заявка + `debit.created_at > ?` + ledger_rowid.
 * Филтърът е върху колоните на idx_match_economy_ledger_room_id
 * (room_id, created_at) → SQLite отхвърля старите редове от индекса, без
 * да чете реда от таблицата. Редовете на пост-epoch подмножеството са
 * идентични с тези на QUEUE_STAKE_RECONCILE_SELECT_SQL (доказва се в
 * scripts/checkQueueStakeReconcileEquivalence.ts).
 */
export const QUEUE_STAKE_RECONCILE_POST_EPOCH_SQL = `
      SELECT
        debit.rowid AS ledger_rowid,
        debit.room_id AS queue_scope,
        debit.profile_id AS profile_id,
        debit.amount AS amount,
        debit.created_at AS created_at,
        binding.room_id AS bound_room_id,
        CASE
          WHEN binding.room_id IS NULL THEN 0
          ELSE EXISTS (
            SELECT 1 FROM belot_match_completion_ledger AS completion
              INDEXED BY idx_belot_match_completion_ledger_room
            WHERE completion.room_id = binding.room_id
              AND completion.profile_id = debit.profile_id
          )
        END AS has_completion
      FROM match_economy_ledger AS debit
      LEFT JOIN matchmaking_stake_bindings AS binding
        ON binding.queue_scope = debit.room_id
       AND binding.profile_id = debit.profile_id
      WHERE debit.room_id >= 'queue:' AND debit.room_id < 'queue;'
        AND debit.entry_type = 'stake_debit'
        AND debit.created_at > ?
        AND NOT EXISTS (
          SELECT 1 FROM match_economy_ledger AS settled
          WHERE settled.room_id = debit.room_id
            AND settled.profile_id IS debit.profile_id
            AND settled.entry_type IN ('stake_refund', 'winner_payout')
        )
      ORDER BY debit.created_at ASC, debit.room_id ASC, debit.rowid ASC;
    `

/** Същите колони за ЕДИН ред по rowid (редове от pre-epoch изключенията; rowid идва от заявките по-долу). */
export const QUEUE_STAKE_RECONCILE_DETAIL_BY_ROWID_SQL = `
      SELECT
        debit.rowid AS ledger_rowid,
        debit.room_id AS queue_scope,
        debit.profile_id AS profile_id,
        debit.amount AS amount,
        debit.created_at AS created_at,
        binding.room_id AS bound_room_id,
        CASE
          WHEN binding.room_id IS NULL THEN 0
          ELSE EXISTS (
            SELECT 1 FROM belot_match_completion_ledger AS completion
              INDEXED BY idx_belot_match_completion_ledger_room
            WHERE completion.room_id = binding.room_id
              AND completion.profile_id = debit.profile_id
          )
        END AS has_completion
      FROM match_economy_ledger AS debit
      LEFT JOIN matchmaking_stake_bindings AS binding
        ON binding.queue_scope = debit.room_id
       AND binding.profile_id = debit.profile_id
      WHERE debit.rowid = ?;
    `

const QUEUE_STAKE_UNSETTLED_PREDICATE = `
        debit.room_id >= 'queue:' AND debit.room_id < 'queue;'
        AND debit.entry_type = 'stake_debit'
        AND NOT EXISTS (
          SELECT 1 FROM match_economy_ledger AS settled
          WHERE settled.room_id = debit.room_id
            AND settled.profile_id IS debit.profile_id
            AND settled.entry_type IN ('stake_refund', 'winner_payout')
        )`

/** rowid на невърнатите дебити с изтрит профил (само индекс; детайлите — по rowid). */
export const QUEUE_STAKE_NULL_PROFILE_ROWIDS_SQL = `
      SELECT debit.rowid AS ledger_rowid FROM match_economy_ledger AS debit
      WHERE debit.profile_id IS NULL AND ${QUEUE_STAKE_UNSETTLED_PREDICATE};
    `

/**
 * Невърнатите дебити С връзка (rowid + маса). CROSS JOIN фиксира реда: води се
 * от връзките (колкото са), а за всяка се търси дебитът по ключ в покриващия
 * индекс — вместо да се обхождат всички queue записи.
 */
export const QUEUE_STAKE_BOUND_ROWIDS_SQL = `
      SELECT debit.rowid AS ledger_rowid, binding.room_id AS bound_room_id
      FROM matchmaking_stake_bindings AS binding
      CROSS JOIN match_economy_ledger AS debit
        ON debit.room_id = binding.queue_scope AND debit.profile_id = binding.profile_id
      WHERE ${QUEUE_STAKE_UNSETTLED_PREDICATE};
    `

/**
 * Два брояча (само индекс) за броя на невърнатите дебити БЕЗ връзка на
 * съществуващ профил: non_null_debits − settled_debits − (брой невърнати С
 * връзка) = невърнати без връзка. UNIQUE(room_id, profile_id, entry_type)
 * гарантира най-много един дебит на ключ (профилът не е NULL); DISTINCT
 * по ключа не брои двойно дебит с refund И payout.
 */
export const QUEUE_STAKE_UNBOUND_INPUT_COUNTS_SQL = `
      SELECT
        (SELECT COUNT(*) FROM match_economy_ledger AS debit
          WHERE debit.profile_id IS NOT NULL
            AND debit.room_id >= 'queue:' AND debit.room_id < 'queue;'
            AND debit.entry_type = 'stake_debit') AS non_null_debits,
        (SELECT COUNT(*) FROM (
            SELECT DISTINCT settled.room_id, settled.profile_id FROM match_economy_ledger AS settled
            WHERE settled.profile_id IS NOT NULL
              AND settled.room_id >= 'queue:' AND settled.room_id < 'queue;'
              AND settled.entry_type IN ('stake_refund', 'winner_payout')
          ) AS settled_key
          WHERE EXISTS (
            SELECT 1 FROM match_economy_ledger AS debit
            WHERE debit.room_id = settled_key.room_id AND debit.profile_id = settled_key.profile_id
              AND debit.entry_type = 'stake_debit'
          )) AS settled_debits;
    `

/** rowid на невърнатия дебит на конкретен ключ (за активните маси). */
export const QUEUE_STAKE_BY_KEY_ROWID_SQL = `
      SELECT debit.rowid AS ledger_rowid FROM match_economy_ledger AS debit
      WHERE debit.room_id = ? AND debit.profile_id = ? AND ${QUEUE_STAKE_UNSETTLED_PREDICATE};
    `

export async function createMatchEconomyStore(
  databaseFilePath: string,
  options: {
    getPrize?: (stakeAmount: number) => number | null
    /** Етап 3Б.2: резервен файлов журнал (write-ahead) за задържаните изплащания. */
    heldPayoutJournal?: HeldPayoutJournal | null
    /** Етап 9Д.4В: fail-stop при незатворена транзакция (тестовете подават свой). */
    failStop?: FailStop
  } = {},
): Promise<MatchEconomyStore> {
  const failStop: FailStop = options.failStop ?? failStopProcess
  if (options.getPrize) {
    setMatchPrizeResolver(options.getPrize)
  }
  const heldPayoutJournal: HeldPayoutJournal | null = options.heldPayoutJournal ?? null
  const sqliteModule = await import('node:sqlite')
  const database: SqliteDatabase = new sqliteModule.DatabaseSync(databaseFilePath, {
    open: true,
    enableForeignKeyConstraints: true,
  })

  database.exec('PRAGMA foreign_keys = ON;')
  database.exec('PRAGMA journal_mode = WAL;')

  const ensureWalletStatement = database.prepare(`
    INSERT INTO profile_wallets (
      profile_id,
      yellow_coins_balance
    ) VALUES (
      ?,
      0
    )
    ON CONFLICT(profile_id) DO NOTHING;
  `)

  const selectWalletStatement = database.prepare(`
    SELECT yellow_coins_balance
    FROM profile_wallets
    WHERE profile_id = ?
    LIMIT 1;
  `)

  const debitWalletStatement = database.prepare(`
    UPDATE profile_wallets
    SET
      yellow_coins_balance = yellow_coins_balance - ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ?
      AND yellow_coins_balance >= ?;
  `)

  const creditWalletStatement = database.prepare(`
    UPDATE profile_wallets
    SET
      yellow_coins_balance = yellow_coins_balance + ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE profile_id = ?;
  `)

  const insertLedgerStatement = database.prepare(`
    INSERT INTO match_economy_ledger (
      ledger_id,
      room_id,
      profile_id,
      entry_type,
      amount,
      balance_after
    ) VALUES (
      ?,
      ?,
      ?,
      ?,
      ?,
      ?
    )
    ON CONFLICT(room_id, profile_id, entry_type) DO NOTHING;
  `)

  const selectLedgerStatement = database.prepare(`
    SELECT ledger_id
    FROM match_economy_ledger
    WHERE room_id = ?
      AND profile_id = ?
      AND entry_type = ?
    LIMIT 1;
  `)

  const selectLedgerAmountStatement = database.prepare(`
    SELECT amount
    FROM match_economy_ledger
    WHERE room_id = ?
      AND profile_id = ?
      AND entry_type = ?
    LIMIT 1;
  `)

  function getWalletBalance(profileId: ProfileId): number {
    const row = selectWalletStatement.get(profileId) as WalletRow | undefined
    return row?.yellow_coins_balance ?? 0
  }

  function hasLedgerEntry(
    roomId: string,
    profileId: ProfileId,
    entryType: MatchEconomyEntryType,
  ): boolean {
    return Boolean(selectLedgerStatement.get(roomId, profileId, entryType))
  }

  function getLedgerAmount(
    roomId: string,
    profileId: ProfileId,
    entryType: MatchEconomyEntryType,
  ): number | null {
    const row = selectLedgerAmountStatement.get(roomId, profileId, entryType) as
      | { amount: number }
      | undefined
    return row?.amount ?? null
  }

  function hasEnoughBalance(profileId: ProfileId, amount: number): boolean {
    if (!Number.isInteger(amount) || amount < 0) {
      return false
    }

    ensureWalletStatement.run(profileId)
    return getWalletBalance(profileId) >= amount
  }

  function collectQueueStake(
    queueEntryId: string,
    profileId: ProfileId,
    stakeAmount: number,
  ): { ok: true } | { ok: false; message: string } {
    if (!Number.isInteger(stakeAmount) || stakeAmount <= 0) {
      return {
        ok: false,
        message: 'Невалиден залог за игра.',
      }
    }

    const ledgerScopeId = `queue:${queueEntryId}`

    if (hasLedgerEntry(ledgerScopeId, profileId, 'stake_debit')) {
      return { ok: true }
    }

    try {
      database.exec('BEGIN;')
      ensureWalletStatement.run(profileId)

      const debitResult = debitWalletStatement.run(
        stakeAmount,
        profileId,
        stakeAmount,
      ) as { changes?: number }

      if ((debitResult.changes ?? 0) === 0) {
        rollbackEconomy('belot economy')
        return {
          ok: false,
          message: 'Нямаш достатъчно жълтици за този залог.',
        }
      }

      insertLedgerStatement.run(
        randomUUID(),
        ledgerScopeId,
        profileId,
        'stake_debit',
        stakeAmount,
        getWalletBalance(profileId),
      )

      database.exec('COMMIT;')
    } catch (error) {
      // Етап 9Д.4В: неясен COMMIT (транзакцията вече не е отворена) → трайното
      // състояние решава; повторно удържане няма (идемпотентно по scope).
      const unclearCommit = !database.isTransaction
      rollbackEconomy('belot economy')
      if (unclearCommit) {
        try { if (hasLedgerEntry(ledgerScopeId, profileId, 'stake_debit')) return { ok: true } } catch { /* неуспешна проверка → отказ */ }
      }

      return {
        ok: false,
        message:
          error instanceof Error ? error.message : 'Залогът не беше начислен.',
      }
    }

    return { ok: true }
  }

  function refundQueueStake(
    queueEntryId: string,
    profileId: ProfileId,
    stakeAmount: number,
  ): { ok: true } | { ok: false; message: string } {
    if (!Number.isInteger(stakeAmount) || stakeAmount <= 0) {
      return {
        ok: false,
        message: 'Невалиден залог за връщане.',
      }
    }

    const ledgerScopeId = `queue:${queueEntryId}`

    if (!hasLedgerEntry(ledgerScopeId, profileId, 'stake_debit')) {
      return { ok: true }
    }

    if (hasLedgerEntry(ledgerScopeId, profileId, 'stake_refund')) {
      return { ok: true }
    }

    try {
      database.exec('BEGIN;')
      ensureWalletStatement.run(profileId)
      creditWalletStatement.run(stakeAmount, profileId)
      insertLedgerStatement.run(
        randomUUID(),
        ledgerScopeId,
        profileId,
        'stake_refund',
        stakeAmount,
        getWalletBalance(profileId),
      )
      database.exec('COMMIT;')
    } catch (error) {
      // Етап 9Д.4В: неясен COMMIT → трайното състояние решава (без второ връщане).
      const unclearCommit = !database.isTransaction
      rollbackEconomy('belot economy')
      if (unclearCommit) {
        try { if (hasLedgerEntry(ledgerScopeId, profileId, 'stake_refund')) return { ok: true } } catch { /* неуспешна проверка → отказ */ }
      }

      return {
        ok: false,
        message:
          error instanceof Error ? error.message : 'Залогът не беше върнат.',
      }
    }

    return { ok: true }
  }

  function collectRoomStakes(
    room: ServerRoom,
    stakeAmount: number,
  ): { ok: true } | { ok: false; message: string } {
    if (!Number.isInteger(stakeAmount) || stakeAmount <= 0) {
      return {
        ok: false,
        message: 'Невалиден залог за игра.',
      }
    }

    const scope = getRoomStakeLedgerScope(room)
    const profileIds = getHumanProfileIds(room)

    try {
      database.exec('BEGIN;')

      for (const profileId of profileIds) {
        ensureWalletStatement.run(profileId)

        if (hasLedgerEntry(scope, profileId, 'stake_debit')) {
          continue
        }

        const debitResult = debitWalletStatement.run(
          stakeAmount,
          profileId,
          stakeAmount,
        ) as { changes?: number }

        if ((debitResult.changes ?? 0) === 0) {
          rollbackEconomy('belot economy')
          return {
            ok: false,
            message: 'Някой от играчите няма достатъчно жълтици за залога.',
          }
        }

        insertLedgerStatement.run(
          randomUUID(),
          scope,
          profileId,
          'stake_debit',
          stakeAmount,
          getWalletBalance(profileId),
        )
      }

      database.exec('COMMIT;')
    } catch (error) {
      rollbackEconomy('belot economy')

      return {
        ok: false,
        message:
          error instanceof Error ? error.message : 'Залозите не бяха начислени.',
      }
    }

    return { ok: true }
  }

  // Етап 9Д.4В: атомарен финансов старт (частна маса, реванш) — удържането на
  // залозите (хора + ботове) и началният snapshot на мача в ЕДНА транзакция на
  // тази връзка. Неясен COMMIT → проверка на трайното състояние (snapshot +
  // stake_debit редовете); повторен опит не удържа втори път (идемпотентно по
  // (scope, профил)).
  const upsertRoomSnapshotOnEconomyStatement = database.prepare(ROOM_SNAPSHOT_UPSERT_SQL)
  const selectRoomSnapshotRowStatement = database.prepare(`
    SELECT state_version, snapshot_json, room_status
    FROM active_room_snapshots
    WHERE room_id = ?;
  `)

  function verifyRoomMatchStart(room: ServerRoom, snapshotJson: string): 'written' | 'absent' | 'unknown' {
    try {
      const scope = getRoomStakeLedgerScope(room)
      const humans = getHumanProfileIds(room)
      const row = selectRoomSnapshotRowStatement.get(room.id) as { state_version: number; snapshot_json: string; room_status: string } | undefined
      const debits = humans.filter((profileId) => hasLedgerEntry(scope, profileId, 'stake_debit')).length
      if (row !== undefined && Number(row.state_version) === room.game.stateVersion && row.snapshot_json === snapshotJson && debits === humans.length) return 'written'
      const snapshotAbsent = row === undefined || (row.room_status !== 'finished' && Number(row.state_version) < room.game.stateVersion)
      if (snapshotAbsent && debits === 0) return 'absent'
      return 'unknown'
    } catch {
      return 'unknown'
    }
  }

  function startRoomMatchAtomically(
    room: ServerRoom,
    stakeAmount: number,
    options: { collectBots: boolean },
  ): RoomMatchStartResult {
    if (!Number.isInteger(stakeAmount) || stakeAmount <= 0) {
      return { status: 'rejected', reason: 'invalid_stake', message: 'Невалиден залог за игра.' }
    }
    const scope = getRoomStakeLedgerScope(room)
    const humans = getHumanProfileIds(room)
    const bots = options.collectBots ? getBotProfileIds(room) : []
    const snapshotJson = JSON.stringify(room)
    let botStakesSkipped = false
    try {
      database.exec('BEGIN IMMEDIATE;')
      for (const profileId of humans) {
        ensureWalletStatement.run(profileId)
        if (hasLedgerEntry(scope, profileId, 'stake_debit')) continue
        const debitResult = debitWalletStatement.run(stakeAmount, profileId, stakeAmount) as { changes?: number }
        if ((debitResult.changes ?? 0) === 0) {
          rollbackAfterFailure(database, 'belot match start', failStop)
          return { status: 'rejected', reason: 'insufficient_balance', message: 'Някой от играчите няма достатъчно жълтици за залога.' }
        }
        insertLedgerStatement.run(randomUUID(), scope, profileId, 'stake_debit', stakeAmount, getWalletBalance(profileId))
      }
      // Ботове — както досега (collectBotStakes): всички или никой; липсващ
      // баланс на бот не спира старта.
      if (bots.length > 0) {
        for (const profileId of bots) ensureWalletStatement.run(profileId)
        const allCanPay = bots.every((profileId) => hasLedgerEntry(scope, profileId, 'stake_debit') || getWalletBalance(profileId) >= stakeAmount)
        if (!allCanPay) {
          botStakesSkipped = true
        } else {
          for (const profileId of bots) {
            if (hasLedgerEntry(scope, profileId, 'stake_debit')) continue
            debitWalletStatement.run(stakeAmount, profileId, stakeAmount)
            insertLedgerStatement.run(randomUUID(), scope, profileId, 'stake_debit', stakeAmount, getWalletBalance(profileId))
          }
        }
      }
      const upsert = upsertRoomSnapshotOnEconomyStatement.run(...buildRoomSnapshotUpsertParams(room, snapshotJson)) as { changes?: number | bigint }
      if (Number(upsert.changes ?? 0) !== 1) {
        rollbackAfterFailure(database, 'belot match start', failStop)
        return { status: 'rejected', reason: 'snapshot_conflict', message: 'Началното състояние на мача не беше записано (съществуващ запис за масата).' }
      }
    } catch (error) {
      rollbackAfterFailure(database, 'belot match start', failStop)
      if (classifySqliteError(error)?.kind === 'corrupt') failStop(error instanceof Error ? error : new Error(String(error)))
      return { status: 'rejected', reason: 'storage', message: error instanceof Error ? error.message : 'Стартът не беше записан.' }
    }
    const commit = commitTransaction(database, 'belot match start', failStop)
    if (commit.status === 'committed') return { status: 'committed', botStakesSkipped, snapshotJson }
    if (commit.status === 'not_committed') {
      return { status: 'rejected', reason: 'storage', message: commit.error instanceof Error ? commit.error.message : 'Стартът не беше записан.' }
    }
    const verified = verifyRoomMatchStart(room, snapshotJson)
    if (verified === 'written') return { status: 'committed', botStakesSkipped, snapshotJson }
    if (verified === 'absent') return { status: 'rejected', reason: 'storage', message: 'Неясен COMMIT при старта — проверката показа, че не е записан.' }
    return { status: 'unknown', message: 'Неясен COMMIT при старта — трайното състояние не беше потвърдено.', snapshotJson }
  }

  // Етап 9Д.4В: транзакционна безопасност на останалите финансови записи —
  // неуспешен ROLLBACK не оставя отворена транзакция (fail-stop).
  function rollbackEconomy(context: string): void {
    rollbackAfterFailure(database, context, failStop)
  }

  function topUpDepletedBotWallets(room: ServerRoom): void {
    const botProfileIds = getBotProfileIds(room)
    if (botProfileIds.length === 0) return

    try {
      database.exec('BEGIN;')
      for (const profileId of botProfileIds) {
        ensureWalletStatement.run(profileId)
        const balance = getWalletBalance(profileId)
        if (balance < BOT_WALLET_REFILL_THRESHOLD) {
          creditWalletStatement.run(BOT_WALLET_REFILL_AMOUNT - balance, profileId)
        }
      }
      database.exec('COMMIT;')
    } catch (error) {
      rollbackEconomy('belot economy')
      console.error('[match-economy] bot wallet top-up failed:', error)
    }
  }

  function collectBotStakes(
    room: ServerRoom,
    stakeAmount: number,
  ): { ok: true } | { ok: false; message: string } {
    if (!Number.isInteger(stakeAmount) || stakeAmount <= 0) {
      return { ok: false, message: 'Невалиден залог за бот.' }
    }

    const scope = getRoomStakeLedgerScope(room)
    const botProfileIds = getBotProfileIds(room)

    if (botProfileIds.length === 0) {
      return { ok: true }
    }

    try {
      database.exec('BEGIN;')

      for (const profileId of botProfileIds) {
        ensureWalletStatement.run(profileId)

        if (hasLedgerEntry(scope, profileId, 'stake_debit')) {
          continue
        }

        const debitResult = debitWalletStatement.run(
          stakeAmount,
          profileId,
          stakeAmount,
        ) as { changes?: number }

        if ((debitResult.changes ?? 0) === 0) {
          rollbackEconomy('belot economy')
          return { ok: false, message: 'Бот няма достатъчно баланс за залога.' }
        }

        insertLedgerStatement.run(
          randomUUID(),
          scope,
          profileId,
          'stake_debit',
          stakeAmount,
          getWalletBalance(profileId),
        )
      }

      database.exec('COMMIT;')
    } catch (error) {
      rollbackEconomy('belot economy')
      return {
        ok: false,
        message: error instanceof Error ? error.message : 'Залозите за ботовете не бяха начислени.',
      }
    }

    return { ok: true }
  }

  // Етап 9Д.4В: задържане (без плащане) — файлов журнал (write-ahead) →
  // регистър → изтриване на файла само след потвърден запис. Общо за
  // невалидни финансови условия и противоречив ledger.
  function holdMatchPayout(
    room: ServerRoom,
    stakeAmount: number,
    winnerTeam: Team,
    winningSeatEntries: WinningSeatEntry[],
    holdReason: HeldPayoutReason,
    extraContext: Record<string, unknown>,
  ): HeldPayoutNotice {
    const matchScope = getRoomStakeLedgerScope(room)
    let record: HeldPayoutRecord
    try {
      record = buildHeldPayoutRecord(room, stakeAmount, winnerTeam, winningSeatEntries, holdReason)
    } catch (error) {
      const minimal = buildMinimalHeldPayoutRecord(room, stakeAmount, winnerTeam, winningSeatEntries, holdReason)
      record = { ...minimal, context: { ...minimal.context, stakeDebitsReadError: error instanceof Error ? error.message : String(error) } }
    }
    record = { ...record, context: { ...record.context, ...extraContext } }
    const journaled = heldPayoutJournal !== null
      ? heldPayoutJournal.write(record)
      : { ok: false as const, message: 'файловият журнал не е конфигуриран' }
    const recorded = recordHeldPayout(record)
    if (recorded.ok) {
      if (journaled.ok) {
        const removed = heldPayoutJournal!.remove(matchScope)
        if (!removed.ok) {
          console.error(`[match-economy] held payout journal file kept (will be re-applied idempotently on boot) scope=${matchScope}: ${removed.message}`)
        }
      }
      return { matchScope, recorded: true, journaled: journaled.ok }
    }
    if (!journaled.ok) {
      console.error(
        `[match-economy] HELD PAYOUT UNPROTECTED scope=${matchScope} — registry: ${recorded.message}; journal: ${journaled.message};`
          + ` record=${JSON.stringify(record)}`,
      )
    }
    return { matchScope, recorded: false, record, error: recorded.message, journaled: journaled.ok }
  }

  const selectScopeWinnerPayoutsStatement = database.prepare(`
    SELECT profile_id, amount
    FROM match_economy_ledger
    WHERE room_id = ?
      AND entry_type = 'winner_payout';
  `)

  /**
   * Етап 9Д.4В: защита на ниво мач и печеливш отбор — съществуващите
   * winner_payout редове за мача спрямо очакваните победители и суми.
   */
  function classifyExistingWinnerPayouts(
    scope: string,
    expected: WinningSeatEntry[],
    prizeAmount: number,
  ):
    | { kind: 'none' }
    | { kind: 'complete'; amounts: Map<ProfileId, number> }
    | { kind: 'conflict'; reason: 'different_winner' | 'amount_mismatch' | 'partial'; existing: Array<{ profileId: ProfileId; amount: number }> } {
    const rows = selectScopeWinnerPayoutsStatement.all(scope) as Array<{ profile_id: ProfileId; amount: number }>
    if (rows.length === 0) return { kind: 'none' }
    const existing = rows.map((row) => ({ profileId: row.profile_id, amount: Number(row.amount) }))
    const expectedIds = new Set(expected.map((entry) => entry.profileId))
    if (existing.some((row) => !expectedIds.has(row.profileId))) return { kind: 'conflict', reason: 'different_winner', existing }
    if (existing.some((row) => row.amount !== prizeAmount)) return { kind: 'conflict', reason: 'amount_mismatch', existing }
    if (existing.length !== expectedIds.size) return { kind: 'conflict', reason: 'partial', existing }
    return { kind: 'complete', amounts: new Map(existing.map((row) => [row.profileId, row.amount])) }
  }

  function payoutMatchWinners(
    room: ServerRoom,
  ):
    | { ok: true; awardedPerSeat: Partial<Record<(typeof SERVER_SEAT_ORDER)[number], number>> }
    | { ok: false; message: string; held?: HeldPayoutNotice; settled?: boolean } {
    const stakeAmount = room.config.stakeAmount ?? null
    const winnerTeam = getMatchWinnerTeam(room)

    if (winnerTeam === null || stakeAmount === null) {
      return { ok: true, awardedPerSeat: {} }
    }

    if (!Number.isInteger(stakeAmount) || stakeAmount <= 0) {
      return {
        ok: false,
        message: 'Невалиден залог за изплащане.',
      }
    }

    const prizeResolution = resolveRoomPayoutPrizeAmount(room, stakeAmount)
    const winningSeatEntries = getWinningSeatEntries(room, winnerTeam)

    if (!prizeResolution.ok) {
      // Задържане: портфейли и ledger не се пипат — няма произволна сума и
      // няма маркиране като платено. Случаят се записва в
      // belot_held_payouts (Етап 3Б.2) за ръчно уреждане.
      const matchScope = getRoomStakeLedgerScope(room)
      console.error(
        `[match-economy] PAYOUT HELD room=${room.id} scope=${matchScope} reason=${prizeResolution.reason}`
          + ` stake=${stakeAmount} winners=${winningSeatEntries.map((entry) => entry.profileId).join(',')}`
          + ` financialTerms=${JSON.stringify(room.config.financialTerms ?? null)}`,
      )
      const held = holdMatchPayout(room, stakeAmount, winnerTeam, winningSeatEntries, prizeResolution.reason, {})
      return {
        ok: false,
        message: `Изплащането е задържано: невалидни финансови условия на масата (${prizeResolution.reason}).`,
        held,
        settled: held.recorded,
      }
    }

    // Етап 3Б.2: мач, вече регистриран като задържан, се урежда САМО ръчно
    // (settleHeldPayout) — никога автоматично, дори ако условията изглеждат
    // валидни при по-късно извикване.
    try {
      const heldRow = selectHeldPayoutStatusStatement().get(getRoomStakeLedgerScope(room)) as { status: string } | undefined
      if (heldRow !== undefined) {
        return { ok: false, message: `Мачът е в регистъра на задържаните изплащания (status=${heldRow.status}) — урежда се ръчно.`, settled: true }
      }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'Регистърът на задържаните изплащания не беше прочетен.' }
    }

    const prizeAmount = prizeResolution.prize
    const scope = getRoomStakeLedgerScope(room)

    function awardedFrom(amounts: Map<ProfileId, number>): Partial<Record<(typeof SERVER_SEAT_ORDER)[number], number>> {
      const awarded: Partial<Record<(typeof SERVER_SEAT_ORDER)[number], number>> = {}
      for (const { seat, profileId } of winningSeatEntries) {
        const amount = amounts.get(profileId)
        if (amount !== undefined) awarded[seat] = amount
      }
      return awarded
    }

    // Етап 9Д.4В: противоречив ledger → съществуващият held механизъм (без
    // плащане; историческите плащания не се пипат).
    function holdForConflict(conflict: { reason: string; existing: Array<{ profileId: ProfileId; amount: number }> }) {
      console.error(`[match-economy] PAYOUT CONFLICT room=${room.id} scope=${scope} reason=${conflict.reason} existing=${JSON.stringify(conflict.existing)} — held for review, nothing paid`)
      const held = holdMatchPayout(room, stakeAmount!, winnerTeam!, winningSeatEntries, 'payout-missing', { payoutConflict: conflict.reason, existingWinnerPayouts: conflict.existing, expectedPrizePerWinner: prizeAmount })
      return { ok: false as const, message: `Противоречиви изплащания за мача (${conflict.reason}) — задържано за проверка.`, held, settled: held.recorded }
    }

    // Етап 9Д.4В: BEGIN IMMEDIATE; проверка по мач и отбор вътре в
    // транзакцията; COMMIT през sqliteTransactionGuard; неясен COMMIT → проверка.
    try {
      database.exec('BEGIN IMMEDIATE;')
      const existing = classifyExistingWinnerPayouts(scope, winningSeatEntries, prizeAmount)
      if (existing.kind !== 'none') {
        rollbackAfterFailure(database, 'belot payout (read-only)', failStop)
        if (existing.kind === 'complete') return { ok: true, awardedPerSeat: awardedFrom(existing.amounts) }
        return holdForConflict(existing)
      }
      for (const { profileId } of winningSeatEntries) {
        ensureWalletStatement.run(profileId)
        creditWalletStatement.run(prizeAmount, profileId)
        insertLedgerStatement.run(
          randomUUID(),
          scope,
          profileId,
          'winner_payout',
          prizeAmount,
          getWalletBalance(profileId),
        )
      }
    } catch (error) {
      rollbackAfterFailure(database, 'belot payout', failStop)
      if (classifySqliteError(error)?.kind === 'corrupt') failStop(error instanceof Error ? error : new Error(String(error)))
      return { ok: false, message: error instanceof Error ? error.message : 'Наградите не бяха изплатени.' }
    }

    const commit = commitTransaction(database, 'belot payout', failStop)
    if (commit.status === 'committed') {
      return { ok: true, awardedPerSeat: awardedFrom(new Map(winningSeatEntries.map((entry) => [entry.profileId, prizeAmount]))) }
    }
    if (commit.status === 'not_committed') {
      return { ok: false, message: commit.error instanceof Error ? commit.error.message : 'Наградите не бяха изплатени.' }
    }
    // Неясен COMMIT: действителното трайно състояние решава — без ново плащане.
    try {
      const verified = classifyExistingWinnerPayouts(scope, winningSeatEntries, prizeAmount)
      if (verified.kind === 'complete') return { ok: true, awardedPerSeat: awardedFrom(verified.amounts) }
      if (verified.kind === 'none') return { ok: false, message: 'Неясен COMMIT при изплащането — проверката показа, че не е записано.' }
      return holdForConflict(verified)
    } catch (error) {
      return { ok: false, message: `Неясен COMMIT при изплащането — проверката не успя: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  // §1/§2 technical-abort refund (root-cause audit, economy-safety
  // follow-up) — всички stake_debit редове, чиито room_id scope съвпада с
  // `${roomId}:v%` (room-scoped — private-room humans + bots от ВСЕКИ room
  // тип), БЕЗ matching stake_refund/winner_payout за СЪЩОТО (scope,
  // profile_id). LIKE pattern-ът escape-ва roomId (UUID-и нямат % / _, но
  // defensive — established конвенция, виж tournamentEconomyStore.ts).
  const selectUnrefundedRoomScopedDebitsStatement = database.prepare(`
    SELECT room_id, profile_id, amount
    FROM match_economy_ledger AS debit
    WHERE debit.room_id LIKE ? ESCAPE '\\'
      AND debit.entry_type = 'stake_debit'
      AND NOT EXISTS (
        SELECT 1 FROM match_economy_ledger AS refund
        WHERE refund.room_id = debit.room_id
          AND refund.profile_id = debit.profile_id
          AND refund.entry_type = 'stake_refund'
      )
      AND NOT EXISTS (
        SELECT 1 FROM match_economy_ledger AS payout
        WHERE payout.room_id = debit.room_id
          AND payout.profile_id = debit.profile_id
          AND payout.entry_type = 'winner_payout'
      );
  `)

  function refundUnsettledRoomScopedStakes(
    roomId: string,
  ):
    | { ok: true; refunds: Array<{ profileId: ProfileId; amount: number; scope: string }> }
    | { ok: false; message: string; kind: 'transient' | 'permanent' } {
    const likePattern = `${escapeSqlLikePattern(roomId)}:v%`
    const rows = selectUnrefundedRoomScopedDebitsStatement.all(likePattern) as Array<{
      room_id: string
      profile_id: ProfileId
      amount: number
    }>

    if (rows.length === 0) {
      return { ok: true, refunds: [] }
    }

    const refunds: Array<{ profileId: ProfileId; amount: number; scope: string }> = []

    try {
      database.exec('BEGIN;')

      for (const row of rows) {
        ensureWalletStatement.run(row.profile_id)
        creditWalletStatement.run(row.amount, row.profile_id)
        insertLedgerStatement.run(
          randomUUID(),
          row.room_id,
          row.profile_id,
          'stake_refund',
          row.amount,
          getWalletBalance(row.profile_id),
        )
        refunds.push({ profileId: row.profile_id, amount: row.amount, scope: row.room_id })
      }

      database.exec('COMMIT;')
    } catch (error) {
      rollbackEconomy('belot economy')

      return {
        ok: false,
        message:
          error instanceof Error ? error.message : 'Room-scoped залозите не бяха върнати.',
        kind: classifyRefundThrowAsRetryKind(error),
      }
    }

    return { ok: true, refunds }
  }

  function refundParticipantScopedStake(
    scope: string,
    profileId: ProfileId,
  ):
    | { ok: true; refunded: boolean; amount: number | null }
    | { ok: false; message: string; kind: 'transient' | 'permanent' } {
    if (!hasLedgerEntry(scope, profileId, 'stake_debit')) {
      return { ok: true, refunded: false, amount: null }
    }

    if (
      hasLedgerEntry(scope, profileId, 'stake_refund') ||
      hasLedgerEntry(scope, profileId, 'winner_payout')
    ) {
      return { ok: true, refunded: false, amount: getLedgerAmount(scope, profileId, 'stake_refund') }
    }

    const amount = getLedgerAmount(scope, profileId, 'stake_debit')

    if (amount === null) {
      // Structural data inconsistency, never a thrown DB exception — a
      // stake_debit ledger ROW exists (checked above) but its amount
      // column cannot be read back. No retry can fix a row that is
      // already there and already unreadable — always 'permanent'.
      return {
        ok: false,
        message: `stake_debit amount unreadable scope=${scope} profile=${profileId}`,
        kind: 'permanent',
      }
    }

    try {
      database.exec('BEGIN;')
      ensureWalletStatement.run(profileId)
      creditWalletStatement.run(amount, profileId)
      insertLedgerStatement.run(
        randomUUID(),
        scope,
        profileId,
        'stake_refund',
        amount,
        getWalletBalance(profileId),
      )
      database.exec('COMMIT;')
    } catch (error) {
      rollbackEconomy('belot economy')

      return {
        ok: false,
        message:
          error instanceof Error ? error.message : 'Залогът не беше върнат.',
        kind: classifyRefundThrowAsRetryKind(error),
      }
    }

    return { ok: true, refunded: true, amount }
  }

  function bindQueueStakesToRoom(
    roomId: string,
    bindings: ReadonlyArray<{ queueScope: string; profileId: ProfileId }>,
  ): { ok: true } | { ok: false; message: string } {
    if (bindings.length === 0) return { ok: true }
    try {
      // ON CONFLICT DO NOTHING — игнорира САМО дублирането (идемпотентност);
      // `INSERT OR IGNORE` би пропуснал тихо и ред, нарушаващ CHECK.
      const insertBinding = database.prepare(`
        INSERT INTO matchmaking_stake_bindings (queue_scope, profile_id, room_id)
        VALUES (?, ?, ?)
        ON CONFLICT(queue_scope, profile_id) DO NOTHING;
      `)
      database.exec('BEGIN;')
      for (const binding of bindings) {
        insertBinding.run(binding.queueScope, binding.profileId, roomId)
      }
      database.exec('COMMIT;')
      return { ok: true }
    } catch (error) {
      rollbackEconomy('belot economy')
      return { ok: false, message: error instanceof Error ? error.message : 'Връзката вход → маса не беше записана.' }
    }
  }

  type QueueStakeRow = {
    ledger_rowid: number
    queue_scope: string
    profile_id: ProfileId | null
    amount: number
    created_at: string
    bound_room_id: string | null
    has_completion: number
  }

  type QueueStakeDecision =
    | { kind: 'ambiguous'; reason: QueueStakeAmbiguousReason }
    | { kind: 'in-active-room' }
    | { kind: 'consumed' }
    | { kind: 'refund' }

  /**
   * Единствената класификация на един невърнат queue дебит (ползват я и двете
   * стратегии — редът на проверките е непроменен спрямо Етап 3Б.1).
   */
  function classifyQueueStakeRow(
    row: Pick<QueueStakeRow, 'queue_scope' | 'profile_id' | 'created_at' | 'bound_room_id' | 'has_completion'>,
    context: { trackingEpoch: string | null; activeRoomIds: ReadonlySet<string>; activeStakeKeys: ReadonlySet<string> },
  ): QueueStakeDecision {
    if (row.profile_id === null) return { kind: 'ambiguous', reason: 'deleted-profile' }
    if (context.activeStakeKeys.has(`${row.queue_scope}\u0000${row.profile_id}`)) return { kind: 'in-active-room' }
    if (row.bound_room_id !== null) {
      if (context.activeRoomIds.has(row.bound_room_id)) return { kind: 'in-active-room' }
      if (row.has_completion === 1) return { kind: 'consumed' }
      return { kind: 'ambiguous', reason: 'bound-room-missing-without-completion' }
    }
    if (context.trackingEpoch === null) return { kind: 'ambiguous', reason: 'no-tracking-epoch' }
    // Строго СЛЕД прилагането на миграцията: вход от същата секунда може да
    // е от стария процес (без връзки) → не се приема за доказан.
    if (!(row.created_at > context.trackingEpoch)) return { kind: 'ambiguous', reason: 'pre-tracking-debit' }
    // Доказано осиротял: проследяван, без връзка към маса, без активна маса,
    // без refund/payout. Връщане през съществуващия атомарен/идемпотентен път.
    return { kind: 'refund' }
  }

  function emptyQueueStakeCounts(): QueueStakeReconciliationCounts {
    return { refunded: 0, inActiveRoom: 0, consumed: 0, refundFailed: 0, ambiguous: 0, preTracking: 0, noEpoch: 0, boundRoomMissing: 0, deletedProfile: 0 }
  }

  function toQueueStakeItem(row: QueueStakeRow): QueueStakeItem {
    return { queueScope: row.queue_scope, profileId: row.profile_id, amount: row.amount, debitedAt: row.created_at }
  }

  function addAmbiguousQueueStake(
    report: QueueStakeReconciliationReport,
    item: QueueStakeItem,
    reason: QueueStakeAmbiguousReason,
    options: { itemize: boolean },
  ): void {
    report.counts.ambiguous += 1
    if (reason === 'pre-tracking-debit') report.counts.preTracking += 1
    else if (reason === 'no-tracking-epoch') report.counts.noEpoch += 1
    else if (reason === 'bound-room-missing-without-completion') report.counts.boundRoomMissing += 1
    else report.counts.deletedProfile += 1
    if (options.itemize) report.ambiguous.push({ ...item, reason })
  }

  function applyQueueStakeRow(
    report: QueueStakeReconciliationReport,
    row: QueueStakeRow,
    decision: QueueStakeDecision,
    refundQueue: QueueStakeRow[],
  ): void {
    const item = toQueueStakeItem(row)
    if (decision.kind === 'ambiguous') addAmbiguousQueueStake(report, item, decision.reason, { itemize: true })
    else if (decision.kind === 'in-active-room') { report.counts.inActiveRoom += 1; report.inActiveRoom.push(item) }
    else if (decision.kind === 'consumed') { report.counts.consumed += 1; report.consumedByCompletedMatch.push(item) }
    else refundQueue.push(row)
  }

  function executeQueueStakeRefunds(report: QueueStakeReconciliationReport, refundQueue: QueueStakeRow[]): number {
    const startedAt = performance.now()
    for (const row of refundQueue) {
      const item = toQueueStakeItem(row)
      const refund = refundParticipantScopedStake(row.queue_scope, row.profile_id as ProfileId)
      if (!refund.ok) {
        report.counts.refundFailed += 1
        report.refundFailed.push({ ...item, message: refund.message, kind: refund.kind })
      } else if (refund.refunded) {
        report.counts.refunded += 1
        report.refunded.push(item)
      }
    }
    return performance.now() - startedAt
  }

  /** Стратегия 'full-scan': всички невърнати входове (Етап 3Б.1 + корекцията 45f18701). Еталон и fallback. */
  function planQueueStakesFullScan(
    report: QueueStakeReconciliationReport,
    context: { trackingEpoch: string | null; activeRoomIds: ReadonlySet<string>; activeStakeKeys: ReadonlySet<string> },
  ): { refundQueue: QueueStakeRow[]; detailedRows: number } {
    const rows = database.prepare(QUEUE_STAKE_RECONCILE_SELECT_SQL).all() as unknown as QueueStakeRow[]
    const refundQueue: QueueStakeRow[] = []
    for (const row of rows) applyQueueStakeRow(report, row, classifyQueueStakeRow(row, context), refundQueue)
    return { refundQueue, detailedRows: rows.length }
  }

  /**
   * Стратегия 'fast-path' (epoch е известен). Разделя невърнатите входове на:
   *   - ПОСЛЕ epoch (created_at > epoch): пълна класификация със същия SQL и
   *     същия код — само тук е възможен refund;
   *   - ДО epoch (или равни): никога не водят до refund. Класифицират се
   *     по ИНДЕКС (без четене на реда): изтрит профил, с връзка и активните
   *     ключове — поотделно (rowid → детайли); останалите (без връзка, не в
   *     активна маса) са 'pre-tracking-debit' и се броят като
   *     (всички без връзка) − (тези след epoch) − (изключенията).
   * Всичко се чете ПРЕДИ първия refund (същият снимков момент); при вътрешно
   * несъответствие или грешка → пълният скан.
   */
  function planQueueStakesFastPath(
    report: QueueStakeReconciliationReport,
    trackingEpoch: string,
    context: { trackingEpoch: string | null; activeRoomIds: ReadonlySet<string>; activeStakeKeys: ReadonlySet<string> },
    activeKeyPairs: ReadonlyArray<{ queueScope: string; profileId: ProfileId }>,
  ): { refundQueue: QueueStakeRow[]; detailedRows: number } {
    const postRows = database.prepare(QUEUE_STAKE_RECONCILE_POST_EPOCH_SQL).all(trackingEpoch) as unknown as QueueStakeRow[]
    const postRowIds = new Set<number>(postRows.map((row) => Number(row.ledger_rowid)))

    const nullProfileIds = (database.prepare(QUEUE_STAKE_NULL_PROFILE_ROWIDS_SQL).all() as Array<{ ledger_rowid: number }>).map((r) => Number(r.ledger_rowid))
    const boundIds = (database.prepare(QUEUE_STAKE_BOUND_ROWIDS_SQL).all() as Array<{ ledger_rowid: number }>).map((r) => Number(r.ledger_rowid))
    const unboundInputs = database.prepare(QUEUE_STAKE_UNBOUND_INPUT_COUNTS_SQL).get() as { non_null_debits: number; settled_debits: number }
    const unboundTotal = Number(unboundInputs.non_null_debits) - Number(unboundInputs.settled_debits) - boundIds.length

    // pre-epoch редове, които се класифицират поотделно (по rowid)
    const preRowIds = new Set<number>()
    for (const id of nullProfileIds) if (!postRowIds.has(id)) preRowIds.add(id)
    for (const id of boundIds) if (!postRowIds.has(id)) preRowIds.add(id)
    const selectByKey = database.prepare(QUEUE_STAKE_BY_KEY_ROWID_SQL)
    for (const key of activeKeyPairs) {
      const found = selectByKey.get(key.queueScope, key.profileId) as { ledger_rowid: number } | undefined
      if (found !== undefined && !postRowIds.has(Number(found.ledger_rowid))) preRowIds.add(Number(found.ledger_rowid))
    }
    const selectDetail = database.prepare(QUEUE_STAKE_RECONCILE_DETAIL_BY_ROWID_SQL)
    const preRows: QueueStakeRow[] = []
    for (const id of preRowIds) {
      const row = selectDetail.get(id) as unknown as QueueStakeRow | undefined
      if (row === undefined) throw new Error(`queue stake fast-path: rowid ${id} изчезна между заявките`)
      if (row.created_at > trackingEpoch) throw new Error(`queue stake fast-path: rowid ${id} е след epoch, но не е в основната заявка`)
      preRows.push(row)
    }

    // pre-epoch без връзка, не в активна маса → pre-tracking (само брой)
    const isUnboundNonNull = (row: Pick<QueueStakeRow, 'profile_id' | 'bound_room_id'>) => row.profile_id !== null && row.bound_room_id === null
    const unboundDetailed = postRows.filter(isUnboundNonNull).length + preRows.filter(isUnboundNonNull).length
    const preTrackingOnly = unboundTotal - unboundDetailed
    if (!Number.isSafeInteger(preTrackingOnly) || preTrackingOnly < 0) {
      throw new Error(`queue stake fast-path: несъответствие на броячите (unbound=${unboundTotal}, detailed=${unboundDetailed})`)
    }

    // Класификация: същата функция; ред по (created_at, room_id, rowid) като в пълния скан.
    const combined = [...postRows, ...preRows].sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.queue_scope < b.queue_scope ? -1 : a.queue_scope > b.queue_scope ? 1 : Number(a.ledger_rowid) - Number(b.ledger_rowid)))
    const refundQueue: QueueStakeRow[] = []
    for (const row of combined) applyQueueStakeRow(report, row, classifyQueueStakeRow(row, context), refundQueue)
    for (let i = 0; i < preTrackingOnly; i++) {
      report.counts.ambiguous += 1
      report.counts.preTracking += 1
    }
    return { refundQueue, detailedRows: combined.length }
  }

  function reconcileOrphanedQueueStakes(input: {
    activeRooms: ReadonlyArray<{ roomId: string; queueStakes: ReadonlyArray<{ queueScope: string; profileId: ProfileId }> }>
    strategy?: QueueStakeReconcileStrategy
  }): QueueStakeReconciliationReport {
    const startedAt = performance.now()
    const report: QueueStakeReconciliationReport = {
      trackingEpoch: null,
      refunded: [],
      inActiveRoom: [],
      consumedByCompletedMatch: [],
      ambiguous: [],
      refundFailed: [],
      counts: emptyQueueStakeCounts(),
      timings: { strategy: 'full-scan', queryMs: 0, refundMs: 0, totalMs: 0, detailedRows: 0, cacheKiB: null, fallbackReason: null },
    }

    const epochRow = database.prepare(`SELECT applied_at FROM server_migrations WHERE filename = ? LIMIT 1;`)
      .get(MATCHMAKING_STAKE_BINDINGS_MIGRATION) as { applied_at: string } | undefined
    report.trackingEpoch = epochRow?.applied_at ?? null

    const activeRoomIds = new Set(input.activeRooms.map((room) => room.roomId))
    const activeKeyPairs = input.activeRooms.flatMap((room) => room.queueStakes.map((stake) => ({ queueScope: stake.queueScope, profileId: stake.profileId })))
    const activeStakeKeys = new Set(activeKeyPairs.map((stake) => `${stake.queueScope}\u0000${stake.profileId}`))
    const context = { trackingEpoch: report.trackingEpoch, activeRoomIds, activeStakeKeys }

    // Само за тази стартова операция: ограничен по-голям page cache (връща се в края).
    withBoundedSqliteCache(database, QUEUE_STAKE_RECONCILE_CACHE_KIB, (cache) => {
      report.timings.cacheKiB = cache.appliedKiB
      const queryStartedAt = performance.now()
      let plan: { refundQueue: QueueStakeRow[]; detailedRows: number } | null = null
      if ((input.strategy ?? 'auto') === 'auto' && report.trackingEpoch !== null) {
        // Бързият път само ЧЕТЕ; при грешка/несъответствие докладът се нулира и се ползва пълният скан.
        try {
          plan = planQueueStakesFastPath(report, report.trackingEpoch, context, activeKeyPairs)
          report.timings.strategy = 'fast-path'
        } catch (error) {
          report.refunded.length = 0
          report.inActiveRoom.length = 0
          report.consumedByCompletedMatch.length = 0
          report.ambiguous.length = 0
          report.refundFailed.length = 0
          report.counts = emptyQueueStakeCounts()
          report.timings.fallbackReason = error instanceof Error ? error.message : String(error)
        }
      }
      if (plan === null) plan = planQueueStakesFullScan(report, context)
      report.timings.detailedRows = plan.detailedRows
      report.timings.queryMs = performance.now() - queryStartedAt
      // Refund-ите — след ВСИЧКИ четения, през същия refundParticipantScopedStake, в реда на заявката.
      report.timings.refundMs = executeQueueStakeRefunds(report, plan.refundQueue)
    })

    report.timings.totalMs = performance.now() - startedAt
    return report
  }

  // ─── Етап 3Б.2: регистър на задържаните изплащания ─────────────────────

  let cachedHeldStatusStatement: ReturnType<typeof database.prepare> | null = null
  function selectHeldPayoutStatusStatement(): ReturnType<typeof database.prepare> {
    cachedHeldStatusStatement ??= database.prepare(`SELECT status FROM belot_held_payouts WHERE match_scope = ? LIMIT 1;`)
    return cachedHeldStatusStatement
  }

  function listHeldPayoutParticipants(room: ServerRoom, winnerTeam: Team): HeldPayoutParticipant[] {
    const participants: HeldPayoutParticipant[] = []
    for (const seat of SERVER_SEAT_ORDER) {
      const participant = room.seats[seat].participant
      if (participant === null) continue
      const team = getTeamBySeat(seat)
      const profileId = participant.kind === 'human'
        ? participant.identity.profileId ?? participant.publicProfile?.profileId ?? null
        : participant.botProfileId ?? null
      participants.push({
        seat,
        team,
        kind: participant.kind,
        profileId,
        stakeLedgerScope: participant.kind === 'human' ? participant.stakeLedgerScope ?? null : null,
        isWinner: team === winnerTeam,
      })
    }
    return participants
  }

  function buildMinimalHeldPayoutRecord(
    room: ServerRoom,
    stakeAmount: number,
    winnerTeam: Team,
    winningSeatEntries: WinningSeatEntry[],
    holdReason: HeldPayoutReason,
  ): HeldPayoutRecord {
    const terms = room.config.financialTerms as unknown
    const rulesVersion = typeof terms === 'object' && terms !== null && typeof (terms as { rulesVersion?: unknown }).rulesVersion === 'string'
      ? (terms as { rulesVersion: string }).rulesVersion
      : null
    return {
      matchScope: getRoomStakeLedgerScope(room),
      roomId: room.id,
      stakeAmount,
      rulesVersion,
      holdReason,
      financialTermsJson: JSON.stringify(terms === undefined ? null : terms),
      winnerTeam,
      participants: listHeldPayoutParticipants(room, winnerTeam),
      winners: winningSeatEntries.map(({ seat, profileId }) => ({ seat, profileId })),
      stakeDebits: [],
      context: {
        isPrivate: room.config.isPrivate,
        isPrivateTableOrigin: room.config.isPrivateTableOrigin === true,
        stateVersion: room.game.stateVersion,
      },
    }
  }

  /**
   * Входовете на ТОЗИ мач (не на предишни „Преиграй“ рундове на същата маса):
   *   - room-scoped дебит с най-голямата версия ≤ текущата stateVersion
   *     (частни маси, ботове, „Преиграй“ — collectRoomStakes/collectBotStakes
   *     вграждат stateVersion в момента на дебита);
   *   - иначе — queue-scoped дебитът на участника (първи мач от опашката).
   */
  function findMatchStakeDebits(room: ServerRoom, participants: HeldPayoutParticipant[]): HeldPayoutStakeDebit[] {
    const prefix = `${room.id}:v`
    const roomDebits = database.prepare(`
      SELECT room_id, profile_id, amount FROM match_economy_ledger
      WHERE room_id LIKE ? ESCAPE '\\' AND entry_type = 'stake_debit';
    `).all(`${escapeSqlLikePattern(room.id)}:v%`) as Array<{ room_id: string; profile_id: ProfileId | null; amount: number }>
    const currentVersion = room.game.stateVersion
    const debits: HeldPayoutStakeDebit[] = []
    for (const participant of participants) {
      if (participant.profileId === null) continue
      let best: { scope: string; version: number; amount: number } | null = null
      for (const row of roomDebits) {
        if (row.profile_id !== participant.profileId) continue
        const version = Number(row.room_id.slice(prefix.length))
        if (!Number.isSafeInteger(version) || version > currentVersion) continue
        if (best === null || version > best.version) best = { scope: row.room_id, version, amount: row.amount }
      }
      if (best !== null) {
        debits.push({ scope: best.scope, profileId: participant.profileId, amount: best.amount })
        continue
      }
      if (participant.stakeLedgerScope !== null) {
        const amount = getLedgerAmount(participant.stakeLedgerScope, participant.profileId, 'stake_debit')
        if (amount !== null) debits.push({ scope: participant.stakeLedgerScope, profileId: participant.profileId, amount })
      }
    }
    return debits
  }

  function buildHeldPayoutRecord(
    room: ServerRoom,
    stakeAmount: number,
    winnerTeam: Team,
    winningSeatEntries: WinningSeatEntry[],
    holdReason: HeldPayoutReason,
  ): HeldPayoutRecord {
    const record = buildMinimalHeldPayoutRecord(room, stakeAmount, winnerTeam, winningSeatEntries, holdReason)
    return { ...record, stakeDebits: findMatchStakeDebits(room, record.participants) }
  }

  function recordHeldPayout(record: HeldPayoutRecord, options: { replay?: boolean } = {}): { ok: true } | { ok: false; message: string } {
    try {
      // Повторно регистриране: първоначалните доказателства остават; само
      // брояч и последно време. Статусът (вкл. вече уреден) не се пипа.
      // replay (повторен опит / прехвърляне от журнала) — СЪЩОТО задържане,
      // не ново: при съществуващ ред нищо не се променя.
      database.prepare(`
        INSERT INTO belot_held_payouts (
          match_scope, room_id, stake_amount, rules_version, hold_reason, financial_terms_json,
          winner_team, participants_json, winners_json, stake_debits_json, context_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ${options.replay === true
          ? 'ON CONFLICT(match_scope) DO NOTHING;'
          : 'ON CONFLICT(match_scope) DO UPDATE SET hold_count = hold_count + 1, last_held_at = CURRENT_TIMESTAMP;'}
      `).run(
        record.matchScope,
        record.roomId,
        record.stakeAmount,
        record.rulesVersion,
        record.holdReason,
        record.financialTermsJson,
        record.winnerTeam,
        JSON.stringify(record.participants),
        JSON.stringify(record.winners),
        JSON.stringify(record.stakeDebits),
        JSON.stringify(record.context),
      )
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'Задържаното изплащане не беше записано.' }
    }
  }

  function registerHeldPayoutForRestoredRoom(room: ServerRoom): { status: 'not-held' | 'recorded' } | { status: 'failed'; message: string } {
    const stakeAmount = room.config.stakeAmount ?? null
    const winnerTeam = getMatchWinnerTeam(room)
    if (winnerTeam === null || stakeAmount === null || !Number.isInteger(stakeAmount) || stakeAmount <= 0) return { status: 'not-held' }
    if (room.config.isGuestTrial === true || room.config.isTournamentMatchOrigin === true) return { status: 'not-held' }
    const resolution = resolveRoomPayoutPrizeAmount(room, stakeAmount)
    if (resolution.ok) return { status: 'not-held' }
    try {
      const record = buildHeldPayoutRecord(room, stakeAmount, winnerTeam, getWinningSeatEntries(room, winnerTeam), resolution.reason)
      const recorded = recordHeldPayout(record)
      return recorded.ok ? { status: 'recorded' } : { status: 'failed', message: recorded.message }
    } catch (error) {
      return { status: 'failed', message: error instanceof Error ? error.message : String(error) }
    }
  }

  type HeldPayoutDbRow = {
    match_scope: string; room_id: string; stake_amount: number; rules_version: string | null; hold_reason: HeldPayoutReason
    financial_terms_json: string; winner_team: Team; participants_json: string; winners_json: string; stake_debits_json: string
    context_json: string; status: HeldPayoutStatus; hold_count: number; held_at: string; last_held_at: string
    resolved_at: string | null; resolved_by: string | null; resolution_note: string | null
    resolution_prize_per_winner: number | null; resolution_evidence: string | null
  }

  function toHeldPayoutRow(row: HeldPayoutDbRow): HeldPayoutRow {
    return {
      matchScope: row.match_scope,
      roomId: row.room_id,
      stakeAmount: row.stake_amount,
      rulesVersion: row.rules_version,
      holdReason: row.hold_reason,
      financialTermsJson: row.financial_terms_json,
      winnerTeam: row.winner_team,
      participants: JSON.parse(row.participants_json) as HeldPayoutParticipant[],
      winners: JSON.parse(row.winners_json) as HeldPayoutRecord['winners'],
      stakeDebits: JSON.parse(row.stake_debits_json) as HeldPayoutStakeDebit[],
      context: JSON.parse(row.context_json) as Record<string, unknown>,
      status: row.status,
      holdCount: row.hold_count,
      heldAt: row.held_at,
      lastHeldAt: row.last_held_at,
      resolvedAt: row.resolved_at,
      resolvedBy: row.resolved_by,
      resolutionNote: row.resolution_note,
      resolutionPrizePerWinner: row.resolution_prize_per_winner,
      resolutionEvidence: row.resolution_evidence,
    }
  }

  function registerMissingPayoutsFromCompletionLedger(): MissingPayoutDiagnosticReport {
    const report: MissingPayoutDiagnosticReport = { found: 0, registered: [], failed: [] }
    // Мачът се брои само ако има поне един победител, когото payoutMatchWinners
    // би изплатил (профил, не временен бот).
    const matches = database.prepare(`
      SELECT DISTINCT completion.match_scope AS match_scope
      FROM belot_match_completion_ledger AS completion
      WHERE completion.did_win = 1
        AND completion.is_guest_trial = 0
        AND completion.stake_amount > 0
        AND completion.profile_id IS NOT NULL
        AND completion.profile_id NOT LIKE 'temp-bot-%'
        AND NOT EXISTS (
          SELECT 1 FROM match_economy_ledger AS payout
          WHERE payout.room_id = completion.match_scope AND payout.entry_type = 'winner_payout'
        )
        AND NOT EXISTS (
          SELECT 1 FROM belot_held_payouts AS held WHERE held.match_scope = completion.match_scope
        )
        -- Етап 9Д.4В: мач с неуреден траен маркер за финала се довършва
        -- автоматично (изплащане), не се регистрира за ръчна проверка.
        AND NOT EXISTS (
          SELECT 1 FROM active_room_snapshots AS pending
          WHERE pending.room_status = 'finished'
            AND pending.room_id || ':v' || pending.state_version = completion.match_scope
        )
      ORDER BY completion.match_scope;
    `).all() as Array<{ match_scope: string }>
    report.found = matches.length

    const selectRows = database.prepare(`
      SELECT profile_id, room_id, team, did_win, stake_amount, ended_at
      FROM belot_match_completion_ledger WHERE match_scope = ?;
    `)
    const selectBinding = database.prepare(`
      SELECT queue_scope FROM matchmaking_stake_bindings WHERE room_id = ? AND profile_id = ? LIMIT 1;
    `)

    for (const { match_scope: matchScope } of matches) {
      try {
        const rows = selectRows.all(matchScope) as Array<{
          profile_id: ProfileId | null; room_id: string; team: Team; did_win: number; stake_amount: number; ended_at: string
        }>
        const first = rows[0]!
        const winnerRow = rows.find((row) => row.did_win === 1)!
        const participants: HeldPayoutParticipant[] = rows.map((row) => ({
          seat: null,
          team: row.team,
          kind: 'unknown',
          profileId: row.profile_id,
          stakeLedgerScope: row.profile_id === null
            ? null
            : ((selectBinding.get(row.room_id, row.profile_id) as { queue_scope: string } | undefined)?.queue_scope ?? null),
          isWinner: row.did_win === 1,
        }))
        const versionText = matchScope.slice(`${first.room_id}:v`.length)
        const matchVersion = Number(versionText)
        const pseudoRoom = {
          id: first.room_id,
          game: { stateVersion: Number.isSafeInteger(matchVersion) ? matchVersion : -1 },
        } as unknown as ServerRoom
        const record: HeldPayoutRecord = {
          matchScope,
          roomId: first.room_id,
          stakeAmount: first.stake_amount,
          rulesVersion: null,
          holdReason: 'payout-missing',
          // Условията на масата не са в този източник — не се измислят.
          financialTermsJson: 'null',
          winnerTeam: winnerRow.team,
          participants,
          winners: rows
            .filter((row) => row.did_win === 1 && row.profile_id !== null && !row.profile_id.startsWith('temp-bot-'))
            .map((row) => ({ seat: null, profileId: row.profile_id! })),
          stakeDebits: Number.isSafeInteger(matchVersion) ? findMatchStakeDebits(pseudoRoom, participants) : [],
          context: { source: 'boot-completion-diagnostic', endedAt: first.ended_at, participantsFromCompletionLedger: rows.length },
        }
        const recorded = recordHeldPayout(record)
        if (recorded.ok) report.registered.push(matchScope)
        else report.failed.push({ matchScope, message: recorded.message })
      } catch (error) {
        report.failed.push({ matchScope, message: error instanceof Error ? error.message : String(error) })
      }
    }
    return report
  }

  function getHeldPayout(matchScope: string): HeldPayoutRow | null {
    const row = database.prepare(`SELECT * FROM belot_held_payouts WHERE match_scope = ? LIMIT 1;`).get(matchScope) as HeldPayoutDbRow | undefined
    return row === undefined ? null : toHeldPayoutRow(row)
  }

  function listHeldPayouts(filter: { status?: HeldPayoutStatus } = {}): HeldPayoutRow[] {
    const rows = (filter.status === undefined
      ? database.prepare(`SELECT * FROM belot_held_payouts ORDER BY held_at ASC, match_scope ASC;`).all()
      : database.prepare(`SELECT * FROM belot_held_payouts WHERE status = ? ORDER BY held_at ASC, match_scope ASC;`).all(filter.status)) as HeldPayoutDbRow[]
    return rows.map(toHeldPayoutRow)
  }

  function settleHeldPayout(input: SettleHeldPayoutInput): SettleHeldPayoutResult {
    const fail = (code: SettleHeldPayoutErrorCode, message: string): SettleHeldPayoutResult => ({ ok: false, code, message })
    const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
    if (!nonEmpty(input.matchScope) || !nonEmpty(input.resolvedBy) || !nonEmpty(input.note)) {
      return fail('invalid-input', 'matchScope, resolvedBy и note са задължителни.')
    }
    if (input.action === 'payout') {
      if (!Number.isSafeInteger(input.prizePerWinner) || input.prizePerWinner <= 0) return fail('invalid-input', 'Наградата трябва да е цяло положително число.')
      if (!nonEmpty(input.evidence)) return fail('invalid-input', 'Изплащане изисква описание на доказателството за наградата.')
    }

    // Строг INSERT (без ON CONFLICT) — дублиран ledger ред хвърля и връща
    // цялата транзакция, вместо тихо да кредитира без запис.
    const strictInsertLedger = database.prepare(`
      INSERT INTO match_economy_ledger (ledger_id, room_id, profile_id, entry_type, amount, balance_after)
      VALUES (?, ?, ?, ?, ?, ?);
    `)
    const movements: Array<{ profileId: ProfileId; amount: number; entryType: 'winner_payout' | 'stake_refund'; scope: string }> = []

    try {
      // IMMEDIATE — write lock още от началото: никой друг процес/връзка не
      // може да урежда същия случай паралелно.
      database.exec('BEGIN IMMEDIATE;')
      const row = database.prepare(`SELECT * FROM belot_held_payouts WHERE match_scope = ? LIMIT 1;`).get(input.matchScope) as HeldPayoutDbRow | undefined
      const abort = (code: SettleHeldPayoutErrorCode, message: string): SettleHeldPayoutResult => {
        rollbackEconomy('belot economy')
        return fail(code, message)
      }
      if (row === undefined) return abort('not-found', 'Няма такъв задържан случай.')
      if (row.status !== 'pending_review') return abort('not-pending', `Случаят вече е уреден (status=${row.status}).`)
      const record = toHeldPayoutRow(row)

      const anyPayoutForMatch = (database.prepare(`SELECT COUNT(*) AS n FROM match_economy_ledger WHERE room_id = ? AND entry_type = 'winner_payout';`)
        .get(record.matchScope) as { n: number }).n > 0
      const anyRefundOfDebits = record.stakeDebits.some((debit) => hasLedgerEntry(debit.scope, debit.profileId, 'stake_refund'))

      if (input.action === 'payout') {
        if (record.winners.length === 0) return abort('no-recipients', 'Няма победители за изплащане — ползвай close или refund.')
        if (input.prizePerWinner * record.winners.length > record.stakeAmount * BELOT_PAID_ENTRIES) {
          return abort('prize-exceeds-pot', `Общата награда надвишава фонда от ${BELOT_PAID_ENTRIES} входа (${record.stakeAmount * BELOT_PAID_ENTRIES}).`)
        }
        if (anyPayoutForMatch) return abort('already-paid', 'За този мач вече има winner_payout в ledger-а.')
        if (anyRefundOfDebits) return abort('already-refunded', 'Вход от този мач вече е възстановен — изплащане не е допустимо.')
        for (const winner of record.winners) {
          ensureWalletStatement.run(winner.profileId)
          creditWalletStatement.run(input.prizePerWinner, winner.profileId)
          strictInsertLedger.run(randomUUID(), record.matchScope, winner.profileId, 'winner_payout', input.prizePerWinner, getWalletBalance(winner.profileId))
          movements.push({ profileId: winner.profileId, amount: input.prizePerWinner, entryType: 'winner_payout', scope: record.matchScope })
        }
      } else if (input.action === 'refund') {
        if (record.stakeDebits.length === 0) return abort('no-recipients', 'Няма записани входове за възстановяване — ползвай close.')
        if (anyPayoutForMatch) return abort('already-paid', 'За този мач вече има winner_payout — възстановяване не е допустимо.')
        if (anyRefundOfDebits) return abort('already-refunded', 'Вход от този мач вече е възстановен.')
        for (const debit of record.stakeDebits) {
          const ledgerAmount = getLedgerAmount(debit.scope, debit.profileId, 'stake_debit')
          if (ledgerAmount === null || ledgerAmount !== debit.amount) {
            return abort('debit-mismatch', `Входът ${debit.scope}/${debit.profileId} не съвпада с ledger-а.`)
          }
          if (hasLedgerEntry(debit.scope, debit.profileId, 'winner_payout')) {
            return abort('already-paid', `За входа ${debit.scope}/${debit.profileId} вече има winner_payout.`)
          }
        }
        for (const debit of record.stakeDebits) {
          ensureWalletStatement.run(debit.profileId)
          creditWalletStatement.run(debit.amount, debit.profileId)
          strictInsertLedger.run(randomUUID(), debit.scope, debit.profileId, 'stake_refund', debit.amount, getWalletBalance(debit.profileId))
          movements.push({ profileId: debit.profileId, amount: debit.amount, entryType: 'stake_refund', scope: debit.scope })
        }
      }

      const nextStatus: HeldPayoutStatus = input.action === 'payout' ? 'settled_payout' : input.action === 'refund' ? 'settled_refund' : 'closed_no_action'
      const update = database.prepare(`
        UPDATE belot_held_payouts SET
          status = ?, resolved_at = CURRENT_TIMESTAMP, resolved_by = ?, resolution_note = ?,
          resolution_prize_per_winner = ?, resolution_evidence = ?
        WHERE match_scope = ? AND status = 'pending_review';
      `).run(
        nextStatus,
        input.resolvedBy.trim(),
        input.note.trim(),
        input.action === 'payout' ? input.prizePerWinner : null,
        input.evidence ?? null,
        input.matchScope,
      ) as { changes?: number }
      if ((update.changes ?? 0) !== 1) return abort('not-pending', 'Статусът се промени по време на уреждането.')

      database.exec('COMMIT;')
      return { ok: true, status: nextStatus, movements }
    } catch (error) {
      rollbackEconomy('belot economy')
      return fail('db-error', error instanceof Error ? error.message : 'Уреждането не беше записано.')
    }
  }

  function close(): void {
    database.close()
  }

  return {
    hasEnoughBalance,
    topUpDepletedBotWallets,
    collectQueueStake,
    refundQueueStake,
    collectRoomStakes,
    collectBotStakes,
    payoutMatchWinners,
    startRoomMatchAtomically,
    verifyRoomMatchStart,
    refundUnsettledRoomScopedStakes,
    refundParticipantScopedStake,
    bindQueueStakesToRoom,
    reconcileOrphanedQueueStakes,
    recordHeldPayout,
    registerHeldPayoutForRestoredRoom,
    registerMissingPayoutsFromCompletionLedger,
    getHeldPayout,
    listHeldPayouts,
    settleHeldPayout,
    close,
  }
}

// Свара — защитени индивидуални snapshot-и за клиента (Етап 2Б.3.2).
//
// Чист сървърен builder: от authoritative `SvaraMatchState` и доверен
// идентификатор на зрителя строи съобщение САМО от изрично изброени публични
// полета. Суровото състояние никога не се копира към клиента.
//
// Модел: индивидуалните snapshot-и на Белот (`protocol/createRoomSnapshotMessage.ts`)
// — изричен `type`, собствената ръка само за зрителя, публичен брой карти за
// останалите. Без WebSocket handler на този етап.
//
// Политика за карти:
//   • Собствените карти — само чрез `createSvaraMatchPlayerView` (т.е. само след
//     сървърно регистрирано „поглеждане“ в текущото раздаване).
//   • Чуждите карти — никога. Спецификацията не разрешава изрично разкриване
//     на картите при сравняване, затова `shownHands` и `points` от историята
//     НЕ се изпращат (SVARA_SNAPSHOT_SHOWDOWN_REVEAL = 'withheld'), докато
//     собственикът не реши друго.
//   • Дали ДРУГ играч е погледнал картите си също не се изпраща (решение на
//     собственика); тъмен залог е публично обявено действие и остава в
//     публичния журнал на действията.
//
// Без тестета, RNG, дневник, processedCommands, fingerprint, вътрешни
// списъци на наддаването (pending/acted/raiseLocked) и пълни ръце.

import { buildSvaraPotLayers } from '../engine/svaraPots.js'
import { svaraAbsenceDeadlineAt } from '../runtime/svaraAbsenceBudget.js'
import { tableTurnSecondsOrDefault, type TableTurnSeconds } from '../../../tables/tableTurnTime.js'
import { svaraBlindDoubledContributions, svaraBlindPlayers, type SvaraBettingAction, type SvaraBettingOptions, type SvaraBlindStatus } from '../engine/svaraBetting.js'
import { parseSvaraCardCode, type SvaraCardCode } from '../engine/svaraCards.js'
import { evaluateSvaraHand } from '../engine/svaraHandEvaluation.js'
import {
  createSvaraMatchPlayerView,
  describeSvaraMatchOptions,
  describeSvaraLifecycle,
  svaraExitForfeitsReward,
  svaraNextAnteIncreaseAt,
  type SvaraEntryPercent,
  type SvaraMatchState,
  type SvaraPotOutcome,
  type SvaraRoundRecord,
  type SvaraSeatStatus,
  type SvaraStartMode,
} from '../engine/svaraMatch.js'

export const SVARA_SNAPSHOT_MESSAGE_TYPE = 'svara_match_snapshot'
/** Public lobby projection, separate from the individual game snapshot. */
export type SvaraPublicTable = {
  matchId: string
  phase: SvaraMatchState['phase']
  capacity: 2 | 3 | 4
  creatorId: string
  startMode: SvaraStartMode
  entryFee: number
  entryPercent: SvaraEntryPercent
  /** Етап 3В: време за действие при ход (s) — изборът при създаването; по-стари мачове — 15. */
  turnSeconds: TableTurnSeconds
  startingChips: number
  entryChips: number
  /** seat — номерът на мястото (0..capacity-1); подредени по него. */
  players: Array<{ playerId: string; status: SvaraSeatStatus; seat: number; displayName?: string | null; avatarUrl?: string | null
    /** Полът на профила (както в Белот) — само за избора на глас; добавя се от lobby при доставка. */
    gender?: 'male' | 'female' | null
    /** ВРЕМЕННО — тестови ботове: само представяне, добавя се от lobby при доставка. */
    isBot?: boolean }>
  /** ВРЕМЕННО — тестови ботове: само за получател с право на „Запълни с ботове“. */
  testBotFill?: boolean
  /** Етап 4: заключена маса (Етап 3А) — само докато чака играчи; кой има право остава на сървъра. */
  locked?: true
  /**
   * Етап 4: срокът за изчакване (Етап 3Б) — само докато чака играчи и само при
   * изрично избран срок. Абсолютен сървърен момент (ms); решава сървърът.
   */
  waitMinutes?: number
  waitExpiresAt?: number
  /**
   * Етап 3В.2: наградата за победителя, изчислена от СЪРВЪРА (добавя се от
   * lobby при доставка): при започнал платен мач — от фиксираните условия;
   * иначе — от активната конфигурация за пълна маса. null — недостъпна.
   */
  prizeAmount?: number | null
  /** Етап 3В.2: true — платена маса (реално удържане и изплащане). */
  paid?: boolean
  /**
   * Финансовият резултат на ПРИКЛЮЧИЛ платен мач (добавя се от lobby при
   * доставка, от svara_match_finance): 'paid' — изплатено (amount = реално
   * изплатената награда); 'held' — задържано за преглед; 'pending' — още
   * неуредено; 'refunded' — върнати входове. Липсва при неплатена маса.
   */
  payout?: { status: 'paid' | 'held' | 'pending' | 'refunded'; winnerId: string | null; amount: number | null }
  /** Етап 6: масата е с гласов чат (за всички — само знак в списъка). */
  voiceChat?: true
  /**
   * Етап 6: гласовата маса — добавя се от lobby при доставка САМО към участник
   * с право на глас (активен/„Липсва“ в чакаща или текуща маса).
   */
  voiceTableId?: string
}

/** Explicit public whitelist; never copies cards or internal state. */
export function createSvaraPublicTable(matchId: string, state: SvaraMatchState): SvaraPublicTable {
  return {
    matchId, phase: state.phase, capacity: state.config.capacity,
    creatorId: state.config.creatorId, startMode: state.config.startMode,
    entryFee: state.config.entryFee, entryPercent: state.config.entryPercent,
    turnSeconds: tableTurnSecondsOrDefault(state.config.turnSeconds),
    startingChips: state.startingChips, entryChips: state.entryChips,
    players: state.seats.map((playerId, index) => ({ playerId, status: state.status[playerId]!, seat: state.seatPositions?.[playerId] ?? index })),
    ...(state.config.voiceTableId !== undefined ? { voiceChat: true as const } : {}),
  }
}

export const SVARA_SNAPSHOT_PROTOCOL_VERSION = 1
/** Колко от последните приключили раздавания се включват (снимката не расте с мача). */
export const SVARA_SNAPSHOT_HISTORY_LIMIT = 10
/** Картите при сравняване не се разкриват, докато правилата не го разрешат изрично. */
export const SVARA_SNAPSHOT_SHOWDOWN_REVEAL = 'withheld' as const

// ── Типове на съобщението ───────────────────────────────────────────────────

export type SvaraSnapshotSeat = {
  seatIndex: number
  playerId: string
  status: SvaraSeatStatus
  stack: number
  isDealer: boolean
  isToAct: boolean
  /** Участва в текущото раздаване с наддаване (обикновено или за Свара). */
  inRound: boolean
  folded: boolean
  allIn: boolean
  /** Брой карти в ръката (без самите карти). */
  cardCount: number
  /** Вноска в текущото раздаване (Вход + доброволни залози; в Свара — само новите залози). */
  roundContribution: number
  /**
   * Общият бюджет за отсъствие: абсолютният сървърен момент на изчерпване —
   * само докато играчът „Липсва“ и бюджетът тече (иначе полето липсва).
   */
  absenceDeadlineAt?: number
  /**
   * Етап 4 (само мачове по новите правила; при старите полето липсва): участникът в момента се управлява от
   * заместващ бот. Публично за всички на масата; без стратегия, семе или планиран ход.
   */
  botControlled?: boolean
}

/**
 * Етап 4 (само новите правила): разпределянето на чиповете на напусналите по време на двусекундната пауза
 * (анимацията на клиента). Чиповете вече са преместени и записани — това е само представяне.
 */
export type SvaraSnapshotExitDistribution = {
  leaverId: string
  free: number
  transfers: Array<{ playerId: string; amount: number }>
  remainder: number
  remainderTo: string | null
}
export type SvaraSnapshotPause = { id: string; distributions: SvaraSnapshotExitDistribution[] }

export type SvaraSnapshotAction = {
  playerId: string
  kind: SvaraBettingAction['kind'] | 'forced-fold'
  total: number
  added: number
  allIn: boolean
  blind: boolean
}

export type SvaraSnapshotPotLayer = {
  index: number
  amount: number
  kind: 'uncalled' | 'contested'
  eligible: string[]
}

export type SvaraSnapshotBettingRound = {
  kind: 'ordinary' | 'svara'
  roundId: string
  dealerId: string
  /** Заключената банка, за която се играе (само за 'svara'). */
  potId: string | null
  participants: string[]
  currentBet: number
  blind: { status: SvaraBlindStatus; lastBlindTotal: number }
  /** 27.11.2026: играчите на тъмно, чийто залог в момента се брои двойно (currentBet е в светла стойност). */
  blindPlayers: string[]
  /** Пренесени чипове в основната банка на това раздаване (§6.11). */
  carriedIn: number
  potTotal: number
  /** Текущи (предварителни) слоеве по вноските — окончателни при приключване. */
  provisionalPots: SvaraSnapshotPotLayer[]
  isFourthHeadsUp: boolean
  noBetAllowed: boolean
  actions: SvaraSnapshotAction[]
  /** 2Б.3.7.4Б: тече ли сървърната фаза на представяне на раздаването (Вход + карти). */
  dealing: boolean
}

/** 2Б.3.7.6А §7 — една стъпка от последователното изплащане на показаното сравняване. */
export type SvaraSnapshotPayoutStep = {
  stepId: string
  potId: string
  isMain: boolean
  amount: number
  winners: string[]
  share: number | null
  removed: number
  sequence: number
}

export type SvaraSnapshotRound =
  | SvaraSnapshotBettingRound
  | { kind: 'svara-joining'; roundId: string; potId: string; fee: number; joiners: string[]; closed: boolean;
      decisions: Array<{ playerId: string; status: 'undecided' | 'joined' | 'declined' }> }
  | { kind: 'allin-svara'; roundId: string; potIds: string[]; iteration: number }
  /**
   * 2Б.3.7.1: изборът „Покажи“/„Скрий“ — `winnerId`/`decision` са публични за
   * всички на масата (кой е победил не е скрито, само картите); `cards`/
   * `points` остават null, докато `decision` не стане 'revealed'.
   */
  | { kind: 'reveal-choice'; roundId: string; winnerId: string; decision: 'pending' | 'revealed'; cards: SvaraCardCode[] | null; handPoints: number | null }
  /**
   * 2Б.3.7.6А — истинско showdown (2+ сравняващи играчи, без избор, за
   * разлика от 'reveal-choice'). Собственикът изрично реши: картите и
   * точките на ВСИЧКИ сравняващи се показват едновременно, публично, за
   * всички на масата (виж §4 на заданието) — различно поле-име от
   * историческите 'shownHands'/'points' (изрично withheld там, виж
   * SVARA_SNAPSHOT_SHOWDOWN_REVEAL), защото тук е НОВО, целево разрешено
   * разкриване само за точно този, вече приключил, показ.
   */
  | {
      kind: 'showdown-display'
      roundId: string
      dealerId: string | null
      comparedPlayers: string[]
      cards: Record<string, SvaraCardCode[]>
      comparisonPoints: Record<string, number>
      payout: SvaraSnapshotPayoutStep[]
      /** true, ако поне една банка от това сравняване остава заключена ("Свара!", §8). */
      svaraTie: boolean
      displayPhase: 'showdown' | 'payout'
    }

export type SvaraSnapshotLockedPot = {
  potId: string
  kind: 'ordinary' | 'allin'
  amount: number
  eligible: string[]
  isMain: boolean
  continuation: number
}

export type SvaraSnapshotPotOutcome =
  | { kind: 'uncalled-return'; playerId: string }
  | { kind: 'awarded'; winner: string; byShowdown: boolean }
  | { kind: 'locked'; lockedPotId: string; tiedPlayers: string[]; lockKind: 'ordinary' | 'allin' }
  | { kind: 'carried'; carryId: string }
  | { kind: 'split'; tiedPlayers: string[]; share: number; removed: number }

export type SvaraSnapshotHistoryRecord = {
  roundId: string
  kind: SvaraRoundRecord['kind']
  dealerId: string | null
  participants: string[]
  folded: string[]
  contributions: Array<{ playerId: string; amount: number }>
  anyVoluntaryBet: boolean
  pots: Array<{ potId: string; source: 'round' | 'locked'; amount: number; eligible: string[]; outcome: SvaraSnapshotPotOutcome }>
}

export type SvaraMatchSnapshotMessage = {
  type: typeof SVARA_SNAPSHOT_MESSAGE_TYPE
  protocolVersion: typeof SVARA_SNAPSHOT_PROTOCOL_VERSION
  matchId: string
  /** Брой приложени команди — монотонен; за подреждане на snapshot-ите. */
  revision: number
  phase: SvaraMatchState['phase']
  table: {
    capacity: 2 | 3 | 4
    startMode: SvaraStartMode
    creatorId: string
    entryFee: number
    entryPercent: SvaraEntryPercent
    /** Етап 3В: време за действие при ход (s); по-стари мачове — 15. */
    turnSeconds: TableTurnSeconds
    startingChips: number
    entryChips: number
    /**
     * Динамичното анте (само ако мачът го има): срокът на следващото времево
     * увеличение (null извън игра) и сървърният момент на последната приложена
     * промяна на антето (null — няма такава). Клиентът брои по сървърния часовник.
     */
    ante?: { nextIncreaseAt: number | null; changedAt: number | null }
  }
  seats: SvaraSnapshotSeat[]
  dealerId: string | null
  toActId: string | null
  you: {
    playerId: string
    seatIndex: number
    status: SvaraSeatStatus
    /** Погледнал ли е зрителят картите си в текущото раздаване. */
    looked: boolean
    returnPending: boolean
    svaraDecision: 'joined' | 'declined' | 'undecided' | null
    /** Собствените карти — само след „поглеждане“; иначе null. */
    cards: SvaraCardCode[] | null
    /** Бройките на собствените карти (същата оценка като при сравняване) — само когато `cards` са видими. */
    handPoints: number | null
    /** Позволените действия в наддаването (само за зрителя, само на негов ход). */
    betting: SvaraBettingOptions | null
    /** 2Б.3.7.1: само за самия победител, докато изборът чака решение. */
    revealChoice: { canDecide: boolean } | null
    /** Етап 4 (само новите правила): зрителят е заместен от бот — клиентът показва „Върни се в играта“. */
    botControlled?: boolean
    /**
     * Етап 4 (само новите правила): отнема ли напускането сега наградата на зрителя (R25, R32, R39) — за
     * предупреждението в диалога. Информативно: сървърът решава какво става при напускане.
     */
    exitForfeitsReward?: boolean
    /**
     * Етап 4 (само новите правила): идентичността на текущата възможност за действие — клиентът я връща в
     * `submit_svara_command.context`, за да може командата му, закъсняла с остаряла ревизия (напр. при заместване от
     * бот в същия миг), да бъде приета, ако нищо от нея не е променено (решение 6). null — няма отворен рунд.
     */
    commandContext?: { roundId: string; actionVersion: number } | null
  }
  /** Етап 4 (само новите правила): двусекундната пауза след напускане; null — няма пауза. */
  pause?: SvaraSnapshotPause | null
  round: SvaraSnapshotRound | null
  lockedPots: SvaraSnapshotLockedPot[]
  carriedTotal: number
  removedChips: number
  totalChips: number
  history: { totalRounds: number; showdownReveal: typeof SVARA_SNAPSHOT_SHOWDOWN_REVEAL; recent: SvaraSnapshotHistoryRecord[] }
  result: { finished: boolean; closed: boolean; winnerId: string | null;
    aborted: boolean; reason: 'prolonged-absence' | 'all-absent' | 'opponent-left' | null; message: string | null
    /** Етап 4 (само новите правила): кой е напуснал, когато мачът свърши с 'opponent-left'; иначе null. */
    leftPlayerId?: string | null }
}

export class SvaraSnapshotAccessError extends Error {
  constructor(readonly code: 'not-a-participant' | 'invalid-viewer' | 'not-a-snapshot', message: string) {
    super(message)
    this.name = 'SvaraSnapshotAccessError'
  }
}

// ── Builder ─────────────────────────────────────────────────────────────────

/** Snapshot-и, построени от този модул — само те могат да се сериализират към клиент. */
const builtSnapshots = new WeakSet<object>()

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
    Object.freeze(value)
  }
  return value
}

function copyOutcome(outcome: SvaraPotOutcome): SvaraSnapshotPotOutcome {
  switch (outcome.kind) {
    case 'uncalled-return': return { kind: 'uncalled-return', playerId: outcome.playerId }
    case 'awarded': return { kind: 'awarded', winner: outcome.winner, byShowdown: outcome.byShowdown }
    case 'locked': return { kind: 'locked', lockedPotId: outcome.lockedPotId, tiedPlayers: [...outcome.tiedPlayers], lockKind: outcome.lockKind }
    case 'carried': return { kind: 'carried', carryId: outcome.carryId }
    case 'split': return { kind: 'split', tiedPlayers: [...outcome.tiedPlayers], share: outcome.share, removed: outcome.removed }
  }
}

/** Публична част от запис в историята — без показани карти и точки. */
function publicHistoryRecord(record: SvaraRoundRecord, seats: readonly string[]): SvaraSnapshotHistoryRecord {
  return {
    roundId: record.roundId,
    kind: record.kind,
    dealerId: record.dealerId,
    participants: [...record.participants],
    folded: [...record.folded],
    contributions: seats.filter((id) => (record.contributions[id] ?? 0) > 0).map((playerId) => ({ playerId, amount: record.contributions[playerId]! })),
    anyVoluntaryBet: record.anyVoluntaryBet,
    pots: record.pots.map((pot) => ({ potId: pot.potId, source: pot.source, amount: pot.amount, eligible: [...pot.eligible], outcome: copyOutcome(pot.outcome) })),
  }
}

function publicRound(state: SvaraMatchState): SvaraSnapshotRound | null {
  const round = state.round
  if (!round) return null
  if (round.kind === 'svara-joining') {
    const pot = state.lockedPots.find((entry) => entry.potId === round.potId)
    const waiting = new Set(round.closed ? [] : describeSvaraLifecycle(state).joining?.undecided ?? [])
    // Project existing decisions only in this individual snapshot's ordinary
    // joining context. No new stored state or inference of declined players.
    const decisions = pot?.kind !== 'ordinary' ? [] : state.seats.flatMap((playerId):
      Array<{ playerId: string; status: 'undecided' | 'joined' | 'declined' }> => {
      if (state.status[playerId] === 'exited') return []
      if (round.joiners.includes(playerId) && pot.eligible.includes(playerId)) return [{ playerId, status: 'joined' }]
      if (round.declined?.includes(playerId)) return [{ playerId, status: 'declined' }]
      return waiting.has(playerId) ? [{ playerId, status: 'undecided' }] : []
    })
    return { kind: 'svara-joining', roundId: round.roundId, potId: round.potId, fee: round.fee,
      joiners: [...round.joiners], closed: round.closed ?? false, decisions }
  }
  if (round.kind === 'allin-svara') return { kind: 'allin-svara', roundId: round.roundId, potIds: [...round.potIds], iteration: round.iteration }
  if (round.kind === 'reveal-choice') {
    const revealed = round.decision === 'revealed'
    return { kind: 'reveal-choice', roundId: round.roundId, winnerId: round.winnerId, decision: round.decision,
      cards: revealed ? [...round.cards] : null, handPoints: revealed ? round.points : null }
  }
  if (round.kind === 'showdown-display') {
    return {
      kind: 'showdown-display',
      roundId: round.roundId,
      dealerId: round.dealerId,
      comparedPlayers: [...round.comparedPlayers],
      cards: Object.fromEntries(round.comparedPlayers.map((id) => [id, [...round.cards[id]!]])),
      comparisonPoints: { ...round.points },
      payout: round.payoutSteps.map((step) => ({
        stepId: step.stepId, potId: step.potId, isMain: step.isMain, amount: step.amount,
        winners: [...step.winners], share: step.share, removed: step.removed, sequence: step.order,
      })),
      svaraTie: round.svaraTie,
      displayPhase: round.phase,
    }
  }
  const betting = round.betting
  const carriedIn = round.kind === 'ordinary' ? round.deadMoney : 0
  const contributed = round.participants.reduce((sum, id) => sum + (round.contributions[id] ?? 0), 0)
  // 27.11.2026: тъмният залог се брои двойно и за правото на банката.
  const layers = buildSvaraPotLayers({ participants: round.participants, contributions: round.contributions, folded: betting.folded, blindDoubled: svaraBlindDoubledContributions(betting) })
  return {
    kind: round.kind,
    roundId: round.roundId,
    dealerId: round.dealerId,
    potId: round.kind === 'svara' ? round.potId : null,
    participants: [...round.participants],
    currentBet: betting.currentBet,
    blind: { status: betting.blind.status, lastBlindTotal: betting.blind.lastBlindTotal },
    blindPlayers: svaraBlindPlayers(betting),
    carriedIn,
    potTotal: contributed + carriedIn,
    provisionalPots: layers.map((layer) => ({ index: layer.index, amount: layer.amount, kind: layer.kind, eligible: [...layer.eligible] })),
    isFourthHeadsUp: round.kind === 'ordinary' ? round.isFourthHeadsUp : false,
    noBetAllowed: betting.allowNoBet,
    actions: betting.log.map((entry) => ({ playerId: entry.playerId, kind: entry.kind, total: entry.total, added: entry.added, allIn: entry.allIn, blind: entry.blind })),
    // 2Б.3.7.4Б: сървърна фаза на представяне на раздаването — виж timing
    // съобщението (дедлайн kind:'dealing') за абсолютния край; докато е true,
    // toActId/isToAct/betting опциите са null за всички (никакъв активен ход).
    dealing: !!round.dealing,
  }
}

function publicCommandContext(state: SvaraMatchState): { roundId: string; actionVersion: number } | null {
  const view = describeSvaraLifecycle(state)
  return view.roundId === null ? null : { roundId: view.roundId, actionVersion: view.actionVersion }
}

/** Паузата след напускане: само публичните суми на разпределянето (без вътрешния `departures` и индексите му). */
function publicPause(state: SvaraMatchState): SvaraSnapshotPause | null {
  if (!state.pause) return null
  const departures = state.departures ?? []
  return {
    id: state.pause.id,
    distributions: state.pause.departureIndexes.flatMap((index) => {
      const entry = departures[index]
      return entry ? [{
        leaverId: entry.playerId, free: entry.free,
        transfers: entry.transfers.map((t) => ({ playerId: t.playerId, amount: t.amount })),
        remainder: entry.remainder, remainderTo: entry.remainderTo,
      }] : []
    }),
  }
}

/**
 * Строи индивидуалния snapshot. `viewerId` трябва да идва от доверен сървърен
 * контекст (автентикирана сесия). Резултатът е нов, дълбоко замразен обект —
 * без споделени изменяеми части между зрители или със състоянието.
 */
/** Само докато бюджетът за отсъствие тече — иначе без поле (непроменена форма на мястото). */
function absenceField(state: SvaraMatchState, playerId: string): { absenceDeadlineAt?: number } {
  const deadlineAt = svaraAbsenceDeadlineAt(state, playerId)
  return deadlineAt === null ? {} : { absenceDeadlineAt: deadlineAt }
}

export function createSvaraMatchSnapshotMessage(matchId: string, state: SvaraMatchState, viewerId: string): SvaraMatchSnapshotMessage {
  if (typeof viewerId !== 'string' || viewerId.trim() === '') throw new SvaraSnapshotAccessError('invalid-viewer', 'viewerId required')
  const seatIndex = state.seats.indexOf(viewerId)
  if (seatIndex < 0) throw new SvaraSnapshotAccessError('not-a-participant', `${viewerId} is not a participant of ${matchId}`)
  // Единственият източник на собствените карти и на опциите — безопасните функции на двигателя.
  const view = createSvaraMatchPlayerView(state, viewerId)
  const options = describeSvaraMatchOptions(state, viewerId)
  const round = state.round
  const betting = round && (round.kind === 'ordinary' || round.kind === 'svara') ? round : null
  const withCards = new Map(view.seatsWithCards.map((seat) => [seat.playerId, seat.cardCount]))
  const message: SvaraMatchSnapshotMessage = {
    type: SVARA_SNAPSHOT_MESSAGE_TYPE,
    protocolVersion: SVARA_SNAPSHOT_PROTOCOL_VERSION,
    matchId,
    revision: Object.keys(state.processedCommands).length,
    phase: state.phase,
    table: {
      capacity: state.config.capacity,
      startMode: state.config.startMode,
      creatorId: state.config.creatorId,
      entryFee: state.config.entryFee,
      entryPercent: state.config.entryPercent,
      turnSeconds: tableTurnSecondsOrDefault(state.config.turnSeconds),
      startingChips: state.startingChips,
      entryChips: state.entryChips,
      ...(state.dynamicAnte ? { ante: {
        nextIncreaseAt: state.phase === 'in-progress' ? svaraNextAnteIncreaseAt(state.dynamicAnte) : null,
        changedAt: state.dynamicAnte.changes.at(-1)?.appliedAt ?? null,
      } } : {}),
    },
    seats: state.seats.map((playerId, index) => ({
      seatIndex: index,
      playerId,
      status: state.status[playerId]!,
      stack: state.stacks[playerId] ?? 0,
      isDealer: view.dealerId === playerId,
      isToAct: view.toAct === playerId,
      inRound: betting ? betting.participants.includes(playerId) : false,
      folded: betting ? betting.betting.folded.includes(playerId) : false,
      allIn: betting ? betting.betting.allIn.includes(playerId) : false,
      cardCount: withCards.get(playerId) ?? 0,
      roundContribution: betting ? betting.contributions[playerId] ?? 0 : 0,
      ...absenceField(state, playerId),
      // Етап 4: само новите правила (старите мачове — непроменена форма на мястото).
      ...(state.rulesVersion === 2 ? { botControlled: state.botControlled!.includes(playerId) } : {}),
    })),
    dealerId: view.dealerId,
    toActId: view.toAct,
    you: {
      playerId: viewerId,
      seatIndex,
      status: state.status[viewerId]!,
      looked: view.ownLooked,
      returnPending: state.pendingReturns?.includes(viewerId) ?? false,
      svaraDecision: round?.kind !== 'svara-joining' ? null : round.joiners.includes(viewerId) ? 'joined'
        : round.declined?.includes(viewerId) ? 'declined'
        : !round.closed && state.status[viewerId] === 'active' && state.stacks[viewerId]! >= round.fee &&
          !state.lockedPots.find((p) => p.potId === round.potId)?.eligible.includes(viewerId) ? 'undecided' : null,
      cards: view.ownCards ? [...view.ownCards] : null,
      handPoints: view.ownCards ? evaluateSvaraHand(view.ownCards.map(parseSvaraCardCode)).points : null,
      betting: options
        ? {
            canAct: options.canAct,
            fold: options.fold,
            noBet: options.noBet,
            call: options.call,
            bet: options.bet ? { min: options.bet.min, max: options.bet.max } : null,
            blindBet: options.blindBet ? { min: options.blindBet.min, max: options.blindBet.max } : null,
            allIn: options.allIn,
            lookRequired: options.lookRequired,
            stayBlind: options.stayBlind,
          }
        : null,
      revealChoice: round?.kind === 'reveal-choice' && round.winnerId === viewerId ? { canDecide: round.decision === 'pending' } : null,
      ...(state.rulesVersion === 2 ? { botControlled: state.botControlled!.includes(viewerId), exitForfeitsReward: svaraExitForfeitsReward(state, viewerId), commandContext: publicCommandContext(state) } : {}),
    },
    ...(state.rulesVersion === 2 ? { pause: publicPause(state) } : {}),
    round: publicRound(state),
    lockedPots: state.lockedPots.map((pot) => ({ potId: pot.potId, kind: pot.kind, amount: pot.amount, eligible: [...pot.eligible], isMain: pot.isMain, continuation: pot.continuation })),
    carriedTotal: view.carriedTotal,
    removedChips: state.removedChips,
    totalChips: state.totalChips,
    history: {
      totalRounds: state.history.length,
      showdownReveal: SVARA_SNAPSHOT_SHOWDOWN_REVEAL,
      recent: state.history.slice(-SVARA_SNAPSHOT_HISTORY_LIMIT).map((record) => publicHistoryRecord(record, state.seats)),
    },
    result: { finished: state.phase === 'finished', closed: state.phase === 'closed', winnerId: state.winnerId,
      aborted: state.finishReason === 'all-absent', reason: state.finishReason ?? null,
      message: state.finishReason === 'prolonged-absence' ? 'Победа поради продължително отсъствие на противниците'
        : state.finishReason === 'all-absent' ? 'Мачът е прекратен, защото всички играчи отсъстват' : null,
      ...(state.rulesVersion === 2 ? { leftPlayerId: state.finishReason === 'opponent-left' ? state.departures?.at(-1)?.playerId ?? null : null } : {}) },
  }
  deepFreeze(message)
  builtSnapshots.add(message)
  return message
}

/** Ключове, които никога не трябва да се появят в клиентско съобщение. */
export const SVARA_SNAPSHOT_FORBIDDEN_KEYS: readonly string[] = Object.freeze([
  'hands', 'shownHands', 'points', 'ledger', 'processedCommands', 'fingerprint', 'deck', 'random', 'createDeck',
  'pending', 'acted', 'raiseLocked', 'firstActor', 'order', 'voluntary', 'deadMoneyFrom', 'stacks', 'config',
  // Етап 3А (заместващи ботове): вътрешни полета на състоянието, които никога не се пращат на клиента.
  'botSeed', 'botStrategy', 'botControlled', 'botTurn', 'departures', 'decidedWinner',
])

/** Първият забранен ключ (или null) — вътрешният помощник на сериализацията; изнесен за целевите тестове. */
export function findSvaraForbiddenKey(value: unknown, path: string): string | null {
  if (!value || typeof value !== 'object') return null
  for (const key of Object.keys(value)) {
    // Етап 4: `botControlled` е публичен САМО като булева стойност (seats[], you); вътрешният му вид е списък от
    // идентификатори (state.botControlled) и остава забранен — така суровото състояние пак се хваща.
    const publicBoolean = key === 'botControlled' && typeof (value as Record<string, unknown>)[key] === 'boolean'
    if (!publicBoolean && SVARA_SNAPSHOT_FORBIDDEN_KEYS.includes(key)) return `${path}.${key}`
    const nested = findSvaraForbiddenKey((value as Record<string, unknown>)[key], `${path}.${key}`)
    if (nested) return nested
  }
  return null
}

/**
 * Единственият позволен път към клиента: приема само snapshot, построен от
 * `createSvaraMatchSnapshotMessage`, и повторно проверява за вътрешни ключове.
 * Суров engine state (или ръчно сглобен обект) се отказва.
 */
export function serializeSvaraSnapshotForClient(message: unknown): string {
  if (!message || typeof message !== 'object' || !builtSnapshots.has(message)) {
    throw new SvaraSnapshotAccessError('not-a-snapshot', 'only snapshots built by createSvaraMatchSnapshotMessage can be sent to clients')
  }
  const leaked = findSvaraForbiddenKey(message, 'snapshot')
  if (leaked) throw new SvaraSnapshotAccessError('not-a-snapshot', `snapshot contains internal key ${leaked}`)
  return JSON.stringify(message)
}

// ── Наблюдение („Гледай“; зрител) ──────────────────────────────────────────
// ОТДЕЛЕН snapshot със СТРОГО изброени публични полета — точно това, което
// всеки участник вижда за ДРУГИТЕ играчи: места, статуси, чипове, кой е на
// ход, залози/пот, публичните събития (вкл. картите, разкрити публично на
// масата) и резултата. Без `you`: без собствени карти, точки, опции за
// залагане, избор за разкриване или каквото и да е предназначено за участник.

export const SVARA_SPECTATOR_SNAPSHOT_MESSAGE_TYPE = 'svara_spectator_snapshot'

export type SvaraSpectatorSnapshotMessage = {
  type: typeof SVARA_SPECTATOR_SNAPSHOT_MESSAGE_TYPE
  protocolVersion: SvaraMatchSnapshotMessage['protocolVersion']
  matchId: string
  revision: number
  phase: SvaraMatchSnapshotMessage['phase']
  table: SvaraMatchSnapshotMessage['table']
  seats: SvaraMatchSnapshotMessage['seats']
  dealerId: SvaraMatchSnapshotMessage['dealerId']
  toActId: SvaraMatchSnapshotMessage['toActId']
  /** Етап 4 (само новите правила): общата пауза след напускане — публична, еднаква за всички. */
  pause?: SvaraMatchSnapshotMessage['pause']
  round: SvaraMatchSnapshotMessage['round']
  lockedPots: SvaraMatchSnapshotMessage['lockedPots']
  carriedTotal: SvaraMatchSnapshotMessage['carriedTotal']
  removedChips: SvaraMatchSnapshotMessage['removedChips']
  totalChips: SvaraMatchSnapshotMessage['totalChips']
  history: SvaraMatchSnapshotMessage['history']
  result: SvaraMatchSnapshotMessage['result']
}

const builtSpectatorSnapshots = new WeakSet<object>()

/**
 * Строи snapshot-а за зрителя. Публичните части са ЕДНАКВИ за всички
 * участници (не зависят от зрителя) — затова се вземат от проверения
 * участнически builder за първото място и се копират САМО изброените полета;
 * `you` (единственото лично поле) никога не се копира.
 */
export function createSvaraSpectatorSnapshotMessage(matchId: string, state: SvaraMatchState): SvaraSpectatorSnapshotMessage {
  const anchor = state.seats[0]
  if (typeof anchor !== 'string') throw new SvaraSnapshotAccessError('invalid-viewer', `${matchId} has no seats`)
  const full = createSvaraMatchSnapshotMessage(matchId, state, anchor)
  const message: SvaraSpectatorSnapshotMessage = {
    type: SVARA_SPECTATOR_SNAPSHOT_MESSAGE_TYPE,
    protocolVersion: full.protocolVersion,
    matchId: full.matchId,
    revision: full.revision,
    phase: full.phase,
    table: full.table,
    seats: full.seats,
    dealerId: full.dealerId,
    toActId: full.toActId,
    ...(full.pause !== undefined ? { pause: full.pause } : {}),
    round: full.round,
    lockedPots: full.lockedPots,
    carriedTotal: full.carriedTotal,
    removedChips: full.removedChips,
    totalChips: full.totalChips,
    history: full.history,
    result: full.result,
  }
  deepFreeze(message)
  builtSpectatorSnapshots.add(message)
  return message
}

/** Единственият път към зрителя: само построен spectator snapshot, без `you` и без вътрешни ключове. */
export function serializeSvaraSpectatorSnapshotForClient(message: unknown): SvaraSpectatorSnapshotMessage {
  if (!message || typeof message !== 'object' || !builtSpectatorSnapshots.has(message)) {
    throw new SvaraSnapshotAccessError('not-a-snapshot', 'only snapshots built by createSvaraSpectatorSnapshotMessage can be sent to spectators')
  }
  if ('you' in message) throw new SvaraSnapshotAccessError('not-a-snapshot', 'spectator snapshot must not contain you')
  const leaked = findSvaraForbiddenKey(message, 'spectator')
  if (leaked) throw new SvaraSnapshotAccessError('not-a-snapshot', `spectator snapshot contains internal key ${leaked}`)
  return message as SvaraSpectatorSnapshotMessage
}

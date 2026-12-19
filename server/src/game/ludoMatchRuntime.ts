import { safeInvokeTimingHook, type MainThreadTimingHook } from '../monitoring/mainThreadTimingMetrics.js'
import { randomInt } from 'node:crypto'
import type { LudoRoom } from './ludoRoomsStore.js'
import { reduceLudoGame } from './ludoEngine/ludoEngineReducer.js'
import { createLudoAuthoritativeInitialState } from './ludoEngine/ludoEngineState.js'
import type { LudoColor, LudoDiceValue, LudoGameState, LudoPieceSlot } from './ludoEngine/ludoEngineTypes.js'
import type { LudoEngineEvent } from './ludoEngine/ludoEngineEvents.js'
import { pickLudoBotMoveForState } from './ludoEngine/ludoBotPolicy.js'
import { DEFAULT_TABLE_TURN_SECONDS, isTableTurnSeconds, tableTurnMs, type TableTurnSeconds } from '../tables/tableTurnTime.js'

// Виж task-а "Ludo turn timeouts" — ROLL намален от 10s на 5s (MOVE остава
// 15s, непроменено). Единственият authoritative source of truth за реалния
// server-side turn deadline (scheduleDeadline() по-долу) — client-ovият
// mirror е LUDO_ROLL_TIMEOUT_MS/LUDO_MOVE_TIMEOUT_MS
// (src/app/games/ludo/orchestrator/ludoOrchestratorTypes.ts), числово
// синхронизиран, но физически отделна декларация (client/server са
// отделни TS проекти/bundles, established convention). Regression guard
// за числово разминаване между двете: server/scripts/checkLudoTurnTimeouts.ts.
export const LUDO_SERVER_ROLL_TIMEOUT_MS = 5_000
/** Срокът за избор на ход по подразбиране (стаи без избор и по-стари мачове). */
export const LUDO_SERVER_MOVE_TIMEOUT_MS = 15_000
export const LUDO_SERVER_BOT_THINK_DELAY_MS = 1_500
export const LUDO_FINISHED_MATCH_RETENTION_MS = 10_000

// Anti-bad-luck dice fairness (виж task-а "Ludo зар — anti-bad-luck") —
// per-color, server-authoritative. Всеки цвят пази собствена серия
// поредни хвърляния БЕЗ естествена/forced 6 (реални dice rolls, не
// "ходове" — виж applyRoll() по-долу, единственото call site, което
// консумира/обновява това state). НЕ живее в LudoGameState (engine rule
// state) — LudoGameState се spread-ва 1:1 в client protocol snapshot-а
// (виж index.ts::toLudoGameProtocolSnapshot, коментара за "Ludo е
// perfect-information игра, LudoGameState няма скрита информация"), а
// точно тази серия/target ТРЯБВА да остане скрита от клиента (задачата
// изисква "невидимо" anti-luck поведение, никакъв UI индикатор). Затова
// живее на Match ниво, като botControlledColors — persisted през СЪЩИЯ
// established LudoMatchSnapshot JSON blob механизъм (виж
// activeLudoMatchSnapshotStore.ts — генерично JSON.stringify на цялото
// persistable snapshot, никаква migration нужна), но изрично STRIPPED
// преди изпращане към клиента (toLudoGameProtocolSnapshot в index.ts).
export type LudoAntiLuckTarget = 6 | 7 | 8 | 9 | 10
export type LudoColorDiceLuckState = {
  // Брой ПОРЕДНИ реални dice rolls на този цвят от последната 6 (естествена
  // или forced) насам, БЕЗ да броим текущото/предстоящото хвърляне.
  consecutiveRollsWithoutSix: number
  // Избран ЕДНОКРАТНО (виж advanceLudoDiceLuckState) точно след 5-ото
  // поредно хвърляне без 6 — таен "deadline" roll номер (6-10), на който
  // резултатът задължително е 6, ако до него не е паднала естествена 6.
  antiLuckTarget: LudoAntiLuckTarget | null
}
// Partial (не Record<LudoColor,...>) — стар persisted snapshot (преди тази
// промяна) няма това поле изобщо; readLudoDiceLuckState() по-долу дефолтва
// липсващ цвят безопасно, без нужда от миграция/upfront популиране на
// всичките 4 цвята (само turnOrder цветовете на match-а реално стрелят).
export type LudoDiceLuckByColor = Partial<Record<LudoColor, LudoColorDiceLuckState>>

const LUDO_ANTI_LUCK_TARGETS: readonly LudoAntiLuckTarget[] = [6, 7, 8, 9, 10]

function createDefaultLudoColorDiceLuckState(): LudoColorDiceLuckState {
  return { consecutiveRollsWithoutSix: 0, antiLuckTarget: null }
}

function readLudoDiceLuckState(diceLuckByColor: LudoDiceLuckByColor, color: LudoColor): LudoColorDiceLuckState {
  return diceLuckByColor[color] ?? createDefaultLudoColorDiceLuckState()
}

// Решава РЕАЛНИЯ резултат на текущото хвърляне — единствената точка, в
// която "поредното хвърляне номер X от серията" среща вече избрания (ако
// има) antiLuckTarget. Rolls 1-5 (antiLuckTarget винаги null дотогава) и
// rolls между 6 и target-1 минават през rollNormalDie() непроменени —
// вероятностите НЕ се променят преди target-а (задачата, §"Не променяй
// вероятностите преди защитата").
function resolveLudoDieValue(luck: LudoColorDiceLuckState, rollNormalDie: () => LudoDiceValue): LudoDiceValue {
  const rollNumberInSeries = luck.consecutiveRollsWithoutSix + 1
  if (luck.antiLuckTarget !== null && rollNumberInSeries === luck.antiLuckTarget) return 6
  return rollNormalDie()
}

// Обновява серията СЛЕД като реалният резултат (natural ИЛИ forced 6) вече
// е известен — pure функция, никакъв RNG освен pickTarget() (извикан
// ТОЧНО веднъж, само в момента, в който петото поредно не-6 хвърляне
// приключва серията от нормални хвърляния). Всяка 6 (natural или forced)
// reset-ва без изключение (задачата §6).
function advanceLudoDiceLuckState(
  luck: LudoColorDiceLuckState,
  value: LudoDiceValue,
  pickTarget: () => LudoAntiLuckTarget,
): LudoColorDiceLuckState {
  if (value === 6) return createDefaultLudoColorDiceLuckState()
  const consecutiveRollsWithoutSix = luck.consecutiveRollsWithoutSix + 1
  const antiLuckTarget = luck.antiLuckTarget ?? (consecutiveRollsWithoutSix === 5 ? pickTarget() : null)
  return { consecutiveRollsWithoutSix, antiLuckTarget }
}

export type LudoMatchPlayer = {
  profileId: string
  displayName: string
  avatarUrl: string | null
  color: LudoColor
  connectionId: string
}

/**
 * Етап 3А: мач, започнал от ЗАКЛЮЧЕНА стая — профилите с право за сядане на
 * стаята (създателят + приелите покана). Тук само се пазят и възстановяват;
 * какво разрешават (напр. „Гледай“) решава index.ts. СЪРВЪРНО поле: в записа
 * на активния мач (оцелява рестарт), никога не стига до клиента (виж
 * toLudoGameProtocolSnapshot в index.ts). Не участва в играта и финансите.
 * Липсва → отключена стая или стар мач (досегашното поведение).
 */
export type LudoMatchRoomAccess = {
  locked: true
  authorizedProfileIds: string[]
}

export type LudoMatchSnapshot = {
  matchId: string
  ludoRoomId: string
  stake: number
  revision: number
  serverNow: number
  deadlineAt: number | null
  players: Array<Omit<LudoMatchPlayer, 'connectionId'>>
  state: LudoGameState
  events: readonly LudoEngineEvent[]
  botControlledColors: readonly LudoColor[]
  diceLuckByColor: LudoDiceLuckByColor
  /** Етап 3А — само при мач от заключена стая (виж LudoMatchRoomAccess). */
  roomAccess?: LudoMatchRoomAccess
  /**
   * Етап 3В: време за избор на ход (s) от стаята — постоянно за мача, пази се в
   * записа му. Само при избор, различен от 15 s; липсва → 15 s (стари мачове).
   * Не засяга зара (5 s) и закъснението на бота.
   */
  turnSeconds?: TableTurnSeconds
  /**
   * Етап 3В: за кой ход е deadlineAt — само при човешки избор на ход
   * (awaiting_move_selection). Пази се в записа, за да продължи СЪЩИЯТ срок
   * след рестарт (оставащото време); никога не стига до клиента (виж
   * toLudoGameProtocolSnapshot в index.ts). Липсва → досегашното поведение.
   */
  deadlineTurn?: LudoMatchDeadlineTurn
  /**
   * Етап 7: гласовата маса от стаята (общият voiceChatService) — същата в
   * чакалнята и в мача; в записа (оцелява рестарт). СЪРВЪРНО поле: не стига
   * до клиента в общия snapshot (виж toLudoGameProtocolSnapshot в index.ts) —
   * всеки участник с право на глас го получава отделно. Липсва → без глас.
   */
  voiceTableId?: string
  /**
   * Етап 9Д.3Г: САМО в записа на приключил мач — трайно задържано изплащане
   * (финансово несъответствие). Никога в паметта на runtime-а и никога към
   * клиента; задава се единствено от атомарното приключване/довършването.
   */
  settlementHold?: LudoSettlementHold
}

/** Етап 9Д.3Г: причини за трайно задържано изплащане (без автоматично плащане). */
export type LudoSettlementHoldReason = 'no_winner' | 'no_pot' | 'invalid_terms' | 'different_winner' | 'amount_mismatch' | 'multiple_payouts'
export type LudoSettlementHold = { reason: LudoSettlementHoldReason; heldAt: string }

/** Етап 7: гласовата маса от записан мач (повредена стойност → без глас). */
export function normalizePersistedLudoVoiceTableId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null
}

export type LudoMatchDeadlineTurn = {
  color: LudoColor
  turnPhase: 'awaiting_move_selection'
  turnVersion: number
}

/**
 * Етап 3В: записаният срок на човешкия ход след рестарт. Валиден само ако е
 * за същия ход (цвят, фаза, версия) — иначе null (досегашният пълен прозорец).
 */
export function readPersistedLudoMoveDeadline(
  persisted: { deadlineAt?: unknown; deadlineTurn?: unknown },
  state: Pick<LudoGameState, 'activeColor' | 'turnPhase' | 'turnVersion'>,
): number | null {
  const at = persisted.deadlineAt, turn = persisted.deadlineTurn as Partial<LudoMatchDeadlineTurn> | null | undefined
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) return null
  if (!turn || typeof turn !== 'object') return null
  return turn.color === state.activeColor && turn.turnPhase === 'awaiting_move_selection' && state.turnPhase === 'awaiting_move_selection'
    && turn.turnVersion === state.turnVersion ? at : null
}

/** Етап 3В: изборът на стаята за нейния мач (null — 15 s, без поле в записа). */
export function ludoTurnSecondsForRoom(room: Pick<LudoRoom, 'turnSeconds'>): TableTurnSeconds | null {
  return isTableTurnSeconds(room.turnSeconds) && room.turnSeconds !== DEFAULT_TABLE_TURN_SECONDS ? room.turnSeconds : null
}

/**
 * Етап 3В: изборът от записан мач. Липсва (стар мач / 15 s) → null; повредена
 * стойност → също null, т.е. досегашните 15 s, без да блокира възстановяването.
 */
export function normalizePersistedLudoTurnSeconds(value: unknown): TableTurnSeconds | null {
  return isTableTurnSeconds(value) && value !== DEFAULT_TABLE_TURN_SECONDS ? value : null
}

/** Етап 3В: срокът за избор на ход на конкретния мач (ms). */
export function ludoMoveTimeoutMs(match: Pick<LudoMatchSnapshot, 'turnSeconds'>): number {
  return match.turnSeconds !== undefined ? tableTurnMs(match.turnSeconds) : LUDO_SERVER_MOVE_TIMEOUT_MS
}

/** Етап 3А: правата от стаята за нейния мач (null — отключена стая). */
export function ludoRoomAccessForRoom(room: Pick<LudoRoom, 'locked' | 'authorizedProfileIds' | 'hostProfileId'>): LudoMatchRoomAccess | null {
  if (room.locked !== true) return null
  return { locked: true, authorizedProfileIds: [...new Set([room.hostProfileId, ...(room.authorizedProfileIds ?? [])])] }
}

/**
 * Етап 3А: правата от записан мач. Липсващо поле → null (стар мач или
 * отключена стая — досегашното поведение). Наличен, но повреден/невалиден
 * запис НЕ отваря мача: остава заключен само за участниците (fail closed).
 */
export function normalizePersistedLudoRoomAccess(value: unknown): LudoMatchRoomAccess | null {
  if (value === undefined) return null
  const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
  const ids = record?.authorizedProfileIds
  const valid = record !== null && record.locked === true && Array.isArray(ids) && ids.length <= 64
    && ids.every((id) => typeof id === 'string' && id.trim() !== '' && id.length <= 128)
  return { locked: true, authorizedProfileIds: valid ? [...new Set(ids as string[])] : [] }
}

export type LudoMatchFailure = {
  ok: false
  code: 'ludo_match_not_found' | 'ludo_match_not_participant' | 'ludo_match_not_turn' | 'ludo_match_stale_action' | 'ludo_match_action_rejected' | 'ludo_match_finished' | 'ludo_match_leave_unsupported' | 'ludo_match_unavailable'
  message: string
}

/**
 * Етап 9Д.3В — трайният запис на кандидат-състоянието (index.ts):
 *  'written'     — записан (или идентичен вече записан);
 *  'not_written' — ДОКАЗАНО незаписан (кандидатът се отхвърля);
 *  'unknown'     — неясен резултат (мачът се замразява до проверка).
 */
export type LudoPersistOutcome = 'written' | 'not_written' | 'unknown'
/** Проверка на трайното състояние за конкретния кандидат (само четене). */
export type LudoVerifyOutcome = 'written' | 'absent' | 'unknown'
export type LudoPersistenceEvent =
  | { kind: 'action_rejected'; matchId: string; action: string }
  | { kind: 'match_frozen'; matchId: string; action: string }
  | { kind: 'recovered'; matchId: string }
/** Таймери на runtime-а (тестовете подават собствен часовник). */
export type LudoRuntimeTimers = {
  set: (callback: () => void, delayMs: number) => unknown
  clear: (handle: unknown) => void
}
const UNAVAILABLE: LudoMatchFailure = { ok: false, code: 'ludo_match_unavailable', message: 'Действието не можа да бъде записано. Опитай отново след малко.' }
/** Етап 9Д.3В: интервали на системния повторен опит (един на мач), таван 15 s. */
export const LUDO_PERSIST_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000, 15_000]

// Резултат от computeInitialMatchData — цвят assignment (2-player рандом
// избор чрез randomTwoPlayerCreatorColor) + initial engine state, изчислени
// ЧИСТО (без никаква мутация на runtime state). Изложено публично като
// buildInitialMatch() (виж task spec §3 "КРИТИЧЕН START TRANSACTION") —
// caller-ът (attemptLudoRoomStart.ts) го извиква ТОЧНО ВЕДНЪЖ ПРЕДИ atomic
// debit транзакцията, персистира РЕЗУЛТАТА атомарно с debit-а, и подава
// СЪЩИЯ обект обратно на createMatch() по-долу — гарантира, че персистираният
// snapshot и реалният in-memory match виждат ЕДИН И СЪЩ (не два отделни
// random) резултат от randomTwoPlayerCreatorColor()/initialStateFactory.
export type LudoInitialMatchData = {
  players: Array<Omit<LudoMatchPlayer, 'connectionId'>>
  state: LudoGameState
}

type DeadlineToken = { at: number; color: LudoColor; turnPhase: LudoGameState['turnPhase']; turnVersion: number; botDelay: boolean }

/**
 * Етап 9Д.3В — кандидат-състояние: всичко, което едно действие променя.
 * Изчислява се БЕЗ да пипа активния мач (собствени Set-ове; state/events от
 * чистия reducer; diceLuckByColor се подменя, никога не се мени на място).
 */
type Candidate = {
  state: LudoGameState
  events: readonly LudoEngineEvent[]
  revision: number
  diceLuckByColor: LudoDiceLuckByColor
  botControlledColors: Set<LudoColor>
  pendingReclaims: Set<LudoColor>
  deadlineAt: number | null
  deadlineTurn: LudoMatchDeadlineTurn | undefined
  /** commit (нов срок) или публикуване без промяна на течащия срок. */
  resetDeadline: boolean
  /** Бъдещото членство: профил, чийто ангажимент се освобождава при приемане. */
  removeMembership?: string
}
type CandidateOrigin = 'user' | 'system' | 'control'

type Match = Omit<LudoMatchSnapshot, 'serverNow' | 'players' | 'events' | 'botControlledColors'> & {
  players: LudoMatchPlayer[]
  lastEvents: readonly LudoEngineEvent[]
  deadlineTimer: unknown | null
  finishedCleanupTimer: ReturnType<typeof setTimeout> | null
  botControlledColors: Set<LudoColor>
  pendingReclaims: Set<LudoColor>
  /** Етап 3А — мач от заключена стая (липсва → отключен). */
  roomAccess?: LudoMatchRoomAccess
  /**
   * Етап 3В: действието при изтичане на текущия срок (същото като на таймера).
   * Изпълнява се и синхронно, ако ход пристигне в/след срока, преди таймерът.
   */
  runDueDeadline: (() => void) | null
  /** Етап 9Д.3В: срокът, за който е зареден таймерът (проверка за приложимост). */
  deadlineToken: DeadlineToken | null
  /** Етап 9Д.3В: кандидат с НЕЯСЕН запис — мачът е замразен до проверка. */
  pending: { candidate: Candidate; snapshot: LudoMatchSnapshot; origin: CandidateOrigin; action: string } | null
  /** Етап 9Д.3В: изтекъл срок, чието системно действие още не е записано. */
  systemDue: boolean
  /** Етап 9Д.3В: незаписани намерения за контрол (прекъсване/връщане) — последното печели. */
  controlIntents: Map<LudoColor, 'bot' | 'human'>
  /** Етап 9Д.3В: единственият отложен опит на мача и поредният му номер. */
  retryTimer: unknown | null
  retryAttempt: number
}

type Options = {
  randomDie?: () => LudoDiceValue
  // Извиква се ЕДНОКРАТНО на серия (виж advanceLudoDiceLuckState) — отделен
  // injectable RNG hook от randomDie(), established convention за "рядко,
  // fairness-sensitive еднократен избор" (mirror-нато на
  // randomTwoPlayerCreatorColor по-долу, node:crypto randomInt default), за
  // да остане normalDie()-ят напълно недокоснат/непроменен за rolls 1-5 и
  // между 6 и target-1.
  randomAntiLuckTarget?: () => LudoAntiLuckTarget
  randomTwoPlayerCreatorColor?: () => LudoColor
  now?: () => number
  initialStateFactory?: (turnOrder: readonly LudoColor[]) => LudoGameState
  finishedMatchRetentionMs?: number
  /**
   * Публикуване на ВЕЧЕ ТРАЙНО ЗАПИСАНО и приложено състояние (broadcast,
   * уреждане на финала, прогрес и др.). Етап 9Д.3В: не пише snapshot-а.
   */
  onSnapshot: (match: LudoMatchSnapshot) => void
  /**
   * Етап 9Д.3В: трайният запис на кандидата — ЗАДЪЛЖИТЕЛНО условие за приемане
   * на всяко действие. Липсва → само в паметта (тестове/mock harness).
   */
  persist?: (snapshot: LudoMatchSnapshot) => LudoPersistOutcome
  /** Етап 9Д.3В: проверка на кандидат с неясен запис (само четене). */
  verify?: (snapshot: LudoMatchSnapshot) => LudoVerifyOutcome
  onPersistenceEvent?: (event: LudoPersistenceEvent) => void
  timers?: LudoRuntimeTimers
  retryDelaysMs?: readonly number[]
  // Optional diagnostic-only observer — извиква се ТОЧНО в момента, в който
  // scheduleFinishedCleanup() реално премахва match-а от runtime matches
  // Map-а (виж task-а "temporary 24h Ludo diagnostics" §1 OBSERVED CLEANUP).
  onMatchRemoved?: (match: Pick<LudoMatchSnapshot, 'matchId' | 'ludoRoomId' | 'revision' | 'state'>) => void
  // Phase 0B — monitoring-only: продължителност на main-thread timer
  // callback-ите (label: ludoDeadline | ludoFinishedCleanup).
  onTimerTiming?: MainThreadTimingHook
}

const ROOM_COLORS: readonly LudoColor[] = ['red', 'blue', 'green', 'yellow']
const CANONICAL_TURN_ORDER: readonly LudoColor[] = ['red', 'blue', 'yellow', 'green']
const OPPOSITE_COLOR: Readonly<Record<LudoColor, LudoColor>> = {
  red: 'yellow',
  yellow: 'red',
  blue: 'green',
  green: 'blue',
}

const realTimers: LudoRuntimeTimers = {
  set: (callback, delayMs) => { const handle = setTimeout(callback, delayMs); handle.unref?.(); return handle },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export function createLudoMatchRuntime(options: Options) {
  const matches = new Map<string, Match>()
  const profileToMatch = new Map<string, string>()
  const now = options.now ?? Date.now
  const finishedMatchRetentionMs = options.finishedMatchRetentionMs ?? LUDO_FINISHED_MATCH_RETENTION_MS
  const randomDie = options.randomDie ?? (() => (Math.floor(Math.random() * 6) + 1) as LudoDiceValue)
  const randomAntiLuckTarget = options.randomAntiLuckTarget ?? (() => LUDO_ANTI_LUCK_TARGETS[randomInt(LUDO_ANTI_LUCK_TARGETS.length)]!)
  const randomTwoPlayerCreatorColor = options.randomTwoPlayerCreatorColor ?? (() => ROOM_COLORS[randomInt(ROOM_COLORS.length)]!)
  const persist = options.persist ?? ((): LudoPersistOutcome => 'written')
  const verify = options.verify ?? ((): LudoVerifyOutcome => 'unknown')
  const timers = options.timers ?? realTimers
  const retryDelays = options.retryDelaysMs && options.retryDelaysMs.length > 0 ? options.retryDelaysMs : LUDO_PERSIST_RETRY_DELAYS_MS
  const emit = (event: LudoPersistenceEvent) => { try { options.onPersistenceEvent?.(event) } catch { /* диагностика */ } }

  type SnapshotSource = Pick<Match, 'revision' | 'deadlineAt' | 'deadlineTurn' | 'state' | 'diceLuckByColor'> & {
    botControlledColors: ReadonlySet<LudoColor>
    lastEvents: readonly LudoEngineEvent[]
  }
  function buildSnapshot(match: Match, source: SnapshotSource, includeEvents: boolean): LudoMatchSnapshot {
    return {
      matchId: match.matchId,
      ludoRoomId: match.ludoRoomId,
      stake: match.stake,
      revision: source.revision,
      serverNow: now(),
      deadlineAt: source.deadlineAt,
      players: match.players.map(({ connectionId: _connectionId, ...player }) => player),
      state: source.state,
      events: includeEvents ? source.lastEvents : [],
      botControlledColors: [...source.botControlledColors],
      diceLuckByColor: source.diceLuckByColor,
      ...(match.roomAccess ? { roomAccess: { locked: true as const, authorizedProfileIds: [...match.roomAccess.authorizedProfileIds] } } : {}),
      ...(match.turnSeconds !== undefined ? { turnSeconds: match.turnSeconds } : {}),
      ...(source.deadlineAt !== null && source.deadlineTurn ? { deadlineTurn: { ...source.deadlineTurn } } : {}),
      ...(match.voiceTableId !== undefined ? { voiceTableId: match.voiceTableId } : {}),
    }
  }
  const snapshot = (match: Match, includeEvents = true): LudoMatchSnapshot => buildSnapshot(match, match, includeEvents)
  const candidateSnapshot = (match: Match, candidate: Candidate): LudoMatchSnapshot => buildSnapshot(match, {
    revision: candidate.revision, deadlineAt: candidate.deadlineAt, deadlineTurn: candidate.deadlineTurn, state: candidate.state,
    diceLuckByColor: candidate.diceLuckByColor, botControlledColors: candidate.botControlledColors, lastEvents: candidate.events,
  }, true)

  /**
   * Срокът за дадено състояние — ЧИСТО изчисление (досегашната логика на
   * scheduleDeadline). resumeAt (Етап 3В) — записан абсолютен срок на СЪЩИЯ
   * човешки ход след рестарт; само за човешки избор на ход.
   */
  function planDeadline(match: Match, state: LudoGameState, botsIn: ReadonlySet<LudoColor>, reclaimsIn: ReadonlySet<LudoColor>, resumeAt: number | null = null) {
    const bots = new Set(botsIn)
    const reclaims = new Set(reclaimsIn)
    if (state.status === 'finished') return { deadlineAt: null, deadlineTurn: undefined, bots, reclaims }
    if (state.turnPhase === 'waiting_for_roll' && reclaims.has(state.activeColor)) {
      reclaims.delete(state.activeColor)
      bots.delete(state.activeColor)
    }
    const isBotControlled = bots.has(state.activeColor)
    const delay = isBotControlled && (state.turnPhase === 'waiting_for_roll' || state.turnPhase === 'awaiting_move_selection')
      ? LUDO_SERVER_BOT_THINK_DELAY_MS
      : state.turnPhase === 'waiting_for_roll'
        ? LUDO_SERVER_ROLL_TIMEOUT_MS
        : state.turnPhase === 'awaiting_move_selection'
          ? ludoMoveTimeoutMs(match)
          : null
    const isHumanMoveSelection = !isBotControlled && state.turnPhase === 'awaiting_move_selection'
    const deadlineAt = delay === null
      ? null
      : isHumanMoveSelection && resumeAt !== null ? Math.min(resumeAt, now() + delay) : now() + delay
    const deadlineTurn: LudoMatchDeadlineTurn | undefined = deadlineAt !== null && isHumanMoveSelection
      ? { color: state.activeColor, turnPhase: 'awaiting_move_selection', turnVersion: state.turnVersion }
      : undefined
    return { deadlineAt, deadlineTurn, bots, reclaims }
  }

  function tokenIsCurrent(match: Match): boolean {
    const token = match.deadlineToken
    if (!token || match.state.status === 'finished') return false
    if (match.deadlineAt !== token.at || match.state.activeColor !== token.color || match.state.turnPhase !== token.turnPhase || match.state.turnVersion !== token.turnVersion) return false
    return !(token.botDelay && !match.botControlledColors.has(match.state.activeColor))
  }

  /** Зарежда таймера за ВЕЧЕ ПРИЛОЖЕНИЯ срок на мача. */
  function armDeadline(match: Match): void {
    if (match.deadlineTimer !== null) timers.clear(match.deadlineTimer)
    match.deadlineTimer = null
    match.runDueDeadline = null
    match.deadlineToken = null
    if (match.state.status === 'finished' || match.deadlineAt === null) return
    const phase = match.state.turnPhase
    const token: DeadlineToken = {
      at: match.deadlineAt, color: match.state.activeColor, turnPhase: phase, turnVersion: match.state.turnVersion,
      botDelay: match.botControlledColors.has(match.state.activeColor) && (phase === 'waiting_for_roll' || phase === 'awaiting_move_selection'),
    }
    match.deadlineToken = token
    scheduleDeadlineTimer(match, token)
    match.runDueDeadline = () => { runSystemTurn(match) }
  }

  /**
   * Един таймер за ТОЧНО този срок (token) за остатъка до `token.at` (абсолютният срок не се променя).
   * Остарял таймер — вече подменен таймер или сменен срок (друг token) — не прави нищо и НЕ пипа текущия
   * (`match.deadlineTimer` се нулира само от таймера, който още е текущият). Таймерът на Node понякога се
   * задейства 1 ms ПРЕДИ `now()` да достигне срока: тогава `runSystemTurn` насрочва същия срок наново
   * за остатъка (виж там), вместо да го изпусне.
   */
  function scheduleDeadlineTimer(match: Match, token: DeadlineToken): void {
    let handle: unknown = null
    handle = timers.set(() => {
      if (match.deadlineTimer !== handle || match.deadlineToken !== token) return
      match.deadlineTimer = null
      const timerStartedAt = performance.now()
      try {
        if (matches.get(match.matchId) === match && tokenIsCurrent(match)) runSystemTurn(match)
      } finally {
        safeInvokeTimingHook(options.onTimerTiming, 'ludoDeadline', performance.now() - timerStartedAt)
      }
    }, Math.max(0, token.at - now()))
    match.deadlineTimer = handle
  }

  function scheduleFinishedCleanup(match: Match): void {
    if (match.state.status !== 'finished' || match.finishedCleanupTimer) return
    match.finishedCleanupTimer = setTimeout(() => {
      const timerStartedAt = performance.now()
      try {
        runFinishedCleanup()
      } finally {
        safeInvokeTimingHook(options.onTimerTiming, 'ludoFinishedCleanup', performance.now() - timerStartedAt)
      }
    }, finishedMatchRetentionMs)
    match.finishedCleanupTimer.unref()

    function runFinishedCleanup(): void {
      if (matches.get(match.matchId) !== match || match.state.status !== 'finished') return
      matches.delete(match.matchId)
      match.players.forEach((player) => {
        if (profileToMatch.get(player.profileId) === match.matchId) profileToMatch.delete(player.profileId)
      })
      match.finishedCleanupTimer = null
      if (match.retryTimer !== null) { timers.clear(match.retryTimer); match.retryTimer = null }
      // Diagnostic-only, СЛЕД реалния delete — виж onMatchRemoved doc
      // коментара в Options. try/catch defense-in-depth — observer failure
      // никога не бива да остави match-а в неопределено runtime състояние тук.
      try {
        options.onMatchRemoved?.({
          matchId: match.matchId,
          ludoRoomId: match.ludoRoomId,
          revision: match.revision,
          state: match.state,
        })
      } catch {
        // изолирано
      }
    }
  }

  // ─── Етап 9Д.3В: кандидат → траен запис → RAM → публикуване ───────────────

  function commitCandidate(
    match: Match, state: LudoGameState, events: readonly LudoEngineEvent[],
    overrides: { diceLuckByColor?: LudoDiceLuckByColor; bots?: ReadonlySet<LudoColor>; reclaims?: ReadonlySet<LudoColor>; removeMembership?: string } = {},
  ): Candidate {
    const plan = planDeadline(match, state, overrides.bots ?? match.botControlledColors, overrides.reclaims ?? match.pendingReclaims)
    return {
      state, events, revision: match.revision + 1,
      diceLuckByColor: overrides.diceLuckByColor ?? match.diceLuckByColor,
      botControlledColors: plan.bots, pendingReclaims: plan.reclaims,
      deadlineAt: plan.deadlineAt, deadlineTurn: plan.deadlineTurn, resetDeadline: true,
      ...(overrides.removeMembership !== undefined ? { removeMembership: overrides.removeMembership } : {}),
    }
  }

  /** Без промяна на течащия срок (огледало на досегашния publishOrchestrationChange). */
  function publishCandidate(
    match: Match, state: LudoGameState, events: readonly LudoEngineEvent[],
    overrides: { bots?: ReadonlySet<LudoColor>; reclaims?: ReadonlySet<LudoColor>; removeMembership?: string } = {},
  ): Candidate {
    return {
      state, events, revision: match.revision + 1, diceLuckByColor: match.diceLuckByColor,
      botControlledColors: new Set(overrides.bots ?? match.botControlledColors),
      pendingReclaims: new Set(overrides.reclaims ?? match.pendingReclaims),
      deadlineAt: match.deadlineAt, deadlineTurn: match.deadlineTurn, resetDeadline: false,
      ...(overrides.removeMembership !== undefined ? { removeMembership: overrides.removeMembership } : {}),
    }
  }

  /** Прилага ВЕЧЕ ТРАЙНО ЗАПИСАН кандидат: RAM, revision, таймери, членство, публикуване. */
  function applyCandidate(match: Match, candidate: Candidate): void {
    match.state = candidate.state
    match.lastEvents = candidate.events
    match.revision = candidate.revision
    match.diceLuckByColor = candidate.diceLuckByColor
    match.botControlledColors = new Set(candidate.botControlledColors)
    match.pendingReclaims = new Set(candidate.pendingReclaims)
    if (candidate.removeMembership !== undefined && profileToMatch.get(candidate.removeMembership) === match.matchId) {
      profileToMatch.delete(candidate.removeMembership)
    }
    if (candidate.resetDeadline) {
      match.deadlineAt = candidate.deadlineAt
      match.deadlineTurn = candidate.deadlineTurn
      armDeadline(match)
    }
    options.onSnapshot(snapshot(match))
    scheduleFinishedCleanup(match)
  }

  type ApplyResult = 'applied' | 'rejected' | 'frozen'
  function tryApply(match: Match, candidate: Candidate, origin: CandidateOrigin, action: string): ApplyResult {
    if (match.pending !== null) return 'frozen'
    const persisted = candidateSnapshot(match, candidate)
    const outcome = persist(persisted)
    if (outcome === 'written') {
      applyCandidate(match, candidate)
      return 'applied'
    }
    if (outcome === 'not_written') {
      emit({ kind: 'action_rejected', matchId: match.matchId, action })
      return 'rejected'
    }
    // Неясен резултат: СЪЩИЯТ кандидат се пази за проверка; нищо не се
    // прилага и не се публикува; нови игрови мутации се отказват.
    match.pending = { candidate, snapshot: persisted, origin, action }
    emit({ kind: 'match_frozen', matchId: match.matchId, action })
    scheduleRetry(match)
    return 'frozen'
  }

  function advanceCompletedTurn(state: LudoGameState, events: readonly LudoEngineEvent[]): { state: LudoGameState; events: readonly LudoEngineEvent[] } {
    if (state.status === 'finished' || state.turnPhase !== 'turn_complete') return { state, events }
    const advanced = reduceLudoGame(state, { type: 'TURN_ADVANCED', color: state.activeColor, expectedTurnVersion: state.turnVersion })
    return { state: advanced.state, events: [...events, ...advanced.events] }
  }

  function rollCandidate(match: Match): Candidate | null {
    const started = reduceLudoGame(match.state, {
      type: 'ROLL_STARTED', color: match.state.activeColor, expectedTurnVersion: match.state.turnVersion,
    })
    if (started.state === match.state) return null
    // Anti-bad-luck (виж doc коментара на LudoColorDiceLuckState в началото
    // на файла) — единственото място, което произвежда реален dice roll.
    // Етап 9Д.3В: серията се обновява в КАНДИДАТА; активният мач се променя
    // едва след трайния запис (отхвърлен кандидат не оставя следа).
    const rollingColor = started.state.activeColor
    const luckBeforeRoll = readLudoDiceLuckState(match.diceLuckByColor, rollingColor)
    const dieValue = resolveLudoDieValue(luckBeforeRoll, randomDie)
    const diceLuckByColor = {
      ...match.diceLuckByColor,
      [rollingColor]: advanceLudoDiceLuckState(luckBeforeRoll, dieValue, randomAntiLuckTarget),
    }
    const resolved = reduceLudoGame(started.state, {
      type: 'ROLL_RESOLVED', color: rollingColor, expectedTurnVersion: started.state.turnVersion, value: dieValue,
    })
    const final = advanceCompletedTurn(resolved.state, resolved.events)
    return commitCandidate(match, final.state, final.events, { diceLuckByColor })
  }

  function moveCandidate(match: Match, slot: LudoPieceSlot, precedingEvents: readonly LudoEngineEvent[] = [], bots?: ReadonlySet<LudoColor>): Candidate | null {
    const moved = reduceLudoGame(match.state, {
      type: 'MOVE_REQUESTED', color: match.state.activeColor, expectedTurnVersion: match.state.turnVersion, slot,
    })
    if (moved.state === match.state) return null
    const final = advanceCompletedTurn(moved.state, [...precedingEvents, ...moved.events])
    return commitCandidate(match, final.state, final.events, bots ? { bots } : {})
  }

  /**
   * Системно действие за текущия срок (таймер, бот, автоматичен ход). true —
   * няма какво да се прави или е приложено; false — не е записано (мачът
   * чака повторен опит, а човешките ходове се отказват — „срокът печели“).
   */
  function runSystemTurn(match: Match): boolean {
    if (match.pending !== null) {
      match.systemDue = true
      scheduleRetry(match)
      return false
    }
    if (!tokenIsCurrent(match)) {
      match.systemDue = false
      return true
    }
    const token = match.deadlineToken!
    if (now() < token.at) {
      // Таймерът се е задействал преди срокът да е настъпил (1 ms рано е достатъчно): срокът е ВАЛИДЕН и не е изтекъл —
      // не се изпуска (иначе мачът остава без таймер), а се насрочва наново същият срок за остатъка. Без втори таймер.
      match.systemDue = false
      if (match.deadlineTimer !== null) timers.clear(match.deadlineTimer)
      scheduleDeadlineTimer(match, token)
      return true
    }
    let candidate: Candidate | null = null
    if (match.state.turnPhase === 'waiting_for_roll') candidate = rollCandidate(match)
    else if (match.state.turnPhase === 'awaiting_move_selection') {
      const move = pickLudoBotMoveForState(match.state)
      if (move) {
        const takeoverEvents: LudoEngineEvent[] = []
        const bots = new Set(match.botControlledColors)
        if (!token.botDelay) {
          bots.add(match.state.activeColor)
          takeoverEvents.push({ type: 'bot_takeover_started', color: match.state.activeColor })
        }
        candidate = moveCandidate(match, move.slot, takeoverEvents, bots)
      }
    }
    if (candidate === null) {
      match.systemDue = false
      return true
    }
    const result = tryApply(match, candidate, 'system', `system:${token.turnPhase}`)
    if (result === 'applied') {
      match.systemDue = false
      return true
    }
    match.systemDue = true
    scheduleRetry(match)
    return false
  }

  /** Незаписаните намерения за контрол → един кандидат (последното намерение печели). */
  function applyControlIntents(match: Match): ApplyResult | 'noop' {
    if (match.pending !== null) return 'frozen'
    const bots = new Set(match.botControlledColors)
    const reclaims = new Set(match.pendingReclaims)
    const events: LudoEngineEvent[] = []
    for (const [color, intent] of match.controlIntents) {
      if (intent === 'bot' && !bots.has(color) && match.state.status !== 'finished' && !match.state.leftColors.includes(color)) {
        bots.add(color)
        events.push({ type: 'bot_takeover_started', color })
      } else if (intent === 'human' && bots.has(color)) {
        reclaims.delete(color)
        bots.delete(color)
        events.push({ type: 'human_control_resumed', color })
      }
    }
    if (events.length === 0) {
      match.controlIntents.clear()
      return 'noop'
    }
    const affectsActive = events.some((event) => 'color' in event && event.color === match.state.activeColor)
    const candidate = affectsActive
      ? commitCandidate(match, match.state, events, { bots, reclaims })
      : publishCandidate(match, match.state, events, { bots, reclaims })
    const result = tryApply(match, candidate, 'control', 'control')
    if (result === 'applied') match.controlIntents.clear()
    return result
  }

  function scheduleRetry(match: Match): void {
    if (match.retryTimer !== null) return // най-много един чакащ опит на мач
    const delay = retryDelays[Math.min(match.retryAttempt, retryDelays.length - 1)]!
    match.retryAttempt += 1
    match.retryTimer = timers.set(() => {
      match.retryTimer = null
      if (matches.get(match.matchId) === match) retryTick(match)
    }, delay)
  }

  function retryTick(match: Match): void {
    if (match.pending !== null) {
      const pending = match.pending
      const outcome = verify(pending.snapshot)
      if (outcome === 'written') {
        // Записан — прилага се ТОЧНО веднъж (същият кандидат, без нов зар/ход).
        match.pending = null
        applyCandidate(match, pending.candidate)
        if (pending.origin === 'system') match.systemDue = false
      } else if (outcome === 'absent') {
        // Доказано незаписан — действието е отказано (системното ще се повтори).
        match.pending = null
        emit({ kind: 'action_rejected', matchId: match.matchId, action: pending.action })
      } else {
        scheduleRetry(match)
        return
      }
    }
    if (match.systemDue) runSystemTurn(match)
    if (match.pending === null && !match.systemDue && match.controlIntents.size > 0) {
      const result = applyControlIntents(match)
      if (result === 'rejected' || result === 'frozen') scheduleRetry(match)
    }
    if (match.pending === null && !match.systemDue && match.controlIntents.size === 0) {
      if (match.retryAttempt > 0) emit({ kind: 'recovered', matchId: match.matchId })
      match.retryAttempt = 0
    } else {
      scheduleRetry(match)
    }
  }

  function validate(matchId: string, profileId: string, expectedRevision: number): { match: Match; player: LudoMatchPlayer } | LudoMatchFailure {
    const match = matches.get(matchId)
    if (!match) return { ok: false, code: 'ludo_match_not_found', message: 'Ludo играта не беше намерена.' }
    if (match.state.status === 'finished') return { ok: false, code: 'ludo_match_finished', message: 'Ludo играта вече е приключила.' }
    const player = match.players.find((item) => item.profileId === profileId)
    if (!player) return { ok: false, code: 'ludo_match_not_participant', message: 'Не участваш в тази Ludo игра.' }
    // Етап 9Д.3В: неясен запис — никакви нови мутации до проверката.
    if (match.pending !== null) return UNAVAILABLE
    // Етап 3В + 9Д.3В: срокът печели. Изтекъл срок (или вече изтекъл, чието
    // системно действие още не е записано) първо прилага системното действие;
    // ако то не може да се запише — човешкият ход се отказва.
    if (match.systemDue || (match.runDueDeadline && match.deadlineAt !== null && now() >= match.deadlineAt)) {
      if (!runSystemTurn(match)) return UNAVAILABLE
      if ((match.state.status as string) === 'finished') return { ok: false, code: 'ludo_match_finished', message: 'Ludo играта вече е приключила.' }
    }
    if (expectedRevision !== match.revision) return { ok: false, code: 'ludo_match_stale_action', message: 'Играта вече е обновена.' }
    if (player.color !== match.state.activeColor) return { ok: false, code: 'ludo_match_not_turn', message: 'Не е твоят ред.' }
    return { match, player }
  }

  function userResult(result: ApplyResult): { ok: true } | LudoMatchFailure {
    return result === 'applied' ? { ok: true } : UNAVAILABLE
  }

  // Чисто изчисление (виж LudoInitialMatchData doc коментара по-горе) — НЕ
  // мутира matches/profileToMatch, safe за извикване ПРЕДИ реалния match да
  // бъде persisted/създаден (atomic-start transaction, виж task spec §3).
  function computeInitialMatchData(room: LudoRoom, matchId: string): LudoInitialMatchData {
    void matchId // резервирано за бъдещ per-match deterministic seeding, засега color assignment-ът не зависи от matchId
    const creatorColor = room.playerCount === 2 ? randomTwoPlayerCreatorColor() : null
    const assigned = room.players.map((player, index) => ({
      ...player,
      color: creatorColor === null
        ? ROOM_COLORS[index]!
        : player.profileId === room.hostProfileId
          ? creatorColor
          : OPPOSITE_COLOR[creatorColor],
    }))
    const turnOrder = creatorColor === null
      ? CANONICAL_TURN_ORDER.filter((color) => assigned.some((player) => player.color === color))
      : [creatorColor, OPPOSITE_COLOR[creatorColor]]
    const state = options.initialStateFactory?.(turnOrder) ?? createLudoAuthoritativeInitialState(turnOrder)
    const players = assigned.map(({ connectionId: _connectionId, ...rest }) => rest)
    return { players, state }
  }

  function newMatch(base: Pick<Match, 'matchId' | 'ludoRoomId' | 'stake' | 'revision' | 'players' | 'state' | 'diceLuckByColor' | 'botControlledColors'>): Match {
    return {
      ...base,
      deadlineAt: null, lastEvents: [], deadlineTimer: null, finishedCleanupTimer: null,
      pendingReclaims: new Set(), runDueDeadline: null, deadlineToken: null,
      pending: null, systemDue: false, controlIntents: new Map(), retryTimer: null, retryAttempt: 0,
    }
  }

  function createMatch(room: LudoRoom, matchId: string, precomputed?: LudoInitialMatchData): LudoMatchSnapshot {
    // precomputed идва от attemptLudoRoomStart.ts, вече persisted-нат
    // атомарно с debit-а — тук НЕ бива да се преизчислява.
    const data = precomputed ?? computeInitialMatchData(room, matchId)
    const assigned: LudoMatchPlayer[] = room.players.map((roomPlayer) => {
      const colorInfo = data.players.find((player) => player.profileId === roomPlayer.profileId)!
      return { ...roomPlayer, color: colorInfo.color }
    })
    // matchId се генерира отвън (attemptLudoRoomStart.ts) — същият id е scope
    // на атомарното удържане на входовете.
    const match = newMatch({ matchId, ludoRoomId: room.id, stake: room.stake, revision: 0, players: assigned, state: data.state, diceLuckByColor: {}, botControlledColors: new Set() })
    const roomAccess = ludoRoomAccessForRoom(room)
    if (roomAccess !== null) match.roomAccess = roomAccess
    const turnSeconds = ludoTurnSecondsForRoom(room)
    if (turnSeconds !== null) match.turnSeconds = turnSeconds
    if (room.voiceTableId !== undefined) match.voiceTableId = room.voiceTableId
    const plan = planDeadline(match, match.state, match.botControlledColors, match.pendingReclaims)
    match.deadlineAt = plan.deadlineAt
    match.deadlineTurn = plan.deadlineTurn
    // Етап 9Д.3В: мачът ВЕЧЕ е траен (revision 0 от стартовата транзакция);
    // тук се допълват само метаданните на срока (същата revision) — грешка не
    // спира мача (срокът на зара не се възстановява от записа).
    try { persist(snapshot(match, false)) } catch { /* метаданни на срока */ }
    matches.set(match.matchId, match)
    assigned.forEach((player) => profileToMatch.set(player.profileId, match.matchId))
    armDeadline(match)
    const initial = snapshot(match, false)
    options.onSnapshot(initial)
    return initial
  }

  // Boot recovery — възстановява мача от persisted snapshot без нова
  // случайност/удържане и без запис (точно това е заредено от базата).
  // Човешкият избор на ход продължава с ОСТАВАЩОТО време (Етап 3В).
  function restoreMatch(persisted: LudoMatchSnapshot): void {
    if (matches.has(persisted.matchId)) return
    const players: LudoMatchPlayer[] = persisted.players.map((player) => ({
      ...player,
      // Никога не наследявай stale WebSocket connection id след restart —
      // reconnect() го презаписва при следващия ludo_game_state_request.
      connectionId: '',
    }))
    const match = newMatch({
      matchId: persisted.matchId, ludoRoomId: persisted.ludoRoomId, stake: persisted.stake, revision: persisted.revision,
      players, state: persisted.state,
      // Backward compatibility — стар snapshot без поле → празна серия.
      diceLuckByColor: persisted.diceLuckByColor ?? {},
      botControlledColors: new Set(persisted.botControlledColors),
    })
    const roomAccess = normalizePersistedLudoRoomAccess((persisted as { roomAccess?: unknown }).roomAccess)
    if (roomAccess !== null) match.roomAccess = roomAccess
    const turnSeconds = normalizePersistedLudoTurnSeconds((persisted as { turnSeconds?: unknown }).turnSeconds)
    if (turnSeconds !== null) match.turnSeconds = turnSeconds
    const voiceTableId = normalizePersistedLudoVoiceTableId((persisted as { voiceTableId?: unknown }).voiceTableId)
    if (voiceTableId !== null) match.voiceTableId = voiceTableId
    matches.set(match.matchId, match)
    // Explicit-forfeit-нал profile НЕ влиза в profileToMatch след restore.
    players
      .filter((player) => !persisted.state.leftColors.includes(player.color))
      .forEach((player) => profileToMatch.set(player.profileId, match.matchId))
    const plan = planDeadline(match, match.state, match.botControlledColors, match.pendingReclaims, readPersistedLudoMoveDeadline(persisted, match.state))
    match.deadlineAt = plan.deadlineAt
    match.deadlineTurn = plan.deadlineTurn
    match.botControlledColors = plan.bots
    match.pendingReclaims = plan.reclaims
    armDeadline(match)
    scheduleFinishedCleanup(match)
  }

  return {
    createMatch,
    buildInitialMatch: computeInitialMatchData,
    restoreMatch,
    requestState(profileId: string): LudoMatchSnapshot | null {
      const matchId = profileToMatch.get(profileId)
      const match = matchId ? matches.get(matchId) : null
      return match ? snapshot(match, false) : null
    },
    reconnect(profileId: string, connectionId: string): LudoMatchSnapshot | null {
      const matchId = profileToMatch.get(profileId)
      const match = matchId ? matches.get(matchId) : null
      const player = match?.players.find((item) => item.profileId === profileId)
      if (!match || !player) return null
      player.connectionId = connectionId
      return snapshot(match, false)
    },
    disconnect(profileId: string, connectionId: string): void {
      const matchId = profileToMatch.get(profileId)
      const match = matchId ? matches.get(matchId) : null
      const player = match?.players.find((item) => item.profileId === profileId)
      if (!match || !player || player.connectionId !== connectionId || match.state.status === 'finished') return
      if (match.botControlledColors.has(player.color) && match.controlIntents.get(player.color) !== 'human') return
      // Етап 9Д.3В: намерение → кандидат → запис; при неуспех — отложен опит
      // (най-новото намерение печели: по-късно връщане на контрола го отменя).
      match.controlIntents.set(player.color, 'bot')
      const result = applyControlIntents(match)
      if (result === 'rejected' || result === 'frozen') scheduleRetry(match)
    },
    roll(matchId: string, profileId: string, expectedRevision: number): { ok: true } | LudoMatchFailure {
      const validated = validate(matchId, profileId, expectedRevision)
      if ('ok' in validated) return validated
      const candidate = rollCandidate(validated.match)
      if (candidate === null) return { ok: false, code: 'ludo_match_action_rejected', message: 'Зарът не може да бъде хвърлен сега.' }
      return userResult(tryApply(validated.match, candidate, 'user', 'roll'))
    },
    move(matchId: string, profileId: string, expectedRevision: number, slot: LudoPieceSlot): { ok: true } | LudoMatchFailure {
      const validated = validate(matchId, profileId, expectedRevision)
      if ('ok' in validated) return validated
      const candidate = moveCandidate(validated.match, slot)
      if (candidate === null) return { ok: false, code: 'ludo_match_action_rejected', message: 'Тази пионка няма валиден ход.' }
      return userResult(tryApply(validated.match, candidate, 'user', 'move'))
    },
    reclaim(matchId: string, profileId: string, expectedRevision: number): { ok: true } | LudoMatchFailure {
      const match = matches.get(matchId)
      if (!match) return { ok: false, code: 'ludo_match_not_found', message: 'Ludo играта не беше намерена.' }
      const player = match.players.find((item) => item.profileId === profileId)
      if (!player) return { ok: false, code: 'ludo_match_not_participant', message: 'Не участваш в тази Ludo игра.' }
      void expectedRevision
      // Етап 9Д.3В: след трайния финал контролът няма значение — без нов запис.
      if (match.state.status === 'finished') return { ok: true }
      if (!match.botControlledColors.has(player.color) && match.controlIntents.get(player.color) !== 'bot') {
        match.controlIntents.delete(player.color)
        return { ok: true }
      }
      match.controlIntents.set(player.color, 'human')
      const result = applyControlIntents(match)
      if (result === 'applied' || result === 'noop') return { ok: true }
      // Намерението остава за отложения опит; действието не е потвърдено.
      scheduleRetry(match)
      return UNAVAILABLE
    },
    // Explicit "Изход" forfeit — за всеки playerCount. Temporary disconnect/
    // reconnect/reclaim е отделен lifecycle.
    leave(matchId: string, profileId: string): { ok: true } | LudoMatchFailure {
      const match = matches.get(matchId)
      if (!match) return { ok: false, code: 'ludo_match_not_found', message: 'Ludo играта не беше намерена.' }
      const leavingPlayer = match.players.find((player) => player.profileId === profileId)
      if (!leavingPlayer) return { ok: false, code: 'ludo_match_not_participant', message: 'Не участваш в тази Ludo игра.' }

      // Пост-финал потвърждение — финалът вече е ТРАЕН (прилага се само след
      // запис), затова освобождаването тук е само в паметта.
      if (match.state.status === 'finished') {
        profileToMatch.delete(profileId)
        match.players = match.players.filter((player) => player.profileId !== profileId)
        match.pendingReclaims.delete(leavingPlayer.color)
        match.botControlledColors.delete(leavingPlayer.color)
        if (match.players.length === 0) {
          if (match.finishedCleanupTimer) clearTimeout(match.finishedCleanupTimer)
          if (match.retryTimer !== null) { timers.clear(match.retryTimer); match.retryTimer = null }
          matches.delete(matchId)
        }
        return { ok: true }
      }

      // Идемпотентност — вече отказан (трайно записан): освобождаването е безопасно.
      if (match.state.leftColors.includes(leavingPlayer.color)) {
        profileToMatch.delete(profileId)
        return { ok: true }
      }
      if (match.pending !== null) return UNAVAILABLE

      // Canonical forfeit в reducer-а. Етап 9Д.3В: бъдещото членство е в
      // кандидата — ангажиментът се освобождава САМО след трайния запис.
      const result = reduceLudoGame(match.state, { type: 'PLAYER_FORFEITED', color: leavingPlayer.color })
      const bots = new Set(match.botControlledColors)
      const reclaims = new Set(match.pendingReclaims)
      bots.delete(leavingPlayer.color)
      reclaims.delete(leavingPlayer.color)
      const affectsActiveTurnOrDeadline =
        result.state.activeColor !== match.state.activeColor || result.state.status === 'finished'
      const candidate = affectsActiveTurnOrDeadline
        ? commitCandidate(match, result.state, result.events, { bots, reclaims, removeMembership: profileId })
        : publishCandidate(match, result.state, result.events, { bots, reclaims, removeMembership: profileId })
      const applied = tryApply(match, candidate, 'user', 'leave')
      if (applied === 'applied') match.controlIntents.delete(leavingPlayer.color)
      return userResult(applied)
    },
    getMatch: (matchId: string) => matches.get(matchId),
    snapshotForMatch: (matchId: string, includeEvents = false) => {
      const match = matches.get(matchId)
      return match ? snapshot(match, includeEvents) : null
    },
    /** Етап 9Д.3В: състояние на трайността (за наблюдение/тестове). */
    getPersistenceState: (matchId: string) => {
      const match = matches.get(matchId)
      return match ? { frozen: match.pending !== null, systemDue: match.systemDue, pendingControl: match.controlIntents.size, retryScheduled: match.retryTimer !== null, retryAttempt: match.retryAttempt } : null
    },
    /**
     * Етап 3А: правоимащите на заключената стая + сървърно потвърдените
     * участници в мача (read-only). null — отключена стая или стар мач.
     */
    getRoomAccessProfileIds: (matchId: string): ReadonlySet<string> | null => {
      const match = matches.get(matchId)
      if (!match?.roomAccess) return null
      return new Set([...match.roomAccess.authorizedProfileIds, ...match.players.map((player) => player.profileId)])
    },
    destroy() {
      matches.forEach((match) => {
        if (match.deadlineTimer !== null) timers.clear(match.deadlineTimer)
        if (match.finishedCleanupTimer) clearTimeout(match.finishedCleanupTimer)
        if (match.retryTimer !== null) timers.clear(match.retryTimer)
      })
      matches.clear()
      profileToMatch.clear()
    },
  }
}

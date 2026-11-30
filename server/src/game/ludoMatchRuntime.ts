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
}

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
  code: 'ludo_match_not_found' | 'ludo_match_not_participant' | 'ludo_match_not_turn' | 'ludo_match_stale_action' | 'ludo_match_action_rejected' | 'ludo_match_finished' | 'ludo_match_leave_unsupported'
  message: string
}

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

type Match = Omit<LudoMatchSnapshot, 'serverNow' | 'players' | 'events' | 'botControlledColors'> & {
  players: LudoMatchPlayer[]
  lastEvents: readonly LudoEngineEvent[]
  deadlineTimer: ReturnType<typeof setTimeout> | null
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
  onSnapshot: (match: LudoMatchSnapshot) => void
  // Optional diagnostic-only observer — извиква се ТОЧНО в момента, в който
  // scheduleFinishedCleanup() реално премахва match-а от runtime matches
  // Map-а (виж task-а "temporary 24h Ludo diagnostics" §1 OBSERVED CLEANUP).
  // Чист side-effect notification СЛЕД delete-а, не участва в
  // timing/control flow решение — премахването на callback-а (или липсата
  // му, optional) не променя кога/дали cleanup-ът реално се случва.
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

export function createLudoMatchRuntime(options: Options) {
  const matches = new Map<string, Match>()
  const profileToMatch = new Map<string, string>()
  const now = options.now ?? Date.now
  const finishedMatchRetentionMs = options.finishedMatchRetentionMs ?? LUDO_FINISHED_MATCH_RETENTION_MS
  const randomDie = options.randomDie ?? (() => (Math.floor(Math.random() * 6) + 1) as LudoDiceValue)
  const randomAntiLuckTarget = options.randomAntiLuckTarget ?? (() => LUDO_ANTI_LUCK_TARGETS[randomInt(LUDO_ANTI_LUCK_TARGETS.length)]!)
  const randomTwoPlayerCreatorColor = options.randomTwoPlayerCreatorColor ?? (() => ROOM_COLORS[randomInt(ROOM_COLORS.length)]!)

  const snapshot = (match: Match, includeEvents = true): LudoMatchSnapshot => ({
    matchId: match.matchId,
    ludoRoomId: match.ludoRoomId,
    stake: match.stake,
    revision: match.revision,
    serverNow: now(),
    deadlineAt: match.deadlineAt,
    players: match.players.map(({ connectionId: _connectionId, ...player }) => player),
    state: match.state,
    events: includeEvents ? match.lastEvents : [],
    botControlledColors: [...match.botControlledColors],
    diceLuckByColor: match.diceLuckByColor,
    ...(match.roomAccess ? { roomAccess: { locked: true as const, authorizedProfileIds: [...match.roomAccess.authorizedProfileIds] } } : {}),
    ...(match.turnSeconds !== undefined ? { turnSeconds: match.turnSeconds } : {}),
    ...(match.deadlineAt !== null && match.deadlineTurn ? { deadlineTurn: { ...match.deadlineTurn } } : {}),
    ...(match.voiceTableId !== undefined ? { voiceTableId: match.voiceTableId } : {}),
  })

  /**
   * resumeAt (Етап 3В) — записан абсолютен срок на СЪЩИЯ човешки ход след
   * рестарт (вече проверен с readPersistedLudoMoveDeadline); ползва се само за
   * човешки избор на ход, никога за зара или бота (там — досегашното поведение).
   */
  function scheduleDeadline(match: Match, resumeAt: number | null = null): void {
    if (match.deadlineTimer) clearTimeout(match.deadlineTimer)
    match.deadlineTimer = null
    match.runDueDeadline = null
    match.deadlineTurn = undefined
    if (match.state.status === 'finished') {
      match.deadlineAt = null
      return
    }
    if (match.state.turnPhase === 'waiting_for_roll' && match.pendingReclaims.has(match.state.activeColor)) {
      match.pendingReclaims.delete(match.state.activeColor)
      match.botControlledColors.delete(match.state.activeColor)
    }
    const isBotControlled = match.botControlledColors.has(match.state.activeColor)
    const delay = isBotControlled && (match.state.turnPhase === 'waiting_for_roll' || match.state.turnPhase === 'awaiting_move_selection')
      ? LUDO_SERVER_BOT_THINK_DELAY_MS
      : match.state.turnPhase === 'waiting_for_roll'
        ? LUDO_SERVER_ROLL_TIMEOUT_MS
        : match.state.turnPhase === 'awaiting_move_selection'
          ? ludoMoveTimeoutMs(match)
          : null
    const isHumanMoveSelection = !isBotControlled && match.state.turnPhase === 'awaiting_move_selection'
    // Етап 3В: след рестарт — оставащото време на същия ход (най-много пълния срок).
    match.deadlineAt = delay === null
      ? null
      : isHumanMoveSelection && resumeAt !== null ? Math.min(resumeAt, now() + delay) : now() + delay
    if (delay === null || match.deadlineAt === null) return
    if (isHumanMoveSelection) {
      match.deadlineTurn = { color: match.state.activeColor, turnPhase: 'awaiting_move_selection', turnVersion: match.state.turnVersion }
    }
    const expectedDeadlineAt = match.deadlineAt
    const expectedActiveColor = match.state.activeColor
    const expectedTurnPhase = match.state.turnPhase
    match.deadlineTimer = setTimeout(() => {
      const timerStartedAt = performance.now()
      try {
        runDeadline()
      } finally {
        safeInvokeTimingHook(options.onTimerTiming, 'ludoDeadline', performance.now() - timerStartedAt)
      }
    }, Math.max(0, match.deadlineAt - now()))
    match.deadlineTimer.unref()
    match.runDueDeadline = runDeadline

    function runDeadline(): void {
      if (
        match.state.status === 'finished' ||
        match.deadlineAt !== expectedDeadlineAt ||
        match.state.activeColor !== expectedActiveColor ||
        match.state.turnPhase !== expectedTurnPhase
      ) return
      if (isBotControlled && !match.botControlledColors.has(match.state.activeColor)) return
      if (match.state.turnPhase === 'waiting_for_roll') applyRoll(match)
      else if (match.state.turnPhase === 'awaiting_move_selection') {
        const move = pickLudoBotMoveForState(match.state)
        if (move) {
          const takeoverEvents: LudoEngineEvent[] = []
          if (!isBotControlled) {
            match.botControlledColors.add(match.state.activeColor)
            takeoverEvents.push({ type: 'bot_takeover_started', color: match.state.activeColor })
          }
          applyMove(match, move.slot, takeoverEvents)
        }
      }
    }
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
      // Diagnostic-only, СЛЕД реалния delete — виж onMatchRemoved doc
      // коментара в Options. try/catch defense-in-depth (същия принцип като
      // onSnapshot call site-овете в index.ts) — observer failure никога не
      // бива да остави match-а в неопределено runtime състояние тук.
      try {
        options.onMatchRemoved?.({
          matchId: match.matchId,
          ludoRoomId: match.ludoRoomId,
          revision: match.revision,
          state: match.state,
        })
      } catch {
        // Diagnostic observer failure е напълно изолирано — cleanup-ът
        // (delete-ът, profileToMatch release-а) вече е приключил преди
        // този блок, gameplay/runtime state е недокоснато.
      }
    }
  }

  function commit(match: Match, state: LudoGameState, events: readonly LudoEngineEvent[]): void {
    match.state = state
    match.lastEvents = events
    match.revision += 1
    scheduleDeadline(match)
    options.onSnapshot(snapshot(match))
    scheduleFinishedCleanup(match)
  }

  function publishOrchestrationChange(match: Match, events: readonly LudoEngineEvent[]): void {
    match.lastEvents = events
    match.revision += 1
    options.onSnapshot(snapshot(match))
  }

  function advanceCompletedTurn(state: LudoGameState, events: readonly LudoEngineEvent[]): { state: LudoGameState; events: readonly LudoEngineEvent[] } {
    if (state.status === 'finished' || state.turnPhase !== 'turn_complete') return { state, events }
    const advanced = reduceLudoGame(state, { type: 'TURN_ADVANCED', color: state.activeColor, expectedTurnVersion: state.turnVersion })
    return { state: advanced.state, events: [...events, ...advanced.events] }
  }

  function applyRoll(match: Match): boolean {
    const started = reduceLudoGame(match.state, {
      type: 'ROLL_STARTED', color: match.state.activeColor, expectedTurnVersion: match.state.turnVersion,
    })
    if (started.state === match.state) return false
    // Anti-bad-luck (виж doc коментара на LudoColorDiceLuckState в началото
    // на файла) — четем/обновяваме серията на ТОЧНО този цвят, ЕДИНСТВЕНОТО
    // call site, което произвежда реален dice roll (включително bot-
    // triggered rolls през scheduleDeadline()'s timeout callback по-долу,
    // и extra rolls след 6/capture — TURN_ADVANCED просто връща turnPhase
    // към waiting_for_roll за СЪЩИЯ цвят, следващият applyRoll() тук вижда
    // вече-обновеното state от предишното хвърляне, т.е. extra roll-ът
    // естествено е "roll №1 от новата серия" ако предишният резултат е
    // бил 6).
    const rollingColor = started.state.activeColor
    const luckBeforeRoll = readLudoDiceLuckState(match.diceLuckByColor, rollingColor)
    const dieValue = resolveLudoDieValue(luckBeforeRoll, randomDie)
    match.diceLuckByColor = {
      ...match.diceLuckByColor,
      [rollingColor]: advanceLudoDiceLuckState(luckBeforeRoll, dieValue, randomAntiLuckTarget),
    }
    const resolved = reduceLudoGame(started.state, {
      type: 'ROLL_RESOLVED', color: rollingColor, expectedTurnVersion: started.state.turnVersion, value: dieValue,
    })
    const final = advanceCompletedTurn(resolved.state, resolved.events)
    commit(match, final.state, final.events)
    return true
  }

  function applyMove(match: Match, slot: LudoPieceSlot, precedingEvents: readonly LudoEngineEvent[] = []): boolean {
    const moved = reduceLudoGame(match.state, {
      type: 'MOVE_REQUESTED', color: match.state.activeColor, expectedTurnVersion: match.state.turnVersion, slot,
    })
    if (moved.state === match.state) return false
    const final = advanceCompletedTurn(moved.state, [...precedingEvents, ...moved.events])
    commit(match, final.state, final.events)
    return true
  }

  function validate(matchId: string, profileId: string, expectedRevision: number): { match: Match; player: LudoMatchPlayer } | LudoMatchFailure {
    const match = matches.get(matchId)
    if (!match) return { ok: false, code: 'ludo_match_not_found', message: 'Ludo играта не беше намерена.' }
    if (match.state.status === 'finished') return { ok: false, code: 'ludo_match_finished', message: 'Ludo играта вече е приключила.' }
    const player = match.players.find((item) => item.profileId === profileId)
    if (!player) return { ok: false, code: 'ludo_match_not_participant', message: 'Не участваш в тази Ludo игра.' }
    // Етап 3В: срокът печели. Ход в/след крайния момент (таймерът още не е
    // изпълнен) първо прилага изтичането — същото действие като таймера, а
    // новият commit спира стария таймер (без двойно изпълнение) — после
    // заявката се отказва като остаряла.
    if (match.runDueDeadline && match.deadlineAt !== null && now() >= match.deadlineAt) {
      match.runDueDeadline()
      if ((match.state.status as string) === 'finished') return { ok: false, code: 'ludo_match_finished', message: 'Ludo играта вече е приключила.' }
    }
    if (expectedRevision !== match.revision) return { ok: false, code: 'ludo_match_stale_action', message: 'Играта вече е обновена.' }
    if (player.color !== match.state.activeColor) return { ok: false, code: 'ludo_match_not_turn', message: 'Не е твоят ред.' }
    return { match, player }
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

  function createMatch(room: LudoRoom, matchId: string, precomputed?: LudoInitialMatchData): LudoMatchSnapshot {
    // precomputed (виж task spec §3) идва от attemptLudoRoomStart.ts, вече
    // извикало buildInitialMatch() ВЕДНЪЖ и persisted-нало резултата атомарно
    // с debit-а — тук НЕ бива да се преизчислява (втори randomTwoPlayer-
    // CreatorColor() call би дал ДРУГ цвят от persisted snapshot-а). Ако
    // липсва (директен createMatch извикване без atomic-start — тестове/
    // mock harness), fallback-ва към старото поведение — computeInitialMatchData
    // тук за първи път.
    const data = precomputed ?? computeInitialMatchData(room, matchId)
    // room.players носи ЖИВИЯ connectionId (стаята е fresh/active) — цветът
    // идва от data.players (precomputed или току-що computed), merge-нати по
    // profileId. За restored matches (restoreMatch по-долу) няма room обект
    // изобщо, затова тази merge логика е специфична за createMatch пътя.
    const assigned: LudoMatchPlayer[] = room.players.map((roomPlayer) => {
      const colorInfo = data.players.find((player) => player.profileId === roomPlayer.profileId)!
      return { ...roomPlayer, color: colorInfo.color }
    })
    const match: Match = {
      // matchId се генерира и предава ОТВЪН (attemptLudoRoomStart.ts) —
      // НЕ тук с randomUUID() — защото същият id вече служи като
      // ludo_match_economy_ledger scope за atomic stake debit-а, извършен
      // ПРЕДИ това извикване (виж task spec §"ATOMIC DEBIT ПРИ УСПЕШЕН
      // START"). Двата трябва да са СЪЩИЯТ id, иначе payoutLudoMatchWinner
      // не би намерил pot-а по-късно.
      matchId, ludoRoomId: room.id, stake: room.stake, revision: 0,
      deadlineAt: null, players: assigned, state: data.state,
      lastEvents: [], deadlineTimer: null, finishedCleanupTimer: null,
      botControlledColors: new Set(), pendingReclaims: new Set(),
      diceLuckByColor: {}, runDueDeadline: null,
    }
    // Етап 3А: заключена стая → правата ѝ тръгват с мача (и в записа му).
    const roomAccess = ludoRoomAccessForRoom(room)
    if (roomAccess !== null) match.roomAccess = roomAccess
    // Етап 3В: времето за ход тръгва с мача (и в записа му).
    const turnSeconds = ludoTurnSecondsForRoom(room)
    if (turnSeconds !== null) match.turnSeconds = turnSeconds
    // Етап 7: гласовата маса на стаята продължава в мача (и в записа му).
    if (room.voiceTableId !== undefined) match.voiceTableId = room.voiceTableId
    matches.set(match.matchId, match)
    assigned.forEach((player) => profileToMatch.set(player.profileId, match.matchId))
    scheduleDeadline(match)
    const initial = snapshot(match, false)
    options.onSnapshot(initial)
    return initial
  }

  // Boot recovery (виж task spec §4) — reconstruct-ва match-а от persisted
  // snapshot без НИКАКВА нова randomness/debit (matchId/players/state/
  // botControlledColors идват директно от DB-то). НЕ вика options.onSnapshot
  // (тих boot-time insert — никой не е свързан още, а и не искаме излишен
  // re-persist веднага след като точно това е бил load-натия ред). Timer
  // rebase (виж task spec §6, mirror-нато Belot rebaseServerStateToEventAt
  // semantics — ФРЕШ пълен timeout прозорец спрямо restore момента, НЕ
  // "остатъчно време" replay): scheduleDeadline() винаги смята delay-а
  // наново спрямо now() и текущата turnPhase/botControlled статус, никога от
  // стар persisted deadlineAt — затова просто извикването ѝ тук вече дава
  // точно исканото поведение, без допълнителна "remaining time" логика.
  // ИЗКЛЮЧЕНИЕ (Етап 3В, решение на собственика): човешкият избор на ход
  // продължава с ОСТАВАЩОТО време — записаният deadlineAt + deadlineTurn за
  // същия ход (readPersistedLudoMoveDeadline). Зарът, ботът и стари записи
  // без deadlineTurn — непроменени (пълен прозорец, както по-горе).
  function restoreMatch(persisted: LudoMatchSnapshot): void {
    if (matches.has(persisted.matchId)) return // defensive — не би трябвало да се случи (boot-only извикване, преди connections)
    const players: LudoMatchPlayer[] = persisted.players.map((player) => ({
      ...player,
      // Никога не наследявай stale WebSocket connection id след restart (виж
      // task spec §1/§5) — реалният production connection-id формат никога
      // не е празен низ, затова е безопасен sentinel. reconnect()
      // презаписва connectionId безусловно при следващия ludo_game_state_
      // request от играча (виж reconnect() по-долу) — не сравнява със
      // старата стойност, затова този sentinel никога не се използва за
      // route-ване на съобщения.
      connectionId: '',
    }))
    const match: Match = {
      matchId: persisted.matchId,
      ludoRoomId: persisted.ludoRoomId,
      stake: persisted.stake,
      revision: persisted.revision,
      deadlineAt: null,
      players,
      state: persisted.state,
      lastEvents: [],
      deadlineTimer: null,
      finishedCleanupTimer: null,
      // Canonical bot/human ownership запазено ТОЧНО както е било persisted
      // (виж task spec §5: "Ако seat е бил botControlled ПРЕДИ crash: запази
      // това canonical състояние. Ако е бил human-controlled: не го
      // превръщай произволно веднага в permanent bot") — pendingReclaims
      // нарочно НЕ се персистира/възстановява: тесен presentation-timing
      // флаг (виж декларацията му по-долу), безсмислен след restart, защото
      // никое mid-flight bot действие не преживява process kill.
      botControlledColors: new Set(persisted.botControlledColors),
      pendingReclaims: new Set(),
      // Backward compatibility (виж task-а §"backward compatibility случай")
      // — snapshot, persisted ПРЕДИ тази промяна, няма това поле изобщо
      // (JSON.parse дава undefined, не throw). Безопасен default: празна
      // серия за всеки цвят, идентично на съвсем нов match — никаква
      // migration, никакво чупене на restore.
      diceLuckByColor: persisted.diceLuckByColor ?? {},
      runDueDeadline: null,
    }
    // Етап 3А: заключеният мач остава заключен след рестарт; стар запис без
    // полето — без промяна; повреден запис — заключен само за участниците.
    const roomAccess = normalizePersistedLudoRoomAccess((persisted as { roomAccess?: unknown }).roomAccess)
    if (roomAccess !== null) match.roomAccess = roomAccess
    // Етап 3В: изборът оцелява рестарт; стар запис без полето → 15 s.
    const turnSeconds = normalizePersistedLudoTurnSeconds((persisted as { turnSeconds?: unknown }).turnSeconds)
    if (turnSeconds !== null) match.turnSeconds = turnSeconds
    // Етап 7: гласовата маса оцелява рестарт; стар запис без полето → без глас.
    const voiceTableId = normalizePersistedLudoVoiceTableId((persisted as { voiceTableId?: unknown }).voiceTableId)
    if (voiceTableId !== null) match.voiceTableId = voiceTableId
    matches.set(match.matchId, match)
    // Виж task spec §9 "SERVER RESTART PERSISTENCE": explicit-forfeit-нал
    // profile НЕ влиза в profileToMatch след restore — той вече освободи
    // active membership-а си ПРЕДИ crash-а (виж leave()), restart-ът не
    // бива да го "върне" обратно в commitment-а. Display roster (match.
    // players, точно над тук) остава пълен независимо — display roster !=
    // active membership, огледално на живия (non-restart) forfeit път.
    players
      .filter((player) => !persisted.state.leftColors.includes(player.color))
      .forEach((player) => profileToMatch.set(player.profileId, match.matchId))
    // Етап 3В: човешкият избор на ход продължава със записания абсолютен срок
    // (оставащото време, вкл. времето на рестарта; изтекъл → веднага). Всичко
    // друго (зар, бот, стар запис без deadlineTurn) — досегашният пълен прозорец.
    scheduleDeadline(match, readPersistedLudoMoveDeadline(persisted, match.state))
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
      if (match.botControlledColors.has(player.color)) return
      match.botControlledColors.add(player.color)
      const events: LudoEngineEvent[] = [{ type: 'bot_takeover_started', color: player.color }]
      if (match.state.activeColor === player.color) commit(match, match.state, events)
      else publishOrchestrationChange(match, events)
    },
    roll(matchId: string, profileId: string, expectedRevision: number): { ok: true } | LudoMatchFailure {
      const validated = validate(matchId, profileId, expectedRevision)
      if ('ok' in validated) return validated
      return applyRoll(validated.match) ? { ok: true } : { ok: false, code: 'ludo_match_action_rejected', message: 'Зарът не може да бъде хвърлен сега.' }
    },
    move(matchId: string, profileId: string, expectedRevision: number, slot: LudoPieceSlot): { ok: true } | LudoMatchFailure {
      const validated = validate(matchId, profileId, expectedRevision)
      if ('ok' in validated) return validated
      return applyMove(validated.match, slot) ? { ok: true } : { ok: false, code: 'ludo_match_action_rejected', message: 'Тази пионка няма валиден ход.' }
    },
    reclaim(matchId: string, profileId: string, expectedRevision: number): { ok: true } | LudoMatchFailure {
      const match = matches.get(matchId)
      if (!match) return { ok: false, code: 'ludo_match_not_found', message: 'Ludo играта не беше намерена.' }
      const player = match.players.find((item) => item.profileId === profileId)
      if (!player) return { ok: false, code: 'ludo_match_not_participant', message: 'Не участваш в тази Ludo игра.' }
      if (!match.botControlledColors.has(player.color)) return { ok: true }
      void expectedRevision
      match.pendingReclaims.delete(player.color)
      match.botControlledColors.delete(player.color)
      const events: LudoEngineEvent[] = [{ type: 'human_control_resumed', color: player.color }]
      if (match.state.activeColor === player.color) commit(match, match.state, events)
      else publishOrchestrationChange(match, events)
      return { ok: true }
    },
    // Explicit "Изход" forfeit (виж task-а "Explicit Изход от STARTED
    // match") — canonical за ВСЕКИ playerCount (вече НЕ 2-player-only,
    // ludo_match_leave_unsupported за 4p е премахнат). Temporary disconnect/
    // reconnect/reclaim (botControlledColors/pendingReclaims) остава
    // СЪВСЕМ отделен lifecycle, недокоснат тук.
    leave(matchId: string, profileId: string): { ok: true } | LudoMatchFailure {
      const match = matches.get(matchId)
      if (!match) return { ok: false, code: 'ludo_match_not_found', message: 'Ludo играта не беше намерена.' }
      const leavingPlayer = match.players.find((player) => player.profileId === profileId)
      if (!leavingPlayer) return { ok: false, code: 'ludo_match_not_participant', message: 'Не участваш в тази Ludo игра.' }

      // Пост-финал acknowledgment (напр. end-game OK click) — напълно
      // отделен от explicit-forfeit пътя долу: тук match-ът вече е
      // 'finished' (естествен win ИЛИ по-ранен forfeit), играчът просто
      // потвърждава изход от UI-а. match.players СЕ филтрира тук (за
      // разлика от forfeit клона долу) — веднъж match-ът приключил и всички
      // потвърдили, display roster вече не е нужен на никого.
      if (match.state.status === 'finished') {
        profileToMatch.delete(profileId)
        match.players = match.players.filter((player) => player.profileId !== profileId)
        match.pendingReclaims.delete(leavingPlayer.color)
        match.botControlledColors.delete(leavingPlayer.color)
        if (match.players.length === 0) {
          if (match.finishedCleanupTimer) clearTimeout(match.finishedCleanupTimer)
          matches.delete(matchId)
        }
        return { ok: true }
      }

      // Идемпотентност — вече forfeit-нал (напр. duplicate leave_ludo_match
      // network retry). Активното membership release-ване е безопасно да се
      // повтори; НЕ bump-ваме revision/broadcast-ваме отново за нищо ново.
      if (match.state.leftColors.includes(leavingPlayer.color)) {
        profileToMatch.delete(profileId)
        return { ok: true }
      }

      // Canonical forfeit dispatch — pieces->home, leftColors, last-player-
      // standing win check, turn-order skip: ВСИЧКО централизирано в
      // ludoEngineReducer.ts::handlePlayerForfeited (валидно за 2 и 4
      // playerCount еднакво), НЕ дублирано тук.
      const result = reduceLudoGame(match.state, { type: 'PLAYER_FORFEITED', color: leavingPlayer.color })

      // Release active membership/cross-game commitment ВЕДНАГА (виж task-а
      // §10 "CROSS-GAME MEMBERSHIP") — НЕ филтрираме от match.players
      // (display roster остава пълен за целия оставащ match, виж §3 "не
      // премахвай визуално целия player panel" — "display roster != active
      // membership"), само от profileToMatch (единственият source of truth
      // за reconnect()/requestState()/cross-game commitment guard).
      profileToMatch.delete(profileId)
      match.pendingReclaims.delete(leavingPlayer.color)
      match.botControlledColors.delete(leavingPlayer.color)

      // commit() (не publishOrchestrationChange()) само когато turn/deadline
      // семантиката реално се променя — активен цвят се смени (forfeit-налият
      // беше на ход) ИЛИ match-ът приключи (last-player-standing). Иначе
      // (inactive player напуска) НЕ ресетваме вече течащия countdown на
      // текущия активен играч — публикуваме новия state (pieces->home,
      // leftColors) без да пипаме deadline-а, огледално на disconnect()/
      // reclaim()'s established commit-vs-publishOrchestrationChange избор.
      const affectsActiveTurnOrDeadline =
        result.state.activeColor !== match.state.activeColor || result.state.status === 'finished'
      if (affectsActiveTurnOrDeadline) {
        commit(match, result.state, result.events)
      } else {
        match.state = result.state
        publishOrchestrationChange(match, result.events)
      }

      return { ok: true }
    },
    getMatch: (matchId: string) => matches.get(matchId),
    snapshotForMatch: (matchId: string, includeEvents = false) => {
      const match = matches.get(matchId)
      return match ? snapshot(match, includeEvents) : null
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
        if (match.deadlineTimer) clearTimeout(match.deadlineTimer)
        if (match.finishedCleanupTimer) clearTimeout(match.finishedCleanupTimer)
      })
      matches.clear()
      profileToMatch.clear()
    },
  }
}

export type LudoMatchRuntime = ReturnType<typeof createLudoMatchRuntime>

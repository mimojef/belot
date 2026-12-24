// Свара — изолиран сървърен runtime за едновременни мачове (Етап 2Б.3.1).
//
// Тънка обвивка над чистия двигател (`engine/svaraMatch.ts`): пази текущото
// authoritative състояние на всеки мач в паметта и прилага команди атомарно.
// Правилата, банките и точкуването са САМО в двигателя — тук не се дублират.
//
// Без WebSocket/HTTP, реални сесии, timer handles или реални жълтици.
// 2Б.3.6А: синхронен persistence порт преди authoritative RAM commit;
// SQLite адаптерът остава извън runtime-а. Без порт — изолиран engine harness.
//
// Сигурност на командите:
//   • Самоличността на играча идва от доверен сървърен контекст
//     (`SvaraTrustedActor`), никога от полета в клиентската команда.
//   • Клиентските commandId се превеждат в собствено пространство на играча:
//     JSON.stringify(['p', playerId, clientCommandId]); системните — в
//     JSON.stringify(['s', systemCommandId]). JSON кодирането на масив от низове
//     е еднозначно (обратимо с JSON.parse), а различният етикет 'p'/'s'
//     изключва колизия между двете пространства при всякакви разделители и
//     специални символи.
//   • Участническите и системните команди са отделни интерфейси с отделни
//     бели списъци; участническият интерфейс отказва системни типове.
//
// Скрити карти: клиентският изглед се строи САМО чрез
// `createSvaraMatchPlayerView` (собствените карти — едва след „поглеждане“) и
// `describeSvaraMatchOptions` за самия зрител. Суровото състояние (ръце,
// история с показани карти, дневник) никога не се връща през клиентските
// методи — виж `createSvaraRuntimeClientFacade`. Протоколният snapshot за
// клиента (2Б.3.2) се строи от `protocol/svaraSnapshotProtocol.ts` върху
// вътрешното състояние, без да минава през `exportInternalStateForServer`.
//
// ОГРАНИЧЕНИЕ — един процес: всеки runtime е обикновен обект в паметта на
// ЕДИН Node процес. Ако сървърът работи в няколко PM2 процеса (cluster mode),
// всеки процес има собствен, несвързан runtime; Map-ът тук НЕ координира
// процеси. Преди свързване с реални WebSocket клиенти (2Б.3.3+) трябва да се
// изясни броят PM2 инстанции и да се осигури process affinity (всички играчи
// на една маса → един процес) или външна координация.

import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import { planSvaraDeadlines, svaraEpochNow, type SvaraDeadline } from './svaraDeadlines.js'
import { updateSvaraAbsenceClocks } from './svaraAbsenceBudget.js'
import { SVARA_TABLE_ACCESS_MAX_PROFILES, SVARA_TABLE_REMOVED_MAX_PROFILES, SvaraPersistenceError, type SvaraMatchPersistence, type SvaraSaveOptions, type SvaraStoredMatch, type SvaraTableAccess, type SvaraWaitingDeadline } from './svaraPersistence.js'
import { validateSvaraStoredMatch } from './svaraStoredMatchValidation.js'
import { SvaraInvalidInputError } from '../engine/svaraCards.js'
import type { SvaraBotChoices } from './svaraBotMinimalDecision.js'
import { buildSvaraBotView } from '../bots/svaraBotView.js'
import type { SvaraBettingAction, SvaraBettingOptions } from '../engine/svaraBetting.js'
import type { SvaraRandomSource } from '../engine/svaraRandom.js'
import {
  applySvaraMatchCommand,
  copyRestoredSvaraMatchForServer,
  createSvaraMatch,
  createSvaraMatchPlayerView,
  describeSvaraMatchOptions,
  describeSvaraLifecycle,
  SVARA_BOT_STRATEGIES,
  type SvaraBotDecision,
  type SvaraBotStrategy,
  type SvaraEntryPercent,
  type SvaraMatchConfig,
  type SvaraMatchCommand,
  type SvaraMatchEnv,
  type SvaraMatchPlayerView,
  type SvaraMatchState,
  type SvaraStartMode,
} from '../engine/svaraMatch.js'
import { createSvaraMatchSnapshotMessage, createSvaraPublicTable, createSvaraSpectatorSnapshotMessage, type SvaraMatchSnapshotMessage, type SvaraPublicTable, type SvaraSpectatorSnapshotMessage } from '../protocol/svaraSnapshotProtocol.js'

// ── Типове ──────────────────────────────────────────────────────────────────

export const SVARA_RUNTIME_LIMITS = {
  maxMatchIdLength: 64,
  maxPlayerIdLength: 128,
  maxClientCommandIdLength: 64,
  maxSystemCommandIdLength: 128,
} as const

export type SvaraRuntimeErrorCode =
  | 'invalid-input'
  | 'match-exists'
  | 'match-not-found'
  | 'not-a-participant'
  | 'command-not-allowed'
  | 'match-not-finished'
  | 'stale-action'
  /** Етап 3А: заключена маса — профилът няма право да заеме място (няма приета покана). */
  | 'table-locked'

/** Грешка на runtime слоя; грешките на правилата идват като SvaraMatchError от двигателя. */
export class SvaraRuntimeError extends Error {
  constructor(readonly code: SvaraRuntimeErrorCode, message: string) {
    super(message)
    this.name = 'SvaraRuntimeError'
  }
}

/**
 * Доверена самоличност — попълва се от сървъра (автентикирана сесия),
 * НИКОГА от тялото на клиентско съобщение.
 */
export type SvaraTrustedActor = { readonly playerId: string }

/** Командите, които участник може да подаде от свое име. Без playerId и commandId. */
export type SvaraParticipantCommand =
  /** seat — избраното място (0..capacity-1); без него — първото свободно. */
  | { type: 'join-seat'; seat?: number }
  | { type: 'leave-seat' }
  | { type: 'start-match' }
  | { type: 'look' }
  | { type: 'act'; action: SvaraBettingAction }
  | { type: 'svara-join' }
  | { type: 'svara-decline' }
  | { type: 'request-return' }
  | { type: 'exit' }
  | { type: 'reveal-cards' }
  | { type: 'hide-cards' }

/**
 * Вътрешни системни команди — само от сървърния код (бъдещи таймери,
 * присъствие). Runtime-ът не ги изпълнява сам и не измисля срокове.
 */
export type SvaraSystemCommand =
  | { type: 'start-next-round' }
  | { type: 'svara-start' }
  | { type: 'advance-allin-svara' }
  | { type: 'absence-expired'; playerId: string }
  | { type: 'absence-limit-expired'; playerId: string }
  | { type: 'set-absent'; playerId: string; absent: boolean }
  | { type: 'activate-returns' }
  | { type: 'turn-timeout'; playerId: string; roundId: string; actionVersion: number }
  | { type: 'close-svara-joining'; roundId: string }
  | { type: 'finish-presence-wait'; winnerId: string | null }
  | { type: 'expire-reveal-choice'; roundId: string }
  | { type: 'close-reveal-display'; roundId: string }
  | { type: 'finish-dealing'; roundId: string }
  | { type: 'advance-showdown-display'; roundId: string }
  | { type: 'close-payout-display'; roundId: string }
  /** Етап 3Б, само при новите правила: действие на заместващия бот за една конкретна възможност. */
  | { type: 'bot-act'; playerId: string; roundId: string; actionVersion: number; botMoves: number; decision: SvaraBotDecision }
  /** Етап 3Б, само при новите правила: края на двусекундната пауза след напускане. */
  | { type: 'finish-exit-pause'; pauseId: string }

/**
 * Етап 3Б (решение 6): контекстът, с който клиентът пази за закъсняла команда. Приема се остаряла ревизия само
 * ако рундът и конкретната възможност за действие (actionVersion) са същите, периодът на човешко управление не е
 * прекъсван, действието е позволено и срокът не е изтекъл. Полето в протокола е Етап 4; runtime-ът е готов.
 */
export type SvaraLateHumanContext = { roundId: string; actionVersion: number }

export type SvaraAutomaticCommand = Extract<SvaraSystemCommand, { type: 'start-next-round' | 'svara-start' | 'advance-allin-svara' | 'activate-returns' | 'turn-timeout' }>

export type SvaraRuntimeCommandResult = {
  status: 'applied' | 'duplicate'
  type: SvaraMatchCommand['type']
  completedRounds: string[]
  phase: SvaraMatchState['phase']
}

/** Изглед за един участник — без чужди карти, тестета, RNG или дневник. */
export type SvaraRuntimePlayerView = {
  matchId: string
  viewerId: string
  capacity: 2 | 3 | 4
  startMode: SvaraStartMode
  creatorId: string
  startingChips: number
  entryChips: number
  seats: string[]
  winnerId: string | null
  view: SvaraMatchPlayerView
  options: SvaraBettingOptions | null
}

/** Сървърна диагностика (само бройки и времена — без карти). */
export type SvaraMatchDiagnostics = {
  matchId: string
  phase: SvaraMatchState['phase']
  seats: number
  ledgerEntries: number
  historyRecords: number
  processedCommands: number
  /** Дължина на JSON сериализацията на цялото състояние (при поискване). */
  serializedBytes: number | null
  appliedCommands: number
  duplicateCommands: number
  rejectedCommands: number
  totalApplyMs: number
  maxApplyMs: number
  lastApplyMs: number
}

export type SvaraRuntimeOptions = {
  /** Криптографски източник по подразбиране (в двигателя); seeded — само за тестове. */
  random?: SvaraRandomSource
  /** Само за тестове: източник за случайните игрови позиции при старта (виж SvaraMatchEnv.seatOrder). */
  seatOrder?: SvaraRandomSource
  persistence?: SvaraMatchPersistence
  now?: () => number
  /**
   * Само за тестове: източник [0, 1) за случайните закъснения на ботовете. Без него закъснението е
   * детерминистична функция на (семе на мача от записаното състояние, мач, ревизия): повторен опит на същата
   * команда (неуспешен или с неясен COMMIT) и рестарт планират същия срок, а отвън то не може да се предвиди.
   */
  delayRandom?: () => number
  /**
   * ЗАБРАНЕНО В PRODUCTION (Етапи 3–6, докато новите правила не са готови — И2). Мачовете, които
   * стартират през този runtime, са по новите правила (rulesVersion 2). Production кодът
   * (createSvaraLobby, createPersistentSvaraLobby) никога не го подава — проверява се от тест.
   * Версията се определя при старта на мача и се запазва в състоянието му: след рестарт и дори без
   * тази опция съществуващият мач продължава по новите правила (раздел 18, решение 4).
   */
  botRulesForTests?: { strategy?: SvaraBotStrategy }
  /**
   * Етап 5: източникът на стратегията на заместващите ботове (админ настройката). Чете се САМО докато мачът е в чакалнята,
   * т.е. в мига на реалното му стартиране, и стойността се фиксира в състоянието му (R10): по-късна промяна не засяга
   * започнал мач, нито мач, възстановен след рестарт. Неуспешно четене или невалидна стойност → стратегията по подразбиране
   * (агресивна); никога не пречи на старта. Има ефект само за мач по новите правила.
   */
  getBotStrategy?: () => SvaraBotStrategy
  /**
   * Етап 7 (О5): изключвателят на новите правила за НОВИ мачове (админ настройка). Решава се в мига на реалното стартиране на мача
   * (команда в чакалнята) и се записва в състоянието му — започнатите мачове, и след рестарт, пазят версията си. Източникът е
   * админ изключвателят (production и тестова среда); по подразбиране той е ИЗКЛЮЧЕН (fail-closed): грешка при четене, липсваща или
   * различна от `true` стойност → старите правила. Липсва източник → без промяна (новите правила само през `botRulesForTests`).
   */
  getBotRulesEnabled?: () => boolean
  /** Етап 7: участник, с когото мач не може да започне по новите правила (тестовите ботове остават само при старите правила). */
  isNewRulesExcludedParticipant?: (playerId: string) => boolean
}

export type SvaraRegisterMatchInput = {
  matchId: string
  creator: SvaraTrustedActor
  capacity: 2 | 3 | 4
  entryFee: number
  entryPercent?: SvaraEntryPercent
  startMode: SvaraStartMode
  /** Етап 4Б: интервал за увеличаване на антето (ms); липсва → фиксирано анте (стар режим). */
  anteIncreaseIntervalMs?: number
  /** Етап 3А: заключена маса — сяда само създателят и профилите с приета покана. */
  locked?: boolean
  /** Етап 3Б: краен срок за изчакване на играчи (абсолютен, от създаването). Липсва → без срок. */
  waitingDeadline?: SvaraWaitingDeadline
  /** Етап 3В: време за действие при ход (15/20/30 s) — в config на мача. Липсва → 15 s. */
  turnSeconds?: SvaraMatchConfig['turnSeconds']
  /** Етап 6: резервираната гласова маса (само при избран глас) — в config на мача. */
  voiceTableId?: string
}

export type SvaraMatchRuntime = {
  registerMatch(input: SvaraRegisterMatchInput): void
  /** Atomic server-only batch import. No commands, SQL writes or timer handles. */
  restoreMatchesForServer(snapshots: readonly SvaraStoredMatch[]): void
  hasMatch(matchId: string): boolean
  listMatchIds(): string[]
  getPublicTable(matchId: string): SvaraPublicTable
  isParticipant(matchId: string, playerId: string): boolean
  isMatchFinished(matchId: string): boolean
  executeParticipantCommand(matchId: string, actor: SvaraTrustedActor, clientCommandId: string, command: unknown, expectedRevision?: number, writeOptions?: SvaraSaveOptions, lateContext?: SvaraLateHumanContext): SvaraRuntimeCommandResult
  executeSystemCommand(matchId: string, systemCommandId: string, command: SvaraSystemCommand, writeOptions?: SvaraSaveOptions): SvaraRuntimeCommandResult
  getMatchRevision(matchId: string): number
  getDeadlinesForServer(matchId: string): SvaraDeadline[]
  /** Етап 3Б: поколението на текущия срок от този вид (без копиране); null — няма такъв. */
  getDeadlineGeneration(matchId: string, kind: SvaraDeadline['kind']): number | null
  /** Етап 3Б: дали мачът е по новите правила и дали е в пауза след напускане (бърз, без копиране). */
  getRulesFacts(matchId: string): { botRules: boolean; paused: boolean }
  /** Етап 3Б: само позволеното за възможността, която ботът обслужва — без карти и чужди данни. */
  getBotChoices(matchId: string, request: { kind: 'turn' | 'join'; playerId: string; roundId: string; actionVersion: number; botMoves: number }): SvaraBotChoices
  exportStoredMatchForServer(matchId: string): SvaraStoredMatch
  getLifecycleView(matchId: string): ReturnType<typeof describeSvaraLifecycle> & { revision: number }
  /** Server-only orchestration hint. Never closes an available joining opportunity. */
  getAutomaticCommand(matchId: string): SvaraAutomaticCommand | null
  getPlayerView(matchId: string, actor: SvaraTrustedActor): SvaraRuntimePlayerView
  /** Защитен индивидуален snapshot за клиента (2Б.3.2) — само за самия доверен участник. */
  getPlayerSnapshot(matchId: string, actor: SvaraTrustedActor): SvaraMatchSnapshotMessage
  /** Наблюдение: само публичните полета (без собствени карти/опции); правото проверява lobby-то. */
  getSpectatorSnapshot(matchId: string): SvaraSpectatorSnapshotMessage
  /** САМО сървърно: дълбоко копие на пълното състояние (за бъдеща persistence). Никога към клиент. */
  exportInternalStateForServer(matchId: string): SvaraMatchState
  /**
   * САМО сървърно, само за четене (Етап 4, диагностика): извиква `read` с живото състояние БЕЗ копиране (записът на
   * дълъг мач е стотици kB). `read` не бива да променя състоянието, да запазва връзка към него или да го връща.
   */
  readStateForServer<T>(matchId: string, read: (state: Readonly<SvaraMatchState>) => T): T
  getMatchDiagnostics(matchId: string, options?: { measureBytes?: boolean }): SvaraMatchDiagnostics
  /** Изрично освобождаване; незавършен мач — само с allowUnfinished: true. */
  releaseMatch(matchId: string, options?: { allowUnfinished?: boolean }): { phase: SvaraMatchState['phase'] }
  /** Етап 3А: правото за сядане (копие); null — отключена маса. */
  getTableAccess(matchId: string): SvaraTableAccess | null
  /**
   * Етап 3А: право за сядане на заключена маса за целия ѝ живот (приета покана).
   * Само чакаща заключена маса; записва се на място (същата revision).
   * false — масата не е чакаща/заключена или е достигнат таванът.
   */
  authorizeTablePlayer(matchId: string, playerId: string): boolean
  /**
   * Профилите, отстранени от създателя на ЧАКАЩАТА маса (копие). След старта/закриването — празен списък:
   * забраната важи само докато масата е чакаща и не се наследява от друга маса.
   */
  getRemovedProfileIds(matchId: string): string[]
  /**
   * Отстранява седнал играч от чакаща маса: освобождава мястото (leave-seat) И го добавя към забраните В ЕДИН
   * атомарен запис на snapshot-а (без SQL миграция) — рестарт не може да остави отстранения като участник без забрана
   * или обратното. false — масата не е чакаща, целта е създателят или е достигнат таванът от забрани (по-ранните
   * забрани никога не отпадат). Хвърля при неуспешен запис (нищо не се променя).
   */
  removeTablePlayer(matchId: string, playerId: string, clientCommandId: string): boolean
  /** Етап 3Б: крайният срок за изчакване (копие); null — без срок (вкл. стари записи). */
  getWaitingDeadline(matchId: string): SvaraWaitingDeadline | null
  /** Етап 6: гласовата маса на мача (config); null — масата е без глас. */
  getVoiceTableId(matchId: string): string | null
}

/** Методите, които бъдещ клиентски (WS) слой има право да вика. */
export type SvaraRuntimeClientFacade = Pick<SvaraMatchRuntime, 'hasMatch' | 'isParticipant' | 'executeParticipantCommand' | 'getPlayerView' | 'getPlayerSnapshot'>

// ── Помощни ─────────────────────────────────────────────────────────────────

const PARTICIPANT_TYPES = new Set(['join-seat', 'leave-seat', 'start-match', 'look', 'act', 'svara-join', 'svara-decline', 'request-return', 'exit', 'reveal-cards', 'hide-cards'])
const SYSTEM_TYPES = new Set(['start-next-round', 'svara-start', 'advance-allin-svara', 'absence-expired', 'absence-limit-expired', 'set-absent', 'activate-returns', 'turn-timeout', 'close-svara-joining', 'finish-presence-wait', 'expire-reveal-choice', 'close-reveal-display', 'finish-dealing', 'advance-showdown-display', 'close-payout-display', 'bot-act', 'finish-exit-pause'])
const ACTION_KINDS = new Set(['fold', 'call', 'all-in', 'no-bet', 'stay-blind', 'bet', 'blind-bet'])

const fail = (code: SvaraRuntimeErrorCode, message: string): never => {
  throw new SvaraRuntimeError(code, message)
}

function requireId(value: unknown, maxLength: number, label: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    fail('invalid-input', `${label} must be a non-empty string of at most ${maxLength} characters`)
  }
  return value as string
}

/** Еднозначно пространство на клиентските commandId за всеки играч. */
export function svaraParticipantCommandKey(playerId: string, clientCommandId: string): string {
  return JSON.stringify(['p', playerId, clientCommandId])
}

/** Отделно пространство за системните commandId (не може да се получи от клиентски id). */
export function svaraSystemCommandKey(systemCommandId: string): string {
  return JSON.stringify(['s', systemCommandId])
}

/** Строи командата наново от белия списък — непознати полета (вкл. playerId) се игнорират. */
function normalizeParticipantCommand(input: unknown, commandId: string, playerId: string): SvaraMatchCommand {
  if (!input || typeof input !== 'object') fail('invalid-input', 'command must be an object')
  const type = (input as { type?: unknown }).type
  if (typeof type !== 'string' || !PARTICIPANT_TYPES.has(type)) {
    fail('command-not-allowed', `command type ${String(type)} is not available to participants`)
  }
  if (type === 'join-seat') {
    const seat = (input as { seat?: unknown }).seat
    if (seat === undefined) return { type, commandId, playerId }
    if (typeof seat !== 'number' || !Number.isSafeInteger(seat) || seat < 0 || seat > 3) fail('invalid-input', 'invalid seat')
    return { type, commandId, playerId, seat: seat as number }
  }
  if (type !== 'act') return { type, commandId, playerId } as SvaraMatchCommand
  const action = (input as { action?: unknown }).action
  if (!action || typeof action !== 'object') fail('invalid-input', 'action required')
  const kind = (action as { kind?: unknown }).kind
  if (typeof kind !== 'string' || !ACTION_KINDS.has(kind)) fail('invalid-input', `unknown action ${String(kind)}`)
  const normalized: SvaraBettingAction = kind === 'bet' || kind === 'blind-bet'
    ? { kind, total: (action as { total?: unknown }).total as number }
    : ({ kind } as SvaraBettingAction)
  return { type: 'act', commandId, playerId, action: normalized }
}

function normalizeSystemCommand(input: SvaraSystemCommand, commandId: string): SvaraMatchCommand {
  if (!input || typeof input !== 'object') fail('invalid-input', 'command must be an object')
  const type = (input as { type?: unknown }).type
  if (typeof type !== 'string' || !SYSTEM_TYPES.has(type)) fail('command-not-allowed', `command type ${String(type)} is not a system command`)
  switch (input.type) {
    case 'start-next-round':
    case 'svara-start':
    case 'advance-allin-svara':
    case 'activate-returns':
      return { type: input.type, commandId }
    case 'turn-timeout':
      if (!Number.isSafeInteger(input.actionVersion) || input.actionVersion < 0) fail('invalid-input', 'invalid action version')
      return { type: input.type, commandId, playerId: requireId(input.playerId, SVARA_RUNTIME_LIMITS.maxPlayerIdLength, 'playerId'),
        roundId: requireId(input.roundId, 128, 'roundId'), actionVersion: input.actionVersion }
    case 'close-svara-joining':
    case 'expire-reveal-choice':
    case 'close-reveal-display':
    case 'finish-dealing':
    case 'advance-showdown-display':
    case 'close-payout-display':
      return { type: input.type, commandId, roundId: requireId(input.roundId, 128, 'roundId') }
    case 'finish-presence-wait':
      return { type: input.type, commandId, winnerId: input.winnerId === null ? null : requireId(input.winnerId, SVARA_RUNTIME_LIMITS.maxPlayerIdLength, 'winnerId') }
    case 'absence-expired':
    case 'absence-limit-expired':
      return { type: input.type, commandId, playerId: requireId(input.playerId, SVARA_RUNTIME_LIMITS.maxPlayerIdLength, 'playerId') }
    case 'set-absent':
      return { type: 'set-absent', commandId, playerId: requireId(input.playerId, SVARA_RUNTIME_LIMITS.maxPlayerIdLength, 'playerId'), absent: input.absent }
    case 'finish-exit-pause':
      return { type: input.type, commandId, pauseId: requireId(input.pauseId, 128, 'pauseId') }
    case 'bot-act': {
      if (!Number.isSafeInteger(input.actionVersion) || input.actionVersion < 0 || !Number.isSafeInteger(input.botMoves) || input.botMoves < 0) fail('invalid-input', 'invalid bot move identity')
      return { type: input.type, commandId, playerId: requireId(input.playerId, SVARA_RUNTIME_LIMITS.maxPlayerIdLength, 'playerId'),
        roundId: requireId(input.roundId, 128, 'roundId'), actionVersion: input.actionVersion, botMoves: input.botMoves, decision: normalizeBotDecision(input.decision) }
    }
  }
}

/** Строи решението на бота наново от белия списък (като при действията на участниците). */
function normalizeBotDecision(input: unknown): SvaraBotDecision {
  if (!input || typeof input !== 'object') fail('invalid-input', 'decision required')
  const decision = input as { kind?: unknown; action?: unknown }
  if (decision.kind === 'look' || decision.kind === 'svara-join' || decision.kind === 'svara-decline') return { kind: decision.kind }
  if (decision.kind !== 'act') fail('invalid-input', 'unknown bot decision')
  const action = decision.action
  if (!action || typeof action !== 'object') fail('invalid-input', 'action required')
  const kind = (action as { kind?: unknown }).kind
  if (typeof kind !== 'string' || !ACTION_KINDS.has(kind)) fail('invalid-input', `unknown action ${String(kind)}`)
  return { kind: 'act', action: kind === 'bet' || kind === 'blind-bet' ? { kind, total: (action as { total?: unknown }).total as number } : ({ kind } as SvaraBettingAction) }
}

const isTerminal = (state: SvaraMatchState) => state.phase === 'finished' || state.phase === 'closed'

// ── Runtime ─────────────────────────────────────────────────────────────────

type MatchEntry = {
  state: SvaraMatchState
  revision: number
  deadlines: SvaraDeadline[]
  deadlineSequence: number
  /** Етап 3А: заключена маса (липсва → отключена). Извън игровото състояние. */
  access?: SvaraTableAccess
  /** Етап 3Б: краен срок за изчакване (липсва → без срок). Извън игровото състояние. */
  waitingDeadline?: SvaraWaitingDeadline
  /** Отстранени от създателя на чакащата маса (липсва → никой). Извън игровото състояние; пази се в snapshot-а. */
  removedProfileIds?: string[]
  stats: { applied: number; duplicate: number; rejected: number; totalMs: number; maxMs: number; lastMs: number }
}

/**
 * Решение 6: приемане на човешка команда със стара ревизия. Всички условия трябва да са изпълнени заедно:
 *  – мачът е по новите правила, върви и не е в пауза; командата е игрово действие на самия играч;
 *  – раздаването (roundId) и конкретната възможност за действие (actionVersion) съвпадат с текущите;
 *  – възможността е на ТОЗИ играч сега (негов ход / отворено решение за Свара / изборът „Покажи/Скрий“);
 *  – периодът на човешко управление не е прекъсван: играчът не е заместен и за възможността няма планиран ход
 *    на бота (поемането създава botTurn, който остава и след „Върни се“ — така върнатият не получава ново време);
 *  – срокът на възможността съществува и не е изтекъл по сървърния часовник.
 * Двойно действие е невъзможно: приетото действие сменя actionVersion/състоянието, а повторение със същия commandId
 * е „дубликат“. Двигателят независимо проверява, че самото действие е позволено.
 */
function lateHumanCommandAllowed(entry: Pick<MatchEntry, 'state' | 'deadlines'>, playerId: string, command: SvaraMatchCommand, context: SvaraLateHumanContext | undefined, nowMs: number): boolean {
  const { state } = entry
  if (!context || typeof context.roundId !== 'string' || !Number.isSafeInteger(context.actionVersion)) return false
  if (state.rulesVersion !== 2 || state.phase !== 'in-progress' || state.pause) return false
  if (state.status[playerId] !== 'active' || state.botControlled!.includes(playerId)) return false
  const view = describeSvaraLifecycle(state)
  if (view.roundId === null || view.roundId !== context.roundId || view.actionVersion !== context.actionVersion) return false
  let deadline: SvaraDeadline | undefined
  switch (command.type) {
    case 'look': case 'act':
      if (view.actorId !== playerId || view.botTurn) return false
      deadline = entry.deadlines.find((d) => d.kind === 'turn' && d.playerId === playerId && d.roundId === view.roundId && d.actionVersion === view.actionVersion)
      break
    case 'svara-join': case 'svara-decline':
      if (!view.joining?.open || !view.joining.undecided.includes(playerId) || view.botTurn) return false
      deadline = entry.deadlines.find((d) => d.kind === 'svara-joining' && d.roundId === view.roundId)
      break
    case 'reveal-cards': case 'hide-cards':
      if (view.revealChoice?.decision !== 'pending' || view.revealChoice.winnerId !== playerId) return false
      deadline = entry.deadlines.find((d) => d.kind === 'reveal-choice' && d.roundId === view.roundId)
      break
    default:
      return false
  }
  return !!deadline && nowMs < deadline.deadlineAt
}

export function createSvaraMatchRuntime(options: SvaraRuntimeOptions = {}): SvaraMatchRuntime {
  // Собствено състояние за всяка инстанция — без глобални променливи на модула.
  const matches = new Map<string, MatchEntry>()
  // Затворено по подразбиране: тестовите правила се допускат САМО при изричното SVARA_BOT_RULES_TEST=1 и никога при
  // NODE_ENV=production. Липсващ NODE_ENV (сървър без настроена среда) сам по себе си не отваря режима.
  if (options.botRulesForTests && (process.env.NODE_ENV === 'production' || process.env.SVARA_BOT_RULES_TEST !== '1')) throw new Error('botRulesForTests is forbidden outside explicit test mode')
  const env: SvaraMatchEnv = { ...(options.random ? { random: options.random } : {}), ...(options.seatOrder ? { seatOrder: options.seatOrder } : {}),
    ...(options.botRulesForTests ? { rulesVersion: 2 as const, ...(options.botRulesForTests.strategy ? { botStrategy: options.botRulesForTests.strategy } : {}) } : {}) }
  /**
   * Закъснението на бота за кандидата с тази ревизия: хеш от семето НА МАЧА (записано в състоянието), мача,
   * ревизията и номера на тегленето. Няма тайна на процеса — след повторен опит, рестарт преди COMMIT и
   * възстановяване кандидатът получава същото закъснение; вече записан срок не се планира отново изобщо.
   */
  const delaySource = (matchId: string, revision: number, seed: string | undefined): (() => number) => {
    if (options.delayRandom) return options.delayRandom
    let draw = 0
    return () => createHash('sha256').update(`${seed ?? ''}\0${matchId}\0${revision}\0${draw++}`).digest().readUInt32BE(0) / 4294967296
  }
  const now = options.now ?? svaraEpochNow
  const writing = new Set<string>()
  // Етап 9Д.6: запис с НЕЯСЕН резултат (COMMIT изпълнен, транзакцията затворена). Докато
  // не се потвърди по реда в базата, мачът не приема нови записи (иначе DB може да е на
  // revision+1 с друго съдържание → вечен revision-conflict). Потвърдено 'written' →
  // кандидатът се приема (както при успешен запис); 'not-written' → забравя се.
  const unconfirmed = new Map<string, { snapshot: SvaraStoredMatch; expectedRevision: number }>()
  const stored = (matchId: string, entry: Pick<MatchEntry, 'state' | 'revision' | 'deadlines' | 'deadlineSequence' | 'access' | 'waitingDeadline' | 'removedProfileIds'>): SvaraStoredMatch =>
    ({ formatVersion: 1, matchId, state: entry.state, revision: entry.revision, deadlines: entry.deadlines, deadlineSequence: entry.deadlineSequence,
      ...(entry.access ? { access: entry.access } : {}),
      // Забраните важат само докато масата е чакаща — със старта/закриването отпадат от записа.
      ...(entry.removedProfileIds && entry.removedProfileIds.length > 0 && entry.state.phase === 'lobby' ? { removedProfileIds: entry.removedProfileIds } : {}),
      ...(entry.waitingDeadline ? { waitingDeadline: entry.waitingDeadline } : {}) })

  const entryOf = (matchId: string): MatchEntry => {
    const entry = typeof matchId === 'string' ? matches.get(matchId) : undefined
    if (!entry) fail('match-not-found', `match ${String(matchId)} is not registered`)
    return entry as MatchEntry
  }

  /** Етап 9Д.6: проверка на предишен запис с неясен резултат; хвърля write-failed/unknown, ако не може да се потвърди. */
  const resolveUnconfirmed = (entry: MatchEntry, matchId: string): void => {
    const pending = unconfirmed.get(matchId)
    if (!pending) return
    let outcome: 'written' | 'not-written' | 'unknown' = 'unknown'
    try { outcome = options.persistence?.verifyWrite?.(pending.snapshot, pending.expectedRevision) ?? 'unknown' } catch { outcome = 'unknown' }
    if (outcome === 'written') {
      entry.state = pending.snapshot.state
      entry.revision = pending.snapshot.revision
      entry.deadlines = pending.snapshot.deadlines
      entry.deadlineSequence = pending.snapshot.deadlineSequence
      if (pending.snapshot.removedProfileIds) entry.removedProfileIds = [...pending.snapshot.removedProfileIds]
      unconfirmed.delete(matchId)
    } else if (outcome === 'not-written') unconfirmed.delete(matchId)
    else throw new SvaraPersistenceError('write-failed', 'unknown')
  }

  /** Стратегията за мач, който може да стартира с тази команда (Етап 5); празно, когато няма източник или правила v2. */
  const startStrategy = (): { botStrategy?: SvaraBotStrategy } => {
    if (!options.getBotStrategy) return {}
    try {
      const value = options.getBotStrategy()
      return (SVARA_BOT_STRATEGIES as readonly string[]).includes(value) ? { botStrategy: value } : {}
    } catch { return {} }
  }
  /**
   * Етап 7: версията на правилата за мач, който може да стартира с тази команда. Затворено по подразбиране: новите правила
   * само при изрично включен админ изключвател (прочетен в мига на старта) и участници без тестови ботове.
   */
  const newRulesAllowed = (state: SvaraMatchState): boolean => {
    if (!options.getBotRulesEnabled) return false
    if (options.isNewRulesExcludedParticipant && state.seats.some((id) => options.isNewRulesExcludedParticipant!(id))) return false
    try { return options.getBotRulesEnabled() === true } catch { return false }
  }
  /** Env за командата: само докато мачът е в чакалнята (там се решава версията); иначе — базовият. */
  const envFor = (state: SvaraMatchState, at: number): SvaraMatchEnv => {
    if (state.phase !== 'lobby') return { ...env, now: at, strictBetSizes: true }
    const rules = env.rulesVersion === 2 || newRulesAllowed(state) ? { rulesVersion: 2 as const, ...startStrategy() } : {}
    return { ...env, ...rules, now: at, strictBetSizes: true }
  }
  /** Атомарно: новото състояние се приема само при успех; иначе остава старото. */
  const apply = (entry: MatchEntry, command: SvaraMatchCommand, writeOptions?: SvaraSaveOptions, removedOverride?: string[]): SvaraRuntimeCommandResult => {
    const matchId = entry.state.config.tableId
    if (writing.has(matchId)) throw new SvaraPersistenceError('revision-conflict')
    writing.add(matchId)
    const started = performance.now()
    try {
      // Етап 4Б: едно и също сървърно време за двигателя (динамично анте) и за часовниците.
      const at = now()
      const result = applySvaraMatchCommand(entry.state, command, envFor(entry.state, at))
      if (result.status === 'applied') {
        const revision = entry.revision + 1
        // Общият бюджет за отсъствие: отваря/затваря часовниците по новите статуси.
        updateSvaraAbsenceClocks(result.state, at)
        const planned = planSvaraDeadlines(result.state, revision, entry.deadlines, entry.deadlineSequence, at, delaySource(matchId, revision, result.state.botSeed))
        // The candidate remains private until the synchronous SQLite COMMIT returns.
        // Failure leaves state, revision, IDs and absolute deadlines untouched.
        const candidate = stored(matchId, { state: result.state, revision, ...planned, access: entry.access, waitingDeadline: entry.waitingDeadline, removedProfileIds: removedOverride ?? entry.removedProfileIds })
        try { options.persistence?.save(candidate, entry.revision, writeOptions) } catch (error) {
          if (error instanceof SvaraPersistenceError && error.outcome === 'unknown') unconfirmed.set(matchId, { snapshot: candidate, expectedRevision: entry.revision })
          throw error
        }
        entry.state = result.state
        if (removedOverride) entry.removedProfileIds = removedOverride
        entry.revision = revision
        entry.deadlines = planned.deadlines
        entry.deadlineSequence = planned.deadlineSequence
        const elapsed = performance.now() - started
        entry.stats.applied += 1
        entry.stats.totalMs += elapsed
        entry.stats.maxMs = Math.max(entry.stats.maxMs, elapsed)
        entry.stats.lastMs = elapsed
      } else entry.stats.duplicate += 1
      return { status: result.status, type: result.outcome.type, completedRounds: [...result.outcome.completedRounds], phase: entry.state.phase }
    } catch (error) {
      entry.stats.rejected += 1
      throw error
    } finally { writing.delete(matchId) }
  }

  const runtime: SvaraMatchRuntime = {
    restoreMatchesForServer(snapshots) {
      const prepared = new Map<string, MatchEntry>(), participants = new Set<string>()
      for (const entry of matches.values()) for (const playerId of entry.state.seats) {
        if (['active', 'absent'].includes(entry.state.status[playerId]!)) participants.add(playerId)
      }
      for (const snapshot of snapshots) {
        validateSvaraStoredMatch(snapshot)
        const matchId = snapshot.matchId
        if (matches.has(matchId) || prepared.has(matchId) || writing.has(matchId)) throw new SvaraPersistenceError('match-exists')
        if (!['lobby', 'in-progress'].includes(snapshot.state.phase)) throw new SvaraPersistenceError('invalid-snapshot')
        for (const playerId of snapshot.state.seats) if (['active', 'absent'].includes(snapshot.state.status[playerId]!)) {
          if (participants.has(playerId)) throw new SvaraPersistenceError('commitment-conflict')
          participants.add(playerId)
        }
        prepared.set(matchId, { state: copyRestoredSvaraMatchForServer(snapshot.state), revision: snapshot.revision,
          deadlines: structuredClone(snapshot.deadlines), deadlineSequence: snapshot.deadlineSequence,
          // Етап 3А: заключването и правата за сядане се възстановяват; по-стар запис → отключена.
          ...(snapshot.access ? { access: structuredClone(snapshot.access) } : {}),
          // Етап 3Б: абсолютният срок се пази (без нови минути след рестарт); стар запис → без срок.
          ...(snapshot.waitingDeadline ? { waitingDeadline: { ...snapshot.waitingDeadline } } : {}),
          // Отстранените от създателя оцеляват рестарт заедно с чакащата маса.
          ...(snapshot.removedProfileIds && snapshot.state.phase === 'lobby' ? { removedProfileIds: [...snapshot.removedProfileIds] } : {}),
          stats: { applied: 0, duplicate: 0, rejected: 0, totalMs: 0, maxMs: 0, lastMs: 0 } })
      }
      for (const [matchId, entry] of prepared) matches.set(matchId, entry)
    },
    registerMatch(input) {
      if (!input || typeof input !== 'object') fail('invalid-input', 'input required')
      const matchId = requireId(input.matchId, SVARA_RUNTIME_LIMITS.maxMatchIdLength, 'matchId')
      const creatorId = requireId(input.creator?.playerId, SVARA_RUNTIME_LIMITS.maxPlayerIdLength, 'creator.playerId')
      if (matches.has(matchId)) fail('match-exists', `match ${matchId} is already registered`)
      let state: SvaraMatchState
      try {
        state = createSvaraMatch({ tableId: matchId, capacity: input.capacity, entryFee: input.entryFee, entryPercent: input.entryPercent, startMode: input.startMode, creatorId,
          ...(input.anteIncreaseIntervalMs !== undefined ? { anteIncreaseIntervalMs: input.anteIncreaseIntervalMs } : {}),
          ...(input.turnSeconds !== undefined ? { turnSeconds: input.turnSeconds } : {}),
          ...(input.voiceTableId !== undefined ? { voiceTableId: input.voiceTableId } : {}) })
      } catch (error) {
        if (error instanceof SvaraInvalidInputError) fail('invalid-input', error.message)
        throw error
      }
      if (writing.has(matchId)) throw new SvaraPersistenceError('revision-conflict')
      writing.add(matchId)
      try {
        const entry: MatchEntry = { state: state!, revision: 0, deadlines: [], deadlineSequence: 0,
          ...(input.locked === true ? { access: { locked: true as const, authorizedProfileIds: [creatorId] } } : {}),
          ...(input.waitingDeadline ? { waitingDeadline: { minutes: input.waitingDeadline.minutes, expiresAt: input.waitingDeadline.expiresAt } } : {}),
          stats: { applied: 0, duplicate: 0, rejected: 0, totalMs: 0, maxMs: 0, lastMs: 0 } }
        options.persistence?.save(stored(matchId, entry), null)
        matches.set(matchId, entry)
      } finally { writing.delete(matchId) }
    },

    hasMatch(matchId) {
      return typeof matchId === 'string' && matches.has(matchId)
    },

    listMatchIds() {
      return [...matches.keys()]
    },

    getPublicTable(matchId) {
      const entry = entryOf(matchId)
      const table = createSvaraPublicTable(matchId, entry.state)
      if (entry.state.phase !== 'lobby') return table
      // Етап 4: заключването и срокът за изчакване — само за чакащата маса.
      return { ...table, ...(entry.access ? { locked: true as const } : {}),
        ...(entry.waitingDeadline ? { waitMinutes: entry.waitingDeadline.minutes, waitExpiresAt: entry.waitingDeadline.expiresAt } : {}) }
    },

    isParticipant(matchId, playerId) {
      const entry = typeof matchId === 'string' ? matches.get(matchId) : undefined
      return !!entry && typeof playerId === 'string' && entry.state.seats.includes(playerId)
    },

    isMatchFinished(matchId) {
      return isTerminal(entryOf(matchId).state)
    },

    executeParticipantCommand(matchId, actor, clientCommandId, command, expectedRevision, writeOptions, lateContext) {
      const entry = entryOf(matchId)
      resolveUnconfirmed(entry, matchId) // 9Д.6: преди проверките по revision/идемпотентност
      const playerId = requireId(actor?.playerId, SVARA_RUNTIME_LIMITS.maxPlayerIdLength, 'actor.playerId')
      const clientId = requireId(clientCommandId, SVARA_RUNTIME_LIMITS.maxClientCommandIdLength, 'clientCommandId')
      const normalized = normalizeParticipantCommand(command, svaraParticipantCommandKey(playerId, clientId), playerId)
      // Всички команди освен заемане на място изискват участник в мача.
      // Повтор на вече обработена команда на СЪЩИЯ играч (ключът съдържа
      // playerId) отива към двигателя за идемпотентност/конфликт — напр.
      // повторено „напускане“ след като мястото вече е освободено.
      const alreadyProcessed = Object.hasOwn(entry.state.processedCommands, normalized.commandId)
      if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
        fail('invalid-input', 'expectedRevision must be a non-negative safe integer')
      }
      // Duplicates/conflicts go to the engine BEFORE the stale check: a retry
      // after a lost response must not debit chips again or become a new move.
      if (!alreadyProcessed && expectedRevision !== undefined && expectedRevision !== entry.revision) {
        // Ревизията никога не се заобикаля глобално. Само две точно определени изключения при новите правила:
        // „Върни се“ (Р6а — идемпотентно и независимо от реда) и закъсняла човешка команда, която изпълнява всички
        // условия на решение 6 (виж lateHumanCommandAllowed). Бъдеща ревизия е винаги отказ.
        const olderRevision = expectedRevision < entry.revision
        const exempt = olderRevision && entry.state.rulesVersion === 2 &&
          (normalized.type === 'request-return' || lateHumanCommandAllowed(entry, playerId, normalized, lateContext, now()))
        if (!exempt) fail('stale-action', 'the match has advanced')
      }
      if (!alreadyProcessed && normalized.type !== 'join-seat' && (!entry.state.seats.includes(playerId) || entry.state.status[playerId] === 'exited')) {
        fail('not-a-participant', `${playerId} is not a participant of ${matchId}`)
      }
      // Етап 3А: заключена маса — последната проверка непосредствено преди
      // заемането на мястото (всеки път до join-seat минава оттук).
      if (!alreadyProcessed && normalized.type === 'join-seat' && entry.access && !entry.access.authorizedProfileIds.includes(playerId)) {
        fail('table-locked', 'the table is locked')
      }
      return apply(entry, normalized, writeOptions)
    },

    getWaitingDeadline(matchId) {
      const deadline = entryOf(matchId).waitingDeadline
      return deadline ? { ...deadline } : null
    },

    getVoiceTableId(matchId) {
      return entryOf(matchId).state.config.voiceTableId ?? null
    },

    getTableAccess(matchId) {
      const access = entryOf(matchId).access
      return access ? structuredClone(access) : null
    },

    authorizeTablePlayer(matchId, playerId) {
      const entry = entryOf(matchId)
      const id = requireId(playerId, SVARA_RUNTIME_LIMITS.maxPlayerIdLength, 'playerId')
      const access = entry.access
      if (!access || entry.state.phase !== 'lobby') return false
      if (access.authorizedProfileIds.includes(id)) return true
      if (access.authorizedProfileIds.length >= SVARA_TABLE_ACCESS_MAX_PROFILES) return false
      if (writing.has(matchId)) throw new SvaraPersistenceError('revision-conflict')
      const next: SvaraTableAccess = { locked: true, authorizedProfileIds: [...access.authorizedProfileIds, id] }
      writing.add(matchId)
      try {
        // Записът е преди RAM промяната: при неуспех правото не се дава.
        if (options.persistence) {
          if (!options.persistence.saveTableAccess) throw new SvaraPersistenceError('write-failed')
          options.persistence.saveTableAccess(stored(matchId, { ...entry, access: next }))
        }
        entry.access = next
      } finally { writing.delete(matchId) }
      return true
    },

    getRemovedProfileIds(matchId) {
      const entry = entryOf(matchId)
      return entry.state.phase === 'lobby' && entry.removedProfileIds ? [...entry.removedProfileIds] : []
    },

    removeTablePlayer(matchId, playerId, clientCommandId) {
      const entry = entryOf(matchId)
      resolveUnconfirmed(entry, matchId)
      const id = requireId(playerId, SVARA_RUNTIME_LIMITS.maxPlayerIdLength, 'playerId')
      const clientId = requireId(clientCommandId, SVARA_RUNTIME_LIMITS.maxClientCommandIdLength, 'clientCommandId')
      if (entry.state.phase !== 'lobby' || id === entry.state.config.creatorId) return false
      if (!entry.state.seats.includes(id) || entry.state.status[id] === 'exited') fail('not-a-participant', `${id} is not a participant of ${matchId}`)
      const current = entry.removedProfileIds ?? []
      const next = current.includes(id) ? current : [...current, id]
      if (next.length > SVARA_TABLE_REMOVED_MAX_PROFILES) return false
      // Командата е на отстранения; ключът е уникален (клиентски id на създателя), затова не е повторение.
      apply(entry, normalizeParticipantCommand({ type: 'leave-seat' }, svaraParticipantCommandKey(id, clientId), id), undefined, [...next])
      return true
    },

    getMatchRevision(matchId) {
      return entryOf(matchId).revision
    },

    getDeadlinesForServer(matchId) { return structuredClone(entryOf(matchId).deadlines) },
    getDeadlineGeneration(matchId, kind) { return entryOf(matchId).deadlines.find((d) => d.kind === kind)?.generation ?? null },
    getRulesFacts(matchId) {
      const { state } = entryOf(matchId)
      return { botRules: state.rulesVersion === 2, paused: state.rulesVersion === 2 && !!state.pause }
    },
    getBotChoices(matchId, request) {
      const entry = entryOf(matchId)
      const { state } = entry
      const round = state.round
      const betting = round && (round.kind === 'ordinary' || round.kind === 'svara') ? round.betting : null
      const looked = !!betting && betting.looked.includes(request.playerId)
      const options = request.kind === 'turn' ? describeSvaraMatchOptions(state, request.playerId) : null
      return { matchId, kind: request.kind, playerId: request.playerId, roundId: request.roundId, actionVersion: request.actionVersion, botMoves: request.botMoves,
        revision: entry.revision, strategy: state.botStrategy ?? 'aggressive', seed: state.botSeed ?? '', looked, view: buildSvaraBotView(createSvaraMatchPlayerView(state, request.playerId), request.playerId),
        canLook: request.kind === 'turn' && !!betting && betting.toAct === request.playerId && !looked && state.status[request.playerId] === 'active', options }
    },
    exportStoredMatchForServer(matchId) { return structuredClone(stored(matchId, entryOf(matchId))) },

    getLifecycleView(matchId) {
      const entry = entryOf(matchId)
      return { ...describeSvaraLifecycle(entry.state), revision: entry.revision }
    },

    getAutomaticCommand(matchId) {
      const { state } = entryOf(matchId)
      if (state.phase !== 'in-progress') return null
      // Етап 3Б (Р8): докато трае паузата след напускане, нищо не се върти автоматично.
      if (state.rulesVersion === 2 && state.pause) return null
      const round = state.round
      const view = describeSvaraLifecycle(state)
      if (view.atBoundary && view.readyPlayerIds.length < 2) return null
      if (view.atBoundary && view.returningPlayerIds.length > 0) return { type: 'activate-returns' }
      if (view.actorAbsent && view.actorId && view.roundId) return { type: 'turn-timeout', playerId: view.actorId, roundId: view.roundId, actionVersion: view.actionVersion }
      if (!round) {
        const startable = state.lockedPots.some((pot) => pot.kind === 'ordinary' && pot.eligible.every((id) => state.status[id] === 'active'))
        const funded = state.seats.filter((id) => (state.status[id] === 'active' || state.status[id] === 'absent') && state.stacks[id]! > 0)
        return startable || funded.length >= 2 ? { type: 'start-next-round' } : null
      }
      if (round.kind === 'allin-svara') return { type: 'advance-allin-svara' }
      if (round.kind !== 'svara-joining') return null
      return view.joining?.holdersReady && (!view.joining.open || view.joining.undecided.length === 0) ? { type: 'svara-start' } : null
    },

    executeSystemCommand(matchId, systemCommandId, command, writeOptions) {
      const entry = entryOf(matchId)
      resolveUnconfirmed(entry, matchId)
      const systemId = requireId(systemCommandId, SVARA_RUNTIME_LIMITS.maxSystemCommandIdLength, 'systemCommandId')
      const normalized = normalizeSystemCommand(command, svaraSystemCommandKey(systemId))
      if ('playerId' in normalized && !entry.state.seats.includes(normalized.playerId)) {
        fail('not-a-participant', `${normalized.playerId} is not a participant of ${matchId}`)
      }
      return apply(entry, normalized, writeOptions)
    },

    getPlayerView(matchId, actor) {
      const entry = entryOf(matchId)
      const viewerId = requireId(actor?.playerId, SVARA_RUNTIME_LIMITS.maxPlayerIdLength, 'actor.playerId')
      const { state } = entry
      if (!state.seats.includes(viewerId)) fail('not-a-participant', `${viewerId} is not a participant of ${matchId}`)
      const options = describeSvaraMatchOptions(state, viewerId)
      return {
        matchId,
        viewerId,
        capacity: state.config.capacity,
        startMode: state.config.startMode,
        creatorId: state.config.creatorId,
        startingChips: state.startingChips,
        entryChips: state.entryChips,
        seats: [...state.seats],
        winnerId: state.winnerId,
        view: createSvaraMatchPlayerView(state, viewerId),
        options: options ? structuredClone(options) : null,
      }
    },

    getSpectatorSnapshot(matchId) {
      return createSvaraSpectatorSnapshotMessage(matchId, entryOf(matchId).state)
    },
    getPlayerSnapshot(matchId, actor) {
      const entry = entryOf(matchId)
      const viewerId = requireId(actor?.playerId, SVARA_RUNTIME_LIMITS.maxPlayerIdLength, 'actor.playerId')
      if (!entry.state.seats.includes(viewerId)) fail('not-a-participant', `${viewerId} is not a participant of ${matchId}`)
      return createSvaraMatchSnapshotMessage(matchId, entry.state, viewerId)
    },

    exportInternalStateForServer(matchId) {
      return structuredClone(entryOf(matchId).state)
    },

    readStateForServer(matchId, read) {
      return read(entryOf(matchId).state)
    },

    getMatchDiagnostics(matchId, diagnosticsOptions = {}) {
      const entry = entryOf(matchId)
      const { state, stats } = entry
      return {
        matchId,
        phase: state.phase,
        seats: state.seats.length,
        ledgerEntries: state.ledger.length,
        historyRecords: state.history.length,
        processedCommands: Object.keys(state.processedCommands).length,
        serializedBytes: diagnosticsOptions.measureBytes ? Buffer.byteLength(JSON.stringify(state), 'utf8') : null,
        appliedCommands: stats.applied,
        duplicateCommands: stats.duplicate,
        rejectedCommands: stats.rejected,
        totalApplyMs: stats.totalMs,
        maxApplyMs: stats.maxMs,
        lastApplyMs: stats.lastMs,
      }
    },

    releaseMatch(matchId, releaseOptions = {}) {
      const entry = entryOf(matchId)
      if (writing.has(matchId)) throw new SvaraPersistenceError('revision-conflict')
      // Без автоматично освобождаване: извикващият решава кога (в 2Б.3.6 —
      // след успешна persistence). Незавършен мач изисква изрично разрешение.
      if (!isTerminal(entry.state) && releaseOptions.allowUnfinished !== true) {
        fail('match-not-finished', `match ${matchId} is ${entry.state.phase}; pass allowUnfinished to discard it`)
      }
      matches.delete(matchId)
      unconfirmed.delete(matchId)
      return { phase: entry.state.phase }
    },
  }
  return runtime
}

/** Само методите, позволени за бъдещ клиентски слой — без системни команди и сурово състояние. */
export function createSvaraRuntimeClientFacade(runtime: SvaraMatchRuntime): SvaraRuntimeClientFacade {
  return Object.freeze({
    hasMatch: (matchId: string) => runtime.hasMatch(matchId),
    isParticipant: (matchId: string, playerId: string) => runtime.isParticipant(matchId, playerId),
    executeParticipantCommand: (matchId: string, actor: SvaraTrustedActor, clientCommandId: string, command: unknown, expectedRevision?: number) =>
      runtime.executeParticipantCommand(matchId, actor, clientCommandId, command, expectedRevision),
    getPlayerView: (matchId: string, actor: SvaraTrustedActor) => runtime.getPlayerView(matchId, actor),
    getPlayerSnapshot: (matchId: string, actor: SvaraTrustedActor) => runtime.getPlayerSnapshot(matchId, actor),
  })
}

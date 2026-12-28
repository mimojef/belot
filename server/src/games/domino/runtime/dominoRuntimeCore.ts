// Домино — ядро на runtime в паметта (Етап 3Ж + техническа стабилизация).
//
// Runtime НЕ съдържа игрови правила: всеки преход е извикване на чистия двигател (applyDominoClientCommand / applyDominoSystemCommand /
// startDominoMatch), а runtime отговаря за активните мачове, последователното прилагане, атомарната подмяна, ревизиите, довереното монотонно
// време, единствения игрови таймер на мач, защитените изгледи, предаването на резултата и освобождаването на ресурсите.
//
// ПОСЛЕДОВАТЕЛНОСТ. Двигателят е синхронен и чист, а в 3Ж няма вход/изход (и бъдещият SQLite слой на проекта е синхронен — node:sqlite
// DatabaseSync). Затова всяка команда се изпълнява ДО КРАЙ в една синхронна критична секция: прочитане на текущото състояние → двигател →
// проверка → атомарна подмяна → ревизия +1 → таймер → подготвен публичен изглед. JavaScript не прекъсва синхронен код, така че две команди не
// могат да променят един мач едновременно; асинхронна опашка не е нужна. Повторно влизане (listener или callback, който вика runtime по време
// на преход или на уведомяването) е ОТКАЗАНО ('runtime-busy'), а таймер, задействан в такъв момент, се отлага. Флагът на критичната секция
// се освобождава във finally, който не може да бъде прескочен: уведомяването и lifecycle операциите не хвърлят навън.
//
// ГРАНИЦИ. Няма чакащи клиентски команди (опашка с дължина 0 по построение). Ограничена е работата в ЕДИН цикъл на event loop: клиентски
// команди на подател, на мач и общо (над бюджета — 'overloaded') и системни действия (над бюджета — подредена опашка на просрочените срокове,
// обработвана по реда на сроковете, НИКОГА загуба). Бюджетите се изразходват само от команди на АКТИВЕН участник на мача: непознат профил или
// напуснал участник се отказва преди бюджета. Бюджетът се подновява със setImmediate след фазата за вход/изход.
//
// РЕЗУЛТАТ. Уведомлението 'match-finished' НЕ е потвърждение. Интеграцията потвърждава предаването изрично (acknowledgeMatchResult с
// instance и revision на мача); само потвърден резултат се освобождава автоматично (след finishedRetentionMs). Непотвърдените резултати и
// повредените мачове се задържат (ограничено: maxRetainedMatches — над него новите стартове се отказват) и никога не се изтриват автоматично;
// releaseMatch отказва непотвърден краен резултат при всяко състояние (и след спиране) — без параметър за заобикаляне.
//
// ГРЕШКИ НА SCHEDULER-А. Неуспешно планиране след приет преход → мачът е fail-closed ('scheduler-failure'): преходът не се повтаря,
// ревизията и резултатът не се връщат. Callback-ите на таймерите са изцяло защитени: изключение от Домино не стига до event loop.
// Подновяването на бюджета и общият таймер на опашката имат резервен механизъм (setImmediate ↔ setTimer(0)); ако и двата откажат,
// бюджетите НЕ отпадат (fail-closed), а чакащите срокове остават в опашката до следващ успешен опит (без вътрешен повод — fail-closed на мача).
//
// УСТОЙЧИВ ЗАПИС (Етап 4В). Когато е подадено `persistence` (SQLite store на Етап 4Б), КАЖДИ приет преход (старт, ход, теглене, автоматичен пас, бот,
// връщане, напускане, смяна на рунд, край) се записва ПРЕДИ да стане активен: двигател → проверка → ТРАЕН ЗАПИС → подмяна в паметта → ревизия →
// таймер → уведомления. Неуспешен запис → кандидатът не става активно състояние; повторяемите грешки (BUSY, LOCKED, IOERR, пълен диск) са
// неблокиращи (без синхронно чакане за lock) със собствен таймер на мача и backoff; неясен COMMIT запазва ТОЧНИЯ кандидат и го проверява (ревизия
// + контролна сума) — записан се приема точно веднъж, незаписан се повтаря без нови случайни решения. Игровото време се замразява за времето на
// блокиран запис (компенсация с ревизия +1), така че инфраструктурна грешка не дава нито неправомерно заместване с бот, нито нов пълен срок.
// Крайният резултат се предава (match-finished) само СЛЕД доказан COMMIT; потвърждението на runtime (acknowledgeMatchResult) е отделно от
// потвърждението на outbox (бъдещият потребител на събитието). Бюджетът на трайните записи е мек и по време (виж раздел 29).
//
// Този модул е ВЪТРЕШЕН вход с подменими зависимости (часовник, scheduler, източници на случайност, тестова стратегия). Продукционният вход е
// createDominoRuntime (dominoRuntime.ts) — той не приема нито една от тези настройки. Нищо в протокола не бива да вика ядрото с клиентски данни.

import { performance } from 'node:perf_hooks'
import {
  DOMINO_MAX_PLAYER_ID_LENGTH,
  DOMINO_MAX_TARGET_SCORE,
  DOMINO_MAX_TIME_MS,
  DominoEngineError,
  applyDominoClientCommand,
  applyDominoSystemCommand,
  assertValidDominoPlayerIds,
  cloneDominoMatchResult,
  cloneDominoMatchState,
  createCryptoDominoRandomSource,
  createDominoMatchView,
  findDominoMatchViolations,
  getDominoNextDueAction,
  getDominoPlayerStatus,
  isDominoTurnSeconds,
  projectDominoMatchEvents,
  shuffleWithDominoRandom,
  startDominoMatch,
  type DominoBotStrategy,
  type DominoDueAction,
  type DominoMatchCommandResult,
  type DominoMatchEnv,
  type DominoMatchEvent,
  type DominoMatchEventView,
  type DominoMatchPhase,
  type DominoMatchRejectionReason,
  type DominoMatchResult,
  type DominoMatchState,
  type DominoMatchView,
  type DominoRandomSource,
} from '../engine/index.js'
import { shiftDominoMatchTime } from '../persistence/index.js'
import type { DominoRuntimeClock, DominoRuntimeScheduler, DominoTimerHandle } from './dominoRuntimeTime.js'

// ── Публични типове ─────────────────────────────────────────────────────────

/** Техническите граници на runtime (виж раздели 24 и 26 на docs/domino-architecture.md). */
export type DominoRuntimeLimits = {
  /** Най-много мачове в паметта (активни + приключили + повредени, които още не са освободени). */
  maxMatches: number
  /**
   * Най-много ЗАДЪРЖАНИ мачове: приключили с непотвърден резултат + повредени. При достигането му нови стартове се отказват
   * ('retention-exceeded'); започналите мачове продължават и могат да приключат. Задържан мач никога не се изтрива автоматично.
   */
  maxRetainedMatches: number
  /** Най-много клиентски команди за ЕДИН мач в един цикъл на event loop (над тях — 'overloaded'). */
  maxClientCommandsPerMatchPerTurn: number
  /** Най-много клиентски команди от ЕДИН подател (довереният actorId, всички връзки и мачове) в един цикъл на event loop. */
  maxClientCommandsPerActorPerTurn: number
  /** Най-много клиентски команди за ВСИЧКИ мачове в един цикъл на event loop (над тях — 'overloaded'). */
  maxClientCommandsPerTurn: number
  /** Най-много системни действия (срокове) в един цикъл на event loop; останалите чакат в подредената опашка — никога не се губят. */
  maxSystemActionsPerTurn: number
  /** След колко ms приключил мач с ПОТВЪРДЕНО предаден резултат се освобождава автоматично (ако не е освободен изрично). */
  finishedRetentionMs: number
  /**
   * МЕК бюджет (ms) на ТРАЙНАТА работа в един цикъл на event loop-а (клиентски и системни записи заедно): щом е изчерпан, нов траен запис не
   * започва в този цикъл (клиентска команда — 'overloaded'; системно действие — чака в опашката). Най-малко един запис на цикъл винаги е
   * позволен. Не прекъсва отделна синхронна операция на SQLite (тя може да надхвърли бюджета — отчита се отделно).
   */
  maxPersistedWorkMsPerTurn: number
  /** Делът от бюджета за клиентски команди (≤ общия): системните срокове винаги имат резерв и не се гладуват от клиентски поток. */
  maxPersistedClientWorkMsPerTurn: number
  /**
   * Етап 4Ж (R1): най-много ОТЛОЖЕНИ клиентски команди едновременно (най-много една на мач). Валидна команда, получена навреме, когато мекият бюджет на трайните
   * записи е изчерпан, се отлага за следващия цикъл със сървърния момент на получаване (вместо 'overloaded'); над този таван — 'overloaded' както преди.
   */
  maxDeferredClientCommands: number
}

export const DOMINO_RUNTIME_DEFAULT_LIMITS: Readonly<DominoRuntimeLimits> = Object.freeze({
  maxMatches: 2000,
  maxRetainedMatches: 100,
  maxClientCommandsPerMatchPerTurn: 16,
  maxClientCommandsPerActorPerTurn: 4,
  maxClientCommandsPerTurn: 256,
  maxSystemActionsPerTurn: 64,
  finishedRetentionMs: 600_000,
  maxPersistedWorkMsPerTurn: 20,
  maxPersistedClientWorkMsPerTurn: 12,
  maxDeferredClientCommands: 128,
})

/** Допустимите стойности на границите (включително). */
export const DOMINO_RUNTIME_LIMIT_BOUNDS: Readonly<Record<keyof DominoRuntimeLimits, readonly [number, number]>> = Object.freeze({
  maxMatches: [1, 100_000] as const,
  maxRetainedMatches: [1, 100_000] as const,
  maxClientCommandsPerMatchPerTurn: [1, 1024] as const,
  maxClientCommandsPerActorPerTurn: [1, 1024] as const,
  maxClientCommandsPerTurn: [1, 100_000] as const,
  maxSystemActionsPerTurn: [1, 100_000] as const,
  finishedRetentionMs: [1000, 86_400_000] as const,
  maxPersistedWorkMsPerTurn: [1, 1000] as const,
  maxPersistedClientWorkMsPerTurn: [1, 1000] as const,
  maxDeferredClientCommands: [1, 100_000] as const,
})

/** Грешка в конфигурацията на runtime (сървърна грешка, не отказ на команда). */
export class DominoRuntimeError extends Error {
  constructor(readonly code: 'invalid-config', message: string) {
    super(message)
    this.name = 'DominoRuntimeError'
  }
}

/** Зависимостите на ядрото. Продукцията подава системния монотонен часовник, таймерите на Node.js и криптографските източници. */
export type DominoRuntimeDependencies = {
  clock: DominoRuntimeClock
  scheduler: DominoRuntimeScheduler
  /** Разбъркванията (първият рунд и всеки следващ); по подразбиране — криптографски. */
  random?: DominoRandomSource
  /** Скритото семе на мача; по подразбиране — криптографски. */
  seedSource?: DominoRandomSource
  /** Случайната подредба на местата при старт; по подразбиране — криптографски. */
  seatRandom?: DominoRandomSource
  /**
   * Интервалът за раздаване (ms) по брой играчи — политиката на продукта (последователно раздаване „плочка по плочка“: 1,6 s при двама, 2,2 s при четирима). Фиксира се в конфигурацията на мача при старта.
   * Продуктовият вход `createDominoRuntime` го задава; без него (тестови светове с изкуствен часовник) важи неутралната стойност на двигателя. Не е част от заявката за старт — тя пази само turnSeconds/targetScore.
   */
  dealMsFor?: (playerCount: number) => number
  /**
   * Паузата между рундовете (ms; 1…60 000) — политиката на продукта: екранът на мача първо дочаква кацането на последната плочка, показва „Няма повече ходове“ / „Край на раздаването“ за 1 s и едва тогава
   * резултатите, така че са нужни повече от неутралните 5 s, за да остане време за прочитането им. Фиксира се в конфигурацията на мача при старта. Продуктовият вход createDominoRuntime я задава; без нея — неутралната стойност на двигателя.
   */
  roundPauseMs?: number
  /** САМО ЗА ТЕСТОВЕ: инжектирана стратегия на бота (двигателят пада към резервния ход при грешка). Без нея — продуктовата стратегия. */
  botStrategy?: DominoBotStrategy
  /** Часовникът за ИЗМЕРВАНЕ на реалната продължителност на синхронните трайни записи (ms; по подразбиране performance.now). Не е игрово време. */
  workClock?: () => number
}

/** Какво задейства прехода ('infrastructure-pause' — компенсация на игровото време след блокиран запис). */
export type DominoRuntimeAction = 'client-command' | 'deal-end' | 'turn-timeout' | 'bot-act' | 'start-next-round' | 'infrastructure-pause'

/** Кодът на повредата (fail-closed): грешка на двигателя, несъответствие в runtime, неуспешно планиране на срок или неочаквана грешка. */
export type DominoRuntimeFaultCode = string

/**
 * Уведомленията към интеграцията (замразени; без скрити данни — изгледите се вземат с getDelivery). `instance` е уникалният за runtime номер
 * на конкретния мач (различен и при повторно използван `matchId`).
 */
export type DominoRuntimeNotification =
  | { kind: 'match-started'; matchId: string; instance: number; revision: number; seats: readonly string[] }
  | { kind: 'match-updated'; matchId: string; revision: number; prevRevision: number; trigger: 'client' | 'system'; action: DominoRuntimeAction; phase: DominoMatchPhase }
  /**
   * Точно веднъж на мач в рамките на runtime; `result` е фиксираният краен резултат на двигателя (не се преизчислява). НЕ е потвърждение
   * за предаване: интеграцията вика acknowledgeMatchResult(matchId, instance, revision) след като е предала резултата.
   */
  | { kind: 'match-finished'; matchId: string; instance: number; revision: number; result: Readonly<DominoMatchResult> }
  /** Fail-closed: мачът е спрян при нарушение на инвариант или неуспешно планиране; последното валидно състояние е запазено. */
  | { kind: 'match-faulted'; matchId: string; instance: number; revision: number; faultCode: DominoRuntimeFaultCode }
  /** Старт с неясен COMMIT (`startMatch` върна 'unconfirmed'), който се оказа НЕЗАПИСАН: мачът не е започнал (нищо не е записано; ефектите са върнати). */
  | { kind: 'match-start-failed'; matchId: string; instance: number }
  /**
   * Мач, възстановен от трайното хранилище при старт (Етап 4Г): състоянието (с компенсиран престой) е вече записано с ревизия +1 и регистрирано; има
   * точно един игрови таймер. Интеграцията взема пълния изглед с `getDelivery` (с `resync`), а не събития.
   */
  | { kind: 'match-recovered'; matchId: string; instance: number; revision: number; seats: readonly string[] }
  /**
   * Окончателният изход на клиентска команда, чийто запис е имал неясен COMMIT (`submitClientCommand` върна `pending`): 'accepted' — кандидатът се оказа
   * записан и е приет ТОЧНО веднъж (преди това идва `match-updated`; изгледът е `resync`); 'rejected' — доказано е незаписан, командата НЕ се изпълнява
   * по-късно (нов опит изисква ново действие на играча). Същото важи за ОТЛОЖЕНА команда (Етап 4Ж, R1): `pending` до следващия цикъл, после 'accepted' или
   * 'rejected' с причината на двигателя/runtime (без автоматично повторение). При повреда на мача (`match-faulted`) изходът на чакаща команда е 'rejected'
   * (отложена) или се установява от пълния изглед след автоматичното възстановяване (`match-recovered`, `resync`).
   */
  | { kind: 'command-resolved'; matchId: string; instance: number; actorId: string; revision: number; outcome: 'accepted' }
  | { kind: 'command-resolved'; matchId: string; instance: number; actorId: string; revision: number; outcome: 'rejected'; reason: DominoRuntimeRejectionReason }

/**
 * Получателят на уведомленията. ДОГОВОР: връща `undefined` (синхронен получател) или НАТИВЕН Promise (async функция). Синхронно изключение и
 * отхвърлен нативен Promise се броят като неуспешно уведомяване (без unhandledRejection). Друг thenable е нарушение на договора: неговият
 * `then` НЕ се извиква, уведомяването се брои за неуспешно. Успешно извикване или изпълнен Promise НЕ потвърждава предаването на резултата.
 */
export type DominoRuntimeListener = (notification: DominoRuntimeNotification) => unknown

/** Данните на масата за трайния запис при старт (Етап 4Б: `domino_match_tables`); капацитет, време за ход и цел идват от състоянието на мача. */
export type DominoRuntimeTableInput = {
  tableId: string
  creatorProfileId: string
  entryFee: number
  settings?: Readonly<Record<string, string | number | boolean | null>>
}

export type DominoPersistenceSnapshot = { revision: number; savedAt: number; stoppedAt?: number | null; state: DominoMatchState }

/** Резултатът на трайния запис (структурно съвместим с `DominoStoreWriteResult` на store-а от Етап 4Б). */
export type DominoPersistenceWrite =
  | { status: 'committed'; revision: number; verifiedAfterUnknown: boolean }
  | { status: 'failed'; reason: string; outcome: 'not-written' | 'unknown'; retryable: boolean; profileIds?: readonly string[] }

export type DominoPersistenceResolution =
  | { status: 'none' }
  | { status: 'written'; kind: 'create' | 'transition' | 'cancel'; matchId: string; revision: number }
  | { status: 'not-written'; kind: 'create' | 'transition' | 'cancel'; matchId: string }
  | { status: 'unknown'; kind: 'create' | 'transition' | 'cancel'; matchId: string }

/**
 * Трайният запис, който runtime ползва (структурен интерфейс — runtime не зависи от SQLite store-а; `DominoMatchStore` от Етап 4Б го изпълнява).
 * Всички методи са СИНХРОННИ и не хвърлят за очаквани откази; хвърлено изключение е дефект → fail-closed на засегнатия мач.
 */
export interface DominoRuntimePersistence {
  createMatch(input: { snapshot: DominoPersistenceSnapshot; table: DominoRuntimeTableInput & { matchId: string; capacity: 2 | 4; turnSeconds: 5 | 10 | 15 | 20 | 30; targetScore: number; startedAt: number }; effects?: readonly unknown[] }): DominoPersistenceWrite
  saveTransition(input: { snapshot: DominoPersistenceSnapshot; expectedRevision: number; effects?: readonly unknown[] }): DominoPersistenceWrite
  resolveUnconfirmed(matchId: string): DominoPersistenceResolution
  /** По избор (Етап 6): ефектите (напр. изплащане), изпълнявани в САМАТА транзакция на крайния преход. */
  effectsForFinish?(context: { matchId: string; revision: number; state: DominoMatchState }): readonly unknown[] | undefined
}

export type DominoRuntimeOptions = {
  limits?: Partial<DominoRuntimeLimits>
  onNotification?: DominoRuntimeListener
  /** Трайният запис (Етап 4В). Без него runtime е само в паметта (поведението на Етап 3Ж). */
  persistence?: DominoRuntimePersistence
  /**
   * Startup barrier (Етап 4Г): 'closed' — runtime не приема нови мачове (`module-not-ready`), а команда към непознат мач е отказана с
   * `module-not-ready`, докато възстановяването при старт не го отвори (`openAdmission`). По подразбиране 'open' (поведението от Етап 4В).
   */
  admission?: 'open' | 'closed'
}

/** График на неблокиращите повторни опити при повторяема грешка на базата (същият като `DOMINO_STORE_RETRY_DELAYS_MS` на store-а; тестът ги сравнява). */
export const DOMINO_RUNTIME_PERSIST_RETRY_DELAYS_MS: readonly number[] = Object.freeze([500, 1000, 2000, 4000, 8000, 15_000])

/** Причините на runtime (над причините на двигателя). */
export type DominoRuntimeRejectionReason =
  | DominoMatchRejectionReason
  | 'invalid-request'
  | 'unknown-match'
  | 'not-participant'
  | 'match-unavailable'
  | 'runtime-stopped'
  | 'runtime-busy'
  | 'overloaded'
  /** Трайният запис не е възможен сега (BUSY, неясен COMMIT, блокиран мач): нищо не е приложено от тази команда; повторението е безопасно. */
  | 'server-unavailable'
  /** Startup barrier (Етап 4Г): възстановяването при старт още не е приключило — команда към мач, който още не е възстановен. */
  | 'module-not-ready'

/**
 * Резултатът от клиентска команда: само статус и причина — без съобщения, грешки или вътрешно състояние.
 * `pending` (Етап 4В, корекция) НЕ е отказ: записът на командата има неясен COMMIT. Runtime пази точния кандидат и ще го приложи ТОЧНО веднъж, ако е
 * записан, или ще го отхвърли — окончателният изход идва с уведомлението `command-resolved`. Командата не се повтаря автоматично и не се изпълнява
 * по-късно, ако е доказано незаписана и е получен окончателен отказ. До изхода клиентът не бива да подава същата команда отново.
 */
export type DominoRuntimeCommandResult =
  | { status: 'accepted'; matchId: string; revision: number }
  | { status: 'rejected'; reason: DominoRuntimeRejectionReason }
  | { status: 'pending'; matchId: string }

export type DominoRuntimeStartRequest = {
  matchId: string
  /** Реалните участници (2 или 4); местата се разбъркват от runtime с криптографски източник. */
  playerIds: readonly string[]
  turnSeconds?: number
  targetScore?: number
  /** Данните на масата — ЗАДЪЛЖИТЕЛНИ при подаден `persistence` (записват се трайно заедно със старта); иначе се игнорират. */
  table?: DominoRuntimeTableInput
  /** Ефекти в САМАТА транзакция на старта (Етап 6: удръжка на входовете); подават се към store-а непроменени. */
  effects?: readonly unknown[]
}

export type DominoRuntimeStartRejection =
  | 'invalid-request'
  | 'duplicate-match'
  | 'capacity-exceeded'
  | 'retention-exceeded'
  | 'runtime-error'
  | 'runtime-stopped'
  | 'runtime-busy'
  /** Трайният запис на старта не е възможен сега (нищо не е записано; безопасно повторение със същата заявка). */
  | 'server-unavailable'
  /** Мекият бюджет на трайните записи в този цикъл е изчерпан: нищо не е записано; безопасно повторение (следващия цикъл). */
  | 'overloaded'
  /** Участник вече има активно участие в друг мач на Домино (`profileIds` в отговора). */
  | 'participant-busy'
  | 'table-already-started'
  /** Ефект на старта (напр. удръжка) е отказан: нищо не е записано. */
  | 'start-refused'
  /** Startup barrier (Етап 4Г): възстановяването при старт още не е приключило. */
  | 'module-not-ready'

export type DominoRuntimeStartResult =
  | { status: 'started'; matchId: string; instance: number; revision: number; seats: readonly string[] }
  /**
   * COMMIT на старта е неясен: мачът е ЗАДЪРЖАН (без изглед, срокове и команди) и runtime го проверява автоматично. Изход: 'match-started'
   * (записан — мачът става активен) или 'match-start-failed' (незаписан — нищо не е записано, ефектите са върнати).
   */
  | { status: 'unconfirmed'; matchId: string; instance: number; seats: readonly string[] }
  | { status: 'rejected'; reason: DominoRuntimeStartRejection; profileIds?: readonly string[] }

/**
 * Заявка за регистрация на мач, възстановен от трайното хранилище (Етап 4Г). `state` е СЛЕД компенсацията на престоя и вече е записано трайно с
 * `revision` (прочетената ревизия + 1): runtime само го регистрира — не го записва, не го променя, не тегли случайност и не разбърква наново.
 */
export type DominoRuntimeRestoreRequest = {
  matchId: string
  revision: number
  state: DominoMatchState
  /**
   * Етап 4Ж (D1): екземплярът (`instance`) на ПОВРЕДЕНИЯ мач в паметта, който това възстановяване заменя. Подмяната е атомарна в една критична секция (старият екземпляр
   * се освобождава, таймерите му се отменят, новият се регистрира с точно един срок) — никога два екземпляра за един мач. Без него (или при друг екземпляр / мач, който не е
   * повреден) съществуващ `matchId` е `duplicate-match`.
   */
  replacesInstance?: number
}

export type DominoRuntimeRestoreResult =
  | { status: 'restored'; matchId: string; instance: number; revision: number }
  | { status: 'rejected'; reason: 'invalid-request' | 'duplicate-match' | 'not-in-progress' | 'runtime-stopped' | 'runtime-busy' | 'runtime-error' }

/**
 * Етап 4Д — контролирано спиране на runtime. `beginStop` затваря приема и замразява времето (приемът на мачове и команди е отказан, всички игрови
 * таймери и планирани повторения са отменени); `settleForStop` довършва неясните записи (проверка в store-а), БЕЗ повторения и компенсации;
 * `getStopManifest` дава на оркестратора кои мачове, към коя ревизия и от кой момент може да получат маркер `stoppedAt`.
 */
export type DominoRuntimeStopBegin = { status: 'stopping' | 'already-stopping'; stoppedAt: number } | { status: 'busy' }

export type DominoRuntimeStopEntry = {
  matchId: string
  instance: number
  /** Ревизията в паметта (равна на трайната, когато `persistence` е 'clean' или 'blocked'; при 'unconfirmed' още не е доказана). */
  revision: number
  /**
   * 'clean' — трайната ревизия е равна на паметта; 'blocked' — неуспешни (сигурно незаписани) опити, игровото време е замразено от `freezeAt`;
   * 'unconfirmed' — неясен COMMIT, който още не е доказан: маркер НЕ се слага върху такава ревизия.
   */
  persistence: 'clean' | 'blocked' | 'unconfirmed'
  /** Моментът, от който игровото време е замразено по-рано от спирането (`blockedSince`); иначе null (= `stoppedAt` на спирането). */
  freezeAt: number | null
  lifecycle: 'active' | 'starting'
}

export type DominoRuntimeStopSettle = { written: number; notWritten: number; unknown: number; faulted: number; busy: boolean }

/** Повреден мач (Етап 4Ж, D1): предава се на получателя на повреди (възстановяването), за да започне автоматичен опит за възстановяване от трайното състояние. */
export type DominoRuntimeFault = { matchId: string; instance: number; faultCode: DominoRuntimeFaultCode }

/** Отговорът на потвърждението за предаден резултат. */
export type DominoRuntimeAcknowledgeResult =
  | { status: 'confirmed' }
  | { status: 'already-confirmed' }
  | { status: 'rejected'; reason: 'invalid-request' | 'unknown-match' | 'stale-acknowledgement' | 'not-finished' }

/** Състоянието на предаването на крайния резултат: чака потвърждение, неуспешно уведомяване, потвърдено от интеграцията. */
export type DominoRuntimeResultDelivery = 'pending' | 'failed' | 'confirmed'

/** Непотвърден краен резултат (за повторно предаване от интеграцията). */
export type DominoRuntimeUndeliveredResult = { matchId: string; instance: number; revision: number; delivery: 'pending' | 'failed' }

/**
 * Защитеният изглед за получател в текущата ревизия (замразен; споделен между всички връзки на същия получател). `events` са защитените събития
 * на прехода `prevRevision → revision` за същия получател: клиент с ревизия `prevRevision` получава събитията, иначе — пълния изглед.
 */
export type DominoRuntimeDelivery = {
  matchId: string
  revision: number
  prevRevision: number
  audience: 'participant' | 'public'
  view: DominoMatchView
  events: readonly DominoMatchEventView[]
  /** true — прехвърлянето на ревизията е без игрови събития, но времената са променени (компенсация): клиентът взема `view`, не `events`. */
  resync?: true
}

/** 'starting' — старт с неясен COMMIT: мачът е задържан до проверка (без изглед, срокове и команди). */
export type DominoRuntimeLifecycle = 'starting' | 'active' | 'finished' | 'faulted'

/** Състоянието на трайния запис на мача: нормално, блокиран запис (повторяема грешка) или неясен COMMIT с запазен кандидат. */
export type DominoRuntimePersistenceInfo = { state: 'off' | 'ok' | 'blocked' | 'unconfirmed'; blockedSince: number | null; attempts: number; retryScheduled: boolean }

/** Сървърна диагностика на мач (никога към клиент). */
export type DominoRuntimeMatchInfo = {
  matchId: string
  instance: number
  lifecycle: DominoRuntimeLifecycle
  revision: number
  phase: DominoMatchPhase
  result: Readonly<DominoMatchResult> | null
  /** Дължимото действие; при претоварване то може да чака в подредената опашка (`timerQueued`) — винаги има срок или изрична повреда. */
  timer: { kind: DominoDueAction['kind']; dueAt: number } | null
  timerQueued: boolean
  releaseScheduled: boolean
  finishNotified: boolean
  resultDelivery: DominoRuntimeResultDelivery | null
  faultCode: DominoRuntimeFaultCode | null
  cachedDeliveries: number
  persistence: DominoRuntimePersistenceInfo
}

/** Броячи на runtime (евтини; без история и без постоянни записи). */
export type DominoRuntimeStats = {
  matches: number
  activeMatches: number
  finishedMatches: number
  finishedConfirmed: number
  finishedUndelivered: number
  faultedMatches: number
  retainedMatches: number
  activeGameTimers: number
  releaseTimers: number
  overdueQueue: number
  maxOverdueQueue: number
  timersArmed: number
  timersKept: number
  timersCancelled: number
  timerCallbacks: number
  staleCallbacks: number
  prematureCallbacks: number
  deferredCallbacks: number
  transitions: number
  clientAccepted: number
  clientRejected: number
  nonParticipantRejections: number
  systemAccepted: number
  overloadRejections: number
  actorOverloadRejections: number
  busyRejections: number
  clockRegressions: number
  notifications: number
  notificationErrors: number
  asyncNotificationErrors: number
  listenerContractErrors: number
  resultsConfirmed: number
  releaseRefusals: number
  duplicateAcknowledgements: number
  rejectedAcknowledgements: number
  capacityRejections: number
  retentionRejections: number
  evictions: number
  schedulerErrors: number
  callbackErrors: number
  startErrors: number
  viewsBuilt: number
  viewCacheHits: number
  viewErrors: number
  cachedDeliveries: number
  maxTurnClientLoad: number
  maxTurnSystemLoad: number
  faults: number
  released: number
  // Трайният запис (Етап 4В).
  persistWrites: number
  persistWriteMs: number
  persistMaxWriteMs: number
  /** Отделни синхронни операции, продължили колкото целия бюджет на цикъла или повече (мекият бюджет не ги прекъсва). */
  persistWritesOverBudget: number
  persistCommitted: number
  persistNotWritten: number
  persistUnknown: number
  persistResolvedWritten: number
  persistResolvedNotWritten: number
  persistResolveUnknown: number
  persistRetries: number
  persistRetryDeferrals: number
  persistClientBudgetRejections: number
  persistSystemBudgetDeferrals: number
  persistMaxTurnMs: number
  persistTurnOverruns: number
  persistRefusals: number
  compensations: number
  compensatedMs: number
  persistFaults: number
  staleRetryCallbacks: number
  /** Събуждания на блокирани мачове след първия доказан успешен запис (ускоряване на възстановяването — виж раздел 29). */
  persistWakeups: number
  /** Мачове, регистрирани от възстановяването при старт (Етап 4Г). */
  restored: number
  retryTimers: number
  blockedMatches: number
  unconfirmedMatches: number
  // Етап 4Ж: отложени клиентски команди (R1) и автоматично възстановяване на повредени мачове (D1).
  persistClientDeferred: number
  persistDeferredExecuted: number
  persistDeferredRejected: number
  persistDeferralRefusals: number
  deferredQueue: number
  maxDeferredQueue: number
  faultHandoffs: number
  faultReplacements: number
}

/** Runtime на Домино в паметта. */
export interface DominoRuntime {
  /** Стартира мач с реалните участници (2 или 4). Местата се разбъркват криптографски; дублиран активен `matchId` се отказва. */
  startMatch(request: unknown): DominoRuntimeStartResult
  /**
   * Регистрация на мач, възстановен от хранилището (Етап 4Г): валидира състоянието, регистрира мача с ТОЧНО един игрови таймер и публикува
   * 'match-recovered'. Не записва, не променя състоянието и не тегли случайност. Позволена е и зад затворената бариера; не се отказва заради
   * `maxMatches` (възстановеният мач е вече поето задължение), но приключил мач никога не се регистрира.
   */
  restoreMatch(request: unknown): DominoRuntimeRestoreResult
  /**
   * Етап 4Ж (D1): получател на повредени мачове (единствен; `null` го премахва). Вика се синхронно при всяко преминаване на мач в `faulted` и НЕ бива да вика runtime
   * наново (само да планира работа за по-късно). Възстановяването го регистрира при `start()`; изключение на получателя се брои и не пречи на runtime.
   */
  setFaultHandler(handler: ((fault: DominoRuntimeFault) => void) | null): void
  /** Етап 4Ж (D1): мачовете в паметта, които в момента са `faulted` (за получател, регистриран по-късно). */
  listFaultedMatches(): readonly DominoRuntimeFault[]
  /** Startup barrier: затворена — нови мачове и команди към непознат мач се отказват с 'module-not-ready'. Идемпотентно; не засяга регистрираните мачове. */
  closeAdmission(): void
  openAdmission(): void
  readonly admission: 'open' | 'closed'
  /** Довереното монотонно време на runtime (същият часовник като на игровите срокове) — за възстановяването при старт. */
  trustedNow(): number
  /**
   * КЛИЕНТСКИ вход: `actorId` е довереният идентификатор от автентикираната сесия (никога от данните); `command` е недоверен вход
   * (`place`, `draw`, `leave`, `resume` с `matchId`). Системни команди, време, стратегия и случайност не се приемат.
   */
  submitClientCommand(matchId: unknown, actorId: unknown, command: unknown): DominoRuntimeCommandResult
  /** Защитеният изглед и събитията на получателя за текущата ревизия (кеширани за ревизията); null — непознат, спрян или повреден мач. */
  getDelivery(matchId: unknown, viewerId: unknown): DominoRuntimeDelivery | null
  /** Фиксираният краен резултат (замразен) или null. */
  getMatchResult(matchId: unknown): Readonly<DominoMatchResult> | null
  /**
   * Потвърждение, че интеграцията е предала крайния резултат на конкретния мач (`instance` и `revision` от 'match-finished'). Идемпотентно;
   * старо потвърждение (друг instance или ревизия) не засяга друг мач. Само потвърден резултат се освобождава автоматично.
   */
  acknowledgeMatchResult(matchId: unknown, instance: unknown, revision: unknown): DominoRuntimeAcknowledgeResult
  /** Непотвърдените крайни резултати (за повторно предаване). */
  listUndeliveredResults(): readonly DominoRuntimeUndeliveredResult[]
  /** Сървърна диагностика; null за непознат мач. */
  getMatchInfo(matchId: unknown): DominoRuntimeMatchInfo | null
  /** Дълбоко копие на авторитетното състояние — САМО за сървъра (бъдещото persistence); съдържа скрити данни, никога към клиент. */
  getMatchStateCopy(matchId: unknown): DominoMatchState | null
  /**
   * Изрично освобождаване: приключил мач — САМО с потвърден резултат (непотвърден — никога, включително след спиране); повреден мач без
   * краен резултат; след спиране — и активен. Активен мач на работещ runtime не се освобождава. false — отказ (нищо не се променя).
   */
  releaseMatch(matchId: unknown): boolean
  /** Броячите. */
  getStats(): DominoRuntimeStats
  /** Безопасно спиране: отменя всички таймери, отказва нови команди, запазва фиксираните резултати и състояния за предаване. */
  stop(): void
  /**
   * Етап 4Д, стъпка 1: затваря приема на нови мачове и команди, отменя игровите таймери и планираните повторения и замразява времето в момента
   * `stoppedAt` (довереното време). Идемпотентно: повторно извикване връща 'already-stopping' със същия момент и няма ефект. 'busy' — вика се от критична
   * секция (напр. получател на уведомление): повторете в следващия цикъл.
   */
  beginStop(): DominoRuntimeStopBegin
  /**
   * Етап 4Д, стъпка 2: довършва започнатите операции по трайно записване — всеки мач с неясен COMMIT се проверява в store-а (ревизия + контролна сума):
   * записан кандидат се приема точно веднъж (с уведомленията), незаписан отпада. НЕ планира повторения и компенсации; недоказан остава неясен.
   */
  settleForStop(): DominoRuntimeStopSettle
  /** Етап 4Д, стъпка 3: мачовете, които могат да получат маркер `stoppedAt` (активни/стартиращи), с ревизия и момент на замразяване; без `persistence` — празен. */
  getStopManifest(): readonly DominoRuntimeStopEntry[]
  readonly stopped: boolean
}

// ── Вътрешни типове ─────────────────────────────────────────────────────────

/** Игровият срок на мача: Node таймер или (при претоварване) място в подредената опашка на просрочените срокове. */
type GameTimer = { handle: DominoTimerHandle | null; queued: boolean; key: string; kind: DominoDueAction['kind']; dueAt: number; generation: number }
type LifecycleTimer = { handle: DominoTimerHandle; generation: number }
/** Отложено извикване „скоро“: setImmediate или резервно setTimer(0) (за правилната отмяна). */
type SoonCall = { handle: DominoTimerHandle; viaTimer: boolean }
type DrainCall = SoonCall & { generation: number }
type Category = 'active' | 'confirmed' | 'undelivered' | 'faulted'
/** Отложена клиентска команда (Етап 4Ж, R1): копие на ВАЛИДНАТА команда и сървърният момент на получаване (доверено време, не времето на изпълнение). */
type DeferredCommand = { actorId: string; command: unknown; receivedAt: number }
/** Таймерът на повторните опити за трайния запис на мача (отделен от игровия срок; най-много един). */
type RetryTimer = { handle: DominoTimerHandle; generation: number }

/**
 * Подготвеният преход: ВСИЧКО, което е нужно след трайния запис (приемане в паметта, срок, уведомления). Изчислява се ПРЕДИ записа и не се
 * преизчислява след него — затова неясен COMMIT запазва точния кандидат, а неговото приемане не вика отново двигателя, стратегията и случайността.
 */
type Prepared = {
  next: DominoMatchState
  events: readonly DominoMatchEvent[]
  due: DominoDueAction | null
  publicDelivery: DominoRuntimeDelivery
  finalResult: Readonly<DominoMatchResult> | null
  trigger: 'client' | 'system'
  action: DominoRuntimeAction
  /** Подателят на клиентската команда (за `command-resolved` след неясен COMMIT); null при системно действие и старт. */
  actorId: string | null
  now: number
  /** Времената са променени без игрови събития (компенсация): клиентът взема пълния изглед. */
  resync: boolean
  /** Преходът е компенсацията на блокиран запис (не удвоява компенсацията при приемане след неясен COMMIT). */
  compensation: boolean
}

/** Състоянието на трайния запис на един мач (всичко се пази САМО при подаден `persistence`). */
type PersistState = {
  /** Времето на ПЪРВИЯ неуспешен (или неясен) опит от текущата серия; null — няма блокиране. Игровото време се замразява от този момент. */
  blockedSince: number | null
  /** Брой повторни опити в серията (индекс в графика на backoff). */
  attempts: number
  retry: RetryTimer | null
  /** Неясен COMMIT: точният кандидат, чакащ проверка в store-а (ревизия + контролна сума). `create` — старт на мача. */
  unconfirmed: { prepared: Prepared; create: boolean } | null
  /** Записаните тегления на случайност на последния неуспешен системен опит (повторение без нови случайни решения). */
  replay: { roundNo: number; draws: number[] } | null
}

/** Най-малкият интервал между две събуждания на блокирани мачове (защита от буря при нестабилна база). */
const WAKE_MIN_INTERVAL_MS = 250

/** Повторяемите причини на store-а: временна недостъпност на базата. Всичко друго при „не е записано“ е дефект или несъответствие → fail-closed. */
const TRANSIENT_REASONS: ReadonlySet<string> = new Set(['busy', 'locked', 'disk-full', 'io-error'])

/** Източник на случайност, който повтаря записаните тегления на неуспешния опит (после — свежи, които също се записват). */
class ReplayRandom implements DominoRandomSource {
  position = 0
  constructor(private readonly inner: DominoRandomSource, readonly draws: number[]) {}
  nextInt(maxExclusive: number): number {
    if (this.position < this.draws.length) {
      const recorded = this.draws[this.position]!
      if (Number.isSafeInteger(recorded) && recorded >= 0 && recorded < maxExclusive) {
        this.position += 1
        return recorded
      }
      this.draws.length = this.position // несъвместим запис: остатъкът се отхвърля
    }
    const fresh = this.inner.nextInt(maxExclusive)
    this.draws.push(fresh)
    this.position += 1
    return fresh
  }
}

type MatchEntry = {
  readonly matchId: string
  readonly instance: number
  state: DominoMatchState
  revision: number
  prevRevision: number
  lifecycle: DominoRuntimeLifecycle
  /** Суровите събития САМО на последния приет преход (сървърни; проектират се за получател при поискване). */
  lastEvents: readonly DominoMatchEvent[]
  /** Изгледите на текущата ревизия по получател ('public' или 'p:<участник>'); изчиства се при всяка нова ревизия. */
  cache: Map<string, DominoRuntimeDelivery>
  timer: GameTimer | null
  releaseTimer: LifecycleTimer | null
  result: Readonly<DominoMatchResult> | null
  finishNotified: boolean
  delivery: DominoRuntimeResultDelivery | null
  faultCode: DominoRuntimeFaultCode | null
  turnClientCount: number
  /** Най-много една отложена команда на мач (Етап 4Ж, R1); изпълнява се ПРЕДИ срока на мача, ако е получена по-рано от него. */
  deferred: DeferredCommand | null
  /** Ревизията е без игрови събития, но с променени времена (компенсация): изгледите отиват с `resync`. */
  resync: boolean
  persist: PersistState
}

type Pending = { entry: MatchEntry; notification: DominoRuntimeNotification }

/** Вътрешен резултат на прехода: приет/отказан или „трайният запис не успя“ (кандидатът НЕ е активен; мачът е блокиран или има неясен COMMIT). */
const PERSIST_FAILED = Object.freeze({ status: 'persist-failed' as const })
type TransactResult = DominoRuntimeCommandResult | typeof PERSIST_FAILED

const BUSY_STOP: DominoRuntimeStopBegin = Object.freeze({ status: 'busy' as const })
const PUBLIC_AUDIENCE = 'public'
const START_KEYS: readonly string[] = ['matchId', 'playerIds', 'turnSeconds', 'targetScore', 'table', 'effects']
const OPTION_KEYS: readonly string[] = ['limits', 'onNotification', 'persistence', 'admission']
const DEPENDENCY_KEYS: readonly string[] = ['clock', 'scheduler', 'random', 'seedSource', 'seatRandom', 'botStrategy', 'workClock', 'dealMsFor', 'roundPauseMs']
const SCHEDULER_FAILURE = 'scheduler-failure'

class RuntimeInconsistency extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RuntimeInconsistency'
  }
}

const rejectionCache = new Map<string, Readonly<{ status: 'rejected'; reason: string }>>()
function rejected<R extends string>(reason: R): { status: 'rejected'; reason: R } {
  let value = rejectionCache.get(reason)
  if (value === undefined) {
    value = Object.freeze({ status: 'rejected' as const, reason })
    rejectionCache.set(reason, value)
  }
  return value as { status: 'rejected'; reason: R }
}
const CONFIRMED: DominoRuntimeAcknowledgeResult = Object.freeze({ status: 'confirmed' })
const ALREADY_CONFIRMED: DominoRuntimeAcknowledgeResult = Object.freeze({ status: 'already-confirmed' })

/** Идентификатор на мач, участник или получател: непразен низ с ограничена дължина (същото правило като в двигателя). */
function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= DOMINO_MAX_PLAYER_ID_LENGTH && value.trim() !== ''
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}

/** Идентичността на дължимото действие: видът, срокът и цялата системна команда (мач, рунд, ход, място, поколение, срок на бота). */
function dueKey(due: DominoDueAction): string {
  return `${due.dueAt}|${JSON.stringify(due.command)}`
}

/** Текущият жизнен цикъл без стесняване на типа от контролния поток (мачът може да се е променил по време на извикванията). */
function lifecycleOf(entry: { lifecycle: DominoRuntimeLifecycle }): DominoRuntimeLifecycle {
  return entry.lifecycle
}

function faultCodeOf(error: unknown): DominoRuntimeFaultCode {
  return error instanceof DominoEngineError ? error.code : error instanceof RuntimeInconsistency ? 'runtime-inconsistency' : 'unexpected-error'
}

function isRandomSource(value: unknown): value is DominoRandomSource {
  return typeof value === 'object' && value !== null && typeof (value as DominoRandomSource).nextInt === 'function'
}

function readLimits(input: unknown): DominoRuntimeLimits {
  if (input === undefined) return { ...DOMINO_RUNTIME_DEFAULT_LIMITS }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new DominoRuntimeError('invalid-config', 'limits: expected an object')
  const limits: DominoRuntimeLimits = { ...DOMINO_RUNTIME_DEFAULT_LIMITS }
  for (const key of Object.keys(input)) {
    if (!(key in DOMINO_RUNTIME_LIMIT_BOUNDS)) throw new DominoRuntimeError('invalid-config', `limits.${key}: unknown limit`)
    const value: unknown = (input as Record<string, unknown>)[key]
    const [min, max] = DOMINO_RUNTIME_LIMIT_BOUNDS[key as keyof DominoRuntimeLimits]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new DominoRuntimeError('invalid-config', `limits.${key}: expected an integer in [${min}, ${max}]`)
    limits[key as keyof DominoRuntimeLimits] = value
  }
  if (limits.maxClientCommandsPerMatchPerTurn > limits.maxClientCommandsPerTurn) throw new DominoRuntimeError('invalid-config', 'limits: the per-match budget cannot exceed the total budget')
  if (limits.maxClientCommandsPerActorPerTurn > limits.maxClientCommandsPerTurn) throw new DominoRuntimeError('invalid-config', 'limits: the per-actor budget cannot exceed the total budget')
  if (limits.maxPersistedClientWorkMsPerTurn > limits.maxPersistedWorkMsPerTurn) throw new DominoRuntimeError('invalid-config', 'limits: the client share of the persisted work budget cannot exceed the total')
  return limits
}

/** Заявка за старт: обикновен обект с позволените полета, всяко прочетено веднъж; иначе null. */
function readStartRequest(request: unknown): { matchId: string; playerIds: unknown[]; turnSeconds: unknown; targetScore: unknown; table: unknown; effects: readonly unknown[] | undefined } | null {
  try {
    if (typeof request !== 'object' || request === null || Array.isArray(request)) return null
    const proto: unknown = Object.getPrototypeOf(request)
    if (proto !== Object.prototype && proto !== null) return null
    const keys = Object.keys(request)
    if (keys.some((key) => !START_KEYS.includes(key))) return null
    const record = request as Record<string, unknown>
    const matchId = record.matchId
    const playerIds = record.playerIds
    const turnSeconds = record.turnSeconds
    const targetScore = record.targetScore
    const table = record.table
    const effects = record.effects
    if (!isId(matchId) || !Array.isArray(playerIds) || playerIds.length > 8) return null
    if (turnSeconds !== undefined && typeof turnSeconds !== 'number') return null
    if (targetScore !== undefined && typeof targetScore !== 'number') return null
    if (effects !== undefined && (!Array.isArray(effects) || effects.length > 16 || effects.some((effect: unknown) => typeof effect !== 'function'))) return null
    return { matchId, playerIds: Array.from(playerIds as unknown[]), turnSeconds, targetScore, table, effects: effects === undefined ? undefined : Array.from(effects as unknown[]) }
  } catch {
    return null
  }
}

function restoreRejected<R extends Extract<DominoRuntimeRestoreResult, { status: 'rejected' }>['reason']>(reason: R): { status: 'rejected'; reason: R } {
  return Object.freeze({ status: 'rejected' as const, reason })
}

/** Заявка за възстановяване: обикновен обект със състоянието на двигателя, проверено с валидатора на двигателя; иначе null. */
function readRestoreRequest(request: unknown): DominoRuntimeRestoreRequest | null {
  try {
    if (typeof request !== 'object' || request === null || Array.isArray(request)) return null
    const proto: unknown = Object.getPrototypeOf(request)
    if (proto !== Object.prototype && proto !== null) return null
    const record = request as Record<string, unknown>
    if (Object.keys(record).some((key) => key !== 'matchId' && key !== 'revision' && key !== 'state' && key !== 'replacesInstance')) return null
    const { matchId, revision, state, replacesInstance } = record
    if (!isId(matchId) || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return null
    if (replacesInstance !== undefined && (typeof replacesInstance !== 'number' || !Number.isSafeInteger(replacesInstance) || replacesInstance < 1)) return null
    if (typeof state !== 'object' || state === null || (state as { matchId?: unknown }).matchId !== matchId) return null
    if (findDominoMatchViolations(state as DominoMatchState).length > 0) return null
    return { matchId, revision, state: cloneDominoMatchState(state as DominoMatchState), ...(replacesInstance === undefined ? {} : { replacesInstance }) }
  } catch {
    return null
  }
}

/** Данните на масата: обикновен обект с позволените полета; създателят е участник. Иначе null (store-ът проверява и всичко останало). */
function readTableInput(table: unknown, playerIds: readonly unknown[]): DominoRuntimeTableInput | null {
  try {
    if (typeof table !== 'object' || table === null || Array.isArray(table)) return null
    const proto: unknown = Object.getPrototypeOf(table)
    if (proto !== Object.prototype && proto !== null) return null
    const record = table as Record<string, unknown>
    if (Object.keys(record).some((key) => !['tableId', 'creatorProfileId', 'entryFee', 'settings'].includes(key))) return null
    const { tableId, creatorProfileId, entryFee, settings } = record
    if (!isId(tableId) || !isId(creatorProfileId) || !playerIds.includes(creatorProfileId)) return null
    if (typeof entryFee !== 'number' || !Number.isSafeInteger(entryFee) || entryFee < 0) return null
    if (settings !== undefined && (typeof settings !== 'object' || settings === null || Array.isArray(settings))) return null
    return { tableId, creatorProfileId, entryFee, ...(settings === undefined ? {} : { settings: settings as DominoRuntimeTableInput['settings'] }) }
  } catch {
    return null
  }
}

/** Вграденият `then` на нативния Promise, взет при зареждането (не зависи от подменен `then` на конкретен обект). */
const NATIVE_THEN = Promise.prototype.then

/** Какво е върнал получателят: нищо (или обикновена стойност), нативен Promise или чужд thenable (нарушение на договора). */
function classifyOutcome(value: unknown): 'plain' | 'promise' | 'foreign-thenable' {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return 'plain'
  if (value instanceof Promise) return 'promise'
  try {
    return typeof (value as { then?: unknown }).then === 'function' ? 'foreign-thenable' : 'plain'
  } catch {
    return 'foreign-thenable' // хвърлящ getter за `then`
  }
}

// ── Ядрото ─────────────────────────────────────────────────────────────────

/**
 * ВЪТРЕШЕН вход: runtime със зададени зависимости (часовник, scheduler, източници на случайност, тестова стратегия). Продукционният код вика
 * само createDominoRuntime. Невалидна конфигурация → DominoRuntimeError('invalid-config').
 */
export function createDominoRuntimeWithDependencies(dependencies: DominoRuntimeDependencies, options: DominoRuntimeOptions = {}): DominoRuntime {
  return new DominoMatchRuntime(dependencies, options)
}

class DominoMatchRuntime implements DominoRuntime {
  readonly #clock: DominoRuntimeClock
  readonly #scheduler: DominoRuntimeScheduler
  readonly #random: DominoRandomSource
  readonly #seedSource: DominoRandomSource
  readonly #seatRandom: DominoRandomSource
  readonly #dealMsFor: ((playerCount: number) => number) | null
  readonly #roundPauseMs: number | null
  readonly #botStrategy: DominoBotStrategy | undefined
  readonly #limits: DominoRuntimeLimits
  readonly #listener: DominoRuntimeListener | undefined
  readonly #persistence: DominoRuntimePersistence | null
  readonly #workClock: () => number
  /** Startup barrier (Етап 4Г): false — нови мачове и команди към непознат мач се отказват с 'module-not-ready'. */
  #admissionOpen = true
  /** Етап 4Д: моментът, в който приемът е затворен и времето е замразено (null — не е спиран). */
  #stopBeganAt: number | null = null
  readonly #matches = new Map<string, MatchEntry>()
  /** Броят на мачовете по категория (поддържа се при всяка промяна — без обхождане при старт). */
  readonly #counts: Record<Category, number> = { active: 0, confirmed: 0, undelivered: 0, faulted: 0 }
  /** Приключилите с потвърден резултат по реда на потвърждението (кандидати за изместване при пълен капацитет). */
  readonly #confirmed = new Set<MatchEntry>()
  /** Подредената опашка на просрочените срокове (по срок, после по реда на постъпване); всеки мач — най-много веднъж. */
  readonly #overdue: MatchEntry[] = []
  #drainTimer: DrainCall | null = null
  /** Отложените клиентски команди по реда на получаване (Етап 4Ж, R1); всеки мач — най-много веднъж. Ограничена от `maxDeferredClientCommands`. */
  readonly #deferred: MatchEntry[] = []
  /** Получателят на повредени мачове (Етап 4Ж, D1). */
  #faultHandler: ((fault: DominoRuntimeFault) => void) | null = null
  #stopped = false
  /** Вътре в преход или в уведомяването: всяко повторно влизане е отказано / отложено. */
  #busy = false
  /** Последното подадено време (монотонно за целия runtime, включително при отказани команди). */
  #lastNow = 0
  #generation = 0
  #nextInstance = 0
  #activeGameTimers = 0
  #releaseTimers = 0
  #retryTimers = 0
  /** Играещото време на последното събуждане на блокирани мачове (най-много едно на WAKE_MIN_INTERVAL_MS). */
  #lastWakeAt = Number.NEGATIVE_INFINITY
  // Бюджетът на текущия цикъл на event loop.
  /** Подновяването на бюджета (setImmediate или резервно setTimer(0)); null — няма планирано. */
  #turnReset: SoonCall | null = null
  #turnClientCount = 0
  #turnSystemCount = 0
  /** Реалното време (ms) на трайните синхронни записи в текущия цикъл: общо и само от клиентски команди (мек бюджет). */
  #turnWorkMs = 0
  #turnClientWorkMs = 0
  #turnOverrun = false
  readonly #turnTouched = new Set<MatchEntry>()
  /** Командите на подател в текущия цикъл; най-много maxClientCommandsPerTurn записа (само преброени команди), изчиства се всеки цикъл. */
  readonly #turnActors = new Map<string, number>()
  readonly #stats = {
    maxOverdueQueue: 0,
    timersArmed: 0, timersKept: 0, timersCancelled: 0, timerCallbacks: 0, staleCallbacks: 0, prematureCallbacks: 0, deferredCallbacks: 0,
    transitions: 0, clientAccepted: 0, clientRejected: 0, nonParticipantRejections: 0, systemAccepted: 0, overloadRejections: 0,
    actorOverloadRejections: 0, busyRejections: 0, clockRegressions: 0, notifications: 0, notificationErrors: 0, asyncNotificationErrors: 0,
    listenerContractErrors: 0, releaseRefusals: 0, resultsConfirmed: 0, duplicateAcknowledgements: 0, rejectedAcknowledgements: 0, capacityRejections: 0, retentionRejections: 0, evictions: 0,
    schedulerErrors: 0, callbackErrors: 0, startErrors: 0, viewsBuilt: 0, viewCacheHits: 0, viewErrors: 0, maxTurnClientLoad: 0,
    maxTurnSystemLoad: 0, faults: 0, released: 0,
    persistWrites: 0, persistWriteMs: 0, persistMaxWriteMs: 0, persistWritesOverBudget: 0, persistCommitted: 0, persistNotWritten: 0, persistUnknown: 0,
    persistResolvedWritten: 0, persistResolvedNotWritten: 0, persistResolveUnknown: 0, persistRetries: 0, persistRetryDeferrals: 0,
    persistClientBudgetRejections: 0, persistSystemBudgetDeferrals: 0, persistMaxTurnMs: 0, persistTurnOverruns: 0, persistRefusals: 0,
    compensations: 0, compensatedMs: 0, persistFaults: 0, staleRetryCallbacks: 0, persistWakeups: 0, restored: 0,
    persistClientDeferred: 0, persistDeferredExecuted: 0, persistDeferredRejected: 0, persistDeferralRefusals: 0, maxDeferredQueue: 0, faultHandoffs: 0, faultReplacements: 0,
  }

  constructor(dependencies: DominoRuntimeDependencies, options: DominoRuntimeOptions) {
    if (typeof dependencies !== 'object' || dependencies === null) throw new DominoRuntimeError('invalid-config', 'dependencies: expected an object')
    if (Object.keys(dependencies).some((key) => !DEPENDENCY_KEYS.includes(key))) throw new DominoRuntimeError('invalid-config', 'dependencies: unexpected field')
    if (typeof dependencies.clock?.now !== 'function') throw new DominoRuntimeError('invalid-config', 'dependencies.clock: expected { now() }')
    const scheduler = dependencies.scheduler
    if (typeof scheduler !== 'object' || scheduler === null || ['setTimer', 'clearTimer', 'setImmediate', 'clearImmediate'].some((name) => typeof (scheduler as unknown as Record<string, unknown>)[name] !== 'function')) {
      throw new DominoRuntimeError('invalid-config', 'dependencies.scheduler: expected setTimer, clearTimer, setImmediate and clearImmediate')
    }
    for (const name of ['random', 'seedSource', 'seatRandom'] as const) {
      if (dependencies[name] !== undefined && !isRandomSource(dependencies[name])) throw new DominoRuntimeError('invalid-config', `dependencies.${name}: expected a random source`)
    }
    if (dependencies.botStrategy !== undefined && typeof dependencies.botStrategy !== 'function') throw new DominoRuntimeError('invalid-config', 'dependencies.botStrategy: expected a function')
    if (dependencies.workClock !== undefined && typeof dependencies.workClock !== 'function') throw new DominoRuntimeError('invalid-config', 'dependencies.workClock: expected a function')
    if (dependencies.dealMsFor !== undefined && typeof dependencies.dealMsFor !== 'function') throw new DominoRuntimeError('invalid-config', 'dependencies.dealMsFor: expected a function')
    if (dependencies.roundPauseMs !== undefined && !(Number.isSafeInteger(dependencies.roundPauseMs) && dependencies.roundPauseMs >= 1 && dependencies.roundPauseMs <= 60_000)) throw new DominoRuntimeError('invalid-config', 'dependencies.roundPauseMs: expected an integer in [1, 60000]')
    if (typeof options !== 'object' || options === null || Object.keys(options).some((key) => !OPTION_KEYS.includes(key))) throw new DominoRuntimeError('invalid-config', 'options: only limits, onNotification, persistence and admission are accepted')
    const persistence = options.persistence
    if (persistence !== undefined) {
      const record = persistence as unknown as Record<string, unknown>
      if (typeof persistence !== 'object' || persistence === null || ['createMatch', 'saveTransition', 'resolveUnconfirmed'].some((name) => typeof record[name] !== 'function') || (record.effectsForFinish !== undefined && typeof record.effectsForFinish !== 'function')) {
        throw new DominoRuntimeError('invalid-config', 'options.persistence: expected { createMatch, saveTransition, resolveUnconfirmed }')
      }
    }
    if (options.onNotification !== undefined && typeof options.onNotification !== 'function') throw new DominoRuntimeError('invalid-config', 'options.onNotification: expected a function')
    this.#clock = dependencies.clock
    this.#scheduler = scheduler
    this.#random = dependencies.random ?? createCryptoDominoRandomSource()
    this.#seedSource = dependencies.seedSource ?? createCryptoDominoRandomSource()
    this.#seatRandom = dependencies.seatRandom ?? createCryptoDominoRandomSource()
    this.#dealMsFor = dependencies.dealMsFor ?? null
    this.#roundPauseMs = dependencies.roundPauseMs ?? null
    this.#botStrategy = dependencies.botStrategy
    this.#limits = readLimits(options.limits)
    this.#listener = options.onNotification
    if (options.admission !== undefined && options.admission !== 'open' && options.admission !== 'closed') throw new DominoRuntimeError('invalid-config', 'options.admission: expected open or closed')
    this.#admissionOpen = options.admission !== 'closed'
    this.#persistence = options.persistence ?? null
    this.#workClock = dependencies.workClock ?? ((): number => performance.now())
  }

  get stopped(): boolean {
    return this.#stopped
  }

  // ── Startup barrier и възстановяване при старт (Етап 4Г) ──

  get admission(): 'open' | 'closed' {
    return this.#admissionOpen ? 'open' : 'closed'
  }

  setFaultHandler(handler: ((fault: DominoRuntimeFault) => void) | null): void {
    if (handler !== null && typeof handler !== 'function') throw new DominoRuntimeError('invalid-config', 'setFaultHandler: expected a function or null')
    this.#faultHandler = handler
  }

  listFaultedMatches(): readonly DominoRuntimeFault[] {
    const list: DominoRuntimeFault[] = []
    for (const entry of this.#matches.values()) {
      if (entry.lifecycle === 'faulted') list.push(Object.freeze({ matchId: entry.matchId, instance: entry.instance, faultCode: entry.faultCode ?? 'unexpected-error' }))
    }
    return Object.freeze(list)
  }

  closeAdmission(): void {
    this.#admissionOpen = false
  }

  openAdmission(): void {
    this.#admissionOpen = true
  }

  trustedNow(): number {
    return this.#takeNow(null)
  }

  restoreMatch(request: unknown): DominoRuntimeRestoreResult {
    if (this.#stopped) return restoreRejected('runtime-stopped')
    if (this.#busy) {
      this.#stats.busyRejections += 1
      return restoreRejected('runtime-busy')
    }
    this.#recoverScheduling()
    const parsed = readRestoreRequest(request)
    if (parsed === null) return restoreRejected('invalid-request')
    // Съществуващ мач може да се замени САМО ако е повреден и заявката изрично назовава ТОЗИ екземпляр (Етап 4Ж, D1): така в паметта никога няма два екземпляра.
    const existing = this.#matches.get(parsed.matchId)
    if (existing !== undefined && !(existing.lifecycle === 'faulted' && parsed.replacesInstance === existing.instance)) return restoreRejected('duplicate-match')
    const state = parsed.state
    if (state.phase === 'finished') return restoreRejected('not-in-progress') // приключил мач никога не се стартира отново
    const pending: Pending[] = []
    this.#busy = true
    try {
      const due = getDominoNextDueAction(state)
      if (due === null) return restoreRejected('invalid-request')
      const instance = this.#nextInstance + 1
      const publicDelivery = this.#buildDelivery(parsed.matchId, state, [], null, parsed.revision, parsed.revision - 1, true)
      const entry: MatchEntry = {
        matchId: parsed.matchId, instance, state, revision: parsed.revision, prevRevision: parsed.revision - 1, lifecycle: 'active', lastEvents: [],
        cache: new Map([[PUBLIC_AUDIENCE, publicDelivery]]), timer: null, releaseTimer: null, result: null, finishNotified: false, delivery: null,
        faultCode: null, turnClientCount: 0, deferred: null, resync: true, persist: { blockedSince: null, attempts: 0, retry: null, unconfirmed: null, replay: null },
      }
      const now = this.#takeNow(entry)
      // Точно един игрови таймер, ПРЕДИ регистрацията: ако scheduler-ът откаже, в паметта не остава мач без срок.
      try {
        this.#armTimer(entry, due, now)
      } catch {
        this.#stats.schedulerErrors += 1
        return restoreRejected('runtime-error')
      }
      // Подмяната е в същата критична секция: повреденият екземпляр се освобождава (таймери, повторения, кеш) и новият го заема — без прозорец и без дублиране.
      if (existing !== undefined) {
        this.#remove(existing)
        this.#stats.faultReplacements += 1
      }
      this.#nextInstance = instance
      this.#matches.set(entry.matchId, entry)
      this.#counts.active += 1
      this.#stats.restored += 1
      const seats = Object.freeze([...state.playerOrder])
      pending.push({ entry, notification: Object.freeze({ kind: 'match-recovered', matchId: entry.matchId, instance, revision: entry.revision, seats }) })
      return Object.freeze({ status: 'restored' as const, matchId: entry.matchId, instance, revision: entry.revision })
    } catch {
      return restoreRejected('runtime-error')
    } finally {
      this.#endCritical(pending)
    }
  }

  // ── Старт ──

  startMatch(request: unknown): DominoRuntimeStartResult {
    if (this.#stopped) return rejected('runtime-stopped')
    if (this.#busy) {
      this.#stats.busyRejections += 1
      return rejected('runtime-busy')
    }
    this.#recoverScheduling()
    if (!this.#admissionOpen) return rejected('module-not-ready') // startup barrier (Етап 4Г): нови мачове чакат възстановяването
    const parsed = readStartRequest(request)
    if (parsed === null) return rejected('invalid-request')
    if (this.#matches.has(parsed.matchId)) return rejected('duplicate-match')
    // Проверка на участниците ПРЕДИ капацитета и случайността: отказан старт не тегли нищо и не измества нищо.
    try {
      assertValidDominoPlayerIds(parsed.playerIds)
    } catch {
      return rejected('invalid-request')
    }
    if (parsed.playerIds.length !== 2 && parsed.playerIds.length !== 4) return rejected('invalid-request')
    if (parsed.turnSeconds !== undefined && !isDominoTurnSeconds(parsed.turnSeconds)) return rejected('invalid-request')
    if (parsed.targetScore !== undefined && !(Number.isSafeInteger(parsed.targetScore) && (parsed.targetScore as number) >= 1 && (parsed.targetScore as number) <= DOMINO_MAX_TARGET_SCORE)) return rejected('invalid-request')
    // Със store данните на масата са задължителни (записват се трайно заедно със старта); без store се игнорират.
    let table: DominoRuntimeTableInput | null = null
    if (this.#persistence !== null) {
      table = readTableInput(parsed.table, parsed.playerIds)
      if (table === null) return rejected('invalid-request')
    }
    // Старт е траен запис: мекият бюджет на цикъла (клиентски дял) важи и за него — преди капацитета и случайността.
    if (this.#persistence !== null && !this.#clientWriteAllowed()) {
      this.#stats.persistClientBudgetRejections += 1
      this.#noteTurn()
      return rejected('overloaded')
    }
    const capacity = this.#reserveCapacity()
    if (capacity !== null) return rejected(capacity)
    const now = this.#takeNow(null)
    const pending: Pending[] = []
    this.#busy = true
    try {
      // Случайната подредба на местата — задача на runtime (раздел 18); двигателят пази подадения ред.
      const seats = shuffleWithDominoRandom(parsed.playerIds as string[], this.#seatRandom)
      let state: DominoMatchState
      try {
        state = startDominoMatch({
          matchId: parsed.matchId,
          playerIds: seats,
          now,
          random: this.#random,
          seedSource: this.#seedSource,
          ...(parsed.turnSeconds === undefined ? {} : { turnSeconds: parsed.turnSeconds as number }),
          ...(parsed.targetScore === undefined ? {} : { targetScore: parsed.targetScore as number }),
          ...(this.#dealMsFor === null ? {} : { dealMs: this.#dealMsFor(seats.length) }),
          ...(this.#roundPauseMs === null ? {} : { roundPauseMs: this.#roundPauseMs }),
        })
      } catch (error) {
        if (error instanceof DominoEngineError && error.code === 'invalid-input') return rejected('invalid-request')
        throw error
      }
      const due = getDominoNextDueAction(state)
      if (due === null || due.kind !== 'deal-end') throw new RuntimeInconsistency('a new match must start with the deal')
      const publicDelivery = this.#buildDelivery(parsed.matchId, state, [], null, 1, 0)
      const instance = this.#nextInstance + 1
      const entry: MatchEntry = {
        matchId: parsed.matchId, instance, state, revision: 1, prevRevision: 0, lifecycle: 'active', lastEvents: [],
        cache: new Map([[PUBLIC_AUDIENCE, publicDelivery]]), timer: null, releaseTimer: null, result: null, finishNotified: false, delivery: null,
        faultCode: null, turnClientCount: 0, deferred: null, resync: false, persist: { blockedSince: null, attempts: 0, retry: null, unconfirmed: null, replay: null },
      }
      const frozenSeats = Object.freeze([...seats])
      // ТРАЙНИЯТ запис е ПРЕДИ регистрацията, срока и уведомлението (Етап 4В): неуспешният старт не оставя нищо в паметта.
      let unconfirmed = false
      if (this.#persistence !== null) {
        const created = this.#persistCreate(table!, state, now, parsed.effects, pending)
        if (created.kind === 'rejected') return created.result
        unconfirmed = created.kind === 'unknown'
      }
      if (unconfirmed) {
        // Неясен COMMIT на старта: мачът се ЗАДЪРЖА (без изглед, срокове и команди) и точният кандидат се проверява автоматично.
        entry.lifecycle = 'starting'
        entry.persist.unconfirmed = { prepared: { next: state, events: [], due, publicDelivery, finalResult: null, trigger: 'system', action: 'deal-end', actorId: null, now, resync: false, compensation: false }, create: true }
        entry.persist.blockedSince = now
        this.#nextInstance = instance
        this.#matches.set(entry.matchId, entry)
        this.#counts.active += 1
        this.#scheduleRetry(entry, pending, false)
        return Object.freeze({ status: 'unconfirmed', matchId: entry.matchId, instance, seats: frozenSeats })
      }
      // Първо таймерът, после регистрацията: ако scheduler-ът откаже, в паметта не остава мач без срок (без store). Със записан мач — fail-closed.
      let armFailed = false
      try {
        this.#armTimer(entry, due, now)
      } catch {
        this.#stats.schedulerErrors += 1
        if (this.#persistence === null) {
          this.#stats.startErrors += 1
          return rejected('runtime-error')
        }
        armFailed = true
      }
      this.#nextInstance = instance
      this.#matches.set(entry.matchId, entry)
      this.#counts.active += 1
      pending.push({ entry, notification: Object.freeze({ kind: 'match-started', matchId: entry.matchId, instance: entry.instance, revision: 1, seats: frozenSeats }) })
      if (armFailed) this.#fault(entry, SCHEDULER_FAILURE, pending)
      return Object.freeze({ status: 'started', matchId: entry.matchId, instance: entry.instance, revision: 1, seats: frozenSeats })
    } catch {
      // Неочаквана грешка ПРЕДИ регистрацията: в паметта няма нищо от този старт.
      this.#stats.startErrors += 1
      return rejected('runtime-error')
    } finally {
      this.#endCritical(pending)
    }
  }

  /**
   * Трайният запис на старта (в критичната секция, преди регистрацията). 'committed' — записан; 'unknown' — неясен COMMIT (кандидатът е в store-а);
   * 'rejected' — нищо не е записано (причината е за викащия). Хвърлено изключение на store-а е дефект → 'runtime-error'.
   */
  #persistCreate(table: DominoRuntimeTableInput, state: DominoMatchState, now: number, effects: readonly unknown[] | undefined, pending: Pending[]):
    { kind: 'committed' } | { kind: 'unknown' } | { kind: 'rejected'; result: DominoRuntimeStartResult } {
    const store = this.#persistence!
    const started = this.#workNow()
    let write: DominoPersistenceWrite
    try {
      write = store.createMatch({
        snapshot: { revision: 1, savedAt: now, state },
        table: { matchId: state.matchId, tableId: table.tableId, creatorProfileId: table.creatorProfileId, entryFee: table.entryFee, capacity: state.initialPlayerCount, turnSeconds: state.config.turnSeconds, targetScore: state.config.targetScore, settings: table.settings ?? {}, startedAt: now },
        ...(effects === undefined ? {} : { effects }),
      })
    } catch {
      this.#accountWork(started, 'client')
      this.#stats.startErrors += 1
      this.#stats.persistFaults += 1
      return { kind: 'rejected', result: rejected('runtime-error') }
    }
    this.#accountWork(started, 'client')
    if (write.status === 'committed') {
      this.#stats.persistCommitted += 1
      this.#wakeBlocked(null, pending)
      return { kind: 'committed' }
    }
    if (write.outcome === 'unknown') {
      this.#stats.persistUnknown += 1
      return { kind: 'unknown' }
    }
    this.#stats.persistNotWritten += 1
    switch (write.reason) {
      case 'match-exists': return { kind: 'rejected', result: rejected('duplicate-match') }
      case 'table-already-started': return { kind: 'rejected', result: rejected('table-already-started') }
      case 'effect-failed': return { kind: 'rejected', result: rejected('start-refused') }
      case 'participant-active-elsewhere': return { kind: 'rejected', result: Object.freeze({ status: 'rejected', reason: 'participant-busy', profileIds: Object.freeze([...(write.profileIds ?? [])]) }) }
      default:
        if (TRANSIENT_REASONS.has(write.reason)) return { kind: 'rejected', result: rejected('server-unavailable') }
        this.#stats.startErrors += 1
        return { kind: 'rejected', result: rejected('runtime-error') }
    }
  }

  /**
   * Капацитетът за нов мач: при твърде много задържани (непотвърдени резултати + повредени) — 'retention-exceeded'; при пълна памет се
   * измества най-рано потвърденият приключил мач (резултатът му вече е предаден); иначе — 'capacity-exceeded'. Задържан мач не се измества.
   */
  #reserveCapacity(): 'capacity-exceeded' | 'retention-exceeded' | null {
    const retained = this.#counts.undelivered + this.#counts.faulted
    if (retained >= Math.min(this.#limits.maxRetainedMatches, this.#limits.maxMatches)) {
      this.#stats.retentionRejections += 1
      return 'retention-exceeded'
    }
    if (this.#matches.size >= this.#limits.maxMatches) {
      const oldest = this.#confirmed.values().next()
      if (oldest.done === true) {
        this.#stats.capacityRejections += 1
        return 'capacity-exceeded'
      }
      this.#remove(oldest.value)
      this.#stats.evictions += 1
    }
    return null
  }

  // ── Клиентски вход ──

  submitClientCommand(matchId: unknown, actorId: unknown, command: unknown): DominoRuntimeCommandResult {
    if (this.#stopped) return rejected('runtime-stopped')
    if (this.#busy) {
      this.#stats.busyRejections += 1
      return rejected('runtime-busy')
    }
    this.#recoverScheduling()
    if (!isId(matchId) || !isId(actorId)) return rejected('invalid-request')
    const entry = this.#matches.get(matchId)
    if (entry === undefined) return rejected(this.#admissionOpen ? 'unknown-match' : 'module-not-ready') // още невъзстановен мач (Етап 4Г)
    if (entry.lifecycle === 'faulted') return rejected('match-unavailable')
    if (entry.lifecycle === 'finished') return rejected('match-finished')
    if (entry.lifecycle === 'starting') return rejected('server-unavailable')
    // Правото на участие — ПРЕДИ бюджета: непознат профил и напуснал или елиминиран участник не изразходват бюджета на мача и общия бюджет.
    const status = getDominoPlayerStatus(entry.state.statuses, actorId)
    if (status !== 'active') {
      this.#stats.clientRejected += 1
      this.#stats.nonParticipantRejections += 1
      return rejected(status === null ? 'not-participant' : 'player-left')
    }
    this.#noteTurn()
    const actorCount = this.#turnActors.get(actorId) ?? 0
    if (this.#turnClientCount >= this.#limits.maxClientCommandsPerTurn || entry.turnClientCount >= this.#limits.maxClientCommandsPerMatchPerTurn || actorCount >= this.#limits.maxClientCommandsPerActorPerTurn) {
      this.#stats.overloadRejections += 1
      if (actorCount >= this.#limits.maxClientCommandsPerActorPerTurn) this.#stats.actorOverloadRejections += 1
      return rejected('overloaded')
    }
    this.#turnClientCount += 1
    entry.turnClientCount += 1
    this.#turnTouched.add(entry)
    this.#turnActors.set(actorId, actorCount + 1)
    if (this.#turnClientCount > this.#stats.maxTurnClientLoad) this.#stats.maxTurnClientLoad = this.#turnClientCount
    if (this.#persistence !== null) {
      // Етап 4Ж, R1: вече чакаща команда на този мач запазва реда си — нова не я изпреварва (ограничено: най-много една на мач).
      if (entry.deferred !== null) {
        this.#stats.persistDeferralRefusals += 1
        return rejected('overloaded')
      }
      // Мекият бюджет на трайните записи (преди двигателя): след изчерпването на клиентския дял нов траен запис не започва в този цикъл. Валидна команда се ОТЛАГА
      // за следващия цикъл със сървърния момент на получаване (ограничено; без автоматично повторение); невалидната се отказва с причината на двигателя.
      if (!this.#clientWriteAllowed()) {
        this.#stats.persistClientBudgetRejections += 1
        return this.#deferClientCommand(entry, actorId, command)
      }
      if (entry.persist.blockedSince !== null || entry.persist.unconfirmed !== null) {
        // Блокиран запис или неясен COMMIT: първо проверка/компенсация на времето; само при успех командата се обработва (със замразено време).
        const status = this.#resume(entry, 'client')
        if (status === 'faulted') return rejected('match-unavailable')
        if (status !== 'ready') return rejected('server-unavailable')
        const lifecycle = lifecycleOf(entry) // след възобновяването може да е приключил (приет кандидат с неясен COMMIT)
        if (lifecycle === 'finished') return rejected('match-finished')
        if (lifecycle !== 'active') return rejected('match-unavailable')
      }
    }
    const now = this.#takeNow(entry)
    const outcome = this.#transact(entry, 'client', 'client-command', now, () => applyDominoClientCommand(entry.state, command, { actorId, now }), actorId)
    return outcome.status === 'persist-failed' ? rejected('server-unavailable') : outcome
  }

  // ── Отложени клиентски команди (Етап 4Ж, R1) ──

  /**
   * Мекият бюджет на трайните записи е изчерпан от други записи в този цикъл. Команда на здрав мач се проверява с двигателя СЕГА (невалидната получава причината си веднага и
   * никога не заема опашката) и валидната се отлага със сървърния момент на получаване. Всичко извън границите (блокиран мач, чакаща команда, пълна опашка, команда,
   * която не може да се копира) е 'overloaded' както преди. Не заобикаля защитите: опашката е ограничена, а изпълнението минава през същия мек бюджет.
   */
  #deferClientCommand(entry: MatchEntry, actorId: string, command: unknown): DominoRuntimeCommandResult {
    if (entry.persist.blockedSince !== null || entry.persist.unconfirmed !== null || this.#deferred.length >= this.#limits.maxDeferredClientCommands) {
      this.#stats.persistDeferralRefusals += 1
      return rejected('overloaded')
    }
    // Копие: недоверена команда може да се промени след връщането на отговора.
    let copy: unknown = command
    let cloned = false
    try {
      const text = JSON.stringify(command)
      if (typeof text === 'string') {
        copy = JSON.parse(text) as unknown
        cloned = true
      }
    } catch {
      copy = command
    }
    const now = this.#takeNow(entry)
    let verdict: DominoMatchCommandResult
    try {
      verdict = applyDominoClientCommand(entry.state, copy, { actorId, now })
    } catch {
      this.#stats.persistDeferralRefusals += 1
      return rejected('overloaded')
    }
    if (verdict.status === 'rejected') {
      this.#stats.clientRejected += 1
      return rejected(verdict.reason)
    }
    if (!cloned) {
      this.#stats.persistDeferralRefusals += 1
      return rejected('overloaded')
    }
    entry.deferred = { actorId, command: copy, receivedAt: now }
    this.#deferred.push(entry)
    this.#stats.persistClientDeferred += 1
    if (this.#deferred.length > this.#stats.maxDeferredQueue) this.#stats.maxDeferredQueue = this.#deferred.length
    this.#armDrain()
    return Object.freeze({ status: 'pending' as const, matchId: entry.matchId })
  }

  /** Изважда отложената команда на мача от опашката (или null). Не хвърля. */
  #takeDeferred(entry: MatchEntry): DeferredCommand | null {
    const index = this.#deferred.indexOf(entry)
    if (index >= 0) this.#deferred.splice(index, 1)
    const deferred = entry.deferred
    entry.deferred = null
    return deferred
  }

  /** Мачът се повреди/приключи/освободи, докато командата чака: тя се отхвърля окончателно (без изпълнение и без повторение). */
  #dropDeferred(entry: MatchEntry, pending: Pending[], reason: DominoRuntimeRejectionReason): void {
    const deferred = this.#takeDeferred(entry)
    if (deferred === null) return
    this.#stats.persistDeferredRejected += 1
    pending.push({ entry, notification: Object.freeze({ kind: 'command-resolved', matchId: entry.matchId, instance: entry.instance, actorId: deferred.actorId, revision: entry.revision, outcome: 'rejected' as const, reason }) })
  }

  /**
   * Изпълнява отложената команда ТОЧНО веднъж (само в критична секция, която не е заета): двигателят се вика със сървърния момент на получаване (не по-рано от последния
   * преход на мача), записът минава през обичайния мек бюджет и през трайния запис. Окончателният изход е `command-resolved` (изключение: неясен COMMIT — изходът идва от
   * обичайната проверка). Нищо не се повтаря автоматично.
   */
  #executeDeferred(entry: MatchEntry, deferred: DeferredCommand): void {
    if (this.#stopped) return
    const resolved = (outcome: 'accepted' | 'rejected', reason?: DominoRuntimeRejectionReason): DominoRuntimeNotification =>
      Object.freeze(outcome === 'accepted'
        ? { kind: 'command-resolved' as const, matchId: entry.matchId, instance: entry.instance, actorId: deferred.actorId, revision: entry.revision, outcome: 'accepted' as const }
        : { kind: 'command-resolved' as const, matchId: entry.matchId, instance: entry.instance, actorId: deferred.actorId, revision: entry.revision, outcome: 'rejected' as const, reason: reason! })
    let notification: DominoRuntimeNotification | null = null
    const lifecycle = lifecycleOf(entry)
    if (lifecycle !== 'active') {
      this.#stats.persistDeferredRejected += 1
      notification = resolved('rejected', lifecycle === 'finished' ? 'match-finished' : 'match-unavailable')
    } else if (entry.persist.blockedSince !== null || entry.persist.unconfirmed !== null) {
      this.#stats.persistDeferredRejected += 1
      notification = resolved('rejected', 'server-unavailable')
    } else {
      const now = Math.max(deferred.receivedAt, entry.state.updatedAt)
      const outcome = this.#transact(entry, 'client', 'client-command', now, () => applyDominoClientCommand(entry.state, deferred.command, { actorId: deferred.actorId, now }), deferred.actorId)
      if (outcome.status === 'accepted') {
        this.#stats.persistDeferredExecuted += 1
        notification = resolved('accepted')
      } else if (outcome.status === 'rejected') {
        this.#stats.persistDeferredRejected += 1
        notification = resolved('rejected', outcome.reason as DominoRuntimeRejectionReason)
      } else if (outcome.status === 'persist-failed') {
        this.#stats.persistDeferredRejected += 1
        notification = resolved('rejected', 'server-unavailable')
      }
      // 'pending' (неясен COMMIT): изходът идва с `command-resolved` от проверката на кандидата.
    }
    if (notification !== null) this.#deliverOutside(entry, notification)
  }

  /** Уведомление извън критична секция (флагът на заетостта се запазва). Не хвърля. */
  #deliverOutside(entry: MatchEntry, notification: DominoRuntimeNotification): void {
    const wasBusy = this.#busy
    this.#busy = true
    try {
      this.#deliver([{ entry, notification }])
    } finally {
      this.#busy = wasBusy
    }
  }

  // ── Изгледи ──

  getDelivery(matchId: unknown, viewerId: unknown): DominoRuntimeDelivery | null {
    if (this.#stopped || typeof matchId !== 'string') return null
    const entry = this.#matches.get(matchId)
    if (entry === undefined || entry.lifecycle === 'faulted' || entry.lifecycle === 'starting') return null
    // Само активен участник има индивидуален изглед; наблюдател, непознат профил и напуснал участник получават ЕДНИЯ общ публичен изглед (R5).
    const participant = typeof viewerId === 'string' && getDominoPlayerStatus(entry.state.statuses, viewerId) === 'active' ? viewerId : null
    const key = participant === null ? PUBLIC_AUDIENCE : `p:${participant}`
    const cached = entry.cache.get(key)
    if (cached !== undefined) {
      this.#stats.viewCacheHits += 1
      return cached
    }
    try {
      const delivery = this.#buildDelivery(entry.matchId, entry.state, entry.lastEvents, participant, entry.revision, entry.prevRevision, entry.resync)
      entry.cache.set(key, delivery)
      return delivery
    } catch {
      this.#stats.viewErrors += 1
      return null
    }
  }

  getMatchResult(matchId: unknown): Readonly<DominoMatchResult> | null {
    if (typeof matchId !== 'string') return null
    return this.#matches.get(matchId)?.result ?? null
  }

  // ── Предаване на резултата ──

  acknowledgeMatchResult(matchId: unknown, instance: unknown, revision: unknown): DominoRuntimeAcknowledgeResult {
    this.#recoverScheduling()
    if (!isId(matchId) || !Number.isSafeInteger(instance) || !Number.isSafeInteger(revision)) return this.#ackRejected('invalid-request')
    const entry = this.#matches.get(matchId)
    if (entry === undefined) return this.#ackRejected('unknown-match')
    // Идентичността на конкретния мач: старо потвърждение за освободен мач със същия matchId не засяга новия.
    if (entry.instance !== instance) return this.#ackRejected('stale-acknowledgement')
    if (entry.lifecycle !== 'finished') return this.#ackRejected('not-finished')
    if (entry.revision !== revision) return this.#ackRejected('stale-acknowledgement')
    if (entry.delivery === 'confirmed') {
      this.#stats.duplicateAcknowledgements += 1
      return ALREADY_CONFIRMED
    }
    this.#setCategory(entry, () => {
      entry.delivery = 'confirmed'
    })
    this.#stats.resultsConfirmed += 1
    // Само потвърден резултат се освобождава автоматично; без таймер (спрян runtime или грешка на scheduler-а) — изрично releaseMatch.
    this.#scheduleRelease(entry)
    return CONFIRMED
  }

  #ackRejected(reason: 'invalid-request' | 'unknown-match' | 'stale-acknowledgement' | 'not-finished'): DominoRuntimeAcknowledgeResult {
    this.#stats.rejectedAcknowledgements += 1
    return rejected(reason)
  }

  listUndeliveredResults(): readonly DominoRuntimeUndeliveredResult[] {
    const list: DominoRuntimeUndeliveredResult[] = []
    for (const entry of this.#matches.values()) {
      if (entry.lifecycle === 'finished' && entry.delivery !== 'confirmed') {
        list.push(Object.freeze({ matchId: entry.matchId, instance: entry.instance, revision: entry.revision, delivery: entry.delivery === 'failed' ? 'failed' : 'pending' }))
      }
    }
    return Object.freeze(list)
  }

  getMatchInfo(matchId: unknown): DominoRuntimeMatchInfo | null {
    if (typeof matchId !== 'string') return null
    const entry = this.#matches.get(matchId)
    if (entry === undefined) return null
    return Object.freeze({
      matchId: entry.matchId,
      instance: entry.instance,
      lifecycle: entry.lifecycle,
      revision: entry.revision,
      phase: entry.state.phase,
      result: entry.result,
      timer: entry.timer === null ? null : Object.freeze({ kind: entry.timer.kind, dueAt: entry.timer.dueAt }),
      timerQueued: entry.timer !== null && entry.timer.queued,
      releaseScheduled: entry.releaseTimer !== null,
      finishNotified: entry.finishNotified,
      resultDelivery: entry.delivery,
      faultCode: entry.faultCode,
      cachedDeliveries: entry.cache.size,
      persistence: Object.freeze({
        state: this.#persistence === null ? 'off' : entry.persist.unconfirmed !== null ? 'unconfirmed' : entry.persist.blockedSince !== null ? 'blocked' : 'ok',
        blockedSince: entry.persist.blockedSince,
        attempts: entry.persist.attempts,
        retryScheduled: entry.persist.retry !== null,
      }),
    })
  }

  getMatchStateCopy(matchId: unknown): DominoMatchState | null {
    if (typeof matchId !== 'string') return null
    const entry = this.#matches.get(matchId)
    return entry === undefined ? null : cloneDominoMatchState(entry.state)
  }

  // ── Жизнен цикъл ──

  releaseMatch(matchId: unknown): boolean {
    if (typeof matchId !== 'string') return false
    const entry = this.#matches.get(matchId)
    if (entry === undefined) return false
    if (!this.#stopped && (entry.lifecycle === 'active' || entry.lifecycle === 'starting')) return false
    // Фиксиран краен резултат се освобождава САМО след изрично потвърждение — при всяко състояние (pending, failed, спрян runtime,
    // повреден мач с резултат). Без параметър за заобикаляне. Повреден мач без краен резултат — по отделната политика (изрично).
    if (entry.result !== null && entry.delivery !== 'confirmed') {
      this.#stats.releaseRefusals += 1
      return false
    }
    this.#remove(entry)
    return true
  }

  /** Премахване от паметта (изрично, след задържането или изместване на потвърден резултат). Не хвърля. */
  #remove(entry: MatchEntry): void {
    this.#cancelTimer(entry)
    this.#cancelRetry(entry)
    this.#cancelRelease(entry)
    entry.cache.clear()
    entry.lastEvents = []
    this.#takeDeferred(entry)
    this.#matches.delete(entry.matchId)
    this.#counts[this.#categoryOf(entry)] -= 1
    this.#confirmed.delete(entry)
    this.#turnTouched.delete(entry)
    this.#stats.released += 1
  }

  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    if (this.#stopBeganAt === null) this.#stopBeganAt = this.#lastNow // директно stop(): последният наблюдаван момент (никога по-късно от същинското спиране)
    for (const entry of this.#matches.values()) {
      this.#cancelTimer(entry)
      this.#cancelRetry(entry)
      this.#cancelRelease(entry)
      entry.cache.clear()
      entry.lastEvents = []
    }
    this.#overdue.length = 0
    // Отложените команди не се изпълняват след спиране (Етап 4Ж, R1). Етап 4Ж2, N4: всяка получава ОКОНЧАТЕЛЕН отказ `command-resolved` ('runtime-stopped', в реда на получаване) —
    // доказано е, че не е изпълнена (опит за запис не е правен, затова няма неясен COMMIT). Команда със започнал, но неразрешен запис не е в тази опашка: нейният изход идва
    // от проверката на кандидата (`settleForStop`) или остава неразрешен до възстановяването — отказ за нея не се дава.
    const dropped: Pending[] = []
    for (const entry of [...this.#deferred]) this.#dropDeferred(entry, dropped, 'runtime-stopped')
    this.#deferred.length = 0
    this.#cancelDrain()
    const reset = this.#turnReset
    this.#turnReset = null
    if (reset !== null) this.#cancelSoon(reset)
    this.#turnTouched.clear()
    this.#turnActors.clear()
    for (const item of dropped) this.#deliverOutside(item.entry, item.notification)
  }

  // ── Контролирано спиране (Етап 4Д) ──

  beginStop(): DominoRuntimeStopBegin {
    if (this.#stopBeganAt !== null) return Object.freeze({ status: 'already-stopping' as const, stoppedAt: this.#stopBeganAt })
    if (this.#busy) {
      this.#stats.busyRejections += 1
      return BUSY_STOP
    }
    const stoppedAt = this.#takeNow(null)
    this.#stopBeganAt = stoppedAt
    this.stop()
    return Object.freeze({ status: 'stopping' as const, stoppedAt })
  }

  settleForStop(): DominoRuntimeStopSettle {
    const result = { written: 0, notWritten: 0, unknown: 0, faulted: 0, busy: false }
    if (!this.#stopped || this.#persistence === null) return result
    if (this.#busy) {
      result.busy = true
      return result
    }
    for (const entry of [...this.#matches.values()]) {
      if (entry.persist.unconfirmed === null || (entry.lifecycle !== 'active' && entry.lifecycle !== 'starting')) continue
      const pending: Pending[] = []
      this.#busy = true
      try {
        // Само проверка на вече започнат запис: без планиране на повторения (runtime е спрян) и без компенсация на времето.
        const outcome = this.#resolveUnconfirmed(entry, pending, 'system')
        if (outcome === 'written') result.written += 1
        else if (outcome === 'not-written') result.notWritten += 1
        else if (outcome === 'unknown') result.unknown += 1
        else result.faulted += 1
      } finally {
        this.#endCritical(pending)
      }
    }
    return result
  }

  getStopManifest(): readonly DominoRuntimeStopEntry[] {
    if (this.#persistence === null) return Object.freeze([])
    const out: DominoRuntimeStopEntry[] = []
    for (const entry of this.#matches.values()) {
      if (entry.lifecycle !== 'active' && entry.lifecycle !== 'starting') continue
      const blockedSince = entry.persist.blockedSince
      const persistence = entry.persist.unconfirmed !== null ? 'unconfirmed' : blockedSince !== null ? 'blocked' : 'clean'
      out.push(Object.freeze({ matchId: entry.matchId, instance: entry.instance, revision: entry.revision, persistence, freezeAt: blockedSince, lifecycle: entry.lifecycle }))
    }
    out.sort((a, b) => (a.matchId < b.matchId ? -1 : a.matchId > b.matchId ? 1 : 0))
    return Object.freeze(out)
  }

  getStats(): DominoRuntimeStats {
    let cached = 0
    let blocked = 0
    let unconfirmed = 0
    for (const entry of this.#matches.values()) {
      cached += entry.cache.size
      if (entry.lifecycle === 'active' || entry.lifecycle === 'starting') {
        if (entry.persist.unconfirmed !== null) unconfirmed += 1
        else if (entry.persist.blockedSince !== null) blocked += 1
      }
    }
    return Object.freeze({
      matches: this.#matches.size,
      activeMatches: this.#counts.active,
      finishedMatches: this.#counts.confirmed + this.#counts.undelivered,
      finishedConfirmed: this.#counts.confirmed,
      finishedUndelivered: this.#counts.undelivered,
      faultedMatches: this.#counts.faulted,
      retainedMatches: this.#counts.undelivered + this.#counts.faulted,
      activeGameTimers: this.#activeGameTimers,
      releaseTimers: this.#releaseTimers,
      overdueQueue: this.#overdue.length,
      cachedDeliveries: cached,
      retryTimers: this.#retryTimers,
      blockedMatches: blocked,
      unconfirmedMatches: unconfirmed,
      deferredQueue: this.#deferred.length,
      ...this.#stats,
    })
  }

  // ── Категории (капацитет) ──

  #categoryOf(entry: MatchEntry): Category {
    if (entry.lifecycle === 'active' || entry.lifecycle === 'starting') return 'active'
    if (entry.lifecycle === 'faulted') return 'faulted'
    return entry.delivery === 'confirmed' ? 'confirmed' : 'undelivered'
  }

  /** Промяна на жизнения цикъл с поддържане на броячите по категория (само за мач, регистриран в паметта). */
  #setCategory(entry: MatchEntry, change: () => void): void {
    const registered = this.#matches.get(entry.matchId) === entry
    const before = this.#categoryOf(entry)
    change()
    const after = this.#categoryOf(entry)
    if (!registered || before === after) return
    this.#counts[before] -= 1
    this.#counts[after] += 1
    if (before === 'confirmed') this.#confirmed.delete(entry)
    if (after === 'confirmed') this.#confirmed.add(entry)
  }

  // ── Преход ──

  /**
   * ЕДИНСТВЕНОТО място, където състоянието на мач се сменя след старта. Синхронно: двигател → проверка на прехода → подготвен публичен изглед →
   * ТРАЕН ЗАПИС (при подаден store; Етап 4В) → атомарна подмяна (състояние, ревизия +1, събития, кеш) → таймер → уведомления (след подмяната;
   * грешка в получател не отменя прехода). При неуспешен запис кандидатът НЕ става активно състояние (PERSIST_FAILED; повтарянето е на #resume).
   */
  #transact(entry: MatchEntry, trigger: 'client' | 'system', action: DominoRuntimeAction, now: number, attempt: () => DominoMatchCommandResult, actorId: string | null = null): TransactResult {
    const pending: Pending[] = []
    this.#busy = true
    try {
      let result: DominoMatchCommandResult
      try {
        result = attempt()
      } catch (error) {
        this.#fault(entry, faultCodeOf(error), pending)
        return rejected('match-unavailable')
      }
      if (result.status === 'rejected') {
        if (trigger === 'client') this.#stats.clientRejected += 1
        return rejected(result.reason)
      }
      let prepared: Prepared
      try {
        prepared = this.#prepare(entry, result.state, result.events, now, trigger, action, false, actorId)
      } catch (error) {
        this.#fault(entry, faultCodeOf(error), pending)
        return rejected('match-unavailable')
      }
      if (this.#persistence !== null) {
        const outcome = this.#persistTransition(entry, prepared, pending, trigger === 'client' ? 'client' : 'system')
        if (outcome === 'faulted') return rejected('match-unavailable')
        // Неясен COMMIT на КЛИЕНТСКА команда: още не е установено дали е записана → НЕ е окончателен отказ ('pending'; изходът идва с `command-resolved`).
        // Доказано незаписан запис ('not-written') е окончателен отказ: нищо не е приложено, повторението е безопасно.
        if (outcome === 'unknown' && trigger === 'client') return Object.freeze({ status: 'pending' as const, matchId: entry.matchId })
        if (outcome !== 'committed') return PERSIST_FAILED
      }
      this.#commitPrepared(entry, prepared, pending, true)
      return Object.freeze({ status: 'accepted', matchId: entry.matchId, revision: entry.revision })
    } finally {
      this.#endCritical(pending)
    }
  }

  /** Подготовка на прехода: проверки на runtime, дължимото действие, публичният изглед и замразеният краен резултат. Хвърля при несъответствие. */
  #prepare(entry: MatchEntry, next: DominoMatchState, events: readonly DominoMatchEvent[], now: number, trigger: 'client' | 'system', action: DominoRuntimeAction, compensation: boolean, actorId: string | null = null): Prepared {
    this.#checkTransition(entry, next, now)
    const due = next.phase === 'finished' ? null : getDominoNextDueAction(next)
    if (next.phase !== 'finished' && due === null) throw new RuntimeInconsistency('an active match has no due action')
    const publicDelivery = this.#buildDelivery(entry.matchId, next, events, null, entry.revision + 1, entry.revision, compensation)
    // Крайният резултат се копира и замразява ПРЕДИ подмяната (копие на резултата на двигателя, не се преизчислява).
    const finalResult = next.phase === 'finished' ? deepFreeze(cloneDominoMatchResult(next.result!)) : null
    return { next, events, due, publicDelivery, finalResult, trigger, action, actorId, now, resync: compensation, compensation }
  }

  /**
   * Приемане на подготвения (вече ТРАЙНО записан) преход: атомарна подмяна, ревизия +1, уведомление, край на мача или следващ срок. Нищо не хвърля.
   * `armTimer` е false при приемане след неясен COMMIT: срокът се планира след компенсацията на времето.
   */
  #commitPrepared(entry: MatchEntry, prepared: Prepared, pending: Pending[], armTimer: boolean): void {
    entry.prevRevision = entry.revision
    entry.revision += 1
    entry.state = prepared.next
    entry.lastEvents = prepared.events
    entry.resync = prepared.resync
    entry.cache.clear()
    entry.cache.set(PUBLIC_AUDIENCE, prepared.publicDelivery)
    // Записаните тегления се пазят до приемането на САМИЯ нов рунд (компенсация или друг преход между опитите не ги изтрива).
    if (prepared.action === 'start-next-round') entry.persist.replay = null
    this.#stats.transitions += 1
    if (prepared.trigger === 'client') this.#stats.clientAccepted += 1
    else if (!prepared.compensation) this.#stats.systemAccepted += 1
    pending.push({ entry, notification: Object.freeze({ kind: 'match-updated', matchId: entry.matchId, revision: entry.revision, prevRevision: entry.prevRevision, trigger: prepared.trigger, action: prepared.action, phase: prepared.next.phase }) })
    if (prepared.finalResult !== null) {
      entry.persist.blockedSince = null
      this.#cancelRetry(entry)
      this.#finish(entry, prepared.finalResult, pending)
    } else if (armTimer) {
      try {
        this.#syncTimer(entry, prepared.due!, prepared.now)
      } catch {
        this.#stats.schedulerErrors += 1
        this.#fault(entry, SCHEDULER_FAILURE, pending)
      }
    }
  }

  // ── Устойчив запис (Етап 4В) ──

  /** Реалното време на синхронните операции: само за мекия бюджет и измерванията — НЕ е игрово време. Не хвърля. */
  #workNow(): number {
    try {
      const value = this.#workClock()
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    } catch {
      return 0
    }
  }

  /** Отчита продължителността на една синхронна операция на store-а в бюджета на цикъла (клиентски или системен дял) и в измерванията. */
  #accountWork(startedAt: number, charge: 'client' | 'system'): void {
    const elapsed = Math.max(0, this.#workNow() - startedAt)
    this.#noteTurn()
    this.#turnWorkMs += elapsed
    if (charge === 'client') this.#turnClientWorkMs += elapsed
    const stats = this.#stats
    stats.persistWrites += 1
    stats.persistWriteMs += elapsed
    if (elapsed > stats.persistMaxWriteMs) stats.persistMaxWriteMs = elapsed
    // Мекият бюджет не прекъсва отделна синхронна операция: тя може да е по-дълга от целия бюджет — отчита се отделно.
    if (elapsed >= this.#limits.maxPersistedWorkMsPerTurn) stats.persistWritesOverBudget += 1
    if (this.#turnWorkMs > stats.persistMaxTurnMs) stats.persistMaxTurnMs = this.#turnWorkMs
    if (this.#turnWorkMs > this.#limits.maxPersistedWorkMsPerTurn && !this.#turnOverrun) {
      this.#turnOverrun = true
      stats.persistTurnOverruns += 1
    }
  }

  /** Може ли да започне нов траен запис по клиентска команда (дял от бюджета). Най-малко един запис на цикъл винаги е позволен (бюджетът започва от 0). */
  #clientWriteAllowed(): boolean {
    return this.#turnClientWorkMs < this.#limits.maxPersistedClientWorkMsPerTurn && this.#turnWorkMs < this.#limits.maxPersistedWorkMsPerTurn
  }

  #systemWriteAllowed(): boolean {
    return this.#persistence === null || this.#turnWorkMs < this.#limits.maxPersistedWorkMsPerTurn
  }

  /**
   * Трайният запис на прехода ПРЕДИ приемането му. 'committed' — доказан COMMIT; 'not-written' — повторяема грешка, СИГУРНО нищо не е записано
   * (мачът е блокиран, кандидатът се отхвърля); 'unknown' — неясен COMMIT (точният кандидат е запазен и в store-а, и тук); 'faulted' — дефект
   * или несъответствие (fail-closed). Не хвърля.
   */
  #persistTransition(entry: MatchEntry, prepared: Prepared, pending: Pending[], charge: 'client' | 'system'): 'committed' | 'not-written' | 'unknown' | 'faulted' {
    const store = this.#persistence!
    let effects: readonly unknown[] | undefined
    if (prepared.finalResult !== null && store.effectsForFinish !== undefined) {
      try {
        effects = store.effectsForFinish({ matchId: entry.matchId, revision: entry.revision + 1, state: prepared.next })
      } catch {
        this.#stats.persistFaults += 1
        this.#fault(entry, 'persistence-effects', pending)
        return 'faulted'
      }
    }
    const started = this.#workNow()
    let write: DominoPersistenceWrite
    try {
      write = store.saveTransition({
        snapshot: { revision: entry.revision + 1, savedAt: prepared.now, state: prepared.next },
        expectedRevision: entry.revision,
        ...(effects === undefined ? {} : { effects }),
      })
    } catch {
      this.#accountWork(started, charge)
      this.#stats.persistFaults += 1
      this.#fault(entry, 'persistence-error', pending)
      return 'faulted'
    }
    this.#accountWork(started, charge)
    if (write.status === 'committed') {
      if (write.revision !== entry.revision + 1) {
        this.#stats.persistFaults += 1
        this.#fault(entry, 'persistence-revision-mismatch', pending)
        return 'faulted'
      }
      this.#stats.persistCommitted += 1
      entry.persist.attempts = 0
      this.#wakeBlocked(entry, pending)
      return 'committed'
    }
    if (write.outcome === 'unknown') {
      // Неясен COMMIT: точният кандидат се пази; докато не бъде проверен, мачът не приема други преходи (блокиран е само той).
      this.#stats.persistUnknown += 1
      entry.persist.unconfirmed = { prepared, create: false }
      this.#enterBlocked(entry, prepared, pending)
      return 'unknown'
    }
    if (!TRANSIENT_REASONS.has(write.reason)) {
      // Не е временна недостъпност (конфликт на ревизия, затворен мач, повредена база, отказан ефект …): дефект/несъответствие → fail-closed, без анулиране.
      this.#stats.persistRefusals += 1
      this.#stats.persistFaults += 1
      this.#fault(entry, `persistence-${write.reason}`, pending)
      return 'faulted'
    }
    this.#stats.persistNotWritten += 1
    this.#enterBlocked(entry, prepared, pending)
    return 'not-written'
  }

  /** Блокиран запис: игровото време се замразява от първия неуспешен опит; игровият срок се отменя (повторенията са със собствен таймер). */
  #enterBlocked(entry: MatchEntry, prepared: Prepared, pending: Pending[]): void {
    if (entry.persist.blockedSince === null) entry.persist.blockedSince = prepared.now
    this.#cancelTimer(entry)
    this.#scheduleRetry(entry, pending, false)
  }

  /** Неблокиращ повторен опит с backoff (0,5 → 15 s) или (immediate) в следващия цикъл без да расте backoff. Най-много един таймер на мач. */
  #scheduleRetry(entry: MatchEntry, pending: Pending[], immediate: boolean): void {
    if (entry.persist.retry !== null || this.#stopped || (entry.lifecycle !== 'active' && entry.lifecycle !== 'starting')) return
    const delays = DOMINO_RUNTIME_PERSIST_RETRY_DELAYS_MS
    const delay = immediate ? 0 : delays[Math.min(entry.persist.attempts, delays.length - 1)]!
    if (!immediate) entry.persist.attempts += 1
    this.#generation += 1
    const generation = this.#generation
    const matchId = entry.matchId
    try {
      const handle = this.#scheduler.setTimer(() => this.#onPersistRetry(matchId, generation), delay)
      entry.persist.retry = { handle, generation }
      this.#retryTimers += 1
    } catch {
      // Без таймер за повторение блокираният мач не може да напредне → явен fail-closed.
      this.#stats.schedulerErrors += 1
      this.#fault(entry, SCHEDULER_FAILURE, pending)
    }
  }

  #cancelRetry(entry: MatchEntry): void {
    const retry = entry.persist.retry
    if (retry === null) return
    entry.persist.retry = null
    this.#retryTimers -= 1
    try {
      this.#scheduler.clearTimer(retry.handle)
    } catch {
      this.#stats.schedulerErrors += 1
    }
  }

  /**
   * Първият доказан успешен трайн запис е свидетелство, че базата работи: останалите блокирани мачове (с чакащ таймер за повторение) се събуждат
   * веднага (повторение в следващия цикъл, backoff от начало), вместо да чакат до 15 s. Мекият бюджет ограничава колко от тях пишат наведнъж;
   * събуждането е най-много 4 пъти в секунда (при нестабилна база — без буря от опити). Не хвърля.
   */
  #wakeBlocked(except: MatchEntry | null, pending: Pending[]): void {
    if (this.#retryTimers === 0 || this.#stopped) return
    if (this.#lastNow - this.#lastWakeAt < WAKE_MIN_INTERVAL_MS) return
    this.#lastWakeAt = this.#lastNow
    for (const other of this.#matches.values()) {
      if (other === except || other.persist.retry === null || (other.lifecycle !== 'active' && other.lifecycle !== 'starting')) continue
      this.#cancelRetry(other)
      other.persist.attempts = 0
      this.#stats.persistWakeups += 1
      this.#scheduleRetry(other, pending, true)
    }
  }

  /** Планиране на повторение ИЗВЪН критична секция (callback на таймер): грешка на scheduler-а → fail-closed с уведомление. Не хвърля. */
  #scheduleRetryOutside(entry: MatchEntry, immediate: boolean): void {
    const pending: Pending[] = []
    const wasBusy = this.#busy
    this.#busy = true
    try {
      this.#scheduleRetry(entry, pending, immediate)
    } finally {
      try {
        this.#deliver(pending)
      } finally {
        this.#busy = wasBusy
      }
    }
  }

  /** Callback на таймера за повторение — изцяло защитен; остарял (отменен/сменен) не прави нищо. Системният дял на бюджета важи и тук. */
  #onPersistRetry(matchId: string, generation: number): void {
    try {
      this.#recoverScheduling()
      const entry = this.#matches.get(matchId)
      if (this.#stopped || entry === undefined || entry.persist.retry === null || entry.persist.retry.generation !== generation) {
        this.#stats.staleRetryCallbacks += 1
        return
      }
      entry.persist.retry = null
      this.#retryTimers -= 1
      if ((entry.lifecycle !== 'active' && entry.lifecycle !== 'starting') || (entry.persist.blockedSince === null && entry.persist.unconfirmed === null)) return
      if (this.#busy || !this.#systemWriteAllowed()) {
        // Бюджетът на цикъла е изчерпан (или друг преход тече): нов траен опит не започва — отлага се за следващия цикъл (без растене на backoff).
        this.#stats.persistRetryDeferrals += 1
        this.#scheduleRetryOutside(entry, true)
        return
      }
      this.#stats.persistRetries += 1
      this.#noteTurn()
      this.#resume(entry, 'system')
    } catch {
      this.#onCallbackError(matchId)
    }
  }

  /**
   * Възобновяване на мач с блокиран запис или неясен COMMIT (вика се от таймера за повторение и от клиентска команда): 1) проверка на запазения
   * кандидат (записан → приема се точно веднъж; незаписан → отхвърля се); 2) компенсация на замразеното време с ревизия +1; 3) нов игрови срок.
   * Резултат: 'ready' — мачът е в нормално състояние; 'blocked' / 'unconfirmed' — още недостъпен (повторение е насрочено); 'faulted'.
   */
  #resume(entry: MatchEntry, charge: 'client' | 'system'): 'ready' | 'blocked' | 'unconfirmed' | 'faulted' {
    const pending: Pending[] = []
    this.#busy = true
    try {
      if (entry.lifecycle === 'faulted') return 'faulted'
      if (this.#persistence === null) return 'ready'
      const starting = entry.lifecycle === 'starting'
      if (entry.persist.unconfirmed !== null) {
        const outcome = this.#resolveUnconfirmed(entry, pending, charge)
        if (outcome === 'unknown') return 'unconfirmed'
        if (outcome === 'faulted') return 'faulted'
        if (starting && outcome === 'not-written') return 'faulted' // стартът не е записан: мачът е премахнат ('match-start-failed')
      }
      if (entry.persist.blockedSince !== null && entry.lifecycle === 'active') {
        const compensated = this.#compensate(entry, pending, charge)
        if (compensated !== 'done') return compensated
      }
      if (lifecycleOf(entry) === 'active') this.#rearm(entry, pending)
      // Мачът е в нормално състояние: остатъчният таймер за повторение (ако има такъв) вече не е нужен.
      if (entry.persist.blockedSince === null && entry.persist.unconfirmed === null) this.#cancelRetry(entry)
      return lifecycleOf(entry) === 'faulted' ? 'faulted' : 'ready'
    } finally {
      this.#endCritical(pending)
    }
  }

  /** Проверка на запазения кандидат в store-а (ревизия + контролна сума). Записан → точно веднъж; незаписан → отхвърлен; неясен → ново повторение. */
  #resolveUnconfirmed(entry: MatchEntry, pending: Pending[], charge: 'client' | 'system'): 'written' | 'not-written' | 'unknown' | 'faulted' {
    const unconfirmed = entry.persist.unconfirmed!
    const started = this.#workNow()
    let resolution: DominoPersistenceResolution
    try {
      resolution = this.#persistence!.resolveUnconfirmed(entry.matchId)
    } catch {
      this.#accountWork(started, charge)
      this.#stats.persistFaults += 1
      this.#fault(entry, 'persistence-error', pending)
      return 'faulted'
    }
    this.#accountWork(started, charge)
    switch (resolution.status) {
      case 'unknown':
        this.#stats.persistResolveUnknown += 1
        this.#scheduleRetry(entry, pending, false)
        return entry.lifecycle === 'faulted' ? 'faulted' : 'unknown'
      case 'none':
        // Store-ът е загубил кандидата: проверката е невъзможна → fail-closed (не се анулира; възстановяването при старт е на 4Г).
        this.#stats.persistFaults += 1
        this.#fault(entry, 'persistence-unconfirmed-lost', pending)
        return 'faulted'
      case 'not-written':
        this.#stats.persistResolvedNotWritten += 1
        entry.persist.unconfirmed = null
        if (unconfirmed.create) {
          this.#abortStart(entry, pending)
        } else if (unconfirmed.prepared.trigger === 'client' && unconfirmed.prepared.actorId !== null) {
          // Едва сега е ДОКАЗАНО, че командата не е записана: окончателният отказ (до този момент клиентът имаше само `pending`). Кандидатът е
          // отхвърлен и никога не се изпълнява по-късно — нов опит изисква ново действие на играча.
          pending.push({ entry, notification: Object.freeze({ kind: 'command-resolved', matchId: entry.matchId, instance: entry.instance, actorId: unconfirmed.prepared.actorId, revision: entry.revision, outcome: 'rejected', reason: 'server-unavailable' }) })
        }
        // Нетрайният кандидат се отхвърля: системното действие се извежда отново от състоянието (безопасно автоматично повторение).
        return 'not-written'
      case 'written': {
        this.#stats.persistResolvedWritten += 1
        entry.persist.unconfirmed = null
        if (unconfirmed.create) {
          this.#activateStart(entry, unconfirmed.prepared, pending)
          return 'written'
        }
        if (resolution.revision !== entry.revision + 1) {
          this.#stats.persistFaults += 1
          this.#fault(entry, 'persistence-revision-mismatch', pending)
          return 'faulted'
        }
        // Точният кандидат се приема ТОЧНО веднъж (без нов двигател, стратегия и случайност). Периодът до проверката още не е компенсиран.
        // Изгледът е `resync`: клиентът, чиято команда е била `pending`, и всеки, който не е видял нищо през блокирането, взема пълното актуално състояние.
        let accepted = unconfirmed.prepared
        if (!accepted.resync) {
          try {
            accepted = { ...accepted, resync: true, publicDelivery: this.#buildDelivery(entry.matchId, accepted.next, accepted.events, null, entry.revision + 1, entry.revision, true) }
          } catch {
            this.#stats.viewErrors += 1
            this.#stats.persistFaults += 1
            this.#fault(entry, 'persistence-resync-view', pending)
            return 'faulted'
          }
        }
        this.#commitPrepared(entry, accepted, pending, false)
        if (entry.lifecycle === 'active') entry.persist.blockedSince = accepted.compensation ? accepted.now : (entry.persist.blockedSince ?? accepted.now)
        if (accepted.trigger === 'client' && accepted.actorId !== null) {
          pending.push({ entry, notification: Object.freeze({ kind: 'command-resolved', matchId: entry.matchId, instance: entry.instance, actorId: accepted.actorId, revision: entry.revision, outcome: 'accepted' }) })
        }
        return 'written'
      }
    }
  }

  /** Старт с неясен COMMIT, потвърден като записан: мачът става активен (срокът се планира след компенсацията на времето). */
  #activateStart(entry: MatchEntry, prepared: Prepared, pending: Pending[]): void {
    entry.lifecycle = 'active'
    entry.persist.blockedSince = prepared.now
    pending.push({ entry, notification: Object.freeze({ kind: 'match-started', matchId: entry.matchId, instance: entry.instance, revision: 1, seats: Object.freeze([...entry.state.playerOrder]) }) })
  }

  /** Старт с неясен COMMIT, потвърден като НЕзаписан: мачът се премахва от паметта (нищо не е записано; ефектите са върнати в същата транзакция). */
  #abortStart(entry: MatchEntry, pending: Pending[]): void {
    pending.push({ entry, notification: Object.freeze({ kind: 'match-start-failed', matchId: entry.matchId, instance: entry.instance }) })
    this.#remove(entry)
  }

  /**
   * Компенсация на замразеното игрово време: след блокиран запис всички игрови времена на мача се изместват с продължителността на блокирането
   * (от първия неуспешен опит до сега) — като отделен траен преход с ревизия +1. Така инфраструктурна грешка не дава нито неправомерно заместване
   * с бот, нито нов пълен срок: оставащото време се запазва. Приключил мач не се измества. При неуспех мачът остава блокиран (изместването се
   * преизчислява от първоначалния момент — не се удвоява).
   */
  #compensate(entry: MatchEntry, pending: Pending[], charge: 'client' | 'system'): 'done' | 'blocked' | 'unconfirmed' | 'faulted' {
    const since = entry.persist.blockedSince!
    if (entry.state.phase === 'finished') {
      entry.persist.blockedSince = null
      return 'done'
    }
    const now = this.#takeNow(entry)
    const shift = now - since
    if (shift <= 0) {
      entry.persist.blockedSince = null
      return 'done'
    }
    let prepared: Prepared
    try {
      prepared = this.#prepare(entry, shiftDominoMatchTime(entry.state, shift), [], now, 'system', 'infrastructure-pause', true)
    } catch (error) {
      this.#stats.persistFaults += 1
      this.#fault(entry, error instanceof RuntimeInconsistency || error instanceof DominoEngineError ? faultCodeOf(error) : 'persistence-compensation', pending)
      return 'faulted'
    }
    const outcome = this.#persistTransition(entry, prepared, pending, charge)
    if (outcome === 'committed') {
      this.#commitPrepared(entry, prepared, pending, false)
      entry.persist.blockedSince = null
      entry.persist.attempts = 0
      this.#stats.compensations += 1
      this.#stats.compensatedMs += shift
      return 'done'
    }
    return outcome === 'unknown' ? 'unconfirmed' : outcome === 'faulted' ? 'faulted' : 'blocked'
  }

  /** Нов игрови срок на мач без срок (след възобновяване). Грешка на scheduler-а → fail-closed. */
  #rearm(entry: MatchEntry, pending: Pending[]): void {
    if (entry.lifecycle !== 'active' || entry.timer !== null || entry.persist.blockedSince !== null) return
    let due: DominoDueAction | null
    try {
      due = getDominoNextDueAction(entry.state)
      if (due === null) throw new RuntimeInconsistency('an active match has no due action')
    } catch (error) {
      this.#fault(entry, faultCodeOf(error), pending)
      return
    }
    try {
      this.#armTimer(entry, due, this.#takeNow(entry))
    } catch {
      this.#stats.schedulerErrors += 1
      this.#fault(entry, SCHEDULER_FAILURE, pending)
    }
  }

  /** Край на критичната секция: уведомленията (не хвърлят), после флагът — винаги, дори при грешка в уведомяването. */
  #endCritical(pending: Pending[]): void {
    try {
      this.#deliver(pending)
    } finally {
      this.#busy = false
    }
  }

  /** Проверките на runtime над инвариантите на двигателя (той проверява състоянието след всеки преход). */
  #checkTransition(entry: MatchEntry, next: DominoMatchState, now: number): void {
    if (entry.lifecycle !== 'active' || entry.state.phase === 'finished') throw new RuntimeInconsistency('a finished match accepted a command')
    if (next === entry.state) throw new RuntimeInconsistency('the engine returned the same state object')
    if (next.matchId !== entry.matchId) throw new RuntimeInconsistency('the transition changed the match id')
    if (next.updatedAt < entry.state.updatedAt || next.updatedAt > now) throw new RuntimeInconsistency('the transition time is out of order')
    if (next.phase === 'finished' && (next.result === null || next.timing !== null)) throw new RuntimeInconsistency('a finished match needs a result and no deadline')
    if (next.phase !== 'finished' && next.result !== null) throw new RuntimeInconsistency('only a finished match has a result')
  }

  /** Край на мача: таймерът се спира, резултатът се фиксира, уведомлението за края — точно веднъж; предаването чака потвърждение. */
  #finish(entry: MatchEntry, result: Readonly<DominoMatchResult>, pending: Pending[]): void {
    this.#cancelTimer(entry)
    this.#dropDeferred(entry, pending, 'match-finished')
    this.#setCategory(entry, () => {
      entry.lifecycle = 'finished'
      entry.result = result
      entry.delivery = 'pending'
    })
    if (!entry.finishNotified) {
      entry.finishNotified = true
      pending.push({ entry, notification: Object.freeze({ kind: 'match-finished', matchId: entry.matchId, instance: entry.instance, revision: entry.revision, result }) })
    }
  }

  /** Fail-closed: мачът спира да приема команди и срокове; последното валидно състояние и вече фиксираният резултат остават. Не хвърля. */
  #fault(entry: MatchEntry, faultCode: DominoRuntimeFaultCode, pending: Pending[]): void {
    if (entry.lifecycle !== 'active' && entry.lifecycle !== 'starting') return
    this.#cancelTimer(entry)
    this.#cancelRetry(entry)
    entry.persist.unconfirmed = null
    this.#dropDeferred(entry, pending, 'match-unavailable')
    this.#setCategory(entry, () => {
      entry.lifecycle = 'faulted'
      entry.faultCode = faultCode
    })
    entry.cache.clear()
    entry.lastEvents = []
    this.#stats.faults += 1
    pending.push({ entry, notification: Object.freeze({ kind: 'match-faulted', matchId: entry.matchId, instance: entry.instance, revision: entry.revision, faultCode }) })
    this.#handOffFault(entry, faultCode)
  }

  /**
   * Етап 4Ж (D1): повреденият мач се предава на получателя (възстановяването), който го връща от трайното състояние с неблокиращ backoff. Синхронно, но получателят само
   * планира работа; изключение се брои и не пречи на runtime. След спиране не се предава (нищо не може да се записва след финалния маркер).
   */
  #handOffFault(entry: MatchEntry, faultCode: DominoRuntimeFaultCode): void {
    const handler = this.#faultHandler
    if (handler === null || this.#stopped) return
    this.#stats.faultHandoffs += 1
    try {
      handler(Object.freeze({ matchId: entry.matchId, instance: entry.instance, faultCode }))
    } catch {
      this.#stats.callbackErrors += 1
    }
  }

  /** Повреда извън преход (callback на таймер). Запазва флага на критичната секция на извикващия (ако има такъв). Не хвърля. */
  #faultAndNotify(entries: readonly MatchEntry[], faultCode: DominoRuntimeFaultCode): void {
    const pending: Pending[] = []
    const wasBusy = this.#busy
    this.#busy = true
    try {
      for (const entry of entries) this.#fault(entry, faultCode, pending)
    } finally {
      try {
        this.#deliver(pending)
      } finally {
        this.#busy = wasBusy
      }
    }
  }

  /**
   * Уведомленията — след подмяната. Синхронна грешка и отхвърлен Promise на получателя се броят и поглъщат (без unhandledRejection);
   * преходът е приет и не се повтаря. Успешното извикване НЕ потвърждава предаването на резултата. Не хвърля.
   */
  #deliver(pending: Pending[]): void {
    for (const { entry, notification } of pending) {
      this.#stats.notifications += 1
      if (this.#listener === undefined) continue
      let failed = false
      try {
        const outcome = this.#listener(notification)
        const kind = classifyOutcome(outcome)
        if (kind === 'promise') {
          // Вграденият then на нативния Promise: обработчикът не хвърля, производният Promise винаги се изпълнява — без unhandledRejection.
          NATIVE_THEN.call(outcome as Promise<unknown>, undefined, () => this.#onAsyncFailure(entry, notification))
        } else if (kind === 'foreign-thenable') {
          // Нарушение на договора: чуждият then НЕ се извиква (той би могъл сам да върне отхвърлен Promise).
          this.#stats.listenerContractErrors += 1
          failed = true
        }
      } catch {
        failed = true
      }
      if (failed) {
        this.#stats.notificationErrors += 1
        this.#markDeliveryFailed(entry, notification)
      }
    }
  }

  /** Отхвърлен Promise на получателя (по-късно, извън критичната секция). Проверява идентичността на конкретния мач. Не хвърля. */
  #onAsyncFailure(entry: MatchEntry, notification: DominoRuntimeNotification): void {
    try {
      this.#stats.notificationErrors += 1
      this.#stats.asyncNotificationErrors += 1
      this.#markDeliveryFailed(entry, notification)
    } catch {
      this.#stats.callbackErrors += 1
    }
  }

  /** Неуспешно уведомление за края: резултатът остава задържан ('failed'); вече потвърден резултат не се връща назад. */
  #markDeliveryFailed(entry: MatchEntry, notification: DominoRuntimeNotification): void {
    if (notification.kind !== 'match-finished' || this.#matches.get(entry.matchId) !== entry || entry.instance !== notification.instance) return
    if (entry.lifecycle === 'finished' && entry.delivery === 'pending') entry.delivery = 'failed'
  }

  // ── Време ──

  /** Довереното време: часовникът на сървъра, но никога по-рано от вече подаденото (и от последния приет преход на мача). Не хвърля. */
  #takeNow(entry: MatchEntry | null): number {
    let raw: unknown
    try {
      raw = this.#clock.now()
    } catch {
      raw = Number.NaN
    }
    let value = this.#lastNow
    if (typeof raw === 'number' && Number.isFinite(raw) && Math.floor(raw) >= this.#lastNow && Math.floor(raw) <= DOMINO_MAX_TIME_MS) value = Math.floor(raw)
    else this.#stats.clockRegressions += 1
    if (entry !== null && entry.state.updatedAt > value) value = entry.state.updatedAt
    this.#lastNow = value
    return value
  }

  // ── Бюджет на цикъла ──

  /**
   * Подновяването на бюджета в следващия цикъл: setImmediate, при отказ — резервно setTimer(0). Ако и двата механизма откажат, бюджетът
   * НЕ се подновява (fail-closed): броячите остават в сила, претоварващите клиентски команди получават 'overloaded', а системните действия
   * над бюджета чакат в опашката. Всяко следващо извикване опитва отново — при възстановен scheduler бюджетът се подновява нормално.
   */
  #noteTurn(): void {
    if (this.#turnReset !== null || this.#stopped) return
    this.#turnReset = this.#scheduleSoon(() => this.#resetTurn(), 'immediate-first')
  }

  #resetTurn(): void {
    try {
      this.#turnReset = null
      this.#turnClientCount = 0
      this.#turnSystemCount = 0
      this.#turnWorkMs = 0
      this.#turnClientWorkMs = 0
      this.#turnOverrun = false
      for (const entry of this.#turnTouched) entry.turnClientCount = 0
      this.#turnTouched.clear()
      this.#turnActors.clear()
      this.#recoverScheduling()
    } catch {
      this.#stats.callbackErrors += 1
    }
  }

  /** Извикване „скоро“ с резервен механизъм (setImmediate ↔ setTimer(0)); null — и двата отказаха. Не хвърля. */
  #scheduleSoon(callback: () => void, order: 'immediate-first' | 'timer-first'): SoonCall | null {
    for (const viaTimer of order === 'immediate-first' ? [false, true] : [true, false]) {
      try {
        return { handle: viaTimer ? this.#scheduler.setTimer(callback, 0) : this.#scheduler.setImmediate(callback), viaTimer }
      } catch {
        this.#stats.schedulerErrors += 1
      }
    }
    return null
  }

  #cancelSoon(call: SoonCall): void {
    try {
      if (call.viaTimer) this.#scheduler.clearTimer(call.handle)
      else this.#scheduler.clearImmediate(call.handle)
    } catch {
      this.#stats.schedulerErrors += 1
    }
  }

  /**
   * Повторен опит за планиране след отказ на scheduler-а: чакащи срокове без общ таймер → нов опит. Вика се при всяка активност на runtime
   * (команда, старт, потвърждение, callback на таймер, подновяване на бюджета). O(1), не хвърля.
   */
  #recoverScheduling(): void {
    if (!this.#stopped && this.#drainTimer === null && (this.#overdue.length > 0 || this.#deferred.length > 0)) this.#armDrain()
  }

  // ── Таймери ──

  /** След приет преход: същото дължимо действие (вид, срок, идентичност) → срокът остава; иначе старият се отменя и се планира новият. */
  #syncTimer(entry: MatchEntry, due: DominoDueAction, now: number): void {
    if (entry.timer !== null && entry.timer.key === dueKey(due)) {
      this.#stats.timersKept += 1
      return
    }
    this.#cancelTimer(entry)
    this.#armTimer(entry, due, now)
  }

  /** Нов Node таймер за дължимото действие. Хвърля САМО ако scheduler-ът откаже (тогава мачът остава без срок — извикващият решава). */
  #armTimer(entry: MatchEntry, due: DominoDueAction, now: number): void {
    if (this.#stopped || entry.timer !== null) throw new RuntimeInconsistency('a match can have only one game timer')
    this.#generation += 1
    const generation = this.#generation
    const matchId = entry.matchId
    const handle = this.#scheduler.setTimer(() => this.#onTimer(matchId, generation), Math.max(0, due.dueAt - now))
    entry.timer = { handle, queued: false, key: dueKey(due), kind: due.kind, dueAt: due.dueAt, generation }
    this.#activeGameTimers += 1
    this.#stats.timersArmed += 1
  }

  /** Отмяна на срока (Node таймер или място в опашката). Не хвърля: грешка на clearTimer е безвредна — поколението прави callback-а остарял. */
  #cancelTimer(entry: MatchEntry): void {
    const timer = entry.timer
    if (timer === null) return
    entry.timer = null
    this.#activeGameTimers -= 1
    this.#stats.timersCancelled += 1
    if (timer.queued) {
      const index = this.#overdue.indexOf(entry)
      if (index >= 0) this.#overdue.splice(index, 1)
      return
    }
    try {
      this.#scheduler.clearTimer(timer.handle)
    } catch {
      this.#stats.schedulerErrors += 1
    }
  }

  /**
   * Callback на игровия таймер — изцяло защитен (изключение не стига до event loop). Остарял (отменен, но вече поставен за изпълнение; след
   * спиране; за освободен мач) — без ефект. Над системния бюджет, по време на друг преход или при непразна опашка — срокът влиза в подредената
   * опашка на просрочените срокове (без нов таймер на мач). Иначе — изпълнява се веднага.
   */
  #onTimer(matchId: string, generation: number): void {
    try {
      this.#stats.timerCallbacks += 1
      this.#recoverScheduling()
      const entry = this.#matches.get(matchId)
      if (this.#stopped || entry === undefined || entry.timer === null || entry.timer.queued || entry.timer.generation !== generation) {
        this.#stats.staleCallbacks += 1
        return
      }
      const fired = entry.timer
      if (this.#busy || this.#overdue.length > 0 || this.#turnSystemCount >= this.#limits.maxSystemActionsPerTurn || !this.#systemWriteAllowed()) {
        // Мекият бюджет на трайните записи: изчерпан → срокът чака подредената опашка (без загуба, по реда на изтичане).
        if (!this.#busy && this.#persistence !== null && !this.#systemWriteAllowed()) this.#stats.persistSystemBudgetDeferrals += 1
        this.#enqueueOverdue(entry, fired)
        return
      }
      entry.timer = null
      this.#activeGameTimers -= 1
      this.#runDue(entry, fired)
    } catch {
      this.#onCallbackError(matchId)
    }
  }

  /** Неочаквана грешка в callback: засегнатият активен мач става fail-closed; runtime продължава. Не хвърля. */
  #onCallbackError(matchId: string): void {
    this.#stats.callbackErrors += 1
    try {
      const entry = this.#matches.get(matchId)
      if (entry !== undefined && entry.lifecycle === 'active' && !this.#stopped) this.#faultAndNotify([entry], 'unexpected-error')
    } catch {
      // #faultAndNotify не хвърля; защита на event loop от неочаквано.
    }
  }

  /** Изпълнение на дължимото действие (срокът е изтекъл и е взет от таймера или от опашката). */
  #runDue(entry: MatchEntry, fired: GameTimer): void {
    // Етап 4Ж, R1: командата, получена ПРЕДИ срока (сървърният момент на получаване е ≤ срока), се изпълнява първа — изчерпаният бюджет не води до заместване от бот.
    // Ако преходът е сменил срока, новият таймер вече е планиран; ако командата е отказана, срокът продължава.
    // Етап 4Ж2, N1: ако записът на командата остави мача БЛОКИРАН (BUSY — нищо не е записано) или с НЕЯСЕН COMMIT, системното действие НЕ се изпълнява: нито бот вместо човека,
    // нито запис върху старо състояние (мачът чака проверка/компенсация на времето, след които срокът се насрочва наново от повторението).
    if (entry.deferred !== null && entry.deferred.receivedAt <= fired.dueAt) {
      const deferred = this.#takeDeferred(entry)
      if (deferred !== null) this.#executeDeferred(entry, deferred)
      if (lifecycleOf(entry) !== 'active' || entry.timer !== null || entry.persist.blockedSince !== null || entry.persist.unconfirmed !== null) return
    }
    let due: DominoDueAction | null
    try {
      due = getDominoNextDueAction(entry.state)
      if (due === null) throw new RuntimeInconsistency('an active match has no due action')
    } catch (error) {
      this.#faultAndNotify([entry], faultCodeOf(error))
      return
    }
    const now = this.#takeNow(entry)
    if (dueKey(due) !== fired.key || now < due.dueAt) {
      // Преждевременно (или — защитно — разминаване с дължимото действие): действието не се губи, планира се отново.
      this.#stats.prematureCallbacks += 1
      try {
        this.#armTimer(entry, due, now)
      } catch {
        this.#stats.schedulerErrors += 1
        this.#faultAndNotify([entry], SCHEDULER_FAILURE)
      }
      return
    }
    this.#noteTurn()
    this.#turnSystemCount += 1
    if (this.#turnSystemCount > this.#stats.maxTurnSystemLoad) this.#stats.maxTurnSystemLoad = this.#turnSystemCount
    const command = due.command
    // Със store: тегленията на неуспешния опит за нов рунд се записват и се ПОВТАРЯТ при следващия опит (без нови случайни решения).
    let random: DominoRandomSource = this.#random
    if (this.#persistence !== null && due.kind === 'start-next-round') {
      const roundNo = entry.state.roundNo
      if (entry.persist.replay === null || entry.persist.replay.roundNo !== roundNo) entry.persist.replay = { roundNo, draws: [] }
      random = new ReplayRandom(this.#random, entry.persist.replay.draws)
    }
    const env: DominoMatchEnv = this.#botStrategy === undefined ? { now, random } : { now, random, botStrategy: this.#botStrategy }
    const result = this.#transact(entry, 'system', due.kind, now, () => applyDominoSystemCommand(entry.state, command, env))
    // Дължимото действие, изведено от текущото състояние и подадено след срока си, трябва да бъде прието: всичко друго е несъответствие → fail-closed.
    if (result.status === 'rejected' && entry.lifecycle === 'active') this.#faultAndNotify([entry], 'runtime-inconsistency')
  }

  // ── Опашка на просрочените срокове (R1) ──

  /**
   * Срокът влиза в опашката по реда на изтичане (при равни — по реда на постъпване). Мачът запазва ЕДИН срок (мястото в опашката заменя
   * Node таймера): без дублиране, без загуба, без нов таймер на мач. Опашката се обработва от ЕДИН общ таймер (#onDrain).
   */
  #enqueueOverdue(entry: MatchEntry, fired: GameTimer): void {
    this.#stats.deferredCallbacks += 1
    this.#generation += 1
    entry.timer = { handle: null, queued: true, key: fired.key, kind: fired.kind, dueAt: fired.dueAt, generation: this.#generation }
    const queue = this.#overdue
    let low = 0
    let high = queue.length
    while (low < high) {
      const middle = (low + high) >>> 1
      const other = queue[middle]!.timer!
      if (other.dueAt < fired.dueAt || (other.dueAt === fired.dueAt && other.generation < this.#generation)) low = middle + 1
      else high = middle
    }
    queue.splice(low, 0, entry)
    if (queue.length > this.#stats.maxOverdueQueue) this.#stats.maxOverdueQueue = queue.length
    this.#noteTurn()
    this.#armDrain()
  }

  /** Общият извикващ механизъм на опашката: setTimer(0), резервно setImmediate. */
  #armDrain(): void {
    if (this.#drainTimer !== null || this.#stopped || (this.#overdue.length === 0 && this.#deferred.length === 0)) return
    this.#generation += 1
    const generation = this.#generation
    const call = this.#scheduleSoon(() => this.#onDrain(generation), 'timer-first')
    if (call !== null) {
      this.#drainTimer = { ...call, generation }
      return
    }
    // И двата механизма отказаха. Сроковете остават в опашката (без загуба и без дублиране) и се обработват при следващата активност, ако
    // има вътрешен повод за нов опит (зареден Node таймер на runtime). Без такъв повод изпълнението не може да бъде гарантирано →
    // явен fail-closed на чакащите мачове ('scheduler-failure').
    if (!this.#hasInternalTrigger()) this.#faultAndNotify([...new Set([...this.#overdue, ...this.#deferred])], SCHEDULER_FAILURE)
  }

  /** Има ли зареден таймер на runtime, чийто callback ще опита отново (игрови Node таймер, таймер за освобождаване, подновяване на бюджета). */
  #hasInternalTrigger(): boolean {
    return this.#activeGameTimers > this.#overdue.length || this.#releaseTimers > 0 || this.#turnReset !== null
  }

  #cancelDrain(): void {
    const drain = this.#drainTimer
    if (drain === null) return
    this.#drainTimer = null
    this.#cancelSoon(drain)
  }

  /** Обработка на опашката: най-старите срокове първи, до системния бюджет на цикъла; остатъкът — в следващия цикъл (един общ таймер). */
  #onDrain(generation: number): void {
    try {
      if (this.#drainTimer === null || this.#drainTimer.generation !== generation) return
      this.#drainTimer = null
      if (this.#stopped) return
      if (!this.#busy) {
        // Отложените клиентски команди — първи и по реда на получаване (в рамките на клиентския дял на мекия бюджет; системните срокове имат резерв).
        while (this.#deferred.length > 0 && this.#clientWriteAllowed() && !this.#stopped) {
          const queued = this.#deferred[0]!
          const deferred = this.#takeDeferred(queued)
          if (deferred === null) continue
          try {
            this.#executeDeferred(queued, deferred)
          } catch {
            this.#onCallbackError(queued.matchId)
          }
        }
        while (this.#overdue.length > 0 && this.#turnSystemCount < this.#limits.maxSystemActionsPerTurn && this.#systemWriteAllowed() && !this.#stopped) {
          const entry = this.#overdue.shift()!
          const marker = entry.timer
          if (marker === null || !marker.queued) continue // защитно: в опашката е само мач с чакащ срок (#cancelTimer го маха)
          entry.timer = null
          this.#activeGameTimers -= 1
          try {
            this.#runDue(entry, marker)
          } catch {
            this.#onCallbackError(entry.matchId)
          }
        }
      }
      this.#armDrain()
    } catch {
      this.#stats.callbackErrors += 1
    }
  }

  // ── Освобождаване на потвърден резултат ──

  /** Таймер за освобождаване на потвърден резултат. Не хвърля: при грешка резултатът остава (изрично releaseMatch или изместване). */
  #scheduleRelease(entry: MatchEntry): void {
    if (this.#stopped || entry.releaseTimer !== null || entry.lifecycle !== 'finished' || entry.delivery !== 'confirmed' || this.#matches.get(entry.matchId) !== entry) return
    this.#generation += 1
    const generation = this.#generation
    const matchId = entry.matchId
    try {
      const handle = this.#scheduler.setTimer(() => this.#onRelease(matchId, generation), this.#limits.finishedRetentionMs)
      entry.releaseTimer = { handle, generation }
      this.#releaseTimers += 1
    } catch {
      this.#stats.schedulerErrors += 1
    }
  }

  #cancelRelease(entry: MatchEntry): void {
    const timer = entry.releaseTimer
    if (timer === null) return
    entry.releaseTimer = null
    this.#releaseTimers -= 1
    try {
      this.#scheduler.clearTimer(timer.handle)
    } catch {
      this.#stats.schedulerErrors += 1
    }
  }

  #onRelease(matchId: string, generation: number): void {
    try {
      this.#recoverScheduling()
      const entry = this.#matches.get(matchId)
      if (this.#stopped || entry === undefined || entry.releaseTimer === null || entry.releaseTimer.generation !== generation) return
      entry.releaseTimer = null
      this.#releaseTimers -= 1
      if (entry.lifecycle === 'finished' && entry.delivery === 'confirmed') this.#remove(entry)
    } catch {
      this.#stats.callbackErrors += 1
    }
  }

  // ── Защитени изгледи ──

  /** Изгледът и проекцията на събитията за един получател (`viewer` = null → публичният), замразени. */
  #buildDelivery(matchId: string, state: DominoMatchState, events: readonly DominoMatchEvent[], viewer: string | null, revision: number, prevRevision: number, resync = false): DominoRuntimeDelivery {
    const view = createDominoMatchView(state, viewer)
    const eventViews = projectDominoMatchEvents(events, viewer, state)
    this.#stats.viewsBuilt += 1
    return deepFreeze({ matchId, revision, prevRevision, audience: viewer === null ? 'public' : 'participant', view, events: eventViews, ...(resync ? { resync: true as const } : {}) })
  }
}

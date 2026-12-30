// Домино — модулът на мачовете (Етап 5Д): ЕДИН вход, който съчетава runtime, трайното хранилище, възстановяването при старт, контролираното спиране и оркестратора на старта,
// и ги включва в общия старт и общото спиране на сървъра. Всичко, което е специфично за Домино, живее тук и в съседните модули; в `index.ts` остават само регистрации и лепило.
//
// Готовност (startup barrier): `disabled` (флагът е изключен — базата не се пипа) → `initialization` → `recovering` → `ready`; `failed` (хранилището не може да се отвори или възстановяването е повредено) е
// fail-closed. До `ready` претенция за старт не се създава (стартовата бариера на хранилището на масите), runtime не приема нови мачове, а команда към невъзстановен мач се отказва (`server-unavailable` на клиента).
//
// ИГРОВОТО ВРЕМЕ НЕ ТЕЧЕ, ДОКАТО СЪРВЪРЪТ НЕ МОЖЕ РЕАЛНО ДА ПРИЕМА КОМАНДИ (раздели 30.4 и 31.11):
//   • при старт: runtime е със затворен прием; `start()` се вика ЕДВА СЛЕД като сървърът слуша (`httpServer.listen`), и възстановяването регистрира мачовете (с компенсиран престой) чак тогава — времето между
//     рестарта и готовността на приема е компенсирано по `stoppedAt`/`savedAt`, а не изживяно от играчите;
//   • при спиране: `stop()` се вика ПЪРВО (преди затварянето на WebSocket) — приемът се затваря и игровото време се замразява синхронно (`beginStop`), после се записват маркерите `stoppedAt` в ограничено време.
//
// ГРЕШКА В ДОМИНО НЕ БЛОКИРА ДРУГИТЕ ИГРИ: нито един метод на модула не хвърля; повреда на хранилището го прави `failed` (без нови мачове, без пипане на другите игри); `failStop` на хранилището НЕ убива процеса
// (подразбиращото се `failStopProcess` хвърля извън стека): връзката на Домино се затваря (откатва отворената транзакция и освобождава заключването на общия файл), модулът става `failed`, а грешката се
// докладва и се хвърля само в стека на неуспелия запис — мачът на runtime преминава в `faulted`, останалите игри не го усещат.

import { createDominoMatchStore } from '../store/dominoMatchStore.js'
import { createDominoRecovery } from '../recovery/dominoRecovery.js'
import type { DominoReadiness, DominoRecovery, DominoRecoveryCancelContext, DominoRecoveryFinishContext, DominoRecoveryOptions, DominoRecoveryReport } from '../recovery/dominoRecoveryTypes.js'
import { createDominoRuntime } from '../runtime/dominoRuntime.js'
import type { DominoRuntime, DominoRuntimeCommandResult, DominoRuntimeDelivery, DominoRuntimeLimits, DominoRuntimeNotification, DominoRuntimeOptions, DominoRuntimePersistence } from '../runtime/index.js'
import { createDominoShutdown } from '../shutdown/dominoShutdown.js'
import type { DominoShutdown, DominoShutdownLimits, DominoShutdownReport } from '../shutdown/dominoShutdownTypes.js'
import type { DominoLobbyMatchSummary, DominoMatchStore, DominoStoreEffect } from '../store/index.js'
import type { DominoLobbyGameRecord, DominoLobbyGamesSource } from './dominoLobby.js'
import type { DominoParticipationCheck } from '../tables/dominoParticipation.js'
import type { DominoStartClaim, DominoWaitingRoomsStore } from '../tables/dominoWaitingRoomsStore.js'
import { createDominoMatchOrchestrator, type DominoMatchOrchestrator, type DominoOrchestratorScheduler } from './dominoMatchOrchestrator.js'
import type { DominoCommunicationMatch, DominoTableCommunication } from './dominoTableCommunication.js'
import { readDominoVoiceTableId } from './dominoVoiceSettings.js'
import { readDominoWatchAccess, type DominoWatchAccess } from './dominoWatchAccess.js'
import { findDominoActiveMatchInSharedDatabase, type DominoDeletionDatabase } from './dominoProfileDeletion.js'
import { createDominoFinanceSettlementHandler, createDominoOutboxProcessor, type DominoOutboxHandler, type DominoOutboxProcessor } from '../finance/dominoOutboxProcessor.js'
import type { DominoOutboxEvent } from '../store/dominoStoreTypes.js'
import { listDominoAdminMatches, type DominoAdminMatchesResult } from './dominoAdminOverview.js'


/**
 * Отваря трайното хранилище на мачовете върху общия файл на базата (асинхронно: `node:sqlite` се зарежда динамично). Собствена връзка с неблокиращо изчакване на заключване (busy_timeout 0): Домино никога не
 * бави другите игри, а при зает файл записът се повтаря със собствен backoff. Липсваща схема → `DominoStoreError('schema-missing')` (няма production миграция до Етап 5Ж → модулът е `failed`).
 * Единственото място, през което `index.ts` стига до хранилището на мачовете.
 */
export async function openDominoMatchStoreForServer(databaseFilePath: string, hooks: { failStop: (error: Error) => never }): Promise<DominoMatchStore> {
  return createDominoMatchStore(databaseFilePath, { failStop: hooks.failStop })
}

export type DominoMatchModuleState ='disabled' | 'failed' | 'initialization' | 'recovering' | 'ready' | 'stopping' | 'stopped'

/** Гласовите маси на мачовете след рестарт (формата на `VoiceRestoredTable` на общата услуга). */
export type DominoRestoredVoiceTable = { phase: 'in_game'; roomId: string; voiceTableId: string; activeProfileIds: string[] }

export type DominoMatchModuleDeps = {
  /** false → модулът е `disabled`: нищо не се отваря, не се чете и не се променя (базата не се пипа). */
  enabled: () => boolean
  /** Трайното хранилище (SYNC; в production е отворено предварително от `index.ts`, защото отварянето е асинхронно). Хвърляне → модулът е `failed` (напр. липсваща схема — няма production миграция до Етап 5Ж). */
  openStore: () => DominoMatchStore
  /** Хранилището на чакалните — късно свързване (лобито се създава след модула). */
  rooms: () => DominoWaitingRoomsStore
  communication: DominoTableCommunication
  checkParticipation: DominoParticipationCheck
  canProfileAccess: (profileId: string) => boolean
  /** Седналите в масата получават „стартът не стана, масата чака“ (асинхронен неуспех). */
  notifyStartFailure: (roomId: string) => void
  scheduler: DominoOrchestratorScheduler
  onError: (cause: unknown) => void
  /** Диагностичен ред (по подразбиране без изход). */
  log?: (line: string) => void
  // ── Портове за Етап 6 (в production липсват; тестовете подават тестови ефекти) ──
  startEffects?: (claim: DominoStartClaim) => readonly DominoStoreEffect[] | undefined
  finishEffects?: DominoRuntimePersistence['effectsForFinish']
  recoveryEffectsForCancel?: (context: DominoRecoveryCancelContext) => readonly DominoStoreEffect[] | undefined
  recoveryEffectsForFinish?: (context: DominoRecoveryFinishContext) => readonly DominoStoreEffect[] | undefined
  limits?: { runtime?: Partial<DominoRuntimeLimits>; shutdown?: Partial<DominoShutdownLimits> }
  // ── Подменими вътрешни входове (само за тестове с фалшиво време; продукцията ползва стойностите по подразбиране) ──
  createRuntime?: (options: DominoRuntimeOptions) => DominoRuntime
  createRecovery?: (dependencies: { store: DominoMatchStore; runtime: DominoRuntime }, options: DominoRecoveryOptions) => DominoRecovery
  createShutdown?: (dependencies: { runtime: DominoRuntime; store: DominoMatchStore; recovery: DominoRecovery }, options: { limits?: Partial<DominoShutdownLimits> }) => DominoShutdown
  retryDelaysMs?: readonly number[]
  heldPollMs?: number
  /** Всяко известие на runtime СЛЕД обработката му от оркестратора (Етап 5Е: каналът на мача разпраща състоянието). Грешка се докладва и не пречи. */
  onMatchNotification?: (note: DominoRuntimeNotification) => void
  /** Мачът е доказано записан и масата е затворена (Етап 5Е). */
  onMatchStarted?: (matchId: string) => void
  /**
   * Мачовете за „Играещи“/„Приключили“ в лобитата са се променили: мач е започнал (след доказан запис) или е приключил (след записания край). Анулирането минава през outbox-а (там е отделната връзка).
   * Не хвърля към извикващия: грешката се докладва.
   */
  onLobbyGamesChanged?: () => void
  /**
   * Етап 5Ж: НЕЗАВИСИМ четец на споделената база (отделна връзка само за четене, `query_only`; в production — втора връзка към същия файл). Ползва се САМО за ангажимента по профил, когато
   * собствената връзка на Домино е недостъпна (fail-stop, повредено отваряне): така „недостъпно хранилище на Домино“ не прави профил с мач „неизвестен“ и не блокира профили без мач.
   */
  openIndependentReader?: () => DominoDeletionDatabase & { close: () => void }
  /**
   * Етап 5З (корекция): флагът `DOMINO_TEST_ENABLED` забранява САМО нови маси и мачове — започнатите мачове се възстановяват и довършват независимо от него. Връща ли false, стартовата бариера
   * (`isStartOpen`) е затворена: няма нови претенции за старт; възстановяването, runtime и ангажиментите по профил работят. По подразбиране — true.
   */
  startsAllowed?: () => boolean
  /** Етап 9А: целта в точки по настройката на администратора, за мач с `capacity` играчи (чете се само при реалния старт; виж оркестратора). */
  targetScoreFor?: (capacity: 2 | 4) => number | undefined
  /**
   * Етап 6: потребителят на outbox. Липсва → няма потребител (досегашното поведение на тестовете). Присъства → терминалните събития се обработват от ВСИЧКИ обработчици и
   * се маркират като доставени САМО когато всеки е 'done' (недоставеното блокира изтриването на профил — 5Ж). По подразбиране се включва вграденият обработчик на финансите
   * (доказателство от ledger-а през независимия четец; `financeVerification: false` го изключва); `handlers` са допълнителни (напр. за бъдещи етапи).
   */
  outbox?: {
    handlers?: readonly DominoOutboxHandler[]
    financeVerification?: boolean
    /** Часовникът на потребителя (ms) — ЗАДЪЛЖИТЕЛЕН: модулът няма реален часовник (в production — `Date.now`, в тестовете — фалшивият). */
    now: () => number
    pollMs?: number
    batchSize?: number
    retryDelaysMs?: readonly number[]
    /** Сигнал за терминално събитие, чийто финансов край не е доказан (кодове на разминаванията; без суми). */
    onUnsettled?: (event: DominoOutboxEvent, codes: readonly string[]) => void
  }
}

export function createDominoMatchModule(deps: DominoMatchModuleDeps) {
  const log = deps.log ?? ((): void => undefined)
  let state: DominoMatchModuleState = 'initialization'
  let failure: string | null = null
  let store: DominoMatchStore | null = null
  let runtime: DominoRuntime | null = null
  let recovery: DominoRecovery | null = null
  let shutdown: DominoShutdown | null = null
  let orchestrator: DominoMatchOrchestrator | null = null
  let outboxProcessor: DominoOutboxProcessor | null = null
  let stopPromise: Promise<DominoShutdownReport | null> | null = null
  let lastShutdownReport: DominoShutdownReport | null = null
  /** Независимият четец (по заявка); след окончателното спиране не се отваря наново. */
  let independentReader: (DominoDeletionDatabase & { close: () => void }) | null = null
  let readerClosedForGood = false
  function closeIndependentReader(forGood: boolean): void {
    if (forGood) readerClosedForGood = true
    const reader = independentReader
    independentReader = null
    try { reader?.close() } catch (cause) { report(cause) }
  }

  function report(cause: unknown): void {
    try { deps.onError(cause) } catch { /* грешката на самия отчет не се разпространява */ }
  }
  /** Мач е започнал или приключил → лобитата опресняват „Играещи“/„Приключили“ (слято и без абонати без четене — на страната на лобито). Не хвърля. */
  function notifyLobbyGamesChanged(): void {
    try { deps.onLobbyGamesChanged?.() } catch (cause) { report(cause) }
  }
  function fail(code: string, cause?: unknown): void {
    if (state === 'failed' || state === 'stopped') return
    state = 'failed'
    failure = code
    if (cause !== undefined) report(cause)
    log(`[domino-match] failed code=${code}`)
  }

  /**
   * Fail-stop на хранилището (транзакцията остана отворена и не може да се откатне): процесът НЕ се убива. Връзката на Домино се затваря (откатва отворената транзакция и пуска заключването на общия файл),
   * модулът става `failed`, грешката се докладва и се хвърля само в стека на неуспелия запис (мачът на runtime преминава в `faulted`).
   */
  function failStop(error: Error): never {
    fail('store-fail-stop', error)
    try { store?.close() } catch (cause) { report(cause) }
    throw error
  }

  // ── Сглобяване ──
  if (!safe(deps.enabled, false)) {
    state = 'disabled'
  } else {
    try {
      store = deps.openStore()
      const openedStore = store
      const persistence: DominoRuntimePersistence = {
        createMatch: (input) => openedStore.createMatch(input as never),
        saveTransition: (input) => openedStore.saveTransition(input as never),
        resolveUnconfirmed: (matchId) => openedStore.resolveUnconfirmed(matchId) as never,
        ...(deps.finishEffects === undefined ? {} : { effectsForFinish: deps.finishEffects }),
      }
      const runtimeOptions: DominoRuntimeOptions = {
        persistence,
        admission: 'closed',
        onNotification: (note) => {
          orchestrator?.onNotification(note)
          if (note.kind === 'match-finished') outboxProcessor?.kick()
          try { deps.onMatchNotification?.(note) } catch (cause) { report(cause) }
          if (note.kind === 'match-finished') notifyLobbyGamesChanged()
        },
        ...(deps.limits?.runtime === undefined ? {} : { limits: deps.limits.runtime }),
      }
      const createdRuntime = (deps.createRuntime ?? createDominoRuntime)(runtimeOptions)
      runtime = createdRuntime
      if (deps.outbox !== undefined) {
        const options = deps.outbox
        const handlers: DominoOutboxHandler[] = []
        if (options.financeVerification !== false) {
          handlers.push(createDominoFinanceSettlementHandler({ openReader: financeReader, ...(options.onUnsettled === undefined ? {} : { onUnsettled: options.onUnsettled }) }))
        }
        handlers.push(...(options.handlers ?? []))
        outboxProcessor = createDominoOutboxProcessor({
          store: () => (state === 'failed' || state === 'stopped' ? null : store),
          handlers,
          scheduler: deps.scheduler,
          now: options.now,
          onError: report,
          ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
          ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
          ...(options.retryDelaysMs === undefined ? {} : { retryDelaysMs: options.retryDelaysMs }),
        })
      }
      orchestrator = createDominoMatchOrchestrator({
        runtime: createdRuntime,
        store: openedStore,
        rooms: deps.rooms(),
        communication: deps.communication,
        checkParticipation: deps.checkParticipation,
        canProfileAccess: deps.canProfileAccess,
        isStartOpen,
        scheduler: deps.scheduler,
        notifyStartFailure: deps.notifyStartFailure,
        onError: deps.onError,
        ...(deps.startEffects === undefined ? {} : { startEffects: deps.startEffects }),
        ...(deps.targetScoreFor === undefined ? {} : { targetScoreFor: deps.targetScoreFor }),
        ...(deps.retryDelaysMs === undefined ? {} : { retryDelaysMs: deps.retryDelaysMs }),
        ...(deps.heldPollMs === undefined ? {} : { heldPollMs: deps.heldPollMs }),
        ...(deps.onMatchStarted === undefined && deps.onLobbyGamesChanged === undefined ? {} : {
          onMatchStarted: (matchId: string): void => {
            try { deps.onMatchStarted?.(matchId) } finally { notifyLobbyGamesChanged() }
          },
        }),
      })
      const createdRecovery = (deps.createRecovery ?? createDominoRecovery)(
        { store: openedStore, runtime: createdRuntime },
        {
          enabled: true,
          ...(deps.recoveryEffectsForCancel === undefined ? {} : { effectsForCancel: deps.recoveryEffectsForCancel }),
          ...(deps.recoveryEffectsForFinish === undefined ? {} : { effectsForFinish: deps.recoveryEffectsForFinish }),
          onReadinessChange: (readiness, recoveryReport) => onReadiness(readiness, recoveryReport),
        },
      )
      recovery = createdRecovery
      shutdown = (deps.createShutdown ?? createDominoShutdown)({ runtime: createdRuntime, store: openedStore, recovery: createdRecovery }, deps.limits?.shutdown === undefined ? {} : { limits: deps.limits.shutdown })
    } catch (cause) {
      store = null
      runtime = null
      recovery = null
      shutdown = null
      orchestrator = null
      outboxProcessor = null
      fail(cause instanceof Error && typeof (cause as { code?: unknown }).code === 'string' ? `open-${String((cause as { code?: unknown }).code)}` : 'open-failed', cause)
    }
  }

  function safe<T>(action: () => T, fallback: T): T {
    try { return action() } catch (cause) { report(cause); return fallback }
  }

  function onReadiness(readiness: DominoReadiness, recoveryReport: DominoRecoveryReport): void {
    log(`[domino-match] readiness=${readiness} matches=${recoveryReport.total} recovered=${recoveryReport.recovered} cancelled=${recoveryReport.cancelled} waiting=${recoveryReport.waiting} closed=${recoveryReport.closed}`)
    if (readiness === 'failed') { fail(`recovery-${recoveryReport.failureCode ?? 'failed'}`); return }
    if (readiness === 'ready') {
      outboxProcessor?.kick() // терминалните събития от преди рестарта и автоматичните анулирания на възстановяването
      // Бариерата е отворена: пълните автоматични маси, които са чакали готовност, започват. Грешка тук не бива да засяга възстановяването.
      try { orchestrator?.kickAutoStarts() } catch (cause) { report(cause) }
    }
  }

  // ── Състояние ──
  function readiness(): DominoMatchModuleState {
    if (state === 'disabled' || state === 'failed' || state === 'stopped') return state
    if (shutdown !== null && shutdown.getState() !== 'running') return shutdown.getState() === 'stopped' ? 'stopped' : 'stopping'
    const value = recovery?.getReadiness()
    if (value === undefined) return state
    if (value === 'ready') return 'ready'
    if (value === 'recovering') return 'recovering'
    if (value === 'initialization') return 'initialization'
    return 'failed'
  }

  /** Стартовата бариера: готов е и не се спира. Използва се от хранилището на масите (претенция за старт) и от оркестратора. */
  function isStartOpen(): boolean {
    try {
      return readiness() === 'ready' && runtime !== null && runtime.admission === 'open' && !runtime.stopped && safe(deps.startsAllowed ?? (() => true), false)
    } catch {
      return false
    }
  }

  // ── Старт и спиране ──
  /** Включва възстановяването в общия старт. Вика се СЛЕД като сървърът слуша: преди това нито един мач не е регистриран (игровото време не тече). Идемпотентно; не хвърля. */
  function start(): void {
    // След започнало спиране (SIGTERM преди `listen`) възстановяването не се пуска: спирането вече е затворило приема.
    if (state !== 'initialization' || recovery === null || stopPromise !== null) return
    try {
      recovery.start()
    } catch (cause) {
      fail('recovery-start-failed', cause)
      return
    }
    try { outboxProcessor?.start() } catch (cause) { report(cause) }
  }

  /**
   * Контролирано спиране (общото спиране на сървъра). Първата стъпка е СИНХРОННА: приемът се затваря и игровото време се замразява веднага. После маркерите `stoppedAt` се записват в ограничено време
   * (`maxStopMs`); никога не хвърля. Повторно извикване връща същия Promise. Модул без глас/изключен/повреден → `null`.
   */
  function stop(): Promise<DominoShutdownReport | null> {
    if (stopPromise !== null) return stopPromise
    try { orchestrator?.stop() } catch (cause) { report(cause) }
    try { outboxProcessor?.stop() } catch (cause) { report(cause) }
    if (shutdown === null || state === 'failed' || state === 'disabled') {
      closeIndependentReader(true)
      // Повреденият модул няма какво да записва: хранилището (ако е отворено) се затваря от общото спиране на сървъра; runtime се спира, за да не тече игрово време.
      try { runtime?.stop() } catch (cause) { report(cause) }
      stopPromise = Promise.resolve(null)
      return stopPromise
    }
    const controller = shutdown
    stopPromise = (async (): Promise<DominoShutdownReport | null> => {
      try {
        const result = await controller.stop()
        lastShutdownReport = result
        state = 'stopped'
        closeIndependentReader(true)
        log(`[domino-match] stop status=${result.status} marked=${result.marked} skipped=${result.skipped} active=${result.active} timedOut=${result.timedOut} elapsedMs=${Math.round(result.elapsedMs)}`)
        return result
      } catch (cause) {
        report(cause)
        state = 'stopped'
        closeIndependentReader(true)
        return null
      }
    })()
    return stopPromise
  }

  // ── Гласът след рестарт: четене на трайното състояние ──
  /**
   * Възстановените гласови маси на започнали мачове — от ТРАЙНОТО хранилище (синхронно, независимо от асинхронното възстановяване в runtime): общото `voiceChatService.boot()` се вика преди възстановяването да
   * приключи. Приключил/анулиран мач не е в списъка (не е „активен“) → общото `boot()` освобождава масата му (срив между записания краен резултат и освобождаването на гласа). Недостъпно хранилище → празен списък
   * (гласът се освобождава, мачовете продължават без глас — безопасното отклонение). Същевременно гласовият слой получава изгледите на мачовете (за решението за място, преди да е готов runtime).
   */
  function restoreVoiceFromStore(): DominoRestoredVoiceTable[] {
    const restored: DominoRestoredVoiceTable[] = []
    const source = store
    if (source === null || state === 'failed' || state === 'disabled') return restored
    try {
      const ids = source.listActiveMatchIds()
      if (ids.status !== 'ok') { report(new Error(`domino voice restore: the store is unavailable (${ids.reason})`)); return restored }
      for (const matchId of ids.value) {
        const table = source.getTableRecord(matchId)
        if (table.status !== 'ok' || table.value === null) continue
        const voiceTableId = readDominoVoiceTableId(table.value.settings)
        if (voiceTableId === null) continue
        const participants = source.listParticipants(matchId)
        if (participants.status !== 'ok') continue
        const ordered = [...participants.value].sort((a, b) => a.seat - b.seat)
        const statuses = Object.fromEntries(ordered.map((participant) => [participant.profileId, participant.status])) as DominoCommunicationMatch['state']['statuses']
        const view: DominoCommunicationMatch = { matchId, voiceTableId, state: { playerOrder: ordered.map((participant) => participant.profileId), statuses, phase: 'round-active' } }
        deps.communication.matchRestored(view)
        deps.communication.rebindRestoredMatch(matchId)
        restored.push({ phase: 'in_game', roomId: matchId, voiceTableId, activeProfileIds: ordered.filter((participant) => participant.status === 'active').map((participant) => participant.profileId) })
      }
    } catch (cause) {
      report(cause)
    }
    return restored
  }

  // ── Ангажименти и канал на мача (Етап 5Е) ──
  /**
   * Активният мач по профил — от ТРАЙНОТО хранилище (синхронно, индексирано; независимо от паметта, връзките и сесиите, и от това дали възстановяването е приключило). `unavailable` (недостъпно/повредено
   * хранилище) ≠ „няма“. Изключен модул и липсваща схема (production без миграция) → няма как да има мач.
   */
  function findActiveMatchOf(profileId: string): { status: 'ok'; matchId: string | null } | { status: 'unavailable' } {
    if (state === 'disabled') return { status: 'ok', matchId: null }
    if (store === null) return failure === 'open-schema-missing' ? { status: 'ok', matchId: null } : lookupIndependently(profileId)
    // Повреден/спрян модул: собствената връзка на Домино е затворена — не се опитва (без шум в дневника), пряко към независимия четец.
    if (state === 'failed' || state === 'stopped') return lookupIndependently(profileId)
    try {
      const found = store.findActiveMatchForProfile(profileId)
      return found.status === 'ok' ? { status: 'ok', matchId: found.value } : lookupIndependently(profileId)
    } catch (cause) {
      report(cause)
      return lookupIndependently(profileId)
    }
  }
  /** Вторият източник (Етап 5Ж: независим четец на споделената база. Без четец или при неуспех — `unavailable` (fail-closed: липсата на данни не е „няма мач“). */
  function lookupIndependently(profileId: string): { status: 'ok'; matchId: string | null } | { status: 'unavailable' } {
    if (deps.openIndependentReader === undefined || readerClosedForGood) return { status: 'unavailable' }
    try {
      independentReader ??= deps.openIndependentReader()
      const found = findDominoActiveMatchInSharedDatabase(independentReader, profileId)
      if (found.status !== 'ok') closeIndependentReader(false) // следващото извикване отваря нова връзка
      return found
    } catch (cause) {
      report(cause)
      closeIndependentReader(false)
      return { status: 'unavailable' }
    }
  }
  /** Четецът за доказателството на финансите: независимата връзка на споделената база (само четене); без четец → null (събитието остава недоставено). */
  function financeReader(): DominoDeletionDatabase | null {
    if (deps.openIndependentReader === undefined || readerClosedForGood) return null
    try {
      independentReader ??= deps.openIndependentReader()
      return independentReader
    } catch (cause) {
      report(cause)
      closeIndependentReader(false)
      return null
    }
  }
  const rejectedCommand = (reason: 'module-not-ready' | 'server-unavailable'): DominoRuntimeCommandResult => ({ status: 'rejected', reason })

  return {
    start,
    stop,
    readiness,
    isStartOpen,
    failStop,
    restoreVoiceFromStore,
    findActiveMatchOf,
    /** Игрова команда към runtime (идентичността е само `actorId` от сесията). Без runtime → `module-not-ready`; никога не хвърля. */
    submitCommand: (matchId: string, actorId: string, command: unknown): DominoRuntimeCommandResult => {
      if (runtime === null) return rejectedCommand('module-not-ready')
      try { return runtime.submitClientCommand(matchId, actorId, command) } catch (cause) { report(cause); return rejectedCommand('server-unavailable') }
    },
    /** Защитеният изглед на получателя (кеширан за ревизията); null — мачът не е в runtime. */
    getDelivery: (matchId: string, viewerId: string): DominoRuntimeDelivery | null => {
      if (runtime === null) return null
      try { return runtime.getDelivery(matchId, viewerId) } catch (cause) { report(cause); return null }
    },
    /** Публичният изглед на мача за НАБЛЮДАТЕЛ (един общ за всички; без ръце, купчина и скрити позиции) — кеширан от runtime за ревизията; null — мачът не е в runtime. Само четене. */
    getPublicDelivery: (matchId: string): DominoRuntimeDelivery | null => {
      if (runtime === null) return null
      try { return runtime.getDelivery(matchId, null) } catch (cause) { report(cause); return null }
    },
    /** Правото за наблюдение на мача (заключена маса + поканените), записано при старта в настройките на масата. `unavailable` — хранилището не може да отговори (fail-closed: никой не гледа). Само четене. */
    getWatchAccess: (matchId: string): { status: 'ok'; value: DominoWatchAccess } | { status: 'unavailable' } => {
      if (store === null || state === 'failed' || state === 'stopped' || state === 'disabled') return { status: 'unavailable' }
      try {
        const record = store.getTableRecord(matchId)
        return record.status === 'ok' && record.value !== null ? { status: 'ok', value: readDominoWatchAccess(record.value.settings) } : { status: 'unavailable' }
      } catch (cause) { report(cause); return { status: 'unavailable' } }
    },
    /** Участниците по места (за разпращането; копие на състоянието само при първа нужда за мача). */
    getMatchPlayers: (matchId: string): readonly string[] | null => {
      if (runtime === null) return null
      try { return runtime.getMatchStateCopy(matchId)?.playerOrder ?? null } catch (cause) { report(cause); return null }
    },
    findUnseenResults: (profileId: string): ReturnType<DominoMatchStore['findUnseenResults']> => {
      if (store === null) return { status: 'unavailable', reason: 'io-error', retryable: true }
      try { return store.findUnseenResults(profileId) } catch (cause) { report(cause); return { status: 'unavailable', reason: 'io-error', retryable: true } }
    },
    /** Реално изплатената награда на профила за мача (от финансовия леджър) или null; само четене, никога не хвърля. */
    findPrizeAmount: (matchId: string, profileId: string): ReturnType<DominoMatchStore['findPrizeAmount']> => {
      if (store === null) return { status: 'unavailable', reason: 'io-error', retryable: true }
      try { return store.findPrizeAmount(matchId, profileId) } catch (cause) { report(cause); return { status: 'unavailable', reason: 'io-error', retryable: true } }
    },
    markResultSeen: (matchId: string, profileId: string, seenAt: number): ReturnType<DominoMatchStore['markResultSeen']> => {
      const unavailable = { status: 'failed' as const, reason: 'io-error' as const, outcome: 'not-written' as const, retryable: true }
      if (store === null) return unavailable
      try { return store.markResultSeen(matchId, profileId, seenAt) } catch (cause) { report(cause); return unavailable }
    },
    /** Етап 9А: непотвърдените известия за анулиран мач на профила (трайни; сумата е от ledger-а). */
    findUnseenCancellations: (profileId: string): ReturnType<DominoMatchStore['findUnseenCancellations']> => {
      if (store === null) return { status: 'unavailable', reason: 'io-error', retryable: true }
      try { return store.findUnseenCancellations(profileId) } catch (cause) { report(cause); return { status: 'unavailable', reason: 'io-error', retryable: true } }
    },
    markCancellationSeen: (matchId: string, profileId: string, seenAt: number): ReturnType<DominoMatchStore['markCancellationSeen']> => {
      const unavailable = { status: 'failed' as const, reason: 'io-error' as const, outcome: 'not-written' as const, retryable: true }
      if (store === null) return unavailable
      try { return store.markCancellationSeen(matchId, profileId, seenAt) } catch (cause) { report(cause); return unavailable }
    },
    /** Входът на лобито: претенция за старт. Никога не хвърля. Без активен модул претенцията се връща (лобито уведомява участниците). */
    onStartClaimed: (claim: DominoStartClaim): void => {
      if (orchestrator === null) throw new Error('domino match module is not active')
      orchestrator.onStartClaimed(claim)
    },
    /** Етап 9Б: входът на масата от трайния запис на мача (за кампаниите при приключване); `unavailable` — хранилището не е достъпно (повторен опит); никога не хвърля. */
    readEntryFee: (matchId: string): { status: 'ok'; value: number | null } | { status: 'unavailable' } => {
      if (store === null || state === 'failed' || state === 'stopped' || state === 'disabled') return { status: 'unavailable' }
      try {
        const record = store.getTableRecord(matchId)
        return record.status === 'ok' ? { status: 'ok', value: record.value === null ? null : record.value.entryFee } : { status: 'unavailable' }
      } catch (cause) { report(cause); return { status: 'unavailable' } }
    },
    /** Етап 9А: админ изглед САМО ЗА ЧЕТЕНЕ на активните мачове (публични данни; никога не хвърля; недостъпно хранилище → `available: false`). */
    adminMatches: (): DominoAdminMatchesResult => listDominoAdminMatches(state === 'failed' || state === 'stopped' || state === 'disabled' ? null : store, runtime === null ? null : { getDelivery: (matchId, viewerId) => runtime!.getDelivery(matchId, viewerId) }),
    /**
     * „Играещи“ и „Приключили“ за лобито — САМО ЗА ЧЕТЕНЕ, от ТРАЙНОТО хранилище (истината; не от паметта на runtime): играещите и приключилите от `finishedSince` (ms) насам, най-много `limit` във всеки списък.
     * Недостъпно/повредено/изключено хранилище → `available: false` (празният списък не е доказателство, че няма мачове). Никога не хвърля. Анулираните мачове не са тук.
     */
    listLobbyGames: (finishedSince: number, limit: number): DominoLobbyGamesSource => {
      const unavailable: DominoLobbyGamesSource = { available: false, playing: [], finished: [] }
      if (store === null || state === 'failed' || state === 'stopped' || state === 'disabled') return unavailable
      try {
        const playing = store.listLobbyMatches({ status: 'in-progress' }, limit)
        const finished = store.listLobbyMatches({ status: 'finished', finishedSince }, limit)
        if (playing.status !== 'ok' || finished.status !== 'ok') return unavailable
        const record = (match: DominoLobbyMatchSummary): DominoLobbyGameRecord => ({
          matchId: match.matchId, capacity: match.capacity, entryFee: match.entryFee, startedAt: match.startedAt, finishedAt: match.finishedAt,
          winnerProfileId: match.winnerProfileId, voice: readDominoVoiceTableId(match.settings) !== null, players: match.players,
        })
        return { available: true, playing: playing.value.map(record), finished: finished.value.map(record) }
      } catch (cause) { report(cause); return unavailable }
    },
    /** Диагностика: състояние, причина за повреда, отчет на възстановяването и на спирането, броячи на оркестратора и runtime. */
    describe: () => ({
      state: readiness(),
      failure,
      recovery: safe(() => recovery?.getReport() ?? null, null),
      shutdown: lastShutdownReport,
      orchestrator: safe(() => orchestrator?.stats() ?? null, null),
      runtime: safe(() => runtime?.getStats() ?? null, null),
      outbox: safe(() => outboxProcessor?.stats() ?? null, null),
    }),
    /** Вътрешни части за тестове и диагностика (не за продукционен код). */
    parts: () => ({ store, runtime, recovery, shutdown, orchestrator, outbox: outboxProcessor }),
  }
}

export type DominoMatchModule = ReturnType<typeof createDominoMatchModule>

// Домино — оркестратор на старта на мача (Етап 5Д): връзката между претенцията за старт на чакалнята (5Б), игровия runtime (3Ж/4В) и трайното хранилище (4Б).
//
// Какво прави (всяко правило е заданието на собственика от 25.12.2026 за 5Д):
//   • СТАРТ ТОЧНО ВЕДНЪЖ: един старт е една претенция (`DominoStartClaim`) с един `matchId`; оркестраторът я обработва веднъж (`claims`/`byMatch` + авторитетното състояние на масата — претенция, която вече не е
//     жива в хранилището на масите, не се изпълнява). Втори мач за същата маса не се създава при повторено известие, едновременен старт от две страни или повторен опит.
//   • ПОВТОРНА ПРОВЕРКА ПРЕДИ СТАРТА: достъп до Домино, участие в друга игра, допустимост на входа/баланса (същият порт като при сядане) — участник, който вече не отговаря, се освобождава БЕЗ наказание
//     (като Свара: `commitment_conflict` / `ineligible_at_start`); „недостъпно“ (порт, който не може да отговори) НЕ освобождава никого — стартът се прекратява и се повтаря.
//   • ЧАКАЩАТА МАСА НЕ СЕ ПРЕМАХВА ПРЕДИ ТРАЙНО ПОТВЪРЖДЕНО СЪЗДАВАНЕ: `runtime.startMatch` записва мача (snapshot, участници, маса, ефекти) в една транзакция; едва при `started` (доказан COMMIT) се вика
//     `finalizeStart` (единственото, което затваря масата с причина 'started' и предава гласа на мача). При отказ преди записа претенцията пада (`abortStart`) и масата чака отново.
//   • НЕЯСЕН COMMIT: резултатът `unconfirmed` на runtime → `holdStart` (същият `matchId`, масата и участниците остават заети, срокът не тече); решава се САМО от доказан резултат: `match-started` (записан → `finalizeStart`)
//     или `match-start-failed` (доказано незаписан → `releaseStartHold`). Не се създава втори мач и претенцията не се освобождава, докато резултатът от записа е неизвестен; уведомление, което се е загубило,
//     се компенсира от бавен опрес на задържаните претенции (`getMatchInfo`: активен мач → записан; липсващ → доказано незаписан след проверка в хранилището).
//   • ГЛАС: идентификаторът на гласовата маса се записва в настройките на масата на мача (без миграция) и минава към мача през потока известия на чакалнята (без второ резервиране); СЛЕД ДОКАЗАНО ТРАЙНО
//     приключване на мача (`match-finished`) гласът се освобождава автоматично ТОЧНО веднъж; между рундовете остава; неуспешното освобождаване се повтаря до успех.
//   • ГРЕШКА В ДОМИНО НЕ БЛОКИРА ДРУГИТЕ ИГРИ: всяко извикване на оркестратора е защитено — изключение се докладва (`onError`), никога не се разпространява и не оставя претенция без решение.
//
// Не прави: финанси (ефектите на удръжката са порт `startEffects` — Етап 6; в production няма такъв, а преградата за платени мачове е затворена), клиентски екрани, връщане в игра (5Е), outbox-потребител.
// Без таймери на реалното време: таймерите са през подадения scheduler (тестовете ползват фалшив).

import type { DominoMatchState } from '../engine/index.js'
import type { DominoRuntime, DominoRuntimeNotification, DominoRuntimeStartRejection } from '../runtime/index.js'
import type { DominoMatchStore, DominoStoreEffect } from '../store/index.js'
import type { DominoParticipationCheck } from '../tables/dominoParticipation.js'
import type { DominoReleaseCause, DominoStartClaim, DominoWaitingRoom, DominoWaitingRoomsStore } from '../tables/dominoWaitingRoomsStore.js'
import type { DominoCommunicationMatch, DominoTableCommunication } from './dominoTableCommunication.js'
import { dominoVoiceTableSettings, readDominoVoiceTableId } from './dominoVoiceSettings.js'
import { dominoWatchAccessSettings } from './dominoWatchAccess.js'

export type DominoOrchestratorRuntime = Pick<DominoRuntime, 'startMatch' | 'getMatchInfo' | 'getMatchStateCopy' | 'acknowledgeMatchResult'>
export type DominoOrchestratorStore = Pick<DominoMatchStore, 'getTableRecord' | 'loadMatch'>
export type DominoOrchestratorRooms = Pick<DominoWaitingRoomsStore, 'getRoomById' | 'holdStart' | 'abortStart' | 'releaseStartHold' | 'finalizeStart' | 'releaseProfile' | 'retryAutoStart' | 'listRooms'>
export type DominoOrchestratorCommunication = Pick<DominoTableCommunication, 'matchChanged' | 'matchFinished' | 'matchRestored' | 'retryPendingReleases' | 'matchVoiceTableIdOf'>

export interface DominoOrchestratorScheduler {
  setTimer(callback: () => void, delayMs: number): unknown
  clearTimer(handle: unknown): void
}

export type DominoMatchOrchestratorDeps = {
  runtime: DominoOrchestratorRuntime
  store: DominoOrchestratorStore
  rooms: DominoOrchestratorRooms
  communication: DominoOrchestratorCommunication
  /** Допустимостта на участника при старта: същият порт като при сядане (преграда → участие в друга игра → вход/ниво/баланс). Само четене. */
  checkParticipation: DominoParticipationCheck
  /** Достъпът на профила до Домино (флаг + роля) — за повторната проверка при старта. */
  canProfileAccess: (profileId: string) => boolean
  /** Стартовата бариера на модула: готовност след възстановяването, не се спира, не е повреден. Затворена → претенцията се връща и се повтаря. */
  isStartOpen: () => boolean
  scheduler: DominoOrchestratorScheduler
  /** Ефектите на старта в САМАТА транзакция на създаването (Етап 6: удръжка на входовете). Липсва → без ефекти. Изключение → старт „недостъпен“ (повторение). */
  startEffects?: (claim: DominoStartClaim) => readonly DominoStoreEffect[] | undefined
  /**
   * Етап 9А: целта в точки по настройката на администратора („Домино — цел в точки“, раздел 4), прочетена САМО при реалния старт на мач и фиксирана в състоянието му (започналите мачове запазват
   * параметрите си). Липсва, връща undefined или хвърля → целта по подразбиране на двигателя (50 / 100).
   */
  targetScoreFor?: (capacity: 2 | 4) => number | undefined
  /** Асинхронен неуспех на старта: седналите в масата се уведомяват, че масата продължава да чака. */
  notifyStartFailure: (roomId: string) => void
  onError: (cause: unknown) => void
  /** Графикът на повторенията (ms): автоматичният старт и повторното освобождаване на гласа. По подразбиране 1 → 2 → 5 → 10 → 30 s (таван). */
  retryDelaysMs?: readonly number[]
  /** Интервал на опреса на задържаните претенции (ms; по подразбиране 2000). */
  heldPollMs?: number
  /** Мачът е доказано записан и масата е затворена (участниците получават мача): първото състояние към тях (Етап 5Е). Грешка се докладва и не пречи. */
  onMatchStarted?: (matchId: string) => void
}

export const DOMINO_START_RETRY_DELAYS_MS: readonly number[] = Object.freeze([1000, 2000, 5000, 10_000, 30_000])
export const DOMINO_HELD_POLL_MS = 2000
/** Повторение след `overloaded` (бюджетът на цикъла се подновява със следващия цикъл). */
export const OVERLOADED_RETRY_MS = 25

type ClaimPhase = 'checking' | 'calling' | 'held' | 'done'
type ClaimState = { claim: DominoStartClaim; phase: ClaimPhase; suspect: boolean }
type Precheck = { kind: 'ok' } | { kind: 'release'; cause: DominoReleaseCause } | { kind: 'unavailable' } | { kind: 'gate' }

/** Минималният изглед на мача за гласа (структурно подмножество на състоянието на двигателя). */
export function toDominoCommunicationMatch(state: Pick<DominoMatchState, 'matchId' | 'playerOrder' | 'statuses' | 'phase'>, voiceTableId: string | null): DominoCommunicationMatch {
  return { matchId: state.matchId, voiceTableId, state: { playerOrder: state.playerOrder, statuses: state.statuses, phase: state.phase } }
}

const TRANSIENT_REJECTIONS: ReadonlySet<DominoRuntimeStartRejection> = new Set(['server-unavailable', 'overloaded', 'runtime-busy', 'module-not-ready', 'capacity-exceeded', 'retention-exceeded'])

export function createDominoMatchOrchestrator(deps: DominoMatchOrchestratorDeps) {
  const delays = deps.retryDelaysMs ?? DOMINO_START_RETRY_DELAYS_MS
  const heldPollMs = deps.heldPollMs ?? DOMINO_HELD_POLL_MS
  const claims = new Map<string, ClaimState>()
  const byMatch = new Map<string, ClaimState>()
  const autoRetryTimers = new Map<string, unknown>()
  const autoRetryAttempts = new Map<string, number>()
  let heldPollTimer: unknown = null
  let voiceRetryTimer: unknown = null
  let voiceRetryAttempts = 0
  let stopped = false
  const counters = {
    claims: 0, started: 0, aborted: 0, held: 0, heldStarted: 0, heldNotWritten: 0, released: 0, duplicateClaims: 0, unexpectedErrors: 0,
    finished: 0, acknowledged: 0, recovered: 0, voiceReleaseFailures: 0, autoRetries: 0,
  }

  function report(cause: unknown): void {
    counters.unexpectedErrors += 1
    try { deps.onError(cause) } catch { /* грешката на самия отчет не се разпространява */ }
  }
  function delayAt(attempt: number): number {
    return delays[Math.min(attempt, delays.length - 1)] ?? 1000
  }
  function setTimer(callback: () => void, delayMs: number): unknown {
    try {
      return deps.scheduler.setTimer(() => {
        try { callback() } catch (cause) { report(cause) }
      }, delayMs)
    } catch (cause) {
      report(cause)
      return null
    }
  }
  function clearTimer(handle: unknown): void {
    if (handle === null) return
    try { deps.scheduler.clearTimer(handle) } catch (cause) { report(cause) }
  }

  // ── Живот на претенцията ──
  function forget(state: ClaimState): void {
    state.phase = 'done'
    claims.delete(state.claim.claimId)
    byMatch.delete(state.claim.matchId)
    if (![...claims.values()].some((candidate) => candidate.phase === 'held')) { clearTimer(heldPollTimer); heldPollTimer = null }
  }

  /** Претенцията е още жива в авторитетното състояние на масата (иначе вече е решена или отменена — нищо не се изпълнява). */
  function isClaimLive(claim: DominoStartClaim): boolean {
    const room = deps.rooms.getRoomById(claim.roomId)
    return room !== null && room.startMatchId === claim.matchId && room.startState === 'starting'
  }

  /** Стартът не е започнал (доказано незаписан): претенцията пада, масата чака отново; по избор — освобождаване на участници без наказание, уведомление и автоматично повторение. */
  function abortClaim(state: ClaimState, options: { notify: boolean; retry: boolean; retryDelayMs?: number; release?: ReadonlyArray<{ profileId: string; cause: DominoReleaseCause }> }): void {
    const { claim } = state
    forget(state)
    counters.aborted += 1
    const aborted = deps.rooms.abortStart(claim.roomId, claim.claimId)
    if (!aborted.ok) return // претенцията вече не е жива (масата е затворена/решена) — няма какво да се връща
    for (const item of options.release ?? []) {
      counters.released += 1
      deps.rooms.releaseProfile(item.profileId, item.cause)
    }
    if (options.notify) { try { deps.notifyStartFailure(claim.roomId) } catch (cause) { report(cause) } }
    if (options.retry) scheduleAutoRetry(claim.roomId, options.retryDelayMs)
  }

  /** Мачът е ДОКАЗАНО записан и регистриран в runtime → масата се затваря (гласът минава към мача в същата стъпка) и участниците получават мача. */
  function resolveStarted(state: ClaimState, via: 'sync' | 'held'): void {
    if (state.phase === 'done') return
    const { claim } = state
    forget(state)
    counters.started += 1
    if (via === 'held') counters.heldStarted += 1
    autoRetryAttempts.delete(claim.roomId)
    clearTimer(autoRetryTimers.get(claim.roomId) ?? null)
    autoRetryTimers.delete(claim.roomId)
    const finalized = deps.rooms.finalizeStart(claim.roomId, claim.claimId)
    if (!finalized.ok) report(new Error(`domino start: the match ${claim.matchId} is durable but its claim could not be finalized (${finalized.code})`))
    refreshCommunication(claim.matchId)
    try { deps.onMatchStarted?.(claim.matchId) } catch (cause) { report(cause) }
  }

  /** Задържан старт, доказано незаписан: масата се връща към чакане (същият matchId не се ползва повече). */
  function resolveNotWritten(state: ClaimState): void {
    if (state.phase === 'done') return
    const { claim } = state
    forget(state)
    counters.heldNotWritten += 1
    const released = deps.rooms.releaseStartHold(claim.roomId, claim.claimId)
    if (!released.ok) return
    try { deps.notifyStartFailure(claim.roomId) } catch (cause) { report(cause) }
    scheduleAutoRetry(claim.roomId)
  }

  function holdClaim(state: ClaimState, suspect: boolean): void {
    if (state.phase === 'done') return
    state.phase = 'held'
    state.suspect = state.suspect || suspect
    counters.held += 1
    const held = deps.rooms.holdStart(state.claim.roomId, state.claim.claimId)
    if (!held.ok && held.code !== 'domino_room_claim_mismatch') report(new Error(`domino start: holdStart failed (${held.code})`))
    scheduleHeldPoll()
  }

  /** Неочаквано изключение по средата на старта: никога не се отгатва — гледа се какво знае runtime; неизвестното остава задържано (претенцията не се освобождава). */
  function resolveUnknownStart(state: ClaimState): void {
    if (state.phase === 'done') return
    let lifecycle: string | null = null
    try { lifecycle = deps.runtime.getMatchInfo(state.claim.matchId)?.lifecycle ?? null } catch (cause) { report(cause) }
    if (lifecycle === 'active' || lifecycle === 'finished') { resolveStarted(state, 'held'); return }
    if (lifecycle === null && state.phase === 'checking') { abortClaim(state, { notify: true, retry: true }); return }
    holdClaim(state, true)
  }

  // ── Старт ──
  function precheck(profileId: string, entryFee: number): Precheck {
    try {
      if (!deps.canProfileAccess(profileId)) return { kind: 'release', cause: 'ineligible_at_start' }
      const verdict = deps.checkParticipation({ profileId, entryFee })
      if (verdict.ok) return { kind: 'ok' }
      if (verdict.code === 'domino_paid_matches_unavailable') return { kind: 'gate' }
      if (verdict.code === 'cross_game_commitment_blocked') return { kind: 'release', cause: 'commitment_conflict' }
      if (verdict.code === 'cross_game_check_unavailable' || verdict.code === 'domino_room_unavailable') return { kind: 'unavailable' }
      return { kind: 'release', cause: 'ineligible_at_start' }
    } catch (cause) {
      report(cause)
      return { kind: 'unavailable' }
    }
  }

  function runClaim(state: ClaimState): void {
    const { claim } = state
    if (stopped || !deps.isStartOpen()) { abortClaim(state, { notify: true, retry: !stopped }); return }

    // 1) Повторна проверка на всеки участник — преди всяка промяна.
    const release: Array<{ profileId: string; cause: DominoReleaseCause }> = []
    let unavailable = false
    let gateClosed = false
    for (const profileId of claim.profileIds) {
      const verdict = precheck(profileId, claim.entryFee)
      if (verdict.kind === 'release') release.push({ profileId, cause: verdict.cause })
      else if (verdict.kind === 'unavailable') unavailable = true
      else if (verdict.kind === 'gate') gateClosed = true
    }
    if (gateClosed) { abortClaim(state, { notify: true, retry: false }); return } // преградата за платени мачове (до Етап 6): не се повтаря
    if (unavailable) { abortClaim(state, { notify: true, retry: true }); return } // не се освобождава никого по непълна информация
    if (release.length > 0) { abortClaim(state, { notify: true, retry: false, release }); return }

    // 2) Ефектите на старта (порт на Етап 6) — преди записа.
    let effects: readonly DominoStoreEffect[] | undefined
    try {
      effects = deps.startEffects?.(claim)
    } catch (cause) {
      report(cause)
      abortClaim(state, { notify: true, retry: true })
      return
    }

    // 3) Старт: един запис, един COMMIT.
    let targetScore: number | undefined
    try {
      const configured = deps.targetScoreFor?.(claim.capacity)
      if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured >= 1) targetScore = configured
    } catch (cause) {
      report(cause) // нечетима настройка → целта по подразбиране; мачът не се спира заради нея
    }
    state.phase = 'calling'
    const result = deps.runtime.startMatch({
      matchId: claim.matchId,
      playerIds: [...claim.profileIds],
      turnSeconds: claim.turnSeconds,
      ...(targetScore === undefined ? {} : { targetScore }),
      // Гласовата маса и правото за наблюдение (заключена маса + поканените) — в `settings` на масата на мача, без миграция.
      table: { tableId: claim.roomId, creatorProfileId: claim.creatorProfileId, entryFee: claim.entryFee, settings: { ...dominoVoiceTableSettings(claim.voiceTableId), ...dominoWatchAccessSettings(claim.locked, claim.authorizedProfileIds, claim.profileIds) } },
      ...(effects === undefined ? {} : { effects: [...effects] }),
    })
    switch (result.status) {
      case 'started':
        resolveStarted(state, 'sync')
        return
      case 'unconfirmed':
        holdClaim(state, false)
        return
      case 'rejected':
        handleRejected(state, result.reason, result.profileIds)
        return
    }
  }

  function handleRejected(state: ClaimState, reason: DominoRuntimeStartRejection, profileIds: readonly string[] | undefined): void {
    switch (reason) {
      case 'participant-busy': {
        // D1: активният мач има приоритет пред чакалнята → седналите с друго активно участие се освобождават без наказание.
        const release = (profileIds ?? []).filter((profileId) => state.claim.profileIds.includes(profileId)).map((profileId) => ({ profileId, cause: 'commitment_conflict' as const }))
        abortClaim(state, { notify: true, retry: false, release })
        return
      }
      case 'duplicate-match': {
        // Същият matchId вече е известен на runtime — не се създава втори мач: решава се по състоянието му.
        let lifecycle: string | null = null
        try { lifecycle = deps.runtime.getMatchInfo(state.claim.matchId)?.lifecycle ?? null } catch (cause) { report(cause) }
        if (lifecycle === 'active' || lifecycle === 'finished') resolveStarted(state, 'held')
        else holdClaim(state, true)
        return
      }
      case 'runtime-stopped':
        abortClaim(state, { notify: true, retry: false })
        return
      case 'start-refused': {
        // Етап 6: ефектът на удръжката отказа (недостатъчен баланс в самия момент на удръжката, изключено/невалидно ниво в каталога): нищо не е записано, никой не е удържан
        // (цялата транзакция е върната). Новата проверка на всеки участник освобождава този, който вече не е допустим (баланс/ниво); масата остава да чака.
        const release: Array<{ profileId: string; cause: DominoReleaseCause }> = []
        for (const profileId of state.claim.profileIds) {
          const verdict = precheck(profileId, state.claim.entryFee)
          if (verdict.kind === 'release') release.push({ profileId, cause: verdict.cause })
        }
        abortClaim(state, { notify: true, retry: false, release })
        return
      }
      default:
        // Всички останали откази са ДОКАЗАНО незаписани (неясният COMMIT е `unconfirmed`). Преходните се повтарят; детерминираните (отказан ефект, невалидна заявка, заета маса) — не.
        // `start-refused` (отказан ефект на старта, напр. недостатъчен баланс в бъдещия порт) е очакван бизнес изход, не грешка; всичко останало непреходно е неочаквано и се докладва.
        if (!TRANSIENT_REJECTIONS.has(reason)) report(new Error(`domino start: rejected (${reason})`))
        // Бюджетът на трайните записи на цикъла е изчерпан (много старта в един цикъл): нищо не е записано, а бюджетът се подновява със следващия цикъл — повторение веднага, не след секунда.
        abortClaim(state, { notify: reason !== 'overloaded', retry: TRANSIENT_REJECTIONS.has(reason), ...(reason === 'overloaded' ? { retryDelayMs: OVERLOADED_RETRY_MS } : {}) })
    }
  }

  /**
   * Входът от лобито (`onStartClaimed`): никога не хвърля и не оставя претенцията без решение. Повторено известие за същата претенция (или за вече решена) се игнорира — „точно веднъж“.
   */
  function onStartClaimed(claim: DominoStartClaim, _room?: DominoWaitingRoom): void {
    if (claims.has(claim.claimId) || byMatch.has(claim.matchId) || !isClaimLive(claim)) { counters.duplicateClaims += 1; return }
    const state: ClaimState = { claim, phase: 'checking', suspect: false }
    claims.set(claim.claimId, state)
    byMatch.set(claim.matchId, state)
    counters.claims += 1
    try {
      runClaim(state)
    } catch (cause) {
      report(cause)
      try { resolveUnknownStart(state) } catch (second) { report(second) }
    }
  }

  // ── Автоматичен старт: повторения и събуждане при готовност ──
  function scheduleAutoRetry(roomId: string, delayOverrideMs?: number): void {
    if (stopped || autoRetryTimers.has(roomId)) return
    const room = deps.rooms.getRoomById(roomId)
    if (room === null || room.startMode !== 'auto') return
    const attempt = autoRetryAttempts.get(roomId) ?? 0
    if (delayOverrideMs === undefined) autoRetryAttempts.set(roomId, attempt + 1)
    const handle = setTimer(() => {
      autoRetryTimers.delete(roomId)
      retryAutoStartNow(roomId)
    }, delayOverrideMs ?? delayAt(attempt))
    if (handle !== null) autoRetryTimers.set(roomId, handle)
  }

  function retryAutoStartNow(roomId: string): void {
    if (stopped) return
    counters.autoRetries += 1
    const result = deps.rooms.retryAutoStart(roomId)
    if (result.ok) { onStartClaimed(result.start, result.room); return }
    // Бариерата още не е отворена → още един опит по-късно; всичко друго (няма маса/изтекла/пълна не е/вече има претенция/преграда) → край на повторенията за масата.
    if (result.code === 'domino_room_unavailable') { scheduleAutoRetry(roomId); return }
    autoRetryAttempts.delete(roomId)
  }

  /** Стартовата бариера се отвори (възстановяването приключи): пълните автоматични маси, чакащи старт, се стартират. */
  function kickAutoStarts(): number {
    if (stopped) return 0
    let kicked = 0
    for (const room of deps.rooms.listRooms()) {
      if (room.startMode !== 'auto' || room.startState !== 'idle' || room.members.length !== room.capacity) continue
      clearTimer(autoRetryTimers.get(room.id) ?? null)
      autoRetryTimers.delete(room.id)
      kicked += 1
      retryAutoStartNow(room.id)
    }
    return kicked
  }

  // ── Опрес на задържаните претенции (резерва при загубено известие) ──
  function scheduleHeldPoll(): void {
    if (stopped || heldPollTimer !== null) return
    heldPollTimer = setTimer(() => {
      heldPollTimer = null
      pollHeld()
    }, heldPollMs)
  }

  function pollHeld(): void {
    for (const state of [...claims.values()]) {
      if (state.phase !== 'held') continue
      let lifecycle: string | null = null
      try { lifecycle = deps.runtime.getMatchInfo(state.claim.matchId)?.lifecycle ?? null } catch (cause) { report(cause); continue }
      if (lifecycle === 'active' || lifecycle === 'finished') { resolveStarted(state, 'held'); continue }
      if (lifecycle !== null) continue // още 'starting' (runtime го проверява сам) или повреден — остава задържан
      // Runtime не знае мача: или записът е доказано неуспешен (известието е изгубено), или мачът е записан, но не е в runtime (дефект). Само „не е намерен в хранилището“ е доказателство за незаписан.
      let stored: string | null = null
      try { stored = deps.store.loadMatch(state.claim.matchId).status } catch (cause) { report(cause); continue }
      if (stored === 'not-found') resolveNotWritten(state)
      else report(new Error(`domino start: the held match ${state.claim.matchId} is unknown to the runtime and the store answered '${stored}' — keeping the claim`))
    }
    if ([...claims.values()].some((candidate) => candidate.phase === 'held')) scheduleHeldPoll()
  }

  // ── Известията на runtime ──
  /** Минималният изглед на мач с глас → гласовият слой (напуснал/отпаднал губи гласа; междинните състояния не освобождават нищо). Мачове без глас не се копират. */
  function refreshCommunication(matchId: string): void {
    const voiceTableId = deps.communication.matchVoiceTableIdOf(matchId)
    if (voiceTableId === null) return
    const state = deps.runtime.getMatchStateCopy(matchId)
    if (state === null) return
    deps.communication.matchChanged(toDominoCommunicationMatch(state, voiceTableId))
  }

  function scheduleVoiceRetry(): void {
    if (stopped || voiceRetryTimer !== null) return
    const attempt = voiceRetryAttempts
    voiceRetryAttempts += 1
    voiceRetryTimer = setTimer(() => {
      voiceRetryTimer = null
      const remaining = deps.communication.retryPendingReleases()
      if (remaining > 0) scheduleVoiceRetry()
      else voiceRetryAttempts = 0
    }, delayAt(attempt))
  }

  function handleFinished(note: Extract<DominoRuntimeNotification, { kind: 'match-finished' }>): void {
    counters.finished += 1
    // Краят е ДОКАЗАНО трайно записан (`match-finished` идва само след доказан COMMIT на крайния преход): гласовата маса се освобождава автоматично, точно веднъж.
    if (deps.communication.matchFinished(note.matchId) === 'failed') { counters.voiceReleaseFailures += 1; scheduleVoiceRetry() }
    // Резултатът е трайно в хранилището (резултат, участия, outbox): потвърждението към runtime не чака друго и не се прави вътре в уведомяването (повторното влизане в runtime е отказано).
    setTimer(() => {
      const acknowledged = deps.runtime.acknowledgeMatchResult(note.matchId, note.instance, note.revision)
      if (acknowledged.status === 'confirmed' || acknowledged.status === 'already-confirmed') counters.acknowledged += 1
    }, 0)
  }

  function handleRecovered(matchId: string): void {
    counters.recovered += 1
    const table = deps.store.getTableRecord(matchId)
    if (table.status !== 'ok' || table.value === null) return
    const voiceTableId = readDominoVoiceTableId(table.value.settings)
    if (voiceTableId === null) return
    const state = deps.runtime.getMatchStateCopy(matchId)
    if (state !== null) deps.communication.matchRestored(toDominoCommunicationMatch(state, voiceTableId))
  }

  /** Получателят на уведомленията на runtime (`onNotification`): никога не хвърля. */
  function onNotification(note: DominoRuntimeNotification): void {
    try {
      switch (note.kind) {
        case 'match-started': {
          const state = byMatch.get(note.matchId)
          if (state?.phase === 'held') resolveStarted(state, 'held')
          return
        }
        case 'match-start-failed': {
          const state = byMatch.get(note.matchId)
          if (state?.phase === 'held') resolveNotWritten(state)
          return
        }
        case 'match-updated':
          refreshCommunication(note.matchId)
          return
        case 'match-finished':
          handleFinished(note)
          return
        case 'match-recovered':
          handleRecovered(note.matchId)
          return
        default:
          return
      }
    } catch (cause) {
      report(cause)
    }
  }

  function stop(): void {
    stopped = true
    for (const handle of autoRetryTimers.values()) clearTimer(handle)
    autoRetryTimers.clear()
    autoRetryAttempts.clear()
    clearTimer(heldPollTimer)
    heldPollTimer = null
    clearTimer(voiceRetryTimer)
    voiceRetryTimer = null
  }

  return {
    onStartClaimed,
    onNotification,
    kickAutoStarts,
    stop,
    /** Живи претенции (в проверка, в старт, задържани) — за диагностика и тестове за течове. */
    stats: () => ({
      ...counters,
      liveClaims: claims.size,
      heldClaims: [...claims.values()].filter((state) => state.phase === 'held').length,
      autoRetryTimers: autoRetryTimers.size,
      heldPollArmed: heldPollTimer !== null,
      voiceRetryArmed: voiceRetryTimer !== null,
    }),
  }
}

export type DominoMatchOrchestrator = ReturnType<typeof createDominoMatchOrchestrator>

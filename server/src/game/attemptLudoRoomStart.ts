import { randomUUID } from 'node:crypto'
import type { LudoRoom, LudoRoomStartHold, LudoRoomsStore } from './ludoRoomsStore.js'
import type { LudoEconomyStore } from '../db/ludoEconomyStore.js'
import { classifySqliteError } from '../diagnostics/sqliteErrorDiagnostics.js'
import { ludoRoomAccessForRoom, ludoTurnSecondsForRoom, type LudoInitialMatchData, type LudoMatchSnapshot } from './ludoMatchRuntime.js'

// Canonical единствена точка, през която ВСЕКИ реален Ludo start path минава
// (manual "Старт" бутон, auto-full при join) — виж task spec §"AUTO-START
// RACE / MANUAL START RACE": "Не оставяй manual start със собствен economy
// path, auto-full start с друг." И двата call site-а в index.ts (create_ludo_room
// join handler-а при readyToStart, start_ludo_room handler-а) викат точно
// тази функция.
//
// Последователност (§"КРИТИЧЕН RE-CHECK ТОЧНО ПРИ START" + §"ATOMIC DEBIT"):
//   1. Re-fetch стаята по id (НЕ разчита на caller-а подаден room обект —
//      defensive срещу race между validation-а в joinRoom/startRoom и това
//      извикване).
//   2. Ако стаята вече не съществува/не е пълна -> no-op (duplicate-trigger
//      guard — виж по-долу).
//   3. Re-check balance за ВСЕКИ участник (matchEconomyStore.hasEnoughBalance,
//      НЕ разчита на eligibility проверката при create/join).
//   4. Ако някой е insufficient -> eject ВСИЧКИ insufficient (leaveRoom,
//      преизползва host-transfer/empty-room семантиката), уведоми ги,
//      НЕ стартирай match, стаята остава waiting. НИКОЙ не е debit-нат.
//   5. Ако всички са sufficient -> генерирай matchId, atomic debit
//      (collectLudoMatchStakes) за ВСИЧКИ. Ако debit-ът се провали (рядък
//      TOCTOU race след стъпка 3) -> третирай се като insufficient, eject,
//      без match.
//   6. Само СЛЕД успешен atomic debit -> finalizeRoomStart (detach от waiting
//      map-а) -> ludoMatchRuntime.createMatch(room, matchId).
//
// Duplicate-trigger safety: Node.js single-threaded event loop + напълно
// синхронна функция (нито един await вътре) означава, че два "почти
// едновременни" trigger-а (double-click Start, auto-full/manual overlap) се
// сериализират от рънтайма — вторият вика getRoomById() СЛЕД като първият
// вече е приключил (detach-нал ИЛИ eject-нал), и намира стаята или липсваща,
// или вече непълна -> no-op. Виж идентичния argument в cross-game commitment
// guard audit-а (същия проект, същата гаранция).

export type AttemptLudoRoomStartResult =
  | { outcome: 'not_found' }
  /** Етап 3Б: срокът за изчакване е изтекъл — стаята е премахната, без удържане. */
  | { outcome: 'expired' }
  | { outcome: 'ejected'; ejectedProfileIds: string[]; room: LudoRoom | null }
  | { outcome: 'started'; matchId: string; room: LudoRoom }
  /** Етап 9Д.3Б: потвърдено незаписан старт (SQLite) — нищо не е удържано, стаята и участниците остават. */
  | { outcome: 'start_failed'; room: LudoRoom }
  /** Етап 9Д.3Б: неясен резултат — стаята е задържана със същия matchId до проверка в базата. */
  | { outcome: 'start_pending'; matchId: string; room: LudoRoom }

export type AttemptLudoRoomStartDeps = {
  ludoRoomsStore: LudoRoomsStore
  ludoEconomyStore: LudoEconomyStore
  // Тясна dependency (само функцията, не целия ludoMatchRuntime обект) — виж
  // task spec §3 "КРИТИЧЕН START TRANSACTION". Чисто изчисление (виж
  // LudoInitialMatchData doc коментара в ludoMatchRuntime.ts), извиквано
  // ТОЧНО ВЕДНЪЖ тук, ПРЕДИ atomic debit транзакцията — резултатът е това,
  // което се persist-ва атомарно с debit-а И се подава обратно на
  // createMatch() (през finalizeRoomStart/onRoomReady), за да не се
  // преизчислява случаен цвят два пъти.
  buildInitialMatch: (room: LudoRoom, matchId: string) => LudoInitialMatchData
  hasEnoughBalance: (profileId: string, amount: number) => boolean
  onPlayerEjectedForInsufficientBalance: (connectionId: string, ludoRoomId: string) => void
  onRoomUpdated: (room: LudoRoom) => void
  /** Етап 9Д.3Б: потвърдено незаписан старт — уведомяване на участниците (без изваждане). */
  onStartFailed?: (room: LudoRoom, info: { autoRetry: boolean }) => void
  /** Етап 9Д.3Б: стартът е задържан (неясен COMMIT) — уведомяване на участниците. */
  onStartPending?: (room: LudoRoom, matchId: string) => void
  /** Етап 9Д.3Б: отложена проверка на задържан старт (само четене). */
  schedule?: (callback: () => void, delayMs: number) => void
  log?: (line: string) => void
}

// Етап 9Д.3Б: интервал между проверките на задържан старт (само четене на
// базата, не финансова операция) — нараства до таван.
const START_HOLD_RECHECK_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000] as const
// Етап 9Д.3В: ограничен повторен опит за стая с АВТОМАТИЧЕН старт след
// потвърдено незаписан старт (нищо не е удържано) — най-много 4 опита, един
// таймер на стая, само докато условията за автоматичен старт са изпълнени.
const AUTO_START_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 15_000] as const

export function createAttemptLudoRoomStart(
  deps: AttemptLudoRoomStartDeps,
): (roomId: string) => AttemptLudoRoomStartResult {
  const schedule = deps.schedule ?? ((callback: () => void, delayMs: number) => { setTimeout(callback, delayMs).unref?.() })
  const log = deps.log ?? ((line: string) => console.error(line))
  const recheckAttempts = new Map<string, number>()
  const autoStartRetries = new Map<string, { attempts: number; scheduled: boolean }>()

  function autoStartConditionsHold(roomId: string): boolean {
    const room = deps.ludoRoomsStore.getRoomById(roomId)
    return room !== null && !room.manualStart && room.players.length === room.playerCount && !deps.ludoRoomsStore.isRoomStartHeld(roomId)
  }

  function scheduleAutoStartRetry(roomId: string): boolean {
    const state = autoStartRetries.get(roomId) ?? { attempts: 0, scheduled: false }
    if (state.scheduled) return true // без паралелни опити
    if (state.attempts >= AUTO_START_RETRY_DELAYS_MS.length) {
      autoStartRetries.delete(roomId)
      return false
    }
    const delay = AUTO_START_RETRY_DELAYS_MS[state.attempts]!
    state.attempts += 1
    state.scheduled = true
    autoStartRetries.set(roomId, state)
    schedule(() => {
      state.scheduled = false
      if (!autoStartConditionsHold(roomId)) {
        autoStartRetries.delete(roomId)
        return
      }
      attemptLudoRoomStart(roomId)
    }, delay)
    return true
  }

  /** Етап 9Д.3В: потвърдено незаписан старт — без изваждане; автоматичен старт → ограничен повторен опит. */
  function startFailed(room: LudoRoom): AttemptLudoRoomStartResult {
    const autoRetry = !room.manualStart && scheduleAutoStartRetry(room.id)
    deps.onStartFailed?.(room, { autoRetry })
    return { outcome: 'start_failed', room }
  }

  function scheduleHoldRecheck(roomId: string): void {
    const attempt = recheckAttempts.get(roomId) ?? 0
    recheckAttempts.set(roomId, attempt + 1)
    const delay = START_HOLD_RECHECK_DELAYS_MS[Math.min(attempt, START_HOLD_RECHECK_DELAYS_MS.length - 1)]!
    schedule(() => { if (deps.ludoRoomsStore.isRoomStartHeld(roomId)) attemptLudoRoomStart(roomId) }, delay)
  }

  // Етап 9Д.3Б: разрешаване на задържан старт САМО чрез проверка на трайното
  // състояние за СЪЩИЯ matchId — без повторно удържане, без нов matchId.
  function resolveHeldStart(roomId: string, hold: LudoRoomStartHold): AttemptLudoRoomStartResult {
    const room = deps.ludoRoomsStore.getRoomById(roomId)
    if (!room) return { outcome: 'not_found' }
    const verification = deps.ludoEconomyStore.verifyLudoMatchStart(hold.matchId, hold.profileIds, hold.stake, hold.initialSnapshot)
    if (verification === 'committed') {
      deps.ludoRoomsStore.releaseRoomStartHold(roomId)
      recheckAttempts.delete(roomId)
      log(`[ludo-start] held start resolved as committed match=${hold.matchId} room=${roomId}`)
      const startedRoom = deps.ludoRoomsStore.finalizeRoomStart(roomId, hold.matchId, hold.initialMatchData)
      return startedRoom ? { outcome: 'started', matchId: hold.matchId, room: startedRoom } : { outcome: 'not_found' }
    }
    if (verification === 'absent') {
      deps.ludoRoomsStore.releaseRoomStartHold(roomId)
      recheckAttempts.delete(roomId)
      log(`[ludo-start] held start resolved as not committed match=${hold.matchId} room=${roomId}`)
      return startFailed(room)
    }
    // Противоречиво или нечетимо — НЕ продължаваме в неизвестно финансово
    // състояние: стаята остава задържана, нова проверка по-късно (без лог storm:
    // ред само при първата неразрешена проверка и при противоречие).
    if ((recheckAttempts.get(roomId) ?? 0) <= 1 || verification === 'contradictory') {
      log(`[ludo-start] held start still unresolved match=${hold.matchId} room=${roomId} verification=${verification}`)
    }
    scheduleHoldRecheck(roomId)
    return { outcome: 'start_pending', matchId: hold.matchId, room }
  }

  return attemptLudoRoomStart

  function attemptLudoRoomStart(roomId: string): AttemptLudoRoomStartResult {
    const result = attemptLudoRoomStartOnce(roomId)
    if (result.outcome !== 'start_failed') autoStartRetries.delete(roomId)
    return result
  }

  function attemptLudoRoomStartOnce(roomId: string): AttemptLudoRoomStartResult {
    const heldStart = deps.ludoRoomsStore.getRoomStartHold(roomId)
    if (heldStart !== null) return resolveHeldStart(roomId, heldStart)
    // Етап 3Б: срокът за изчакване печели преди всяко удържане. Функцията е
    // синхронна, затова изтичане между тази проверка и finalizeRoomStart няма.
    if (deps.ludoRoomsStore.expireIfDue(roomId)) return { outcome: 'expired' }
    const room = deps.ludoRoomsStore.getRoomById(roomId)
    if (!room) return { outcome: 'not_found' }
    // Defensive — ако вече не е пълна (напр. предходен duplicate trigger вече
    // eject-на някого в СЪЩИЯ tick, или предходно manual leave междувременно),
    // не прави нищо. Родният caller (join/start handler) вече провери
    // fullness преди да ни извика, но re-check-ваме тук за да пази инварианта
    // дори при duplicate/racing извиквания.
    if (room.players.length !== room.playerCount) return { outcome: 'not_found' }

    // Етап 9Д.3В: SQLite грешка в предварителната проверка (тя пише —
    // ensureWallet) НЕ е недостатъчен баланс и не стига до клиента като сурова
    // диагностика — контролиран неуспешен старт. Повредена база и не-SQLite
    // грешки продължават нагоре, както досега.
    let insufficientPlayers: typeof room.players
    try {
      insufficientPlayers = room.players.filter(
        (player) => !deps.hasEnoughBalance(player.profileId, room.stake),
      )
    } catch (error) {
      const classification = classifySqliteError(error)
      if (classification === null || classification.kind === 'corrupt') throw error
      log(`[ludo-start] balance check failed (${classification.codeName ?? 'sqlite'}) room=${roomId}`)
      return startFailed(room)
    }

    if (insufficientPlayers.length > 0) {
      return ejectInsufficientPlayers(deps, roomId, insufficientPlayers.map((p) => p.profileId))
    }

    const matchId = randomUUID()
    const profileIds = room.players.map((player) => player.profileId)

    // Виж task spec §3 "КРИТИЧЕН START TRANSACTION" — precompute-ваме ЦЕЛИЯ
    // initial match state (color assignment + engine initial state) ТОЧНО
    // ВЕДНЪЖ, ПРЕДИ debit-а, за да можем да го persist-нем АТОМАРНО заедно с
    // него (виж по-долу). Ако debit-ът commit-не без този snapshot да е
    // durable, рестартиран процес би видял "платено, но играта изчезна" —
    // точно прозорецът, който тази задача затваря.
    const initialMatchData = deps.buildInitialMatch(room, matchId)
    const initialSnapshot: LudoMatchSnapshot = {
      matchId,
      ludoRoomId: room.id,
      stake: room.stake,
      revision: 0,
      serverNow: Date.now(),
      deadlineAt: null,
      players: initialMatchData.players,
      state: initialMatchData.state,
      events: [],
      botControlledColors: [],
      // Anti-bad-luck dice fairness (виж ludoMatchRuntime.ts::LudoColorDiceLuckState
      // doc коментара) — чисто нов match, никаква roll история все още.
      diceLuckByColor: {},
      // Етап 3А: заключена стая — правото за гледане е в записа още от
      // атомарния старт (срив преди createMatch не отваря мача след рестарт).
      ...(() => { const access = ludoRoomAccessForRoom(room); return access ? { roomAccess: access } : {} })(),
      // Етап 3В: времето за ход е в записа още от атомарния старт (оцелява рестарт).
      ...(() => { const turnSeconds = ludoTurnSecondsForRoom(room); return turnSeconds !== null ? { turnSeconds } : {} })(),
      // Етап 7: гласовата маса е в записа още от атомарния старт (оцелява рестарт).
      ...(room.voiceTableId !== undefined ? { voiceTableId: room.voiceTableId } : {}),
    }

    const debitResult = deps.ludoEconomyStore.collectLudoMatchStakesWithInitialSnapshot(
      matchId, profileIds, room.stake, initialSnapshot,
    )

    if (!debitResult.ok) {
      const reason = 'reason' in debitResult ? debitResult.reason : undefined
      // Етап 9Д.3Б: SQLite неуспех НЕ е недостатъчен баланс — без изваждане.
      // Потвърдено незаписано: нищо не е удържано, стаята и участниците остават.
      if (reason === 'storage_failed') {
        log(`[ludo-start] start not committed (storage) room=${roomId} match=${matchId}: ${debitResult.message}`)
        return startFailed(room)
      }
      // Неясен резултат: стаята се задържа със СЪЩИЯ matchId (участниците
      // остават заети — ангажиментът в „Човече“ е в паметта), само проверки.
      if (reason === 'commit_unknown') {
        const hold: LudoRoomStartHold = { matchId, profileIds, stake: room.stake, initialMatchData, initialSnapshot }
        deps.ludoRoomsStore.holdRoomStart(roomId, hold)
        log(`[ludo-start] ambiguous start commit — room held match=${matchId} room=${roomId}`)
        deps.onStartPending?.(room, matchId)
        scheduleHoldRecheck(roomId)
        return { outcome: 'start_pending', matchId, room }
      }
      // Рядък TOCTOU race — balance-ът е паднал между стъпка 3 (recheck) и
      // атомарния debit опит (напр. паралелен gift spend), ИЛИ snapshot
      // insert-ът е fail-нал (виж инварианта в task spec §3) — в ДВАТА
      // случая ЦЯЛАТА транзакция (debit + snapshot) е rollback-ната от
      // collectLudoMatchStakesWithInitialSnapshot, никой не е debit-нат.
      // Третираме конкретния провалил се profile като insufficient — стаята
      // остава waiting.
      const failedProfileIds = debitResult.insufficientProfileId
        ? [debitResult.insufficientProfileId]
        : profileIds
      return ejectInsufficientPlayers(deps, roomId, failedProfileIds)
    }

    // DB транзакцията е COMMIT-ната тук — debit + persisted initial snapshot
    // вече са durable заедно. Останалото (finalize room detach + in-memory
    // createMatch) е чисто in-memory publication на СЪЩИТЕ вече-commit-нати
    // данни (precomputed-ът се подава по-долу, не се преизчислява). Ако
    // процесът умре точно СЕГА (след DB commit, преди тази стъпка) — boot
    // recovery възстановява match-а от persisted snapshot-а (виж
    // loadPersistedLudoMatches() в index.ts), СЪЩИЯТ matchId, без повторен
    // debit.
    const startedRoom = deps.ludoRoomsStore.finalizeRoomStart(roomId, matchId, initialMatchData)
    if (!startedRoom) {
      // Изключително рядко: стаята изчезна между re-fetch-а по-горе и този
      // финален detach (напр. duplicate trigger вклинил се точно тук).
      // Stake-ът и snapshot-ът вече СА persisted в тази клонка — но
      // createMatch никога не се извиква тук, затова връщаме 'not_found'
      // само за orchestration резултата; реалната защита срещу double-debit
      // е ledger-based идемпотентността в collectLudoMatchStakesWithInitial-
      // Snapshot (виж K/duplicate trigger regression теста), не разчитаме
      // единствено на този guard. Match-ът вече е durable в DB и ще бъде
      // възстановен от boot recovery дори и този edge case да остави
      // in-memory match-а непубликуван в тази конкретна клонка.
      return { outcome: 'not_found' }
    }

    // НЕ викаме deps.createMatch тук отделно — finalizeRoomStart() вече
    // извиква callbacks.onRoomReady(room, matchId) вътрешно (виж
    // ludoRoomsStore.ts), което в index.ts е wire-нато точно към
    // ludoMatchRuntime.createMatch(room, matchId). Двойно извикване тук би
    // debit-нало веднъж коректно, но би създало match/onSnapshot broadcast
    // ДВА пъти за едно и също matchId (хванато от K regression теста).
    return { outcome: 'started', matchId, room: startedRoom }
  }
}

function ejectInsufficientPlayers(
  deps: AttemptLudoRoomStartDeps,
  roomId: string,
  insufficientProfileIds: string[],
): AttemptLudoRoomStartResult {
  const room = deps.ludoRoomsStore.getRoomById(roomId)
  if (!room) return { outcome: 'not_found' }

  const playersToEject = room.players.filter((player) => insufficientProfileIds.includes(player.profileId))

  for (const player of playersToEject) {
    deps.onPlayerEjectedForInsufficientBalance(player.connectionId, room.id)
    // Преизползва СЪЩЕСТВУВАЩАТА waiting-room leave/host-transfer семантика
    // (§"АКО CREATOR-ЪТ Е С НЕДОСТАТЪЧЕН БАЛАНС" — "Не създавай нов
    // lifecycle") — ако ejected играчът е host, ownership автоматично се
    // прехвърля на следващия; ако стаята опразнее, изтрива се.
    deps.ludoRoomsStore.leaveRoom(player.connectionId)
  }

  // НЕ стартирай match в същия call автоматично с намаления брой хора (§11
  // "START FAILURE SEMANTICS") — стаята просто се връща в waiting.
  const remainingRoom = deps.ludoRoomsStore.getRoomById(roomId)
  if (remainingRoom) deps.onRoomUpdated(remainingRoom)

  return {
    outcome: 'ejected',
    ejectedProfileIds: playersToEject.map((p) => p.profileId),
    room: remainingRoom,
  }
}

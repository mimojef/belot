// Домино ReconnectAdapter и следене на мача (Етап 5Е; net-recovery ARCHITECTURE A§6). Само мрежов слой — екранът е Етап 7.
//
// Самостоятелен модул (без импорти от игри и без DOM): всичко игрово се подава отвън от main.ts. Поведение (само при ефективен флаг `dominoCtx`; без него — досегашният път без промяна):
//   • мачът на профила се знае от СЪРВЪРА: известието `domino_active_match` (при удостоверяване на връзката — по профил, независимо от устройство/браузър/сесия) и защитеното `domino_match_state`;
//     приключил мач (`phase: 'finished'`) или `domino_match_none` затварят следенето;
//   • загуба на транспорта в мач → никога reload от този контекст; цикълът на флаговете се латчва (клас A) до възстановяването;
//   • възстановяването се потвърждава САМО от авторитетно `domino_match_state` по нов `connected` за същия мач (не от отварянето на сокета): адаптерът иска пълно състояние
//     (`request_domino_match_state`) — защитеният изглед на получателя, без чужди скрити плочки;
//   • СТАРИТЕ ИГРОВИ КОМАНДИ НИКОГА НЕ СЕ ПОВТАРЯТ: модулът няма порт за изпращане на команди (само за заявка на състояние); команда с неясен изход (`pending`) е „мръсна“ (блокира reload) до окончателния ѝ изход,
//     който идва от сървъра със следващо `domino_command_result`;
//   • `server_unavailable` (сървърът още се възстановява) → ограничени повторения на заявката на състояние (неблокиращи); накрая — „нужен е reload“ (изричен избор на потребителя).

import type { DominoActiveMatchMessage, DominoCancellationsMessage, DominoCommandResultMessage, DominoEmojiReactionMessage, DominoMatchServerMessage, DominoMatchStateMessage, DominoResultsMessage } from '../createGameServerClient'
import type { NetFlagsStore } from '../netFlags'
import type { AdapterRestoreResult, Handshake, LostInfo, ReconnectAdapter } from './reconnectAdapter'

/** Срок за авторитетно състояние след `connected`; после се пита наново. */
export const DOMINO_SYNC_TIMEOUT_MS = 10_000
/** Повторения на заявката на състояние (след таймаут или `server_unavailable`), преди „нужен е reload“. */
export const DOMINO_SYNC_MAX_ATTEMPTS = 3
/** Пауза преди повторение след `server_unavailable` (модулът на сървъра още се възстановява). */
export const DOMINO_SYNC_RETRY_MS = 1_000

export type DominoSessionSnapshot = {
  matchId: string | null
  revision: number
  phase: string | null
  /** Мястото е под бот: нужна е команда `resume` („Върни се“). Визуалният попъп е Етап 7. */
  botControlled: boolean
}

export type DominoReconnectDeps = {
  flags: Pick<NetFlagsStore, 'isEnabled' | 'beginCycle' | 'endCycle'>
  setTimeout: (callback: () => void, delayMs: number) => unknown
  clearTimeout: (id: unknown) => void
  getExpectedProfileId: () => string | null
  /** `request_domino_match_state` (без matchId — активният мач на профила); false — сокетът не е OPEN. Единствената заявка, която модулът изпраща; команди не изпраща никога. */
  requestState: (matchId: string | null) => boolean
  /** Екранът на Етап 7: защитеното състояние / известието за връщане (по избор). Грешка не пречи на възстановяването. */
  onState?: (message: DominoMatchStateMessage) => void
  onActiveMatch?: (message: DominoActiveMatchMessage) => void
  /** Игровото поле (Етап 7Б): изходът на команда и непоказаните резултати (по избор; грешка не пречи на възстановяването). */
  onCommandResult?: (message: DominoCommandResultMessage) => void
  onResults?: (message: DominoResultsMessage) => void
  /**
   * Етап 9А: известията за анулиран мач (трайни на сървъра; при удостоверяване, при заявка и на живо). Анулираният мач вече не е „активен“: следенето му се затваря (няма какво да се възстановява), а екранът
   * показва прозореца със сумата от ledger-а. Грешка не пречи на възстановяването.
   */
  onCancellations?: (message: DominoCancellationsMessage) => void
  /** Етап 7В: емотикон на играч към масата (мимолетно събитие; не променя нищо в следения мач). */
  onEmojiReaction?: (message: DominoEmojiReactionMessage) => void
  /** Етап 7Г: сървърът не познава мача на профила (`domino_match_none` / `domino_match_error` match_not_found | not_a_participant | domino_not_available) — задължителният прозорец отпада; за отворен мач: проверка за анулиране. Само известие; не променя следенето. */
  onMatchGone?: (info: { matchId: string | null; code: 'none' | 'match_not_found' | 'not_a_participant' | 'domino_not_available' }) => void
  onOutageBegin?: () => void
  onRecovered?: () => void
}

type Waiter = { matchId: string | null; resolve: (result: AdapterRestoreResult) => void; attempts: number; timer: unknown }

/** Най-много толкова приключили/напуснати/отпаднали мача се помнят (късно съобщение от тях не прекъсва следения мач). */
export const DOMINO_RETIRED_MATCHES_LIMIT = 16

export type DominoReconnect = {
  adapter: ReconnectAdapter
  /** Има следен активен мач И ефективен `dominoCtx` — основание за пътя `domino-reconnect`/`domino-resync`. */
  isContextActive: () => boolean
  getSession: () => DominoSessionSnapshot
  /** Сървърно съобщение на мача (`domino_*`). */
  onServerMessage: (message: DominoMatchServerMessage) => void
  /** Затворен транспорт (решение `domino-reconnect`): true — обработено от този контекст. */
  handleLost: (info: LostInfo) => boolean
  onSocketOpened: () => void
  /** `connected` с проверен профил (решението за възстановяване се взема от адаптера). */
  onConnected: (handshake: Handshake) => void
  /**
   * Следенето спира. С `matchId` — мачът е ПОТВЪРДЕНО напуснат/приключил за този играч: ако е следеният, сесията се изчиства, а самият мач се помни като „приключил“ (късно съобщение от него не
   * връща следенето назад); друг следен мач не се пипа. Без аргумент — всичко (смяна/излизане от профила): нищо от предишния профил не остава.
   */
  forget: (matchId?: string) => void
}

export function createDominoReconnect(deps: DominoReconnectDeps): DominoReconnect {
  let session: DominoSessionSnapshot = { matchId: null, revision: 0, phase: null, botControlled: false }
  /** Мачове, за които знаем, че вече не са активни за този играч (край, потвърдено напускане, сървърът не го познава): неискано съобщение от тях (`cause !== 'request'`) се игнорира. */
  let retired: string[] = []
  /** Профилът, за който е това следене; различен/излязъл профил изчиства всичко. */
  let trackedProfileId: string | null = null
  /** Команди с неясен изход (по requestId; „без requestId“ → един общ ключ): мръсно състояние за ReloadGate; никога не се повтарят. */
  const pendingCommands = new Set<string>()
  let cycleOpen = false
  let waiter: Waiter | null = null
  let lostInfo: LostInfo | null = null

  const flagOn = (): boolean => {
    try { return deps.flags.isEnabled('dominoCtx') } catch { return false }
  }
  const safe = (action: (() => void) | undefined): void => {
    try { action?.() } catch { /* екранът никога не спира възстановяването */ }
  }
  function beginCycle(): void {
    if (cycleOpen) return
    cycleOpen = true
    try { deps.flags.beginCycle() } catch { /* без латч */ }
    safe(deps.onOutageBegin)
  }
  function finish(result: AdapterRestoreResult | null): void {
    if (cycleOpen) {
      cycleOpen = false
      try { deps.flags.endCycle() } catch { /* латчът има горна граница във времето */ }
      if (result === 'resumed') safe(deps.onRecovered)
    }
    lostInfo = null
  }

  function settle(result: AdapterRestoreResult): void {
    const current = waiter
    if (current === null) return
    waiter = null
    try { deps.clearTimeout(current.timer) } catch { /* вече изтекъл */ }
    current.resolve(result)
  }

  const emptySession = (): DominoSessionSnapshot => ({ matchId: null, revision: 0, phase: null, botControlled: false })
  function retire(matchId: string): void {
    if (retired.includes(matchId)) return
    retired.push(matchId)
    if (retired.length > DOMINO_RETIRED_MATCHES_LIMIT) retired.shift()
  }
  const unretire = (matchId: string): void => { if (retired.includes(matchId)) retired = retired.filter((id) => id !== matchId) }
  /** Всичко за следения мач отпада (сесия, неясни команди, чакащо възстановяване, отворен цикъл). */
  function dropSession(): void {
    session = emptySession()
    pendingCommands.clear()
    settle('refused')
    finish(null)
  }
  function forgetAll(): void {
    retired = []
    dropSession()
  }
  /** Смяна на профила (или излизане): следеното за предишния профил не се пренася към следващия. Неизвестният профил (още не е зареден) не е смяна. */
  function syncProfile(): void {
    let current: string | null = null
    try { current = deps.getExpectedProfileId() } catch { current = null }
    if (current === trackedProfileId) return
    const previous = trackedProfileId
    trackedProfileId = current
    if (previous !== null) forgetAll()
  }

  function ask(): void {
    const current = waiter
    if (current === null) return
    current.attempts += 1
    let sent = false
    try { sent = deps.requestState(current.matchId) } catch { sent = false }
    current.timer = deps.setTimeout(() => retry('timeout'), sent ? DOMINO_SYNC_TIMEOUT_MS : DOMINO_SYNC_RETRY_MS)
  }
  function retry(_reason: 'timeout' | 'unavailable'): void {
    const current = waiter
    if (current === null) return
    if (current.attempts >= DOMINO_SYNC_MAX_ATTEMPTS) { settle('needsReload'); return }
    ask()
  }

  /** Следеният мач се сменя с друг, за който сървърът е авторитетен (известие/активно състояние): старият вече не е активен за играча. */
  function switchTo(matchId: string): void {
    if (session.matchId !== null && session.matchId !== matchId) {
      retire(session.matchId)
      pendingCommands.clear()
    }
    unretire(matchId)
    // Чакащо възстановяване на стария мач вече няма предмет: авторитетният мач е новият.
    if (waiter !== null && waiter.matchId !== matchId) waiter.matchId = matchId
  }

  function onServerMessage(message: DominoMatchServerMessage): void {
    syncProfile()
    switch (message.type) {
      case 'domino_active_match':
        // Задължителното известие: профилът има активен мач (по профил). Следенето започва; състоянието идва със заявка/разпращане. Сървърът е авторитетен: за друг следен мач — сменя го.
        switchTo(message.matchId)
        session = { matchId: message.matchId, revision: session.matchId === message.matchId ? session.revision : 0, phase: message.phase, botControlled: message.botControlled }
        safe(() => deps.onActiveMatch?.(message))
        return
      case 'domino_match_state': {
        // Авторитетното състояние: потвърждава възстановяването САМО за следения мач; по-старо от държаното не го измества.
        const view = message.view
        const finished = view.phase === 'finished'
        // Късно (неискано) съобщение от вече приключил/напуснат мач не прекъсва следения и не връща следенето назад. Отговор на собствена заявка (`request`) е винаги валиден.
        if (retired.includes(message.matchId) && message.cause !== 'request') return
        const foreign = session.matchId !== null && session.matchId !== message.matchId
        // Край на ЧУЖД мач не засяга следения. Активно състояние на друг мач обаче е авторитетно (сървърът праща състояние само на активен участник, а един профил има най-много един активен мач) —
        // старата сесия (напр. след напускане, когато повече състояния за стария мач не идват) не бива да го блокира.
        if (foreign && finished) return
        if (foreign) switchTo(message.matchId)
        else if (!finished) unretire(message.matchId)
        const botControlled = view.players.some((player) => player.playerId === deps.getExpectedProfileId() && player.status === 'active' && player.control === 'bot')
        if (session.matchId === message.matchId && message.revision < session.revision && message.cause !== 'request') return
        session = { matchId: message.matchId, revision: message.revision, phase: view.phase, botControlled }
        if (finished) { pendingCommands.clear() }
        safe(() => deps.onState?.(message))
        if (waiter !== null && (waiter.matchId === null || waiter.matchId === message.matchId)) settle('resumed')
        if (finished) { retire(message.matchId); session = emptySession() }
        return
      }
      case 'domino_match_none':
        if (session.matchId !== null) retire(session.matchId)
        session = emptySession()
        pendingCommands.clear()
        safe(() => deps.onMatchGone?.({ matchId: null, code: 'none' }))
        if (waiter !== null) settle('refused')
        return
      case 'domino_match_error':
        if (message.code === 'match_not_found' || message.code === 'not_a_participant' || message.code === 'domino_not_available') {
          const code = message.code
          safe(() => deps.onMatchGone?.({ matchId: message.matchId ?? null, code }))
          // Сървърът изрично казва, че следеният мач не е мой/не съществува: следенето му пада и по-нататъшни негови съобщения се игнорират.
          if (message.matchId !== undefined && message.matchId === session.matchId && waiter === null) { retire(message.matchId); session = emptySession(); pendingCommands.clear() }
        }
        if (waiter === null) return
        if (message.code === 'match_not_found' || message.code === 'not_a_participant' || message.code === 'domino_not_available' || message.code === 'unauthenticated') {
          if (message.code !== 'unauthenticated' && session.matchId !== null) retire(session.matchId)
          session = emptySession()
          settle('refused')
        } else if (message.code === 'server_unavailable' || message.code === 'busy') {
          // Сървърът още се възстановява: неблокиращо повторение (не веднага — без буря).
          try { deps.clearTimeout(waiter.timer) } catch { /* вече изтекъл */ }
          if (waiter.attempts >= DOMINO_SYNC_MAX_ATTEMPTS) settle('needsReload')
          else waiter.timer = deps.setTimeout(() => retry('unavailable'), DOMINO_SYNC_RETRY_MS)
        }
        return
      case 'domino_command_result': {
        const key = message.requestId ?? '*'
        if (message.status === 'pending') pendingCommands.add(key)
        else pendingCommands.delete(key)
        safe(() => deps.onCommandResult?.(message))
        return
      }
      case 'domino_results':
        safe(() => deps.onResults?.(message))
        return
      case 'domino_cancellations': {
        // Анулиран мач: следенето на ТОЗИ мач приключва (сървърът го е затворил за всички участници) — без повторно възстановяване и без „нужен е reload“.
        if (session.matchId !== null && message.cancellations.some((notice) => notice.matchId === session.matchId)) {
          retire(session.matchId)
          session = emptySession()
          pendingCommands.clear()
          if (waiter !== null) settle('refused')
        }
        // Анулираният мач е приключил за всички: късно съобщение от него не връща следенето (за мач, който не е бил следен, също).
        for (const notice of message.cancellations) retire(notice.matchId)
        safe(() => deps.onCancellations?.(message))
        return
      }
      case 'domino_emoji_reaction':
        safe(() => deps.onEmojiReaction?.(message))
        return
      default:
        return
    }
  }

  const adapter: ReconnectAdapter = {
    id: 'domino',
    isActive: () => flagOn() && session.matchId !== null,
    onTransportLost(info) {
      if (!flagOn() || session.matchId === null) return
      lostInfo = info
      beginCycle()
    },
    onTransportRestored(handshake) {
      syncProfile()
      if (!flagOn() || session.matchId === null) { finish(null); return Promise.resolve('resumed') }
      const expected = deps.getExpectedProfileId()
      // Връзка, чийто профил не е очакваният (друга сесия): никога не се присвоява чужд мач.
      if (expected !== null && handshake.profileId !== null && handshake.profileId !== expected) {
        session = { matchId: null, revision: 0, phase: null, botControlled: false }
        pendingCommands.clear()
        finish('refused')
        return Promise.resolve('refused')
      }
      beginCycle()
      settle('refused') // предишно чакане (ако има) е остаряло
      return new Promise<AdapterRestoreResult>((resolve) => {
        waiter = { matchId: session.matchId, resolve: (result) => { finish(result); resolve(result) }, attempts: 0, timer: null }
        ask()
      })
    },
    // Неясен изход на команда = данни в риск; самото състояние на мача е на сървъра и не се губи при reload.
    isDirty: () => pendingCommands.size > 0,
  }

  return {
    adapter,
    isContextActive: () => adapter.isActive(),
    getSession: () => ({ ...session }),
    onServerMessage,
    handleLost(info) {
      syncProfile()
      if (!flagOn() || session.matchId === null) return false
      adapter.onTransportLost(info)
      return true
    },
    onSocketOpened() {
      // Отворен сокет не е възстановяване: потвърждава се само от `connected` + авторитетно състояние.
    },
    onConnected(handshake) {
      syncProfile()
      if (!flagOn() || session.matchId === null || lostInfo === null) return
      void adapter.onTransportRestored(handshake)
    },
    forget(matchId) {
      if (matchId === undefined) { forgetAll(); return }
      // Потвърдено напускане/край на ТОЗИ мач: помни се като приключил (късно съобщение от него не връща следенето). Друг следен мач (напр. вече започнатият нов) не се пипа.
      retire(matchId)
      if (session.matchId === matchId) { dropSession(); return }
      if (waiter !== null && waiter.matchId === matchId) settle('refused')
    },
  }
}

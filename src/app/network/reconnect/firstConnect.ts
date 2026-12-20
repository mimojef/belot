// Първоначално свързване без ненужен reload (net-recovery S1В-3; ARCHITECTURE A§9.2, INCIDENT D6).
//
// Самостоятелен модул (без импорти от игри и без DOM): всичко специфично се подава отвън от main.ts.
//
// Досегашният път (флагът изключен): ако първото свързване на страницата пропадне, се показва блокиращ екран и се
// вдига `shouldReloadLobbyOnReconnect`; при успешно отваряне (`via=ws`), при отговор от /health (`via=health`), при
// `online` и при „Опитай отново“ страницата се презарежда — а новата страница няма какво да освежава.
//
// При ефективен `firstConnectNoReload` (клас A — латчва се при първото неуспешно затваряне и важи до края на цикъла):
//   • засяга се САМО `closeDecision === 'lobby-reconnect' && !hasGameServerConnectedOnce` (извън самостоятелните
//     страници и извън връщане от Stripe / чакаща поръчка — там остава досегашният защитен път с reload);
//     резервният път на Белот (`active-room-reconnect`) и всички останали решения не се пипат;
//   • цикълът започва при първия сигнал за недостъпност на страницата — неуспешно затваряне, но и блокиращ екран заради
//     „офлайн“/`/health` (преди първото затваряне), и `online` — иначе `/health` OK в този прозорец би презаредил
//     (`via=health`) преди сокетът да е затворил;
//   • никой от тригерите (`ws`, `health`, `online`, „Опитай отново“) не презарежда: свързването се повтаря със
//     същия backoff, а изричните опити минават през TransportControl (`user_retry`, `online`);
//   • при първо отваряне цикълът приключва точно веднъж (`onRecovered` → скриване на екрана + начално състояние);
//   • след ≥2 неуспешни ИЗРИЧНИ опита бутонът става „Презареди страницата“ (минава през ReloadGate).
//
// Решението се взема веднъж на страница (при първото неуспешно затваряне): ако флагът е изключен, целият изход е
// досегашният (дори флагът да се включи междувременно). Цикълът се държи през `cycleOwners.forOwner('firstConnect')`
// (общият латч е един и не е броячен): beginCycle() при началото, endCycle() ТОЧНО ВЕДНЪЖ през finish().

import type { SocketCloseDecision } from '../socketReconnectPolicy'
import type { CycleFlags } from './cycleOwners'
import type { ReconnectNowResult, ReconnectReason } from './transportControl'

/** След толкова неуспешни изрични опита бутонът предлага „Презареди страницата“. */
export const FIRST_CONNECT_RELOAD_AFTER_FAILED_RETRIES = 2

export type FirstConnectCloseAction =
  /** Не е първоначално свързване (или е самостоятелна страница): изобщо не се засяга. */
  | 'not-first-connect'
  /** Първоначално свързване, флагът е изключен: досегашният път (reload при успех). */
  | 'legacy'
  /** Първоначално свързване, флагът е ефективен: без reload, повторно свързване. */
  | 'no-reload'

/** Чиста таблица на решенията (T-FC1). Само `lobby-reconnect` преди първото успешно свързване е първоначално свързване. */
export function decideFirstConnectCloseAction(input: {
  closeDecision: SocketCloseDecision
  hasConnectedOnce: boolean
  isStandaloneDedicatedPath: boolean
  /** Връщане от Stripe или чакаща поръчка: boot стъпките зависят от сесията и не се повтарят без reload → досегашният път. */
  isStripeSensitivePage: boolean
  flagEffective: boolean
}): FirstConnectCloseAction {
  if (input.closeDecision !== 'lobby-reconnect') return 'not-first-connect'
  if (input.hasConnectedOnce || input.isStandaloneDedicatedPath || input.isStripeSensitivePage) return 'not-first-connect'
  return input.flagEffective ? 'no-reload' : 'legacy'
}

export type FirstConnectDeps = {
  flags: CycleFlags
  /** TransportControl: единен, ограничен по честота опит за свързване (отменя висящ backoff/CONNECTING). */
  reconnectNow: (reason: ReconnectReason) => ReconnectNowResult
  /** Изричният избор „Презареди страницата“ (минава през ReloadGate; при приет reload main вика onReloadScheduled). */
  reload: () => void
  /** Страницата е при връщане от Stripe / има чакаща поръчка (защитен път с reload). При изключение → `true` (fail-closed). */
  isStripeSensitivePage: () => boolean
  /**
   * Цикълът приключи с отворен сокет (без reload). Вика се точно веднъж; `disturbed` — имало е неуспешно затваряне или
   * екран за недостъпност (тогава се маха екранът и се довършва началното състояние).
   */
  onRecovered: (info: { disturbed: boolean }) => void
  /** Състоянието, което влияе на екрана (напр. бутонът „Презареди страницата“), се промени. */
  onStateChanged?: () => void
}

export type FirstConnectRetryResult = 'reconnect' | 'reload' | 'ignored'

export type FirstConnectEngageInput = {
  closeDecision: SocketCloseDecision
  hasConnectedOnce: boolean
  isStandaloneDedicatedPath: boolean
  /** `offline_screen` — показва се блокиращ екран (офлайн/`/health`); `online` — браузърът съобщава връзка. */
  reason: 'offline_screen' | 'online'
}

export type FirstConnect = {
  /**
   * Неуспешно затваряне преди първото успешно свързване. `true` — латчнат цикъл без reload (извикващият НЕ вдига
   * `shouldReloadLobbyOnReconnect`); `false` — досегашният път (вкл. всяко решение, различно от `lobby-reconnect`).
   */
  handleFailedClose: (input: { closeDecision: SocketCloseDecision; hasConnectedOnce: boolean; isStandaloneDedicatedPath: boolean }) => boolean
  /**
   * Сигнал за недостъпност ПРЕДИ първото затваряне (блокиращ екран заради офлайн/`/health`, `online`). Започва цикъла по
   * същото решение; не се брои като неуспешен опит. `true` — латчнат цикъл без reload; `false` — досегашният път.
   */
  engage: (input: FirstConnectEngageInput) => boolean
  /** Сокетът е отворен. `true` — цикълът е приключил с възстановяване (без reload). Идемпотентно. */
  onSocketOpened: () => boolean
  /** „Опитай отново“ в цикъл: изричен опит през TransportControl; след ≥2 неуспешни — reload през ReloadGate. */
  retryClick: () => FirstConnectRetryResult
  /** Браузърът е онлайн: изричен опит през TransportControl, без reload. */
  onBrowserOnline: () => void
  /** Планиран е reload (ReloadGate прие решение 'reload'): цикълът се затваря. */
  onReloadScheduled: () => void
  /** Диагностика/тестове. */
  isCycleActive: () => boolean
  getDecision: () => 'undecided' | 'legacy' | 'latched'
  getFailedRetries: () => number
  /** Бутонът предлага „Презареди страницата“ (≥2 неуспешни изрични опита). */
  isReloadOffered: () => boolean
}

export function createFirstConnect(deps: FirstConnectDeps): FirstConnect {
  let decision: 'undecided' | 'legacy' | 'latched' = 'undecided'
  let cycleActive = false
  let failedRetries = 0
  /** Изричен опит, започнат от нас, чийто резултат още не е известен (следващо неуспешно затваряне → неуспешен). */
  let retryInFlight = false
  /** Имало е неуспешно затваряне или екран за недостъпност (иначе възстановяването не изисква нищо). */
  let disturbed = false

  function stripeSensitive(): boolean {
    try {
      return deps.isStripeSensitivePage()
    } catch {
      return true
    }
  }

  function notifyStateChanged(): void {
    try {
      deps.onStateChanged?.()
    } catch {
      // Визуализацията никога не прекъсва възстановяването.
    }
  }

  /** ЕДИНСТВЕНОТО място, което затваря цикъл: endCycle() точно веднъж. */
  function finish(): boolean {
    if (!cycleActive) return false
    cycleActive = false
    retryInFlight = false
    failedRetries = 0
    disturbed = false
    deps.flags.endCycle()
    return true
  }

  /** Общото решение за първо свързване: започва латчнат цикъл (true) или остава досегашният път (false). */
  function decideAndBegin(input: { closeDecision: SocketCloseDecision; hasConnectedOnce: boolean; isStandaloneDedicatedPath: boolean }): boolean {
    if (decision === 'latched' && cycleActive) return true
    const action = decideFirstConnectCloseAction({
      closeDecision: input.closeDecision,
      hasConnectedOnce: input.hasConnectedOnce,
      isStandaloneDedicatedPath: input.isStandaloneDedicatedPath,
      isStripeSensitivePage: stripeSensitive(),
      // Решението се взема ВЕДНЪЖ: след „legacy“ следващите сигнали остават досегашният път.
      flagEffective: decision === 'legacy' ? false : deps.flags.isEnabled('firstConnectNoReload'),
    })
    if (action === 'not-first-connect') return false
    if (action === 'legacy') {
      decision = 'legacy'
      return false
    }
    deps.flags.beginCycle()
    // Стойността е латчната от beginCycle(): до края на цикъла важи тя (аварийно изключване → следващия цикъл).
    if (!deps.flags.isEnabled('firstConnectNoReload')) {
      deps.flags.endCycle()
      decision = 'legacy'
      return false
    }
    decision = 'latched'
    cycleActive = true
    failedRetries = 0
    retryInFlight = false
    disturbed = false
    notifyStateChanged()
    return true
  }

  function handleFailedClose(input: { closeDecision: SocketCloseDecision; hasConnectedOnce: boolean; isStandaloneDedicatedPath: boolean }): boolean {
    if (decision === 'latched' && cycleActive) {
      // Следващ неуспешен опит в същия цикъл (автоматичен или изричен).
      disturbed = true
      if (retryInFlight) {
        retryInFlight = false
        failedRetries += 1
        notifyStateChanged()
      }
      return true
    }
    if (!decideAndBegin(input)) return false
    disturbed = true
    return true
  }

  function engage(input: FirstConnectEngageInput): boolean {
    if (!decideAndBegin(input)) return false
    // Блокиращ екран = пречупване; `online` само по себе си не е (нормално първо свързване с кратко „online“ събитие).
    if (input.reason === 'offline_screen') disturbed = true
    return true
  }

  function onSocketOpened(): boolean {
    // Първото отваряне приключва решението за страницата (след него `hasConnectedOnce` е истина и модулът не се ползва).
    const wasLatched = decision === 'latched'
    decision = 'undecided'
    if (!wasLatched || !cycleActive) return false
    const wasDisturbed = disturbed
    disturbed = false
    finish()
    notifyStateChanged()
    try {
      deps.onRecovered({ disturbed: wasDisturbed })
    } catch {
      // Началното състояние е по възможност; връзката вече е възстановена.
    }
    return true
  }

  function retryClick(): FirstConnectRetryResult {
    if (!cycleActive) return 'ignored'
    if (failedRetries >= FIRST_CONNECT_RELOAD_AFTER_FAILED_RETRIES) {
      // Цикълът се затваря от onReloadScheduled(), ако ReloadGate приеме решението; иначе екранът остава.
      deps.reload()
      return 'reload'
    }
    const result = deps.reconnectNow('user_retry')
    if (result === 'started') retryInFlight = true
    return 'reconnect'
  }

  function onBrowserOnline(): void {
    if (!cycleActive) return
    deps.reconnectNow('online')
  }

  function onReloadScheduled(): void {
    if (!finish()) return
    // Страницата напуска: никакъв нов цикъл от следващо затваряне преди навигацията.
    decision = 'legacy'
    notifyStateChanged()
  }

  return {
    handleFailedClose,
    engage,
    onSocketOpened,
    retryClick,
    onBrowserOnline,
    onReloadScheduled,
    isCycleActive: () => cycleActive,
    getDecision: () => decision,
    getFailedRetries: () => failedRetries,
    isReloadOffered: () => cycleActive && failedRetries >= FIRST_CONNECT_RELOAD_AFTER_FAILED_RETRIES,
  }
}

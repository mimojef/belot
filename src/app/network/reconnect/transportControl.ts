// TransportControl (net-recovery S1Φ; ARCHITECTURE A§4) — тънък слой около клиента за
// ИЗРИЧНО свързване: single-flight, ограничена честота, отмяна на чакащ backoff и
// прекратяване на висящо свързване.
//
//   reconnectNow(reason) → 'started' | 'coalesced' | 'rate_limited'
//
// В S1Φ слоят е вграден, но НИКОЙ от съществуващите пътища не го вика (Белот и Свара — никога):
// legacy `scheduleServerReconnect`, health/online/retry логиката са непроменени. Потребители са
// S1В-2 (Retry), S1Б (Ludo) и S2Б (ConnectionSupervisor) — всички зад флагове.
//
// S2Б: причините `supervisor` и `watchdog` идват от собствения график на ConnectionSupervisor (backoff ≥ ~0,75 s с
// jitter) и не се ограничават допълнително по честота (иначе стъпката 1 s би била отхвърляна); коалесирането със
// свързване, започнало преди по-малко от интервала, и single-flight остават. Слушателите на започнатите опити
// (`onAttemptStarted`) позволяват на supervisor-а да включи watchdog за всеки опит, както и да е започнат.
//
// Епохата (нараства при всеки нов socket) е в клиента и допълва защитата `socket === thisSocket`:
// закъснели събития от стар сокет не променят състоянието.

export type ReconnectReason = 'user_retry' | 'online' | 'wake' | 'watchdog' | 'supervisor' | 'resync'

export type ReconnectNowResult = 'started' | 'coalesced' | 'rate_limited'

export type TransportClientLike = {
  connect: () => void
  abortConnecting: (reason?: string) => boolean
  getConnectionInfo: () => { state: 'connecting' | 'open' | 'closing' | 'closed'; epoch: number; startedAt: number | null }
}

export const RECONNECT_MIN_INTERVAL_MS = 2_000

export type TransportControlDeps = {
  /** Текущият клиент (може да се подмени — подава се чрез функция). */
  getClient: () => TransportClientLike
  /** Отменя чакащ backoff таймер на legacy пътя (clearReconnectTimer). */
  cancelPendingReconnect: () => void
  now: () => number
  minIntervalMs?: number
}

/** Опити, започнати от собствения график на supervisor-а — не се ограничават по честота (backoff-ът им е собствен). */
const SCHEDULED_REASONS: ReadonlySet<ReconnectReason> = new Set<ReconnectReason>(['supervisor', 'watchdog'])

export type TransportAttemptListener = (info: { reason: ReconnectReason; epoch: number }) => void

export type TransportControl = {
  reconnectNow: (reason: ReconnectReason) => ReconnectNowResult
  /** S2Б: вика се след всеки реално започнат опит (след `client.connect()`); изключение в слушател се гълта. Връща отписване. */
  onAttemptStarted: (listener: TransportAttemptListener) => () => void
  /** Епохата на текущия socket (0 — още няма). */
  epoch: () => number
  /** Времето на последния опит, започнат от reconnectNow (null — няма). */
  getLastStartedAt: () => number | null
}

export function createTransportControl(deps: TransportControlDeps): TransportControl {
  const minInterval = deps.minIntervalMs ?? RECONNECT_MIN_INTERVAL_MS
  let lastStartedAt: number | null = null
  const listeners = new Set<TransportAttemptListener>()

  return {
    onAttemptStarted(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    reconnectNow(reason) {
      const client = deps.getClient()
      const info = client.getConnectionInfo()
      const current = deps.now()

      // Вече е свързан (напр. Retry точно при възстановяване) — няма какво да се прави.
      if (info.state === 'open') return 'coalesced'

      // Опит, започнал преди по-малко от интервала (от нас или от legacy таймера), не се прекъсва.
      if (info.state === 'connecting' && info.startedAt !== null && current - info.startedAt < minInterval) return 'coalesced'

      // Ограничена честота между изрични опити (не и за собствения график на supervisor-а).
      if (!SCHEDULED_REASONS.has(reason) && lastStartedAt !== null && current - lastStartedAt < minInterval) {
        return info.state === 'connecting' ? 'coalesced' : 'rate_limited'
      }

      deps.cancelPendingReconnect()
      if (info.state === 'connecting') client.abortConnecting(`reconnect_${reason}`)
      lastStartedAt = current
      client.connect()
      if (listeners.size > 0) {
        const epoch = client.getConnectionInfo().epoch
        for (const listener of [...listeners]) {
          try { listener({ reason, epoch }) } catch { /* слушател никога не пречи на свързването */ }
        }
      }
      return 'started'
    },
    epoch: () => deps.getClient().getConnectionInfo().epoch,
    getLastStartedAt: () => lastStartedAt,
  }
}

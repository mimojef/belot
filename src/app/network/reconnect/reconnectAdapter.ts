// ReconnectAdapter — интерфейс и регистър (net-recovery S1Φ; ARCHITECTURE A§6).
//
// Контекстите (лоби, Ludo, бъдещ Domino) се описват пред reconnect слоя чрез адаптер:
// дали участват в момента, какво правят при загуба/възстановяване на транспорта и дали
// има потребителски данни в риск (за ReloadGate). Регистърът НЕ импортира игри и НЕ
// съдържа reconnect логика — в S1Φ няма регистрирани адаптери и решенията са идентични
// на сегашните. Белот и Свара остават на legacy пътя и не се регистрират.
//
// Как се добавя адаптер (напр. Domino): създава се обект с интерфейса по-долу в модула на
// контекста (без импорти от други игри) и се регистрира с `registerAdapter(adapter)` в
// ЕДИН блок в main.ts; върнатата функция го отписва при разрушаване на контекста.

export type LostCause = 'close' | 'abandon' | 'offline' | 'watchdog' | 'unknown'

export type LostInfo = {
  /** Date.now() при откриването на загубата. */
  at: number
  /** Епохата на сокета, който е загубен (TransportControl). */
  epoch: number
  cause: LostCause
}

export type Handshake = {
  clientId: string | null
  serverInstanceId: string | null
  profileId: string | null
  /** Епохата на новия сокет. */
  epoch: number
}

export type AdapterRestoreResult = 'resumed' | 'refused' | 'needsReload'

export interface ReconnectAdapter {
  /** 'lobby' | 'ludo' | … — уникален в регистъра. */
  readonly id: string
  /** Участва ли в момента (напр. има активен мач). */
  isActive(): boolean
  onTransportLost(info: LostInfo): void
  onTransportRestored(handshake: Handshake): Promise<AdapterRestoreResult>
  /** Потребителски данни в риск (за ReloadGate); при изключение се счита за „няма“. */
  isDirty(): boolean
  ui?: { showLost(): void; showRestored(): void }
}

export type ReconnectAdapterRegistry = {
  /** Регистрира адаптер (същото id → замяна). Връща функция за отписване (само ако още е същият обект). */
  register: (adapter: ReconnectAdapter) => () => void
  list: () => ReconnectAdapter[]
  /** Адаптерите, които участват в момента (по реда на регистрация). */
  getActive: () => ReconnectAdapter[]
  /** Поне един активен адаптер има данни в риск. Изключение в адаптер → този адаптер не е „dirty“. */
  isDirty: () => boolean
}

export function createReconnectAdapterRegistry(): ReconnectAdapterRegistry {
  const adapters = new Map<string, ReconnectAdapter>()

  function safe(read: () => boolean): boolean {
    try {
      return read()
    } catch {
      return false
    }
  }

  return {
    register(adapter) {
      adapters.set(adapter.id, adapter)
      return () => {
        if (adapters.get(adapter.id) === adapter) adapters.delete(adapter.id)
      }
    },
    list: () => [...adapters.values()],
    getActive: () => [...adapters.values()].filter((adapter) => safe(() => adapter.isActive())),
    isDirty() {
      for (const adapter of adapters.values()) {
        if (safe(() => adapter.isActive()) && safe(() => adapter.isDirty())) return true
      }
      return false
    },
  }
}

/** Регистърът на приложението. */
export const reconnectAdapters: ReconnectAdapterRegistry = createReconnectAdapterRegistry()

export function registerAdapter(adapter: ReconnectAdapter): () => void {
  return reconnectAdapters.register(adapter)
}

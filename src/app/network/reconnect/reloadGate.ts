// ReloadGate-core — единствената точка към `location.replace` за принудителното
// презареждане на лобито (net-recovery S1Φ; ARCHITECTURE A§3, фаза P0).
//
// P0 (тази версия): ПОВЕДЕНИЕТО Е ИДЕНТИЧНО на досегашния forceOfflineLobbyReload —
// single-flight, изчистване на navigation кеша, пауза 300 ms, `location.replace(url)`.
// Единствената разлика: към адреса се ДОБАВЯТ полета (ctx, hid, conn, trg, dirty, tabs) —
// само изброявания и ограничени числа, без лични данни. Префиксът на адреса
// (`/lobby?offlineReload=…&via=…[&reason=…]`) е непроменен.
//
// Куките за политика (dirty, loop guard, lease, отлагане — S2А) са налични през `policy`,
// но в P0 политиката позволява всичко. Белот и Свара нямат регистрирани доставчици на
// dirty → `reload`, както сега.

import type { OfflineReloadDetail, OfflineReloadVia } from '../socketReconnectPolicy'

export type ReloadContextId = 'lobby' | 'ludo' | 'belot' | 'svara' | 'none'
export type ReloadConnState = 'c' | 'o' | 'x'
export type ReloadTrigger = 'close' | 'open' | 'health' | 'online' | 'click' | 'sync' | 'timer' | 'unknown'
export type ReloadTabs = 1 | 2 | 3

export type ReloadFields = {
  ctx: ReloadContextId
  /** Секунди със скрита страница в прозореца на прекъсването. */
  hid: number
  conn: ReloadConnState
  trg: ReloadTrigger
  dirty: 0 | 1
  tabs: ReloadTabs
}

export type ReloadOutcome = 'reload' | 'deferred' | 'suppressed' | 'blocked'

export type ReloadPolicyInput = { via: OfflineReloadVia; fields: ReloadFields }

/** Кука за S2А (dirty проверка, loop guard, lease). В P0 — позволява всичко. */
export type ReloadPolicy = { decide: (input: ReloadPolicyInput) => ReloadOutcome }

export const ALLOW_ALL_RELOAD_POLICY: ReloadPolicy = { decide: () => 'reload' }

export const RELOAD_NAVIGATION_DELAY_MS = 300
export const RELOAD_MAX_HIDDEN_SECONDS = 86_400

const CONTEXTS: readonly ReloadContextId[] = ['lobby', 'ludo', 'belot', 'svara', 'none']
const CONN_STATES: readonly ReloadConnState[] = ['c', 'o', 'x']
const TRIGGERS: readonly ReloadTrigger[] = ['close', 'open', 'health', 'online', 'click', 'sync', 'timer', 'unknown']

/** Какво е задействало решението — определя се от причината, без промени по местата на извикване. */
export const RELOAD_TRIGGER_BY_VIA: Readonly<Record<OfflineReloadVia, ReloadTrigger>> = {
  ws: 'open', // forced-lobby-reload при отваряне на сокета след прекъсване
  health: 'health',
  online: 'online',
  retry: 'click',
  restart: 'sync',
  stale: 'sync',
  session: 'sync',
  sync: 'sync',
  offline_page: 'unknown',
}

export const DEFAULT_RELOAD_FIELDS: ReloadFields = { ctx: 'none', hid: 0, conn: 'x', trg: 'unknown', dirty: 0, tabs: 1 }

/** Привежда към допустимите стойности (изброявания/ограничени числа) — URL полетата са безопасни по конструкция. */
export function sanitizeReloadFields(fields: Partial<ReloadFields> | null | undefined): ReloadFields {
  const input = fields ?? {}
  const hid = typeof input.hid === 'number' && Number.isFinite(input.hid) ? Math.min(RELOAD_MAX_HIDDEN_SECONDS, Math.max(0, Math.round(input.hid))) : 0
  const tabs = typeof input.tabs === 'number' && Number.isFinite(input.tabs) ? Math.min(3, Math.max(1, Math.round(input.tabs))) : 1
  return {
    ctx: input.ctx !== undefined && CONTEXTS.includes(input.ctx) ? input.ctx : 'none',
    hid,
    conn: input.conn !== undefined && CONN_STATES.includes(input.conn) ? input.conn : 'x',
    trg: input.trg !== undefined && TRIGGERS.includes(input.trg) ? input.trg : 'unknown',
    dirty: input.dirty === 1 ? 1 : 0,
    tabs: tabs as ReloadTabs,
  }
}

/** Добавя полетата в края на адреса — префиксът остава непроменен. */
export function appendReloadFields(url: string, fields: ReloadFields): string {
  return `${url}&ctx=${fields.ctx}&hid=${fields.hid}&conn=${fields.conn}&trg=${fields.trg}&dirty=${fields.dirty}&tabs=${fields.tabs}`
}

export type ReloadGateDeps = {
  now: () => number
  /** buildOfflineReloadUrl (подава се отвън — модулът остава чист). */
  buildUrl: (now: number, via: OfflineReloadVia, detail?: OfflineReloadDetail) => string
  /** Изчиства navigation кеша; null — няма Cache API (навигация без изчакване). */
  clearNavigationCache: () => Promise<unknown> | null
  navigate: (url: string) => void
  setTimeout: (callback: () => void, delayMs: number) => unknown
  isPageUnloading: () => boolean
  /** Само изброявания/числа; изключение → стойности по подразбиране. */
  getFields?: (via: OfflineReloadVia) => Partial<ReloadFields>
  policy?: ReloadPolicy
  /** Наблюдаемост (телеметрия): вика се с решението; изключение се гълта. */
  onDecision?: (event: { via: OfflineReloadVia; outcome: ReloadOutcome; fields: ReloadFields }) => void
}

export type ReloadGate = {
  request: (via: OfflineReloadVia, detail?: OfflineReloadDetail) => { outcome: ReloadOutcome }
  /** true след първото прието решение 'reload' (single-flight). */
  isScheduled: () => boolean
}

export function createReloadGate(deps: ReloadGateDeps): ReloadGate {
  const policy = deps.policy ?? ALLOW_ALL_RELOAD_POLICY
  let scheduled = false

  function collectFields(via: OfflineReloadVia): ReloadFields {
    let raw: Partial<ReloadFields> | undefined
    try {
      raw = deps.getFields?.(via)
    } catch {
      raw = undefined
    }
    return sanitizeReloadFields({ trg: RELOAD_TRIGGER_BY_VIA[via], ...raw })
  }

  function notify(via: OfflineReloadVia, outcome: ReloadOutcome, fields: ReloadFields): void {
    try {
      deps.onDecision?.({ via, outcome, fields })
    } catch {
      // Наблюдаемостта никога не пречи на решението.
    }
  }

  return {
    request(via, detail) {
      // Single-flight и „страницата си отива“ — както досегашното (offlineLobbyReloadScheduled / isPageUnloading).
      if (scheduled || deps.isPageUnloading()) return { outcome: 'suppressed' }

      const fields = collectFields(via)
      let outcome: ReloadOutcome
      try {
        outcome = policy.decide({ via, fields })
      } catch {
        outcome = 'reload' // политиката не бива да блокира безопасния път
      }
      if (outcome !== 'reload') {
        notify(via, outcome, fields)
        return { outcome }
      }

      scheduled = true
      notify(via, 'reload', fields)

      const navigateToFreshLobby = (): void => {
        deps.setTimeout(() => {
          deps.navigate(appendReloadFields(deps.buildUrl(deps.now(), via, detail), fields))
        }, RELOAD_NAVIGATION_DELAY_MS)
      }

      const clearing = deps.clearNavigationCache()
      if (clearing !== null) {
        void clearing.finally(navigateToFreshLobby).catch(() => {})
      } else {
        navigateToFreshLobby()
      }
      return { outcome: 'reload' }
    },
    isScheduled: () => scheduled,
  }
}

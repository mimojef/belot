// ReloadGate — единствената точка към `location.replace` за принудителното
// презареждане на лобито (net-recovery; ARCHITECTURE A§3).
//
// P0 (S1Φ, и сега при изключен флаг `reloadPolicy`): ПОВЕДЕНИЕТО Е ИДЕНТИЧНО на досегашния
// forceOfflineLobbyReload — single-flight, изчистване на navigation кеша, пауза 300 ms,
// `location.replace(url)`. Единствената разлика: към адреса се ДОБАВЯТ полета (ctx, hid, conn,
// trg, dirty, tabs) — само изброявания и ограничени числа, без лични данни.
//
// P1 (S2А, флаг `reloadPolicy`): същата кука за политика (`policy`) вече може да:
//   • ОТЛОЖИ решението (`deferred`) — запомня се ЕДНО чакащо решение (последното печели);
//     преглежда се наново само по събития (`reevaluate`: скрита страница, изтекъл lease) —
//     без постоянен таймер; най-много един еднократен таймер, само докато има отложено решение;
//   • СПРЕ решението (`suppressed`/`blocked`) — не се опашка;
//   • потвърди ПОСЛЕДНИЯ момент (`confirm`) — напр. друг таб е взел lease → reload се отказва и
//     решението се връща в отложено;
//   • отчете ДЕЙСТВИТЕЛНО задействания reload (`onTriggered`) — вика се непосредствено преди навигацията.
// Преди изпълнение на отложен reload причината се проверява отново (`getReasonEpoch` /
// `isReasonCurrent`): ако връзката/състоянието вече са възстановени по друг път, reload не се прави.
//
// Белот и Свара нямат регистрирани доставчици на dirty → политиката връща `reload`, както сега.

import type { OfflineReloadDetail, OfflineReloadVia } from '../socketReconnectPolicy'

export type ReloadContextId = 'lobby' | 'ludo' | 'belot' | 'svara' | 'domino' | 'none'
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

/** Защо решението е отложено: потребителски данни в риск или друг таб вече е презаредил (lease). */
export type ReloadDeferReason = 'dirty' | 'lease'

/** Богато решение на политиката; обикновен `ReloadOutcome` (низ) остава допустим. */
export type ReloadDecision = {
  outcome: ReloadOutcome
  /** Само при `deferred`. */
  defer?: ReloadDeferReason
  /** Само при `deferred`: след колко ms да се прегледа наново (еднократен таймер); липсва → само по събития. */
  recheckInMs?: number
}

export type ReloadPolicyInput = {
  via: OfflineReloadVia
  fields: ReloadFields
  /** 'request' — ново решение; 'deferred' — повторен преглед на отложено решение. */
  mode?: 'request' | 'deferred'
  /** Скрита ли е страницата в момента (само за преглед на отложено решение). */
  hidden?: boolean
  /** Причината, заради която е било отложено при предишния преглед (само mode 'deferred'). */
  deferredFor?: ReloadDeferReason | null
}

/** Кука за политика (S2А). Без `confirm`/`onTriggered` — точно P0. */
export type ReloadPolicy = {
  decide: (input: ReloadPolicyInput) => ReloadOutcome | ReloadDecision
  /**
   * Последна проверка непосредствено преди навигацията (след изчистване на кеша и паузата).
   * false → reload се отказва и решението се връща в отложено. Може да е асинхронна (Web Locks).
   * Получава същия обект `input`, с който е взето положително решение.
   */
  confirm?: (input: ReloadPolicyInput) => boolean | Promise<boolean>
  /** Навигацията тръгва реално (след `confirm`) — единственото място, където се броят автоматичните reload-и. */
  onTriggered?: (input: ReloadPolicyInput) => void
}

export const ALLOW_ALL_RELOAD_POLICY: ReloadPolicy = { decide: () => 'reload' }

export const RELOAD_NAVIGATION_DELAY_MS = 300
export const RELOAD_MAX_HIDDEN_SECONDS = 86_400
/** Горна граница на еднократния таймер за преглед на отложено решение (lease е ≤60 s). */
export const RELOAD_RECHECK_MAX_MS = 70_000
/** Най-дълго чакане на асинхронното потвърждение (`confirm`) преди навигацията; след него reload се отказва. */
export const RELOAD_CONFIRM_TIMEOUT_MS = 3_000

const CONTEXTS: readonly ReloadContextId[] = ['lobby', 'ludo', 'belot', 'svara', 'domino', 'none']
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
  user_confirmed: 'click',
  pwa_update: 'unknown',
  chunk_failure: 'unknown',
}

/**
 * S2В: причини, при които страницата се презарежда на ТЕКУЩИЯ адрес (както `location.reload()`), а не към
 * /lobby?offlineReload=… — потребителят остава там, където е бил (игра, публична страница, стая). Към адреса не се
 * добавят полета. Не се броят в лоби/Ludo броячите на reload-и (те са KPI на прекъсванията, не на обновяванията).
 */
export function isCurrentUrlReload(via: OfflineReloadVia): boolean {
  return via === 'pwa_update' || via === 'chunk_failure'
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
  /** S2В: презареждане на текущия адрес за `pwa_update`/`chunk_failure` (`location.reload()`). Липсва → `navigate(buildUrl(...))`. */
  reloadCurrent?: () => void
  setTimeout: (callback: () => void, delayMs: number) => unknown
  isPageUnloading: () => boolean
  /** Само изброявания/числа; изключение → стойности по подразбиране. */
  getFields?: (via: OfflineReloadVia) => Partial<ReloadFields>
  policy?: ReloadPolicy
  /** Наблюдаемост (телеметрия): вика се с решението; изключение се гълта. */
  onDecision?: (event: { via: OfflineReloadVia; outcome: ReloadOutcome; fields: ReloadFields }) => void
  /** S2А: скрита ли е страницата (за прегледа на отложено решение). Липсва → не е скрита. */
  isHidden?: () => boolean
  /** S2А: „епоха“ на причината — промяна от заявката до прегледа значи, че състоянието е възстановено по друг път. */
  getReasonEpoch?: (via: OfflineReloadVia) => number
  /** S2А: все още ли е актуална причината (напр. още има неразрешено прекъсване). Липсва/изключение → актуална. */
  isReasonCurrent?: (via: OfflineReloadVia, detail: OfflineReloadDetail | undefined) => boolean
  /** S2А: вика се синхронно при положително решение, преди изчистването на кеша (напр. запис на чернови). Изключение се гълта. */
  beforeReload?: (via: OfflineReloadVia, fields: ReloadFields) => void
  /** S2А: `confirm` отказа навигацията (друг таб) → страницата остава; извикващият сваля вдигнатите си флагове. */
  onAborted?: (via: OfflineReloadVia) => void
  /** S2А: чакащото отложено решение се появи/изчезна (за визуализация). Изключение се гълта. */
  onPendingChange?: (pending: ReloadPendingInfo | null) => void
}

export type ReloadPendingInfo = { via: OfflineReloadVia; since: number; deferredFor: ReloadDeferReason | null }

export type ReloadGate = {
  request: (via: OfflineReloadVia, detail?: OfflineReloadDetail) => { outcome: ReloadOutcome }
  /** true след първото прието решение 'reload' (single-flight). */
  isScheduled: () => boolean
  /**
   * S2А: преглед на отложеното решение по събитие (скрита страница, изтекъл lease). Без чакащо решение — no-op.
   * Причината се проверява наново; неактуална → решението се отхвърля без reload.
   */
  reevaluate: (trigger: 'visibility' | 'timer' | 'manual') => void
  /** S2А: чакащото отложено решение (само за четене). */
  getPending: () => ReloadPendingInfo | null
  /** S2А: отхвърля чакащото решение. */
  cancelPending: () => void
}

type Pending = { via: OfflineReloadVia; detail: OfflineReloadDetail | undefined; epoch: number; since: number; deferredFor: ReloadDeferReason | null }

function normalizeDecision(value: ReloadOutcome | ReloadDecision): ReloadDecision {
  return typeof value === 'string' ? { outcome: value } : value
}

export function createReloadGate(deps: ReloadGateDeps): ReloadGate {
  const policy = deps.policy ?? ALLOW_ALL_RELOAD_POLICY
  let scheduled = false
  let pending: Pending | null = null
  // Всяка промяна на чакащото решение обезсилва предишния еднократен таймер (без clearTimeout).
  let recheckToken = 0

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

  function safeHidden(): boolean {
    try {
      return deps.isHidden?.() === true
    } catch {
      return false
    }
  }

  function safeEpoch(via: OfflineReloadVia): number {
    try {
      return deps.getReasonEpoch?.(via) ?? 0
    } catch {
      return 0
    }
  }

  function setPending(next: Pending | null): void {
    pending = next
    recheckToken += 1
    try {
      deps.onPendingChange?.(next === null ? null : { via: next.via, since: next.since, deferredFor: next.deferredFor })
    } catch {
      // Визуализацията никога не пречи на решението.
    }
  }

  function armRecheck(delayMs: number | undefined): void {
    if (delayMs === undefined || !Number.isFinite(delayMs)) return
    const token = recheckToken
    const bounded = Math.min(RELOAD_RECHECK_MAX_MS, Math.max(0, Math.round(delayMs)))
    deps.setTimeout(() => {
      if (token === recheckToken) reevaluate('timer')
    }, bounded)
  }

  function commit(via: OfflineReloadVia, detail: OfflineReloadDetail | undefined, fields: ReloadFields, input: ReloadPolicyInput): void {
    scheduled = true
    try {
      deps.beforeReload?.(via, fields)
    } catch {
      // Записът на чернови е по възможност — никога не спира reload-а.
    }

    // Отчита се САМО реално задействаният reload — непосредствено преди навигацията (не заявките, отложените, спрените или
    // отказаните в последния момент). Телеметрията и loop guard следват едно и също правило.
    const go = (): void => {
      notify(via, 'reload', fields)
      try {
        policy.onTriggered?.(input)
      } catch {
        // Броенето не пречи на навигацията.
      }
      if (isCurrentUrlReload(via) && deps.reloadCurrent !== undefined) {
        deps.reloadCurrent()
        return
      }
      deps.navigate(appendReloadFields(deps.buildUrl(deps.now(), via, detail), fields))
    }

    const finalize = (): void => {
      if (policy.confirm === undefined) {
        go()
        return
      }
      let verdict: boolean | Promise<boolean>
      try {
        verdict = policy.confirm(input)
      } catch {
        verdict = true // политиката не бива да блокира безопасния път
      }
      let settled = false
      const settle = (ok: boolean): void => {
        if (settled) return
        settled = true
        if (ok) {
          go()
          return
        }
        // Друг таб е поел reload-а: тук нищо не се презарежда; решението се връща в отложено.
        scheduled = false
        try {
          deps.onAborted?.(via)
        } catch {
          // без значение
        }
        run(via, detail, 'deferred', { via, detail, epoch: safeEpoch(via), since: deps.now(), deferredFor: 'lease' })
      }
      if (typeof verdict === 'boolean') {
        settle(verdict)
        return
      }
      verdict.then(settle, () => settle(true))
      // Потвърждение, което не се връща (заключване, което не се освобождава), не бива да държи single-flight завинаги
      // (иначе и „Презареди страницата“ би било спряно): след срока решението се връща в отложено.
      deps.setTimeout(() => settle(false), RELOAD_CONFIRM_TIMEOUT_MS)
    }

    const navigateToFreshLobby = (): void => {
      deps.setTimeout(finalize, RELOAD_NAVIGATION_DELAY_MS)
    }

    const clearing = deps.clearNavigationCache()
    if (clearing !== null) {
      void clearing.finally(navigateToFreshLobby).catch(() => {})
    } else {
      navigateToFreshLobby()
    }
  }

  /** Едно решение (ново или повторен преглед). Връща резултата; страничните ефекти са вътре. */
  function run(via: OfflineReloadVia, detail: OfflineReloadDetail | undefined, mode: 'request' | 'deferred', previous: Pending | null): ReloadOutcome {
    const fields = collectFields(via)
    const input: ReloadPolicyInput = { via, fields, mode, hidden: safeHidden(), deferredFor: previous?.deferredFor ?? null }
    let decision: ReloadDecision
    try {
      decision = normalizeDecision(policy.decide(input))
    } catch {
      decision = { outcome: 'reload' } // политиката не бива да блокира безопасния път
    }

    if (decision.outcome === 'reload') {
      if (pending !== null) setPending(null)
      commit(via, detail, fields, input)
      return 'reload'
    }

    if (decision.outcome === 'deferred') {
      setPending({ via, detail, epoch: previous?.epoch ?? safeEpoch(via), since: previous?.since ?? deps.now(), deferredFor: decision.defer ?? null })
      armRecheck(decision.recheckInMs)
    } else if (pending !== null) {
      setPending(null) // спряно/блокирано — не се опашка
    }
    notify(via, decision.outcome, fields)
    return decision.outcome
  }

  function reevaluate(_trigger: 'visibility' | 'timer' | 'manual'): void {
    const current = pending
    if (current === null || scheduled || deps.isPageUnloading()) return
    let stillCurrent = safeEpoch(current.via) === current.epoch
    if (stillCurrent) {
      try {
        stillCurrent = deps.isReasonCurrent?.(current.via, current.detail) !== false
      } catch {
        stillCurrent = true
      }
    }
    if (!stillCurrent) {
      // Връзката/състоянието са възстановени по друг път — повече нищо за презареждане.
      setPending(null)
      notify(current.via, 'blocked', collectFields(current.via))
      return
    }
    run(current.via, current.detail, 'deferred', current)
  }

  return {
    request(via, detail) {
      // Single-flight и „страницата си отива“ — както досегашното (offlineLobbyReloadScheduled / isPageUnloading).
      if (scheduled || deps.isPageUnloading()) return { outcome: 'suppressed' }
      return { outcome: run(via, detail, 'request', null) }
    },
    isScheduled: () => scheduled,
    reevaluate,
    getPending: () => (pending === null ? null : { via: pending.via, since: pending.since, deferredFor: pending.deferredFor }),
    cancelPending() {
      if (pending !== null) setPending(null)
    },
  }
}

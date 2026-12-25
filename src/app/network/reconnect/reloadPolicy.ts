// ReloadGate P1 — политика на автоматичните reload-и (net-recovery S2А; ARCHITECTURE A§3).
//
// Включва се от флага `reloadPolicy` (клас B — моментален; по подразбиране ИЗКЛЮЧЕН). При изключен
// флаг `decide()` винаги връща 'reload' и политиката не докосва хранилища — досегашното (P0) поведение.
//
// Правила при включен флаг, по ред:
//   1. `user_confirmed` (изрично натиснато „Презареди страницата“) → reload. Не се спира от dirty,
//      loop guard или lease и НЕ се брои (не е автоматичен).
//   2. Изключени причини: `restart`, `session` (смяна на процеса/сесията — непроменени) → reload.
//   3. Контекст Белот/Свара (нямат доставчици) → reload, както досега.
//   4. Loop guard: ≥3 задействани автоматични reload-а за 10 мин → `suppressed` (не се опашка; ръчен избор).
//   5. Dirty (чернова, фокусиран composer, активен Ludo мач, чакалня на частна маса, активен глас) →
//      `deferred`; прегледът на отложеното решение изисква чист момент: нищо dirty И скрита страница.
//   6. Lease: най-много 1 автоматичен reload в минута за origin; отказ → `deferred` (еднократен преглед
//      при изтичането). При преглед на отложено решение, отложено заради lease, скритата страница не се изисква.
// S2В (флаг `pwaSafe`, клас B, независим от `reloadPolicy`) — `pwa_update` и `chunk_failure` (презареждане на ТЕКУЩИЯ адрес):
//   • флагът изключен → reload (досегашното `window.location.reload()`);
//   • loop guard (общият: 3/10 мин) → `suppressed`; `chunk_failure` още: най-много 1 за 10 мин и fail-closed без хранилище;
//   • данни/дейност в риск → `deferred` до чист момент (нищо в риск И скрита страница): активна Белот/Свара игра
//     (за разлика от причините на лобито, където играта е изключена от политиката), неизпратена чернова, фокусиран composer,
//     мач на „Човече“, чакалня на частна маса, глас, търсене/покани, неготово зареждане/връзка (виж `pwa.isUnsafe`);
//   • БЕЗ lease: презареждането на статичните файлове в няколко таба не товари сървъра (lease е срещу буря от reconnect-и).
// `confirm` (последна проверка преди навигацията) и `onTriggered` (брой на действително задействаните)
// действат само за решения, взети при включен флаг и с взет lease.

import type { OfflineReloadVia } from '../socketReconnectPolicy'
import { isCurrentUrlReload, type ReloadDecision, type ReloadPolicy, type ReloadPolicyInput } from './reloadGate'
import type { ReloadDirtyRegistry } from './reloadDirtyProviders'
import type { ReloadLease } from './reloadLease'
import type { ReloadLoopGuard } from './reloadLoopGuard'

/** Причини, които политиката никога не пипа (поведението им е непроменено от програмата). */
export const RELOAD_POLICY_EXEMPT_VIA: ReadonlySet<OfflineReloadVia> = new Set<OfflineReloadVia>(['restart', 'session', 'offline_page'])

/** S2В: зависимости на правилата за `pwa_update`/`chunk_failure`. Липсват → тези причини винаги се презареждат (като при изключен флаг). */
export type PwaPolicyDeps = {
  /** Флагът `pwaSafe` (клас B — чете се при всяко решение). */
  isEnabled: () => boolean
  /** Състоянието е небезопасно за reload по тази причина (виж main.ts: игра, търсене, покани, зареждане, връзка). */
  isUnsafe: (via: OfflineReloadVia) => boolean
  /** `chunk_failure`: най-много 1 reload за 10 мин, fail-closed (отделен журнал от общия). */
  chunkGuard: ReloadLoopGuard
}

export type ReloadPolicyDeps = {
  /** Флагът `reloadPolicy` (клас B — чете се при всяко решение). */
  isEnabled: () => boolean
  dirty: ReloadDirtyRegistry
  loopGuard: ReloadLoopGuard
  lease: ReloadLease
  pwa?: PwaPolicyDeps
}

export function createReloadPolicy(deps: ReloadPolicyDeps): ReloadPolicy {
  // Решенията, за които е взет lease (само за тях има confirm/onTriggered) — по обект, не по причина.
  const claimed = new WeakSet<ReloadPolicyInput>()
  // S2В: решенията `pwa_update`/`chunk_failure`, взети при включен `pwaSafe` — само те се броят като автоматичен reload.
  const pwaCounted = new WeakSet<ReloadPolicyInput>()

  function decidePwa(input: ReloadPolicyInput, pwa: PwaPolicyDeps): ReloadDecision {
    if (!pwa.isEnabled()) return { outcome: 'reload' }
    if (deps.loopGuard.isTripped()) return { outcome: 'suppressed' }
    if (input.via === 'chunk_failure' && pwa.chunkGuard.isTripped()) return { outcome: 'suppressed' }

    const gameContext = input.fields.ctx === 'belot' || input.fields.ctx === 'svara' || input.fields.ctx === 'domino'
    if (gameContext || deps.dirty.isDirty() || pwa.isUnsafe(input.via)) return { outcome: 'deferred', defer: 'dirty' }
    // Отложено заради риск: чистият момент изисква и скрита страница (докато потребителят гледа, не се презарежда).
    if (input.mode === 'deferred' && input.deferredFor === 'dirty' && input.hidden !== true) return { outcome: 'deferred', defer: 'dirty' }

    pwaCounted.add(input)
    return { outcome: 'reload' }
  }

  function decide(input: ReloadPolicyInput): ReloadDecision {
    // S2В: презареждането на текущия адрес се урежда от `pwaSafe`, независимо от `reloadPolicy`.
    if (isCurrentUrlReload(input.via)) return deps.pwa === undefined ? { outcome: 'reload' } : decidePwa(input, deps.pwa)
    if (!deps.isEnabled()) return { outcome: 'reload' }
    if (input.via === 'user_confirmed') return { outcome: 'reload' }
    if (RELOAD_POLICY_EXEMPT_VIA.has(input.via)) return { outcome: 'reload' }
    if (input.fields.ctx === 'belot' || input.fields.ctx === 'svara' || input.fields.ctx === 'domino') return { outcome: 'reload' }

    if (deps.loopGuard.isTripped()) return { outcome: 'suppressed' }

    if (deps.dirty.isDirty()) return { outcome: 'deferred', defer: 'dirty' }
    // Отложено заради dirty: чистият момент изисква и скрита страница (докато потребителят гледа, не се презарежда).
    if (input.mode === 'deferred' && input.deferredFor === 'dirty' && input.hidden !== true) return { outcome: 'deferred', defer: 'dirty' }

    const claim = deps.lease.tryClaim()
    if (!claim.granted) return { outcome: 'deferred', defer: 'lease', recheckInMs: claim.retryInMs }
    claimed.add(input)
    return { outcome: 'reload' }
  }

  return {
    decide,
    confirm(input) {
      if (!claimed.has(input)) return true
      return deps.lease.commit()
    },
    onTriggered(input) {
      if (claimed.has(input)) deps.loopGuard.record()
      if (pwaCounted.has(input)) {
        deps.loopGuard.record()
        if (input.via === 'chunk_failure') deps.pwa?.chunkGuard.record()
      }
    },
  }
}

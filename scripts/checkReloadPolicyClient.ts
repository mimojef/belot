/**
 * checkReloadPolicyClient.ts — S2А (net-recovery): ReloadGate P1 — чисти проверки (виртуален часовник, без браузър).
 *
 *  [P1]  T-RP9  флаг `reloadPolicy` изключен: ГОЛДЪН — същите стъпки/време/адрес като досегашния reload за всяка причина; нито едно докосване на хранилище
 *  [P2]  T-RP5  `user_confirmed`: не се спира от dirty, loop guard или lease; не се брои; чернова се записва преди навигацията; адресът носи via=user_confirmed
 *  [P3]  T-RP6  изключения: restart/session и контекст Белот/Свара → reload дори при dirty + изчерпан loop guard + зает lease
 *  [P4]  T-RP1  dirty: всеки от петте доставчика поотделно отлага автоматичен reload (всяка автоматична причина); счупен доставчик не блокира
 *  [P5]  T-RP4/7 отлагане: чист момент = нищо dirty И скрита страница; без постоянен таймер; страница, скрита още при заявката → reload веднага
 *  [P6]  T-RP8  повторна проверка на причината: променена епоха / неактуална причина → без reload; „връзката е възстановена“ → без reload
 *  [P7]  T-RP2  loop guard: 3 ЗАДЕЙСТВАНИ автоматични reload-а за 10 мин; не броят заявките, отложените, спрените, отказаните и single-flight; оцелява „reload“ на таба
 *  [P8]  T-RP3  lease между табове: два таба с ОТЛОЖЕНО разпространение на записите и Web Locks — точно един reload; без Web Locks — пак един; наивното четене/писане би дало два
 *  [P9]  T-RP3  lease на ниво gate: победеният таб не навигира, сваля „насрочен reload“, връща решението в отложено и го прави след изтичането на lease
 *  [P10] T-RC9  състезания: нов request подменя отложеното; reload по време на отложено; страницата си отива; грешка в политиката/доставчик/хранилище
 *  [P12] корекция 1: потвърдена синхронизация (сесия 'same' + лоби синхронизирано) отменя отложения reload и завършва прекъсването без reload; отворен сокет/„reloading“ сами не са основание
 *  [P13] корекция 3: `draftStore.isPersisted` чете обратно (отказан запис, квота, над лимита, друг текст → false) — основание за твърдението „запазено“
 *  [P14] корекция 3: текстът твърди „запазено“ само при потвърден запис; иначе предупреждава или мълчи
 *  [P15] корекции 1–3 статично: повърхности (лента/екран), предикат без „reloading“ и без оферта, лентите с изглед reloadHeld, Белот/Свара непроменени
 *  [P11] статични: без setInterval/постоянен таймер, без импорти от игри, `user_confirmed` на трите бутона, Белот/Свара не викат новите методи, без нови протоколни полета
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkReloadPolicyClient.ts
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { buildOfflineReloadUrl, type OfflineReloadDetail, type OfflineReloadVia } from '../src/app/network/socketReconnectPolicy'
import { RELOAD_NAVIGATION_DELAY_MS, createReloadGate, type ReloadContextId, type ReloadGate, type ReloadPolicy } from '../src/app/network/reconnect/reloadGate'
import { RELOAD_DIRTY_PROVIDER_IDS, createReloadDirtyRegistry, isEditableTextFocused, type ReloadDirtyProviderId } from '../src/app/network/reconnect/reloadDirtyProviders'
import { RELOAD_LOOP_MAX, RELOAD_LOOP_STORAGE_KEY, RELOAD_LOOP_WINDOW_MS, createReloadLoopGuard } from '../src/app/network/reconnect/reloadLoopGuard'
import { RELOAD_CLAIM_TTL_MS, RELOAD_LEASE_KEY, RELOAD_LEASE_LOCK_TIMEOUT_MS, RELOAD_LEASE_MS, createReloadLease, type LeaseLocks } from '../src/app/network/reconnect/reloadLease'
import { RELOAD_POLICY_EXEMPT_VIA, createReloadPolicy } from '../src/app/network/reconnect/reloadPolicy'
import { createLobbySoftReconnect, type LobbySoftReconnectDeps, type SoftReconnectSessionCheck } from '../src/app/network/createLobbySoftReconnect'
import { SOFT_RECONNECT_MAX_OUTAGE_MS } from '../src/app/network/socketReconnectPolicy'
import { createDraftStore, DRAFT_MAX_ENTRY_BYTES, LOBBY_DRAFT_ID, type DraftStorage } from '../src/app/drafts/draftStore'
import { RELOAD_HELD_TEXT, describeReloadHeld } from '../src/app/network/reconnect/reloadHeldText'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}:`, error instanceof Error ? error.message.slice(0, 900) : error) }
}
const root = process.cwd()
console.log('\ncheckReloadPolicyClient\n')

// ─── Виртуална среда ──────────────────────────────────────────────────────────
const START = 1_800_000_000_000
type Clock = { now: number; timers: Array<{ at: number; fn: () => void }> }
const newClock = (): Clock => ({ now: START, timers: [] })
async function drain(): Promise<void> { for (let i = 0; i < 40; i++) await Promise.resolve() }
/** Пуска таймерите до момента `until` (включително), в ред на срока. */
async function advance(clock: Clock, ms: number): Promise<void> {
  const until = clock.now + ms
  await drain()
  for (;;) {
    clock.timers.sort((a, b) => a.at - b.at)
    const next = clock.timers[0]
    if (next === undefined || next.at > until) break
    clock.timers.shift()
    clock.now = Math.max(clock.now, next.at)
    next.fn()
    await drain()
  }
  clock.now = until
  await drain()
}

type MemStorage = { data: Map<string, string>; reads: number; writes: number; getItem: (k: string) => string | null; setItem: (k: string, v: string) => void }
function memStorage(initial: Record<string, string> = {}): MemStorage {
  const data = new Map(Object.entries(initial))
  const storage: MemStorage = {
    data, reads: 0, writes: 0,
    getItem(k) { storage.reads++; return data.get(k) ?? null },
    setItem(k, v) { storage.writes++; data.set(k, v) },
  }
  return storage
}

/** Подменени Web Locks: един глобален мютекс с опашка (като `navigator.locks.request` без `ifAvailable`); следи максималната едновременност. */
function fakeLocks(): LeaseLocks & { grants: number; maxConcurrent: number } {
  const state = { held: 0, grants: 0, maxConcurrent: 0 }
  let tail: Promise<unknown> = Promise.resolve()
  return Object.assign(state, {
    request(_name: string, _options: { mode: 'exclusive'; ifAvailable?: boolean }, callback: (lock: unknown) => unknown): Promise<unknown> {
      const run = async (): Promise<unknown> => {
        state.held++; state.grants++; state.maxConcurrent = Math.max(state.maxConcurrent, state.held)
        try { await Promise.resolve(); return await callback({ name: 'lock' }) } finally { state.held-- }
      }
      const result = tail.then(run)
      tail = result.catch(() => undefined)
      return result
    },
  })
}

/** „Браузър“ с общо хранилище и кеш по таб; разпространението на записите между табовете се контролира (lag). */
function browserSim() {
  // Глобалните записи са напълно наредени (seq); изгледът на таба приема отдалечен запис само ако е по-нов от неговия.
  type Entry = { v: string; seq: number }
  const global = new Map<string, Entry>()
  type View = { cache: Map<string, Entry>; queue: Array<[string, Entry]> }
  const views: View[] = []
  let seq = 0
  const apply = (view: View, key: string, entry: Entry): void => {
    const current = view.cache.get(key)
    if (current === undefined || entry.seq > current.seq) view.cache.set(key, entry)
  }
  const sim = {
    lag: false,
    tab() {
      const view: View = { cache: new Map(global), queue: [] }
      views.push(view)
      return {
        getItem: (k: string): string | null => view.cache.get(k)?.v ?? null,
        setItem: (k: string, v: string): void => {
          const entry: Entry = { v, seq: ++seq }
          view.cache.set(k, entry)
          global.set(k, entry)
          for (const other of views) {
            if (other === view) continue
            if (sim.lag) other.queue.push([k, entry])
            else apply(other, k, entry)
          }
        },
      }
    },
    deliver() { for (const view of views) { for (const [k, entry] of view.queue) apply(view, k, entry); view.queue.length = 0 } },
    raw: (k: string) => global.get(k)?.v ?? null,
  }
  return sim
}

type Stack = {
  gate: ReloadGate
  clock: Clock
  navigations: string[]
  decisions: string[]
  aborted: number
  saved: number
  pendingChanges: Array<string | null>
  dirty: ReturnType<typeof createReloadDirtyRegistry>
  dirtyState: Record<ReloadDirtyProviderId, boolean>
  guardStorage: MemStorage
  guard: ReturnType<typeof createReloadLoopGuard>
  lease: ReturnType<typeof createReloadLease>
  state: { enabled: boolean; ctx: ReloadContextId; hidden: boolean; epoch: number; current: boolean; unloading: boolean }
  policy: ReloadPolicy
  localStorage: { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void }
}
function makeStack(options: { clock?: Clock; id?: string; localStorage?: Stack['localStorage']; locks?: LeaseLocks | null; guardStorage?: MemStorage; cache?: boolean } = {}): Stack {
  const clock = options.clock ?? newClock()
  const localStorage = options.localStorage ?? memStorage()
  const guardStorage = options.guardStorage ?? memStorage()
  const state: Stack['state'] = { enabled: true, ctx: 'lobby', hidden: false, epoch: 0, current: true, unloading: false }
  const dirtyState: Record<ReloadDirtyProviderId, boolean> = { chat_draft: false, composer_focus: false, ludo_match: false, private_room_waiting: false, voice_active: false }
  const dirty = createReloadDirtyRegistry()
  for (const id of RELOAD_DIRTY_PROVIDER_IDS) dirty.register({ id, isDirty: () => dirtyState[id] })
  const guard = createReloadLoopGuard({ getStorage: () => guardStorage, now: () => clock.now })
  const lease = createReloadLease({ getStorage: () => localStorage, now: () => clock.now, instanceId: options.id ?? 'tab-a', getLocks: () => options.locks ?? null, setTimeout: (fn, ms) => { clock.timers.push({ at: clock.now + ms, fn }); return clock.timers.length } })
  const policy = createReloadPolicy({ isEnabled: () => state.enabled, dirty, loopGuard: guard, lease })
  const stack = { clock, navigations: [] as string[], decisions: [] as string[], aborted: 0, saved: 0, pendingChanges: [] as Array<string | null>, dirty, dirtyState, guardStorage, guard, lease, state, policy, localStorage } as Stack
  stack.gate = createReloadGate({
    now: () => clock.now,
    buildUrl: buildOfflineReloadUrl,
    clearNavigationCache: () => (options.cache === false ? null : Promise.resolve()),
    navigate: (url) => { stack.navigations.push(url) },
    setTimeout: (fn, ms) => { clock.timers.push({ at: clock.now + ms, fn }); return clock.timers.length },
    isPageUnloading: () => state.unloading,
    policy,
    getFields: () => ({ ctx: state.ctx, hid: 0, conn: 'o', dirty: dirty.isDirty() ? 1 : 0, tabs: 1 }),
    onDecision: (e) => { stack.decisions.push(`${e.via}:${e.outcome}`) },
    isHidden: () => state.hidden,
    getReasonEpoch: () => state.epoch,
    isReasonCurrent: () => state.current,
    // както в netRecoveryRuntime: чернови се записват при `user_confirmed` и при включен `reloadPolicy`
    beforeReload: (via) => { if (via === 'user_confirmed' || state.enabled) stack.saved++ },
    onAborted: () => { stack.aborted++ },
    onPendingChange: (pending) => { stack.pendingChanges.push(pending === null ? null : `${pending.via}/${pending.deferredFor}`) },
  })
  return stack
}
const AUTO_VIA: OfflineReloadVia[] = ['ws', 'health', 'online', 'retry', 'stale', 'sync']
const ALL_VIA: OfflineReloadVia[] = ['ws', 'health', 'online', 'retry', 'restart', 'stale', 'session', 'sync', 'offline_page', 'user_confirmed']
const DETAIL: OfflineReloadDetail = { reason: 'resume_timeout', attempt: 3, outageMs: 45_000, code: 'socket_not_open', authCheck: 'http', retries: 2 }
const viaOf = (url: string): string => url.match(/via=([a-z_]+)/)![1]!

// ─── [P1] флаг изключен ──────────────────────────────────────────────────────
await check('[P1] T-RP9 флаг изключен: за ВСЯКА причина — същите стъпки, време и адрес като досегашния reload; хранилищата не се докосват', async () => {
  for (const via of ALL_VIA) {
    for (const detail of [undefined, DETAIL]) {
      for (const cache of [true, false]) {
        const legacy = newClock(); const legacyEvents: string[] = []
        // досегашното (P0): cache → пауза 300 ms → навигация към buildOfflineReloadUrl (без нови полета)
        ;(() => {
          const run = (): void => { legacy.timers.push({ at: legacy.now + 300, fn: () => legacyEvents.push(`replace:${buildOfflineReloadUrl(legacy.now, via, detail)}`) }) }
          if (cache) void Promise.resolve().finally(run); else run()
        })()
        await advance(legacy, 400)

        const stack = makeStack({ cache })
        stack.state.enabled = false
        // и при „всичко dirty + изчерпан loop guard + зает lease“ флагът изключен → reload
        for (const id of RELOAD_DIRTY_PROVIDER_IDS) stack.dirtyState[id] = true
        stack.guardStorage.data.set(RELOAD_LOOP_STORAGE_KEY, JSON.stringify([START - 1000, START - 2000, START - 3000]))
        stack.localStorage.setItem(RELOAD_LEASE_KEY, JSON.stringify({ id: 'other', at: START - 1000, st: 'done' }))
        const guardReads = stack.guardStorage.reads; const guardWrites = stack.guardStorage.writes
        assert.deepEqual(stack.gate.request(via, detail), { outcome: 'reload' }, `${via}`)
        await advance(stack.clock, 400)
        assert.equal(stack.navigations.length, 1, `${via}: точно една навигация`)
        const legacyUrl = legacyEvents[0]!.slice('replace:'.length)
        assert.ok(stack.navigations[0]!.startsWith(legacyUrl), `адресът започва с досегашния (${via})\n  ${legacyUrl}\n  ${stack.navigations[0]}`)
        assert.match(stack.navigations[0]!, /&ctx=lobby&hid=0&conn=o&trg=[a-z]+&dirty=[01]&tabs=1$/)
        assert.equal(viaOf(stack.navigations[0]!), via)
        assert.equal(stack.saved, via === 'user_confirmed' ? 1 : 0, `чернови: само при user_confirmed (${via})`)
        assert.equal(stack.guardStorage.reads, guardReads, 'loop guard не чете при изключен флаг')
        assert.equal(stack.guardStorage.writes, guardWrites, 'loop guard не пише при изключен флаг')
        assert.equal((stack.localStorage as MemStorage).data.get(RELOAD_LEASE_KEY), JSON.stringify({ id: 'other', at: START - 1000, st: 'done' }), 'lease не се пипа')
        assert.equal(stack.gate.getPending(), null)
      }
    }
  }
})

// ─── [P2] user_confirmed ──────────────────────────────────────────────────────
await check('[P2] T-RP5 user_confirmed: не се спира от dirty/loop guard/lease, не се брои, чернова се записва ПРЕДИ навигацията, via=user_confirmed', async () => {
  const stack = makeStack()
  for (const id of RELOAD_DIRTY_PROVIDER_IDS) stack.dirtyState[id] = true
  stack.guardStorage.data.set(RELOAD_LOOP_STORAGE_KEY, JSON.stringify([START - 1000, START - 2000, START - 3000]))
  stack.localStorage.setItem(RELOAD_LEASE_KEY, JSON.stringify({ id: 'other', at: START - 1000, st: 'done' }))
  const before = stack.guardStorage.data.get(RELOAD_LOOP_STORAGE_KEY)
  assert.equal(stack.gate.request('user_confirmed').outcome, 'reload')
  assert.equal(stack.saved, 1, 'черновата е записана веднага при решението (преди кеша и паузата)')
  assert.equal(stack.navigations.length, 0, 'навигацията е след паузата')
  await advance(stack.clock, 400)
  assert.equal(stack.navigations.length, 1); assert.equal(viaOf(stack.navigations[0]!), 'user_confirmed'); assert.match(stack.navigations[0]!, /&trg=click&dirty=1&/)
  assert.equal(stack.guardStorage.data.get(RELOAD_LOOP_STORAGE_KEY), before, 'не е автоматичен → не влиза в loop guard')
  assert.equal(JSON.parse(stack.localStorage.getItem(RELOAD_LEASE_KEY)!).id, 'other', 'не взема lease')
  assert.deepEqual(stack.decisions, ['user_confirmed:reload'])
  // автоматичният `retry` НЕ е потвърждение: при dirty е отложен
  const auto = makeStack(); auto.dirtyState.chat_draft = true
  assert.equal(auto.gate.request('retry').outcome, 'deferred', 'retry остава автоматична причина')
  // user_confirmed подменя чакащо отложено решение
  const pending = makeStack(); pending.dirtyState.composer_focus = true
  assert.equal(pending.gate.request('ws').outcome, 'deferred'); assert.notEqual(pending.gate.getPending(), null)
  assert.equal(pending.gate.request('user_confirmed').outcome, 'reload'); assert.equal(pending.gate.getPending(), null)
})

// ─── [P3] изключения ──────────────────────────────────────────────────────────
await check('[P3] T-RP6 restart/session и контекст Белот/Свара → reload дори при всичко dirty + изчерпан loop guard + зает lease', async () => {
  assert.deepEqual([...RELOAD_POLICY_EXEMPT_VIA].sort(), ['offline_page', 'restart', 'session'])
  const hostile = (ctx: ReloadContextId): Stack => {
    const stack = makeStack(); stack.state.ctx = ctx
    for (const id of RELOAD_DIRTY_PROVIDER_IDS) stack.dirtyState[id] = true
    stack.guardStorage.data.set(RELOAD_LOOP_STORAGE_KEY, JSON.stringify([START - 1000, START - 2000, START - 3000]))
    stack.localStorage.setItem(RELOAD_LEASE_KEY, JSON.stringify({ id: 'other', at: START - 1000, st: 'done' }))
    return stack
  }
  for (const via of ['restart', 'session'] as OfflineReloadVia[]) {
    for (const ctx of ['lobby', 'ludo', 'none'] as ReloadContextId[]) {
      const stack = hostile(ctx)
      assert.equal(stack.gate.request(via).outcome, 'reload', `${via} в ${ctx}`)
      await advance(stack.clock, 400); assert.equal(stack.navigations.length, 1)
      assert.equal(stack.guardStorage.data.get(RELOAD_LOOP_STORAGE_KEY), JSON.stringify([START - 1000, START - 2000, START - 3000]), 'изключенията не се броят')
    }
  }
  for (const ctx of ['belot', 'svara'] as ReloadContextId[]) {
    for (const via of ALL_VIA) {
      const stack = hostile(ctx)
      assert.equal(stack.gate.request(via).outcome, 'reload', `${via} в ${ctx}`)
      await advance(stack.clock, 400); assert.equal(stack.navigations.length, 1, `${via} в ${ctx}`)
      assert.equal(stack.gate.getPending(), null)
      assert.equal(stack.guardStorage.writes, 0, 'Белот/Свара не пипат loop guard')
    }
  }
})

// ─── [P4] dirty доставчици ───────────────────────────────────────────────────
await check('[P4] T-RP1 всеки от петте доставчика поотделно отлага автоматичен reload (всяка автоматична причина, лоби и Ludo контекст); без ефект върху хранилищата', async () => {
  assert.deepEqual([...RELOAD_DIRTY_PROVIDER_IDS], ['chat_draft', 'composer_focus', 'ludo_match', 'private_room_waiting', 'voice_active'])
  for (const id of RELOAD_DIRTY_PROVIDER_IDS) {
    for (const via of AUTO_VIA) {
      for (const ctx of ['lobby', 'ludo'] as ReloadContextId[]) {
        const stack = makeStack(); stack.state.ctx = ctx; stack.dirtyState[id] = true
        assert.equal(stack.gate.request(via, DETAIL).outcome, 'deferred', `${id}/${via}/${ctx}`)
        await advance(stack.clock, 5_000)
        assert.equal(stack.navigations.length, 0, `${id}/${via}: няма навигация`)
        assert.equal(stack.saved, 0); assert.equal(stack.aborted, 0)
        assert.equal(stack.gate.isScheduled(), false, 'single-flight не е заключен')
        assert.deepEqual(stack.gate.getPending() && { via: stack.gate.getPending()!.via, deferredFor: stack.gate.getPending()!.deferredFor }, { via, deferredFor: 'dirty' })
        assert.equal(stack.localStorage.getItem(RELOAD_LEASE_KEY), null, 'lease не е взет при dirty')
        assert.equal(stack.guardStorage.writes, 0, 'нищо не е „задействано“')
        assert.equal(stack.clock.timers.length, 0, 'без таймер при отлагане заради dirty')
      }
    }
  }
  // счупен доставчик не е dirty и не блокира
  const registry = createReloadDirtyRegistry()
  registry.register({ id: 'voice_active', isDirty: () => { throw new Error('boom') } })
  assert.equal(registry.isDirty(), false); assert.deepEqual(registry.getDirtyIds(), [])
  registry.register({ id: 'chat_draft', isDirty: () => true }); assert.deepEqual(registry.getDirtyIds(), ['chat_draft'])
  const off = registry.register({ id: 'ludo_match', isDirty: () => true }); assert.deepEqual(registry.getDirtyIds(), ['chat_draft', 'ludo_match']); off(); assert.deepEqual(registry.getDirtyIds(), ['chat_draft'])
  // фокусиран composer: само видима страница + текстово поле
  const el = (tagName: string, extra: object = {}) => ({ tagName, ...extra })
  assert.equal(isEditableTextFocused({ activeElement: el('TEXTAREA'), visibilityState: 'visible' }), true)
  assert.equal(isEditableTextFocused({ activeElement: el('INPUT', { type: 'text' }), visibilityState: 'visible' }), true)
  assert.equal(isEditableTextFocused({ activeElement: el('INPUT', { type: '' }), visibilityState: 'visible' }), true)
  assert.equal(isEditableTextFocused({ activeElement: el('DIV', { isContentEditable: true }), visibilityState: 'visible' }), true)
  for (const type of ['checkbox', 'radio', 'button', 'submit', 'file', 'range', 'color', 'hidden']) assert.equal(isEditableTextFocused({ activeElement: el('INPUT', { type }), visibilityState: 'visible' }), false, type)
  assert.equal(isEditableTextFocused({ activeElement: el('TEXTAREA', { readOnly: true }), visibilityState: 'visible' }), false)
  assert.equal(isEditableTextFocused({ activeElement: el('TEXTAREA', { disabled: true }), visibilityState: 'visible' }), false)
  assert.equal(isEditableTextFocused({ activeElement: el('BUTTON'), visibilityState: 'visible' }), false)
  assert.equal(isEditableTextFocused({ activeElement: null, visibilityState: 'visible' }), false)
  assert.equal(isEditableTextFocused({ activeElement: el('TEXTAREA'), visibilityState: 'hidden' }), false, 'скрита страница → не се пише')
  assert.equal(isEditableTextFocused({ get activeElement(): never { throw new Error('boom') }, visibilityState: 'visible' } as never), false)
})

// ─── [P5] отлагане до чист момент ────────────────────────────────────────────
await check('[P5] T-RP4/7 отлагане: чист момент = нищо dirty И скрита страница; без постоянен таймер; скрита още при заявката → веднага', async () => {
  const stack = makeStack(); stack.dirtyState.chat_draft = true
  assert.equal(stack.gate.request('ws').outcome, 'deferred')
  stack.gate.reevaluate('visibility'); await advance(stack.clock, 100)
  assert.equal(stack.navigations.length, 0, 'още dirty')
  stack.state.hidden = true; stack.gate.reevaluate('visibility'); await advance(stack.clock, 100)
  assert.equal(stack.navigations.length, 0, 'скрита, но още dirty (черновата не е изпратена)')
  stack.dirtyState.chat_draft = false; stack.state.hidden = false; stack.gate.reevaluate('visibility'); await advance(stack.clock, 100)
  assert.equal(stack.navigations.length, 0, 'чисто, но страницата е видима → не се презарежда пред потребителя')
  assert.equal(stack.clock.timers.length, 0, 'през цялото време няма таймер')
  stack.state.hidden = true; stack.gate.reevaluate('visibility'); await advance(stack.clock, 400)
  assert.equal(stack.navigations.length, 1, 'чист момент → reload'); assert.equal(viaOf(stack.navigations[0]!), 'ws')
  assert.equal(stack.gate.getPending(), null); assert.equal(stack.saved, 1, 'и отложеният reload записва чернови')
  assert.equal(JSON.parse(stack.guardStorage.data.get(RELOAD_LOOP_STORAGE_KEY)!).length, 1, 'броят се при реалното задействане')

  // страница, скрита още при заявката, и чисто → веднага (не се изисква събитие)
  const hiddenNow = makeStack(); hiddenNow.state.hidden = true
  assert.equal(hiddenNow.gate.request('stale', DETAIL).outcome, 'reload'); await advance(hiddenNow.clock, 400); assert.equal(hiddenNow.navigations.length, 1)
  // видима и чиста при заявката → веднага (спира се само при dirty)
  const visibleClean = makeStack()
  assert.equal(visibleClean.gate.request('health').outcome, 'reload'); await advance(visibleClean.clock, 400); assert.equal(visibleClean.navigations.length, 1)
  // реевалюация без чакащо решение → no-op
  const idle = makeStack(); idle.gate.reevaluate('visibility'); idle.gate.reevaluate('timer'); idle.gate.reevaluate('manual'); await advance(idle.clock, 1000)
  assert.equal(idle.navigations.length, 0); assert.equal(idle.clock.timers.length, 0)
})

// ─── [P6] повторна проверка на причината ─────────────────────────────────────
await check('[P6] T-RP8 преди отложен reload причината се проверява наново: епоха/неактуална причина → без reload; възстановена връзка → без reload', async () => {
  // епохата се е променила (екранът/лентата за прекъсване са махнати → връзката е възстановена по друг път)
  const a = makeStack(); a.dirtyState.chat_draft = true
  assert.equal(a.gate.request('ws').outcome, 'deferred')
  a.state.epoch += 1; a.dirtyState.chat_draft = false; a.state.hidden = true
  a.gate.reevaluate('visibility'); await advance(a.clock, 1000)
  assert.equal(a.navigations.length, 0, 'епохата е променена → без reload'); assert.equal(a.gate.getPending(), null); assert.equal(a.saved, 0)
  assert.ok(a.decisions.includes('ws:blocked'), 'решението е отхвърлено, не загубено мълчаливо')
  // причината вече не е актуална (напр. няма неразрешено прекъсване)
  const b = makeStack(); b.dirtyState.voice_active = true
  assert.equal(b.gate.request('stale', DETAIL).outcome, 'deferred')
  b.state.current = false; b.dirtyState.voice_active = false; b.state.hidden = true
  b.gate.reevaluate('visibility'); await advance(b.clock, 1000)
  assert.equal(b.navigations.length, 0); assert.equal(b.gate.getPending(), null)
  // още актуална → reload
  const c = makeStack(); c.dirtyState.voice_active = true
  assert.equal(c.gate.request('health').outcome, 'deferred')
  c.dirtyState.voice_active = false; c.state.hidden = true; c.gate.reevaluate('visibility'); await advance(c.clock, 400)
  assert.equal(c.navigations.length, 1)
  // страницата си отива → не се прави нищо
  const e = makeStack(); e.dirtyState.chat_draft = true; e.gate.request('ws')
  e.dirtyState.chat_draft = false; e.state.hidden = true; e.state.unloading = true
  e.gate.reevaluate('visibility'); await advance(e.clock, 1000); assert.equal(e.navigations.length, 0)
  // lease-отлагането също се проверява наново (таймерът не презарежда неактуална причина)
  const f = makeStack(); f.localStorage.setItem(RELOAD_LEASE_KEY, JSON.stringify({ id: 'other', at: START, st: 'done' }))
  assert.equal(f.gate.request('online').outcome, 'deferred'); assert.equal(f.gate.getPending()!.deferredFor, 'lease'); assert.equal(f.clock.timers.length, 1, 'ЕДИН еднократен таймер до изтичането на lease')
  f.state.epoch += 1
  await advance(f.clock, RELOAD_LEASE_MS + 2000)
  assert.equal(f.navigations.length, 0, 'по времето на таймера причината е отпаднала'); assert.equal(f.gate.getPending(), null)
})

// ─── [P7] loop guard ─────────────────────────────────────────────────────────
await check('[P7] T-RP2 loop guard: 3 задействани автоматични reload-а за 10 мин; не броят заявки/отложени/спрени/отказани/single-flight; оцелява „reload“ на таба', async () => {
  assert.equal(RELOAD_LOOP_MAX, 3); assert.equal(RELOAD_LOOP_WINDOW_MS, 10 * 60_000)
  const sessionStorage = memStorage()
  const triggered = async (n: number, startClock: Clock, expectOutcome: string): Promise<Stack> => {
    // „нов документ“ на същия таб: нов стек със същия sessionStorage и lease, чиито записи отдавна са изтекли
    const stack = makeStack({ clock: startClock, guardStorage: sessionStorage, id: `page-${n}` })
    stack.state.ctx = 'lobby'
    assert.equal(stack.gate.request('stale', DETAIL).outcome, expectOutcome, `опит ${n}`)
    await advance(stack.clock, 400)
    return stack
  }
  const clock = newClock()
  for (let n = 1; n <= 3; n++) {
    const stack = await triggered(n, clock, 'reload')
    assert.equal(stack.navigations.length, 1)
    assert.equal(JSON.parse(sessionStorage.data.get(RELOAD_LOOP_STORAGE_KEY)!).length, n, 'броят расте само със задействаните')
    await advance(clock, RELOAD_LEASE_MS + 1000) // lease-ът (1/мин) не е пречка
  }
  const fourth = await triggered(4, clock, 'suppressed')
  assert.equal(fourth.navigations.length, 0, '4-тият автоматичен reload за 10 мин е спрян'); assert.equal(fourth.gate.getPending(), null, 'спрените не се опашкат')
  assert.equal(fourth.gate.isScheduled(), false)
  assert.equal(fourth.guard.count(), 3, 'спрените не се броят')
  // user_confirmed не е спрян и не се брои
  const userClick = makeStack({ clock, guardStorage: sessionStorage }); userClick.gate.request('user_confirmed'); await advance(clock, 400)
  assert.equal(userClick.navigations.length, 1); assert.equal(userClick.guard.count(), 3)
  // прозорецът: най-старият изтича → пак е позволено
  await advance(clock, RELOAD_LOOP_WINDOW_MS - 3 * (RELOAD_LEASE_MS + 1000) + 5_000)
  const fifth = await triggered(5, clock, 'reload'); assert.equal(fifth.navigations.length, 1)

  // отложените, отказаните и single-flight заявките не се броят
  const s = makeStack(); s.dirtyState.chat_draft = true
  for (const via of AUTO_VIA) s.gate.request(via)
  await advance(s.clock, 1000); assert.equal(s.guard.count(), 0)
  const dup = makeStack(); dup.gate.request('ws'); for (const via of AUTO_VIA) assert.equal(dup.gate.request(via).outcome, 'suppressed', 'single-flight'); await advance(dup.clock, 400)
  assert.equal(dup.navigations.length, 1); assert.equal(dup.guard.count(), 1, 'ЕДИН реален reload → ЕДИН запис')
  // невалидни/бъдещи записи се игнорират; повредено хранилище не блокира
  const garbage = memStorage({ [RELOAD_LOOP_STORAGE_KEY]: 'not json' })
  const g = createReloadLoopGuard({ getStorage: () => garbage, now: () => START }); assert.equal(g.isTripped(), false); assert.equal(g.count(), 0)
  garbage.data.set(RELOAD_LOOP_STORAGE_KEY, JSON.stringify([START + 3_600_000, 'x', null, START - RELOAD_LOOP_WINDOW_MS - 1, START - 5]))
  assert.equal(g.count(), 1, 'бъдещ (>60 s), нечислов и изтекъл запис не се броят')
  const none = createReloadLoopGuard({ getStorage: () => null, now: () => START }); none.record(); assert.equal(none.isTripped(), false, 'без хранилище → fail-open')
  const throwing = createReloadLoopGuard({ getStorage: () => { throw new Error('boom') }, now: () => START }); throwing.record(); assert.equal(throwing.isTripped(), false)
})

// ─── [P8] lease между табове ─────────────────────────────────────────────────
await check('[P8] T-RP3 lease: два таба с ОТЛОЖЕНО разпространение на записите — точно един reload (с Web Locks и без); наивното четене/писане би дало два', async () => {
  // наивен протокол (само за контраст): прочети → ако е свободно, запиши → „имам lease“
  {
    const sim = browserSim(); sim.lag = true
    const [a, b] = [sim.tab(), sim.tab()]
    const naive = (s: typeof a): boolean => { if (s.getItem('naive') !== null) return false; s.setItem('naive', 'x'); return true }
    assert.equal(naive(a) && naive(b), true, 'наивното четене/писане дава ДВА „победители“ — затова не е заключване')
  }
  for (const useLocks of [true, false]) {
    for (const order of ['A-first', 'B-first'] as const) {
      const sim = browserSim(); sim.lag = true
      const clock = newClock()
      const locks = useLocks ? fakeLocks() : null
      // всеки таб има СВОЙ изглед на хранилището; създават се веднъж
      const tabA = sim.tab(); const tabB = sim.tab()
      const leaseA = createReloadLease({ getStorage: () => tabA, now: () => clock.now, instanceId: 'A', getLocks: () => locks })
      const leaseB = createReloadLease({ getStorage: () => tabB, now: () => clock.now, instanceId: 'B', getLocks: () => locks })
      const first = order === 'A-first' ? leaseA : leaseB; const second = order === 'A-first' ? leaseB : leaseA
      assert.deepEqual(first.tryClaim(), { granted: true }); assert.deepEqual(second.tryClaim(), { granted: true }, 'и двата вземат претенция (още не виждат записа на другия)')
      sim.deliver() // записите вече са разпространени (пауза от ≥300 ms преди навигацията)
      const results = await Promise.all([first.commit(), second.commit()])
      assert.equal(results.filter(Boolean).length, 1, `точно един потвърден reload (locks=${useLocks}, ${order}): ${JSON.stringify(results)}`)
      assert.equal(results[1], true, 'победител е този, чиято претенция е последна в общото хранилище')
      if (locks !== null) assert.equal(locks.maxConcurrent, 1, 'критичните секции са сериализирани')
      // третият път (след „reload“) — отказ до изтичането на lease
      const later = createReloadLease({ getStorage: () => sim.tab(), now: () => clock.now, instanceId: 'C', getLocks: () => locks })
      sim.deliver()
      const denied = later.tryClaim(); assert.equal(denied.granted, false)
      if (!denied.granted) assert.ok(denied.retryInMs > RELOAD_LEASE_MS - 1000 && denied.retryInMs < RELOAD_LEASE_MS + 1000, `срок ≈ 60 s: ${denied.retryInMs}`)
      clock.now += RELOAD_LEASE_MS + 1; assert.deepEqual(later.tryClaim(), { granted: true }, 'след минутата пак е свободно')
    }
  }
  // едновременно потвърждение: заключването сериализира; заетият ключ (ifAvailable) → отказ
  {
    const sim = browserSim(); sim.lag = true; const clock = newClock(); const locks = fakeLocks()
    const tabs = ['A', 'B', 'C'].map((id) => ({ id, view: sim.tab() }))
    const leases = tabs.map((t) => createReloadLease({ getStorage: () => t.view, now: () => clock.now, instanceId: t.id, getLocks: () => locks }))
    for (const lease of leases) assert.deepEqual(lease.tryClaim(), { granted: true }) // никой още не вижда записа на другите
    sim.deliver()
    const results = await Promise.all(leases.map((lease) => lease.commit()))
    assert.equal(results.filter(Boolean).length, 1, `3 таба: един победител ${JSON.stringify(results)}`)
    assert.ok(results[2], 'победител е този, чиято претенция е в хранилището (последният запис)')
  }
  // победеният не прави нова претенция веднага (иначе би въртял цикъл)
  {
    const sim = browserSim(); sim.lag = true; const clock = newClock()
    const a = sim.tab(); const b = sim.tab()
    const la = createReloadLease({ getStorage: () => a, now: () => clock.now, instanceId: 'A' }); const lb = createReloadLease({ getStorage: () => b, now: () => clock.now, instanceId: 'B' })
    la.tryClaim(); lb.tryClaim(); sim.deliver()
    assert.equal(await la.commit(), false, 'A е победен (в хранилището е претенцията на B)')
    const retry = la.tryClaim(); assert.equal(retry.granted, false)
    if (!retry.granted) assert.ok(retry.retryInMs >= RELOAD_CLAIM_TTL_MS - 5 && retry.retryInMs <= RELOAD_CLAIM_TTL_MS + 1000, `отказ за ≈${RELOAD_CLAIM_TTL_MS} ms: ${retry.retryInMs}`)
    assert.equal(await lb.commit(), true)
  }
  // заключване, което не се освобождава → отказ след срока и пауза (без цикъл); късно успешно заключване не променя нищо
  {
    const clock = newClock(); const view = memStorage()
    const hanging: LeaseLocks = { request: () => new Promise<unknown>(() => {}) }
    const lease = createReloadLease({ getStorage: () => view, now: () => clock.now, instanceId: 'H', getLocks: () => hanging, setTimeout: (fn, ms) => { clock.timers.push({ at: clock.now + ms, fn }); return 0 } })
    assert.deepEqual(lease.tryClaim(), { granted: true })
    const verdict = lease.commit() as Promise<boolean>
    await advance(clock, RELOAD_LEASE_LOCK_TIMEOUT_MS + 10)
    assert.equal(await verdict, false, 'заключване, което не идва → отказ след срока')
    const again = lease.tryClaim(); assert.equal(again.granted, false, 'пауза след отказа — без нова претенция веднага')
    const ok = memStorage(); const fine = createReloadLease({ getStorage: () => ok, now: () => clock.now, instanceId: 'F', getLocks: () => fakeLocks(), setTimeout: (fn, ms) => { clock.timers.push({ at: clock.now + ms, fn }); return 0 } })
    fine.tryClaim(); assert.equal(await fine.commit(), true); await advance(clock, RELOAD_LEASE_LOCK_TIMEOUT_MS + 10)
    assert.deepEqual(fine.tryClaim().granted, true, 'закъснелият таймер след успех не поставя пауза')
  }
  // хранилище/заключване недостъпни → не може да се координира → разрешава се (fail-open, както досега)
  {
    const clock = newClock()
    const none = createReloadLease({ getStorage: () => null, now: () => clock.now, instanceId: 'X' }); assert.deepEqual(none.tryClaim(), { granted: true }); assert.equal(await none.commit(), true)
    const throwing = createReloadLease({ getStorage: () => { throw new Error('boom') }, now: () => clock.now, instanceId: 'X', getLocks: () => { throw new Error('boom') } })
    assert.deepEqual(throwing.tryClaim(), { granted: true }); assert.equal(await throwing.commit(), true)
    const rejecting = createReloadLease({ getStorage: () => memStorage(), now: () => clock.now, instanceId: 'X', getLocks: () => ({ request: () => Promise.reject(new Error('SecurityError')) }) })
    rejecting.tryClaim(); assert.equal(await rejecting.commit(), true, 'Web Locks отказва (изолиран контекст) → секция без заключване')
    // запис от бъдещето (часовникът е сменен) не блокира
    const future = memStorage({ [RELOAD_LEASE_KEY]: JSON.stringify({ id: 'other', at: START + 10 * RELOAD_LEASE_MS, st: 'done' }) })
    const lf = createReloadLease({ getStorage: () => future, now: () => clock.now, instanceId: 'X' }); assert.deepEqual(lf.tryClaim(), { granted: true })
    // повреден запис
    const bad = memStorage({ [RELOAD_LEASE_KEY]: '{"id":1}' }); assert.deepEqual(createReloadLease({ getStorage: () => bad, now: () => clock.now, instanceId: 'X' }).tryClaim(), { granted: true })
  }
})

// ─── [P9] lease на ниво gate ─────────────────────────────────────────────────
await check('[P9] T-RP3 gate: победеният таб не навигира, сваля „насрочен reload“, връща решението в отложено, показва избор и прави reload след изтичането на lease', async () => {
  const sim = browserSim(); sim.lag = true
  const clock = newClock(); const locks = fakeLocks()
  const A = makeStack({ clock, localStorage: sim.tab(), locks, id: 'A', guardStorage: memStorage() })
  const B = makeStack({ clock, localStorage: sim.tab(), locks, id: 'B', guardStorage: memStorage() })
  // и двата таба решават едновременно (още не виждат претенциите си)
  assert.equal(A.gate.request('stale', DETAIL).outcome, 'reload'); assert.equal(B.gate.request('stale', DETAIL).outcome, 'reload')
  sim.deliver()
  await advance(clock, RELOAD_NAVIGATION_DELAY_MS + 50)
  assert.equal(A.navigations.length + B.navigations.length, 1, 'точно ЕДНА навигация между двата таба')
  const [winner, loser] = A.navigations.length === 1 ? [A, B] : [B, A]
  assert.equal(loser.aborted, 1, 'победеният е свалил „насрочен reload“'); assert.equal(loser.gate.isScheduled(), false)
  assert.equal(loser.gate.getPending()!.deferredFor, 'lease'); assert.ok(loser.pendingChanges.includes('stale/lease'), 'визуализацията е уведомена')
  assert.equal(loser.guard.count(), 0, 'победеният не е задействал reload → не се брои'); assert.equal(winner.guard.count(), 1)
  const reloadDecisions = (s: Stack): number => s.decisions.filter((d) => d === 'stale:reload').length
  assert.equal(reloadDecisions(loser), 0, 'и в телеметрията победеният не е „reload“ (броят се само реално задействаните)'); assert.equal(reloadDecisions(winner), 1)
  // победеният се връща чрез еднократен таймер след изтичането на lease (причината още е актуална)
  await advance(clock, RELOAD_LEASE_MS + 2_000)
  assert.equal(loser.navigations.length, 1, 'след минутата победеният таб презарежда (1/мин)'); assert.equal(loser.guard.count(), 1)
  assert.equal(A.navigations.length + B.navigations.length, 2, 'общо два reload-а за повече от минута')

  // user_confirmed в победения таб не чака lease
  const sim2 = browserSim(); const clock2 = newClock()
  const C = makeStack({ clock: clock2, localStorage: sim2.tab(), id: 'C' }); const D = makeStack({ clock: clock2, localStorage: sim2.tab(), id: 'D' })
  C.gate.request('ws'); await advance(clock2, 400); assert.equal(C.navigations.length, 1)
  assert.equal(D.gate.request('ws').outcome, 'deferred', 'другият таб е презаредил <60 s → отложено'); assert.equal(D.gate.getPending()!.deferredFor, 'lease')
  assert.equal(D.gate.request('user_confirmed').outcome, 'reload'); await advance(clock2, 400); assert.equal(D.navigations.length, 1)
})

// ─── [P10] състезания ────────────────────────────────────────────────────────
await check('[P10] T-RC9 състезания: нов request подменя отложеното; грешки в политиката/доставчика/хранилището не блокират; страницата си отива', async () => {
  const stack = makeStack(); stack.dirtyState.chat_draft = true
  assert.equal(stack.gate.request('ws').outcome, 'deferred'); assert.equal(stack.gate.request('health').outcome, 'deferred')
  assert.equal(stack.gate.getPending()!.via, 'health', 'последното печели')
  stack.gate.cancelPending(); assert.equal(stack.gate.getPending(), null); assert.equal(stack.pendingChanges.at(-1), null)
  stack.state.hidden = true; stack.dirtyState.chat_draft = false; stack.gate.reevaluate('visibility'); await advance(stack.clock, 1000); assert.equal(stack.navigations.length, 0, 'отхвърленото не се изпълнява')
  // страницата си отива → без reload
  const gone = makeStack(); gone.state.unloading = true; assert.equal(gone.gate.request('ws').outcome, 'suppressed'); assert.equal(gone.gate.getPending(), null)
  // грешка в политиката → безопасният път
  const clock = newClock(); const events: string[] = []
  const g = createReloadGate({ now: () => clock.now, buildUrl: buildOfflineReloadUrl, clearNavigationCache: () => null, navigate: (u) => events.push(u), setTimeout: (fn, ms) => { clock.timers.push({ at: clock.now + ms, fn }) }, isPageUnloading: () => false,
    policy: { decide: () => { throw new Error('boom') }, confirm: () => { throw new Error('boom') }, onTriggered: () => { throw new Error('boom') } },
    beforeReload: () => { throw new Error('boom') }, onPendingChange: () => { throw new Error('boom') }, isHidden: () => { throw new Error('boom') }, getReasonEpoch: () => { throw new Error('boom') } })
  assert.equal(g.request('ws').outcome, 'reload'); await advance(clock, 400); assert.equal(events.length, 1, 'грешките в куките не спират навигацията')
  // confirm, който хвърля, не спира reload-а; асинхронно отхвърляне също
  for (const confirm of [(() => { throw new Error('x') }) as ReloadPolicy['confirm'], (() => Promise.reject(new Error('x'))) as ReloadPolicy['confirm']]) {
    const c2 = newClock(); const ev: string[] = []
    const g2 = createReloadGate({ now: () => c2.now, buildUrl: buildOfflineReloadUrl, clearNavigationCache: () => null, navigate: (u) => ev.push(u), setTimeout: (fn, ms) => { c2.timers.push({ at: c2.now + ms, fn }) }, isPageUnloading: () => false, policy: { decide: () => 'reload', confirm } })
    g2.request('ws'); await advance(c2, 400); assert.equal(ev.length, 1)
  }
  // политика без confirm/onTriggered и string решения — както досега
  const c3 = newClock(); const ev3: string[] = []
  const g3 = createReloadGate({ now: () => c3.now, buildUrl: buildOfflineReloadUrl, clearNavigationCache: () => null, navigate: (u) => ev3.push(u), setTimeout: (fn, ms) => { c3.timers.push({ at: c3.now + ms, fn }) }, isPageUnloading: () => false, policy: { decide: () => 'blocked' } })
  assert.equal(g3.request('ws').outcome, 'blocked'); assert.equal(g3.getPending(), null); await advance(c3, 1000); assert.deepEqual(ev3, [])
  // повредено хранилище на lease/loop guard при включен флаг → reload (fail-open), не изключение
  const broken = makeStack({ localStorage: { getItem: () => { throw new Error('boom') }, setItem: () => { throw new Error('boom') } }, guardStorage: Object.assign(memStorage(), { getItem: () => { throw new Error('boom') }, setItem: () => { throw new Error('boom') } }) })
  assert.equal(broken.gate.request('ws').outcome, 'reload'); await advance(broken.clock, 400); assert.equal(broken.navigations.length, 1)
  // флагът се изключва, докато има отложено решение → при прегледа е „досегашното“ (reload)
  const flip = makeStack(); flip.dirtyState.voice_active = true; flip.gate.request('ws'); flip.state.enabled = false; flip.gate.reevaluate('manual'); await advance(flip.clock, 400)
  assert.equal(flip.navigations.length, 1, 'аварийно изключване → досегашното поведение')
  // хванато заключване: reload се отказва, решението е отложено (lease), страницата не е заключена и няма цикъл от нови опити
  {
    const hanging: LeaseLocks = { request: () => new Promise<unknown>(() => {}) }
    const h = makeStack({ locks: hanging })
    assert.equal(h.gate.request('stale').outcome, 'reload')
    await advance(h.clock, RELOAD_NAVIGATION_DELAY_MS + RELOAD_LEASE_LOCK_TIMEOUT_MS + 100)
    assert.equal(h.navigations.length, 0, 'без навигация'); assert.equal(h.aborted, 1); assert.equal(h.gate.isScheduled(), false, 'single-flight не е заключен (изричният избор остава възможен)')
    assert.equal(h.gate.getPending()!.deferredFor, 'lease')
    await advance(h.clock, 3_000); assert.equal(h.saved, 1, 'през паузата няма нови опити (без цикъл)')
    assert.equal(h.gate.request('user_confirmed').outcome, 'reload'); await advance(h.clock, 400); assert.equal(h.navigations.length, 1)
  }
  // таймерът за lease не презарежда, ако страницата вече е насрочила reload (single-flight)
  const sf = makeStack(); sf.localStorage.setItem(RELOAD_LEASE_KEY, JSON.stringify({ id: 'other', at: START, st: 'done' })); sf.gate.request('ws')
  sf.gate.request('user_confirmed'); await advance(sf.clock, RELOAD_LEASE_MS + 2000); assert.equal(sf.navigations.length, 1, 'точно един reload')
})

// ─── [P11] статични ──────────────────────────────────────────────────────────
await check('[P11] статични: без постоянен таймер, без импорти от игри, `user_confirmed` на трите бутона, Белот/Свара не викат новите методи, протоколът не е пипан', () => {
  const NEW_MODULES = ['reloadGate', 'reloadPolicy', 'reloadLease', 'reloadLoopGuard', 'reloadDirtyProviders']
  for (const name of NEW_MODULES) {
    const source = readFileSync(join(root, 'src/app/network/reconnect', `${name}.ts`), 'utf8')
    assert.doesNotMatch(source, /setInterval\s*\(/, `${name}: без setInterval`)
    assert.doesNotMatch(source, /requestAnimationFrame|queueMicrotask\s*\(\s*\(\)\s*=>\s*\{[^}]*while/, `${name}: без цикли`)
    for (const match of source.matchAll(/^import .* from '([^']+)'/gm)) {
      assert.match(match[1]!, /^(\.\/|\.\.\/socketReconnectPolicy)/, `${name}: само модули от reconnect/ и политиката (${match[1]})`)
      assert.doesNotMatch(match[1]!, /games|activeRoom|lobby\/|svara|ludo/i, `${name}: без импорти от игри`)
    }
  }
  // единствените setTimeout в gate: паузата за навигацията и еднократният преглед на lease
  const gate = readFileSync(join(root, 'src/app/network/reconnect/reloadGate.ts'), 'utf8')
  assert.equal((gate.match(/deps\.setTimeout\(/g) ?? []).length, 3, 'ReloadGate: само навигационната пауза, еднократният преглед на lease и ограничението на потвърждението')
  assert.doesNotMatch(readFileSync(join(root, 'src/app/network/reconnect/reloadPolicy.ts'), 'utf8'), /setTimeout/)
  const leaseSource = readFileSync(join(root, 'src/app/network/reconnect/reloadLease.ts'), 'utf8')
  assert.doesNotMatch(leaseSource.replace(/deps\.setTimeout|setTimeout\?:/g, ''), /setTimeout/, 'lease: единственият таймер е инжектираният (deps.setTimeout), еднократен, само при потвърждение')
  assert.equal((leaseSource.match(/startTimer\(/g) ?? []).length, 1, 'ЕДИН еднократен таймер, само в commit()')

  const main = readFileSync(join(root, 'src/main.ts'), 'utf8')
  assert.equal((main.match(/reload: \(\) => forceOfflineLobbyReload\('user_confirmed'\)/g) ?? []).length, 3, 'трите бутона „Презареди страницата“ → user_confirmed')
  assert.doesNotMatch(main, /reload: \(\) => forceOfflineLobbyReload\('retry'\)/, 'вече няма бутон „Презареди“, който маскира потребителското потвърждение като retry')
  assert.match(main, /hardReload\('retry'\)/, 'досегашният бутон „Опитай отново“ остава с via=retry (автоматична причина)')
  for (const id of RELOAD_DIRTY_PROVIDER_IDS) assert.match(main, new RegExp(`dirtyProviders\\.register\\(\\{ id: '${id}'`), `main регистрира доставчик ${id}`)
  assert.equal((main.match(/dirtyProviders\.register\(/g) ?? []).length, 5, 'точно петте доставчика')
  assert.match(main, /saveBeforeReload: \(\) => lobby\.flushDrafts\(\)/)
  // Белот и Свара не викат новите методи и не регистрират доставчици
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((entry) => { const p = join(dir, entry); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [] })
  const banned = /reloadGate|dirtyProviders|reevaluate\(|user_confirmed|reloadPolicy|isEditableTextFocused/
  for (const dir of ['src/app/activeRoom', 'src/app/games/svara', 'src/app/svara'].map((d) => join(root, d))) {
    try { statSync(dir) } catch { continue }
    for (const file of walk(dir)) assert.doesNotMatch(readFileSync(file, 'utf8'), banned, `${relative(root, file)}: Белот/Свара не знаят за S2А`)
  }
  // протоколът (сървър и клиентски типове) не е променян: без нови имена на съобщения
  const protocol = readFileSync(join(root, 'src/app/network/createGameServerClient.ts'), 'utf8')
  assert.doesNotMatch(protocol, /user_confirmed|reload_policy|reloadPolicy/)
  // `via=user_confirmed` е в политиката и в каталога на причините
  const policySource = readFileSync(join(root, 'src/app/network/socketReconnectPolicy.ts'), 'utf8')
  assert.match(policySource, /\| 'user_confirmed'/)
  // политиката при изключен флаг е първото условие
  const policy = readFileSync(join(root, 'src/app/network/reconnect/reloadPolicy.ts'), 'utf8')
  // (S2В добави `decidePwa` със собствен флаг `pwaSafe` — редът се проверява в тялото на decide(), без него)
  const decideBody = policy.slice(policy.indexOf('function decide('), policy.indexOf('return {\n    decide,'))
  assert.ok(decideBody.indexOf('!deps.isEnabled()') > 0 && decideBody.indexOf('!deps.isEnabled()') < decideBody.indexOf('deps.loopGuard') && decideBody.indexOf('!deps.isEnabled()') < decideBody.indexOf('deps.lease'), 'флагът се проверява преди всяко докосване на хранилище')
  void RELOAD_NAVIGATION_DELAY_MS
})


// ─── [P12] потвърдена синхронизация ──────────────────────────────────────────
function softHarness(options: { session?: SoftReconnectSessionCheck; lobbySynced?: boolean; deferSession?: boolean } = {}) {
  const clock = newClock()
  const calls = { reloads: [] as Array<{ via: string; reason?: string }>, recovered: [] as string[], resume: 0 }
  let releaseSession: ((value: SoftReconnectSessionCheck) => void) | null = null
  const deps: LobbySoftReconnectDeps = {
    now: () => clock.now,
    setTimeout: (fn, ms) => { clock.timers.push({ at: clock.now + ms, fn }); return clock.timers.length },
    clearTimeout: () => {},
    verifySession: () => (options.deferSession === true ? new Promise<SoftReconnectSessionCheck>((resolve) => { releaseSession = resolve }) : Promise.resolve(options.session ?? 'same')),
    onResumeLobby: () => { calls.resume++ },
    syncLobby: (done) => done(options.lobbySynced ?? true),
    onShowBanner: () => {}, onShowFullScreen: () => {},
    onRecovered: (context) => { calls.recovered.push(context) },
    onReload: (via, detail) => { calls.reloads.push({ via, reason: detail?.reason }) },
  }
  const soft = createLobbySoftReconnect(deps)
  soft.noteConnected('srv-1', undefined) // отправна точка (обикновено свързване)
  return { soft, clock, calls, release: (value: SoftReconnectSessionCheck = 'same') => releaseSession?.(value) }
}

await check('[P12] корекция 1: потвърдена синхронизация (сесия + лоби) отменя отложения reload → прекъсването завършва като възстановено; сокет/„reloading“ сами не са основание', async () => {
  // A: синхронизацията е в ход, по това време минават >120 s; сесията е 'same' и лобито е синхронизирано → reload('stale') с потвърдена синхронизация
  const a = softHarness({ deferSession: true })
  a.soft.beginOutage('lobby'); assert.equal(a.soft.handleOpen(), true); a.soft.noteConnected('srv-1', undefined)
  assert.equal(a.soft.isReloadHeldAfterConfirmedSync(), false, 'още няма решение за reload')
  a.clock.now += SOFT_RECONNECT_MAX_OUTAGE_MS + 5_000
  a.release('same'); await drain()
  assert.deepEqual(a.calls.reloads, [{ via: 'stale', reason: 'stale' }], 'решението е stale — след успешна синхронизация')
  assert.equal(a.soft.isOutageActive(), true, 'състоянието е „reloading“')
  assert.equal(a.soft.isReloadHeldAfterConfirmedSync(), true, 'сесията е потвърдена и синхронизацията е приключила успешно')
  assert.equal(a.soft.handleOpen(), true, 'нов отворен сокет не променя нищо'); assert.equal(a.soft.isReloadHeldAfterConfirmedSync(), true)
  assert.equal(a.soft.recoverHeldReload(), true, 'отмяна на reload-а'); assert.deepEqual(a.calls.recovered, ['lobby'])
  assert.equal(a.soft.isOutageActive(), false, 'прекъсването е приключило'); assert.equal(a.soft.isReloadHeldAfterConfirmedSync(), false)
  assert.equal(a.soft.recoverHeldReload(), false, 'второ извикване — нищо'); assert.deepEqual(a.calls.recovered, ['lobby'])

  // B: stale още при отваряне (преди каквато и да е синхронизация) — отворен сокет НЕ е възстановяване
  const b = softHarness()
  b.soft.beginOutage('lobby'); b.clock.now += SOFT_RECONNECT_MAX_OUTAGE_MS + 5_000
  assert.equal(b.soft.handleOpen(), true); assert.deepEqual(b.calls.reloads, [{ via: 'stale', reason: 'stale' }])
  assert.equal(b.soft.isOutageActive(), true); assert.equal(b.soft.isReloadHeldAfterConfirmedSync(), false, 'отворен WebSocket сам не е потвърдено възстановяване')
  assert.equal(b.soft.recoverHeldReload(), false); assert.deepEqual(b.calls.recovered, []); assert.equal(b.calls.resume, 0, 'синхронизация не е стартирана')

  // C: stale при пристигане на connected (преди синхронизацията)
  const c = softHarness()
  c.soft.beginOutage('lobby'); assert.equal(c.soft.handleOpen(), true); c.clock.now += SOFT_RECONNECT_MAX_OUTAGE_MS + 5_000
  c.soft.noteConnected('srv-1', undefined); assert.deepEqual(c.calls.reloads, [{ via: 'stale', reason: 'stale' }])
  assert.equal(c.soft.isReloadHeldAfterConfirmedSync(), false)

  // D: синхронизацията е неуспешна → reload('sync'); не е потвърдено
  const d = softHarness({ lobbySynced: false })
  d.soft.beginOutage('lobby'); d.soft.handleOpen(); d.soft.noteConnected('srv-1', undefined); await drain()
  assert.equal(d.calls.reloads[0]?.via, 'sync'); assert.equal(d.soft.isReloadHeldAfterConfirmedSync(), false); assert.equal(d.soft.recoverHeldReload(), false)

  // E: сменена сесия → reload('session'); не е потвърдено (и е изключено от политиката)
  const e = softHarness({ session: 'changed' })
  e.soft.beginOutage('lobby'); e.soft.handleOpen(); e.soft.noteConnected('srv-1', undefined); await drain()
  assert.equal(e.calls.reloads[0]?.via, 'session'); assert.equal(e.soft.isReloadHeldAfterConfirmedSync(), false)

  // F: друг процес → reload('restart'); не е потвърдено
  const f = softHarness()
  f.soft.beginOutage('lobby'); f.soft.handleOpen(); f.soft.noteConnected('srv-2', undefined)
  assert.equal(f.calls.reloads[0]?.via, 'restart'); assert.equal(f.soft.isReloadHeldAfterConfirmedSync(), false)

  // G: нормално възстановяване (без reload) не е „задържан“ reload
  const g = softHarness()
  g.soft.beginOutage('lobby'); g.soft.handleOpen(); g.soft.noteConnected('srv-1', undefined); await drain()
  assert.deepEqual(g.calls.recovered, ['lobby']); assert.equal(g.soft.isReloadHeldAfterConfirmedSync(), false)
})

// ─── [P13] потвърден запис на чернови ────────────────────────────────────────
class FakeDraftStorage implements DraftStorage {
  readonly map = new Map<string, string>()
  failSet = false
  get length(): number { return this.map.size }
  key(index: number): string | null { return [...this.map.keys()][index] ?? null }
  getItem(key: string): string | null { return this.map.get(key) ?? null }
  setItem(key: string, value: string): void { if (this.failSet) throw new Error('QuotaExceededError'); this.map.set(key, value) }
  removeItem(key: string): void { this.map.delete(key) }
}
await check('[P13] корекция 3: isPersisted чете обратно — отказан запис, квота, над лимита, различен текст и липсващ профил НЕ са „запазено“', () => {
  let now = 1_000_000
  let profile: string | null = 'p1'
  let storage: FakeDraftStorage | null = new FakeDraftStorage()
  const timers: Array<() => void> = []
  const store = createDraftStore({ getProfileId: () => profile, getStorage: () => storage, now: () => now, timers: { setTimeout: (fn) => { timers.push(fn); return timers.length }, clearTimeout: () => {} } })
  store.setText('lobby', LOBBY_DRAFT_ID, 'здравей')
  assert.equal(store.isPersisted('lobby', LOBBY_DRAFT_ID, 'здравей'), false, 'чакащият запис още не е в хранилището')
  store.flush(); assert.equal(store.isPersisted('lobby', LOBBY_DRAFT_ID, 'здравей'), true, 'след flush е прочетен обратно')
  assert.equal(store.isPersisted('lobby', LOBBY_DRAFT_ID, 'друг текст'), false, 'различен текст')
  assert.equal(store.isPersisted('personal', 'f1', 'здравей'), false, 'друг слот')
  // квота: записът се отказва → не е запазено
  storage!.failSet = true
  store.setText('personal', 'f1', 'писмо'); store.flush()
  assert.equal(store.isPersisted('personal', 'f1', 'писмо'), false, 'квота → не е запазено')
  storage!.failSet = false
  // над лимита: не се пише
  const big = 'я'.repeat(DRAFT_MAX_ENTRY_BYTES)
  store.setText('personal', 'f2', big); store.flush(); assert.equal(store.isPersisted('personal', 'f2', big), false, 'над 4 KB → не е запазено')
  // недостъпно хранилище и липсващ профил
  storage = null; assert.equal(store.isPersisted('lobby', LOBBY_DRAFT_ID, 'здравей'), false, 'без хранилище')
  storage = new FakeDraftStorage(); profile = null; assert.equal(store.isPersisted('lobby', LOBBY_DRAFT_ID, 'здравей'), false, 'без потвърден профил')
  // isPersisted не пише
  const writes = new FakeDraftStorage(); profile = 'p1'; storage = writes
  store.isPersisted('lobby', LOBBY_DRAFT_ID, 'x'); assert.equal(writes.map.size, 0)
})

// ─── [P14] честен текст ──────────────────────────────────────────────────────
await check('[P14] корекция 3: „запазено“ само при потвърден запис; иначе предупреждение; без неизпратен текст — без твърдение', () => {
  assert.equal(describeReloadHeld('saved'), 'Страницата трябва да се презареди. Написаното е запазено.')
  assert.equal(describeReloadHeld('unconfirmed'), 'Страницата трябва да се презареди. Написаното може да не бъде запазено.')
  assert.equal(describeReloadHeld('none'), 'Страницата трябва да се презареди.')
  assert.doesNotMatch(describeReloadHeld('unconfirmed') + describeReloadHeld('none'), /Написаното е запазено/, 'категорично твърдение само при потвърдено')
  assert.equal(RELOAD_HELD_TEXT.reload, 'Презареди страницата')
})

// ─── [P15] статични: повърхности, предикат, ленти ────────────────────────────
await check('[P15] корекции 1–3 статично: лента/екран по повърхности; предикат без „reloading“ и без оферта; изглед reloadHeld; Белот/Свара непроменени', () => {
  const main = readFileSync(join(root, 'src/main.ts'), 'utf8').replace(/\r\n/g, '\n')
  // избор на повърхност
  const surface = main.slice(main.indexOf('function chooseReloadOfferSurface()'), main.indexOf('/** Рисува предложението'))
  assert.match(surface, /if \(!hasGameServerConnectedOnce \|\| _isStandaloneDedicatedPath\) return 'overlay'/, 'първоначално зареждане/самостоятелни страници → блокиращият екран')
  assert.match(surface, /context === 'ludo'\) return 'ludo-bar'/); assert.match(surface, /context === 'lobby'\) return 'lobby-bar'/)
  assert.doesNotMatch(surface, /belot|svara/i, 'Белот/Свара не са в избора (политиката ги пропуска)')
  // при лента екранът/пилюлата се махат без да „възстановяват“; текстът е от общия модул
  const held = main.slice(main.indexOf('function onReloadHeldBack()'), main.indexOf('/**\n * S2А: още ли е актуална причината'))
  assert.match(held, /if \(cancelHeldReloadAfterConfirmedSync\(\)\) return/)
  assert.match(held, /reloadOfferDraft = lobby\.confirmDraftsSaved\(\)/, 'записът се потвърждава преди твърдение')
  assert.match(held, /removeConnectionRecoveryElements\(\)/); assert.match(held, /renderReloadOffer\(\)/)
  assert.match(main, /describeReloadHeld\(reloadOfferDraft\)/, 'блокиращият екран ползва същия честен текст')
  assert.doesNotMatch(main, /Написаното от теб е запазено/, 'няма категорично твърдение в main.ts')
  // предикат
  const predicate = main.slice(main.indexOf('function isReloadReasonStillCurrent()'), main.indexOf('/** Контекстът на страницата за net-recovery'))
  assert.match(predicate, /isReloadHeldAfterConfirmedSync\(\)\) return false/, 'потвърдена синхронизация → не е актуална')
  assert.match(predicate, /shouldReloadLobbyOnReconnect \|\| lobbySoftReconnect\.isOutageActive\(\)/)
  assert.doesNotMatch(predicate, /reloadConfirmOffered/, 'самото предложение не прави причината актуална')
  // отмяна на reload-а: само при потвърдено; с REST опресняване; през единствения път за възстановяване
  const cancel = main.slice(main.indexOf('function cancelHeldReloadAfterConfirmedSync()'), main.indexOf('/** Къде да се предложи изборът'))
  assert.match(cancel, /cancelPending\(\)[\s\S]*recoverHeldReload\(\)[\s\S]*refreshLobbyRestData\(\)/)
  // лентите: съществуващите компоненти с нов изглед; бутонът → user_confirmed; адаптерите не презаписват предложението
  assert.match(main, /lobbyConnectionBar\.render\(\{ kind: 'reloadHeld'/); assert.match(main, /ludoConnectionBar\.render\(\{ kind: 'reloadHeld'/)
  assert.match(main, /reloadOfferSurface === 'lobby-bar'\) forceOfflineLobbyReload\('user_confirmed'\)/); assert.match(main, /reloadOfferSurface === 'ludo-bar'\) forceOfflineLobbyReload\('user_confirmed'\)/)
  assert.match(main, /renderBar: \(view\) => \{ if \(reloadConfirmOffered && reloadOfferSurface === 'lobby-bar'\) return/)
  assert.match(main, /renderBar: \(view\) => \{ if \(reloadConfirmOffered && reloadOfferSurface === 'ludo-bar'\) return/)
  assert.match(main, /onReloadPendingChange: \(pending\) => \{ if \(pending !== null && !isCurrentUrlReload\(pending\.via\) && reloadRequestDepth === 0\) onReloadHeldBack\(\) \}/)
  const lobbyBar = readFileSync(join(root, 'src/app/network/reconnect/lobbyConnectionBar.ts'), 'utf8'); const ludoBar = readFileSync(join(root, 'src/app/network/reconnect/ludoConnectionBar.ts'), 'utf8')
  for (const source of [lobbyBar, ludoBar]) { assert.match(source, /kind: 'reloadHeld'/); assert.match(source, /describeReloadHeld\(next\.draft\)/) }
  // Белот и Свара: без нови препратки
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((entry) => { const p = join(dir, entry); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [] })
  for (const dir of ['src/app/activeRoom', 'src/app/games/svara', 'src/app/svara'].map((d) => join(root, d))) {
    try { statSync(dir) } catch { continue }
    for (const file of walk(dir)) assert.doesNotMatch(readFileSync(file, 'utf8'), /reloadHeld|confirmDraftsSaved|isReloadHeldAfterConfirmedSync|describeReloadHeld/, relative(root, file))
  }
  // контекстът за Белот/Свара остава в политиката: reload при всички причини (виж [P3])
  assert.match(readFileSync(join(root, 'src/app/network/reconnect/reloadPolicy.ts'), 'utf8'), /ctx === 'belot' \|\| input\.fields\.ctx === 'svara'( \|\| input\.fields\.ctx === 'domino')?\) return \{ outcome: 'reload' \}/)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

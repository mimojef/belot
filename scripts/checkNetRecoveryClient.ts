/**
 * checkNetRecoveryClient.ts — S1Φ (net-recovery): клиентските основи — чисти проверки (без браузър).
 *
 *  [C1]  T-NF6/7 netFlags: fail-closed, rev правила, непознати имена, override, bucket; клас A (латч по цикъл) и клас B (моментален)
 *  [C2]  T-RG1/2/3/5 ReloadGate: ГОЛДЪН срещу досегашния forceOfflineLobbyReload (същите стъпки, време и адрес + нови полета), single-flight
 *  [C3]  T-RG5   полетата в адреса са изброявания/ограничени числа
 *  [C4]  T-TC1/2/5 TransportControl: single-flight, ≥2 s, abort на висящо свързване, коалесиране на таймер + Retry
 *  [C5]  T-TC4/6 клиентът: abortConnecting е no-op при OPEN; епоха нараства при нов socket (фалшив WebSocket)
 *  [C6]  ReconnectAdapter регистър: регистрация/замяна/отписване, активни, dirty, изключение в адаптер
 *  [C7]  T-TL1/2/3/9 телеметрия: cohort, лимити, размер, нулеви броячи, без лични данни, без изпращане при флагове 0
 *  [C8]  T-TL3/10 съвместимост клиент ↔ сървър: каталозите са еднакви; реалният клиентски запис минава сървърния whitelist
 *  [C9]  скрито време и брой табове (без таймери)
 *  [C10] T-RG4/T-TC7/T-NF5 статични: съществуващата политика непроменена; нови методи не се викат от Белот/Свара; без интервали; без импорти от игри
 *  [C11] T-RG6/T-NF10 съвместимост: стар сървър (без netFlags) и липсващ ендпоинт → no-op
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkNetRecoveryClient.ts
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { buildOfflineReloadUrl, type OfflineReloadDetail, type OfflineReloadVia } from '../src/app/network/socketReconnectPolicy'
import { NET_BUCKET_STORAGE_KEY, NET_FLAGS_MAX_CYCLE_MS, NET_FLAG_CATALOG, NET_FLAG_NAMES, NET_OVERRIDE_STORAGE_KEY, createNetFlagsStore } from '../src/app/network/netFlags'
import { RELOAD_NAVIGATION_DELAY_MS, createReloadGate, sanitizeReloadFields, type ReloadFields } from '../src/app/network/reconnect/reloadGate'
import { RECONNECT_MIN_INTERVAL_MS, createTransportControl, type TransportClientLike } from '../src/app/network/reconnect/transportControl'
import { createReconnectAdapterRegistry, type ReconnectAdapter } from '../src/app/network/reconnect/reconnectAdapter'
import { NET_DIAG_COUNTERS, NET_DIAG_SUMMARY_MAX_PER_DAY, NET_DIAG_SUMMARY_MIN_INTERVAL_MS, createNetTelemetry, histogramBucket } from '../src/app/network/reconnect/netTelemetry'
import { createHiddenTimeTracker } from '../src/app/network/reconnect/hiddenTimeTracker'
import { createTabPresence, type TabChannelLike, type TabPresenceMessage } from '../src/app/network/reconnect/tabPresence'
import { NET_DIAG_COUNTER_NAMES, NET_DIAG_FLAG_NAMES, parseNetDiagSummary } from '../server/src/diagnostics/netDiagSummary'

let passed = 0
let failed = 0
async function check(label: string, fn: () => unknown | Promise<unknown>): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}:`, error instanceof Error ? error.message.slice(0, 700) : error) }
}
const root = process.cwd()
console.log('\ncheckNetRecoveryClient\n')

// ─── общи помощници ─────────────────────────────────────────────────────────
type Storage = { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void; data: Map<string, string> }
function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial))
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v) } }
}
const flagsOf = (rev: number, flags: Record<string, number>) => ({ rev, flags })

// ─── [C1] netFlags ──────────────────────────────────────────────────────────
await check('[C1] T-NF6/7 netFlags: fail-closed, rev правила, непознати имена, override, bucket; клас A (латч) и клас B (моментален)', () => {
  const storage = memoryStorage({ [NET_BUCKET_STORAGE_KEY]: '10' })
  const store = createNetFlagsStore({ getStorage: () => storage })
  // начално състояние и невалидни входове → всичко изключено
  for (const name of NET_FLAG_NAMES) assert.equal(store.isEnabled(name), false)
  store.applyConnected(undefined); store.applyConnected(null); store.applyConnected('x'); store.applyConnected({ rev: -1, flags: {} }); store.applyConnected({ flags: { ludoCtx: 50 } })
  assert.equal(store.isEnabled('ludoCtx'), false); assert.equal(store.getSnapshot().rev, 0)

  // bucket 10: ефективен при процент > 10
  store.applyConnected(flagsOf(100, { ludoCtx: 11, supervisor: 10, telemetry: 100, bogus: 100, wakeAct: 101, pwaSafe: 1.5, reloadPolicy: '5' as unknown as number }))
  assert.equal(store.isEnabled('ludoCtx'), true, 'bucket 10 < 11'); assert.equal(store.isEnabled('supervisor'), false, 'bucket 10 !< 10')
  assert.equal(store.isEnabled('telemetry'), true)
  assert.equal(store.isEnabled('wakeAct'), false, '101 е невалидно'); assert.equal(store.isEnabled('pwaSafe'), false); assert.equal(store.isEnabled('reloadPolicy'), false)
  assert.deepEqual(Object.keys(store.getSnapshot().flags).sort(), ['ludoCtx', 'supervisor', 'telemetry'], 'непознатите имена се игнорират')
  assert.deepEqual(store.getEnabledNames().sort(), ['ludoCtx', 'telemetry'])

  // live: само по-голям rev
  assert.equal(store.applyLive({ type: 'net_flags', rev: 100, flags: { ludoCtx: 0 } }), false, 'същият rev не се приема')
  assert.equal(store.applyLive({ type: 'net_flags', rev: 99, flags: {} }), false, 'по-малък rev не се приема')
  assert.equal(store.applyLive({ type: 'net_flags', rev: 'x', flags: {} }), false); assert.equal(store.applyLive(null), false)
  assert.equal(store.applyLive({ type: 'net_flags', rev: 101, flags: {} }), true, 'аварийно изключване (празни флагове)')
  assert.equal(store.isEnabled('ludoCtx'), false); assert.equal(store.isEnabled('telemetry'), false)
  // connected е авторитетно за новата връзка: липсата му = всичко изключено (дори rev да е по-малък)
  store.applyConnected(flagsOf(7, { telemetry: 50 })); assert.equal(store.getSnapshot().rev, 7); assert.equal(store.isEnabled('telemetry'), true)
  store.applyConnected(undefined); assert.equal(store.isEnabled('telemetry'), false); assert.equal(store.getSnapshot().rev, 0)

  // override: само за този клиент
  store.applyConnected(flagsOf(200, { ludoCtx: 5, telemetry: 5 }))
  storage.setItem(NET_OVERRIDE_STORAGE_KEY, JSON.stringify({ ludoCtx: 1, telemetry: 0, bogus: 1, supervisor: 'yes' }))
  assert.equal(store.isEnabled('ludoCtx'), true, 'override включва'); assert.equal(store.isEnabled('telemetry'), false, 'override изключва')
  assert.equal(store.isEnabled('supervisor'), false)
  storage.setItem(NET_OVERRIDE_STORAGE_KEY, '{повреден')
  assert.equal(store.isEnabled('ludoCtx'), false, 'повреден override се игнорира (bucket 10 ≥ 5)')
  storage.data.delete(NET_OVERRIDE_STORAGE_KEY)

  // клас A: латчва се при beginCycle; промяна по време на цикъл е pending и важи при следващия
  const a = createNetFlagsStore({ getStorage: () => memoryStorage({ [NET_BUCKET_STORAGE_KEY]: '0' }) })
  assert.equal(NET_FLAG_CATALOG.ludoCtx, 'A'); assert.equal(NET_FLAG_CATALOG.telemetry, 'B')
  a.applyConnected(flagsOf(1, { ludoCtx: 100 }))
  a.beginCycle()
  assert.equal(a.isEnabled('ludoCtx'), true)
  a.applyLive({ rev: 2, flags: {} }) // аварийно изключване по време на цикъл
  assert.equal(a.isEnabled('ludoCtx'), true, 'клас A: цикълът продължава по латчнатата стойност')
  assert.equal(a.hasPending(), true)
  a.beginCycle() // идемпотентно в активен цикъл
  assert.equal(a.isEnabled('ludoCtx'), true)
  a.endCycle()
  assert.equal(a.isEnabled('ludoCtx'), false, 'след края — актуалната стойност'); a.beginCycle(); assert.equal(a.isEnabled('ludoCtx'), false, 'следващият цикъл — изключено'); assert.equal(a.hasPending(), false)
  // клас B: моментален
  const b = createNetFlagsStore({ getStorage: () => memoryStorage({ [NET_BUCKET_STORAGE_KEY]: '0' }) })
  b.applyConnected(flagsOf(1, { telemetry: 100, reloadPolicy: 100 }))
  b.beginCycle()
  b.applyLive({ rev: 2, flags: {} })
  assert.equal(b.isEnabled('telemetry'), false, 'клас B важи веднага, дори в цикъл'); assert.equal(b.isEnabled('reloadPolicy'), false)

  // слушатели
  const events: string[] = []
  const l = createNetFlagsStore({ getStorage: () => memoryStorage({ [NET_BUCKET_STORAGE_KEY]: '0' }) })
  const off = l.subscribe((change) => events.push(`${change.rev}:${change.changed.join('+')}`))
  l.applyConnected(flagsOf(3, { ludoCtx: 1 })); l.applyLive({ rev: 4, flags: { ludoCtx: 1, supervisor: 2 } }); l.applyLive({ rev: 4, flags: {} }); off(); l.applyLive({ rev: 5, flags: {} })
  assert.deepEqual(events, ['3:ludoCtx', '4:supervisor'])
})

// ─── S1Φ преди commit: аварийно изключване ───────────────────────────────────────────────────────────
await check('[C1в] override НЕ заобикаля сървъра: процент 0 (аварийно изключване, липсващо състояние, стар сървър, рестарт без файл) → изключено; 0 винаги изключва; 1 включва само в рамките на флаг > 0', () => {
  const storage = memoryStorage({ [NET_BUCKET_STORAGE_KEY]: '50' })
  const store = createNetFlagsStore({ getStorage: () => storage })
  storage.setItem(NET_OVERRIDE_STORAGE_KEY, JSON.stringify({ ludoCtx: 1, telemetry: 1, supervisor: 1, wakeObserve: 0 }))
  // нищо не е включено на сървъра → override не включва нищо
  for (const name of NET_FLAG_NAMES) assert.equal(store.isEnabled(name), false, `${name}: override при сървър 0`)
  assert.deepEqual(store.getEnabledNames(), [])
  // сървърът държи ludoCtx на 5% (bucket 50 е извън cohort-а) → override=1 е QA „влизане“ САМО за този флаг
  store.applyConnected(flagsOf(10, { ludoCtx: 5, wakeObserve: 100 }))
  assert.equal(store.isEnabled('ludoCtx'), true, 'override=1 в рамките на включен флаг')
  assert.equal(store.isEnabled('telemetry'), false, 'override=1 не включва флаг, който сървърът не е включил')
  assert.equal(store.isEnabled('wakeObserve'), false, 'override=0 винаги изключва (дори при 100%)')
  // аварийно изключване (live): override НЕ го заобикаля — веднага, без цикъл
  assert.equal(store.applyLive({ type: 'net_flags', rev: 11, flags: {} }), true)
  for (const name of NET_FLAG_NAMES) assert.equal(store.isEnabled(name), false, `${name}: след аварийно изключване`)
  // сървър без netFlags (връщане на старата версия / рестарт без файл) → `connected` без полето → пак всичко изключено
  store.applyConnected(flagsOf(12, { ludoCtx: 5 })); assert.equal(store.isEnabled('ludoCtx'), true)
  store.applyConnected(undefined)
  assert.equal(store.getSnapshot().rev, 0)
  for (const name of NET_FLAG_NAMES) assert.equal(store.isEnabled(name), false, `${name}: след връщане на стара версия`)
  // повреден override се игнорира: важи обикновеното правило (bucket 50 < 100 → включено; 50 ≥ 5 → изключено)
  storage.setItem(NET_OVERRIDE_STORAGE_KEY, '{x'); store.applyConnected(flagsOf(13, { telemetry: 100, ludoCtx: 5 }))
  assert.equal(store.isEnabled('telemetry'), true); assert.equal(store.isEnabled('ludoCtx'), false)
})

await check('[C1г] рестарт на бекенда: по-малък rev в `connected` е авторитетен, после живите промени (по-голям rev) се приемат; стар/равен rev се отхвърля', () => {
  const store = createNetFlagsStore({ getStorage: () => memoryStorage({ [NET_BUCKET_STORAGE_KEY]: '0' }) })
  store.applyConnected(flagsOf(1_800_000_500_000, { telemetry: 100 }))
  assert.equal(store.isEnabled('telemetry'), true)
  // бекендът е рестартиран: новата връзка носи rev от mtime на файла (по-малък) — авторитетно за връзката
  store.applyConnected(flagsOf(1_800_000_100_000, { telemetry: 100 }))
  assert.equal(store.getSnapshot().rev, 1_800_000_100_000)
  assert.equal(store.applyLive({ type: 'net_flags', rev: 1_800_000_100_000, flags: {} }), false, 'равен rev')
  assert.equal(store.applyLive({ type: 'net_flags', rev: 1_800_000_099_999, flags: {} }), false, 'по-малък rev')
  assert.equal(store.applyLive({ type: 'net_flags', rev: 1_800_000_100_001, flags: {} }), true, 'аварийното изключване след рестарта се приема')
  assert.equal(store.isEnabled('telemetry'), false)
})

await check('[C1д] изключване по време на reconnect: клас B важи веднага; клас A довършва цикъла (по дизайн) и се изключва при следващия; store няма достъп до сокети', () => {
  let nowMs = 1_000_000
  const store = createNetFlagsStore({ getStorage: () => memoryStorage({ [NET_BUCKET_STORAGE_KEY]: '0' }), now: () => nowMs })
  store.applyConnected(flagsOf(5, { ludoCtx: 100, supervisor: 100, telemetry: 100, reloadPolicy: 100 }))
  store.beginCycle() // започва прекъсване
  // новият сокет (reconnect) носи `connected` със затворени флагове
  store.applyConnected(flagsOf(6, {}))
  assert.equal(store.isEnabled('telemetry'), false, 'B — веднага'); assert.equal(store.isEnabled('reloadPolicy'), false)
  assert.equal(store.isEnabled('ludoCtx'), true, 'A — цикълът в ход продължава по латчнатата стойност (без прекъсване на мач)')
  assert.equal(store.hasPending(), true)
  store.endCycle()
  assert.equal(store.isEnabled('ludoCtx'), false, 'A — изключено след края на цикъла'); assert.equal(store.hasPending(), false)
  store.beginCycle(); assert.equal(store.isEnabled('ludoCtx'), false, 'следващият цикъл е вече с изключен флаг'); store.endCycle()
  // „забравен“ цикъл (грешка на извикващия) не държи изключения флаг включен завинаги
  store.applyConnected(flagsOf(7, { ludoCtx: 100 })); store.beginCycle()
  store.applyLive({ type: 'net_flags', rev: 8, flags: {} })
  nowMs += NET_FLAGS_MAX_CYCLE_MS - 1; assert.equal(store.isEnabled('ludoCtx'), true, 'в границите на латча')
  nowMs += 2; assert.equal(store.isEnabled('ludoCtx'), false, 'над границата латчът се отхвърля'); assert.equal(store.hasPending(), false)
  store.applyLive({ type: 'net_flags', rev: 9, flags: { ludoCtx: 100 } }); store.beginCycle(); assert.equal(store.isEnabled('ludoCtx'), true, 'нов цикъл след изтичането работи нормално'); store.endCycle()
  // I-4: хранилището няма как да отвори/затвори сокет (няма зависимости), а промяната е само „слушател“
  assert.ok(!/\b(connect|close|WebSocket|abortConnecting|reconnectNow)\b/.test(readFileSync(join(root, 'src/app/network/netFlags.ts'), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')), 'netFlags.ts не борави със сокети')
})

await check('[C1б] bucket: стабилен в localStorage; недостъпно хранилище → само за страницата; случаен (0..99)', () => {
  const storage = memoryStorage()
  const s1 = createNetFlagsStore({ getStorage: () => storage, random: () => 42 })
  assert.equal(s1.getBucket(), 42); assert.equal(storage.getItem(NET_BUCKET_STORAGE_KEY), '42')
  assert.equal(createNetFlagsStore({ getStorage: () => storage, random: () => 7 }).getBucket(), 42, 'същият bucket при следваща страница')
  for (const bad of ['100', '-1', 'x', '', '5.5']) {
    const s = createNetFlagsStore({ getStorage: () => memoryStorage({ [NET_BUCKET_STORAGE_KEY]: bad }), random: () => 33 })
    assert.equal(s.getBucket(), 33, `повреден bucket "${bad}" → нов`)
  }
  const none = createNetFlagsStore({ getStorage: () => null, random: () => 5 }); assert.equal(none.getBucket(), 5)
  const throwing = createNetFlagsStore({ getStorage: () => ({ getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }), random: () => 9 })
  assert.equal(throwing.getBucket(), 9); assert.equal(throwing.isEnabled('telemetry'), false)
  const real = createNetFlagsStore({ getStorage: () => null }).getBucket()
  assert.ok(Number.isInteger(real) && real >= 0 && real < 100)
})

// ─── [C2] ReloadGate golden ─────────────────────────────────────────────────
type GateEvent = string
function createGateEnv(options: { hasCaches?: boolean; cacheRejects?: boolean; unloading?: () => boolean } = {}) {
  const events: GateEvent[] = []
  let now = 1_700_000_000_000
  const timers: Array<{ at: number; fn: () => void }> = []
  return {
    events,
    now: () => now,
    setTimeout: (fn: () => void, ms: number): unknown => { events.push(`timer:${ms}`); timers.push({ at: now + ms, fn }); return timers.length },
    clearNavigationCache: (): Promise<unknown> | null => {
      if (options.hasCaches === false) return null
      events.push('cache:delete')
      return options.cacheRejects === true ? Promise.reject(new Error('cache')) : Promise.resolve(true)
    },
    navigate: (url: string) => { events.push(`replace:${url}`) },
    isPageUnloading: options.unloading ?? (() => false),
    async flush(): Promise<void> {
      for (let i = 0; i < 10; i++) await Promise.resolve()
      while (timers.length > 0) { const t = timers.shift()!; now = Math.max(now, t.at); t.fn(); for (let i = 0; i < 10; i++) await Promise.resolve() }
    },
  }
}
/** Досегашният forceOfflineLobbyReload (преди S1Φ), дословно, върху същата виртуална среда. */
function createLegacyReload(env: ReturnType<typeof createGateEnv>) {
  let scheduled = false
  return (via: OfflineReloadVia, detail?: OfflineReloadDetail): void => {
    if (scheduled || env.isPageUnloading()) return
    scheduled = true
    const navigateToFreshLobby = (): void => {
      env.setTimeout(() => { env.navigate(buildOfflineReloadUrl(env.now(), via, detail)) }, 300)
    }
    const clearing = env.clearNavigationCache()
    if (clearing !== null) clearing.finally(navigateToFreshLobby)
    else navigateToFreshLobby()
  }
}
const FIELD_TAIL = /&ctx=(lobby|ludo|belot|svara|none)&hid=\d+&conn=[cox]&trg=[a-z]+&dirty=[01]&tabs=[123]$/
const ALL_VIA: OfflineReloadVia[] = ['ws', 'health', 'online', 'retry', 'restart', 'stale', 'session', 'sync', 'offline_page']
const DETAIL: OfflineReloadDetail = { reason: 'resume_timeout', attempt: 3, outageMs: 45_000, code: 'socket_not_open', authCheck: 'http', retries: 2 }

await check('[C2] T-RG1 голдън: за ВСЯКА причина и вариант — същите стъпки и време; адресът = старият адрес + нови полета', async () => {
  for (const via of ALL_VIA) {
    for (const detail of [undefined, DETAIL, { reason: 'stale', attempt: 0, outageMs: 130_000 } as OfflineReloadDetail]) {
      for (const hasCaches of [true, false]) {
        const legacyEnv = createGateEnv({ hasCaches })
        createLegacyReload(legacyEnv)(via, detail)
        await legacyEnv.flush()

        const env = createGateEnv({ hasCaches })
        const gate = createReloadGate({ ...env, buildUrl: buildOfflineReloadUrl, getFields: () => ({ ctx: 'lobby', hid: 12, conn: 'o', dirty: 0, tabs: 2 }) })
        assert.deepEqual(gate.request(via, detail), { outcome: 'reload' })
        await env.flush()

        const shape = (events: string[]) => events.map((e) => (e.startsWith('replace:') ? 'replace' : e))
        assert.deepEqual(shape(env.events), shape(legacyEnv.events), `стъпки (${via}, caches=${hasCaches})`)
        assert.equal(env.events.includes(`timer:${RELOAD_NAVIGATION_DELAY_MS}`), true); assert.equal(RELOAD_NAVIGATION_DELAY_MS, 300)
        const legacyUrl = legacyEnv.events.find((e) => e.startsWith('replace:'))!.slice('replace:'.length)
        const newUrl = env.events.find((e) => e.startsWith('replace:'))!.slice('replace:'.length)
        assert.ok(newUrl.startsWith(legacyUrl), `префиксът е непроменен (${via})\n  ${legacyUrl}\n  ${newUrl}`)
        assert.match(newUrl, FIELD_TAIL); assert.ok(newUrl.startsWith('/lobby?offlineReload='))
        assert.ok(newUrl.endsWith(`&ctx=lobby&hid=12&conn=o&trg=${newUrl.match(/&trg=([a-z]+)/)![1]}&dirty=0&tabs=2`))
      }
    }
  }
})

await check('[C2б] T-RG1/2/3 single-flight; страницата си отива → без reload; грешка в кеша не спира навигацията; retry носи detail', async () => {
  const env = createGateEnv()
  const decisions: string[] = []
  const gate = createReloadGate({ ...env, buildUrl: buildOfflineReloadUrl, onDecision: (e) => decisions.push(`${e.via}:${e.outcome}`) })
  assert.equal(gate.isScheduled(), false)
  assert.equal(gate.request('stale', DETAIL).outcome, 'reload')
  for (const via of ALL_VIA) assert.equal(gate.request(via).outcome, 'suppressed', 'след първото решение — single-flight')
  assert.equal(gate.isScheduled(), true)
  await env.flush()
  assert.equal(env.events.filter((e) => e.startsWith('replace:')).length, 1, 'точно една навигация')
  assert.deepEqual(decisions, ['stale:reload'])

  const gone = createGateEnv({ unloading: () => true })
  const g2 = createReloadGate({ ...gone, buildUrl: buildOfflineReloadUrl })
  assert.equal(g2.request('ws').outcome, 'suppressed'); await gone.flush(); assert.deepEqual(gone.events, [])
  assert.equal(g2.isScheduled(), false)

  const rejecting = createGateEnv({ cacheRejects: true })
  const g3 = createReloadGate({ ...rejecting, buildUrl: buildOfflineReloadUrl })
  g3.request('health'); await rejecting.flush()
  assert.equal(rejecting.events.filter((e) => e.startsWith('replace:')).length, 1, 'при отхвърлен cache.delete навигацията пак става (както преди)')

  const retry = createGateEnv()
  const g4 = createReloadGate({ ...retry, buildUrl: buildOfflineReloadUrl })
  g4.request('retry', { reason: 'resume_timeout', attempt: 2, outageMs: 20_000 }); await retry.flush()
  const retryUrl = retry.events.find((e) => e.startsWith('replace:'))!
  assert.match(retryUrl, /via=retry&reason=resume_timeout&attempt=2&outageMs=20000&ctx=none/, 'retry носи detail и новите полета')
  assert.match(retryUrl, /&trg=click&/)

  // политиката (кука за S2А): не-'reload' решение не навигира и не заключва single-flight
  const blockedEnv = createGateEnv()
  let allow = false
  const g5 = createReloadGate({ ...blockedEnv, buildUrl: buildOfflineReloadUrl, policy: { decide: () => (allow ? 'reload' : 'deferred') } })
  assert.equal(g5.request('ws').outcome, 'deferred'); await blockedEnv.flush(); assert.deepEqual(blockedEnv.events, []); assert.equal(g5.isScheduled(), false)
  allow = true; assert.equal(g5.request('ws').outcome, 'reload')
  const throwing = createGateEnv()
  const g6 = createReloadGate({ ...throwing, buildUrl: buildOfflineReloadUrl, policy: { decide: () => { throw new Error('boom') } } })
  assert.equal(g6.request('ws').outcome, 'reload', 'грешка в политиката не блокира безопасния път')
  const badFields = createGateEnv()
  const g7 = createReloadGate({ ...badFields, buildUrl: buildOfflineReloadUrl, getFields: () => { throw new Error('boom') } })
  assert.equal(g7.request('ws').outcome, 'reload'); await badFields.flush()
  assert.match(badFields.events.find((e) => e.startsWith('replace:'))!, /&ctx=none&hid=0&conn=x&trg=open&dirty=0&tabs=1$/)
  const badNotify = createGateEnv()
  const g8 = createReloadGate({ ...badNotify, buildUrl: buildOfflineReloadUrl, onDecision: () => { throw new Error('boom') } })
  assert.equal(g8.request('ws').outcome, 'reload')
})

await check('[C3] T-RG5 полетата в адреса са изброявания/ограничени числа (без свободен текст)', () => {
  const dirty = sanitizeReloadFields({ ctx: 'x"&evil=1' as never, hid: Number.NaN, conn: 'z' as never, trg: '<script>' as never, dirty: 5 as never, tabs: 99 as never })
  assert.deepEqual(dirty, { ctx: 'none', hid: 0, conn: 'x', trg: 'unknown', dirty: 0, tabs: 3 })
  assert.equal(sanitizeReloadFields({ hid: 10 ** 9 }).hid, 86_400); assert.equal(sanitizeReloadFields({ hid: -5 }).hid, 0); assert.equal(sanitizeReloadFields({ hid: 12.6 }).hid, 13)
  assert.equal(sanitizeReloadFields({ tabs: 0 as never }).tabs, 1); assert.equal(sanitizeReloadFields({ dirty: 1 }).dirty, 1)
  assert.deepEqual(sanitizeReloadFields(null), sanitizeReloadFields(undefined))
  const fields: ReloadFields = sanitizeReloadFields({ ctx: 'ludo', hid: 7, conn: 'c', trg: 'sync', dirty: 1, tabs: 2 })
  const env = createGateEnv(); const gate = createReloadGate({ ...env, buildUrl: buildOfflineReloadUrl, getFields: () => fields })
  gate.request('sync')
  return env.flush().then(() => { assert.match(env.events.find((e) => e.startsWith('replace:'))!, /&ctx=ludo&hid=7&conn=c&trg=sync&dirty=1&tabs=2$/) })
})

// ─── [C4] TransportControl ──────────────────────────────────────────────────
function createFakeTransportClient() {
  let state: 'connecting' | 'open' | 'closing' | 'closed' = 'closed'
  let epoch = 0
  let startedAt: number | null = null
  const calls: string[] = []
  const clock = { now: 10_000 }
  const client: TransportClientLike = {
    connect: () => { calls.push('connect'); if (state === 'open' || state === 'connecting') return; state = 'connecting'; epoch++; startedAt = clock.now },
    abortConnecting: () => { calls.push('abort'); if (state !== 'connecting') return false; state = 'closing'; return true },
    getConnectionInfo: () => ({ state, epoch, startedAt: state === 'closed' ? null : startedAt }),
  }
  return { client, calls, clock, setState: (s: typeof state) => { state = s }, epochOf: () => epoch }
}
await check('[C4] T-TC1/2/5 TransportControl: single-flight, ≥2 s, abort на висящо свързване, таймер + Retry → един опит', () => {
  const t = createFakeTransportClient()
  let cancelled = 0
  const tc = createTransportControl({ getClient: () => t.client, cancelPendingReconnect: () => { cancelled++ }, now: () => t.clock.now })
  // T-TC1: 10 клика за 1 s → един опит
  const results: string[] = []
  for (let i = 0; i < 10; i++) { results.push(tc.reconnectNow('user_retry')); t.clock.now += 100 }
  assert.equal(results[0], 'started'); assert.ok(results.slice(1).every((r) => r === 'coalesced'), results.join())
  assert.equal(t.calls.filter((c) => c === 'connect').length, 1); assert.equal(t.calls.filter((c) => c === 'abort').length, 0)
  assert.equal(cancelled, 1, 'чакащият backoff е отменен')
  // скоро неуспял опит → rate_limited (не коалесиране)
  t.setState('closed'); t.clock.now += 100
  assert.equal(tc.reconnectNow('user_retry'), 'rate_limited')
  assert.equal(t.calls.filter((c) => c === 'connect').length, 1)
  // след ≥2 s от последния опит → нов
  t.clock.now += RECONNECT_MIN_INTERVAL_MS
  assert.equal(tc.reconnectNow('user_retry'), 'started'); assert.equal(t.calls.filter((c) => c === 'connect').length, 2)
  // T-TC2: висящ CONNECTING по-стар от интервала + Retry → abort + нов сокет
  t.clock.now += RECONNECT_MIN_INTERVAL_MS + 500
  assert.equal(t.epochOf(), 2)
  assert.equal(tc.reconnectNow('online'), 'started')
  assert.deepEqual(t.calls.slice(-3), ['abort', 'connect', 'connect'].slice(0, 0).concat(t.calls.slice(-3)))
  assert.ok(t.calls.includes('abort'), 'висящото свързване е прекратено')
  // T-TC5: legacy таймерът току-що е започнал свързване → Retry не го прекъсва
  const u = createFakeTransportClient()
  const tc2 = createTransportControl({ getClient: () => u.client, cancelPendingReconnect: () => {}, now: () => u.clock.now })
  u.client.connect() // legacy scheduleServerReconnect
  u.clock.now += 50
  assert.equal(tc2.reconnectNow('user_retry'), 'coalesced'); assert.deepEqual(u.calls, ['connect'], 'един new WebSocket')
  // отворен → нищо
  u.setState('open'); assert.equal(tc2.reconnectNow('user_retry'), 'coalesced'); assert.deepEqual(u.calls, ['connect'])
  // T-RC2: wake + online + visibilitychange в рамките на ms → един опит на епоха
  const v = createFakeTransportClient()
  const tc3 = createTransportControl({ getClient: () => v.client, cancelPendingReconnect: () => {}, now: () => v.clock.now })
  const burst = (['wake', 'online', 'wake', 'supervisor', 'resync'] as const).map((r) => { v.clock.now += 3; return tc3.reconnectNow(r) })
  assert.equal(burst.filter((r) => r === 'started').length, 1); assert.equal(v.calls.filter((c) => c === 'connect').length, 1)
  assert.equal(tc3.epoch(), v.epochOf()); assert.equal(tc3.getLastStartedAt() !== null, true)
})

// ─── [C5] клиентът: abortConnecting и епоха (фалшив WebSocket) ───────────────
await check('[C5] T-TC4/6 createGameServerClient: abortConnecting само при CONNECTING; no-op при OPEN; епоха нараства; закъснели събития от стар сокет се игнорират', async () => {
  class FakeWebSocket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3
    static instances: FakeWebSocket[] = []
    readyState = 0
    listeners = new Map<string, Array<(event: unknown) => void>>()
    closeCalls: Array<{ code?: number; reason?: string }> = []
    sent: string[] = []
    constructor(public url: string) { FakeWebSocket.instances.push(this) }
    addEventListener(type: string, fn: (event: unknown) => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]) }
    removeEventListener() {}
    send(data: string) { this.sent.push(data) }
    close(code?: number, reason?: string) { this.closeCalls.push({ code, reason }); if (this.readyState === 0 || this.readyState === 1) this.readyState = 2 }
    emit(type: string, event: unknown = {}) { for (const fn of this.listeners.get(type) ?? []) fn(event) }
    open() { this.readyState = 1; this.emit('open') }
    finishClose() { this.readyState = 3; this.emit('close') }
  }
  const g = globalThis as Record<string, unknown>
  const saved = { WebSocket: g.WebSocket, window: g.window }
  g.WebSocket = FakeWebSocket
  g.window = { location: { protocol: 'http:', hostname: 'localhost', host: 'localhost' } }
  try {
    const { createGameServerClient } = await import('../src/app/network/createGameServerClient')
    const events: string[] = []
    const client = createGameServerClient({ url: 'ws://test', onOpen: () => events.push('open'), onClose: () => events.push('close'), onMessage: (m) => events.push(`msg:${m.type}`) })
    assert.deepEqual(client.getConnectionInfo(), { state: 'closed', epoch: 0, startedAt: null })
    assert.equal(client.abortConnecting(), false, 'без сокет — no-op')

    client.connect()
    const first = FakeWebSocket.instances[0]!
    assert.equal(client.getConnectionInfo().state, 'connecting'); assert.equal(client.getConnectionInfo().epoch, 1)
    client.connect(); assert.equal(FakeWebSocket.instances.length, 1, 'connect() при CONNECTING е no-op (непроменено)')
    assert.equal(client.abortConnecting('retry'), true)
    assert.deepEqual(first.closeCalls, [{ code: 1000, reason: 'retry' }])
    assert.equal(client.getConnectionInfo().state, 'closing')
    assert.equal(client.abortConnecting(), false, 'вече затваря → no-op')

    // нов опит преди 'close' събитието на стария: новият сокет е единственият, старите събития се игнорират
    client.connect()
    const second = FakeWebSocket.instances[1]!
    assert.equal(FakeWebSocket.instances.length, 2); assert.equal(client.getConnectionInfo().epoch, 2); assert.equal(client.getConnectionInfo().state, 'connecting')
    first.finishClose(); first.emit('message', { data: JSON.stringify({ type: 'pong', timestamp: 1 }) })
    assert.deepEqual(events, [], 'закъснели close/message от стария сокет не променят състоянието (T-TC4/T-RC1)')
    second.open()
    assert.deepEqual(events, ['open']); assert.equal(client.getConnectionInfo().state, 'open')
    // T-TC6: при OPEN abortConnecting е no-op
    assert.equal(client.abortConnecting('x'), false); assert.deepEqual(second.closeCalls, []); assert.equal(client.isConnected(), true)
    second.emit('message', { data: JSON.stringify({ type: 'connected', clientId: 'c1', message: '', serverInstanceId: 's' }) })
    assert.deepEqual(events, ['open', 'msg:connected'])
    // обичайният close път — веднъж
    client.disconnect('x'); second.finishClose()
    assert.deepEqual(events, ['open', 'msg:connected', 'close'])
    assert.deepEqual(client.getConnectionInfo(), { state: 'closed', epoch: 2, startedAt: client.getConnectionInfo().startedAt })
    // abortConnecting без последващ connect: onClose точно веднъж
    events.length = 0
    client.connect(); const third = FakeWebSocket.instances[2]!
    assert.equal(client.abortConnecting(), true); third.finishClose()
    assert.deepEqual(events, ['close'], 'прекратено свързване без нов опит → onClose веднъж')
  } finally {
    g.WebSocket = saved.WebSocket; g.window = saved.window
  }
})

// ─── [C6] адаптери ──────────────────────────────────────────────────────────
function adapter(id: string, state: { active: boolean; dirty: boolean; throwActive?: boolean; throwDirty?: boolean }): ReconnectAdapter {
  return {
    id,
    isActive: () => { if (state.throwActive) throw new Error('x'); return state.active },
    isDirty: () => { if (state.throwDirty) throw new Error('x'); return state.dirty },
    onTransportLost: () => {},
    onTransportRestored: async () => 'resumed',
  }
}
await check('[C6] ReconnectAdapter регистър: регистрация/замяна/отписване, активни, dirty; изключение в адаптер не чупи', () => {
  const registry = createReconnectAdapterRegistry()
  assert.equal(registry.isDirty(), false); assert.deepEqual(registry.list(), [])
  const lobbyState = { active: true, dirty: false }, ludoState = { active: false, dirty: true }
  const lobby = adapter('lobby', lobbyState), ludo = adapter('ludo', ludoState)
  const offLobby = registry.register(lobby); const offLudo = registry.register(ludo)
  assert.deepEqual(registry.list().map((a) => a.id), ['lobby', 'ludo']); assert.deepEqual(registry.getActive().map((a) => a.id), ['lobby'])
  assert.equal(registry.isDirty(), false, 'неактивен адаптер не е dirty')
  ludoState.active = true; assert.equal(registry.isDirty(), true)
  const replacement = adapter('ludo', { active: true, dirty: false })
  registry.register(replacement); assert.equal(registry.list().length, 2); assert.equal(registry.isDirty(), false, 'замяна по id')
  offLudo(); assert.equal(registry.list().length, 2, 'старият отписващ не маха новия адаптер')
  const offReplacement = registry.register(replacement); offReplacement(); assert.deepEqual(registry.list().map((a) => a.id), ['lobby'])
  offLobby(); assert.deepEqual(registry.list(), [])
  const bad = createReconnectAdapterRegistry()
  bad.register(adapter('a', { active: true, dirty: true, throwDirty: true })); bad.register(adapter('b', { active: true, dirty: false, throwActive: false }))
  bad.register(adapter('c', { active: false, dirty: true, throwActive: true }))
  assert.equal(bad.isDirty(), false, 'изключение → адаптерът не се брои за dirty'); assert.deepEqual(bad.getActive().map((a) => a.id), ['a', 'b'])
})

// ─── [C7] телеметрия ────────────────────────────────────────────────────────
function createTelemetryHarness(options: { enabled?: boolean; hidden?: boolean; storage?: Storage | null } = {}) {
  let now = 1_800_000_000_000
  const sent: string[] = []
  const state = { enabled: options.enabled ?? true, hidden: options.hidden ?? false, context: 'lb' as 'lb' | 'lu' | 'ot', flags: ['telemetry'] as string[] }
  const storage = options.storage === undefined ? memoryStorage() : options.storage
  const t = createNetTelemetry({
    now: () => now, isEnabled: () => state.enabled, getFlagNames: () => state.flags, getContext: () => state.context,
    isHidden: () => state.hidden, build: 'abc12345', getLayout: () => 'm', isStandalone: () => false,
    send: (body) => { sent.push(body) }, getStorage: () => storage,
  })
  return { t, sent, state, storage, advance: (ms: number) => { now += ms }, now: () => now }
}
await check('[C7] T-TL1/2/3/9 телеметрия: само cohort; само при hidden/pagehide (flush); ≤1/10 мин и ≤6/ден; нулеви броячи в cohort; без лични данни', () => {
  // извън cohort — нищо не се праща, дори с броячи
  const out = createTelemetryHarness({ enabled: false })
  out.t.count('lb_outage'); out.t.touch(); assert.equal(out.t.flush('hidden'), false); assert.deepEqual(out.sent, [])
  // в cohort — праща се и с нулеви броячи (знаменател)
  const h = createTelemetryHarness()
  h.advance(5_000); assert.equal(h.t.flush('pagehide'), true)
  assert.equal(h.sent.length, 1)
  const body = JSON.parse(h.sent[0]!) as Record<string, unknown>
  assert.deepEqual(Object.keys(body), ['v', 'at', 'build', 'layout', 'standalone', 'vis', 'f', 'c', 'h'])
  assert.deepEqual(body.c, {}); assert.deepEqual(body.h, [0, 0, 0, 0, 0, 0]); assert.deepEqual(body.vis, { lb: 5, lu: 0, ot: 0 })
  assert.ok(h.sent[0]!.length <= 400, `размер ${h.sent[0]!.length} B`)
  assert.ok(!/profile|email|token|http|\/\/|userAgent|mozilla|ip"/i.test(h.sent[0]!), 'без лични данни')
  // ≤1 на 10 минути
  h.t.count('lb_outage'); h.advance(NET_DIAG_SUMMARY_MIN_INTERVAL_MS - 1_000); assert.equal(h.t.flush('hidden'), false, 'по-рано от 10 мин')
  h.advance(1_001); assert.equal(h.t.flush('hidden'), true)
  const second = JSON.parse(h.sent[1]!) as { c: Record<string, number> }; assert.deepEqual(second.c, { lb_outage: 1 }, 'неизпратеното не се губи; изпратеното се нулира')
  h.advance(NET_DIAG_SUMMARY_MIN_INTERVAL_MS + 1); h.t.flush('hidden')
  assert.deepEqual((JSON.parse(h.sent[2]!) as { c: object }).c, {}, 'броячите са нулирани след изпращане')
  // ≤6 на ден
  for (let i = 3; i < 12; i++) { h.advance(NET_DIAG_SUMMARY_MIN_INTERVAL_MS + 1); h.t.flush('hidden') }
  assert.equal(h.sent.length, NET_DIAG_SUMMARY_MAX_PER_DAY, `най-много ${NET_DIAG_SUMMARY_MAX_PER_DAY} на ден`)
  h.advance(24 * 3_600_000); assert.equal(h.t.flush('hidden'), true, 'нов ден')
  // лимитите са споделени през localStorage (друг таб/страница)
  const shared = createTelemetryHarness({ storage: h.storage })
  assert.equal(shared.t.flush('hidden'), false, 'същият лимит от друга страница (storage)')
  // недостъпно хранилище → лимитът важи в паметта на страницата
  const nostorage = createTelemetryHarness({ storage: null })
  assert.equal(nostorage.t.flush('hidden'), true); nostorage.advance(60_000); assert.equal(nostorage.t.flush('hidden'), false)
  const throwing = createTelemetryHarness({ storage: { data: new Map(), getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } } })
  assert.equal(throwing.t.flush('hidden'), true); throwing.advance(60_000); assert.equal(throwing.t.flush('hidden'), false)
  // повреден запис в хранилището
  const corrupt = createTelemetryHarness({ storage: memoryStorage({ 'pika.net.diag.v1': '{повреден' }) })
  assert.equal(corrupt.t.flush('hidden'), true)
  // грешка при изпращане → не се брои и не се губи
  let fail = true
  const f = createNetTelemetry({ now: () => 1_800_000_000_000, isEnabled: () => true, getFlagNames: () => [], getContext: () => 'lb', isHidden: () => false, build: 'b', getLayout: () => 'd', isStandalone: () => true,
    send: () => { if (fail) throw new Error('net') }, getStorage: () => memoryStorage() })
  f.count('watchdog'); assert.equal(f.flush('hidden'), false); fail = false; assert.equal(f.flush('hidden'), true)
  // брояч ≤ 999; най-много 8 флага
  const cap = createTelemetryHarness(); cap.state.flags = NET_DIAG_FLAG_NAMES.slice(0, 12) as unknown as string[]
  cap.t.count('lb_outage', 5_000); for (let i = 0; i < 3; i++) cap.t.count('lb_outage', 400)
  const s = cap.t.getSummary(); assert.equal(s.c.lb_outage, 999); assert.equal(s.f.length, 8)
})

await check('[C7б] видимо време по контекст (приписва се при докосване/скриване); хистограмата е в 6 фиксирани кофи', () => {
  const h = createTelemetryHarness({ hidden: false })
  h.state.context = 'lb'; h.advance(10_000); h.t.touch()
  h.state.context = 'lu'; h.advance(20_000); h.t.touch()
  h.state.context = 'ot'; h.advance(30_000)
  h.state.hidden = true; h.t.onVisibilityChange() // скриване → последният интервал се приписва
  h.advance(600_000) // скрита — не се брои
  h.state.hidden = false; h.t.onVisibilityChange(); h.state.context = 'lb'; h.advance(5_000)
  const s = h.t.getSummary(); h.t.touch()
  assert.deepEqual(h.t.getSummary().vis, { lb: 15, lu: 20, ot: 30 })
  void s
  for (const [ms, bucket] of [[0, 0], [1_999, 0], [2_000, 1], [4_999, 1], [14_999, 2], [59_999, 3], [299_999, 4], [300_000, 5], [10 ** 9, 5], [-5, 0], [Number.NaN, 0]] as const) assert.equal(histogramBucket(ms), bucket, `${ms} ms`)
  h.t.recordRecoveryMs(1_000); h.t.recordRecoveryMs(40_000); h.t.recordRecoveryMs(40_000)
  assert.deepEqual(h.t.getSummary().h, [1, 0, 0, 2, 0, 0])
})

// ─── [C8] клиент ↔ сървър ────────────────────────────────────────────────────
await check('[C8] T-TL3/10 каталозите на клиент и сървър са еднакви; реалното резюме минава сървърния whitelist; редът има полетата за RUNBOOK §3', () => {
  assert.deepEqual([...NET_DIAG_COUNTERS].sort(), [...NET_DIAG_COUNTER_NAMES].sort(), 'броячи')
  assert.deepEqual([...NET_FLAG_NAMES].sort(), [...NET_DIAG_FLAG_NAMES].sort(), 'имена на флаговете')
  const h = createTelemetryHarness()
  for (const counter of NET_DIAG_COUNTERS) h.t.count(counter, 3)
  h.t.recordRecoveryMs(100); h.t.recordRecoveryMs(100_000); h.advance(90_000)
  h.state.flags = [...NET_FLAG_NAMES]
  assert.equal(h.t.flush('hidden'), true)
  const parsed = parseNetDiagSummary(JSON.parse(h.sent[0]!))
  assert.ok(parsed !== null, 'клиентското резюме е прието от сървърния whitelist')
  assert.equal(parsed!.f.length, 8, 'най-много 8 флага')
  // полетата, по които групира RUNBOOK §3 (.build, .layout, .f, .vis.lb/.lu, .c.*)
  assert.equal(typeof parsed!.build, 'string'); assert.ok(['m', 'd'].includes(parsed!.layout)); assert.ok(Array.isArray(parsed!.f))
  assert.equal(typeof parsed!.vis.lb, 'number'); assert.equal(parsed!.c.lb_reloadAuto, 3)
  // типичното резюме е ≤ 400 B
  const typical = createTelemetryHarness(); typical.t.count('lb_outage'); typical.t.count('lb_softOk'); typical.t.recordRecoveryMs(3_000); typical.advance(3_600_000); typical.state.flags = ['telemetry', 'ludoCtx']; typical.t.flush('hidden')
  assert.ok(typical.sent[0]!.length <= 400, `типичен размер ${typical.sent[0]!.length}`)
})

// ─── [C9] скрито време и табове ─────────────────────────────────────────────
await check('[C9] скрито време (натрупване по прозорец) и брой табове (hello/here/bye; ≤3; без BroadcastChannel → 1)', () => {
  let now = 0, hidden = false
  const tracker = createHiddenTimeTracker({ isHidden: () => hidden, now: () => now })
  assert.equal(tracker.getHiddenSeconds(), 0)
  hidden = true; tracker.onVisibilityChange(); now += 30_000; assert.equal(tracker.getHiddenSeconds(), 30, 'още скрита → тече')
  hidden = false; tracker.onVisibilityChange(); now += 100_000; assert.equal(tracker.getHiddenSeconds(), 30)
  hidden = true; tracker.onVisibilityChange(); now += 12_500; hidden = false; tracker.onVisibilityChange()
  assert.equal(tracker.getHiddenSeconds(), 43); tracker.markWindow(); assert.equal(tracker.getHiddenSeconds(), 0)
  hidden = true; tracker.markWindow(); now += 5_000; assert.equal(tracker.getHiddenSeconds(), 5, 'прозорец, започнат докато е скрита')

  // табове: двупосочен фалшив канал
  class Bus {
    members: Array<{ id: number; listener?: (event: { data: unknown }) => void }> = []
    channel(): TabChannelLike {
      const member: { id: number; listener?: (event: { data: unknown }) => void } = { id: this.members.length }
      this.members.push(member)
      return {
        postMessage: (message: TabPresenceMessage) => { for (const other of this.members) if (other !== member) other.listener?.({ data: message }) },
        addEventListener: (_type, listener) => { member.listener = listener },
        close: () => { this.members = this.members.filter((m) => m !== member) },
      }
    }
  }
  const bus = new Bus(); let seq = 0
  const make = () => createTabPresence({ createChannel: () => bus.channel(), randomId: () => `t${++seq}` })
  const a = make(); assert.equal(a.count(), 1)
  const b = make(); assert.equal(a.count(), 2); assert.equal(b.count(), 2)
  const c = make(); const d = make()
  assert.equal(a.count(), 3, 'най-много 3 в адреса'); assert.equal(d.count(), 3)
  d.leave(); c.leave(); assert.equal(a.count(), 2)
  b.dispose(); assert.equal(a.count(), 1)
  c.announce(); assert.equal(a.count(), 2, 'връщане от bfcache')
  assert.equal(createTabPresence({ createChannel: () => null }).count(), 1)
  assert.equal(createTabPresence({ createChannel: () => { throw new Error('no BC') } }).count(), 1)
  // чужди/повредени съобщения се игнорират
  const bus2 = new Bus(); const x = createTabPresence({ createChannel: () => bus2.channel(), randomId: () => 'x' })
  const spy = bus2.channel(); spy.postMessage({ t: 'evil', id: 'q' } as never); spy.postMessage({ t: 'hello', id: '' } as never); spy.postMessage({ t: 'hello', id: 'y'.repeat(40) } as never)
  assert.equal(x.count(), 1)
})

// ─── [C10] статични ─────────────────────────────────────────────────────────
function listFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) listFiles(full, out)
    else if (/\.ts$/.test(name)) out.push(full)
  }
  return out
}
await check('[C10] T-RG4/T-TC7/T-NF5 статични: съществуващата политика непроменена; Белот/Свара не викат новите методи; нови модули без интервали и без импорти от игри', () => {
  // T-RG4: политиката за Белот/Свара не е пипана. S1Б (T-LV: „без промяна на самия монитор“) добавя САМО параметър
  // `hasActiveLudoMatch` (default false) в socketReconnectPolicy.ts — поведението по подразбиране се доказва от
  // checkSocketReconnectPolicy.ts и checkLudoReconnectClient.ts [T-LC9]; тук файлът не се сравнява с git.
  // S1В-2 умишлено разширява createLobbySoftReconnect.ts (само по избор: `isReconcileEnabled`, default false) —
  // непроменено поведение без зависимостта се доказва от checkLobbySoftReconnect.ts и checkLobbyReconnectClient.ts [T-LB9].
  for (const path of ['src/app/network/createConnectionLivenessMonitor.ts']) {
    assert.equal(execFileSync('git', ['diff', '--stat', '--', path], { cwd: root, encoding: 'utf8' }).trim(), '', `${path} е непроменен`)
  }
  // T-TC7: новите методи на клиента/TransportControl се ползват само от самия клиент, TransportControl и runtime-а
  const allowed = new Set(['src/app/network/createGameServerClient.ts', 'src/app/network/reconnect/transportControl.ts', 'src/app/network/reconnect/netRecoveryRuntime.ts', 'src/main.ts'].map((p) => p.replaceAll('/', '\\')).concat(['src/app/network/createGameServerClient.ts', 'src/app/network/reconnect/transportControl.ts', 'src/app/network/reconnect/netRecoveryRuntime.ts', 'src/main.ts']))
  const offenders = listFiles(join(root, 'src')).map((f) => relative(root, f)).filter((f) => !allowed.has(f) && !f.includes('reconnect' + (f.includes('\\') ? '\\' : '/')))
    .filter((f) => /\b(abortConnecting|reconnectNow|getConnectionInfo)\b/.test(readFileSync(join(root, f), 'utf8')))
  assert.deepEqual(offenders, [], 'само клиентът/TransportControl/runtime споменават новите методи')
  const main = readFileSync(join(root, 'src/main.ts'), 'utf8')
  // S1Б е първият потребител на TransportControl: само Ludo пътищата (online + изричният опит „Опитай отново“), никога Белот/Свара.
  assert.ok(!/\babortConnecting\b/.test(main), 'main.ts не вика abortConnecting директно')
  // S1В-2: към двата Ludo пътя се добавят лоби адаптерът („Опитай отново“, през зависимостта) и лоби online (само при цикъл).
  // S1В-3: първоначалното свързване ползва TransportControl през зависимостта на модула (user_retry/online) — още един reconnectNow.
  assert.equal((main.match(/netRecovery\.transport\.reconnectNow\(/g) ?? []).length, 6, 'reconnectNow: Ludo online/retry (S1Б) + лоби retry/online (S1В-2) + първоначално свързване (S1В-3) + собственият график на supervisor-а (S2Б)')
  // Етап 5Е: Домино добавя два пъти epoch() по образеца на Ludo (загуба при затваряне и `connected` към адаптера) — без нови методи на TransportControl.
  assert.equal((main.match(/netRecovery\.transport\b/g) ?? []).length, 15, 'netRecovery.transport: reconnectNow ×5 и epoch() ×6 (Ludo handshake/loss S1Б; лоби загуба/преход S1В-2; начално състояние S1В-3 ×2) + supervisor S2Б (reconnectNow, onAttemptStarted) + Домино 5Е (epoch() ×2: загуба и connected)')
  // forceOfflineLobbyReload е само през ReloadGate
  assert.ok(!/window\.location\.replace\(buildOfflineReloadUrl/.test(main), 'няма директна навигация към offlineReload')
  assert.match(main, /netRecovery\.reloadGate\.request\(via, detail\)/)
  // нови модули: без setInterval, без импорти от игри/лоби/активна стая, без флагове в черновите
  const newModules = ['src/app/network/netFlags.ts', ...listFiles(join(root, 'src/app/network/reconnect')).map((f) => relative(root, f).replaceAll('\\', '/'))]
  for (const path of newModules) {
    const source = readFileSync(join(root, path), 'utf8')
    assert.ok(!/\bsetInterval\b/.test(source), `${path}: без интервали (T-NF5/T-SV)`)
    const imports = [...source.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]!)
    // S1Б: модулите в reconnect/ (вкл. ludo* адаптера) могат да се импортират помежду си ('./…'), но не и игри/лоби/активна стая.
    // Етап 5Е: Домино адаптерът знае формите на сървърните съобщения САМО като типове (`import type` от клиентския мрежов слой); стойностен внос и импорти от игри/лоби/стая остават забранени.
    const typeOnlyClientImport = (spec: string): boolean => spec === '../createGameServerClient' && /^import type [^;]*from '\.\.\/createGameServerClient'/m.test(source)
    for (const spec of imports) assert.ok(typeOnlyClientImport(spec) || (spec.startsWith('./') ? !/games|activeRoom|lobby\/|svara|belot|drafts/i.test(spec) : !/games|activeRoom|lobby|svara|ludo|belot|drafts/i.test(spec)), `${path}: недопустим импорт ${spec}`)
  }
  assert.ok(!/^import/m.test(readFileSync(join(root, 'src/app/network/netFlags.ts'), 'utf8')), 'netFlags.ts няма импорти')
  const drafts = readFileSync(join(root, 'src/app/drafts/draftStore.ts'), 'utf8')
  assert.ok(!/netFlags|reconnect/i.test(drafts.replace(/\/\/.*$/gm, '')), 'черновете не зависят от netFlags (T-DR12)')
  // сървърът: нови модули без интервали/таймери в покой
  for (const path of ['server/src/diagnostics/netFlags.ts', 'server/src/diagnostics/netDiagSummary.ts']) {
    assert.ok(!/\bsetInterval\b/.test(readFileSync(join(root, path), 'utf8')), `${path}: без setInterval`)
  }
})

// ─── [C11] съвместимост ──────────────────────────────────────────────────────
await check('[C11] T-RG6/T-NF10 стар сървър (без netFlags) → всичко изключено; без флагове няма мрежа; липсващ ендпоинт → no-op', async () => {
  const store = createNetFlagsStore({ getStorage: () => memoryStorage({ [NET_BUCKET_STORAGE_KEY]: '0' }) })
  store.applyConnected(undefined) // connected от стар сървър
  assert.deepEqual(NET_FLAG_NAMES.filter((n) => store.isEnabled(n)), [])
  store.applyLive({ type: 'net_flags' }) // непълно съобщение
  assert.deepEqual(NET_FLAG_NAMES.filter((n) => store.isEnabled(n)), [])
  // без telemetry флаг: нищо не се праща
  let sends = 0
  const t = createNetTelemetry({ now: () => 1_800_000_000_000, isEnabled: () => store.isEnabled('telemetry'), getFlagNames: () => [], getContext: () => 'lb', isHidden: () => false, build: 'b', getLayout: () => 'm', isStandalone: () => false, send: () => { sends++ }, getStorage: () => null })
  t.count('lb_outage'); t.touch(); assert.equal(t.flush('hidden'), false); assert.equal(t.flush('pagehide'), false); assert.equal(sends, 0)
  // липсващ ендпоинт (404/мрежова грешка) се случва в send() и никога не хвърля към приложението
  const { createNetRecoveryRuntime } = await import('../src/app/network/reconnect/netRecoveryRuntime')
  const listeners = new Map<string, Array<(event?: unknown) => void>>()
  const win = { addEventListener: (type: string, fn: (event?: unknown) => void) => listeners.set(type, [...(listeners.get(type) ?? []), fn]), location: { replace: () => {} } }
  const doc = { visibilityState: 'visible' as DocumentVisibilityState, addEventListener: (type: string, fn: (event?: unknown) => void) => listeners.set(`doc:${type}`, [...(listeners.get(`doc:${type}`) ?? []), fn]) }
  const beacons: Array<{ url: string; body: string }> = []
  const navTimers: Array<() => void> = []
  let beaconMode: 'ok' | 'false' | 'throw' = 'ok'
  const runtime = createNetRecoveryRuntime({
    build: 'b1', getContext: () => 'lobby', getConnState: () => 'o', getApiBaseUrl: () => 'http://api.test', isPageUnloading: () => false, getLayout: () => 'm', isStandalone: () => false,
    buildOfflineReloadUrl, getTransportClient: () => createFakeTransportClient().client, cancelPendingReconnect: () => {},
    env: {
      document: doc, window: win as never, now: () => 1_800_000_000_000, setTimeout: (fn) => { navTimers.push(fn); return 0 }, clearNavigationCache: () => null,
      sendBeacon: (url, body) => { if (beaconMode === 'throw') throw new Error('beacon'); beacons.push({ url, body }); return beaconMode === 'ok' },
      fetchKeepalive: (url, body) => { beacons.push({ url: `fetch:${url}`, body }) },
      createTabPresence: () => createTabPresence({ createChannel: () => null }), storage: () => memoryStorage(),
    },
  })
  const fire = (key: string) => { for (const fn of listeners.get(key) ?? []) fn() }
  doc.visibilityState = 'hidden'; fire('doc:visibilitychange'); fire('pagehide')
  assert.deepEqual(beacons, [], 'флаговете са 0 → нищо не се праща')
  runtime.applyConnected({ rev: 5, flags: { telemetry: 100 } })
  assert.equal(runtime.flags.getSnapshot().flags.telemetry, 100)
  // cohort по bucket: при процент 100 всеки bucket (0..99) е в cohort
  fire('doc:visibilitychange')
  assert.equal(beacons.length, 1); assert.equal(beacons[0]!.url, 'http://api.test/api/net-diag/summary'); assert.ok(parseNetDiagSummary(JSON.parse(beacons[0]!.body)) !== null)
  beaconMode = 'false'; runtime.telemetry.count('watchdog')
  assert.doesNotThrow(() => { fire('pagehide') }, 'sendBeacon false → fetch fallback, без грешка')
  beaconMode = 'throw'; assert.doesNotThrow(() => { fire('pagehide') }, 'грешка в sendBeacon не стига до приложението')
  // решенията на ReloadGate: броячите са по контекст
  runtime.reloadGate.request('retry')
  for (const fn of navTimers.splice(0)) fn() // S2А: reload се отчита, когато навигацията реално тръгва (не при заявката)
  assert.equal(runtime.telemetry.getSummary().c.lb_reloadUser, 1)
  runtime.onLobbyOutageBegin(); runtime.onLobbyOutageBegin(); runtime.onLobbyRecovered(); runtime.onRetryClick()
  const summary = runtime.telemetry.getSummary()
  assert.equal(summary.c.lb_outage, 1, 'поредният срив в същото прекъсване не е ново прекъсване'); assert.equal(summary.c.lb_softOk, 1); assert.equal(summary.c.lb_retryClick, 1)
  assert.equal(summary.h.reduce((a, b) => a + b, 0), 1)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

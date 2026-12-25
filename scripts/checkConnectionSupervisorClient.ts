/**
 * checkConnectionSupervisorClient.ts — S2Б (net-recovery): ConnectionSupervisor — чисти проверки (виртуален часовник).
 *
 *  [S1]  T-SV1  watchdog: висящо CONNECTING се прекъсва след 9 s (веднъж, само същият сокет); срокът расте 9→13→18→25 s; бавна, но работеща връзка се свързва; boot само при латчнати флагове
 *  [S2]  T-SV2  backoff 1→2→4→8→15 s с ±25% jitter; override от синхронизацията; нулиране САМО след ≥30 s стабилност; мигаща връзка продължава да расте
 *  [S3]  T-SV3  няма опити офлайн/скрито; възобновяване при online/видима страница с разпръскване ≤1 s и разстояние ≥1 s
 *  [S4]  T-SV5  събуждане: сигналите в 250 ms се сливат в ЕДНА проверка; ping 3 s; без отговор → изоставяне; отговор/скорошен трафик → нищо; замразен таб → нов ping с пълен срок
 *  [S5]  T-SV6  wakeObserve само брои (без ping); без флаговете нищо; wakeAct действа; контекст null → нищо
 *  [S6]  T-SV7  закъснение на вече съществуващи таймери: праг max(5 s, 2×срок)
 *  [S7]  T-SV8  няма постоянен таймер: идле/след стабилност 0 таймера; статично без setInterval
 *  [S8]  T-SV9  единствен собственик: латч при началото, смяна на флага не го сменя, напускане на контекста → legacy, един график, един reconnectNow
 *  [S9]  T-RC1  закъснели събития от изоставени сокети (watchdog/ping на стара епоха) не пипат новия сокет
 *  [S10] T-SV10 флаговете изключени → модулът е изцяло неактивен (без латч, епизод, таймер); Белот/Свара (контекст null) — legacy
 *  [S11] избягване на бури: 2000 клиента — разпределение на първия опит; разпръскване при resume
 *  [S12] видимо време: само видимото време се брои; ескалация по видимо време
 *  [S13] health: неуспешна проверка при OPEN сокет → само ping; изоставяне само без отговор
 *  [S14] T-SV13 lb_outage: изоставено лоби прекъсване не е възстановено и следващото започва ново (реалният runtime)
 *  [S16] ping: всяко валидно съобщение след ping е доказателство за живот; един пропуснат срок не изоставя (потвърждаващ ping); замразяване не е пропуск
 *  [S17] преход лоби → Белот/Свара: освобождаване на собствеността и отмяна на ВСИЧКО чакащо (график, watchdog, ping, събуждане, ескалация, стабилност)
 *  [S15] статично окабеляване в main.ts / TransportControl / netFlags
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkConnectionSupervisorClient.ts
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createNetFlagsStore, type NetFlagName } from '../src/app/network/netFlags'
import { createCycleOwners } from '../src/app/network/reconnect/cycleOwners'
import { createTransportControl } from '../src/app/network/reconnect/transportControl'
import {
  SUPERVISOR_BACKOFF_STEPS_MS,
  SUPERVISOR_MIN_ATTEMPT_SPACING_MS,
  SUPERVISOR_PROBE_DEADLINE_MS,
  SUPERVISOR_PROBE_MISSES_TO_ABANDON,
  SUPERVISOR_RESUME_JITTER_MAX_MS,
  SUPERVISOR_STABLE_MS,
  SUPERVISOR_WAKE_COALESCE_MS,
  SUPERVISOR_WATCHDOG_STEPS_MS,
  backoffDelayMs,
  createConnectionSupervisor,
  watchdogTimeoutMs,
  type SupervisedContext,
  type SupervisorCounter,
} from '../src/app/network/reconnect/connectionSupervisor'
import { createNetRecoveryRuntime } from '../src/app/network/reconnect/netRecoveryRuntime'
import { buildOfflineReloadUrl } from '../src/app/network/socketReconnectPolicy'
import { createTabPresence } from '../src/app/network/reconnect/tabPresence'

const root = process.cwd()
let passed = 0
let failed = 0
async function check(label: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); passed++; console.log(`  PASS  ${label}`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 900) : String(error)}`) }
}
console.log('\ncheckConnectionSupervisorClient\n')

function listTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) { const p = join(dir, name); if (statSync(p).isDirectory()) out.push(...listTsFiles(p)); else if (p.endsWith('.ts')) out.push(p) }
  return out
}

// ─── виртуален часовник ─────────────────────────────────────────────────────────
type Timer = { id: number; at: number; fn: () => void }
function createClock(start = 50_000_000) {
  let time = start
  let seq = 0
  const timers = new Map<number, Timer>()
  return {
    now: () => time,
    setTimeout: (fn: () => void, ms: number): unknown => { const id = ++seq; timers.set(id, { id, at: time + Math.max(0, ms), fn }); return id },
    clearTimeout: (id: unknown): void => { timers.delete(id as number) },
    /** Изстрелва таймерите със срок ≤ целта (по ред) и накрая поставя часа на целта. */
    advance(ms: number): void {
      const target = time + ms
      for (;;) {
        const due = [...timers.values()].filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0]
        if (due === undefined) break
        timers.delete(due.id)
        time = Math.max(time, due.at)
        due.fn()
      }
      time = target
    },
    /** Скок на часа без изстрелване (заспало устройство): таймерите са просрочени, но още не са изстреляни. */
    jump(ms: number): void { time += ms },
    pending: () => timers.size,
  }
}

// ─── флагове: реалният магазин + собственици на латча ────────────────────────────
type Flags = Partial<Record<NetFlagName, number>>
function createFlags(initial: Flags, clock: ReturnType<typeof createClock>) {
  const storage = new Map<string, string>([['pika.net.bucket', '0']])
  const store = createNetFlagsStore({ getStorage: () => ({ getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, v) } }), now: clock.now })
  let rev = 1
  const set = (flags: Flags): void => { rev += 1; store.applyConnected({ rev, flags }) }
  set(initial)
  const owners = createCycleOwners(store)
  const counts = { begin: 0, end: 0 }
  const api = owners.forOwner('supervisor')
  return {
    store, set, owners, counts,
    api: { isEnabled: api.isEnabled, beginCycle: () => { counts.begin += 1; api.beginCycle() }, endCycle: () => { counts.end += 1; api.endCycle() } },
  }
}

// ─── фалшив клиент (конечен автомат на сокета) ───────────────────────────────────
function createFakeClient(clock: ReturnType<typeof createClock>) {
  let state: 'connecting' | 'open' | 'closing' | 'closed' = 'closed'
  let epoch = 0
  let startedAt: number | null = null
  let lastMessageAt: number | null = null
  const calls = { connect: 0, abort: 0, abandon: 0, ping: 0 }
  const hooks = { onClose: () => {} }
  const api = {
    connect(): void { if (state === 'open' || state === 'connecting') return; calls.connect += 1; state = 'connecting'; epoch += 1; startedAt = clock.now() },
    abortConnecting(): boolean { calls.abort += 1; if (state !== 'connecting') return false; state = 'closing'; return true },
    getConnectionInfo: () => ({ state, epoch, startedAt: state === 'closed' ? null : startedAt }),
    abandonUnresponsiveSocket(): boolean { calls.abandon += 1; if (state === 'closed') return false; state = 'closed'; hooks.onClose(); return true },
    getLastServerMessageAt: () => lastMessageAt,
    ping(): void { calls.ping += 1 },
  }
  return {
    api, calls, hooks,
    state: () => state, epoch: () => epoch,
    /** Реалното `open` събитие. */
    open(): void { state = 'open'; lastMessageAt = clock.now() },
    /** Реалното `close` събитие (от сървъра, мрежата или след abort). */
    close(): void { if (state === 'closed') return; state = 'closed'; hooks.onClose() },
    message(): void { lastMessageAt = clock.now() },
    setSilentSince(msAgo: number): void { lastMessageAt = clock.now() - msAgo },
    /** Замяна на сокета без събитие (нова епоха) — за проверка на закъснели събития. */
    replaceSocket(): void { epoch += 1; startedAt = clock.now(); state = 'connecting' },
  }
}

type HarnessOptions = {
  flags?: Flags
  ctx?: SupervisedContext | null
  online?: boolean
  hidden?: boolean
  random?: () => number
  boot?: boolean
  clearNoop?: boolean
  /** Собствен автомат за проверка на живота на контекста (Свара) и предаване при освобождаване със затворен сокет. */
  delegate?: (ctx: SupervisedContext) => boolean
  onReleasedWhileClosed?: () => void
}
function createHarness(options: HarnessOptions = {}) {
  const clock = createClock()
  const flags = createFlags(options.flags ?? { supervisor: 100, wakeAct: 100, wakeObserve: 100 }, clock)
  const client = createFakeClient(clock)
  const state = { ctx: options.ctx === undefined ? ('lobby' as SupervisedContext | null) : options.ctx, online: options.online ?? true, hidden: options.hidden ?? false, boot: options.boot ?? false, unloading: false }
  const counters: Record<SupervisorCounter, number> = { watchdog: 0, wakeSuspect: 0, liveAbandon: 0 }
  const legacy = { scheduled: 0 }
  const reconnectLog: string[] = []
  const deferred: Array<() => void> = []
  let supervisorRef: ReturnType<typeof createConnectionSupervisor> | null = null
  const transport = createTransportControl({ getClient: () => client.api, cancelPendingReconnect: () => supervisorRef?.cancelPendingAttempt(), now: clock.now })
  const rawReconnect = transport.reconnectNow
  const supervisor = createConnectionSupervisor({
    flags: flags.api,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: options.clearNoop === true ? () => {} : clock.clearTimeout,
    random: options.random ?? (() => 0.5),
    getClient: () => client.api,
    reconnectNow: (reason) => { const result = rawReconnect(reason); reconnectLog.push(`${reason}:${result}`); return result },
    onAttemptStarted: (listener) => transport.onAttemptStarted(listener),
    getContext: () => state.ctx,
    defer: (callback) => { deferred.push(callback) },
    isBootSupervised: () => state.boot,
    isOnline: () => state.online,
    isHidden: () => state.hidden,
    isPageUnloading: () => state.unloading,
    count: (name) => { counters[name] += 1 },
    ...(options.delegate ? { delegateLivenessCheck: options.delegate } : {}),
    ...(options.onReleasedWhileClosed ? { onReleasedWhileClosed: options.onReleasedWhileClosed } : {}),
  })
  supervisorRef = supervisor
  // „main.ts“ onClose: supervisor-ът поема, ако е собственик; иначе — legacy график.
  client.hooks.onClose = () => {
    supervisor.onSocketClosed()
    if (!supervisor.requestAttempt()) legacy.scheduled += 1
  }
  return {
    clock, flags, client, state, counters, legacy, supervisor, transport, reconnectLog, deferred,
    /** Изпълнява отложените проверки на контекста (микрозадачата след обработката на съобщение). */
    flushDeferred(): void { for (const fn of deferred.splice(0)) fn() },
    /** Връзката е отворена и потвърдена (open + connected). */
    connect(): void { client.api.connect(); client.open(); supervisor.onSocketOpened(); supervisor.onConnected() },
  }
}
type Harness = ReturnType<typeof createHarness>

/** Пуска таймерите, докато supervisor-ът започне опит (нова епоха на сокета) или изтече „limit“. Връща изминалото време. */
function runUntilAttempt(h: Harness, limitMs = 60_000): number {
  const before = h.client.api.getConnectionInfo().epoch
  const start = h.clock.now()
  while (h.clock.now() - start < limitMs && h.client.api.getConnectionInfo().epoch === before) h.clock.advance(50)
  return h.clock.now() - start
}

// ─── [S1] watchdog ──────────────────────────────────────────────────────────────
await check('[S1] T-SV1 watchdog: висящо CONNECTING се прекъсва след 9 s (веднъж); срокът расте 9→13→18→25 s; бавна, но работеща връзка се свързва; boot само при латчнати флагове', () => {
  assert.deepEqual([...SUPERVISOR_WATCHDOG_STEPS_MS], [9_000, 13_000, 18_000, 25_000]); assert.equal(watchdogTimeoutMs(0), 9_000); assert.equal(watchdogTimeoutMs(99), 25_000)
  const h = createHarness()
  h.connect(); h.client.close() // здрава връзка, после срив → епизод
  assert.equal(h.supervisor.getState().owner, true)
  runUntilAttempt(h); assert.equal(h.client.state(), 'connecting', 'опитът е започнал')
  const startedAt = h.clock.now()
  h.clock.advance(8_900); assert.equal(h.client.calls.abort, 0, 'под 9 s не се прекъсва'); assert.equal(h.counters.watchdog, 0)
  h.clock.advance(200); assert.equal(h.client.calls.abort, 1, 'на 9 s — точно един abort'); assert.equal(h.counters.watchdog, 1)
  assert.ok(h.clock.now() - startedAt >= 9_000)
  h.clock.advance(5_000); assert.equal(h.client.calls.abort, 1, 'повече няма abort за същия сокет')
  // затварянето след abort минава през обичайния път → график с backoff (не мигновен нов опит)
  assert.equal(h.client.state(), 'closing'); assert.equal(h.client.calls.connect, 2, 'до тук: първият сокет и опитът; няма втори опит без график')
  h.client.close() // реалното close събитие след abort
  const waited = runUntilAttempt(h)
  assert.ok(waited >= 1_500 && waited <= 2_600, `следващият опит — по backoff (стъпка 2), не веднага: ${waited}`)
  // втори висящ опит → 13 s
  const second = h.clock.now(); h.clock.advance(12_900); assert.equal(h.client.calls.abort, 1); h.clock.advance(200); assert.equal(h.client.calls.abort, 2, 'втори срок 13 s')
  assert.ok(h.clock.now() - second >= 13_000)
  h.client.close(); runUntilAttempt(h); const third = h.clock.now()
  h.clock.advance(17_900); assert.equal(h.client.calls.abort, 2); h.clock.advance(200); assert.equal(h.client.calls.abort, 3, 'трети срок 18 s'); assert.ok(h.clock.now() - third >= 18_000)
  h.client.close(); runUntilAttempt(h); const fourth = h.clock.now()
  h.clock.advance(24_900); assert.equal(h.client.calls.abort, 3); h.clock.advance(200); assert.equal(h.client.calls.abort, 4, 'четвърти срок 25 s (таван)'); assert.ok(h.clock.now() - fourth >= 25_000)
  assert.equal(h.supervisor.getState().watchdogFails, 4)
  // бавна, но работеща връзка: свързва се на 20 s → без abort
  h.client.close(); runUntilAttempt(h); const slow = h.clock.now()
  h.clock.advance(20_000); assert.equal(h.client.calls.abort, 4, 'под срока (25 s) → не се прекъсва'); h.connect()
  assert.equal(h.supervisor.getState().watchdogFails, 0, 'успешно отваряне нулира срока'); assert.equal(h.supervisor.getState().timers.watchdog, false)
  assert.ok(h.clock.now() - slow >= 20_000)
  // здрав сокет не се прекъсва от watchdog
  h.clock.advance(60_000); assert.equal(h.client.calls.abort, 4); assert.equal(h.client.state(), 'open')
  // boot: само при латчнати флагове (isBootSupervised)
  const boot = createHarness({ ctx: null, boot: true }); boot.client.api.connect(); boot.supervisor.noteBootConnectStarted()
  boot.clock.advance(9_100); assert.equal(boot.client.calls.abort, 1, 'висящо първоначално свързване се прекъсва'); assert.equal(boot.counters.watchdog, 1)
  const noBoot = createHarness({ ctx: null, boot: false }); noBoot.client.api.connect(); noBoot.supervisor.noteBootConnectStarted()
  noBoot.clock.advance(60_000); assert.equal(noBoot.client.calls.abort, 0, 'без латчнати флагове — както досега'); assert.equal(noBoot.supervisor.getState().timers.watchdog, false)
})

// ─── [S2] backoff ───────────────────────────────────────────────────────────────
await check('[S2] T-SV2 backoff 1→2→4→8→15 s с ±25% jitter; override; нулиране само след ≥30 s стабилност; мигаща връзка продължава да расте', () => {
  assert.deepEqual([...SUPERVISOR_BACKOFF_STEPS_MS], [1_000, 2_000, 4_000, 8_000, 15_000])
  for (const [random, factor] of [[0, 0.75], [0.5, 1], [1, 1.25]] as const) {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map((i) => backoffDelayMs(i, () => random)), [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000].map((ms) => Math.round(ms * factor)), `random=${random}`)
  }
  for (let i = 0; i < 200; i++) { const d = backoffDelayMs(2, Math.random); assert.ok(d >= 3_000 && d <= 5_000, `jitter в ±25%: ${d}`) }

  const h = createHarness({ random: () => 0.5 })
  h.connect(); h.client.close()
  const delays: number[] = []
  for (let i = 0; i < 7; i++) {
    const waited = runUntilAttempt(h)
    delays.push(Math.round(waited / 50) * 50)
    h.client.close() // опитът пада веднага
  }
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000], 'графикът расте и стига до тавана')
  assert.equal(h.legacy.scheduled, 0, 'legacy график не се ползва')
  // override от синхронизацията (1,2,4,8 s с jitter от coordinator-а) се зачита и брои като опит
  const o = createHarness(); o.connect(); o.client.close()
  o.supervisor.cancelPendingAttempt(); assert.equal(o.supervisor.requestAttempt(3_000), true)
  assert.ok(Math.abs(runUntilAttempt(o) - 3_000) <= 100, 'override се използва'); assert.equal(o.supervisor.getState().attempt, 2)

  // нулиране само след ≥30 s стабилност
  const s = createHarness({ random: () => 0.5 })
  s.connect(); s.client.close(); runUntilAttempt(s); s.client.close(); runUntilAttempt(s) // attempt=2
  assert.equal(s.supervisor.getState().attempt, 2)
  s.connect(); s.clock.advance(SUPERVISOR_STABLE_MS - 1_000)
  assert.equal(s.supervisor.getState().owner, true, 'преди 30 s епизодът още е жив'); s.client.close()
  const flapping = runUntilAttempt(s); assert.ok(Math.abs(flapping - 4_000) <= 100, `мигаща връзка (затворена преди 30 s) — backoff продължава: ${flapping}`)
  assert.equal(s.supervisor.getState().attempt, 3)
  s.connect(); s.clock.advance(SUPERVISOR_STABLE_MS + 100)
  assert.equal(s.supervisor.getState().owner, false, '≥30 s стабилност → епизодът приключва'); assert.equal(s.flags.counts.end, 1, 'латчът е освободен')
  s.client.close()
  const fresh = runUntilAttempt(s); assert.ok(Math.abs(fresh - 1_000) <= 100, `след стабилност backoff започва отначало: ${fresh}`)
})

// ─── [S3] офлайн / скрито ───────────────────────────────────────────────────────
await check('[S3] T-SV3 няма опити офлайн/скрито; възобновяване при online/видима страница с разпръскване ≤1 s и разстояние ≥1 s', () => {
  // офлайн
  const off = createHarness({ online: false, random: () => 0.5 })
  off.connect(); off.client.close()
  assert.equal(off.supervisor.getState().waiting, 'online'); assert.equal(off.supervisor.getState().timers.retry, false, 'няма таймер, докато е офлайн')
  off.clock.advance(120_000); assert.equal(off.client.calls.connect, 1, 'нито един опит офлайн (само първоначалният сокет)')
  off.state.online = true; assert.equal(off.supervisor.noteOnline(), true)
  const resumeAfter = runUntilAttempt(off); assert.ok(resumeAfter <= SUPERVISOR_RESUME_JITTER_MAX_MS + 100, `online → опит до ≤1 s: ${resumeAfter}`)
  assert.equal(off.client.calls.connect, 2)
  // таймерът е насрочен, после браузърът минава офлайн → отменя се
  const mid = createHarness(); mid.connect(); mid.client.close(); assert.equal(mid.supervisor.getState().timers.retry, true)
  mid.state.online = false; assert.equal(mid.supervisor.noteOffline(), true); assert.equal(mid.supervisor.getState().timers.retry, false)
  mid.clock.advance(60_000); assert.equal(mid.client.calls.connect, 1)
  // скрита страница
  const hid = createHarness({ hidden: true }); hid.connect(); hid.client.close()
  assert.equal(hid.supervisor.getState().waiting, 'visible'); hid.clock.advance(300_000); assert.equal(hid.client.calls.connect, 1, 'скрита страница — без опити')
  hid.state.hidden = false; hid.supervisor.noteVisibilityChange()
  assert.ok(runUntilAttempt(hid) <= SUPERVISOR_RESUME_JITTER_MAX_MS + 100); assert.equal(hid.client.calls.connect, 2)
  // таймерът изстрелва, докато страницата е скрита → чака видима
  const late = createHarness(); late.connect(); late.client.close(); late.state.hidden = true; late.supervisor.noteVisibilityChange()
  late.clock.advance(60_000); assert.equal(late.client.calls.connect, 1); assert.equal(late.supervisor.getState().waiting, 'visible')
  late.state.hidden = false; late.supervisor.noteVisibilityChange(); runUntilAttempt(late); assert.equal(late.client.calls.connect, 2)
  // платформа, която връща страницата само с focus (без visibilitychange)
  const foc = createHarness({ hidden: true }); foc.connect(); foc.client.close(); foc.state.hidden = false; foc.supervisor.noteFocus()
  runUntilAttempt(foc); assert.equal(foc.client.calls.connect, 2, 'focus освобождава чакането за видима страница')
  // и двете
  const both = createHarness({ online: false, hidden: true }); both.connect(); both.client.close()
  both.state.online = true; both.supervisor.noteOnline(); both.clock.advance(30_000); assert.equal(both.client.calls.connect, 1, 'онлайн, но още скрита')
  both.state.hidden = false; both.supervisor.noteVisibilityChange(); runUntilAttempt(both); assert.equal(both.client.calls.connect, 2)
  // минимално разстояние между опитите при премигващи събития
  const startsAt: number[] = []
  const spam = createHarness({ random: () => 0 }); spam.connect(); spam.client.close()
  for (let i = 0; i < 4; i++) { spam.supervisor.noteOnline(); runUntilAttempt(spam); startsAt.push(spam.clock.now()); spam.client.close() }
  for (let i = 1; i < startsAt.length; i++) assert.ok(startsAt[i]! - startsAt[i - 1]! >= SUPERVISOR_MIN_ATTEMPT_SPACING_MS - 100, `разстояние между опитите: ${startsAt[i]! - startsAt[i - 1]!}`)
})

// ─── [S4] събуждане ─────────────────────────────────────────────────────────────
await check('[S4] T-SV5 събуждане: сигналите в 250 ms се сливат в ЕДНА проверка; ping 3 s; без отговор → изоставяне; отговор/скорошен трафик → нищо; замразен таб → нов ping', () => {
  // коалесиране: много сигнали → една проверка
  const h = createHarness(); h.connect(); h.client.setSilentSince(20_000)
  h.supervisor.noteVisibilityChange(); h.supervisor.notePageShow(true); h.supervisor.noteOnline(); h.supervisor.noteFocus(); h.supervisor.noteResume(); h.supervisor.noteNetworkChange()
  assert.equal(h.supervisor.getState().timers.wake, true); assert.equal(h.client.calls.ping, 0, 'проверката е след прозореца')
  h.clock.advance(SUPERVISOR_WAKE_COALESCE_MS - 10); assert.equal(h.client.calls.ping, 0)
  h.clock.advance(20); assert.equal(h.client.calls.ping, 1, 'ЕДНА проверка за всички сигнали'); assert.equal(h.counters.wakeSuspect, 1)
  // без отговор: един пропуснат срок (3 s) НЕ е достатъчен — потвърждаващ ping; изоставяне едва след втория пропуснат срок
  h.clock.advance(SUPERVISOR_PROBE_DEADLINE_MS - 100); assert.equal(h.client.calls.abandon, 0)
  h.clock.advance(200); assert.equal(h.client.calls.abandon, 0, 'един пропуснат срок не е достатъчен'); assert.equal(h.client.calls.ping, 2, 'потвърждаващ ping')
  h.clock.advance(SUPERVISOR_PROBE_DEADLINE_MS - 300); assert.equal(h.client.calls.abandon, 0, 'пълният втори срок още тече')
  h.clock.advance(400); assert.equal(h.client.calls.abandon, 1); assert.equal(h.counters.liveAbandon, 1)
  assert.equal(h.legacy.scheduled, 0, 'след изоставянето собственик е supervisor-ът'); assert.equal(h.supervisor.getState().timers.retry, true)
  // отговор (pong) → нищо
  const ok = createHarness(); ok.connect(); ok.client.setSilentSince(20_000); ok.supervisor.noteFocus(); ok.clock.advance(300); assert.equal(ok.client.calls.ping, 1)
  ok.clock.advance(1_000); ok.client.message(); ok.clock.advance(3_000)
  assert.equal(ok.client.calls.abandon, 0, 'отговор → здравата връзка не се пипа'); assert.equal(ok.counters.liveAbandon, 0)
  // скорошен трафик → без ping
  const recent = createHarness(); recent.connect(); recent.client.setSilentSince(500); recent.supervisor.noteFocus(); recent.clock.advance(400)
  assert.equal(recent.client.calls.ping, 0); assert.equal(recent.counters.wakeSuspect, 0)
  // най-много една проверка наведнъж
  const one = createHarness(); one.connect(); one.client.setSilentSince(20_000); one.supervisor.noteFocus(); one.clock.advance(300)
  one.supervisor.noteFocus(); one.clock.advance(300); assert.equal(one.client.calls.ping, 1, 'втори сигнал при чакаща проверка не праща втори ping')
  // замразен таб: часът скача, таймерът е просрочен → не е доказателство; нов ping с пълен срок
  const frozen = createHarness(); frozen.connect(); frozen.client.setSilentSince(20_000); frozen.supervisor.noteFocus(); frozen.clock.advance(300); assert.equal(frozen.client.calls.ping, 1)
  frozen.clock.jump(5 * 60_000); frozen.clock.advance(100)
  assert.equal(frozen.client.calls.abandon, 0, 'след замразяване няма фалшиво „мъртъв“'); assert.equal(frozen.client.calls.ping, 2, 'нов ping с пълен срок')
  frozen.clock.advance(SUPERVISOR_PROBE_DEADLINE_MS - 200); assert.equal(frozen.client.calls.abandon, 0, 'пълният срок още тече')
  frozen.clock.advance(300); assert.equal(frozen.client.calls.abandon, 0, 'първият ИСТИНСКИ пропуснат срок — още потвърждаващ ping'); assert.equal(frozen.client.calls.ping, 3)
  frozen.clock.advance(SUPERVISOR_PROBE_DEADLINE_MS + 100); assert.equal(frozen.client.calls.abandon, 1, 'без отговор и на втория истински срок → изоставяне')
  // сокет, затворен по време на проверката → нищо
  const closed = createHarness(); closed.connect(); closed.client.setSilentSince(20_000); closed.supervisor.noteFocus(); closed.clock.advance(300); closed.client.close(); closed.clock.advance(5_000)
  assert.equal(closed.client.calls.abandon, 0); assert.equal(closed.counters.liveAbandon, 0)
})

// ─── [S5] флагове на събуждането ────────────────────────────────────────────────
await check('[S5] T-SV6 wakeObserve само брои (без ping); без флаговете нищо; wakeAct действа; контекст null → нищо', () => {
  const observe = createHarness({ flags: { supervisor: 100, wakeObserve: 100 } })
  observe.connect(); observe.client.setSilentSince(30_000); observe.supervisor.noteVisibilityChange(); observe.clock.advance(5_000)
  assert.equal(observe.counters.wakeSuspect, 1, 'wakeObserve брои'); assert.equal(observe.client.calls.ping, 0, 'без действие'); assert.equal(observe.client.calls.abandon, 0)
  const none = createHarness({ flags: { supervisor: 100 } })
  none.connect(); none.client.setSilentSince(30_000); none.supervisor.noteVisibilityChange(); none.supervisor.noteOnline(); none.clock.advance(5_000)
  assert.equal(none.counters.wakeSuspect, 0); assert.equal(none.client.calls.ping, 0); assert.equal(none.supervisor.getState().timers.wake, false)
  const act = createHarness({ flags: { supervisor: 100, wakeAct: 100 } })
  act.connect(); act.client.setSilentSince(30_000); act.supervisor.noteVisibilityChange(); act.clock.advance(400)
  assert.equal(act.client.calls.ping, 1); assert.equal(act.counters.wakeSuspect, 1)
  const noCtx = createHarness({ ctx: null }); noCtx.client.open(); noCtx.client.setSilentSince(30_000); noCtx.supervisor.noteVisibilityChange(); noCtx.clock.advance(5_000)
  assert.equal(noCtx.client.calls.ping, 0, 'Белот/Свара/зрител (контекст null) — нищо'); assert.equal(noCtx.counters.wakeSuspect, 0)
  // wakeAct е клас A: латчва се в прекъсване (епизод) — изключването му по време на епизод не го сменя
  const latch = createHarness({ flags: { supervisor: 100, wakeAct: 100 } })
  latch.connect(); latch.client.close(); latch.flags.set({ supervisor: 100 }) // kill на wakeAct по време на епизода
  assert.equal(latch.flags.store.isEnabled('wakeAct'), true, 'латчната стойност важи до края на цикъла')
})

// ─── [S6] закъснение на таймери ─────────────────────────────────────────────────
await check('[S6] T-SV7 закъснение на вече съществуващи таймери: праг max(5 s, 2×срок); точен таймер не е сигнал', () => {
  const run = (delay: number, lateBy: number): number => {
    const h = createHarness(); h.connect(); h.client.setSilentSince(20_000)
    const scheduledAt = h.clock.now() - delay - lateBy
    h.supervisor.noteTimerFired('health', scheduledAt, delay); h.clock.advance(400)
    return h.client.calls.ping
  }
  assert.equal(run(30_000, 0), 0, 'навреме'); assert.equal(run(30_000, 59_000), 0, '<2×30 s'); assert.equal(run(30_000, 61_000), 1, '>2×30 s')
  assert.equal(run(1_000, 4_900), 0, 'под пода от 5 s'); assert.equal(run(1_000, 5_100), 1, 'над пода от 5 s')
  assert.equal(run(3_000, 5_900), 0, 'под 2×срок (6 s)'); assert.equal(run(3_000, 6_100), 1, 'над 2×срок')
  // собственият backoff таймер е просрочен (сън) → опитът все пак тръгва
  const h = createHarness(); h.connect(); h.client.close(); assert.equal(h.supervisor.getState().timers.retry, true)
  h.clock.jump(10 * 60_000); h.clock.advance(1)
  assert.equal(h.client.calls.connect >= 2, true, 'просроченият таймер все пак води до опит')
})

// ─── [S7] без постоянен таймер ──────────────────────────────────────────────────
await check('[S7] T-SV8 няма постоянен таймер: идле/след стабилност 0 таймера; един график наведнъж; статично без setInterval', () => {
  const h = createHarness()
  assert.equal(h.clock.pending(), 0, 'идле: 0 таймера')
  h.connect(); h.clock.advance(3_600_000); assert.equal(h.clock.pending(), 0, 'здрава връзка без прекъсване: нито един таймер (без polling)')
  // по време на прекъсване: най-много по един таймер от вид
  h.client.close(); const state = h.supervisor.getState().timers
  assert.equal(Object.values(state).filter(Boolean).length, 1, `само график: ${JSON.stringify(state)}`)
  runUntilAttempt(h); assert.equal(h.clock.pending(), 1, 'само watchdog'); h.connect()
  h.clock.advance(SUPERVISOR_STABLE_MS - 10); assert.equal(h.clock.pending(), 1, 'само срокът на стабилност'); h.clock.advance(20)
  assert.equal(h.clock.pending(), 0, 'след стабилност — 0 таймера (здрава връзка, без polling)'); h.clock.advance(3_600_000); assert.equal(h.clock.pending(), 0)
  const source = readFileSync(join(root, 'src/app/network/reconnect/connectionSupervisor.ts'), 'utf8')
  assert.doesNotMatch(source, /setInterval\s*\(/, 'без setInterval'); assert.doesNotMatch(source, /requestAnimationFrame/)
  assert.doesNotMatch(source, /^import .*(games|activeRoom|svara|ludo)/im, 'без импорти от игри')
  // всяка заявка за график е един таймер
  const single = createHarness(); single.connect(); single.client.close()
  for (let i = 0; i < 20; i++) assert.equal(single.supervisor.requestAttempt(), true)
  assert.equal(single.clock.pending(), 1, 'двадесет искания → един график')
})

// ─── [S8] единствен собственик ──────────────────────────────────────────────────
await check('[S8] T-SV9 единствен собственик: латч при началото; смяна на флага не го сменя; напускане на контекста → legacy; един график и един reconnectNow', () => {
  const h = createHarness(); h.connect(); h.client.close()
  assert.equal(h.flags.counts.begin, 1); assert.equal(h.supervisor.isOwner(), true)
  h.flags.set({}) // kill на supervisor по време на епизода — латчът държи собственика
  assert.equal(h.supervisor.isOwner(), true, 'флагът е латчнат за прекъсването'); h.client.close()
  assert.equal(h.legacy.scheduled, 0, 'legacy не се намесва в латчнато прекъсване')
  runUntilAttempt(h); assert.equal(h.reconnectLog.filter((l) => l.startsWith('supervisor:')).length, 1, 'ЕДИН reconnectNow')
  h.connect(); h.clock.advance(SUPERVISOR_STABLE_MS + 100); assert.equal(h.supervisor.isOwner(), false)
  h.client.close(); assert.equal(h.legacy.scheduled, 1, 'следващото прекъсване използва новата стойност (изключен) → legacy')
  assert.equal(h.supervisor.getState().owner, false); assert.equal(h.flags.counts.begin, 1, 'без нов латч при изключен флаг')

  // контекстът напуска лобито (игра/зрител): прекъсването се връща на legacy, таймерите се чистят, латчът се освобождава
  const g = createHarness(); g.connect(); g.client.close(); assert.equal(g.supervisor.getState().timers.retry, true)
  g.state.ctx = null; g.client.api.connect(); g.client.close() // следващо затваряне при вече сменен контекст
  assert.equal(g.supervisor.isOwner(), false); assert.equal(g.supervisor.getState().timers.retry, false, 'таймерът на supervisor-а е отменен'); assert.ok(g.flags.counts.end >= 1)
  const before = g.legacy.scheduled; g.client.api.connect(); g.client.close(); assert.equal(g.legacy.scheduled, before + 1, 'legacy поема')
  const k = createHarness(); k.connect(); k.client.close(); k.state.ctx = null
  assert.equal(k.supervisor.requestAttempt(), false, 'при напуснат контекст supervisor-ът не е собственик'); assert.equal(k.supervisor.getState().timers.retry, false)
  // изричен опит (Retry) заменя графика; пак един сокет
  const r = createHarness(); r.connect(); r.client.close(); assert.equal(r.supervisor.getState().timers.retry, true)
  assert.equal(r.transport.reconnectNow('user_retry'), 'started'); assert.equal(r.supervisor.getState().timers.retry, false, 'TransportControl отменя графика')
  assert.equal(r.client.state(), 'connecting'); assert.equal(r.supervisor.requestAttempt(), true, 'опит тече — без втори график'); assert.equal(r.supervisor.getState().timers.retry, false)
  assert.equal(r.supervisor.getState().timers.watchdog, true, 'watchdog се включва и за опит, започнат от адаптер (Retry)')
  // максимум един сокет: две искания по време на опит → без втори connect
  const c = createHarness(); c.connect(); c.client.close(); runUntilAttempt(c); const connects = c.client.calls.connect; c.supervisor.requestAttempt(); c.supervisor.requestAttempt(); c.clock.advance(500)
  assert.equal(c.client.calls.connect, connects, 'опитът тече — без втори сокет')
  // собственият график не се ограничава по честота от TransportControl
  const t = createHarness({ random: () => 0 }); t.connect(); t.client.close(); runUntilAttempt(t); t.client.close(); runUntilAttempt(t)
  assert.ok(t.reconnectLog.every((l) => !l.endsWith('rate_limited')), t.reconnectLog.join())
})

// ─── [S9] закъснели събития ─────────────────────────────────────────────────────
await check('[S9] T-RC1 закъснели събития от изоставени сокети: watchdog/ping на стара епоха не пипат новия сокет', () => {
  // watchdog на епоха N е изстрелян, след като сокетът е заменен (clearTimeout не е успял — напр. вече в опашката)
  const h = createHarness({ clearNoop: true }); h.connect(); h.client.close(); runUntilAttempt(h)
  const oldEpoch = h.client.epoch(); h.client.replaceSocket(); assert.equal(h.client.epoch(), oldEpoch + 1)
  h.clock.advance(10_000); assert.equal(h.client.calls.abort, 0, 'стар watchdog не прекъсва новия сокет')
  // ping на епоха 1, сокетът е сменен преди срока
  const p = createHarness(); p.connect(); p.client.setSilentSince(20_000); p.supervisor.noteFocus(); p.clock.advance(300); assert.equal(p.client.calls.ping, 1)
  p.client.close(); p.client.api.connect(); p.client.open(); p.supervisor.onSocketOpened() // нов сокет (нова епоха)
  p.client.setSilentSince(20_000); p.clock.advance(5_000)
  assert.equal(p.client.calls.abandon, 0, 'закъснялата проверка на стария сокет не изоставя новия'); assert.equal(p.counters.liveAbandon, 0)
  // watchdog не се задейства за отворен сокет с неотменен таймер
  const o = createHarness({ clearNoop: true }); o.connect(); o.client.close(); runUntilAttempt(o); o.client.open(); o.supervisor.onSocketOpened(); o.clock.advance(60_000)
  assert.equal(o.client.calls.abort, 0); assert.equal(o.counters.watchdog, 0)
  // страницата си отива → без нови опити
  const u = createHarness(); u.connect(); u.client.close(); u.state.unloading = true; u.clock.advance(120_000); assert.equal(u.client.calls.connect, 1)
})

// ─── [S10] флагове изключени ────────────────────────────────────────────────────
await check('[S10] T-SV10 флагът supervisor изключен → модулът е изцяло неактивен (без латч/епизод/таймер); Белот/Свара (контекст null) — legacy', () => {
  for (const flags of [{}, { wakeAct: 100, wakeObserve: 100 }] as Flags[]) {
    const h = createHarness({ flags }); h.connect(); h.client.close()
    assert.equal(h.supervisor.requestAttempt(), false, 'не е собственик'); assert.equal(h.legacy.scheduled, 1, 'legacy график от затварянето')
    assert.equal(h.flags.counts.begin, 0, 'без латч'); assert.equal(h.clock.pending(), 0, 'без таймери'); assert.equal(h.supervisor.isOwner(), false)
    assert.equal(h.supervisor.probe('x'), false); assert.equal(h.supervisor.noteOnline(), false); assert.equal(h.supervisor.noteOffline(), false)
    h.clock.advance(300_000); assert.equal(h.client.calls.connect, 1, 'supervisor сам не свързва')
    let called = 0; h.supervisor.whenVisibleOutageReaches(15_000, () => { called += 1 }); assert.equal(called, 1, 'без епизод ескалацията е веднага (както преди)')
    h.transport.reconnectNow('user_retry'); assert.equal(h.supervisor.getState().timers.watchdog, false, 'без watchdog при изключен флаг')
  }
  const h = createHarness({ ctx: null }); h.client.open(); h.client.close()
  assert.equal(h.legacy.scheduled, 1, 'Белот/Свара/зрител: legacy'); assert.equal(h.flags.counts.begin, 0); assert.equal(h.clock.pending(), 0)
  // идле при включен флаг: нищо не се случва без прекъсване
  const idle = createHarness(); idle.connect(); idle.clock.advance(3_600_000); assert.equal(idle.client.calls.connect, 1, 'само първоначалният сокет'); assert.equal(idle.clock.pending(), 0)
})

// ─── [S11] бури ─────────────────────────────────────────────────────────────────
await check('[S11] избягване на бури: 2000 клиента — първият опит е разпръснат в ±25%; resume е разпръснат ≤1 s и не по-често от 1 s', () => {
  let seed = 123456789
  const rng = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296 }
  const first: number[] = []
  for (let i = 0; i < 2000; i++) {
    const h = createHarness({ random: rng }); h.connect(); h.client.close()
    first.push(runUntilAttempt(h))
  }
  const min = Math.min(...first), max = Math.max(...first)
  assert.ok(min >= 700 && max <= 1_300, `в рамките на 750–1250 ms: ${min}–${max}`)
  const buckets = new Map<number, number>(); for (const d of first) buckets.set(Math.floor(d / 100), (buckets.get(Math.floor(d / 100)) ?? 0) + 1)
  assert.ok([...buckets.values()].every((n) => n / first.length < 0.35), `няма бучка: ${JSON.stringify([...buckets])}`)
  assert.ok(buckets.size >= 5, 'разпределен в поне 5 прозореца от 100 ms')
  // масово възстановяване (online): 2000 клиента → опитите са разпръснати в ≤1 s
  const resume: number[] = []
  for (let i = 0; i < 2000; i++) {
    const h = createHarness({ online: false, random: rng }); h.connect(); h.client.close(); h.state.online = true; h.supervisor.noteOnline()
    resume.push(runUntilAttempt(h))
  }
  assert.ok(Math.max(...resume) <= SUPERVISOR_RESUME_JITTER_MAX_MS + 100, `resume ≤1 s: ${Math.max(...resume)}`)
  const windows = new Map<number, number>(); for (const d of resume) windows.set(Math.floor(d / 100), (windows.get(Math.floor(d / 100)) ?? 0) + 1)
  assert.ok([...windows.values()].every((n) => n / resume.length < 0.3), `resume без бучка: ${JSON.stringify([...windows])}`)
})

// ─── [S12] видимо време ─────────────────────────────────────────────────────────
await check('[S12] видимо време: само видимото време се брои; ескалацията (15 s) е по видимо време; без епизод — веднага', () => {
  const h = createHarness(); h.connect(); h.client.close()
  assert.equal(h.supervisor.getVisibleOutageMs(), 0)
  h.clock.advance(10_000); assert.ok(Math.abs(h.supervisor.getVisibleOutageMs() - 10_000) <= 50)
  let fired = 0; h.supervisor.whenVisibleOutageReaches(15_000, () => { fired += 1 })
  h.clock.advance(4_000); assert.equal(fired, 0)
  h.state.hidden = true; h.supervisor.noteVisibilityChange(); const frozenAt = h.supervisor.getVisibleOutageMs()
  h.clock.advance(600_000); assert.equal(h.supervisor.getVisibleOutageMs(), frozenAt, 'скритото време не се брои'); assert.equal(fired, 0, 'сън/фон не задействат ескалацията')
  h.state.hidden = false; h.supervisor.noteVisibilityChange(); h.clock.advance(500); assert.equal(fired, 0)
  h.clock.advance(1_000); assert.equal(fired, 1, 'след още ~1 s видимо време (общо 15 s)'); h.clock.advance(60_000); assert.equal(fired, 1, 'еднократно')
  let immediate = 0; createHarness().supervisor.whenVisibleOutageReaches(15_000, () => { immediate += 1 }); assert.equal(immediate, 1)
  // епизодът приключва → чакащата ескалация се отхвърля
  const e = createHarness(); e.connect(); e.client.close(); let dropped = 0; e.supervisor.whenVisibleOutageReaches(15_000, () => { dropped += 1 })
  runUntilAttempt(e); e.connect(); e.clock.advance(SUPERVISOR_STABLE_MS + 100); e.clock.advance(60_000); assert.equal(dropped, 0)
})

// ─── [S13] health ───────────────────────────────────────────────────────────────
await check('[S13] health: неуспешна проверка при OPEN сокет → само ping (3 s); изоставяне само без отговор; Белот/флаг изключен → legacy', () => {
  const ok = createHarness(); ok.connect(); ok.client.setSilentSince(500)
  assert.equal(ok.supervisor.probe('health_unreachable'), true, 'обработено от supervisor-а'); assert.equal(ok.client.calls.ping, 1); assert.equal(ok.client.calls.abandon, 0, 'не се изоставя веднага')
  ok.clock.advance(1_000); ok.client.message(); ok.clock.advance(3_000); assert.equal(ok.client.calls.abandon, 0, 'отговор → здрава връзка, без прекъсване'); assert.equal(ok.counters.liveAbandon, 0)
  const dead = createHarness(); dead.connect(); dead.client.setSilentSince(20_000); dead.supervisor.probe('health_unreachable'); dead.clock.advance(SUPERVISOR_PROBE_DEADLINE_MS + 100)
  assert.equal(dead.client.calls.abandon, 0, 'един пропуснат ping не изоставя'); assert.equal(dead.client.calls.ping, 2)
  dead.clock.advance(SUPERVISOR_PROBE_DEADLINE_MS); assert.equal(dead.client.calls.abandon, 1); assert.equal(dead.counters.liveAbandon, 1)
  assert.equal(createHarness({ ctx: null }).supervisor.probe('x'), false, 'Белот/Свара → legacy'); assert.equal(createHarness({ ctx: 'ludo' }).supervisor.probe('x'), false, 'Ludo има собствена проверка')
  assert.equal(createHarness({ flags: {} }).supervisor.probe('x'), false, 'без флага → legacy')
})

// ─── [S14] lb_outage ────────────────────────────────────────────────────────────
await check('[S14] T-SV13 lb_outage: изоставено лоби прекъсване не е възстановено и не е в медианата; следващото започва ново (реалният runtime)', () => {
  let now = 1_800_000_000_000
  const listeners = new Map<string, Array<(event?: unknown) => void>>()
  const win = { addEventListener: (type: string, fn: (event?: unknown) => void) => listeners.set(type, [...(listeners.get(type) ?? []), fn]), location: { replace: () => {} } }
  const doc = { visibilityState: 'visible' as DocumentVisibilityState, addEventListener: (type: string, fn: (event?: unknown) => void) => listeners.set(`doc:${type}`, [...(listeners.get(`doc:${type}`) ?? []), fn]) }
  const client = { connect: () => {}, abortConnecting: () => false, getConnectionInfo: () => ({ state: 'closed' as const, epoch: 0, startedAt: null }) }
  const runtime = createNetRecoveryRuntime({
    build: 'b', getContext: () => 'lobby', getConnState: () => 'x', getApiBaseUrl: () => 'http://api.test', isPageUnloading: () => false, getLayout: () => 'd', isStandalone: () => false,
    buildOfflineReloadUrl, getTransportClient: () => client, cancelPendingReconnect: () => {},
    env: { document: doc, window: win as never, now: () => now, setTimeout: () => 0, clearNavigationCache: () => null, createTabPresence: () => createTabPresence({ createChannel: () => null }), storage: () => null },
  })
  const summary = () => runtime.telemetry.getSummary()
  const samples = () => summary().h.reduce((a, b) => a + b, 0)
  // прекъсване 1 → изоставено при преход към игра (изминаха 20 минути в игра)
  runtime.onLobbyOutageBegin(); now += 20 * 60_000; runtime.onLobbyOutageAbandoned()
  assert.equal(summary().c.lb_outage, 1); assert.equal(summary().c.lb_softOk ?? 0, 0, 'изоставеното не е възстановено'); assert.equal(samples(), 0, 'не е в хистограмата/медианата')
  // прекъсване 2 → отделен lb_outage; времето се мери от неговото начало
  now += 5 * 60_000; runtime.onLobbyOutageBegin(); assert.equal(summary().c.lb_outage, 2, 'ново прекъсване, не продължение на изоставеното')
  now += 3_000; runtime.onLobbyRecovered()
  assert.equal(summary().c.lb_softOk, 1); assert.equal(samples(), 1, 'точно едно време за възстановяване')
  assert.equal(summary().h[1], 1, '3 s → кофата <5 s (не ~25 мин)'); assert.equal(summary().h[5], 0, 'без завишено време')
  // непрекъснато прекъсване (не е изоставено): поредният срив не е ново прекъсване — старата логика остава
  runtime.onLobbyOutageBegin(); runtime.onLobbyOutageBegin(); assert.equal(summary().c.lb_outage, 3, 'поредният срив в същото прекъсване не е ново прекъсване')
  runtime.onLobbyOutageAbandoned(); runtime.onLobbyOutageAbandoned() // идемпотентно
  now += 1_000; runtime.onLobbyOutageBegin(); assert.equal(summary().c.lb_outage, 4)
})

// ─── [S16] ping: доказателство за живот и потвърждаващ опит ─────────────────────
await check('[S16] ping: всяко валидно сървърно съобщение след ping е доказателство за жива връзка; един пропуснат срок не изоставя (потвърждаващ ping); замразяване не се брои за пропуск', () => {
  assert.equal(SUPERVISOR_PROBE_MISSES_TO_ABANDON, 2)
  const slow = (messageAtMs: number | null, expectPings: number, expectAbandon: number, label: string): void => {
    const h = createHarness(); h.connect(); h.client.setSilentSince(20_000); h.supervisor.noteFocus(); h.clock.advance(SUPERVISOR_WAKE_COALESCE_MS + 10)
    assert.equal(h.client.calls.ping, 1, label)
    if (messageAtMs !== null) { h.clock.advance(messageAtMs); h.client.message() }
    h.clock.advance(20_000)
    assert.equal(h.client.calls.ping, expectPings, `${label}: ping-ове`); assert.equal(h.client.calls.abandon, expectAbandon, `${label}: изоставяне`); assert.equal(h.counters.liveAbandon, expectAbandon, `${label}: брояч`)
  }
  slow(2_400, 1, 0, 'бавен отговор в първия срок (2,4 s) → жива връзка, без втори ping')
  slow(4_500, 2, 0, 'отговорът идва в потвърждаващия срок → жива връзка, без изоставяне')
  slow(null, 2, 1, 'два пропуснати срока → изоставяне едва след потвърждението')
  // само съобщение СЛЕД ping-а е доказателство; по-старото мълчание не е
  const old = createHarness(); old.connect(); old.client.message(); old.clock.advance(5_000); old.supervisor.noteFocus(); old.clock.advance(SUPERVISOR_WAKE_COALESCE_MS + 10)
  assert.equal(old.client.calls.ping, 1); old.clock.advance(20_000); assert.equal(old.client.calls.abandon, 1, 'съобщение ПРЕДИ ping-а не е доказателство')
  // съобщение, пристигнало точно на края на първия срок, също е доказателство
  const edge = createHarness(); edge.connect(); edge.client.setSilentSince(20_000); edge.supervisor.noteFocus(); edge.clock.advance(SUPERVISOR_WAKE_COALESCE_MS + 10)
  edge.clock.advance(SUPERVISOR_PROBE_DEADLINE_MS - 20); edge.client.message(); edge.clock.advance(60_000); assert.equal(edge.client.calls.abandon, 0)
  // замразяване: изтеклият във фонов режим срок НЕ е пропуснат ping; нужни са два ИСТИНСКИ пропуснати срока след събуждането
  const frozen = createHarness(); frozen.connect(); frozen.client.setSilentSince(20_000); frozen.supervisor.noteFocus(); frozen.clock.advance(SUPERVISOR_WAKE_COALESCE_MS + 10)
  frozen.clock.jump(10 * 60_000); frozen.clock.advance(50)
  assert.equal(frozen.client.calls.abandon, 0); assert.equal(frozen.client.calls.ping, 2, 'нов ping с пълен срок, без пропуск')
  frozen.clock.advance(SUPERVISOR_PROBE_DEADLINE_MS + 50); assert.equal(frozen.client.calls.abandon, 0, 'първият истински пропуск → потвърждение'); assert.equal(frozen.client.calls.ping, 3)
  frozen.clock.advance(SUPERVISOR_PROBE_DEADLINE_MS + 50); assert.equal(frozen.client.calls.abandon, 1, 'вторият истински пропуск → изоставяне')
  // повторно замразяване не води до изоставяне, докато няма два истински пропуска
  const twice = createHarness(); twice.connect(); twice.client.setSilentSince(20_000); twice.supervisor.noteFocus(); twice.clock.advance(SUPERVISOR_WAKE_COALESCE_MS + 10)
  for (let i = 0; i < 3; i++) { twice.clock.jump(5 * 60_000); twice.clock.advance(50) }
  assert.equal(twice.client.calls.abandon, 0, 'замразен няколко пъти — без изоставяне')
  // отговорът след замразяването е доказателство
  twice.client.message(); twice.clock.advance(60_000); assert.equal(twice.client.calls.abandon, 0)
  // сокет, сменен преди срока: съобщения/срок на стария не пипат новия
  const swapped = createHarness(); swapped.connect(); swapped.client.setSilentSince(20_000); swapped.supervisor.noteFocus(); swapped.clock.advance(SUPERVISOR_WAKE_COALESCE_MS + 10)
  swapped.client.close(); swapped.client.api.connect(); swapped.client.open(); swapped.supervisor.onSocketOpened(); swapped.client.setSilentSince(20_000); swapped.clock.advance(30_000)
  assert.equal(swapped.client.calls.abandon, 0, 'новият сокет не е изоставен заради ping на стария')
})

// ─── [S17] преход лоби → Белот/Свара ────────────────────────────────────────────
await check('[S17] преход лоби → Белот/Свара: supervisor освобождава собствеността и отменя ВСИЧКО чакащо — не прекъсва сокета на играта', () => {
  const noSocketTouched = (h: Harness, label: string): void => {
    assert.equal(h.client.calls.abort, 0, `${label}: без abort`); assert.equal(h.client.calls.abandon, 0, `${label}: без изоставяне`); assert.equal(h.counters.liveAbandon, 0, `${label}: liveAbandon`)
    assert.equal(h.counters.watchdog, 0, `${label}: watchdog`); assert.deepEqual(h.reconnectLog, h.reconnectLog.filter(() => false), `${label}: без reconnectNow от supervisor-а`)
  }
  const released = (h: Harness, label: string): void => {
    assert.equal(h.supervisor.isOwner(), false, `${label}: не е собственик`)
    assert.ok(Object.values(h.supervisor.getState().timers).every((v) => !v), `${label}: няма чакащи таймери ${JSON.stringify(h.supervisor.getState().timers)}`)
    assert.equal(h.clock.pending(), 0, `${label}: виртуалният часовник е празен`); assert.equal(h.flags.counts.end >= h.flags.counts.begin, true, `${label}: латчът е освободен`)
  }
  for (const [name, leave] of [['Белот', (h: Harness) => { h.state.ctx = null }], ['Свара', (h: Harness) => { h.state.ctx = null }]] as const) {
    // а) чакащ график (backoff) при затворен сокет
    const a = createHarness(); a.connect(); a.client.close(); assert.equal(a.supervisor.getState().timers.retry, true)
    leave(a); a.supervisor.noteServerMessage(); a.flushDeferred(); released(a, `${name}/график`); a.clock.advance(120_000); noteSocketUntouched(a, `${name}/график`)
    assert.equal(a.client.calls.connect, 1, `${name}: supervisor не стартира нов опит`); assert.equal(a.supervisor.requestAttempt(), false, 'legacy поема'); noSocketTouched(a, `${name}/график`)
    // б) watchdog на висящ опит: играта е поела — висящото свързване не се прекъсва
    const b = createHarness(); b.connect(); b.client.close(); runUntilAttempt(b); assert.equal(b.supervisor.getState().timers.watchdog, true)
    leave(b); b.clock.advance(60_000); assert.equal(b.client.calls.abort, 0, `${name}/watchdog: без abort`); released(b, `${name}/watchdog`); assert.equal(b.counters.watchdog, 0)
    // в) проверка на живота в ход (OPEN сокет, сървърът мълчи): ping е пратен, играта поема → сокетът НЕ се изоставя
    const c = createHarness(); c.connect(); c.client.setSilentSince(20_000); c.supervisor.noteFocus(); c.clock.advance(SUPERVISOR_WAKE_COALESCE_MS + 10); assert.equal(c.supervisor.getState().timers.probe, true)
    leave(c); c.clock.advance(60_000); noSocketTouched(c, `${name}/ping`); assert.equal(c.client.calls.ping, 1, `${name}/ping: без потвърждаващ ping`); assert.equal(c.client.state(), 'open'); released(c, `${name}/ping`)
    // г) коалесирана проверка (преди да е пратен ping)
    const d = createHarness(); d.connect(); d.client.setSilentSince(20_000); d.supervisor.noteVisibilityChange(); assert.equal(d.supervisor.getState().timers.wake, true)
    leave(d); d.supervisor.noteServerMessage(); d.flushDeferred(); d.clock.advance(60_000); assert.equal(d.client.calls.ping, 0, `${name}/wake: без ping`); released(d, `${name}/wake`); assert.equal(d.counters.wakeSuspect, 0)
    // д) чакаща ескалация на UI (пълен екран) и срок на стабилност
    const e = createHarness(); e.connect(); e.client.close(); let fired = 0; e.supervisor.whenVisibleOutageReaches(15_000, () => { fired += 1 })
    runUntilAttempt(e); e.client.open(); e.supervisor.onSocketOpened(); e.supervisor.onConnected(); e.client.close(); e.supervisor.whenVisibleOutageReaches(15_000, () => { fired += 1 })
    leave(e); e.supervisor.noteServerMessage(); e.flushDeferred(); e.clock.advance(120_000); assert.equal(fired, 0, `${name}/ескалация не се изпълнява`); released(e, `${name}/ескалация`)
    // е) след освобождаването legacy е единственият собственик: следващото затваряне се планира от legacy, не от supervisor-а
    const f = createHarness(); f.connect(); f.client.close(); leave(f); f.supervisor.noteServerMessage(); f.flushDeferred(); f.client.api.connect(); f.client.close()
    assert.equal(f.legacy.scheduled, 1, `${name}: legacy планира`); assert.equal(f.supervisor.getState().timers.retry, false)
  }
  // проверката на контекста в покой е O(1): нищо не се отлага, няма таймер
  const idle = createHarness(); idle.connect(); for (let i = 0; i < 50; i++) idle.supervisor.noteServerMessage()
  assert.equal(idle.deferred.length, 0, 'в покой — без отложена работа'); assert.equal(idle.clock.pending(), 0)
  // при чакащо действие — само ЕДНА отложена проверка, колкото и съобщения да идват
  const busy = createHarness(); busy.connect(); busy.client.close(); for (let i = 0; i < 50; i++) busy.supervisor.noteServerMessage()
  assert.equal(busy.deferred.length, 1, 'една отложена проверка на контекста')
  // контекстът още е лоби → нищо не се освобождава
  busy.flushDeferred(); assert.equal(busy.supervisor.isOwner(), true); assert.equal(busy.supervisor.getState().timers.retry, true)
  function noteSocketUntouched(h: Harness, label: string): void { assert.equal(h.client.calls.abort + h.client.calls.abandon, 0, label) }
})

// ─── [S15] статично окабеляване ─────────────────────────────────────────────────
await check('[S15] статично: един собственик в main.ts; куки за open/close/connected/online/health/boot; TransportControl; netFlags; Белот/Свара непроменени', () => {
  const main = readFileSync(join(root, 'src/main.ts'), 'utf8').replace(/\r\n/g, '\n')
  // единен график: делегиране ПРЕДИ legacy таймера
  const scheduleStart = main.indexOf('function scheduleServerReconnect(')
  const schedule = main.slice(scheduleStart, scheduleStart + 1_800)
  assert.ok(schedule.indexOf('connectionSupervisor?.requestAttempt(delayOverrideMs) === true') > 0 && schedule.indexOf('connectionSupervisor?.requestAttempt') < schedule.indexOf('reconnectTimerId = window.setTimeout'), 'делегиране преди legacy таймера')
  assert.match(main, /cancelPendingReconnect: \(\) => \{ clearReconnectTimer\(\); connectionSupervisor\?\.cancelPendingAttempt\(\) \}/)
  for (const hook of ['connectionSupervisor?.onSocketOpened()', 'connectionSupervisor?.onSocketClosed()', 'connectionSupervisor?.onConnected()', 'connectionSupervisor?.noteBootConnectStarted()', 'connectionSupervisor.install()']) assert.ok(main.includes(hook), hook)
  // контекстът: Белот/Свара/зрител/самостоятелни/Ludo без ludoCtx → null
  const ctx = main.slice(main.indexOf('function getSupervisedContext()'), main.indexOf('connectionSupervisor = createConnectionSupervisor'))
  assert.match(ctx, /_isStandaloneDedicatedPath\) return null/); assert.match(ctx, /activeRoom\.hasActiveRoom\(\) \|\| isBelotSpectatorSessionActive\(\)\) return null/)
  // Свара: контекст само при ефективен `svaraCtx`, иначе legacy (null)
  assert.match(ctx, /if \(isSvaraReconnectContext\(\)\) return netRecovery\.flags\.isEnabled\('svaraCtx'\) \? 'svara' : null/)
  assert.match(ctx, /lobby\.hasActiveLudoMatch\(\)\) return isLudoRecoveryContext\(\) \? 'ludo' : null/); assert.match(ctx, /firstConnectRef\?\.isCycleActive\(\) === true \? 'boot' : null/); assert.match(ctx, /isLobbySoftReconnectEligible\(\) \? 'lobby' : null/)
  // online: при собственик няма директно свързване
  const online = main.slice(main.indexOf('function handleBrowserOnline()'), main.indexOf('if (!navigator.onLine) showOfflineOverlay()'))
  assert.match(online, /const supervised = connectionSupervisor\?\.isOwner\(\) === true/); assert.match(online, /else if \(!supervised\) netRecovery\.transport\.reconnectNow\('online'\)/); assert.match(online, /if \(supervised\) return/)
  // health: ping вместо изоставяне; закъснение на здравния таймер
  assert.match(main, /connectionSupervisor\?\.probe\('health_unreachable'\) !== true\) client\.abandonUnresponsiveSocket\('health_unreachable'\)/)
  assert.match(main, /connectionSupervisor\?\.noteTimerFired\('health', scheduledAt, delayMs\)/)
  // преход към игра: проверка на контекста след всяко съобщение (микрозадача, O(1) в покой)
  assert.match(main, /connectionSupervisor\?\.noteServerMessage\(\)/)
  // lb_outage + видимо време
  assert.match(main, /onAbandoned: \(\) => \{\n {4}netRecovery\.onLobbyOutageAbandoned\(\)/)
  assert.match(main, /connectionSupervisor\.whenVisibleOutageReaches\(OFFLINE_FULL_SCREEN_DELAY_MS/)
  // директните client.connect(): не са се увеличили (boot, legacy таймер, обновяване на сесията, legacy online клонове)
  assert.ok([...main.matchAll(/client\.connect\(\)/g)].length <= 7, 'директните client.connect() не са се увеличили')
  // Белот/Свара не знаят за supervisor-а
  const banned = /connectionSupervisor|reloadHeld|createConnectionSupervisor/
  for (const dir of ['src/app/activeRoom', 'src/app/games/svara', 'src/app/svara']) {
    try { for (const file of listTsFiles(join(root, dir))) assert.doesNotMatch(readFileSync(file, 'utf8'), banned, file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  // TransportControl и netFlags
  const transport = readFileSync(join(root, 'src/app/network/reconnect/transportControl.ts'), 'utf8')
  assert.match(transport, /SCHEDULED_REASONS/); assert.match(transport, /onAttemptStarted/)
  const flags = readFileSync(join(root, 'src/app/network/netFlags.ts'), 'utf8')
  assert.match(flags, /NET_FLAGS_PRE_CONNECT: readonly NetFlagName\[\] = \['firstConnectNoReload', 'supervisor'\]/)
  assert.match(flags, /supervisor: 'A'/); assert.match(flags, /wakeObserve: 'B'/); assert.match(flags, /wakeAct: 'A'/)
})

// ─── [S18] Свара (флаг svaraCtx) ────────────────────────────────────────────────
await check('[S18] Свара: watchdog 9 s на висящо свързване; паузата между опитите ≤ 5 s (както досега); потвърдена връзка нулира стъпките; online без втори собственик; напускане на контекста → без пипане на сокета', () => {
  const h = createHarness({ ctx: 'svara' })
  h.connect(); h.client.close()
  assert.equal(h.supervisor.getState().owner, true); assert.equal(h.supervisor.getState().ctx, 'svara'); assert.equal(h.legacy.scheduled, 0, 'няма legacy график')
  // висящо свързване → abort на 9 s (веднъж), после график
  runUntilAttempt(h); assert.equal(h.client.state(), 'connecting')
  h.clock.advance(8_900); assert.equal(h.client.calls.abort, 0); h.clock.advance(200); assert.equal(h.client.calls.abort, 1); assert.equal(h.counters.watchdog, 1)
  h.client.close()
  // последователни неуспехи: паузите растат, но никога над 5 s (таванът на досегашния път)
  const waits: number[] = []
  for (let index = 0; index < 8; index++) { waits.push(runUntilAttempt(h)); h.client.close() }
  assert.ok(Math.max(...waits) <= 5_100, 'таван 5 s: ' + JSON.stringify(waits))
  assert.ok(Math.max(...waits) >= 3_000, 'паузите растат: ' + JSON.stringify(waits))
  // мигаща, но НЕвъзстановена връзка (open + connected, без потвърден мач) → стъпките НЕ се нулират
  const flaps: number[] = []
  for (let index = 0; index < 4; index++) { runUntilAttempt(h); h.connect(); h.client.close(); flaps.push(runUntilAttempt(h)); h.client.close() }
  assert.ok(flaps[flaps.length - 1]! >= 3_000, 'мигаща връзка без възстановяване продължава да расте: ' + JSON.stringify(flaps))
  // потвърдено възстановяване на мача нулира стъпките → следващото прекъсване започва от ~1 s
  runUntilAttempt(h); h.connect(); h.supervisor.noteRecovered(); h.client.close()
  const afterSuccess = runUntilAttempt(h)
  assert.ok(afterSuccess <= 1_300, 'след потвърдено възстановяване първата пауза е ~1 s: ' + afterSuccess)
  // един собственик: online при чакащ график не създава втори график
  h.client.close(); h.state.online = false; h.supervisor.noteOffline(); h.state.online = true
  assert.equal(h.supervisor.noteOnline(), true); assert.equal(h.supervisor.getState().timers.retry, true, 'един график')
  const attemptsBefore = h.client.calls.connect; h.clock.advance(4_000) // online е изричен опит: TransportControl го ограничава на ≥2 s от предишния
  assert.equal(h.client.calls.connect - attemptsBefore, 1, 'точно един опит')
  // напускане на контекста (напр. Белот поема) → собствеността се освобождава, без abort на сокета
  h.state.ctx = null; h.supervisor.noteServerMessage(); h.flushDeferred()
  const aborts = h.client.calls.abort; h.clock.advance(60_000)
  assert.equal(h.client.calls.abort, aborts, 'не пипа сокета след напускане на контекста'); assert.equal(h.supervisor.getState().owner, false)
})

await check('[S18б] Свара без ефективен svaraCtx (контекст null) → изцяло legacy; лобито не е засегнато от тавана и нулирането', () => {
  const off = createHarness({ ctx: null }); off.client.open(); off.client.close()
  assert.equal(off.legacy.scheduled, 1); assert.equal(off.flags.counts.begin, 0); assert.equal(off.clock.pending(), 0)
  // лоби: стъпките продължават да растат до 15 s и НЕ се нулират от потвърдена връзка (мигаща връзка расте)
  const lobby = createHarness({ ctx: 'lobby' })
  lobby.connect(); lobby.client.close()
  const waits: number[] = []
  for (let index = 0; index < 6; index++) { waits.push(runUntilAttempt(lobby)); lobby.client.close() }
  assert.ok(Math.max(...waits) > 5_100, 'лобито запазва таван 15 s: ' + JSON.stringify(waits))
  runUntilAttempt(lobby); lobby.connect(); lobby.client.close()
  assert.ok(runUntilAttempt(lobby) > 5_100, 'лобито: потвърдена връзка не нулира стъпките')
})

await check('[S19] Свара: проверката на живота е ЕДНА — при събуждане supervisor-ът я прехвърля на svaraLivenessMonitor (без свой ping/проба/таймер); лобито продължава със своя проба', () => {
  let delegated = 0
  const h = createHarness({ ctx: 'svara', delegate: (ctx) => { if (ctx !== 'svara') return false; delegated += 1; return true } })
  h.connect(); h.client.setSilentSince(5_000)
  h.supervisor.noteVisibilityChange(); h.supervisor.noteFocus(); h.supervisor.notePageShow(false); h.supervisor.noteResume() // един прозорец → една проверка
  h.clock.advance(400)
  assert.equal(delegated, 1, 'една прехвърлена проверка (сливане на сигналите)')
  assert.equal(h.client.calls.ping, 0, 'supervisor-ът не праща свой ping'); assert.equal(h.supervisor.getState().timers.probe, false, 'без своя проба/срок')
  h.clock.advance(60_000); assert.equal(h.client.calls.abandon, 0, 'supervisor-ът не изоставя сокета на Свара'); assert.equal(h.client.calls.ping, 0)
  assert.equal(h.counters.wakeSuspect, 1)
  // лоби: същият делегат връща false → собствената проба на supervisor-а
  const lobby = createHarness({ ctx: 'lobby', delegate: (ctx) => ctx === 'svara' })
  lobby.connect(); lobby.client.setSilentSince(5_000); lobby.supervisor.noteVisibilityChange(); lobby.clock.advance(400)
  assert.equal(lobby.client.calls.ping, 1, 'лобито: собствен ping'); assert.equal(lobby.supervisor.getState().timers.probe, true)
})

await check('[S20] Свара: напускане на контекста освобождава всичко чакащо (график, watchdog, събуждане, стабилност); при чакащ опит и затворен сокет — предава се на legacy график, без нов опит от supervisor-а', () => {
  for (const phase of ['retry', 'watchdog', 'wake', 'stable'] as const) {
    let handedOver = 0
    const h = createHarness({ ctx: 'svara', onReleasedWhileClosed: () => { handedOver += 1 } })
    h.connect(); h.client.close()
    if (phase === 'watchdog') runUntilAttempt(h)
    if (phase === 'stable') { runUntilAttempt(h); h.connect() }
    if (phase === 'wake') { runUntilAttempt(h); h.connect(); h.client.setSilentSince(5_000); h.supervisor.noteFocus() }
    assert.equal(h.supervisor.getState().owner, true, phase)
    const connectsBefore = h.client.calls.connect, aborts = h.client.calls.abort, pings = h.client.calls.ping
    h.state.ctx = null; h.supervisor.noteServerMessage(); h.flushDeferred()
    h.clock.advance(120_000)
    const st = h.supervisor.getState()
    assert.equal(st.owner, false, phase + ': собственост'); assert.deepEqual(Object.values(st.timers).filter(Boolean), [], phase + ': останали таймери'); assert.equal(h.clock.pending(), 0, phase + ': таймери в часовника')
    assert.equal(h.client.calls.connect, connectsBefore, phase + ': supervisor-ът не свързва след напускане'); assert.equal(h.client.calls.abort, aborts, phase + ': без abort'); assert.equal(h.client.calls.ping, pings, phase + ': без ping')
    // предаване само когато опитът е чакал при затворен сокет
    assert.equal(handedOver, phase === 'retry' ? 1 : 0, phase + ': предаване на legacy')
  }
  // чакащ график, който изтича точно след напускането на контекста → предаване (не „забравена“ връзка)
  let handed = 0
  const h2 = createHarness({ ctx: 'svara', onReleasedWhileClosed: () => { handed += 1 } })
  h2.connect(); h2.client.close(); h2.state.ctx = null; h2.clock.advance(60_000)
  assert.equal(handed, 1); assert.equal(h2.client.calls.connect, 1, 'supervisor-ът не свързва сам'); assert.equal(h2.clock.pending(), 0)
})


// ─── [S20] Домино (флаг dominoCtx, Етап 5Е) ───────────────────────────────────
await check('[S21] Домино: същият контекст като Свара — watchdog 9 s; паузата ≤ 5 s; потвърдено възстановяване нулира стъпките; мигаща връзка расте; напускане на контекста освобождава собствеността', () => {
  const h = createHarness({ ctx: 'domino' })
  h.connect(); h.client.close()
  assert.equal(h.supervisor.getState().owner, true); assert.equal(h.supervisor.getState().ctx, 'domino'); assert.equal(h.legacy.scheduled, 0, 'няма legacy график')
  runUntilAttempt(h); assert.equal(h.client.state(), 'connecting')
  h.clock.advance(8_900); assert.equal(h.client.calls.abort, 0); h.clock.advance(200); assert.equal(h.client.calls.abort, 1); assert.equal(h.counters.watchdog, 1)
  h.client.close()
  const waits: number[] = []
  for (let index = 0; index < 8; index++) { waits.push(runUntilAttempt(h)); h.client.close() }
  assert.ok(Math.max(...waits) <= 5_100, 'таван 5 s: ' + JSON.stringify(waits))
  assert.ok(Math.max(...waits) >= 3_000, 'паузите растат: ' + JSON.stringify(waits))
  const flaps: number[] = []
  for (let index = 0; index < 4; index++) { runUntilAttempt(h); h.connect(); h.client.close(); flaps.push(runUntilAttempt(h)); h.client.close() }
  assert.ok(flaps[flaps.length - 1]! >= 3_000, 'мигаща връзка без потвърдено състояние продължава да расте: ' + JSON.stringify(flaps))
  runUntilAttempt(h); h.connect(); h.supervisor.noteRecovered(); h.client.close()
  assert.ok(runUntilAttempt(h) <= 1_300, 'след потвърдено възстановяване първата пауза е ~1 s')
  h.state.ctx = null; h.supervisor.noteServerMessage(); h.flushDeferred()
  const aborts = h.client.calls.abort; h.clock.advance(60_000)
  assert.equal(h.client.calls.abort, aborts, 'не пипа сокета след напускане на контекста'); assert.equal(h.supervisor.getState().owner, false)
  // статично: контекстът във main.ts е само при активен мач (флагът е в самия адаптер); флагът е в каталога
  const main = readFileSync(join(process.cwd(), 'src', 'main.ts'), 'utf8')
  assert.match(main, /if \(isDominoRecoveryContext\(\)\) return 'domino'/)
  assert.match(readFileSync(join(process.cwd(), 'src', 'app', 'network', 'netFlags.ts'), 'utf8'), /dominoCtx: 'A'/)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

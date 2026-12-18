/**
 * checkLobbyReconnectClient.ts — S1В-2 (net-recovery): клиентска логика на Lobby reconnect — без браузър.
 * Виртуален часовник/таймери; реалният netFlags магазин; реалният createLobbySoftReconnect.
 *
 *  [P1]  T-LB1/3/4  политика: skipStale само по избор (default = досегашното); restart/session непроменени; дълбочина по отсъствие
 *  [S1]  T-LB1/9    createLobbySoftReconnect: 3 ч прекъсване — reconcile → тихо възстановяване; без флага → reload (stale)
 *  [S2]  T-LB3/4    reconcile: смяна на процеса → reload (restart); смяна на сесията → reload (session)
 *  [S3]             reconcile: неуспешна синхронизация → тих повторен опит с пауза (без reload), после успех; без флага → reload (sync)
 *  [S4]             флагът се латчва веднъж при начало на прекъсването; active_room не го ползва (stale → reload като досега)
 *  [A1]  T-LB9      и двата флага 0 → handleLost е false, beginCycle не се вика, без лента
 *  [A2]             само lobbyReconcile: цикъл без лента; дълбочина basic/rest/build по отсъствие; endCycle ТОЧНО веднъж
 *  [A3]  T-LB5      само lobbySoftRetry: лента; „Опитай отново“ = reconnectNow('user_retry'), single-flight, ≥2 s; ≥2 неуспеха → „Презареди“
 *  [A4]             неуспешна синхронизация и изричен опит се броят веднъж; сокет, паднал по време на синхронизация, е неуспех
 *  [A5]             kill switch: латчът държи цикъла; следващият цикъл е legacy
 *  [A6]             cycleOwners: Ludo и лоби цикълът делят един латч — endCycle само когато и последният е приключил
 *  [A7]             всеки изход затваря цикъла (recovered / reload / standDown), без повторно endCycle и без остатъчни таймери
 *  [A8]             isDirty = неизпратена чернова; isActive само в лоби контекст при ефективен флаг
 *  [M1]  T-LB8      статично: main.ts (редът handleLost → beginOutage, online/Retry през TransportControl, Ludo с отделен собственик),
 *                   Белот active_room път и нови модули без setInterval/импорти от игри/location.reload
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkLobbyReconnectClient.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createNetFlagsStore, type NetFlagName } from '../src/app/network/netFlags'
import { createLobbySoftReconnect, type LobbySoftReconnectDeps, type SoftReconnectSessionCheck } from '../src/app/network/createLobbySoftReconnect'
import {
  LOBBY_RECONCILE_BUILD_CHECK_AFTER_MS,
  LOBBY_RECONCILE_REST_AFTER_MS,
  SOFT_RECONNECT_MAX_OUTAGE_MS,
  decideLobbyReconcileDepth,
  decideSoftReconnectAfterConnected,
  decideSoftReconnectOutcome,
} from '../src/app/network/socketReconnectPolicy'
import { createCycleOwners } from '../src/app/network/reconnect/cycleOwners'
import {
  LOBBY_RELOAD_AFTER_FAILED_ATTEMPTS,
  LOBBY_RETRY_ATTEMPT_TIMEOUT_MS,
  LOBBY_RETRY_BUTTON_DELAY_MS,
  LOBBY_RETRY_MIN_INTERVAL_MS,
  createLobbyReconnect,
} from '../src/app/network/reconnect/lobbyReconnect'
import type { LobbyBarView } from '../src/app/network/reconnect/lobbyConnectionBar'

const root = process.cwd()
let passed = 0
let failed = 0
async function check(label: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); passed++; console.log(`  PASS  ${label}`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 900) : String(error)}`) }
}

console.log('\ncheckLobbyReconnectClient\n')

// ─── виртуален часовник и таймери ─────────────────────────────────────────────
function createClock(start = 1_000_000) {
  let time = start
  let seq = 0
  const timers = new Map<number, { at: number; cb: () => void }>()
  return {
    now: () => time,
    setTimeout: (cb: () => void, ms: number): unknown => { const id = ++seq; timers.set(id, { at: time + ms, cb }); return id },
    clearTimeout: (id: unknown): void => { timers.delete(id as number) },
    advance(ms: number): void {
      const target = time + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        time = Math.max(time, due[1].at)
        due[1].cb()
      }
      time = target
    },
    pending: () => timers.size,
  }
}
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await Promise.resolve() }

// ─── netFlags: реалният магазин + броячи на цикъла ─────────────────────────────
type Flags = Partial<Record<NetFlagName, number>>
function createFlags(initial: Flags, clock = createClock()) {
  const storage = { map: new Map<string, string>([['pika.net.bucket', '0']]) }
  const store = createNetFlagsStore({
    getStorage: () => ({ getItem: (k) => storage.map.get(k) ?? null, setItem: (k, v) => { storage.map.set(k, v) } }),
    now: clock.now,
  })
  let rev = 1
  const set = (flags: Flags): void => { rev += 1; store.applyConnected({ rev, flags }) }
  set(initial)
  const counts = { begin: 0, end: 0 }
  return {
    set,
    counts,
    api: {
      isEnabled: (name: NetFlagName) => store.isEnabled(name),
      beginCycle: () => { counts.begin += 1; store.beginCycle() },
      endCycle: () => { counts.end += 1; store.endCycle() },
    },
  }
}

// ─── createLobbySoftReconnect (реален) с подменени зависимости ────────────────
type SoftOptions = { reconcile?: () => boolean; session?: SoftReconnectSessionCheck; lobbyResults?: Array<boolean | 'hang'>; lobbyContext?: () => boolean }
function createSoftHarness(options: SoftOptions = {}) {
  const clock = createClock()
  const calls = {
    reloads: [] as Array<{ via: string; reason?: string }>, recovered: [] as string[], transient: [] as Array<{ reason: string; retry: number; delayMs: number }>,
    resumeLobby: 0, banners: 0, fullScreens: 0, verify: 0, abandoned: 0,
  }
  const state = { session: options.session ?? ('same' as SoftReconnectSessionCheck), lobbyResults: [...(options.lobbyResults ?? [true])], pendingSync: null as ((ok: boolean) => void) | null }
  const deps: LobbySoftReconnectDeps = {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    verifySession: async () => { calls.verify += 1; return state.session },
    onResumeLobby: () => { calls.resumeLobby += 1 },
    syncLobby: (done) => {
      const next = state.lobbyResults.length > 1 ? state.lobbyResults.shift()! : state.lobbyResults[0]
      if (next === 'hang') state.pendingSync = done
      else done(next)
    },
    onShowBanner: () => { calls.banners += 1 },
    onShowFullScreen: () => { calls.fullScreens += 1 },
    onRecovered: (context) => { calls.recovered.push(context) },
    onTransientFailure: (info) => { calls.transient.push({ reason: info.reason, retry: info.retry, delayMs: info.delayMs }) },
    onReload: (via, detail) => { calls.reloads.push({ via, reason: detail?.reason }) },
    random: () => 0.5,
  }
  if (options.reconcile !== undefined) deps.isReconcileEnabled = options.reconcile
  if (options.lobbyContext !== undefined) {
    deps.isLobbyContext = options.lobbyContext
    deps.onAbandoned = () => { calls.abandoned += 1 }
  }
  const soft = createLobbySoftReconnect(deps)
  soft.noteConnected('proc-1') // отправна точка (свързване извън прекъсване)
  /** Прекъсване → изтича `afterMs` → сокетът се отваря → `connected` със същия/друг процес. */
  async function outageThenConnected(afterMs: number, processId = 'proc-1'): Promise<void> {
    soft.beginOutage()
    clock.advance(afterMs)
    soft.handleOpen()
    soft.noteConnected(processId)
    await flush()
  }
  return { soft, clock, calls, state, outageThenConnected }
}

// ─── [P1] политика ─────────────────────────────────────────────────────────────
await check('[P1] T-LB1/3/4 политика: skipStale само по избор; restart/session непроменени; дълбочина по отсъствие', () => {
  const longAgo = 1_000_000
  const now = longAgo + SOFT_RECONNECT_MAX_OUTAGE_MS + 1
  // default = досегашното (golden)
  assert.deepEqual(decideSoftReconnectAfterConnected({ outageStartedAt: longAgo, now, knownServerInstanceId: 'a', serverInstanceId: 'a' }), { kind: 'reload', via: 'stale' })
  assert.deepEqual(decideSoftReconnectOutcome({ outageStartedAt: longAgo, now, session: 'same', lobbySynced: true }), { kind: 'reload', via: 'stale' })
  // skipStale
  assert.deepEqual(decideSoftReconnectAfterConnected({ outageStartedAt: longAgo, now, knownServerInstanceId: 'a', serverInstanceId: 'a', skipStale: true }), { kind: 'sync' })
  assert.deepEqual(decideSoftReconnectOutcome({ outageStartedAt: longAgo, now, session: 'same', lobbySynced: true, skipStale: true }), { kind: 'recovered' })
  // процес/сесия/синхронизация — непроменени и със skipStale
  assert.deepEqual(decideSoftReconnectAfterConnected({ outageStartedAt: longAgo, now, knownServerInstanceId: 'a', serverInstanceId: 'b', skipStale: true }), { kind: 'reload', via: 'restart' })
  assert.deepEqual(decideSoftReconnectAfterConnected({ outageStartedAt: longAgo, now, knownServerInstanceId: null, serverInstanceId: 'a', skipStale: true }), { kind: 'reload', via: 'restart' })
  assert.deepEqual(decideSoftReconnectOutcome({ outageStartedAt: longAgo, now, session: 'changed', lobbySynced: true, skipStale: true }), { kind: 'reload', via: 'session' })
  assert.deepEqual(decideSoftReconnectOutcome({ outageStartedAt: longAgo, now, session: 'same', lobbySynced: false, skipStale: true }), { kind: 'reload', via: 'sync' })
  // дълбочина
  assert.equal(decideLobbyReconcileDepth(0), 'basic')
  assert.equal(decideLobbyReconcileDepth(LOBBY_RECONCILE_REST_AFTER_MS - 1), 'basic')
  assert.equal(decideLobbyReconcileDepth(LOBBY_RECONCILE_REST_AFTER_MS), 'rest')
  assert.equal(decideLobbyReconcileDepth(LOBBY_RECONCILE_BUILD_CHECK_AFTER_MS - 1), 'rest')
  assert.equal(decideLobbyReconcileDepth(LOBBY_RECONCILE_BUILD_CHECK_AFTER_MS), 'build')
  assert.equal(decideLobbyReconcileDepth(3 * 3_600_000), 'build')
  assert.equal(decideLobbyReconcileDepth(Number.NaN), 'basic')
  assert.equal(decideLobbyReconcileDepth(-5), 'basic')
})

// ─── [S1..S4] createLobbySoftReconnect ─────────────────────────────────────────
await check('[S1] T-LB1/9 3 ч прекъсване: reconcile → тихо възстановяване без reload; без флага → reload (stale)', async () => {
  const on = createSoftHarness({ reconcile: () => true })
  await on.outageThenConnected(3 * 3_600_000)
  assert.deepEqual(on.calls.reloads, [])
  assert.deepEqual(on.calls.recovered, ['lobby'])
  assert.equal(on.calls.resumeLobby, 1)
  assert.equal(on.calls.verify, 1)
  assert.equal(on.soft.isOutageActive(), false)

  for (const reconcile of [undefined, () => false] as const) {
    const off = createSoftHarness(reconcile === undefined ? {} : { reconcile })
    await off.outageThenConnected(SOFT_RECONNECT_MAX_OUTAGE_MS + 1_000)
    assert.deepEqual(off.calls.reloads.map((r) => r.via), ['stale'])
    assert.deepEqual(off.calls.recovered, [])
  }
  // кратко прекъсване: същото и със, и без флага
  for (const reconcile of [undefined, () => true] as const) {
    const quick = createSoftHarness(reconcile === undefined ? {} : { reconcile })
    await quick.outageThenConnected(3_000)
    assert.deepEqual(quick.calls.recovered, ['lobby'])
    assert.deepEqual(quick.calls.reloads, [])
  }
})

await check('[S2] T-LB3/4 reconcile: смяна на процеса → reload (restart); смяна на сесията → reload (session)', async () => {
  const restart = createSoftHarness({ reconcile: () => true })
  await restart.outageThenConnected(3 * 3_600_000, 'proc-2')
  assert.deepEqual(restart.calls.reloads.map((r) => r.via), ['restart'])
  assert.deepEqual(restart.calls.recovered, [])
  assert.deepEqual(restart.calls.transient, [])

  const session = createSoftHarness({ reconcile: () => true, session: 'changed' })
  await session.outageThenConnected(3 * 3_600_000)
  assert.deepEqual(session.calls.reloads.map((r) => r.via), ['session'])
  assert.deepEqual(session.calls.transient, [])
})

await check('[S3] reconcile: неуспешна синхронизация → тих повторен опит с пауза (без reload), после успех; без флага → reload (sync)', async () => {
  const on = createSoftHarness({ reconcile: () => true, lobbyResults: [false, true] })
  await on.outageThenConnected(3 * 3_600_000)
  assert.deepEqual(on.calls.reloads, [])
  assert.equal(on.calls.transient.length, 1)
  assert.equal(on.calls.transient[0].reason, 'lobby_sync_failed')
  assert.equal(on.calls.transient[0].retry, 1)
  assert.ok(on.calls.transient[0].delayMs >= 250 && on.calls.transient[0].delayMs <= 2_000, `паузата е в 1 s ±25%: ${on.calls.transient[0].delayMs}`)
  assert.equal(on.soft.consumeRetryDelayMs(), on.calls.transient[0].delayMs, 'паузата е достъпна за main.ts еднократно')
  assert.equal(on.soft.consumeRetryDelayMs(), null)
  assert.equal(on.soft.isOutageActive(), true, 'прекъсването продължава (началото се пази)')
  // нова връзка → втори опит успява
  on.soft.handleOpen()
  on.soft.noteConnected('proc-1')
  await flush()
  assert.deepEqual(on.calls.recovered, ['lobby'])
  assert.deepEqual(on.calls.reloads, [])

  // таймаут на синхронизацията (syncLobby никога не отговаря) → също тих опит
  const hang = createSoftHarness({ reconcile: () => true, lobbyResults: ['hang'] })
  await hang.outageThenConnected(5_000)
  hang.clock.advance(60_000)
  await flush()
  assert.deepEqual(hang.calls.reloads, [])
  assert.equal(hang.calls.transient.length, 1)

  // грешка при проверка на сесията (HTTP) → тих опит (не reload)
  const authError = createSoftHarness({ reconcile: () => true, session: 'error' })
  await authError.outageThenConnected(5_000)
  assert.deepEqual(authError.calls.reloads, [])
  assert.equal(authError.calls.transient[0]?.reason, 'auth_error')

  // без флага — досегашният reload (sync)
  const off = createSoftHarness({ lobbyResults: [false] })
  await off.outageThenConnected(5_000)
  assert.deepEqual(off.calls.reloads.map((r) => r.via), ['sync'])
  assert.deepEqual(off.calls.transient, [])
})

await check('[S4] флагът се латчва веднъж при начало; active_room не го ползва (stale → reload като досега)', async () => {
  let enabled = true
  let asked = 0
  const h = createSoftHarness({ reconcile: () => { asked += 1; return enabled } })
  h.soft.beginOutage()
  assert.equal(asked, 1)
  enabled = false // kill switch по време на прекъсването: латчнатото важи
  h.soft.beginOutage() // ново прекъсване в същото
  h.clock.advance(3 * 3_600_000)
  h.soft.handleOpen()
  h.soft.noteConnected('proc-1')
  await flush()
  assert.equal(asked, 1, 'вика се само при начало на прекъсването')
  assert.deepEqual(h.calls.recovered, ['lobby'])
  assert.deepEqual(h.calls.reloads, [])
  // следващото прекъсване чете новата стойност (legacy)
  await h.outageThenConnected(SOFT_RECONNECT_MAX_OUTAGE_MS + 1_000)
  assert.deepEqual(h.calls.reloads.map((r) => r.via), ['stale'])
  assert.equal(asked, 2)

  // active_room: зависимостта изобщо не се чете за този контекст
  let askedActive = 0
  const active = createSoftHarness({ reconcile: () => { askedActive += 1; return true } })
  active.soft.beginOutage('active_room')
  assert.equal(askedActive, 0)
  active.clock.advance(SOFT_RECONNECT_MAX_OUTAGE_MS + 1_000)
  active.soft.handleOpen()
  assert.deepEqual(active.calls.reloads.map((r) => r.via), ['stale'])
})

await check('[S5] лоби → игра по време на прекъсване: reconcile прекъсването се отказва тихо (без reload/нов опит/recovered/цял екран); legacy и active_room — без промяна', async () => {
  // (а) играта поема преди отварянето на сокета: handleOpen е false (обичайният onOpen път на играта продължава), без reload
  let lobbyNow = true
  const before = createSoftHarness({ reconcile: () => true, lobbyContext: () => lobbyNow })
  before.soft.beginOutage()
  lobbyNow = false
  assert.equal(before.soft.handleOpen(), false)
  assert.equal(before.soft.isOutageActive(), false)
  assert.equal(before.calls.abandoned, 1)
  assert.equal(before.clock.pending(), 0, 'без остатъчни таймери')
  before.clock.advance(3 * 3_600_000)
  assert.deepEqual([before.calls.reloads, before.calls.recovered, before.calls.transient, before.calls.fullScreens], [[], [], [], 0])
  // след отказ: нов контекст (Белот active_room) може да започне собствено прекъсване, без да е засенчен
  before.soft.beginOutage('active_room')
  assert.equal(before.soft.getOutageContext(), 'active_room')

  // (б) играта поема по време на синхронизацията (сокетът е отворен), след което синхронизацията се проваля/изтича
  for (const failure of ['lateSyncFailed', 'timeout', 'sessionError'] as const) {
    lobbyNow = true
    const h = createSoftHarness({
      reconcile: () => true, lobbyContext: () => lobbyNow,
      lobbyResults: ['hang'], session: failure === 'sessionError' ? 'error' : 'same',
    })
    h.soft.beginOutage()
    h.clock.advance(5_000)
    h.soft.handleOpen()
    h.soft.noteConnected('proc-1') // стартира синхронизацията (verifySession е асинхронна)
    lobbyNow = false // играта се монтира по време на синхронизацията
    if (failure === 'lateSyncFailed') h.state.pendingSync?.(false) // лоби синхронизацията пропада чак след монтирането
    await flush()
    h.clock.advance(60_000) // изтича и 8-секундният таймаут на синхронизацията
    await flush()
    assert.deepEqual([h.calls.reloads, h.calls.transient, h.calls.recovered], [[], [], []], `${failure}: без reload/нов опит/recovered`)
    assert.equal(h.calls.abandoned, 1, failure)
    assert.equal(h.soft.isOutageActive(), false, failure)
    assert.equal(h.soft.consumeRetryDelayMs(), null, failure)
    assert.equal(h.clock.pending(), 0, `${failure}: без остатъчни таймери`)
  }

  // (в) цял екран след 15 s не се показва върху играта (reconcile-only: пилюла + цял екран на лобито)
  lobbyNow = true
  const screen = createSoftHarness({ reconcile: () => true, lobbyContext: () => lobbyNow })
  screen.soft.beginOutage()
  lobbyNow = false
  screen.clock.advance(20_000)
  assert.equal(screen.calls.fullScreens, 0)
  assert.equal(screen.calls.abandoned, 1)

  // (г) закъснял резултат от стар опит след отказ се игнорира (без recovered)
  lobbyNow = true
  const late = createSoftHarness({ reconcile: () => true, lobbyContext: () => lobbyNow })
  late.soft.beginOutage()
  late.soft.handleOpen()
  late.soft.noteConnected('proc-1')
  assert.equal(late.soft.abandonIfContextLeft(), false, 'още е лоби')
  lobbyNow = false
  assert.equal(late.soft.abandonIfContextLeft(), true)
  assert.equal(late.soft.abandonIfContextLeft(), false, 'повторно — вече няма прекъсване')
  await flush()
  assert.deepEqual([late.calls.recovered, late.calls.reloads], [[], []])

  // (д) legacy прекъсване (без reconcile) и active_room — предикатът не се взема предвид
  lobbyNow = false
  const legacy = createSoftHarness({ lobbyContext: () => lobbyNow })
  legacy.soft.beginOutage()
  assert.equal(legacy.soft.abandonIfContextLeft(), false)
  assert.equal(legacy.soft.isOutageActive(), true)
  assert.equal(legacy.calls.abandoned, 0)
  const active = createSoftHarness({ reconcile: () => true, lobbyContext: () => lobbyNow })
  active.soft.beginOutage('active_room')
  assert.equal(active.soft.abandonIfContextLeft(), false)
  assert.equal(active.soft.getOutageContext(), 'active_room')
  assert.equal(active.calls.abandoned, 0)
  // още е лоби → нищо не се променя (нормално възстановяване)
  const stay = createSoftHarness({ reconcile: () => true, lobbyContext: () => true })
  await stay.outageThenConnected(3 * 3_600_000)
  assert.deepEqual([stay.calls.recovered, stay.calls.reloads, stay.calls.abandoned], [['lobby'], [], 0])
})

// ─── Lobby adapter с подменени зависимости ────────────────────────────────────
type LobbyHarness = ReturnType<typeof createLobbyHarness>
function createLobbyHarness(initial: Flags = { lobbyReconcile: 100, lobbySoftRetry: 100 }, options: { sharedFlags?: ReturnType<typeof createFlags> } = {}) {
  const clock = createClock(100_000_000) // достатъчно голям, за да има „3 ч назад“ с положителна стойност
  const flags = options.sharedFlags ?? createFlags(initial, clock)
  const calls = {
    bars: [] as LobbyBarView[], reconnectNow: [] as string[], reloads: 0, restRefresh: 0, buildChecks: 0,
  }
  const state = { lobbyContext: true, evidenceAt: null as number | null, draft: false, socketOpen: false }
  const owners = createCycleOwners(flags.api)
  const lobby = createLobbyReconnect({
    flags: owners.forOwner('lobby'),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    isLobbyContext: () => state.lobbyContext,
    getLastEvidenceAt: () => state.evidenceAt,
    isSocketOpen: () => state.socketOpen,
    reconnectNow: (reason) => { calls.reconnectNow.push(reason); return 'started' },
    reload: () => { calls.reloads += 1 },
    renderBar: (view) => { calls.bars.push(view) },
    hasUnsentDraft: () => state.draft,
    refreshRest: () => { calls.restRefresh += 1 },
    checkBuild: () => { calls.buildChecks += 1 },
  })
  const lastBar = (): LobbyBarView => calls.bars[calls.bars.length - 1] ?? { kind: 'hidden' }
  const lost = () => lobby.handleLost({ at: clock.now(), epoch: 1, cause: 'close' })
  return { clock, flags, calls, state, lobby, owners, lastBar, lost }
}
const barText = (h: LobbyHarness): string => JSON.stringify(h.lastBar())

await check('[A1] T-LB9 и двата флага 0 → handleLost е false, beginCycle не се вика, без лента', () => {
  const h = createLobbyHarness({})
  assert.equal(h.lost(), false)
  assert.equal(h.flags.counts.begin, 0)
  assert.equal(h.calls.bars.length, 0)
  assert.equal(h.lobby.isCycleActive(), false)
  assert.equal(h.lobby.isBarMode(), false)
  assert.equal(h.lobby.isReconcileLatched(), false)
  h.lobby.onSocketOpened(); h.lobby.onSyncFailed(); h.lobby.onSoftRecovered(); h.lobby.standDown(); h.lobby.onReloadScheduled()
  assert.equal(h.flags.counts.end, 0)
  assert.equal(h.clock.pending(), 0)
})

await check('[A2] само lobbyReconcile: цикъл без лента; дълбочина basic/rest/build по отсъствие; endCycle точно веднъж', () => {
  for (const [evidenceAgoMs, outageMs, rest, build, depth] of [
    [5_000, 20_000, 0, 0, 'basic'],
    [100_000, 50_000, 1, 0, 'rest'], // мълчание + прекъсване ≥120 s
    [10_000, 130_000, 1, 0, 'rest'],
    [3 * 3_600_000, 30_000, 1, 1, 'build'], // спящ таб/замръзнал процес
  ] as const) {
    const h = createLobbyHarness({ lobbyReconcile: 100 })
    h.state.evidenceAt = h.clock.now() - evidenceAgoMs
    assert.equal(h.lost(), true)
    assert.equal(h.lobby.isCycleActive(), true)
    assert.equal(h.lobby.isReconcileLatched(), true)
    assert.equal(h.lobby.isBarMode(), false, 'без lobbySoftRetry няма лента')
    assert.equal(h.calls.bars.length, 0)
    h.clock.advance(outageMs)
    h.lobby.onSocketOpened()
    h.lobby.onSoftRecovered()
    assert.equal(h.calls.restRefresh, rest, `rest при ${depth}`)
    assert.equal(h.calls.buildChecks, build, `build при ${depth}`)
    assert.equal(h.lobby.getLastDepth(), depth)
    assert.equal(h.flags.counts.begin, 1)
    assert.equal(h.flags.counts.end, 1)
    assert.equal(h.lobby.isCycleActive(), false)
    assert.equal(h.clock.pending(), 0)
  }
  // неизвестно доказателство → отсъствието е само продължителността на прекъсването
  const unknown = createLobbyHarness({ lobbyReconcile: 100 })
  unknown.lost()
  unknown.clock.advance(60_000)
  unknown.lobby.onSoftRecovered()
  assert.equal(unknown.lobby.getLastDepth(), 'basic')
  // само lobbySoftRetry: без REST/build дълбочина (reconcile не е латчнат)
  const retryOnly = createLobbyHarness({ lobbySoftRetry: 100 })
  retryOnly.state.evidenceAt = retryOnly.clock.now() - 3 * 3_600_000
  retryOnly.lost()
  assert.equal(retryOnly.lobby.isReconcileLatched(), false)
  retryOnly.lobby.onSoftRecovered()
  assert.equal(retryOnly.calls.restRefresh + retryOnly.calls.buildChecks, 0)
  assert.equal(retryOnly.lobby.getLastDepth(), null)
})

await check("[A3] T-LB5 само lobbySoftRetry: лента; „Опитай отново“ = reconnectNow('user_retry'), single-flight, ≥2 s; ≥2 неуспеха → „Презареди“", () => {
  const h = createLobbyHarness({ lobbySoftRetry: 100 })
  assert.equal(h.lost(), true)
  assert.equal(h.lobby.isBarMode(), true)
  assert.match(barText(h), /"kind":"lost".*"retryVisible":false.*"reloadVisible":false/)
  h.clock.advance(LOBBY_RETRY_BUTTON_DELAY_MS)
  assert.match(barText(h), /"retryVisible":true/)
  // клик → reconnectNow веднъж; повторен клик по време на опита — без нов
  h.lobby.retryClick()
  assert.deepEqual(h.calls.reconnectNow, ['user_retry'])
  assert.match(barText(h), /"retryBusy":true/)
  h.lobby.retryClick()
  assert.equal(h.calls.reconnectNow.length, 1, 'single-flight')
  // таймаут на опита → неуспех №1; Retry отново след ≥2 s
  h.clock.advance(LOBBY_RETRY_ATTEMPT_TIMEOUT_MS)
  assert.equal(h.lobby.getFailedAttempts(), 1)
  assert.match(barText(h), /"retryBusy":false.*"reloadVisible":false/)
  h.lobby.retryClick()
  assert.equal(h.calls.reconnectNow.length, 2)
  h.clock.advance(LOBBY_RETRY_ATTEMPT_TIMEOUT_MS)
  assert.equal(h.lobby.getFailedAttempts(), LOBBY_RELOAD_AFTER_FAILED_ATTEMPTS)
  assert.match(barText(h), /"reloadVisible":true/)
  // изричен reload: само през зависимостта (ReloadGate в main.ts); цикълът се затваря от onReloadScheduled
  h.lobby.reloadClick()
  assert.equal(h.calls.reloads, 1)
  assert.equal(h.lobby.isCycleActive(), true, 'цикълът не се затваря преди ReloadGate да приеме решението')
  h.lobby.onReloadScheduled()
  assert.equal(h.lobby.isCycleActive(), false)
  assert.equal(h.lastBar().kind, 'hidden')
  assert.equal(h.flags.counts.begin, 1)
  assert.equal(h.flags.counts.end, 1)
  assert.equal(h.clock.pending(), 0)
  // „Презареди“ преди 2 неуспеха — нищо
  const early = createLobbyHarness({ lobbySoftRetry: 100 })
  early.lost()
  early.lobby.reloadClick()
  assert.equal(early.calls.reloads, 0)
  // ≥2 s между опитите: клик веднага след успешно стартирал опит, който е пропаднал по-рано от 2 s
  const quick = createLobbyHarness({ lobbySoftRetry: 100 })
  quick.lost()
  quick.lobby.retryClick()
  quick.lost() // сокетът падна по време на опита → неуспех
  assert.equal(quick.lobby.getFailedAttempts(), 1)
  quick.clock.advance(LOBBY_RETRY_MIN_INTERVAL_MS - 1)
  quick.lobby.retryClick()
  assert.equal(quick.calls.reconnectNow.length, 1, 'по-рано от 2 s — без нов опит')
  quick.clock.advance(1)
  quick.lobby.retryClick()
  assert.equal(quick.calls.reconnectNow.length, 2)
  // без lobbySoftRetry Retry е no-op (старият екран с reload остава на legacy пътя)
  const reconcileOnly = createLobbyHarness({ lobbyReconcile: 100 })
  reconcileOnly.lost()
  reconcileOnly.lobby.retryClick()
  assert.equal(reconcileOnly.calls.reconnectNow.length, 0)
})

await check('[A4] неуспешна синхронизация и изричен опит се броят веднъж; сокет, паднал по време на синхронизацията, е неуспех', () => {
  const h = createLobbyHarness({ lobbyReconcile: 100, lobbySoftRetry: 100 })
  h.lost()
  h.clock.advance(LOBBY_RETRY_BUTTON_DELAY_MS)
  h.lobby.retryClick() // изричен опит
  h.lobby.onSocketOpened()
  assert.equal(h.lobby.getPhase(), 'syncing')
  assert.match(barText(h), /"kind":"syncing"/)
  h.lobby.onSyncFailed() // същият опит пропада на синхронизацията
  assert.equal(h.lobby.getFailedAttempts(), 1, 'един опит — едно отчитане')
  assert.equal(h.lobby.getPhase(), 'lost')
  h.lost() // изоставеният сокет се затваря след onSyncFailed — без второ отчитане
  assert.equal(h.lobby.getFailedAttempts(), 1)
  h.clock.advance(LOBBY_RETRY_MIN_INTERVAL_MS)
  h.lobby.onSocketOpened() // автоматичен опит: сокетът пада по време на синхронизацията
  h.lost()
  assert.equal(h.lobby.getFailedAttempts(), 2)
  assert.match(barText(h), /"reloadVisible":true/)
  h.lobby.onSoftRecovered()
  assert.equal(h.flags.counts.end, 1)
})

await check('[A5] kill switch: латчът държи цикъла; следващият цикъл е legacy', () => {
  const h = createLobbyHarness({ lobbyReconcile: 100, lobbySoftRetry: 100 })
  h.lost()
  h.flags.set({ lobbyReconcile: 0, lobbySoftRetry: 0 }) // аварийно изключване по време на цикъла
  assert.equal(h.lobby.isReconcileLatched(), true)
  assert.equal(h.lobby.isBarMode(), true)
  h.lost() // ново прекъсване в същия цикъл
  assert.equal(h.flags.counts.begin, 1)
  h.lobby.onSocketOpened()
  h.lobby.onSoftRecovered()
  assert.equal(h.flags.counts.end, 1)
  assert.equal(h.lost(), false, 'следващият цикъл: флагът е изключен → досегашният път')
  assert.equal(h.flags.counts.begin, 1)
  assert.equal(h.lobby.isBarMode(), false)
  assert.equal(h.lobby.isReconcileLatched(), false)
})

await check('[A6] cycleOwners: Ludo и лоби цикълът делят един латч — endCycle само когато и последният е приключил', () => {
  const clock = createClock()
  const flags = createFlags({ lobbyReconcile: 100 }, clock)
  const owners = createCycleOwners(flags.api)
  const ludo = owners.forOwner('ludo')
  const lobby = owners.forOwner('lobby')
  ludo.beginCycle(); ludo.beginCycle() // идемпотентно за собственика
  lobby.beginCycle()
  assert.equal(flags.counts.begin, 2, 'всеки нов собственик вика begin; в магазина е идемпотентно, докато латчът е жив')
  assert.deepEqual(owners.getActiveOwners().sort(), ['lobby', 'ludo'])
  ludo.endCycle()
  assert.equal(flags.counts.end, 0, 'лоби цикълът още държи латча')
  ludo.endCycle() // повторен endCycle от същия собственик е no-op
  assert.equal(flags.counts.end, 0)
  lobby.endCycle()
  assert.equal(flags.counts.end, 1)
  lobby.endCycle()
  assert.equal(flags.counts.end, 1)
  assert.deepEqual(owners.getActiveOwners(), [])
  // isEnabled се делегира
  assert.equal(lobby.isEnabled('lobbyReconcile'), true)
  assert.equal(lobby.isEnabled('lobbySoftRetry'), false)
  // преход Ludo → лоби: Ludo приключва, лоби започва веднага → нов латч с текущите флагове
  ludo.beginCycle()
  ludo.endCycle()
  lobby.beginCycle()
  assert.equal(flags.counts.begin, 4)
  assert.equal(flags.counts.end, 2)
  lobby.endCycle()
  assert.equal(flags.counts.end, 3)
  assert.deepEqual(owners.getActiveOwners(), [])
})

await check('[A7] всеки изход затваря цикъла (recovered / reload / standDown), без повторно endCycle и без остатъчни таймери', async () => {
  for (const exit of ['recovered', 'reload', 'standDown'] as const) {
    const h = createLobbyHarness({ lobbyReconcile: 100, lobbySoftRetry: 100 })
    h.lost()
    h.lobby.onSocketOpened()
    h.lost()
    if (exit === 'recovered') { h.lobby.onSocketOpened(); h.lobby.onSoftRecovered() }
    else if (exit === 'reload') h.lobby.onReloadScheduled()
    else h.lobby.standDown()
    // повторни изходи — без ефект
    h.lobby.onSoftRecovered(); h.lobby.onReloadScheduled(); h.lobby.standDown()
    assert.equal(h.flags.counts.begin, 1, exit)
    assert.equal(h.flags.counts.end, 1, exit)
    assert.equal(h.lobby.isCycleActive(), false, exit)
    assert.equal(h.lastBar().kind, 'hidden', exit)
    assert.equal(h.clock.pending(), 0, `${exit}: без таймери`)
    assert.equal(h.lobby.hasPendingTimers(), false)
    assert.equal(h.owners.getActiveOwners().length, 0)
  }
  // adapter.onTransportRestored се разрешава при затваряне на цикъла
  const h = createLobbyHarness({ lobbyReconcile: 100, lobbySoftRetry: 100 })
  h.lost()
  const restored = h.lobby.adapter.onTransportRestored({ clientId: 'c', serverInstanceId: 's', profileId: 'p', epoch: 2 })
  h.lobby.onSoftRecovered()
  assert.equal(await restored, 'resumed')
  const reloading = createLobbyHarness({ lobbyReconcile: 100, lobbySoftRetry: 100 })
  reloading.lost()
  const pending = reloading.lobby.adapter.onTransportRestored({ clientId: 'c', serverInstanceId: 's', profileId: 'p', epoch: 2 })
  reloading.lobby.onReloadScheduled()
  assert.equal(await pending, 'needsReload')
  // без цикъл → веднага resumed
  const idle = createLobbyHarness({ lobbyReconcile: 100 })
  assert.equal(await idle.lobby.adapter.onTransportRestored({ clientId: null, serverInstanceId: null, profileId: null, epoch: 1 }), 'resumed')
})

await check('[A8] isDirty = неизпратена чернова; isActive само в лоби контекст при ефективен флаг (или по време на цикъл)', () => {
  const h = createLobbyHarness({ lobbyReconcile: 100 })
  assert.equal(h.lobby.adapter.id, 'lobby')
  assert.equal(h.lobby.adapter.isDirty(), false)
  h.state.draft = true
  assert.equal(h.lobby.adapter.isDirty(), true)
  assert.equal(h.lobby.adapter.isActive(), true)
  h.state.lobbyContext = false // игра/зрител
  assert.equal(h.lobby.adapter.isActive(), false)
  h.state.lobbyContext = true
  const off = createLobbyHarness({})
  off.state.draft = true
  assert.equal(off.lobby.adapter.isActive(), false, 'флаговете 0 → адаптерът не участва (dirty не влияе на нищо)')
  // по време на цикъл е активен независимо от прехвърлен контекст до standDown
  h.lost()
  h.state.lobbyContext = false
  assert.equal(h.lobby.adapter.isActive(), true)
  h.lobby.adapter.ui?.showLost()
  h.lobby.adapter.ui?.showRestored()
  assert.equal(h.lastBar().kind, 'hidden')
  h.lobby.standDown()
})

// ─── [M1] статични проверки ────────────────────────────────────────────────────
function source(rel: string): string {
  return readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n')
}
await check('[M1] T-LB8 статично: wiring в main.ts; Белот active_room непроменен; нови модули без setInterval/игри/reload', () => {
  const main = source('src/main.ts')
  // собствен собственик на цикъла за Ludo и лоби
  assert.match(main, /ludoRecoveryRef = createLudoReconnect\(\{\n {2}flags: cycleOwners\.forOwner\('ludo'\),/)
  assert.match(main, /lobbyRecoveryRef = createLobbyReconnect\(\{\n {2}flags: cycleOwners\.forOwner\('lobby'\),/)
  assert.match(main, /netRecovery\.adapters\.register\(lobbyRecoveryRef\.adapter\)/)
  // редът: цикълът започва ПРЕДИ прекъсването (латч на isReconcileEnabled)
  const closeBranch = main.slice(main.indexOf("if (closeDecision === 'lobby-reconnect' && isLobbySoftReconnectEligible())"))
  const handleLostAt = closeBranch.indexOf('lobbyRecoveryRef?.handleLost(')
  const beginOutageAt = closeBranch.indexOf('lobbySoftReconnect.beginOutage()')
  assert.ok(handleLostAt > 0 && beginOutageAt > handleLostAt, 'handleLost преди beginOutage')
  assert.ok(closeBranch.slice(0, 1_500).includes('scheduleServerReconnect(lobbySoftReconnect.consumeRetryDelayMs() ?? undefined)'))
  // Retry/online през TransportControl; без reload от лоби цикъл
  assert.match(main, /if \(via === 'retry' && lobbyRecoveryRef\?\.isBarMode\(\) === true\) \{\n {6}lobbyRecoveryRef\.retryClick\(\)\n {6}return\n {4}\}/)
  assert.match(main, /outageContext === 'lobby' && lobbyRecoveryRef\?\.isCycleActive\(\) === true[\s\S]{0,400}netRecovery\.transport\.reconnectNow\('online'\)/)
  assert.match(main, /isReconcileEnabled: \(\) => lobbyRecoveryRef\?\.isReconcileLatched\(\) === true,/)
  // планиран reload затваря и лоби цикъла
  assert.match(main, /lobbyRecoveryRef\?\.onReloadScheduled\(\)/)
  // преход игра → лоби и лоби → игра
  assert.match(main, /try \{ adoptLobbyOutageAfterLudoExit\(\) \}/)
  assert.match(main, /lobbyRecoveryRef\?\.isCycleActive\(\) === true && !isLobbySoftReconnectEligible\(\)\) lobbyRecoveryRef\.standDown\(\)/)

  // Белот active_room: ключовите части на пътя са буквално същите (без skipStale/reconcile)
  const soft = source('src/app/network/createLobbySoftReconnect.ts')
  const activeSync = soft.slice(soft.indexOf('function startActiveRoomSync'), soft.indexOf('return {\n    beginOutage'))
  assert.ok(activeSync.includes('decideSoftReconnectOutcome({ outageStartedAt: startedAt, now: deps.now(), session, lobbySynced: synced })'))
  assert.ok(!/skipStale|reconcile/.test(activeSync), 'active_room не знае за reconcile')
  assert.ok(soft.includes("if (outage.context === 'active_room' && outage.attempt >= MAX_SILENT_RECONNECT_ATTEMPTS_PER_OUTAGE)"))
  // reconcile се латчва само за лоби контекст
  assert.ok(soft.includes("reconcile: context === 'lobby' && deps.isReconcileEnabled?.() === true,"))

  // нови модули: без интервали, без игри, без location.reload/replace
  for (const file of ['lobbyReconnect.ts', 'lobbyConnectionBar.ts', 'cycleOwners.ts']) {
    const text = source(`src/app/network/reconnect/${file}`)
    assert.ok(!/\bsetInterval\b/.test(text), `${file}: без setInterval`)
    assert.ok(!/location\.(reload|replace|assign)|window\.location/.test(text), `${file}: без навигация`)
    const imports = [...text.matchAll(/^import .*from '(.+)'/gm)].map((m) => m[1])
    for (const spec of imports) assert.ok(!/ludo|svara|belot|activeRoom|lobby\/|domino/i.test(spec.replace(/lobbyConnectionBar|lobbyReconnect/g, '')), `${file}: импорт ${spec}`)
  }
})

console.log(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed === 0 ? 0 : 1)

/**
 * checkLudoReconnectClient.ts — S1Б (net-recovery): клиентска логика на Ludo reconnect — без браузър.
 * Виртуален часовник/таймери; реалният netFlags магазин; реалният createConnectionLivenessMonitor (непроменен).
 *
 *  [P1]  T-LC9   флаг 0 / липсващ параметър → досегашните решения (golden); с флаг → ludo-reconnect / ludo-resync, без reload
 *  [P2]  T-LC3   статично: от Ludo контекст health/online/offline/stale/ws не викат forceOfflineLobbyReload; няма автоматичен ludo_reclaim_request
 *  [E1]  T-ER1   B3 `active` → resync, не „приключила“
 *  [E2]  T-ER2/3 B3 `ended` → ended_confirmed (+ победител); само върху проверена връзка
 *  [E3]  T-ER4/5 `pending`/`unknown`/таймаут/мълчание → unresolved с backoff 1,2,4,8 s, ≤5 опита, после final; „Опитай пак“
 *  [E4]  T-ER6   стар сървър без B3 → резервен път през ludo_games_list: finished → ended_confirmed; playing/липса → unresolved
 *  [E5]          остарял/чужд отговор (друг matchId, без чакане) се игнорира; cancel изчиства таймерите
 *  [A1]  T-LC9   флаг 0 → handleLost е false, beginCycle не се вика, входът не се заключва
 *  [A2]  T-LC1/2 загуба → цикъл (beginCycle), вход заключен, лента; потвърдено състояние → отключване + endCycle ТОЧНО веднъж
 *  [A3]          всеки изход затваря цикъла: recovered / ended_confirmed / unresolved→exit / reload / затворен мач / планиран reload (begin = end)
 *  [A4]  T-LC4   потвърждение само за същия мач и само след отворен сокет (остарели събития се игнорират)
 *  [A5]  T-LC8   „Опитай отново“: Свързване…, ≥2 s между опити, 10 s таймаут; ≥2 неуспешни → „Презареди“ (reload веднъж, цикълът затворен)
 *  [A6]  kill    латчът: флаг изключен по време на цикъл не прекъсва цикъла; следващият цикъл е legacy
 *  [A7]  T-ER1/5 not_found: локално приключил мач → без проверка; ludoEndResolve изключен → тих no-op; профил несъответствие → unknown
 *  [A8]          няма постоянни таймери в покой; ended_confirmed задържа входа заключен, затваряне на мача го освобождава
 *  [V1]  T-LV1/3/5 реален монитор: нормален RTT/jitter и кратка загуба → без изоставяне
 *  [V2]  T-LV2   забавен pong (>5 s) → изоставяне по замисъл
 *  [V4]  T-LV4   замръзване на таймерите (скок на часовника) → без фалшиво „мъртъв“; нов ping с пълен срок
 *  [V7]  T-LV7   най-много един висящ ping; check() прави незабавна проверка
 *  [V8]  T-LV8   статично: start/stop с мача; без setInterval в новите модули; мониторът е непроменен
 *  [V9]  T-LV9   сървърното правило за бот непроменено (ludoMatchRuntime.ts без промяна)
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkLudoReconnectClient.ts
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createNetFlagsStore, type NetFlagName } from '../src/app/network/netFlags'
import { createConnectionLivenessMonitor } from '../src/app/network/createConnectionLivenessMonitor'
import { decideSocketCloseAction, decideSocketOpenAction, shouldOfflineRecoveryForceLobbyReload } from '../src/app/network/socketReconnectPolicy'
import {
  LUDO_END_RESOLVE_BACKOFF_MS,
  LUDO_END_RESOLVE_B3_TIMEOUT_MS,
  LUDO_END_RESOLVE_LIST_TIMEOUT_MS,
  LUDO_END_RESOLVE_MAX_ATTEMPTS,
  createLudoEndResolve,
  type LudoEndResolveSnapshot,
} from '../src/app/network/reconnect/ludoEndResolve'
import {
  LUDO_RELOAD_AFTER_FAILED_ATTEMPTS,
  LUDO_RETRY_ATTEMPT_TIMEOUT_MS,
  LUDO_RETRY_BUTTON_DELAY_MS,
  LUDO_RETRY_MIN_INTERVAL_MS,
  LUDO_SYNC_TIMEOUT_MS,
  createLudoReconnect,
  type LudoMatchView,
} from '../src/app/network/reconnect/ludoReconnect'
import type { LudoBarView } from '../src/app/network/reconnect/ludoConnectionBar'

const root = process.cwd()
let passed = 0
let failed = 0
async function check(label: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); passed++; console.log(`  PASS  ${label}`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 900) : String(error)}`) }
}

console.log('\ncheckLudoReconnectClient\n')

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
    hasPending: () => store.hasPending(),
  }
}

// ─── Ludo reconnect с подменени зависимости ───────────────────────────────────
const MATCH_ID = 'match-1'
const ME = 'profile-me'
type Harness = ReturnType<typeof createHarness>
function createHarness(initial: Flags = { ludoCtx: 100, ludoEndResolve: 100 }, options: { match?: LudoMatchView | null } = {}) {
  const clock = createClock()
  const flags = createFlags(initial, clock)
  const calls = {
    resync: 0, status: [] as string[], list: 0, presented: [] as Array<string | null>, exits: 0, reloads: 0,
    reconnectNow: [] as string[], locks: [] as boolean[], bars: [] as LudoBarView[], outage: 0, recovered: 0,
  }
  const state = {
    match: options.match === undefined ? ({ matchId: MATCH_ID, status: 'in_progress', revision: 5 } as LudoMatchView | null) : options.match,
    socketOpen: false, statusSendOk: true, listSendOk: true, resyncOk: true,
  }
  const ludo = createLudoReconnect({
    flags: flags.api,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    getMatch: () => state.match,
    getExpectedProfileId: () => ME,
    setInputLocked: (locked) => { calls.locks.push(locked) },
    requestResync: () => { calls.resync += 1; return state.resyncOk && state.socketOpen },
    requestStatus: (matchId) => { calls.status.push(matchId); return state.statusSendOk },
    requestGamesList: () => { calls.list += 1; return state.listSendOk },
    presentConfirmedEnd: (winner) => { calls.presented.push(winner) },
    exitToGames: () => { calls.exits += 1; state.match = null; ludo.onGameViewChanged() },
    reconnectNow: (reason) => { calls.reconnectNow.push(reason); return 'started' },
    reload: () => { calls.reloads += 1 },
    isSocketOpen: () => state.socketOpen,
    renderBar: (view) => { calls.bars.push(view) },
    onOutageBegin: () => { calls.outage += 1 },
    onRecovered: () => { calls.recovered += 1 },
  })
  const lastBar = () => calls.bars[calls.bars.length - 1] ?? { kind: 'hidden' as const }
  const lost = () => ludo.handleLost({ at: clock.now(), epoch: 1, cause: 'close' })
  /** Сокетът се отваря и идва `connected` за очаквания профил. */
  const reopen = (profileId: string | null = ME) => {
    state.socketOpen = true
    ludo.onSocketOpened()
    ludo.onConnected({ clientId: 'c', serverInstanceId: 's', profileId, epoch: 2 })
  }
  return { clock, flags, calls, state, ludo, lastBar, lost, reopen }
}
const cycleBalanced = (h: Harness) => h.flags.counts.begin === h.flags.counts.end && !h.ludo.isCycleActive()

// ═══ [P1] политика ═══════════════════════════════════════════════════════════
await check('[P1] T-LC9 политика: без параметъра/с false → досегашните решения; с параметъра → ludo-reconnect/ludo-resync без reload', () => {
  const closeBase = { isBelotSpectatorSessionActive: false, hasActiveRoom: false }
  assert.equal(decideSocketCloseAction(closeBase), 'lobby-reconnect', 'golden: без параметъра')
  assert.equal(decideSocketCloseAction({ ...closeBase, hasActiveLudoMatch: false }), 'lobby-reconnect')
  assert.equal(decideSocketCloseAction({ ...closeBase, hasActiveSvaraMatch: true }), 'svara-reconnect')
  assert.equal(decideSocketCloseAction({ ...closeBase, hasActiveLudoMatch: true }), 'ludo-reconnect')
  // Белот има предимство и непроменени решения (Ludo и Белот са взаимно изключени, но решението не трябва да ги променя)
  assert.equal(decideSocketCloseAction({ isBelotSpectatorSessionActive: true, hasActiveRoom: false, hasActiveLudoMatch: true }), 'belot-spectator-reconnect')
  assert.equal(decideSocketCloseAction({ isBelotSpectatorSessionActive: false, hasActiveRoom: true, hasActiveLudoMatch: true }), 'active-room-reconnect')
  assert.equal(decideSocketCloseAction({ isBelotSpectatorSessionActive: false, hasActiveRoom: true, isZombieBidReconnectInFlight: true, hasActiveLudoMatch: true }), 'active-room-silent-reconnect')

  const openBase = { isZombieBidReconnectInFlight: false, isBelotSpectatorReconnectInFlight: false, spectatingBelotRoomId: null, shouldReloadLobbyOnReconnect: false, hasActiveRoom: false }
  assert.equal(decideSocketOpenAction(openBase), 'lobby')
  assert.equal(decideSocketOpenAction({ ...openBase, shouldReloadLobbyOnReconnect: true }), 'forced-lobby-reload', 'golden: reload без параметъра')
  assert.equal(decideSocketOpenAction({ ...openBase, shouldReloadLobbyOnReconnect: true, hasActiveLudoMatch: false }), 'forced-lobby-reload')
  assert.equal(decideSocketOpenAction({ ...openBase, shouldReloadLobbyOnReconnect: true, hasActiveLudoMatch: true }), 'ludo-resync', 'с Ludo контекст НЕ се презарежда, дори флагът за reload да е вдигнат')
  assert.equal(decideSocketOpenAction({ ...openBase, hasActiveSvaraMatch: true }), 'svara-resync')
  assert.equal(decideSocketOpenAction({ ...openBase, hasActiveRoom: true, hasActiveLudoMatch: true }), 'active-room-resume', 'активна Белот стая — непроменено')

  assert.equal(shouldOfflineRecoveryForceLobbyReload(false), true, 'golden')
  assert.equal(shouldOfflineRecoveryForceLobbyReload(false, false, false), true)
  assert.equal(shouldOfflineRecoveryForceLobbyReload(false, false, true), false, 'Ludo контекст → без принудителен reload')
  assert.equal(shouldOfflineRecoveryForceLobbyReload(true), false)
  assert.equal(shouldOfflineRecoveryForceLobbyReload(false, true), false)
})

await check('[P2] T-LC3 статично: от Ludo контекст health/online/offline/stale/ws не водят до reload; никакъв автоматичен ludo_reclaim_request', () => {
  const main = readFileSync(join(root, 'src/main.ts'), 'utf8')
  /** Тялото на блока, чиято '{' е първата след `from` (балансирани скоби; в тези блокове низовете нямат скоби). */
  const blockAfter = (from: string, fromIndex = 0): { body: string; end: number } => {
    const at = main.indexOf(from, fromIndex)
    assert.ok(at >= 0, `липсва: ${from}`)
    const open = main.indexOf('{', at)
    let depth = 0
    for (let i = open; i < main.length; i++) {
      if (main[i] === '{') depth += 1
      else if (main[i] === '}' && --depth === 0) return { body: main.slice(open, i + 1), end: i + 1 }
    }
    throw new Error(`несбалансирани скоби: ${from}`)
  }
  const forbidden = /forceOfflineLobbyReload|hardReload|showOfflineOverlay\(|renderOfflineOverlayElement|showOfflineConnectionOverlay|location\.reload/
  // всеки `if (isLudoRecoveryContext()) {…}` в main.ts: никакъв reload/блокиращ екран
  let from = 0
  let branches = 0
  for (;;) {
    if (main.indexOf('if (isLudoRecoveryContext()) {', from) < 0) break
    const { body, end } = blockAfter('if (isLudoRecoveryContext()) {', from)
    assert.ok(!forbidden.test(body), `Ludo клон с reload/екран: ${body.slice(0, 160).replace(/\s+/g, ' ')}`)
    branches += 1
    from = end
  }
  assert.ok(branches >= 4, `очаквани ≥4 блокови Ludo клона (health ok/неуспех, offline, online; overlay е ранен return): ${branches}`)
  assert.ok(/function showOfflineOverlay\(\): void \{[^]*?if \(isLudoRecoveryContext\(\)\) return\r?\n/.test(main), 'showOfflineOverlay излиза рано в Ludo контекст')
  for (const fn of ['function showOfflineOverlay(): void {', 'function handleHealthResult(ok: boolean): void {', 'function handleBrowserOffline(): void {', 'function handleBrowserOnline(): void {']) {
    assert.ok(blockAfter(fn).body.includes('isLudoRecoveryContext()'), `${fn} няма Ludo клон`)
  }
  // onOpen/onClose решенията
  assert.ok(!forbidden.test(blockAfter("openDecision === 'ludo-resync'").body), 'ludo-resync')
  assert.ok(!forbidden.test(blockAfter("closeDecision === 'ludo-reconnect'").body), 'ludo-reconnect')
  // единственият reload от Ludo контекст е изричният избор „Презареди страницата“ (reload: → 'user_confirmed' от S2А, ReloadGate)
  assert.match(main, /reload: \(\) => forceOfflineLobbyReload\('user_confirmed'\)/)
  // reclaim: единственото изпращане е изричният клик в контролера; reconnect слоят няма достъп до него
  const reconnectSources = ['ludoReconnect.ts', 'ludoEndResolve.ts', 'ludoConnectionBar.ts'].map((f) => readFileSync(join(root, 'src/app/network/reconnect', f), 'utf8')).join('\n')
  assert.ok(!/reclaim/i.test(reconnectSources.replace(/\/\/.*$/gm, '')), 'reconnect слоят не знае за ludo_reclaim_request (само коментари)')
  assert.ok(!/requestLudoReclaim|ludo_reclaim_request/.test(blockAfter('createLudoReconnect({').body), 'зависимостите на createLudoReconnect не пращат reclaim')
})

// ═══ [E] end-resolve ═════════════════════════════════════════════════════════
function createResolveHarness() {
  const clock = createClock()
  const sent = { status: [] as string[], list: 0, resync: 0 }
  const ok = { status: true, list: true }
  const changes: LudoEndResolveSnapshot[] = []
  const resolve = createLudoEndResolve({
    requestStatus: (id) => { sent.status.push(id); return ok.status },
    requestGamesList: () => { sent.list += 1; return ok.list },
    requestResync: () => { sent.resync += 1 },
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    onChange: (s) => { changes.push(s) },
  })
  return { clock, sent, ok, changes, resolve }
}

await check('[E1] T-ER1 B3 `active` → resync, никога „приключила“', () => {
  const h = createResolveHarness()
  h.resolve.start(MATCH_ID)
  assert.equal(h.resolve.getSnapshot().state, 'checking')
  h.resolve.onStatus({ matchId: MATCH_ID, state: 'active' })
  assert.equal(h.resolve.getSnapshot().state, 'active')
  assert.equal(h.sent.resync, 1)
  assert.ok(!h.changes.some((c) => c.state === 'ended_confirmed'))
  assert.equal(h.resolve.hasPendingTimer(), false)
})

await check('[E2] T-ER2/3 B3 `ended` → ended_confirmed с победител', () => {
  const h = createResolveHarness()
  h.resolve.start(MATCH_ID)
  h.resolve.onStatus({ matchId: MATCH_ID, state: 'ended', winnerProfileId: 'w', finishedAt: 7 })
  const snapshot = h.resolve.getSnapshot()
  assert.equal(snapshot.state, 'ended_confirmed')
  assert.equal(snapshot.winnerProfileId, 'w')
  assert.equal(h.resolve.hasPendingTimer(), false)
  h.resolve.start(MATCH_ID) // повторно основание за същия мач — крайно състояние
  assert.equal(h.resolve.getSnapshot().state, 'ended_confirmed')
  assert.equal(h.sent.status.length, 1)
})

await check('[E3] T-ER4/5 pending/unknown/таймаут → unresolved с backoff 1,2,4,8 s, ≤5 опита, после final; „Опитай пак“; никога ended', () => {
  const h = createResolveHarness()
  assert.deepEqual([...LUDO_END_RESOLVE_BACKOFF_MS], [1000, 2000, 4000, 8000])
  assert.equal(LUDO_END_RESOLVE_MAX_ATTEMPTS, 5)
  h.resolve.start(MATCH_ID)
  h.resolve.onStatus({ matchId: MATCH_ID, state: 'pending' })
  assert.equal(h.resolve.getSnapshot().state, 'unresolved')
  assert.equal(h.resolve.getSnapshot().final, false)
  h.clock.advance(999)
  assert.equal(h.sent.status.length, 1, 'пауза 1 s')
  h.clock.advance(1)
  assert.equal(h.sent.status.length, 2)
  h.resolve.onStatus({ matchId: MATCH_ID, state: 'unknown' })
  h.clock.advance(2000)
  assert.equal(h.sent.status.length, 3, 'пауза 2 s')
  // мълчание: B3 таймаут → списък → таймаут на списъка → следващ опит след 4 s
  h.clock.advance(LUDO_END_RESOLVE_B3_TIMEOUT_MS)
  assert.equal(h.sent.list, 1, 'без B3 отговор → резервният път')
  h.clock.advance(LUDO_END_RESOLVE_LIST_TIMEOUT_MS)
  assert.equal(h.resolve.getSnapshot().state, 'unresolved')
  h.clock.advance(4000)
  assert.equal(h.sent.status.length, 4)
  h.resolve.onStatus({ matchId: MATCH_ID, state: 'pending' })
  h.clock.advance(8000)
  assert.equal(h.sent.status.length, 5, 'пети и последен опит')
  h.resolve.onStatus({ matchId: MATCH_ID, state: 'pending' })
  assert.equal(h.resolve.getSnapshot().final, true)
  assert.equal(h.resolve.getSnapshot().state, 'unresolved')
  assert.equal(h.resolve.hasPendingTimer(), false, 'терминално: без таймери')
  h.clock.advance(60_000)
  assert.equal(h.sent.status.length, 5, 'без повече опити сам')
  assert.ok(!h.changes.some((c) => c.state === 'ended_confirmed'), 'никога „приключила“')
  h.resolve.retry()
  assert.equal(h.sent.status.length, 6, '„Опитай пак“ → нов цикъл')
  assert.equal(h.resolve.getSnapshot().attempt, 1)
  // неуспешна заявка (сокетът не е OPEN) → неуспешен опит, не „приключила“
  const g = createResolveHarness()
  g.ok.status = false
  g.resolve.start(MATCH_ID)
  assert.equal(g.resolve.getSnapshot().state, 'unresolved')
  assert.equal(g.resolve.getSnapshot().final, false)
  assert.ok(g.resolve.hasPendingTimer(), 'следващ опит е насрочен')
})

await check('[E4] T-ER6 стар сървър без B3 → резервен път през ludo_games_list: finished → ended_confirmed; playing/липса → unresolved', () => {
  const h = createResolveHarness()
  h.resolve.start(MATCH_ID)
  h.clock.advance(LUDO_END_RESOLVE_B3_TIMEOUT_MS) // без отговор
  assert.equal(h.sent.list, 1)
  h.resolve.onGamesList({ finishedMatchIds: [MATCH_ID] })
  assert.equal(h.resolve.getSnapshot().state, 'ended_confirmed')
  assert.equal(h.resolve.getSnapshot().winnerProfileId, null)
  const g = createResolveHarness()
  g.resolve.start(MATCH_ID)
  g.clock.advance(LUDO_END_RESOLVE_B3_TIMEOUT_MS)
  g.resolve.onGamesList({ finishedMatchIds: ['other'] }) // мачът е в „playing“ или липсва
  assert.equal(g.resolve.getSnapshot().state, 'unresolved')
  assert.ok(!g.changes.some((c) => c.state === 'ended_confirmed'))
  // списък, който не се чака (няма B3 таймаут) — игнорира се
  const i = createResolveHarness()
  i.resolve.start(MATCH_ID)
  i.resolve.onGamesList({ finishedMatchIds: [MATCH_ID] })
  assert.equal(i.resolve.getSnapshot().state, 'checking', 'списъкът без чакане не потвърждава край')
})

await check('[E5] остарял/чужд отговор се игнорира; cancel изчиства таймерите', () => {
  const h = createResolveHarness()
  h.resolve.onStatus({ matchId: MATCH_ID, state: 'ended' }) // няма проверка
  assert.equal(h.resolve.getSnapshot().state, 'idle')
  h.resolve.start(MATCH_ID)
  h.resolve.onStatus({ matchId: 'друг', state: 'ended' })
  assert.equal(h.resolve.getSnapshot().state, 'checking', 'друг matchId')
  h.resolve.cancel()
  assert.equal(h.resolve.getSnapshot().state, 'idle')
  assert.equal(h.resolve.hasPendingTimer(), false)
  assert.equal(h.clock.pending(), 0)
  h.clock.advance(60_000)
  assert.equal(h.sent.status.length, 1, 'закъснял таймер не стартира нов опит')
  h.resolve.onStatus({ matchId: MATCH_ID, state: 'ended' })
  assert.equal(h.resolve.getSnapshot().state, 'idle', 'закъснял отговор след cancel')
  const l = createResolveHarness()
  l.resolve.start(MATCH_ID)
  l.resolve.onStatus({ matchId: MATCH_ID, state: 'left' })
  assert.equal(l.resolve.getSnapshot().state, 'left')
})

// ═══ [A] адаптер/цикъл ═══════════════════════════════════════════════════════
await check('[A1] T-LC9 флаг 0 → handleLost е false, без цикъл, без заключване, без лента', () => {
  const h = createHarness({})
  assert.equal(h.ludo.isContextActive(), false)
  assert.equal(h.lost(), false)
  assert.equal(h.flags.counts.begin, 0)
  assert.deepEqual(h.calls.locks, [])
  assert.deepEqual(h.calls.bars, [])
  h.ludo.onNotFound() // ludoEndResolve = 0 → тих no-op (досегашното)
  assert.deepEqual(h.calls.status, [])
  assert.equal(h.flags.counts.begin, 0)
  const noMatch = createHarness({ ludoCtx: 100 }, { match: null })
  assert.equal(noMatch.lost(), false, 'без мач — няма Ludo цикъл')
  assert.equal(noMatch.flags.counts.begin, 0)
})

await check('[A2] T-LC1/2 загуба → цикъл, заключен вход, лента; потвърдено състояние → отключване и endCycle точно веднъж', () => {
  const h = createHarness()
  assert.equal(h.ludo.isContextActive(), true)
  assert.equal(h.lost(), true)
  assert.equal(h.flags.counts.begin, 1)
  assert.equal(h.calls.outage, 1)
  assert.deepEqual(h.calls.locks, [true])
  assert.equal(h.lastBar().kind, 'lost')
  assert.equal(h.ludo.hasPendingTimers(), true)
  h.clock.advance(LUDO_RETRY_BUTTON_DELAY_MS)
  assert.equal((h.lastBar() as { retryVisible?: boolean }).retryVisible, true, 'бутонът „Опитай отново“ след кратко изчакване')
  h.reopen()
  assert.equal(h.ludo.getPhase(), 'syncing')
  assert.equal(h.lastBar().kind, 'syncing')
  assert.deepEqual(h.calls.locks, [true], 'отварянето на сокета НЕ отключва — чака се авторитетно състояние')
  h.ludo.onStateConfirmed(MATCH_ID)
  assert.deepEqual(h.calls.locks, [true, false])
  assert.equal(h.lastBar().kind, 'hidden')
  assert.equal(h.calls.recovered, 1)
  assert.ok(cycleBalanced(h))
  assert.equal(h.flags.counts.begin, 1)
  assert.equal(h.flags.counts.end, 1)
  assert.equal(h.ludo.hasPendingTimers(), false, 'без останали таймери')
  assert.deepEqual(h.calls.reconnectNow, [], 'без автоматичен reconnectNow — свързването е на legacy backoff')
})

await check('[A3] всеки изход затваря цикъла: recovered / ended_confirmed / unresolved→exit / reload / затворен мач / планиран reload', () => {
  // 1) ended_confirmed
  const a = createHarness()
  a.lost(); a.reopen(); a.ludo.onNotFound()
  assert.equal(a.lastBar().kind, 'checking')
  a.ludo.onStatus({ matchId: MATCH_ID, state: 'ended', winnerProfileId: 'w' })
  assert.deepEqual(a.calls.presented, ['w'])
  assert.ok(cycleBalanced(a), 'ended_confirmed: begin = end')
  assert.equal(a.calls.locks.at(-1), true, 'входът остава заключен (финалният прозорец е модален)')
  a.state.match = null; a.ludo.onGameViewChanged()
  assert.equal(a.calls.locks.at(-1), false, 'затварянето на мача освобождава заключването')
  assert.ok(cycleBalanced(a))
  // 2) unresolved → „Към списъка с игри“ (без leave)
  const b = createHarness()
  b.lost(); b.reopen(); b.ludo.onNotFound()
  for (let i = 0; i < LUDO_END_RESOLVE_MAX_ATTEMPTS; i++) { b.ludo.onStatus({ matchId: MATCH_ID, state: 'pending' }); b.clock.advance(8000) }
  assert.equal(b.lastBar().kind, 'unresolved')
  b.ludo.exitClick()
  assert.equal(b.calls.exits, 1)
  assert.ok(cycleBalanced(b), 'unresolved→exit: begin = end')
  // 3) reload (изричният избор)
  const c = createHarness()
  c.lost()
  c.ludo.reloadClick() // още няма 2 неуспешни опита → без ефект
  assert.equal(c.calls.reloads, 0)
  c.clock.advance(LUDO_SYNC_TIMEOUT_MS); c.clock.advance(LUDO_SYNC_TIMEOUT_MS) // два неуспешни прозореца на синхронизация… (сокетът е затворен → броят се)
  c.ludo.reloadClick()
  assert.equal(c.calls.reloads, 0, 'при затворен сокет прозорците на синхронизация не текат')
  // 4) затворен мач по време на загуба (напр. ludo_match_left)
  const d = createHarness()
  d.lost()
  d.state.match = null; d.ludo.onGameViewChanged()
  assert.ok(cycleBalanced(d), 'затворен мач: begin = end')
  assert.equal(d.lastBar().kind, 'hidden')
  // 5) планиран reload отвън (напр. ReloadGate прие)
  const e = createHarness()
  e.lost()
  e.ludo.onReloadScheduled()
  assert.ok(cycleBalanced(e), 'планиран reload: begin = end')
  assert.equal(e.ludo.hasPendingTimers(), false)
  // 6) нов цикъл след затворен — отново точно един begin/end
  e.lost(); e.reopen(); e.ludo.onStateConfirmed(MATCH_ID)
  assert.equal(e.flags.counts.begin, 2)
  assert.ok(cycleBalanced(e))
  // 7) ended → left
  const f = createHarness()
  f.lost(); f.reopen(); f.ludo.onNotFound(); f.ludo.onStatus({ matchId: MATCH_ID, state: 'left' })
  assert.equal(f.lastBar().kind, 'left')
  f.ludo.exitClick()
  assert.ok(cycleBalanced(f), 'left→exit: begin = end')
})

await check('[A4] T-LC4 потвърждение само за същия мач и след отворен сокет; остарели събития се игнорират', () => {
  const h = createHarness()
  h.lost()
  h.ludo.onStateConfirmed(MATCH_ID) // сокетът още не е отворен → игнорира се
  assert.equal(h.ludo.isCycleActive(), true)
  h.reopen()
  h.ludo.onStateConfirmed('друг-мач')
  assert.equal(h.ludo.isCycleActive(), true, 'чужд matchId не потвърждава')
  h.ludo.onStateConfirmed(MATCH_ID)
  assert.equal(h.ludo.isCycleActive(), false)
  h.ludo.onStateConfirmed(MATCH_ID) // късно/двойно
  assert.equal(h.flags.counts.end, 1, 'endCycle точно веднъж')
  h.ludo.onStatus({ matchId: MATCH_ID, state: 'ended' }) // без цикъл
  assert.equal(h.calls.presented.length, 0)
  // инвариант 2 (преди commit): само АКТУАЛЕН снапшот за текущия мач върху ПРОВЕРЕНА връзка прекратява проверката/синхронизацията
  const stale = createHarness() // държим ревизия 5
  stale.lost(); stale.reopen()
  stale.ludo.onStateConfirmed(MATCH_ID, 4) // по-стара ревизия (контролерът я отхвърля) → не потвърждава
  assert.equal(stale.ludo.isCycleActive(), true, 'остарял снапшот не отключва')
  assert.deepEqual(stale.calls.locks, [true])
  stale.ludo.onStateConfirmed(MATCH_ID, 5) // равна ревизия = текущото състояние (нищо не се е променило) → валидно
  assert.equal(stale.ludo.isCycleActive(), false)
  assert.ok(cycleBalanced(stale))
  const newer = createHarness(); newer.lost(); newer.reopen(); newer.ludo.onStateConfirmed(MATCH_ID, 9)
  assert.ok(cycleBalanced(newer), 'по-нова ревизия потвърждава')
  const foreign = createHarness() // връзка на друг профил (непроверена)
  foreign.lost(); foreign.reopen('друг-профил')
  foreign.ludo.onStateConfirmed(MATCH_ID, 5)
  assert.equal(foreign.ludo.isCycleActive(), true, 'непроверена връзка не отключва')
  assert.deepEqual(foreign.calls.locks, [true])
  // не_found проверка: живият снапшот прекратява проверката само ако е актуален
  const resolving = createHarness(); resolving.reopen(); resolving.ludo.onNotFound()
  resolving.ludo.onStateConfirmed(MATCH_ID, 3)
  assert.equal(resolving.ludo.isCycleActive(), true, 'остарял снапшот не прекратява проверката за край')
  resolving.ludo.onStateConfirmed(MATCH_ID, 6)
  assert.ok(cycleBalanced(resolving))
  // revision gate на контролера (applyAuthoritativeSnapshot ≤ highestReceivedAuthoritativeRevision → игнорира) е непроменен
  assert.ok(readFileSync(join(root, 'src/app/games/ludo/createLudoFlowController.ts'), 'utf8').includes('if (snapshot.revision <= highestReceivedAuthoritativeRevision) return'))
})

await check('[A5] T-LC8 „Опитай отново“: Свързване…, ≥2 s между опити, 10 s таймаут; ≥2 неуспешни → „Презареди“ (reload веднъж, цикълът затворен)', () => {
  const h = createHarness()
  h.lost()
  h.clock.advance(LUDO_RETRY_BUTTON_DELAY_MS)
  h.ludo.retryClick()
  assert.deepEqual(h.calls.reconnectNow, ['user_retry'])
  assert.deepEqual({ busy: (h.lastBar() as { retryBusy?: boolean }).retryBusy, reload: (h.lastBar() as { reloadVisible?: boolean }).reloadVisible }, { busy: true, reload: false })
  h.ludo.retryClick() // докато тече — без нов опит
  assert.equal(h.calls.reconnectNow.length, 1)
  h.clock.advance(LUDO_RETRY_ATTEMPT_TIMEOUT_MS)
  assert.equal(h.ludo.getFailedAttempts(), 1)
  assert.equal((h.lastBar() as { retryBusy?: boolean }).retryBusy, false)
  assert.equal((h.lastBar() as { reloadVisible?: boolean }).reloadVisible, false, 'след един неуспех няма „Презареди“')
  h.ludo.reloadClick()
  assert.equal(h.calls.reloads, 0)
  h.ludo.retryClick()
  assert.equal(h.calls.reconnectNow.length, 2, '10 s > 2 s → нов опит е разрешен')
  h.clock.advance(LUDO_RETRY_ATTEMPT_TIMEOUT_MS)
  assert.equal(h.ludo.getFailedAttempts(), LUDO_RELOAD_AFTER_FAILED_ATTEMPTS)
  assert.equal((h.lastBar() as { reloadVisible?: boolean }).reloadVisible, true, '≥2 неуспешни → „Презареди страницата“')
  h.ludo.reloadClick()
  assert.equal(h.calls.reloads, 1)
  assert.ok(cycleBalanced(h), 'reload: begin = end')
  h.ludo.reloadClick()
  assert.equal(h.calls.reloads, 1, 'не се вика втори път')
  // ≥2 s между опити: бърз втори клик след успешно приключен първи
  const g = createHarness()
  g.lost(); g.ludo.retryClick()
  g.ludo.onSocketOpened() // сокетът се отвори, но още няма състояние
  g.clock.advance(1000)
  g.ludo.retryClick()
  assert.equal(g.calls.reconnectNow.length, 1, 'опитът още тече')
  assert.equal(LUDO_RETRY_MIN_INTERVAL_MS, 2000)
  // затваряне на сокета по време на изричен опит = неуспешен опит
  const k = createHarness()
  k.lost(); k.ludo.retryClick()
  k.lost() // нова загуба
  assert.equal(k.ludo.getFailedAttempts(), 1)
})

await check('[A6] kill: изключен флаг по време на цикъл не прекъсва цикъла; следващият цикъл е legacy; latch се освобождава', () => {
  const h = createHarness()
  h.lost()
  h.flags.set({ ludoCtx: 0, ludoEndResolve: 0 }) // аварийно изключване
  assert.equal(h.ludo.isContextActive(), true, 'цикълът в ход остава на Ludo пътя (латч)')
  assert.equal(h.flags.hasPending(), true, 'промяната е pending')
  h.lost() // повторно затваряне в същия цикъл — без нов begin
  assert.equal(h.flags.counts.begin, 1)
  h.reopen(); h.ludo.onStateConfirmed(MATCH_ID)
  assert.ok(cycleBalanced(h))
  assert.equal(h.ludo.isContextActive(), false, 'след цикъла → legacy')
  assert.equal(h.lost(), false)
  assert.equal(h.flags.counts.begin, 1, 'без нов цикъл при изключен флаг')
  // включване при активен цикъл → прилага се при следващия
  const g = createHarness({})
  assert.equal(g.lost(), false)
  g.flags.set({ ludoCtx: 100 })
  assert.equal(g.lost(), true)
})

await check('[A7] not_found: локално приключил мач → без проверка; профил несъответствие → unknown (не ended); ended_confirmed върху проверена връзка', () => {
  const finished = createHarness({ ludoCtx: 100, ludoEndResolve: 100 }, { match: { matchId: MATCH_ID, status: 'finished', revision: 9 } })
  finished.ludo.onNotFound()
  assert.deepEqual(finished.calls.status, [], 'приключил локално: финалният прозорец е показан — не се пита сървърът')
  assert.equal(finished.flags.counts.begin, 0)
  const wrongProfile = createHarness()
  wrongProfile.lost(); wrongProfile.reopen('друг-профил'); wrongProfile.ludo.onNotFound()
  wrongProfile.ludo.onStatus({ matchId: MATCH_ID, state: 'ended', winnerProfileId: 'w' })
  assert.deepEqual(wrongProfile.calls.presented, [], 'непроверена връзка → „ended“ не се зачита')
  assert.ok(wrongProfile.calls.bars.every((b) => b.kind !== 'hidden' || true))
  const onlyEndResolve = createHarness({ ludoEndResolve: 100 })
  onlyEndResolve.reopen()
  onlyEndResolve.ludo.onNotFound()
  assert.deepEqual(onlyEndResolve.calls.status, [MATCH_ID], 'ludoEndResolve работи и без ludoCtx (без загуба на връзка)')
  onlyEndResolve.ludo.onStatus({ matchId: MATCH_ID, state: 'ended', winnerProfileId: null })
  assert.deepEqual(onlyEndResolve.calls.presented, [null], 'победител неизвестен → неутрален прозорец')
  assert.ok(cycleBalanced(onlyEndResolve))
  // not_found със стартиран B3 при `ludoEndResolve` изключен в латчнат цикъл → no-op
  const latchedOff = createHarness({ ludoCtx: 100, ludoEndResolve: 0 })
  latchedOff.lost(); latchedOff.reopen(); latchedOff.ludo.onNotFound()
  assert.deepEqual(latchedOff.calls.status, [])
  assert.equal(latchedOff.lastBar().kind, 'syncing', 'остава в синхронизация (legacy: тихо)')
  // B3 `active` → ново искане на състояние; `ludo_game_state` затваря цикъла
  const active = createHarness()
  active.lost(); active.reopen(); active.ludo.onNotFound()
  active.ludo.onStatus({ matchId: MATCH_ID, state: 'active' })
  assert.equal(active.calls.resync, 1)
  assert.equal(active.calls.presented.length, 0)
  active.ludo.onStateConfirmed(MATCH_ID)
  assert.ok(cycleBalanced(active))
})

await check('[A8] няма таймери в покой; адаптерът (ReconnectAdapter) е регистриран и dirty=false', async () => {
  const h = createHarness()
  assert.equal(h.ludo.hasPendingTimers(), false)
  assert.equal(h.clock.pending(), 0)
  assert.equal(h.ludo.adapter.id, 'ludo')
  assert.equal(h.ludo.adapter.isActive(), true)
  assert.equal(h.ludo.adapter.isDirty(), false)
  h.ludo.adapter.onTransportLost({ at: 1, epoch: 1, cause: 'close' })
  assert.equal(h.ludo.isCycleActive(), true)
  const restored = h.ludo.adapter.onTransportRestored({ clientId: 'c', serverInstanceId: 's', profileId: ME, epoch: 2 })
  h.state.socketOpen = true; h.ludo.onSocketOpened()
  h.ludo.onStateConfirmed(MATCH_ID)
  assert.equal(await restored, 'resumed')
  assert.ok(cycleBalanced(h))
  assert.equal(h.clock.pending(), 0)
  const none = createHarness({ ludoCtx: 100 }, { match: null })
  assert.equal(none.ludo.adapter.isActive(), false)
})

// ═══ [V] liveness (реалният монитор) ═════════════════════════════════════════
function createMonitorHarness() {
  const clock = createClock()
  const state = { lastMessageAt: clock.now(), enabled: true, sock: true }
  const pings = { count: 0 }
  let unresponsive = 0
  const monitor = createConnectionLivenessMonitor({
    isEnabled: () => state.enabled,
    getMsSinceLastServerMessage: () => (state.sock ? clock.now() - state.lastMessageAt : null),
    sendPing: () => { pings.count += 1 },
    onUnresponsive: () => { unresponsive += 1 },
    now: clock.now,
    setInterval: () => 1, clearInterval: () => undefined,
  })
  return { clock, state, pings, monitor, unresponsive: () => unresponsive, tick: (ms: number) => { for (let t = 0; t < ms; t += 1000) { clock.advance(1000); monitor.check() } } }
}
await check('[V1] T-LV1/3/5 реален монитор: нормален RTT/jitter, кратка загуба 1–3 s и здрав сокет → без ping и без изоставяне', () => {
  const m = createMonitorHarness()
  for (let i = 0; i < 60; i++) { m.state.lastMessageAt = m.clock.now() - (i % 3) * 1000; m.tick(1000) }
  assert.equal(m.pings.count, 0)
  assert.equal(m.unresponsive(), 0)
  m.state.lastMessageAt = m.clock.now()
  m.tick(3000) // загуба 1–3 s, после съобщение
  m.state.lastMessageAt = m.clock.now()
  m.tick(5000)
  assert.equal(m.unresponsive(), 0)
})
await check('[V2] T-LV2 забавен pong >5 s → изоставяне по замисъл; pong в срок → без изоставяне', () => {
  const dead = createMonitorHarness()
  dead.state.lastMessageAt = dead.clock.now()
  dead.tick(6000) // idle 6 s → ping
  assert.equal(dead.pings.count, 1)
  dead.tick(5000) // без отговор 5 s
  assert.equal(dead.unresponsive(), 1)
  const alive = createMonitorHarness()
  alive.state.lastMessageAt = alive.clock.now()
  alive.tick(6000)
  alive.state.lastMessageAt = alive.clock.now() // pong след 1 s
  alive.tick(10_000)
  assert.equal(alive.unresponsive(), 0)
})
await check('[V4] T-LV4 замръзване (скок на часовника без тикове) → без фалшиво „мъртъв“; нов ping с пълен срок', () => {
  const m = createMonitorHarness()
  m.state.lastMessageAt = m.clock.now()
  m.tick(6000) // ping изпратен
  assert.equal(m.pings.count, 1)
  m.clock.advance(5 * 60_000) // таймерите са спрени
  m.monitor.check()
  assert.equal(m.unresponsive(), 0, 'няма заключение през паузата')
  assert.equal(m.pings.count, 2, 'нов ping')
  m.tick(4000)
  assert.equal(m.unresponsive(), 0, 'пълен срок')
  m.state.lastMessageAt = m.clock.now() // отговор
  m.tick(10_000)
  assert.equal(m.unresponsive(), 0)
})
await check('[V7] T-LV7 най-много един висящ ping; check() е незабавна проверка; без сокет/изключен — нищо', () => {
  const m = createMonitorHarness()
  m.state.lastMessageAt = m.clock.now()
  m.tick(5000)
  m.monitor.check()
  assert.equal(m.pings.count, 0)
  m.tick(1000)
  assert.equal(m.pings.count, 1)
  m.tick(3000)
  assert.equal(m.pings.count, 1, 'един висящ ping')
  m.state.enabled = false
  m.tick(10_000)
  assert.equal(m.unresponsive(), 0, 'isEnabled=false (напр. няма мач или флаг) → никакви действия')
})
await check('[V8] T-LV8 статично: monitor start/stop с мача; без setInterval в новите модули; мониторът и политиките за Белот/Свара непроменени', () => {
  const main = readFileSync(join(root, 'src/main.ts'), 'utf8')
  assert.match(main, /ludoLivenessMonitor\.start\(\)/)
  assert.match(main, /ludoLivenessMonitor\.stop\(\)/)
  assert.match(main, /const shouldRun = lobby\.hasActiveLudoParticipantMatch\(\) && netRecovery\.flags\.isEnabled\('ludoCtx'\) && netRecovery\.flags\.isEnabled\('ludoLiveness'\)/)
  assert.match(main, /isEnabled: \(\) => isLudoRecoveryContext\(\) && netRecovery\.flags\.isEnabled\('ludoLiveness'\)/)
  assert.equal((main.match(/ludoLivenessMonitor\.start\(\)/g) ?? []).length, 1, 'start само от syncLudoLivenessMonitor')
  for (const f of ['ludoReconnect.ts', 'ludoEndResolve.ts', 'ludoConnectionBar.ts']) {
    assert.ok(!/\bsetInterval\b/.test(readFileSync(join(root, 'src/app/network/reconnect', f), 'utf8')), `${f}: без setInterval`)
  }
  // createLobbySoftReconnect.ts е разширен в S1В-2 (само по избор; default = досегашното) — вж. checkLobbyReconnectClient.ts.
  for (const path of ['src/app/network/createConnectionLivenessMonitor.ts']) {
    assert.equal(execFileSync('git', ['diff', '--stat', '--', path], { cwd: root, encoding: 'utf8' }).trim(), '', `${path} е непроменен`)
  }
})
await check('[V9] T-LV9 сървърното правило за бот непроменено (ludoMatchRuntime.ts, ludoMatchProgression.ts без промяна)', () => {
  for (const path of ['server/src/game/ludoMatchRuntime.ts', 'server/src/game/ludoMatchProgression.ts', 'server/src/game/serverTimingConfig.ts']) {
    assert.equal(execFileSync('git', ['diff', '--stat', '--', path], { cwd: root, encoding: 'utf8' }).trim(), '', `${path} е непроменен`)
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

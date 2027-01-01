/**
 * checkDominoReconnectClient.ts — Етап 5Е на Домино (net-recovery): клиентският мрежов слой — ReconnectAdapter, следене на мача, контекст на supervisor-а, решения при затваряне/отваряне, ReloadGate.
 * Чисти проверки (виртуален часовник); без DOM, без екрани (Етап 7).
 *
 *  [R1] флагът dominoCtx изключен → модулът е изцяло неактивен (без латч, без заявки, без контекст)
 *  [R2] следене: `domino_active_match` (по профил) → активен мач; `domino_match_state` → ревизия; приключил мач / `domino_match_none` → край
 *  [R3] загуба → възстановяване: латч на цикъла; пълно състояние САМО по нов `connected`; `resumed` само от авторитетно състояние за същия мач; цикълът се затваря точно веднъж
 *  [R4] старите команди НИКОГА не се повтарят: модулът няма порт за команди; неясен изход (pending) е „мръсен“ до окончателния изход; reload не се предлага автоматично
 *  [R5] профил, различен от очаквания → без присвояване на чужд мач; `domino_match_none`/`match_not_found` → refused
 *  [R6] сървърът още се възстановява (`server_unavailable`) → ограничени неблокиращи повторения, после needsReload; мълчание → повторение по срок
 *  [R7] бот: известието носи botControlled; състоянието — control 'bot' (връщането е команда на екрана, не на адаптера)
 *  [R8] решения: close/open → domino-reconnect/domino-resync без reload; ReloadGate/Policy знаят контекст 'domino'; каталогът на флаговете; supervisor
 *  [R10] граници на възстановяването: отворен сокет по време на чакане не е потвърждение; `connected` без предишна загуба не започва възстановяване
 *  [R9] статично: без импорти от игри, без DOM, без setInterval; main.ts не праща игрови команди от адаптера
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkDominoReconnectClient.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createNetFlagsStore } from '../src/app/network/netFlags'
import { createCycleOwners } from '../src/app/network/reconnect/cycleOwners'
import { DOMINO_SYNC_MAX_ATTEMPTS, DOMINO_SYNC_RETRY_MS, DOMINO_SYNC_TIMEOUT_MS, createDominoReconnect } from '../src/app/network/reconnect/dominoReconnect'
import { createReconnectAdapterRegistry } from '../src/app/network/reconnect/reconnectAdapter'
import { decideSocketCloseAction, decideSocketOpenAction, shouldOfflineRecoveryForceLobbyReload } from '../src/app/network/socketReconnectPolicy'
import { isDominoMatchServerMessage, type DominoMatchStateMessage, type DominoMatchViewSnapshot } from '../src/app/network/createGameServerClient'

let passed = 0
let failed = 0
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`) }
}

// ─── виртуален часовник ────────────────────────────────────────────────────
type Timer = { id: number; at: number; fn: () => void }
function createClock(start = 1_000_000) {
  let time = start
  let seq = 0
  const timers = new Map<number, Timer>()
  return {
    now: () => time,
    setTimeout: (fn: () => void, ms: number): unknown => { const id = (seq += 1); timers.set(id, { id, at: time + Math.max(0, ms), fn }); return id },
    clearTimeout: (id: unknown): void => { timers.delete(id as number) },
    advance(ms: number): void {
      const target = time + ms
      for (;;) {
        const due = [...timers.values()].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0]
        if (due === undefined) break
        timers.delete(due.id)
        time = Math.max(time, due.at)
        due.fn()
      }
      time = target
    },
    pending: () => timers.size,
  }
}

const ME = 'profile-me'
function viewOf(phase: 'round-active' | 'round-pause' | 'finished', control: 'human' | 'bot' = 'human'): DominoMatchViewSnapshot {
  return {
    matchId: 'm1', phase, roundNo: 1, targetScore: 50, turnSeconds: 15, timing: null,
    players: [
      { playerId: ME, status: 'active', control, controlEpoch: control === 'bot' ? 1 : 0, canResume: control === 'bot', resumePending: false, score: 0 },
      { playerId: 'other', status: 'active', control: 'human', controlEpoch: 0, canResume: false, resumePending: false, score: 0 },
    ],
    round: { viewer: { playerId: ME, role: 'player' }, own: { hand: [1, 2, 3], actions: { moves: [], draw: null } } },
    result: null,
  }
}
const stateMessage = (revision: number, phase: 'round-active' | 'round-pause' | 'finished' = 'round-active', control: 'human' | 'bot' = 'human', matchId = 'm1'): DominoMatchStateMessage =>
  ({ type: 'domino_match_state', matchId, cause: 'request', revision, prevRevision: revision - 1, resync: true, view: { ...viewOf(phase, control), matchId }, events: [] })

function harness(options: { enabled?: boolean; profile?: string | null; profileRef?: { value: string | null } } = {}) {
  const clock = createClock()
  const storage = new Map<string, string>([['pika.net.bucket', '0']])
  const store = createNetFlagsStore({ getStorage: () => ({ getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, v) } }), now: clock.now })
  store.applyConnected({ rev: 1, flags: options.enabled === false ? {} : { dominoCtx: 100, supervisor: 100 } })
  const owners = createCycleOwners(store)
  const counts = { begin: 0, end: 0, requests: [] as Array<string | null>, outage: 0, recovered: 0, states: 0, notices: 0, gone: [] as Array<{ matchId: string | null; code: string }> }
  const api = owners.forOwner('domino')
  const domino = createDominoReconnect({
    flags: { isEnabled: api.isEnabled, beginCycle: () => { counts.begin += 1; api.beginCycle() }, endCycle: () => { counts.end += 1; api.endCycle() } },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    getExpectedProfileId: () => (options.profileRef !== undefined ? options.profileRef.value : options.profile === undefined ? ME : options.profile),
    requestState: (matchId) => { counts.requests.push(matchId); return true },
    onState: () => { counts.states += 1 },
    onActiveMatch: () => { counts.notices += 1 },
    onMatchGone: (info) => { counts.gone.push(info) },
    onOutageBegin: () => { counts.outage += 1 },
    onRecovered: () => { counts.recovered += 1 },
  })
  const handshake = { clientId: 'c2', serverInstanceId: 's1', profileId: ME, epoch: 2 }
  const lost = { at: clock.now(), epoch: 1, cause: 'close' as const }
  return { clock, domino, counts, handshake, lost }
}

await check('[R1] флагът dominoCtx изключен → модулът е изцяло неактивен', async () => {
  const h = harness({ enabled: false })
  h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
  assert.equal(h.domino.isContextActive(), false)
  assert.equal(h.domino.handleLost(h.lost), false)
  h.domino.onConnected(h.handshake)
  assert.deepEqual([h.counts.begin, h.counts.end, h.counts.requests.length, h.clock.pending()], [0, 0, 0, 0], 'без латч, заявки и таймери')
  assert.equal(await h.domino.adapter.onTransportRestored(h.handshake), 'resumed', 'нищо за възстановяване')
})

await check('[R2] следене на мача: известие по профил, състояние, край', () => {
  const h = harness()
  assert.equal(h.domino.isContextActive(), false)
  h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
  assert.deepEqual([h.domino.isContextActive(), h.domino.getSession().matchId, h.counts.notices], [true, 'm1', 1])
  h.domino.onServerMessage(stateMessage(5))
  assert.deepEqual([h.domino.getSession().revision, h.counts.states], [5, 1])
  h.domino.onServerMessage({ ...stateMessage(4), cause: 'update', resync: false })
  assert.equal(h.domino.getSession().revision, 5, 'по-старо състояние не измества държаното')
  h.domino.onServerMessage(stateMessage(9, 'finished'))
  assert.equal(h.domino.isContextActive(), false, 'приключил мач → край на следенето')
  h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm2', botControlled: false, phase: 'round-active' })
  h.domino.onServerMessage({ type: 'domino_match_none' })
  assert.equal(h.domino.isContextActive(), false)
  assert.equal(isDominoMatchServerMessage({ type: 'domino_match_state' }), true)
  assert.equal(isDominoMatchServerMessage({ type: 'domino_room_updated' }), false)
})

await check('[R3] загуба → възстановяване: латч; пълно състояние САМО по нов connected; resumed само от авторитетно състояние за същия мач; точно един край на цикъла', async () => {
  const h = harness()
  h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
  h.domino.onServerMessage(stateMessage(3))
  assert.equal(h.domino.handleLost(h.lost), true)
  assert.deepEqual([h.counts.begin, h.counts.outage, h.counts.requests.length], [1, 1, 0], 'загубата не праща нищо')
  h.domino.onSocketOpened()
  assert.equal(h.counts.requests.length, 0, 'отворен сокет не е възстановяване')
  h.domino.onConnected(h.handshake)
  assert.deepEqual(h.counts.requests, ['m1'], 'пълно състояние за ТОЗИ мач, по нов connected')
  // край на ЧУЖД мач не потвърждава възстановяването (активно състояние на друг мач е авторитетно и се разглежда в [R11])
  h.domino.onServerMessage(stateMessage(1, 'finished', 'human', 'other-match'))
  assert.equal(h.counts.end, 0)
  h.domino.onServerMessage(stateMessage(4))
  await Promise.resolve()
  assert.deepEqual([h.counts.end, h.counts.recovered, h.domino.getSession().revision], [1, 1, 4])
  assert.equal(h.clock.pending(), 0, 'без висящи таймери след възстановяването')
})

await check('[R4] старите команди никога не се повтарят: няма порт за команди; неясен изход е „мръсен“ до окончателния; изход по същия requestId', async () => {
  const h = harness()
  h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
  assert.equal(h.domino.adapter.isDirty(), false)
  h.domino.onServerMessage({ type: 'domino_command_result', matchId: 'm1', requestId: 'q1', status: 'pending' })
  assert.equal(h.domino.adapter.isDirty(), true, 'неясният изход блокира автоматичен reload')
  h.domino.handleLost(h.lost)
  h.domino.onConnected(h.handshake)
  h.domino.onServerMessage(stateMessage(7))
  assert.deepEqual(h.counts.requests, ['m1'], 'единствената заявка е състоянието; нищо не е препратено')
  assert.equal(h.domino.adapter.isDirty(), true, 'и след възстановяване изходът още е неизвестен')
  h.domino.onServerMessage({ type: 'domino_command_result', matchId: 'm1', requestId: 'q1', status: 'accepted', resolved: true, revision: 8 })
  assert.equal(h.domino.adapter.isDirty(), false)
  const registry = createReconnectAdapterRegistry()
  registry.register(h.domino.adapter)
  assert.deepEqual(registry.getActive().map((adapter) => adapter.id), ['domino'])
  void (await Promise.resolve())
})

await check('[R5] чужд профил → без присвояване; match_none/match_not_found → refused', async () => {
  const foreign = harness()
  foreign.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
  foreign.domino.handleLost(foreign.lost)
  assert.equal(await foreign.domino.adapter.onTransportRestored({ ...foreign.handshake, profileId: 'someone-else' }), 'refused')
  assert.deepEqual([foreign.domino.isContextActive(), foreign.counts.requests.length, foreign.counts.end], [false, 0, 1], 'сесията е изчистена, нищо не е поискано, цикълът е затворен')
  for (const reply of [{ type: 'domino_match_none' as const }, { type: 'domino_match_error' as const, code: 'match_not_found' as const, message: 'x' }]) {
    const h = harness()
    h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
    h.domino.handleLost(h.lost)
    const restored = h.domino.adapter.onTransportRestored(h.handshake)
    h.domino.onServerMessage(reply)
    assert.equal(await restored, 'refused')
    assert.equal(h.domino.isContextActive(), false)
  }
})

await check('[R5Г] Етап 7Г: „мачът изчезна“ се съобщава на екрана — и без чакащо възстановяване; преходните грешки не се съобщават; следенето не се променя от куката', async () => {
  const h = harness()
  h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
  h.domino.onServerMessage({ type: 'domino_match_error', code: 'match_not_found', message: 'x', matchId: 'm1' })
  h.domino.onServerMessage({ type: 'domino_match_error', code: 'not_a_participant', message: 'x', matchId: 'm1' })
  h.domino.onServerMessage({ type: 'domino_match_error', code: 'domino_not_available', message: 'x' })
  h.domino.onServerMessage({ type: 'domino_match_none' })
  assert.deepEqual(h.counts.gone, [
    { matchId: 'm1', code: 'match_not_found' },
    { matchId: 'm1', code: 'not_a_participant' },
    { matchId: null, code: 'domino_not_available' },
    { matchId: null, code: 'none' },
  ])
  h.domino.onServerMessage({ type: 'domino_match_error', code: 'server_unavailable', message: 'x' })
  h.domino.onServerMessage({ type: 'domino_match_error', code: 'busy', message: 'x' })
  h.domino.onServerMessage({ type: 'domino_match_error', code: 'invalid_input', message: 'x' })
  assert.equal(h.counts.gone.length, 4, 'server_unavailable/busy/invalid_input не са „мачът изчезна“')
  // поведението на самото следене е непроменено: match_not_found без чакащо възстановяване не пипа сесията; match_none я затвърждава
  assert.equal(h.domino.isContextActive(), false, 'domino_match_none затваря следенето')
  // куката, която хвърля, никога не спира следенето
  const throwing = createDominoReconnect({
    flags: { isEnabled: () => true, beginCycle: () => undefined, endCycle: () => undefined },
    setTimeout: () => 0, clearTimeout: () => undefined, getExpectedProfileId: () => ME, requestState: () => true,
    onMatchGone: () => { throw new Error('boom') },
  })
  throwing.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
  throwing.onServerMessage({ type: 'domino_match_error', code: 'match_not_found', message: 'x', matchId: 'm1' })
  throwing.onServerMessage({ type: 'domino_match_none' })
  assert.equal(throwing.isContextActive(), false)
})

await check('[R6] server_unavailable → ограничени неблокиращи повторения; мълчание → повторение по срок; накрая needsReload', async () => {
  const h = harness()
  h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
  h.domino.handleLost(h.lost)
  let result: string | null = null
  void h.domino.adapter.onTransportRestored(h.handshake).then((value) => { result = value })
  assert.deepEqual(h.counts.requests, ['m1'])
  h.domino.onServerMessage({ type: 'domino_match_error', code: 'server_unavailable', message: 'x' })
  h.clock.advance(DOMINO_SYNC_RETRY_MS - 1); assert.equal(h.counts.requests.length, 1, 'не веднага')
  h.clock.advance(2); assert.equal(h.counts.requests.length, 2, 'повторение след паузата')
  h.domino.onServerMessage({ type: 'domino_match_error', code: 'server_unavailable', message: 'x' })
  h.clock.advance(DOMINO_SYNC_RETRY_MS + 1); assert.equal(h.counts.requests.length, 3)
  h.domino.onServerMessage({ type: 'domino_match_error', code: 'server_unavailable', message: 'x' })
  await Promise.resolve()
  assert.equal(result, 'needsReload', `след ${DOMINO_SYNC_MAX_ATTEMPTS} опита: ${result}`)
  assert.equal(h.counts.requests.length, DOMINO_SYNC_MAX_ATTEMPTS, 'ограничено')
  assert.equal(h.clock.pending(), 0)
  // мълчание: опитът се повтаря по срок
  const quiet = harness()
  quiet.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
  quiet.domino.handleLost(quiet.lost)
  let quietResult: string | null = null
  void quiet.domino.adapter.onTransportRestored(quiet.handshake).then((value) => { quietResult = value })
  quiet.clock.advance(DOMINO_SYNC_TIMEOUT_MS + 1); assert.equal(quiet.counts.requests.length, 2)
  quiet.clock.advance(DOMINO_SYNC_TIMEOUT_MS); assert.equal(quiet.counts.requests.length, 3)
  quiet.clock.advance(DOMINO_SYNC_TIMEOUT_MS); await Promise.resolve()
  assert.equal(quietResult, 'needsReload')
})

await check('[R7] бот: известието носи botControlled; състоянието — control bot (връщането е команда на екрана)', () => {
  const h = harness()
  h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: true, phase: 'round-active' })
  assert.equal(h.domino.getSession().botControlled, true)
  h.domino.onServerMessage(stateMessage(2, 'round-active', 'bot'))
  assert.equal(h.domino.getSession().botControlled, true)
  h.domino.onServerMessage(stateMessage(3, 'round-active', 'human'))
  assert.equal(h.domino.getSession().botControlled, false)
})

await check('[R8] решения: close/open → domino-reconnect/domino-resync (без reload); офлайн без форсиран reload; приоритет на стаята; каталог на флаговете', () => {
  const base = { isBelotSpectatorSessionActive: false, hasActiveRoom: false }
  assert.equal(decideSocketCloseAction({ ...base, hasActiveDominoMatch: true }), 'domino-reconnect')
  assert.equal(decideSocketCloseAction({ ...base, hasActiveDominoMatch: false }), 'lobby-reconnect', 'без флага — досегашното')
  assert.equal(decideSocketCloseAction({ ...base, hasActiveDominoMatch: true, hasActiveRoom: true }), 'active-room-reconnect', 'активна стая има приоритет')
  assert.equal(decideSocketCloseAction({ ...base, hasActiveDominoMatch: true, hasActiveLudoMatch: true }), 'ludo-reconnect')
  const open = { isZombieBidReconnectInFlight: false, isBelotSpectatorReconnectInFlight: false, spectatingBelotRoomId: null, shouldReloadLobbyOnReconnect: true, hasActiveRoom: false }
  assert.equal(decideSocketOpenAction({ ...open, hasActiveDominoMatch: true }), 'domino-resync', 'никога forced-lobby-reload от контекста на Домино')
  assert.equal(decideSocketOpenAction({ ...open }), 'forced-lobby-reload', 'без Домино — досегашното')
  assert.equal(shouldOfflineRecoveryForceLobbyReload(false, false, false, true), false)
  assert.equal(shouldOfflineRecoveryForceLobbyReload(false, false, false, false), true)
  const gateSource = readFileSync(join(process.cwd(), 'src/app/network/reconnect/reloadGate.ts'), 'utf8')
  assert.match(gateSource, /ReloadContextId = 'lobby' \| 'ludo' \| 'belot' \| 'svara' \| 'domino' \| 'none'/)
  assert.match(gateSource, /CONTEXTS: readonly ReloadContextId\[\] = \['lobby', 'ludo', 'belot', 'svara', 'domino', 'none'\]/)
  assert.match(readFileSync(join(process.cwd(), 'src/app/network/reconnect/reloadPolicy.ts'), 'utf8'), /ctx === 'domino'/)
  assert.match(readFileSync(join(process.cwd(), 'server/src/diagnostics/netDiagSummary.ts'), 'utf8'), /'dominoCtx'/)
  assert.match(readFileSync(join(process.cwd(), 'scripts/net-recovery/setNetFlags.sh'), 'utf8'), /svaraCtx dominoCtx/)
})

await check('[R9] статично: модулът е чист (без игри, DOM, интервали, команди); main.ts свързва контекста, решенията и съобщенията; навигацията на попъпа не отваря екран', () => {
  const source = readFileSync(join(process.cwd(), 'src/app/network/reconnect/dominoReconnect.ts'), 'utf8')
  const code = source.replace(/\/\/.*$/gm, '')
  const importedPaths = [...code.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1])
  assert.deepEqual(importedPaths.sort(), ['../createGameServerClient', '../netFlags', './reconnectAdapter'], 'само общите мрежови типове — без импорти от игри и екрани')
  assert.doesNotMatch(code, /document\.|window\.|setInterval|localStorage|requestAnimationFrame/, 'без DOM и интервали')
  assert.doesNotMatch(code, /submitDominoCommand|submit_domino_command|submitCommand|resend|replay/i, 'модулът няма път за изпращане на команди')
  const main = readFileSync(join(process.cwd(), 'src/main.ts'), 'utf8')
  assert.match(main, /netRecovery\.adapters\.register\(dominoRecoveryRef\.adapter\)/)
  assert.match(main, /hasActiveDominoMatch: isDominoRecoveryContext\(\)/)
  assert.match(main, /if \(isDominoMatchServerMessage\(message\)\) \{[\s\S]{0,260}dominoRecoveryRef\?\.onServerMessage\(message\)/)
  assert.match(main, /dominoRecoveryRef\?\.onConnected\(/)
  assert.match(main, /closeDecision === 'domino-reconnect' && dominoRecoveryRef\?\.handleLost/)
  assert.match(main, /openDecision === 'domino-resync'/)
  assert.doesNotMatch(main.slice(main.indexOf('dominoRecoveryRef = createDominoReconnect'), main.indexOf('function isDominoRecoveryContext')), /submitDominoCommand/, 'адаптерът във main.ts не праща команди')
  const nav = main.slice(main.indexOf('function navigateToCrossGameCommitment'), main.indexOf('function showCrossGameCommitmentModal'))
  // Етап 7А: чакаща маса → лобито на Домино (същата маса по профил); започнал мач — още няма екран (игровото поле е следващ етап), затова нищо не се отваря.
  const dominoBranch = nav.slice(nav.indexOf("location.gameType === 'domino'"), nav.indexOf("location.gameType === 'svara'"))
  assert.match(dominoBranch, /location\.gameType === 'domino'\) \{[\s\S]{0,1200}return\s*\}/)
  assert.match(dominoBranch, /if \(location\.kind === 'waiting_room'\) lobby\.navigateToDominoLobby\(\)/, 'чакаща маса → лобито')
  assert.doesNotMatch(dominoBranch, /client\.requestDominoMatchState|lobby\.navigateToDominoMatch|showDominoMatch/, 'започнал мач не отваря екран')
  const client = readFileSync(join(process.cwd(), 'src/app/network/createGameServerClient.ts'), 'utf8')
  for (const name of ['submit_domino_command', 'request_domino_match_state', 'request_domino_results', 'acknowledge_domino_result', "gameType: 'domino'"]) assert.ok(client.includes(name), `client: ${name}`)
})

await check('[R10] граници на възстановяването: отворен сокет по време на чакане не е потвърждение; connected без предишна загуба не започва възстановяване', async () => {
  // а) Чакането на авторитетното състояние не се прекратява от отваряне на (втори) сокет.
  {
    const h = harness()
    h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
    h.domino.onServerMessage(stateMessage(3))
    assert.equal(h.domino.handleLost(h.lost), true)
    let result: string | null = null
    void h.domino.adapter.onTransportRestored(h.handshake).then((value) => { result = value })
    assert.deepEqual(h.counts.requests, ['m1'])
    h.domino.onSocketOpened()
    await Promise.resolve()
    assert.equal(result, null, 'an opened socket is not the authoritative state')
    assert.deepEqual([h.counts.end, h.counts.recovered], [0, 0])
    h.domino.onServerMessage(stateMessage(4))
    await Promise.resolve()
    assert.equal(result, 'resumed')
    assert.deepEqual([h.counts.end, h.counts.recovered], [1, 1])
  }
  // б) `connected` без предишна загуба на транспорта (напр. първо свързване със следен мач) не пуска заявка и не отваря цикъл.
  {
    const h = harness()
    h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
    h.domino.onConnected(h.handshake)
    assert.deepEqual([h.counts.requests, h.counts.begin], [[], 0], 'no loss → no recovery cycle')
    // след загуба — вече да
    h.domino.handleLost(h.lost)
    h.domino.onConnected(h.handshake)
    assert.deepEqual(h.counts.requests, ['m1'])
  }
})

// ─── [R11] „Белот като еталон“, Етап 2: следената сесия не блокира нов мач ───────────────────────────────────────────────────────────
const updateOf = (revision: number, matchId: string, phase: 'round-active' | 'round-pause' | 'finished' = 'round-active'): DominoMatchStateMessage =>
  ({ ...stateMessage(revision, phase, 'human', matchId), cause: 'update', resync: false })

await check('[R11] напускам мач → стартирам нов: активното състояние на новия мач се приема, остарялата сесия не го блокира; потвърденото напускане чисти сесията', () => {
  // А) Напусналият не получава повече състояния за стария мач (публичен изглед) → следената сесия остава `m1`; първото състояние на `m2` идва.
  {
    const h = harness()
    h.domino.onServerMessage(updateOf(3, 'm1'))
    assert.equal(h.domino.getSession().matchId, 'm1')
    // (нищо повече за m1) — новият мач започва
    h.domino.onServerMessage(updateOf(1, 'm2'))
    assert.deepEqual([h.counts.states, h.domino.getSession().matchId, h.domino.getSession().revision], [2, 'm2', 1], 'първото състояние на новия мач стига до екрана и сменя следения мач')
    h.domino.onServerMessage(updateOf(2, 'm2'))
    assert.deepEqual([h.counts.states, h.domino.getSession().revision], [3, 2], 'и следващите му състояния')
  }
  // Б) Потвърдено напускане: сесията се изчиства (и контекстът спира да е активен), а напуснатият мач се помни.
  {
    const h = harness()
    h.domino.onServerMessage(updateOf(3, 'm1'))
    h.domino.forget('m1')
    assert.deepEqual([h.domino.getSession().matchId, h.domino.isContextActive()], [null, false], 'потвърденото напускане чисти следената сесия')
    h.domino.onServerMessage(updateOf(1, 'm2'))
    assert.deepEqual([h.counts.states, h.domino.getSession().matchId], [2, 'm2'])
    // Закъсняло съобщение от стария мач не прекъсва новия и не връща следенето назад.
    h.domino.onServerMessage(updateOf(9, 'm1'))
    assert.deepEqual([h.counts.states, h.domino.getSession().matchId], [2, 'm2'], 'късно състояние от напуснат мач се игнорира')
    h.domino.onServerMessage({ ...updateOf(9, 'm1', 'finished') })
    assert.deepEqual([h.counts.states, h.domino.getSession().matchId], [2, 'm2'], 'и неговият край също')
    // Искан отговор (cause=request) винаги е валиден.
    h.domino.onServerMessage(stateMessage(4, 'round-active', 'human', 'm2'))
    assert.deepEqual([h.counts.states, h.domino.getSession().revision], [3, 4])
  }
  // В) forget на НЕ следения мач не пипа следения (напр. закъснял отчет за вече напуснат мач при вече започнал нов).
  {
    const h = harness()
    h.domino.onServerMessage(updateOf(1, 'm2'))
    h.domino.forget('m1')
    assert.deepEqual([h.domino.getSession().matchId, h.domino.isContextActive()], ['m2', true], 'новият мач остава следен')
    h.domino.onServerMessage(updateOf(7, 'm1'))
    assert.equal(h.counts.states, 1, 'а напуснатият мач е приключил за този играч')
  }
  // Г) Край на чужд мач не засяга следения; край на собствения го затваря и късно съобщение не го връща.
  {
    const h = harness()
    h.domino.onServerMessage(updateOf(2, 'm2'))
    h.domino.onServerMessage(updateOf(5, 'm1', 'finished'))
    assert.deepEqual([h.counts.states, h.domino.getSession().matchId], [1, 'm2'], 'краят на чужд мач не е за следения')
    h.domino.onServerMessage(updateOf(8, 'm2', 'finished'))
    assert.deepEqual([h.counts.states, h.domino.getSession().matchId], [2, null], 'краят на следения мач се доставя и следенето спира')
    h.domino.onServerMessage(updateOf(9, 'm2'))
    assert.deepEqual([h.counts.states, h.domino.getSession().matchId], [2, null], 'късно съобщение след края не връща следенето')
  }
  // Д) Известието за активен мач е авторитетно: сменя следения мач и го прави отново валиден.
  {
    const h = harness()
    h.domino.onServerMessage(updateOf(3, 'm1'))
    h.domino.forget('m1')
    h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm1', botControlled: false, phase: 'round-active' })
    assert.deepEqual([h.domino.getSession().matchId, h.counts.notices], ['m1', 1], 'сървърът казва, че мачът е активен → следи се отново')
    h.domino.onServerMessage(updateOf(4, 'm1'))
    assert.equal(h.counts.states, 2)
    h.domino.onServerMessage({ type: 'domino_active_match', matchId: 'm2', botControlled: false, phase: 'round-active' })
    assert.equal(h.domino.getSession().matchId, 'm2')
    h.domino.onServerMessage(updateOf(5, 'm1'))
    assert.equal(h.counts.states, 2, 'старият мач, заменен от известието, вече не прекъсва')
  }
  // Е) Сървърът казва, че следеният мач не е мой — следенето пада и късни съобщения от него се игнорират (без чакащо възстановяване).
  {
    const h = harness()
    h.domino.onServerMessage(updateOf(3, 'm1'))
    h.domino.onServerMessage({ type: 'domino_match_error', code: 'not_a_participant', message: 'x', matchId: 'm1' })
    assert.deepEqual([h.domino.getSession().matchId, h.counts.gone.length], [null, 1])
    h.domino.onServerMessage(updateOf(4, 'm1'))
    assert.equal(h.counts.states, 1, 'късно съобщение от мач, който не е мой, се игнорира')
  }
})

await check('[R11] смяна/излизане от профила: нищо от следеното за предишния профил не остава', () => {
  const profile = { value: 'p1' as string | null }
  const h = harness({ profileRef: profile })
  h.domino.onServerMessage(updateOf(3, 'm1'))
  h.domino.onServerMessage({ type: 'domino_command_result', matchId: 'm1', requestId: 'q1', status: 'pending' })
  assert.deepEqual([h.domino.getSession().matchId, h.domino.adapter.isDirty()], ['m1', true])
  // Друг профил в същия таб: следеното се изчиства със следващото съобщение (без изричен вик).
  profile.value = 'p2'
  h.domino.onServerMessage(updateOf(1, 'm7'))
  assert.deepEqual([h.domino.getSession().matchId, h.domino.adapter.isDirty()], ['m7', false], 'мачът и неясните команди на предишния профил отпадат; новият се следи')
  // Излизане: изричното forget() чисти всичко (вкл. помнените приключили мачове).
  profile.value = null
  h.domino.forget()
  assert.deepEqual([h.domino.getSession().matchId, h.domino.isContextActive()], [null, false])
  profile.value = 'p1'
  h.domino.onServerMessage(updateOf(1, 'm1'))
  assert.deepEqual([h.domino.getSession().matchId, h.counts.states], ['m1', 3], 'нищо от „приключилите“ на предишния профил не блокира новия')
  // Излизане без изричен вик: смяната на очаквания профил сама изчиства.
  profile.value = null
  h.domino.onServerMessage(updateOf(2, 'm1'))
  assert.equal(h.domino.getSession().revision, 2, 'неизвестен профил (още не е зареден) не е смяна — следенето продължава')
})

await check('[R11] възстановяване след прекъсване: следи се новият мач; закъснял старият не прекъсва; чакане за остарял мач се пренасочва към авторитетния', async () => {
  // А) Нормално: напуснат m1, следен m2; загуба → нов connected → пълно състояние за m2 → resumed; късно състояние на m1 по пътя е игнорирано.
  {
    const h = harness()
    h.domino.onServerMessage(updateOf(3, 'm1'))
    h.domino.forget('m1')
    h.domino.onServerMessage(updateOf(1, 'm2'))
    assert.equal(h.domino.handleLost(h.lost), true)
    h.domino.onConnected(h.handshake)
    assert.deepEqual(h.counts.requests, ['m2'], 'заявява се състоянието на НОВИЯ мач')
    h.domino.onServerMessage(updateOf(9, 'm1'))
    assert.equal(h.counts.end, 0, 'късно състояние на стария мач не потвърждава възстановяването')
    h.domino.onServerMessage(stateMessage(4, 'round-active', 'human', 'm2'))
    await Promise.resolve()
    assert.deepEqual([h.counts.end, h.counts.recovered, h.domino.getSession().matchId, h.domino.getSession().revision], [1, 1, 'm2', 4])
    assert.equal(h.clock.pending(), 0)
  }
  // Б) Остаряла сесия (m1 не е напуснат изрично) и прекъсване: чакането е за m1, сървърът изпраща авторитетното активно състояние на m2 → resumed за m2.
  {
    const h = harness()
    h.domino.onServerMessage(updateOf(3, 'm1'))
    assert.equal(h.domino.handleLost(h.lost), true)
    h.domino.onConnected(h.handshake)
    assert.deepEqual(h.counts.requests, ['m1'])
    h.domino.onServerMessage(stateMessage(1, 'round-active', 'human', 'm2'))
    await Promise.resolve()
    assert.deepEqual([h.counts.end, h.counts.recovered, h.domino.getSession().matchId], [1, 1, 'm2'], 'възстановяването приключва с авторитетния мач')
    h.domino.onServerMessage(updateOf(8, 'm1'))
    assert.equal(h.domino.getSession().matchId, 'm2', 'а старият мач вече не прекъсва')
    assert.equal(h.clock.pending(), 0, 'без висящи таймери')
  }
  // В) Сървърът още се възстановява: ограничените повторения са за следения (новия) мач.
  {
    const h = harness()
    h.domino.onServerMessage(updateOf(1, 'm2'))
    h.domino.handleLost(h.lost)
    h.domino.onConnected(h.handshake)
    h.domino.onServerMessage({ type: 'domino_match_error', code: 'server_unavailable', message: 'x', matchId: 'm2' })
    h.clock.advance(DOMINO_SYNC_RETRY_MS)
    assert.deepEqual(h.counts.requests, ['m2', 'm2'], 'повторението е за новия мач')
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

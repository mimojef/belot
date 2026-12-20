/**
 * checkFirstConnectClient.ts — S1В-3 (net-recovery): първоначално свързване без ненужен reload — без браузър.
 * Реалният netFlags магазин (+ cycleOwners), реалният createFirstConnect; зависимостите са подменени.
 *
 *  [D1]  T-FC1  таблица на решенията: всички комбинации closeDecision × hasConnectedOnce × самостоятелна страница × флаг
 *  [C1]  T-FC2  цикъл: флагът 1 → един beginCycle, много неуспешни опита, отваряне → onRecovered и endCycle ТОЧНО веднъж
 *  [C2]  T-FC2  флагът 0 → досегашният път (без цикъл, без beginCycle); решението е на страница — включване по-късно не го променя
 *  [C3]  T-FC3  „Опитай отново“ = reconnectNow('user_retry'); online = reconnectNow('online'); ≥2 неуспешни изрични → reload (веднъж)
 *  [C4]  T-FC4  kill switch: флаг, изключен по време на цикъла, не го прекъсва; следващата страница е legacy
 *  [C5]         cycleOwners: цикълът на първото свързване и на лобито делят латча — endCycle само при последния собственик
 *  [C6]         всеки изход затваря цикъла точно веднъж (отваряне / планиран reload); никакъв нов цикъл след тях
 *  [F1]         netFlags „последно известно“: преди първото `connected` важи запомненото само за firstConnectNoReload; срок; повреда;
 *                kill switch; override не заобикаля сървъра; първото авторитетно състояние го замества
 *  [F2]         запис само при промяна или след обновяването (без запис на всяко `connected`)
 *  [F3]         срок 30 мин; запомненото не отменя авторитетно получени нулеви флагове (вкл. при неуспешен запис → премахване)
 *  [P1]         сигнали ПРЕДИ първото затваряне (екран за недостъпност, `online`) започват цикъла; флаг 0/Белот/след свързване → legacy
 *  [S1]         връщане от Stripe / чакаща поръчка → досегашният защитен път; изключение в проверката → защитен път
 *  [M1]  T-FC5  статично: Белот `active-room-reconnect` път непроменен; решението само за lobby-reconnect преди първото свързване;
 *                reload пътищата (ws/health/online/retry) са пропуснати само в цикъл; boot редът и единственото свързване;
 *                началното състояние най-много веднъж; новият модул без таймери/навигация/импорти от игри
 *
 * Пуска се: node server/node_modules/tsx/dist/cli.mjs scripts/checkFirstConnectClient.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  NET_FLAGS_LAST_KNOWN_KEY,
  NET_FLAGS_LAST_KNOWN_REFRESH_MS,
  NET_FLAGS_LAST_KNOWN_TTL_MS,
  NET_OVERRIDE_STORAGE_KEY,
  createNetFlagsStore,
  type NetFlagName,
} from '../src/app/network/netFlags'
import type { SocketCloseDecision } from '../src/app/network/socketReconnectPolicy'
import { createCycleOwners } from '../src/app/network/reconnect/cycleOwners'
import {
  FIRST_CONNECT_RELOAD_AFTER_FAILED_RETRIES,
  createFirstConnect,
  decideFirstConnectCloseAction,
} from '../src/app/network/reconnect/firstConnect'
import type { ReconnectNowResult, ReconnectReason } from '../src/app/network/reconnect/transportControl'

const root = process.cwd()
let passed = 0
let failed = 0
async function check(label: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); passed++; console.log(`  PASS  ${label}`) }
  catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message.replace(/\s+/g, ' ').slice(0, 900) : String(error)}`) }
}

console.log('\ncheckFirstConnectClient\n')

type Flags = Partial<Record<NetFlagName, number>>
const CLOSE_DECISIONS: SocketCloseDecision[] = [
  'svara-reconnect', 'belot-spectator-reconnect', 'active-room-silent-reconnect', 'active-room-reconnect', 'lobby-reconnect', 'ludo-reconnect',
]

// ─── хранилище + часовник + магазинът на флаговете ────────────────────────────
function createStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries({ 'pika.net.bucket': '0', ...initial }))
  const writes: string[] = []
  return {
    map,
    writes,
    api: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); if (k === NET_FLAGS_LAST_KNOWN_KEY) writes.push(v) },
    },
  }
}

function createFlagsHarness(initial: Flags | null, options: { storage?: ReturnType<typeof createStorage>; clock?: { now: number } } = {}) {
  const storage = options.storage ?? createStorage()
  const clock = options.clock ?? { now: 1_700_000_000_000 }
  const store = createNetFlagsStore({ getStorage: () => storage.api, now: () => clock.now })
  let rev = 1
  const set = (flags: Flags): void => { rev += 1; store.applyConnected({ rev, flags }) }
  if (initial !== null) set(initial)
  const counts = { begin: 0, end: 0 }
  const owners = createCycleOwners({
    isEnabled: (name) => store.isEnabled(name),
    beginCycle: () => { counts.begin += 1; store.beginCycle() },
    endCycle: () => { counts.end += 1; store.endCycle() },
  })
  return { store, storage, clock, set, counts, owners }
}

function createHarness(initial: Flags | null = { firstConnectNoReload: 100 }, options: { reconnectResults?: ReconnectNowResult[]; flags?: ReturnType<typeof createFlagsHarness>; stripeSensitive?: boolean } = {}) {
  const flags = options.flags ?? createFlagsHarness(initial)
  const calls = { reconnectNow: [] as ReconnectReason[], reload: 0, recovered: 0, recoveredInfo: [] as Array<{ disturbed: boolean }>, stateChanged: 0 }
  const results = [...(options.reconnectResults ?? [])]
  const state = { stripeSensitive: options.stripeSensitive ?? false }
  const firstConnect = createFirstConnect({
    flags: flags.owners.forOwner('firstConnect'),
    reconnectNow: (reason) => { calls.reconnectNow.push(reason); return results.length > 0 ? results.shift()! : 'started' },
    reload: () => { calls.reload += 1 },
    isStripeSensitivePage: () => state.stripeSensitive,
    onRecovered: (info) => { calls.recovered += 1; calls.recoveredInfo.push(info) },
    onStateChanged: () => { calls.stateChanged += 1 },
  })
  const lobbyClose = (hasConnectedOnce = false, isStandaloneDedicatedPath = false) =>
    firstConnect.handleFailedClose({ closeDecision: 'lobby-reconnect', hasConnectedOnce, isStandaloneDedicatedPath })
  const engage = (reason: 'offline_screen' | 'online', closeDecision: SocketCloseDecision = 'lobby-reconnect', hasConnectedOnce = false) =>
    firstConnect.engage({ closeDecision, hasConnectedOnce, isStandaloneDedicatedPath: false, reason })
  return { flags, calls, firstConnect, lobbyClose, engage, state }
}

// ─── [D1] T-FC1 таблица на решенията ──────────────────────────────────────────
await check('[D1] T-FC1 таблица: само lobby-reconnect преди първото свързване (извън самостоятелни страници и Stripe) е засегнато; флагът избира пътя', () => {
  let combos = 0
  for (const closeDecision of CLOSE_DECISIONS) {
    for (const hasConnectedOnce of [false, true]) {
      for (const isStandaloneDedicatedPath of [false, true]) {
        for (const isStripeSensitivePage of [false, true]) {
          for (const flagEffective of [false, true]) {
            const actual = decideFirstConnectCloseAction({ closeDecision, hasConnectedOnce, isStandaloneDedicatedPath, isStripeSensitivePage, flagEffective })
            const firstConnectCase = closeDecision === 'lobby-reconnect' && !hasConnectedOnce && !isStandaloneDedicatedPath && !isStripeSensitivePage
            const expected = !firstConnectCase ? 'not-first-connect' : flagEffective ? 'no-reload' : 'legacy'
            assert.equal(actual, expected, `${closeDecision}/connectedOnce=${hasConnectedOnce}/standalone=${isStandaloneDedicatedPath}/stripe=${isStripeSensitivePage}/flag=${flagEffective}`)
            combos += 1
          }
        }
      }
    }
  }
  assert.equal(combos, 6 * 2 * 2 * 2 * 2)
  // Белот: резервният път (active-room-reconnect и безшумният) никога не се засяга — при нито една комбинация.
  for (const closeDecision of ['active-room-reconnect', 'active-room-silent-reconnect'] as const) {
    for (const flagEffective of [false, true]) {
      for (const isStripeSensitivePage of [false, true]) {
        assert.equal(decideFirstConnectCloseAction({ closeDecision, hasConnectedOnce: false, isStandaloneDedicatedPath: false, isStripeSensitivePage, flagEffective }), 'not-first-connect')
      }
    }
  }
})

// ─── [C1] T-FC2 цикъл ─────────────────────────────────────────────────────────
await check('[C1] T-FC2 флагът 1: един beginCycle, много неуспешни опита без reload, отваряне → onRecovered и endCycle точно веднъж', () => {
  const h = createHarness()
  assert.equal(h.lobbyClose(), true, 'първо неуспешно затваряне → латчнат цикъл (извикващият не вдига reload флага)')
  assert.equal(h.firstConnect.isCycleActive(), true)
  assert.equal(h.flags.counts.begin, 1)
  for (let i = 0; i < 5; i++) assert.equal(h.lobbyClose(), true)
  assert.equal(h.flags.counts.begin, 1, 'повторни неуспехи не започват нов цикъл')
  assert.equal(h.flags.counts.end, 0)
  assert.equal(h.firstConnect.onSocketOpened(), true)
  assert.equal(h.calls.recovered, 1)
  assert.equal(h.flags.counts.end, 1)
  assert.equal(h.firstConnect.isCycleActive(), false)
  // повторно отваряне/закъсняло повикване: идемпотентно
  assert.equal(h.firstConnect.onSocketOpened(), false)
  assert.equal(h.calls.recovered, 1)
  assert.equal(h.flags.counts.end, 1)
  // след първото свързване модулът не се ползва (hasConnectedOnce) и не започва нов цикъл
  assert.equal(h.lobbyClose(true), false)
  assert.equal(h.flags.counts.begin, 1)
  assert.equal(h.flags.store.hasPending(), false)
})

await check('[C1б] без неуспешно затваряне (нормално първо свързване) няма цикъл, няма beginCycle, няма onRecovered', () => {
  const h = createHarness()
  assert.equal(h.firstConnect.onSocketOpened(), false)
  assert.equal(h.flags.counts.begin, 0)
  assert.equal(h.flags.counts.end, 0)
  assert.equal(h.calls.recovered, 0)
  assert.equal(h.firstConnect.getDecision(), 'undecided')
})

// ─── [C2] флагът 0 ────────────────────────────────────────────────────────────
await check('[C2] T-FC2 флагът 0 → досегашният път: без цикъл и beginCycle; решението е на страница (включване по-късно не го сменя)', () => {
  const h = createHarness({})
  assert.equal(h.lobbyClose(), false)
  assert.equal(h.firstConnect.getDecision(), 'legacy')
  assert.equal(h.flags.counts.begin, 0)
  h.flags.set({ firstConnectNoReload: 100 }) // флагът се включва по време на legacy прекъсването
  assert.equal(h.flags.store.isEnabled('firstConnectNoReload'), true)
  assert.equal(h.lobbyClose(), false, 'същото прекъсване остава legacy (смесване на двата пътя е недопустимо)')
  assert.equal(h.flags.counts.begin, 0)
  assert.equal(h.firstConnect.onSocketOpened(), false)
  assert.equal(h.calls.recovered, 0, 'legacy: reload решава основният код при отваряне')
  assert.equal(h.firstConnect.retryClick(), 'ignored')
  h.firstConnect.onBrowserOnline()
  assert.deepEqual(h.calls.reconnectNow, [])
})

await check('[C2б] неизвестно/невалидно състояние на флагове (rev 0, без запомнено) → изключено (fail-closed)', () => {
  const h = createHarness(null)
  assert.equal(h.flags.store.isEnabled('firstConnectNoReload'), false)
  assert.equal(h.lobbyClose(), false)
  assert.equal(h.flags.counts.begin, 0)
})

// ─── [C3] T-FC3 изрични опити ─────────────────────────────────────────────────
await check('[C3] T-FC3 „Опитай отново“ = reconnectNow(user_retry), online = reconnectNow(online); ≥2 неуспешни изрични → reload веднъж', () => {
  const h = createHarness()
  h.lobbyClose()
  h.firstConnect.onBrowserOnline()
  assert.deepEqual(h.calls.reconnectNow, ['online'])
  assert.equal(h.firstConnect.getFailedRetries(), 0, 'online не е изричен опит')
  // Изричен опит №1 → неуспех
  assert.equal(h.firstConnect.retryClick(), 'reconnect')
  assert.deepEqual(h.calls.reconnectNow, ['online', 'user_retry'])
  assert.equal(h.firstConnect.isReloadOffered(), false)
  h.lobbyClose()
  assert.equal(h.firstConnect.getFailedRetries(), 1)
  // Автоматично неуспешно затваряне без изричен опит не се брои
  h.lobbyClose()
  assert.equal(h.firstConnect.getFailedRetries(), 1)
  // Изричен опит №2 → неуспех → предлага се reload
  assert.equal(h.firstConnect.retryClick(), 'reconnect')
  h.lobbyClose()
  assert.equal(h.firstConnect.getFailedRetries(), FIRST_CONNECT_RELOAD_AFTER_FAILED_RETRIES)
  assert.equal(h.firstConnect.isReloadOffered(), true)
  assert.equal(h.calls.reload, 0, 'reload не е автоматичен')
  assert.equal(h.firstConnect.retryClick(), 'reload')
  assert.equal(h.calls.reload, 1)
  assert.equal(h.calls.reconnectNow.filter((r) => r === 'user_retry').length, 2, 'при предложен reload няма още изричен опит')
  assert.equal(h.flags.counts.end, 0, 'цикълът се затваря от onReloadScheduled (след решение на ReloadGate), не от самия клик')
})

await check('[C3б] rate_limited/coalesced не се брои като започнат изричен опит; отварянето нулира броячите', () => {
  const h = createHarness({ firstConnectNoReload: 100 }, { reconnectResults: ['rate_limited', 'coalesced', 'started'] })
  h.lobbyClose()
  h.firstConnect.retryClick() // rate_limited
  h.lobbyClose()
  h.firstConnect.retryClick() // coalesced
  h.lobbyClose()
  assert.equal(h.firstConnect.getFailedRetries(), 0)
  h.firstConnect.retryClick() // started
  h.lobbyClose()
  assert.equal(h.firstConnect.getFailedRetries(), 1)
  assert.equal(h.firstConnect.onSocketOpened(), true)
  assert.equal(h.firstConnect.getFailedRetries(), 0)
  assert.equal(h.firstConnect.retryClick(), 'ignored', 'извън цикъл бутонът не прави нищо през модула')
})

// ─── [C4] T-FC4 kill switch ───────────────────────────────────────────────────
await check('[C4] T-FC4 kill switch: изключен по време на цикъла не го прекъсва; следващата страница е legacy', () => {
  const h = createHarness()
  h.lobbyClose()
  h.flags.set({}) // аварийно изключване (сървърът вече не го праща)
  assert.equal(h.flags.store.isEnabled('firstConnectNoReload'), true, 'латчната стойност важи до края на цикъла')
  assert.equal(h.firstConnect.isCycleActive(), true, 'цикълът в ход продължава (латчнат)')
  assert.equal(h.flags.store.hasPending(), true, 'промяната е „pending“ за следващия цикъл')
  assert.equal(h.lobbyClose(), true)
  assert.equal(h.flags.counts.begin, 1)
  assert.equal(h.firstConnect.onSocketOpened(), true)
  assert.equal(h.flags.counts.end, 1)
  assert.equal(h.flags.store.isEnabled('firstConnectNoReload'), false, 'след края на цикъла важи актуалната (изключена) стойност')
  // Следваща страница със същото състояние → legacy
  const next = createHarness(null, { flags: createFlagsHarness({}, { storage: h.flags.storage, clock: h.flags.clock }) })
  assert.equal(next.lobbyClose(), false)
  assert.equal(next.flags.counts.begin, 0)
})

// ─── [C5] cycleOwners ─────────────────────────────────────────────────────────
await check('[C5] cycleOwners: латчът се споделя с лобито — endCycle на магазина само когато и последният собственик приключи', () => {
  const h = createHarness({ firstConnectNoReload: 100, lobbyReconcile: 100 })
  const lobby = h.flags.owners.forOwner('lobby')
  lobby.beginCycle() // лоби цикъл е започнал преди първото неуспешно затваряне (гранично, но недопустимо да чупи латча)
  h.lobbyClose()
  assert.equal(h.flags.counts.begin, 2, 'всеки собственик вика beginCycle; магазинът го третира като един латч (no-op при втория)')
  assert.deepEqual(h.flags.owners.getActiveOwners().sort(), ['firstConnect', 'lobby'])
  h.firstConnect.onSocketOpened()
  assert.equal(h.flags.counts.end, 0, 'лобито още държи латча')
  assert.deepEqual(h.flags.owners.getActiveOwners(), ['lobby'])
  lobby.endCycle()
  assert.equal(h.flags.counts.end, 1)
  assert.deepEqual(h.flags.owners.getActiveOwners(), [])
})

// ─── [C6] всеки изход затваря точно веднъж ────────────────────────────────────
await check('[C6] изходи: планиран reload затваря цикъла веднъж и не позволява нов; повторните повиквания не удвояват endCycle', () => {
  const h = createHarness()
  h.lobbyClose()
  h.firstConnect.onReloadScheduled()
  h.firstConnect.onReloadScheduled()
  assert.equal(h.flags.counts.end, 1)
  assert.equal(h.firstConnect.isCycleActive(), false)
  assert.equal(h.lobbyClose(), false, 'страницата напуска: без нов цикъл')
  assert.equal(h.flags.counts.begin, 1)
  assert.equal(h.firstConnect.onSocketOpened(), false)
  assert.equal(h.calls.recovered, 0)
  assert.equal(h.flags.counts.end, 1)
  // Изключение във визуализацията/началното състояние не чупи затварянето на цикъла
  const flags = createFlagsHarness({ firstConnectNoReload: 100 })
  const fc = createFirstConnect({
    flags: flags.owners.forOwner('firstConnect'),
    reconnectNow: () => 'started',
    reload: () => {},
    isStripeSensitivePage: () => false,
    onRecovered: () => { throw new Error('boom') },
    onStateChanged: () => { throw new Error('ui') },
  })
  fc.handleFailedClose({ closeDecision: 'lobby-reconnect', hasConnectedOnce: false, isStandaloneDedicatedPath: false })
  assert.equal(fc.onSocketOpened(), true)
  assert.equal(flags.counts.end, 1)
})

// ─── [P1] сигнали ПРЕДИ първото затваряне ─────────────────────────────────────
await check('[P1] екран за недостъпност/`online` преди първото затваряне започват цикъла (флаг 1); disturbed само при екран/неуспех', () => {
  // екран (офлайн при boot / /health още преди сокета)
  const a = createHarness()
  assert.equal(a.engage('offline_screen'), true, 'цикълът започва още на екрана → /health OK не презарежда')
  assert.equal(a.firstConnect.isCycleActive(), true)
  assert.equal(a.flags.counts.begin, 1)
  assert.equal(a.engage('offline_screen'), true, 'повторен сигнал не започва нов цикъл')
  assert.equal(a.lobbyClose(), true, 'после затварянето продължава същия цикъл')
  assert.equal(a.flags.counts.begin, 1)
  assert.equal(a.firstConnect.onSocketOpened(), true)
  assert.deepEqual(a.calls.recoveredInfo, [{ disturbed: true }])
  assert.equal(a.flags.counts.end, 1)
  // `online` без екран и без неуспех: цикълът не пречупва нищо — нищо за довършване
  const b = createHarness()
  assert.equal(b.engage('online'), true)
  assert.equal(b.firstConnect.onSocketOpened(), true)
  assert.deepEqual(b.calls.recoveredInfo, [{ disturbed: false }])
  assert.equal(b.flags.counts.begin, 1)
  assert.equal(b.flags.counts.end, 1)
  // екран, после неуспех → disturbed; `online` и после неуспех също
  const c = createHarness()
  c.engage('online')
  c.lobbyClose()
  c.firstConnect.onSocketOpened()
  assert.deepEqual(c.calls.recoveredInfo, [{ disturbed: true }])
})

await check('[P1б] флагът 0 и всяка комбинация извън първо свързване → досегашният път; сигналът не започва цикъл', () => {
  const off = createHarness({})
  assert.equal(off.engage('offline_screen'), false)
  assert.equal(off.engage('online'), false)
  assert.equal(off.firstConnect.getDecision(), 'legacy', 'решението е веднъж на страница')
  assert.equal(off.flags.counts.begin, 0)
  assert.equal(off.firstConnect.onSocketOpened(), false)
  assert.equal(off.calls.recovered, 0)
  // Белот и всичко различно от lobby-reconnect: никога
  for (const closeDecision of CLOSE_DECISIONS.filter((d) => d !== 'lobby-reconnect')) {
    const h = createHarness()
    assert.equal(h.engage('offline_screen', closeDecision), false, closeDecision)
    assert.equal(h.engage('online', closeDecision), false, closeDecision)
    assert.equal(h.flags.counts.begin, 0, closeDecision)
  }
  // след първото свързване модулът не се ползва
  const connected = createHarness()
  assert.equal(connected.engage('offline_screen', 'lobby-reconnect', true), false)
  assert.equal(connected.flags.counts.begin, 0)
  // включване на флага по време на legacy екрана не сменя пътя (без смесване)
  const late = createHarness({})
  late.engage('offline_screen')
  late.flags.set({ firstConnectNoReload: 100 })
  assert.equal(late.lobbyClose(), false)
  assert.equal(late.flags.counts.begin, 0)
})

// ─── [S1] Stripe ───────────────────────────────────────────────────────────────
await check('[S1] връщане от Stripe / чакаща поръчка → досегашният защитен път (без цикъл), за всеки сигнал; изключение в проверката → защитен път', () => {
  const h = createHarness({ firstConnectNoReload: 100 }, { stripeSensitive: true })
  assert.equal(h.engage('offline_screen'), false)
  assert.equal(h.engage('online'), false)
  assert.equal(h.lobbyClose(), false)
  assert.equal(h.flags.counts.begin, 0)
  assert.equal(h.firstConnect.isCycleActive(), false)
  assert.equal(h.firstConnect.onSocketOpened(), false)
  assert.equal(h.calls.recovered, 0, 'reload решава основният код при отваряне, както досега')
  assert.equal(h.firstConnect.retryClick(), 'ignored')
  // изключение при четене на състоянието (напр. още неинициализирана променлива) → fail-closed
  const flags = createFlagsHarness({ firstConnectNoReload: 100 })
  const fc = createFirstConnect({
    flags: flags.owners.forOwner('firstConnect'),
    reconnectNow: () => 'started',
    reload: () => {},
    isStripeSensitivePage: () => { throw new ReferenceError('not initialised') },
    onRecovered: () => {},
  })
  assert.equal(fc.handleFailedClose({ closeDecision: 'lobby-reconnect', hasConnectedOnce: false, isStandaloneDedicatedPath: false }), false)
  assert.equal(flags.counts.begin, 0)
  // обикновена страница със същия флаг → цикъл
  assert.equal(createHarness().lobbyClose(), true)
})

// ─── [F1] netFlags „последно известно“ ────────────────────────────────────────
await check('[F1] netFlags: преди първото `connected` важи запомненото само за firstConnectNoReload; срок/повреда/kill/override', () => {
  const first = createFlagsHarness({ firstConnectNoReload: 100, ludoCtx: 100, lobbyReconcile: 100 })
  assert.ok(first.storage.map.has(NET_FLAGS_LAST_KNOWN_KEY), 'авторитетното състояние се запомня')
  const saved = JSON.parse(first.storage.map.get(NET_FLAGS_LAST_KNOWN_KEY)!)
  assert.deepEqual(saved.flags, { firstConnectNoReload: 100 }, 'само флагът за първоначално свързване; без други флагове')

  // Нова страница (сървърът е недостъпен): запомненото важи само за този флаг
  const page = createFlagsHarness(null, { storage: first.storage, clock: first.clock })
  assert.equal(page.store.isEnabled('firstConnectNoReload'), true)
  assert.equal(page.store.isEnabled('ludoCtx'), false, 'останалите остават fail-closed до `connected`')
  assert.equal(page.store.isEnabled('lobbyReconcile'), false)
  assert.equal(page.store.getPercent('firstConnectNoReload'), 100)
  // Латчът на цикъла взема запомнената стойност
  page.store.beginCycle(); assert.equal(page.store.isEnabled('firstConnectNoReload'), true); page.store.endCycle()

  // Срок
  const expired = createFlagsHarness(null, { storage: first.storage, clock: { now: first.clock.now + NET_FLAGS_LAST_KNOWN_TTL_MS + 1 } })
  assert.equal(expired.store.isEnabled('firstConnectNoReload'), false, 'извън срока → изключено')
  const edge = createFlagsHarness(null, { storage: first.storage, clock: { now: first.clock.now + NET_FLAGS_LAST_KNOWN_TTL_MS } })
  assert.equal(edge.store.isEnabled('firstConnectNoReload'), true)
  // Часовник назад (age < 0) → невалидно
  const backwards = createFlagsHarness(null, { storage: first.storage, clock: { now: first.clock.now - 60_000 } })
  assert.equal(backwards.store.isEnabled('firstConnectNoReload'), false)

  // Повреда / чужди стойности
  for (const raw of ['not json', '[]', '{"at":"x","flags":{}}', `{"at":${first.clock.now},"flags":{"firstConnectNoReload":150}}`, `{"at":${first.clock.now},"flags":{"firstConnectNoReload":0.5}}`, `{"at":${first.clock.now},"flags":{"firstConnectNoReload":"100"}}`, `{"at":${first.clock.now}}`]) {
    const broken = createFlagsHarness(null, { storage: createStorage({ [NET_FLAGS_LAST_KNOWN_KEY]: raw }), clock: first.clock })
    assert.equal(broken.store.isEnabled('firstConnectNoReload'), false, raw)
  }

  // Първото авторитетно състояние замества запомненото (kill switch) и обновява записа
  page.set({})
  assert.equal(page.store.isEnabled('firstConnectNoReload'), false)
  assert.deepEqual(JSON.parse(first.storage.map.get(NET_FLAGS_LAST_KNOWN_KEY)!).flags, {})
  const afterKill = createFlagsHarness(null, { storage: first.storage, clock: first.clock })
  assert.equal(afterKill.store.isEnabled('firstConnectNoReload'), false, 'следващата страница след kill switch е legacy')

  // Live съобщение върху запомненото състояние (rev 0 → всяко rev > 0 е прието)
  const live = createFlagsHarness(null, { storage: createStorage({ [NET_FLAGS_LAST_KNOWN_KEY]: JSON.stringify({ at: first.clock.now, flags: { firstConnectNoReload: 100 } }) }), clock: first.clock })
  assert.equal(live.store.applyLive({ type: 'net_flags', rev: 1, flags: {} }), true)
  assert.equal(live.store.isEnabled('firstConnectNoReload'), false)
})

await check('[F1б] override не заобикаля сървъра: 0 винаги изключва; 1 включва само при запомнен процент > 0; без запомнено → изключено', () => {
  const stamp = 1_700_000_000_000
  const lastKnown = JSON.stringify({ at: stamp, flags: { firstConnectNoReload: 5 } })
  const withBucket = (bucket: string, override?: string, last: string | null = lastKnown) => createFlagsHarness(null, {
    storage: createStorage({
      'pika.net.bucket': bucket,
      ...(override !== undefined ? { [NET_OVERRIDE_STORAGE_KEY]: override } : {}),
      ...(last !== null ? { [NET_FLAGS_LAST_KNOWN_KEY]: last } : {}),
    }),
    clock: { now: stamp },
  }).store
  assert.equal(withBucket('3').isEnabled('firstConnectNoReload'), true, 'bucket 3 < 5%')
  assert.equal(withBucket('50').isEnabled('firstConnectNoReload'), false, 'bucket 50 ≥ 5%')
  assert.equal(withBucket('3', '{"firstConnectNoReload":0}').isEnabled('firstConnectNoReload'), false, 'override=0 изключва')
  assert.equal(withBucket('50', '{"firstConnectNoReload":1}').isEnabled('firstConnectNoReload'), true, 'override=1 включва в рамките на запомнен процент > 0')
  assert.equal(withBucket('50', '{"firstConnectNoReload":1}', null).isEnabled('firstConnectNoReload'), false, 'без запомнено състояние override не включва нищо')
})

await check('[F2] запис само при промяна или след обновяването (без запис на всяко `connected`)', () => {
  const h = createFlagsHarness({ firstConnectNoReload: 100 })
  assert.equal(h.storage.writes.length, 1)
  h.set({ firstConnectNoReload: 100 })
  h.set({ firstConnectNoReload: 100, ludoCtx: 5 }) // други флагове не променят записаното
  assert.equal(h.storage.writes.length, 1, 'същата стойност → без нов запис')
  h.clock.now += NET_FLAGS_LAST_KNOWN_REFRESH_MS + 1
  h.set({ firstConnectNoReload: 100 })
  assert.equal(h.storage.writes.length, 2, 'обновяване на срока')
  h.set({ firstConnectNoReload: 25 })
  assert.equal(h.storage.writes.length, 3, 'промяна → запис')
  // Недостъпно хранилище: без изключение, флагът работи в паметта
  const store = createNetFlagsStore({ getStorage: () => ({ getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }) })
  store.applyConnected({ rev: 1, flags: { firstConnectNoReload: 100 } })
  assert.equal(store.getPercent('firstConnectNoReload'), 100)
})

await check('[F3] срок 30 мин (обновяване 5 мин < срок); запомненото НЕ отменя авторитетно получените нулеви флагове', () => {
  assert.equal(NET_FLAGS_LAST_KNOWN_TTL_MS, 30 * 60_000)
  assert.ok(NET_FLAGS_LAST_KNOWN_REFRESH_MS < NET_FLAGS_LAST_KNOWN_TTL_MS, 'стабилен флаг не изтича между записите')
  const clock = { now: 1_700_000_000_000 }
  const first = createFlagsHarness({ firstConnectNoReload: 100 }, { clock })
  const fresh = (offset: number) => createFlagsHarness(null, { storage: first.storage, clock: { now: clock.now + offset } }).store.isEnabled('firstConnectNoReload')
  assert.equal(fresh(29 * 60_000), true, '29 мин → още важи')
  assert.equal(fresh(30 * 60_000), true, 'точно 30 мин → още важи')
  assert.equal(fresh(30 * 60_000 + 1), false, 'над 30 мин → изключено')
  assert.equal(fresh(6 * 60 * 60_000), false, 'старият 6-часов срок вече не важи')

  // Авторитетно получена нула (`connected` без флага) замества запомненото 100 веднага и завинаги за страницата
  const page = createFlagsHarness(null, { storage: first.storage, clock })
  assert.equal(page.store.isEnabled('firstConnectNoReload'), true, '(setup) преди `connected` важи запомненото')
  page.store.applyConnected({ rev: 7, flags: {} })
  assert.equal(page.store.isEnabled('firstConnectNoReload'), false, 'авторитетна нула > запомнено')
  assert.equal(page.store.getPercent('firstConnectNoReload'), 0)
  page.store.applyConnected(undefined) // `connected` без netFlags (нищо включено) също е авторитетно
  assert.equal(page.store.isEnabled('firstConnectNoReload'), false)
  page.store.applyLive({ type: 'net_flags', rev: 8, flags: {} })
  assert.equal(page.store.isEnabled('firstConnectNoReload'), false)
  assert.deepEqual(JSON.parse(first.storage.map.get(NET_FLAGS_LAST_KNOWN_KEY)!).flags, {}, 'записът е обновен с нулата')
  assert.equal(createFlagsHarness(null, { storage: first.storage, clock }).store.isEnabled('firstConnectNoReload'), false, 'следващата страница не вижда стария процент')

  // Live нула върху запомненото 100 (преди `connected`), включително след латч на цикъл
  const live = createFlagsHarness(null, { storage: createStorage({ [NET_FLAGS_LAST_KNOWN_KEY]: JSON.stringify({ at: clock.now, flags: { firstConnectNoReload: 100 } }) }), clock })
  live.store.beginCycle()
  assert.equal(live.store.isEnabled('firstConnectNoReload'), true, 'латчнат цикъл (запомнено)')
  live.store.applyLive({ type: 'net_flags', rev: 1, flags: {} })
  assert.equal(live.store.isEnabled('firstConnectNoReload'), true, 'цикълът в ход не се прекъсва')
  live.store.endCycle()
  assert.equal(live.store.isEnabled('firstConnectNoReload'), false, 'следващият цикъл — нулата от сървъра')

  // Записът на нулата пропада (квота) → старият запис с по-висок процент се премахва, не оцелява
  const map = new Map<string, string>([['pika.net.bucket', '0'], [NET_FLAGS_LAST_KNOWN_KEY, JSON.stringify({ at: clock.now, flags: { firstConnectNoReload: 100 } })]])
  const removed: string[] = []
  const quota = createNetFlagsStore({
    getStorage: () => ({
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => { if (k === NET_FLAGS_LAST_KNOWN_KEY) throw new Error('QuotaExceededError'); map.set(k, v) },
      removeItem: (k) => { removed.push(k); map.delete(k) },
    }),
    now: () => clock.now,
  })
  assert.equal(quota.isEnabled('firstConnectNoReload'), true, '(setup) запомнено 100')
  quota.applyConnected({ rev: 3, flags: {} })
  assert.equal(quota.isEnabled('firstConnectNoReload'), false)
  assert.deepEqual(removed, [NET_FLAGS_LAST_KNOWN_KEY], 'неуспешен запис на нулата → премахване')
  assert.equal(createNetFlagsStore({ getStorage: () => ({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v) } }), now: () => clock.now }).isEnabled('firstConnectNoReload'), false)
  // и ако премахването не е налично/пропадне — без изключение
  const noRemove = createNetFlagsStore({ getStorage: () => ({ getItem: () => JSON.stringify({ at: clock.now, flags: { firstConnectNoReload: 100 } }), setItem: () => { throw new Error('q') }, removeItem: () => { throw new Error('r') } }), now: () => clock.now })
  noRemove.applyConnected({ rev: 1, flags: {} })
  assert.equal(noRemove.isEnabled('firstConnectNoReload'), false, 'в паметта авторитетната нула важи')
})

// ─── [M1] T-FC5 статични проверки ─────────────────────────────────────────────
function source(rel: string): string {
  return readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n')
}
await check('[M1] T-FC5 статично: Белот резервният път непроменен; решението само при lobby-reconnect преди първото свързване; един boot', () => {
  const main = source('src/main.ts')
  assert.match(main, /firstConnectRef = createFirstConnect\(\{\n {2}flags: cycleOwners\.forOwner\('firstConnect'\),/)
  assert.match(main, /reconnectNow: \(reason\) => netRecovery\.transport\.reconnectNow\(reason\),\n {2}\/\/[^\n]*\n {2}reload: \(\) => forceOfflineLobbyReload\('user_confirmed'\),/)

  // onClose: решението е СЛЕД лоби soft пътя и ПРЕДИ целия екран; подава closeDecision и hasGameServerConnectedOnce
  const onClose = main.slice(main.indexOf("  onClose: () => {\n    // Гласов чат"), main.indexOf('  onError: () => {'))
  assert.ok(onClose.length > 500)
  const softAt = onClose.indexOf("if (closeDecision === 'lobby-reconnect' && isLobbySoftReconnectEligible())")
  const decideAt = onClose.indexOf('firstConnectRef?.handleFailedClose({')
  const overlayAt = onClose.indexOf('showOfflineConnectionOverlay()', decideAt)
  assert.ok(softAt > 0 && decideAt > softAt && overlayAt > decideAt, 'ред: lobby soft → решение за първо свързване → цял екран')
  assert.match(onClose, /handleFailedClose\(\{\n {6}closeDecision,\n {6}hasConnectedOnce: hasGameServerConnectedOnce,\n {6}isStandaloneDedicatedPath: _isStandaloneDedicatedPath,\n {4}\}\) === true/)

  // Белот: active-room-reconnect клонът е точно както преди и не споменава новия модул
  const belotBranch = onClose.slice(onClose.indexOf("if (closeDecision === 'active-room-reconnect') {"), onClose.indexOf("if (!firstConnectNoReload) shouldReloadLobbyOnReconnect = true"))
  assert.equal(
    belotBranch.replace(/\s+/g, ' ').trim(),
    "if (closeDecision === 'active-room-reconnect') { shouldReloadLobbyOnReconnect = true pwaIsReconnectingActiveRoom = true activeRoom.setConnectionState(false, SERVER_RESTART_WAIT_MESSAGE) scheduleServerReconnect() return }",
  )
  assert.ok(!/firstConnect/.test(belotBranch))
  // Единственото условно вдигане на флага в опашката на onClose
  assert.equal((onClose.match(/shouldReloadLobbyOnReconnect = true/g) ?? []).length, 2, 'Белот (безусловно) + опашката (само без цикъл)')
  assert.match(onClose, /if \(!firstConnectNoReload\) shouldReloadLobbyOnReconnect = true\n {4}if \(!_isStandaloneDedicatedPath\) \{\n {6}lobby\.setConnected\(false\)\n {6}scheduleServerReconnect\(\)/)

  // Пътищата за reload: само в цикъл се пропускат; иначе досегашният код е на мястото си
  assert.match(main, /firstConnectRef\?\.onReloadScheduled\(\) \/\/ S1В-3/)
  const overlayShow = main.slice(main.indexOf('function showOfflineOverlay(): void {'), main.indexOf('showOfflineConnectionOverlay = showOfflineOverlay'))
  assert.ok(overlayShow.indexOf("engageFirstConnect('offline_screen')") > 0 && overlayShow.indexOf("engageFirstConnect('offline_screen')") < overlayShow.indexOf('shouldReloadLobbyOnReconnect = true'), 'екранът започва цикъла ПРЕДИ да вдигне reload флага')
  assert.match(overlayShow, /&& !firstConnectNoReload\) \{\n {6}shouldReloadLobbyOnReconnect = true/)
  const health = main.slice(main.indexOf('function handleHealthResult(ok: boolean): void {'), main.indexOf('async function checkNetworkHealth()'))
  assert.ok(health.indexOf('firstConnectRef?.isCycleActive() === true') > 0 && health.indexOf('firstConnectRef?.isCycleActive() === true') < health.indexOf("forceOfflineLobbyReload('health')"), 'health: цикълът излиза преди reload via=health')
  assert.match(health, /if \(!client\.isConnected\(\) && client\.getConnectionInfo\(\)\.epoch > 0\) scheduleServerReconnect\(\)\n {8}return/)
  const hard = main.slice(main.indexOf('function hardReload(via: OfflineReloadVia): void {'), main.indexOf('// \'offline\': в лоби контекст'))
  assert.ok(hard.indexOf('firstConnectRef.retryClick()') > 0 && hard.indexOf('firstConnectRef.retryClick()') < hard.indexOf('forceOfflineLobbyReload(via)'))
  assert.match(hard, /if \(via === 'retry' && firstConnectRef\?\.isCycleActive\(\) === true\)/)
  const online = main.slice(main.indexOf('function handleBrowserOnline(): void {'), main.indexOf("hardReload('online')"))
  assert.ok(online.indexOf("engageFirstConnect('online')") > 0 && online.indexOf("engageFirstConnect('online')") < online.indexOf('const outageContext'), 'online: сигналът започва цикъла преди досегашните клонове')
  assert.match(online, /if \(client\.getConnectionInfo\(\)\.epoch > 0\) firstConnectRef\?\.onBrowserOnline\(\)/)
  // сигналите преди първото затваряне: същото решение като при затваряне (closeDecision от същите входове), без Белот/зрители
  const engageFn = main.slice(main.indexOf('function engageFirstConnect('), main.indexOf('async function completeFirstConnectInit('))
  assert.match(engageFn, /if \(hasGameServerConnectedOnce\) return firstConnectRef\.isCycleActive\(\)/)
  assert.match(engageFn, /closeDecision: decideSocketCloseAction\(\{\n {6}isBelotSpectatorSessionActive: isBelotSpectatorSessionActive\(\),\n {6}hasActiveSvaraMatch: isSvaraReconnectContext\(\),\n {6}hasActiveRoom: activeRoom\.hasActiveRoom\(\),\n {6}isZombieBidReconnectInFlight,\n {6}hasActiveLudoMatch: isLudoRecoveryContext\(\),\n {4}\}\),/)
  // Stripe: защитният път е изрично свързан; boot обработката на плащането/поръчката е непроменена и не се повтаря от новия код
  assert.match(main, /isStripeSensitivePage: \(\) => isStripePaymentReturn \|\| getPendingProfileCustomizationCheckout\(\) !== null,/)
  assert.equal((main.match(/void handleStripePaymentSuccessReturn\(stripeReturnCheckoutSessionId\)/g) ?? []).length, 1, 'единственото извикване е boot')
  assert.equal((main.match(/rememberPendingProfileCustomizationCheckout\(stripeReturnCheckoutSessionId\)/g) ?? []).length, 1)
  const initFn = main.slice(main.indexOf('async function completeFirstConnectInit('), main.indexOf('function isLobbyContextNow(): boolean'))
  assert.ok(!/Stripe|stripe|Customization|handleStripe|payment/.test(initFn), 'началното състояние не пипа плащания/поръчки (без двойна обработка)')
  // Решението при отваряне е непроменено: reload `via=ws` остава за legacy (флагът за reload е вдигнат само без цикъл)
  assert.match(main, /\} else if \(openDecision === 'forced-lobby-reload'\) \{\n {6}forceOfflineLobbyReload\('ws'\)\n {6}return/)

  // Boot: ЕДНО свързване и едно извикване на началните заявки; новият код не извиква boot отново и не създава втори сокет
  assert.equal((main.match(/void loadGuestTrialStatus\(\)\.finally\(\(\) => \{/g) ?? []).length, 1)
  assert.equal((main.match(/void loadAuthSession\(\)\.then\(\(\) => \{/g) ?? []).length, 1)
  const bootFinally = main.slice(main.indexOf('void loadGuestTrialStatus().finally(() => {'))
  assert.match(bootFinally.slice(0, 420), /pwaBootstrapGuestStatusLoaded = true\n {2}requestPwaUpdateApplyAttempt\(\)\n {2}client\.connect\(\)\n {2}connectionSupervisor\?\.noteBootConnectStarted\(\)[^\n]*\n\}\)/)
  const firstConnectCode = main.slice(main.indexOf('function onFirstConnectRecovered(): void {'), main.indexOf('async function completeFirstConnectInit('))
  assert.ok(!/client\.connect\(|new WebSocket|navigateInitialPath|loadGuestTrialStatus\(\)\.finally/.test(firstConnectCode))
  // Началното състояние: само по `connected`, само ако е чакащо; едно извикване (+ дефиницията)
  assert.equal((main.match(/completeFirstConnectInit\(/g) ?? []).length, 2)
  assert.match(main, /if \(firstConnectInitPending\) \{\n {8}firstConnectInitPending = false\n/)
  const init = main.slice(main.indexOf('async function completeFirstConnectInit('), main.indexOf('function isLobbyContextNow(): boolean'))
  assert.match(init, /if \(firstConnectInitRunning\) return\n/)
  assert.match(init, /netRecovery\.transport\.epoch\(\) !== epoch \|\| !client\.isConnected\(\)/)
  assert.match(init, /activeRoom\.hasActiveRoom\(\) \|\| isLudoRecoveryContext\(\) \|\| isSvaraReconnectContext\(\)/)
  assert.equal((init.match(/refreshGameServerConnectionForAuth\(\)/g) ?? []).length, 1, 'най-много едно тихо ново свързване')
})

await check('[M1б] новият модул: без таймери/навигация/DOM/импорти от игри; netFlags модулът не борави със сокети', () => {
  const text = source('src/app/network/reconnect/firstConnect.ts').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.ok(!/setInterval|setTimeout|clearTimeout|location\.|window\.|document\./.test(text), 'без таймери/навигация/DOM')
  assert.ok(!/\b(WebSocket|connect\(|abortConnecting)\b/.test(text), 'без сокети — само през TransportControl (зависимост)')
  const imports = [...source('src/app/network/reconnect/firstConnect.ts').matchAll(/^import .*from '(.+)'/gm)].map((m) => m[1]!)
  for (const spec of imports) assert.ok(!/ludo|svara|belot|activeRoom|lobby\/|domino/i.test(spec), `импорт ${spec}`)
})

console.log(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed === 0 ? 0 : 1)

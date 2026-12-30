/**
 * checkDominoTurnClock — първата стойност на брояча при начало на ход в Домино спрямо срока на сървъра и калибрирането на сървърния часовник (чиста проверка: без браузър, без мрежа). Само целеви проверки.
 *
 *  [1] Причината: срокът е абсолютно СЪРВЪРНО време, а часовникът на клиента се попълва само от Белот/Свара — в Домино отместването е 0; часовник, изостанал с 2,7 s, показва ход от 5 s като 8 (а от 10 s — като 13)
 *  [2] Калибриране с ping → pong: пробата `pong.timestamp − получаване` (същата семантика като останалите проби) връща показанието до времето за ход (най-малката латентност определя оценката)
 *  [3] Планировчикът (serverClockSync.ts): куп пингове при старт, периодично, спиране, идемпотентен старт; грешка при пращане не прекъсва нищо
 *  [4] Свързване: `pong` се записва като проба в createGameServerClient; полето на Домино стартира/спира калибрирането при отваряне/затваряне; main.ts го подава
 *  [5] Срокът не е пипан: сървърният двигател не е променян, клиентът не нулира таймера (броячът пак е `deadlineAt − сървърно време`)
 *
 * Пускане (от корена): npm run check:domino-turn-clock
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServerClock } from '../src/app/network/serverClock'
import { CLOCK_SYNC_BURST_DELAYS_MS, CLOCK_SYNC_PERIOD_MS, createServerClockSync } from '../src/app/network/serverClockSync'
import { computeDominoTimer, formatDominoClock } from '../src/app/games/domino/board/dominoBoardModel'
import type { DominoBoardView } from '../src/app/games/domino/board/dominoBoardTypes'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = (...parts: string[]): string => readFileSync(join(root, ...parts), 'utf8').replace(/\r\n/g, '\n')
let passed = 0
let failed = 0
function check(label: string, fn: () => void): void {
  try { fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

/** Изглед само с времето на хода (computeDominoTimer чете само `timing` и `phase`). */
const turnView = (startedAt: number, turnSeconds: number): DominoBoardView => ({ phase: 'round-active', timing: { kind: 'human-turn', roundNo: 1, turnSeq: 1, playerId: 'me', startedAt, deadlineAt: startedAt + turnSeconds * 1000 } } as unknown as DominoBoardView)
const SERVER_T0 = 1_800_000_000_000
/** Какво показва брояча в мига `latencyMs` след началото на хода, когато часовникът на клиента е с `skewMs` спрямо сървъра (отрицателно = изостава). */
function shownAfter(clock: ReturnType<typeof createServerClock>, skewMs: number, turnSeconds: number, latencyMs: number): string {
  const timer = computeDominoTimer(turnView(SERVER_T0, turnSeconds), clock.getServerNow(SERVER_T0 + latencyMs + skewMs))
  assert.equal(timer.kind, 'turn')
  return formatDominoClock(timer.kind === 'turn' ? timer.remainingMs : 0)
}

check('[1] причината: без проби часовникът е 0 → грешката на часовника на устройството се добавя към броя (−2,7 s: 5 s → 8, 10 s → 13)', () => {
  const uncalibrated = createServerClock()
  assert.equal(uncalibrated.getOffsetMs(), 0, 'без проби отместването е 0 — както в сесия само с Домино')
  assert.equal(shownAfter(uncalibrated, -2716, 5, 60), '00:08', '5 s → 8')
  assert.equal(shownAfter(uncalibrated, -2716, 10, 60), '00:13', '10 s → 13 (над времето за ход)')
  assert.equal(shownAfter(uncalibrated, -2716, 5, 600), '00:08', 'и 0,6 s по-късно още е 8')
  assert.equal(shownAfter(uncalibrated, -2716, 5, 800), '00:07', 'а след още малко — 7: „понякога 7, друг път 8“')
  assert.equal(shownAfter(uncalibrated, 0, 5, 60), '00:05', 'с точен часовник — 5')
})

check('[2] калибриране с pong: показанието е времето за ход при всяко отместване на часовника (±2,7 s) и всяко време за ход', () => {
  for (const skew of [-2716, -400, 0, 900, 2716]) {
    for (const seconds of [5, 10, 15, 20, 30]) {
      const clock = createServerClock()
      // Три пинга (на куп) с различна латентност на пътя сървър → клиент; пробата е pong.timestamp − получаване = (сървър − клиент) − латентност.
      for (const oneWayMs of [90, 35, 60]) {
        const serverStamp = SERVER_T0 - 50_000
        const receivedAt = serverStamp + oneWayMs + skew
        clock.recordServerNowSample(serverStamp, receivedAt)
      }
      const shown = shownAfter(clock, skew, seconds, 70)
      assert.equal(shown, `00:${String(seconds).padStart(2, '0')}`, `skew ${skew} ms, ${seconds} s → ${shown}`)
    }
  }
  const clock = createServerClock()
  clock.recordServerNowSample(SERVER_T0, SERVER_T0 + 40 - 2716)
  assert.ok(Math.abs(clock.getOffsetMs() - (2716 - 40)) < 1, 'оценката е истинското отместване минус най-малката латентност (никога по-голяма от истинското)')
})

check('[3] планировчикът: куп пингове (0/300/900 ms) при старт, после на 30 s; стоп ги спира; повторен старт е без ефект; грешка не прекъсва', () => {
  let now = 0
  const timeouts: Array<{ id: number; at: number; handler: () => void }> = []
  const intervals: Array<{ id: number; every: number; next: number; handler: () => void }> = []
  let nextId = 1
  const pings: number[] = []
  const sync = createServerClockSync({
    sendPing: () => { pings.push(now) },
    setTimeout: (handler, ms) => { const id = nextId++; timeouts.push({ id, at: now + ms, handler }); return id },
    clearTimeout: (id) => { const index = timeouts.findIndex((item) => item.id === id); if (index >= 0) timeouts.splice(index, 1) },
    setInterval: (handler, ms) => { const id = nextId++; intervals.push({ id, every: ms, next: now + ms, handler }); return id },
    clearInterval: (id) => { const index = intervals.findIndex((item) => item.id === id); if (index >= 0) intervals.splice(index, 1) },
  })
  const advance = (to: number): void => {
    while (true) {
      const due = [...timeouts.map((item) => ({ at: item.at, run: () => { timeouts.splice(timeouts.indexOf(item), 1); item.handler() } })), ...intervals.map((item) => ({ at: item.next, run: () => { item.next += item.every; item.handler() } }))].filter((item) => item.at <= to).sort((a, b) => a.at - b.at)[0]
      if (due === undefined) break
      now = due.at
      due.run()
    }
    now = to
  }
  assert.deepEqual([...CLOCK_SYNC_BURST_DELAYS_MS], [0, 300, 900])
  assert.equal(CLOCK_SYNC_PERIOD_MS, 30_000)
  sync.start()
  sync.start()
  assert.equal(sync.isRunning(), true)
  assert.deepEqual(pings, [0], 'първият пинг е веднага (и само веднъж при двойно извикване)')
  advance(1000)
  assert.deepEqual(pings, [0, 300, 900], 'още два пинга на куп')
  advance(30_000)
  assert.deepEqual(pings, [0, 300, 900, 30_000], 'периодично на 30 s')
  sync.stop()
  assert.equal(sync.isRunning(), false)
  advance(120_000)
  assert.equal(pings.length, 4, 'след стоп няма пингове')
  // Стоп по средата на купа: чакащите пингове се отменят.
  pings.length = 0
  now = 200_000
  sync.start()
  advance(200_100)
  sync.stop()
  advance(300_000)
  assert.deepEqual(pings, [200_000], 'стоп преди 300 ms отменя останалите от купа')
  // Грешка при пращане (няма връзка) не прекъсва планировчика.
  const failing = createServerClockSync({ sendPing: () => { throw new Error('no socket') }, setTimeout: () => 1, clearTimeout: () => undefined, setInterval: () => 2, clearInterval: () => undefined })
  failing.start()
  assert.equal(failing.isRunning(), true)
  failing.stop()
})

check('[4] свързване: pong → проба на общия часовник; полето на Домино стартира/спира калибрирането; main.ts го подава', () => {
  const client = source('src', 'app', 'network', 'createGameServerClient.ts')
  assert.ok(/if \(message\.type === 'pong'\) \{\s*sharedServerClock\.recordServerNowSample\(message\.timestamp, receivedAt\)\s*\}/.test(client), 'pong се записва като проба с момента на получаване (преди буфериране/рисуване)')
  const screen = source('src', 'app', 'games', 'domino', 'board', 'createDominoMatchScreen.ts')
  assert.ok(screen.includes('startClockSync?: () => () => void'), 'зависимостта е по избор (липсва → поведението е както досега)')
  assert.ok(/ticker = setInterval\(updateTimers, 250\)\n\s*try \{ stopClockSync = deps\.startClockSync\?\.\(\) \?\? null \}/.test(screen), 'калибрирането тръгва при отварянето на полето')
  assert.ok(/if \(stopClockSync !== null\) \{ try \{ stopClockSync\(\) \}/.test(screen), 'и се спира при затварянето му')
  const main = source('src', 'main.ts')
  assert.ok(main.includes("import { createServerClockSync } from './app/network/serverClockSync'"), 'main.ts го ползва')
  assert.ok(main.includes('const dominoClockSync = createServerClockSync({ sendPing: () => { if (client.isConnected()) client.ping() } })'), 'пингът се праща само при отворен сокет')
  // Калибрирането е общо за полето на участника и за зрителското поле (броене на ползвателите): тръгва при първия, спира при последния.
  assert.ok(/function acquireDominoClock\(\): \(\) => void \{\s*if \(dominoClockUsers === 0\) dominoClockSync\.start\(\)/.test(main), 'тръгва при първия ползвател')
  assert.ok(/if \(dominoClockUsers === 0\) dominoClockSync\.stop\(\)/.test(main), 'спира при последния ползвател')
  assert.ok((main.match(/startClockSync: acquireDominoClock,/g) ?? []).length === 2, 'подава се и на полето на участника, и на зрителското поле')
})

check('[5] срокът и таймерът не са пипани: сървърният двигател/таймингът са непроменени; броячът е пак „срок − сървърно време“, без нулиране на клиентския таймер', () => {
  const screen = source('src', 'app', 'games', 'domino', 'board', 'createDominoMatchScreen.ts')
  assert.ok(screen.includes('const remaining = Math.max(0, deadline - now)'), 'updateTimers: остава = срок − сървърно „сега“')
  assert.ok(screen.includes('const now = deps.getServerNow()'), 'сървърното „сега“ идва от общия часовник')
  const timing = source('server', 'src', 'games', 'domino', 'engine', 'dominoMatchTiming.ts')
  assert.ok(timing.includes('deadlineAt: now + dominoTurnWindowMs(turnSeconds, mustDraw)'), 'срокът на хода на сървъра е непроменен')
  assert.ok(timing.includes('export const DOMINO_DRAW_SECONDS = 30'), 'отделният срок за теглене е 30 s')
})

console.log(`\nDomino turn clock (checkDominoTurnClock): ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

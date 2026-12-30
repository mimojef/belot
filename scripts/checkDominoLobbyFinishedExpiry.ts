/**
 * checkDominoLobbyFinishedExpiry — приключилите мачове в лобито на „Домино“ излизат САМИ от списъка и от брояча след 2 часа, без презареждане и без нов push от сървъра (чист преглед, без браузър).
 * Реалното поведение в браузър (таймер + прерисуване) е в checkDominoLobbyGamesVisualDrive.cjs.
 *
 *   [1] чистата логика: срок спрямо сървърното „сега“ (не спрямо часовника на клиента); граница включена (като `finished_at ≥ сега − 2 ч` на сървъра); мач без край няма срок
 *   [2] подредба: най-близкият още видим мач определя таймера; след изтичане следващият; вече изтекъл при получаване не се показва; големи срокове се насрочват на части
 *   [3] симулация на отворено лоби: списък с 3 мача → броячът пада 3 → 2 → 1 → 0 в точните моменти; нов push заменя сроковете
 *   [4] контролерът: броячът и картите са от филтрирания списък; таймерът се насрочва при списък и се чисти при унищожаване; собствена чакалня не се прекъсва
 *
 * Пускане (от корена): npm run check:domino-lobby-finished-expiry
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DOMINO_FINISHED_VISIBILITY_MS, DOMINO_MAX_TIMER_MS, computeFinishedDeadlines, filterVisibleFinished, nextFinishedExpiryDelayMs } from '../src/app/games/domino/dominoFinishedWindow'
import type { DominoGameListView } from '../src/app/network/createGameServerClient'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = (...parts: string[]): string => readFileSync(join(root, ...parts), 'utf8').replace(/\r\n/g, '\n')
let passed = 0
let failed = 0
function check(label: string, fn: () => void): void {
  try { fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

const MIN = 60_000
const finishedGame = (matchId: string, finishedAt: number | null): DominoGameListView => ({
  matchId, status: 'finished', capacity: 2, entryFee: 5000, players: [], winnerProfileId: null, startedAt: 0, finishedAt,
})
const ids = (games: readonly DominoGameListView[]): string[] => games.map((game) => game.matchId)

check('[1] срок спрямо сървърното „сега“; граница включена; без край — без срок; независимо от часовника на клиента', () => {
  assert.equal(DOMINO_FINISHED_VISIBILITY_MS, 2 * 60 * MIN)
  const serverNow = 1_800_000_000_000
  const game = finishedGame('a', serverNow - 30 * MIN) // приключил преди 30 мин → остават 90 мин
  const localNow = 5_000 // часовникът на клиента е напълно разминат със сървърния
  const deadlines = computeFinishedDeadlines([game], serverNow, localNow)
  assert.equal(deadlines.get('a'), localNow + 90 * MIN, 'остават точно 90 минути, независимо от клиентския часовник')
  // Същият резултат при друг (дори „в бъдещето“) клиентски часовник: разликата е същата.
  assert.equal(computeFinishedDeadlines([game], serverNow, 9_999_999_999_999).get('a'), 9_999_999_999_999 + 90 * MIN)
  const at = (offsetMs: number): string[] => ids(filterVisibleFinished([game], deadlines, localNow + offsetMs))
  assert.deepEqual(at(90 * MIN - 1), ['a'], 'преди края на прозореца — видим')
  assert.deepEqual(at(90 * MIN), ['a'], 'ТОЧНО на границата — още видим (както `finished_at ≥ сега − 2 ч` на сървъра)')
  assert.deepEqual(at(90 * MIN + 1), [], 'милисекунда по-късно — излязъл')
  const noEnd = finishedGame('open', null)
  assert.equal(computeFinishedDeadlines([noEnd], serverNow, localNow).has('open'), false, 'мач без край няма срок')
  assert.deepEqual(ids(filterVisibleFinished([noEnd], new Map(), localNow + 1000 * MIN)), ['open'], 'мач без срок не изчезва')
})

check('[2] подредба на сроковете: най-близкият определя таймера; изтекъл при получаване; големи срокове', () => {
  const serverNow = 1_800_000_000_000
  const games = [finishedGame('late', serverNow - 10 * MIN), finishedGame('soon', serverNow - 115 * MIN), finishedGame('mid', serverNow - 60 * MIN)]
  const localNow = 1_000_000
  const deadlines = computeFinishedDeadlines(games, serverNow, localNow)
  assert.equal(nextFinishedExpiryDelayMs(deadlines, localNow), 5 * MIN + 1, 'първо изтича „soon“ след 5 мин (+1 ms запас)')
  assert.equal(nextFinishedExpiryDelayMs(deadlines, localNow + 5 * MIN + 1), 55 * MIN, 'после „mid“ (1 ms запас вече е изтекъл за „soon“; delta от „mid“ е 55 мин − 1 ms + 1 ms)')
  assert.deepEqual(ids(filterVisibleFinished(games, deadlines, localNow + 5 * MIN + 1)), ['late', 'mid'], '„soon“ вече е излязъл')
  assert.equal(nextFinishedExpiryDelayMs(deadlines, localNow + 200 * MIN), null, 'всичко е изтекло — няма таймер')
  assert.equal(nextFinishedExpiryDelayMs(new Map(), localNow), null, 'без мачове — няма таймер')
  // Вече изтекъл при получаване (сървърът би го изключил, но часовете може да се разминат с латентност): не се показва и не насрочва таймер.
  const stale = computeFinishedDeadlines([finishedGame('stale', serverNow - 121 * MIN)], serverNow, localNow)
  assert.deepEqual(ids(filterVisibleFinished([finishedGame('stale', serverNow - 121 * MIN)], stale, localNow)), [], 'изтекъл при получаване — скрит')
  assert.equal(nextFinishedExpiryDelayMs(stale, localNow), null, '… и без таймер')
  // Срок над границата на setTimeout се насрочва на части (никога по-голямо от DOMINO_MAX_TIMER_MS).
  const far = new Map([['far', localNow + 10 * DOMINO_MAX_TIMER_MS]])
  assert.equal(nextFinishedExpiryDelayMs(far, localNow), DOMINO_MAX_TIMER_MS)
  assert.ok(DOMINO_MAX_TIMER_MS < 2 ** 31 - 1, 'под границата на setTimeout')
})

check('[3] симулация на отворено лоби: 3 мача → броячът пада по сроковете; нов push заменя сроковете', () => {
  const serverNow = 1_800_000_000_000
  let localNow = 10_000
  let finished = [finishedGame('m1', serverNow - 100 * MIN), finishedGame('m2', serverNow - 70 * MIN), finishedGame('m3', serverNow - 5 * MIN)] // остават 20, 50, 115 мин
  let deadlines = computeFinishedDeadlines(finished, serverNow, localNow)
  const count = (): number => filterVisibleFinished(finished, deadlines, localNow).length
  // Емулира контролера: таймерът сработва, списъкът се филтрира, следва следващият.
  const fire = (): void => {
    const delay = nextFinishedExpiryDelayMs(deadlines, localNow)
    assert.notEqual(delay, null, 'има насрочен таймер')
    localNow += delay!
    finished = filterVisibleFinished(finished, deadlines, localNow)
  }
  assert.equal(count(), 3)
  fire(); assert.equal(count(), 2, 'след ~20 мин: m1 излиза')
  assert.deepEqual(ids(finished), ['m2', 'm3'])
  fire(); assert.equal(count(), 1, 'след ~50 мин: m2 излиза')
  fire(); assert.equal(count(), 0, 'след ~115 мин: m3 излиза — броячът е 0 и разделът е празен')
  assert.equal(nextFinishedExpiryDelayMs(deadlines, localNow), null, 'повече няма таймер')
  // Нов push от сървъра (нов мач приключва): сроковете се смятат наново за целия списък.
  const pushNow = serverNow + 130 * MIN
  finished = [finishedGame('m4', pushNow - MIN)]
  deadlines = computeFinishedDeadlines(finished, pushNow, localNow)
  assert.equal(count(), 1, 'новият мач е видим')
  assert.equal(nextFinishedExpiryDelayMs(deadlines, localNow), 119 * MIN + 1)
})

check('[4] контролерът: филтриран брояч и карти; таймер при списък, чистене при унищожаване; собствена чакалня не се прекъсва', () => {
  const controller = source('src', 'app', 'games', 'domino', 'createDominoLobbyController.ts')
  assert.ok(controller.includes("import { computeFinishedDeadlines, filterVisibleFinished, nextFinishedExpiryDelayMs } from './dominoFinishedWindow'"), 'ползва чистата логика')
  const list = controller.slice(controller.indexOf('function renderList()'), controller.indexOf('function gameCardHtml('))
  assert.ok(list.includes('const finished = filterVisibleFinished(finishedGames, finishedDeadlines, Date.now())'), 'списъкът се филтрира при всяко рисуване')
  assert.ok(list.includes("lifecycleTabButtonHtml('finished', 'Приключили', finished.length)") && list.includes("grid(finished.map((game) => gameCardHtml(game, 'finished')))"), 'броячът и картите са от един и същ филтриран списък')
  assert.ok(!/finishedGames\.(length|map)/.test(list), 'нищо в рисуването не чете нефилтрирания списък')
  const timer = controller.slice(controller.indexOf('function scheduleFinishedExpiry()'), controller.indexOf('function renderList()'))
  assert.ok(timer.includes('nextFinishedExpiryDelayMs(finishedDeadlines, Date.now())') && timer.includes('setTimeout('), 'таймер до най-близкото изтичане')
  assert.ok(timer.includes('if (destroyed) return') && timer.includes('scheduleFinishedExpiry()'), 'не работи след унищожаване; насрочва следващия')
  assert.ok(timer.includes('if (myRoom === null || !ownRoomOpen) render()'), 'собствената чакалня не се прекъсва от изтичането')
  assert.ok(controller.includes('if (finishedExpiryTimer !== null) { clearTimeout(finishedExpiryTimer); finishedExpiryTimer = null }'), 'таймерът се чисти (унищожаване и пренасрочване)')
  const destroy = controller.slice(controller.indexOf('destroy() {'))
  assert.ok(destroy.includes('clearTimeout(finishedExpiryTimer)'), 'destroy() чисти таймера')
  const setGames = controller.slice(controller.indexOf('setGames('), controller.indexOf('/** domino_room_updated'))
  assert.ok(setGames.includes('serverNow?: number') && setGames.includes('sharedServerClock.getServerNow()'), 'сървърното „сега“ от списъка; резервно — калибрираният сървърен часовник')
})

console.log(`\nDomino lobby finished expiry (checkDominoLobbyFinishedExpiry): ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1

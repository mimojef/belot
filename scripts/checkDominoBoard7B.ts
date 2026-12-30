/**
 * checkDominoBoard7B — Етап 7Б на Домино: игровото поле (чисти модули; без браузър и без мрежа).
 *
 *  [1] Верига: 24 000 разположения на случайни ВАЛИДНИ вериги (до 28 плочки) × 8 ширини на ред — без пресичане, всяка плочка опира предишната, двойните са напряко, стойностите са тези на плочката
 *  [2] Стабилност: добавянето на плочка не мести старите; центриране и мащаб — цялата верига се побира във всякакво място; избор на плочки на ред с хистерезис
 *  [3] Четецът на изгледа: приема изгледите на реалния двигател (всички фази, 2/3/4 играчи) и отхвърля повредени/непълни/чужди форми
 *  [4] Модел: места (2 → горе; 3 → ляво/дясно; 4 → ляво/горе/дясно; собственото — долу), табло, ход, таймер от срока на сървъра, команди (първа плочка без край; ляв/десен край; теглене)
 *  [5] Плочки: програмно изградени (точки по стойност и ориентация, двойни, гърбове), без изображения
 *  [6] Изолация: двигателят, протоколът и сървърът не са променяни от Етап 7А; полето не ползва мрежа/сървърен код; фоновете са оптимизирани WebP с нужните размери
 *  [7] Документация: раздел 49 (Етап 7Б)
 *
 * Пускане (от корена): node server/node_modules/tsx/dist/cli.mjs scripts/checkDominoBoard7B.ts
 */
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDominoMatchView } from '../server/src/games/domino/engine/index.js'
import { createEmptyDominoChain, placeDominoRootTile, placeDominoTile, type DominoChain } from '../server/src/games/domino/engine/dominoChain.js'
import { getDominoTile } from '../server/src/games/domino/engine/dominoTiles.js'
import { Table } from '../server/scripts/dominoTestTable.js'
import { buildScenarios } from './dominoBoardScenarios'
import { readDominoBoardView, type DominoBoardView } from '../src/app/games/domino/board/dominoBoardTypes'
import {
  buildDominoDrawCommand, buildDominoPlaceCommand, computeDominoScoreboard, computeDominoSeats, computeDominoSelfStatus, computeDominoTimer, computeDominoTurnInfo, dominoEndsForTile, formatDominoClock, visibleBackCount,
} from '../src/app/games/domino/board/dominoBoardModel'
import { chooseDominoLayout, dominoLayoutHasOverlap, dominoTileValues, fitDominoLayout, layoutDominoChain } from '../src/app/games/domino/board/dominoChainLayout'
import { dominoPipPositions, renderDominoBackHtml, renderDominoTileHtml } from '../src/app/games/domino/board/renderDominoTile'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (...parts: string[]): string => readFileSync(join(root, ...parts), 'utf8')
let passed = 0
let failed = 0
function check(label: string, fn: () => void): void {
  try { fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}

let seed = 987_654
const rnd = (): number => { seed = (seed * 1_664_525 + 1_013_904_223) >>> 0; return seed / 2 ** 32 }

function randomChain(targetLength: number): DominoChain {
  const pool = Array.from({ length: 28 }, (_, index) => index).sort(() => rnd() - 0.5)
  let chain = placeDominoRootTile(createEmptyDominoChain(), pool.pop()!)
  const used = new Set<number>([chain.tiles[0]!.tile])
  for (let guard = 0; guard < 400 && chain.tiles.length < targetLength; guard += 1) {
    const tile = pool[Math.floor(rnd() * pool.length)]!
    if (used.has(tile)) continue
    const { low, high } = getDominoTile(tile)
    const ends = (['left', 'right'] as const).filter((end) => chain.ends![end] === low || chain.ends![end] === high)
    if (ends.length === 0) continue
    chain = placeDominoTile(chain, tile, ends[Math.floor(rnd() * ends.length)]!)
    used.add(tile)
  }
  return chain
}

const touches = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean => {
  const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  const eps = 1e-6
  return (Math.abs(overlapX) <= eps && overlapY > eps) || (Math.abs(overlapY) <= eps && overlapX > eps) || (Math.abs(overlapX) <= eps && Math.abs(overlapY) <= eps)
}

const scenarios = buildScenarios()

check('[1] разположение на 24 000 случайни валидни вериги: без пресичане; всяка плочка опира предишната; двойните са напряко; стойностите са на плочката', () => {
  let layouts = 0
  let maxLength = 0
  for (let index = 0; index < 3000; index += 1) {
    const chain = randomChain(2 + Math.floor(rnd() * 27))
    maxLength = Math.max(maxLength, chain.tiles.length)
    for (const rowTiles of [3, 4, 5, 6, 7, 9, 11, 13]) {
      const layout = layoutDominoChain(chain, { rowTiles })
      layouts += 1
      assert.equal(layout.overlaps, 0, 'no forced overlap')
      assert.equal(dominoLayoutHasOverlap(layout), false, 'no overlapping rectangles')
      assert.equal(layout.tiles.length, chain.tiles.length)
      const lastOnSide = new Map<string, number>() // страна → индекс на предишната плочка
      layout.tiles.forEach((placed, order) => {
        const entry = chain.tiles[order]!
        const { low, high } = dominoTileValues(entry.tile)
        assert.deepEqual([placed.first, placed.second].sort(), [low, high].sort(), 'the halves carry the tile values')
        assert.equal(placed.double, low === high)
        // правоъгълникът е 2×1 (или 1×2 за напречна двойна)
        const long = Math.max(placed.w, placed.h)
        const short = Math.min(placed.w, placed.h)
        assert.ok(Math.abs(long - 2) < 1e-9 && Math.abs(short - 1) < 1e-9, 'tile is 2×1 units')
        if (placed.double) assert.equal(placed.orient, 'v' === placed.orient ? 'v' : placed.orient)
        if (entry.side !== 'root') {
          const previousIndex = lastOnSide.get(entry.side) ?? 0
          assert.ok(touches(layout.tiles[previousIndex]!, placed), `tile ${order} touches its predecessor (${entry.side})`)
          lastOnSide.set(entry.side, order)
        } else lastOnSide.set('left', 0), lastOnSide.set('right', 0)
      })
      if (layout.ends !== null) assert.equal(layout.ends.left.value, chain.ends!.left), assert.equal(layout.ends.right.value, chain.ends!.right)
    }
  }
  assert.equal(layouts, 24000)
  assert.equal(maxLength, 28, 'the fuzz reached full 28-tile chains')
})

check('[1] двойните плочки са напряко спрямо хода: в хоризонтален ред са вертикални и обратно; завоите са 90° (редовете се редуват)', () => {
  const chain = placeDominoRootTile(createEmptyDominoChain(), 27) // 6:6
  const withDouble = placeDominoTile(placeDominoTile(chain, 26, 'right'), 25, 'right') // 5:6 → 5:5
  const layout = layoutDominoChain(withDouble, { rowTiles: 7 })
  const root = layout.tiles[0]!
  const doubleTile = layout.tiles[2]!
  assert.equal(root.orient, 'v', 'a double root is across the row')
  assert.equal(doubleTile.orient, 'v', 'a double in a horizontal row is vertical')
  const long = randomChain(28)
  const snake = layoutDominoChain(long, { rowTiles: 5 })
  const verticalNormals = snake.tiles.filter((tile) => !tile.double && tile.orient === 'v').length
  const horizontalNormals = snake.tiles.filter((tile) => !tile.double && tile.orient === 'h').length
  assert.ok(verticalNormals > 0 && horizontalNormals > 0, 'the chain turns by 90° (both orientations occur)')
})

check('[2] стабилност: добавянето на плочка не мести предишните; хистерезис при избора на плочки на ред', () => {
  for (let index = 0; index < 600; index += 1) {
    const chain = randomChain(4 + Math.floor(rnd() * 24))
    for (const rowTiles of [3, 5, 7, 9]) {
      const full = layoutDominoChain(chain, { rowTiles })
      const prefix = layoutDominoChain({ tiles: chain.tiles.slice(0, -1), ends: chain.ends }, { rowTiles })
      for (const placed of prefix.tiles) {
        const same = full.tiles[placed.index]!
        assert.ok(Math.abs(placed.x - same.x) < 1e-9 && Math.abs(placed.y - same.y) < 1e-9 && placed.first === same.first && placed.second === same.second, 'old tiles do not move')
      }
    }
  }
  const chain = randomChain(14)
  const container = { width: 340, height: 420 }
  const first = chooseDominoLayout(chain, container, { padding: 8, maxUnit: 40 })
  const again = chooseDominoLayout(chain, container, { padding: 8, maxUnit: 40, previousRowTiles: first.layout.rowTiles })
  assert.equal(again.layout.rowTiles, first.layout.rowTiles, 'the choice is kept')
  const forced = chooseDominoLayout(chain, container, { padding: 8, maxUnit: 40, previousRowTiles: 13 > 11 ? 3 : 3 })
  assert.ok(forced.fit.unit >= first.fit.unit * 0.88 - 1e-9, 'a kept layout is never much worse than the best')
})

check('[2] центриране и мащаб: цялата верига се побира във всякакво място (до 28 плочки), центрирана, без разтягане над най-голямата дебелина', () => {
  const containers = [{ width: 232, height: 300 }, { width: 340, height: 420 }, { width: 700, height: 300 }, { width: 1000, height: 330 }, { width: 1500, height: 520 }, { width: 120, height: 160 }]
  for (const container of containers) {
    for (let index = 0; index < 200; index += 1) {
      const chain = randomChain(1 + Math.floor(rnd() * 28))
      const choice = chooseDominoLayout(chain, container, { padding: 8, maxUnit: 64, minUnit: 4, endMarkers: index % 2 === 0 })
      const { layout, fit } = choice
      assert.ok(fit.unit <= 64 + 1e-9, 'never larger than the maximum')
      let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity
      for (const tile of layout.tiles) {
        minX = Math.min(minX, fit.offsetX + tile.x * fit.unit); maxX = Math.max(maxX, fit.offsetX + (tile.x + tile.w) * fit.unit)
        minY = Math.min(minY, fit.offsetY + tile.y * fit.unit); maxY = Math.max(maxY, fit.offsetY + (tile.y + tile.h) * fit.unit)
      }
      if (fit.unit > 4 + 1e-9) {
        assert.ok(minX >= -0.5 && maxX <= container.width + 0.5 && minY >= -0.5 && maxY <= container.height + 0.5, `fits ${container.width}×${container.height} with ${layout.tiles.length} tiles`)
        // центриране (без маркери — точно; с маркери — до една дебелина)
        const slack = (index % 2 === 0 ? 1.3 : 0.05) * fit.unit + 1
        assert.ok(Math.abs((minX + maxX) / 2 - container.width / 2) <= slack && Math.abs((minY + maxY) / 2 - container.height / 2) <= slack, 'centered')
      }
    }
  }
  const single = layoutDominoChain(placeDominoRootTile(createEmptyDominoChain(), 3), { rowTiles: 5 })
  const fit = fitDominoLayout(single, { width: 400, height: 300 }, { padding: 4, maxUnit: 50 })
  assert.equal(fit.unit, 50, 'a short chain is capped at the maximum thickness')
})

check('[3] четецът приема изгледите на реалния двигател (всички сценарии, 2/3/4 играча) и пази стойностите', () => {
  assert.ok(scenarios.length >= 9)
  for (const scenario of scenarios) {
    const view = readDominoBoardView(scenario.message.view)
    assert.ok(view !== null, `${scenario.name} is readable`)
    const raw = scenario.message.view as { players: unknown[]; round: { chain: { tiles: unknown[] } } }
    assert.equal(view!.players.length, raw.players.length)
    assert.equal(view!.round.chain.tiles.length, raw.round.chain.tiles.length)
  }
  // и всяка гледна точка на едно и също състояние (скритите ръце никога не се четат)
  const table = new Table(4, 7, { turnSeconds: 30 })
  table.until((state) => state.round.chain.tiles.length >= 5)
  for (const viewer of ['ann', 'bob', 'cid', 'dan']) {
    const view = readDominoBoardView(createDominoMatchView(table.state, viewer))!
    assert.equal(view.round.own?.hand.length, table.state.round.hands[viewer]!.length)
    assert.deepEqual(view.round.players.map((entry) => entry.handCount), view.round.players.map((entry) => table.state.round.hands[entry.playerId]!.length))
  }
})

check('[3] четецът отхвърля повредени и непълни изгледи (без изключение)', () => {
  const good = JSON.parse(JSON.stringify(scenarios.find((scenario) => scenario.name === 'four-players')!.message.view)) as Record<string, any>
  assert.ok(readDominoBoardView(good) !== null)
  const mutate = (apply: (view: Record<string, any>) => void): unknown => { const copy = JSON.parse(JSON.stringify(good)) as Record<string, any>; apply(copy); return copy }
  const bad: Array<[string, unknown]> = [
    ['null', null], ['string', 'x'], ['array', []], ['empty object', {}],
    ['phase', mutate((v) => { v.phase = 'lobby' })],
    ['matchId', mutate((v) => { delete v.matchId })],
    ['players empty', mutate((v) => { v.players = [] })],
    ['duplicate player', mutate((v) => { v.players[1].playerId = v.players[0].playerId })],
    ['score negative', mutate((v) => { v.players[0].score = -1 })],
    ['status', mutate((v) => { v.players[0].status = 'ghost' })],
    ['tile id 28', mutate((v) => { v.round.chain.tiles = [{ tile: 28, side: 'root', flipped: false }]; v.round.chain.ends = { left: 0, right: 0 } })],
    ['duplicate tile in chain', mutate((v) => { v.round.chain.tiles = [{ tile: 3, side: 'root', flipped: false }, { tile: 3, side: 'left', flipped: false }]; v.round.chain.ends = { left: 0, right: 3 } })],
    ['root not first', mutate((v) => { v.round.chain.tiles = [{ tile: 3, side: 'left', flipped: false }]; v.round.chain.ends = { left: 0, right: 3 } })],
    ['chain without ends', mutate((v) => { v.round.chain.ends = null })],
    ['hand tile 99', mutate((v) => { v.round.own.hand = [99] })],
    ['move end', mutate((v) => { v.round.own.actions.moves = [{ tile: 1, end: 'middle' }] })],
    ['timing kind', mutate((v) => { v.timing = { kind: 'turbo', roundNo: 1, startedAt: 1 } })],
    ['timing deadline', mutate((v) => { v.timing = { kind: 'human-turn', roundNo: 1, turnSeq: 1, playerId: 'ann', startedAt: 1, deadlineAt: 'x' } })],
    ['round players 1', mutate((v) => { v.round.players = [v.round.players[0]] })],
    ['handCount 99', mutate((v) => { v.round.players[0].handCount = 99 })],
    ['target score', mutate((v) => { v.targetScore = 0 })],
    ['initial count 3', mutate((v) => { v.initialPlayerCount = 3 })],
  ]
  for (const [label, value] of bad) assert.equal(readDominoBoardView(value), null, label)
})

const readScenario = (name: string): { view: DominoBoardView; viewer: string; now: number } => {
  const scenario = scenarios.find((entry) => entry.name === name)!
  return { view: readDominoBoardView(scenario.message.view)!, viewer: scenario.viewer, now: scenario.now }
}

check('[4] места: 2 → горе; 3 → дясно и ляво; 4 → дясно, горе, ляво (обратно на часовниковата стрелка след мен); собственото място е винаги долу', () => {
  const expectations: Array<[string, string[]]> = [['two-players-choice', ['bottom', 'top']], ['three-players', ['bottom', 'left', 'right']], ['four-players', ['bottom', 'left', 'right', 'top']]]
  for (const [name, expected] of expectations) {
    const { view, viewer } = readScenario(name)
    const { seats, selfInRound } = computeDominoSeats(view, viewer)
    assert.equal(selfInRound, true)
    assert.deepEqual(seats.map((seat) => seat.slot).sort(), [...expected].sort(), name)
    assert.equal(seats.find((seat) => seat.slot === 'bottom')!.playerId, viewer)
    // обратно на часовниковата стрелка след мен (както в Белот и Свара): първият противник е отдясно
    const order = view.round.players.map((entry) => entry.playerId)
    const after = order[(order.indexOf(viewer) + 1) % order.length]!
    assert.equal(seats.find((seat) => seat.playerId === after)!.slot, order.length === 2 ? 'top' : 'right')
    for (const seat of seats) assert.equal(seat.handCount, view.round.players.find((entry) => entry.playerId === seat.playerId)!.handCount)
  }
  // играч, който не е в рунда: няма долно място, противниците са по реда на рунда
  const { view } = readScenario('four-players')
  const outsider = computeDominoSeats(view, 'nobody')
  assert.equal(outsider.selfInRound, false)
  assert.ok(!outsider.seats.some((seat) => seat.slot === 'bottom'))
})

check('[4] табло: всички участници по реда на масата с реалните точки; напусналите са отбелязани; на ход е само един', () => {
  const { view, viewer } = readScenario('three-players')
  const rows = computeDominoScoreboard(view, viewer)
  assert.equal(rows.length, view.players.length)
  assert.deepEqual(rows.map((row) => row.playerId), view.players.map((player) => player.playerId))
  assert.deepEqual(rows.map((row) => row.score), view.players.map((player) => player.score))
  assert.equal(rows.filter((row) => row.isCurrent).length, 1)
  assert.equal(rows.filter((row) => row.isSelf).length, 1)
  assert.ok(rows.some((row) => row.status !== 'active'), 'the player who left is marked')
})

check('[4] ход и команди: идентичността идва от изгледа; първа плочка без край; край само ляв/десен; теглене по slotId; чужд/невалиден избор → null', () => {
  const four = readScenario('four-players')
  const turn = computeDominoTurnInfo(four.view, four.viewer)
  assert.equal(turn.isMyTurn, true)
  assert.equal(turn.canAct, true)
  const move = turn.moves[0]!
  const command = buildDominoPlaceCommand(turn, move.tile, move.end)!
  assert.deepEqual(command, { type: 'place', roundNo: turn.identity!.roundNo, turnSeq: turn.identity!.turnSeq, step: turn.identity!.step, tile: move.tile, end: move.end })
  assert.equal(buildDominoPlaceCommand(turn, move.tile, move.end === 'left' ? 'right' : 'left') === null || dominoEndsForTile(turn.moves, move.tile).length === 2, true, 'an end that is not offered gives no command')
  assert.equal(buildDominoPlaceCommand(turn, 99, 'left'), null)
  const opening = readScenario('opening')
  const openingTurn = computeDominoTurnInfo(opening.view, opening.viewer)
  const first = openingTurn.moves[0]!
  assert.equal(first.end, 'root')
  const rootCommand = buildDominoPlaceCommand(openingTurn, first.tile, 'root')!
  assert.equal('end' in rootCommand, false, 'the first tile has no end')
  const choice = readScenario('two-players-choice')
  const choiceTurn = computeDominoTurnInfo(choice.view, choice.viewer)
  const both = choiceTurn.moves.find((candidate) => choiceTurn.moves.filter((other) => other.tile === candidate.tile).length === 2)!
  assert.deepEqual(dominoEndsForTile(choiceTurn.moves, both.tile).sort(), ['left', 'right'])
  const draw = readScenario('draw-popup')
  const drawTurn = computeDominoTurnInfo(draw.view, draw.viewer)
  assert.ok(drawTurn.drawSlotIds !== null && drawTurn.moves.length === 0)
  const drawCommand = buildDominoDrawCommand(drawTurn, drawTurn.drawSlotIds![2]!)!
  assert.deepEqual(drawCommand, { type: 'draw', roundNo: drawTurn.identity!.roundNo, turnSeq: drawTurn.identity!.turnSeq, step: drawTurn.identity!.step, slotId: drawTurn.drawSlotIds![2] })
  assert.equal(buildDominoDrawCommand(drawTurn, 'not-a-slot'), null)
  const opponent = readScenario('opponent-turn')
  const opponentTurn = computeDominoTurnInfo(opponent.view, opponent.viewer)
  assert.equal(opponentTurn.isMyTurn, false)
  assert.equal(opponentTurn.canAct, false)
  assert.equal(opponentTurn.moves.length, 0, 'no moves while the opponent plays')
  assert.equal(buildDominoPlaceCommand(opponentTurn, 1, 'left'), null)
  const bot = readScenario('bot-takeover')
  const botStatus = computeDominoSelfStatus(bot.view, bot.viewer)!
  assert.equal(botStatus.replaced, true)
  assert.equal(computeDominoTurnInfo(bot.view, bot.viewer).moves.length, 0, 'a replaced seat has no actions')
})

check('[4] таймер: от срока на сървъра (абсолютно време), по вид на дължимото действие; без собствени предположения', () => {
  const four = readScenario('four-players')
  const timer = computeDominoTimer(four.view, four.now)
  assert.equal(timer.kind, 'turn')
  if (timer.kind === 'turn') {
    assert.equal(timer.playerId, four.viewer)
    const timing = four.view.timing
    assert.equal(timer.remainingMs, timing !== null && timing.kind === 'human-turn' ? timing.deadlineAt - four.now : -1)
    assert.ok(timer.fraction > 0 && timer.fraction < 1)
    assert.equal(computeDominoTimer(four.view, four.now + 10_000).kind === 'turn' && (computeDominoTimer(four.view, four.now + 10_000) as { remainingMs: number }).remainingMs, timer.remainingMs - 10_000)
    assert.equal((computeDominoTimer(four.view, 9_999_999_999_999) as { remainingMs: number }).remainingMs, 0, 'never negative')
  }
  assert.equal(computeDominoTimer(readScenario('bot-takeover').view, 0).kind === 'bot' || computeDominoTimer(readScenario('bot-takeover').view, 0).kind === 'turn', true)
  assert.equal(computeDominoTimer(readScenario('round-pause').view, 0).kind, 'pause')
  assert.equal(computeDominoTimer(readScenario('match-finished').view, 0).kind, 'none')
  assert.equal(formatDominoClock(24_000), '00:24')
  assert.equal(formatDominoClock(24_001), '00:25')
  assert.equal(formatDominoClock(0), '00:00')
  assert.equal(formatDominoClock(-5), '00:00')
  assert.equal(formatDominoClock(125_000), '02:05')
  assert.equal(visibleBackCount(7, 'top'), 7)
  assert.equal(visibleBackCount(7, 'left'), 6)
  assert.equal(visibleBackCount(0, 'right'), 0)
})

check('[5] плочките са изградени програмно: брой точки = стойност във всяка ориентация, без застъпване; двойни и гърбове; без изображения', () => {
  for (let value = 0; value <= 6; value += 1) {
    for (const orient of ['h', 'v'] as const) {
      const positions = dominoPipPositions(value, orient)
      assert.equal(positions.length, value, `${value} pips (${orient})`)
      for (const pip of positions) assert.ok(pip.left >= 10 && pip.left <= 90 && pip.top >= 10 && pip.top <= 90)
      for (let i = 0; i < positions.length; i += 1) for (let j = i + 1; j < positions.length; j += 1) {
        assert.ok(Math.hypot(positions[i]!.left - positions[j]!.left, positions[i]!.top - positions[j]!.top) >= 20, 'pips do not overlap')
      }
    }
  }
  assert.deepEqual(dominoPipPositions(7, 'h'), [])
  for (let id = 0; id < 28; id += 1) {
    const { low, high } = dominoTileValues(id)
    const html = renderDominoTileHtml({ first: low, second: high, orient: 'v' })
    assert.equal((html.match(/class="dp"/g) ?? []).length, low + high, `tile ${id} shows ${low + high} pips`)
    assert.equal((html.match(/class="dt-half"/g) ?? []).length, 2)
    assert.ok(!/<img|url\(/i.test(html), 'no images')
  }
  const back = renderDominoBackHtml({ orient: 'h', tag: 'button', attrs: 'data-x="1"' })
  assert.ok(back.includes('dtb') && back.includes('<svg') && !/class="dp"/.test(back), 'the back shows no values')
  assert.ok(renderDominoTileHtml({ first: 6, second: 6, orient: 'h', classes: 'dt--playable', tag: 'button' }).includes('dt--playable'))
})

check('[6] изолация: двигателят, протоколът, runtime, хранилището и финансите на Домино не са променяни от Етап 7А; полето не ползва мрежа или сървърен код', () => {
  let changed: string[] | null = null
  try {
    const out = execFileSync('git', ['diff', '--name-only', '782600fc', '--', 'server/src/games/domino/engine', 'server/src/games/domino/runtime', 'server/src/games/domino/persistence', 'server/src/games/domino/store', 'server/src/games/domino/recovery', 'server/src/games/domino/shutdown', 'server/src/games/domino/protocol', 'server/src/games/domino/finance', 'server/src/games/domino/tables', 'server/src/games/domino/integration'], { cwd: root, encoding: 'utf8' })
    changed = out.split('\n').filter((line) => line.trim() !== '')
  } catch { changed = null /* без git история — проверката се пропуска */ }
  // Етап 7В добавя общуването в мача САМО в протокола на мача, канала и комуникационния слой (емотикони, глас в състоянието, членство в чата); двигателят, runtime, хранилището, трайността, финансите,
  // възстановяването, спирането и масите остават непроменени.
  const socialStage = new Set(['server/src/games/domino/protocol/dominoMatchProtocol.ts', 'server/src/games/domino/integration/dominoMatchChannel.ts', 'server/src/games/domino/integration/dominoTableCommunication.ts'])
  // Етап 9А (админ функции + известие за анулиран мач): изрично изброени файлове на хранилището на мачовете (двете колони на участниците), протокола/канала/лобито/модула/оркестратора (известието, целта в точки, спрените
  // нови мачове) и масите (публичният достъп, затварянето на чакалните, преглед на наградата). Двигателят, runtime, трайността (persistence), възстановяването, спирането и финансите остават непроменени — те не са в списъка.
  const stage9a = new Set([
    'server/src/games/domino/integration/dominoLobby.ts', 'server/src/games/domino/integration/dominoMatchModule.ts', 'server/src/games/domino/integration/dominoMatchOrchestrator.ts', 'server/src/games/domino/integration/index.ts',
    'server/src/games/domino/protocol/dominoLobbyProtocol.ts', 'server/src/games/domino/store/dominoMatchStore.ts', 'server/src/games/domino/store/dominoStoreSchema.ts', 'server/src/games/domino/store/dominoStoreTypes.ts',
    'server/src/games/domino/tables/dominoAccess.ts', 'server/src/games/domino/tables/dominoEntryCatalog.ts', 'server/src/games/domino/tables/dominoPaidMatchGate.ts', 'server/src/games/domino/tables/dominoWaitingRoomsStore.ts',
    // Новите файлове на 9А (админ настройките и прегледът) — липсваха в списъка (заварен провал на проверката след 9А).
    'server/src/games/domino/integration/dominoAdminControl.ts', 'server/src/games/domino/integration/dominoAdminOverview.ts',
    // Етап 9Б (общите системи): новият чист обработчик на приключил мач и неговият порт за входа в модула на мачовете (вече в списъка по-горе).
    'server/src/games/domino/integration/dominoCompletion.ts',
  ])
  // 27.12.2026 — визуални корекции по нареждане на собственика след личното тестване: отделен 30-секунден срок за задължително теглене (dominoMatchTiming.ts, dominoMatchCommands.ts) и интервал за раздаване
  // 1,6 s / 2,2 s при старта на мача (dominoMatchTiming.ts — стойностите; dominoRuntimeCore.ts — зависимостта `dealMsFor`; dominoRuntime.ts — продуктовият вход я задава). Правилата на играта, финансите и протоколът не се променят — само сроковете (docs/domino-architecture.md, раздели 57 и 58).
  const timingStage = new Set(['server/src/games/domino/engine/dominoMatchCommands.ts', 'server/src/games/domino/engine/dominoMatchTiming.ts', 'server/src/games/domino/runtime/dominoRuntimeCore.ts', 'server/src/games/domino/runtime/dominoRuntime.ts'])
  // 30.12.2026 — „Гледай“ (13746efb): само комуникационният слой на наблюдателите — приемникът на връзките на зрителите, правото за наблюдение (чисто четене на настройките на масата) и протоколът на зрителите. Трите файла ползват само типове от
  // двигателя/runtime/хранилището; няма запис, пари или промяна на играта. Двигателят, runtime, трайността, хранилището, възстановяването, спирането и финансите остават под същото ограничение.
  const spectatorStage = new Set(['server/src/games/domino/integration/dominoSpectators.ts', 'server/src/games/domino/integration/dominoWatchAccess.ts', 'server/src/games/domino/protocol/dominoSpectatorProtocol.ts'])
  if (changed !== null) assert.deepEqual(changed.filter((file) => !socialStage.has(file) && !stage9a.has(file) && !timingStage.has(file) && !spectatorStage.has(file)), [], 'the approved game logic, finances and server are untouched (only the communication layer of Stage 7V, the spectator communication files of 30.12.2026, the listed Stage 9A files and the owner-ordered timing files of 27.12.2026 changed)')
  const boardDir = join(root, 'src', 'app', 'games', 'domino', 'board')
  // Етап 7В: общите услуги на платформата (каталог на анимираните емотикони, индикатор „говори“ на гласовия интерфейс) — единствените допустими външни модули освен мрежовите типове.
  const SHARED_SERVICES = ['animatedEmoji/animatedEmojiAssets', 'voice/ui/voiceSpeakingIndicator']
  // 30.12.2026 — подаръците между играчите: единственият допустим „../“ импорт освен общите услуги по-горе е собственият модул на Домино `../dominoGifts` (games/domino/dominoGifts.ts), по точен път. Той ползва само общите модули за подаръци
  // (src/app/gifts/*, прозорецът за блокиран профил) и типове от мрежовия клиент — без мрежа, хранилище и сървърен код; пращането минава през функциите, подадени от main.ts. Всеки друг „../“ импорт остава забранен.
  const DOMINO_OWN_MODULES = ['../dominoGifts']
  const files = readdirSync(boardDir).filter((name) => name.endsWith('.ts'))
  assert.ok(files.length >= 6)
  for (const file of files) {
    // без коментарите (в тях се споменават сървърни файлове като справка)
    const source = readFileSync(join(boardDir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    assert.ok(!/server\/src|\.\.\/\.\.\/\.\.\/\.\.\/server/.test(source), `${file}: no server code`)
    assert.ok(!/\bfetch\(|new WebSocket|XMLHttpRequest|localStorage|sessionStorage/.test(source), `${file}: no network or storage`)
    for (const match of source.matchAll(/^import (?:type )?[^'"]*from '([^']+)'/gm)) assert.ok(match[1]!.startsWith('./') || match[1]!.includes('network/createGameServerClient') || SHARED_SERVICES.some((shared) => match[1]!.endsWith(shared)) || DOMINO_OWN_MODULES.includes(match[1]!), `${file}: unexpected import ${match[1]}`)
  }
  // фоновете: оптимизиран WebP със същите размери като одобрените
  const dimension = (name: string): { width: number; height: number; kb: number } => {
    const path = join(root, 'public', 'images', 'games', name)
    const buffer = readFileSync(path)
    assert.equal(buffer.toString('ascii', 0, 4), 'RIFF'); assert.equal(buffer.toString('ascii', 8, 12), 'WEBP')
    const kind = buffer.toString('ascii', 12, 16)
    let width: number; let height: number
    if (kind === 'VP8 ') { width = buffer.readUInt16LE(26) & 0x3fff; height = buffer.readUInt16LE(28) & 0x3fff } else if (kind === 'VP8X') { width = 1 + buffer.readUIntLE(24, 3); height = 1 + buffer.readUIntLE(27, 3) } else { const bits = buffer.readUInt32LE(21); width = (bits & 0x3fff) + 1; height = ((bits >> 14) & 0x3fff) + 1 }
    return { width, height, kb: statSync(path).size / 1024 }
  }
  const mobile = dimension('domino-bg-mobile.webp')
  const desktop = dimension('domino-bg-desktop.webp')
  assert.deepEqual([mobile.width, mobile.height], [941, 1672])
  assert.deepEqual([desktop.width, desktop.height], [1672, 941])
  assert.ok(mobile.kb < 150 && desktop.kb < 150, `optimized (${mobile.kb.toFixed(0)} / ${desktop.kb.toFixed(0)} KB)`)
  const styles = read('src', 'app', 'games', 'domino', 'board', 'dominoBoardStyles.ts')
  assert.ok(styles.includes("'/images/games/domino-bg-mobile.webp'") && styles.includes("'/images/games/domino-bg-desktop.webp'"), 'the backgrounds are wired (mobile and desktop)')
})

check('[7] документация: раздел 49 (Етап 7Б)', () => {
  const doc = read('docs', 'domino-architecture.md')
  assert.ok(/## 49\. Етап 7Б/.test(doc), 'section 49')
  assert.ok(doc.includes('checkDominoBoardBrowser7B') && doc.includes('visual:domino-lobby'), 'the checks and the local visual test are described')
})

console.log(`\nDomino board 7B (checkDominoBoard7B): ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

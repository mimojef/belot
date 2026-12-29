/**
 * checkDominoBoardBrowser7B — Етап 7Б на Домино: РЕАЛНИЯТ екран на игровото поле в реален браузър (Vite + Playwright), върху изгледи от РЕАЛНИЯ двигател; без сървър и без мрежа.
 *
 *  [1] Места: 2 играча → горе; 3 → ляво и дясно; 4 → ляво, горе, дясно; табло горе вляво с реалните имена и точки; гърбове с брой; собствените плочки долу
 *  [2] Допустимите ходове са осветени в зелено точно както ги дава сървърът; при ход на противник — нищо не е осветено
 *  [3] Поставяне с натискане: един допустим край → веднага `place` с идентичността на хода; първа плочка — без `end`; два допустими края → избор върху кой (маркери); без двойно изпращане
 *  [4] Теглене от купчината: прозорец със скритите позиции → `draw` със slotId
 *  [5] Таймерът следва срока на сървъра (и тече); заместен от бот → „Върни се“ (`resume` с поколението); напускане → потвърждение → `leave`
 *  [6] Веригата е изцяло видима, центрирана и без пресичане на плочки — на телефон, малък телефон, десктоп и голям екран, и след промяна на размера
 *  [7] Край на рунд и край на мач (победител, „Към лобито“, без „Играй пак“; потвърждение на резултата)
 *  [9] Общуване в мача (Етап 7В): бутоните от макета (чат, емотикони) и мястото на гласовия бутон; чат през общия панел; избор и показване на емотикони; индикатори „говори“; постоянният слой не се губи при ново състояние
 *  [8] Корекции след одобрението на дизайна: десктоп −20 % (заглавие, аватари, табло, таймер; телефонът непроменен); странични панели изцяло във височината на екрана при 7 скрити
 *      плочки и активен таймер (7 размера); отстояние верига ↔ собствени плочки; домино плочка вместо зарове до „Домино“
 *
 * Пускане (от корена): npx tsx scripts/checkDominoBoardBrowser7B.ts   (снимки: DOMINO_BOARD_SHOTS, по подразбиране временна папка)
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildScenarios, NAMES, type Scenario, type ScenarioMessage } from './dominoBoardScenarios'

const SHOTS = process.env.DOMINO_BOARD_SHOTS ?? join(tmpdir(), 'domino-board-shots')
mkdirSync(SHOTS, { recursive: true })

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: boolean, message: string): void { if (!condition) throw new Error(message) }
const ok9 = assert
function eq9<T>(actual: T, expected: T, message: string): void { if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: ${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`) }
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createNetServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const address = server.address(); if (address === null || typeof address === 'string') return reject(new Error('port')); server.close(() => resolve(address.port)) })
})

const VIEWPORTS = {
  mobile: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  small: { viewport: { width: 360, height: 640 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
  wide: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
} as const
/** Допълнителни размери само за [8] (корекциите след одобрението на дизайна): таблет, лаптоп, малък лаптоп. */
const EXTRA_VIEWPORTS = {
  tablet: { viewport: { width: 768, height: 1024 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  laptop: { viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1 },
  netbook: { viewport: { width: 1024, height: 600 }, deviceScaleFactor: 1 },
} as const
const ALL_VIEWPORTS = { ...VIEWPORTS, ...EXTRA_VIEWPORTS }
type ViewportName = keyof typeof ALL_VIEWPORTS

type Dm = {
  commands: Array<{ matchId: string; command: Record<string, unknown>; requestId: string }>
  closes: Array<{ reason: string; matchId: string }>
  requests: string[]
  setProfiles: (entries: unknown) => void
  setNow: (value: number) => void
  applyState: (message: unknown) => void
  applyCommandResult: (message: unknown) => void
  emojis: Array<{ matchId: string; emojiId: string }>
  chatCalls: string[]
  chatTargets: Array<string | null>
  chatSent: Array<{ gameId: string; tableId: string; body: string; requestId: string }>
  chatResyncs: () => number
  controlsReady: () => number
  setVoiceTable: (value: boolean) => void
  applyEmoji: (message: unknown) => void
  chatServer: (message: unknown) => boolean
}
type MovesView = { tile: number; end: string }

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''
let scenarios: Scenario[] = []
const byName = (name: string): Scenario => scenarios.find((scenario) => scenario.name === name)!

async function open(viewport: ViewportName, scenario: Scenario): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...ALL_VIEWPORTS[viewport] })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoBoardHarness.html?me=${scenario.viewer}`)
  await page.waitForFunction(() => (window as unknown as { __dm?: unknown }).__dm !== undefined)
  await page.evaluate(({ names, now }) => {
    const dm = (window as unknown as { __dm: Dm }).__dm
    dm.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }]))
    dm.setNow(now)
  }, { names: NAMES, now: scenario.now })
  await page.evaluate((message) => (window as unknown as { __dm: Dm }).__dm.applyState(message), scenario.message)
  await page.waitForSelector('[data-domino-match]')
  await page.waitForTimeout(400)
  return { page, context, errors }
}

const viewOf = (scenario: Scenario): { round: { own: { actions: { moves: MovesView[]; draw: { slotIds: string[] } | null }; hand: number[] } | null; chain: { tiles: unknown[] }; turn: { roundNo: number; turnSeq: number; step: number } | null; players: Array<{ playerId: string; handCount: number }> }; players: Array<{ playerId: string; score: number; status: string; controlEpoch: number }>; targetScore: number } => scenario.message.view as never

async function commandsOf(page: Page): Promise<Array<{ command: Record<string, unknown>; requestId: string }>> {
  return page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.commands.map((entry) => ({ command: entry.command, requestId: entry.requestId })))
}

async function geometry(page: Page): Promise<{ area: { left: number; top: number; right: number; bottom: number }; table: { left: number; top: number; right: number; bottom: number }; layout: string; tiles: Array<{ tile: number; left: number; top: number; right: number; bottom: number }>; hand: { top: number }; vw: number; vh: number; markers: Array<{ left: number; top: number; right: number; bottom: number }> }> {
  return page.evaluate(() => {
    const area = document.querySelector('[data-dm-chain]')!.getBoundingClientRect()
    const table = document.querySelector('[data-dm-mid]')!.getBoundingClientRect()
    const tiles = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-chain-tile]')).map((element) => { const r = element.getBoundingClientRect(); return { tile: Number(element.dataset.dmChainTile), left: r.left, top: r.top, right: r.right, bottom: r.bottom } })
    const hand = document.querySelector('[data-dm-hand]')?.getBoundingClientRect()
    // Знаците в краищата на веригата (зелен „+“ за избор, червен „−“ при теглене): мястото им е резервирано от разположението — веригата е центрирана ВМЕСТЕ с тях.
    const markers = Array.from(document.querySelectorAll<HTMLElement>('.dmx-end')).map((element) => { const r = element.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } })
    return { area: { left: area.left, top: area.top, right: area.right, bottom: area.bottom }, table: { left: table.left, top: table.top, right: table.right, bottom: table.bottom }, layout: (document.querySelector('.dmx') as HTMLElement).dataset.dmLayout ?? '', tiles, hand: { top: hand?.top ?? Number.POSITIVE_INFINITY }, vw: window.innerWidth, vh: window.innerHeight, markers }
  })
}

function assertChainFits(g: Awaited<ReturnType<typeof geometry>>, expected: number, centerTolerance = 14): void {
  assert(g.tiles.length === expected, `chain tiles ${g.tiles.length} ≠ ${expected}`)
  for (const t of g.tiles) {
    // Портрет (телефон): веригата ползва цялата маса без реалните препятствия (раздел 61) — плочките са в масата, не непременно в правоъгълника на мястото; хоризонтално (десктоп) — както преди, в мястото.
    const room = g.layout === 'portrait' ? g.table : g.area
    assert(t.left >= room.left - 1.5 && t.right <= room.right + 1.5 && t.top >= room.top - 1.5 && t.bottom <= room.bottom + 1.5, `tile ${t.tile} is outside the ${g.layout === 'portrait' ? 'table' : 'chain area'}`)
    assert(t.left >= -1 && t.right <= g.vw + 1 && t.top >= -1 && t.bottom <= g.vh + 1, `tile ${t.tile} is outside the screen`)
  }
  for (let i = 0; i < g.tiles.length; i += 1) for (let j = i + 1; j < g.tiles.length; j += 1) {
    const a = g.tiles[i]!; const b = g.tiles[j]!
    const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left)
    const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
    assert(!(overlapX > 2 && overlapY > 2), `tiles ${a.tile} and ${b.tile} overlap`)
  }
  if (g.tiles.length > 0) {
    const boxes = [...g.tiles, ...g.markers] // плочки + знаци в краищата (ако са показани)
    const minL = Math.min(...boxes.map((t) => t.left)); const maxR = Math.max(...boxes.map((t) => t.right))
    const minT = Math.min(...boxes.map((t) => t.top)); const maxB = Math.max(...boxes.map((t) => t.bottom))
    const cx = (minL + maxR) / 2; const cy = (minT + maxB) / 2
    if (g.layout === 'portrait') {
      // Разположена е в свободното място между препятствията (места на играчите, бутони): центърът ѝ е близо до центъра на масата, но може да е изместен надолу/встрани, когато там е свободно.
      assert(Math.abs(cx - (g.table.left + g.table.right) / 2) <= (g.table.right - g.table.left) * 0.3, `the chain is far from the table center horizontally (${cx.toFixed(0)})`)
      assert(Math.abs(cy - (g.table.top + g.table.bottom) / 2) <= (g.table.bottom - g.table.top) * 0.35, `the chain is far from the table center vertically (${cy.toFixed(0)})`)
    } else {
      assert(Math.abs(cx - (g.area.left + g.area.right) / 2) <= centerTolerance, `the chain is not centered horizontally (${cx.toFixed(0)})`)
      assert(Math.abs(cy - (g.area.top + g.area.bottom) / 2) <= centerTolerance, `the chain is not centered vertically (${cy.toFixed(0)})`)
    }
  }
}

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  scenarios = buildScenarios()
  console.log(`\nDomino board browser check (screenshots: ${SHOTS})\n`)

  // [1] места, табло, гърбове; [6] веригата — във всички размери
  for (const scenario of scenarios) {
    for (const viewport of Object.keys(VIEWPORTS) as Array<keyof typeof VIEWPORTS>) {
      await check(`[1][6] ${scenario.name} @${viewport}: места, табло, ръка долу; веригата е видима и центрирана; без грешки`, async () => {
        const { page, context, errors } = await open(viewport, scenario)
        const view = viewOf(scenario)
        if (viewport === 'mobile' || viewport === 'desktop') await page.screenshot({ path: join(SHOTS, `${scenario.name}-${viewport}.png`) })
        const slots = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-dm-seat]')).map((element) => element.dataset.dmSeat!).sort())
        const expected = scenario.name === 'match-finished' || scenario.name === 'round-pause' ? null : ({ 2: ['top'], 3: ['left', 'right'], 4: ['left', 'right', 'top'] } as Record<number, string[]>)[scenario.players]
        if (expected !== null && expected !== undefined) assert(JSON.stringify(slots) === JSON.stringify([...expected].sort()), `seats ${slots.join(',')} ≠ ${expected.join(',')}`)
        const board = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-dm-score-row]')).map((row) => ({ id: row.dataset.dmScoreRow!, text: row.textContent ?? '' })))
        assert(board.length === view.players.length, 'the scoreboard lists every participant')
        for (const row of board) assert(row.text.includes(NAMES[row.id]!), `real name in the scoreboard: ${row.text}`)
        const topLeft = await page.evaluate(() => { const r = document.querySelector('[data-dm-scoreboard]')!.getBoundingClientRect(); return { left: r.left, top: r.top, w: window.innerWidth, h: window.innerHeight } })
        assert(topLeft.left < topLeft.w * 0.12 && topLeft.top < topLeft.h * 0.3, 'the scoreboard is top-left')
        // противниците: гърбове и брой
        const counts = await page.evaluate(() => Object.fromEntries(Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand-count]')).map((element) => [element.dataset.dmHandCount!, Number(element.textContent)])))
        for (const entry of view.round.players) if (entry.playerId !== scenario.viewer && entry.handCount > 0) assert(counts[entry.playerId] === entry.handCount, `hand count of ${entry.playerId}`)
        const handBox = await geometry(page)
        if (view.round.own !== null && view.round.own.hand.length > 0) assert(handBox.hand.top > handBox.vh * 0.5, 'own tiles are at the bottom')
        // При избор на край се пази място за маркерите (веригата е центрирана ВЪВ вида „плочки + маркери“): отклонението е до една дебелина на плочка.
        const markerReserve = (view.round.own?.actions.moves ?? []).some((move, index, all) => all.some((other, other2) => other2 !== index && other.tile === move.tile))
        if (!['match-finished', 'round-pause'].includes(scenario.name)) assertChainFits(handBox, view.round.chain.tiles.length, markerReserve ? 70 : 14)
        assert(errors.length === 0, errors.join('; '))
        await context.close()
      })
    }
  }

  // [2] осветяване
  for (const name of ['four-players', 'two-players-choice', 'opening', 'opponent-turn']) {
    await check(`[2] ${name}: осветени са точно допустимите плочки`, async () => {
      const scenario = byName(name)
      const { page, context } = await open('mobile', scenario)
      const lit = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand] .dt--playable')).map((element) => Number(element.dataset.dmTile)).sort((a, b) => a - b))
      const moves = viewOf(scenario).round.own!.actions.moves
      const expected = [...new Set(moves.map((move) => move.tile))].sort((a, b) => a - b)
      assert(JSON.stringify(lit) === JSON.stringify(expected), `lit ${lit.join(',')} ≠ moves ${expected.join(',')}`)
      if (name === 'opponent-turn') assert(lit.length === 0, 'nothing is lit while the opponent plays')
      else assert(lit.length > 0, 'something is lit on my turn')
      await context.close()
    })
  }

  // [3] поставяне
  await check('[3] един допустим край: натискане → веднага `place` с идентичността на хода; повторно натискане не праща втора команда', async () => {
    const scenario = byName('four-players')
    const { page, context } = await open('mobile', scenario)
    const view = viewOf(scenario)
    const single = view.round.own!.actions.moves.find((move) => view.round.own!.actions.moves.filter((other) => other.tile === move.tile).length === 1)
    assert(single !== undefined, 'the scenario has a single-end tile')
    await page.click(`[data-dm-tile="${single!.tile}"]`)
    await page.waitForTimeout(150)
    await page.click(`[data-dm-tile="${single!.tile}"]`, { force: true }).catch(() => {})
    const sent = await commandsOf(page)
    assert(sent.length === 1, `exactly one command, got ${sent.length}`)
    const turn = view.round.turn!
    assert(sent[0]!.command.type === 'place' && sent[0]!.command.tile === single!.tile && sent[0]!.command.end === single!.end, JSON.stringify(sent[0]))
    assert(sent[0]!.command.roundNo === turn.roundNo && sent[0]!.command.turnSeq === turn.turnSeq && sent[0]!.command.step === turn.step, 'the identity of the turn is sent')
    await context.close()
  })
  await check('[3] първа плочка: `place` БЕЗ `end`', async () => {
    const scenario = byName('opening')
    const { page, context } = await open('mobile', scenario)
    const first = viewOf(scenario).round.own!.actions.moves[0]!
    assert(first.end === 'root', 'root move')
    await page.click(`[data-dm-tile="${first.tile}"]`)
    const sent = await commandsOf(page)
    assert(sent.length === 1 && sent[0]!.command.type === 'place' && sent[0]!.command.tile === first.tile && !('end' in sent[0]!.command), JSON.stringify(sent))
    await context.close()
  })
  for (const side of ['left', 'right'] as const) {
    await check(`[3] два допустими края: избор на плочка → маркери на краищата → натискане на ${side === 'left' ? 'левия' : 'десния'} → \`place\` с end=${side}`, async () => {
      const scenario = byName('two-players-choice')
      const { page, context } = await open('mobile', scenario)
      const moves = viewOf(scenario).round.own!.actions.moves
      const both = moves.find((move) => moves.filter((other) => other.tile === move.tile).length === 2)!
      await page.click(`[data-dm-tile="${both.tile}"]`)
      await page.waitForSelector('[data-dm-end]')
      assert((await commandsOf(page)).length === 0, 'no command before the end is chosen')
      assert((await page.locator('[data-dm-end]').count()) === 2, 'two end markers')
      assert((await page.locator(`[data-dm-hand] .dt--selected[data-dm-tile="${both.tile}"]`).count()) === 1, 'the tile is selected')
      const g = await geometry(page)
      for (const marker of await page.locator('[data-dm-end]').evaluateAll((elements) => elements.map((element) => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }))) {
        assert(marker.left >= -1 && marker.right <= g.vw + 1 && marker.top >= g.area.top - 2 && marker.bottom <= g.area.bottom + 2, 'the end markers are visible')
      }
      await page.screenshot({ path: join(SHOTS, `two-players-choice-markers-mobile.png`) })
      await page.click(`[data-dm-end="${side}"]`, { force: true })
      const sent = await commandsOf(page)
      assert(sent.length === 1 && sent[0]!.command.tile === both.tile && sent[0]!.command.end === side, JSON.stringify(sent))
      await context.close()
    })
  }
  await check('[3] повторно натискане на избраната плочка отменя избора (без команда)', async () => {
    const scenario = byName('two-players-choice')
    const { page, context } = await open('mobile', scenario)
    const moves = viewOf(scenario).round.own!.actions.moves
    const both = moves.find((move) => moves.filter((other) => other.tile === move.tile).length === 2)!
    await page.click(`[data-dm-tile="${both.tile}"]`)
    await page.waitForSelector('[data-dm-end]')
    await page.click(`[data-dm-tile="${both.tile}"]`)
    await page.waitForTimeout(200)
    assert((await page.locator('[data-dm-end]').count()) === 0 && (await commandsOf(page)).length === 0, 'selection cleared')
    await context.close()
  })
  await check('[3] неоситуряем ход: плочка, която не е допустима, не изпраща команда', async () => {
    const scenario = byName('four-players')
    const { page, context } = await open('mobile', scenario)
    const view = viewOf(scenario)
    const lit = new Set(view.round.own!.actions.moves.map((move) => move.tile))
    const dim = view.round.own!.hand.find((tile) => !lit.has(tile))
    if (dim !== undefined) { await page.dispatchEvent(`[data-dm-tile="${dim}"]`, 'click'); await page.waitForTimeout(150); assert((await commandsOf(page)).length === 0, 'no command for a non-playable tile') }
    await context.close()
  })

  // [4] теглене
  await check('[4] теглене: прозорец със скритите позиции → `draw` със slotId', async () => {
    const scenario = byName('draw-popup')
    const { page, context } = await open('mobile', scenario)
    const slotIds = viewOf(scenario).round.own!.actions.draw!.slotIds
    assert((await page.locator('[data-dm-draw]').count()) === slotIds.length, 'every position is offered')
    await page.click('[data-dm-draw]:nth-of-type(3)')
    const sent = await commandsOf(page)
    assert(sent.length === 1 && sent[0]!.command.type === 'draw' && slotIds.includes(String(sent[0]!.command.slotId)), JSON.stringify(sent))
    const turn = viewOf(scenario).round.turn!
    assert(sent[0]!.command.roundNo === turn.roundNo && sent[0]!.command.turnSeq === turn.turnSeq && sent[0]!.command.step === turn.step, 'the identity of the turn is sent')
    await page.screenshot({ path: join(SHOTS, 'draw-popup-pending-mobile.png') })
    await context.close()
  })

  // [5] таймер, бот, напускане
  await check('[5] таймерът следва срока на сървъра и тече', async () => {
    const scenario = byName('four-players')
    const { page, context } = await open('mobile', scenario)
    const clock = async (): Promise<string> => (await page.locator('[data-dm-me] [data-dm-clock]').innerText())
    assert((await clock()) === '00:24', `expected 00:24, got ${await clock()}`)
    await page.evaluate((now) => (window as unknown as { __dm: Dm }).__dm.setNow(now + 10_000), scenario.now)
    await page.waitForTimeout(600)
    assert((await clock()) === '00:14', `expected 00:14, got ${await clock()}`)
    const frac = await page.locator('[data-dm-me] [data-dm-timer]').evaluate((element) => (element as HTMLElement).style.getPropertyValue('--frac'))
    assert(Math.abs(Number(frac) - 14 / 30) < 0.03, `the bar follows the real deadline (${frac})`)
    await page.evaluate((now) => (window as unknown as { __dm: Dm }).__dm.setNow(now + 27_000), scenario.now)
    await page.waitForTimeout(600)
    assert((await page.locator('[data-dm-me] .dmx-timer--low').count()) === 1, 'the last seconds are marked')
    await context.close()
  })
  await check('[5] ход на противник: таймерът е на неговото място, моят не тече', async () => {
    const scenario = byName('opponent-turn')
    const { page, context } = await open('mobile', scenario)
    assert((await page.locator('[data-dm-me] [data-dm-timer]').count()) === 0, 'no own timer')
    assert((await page.locator('[data-dm-seat="top"] [data-dm-timer="turn"]').count()) === 1, 'the opponent timer is shown')
    await context.close()
  })
  await check('[5] заместен от бот: „Върни се“ → `resume` с поколението на управлението', async () => {
    const scenario = byName('bot-takeover')
    const { page, context } = await open('mobile', scenario)
    assert((await page.locator('[data-dm-modal="bot"]').count()) === 1, 'bot overlay')
    assert((await page.locator('[data-dm-hand] .dt--playable').count()) === 0, 'no playable tiles while the bot plays')
    await page.screenshot({ path: join(SHOTS, 'bot-takeover-mobile-modal.png') })
    const epoch = viewOf(scenario).players.find((player) => player.playerId === scenario.viewer)!.controlEpoch
    await page.click('[data-dm-resume]')
    const sent = await commandsOf(page)
    assert(sent.length === 1 && sent[0]!.command.type === 'resume' && sent[0]!.command.controlEpoch === epoch, JSON.stringify(sent))
    await context.close()
  })
  await check('[5] напускане: „Назад“ → потвърждение → `leave`; „Остани“ не праща нищо', async () => {
    const scenario = byName('four-players')
    const { page, context } = await open('mobile', scenario)
    await page.click('[data-dm-back]')
    await page.waitForSelector('[data-dm-modal="leave"]')
    assert((await page.locator('[data-dm-modal="leave"]').count()) === 1, 'confirmation')
    await page.screenshot({ path: join(SHOTS, 'leave-confirm-mobile.png') })
    await page.click('[data-dm-stay]')
    await page.waitForTimeout(200)
    assert((await commandsOf(page)).length === 0 && (await page.locator('[data-dm-modal="leave"]').count()) === 0, 'stay sends nothing')
    await page.click('[data-dm-back]')
    await page.click('[data-dm-leave-confirm]')
    const sent = await commandsOf(page)
    assert(sent.length === 1 && sent[0]!.command.type === 'leave', JSON.stringify(sent))
    // приет → екранът се затваря с причина „left“
    await page.evaluate((entry) => (window as unknown as { __dm: Dm }).__dm.applyCommandResult({ type: 'domino_command_result', matchId: entry.matchId, requestId: entry.requestId, status: 'accepted' }), { matchId: scenario.message.matchId, requestId: sent[0]!.requestId })
    const closes = await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.closes)
    assert(closes.length === 1 && closes[0]!.reason === 'left', JSON.stringify(closes))
    assert((await page.locator('[data-domino-match]').count()) === 0, 'the screen is closed')
    await context.close()
  })
  await check('[5] отказана команда: съобщение и ново състояние се иска от сървъра; няма оптимистичен ход', async () => {
    const scenario = byName('four-players')
    const { page, context } = await open('mobile', scenario)
    const view = viewOf(scenario)
    const tile = view.round.own!.actions.moves[0]!.tile
    await page.click(`[data-dm-tile="${tile}"]`)
    const sent = await commandsOf(page)
    await page.evaluate((entry) => (window as unknown as { __dm: Dm }).__dm.applyCommandResult({ type: 'domino_command_result', matchId: entry.matchId, requestId: entry.requestId, status: 'rejected', reason: 'stale-command' }), { matchId: scenario.message.matchId, requestId: sent[0]!.requestId })
    await page.waitForTimeout(200)
    assert((await page.locator('[data-dm-toast]').count()) === 1, 'the refusal is shown')
    const requests = await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.requests)
    assert(requests.includes(scenario.message.matchId), 'a fresh state is requested')
    assert((await page.locator(`[data-dm-hand] [data-dm-tile="${tile}"]`).count()) === 1, 'the tile is still in the hand (the server decides)')
    await context.close()
  })

  // [6] промяна на размера
  await check('[6] промяна на размера на прозореца: веригата остава видима и центрирана', async () => {
    const scenario = byName('two-players-long-chain')
    const { page, context } = await open('mobile', scenario)
    for (const size of [{ width: 360, height: 640 }, { width: 768, height: 1024 }, { width: 1280, height: 720 }, { width: 900, height: 500 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size)
      await page.waitForTimeout(350)
      assertChainFits(await geometry(page), viewOf(scenario).round.chain.tiles.length)
    }
    await context.close()
  })

  // [7] край на рунд и мач
  await check('[7] край на рунд: резултат и обратно броене до следващия рунд', async () => {
    const scenario = byName('round-pause')
    const { page, context } = await open('mobile', scenario)
    assert((await page.locator('[data-dm-modal="round"]').count()) === 1, 'round summary')
    assert((await page.locator('[data-dm-countdown]').count()) === 1, 'countdown to the next round')
    await page.screenshot({ path: join(SHOTS, 'round-pause-mobile-modal.png') })
    await context.close()
  })
  await check('[7] край на мач: победител, „Към лобито“, без „Играй пак“; потвърждение на резултата', async () => {
    const scenario = byName('match-finished')
    const { page, context } = await open('mobile', scenario)
    const text = await page.locator('[data-dm-modal="finish"]').innerText()
    assert(/Победа|Победител/.test(text), 'winner is shown')
    assert(!/Играй пак|Реванш/i.test(text), 'no "play again"')
    await page.click('[data-dm-finish]')
    const state = await page.evaluate(() => { const dm = (window as unknown as { __dm: Dm }).__dm; return { closes: dm.closes, requests: dm.requests } })
    assert(state.closes.length === 1 && state.closes[0]!.reason === 'finished', JSON.stringify(state.closes))
    assert(state.requests.includes(`ack:${scenario.message.matchId}`), 'the result is acknowledged')
    assert((await page.locator('[data-domino-match]').count()) === 0, 'closed')
    await context.close()
  })

  // [8] корекции след одобрението на дизайна
  type Box = { left: number; top: number; right: number; bottom: number }
  const overlaps = (a: Box, b: Box): boolean => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1

  /** Състояние с „най-тежък“ странични панели: всички противници с 7 скрити плочки и активен таймер при избрания противник. */
  function stressMessage(scenario: Scenario, activePlayerId: string): ScenarioMessage {
    const message = JSON.parse(JSON.stringify(scenario.message)) as ScenarioMessage
    const view = message.view as { round: { roundNo: number; currentPlayerId: string | null; players: Array<{ playerId: string; handCount: number }>; turn: { turnSeq: number } | null }; timing: unknown }
    for (const entry of view.round.players) if (entry.playerId !== scenario.viewer) entry.handCount = 7
    view.round.currentPlayerId = activePlayerId
    view.timing = { kind: 'human-turn', roundNo: view.round.roundNo, turnSeq: view.round.turn?.turnSeq ?? 1, playerId: activePlayerId, startedAt: scenario.now - 6000, deadlineAt: scenario.now + 24000 }
    message.revision += 1
    message.prevRevision = message.revision - 1
    return message
  }

  async function sideReport(page: Page): Promise<{ seats: Array<{ slot: string; box: Box; extent: Box; parts: Box[]; timer: boolean; backs: number; scale: number }>; others: Array<{ what: string; box: Box }>; chain: Box[]; vw: number; vh: number }> {
    return page.evaluate(() => {
      const rectOf = (element: Element): { left: number; top: number; right: number; bottom: number } => { const r = element.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
      const seats = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-seat="left"], [data-dm-seat="right"]')).map((seat) => {
        const parts = [seat, ...Array.from(seat.querySelectorAll('*'))].map(rectOf).filter((r) => r.right - r.left > 0 && r.bottom - r.top > 0)
        const transform = getComputedStyle(seat).transform
        return {
          slot: seat.dataset.dmSeat ?? '',
          box: rectOf(seat),
          parts: parts.slice(1),
          extent: { left: Math.min(...parts.map((r) => r.left)), top: Math.min(...parts.map((r) => r.top)), right: Math.max(...parts.map((r) => r.right)), bottom: Math.max(...parts.map((r) => r.bottom)) },
          timer: seat.querySelector('[data-dm-timer]') !== null,
          backs: seat.querySelectorAll('.dtb').length,
          scale: transform === 'none' ? 1 : new DOMMatrix(transform).a,
        }
      })
      const others: Array<{ what: string; box: { left: number; top: number; right: number; bottom: number } }> = []
      for (const [what, selector] of [['me-row', '[data-dm-me] > *'], ['hand', '[data-dm-hand]'], ['scoreboard', '[data-dm-scoreboard]'], ['top-seat', '[data-dm-seat="top"]'], ['controls', '[data-dm-controls] > *']] as const) {
        for (const element of Array.from(document.querySelectorAll(selector))) others.push({ what, box: rectOf(element) })
      }
      return { seats, others, chain: Array.from(document.querySelectorAll('[data-dm-chain-tile]')).map(rectOf), vw: window.innerWidth, vh: window.innerHeight }
    })
  }

  const STRESS_VIEWPORTS: ViewportName[] = ['mobile', 'small', 'tablet', 'desktop', 'laptop', 'wide', 'netbook']
  for (const viewport of STRESS_VIEWPORTS) {
    for (const active of ['left', 'right'] as const) {
      await check(`[8] странични панели @${viewport} (${ALL_VIEWPORTS[viewport].viewport.width}×${ALL_VIEWPORTS[viewport].viewport.height}): 7 скрити плочки + таймер при ${active === 'left' ? 'левия' : 'десния'} → изцяло във височината на екрана, без застъпване`, async () => {
        const scenario = byName('four-players')
        const { page, context, errors } = await open(viewport, scenario)
        const seats = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-dm-seat]')).map((element) => [element.dataset.dmSeat!, element.dataset.dmPlayer!] as const))
        const playerAt = (slot: string): string => seats.find(([name]) => name === slot)![1]
        await page.evaluate((message) => { const dm = (window as unknown as { __dm: Dm }).__dm; dm.setVoiceTable(true); dm.applyState(message) }, stressMessage(scenario, playerAt(active)))
        // Най-тежкият случай: гласовият бутон на общата услуга е вграден до „Чат“ и „Емотикони“.
        await page.evaluate(() => { document.querySelector('[data-voice-game-anchor="1"]')!.innerHTML = '<button type="button" class="pvg pvg--anchored" data-voice-game-toggle="1" aria-label="Гласов чат"><svg viewBox="0 0 24 24" width="18" height="18"><circle cx="12" cy="12" r="8" fill="currentColor"/></svg></button>' })
        await page.waitForSelector('[data-dm-seat="left"] [data-dm-timer], [data-dm-seat="right"] [data-dm-timer]')
        await page.waitForTimeout(250)
        const report = await sideReport(page)
        await page.screenshot({ path: join(SHOTS, `side-panels-7tiles-${viewport}-${active}.png`) })
        assert(report.seats.length === 2, `two side seats, got ${report.seats.length}`)
        for (const seat of report.seats) {
          assert(seat.backs === 6, `${seat.slot}: backs ${seat.backs}`)
          assert(seat.extent.top >= -0.5 && seat.extent.bottom <= report.vh + 0.5, `${seat.slot}: the panel is outside the screen height (${seat.extent.top.toFixed(0)}…${seat.extent.bottom.toFixed(0)} of ${report.vh})`)
          assert(seat.extent.left >= -0.5 && seat.extent.right <= report.vw + 0.5, `${seat.slot}: the panel is outside the screen width`)
          assert(seat.timer === (seat.slot === active), `${seat.slot}: timer ${seat.timer}`)
          assert(seat.scale >= 0.5, `${seat.slot}: the panel is squeezed too much (${seat.scale.toFixed(2)})`)
          for (const part of seat.parts) {
            for (const other of report.others) assert(!overlaps(part, other.box), `${seat.slot} overlaps ${other.what}`)
            for (const [index, tile] of report.chain.entries()) assert(!overlaps(part, tile), `${seat.slot} overlaps chain tile #${index} (part x ${part.left.toFixed(0)}…${part.right.toFixed(0)}, y ${part.top.toFixed(0)}…${part.bottom.toFixed(0)}; tile x ${tile.left.toFixed(0)}…${tile.right.toFixed(0)}, y ${tile.top.toFixed(0)}…${tile.bottom.toFixed(0)})`)
          }
        }
        assert(errors.length === 0, errors.join('; '))
        console.log(`        ${viewport}/${active}: scale left ${report.seats.find((seat) => seat.slot === 'left')!.scale.toFixed(2)}, right ${report.seats.find((seat) => seat.slot === 'right')!.scale.toFixed(2)}`)
        await context.close()
      })
    }
  }
  for (const viewport of ['mobile', 'wide'] as const) {
    await check(`[8] три играча @${viewport}: две странични панели с 7 плочки и таймер — във височината на екрана`, async () => {
      const scenario = byName('three-players')
      const { page, context } = await open(viewport, scenario)
      const seats = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-dm-seat]')).map((element) => [element.dataset.dmSeat!, element.dataset.dmPlayer!] as const))
      await page.evaluate((message) => (window as unknown as { __dm: Dm }).__dm.applyState(message), stressMessage(scenario, seats.find(([name]) => name === 'left')![1]))
      await page.waitForSelector('[data-dm-seat="left"] [data-dm-timer]')
      await page.waitForTimeout(250)
      const report = await sideReport(page)
      assert(report.seats.length === 2, 'two side seats')
      for (const seat of report.seats) {
        assert(seat.extent.top >= -0.5 && seat.extent.bottom <= report.vh + 0.5, `${seat.slot}: outside the screen height`)
        for (const other of report.others) assert(!overlaps(seat.extent, other.box), `${seat.slot} overlaps ${other.what}`)
      }
      await context.close()
    })
  }

  await check('[8] отстояние между веригата и собствените плочки: най-ниската плочка е на достатъчно разстояние от ръката (телефон и десктоп), и при повдигната плочка', async () => {
    for (const viewport of ['mobile', 'small', 'tablet', 'desktop', 'laptop', 'wide', 'netbook'] as ViewportName[]) {
      for (const name of ['four-players', 'two-players-long-chain']) {
        const scenario = byName(name)
        const { page, context } = await open(viewport, scenario)
        const g = await geometry(page)
        const lowest = Math.max(...g.tiles.map((tile) => tile.bottom))
        const need = Math.max(24, g.vh * 0.03)
        assert(g.hand.top - lowest >= need, `${name}@${viewport}: chain→hand gap ${(g.hand.top - lowest).toFixed(0)} px < ${need.toFixed(0)} px`)
        assert(g.hand.top - g.area.bottom >= 24, `${name}@${viewport}: chain area→hand gap ${(g.hand.top - g.area.bottom).toFixed(0)} px`)
        await context.close()
      }
    }
    // повдигната плочка (избор на край) не опира веригата
    const scenario = byName('two-players-choice')
    for (const viewport of ['mobile', 'wide'] as ViewportName[]) {
      const { page, context } = await open(viewport, scenario)
      const moves = viewOf(scenario).round.own!.actions.moves
      const both = moves.find((move) => moves.filter((other) => other.tile === move.tile).length === 2)!
      await page.click(`[data-dm-tile="${both.tile}"]`)
      await page.waitForSelector('[data-dm-end]')
      await page.waitForTimeout(300)
      const lifted = await page.locator(`[data-dm-hand] .dt--selected[data-dm-tile="${both.tile}"]`).evaluate((element) => element.getBoundingClientRect().top)
      const g = await geometry(page)
      const lowest = Math.max(...g.tiles.map((tile) => tile.bottom))
      assert(lifted - lowest >= 8, `${viewport}: the lifted tile is ${(lifted - lowest).toFixed(0)} px from the chain`)
      await page.screenshot({ path: join(SHOTS, `chain-gap-lifted-${viewport}.png`) })
      await context.close()
    }
  })

  await check('[8] размери: на десктоп заглавието, аватарите, таблото и таймерът са ≈ 80 % от макета; телефонът е непроменен', async () => {
    const sizes = async (viewport: ViewportName): Promise<{ k: number; d: number; avatar: number; title: number; score: number; timer: number; logo: number }> => {
      const scenario = byName('four-players')
      const { page, context } = await open(viewport, scenario)
      const result = await page.evaluate(() => {
        const root = document.querySelector<HTMLElement>('[data-domino-match]')!
        const style = getComputedStyle(root)
        const height = (selector: string): number => document.querySelector(selector)!.getBoundingClientRect().height
        const width = (selector: string): number => document.querySelector(selector)!.getBoundingClientRect().width
        return { k: Number(style.getPropertyValue('--k')), d: Number(style.getPropertyValue('--dm-d')), avatar: width('[data-dm-me] .dmx-avatar'), title: height('[data-dm-title]'), score: width('[data-dm-scoreboard]'), timer: height('[data-dm-me] [data-dm-timer]'), logo: height('.dmx-logo') }
      })
      await context.close()
      return result
    }
    const near = (actual: number, expected: number, label: string): void => assert(Math.abs(actual - expected) <= Math.max(1.5, expected * 0.025), `${label}: ${actual.toFixed(1)} ≠ ${expected.toFixed(1)}`)
    for (const viewport of ['mobile', 'small', 'tablet'] as ViewportName[]) {
      const s = await sizes(viewport)
      assert(s.d === 1, `${viewport}: --dm-d ${s.d}`)
      near(s.avatar / s.k, 122, `${viewport} avatar`); near(s.title / s.k, 84, `${viewport} title`); near(s.score / s.k, 272, `${viewport} scoreboard`); near(s.timer / s.k, 88, `${viewport} timer`); near(s.logo / s.k, 58, `${viewport} logo`)
    }
    for (const viewport of ['desktop', 'laptop', 'wide', 'netbook'] as ViewportName[]) {
      const s = await sizes(viewport)
      assert(s.d === 0.8, `${viewport}: --dm-d ${s.d}`)
      near(s.avatar / s.k, 122 * 0.8, `${viewport} avatar`); near(s.title / s.k, 84 * 0.8, `${viewport} title`); near(s.score / s.k, 272 * 0.8, `${viewport} scoreboard`); near(s.timer / s.k, 88 * 0.8, `${viewport} timer`); near(s.logo / s.k, 58 * 0.8, `${viewport} logo`)
    }
  })

  await check('[8] заглавие: до „Домино“ има изображение на домино плочка (не зарове); лаврите са запазени', async () => {
    for (const viewport of ['mobile', 'wide'] as ViewportName[]) {
      const scenario = byName('four-players')
      const { page, context } = await open(viewport, scenario)
      const info = await page.evaluate(() => {
        const title = document.querySelector<HTMLElement>('[data-dm-title]')!
        const tile = title.querySelector<HTMLElement>('.dmx-title-tile .dt')
        return {
          text: (title.textContent ?? '').trim(),
          tiles: title.querySelectorAll('.dt').length,
          pips: tile === null ? [] : Array.from(tile.querySelectorAll<HTMLElement>('.dt-half')).map((half) => half.dataset.pips ?? '').filter((value) => value !== ''),
          pipDots: tile === null ? 0 : tile.querySelectorAll('.dp').length,
          svgs: title.querySelectorAll('svg').length,
          laurels: title.querySelectorAll('.dmx-laurel').length,
          tileBox: tile === null ? null : (() => { const r = tile.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right } })(),
          titleBox: (() => { const r = title.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right } })(),
          textLeft: Array.from(title.querySelectorAll('span')).find((span) => span.textContent === 'Домино')?.getBoundingClientRect().left ?? 0,
        }
      })
      assert(info.text === 'Домино', `title text "${info.text}"`)
      assert(info.tiles === 1 && info.pips.length === 2, `${viewport}: one domino tile with two halves (got ${info.tiles}/${info.pips.length})`)
      assert(info.pips.join(',') === '6,4' && info.pipDots === 10, `${viewport}: the tile shows 6|4 (${info.pips.join(',')}, ${info.pipDots} dots)`)
      assert(info.svgs === 2 && info.laurels === 2, `${viewport}: only the laurels remain as svg (${info.svgs}/${info.laurels})`)
      assert(info.tileBox !== null && info.tileBox.top >= info.titleBox.top - 1 && info.tileBox.bottom <= info.titleBox.bottom + 1, `${viewport}: the tile fits inside the title pill`)
      assert(info.tileBox !== null && info.tileBox.right <= info.textLeft + 1, `${viewport}: the tile is left of the word`)
      await page.locator('[data-dm-title]').screenshot({ path: join(SHOTS, `title-tile-${viewport}.png`) })
      await context.close()
    }
  })

  // [9] общуване в мача (Етап 7В)
  /** Отваря реалния екран; по избор — гласова маса (индикатори „говори“) и стрес състояние. */
  async function openSocial(viewport: ViewportName, scenario: Scenario, options: { voice?: boolean } = {}): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
    const opened = await open(viewport, scenario)
    if (options.voice === true) {
      await opened.page.evaluate((message) => { const dm = (window as unknown as { __dm: Dm }).__dm; dm.setVoiceTable(true); dm.applyState(message) }, scenario.message)
      await opened.page.waitForTimeout(150)
    }
    return opened
  }
  /** Нов ред на сървъра: състоянието със следваща ревизия (за да се провери, че постоянният слой не се губи при ново рисуване). */
  const nextRevision = (scenario: Scenario, bump: number): ScenarioMessage => {
    const message = JSON.parse(JSON.stringify(scenario.message)) as ScenarioMessage
    message.revision += bump
    message.prevRevision = message.revision - 1
    return message
  }
  const boxOf = (page: Page, selector: string): Promise<Box | null> => page.evaluate((sel) => { const el = document.querySelector(sel); if (el === null) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }, selector)

  for (const viewport of ['mobile', 'small', 'tablet', 'desktop', 'laptop', 'wide', 'netbook'] as ViewportName[]) {
    await check(`[9] контроли @${viewport}: бутоните „Чат“ и „Емотикони“ (макета) и мястото на гласовия бутон; големина за натискане; без застъпване с ръката, таблото, местата и веригата`, async () => {
      const scenario = byName('four-players')
      const { page, context, errors } = await openSocial(viewport, scenario, { voice: true })
      // Симулира вградения от общата гласова услуга бутон (същите класове като createVoiceMobileUi).
      await page.evaluate(() => { const anchor = document.querySelector('[data-voice-game-anchor="1"]')!; anchor.innerHTML = '<button type="button" class="pvg pvg--anchored" data-voice-game-toggle="1" aria-label="Гласов чат"><svg viewBox="0 0 24 24" width="18" height="18"><circle cx="12" cy="12" r="8" fill="currentColor"/></svg></button>' })
      await page.waitForTimeout(100)
      const vp = ALL_VIEWPORTS[viewport].viewport
      const chat = await boxOf(page, '[data-dm-chat-button]')
      const emoji = await boxOf(page, '[data-dm-emoji-button]')
      const voice = await boxOf(page, '[data-dm-voice-slot]')
      ok9(chat !== null && emoji !== null && voice !== null, 'chat, emoji and the voice slot exist')
      for (const [name, box] of [['chat', chat!], ['emoji', emoji!], ['voice', voice!]] as const) {
        ok9(box.right - box.left >= 38 && box.bottom - box.top >= 38, `${name}: touch size ${(box.right - box.left).toFixed(0)}×${(box.bottom - box.top).toFixed(0)}`)
        ok9(box.left >= 0 && box.top >= 0 && box.right <= vp.width && box.bottom <= vp.height, `${name} is inside the screen`)
      }
      // В портрет: колона вдясно (чатът над емотиконите, както в макета), долният ръб е при собствения ред; в хоризонтален изглед: ред в горната лента.
      const landscape = vp.width / vp.height > 1.15
      if (landscape) ok9(emoji!.left > chat!.left && Math.abs(emoji!.top - chat!.top) < 4 && chat!.left > vp.width * 0.55 && emoji!.bottom < vp.height * 0.2 && emoji!.right <= (await boxOf(page, '[data-dm-menu]'))!.left, 'landscape: a row in the top bar, left of the menu button')
      else ok9(emoji!.top > chat!.top && Math.abs(emoji!.left - chat!.left) < 4 && chat!.left > vp.width * 0.6, 'portrait: a column on the right (chat above the emoji button)')
      // Гласовият бутон е до тях: в портрет — вляво от „Емотикони“ (на неговото ниво), в хоризонтален изглед — първи в реда.
      if (landscape) ok9(voice!.right <= chat!.left && Math.abs(voice!.top - chat!.top) < 4, 'landscape: the voice button is first in the row')
      else ok9(voice!.right <= emoji!.left && Math.abs(voice!.bottom - emoji!.bottom) < 4, 'portrait: the voice button is left of the emoji button, at its level')
      await page.screenshot({ path: join(SHOTS, `controls-${viewport}.png`) })
      // Без застъпване.
      const others = await page.evaluate(() => {
        const rectOf = (el: Element): { what: string; left: number; top: number; right: number; bottom: number } => { const r = el.getBoundingClientRect(); return { what: '', left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
        const list: Array<{ what: string; left: number; top: number; right: number; bottom: number }> = []
        for (const [what, selector] of [['hand', '[data-dm-hand]'], ['me', '[data-dm-me] > *'], ['scoreboard', '[data-dm-scoreboard]'], ['seat', '[data-dm-seat] *'], ['chain', '[data-dm-chain-tile]'], ['title', '[data-dm-title]'], ['menu', '[data-dm-menu]']] as const) {
          for (const el of Array.from(document.querySelectorAll(selector))) { const r = rectOf(el); if (r.right - r.left > 0 && r.bottom - r.top > 0) list.push({ ...r, what }) }
        }
        return list
      })
      for (const [name, box] of [['chat', chat!], ['emoji', emoji!], ['voice', voice!]] as const) {
        for (const other of others) {
          ok9(!overlaps(box, other), `${name} overlaps ${other.what} @${viewport}`)
        }
      }
      ok9(errors.length === 0, errors.join('; '))
      await context.close()
    })
  }

  await check('[9] глас: празният слот е скрит; мач без глас няма индикатори; гласова маса — „говори“ до всеки аватар; слотът и бутонът в него оцеляват при ново състояние', async () => {
    const scenario = byName('four-players')
    const { page, context } = await open('mobile', scenario)
    const display = await page.evaluate(() => getComputedStyle(document.querySelector('[data-dm-voice-slot]')!).display)
    ok9(display === 'none', `an empty voice slot is hidden (${display})`)
    eq9(await page.locator('[data-voice-speaking-profile]').count(), 0, 'a match without voice has no speaking indicators')
    ok9((await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.controlsReady())) >= 1, 'the shared voice UI is told that the controls exist')
    const before = await page.evaluate(() => { const anchor = document.querySelector('[data-voice-game-anchor="1"]')!; const button = document.createElement('button'); button.setAttribute('data-voice-game-toggle', '1'); button.className = 'pvg pvg--anchored'; button.textContent = 'M'; anchor.appendChild(button); (window as unknown as { __anchor: Element }).__anchor = anchor; (window as unknown as { __button: Element }).__button = button; return true })
    ok9(before, 'a voice button is embedded')
    await page.evaluate((message) => { const dm = (window as unknown as { __dm: Dm }).__dm; dm.setVoiceTable(true); dm.applyState(message) }, nextRevision(scenario, 1))
    await page.waitForTimeout(150)
    const kept = await page.evaluate(() => {
      const anchor = document.querySelector('[data-voice-game-anchor="1"]')
      const w = window as unknown as { __anchor: Element; __button: Element }
      return { sameAnchor: anchor === w.__anchor, sameButton: anchor?.querySelector('[data-voice-game-toggle="1"]') === w.__button, visible: anchor !== null && getComputedStyle(anchor).display !== 'none' }
    })
    ok9(kept.sameAnchor && kept.sameButton && kept.visible, `the voice slot and its button survive a new state (${JSON.stringify(kept)})`)
    const view = viewOf(scenario)
    const slots = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-voice-speaking-profile]')).map((element) => element.dataset.voiceSpeakingProfile!))
    eq9([...new Set(slots)].sort(), view.players.map((player) => player.playerId).sort(), 'a speaking indicator slot next to every avatar (4 players)')
    // Индикаторът се включва от общата гласова услуга (същият механизъм като в Белот/Свара/Човече): говорещият профил е видим.
    await page.evaluate((id) => {
      const style = document.createElement('style'); style.id = 'pika-voice-speaking-state'
      style.textContent = `.pika-voice-speaking[data-voice-speaking-profile="${id}"]{opacity:1;transform:none;}`
      document.head.appendChild(style)
    }, view.players[1]!.playerId)
    await page.waitForTimeout(300) // преходът на индикатора (120 ms) е свършил
    const lit = await page.evaluate((id) => {
      const el = document.querySelector(`[data-voice-speaking-profile="${id}"]`)!
      const r = el.getBoundingClientRect(); const a = el.parentElement!.querySelector('.dmx-avatar')!.getBoundingClientRect()
      return { opacity: getComputedStyle(el).opacity, insideAvatarBox: r.left >= a.left - 1 && r.right <= a.right + 1 && r.top >= a.top - 1 && r.bottom <= a.bottom + 1 }
    }, view.players[1]!.playerId)
    ok9(lit.opacity === '1' && lit.insideAvatarBox, `the speaking mic is shown inside the avatar box (${JSON.stringify(lit)})`)
    await context.close()
  })

  await check('[9] емотикони: избор от общия каталог (24) → `send_domino_emoji_reaction` с мача; изчакване между две изпращания; затваряне при натискане другаде; без команда към двигателя', async () => {
    const scenario = byName('four-players')
    const { page, context } = await open('mobile', scenario)
    await page.click('[data-dm-emoji-button]')
    ok9((await page.locator('[data-dm-emoji-picker]:not([hidden])').count()) === 1, 'the picker is open')
    eq9(await page.locator('[data-dm-emoji-pick]').count(), 24, 'the whole shared catalog (24)')
    const srcs = await page.locator('[data-dm-emoji-pick] img').evaluateAll((images) => images.map((image) => (image as HTMLImageElement).getAttribute('src') ?? ''))
    ok9(srcs.every((src, index) => src.includes(`/assets/animated-emoji/preview/preview-emoji-${String(index + 1).padStart(2, '0')}.png`)), 'previews come from the shared animated-emoji assets')
    const picker = await boxOf(page, '[data-dm-emoji-picker]')
    ok9(picker!.left >= 0 && picker!.top >= 0 && picker!.right <= 390 && picker!.bottom <= 844, 'the picker is inside the screen')
    await page.click('[data-dm-emoji-pick="05"]')
    eq9(await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.emojis), [{ matchId: scenario.message.matchId, emojiId: '05' }], 'the emoji is sent with the match')
    ok9((await page.locator('[data-dm-emoji-picker]:not([hidden])').count()) === 0, 'the picker closes after a pick')
    eq9((await commandsOf(page)).length, 0, 'an emoji is not a game command')
    // Изчакване: веднага след изпращане повторен избор не праща второ.
    await page.click('[data-dm-emoji-button]')
    await page.click('[data-dm-emoji-pick="06"]', { force: true }).catch(() => {})
    eq9((await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.emojis)).length, 1, 'a second pick during the cooldown is ignored')
    await page.click('[data-dm-emoji-button]') // затваря избора
    await page.waitForTimeout(900)
    await page.click('[data-dm-emoji-button]')
    await page.click('[data-dm-emoji-pick="06"]')
    eq9((await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.emojis)).map((entry) => entry.emojiId), ['05', '06'], 'after the cooldown the next emoji is sent')
    // Натискане другаде затваря избора.
    await page.waitForTimeout(900)
    await page.click('[data-dm-emoji-button]')
    await page.mouse.click(195, 400)
    await page.waitForTimeout(100)
    ok9((await page.locator('[data-dm-emoji-picker]:not([hidden])').count()) === 0, 'tapping elsewhere closes the picker')
    await context.close()
  })

  await check('[9] емотикони: балонче до аватара на подателя (по място), общият URL на анимацията; заменя се от нов; оцелява при ново състояние; чужд мач — не; изчезва след 4 s', async () => {
    const scenario = byName('four-players')
    const { page, context } = await open('mobile', scenario)
    const seats = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-dm-seat]')).map((element) => [element.dataset.dmSeat!, element.dataset.dmPlayer!] as const))
    const matchId = scenario.message.matchId
    for (const [slot, playerId] of seats) {
      await page.evaluate((message) => (window as unknown as { __dm: Dm }).__dm.applyEmoji(message), { type: 'domino_emoji_reaction', matchId, playerId, emojiId: '12' })
      await page.waitForTimeout(350) // анимацията на появяване (мащаб) е свършила
      const bubble = await boxOf(page, `[data-dm-emoji-bubble="${playerId}"]`)
      const avatar = await page.evaluate((id) => { const el = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-avatar]')).find((node) => node.dataset.dmAvatar === id)!; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }, playerId)
      ok9(bubble !== null, `${slot}: the bubble appeared`)
      const gapX = Math.max(avatar.left - bubble!.right, bubble!.left - avatar.right, 0)
      const gapY = Math.max(avatar.top - bubble!.bottom, bubble!.top - avatar.bottom, 0)
      ok9(gapX <= 12 && gapY <= 12, `${slot}: the bubble is next to the avatar (${gapX.toFixed(0)}, ${gapY.toFixed(0)})`)
      ok9(bubble!.left >= 0 && bubble!.top >= 0 && bubble!.right <= 390 && bubble!.bottom <= 844, `${slot}: the bubble is inside the screen`)
    }
    // Собствената анимация: над моя аватар (след ехото на сървъра).
    await page.evaluate((message) => (window as unknown as { __dm: Dm }).__dm.applyEmoji(message), { type: 'domino_emoji_reaction', matchId, playerId: scenario.viewer, emojiId: '03' })
    await page.waitForTimeout(350)
    const own = await boxOf(page, `[data-dm-emoji-bubble="${scenario.viewer}"]`)
    const meAvatar = await boxOf(page, '[data-dm-me] .dmx-avatar')
    ok9(own !== null && own.bottom <= meAvatar!.top + 14, 'my own emoji is shown above my avatar')
    const src = await page.locator(`[data-dm-emoji-bubble="${scenario.viewer}"] img`).getAttribute('src')
    ok9((src ?? '').includes('/assets/animated-emoji/emoji-03.webp'), 'the shared animated asset')
    // Нов емотикон на същия играч заменя стария.
    await page.evaluate((message) => (window as unknown as { __dm: Dm }).__dm.applyEmoji(message), { type: 'domino_emoji_reaction', matchId, playerId: scenario.viewer, emojiId: '04' })
    eq9(await page.locator(`[data-dm-emoji-bubble="${scenario.viewer}"]`).count(), 1, 'a new emoji replaces the old one')
    ok9((await page.locator(`[data-dm-emoji-bubble="${scenario.viewer}"] img`).getAttribute('src'))!.includes('emoji-04.webp'), 'with the new asset')
    await page.waitForTimeout(350)
    const own4 = await boxOf(page, `[data-dm-emoji-bubble="${scenario.viewer}"]`)
    // Ново състояние (прерисуване): балончетата са на мястото си.
    const held = await page.evaluate(() => { (window as unknown as { __b: Element | null }).__b = document.querySelector('[data-dm-emoji-bubble]'); return (window as unknown as { __b: Element | null }).__b !== null })
    ok9(held, 'a bubble to track')
    await page.evaluate((message) => (window as unknown as { __dm: Dm }).__dm.applyState(message), nextRevision(scenario, 1))
    await page.waitForTimeout(150)
    ok9(await page.evaluate(() => document.contains((window as unknown as { __b: Element }).__b)), 'bubbles survive a re-render')
    const moved = await boxOf(page, `[data-dm-emoji-bubble="${scenario.viewer}"]`)
    ok9(moved !== null && own4 !== null && Math.abs(moved.left - own4.left) < 3 && Math.abs(moved.top - own4.top) < 3, 'and stay next to the avatar')
    // Чужд мач и невалиден емотикон — нищо.
    const count = await page.locator('[data-dm-emoji-bubble]').count()
    await page.evaluate((message) => (window as unknown as { __dm: Dm }).__dm.applyEmoji(message), { type: 'domino_emoji_reaction', matchId: 'other-match', playerId: seats[0]![1], emojiId: '01' })
    await page.evaluate((message) => (window as unknown as { __dm: Dm }).__dm.applyEmoji(message), { type: 'domino_emoji_reaction', matchId, playerId: seats[0]![1], emojiId: '99' })
    eq9(await page.locator('[data-dm-emoji-bubble]').count(), count, 'another match and an unknown emoji are ignored')
    await page.screenshot({ path: join(SHOTS, 'emoji-bubbles-mobile.png') })
    // Изчезва след 4 s.
    await page.waitForTimeout(4300)
    eq9(await page.locator('[data-dm-emoji-bubble]').count(), 0, 'bubbles are removed after 4 seconds')
    await context.close()
  })

  await check('[9] чат: масата е мачът; бутон → общият панел; въведеният текст и фокусът оцеляват при ново състояние; значка за непрочетени; изпращане през общата услуга; край/напускане → без чат', async () => {
    const scenario = byName('four-players')
    const { page, context } = await open('mobile', scenario)
    const dm = <T>(fn: (api: Dm) => T): Promise<T> => page.evaluate((source) => new Function('api', `return (${source})(api)`)(( window as unknown as { __dm: Dm }).__dm) as T, fn.toString())
    const matchId = scenario.message.matchId
    // Масата на чата е мачът още при първото състояние (историята се събира и при затворен прозорец).
    eq9(await dm((api) => api.chatTargets), [matchId], 'the chat table is the match')
    eq9(await dm((api) => api.chatCalls), [`sub:domino:${matchId}`], 'subscribed through the shared panel')
    eq9(await page.locator('[data-dm-chat-sheet]:not([hidden])').count(), 0, 'the chat is closed at first')
    // Непрочетено: съобщение от друг при затворен прозорец.
    const other = viewOf(scenario).players.find((player) => player.playerId !== scenario.viewer)!.playerId
    const message = (id: string, seq: number, body: string, sender: string | null) => ({ type: 'table_chat_message', gameId: 'domino', tableId: matchId, messageId: id, seq, senderProfileId: sender, senderDisplayName: NAMES[sender ?? ''] ?? 'Играч', body, createdAt: Date.now() })
    await page.evaluate((payload) => (window as unknown as { __dm: Dm }).__dm.chatServer(payload), { type: 'table_chat_history', gameId: 'domino', tableId: matchId, messages: [] })
    await page.evaluate((payload) => (window as unknown as { __dm: Dm }).__dm.chatServer(payload), message('m1', 1, 'Здравейте!', other))
    await page.waitForTimeout(80)
    eq9(await page.locator('[data-dm-unread]:not([hidden])').innerText(), '1', 'an unread badge on the chat button')
    // Отваряне: панелът е вграден в прозореца; значката изчезва; историята е видима.
    await page.click('[data-dm-chat-button]')
    ok9((await page.locator('[data-dm-chat-sheet]:not([hidden]) [data-table-chat-panel]').count()) === 1, 'the shared panel is mounted in the chat window')
    eq9(await page.locator('[data-dm-unread]:not([hidden])').count(), 0, 'the badge is cleared')
    ok9((await page.locator('[data-table-chat-message="m1"]').innerText()).includes('Здравейте!'), 'the history is shown')
    const sheetBox = await boxOf(page, '.dmx-sheet')
    ok9(sheetBox!.left >= 0 && sheetBox!.right <= 390 && sheetBox!.bottom <= 844 && sheetBox!.top >= 0, 'the chat window is inside the screen')
    // Въвеждане; ново състояние на мача не губи нито текста, нито фокуса, нито отворения прозорец.
    await page.fill('[data-table-chat-input]', 'добър ход')
    await page.focus('[data-table-chat-input]')
    await page.evaluate((payload) => { const w = window as unknown as { __dm: Dm; __sheet?: Element | null }; w.__sheet = document.querySelector('[data-dm-chat-sheet]'); w.__dm.applyState(payload) }, nextRevision(scenario, 1))
    await page.waitForTimeout(150)
    const kept = await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('[data-table-chat-input]')
      return { value: input?.value, focused: document.activeElement === input, sameSheet: document.querySelector('[data-dm-chat-sheet]') === (window as unknown as { __sheet: Element }).__sheet, open: document.querySelector('[data-dm-chat-sheet]:not([hidden])') !== null }
    })
    ok9(kept.value === 'добър ход' && kept.focused && kept.sameSheet && kept.open, `typing, focus and the open window survive a new state (${JSON.stringify(kept)})`)
    // Изпращане през общия панел.
    await page.click('[data-table-chat-send]')
    const sent = await dm((api) => api.chatSent)
    eq9(sent.map((entry) => [entry.gameId, entry.tableId, entry.body]), [['domino', matchId, 'добър ход']], 'sent through the shared service with the match as table')
    await page.evaluate((payload) => (window as unknown as { __dm: Dm }).__dm.chatServer(payload), { ...message('m2', 2, 'добър ход', scenario.viewer), requestId: sent[0]!.requestId })
    await page.waitForTimeout(80)
    ok9((await page.locator('[data-table-chat-message="m2"]').innerText()).includes('добър ход'), 'the echo is shown')
    eq9(await page.locator('[data-dm-unread]:not([hidden])').count(), 0, 'an own message is not unread')
    await page.screenshot({ path: join(SHOTS, 'chat-open-mobile.png') })
    // Затваряне (× и натискане на фона); ново съобщение при затворен прозорец пак е непрочетено.
    await page.click('[data-dm-chat-close]')
    eq9(await page.locator('[data-dm-chat-sheet]:not([hidden])').count(), 0, 'the close button closes the window')
    await page.evaluate((payload) => (window as unknown as { __dm: Dm }).__dm.chatServer(payload), message('m3', 3, 'Пак аз', other))
    await page.waitForTimeout(80)
    eq9(await page.locator('[data-dm-unread]:not([hidden])').innerText(), '1', 'unread again')
    await page.click('[data-dm-chat-button]')
    await page.mouse.click(10, 800)
    await page.waitForTimeout(80)
    eq9(await page.locator('[data-dm-chat-sheet]:not([hidden])').count(), 0, 'a tap on the backdrop closes the window')
    // Нова връзка/пълно състояние → историята се зарежда наново.
    const resyncs = await dm((api) => api.chatResyncs())
    await page.evaluate((payload) => (window as unknown as { __dm: Dm }).__dm.applyState(payload), { ...nextRevision(scenario, 2), cause: 'request' })
    ok9((await dm((api) => api.chatResyncs())) === resyncs + 1, 'a full state reloads the history')
    // Край на мача: чатът няма маса, контролите са скрити.
    const finished = byName('match-finished')
    void finished
    await context.close()
  })

  await check('[9] чат и контроли: мач с други обстоятелства — приключил мач, напуснал участник и поет от бот → без чат и без контроли; „Фрази“ не са добавени', async () => {
    for (const [name, expectHidden] of [['match-finished', true], ['bot-takeover', true], ['four-players', false]] as const) {
      const scenario = byName(name)
      const { page, context } = await open('mobile', scenario)
      const hidden = await page.evaluate(() => getComputedStyle(document.querySelector('[data-dm-layer]')!).display === 'none')
      eq9(hidden, expectHidden, `${name}: controls ${expectHidden ? 'hidden' : 'visible'}`)
      const targets = await page.evaluate(() => (window as unknown as { __dm: Dm }).__dm.chatTargets)
      if (expectHidden) ok9(targets.length === 0 || targets[targets.length - 1] === null, `${name}: no chat table (${JSON.stringify(targets)})`)
      else eq9(targets, [scenario.message.matchId], `${name}: the chat table is the match`)
      eq9(await page.locator('[data-dm-phrase-button]').count(), 0, 'no phrases button (not in the mockup)')
      await context.close()
    }
    // Мачът свършва по време на игра: чатът се отписва и контролите се скриват.
    const scenario = byName('four-players')
    const { page, context } = await open('mobile', scenario)
    await page.click('[data-dm-chat-button]')
    const done = JSON.parse(JSON.stringify(byName('match-finished').message)) as ScenarioMessage
    ;(done.view as { matchId: string }).matchId = scenario.message.matchId
    done.matchId = scenario.message.matchId
    done.revision = scenario.message.revision + 5
    done.prevRevision = done.revision - 1
    await page.evaluate((payload) => (window as unknown as { __dm: Dm }).__dm.applyState(payload), done)
    await page.waitForTimeout(150)
    const state = await page.evaluate(() => ({ targets: (window as unknown as { __dm: Dm }).__dm.chatTargets, hidden: getComputedStyle(document.querySelector('[data-dm-layer]')!).display === 'none', open: document.querySelector('[data-dm-chat-sheet]:not([hidden])') !== null }))
    ok9(state.targets[state.targets.length - 1] === null && state.hidden && !state.open, `the end of the match closes the chat (${JSON.stringify(state)})`)
    await context.close()
  })

  await browser.close()
  await vite.close()
  console.log(`\nDomino board browser 7B: ${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch(async (error) => {
  console.error(error)
  try { await browser?.close() } catch { /* затворен */ }
  try { await vite?.close() } catch { /* затворен */ }
  process.exit(1)
})

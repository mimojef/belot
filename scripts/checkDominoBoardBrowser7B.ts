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
 *
 * Пускане (от корена): npx tsx scripts/checkDominoBoardBrowser7B.ts   (снимки: DOMINO_BOARD_SHOTS, по подразбиране временна папка)
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildScenarios, NAMES, type Scenario } from './dominoBoardScenarios'

const SHOTS = process.env.DOMINO_BOARD_SHOTS ?? join(tmpdir(), 'domino-board-shots')
mkdirSync(SHOTS, { recursive: true })

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: boolean, message: string): void { if (!condition) throw new Error(message) }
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
type ViewportName = keyof typeof VIEWPORTS

type Dm = {
  commands: Array<{ matchId: string; command: Record<string, unknown>; requestId: string }>
  closes: Array<{ reason: string; matchId: string }>
  requests: string[]
  setProfiles: (entries: unknown) => void
  setNow: (value: number) => void
  applyState: (message: unknown) => void
  applyCommandResult: (message: unknown) => void
}
type MovesView = { tile: number; end: string }

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''
let scenarios: Scenario[] = []
const byName = (name: string): Scenario => scenarios.find((scenario) => scenario.name === name)!

async function open(viewport: ViewportName, scenario: Scenario): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...VIEWPORTS[viewport] })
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

async function geometry(page: Page): Promise<{ area: { left: number; top: number; right: number; bottom: number }; tiles: Array<{ tile: number; left: number; top: number; right: number; bottom: number }>; hand: { top: number }; vw: number; vh: number }> {
  return page.evaluate(() => {
    const area = document.querySelector('[data-dm-chain]')!.getBoundingClientRect()
    const tiles = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-chain-tile]')).map((element) => { const r = element.getBoundingClientRect(); return { tile: Number(element.dataset.dmChainTile), left: r.left, top: r.top, right: r.right, bottom: r.bottom } })
    const hand = document.querySelector('[data-dm-hand]')?.getBoundingClientRect()
    return { area: { left: area.left, top: area.top, right: area.right, bottom: area.bottom }, tiles, hand: { top: hand?.top ?? Number.POSITIVE_INFINITY }, vw: window.innerWidth, vh: window.innerHeight }
  })
}

function assertChainFits(g: Awaited<ReturnType<typeof geometry>>, expected: number, centerTolerance = 14): void {
  assert(g.tiles.length === expected, `chain tiles ${g.tiles.length} ≠ ${expected}`)
  for (const t of g.tiles) {
    assert(t.left >= g.area.left - 1.5 && t.right <= g.area.right + 1.5 && t.top >= g.area.top - 1.5 && t.bottom <= g.area.bottom + 1.5, `tile ${t.tile} is outside the chain area`)
    assert(t.left >= -1 && t.right <= g.vw + 1 && t.top >= -1 && t.bottom <= g.vh + 1, `tile ${t.tile} is outside the screen`)
  }
  for (let i = 0; i < g.tiles.length; i += 1) for (let j = i + 1; j < g.tiles.length; j += 1) {
    const a = g.tiles[i]!; const b = g.tiles[j]!
    const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left)
    const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
    assert(!(overlapX > 2 && overlapY > 2), `tiles ${a.tile} and ${b.tile} overlap`)
  }
  if (g.tiles.length > 0) {
    const minL = Math.min(...g.tiles.map((t) => t.left)); const maxR = Math.max(...g.tiles.map((t) => t.right))
    const minT = Math.min(...g.tiles.map((t) => t.top)); const maxB = Math.max(...g.tiles.map((t) => t.bottom))
    const cx = (minL + maxR) / 2; const cy = (minT + maxB) / 2
    assert(Math.abs(cx - (g.area.left + g.area.right) / 2) <= centerTolerance, `the chain is not centered horizontally (${cx.toFixed(0)})`)
    assert(Math.abs(cy - (g.area.top + g.area.bottom) / 2) <= centerTolerance, `the chain is not centered vertically (${cy.toFixed(0)})`)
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
    for (const viewport of Object.keys(VIEWPORTS) as ViewportName[]) {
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

/**
 * checkDominoSpectatorBrowser — Домино „Гледай“: РЕАЛНИЯТ екран на игровото поле в режим „зрител“ в реален браузър (Vite + Playwright), върху ПУБЛИЧНИ изгледи (`createDominoMatchView(state, null)`) и публично
 * проектирани събития от РЕАЛНИЯ двигател. Целеви проверки на сигурността и визуалното поведение — без сървър и без мрежа.
 *
 *  [1] Същото поле: места (2 → горе; 3 → ляво/дясно; 4 → ляво/горе/дясно), табло с имена, броячи, верига видима и без пресичане — на телефон и десктоп; долният ред е от ГЪРБОВЕ (по сървърния брой)
 *  [2] Скритото не се показва: няма лицеви плочки извън веригата (и заглавието), няма купчина/теглене/осветяване/избор на край, няма контроли за чат/емотикони/глас
 *  [3] Зрителят не влияе: нищо не се изпраща навън (команди, потвърждения, баланс, резултати, кампании, анулирания); участнически входове са безвредни; изглед със собствена ръка се отхвърля
 *  [4] Изход: „Назад“ → направо към лобито (без „Напусни мача“ и без потвърждение); менюто има „Към лобито“; същият мач може да се гледа наново
 *  [5] Живи преходи: плочка → звук в кацането; теглене → звук; край на рунд → надпис и звук; раздаване → щракове; край на мач → неутрален резултат („Мачът приключи“, без победа/загуба/награда/кампания) и „Към лобито“
 *  [6] Прекратяване от сървъра: unavailable / forbidden / vip_required → съобщение и „Към лобито“; finished след крайния изглед запазва резултата; left не показва нищо
 *
 * Пускане (от корена): npm run check:domino-spectator-browser   (снимки: DOMINO_SPECTATOR_SHOTS, по подразбиране временна папка)
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDominoMatchView, projectDominoMatchEvents, type DominoMatchEvent } from '../server/src/games/domino/engine/index.js'
import { Table, calm } from '../server/scripts/dominoTestTable.js'
import { buildScenarios, NAMES, type Scenario } from './dominoBoardScenarios'

const SHOTS = process.env.DOMINO_SPECTATOR_SHOTS ?? join(tmpdir(), 'domino-spectator-shots')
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
} as const
type ViewportName = keyof typeof VIEWPORTS

type Delivery = { type: 'domino_spectator_update'; matchId: string; revision: number; prevRevision: number; resync: boolean; view: unknown; events: unknown[] }
type Ds = {
  outgoing: string[]
  closes: Array<{ reason: string; matchId: string }>
  sounds: string[]
  setProfiles: (entries: unknown) => void
  setNow: (value: number) => void
  applyUpdate: (message: unknown) => void
  applyEnded: (message: unknown) => boolean
  applyParticipantState: (message: unknown) => void
  applyResults: (message: unknown) => void
}

/** Публичната доставка на състоянието на масата (както я праща сървърът на зрител): изгледът без ръце, събитията — публично проектирани. */
function deliveryOf(table: Table, events: readonly DominoMatchEvent[], resync: boolean): Delivery {
  return {
    type: 'domino_spectator_update',
    matchId: table.state.matchId,
    revision: table.revision,
    prevRevision: table.revision - 1,
    resync,
    view: createDominoMatchView(table.state, null),
    events: projectDominoMatchEvents(events, null, table.state),
  }
}
const resyncOf = (scenario: Scenario): Delivery => deliveryOf(scenario.table, [], true)

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''
let scenarios: Scenario[] = []
const byName = (name: string): Scenario => scenarios.find((scenario) => scenario.name === name)!

async function open(viewport: ViewportName, delivery: Delivery, now: number): Promise<{ page: Page; context: BrowserContext; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...VIEWPORTS[viewport] })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto('/scripts/fixtures/dominoSpectatorHarness.html')
  await page.waitForFunction(() => (window as unknown as { __ds?: unknown }).__ds !== undefined)
  await page.evaluate(({ names, at }) => {
    const ds = (window as unknown as { __ds: Ds }).__ds
    ds.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }]))
    ds.setNow(at)
  }, { names: NAMES, at: now })
  await page.evaluate((message) => (window as unknown as { __ds: Ds }).__ds.applyUpdate(message), delivery)
  await page.waitForSelector('[data-domino-match]')
  await page.waitForTimeout(400)
  return { page, context, errors }
}
const feed = (page: Page, message: unknown): Promise<void> => page.evaluate((value) => (window as unknown as { __ds: Ds }).__ds.applyUpdate(value), message)
const outgoing = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { __ds: Ds }).__ds.outgoing.slice())
const sounds = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { __ds: Ds }).__ds.sounds.slice())
const closesOf = (page: Page): Promise<Array<{ reason: string; matchId: string }>> => page.evaluate(() => (window as unknown as { __ds: Ds }).__ds.closes.slice())

type PublicView = ReturnType<typeof createDominoMatchView>
const viewOf = (scenario: Scenario): PublicView => createDominoMatchView(scenario.table.state, null)
/** Гледната точка на зрителя: първият още оставащ в рунда играч по реда на масата. */
function anchorOf(view: PublicView): string | null {
  const inRound = new Set(view.round.players.map((entry) => entry.playerId))
  return view.players.find((player) => inRound.has(player.playerId))?.playerId ?? view.round.players[0]?.playerId ?? null
}

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  scenarios = buildScenarios()
  console.log(`\nDomino spectator browser check (screenshots: ${SHOTS})\n`)

  // [1] + [2] + [3] — същото поле, без скрити стойности, без влияние
  const layoutScenarios = ['opening', 'four-players', 'two-players-choice', 'three-players', 'draw-popup', 'opponent-turn', 'round-pause', 'match-finished']
  for (const name of layoutScenarios) {
    for (const viewport of ['mobile', 'small', 'desktop'] as const) {
      await check(`[1][2][3] ${name} @${viewport}: същото поле с гърбове долу, без скрити стойности, нищо навън`, async () => {
        const scenario = byName(name)
        const view = viewOf(scenario)
        const { page, context, errors } = await open(viewport, resyncOf(scenario), scenario.now)
        if (viewport !== 'small') await page.screenshot({ path: join(SHOTS, `${name}-${viewport}.png`) })
        const live = !['round-pause', 'match-finished'].includes(name)
        // [1] места
        const slots = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-dm-seat]')).map((element) => element.dataset.dmSeat!).sort())
        if (live) {
          const expected = ({ 2: ['top'], 3: ['left', 'right'], 4: ['left', 'right', 'top'] } as Record<number, string[]>)[view.round.players.length]!
          assert(JSON.stringify(slots) === JSON.stringify([...expected].sort()), `seats ${slots.join(',')} ≠ ${expected.join(',')}`)
        }
        const board = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-dm-score-row]')).map((row) => ({ id: row.dataset.dmScoreRow!, text: row.textContent ?? '' })))
        assert(board.length === view.players.length, 'the scoreboard lists every participant')
        for (const row of board) assert(row.text.includes(NAMES[row.id]!), `real name in the scoreboard: ${row.text}`)
        // долният ред: гръбчета по сървърния брой на гледната точка; няма лицеви плочки
        const anchor = anchorOf(view)
        const handCount = view.round.players.find((entry) => entry.playerId === anchor)?.handCount ?? 0
        const bottom = await page.evaluate(() => {
          const hand = document.querySelector<HTMLElement>('[data-dm-spectator-hand]')
          const rect = hand?.getBoundingClientRect()
          const backs = Array.from(hand?.querySelectorAll<HTMLElement>('.dtb') ?? []).map((element) => { const r = element.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height } })
          return { owner: hand?.dataset.dmPlayer ?? null, backs, rect: rect === undefined ? null : { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }, vw: window.innerWidth, vh: window.innerHeight, faces: document.querySelectorAll('[data-dm-hand] [data-dm-tile]').length }
        })
        if (live) {
          assert(bottom.owner === anchor, `bottom hand belongs to the vantage point ${anchor}, got ${bottom.owner}`)
          assert(bottom.backs.length === handCount, `bottom backs ${bottom.backs.length} ≠ hand count ${handCount}`)
          assert(bottom.faces === 0, 'no face-up tiles in the bottom row')
          for (const back of bottom.backs) assert(back.w > 10 && back.h > 20 && back.left >= -1 && back.right <= bottom.vw + 1 && back.top >= 0 && back.bottom <= bottom.vh + 1, 'every back is visible inside the screen')
          for (let i = 0; i < bottom.backs.length; i += 1) for (let j = i + 1; j < bottom.backs.length; j += 1) {
            const a = bottom.backs[i]!; const b = bottom.backs[j]!
            assert(!(Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2), 'backs do not overlap')
          }
          assert(bottom.rect !== null && bottom.rect.top > bottom.vh * 0.45, 'the back row is at the bottom')
        }
        // броячите на противниците = сървърните
        const counts = await page.evaluate(() => Object.fromEntries(Array.from(document.querySelectorAll<HTMLElement>('[data-dm-hand-count]')).map((element) => [element.dataset.dmHandCount!, Number(element.textContent)])))
        for (const entry of view.round.players) if (live && entry.playerId !== anchor && entry.handCount > 0) assert(counts[entry.playerId] === entry.handCount, `hand count of ${entry.playerId}`)
        // [2] скритото и действията
        const dom = await page.evaluate(() => ({
          faceNotChain: Array.from(document.querySelectorAll<HTMLElement>('.dt')).filter((element) => !element.hasAttribute('data-dm-chain-tile') && !element.hasAttribute('data-dm-title-tile')).length,
          chainIds: Array.from(document.querySelectorAll<HTMLElement>('[data-dm-chain-tile]')).map((element) => Number(element.dataset.dmChainTile)).sort((a, b) => a - b),
          interactive: document.querySelectorAll('[data-dm-tile], [data-dm-draw], [data-dm-end], .dt--playable, [data-dm-resume], [data-dm-open-leave], [data-dm-leave-confirm]').length,
          controls: document.querySelectorAll('[data-dm-chat-button], [data-dm-emoji-button]').length,
          layerHidden: document.querySelector('[data-dm-layer]')?.getAttribute('data-dm-layer-hidden') ?? null,
          modals: Array.from(document.querySelectorAll<HTMLElement>('[data-dm-modal]')).map((element) => element.dataset.dmModal!),
        }))
        assert(dom.faceNotChain === 0, `face tiles outside the chain: ${dom.faceNotChain}`)
        assert(JSON.stringify(dom.chainIds) === JSON.stringify(view.round.chain.tiles.map((entry) => entry.tile).sort((a, b) => a - b)), 'only the public chain tiles are rendered face-up')
        assert(dom.interactive === 0, `interactive game controls rendered: ${dom.interactive}`)
        assert(dom.controls === 0, 'no chat/emoji buttons')
        assert(dom.layerHidden === '1', 'the controls layer is hidden')
        assert(!dom.modals.some((modalName) => ['draw', 'bot', 'gone', 'leave'].includes(modalName)), `no draw/bot/leave modal for a spectator: ${dom.modals.join(',')}`)
        if (name === 'draw-popup' || name === 'opponent-turn') assert(dom.modals.length === 0, `no modal over the table: ${dom.modals.join(',')}`)
        // [3] нищо навън
        const sent = await outgoing(page)
        assert(sent.length === 0, `a spectator must not send anything: ${sent.join(' | ')}`)
        assert(errors.length === 0, errors.join('; '))
        await context.close()
      })
    }
  }

  // [3] участнически входове и изглед със собствена ръка
  await check('[3] участнически входове са безвредни; изглед със собствена ръка и чужд мач не се рисуват', async () => {
    const scenario = byName('four-players')
    const participant = { type: 'domino_match_state', matchId: scenario.table.state.matchId, cause: 'request', revision: scenario.table.revision, prevRevision: scenario.table.revision - 1, resync: true, view: createDominoMatchView(scenario.table.state, 'ann'), events: [] }
    const context = await browser!.newContext({ baseURL: base, ...VIEWPORTS.mobile })
    await context.addInitScript({ content: 'window.__name = (f) => f' })
    const page = await context.newPage()
    await page.goto('/scripts/fixtures/dominoSpectatorHarness.html')
    await page.waitForFunction(() => (window as unknown as { __ds?: unknown }).__ds !== undefined)
    await page.evaluate((message) => { const ds = (window as unknown as { __ds: Ds }).__ds; ds.applyParticipantState(message); ds.applyResults({ type: 'domino_results', results: [{ matchId: 'x', winnerProfileId: 'ann', reason: 'target', winnerControlledByBot: false, finishedAt: 1, finalScore: 100, resultDue: true }] }) }, participant)
    await page.waitForTimeout(150)
    assert(await page.locator('[data-domino-match]').count() === 0, 'a participant state / result does not open the spectator screen')
    // публичен изглед със собствена ръка (не бива да идва от сървъра) → отхвърля се
    await feed(page, { ...resyncOf(scenario), view: createDominoMatchView(scenario.table.state, 'ann') })
    await page.waitForTimeout(150)
    assert(await page.locator('[data-domino-match]').count() === 0, 'a view with an own hand is never rendered')
    // нормален публичен изглед → отваря се; чужд мач в същото поле → игнорира се
    await feed(page, resyncOf(scenario))
    await page.waitForSelector('[data-domino-match]')
    const other = byName('two-players-choice')
    await feed(page, resyncOf(other))
    await page.waitForTimeout(150)
    const shownMatch = await page.evaluate(() => document.querySelectorAll('[data-dm-chain-tile]').length)
    assert(shownMatch === scenario.table.state.round.chain.tiles.length, 'a different match is not mixed into the open one')
    assert((await outgoing(page)).length === 0, 'nothing is sent')
    await context.close()
  })

  // [4] изход
  await check('[4] „Назад“ → направо към лобито (без потвърждение), менюто няма „Напусни мача“, мачът може да се гледа наново', async () => {
    const scenario = byName('four-players')
    const { page, context } = await open('mobile', resyncOf(scenario), scenario.now)
    await page.click('[data-dm-menu]')
    await page.waitForSelector('[data-dm-menu-sheet]')
    const menu = await page.evaluate(() => ({ leave: document.querySelectorAll('[data-dm-open-leave]').length, lobby: document.querySelectorAll('[data-dm-menu-sheet] [data-dm-close-screen]').length, text: document.querySelector('[data-dm-menu-sheet]')?.textContent ?? '' }))
    assert(menu.leave === 0 && !menu.text.includes('Напусни'), 'no "leave the match" in the menu')
    assert(menu.lobby === 1, 'the menu offers "Към лобито"')
    await page.click('[data-dm-menu-sheet] [data-dm-close-screen]')
    await page.waitForFunction(() => document.querySelector('[data-domino-match]') === null)
    assert(JSON.stringify(await closesOf(page)) === JSON.stringify([{ reason: 'closed', matchId: scenario.table.state.matchId }]), 'closed once with the match id')
    // отново същият мач
    await feed(page, { ...resyncOf(scenario), revision: scenario.table.revision })
    await page.waitForSelector('[data-domino-match]')
    await page.click('[data-dm-back]')
    await page.waitForFunction(() => document.querySelector('[data-domino-match]') === null)
    assert((await closesOf(page)).length === 2, 'the same match can be watched again and left directly')
    assert(await page.locator('[data-dm-modal="leave"]').count() === 0, 'no leave confirmation')
    assert((await outgoing(page)).length === 0, 'nothing is sent')
    await context.close()
  })

  // [5] живи преходи
  await check('[5] ход: плочка → звук в кацането; теглене → звук; без команди', async () => {
    // 2 играча, ход на противник — стъпка по стъпка до плочка и до теглене
    const table = new Table(2, 3, { matchId: 'spec-live', turnSeconds: 30 })
    table.until((s) => s.phase === 'round-active' && s.round.chain.tiles.length >= 3 && s.timing?.kind === 'turn')
    const first = deliveryOf(table, [], true)
    const { page, context } = await open('mobile', first, table.state.updatedAt)
    let placed = 0; let drawn = 0
    for (let step = 0; step < 40 && (placed < 2 || drawn < 1) && table.state.phase === 'round-active'; step += 1) {
      const events = table.apply(calm(table.state, table.rng()))
      const kinds = events.map((event) => event.type)
      if (!kinds.includes('tile-placed') && !kinds.includes('tile-drawn')) { await feed(page, deliveryOf(table, events, false)); continue }
      const before = await sounds(page)
      await page.evaluate((at) => (window as unknown as { __ds: Ds }).__ds.setNow(at), table.state.updatedAt)
      await feed(page, deliveryOf(table, events, false))
      await page.waitForTimeout(900)
      const after = await sounds(page)
      const fresh = after.slice(before.length)
      if (kinds.includes('tile-placed')) { placed += 1; assert(fresh.filter((sound) => sound === 'placed').length === 1, `one placement sound, got ${fresh.join(',')}`) }
      if (kinds.includes('tile-drawn')) { drawn += 1; assert(fresh.includes('drawn'), `a draw sound, got ${fresh.join(',')}`) }
    }
    assert(placed >= 1, 'a placement was exercised')
    const sent = await outgoing(page)
    assert(sent.length === 0, `nothing is sent: ${sent.join(' | ')}`)
    await context.close()
  })

  await check('[5] край на рунд (надпис + звук) → раздаване (щракове) → край на мач: неутрален резултат без награда/кампании/потвърждения', async () => {
    const table = new Table(2, 5, { matchId: 'spec-end', turnSeconds: 30, targetScore: 20, roundPauseMs: 3000, dealMs: 2800 })
    // до последния ход на първия рунд
    let lastEvents: DominoMatchEvent[] = []
    let beforeEnd: Delivery | null = null
    let beforeNow = 0
    for (let step = 0; step < 4000 && table.state.phase !== 'round-pause' && table.state.phase !== 'finished'; step += 1) {
      const snapshot = deliveryOf(table, [], true)
      const at = table.state.updatedAt
      lastEvents = table.apply(calm(table.state, table.rng()))
      if (table.state.phase === 'round-pause' || table.state.phase === 'finished') { beforeEnd = snapshot; beforeNow = at }
    }
    assert(beforeEnd !== null && table.state.phase !== 'round-active', 'the round was ended by the engine')
    const { page, context } = await open('mobile', beforeEnd!, beforeNow)
    await page.evaluate((at) => (window as unknown as { __ds: Ds }).__ds.setNow(at), table.state.updatedAt)
    await feed(page, deliveryOf(table, lastEvents, false))
    // последователността: кацане → надпис → резултати; звукът за край на рунда звучи в мига на таблото
    await page.waitForFunction(() => (window as unknown as { __ds: Ds }).__ds.sounds.some((sound) => sound === 'round-ended' || sound.startsWith('match-ended')), undefined, { timeout: 9000 })
    const heard = await sounds(page)
    assert(heard.filter((sound) => sound === 'round-ended' || sound.startsWith('match-ended')).length === 1, `exactly one end sound: ${heard.join(',')}`)
    const roundOver = table.state.phase === 'round-pause'
    if (roundOver) {
      await page.waitForSelector('[data-dm-modal="round"]', { timeout: 4000 })
      const text = await page.locator('[data-dm-modal="round"]').innerText()
      assert(text.includes('печели рунда') || text.includes('наравно'), `round-end results are shown: ${text}`)
      await page.screenshot({ path: join(SHOTS, 'round-end.png') })
    }
    // продължава докато мачът свърши — всяка доставка е публична и жива
    const dealStart = (await sounds(page)).filter((sound) => sound === 'deal').length
    let guard = 0
    while (table.state.phase !== 'finished' && guard < 4000) {
      guard += 1
      const events = table.apply(calm(table.state, table.rng()))
      if (table.state.phase === 'round-active' && table.state.timing?.kind === 'turn' && table.state.round.chain.tiles.length > 0 && events.every((event) => event.type !== 'tile-placed')) continue
      if (table.state.timing?.kind === 'deal') {
        await page.evaluate((at) => (window as unknown as { __ds: Ds }).__ds.setNow(at), table.state.updatedAt)
        await feed(page, deliveryOf(table, events, false))
        await page.waitForTimeout(3300)
        const ticks = (await sounds(page)).filter((sound) => sound === 'deal').length - dealStart
        assert(ticks >= 4, `deal clicks while the tiles are dealt: ${ticks}`)
        break
      }
      await feed(page, deliveryOf(table, events, false))
    }
    // до края на мача: бърз финал в нов мач (ниска цел), последният преход е жив
    const quick = new Table(2, 11, { matchId: 'spec-quick', turnSeconds: 30, targetScore: 20 })
    let lastDelivery: Delivery | null = null
    let prevDelivery: Delivery | null = null
    let prevNow = 0
    for (let step = 0; step < 6000 && quick.state.phase !== 'finished'; step += 1) {
      prevDelivery = deliveryOf(quick, [], true)
      prevNow = quick.state.updatedAt
      const events = quick.apply(calm(quick.state, quick.rng()))
      lastDelivery = deliveryOf(quick, events, false)
    }
    assert(quick.state.phase === 'finished' && lastDelivery !== null && prevDelivery !== null, 'the quick match finished')
    await page.close(); await context.close()
    const second = await open('mobile', prevDelivery!, prevNow)
    await second.page.evaluate((at) => (window as unknown as { __ds: Ds }).__ds.setNow(at), quick.state.updatedAt)
    await feed(second.page, lastDelivery!)
    await second.page.waitForSelector('[data-dm-modal="finish"]', { timeout: 9000 })
    const finish = await second.page.evaluate(() => ({
      text: document.querySelector('[data-dm-modal="finish"]')?.textContent ?? '',
      neutral: document.querySelector('[data-dm-modal="finish"]')?.hasAttribute('data-dm-spectator-finish') ?? false,
      prize: document.querySelectorAll('[data-dm-prize], [data-dm-campaign-unit-line], .dmx-prize, .dmx-campaign').length,
      winLoss: /Победа!|Загуба|Вие победихте/.test(document.querySelector('[data-dm-modal="finish"]')?.textContent ?? ''),
    }))
    assert(finish.neutral && !finish.winLoss, `a neutral result for a spectator: ${finish.text}`)
    assert(finish.text.includes('Мачът приключи') && finish.text.includes(NAMES[quick.state.result!.winnerId]!), `the winner is named: ${finish.text}`)
    assert(finish.prize === 0, 'no prize / campaign line')
    await second.page.screenshot({ path: join(SHOTS, 'match-finished-spectator.png') })
    const endSounds = (await sounds(second.page)).filter((sound) => sound.startsWith('match-ended'))
    assert(endSounds.length === 1, `exactly one match-end sound: ${endSounds.join(',')}`)
    // „Към лобито“ — само изход; нищо не се потвърждава и не се обновява баланс
    await second.page.click('[data-dm-finish]')
    await second.page.waitForFunction(() => document.querySelector('[data-domino-match]') === null)
    const closed = await closesOf(second.page)
    assert(closed.length === 1 && closed[0]!.reason === 'finished' && closed[0]!.matchId === 'spec-quick', `closed as finished: ${JSON.stringify(closed)}`)
    const sent = await outgoing(second.page)
    assert(sent.length === 0, `no acknowledgement / wallet / campaign / results requests: ${sent.join(' | ')}`)
    await second.context.close()
  })

  // [6] прекратяване от сървъра
  for (const [reason, expected] of [['unavailable', 'Масата вече не е налична за наблюдение.'], ['forbidden', 'Наблюдението не е разрешено.'], ['vip_required', 'нужен е активен VIP']] as const) {
    await check(`[6] ended ${reason}: съобщение върху полето и „Към лобито“`, async () => {
      const scenario = byName('two-players-choice')
      const { page, context } = await open('mobile', resyncOf(scenario), scenario.now)
      const handled = await page.evaluate((message) => (window as unknown as { __ds: Ds }).__ds.applyEnded(message), { type: 'domino_spectator_ended', matchId: scenario.table.state.matchId, reason })
      assert(handled, 'the open screen handled the end')
      await page.waitForSelector('[data-dm-modal="spectator-ended"]')
      const text = await page.locator('[data-dm-modal="spectator-ended"]').innerText()
      assert(text.includes(expected), `message: ${text}`)
      await page.click('[data-dm-modal="spectator-ended"] [data-dm-close-screen]')
      await page.waitForFunction(() => document.querySelector('[data-domino-match]') === null)
      assert((await closesOf(page)).length === 1, 'closed once')
      assert((await outgoing(page)).length === 0, 'nothing is sent')
      await context.close()
    })
  }
  await check('[6] ended left/чужд мач не показва нищо; finished върху приключил изглед запазва резултата', async () => {
    const live = byName('two-players-choice')
    const first = await open('mobile', resyncOf(live), live.now)
    const left = await first.page.evaluate((message) => (window as unknown as { __ds: Ds }).__ds.applyEnded(message), { type: 'domino_spectator_ended', matchId: live.table.state.matchId, reason: 'left' })
    const foreign = await first.page.evaluate((message) => (window as unknown as { __ds: Ds }).__ds.applyEnded(message), { type: 'domino_spectator_ended', matchId: 'other', reason: 'unavailable' })
    assert(!left && !foreign, 'left / foreign end are not handled by the screen')
    assert(await first.page.locator('[data-dm-modal="spectator-ended"]').count() === 0, 'no modal')
    await first.context.close()
    const done = byName('match-finished')
    const second = await open('mobile', resyncOf(done), done.now)
    await second.page.waitForSelector('[data-dm-modal="finish"]')
    const handled = await second.page.evaluate((message) => (window as unknown as { __ds: Ds }).__ds.applyEnded(message), { type: 'domino_spectator_ended', matchId: done.table.state.matchId, reason: 'finished' })
    await second.page.waitForTimeout(200)
    assert(handled, 'handled')
    assert(await second.page.locator('[data-dm-modal="finish"]').count() === 1 && await second.page.locator('[data-dm-modal="spectator-ended"]').count() === 0, 'the final result stays on the screen')
    await second.context.close()
  })

  await browser.close()
  await vite.close()
  console.log(`\n${passed} passed, ${failed} failed\n`)
  if (failed > 0) process.exit(1)
}

main().catch(async (error) => {
  console.error(error)
  await browser?.close().catch(() => {})
  await vite?.close().catch(() => {})
  process.exit(1)
})

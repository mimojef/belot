/**
 * checkDominoGiftsUi — подаръците между играчите в полето на Домино (клиентска страна; сървърната е в server: npm run check:domino-gifts). Реален браузър: Vite + Playwright; РЕАЛНИЯТ екран на полето върху изгледи
 * и събития от РЕАЛНИЯ двигател (без сървър и без мрежа; всичко, което екранът би изпратил, се записва в harness-а).
 *
 *  [1] Свързване: общата система (общият прозорец, проверката за блокиране, общият полет) — без собствени копия, без нов звук; main.ts праща към полето на участника/зрителя; зрителското поле няма връзки за подаряване
 *  [2] Разположение на 5 размера × 2/3/4 играчи: по една икона до аватара на всеки друг активен играч (не и до собственото място), в екрана, ≥ 26 px, без застъпване с аватари, имена, табло, бутони, ръка и верига
 *  [3] Изпращане: икона → проверка → общият прозорец (над полето) → избор = ТОЧНО едно съобщение с получател/подарък/requestId; повторно натискане не праща втори път; отговорът затваря и обновява баланса
 *  [4] Недостатъчен баланс/отказ/няма връзка: нищо не се праща без право; отказът остава в прозореца; общ отказ на сървъра по requestId
 *  [5] Полет и подарък: полет от изпращача към получателя, подаръкът върху аватара СЛЕД кацането, замяна на подарък, дубликат/повторно състояние без нов полет, изтичане с плавно изчезване, чужд мач се пренебрегва
 *  [6] Зрител: без икони и прозорец, но вижда полета и подаръка върху аватара; нищо не изпраща
 *  [7] Правила за видимост: без икони при приключил мач, при напуснал играч, при поет от бот ход; кликът на иконата не работи под прозорец на играта
 *  [8] Блокиран получател: общото известие над полето (а не прозорецът за избор); „Блокирай“/„Отблокирай“ през общото блокиране
 *  [9] Играта не се прекъсва: слоят не хваща натискания; състояние по време на полет/подарък се прилага; иконите не се пресъздават; ръката и веригата са същите
 *
 * Пускане (от корена): npm run check:domino-gifts-ui   (скрийншотове: DOMINO_GIFT_SHOTS=<папка>)
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { readFileSync } from 'node:fs'
import { createDominoMatchView, projectDominoMatchEvents, type DominoMatchEvent } from '../server/src/games/domino/engine/index.js'
import { Table, calm, idsFor } from '../server/scripts/dominoTestTable.js'
import { NAMES } from './dominoBoardScenarios'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`  PASS  ${label}`) } catch (error) { failed += 1; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: boolean, message: string): void { if (!condition) throw new Error(message) }
const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createNetServer(); server.once('error', reject)
  server.listen(0, '127.0.0.1', () => { const address = server.address(); if (address === null || typeof address === 'string') return reject(new Error('port')); server.close(() => resolve(address.port)) })
})

const VIEWER = 'ann'
type StateMessage = { type: 'domino_match_state'; matchId: string; cause: 'update' | 'request' | 'recovered'; revision: number; prevRevision: number; resync: boolean; view: any; events: unknown[] }
const stateMessage = (table: Table, events: readonly DominoMatchEvent[], prevRevision: number, cause: StateMessage['cause'] = 'update'): StateMessage => ({
  type: 'domino_match_state', matchId: table.state.matchId, cause, revision: table.revision, prevRevision, resync: cause !== 'update', view: createDominoMatchView(table.state, VIEWER), events: projectDominoMatchEvents(events, VIEWER, table.state) as unknown[],
})
type Replay = { matchId: string; players: string[]; first: StateMessage; steps: StateMessage[]; last: StateMessage; table: Table }
function play(n: 2 | 4, seed: number, mode: { steps: number; leave?: string } | { untilFinished: true }): Replay {
  const table = new Table(n, seed, { matchId: `gift-${n}-${seed}`, turnSeconds: 30, targetScore: 'untilFinished' in mode ? 10 : 400 })
  const first = stateMessage(table, [], table.revision - 1, 'request')
  const steps: StateMessage[] = []
  for (let guard = 0; guard < 6000; guard += 1) {
    if (table.state.phase === 'finished') break
    if ('steps' in mode && steps.length >= mode.steps) break
    const before = table.revision
    const action = calm(table.state, table.rng())
    const events = table.apply(action)
    steps.push(stateMessage(table, events, before))
  }
  if ('steps' in mode && mode.leave !== undefined) {
    const before = table.revision
    const events = table.apply({ kind: 'leave', at: calm(table.state, 0.5).at, playerId: mode.leave })
    steps.push(stateMessage(table, events, before))
  }
  return { matchId: table.state.matchId, players: idsFor(n), first, steps, last: steps[steps.length - 1] ?? first, table }
}

let vite: ViteDevServer | null = null
let browser: Browser | null = null
let base = ''
type Dg = {
  alignClock: (t: number) => void
  setProfiles: (e: unknown) => void
  setBlocked: (id: string, code: string | null) => void
  state: { balance: number; connected: boolean; catalogFails: boolean }
  sent: Array<{ matchId: string; recipientProfileId: string; giftItemId: string; requestId: string }>
  blockCalls: string[]
  balances: number[]
  catalogLoads: { count: number }
  art: (fill: string) => string
  screen: {
    applyState: (m: unknown) => void
    applySpectatorState: (m: unknown) => void
    applyGiftSent: (m: unknown) => void
    setActiveGifts: (m: unknown) => void
    applyGiftSendResult: (m: unknown) => void
    failPendingGift: (requestId: string, text: string) => boolean
  }
}
const PHONE = { deviceScaleFactor: 2, isMobile: true, hasTouch: true } as const
const VIEWPORTS: Record<string, { viewport: { width: number; height: number }; deviceScaleFactor: number; isMobile?: boolean; hasTouch?: boolean }> = {
  'phone-320': { viewport: { width: 320, height: 568 }, ...PHONE },
  'phone-390': { viewport: { width: 390, height: 844 }, ...PHONE },
  'phone-landscape': { viewport: { width: 844, height: 390 }, ...PHONE },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
  'desktop-wide': { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
}

async function open(name: string, options: { spectator?: boolean; motion?: boolean } = {}): Promise<{ page: Page; close: () => Promise<void>; errors: string[] }> {
  const context = await browser!.newContext({ baseURL: base, ...VIEWPORTS[name]!, reducedMotion: options.motion === true ? 'no-preference' : 'reduce' })
  await context.addInitScript({ content: 'window.__name = (f) => f' })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`/scripts/fixtures/dominoGiftHarness.html?me=${VIEWER}${options.spectator === true ? '&mode=spectator' : ''}`)
  await page.waitForFunction(() => (window as unknown as { __dg?: unknown }).__dg !== undefined)
  await page.evaluate((names) => (window as unknown as { __dg: Dg }).__dg.setProfiles(Object.entries(names).map(([id, displayName]) => [id, { displayName, avatarUrl: null }])), NAMES)
  await page.evaluate((t) => (window as unknown as { __dg: Dg }).__dg.alignClock(t), 1_700_000_000_000 + 60_000)
  return { page, close: () => context.close(), errors }
}
/** Подава мача както го получава участник при отваряне: пълно състояние по заявка, после ходовете (възстановени — без анимации и звуци). */
async function load(page: Page, run: Replay): Promise<void> {
  await page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applyState(m), run.first)
  await page.waitForSelector('[data-domino-match]')
  for (const step of run.steps) await page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applyState(m), { ...step, cause: 'recovered', resync: true })
  await page.waitForTimeout(200)
}
const gift = (page: Page, input: { matchId: string; sender: string; recipient: string; tx: string; expiresInMs?: number; fill?: string }): Promise<void> => page.evaluate((i) => {
  const dg = (window as unknown as { __dg: Dg }).__dg
  dg.screen.applyGiftSent({
    type: 'domino_gift_sent', matchId: i.matchId, transactionId: i.tx, giftItemId: 'g-cup', giftName: 'Купа', imageUrl: dg.art(i.fill ?? '#d4a520'),
    senderProfileId: i.sender, senderDisplayName: i.sender, recipientProfileId: i.recipient, sentAt: new Date().toISOString(), expiresAt: new Date(Date.now() + (i.expiresInMs ?? 60_000)).toISOString(),
  })
}, input)
const active = (page: Page, matchId: string, items: Array<{ sender: string; recipient: string; tx: string; expiresInMs?: number }>): Promise<void> => page.evaluate((i) => {
  const dg = (window as unknown as { __dg: Dg }).__dg
  dg.screen.setActiveGifts({
    type: 'domino_active_gifts', matchId: i.matchId,
    gifts: i.items.map((item) => ({ transactionId: item.tx, giftItemId: 'g-cup', giftName: 'Купа', imageUrl: dg.art('#d4a520'), senderProfileId: item.sender, senderDisplayName: item.sender, recipientProfileId: item.recipient, sentAt: new Date().toISOString(), expiresAt: new Date(Date.now() + (item.expiresInMs ?? 60_000)).toISOString() })),
  })
}, { matchId, items })
const buttons = (page: Page): Promise<string[]> => page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-dm-gift-button]')).map((el) => el.dataset.dmGiftButton ?? '').sort())
const overlays = (page: Page): Promise<string[]> => page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-dm-gift-overlay]')).filter((el) => getComputedStyle(el).display !== 'none').map((el) => el.dataset.dmGiftOverlay ?? '').sort())
const flights = (page: Page): Promise<number> => page.evaluate(() => document.querySelectorAll('[data-domino-gift-flight-layer] img').length)
const pickerOpen = (page: Page): Promise<boolean> => page.evaluate(() => document.querySelector('[data-domino-gift-modal-host="1"] [data-gift-picker-backdrop="1"]') !== null)
const dgState = <T>(page: Page, read: (dg: Dg) => T): Promise<T> => page.evaluate((source) => (new Function('dg', `return (${source})(dg)`))((window as unknown as { __dg: Dg }).__dg), read.toString()) as Promise<T>

async function main(): Promise<void> {
  const port = await freePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  base = `http://127.0.0.1:${port}`
  console.log('\nDomino gifts UI check\n')

  const run2 = play(2, 3, { steps: 6 })
  const run4 = play(4, 5, { steps: 8 })
  const run3 = play(4, 7, { steps: 7, leave: 'dan' })
  const SHOTS = process.env.DOMINO_GIFT_SHOTS

  await check('[1] свързване: общата система, без собствени копия и без нов звук; main.ts праща към полето; зрителското поле няма връзки за подаряване', () => {
    const read = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
    const gifts = read('src/app/games/domino/dominoGifts.ts')
    assert(gifts.includes("from '../../gifts/createGiftPickerModal'") && gifts.includes("from '../../gifts/giftRecipientPrecheck'") && gifts.includes("from '../../gifts/playGiftFlightAnimation'"), 'общият прозорец, общата проверка и общият полет')
    assert(!/new Audio|playGameSound|\.play\(\)/.test(gifts), 'без нов звук (в другите игри подаръкът няма звук)')
    assert(gifts.includes('mountStandaloneProfileAccessBlockPopup'), 'общото известие за блокиране')
    const screen = read('src/app/games/domino/board/createDominoMatchScreen.ts')
    assert(/options: spectator \? undefined : deps\.gifts/.test(screen), 'зрителят няма връзки за подаряване')
    assert(/if \(spectator \|\| closed \|\| deps\.gifts === undefined/.test(screen), 'правилото за подаряване отхвърля зрител')
    const main = read('src/main.ts')
    assert(/client\.sendDominoGift\(matchId, recipientProfileId, giftItemId, requestId\)/.test(main), 'main.ts праща send_domino_gift')
    assert(/onCatalogLoad: \(\) => loadGiftItemCatalog\(\)/.test(main), 'общият каталог')
    assert(/case 'domino_gift_sent':[\s\S]{0,120}applyGiftSent[\s\S]{0,200}case 'domino_active_gifts'[\s\S]{0,120}setActiveGifts[\s\S]{0,200}case 'domino_gift_send_result'[\s\S]{0,120}applyGiftSendResult/.test(main), 'трите съобщения към полето')
    const spectatorBlock = main.slice(main.indexOf('function loadDominoSpectatorScreen'), main.indexOf('function withDominoSpectatorScreen'))
    assert(!/gifts:/.test(spectatorBlock), 'зрителското поле се създава без `gifts`')
  })

  await check('[2] разположение: 5 размера × 2/3/4 играчи — по една икона до всеки друг активен играч, в екрана, без застъпване', async () => {
    const problems: string[] = []
    const runs: Array<[string, Replay, string[]]> = [['2p', run2, ['bob']], ['4p', run4, ['bob', 'cid', 'dan']], ['3p', run3, ['bob', 'cid']]]
    for (const name of Object.keys(VIEWPORTS)) {
      for (const [label, run, expected] of runs) {
        const { page, close, errors } = await open(name)
        await load(page, run)
        await page.waitForSelector('[data-dm-gift-button]')
        const got = await buttons(page)
        const tag = `${name}/${label}`
        if (JSON.stringify(got) !== JSON.stringify([...expected].sort())) problems.push(`${tag}: икони ${JSON.stringify(got)} вместо ${JSON.stringify(expected)}`)
        const result = await page.evaluate(() => {
          const rectOf = (el: Element): { l: number; t: number; r: number; b: number } => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom } }
          const boxes = Array.from(document.querySelectorAll<HTMLElement>('[data-dm-gift-button]')).map((el) => ({ id: el.dataset.dmGiftButton ?? '', spot: el.dataset.dmGiftSpot ?? '', rect: rectOf(el) }))
          const obstacles: Array<[string, string]> = [['avatar', '[data-dm-avatar]'], ['name', '.dmx-who-text'], ['me', '[data-dm-me]'], ['scoreboard', '[data-dm-scoreboard]'], ['controls', '[data-dm-controls] .dmx-ctl'], ['menu', '[data-dm-menu]'], ['back', '[data-dm-back]'], ['title', '[data-dm-title]'], ['timer', '[data-dm-timer]'], ['hand', '[data-dm-hand] [data-dm-tile]'], ['chain', '[data-dm-chain-tile]']]
          const items = boxes.map((box) => {
            const hits: string[] = []
            for (const [name, selector] of obstacles) {
              for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
                if (name === 'avatar' && el.dataset.dmAvatar === box.id) continue
                const r = rectOf(el)
                if (r.r - r.l < 1 || r.b - r.t < 1) continue
                // Иконата стои върху ръба на собствения си аватар: тук не се брои нито аватарът, нито кръгът му.
                if (box.rect.l < r.r - 0.5 && box.rect.r > r.l + 0.5 && box.rect.t < r.b - 0.5 && box.rect.b > r.t + 0.5) hits.push(name)
              }
            }
            const avatar = document.querySelector<HTMLElement>(`[data-dm-avatar="${box.id}"]`)
            const a = avatar === null ? null : rectOf(avatar)
            const cx = (box.rect.l + box.rect.r) / 2
            const cy = (box.rect.t + box.rect.b) / 2
            const distance = a === null ? null : Math.hypot(cx - (a.l + a.r) / 2, cy - (a.t + a.b) / 2) / ((a.r - a.l) / 2)
            return { ...box, hits, distance, avatar: a }
          })
          const overlaps: string[] = []
          for (let i = 0; i < items.length; i += 1) for (let j = i + 1; j < items.length; j += 1) {
            const a = items[i]!.rect; const b = items[j]!.rect
            if (a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t) overlaps.push(`${items[i]!.id}~${items[j]!.id}`)
          }
          const own = document.querySelector<HTMLElement>(`[data-dm-me] [data-dm-avatar]`)
          return { items, overlaps, vw: innerWidth, vh: innerHeight, ownId: own?.dataset.dmAvatar ?? null }
        })
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/gifts-${name}-${label}.png` })
        if (result.ownId !== null && got.includes(result.ownId)) problems.push(`${tag}: има икона и до собственото място`)
        for (const item of result.items) {
          const r = item.rect
          if (r.l < 0 || r.t < 0 || r.r > result.vw || r.b > result.vh) problems.push(`${tag}/${item.id}: извън екрана ${JSON.stringify(r)}`)
          if (r.r - r.l < 25.5 || r.r - r.l > 44.5) problems.push(`${tag}/${item.id}: размер ${Math.round(r.r - r.l)} px`)
          if (item.hits.length > 0) problems.push(`${tag}/${item.id} (${item.spot}): застъпва ${Array.from(new Set(item.hits)).join(', ')}`)
          if (item.distance === null || item.distance > 2.6) problems.push(`${tag}/${item.id}: далеч от аватара (${item.distance?.toFixed(2)} радиуса)`)
        }
        if (result.overlaps.length > 0) problems.push(`${tag}: иконите се застъпват ${result.overlaps.join(',')}`)
        if (errors.length > 0) problems.push(`${tag}: JS грешки ${errors.join(' | ')}`)
        await close()
      }
    }
    assert(problems.length === 0, problems.join('\n        '))
  })

  await check('[3] изпращане: икона → проверка → общият прозорец (над полето) → избор = точно едно съобщение; повторно натискане не праща втори път; отговорът затваря и обновява баланса', async () => {
    const { page, close, errors } = await open('desktop')
    await load(page, run4)
    await page.waitForSelector('[data-dm-gift-button="cid"]')
    await page.click('[data-dm-gift-button="cid"]')
    await page.waitForSelector('[data-domino-gift-modal-host="1"] [data-gift-picker-pick="g-cup"]')
    assert((await dgState(page, (dg) => dg.catalogLoads.count)) === 1, 'каталогът е зареден през общата заявка')
    assert(await page.evaluate(() => { const host = document.querySelector('[data-domino-gift-modal-host="1"]'); if (host === null) return false; const r = host.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return hit !== null && host.contains(hit) }), 'прозорецът е над полето')
    assert(await page.evaluate(() => document.querySelector('[data-domino-gift-modal-host="1"]')?.textContent?.includes('Цвети') ?? false), 'прозорецът е за избрания получател')
    assert((await dgState(page, (dg) => dg.sent.length)) === 0, 'нищо не е пратено преди избора')
    await page.click('[data-gift-picker-pick="g-cup"]')
    await page.waitForFunction(() => (window as unknown as { __dg: Dg }).__dg.sent.length === 1)
    await page.click('[data-gift-picker-pick="g-cup"]', { force: true, timeout: 500 }).catch(() => undefined)
    await page.waitForTimeout(150)
    const sent = await dgState(page, (dg) => dg.sent)
    assert(sent.length === 1, `точно едно съобщение (${sent.length})`)
    const only = sent[0]!
    assert(only.matchId === run4.matchId && only.recipientProfileId === 'cid' && only.giftItemId === 'g-cup' && typeof only.requestId === 'string' && only.requestId.length >= 8, `съдържание ${JSON.stringify(only)}`)
    await page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applyGiftSendResult(m), { type: 'domino_gift_send_result', matchId: run4.matchId, requestId: only.requestId, ok: true, transactionId: 'tx-a', chargedPrice: 3000, senderBalanceAfter: 7000, isReplay: false })
    await page.waitForFunction(() => document.querySelector('[data-domino-gift-modal-host="1"] [data-gift-picker-backdrop="1"]') === null)
    assert(JSON.stringify(await dgState(page, (dg) => dg.balances)) === JSON.stringify([7000]), 'балансът е обновен от отговора на сървъра')
    // Повторен отговор (повторен requestId) не променя нищо.
    await page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applyGiftSendResult(m), { type: 'domino_gift_send_result', matchId: run4.matchId, requestId: only.requestId, ok: true, transactionId: 'tx-a', chargedPrice: 3000, senderBalanceAfter: 7000, isReplay: true })
    assert(JSON.stringify(await dgState(page, (dg) => dg.balances)) === JSON.stringify([7000]) && !(await pickerOpen(page)), 'повторен отговор — без втори запис и без нов прозорец')
    assert(errors.length === 0, `няма JS грешки: ${errors.join(' | ')}`)
    await close()
  })

  await check('[4] недостатъчен баланс, отказ, няма връзка, общ отказ: нищо не се праща без право; отказът остава в прозореца', async () => {
    const { page, close } = await open('desktop')
    await load(page, run2)
    await page.waitForSelector('[data-dm-gift-button="bob"]')
    // Скъп подарък при малък баланс: недостъпен за избор (общият прозорец), нищо не се праща.
    await page.evaluate(() => { (window as unknown as { __dg: Dg }).__dg.state.balance = 500 })
    await page.click('[data-dm-gift-button="bob"]')
    await page.waitForSelector('[data-domino-gift-modal-host="1"] [data-gift-picker-backdrop="1"]')
    await page.waitForTimeout(150)
    await page.click('[data-gift-picker-backdrop="1"]', { position: { x: 4, y: 4 } })
    await page.waitForFunction(() => document.querySelector('[data-domino-gift-modal-host="1"] [data-gift-picker-backdrop="1"]') === null)
    assert((await dgState(page, (dg) => dg.sent.length)) === 0, 'малък баланс — нищо не е пратено')
    await page.evaluate(() => { (window as unknown as { __dg: Dg }).__dg.state.balance = 10_000 })
    // Отказ на сървъра: прозорецът остава отворен, балансът не се променя.
    await page.click('[data-dm-gift-button="bob"]')
    await page.waitForSelector('[data-gift-picker-pick="g-rose"]')
    await page.click('[data-gift-picker-pick="g-rose"]')
    await page.waitForFunction(() => (window as unknown as { __dg: Dg }).__dg.sent.length === 1)
    const first = (await dgState(page, (dg) => dg.sent))[0]!
    await page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applyGiftSendResult(m), { type: 'domino_gift_send_result', matchId: run2.matchId, requestId: first.requestId, ok: false, message: 'Недостатъчна наличност.', code: 'insufficient_funds' })
    await page.waitForTimeout(150)
    assert(await pickerOpen(page), 'при отказ прозорецът остава отворен')
    assert((await dgState(page, (dg) => dg.balances.length)) === 0, 'отказът не променя баланса')
    // Нов избор след отказ → нова заявка (нов requestId).
    await page.click('[data-gift-picker-pick="g-rose"]')
    await page.waitForFunction(() => (window as unknown as { __dg: Dg }).__dg.sent.length === 2)
    const second = (await dgState(page, (dg) => dg.sent))[1]!
    assert(second.requestId !== first.requestId, 'нов избор има нов requestId')
    // Общ отказ на сървъра (domino_match_error с requestId): чужд requestId не пипа прозореца, свой — връща грешка в него.
    assert(await page.evaluate(() => (window as unknown as { __dg: Dg }).__dg.screen.failPendingGift('чужд-requestId', 'x')) === false, 'чужд requestId — игнорира се')
    assert(await page.evaluate((id) => (window as unknown as { __dg: Dg }).__dg.screen.failPendingGift(id, 'Подаряването временно не е налично.'), second.requestId) === true, 'свой requestId — връща отказа в прозореца')
    await page.waitForTimeout(150)
    assert(await pickerOpen(page), 'прозорецът остава след общия отказ')
    await page.click('[data-gift-picker-backdrop="1"]', { position: { x: 4, y: 4 } })
    // Няма връзка: общият прозорец не праща.
    await page.evaluate(() => { (window as unknown as { __dg: Dg }).__dg.state.connected = false })
    await page.click('[data-dm-gift-button="bob"]')
    await page.waitForSelector('[data-gift-picker-pick="g-rose"]')
    const before = (await dgState(page, (dg) => dg.sent.length))
    await page.click('[data-gift-picker-pick="g-rose"]')
    await page.waitForTimeout(250)
    assert((await dgState(page, (dg) => dg.sent.length)) === before, 'без връзка — нищо не се праща')
    await close()
  })

  await check('[5] полет и подарък: полет от изпращача, подаръкът върху аватара СЛЕД кацането; замяна; дубликат/повторно състояние без нов полет; изтичане с плавно изчезване; чужд мач се пренебрегва', async () => {
    const { page, close, errors } = await open('desktop', { motion: true })
    await load(page, run4)
    await page.waitForSelector('[data-dm-gift-button="cid"]')
    const m = run4.matchId
    await gift(page, { matchId: m, sender: 'ann', recipient: 'cid', tx: 'tx-1' })
    assert((await flights(page)) === 1, 'полетът е започнал')
    assert((await overlays(page)).length === 0, 'подаръкът още не е върху аватара, докато лети')
    await page.waitForFunction(() => document.querySelectorAll('[data-domino-gift-flight-layer] img').length === 0, undefined, { timeout: 5000 })
    await page.waitForFunction(() => document.querySelector('[data-dm-gift-overlay="cid"]') !== null)
    assert(JSON.stringify(await overlays(page)) === JSON.stringify(['cid']), 'след кацането подаръкът е върху аватара на получателя')
    const geometry = await page.evaluate(() => {
      const node = document.querySelector<HTMLElement>('[data-dm-gift-overlay="cid"]')!
      const avatar = document.querySelector<HTMLElement>('[data-dm-avatar="cid"]')!
      const a = avatar.getBoundingClientRect(); const o = node.getBoundingClientRect()
      return { dl: Math.abs(a.left - o.left), dt: Math.abs(a.top - o.top), dw: Math.abs(a.width - o.width), dh: Math.abs(a.height - o.height), radius: getComputedStyle(node).borderRadius, events: getComputedStyle(node).pointerEvents, img: node.querySelector('img')?.getAttribute('src')?.startsWith('data:image/svg+xml') ?? false }
    })
    assert(geometry.dl <= 1 && geometry.dt <= 1 && geometry.dw <= 1 && geometry.dh <= 1, `подаръкът е точно върху аватара ${JSON.stringify(geometry)}`)
    assert(geometry.events === 'none' && geometry.img, 'не хваща натискания и показва картинката на подаръка')
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/gifts-overlay-desktop-4p.png` })
    // Дубликат и повторно състояние (reconnect): без нов полет.
    await gift(page, { matchId: m, sender: 'ann', recipient: 'cid', tx: 'tx-1' })
    await active(page, m, [{ sender: 'ann', recipient: 'cid', tx: 'tx-1' }])
    assert((await flights(page)) === 0, 'дубликат/повторно състояние — без нов полет')
    // Замяна: нов подарък към същия получател заменя стария (един подарък на аватар).
    await gift(page, { matchId: m, sender: 'bob', recipient: 'cid', tx: 'tx-2', fill: '#2a9d8f' })
    assert((await flights(page)) === 1, 'нов подарък — нов полет')
    await page.waitForFunction(() => document.querySelectorAll('[data-domino-gift-flight-layer] img').length === 0, undefined, { timeout: 5000 })
    await page.waitForFunction(() => document.querySelector('[data-dm-gift-overlay="cid"]')?.getAttribute('data-dm-gift-transaction') === 'tx-2')
    assert(await page.evaluate(() => document.querySelectorAll('[data-dm-gift-overlay="cid"]').length) === 1, 'един подарък на аватар')
    // Подарък към собствения аватар, а не само към чужд.
    await gift(page, { matchId: m, sender: 'dan', recipient: 'ann', tx: 'tx-3' })
    await page.waitForFunction(() => document.querySelector('[data-dm-gift-overlay="ann"]') !== null, undefined, { timeout: 5000 })
    assert((await overlays(page)).join() === 'ann,cid', 'подарък и върху собствения аватар')
    // Чужд мач: нищо.
    await gift(page, { matchId: 'друг-мач', sender: 'ann', recipient: 'dan', tx: 'tx-x' })
    await active(page, 'друг-мач', [{ sender: 'ann', recipient: 'dan', tx: 'tx-y' }])
    assert((await flights(page)) === 0 && !(await overlays(page)).includes('dan'), 'чужд мач — без полет и без подарък')
    // Изтичане: след срока подаръкът изчезва плавно (като в „Човече“).
    await gift(page, { matchId: m, sender: 'ann', recipient: 'bob', tx: 'tx-4', expiresInMs: 2700 })
    await page.waitForFunction(() => document.querySelector('[data-dm-gift-overlay="bob"]') !== null, undefined, { timeout: 5000 })
    await page.waitForFunction(() => { const n = document.querySelector<HTMLElement>('[data-dm-gift-overlay="bob"]'); return n !== null && n.style.opacity === '0' }, undefined, { timeout: 5000 })
    await page.waitForFunction(() => document.querySelector('[data-dm-gift-overlay="bob"]') === null, undefined, { timeout: 3000 })
    // Изтекъл при пристигане (reconnect след срока): не се показва.
    await active(page, m, [{ sender: 'ann', recipient: 'dan', tx: 'tx-old', expiresInMs: -5000 }])
    assert(!(await overlays(page)).includes('dan'), 'изтекъл подарък не се показва')
    assert(errors.length === 0, `няма JS грешки: ${errors.join(' | ')}`)
    await close()
  })

  await check('[5б] reconnect: активните подаръци се показват веднага върху аватарите, без полет, за всички размери', async () => {
    for (const name of Object.keys(VIEWPORTS)) {
      const { page, close } = await open(name, { motion: true })
      await load(page, run4)
      await active(page, run4.matchId, [{ sender: 'ann', recipient: 'bob', tx: 'r-1' }, { sender: 'cid', recipient: 'dan', tx: 'r-2' }])
      assert((await flights(page)) === 0, `${name}: без полет`)
      assert((await overlays(page)).join() === 'bob,dan', `${name}: подаръците са веднага върху аватарите (${(await overlays(page)).join()})`)
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/gifts-reconnect-${name}-4p.png` })
      await close()
    }
  })

  await check('[6] зрител: без икони и прозорец; вижда полета и подаръка върху аватара; нищо не изпраща', async () => {
    const { page, close, errors } = await open('desktop', { spectator: true, motion: true })
    const table = new Table(4, 9, { matchId: 'gift-spectator', turnSeconds: 30, targetScore: 400 })
    const update = { type: 'domino_spectator_update', matchId: 'gift-spectator', revision: table.revision, prevRevision: table.revision - 1, resync: true, view: createDominoMatchView(table.state, null), events: [] }
    await page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applySpectatorState(m), update)
    await page.waitForSelector('[data-domino-match]')
    await page.waitForTimeout(200)
    assert((await buttons(page)).length === 0, 'зрителят няма икони')
    const ids = idsFor(4)
    await gift(page, { matchId: 'gift-spectator', sender: ids[0]!, recipient: ids[2]!, tx: 's-1' })
    assert((await flights(page)) === 1, 'зрителят вижда полета')
    await page.waitForFunction(() => document.querySelectorAll('[data-domino-gift-flight-layer] img').length === 0, undefined, { timeout: 5000 })
    await page.waitForFunction((id) => document.querySelector(`[data-dm-gift-overlay="${id}"]`) !== null, ids[2]!, { timeout: 5000 })
    await active(page, 'gift-spectator', [{ sender: ids[1]!, recipient: ids[3]!, tx: 's-2' }])
    assert((await overlays(page)).sort().join() === [ids[2]!, ids[3]!].sort().join(), 'и активните подаръци при начало на наблюдение')
    assert((await buttons(page)).length === 0 && !(await pickerOpen(page)), 'и след подаръците — без икони и прозорец')
    await page.evaluate(() => (window as unknown as { __dg: Dg }).__dg.screen.applyGiftSendResult({ type: 'domino_gift_send_result', matchId: 'gift-spectator', requestId: 'x', ok: true }))
    assert((await dgState(page, (dg) => dg.sent.length + dg.catalogLoads.count)) === 0, 'нищо не е пратено и каталогът не е зареждан')
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/gifts-spectator-desktop-4p.png` })
    assert(errors.length === 0, `няма JS грешки: ${errors.join(' | ')}`)
    await close()
  })

  await check('[7] видимост: без икони при приключил мач, напуснал играч, поет от бот ход и под прозорец на играта', async () => {
    // Напуснал играч: иконите са само до активните.
    const left = await open('desktop')
    await load(left.page, run3)
    assert((await buttons(left.page)).join() === 'bob,cid', `при напуснал играч: ${(await buttons(left.page)).join()}`)
    await left.close()
    // Приключил мач.
    const done = play(2, 11, { untilFinished: true })
    const finished = await open('desktop')
    await finished.page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applyState(m), done.first)
    await finished.page.waitForSelector('[data-domino-match]')
    await finished.page.waitForSelector('[data-dm-gift-button]')
    for (const step of done.steps) await finished.page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applyState(m), { ...step, cause: 'recovered', resync: true })
    await finished.page.waitForTimeout(300)
    assert((await buttons(finished.page)).length === 0, 'приключил мач — без икони')
    await finished.close()
    // Поет от бот ход: само „Върни се“.
    const bot = await open('desktop')
    await load(bot.page, run2)
    await bot.page.waitForSelector('[data-dm-gift-button="bob"]')
    const replaced = JSON.parse(JSON.stringify(run2.last)) as StateMessage
    for (const player of replaced.view.players) if (player.playerId === VIEWER) player.control = 'bot'
    await bot.page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applyState(m), { ...replaced, cause: 'recovered', resync: true, revision: replaced.revision + 1 })
    await bot.page.waitForTimeout(250)
    assert((await buttons(bot.page)).length === 0, 'поет от бот ход — без икони')
    await bot.close()
    // Прозорец на играта (меню) върху иконата: натискането отива към прозореца, не към иконата.
    const menu = await open('desktop')
    await load(menu.page, run2)
    await menu.page.waitForSelector('[data-dm-gift-button="bob"]')
    await menu.page.click('[data-dm-menu]')
    await menu.page.waitForSelector('[data-dm-modal="menu-backdrop"]')
    const covered = await menu.page.evaluate(() => { const b = document.querySelector<HTMLElement>('[data-dm-gift-button="bob"]')!.getBoundingClientRect(); const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return hit?.closest('[data-dm-gift-button]') === null })
    assert(covered, 'под прозорец на играта иконата не е натискаема')
    await menu.close()
  })

  await check('[8] блокиран получател: общото известие над полето (не прозорецът за избор); „Блокирай“ и „Отблокирай“ през общото блокиране', async () => {
    const { page, close } = await open('desktop')
    await load(page, run4)
    await page.waitForSelector('[data-dm-gift-button="cid"]')
    // Блокирал ме е (profile_blocked_viewer): „Блокирай“ → общото блокиране → потвърждение → автоматично затваряне.
    await page.evaluate(() => (window as unknown as { __dg: Dg }).__dg.setBlocked('cid', 'profile_blocked_viewer'))
    await page.click('[data-dm-gift-button="cid"]')
    await page.waitForSelector('[data-profile-access-block-popup-root="1"]')
    assert(!(await pickerOpen(page)), 'не се отваря прозорецът за избор')
    assert(await page.evaluate(() => { const root = document.querySelector('[data-profile-access-block-popup-root="1"]')!; const r = root.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return hit !== null && root.contains(hit) }), 'известието е над полето')
    assert(await page.evaluate(() => document.querySelector('[data-profile-access-block-popup-root="1"]')?.textContent?.includes('ви е блокирал') ?? false), 'текстът „Този потребител ви е блокирал.“')
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/gifts-blocked-desktop.png` })
    await page.click('[data-profile-access-block-block]')
    await page.waitForFunction(() => (window as unknown as { __dg: Dg }).__dg.blockCalls.length === 1)
    assert((await dgState(page, (dg) => dg.blockCalls)).join() === 'cid', 'блокирането е през общата функция за профила на получателя')
    await page.waitForFunction(() => document.querySelector('[data-profile-access-block-popup-root="1"]') === null, undefined, { timeout: 3000 })
    // Блокирал съм го аз (profile_blocked_by_viewer): „Отблокирай“ → общото действие → известието се затваря.
    await page.evaluate(() => (window as unknown as { __dg: Dg }).__dg.setBlocked('cid', 'profile_blocked_by_viewer'))
    await page.click('[data-dm-gift-button="cid"]')
    await page.waitForSelector('[data-profile-access-block-unblock]')
    await page.click('[data-profile-access-block-unblock]')
    await page.waitForFunction(() => document.querySelector('[data-profile-access-block-popup-root="1"]') === null, undefined, { timeout: 3000 })
    assert((await dgState(page, (dg) => dg.blockCalls)).join() === 'cid,cid', 'отблокирането минава през същото общо действие')
    // „Затвори“ не прави нищо друго.
    await page.click('[data-dm-gift-button="cid"]')
    await page.waitForSelector('[data-profile-access-block-close="1"]')
    await page.click('button[data-profile-access-block-close="1"]:not([aria-label])')
    await page.waitForFunction(() => document.querySelector('[data-profile-access-block-popup-root="1"]') === null)
    assert((await dgState(page, (dg) => dg.blockCalls.length)) === 2 && (await dgState(page, (dg) => dg.sent.length)) === 0, '„Затвори“ не блокира и не праща')
    // Блокирането, направено докато прозорецът е отворен, се показва при опит за изпращане (отговор със code).
    await page.evaluate(() => (window as unknown as { __dg: Dg }).__dg.setBlocked('cid', null))
    await page.click('[data-dm-gift-button="cid"]')
    await page.waitForSelector('[data-gift-picker-pick="g-rose"]')
    await page.click('[data-gift-picker-pick="g-rose"]')
    await page.waitForFunction(() => (window as unknown as { __dg: Dg }).__dg.sent.length === 1)
    const request = (await dgState(page, (dg) => dg.sent))[0]!
    await page.evaluate((id) => (window as unknown as { __dg: Dg }).__dg.screen.applyGiftSendResult({ type: 'domino_gift_send_result', matchId: 'x', requestId: id, ok: false, message: 'blocked', code: 'profile_blocked_viewer' }), request.requestId)
    await page.waitForTimeout(150)
    assert(await pickerOpen(page), 'отговор за друг мач се пренебрегва')
    await page.evaluate((i) => (window as unknown as { __dg: Dg }).__dg.screen.applyGiftSendResult({ type: 'domino_gift_send_result', matchId: i.m, requestId: i.id, ok: false, message: 'blocked', code: 'profile_blocked_viewer' }), { id: request.requestId, m: run4.matchId })
    await page.waitForSelector('[data-profile-access-block-popup-root="1"]')
    assert(!(await pickerOpen(page)), 'отказ „блокиран“ затваря прозореца за избор и показва известието')
    await close()
  })

  await check('[9] играта не се прекъсва: слоят не хваща натискания; състояние по време на полет/подарък се прилага; иконите и възлите на полето не се пресъздават', async () => {
    const full = play(2, 21, { steps: 10 })
    const { page, close, errors } = await open('desktop', { motion: true })
    await page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applyState(m), full.first)
    await page.waitForSelector('[data-domino-match]')
    for (const step of full.steps.slice(0, -1)) await page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applyState(m), { ...step, cause: 'recovered', resync: true })
    await page.waitForSelector('[data-dm-gift-button="bob"]')
    await page.waitForTimeout(250)
    assert(await page.evaluate(() => { const layer = document.querySelector<HTMLElement>('[data-dm-gifts]'); return layer !== null && getComputedStyle(layer).pointerEvents === 'none' }), 'слоят с подаръците не хваща натискания')
    await page.evaluate(() => { for (const el of Array.from(document.querySelectorAll('[data-dm-gift-button], [data-dm-gifts], [data-dm-hand]'))) (el as unknown as { __keep: boolean }).__keep = true })
    const chainBefore = await page.evaluate(() => document.querySelectorAll('[data-dm-chain-tile]').length)
    await gift(page, { matchId: full.matchId, sender: 'ann', recipient: 'bob', tx: 'g-1' })
    assert((await flights(page)) === 1, 'полетът на подаръка тече')
    // Живо състояние в средата на полета: ходът се прилага, подаръкът продължава.
    const last = full.steps[full.steps.length - 1]!
    await page.evaluate((m) => (window as unknown as { __dg: Dg }).__dg.screen.applyState(m), last)
    await page.waitForFunction((before) => document.querySelectorAll('[data-dm-chain-tile]').length >= before, chainBefore)
    await page.waitForFunction(() => document.querySelectorAll('[data-domino-gift-flight-layer] img').length === 0, undefined, { timeout: 5000 })
    await page.waitForFunction(() => document.querySelector('[data-dm-gift-overlay="bob"]') !== null)
    await page.waitForTimeout(1200)
    const after = await page.evaluate(() => ({
      kept: Array.from(document.querySelectorAll('[data-dm-gift-button], [data-dm-gifts]')).filter((el) => (el as unknown as { __keep?: boolean }).__keep === true).length,
      total: document.querySelectorAll('[data-dm-gift-button], [data-dm-gifts]').length,
      chain: document.querySelectorAll('[data-dm-chain-tile]').length,
      flying: document.querySelectorAll('.dmx-flying').length,
      revision: (window as unknown as { __dg: Dg }).__dg.screen ? 1 : 0,
    }))
    assert(after.kept === after.total, `иконите и слоят са същите възли (${after.kept}/${after.total})`)
    assert(after.chain >= chainBefore, `веригата е нарисувана (${chainBefore} → ${after.chain})`)
    assert(after.flying === 0, 'анимацията на хода е приключила (без останали летящи плочки)')
    assert(await page.evaluate(() => { const o = document.querySelector<HTMLElement>('[data-dm-gift-overlay="bob"]')!; const r = o.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return hit !== null && !o.contains(hit) }), 'подаръкът върху аватара не хваща натискания')
    assert(errors.length === 0, `няма JS грешки: ${errors.join(' | ')}`)
    await close()
  })

  await browser.close()
  await vite.close()
  console.log(`\nDomino gifts UI (checkDominoGiftsUi): ${passed} passed, ${failed} failed\n`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch(async (error) => {
  console.error(error)
  try { await browser?.close() } catch { /* без значение */ }
  try { await vite?.close() } catch { /* без значение */ }
  process.exit(1)
})

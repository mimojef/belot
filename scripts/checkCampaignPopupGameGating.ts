/**
 * checkCampaignPopupGameGating.ts — кампанийният попъп „Поздравления“ ДЕЙСТВИТЕЛНО чака в опашката при активна игра (Белот, Свара, Домино, Човече) и не проблясва при презареждане/възстановяване.
 *
 * РЕАЛНИЯТ createLobbyFlowController (в браузър, през scripts/fixtures/campaignRewardCongratulationsQueueHarness.ts; main.ts се симулира — само неговите сигнали). Човече (реален сървър, реален клиент) —
 * в checkLudoCampaignPopupOrderReal.ts.
 *
 *  [G1] Домино: активен мач → известието чака (никога не е в DOM); край на мача → показва се само
 *  [G2] Домино: попъп, отворен ПРЕДИ полето да се отвори → връща се в опашката (не е „отворен под играта“), без потвърждение към сървъра; след края се показва пак и се потвърждава точно веднъж
 *  [G3] Свара: започнал мач → чака; край на мача (svara_table_left) → показва се без друг сигнал
 *  [G4] Белот (getIsInGame): непроменено — чака; връщане в лобито → показва се
 *  [G5] Презареждане БЕЗ игра: пробата за „Човече“ е отговорена с ludo_match_not_found → известието тръгва ВЕДНАГА (не чака фиксирано време); без проба (Белот) — също веднага
 *  [G6] ЗАБАВЕНО възстановяване (> 3 s): известието (flush) чака, докато пробата е без отговор, и НЕ се показва нито за миг след старото 3-секундно изчакване; при отговор „няма игра“ — веднага
 *  [G7] Домино: известието за активен мач пристигна, а полето още не го е обработило (lazy) → известията чакат колкото трябва; после — по сигнала на играта. Reconnect по време на игра + flush → без попъп; точно един попъп и един ack след играта
 *  [G8] Без дублиране: същото известие два пъти в опашката → един попъп; след затваряне (ack на път) повторна доставка със същия ID не отваря втори попъп
 *  [G9] Без загуба: известия на две кампании, натрупани по време на игра → след играта се показват едно по едно и двете се потвърждават
 *  [G10] Няма JS грешки
 *
 * Пускане (от корена): npm run check:campaign-popup-game-gating
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) } catch (err) { failed++; console.error(`  FAIL  ${label}: ${err instanceof Error ? err.message : String(err)}`) }
}
function assert(condition: boolean, msg: string): void { if (!condition) throw new Error(msg) }
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => { const a = srv.address(); if (a === null || typeof a === 'string') return reject(new Error('port')); srv.close(() => resolve(a.port)) })
  })
}

const MAX_WAIT_MS = 700 // таванът на изчакването на пробата (по подразбиране в контролера — 10 000 ms)
const OLD_FIXED_WINDOW_MS = 3_000 // фиксираното изчакване, което вече не съществува
// bg-BG форматира 11 000 с неразрушаващ интервал; сумата е и в заглавието, и в реда на наградата.
const AMOUNT_11 = /11\s000/
const AMOUNT_22 = /22\s000/
const payload = (amount: number, name = 'Коледа') => ({ campaignName: name, unitNameSingular: 'ботуш', unitNamePlural: 'ботуши', unitsTotal: 1, rewards: [{ type: 'yellow_coins', amount }] })
const H = (page: Page) => {
  const call = (name: string, ...args: unknown[]) => page.evaluate(({ name, args }) => (window as any).__campaignRewardCongratulationsQueueHarness[name](...args), { name, args })
  return {
    setInGame: (v: boolean) => call('setInGame', v),
    retryShow: () => call('retryShowCongratulations'),
    push: (id: string, campaignId: string, p: unknown) => call('pushNotification', id, campaignId, p),
    isOpen: (): Promise<boolean> => page.evaluate(() => (window as any).__campaignRewardCongratulationsQueueHarness.isPopupOpen()),
    text: (): Promise<string> => page.evaluate(() => (window as any).__campaignRewardCongratulationsQueueHarness.getPopupText()),
    close: () => call('clickClose'),
    acked: (): Promise<string[]> => page.evaluate(() => (window as any).__campaignRewardCongratulationsQueueHarness.getAckedNotificationIds()),
    setDomino: (v: boolean) => call('setDominoMatch', v),
    svaraStart: () => call('svaraGameStarted'),
    svaraLeft: () => call('svaraGameLeft'),
    connect: (v: boolean) => call('setConnected', v),
    serverConnected: () => call('serverConnected'),
    ludoNotFound: () => call('ludoMatchNotFound'),
    setProbe: (v: boolean) => page.evaluate((x) => (window as any).__campaignRewardCongratulationsQueueHarness.setLudoProbeEnabled(x), v),
    probeCount: (): Promise<number> => page.evaluate(() => (window as any).__campaignRewardCongratulationsQueueHarness.getLudoProbeCount()),
  }
}
type Harness = ReturnType<typeof H>

async function run(): Promise<void> {
  const port = await findFreePort()
  const vite: ViteDevServer = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  const browser: Browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 } })
  await context.addInitScript({ content: 'window.__name = (f) => f' }) // tsx добавя __name в сериализираните функции
  const page = await context.newPage()
  const jsErrors: string[] = []
  page.on('pageerror', (err) => jsErrors.push(err.message))
  const open = async (maxWaitMs = MAX_WAIT_MS): Promise<Harness> => {
    await page.goto(`http://127.0.0.1:${port}/scripts/fixtures/campaignRewardCongratulationsQueueHarness.html?maxwait=${maxWaitMs}`)
    await page.waitForFunction(() => (window as any).__campaignRewardCongratulationsQueueHarness?.pushNotification !== undefined, undefined, { timeout: 10_000 })
    // Следи дали попъпът изобщо е бил в DOM (проблясване): MutationObserver върху целия документ.
    await page.evaluate(() => {
      (window as any).__everInDom = false
      const probe = (): void => { if (document.querySelector('[data-campaign-reward-congratulations-backdrop="1"]') !== null) (window as any).__everInDom = true }
      new MutationObserver(probe).observe(document.documentElement, { subtree: true, childList: true })
      probe()
    })
    return H(page)
  }
  const rewardRows = (): Promise<number> => page.locator('[data-campaign-congrats-reward-row="1"]').count()
  const everInDom = (): Promise<boolean> => page.evaluate(() => (window as any).__everInDom === true)

  await check('[G1] Домино: активен мач → известието чака (никога в DOM); край на мача → показва се', async () => {
    const h = await open()
    await h.setDomino(true)
    await h.push('d1', 'camp-d', payload(11_000))
    await page.waitForTimeout(150)
    assert(!(await h.isOpen()) && !(await everInDom()), 'the popup must not be opened (not even hidden) during an active Domino match')
    await h.setDomino(false) // onViewChanged при затваряне на полето
    assert(await h.isOpen(), 'the popup must show once the match screen closes')
    assert(AMOUNT_11.test(await h.text()), 'the reward amount is shown')
  })

  await check('[G2] Домино: попъп, отворен ПРЕДИ полето → връща се в опашката (без ack); след края — пак и ack точно веднъж', async () => {
    const h = await open()
    await h.push('d2', 'camp-d', payload(11_000))
    assert(await h.isOpen(), 'precondition: the popup is open in the lobby (no game)')
    await h.setDomino(true) // полето се отваря → onViewChanged
    assert(!(await h.isOpen()), 'the popup must not stay open under the match screen')
    assert((await h.acked()).length === 0, 'a deferred popup must NOT be acknowledged (the notification stays pending)')
    await h.setDomino(false)
    assert(await h.isOpen() && AMOUNT_11.test(await h.text()), 'the same popup comes back after the match')
    await h.close()
    assert(JSON.stringify(await h.acked()) === JSON.stringify(['d2']), `acked exactly once: ${JSON.stringify(await h.acked())}`)
  })

  await check('[G3] Свара: започнал мач → чака; край на мача → показва се без друг сигнал', async () => {
    const h = await open()
    await h.svaraStart()
    await h.push('s1', 'camp-s', payload(5_000))
    await page.waitForTimeout(150)
    assert(!(await h.isOpen()) && !(await everInDom()), 'the popup must wait during an active Svara match')
    await h.svaraLeft()
    await page.waitForTimeout(100)
    assert(await h.isOpen(), 'the popup must show when the Svara match ends')
  })

  await check('[G4] Белот (getIsInGame): непроменено — чака; връщане в лобито → показва се', async () => {
    const h = await open()
    await h.setInGame(true)
    await h.push('b1', 'camp-b', payload(2_000))
    assert(!(await h.isOpen()), 'waits during a Belot game')
    await h.setInGame(false)
    await h.retryShow()
    assert(await h.isOpen(), 'shows after returning to the lobby')
  })

  await check('[G5] Презареждане БЕЗ игра: ludo_match_not_found → известието тръгва ВЕДНАГА; без проба (Белот) — също веднага', async () => {
    const h = await open()
    await h.serverConnected() // 'connected': лобито праща пробата и чака отговора ѝ
    assert((await h.probeCount()) === 1, 'the connect-time Ludo probe is sent')
    await h.push('r1', 'camp-r', payload(11_000)) // flush при връзката (след 'connected')
    assert(!(await h.isOpen()) && !(await everInDom()), 'must wait for the probe answer (a Ludo match may exist)')
    await h.ludoNotFound() // няма игра за възстановяване
    await page.waitForTimeout(60)
    assert(await h.isOpen(), 'must show right after "no such match" — no fixed wait')
    const h2 = await open()
    await h2.setProbe(false) // Белот в игра: пробата не се праща
    await h2.serverConnected()
    assert((await h2.probeCount()) === 0, 'no probe is sent while playing Belot')
    await h2.push('r1b', 'camp-r', payload(11_000))
    assert(await h2.isOpen(), 'with no probe pending the popup is not delayed at all')
  })

  await check('[G6] ЗАБАВЕНО възстановяване (> 3 s): чака без отговор на пробата — нито за миг след старото 3 s; при „няма игра“ — веднага', async () => {
    // таванът е по-голям от изчакването в теста: тук се проверява САМО чакането по сигнал, не по време
    const slow = await open(20_000)
    await slow.serverConnected()
    await slow.push('slow1', 'camp-s', payload(11_000))
    await page.waitForTimeout(OLD_FIXED_WINDOW_MS + 500) // по-дълго от старото фиксирано изчакване
    assert(!(await slow.isOpen()) && !(await everInDom()), 'a slow restore (no answer yet) must keep the popup out of the DOM beyond the old 3 s window')
    await slow.ludoNotFound()
    await page.waitForTimeout(60)
    assert(await slow.isOpen(), 'the answer "no match" releases the notification at once')
  })

  await check('[G6б] Таван: ако отговор на пробата няма изобщо — известията не се блокират (след горната граница)', async () => {
    const h = await open() // maxwait=700
    await h.serverConnected()
    await h.push('cap1', 'camp-cap', payload(11_000))
    assert(!(await h.isOpen()), 'waits for the probe first')
    await page.waitForTimeout(MAX_WAIT_MS + 400)
    assert(await h.isOpen(), 'with no answer at all the popup must show after the cap — notifications are never blocked')
  })

  await check('[G7] Домино: „активен мач“ пристигна, полето още не го е обработило → чака (дълго); после — по сигнала; reconnect + flush → без попъп; един попъп, един ack', async () => {
    const h = await open()
    await h.setDomino(true) // domino_active_match (синхронно) — флагът за непоправения мач
    await h.push('c1', 'camp-c', payload(11_000))
    await h.connect(false)
    await h.connect(true) // reconnect по време на възстановяването
    await h.push('c1', 'camp-c', payload(11_000)) // flush на същото известие
    await page.waitForTimeout(OLD_FIXED_WINDOW_MS + 300)
    assert(!(await h.isOpen()) && !(await everInDom()), 'no popup while the Domino match is active/unsettled — however long it takes')
    await h.setDomino(false)
    assert(await h.isOpen(), 'the popup shows after the game')
    assert((await rewardRows()) === 1, `exactly one reward row (no merged duplicate): ${await rewardRows()}`)
    assert(AMOUNT_11.test(await h.text()) && !AMOUNT_22.test(await h.text()), 'the total is 11 000, not doubled')
    await h.close()
    assert(JSON.stringify(await h.acked()) === JSON.stringify(['c1']) && !(await h.isOpen()), `one ack and no second popup: ${JSON.stringify(await h.acked())}`)
  })

  await check('[G8] Без дублиране: същото известие два пъти в опашката → един попъп; след затваряне повторна доставка със същия ID → без втори попъп', async () => {
    const h = await open()
    await h.setInGame(true)
    await h.push('x1', 'camp-x', payload(7_000))
    await h.push('x1', 'camp-x', payload(7_000))
    await h.setInGame(false)
    await h.retryShow()
    assert((await rewardRows()) === 1 && !/14\s000/.test(await h.text()), 'duplicates in the queue must not double the reward')
    await h.close()
    await h.push('x1', 'camp-x', payload(7_000)) // повторна доставка преди ack-ът да е стигнал сървъра
    assert(!(await h.isOpen()), 'a notification closed in this session must not open a second time')
    assert(JSON.stringify(await h.acked()) === JSON.stringify(['x1']), 'acked exactly once')
  })

  await check('[G9] Без загуба: известия на две кампании по време на игра → след играта се показват едно по едно и двете се потвърждават', async () => {
    const h = await open()
    await h.setDomino(true)
    await h.push('m1', 'camp-1', payload(11_000, 'Коледа'))
    await h.push('m2', 'camp-2', payload(3_000, 'Нова година'))
    await h.setDomino(false)
    assert(await h.isOpen() && AMOUNT_11.test(await h.text()), 'the first campaign popup shows')
    await h.close()
    assert(await h.isOpen() && /3\s000/.test(await h.text()) && !AMOUNT_11.test(await h.text()), 'the second campaign popup shows after the first is confirmed')
    await h.close()
    assert(JSON.stringify((await h.acked()).sort()) === JSON.stringify(['m1', 'm2']) && !(await h.isOpen()), `both acked, nothing left: ${JSON.stringify(await h.acked())}`)
  })

  await check('[G10] Няма JS грешки', () => { assert(jsErrors.length === 0, jsErrors.join('; ')) })

  await context.close()
  await browser.close()
  await vite.close()
  console.log(`\nCampaign popup game gating (checkCampaignPopupGameGating): ${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}
run().catch((error) => { console.error(error); process.exit(1) })

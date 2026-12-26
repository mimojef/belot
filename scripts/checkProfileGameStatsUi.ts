/**
 * checkProfileGameStatsUi.ts — Етап 3: падащо меню „игра“ над статистиката в профила.
 *
 * Real browser (Playwright) + REAL production код (renderPlayerProfilePopup.ts +
 * renderLobbyScreen.ts::syncProfilePopup, през scripts/fixtures/profileGameStatsHarness.ts):
 *
 * [S1] По подразбиране е избран Белот; менюто има точно четирите опции в реда по задание.
 * [S2] Правилни данни за четирите опции (Игри/Победи/Успех); „Обща статистика“ = общите броячи.
 * [S3] Смяната НЕ засяга нивото, ранга, прогреса и партньорската оценка и не презарежда профила:
 *      всичко извън блока „Статистика“ е байт по байт същото, възлите са същите, няма нов render,
 *      променят се само трите стойности.
 * [S4] Избраното се пази при асинхронно опресняване на отворения профил; при ново отваряне и при
 *      друг профил е пак Белот.
 * [S5] Визуализация: компактно меню без overflow и в рамките на екрана (десктоп + мобилен).
 *
 * Скрийншотове: STAGE3_SHOTS_DIR=<папка> (по избор).
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) } catch (err) {
    failed++
    console.error(`  FAIL  ${label}: ${err instanceof Error ? err.message : String(err)}`)
  }
}
function assert(condition: boolean, msg: string): void {
  if (!condition) throw new Error(msg)
}
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      if (address === null || typeof address === 'string') { reject(new Error('no free port')); return }
      const { port } = address
      srv.close(() => resolve(port))
    })
  })
}

const SHOTS_DIR = process.env.STAGE3_SHOTS_DIR
if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true })

const SELECT = '[data-player-profile-stats-select="1"]'
const EXPECTED = {
  belot: { games: '120', wins: '70', rate: '58%' },
  svara: { games: '40', wins: '10', rate: '25%' },
  ludo: { games: '33', wins: '20', rate: '61%' },
  domino: { games: '12', wins: '9', rate: '75%' }, // Етап 9Б
  all: { games: '200', wins: '100', rate: '50%' }, // общите броячи (≠ сбора по игри 193)
} as const
type GameKey = keyof typeof EXPECTED

async function shown(page: Page): Promise<{ games: string; wins: string; rate: string }> {
  const text = async (kind: string) => ((await page.locator(`[data-player-profile-stat-kind="${kind}"]`).first().textContent()) ?? '').trim()
  return { games: await text('games'), wins: await text('wins'), rate: await text('rate') }
}
async function mount(page: Page, opts: { own?: boolean; light?: boolean; profileId?: string }): Promise<void> {
  await page.evaluate((o) => (window as any).__profileGameStatsHarness.mount(o), opts)
  await page.locator(SELECT).waitFor({ state: 'visible' })
}

/** Всичко в попъпа ИЗВЪН блока „Статистика“ (ниво, ранг, прогрес, оценка, бутони…). */
async function outsideStatsHtml(page: Page): Promise<string> {
  return page.evaluate((sel) => {
    const root = document.querySelector(sel)!.closest('body > *') as HTMLElement
    const clone = root.cloneNode(true) as HTMLElement
    clone.querySelector('[data-player-profile-game-stats="1"]')?.remove()
    return clone.innerHTML
  }, SELECT)
}

async function runMode(page: Page, label: string, opts: { own: boolean; light: boolean }, viewportWidth: number): Promise<void> {
  const tag = `${label} ${opts.own ? 'own' : 'foreign'}${opts.light ? ' light' : ' dark'}`

  await check(`[${tag}] [S1] Белот е избран по подразбиране; четири опции в реда по задание`, async () => {
    await mount(page, opts)
    assert((await page.locator(SELECT).inputValue()) === 'belot', 'default must be belot')
    const options = await page.locator(`${SELECT} option`).evaluateAll((els) => els.map((e) => ({ value: (e as HTMLOptionElement).value, label: e.textContent })))
    assert(JSON.stringify(options) === JSON.stringify([
      { value: 'belot', label: 'Белот' }, { value: 'svara', label: 'Свара' },
      { value: 'ludo', label: 'Не се сърди човече' }, { value: 'domino', label: 'Домино' }, { value: 'all', label: 'Обща статистика' },
    ]), `unexpected options: ${JSON.stringify(options)}`)
    assert(JSON.stringify(await shown(page)) === JSON.stringify(EXPECTED.belot), `belot values: ${JSON.stringify(await shown(page))}`)
  })

  await check(`[${tag}] [S2] Правилни данни за четирите опции`, async () => {
    await mount(page, opts)
    for (const game of ['svara', 'ludo', 'domino', 'all', 'belot'] as GameKey[]) {
      await page.locator(SELECT).selectOption(game)
      const got = await shown(page)
      assert(JSON.stringify(got) === JSON.stringify(EXPECTED[game]), `${game}: ${JSON.stringify(got)} != ${JSON.stringify(EXPECTED[game])}`)
    }
  })

  await check(`[${tag}] [S3] Смяната не засяга нивото/прогреса/оценката и не презарежда профила`, async () => {
    await mount(page, opts)
    const beforeHtml = await outsideStatsHtml(page)
    const renderCountBefore = await page.evaluate(() => (window as any).__profileGameStatsHarness.getRenderCount())
    await page.evaluate((sel) => {
      const select = document.querySelector(sel) as HTMLElement
      ;(select as any).__stage3Mark = 'same-node'
      ;(window as any).__badMutations = [] as string[]
      const root = select.closest('body > *') as HTMLElement
      new MutationObserver((records) => {
        for (const r of records) {
          const el = (r.target.nodeType === 1 ? r.target : r.target.parentElement) as HTMLElement | null
          if (el === null || el.closest('[data-player-profile-stat-kind]') === null) (window as any).__badMutations.push(`${r.type}:${(el?.tagName ?? '?')}`)
        }
      }).observe(root, { subtree: true, childList: true, characterData: true, attributes: true })
    }, SELECT)
    for (const game of ['svara', 'ludo', 'domino', 'all', 'belot'] as GameKey[]) {
      await page.locator(SELECT).selectOption(game)
      assert((await outsideStatsHtml(page)) === beforeHtml, `${game}: съдържанието извън „Статистика“ е променено`)
    }
    await page.waitForTimeout(50)
    const bad = await page.evaluate(() => (window as any).__badMutations as string[])
    assert(bad.length === 0, `мутации извън стойностите на статистиката: ${bad.join(', ')}`)
    assert(await page.evaluate((sel) => (document.querySelector(sel) as any).__stage3Mark === 'same-node', SELECT), 'менюто е заменено (има нов render)')
    assert((await page.evaluate(() => (window as any).__profileGameStatsHarness.getRenderCount())) === renderCountBefore, 'смяната предизвика нов render на профила')
    // Нивото и прогресът са видими и непроменени (светъл вариант: картата „Ранг“ с щита).
    const text = (await page.locator('body').innerText()).replace(/ /g, ' ')
    assert(text.includes('Напреднал') && text.includes('Остават 25 игри до следващо ниво') && text.includes('50 / 75'), 'ранг/прогрес липсват или са променени')
  })

  await check(`[${tag}] [S4] Избраното се пази при опресняване; ново отваряне и друг профил → Белот`, async () => {
    await mount(page, opts)
    await page.locator(SELECT).selectOption('ludo')
    await page.evaluate(() => (window as any).__profileGameStatsHarness.rerender())
    assert((await page.locator(SELECT).inputValue()) === 'ludo', 'избраното трябва да се запази при async re-render')
    assert(JSON.stringify(await shown(page)) === JSON.stringify(EXPECTED.ludo), 'стойностите трябва да са за Ludo след re-render')
    await page.evaluate(() => (window as any).__profileGameStatsHarness.close())
    await mount(page, opts)
    assert((await page.locator(SELECT).inputValue()) === 'belot', 'ново отваряне → Белот')
    assert(JSON.stringify(await shown(page)) === JSON.stringify(EXPECTED.belot), 'ново отваряне → стойности за Белот')
    await page.locator(SELECT).selectOption('svara')
    await page.evaluate(() => (window as any).__profileGameStatsHarness.switchProfile('p-other')) // друг профил без затваряне
    assert((await page.locator(SELECT).inputValue()) === 'belot', 'друг профил → Белот')
  })

  await check(`[${tag}] [S5] Компактно меню, без overflow, в рамките на екрана`, async () => {
    await mount(page, opts)
    for (const game of ['ludo', 'all'] as GameKey[]) {
      await page.locator(SELECT).selectOption(game) // най-дългите етикети
      const box = (await page.locator(SELECT).boundingBox())!
      assert(box.x >= 0 && box.x + box.width <= viewportWidth, `менюто излиза от екрана: ${JSON.stringify(box)}`)
      assert(box.height <= 36, `менюто не е компактно: височина ${box.height}`)
      assert(box.width <= 230, `менюто е твърде широко: ${box.width}`)
      const overflowsX = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)
      assert(!overflowsX, 'хоризонтален overflow на страницата')
      for (const kind of ['games', 'wins', 'rate']) {
        const vb = (await page.locator(`[data-player-profile-stat-kind="${kind}"]`).first().boundingBox())!
        assert(vb.x >= 0 && vb.x + vb.width <= viewportWidth, `${kind} излиза от екрана: ${JSON.stringify(vb)}`)
      }
      if (opts.light) {
        const title = (await page.locator('[data-player-profile-game-stats="1"] > div').first().locator('div').first().boundingBox())!
        assert(title.x + title.width <= box.x + 1, 'менюто припокрива заглавието „Статистика“')
      }
      if (SHOTS_DIR) {
        await page.screenshot({ path: join(SHOTS_DIR, `${tag.replace(/[^a-z0-9]+/gi, '-')}-${game}.png`) })
      }
    }
  })
}

async function run(): Promise<void> {
  console.log('\ncheckProfileGameStatsUi\n')
  const port = await findFreePort()
  const vite: ViteDevServer = await createViteServer({
    root: process.cwd(),
    server: { port, strictPort: true, host: '127.0.0.1' },
    logLevel: 'error',
  })
  await vite.listen()
  const browser: Browser = await chromium.launch()

  const runs: Array<{ label: string; width: number; height: number; mobile: boolean; modes: Array<{ own: boolean; light: boolean }> }> = [
    { label: 'desktop 1280x850', width: 1280, height: 850, mobile: false, modes: [{ own: true, light: false }, { own: false, light: false }] },
    { label: 'mobile 390x844', width: 390, height: 844, mobile: true, modes: [{ own: true, light: true }, { own: false, light: true }, { own: false, light: false }] },
  ]

  for (const run of runs) {
    console.log(`\n--- ${run.label} ---`)
    const context = await browser.newContext({ viewport: { width: run.width, height: run.height }, hasTouch: run.mobile, isMobile: run.mobile })
    const page = await context.newPage()
    const jsErrors: string[] = []
    page.on('pageerror', (err) => jsErrors.push(err.message))
    await page.goto(`http://127.0.0.1:${port}/scripts/fixtures/profileGameStatsHarness.html`)
    await page.waitForFunction(() => (window as any).__profileGameStatsHarness?.mount !== undefined, undefined, { timeout: 15_000 })
    for (const mode of run.modes) await runMode(page, run.label, mode, run.width)
    // Етап 10 (затворено тестване): профил БЕЗ достъп до Домино не вижда играта в менюто; останалите опции и данни са непроменени.
    await check(`[${run.label}] [S6] без достъп до Домино: менюто няма „Домино“; останалите опции работят; брояча на Домино не се показва`, async () => {
      await page.evaluate((light) => (window as any).__profileGameStatsHarness.mount({ own: false, light, domino: false }), run.mobile)
      await page.locator(SELECT).waitFor({ state: 'visible' })
      const options = await page.locator(`${SELECT} option`).evaluateAll((els) => els.map((e) => ({ value: (e as HTMLOptionElement).value, label: e.textContent })))
      assert(JSON.stringify(options) === JSON.stringify([
        { value: 'belot', label: 'Белот' }, { value: 'svara', label: 'Свара' }, { value: 'ludo', label: 'Не се сърди човече' }, { value: 'all', label: 'Обща статистика' },
      ]), `unexpected options: ${JSON.stringify(options)}`)
      assert(!(await page.locator('[data-player-profile-game-stats="1"]').first().innerText()).includes('Домино'), 'the block does not mention Domino')
      await page.locator(SELECT).selectOption('svara')
      assert(JSON.stringify(await shown(page)) === JSON.stringify(EXPECTED.svara), 'the other options keep working')
      // Връщане на достъпа (оснасткáта по подразбиране) — менюто пак е с Домино.
      await mount(page, { own: false, light: run.mobile })
      assert((await page.locator(`${SELECT} option[value="domino"]`).count()) === 1, 'with access the option is back')
    })
    await check(`[${run.label}] Няма JS грешки`, () => { assert(jsErrors.length === 0, `JS грешки: ${jsErrors.join('; ')}`) })
    await context.close()
  }

  await browser.close()
  await vite.close()
  console.log(`\n${passed} passed, ${failed} failed\n`)
  if (failed > 0) process.exitCode = 1
}

await run()

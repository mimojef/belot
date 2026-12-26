/**
 * checkAdminCampaignRulesPanel.ts — Етап 3 на кампаниите: правилата в админ
 * панела (реален render/handlers код в браузър, Playwright + Vite).
 *
 *  [P1] нова кампания: „Начисляване на кампанийни единици от:“ — частни ✓,
 *       случайни ✗; общото правило — трите игри, 1 единица, само при победа;
 *       индивидуалните правила са по избор; записът носи общото правило и видовете
 *  [P2] групиране само визуално: еднакъв вход/единици/режим → един ред; записът
 *       връща същите правила (игра, вход)
 *  [P3] нов ред: всички поддържани игри; „Свара“ изключена за неподдържан вход
 *  [P4] „Добави всички входове“ — само липсващите входове; без презаписване/дублиране
 *  [P5] повторена комбинация игра + вход → предупреждение
 *  [P6] активна кампания: известие; видовете маси и „Само при победа“ заключени;
 *       единици/игри — редактируеми
 *  [P7] досегашна кампания без филтър: текст; „Избери видове маси“ (не за активна)
 *  [P8] 0 единици — пояснение и запис с 0
 *  [P9] приключила кампания — само преглед
 *
 *   npx tsx scripts/checkAdminCampaignRulesPanel.ts
 */
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Page } from 'playwright'
import { createServer as createNetServer } from 'node:net'

let passed = 0
let failed = 0
async function check(label: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); passed++; console.log(`  PASS  ${label}`) } catch (error) { failed++; console.error(`  FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}`) }
}
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message) }
const eq = (a: unknown, b: unknown, message: string) => assert(JSON.stringify(a) === JSON.stringify(b), `${message}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`)

function findFreePort(): Promise<number> {
  return new Promise((resolveFree, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address()
      if (address === null || typeof address === 'string') { reject(new Error('no port')); return }
      srv.close(() => resolveFree(address.port))
    })
  })
}

type Rule = { gameKind: 'belot' | 'ludo' | 'svara'; stakeAmount: number; unitsPerWin: number; creditMode: 'winner_only' | 'all_participants' }
const H = '(window).__adminCampaignRulesHarness'

console.log('\ncheckAdminCampaignRulesPanel')
let vite: ViteDevServer | null = null
let browser: Browser | null = null

try {
  const port = await findFreePort()
  vite = await createViteServer({ root: process.cwd(), server: { port, strictPort: true, host: '127.0.0.1' }, logLevel: 'error' })
  await vite.listen()
  browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } })
  const page: Page = await context.newPage()
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.goto(`http://127.0.0.1:${port}/scripts/fixtures/adminCampaignRulesHarness.html`)
  await page.waitForFunction(() => (window as any).__adminCampaignRulesHarness !== undefined, undefined, { timeout: 15_000 })

  const mount = (input: { status: string | null; earnRules?: Rule[]; extra?: Record<string, unknown> }) =>
    page.evaluate((arg) => (window as any).__adminCampaignRulesHarness.mount(arg), input)
  const draft = () => page.evaluate(() => (window as any).__adminCampaignRulesHarness.draft())
  const submit = () => page.evaluate(() => (window as any).__adminCampaignRulesHarness.submit())
  const saved = () => page.evaluate(() => (window as any).__adminCampaignRulesHarness.saved())
  const expanded = () => page.evaluate(() => (window as any).__adminCampaignRulesHarness.expandLastSaved()) as Promise<Rule[] | null>
  const checked = (selector: string) => page.$eval(selector, (el) => (el as HTMLInputElement).checked)
  const disabled = (selector: string) => page.$eval(selector, (el) => (el as HTMLInputElement).disabled)
  const text = () => page.$eval('[data-admin-campaigns-panel="1"]', (el) => (el as HTMLElement).innerText)
  const groupRows = () => page.$$eval('[data-admin-campaign-earn-group="1"]', (rows) => rows.map((row) => ({
    stake: Number((row.querySelector('[data-admin-campaign-earn-stake="1"]') as HTMLSelectElement).value),
    units: Number((row.querySelector('[data-admin-campaign-earn-units="1"]') as HTMLInputElement).value),
    winnerOnly: (row.querySelector('[data-admin-campaign-earn-winner-only="1"]') as HTMLInputElement).checked,
    games: ['belot', 'ludo', 'svara'].filter((g) => (row.querySelector(`[data-admin-campaign-earn-game="${g}"]`) as HTMLInputElement).checked),
    disabledGames: ['belot', 'ludo', 'svara'].filter((g) => (row.querySelector(`[data-admin-campaign-earn-game="${g}"]`) as HTMLInputElement).disabled),
  })))
  const setValue = (selector: string, value: string) => page.$eval(selector, (el, v) => {
    const input = el as HTMLInputElement | HTMLSelectElement
    input.value = v as string
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }, value)
  const sortRules = (rules: Rule[]) => [...rules].sort((a, b) => `${a.gameKind}:${a.stakeAmount}`.localeCompare(`${b.gameKind}:${b.stakeAmount}`))
  void H

  await check('[P1] нова кампания: видове маси и общото правило по подразбиране; индивидуалните — по избор; записът', async () => {
    await mount({ status: null })
    const body = await text()
    assert(body.includes('Начисляване на кампанийни единици от:'), 'заглавие')
    assert(body.includes('Частни маси') && body.includes('Случайни маси'), 'етикети')
    eq([await checked('[data-admin-campaign-table-private="1"]'), await checked('[data-admin-campaign-table-random="1"]')], [true, false], 'частни ✓, случайни ✗')
    assert(body.includes('управлява единствено начисляването на кампанийни единици'), 'пояснение: само начисляването')
    eq(await Promise.all(['belot', 'ludo', 'svara'].map((g) => checked(`[data-admin-campaign-default-game="${g}"]`))), [true, true, true], 'трите игри')
    for (const label of ['Белот', 'Не се сърди човече', 'Свара']) assert(body.includes(label), `име: ${label}`)
    assert(!/Belot|Ludo/.test(body), 'без латинските имена')
    eq([await checked('[data-admin-campaign-default-enabled="1"]'), await page.$eval('[data-admin-campaign-default-units="1"]', (el) => (el as HTMLInputElement).value), await checked('[data-admin-campaign-default-winner-only="1"]')], [true, '1', true], 'включено, 1, само при победа')
    assert(body.includes('Няма индивидуални правила — важи общото правило.'), 'индивидуалните — по избор')
    await page.click('[data-admin-campaign-table-random="1"]')
    await submit()
    const [last] = (await saved()).slice(-1) as Array<{ defaultRule: unknown; tableKinds: unknown; earnRuleGroups: unknown[] }>
    eq([last!.defaultRule, last!.tableKinds, last!.earnRuleGroups], [{ enabled: true, belot: true, ludo: true, svara: true, domino: false, unitsPerWin: 1, creditMode: 'winner_only' }, { private: true, random: true }, []], 'записът (Етап 9Б: общото правило на нова кампания включва и „Домино“)')
  })

  const grouped: Rule[] = [
    { gameKind: 'belot', stakeAmount: 100, unitsPerWin: 1, creditMode: 'winner_only' },
    { gameKind: 'ludo', stakeAmount: 100, unitsPerWin: 1, creditMode: 'winner_only' },
    { gameKind: 'svara', stakeAmount: 100, unitsPerWin: 1, creditMode: 'winner_only' },
    { gameKind: 'belot', stakeAmount: 500, unitsPerWin: 3, creditMode: 'all_participants' },
  ]

  await check('[P12] Домино (затворен тест): нова кампания го има НЕОТМЕТНАТО, но може да се избира — отметнато влиза в записа на общото правило; другите игри и правилата остават', async () => {
    await mount({ status: null })
    eq(await checked('[data-admin-campaign-default-game="domino"]'), false, 'Домино не е включено по подразбиране')
    assert((await text()).includes('Домино'), 'играта присъства като избор')
    await page.click('[data-admin-campaign-default-game="domino"]')
    eq(await checked('[data-admin-campaign-default-game="domino"]'), true, 'може да се отметне')
    await submit()
    const [last] = (await saved()).slice(-1) as Array<{ defaultRule: unknown }>
    eq(last!.defaultRule, { enabled: true, belot: true, ludo: true, svara: true, domino: true, unitsPerWin: 1, creditMode: 'winner_only' }, 'избраното Домино стига до записа')
    // Нова форма: подразбиращата се стойност отново е без Домино (изборът не се „залепва“ между кампаниите).
    await mount({ status: null })
    eq(await checked('[data-admin-campaign-default-game="domino"]'), false, 'нова кампания — пак неотметнато')
  })

  await check('[P2] групиране само визуално: един ред за еднакъв вход/единици/режим; записът връща същите правила', async () => {
    await mount({ status: 'draft', earnRules: grouped })
    const rows = await groupRows()
    eq(rows.map((r) => [r.stake, r.units, r.winnerOnly, r.games]), [[100, 1, true, ['belot', 'ludo', 'svara']], [500, 3, false, ['belot']]], 'редове')
    await submit()
    eq(sortRules((await expanded())!), sortRules(grouped), 'правилата')
  })

  await check('[P3] нов ред: поддържаните игри отметнати; „Свара“ изключена за неподдържан вход', async () => {
    await mount({ status: 'draft', earnRules: grouped })
    await page.click('[data-admin-campaign-add-earn="1"]')
    const rows = await groupRows()
    const added = rows[rows.length - 1]!
    eq([added.stake, added.games, added.disabledGames, added.units, added.winnerOnly], [5050, ['belot', 'ludo'], ['svara'], 1, true], 'нов ред за 5050')
    // Смяна на входа към поддържан → „Свара“ се отключва (отметката не се добавя сама).
    await setValue('[data-admin-campaign-earn-group="1"][data-index="2"] [data-admin-campaign-earn-stake="1"]', '500')
    const after = (await groupRows())[2]!
    eq([after.stake, after.games, after.disabledGames], [500, ['belot', 'ludo'], []], 'след смяна на входа')
  })

  await check('[P4] „Добави всички входове“: само липсващите; съществуващият ред не се презаписва; повторно — без дубли', async () => {
    await mount({ status: 'draft', earnRules: [{ gameKind: 'belot', stakeAmount: 100, unitsPerWin: 7, creditMode: 'winner_only' }] })
    await page.click('[data-admin-campaign-add-all-stakes="1"]')
    const rows = await groupRows()
    eq(rows.map((r) => [r.stake, r.units, r.games]), [[100, 7, ['belot']], [500, 1, ['belot', 'ludo', 'svara']], [5050, 1, ['belot', 'ludo']]], 'редове')
    await page.click('[data-admin-campaign-add-all-stakes="1"]')
    eq((await groupRows()).length, 3, 'повторно — без нови редове')
  })

  await check('[P5] повторена комбинация игра + вход → предупреждение', async () => {
    await mount({ status: 'draft', earnRules: [{ gameKind: 'belot', stakeAmount: 100, unitsPerWin: 7, creditMode: 'winner_only' }] })
    assert(await page.$('[data-admin-campaign-earn-duplicates="1"]') === null, 'без предупреждение')
    await page.click('[data-admin-campaign-add-all-stakes="1"]')
    await setValue('[data-admin-campaign-earn-group="1"][data-index="1"] [data-admin-campaign-earn-stake="1"]', '100')
    const warning = await page.$eval('[data-admin-campaign-earn-duplicates="1"]', (el) => (el as HTMLElement).innerText)
    assert(warning.includes('Белот · 100'), warning)
  })

  await check('[P6] активна кампания: известие; видовете маси и „Само при победа“ — заключени; единици/игри — редактируеми', async () => {
    await mount({ status: 'active', earnRules: grouped })
    assert(await page.$('[data-admin-campaign-active-notice="1"]') !== null, 'известие')
    eq(await Promise.all([
      disabled('[data-admin-campaign-table-private="1"]'), disabled('[data-admin-campaign-table-random="1"]'),
      disabled('[data-admin-campaign-default-winner-only="1"]'), disabled('[data-admin-campaign-earn-winner-only="1"]'),
      disabled('[data-admin-campaign-starts="1"]'),
    ]), [true, true, true, true, true], 'заключени')
    eq(await Promise.all([
      disabled('[data-admin-campaign-default-units="1"]'), disabled('[data-admin-campaign-default-game="svara"]'),
      disabled('[data-admin-campaign-earn-units="1"]'), disabled('[data-admin-campaign-default-enabled="1"]'),
    ]), [false, false, false, false], 'редактируеми')
    assert(await page.$('[data-admin-campaign-add-all-stakes="1"]') !== null, '„Добави всички входове“ е налично')
  })

  await check('[P7] досегашна кампания без филтър: текст; „Избери видове маси“ → частни ✓, случайни ✗; при активна — без бутон', async () => {
    await mount({ status: 'scheduled', earnRules: grouped, extra: { tableKinds: null } })
    assert((await text()).includes('Досегашна кампания — единици от всички маси'), 'текст')
    assert(await page.$('[data-admin-campaign-table-private="1"]') === null, 'без отметки')
    await submit()
    eq(((await saved()).slice(-1)[0] as { tableKinds: unknown }).tableKinds, null, 'без избор → остава без филтър')
    await page.click('[data-admin-campaign-set-table-kinds="1"]')
    eq([await checked('[data-admin-campaign-table-private="1"]'), await checked('[data-admin-campaign-table-random="1"]')], [true, false], 'след избора')
    await mount({ status: 'active', earnRules: grouped, extra: { tableKinds: null } })
    assert(await page.$('[data-admin-campaign-set-table-kinds="1"]') === null, 'активна — без бутон')
  })

  await check('[P8] 0 единици: пояснение и запис с 0', async () => {
    await mount({ status: 'draft', earnRules: [{ gameKind: 'svara', stakeAmount: 500, unitsPerWin: 2, creditMode: 'winner_only' }] })
    await setValue('[data-admin-campaign-earn-units="1"]', '0')
    assert((await text()).includes('0 единици: избраните игри за този вход не носят единици'), 'пояснение')
    await submit()
    eq(await expanded(), [{ gameKind: 'svara', stakeAmount: 500, unitsPerWin: 0, creditMode: 'winner_only' }], 'запис')
  })

  await check('[P9] приключила кампания — само преглед (без запис и без добавяне)', async () => {
    await mount({ status: 'finished', earnRules: grouped })
    assert(await page.$('[data-admin-campaign-add-all-stakes="1"]') === null && await page.$('[data-admin-campaign-add-earn="1"]') === null, 'без добавяне')
    assert(await page.$('[data-admin-campaign-form="1"] button[type="submit"]') === null, 'без запис')
    eq(await Promise.all([disabled('[data-admin-campaign-default-units="1"]'), disabled('[data-admin-campaign-earn-game="belot"]')]), [true, true], 'заключено')
  })

  await check('[P10] активна кампания: нова игра в ред „за всички участници“ → ясно, че ще се запише „Само при победа“', async () => {
    await mount({ status: 'active', earnRules: grouped })
    assert(!(await text()).includes('ще се запише'), 'без пояснение за записаните')
    await page.click('[data-admin-campaign-earn-group="1"][data-index="1"] [data-admin-campaign-earn-game="ludo"]')
    assert((await text()).includes('Не се сърди човече: ще се запише „Само при победа“'), 'пояснение')
    await mount({ status: 'draft', earnRules: grouped })
    await page.click('[data-admin-campaign-earn-group="1"][data-index="1"] [data-admin-campaign-earn-game="ludo"]')
    assert(!(await text()).includes('ще се запише'), 'чернова — без ограничение')
  })

  await check('[P11] тесен екран (360/390 px): правилата не излизат извън панела', async () => {
    for (const width of [360, 390]) {
      await page.setViewportSize({ width, height: 800 })
      await mount({ status: 'active', earnRules: grouped })
      for (const selector of ['[data-admin-campaign-table-kinds="1"]', '[data-admin-campaign-default-rule="1"]', '[data-admin-campaign-individual-rules="1"]']) {
        const overflow = await page.$eval(selector, (el) => el.scrollWidth - el.clientWidth)
        assert(overflow <= 1, `${width}px ${selector}: +${overflow}px`)
      }
    }
    await page.setViewportSize({ width: 1400, height: 1000 })
  })

  assert(pageErrors.length === 0, `page errors: ${pageErrors.join(' | ')}`)
  void draft
} finally {
  if (browser) await browser.close()
  if (vite) await vite.close()
}

console.log(`\nPassed: ${passed}  Failed: ${failed}`)
if (failed > 0) process.exit(1)
